/**
 * A projection or an `eq` of the caller that throws. The error comes out of the
 * call that ran it, and it takes nothing from the other rows and views.
 */

import { describe, expect, it, vi } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import type { EntityID } from "../../../core/ecs/entity";
import { snapshots } from "../../snapshots";
import { solid } from "..";

// The build for a server compares no values, so it never calls an `eq`.
vi.mock("solid-js", () => import("solid-js/dist/dev.js" as string));

const GRAINS = ["entity", "archetype"] as const;

function world() {
	const ecs = ECS.create({ deterministic: true, plugins: [solid(), snapshots()] });
	const Hp = ecs.registerComponent({ hp: "i32" }, { name: "Hp" });
	const ids = [1, 2, 3].map((hp) => ecs.spawnBundle(Hp({ hp })));
	ecs.startup();
	ecs.update(0);
	/** The entities whose projection throws, and the calls of it. */
	const bad = new Set<EntityID>();
	const calls: EntityID[] = [];
	const view = (granularity: (typeof GRAINS)[number], site: "project" | "eq" = "project") => {
		let last: EntityID;
		const check = (at: string) => {
			if (at === site && bad.has(last)) throw new Error(`no value for ${ids.indexOf(last)}`);
		};
		const v = ecs.solid.component(
			Hp,
			(row) => {
				last = row.eid;
				calls.push(last);
				check("project");
				return row.field("hp");
			},
			{ granularity, eq: (a, b) => (check("eq"), a === b) }
		);
		const cells = ids.map((id) => v.cell(id));
		return { v, show: () => cells.map((cell) => cell()) };
	};
	const hit = (values: readonly number[]) =>
		ids.forEach((id, i) => ecs.setField(id, Hp, "hp", values[i]));
	return { ecs, Hp, ids, bad, calls, view, hit };
}

describe.each(GRAINS)("a view by %s", (grain) => {
	// contract: SOLID-13
	it.each(["project", "eq"] as const)("shows the other rows when one %s throws", (site) => {
		const { ecs, ids, bad, view, hit } = world();
		const first = view(grain, site);
		const second = view(grain, site);
		bad.add(ids[0]);
		hit([10, 20, 30]);
		expect(() => ecs.update(0)).toThrow("no value for 0");
		expect(first.show()).toEqual([1, 20, 30]);
		expect(second.show()).toEqual([1, 20, 30]);
		bad.clear();
		ecs.update(0);
		expect(first.show()).toEqual([10, 20, 30]);
		expect(second.show()).toEqual([10, 20, 30]);
	});

	// contract: SOLID-13
	it("runs the projection of a failed row once in each update", () => {
		const { ecs, ids, bad, calls, view, hit } = world();
		view(grain);
		bad.add(ids[1]);
		hit([10, 20, 30]);
		expect(() => ecs.update(0)).toThrow("no value for 1");
		calls.length = 0;
		expect(() => ecs.update(0)).toThrow("no value for 1");
		expect(calls).toEqual([ids[1]]);
		bad.clear();
		ecs.update(0);
		calls.length = 0;
		ecs.update(0);
		expect(calls).toEqual([]);
	});

	// contract: SOLID-13
	it("forgets a failed row whose entity is gone", () => {
		const { ecs, ids, bad, view, hit } = world();
		const { v, show } = view(grain);
		bad.add(ids[0]);
		hit([10, 20, 30]);
		expect(() => ecs.update(0)).toThrow("no value for 0");
		ecs.despawn(ids[0]);
		ecs.update(0);
		expect(show()).toEqual([undefined, 20, 30]);
		expect(v.keys()).toEqual([ids[1], ids[2]]);
	});

	// contract: SOLID-13
	it("does not exist when its first projection throws", () => {
		const { ecs, ids, bad, calls, view, hit } = world();
		bad.add(ids[1]);
		expect(() => view(grain)).toThrow("no value for 1");
		calls.length = 0;
		hit([10, 20, 30]);
		ecs.update(0);
		expect(calls).toEqual([]);
	});

	// contract: SOLID-13
	it("shows the other rows of a restored world", () => {
		const { ecs, ids, bad, view, hit } = world();
		const save = ecs.snapshots.capture();
		const first = view(grain);
		const second = view(grain);
		hit([10, 20, 30]);
		ecs.update(0);
		bad.add(ids[0]);
		expect(() => ecs.snapshots.restore(save)).toThrow("no value for 0");
		expect(first.show()).toEqual([10, 2, 3]);
		expect(second.show()).toEqual([10, 2, 3]);
		bad.clear();
		ecs.update(0);
		expect(first.show()).toEqual([1, 2, 3]);
		expect(second.show()).toEqual([1, 2, 3]);
	});
});
