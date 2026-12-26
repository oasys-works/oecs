/**
 * `observe()` takes any object as its config. A member can be its own, inherited
 * or a getter, and each callback runs with the config as `this`.
 */
import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE, type EntityID, type SystemContext } from "../../../index";
import type { ArchetypeView } from "../../../core/ecs/archetype_types";
import type { ObserverConfig } from "../../../core/ecs/observer";
import { observers } from "../index";

function build() {
	const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [observers()] });
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ x: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
	const e = ecs.spawnBundle(P({ x: 1 }), Q({ x: 0 }));
	ecs.addComponent(e, S({ x: 1 }));
	let job: ((ctx: SystemContext) => void) | null = null;
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => job?.(ctx) })
	);
	const frame = (work: ((ctx: SystemContext) => void) | null) => {
		job = work;
		ecs.update(0);
	};
	return { ecs, P, Q, S, e, frame };
}

/** Starts the world and gives the work that fires each hook of an observer of `P`. */
function jobs({ ecs, P, frame }: ReturnType<typeof build>) {
	let e!: EntityID;
	const steps: ((ctx: SystemContext) => void)[] = [
		(ctx) => void (e = ctx.commands.spawn(P({ x: 1 }))),
		(ctx) => void ctx.commands.remove(e, P),
		(ctx) => void ctx.commands.disable(e),
		(ctx) => void ctx.commands.enable(e),
		(ctx) => ctx.setField(e, P, "x", 9)
	];
	ecs.startup();
	frame(null);
	return steps;
}

/** The same config in each form. `log` is a field, and the hooks reach it by `this`. */
const FORMS: Record<string, (granularity?: "entity") => ObserverConfig & { log: string[] }> = {
	"control: closures": (granularity) => {
		const log: string[] = [];
		return {
			log,
			granularity: granularity as "entity",
			onAdd: () => void log.push("onAdd"),
			onRemove: () => void log.push("onRemove"),
			onDisable: () => void log.push("onDisable"),
			onEnable: () => void log.push("onEnable"),
			onSet: () => void log.push("onSet")
		};
	},
	"an object with methods": (granularity) => ({
		log: [] as string[],
		granularity: granularity as "entity",
		onAdd() {
			(this as { log: string[] }).log.push("onAdd");
		},
		onRemove() {
			(this as { log: string[] }).log.push("onRemove");
		},
		onDisable() {
			(this as { log: string[] }).log.push("onDisable");
		},
		onEnable() {
			(this as { log: string[] }).log.push("onEnable");
		},
		onSet() {
			(this as { log: string[] }).log.push("onSet");
		}
	}),
	"a class with methods, some from its base": (granularity) => new Child(granularity),
	"a class with getters": (granularity) => new Getters(granularity)
};

class Base {
	log: string[] = [];
	granularity: "entity";
	constructor(granularity?: "entity") {
		this.granularity = granularity as "entity";
	}
	onAdd() {
		this.log.push("onAdd");
	}
	onRemove() {
		this.log.push("onRemove");
	}
	onSet() {
		this.log.push("onSet");
	}
}
class Child extends Base {
	onDisable() {
		this.log.push("onDisable");
	}
	onEnable() {
		this.log.push("onEnable");
	}
}
class Getters {
	log: string[] = [];
	private readonly _granularity: "entity";
	constructor(granularity?: "entity") {
		this._granularity = granularity as "entity";
	}
	get granularity() {
		return this._granularity;
	}
	private _hook(name: string) {
		return function (this: Getters) {
			this.log.push(name);
		};
	}
	get onAdd() {
		return this._hook("onAdd");
	}
	get onRemove() {
		return this._hook("onRemove");
	}
	get onDisable() {
		return this._hook("onDisable");
	}
	get onEnable() {
		return this._hook("onEnable");
	}
	get onSet() {
		return this._hook("onSet");
	}
}

describe.each(Object.entries(FORMS))("%s", (_name, form) => {
	// contract: OBSERVER-11, OBSERVER-12
	it.each([undefined, "entity"] as const)("runs each hook with its config (grain: %s)", (grain) => {
		const w = build();
		const config = form(grain);
		w.ecs.observe(w.P, config as never);
		const [add, remove, disable, enable, set] = jobs(w);
		const heard = (step: (ctx: SystemContext) => void) => {
			config.log.length = 0;
			w.frame(step);
			return config.log.filter((name) => name !== "onSet" || step === set);
		};
		expect([heard(add), heard(set), heard(disable), heard(enable), heard(remove)]).toEqual([
			["onAdd"],
			["onSet"],
			["onDisable"],
			["onEnable"],
			["onRemove"]
		]);
	});

	// contract: OBSERVER-12
	it("yieldExisting runs onAdd with its config", () => {
		const { ecs, P } = build();
		const config = Object.assign(form(), { yieldExisting: true });
		ecs.observe(P, config as never);
		expect(config.log).toEqual(["onAdd"]);
	});

	// contract: OBSERVER-12
	it("a sparse component runs onSet with its config", () => {
		const w = build();
		const { log, onSet } = form();
		const config = { log, onSet, granularity: "entity" as const };
		w.ecs.observe(w.S, config as never);
		w.ecs.startup();
		w.frame((ctx) => ctx.setField(w.e, w.S, "x", 2));
		expect(log).toEqual(["onSet"]);
	});
});

describe("the access of an observer", () => {
	type Access = NonNullable<ObserverConfig["access"]>;
	const ACCESS: Record<string, (w: ReturnType<typeof build>) => Access> = {
		"control: its own members": ({ P, Q }) => ({ reads: [P], writes: [Q], despawns: true }),
		inherited: ({ P, Q }) => Object.create({ reads: [P], writes: [Q], despawns: true }) as Access,
		getters: ({ P, Q }) =>
			new (class {
				get reads() {
					return [P];
				}
				get writes() {
					return [Q];
				}
				get despawns() {
					return true;
				}
			})(),
		"control: exclusive": () => ({ exclusive: true }) as Access,
		"exclusive, inherited": () => Object.create({ exclusive: true }) as Access,
		"undefined for what it doesn't use": ({ P, Q }) =>
			({
				reads: [P],
				writes: [Q],
				despawns: true,
				spawns: undefined,
				removes: undefined,
				transitions: undefined,
				resourceReads: undefined
			}) as unknown as Access
	};

	// contract: OBSERVER-11
	it.each(Object.entries(ACCESS))("%s: a declared write and despawn pass", (_name, make) => {
		const w = build();
		const { ecs, P, Q, e } = w;
		const got: number[] = [];
		ecs.observe(P, {
			access: make(w),
			granularity: "entity",
			onSet: (id, ctx) => {
				ctx.setField(id, Q, "x", ctx.getField(id, P, "x") + 1);
				got.push(ctx.getField(id, Q, "x"));
				ctx.commands.despawn(id);
			}
		});
		ecs.startup();
		w.frame((ctx) => ctx.setField(e, P, "x", 4));
		expect(got).toEqual([5]);
	});

	// contract: OBSERVER-11
	it("orders the observers when it is inherited", () => {
		for (const wrap of [(a: Access) => a, (a: Access) => Object.create(a) as Access]) {
			const { ecs, P, Q, e, frame } = build();
			const log: string[] = [];
			const say = (name: string) => (_arch: ArchetypeView) => void log.push(name);
			ecs.observe(P, { access: wrap({ reads: [P, Q] }), onSet: say("reader") });
			ecs.observe(Q, { access: wrap({ writes: [Q] }), onSet: say("writer") });
			ecs.startup();
			frame((ctx) => {
				ctx.setField(e, P, "x", 4);
				ctx.setField(e, Q, "x", 4);
			});
			expect(log).toEqual(["writer", "reader"]);
		}
	});
});
