import { describe, expect, it, vi } from "vitest";
import { ECS, SCHEDULE, type EntityID, type SystemContext } from "../../../index";
import { solid } from "../index";

vi.mock("solid-js", () => import("solid-js/dist/solid.js" as string));

function makeWorld() {
	const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [solid()] });
	const Tag = ecs.registerTag({ name: "Tag" });
	const Health = ecs.registerComponent({ hp: "i32" }, { name: "Health" });
	let body: ((ctx: SystemContext) => void) | null = null;
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				const now = body;
				body = null;
				now?.(ctx);
			}
		})
	);
	ecs.startup();
	const run = (fn: (ctx: SystemContext) => void) => {
		body = fn;
		ecs.update(0);
	};
	return { ecs, Tag, Health, run };
}

const sorted = (ids: readonly EntityID[]) => [...ids].sort((a, b) => a - b);

describe("SAFE-70 a view of a tag", () => {
	for (const granularity of ["entity", "archetype"] as const) {
		// contract: SOLID-5
		it(`component, ${granularity}: lists the entities and projects each one with its id`, () => {
			const { ecs, Tag, Health, run } = makeWorld();
			const before = ecs.spawnBundle(Tag());
			const later = ecs.spawnBundle(Health({ hp: 1 }));
			const projected: EntityID[] = [];
			const view = ecs.solid.component(
				Tag,
				(row) => {
					projected.push(row.eid);
					return row.eid * 2;
				},
				{ granularity }
			);
			expect(view.keys()).toEqual([before]);
			expect(projected).toEqual([before]);

			run((ctx) => ctx.commands.add(later, Tag()));
			expect(sorted(view.keys())).toEqual(sorted([before, later]));
			expect(projected).toContain(later);
			expect(view.cell(later)()).toBe(later * 2);

			run((ctx) => ctx.commands.disable(before));
			expect(view.keys()).toEqual([later]);
			run((ctx) => ctx.commands.enable(before));
			expect(sorted(view.keys())).toEqual(sorted([before, later]));
			run((ctx) => ctx.commands.remove(later, Tag));
			expect(view.keys()).toEqual([before]);
			expect(view.cell(later)()).toBeUndefined();
		});

		for (const kind of ["Tag", "Health"] as const) {
			it(`fields with no field, ${granularity}, on ${kind}`, () => {
				const w = makeWorld();
				const def = w[kind] as typeof w.Tag;
				const before = w.ecs.spawnBundle(def());
				const view = w.ecs.solid.fields(def, [], { granularity });
				expect(view.keys()).toEqual([before]);
				let later!: EntityID;
				w.run((ctx) => {
					later = ctx.commands.spawn(def());
				});
				expect(sorted(view.keys())).toEqual(sorted([before, later]));
				expect(view.cell(later)()).toEqual({});
			});
		}
	}

	for (const kind of ["Tag", "Health"] as const) {
		// contract: SOLID-5
		it(`singleton with no field, on ${kind}`, () => {
			const w = makeWorld();
			const def = w[kind] as typeof w.Tag;
			const before = w.ecs.spawnBundle(def());
			const later = w.ecs.spawn();
			const one = w.ecs.solid.singleton(def, before, []);
			const two = w.ecs.solid.singleton(def, later, []);
			w.run((ctx) => ctx.commands.add(later, def()));
			w.run((ctx) => ctx.commands.remove(before, def));
			w.run(() => {});
			expect(one.value).toEqual({});
			expect(two.value).toEqual({});
		});
	}

	it("control: a component with a field", () => {
		const { ecs, Health, run } = makeWorld();
		const e = ecs.spawnBundle(Health({ hp: 1 }));
		const view = ecs.solid.component(Health, (row) => [row.eid, row.field("hp")] as const);
		run((ctx) => ctx.setField(e, Health, "hp", 2));
		expect(view.keys()).toEqual([e]);
		expect(view.cell(e)()).toEqual([e, 2]);
	});
});
