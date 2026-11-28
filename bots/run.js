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

function rconConnect() {
  return new Promise((resolve, reject) => {
    const socket = net.connect(RCON_PORT, HOST);
    let id = 0;
    const pending = new Map();
    let authenticated = false;
    let buf = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readInt32LE(0);
        if (buf.length < 4 + len) break;
        const body = buf.slice(4, 4 + len);
        buf = buf.slice(4 + len);
        const packetId = body.readInt32LE(0);
        const type = body.readInt32LE(4);
        const payload = body.slice(8).toString('utf8').replace(/\0+$/, '');
        if (!authenticated) {
          authenticated = packetId !== -1;
          if (!authenticated) return reject(new Error('RCON auth failed'));
          return resolve(client);
        }
        const cb = pending.get(packetId);
        if (cb) {
          pending.delete(packetId);
          cb(payload);
        }
      }
    });

    socket.on('error', reject);

    function send(type, payload) {
      const body = Buffer.alloc(8 + Buffer.byteLength(payload) + 2);
      body.writeInt32LE(++id, 0);
      body.writeInt32LE(type, 4);
      body.write(payload, 8, 'utf8');
      const packet = Buffer.alloc(4 + body.length);
      packet.writeInt32LE(body.length, 0);
      body.copy(packet, 4);
      socket.write(packet);
      return id;
    }

    const client = {
      command(cmd) {
        return new Promise((res) => {
          const packetId = send(3, cmd);
          pending.set(packetId, res);
          // Vanilla sometimes coalesces/drops the empty ACK. The command is
          // already sent; never let the missing ACK stall the experiment.
          setTimeout(() => {
            if (pending.has(packetId)) { pending.delete(packetId); res(''); }
          }, 250);
        });
      },
      close() { socket.end(); }
    };

    socket.on('connect', () => send(3, RCON_PASSWORD));
  });
}

function connectBot(username) {
  const bot = mineflayer.createBot({ host: HOST, port: PORT, version: VERSION, username, auth: 'offline' });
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
    await rcon.command(`tp ${name} ${x} ${y} ${z}`);
    await sleep(350);
    const p = bot.entity.position;
    if (Math.abs(p.x - x) < 3 && Math.abs(p.y - y) < 4 && Math.abs(p.z - z) < 3) return;
  }
  throw new Error('teleport failed for ' + name + ' at ' + JSON.stringify(bot.entity.position));
}

async function setupWorld(rcon, trial, attackerBot, victimBot) {
  await rcon.command('gamerule keepInventory true');
  await rcon.command('gamerule doFireTick false');
  await rcon.command('gamerule doMobSpawning false');
  await rcon.command('time set day');
  await rcon.command('weather clear');
  await rcon.command('op attacker');
  await rcon.command('op victim');

  await rcon.command('fill -10 3 -10 10 3 10 minecraft:stone');
  await teleportVerified(rcon, 'attacker', attackerBot, 0, 6, 0);
  await teleportVerified(rcon, 'victim', victimBot, 0, 4, -2);
  await rcon.command('effect give attacker minecraft:slow_falling 999 255 true');
  await rcon.command('effect give attacker minecraft:saturation 999 255 true');
  await rcon.command('heal victim');

  await rcon.command('item replace entity attacker hotbar.0 with minecraft:netherite_spear{Enchantments:[{id:"minecraft:lunge",lvl:3}]} 1');
  await rcon.command('item replace entity attacker hotbar.1 with minecraft:mace{Enchantments:[{id:"minecraft:density",lvl:5}]} 1');
  await rcon.command('item replace entity attacker hotbar.2 with minecraft:wind_charge 8');
  await rcon.command('item replace entity attacker hotbar.3 with minecraft:air 1');
  await rcon.command('item replace entity victim hotbar.0 with minecraft:diamond_sword 1');
  await rcon.command('item replace entity victim offhand with minecraft:totem_of_undying 1');
  await rcon.command('item replace entity victim inventory.0 with minecraft:totem_of_undying 1');
}

async function replay(bot, sequence, tickRef, trace, victim) {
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
        if (packet === 'attack' || packet === 'stab') {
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

        if (packet !== 'wait') {
          try { bot._client.write(packet, fields); } catch (e) {
            trace.errors.push(String(e));
          }
        }
        trace.sent.push({ tick: t, packet, fields });
      }
      if (index >= sequence.length) {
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
      const velocityY = bot.entity.velocity.y;
      if (victim.health < lastHealth) {
        trace.damage.push({ tick: t, amount: lastHealth - victim.health, victimHealth: victim.health });
      }
      lastHealth = victim.health;
      if (Math.abs(velocityY) > 0.01) trace.motion.push({ tick: t, y: velocityY });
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
  const result = { totalDamage, damageEvents: trace.damage.length, maxUpwardVelocity: maxUp };
  result.pass = true;
  if (expect.damageAtLeast !== undefined && totalDamage < expect.damageAtLeast) result.pass = false;
  if (expect.damageEventsAtLeast !== undefined && trace.damage.length < expect.damageEventsAtLeast) result.pass = false;
  if (expect.lungeBoost === true && maxUp < 0.2) result.pass = false;
  if (expect.lungeBoost === false && maxUp >= 0.2) result.pass = false;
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

  let rcon = null;
  for (let attempt = 0; attempt < 20 && !rcon; attempt++) {
    try { rcon = await withTimeout(rconConnect(), 10000, 'rcon connect'); } catch (e) { console.log('rcon retry', attempt + 1, e.message); await sleep(1000); }
  }
  if (!rcon) throw new Error('RCON unavailable after 20 attempts');
  console.log('rcon connected');
  await rcon.command('say sequence lab connected');
  console.log('rcon command ok');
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
      const trace = { id: trial.id, repeat: i, file: trial.file, sent: [], damage: [], motion: [], errors: [], positions: {} };
      trace.positions.attacker = { ...attacker.entity.position };
      trace.positions.victim = { ...victim.entity.position };
      await withTimeout(replay(attacker, trial.sequence || [], tickRef, trace, victim), 30000, 'replay ' + trial.id);
      await withTimeout(observe(attacker, victim, trial.observeTicks || 40, tickRef, trace), 30000, 'observe ' + trial.id);
      const verdict = classify(trace, trial.expect || {});
      summary.push({ id: trial.id, repeat: i, ...verdict });
      fs.writeFileSync(path.join(RESULTS_DIR, `${trial.id}.${i}.jsonl`),
        [JSON.stringify({ event: 'positions', attacker: trace.positions.attacker, victim: trace.positions.victim })].concat(
        trace.sent.map((x) => JSON.stringify({ event: 'sent', ...x })).concat(
          trace.damage.map((x) => JSON.stringify({ event: 'damage', ...x })),
          trace.motion.map((x) => JSON.stringify({ event: 'motion', ...x }))
        )).join('\n') + '\n');
      console.log(`${trial.id}#${i} damage=${verdict.totalDamage} events=${verdict.damageEvents} up=${verdict.maxUpwardVelocity.toFixed(2)} ${verdict.pass ? 'PASS' : 'FAIL'}`);
    }
  }
  fs.writeFileSync(path.join(RESULTS_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(`results: ${RESULTS_DIR}`);
  victim.quit();
  attacker.quit();
  rcon.close();
}

setTimeout(() => { console.error('global timeout'); process.exit(2); }, 600000).unref();
main().catch((e) => { console.error(e); process.exit(1); });
