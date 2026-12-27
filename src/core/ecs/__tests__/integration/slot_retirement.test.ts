import { describe, expect, it, vi } from "vitest";
import {
	ECS,
	ECS_ERROR,
	ECSError,
	getEntityIndex,
	SCHEDULE,
	type ECSOptions,
	type EntityID
} from "../../../../index";
import { DEV } from "../../../../dev_flag";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";
import { fixedSabAllocator, growableSabAllocator } from "../../../../shared";
import {
	createEntityIndexViews,
	entityIndexCapacity,
	entityIndexLength,
	STORE_HEADER_OFFSETS
} from "../../../store";
import { FIRST_WORN_GENERATION, MAX_LIVE_GENERATION } from "../../entity";

/** The number of entities that `memory: { entities: 1 }` has room for. */
const LIMIT = 4096;
const MIB = 1024 * 1024;

function build(options: ECSOptions = {}) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 1 },
		...options,
		plugins: [relations(), snapshots(), observers()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ y: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	const One = ecs.relations.register();
	return { ecs, P, Q, S, One };
}
type World = ReturnType<typeof build>;

function indexOf(ecs: ECS) {
	const { buffer, view, storeBase } = ecs.columnStore;
	const off = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
	const capacity = entityIndexCapacity(view, off);
	const length = entityIndexLength(view, off);
	return { capacity, length, ...createEntityIndexViews(buffer, storeBase + off, capacity) };
}

/** Retires `count` slots. It moves a free slot to its last use by hand, and then
 * the public calls use it that last time. */
function retire(ecs: ECS, count: number): EntityID[] {
	const spawnAll = () => Array.from({ length: count }, () => ecs.spawn());
	const worn = spawnAll();
	for (const e of worn) ecs.despawn(e);
	const { generations } = indexOf(ecs);
	for (const e of worn) generations[getEntityIndex(e)] = ~MAX_LIVE_GENERATION;
	const last = spawnAll();
	for (const e of last) ecs.despawn(e);
	return last;
}

const errorOf = (fn: () => unknown): ECSError => {
	try {
		fn();
	} catch (err) {
		return err as ECSError;
	}
	throw new Error("nothing was thrown");
};

describe("SAFE-25 a retired slot does not count against memory.entities", () => {
	it("control: a world without a retired slot holds its limit, and no more", () => {
		const { ecs } = build();
		const ids = ecs.spawnMany(ecs.template(), LIMIT);
		const err = errorOf(() => ecs.spawn());
		expect(err.category).toBe(ECS_ERROR.EID_MAX_INDEX_OVERFLOW);
		ecs.despawn(ids[0]);
		expect(ecs.isAlive(ecs.spawn())).toBe(true);
		expect(ecs.entityCount).toBe(LIMIT);
	});

	it("spawns on after every slot was worn, in a small world with the public calls alone", () => {
		const { ecs } = build();
		let last = -1;
		let spawns = 0;
		for (; last < LIMIT && spawns < 9_000_000; spawns++) {
			const e = ecs.spawn();
			last = getEntityIndex(e);
			ecs.despawn(e);
		}
		expect([last, spawns]).toEqual([LIMIT, LIMIT * (FIRST_WORN_GENERATION - 1) + 1]);
		expect(ecs.entityCount).toBe(0);
	}, 60_000);

	// contract: ENTITY-4
	it("holds the full limit alive, and refuses one more, after every slot retired", () => {
		const { ecs, P } = build();
		const old = retire(ecs, LIMIT);
		const seen = new Set<number>(old);
		const ids = Array.from({ length: LIMIT }, (_, i) => ecs.spawnBundle(P({ x: i })));
		for (const e of ids) seen.add(e);
		expect(seen.size).toBe(2 * LIMIT);
		expect(old.some((e) => ecs.isAlive(e))).toBe(false);
		expect(ids.every((e, i) => ecs.isAlive(e) && ecs.getField(e, P, "x") === i)).toBe(true);
		expect(errorOf(() => ecs.spawn()).message).toMatch(/4096 entities are alive/);
		expect(ecs.entityCount).toBe(LIMIT);
	});

	// contract: ENTITY-5, ENTITY-14
	it("spawnMany crosses the end of the slots, and leaves nothing when it does not fit", () => {
		const { ecs, P } = build();
		retire(ecs, LIMIT - 10);
		const one = ecs.template(P({ x: 3 }));
		const ids = ecs.spawnMany(one, 100);
		expect(ids.every((e) => ecs.isAlive(e) && ecs.getField(e, P, "x") === 3)).toBe(true);
		const before = ecs.snapshots.stateHash();
		expect(errorOf(() => ecs.spawnMany(one, LIMIT)).category).toBe(
			ECS_ERROR.EID_MAX_INDEX_OVERFLOW
		);
		expect([ecs.entityCount, ecs.snapshots.stateHash()]).toEqual([100, before]);
	});

	// contract: ENTITY-5
	it("spawnMany of a template with no components leaves nothing when it does not fit", () => {
		const { ecs } = build();
		const empty = ecs.template();
		ecs.spawnMany(empty, 100);
		const before = ecs.snapshots.stateHash();
		expect(errorOf(() => ecs.spawnMany(empty, LIMIT)).category).toBe(
			ECS_ERROR.EID_MAX_INDEX_OVERFLOW
		);
		expect([ecs.entityCount, ecs.snapshots.stateHash()]).toEqual([100, before]);
	});
});

const wasm = (maximum: number) => new WebAssembly.Memory({ initial: 2, maximum, shared: true });
const BACKINGS: Record<string, () => ECSOptions["memory"]> = {
	heap: () => ({ entities: 1 }),
	shared: () => ({ entities: 1, backing: "shared" }),
	"growable allocator": () => ({
		entities: 1,
		backing: { allocator: growableSabAllocator(4 * MIB) }
	}),
	"fixed allocator": () => ({ entities: 1, backing: { allocator: fixedSabAllocator(4 * MIB) } }),
	"wasm pages": () => ({ entities: 1, backing: { wasm: { maximumPages: 64 } } }),
	"wasm memory at a base": () => ({
		entities: 1,
		storeBase: 2 * 65536,
		backing: { wasm: { memory: wasm(128) } }
	})
};

describe("SAFE-25 the world stays whole when the slots grow", () => {
	const fill = (w: World) => {
		const { ecs, P, Q, S, One } = w;
		const keep = Array.from({ length: 50 }, (_, i) => {
			const e = ecs.spawnBundle(P({ x: i }));
			if (i % 2 === 0) ecs.addComponent(e, Q, { y: i * 2 });
			if (i % 3 === 0) ecs.addComponent(e, S, { s: i * 3 });
			return e;
		});
		for (let i = 1; i < 50; i++) ecs.relations.add(keep[i], One, keep[i >> 1]);
		ecs.disable(keep[7]);
		return keep;
	};
	const check = ({ ecs, P, Q, S, One }: World, keep: readonly EntityID[]) => {
		keep.forEach((e, i) => {
			expect([
				ecs.getField(e, P, "x"),
				ecs.tryGetField(e, Q, "y"),
				ecs.tryGetField(e, S, "s"),
				ecs.relations.targetOf(e, One),
				ecs.isDisabled(e)
			]).toEqual([
				i,
				i % 2 === 0 ? i * 2 : undefined,
				i % 3 === 0 ? i * 3 : undefined,
				i === 0 ? undefined : keep[i >> 1],
				i === 7
			]);
		});
	};

	it.each(Object.keys(BACKINGS))("on the backing: %s", (name) => {
		const w = build({ memory: BACKINGS[name]() });
		const { ecs, P } = w;
		const keep = fill(w);
		const roomy = build({ memory: { entities: 1 << 15 } });
		fill(roomy);
		const slots = indexOf(roomy.ecs).capacity;
		let moved = 0;
		ecs.subscribeLayout({ setLayout: () => void moved++ });
		moved = 0;
		for (let round = 0; round < 5; round++) {
			retire(ecs, LIMIT - 60);
			retire(roomy.ecs, LIMIT - 60);
		}
		expect(indexOf(ecs).capacity).toBeGreaterThan(LIMIT);
		expect(indexOf(roomy.ecs).capacity).toBe(slots);
		expect(moved).toBeGreaterThan(0);
		check(w, keep);
		expect(ecs.snapshots.stateHash()).toBe(roomy.ecs.snapshots.stateHash());

		const { archetypes, rows, generations, length } = indexOf(ecs);
		for (const e of keep) {
			const index = getEntityIndex(e);
			expect(index).toBeLessThan(length);
			expect(generations[index]).toBe(e >> 20);
			expect(ecs.entityIdAtRow(archetypes[index], rows[index])).toBe(e);
		}

		const Late = ecs.registerComponent({ z: "i32" });
		const more = Array.from({ length: 2000 }, (_, i) =>
			ecs.spawnBundle(P({ x: -i }), Late({ z: i }))
		);
		expect(more.every((e, i) => ecs.getField(e, Late, "z") === i)).toBe(true);
		check(w, keep);
	});

	// contract: ENTITY-14
	it("while a walk is open, for each walk that reads the slots", () => {
		const walks: Record<string, (w: World, cb: (e: EntityID) => void, root: EntityID) => void> = {
			sparse: ({ ecs, S }, cb) => ecs.query().and(S).forEachEntity(cb),
			"sparse and dense": ({ ecs, P, S }, cb) => ecs.query(P, S).forEachEntity(cb),
			"sparse with an exclude": ({ ecs, S, Q }, cb) => ecs.query().and(S).not(Q).forEachEntity(cb),
			"many sparse": ({ ecs, S, One }, cb) => ecs.query().and(S).andRelation(One).forEachEntity(cb),
			"related to": ({ ecs, P }, cb, root) => ecs.query(P).forEachRelatedTo(root, cb),
			hierarchy: ({ ecs, P, One }, cb) => ecs.query(P).hierarchy(One).forEachEntity(cb),
			dense: ({ ecs, P }, cb) => ecs.query(P).forEachEntity(cb)
		};
		for (const [name, walk] of Object.entries(walks)) {
			const run = (grow: boolean) => {
				const w = build();
				const { ecs, P, Q, S, One } = w;
				const Z = ecs.registerTag();
				const ids = Array.from({ length: 40 }, (_, i) => {
					const e = ecs.spawnBundle(P({ x: i }));
					// The callback changes the first two, so they are not where the walk is.
					if (i >= 20 && i <= 22) ecs.addComponent(e, Z);
					ecs.addComponent(e, S, { s: i });
					return e;
				});
				for (let i = 1; i < 40; i++) ecs.relations.add(ids[i], One, ids[0]);
				retire(ecs, LIMIT - 40);
				const seen: number[] = [];
				let first = true;
				walk(
					w,
					(e) => {
						seen.push(ids.indexOf(e));
						if (!first) return;
						first = false;
						if (grow) ecs.spawn();
						ecs.disable(ids[20]);
						if (name === "sparse with an exclude") ecs.addComponent(ids[21], Q, { y: 1 });
					},
					ids[0]
				);
				return seen;
			};
			if (name === "dense") expect([name, run(true).length]).toEqual([name, run(false).length]);
			else expect([name, run(true)]).toEqual([name, run(false)]);
		}
	});

	it("in a system, a flush and an observer", () => {
		const w = build();
		const { ecs, P, Q } = w;
		const keep = fill(w);
		retire(ecs, LIMIT - 52);
		const born: EntityID[] = [];
		ecs.observe(Q, {
			onAdd: (_: unknown, ctx: { commands: { spawn(...b: unknown[]): EntityID } }) =>
				void born.push(ctx.commands.spawn(P({ x: 5 }))),
			access: { reads: [Q], writes: [P] }
		} as never);
		const fn = (ctx: {
			commands: { spawn(...b: unknown[]): EntityID; despawn(e: EntityID): void };
		}) => {
			for (let i = 0; i < 20; i++) born.push(ctx.commands.spawn(P({ x: 5 }), Q({ y: 6 })));
			ctx.commands.despawn(keep[49]);
		};
		const sys = ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: fn as never });
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		expect(indexOf(ecs).capacity).toBeGreaterThan(LIMIT);
		expect(born.every((e) => ecs.isAlive(e) && ecs.getField(e, P, "x") === 5)).toBe(true);
		expect(ecs.isAlive(keep[49])).toBe(false);
		check(w, keep.slice(0, 49));
	});

	it("a frame that throws after the growth is rolled back, and the world goes on", () => {
		const w = build();
		const { ecs, P } = w;
		const keep = fill(w);
		retire(ecs, LIMIT - 60);
		let fail = true;
		const fn = (ctx: { commands: { spawn(...b: unknown[]): EntityID } }) => {
			for (let i = 0; i < 3000; i++) ctx.commands.spawn(P({ x: i }));
			if (fail) throw new Error("boom");
		};
		const sys = ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: fn as never });
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		const hash = ecs.snapshots.stateHash();
		for (let round = 0; round < 3; round++) {
			expect(() => ecs.transact(1 / 60)).toThrow("boom");
			expect([ecs.entityCount, ecs.snapshots.stateHash()]).toEqual([50, hash]);
			check(w, keep);
		}
		fail = false;
		ecs.transact(1 / 60);
		expect(ecs.entityCount).toBe(3050);
		check(w, keep);
		expect(indexOf(ecs).capacity).toBe(2 * LIMIT);
	});

	// contract: ENTITY-14
	it.each([
		["in the frame", [LIMIT - 60]],
		["before the frame", [LIMIT - 60, 200]]
	])("the rollback takes the columns back and keeps the slots that grew %s", (_, worn) => {
		const w = build({ memory: { entities: 1, columnCapacity: 64 } });
		const { ecs, P, Q } = w;
		const keep = fill(w);
		for (const count of worn) retire(ecs, count);
		expect(indexOf(ecs).capacity).toBe(worn.length * LIMIT);
		let fail = true;
		const spawner = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: ((ctx: { commands: { spawn(...b: unknown[]): EntityID } }) => {
				for (let i = 0; i < 3000; i++) ctx.commands.spawn(P({ x: i }), Q({ y: i }));
			}) as never
		});
		const thrower = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: () => {
				if (fail) throw new Error("boom");
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, spawner);
		ecs.addSystems(SCHEDULE.POST_UPDATE, thrower);
		ecs.startup();
		const hash = ecs.snapshots.stateHash();
		const spans = [];
		for (let round = 0; round < 3; round++) {
			expect(() => ecs.transact(1 / 60)).toThrow("boom");
			expect([ecs.entityCount, ecs.snapshots.stateHash()]).toEqual([50, hash]);
			expect(indexOf(ecs).capacity).toBe(2 * LIMIT);
			check(w, keep);
			spans.push(ecs.columnStore.header.capacity);
		}
		expect(new Set(spans).size).toBe(1);
		fail = false;
		ecs.transact(1 / 60);
		expect(ecs.entityCount).toBe(3050);
		check(w, keep);
		const { archetypes, rows } = indexOf(ecs);
		for (const e of keep)
			expect(ecs.entityIdAtRow(archetypes[getEntityIndex(e)], rows[getEntityIndex(e)])).toBe(e);
	});

	it("a save moves between a world that grew and one that did not, both ways", () => {
		const grown = build();
		const keep = fill(grown);
		retire(grown.ecs, LIMIT - 50);
		retire(grown.ecs, LIMIT - 50);
		const save = grown.ecs.snapshots.capture();
		const small = build();
		const other = fill(small);
		const smallSave = small.ecs.snapshots.capture();

		small.ecs.snapshots.restore(save);
		check(small, keep);
		expect(small.ecs.snapshots.stateHash()).toBe(grown.ecs.snapshots.stateHash());
		expect(small.ecs.spawn()).toBe(grown.ecs.spawn());
		expect(errorOf(() => small.ecs.spawnMany(small.ecs.template(), LIMIT)).message).toMatch(
			/51 entities are alive/
		);

		grown.ecs.snapshots.restore(smallSave);
		check(grown, other);
		expect(grown.ecs.spawn()).toBe(build().ecs.spawnMany(build().ecs.template(), 51)[50]);
		grown.ecs.snapshots.restore(save);
		check(grown, keep);
	});

	it("a save of another memory.entities is still refused, and changes nothing", () => {
		const grown = build();
		retire(grown.ecs, LIMIT);
		grown.ecs.spawn();
		const target = build({ memory: { entities: LIMIT } });
		const keep = fill(target);
		expect(() => target.ecs.snapshots.restore(grown.ecs.snapshots.capture())).toThrow(
			/memory\.entities/
		);
		check(target, keep);
	});
});

describe("SAFE-25 the errors say what happened and what helps", () => {
	it("a full world names the live entities and memory.entities", () => {
		const { ecs } = build();
		ecs.spawnMany(ecs.template(), LIMIT);
		const { message } = errorOf(() => ecs.spawn());
		expect(message).toMatch(/4096 entities are alive.*memory\.entities/);
		expect(message).not.toMatch(/retired|entityIndexCapacity/);
	});

	// contract: ENTITY-15
	it("a memory limit that stops the growth names the slots that are used up and maxBytes", () => {
		const { ecs, P } = build({ memory: { entities: 1, columnCapacity: 4, maxBytes: 200_000 } });
		const keep = ecs.spawnBundle(P({ x: 1 }));
		retire(ecs, LIMIT - 1);
		for (let i = 0; i < 2; i++) {
			const err = errorOf(() => ecs.spawn());
			expect(err.category).toBe(ECS_ERROR.EID_MAX_INDEX_OVERFLOW);
			expect(err.message).toMatch(/4095 of its 4096 slots are used up.*memory\.maxBytes/);
			expect(err.message).not.toMatch(/unused entities/);
		}
		expect([ecs.entityCount, ecs.getField(keep, P, "x")]).toEqual([1, 1]);
	});

	it("the end of the index bits says that the ids are used up", () => {
		const { ecs } = build({ memory: { entities: 1, maxBytes: 64 * MIB } });
		const { capacity } = indexOf(ecs);
		expect(capacity).toBe(LIMIT);
		for (let slots = 0; slots < 256; slots++) retire(ecs, LIMIT);
		expect(indexOf(ecs)).toMatchObject({ capacity: 1 << 20, length: 1 << 20 });
		const err = errorOf(() => ecs.spawn());
		expect(err.category).toBe(ECS_ERROR.EID_MAX_INDEX_OVERFLOW);
		expect(err.message).toMatch(/1048576 .*retired.*new world/);
		expect(err.message).not.toMatch(/Raise memory/);
		expect(ecs.entityCount).toBe(0);
	});

	// contract: ENTITY-16
	it("development warns once, well before a memory limit ends the world", () => {
		const onWarn = vi.fn();
		const { ecs } = build({
			onWarn,
			memory: { entities: 1, columnCapacity: 4, maxBytes: 200_000 }
		});
		retire(ecs, LIMIT / 2 - 1);
		expect(onWarn).not.toHaveBeenCalled();
		retire(ecs, LIMIT / 2 - 100);
		expect(onWarn.mock.calls.length).toBe(DEV ? 1 : 0);
		if (DEV) expect(onWarn.mock.calls[0][0]).toMatch(/2048 of 4096 .*used up.*memory\.maxBytes/);
		expect(ecs.isAlive(ecs.spawn())).toBe(true);
	});

	// contract: ENTITY-16
	it("a world whose slots can grow does not warn", () => {
		const onWarn = vi.fn();
		const { ecs } = build({ onWarn });
		for (let i = 0; i < 4; i++) retire(ecs, LIMIT);
		expect(onWarn).not.toHaveBeenCalled();
	});
});

describe("SAFE-25 the readers that hold on to the slots", () => {
	// contract: ROW-7
	it("an archetype without columns keeps its capacity in the store when the slots grow for it", () => {
		const { ecs } = build({ memory: { entities: 1, columnCapacity: 4 } });
		const template = ecs.template(ecs.registerTag());
		retire(ecs, LIMIT - 10);
		const slots = indexOf(ecs).capacity;
		const rooms = () => [...ecs.columnStore.archetypes.values()].map((a) => a.rowCapacity);
		const before = rooms();
		expect(ecs.spawnMany(template, 100)).toHaveLength(100);
		expect(indexOf(ecs).capacity).toBeGreaterThan(slots);
		expect(rooms()).toEqual(before);
	});

	// contract: ENTITY-14
	it("a walk over three sparse components, when the slots grow inside it", () => {
		const { ecs, P, Q, S } = build();
		const T = ecs.registerComponent({ t: "i32" }, { storage: "sparse" });
		const U = ecs.registerComponent({ u: "i32" }, { storage: "sparse" });
		const ids = Array.from({ length: 10 }, (_, i) =>
			ecs.spawnBundle(P({ x: i }), S({ s: i }), T({ t: i }), U({ u: i }))
		);
		// A walk holds the rows of the archetype that it is on, so the one that moves needs another.
		const Z = ecs.registerTag();
		for (const e of [ids[5], ids[6]]) ecs.addComponent(e, Z);
		retire(ecs, LIMIT - 10);
		const { capacity } = indexOf(ecs);
		const seen: EntityID[] = [];
		ecs
			.query()
			.and(S, T, U)
			.not(Q)
			.forEachEntity((e) => {
				seen.push(e);
				if (seen.length > 1) return;
				ecs.spawn();
				ecs.addComponent(ids[5], Q, { y: 1 });
			});
		expect(indexOf(ecs).capacity).toBeGreaterThan(capacity);
		expect(seen).toEqual(ids.filter((e) => e !== ids[5]));
	});

	// contract: ENTITY-14
	it("a sparse walk by slot, when the slots grow inside it", () => {
		const { ecs, P, Q, S } = build();
		const T = ecs.registerComponent({ t: "i32" }, { storage: "sparse" });
		const spawn = (x: number) => ecs.spawnBundle(P({ x }), S({ s: x }), T({ t: x }));
		// More members than the two bitmaps have words, and in the order opposite to the slots.
		const ids = Array.from({ length: LIMIT / 2 }, (_, i) => spawn(i));
		for (const e of ids.slice().reverse()) {
			ecs.removeComponent(e, S);
			ecs.addComponent(e, S, { s: 1 });
			ecs.removeComponent(e, T);
			ecs.addComponent(e, T, { t: 1 });
		}
		const Z = ecs.registerTag();
		for (const e of [ids[5], ids[6]]) ecs.addComponent(e, Z);
		retire(ecs, LIMIT / 2);
		const { capacity } = indexOf(ecs);
		const seen: EntityID[] = [];
		ecs
			.query()
			.and(S, T)
			.not(Q)
			.forEachEntity((e) => {
				seen.push(e);
				if (seen.length > 1) return;
				ecs.spawn();
				ecs.addComponent(ids[5], Q, { y: 1 });
			});
		expect(indexOf(ecs).capacity).toBeGreaterThan(capacity);
		expect(seen).toEqual(ids.filter((e) => e !== ids[5]));
	});

	// contract: ENTITY-14
	it("a sparse walk from the archetypes, when the slots grow inside it", () => {
		const { ecs, P, Q, S } = build();
		const Z = ecs.registerTag();
		for (let i = 0; i < 20; i++) ecs.spawnBundle(Z(), S({ s: i }));
		const ids = [0, 1, 2, 3].map((x) => ecs.spawnBundle(P({ x }), S({ s: x })));
		for (const e of [ids[2], ids[3]]) ecs.addComponent(e, Z);
		retire(ecs, LIMIT - 24);
		const { capacity } = indexOf(ecs);
		const seen: EntityID[] = [];
		ecs
			.query(P, S)
			.not(Q)
			.forEachEntity((e) => {
				seen.push(e);
				if (seen.length > 1) return;
				ecs.spawn();
				ecs.addComponent(ids[3], Q, { y: 1 });
			});
		expect(indexOf(ecs).capacity).toBeGreaterThan(capacity);
		expect(seen).toEqual(ids.slice(0, 3));
	});

	// contract: ENTITY-14
	it("a walk over the sources of an entity, after the slots grew", () => {
		const { ecs, P, Q, One } = build();
		const root = ecs.spawn();
		const ids = [1, 2, 3].map((x) => ecs.spawnBundle(P({ x })));
		for (const e of ids) ecs.relations.add(e, One, root);
		retire(ecs, LIMIT - 4);
		ecs.spawn();
		ecs.addComponent(ids[1], Q, { y: 1 });
		const seen: EntityID[] = [];
		ecs.query(P, Q).forEachRelatedTo(root, (e) => seen.push(e));
		expect(seen).toEqual([ids[1]]);
	});

	// contract: MEMORY-6, ENTITY-15
	it("a memory limit names the slots only when the slots alone do not fit", () => {
		const spawnPast = (maxBytes: number, storeBase = 0) => {
			const { ecs, P } = build({
				memory: { entities: 1, columnCapacity: 4, maxBytes, storeBase }
			});
			ecs.spawnBundle(P({ x: 1 }));
			retire(ecs, LIMIT - 1);
			return errorOf(() => ecs.spawnMany(ecs.template(P({ x: 1 })), LIMIT - 1)).category;
		};
		expect(spawnPast(200_000)).toBe(ECS_ERROR.EID_MAX_INDEX_OVERFLOW);
		const used = 230_000;
		expect(spawnPast(used)).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(spawnPast(used + 65536, 65536)).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(spawnPast(used, 65536)).toBe(ECS_ERROR.EID_MAX_INDEX_OVERFLOW);
	});
});
