'use strict';

const net = require('net');
const fs = require('fs');
const path = require('path');
const mineflayer = require('mineflayer');

const HOST = process.env.MC_HOST || '127.0.0.1';
const PORT = Number(process.env.MC_PORT || 25565);
const RCON_PORT = Number(process.env.RCON_PORT || 25575);
const RCON_PASSWORD = process.env.RCON_PASSWORD || 'lab-local-only';
const VERSION = '1.21.11';
const RUN_ID = process.env.RUN_ID || String(Date.now());
const RESULTS_DIR = path.join(__dirname, '..', 'results', RUN_ID);

const { spawn } = require('child_process');

function startServer() {
  const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
  const child = spawn(java, ['-Xmx2G', '-jar', 'server.jar', 'nogui'], {
    cwd: path.join(__dirname, '..', 'server'),
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const ready = new Promise((resolve) => {
    let text = '';
    child.stdout.on('data', (d) => {
      const chunk = d.toString();
      text += chunk;
      process.stdout.write(d);
      if (text.includes('Done (')) resolve();
    });
  });
  child.stderr.on('data', (d) => process.stderr.write(d));
  return { child, ready };
}

function consoleClient(server) {
  return {
    command: async (cmd) => {
      server.stdin.write(cmd + '\n');
      await sleep(120);
    },
    close: () => { server.stdin.write('stop\n'); }
  };
}

function connectBot(username) {
  const bot = mineflayer.createBot({ host: HOST, port: PORT, version: VERSION, username, auth: 'offline' });
  const origWrite = bot._client.write.bind(bot._client);
  bot._client.write = (name, ...args) => {
    if (String(name).includes('teleport')) {
      console.log('SUPPRESSED-TELEPORT-WRITE', name, JSON.stringify(args));
      return;
    }
    return origWrite(name, ...args);
  };
  return withTimeout(new Promise((resolve, reject) => {
    bot.once('spawn', () => resolve(bot));
    bot.once('error', reject);
    bot.once('end', () => reject(new Error(username + ' disconnected before spawn')));
  }), 60000, 'connect ' + username);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout: ' + label)), ms))
  ]);
}

function lookFields(from, to) {
  const dx = to.entity.position.x - from.entity.position.x;
  const dz = to.entity.position.z - from.entity.position.z;
  const dy = (to.entity.position.y + 1.6) - (from.entity.position.y + 1.6);
  const yaw = Math.atan2(-dx, dz) * 180 / Math.PI;
  const pitch = -Math.atan2(dy, Math.hypot(dx, dz)) * 180 / Math.PI;
  return { yaw, pitch, flags: { onGround: from.entity.onGround, hasHorizontalCollision: false } };
}

async function teleportVerified(rcon, name, bot, x, y, z) {
  for (let attempt = 0; attempt < 6; attempt++) {
    await rcon.command(`execute as ${name} run tp @s ${x} ${y} ${z}`);
    await sleep(350);
    const p = bot.entity.position;
    if (Math.abs(p.x - x) < 3 && Math.abs(p.y - y) < 4 && Math.abs(p.z - z) < 3) return;
  }
  throw new Error('teleport failed for ' + name + ' at ' + JSON.stringify(bot.entity.position));
}

async function equipSlot(bot, name, slot) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const from = bot.inventory.slots.findIndex((s) => s && s.name === name);
    if (from >= 0) {
      try { await bot.moveSlotItem(from, 36 + slot); return; } catch (e) { /* retry */ }
    }
    await sleep(150);
  }
  throw new Error('could not equip ' + name + ' into slot ' + slot);
}

async function equipMacesByOrder(bot, densitySlot, breachSlot) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const maces = bot.inventory.slots
      .map((it, i) => (it && it.name === 'mace' ? i : -1))
      .filter((i) => i >= 0);
    if (maces.length >= 2) {
      try {
        await bot.moveSlotItem(maces[0], 36 + densitySlot);
        await bot.moveSlotItem(maces[1], 36 + breachSlot);
        return;
      } catch (e) { /* retry */ }
    }
    await sleep(150);
  }
  throw new Error('could not equip two maces');
}

function wrapDeg(d) {
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

/** Polar-style detector. Returns violations with tick + evidence. */
function polarCheck(trace, trial) {
  const violations = [];
  const attacks = trace.sent.filter((x) => x.packet === 'use_entity' && x.fields.mouse === 1);
  const looks = trace.sent.filter((x) => x.packet === 'look');

  let prevLook = null;
  for (const look of looks) {
    if (!prevLook || look.tick - prevLook.tick > 3) { prevLook = look; continue; }
    const dyaw = Math.abs(wrapDeg(look.fields.yaw - prevLook.fields.yaw));
    const dpitch = Math.abs(look.fields.pitch - prevLook.fields.pitch);
    // Polar KillAura horizontal/vertical max + generous human tolerance.
    if (dyaw > 75 || dpitch > 75) {
      violations.push({ tick: look.tick, check: 'rotation', detail: `yaw ${dyaw.toFixed(1)} pitch ${dpitch.toFixed(1)}` });
    }
    prevLook = look;
  }

  let prevHitTick = -99;
  for (const hit of trace.damage) {
    if (hit.tick - prevHitTick < 2 && !(trial.id.includes('spam') && hit.tick - prevHitTick >= 1)) {
      violations.push({ tick: hit.tick, check: 'attack-timing', detail: `hit ${hit.tick - prevHitTick} ticks after previous` });
    }
    prevHitTick = hit.tick;

    const sample = trace.motion.filter((m) => m.tick <= hit.tick).pop();
    if (sample && sample.victimPos) {
      const dx = sample.pos.x - sample.victimPos.x;
      const dy = sample.pos.y - sample.victimPos.y;
      const dz = sample.pos.z - sample.victimPos.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 3.7) violations.push({ tick: hit.tick, check: 'reach', detail: `distance ${dist.toFixed(2)}` });
    }
  }

  let prevSlot = null;
  let prevSlotTick = -99;

  for (const sw of trace.sent.filter((x) => x.packet === 'held_item_slot')) {
    if (prevSlot !== null && sw.fields.slotId === prevSlot && sw.tick - prevSlotTick <= 2) {
      violations.push({ tick: sw.tick, check: 'inventory', detail: `duplicate slot ${sw.fields.slotId}` });
    }
    prevSlot = sw.fields.slotId;
    prevSlotTick = sw.tick;
  }

  return violations;
}

async function setupWorld(rcon, trial, attackerBot, victimBot) {
  await rcon.command('gamerule keepInventory true');
  await rcon.command('gamerule doFireTick false');
  await rcon.command('gamerule doMobSpawning false');
  await rcon.command('time set day');
  await rcon.command('weather clear');
  await rcon.command('op attacker');
  await rcon.command('op victim');

  await rcon.command('say SETUP-START');
  await rcon.command('fill -10 3 -10 10 3 10 minecraft:stone');
  const elytra = !!(trial && trial.id.includes('elytra'));
  await teleportVerified(rcon, 'attacker', attackerBot, 0, elytra ? 30 : 6, 0);
  await teleportVerified(rcon, 'victim', victimBot, 0, 4, -2);
  if (!elytra) await rcon.command('effect give attacker minecraft:slow_falling 999 255 true');
  await rcon.command('effect give attacker minecraft:saturation 999 255 true');
  await rcon.command('effect give victim minecraft:instant_health 1 255 true');

  await rcon.command('clear attacker');
  await rcon.command('clear victim');
  await rcon.command('give attacker minecraft:netherite_spear[minecraft:enchantments={"minecraft:lunge":3}] 1');
  const windburst = !!(trial && trial.id.includes('windburst'));
  if (windburst) {
    await rcon.command('give attacker minecraft:mace[minecraft:enchantments={"minecraft:density":5,"minecraft:wind_burst":3}] 1');
  } else {
    await rcon.command('give attacker minecraft:mace[minecraft:enchantments={"minecraft:density":5}] 1');
    await rcon.command('give attacker minecraft:mace[minecraft:enchantments={"minecraft:breach":4}] 1');
  }
  await rcon.command('give attacker minecraft:wind_charge 8');
  if (elytra) {
    await rcon.command('give attacker minecraft:elytra 1');
    await rcon.command('give attacker minecraft:diamond_chestplate 1');
    await rcon.command('give attacker minecraft:firework_rocket 16');
  }
  await rcon.command('give victim minecraft:diamond_sword 1');
  await rcon.command('give victim minecraft:totem_of_undying 2');
  await sleep(400);
  await equipSlot(attackerBot, 'netherite_spear', 0);
  await equipSlot(attackerBot, 'wind_charge', 2);
  if (windburst) await equipSlot(attackerBot, 'mace', 3);
  else await equipMacesByOrder(attackerBot, 1, 4);
  if (elytra) {
    const elytraStack = attackerBot.inventory.slots.find((it) => it && it.name === 'elytra');
    if (!elytraStack) throw new Error('elytra not in inventory');
    await attackerBot.equip(elytraStack, 'torso');
    await equipSlot(attackerBot, 'firework_rocket', 5);
  }
}

function varintBytes(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return Buffer.from(out);
}

function rawClientCommand(bot, actionId) {
  const body = Buffer.concat([varintBytes(0x0b), varintBytes(actionId)]);
  bot._client.writeRaw(Buffer.concat([varintBytes(body.length), body]));
}

async function replay(bot, sequence, tickRef, trace, victim, rcon) {
  return new Promise((resolve) => {
    let index = 0;
    const start = tickRef.tick;
    let useSequence = 1;
    const onTick = () => {
      const t = tickRef.tick - start;
      while (index < sequence.length && sequence[index].tick <= t) {
        const step = sequence[index++];
        const fields = { ...(step.fields || {}) };
        let packet = step.packet;

        if (packet === 'look' && fields.aim) {
          bot.lookAt(victim.entity.position, true);
          Object.assign(fields, {
            yaw: bot.entity.yaw,
            pitch: bot.entity.pitch,
            flags: { onGround: bot.entity.onGround, hasHorizontalCollision: false }
          });
          delete fields.aim;
        }
        if (packet === 'stab') {
          packet = 'block_dig';
          fields.status = 7;
          fields.location = fields.location || { x: 0, y: 0, z: 0 };
          fields.face = fields.face === undefined ? 0 : fields.face;
          fields.sequence = fields.sequence === undefined ? useSequence++ : fields.sequence;
        }
        if (packet === 'attack-if-near') {
          const d = bot.entity.position.distanceTo(victim.entity.position);
          if (d <= (fields.maxDistance || 3.2)) {
            bot._client.write('use_entity', {
              target: victim.entity.id, mouse: 1, hand: 0, sneaking: false,
            });
            trace.sent.push({ tick: t, packet: 'use_entity', fields: { target: victim.entity.id, mouse: 1, hand: 0 } });
          }
          packet = 'wait';
        } else if (packet === 'attack') {
          packet = 'use_entity';
          if (fields.target === undefined) fields.target = victim.entity.id;
          if (fields.mouse === undefined) fields.mouse = 1;
          if (fields.hand === undefined) fields.hand = 0;
          if (fields.sneaking === undefined) fields.sneaking = false;
        }
        if (packet === 'use_item') {
          if (fields.sequence === undefined) fields.sequence = useSequence++;
          if (fields.hand === undefined) fields.hand = 0;
          if (fields.rotation === undefined) {
            const look = lookFields(bot, victim);
            fields.rotation = { x: look.pitch, y: look.yaw };
          }
        }

        if (packet === 'server_command') {
          rcon.command(String(fields.command)).catch((e) => trace.errors.push(String(e)));
        } else if (packet === 'client_command') {
          try { rawClientCommand(bot, fields.actionId); } catch (e) { trace.errors.push(String(e)); }
        } else if (packet === 'equip') {
          const stack = bot.inventory.slots.find((it) => it && it.name === fields.item);
          if (!stack) trace.errors.push('no item for equip: ' + fields.item);
          else bot.equip(stack, fields.destination).catch((e) => trace.errors.push(String(e)));
        } else if (packet !== 'wait') {
          try { bot._client.write(packet, fields); } catch (e) {
            trace.errors.push(String(e));
          }
        }
        trace.sent.push({ tick: t, packet, fields });
      }
      if (index >= sequence.length) {
        bot.setControlState('forward', false);
        bot.setControlState('sprint', false);
        bot.off('physicsTick', onTick);
        resolve();
      }
    };
    bot.on('physicsTick', onTick);
  });
}

function observe(bot, victim, ticks, tickRef, trace) {
  return new Promise((resolve) => {
    const start = tickRef.tick;
    let lastHealth = victim.health;
    const onTick = () => {
      const t = tickRef.tick - start;
      const v = bot.entity.velocity;
      const speed = Math.hypot(v.x, v.y, v.z);
      if (victim.health < lastHealth) {
        trace.damage.push({ tick: t, amount: lastHealth - victim.health, victimHealth: victim.health });
      }
      lastHealth = victim.health;
      if (speed > 0.01 || t % 5 === 0) {
        const p = bot.entity.position;
        const vp = victim.entity.position;
        trace.motion.push({ tick: t, x: v.x, y: v.y, z: v.z, speed, pos: { x: p.x, y: p.y, z: p.z }, victimPos: { x: vp.x, y: vp.y, z: vp.z } });
      }
      if (t >= ticks) {
        bot.off('physicsTick', onTick);
        resolve();
      }
    };
    bot.on('physicsTick', onTick);
  });
}

function classify(trace, expect) {
  const totalDamage = trace.damage.reduce((s, d) => s + d.amount, 0);
  const maxUp = trace.motion.reduce((m, x) => Math.max(m, x.y), 0);
  const maxSpeed = trace.motion.reduce((m, x) => Math.max(m, x.speed || 0), 0);
  const first = trace.motion.find((x) => x.pos);
  const last = [...trace.motion].reverse().find((x) => x.pos);
  const displacement = first && last ? Math.hypot(last.pos.x - first.pos.x, last.pos.z - first.pos.z) : 0;
  const result = { totalDamage, damageEvents: trace.damage.length, maxUpwardVelocity: maxUp, maxSpeed, displacement };
  result.pass = true;
  if (expect.damageAtLeast !== undefined && totalDamage < expect.damageAtLeast) result.pass = false;
  if (expect.damageEventsAtLeast !== undefined && trace.damage.length < expect.damageEventsAtLeast) result.pass = false;
  if (expect.lungeBoost === true && displacement < 0.8) result.pass = false;
  if (expect.lungeBoost === false && displacement >= 2.5) result.pass = false;
  result.reason = result.pass ? 'ok' : 'expectation mismatch';
  return result;
}

async function loadExperiments(filter) {
  const dir = path.join(__dirname, '..', 'experiments');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  const all = [];
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const trial of data) all.push({ ...trial, file });
  }
  return filter ? all.filter((t) => t.id.includes(filter) || t.file.includes(filter)) : all;
}

async function main() {
  const onlyArg = process.argv.find((a) => a.startsWith('--only='));
  const only = onlyArg ? onlyArg.split('=')[1] : null;
  fs.mkdirSync(RESULTS_DIR, { recursive: true });

  const { child: server, ready } = startServer();
  console.log('server starting');
  await withTimeout(ready, 180000, 'server ready');
  console.log('server ready');
  const rcon = consoleClient(server);
  await sleep(1000);
  const victim = await connectBot('victim');
  const attacker = await connectBot('attacker');
  const tickRef = { tick: 0 };
  attacker.on('physicsTick', () => { tickRef.tick++; });

  console.log('bots connected');
  await setupWorld(rcon, null, attacker, victim);
  await sleep(1000);

  const trials = await loadExperiments(only);
  const summary = [];
  for (const trial of trials) {
    const repeat = trial.repeat || 1;
    for (let i = 0; i < repeat; i++) {
      console.log('trial', trial.id, i);
      await withTimeout(setupWorld(rcon, trial, attacker, victim), 120000, 'setup ' + trial.id);
      await sleep(400);
      if (trial.id.includes('elytra')) {
        await rcon.command('tp attacker 0 30 0');
        await sleep(60);
      }
      const trace = { id: trial.id, repeat: i, file: trial.file, sent: [], damage: [], motion: [], errors: [], positions: {} };
      trace.held = [0,1,2,3,4,5,6,7,8].map((i) => {
        const s = attacker.inventory.slots[36 + i];
        return s ? s.name + (s.enchantments || []).map((e) => ':' + e.name).join('') : 'empty';
      });
      trace.positions.attacker = { ...attacker.entity.position };
      trace.positions.victim = { ...victim.entity.position };
      const lastStepTick = (trial.sequence || []).reduce((m, x) => Math.max(m, x.tick || 0), 0);
      const observeTicks = Math.max(trial.observeTicks || 40, lastStepTick + 30);
      const observer = withTimeout(observe(attacker, victim, observeTicks, tickRef, trace), 30000, 'observe ' + trial.id);
      await withTimeout(replay(attacker, trial.sequence || [], tickRef, trace, victim, rcon), 30000, 'replay ' + trial.id);
      await observer;
      const verdict = classify(trace, trial.expect || {});
      const polar = polarCheck(trace, trial);
      summary.push({ id: trial.id, repeat: i, ...verdict, polarViolations: polar.length, polar });
      fs.writeFileSync(path.join(RESULTS_DIR, `${trial.id}.${i}.jsonl`),
        [JSON.stringify({ event: 'positions', attacker: trace.positions.attacker, victim: trace.positions.victim, held: trace.held })].concat(
        trace.sent.map((x) => JSON.stringify({ event: 'sent', ...x })).concat(
          trace.damage.map((x) => JSON.stringify({ event: 'damage', ...x })),
          trace.motion.map((x) => JSON.stringify({ event: 'motion', ...x }))
        )).join('\n') + '\n');
      console.log(`${trial.id}#${i} damage=${verdict.totalDamage} events=${verdict.damageEvents} up=${verdict.maxUpwardVelocity.toFixed(2)} ${verdict.pass ? 'PASS' : 'FAIL'}`);
    }
  }
  fs.writeFileSync(path.join(RESULTS_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  const polarReport = {
    mode: 'Polar-style simulation (no real Polar plugin available for 1.21.11 Fabric)',
    reference: 'FDPClient polar.txt KillAura section',
    trials: summary.map((x) => ({ id: x.id, repeat: x.repeat, violations: x.polar })),
    totalViolations: summary.reduce((n, x) => n + x.polarViolations, 0)
  };
  fs.writeFileSync(path.join(RESULTS_DIR, 'polar-report.json'), JSON.stringify(polarReport, null, 2));
  console.log(`results: ${RESULTS_DIR}`);
  victim.quit();
  attacker.quit();
  rcon.close();
  await sleep(1000);
}

setTimeout(() => { console.error('global timeout'); process.exit(2); }, 600000).unref();
main().catch((e) => { console.error(e); process.exit(1); });
