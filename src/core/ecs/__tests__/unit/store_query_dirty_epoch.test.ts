/**
 * When a query makes its list of the archetypes with rows again.
 *
 * A query makes a new array each time, so the same array means that nothing was
 * made again. The epoch that these tests read belongs to the archetypes of one set
 * of component masks.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import type { Store } from "../../store";
import type { Query } from "../../query";
import type { MatchedArchetypes } from "../../query_registry";

const Position = ["x", "y"] as const;
const Velocity = ["vx", "vy"] as const;

const epochOf = (q: Query<any>): number =>
	(q as unknown as { _matched: MatchedArchetypes })._matched.epoch;

describe("the list of a query", () => {
	// contract: QUERY-10
	it("stays the same while entities join an archetype that has rows", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);

		// Seed one entity so the [Pos] archetype exists and is non-empty
		// query and cache.
		const seed = world.spawn();
		world.addComponent(seed, Pos, { x: 0, y: 0 });
		const q = world.query(Pos);
		expect(q.archetypeCount).toBe(1);
		q.forEachArchetype(() => {});
		const cachedNonEmpty = q.nonEmptyArchs();

		const epochBefore = epochOf(q);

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

		expect(epochOf(q)).toBe(epochBefore);
	});

	it("stays the same between reads when nothing changed", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 0, y: 0 });

		const q = world.query(Pos);
		const first: unknown[] = [];
		q.forEachArchetype((a) => first.push(a));

		// Re-read without any mutation: the archetype list returned must be
		// the same reference as before.
		const second: unknown[] = [];
		q.forEachArchetype((a) => second.push(a));
		expect(second.length).toBe(first.length);
		for (let i = 0; i < first.length; i++) expect(second[i]).toBe(first[i]);
	});

	it("is made again when an archetype empties and fills", () => {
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

	it("is made again when a new matching archetype gets its first row", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);

		// First archetype: [Pos] only. Query and cache.
		const e1 = world.spawn();
		world.addComponent(e1, Pos, { x: 0, y: 0 });

		const q = world.query(Pos);
		expect(q.archetypeCount).toBe(1);
		q.forEachArchetype(() => {});

		const before = q.nonEmptyArchs();

		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 1, y: 1 });
		world.addComponent(e2, Vel, { vx: 0, vy: 0 });

		expect(q.nonEmptyArchs()).not.toBe(before);
		expect(q.archetypeCount).toBe(2);
		let total = 0;
		q.forEachArchetype((a) => {
			total += a.entityCount;
		});
		expect(total).toBe(2);
	});

	const crossings = () => {
		const world = new ECS();
		const Pos = world.registerComponent(["x"] as const);
		const A = world.registerTag();
		const B = world.registerTag();
		const spawn = (...tags: (typeof A)[]) => {
			const e = world.spawn();
			world.addComponent(e, Pos, { x: 0 });
			for (const tag of tags) world.addComponent(e, tag);
			return e;
		};
		spawn(A);
		spawn(A);
		const lone = spawn(B);
		const store = (world as unknown as { _store: Store })._store;
		return { world, store, Pos, A, B, spawn, lone };
	};
	type World = ReturnType<typeof crossings>;

	const CROSSINGS: [string, (w: World) => void][] = [
		["a despawn", ({ world, lone }) => world.despawn(lone)],
		[
			"a queued despawn",
			({ store, lone }) => {
				store.destroyEntityDeferred(lone);
				store.flushDestroys();
			}
		],
		["a disable", ({ world, lone }) => world.disable(lone)],
		["a removed component", ({ world, B, lone }) => world.removeComponent(lone, B)],
		[
			"a queued removal",
			({ store, B, lone }) => {
				store.removeComponentDeferred(lone, B);
				store.flushStructural();
			}
		],
		[
			"a first row by a queued add",
			({ world, store, B }) => {
				store.addComponentDeferred(world.spawn(), B);
				store.flushStructural();
			}
		]
	];

	// contract: QUERY-10
	it.each(CROSSINGS)("stays the same after %s in an archetype that it does not match", (_, act) => {
		const w = crossings();
		const { world, Pos, A, B } = w;
		const other = [
			world.query(Pos, A),
			world.query(Pos, A).includeDisabled(),
			world.query(A).not(B),
			world.query(A).where({ name: "all", matches: () => true })
		];
		const own = world.query(B);
		const lists = other.map((q) => q.nonEmptyArchs());
		const ownList = own.nonEmptyArchs();
		act(w);
		for (let i = 0; i < other.length; i++) expect(other[i].nonEmptyArchs()).toBe(lists[i]);
		expect(own.nonEmptyArchs()).not.toBe(ownList);
	});

	// contract: QUERY-10
	it("is made again for each query that shares the component masks", () => {
		const w = crossings();
		const { world, Pos, B, spawn } = w;
		const Mark = world.registerTag({ storage: "sparse" });
		const sharing = [
			world.query(Pos, B),
			world.query(Pos, B).includeDisabled(),
			world.query(Pos, B).and(Mark),
			world.query(Pos, B).where({ name: "all", matches: () => true })
		];
		for (const q of sharing) expect(q.nonEmptyArchs()).toHaveLength(1);
		world.despawn(w.lone);
		for (const q of sharing) expect(q.nonEmptyArchs()).toHaveLength(0);
		spawn(B);
		for (const q of sharing) expect(q.nonEmptyArchs()).toHaveLength(1);
	});

	// contract: QUERY-21
	it("is told once about entities that come and go, until a query looks", () => {
		const w = crossings();
		const { world, Pos, B, spawn } = w;
		const queries = [world.query(Pos, B), world.query(B)];
		for (const q of queries) q.nonEmptyArchs();
		const before = queries.map(epochOf);
		const comeAndGo = () => {
			for (let i = 0; i < 5; i++) world.despawn(spawn(B));
		};
		world.despawn(w.lone);
		comeAndGo();
		expect(queries.map(epochOf)).toEqual(before.map((epoch) => epoch + 1));
		expect(queries[0].nonEmptyArchs()).toHaveLength(0);
		comeAndGo();
		expect(queries.map(epochOf)).toEqual(before.map((epoch) => epoch + 2));
		spawn(B);
		for (const q of queries) expect(q.nonEmptyArchs()).toHaveLength(1);
	});

	// contract: QUERY-21
	it.each([
		["a plain query", (q: Query<any>) => q],
		["one with the disabled entities", (q: Query<any>) => q.includeDisabled()],
		["one with a where() term", (q: Query<any>) => q.where({ name: "all", matches: () => true })]
	])("is right after each change when only %s looks", (_, shape) => {
		const { world, B, spawn, lone } = crossings();
		const q = shape(world.query(B));
		let e = lone;
		for (let i = 0; i < 3; i++) {
			expect(q.nonEmptyArchs()).toHaveLength(1);
			world.despawn(e);
			expect(q.nonEmptyArchs()).toHaveLength(0);
			e = spawn(B);
		}
	});

	// contract: QUERY-21
	it("is right for a query that is made after the last change", () => {
		const { world, Pos, B, spawn, lone } = crossings();
		world.query(Pos, B).nonEmptyArchs();
		world.despawn(lone);
		const late = world.query(B);
		expect(late.nonEmptyArchs()).toHaveLength(0);
		spawn(B);
		expect(late.nonEmptyArchs()).toHaveLength(1);
		expect(world.query(Pos, B).nonEmptyArchs()).toHaveLength(1);
	});
});
