# Batched fixing

Batched fixing closes audit findings in groups that share a cause, and proves each group once. It started on 2026-12-24, because fixing one finding at a time was too slow and the oracle had missed the bugs that the audits found.

## What we are testing

The experiment asks two questions:

1. **Is it faster?** A batch writes its tests together, fixes shared causes together, and runs the slow checks once.
2. **Does it harden the engine?** Each batch also teaches the oracle to find its bugs, so the same kind of bug can't return unseen.

It works if a batch closes all its findings with no speed or memory regression, and the hardened oracle fails on the engine from before the batch. It fails if fixes in one batch keep breaking each other, or if review sends most of the work back.

## Roles

- **Overseer:** the main Claude session. It picks the batch, writes the briefs, reviews every diff, merges the work, runs the gate and keeps this page current. It doesn't accept a result that it hasn't run.
- **Agents:** Opus 5.6 at high effort, at most three for each batch. Each has its own git worktree and hands back a diff. Agents don't commit.
- **Owner:** decides changes to public behavior that a finding leaves open, and when to commit.

One agent works on the oracle only. It starts from the unfixed engine and doesn't see the fixes, so the oracle proves the bugs independently.

## Steps

1. **Reproduce:** run each finding on the current engine, in dev and production.
2. **Pin:** write the tests and see them fail for the reason in the finding. Put a control that always passes beside each one.
3. **Harden the oracle:** add the missing shape to its worlds and model, and see it fail on the unfixed engine.
4. **Fix:** change the shared cause, and not each call that shows it.
5. **Merge and review:** the overseer reads each diff and joins them.
6. **Gate:** run everything below on the merged tree.
7. **Record:** update the status in [`API_AUDIT.md`](./API_AUDIT.md) and the log on this page.

## Gate

A batch is done when all of these pass on the merged tree:

| Check | Command | Passes when |
|---|---|---|
| Tests, types, lint, format, build | `pnpm verify` | everything is green |
| Pinned tests, dev and production | `npx vitest run --config bench/api-audit/vitest.config.ts` | the batch's own tests are green now, and red on the engine from before the batch. `safety.test.ts` also holds tests for findings that are open or accepted, and those stay red |
| Oracle | `node bench/net-oracle/run.mjs`, also with `--prod` | green now, and the new checks are red on the engine from before the batch |
| Planted bugs | `node bench/net-oracle/mutants.mjs`, also with `--prod` | every planted bug is caught, including one for each fix |
| Fuzzer | `node bench/fuzz.mjs`, also with `--prod` | no difference from its model |
| Memory | `node bench/mem/audit.mjs` | nothing over budget that wasn't before, and no leak |
| Speed | `node bench/ab/ref.mjs --null`, then `node bench/ab/ref.mjs` | no row is slower by more than the noise of the null run |

A slower row is run again alone with more rounds. If it stays slower, the fix is reworked, or the owner accepts the cost and the log says why.

## Batches

| Batch | Findings | State |
|---|---|---|
| 1. Queries | SAFE-26, SAFE-29, SAFE-30, SAFE-80, SAFE-113 | Done, in `9f2a1e1` |
| 2. Entities and components | SAFE-14, SAFE-16, SAFE-17, SAFE-18, SAFE-25, SAFE-114, SAFE-115, SAFE-116, SAFE-117 | Committed as `ac51da2` |
| 3. Change detection | SAFE-32, SAFE-33, SAFE-34, SAFE-69, SAFE-81, ACC-2, SAFE-118, SAFE-119, SAFE-120 to SAFE-123 | Closed |
| 4. Workers and memory | SAFE-82, SAFE-83, SAFE-88, SAFE-102 | Waiting |
| 5. Systems, events and observers | SAFE-52, SAFE-53, SAFE-54, SAFE-73 to SAFE-76 | Waiting |
| 6. Replay, Solid, stepper and primitives | SAFE-59, SAFE-70, SAFE-89, SAFE-103, SAFE-105, SAFE-107, SAFE-110 | Waiting |

After these come the caller mistakes, and then an audit of the internals. The internal audit checks rules that the engine must always keep, such as one row for each live entity that has components.

## Log

### Batch 1. Queries

Started and finished on 2026-12-24, from `46445db`. Three agents: query terms (SAFE-26, SAFE-30), disabled rows and workers (SAFE-29, SAFE-80), and the oracle.

**Result:** the four findings are fixed, and so is SAFE-113, which the new oracle layer found. The layer fails on the old engine for the original four, in both builds, and passes now.

**Speed:** one benchmark row is slower. `iter/sparse_mixed_where` went from 11.8 to 12.7 ns for each entity, about 6%. The old engine skipped the `where` test there, and that was the bug. In that row every entity changes archetype, which is the worst case. A second way to write the lookup didn't help, so the simple one stays. The owner saw the cost and had the batch committed.

**Memory:** nothing over budget and no leak. Two old leaks are gone: a bounded `hierarchy` and a fresh `where`, built each frame.

**What we learned:**

- **Review found what the checks didn't.** The first fix of SAFE-29 made `cols.arch.entityCount` wrong, and every test and the oracle passed. The oracle now holds that case.
- **Plant each fix's bug before you trust the oracle.** The planted `cols.arch` bug got past the new layer at first.
- **The oracle agent must not see the fixes.** Its layer found SAFE-113 because it tested the rule, and not the four known cases.
- **Slow checks run side by side.** `mutants.mjs` now runs several planted bugs at a time, and `--jobs=N` sets how many. Only the speed comparison runs alone.

**Left for the owner:** nothing throws `SPARSE_CACHE_KEY_OVERFLOW` any more, and removing it is a public change.

### Batch 2. Entities and components

Started 2026-12-24 from `9f2a1e1`. Three agents: moves (SAFE-16, SAFE-17), ids (SAFE-14, SAFE-18, SAFE-25), and the oracle. SAFE-14 joined because it shares a cause with SAFE-18: `undefined` and `0` both turn into the id of the first entity.

A retired slot must not be used again, because an old id could then name a new entity without an error.

**Found by the oracle, not by an audit:**

- **N3, now SAFE-114:** after a load or a rollback, an id that never existed can read as alive, and one id can be given out twice. Went to the ids agent.
- **N1, now SAFE-115:** a component made from a ref with fewer fields throws, and leaves a half-made entity. Went to the moves agent.
- **N2, now SAFE-116:** a ref as template overrides compiles and always throws. Went to the moves agent.

**A fault in our tool:** `mutants.mjs` counted a timeout as a catch, so a busy machine could make the oracle look better than it is. The catches of batch 1 were real: each one has its own error message. A timeout is no longer a catch.

**Found in review, after every agent's tests passed:**

- The SAFE-16 fix reads values into shared buffers. A getter that writes while its own values are read mixes the values of two entities, and dev is silent. Sent back, and dev names it now.
- SAFE-17 is still open for one path: `commands.disable(e)` and then a removal of the last component, in one flush, ends enabled. The owner decided on 2026-12-24 that `disable` works on an entity with no components, which closes it.

**A second fault in our tool:** `run.mjs` wrote its dev and production builds to one file, so two runs side by side could test the same build. Each build has its own file now. The batch 1 oracle ran again, one build after the other, and both pass.

**Result:** all findings of the batch are fixed. The new `--entities` layer of the oracle fails on the old engine for each of them, in both builds, and passes now. Every planted bug is caught in both builds. Nothing is over the memory budget and nothing leaks.

**Speed, for the owner to accept:** each value is now read before a row moves, and the queues copy it at the call. That costs time:

| Row | Before | After |
|---|---|---|
| `host/drain_spawn_despawn` | 60.9 ns | 74.7 ns |
| `struct/overwrite_valued` | 34.4 ns | 39.6 ns |
| `cmd/replace_10000` | 44.3 ns | 49.1 ns |
| `cmd/spawn_despawn_1000` | 27.8 ns | 31.1 ns |
| `struct/add_remove_valued` | 33.4 ns | 37.6 ns |
| `struct/addComponent_valued` | 63.2 ns | 67.3 ns |
| `iter/sparse_forEachEntity_1` | 5.1 ns | 5.5 ns |
| `iter/sparse_mixed` | 12.0 ns | 12.8 ns |
| `struct/spawnBundle_2` | 100.6 ns | 91.2 ns, faster |

The sparse walks read the slot tables again for each entity, because a spawn in the callback can move them. Plain dense walks, `isAlive`, `spawn` and `despawn` cost the same.

**What we learned:**

- **Two planted bugs escaped at first.** The oracle compared the hashes of equal worlds, so it couldn't see a hash that misses state. It also gave the host queue a fresh object each time. Both are closed.
- **Suspect the benchmark too.** `iter/forEachEntity` looked twice as slow, because it summed ids and the sum went past 32 bits. It sums slot numbers now, and both engines are equal.
- **SAFE-117 is pinned by tests only.** The oracle never sets `maxBytes`, so it cannot see a refused archetype. Batch 4 must add that.
- **The field calls now check the id in production.** The owner chose this: `getField`, `setField` and `updateField` refuse an id that is not alive, and refs and cursors stay unchecked. `getField` went from 10.7 to 11.7 ns, `setField` from 12.0 to 12.9 ns, and a sparse `getField` from 9.9 to 10.6 ns. Tests and planted bugs pin it.

### Batch 3. Change detection

Started 2026-12-24 from `7c5f7b2`. Three agents: stamps (SAFE-32, SAFE-33, SAFE-81, ACC-2), clocks (SAFE-34, SAFE-69), and the oracle. ACC-2 joined because it shares a cause with the stamps: `markChanged` records the row and not the archetype, so `changed()` misses it.

**Decided by the owner on 2026-12-24:**

- **Enabling an entity counts as a change at every grain.** Entity `onSet` then also fires after a disable and enable with no edit.
- **`changed()` on the host reports what changed since the previous `update()` ended.** A host that reads only after every second update misses the changes of the skipped one.
- **An archetype `onSet` observer hears the writes of other observers.** Two observers that both write the component they both watch then fire every frame. One observer that writes its own component still fires once.
- **A fourth agent fixes two more bugs that the batch found:** an entity `onSet` that is lost in a frame where the drain scans, and `markChanged` on a sparse component, which does nothing.
- **Entity `onSet` on a sparse component fires once after a write, a remove and an add in one frame,** as it does on a dense one. A sparse component has no `onAdd`, so nothing else would report the new value.

**Found by the oracle, not by a test or a review:** an unrelated system that throws stopped the clock of a set, so the set reported a change twice. It came from our own fix of SAFE-34, and it is fixed.

**Found while fixing:** SAFE-118 to SAFE-123. All are fixed. The last three came in a follow-up on 2026-12-25, with the rest of ACC-2.

**Result:** all findings of the batch are fixed. The new `--changes` layer of the oracle fails on the old engine in both builds, and passes now.

**Memory:** nothing is over budget and nothing leaks. Two costs are new, and only for a component that an entity `onSet` observes. An overwrite or an enable takes about 30 bytes, like `setField`. A write, a remove and an add in one frame takes 60 to 100 bytes. Sets with conditions took 1.3 KB a frame in a test and take none now.

**Speed, accepted by the owner on 2026-12-25:**

| Row | Before | After | Why |
|---|---|---|---|
| `cmd/replace_10000` | 48.9 ns | 52.7 ns | the flush must tell a new component from a replaced one |
| `struct/overwrite_valued` | 34.5 ns | 35.8 ns | an overwrite is reported now |
| `sched/update_20noop` | 202 ns | 213 ns | each system reads its clock after it runs |
| `sparse/hasSparse` | 4.9 ns | 5.2 ns | unknown, its code is the same |

**What we learned:**

- **The memory audit had no case for the new paths.** The first version of the set clocks doubled the garbage of a gated frame, and the audit passed. The `change/` cases cover it now.
- **An oracle run has its own build file.** Two runs side by side could still delete or replace each other's build.
- **Three planted bugs escaped at first.** The oracle never enabled an enabled entity, and rarely brought a sparse component back. It does both now.
- **The follow-up found two more blind spots.** The oracle didn't check which members of a set run, and it accepted a visit to an archetype with no rows. It checks both now, and that found a second path of SAFE-123, the queued despawn.
- **A walk keeps the archetypes it started with.** An older test pins that, so a fix for an empty visit belongs in the list and not in the walk.
