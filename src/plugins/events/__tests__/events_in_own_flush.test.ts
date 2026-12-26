/**
 * Observers emit inside a `ctx.flush()` of a reader. The reader gets each such event
 * one time: in this run when it reads after the flush, and else in its next run. It
 * never gets an own event from after its last read.
 */
import { describe, expect, it } from "vitest";
import { DEV } from "../../../dev_flag";
import { systemSet, type SystemContext } from "../../../index";
import { PHASE, ruleWorld, SHORT, STEP } from "./rule_world";

/** An own event is below 100, and the observer of `P` emits `x`. */
function world() {
	const w = ruleWorld();
	const state = { silent: false };
	w.observe({
		onAdd: (e, ctx) => void (state.silent || ctx.emit(w.K, { n: w.ecs.getField(e, w.P, "x") }))
	});
	const T = w.ecs.registerTag();
	w.ecs.addComponent(w.ecs.spawn(), T);
	return {
		...w,
		T,
		state,
		flush(ctx: SystemContext, x: number) {
			ctx.commands.spawn(w.P({ x }));
			ctx.flush();
		},
		own: (ctx: SystemContext, n: number) => ctx.emit(w.K, { n }),
		get: (ctx: SystemContext): number[] => [...ctx.readEvents(w.K).n]
	};
}
type World = ReturnType<typeof world>;

/** What a system reads at the start of each run. It acts in the second one. */
function later(
	act: (w: World, ctx: SystemContext) => void,
	{ phase = PHASE.UPDATE, dt = SHORT } = {}
): number[][] {
	const w = world();
	const runs: number[][] = [];
	w.system(phase, (ctx) => {
		runs.push(w.get(ctx));
		if (runs.length === 2) act(w, ctx);
	});
	w.ecs.startup();
	for (let i = 0; i < 4; i++) w.ecs.update(dt);
	return runs;
}

describe("a system that flushes", () => {
	// contract: EVENT-26
	it.each([
		["update", PHASE.UPDATE, SHORT],
		["fixed step", PHASE.FIXED_UPDATE, STEP]
	])("gets the event in its next %s, one time", (_name, phase, dt) => {
		const act = (w: World, ctx: SystemContext) => w.flush(ctx, 100);
		expect(later(act, { phase, dt })).toEqual([[], [], [100], []]);
	});

	// contract: EVENT-26
	it("gets it in this run when it reads after the flush, and not again", () => {
		let now: number[] = [];
		const runs = later((w, ctx) => {
			w.flush(ctx, 100);
			now = w.get(ctx);
		});
		expect([now, runs]).toEqual([[100], [[], [], [], []]]);
	});

	// contract: EVENT-26
	it("gets in the next run only what came after its last read", () => {
		const seen: number[][] = [];
		const runs = later((w, ctx) => {
			w.flush(ctx, 100);
			seen.push(w.get(ctx));
			w.flush(ctx, 101);
			w.flush(ctx, 102);
		});
		expect([seen, runs]).toEqual([[[100]], [[], [], [101, 102], []]]);
	});

	// contract: EVENT-26
	it("never gets an own event from after its last read", () => {
		const runs = later((w, ctx) => {
			w.own(ctx, 1);
			w.flush(ctx, 100);
			w.own(ctx, 2);
			w.flush(ctx, 101);
			w.own(ctx, 3);
		});
		expect(runs).toEqual([[], [], [100, 101], []]);
	});

	it("control: with an observer that emits nothing, no own event comes back", () => {
		const runs = later((w, ctx) => {
			w.state.silent = true;
			w.own(ctx, 1);
			w.flush(ctx, 100);
			w.own(ctx, 2);
		});
		expect(runs).toEqual([[], [], [], []]);
	});

	// contract: EVENT-26
	it("gets it with the events of the systems that ran after it, in order", () => {
		const w = world();
		const runs: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => {
			runs.push(w.get(ctx));
			if (runs.length !== 2) return;
			w.own(ctx, 1);
			w.flush(ctx, 100);
			w.own(ctx, 2);
		});
		const other: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => {
			other.push(w.get(ctx));
			if (runs.length === 2) w.own(ctx, 50);
		});
		w.ecs.startup();
		w.update(SHORT, 4);
		expect([runs, other]).toEqual([
			[[], [], [100, 50], []],
			[[], [1, 100, 2], [], []]
		]);
	});

	// contract: EVENT-7
	it("shows no event of the flush in a reader object from before it", () => {
		const held: number[][] = [];
		const runs = later((w, ctx) => {
			const reader = ctx.readEvents(w.K);
			w.flush(ctx, 100);
			held.push([...reader.n]);
			w.own(ctx, 1);
			held.push([...reader.n]);
			w.flush(ctx, 101);
			held.push([...reader.n]);
		});
		expect([held, runs]).toEqual([
			[[], [1], [1]],
			[[], [], [100, 101], []]
		]);
	});

	it("misses it with a warning when a condition held it back for a whole update", () => {
		const w = world();
		const runs: number[][] = [];
		w.system(
			PHASE.UPDATE,
			(ctx) => {
				runs.push(w.get(ctx));
				if (runs.length === 1) w.flush(ctx, 100);
			},
			"gated",
			{ name: "gate", evaluate: () => w.now !== 2 }
		);
		w.ecs.startup();
		for (; w.now < 4;) {
			w.now++;
			w.ecs.update(SHORT);
		}
		expect(runs).toEqual([[], [], []]);
		expect(w.warnings.filter((text) => text.includes("'gated'"))).toHaveLength(DEV ? 1 : 0);
	});

	it("lets a condition of the system or of its set see the event", () => {
		for (const inSet of [false, true]) {
			const w = world();
			let runs = 0;
			const runIf = {
				name: "event",
				evaluate: (ctx: { readEvents: SystemContext["readEvents"] }) =>
					w.now === 1 || ctx.readEvents(w.K).length > 0
			};
			const body = (ctx: SystemContext) => {
				runs++;
				w.own(ctx, 1);
				if (runs < 3) w.flush(ctx, 100);
				w.own(ctx, 2);
			};
			const set = systemSet("gated");
			if (inSet) w.ecs.configureSet(set, { runIf });
			const system = w.ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: body });
			w.ecs.addSystems(PHASE.UPDATE, inSet ? { system, set } : { system, runIf });
			w.ecs.startup();
			const ran = [1, 2, 3, 4, 5].map((now) => {
				w.now = now;
				const before = runs;
				w.ecs.update(SHORT);
				return runs - before;
			});
			expect([inSet, ran]).toEqual([inSet, [1, 1, 1, 0, 0]]);
		}
	});

	it("gets it in a frame that transact runs again", () => {
		const w = world();
		const runs: number[][] = [];
		let bad = false;
		w.system(PHASE.UPDATE, (ctx) => {
			runs.push(w.get(ctx));
			if (runs.length === 1 || bad) w.flush(ctx, 100 + runs.length);
		});
		w.system(PHASE.POST_UPDATE, () => {
			if (bad) throw new Error("bad");
		});
		w.ecs.startup();
		w.ecs.transact(SHORT);
		bad = true;
		expect(() => w.ecs.transact(SHORT)).toThrow("bad");
		expect(() => w.ecs.transact(SHORT)).toThrow("bad");
		bad = false;
		w.ecs.transact(SHORT);
		w.ecs.transact(SHORT);
		expect(runs).toEqual([[], [101], [101], [101], []]);
	});

	// contract: EVENT-15
	it("gets it after a save is loaded", () => {
		const w = world();
		const runs: number[][] = [];
		w.system(PHASE.UPDATE, (ctx) => {
			runs.push(w.get(ctx));
			if (runs.length !== 1) return;
			w.own(ctx, 1);
			w.flush(ctx, 100);
			w.own(ctx, 2);
		});
		w.ecs.startup();
		w.update();
		const save = w.ecs.snapshots.capture();
		w.update();
		w.ecs.snapshots.restore(save);
		expect(w.ecs.snapshots.capture()).toEqual(save);
		w.update(SHORT, 2);
		expect(runs).toEqual([[], [100], [100], []]);
	});

	it("gets it from a startup that it runs in again", () => {
		const w = world();
		const runs: number[][] = [];
		let bad = true;
		w.system(PHASE.STARTUP, (ctx) => {
			runs.push(w.get(ctx));
			if (runs.length === 1) w.flush(ctx, 100);
		});
		w.system(PHASE.UPDATE, (ctx) => void runs.push(w.get(ctx)));
		w.system(PHASE.STARTUP, () => {
			if (bad) throw new Error("bad");
		});
		// The events of a phase that threw are gone with it.
		expect(() => w.ecs.startup()).toThrow("bad");
		bad = false;
		w.ecs.startup();
		w.update();
		expect(runs).toEqual([[], [], []]);
	});
});

describe.each(["archetype", "entity"] as const)("an observer of the grain %s", (granularity) => {
	// contract: EVENT-26
	it("gets an event of its own flush in its next run, one time", () => {
		const w = world();
		const Other = w.ecs.registerComponent({ o: "i32" }, { name: "Other" });
		const other = w.ecs.spawnBundle(Other({ o: 0 }));
		const runs: number[][] = [];
		const onSet = (_: unknown, ctx: SystemContext) => {
			runs.push(w.get(ctx));
			if (runs.length !== 2) return;
			w.own(ctx, 1);
			w.flush(ctx, 100);
			w.own(ctx, 2);
		};
		w.ecs.observe(Other, { access: { exclusive: true }, granularity, onSet } as never);
		w.ecs.startup();
		for (let i = 1; i < 6; i++) {
			w.ecs.setField(other, Other, "o", i);
			w.update();
		}
		expect(runs).toEqual([[], [], [100], [], []]);
	});
});

// contract: EVENT-26
it("each reader gets each event of another one in exactly one run", () => {
	let foreign = 0;
	for (let seed = 1; seed <= 60; seed++) {
		let state = seed;
		const pick = (n: number): number => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return Math.floor((state / 2 ** 32) * n);
		};
		const w = world();
		const Other = w.ecs.registerComponent({ o: "i32" }, { name: "Other" });
		const other = w.ecs.spawnBundle(Other({ o: 0 }));
		let next = 0;
		let bad = false;
		/** The author of each event, and for each reader the events of each run. */
		let authors = new Map<number, string>();
		let got = new Map<string, number[][]>();
		const reader = (name: string) => (ctx: SystemContext) => {
			const objects = [ctx.readEvents(w.K)];
			for (let i = pick(6); i > 0; i--) {
				const act = pick(4);
				const n = next++;
				if (act === 0) objects.push(ctx.readEvents(w.K));
				else {
					authors.set(n, act === 1 ? name : "observer");
					if (act === 1) w.own(ctx, n);
					else w.flush(ctx, n);
				}
			}
			for (const { n } of objects) expect(new Set(n).size).toBe(n.length);
			const all = [...new Set(objects.flatMap(({ n }) => [...n]))];
			got.set(name, [...(got.get(name) ?? []), all]);
		};
		for (const [i, phase] of [PHASE.FIXED_UPDATE, PHASE.UPDATE, PHASE.UPDATE].entries())
			w.system(phase, reader(`system ${i}`), `system ${i}`);
		w.system(PHASE.POST_UPDATE, () => {
			if (bad) throw new Error("bad");
		});
		for (const granularity of ["archetype", "entity"] as const)
			w.ecs.observe(Other, {
				access: { exclusive: true },
				granularity,
				name: granularity,
				onSet: (_: unknown, ctx: SystemContext) => reader(granularity)(ctx)
			} as never);
		w.ecs.startup();
		for (let frame = 0; frame < 12; frame++) {
			const act = pick(5);
			if (act === 0) w.ecs.snapshots.restore(w.ecs.snapshots.capture());
			const kept = { authors: new Map(authors), got: new Map(got) };
			w.ecs.setField(other, Other, "o", frame);
			bad = act === 1;
			try {
				w.ecs.transact(STEP * (1 + pick(2)));
			} catch (error) {
				expect((error as Error).message).toBe("bad");
				({ authors, got } = kept);
			}
		}
		// Each reader runs one more time and does no more, so nothing is on its way.
		const last = next;
		bad = false;
		w.ecs.setField(other, Other, "o", -1);
		w.ecs.update(STEP);
		for (const [name, runs] of got) {
			const counts = new Map<number, number>();
			for (const run of runs) for (const n of run) counts.set(n, (counts.get(n) ?? 0) + 1);
			for (const [n, author] of authors) {
				if (n >= last) continue;
				const count = counts.get(n) ?? 0;
				if (author === name) expect([seed, name, n, count <= 1]).toEqual([seed, name, n, true]);
				else expect([seed, name, n, count]).toEqual([seed, name, n, 1]);
				if (author !== name) foreign++;
			}
		}
	}
	expect(foreign).toBeGreaterThan(1000);
});

describe("a system that registers an observer with yieldExisting", () => {
	type Emit = (w: World, own: SystemContext) => void;
	const yields = (w: World, emit: Emit) => {
		w.ecs.observe(w.T, {
			access: { exclusive: true },
			yieldExisting: true,
			onAdd: (_e, own) => emit(w, own)
		});
	};
	const inside: [string, Emit, number[]][] = [
		["sends", (w, own) => w.own(own, 100), [100]],
		["flushes", (w, own) => w.flush(own, 100), [100]],
		[
			"flushes and then sends",
			(w, own) => {
				w.flush(own, 100);
				w.own(own, 101);
			},
			[100, 101]
		],
		[
			"sends and then flushes",
			(w, own) => {
				w.own(own, 100);
				w.flush(own, 101);
			},
			[100, 101]
		]
	];

	// contract: EVENT-26
	it.each(inside)("gets the events of an observer that %s, one time", (_name, emit, want) => {
		expect(later((w) => yields(w, emit))).toEqual([[], [], want, []]);
	});

	it.each(inside)("gets them in this run when it reads, and it %s", (_name, emit, want) => {
		let now: number[] = [];
		const runs = later((w, ctx) => {
			yields(w, emit);
			now = w.get(ctx);
		});
		expect([now, runs]).toEqual([want, [[], [], [], []]]);
	});

	// contract: EVENT-7
	it.each(inside)("keeps the reader object as it was when it %s", (_name, emit, want) => {
		let held: number[] = [];
		const runs = later((w, ctx) => {
			w.own(ctx, 1);
			const reader = ctx.readEvents(w.K);
			yields(w, emit);
			held = [...reader.n];
		});
		expect([held, runs]).toEqual([[1], [[], [], want, []]]);
	});
});
