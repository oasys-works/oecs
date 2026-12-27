import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import { bundle } from "../../component";
import type { EntityID } from "../../entity";
import { openAccess } from "../test_helpers";

describe("ctx.commands (deferred structural facade)", () => {
	// contract: DEFER-1
	it("spawn, add and despawn apply at the phase flush", () => {
		const world = new ECS({ memory: { columnCapacity: 16 } });
		const Pos = world.registerComponent({ x: "f64", y: "f64" });
		const Mark = world.registerTag();
		const victim = world.spawnBundle(bundle(Pos, { x: 9, y: 9 }));

		let spawned: EntityID | null = null;
		let aliveMid: boolean | null = null;
		const sys = world.registerSystem({
			...openAccess([Pos, Mark]),
			spawns: [[Pos], [Pos, Mark]],
			fn: (ctx) => {
				spawned = ctx.commands.spawn(bundle(Pos, { x: 5, y: 6 }));
				ctx.commands.add(spawned, Mark);
				aliveMid = world.isAlive(victim); // despawn is deferred → still alive
				ctx.commands.despawn(victim);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(0);

		expect(spawned).not.toBeNull();
		expect(world.isAlive(spawned!)).toBe(true);
		expect(world.getField(spawned!, Pos, "x")).toBe(5);
		expect(world.getField(spawned!, Pos, "y")).toBe(6);
		expect(world.hasComponent(spawned!, Mark)).toBe(true);
		expect(aliveMid).toBe(true);
		expect(world.isAlive(victim)).toBe(false);
	});

	// contract: DEFER-1
	it("remove is deferred to the flush", () => {
		const world = new ECS({ memory: { columnCapacity: 16 } });
		const Pos = world.registerComponent({ x: "f64", y: "f64" });
		const Extra = world.registerComponent({ v: "f64" });
		const e = world.spawnBundle(bundle(Pos, { x: 1, y: 1 }), bundle(Extra, { v: 7 }));

		let hadMid: boolean | null = null;
		const sys = world.registerSystem({
			...openAccess([Pos, Extra]),
			transitions: [{ whenHas: [Pos, Extra], remove: [Extra] }],
			fn: (ctx) => {
				ctx.commands.remove(e, Extra);
				hadMid = world.hasComponent(e, Extra); // deferred → still present
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(0);

		expect(hadMid).toBe(true);
		expect(world.hasComponent(e, Extra)).toBe(false);
		expect(world.hasComponent(e, Pos)).toBe(true);
	});

	it("disable and enable are deferred to the flush", () => {
		const world = new ECS({ memory: { columnCapacity: 16 } });
		const Pos = world.registerComponent({ x: "f64", y: "f64" });
		const e = world.spawnBundle(bundle(Pos, { x: 1, y: 1 }));

		const disableSys = world.registerSystem({
			...openAccess([Pos]),
			fn: (ctx) => {
				ctx.commands.disable(e);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, disableSys);
		world.startup();
		world.update(0);

		// default query excludes disabled rows
		let visible = 0;
		world.query(Pos).forEachArchetype((arch) => {
			visible += arch.entityCount;
		});
		expect(visible).toBe(0);
		expect(world.isAlive(e)).toBe(true);
	});

	// contract: DEFER-2
	it("a spawned entity lives at once, and its components come with the flush", () => {
		const world = new ECS();
		const Pos = world.registerComponent({ x: "f64" });
		const q = world.query(Pos);
		let e: EntityID | undefined;
		const seen: unknown[] = [];
		const look = () => seen.push(world.isAlive(e!), world.hasComponent(e!, Pos), q.entityCount);
		const system = (fn: () => void) =>
			world.registerSystem({ exclusive: true, reads: [], writes: [], fn });
		world.addSystems(
			SCHEDULE.PRE_UPDATE,
			world.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => {
					e = ctx.commands.spawn(Pos({ x: 1 }));
					look();
				}
			}),
			system(look)
		);
		world.addSystems(SCHEDULE.UPDATE, system(look));
		world.startup();
		world.update(0);
		expect(seen).toEqual([true, false, 0, true, false, 0, true, true, 1]);
	});

	// contract: DEFER-6
	it("add takes values with a field named def", () => {
		const world = new ECS();
		const Armor = world.registerComponent({ def: "i32", hp: "i32" });
		const Pos = world.registerComponent({ x: "i32" });
		const a = world.spawn();
		const b = world.spawn();
		world.addSystems(
			SCHEDULE.UPDATE,
			world.registerSystem({
				...openAccess([Armor, Pos]),
				fn: (ctx) => {
					if (ctx.ecsTick > 0) return;
					ctx.commands.add(a, Armor, { def: 7, hp: 9 });
					ctx.commands.add(b, Armor, Pos({ x: 3 }));
				}
			})
		);
		world.startup();
		world.update(0);
		expect([world.getField(a, Armor, "def"), world.getField(a, Armor, "hp")]).toEqual([7, 9]);
		expect([world.getField(b, Armor, "def"), world.getField(b, Pos, "x")]).toEqual([0, 3]);
	});
});
