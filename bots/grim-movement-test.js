'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const mineflayer = require('mineflayer');

const HOST = '127.0.0.1';
const PORT = 25566;
const SERVER_DIR = path.join(__dirname, '..', 'grim-test');
const RESULTS = path.join(__dirname, '..', 'results');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  const child = spawn('java', ['-Xmx2G', '-jar', 'paper.jar', 'nogui'], {
    cwd: SERVER_DIR,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let log = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 120000);
    const onData = (d) => {
      const text = d.toString();
      log += text;
      if (text.includes('Done (')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('error', reject);
  });
  return { child, ready, getLog: () => log };
}

function alertsSince(logFn, offset) {
  return logFn().slice(offset).split('\n')
    .map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''))
    .filter((l) => /GrimAC|failed |Violation|vl=/i.test(l));
}

async function connect(name) {
  const bot = mineflayer.createBot({ host: HOST, port: PORT, version: '1.21.11', username: name, auth: 'offline' });
  await new Promise((resolve, reject) => {
    bot.once('spawn', resolve);
    bot.once('error', reject);
  });
  return bot;
}

async function main() {
  fs.mkdirSync(RESULTS, { recursive: true });
  const server = startServer();
  await server.ready;

  const cmd = async (c) => {
    server.child.stdin.write(c + '\n');
    await sleep(150);
  };

  await cmd('fill -16 62 -16 16 62 16 minecraft:stone');
  await cmd('gamerule keepInventory true');
  await cmd('difficulty peaceful');

  const attacker = await connect('Icy');
  const victim = await connect('Victim');
  await sleep(1200);

  await cmd('tp Icy -4 70 0');
  await cmd('tp Victim -4 63 0');
  await cmd('give Icy minecraft:mace 1');
  await sleep(1000);

  const results = {};
  const target = victim.entity.id;
  const reset = async (y) => {
    await cmd(`tp Icy -4 ${y} 0`);
    await sleep(1000);
  };

  const sample = async (name, fn) => {
    const start = server.getLog().length;
    await fn();
    results[name] = alertsSince(server.getLog, start);
  };

  // Control 1: stand still on the platform with no attack.
  await reset(63);
  await sample('grounded_idle', async () => { await sleep(2500); });

  // Control 2: walk on the ground and attack once.
  await reset(63);
  await sample('grounded_walk_attack', async () => {
    attacker.lookAt(victim.entity.position.offset(0, 1, 0), true);
    attacker.setControlState('forward', true);
    await sleep(500);
    attacker._client.write('use_entity', { target, mouse: 1, hand: 0 });
    await sleep(1500);
    attacker.setControlState('forward', false);
  });

  // Control 3: jump and move in air with no attack.
  await reset(63);
  await sample('airborne_no_attack', async () => {
    attacker.setControlState('jump', true);
    attacker.setControlState('forward', true);
    await sleep(2000);
    attacker.setControlState('forward', false);
    attacker.setControlState('jump', false);
    await sleep(500);
  });

  // Target case: jump/move in air, then attack once with a mace.
  await reset(70);
  await sample('airborne_single_attack', async () => {
    attacker.lookAt(victim.entity.position.offset(0, 1, 0), true);
    attacker.setControlState('jump', true);
    attacker.setControlState('forward', true);
    await sleep(500);
    attacker._client.write('use_entity', { target, mouse: 1, hand: 0 });
    await sleep(1500);
    attacker.setControlState('forward', false);
    attacker.setControlState('jump', false);
  });

  // Control 4: airborne movement with a lookAt but no attack.
  await reset(70);
  await sample('airborne_look_no_attack', async () => {
    attacker.lookAt(victim.entity.position.offset(0, 1, 0), true);
    attacker.setControlState('jump', true);
    attacker.setControlState('forward', true);
    await sleep(500);
    attacker.setControlState('forward', false);
    attacker.setControlState('jump', false);
    await sleep(1500);
  });

  // Control 5: attack while airborne without moving.
  await reset(70);
  await sample('airborne_attack_no_move', async () => {
    attacker.lookAt(victim.entity.position.offset(0, 1, 0), true);
    attacker.setControlState('jump', true);
    await sleep(300);
    attacker._client.write('use_entity', { target, mouse: 1, hand: 0 });
    await sleep(1500);
    attacker.setControlState('jump', false);
  });

  // Target case: spam attacks while airborne.
  await reset(70);
  await sample('airborne_spam_attacks', async () => {
    attacker.lookAt(victim.entity.position.offset(0, 1, 0), true);
    attacker.setControlState('jump', true);
    attacker.setControlState('forward', true);
    await sleep(400);
    for (let i = 0; i < 8; i++) {
      attacker._client.write('use_entity', { target, mouse: 1, hand: 0 });
      await sleep(50);
    }
    await sleep(1000);
    attacker.setControlState('forward', false);
    attacker.setControlState('jump', false);
  });

  // Silent-rotation style: rotate the client view toward the target then attack.
  await reset(70);
  await sample('airborne_look_then_attack', async () => {
    attacker.lookAt(victim.entity.position.offset(0, 1, 0), true);
    attacker.setControlState('jump', true);
    await sleep(400);
    attacker._client.write('use_entity', { target, mouse: 1, hand: 0 });
    await sleep(1500);
    attacker.setControlState('jump', false);
  });

  const out = path.join(RESULTS, 'grim-movement-' + Date.now() + '.json');
  fs.writeFileSync(out, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
  console.log('results:', out);

  attacker.quit();
  victim.quit();
  server.child.stdin.write('stop\n');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
