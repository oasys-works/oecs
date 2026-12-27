/**
 * `firstEntity` and `singleEntity` answer as the whole walk does, and stop as soon as
 * they know the answer.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ECS, type EntityID } from "../../../../index";
import { relations } from "../../../../plugins/relations";
import { SparseComponentStore } from "../../sparse_store";
import { ECS_ERROR } from "../../utils/error";
import type { Query } from "../../query";

type Q = Query<any>;

const TAGS = 6;
const FEW = 10;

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

/** `rows` entities with P in `kinds` archetypes, and `strangers` without it. `share` says how
 * many of all the entities join each sparse component, and they join in a random order. The
 * world has used `slots` slots. */
function world({
	rows = 1 << TAGS,
	kinds = 1 << TAGS,
	strangers = 0,
	share = 1,
	seed = 1,
	slots = 0
} = {}) {
	const r = rng(seed);
	const ecs = ECS.create({ plugins: [relations()] });
	const P = ecs.registerComponent({ x: "f64" });
	const Elsewhere = ecs.registerTag();
	const tags = Array.from({ length: TAGS }, () => ecs.registerTag());
	const [S, T, U, Never] = Array.from({ length: 4 }, () => ecs.registerTag({ storage: "sparse" }));
	const Child = ecs.relations.register({ exclusive: true });
	const Kin = ecs.relations.register({ exclusive: true });
	const parent = ecs.spawn();
	const all: EntityID[] = [];
	const join = (e: EntityID): void => {
		for (const def of [S, T, U]) if (r() < share) ecs.addComponent(e, def);
		if (r() < share) ecs.relations.add(e, Child, parent);
		if (r() >= share) ecs.addComponent(e, Never);
		if (r() >= share) ecs.relations.add(e, Kin, parent);
		if (r() >= share) ecs.disable(e);
	};
	for (let i = 0; i < rows; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, P, { x: 1 });
		for (let t = 0; t < TAGS; t++) if (((i % kinds) >> t) & 1) ecs.addComponent(e, tags[t]);
		all.push(e);
	}
	for (let i = 0; i < strangers; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, Elsewhere);
		all.push(e);
	}
	for (let i = all.length; i > 0; i--) join(all.splice(Math.floor(r() * i), 1)[0]);
	if (slots > 0) ecs.spawnMany(ecs.template(Elsewhere), slots);
	return { ecs, P, S, T, U, Never, Child, Kin };
}
type World = ReturnType<typeof world>;

const SHAPES: [string, (w: World) => Q][] = [
	["one sparse component", (w) => w.ecs.query(w.P).and(w.S)],
	["two", (w) => w.ecs.query(w.P).and(w.S, w.T)],
	["three", (w) => w.ecs.query(w.P).and(w.S, w.T, w.U)],
	["one, and not another", (w) => w.ecs.query(w.P).and(w.S).not(w.Never)],
	["only not another", (w) => w.ecs.query(w.P).not(w.Never)],
	[
		"only not another, with the disabled entities",
		(w) => w.ecs.query(w.P).includeDisabled().not(w.Never)
	],
	["a relation", (w) => w.ecs.query(w.P).andRelation(w.Child)],
	["a relation and a sparse component", (w) => w.ecs.query(w.P).andRelation(w.Child).and(w.S)],
	["not a relation", (w) => w.ecs.query(w.P).and(w.S).notRelation(w.Kin)],
	["with the disabled entities", (w) => w.ecs.query(w.P).includeDisabled().and(w.S, w.T)],
	["no dense component", (w) => w.ecs.query().and(w.S, w.T)],
	["only dense components", (w) => w.ecs.query(w.P)]
];

const walk = (q: Q): EntityID[] => {
	const out: EntityID[] = [];
	q.forEachEntity((e) => void out.push(e));
	return out;
};

afterEach(() => void vi.restoreAllMocks());

describe("the first match", () => {
	// contract: QUERY-20
	it.each([
		...SHAPES,
		[
			"in the order of a hierarchy",
			(w: World) => w.ecs.query(w.P).and(w.S).hierarchy(w.Child)
		] as (typeof SHAPES)[number]
	])(
		"gives the first entity of the walk, and the only one or an error with the count: %s",
		(_, shape) => {
			const counts = { none: 0, one: 0, more: 0 };
			for (let seed = 1; seed <= 60; seed++) {
				const share = (seed % 10) / 10;
				const q = shape(
					world({
						rows: seed % 6,
						kinds: 1 + (seed % 3),
						strangers: [60, 0, 1, 2][seed % 4],
						slots: seed % 5 === 0 ? 500 : 0,
						share,
						seed
					})
				);
				const all = walk(q);
				expect(q.firstEntity(), `seed ${seed}`).toBe(all[0]);
				if (all.length === 1) expect(q.singleEntity()).toBe(all[0]);
				else
					expect(() => q.singleEntity()).toThrow(
						expect.objectContaining({
							category: ECS_ERROR.QUERY_NOT_SINGLETON,
							context: { count: all.length }
						})
					);
				counts[all.length === 0 ? "none" : all.length === 1 ? "one" : "more"]++;
			}
			expect(Math.min(counts.none, counts.one, counts.more)).toBeGreaterThan(3);
		}
	);

	// contract: QUERY-20
	it.each(
		SHAPES.slice(0, -1).flatMap(([name, shape]) =>
			[0, 1000].map(
				(strangers) => [`${name}, with ${strangers} strangers`, shape, strangers] as const
			)
		)
	)("looks at no entity after the match that answers: %s", (_, shape, strangers) => {
		const w = world({ strangers });
		let looks = 0;
		const q = shape(w).where({
			name: "counts",
			matches: () => {
				looks++;
				return true;
			}
		});
		q.nonEmptyArchs();
		const { has } = SparseComponentStore.prototype;
		vi.spyOn(SparseComponentStore.prototype, "has").mockImplementation(function (
			this: SparseComponentStore,
			index: number
		) {
			looks++;
			return has.call(this, index);
		});
		looks = 0;
		expect(q.firstEntity()).toBeDefined();
		expect(looks).toBeLessThan(FEW);
		looks = 0;
		walk(q);
		const whole = looks;
		expect(whole).toBeGreaterThan(5 * FEW);
		looks = 0;
		expect(() => q.singleEntity()).toThrow();
		expect(looks).toBeLessThan(whole + FEW);
	});
});
