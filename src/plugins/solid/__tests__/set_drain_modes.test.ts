/**
 * The entity view and the singleton share one drain with the observers, and an
 * observer can change the world before they publish.
 */
import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE } from "../../../core/ecs";
import { observers } from "../../observers";
import { solid } from "../index";

for (const scan of [false, true]) {
	describe(`a view that publishes after an observer, drained from the ${scan ? "scan" : "list"}`, () => {
		function setup() {
			const world = ECS.create({ plugins: [observers(), solid()] });
			const P = world.registerComponent({ x: "f64" });
			const Decoy = world.registerTag();
			world.spawnBundle(P({ x: 0 }), Decoy);
			const first = world.spawnBundle(P({ x: 1 }));
			const other = world.spawnBundle(P({ x: 1 }));
			const decoys = world.query(P, Decoy);
			world.addSystems(
				SCHEDULE.UPDATE,
				world.registerSystem({
					reads: [],
					writes: [P],
					fn: () => {
						if (scan) decoys.forEachColumns((cols) => void cols.ticksMut(P));
					}
				})
			);
			let take: "despawn" | "disable" | "remove" | undefined;
			world.observe(P, {
				granularity: "entity",
				access: { reads: [P], removes: [P], despawns: true },
				onSet: (id, ctx) => {
					if (id !== first || take === undefined) return;
					if (take === "remove") ctx.commands.remove(other, P);
					else ctx.commands[take](other);
					ctx.flush();
				}
			});
			world.startup();
			world.update(0);
			const projected: unknown[] = [];
			const cell = world.solid
				.component(P, (row) => {
					projected.push(row.eid);
					return row.field("x");
				})
				.cell(other);
			const target = world.solid.singleton(P, other, ["x"]);
			world.update(0);
			return {
				world,
				P,
				first,
				other,
				cell,
				target,
				projected,
				set: (v: typeof take) => (take = v)
			};
		}

		for (const take of ["despawn", "disable", "remove"] as const) {
			// contract: CHANGE-9, SOLID-9
			it(`drops an entity that the observer took away with ${take}`, () => {
				const { world, P, first, other, cell, target, projected, set } = setup();
				expect([cell(), target.value.x]).toEqual([1, 1]);
				world.setField(first, P, "x", 5);
				world.setField(other, P, "x", 5);
				set(take);
				projected.length = 0;
				world.update(0);
				expect(cell()).toBeUndefined();
				expect(target.value.x).toBe(0);
				expect(projected).toEqual([first]);
			});
		}

		it("shows a write before a remove and an add", () => {
			const { world, P, other, cell, target } = setup();
			world.setField(other, P, "x", 5);
			world.removeComponent(other, P).addComponent(other, P({ x: 9 }));
			world.update(0);
			expect([cell(), target.value.x]).toEqual([9, 9]);
			world.update(0);
			expect([cell(), target.value.x]).toEqual([9, 9]);
		});
	});
}
