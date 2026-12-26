/** Dev says when events are gone that a gated system or the host never got. */
import { describe, expect, it } from "vitest";
import { DEV } from "../../../dev_flag";
import type { ConditionContext } from "../../../core/ecs/run_condition";
import { systemSet } from "../../../core/ecs";
import { PHASE, ruleWorld, SHORT, STEP, type RuleWorld } from "./rule_world";

const emitting = (from = 0) => {
	const w = ruleWorld();
	w.emitter(PHASE.PRE_UPDATE, (now) => (now > from ? now : undefined));
	return w;
};

describe.skipIf(!DEV)("the warning about events that are gone", () => {
	// contract: EVENT-20
	it("names the system and the event, and says what to do, once", () => {
		const w = emitting();
		const { runs } = w.reader(PHASE.UPDATE, (now) => now % 4 === 1, "damage");
		w.ecs.startup();
		w.update(SHORT, 13);
		expect(runs).toEqual([[1], [4, 5], [8, 9], [12, 13]]);
		expect(w.warnings).toEqual([
			"readEvents: runIf skipped system 'damage', and events of 'K' are gone since its previous run. " +
				"An event waits for one whole update. " +
				"Run the system in every update and test the condition in its body"
		]);
	});

	// contract: EVENT-20
	it("comes for each system, and for each event", () => {
		const w = emitting();
		w.system(PHASE.PRE_UPDATE, (ctx) => ctx.emit(w.L, { n: 1 }));
		const gate = { name: "gate", evaluate: () => w.now % 4 === 1 };
		for (const name of ["a", "b"])
			w.system(PHASE.UPDATE, (ctx) => void [ctx.readEvents(w.K), ctx.readEvents(w.L)], name, gate);
		w.ecs.startup();
		w.update(SHORT, 9);
		expect(
			w.warnings.map((text) => /system '(\w)'.*events of '(\w)'/.exec(text)?.slice(1))
		).toEqual([
			["a", "K"],
			["a", "L"],
			["b", "K"],
			["b", "L"]
		]);
	});

	// contract: EVENT-20
	it("names the host", () => {
		const w = emitting();
		w.ecs.startup();
		w.update();
		w.read();
		w.update(SHORT, 2);
		w.read();
		expect(w.warnings).toEqual([]);
		w.update(SHORT, 3);
		w.read();
		w.update(SHORT, 3);
		w.read();
		expect(w.warnings).toEqual([
			"ecs.events.read: events of 'K' are gone since the last read of the host. " +
				"An event waits for one whole update. Read in every update and test the condition after it"
		]);
	});

	// contract: EVENT-20
	it("counts steps for a system in the fixed loop", () => {
		const w = ruleWorld();
		let step = 0;
		w.system(PHASE.FIXED_UPDATE, (ctx) => ctx.emit(w.K, { n: ++step }));
		w.reader(PHASE.FIXED_UPDATE, () => step % 4 === 1, "physics");
		w.ecs.startup();
		w.update(2 * STEP);
		w.update(STEP);
		expect(w.warnings).toEqual([]);
		w.update(2 * STEP);
		expect(w.warnings).toEqual([
			"readEvents: runIf skipped system 'physics', and events of 'K' are gone since its previous run. " +
				"An event waits for one whole step. " +
				"Run the system in every step and test the condition in its body"
		]);
	});

	it("comes in a step when the event went away before the update", () => {
		const w = ruleWorld();
		w.system(PHASE.FIXED_UPDATE, () => {});
		w.emitter(PHASE.UPDATE, (now) => (now === 1 ? 1 : undefined));
		w.reader(PHASE.FIXED_UPDATE, (now) => now === 1 || now === 6, "physics");
		w.ecs.startup();
		w.update(STEP, 6);
		expect(w.warnings.length).toBe(1);
	});

	// contract: EVENT-20
	it.each([
		["the step before the save", 2, 0],
		["the step after the restore", 1, 1]
	])("comes in a loaded world only for what went away after: %s", (_name, steps, expected) => {
		const world = () => {
			const w = ruleWorld();
			const gate = { open: true };
			w.reader(PHASE.FIXED_UPDATE, () => gate.open, "step");
			w.ecs.startup();
			return { w, gate };
		};
		const from = world();
		from.w.update(STEP);
		from.w.emit(1);
		from.gate.open = false;
		from.w.update(steps * STEP);
		const save = from.w.ecs.snapshots.capture();
		for (const to of [world(), from]) {
			to.w.ecs.snapshots.restore(save);
			to.gate.open = true;
			to.w.update(STEP);
			expect(to.w.warnings.length).toBe(expected);
		}
	});

	/** The host and two gated systems, and which of them got a warning. */
	const readers = () => {
		const w = ruleWorld();
		const gate = { open: true, throws: false };
		w.reader(PHASE.FIXED_UPDATE, () => gate.open, "step");
		w.reader(PHASE.UPDATE, () => gate.open, "gated");
		w.system(PHASE.UPDATE, () => {
			if (gate.throws) throw new Error("boom");
		});
		w.ecs.startup();
		return {
			...w,
			gate,
			/** Emit, let the event go away with the gate closed, and then read. */
			miss() {
				gate.open = false;
				w.emit(1);
				w.update(STEP, 2);
			},
			read() {
				gate.open = true;
				w.update(STEP);
				w.read();
			},
			undone() {
				gate.throws = true;
				expect(w.failed(STEP, (dt) => w.ecs.transact(dt))).toBe("boom");
				gate.throws = false;
			},
			warned: () => w.warnings.map((text) => /system '(\w+)'/.exec(text)?.[1] ?? "host").sort()
		};
	};

	// contract: EVENT-19
	it.each([
		["with no transact", () => {}],
		["with a transact that throws and skips them", (w: ReturnType<typeof readers>) => w.undone()],
		[
			"with a transact that throws and runs them",
			(w: ReturnType<typeof readers>) => {
				w.gate.open = true;
				w.undone();
			}
		]
	])("comes for what a reader missed before: %s", (_name, between) => {
		const w = readers();
		w.read();
		w.miss();
		between(w);
		w.read();
		expect(w.warned()).toEqual(["gated", "host", "step"]);
	});

	it.each([
		["never ran", false, []],
		["ran", true, ["gated", "host", "step"]]
	])("follows a save in which each reader %s", (_name, ran, expected) => {
		const from = readers();
		if (ran) from.read();
		const save = from.ecs.snapshots.capture();
		const [other, same] = [readers(), from];
		if (!ran) for (const w of [other, same]) w.read();
		for (const w of [other, same]) {
			w.ecs.snapshots.restore(save);
			w.miss();
			w.read();
			expect(w.warned()).toEqual(expected);
		}
	});

	// contract: EVENT-20
	it("doesn't come for what went away before a load of a save that doesn't fit", () => {
		const save = ruleWorld().ecs.snapshots.capture();
		const w = readers();
		w.read();
		w.miss();
		w.ecs.snapshots.restore(save);
		w.read();
		expect(w.warned()).toEqual([]);
	});

	it("comes in a loaded world for a system in UPDATE", () => {
		const world = () => {
			const w = ruleWorld();
			w.reader(PHASE.UPDATE, (now) => now === 1 || now === 3, "gated");
			w.ecs.startup();
			return w;
		};
		const from = world();
		from.update();
		from.emit(1);
		from.update();
		const to = world();
		to.ecs.snapshots.restore(from.ecs.snapshots.capture());
		to.now = 2;
		to.update();
		expect(to.warnings.length).toBe(1);
	});

	/** The world emits in each update after update `from`. */
	const silent = (name: string, run: (w: RuleWorld) => void, from = 0) =>
		// contract: EVENT-20
		it(`doesn't come for ${name}`, () => {
			const w = emitting(from);
			run(w);
			expect(w.warnings).toEqual([]);
		});

	silent("a first run", (w) => {
		w.reader(PHASE.UPDATE, (now) => now === 5);
		w.ecs.startup();
		w.update(SHORT, 5);
		w.read();
	});

	silent(
		"a system that got every event",
		(w) => {
			w.reader(PHASE.UPDATE, (now) => now % 4 === 1);
			w.ecs.startup();
			w.emit(1);
			w.update(SHORT, 9);
		},
		99
	);

	silent("a system that skips every second update", (w) => {
		w.reader(PHASE.UPDATE, (now) => now % 2 === 1);
		w.ecs.startup();
		w.update(SHORT, 9);
	});

	silent("a gated system that reads no event", (w) => {
		w.system(PHASE.UPDATE, () => {}, "gated", { name: "g", evaluate: () => w.now % 4 === 1 });
		w.ecs.startup();
		w.update(SHORT, 9);
	});

	silent("an observer", (w) => {
		w.observe({ onAdd: (_e, ctx) => void ctx.readEvents(w.K) });
		w.system(PHASE.UPDATE, (ctx) => void ctx.commands.spawn(w.P({ x: 1 })), "spawner", {
			name: "gate",
			evaluate: () => w.now % 4 === 1
		});
		w.ecs.startup();
		w.update(SHORT, 9);
	});

	silent("a system in the fixed loop that no runIf skipped", (w) => {
		w.reader(PHASE.FIXED_UPDATE);
		w.ecs.startup();
		w.update(STEP);
		w.update(0, 9);
		w.update(STEP);
	});

	silent(
		"events of a pause in the fixed loop",
		(w) => {
			w.reader(PHASE.FIXED_UPDATE, (now) => now !== 2);
			w.ecs.startup();
			w.update(STEP, 2);
			w.update(0, 9);
			w.update(STEP);
		},
		2
	);

	silent("events of an update that threw", (w) => {
		w.system(PHASE.UPDATE, () => {
			if (w.now > 1 && w.now < 5) throw new Error("boom");
		});
		w.reader(PHASE.UPDATE, (now) => now === 1 || now === 5);
		w.ecs.startup();
		w.update();
		for (let i = 0; i < 3; i++) expect(w.failed()).toBe("boom");
		w.update();
	});

	silent("a read in a run condition", (w) => {
		const reads = {
			name: "reads",
			evaluate: (c: ConditionContext) => c.readEvents(w.K).length < 0
		};
		const Gated = systemSet("gated");
		w.ecs.configureSet(Gated, { runIf: reads });
		w.system(PHASE.PRE_UPDATE, () => {}, "open", { name: "g", evaluate: () => w.now % 4 === 1 });
		w.system(PHASE.PRE_UPDATE, () => {}, "own", reads);
		w.ecs.addSystems(PHASE.UPDATE, {
			system: w.ecs.registerSystem({ name: "member", reads: [], writes: [], fn: () => {} }),
			set: Gated
		});
		w.ecs.startup();
		w.update(SHORT, 9);
	});

	silent("what went away for the host and a system before a restore", (w) => {
		w.reader(PHASE.UPDATE, (now) => now === 1 || now === 6, "gated");
		w.reader(PHASE.FIXED_UPDATE, (now) => now === 1 || now === 6, "step");
		w.ecs.startup();
		w.update(STEP);
		w.read();
		w.update(STEP, 3);
		w.update(2 * STEP);
		w.ecs.snapshots.restore(w.ecs.snapshots.capture());
		w.read();
	});

	silent("events from before a restore", (w) => {
		w.ecs.startup();
		const save = w.ecs.snapshots.capture();
		w.update();
		w.read();
		w.update(SHORT, 5);
		w.ecs.snapshots.restore(save);
		w.read();
	});
});
