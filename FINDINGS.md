# Findings (vanilla 1.21.11, offline bots)

Source runs:
- Full matrix: https://github.com/FrameFlags/mc-sequence-lab/actions/runs/46112523290
- Lunge displacement sweep: https://github.com/FrameFlags/mc-sequence-lab/actions/runs/46114054055

## Setup that finally worked

- Server is spawned by `bots/run.js` from `server/` and driven through stdin (RCON was unreliable in CI).
- Server config: offline mode, flat world with an explicit `fill` platform, RCON irrelevant.
- Attacker hotbar: slot 0 Lunge 3 netherite spear, slot 1 Density 5 mace, slot 2 wind charges.
- Victim: diamond sword + two totems.
- All packets are raw writes on `physicsTick`; `use_entity` mouse=1 is attack, `block_dig` status=7 is the vanilla spear STAB.

## Lunge

| sequence | damage | observed impulse/displacement |
|---|---:|---:|
| normal `use_entity` attack | 5 | none |
| empty/wind-charge pre-swap then spear | 5 | none |
| raw STAB (`block_dig` status 7) | 5 | none measured by mineflayer's own velocity/position |

Conclusion: Lunge is a `post_piercing_attack` effect and did not fire through the normal attack packet. The mod now calls `ClientPlayerInteractionManager.attackWithPiercingWeapon(...)`, which is the exact vanilla client path that sends STAB. Mineflayer cannot reliably observe self-impulse, so the remaining proof needs the Fabric probe / a real Meteor client run.

## Double pop

| sequence | damage events |
|---|---:|
| spear charge 3 ticks + same-tick mace swap + attack | 1 |
| mace swapped one tick early | 1 |
| spear attack then mace attack | 1 |

Conclusion: the same-tick swap cancels the spear charge, and the mace smash never landed as a second damage event. The mod now primes the mace one tick before the smash, rechecks airborne/fall state, and aborts stale primed states.

## Next experiment

Add the server-side Fabric mixin probe (packet arrival, held slot, damage source, tick) and rerun with the real Meteor client rather than raw mineflayer packets.
