/**
 * A walk with sparse components starts from the cheaper side: the members of a sparse
 * component, or the rows of the archetypes. The side changes the order and nothing else.
 */

import { describe, expect, it } from "vitest";
import { DEV } from "../../../../dev_flag";
import { ECS, or, type EntityID } from "../../../../index";
import { relations } from "../../../../plugins/relations";
import type { Query } from "../../query";

type Q = Query<any>;

/** The archetypes win when they have this many times fewer rows than the sparse component
 * has members, or fewer still. */
const FEWER = 4;
/** The strangers that let `rows` rows just win. */
const crowd = (rows: number): number => rows * (FEWER - 1);

function walk(q: Q): EntityID[] {
	const out: EntityID[] = [];
	q.forEachEntity((e) => void out.push(e));
	return out;
}

function walkIds(q: Q): EntityID[] {
	const out: EntityID[] = [];
	q.forEachIds((ids, count) => {
		for (let i = 0; i < count; i++) out.push(ids[i] as EntityID);
	});
	return out;
}

/** The rows are in three archetypes, and every row is a member of each sparse component. The
 * members joined from the last row to the first, so the order names the side. `strangers`
 * are members with no row in the query. */
function world({ a = 2, b = 2, c = 1, strangers = 0 } = {}) {
	const ecs = ECS.create({ plugins: [relations()] });
	const P = ecs.registerComponent({ x: "f64" });
	const B = ecs.registerTag();
	const C = ecs.registerTag();
	const Elsewhere = ecs.registerTag();
	const S = ecs.registerComponent({ s: "f64" }, { storage: "sparse" });
	const T = ecs.registerTag({ storage: "sparse" });
	const U = ecs.registerTag({ storage: "sparse" });
	const Never = ecs.registerTag({ storage: "sparse" });
	const Child = ecs.relations.register({ exclusive: true });
	const parent = ecs.spawn();

	const spawn = (...tags: (typeof B)[]): EntityID => {
		const e = ecs.spawn();
		ecs.addComponent(e, P, { x: 1 });
		for (const tag of tags) ecs.addComponent(e, tag);
		return e;
	};
	for (let i = 0; i < a; i++) spawn();
	for (let i = 0; i < b; i++) spawn(B);
	for (let i = 0; i < c; i++) spawn(C);
	const rows = walk(ecs.query(P));

	const join = (e: EntityID): void => {
		ecs.addComponent(e, S, { s: 1 });
		ecs.addComponent(e, T);
		ecs.addComponent(e, U);
		ecs.relations.add(e, Child, parent);
	};
	for (let i = 0; i < strangers; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, Elsewhere);
		join(e);
	}
	const joined = rows.slice().reverse();
	joined.forEach(join);

	/** Moves `e` to the archetype of `other`. */
	const moveTo = (e: EntityID, other: EntityID): void => {
		for (const tag of [B, C]) {
			if (ecs.hasComponent(other, tag)) {
				if (!ecs.hasComponent(e, tag)) ecs.addComponent(e, tag);
			} else if (ecs.hasComponent(e, tag)) ecs.removeComponent(e, tag);
		}
	};
	return { ecs, P, B, C, S, T, U, Never, Child, rows, joined, moveTo };
}
type World = ReturnType<typeof world>;

const SHAPES: [string, (w: World) => Q][] = [
	["one sparse component", (w) => w.ecs.query(w.P).and(w.S)],
	["two", (w) => w.ecs.query(w.P).and(w.S, w.T)],
	["three", (w) => w.ecs.query(w.P).and(w.S, w.T, w.U)],
	["one, and not another", (w) => w.ecs.query(w.P).and(w.S).not(w.Never)],
	["two, and not another", (w) => w.ecs.query(w.P).and(w.S, w.T).not(w.Never)],
	["a relation", (w) => w.ecs.query(w.P).andRelation(w.Child)],
	["a relation and a sparse component", (w) => w.ecs.query(w.P).andRelation(w.Child).and(w.S)],
	["one, with the disabled entities", (w) => w.ecs.query(w.P).includeDisabled().and(w.S)]
];

describe("the side that a sparse walk starts from", () => {
	// contract: SPARSE-6
	it.each(SHAPES)(
		"starts from the archetypes when they have a quarter as many rows: %s",
		(_, shape) => {
			const w = world({ strangers: crowd(5) });
			expect(walk(shape(w))).toEqual(w.rows);
			expect(walkIds(shape(w))).toEqual(w.rows);
		}
	);

	// contract: SPARSE-6
	it.each(SHAPES)(
		"starts from the sparse component when it has one member less: %s",
		(_, shape) => {
			const w = world({ strangers: crowd(5) - 1 });
			expect(walk(shape(w))).toEqual(w.joined);
			expect(walkIds(shape(w))).toEqual(w.joined);
		}
	);

	// contract: SPARSE-6
	it("counts the rows of the archetypes that where() leaves", () => {
		const w = world({ a: 3, b: 2, c: 2, strangers: 4 * FEWER - 7 });
		const { ecs, P, B, C, S } = w;
		const tagged = w.rows.slice(3);
		const q = ecs.query(P, S).where(or(B, C));
		expect(walk(q)).toEqual(tagged);
		expect(walkIds(q)).toEqual(tagged);
		expect(walk(ecs.query(P, S))).toEqual(w.joined);
	});

	// contract: SPARSE-6
	it("counts disabled rows only when the query includes them", () => {
		const w = world({ a: 4, b: 0, c: 0, strangers: 3 * FEWER - 4 });
		const { ecs, P, S } = w;
		ecs.disable(w.rows[3]);
		const enabled = w.rows.slice(0, 3);
		const q = ecs.query(P, S);
		expect(walk(q)).toEqual(enabled);
		expect(walkIds(q)).toEqual(enabled);
		const all = q.includeDisabled();
		expect(walk(all)).toEqual(w.joined);
		expect(walkIds(all)).toEqual(w.joined);
	});

	// contract: SPARSE-6
	it("finds the entities with no dense component, however few rows there are", () => {
		const ecs = new ECS();
		const P = ecs.registerComponent({ x: "f64" });
		const Gone = ecs.registerTag();
		const S = ecs.registerTag({ storage: "sparse" });
		const bare = Array.from({ length: 4 }, () => ecs.spawn());
		const placed = ecs.spawn();
		ecs.addComponent(placed, P, { x: 1 });
		ecs.disable(bare[0]);
		const joined = [bare[2], placed, bare[0], bare[3], bare[1]];
		for (const e of joined) ecs.addComponent(e, S);
		const enabled = joined.filter((e) => e !== bare[0]);
		for (const q of [ecs.query().and(S), ecs.query().not(Gone).and(S)]) {
			expect(walk(q)).toEqual(enabled);
			expect(walkIds(q)).toEqual(enabled);
			expect(walk(q.includeDisabled())).toEqual(joined);
			expect(walkIds(q.includeDisabled())).toEqual(joined);
		}
	});

	// contract: SPARSE-6
	it("agrees with a model of the two sides, across random worlds", () => {
		const sides = { members: 0, rows: 0 };
		for (let seed = 1; seed <= 40; seed++) {
			const { ecs, P, Tag, Other, S, T, U } = randomWorld(seed);
			const members = (def: typeof S | typeof T) =>
				walk(
					ecs
						.query()
						.includeDisabled()
						.and(def as typeof S)
				);
			const dense: Q[] = [
				ecs.query(P),
				ecs.query(P, Tag),
				ecs.query(P).not(Tag),
				ecs.query(P, Tag, Other).includeDisabled(),
				ecs.query(P).where(or(Tag, Other))
			];
			for (const base of dense)
				for (const terms of [[S], [T], [S, T], [T, S], [U, S, T]]) {
					const rows = walk(base);
					const lists = terms.map(members);
					const smallest = lists.reduce((best, list) => (list.length < best.length ? list : best));
					const fromRows = rows.length * FEWER <= smallest.length;
					sides[fromRows ? "rows" : "members"]++;
					const all = [rows, ...lists].map((list) => new Set(list));
					const want = (fromRows ? rows : smallest).filter((e) => all.every((set) => set.has(e)));
					const q = terms.reduce((sofar, def) => sofar.and(def as typeof S), base);
					expect(walk(q), `seed ${seed}`).toEqual(want);
					expect(walkIds(q), `seed ${seed}`).toEqual(want);
				}
		}
		expect(Math.min(sides.members, sides.rows)).toBeGreaterThan(200);
	});
});

type Change = [string, boolean, (w: World, e: EntityID, at: EntityID) => void];

/** Each acts on `e`, which is still to come, while the walk is at another archetype. The
 * flag says if `e` still matches at its turn. */
const CHANGES: Change[] = [
	["moves one to come to the archetype of the walk", true, (w, e, at) => w.moveTo(e, at)],
	["disables one to come", false, (w, e) => w.ecs.disable(e)],
	[
		"gives one to come a component that the query excludes",
		false,
		(w, e) => w.ecs.addComponent(e, w.Never)
	],
	[
		"takes a dense component of the query from one to come",
		false,
		(w, e) => w.ecs.removeComponent(e, w.P)
	]
];

/** A dev build refuses these, as QUERY-18 says. */
const UNCHECKED: Change[] = [
	["ends one to come", false, (w, e) => w.ecs.despawn(e)],
	[
		"ends one to come, and a new entity gets its slot",
		false,
		(w, e, at) => {
			w.ecs.despawn(e);
			const next = w.ecs.spawn();
			expect((next as number) & 0xfffff).toBe((e as number) & 0xfffff);
			w.ecs.addComponent(next, w.P, { x: 1 });
			w.moveTo(next, at);
		}
	]
];

describe.each([
	["the sparse component", false],
	["the archetypes", true]
])("a sparse walk from %s", (_, fromRows) => {
	const query = (w: World): Q => w.ecs.query(w.P).and(w.S).not(w.Never);
	const orderOf = (w: World): EntityID[] => (fromRows ? w.rows : w.joined);

	const inEach = (...[, comes, act]: Change): void => {
		const w = world({ strangers: fromRows ? crowd(5) : 0 });
		const order = orderOf(w);
		const last = order[order.length - 1];
		const seen: EntityID[] = [];
		query(w).forEachEntity((e) => {
			seen.push(e);
			if (seen.length === 1) act(w, last, e);
		});
		expect(seen).toEqual(comes ? order : order.slice(0, -1));
	};
	const inRuns = (...[, comes, act]: Change): void => {
		const w = world({ a: 1100, b: 2, c: 1100, strangers: fromRows ? crowd(2202) : 0 });
		const order = orderOf(w);
		const last = order[order.length - 1];
		const seen: EntityID[] = [];
		let runs = 0;
		query(w).forEachIds((ids, count) => {
			for (let i = 0; i < count; i++) seen.push(ids[i] as EntityID);
			if (++runs === 1) act(w, last, ids[0] as EntityID);
		});
		expect(runs).toBeGreaterThan(1);
		expect(seen).toEqual(comes ? order : order.slice(0, -1));
	};

	// contract: SPARSE-8
	it.each(CHANGES)("a callback %s", inEach);

	// contract: SPARSE-8
	it.runIf(!DEV).each(UNCHECKED)("in production, a callback %s", inEach);

	// contract: SPARSE-8
	it.each([
		["one sparse component", (w: World) => w.ecs.query(w.P).and(w.S)],
		["one, and not another", query]
	])("a callback moves the next one to the archetype of the walk: %s", (_shape, shape) => {
		const w = world({ a: 1, b: 0, c: 1, strangers: fromRows ? crowd(2) : 0 });
		const order = orderOf(w);
		const seen: EntityID[] = [];
		shape(w).forEachEntity((e) => {
			seen.push(e);
			if (e === order[0]) w.moveTo(order[1], e);
		});
		expect(seen).toEqual(order);
	});

	// contract: SPARSE-8
	it.each(CHANGES)("a callback of a run %s", inRuns);

	// contract: SPARSE-8
	it.runIf(!DEV).each(UNCHECKED)("in production, a callback of a run %s", inRuns);

	// contract: SPARSE-8
	it("a callback moves one that came to an archetype to come", () => {
		const w = world({ strangers: fromRows ? crowd(5) : 0 });
		const order = orderOf(w);
		const seen: EntityID[] = [];
		query(w).forEachEntity((e) => {
			seen.push(e);
			if (e === w.rows[2] || e === w.rows[3]) w.moveTo(order[0], order[order.length - 1]);
		});
		expect(seen).toEqual(order);
	});

	// contract: SPARSE-8
	it.each(["forEachEntity", "forEachIds"] as const)(
		"keeps the outer walk intact through other walks inside it: %s",
		(form) => {
			const w = world({ a: 1100, b: 2, c: 1100, strangers: fromRows ? crowd(2202) : 0 });
			const order = orderOf(w);
			const inner = w.ecs.query(w.P, w.S).where(or(w.C));
			const want = walk(inner);
			expect(want).toHaveLength(1100);
			const seen: EntityID[] = [];
			let calls = 0;
			const nest = (): void => {
				if (++calls > 2) return;
				expect(walk(inner)).toEqual(want);
				expect(walkIds(inner)).toEqual(want);
			};
			if (form === "forEachEntity")
				query(w).forEachEntity((e) => {
					seen.push(e);
					nest();
				});
			else
				query(w).forEachIds((ids, count) => {
					nest();
					for (let i = 0; i < count; i++) seen.push(ids[i] as EntityID);
				});
			expect(seen).toEqual(order);
		}
	);
});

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
	const P = ecs.registerComponent({ x: "f64" });
	const Tag = ecs.registerTag();
	const Other = ecs.registerTag();
	const S = ecs.registerComponent({ s: "f64" }, { storage: "sparse" });
	const T = ecs.registerTag({ storage: "sparse" });
	const U = ecs.registerTag({ storage: "sparse" });
	const placed = r() ** 2;
	const live = Array.from({ length: 120 }, () => {
		const e = ecs.spawn();
		if (r() < placed) ecs.addComponent(e, P, { x: 1 });
		if (r() < 0.5) ecs.addComponent(e, Tag);
		if (r() < 0.3) ecs.addComponent(e, Other);
		return e;
	});
	const shuffled = live
		.map((e) => ({ e, at: r() }))
		.sort((x, y) => x.at - y.at)
		.map(({ e }) => e);
	const [inS, inT, inU] = [r(), r(), 0.5 + r() / 2];
	for (const e of shuffled) {
		if (r() < inS) ecs.addComponent(e, S, { s: 1 });
		if (r() < inT) ecs.addComponent(e, T);
		if (r() < inU) ecs.addComponent(e, U);
	}
	for (const e of live) {
		const roll = r();
		if (roll < 0.1) ecs.despawn(e);
		else if (roll < 0.2) ecs.disable(e);
	}
	return { ecs, P, Tag, Other, S, T, U };
}
