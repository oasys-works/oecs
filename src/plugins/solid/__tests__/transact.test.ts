import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { SCHEDULE } from "../../../core/ecs/phase";
import type { SystemContext } from "../../../core/ecs";
import { snapshots } from "../../snapshots";
import { solid } from "../index";

function makeWorld(granularity: "entity" | "archetype") {
	let failSettle = false;
	const world = ECS.create({
		deterministic: true,
		plugins: [
			snapshots(),
			solid(),
			{
				name: "late",
				install(host) {
					host.onSettle(() => {
						if (failSettle) throw new Error("late");
					});
					return {};
				}
			}
		]
	});
	const P = world.registerComponent({ x: "i32" });
	let body: ((ctx: SystemContext) => void) | null = null;
	world.addSystems(
		SCHEDULE.UPDATE,
		world.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => body?.(ctx) })
	);
	const ids = [1, 2, 3].map((x) => {
		const e = world.spawn();
		world.addComponent(e, P, { x });
		return e;
	});
	const view = world.solid.component(P, (row) => row.field("x"), { granularity });
	const one = world.solid.singleton(P, ids[0], ["x"]);
	world.startup();
	world.transact(0);
	const read = () => ({
		keys: [...view.keys()].sort(),
		cells: ids.map((e) => view.cell(e)()),
		one: one.value.x
	});
	return {
		world,
		P,
		ids,
		read,
		frame: (fail: boolean, fn: (ctx: SystemContext) => void) => {
			failSettle = fail;
			body = fn;
			world.transact(0);
		}
	};
}

describe("solid views across a rolled-back frame", () => {
	for (const granularity of ["entity", "archetype"] as const) {
		// contract: SOLID-8
		it(`${granularity} granularity: a view that already published goes back with the world`, () => {
			const w = makeWorld(granularity);
			const before = w.read();
			expect(before).toEqual({ keys: w.ids, cells: [1, 2, 3], one: 1 });
			const change = (ctx: SystemContext) => {
				ctx.setField(w.ids[0], w.P, "x", 10);
				ctx.commands.despawn(w.ids[1]);
				ctx.commands.spawn(w.P({ x: 4 }));
			};
			expect(() => w.frame(true, change)).toThrow("late");
			expect(w.read()).toEqual(before);
			w.frame(false, change);
			expect(w.read().cells).toEqual([10, undefined, 3]);
			expect(w.read().one).toBe(10);
			expect(w.read().keys).toHaveLength(3);
		});

		// contract: SOLID-8
		it(`${granularity} granularity: a restore reaches every view`, () => {
			const w = makeWorld(granularity);
			const before = w.read();
			const save = w.world.snapshots.capture();
			w.frame(false, (ctx) => {
				ctx.setField(w.ids[0], w.P, "x", 10);
				ctx.commands.despawn(w.ids[1]);
				ctx.commands.spawn(w.P({ x: 4 }));
			});
			expect(w.read()).not.toEqual(before);
			w.world.snapshots.restore(save);
			expect(w.read()).toEqual(before);
			w.frame(false, () => {});
			expect(w.read()).toEqual(before);
		});

		it(`${granularity} granularity: a host write after the rollback is published`, () => {
			const w = makeWorld(granularity);
			expect(() => w.frame(true, () => {})).toThrow("late");
			w.world.setField(w.ids[2], w.P, "x", 30);
			w.frame(false, () => {});
			expect(w.read().cells).toEqual([1, 2, 30]);
		});
	}
});
