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
| 4. Workers and memory | SAFE-82, SAFE-83, SAFE-88, SAFE-102, SAFE-124 to SAFE-134, part of SAFE-84 and SAFE-85 | Committed as `71005bc` |
| 5. Systems, events and observers | SAFE-52, SAFE-53, SAFE-54, SAFE-73 to SAFE-76, SAFE-135 to SAFE-143, TIME-7, PLUG-7 | Committed as `e2ce8a9` |
| 6. Replay, Solid, stepper and primitives | SAFE-59, SAFE-60, SAFE-70, SAFE-89, SAFE-103, SAFE-105, SAFE-107, SAFE-110, SAFE-111, SAFE-144, SAFE-145, RES-17, and the oracle gaps of batch 5 | Committed as `17c9f13` |
| Clean-up of batches 1 to 6 | SAFE-7, SAFE-9, SAFE-13, SAFE-31, SAFE-56, SAFE-71, SAFE-84, SAFE-85, SAFE-146 to SAFE-167, TIME-4, TIME-6, TIME-8, RES-5, RES-6, ACC-12, COPY-4, COPY-6, GOOD-6, GOOD-8, GOOD-26, part of SAFE-19, SAFE-86 and HIDE-6 | Committed as `616cee6` |
| 7. Limits | GOOD-25 and the list in [Limits](#limits). GOOD-4 is done, in `976e9ae` | Put off by the owner on 2026-12-25, except GOOD-4 |
| 8. Speed ideas from PostgreSQL | The list in [Speed ideas from PostgreSQL](#speed-ideas-from-postgresql). They are ideas, not audit findings | Done on 2026-12-27, for 0.7.0 |

After these come the caller mistakes, and then an audit of the internals. The internal audit checks rules that the engine must always keep, such as one row for each live entity that has components.

## Limits

Batch 7 goes through every limit that the engine sets itself, and removes it, gives it to the developer, or writes down why it must stay. The hard part is the code that relies on a limit, because that code can go wrong without an error once the limit is gone.

For example, an entity id keeps its slot number in 20 bits. `core/ecs/utils/arrays.ts` and `plugins/observers/observer_registry.ts` each have their own copy of that 20, and the sort in `arrays.ts` handles exactly 20 bits. With wider ids both files still compile, and entities come out in the wrong order.

### The limits

Start at the top. The first ones hurt correct programs today, and the last ones cost the most to change.

| Limit | Why it is there | Can the developer change it |
|---|---|---|
| Twice `memory.entities` as the most live entities | Room for a world that grows past the guess of the developer, and an error for one that never stops | Yes, with `memory.entities` |
| 256 slots in the event, command and action rings, and 15 bytes of payload in a slot | A default, and a slot of 16 bytes | No |
| 128 dense components in a world | The component mask has four words in shared memory, and sparse ids start at 128 | No |
| 65,536 rounds of observers in one flush | A guard against observers that trigger each other forever | No |
| 4 MiB as the least that a world asks for by itself | `LEAST_RESERVED_BYTES`, a round number from batch 4. Below it, the world throws the error of the runtime | Yes, with `maxBytes` |
| 2 GiB for a world | `alignUp` rounds with signed 32-bit numbers. The stored offsets are unsigned and reach 4 GiB | Only lower, with `maxBytes` |
| 1,048,576 entity slots, and 2,046 uses of each slot | An entity id is one 31-bit number: 20 bits for the slot, 11 for its use | No |

`maxFixedSteps`, `joinTimeoutMs`, `stackBytes`, `minRows` and `memory.columnCapacity` have defaults that the developer can change. For these, check only whether the default has a reason.

### What we know about each limit

- **`memory.entities` limits how many entities can live.** The limit is twice the number, rounded up to a power of two, and at least 4,096. The error names the option. The index can already grow for retired slots, so it can perhaps grow here too.
- **Each new world of 2 GiB makes V8 collect all garbage once.** The cost grows with everything else that the process holds: about 0.7 ms for each world in an empty process, and about 16 ms beside a million objects. `maxBytes` avoids it. A page or a server that makes many worlds must give it, and so must a test.
- **A full ring can lose a command without an error.** The writer sets an overflow flag, and nothing in the engine reads it. A comment in `command_ring.ts` promises an error in dev. This was read in the source and not run.
- **The 128 components need a wider mask in shared memory.** The heap side already grows, because `BitSet` has no limit.
  - Eight words take 16 more bytes for each archetype. The table of archetypes is 64 KiB at first, so it gets full sooner, and the whole store then moves. SAFE-130 lost components on exactly that path, and the `moved` family of the oracle covers it.
  - A save of the older layout can load already: `core/store/snapshot.ts` reads it with its old width and writes it with the new one. A wider mask can use the same way.
- **The 65,536 rounds stop a loop that never ends,** so some guard must stay. Find out what the world looks like after the throw, and whether the developer should set the number.
- **The 2 GiB come from one function.** Rounding without bit operations reaches 4 GiB. But a default heap world reserves its limit at once, so a larger default means fewer worlds in a Chrome page.
- **Entity ids are the most expensive.** Ids are in components, saves, events and relations. A world can make about 2.1 billion entities in its life, which is about 25 days at 1,000 each second.
  - The code tests ids with `(id | 0) === id` and unpacks them with signed shifts, so an id with more than 31 bits breaks in many places.

### Code that relies on a limit

There are two kinds, and each needs its own search.

- **It exists because of the limit.** Without the limit it is useless or wrong:
  - The cache key of a composite add packs component ids in base 129 (`COMPOSITE_ADD_ID_STRIDE` in `core/ecs/store.ts`). A component past 128 would skip the cache, so it would be right but slower.
  - `SPARSE_ID_BASE` puts sparse ids right after the last dense id. `isSparseDef` decides by that number, and `plugins/solid/solid.ts` has a copy of it.
  - `_settleCommandOrder` sizes its list by `SPARSE_ID_BASE` plus the sparse components.
  - The message of `COMPONENT_LIMIT_EXCEEDED` and some comments offer sparse storage as the way around the limit.
- **It assumes the limit.** It works today and says nothing when the limit moves:
  - The copies of the 20 bits in the example above.
  - `queueAdd`, `queueRemove`, `queueToggle` and `queueDestroy` drop an id that doesn't fit in 32 bits, without an error.
  - The worker protocol and the worker loop reserve room for four mask words (`plugins/workers/protocol.ts`, `worker_loop.ts`).
  - Saves read and write four mask words (`plugins/snapshots/dense_rows.ts`), so a wider mask needs a new version and old saves must still load.

This list comes from a search and is not complete.

### What the first removal taught us

Batch 4 removed the 256 MiB default. The next removals can use what it showed.

**In the code**

- **The number has copies.** 256 MiB stood in one constant and as the default argument of three allocators. Tests pinned it, and comments explained why nobody reaches it. A comment that defends a limit is a good place to search. The comments of `column_scale.test.ts` and `entity_scale.test.ts` still name the old number.
- **Another limit stands behind it.** Behind 256 MiB came the 2 GiB of `alignUp`, then the space that Chrome gives a page, and then the heap limit of V8. Before you remove a limit, find the next one and make sure that it gives a clear error.
- **The runtime can say no.** Ask for the most, take half after a `RangeError`, and report the result, as `reserveMost` and `memoryPlan.capBytes` do. Never change a number that the developer gave.
- **An option can lose its purpose.** Look for options, constants and exports that only served the limit, and remove them too.
- **An error is easier to take back than a feature.** When it isn't clear whether a call should work, refuse it. Allowing it later breaks nobody.

**In the measurements**

- **Change only the number, in both engines.** The old engine with 2 GiB and the new one with 256 MiB showed that the number made four benchmark rows slower, and not the new code.
- **Test a new world and an old world apart.** The size cost nothing in a world that keeps running. It cost about 0.09 ms once, in a new world with 10,000 entities.
- **Count before you time.** `node --trace-gc` and `process.resourceUsage().minorPageFault` give the same answer on a busy machine. Times don't.
- **Read the source of the runtime, in the version that runs.** Node keeps its V8 in `deps/v8`. `heap.cc` and `heap.h` gave the rule: a full collection runs when memory outside the heap grows by more than half of the largest old generation. A test with other heap limits then proved it.

**About large buffers**

- Node, Deno and the engine of Safari reserve 2 GiB in a millisecond or less, and use no real memory for it.
- Chrome 159 gives all fixed buffers of a page about 16 GiB together. That is 8 buffers of 2 GiB, or 63 of 256 MiB. Growable shared buffers don't count.
- Nobody has tested a phone, Safari as a browser, Firefox or Bun.

**In the oracle**

- **Imitate the runtime.** The `defaults` family replaces `ArrayBuffer` and `SharedArrayBuffer`, so large buffers fail inside Node.
- **Aim at the limit.** The `aimed` family runs a history once, sees which calls grow the store, and then gives one byte too little for one of them. The same idea works for slots, components and rings.
- **A refused call must change nothing.** Most bugs of batch 4 were there, and not in the limit. Each limit that stays needs this check.
- **Plant the old number again.** `a-default-limit-of-256-mib` does that. Without such a bug, nobody knows whether the oracle would notice.

### What `memory.entities` taught us

GOOD-4 was the second removal. `memory.entities` set a limit in bytes from a guess, so a world that the developer described correctly was refused.

- **One option held two guesses.** Without the byte limit, a world for 1,048,576 entities of 128 bytes still stopped after 126 component combinations, with one entity in each. Every combination took room for an eighth of the entities at once. Run the example of the finding again after the first fix, with larger numbers.
- **Give room when it is needed, not when it is expected.** A combination now starts with 1,024 rows at most. The first ones that outgrow them get their whole share at once, as many as `memory.archetypes` says. So a wrong guess costs a copy, and never a refusal.
- **Bound the sum, not each part.** The oracle checks that all combinations together keep at most twice the rows that the developer named. That catches a wrong share long before the memory is full.
- **`memory.bytesPerEntity` is gone,** with `BUDGET_GROWTH_HEADROOM` and `BUDGET_DEFAULT_BYTES_PER_ENTITY`. They served only the byte limit. The option throws and names `maxBytes`.
- **What it costs:** the first fill of a world for 100,000 entities takes 0.1 to 0.9 ms longer, because each large combination moves its first rows once. A running world is as fast as before.

### Steps for each limit

1. Search for the name, the value, the values next to it, its power of two as a shift or a mask, and comments with "at most", "ceiling" or "fits".
2. Build the engine with another value, once smaller and once larger, and run every test and the oracle. A failure shows code that relies on the old value.
3. Give the oracle cases on both sides of the old limit, and plant a bug that brings the old assumption back.
4. Decide: remove it, give it to the developer, or keep it with its reason. Measure speed and memory below the old limit, because most games stay there.

## Speed ideas from PostgreSQL

Batch 8 took over the PostgreSQL algorithms that beat the engine in a measurement. Ideas 1 to 9 are built, and 10 to 12 are left out. The owner approved the batch on 2026-12-27 for 0.7.0 and allowed breaking changes. The [log](#batch-8-speed-ideas-from-postgresql) has the results, the decisions and what breaks.

One idea was built before the batch and is in `de40721`: a sparse walk starts from its cheapest side (`SPARSE-6`, `SPARSE-8`).

### The ideas

The most useful ones come first. These numbers are from before the batch. "Prototype" means a changed copy of the engine that was compared with the engine of 2026-12-27. "By hand" means a loop outside the engine, so expect less from it.

| # | Idea | PostgreSQL has | Measured | Before | After | How |
|---|---|---|---|---|---|---|
| 1 | `capture()` saves only the room in use | full page images without the hole | 100 entities | 12.7 MB, 1.3 ms | 0.05 MB, 4 µs | by hand |
| | | | 100,000 entities | 21 MB, 2.7 ms | 4.6 MB, 0.26 ms | by hand |
| 2 | `transact()` copies only what changed | a change number on each page | 100,000 entities with a parent, one component changes | 3.25 ms | 0.08 ms | prototype |
| | `stateHash()` hashes only what changed | the same | the same | 1.57 ms | 0.14 ms | prototype |
| 3 | `firstEntity()` stops at the first match | `LIMIT 1` | 100,000 members of a sparse component | 541 µs | 1.4 µs | prototype |
| 4 | `hierarchy()` keeps its order while no link changes | Memoize | 10,000 entities | 190 µs | 74 µs | prototype |
| 5 | Workers take small chunks when they are free | parallel sequential scan | 4 workers, an eighth of the rows cost 8 times more | 1.15 ms | 0.45 ms | prototype |
| 6 | Sparse terms are joined as bitmaps | BitmapAnd | 3 components of 30,000 members, 10 entities have all | 123 µs | 9 µs | prototype |
| 7 | Queued adds of one entity move its row once | multi-insert | 4 components for one entity | 490 ns | 335 ns | prototype |
| 8 | A query rebuilds its list only for its own archetypes | shared invalidation messages | 60 queries, 512 archetypes, 4 tag changes in a frame | 19 µs | 8 µs | prototype |
| 9 | Ids stay below 2^30 while the world has unused slots | none, it came up on the way | `forEachSource` in Chrome | 6.0 ns | 3.0 ns | fresh and worn ids compared |
| 10 | A tick for each block of rows, to skip blocks without a change | BRIN | 10 changed rows in 1,000,000 | 630 µs | 8 to 11 µs | by hand |
| 11 | A ready list of members for a hot query | partial index | not measured | | | |
| 12 | One table for the entity index, not three arrays | the tuple id | a read by id at random, 1,000,000 entities | 12.7 ns | 9.0 ns | by hand |

### What each idea became

| # | Built as | Contracts |
|---|---|---|
| 1 | A save holds only the rows and the slots in use. The frame version is 7, and older saves still load | `SAVE-6`, `SAVE-5` |
| 2 | Each part of a world carries the change tick of its last change. `stateHash()` and `transact()` look again only at parts whose number moved. A relation records what a frame changes and undoes it | `HASH-10` to `HASH-12`, `RESTORE-18`, `RESTORE-19` |
| 3 | `firstEntity()` stops at its first match, and `singleEntity()` at its second | `QUERY-20` |
| 4 | A hierarchy query keeps its order while no link and no match changes | `RELATION-23`, `MEMORY-16` |
| 5 | Workers take chunks of rows from one shared counter | `WORKER-39`, `WORKER-9` |
| 6 | A walk over two or more sparse terms can go by slot, with one bit for each slot | `SPARSE-9`, `SPARSE-6` |
| 7 | A run of queued adds or removes of one entity moves its row once | `ARCH-8` |
| 8 | An archetype tells only the queries that match it | `QUERY-10`, `QUERY-21` |
| 9 | A slot whose next id is 2^30 or more waits until no other slot is left | `ENTITY-19` |

Left out:

- **10, block ticks:** the engine already keeps a list of written entities, so it doesn't look at the rows when few of them change.
- **11, a ready list for a hot query:** nobody has a measured case, and each write that can change the list gets slower.
- **12, one table for the entity index:** it changes the memory that compiled modules read (`STORE-2`), and the gain is small below 100,000 entities.

### Tested, and not worth it

- **Growing in blocks:** the slowest of 1,000,000 spawns took 1.7 ms.
- **Sorting queued adds by entity:** no clear difference.
- **Testing the most selective sparse term first:** 6% to 18%, in a case that was built for it.
- **Several cursors in one system:** each read costs the same as with one cursor. A first probe showed 5 times slower, and the probe was wrong.
- **Compiled code:** a small game compiled 38 times again while it warmed up, and once after that.
- **A search for near entities:** a grid took 0.6 ms for 10,000 entities, and testing every pair took 83 ms. It belongs in a plugin, not in the core.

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

### Batch 4. Workers and memory

Started and finished on 2026-12-25, from `d5ea062`. Three agents: the worker pool (SAFE-82, SAFE-83), memory (SAFE-88, SAFE-102), and the oracle.

**Decided by the owner on 2026-12-25:**

- **An `attach()` that a `detach()` stops rejects,** with the new code `WORKERS_DETACHED`.
- **`wasmMemoryAllocator` leaves `/shared`.** `backing: { wasm: { memory } }` already does its job safely.
- **The limit of your own WASM memory comes from the developer.** Without `maxBytes`, its own maximum decides.

**Found by the oracle, not by an audit:** SAFE-127, SAFE-128, SAFE-129, and a removed system whose kernel blocks every later `attach()`, which is part of SAFE-85.

**Found while fixing or in review:** SAFE-124 to SAFE-126, and SAFE-130 to SAFE-133. SAFE-130 is the worst of the batch: a flush lost components without an error, and a normal game could meet it.

**Result:** the four findings are fixed. SAFE-83 keeps a case where the thread's end can't be proven, and the error says so. The new `--limits` and `--pools` layers of the oracle, and new cases in `--changes`, fail on the old engine in both builds and pass now. Every planted bug is caught in both builds.

**Memory:** nothing is over budget and nothing leaks. `query/resolve_cached` shows 64 bytes in some runs, on the old engine too, because V8 doesn't always remove its argument list.

**Speed:** no row is slower by more than the noise. `struct/spawn_overrides` is about 1 ns slower, inside its own noise, because it looks for a free slot before it writes. The first version of the SAFE-127 fix made `struct/add_remove_cycle` 5% slower. An extra argument in the growth path of the archetype caused it, and the store does that work now.

**What we learned:**

- **A fix can hide in a second path.** SAFE-127 was fixed for new archetypes, and a queued spawn still leaked when its first archetype existed. The oracle found it.
- **An oracle needs floors for its rare states.** Its worlds with used-up slots started after the slot index had grown, so no history ever refused a call that needs slots. A floor on that case showed it at once.
- **Test an explanation before you act on it.** Two likely causes of the slower row were wrong. Putting the old code back one method at a time found the real one.
- **A missed deadline needs proof, not only `terminate()`.** The thread doesn't end at once, so the pool waits for the proof or moves the data.

#### Follow-up: the default limit and the findings that were left

Done on 2026-12-25. The owner removed the 256 MiB default and asked for SAFE-125, SAFE-131 and SAFE-133. One agent hardened the oracle on the engine without the fixes, and didn't see them.

**Decided by the owner on 2026-12-25:** heap and shared memory have no default limit of ours.

**Decided by the overseer, so the owner can still change it:**

- **`addSystems` refuses a system that the world doesn't hold,** and doesn't take it back. An error can become a feature later without breaking a program, and the other way around it can't.
- **A refused `transact` keeps the empty archetypes** of its earlier calls.
- **A refused flush takes back an entity from `commands.spawn()`** that has no components yet, or that waits for more. An older fix decided that for frames that throw.

**What changed:**

- **Default limit:** a world takes the most it can use, which is 2 GiB. It asks for half, and half again, when the runtime refuses. A `maxBytes` of the developer never changes.
- **SAFE-125:** a new archetype starts where the data of the store ends, on every backing. This replaced two rules for the end of the store and a retry after a refused `memory.grow`.
- **SAFE-133:** a flush asks for the archetypes and rows of all adds that follow each other for one entity, and then writes.

**Found while fixing:** SAFE-134, by the agent. It is fixed.

**Result:** the new checks of the oracle fail on the engine from before, in both builds, and pass now. The checks of `addSystems` run in dev only. Every planted bug that applies is caught in both builds.

**Memory:** nothing is over budget and nothing leaks. On WASM memory, many small archetypes now take about as much as on the heap.

**Speed:** a world that keeps running is as fast as before. `struct/spawn_empty`, `struct/spawn_template`, `struct/despawn` and `struct/add_remove_valued` show 13 to 25% more against an engine with the old default, because they make a new world for each sample. With `maxBytes` at 256 MiB they are level. V8 runs a full collection when a buffer is larger than half of its heap limit, and gives memory back that the next calls need again.

**Limits that stay:**

- **Many worlds in one Chrome page:** the page gets about 16 GiB for all its fixed buffers, so about 8 default heap worlds use it up. Later worlds get less, and other buffers of the page can fail. Such a page must give `maxBytes`.
- **Not tested:** a phone, Safari as a browser, Firefox and Bun.

**What we learned:**

- **The first version of the SAFE-133 fix was too slow.** `cmd/spawn_despawn_1000` took 5% more. Reading each id once, and never past the last one, took the cost away.
- **A planted bug showed a state that no random history reached:** two archetypes that exist already, with only the second one full. The histories give several entities the same two components now.
- **A slower benchmark row isn't always slower code.** Changing only the size of the buffer, in both engines, found the cause.

### Batch 5. Systems, events and observers

Started on 2026-12-25 from `976e9ae`. Three agents: systems (SAFE-52, SAFE-53, SAFE-54), events and observers (SAFE-73 to SAFE-76), and the oracle.

**Decided by the owner on 2026-12-25:**

- **Each reader gets each event exactly once.** Events can then outlive an `update()`, so saves and rollbacks must include them.
- **An event waits for one whole update, and then it is gone.** A system that `runIf` keeps switched off for longer misses it, and dev warns. The other choice was to keep events until the system runs again, without a limit.
- **A `runIf` condition can read events.** `ConditionContext` gets `readEvents`, which is a new part of the public types.
- **A removed system doesn't come back.** `runIf` switches a system off and on, and a system that is registered again is a new one. SAFE-52 and SAFE-53 are now a caller's mistake.
- **The speed cost is accepted.** An update with 20 empty systems takes 3% longer, because each system has its own `this`. Sending and reading events costs 6 to 21% more, because the engine tracks how far each reader is.

**Decided by the overseer, so the owner can still change it:**

- **A system can be any object, also a class instance.** `this` in `fn` and in the hooks is that object.
- **An event field can't be named `length` or `__proto__`.** The types and both builds refuse it.
- **`dispose()` stops an observer at once,** also in the middle of a round. An observer that is made during a round starts with the next one.
- **`removeSystem` stops a system at once,** also in the middle of a phase, and each hook runs at most once.
- **`ecs.dispose()` runs every clean-up hook,** also when one throws, and then throws the first error.
- **The world copies every list at the call.** A caller that changes its `runIf`, `set`, `fields` or access list later changes nothing.
- **An event for the fixed loop waits until the next step,** also when several updates pass without one. An event from a pause starts that wait when time moves again.
- **Events from `startup()` reach the first update,** and an `onSet` observer can emit.
- **An update that throws loses its own events.** Older ones stay, and `transact` puts everything back.
- **A system doesn't get its own event back** when it sends the event after its last read. Other systems get it. It was like this before the batch too.

**Limit that stays:** a pause is `dt` 0. With a `dt` that is very small but not 0, a step can take very long to come, and the events for the fixed loop pile up until then.

**Found by the oracle, not by an audit:** SAFE-140, SAFE-141 and SAFE-142. It also found TIME-7, `__proto__`, SAFE-135, SAFE-137, SAFE-138 and SAFE-139 without help.

**Found while fixing:** SAFE-135 to SAFE-139, and SAFE-143.

**Seen, and not changed:**

- `observe()` accepts `access: { exclusive: true }`, but the types don't have it.
- Observers get the entities of a round by their slot. The docs say by ascending `EntityID`.
- `configureSet(set, { before: [system] })` throws `CIRCULAR_SYSTEM_DEPENDENCY` when the system is a member of the set.
- Nothing throws `OBSERVER_ONSET_EMIT` any more. The name stays in the list of error codes.

**Result:** the findings are fixed. SAFE-52 and SAFE-53 keep their behavior, because a removed system doesn't come back. The oracle has two new layers, `--observers` and `--events`, and `--systems` also covers clean-up hooks that throw. Each planted bug is caught in every build where it can show.

**Saves:** the save format is version 5, because a save now holds the events that wait. Older saves still load.

**Memory:** no hot case is over budget. `leak/world_dispose` is red in some runs, on the old engine too. Memory doesn't keep growing on either engine when thousands of worlds are made and disposed.

**Speed, accepted by the owner:** the rows that got slower are updates with empty systems (3%), sending events (6%), observer rounds (7%), and reading events (15 to 21%). The cause of the slowest row, `read_100_in_50_systems`, isn't known. It is 7% slower when it runs alone.

**The oracle doesn't cover:**

- memory that a channel keeps for events that are gone, in the production build
- event reads inside `observe()` with `yieldExisting`
- the replay log of a world with events

**What we learned:**

- **Write the rule down before anyone builds it.** The engine and the oracle's model were built from the same page, and not from each other. Where they disagreed, one of them was wrong, and both had mistakes.
- **A planted bug can be caught for the wrong reason.** One patch had a syntax error, so every check failed on it, and that counted as caught. The runner now reports such a patch as broken.
- **A bug that only a late seed catches isn't covered.** One was lost when the random histories changed. It has a history of its own now.

### Batch 6. Replay, Solid, stepper and primitives

Started on 2026-12-26 from `e2ce8a9`. Three agents: replay and stepper (SAFE-59, SAFE-103, SAFE-105, RES-17), Solid and primitives (SAFE-70, SAFE-89, SAFE-107, SAFE-110, SAFE-111), and the oracle, which also closes its gaps from batch 5. RES-17 joined because a check of each tick is what makes a wrong replay visible. SAFE-111 joined because it shares a cause with SAFE-89: no index is checked.

**Decided by the owner on 2026-12-26:**

- **A replay checks every tick.** On a deterministic world, the recorder saves the state hash of each tick, and the replay throws at the first one that differs. A hook before each tick lets the host send again what the log doesn't hold, such as an event or a direct write.
- **A Solid view ends with the component that made it,** as `createMemo` does. A view that others share must be made outside a component.
- **`step()` advances by the fixed step of the world.** The old docs promised 1/60 s.
- **`requestFrame` and `cancelFrame` both stay.** The stepper ignores a frame that was asked for before a pause.
- **`stateHash` covers the ids (SAFE-144).** Stored hashes change, and a hash takes longer.

**Decided by the overseer, so the owner can still change it:**

- **The hash step itself is stronger (SAFE-145).** The old one missed some pairs of changed signs, also before this batch. It went in now, because stored hashes change in this batch anyway.
- **The hash covers the order of the free ids,** because that order decides which id comes next.
- **A save has no hash of its own in the log.** Hashing each save cost several milliseconds. A replay knows a save by the array that `capture()` returned.
- **A save that is loaded before `startup()` isn't in the log.** The host loads it again before the replay.
- **A recording ends with its last update.** A direct write after it isn't checked.
- **The log has new optional fields.** Old logs still replay, without the check.
- **A `play()` or a frame that throws stops the stepper.**
- **Dev refuses a bad key, bit or index with a `RangeError`.** The largest key of `SparseSet` and `SparseMap` is 4294967294, and the largest bit of `BitSet` is 4294967295. Production doesn't check.

**Found by the oracle, not by an audit:** SAFE-144. **Found by the overseer:** SAFE-145, while measuring the speed of SAFE-144. The oracle had missed it, because its values were small and positive.

**Closed without work of its own:** SAFE-60. A wrong world or queue gives another hash, so the replay throws. Another `seed` doesn't, because the world never sees it.

**Seen, and not changed:**

- If `fixedTimestep` gets smaller while a part of a step waits, one `step()` can run several fixed steps.
- An old log, or one that is written by hand, throws when its simulation queues commands.
- `queue.clear()` by the host isn't in the log.
- `snapshotLog()` shares the `values` objects with the log.
- An install that is refused for a fixed phase leaves its hooks behind.
- `BitSet.set` with a bit near 2^31 takes seconds.
- `restoreSparse` doesn't reach the recorder.
- A `for…of` over a `SparseSet` takes about twice as long for each item, because it now follows deletes and adds in the loop.

**Result:** the findings are fixed in both builds, and the pinned tests that stay red are the same ones as before the batch. The oracle has new layers for replays, steppers, views, primitives and hashes. All of them are red on the old engine and green now, and every planted bug is caught in both builds.

**Memory:** no hot case is over budget. `leak/world_dispose` is still red in some runs, on the old engine too.

**Speed, accepted by the owner on 2026-12-26:** a state hash takes 17% longer, and 36% longer in a world whose sparse members joined in mixed order. For 10,000 entities that is about 6 and 17 µs for each hash. No other row is slower by more than the noise. A recording now takes one hash for each update on a deterministic world.

**The oracle doesn't cover:**

- state that `stateHash` leaves out on purpose: events that wait, resources, and the part of a fixed step that is left. A replay sees a difference there only when a later update uses it.
- a direct write in a world that isn't deterministic, because that world has no hash

**What we learned:**

- **Check the check.** The replay trusted `stateHash`, and nothing had tested what the hash can't see. It now has a layer of its own, which compares it with the whole state.
- **Small random values hide bugs in the high bits.** A layer that tests bits needs values that change the top one.
- **A floor that counts two causes at once proves neither.** Two planted bugs escaped until each part of the state had to differ alone.
- **A row that jumps between two times is a fault in the code, and not noise.** The new hash was fast in some runs and slow in others, because V8 kept compiling `stateHash` again. The sparse loop has its own method now, and every run is fast.

### Clean-up of batches 1 to 6

Started on 2026-12-26 from `17c9f13`, before the next phase. One round of agents looked for leftovers in batches 1 to 3, in batches 4 to 6, and in every open audit finding. A second round closed them: frames, observers and walks, then pools, replays, views and values, and the oracle. The overseer fixed what the oracle found after that, and moved everything into the contracts.

Findings: SAFE-7, SAFE-9, SAFE-13, SAFE-31, SAFE-56, SAFE-71, SAFE-84, SAFE-85, SAFE-146 to SAFE-167, TIME-4, TIME-6, TIME-8, RES-5, RES-6, ACC-12, COPY-4, COPY-6, GOOD-6, GOOD-8 and GOOD-26. Part of SAFE-19, SAFE-86 and HIDE-6.

**Decided by the owner on 2026-12-26:**

- **`onAdded` runs one time, before the first run of its system (SAFE-13).** A system that comes late gets it too. A system that no phase holds gets none.
- **`runEveryNTicks` counts fixed steps in the fixed loop (TIME-6).** The save holds the count, and older saves still load.
- **A world gives the same answers with a worker pool and without one (SAFE-147).** A parallel system reports every enabled row of its query as changed.
- **The commands of `onSet` land in the same update (TIME-8).**
- **The error codes that nothing throws are gone:** `SPARSE_CACHE_KEY_OVERFLOW` and `OBSERVER_ONSET_EMIT`.

**Decided by the overseer, so the owner can still change it:**

- **The run of a reader ends at its first flush that lets others act.** So it never misses what they did. A write of its own from after that flush can come back one time.
- **A Solid view publishes last,** after the observers and their commands. It also publishes in an update where an `onSet` threw.
- **A projection or an `eq` that throws costs only its own row.** Each update tries that row again.
- **Phases keep the order in which they were added.** A phase moves only when another one waits for it, and an `addPhase` that would swap two built-in phases throws.
- **A replay calls `beforeRewind` before it loads its own world again,** so the host can repeat direct writes from before the save.
- **A new `fixedTimestep` scales the part of a step that waits.** `fixedAlpha` stays as it was.
- **Every stored change tick is a 64-bit float.** A tracked row takes 4 more bytes. `cols.ticksMut` is a `Float64Array` now.
- **Every memory region starts at a multiple of 8 bytes.**
- **In dev, a change that takes a member away from a running walk throws.** Walks over a hierarchy and `forEachRelatedTo` stay free.
- **A sparse cursor before its first `at()` reads `undefined` in production,** and it throws in dev. A check in production makes every read a third slower.
- **Dev warns** when a worker file doesn't answer, and when a `js` kernel has a wrong number of parameters.

**Found by the oracle, not by an audit:** SAFE-157 to SAFE-166. **Found while a contract was compared with the code:** SAFE-167.

**Seen, and not changed:**

- An `async` kernel can still write after its pass threw.
- A kernel with the right number of parameters in a wrong order is still silent.
- An observer that reads events and then emits, all in one flush, holds an old reader object until that flush ends.
- A loop over a `SparseSet` is a little slower for each item than before batch 6, because it follows deletes and adds.
- `BitSet.set` with a bit near 2^31 is slow.
- An old log without the new marks replays as before.

**Result:** the findings are fixed in both builds. The oracle has a new layer for what an update owes to its callbacks, and the other layers have new families. Every planted bug is caught in both builds. The fuzzer finds no difference. Each fix has a contract, and the tests of each contract catch its faults.

**Memory:** no hot case is over budget, and no cycle leaks.

**Speed:** no row of the queries, the refs or the cursors is slower. These rows are, and each one pays for a fix:

| Row | Before | After | Why |
| --- | --- | --- | --- |
| `sched/update_20noop` | 219.6 ns | 238.5 ns | each system notes how many commands of others wait |
| `struct/addComponent_valued` | 51.2 ns | 54.2 ns | a value must be a number, and not a member that every object has |
| `struct/overwrite_valued` | 35.4 ns | 37.3 ns | the same |
| `struct/add_remove_valued` | 38.0 ns | 39.5 ns | the same |
| `struct/add_remove_cycle` | 29.3 ns | 31.0 ns | unknown. It isn't slower when it runs alone |
| `cmd/replace_10000` | 52.7 ns | 54.4 ns | the same as for `overwrite_valued` |
| `event/observer_round` | 703 ns | 829 ns | the update flushes one more time after `onSet`. In a long run the cost is about 25 ns |

**The oracle doesn't cover:**

- a save between two runs of a reader that flushed, except for events
- the hooks of a phase whose order has a cycle
- a real compute backend on another thread
- the default worker entry of a package that runs from source. Unit tests hold it.

**What we learned:**

- **A contract finds what a random test doesn't ask.** Comparing each rule with the code gave SAFE-167, and planting a fault for each rule showed several tests that passed by luck.
- **One layer for the end of an update was missing.** Most of the leftovers were about what one callback owes to another one in the same update. The random frames hold that now.
- **A check in a hot read isn't free, even when it is one write.** The first fix of SAFE-166 made a loop with a sparse cursor a third slower, and only the speed run showed it.
- **A fix of one batch can end the proof of another.** The new alignment and the last flush took away what older tests needed to fail. The faults of the contracts showed that.

### Batch 8. Speed ideas from PostgreSQL

Started and finished on 2026-12-27, from `de40721`. The overseer built ideas 5, 7 and 9. Three agents built the rest: hash, transactions, saves and hierarchies (1, 2, 4), queries (3, 6, 8), and the oracle.

**What breaks for a user:**

- **State hashes have other values,** so hosts with different engine versions don't agree, and stored hashes don't match.
- **Saves have frame version 7.** Older saves load, but an older engine refuses a new save.
- **Entity ids come in another order** once a slot has had 1,023 entities. A world then takes a slot that nobody used before, so its slots grow about twice as early. When its memory has no room for more slots, it refuses the spawn at that point.
- **A world warns about slots that are used up,** and not only about retired ones. The texts of the warning and the errors are new.
- **Queued adds and removes make no archetypes on the way,** so a world can have fewer archetypes and another order in which they appeared.
- **A walk with two or more sparse terms can go by slot.** `firstEntity()` gives the first entity of that walk, so it can pick another one.
- **A parallel kernel can be called several times for one archetype,** and which worker gets a row changes from run to run. A worker can get no row at all.
- **A dev build throws `UNREPORTED_WRITE`** at the next `stateHash()` or `transact()` when a value changed and no change tick tells it. That is a write straight into memory, or through a column, a ref or a cursor from an earlier run. Production doesn't look, and then the hash misses the write.
- **`transact()` moves the change tick forward once at its start.**
- **`ecs.getQueryDirtyEpoch()` is gone,** and the constructor of `Query` takes another argument.
- **An old command log may not replay** when it holds state hashes, or ids of slots with more than 1,023 entities.

**Decided by the overseer, so the owner can still change it:**

- **Which slot comes next depends on the state alone.** A world without memory for more slots could take a worn slot instead of refusing. But then two hosts with different memory limits would give different ids without an error.
- **Production trusts the change ticks.** A check there would cost as much as hashing everything.
- **The size of a worker chunk comes from a measurement.** Taking a chunk costs as much as some tens of rows of a light kernel, and the size balances that against the rows that a slow worker holds back.
- **One word of slot bits counts as much as one member.** A walk over two terms can be slower where both sides cost the same, and a walk over three is faster there.
- **`memory.entities` must still be equal** in a save and in the world that loads it (`RESTORE-4`). Only the room of the columns can differ.

**Found by the oracle:** a dev build threw in its second `transact()` when a small column started at an odd place. The overseer had made that check faster an hour before, and its unit test used one start only.

**The oracle doesn't cover:**

- a hash inside of a walk over columns
- which worker takes a row
- memory that stays behind after a transaction. A unit test holds it.

**Seen, and not changed:**

- `spawnBundle` still makes every archetype on the way.
- `commands.remove` takes one component. In plain JavaScript it ignores more of them without an error.
- `swapRemoveRow` and `swapRemoveRowTag` are used by tests alone.
- After a rollback, the first walk by slot makes its bits again.

**Result:** `pnpm verify` passes. The complete oracle finds no difference in either build, and neither does the fuzzer. The tests of each contract catch its faults. The probe ran on the worker files and on the files that the merge of the three branches touched, and each agent probed its own files. The probe over the whole batch was stopped, because its last step needed hours.

**Memory:** no hot case is over budget, and no cycle leaks.

**Speed:** these are the gains, in production, in microseconds:

| Call | Entities | Before | After |
| --- | --- | --- | --- |
| `stateHash()`, one component changed | 100,000 | 2145 | 147 |
| `transact()`, one component changed | 100,000 | 3010 | 78 |
| save, without links | 100,000 | 2723 | 316 |
| save, with parents | 100,000 | 11238 | 4082 |
| hierarchy walk, nothing changed | 100,000 | 2080 | 487 |
| `firstEntity()` | 100,000 | 182 | 0.034 |
| a pass over uneven rows, 3 workers | 200,000 | 1209 | 599 |
| the same, 7 workers | 200,000 | 1176 | 389 |

A save of 1,000 entities went from 12.69 MB to 0.06 MB. A run of 4 queued adds takes about half the time.

These rows of `node bench/ab/ref.mjs` are slower:

| Row | Before | After | Why |
| --- | --- | --- | --- |
| `struct/spawn_empty` | 7.0 ns | 7.6 ns | each change of the rows and the slots notes its tick (`HASH-10`) |
| `struct/spawnMany` | 8.1 ns | 8.6 ns | the same |
| `struct/despawn` | 15.2 ns | 16.7 ns | the same |
| `struct/spawn_overrides` | 35.3 ns | 36.3 ns | the same |
| `cmd/spawn_despawn_1000` | 29.1 ns | 30.7 ns | the same |
| `sparse/spawn_2_despawn` | 58.9 ns | 66.6 ns | the same, for each sparse component |
| `iter/sparse_batch_2` | 3.9 ns | 4.5 ns | the walk goes by slot, and here every entity has both components |
| `iter/sparse_forEachEntity_2` | 11.0 ns | 11.9 ns | the same. It is a third faster when it runs without the other rows |

Two more things got slower. A pass of 3 workers over 1,000 small archetypes takes 392 µs, and it took 319 µs. `transact()` in a dev build with 100,000 entities takes about 1.2 ms, and it took 0.4 ms, because it looks for unreported writes.

**Fixed after the batch:** `iter/sparse_batch_1` had gone from 3.4 to 3.9 ns, and it is back at 3.4 ns. V8 builds the shared loop well only when the list comes as one object and the limit is never longer than the buffer.

**What we learned:**

- **Measure the dev build too.** The check for unreported writes made `transact()` in dev more than twenty times slower in a large world, and every benchmark of this repo measures production.
- **A number that says "nothing changed" needs an age.** A kept hash is safe only when its number is older than the current tick, because the same tick can write again.
- **State that depends on memory isn't state.** The first rule for worn slots passed every test of one world, and would have split two hosts.
- **Agents that share `node_modules` through a link must not call `pnpm`.** It writes the paths of their copy into the main tree.
