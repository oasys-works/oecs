/** Every reader of changes works the same below and above a change tick of 2^32. */
import { describe, expect, it } from "vitest";
import { boom, PHASE, smallWorld, thrownBy } from "../fixtures/small_world";

const TOP = 2 ** 32;

/** What each reader gets in each update after one write before it. */
function readers(start: number) {
	const { ecs, P, S, on, all } = smallWorld();
	ecs.trackRows(P);
	ecs.trackRows(S);
	const e = ecs.spawnBundle(P({ x: 0 }), S({ s: 0 }));
	const other = ecs.spawnBundle(P({ x: 0 }), S({ s: 0 }));
	const got: Record<string, number> = {};
	const hit = (name: string, by = 1) => void (got[name] = (got[name] ?? 0) + by);
	ecs.observe(P, { ...all, granularity: "entity", onSet: () => hit("entity onSet") });
	ecs.observe(P, { ...all, onSet: () => hit("archetype onSet") });
	ecs.observe(S, { ...all, granularity: "entity", onSet: () => hit("sparse onSet") });
	const rows = ecs.query(P);
	const changed = rows.changed(P);
	on(PHASE.UPDATE, (ctx) => {
		changed.forEachArchetype(() => hit("changed()"));
		if (ctx.sparseChanged(S, e)) hit("sparseChanged");
		if (ctx.sparseChanged(S, other)) hit("sparseChanged of another");
		rows.forEachColumns((cols, count) => {
			const ticks = cols.ticksRead(P);
			for (let i = 0; i < count; i++) if (ticks[i] > cols.since) hit("ticksRead");
		});
	});
	on(PHASE.PRE_UPDATE, (ctx) => {
		if (mode === "mark") {
			ctx.markChanged(e, P);
			ctx.markChanged(e, S as never);
		}
		if (mode !== "chunk") return;
		rows.forEachColumns((cols) => void (cols.ticksMut(P)[0] = cols.tick));
	});
	let mode = "field";
	ecs.startup();
	ecs["_store"].changeTick = start;
	for (let i = 0; i < 3; i++) ecs.update(0);
	const run = (kind: string) => {
		mode = kind;
		const out: Record<string, number>[] = [];
		for (let i = 0; i < 40; i++) {
			for (const key of Object.keys(got)) delete got[key];
			if (kind === "field") {
				ecs.setField(e, P, "x", i);
				ecs.setField(e, S, "s", i);
			} else if (kind === "cursor") {
				ecs.cursor(P).at(e).x = i;
				ecs.cursor(S).at(e).s = i;
			}
			ecs.update(0);
			out.push({ ...got });
		}
		mode = "none";
		return out;
	};
	return { ecs, P, S, e, run, tick: () => ecs["_store"].changeTick };
}

const FIELD = {
	"entity onSet": 1,
	"archetype onSet": 1,
	"sparse onSet": 1,
	"changed()": 1,
	sparseChanged: 1,
	ticksRead: 1
};

describe("a change", () => {
	// contract: CHANGE-20
	it.each([
		["control: an ordinary tick", 1000],
		["a tick that passes 2^32", TOP - 100],
		["a tick above 2^32", TOP + 1000]
	])("reaches each reader once at %s", (_name, start) => {
		for (const kind of ["field", "cursor", "mark"]) {
			const { run, tick } = readers(start);
			for (const got of run(kind)) expect(got).toEqual(FIELD);
			if (start > TOP - 200) expect(tick()).toBeGreaterThan(TOP);
			expect(run("none").every((got) => Object.keys(got).length === 0)).toBe(true);
		}
	});

	// contract: CHANGE-20
	it.each([1000, TOP - 100, TOP + 1000])("in a chunk loop reaches them from tick %s", (start) => {
		const { sparseChanged, "sparse onSet": _s, ...dense } = FIELD;
		void sparseChanged;
		for (const got of readers(start).run("chunk")) expect(got).toEqual(dense);
	});

	// contract: CHANGE-20
	it.each([1000, TOP + 1000])("reaches them after the rows grew at tick %s", (start) => {
		const { ecs, P, S, run } = readers(start);
		run("field");
		const room = ecs.columnStore.archetypes.size;
		for (let i = 0; i < 5000; i++) ecs.spawnBundle(P({ x: 0 }), S({ s: 0 }));
		expect(ecs.columnStore.archetypes.size).toBe(room);
		ecs.update(0);
		for (const got of run("field")) expect(got).toEqual(FIELD);
		expect(run("none").every((got) => Object.keys(got).length === 0)).toBe(true);
	});

	it("from a frame that transact put back doesn't count above 2^32", () => {
		const { ecs, S, e, run } = readers(TOP + 1000);
		run("field");
		run("none");
		const bad = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				ctx.setField(e, S, "s", -1);
				boom();
			}
		});
		ecs.addSystems(PHASE.UPDATE, bad);
		expect(thrownBy(() => ecs.transact(0))).toBe("boom");
		ecs.removeSystem(bad);
		expect(run("none").every((got) => Object.keys(got).length === 0)).toBe(true);
	});
});
