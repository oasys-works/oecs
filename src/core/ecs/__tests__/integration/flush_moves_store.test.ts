import { describe, expect, it } from "vitest";
import {
	ECS,
	getEntityIndex,
	SCHEDULE,
	type StoredEntity,
	type ComponentDef,
	type ECSMemoryOptions,
	type EntityID,
	type SystemContext
} from "../../../../index";
import { observers } from "../../../../plugins/observers";
import { snapshots } from "../../../../plugins/snapshots";
import { fixedSabAllocator, growableSabAllocator } from "../../../../shared";
import { archetypeDescriptorBytes } from "../../../store/descriptor";
import { MAX_LIVE_GENERATION } from "../../entity";

type Name = "A" | "B" | "Big";
type Values = Partial<Record<Name, number>>;
type Fields = Record<string, "i32">;

const LIMIT = 2 ** 24;
const WASM_PAGE = 65536;
const NAMES: readonly Name[] = ["A", "B", "Big"];
/** One archetype of this component needs more descriptor bytes than a store keeps free. */
const MANY_FIELDS = Object.fromEntries(
	Array.from({ length: 4500 }, (_, i) => [i === 0 ? "v" : `f${i}`, "i8"] as const)
);

const ownPages = () => new WebAssembly.Memory({ initial: 1, maximum: 256, shared: true });
/** Gives a new buffer object over the same bytes after each growth. */
const ownAllocator = () => {
	const memory = ownPages();
	return Object.assign(
		(bytes: number) => {
			const missing = Math.ceil((bytes - memory.buffer.byteLength) / WASM_PAGE);
			if (missing > 0) memory.grow(missing);
			return memory.buffer as unknown as SharedArrayBuffer;
		},
		{ isInPlace: true as const }
	);
};
const MEMORY: Record<string, () => ECSMemoryOptions> = {
	heap: () => ({ backing: "heap", maxBytes: LIMIT }),
	shared: () => ({ backing: "shared", maxBytes: LIMIT }),
	"wasm pages": () => ({ backing: { wasm: { maximumPages: 256 } } }),
	"a wasm memory": () => ({ backing: { wasm: { memory: ownPages() } } }),
	growableSabAllocator: () => ({ backing: { allocator: growableSabAllocator(LIMIT) } }),
	fixedSabAllocator: () => ({ backing: { allocator: fixedSabAllocator(LIMIT) } }),
	"an own allocator": () => ({ backing: { allocator: ownAllocator() } })
};

function build(size: Size, memory = MEMORY.heap()) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 2, columnCapacity: 4, ...memory },
		onWarn: () => {},
		plugins: [snapshots(), observers()]
	});
	const register = (name: Name, fields: Fields) => ecs.registerComponent(fields, { name });
	const defs: Record<Name, ComponentDef<Fields>> = {
		A: register("A", { v: "i32" }),
		B: register("B", { v: "i32" }),
		Big: register("Big", (size === "one large archetype" ? MANY_FIELDS : { v: "i32" }) as Fields)
	};
	return { ecs, defs };
}
type World = ReturnType<typeof build>;
type Size = "one large archetype" | "many small archetypes";

const parts = ({ defs }: World, values: Values) =>
	NAMES.filter((name) => values[name] !== undefined).map((name) => defs[name]({ v: values[name] }));
const plant = (w: World, values: Values) =>
	w.ecs.template(...(parts(w, values) as [ReturnType<ComponentDef<Fields>>]));

/** Retire every free slot, without the many spawns that each of them takes. */
function wearOut({ ecs }: World): void {
	const { generations } = ecs["_store"].entityAllocator;
	const spawnRest = () =>
		Array.from({ length: generations.length - ecs.entityCount }, () => ecs.spawn());
	const free = spawnRest();
	for (const e of free) ecs.despawn(e);
	for (const e of free) generations[getEntityIndex(e)] = ~MAX_LIVE_GENERATION;
	for (const e of spawnRest()) ecs.despawn(e);
}

/** Make small archetypes until the store has descriptor bytes for no other one. */
function useUpRoom({ ecs }: World): void {
	const defs = Array.from({ length: 10 }, (_, i) =>
		ecs.registerComponent({ v: "i32" }, { name: `F${i}` })
	);
	const free = () => {
		const store = ecs.columnStore as unknown as Record<
			"_regionBytes" | "_usedDescriptorBytes",
			number
		>;
		return store._regionBytes - store._usedDescriptorBytes;
	};
	const sets = Array.from({ length: 1023 }, (_, i) =>
		defs.filter((_, bit) => ((i + 1) >> bit) & 1)
	);
	for (const set of sets.sort((a, b) => b.length - a.length)) {
		if (free() < archetypeDescriptorBytes(set.length)) continue;
		ecs.template(...(set.map((def) => def({ v: 1 })) as [ReturnType<(typeof defs)[0]>]));
	}
	expect(free()).toBeLessThan(archetypeDescriptorBytes(1));
}

/** Queues commands, and keeps what each entity must hold after them. */
class Queue {
	public readonly wanted = new Map<EntityID, Values | null>();
	private _ctx!: SystemContext;
	private readonly _w: World;
	public constructor(w: World) {
		this._w = w;
	}
	public open(ctx: SystemContext): void {
		this._ctx = ctx;
	}
	public live(values: Values): EntityID {
		const { ecs } = this._w;
		const e = Object.keys(values).length === 0 ? ecs.spawn() : ecs.spawn(plant(this._w, values));
		this.wanted.set(e, values);
		return e;
	}
	public spawn(values: Values): void {
		const e = this._ctx.commands.spawn(
			...(parts(this._w, values) as [ReturnType<ComponentDef<Fields>>])
		);
		this.wanted.set(e, values);
	}
	public add(e: EntityID, name: Name, v: number): void {
		this._ctx.commands.add(e, this._w.defs[name]({ v }));
		this.wanted.set(e, { ...this.wanted.get(e), [name]: v });
	}
	public remove(e: EntityID, name: Name): void {
		this._ctx.commands.remove(e, this._w.defs[name]);
		const { [name]: _, ...rest } = this.wanted.get(e)!;
		this.wanted.set(e, rest);
	}
	public despawn(e: EntityID): void {
		this._ctx.commands.despawn(e);
		this.wanted.set(e, null);
	}
}

interface Case {
	/** Takes the steps between archetypes that the flush must know already. */
	readonly before?: (w: World) => void;
	readonly live?: readonly Values[];
	readonly queue: (q: Queue, live: readonly EntityID[]) => void;
	/** The archetypes that the flush needs. */
	readonly archetypes: readonly Values[];
}

const times = (n: number, act: (i: number) => void) => {
	for (let i = 0; i < n; i++) act(i);
};
const sixOf = (values: Values) =>
	Array.from({ length: 6 }, (_, i) =>
		Object.fromEntries(Object.keys(values).map((name) => [name, i + 1]))
	);

const CASES: Record<string, Case> = {
	"queued spawns": {
		queue: (q) => {
			times(3, (i) => q.spawn({ A: i + 1, Big: i + 1 }));
			times(6, (i) => q.spawn({ A: i + 7 }));
			times(3, (i) => q.spawn({ B: i + 1, Big: i + 4 }));
		},
		archetypes: [{ A: 1 }, { A: 1, Big: 1 }, { B: 1 }, { B: 1, Big: 1 }]
	},
	"a queued add whose archetype exists, before one whose archetype does not": {
		live: sixOf({ A: 1 }),
		queue: (q, live) => {
			q.add(live[1], "B", 11);
			q.add(live[0], "B", 12);
			q.add(live[0], "Big", 13);
			q.add(live[4], "B", 14);
		},
		archetypes: [
			{ A: 1, B: 1 },
			{ A: 1, B: 1, Big: 1 }
		]
	},
	"queued adds to live entities": {
		live: [...sixOf({ A: 1 }), {}, {}],
		queue: (q, live) => {
			live.forEach((e, i) => q.add(e, "Big", i + 1));
			live.forEach((e, i) => q.add(e, "B", i + 11));
			live.forEach((e, i) => q.add(e, "A", i + 21));
		},
		archetypes: [{ Big: 1 }, { A: 1, Big: 1 }, { B: 1, Big: 1 }, { A: 1, B: 1, Big: 1 }]
	},
	"queued removes": {
		live: sixOf({ A: 1, B: 1, Big: 1 }),
		queue: (q, live) => {
			live.forEach((e) => q.remove(e, "A"));
			live.slice(0, 4).forEach((e) => q.remove(e, "B"));
			live.slice(2).forEach((e) => q.remove(e, "Big"));
		},
		archetypes: [{ B: 1, Big: 1 }, { Big: 1 }, { B: 1 }]
	},
	"queued removes, in a row and one by one": {
		before: (w) => {
			const e = w.ecs.spawn(plant(w, { A: 1, B: 1, Big: 1 }));
			w.ecs.removeComponent(e, w.defs.A).despawn(e);
		},
		live: sixOf({ A: 1, B: 1, Big: 1 }),
		queue: (q, live) => {
			live.forEach((e, i) => {
				q.remove(e, "A");
				if (i % 2 === 0) q.remove(e, "B");
			});
		},
		archetypes: [{ Big: 1 }]
	},
	"spawns beside the rows from before the move": {
		live: sixOf({ A: 1 }).slice(0, 3),
		queue: (q, live) => {
			q.add(live[0], "Big", 13);
			times(6, (i) => q.spawn({ A: i + 7 }));
		},
		archetypes: [{ A: 1, Big: 1 }]
	},
	"a mix of commands": {
		live: [...sixOf({ A: 1 }), ...sixOf({ A: 1, B: 1, Big: 1 })],
		queue: (q, live) => {
			q.spawn({ A: 1, Big: 2 });
			q.add(live[0], "Big", 3);
			q.add(live[1], "B", 4);
			q.remove(live[6], "A");
			q.add(live[1], "A", 5);
			q.despawn(live[2]);
			q.spawn({ B: 6 });
			q.remove(live[7], "Big");
			q.remove(live[8], "B");
			q.despawn(live[9]);
			q.add(live[6], "A", 7);
			q.remove(live[0], "A");
			times(5, (i) => q.spawn({ A: i + 1, B: i + 2 }));
		},
		archetypes: [{ B: 1 }, { Big: 1 }, { A: 1, B: 1 }, { A: 1, Big: 1 }, { B: 1, Big: 1 }]
	}
};

const indexAt = ({ ecs }: World) => ecs["_store"]["_entityRows"].byteOffset;

function holds({ ecs, defs }: World, e: EntityID): Values | null {
	if (!ecs.isAlive(e)) return null;
	const out: Values = {};
	for (const name of NAMES)
		if (ecs.hasComponent(e, defs[name])) out[name] = ecs.getField(e, defs[name], "v");
	return out;
}

interface Options {
	readonly size: Size;
	readonly observed: boolean;
	/** Make every archetype before the flush, so the flush moves nothing. */
	readonly planted: boolean;
	readonly memory?: ECSMemoryOptions;
}

function run({ before, live = [], queue, archetypes }: Case, options: Options) {
	const { size, observed, planted, memory } = options;
	const w = build(size, memory);
	const { ecs, defs } = w;
	const events: string[] = [];
	if (observed)
		for (const name of NAMES) {
			const note = (kind: string) => (id: StoredEntity, ctx: SystemContext) => {
				const e = id as unknown as EntityID;
				const has = ecs.isAlive(e) && ecs.hasComponent(e, defs[name]);
				events.push(`${kind} ${name} ${e} ${has ? ctx.getField(e, defs[name], "v") : "gone"}`);
			};
			const access = { reads: Object.values(defs) };
			ecs.observe(defs[name], {
				access,
				onAdd: note("add"),
				onRemove: note("remove")
			});
			ecs.observe(defs[name], { access, granularity: "entity", onSet: note("set") });
		}

	before?.(w);
	const q = new Queue(w);
	const ids = live.map((values) => q.live(values));
	const at = { queued: 0, frame: 0 };
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			name: "queue",
			exclusive: true,
			reads: [],
			writes: [],
			fn(ctx) {
				if (at.frame++ !== 1) return;
				q.open(ctx);
				queue(q, ids);
				at.queued = indexAt(w);
			}
		})
	);
	ecs.startup();
	ecs.update(1);
	events.length = 0;

	if (size === "many small archetypes") useUpRoom(w);
	wearOut(w);
	ecs.spawn();
	if (planted) for (const values of archetypes) plant(w, values);
	const planned = ecs.archetypeCount;
	ecs.update(1);

	const moved = indexAt(w) !== at.queued;
	const entities = [...q.wanted.keys()];
	const rows = () =>
		NAMES.map((name) => {
			const found: EntityID[] = [];
			ecs.query(defs[name]).forEachEntity((e) => void found.push(e));
			return [name, found.sort((a, b) => a - b)];
		});
	const hash = ecs.snapshots.stateHash();
	const result = {
		entities: entities.map((e) => [e, holds(w, e)]),
		rows: rows(),
		hash,
		count: ecs.entityCount,
		events: [...events].sort()
	};
	const wanted = {
		entities: [...q.wanted],
		rows: NAMES.map((name) => [
			name,
			entities.filter((e) => q.wanted.get(e)?.[name] !== undefined).sort((a, b) => a - b)
		])
	};

	const save = ecs.snapshots.capture();
	const kept = entities.filter((e) => ecs.isAlive(e));
	const settled = () => {
		for (const e of kept) ecs.despawn(e);
		const left = ecs.entityCount;
		ecs.snapshots.restore(save);
		return { left, hash: ecs.snapshots.stateHash() };
	};
	return { w, moved, made: ecs.archetypeCount - planned, result, wanted, settled };
}

describe.each(["one large archetype", "many small archetypes"] as const)(
	"a flush that moves the store because of %s",
	(size) => {
		describe.each([
			["with no observer", false],
			["with observers", true]
		] as const)("%s", (_, observed) => {
			// contract: ROW-6, ENTITY-14
			it.each(Object.keys(CASES))("%s", (name) => {
				const still = run(CASES[name], { size, observed, planted: true });
				expect(still.moved, "the control moves").toBe(false);
				expect(still.made).toBe(0);
				expect(still.result).toMatchObject(still.wanted);

				const moving = run(CASES[name], { size, observed, planted: false });
				expect(moving.moved, "the flush moves the store").toBe(true);
				expect(moving.result).toMatchObject(moving.wanted);
				expect(moving.result).toEqual(still.result);
				expect(moving.result.events.length > 0).toBe(observed);
				expect(moving.settled()).toEqual({ left: 1, hash: still.result.hash });
			});
		});
	}
);

describe.each(Object.keys(MEMORY))("on %s", (backing) => {
	// contract: STORE-14, STORE-16, ENTITY-14
	it("a flush that moves the store keeps every command", () => {
		const options = { size: "one large archetype", observed: true } as const;
		const memory = () => MEMORY[backing]();
		const still = run(CASES["a mix of commands"], { ...options, planted: true, memory: memory() });
		const moving = run(CASES["a mix of commands"], {
			...options,
			planted: false,
			memory: memory()
		});
		expect(still.moved).toBe(false);
		expect(moving.moved).toBe(true);
		expect(moving.result).toMatchObject(moving.wanted);
		expect(moving.result).toEqual(still.result);
	});

	// contract: ROW-6
	it.each([
		["of a new world", false],
		["after retired slots made it longer", true]
	])("more rows leave the entity index %s where it is", (_, worn) => {
		const w = build("many small archetypes", MEMORY[backing]());
		const { ecs, defs } = w;
		const store = ecs["_store"];
		ecs.observe(defs.A, { access: { reads: [defs.A] }, granularity: "entity", onSet: () => {} });
		const live = Array.from({ length: 60 }, (_, i) => ecs.spawn(plant(w, { A: i, B: i })));
		plant(w, { A: 1, Big: 1 });
		plant(w, { A: 1, B: 1, Big: 1 });
		plant(w, { B: 1 });
		if (worn) wearOut(w);
		ecs.spawn();
		const views = () => [
			store["_entityArchetypes"],
			store["_entityRows"],
			store.entityAllocator.generations
		];
		let [before, bytes, steps] = [views(), 0, 0];
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({
				name: "queue",
				exclusive: true,
				reads: [],
				writes: [],
				fn(ctx) {
					for (const e of live) {
						if (steps === 0) ctx.commands.add(e, defs.Big({ v: 3 }));
						if (steps === 1) ctx.commands.remove(e, defs.Big);
						if (steps === 2) ctx.setField(e, defs.A, "v", 8);
						if (steps === 2) ctx.commands.remove(e, defs.A);
					}
					if (steps === 3)
						for (let i = 0; i < 60; i++) ctx.commands.spawn(defs.A({ v: 1 }), defs.Big({ v: i }));
					steps++;
					before = views();
					bytes = ecs.columnStore.header.capacity;
				}
			})
		);
		ecs.startup();
		let grown = 0;
		for (let i = 0; i < 4; i++) {
			ecs.update(1);
			if (ecs.columnStore.header.capacity > bytes) grown++;
			const now = views();
			before.forEach((view, v) => {
				expect(view.byteOffset).toBe(now[v].byteOffset);
				expect(view.length).toBe(now[v].length);
				for (const e of live) {
					const index = getEntityIndex(e);
					const was = now[v][index];
					now[v][index] = was ^ 0x5555;
					expect(view[index]).toBe(was ^ 0x5555);
					now[v][index] = was;
				}
			});
		}
		expect(grown).toBeGreaterThan(1);
	});
});
