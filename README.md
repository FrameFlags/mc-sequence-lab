# mc-sequence-lab

Reproducible local lab for Minecraft 1.21.11 combat sequence questions:

- Does spear **Lunge** fire on a normal attack, a spear stab, or only after a pre-swap?
- What exact packet order makes **double pop** (spear hit → mace smash) work?

No Mojang login, no credentials: the server runs offline and bots use `auth: 'offline'`.

## Layout

- `server/setup.sh` — downloads the vanilla 1.21.11 server jar and writes offline config
- `bots/run.js` — RCON setup + raw-packet mineflayer replay on `physicsTick`
- `experiments/*.json` — data-driven trials
- `results/` — JSONL traces and `summary.json`
- `.github/workflows/experiments.yml` — runs the same experiments in CI and uploads artifacts

## Local quickstart

```bash
JAVA_HOME="$(/usr/libexec/java_home -v 21)" ./server/setup.sh
npm install
JAVA_HOME="$(/usr/libexec/java_home -v 21)" ./server/start.sh &
node bots/run.js
```

Results: `results/<run-id>/*.jsonl`, `results/summary.json`.

## Trial schema

```json
{
  "id": "lunge-baseline",
  "repeat": 3,
  "setup": { "held": "netherite_spear:lunge3", "fallHeight": 0 },
  "sequence": [
    { "tick": 0, "packet": "held_item_slot", "fields": { "slotId": 0 } },
    { "tick": 0, "packet": "look", "fields": { "yaw": 0, "pitch": 0 } },
    { "tick": 1, "packet": "attack", "fields": {} }
  ],
  "expect": { "damageAtLeast": 1, "lungeBoost": false }
}
```

`packet` is one of: `held_item_slot`, `look`, `attack` (`use_entity` mouse=1), `use_item`, `arm_animation`, `wait`.

## Safety

Never put real account names/passwords here. The RCON password is generated per run and is never committed.
