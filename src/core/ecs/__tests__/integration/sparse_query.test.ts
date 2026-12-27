/**
 * Sparse storage class, query integration.
 *
 * The second query-match path: a query can `andSparse` or `notSparse`
 * a sparse component and iterate the matching entities via `forEachEntity`,
 * across every archetype. What this file locks:
 *  - require a sparse component (members only, regardless of archetype)
 *  - exclude a sparse component
 *  - mixed dense-bitmask + sparse-membership terms → correct intersection
 *  - multi-sparse require (smallest-store drive) → intersection
 *  - empty-result cases
 *  - the dense `forEachArchetype` path stays untouched (no sparse consultation).
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import type { EntityID } from "../../entity";

const Position = ["x", "y"] as const;
const Velocity = ["vx", "vy"] as const;

// Collect the entities a sparse query yields, as a sorted plain-number array
// (iteration order over a sparse set is not canonical, the determinism
// paths sort first).
function collect(q: { forEachEntity(cb: (e: EntityID) => void): void }): number[] {
	const out: number[] = [];
	q.forEachEntity((e) => out.push(e as number));
	return out.sort((a, b) => a - b);
}

const sorted = (ids: EntityID[]): number[] => ids.map((e) => e as number).sort((a, b) => a - b);

describe("ECS sparse query integration", () => {
	//=========================================================
	// andSparse, members only, across all archetypes
	//=========================================================

	it("andSparse yields exactly the members, spanning archetypes", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);
		const Marked = world.registerTag({ storage: "sparse" });

		// Three different archetypes: {Pos}, {Pos,Vel}, {} (no dense comps).
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });
		world.addComponent(b, Vel, { vx: 0, vy: 0 });
		const c = world.spawn(); // empty archetype

		// Non-members in the same archetypes.
		const d = world.spawn();
		world.addComponent(d, Pos, { x: 2, y: 2 });
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 3, y: 3 });
		world.addComponent(e, Vel, { vx: 0, vy: 0 });

		world.addComponent(a, Marked);
		world.addComponent(b, Marked);
		world.addComponent(c, Marked);

		// query() with no dense terms → match-all dense. The sparse term filters.
		const q = world.query().and(Marked);
		expect(collect(q)).toEqual(sorted([a, b, c]));
	});

	it("andSparse reflects live add and remove of membership", () => {
		const world = new ECS();
		const Marked = world.registerTag({ storage: "sparse" });
		const a = world.spawn();
		const b = world.spawn();

		const q = world.query().and(Marked);
		expect(collect(q)).toEqual([]);

		world.addComponent(a, Marked);
		expect(collect(q)).toEqual(sorted([a]));

		world.addComponent(b, Marked);
		expect(collect(q)).toEqual(sorted([a, b]));

		world.removeComponent(a, Marked);
		expect(collect(q)).toEqual(sorted([b]));
	});

	//=========================================================
	// notSparse
	//=========================================================

	it("notSparse drops members, keeps the rest of the dense match", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Stunned = world.registerTag({ storage: "sparse" });

		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });
		const c = world.spawn();
		world.addComponent(c, Pos, { x: 2, y: 2 });

		world.addComponent(b, Stunned);

		const q = world.query(Pos).not(Stunned);
		expect(collect(q)).toEqual(sorted([a, c]));
	});

	//=========================================================
	// Mixed dense + sparse → intersection
	//=========================================================

	it("mixed dense bitmask + sparse require returns the intersection", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);
		const Marked = world.registerTag({ storage: "sparse" });

		// Has Pos+Vel and Marked → match.
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.addComponent(a, Vel, { vx: 0, vy: 0 });
		world.addComponent(a, Marked);

		// Has Pos+Vel but not Marked → dropped by sparse require.
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });
		world.addComponent(b, Vel, { vx: 0, vy: 0 });

		// Marked but missing Vel → dropped by dense require.
		const c = world.spawn();
		world.addComponent(c, Pos, { x: 2, y: 2 });
		world.addComponent(c, Marked);

		const q = world.query(Pos, Vel).and(Marked);
		expect(collect(q)).toEqual(sorted([a]));
	});

	it("sparse require composes with dense not()", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);
		const Marked = world.registerTag({ storage: "sparse" });

		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.addComponent(a, Marked);

		// Marked but has the excluded dense Vel → dropped.
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });
		world.addComponent(b, Vel, { vx: 0, vy: 0 });
		world.addComponent(b, Marked);

		const q = world.query(Pos).not(Vel).and(Marked);
		expect(collect(q)).toEqual(sorted([a]));
	});

	//=========================================================
	// Multi-sparse require (smallest-store drive) + exclude combo
	//=========================================================

	it("multiple sparse requires intersect, and the smallest store drives the scan", () => {
		const world = new ECS();
		const A = world.registerTag({ storage: "sparse" });
		const B = world.registerTag({ storage: "sparse" });

		const ents = [0, 1, 2, 3, 4].map(() => world.spawn());
		// A is the larger set. B is the rarer one (drives iteration).
		for (const e of ents) world.addComponent(e, A);
		world.addComponent(ents[1], B);
		world.addComponent(ents[3], B);

		const q = world.query().and(A).and(B);
		expect(collect(q)).toEqual(sorted([ents[1], ents[3]]));
	});

	it("require one sparse and exclude another", () => {
		const world = new ECS();
		const Alive = world.registerTag({ storage: "sparse" });
		const Dead = world.registerTag({ storage: "sparse" });

		const a = world.spawn();
		const b = world.spawn();
		const c = world.spawn();
		world.addComponent(a, Alive);
		world.addComponent(b, Alive);
		world.addComponent(c, Alive);
		world.addComponent(b, Dead);

		const q = world.query().and(Alive).not(Dead);
		expect(collect(q)).toEqual(sorted([a, c]));
	});

	//=========================================================
	// Sparse field data on yielded entities
	//=========================================================

	it("yielded entities expose their sparse field data", () => {
		const world = new ECS();
		const Cooldown = world.registerComponent({ ready_at: "f64" }, { storage: "sparse" });
		const a = world.spawn();
		const b = world.spawn();
		world.addComponent(a, Cooldown, { ready_at: 10 });
		world.addComponent(b, Cooldown, { ready_at: 20 });

		const seen = new Map<number, number>();
		world
			.query()
			.and(Cooldown)
			.forEachEntity((e) => {
				seen.set(e as number, world.getField(e, Cooldown, "ready_at"));
			});
		expect(seen.get(a as number)).toBe(10);
		expect(seen.get(b as number)).toBe(20);
	});

	//=========================================================
	// Empty-result cases
	//=========================================================

	it("empty result: no members, dense match exists", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Marked = world.registerTag({ storage: "sparse" });
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		// Nobody holds Marked.
		expect(collect(world.query(Pos).and(Marked))).toEqual([]);
	});

	it("empty result: members exist but fail the dense term", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Tagged = world.registerTag({ storage: "sparse" });
		const a = world.spawn(); // no Pos
		world.addComponent(a, Tagged);
		expect(collect(world.query(Pos).and(Tagged))).toEqual([]);
	});

	//=========================================================
	// Destruction purges membership from the match
	//=========================================================

	it("destroying a member drops it from the sparse match", () => {
		const world = new ECS();
		const Marked = world.registerTag({ storage: "sparse" });
		const a = world.spawn();
		const b = world.spawn();
		world.addComponent(a, Marked);
		world.addComponent(b, Marked);

		const q = world.query().and(Marked);
		expect(collect(q)).toEqual(sorted([a, b]));

		world.despawn(a);
		world.flush(); // deferred destroy applies + purges sparse data
		expect(collect(q)).toEqual(sorted([b]));
	});

	//=========================================================
	// andSparse and notSparse are cached & stable
	//=========================================================

	it("andSparse returns a stable cached query for the same term", () => {
		const world = new ECS();
		const Marked = world.registerTag({ storage: "sparse" });
		const base = world.query();
		expect(base.and(Marked)).toBe(base.and(Marked));
	});

	it("multi-arg andSparse returns a stable cached query", () => {
		const world = new ECS();
		const A = world.registerTag({ storage: "sparse" });
		const B = world.registerTag({ storage: "sparse" });
		const base = world.query();
		// The multi-arg form used to mint a fresh Query + id + term arrays on every
		// call. It now folds through the single-term cache, so repeated calls are
		// the identical instance.
		expect(base.and(A, B)).toBe(base.and(A, B));
	});

	// contract: QUERY-3
	it("multi-arg notSparse returns a stable cached query", () => {
		const world = new ECS();
		const A = world.registerTag({ storage: "sparse" });
		const B = world.registerTag({ storage: "sparse" });
		const base = world.query();
		expect(base.not(A, B)).toBe(base.not(A, B));
	});

	// contract: QUERY-3
	it("multi-arg andSparse(A, B) is the same instance as the chained form", () => {
		const world = new ECS();
		const A = world.registerTag({ storage: "sparse" });
		const B = world.registerTag({ storage: "sparse" });
		const base = world.query();
		// Folding through the single-term cache means the multi-arg call composes
		// out of the same cached prefixes the chained call builds.
		expect(base.and(A, B)).toBe(base.and(A).and(B));
		expect(base.not(A, B)).toBe(base.not(A).not(B));
	});

	it("multi-arg andSparse still yields the correct intersection", () => {
		const world = new ECS();
		const A = world.registerTag({ storage: "sparse" });
		const B = world.registerTag({ storage: "sparse" });

		const ents = [0, 1, 2, 3, 4].map(() => world.spawn());
		for (const e of ents) world.addComponent(e, A);
		world.addComponent(ents[1], B);
		world.addComponent(ents[3], B);

		// Single-call multi-arg form, equivalent to the chained-require test above.
		const q = world.query().and(A, B);
		expect(collect(q)).toEqual(sorted([ents[1], ents[3]]));
	});

	//=========================================================
	// Dense-only path unaffected: forEachArchetype still yields archetype views
	//=========================================================

	it("dense-only forEachArchetype is untouched by the sparse path", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Marked = world.registerTag({ storage: "sparse" });
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 5, y: 6 });
		world.addComponent(a, Marked);

		// Dense query iterates archetype views regardless of sparse membership.
		let rows = 0;
		world.query(Pos).forEachArchetype((arch) => {
			rows += arch.entityCount;
		});
		expect(rows).toBe(1);
	});

	//=========================================================
	// forEachEntity on a dense-only query (no sparse terms) walks entities
	//=========================================================

	it("forEachEntity on a dense-only query yields all dense matches", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });
		world.spawn(); // no Pos, excluded by the dense term

		expect(collect(world.query(Pos))).toEqual(sorted([a, b]));
	});

	//=========================================================
	// Tag with a non-empty schema works the same
	//=========================================================

	it("works with a sparse component carrying fields, not only tags", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Burning = world.registerComponent({ dps: "f64" }, { storage: "sparse" });

		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.addComponent(a, Burning, { dps: 3 });
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });

		expect(collect(world.query(Pos).and(Burning))).toEqual(sorted([a]));
	});

	//=========================================================
	// Dense-path methods guard against sparse terms
	//=========================================================
	//
	// entityCount, forEachArchetype() and archetypeCount walk only the dense archetype
	// list and never consult the sparse stores. On a sparse-derived query they
	// would fail open and return the unfiltered dense result, so they throw in
	// __DEV__ and name forEachEntity. Tests run under vitest, where __DEV__ is
	// true, so the guard is live.

	// contract: QUERY-6
	it("entityCount throws on a query carrying an andSparse term", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Marked = world.registerTag({ storage: "sparse" });
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.addComponent(a, Marked);

		const q = world.query(Pos).and(Marked);
		expect(() => q.entityCount).toThrow(/forEachEntity/);
	});

	// contract: QUERY-6
	it("entityCount throws on a query carrying a notSparse term", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Stunned = world.registerTag({ storage: "sparse" });
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });

		const q = world.query(Pos).not(Stunned);
		expect(() => q.entityCount).toThrow(/forEachEntity/);
	});

	it("forEachArchetype() throws on a sparse-derived query", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Marked = world.registerTag({ storage: "sparse" });
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.addComponent(a, Marked);

		const q = world.query(Pos).and(Marked);
		// @ts-expect-error, a sparse term has no column span
		expect(() => q.forEachArchetype(() => {})).toThrow(/forEachEntity/);
	});

	// contract: QUERY-6
	it("archetypeCount throws on a sparse-derived query", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const Marked = world.registerTag({ storage: "sparse" });
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.addComponent(a, Marked);

		const q = world.query(Pos).and(Marked);
		expect(() => q.archetypeCount).toThrow(/forEachEntity/);
	});

	it("dense-only queries keep entityCount, forEachArchetype() and archetypeCount working", () => {
		const world = new ECS();
		const Pos = world.registerComponent(Position);
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });

		const q = world.query(Pos);
		expect(q.entityCount).toBe(2);
		expect(q.archetypeCount).toBeGreaterThanOrEqual(1);
		let rows = 0;
		q.forEachArchetype((arch) => {
			rows += arch.entityCount;
		});
		expect(rows).toBe(2);
	});
});
