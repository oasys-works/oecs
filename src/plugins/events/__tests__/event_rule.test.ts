/**
 * The rule of events: a read gives a reader every event after its previous run,
 * once, in the order of emission. An event waits for one whole update.
 */
import { createEffect, createRoot } from "solid-js";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { ECS, ECS_ERROR, eventKey } from "../../../index";
import type { ECSError, EventReader, SystemContext, SystemDescriptor } from "../../../index";
import type { ConditionContext } from "../../../core/ecs/run_condition";
import { systemSet } from "../../../core/ecs";
import { solid } from "../../solid";
import { events } from "../index";
import { PHASE, ruleWorld, SHORT, STEP, type RuleWorld } from "./rule_world";

// The `node` condition picks the server build, which runs no effect.
vi.mock("solid-js", () => import("solid-js/dist/solid.js" as string));

const boom = () => {
	throw new Error("boom");
};

describe("the position of a system and an observer", () => {
	// contract: EVENT-1
	it("each reader gets each event once, before, between and after two emitters", () => {
		const w = ruleWorld();
		const a = w.reader();
		w.emitter(PHASE.UPDATE, (now) => now);
		const b = w.reader();
		w.emitter(PHASE.UPDATE, (now) => now + 10);
		const c = w.reader();
		w.ecs.startup();
		w.update(SHORT, 3);
		expect(a.runs).toEqual([[], [1, 11], [2, 12]]);
		expect(b.runs).toEqual([[1], [11, 2], [12, 3]]);
		expect(c.runs).toEqual([
			[1, 11],
			[2, 12],
			[3, 13]
		]);
	});

	it("is the end of the run, so an own event after the last read doesn't come back", () => {
		const w = ruleWorld();
		const runs: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => {
			runs.push([...ctx.readEvents(w.K).n]);
			if (w.now === 1) ctx.emit(w.K, { n: 1 });
		});
		const other = w.reader();
		w.ecs.startup();
		w.update(SHORT, 3);
		expect(runs).toEqual([[], [], []]);
		expect(other.runs).toEqual([[1], [], []]);
	});

	it("moves in a channel that the run didn't read", () => {
		const w = ruleWorld();
		w.system(PHASE.PRE_UPDATE, (ctx) => {
			if (w.now === 1) ctx.emit(w.L, { n: 1 });
		});
		const unread: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => {
			if (w.now === 1) ctx.readEvents(w.K);
			else unread.push([...ctx.readEvents(w.L).n]);
		});
		const first: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => void first.push([...ctx.readEvents(w.L).n]), "gated", {
			name: "gate",
			evaluate: () => w.now === 2
		});
		w.ecs.startup();
		w.update(SHORT, 2);
		expect([unread, first]).toEqual([[[]], [[1]]]);
	});

	it("an observer: each call of a round gets the same, the next round only new ones", () => {
		const w = ruleWorld();
		const calls: number[][] = [];
		w.observe({ onAdd: (_e, ctx) => void calls.push([...ctx.readEvents(w.K).n]) });
		w.system(PHASE.UPDATE, (ctx) => {
			ctx.emit(w.K, { n: w.now });
			for (let i = w.now; i < 3; i++) ctx.commands.spawn(w.P({ x: 1 }));
		});
		w.ecs.startup();
		w.update(SHORT, 2);
		expect(calls).toEqual([[1], [1], [2]]);
	});

	it("an observer doesn't get its own event of the round before", () => {
		const w = ruleWorld();
		const calls: number[][] = [];
		w.observe({
			onAdd: (_e, ctx) => {
				calls.push([...ctx.readEvents(w.K).n]);
				ctx.emit(w.K, { n: calls.length });
			}
		});
		w.system(PHASE.UPDATE, (ctx) => void ctx.commands.spawn(w.P({ x: 1 })));
		const other = w.reader(PHASE.POST_UPDATE);
		w.ecs.startup();
		w.update(SHORT, 3);
		expect(calls).toEqual([[], [], []]);
		expect(other.runs).toEqual([[1], [2], [3]]);
	});
});

describe("the position of the host", () => {
	// contract: EVENT-6
	it("is its last read of that channel", () => {
		const w = ruleWorld();
		w.ecs.startup();
		w.emit(1);
		w.ecs.events.emit(w.L, { n: 1 });
		expect(w.read()).toEqual([1]);
		w.update();
		expect([w.read(), [...w.ecs.events.read(w.L).n]]).toEqual([[], [1]]);
	});

	it("an event after the read is new, also in the same stretch", () => {
		const w = ruleWorld();
		w.ecs.startup();
		w.emit(1);
		expect(w.read()).toEqual([1]);
		w.emit(2);
		w.update();
		expect(w.read()).toEqual([2]);
	});

	// contract: EVENT-8
	it("reads after each update, after every second and after every third", () => {
		const w = ruleWorld();
		w.emitter(PHASE.UPDATE, (now) => now);
		w.ecs.startup();
		const each = [1, 1, 2, 3].map((updates) => {
			w.update(SHORT, updates);
			return w.read();
		});
		expect(each).toEqual([[1], [2], [3, 4], [6, 7]]);
	});

	// contract: EVENT-6
	it("is one reader inside an update too, whoever calls it", () => {
		const w = ruleWorld();
		const inside: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => {
			inside.push(w.read());
			ctx.emit(w.K, { n: 2 });
			inside.push(w.read());
			inside.push([...ctx.readEvents(w.K).n]);
		});
		w.system(PHASE.UPDATE, () => void inside.push(w.read()));
		w.ecs.startup();
		w.emit(1);
		expect(w.read()).toEqual([1]);
		w.update();
		expect(inside).toEqual([[], [2], [1, 2], [2]]);
		expect(w.read()).toEqual([]);
	});

	it("follows the updates also inside a fixed step", () => {
		const w = ruleWorld();
		const inside: number[][] = [];
		w.system(PHASE.FIXED_UPDATE, () => void inside.push(w.read()));
		const step = w.reader(PHASE.FIXED_UPDATE);
		w.ecs.startup();
		w.emit(1);
		w.update(SHORT, 3);
		w.update(STEP);
		expect([inside, step.runs]).toEqual([[[]], [[1]]]);
	});
});

describe("two reads in one run", () => {
	it("a system gets the same events, and what was emitted since", () => {
		const w = ruleWorld();
		const reads: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => {
			reads.push([...ctx.readEvents(w.K).n]);
			reads.push([...ctx.readEvents(w.K).n]);
			ctx.emit(w.K, { n: 10 * w.now });
			reads.push([...ctx.readEvents(w.K).n]);
		});
		w.ecs.startup();
		w.emit(1);
		w.update(SHORT, 2);
		expect(reads).toEqual([[1], [1], [1, 10], [], [], [20]]);
	});

	// contract: EVENT-1, EVENT-7
	it("a reader object that is held over an own emit shows it", () => {
		const w = ruleWorld();
		const lengths: number[] = [];
		const runs: number[][] = [];
		w.emitter(PHASE.PRE_UPDATE, (now) => now);
		w.system(PHASE.UPDATE, (ctx) => {
			const hits = ctx.readEvents(w.K);
			lengths.push(hits.length);
			ctx.emit(w.K, { n: 10 * w.now });
			lengths.push(hits.length);
			runs.push([...hits.n]);
		});
		w.emitter(PHASE.POST_UPDATE, (now) => 100 * now);
		w.ecs.startup();
		w.update(SHORT, 2);
		expect(lengths).toEqual([1, 2, 2, 3]);
		expect(runs).toEqual([
			[1, 10],
			[100, 2, 20]
		]);
	});

	// contract: EVENT-7
	it("a reader object of the events of the update before, held over two emits", () => {
		const w = ruleWorld();
		const runs: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => {
			const hits = ctx.readEvents(w.K);
			if (w.now === 2) for (const n of [2, 3]) ctx.emit(w.K, { n });
			runs.push([...hits.n]);
		});
		const last = w.reader();
		w.emitter(PHASE.POST_UPDATE, (now) => (now === 1 ? 1 : undefined));
		w.ecs.startup();
		w.update(SHORT, 3);
		expect(runs).toEqual([[], [1, 2, 3], []]);
		expect(last.runs).toEqual([[], [1, 2, 3], []]);
	});

	// contract: EVENT-6
	it("the host gets the same events, and what was emitted since", () => {
		const w = ruleWorld();
		w.emitter(PHASE.UPDATE, (now) => now + 10);
		w.ecs.startup();
		w.emit(1);
		expect([w.read(), w.read()]).toEqual([[1], [1]]);
		w.emit(2);
		expect(w.read()).toEqual([1, 2]);
		w.update();
		expect([w.read(), w.read()]).toEqual([[11], [11]]);
	});
});

describe("a new and a removed reader", () => {
	// contract: EVENT-1
	it("a new system gets every event that still waits", () => {
		const added = [1, 2].map((late) => {
			const w = ruleWorld();
			w.emitter(PHASE.UPDATE, (now) => (now === 1 ? 1 : undefined));
			w.ecs.startup();
			w.update(SHORT, late);
			const { runs } = w.reader();
			w.update();
			return runs;
		});
		expect(added).toEqual([[[1]], [[]]]);
	});

	it("a new observer gets every event that still waits", () => {
		const w = ruleWorld();
		w.emitter(PHASE.UPDATE, (now) => now);
		w.ecs.spawnBundle(w.P({ x: 1 }));
		w.ecs.startup();
		w.update(SHORT, 3);
		w.emit(9);
		const got: number[][] = [];
		w.observe({
			yieldExisting: true,
			onAdd: (_e, ctx) => void got.push([...ctx.readEvents(w.K).n])
		});
		expect(got).toEqual([[2, 3, 9]]);
	});

	it("a system that is removed and added again is new", () => {
		const w = ruleWorld();
		w.emitter(PHASE.UPDATE, (now) => now);
		const first = w.reader();
		w.ecs.startup();
		w.update();
		w.ecs.removeSystem(first.system);
		const again = w.reader();
		w.update();
		expect([first.runs, again.runs]).toEqual([[[1]], [[1, 2]]]);
	});

	it("a removed system and a disposed observer hold nothing back", () => {
		const w = ruleWorld();
		const gone = w.reader();
		const stays = w.reader();
		const handle = w.observe({ onAdd: () => {} });
		w.ecs.startup();
		w.emit(1);
		w.update();
		w.ecs.removeSystem(gone.system);
		handle.dispose();
		for (const n of [2, 3]) {
			w.emit(n);
			w.update();
		}
		expect([gone.runs, stays.runs]).toEqual([[[1]], [[1], [2], [3]]]);
		w.update();
		expect(w.waiting()).toBe(0);
	});
});

describe("how long an event waits", () => {
	/** What a reader gets that runs for the first time in update `at`. */
	const firstRunIn = (at: number, prepare: (w: RuleWorld) => void) => {
		const w = ruleWorld();
		prepare(w);
		const { runs } = w.reader(PHASE.UPDATE, (now) => now === at);
		while (w.now < 4) w.update();
		return runs[0];
	};

	// contract: EVENT-2
	it("an event of update 1 is there in 1 and 2, and gone in 3", () => {
		const prepare = (w: RuleWorld) => {
			w.emitter(PHASE.PRE_UPDATE, (now) => (now === 1 ? 1 : undefined));
			w.ecs.startup();
		};
		expect([1, 2, 3].map((at) => firstRunIn(at, prepare))).toEqual([[1], [1], []]);
	});

	it("an event of the host before update 2 is there in 2, and gone in 3", () => {
		const prepare = (w: RuleWorld) => {
			w.ecs.startup();
			w.update();
			w.emit(1);
		};
		expect([2, 3].map((at) => firstRunIn(at, prepare))).toEqual([[1], []]);
	});

	// contract: EVENT-2
	it("the host still gets the event of update 1 after update 2, and not after 3", () => {
		const after = [2, 3].map((updates) => {
			const w = ruleWorld();
			w.emitter(PHASE.UPDATE, (now) => (now === 1 ? 1 : undefined));
			w.ecs.startup();
			w.update(SHORT, updates);
			return w.read();
		});
		expect(after).toEqual([[1], []]);
	});

	it("gives a gated reader the update before and this one", () => {
		const w = ruleWorld();
		w.emitter(PHASE.PRE_UPDATE, (now) => now);
		const second = w.reader(PHASE.UPDATE, (now) => now % 2 === 1);
		const tenth = w.reader(PHASE.UPDATE, (now) => now === 10);
		w.ecs.startup();
		w.update(SHORT, 10);
		expect(second.runs).toEqual([[1], [2, 3], [4, 5], [6, 7], [8, 9]]);
		expect(tenth.runs).toEqual([[9, 10]]);
	});

	// contract: EVENT-1
	it("keeps each event and the order when an update emits much", () => {
		const w = ruleWorld();
		const batch = (now: number) => Array.from({ length: 20_000 }, (_, i) => now * 100_000 + i);
		w.system(PHASE.UPDATE, (ctx) => {
			for (const n of batch(w.now)) ctx.emit(w.K, { n });
		});
		const late = w.reader(PHASE.POST_UPDATE, (now) => now !== 2);
		w.ecs.startup();
		w.update(SHORT, 3);
		expect(late.runs).toEqual([batch(1), [...batch(2), ...batch(3)]]);
	});
});

describe("the fixed loop", () => {
	it.each([
		["one step", [STEP]],
		["no step for five updates, then one", [SHORT, SHORT, SHORT, SHORT, SHORT, STEP]],
		["three steps in one update", [3 * STEP]]
	])("gets each event once: %s", (_name, steps) => {
		const w = ruleWorld();
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.ecs.startup();
		w.emit(1);
		for (const dt of [...steps, STEP]) w.update(dt);
		expect(runs.flat()).toEqual([1]);
	});

	// contract: EVENT-3, EVENT-8
	it("gets the events of every update that had no step", () => {
		const w = ruleWorld();
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.emitter(PHASE.UPDATE, (now) => now);
		w.ecs.startup();
		w.update(SHORT, 4);
		w.update(2 * STEP);
		w.update(STEP);
		expect(runs).toEqual([[1, 2, 3, 4], [], [5]]);
	});

	// contract: EVENT-3
	it("an event of a step reaches a later system of that step, and an earlier one in the next", () => {
		const w = ruleWorld();
		let n = 0;
		const before = w.reader(PHASE.FIXED_UPDATE);
		w.system(PHASE.FIXED_UPDATE, (ctx) => ctx.emit(w.K, { n: ++n }));
		const after = w.reader(PHASE.FIXED_UPDATE);
		w.ecs.startup();
		w.update(3 * STEP);
		w.update(STEP);
		expect(before.runs).toEqual([[], [1], [2], [3]]);
		expect(after.runs).toEqual([[1], [2], [3], [4]]);
	});

	/** What a system gets whose first run is in step 1, 2 and 3 of one update. */
	const inSteps = (prepare: (w: RuleWorld) => void) =>
		[1, 2, 3].map((at) => {
			const w = ruleWorld();
			let step = 0;
			w.system(PHASE.FIXED_UPDATE, () => void step++);
			const runs: number[][] = [];
			w.system(PHASE.FIXED_UPDATE, (ctx) => void runs.push([...ctx.readEvents(w.K).n]), "late", {
				name: "gate",
				evaluate: () => step === at
			});
			w.ecs.startup();
			prepare(w);
			w.update(3 * STEP);
			return runs[0];
		});

	// contract: EVENT-3
	it("an event is gone when a step starts and a whole step has run since", () => {
		expect(inSteps((w) => w.emit(5))).toEqual([[5], [], []]);
	});

	it("an event of a pause is gone at the second step after it, like any other", () => {
		const prepare = (w: RuleWorld) => {
			w.emitter(PHASE.UPDATE, (now) => (now < 4 ? now : undefined));
			w.update();
			w.update(0, 2);
			w.emit(9);
		};
		expect(inSteps(prepare)).toEqual([[1, 3, 9], [], []]);
	});

	// contract: EVENT-2
	it("a system outside it follows the updates, also when the event waits for a step", () => {
		const w = ruleWorld();
		const late = w.reader(PHASE.UPDATE, (now) => now === 4);
		const step = w.reader(PHASE.FIXED_UPDATE);
		w.emitter(PHASE.PRE_UPDATE, (now) => now);
		w.ecs.startup();
		w.update(SHORT, 5);
		w.update(STEP);
		expect([late.runs, step.runs]).toEqual([[[3, 4]], [[1, 2, 3, 4, 5]]]);
	});

	it("an observer follows the steps when a step calls it, and the updates when not", () => {
		const got = [PHASE.FIXED_UPDATE, PHASE.UPDATE].map((phase) => {
			const w = ruleWorld();
			const calls: number[][] = [];
			w.observe({ onAdd: (_e, ctx) => void calls.push([...ctx.readEvents(w.K).n]) });
			w.system(PHASE.FIXED_UPDATE, () => {});
			w.system(phase, (ctx) => void (w.now === 5 && ctx.commands.spawn(w.P({ x: 1 }))));
			w.emitter(PHASE.POST_UPDATE, (now) => now);
			w.ecs.startup();
			w.update(SHORT, 4);
			w.update(STEP);
			return calls;
		});
		expect(got).toEqual([[[1, 2, 3, 4]], [[4]]]);
	});

	it("an observer has one position in both", () => {
		const w = ruleWorld();
		const calls: number[][] = [];
		w.observe({ onAdd: (_e, ctx) => void calls.push([...ctx.readEvents(w.K).n]) });
		for (const phase of [PHASE.UPDATE, PHASE.FIXED_UPDATE])
			w.system(phase, (ctx) => void ctx.commands.spawn(w.P({ x: 1 })));
		w.emitter(PHASE.POST_UPDATE, (now) => now);
		w.ecs.startup();
		w.update(SHORT, 3);
		w.update(STEP);
		expect(calls).toEqual([[], [1], [2], [3], []]);
	});

	it("a reader between two emitters of a step gets the second one's event, however late", () => {
		const w = ruleWorld();
		let step = 0;
		w.system(PHASE.FIXED_UPDATE, (ctx) => void (++step === 1 && ctx.emit(w.K, { n: 1 })));
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.system(PHASE.FIXED_UPDATE, (ctx) => void (step === 1 && ctx.emit(w.K, { n: 2 })));
		w.ecs.startup();
		w.update(STEP);
		w.emit(3);
		w.update(SHORT, 5);
		w.update(STEP);
		expect(runs).toEqual([[1], [2, 3]]);
	});

	// contract: EVENT-3
	it("nothing waits for a step in a world with no fixed system", () => {
		const w = ruleWorld();
		w.ecs.startup();
		w.emit(1);
		w.update(SHORT, 3);
		expect(w.waiting()).toBe(0);
		const step = w.reader(PHASE.FIXED_UPDATE);
		w.update(STEP);
		expect(step.runs).toEqual([[]]);
	});

	// contract: EVENT-3
	it("whether the world has a fixed system counts when an update starts", () => {
		const world = (change: (w: RuleWorld, at: number, step: SystemDescriptor) => void) => {
			const w = ruleWorld();
			const first = w.reader(PHASE.FIXED_UPDATE);
			w.system(PHASE.UPDATE, () => change(w, w.now, first.system));
			w.ecs.startup();
			w.emit(1);
			w.update(SHORT, 2);
			change(w, 2.5, first.system);
			w.update(SHORT);
			change(w, 3.5, first.system);
			const again = w.reader(PHASE.FIXED_UPDATE);
			w.update(STEP);
			return again.runs;
		};
		const remove = (when: number) =>
			world((w, at, step) => void (at === when && w.ecs.removeSystem(step)));
		expect([remove(2.5), remove(3), remove(3.5)]).toEqual([[[]], [[1]], [[1]]]);
	});
});

describe("a pause", () => {
	// contract: EVENT-4
	it.each([1, 2, 50])("%i updates with dt 0 keep an event from before them", (pause) => {
		const w = ruleWorld();
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.emitter(PHASE.UPDATE, (now) => (now === 1 ? 2 : undefined));
		w.ecs.startup();
		w.emit(1);
		w.update();
		w.update(0, pause);
		w.update(STEP, 2);
		expect(runs).toEqual([[1, 2], []]);
	});

	it("keeps an event of startup() that no update with time followed", () => {
		const w = ruleWorld();
		w.system(PHASE.STARTUP, (ctx) => ctx.emit(w.K, { n: 1 }));
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.ecs.startup();
		w.update(0, 50);
		w.update(STEP);
		expect(runs).toEqual([[1]]);
	});

	// contract: EVENT-4
	it.each([0, 1, 5])("the event of its last update waits for a step, %i updates later", (late) => {
		const w = ruleWorld();
		w.emitter(PHASE.UPDATE, (now) => (now <= 50 ? now : undefined));
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.ecs.startup();
		w.update(0, 50);
		w.update(SHORT, late);
		w.update(STEP);
		expect(runs).toEqual([[50]]);
	});

	// contract: EVENT-4
	it("an event of the host waits for a step when time moves on one side of it", () => {
		const w = ruleWorld();
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.ecs.startup();
		w.update();
		for (let n = 1; n <= 10; n++) {
			w.emit(n);
			w.update(n < 10 ? 0 : SHORT);
		}
		w.update(SHORT, 3);
		w.update(STEP);
		expect(runs).toEqual([[1, 10]]);
	});

	it("two pauses with no step between them", () => {
		const w = ruleWorld();
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.emitter(PHASE.UPDATE, (now) => now);
		w.ecs.startup();
		w.update();
		w.update(0, 5);
		w.update();
		w.update(0, 5);
		w.update(STEP);
		expect(runs).toEqual([[1, 6, 7, 12]]);
	});

	it("gives a system outside the loop nothing twice, and nothing late", () => {
		const w = ruleWorld();
		w.system(PHASE.FIXED_UPDATE, () => {});
		const each = w.reader();
		const late = w.reader(PHASE.UPDATE, (now) => now === 5);
		w.ecs.startup();
		w.emit(1);
		w.update(0, 5);
		expect([each.runs, late.runs]).toEqual([[[1], [], [], [], []], [[]]]);
	});

	// contract: EVENT-4
	it("holds no more when it takes longer", () => {
		const held = [10, 1000].map((pause) => {
			const w = ruleWorld();
			w.system(PHASE.FIXED_UPDATE, () => {});
			w.emitter(PHASE.UPDATE, (now) => now);
			w.ecs.startup();
			w.update(SHORT, 3);
			for (let i = 0; i < pause; i++) {
				w.emit(-1);
				w.update(0);
			}
			return w.waiting();
		});
		expect(held[1]).toBe(held[0]);
	});

	it("in turns with updates that have no step, holds only what waits for the next step", () => {
		const w = ruleWorld();
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.emitter(PHASE.UPDATE, (now) => now);
		w.ecs.startup();
		const held: number[] = [];
		for (let i = 0; i < 40; i++) {
			w.update(0);
			w.update(STEP / 8);
			held.push(w.waiting());
		}
		expect(Math.max(...held.slice(20))).toBeLessThanOrEqual(Math.max(...held.slice(0, 20)));
		expect(runs.flat()).toEqual(Array.from({ length: 79 }, (_, i) => i + 1));
	});

	it.each(["update", "transact"] as const)(
		"a paused %s that throws loses no waiting event",
		(call) => {
			const w = ruleWorld();
			w.system(PHASE.UPDATE, () => void (w.now === 3 && boom()));
			const { runs } = w.reader(PHASE.FIXED_UPDATE);
			w.ecs.startup();
			w.emit(1);
			const messages = Array.from({ length: 6 }, () => w.failed(0, (dt) => w.ecs[call](dt)));
			expect(messages.filter((message) => message === "boom")).toEqual(["boom"]);
			w.update(STEP);
			expect(runs).toEqual([[1]]);
		}
	);
});

describe("startup()", () => {
	it("events from before it and from it reach the startup systems after it, and the first update", () => {
		const w = ruleWorld();
		w.system(PHASE.STARTUP, (ctx) => ctx.emit(w.K, { n: 1 }));
		const start = w.reader(PHASE.POST_STARTUP);
		const first = w.reader();
		w.emit(0);
		w.ecs.startup();
		w.update(SHORT, 2);
		expect([start.runs, first.runs]).toEqual([[[0, 1]], [[0, 1], []]]);
	});

	it("is one stretch of the host with what is around it", () => {
		const w = ruleWorld();
		w.system(PHASE.STARTUP, (ctx) => ctx.emit(w.K, { n: 1 }));
		w.emit(0);
		expect(w.read()).toEqual([0]);
		w.ecs.startup();
		expect(w.read()).toEqual([0, 1]);
		w.update();
		expect(w.read()).toEqual([]);
	});

	it("gives a system whose run ended in a phase that threw nothing a second time", () => {
		const w = ruleWorld();
		const { runs } = w.reader(PHASE.STARTUP);
		let fails = true;
		w.system(PHASE.STARTUP, () => void (fails && boom()));
		w.emit(1);
		expect(() => w.ecs.startup()).toThrow("boom");
		fails = false;
		w.emit(2);
		w.ecs.startup();
		expect(runs).toEqual([[1], [2]]);
	});

	// contract: PHASE-15
	it("keeps the events of the hooks and the phases that ended when it throws", () => {
		const w = ruleWorld();
		let fail = "hook";
		const hook = (n: number, name?: string) =>
			w.ecs.registerSystem({
				reads: [],
				writes: [],
				fn: () => {},
				onAdded: (ctx) => {
					ctx.emit(w.K, { n });
					if (name === fail) boom();
				}
			});
		hook(1);
		hook(2, "hook");
		w.system(PHASE.PRE_STARTUP, (ctx) => ctx.emit(w.K, { n: 3 }));
		w.system(PHASE.STARTUP, (ctx) => {
			ctx.emit(w.K, { n: 4 });
			if (fail === "phase") boom();
		});
		const { runs } = w.reader();
		w.emit(0);
		expect(() => w.ecs.startup()).toThrow("boom");
		expect(w.read()).toEqual([0, 1]);
		fail = "phase";
		expect(() => w.ecs.startup()).toThrow("boom");
		expect(w.read()).toEqual([0, 1, 2, 3]);
		fail = "";
		w.ecs.startup();
		w.update();
		expect(runs).toEqual([[0, 1, 2, 3, 4]]);
	});
});

describe("a run condition", () => {
	const reads = (w: RuleWorld, ctx: ConditionContext) => [...ctx.readEvents(w.K).n];

	it("reads as its system, and uses nothing up", () => {
		const w = ruleWorld();
		const seen: number[][] = [];
		const runs: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => void runs.push([...ctx.readEvents(w.K).n]), "gated", {
			name: "any",
			evaluate: (ctx) => {
				const now = reads(w, ctx);
				seen.push(now);
				return now.length > 0;
			}
		});
		w.ecs.startup();
		w.update();
		w.emit(1);
		w.update(SHORT, 2);
		expect([seen, runs]).toEqual([[[], [1], []], [[1]]]);
	});

	it("of a set uses nothing up, and the system reads the same event", () => {
		const w = ruleWorld();
		const runs: number[][] = [];
		const Gated = systemSet("gated");
		w.ecs.configureSet(Gated, {
			runIf: { name: "any", evaluate: (ctx) => ctx.readEvents(w.K).length > 0 }
		});
		w.ecs.addSystems(PHASE.UPDATE, {
			system: w.ecs.registerSystem({
				reads: [],
				writes: [],
				fn: (ctx) => void runs.push([...ctx.readEvents(w.K).n])
			}),
			set: Gated
		});
		w.ecs.startup();
		w.update();
		w.emit(1);
		w.update(SHORT, 2);
		expect(runs).toEqual([[1]]);
	});

	it("can read events, and can't emit", () => {
		const w = ruleWorld();
		w.system(PHASE.UPDATE, () => {}, "gated", {
			name: "reads",
			evaluate: (ctx) => {
				const hits: EventReader<{ n: number }> = ctx.readEvents(w.K);
				expectTypeOf(ctx).not.toHaveProperty("emit");
				// @ts-expect-error a condition only reads
				void ctx.emit;
				return hits.length === 0;
			}
		});
		w.ecs.startup();
		expect(() => w.update()).not.toThrow();
	});

	it("gets the error that a system gets, and names no other system", () => {
		const Unknown = eventKey<{ n: number }>("Unknown");
		const failure = (installed: boolean, inCondition: boolean, inASet: boolean) => {
			const ecs = ECS.create({
				memory: { maxBytes: 4 << 20 },
				plugins: installed ? [events()] : []
			});
			const plain = (name: string, fn: (ctx: SystemContext) => void) =>
				ecs.registerSystem({ name, reads: [], writes: [], fn });
			ecs.addSystems(
				PHASE.UPDATE,
				plain("before", () => {})
			);
			const system = plain("gated", (ctx) => void (inCondition || ctx.readEvents(Unknown)));
			const runIf = { name: "any", evaluate: (c: ConditionContext) => !!c.readEvents(Unknown) };
			const set = systemSet("set");
			if (inCondition && inASet) ecs.configureSet(set, { runIf });
			ecs.addSystems(PHASE.UPDATE, { system, set, runIf: inCondition && !inASet ? runIf : [] });
			ecs.startup();
			try {
				ecs.update(0);
			} catch (error) {
				const { category, message } = error as ECSError;
				return { category, message };
			}
			return null;
		};
		for (const installed of [true, false]) {
			const inSystem = failure(installed, false, false);
			expect(inSystem?.category).toBe(
				installed ? ECS_ERROR.EVENT_NOT_REGISTERED : ECS_ERROR.PLUGIN_NOT_INSTALLED
			);
			expect(inSystem?.message).not.toMatch(/before|gated/);
			expect(failure(installed, true, false)).toEqual(inSystem);
			expect(failure(installed, true, true)).toEqual(inSystem);
		}
	});

	it("of a set leaves the position of the systems after it", () => {
		const w = ruleWorld();
		const Closed = systemSet("closed");
		w.ecs.configureSet(Closed, {
			runIf: { name: "never", evaluate: (ctx) => reads(w, ctx).length < 0 }
		});
		w.ecs.addSystems(PHASE.UPDATE, {
			system: w.ecs.registerSystem({ reads: [], writes: [], fn: () => {} }),
			set: Closed
		});
		w.emitter(PHASE.UPDATE, (now) => (now === 1 ? 1 : undefined));
		const { runs } = w.reader();
		w.ecs.startup();
		w.update(SHORT, 2);
		expect(runs).toEqual([[1], []]);
	});

	it("of a set that throws leaves the next read of a system as it was", () => {
		const w = ruleWorld();
		const Gated = systemSet("gated");
		w.ecs.configureSet(Gated, {
			runIf: {
				name: "throws",
				evaluate: (ctx) => (w.now === 2 ? boom() : reads(w, ctx).length > 0)
			}
		});
		const { runs } = w.reader();
		w.ecs.addSystems(PHASE.UPDATE, {
			system: w.ecs.registerSystem({ reads: [], writes: [], fn: () => {} }),
			set: Gated
		});
		w.ecs.startup();
		w.emit(1);
		w.update();
		expect(w.failed()).toBe("boom");
		w.emit(2);
		w.update();
		expect(runs).toEqual([[1], [], [2]]);
	});

	const inSet = (evaluate: (w: RuleWorld, ctx: ConditionContext) => boolean) => {
		const w = ruleWorld();
		const runs: string[] = [];
		const Both = systemSet("both");
		let looks = 0;
		w.ecs.configureSet(Both, {
			runIf: [{ name: "any", evaluate: (ctx) => (looks++, evaluate(w, ctx)) }]
		});
		const add = (name: string) =>
			w.ecs.addSystems(PHASE.UPDATE, {
				system: w.ecs.registerSystem({
					reads: [],
					writes: [],
					fn: () => void runs.push(name + w.now)
				}),
				set: Both
			});
		add("a");
		w.emitter(PHASE.UPDATE, (now) => (now === 1 ? 2 : undefined));
		add("b");
		w.ecs.startup();
		w.emit(1);
		const perUpdate = [1, 2, 3].map(() => {
			const before = looks;
			w.update();
			return looks - before;
		});
		return { runs, perUpdate };
	};

	// contract: SYSTEM-8
	it("of a set reads as each member", () => {
		const { runs, perUpdate } = inSet((w, ctx) => reads(w, ctx).length > 0);
		expect(runs).toEqual(["a1", "b1", "a2"]);
		expect(perUpdate).toEqual([1, 2, 2]);
	});

	it("control: of a set that reads no event is evaluated once", () => {
		const { runs, perUpdate } = inSet(() => true);
		expect(runs).toEqual(["a1", "b1", "a2", "b2", "a3", "b3"]);
		expect(perUpdate).toEqual([1, 1, 1]);
	});
});

describe("what can emit", () => {
	// contract: ERROR-4
	it("onSet: the host gets it after that update, and the systems in the next", () => {
		const w = ruleWorld();
		const e = w.ecs.spawnBundle(w.P({ x: 0 }));
		const { runs } = w.reader();
		w.observe({
			granularity: "entity",
			onSet: (_e: unknown, ctx: SystemContext) => {
				if (w.now > 1) ctx.emit(w.K, { n: w.now });
			}
		} as never);
		w.system(PHASE.UPDATE, (ctx) => void (w.now === 2 && ctx.setField(e, w.P, "x", 1)));
		w.ecs.startup();
		w.update(SHORT, 2);
		expect(w.read()).toEqual([2]);
		w.update(SHORT, 2);
		expect(runs).toEqual([[], [], [2], []]);
		expect(ECS_ERROR.OBSERVER_ONSET_EMIT).toBe("OBSERVER_ONSET_EMIT");
	});

	it("an effect of Solid", () => {
		const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [events(), solid()] });
		const Hit = eventKey<{ n: number }>("Hit");
		ecs.events.register(Hit, ["n"]);
		const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
		const player = ecs.spawnBundle(P({ x: 1 }));
		const got: number[][] = [];
		ecs.addSystems(
			PHASE.UPDATE,
			ecs.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx: SystemContext) => {
					got.push([...ctx.readEvents(Hit).n]);
					if (got.length === 1) ctx.setField(player, P, "x", 0);
				}
			})
		);
		const hp = ecs.solid.fields(P, ["x"]);
		const stop = createRoot((dispose) => {
			createEffect(() => {
				if (hp.cell(player)()?.x === 0) ecs.events.emit(Hit, { n: 1 });
			});
			return dispose;
		});
		ecs.startup();
		ecs.update(0);
		const host = [...ecs.events.read(Hit).n];
		ecs.update(0);
		ecs.update(0);
		stop();
		expect([host, got]).toEqual([[1], [[], [1], []]]);
	});

	// contract: PHASE-7
	it.each(["onAdd", "onRemove", "onDisable", "onEnable"] as const)(
		"%s in each phase, also in the last",
		(hook) => {
			for (const phase of [PHASE.PRE_UPDATE, PHASE.POST_UPDATE]) {
				const w = ruleWorld();
				const e = w.ecs.spawnBundle(w.P({ x: 1 }));
				if (hook === "onEnable") w.ecs.disable(e);
				w.observe({ [hook]: (_e: unknown, ctx: SystemContext) => ctx.emit(w.K, { n: 1 }) });
				w.system(phase, ({ commands }) => {
					if (w.now !== 1) return;
					if (hook === "onAdd") commands.spawn(w.P({ x: 1 }));
					if (hook === "onRemove") commands.despawn(e);
					if (hook === "onDisable") commands.disable(e);
					if (hook === "onEnable") commands.enable(e);
				});
				const { runs } = w.reader(PHASE.POST_UPDATE);
				w.ecs.startup();
				w.update(SHORT, 3);
				expect(runs.flat()).toEqual([1]);
			}
		}
	);
});

describe("errors", () => {
	// contract: EVENT-5, EVENT-9
	it("an update that throws loses its own events, and older ones stay for who missed them", () => {
		const w = ruleWorld();
		const before = w.reader();
		w.system(PHASE.UPDATE, (ctx) => {
			if (w.now !== 1) return;
			ctx.emit(w.K, { n: 2 });
			boom();
		});
		const after = w.reader();
		w.ecs.startup();
		w.emit(1);
		expect(w.failed()).toBe("boom");
		w.update();
		w.emit(3);
		w.update();
		expect(before.runs).toEqual([[1], [], [3]]);
		expect(after.runs).toEqual([[1], [3]]);
	});

	// contract: EVENT-2
	it("an update that throws is no whole update", () => {
		const w = ruleWorld();
		w.system(PHASE.UPDATE, () => void (w.now < 6 && boom()));
		const { runs } = w.reader();
		w.ecs.startup();
		w.emit(1);
		for (let n = 2; n < 7; n++) {
			expect(w.failed()).toBe("boom");
			w.emit(n);
		}
		w.update(SHORT, 2);
		expect(runs).toEqual([[1, 2, 3, 4, 5, 6], []]);
		expect(w.read()).toEqual([]);
	});

	// contract: EVENT-3
	it("an update that throws ends the wait for a step that ended in it", () => {
		const w = ruleWorld();
		w.reader(PHASE.FIXED_UPDATE);
		w.system(PHASE.UPDATE, () => void (w.now === 3 && boom()));
		w.ecs.startup();
		w.emit(1);
		w.update(SHORT, 2);
		w.emit(2);
		expect(w.failed(STEP)).toBe("boom");
		expect(w.waiting()).toBe(2);
		w.update(0);
		expect([w.waiting(), w.read()]).toEqual([1, [2]]);
	});

	it("an update that throws ends the wait for a step in a world that has no fixed system now", () => {
		const w = ruleWorld();
		const { system } = w.reader(PHASE.FIXED_UPDATE);
		w.system(PHASE.UPDATE, () => void (w.now === 3 && boom()));
		w.ecs.startup();
		w.emit(1);
		w.update(SHORT, 2);
		expect(w.failed()).toBe("boom");
		expect(w.waiting()).toBe(1);
		w.ecs.removeSystem(system);
		w.update();
		expect(w.waiting()).toBe(0);
	});

	// contract: EVENT-5
	it("the host misses no later event after a read inside an update that throws", () => {
		const w = ruleWorld();
		w.system(PHASE.UPDATE, (ctx) => {
			if (w.now !== 1) return;
			for (let n = 10; n < 15; n++) ctx.emit(w.K, { n });
			w.read();
			boom();
		});
		w.ecs.startup();
		expect(w.failed()).toBe("boom");
		w.emit(1);
		expect(w.read()).toEqual([1]);
	});

	// contract: EVENT-5
	it("the host has had what it read inside an update that throws", () => {
		const w = ruleWorld();
		const inside: number[][] = [];
		w.system(PHASE.UPDATE, () => {
			inside.push(w.read());
			boom();
		});
		w.ecs.startup();
		w.emit(1);
		w.ecs.events.emit(w.L, { n: 2 });
		expect(w.failed()).toBe("boom");
		expect([inside, w.read(), [...w.ecs.events.read(w.L).n]]).toEqual([[[1]], [], [2]]);
	});

	it("a system whose run throws gets the same events again", () => {
		const w = ruleWorld();
		const runs: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => {
			runs.push([...ctx.readEvents(w.K).n]);
			if (w.now === 1) boom();
		});
		w.ecs.startup();
		w.emit(1);
		expect(w.failed()).toBe("boom");
		w.update(SHORT, 2);
		expect(runs).toEqual([[1], [1], []]);
	});

	it("an observer whose round throws gets the same events again", () => {
		const w = ruleWorld();
		const calls: number[][] = [];
		w.observe({
			onAdd: (_e, ctx) => {
				calls.push([...ctx.readEvents(w.K).n]);
				if (w.now === 1) boom();
			}
		});
		w.system(PHASE.UPDATE, (ctx) => void ctx.commands.spawn(w.P({ x: 1 })));
		w.ecs.startup();
		w.emit(1);
		expect(w.failed()).toBe("boom");
		w.update(SHORT, 2);
		expect(calls).toEqual([[1], [1], []]);
	});

	it("after a step that throws, a system in UPDATE follows the updates again", () => {
		const w = ruleWorld();
		w.system(PHASE.FIXED_UPDATE, () => boom());
		const late = w.reader(PHASE.UPDATE, (now) => now === 5);
		w.emitter(PHASE.PRE_UPDATE, (now) => now);
		w.ecs.startup();
		w.update(SHORT, 3);
		expect(w.failed(STEP)).toBe("boom");
		w.update();
		expect(late.runs).toEqual([[3, 5]]);
	});

	// contract: EVENT-3
	it("a step that throws is no whole step", () => {
		const w = ruleWorld();
		w.system(PHASE.FIXED_UPDATE, () => void (w.now === 1 && boom()));
		const { runs } = w.reader(PHASE.FIXED_UPDATE);
		w.ecs.startup();
		w.emit(1);
		expect(w.failed(STEP)).toBe("boom");
		w.update(STEP, 2);
		expect(runs).toEqual([[1], []]);
	});

	it("a step that ended is a whole step, also when its update throws later", () => {
		const w = ruleWorld();
		let step = 0;
		w.system(PHASE.FIXED_UPDATE, () => void step++);
		const late: number[][] = [];
		w.system(PHASE.FIXED_UPDATE, (ctx) => void late.push([...ctx.readEvents(w.K).n]), "late", {
			name: "gate",
			evaluate: () => step === 2
		});
		w.system(PHASE.UPDATE, () => void (w.now === 1 && boom()));
		w.ecs.startup();
		w.emit(1);
		expect(w.failed(STEP)).toBe("boom");
		w.emit(2);
		w.update(STEP);
		expect(late).toEqual([[2]]);
	});

	// contract: EVENT-19
	it("transact that throws leaves the host in the stretch that it was in", () => {
		const w = ruleWorld();
		w.system(PHASE.UPDATE, () => {
			w.read();
			boom();
		});
		w.ecs.startup();
		w.emit(1);
		const before = w.read();
		expect(w.failed(SHORT, (dt) => w.ecs.transact(dt))).toBe("boom");
		w.emit(2);
		expect([before, w.read()]).toEqual([[1], [1, 2]]);
	});

	// contract: EVENT-9
	it("transact that throws shows the host no event twice", () => {
		const w = ruleWorld();
		w.system(PHASE.UPDATE, () => void (w.now === 2 && boom()));
		w.ecs.startup();
		w.emit(1);
		w.update();
		w.emit(2);
		expect(w.read()).toEqual([1, 2]);
		expect(w.failed(SHORT, (dt) => w.ecs.transact(dt))).toBe("boom");
		expect(w.read()).toEqual([1, 2]);
	});

	// contract: EVENT-19
	it("transact puts back the events, the positions and the waiting", () => {
		const w = ruleWorld();
		const runs: number[][] = [];
		const steps = w.reader(PHASE.FIXED_UPDATE);
		w.system(PHASE.UPDATE, (ctx) => {
			runs.push([...ctx.readEvents(w.K).n]);
			w.read();
			ctx.emit(w.K, { n: 9 });
		});
		w.system(PHASE.UPDATE, () => void (w.now === 2 && boom()));
		w.ecs.startup();
		w.emit(1);
		w.update();
		w.emit(2);
		expect(w.failed(STEP, (dt) => w.ecs.transact(dt))).toBe("boom");
		expect(w.waiting()).toBe(3);
		expect(w.read()).toEqual([9, 2]);
		w.now++;
		w.ecs.transact(STEP);
		expect(runs).toEqual([[1], [2], [2]]);
		expect(steps.runs).toEqual([
			[1, 9, 2],
			[1, 9, 2]
		]);
	});
});
