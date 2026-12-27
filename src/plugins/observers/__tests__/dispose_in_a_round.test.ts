/**
 * `dispose()` and `observe()` called while the observers of a round run. A
 * disposed observer hears nothing more, a new one starts with the next round,
 * and the others hear exactly what they would hear without it.
 */
import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE, type EntityID, type SystemContext } from "../../../index";
import type { ObserverConfig, ObserverHandle } from "../../../core/ecs/observer";
import { observers } from "../index";

function build() {
	const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [observers()] });
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ x: "i32" }, { name: "Q" });
	const R = ecs.registerComponent({ x: "i32" }, { name: "R" });
	const S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
	const ids = [
		ecs.spawnBundle(P({ x: 0 })),
		ecs.spawnBundle(P({ x: 0 }), Q({ x: 0 })),
		ecs.spawnBundle(P({ x: 0 }), Q({ x: 0 }), R({ x: 0 }))
	];
	for (const id of ids) ecs.addComponent(id, S({ x: 0 }));
	let job: ((ctx: SystemContext) => void) | null = null;
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => job?.(ctx) })
	);
	ecs.startup();
	const frame = (work: ((ctx: SystemContext) => void) | null = null) => {
		job = work;
		ecs.update(0);
	};
	return { ecs, P, Q, R, S, ids, frame };
}

type World = ReturnType<typeof build>;
type Hear = (entity: number, ctx: SystemContext) => void;

/** One way for an observer to hear three calls in a round, one for each entity. */
interface Kind {
	observe(w: World, hear: Hear, more?: object): ObserverHandle;
	round(w: World, n: number): void;
}

const structural = (
	hook: "onAdd" | "onRemove" | "onDisable" | "onEnable",
	before: (w: World, id: EntityID) => void,
	queue: (w: World, ctx: SystemContext, id: EntityID) => void
): Kind => ({
	observe: (w, hear, more) =>
		w.ecs.observe(w.P, {
			...more,
			[hook]: (id: EntityID, ctx: SystemContext) => hear(w.ids.indexOf(id), ctx)
		} as ObserverConfig & { onSet?: undefined; granularity?: undefined }),
	round: (w) => {
		for (const id of w.ids) before(w, id);
		w.frame((ctx) => {
			for (const id of w.ids) queue(w, ctx, id);
		});
	}
});

const KINDS: Record<string, Kind> = {
	onAdd: structural(
		"onAdd",
		(w, id) => w.ecs.removeComponent(id, w.P),
		(w, ctx, id) => void ctx.commands.add(id, w.P({ x: 1 }))
	),
	onRemove: structural(
		"onRemove",
		(w, id) => w.ecs.addComponent(id, w.P({ x: 1 })),
		(w, ctx, id) => void ctx.commands.remove(id, w.P)
	),
	onDisable: structural(
		"onDisable",
		(w, id) => w.ecs.enable(id),
		(_w, ctx, id) => void ctx.commands.disable(id)
	),
	onEnable: structural(
		"onEnable",
		(w, id) => w.ecs.disable(id),
		(_w, ctx, id) => void ctx.commands.enable(id)
	),
	"onSet by archetype": {
		observe: (w, hear, more) =>
			w.ecs.observe(w.P, {
				...more,
				onSet: (arch, ctx) => hear(w.ids.indexOf(arch.entityIds[0] as EntityID), ctx)
			}),
		round: (w, n) => w.frame((ctx) => w.ids.forEach((id) => ctx.setField(id, w.P, "x", n)))
	},
	"onSet by entity": {
		observe: (w, hear, more) =>
			w.ecs.observe(w.P, {
				...more,
				granularity: "entity",
				onSet: (id, ctx) => hear(w.ids.indexOf(id), ctx)
			}),
		round: (w, n) => w.frame((ctx) => w.ids.forEach((id) => ctx.setField(id, w.P, "x", n)))
	},
	"onSet of a sparse component": {
		observe: (w, hear, more) =>
			w.ecs.observe(w.S, {
				...more,
				granularity: "entity",
				onSet: (id, ctx) => hear(w.ids.indexOf(id), ctx)
			}),
		round: (w, n) => w.frame((ctx) => w.ids.forEach((id) => ctx.setField(id, w.S, "x", n)))
	}
};

/** Three observers of one component. `act` runs inside each call, after it is logged. */
function three(kind: Kind, act: (call: string, handles: Record<string, ObserverHandle>) => void) {
	const w = build();
	const handles: Record<string, ObserverHandle> = {};
	let log: string[] | null = null;
	for (const name of ["a", "b", "c"]) {
		handles[name] = kind.observe(w, (entity) => {
			if (log === null) return;
			log.push(name + entity);
			act(name + entity, handles);
		});
	}
	w.frame();
	const round = (n: number) => {
		log = [];
		kind.round(w, n);
		const heard = log.join(" ");
		log = null;
		return heard;
	};
	return { w, round, handles, heard: () => (log ?? []).join(" ") };
}

const ALL = "a0 a1 a2 b0 b1 b2 c0 c1 c2";

for (const [name, kind] of Object.entries(KINDS)) {
	describe(`${name}, dispose() during a round`, () => {
		it("control: nobody disposes, and each observer hears each entity in each round", () => {
			const { round } = three(kind, () => {});
			expect([round(1), round(2)]).toEqual([ALL, ALL]);
		});

		// contract: OBSERVER-4
		it.each([
			["b0", "a0 a1 a2 b0 c0 c1 c2"],
			["b1", "a0 a1 a2 b0 b1 c0 c1 c2"],
			["b2", ALL],
			["a0", "a0 b0 b1 b2 c0 c1 c2"],
			["c0", "a0 a1 a2 b0 b1 b2 c0"]
		])("an observer that disposes itself at %s hears nothing after it", (at, first) => {
			const { round } = three(kind, (call, handles) => {
				if (call === at) handles[at[0]].dispose();
			});
			const second = ALL.split(" ").filter((call) => call[0] !== at[0]);
			expect([round(1), round(2)]).toEqual([first, second.join(" ")]);
		});

		// contract: OBSERVER-4
		it("an observer that an earlier one disposes hears nothing in this round", () => {
			const { round } = three(kind, (call, handles) => {
				if (call === "a1") handles.b.dispose();
			});
			expect([round(1), round(2)]).toEqual(["a0 a1 a2 c0 c1 c2", "a0 a1 a2 c0 c1 c2"]);
		});

		it("an observer that a later one disposes has heard this round, and no more", () => {
			const { round } = three(kind, (call, handles) => {
				if (call === "b1") handles.a.dispose();
			});
			expect([round(1), round(2)]).toEqual([ALL, "b0 b1 b2 c0 c1 c2"]);
		});

		it("one callback can dispose every observer", () => {
			const { round } = three(kind, (call, handles) => {
				if (call === "b0") for (const handle of Object.values(handles)) handle.dispose();
			});
			expect([round(1), round(2)]).toEqual(["a0 a1 a2 b0", ""]);
		});

		// contract: OBSERVER-4, OBSERVER-5
		it("an observer that disposes itself and throws takes nothing from the others", () => {
			const { round, heard } = three(kind, (call, handles) => {
				if (call !== "b0") return;
				handles.b.dispose();
				throw new Error("boom");
			});
			expect(() => round(1)).toThrow("boom");
			expect(heard()).toBe("a0 a1 a2 b0 c0 c1 c2");
			expect(round(2)).toBe("a0 a1 a2 c0 c1 c2");
		});
	});

	describe(`${name}, observe() during a round`, () => {
		const join = (more: object, replace: boolean) => {
			const w = build();
			const log: string[] = [];
			let on = false;
			let joined = false;
			const first = kind.observe(w, (entity) => {
				if (!on) return;
				log.push("a" + entity);
				if (joined) return;
				joined = true;
				if (replace) first.dispose();
				kind.observe(w, (other) => log.push("n" + other), more);
			});
			w.frame();
			on = true;
			return [1, 2].map((n) => {
				log.length = 0;
				kind.round(w, n);
				return log.join(" ");
			});
		};

		// contract: OBSERVER-4
		it("a new observer hears the next round first", () => {
			expect(join({}, false)).toEqual(["a0 a1 a2", "a0 a1 a2 n0 n1 n2"]);
		});

		it("so does one that takes the place of a disposed observer", () => {
			expect(join({}, true)).toEqual(["a0", "n0 n1 n2"]);
		});

		if (name === "onAdd")
			it("yieldExisting gives it each entity once, and the next round again", () => {
				expect(join({ yieldExisting: true }, false)).toEqual([
					"a0 n0 n1 n2 a1 a2",
					"a0 a1 a2 n0 n1 n2"
				]);
			});
	});
}

describe("dispose() during a round, across components and callbacks", () => {
	const SETS = ["onSet by archetype", "onSet by entity", "onSet of a sparse component"];

	// contract: OBSERVER-4
	it.each(SETS.flatMap((from) => SETS.map((to) => [from, to])))(
		"%s adds an observer of %s, which waits for the next round",
		(from, to) => {
			const w = build();
			const log: string[] = [];
			let on = false;
			let joined = false;
			KINDS[from].observe(w, () => {
				if (!on || joined) return;
				joined = true;
				KINDS[to].observe(w, (entity) => log.push("n" + entity));
			});
			KINDS[to].observe(w, (entity) => void (on && log.push("o" + entity)));
			w.frame();
			on = true;
			const both = (n: number) =>
				w.frame((ctx) => {
					for (const id of w.ids) {
						ctx.setField(id, w.P, "x", n);
						ctx.setField(id, w.S, "x", n);
					}
				});
			both(1);
			expect([joined, log.join(" ")]).toEqual([true, "o0 o1 o2"]);
			log.length = 0;
			both(2);
			expect(log.join(" ")).toBe("o0 o1 o2 n0 n1 n2");
		}
	);

	it.each([true, false])(
		"a sibling on another component stops, and a third observer there goes on (dispose: %s)",
		(dispose) => {
			const w = build();
			const log: string[] = [];
			let on = false;
			const say = (name: string) => () => void (on && log.push(name));
			w.ecs.observe(w.P, {
				granularity: "entity",
				onSet: () => {
					say("a")();
					if (on && dispose) b.dispose();
				}
			});
			const b = w.ecs.observe(w.Q, { granularity: "entity", onSet: say("b") });
			w.ecs.observe(w.Q, { granularity: "entity", onSet: say("c") });
			w.frame();
			on = true;
			w.frame((ctx) => {
				ctx.setField(w.ids[1], w.P, "x", 1);
				ctx.setField(w.ids[1], w.Q, "x", 1);
			});
			expect(log).toEqual(dispose ? ["a", "c"] : ["a", "b", "c"]);
		}
	);

	// contract: OBSERVER-3
	it.each([
		["remove", true],
		["remove", false],
		["disable", true],
		["disable", false]
	])(
		"an observer that disposes itself in its %s callback loses the next one (%s)",
		(op, dispose) => {
			const w = build();
			const log: string[] = [];
			const leave = (name: string) => () => {
				log.push(name);
				if (dispose) handle.dispose();
			};
			const handle = w.ecs.observe(w.P, {
				onRemove: leave("remove"),
				onAdd: () => void log.push("add"),
				onDisable: leave("disable"),
				onEnable: () => void log.push("enable")
			});
			const [here, there] = w.ids;
			if (op === "remove") w.ecs.removeComponent(there, w.P);
			else w.ecs.disable(there);
			w.frame((ctx) => {
				if (op === "remove") ctx.commands.remove(here, w.P).add(there, w.P({ x: 1 }));
				else ctx.commands.disable(here).enable(there);
			});
			const next = op === "remove" ? "add" : "enable";
			expect(log).toEqual(dispose ? [op] : [op, next]);
		}
	);

	it.each(SETS.flatMap((name) => [true, false].map((dispose) => [name, dispose] as const)))(
		"%s stops when a flush inside its callback disposes it (dispose: %s)",
		(name, dispose) => {
			const w = build();
			const log: string[] = [];
			let on = false;
			const access = { spawns: [[w.R]], reads: [w.P, w.S], writes: [w.R] };
			const set = KINDS[name].observe(
				w,
				(entity, ctx) => {
					if (!on) return;
					log.push("set" + entity);
					ctx.commands.spawn(w.R({ x: 1 }));
					ctx.flush();
				},
				{ access }
			);
			w.ecs.observe(w.R, {
				onAdd: () => {
					log.push("add");
					if (dispose) set.dispose();
				}
			});
			w.frame();
			on = true;
			KINDS[name].round(w, 1);
			expect(log).toEqual(
				dispose ? ["set0", "add"] : ["set0", "add", "set1", "add", "set2", "add"]
			);
		}
	);

	it.each([true, false])(
		"a yieldExisting callback can dispose the observer that is running (dispose: %s)",
		(dispose) => {
			const w = build();
			const log: string[] = [];
			let joined = false;
			const first = w.ecs.observe(w.P, {
				onAdd: (id) => {
					log.push("a" + w.ids.indexOf(id));
					if (joined) return;
					joined = true;
					w.ecs.observe(w.P, {
						yieldExisting: true,
						onAdd: (other) => {
							log.push("n" + w.ids.indexOf(other));
							if (dispose) first.dispose();
						}
					});
				}
			});
			KINDS.onAdd.round(w, 1);
			expect(log.join(" ")).toBe(dispose ? "a0 n0 n1 n2" : "a0 n0 n1 n2 a1 a2");
		}
	);
});
