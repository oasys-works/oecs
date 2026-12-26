/** SAFE-147: a parallel system reports the same rows wherever its body ran. */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ECS,
	SCHEDULE,
	type BackendSystemHandle,
	type EntityID,
	type SystemContext
} from "../../../index";
import { observers } from "../../observers";
import { workers } from "../../workers";
import { KERNELS_URL, WORKER_URL } from "./parallel_fixture";
import { gate, watchThreads, type WatchedThreads } from "./thread_fixture";

let threads: WatchedThreads;
const gates: ReturnType<typeof gate>[] = [];
beforeEach(() => {
	threads = watchThreads();
});
afterEach(async () => {
	await threads.restore();
	for (const each of gates.splice(0)) each.close();
});

const HANDLE = 1 as unknown as BackendSystemHandle;
const KERNEL = { js: KERNELS_URL, export: "markKernel" };
const JOIN = 5000;

interface Seen {
	changed: EntityID[];
	rows: EntityID[];
	archetypeSet: EntityID[];
	entitySet: EntityID[];
	other: EntityID[];
}
const nothing = (): Seen => ({ changed: [], rows: [], archetypeSet: [], entitySet: [], other: [] });

function build(plugin: boolean) {
	const ecs = ECS.create({
		memory: { backing: "shared", maxBytes: 4 << 20 },
		plugins: plugin ? [observers(), workers()] : [observers()]
	}) as ECS & ReturnType<typeof makeBoth>;
	const P = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const V = ecs.registerComponent({ vx: "i32", vy: "i32" }, { name: "V" });
	const Extra = ecs.registerTag();
	const Out = ecs.registerTag();
	const spawn = (...tags: (typeof Extra)[]) =>
		ecs.spawnBundle(P({ x: 1, y: 1 }), V({ vx: 1, vy: 1 }), ...tags);
	const inside = [spawn(), spawn(), spawn(Extra)];
	const disabled = spawn(Extra);
	const excluded = spawn(Out);
	const without = ecs.spawnBundle(P({ x: 1, y: 1 }));
	ecs.disable(disabled);

	const query = ecs.query(P, V).not(Out);
	const columns = [
		[P, "x"],
		[P, "y"],
		[V, "vx"],
		[V, "vy"]
	];
	const access = { reads: [P, V], writes: [] };
	let seen = nothing();
	const every = ecs.query(P);
	ecs.observe(P, {
		granularity: "archetype",
		access,
		onSet: (arch) => {
			for (let i = 0; i < arch.entityCount; i++) seen.archetypeSet.push(arch.entityIds[i]);
		}
	});
	ecs.observe(P, { granularity: "entity", access, onSet: (e) => void seen.entitySet.push(e) });
	ecs.observe(V, { granularity: "entity", access, onSet: (e) => void seen.other.push(e) });
	const changed = every.changed(P);
	ecs.addSystems(
		SCHEDULE.POST_UPDATE,
		ecs.registerSystem({
			...access,
			fn: () => {
				changed.forEachArchetype((arch) => {
					for (let i = 0; i < arch.entityCount; i++) seen.changed.push(arch.entityIds[i]);
				});
				changed.forEachColumns((cols, count) => {
					const ticks = cols.ticksRead(P);
					for (let i = 0; i < count; i++)
						if (ticks[i] > cols.since) seen.rows.push(cols.arch.entityIds[i]);
				});
			}
		})
	);

	const state = { on: false, body: (_ctx: SystemContext): void => {}, runs: 0 };
	const add = (config: object, phase: SCHEDULE.UPDATE | SCHEDULE.PRE_UPDATE = SCHEDULE.UPDATE) => {
		const system = ecs.registerSystem({
			reads: [V],
			writes: [P],
			fn: (ctx: SystemContext) => {
				state.runs++;
				state.body(ctx);
			},
			...config
		} as never);
		ecs.addSystems(phase, { system, runIf: { name: "on", evaluate: () => state.on } });
		return system;
	};
	const parallel = (more: object = {}) => ({
		parallel: { kernel: KERNEL, columns, minRows: 1, query, ...more }
	});
	const frame = (on: boolean): Seen => {
		state.on = on;
		seen = nothing();
		ecs.update(0);
		for (const list of Object.values(seen) as EntityID[][]) list.sort((a, b) => a - b);
		return seen;
	};
	const settle = () => {
		ecs.startup();
		frame(false);
		frame(false);
	};
	return {
		ecs,
		P,
		V,
		query,
		columns,
		inside,
		disabled,
		excluded,
		without,
		state,
		add,
		parallel,
		frame,
		settle
	};
}
declare function makeBoth(): ReturnType<ReturnType<typeof observers>["install"]> &
	ReturnType<ReturnType<typeof workers>["install"]>;
type World = ReturnType<typeof build>;

const attach = (w: World) =>
	w.ecs.workers.attach({ count: 2, workerUrl: WORKER_URL, joinTimeoutMs: JOIN });

/** Who runs the body, and whether that is `fn`. */
const PLACES: Record<string, { fn: boolean; make(): Promise<World> }> = {
	"on the pool": {
		fn: false,
		make: async () => {
			const w = build(true);
			w.add(w.parallel());
			await attach(w);
			return w;
		}
	},
	"with a pool, below minRows": {
		fn: true,
		make: async () => {
			const w = build(true);
			w.add(w.parallel({ minRows: 1000 }));
			await attach(w);
			return w;
		}
	},
	"with a pool, before the kernel is loaded": {
		fn: true,
		make: async () => {
			const w = build(true);
			await attach(w);
			const late = gate();
			gates.push(late);
			w.add(w.parallel({ kernel: late.kernel }));
			await late.reached(2);
			return w;
		}
	},
	"with no pool": {
		fn: true,
		make: async () => {
			const w = build(true);
			w.add(w.parallel());
			return w;
		}
	},
	"after a detach": {
		fn: true,
		make: async () => {
			const w = build(true);
			w.add(w.parallel());
			await attach(w);
			await w.ecs.workers.detach();
			return w;
		}
	},
	"without the plugin": {
		fn: true,
		make: async () => {
			const w = build(false);
			w.add(w.parallel());
			return w;
		}
	}
};

describe.each(Object.keys(PLACES))("a parallel system %s", (place) => {
	const { fn, make } = PLACES[place];

	// contract: WORKER-24
	it("reports each enabled row that its query matches, one time", async () => {
		const w = await make();
		w.settle();
		const rows = w.inside;
		const report = { changed: rows, rows, archetypeSet: rows, entitySet: rows, other: [] };
		expect(w.frame(true)).toEqual(report);
		expect(w.state.runs).toBe(fn ? 1 : 0);
		expect(w.frame(false)).toEqual(nothing());
		expect(w.frame(true)).toEqual(report);
	});

	it("control: a frame in which it does not run reports nothing", async () => {
		const w = await make();
		w.settle();
		expect(w.frame(false)).toEqual(nothing());
	});

	it("a disabled row waits for the enable", async () => {
		const w = await make();
		w.settle();
		w.frame(true);
		w.ecs.enable(w.disabled);
		expect(w.frame(false).rows).toEqual([w.disabled]);
	});

	// contract: WORKER-24
	it("leaves the tick of a disabled row", async () => {
		const w = await make();
		w.settle();
		const all = w.ecs.query(w.P).includeDisabled();
		const ticks = () => {
			const found = new Map<EntityID, number>();
			all.forEachColumns((cols, count) => {
				const own = cols.ticksRead(w.P);
				for (let i = 0; i < count; i++) found.set(cols.arch.entityIds[i], own[i]);
			});
			return found;
		};
		const before = ticks();
		w.frame(true);
		const after = ticks();
		expect(after.get(w.disabled)).toBe(before.get(w.disabled));
		expect(after.get(w.inside[2])).toBeGreaterThan(before.get(w.inside[2])!);
	});
});

describe("a system with parallel and no query of its own", () => {
	// contract: WORKER-24
	it.each([true, false])("takes the first entry of queries, plugin %s", (plugin) => {
		const w = build(plugin);
		w.add({ ...w.parallel({ query: undefined }), queries: [[w.P, w.V]] });
		w.settle();
		expect(w.frame(true).rows).toEqual([...w.inside, w.excluded]);
	});
});

describe("a system with fn and a backendHandle", () => {
	// contract: BACKEND-3
	it.each([true, false])("reports the same with a backend %s", (backend) => {
		const w = build(false);
		let passes = 0;
		if (backend) w.ecs.attachBackend({ setLayout: () => {}, run: () => void passes++ });
		w.add({ backendHandle: HANDLE });
		w.settle();
		const rows = [...w.inside, w.excluded, w.without];
		expect(w.frame(true)).toEqual({
			changed: rows,
			rows,
			archetypeSet: rows,
			entitySet: rows,
			other: []
		});
		expect([passes, w.state.runs]).toEqual(backend ? [1, 0] : [0, 1]);
		expect(w.frame(false)).toEqual(nothing());
	});
});

describe("what fn did before the report", () => {
	// contract: BACKEND-3
	it("an error of fn does not hide the rows", () => {
		const w = build(false);
		w.add(w.parallel());
		w.settle();
		w.state.body = () => {
			throw new Error("planned");
		};
		expect(() => w.frame(true)).toThrow("planned");
		expect(w.frame(false).rows).toEqual(w.inside);
	});

	// contract: WORKER-24
	it("never lowers the tick of a row", () => {
		const w = build(false);
		const { ecs, P } = w;
		w.add(w.parallel());
		w.settle();
		let after = 0;
		w.state.body = (ctx) => {
			ctx.flush();
			ctx.setField(w.inside[0], P, "x", 9);
			after = ctx.changeTick;
		};
		w.frame(true);
		const ticks = ecs
			.query(P, w.V)
			.archetypes.map(
				(arch) => (arch as never as { rowTicks: Uint32Array[] }).rowTicks[P.id as number]
			);
		expect(Math.min(...ticks[0].subarray(0, 2))).toBeGreaterThanOrEqual(after);
	});

	it("a system that removes itself or ends the world", () => {
		const gone = build(false);
		const system = gone.add(gone.parallel());
		gone.settle();
		gone.state.body = () => void gone.ecs.removeSystem(system);
		expect(gone.frame(true).rows).toEqual(gone.inside);
		const over = build(false);
		over.add(over.parallel());
		over.settle();
		over.state.body = () => over.ecs.dispose();
		expect(() => over.frame(true)).not.toThrow();
	});
});

describe("control: a system without parallel and without a backendHandle", () => {
	it("reports the archetype that it wrote with cols.mut, and no row", () => {
		const w = build(true);
		w.add({});
		w.settle();
		w.state.body = () => w.query.forEachColumns((cols) => void cols.mut(w.P));
		const seen = w.frame(true);
		expect([seen.changed, seen.archetypeSet]).toEqual([w.inside, w.inside]);
		expect([seen.rows, seen.entitySet]).toEqual([[], []]);
	});
});
