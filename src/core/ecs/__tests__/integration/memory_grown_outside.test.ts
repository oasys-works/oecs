import { describe, expect, it } from "vitest";
import {
	ECS,
	ECS_ERROR,
	ECSError,
	getEntityIndex,
	SCHEDULE,
	type ComponentDef,
	type ECSMemoryOptions
} from "../../../../index";
import { snapshots } from "../../../../plugins/snapshots";
import { createEntityIndexViews, entityIndexCapacity, STORE_HEADER_OFFSETS } from "../../../store";
import { MAX_LIVE_GENERATION } from "../../entity";

const PAGE = 64 * 1024;
const LIMIT_PAGES = 48;
const MARK = 0xaa;

const ownMemory = (initial: number, maximum = 1024) =>
	new WebAssembly.Memory({ initial, maximum, shared: true });

/** Plays the module: grows the memory by itself, and remembers what it owns. */
function module(memory: WebAssembly.Memory) {
	const owned: [number, number][] = [];
	return {
		grow(pages = 1) {
			const from = memory.grow(pages) * PAGE;
			owned.push([from, from + pages * PAGE]);
			new Uint8Array(memory.buffer, from, pages * PAGE).fill(MARK);
		},
		changed: () =>
			owned.reduce(
				(sum, [from, to]) =>
					sum + new Uint8Array(memory.buffer, from, to - from).filter((b) => b !== MARK).length,
				0
			)
	};
}

const WORLDS: Record<string, () => ECSMemoryOptions> = {
	"own memory": () => ({ backing: { wasm: { memory: ownMemory(4) } } }),
	"own memory with a limit": () => ({
		maxBytes: LIMIT_PAGES * PAGE,
		backing: { wasm: { memory: ownMemory(4) } }
	}),
	"own memory that starts below the limit": () => ({
		maxBytes: LIMIT_PAGES * PAGE,
		backing: { wasm: { memory: ownMemory(LIMIT_PAGES - 4) } }
	}),
	"own memory that starts above the limit": () => ({
		maxBytes: LIMIT_PAGES * PAGE,
		backing: { wasm: { memory: ownMemory(LIMIT_PAGES + 4) } }
	}),
	"engine memory": () => ({ backing: { wasm: { maximumPages: 1024, initialPages: 4 } } })
};
const NAMES = Object.keys(WORLDS);
/** Its columns start in the last pages, so it has little room. */
const SMALL = "own memory that starts below the limit";

function build(memory: ECSMemoryOptions, fields = 16) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 1000, columnCapacity: 4, ...memory },
		plugins: [snapshots()]
	});
	const names = Array.from({ length: fields }, (_, i) => [`f${i}`, "i32"] as const);
	const C = Array.from(
		{ length: 11 },
		(_, i) => ecs.registerComponent(Object.fromEntries(names), { name: `C${i}` }) as ComponentDef
	);
	const spawnIn = (mask: number, value: number) =>
		ecs.spawnBundle(...C.filter((_, i) => (mask >> i) & 1).map((c) => c({ f0: value })));
	return { ecs, C, spawnIn };
}

/** Runs `step` until the world refuses, or until `most`. */
function until(most: number, step: (i: number) => void) {
	for (let i = 0; i < most; i++) {
		try {
			step(i);
		} catch (err) {
			return { count: i, error: err as ECSError };
		}
	}
	return { count: most, error: null };
}

function expectSameState(ecs: ECS, repeat: (world: ReturnType<typeof build>) => void) {
	const twin = build({ backing: "heap" });
	repeat(twin);
	expect([ecs.entityCount, ecs.snapshots.stateHash()]).toEqual([
		twin.ecs.entityCount,
		twin.ecs.snapshots.stateHash()
	]);
}

describe("SAFE-88 pages that a module adds stay the module's", () => {
	// contract: STORE-21, MEMORY-2
	it.each(NAMES)("when columns grow: %s", (name) => {
		const { ecs, spawnIn } = build(WORLDS[name]());
		const other = module(ecs.wasmMemory!);
		spawnIn(7, 0);
		other.grow(3);
		const { count, error } = until(4000, (i) => {
			if (i % 100 === 50) other.grow();
			spawnIn(7, i);
		});
		expect(other.changed()).toBe(0);
		if (error !== null) expect(error.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(count).toBeGreaterThan(name === SMALL ? 100 : 200);
		expectSameState(ecs, (twin) => {
			twin.spawnIn(7, 0);
			for (let i = 0; i < count; i++) twin.spawnIn(7, i);
		});
	});

	it.each(NAMES)("when archetypes are made: %s", (name) => {
		const { ecs, spawnIn } = build(WORLDS[name]());
		const other = module(ecs.wasmMemory!);
		spawnIn(1, 0);
		other.grow(3);
		const { count, error } = until(200, (i) => {
			if (i % 10 === 5) other.grow();
			spawnIn(i + 2, i);
		});
		expect(other.changed()).toBe(0);
		if (error !== null) expect(error.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(count).toBeGreaterThan(15);
		expectSameState(ecs, (twin) => {
			twin.spawnIn(1, 0);
			for (let i = 0; i < count; i++) twin.spawnIn(i + 2, i);
		});
	});

	// contract: MEMORY-2
	it.each(NAMES)("when the entity slots grow: %s", (name) => {
		const { ecs, C, spawnIn } = build({ ...WORLDS[name](), entities: 1 });
		const other = module(ecs.wasmMemory!);
		const kept = spawnIn(1, 5);
		other.grow(3);
		const { error } = until(12, (i) => {
			if (i % 2 === 1) other.grow();
			retire(ecs, 2000);
		});
		expect(other.changed()).toBe(0);
		if (error !== null) expect(error.category).toBe(ECS_ERROR.EID_MAX_INDEX_OVERFLOW);
		if (name !== SMALL) expect(slots(ecs).length).toBeGreaterThan(4096);
		if (error === null) expect(ecs.entityCount).toBe(1);
		expect(ecs.getField(kept, C[0], "f0")).toBe(5);
	});

	// contract: STORE-21
	it.each(NAMES)("when the descriptors move: %s", (name) => {
		const { ecs, spawnIn } = build(WORLDS[name](), 1);
		const other = module(ecs.wasmMemory!);
		spawnIn(1, 0);
		other.grow(3);
		const { count, error } = until(1900, (i) => spawnIn(i + 2, i));
		expect(other.changed()).toBe(0);
		if (error !== null) expect(error.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(ecs.entityCount).toBe(count + 1);
	});

	// contract: STORE-21
	it.each(NAMES.filter((name) => name !== SMALL))("when a transact goes back: %s", (name) => {
		const { ecs, C, spawnIn } = build(WORLDS[name]());
		const other = module(ecs.wasmMemory!);
		spawnIn(7, 1);
		const before = ecs.snapshots.stateHash();
		let grow = true;
		const flood = ecs.registerSystem({
			name: "flood",
			exclusive: true,
			reads: [],
			writes: [],
			spawns: [C.slice(0, 3)],
			fn: (ctx) => {
				if (grow) other.grow(2);
				for (let i = 0; i < 150; i++) {
					ctx.commands.spawn(...C.slice(0, 3).map((c) => c({ f0: i })));
					if (i % 10 === 9) ctx.flush();
				}
				throw new Error("stop");
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, flood);
		ecs.startup();
		for (let i = 0; i < 6; i++) {
			expect(() => ecs.transact(1)).toThrow("stop");
			grow = i < 2;
			expect(other.changed()).toBe(0);
			expect([ecs.entityCount, ecs.snapshots.stateHash()]).toEqual([1, before]);
		}
		for (let i = 0; i < 100; i++) spawnIn(7, i);
		expect(other.changed()).toBe(0);
	});

	// contract: STORE-21
	it.each(NAMES.filter((name) => name !== SMALL))(
		"when a transact goes back over columns on both sides: %s",
		(name) => {
			const { ecs, C, spawnIn } = build(WORLDS[name](), 32);
			const other = module(ecs.wasmMemory!);
			spawnIn(1, 1);
			other.grow();
			ecs.spawnBundle(ecs.registerTag());
			other.grow();
			for (let i = 0; i < 1000; i++) spawnIn(7, i);
			const before = ecs.snapshots.stateHash();
			const flood = ecs.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: (ctx) => {
					for (let i = 0; i < 3; i++) {
						for (const extra of C.slice(3)) ctx.commands.spawn(C[0]({ f0: i }), extra({ f0: i }));
						for (let n = 0; n < 20; n++)
							ctx.commands.spawn(...C.slice(0, 3).map((c) => c({ f0: n })));
						ctx.flush();
					}
					throw new Error("stop");
				}
			});
			ecs.addSystems(SCHEDULE.UPDATE, flood);
			ecs.startup();
			for (let i = 0; i < 3; i++) {
				expect(() => ecs.transact(1)).toThrow("stop");
				expect(other.changed()).toBe(0);
				expect([ecs.entityCount, ecs.snapshots.stateHash()]).toEqual([1002, before]);
			}
		}
	);

	it.each(NAMES)("when a capture is restored: %s", (name) => {
		const donor = build({ backing: "heap" });
		for (let i = 0; i < 2000; i++) donor.spawnIn(7, i);
		const { ecs, spawnIn } = build(WORLDS[name]());
		const other = module(ecs.wasmMemory!);
		for (let i = 0; i < 10; i++) spawnIn(7, i);
		const small = ecs.snapshots.capture();
		const before = ecs.snapshots.stateHash();
		other.grow(3);
		try {
			ecs.snapshots.restore(donor.ecs.snapshots.capture());
			expect(ecs.snapshots.stateHash()).toBe(donor.ecs.snapshots.stateHash());
		} catch (err) {
			expect((err as ECSError).category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			expect([ecs.entityCount, ecs.snapshots.stateHash()]).toEqual([10, before]);
		}
		expect(other.changed()).toBe(0);
		ecs.snapshots.restore(small);
		expect([ecs.entityCount, ecs.snapshots.stateHash()]).toEqual([10, before]);
		for (let i = 0; i < 30; i++) spawnIn(7, i);
		expect(other.changed()).toBe(0);
	});

	it("a store that is exactly full still takes an archetype without columns", () => {
		const { ecs } = build(WORLDS["own memory that starts above the limit"]());
		const Tag = ecs.registerTag();
		const { view, storeBase } = ecs.columnStore;
		view.setUint32(STORE_HEADER_OFFSETS.capacity, LIMIT_PAGES * PAGE - storeBase, true);
		module(ecs.wasmMemory!).grow();
		const e = ecs.spawnBundle(Tag);
		expect(ecs.hasComponent(e, Tag)).toBe(true);
	});

	it("a memory longer than the limit keeps all of its room", () => {
		const counts = [false, true].map((grows) => {
			const { ecs, spawnIn } = build(WORLDS["own memory that starts above the limit"]());
			const other = module(ecs.wasmMemory!);
			if (grows) other.grow(3);
			return until(4000, (i) => spawnIn(7, i)).count;
		});
		expect(counts[1]).toBe(counts[0]);
	});

	it("control: without a growth from outside, the store follows its own end", () => {
		for (const name of NAMES) {
			const { ecs, spawnIn } = build(WORLDS[name]());
			for (let i = 0; i < 100; i++) spawnIn(7, i);
			expect(ecs.columnStore.buffer.byteLength).toBe(ecs.wasmMemory!.buffer.byteLength);
			expectSameState(ecs, (twin) => {
				for (let i = 0; i < 100; i++) twin.spawnIn(7, i);
			});
		}
	});
});

function slots(ecs: ECS) {
	const { buffer, view, storeBase } = ecs.columnStore;
	const off = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
	return createEntityIndexViews(buffer, storeBase + off, entityIndexCapacity(view, off))
		.generations;
}

/** Moves `count` free slots to their last use by hand, and then uses them up. */
function retire(ecs: ECS, count: number) {
	const spawnAll = () => Array.from({ length: count }, () => ecs.spawn());
	const worn = spawnAll();
	for (const e of worn) ecs.despawn(e);
	const generations = slots(ecs);
	for (const e of worn) generations[getEntityIndex(e)] = ~MAX_LIVE_GENERATION;
	for (const e of spawnAll()) ecs.despawn(e);
}
