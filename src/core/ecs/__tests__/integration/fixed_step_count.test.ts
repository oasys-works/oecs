/** The fixed loop counts its own steps, and a new timestep keeps the part that waits. */
import { describe, expect, it } from "vitest";
import { FrameStepper, runEveryNTicks, systemSet } from "../../../../index";
import type { ConditionContext } from "../../run_condition";
import { SAVE_VERSION_5, worldOfVersion5 } from "../fixtures/save_version_5";
import { boom, PHASE, smallWorld, STEP, thrownBy } from "../fixtures/small_world";

/** Which of its calls each gated system runs in. */
function counted(phase: string, n: number, offset?: number, how = "a system") {
	const w = smallWorld();
	let calls = 0;
	const ran: number[] = [];
	w.on(phase as never, () => void calls++);
	const gate = runEveryNTicks(n, offset);
	const set = systemSet("every");
	if (how === "a set") w.ecs.configureSet(set, { runIf: gate });
	w.on(phase as never, () => void ran.push(calls - 1), how === "a set" ? { set } : { runIf: gate });
	w.ecs.startup();
	return { ...w, ran };
}

describe("runEveryNTicks in the fixed loop", () => {
	// contract: PHASE-10
	it.each(["a system", "a set"])("counts fixed steps on %s", (how) => {
		// Two frames for each step, as with 60 steps a second on a 120 Hz screen.
		const slow = counted(PHASE.FIXED_UPDATE, 2, 0, how);
		for (let i = 0; i < 16; i++) slow.ecs.update(STEP / 2);
		expect(slow.ran).toEqual([0, 2, 4, 6]);
		const fast = counted(PHASE.FIXED_UPDATE, 3, 1, how);
		for (let i = 0; i < 3; i++) fast.ecs.update(3 * STEP);
		expect(fast.ran).toEqual([1, 4, 7]);
	});

	it("control: elsewhere it counts updates", () => {
		const { ecs, ran } = counted(PHASE.UPDATE, 2, 1);
		for (let i = 0; i < 6; i++) ecs.update(STEP / 2);
		expect(ran).toEqual([1, 3, 5]);
	});

	// contract: PHASE-10
	it("loopTick is the step in the fixed loop, and ecsTick elsewhere", () => {
		const { ecs, on } = smallWorld();
		const got: [string, number, number][] = [];
		const look = (name: string) => ({
			name,
			evaluate: (ctx: ConditionContext) => {
				got.push([name, ctx.loopTick, ctx.ecsTick]);
				return true;
			}
		});
		on(PHASE.FIXED_UPDATE, () => {}, { runIf: look("step") });
		on(PHASE.UPDATE, () => {}, { runIf: look("frame") });
		ecs.startup();
		ecs.update(2 * STEP);
		ecs.update(0);
		ecs.update(STEP);
		expect(got).toEqual([
			["step", 0, 0],
			["step", 1, 0],
			["frame", 0, 0],
			["frame", 1, 1],
			["step", 2, 2],
			["frame", 2, 2]
		]);
	});

	// contract: PHASE-17
	it("counts a step that threw, and transact puts the count back", () => {
		for (const [way, expected] of [
			["update", [0, 1, 2]],
			["transact", [0, 1, 1]]
		] as const) {
			const { ecs, on } = smallWorld();
			const steps: number[] = [];
			on(PHASE.FIXED_UPDATE, () => void (steps.length === 2 && boom()), {
				runIf: {
					name: "look",
					evaluate: ({ loopTick }) => {
						steps.push(loopTick);
						return true;
					}
				}
			});
			ecs.startup();
			ecs.update(STEP);
			expect(thrownBy(() => ecs[way](STEP))).toBe("boom");
			ecs[way](STEP);
			expect(steps).toEqual(expected);
		}
	});

	// contract: PHASE-10, RESTORE-8
	it("a save holds the count", () => {
		const first = counted(PHASE.FIXED_UPDATE, 3);
		first.ecs.update(2 * STEP);
		const save = first.ecs.snapshots.capture();
		expect(new DataView(save.buffer, save.byteOffset).getUint32(4, true)).toBe(7);
		const other = counted(PHASE.FIXED_UPDATE, 3);
		other.ecs.snapshots.restore(save);
		other.ecs.update(4 * STEP);
		// The save is from after two steps, so the next one is step 2.
		expect(other.ran).toEqual([1]);
	});

	// contract: SAVE-5
	it("a save of version 5 has a count of 0", () => {
		const { ecs } = worldOfVersion5();
		const steps: number[] = [];
		ecs.addSystems(PHASE.FIXED_UPDATE, {
			system: ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: () => {} }),
			runIf: { name: "look", evaluate: ({ loopTick }) => steps.push(loopTick) > 0 }
		});
		ecs.startup();
		ecs.update(3 * STEP);
		steps.length = 0;
		ecs.snapshots.restore(SAVE_VERSION_5);
		ecs.update(STEP);
		expect(steps).toEqual([0]);
	});
});

describe("a new fixedTimestep", () => {
	function stepped(part: number, from = STEP) {
		const w = smallWorld({ fixedTimestep: from });
		let steps = 0;
		w.on(PHASE.FIXED_UPDATE, () => void steps++);
		w.ecs.startup();
		w.ecs.update(part * from);
		const took = (run: () => void) => {
			steps = 0;
			run();
			return steps;
		};
		return { ...w, took };
	}

	// contract: WORLD-8
	it.each([0.03, 4])("keeps the part of a step that waits, with a step of %s", (next) => {
		const { ecs, took } = stepped(0.5);
		ecs.fixedTimestep = next;
		expect(ecs.fixedAlpha).toBeCloseTo(0.5, 12);
		expect(took(() => ecs.update(next * 0.4))).toBe(0);
		expect(took(() => ecs.update(next * 0.2))).toBe(1);
	});

	// contract: WORLD-8
	it("leaves step() one fixed step, and fixedAlpha below 1", () => {
		const { ecs, took } = stepped(0.9);
		const stepper = new FrameStepper(ecs);
		for (const next of [0.01, 1, 1 / 3, 0.1, 1e-9, 7, 1 / 60]) {
			ecs.fixedTimestep = next;
			expect(took(() => stepper.step())).toBe(1);
			expect(ecs.fixedAlpha).toBeGreaterThanOrEqual(0);
			expect(ecs.fixedAlpha).toBeLessThan(1);
		}
	});

	// contract: WORLD-8
	it("doesn't round a part up to a whole step", () => {
		const { ecs, took } = stepped(0);
		const stepper = new FrameStepper(ecs);
		const clock = ecs["_store"].frameClock;
		let from = 0.1;
		ecs.fixedTimestep = from;
		for (let i = 1; i < 3000; i++) {
			// The most that can wait: the number right below a step.
			clock.accumulator = from * (1 - Number.EPSILON / 2);
			expect(clock.accumulator).toBeLessThan(from);
			from = i / 977;
			ecs.fixedTimestep = from;
			expect(ecs.fixedAlpha).toBeLessThan(1);
			expect(took(() => ecs.update(0))).toBe(0);
			expect(took(() => stepper.step())).toBe(1);
			expect(ecs.fixedAlpha).toBeLessThan(1);
		}
	});

	// contract: WORLD-8
	it("set by a fixed step keeps the steps that wait", () => {
		const { ecs, on } = smallWorld({ fixedTimestep: 0.125 });
		let steps = 0;
		on(PHASE.FIXED_UPDATE, () => {
			if (++steps === 1) ecs.fixedTimestep = 0.5;
		});
		ecs.startup();
		ecs.update(0.5);
		expect([steps, ecs.fixedAlpha]).toEqual([4, 0]);
	});
});
