/** A set can't be ordered against its own member, and the error says which two. */
import { describe, expect, it } from "vitest";
import { ECS_ERROR, ECSError, systemSet } from "../../../../index";
import { PHASE, smallWorld } from "../fixtures/small_world";

function errorOf(run: () => void): ECSError {
	try {
		run();
	} catch (error) {
		return error as ECSError;
	}
	throw new Error("no error");
}

describe("an order of a set", () => {
	// contract: SYSTEM-2
	it.each(["before", "after"] as const)("%s its own member names both", (direction) => {
		const { ecs, on } = smallWorld();
		const set = systemSet("physics");
		on(PHASE.UPDATE, () => {}, { name: "move", set });
		on(PHASE.UPDATE, () => {}, { name: "collide", set });
		const member = on(PHASE.UPDATE, () => {}, { name: "solve", set });
		ecs.configureSet(set, { [direction]: [member] });
		const error = errorOf(() => {
			ecs.startup();
			ecs.update(0);
		});
		expect(error.category).toBe(ECS_ERROR.CIRCULAR_SYSTEM_DEPENDENCY);
		expect(error.message).toContain("`physics`");
		expect(error.message).toContain("`solve`");
		expect(error.message).toContain(direction);
		expect(error.message).not.toContain("`move`");
	});

	it("control: against a system beside it works", () => {
		const { ecs, on } = smallWorld();
		const log: string[] = [];
		const set = systemSet("physics");
		const beside = on(PHASE.UPDATE, () => void log.push("beside"));
		for (const name of ["a", "b"]) on(PHASE.UPDATE, () => void log.push(name), { set });
		ecs.configureSet(set, { before: [beside] });
		ecs.startup();
		ecs.update(0);
		expect(log).toEqual(["a", "b", "beside"]);
	});

	it("control: another cycle still names its systems", () => {
		const { ecs, on, system } = smallWorld();
		const a = on(PHASE.UPDATE, () => {}, { name: "a" });
		const b = system(() => {}, { name: "b" });
		ecs.addSystems(PHASE.UPDATE, { system: b, ordering: { before: [a], after: [a] } });
		const { category, message } = errorOf(() => ecs.update(0));
		expect(category).toBe(ECS_ERROR.CIRCULAR_SYSTEM_DEPENDENCY);
		expect(message).toMatch(/a.*b|b.*a/);
	});
});
