/**
 * Fields with the name of a member that every object has. A field that the
 * caller leaves out is 0, and never the inherited member.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { ComponentDef } from "../../component";
import type { EntityID } from "../../entity";

const NAMES = ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"];
type Values = Record<string, number>;
type Def = ComponentDef<Record<string, "f64">>;

const given = (name: string, value: number): Values =>
	Object.defineProperty({ y: 4 }, name, { value, enumerable: true }) as unknown as Values;

/** An instance, whose class has the member `constructor`. */
class Position {
	public y = 4;
}

const WRITES: Record<string, (ecs: ECS, def: Def, values: Values) => EntityID> = {
	addComponent: (ecs, def, values) => {
		const e = ecs.spawn();
		ecs.addComponent(e, def, values as never);
		return e;
	},
	"a second add to the same entity": (ecs, def, values) => {
		const e = ecs.spawn();
		ecs.addComponent(e, def, given("toString", 9) as never);
		ecs.addComponent(e, def, values as never);
		return e;
	},
	addComponents: (ecs, def, values) => {
		const Tag = ecs.registerTag();
		const e = ecs.spawn();
		ecs.addComponents(e, Tag, def(values as never));
		return e;
	},
	spawnBundle: (ecs, def, values) => ecs.spawnBundle(def(values as never)),
	template: (ecs, def, values) => ecs.spawn(ecs.template(def(values as never))),
	"an override of a template": (ecs, def, values) =>
		ecs.spawn(ecs.template(def(given("toString", 0) as never)), values as never),
	"a command": (ecs, def, values) => {
		const e = ecs.spawn();
		ecs.addSystems(
			SCHEDULE.STARTUP,
			ecs.registerSystem({
				reads: [],
				writes: [def],
				fn: (ctx) => void ctx.commands.add(e, def(values as never))
			})
		);
		ecs.startup();
		return e;
	}
};

describe.each(["dense", "sparse"] as const)("a %s component", (kind) => {
	describe.each(NAMES)("with the field %s", (name) => {
		const world = () => {
			const ecs = new ECS();
			const schema = [name, "y"] as const;
			const def = (kind === "sparse"
				? ecs.registerComponent(schema, { storage: "sparse" })
				: ecs.registerComponent(schema)) as unknown as Def;
			// The archetypes exist, so the next add takes the short way.
			ecs.spawnBundle(def({ y: 1 } as never));
			ecs.addComponent(ecs.spawn(), def, { y: 1 } as never);
			return { ecs, def };
		};
		const read = (ecs: ECS, def: Def, e: EntityID) => [
			ecs.getField(e, def, name),
			ecs.getField(e, def, "y")
		];

		// contract: COMP-1
		it.each(Object.keys(WRITES))("is 0 when %s leaves it out", (how) => {
			for (const values of [{ y: 4 }, new Position() as unknown as Values]) {
				const { ecs, def } = world();
				expect(read(ecs, def, WRITES[how](ecs, def, values))).toEqual([0, 4]);
			}
		});

		// contract: COMP-8
		it.each(Object.keys(WRITES))("keeps the value that %s gives", (how) => {
			const { ecs, def } = world();
			expect(read(ecs, def, WRITES[how](ecs, def, given(name, 3)))).toEqual([3, 4]);
		});

		// contract: COMP-1
		it("comes along when a ref gives the values", () => {
			const { ecs, def } = world();
			const from = WRITES.addComponent(ecs, def, given(name, 3));
			const to = ecs.spawn();
			ecs.addComponent(to, def, ecs.cursorRead(def).at(from) as never);
			expect(read(ecs, def, to)).toEqual([3, 4]);
		});
	});
});
