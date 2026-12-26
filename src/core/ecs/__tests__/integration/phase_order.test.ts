/**
 * The order of the phases of a loop. They run in the order of their
 * declaration, and a phase that another one waits for moves in front of it.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE, type Phase, type PhaseConfig, type SchedulePhase } from "../../phase";

const { PRE_UPDATE, UPDATE, POST_UPDATE } = SCHEDULE;

function world() {
	const ecs = new ECS();
	const order: string[] = [];
	const watch = (phase: SchedulePhase, name: string) =>
		ecs.addSystems(
			phase,
			ecs.registerSystem({ name, reads: [], writes: [], fn: () => void order.push(name) })
		);
	watch(PRE_UPDATE, "pre");
	watch(UPDATE, "update");
	watch(POST_UPDATE, "post");
	const add = (name: string, config: Omit<PhaseConfig, "loop"> = {}): Phase => {
		const phase = ecs.addPhase(name, { loop: "update", ...config });
		watch(phase, name);
		return phase;
	};
	const run = () => {
		ecs.startup();
		ecs.update(1);
		return order.join(" ");
	};
	return { ecs, add, run };
}

describe("a phase that names no other", () => {
	// contract: PHASE-1
	it("stays at the tail when a later phase goes before UPDATE", () => {
		const { add, run } = world();
		add("tail");
		add("early", { before: [UPDATE] });
		expect(run()).toBe("pre early update post tail");
	});

	// contract: PHASE-1
	it("stays behind every phase that was there before it", () => {
		const { add, run } = world();
		add("tail");
		add("early", { before: [PRE_UPDATE] });
		add("second");
		add("late", { after: [POST_UPDATE] });
		expect(run()).toBe("early pre update post tail second late");
	});

	// contract: PHASE-1
	it("moves in front of a phase that names it", () => {
		const { add, run } = world();
		const tail = add("tail");
		add("early", { after: [tail], before: [UPDATE] });
		expect(run()).toBe("pre tail early update post");
	});
});

describe("a new phase", () => {
	// contract: PHASE-1
	it("takes the phases that it waits for in the order of their addPhase", () => {
		const { add, run } = world();
		const [a, b] = [add("a"), add("b")];
		add("c", { after: [b, a], before: [UPDATE] });
		expect(run()).toBe("pre a b c update post");
	});

	// contract: PHASE-1
	it("leaves the order of phases that it doesn't connect", () => {
		const { add, run } = world();
		add("a", { before: [POST_UPDATE] });
		add("b", { after: [PRE_UPDATE] });
		add("c", { before: [UPDATE] });
		expect(run()).toBe("pre c update a post b");
	});
});

describe("the built-in phases", () => {
	const { PRE_STARTUP, STARTUP, POST_STARTUP } = SCHEDULE;
	// contract: PHASE-2
	it.each([
		["startup", PRE_STARTUP, STARTUP],
		["startup", STARTUP, POST_STARTUP],
		["update", PRE_UPDATE, UPDATE],
		["update", UPDATE, POST_UPDATE]
	] as const)("of the %s loop refuse a phase before %s and after %s", (loop, first, second) => {
		const ecs = new ECS();
		const add = () => ecs.addPhase("swap", { loop, before: [first], after: [second] });
		expect(add).toThrow(/cannot be ordered/);
	});
});

describe("a refused addPhase", () => {
	// contract: PHASE-18
	it.each([
		["a circle", (first: Phase) => ({ before: [first], after: [first] })],
		["an unknown phase", () => ({ after: ["MID_UPDATE" as SCHEDULE] })]
	])("for %s leaves no phase behind", (_, config) => {
		const { ecs, add, run } = world();
		const first = add("first");
		expect(() => ecs.addPhase("no", { loop: "update", ...config(first) })).toThrow();
		add("second");
		expect(run()).toBe("pre update post first second");
	});
});
