/** TIME-7, SAFE-140 and SAFE-143: `removeSystem` takes effect at once, and each hook runs once. */

import { describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, ECSError, SCHEDULE, systemSet } from "../../../../index";
import type {
	BackendSystemHandle,
	Plugin,
	PluginHost,
	RouteControl,
	SystemConfig,
	SystemContext,
	SystemDescriptor
} from "../../../../index";
import { observers } from "../../../../plugins/observers";
import { DEV } from "../../../../dev_flag";

const { UPDATE, POST_UPDATE, FIXED_UPDATE, STARTUP, POST_STARTUP } = SCHEDULE;

function build() {
	let control!: RouteControl;
	const route: Plugin<{}> = {
		name: "route",
		install(host: PluginHost) {
			control = host.installRoute({
				plan: (config) => (config.name === "routed" ? { name: config.name } : undefined)
			});
			return {};
		}
	};
	const ecs = ECS.create({
		memory: { maxBytes: 4 << 20 },
		fixedTimestep: 1,
		plugins: [observers(), route]
	});
	const log: string[] = [];
	const system = (name: string, config: Partial<SystemConfig> = {}) =>
		ecs.registerSystem({
			name,
			reads: [],
			writes: [],
			exclusive: true,
			fn: () => void log.push(name),
			onRemoved: () => void log.push(`${name} removed`),
			...config
		});
	const frame = (dt = 0) => {
		log.length = 0;
		ecs.update(dt);
		return log.slice();
	};
	return { ecs, log, system, frame, route: () => control };
}
type World = ReturnType<typeof build>;

const thrown = (call: () => unknown): unknown => {
	try {
		call();
	} catch (error) {
		return error;
	}
	return null;
};
const category = (call: () => unknown): unknown => (thrown(call) as ECSError | null)?.category;

/** A system that removes what `target` gives, the first time it runs. */
function remover(w: World, target: () => SystemDescriptor, extra?: () => void): SystemDescriptor {
	let done = false;
	return w.system("remover", {
		fn() {
			w.log.push("remover");
			if (done) return;
			done = true;
			w.ecs.removeSystem(target());
			extra?.();
		}
	});
}

describe("TIME-7 a system that an earlier one removes", () => {
	// contract: SYSTEM-4
	it.each([UPDATE, FIXED_UPDATE])("does not run again in %s", (phase) => {
		const w = build();
		const gone = w.system("gone");
		w.ecs.addSystems(
			phase,
			w.system("first"),
			remover(w, () => gone),
			gone,
			w.system("last")
		);
		w.ecs.startup();
		const once = ["first", "remover", "last"];
		const steps = phase === UPDATE ? [] : [...once, ...once];
		expect(w.frame(3)).toEqual(["first", "remover", "gone removed", "last", ...steps]);
		expect(w.frame(1)).toEqual(once);
	});

	it.each([STARTUP, POST_STARTUP])("does not run in %s", (phase) => {
		const w = build();
		const gone = w.system("gone");
		w.ecs.addSystems(
			STARTUP,
			remover(w, () => gone)
		);
		w.ecs.addSystems(phase, gone, w.system("last"));
		w.ecs.startup();
		expect(w.log).toEqual(["remover", "gone removed", "last"]);
	});

	it("does not run in a later phase, or when several go", () => {
		const w = build();
		const [a, b, c] = [w.system("a"), w.system("b"), w.system("c")];
		w.ecs.addSystems(
			UPDATE,
			remover(
				w,
				() => a,
				() => w.ecs.removeSystem(b).removeSystem(c)
			),
			a,
			w.system("kept"),
			b
		);
		w.ecs.addSystems(POST_UPDATE, c);
		w.ecs.startup();
		expect(w.frame()).toEqual(["remover", "a removed", "b removed", "c removed", "kept"]);
	});

	it("does not run when another system takes its place", () => {
		const w = build();
		const gone = w.system("gone");
		w.ecs.addSystems(
			UPDATE,
			remover(
				w,
				() => gone,
				() => w.ecs.addSystems(UPDATE, w.system("late"))
			),
			gone,
			w.system("last")
		);
		w.ecs.startup();
		expect(w.frame()).toEqual(["remover", "gone removed", "last"]);
		expect(w.frame()).toEqual(["remover", "last", "late"]);
	});

	it("does not run its backend pass", () => {
		const w = build();
		const pass = (name: string) =>
			w.system(name, { fn: undefined, backendHandle: name as unknown as BackendSystemHandle });
		const gone = pass("gone");
		w.ecs.attachBackend({
			setLayout() {},
			run: (handle: unknown) => void w.log.push(`pass ${String(handle)}`)
		} as never);
		w.ecs.addSystems(
			UPDATE,
			remover(w, () => gone),
			gone,
			pass("kept")
		);
		w.ecs.startup();
		expect(w.frame()).toEqual(["remover", "gone removed", "pass kept"]);
	});

	it("does not run through a route", () => {
		const w = build();
		const gone = w.system("routed");
		w.route().route({ run: () => (w.log.push("route"), true) });
		w.ecs.addSystems(
			UPDATE,
			remover(w, () => gone),
			gone
		);
		w.ecs.startup();
		expect(w.frame()).toEqual(["remover", "routed removed"]);
	});

	it("does not run when an observer in a flush removes it", () => {
		const w = build();
		const { ecs } = w;
		const P = ecs.registerComponent({ x: "i32" });
		const [here, later] = [w.system("here"), w.system("later")];
		let next = [here];
		ecs.observe(P, { onAdd: () => void ecs.removeSystem(next.pop()!) });
		const spawn = (flush: boolean) => (ctx: SystemContext) => {
			w.log.push("spawn");
			if (next.length === 0) return;
			ctx.commands.spawn(P({ x: 1 }));
			if (flush) ctx.flush();
		};
		ecs.addSystems(UPDATE, w.system("spawn", { fn: spawn(true) }), here);
		ecs.addSystems(POST_UPDATE, later);
		ecs.startup();
		expect(w.frame()).toEqual(["spawn", "here removed", "later"]);
		next = [later];
		expect(w.frame()).toEqual(["spawn", "later removed"]);
	});

	// contract: SYSTEM-4
	it.each(["its own condition", "the condition of its set", "the condition of another system"])(
		"does not run when %s removes it",
		(where) => {
			const w = build();
			const gone = w.system("gone");
			let left = 1;
			const runIf = {
				name: "removes",
				evaluate() {
					if (left-- > 0) w.ecs.removeSystem(gone);
					return true;
				}
			};
			const set = systemSet("set");
			if (where === "the condition of its set") w.ecs.configureSet(set, { runIf });
			w.ecs.addSystems(
				UPDATE,
				{
					system: w.system("other"),
					...(where === "the condition of another system" ? { runIf } : {})
				},
				{
					system: gone,
					...(where === "its own condition" ? { runIf } : {}),
					...(where === "the condition of its set" ? { set } : {})
				},
				{ system: w.system("last"), ...(where === "the condition of its set" ? { set } : {}) }
			);
			w.ecs.startup();
			expect(w.frame().filter((entry) => entry !== "gone removed")).toEqual(["other", "last"]);
			expect(w.frame()).toEqual(["other", "last"]);
		}
	);

	it("and its condition is not asked again", () => {
		const w = build();
		const gone = w.system("gone");
		let asked = 0;
		w.ecs.addSystems(
			UPDATE,
			remover(w, () => gone),
			{ system: gone, runIf: { name: "asks", evaluate: () => ++asked > 0 } }
		);
		w.ecs.startup();
		w.frame();
		expect(asked).toBe(0);
	});

	// contract: SYSTEM-4
	it("does not run after ecs.dispose() in the same phase", () => {
		const w = build();
		const end = w.system("end", { fn: () => w.ecs.dispose(), onRemoved: undefined });
		w.ecs.addSystems(UPDATE, end, w.system("gone"));
		w.ecs.startup();
		expect(w.frame()).toEqual(["gone removed"]);
	});
});

describe("TIME-7 controls", () => {
	it("a system that removes itself ends its run, and is gone", () => {
		const w = build();
		const once: SystemDescriptor = w.system("once", {
			fn() {
				w.ecs.removeSystem(once);
				w.log.push("rest of once");
			}
		});
		w.ecs.addSystems(FIXED_UPDATE, once, w.system("last"));
		w.ecs.startup();
		expect(w.frame(2)).toEqual(["once removed", "rest of once", "last", "last"]);
	});

	// contract: SYSTEM-4
	it("a system that is added in the phase waits for the next one", () => {
		const w = build();
		let added = false;
		const adder = w.system("adder", {
			fn() {
				w.log.push("adder");
				if (!added) w.ecs.addSystems(UPDATE, w.system("late"));
				added = true;
			}
		});
		w.ecs.addSystems(UPDATE, adder, w.system("last"));
		w.ecs.startup();
		expect(w.frame()).toEqual(["adder", "last"]);
		expect(w.frame()).toEqual(["adder", "last", "late"]);
	});

	it("the others of a set keep their clock when one goes", () => {
		const run = (removes: boolean) => {
			const w = build();
			const { ecs } = w;
			const P = ecs.registerComponent({ x: "i32" });
			const e = ecs.spawnBundle(P({ x: 0 }));
			const set = systemSet("set");
			const changed = ecs.query(P).changed(P);
			ecs.configureSet(set, {
				runIf: {
					name: "changed",
					evaluate() {
						let some = false;
						changed.forEachArchetype(() => (some = true));
						return some;
					}
				}
			});
			const gone = w.system("gone");
			const runs: number[] = [];
			let at = 0;
			ecs.addSystems(
				UPDATE,
				w.system("remover", {
					fn: () => void (removes && at === 1 && ecs.removeSystem(gone))
				}),
				{ system: gone, set },
				{ system: w.system("kept", { fn: () => void runs.push(at) }), set }
			);
			ecs.startup();
			for (; at < 6; at++) {
				if (at === 1 || at === 4) ecs.setField(e, P, "x", at);
				w.frame();
			}
			return runs;
		};
		expect(run(false)).toEqual([0, 1, 4]);
		expect(run(true)).toEqual([0, 1, 4]);
	});
});

describe("SAFE-140 a hook that removes a system", () => {
	it("control: runs once", () => {
		const w = build();
		const a = w.system("a");
		w.ecs.removeSystem(a);
		w.ecs.dispose();
		expect(w.log).toEqual(["a removed"]);
	});

	// contract: WORLD-5
	it("onRemoved that removes its own system runs once, and dev names the mistake", () => {
		const w = build();
		const seen: unknown[] = [];
		const a: SystemDescriptor = w.system("a", {
			onRemoved() {
				w.log.push("a removed");
				if (w.log.length > 5) throw new Error("runs without end");
				seen.push(category(() => w.ecs.removeSystem(a)));
			}
		});
		w.ecs.addSystems(UPDATE, a);
		w.ecs.startup();
		w.ecs.removeSystem(a);
		expect(w.log).toEqual(["a removed"]);
		expect(seen).toEqual([DEV ? ECS_ERROR.SYSTEM_NOT_REGISTERED : undefined]);
		expect(w.ecs.systemCount).toBe(0);
	});

	// contract: WORLD-5
	it("two systems that remove each other run each hook once", () => {
		const w = build();
		const pair: SystemDescriptor[] = [0, 1].map((i) =>
			w.system(`s${i}`, {
				onRemoved() {
					w.log.push(`s${i} removed`);
					if (w.log.length > 5) throw new Error("runs without end");
					thrown(() => w.ecs.removeSystem(pair[1 - i]));
				}
			})
		);
		w.ecs.removeSystem(pair[0]);
		expect(w.log).toEqual(["s0 removed", "s1 removed"]);
		expect(w.ecs.systemCount).toBe(0);
	});

	// contract: WORLD-5
	it("the hook sees a world without its system", () => {
		const w = build();
		const other = w.system("other");
		let count = -1;
		let refused: unknown;
		const a: SystemDescriptor = w.system("a", {
			onRemoved() {
				count = w.ecs.systemCount;
				if (DEV) refused = category(() => w.ecs.addSystems(UPDATE, a));
				w.ecs.addSystems(UPDATE, other);
			}
		});
		w.ecs.addSystems(UPDATE, a);
		w.ecs.startup();
		w.ecs.removeSystem(a);
		expect(count).toBe(1);
		if (DEV) expect(refused).toBe(ECS_ERROR.SYSTEM_NOT_REGISTERED);
		expect(w.frame()).toEqual(["other"]);
	});

	// contract: WORLD-5
	it("a hook that throws reports it, and the system is gone all the same", () => {
		const w = build();
		const fault = new Error("socket");
		let runs = 0;
		const a = w.system("a", {
			onRemoved() {
				runs++;
				throw fault;
			}
		});
		w.ecs.addSystems(UPDATE, a, w.system("kept"));
		w.ecs.startup();
		expect(thrown(() => w.ecs.removeSystem(a))).toBe(fault);
		expect(w.ecs.systemCount).toBe(1);
		expect(w.frame()).toEqual(["kept"]);
		const again = category(() => w.ecs.removeSystem(a));
		expect(again).toBe(DEV ? ECS_ERROR.SYSTEM_NOT_REGISTERED : undefined);
		w.ecs.dispose();
		expect(runs).toBe(1);
	});
});

describe("SAFE-140 ecs.dispose()", () => {
	const hooked = (w: World, name: string, hook: "dispose" | "onRemoved", target: () => unknown) =>
		w.system(name, {
			dispose() {
				w.log.push(`${name} dispose`);
				if (hook === "dispose") target();
			},
			onRemoved() {
				w.log.push(`${name} removed`);
				if (hook === "onRemoved") target();
			}
		});

	it("control: runs dispose and then onRemoved of each system", () => {
		const w = build();
		hooked(w, "a", "dispose", () => {});
		hooked(w, "b", "dispose", () => {});
		w.ecs.dispose();
		w.ecs.dispose();
		expect(w.log).toEqual(["a dispose", "a removed", "b dispose", "b removed"]);
	});

	for (const hook of ["dispose", "onRemoved"] as const) {
		// contract: WORLD-6
		it.each([0, 1, 2])(`runs each hook at most once when ${hook} of b removes system %s`, (at) => {
			const w = build();
			const all: SystemDescriptor[] = [];
			all.push(hooked(w, "a", hook, () => {}));
			all.push(hooked(w, "b", hook, () => w.ecs.removeSystem(all[at])));
			all.push(hooked(w, "c", hook, () => {}));
			w.ecs.dispose();
			expect(new Set(w.log).size).toBe(w.log.length);
			expect(w.log.filter((entry) => entry.endsWith("removed")).length).toBe(3);
			expect(w.ecs.systemCount).toBe(0);
		});
	}

	it("runs no hook again when onRemoved disposes the world", () => {
		const w = build();
		const a = hooked(w, "a", "onRemoved", () => w.ecs.dispose());
		hooked(w, "b", "onRemoved", () => w.ecs.dispose());
		w.ecs.removeSystem(a);
		expect(w.log).toEqual(["a removed", "b dispose", "b removed"]);
	});

	it("a hook that throws does not run again", () => {
		const w = build();
		const fault = new Error("socket");
		const a = hooked(w, "a", "onRemoved", () => {
			throw fault;
		});
		expect(thrown(() => w.ecs.dispose())).toBe(fault);
		thrown(() => w.ecs.removeSystem(a));
		thrown(() => w.ecs.dispose());
		expect(w.log).toEqual(["a dispose", "a removed"]);
	});
});

describe("SAFE-143 a hook that throws in ecs.dispose()", () => {
	const ALL = ["a dispose", "a removed", "b dispose", "b removed", "c dispose", "c removed"];

	/** Three systems. Each hook that `faults` names throws its error. */
	const world = (faults: Record<string, Error>) => {
		const w = build();
		const hook = (entry: string) => () => {
			w.log.push(entry);
			if (faults[entry] !== undefined) throw faults[entry];
		};
		const all = ["a", "b", "c"].map((name) =>
			w.system(name, { dispose: hook(`${name} dispose`), onRemoved: hook(`${name} removed`) })
		);
		return { ...w, all };
	};

	// contract: WORLD-6
	it.each(ALL)("%s takes no other hook away, and the caller gets the error", (entry) => {
		const fault = new Error(entry);
		const w = world({ [entry]: fault });
		expect(thrown(() => w.ecs.dispose())).toBe(fault);
		expect(w.log).toEqual(ALL);
		expect(w.ecs.systemCount).toBe(0);
		w.ecs.dispose();
		expect(w.log).toEqual(ALL);
	});

	// contract: WORLD-6
	it("gives the first error when several throw", () => {
		const first = new Error("first");
		const w = world({
			"a removed": first,
			"b dispose": new Error("b"),
			"c removed": new Error("c")
		});
		expect(thrown(() => w.ecs.dispose())).toBe(first);
		expect(w.log).toEqual(ALL);
	});

	// contract: WORLD-6
	it("of a plugin takes nothing from the other plugins and the systems", () => {
		const log: string[] = [];
		const fault = new Error("plugin");
		const plugin = (name: string, throws: boolean): Plugin<{}> => ({
			name,
			install(host: PluginHost) {
				host.onDispose(() => {
					log.push(name);
					if (throws) throw fault;
				});
				return {};
			}
		});
		const ecs = ECS.create({
			memory: { maxBytes: 4 << 20 },
			plugins: [plugin("p", true), plugin("q", false)]
		});
		ecs.registerSystem({ reads: [], writes: [], fn() {}, dispose: () => void log.push("system") });
		expect(thrown(() => ecs.dispose())).toBe(fault);
		expect(log).toEqual(["p", "q", "system"]);
	});

	// contract: WORLD-6
	it("runs the hook of a plugin once, also when a hook disposes the world again", () => {
		const log: string[] = [];
		const ecs = ECS.create({
			memory: { maxBytes: 4 << 20 },
			plugins: [
				{
					name: "p",
					install(host: PluginHost) {
						host.onDispose(() => void log.push("p"));
						return {};
					}
				}
			]
		});
		ecs.registerSystem({
			reads: [],
			writes: [],
			fn() {},
			onRemoved() {
				log.push("removed");
				ecs.dispose();
			}
		});
		ecs.dispose();
		ecs.dispose();
		expect(log).toEqual(["p", "removed"]);
	});

	it("inside a phase still ends the phase", () => {
		const fault = new Error("socket");
		const w = world({ "a dispose": fault });
		let caught: unknown;
		const first = w.system("first", { fn: () => void (caught = thrown(() => w.ecs.dispose())) });
		w.ecs.addSystems(UPDATE, first, ...w.all);
		w.ecs.startup();
		w.ecs.update(0);
		expect(caught).toBe(fault);
		expect(w.log).toEqual([...ALL, "first removed"]);
	});
});
