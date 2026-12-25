// Can code with no mistake at the call site reach SAFE-10 and SAFE-11?
// Each flow kills an entity in the normal way, and a new entity takes its slot.
// A red test means that the flow changed or read the wrong entity, or crashed.
// "control" tests must be green.

import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE, eventKey, installHostCommands } from "../../src/index";
import type { EntityID, StoredEntity, SystemConfig, SystemContext } from "../../src/index";
import { DEV } from "../../src/dev_flag";
import { events } from "../../src/plugins/events";
import { relations } from "../../src/plugins/relations";

function game() {
	const w = ECS.create({
		deterministic: true,
		memory: { entities: 100 },
		plugins: [relations(), events()]
	});
	const Hp = w.registerComponent({ v: "i32" }, { name: "Hp" });
	const Burn = w.registerComponent({ v: "i32" }, { name: "Burn" });
	const Player = w.registerTag({ name: "Player" });
	const on = (phase: SCHEDULE, fn: (ctx: SystemContext) => void) =>
		w.addSystems(
			phase,
			w.registerSystem({ reads: [], writes: [], exclusive: true, fn } as SystemConfig)
		);
	const spawn = (v: number) => w.spawnBundle(Hp({ v }));
	const hp = (e: EntityID) => w.getField(e, Hp, "v");
	return { w, Hp, Burn, Player, on, spawn, hp };
}

describe("control: ids that the engine hands out for now", () => {
	it("an id from forEachEntity, with despawns and spawns in the loop", () => {
		const { w, Hp, on, spawn, hp } = game();
		const ids = [1, 2, 3, 4].map(spawn);
		const q = w.query(Hp);
		on(SCHEDULE.UPDATE, (ctx) =>
			q.forEachEntity((e) => {
				if (ctx.getField(e, Hp, "v") % 2 === 0) ctx.commands.despawn(e);
				ctx.commands.spawn();
				ctx.setField(e, Hp, "v", ctx.getField(e, Hp, "v") + 10);
			})
		);
		w.startup();
		w.update(0);
		expect([ids.map((e) => w.isAlive(e)), hp(ids[0]), hp(ids[2])]).toEqual([
			[true, false, true, false],
			11,
			13
		]);
	});
	it("an id used after its despawn in the same system", () => {
		const { w, Hp, on, spawn, hp } = game();
		const [a, b] = [spawn(1), spawn(2)];
		on(SCHEDULE.UPDATE, (ctx) => {
			ctx.commands.despawn(a);
			ctx.setField(a, Hp, "v", 99);
		});
		w.startup();
		w.update(0);
		expect(hp(b)).toBe(2);
	});
});

describe("SAFE-10 flows", () => {
	it("a UI command for an entity that died before the command ran", () => {
		const { w, Hp, spawn, hp } = game();
		const ui = installHostCommands(w);
		w.startup();
		const enemy = spawn(50);
		ui.setField(enemy, Hp, "v", 0);
		w.despawn(enemy);
		const next = spawn(100);
		w.update(0);
		expect(hp(next)).toBe(100);
	});
	it("a UI despawn for an entity that died before the command ran", () => {
		const { w, spawn } = game();
		const ui = installHostCommands(w);
		w.startup();
		const enemy = spawn(50);
		ui.despawn(enemy);
		w.despawn(enemy);
		const next = spawn(100);
		w.update(0);
		expect(w.isAlive(next)).toBe(true);
	});
	it("the target of a relation with the default policy", () => {
		const { w, Hp, on, spawn, hp } = game();
		const Aims = w.relations.register();
		const [turret, enemy] = [spawn(1), spawn(50)];
		w.relations.add(turret, Aims, enemy);
		w.despawn(enemy);
		const next = spawn(100);
		on(SCHEDULE.UPDATE, (ctx) => {
			const t = ctx.targetOf(turret, Aims);
			if (t !== undefined) ctx.setField(t, Hp, "v", 0);
		});
		w.startup();
		w.update(0);
		expect(hp(next)).toBe(100);
	});
	it("an event that names an entity, read after the phase that killed it", () => {
		const { w, Hp, on, spawn, hp } = game();
		const Hit = eventKey<{ target: EntityID }>("Hit");
		w.events.register(Hit, ["target"]);
		const enemy = spawn(50);
		let next!: EntityID;
		on(SCHEDULE.PRE_UPDATE, (ctx) => {
			ctx.emit(Hit, { target: enemy });
			ctx.commands.despawn(enemy);
		});
		on(SCHEDULE.UPDATE, (ctx) => {
			next = ctx.commands.spawn();
			ctx.commands.add(next, Hp, { v: 100 });
		});
		on(SCHEDULE.POST_UPDATE, (ctx) => {
			const hits = ctx.readEvents(Hit);
			for (let i = 0; i < hits.length; i++) {
				const target = hits.target[i];
				if (ctx.isAlive(target)) ctx.setField(target, Hp, "v", 0);
			}
		});
		w.startup();
		w.update(0);
		expect(hp(next)).toBe(100);
	});
	it("an id kept in a variable from an earlier frame", () => {
		const { w, Hp, on, spawn, hp } = game();
		const enemy = spawn(50);
		const locked: StoredEntity = enemy;
		w.despawn(enemy);
		const next = spawn(100);
		on(SCHEDULE.UPDATE, (ctx) => {
			if (ctx.isAlive(locked)) ctx.setField(locked, Hp, "v", 0);
		});
		w.startup();
		w.update(0);
		expect(hp(next)).toBe(100);
	});
});

describe("SAFE-11 flows", () => {
	it("singleEntity in the frame after the player died", () => {
		const { w, Hp, Player, on, spawn, hp } = game();
		const first = spawn(100);
		const player = spawn(50);
		w.addComponent(player, Player);
		w.despawn(player);
		const q = w.query(Player);
		on(SCHEDULE.UPDATE, (ctx) => ctx.setField(q.singleEntity(), Hp, "v", 0));
		w.startup();
		expect(() => w.update(0)).toThrow(/exactly 1/);
		expect(hp(first)).toBe(100);
	});
	it("a UI command for a component that a system removed first", () => {
		const { w, Burn, spawn } = game();
		const ui = installHostCommands(w);
		w.startup();
		const e = spawn(1);
		w.addComponent(e, Burn({ v: 5 }));
		ui.setField(e, Burn, "v", 9);
		w.removeComponent(e, Burn);
		w.update(0);
		expect(w.hasComponent(e, Burn)).toBe(false);
	});
	it("a read by id of a component that another system removed", () => {
		const { w, Hp, Burn, on, spawn, hp } = game();
		const e = spawn(50);
		on(SCHEDULE.UPDATE, (ctx) => ctx.setField(e, Hp, "v", 50 - ctx.getField(e, Burn, "v")));
		w.startup();
		expect(() => w.update(0)).toThrow(/doesn't hold it/);
		expect(hp(e)).toBe(50);
	});
});

describe("a sparse component that another system removed", () => {
	function burning() {
		const g = game();
		const Fuel = g.w.registerComponent({ v: "i32" }, { name: "Fuel", storage: "sparse" });
		const e = g.spawn(50);
		g.w.addComponent(e, Fuel({ v: 5 }));
		g.w.removeComponent(e, Fuel);
		const run = (fn: (ctx: SystemContext) => void) => {
			g.on(SCHEDULE.UPDATE, fn);
			g.w.startup();
			return () => g.w.update(0);
		};
		return { ...g, Fuel, e, run };
	}
	const refusal = expect.objectContaining({ category: "COMPONENT_NOT_REGISTERED" });

	it("getField", () => {
		const { e, Fuel, run } = burning();
		expect(run((ctx) => void ctx.getField(e, Fuel, "v"))).toThrow(refusal);
	});
	it("setField", () => {
		const { e, Fuel, run } = burning();
		expect(run((ctx) => ctx.setField(e, Fuel, "v", 1))).toThrow(refusal);
	});
	it("updateField", () => {
		const { e, Fuel, run } = burning();
		expect(run((ctx) => void ctx.updateField(e, Fuel, "v", (v) => v - 1))).toThrow(refusal);
	});
	// A check here costs a sparse loop 10 to 17%, so production has none.
	it.runIf(DEV)("a read cursor", () => {
		const { w, e, Fuel } = burning();
		expect(() => w.cursorRead(Fuel).at(e).v).toThrow(refusal);
	});
	it.runIf(DEV)("a write cursor", () => {
		const { w, e, Fuel } = burning();
		expect(() => w.cursor(Fuel).at(e)).toThrow(refusal);
	});
	it("control: tryGetField, and every call while the entity holds it", () => {
		const { w, e, Fuel } = burning();
		expect(w.tryGetField(e, Fuel, "v")).toBeUndefined();
		w.addComponent(e, Fuel({ v: 5 }));
		w.cursor(Fuel).at(e).v = 6;
		w.setField(e, Fuel, "v", w.getField(e, Fuel, "v") + 1);
		expect(w.cursorRead(Fuel).at(e).v).toBe(7);
	});
});
