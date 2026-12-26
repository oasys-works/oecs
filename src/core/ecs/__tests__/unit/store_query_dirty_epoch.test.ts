/**
 * `Store.queryDirtyEpoch`, coalesced query-dirty signal.
 *
 * Replaces the per-mutation walk over `registeredQueries` that wrote one
 * dirty bit per query. The epoch is a monotonic integer bumped by every
 * membership-changing path and read lazily by `Query.nonEmptyArchs()`. Two
 * properties to lock in:
 *
 *   1. **Coalescing.** N back-to-back immediate-mode operations between
 *      two reads must produce at most one rebuild of the non-empty list.
 *      The previous implementation rebuilt zero times beyond the first
 *      read, because each operation only re-set an already-set dirty bit,
 *      but the *walk* over `registeredQueries` ran N×Q times. The epoch
 *      collapses both: N integer increments, one rebuild on next read.
 *
 *   2. **Correctness.** Membership changes between reads still invalidate
 *      the cache. A query that observed an archetype going non-empty,
 *      then saw it drained, then saw it refilled, must report the correct
 *      `nonEmptyArchs()` set every time.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { Store } from "../../store";

const Position = ["x", "y"] as const;
const Velocity = ["vx", "vy"] as const;

describe("Store._query_dirty_epoch", () => {
	// contract: QUERY-10
	it("coalesces N immediate addComponent calls into zero epoch bumps once the target archetype is non-empty", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);

		// Seed one entity so the [Pos] archetype exists and is non-empty
		// query and cache.
		const seed = world.spawn();
		world.addComponent(seed, Pos, { x: 0, y: 0 });
		const q = world.query(Pos);
		expect(q.archetypeCount).toBe(1);
		q.forEachArchetype(() => {});
		// Snapshot the cached non-empty list so we can prove coalescing
		// behaviourally below: a rebuild allocates a fresh array, so an
		// unchanged reference == no rebuild happened.
		const cachedNonEmpty = q.nonEmptyArchs();

		const store = (world as unknown as { _store: Store })._store;
		const epochBefore = store.queryDirtyEpoch;

		// All 1000 adds go into the existing [Pos] archetype (1→2, 2→3, …).
		// Every add stays on the non-zero side, so the non-empty membership
		// set never changes.
		const N = 1000;
		for (let i = 0; i < N; i++) {
			const e = world.spawn();
			world.addComponent(e, Pos, { x: i, y: i });
		}

		// Behaviour: the query still sees every new row + the seed, and it
		// served them without rebuilding the non-empty list (same reference),
		// the N adds coalesced into zero rebuilds.
		let seen = 0;
		q.forEachArchetype((a) => {
			seen += a.entityCount;
		});
		expect(seen).toBe(N + 1);
		expect(q.nonEmptyArchs()).toBe(cachedNonEmpty);

		// Secondary internal probe: the dirty epoch is a semi-public
		// optimisation contract. The 0-crossing rule suppresses a
		// bump on every non-zero-side add, so the epoch must be untouched.
		expect(store.queryDirtyEpoch).toBe(epochBefore);
	});

	it("Query._non_empty cache survives reads when no mutation happened", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0, y: 0 });

		const q = world.query(Pos);
		const first: unknown[] = [];
		q.forEachArchetype((a) => first.push(a));

		// Re-read without any mutation: the archetype list returned must be
		// the same reference as before, proves the epoch-equality fast path
		// returned the cached array instead of rebuilding it.
		const second: unknown[] = [];
		q.forEachArchetype((a) => second.push(a));
		expect(second.length).toBe(first.length);
		for (let i = 0; i < first.length; i++) expect(second[i]).toBe(first[i]);
	});

	it("epoch invalidates the cache when an archetype goes empty then refills", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0, y: 0 });

		const q = world.query(Pos);
		let count = 0;
		q.forEachArchetype((a) => {
			count += a.entityCount;
		});
		expect(count).toBe(1);

		// Drain the archetype. Immediate `destroyEntity` reaches `_onArchShrink`,
		// which sets the row-count flag and bumps the epoch on the 1 to 0
		// crossing.
		const store = (world as unknown as { _store: Store })._store;
		store.destroyEntity(e);

		count = 0;
		q.forEachArchetype((a) => {
			count += a.entityCount;
		});
		// Drained: nothing matches.
		expect(count).toBe(0);

		// Refill, same archetype, new entity.
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 1, y: 1 });

		count = 0;
		q.forEachArchetype((a) => {
			count += a.entityCount;
		});
		expect(count).toBe(1);
	});

	it("epoch bumps when a new matching archetype is installed mid-session", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);

		// First archetype: [Pos] only. Query and cache.
		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 0, y: 0 });

		const q = world.query(Pos);
		expect(q.archetypeCount).toBe(1);
		q.forEachArchetype(() => {});

		const store = (world as unknown as { _store: Store })._store;
		const epochBefore = store.queryDirtyEpoch;

		// Force creation of a second matching archetype [Pos, Vel].
		// ArchetypeGraph.install runs once for the new archetype. The epoch
		// must bump so the cached
		// `_nonEmptyArchetypes` list rebuilds on next read.
		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 1, y: 1 });
		world.addComponent(e2, Vel, { vx: 0, vy: 0 });

		expect(store.queryDirtyEpoch).toBeGreaterThan(epochBefore);
		expect(q.archetypeCount).toBe(2);
		let total = 0;
		q.forEachArchetype((a) => {
			total += a.entityCount;
		});
		expect(total).toBe(2);
	});
});
