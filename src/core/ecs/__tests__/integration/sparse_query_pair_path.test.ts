/**
 * The sparse fast path must give the same entities, in the same order, as the
 * general loop. An empty `notSparse` term sends a query to the general loop.
 */

import { describe, expect, it } from "vitest";
import { DEV } from "../../../../dev_flag";
import { ECS } from "../../ecs";
import { ECS_ERROR } from "../../utils/error";
import type { EntityID } from "../../entity";

type Walkable = { forEachEntity(cb: (e: EntityID) => void): void };

function walk(q: Walkable): number[] {
	const out: number[] = [];
	q.forEachEntity((e) => out.push(e as number));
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

function randomWorld(seed: number) {
	const r = rng(seed);
	const ecs = new ECS();
	const Pos = ecs.registerComponent({ x: "f64" });
	const Tag = ecs.registerTag();
	const Other = ecs.registerTag();
	const A = ecs.registerComponent({ v: "f64" }, { storage: "sparse" });
	const B = ecs.registerTag({ storage: "sparse" });
	// No members. `notSparse(Never)` forces the general loop.
	const Never = ecs.registerTag({ storage: "sparse" });

	const live: EntityID[] = [];
	for (let i = 0; i < 200; i++) {
		const e = ecs.spawn();
		const shape = r();
		// Some entities keep no dense component.
		if (shape > 0.1) ecs.addComponent(e, Pos, { x: i });
		if (shape > 0.4) ecs.addComponent(e, Tag);
		if (shape > 0.7) ecs.addComponent(e, Other);
		if (r() < 0.8) ecs.addComponent(e, A, { v: i });
		// `B` is rarer on even seeds, so both driver choices occur.
		if (r() < (seed % 2 === 0 ? 0.3 : 0.9)) ecs.addComponent(e, B);
		live.push(e);
	}
	for (const e of live) {
		const roll = r();
		if (roll < 0.1) ecs.despawn(e);
		else if (roll < 0.2 && ecs.hasComponent(e, Pos)) ecs.disable(e);
		else if (roll < 0.25) ecs.removeComponent(e, A);
	}
	// Used slots make a walk by slot dear, so both loops start from the members.
	for (let i = 0; i < 4000; i++) ecs.spawn();
	return { ecs, Pos, Tag, Other, A, B, Never, live };
}

describe("sparse walk, one or two sparse requires", () => {
	// contract: SPARSE-6
	it("yields the same entities in the same order as the general loop, across random worlds", () => {
		for (let seed = 1; seed <= 40; seed++) {
			const { ecs, Pos, Tag, Other, A, B, Never } = randomWorld(seed);
			const queries = [
				ecs.query().and(A),
				ecs.query().and(A, B),
				ecs.query().and(B, A),
				ecs.query(Pos).and(A, B),
				ecs.query(Pos).not(Tag).and(A, B),
				ecs.query(Pos).or(Tag, Other).and(B),
				ecs.query().includeDisabled().and(A, B),
				ecs.query(Pos).includeDisabled().and(A)
			];
			for (const q of queries) {
				const fast = walk(q);
				const general = walk(q.not(Never));
				expect(fast, `seed ${seed}`).toEqual(general);
			}
		}
	});

	it("matches a model of the terms", () => {
		for (let seed = 1; seed <= 20; seed++) {
			const { ecs, Pos, Tag, A, B, live } = randomWorld(seed);
			const q = ecs.query(Pos).not(Tag).and(A, B);
			const want: number[] = [];
			for (const e of live) {
				if (!ecs.isAlive(e) || ecs.isDisabled(e)) continue;
				if (!ecs.hasComponent(e, Pos) || ecs.hasComponent(e, Tag)) continue;
				if (!ecs.hasSparse(e, A) || !ecs.hasSparse(e, B)) continue;
				want.push(e as number);
			}
			want.sort((a, b) => a - b);
			expect(
				walk(q).sort((a, b) => a - b),
				`seed ${seed}`
			).toEqual(want);
		}
	});

	it("drives from the smaller store when the second require is smaller", () => {
		const ecs = new ECS();
		const Big = ecs.registerTag({ storage: "sparse" });
		const Small = ecs.registerTag({ storage: "sparse" });
		const ids = Array.from({ length: 6 }, () => ecs.spawn());
		for (const e of ids) ecs.addComponent(e, Big);
		// Reverse order, so the two member lists differ.
		ecs.addComponent(ids[4], Small);
		ecs.addComponent(ids[1], Small);
		expect(walk(ecs.query().and(Big, Small))).toEqual([ids[4], ids[1]]);
		expect(walk(ecs.query().and(Small, Big))).toEqual([ids[4], ids[1]]);
	});

	it("sees a remove made during the walk as the general loop sees it", () => {
		const run = (general: boolean): number[] => {
			const ecs = new ECS();
			const A = ecs.registerTag({ storage: "sparse" });
			const B = ecs.registerTag({ storage: "sparse" });
			const Never = ecs.registerTag({ storage: "sparse" });
			const ids = Array.from({ length: 8 }, () => ecs.spawn());
			for (const e of ids) {
				ecs.addComponent(e, A);
				ecs.addComponent(e, B);
			}
			const base = ecs.query().and(A, B);
			const q = general ? base.not(Never) : base;
			const seen: number[] = [];
			q.forEachEntity((e) => {
				seen.push(e as number);
				// Unbuffered edits during the walk. Both loops must see them the same way.
				if (seen.length === 2) {
					ecs.removeComponent(ids[7], A);
					ecs.removeComponent(ids[5], B);
				}
			});
			return seen;
		};
		if (!DEV) {
			expect(run(false)).toEqual(run(true));
			return;
		}
		const refused = expect.objectContaining({ category: ECS_ERROR.STRUCTURAL_DURING_ITERATION });
		for (const general of [false, true]) {
			let thrown: unknown;
			try {
				run(general);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toEqual(refused);
		}
	});
});
