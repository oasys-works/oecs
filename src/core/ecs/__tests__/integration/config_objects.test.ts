/** SAFE-54: `registerSystem` reads any object, and its functions run with that object as `this`. */

import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, ECSError, SCHEDULE, installHostCommands } from "../../../../index";
import type {
	ComponentDef,
	EntityID,
	Plugin,
	PluginHost,
	SystemConfig,
	SystemContext,
	SystemDescriptor
} from "../../../../index";
import { FrameTraceRecorder } from "../../frame_trace";
import { DEV } from "../../../../dev_flag";

const create = <const P extends readonly Plugin<object>[]>(plugins: P) =>
	ECS.create({ memory: { maxBytes: 4 << 20 }, plugins });

function build() {
	const ecs = create([]);
	const Pos = ecs.registerComponent({ x: "f64" }, { name: "Pos" });
	const Vel = ecs.registerComponent({ vx: "f64" }, { name: "Vel" });
	return { ecs, Pos, Vel };
}

const category = (call: () => unknown): unknown => {
	try {
		call();
	} catch (error) {
		return (error as ECSError).category ?? error;
	}
	return null;
};

interface Counted {
	readonly calls: string[];
}

abstract class Base implements Counted {
	readonly calls: string[] = [];
	get reads(): ComponentDef[] {
		return [];
	}
	get writes(): ComponentDef[] {
		return [];
	}
	fn(_ctx: SystemContext, dt: number): void {
		this.calls.push(`fn ${dt}`);
	}
	onAdded(): void {
		this.calls.push("added");
	}
	onRemoved(): void {
		this.calls.push("removed");
	}
	dispose(): void {
		this.calls.push("dispose");
	}
}

class Inherits extends Base {}

class CallsSuper extends Base {
	override fn(ctx: SystemContext, dt: number): void {
		super.fn(ctx, dt);
	}
}

class Private implements Counted {
	#calls: string[] = [];
	#none: ComponentDef[] = [];
	get reads() {
		return this.#none;
	}
	get writes() {
		return this.#none;
	}
	get calls() {
		return this.#calls;
	}
	fn(_ctx: SystemContext, dt: number) {
		this.#calls.push(`fn ${dt}`);
	}
	onAdded() {
		this.#calls.push("added");
	}
	onRemoved() {
		this.#calls.push("removed");
	}
	dispose() {
		this.#calls.push("dispose");
	}
}

class Arrows implements Counted {
	readonly calls: string[] = [];
	reads = [];
	writes = [];
	fn = (_ctx: SystemContext, dt: number) => void this.calls.push(`fn ${dt}`);
	onAdded = () => void this.calls.push("added");
	onRemoved = () => void this.calls.push("removed");
	dispose = () => void this.calls.push("dispose");
}

const literal = () => ({
	calls: [] as string[],
	reads: [],
	writes: [],
	fn(_ctx: SystemContext, dt: number) {
		this.calls.push(`fn ${dt}`);
	},
	onAdded() {
		this.calls.push("added");
	},
	onRemoved() {
		this.calls.push("removed");
	},
	dispose() {
		this.calls.push("dispose");
	}
});

const shapes: Record<string, () => SystemConfig & Counted> = {
	"control: a class with arrow functions": () => new Arrows(),
	"an object literal with methods": literal,
	"a frozen object literal": () => Object.freeze(literal()),
	"a class that inherits each member": () => new Inherits(),
	"a class that calls super": () => new CallsSuper(),
	"a class with private fields": () => new Private(),
	"an object made from another config": () =>
		Object.assign(Object.create(literal()), { calls: [] }),
	"a proxy of a function that uses this": () => {
		const config = literal();
		return { ...config, fn: new Proxy(config.fn, {}) };
	}
};

describe.each(Object.keys(shapes))("SAFE-54 %s", (name) => {
	// contract: SYSTEM-12
	it("runs fn and the hooks with the config as this", () => {
		const { ecs } = build();
		const config = shapes[name]();
		const system = ecs.registerSystem(config);
		ecs.addSystems(SCHEDULE.UPDATE, system);
		ecs.startup();
		ecs.update(1);
		ecs.update(2);
		ecs.removeSystem(system);
		ecs.update(3);
		expect(config.calls).toEqual(["added", "fn 1", "fn 2", "removed"]);
	});

	// contract: SYSTEM-12
	it("runs the dispose hook", () => {
		const { ecs } = build();
		const config = shapes[name]();
		ecs.registerSystem(config);
		ecs.dispose();
		expect(config.calls).toEqual(["dispose", "removed"]);
	});
});

describe("SAFE-54 this", () => {
	it("a class keeps its own state between runs", () => {
		const { ecs, Pos } = build();
		const e = ecs.spawnBundle(Pos({ x: 0 }));
		class Move {
			reads = [];
			writes = [Pos];
			speed = 2;
			fn(ctx: SystemContext, dt: number) {
				ctx.updateField(e, Pos, "x", (x) => x + this.speed * dt);
			}
		}
		const move = new Move();
		ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem(move));
		ecs.startup();
		ecs.update(1);
		move.speed = 10;
		ecs.update(1);
		expect(ecs.getField(e, Pos, "x")).toBe(12);
	});

	it("two systems of one class don't share state", () => {
		const { ecs } = build();
		const [a, b] = [new Inherits(), new Inherits()];
		ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem(a));
		ecs.addSystems(SCHEDULE.POST_UPDATE, ecs.registerSystem(b));
		ecs.startup();
		ecs.update(1);
		ecs.update(1);
		expect(a.calls).toEqual(["added", "fn 1", "fn 1"]);
		expect(b.calls).toEqual(["added", "fn 1", "fn 1"]);
	});

	// contract: SYSTEM-12
	it("control: a function alone gets no this", () => {
		const { ecs } = build();
		const seen: unknown[] = [];
		const body = function (this: unknown) {
			seen.push(this);
		};
		ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem(body));
		ecs.startup();
		ecs.update(1);
		expect(seen).toEqual([undefined]);
	});

	it("the descriptor keeps the function of the caller", () => {
		const { ecs } = build();
		const config = literal();
		expect(ecs.registerSystem(config).fn).toBe(config.fn);
	});
});

const members = [
	"name",
	"fn",
	"onAdded",
	"onRemoved",
	"dispose",
	"reads",
	"writes",
	"spawns",
	"removes",
	"despawns",
	"transitions",
	"resourceReads",
	"resourceWrites",
	"relationReads",
	"relationWrites",
	"domainReads",
	"domainWrites",
	"queries",
	"exclusive",
	"backendHandle",
	"parallel"
] as const satisfies readonly (keyof SystemConfig)[];

/** A config whose members are getters of a base class. Counts the reads of each. */
function getters(values: SystemConfig): { config: SystemConfig; reads: Record<string, number> } {
	const reads: Record<string, number> = {};
	const proto = {};
	for (const key of members) {
		reads[key] = 0;
		Object.defineProperty(proto, key, {
			get() {
				reads[key]++;
				return values[key];
			}
		});
	}
	return { config: Object.create(Object.create(proto)) as SystemConfig, reads };
}

describe("SAFE-54 each reader of a config sees a getter of a base class", () => {
	const forms: Record<string, (values: SystemConfig) => SystemConfig> = {
		"control: plain object": (values) => values,
		"inherited getters": (values) => getters(values).config
	};

	describe.each(Object.keys(forms))("%s", (form) => {
		const wrap = forms[form];

		it("prewarm", () => {
			const { ecs, Pos, Vel } = build();
			const before = ecs.archetypeCount;
			ecs.registerSystem(
				wrap({
					reads: [],
					writes: [],
					spawns: [[Pos]],
					transitions: [{ whenHas: [Pos], add: [Vel] }],
					fn: () => {}
				})
			);
			ecs.startup();
			expect(ecs.archetypeCount - before).toBe(2);
		});

		it("the name, in the trace and in an error", () => {
			const { ecs } = build();
			const system = ecs.registerSystem(
				wrap({ name: "mover", reads: [], writes: [], fn: () => {} })
			);
			expect(system.name).toBe("mover");
		});

		// contract: SYSTEM-11
		it("the backend", () => {
			const { ecs } = build();
			const ran: unknown[] = [];
			const handle = 7 as unknown as NonNullable<SystemConfig["backendHandle"]>;
			ecs.addSystems(
				SCHEDULE.UPDATE,
				ecs.registerSystem(wrap({ reads: [], writes: [], backendHandle: handle }))
			);
			ecs.attachBackend({ setLayout() {}, run: (h: unknown) => void ran.push(h) } as never);
			ecs.startup();
			ecs.update(1);
			expect(ran).toEqual([handle]);
		});

		it.runIf(DEV)("the access check", () => {
			const { ecs, Pos, Vel } = build();
			const e = ecs.spawnBundle(Pos({ x: 1 }), Vel({ vx: 1 }));
			const got: unknown[] = [];
			const fn = (ctx: SystemContext) => {
				got.push(category(() => ctx.setField(e, Pos, "x", 5)));
				got.push(category(() => ctx.setField(e, Vel, "vx", 5)));
				got.push(category(() => ctx.commands.despawn(e)));
			};
			for (const exclusive of [false, true])
				ecs.addSystems(
					SCHEDULE.UPDATE,
					ecs.registerSystem(wrap({ reads: [Vel], writes: [Pos], exclusive, fn }))
				);
			ecs.startup();
			ecs.update(1);
			const refused = ECS_ERROR.ACCESS_UNDECLARED;
			expect(got).toEqual([null, refused, refused, null, null, null]);
		});

		it.runIf(DEV)("the check of queries", () => {
			const { ecs, Pos } = build();
			const config = wrap({ reads: [], writes: [], queries: [[Pos]], fn: () => {} });
			expect(category(() => ecs.registerSystem(config))).toBe(ECS_ERROR.QUERY_ACCESS_UNDECLARED);
		});
	});

	it.runIf(DEV)("the trace", () => {
		const { ecs } = build();
		const trace = new FrameTraceRecorder();
		ecs.setTrace(trace);
		const { config } = getters({ name: "mover", reads: [], writes: [], fn: () => {} });
		ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem(config));
		ecs.startup();
		ecs.update(1);
		expect(trace.frames().flatMap((f) => f.events)).toContainEqual({
			kind: "system_start",
			system: "mover",
			phase: SCHEDULE.UPDATE
		});
	});

	// contract: SYSTEM-11
	it("reads each getter one time, at registration", () => {
		const ecs = create([]);
		const Pos = ecs.registerComponent({ x: "f64" });
		const { config, reads } = getters({
			reads: [],
			writes: [Pos],
			queries: [[Pos]],
			spawns: [[Pos]],
			fn: () => {},
			onAdded: () => {},
			onRemoved: () => {},
			dispose: () => {}
		});
		const once = Object.fromEntries(members.map((key) => [key, 1]));
		const system = ecs.registerSystem(config);
		expect(reads).toEqual(once);
		ecs.addSystems(SCHEDULE.UPDATE, system);
		ecs.startup();
		ecs.update(1);
		ecs.removeSystem(system);
		ecs.dispose();
		expect(reads).toEqual(once);
	});

	it("doesn't read a getter that isn't a member of a config", () => {
		const { ecs } = build();
		class Follow extends Base {
			target: { x: number } | null = null;
			get x(): number {
				return this.target!.x;
			}
		}
		const literalWithHelper = {
			reads: [],
			writes: [],
			target: null as { x: number } | null,
			get x(): number {
				return this.target!.x;
			},
			fn() {}
		};
		expect(category(() => ecs.registerSystem(new Follow()))).toBe(null);
		expect(category(() => ecs.registerSystem(literalWithHelper))).toBe(null);
	});

	it("a class may have fields that the engine uses in other objects", () => {
		const { ecs } = build();
		class Named extends Base {
			system = "physics";
			id = 99;
			routePlan = {};
		}
		const config = new Named();
		const before = ecs.registerSystem(() => {});
		const system: SystemDescriptor = ecs.registerSystem(config);
		expect(system.id).toBe((before.id as number) + 1);
		expect(system.routePlan).toBe(undefined);
		ecs.addSystems(SCHEDULE.UPDATE, system);
		ecs.startup();
		ecs.update(1);
		expect(config.calls).toEqual(["added", "fn 1"]);
	});
});

/** A plugin that sees every config which `registerSystem` takes. */
function route(plan: (config: SystemConfig) => object | undefined): Plugin<{}> {
	return {
		name: "route",
		install(host: PluginHost) {
			host.installRoute({ plan });
			return {};
		}
	};
}

describe("SAFE-54 a route of another package", () => {
	class Gpu extends Base {
		#kernel = "blur";
		get kernel(): string {
			return this.#kernel;
		}
	}

	// contract: PLUGIN-5
	it("sees the object of the caller, with its own members", () => {
		const seen: unknown[] = [];
		const kernels: string[] = [];
		const ecs = create([
			route((config) => {
				seen.push(config);
				kernels.push((config as unknown as Gpu).kernel);
				return undefined;
			})
		]);
		const config = new Gpu();
		ecs.registerSystem(config);
		expect(seen[0]).toBe(config);
		expect(kernels).toEqual(["blur"]);
	});
});

describe("SAFE-54 the same cause in the host queue", () => {
	function queued() {
		const w = build();
		const queue = installHostCommands(w.ecs);
		w.ecs.startup();
		return { ...w, queue };
	}

	// contract: COMMAND-5
	it("a spawn command keeps an inherited onSpawned and its this", () => {
		const { ecs, Pos, queue } = queued();
		class Spawn {
			readonly kind = "spawn";
			id: EntityID | undefined;
			readonly components = [{ def: Pos as ComponentDef, values: { x: 3 } }];
			onSpawned(id: EntityID) {
				this.id = id;
			}
		}
		const command = new Spawn();
		queue.push(command);
		ecs.update(1);
		expect(ecs.getField(command.id!, Pos, "x")).toBe(3);
	});

	// contract: COMMAND-5
	it("an add command keeps inherited members", () => {
		const { ecs, Pos, queue } = queued();
		const e = ecs.spawn();
		class Add {
			get kind() {
				return "add_component" as const;
			}
			get eid() {
				return e;
			}
			get def() {
				return Pos as ComponentDef;
			}
			get values() {
				return { x: 4 };
			}
		}
		queue.push(new Add());
		ecs.update(1);
		expect(ecs.getField(e, Pos, "x")).toBe(4);
	});

	it("control: plain commands", () => {
		const { ecs, Pos, queue } = queued();
		const ids: EntityID[] = [];
		const components = [{ def: Pos as ComponentDef, values: { x: 5 } }];
		queue.push({ kind: "spawn", components, onSpawned: (id) => void ids.push(id) });
		ecs.update(1);
		expect(ecs.getField(ids[0], Pos, "x")).toBe(5);
	});
});

describe("SAFE-54 the same cause in a plugin surface", () => {
	class Counter {
		#secret = 40;
		n = 0;
		add() {
			this.n++;
			this.#secret++;
			return this.#secret;
		}
		get double() {
			return this.n * 2;
		}
	}
	class Child extends Counter {
		reset() {
			this.n = 0;
		}
	}
	const plugin = <X extends object>(surface: X, name = "counter"): Plugin<X> => ({
		name,
		install: () => surface
	});

	// contract: PLUGIN-2
	it("a class instance gives the world its methods, getters and state", () => {
		const surface = new Child();
		const ecs = create([plugin(surface)]);
		expect(ecs.add()).toBe(41);
		expect([ecs.n, ecs.double, surface.n]).toEqual([1, 2, 1]);
		ecs.n = 5;
		expect([ecs.double, surface.n]).toEqual([10, 5]);
		ecs.reset();
		expect([ecs.n, ecs.double]).toEqual([0, 0]);
		expect(ecs.constructor).toBe(ECS);
	});

	it("control: a record gives the world its members", () => {
		const ecs = create([plugin({ hello: () => "hi", box: { n: 1 } })]);
		expect([ecs.hello(), ecs.box.n]).toEqual(["hi", 1]);
	});

	// contract: PLUGIN-2
	it("control: a record of another realm, and one with no prototype", () => {
		const other = runInNewContext("({ hello: () => 'hi' })") as { hello(): string };
		const bare = Object.assign(Object.create(null) as object, { bye: () => "bye" });
		const ecs = create([plugin(other), plugin(bare, "bare")]);
		expect([ecs.hello(), ecs.bye()]).toEqual(["hi", "bye"]);
	});

	// contract: PLUGIN-3
	it.runIf(DEV)("an inherited method may not replace a method of the world", () => {
		class Bad {
			spawn() {}
		}
		expect(category(() => create([plugin(new Bad() as object)]))).toBe(
			ECS_ERROR.PLUGIN_SURFACE_COLLISION
		);
	});
});
