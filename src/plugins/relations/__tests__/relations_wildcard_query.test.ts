/**
 * Relationship wildcard query terms, `(R, *)` and `(*, T)` as composable
 * query terms, distinct from the cold materializing helpers `pairsOf(R)` and
 * `sourcesOfAny(T)`.
 *
 *  - `andRelation(R)` and `notRelation(R)`, `(R, *)`: match sources that
 *    hold (or don't hold) any target under `R`. Membership semantics (each source
 *    once), iterated via `forEachEntity`, reusing the sparse-match path
 *    (insertion order, canonical sorting reserved for `stateHash` and snapshot).
 *  - `forEachRelatedTo(T)`, `(*, T)`: every source related to `T` under any
 *    relation, dedup'd, ascending-EntityID order, composing with the receiver's
 *    dense, sparse and `(R, *)` predicate.
 *  - Access: `andRelation` needs `relationReads: [R]`. `forEachRelatedTo`
 *    needs `relationReads: [ANY_RELATION]`.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { ANY_RELATION } from "../../../core/ecs/relation";
import { SCHEDULE } from "../../../core/ecs/phase";
import type { EntityID } from "../../../core/ecs/entity";
import type { SystemContext } from "../../../core/ecs/system_context";
import type { SystemConfig } from "../../../core/ecs/system";
import { relations } from "../../relations";

const Position = ["x", "y"] as const;
const Velocity = ["vx", "vy"] as const;

/** Collect a sparse and wildcard query's yielded entities as a sorted number array
 * (membership order is insertion order, not canonical, so sort for set-equality
 * assertions. Determinism of the raw order is asserted separately). */
function collect(q: { forEachEntity(cb: (e: EntityID) => void): void }): number[] {
	const out: number[] = [];
	q.forEachEntity((e) => out.push(e as number));
	return out.sort((a, b) => a - b);
}

const sorted = (ids: EntityID[]): number[] => ids.map((e) => e as number).sort((a, b) => a - b);

// ─────────────────────────── (R, *) andRelation ───────────────────────
describe("(R, *) andRelation, membership", () => {
	it("matches every source holding a target (exclusive), spanning archetypes", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);
		const Targets = world.relations.register();

		// Sources in different archetypes. Some related, some not.
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });
		world.addComponent(b, Vel, { vx: 0, vy: 0 });
		const c = world.spawn(); // empty archetype
		const target = world.spawn();
		const unrelated = world.spawn();
		world.addComponent(unrelated, Pos, { x: 9, y: 9 });

		world.relations.add(a, Targets, target);
		world.relations.add(b, Targets, target);
		world.relations.add(c, Targets, target);

		expect(collect(world.query().andRelation(Targets))).toEqual(sorted([a, b, c]));
	});

	it("matches a multi source once regardless of how many targets it holds", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Likes = world.relations.register({ multi: true });
		const a = world.spawn();
		const t1 = world.spawn();
		const t2 = world.spawn();
		const t3 = world.spawn();
		const b = world.spawn();
		world.relations.add(a, Likes, t1);
		world.relations.add(a, Likes, t2);
		world.relations.add(a, Likes, t3);
		world.relations.add(b, Likes, t1);

		// Membership: a appears once despite three targets (not pair-expansion).
		expect(collect(world.query().andRelation(Likes))).toEqual(sorted([a, b]));
	});

	it("drops a source once its relation is removed", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register();
		const a = world.spawn();
		const b = world.spawn();
		const t = world.spawn();
		world.relations.add(a, Targets, t);
		world.relations.add(b, Targets, t);
		world.relations.remove(a, Targets);
		expect(collect(world.query().andRelation(Targets))).toEqual(sorted([b]));
	});

	it("equals the distinct sources of pairsOf(R)", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Likes = world.relations.register({ multi: true });
		const ents = Array.from({ length: 6 }, () => world.spawn());
		world.relations.add(ents[0], Likes, ents[4]);
		world.relations.add(ents[0], Likes, ents[5]);
		world.relations.add(ents[2], Likes, ents[4]);
		world.relations.add(ents[3], Likes, ents[5]);
		const distinct = [
			...new Set(world.relations.pairsOf(Likes).map(([src]) => src as number))
		].sort((a, b) => a - b);
		expect(collect(world.query().andRelation(Likes))).toEqual(distinct);
	});

	// contract: RELATION-7
	it("still matches an dangling source (membership row persists, like pairsOf)", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register({ onDeleteTarget: "keep" });
		const a = world.spawn();
		const t = world.spawn();
		world.relations.add(a, Targets, t);
		world.despawn(t); // deferred...
		world.flush(); // ...apply: a now dangles at a dead handle, but still "has a pair"
		expect(collect(world.query().andRelation(Targets))).toEqual(sorted([a]));
		// Consistent with the materializing helper.
		expect(world.relations.pairsOf(Targets).map(([src]) => src as number)).toEqual([a as number]);
	});
});

// ─────────────────────────── (R, *) composition ────────────────────────────
describe("(R, *) andRelation and notRelation, composition", () => {
	it("intersects with a dense require term", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Pos = world.registerComponent(Position);
		const Targets = world.relations.register();
		const t = world.spawn();
		const withPos = world.spawn();
		world.addComponent(withPos, Pos, { x: 0, y: 0 });
		world.relations.add(withPos, Targets, t);
		const noPos = world.spawn(); // related but no Pos
		world.relations.add(noPos, Targets, t);
		expect(collect(world.query(Pos).andRelation(Targets))).toEqual(sorted([withPos]));
	});

	it("intersects with a .not() dense exclude", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Pos = world.registerComponent(Position);
		const Vel = world.registerComponent(Velocity);
		const Targets = world.relations.register();
		const t = world.spawn();
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.relations.add(a, Targets, t);
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });
		world.addComponent(b, Vel, { vx: 0, vy: 0 });
		world.relations.add(b, Targets, t);
		expect(collect(world.query(Pos).not(Vel).andRelation(Targets))).toEqual(sorted([a]));
	});

	it("notRelation drops sources that hold the relation", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Pos = world.registerComponent(Position);
		const Targets = world.relations.register();
		const t = world.spawn();
		const related = world.spawn();
		world.addComponent(related, Pos, { x: 0, y: 0 });
		world.relations.add(related, Targets, t);
		const free = world.spawn();
		world.addComponent(free, Pos, { x: 1, y: 1 });
		expect(collect(world.query(Pos).notRelation(Targets))).toEqual(sorted([free]));
	});

	it("composes (R, *) with andSparse (both must hold)", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Marked = world.registerTag({ storage: "sparse" });
		const Targets = world.relations.register();
		const t = world.spawn();
		const a = world.spawn(); // related + marked
		world.relations.add(a, Targets, t);
		world.addComponent(a, Marked);
		const b = world.spawn(); // related, not marked
		world.relations.add(b, Targets, t);
		expect(collect(world.query().andRelation(Targets).and(Marked))).toEqual(sorted([a]));
	});

	it("excludes disabled sources by default, includes them with includeDisabled()", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Pos = world.registerComponent(Position);
		const Targets = world.relations.register();
		const t = world.spawn();
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.relations.add(a, Targets, t);
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 1, y: 1 });
		world.relations.add(b, Targets, t);
		world.disable(b);

		expect(collect(world.query(Pos).andRelation(Targets))).toEqual(sorted([a]));
		expect(collect(world.query(Pos).andRelation(Targets).includeDisabled())).toEqual(
			sorted([a, b])
		);
	});
});

// ─────────────────────────── (R, *) cache stability ────────────────────────
describe("(R, *) andRelation, cached, stable instances", () => {
	it("repeated andRelation from the same parent returns the identical Query", () => {
		const world = ECS.create({ plugins: [relations()] });
		const R = world.relations.register();
		const base = world.query();
		expect(base.andRelation(R)).toBe(base.andRelation(R));
	});

	// contract: QUERY-3
	it("multi-arg andRelation equals the chained form", () => {
		const world = ECS.create({ plugins: [relations()] });
		const A = world.relations.register();
		const B = world.relations.register();
		const base = world.query();
		expect(base.andRelation(A, B)).toBe(base.andRelation(A).andRelation(B));
	});

	it("dense composition keeps the (R, *) term regardless of order", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Pos = world.registerComponent(Position);
		const Targets = world.relations.register();
		const t = world.spawn();
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 0, y: 0 });
		world.relations.add(a, Targets, t);
		const b = world.spawn();
		world.relations.add(b, Targets, t); // related, no Pos
		// andRelation(R).and(Pos) and query(Pos).andRelation(R) agree.
		expect(collect(world.query().andRelation(Targets).and(Pos))).toEqual(sorted([a]));
		expect(collect(world.query(Pos).andRelation(Targets))).toEqual(sorted([a]));
	});
});

// ─────────────────────────── (*, T) forEachRelatedTo ────────────────────
function collectRelated(
	q: { forEachRelatedTo(t: EntityID, cb: (e: EntityID) => void): void },
	T: EntityID
): number[] {
	const out: number[] = [];
	q.forEachRelatedTo(T, (e) => out.push(e as number));
	return out;
}

describe("(*, T) forEachRelatedTo, any relation, fixed target", () => {
	// contract: RELATION-19
	it("collects every source related to T across relation kinds, dedup'd", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register();
		const Likes = world.relations.register({ multi: true });
		const T = world.spawn();
		const a = world.spawn();
		const b = world.spawn();
		const c = world.spawn();
		const other = world.spawn();
		world.relations.add(a, Targets, T);
		world.relations.add(b, Likes, T);
		world.relations.add(c, Targets, T);
		world.relations.add(c, Likes, T); // c related to T via TWO relations → once
		world.relations.add(a, Targets, other); // re-target away is irrelevant; a→other now

		const got = collectRelated(world.query(), T).sort((x, y) => x - y);
		// a re-targeted to `other`, so a no longer points at T. B and c do.
		expect(got).toEqual(sorted([b, c]));
	});

	// contract: RELATION-19
	it("yields the sources by rising id, whatever the relation and the order of the links", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register();
		const Likes = world.relations.register({ multi: true });
		const T = world.spawn();
		const [a, b, c, d] = [world.spawn(), world.spawn(), world.spawn(), world.spawn()];
		world.relations.add(d, Targets, T).add(b, Targets, T);
		world.relations.add(c, Likes, T).add(b, Likes, T).add(a, Likes, T);
		const got: EntityID[] = [];
		world.query().forEachRelatedTo(T, (e) => got.push(e));
		expect(got).toEqual([a, b, c, d]);
	});

	it("yields nothing when no source targets T", () => {
		const world = ECS.create({ plugins: [relations()] });
		world.relations.register();
		const lonely = world.spawn();
		expect(collectRelated(world.query(), lonely)).toEqual([]);
	});

	it("intersects with the receiver's dense predicate", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Pos = world.registerComponent(Position);
		const Targets = world.relations.register();
		const T = world.spawn();
		const withPos = world.spawn();
		world.addComponent(withPos, Pos, { x: 0, y: 0 });
		world.relations.add(withPos, Targets, T);
		const noPos = world.spawn();
		world.relations.add(noPos, Targets, T);
		expect(collectRelated(world.query(Pos), T)).toEqual(sorted([withPos]));
	});

	it("composes with a (R, *) term on the receiver", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register();
		const Likes = world.relations.register({ multi: true });
		const T = world.spawn();
		const a = world.spawn(); // targets T and likes something
		const liked = world.spawn();
		world.relations.add(a, Targets, T);
		world.relations.add(a, Likes, liked);
		const b = world.spawn(); // targets T only
		world.relations.add(b, Targets, T);
		// sources related to T that also have any Likes pair → only a.
		expect(collectRelated(world.query().andRelation(Likes), T)).toEqual(sorted([a]));
	});

	it("is consistent with sourcesOf on an dangling dead target", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Targets = world.relations.register({ onDeleteTarget: "keep" });
		const T = world.spawn();
		const a = world.spawn();
		world.relations.add(a, Targets, T);
		world.despawn(T); // deferred...
		world.flush(); // ...a dangles; reverse entry persists keyed by dead T
		// sourcesOf returns the dangling source. forEachRelatedTo agrees.
		expect(world.relations.sourcesOf(T, Targets).map((e) => e as number)).toEqual([a as number]);
		expect(collectRelated(world.query(), T)).toEqual([a as number]);
	});
});

// ─────────────────────────── determinism ───────────────────────────────────
describe("(R, *) determinism, identical histories yield identical order", () => {
	it("two worlds built by the same op sequence yield the same raw order", () => {
		const build = (): number[] => {
			const world = ECS.create({ plugins: [relations()] });
			const R = world.relations.register();
			const ents = Array.from({ length: 8 }, () => world.spawn());
			// Scrambled-but-fixed insertion order.
			for (const i of [5, 1, 7, 0, 3, 6]) world.relations.add(ents[i], R, ents[2]);
			const out: number[] = [];
			world
				.query()
				.andRelation(R)
				.forEachEntity((e) => out.push(e as number));
			return out;
		};
		expect(build()).toEqual(build());
	});
});

// ─────────────────────────── dense-path guard ──────────────────────────────
describe("(R, *), dense-path methods refuse the wildcard query", () => {
	it("count() and forEachArchetype() throw, steering to forEachEntity", () => {
		const world = ECS.create({ plugins: [relations()] });
		const R = world.relations.register();
		const q = world.query().andRelation(R);
		expect(() => q.entityCount).toThrow(/forEachEntity/);
		expect(() => q.forEachArchetype(() => {})).toThrow(/forEachEntity/);
	});
});

// ─────────────────────────── access checks ───────────────────
function base(overrides: Partial<SystemConfig>): SystemConfig {
	return {
		reads: [],
		writes: [],
		spawns: [],
		transitions: [],
		resourceReads: [],
		resourceWrites: [],
		fn: (_ctx: SystemContext, _dt: number) => {},
		...overrides
	};
}

function runOnce(world: ECS, cfg: SystemConfig): () => void {
	const sys = world.registerSystem(cfg);
	world.addSystems(SCHEDULE.UPDATE, sys);
	world.startup();
	return () => world.update(0);
}

describe("(R, *) and (*, T) access validation", () => {
	it("throws when a system iterates andRelation without declaring relationReads", () => {
		const world = ECS.create({ plugins: [relations()] });
		const R = world.relations.register();
		const a = world.spawn();
		const t = world.spawn();
		world.relations.add(a, R, t);
		const q = world.query().andRelation(R);

		const tick = runOnce(
			world,
			base({
				name: "wildcard_reader",
				fn() {
					q.forEachEntity(() => {});
				}
			})
		);
		expect(tick).toThrow(/system 'wildcard_reader'.*relation.*did not declare/);
	});

	it("permits andRelation iteration when relationReads is declared", () => {
		const world = ECS.create({ plugins: [relations()] });
		const R = world.relations.register();
		const a = world.spawn();
		const t = world.spawn();
		world.relations.add(a, R, t);
		const q = world.query().andRelation(R);

		let n = -1;
		const tick = runOnce(
			world,
			base({
				name: "wildcard_reader_ok",
				relationReads: [R],
				fn() {
					n = 0;
					q.forEachEntity(() => n++);
				}
			})
		);
		expect(tick).not.toThrow();
		expect(n).toBe(1);
	});

	// contract: ACCESS-10
	it("forEachRelatedTo throws without ANY_RELATION, passes with it", () => {
		const world = ECS.create({ plugins: [relations()] });
		const R = world.relations.register();
		const a = world.spawn();
		const T = world.spawn();
		world.relations.add(a, R, T);
		const q = world.query();

		const undeclared = runOnce(
			world,
			base({
				name: "related_reader",
				fn() {
					q.forEachRelatedTo(T, () => {});
				}
			})
		);
		expect(undeclared).toThrow(/system 'related_reader'.*did not declare/);

		const world2 = ECS.create({ plugins: [relations()] });
		const R2 = world2.relations.register();
		const a2 = world2.spawn();
		const T2 = world2.spawn();
		world2.relations.add(a2, R2, T2);
		const q2 = world2.query();
		let n = -1;
		const declared = runOnce(
			world2,
			base({
				name: "related_reader_ok",
				relationReads: [ANY_RELATION],
				fn() {
					n = 0;
					q2.forEachRelatedTo(T2, () => n++);
				}
			})
		);
		expect(declared).not.toThrow();
		expect(n).toBe(1);
	});

	// contract: ACCESS-10
	it("forEachRelatedTo throws when the system names one relation", () => {
		const world = ECS.create({ plugins: [relations()] });
		const R = world.relations.register();
		const a = world.spawn();
		const t = world.spawn();
		world.relations.add(a, R, t);
		const q = world.query();
		const tick = runOnce(
			world,
			base({
				name: "one_relation_reader",
				relationReads: [R],
				fn() {
					q.forEachRelatedTo(t, () => {});
				}
			})
		);
		expect(tick).toThrow(/system 'one_relation_reader'.*did not declare/);
	});

	// contract: ACCESS-7
	it("a dense write declaration does not authorise a (R, *) wildcard read", () => {
		const world = ECS.create({ plugins: [relations()] });
		const Pos = world.registerComponent(["x"] as const);
		const R = world.relations.register(); // relation id 0, same number as Pos
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 1 });
		const t = world.spawn();
		world.relations.add(a, R, t);
		const q = world.query(Pos).andRelation(R);

		const tick = runOnce(
			world,
			base({
				name: "dense_writer_touching_wildcard",
				writes: [Pos],
				fn() {
					q.forEachEntity(() => {});
				}
			})
		);
		expect(tick).toThrow(/relation.*did not declare/);
	});
});
