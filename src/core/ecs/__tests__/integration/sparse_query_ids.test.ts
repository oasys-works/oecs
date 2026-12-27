/**
 * `forEachIds` must give the entities of `forEachEntity`, in the same
 * order, for every query shape.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import type { EntityID } from "../../entity";
import type { Query } from "../../query";

function walk(q: Query<any>): number[] {
	const out: number[] = [];
	q.forEachEntity((e) => out.push(e as number));
	return out;
}

function walkBatch(q: Query<any>, counts: number[] = []): number[] {
	const out: number[] = [];
	q.forEachIds((ids, count) => {
		counts.push(count);
		for (let i = 0; i < count; i++) out.push(ids[i] as number);
	});
	return out;
}

// Seeded, so a failure names its seed.
function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** `spare` entities with nothing in the query make a walk over the slots cost too much. */
function randomWorld(seed: number, n = 200, spare = 0) {
	const r = rng(seed);
	const ecs = new ECS();
	const Pos = ecs.registerComponent({ x: "f64" });
	const Tag = ecs.registerTag();
	const Other = ecs.registerTag();
	const A = ecs.registerComponent({ v: "f64" }, { storage: "sparse" });
	const B = ecs.registerTag({ storage: "sparse" });
	const C = ecs.registerTag({ storage: "sparse" });

	const live: EntityID[] = [];
	for (let i = 0; i < n; i++) {
		const e = ecs.spawn();
		const shape = r();
		if (shape > 0.1) ecs.addComponent(e, Pos, { x: i });
		if (shape > 0.4) ecs.addComponent(e, Tag);
		if (shape > 0.7) ecs.addComponent(e, Other);
		if (r() < 0.8) ecs.addComponent(e, A, { v: i });
		if (r() < (seed % 2 === 0 ? 0.3 : 0.9)) ecs.addComponent(e, B);
		if (r() < 0.5) ecs.addComponent(e, C);
		live.push(e);
	}
	for (const e of live) {
		const roll = r();
		if (roll < 0.1) ecs.despawn(e);
		else if (roll < 0.2 && ecs.hasComponent(e, Pos)) ecs.disable(e);
		else if (roll < 0.25) ecs.removeComponent(e, A);
	}
	const Elsewhere = ecs.registerTag();
	if (spare > 0) ecs.spawnMany(ecs.template(Elsewhere), spare);
	return { ecs, Pos, Tag, Other, A, B, C };
}

const ORDERS = [
	["by slot", 0],
	["from the members", 100_000]
] as const;

describe("forEachIds", () => {
	// contract: SPARSE-6
	it("gives the entities of forEachEntity in the same order, across random worlds", () => {
		for (let seed = 1; seed <= 40; seed++) {
			const { ecs, Pos, Tag, Other, A, B, C } = randomWorld(seed, 200, seed % 4 < 2 ? 10_000 : 0);
			const queries = [
				ecs.query().and(A),
				ecs.query().and(A, B),
				ecs.query().and(B, A),
				ecs.query().and(A, B, C),
				ecs.query(Pos).and(A).not(B),
				ecs.query(Pos).and(A, B).not(C),
				ecs.query(Pos).not(Tag).and(A, B),
				ecs.query(Pos).or(Tag, Other).and(B),
				ecs.query(Pos).not(A),
				ecs.query(Pos).not(A, C),
				ecs.query(Pos),
				ecs.query(Pos).not(Tag),
				ecs.query().includeDisabled().and(A, B),
				ecs.query(Pos).includeDisabled().not(B),
				ecs.query(Pos).includeDisabled()
			];
			for (const q of queries) expect(walkBatch(q), `seed ${seed}`).toEqual(walk(q));
		}
	});

	// contract: SPARSE-9
	it.each(ORDERS)("splits a long match into runs and keeps the order: %s", (_, spare) => {
		const { ecs, Pos, A, B, C } = randomWorld(3, 6000, spare);
		for (const q of [ecs.query().and(A, B), ecs.query(Pos).not(C)]) {
			const counts: number[] = [];
			const got = walkBatch(q, counts);
			expect(got).toEqual(walk(q));
			expect(new Set(got).size).toBe(got.length);
			expect(counts.length).toBeGreaterThan(1);
			for (const c of counts) expect(c).toBeGreaterThan(0);
		}
	});

	// contract: SPARSE-6
	it("drives from the first of two stores of one size", () => {
		const ecs = new ECS();
		const P = ecs.registerTag({ storage: "sparse" });
		const Q = ecs.registerTag({ storage: "sparse" });
		const R = ecs.registerTag({ storage: "sparse" });
		const ids = Array.from({ length: 4 }, () => ecs.spawn());
		for (let i = 0; i < 200; i++) ecs.spawn();
		// The same members in different orders, so the driver sets the order.
		for (const i of [0, 1, 2, 3]) ecs.addComponent(ids[i], P);
		for (const i of [3, 2, 1, 0]) ecs.addComponent(ids[i], Q);
		for (const i of [2, 0, 3, 1]) ecs.addComponent(ids[i], R);
		for (const [q, order] of [
			[ecs.query().and(P, Q), [0, 1, 2, 3]],
			[ecs.query().and(Q, P), [3, 2, 1, 0]],
			[ecs.query().and(R, P, Q), [2, 0, 3, 1]],
			[ecs.query().and(Q, R, P), [3, 2, 1, 0]]
		] as const) {
			const want = order.map((i) => ids[i]);
			expect(walk(q)).toEqual(want);
			expect(walkBatch(q)).toEqual(want);
		}
	});

	it("gives no call for an empty match", () => {
		const ecs = new ECS();
		const A = ecs.registerTag({ storage: "sparse" });
		const Pos = ecs.registerComponent({ x: "f64" });
		let calls = 0;
		ecs
			.query()
			.and(A)
			.forEachIds(() => calls++);
		ecs
			.query(Pos)
			.not(A)
			.forEachIds(() => calls++);
		ecs.query(Pos).forEachIds(() => calls++);
		expect(calls).toBe(0);
	});

	// contract: SPARSE-7
	it.each(ORDERS)("keeps the outer run intact through a nested walk: %s", (_, spare) => {
		const { ecs, Pos, A, B, C } = randomWorld(8, 3000, spare);
		const outer = ecs.query().and(A, B);
		const inner = ecs.query(Pos).and(C);
		const innerWant = walk(inner);
		const got: number[] = [];
		outer.forEachIds((ids, count) => {
			const before = Array.from({ length: count }, (_, i) => ids[i] as number);
			expect(walkBatch(inner)).toEqual(innerWant);
			for (let i = 0; i < count; i++) got.push(ids[i] as number);
			expect(got.slice(got.length - count)).toEqual(before);
		});
		expect(got).toEqual(walk(outer));
	});

	// contract: SPARSE-5
	it.each(ORDERS)("releases its buffer when the callback throws: %s", (_, spare) => {
		const { ecs, A, B, C } = randomWorld(5, 3000, spare);
		const q = ecs.query().and(A, B);
		const want = walk(q);
		expect(() =>
			q.forEachIds(() => {
				throw new Error("boom");
			})
		).toThrow("boom");
		// The outer walk must own its buffer again, so a nested walk cannot refill it.
		const inner = ecs.query().and(C);
		const got: number[] = [];
		q.forEachIds((ids, count) => {
			const before = Array.from({ length: count }, (_, i) => ids[i] as number);
			walkBatch(inner);
			for (let i = 0; i < count; i++) got.push(ids[i] as number);
			expect(got.slice(got.length - count)).toEqual(before);
		});
		expect(got).toEqual(want);
	});
});

describe("the buffer of a run of ids", () => {
	// contract: SPARSE-7
	it("serves the next walk again after a callback that throws", () => {
		const { ecs, A, B } = randomWorld(5, 300);
		const q = ecs.query().and(A, B);
		const buffers: unknown[] = [];
		const run = (bad: boolean) => () =>
			q.forEachIds((ids) => {
				buffers.push(ids);
				if (bad) throw new Error("boom");
			});
		let throws = false;
		const bad = q.where({
			name: "throws",
			matches: () => {
				if (throws) throw new Error("boom");
				return true;
			}
		});
		// The list is there, so only the walk of firstEntity asks again.
		bad.nonEmptyArchs();
		throws = true;
		for (let i = 0; i < 2; i++) {
			expect(run(true)).toThrow("boom");
			expect(() => q.forEachEntity(() => run(true)())).toThrow("boom");
			expect(() => bad.firstEntity()).toThrow("boom");
		}
		run(false)();
		run(false)();
		expect(buffers[buffers.length - 1]).toBe(buffers[0]);
	});
});
