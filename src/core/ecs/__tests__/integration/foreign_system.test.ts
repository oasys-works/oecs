/** SAFE-131 and SAFE-134: a world runs only the systems that it holds, each one time. */

import { describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, ECSError, SCHEDULE, type SystemDescriptor } from "../../../../index";

function build() {
	const ecs = ECS.create();
	const ran: string[] = [];
	const system = (name: string) =>
		ecs.registerSystem({ name, reads: [], writes: [], fn: () => void ran.push(name) });
	const frame = () => {
		ran.length = 0;
		ecs.update(1);
		return ran.slice();
	};
	return { ecs, system, frame };
}

const category = (call: () => unknown): unknown => {
	try {
		call();
	} catch (error) {
		return (error as ECSError).category;
	}
	return null;
};

const foreign: Record<string, (w: ReturnType<typeof build>) => SystemDescriptor> = {
	"that was removed": (w) => {
		const gone = w.system("gone");
		w.ecs.addSystems(SCHEDULE.UPDATE, gone).removeSystem(gone);
		return gone;
	},
	"that was removed before it was scheduled": (w) => {
		const gone = w.system("gone");
		w.ecs.removeSystem(gone);
		return gone;
	},
	"of another world": () => build().system("other")
};

describe("SAFE-131 addSystems refuses a system", () => {
	// contract: SYSTEM-13
	it.each(Object.keys(foreign))("%s", (name) => {
		const w = build();
		const system = foreign[name](w);
		const [first, last] = [w.system("first"), w.system("last")];
		for (const entry of [system, { system }]) {
			const call = () => w.ecs.addSystems(SCHEDULE.UPDATE, first, entry, last);
			expect(category(call)).toBe(ECS_ERROR.SYSTEM_NOT_REGISTERED);
		}
		w.ecs.startup();
		expect(w.frame()).toEqual([]);
		w.ecs.addSystems(SCHEDULE.UPDATE, first, last);
		expect(w.frame()).toEqual(["first", "last"]);
	});

	it("control: a new system with the same function takes its place", () => {
		const w = build();
		const one = w.system("move");
		w.ecs.addSystems(SCHEDULE.UPDATE, one);
		w.ecs.startup();
		w.ecs.removeSystem(one);
		w.ecs.addSystems(SCHEDULE.UPDATE, w.system("move"));
		expect(w.frame()).toEqual(["move"]);
	});
});

describe("SAFE-134 addSystems refuses a call and adds none of its systems", () => {
	// contract: SYSTEM-13
	it.each(["one that is scheduled", "one that the call names two times"])("%s", (name) => {
		const w = build();
		const [first, twice, last] = [w.system("first"), w.system("twice"), w.system("last")];
		const scheduled = name === "one that is scheduled";
		if (scheduled) w.ecs.addSystems(SCHEDULE.UPDATE, twice);
		const wrong = scheduled
			? [first, { system: twice }, last]
			: [first, twice, { system: twice }, last];
		const call = () => w.ecs.addSystems(SCHEDULE.UPDATE, ...wrong);
		expect(category(call)).toBe(ECS_ERROR.DUPLICATE_SYSTEM);
		w.ecs.startup();
		expect(w.frame()).toEqual(scheduled ? ["twice"] : []);
		w.ecs.addSystems(SCHEDULE.UPDATE, first, last);
		expect(w.frame()).toEqual(scheduled ? ["twice", "first", "last"] : ["first", "last"]);
	});
});
