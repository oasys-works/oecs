/** SAFE-103 and SAFE-105: one frame waits at most, and `step()` is one fixed step. */

import { describe, expect, it, vi } from "vitest";
import { ECS, FrameStepper, SCHEDULE } from "../../../../index";
import type { FrameStepperOptions } from "../../../../index";

type Callback = (timestampMs: number) => void;

function build(options: FrameStepperOptions & { cancel?: boolean } = {}, fixedTimestep = 1 / 60) {
	const ecs = new ECS({ memory: { maxBytes: 4 << 20 }, fixedTimestep });
	const dts: number[] = [];
	const counts = { updates: 0, fixed: 0 };
	const during: { act: (() => void) | null } = { act: null };
	const system = (
		phase: typeof SCHEDULE.UPDATE | typeof SCHEDULE.FIXED_UPDATE,
		fn: (dt: number) => void
	) =>
		ecs.addSystems(phase, ecs.registerSystem({ reads: [], writes: [], fn: (_ctx, dt) => fn(dt) }));
	system(SCHEDULE.UPDATE, (dt) => {
		counts.updates++;
		dts.push(dt);
		const { act } = during;
		during.act = null;
		act?.();
	});
	system(SCHEDULE.FIXED_UPDATE, () => void counts.fixed++);
	ecs.startup();
	let due: { handle: object; run: Callback }[] = [];
	const cancelled: unknown[] = [];
	const { cancel, ...rest } = options;
	const stepper = new FrameStepper(ecs, {
		requestFrame: (run) => {
			const handle = {};
			due.push({ handle, run });
			return handle;
		},
		...(cancel
			? {
					cancelFrame: (handle) => {
						cancelled.push(handle);
						due = due.filter((frame) => frame.handle !== handle);
					}
				}
			: {}),
		...rest
	});
	/** One frame of the host. Gives the updates that it ran. */
	const frame = (ms: number) => {
		const now = due;
		due = [];
		const before = counts.updates;
		for (const { run } of now) run(ms);
		return counts.updates - before;
	};
	const steps = (act: () => void) => {
		const before = counts.fixed;
		act();
		return counts.fixed - before;
	};
	return { ecs, stepper, counts, dts, during, frame, steps, cancelled, waiting: () => due.length };
}

describe.each([true, false])("SAFE-103, with a cancelFrame: %s", (cancel) => {
	it("control: a loop runs one update for each frame", () => {
		const w = build({ cancel });
		w.stepper.play();
		expect([0, 16, 32].map(w.frame)).toEqual([1, 1, 1]);
	});

	// contract: PHASE-11
	it("runs one update for each frame after pause() and play()", () => {
		const w = build({ cancel });
		w.stepper.play();
		w.frame(0);
		for (let i = 0; i < 3; i++) {
			w.stepper.pause();
			w.stepper.play();
		}
		expect([16, 32, 48].map(w.frame)).toEqual([1, 1, 1]);
	});

	// contract: PHASE-11
	it.each([
		["pause and play", (s: FrameStepper) => (s.pause(), s.play()), 1],
		["toggle twice", (s: FrameStepper) => (s.toggle(), s.toggle()), 1],
		["dispose and play", (s: FrameStepper) => (s.dispose(), s.play()), 1],
		["pause", (s: FrameStepper) => s.pause(), 0],
		["toggle", (s: FrameStepper) => s.toggle(), 0],
		["dispose", (s: FrameStepper) => s.dispose(), 0]
	] as const)("%s inside a system", (_name, act, after) => {
		const w = build({ cancel });
		w.stepper.play();
		w.frame(0);
		w.during.act = () => act(w.stepper);
		expect(w.frame(16)).toBe(1);
		expect(w.waiting()).toBe(after);
		expect([32, 48].map(w.frame)).toEqual([after, after]);
		expect(w.stepper.isRunning).toBe(after === 1);
	});

	it("a system that pauses, plays and throws stops the loop", () => {
		const w = build({ cancel });
		w.stepper.play();
		w.during.act = () => {
			w.stepper.pause();
			w.stepper.play();
			throw new Error("boom");
		};
		expect(() => w.frame(0)).toThrow("boom");
		expect(w.stepper.isRunning).toBe(false);
		expect(w.frame(16)).toBe(0);
		w.stepper.play();
		expect([32, 48].map(w.frame)).toEqual([1, 1]);
	});

	// contract: PHASE-11
	it("a frame that fires late, after its loop was replaced, runs nothing", () => {
		const callbacks: Callback[] = [];
		const w = build({
			requestFrame: (run) => callbacks.push(run),
			...(cancel ? { cancelFrame: () => {} } : {})
		});
		w.stepper.play();
		w.stepper.pause();
		w.stepper.play();
		callbacks[1](0);
		callbacks[0](1);
		expect(w.counts.updates).toBe(1);
		w.stepper.pause();
		for (const run of callbacks) run(2);
		expect(w.counts.updates).toBe(1);
	});

	// contract: PHASE-11
	it("play() and pause() inside requestFrame leave one frame at most", () => {
		let nested: (() => void) | null = null;
		const due: Callback[] = [];
		const w = build({
			requestFrame: (run) => {
				const act = nested;
				nested = null;
				act?.();
				due.push(run);
			},
			...(cancel ? { cancelFrame: () => {} } : {})
		});
		nested = () => {
			w.stepper.pause();
			w.stepper.play();
		};
		w.stepper.play();
		for (const run of due.splice(0)) run(0);
		expect(w.counts.updates).toBe(1);
	});

	it("a play() that throws leaves the loop stopped, also one that its requestFrame started", () => {
		let nested: (() => void) | null = null;
		const due: Callback[] = [];
		const w = build({
			requestFrame: (run) => {
				due.push(run);
				const act = nested;
				nested = null;
				act?.();
			},
			...(cancel ? { cancelFrame: () => {} } : {})
		});
		nested = () => {
			w.stepper.pause();
			w.stepper.play();
			throw new Error("boom");
		};
		expect(() => w.stepper.play()).toThrow("boom");
		expect(w.stepper.isRunning).toBe(false);
		for (const run of due.splice(0)) run(0);
		expect(w.counts.updates).toBe(0);
		w.stepper.play();
		for (const run of due.splice(0)) run(16);
		expect(w.counts.updates).toBe(1);
	});
});

describe("SAFE-103, the two options", () => {
	// contract: PHASE-14
	it("cancels a frame that waits with its own handle, and not one that has run", () => {
		const w = build({ cancel: true });
		w.stepper.play();
		w.frame(0);
		w.during.act = () => w.stepper.pause();
		w.frame(16);
		expect(w.cancelled).toEqual([]);
		w.stepper.play();
		w.stepper.pause();
		expect(w.cancelled.length).toBe(1);
		expect(w.waiting()).toBe(0);
		w.stepper.pause();
		expect(w.cancelled.length).toBe(1);
	});

	// contract: PHASE-14
	it("cancels the frame of a loop that ended inside requestFrame", () => {
		let nested: (() => void) | null = null;
		let due: object[] = [];
		const w = build({
			requestFrame: () => {
				const act = nested;
				nested = null;
				act?.();
				const handle = {};
				due.push(handle);
				return handle;
			},
			cancelFrame: (handle) => void (due = due.filter((other) => other !== handle))
		});
		nested = () => {
			w.stepper.pause();
			w.stepper.play();
		};
		w.stepper.play();
		expect(due.length).toBe(1);
		w.stepper.pause();
		expect(due.length).toBe(0);
	});

	// contract: PHASE-14
	it("gives your handle only to your cancelFrame", () => {
		const host = globalThis as Record<string, unknown>;
		const cancelGlobal = vi.fn();
		const requestGlobal = vi.fn(() => 5);
		const saved = [host.requestAnimationFrame, host.cancelAnimationFrame];
		host.requestAnimationFrame = requestGlobal;
		host.cancelAnimationFrame = cancelGlobal;
		try {
			const own = build();
			own.stepper.play();
			own.stepper.pause();
			expect(cancelGlobal).not.toHaveBeenCalled();
			const browser = new FrameStepper(own.ecs);
			browser.play();
			browser.pause();
			expect(requestGlobal).toHaveBeenCalledTimes(1);
			expect(cancelGlobal.mock.calls).toEqual([[5]]);
		} finally {
			[host.requestAnimationFrame, host.cancelAnimationFrame] = saved;
		}
	});

	it("takes a Node timer, a number and nothing as the handle", async () => {
		const ecs = new ECS({ memory: { maxBytes: 4 << 20 } });
		const update = vi.spyOn(ecs, "update");
		const timer = new FrameStepper(ecs, {
			requestFrame: (run) => setTimeout(() => run(performance.now()), 0),
			cancelFrame: clearTimeout
		});
		timer.play();
		await vi.waitFor(() => expect(update.mock.calls.length).toBeGreaterThan(1));
		timer.pause();
		const after = update.mock.calls.length;
		await new Promise((done) => setTimeout(done, 10));
		expect(update.mock.calls.length).toBe(after);

		const request: (run: Callback) => number = () => 1;
		const cancel: (handle: number) => void = () => {};
		const typed: FrameStepperOptions = { requestFrame: request, cancelFrame: cancel };
		const back: ((run: Callback) => number) | undefined = typed.requestFrame;
		const kept = new Map<number, Callback>();
		new FrameStepper(ecs, {
			requestFrame: (run) => (kept.set(0, run), 0),
			cancelFrame: (handle) => void kept.delete(handle)
		});
		expect(back).toBe(request);
		new FrameStepper(ecs, { requestFrame: () => {} }).play();
	});
});

describe("SAFE-105, the size of a step", () => {
	const steps = [1 / 60, 1 / 20, 1 / 50, 1 / 120, 1 / 3, 1 / 7, 0.1, 0.3, 2, 1e-3, 1 / 144];

	it("control: a fixedDt of your own wins", () => {
		const w = build({ fixedDt: 1 / 30 }, 1 / 60);
		w.stepper.step();
		w.stepper.stepFrames(2);
		expect(w.dts).toEqual([1 / 30, 1 / 30, 1 / 30]);
		expect(w.counts.fixed).toBe(6);
		w.stepper.fixedDt = 1 / 60;
		expect(w.steps(() => w.stepper.step())).toBe(1);
	});

	it.each(steps)("step() and stepFrames() run one fixed step each, at %s s", (size) => {
		const w = build({}, size);
		for (let i = 0; i < 2000; i++) expect(w.steps(() => w.stepper.step())).toBe(1);
		expect(w.steps(() => w.stepper.stepFrames(500))).toBe(500);
		expect(new Set(w.dts)).toEqual(new Set([size]));
	});

	// contract: WORLD-4
	it.each(steps)("after a play() that left a part of a step, at %s s", (size) => {
		const w = build({ maxDt: 10 }, size);
		const clock = w.ecs["_store"].frameClock;
		const parts = [1 / 3, 0.5, 0.9, 1 - 2 ** -53, 1 - 2 ** -52, 1 - 2 ** -40, 2 ** -60];
		for (const part of parts) {
			clock.accumulator = 0;
			w.stepper.play();
			w.frame(0);
			w.frame(size * part * 1000);
			w.stepper.pause();
			for (let i = 0; i < 300; i++) expect(w.steps(() => w.stepper.step())).toBe(1);
			for (const left of [size * part, size - size * 2 ** -53]) {
				if (left >= size) continue;
				clock.accumulator = left;
				for (let i = 0; i < 300; i++) expect(w.steps(() => w.stepper.step())).toBe(1);
				expect(clock.accumulator).toBeLessThan(size);
			}
		}
	});

	it("reads the fixed step at the moment of the call", () => {
		const w = build({}, 1 / 20);
		w.stepper.step();
		w.ecs.fixedTimestep = 1 / 50;
		expect(w.stepper.fixedDt).toBe(1 / 50);
		w.stepper.step();
		w.stepper.stepFrames(1);
		expect(w.dts).toEqual([1 / 20, 1 / 50, 1 / 50]);
		w.stepper.fixedDt = 0.2;
		w.ecs.fixedTimestep = 1 / 10;
		w.stepper.step();
		expect([w.stepper.fixedDt, w.dts.at(-1)]).toEqual([0.2, 0.2]);
	});

	// contract: PHASE-13
	it("the first frame after play() uses it too, and maxDt limits only that frame", () => {
		const w = build({ maxDt: 0.25 }, 1 / 3);
		w.stepper.play();
		w.frame(1000);
		w.stepper.pause();
		w.stepper.step();
		w.stepper.play();
		w.ecs.fixedTimestep = 1 / 20;
		w.frame(5000);
		expect(w.dts).toEqual([0.25, 1 / 3, 1 / 20]);
	});
});
