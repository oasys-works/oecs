/** SAFE-32 and SAFE-33 in the Solid views: an overwrite and an enable reach them. */
import { describe, expect, it } from "vitest";
import { ECS, installHostCommands } from "../../../core/ecs";
import { solid } from "../index";

for (const granularity of ["entity", "archetype"] as const) {
	describe(`the ${granularity} view`, () => {
		function setup() {
			const world = ECS.create({ plugins: [solid()] });
			const P = world.registerComponent({ x: "f64" });
			const Q = world.registerComponent({ v: "f64" });
			const queue = installHostCommands(world);
			const e = world.spawnBundle(P({ x: 1 }));
			world.startup();
			world.update(0);
			const cell = world.solid.component(P, (row) => row.field("x"), { granularity }).cell(e);
			const target = world.solid.singleton(P, e, ["x"]);
			world.update(0);
			const shown = () => {
				world.update(0);
				return [cell(), target.value.x];
			};
			return { world, P, Q, e, queue, shown };
		}

		it("control: shows a setField", () => {
			const { world, P, e, shown } = setup();
			world.setField(e, P, "x", 9);
			expect(shown()).toEqual([9, 9]);
		});

		it("shows a value that an add replaced", () => {
			const { world, P, Q, e, queue, shown } = setup();
			world.addComponent(e, P({ x: 2 }));
			expect(shown()).toEqual([2, 2]);
			world.addComponents(e, P({ x: 3 }), Q({ v: 1 }));
			expect(shown()).toEqual([3, 3]);
			queue.add(e, P, { x: 4 });
			expect(shown()).toEqual([4, 4]);
		});

		it("shows an edit made while the host had the entity disabled", () => {
			const { world, P, e, shown } = setup();
			world.disable(e);
			shown();
			world.setField(e, P, "x", 9);
			shown();
			world.enable(e);
			expect(shown()).toEqual([9, 9]);
		});
	});
}
