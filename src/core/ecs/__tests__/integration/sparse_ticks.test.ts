/**
 * Change detection for a sparse component: the row tick for each entity
 * index, the entity-level onSet that reads it, and the `sparseChanged` pull.
 */
import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { snapshots } from "../../../../plugins/snapshots";
import { SCHEDULE } from "../../phase";
import { getEntityIndex, type EntityID } from "../../entity";
import { ECS_ERROR } from "../../utils/error";
import { openAccess } from "../test_helpers";
import { observers } from "../../../../plugins/observers";

function world() {
	const ecs = ECS.create({
		deterministic: true,
		plugins: [snapshots(), observers()]
	});
	const Pos = ecs.registerComponent(["x"] as const, "i32");
	const Cool = ecs.registerComponent({ v: "i32" }, { storage: "sparse", name: "Cool" });
	const fired: number[] = [];
	ecs.observe(Cool, {
		onSet: (eid) => fired.push(getEntityIndex(eid)),
		granularity: "entity",
		access: openAccess([Cool])
	});
	const ids: EntityID[] = [];
	for (let i = 0; i < 5; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, Pos, { x: 0 });
		ecs.addComponent(e, Cool, { v: 0 });
		ids.push(e);
	}
	return { ecs, Pos, Cool, ids, fired };
}

const idx = (ids: EntityID[], ...at: number[]) =>
	at.map((i) => getEntityIndex(ids[i])).sort((a, b) => a - b);

describe("a sparse component with an entity-level onSet", () => {
	it("fires once for each entity a setSparseField wrote, in entity order, and not for an add", () => {
		const { ecs, Cool, ids, fired } = world();
		const sys = ecs.registerSystem({
			...openAccess([Cool]),
			fn: (ctx) => {
				ctx.setField(ids[3], Cool, "v", 1);
				ctx.setField(ids[1], Cool, "v", 2);
				ctx.setField(ids[1], Cool, "v", 3);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		// The five adds before startup made no record.
		expect(fired).toEqual(idx(ids, 1, 3));
		fired.length = 0;
		ecs.update(1 / 60);
		expect(fired).toEqual(idx(ids, 1, 3));
	});

	// contract: OBSERVER-2
	it("fires by rising slot, whatever the order of the writes", () => {
		const { ecs, Cool, ids, fired } = world();
		ecs.removeComponent(ids[0], Cool);
		ecs.addComponent(ids[0], Cool, { v: 0 });
		ecs.startup();
		for (const i of [2, 4, 0, 3]) ecs.setField(ids[i], Cool, "v", 1);
		ecs.update(1 / 60);
		expect(fired).toEqual([0, 2, 3, 4].map((i) => getEntityIndex(ids[i])));
	});

	// contract: CHANGE-1
	it("records a mutable sparse cursor on each at, and a read-only one never", () => {
		const { ecs, Cool, ids, fired } = world();
		const sys = ecs.registerSystem({
			...openAccess([Cool]),
			fn: (ctx) => {
				const w = ctx.cursor(Cool);
				w.at(ids[2]).v = 7;
				w.at(ids[4]);
				const r = ctx.cursorRead(Cool);
				void r.at(ids[0]).v;
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		expect(fired).toEqual(idx(ids, 2, 4));
	});

	it("records a host write between frames and fires once", () => {
		const { ecs, Cool, ids, fired } = world();
		const sys = ecs.registerSystem({ ...openAccess([Cool]), fn: () => {} });
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		ecs.setField(ids[0], Cool, "v", 9);
		ecs.cursor(Cool).at(ids[4]).v = 8;
		ecs.update(1 / 60);
		expect(fired).toEqual(idx(ids, 0, 4));
		fired.length = 0;
		ecs.update(1 / 60);
		expect(fired).toEqual([]);
	});

	it("skips a disabled entity, and does not fire for one that left the component", () => {
		const { ecs, Cool, ids, fired } = world();
		const sys = ecs.registerSystem({
			...openAccess([Cool]),
			fn: (ctx) => {
				ctx.setField(ids[1], Cool, "v", 1);
				ctx.setField(ids[2], Cool, "v", 1);
				ctx.removeSparse(ids[2], Cool);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.disable(ids[1]);
		ecs.update(1 / 60);
		expect(fired).toEqual([]);
	});

	// contract: CHANGE-8
	it("fires one time for a member written, removed and added again", () => {
		const { ecs, Cool, ids, fired } = world();
		const sys = ecs.registerSystem({ ...openAccess([Cool]), fn: () => {} });
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.setField(ids[2], Cool, "v", 5);
		ecs.removeComponent(ids[2], Cool);
		ecs.addComponent(ids[2], Cool, { v: 6 });
		ecs.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(ids[2])]);
		ecs.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(ids[2])]);
	});

	// contract: CHANGE-13
	it("drops the pending records when the last observer is disposed", () => {
		const ecs = ECS.create({
			deterministic: true,
			plugins: [snapshots(), observers()]
		});
		const Cool = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
		const first: number[] = [];
		const h = ecs.observe(Cool, {
			onSet: (eid) => first.push(getEntityIndex(eid)),
			granularity: "entity",
			access: openAccess([Cool])
		});
		const e = ecs.spawn();
		ecs.addComponent(e, Cool, { v: 0 });
		const sys = ecs.registerSystem({ ...openAccess([Cool]), fn: () => {} });
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.setField(e, Cool, "v", 1);
		h.dispose();
		const late: number[] = [];
		ecs.observe(Cool, {
			onSet: (eid) => late.push(getEntityIndex(eid)),
			granularity: "entity",
			access: openAccess([Cool])
		});
		ecs.update(1 / 60);
		expect(first).toEqual([]);
		expect(late).toEqual([]);
	});

	// contract: OBSERVER-10
	it.each(["onAdd", "onRemove", "onDisable", "onEnable"])(
		"refuses %s beside an onSet by entity",
		(name) => {
			const ecs = ECS.create({ plugins: [observers()] });
			const Cool = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
			const config = { onSet: () => {}, granularity: "entity", [name]: () => {} };
			expect(() => ecs.observe(Cool, config as never)).toThrow(
				expect.objectContaining({ category: ECS_ERROR.OBSERVER_INVALID_CONFIG })
			);
		}
	);

	// contract: OBSERVER-10
	it("rejects every other callback shape on a sparse component", () => {
		const ecs = ECS.create({
			deterministic: true,
			plugins: [snapshots(), observers()]
		});
		const Cool = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
		const bad = () =>
			ecs.observe(Cool as never, {
				onAdd: () => {},
				access: openAccess([Cool])
			});
		expect(bad).toThrow(expect.objectContaining({ category: ECS_ERROR.OBSERVER_INVALID_CONFIG }));
		const arch = () =>
			ecs.observe(Cool as never, {
				onSet: () => {},
				granularity: "archetype",
				access: openAccess([Cool])
			});
		expect(arch).toThrow(expect.objectContaining({ category: ECS_ERROR.OBSERVER_INVALID_CONFIG }));
	});
});

describe("sparseChanged, the row grain of a sparse component as a pull", () => {
	it("is true for the run after a write, and false after that", () => {
		const ecs = ECS.create({
			deterministic: true,
			plugins: [snapshots(), observers()]
		});
		const Cool = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
		ecs.trackRows(Cool);
		ecs.trackRows(Cool);
		const a = ecs.spawn();
		const b = ecs.spawn();
		ecs.addComponent(a, Cool, { v: 0 });
		ecs.addComponent(b, Cool, { v: 0 });
		let frame = 0;
		const writer = ecs.registerSystem({
			...openAccess([Cool]),
			fn: (ctx) => {
				if (frame === 1) ctx.setField(a, Cool, "v", 1);
			}
		});
		const seen: boolean[][] = [];
		const reader = ecs.registerSystem({
			...openAccess([Cool]),
			fn: (ctx) => {
				seen.push([ctx.sparseChanged(Cool, a), ctx.sparseChanged(Cool, b)]);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, writer, { system: reader, ordering: { after: [writer] } });
		ecs.startup();
		for (frame = 0; frame < 3; frame++) ecs.update(1 / 60);
		expect(seen).toEqual([
			[false, false],
			[true, false],
			[false, false]
		]);
	});

	it("throws without row ticks, and reads false for a non-member", () => {
		const ecs = ECS.create({
			deterministic: true,
			plugins: [snapshots(), observers()]
		});
		const Cool = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
		const e = ecs.spawn();
		const outside = ecs.spawn();
		ecs.addComponent(e, Cool, { v: 0 });
		let threw: unknown = null;
		let nonMember: boolean | null = null;
		const sys = ecs.registerSystem({
			...openAccess([Cool]),
			fn: (ctx) => {
				try {
					ctx.sparseChanged(Cool, e);
				} catch (err) {
					threw = err;
				}
				ecs.trackRows(Cool);
				ecs.setField(e, Cool, "v", 1);
				nonMember = ctx.sparseChanged(Cool, outside);
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		expect(threw).toEqual(expect.objectContaining({ category: ECS_ERROR.ROW_TICKS_NOT_TRACKED }));
		expect(nonMember).toBe(false);
	});

	// contract: CHANGE-4
	it("reports nothing a stamp before a sparse restore recorded", () => {
		const { ecs, Cool, ids, fired } = world();
		const sys = ecs.registerSystem({ ...openAccess([Cool]), fn: () => {} });
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		const bytes = ecs.snapshots.captureSparse();
		ecs.setField(ids[3], Cool, "v", 4);
		ecs.snapshots.restoreSparse(bytes);
		ecs.update(1 / 60);
		expect(fired).toEqual([]);
	});
});

describe("the row ticks of members that join or load", () => {
	// contract: ROW-10, CHANGE-2
	it("does not report an entity that joins again in the slot of a written one", () => {
		const { ecs, Cool, ids } = world();
		const store = ecs["_store"]["_sparseStores"][0];
		const slot = getEntityIndex(ids[2]);
		ecs.setField(ids[2], Cool, "v", 3);
		expect(store.ticks![slot]).toBeGreaterThan(0);
		ecs.removeComponent(ids[2], Cool);
		ecs.addComponent(ids[2], Cool, { v: 4 });
		expect(store.ticks![slot]).toBe(0);
	});

	// contract: CHANGE-4
	it("counts every member as changed after a sparse restore", () => {
		const { ecs, Cool, ids } = world();
		const seen: boolean[][] = [];
		const reader = ecs.registerSystem({
			...openAccess([Cool]),
			fn: (ctx) => {
				seen.push(ids.map((e) => ctx.sparseChanged(Cool, e)));
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, reader);
		ecs.startup();
		ecs.update(1 / 60);
		const bytes = ecs.snapshots.captureSparse();
		ecs.update(1 / 60);
		ecs.snapshots.restoreSparse(bytes);
		ecs.update(1 / 60);
		ecs.update(1 / 60);
		expect(seen.slice(1).map((all) => all.every((v) => v))).toEqual([false, true, false]);
	});
});

describe("a sparse member that leaves and comes back", () => {
	const quiet = () => {
		const w = world();
		w.ecs.startup();
		w.ecs.update(1 / 60);
		w.fired.length = 0;
		return w;
	};

	// contract: CHANGE-19
	it("fires one time when it is written before and after", () => {
		const { ecs, Cool, ids, fired } = quiet();
		ecs.setField(ids[2], Cool, "v", 5);
		ecs.removeComponent(ids[2], Cool);
		ecs.addComponent(ids[2], Cool, { v: 6 });
		ecs.setField(ids[2], Cool, "v", 7);
		ecs.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(ids[2])]);
	});

	// contract: CHANGE-19
	it("fires one time when it leaves twice", () => {
		const { ecs, Cool, ids, fired } = quiet();
		for (let i = 0; i < 2; i++) {
			ecs.setField(ids[2], Cool, "v", 5);
			ecs.removeComponent(ids[2], Cool);
			ecs.addComponent(ids[2], Cool, { v: 6 });
		}
		ecs.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(ids[2])]);
	});

	// contract: CHANGE-16
	it("sparseChanged reads false once a written member has left", () => {
		const { ecs, Cool, ids } = world();
		const seen: boolean[][] = [];
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({
				...openAccess([Cool]),
				fn: (ctx) => void seen.push([1, 2].map((i) => ctx.sparseChanged(Cool, ids[i])))
			})
		);
		ecs.startup();
		ecs.update(1 / 60);
		for (const i of [1, 2]) ecs.setField(ids[i], Cool, "v", 5);
		ecs.removeComponent(ids[2], Cool);
		ecs.update(1 / 60);
		expect(seen[1]).toEqual([true, false]);
	});

	// contract: PHASE-7
	it("a host write right after a sparse restore is heard", () => {
		const { ecs, Cool, ids, fired } = quiet();
		const save = ecs.snapshots.captureSparse();
		ecs.snapshots.restoreSparse(save);
		ecs.setField(ids[2], Cool, "v", 5);
		ecs.update(1 / 60);
		expect(fired).toEqual([getEntityIndex(ids[2])]);
	});

	// contract: CHANGE-13
	it("a new observer does not hear of a member that left before the last one was disposed", () => {
		const ecs = ECS.create({ deterministic: true, plugins: [observers()] });
		const Cool = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
		const [a, b] = [0, 1].map(() => ecs.spawnBundle(Cool({ v: 0 })));
		const heard: EntityID[] = [];
		const observe = () =>
			ecs.observe(Cool, {
				onSet: (e) => heard.push(e),
				granularity: "entity",
				access: openAccess([Cool])
			});
		const first = observe();
		ecs.startup();
		ecs.update(1 / 60);
		ecs.setField(a, Cool, "v", 1);
		ecs.removeComponent(a, Cool);
		ecs.addComponent(a, Cool, { v: 2 });
		first.dispose();
		observe();
		ecs.setField(b, Cool, "v", 1);
		ecs.update(1 / 60);
		expect(heard).toEqual([b]);
	});
});
