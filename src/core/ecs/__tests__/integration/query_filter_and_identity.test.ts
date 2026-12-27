/**
 * Two promises of a composed query, on both builds.
 *
 * SAFE-26: a `where` term filters every walk, whatever drives it.
 * SAFE-30: a composition never turns into another one, however many queries
 * the world has built, and the same composition is one instance.
 */

import { describe, expect, it } from "vitest";
import { and, ECS, not, or, type ArchetypeTerm, type EntityID } from "../../../../index";
import { relations } from "../../../../plugins/relations";
import type { Query } from "../../query";
import { heapAfterGc } from "../memory_helpers";
import { ECS_ERROR } from "../../utils/error";

interface Row {
	id: EntityID;
	has: Set<unknown>;
	disabled: boolean;
	target: EntityID | null;
}

function build() {
	const ecs = ECS.create({ plugins: [relations()] });
	const Pos = ecs.registerComponent({ x: "f64" }, { name: "Pos" });
	const Vel = ecs.registerComponent({ v: "f64" }, { name: "Vel" });
	const Frozen = ecs.registerTag({ name: "Frozen" });
	const Extra = ecs.registerTag({ name: "Extra" });
	const Sa = ecs.registerComponent({ s: "i32" }, { name: "Sa", storage: "sparse" });
	const Sb = ecs.registerTag({ name: "Sb", storage: "sparse" });
	const Sc = ecs.registerTag({ name: "Sc", storage: "sparse" });
	const Child = ecs.relations.register({ exclusive: true });
	const Likes = ecs.relations.register({ multi: true });
	return { ecs, Pos, Vel, Frozen, Extra, Sa, Sb, Sc, Child, Likes };
}

/** Every dense shape, spawned in turn, so neighbours in a sparse store sit in
 * different archetypes. The sparse steps are coprime to the shape count. A world that has
 * used many more slots walks over the members of a sparse component, and not by slot. */
function populated(slots = 0) {
	const w = build();
	const { ecs, Pos, Vel, Frozen, Extra, Sa, Sb, Sc, Child, Likes } = w;
	const rows: Row[] = [];
	const hubs = [ecs.spawn(), ecs.spawn()];
	for (let i = 0; i < 240; i++) {
		const id = ecs.spawn();
		const row: Row = { id, has: new Set(), disabled: false, target: null };
		const give = (def: any, values?: any) => {
			ecs.addComponent(id, def, values);
			row.has.add(def);
		};
		if ((i & 1) === 0) give(Pos, { x: i });
		if ((i & 2) !== 0 || (i & 1) !== 0) give(Vel, { v: i });
		if ((i & 4) !== 0) give(Frozen);
		if ((i & 8) !== 0) give(Extra);
		if (i % 3 !== 0) give(Sa, { s: i });
		if (i % 5 !== 0) give(Sb);
		if (i % 7 !== 0) give(Sc);
		if (i % 11 > 3) {
			row.target = i % 11 > 7 && rows.length > 20 ? rows[rows.length - 13].id : hubs[i & 1];
			ecs.relations.add(id, Child, row.target);
			row.has.add(Child);
		}
		if (i % 13 > 5) {
			ecs.relations.add(id, Likes, hubs[0]);
			row.has.add(Likes);
		}
		if (i % 17 === 0) {
			ecs.disable(id);
			row.disabled = true;
		}
		rows.push(row);
	}
	for (const e of Array.from({ length: slots }, () => ecs.spawn())) ecs.despawn(e);
	return { ...w, rows, hubs };
}

const walk = (q: Query<any>) => {
	const out: EntityID[] = [];
	q.forEachEntity((e) => out.push(e));
	return out;
};
const walkIds = (q: Query<any>) => {
	const out: EntityID[] = [];
	q.forEachIds((ids, count) => {
		for (let i = 0; i < count; i++) out.push(ids[i]);
	});
	return out;
};
const related = (q: Query<any>, target: EntityID) => {
	const out: EntityID[] = [];
	q.forEachRelatedTo(target, (e) => out.push(e));
	return out;
};
const sorted = (ids: EntityID[]) => ids.slice().sort((a, b) => a - b);
const codeOf = (fn: () => unknown) => {
	try {
		fn();
	} catch (error) {
		return (error as { category?: string }).category;
	}
	return "no error";
};

type W = ReturnType<typeof populated>;
type Test = (has: Set<unknown>) => boolean;
const every =
	(...defs: unknown[]): Test =>
	(has) =>
		defs.every((d) => has.has(d));
const none =
	(...defs: unknown[]): Test =>
	(has) =>
		!defs.some((d) => has.has(d));

const drivers: [string, (w: W, q: Query<any>) => Query<any>, (w: W) => Test[]][] = [
	["dense only", (_, q) => q, () => []],
	["one sparse", (w, q) => q.and(w.Sa), (w) => [every(w.Sa)]],
	["two sparse", (w, q) => q.and(w.Sa, w.Sb), (w) => [every(w.Sa, w.Sb)]],
	["three sparse", (w, q) => q.and(w.Sc, w.Sa, w.Sb), (w) => [every(w.Sa, w.Sb, w.Sc)]],
	["sparse, not sparse", (w, q) => q.and(w.Sa).not(w.Sb), (w) => [every(w.Sa), none(w.Sb)]],
	["not sparse", (w, q) => q.not(w.Sb), (w) => [none(w.Sb)]],
	["andRelation", (w, q) => q.andRelation(w.Child), (w) => [every(w.Child)]],
	["two relations", (w, q) => q.andRelation(w.Child, w.Likes), (w) => [every(w.Child, w.Likes)]],
	["notRelation", (w, q) => q.notRelation(w.Child), (w) => [none(w.Child)]],
	[
		"relation and sparse",
		(w, q) => q.andRelation(w.Child).and(w.Sa).not(w.Sc),
		(w) => [every(w.Child, w.Sa), none(w.Sc)]
	]
];

const bases: [string, (w: W, q: Query<any>) => Query<any>, (w: W) => Test[]][] = [
	["alone", (_, q) => q, () => []],
	["and", (w, q) => q.and(w.Pos), (w) => [every(w.Pos)]],
	["not", (w, q) => q.not(w.Extra), (w) => [none(w.Extra)]],
	["or", (w, q) => q.or(w.Pos, w.Extra), (w) => [(h) => h.has(w.Pos) || h.has(w.Extra)]],
	["optional", (w, q) => q.optional(w.Vel), () => []],
	[
		"and, or, not, optional",
		(w, q) => q.and(w.Vel).or(w.Pos, w.Frozen).not(w.Extra).optional(w.Pos),
		(w) => [every(w.Vel), (h) => h.has(w.Pos) || h.has(w.Frozen), none(w.Extra)]
	]
];

const wheres: [string, (w: W, q: Query<any>) => Query<any>, (w: W) => Test][] = [
	["no where (control)", (_, q) => q, () => () => true],
	["or", (w, q) => q.where(or(w.Vel, w.Frozen)), (w) => (h) => h.has(w.Vel) || h.has(w.Frozen)],
	["not", (w, q) => q.where(not(w.Frozen)), (w) => none(w.Frozen)],
	[
		"nested",
		(w, q) => q.where(or(and(w.Pos, not(w.Frozen)), w.Extra)),
		(w) => (h) => (h.has(w.Pos) && !h.has(w.Frozen)) || h.has(w.Extra)
	],
	[
		"two terms",
		(w, q) => q.where(not(w.Frozen)).where(or(w.Vel)),
		(w) => (h) => h.has(w.Vel) && !h.has(w.Frozen)
	],
	["or of nothing", (_, q) => q.where(or()), () => () => false],
	["and of nothing", (_, q) => q.where(and()), () => () => true]
];

describe("SAFE-26 where() filters every walk", () => {
	it("a sparse component beside or()", () => {
		const { ecs, Pos, Vel, Frozen, Sa } = build();
		const make = (...defs: any[]) => {
			const e = ecs.spawn();
			for (const def of defs) ecs.addComponent(e, def);
			return e;
		};
		const moving = make(Pos, Vel, Sa);
		const frozen = make(Pos, Frozen, Sa);
		make(Pos, Sa);
		const term = or(Vel, Frozen);
		expect(walk(ecs.query(Pos).where(term))).toEqual([moving, frozen]);
		expect(walk(ecs.query(Pos, Sa).where(term))).toEqual([moving, frozen]);
		expect(walkIds(ecs.query(Pos, Sa).where(term))).toEqual([moving, frozen]);
		expect(ecs.query(Pos, Sa).where(or(Frozen)).firstEntity()).toBe(frozen);
		expect(ecs.query(Pos, Sa).where(or(Frozen)).singleEntity()).toBe(frozen);
	});

	// contract: QUERY-6, QUERY-16
	it.each(
		drivers.flatMap(([name, ...rest]) => [
			[name, 0, ...rest] as const,
			[`${name}, with many slots`, 10_000, ...rest] as const
		])
	)("driver: %s", (_, slots, drive, drivesOn) => {
		const w = populated(slots);
		const wrong: string[] = [];
		for (const [baseName, base, baseTests] of bases)
			for (const [whereName, where, whereTest] of wheres)
				for (const disabled of [false, true])
					for (const whereFirst of [false, true]) {
						const start = disabled ? w.ecs.query().includeDisabled() : w.ecs.query();
						const plain = drive(w, base(w, start));
						const q = whereFirst ? drive(w, base(w, where(w, start))) : where(w, plain);
						const tests = [...drivesOn(w), ...baseTests(w), whereTest(w)];
						const want = w.rows
							.filter((r) => (disabled || !r.disabled) && tests.every((t) => t(r.has)))
							.map((r) => r.id);
						const keep = new Set(want);
						const at = `${baseName}, where ${whereName}, ${disabled ? "all rows" : "enabled"}, ${whereFirst ? "where first" : "where last"}`;
						const check = (name: string, got: unknown, expected: unknown) => {
							if (JSON.stringify(got) !== JSON.stringify(expected)) wrong.push(`${name}: ${at}`);
						};
						const known = new Set(w.rows.map((r) => r.id));
						// A where() can leave few enough rows to change the side of the walk, as SPARSE-6 says.
						const sides = [plain, where(w, base(w, start))].map((side) =>
							JSON.stringify(walk(side).filter((e) => keep.has(e)))
						);
						const got = walk(q).filter((e) => known.has(e));
						check(
							"forEachEntity, in the order of a side",
							sides.includes(JSON.stringify(got)),
							true
						);
						check("forEachEntity, against the model", sorted(got), sorted(want));
						check(
							"forEachIds",
							walkIds(q).filter((e) => known.has(e)),
							got
						);
						check("firstEntity", q.firstEntity(), walk(q)[0]);
						const n = walk(q).length;
						check(
							"singleEntity",
							codeOf(() => q.singleEntity()),
							n === 1 ? "no error" : ECS_ERROR.QUERY_NOT_SINGLETON
						);
						for (const depth of [undefined, 0, 1]) {
							const tree = walk(plain.hierarchy(w.Child, depth)).filter((e) => keep.has(e));
							const filtered = q.hierarchy(w.Child, depth);
							check(
								`hierarchy ${depth}`,
								walk(filtered).filter((e) => known.has(e)),
								tree
							);
							check(`hierarchy ids ${depth}`, walkIds(filtered), walk(filtered));
						}
						const targeted = w.rows.filter(
							(r) => keep.has(r.id) && (r.target === w.hubs[0] || r.has.has(w.Likes))
						);
						check("forEachRelatedTo", related(q, w.hubs[0]), sorted(targeted.map((r) => r.id)));
					}
		expect(wrong).toEqual([]);
	});

	it("changed() after where reports the kept archetypes only", () => {
		const { ecs, Pos, Vel } = build();
		const both = ecs.spawnBundle(Pos({ x: 1 }), Vel({ v: 1 }));
		const alone = ecs.spawnBundle(Pos({ x: 2 }));
		const seen = (q: { forEachColumns(cb: (c: any, n: number) => void): void }) => {
			let rows = 0;
			q.forEachColumns((_, n) => void (rows += n));
			return rows;
		};
		ecs.setField(both, Pos, "x", 3);
		ecs.setField(alone, Pos, "x", 4);
		expect(seen(ecs.query(Pos).changed(Pos))).toBe(2);
		expect(seen(ecs.query(Pos).where(or(Vel)).changed(Pos))).toBe(1);
		expect(seen(ecs.query(Pos).where(or(Vel)).changed(Pos).not(Vel))).toBe(0);
	});

	it("an archetype that appears after the first walk is judged too", () => {
		const { ecs, Pos, Vel, Frozen, Extra, Sa } = build();
		const q = ecs.query(Pos, Sa).where(or(Vel, Frozen));
		const first = ecs.spawnBundle(Pos({ x: 1 }), Vel({ v: 1 }), Sa({ s: 1 }));
		expect(walk(q)).toEqual([first]);
		ecs.spawnBundle(Pos({ x: 1 }), Extra, Sa({ s: 1 }));
		const later = ecs.spawnBundle(Pos({ x: 1 }), Frozen, Extra, Sa({ s: 1 }));
		expect(walk(q)).toEqual([first, later]);
		expect(walkIds(q)).toEqual([first, later]);
		ecs.addComponent(first, Extra).removeComponent(first, Vel);
		expect(walk(q)).toEqual([later]);
	});

	// contract: QUERY-8
	it("asks a term about an archetype, and not about each entity or each walk", () => {
		const { ecs, Pos, Vel, Sa } = build();
		let calls = 0;
		const term: ArchetypeTerm = {
			name: "counted",
			matches: (mask) => {
				calls++;
				return mask.has(Vel.id);
			}
		};
		for (let i = 0; i < 50; i++) {
			ecs.spawnBundle(Pos({ x: i }), Sa({ s: i }));
			ecs.spawnBundle(Pos({ x: i }), Vel({ v: i }), Sa({ s: i }));
		}
		const q = ecs.query(Pos, Sa).where(term);
		expect(walk(q)).toHaveLength(50);
		const afterFirst = calls;
		expect(afterFirst).toBeLessThan(10);
		for (let i = 0; i < 5; i++) expect(walk(q).length + walkIds(q).length).toBe(100);
		expect(calls).toBe(afterFirst);
	});
});

describe("SAFE-30 a composition stays itself", () => {
	const verbs = (w: ReturnType<typeof build>): Record<string, (q: Query<any>) => unknown> => ({
		and: (q) => q.and(w.Extra),
		not: (q) => q.not(w.Extra),
		or: (q) => q.or(w.Extra),
		optional: (q) => q.optional(w.Extra),
		changed: (q) => q.changed(w.Pos),
		andSparse: (q) => q.and(w.Sa),
		notSparse: (q) => q.not(w.Sa),
		andRelation: (q) => q.andRelation(w.Child),
		notRelation: (q) => q.notRelation(w.Child),
		hierarchy: (q) => q.hierarchy(w.Child),
		"hierarchy to a depth": (q) => q.hierarchy(w.Child, 2),
		includeDisabled: (q) => q.includeDisabled()
	});

	it("bounded hierarchies built each frame visit their own entities", () => {
		const { ecs, Pos, Vel, Extra, Child } = build();
		const pos = ecs.spawnBundle(Pos({ x: 1 }));
		const vel = ecs.spawnBundle(Vel({ v: 1 }));
		let wrong = "";
		for (let frame = 0; frame < 16_000 && wrong === ""; frame++) {
			const a = walk(ecs.query(Pos).hierarchy(Child, 2).not(Extra));
			const b = walk(ecs.query(Vel).hierarchy(Child, 2).not(Extra));
			ecs.query(Pos).hierarchy(Child, 1);
			if (a.join() !== String(pos) || b.join() !== String(vel))
				wrong = `frame ${frame}: Pos gave [${a}], Vel gave [${b}]`;
		}
		expect(wrong).toBe("");
	});

	it("no verb gives another query after more queries than a packed key holds", () => {
		const w = build();
		const { ecs, Pos, Vel } = w;
		const all = Object.entries(verbs(w));
		const early = ecs.query(Pos);
		const earlyResults = all.map(([, verb]) => verb(early));
		const STEPS = 0x10000 + 64;
		const wrong = new Set<string>();
		const base = ecs.query(Pos, Vel);
		for (let i = 0; i < STEPS; i++) {
			const q = base.where(and(Vel));
			if (i < STEPS - 128) continue;
			for (let v = 0; v < all.length; v++) {
				let result: unknown;
				try {
					result = all[v][1](q);
				} catch (error) {
					wrong.add(`${all[v][0]} threw ${(error as { category?: string }).category}`);
					continue;
				}
				if (result === earlyResults[v]) wrong.add(`${all[v][0]} gave the early query`);
			}
		}
		expect([...wrong]).toEqual([]);
	});

	// contract: QUERY-3
	it("the same composition is one instance, through every verb", () => {
		const w = build();
		const term = or(w.Vel, w.Frozen);
		const start = () => w.ecs.query(w.Pos);
		const held = Object.entries(verbs(w)).map(
			([name, verb]) => [name, verb, verb(start())] as const
		);
		const split: string[] = [];
		for (const [name, verb, first] of held) {
			if (verb(start()) !== first) split.push(name);
			if (verb(start().where(term)) !== verb(start().where(term)))
				split.push(`${name} after where`);
		}
		expect(split).toEqual([]);
		expect(start().where(term) === start().where(term)).toBe(true);
	});

	// contract: QUERY-3
	it("a verb, a component or a depth never shares an entry with another", () => {
		const w = build();
		const q = w.ecs.query(w.Pos);
		const results = Object.values(verbs(w)).map((verb) => verb(q));
		const more = [
			...[0, 1, 3].map((depth) => q.hierarchy(w.Child, depth)),
			...[w.Vel, w.Frozen, w.Sb, w.Sc].flatMap((def) => [q.and(def), q.not(def)]),
			q.andRelation(w.Likes),
			q.notRelation(w.Likes),
			q.where(or(w.Vel)),
			q.where(or(w.Vel))
		];
		expect(new Set([q, ...results, ...more]).size).toBe(1 + results.length + more.length);
	});

	// contract: QUERY-4
	it("a frame that builds the same queries takes no new query ids", () => {
		const w = build();
		const term = or(w.Vel, w.Frozen);
		const frame = () => {
			for (const verb of Object.values(verbs(w))) {
				verb(w.ecs.query(w.Pos));
				verb(w.ecs.query(w.Pos).where(term));
			}
			return w.ecs.query(w.Pos).hierarchy(w.Child, 2).not(w.Extra).id;
		};
		const id = frame();
		for (let i = 0; i < 5; i++) expect(frame()).toBe(id);
		const before = w.ecs.query(w.Vel).where(or(w.Vel)).id;
		frame();
		expect(w.ecs.query(w.Vel).where(or(w.Vel)).id).toBe(before + 1);
	});

	// contract: QUERY-2
	it("a verb leaves the query that it was called on as it was", () => {
		const { ecs, Pos, Vel, Frozen, Extra, Sb } = build();
		const q = ecs.query(Pos).not(Extra).or(Vel);
		q.and(Frozen);
		q.not(Frozen);
		q.or(Frozen);
		const extras = ecs.query(Extra);
		ecs.query(Vel);
		const vel = ecs.spawnBundle(Pos({ x: 1 }), Vel({ v: 1 }), Sb);
		const both = ecs.spawnBundle(Pos({ x: 1 }), Vel({ v: 1 }), Frozen, Sb);
		ecs.spawnBundle(Pos({ x: 1 }), Frozen, Sb);
		ecs.spawnBundle(Pos({ x: 1 }), Vel({ v: 1 }), Extra, Sb);
		ecs.spawnBundle(Vel({ v: 1 }), Extra, Sb);
		expect(sorted(walk(q))).toEqual([vel, both]);
		expect(extras.entityCount).toBe(2);
		expect(sorted(walk(q.and(Sb)))).toEqual([vel, both]);
	});

	// contract: QUERY-3, QUERY-2
	it("one call and many calls give one instance, in any order", () => {
		const { ecs, Pos, Vel, Frozen, Extra, Child, Likes } = build();
		const one = (...queries: unknown[]) => expect(new Set(queries).size).toBe(1);
		one(ecs.query(Pos, Vel), ecs.query(Pos).and(Vel), ecs.query(Vel).and(Pos));
		const plain = ecs.query(Pos);
		for (const q of [plain, plain.where(or(Pos))]) {
			one(q.and(Vel, Frozen), q.and(Vel, Frozen), q.and(Vel).and(Frozen));
			one(q.not(Vel, Extra), q.not(Vel, Extra), q.not(Vel).not(Extra));
			one(q.or(Vel, Extra), q.or(Vel, Extra), q.or(Vel).or(Extra));
			one(q.notRelation(Child, Likes), q.notRelation(Child).notRelation(Likes));
		}
	});

	// contract: QUERY-5
	it("two verbs give the same terms in both orders", () => {
		const w = build();
		const kept = or(w.Vel);
		const all: Record<string, (q: Query<any>) => Query<any>> = {
			...(verbs(w) as Record<string, (q: Query<any>) => Query<any>>),
			where: (q) => q.where(kept)
		};
		delete all.changed;
		delete all["hierarchy to a depth"];
		const wrong: string[] = [];
		const terms = (q: Query<any>) =>
			JSON.stringify(q.terms, (_, v) => (Array.isArray(v) ? [...v].sort() : v));
		for (const [a, first] of Object.entries(all))
			for (const [b, second] of Object.entries(all)) {
				if (a === b) continue;
				const q = second(first(w.ecs.query(w.Pos)));
				if (terms(q) !== terms(first(second(w.ecs.query(w.Pos))))) wrong.push(`${a}, ${b}`);
			}
		expect(wrong).toEqual([]);
	});

	// contract: QUERY-4
	it("a where() term that nobody holds takes its query with it", async () => {
		const { ecs, Pos, Vel } = build();
		const base = ecs.query(Pos);
		const made: WeakRef<object>[] = [];
		for (let i = 0; i < 50; i++) made.push(new WeakRef(base.where(or(Vel))));
		await heapAfterGc();
		expect(made.filter((ref) => ref.deref() !== undefined).length).toBeLessThan(5);
	});
});

describe("a query of the world after the world looked up another one", () => {
	// contract: QUERY-2
	it("keeps its own terms", () => {
		const ecs = new ECS();
		const [A, B, C] = ["A", "B", "C"].map((name) => ecs.registerTag({ name }));
		const q = ecs.query(A);
		ecs.query(B);
		const both = ecs.spawnBundle(A, C);
		ecs.spawnBundle(B, C);
		const found: number[] = [];
		q.and(C).forEachEntity((e) => void found.push(e));
		expect(found).toEqual([both]);
	});
});
