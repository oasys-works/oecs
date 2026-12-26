/**
 * A reader calls `ctx.flush()`, and an observer that runs in it writes. The reader hears
 * of that in its next run, and of its own writes from before the flush never.
 */
import { describe, expect, it } from "vitest";
import { runIfNot, systemSet, type SystemContext } from "../../../../index";
import { boom, PHASE, smallWorld, STEP, thrownBy } from "../fixtures/small_world";

type News = "changed()" | "row ticks" | "sparseChanged";
const NEWS: News[] = ["changed()", "row ticks", "sparseChanged"];
const ALWAYS = runIfNot({ name: "never", evaluate: () => false });

/** `target` holds what the reader looks at. The observer of `Q` writes to it. */
function world() {
	const w = smallWorld();
	const { ecs, P, Q, S, all } = w;
	ecs.trackRows(P);
	ecs.trackRows(S);
	const target = ecs.spawnBundle(P({ x: 0 }), S({ s: 0 }));
	const state = { writes: true, fails: false };
	ecs.observe(Q, {
		...all,
		onAdd: (e, ctx) => {
			ctx.commands.despawn(e);
			if (state.fails) boom("observer");
			if (!state.writes) return;
			ctx.setField(target, P, "x", ecs.getField(target, P, "x") + 1);
			ctx.setField(target, S, "s", ecs.getField(target, S, "s") + 1);
		}
	});
	const changed = ecs.query(P).changed(P);
	const rows = ecs.query(P);
	const news = (kind: News, ctx: SystemContext): boolean => {
		let seen = false;
		if (kind === "changed()") changed.forEachArchetype(() => void (seen = true));
		else if (kind === "sparseChanged") seen = ctx.sparseChanged(S, target);
		else
			rows.forEachColumns((cols, count) => {
				const ticks = cols.ticksRead(P);
				for (let i = 0; i < count; i++) seen ||= ticks[i] > cols.since;
			});
		return seen;
	};
	const flush = (ctx: SystemContext) => {
		ctx.commands.spawn(Q({ y: 1 }));
		ctx.flush();
	};
	const write = (ctx: SystemContext) => {
		ctx.setField(target, P, "x", 100);
		ctx.setField(target, S, "s", 100);
	};
	const touch = () => {
		ecs.setField(target, P, "x", -1);
		ecs.setField(target, S, "s", -1);
	};
	touch();
	return { ...w, target, state, news, flush, write, touch };
}

/** What a system hears in five frames. It acts in the second one. */
function heard(
	kind: News,
	act: (w: ReturnType<typeof world>, ctx: SystemContext) => void,
	{ phase = PHASE.UPDATE as string, writes = true, dt = 0, gated = false } = {}
): boolean[] {
	const w = world();
	w.state.writes = writes;
	const seen: boolean[] = [];
	w.on(
		phase as never,
		(ctx) => {
			seen.push(w.news(kind, ctx));
			if (seen.length === 2) act(w, ctx);
		},
		gated ? { runIf: ALWAYS } : {}
	);
	w.ecs.startup();
	for (let i = 0; i < 5; i++) w.ecs.update(dt);
	return seen;
}

const [T, F] = [true, false];

describe.each(NEWS)("%s of a system that flushes", (kind) => {
	// contract: PHASE-8
	it("has the change of an observer in the next run, one time", () => {
		const got = heard(kind, (w, ctx) => w.flush(ctx));
		expect(got).toEqual([T, F, T, F, F]);
	});

	it("has it in a fixed step, and with a condition", () => {
		const act = (w: ReturnType<typeof world>, ctx: SystemContext) => w.flush(ctx);
		expect(heard(kind, act, { phase: PHASE.FIXED_UPDATE, dt: STEP })).toEqual([T, F, T, F, F]);
		expect(heard(kind, act, { gated: true })).toEqual([T, F, T, F, F]);
	});

	// contract: PHASE-8
	it("has it after the second flush of a run too", () => {
		const got = heard(kind, (w, ctx) => {
			w.state.writes = false;
			w.flush(ctx);
			w.state.writes = true;
			w.flush(ctx);
		});
		expect(got).toEqual([T, F, T, F, F]);
	});

	// contract: PHASE-8
	it("never has an own write from before the flush", () => {
		const act = (w: ReturnType<typeof world>, ctx: SystemContext) => {
			w.write(ctx);
			w.flush(ctx);
		};
		expect(heard(kind, act, { writes: false })).toEqual([T, F, F, F, F]);
	});

	// contract: PHASE-8
	it("never has an own write when no observer ran in the flush", () => {
		const got = heard(kind, (w, ctx) => {
			ctx.commands.spawn(w.P({ x: 1 }));
			ctx.flush();
			w.write(ctx);
		});
		// The spawn is no write of the target, and its archetype is another one.
		expect(got).toEqual([T, F, F, F, F]);
	});

	// contract: PHASE-8
	it("has an own write from after the flush at most one time", () => {
		const act = (w: ReturnType<typeof world>, ctx: SystemContext) => {
			w.flush(ctx);
			w.write(ctx);
		};
		expect(heard(kind, act, { writes: false }).slice(3)).toEqual([F, F]);
	});

	it("has it again after a frame that transact put back", () => {
		const w = world();
		const seen: boolean[] = [];
		let bad = false;
		w.on(PHASE.UPDATE, (ctx) => {
			seen.push(w.news(kind, ctx));
			if (seen.length === 2 || bad) w.flush(ctx);
		});
		w.on(PHASE.POST_UPDATE, () => void (bad && boom()));
		w.ecs.startup();
		for (let i = 0; i < 2; i++) w.ecs.update(0);
		bad = true;
		for (let i = 0; i < 2; i++) expect(thrownBy(() => w.ecs.transact(0))).toBe("boom");
		bad = false;
		for (let i = 0; i < 2; i++) w.ecs.transact(0);
		expect(seen).toEqual([T, F, T, T, T, F]);
	});

	it("leaves nothing behind when the flush throws", () => {
		const w = world();
		const seen: boolean[] = [];
		w.on(PHASE.UPDATE, (ctx) => {
			seen.push(w.news(kind, ctx));
			if (seen.length === 2) w.flush(ctx);
		});
		const later: boolean[] = [];
		w.on(PHASE.UPDATE, (ctx) => void later.push(w.news(kind, ctx)));
		w.ecs.startup();
		w.ecs.update(0);
		w.state.fails = true;
		expect(thrownBy(() => w.ecs.update(0))).toBe("observer");
		w.state.fails = false;
		for (let i = 0; i < 2; i++) w.ecs.update(0);
		expect([seen, later]).toEqual([
			[T, F, F, F],
			[T, F, F]
		]);
	});
});

describe.each(NEWS)("%s in a run condition", (kind) => {
	it.each(["the system", "a set"])("of %s has the change of an observer", (where) => {
		const w = world();
		let runs = 0;
		let context!: SystemContext;
		w.on(PHASE.PRE_UPDATE, (ctx) => void (context = ctx));
		// The condition of a system reads with the clock of that system.
		const runIf = { name: "news", reads: [w.P, w.S], evaluate: () => w.news(kind, context) };
		const set = systemSet("gated");
		if (where === "a set") w.ecs.configureSet(set, { runIf });
		const body = (ctx: SystemContext) => {
			runs++;
			if (runs === 2) w.flush(ctx);
			if (runs === 3) w.write(ctx);
		};
		w.on(PHASE.UPDATE, body, where === "a set" ? { set } : { runIf });
		w.ecs.startup();
		const ran = [false, true, false, false, false].map((touch) => {
			const before = runs;
			if (touch) w.touch();
			w.ecs.update(0);
			return runs > before;
		});
		expect(ran.slice(0, 3)).toEqual([T, T, T]);
		// Control: an own write with no flush never opens the condition of the system.
		if (where === "the system") expect(ran.slice(3)).toEqual([F, F]);
	});
});

describe("an observer that flushes", () => {
	// contract: OBSERVER-6
	it.each(["archetype", "entity"] as const)("at the grain %s hears in its next run", (grain) => {
		for (const kind of NEWS) {
			const w = world();
			const Other = w.ecs.registerComponent({ o: "i32" }, { name: "Other" });
			const other = w.ecs.spawnBundle(Other({ o: 0 }));
			const seen: boolean[] = [];
			const onSet = (_: unknown, ctx: SystemContext) => {
				seen.push(w.news(kind, ctx));
				if (seen.length === 2) w.flush(ctx);
				if (seen.length === 4) w.write(ctx);
			};
			if (grain === "entity") w.ecs.observe(Other, { ...w.all, granularity: grain, onSet });
			else w.ecs.observe(Other, { ...w.all, granularity: grain, onSet });
			w.ecs.startup();
			for (let i = 0; i < 6; i++) {
				w.ecs.setField(other, Other, "o", i);
				w.ecs.update(0);
			}
			expect([kind, seen]).toEqual([kind, [T, F, T, F, F, F]]);
		}
	});

	// contract: OBSERVER-9
	it("gets its own archetype again, one time", () => {
		const w = world();
		const runs: number[] = [];
		let frame = 0;
		let flushes = false;
		w.ecs.observe(w.P, {
			...w.all,
			onSet: (_arch, ctx) => {
				runs.push(frame);
				if (flushes) w.flush(ctx);
				else w.write(ctx);
				flushes = false;
			}
		});
		w.ecs.startup();
		for (frame = 0; frame < 7; frame++) {
			if (frame === 2) {
				w.touch();
				flushes = true;
			}
			w.ecs.update(0);
		}
		expect(runs).toEqual([0, 2, 3]);
	});

	it("while a system runs that registers it with yieldExisting tells the system", () => {
		const w = world();
		const seen: boolean[] = [];
		w.on(PHASE.UPDATE, (ctx) => {
			seen.push(w.news("changed()", ctx));
			if (seen.length !== 2) return;
			w.ecs.observe(w.S, { ...w.all, granularity: "entity", onSet: () => {} });
			w.ecs.observe(w.P, {
				...w.all,
				yieldExisting: true,
				onAdd: (_e, own) => w.flush(own)
			});
		});
		w.ecs.startup();
		for (let i = 0; i < 4; i++) w.ecs.update(0);
		expect(seen).toEqual([T, F, T, F]);
	});
});

describe("startup()", () => {
	it("a system there that runs again hears what observers did in its flush", () => {
		const w = world();
		const seen: boolean[] = [];
		let bad = true;
		w.on(PHASE.STARTUP, (ctx) => {
			seen.push(w.news("changed()", ctx));
			if (seen.length === 1) w.flush(ctx);
		});
		w.on(PHASE.STARTUP, () => void (bad && boom()));
		expect(thrownBy(() => w.ecs.startup())).toBe("boom");
		expect(thrownBy(() => w.ecs.startup())).toBe("boom");
		bad = false;
		w.ecs.startup();
		expect(seen).toEqual([T, T, F]);
	});
});

/** Another reader queues a change of the target, and then the reader looks and flushes. */
describe.each(NEWS)("%s of a reader whose flush lands the command of another", (kind) => {
	function queued(flush: (ctx: SystemContext) => void, { gated = false } = {}) {
		const w = world();
		let frame = 0;
		const seen: boolean[] = [];
		w.on(PHASE.UPDATE, (ctx) => {
			if (++frame !== 2) return;
			ctx.commands.add(w.target, w.P, { x: 7 });
			ctx.commands.add(w.target, w.S, { s: 7 });
		});
		w.on(
			PHASE.UPDATE,
			(ctx) => {
				seen.push(w.news(kind, ctx));
				flush(ctx);
			},
			gated ? { runIf: ALWAYS } : {}
		);
		w.ecs.startup();
		for (let i = 0; i < 5; i++) w.ecs.update(0);
		expect(w.ecs.getField(w.target, w.P, "x")).toBe(7);
		return seen;
	}

	it("control: without the flush", () => {
		expect(queued(() => {})).toEqual([T, F, T, F, F]);
	});

	// contract: PHASE-8
	it("has it in the next run, one time", () => {
		expect(queued((ctx) => ctx.flush())).toEqual([T, F, T, F, F]);
		expect(queued((ctx) => ctx.flush(), { gated: true })).toEqual([T, F, T, F, F]);
	});

	it("has it when the run flushes two times", () => {
		const twice = (ctx: SystemContext) => {
			ctx.flush();
			ctx.flush();
		};
		expect(queued(twice)).toEqual([T, F, T, F, F]);
	});

	// contract: PHASE-8
	it("never has its own command when nothing else waited", () => {
		const w = world();
		const seen: boolean[] = [];
		w.on(PHASE.UPDATE, (ctx) => {
			seen.push(w.news(kind, ctx));
			if (seen.length !== 2) return;
			ctx.commands.add(w.target, w.P, { x: 7 });
			ctx.commands.add(w.target, w.S, { s: 7 });
			ctx.flush();
		});
		w.ecs.startup();
		for (let i = 0; i < 4; i++) w.ecs.update(0);
		expect(seen).toEqual([T, F, F, F]);
	});
});

describe("an onSet observer whose flush lands the command of another", () => {
	// contract: OBSERVER-6
	it.each(["archetype", "entity"] as const)("at the grain %s has it in its next run", (grain) => {
		const w = world();
		w.state.writes = false;
		let frame = 0;
		const seen: boolean[] = [];
		const { ecs, S, all, target } = w;
		const other = ecs.spawnBundle(S({ s: 1 }), w.Q({ y: 1 }));
		void other;
		const Go = ecs.registerComponent({ g: "i32" }, { name: "Go" });
		const go = ecs.spawnBundle(Go({ g: 0 }));
		const observe = (onSet: (ctx: SystemContext) => void) =>
			ecs.observe(Go, {
				...all,
				granularity: grain,
				onSet: (_: never, ctx: SystemContext) => onSet(ctx)
			} as never);
		observe((ctx) => void (frame === 2 && ctx.commands.add(target, S, { s: 9 })));
		observe((ctx) => {
			seen.push(ctx.sparseChanged(S, target));
			ctx.flush();
		});
		w.on(PHASE.UPDATE, (ctx) => {
			frame++;
			ctx.setField(go, Go, "g", frame);
		});
		ecs.startup();
		for (let i = 0; i < 5; i++) ecs.update(0);
		expect(seen).toEqual([T, F, T, F, F]);
	});
});

describe("a system that registers an observer with yieldExisting, and then flushes", () => {
	it.each([false, true])(
		"has the command of another, also when the observer flushes: %s",
		(inner) => {
			const w = world();
			const { ecs, P, all, target } = w;
			let frame = 0;
			const seen: boolean[] = [];
			w.on(PHASE.UPDATE, (ctx) => {
				if (++frame === 2) ctx.commands.add(target, P, { x: 7 });
			});
			w.on(PHASE.UPDATE, (ctx) => {
				seen.push(w.news("changed()", ctx));
				if (frame !== 2) return;
				ecs.observe(P, { ...all, yieldExisting: true, onAdd: (_, c) => void (inner && c.flush()) });
				ctx.flush();
			});
			ecs.startup();
			for (let i = 0; i < 4; i++) ecs.update(0);
			expect(seen).toEqual([T, F, T, F]);
		}
	);
});

describe.each(NEWS)("%s of a system that registers an observer with yieldExisting", (kind) => {
	type Act = (w: ReturnType<typeof world>, ctx: SystemContext) => void;
	const run = (yields: Act, after: Act = () => {}, before: Act = () => {}) =>
		heard(kind, (w, ctx) => {
			before(w, ctx);
			w.ecs.observe(w.P, { ...w.all, yieldExisting: true, onAdd: (_, own) => yields(w, own) });
			after(w, ctx);
		});

	// contract: PHASE-8
	it("has what the observer wrote then", () => {
		expect(run((w, own) => w.write(own))).toEqual([T, F, T, F, F]);
	});

	it("has the command of the observer, which its own flush landed", () => {
		const queue: Act = ({ target, P, S }, own) =>
			void own.commands.add(target, P, { x: 7 }).add(target, S, { s: 7 });
		expect(run(queue, (_, ctx) => ctx.flush())).toEqual([T, F, T, F, F]);
	});

	// contract: PHASE-8
	it("never has its own write from before that", () => {
		expect(
			run(
				() => {},
				() => {},
				(w, ctx) => w.write(ctx)
			)
		).toEqual([T, F, F, F, F]);
	});
});
