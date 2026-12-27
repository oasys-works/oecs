/**
 * The clock of a run condition. `changed()` in a system's condition compares
 * with that system's previous run, and in a set's condition with the last look
 * of the set that let the member run. A skipped tick loses no change.
 */
import { describe, expect, it } from "vitest";
import {
	ECS,
	SCHEDULE,
	runEveryNTicks,
	runIfAll,
	systemSet,
	type ConditionContext,
	type RunCondition,
	type SystemContext,
	type SystemEntry
} from "../../../../index";
import { observers } from "../../../../plugins/observers";
import { snapshots } from "../../../../plugins/snapshots";

const STEP = 1 / 60;
const boom = () => {
	throw new Error("boom");
};

function build() {
	const ecs = ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		plugins: [snapshots(), observers()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ x: "i32" }, { name: "Q" });
	const e = ecs.spawn(ecs.template(P({ x: 0 }), Q({ x: 0 })));
	const count = (def: typeof P) => {
		let n = 0;
		ecs
			.query(def)
			.changed(def)
			.forEachArchetype(() => void n++);
		return n;
	};
	const moved = (def = P): RunCondition => ({
		name: "moved",
		reads: [def],
		evaluate: () => count(def) > 0
	});
	const on = (
		phase: SCHEDULE,
		fn: (ctx: SystemContext) => void,
		entry: Omit<SystemEntry, "system"> = {}
	) => {
		const system = ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn });
		ecs.addSystems(phase, { system, ...entry });
		return system;
	};
	/** The frames in which a system ran. */
	const log = () => {
		const at: number[] = [];
		return { at, fn: (ctx: SystemContext) => void at.push(ctx.ecsTick) };
	};
	const frames = (n: number) => {
		for (let i = 0; i < n; i++) ecs.update(STEP);
	};
	return { ecs, P, Q, e, count, moved, on, log, frames };
}

describe("SAFE-34 changed() in a system's own run condition", () => {
	for (const unrelated of [false, true]) {
		it(`keeps a change from a skipped tick${unrelated ? ", with an unrelated system" : ""}`, () => {
			const w = build();
			const inside = w.log();
			const gated = w.log();
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (ctx.ecsTick === 3) ctx.setField(w.e, w.P, "x", 1);
			});
			if (unrelated) w.on(SCHEDULE.UPDATE, () => {}, { runIf: runEveryNTicks(4) });
			w.on(SCHEDULE.POST_UPDATE, gated.fn, { runIf: runIfAll(runEveryNTicks(5), w.moved()) });
			w.on(SCHEDULE.POST_UPDATE, (ctx) => void (w.count(w.P) > 0 && inside.fn(ctx)), {
				runIf: runEveryNTicks(5)
			});
			w.ecs.startup();
			w.frames(12);
			expect(inside.at).toEqual([0, 5]);
			expect(gated.at).toEqual([0, 5]);
		});
	}

	// contract: PHASE-8
	it("does not hear the system's own write, and hears a write by a later system", () => {
		const w = build();
		const own = w.log();
		const other = w.log();
		w.on(
			SCHEDULE.UPDATE,
			(ctx) => {
				own.fn(ctx);
				ctx.setField(w.e, w.P, "x", ctx.ecsTick);
			},
			{ runIf: w.moved(w.P) }
		);
		w.on(SCHEDULE.UPDATE, other.fn, { runIf: w.moved(w.Q) });
		w.on(SCHEDULE.UPDATE, (ctx) => {
			if (ctx.ecsTick === 2) ctx.setField(w.e, w.Q, "x", 1);
		});
		w.ecs.startup();
		w.frames(6);
		expect(own.at).toEqual([0]);
		expect(other.at).toEqual([0, 3]);
	});

	// contract: PHASE-8
	it("hears the system's own write from after a flush that ran an observer", () => {
		const w = build();
		const own = w.log();
		w.ecs.observe(w.Q, { access: {}, onAdd: () => {} });
		w.on(
			SCHEDULE.UPDATE,
			(ctx) => {
				own.fn(ctx);
				ctx.commands.spawn(w.Q({ x: 1 }));
				ctx.flush();
				ctx.setField(w.e, w.P, "x", ctx.ecsTick);
			},
			{ runIf: w.moved(w.P) }
		);
		w.ecs.startup();
		w.frames(4);
		expect(own.at).toEqual([0, 1, 2, 3]);
	});

	it("counts each fixed step as a run", () => {
		const w = build();
		let steps = 0;
		let runs = 0;
		w.on(SCHEDULE.FIXED_UPDATE, () => void runs++, { runIf: w.moved() });
		w.on(SCHEDULE.FIXED_UPDATE, (ctx) => {
			if (++steps === 5) ctx.setField(w.e, w.P, "x", 1);
		});
		w.ecs.startup();
		w.ecs.update(STEP * 3.5);
		expect([steps, runs]).toEqual([3, 1]);
		w.ecs.update(STEP * 3);
		expect([steps, runs]).toEqual([6, 2]);
	});

	it("starts at the first run for a system that is added again", () => {
		const w = build();
		const gated = w.log();
		const system = w.on(SCHEDULE.UPDATE, gated.fn, { runIf: w.moved() });
		w.on(SCHEDULE.UPDATE, () => {});
		w.ecs.startup();
		w.frames(3);
		w.ecs.removeSystem(system);
		w.frames(1);
		w.on(SCHEDULE.UPDATE, gated.fn, { runIf: w.moved() });
		w.frames(2);
		expect(gated.at).toEqual([0, 4]);
	});
});

describe("SAFE-34 changed() in the condition of a set", () => {
	for (const unrelated of [false, true]) {
		it(`compares with the last pass of the set${unrelated ? ", with an unrelated system" : ""}`, () => {
			const w = build();
			const [a, b] = [w.log(), w.log()];
			const set = systemSet("draw");
			w.ecs.configureSet(set, { runIf: [runEveryNTicks(3), w.moved()] });
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (ctx.ecsTick === 4) ctx.setField(w.e, w.P, "x", 1);
			});
			if (unrelated) w.on(SCHEDULE.UPDATE, () => {}, { runIf: runEveryNTicks(5) });
			w.on(SCHEDULE.POST_UPDATE, a.fn, { set });
			w.on(SCHEDULE.POST_UPDATE, b.fn, { set });
			w.ecs.startup();
			w.frames(13);
			expect(a.at).toEqual([0, 6]);
			expect(b.at).toEqual([0, 6]);
		});
	}

	it("compares with the last pass when a condition joins the set later", () => {
		const w = build();
		const gated = w.log();
		const set = systemSet("draw");
		w.ecs.configureSet(set, { runIf: w.moved(w.P) });
		w.on(SCHEDULE.UPDATE, gated.fn, { set });
		w.ecs.startup();
		w.frames(2);
		w.ecs.configureSet(set, { runIf: w.moved(w.Q) });
		w.ecs.setField(w.e, w.P, "x", 1);
		w.frames(2);
		w.ecs.setField(w.e, w.Q, "x", 1);
		w.frames(2);
		expect(gated.at).toEqual([0, 4]);
	});

	it("gives each phase of the set the change once", () => {
		const w = build();
		const [pre, post] = [w.log(), w.log()];
		const set = systemSet("draw");
		w.ecs.configureSet(set, { runIf: w.moved() });
		w.on(SCHEDULE.PRE_UPDATE, pre.fn, { set });
		w.on(SCHEDULE.UPDATE, (ctx) => {
			if (ctx.ecsTick === 2) ctx.setField(w.e, w.P, "x", 1);
		});
		w.on(SCHEDULE.POST_UPDATE, post.fn, { set });
		w.ecs.startup();
		w.frames(6);
		expect(pre.at).toEqual([0, 3]);
		expect(post.at).toEqual([0, 2]);
	});

	it("reports a write that a member makes after the look, once", () => {
		const w = build();
		const reader = w.log();
		const set = systemSet("draw");
		w.ecs.configureSet(set, { runIf: w.moved() });
		w.on(SCHEDULE.UPDATE, reader.fn, { set });
		w.on(
			SCHEDULE.UPDATE,
			(ctx) => {
				if (ctx.ecsTick === 0) ctx.setField(w.e, w.P, "x", 1);
			},
			{ set }
		);
		w.ecs.startup();
		w.frames(5);
		expect(reader.at).toEqual([0, 1]);
	});

	for (const flip of [false, true]) {
		it(`keeps the change while another set holds the member back, ${flip ? "listed second" : "listed first"}`, () => {
			const w = build();
			const gated = w.log();
			const open = systemSet("open");
			const draw = systemSet("draw");
			w.ecs.configureSet(open, { runIf: runEveryNTicks(4) });
			w.ecs.configureSet(draw, { runIf: w.moved() });
			w.on(SCHEDULE.UPDATE, (ctx) => {
				if (ctx.ecsTick === 1) ctx.setField(w.e, w.P, "x", 1);
			});
			w.on(SCHEDULE.UPDATE, gated.fn, { set: flip ? [draw, open] : [open, draw] });
			w.ecs.startup();
			w.frames(10);
			expect(gated.at).toEqual([0, 4]);
		});
	}

	// contract: SYSTEM-8
	it("runs again when a member threw", () => {
		const w = build();
		const set = systemSet("draw");
		const done: number[] = [];
		let fail = false;
		w.ecs.configureSet(set, { runIf: w.moved() });
		w.on(SCHEDULE.UPDATE, () => {}, { set });
		w.on(
			SCHEDULE.UPDATE,
			(ctx) => {
				if (fail) boom();
				done.push(ctx.getField(w.e, w.P, "x"));
			},
			{ set }
		);
		w.ecs.startup();
		w.frames(2);
		w.ecs.setField(w.e, w.P, "x", 7);
		fail = true;
		expect(() => w.ecs.update(STEP)).toThrow("boom");
		fail = false;
		w.frames(2);
		expect(done).toEqual([0, 7]);
	});

	for (const heldFirst of [false, true])
		// contract: SYSTEM-8
		it(`SAFE-121 keeps the change for a member that its own condition held, ${heldFirst ? "listed first" : "listed last"}`, () => {
			const w = build();
			const [held, free] = [w.log(), w.log()];
			const set = systemSet("draw");
			let open = true;
			let looks = 0;
			const moved = w.moved();
			const counted = {
				...moved,
				evaluate: (ctx: ConditionContext) => (looks++, moved.evaluate(ctx))
			};
			w.ecs.configureSet(set, { runIf: counted });
			const own = { set, runIf: { name: "open", evaluate: () => open } };
			if (heldFirst) w.on(SCHEDULE.UPDATE, held.fn, own);
			w.on(SCHEDULE.UPDATE, free.fn, { set });
			if (!heldFirst) w.on(SCHEDULE.UPDATE, held.fn, own);
			w.ecs.startup();
			w.frames(2);
			w.ecs.setField(w.e, w.P, "x", 1);
			open = false;
			w.frames(3);
			open = true;
			w.frames(3);
			expect(free.at).toEqual([0, 2]);
			expect(held.at).toEqual([0, 5]);
			w.ecs.setField(w.e, w.P, "x", 2);
			w.frames(1);
			looks = 0;
			w.frames(2);
			expect(looks).toBe(2);
		});

	// contract: SYSTEM-7
	it("SAFE-121 gives every member one moment, before the first of them runs", () => {
		const w = build();
		const held = w.log();
		const set = systemSet("draw");
		let open = false;
		w.ecs.configureSet(set, { runIf: w.moved() });
		w.on(
			SCHEDULE.UPDATE,
			(ctx) => {
				if (ctx.ecsTick === 3) ctx.setField(w.e, w.Q, "x", 1);
			},
			{ set }
		);
		w.ecs.configureSet(set, {
			runIf: { name: "q", reads: [w.Q], evaluate: () => w.ecs.getField(w.e, w.Q, "x") === 0 }
		});
		w.on(SCHEDULE.UPDATE, held.fn, { set, runIf: { name: "open", evaluate: () => open } });
		w.ecs.startup();
		w.frames(3);
		w.ecs.setField(w.e, w.P, "x", 1);
		open = true;
		w.frames(3);
		expect(held.at).toEqual([3]);
	});

	// contract: SYSTEM-14
	it("goes back with a frame that is rolled back", () => {
		const w = build();
		const gated = w.log();
		const set = systemSet("draw");
		let fail = false;
		w.ecs.configureSet(set, { runIf: w.moved() });
		w.on(SCHEDULE.UPDATE, gated.fn, { set });
		w.on(SCHEDULE.POST_UPDATE, () => void (fail && boom()));
		w.ecs.startup();
		w.ecs.transact(STEP);
		w.ecs.setField(w.e, w.P, "x", 1);
		fail = true;
		expect(() => w.ecs.transact(STEP)).toThrow("boom");
		fail = false;
		w.ecs.transact(STEP);
		w.ecs.transact(STEP);
		expect(gated.at).toEqual([0, 1, 1]);
	});

	it("counts a restored snapshot as a change", () => {
		const w = build();
		const gated = w.log();
		const set = systemSet("draw");
		w.ecs.configureSet(set, { runIf: w.moved() });
		w.on(SCHEDULE.UPDATE, gated.fn, { set });
		w.ecs.startup();
		const save = w.ecs.snapshots.capture();
		w.frames(2);
		w.ecs.snapshots.restore(save);
		w.frames(2);
		expect(gated.at).toEqual([0, 0]);
	});
});

describe("SAFE-34 a condition that throws", () => {
	// contract: PHASE-7
	it("leaves its system's clock, and a host write after it is seen", () => {
		const w = build();
		const seen: number[] = [];
		const gated = w.log();
		let fail = false;
		w.on(SCHEDULE.UPDATE, () => void seen.push(w.count(w.P)));
		w.on(SCHEDULE.UPDATE, gated.fn, {
			runIf: runIfAll({ name: "fails", evaluate: () => (fail ? boom() : true) }, w.moved())
		});
		w.ecs.startup();
		w.frames(2);
		fail = true;
		expect(() => w.ecs.update(STEP)).toThrow("boom");
		fail = false;
		w.ecs.setField(w.e, w.P, "x", 1);
		w.frames(2);
		expect(seen).toEqual([1, 0, 0, 1, 0]);
		expect(gated.at).toEqual([0, 2]);
	});
});

describe("SAFE-34 a set in a frame that throws", () => {
	type Thrower =
		| "an unrelated system"
		| "an unrelated condition"
		| "a member"
		| "a member's condition";
	const build2 = (thrower: Thrower, late: boolean) => {
		const w = build();
		const gated = systemSet("gated");
		w.ecs.configureSet(gated, { runIf: w.moved() });
		const member = w.log();
		let fail = false;
		const body = () => void (fail && boom());
		const check = { name: "fails", evaluate: () => !fail || boom() };
		w.on(SCHEDULE.UPDATE, member.fn, { set: gated });
		const set = thrower.startsWith("a member") ? { set: gated } : {};
		const phase = late ? SCHEDULE.POST_UPDATE : SCHEDULE.UPDATE;
		w.on(phase, body, thrower.endsWith("condition") ? { ...set, runIf: check } : set);
		w.ecs.startup();
		w.frames(2);
		w.ecs.setField(w.e, w.P, "x", 1);
		fail = true;
		expect(() => w.ecs.update(STEP)).toThrow("boom");
		fail = false;
		w.frames(3);
		return member.at;
	};
	for (const thrower of ["an unrelated system", "an unrelated condition"] as const)
		for (const late of [false, true])
			it(`${thrower} that throws${late ? " in a later phase" : ""} repeats no change`, () => {
				expect(build2(thrower, late)).toEqual([0, 2]);
			});
	for (const thrower of ["a member", "a member's condition"] as const) {
		it(`${thrower} that throws repeats nothing for a member that ran`, () => {
			expect(build2(thrower, false)).toEqual([0, 2]);
		});
		it(`${thrower} that throws in a later phase repeats nothing in the earlier one`, () => {
			expect(build2(thrower, true)).toEqual([0, 2]);
		});
	}
});
