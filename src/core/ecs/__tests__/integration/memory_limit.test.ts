import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ECS,
	ECS_ERROR,
	ECSError,
	getEntityIndex,
	SCHEDULE,
	type ECSMemoryOptions,
	type InPlaceBufferAllocator
} from "../../../../index";
import { DEV } from "../../../../dev_flag";
import { snapshots } from "../../../../plugins/snapshots";
import { fixedSabAllocator, growableSabAllocator } from "../../../../shared";
import {
	createEntityIndexViews,
	entityIndexCapacity,
	heapArrayBufferAllocator,
	StoreCapExceededError,
	STORE_HEADER_OFFSETS,
	wasmMemoryAllocator
} from "../../../store";
import { resolveECSMemory } from "../../ecs_memory";
import { MAX_LIVE_GENERATION } from "../../entity";

const KIB = 1024;
const MIB = 1024 * KIB;
const PAGE = 64 * KIB;
const LARGEST = 2 ** 31;
const LIMIT = 24 * PAGE + 4096;
const MARK = 0xaa;

const FIELDS = {
	...Object.fromEntries([..."abcdefghijklmn"].map((k) => [k, "i32"] as const)),
	o: "i16",
	p: "u8"
} as Record<string, "i32" | "i16" | "u8">;

const ownMemory = (initial: number, maximum = 1024) =>
	new WebAssembly.Memory({ initial, maximum, shared: true });

const bytesOf = (memory: WebAssembly.Memory) => new Uint8Array(memory.buffer);

function marked(initial: number, maximum?: number) {
	const memory = ownMemory(initial, maximum);
	bytesOf(memory).fill(MARK);
	return memory;
}

/** Gives a longer buffer than the store asks for, and records each request. */
function oversized() {
	const inner = growableSabAllocator(64 * MIB);
	const asked: number[] = [];
	const allocator = Object.assign(
		(bytes: number) => {
			asked.push(bytes);
			return inner(bytes + 5 * PAGE);
		},
		{ isInPlace: true as const }
	);
	return { allocator, asked };
}

const OWN: Record<string, () => ECSMemoryOptions["backing"]> = {
	"own memory": () => ({ wasm: { memory: ownMemory(4) } }),
	"own memory that starts above the limit": () => ({ wasm: { memory: ownMemory(80) } }),
	"own memory that cannot grow": () => ({ wasm: { memory: ownMemory(25, 25) } }),
	"growable allocator": () => ({ allocator: growableSabAllocator(64 * MIB) }),
	"fixed allocator": () => ({ allocator: fixedSabAllocator(8 * MIB) }),
	"allocator with a longer buffer": () => ({ allocator: oversized().allocator })
};
const ALL: typeof OWN = { heap: () => "heap", shared: () => "shared", ...OWN };

const SIZES: Record<string, ECSMemoryOptions> = {
	maxBytes: {},
	"maxBytes and entities": { entities: 1000 },
	"maxBytes and storeBase": { storeBase: 3 * PAGE },
	"all three": { entities: 1000, storeBase: 3 * PAGE }
};
const CASES = Object.keys(ALL).flatMap((backing) =>
	Object.keys(SIZES).map((size) => ({ backing, size }))
);

function build(memory: ECSMemoryOptions, onWarn?: (message: string) => void) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { columnCapacity: 16, ...memory },
		plugins: [snapshots()],
		...(onWarn && { onWarn })
	});
	const Small = ecs.registerComponent({ x: "i32" }, { name: "Small" });
	const Big = Array.from({ length: 4 }, (_, i) =>
		ecs.registerComponent(FIELDS, { name: `Big${i}` })
	);
	const Late = ecs.registerComponent({ y: "i32" }, { name: "Late" });
	const small = ecs.spawnBundle(Small({ x: 1 }));
	const spawnBig = (i: number) =>
		ecs.spawnBundle(...Big.map((C) => C({ a: i, h: -i, p: i & 255 })));
	return { ecs, Small, Big, Late, small, spawnBig };
}
type World = ReturnType<typeof build>;

const usedEnd = ({ ecs }: World) =>
	ecs.columnStore.storeBase + ecs.columnStore.view.getUint32(STORE_HEADER_OFFSETS.capacity, true);

const errorOf = (fn: () => unknown): ECSError => {
	try {
		fn();
	} catch (err) {
		return err as ECSError;
	}
	throw new Error("nothing was thrown");
};

/** Spawns until the world refuses, or until `most`. */
function fill(world: World, most = 4000) {
	for (let i = 0; i < most; i++) {
		try {
			world.spawnBig(i);
		} catch (err) {
			return { count: i, error: err as ECSError };
		}
	}
	return { count: most, error: null };
}

const stateOf = ({ ecs }: World) => [ecs.entityCount, ecs.snapshots.stateHash()];

function columnOffsets({ ecs }: World) {
	return [...ecs.columnStore.archetypes].map(([id, arch]) => [
		id,
		arch.columnsInOrder.map((c) => c.view.byteOffset)
	]);
}

describe("SAFE-88 memory.maxBytes stops every backing", () => {
	// contract: MEMORY-6
	it.each(CASES)("$backing, sized by $size", ({ backing, size }) => {
		const memory = () => ({ maxBytes: LIMIT, ...SIZES[size], backing: ALL[backing]() });
		const world = build(memory());
		const { count, error } = fill(world);
		expect(error?.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(count).toBeGreaterThan(16);
		expect(usedEnd(world)).toBeLessThanOrEqual(LIMIT);
		for (const [, arch] of world.ecs.columnStore.archetypes)
			for (const { view } of arch.columnsInOrder)
				expect(view.byteOffset + view.byteLength).toBeLessThanOrEqual(LIMIT);

		const twin = build(memory());
		fill(twin, count);
		expect(stateOf(world)).toEqual(stateOf(twin));
		expect(columnOffsets(world)).toEqual(columnOffsets(twin));
		expect(Buffer.compare(world.ecs.snapshots.capture(), twin.ecs.snapshots.capture())).toBe(0);

		for (const { ecs, Small, small } of [world, twin]) {
			const e = ecs.spawnBundle(Small({ x: 5 }));
			ecs.setField(small, Small, "x", 9);
			expect([ecs.getField(e, Small, "x"), ecs.getField(small, Small, "x")]).toEqual([5, 9]);
		}
		expect(errorOf(() => world.spawnBig(0)).category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(stateOf(world)).toEqual(stateOf(twin));
	});

	it.each(Object.keys(OWN))("a refused archetype leaves the world as it was: %s", (backing) => {
		const world = build({ entities: 1000, maxBytes: LIMIT, backing: OWN[backing]() });
		const wide = Object.fromEntries(Array.from({ length: 24000 }, (_, i) => [`f${i}`, "i32"]));
		const Huge = world.ecs.registerComponent(wide as Record<string, "i32">, { name: "Huge" });
		const before = [stateOf(world), columnOffsets(world), usedEnd(world)];
		for (let i = 0; i < 2; i++) {
			const err = errorOf(() => world.ecs.addComponent(world.small, Huge, {}));
			expect(err.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		}
		expect([stateOf(world), columnOffsets(world), usedEnd(world)]).toEqual(before);
		world.ecs.addComponent(world.small, world.Late, { y: 3 });
		expect(world.ecs.getField(world.small, world.Late, "y")).toBe(3);
	});

	it("control: a memory within the limit has the layout of a memory without a limit", () => {
		const own = (maxBytes?: number) =>
			build({ entities: 1000, maxBytes, backing: { wasm: { memory: ownMemory(4) } } });
		const built = build({
			entities: 1000,
			backing: { wasm: { maximumPages: 1024, initialPages: 4 } }
		});
		const free = build({
			entities: 1000,
			storeBase: PAGE,
			backing: { allocator: wasmMemoryAllocator(ownMemory(4)) }
		});
		const worlds = [free, built, own(), own(16 * MIB)];
		for (const world of worlds) expect(fill(world, 600).error).toBe(null);
		for (const world of worlds) {
			expect(columnOffsets(world)).toEqual(columnOffsets(free));
			expect(stateOf(world)).toEqual(stateOf(free));
		}
	});

	it("control: an allocator within the limit keeps its layout", () => {
		for (const make of [OWN["growable allocator"], OWN["fixed allocator"]]) {
			const worlds = [undefined, 16 * MIB].map((maxBytes) =>
				build({ entities: 1000, maxBytes, backing: make() })
			);
			for (const world of worlds) expect(fill(world, 600).error).toBe(null);
			expect(columnOffsets(worlds[1])).toEqual(columnOffsets(worlds[0]));
			expect(stateOf(worlds[1])).toEqual(stateOf(worlds[0]));
		}
	});

	it("own memory that is exactly as long as the limit has room for the world", () => {
		const backing = { wasm: { memory: ownMemory(16, 16) } };
		const world = build({ entities: 1000, maxBytes: 16 * PAGE, backing });
		const { count, error } = fill(world);
		expect(error?.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(count).toBeGreaterThan(16);
		expect(usedEnd(world)).toBeLessThanOrEqual(16 * PAGE);
	});

	// contract: MEMORY-6
	it("asks an allocator for nothing above the limit", () => {
		const { allocator, asked } = oversized();
		const world = build({ maxBytes: LIMIT, storeBase: PAGE, backing: { allocator } });
		expect(fill(world).error?.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(asked.length).toBeGreaterThan(2);
		expect(Math.max(...asked)).toBeLessThanOrEqual(LIMIT);
	});

	describe("own memory without maxBytes", () => {
		const planFor = (memory: WebAssembly.Memory, options: ECSMemoryOptions = {}) =>
			resolveECSMemory({ ...options, backing: { wasm: { memory } } });

		// contract: MEMORY-5
		it("is limited by its own maximum, and by the 2 GiB that a store can address", () => {
			const memory = ownMemory(2, 4);
			const plan = planFor(memory, { entities: 1000 });
			expect(plan.capBytes).toBe(null);
			for (const [bytes, cap] of [
				[256 * MIB + 1, null],
				[PAGE + LARGEST, null],
				[PAGE + LARGEST + 1, PAGE + LARGEST]
			] as const) {
				const err = errorOf(() => plan.allocator(bytes)) as unknown as StoreCapExceededError;
				expect(err).toBeInstanceOf(StoreCapExceededError);
				expect([err.requestedBytes, err.capBytes]).toEqual([bytes, cap]);
			}
			expect(memory.buffer.byteLength).toBe(2 * PAGE);
		});

		it.each([
			[{}, 300],
			[{ entities: 1000 }, 30]
		])("no text names a default limit: %o", (sizing, pages) => {
			const world = build({ ...sizing, backing: { wasm: { memory: ownMemory(4, pages) } } });
			const { error } = fill(world, 40_000);
			expect(error?.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			const texts = [error!.message, world.ecs.memoryPlan.intentLabel];
			for (const text of texts) expect(text).not.toMatch(/256|default/);
			for (const line of world.ecs.memoryPlan.derivation) expect(line).not.toMatch(/cap = /);
		});

		// contract: MEMORY-13
		it.each([
			[PAGE, undefined, 1 << 20],
			[300 * MIB, undefined, 1 << 20],
			[1024 * MIB, undefined, 1 << 20],
			[250 * MIB, 256 * MIB, 1 << 17]
		])("sizes the entity slots, storeBase %s, maxBytes %s", (storeBase, maxBytes, expected) => {
			const plan = planFor(ownMemory(2, 4), { storeBase, maxBytes });
			expect([plan.capBytes, plan.entityIndexCapacity]).toEqual([maxBytes ?? null, expected]);
		});

		it("columns past 2 GiB are STORE_CAP_EXCEEDED", () => {
			const world = build({ entities: 1, backing: { wasm: { memory: ownMemory(4) } } });
			const Wide = Array.from({ length: 4 }, (_, i) =>
				world.ecs.registerComponent(FIELDS, { name: `Wide${i}` })
			);
			const before = stateOf(world);
			world.ecs.columnStore.view.setUint32(STORE_HEADER_OFFSETS.capacity, LARGEST - 512, true);
			const err = errorOf(() => world.ecs.spawnBundle(...Wide.map((C) => C({}))));
			expect(err.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			expect(stateOf(world)).toEqual(before);
		});
	});
});

describe("SAFE-124 an engine-built memory has room for a world in its first pages", () => {
	const SIZES_IN_PAGES: [maximumPages: number, initialPages?: number][] = [
		[4],
		[8],
		[16],
		[32],
		[32, 32],
		[32, 4],
		[64, 64]
	];

	it.each(SIZES_IN_PAGES)("maximumPages %s, initialPages %s", (maximumPages, initialPages) => {
		const limit = maximumPages * PAGE;
		const world = build({
			entities: 1,
			columnCapacity: 4,
			backing: { wasm: { maximumPages, initialPages } }
		});
		const { count, error } = fill(world, 40_000);
		// The larger memory has no room for more entity slots before the columns fill it.
		expect(error?.category).toBe(
			maximumPages < 64 ? ECS_ERROR.STORE_CAP_EXCEEDED : ECS_ERROR.EID_MAX_INDEX_OVERFLOW
		);
		expect(count).toBeGreaterThan(3);
		expect(usedEnd(world)).toBeLessThanOrEqual(limit);

		const clean = build({ entities: 1, columnCapacity: 4 });
		fill(clean, count);
		expect(stateOf(world)).toEqual(stateOf(clean));
	});

	it("a world that fits in the first pages asks for no more", () => {
		const world = build({ entities: 1000, backing: { wasm: { maximumPages: 256 } } });
		expect(world.ecs.memoryPlan.wasmMemory!.buffer.byteLength).toBe(32 * PAGE);
	});
});

describe("SAFE-126 your own memory that cannot grow has room for a world in its free pages", () => {
	/** Counts the calls of `memory.grow`, and can refuse the next ones as a host without memory does. */
	function counted(memory: WebAssembly.Memory) {
		const calls = { refused: 0, refuseNext: 0 };
		const grow = memory.grow.bind(memory);
		memory.grow = (pages) => {
			try {
				if (calls.refuseNext > 0 && calls.refuseNext--) throw new RangeError("no memory");
				return grow(pages);
			} catch (err) {
				calls.refused++;
				throw err;
			}
		};
		return calls;
	}

	const FIXED: [string, number, number, ECSMemoryOptions][] = [
		["with entities", 16, 16, { entities: 1000 }],
		["without entities", 256, 256, {}],
		["above a storeBase", 16, 16, { entities: 1000, storeBase: 3 * PAGE }],
		["with a maxBytes that it cannot reach", 16, 16, { entities: 1000, maxBytes: 64 * MIB }],
		["with a few pages left", 16, 19, { entities: 1000 }]
	];

	it.each(FIXED)("columns, %s", (_, initial, maximum, options) => {
		const memory = ownMemory(initial, maximum);
		const world = build({ ...options, backing: { wasm: { memory } } });
		const { count, error } = fill(world);
		expect(count).toBeGreaterThan(16);
		if (error !== null) {
			expect(error.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			expect(error.message).toMatch(
				options.maxBytes ? /declared cap 64/ : /its own maximum is the limit/
			);
		}
		expect(usedEnd(world)).toBeLessThanOrEqual(memory.buffer.byteLength);

		const clean = build({ ...options, storeBase: 0, maxBytes: 64 * MIB, backing: "heap" });
		fill(clean, count);
		expect(stateOf(world)).toEqual(stateOf(clean));

		const before = [stateOf(world), columnOffsets(world), usedEnd(world)];
		if (error !== null) {
			expect(errorOf(() => world.spawnBig(0)).category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			expect([stateOf(world), columnOffsets(world), usedEnd(world)]).toEqual(before);
		}
	});

	it("takes the last pages when the free room needs only a part of them", () => {
		const counts = [5, 6].map(
			(maximum) =>
				fill(
					build({
						entities: 1000,
						columnCapacity: 300,
						backing: { wasm: { memory: ownMemory(4, maximum) } }
					})
				).count
		);
		expect(counts).toEqual([0, 300]);
	});

	it("archetypes, and the move of their descriptors", () => {
		const make = (backing: ECSMemoryOptions["backing"]) => {
			const ecs = ECS.create({
				deterministic: true,
				memory: { entities: 1000, columnCapacity: 4, backing },
				plugins: [snapshots()]
			});
			const C = Array.from({ length: 11 }, (_, i) =>
				ecs.registerComponent({ x: "i32" }, { name: `C${i}` })
			);
			for (let i = 1; i < 1900; i++)
				ecs.spawnBundle(...C.filter((_, bit) => (i >> bit) & 1).map((c) => c({ x: i })));
			return [ecs.entityCount, ecs.columnStore.archetypes.size, ecs.snapshots.stateHash()];
		};
		const memory = ownMemory(64, 64);
		const calls = counted(memory);
		expect(make({ wasm: { memory } })).toEqual(make("heap"));
		expect(calls.refused).toBe(0);
	});

	// contract: STORE-3
	it("entity slots", () => {
		const { ecs, Small, small } = build({
			entities: 1,
			columnCapacity: 4,
			backing: { wasm: { memory: ownMemory(8, 8) } }
		});
		retire(ecs, 4095);
		retire(ecs, 100);
		expect(slots(ecs).length).toBe(8192);
		expect(ecs.getField(small, Small, "x")).toBe(1);
	});

	it("leaves the pages alone that a module took up to the maximum", () => {
		const memory = ownMemory(16, 20);
		const world = build({ entities: 1000, backing: { wasm: { memory } } });
		const from = memory.grow(3) * PAGE;
		bytesOf(memory).fill(MARK, from);
		const { count, error } = fill(world);
		expect(count).toBeGreaterThan(16);
		expect(error?.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(
			bytesOf(memory)
				.subarray(from)
				.every((b) => b === MARK)
		).toBe(true);
	});

	it("a refusal that passes does not stop the world later", () => {
		const memory = ownMemory(8);
		const calls = counted(memory);
		calls.refuseNext = 1;
		const world = build({ entities: 1000, backing: { wasm: { memory } } });
		expect(fill(world).error?.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(calls.refused).toBe(1);
		expect(fill(world, 3000)).toEqual({ count: 3000, error: null });
		expect(memory.buffer.byteLength).toBeGreaterThan(8 * PAGE);
	});

	// contract: STORE-5
	it("control: after a refusal, a smaller archetype has the place it had before", () => {
		const offsets = [false, true].map((refuses) => {
			const memory = ownMemory(4, 20);
			const world = build({ columnCapacity: 256, entities: 1000, backing: { wasm: { memory } } });
			if (refuses) {
				const fields = Array.from({ length: 1400 }, (_, i) => [`f${i}`, "i32"] as const);
				const Huge = world.ecs.registerComponent(Object.fromEntries(fields), { name: "Huge" });
				const err = errorOf(() => world.ecs.spawnBundle(Huge()));
				expect(err.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			}
			for (let i = 0; i < 100; i++) world.spawnBig(i);
			return columnOffsets(world).map(([, columns]) => columns);
		});
		expect(offsets[1]).toEqual(offsets[0]);
	});
});

describe("SAFE-88 the store stays inside its part of your own memory", () => {
	function expectOutsideUntouched(memory: WebAssembly.Memory, base: number, limit: number) {
		const bytes = bytesOf(memory);
		const wrong = [];
		for (let i = 0; i < bytes.length; i++) {
			if (i === base) i = limit;
			if (bytes[i] !== MARK) wrong.push(i);
		}
		expect(wrong).toEqual([]);
	}

	it.each([
		["with entities", { entities: 1000 }, PAGE],
		["without entities", {}, PAGE],
		["above a storeBase", { storeBase: 5 * PAGE }, 5 * PAGE]
	] as const)("columns, %s", (_, options, base) => {
		const memory = marked(40);
		const world = build({ ...options, maxBytes: LIMIT, backing: { wasm: { memory } } });
		const { count, error } = fill(world);
		expect(error?.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expectOutsideUntouched(memory, base, LIMIT);

		const clean = build({ ...options, maxBytes: 64 * MIB, backing: "heap" });
		fill(clean, count);
		expect(stateOf(world)).toEqual(stateOf(clean));
	});

	// contract: STORE-6
	it("a column starts zeroed on memory that held other bytes", () => {
		const memory = marked(40);
		const world = build({ entities: 1000, maxBytes: LIMIT, backing: { wasm: { memory } } });
		for (let i = 0; i < 2; i++) world.spawnBig(i);
		const columns = [...world.ecs.columnStore.archetypes.values()].flatMap((a) => a.columnsInOrder);
		expect(columns.length).toBeGreaterThan(60);
		for (const { view } of columns)
			expect(view.subarray(2).every((value) => value === 0)).toBe(true);
	});

	it("more entity slots", () => {
		const memory = marked(40);
		const limit = 5 * PAGE;
		const world = build({
			entities: 1,
			columnCapacity: 4,
			maxBytes: limit,
			backing: { wasm: { memory } }
		});
		retire(world.ecs, 4095);
		retire(world.ecs, 100);
		const { ecs, Small, small } = world;
		expect(slots(ecs).length).toBe(8192);
		retire(ecs, 4096 - 101);
		const err = errorOf(() => retire(ecs, 4000));
		expect(err.category).toBe(ECS_ERROR.EID_MAX_INDEX_OVERFLOW);
		expect(err.message).toMatch(/Raise memory\.maxBytes/);
		expect(ecs.getField(small, Small, "x")).toBe(1);
		expectOutsideUntouched(memory, PAGE, limit);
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

describe("SAFE-88 a limit too small for an empty world", () => {
	// contract: MEMORY-8
	it.each(Object.keys(ALL))("is STORE_CAP_EXCEEDED: %s", (backing) => {
		for (const memory of [
			{ entities: 1, maxBytes: 1024 },
			{ entities: 1, maxBytes: 8 * PAGE, storeBase: 8 * PAGE },
			{ entities: 1, maxBytes: 8 * PAGE, storeBase: 80 * PAGE }
		]) {
			const err = errorOf(() => new ECS({ memory: { ...memory, backing: ALL[backing]() } }));
			expect(err).toBeInstanceOf(ECSError);
			expect(err.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		}
	});

	it("writes nothing to your own memory", () => {
		const memory = marked(4);
		const options = { entities: 1, maxBytes: 2 * PAGE, backing: { wasm: { memory } } };
		expect(errorOf(() => new ECS({ memory: options })).category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(memory.buffer.byteLength).toBe(4 * PAGE);
		expect(bytesOf(memory).every((b) => b === MARK)).toBe(true);
	});
});

describe("SAFE-88 the largest limit", () => {
	it.each(Object.keys(ALL))("more than 2 GiB is refused when the world is made: %s", (backing) => {
		for (const maxBytes of [LARGEST + 1, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
			for (const sizing of [{}, { entities: 1000 }]) {
				const err = errorOf(
					() => new ECS({ memory: { ...sizing, maxBytes, backing: ALL[backing]() } })
				);
				expect(err.category).toBe(ECS_ERROR.INVALID_MEMORY_OPTIONS);
				expect(err.message).toContain(String(maxBytes));
				expect(err.message).toContain("2147483648");
			}
		}
	});

	it.each(Object.keys(ALL))("control: exactly 2 GiB is taken: %s", (backing) => {
		const plan = resolveECSMemory({ maxBytes: LARGEST, backing: ALL[backing]() });
		expect(plan.capBytes).toBe(LARGEST);
	});

	it("more pages than 2 GiB are refused, and the error names the most", () => {
		for (const maximumPages of [32769, 65536, 70000]) {
			const err = errorOf(
				() => new ECS({ memory: { entities: 1, backing: { wasm: { maximumPages } } } })
			);
			expect(err.category).toBe(ECS_ERROR.INVALID_MEMORY_OPTIONS);
			expect(err.message).toContain("32768");
		}
	});

	/** A world that believes it has used almost all that a store can address. */
	function almostFull(maxBytes?: number) {
		const onWarn = vi.fn();
		const allocator: InPlaceBufferAllocator = heapArrayBufferAllocator(4 * MIB);
		const world = build({ entities: 1, maxBytes, backing: { allocator } }, onWarn);
		world.ecs.columnStore.view.setUint32(STORE_HEADER_OFFSETS.capacity, LARGEST - 512, true);
		return { ...world, onWarn };
	}

	it.each([undefined, LARGEST])("columns past 2 GiB are STORE_CAP_EXCEEDED: %s", (maxBytes) => {
		const world = almostFull(maxBytes);
		const before = stateOf(world);
		expect(errorOf(() => world.spawnBig(1)).category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(stateOf(world)).toEqual(before);
	});

	// contract: STORE-8, ENTITY-15
	it.each([undefined, LARGEST])(
		"slots past 2 GiB do not ask for a higher limit: %s",
		(maxBytes) => {
			const { ecs, onWarn } = almostFull(maxBytes);
			retire(ecs, 4095);
			const err = errorOf(() => ecs.spawn());
			expect(err.category).toBe(ECS_ERROR.EID_MAX_INDEX_OVERFLOW);
			const texts = [err.message, ...onWarn.mock.calls.map(([message]) => message as string)];
			expect(texts.length).toBe(DEV ? 2 : 1);
			for (const text of texts) {
				expect(text).toMatch(/new world/);
				expect(text).not.toMatch(/Raise memory/);
			}
		}
	);

	it("control: slots stopped by the maximum of your own memory ask for a higher one", () => {
		const { ecs } = build({
			entities: 1,
			columnCapacity: 4,
			maxBytes: LARGEST,
			backing: { wasm: { memory: ownMemory(4, 4) } }
		});
		retire(ecs, 4095);
		expect(errorOf(() => ecs.spawn()).message).toMatch(/Raise .*the maximum of the wasm memory/);
	});
});

describe("SAFE-125 a new archetype on WASM memory takes only its own bytes", () => {
	const manyShapes = (memory: ECSMemoryOptions, between?: (shape: number) => void) => {
		const ecs = ECS.create({ deterministic: true, memory, plugins: [snapshots()] });
		const defs = Array.from({ length: 8 }, (_, i) =>
			ecs.registerComponent({ x: "i32" }, { name: `C${i}` })
		);
		for (let shape = 1; shape < 256; shape++) {
			const bundles = defs.filter((_, i) => (shape >> i) & 1).map((C) => C({ x: shape }));
			ecs.spawnBundle(...bundles);
			between?.(shape);
		}
		return ecs;
	};
	const spanOf = (ecs: ECS) => ecs.columnStore.view.getUint32(STORE_HEADER_OFFSETS.capacity, true);
	const sizing = { entities: 1000, columnCapacity: 4 };
	const WASM: Record<string, () => ECSMemoryOptions> = {
		"built by the engine": () => ({ backing: { wasm: { maximumPages: 1024 } } }),
		"built by the engine from one page": () => ({
			backing: { wasm: { maximumPages: 1024, initialPages: 1 } }
		}),
		"of the caller": () => ({ backing: { wasm: { memory: ownMemory(4) } } }),
		"of the caller, above a storeBase": () => ({
			storeBase: 3 * PAGE,
			backing: { wasm: { memory: ownMemory(4) } }
		})
	};

	it.each(Object.keys(WASM))("memory %s", (name) => {
		const heap = manyShapes(sizing);
		const world = manyShapes({ ...sizing, ...WASM[name]() });
		expect(spanOf(world)).toBe(spanOf(heap));
		expect(world.snapshots.stateHash()).toBe(heap.snapshots.stateHash());
	});

	it("leaves the pages of a module alone, and packs the columns between them", () => {
		const memory = marked(40);
		const pages: number[] = [];
		const world = manyShapes({ ...sizing, backing: { wasm: { memory } } }, (shape) => {
			if (shape % 50 !== 0) return;
			const from = memory.buffer.byteLength;
			memory.grow(1);
			bytesOf(memory).fill(MARK, from, from + PAGE);
			pages.push(from);
		});
		for (const from of pages)
			expect(
				bytesOf(memory)
					.subarray(from, from + PAGE)
					.every((b) => b === MARK)
			).toBe(true);
		const heap = manyShapes(sizing);
		expect(world.snapshots.stateHash()).toBe(heap.snapshots.stateHash());
		expect(spanOf(world)).toBeLessThan(spanOf(heap) + (2 * pages.length + 1) * PAGE);
	});
});

describe("a world without maxBytes has no limit of our choice", () => {
	const Column = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, "f64"]));
	const large = (memory: ECSMemoryOptions) => {
		const ecs = ECS.create({ memory: { columnCapacity: 1 << 20, ...memory } });
		const Large = ecs.registerComponent(Column as Record<string, "f64">, { name: "Large" });
		const e = ecs.spawnBundle(Large({ f39: 7 }));
		return ecs.getField(e, Large, "f39");
	};
	afterEach(() => void vi.unstubAllGlobals());

	/** A runtime that refuses a buffer longer than `most`. */
	function refuseAbove(most: number) {
		const asked: number[] = [];
		for (const name of ["ArrayBuffer", "SharedArrayBuffer"] as const)
			vi.stubGlobal(
				name,
				new Proxy(globalThis[name], {
					construct(target, args) {
						const bytes = Math.max(args[0], args[1]?.maxByteLength ?? 0);
						asked.push(bytes);
						if (bytes > most) throw new RangeError("Array buffer allocation failed");
						return Reflect.construct(target, args);
					}
				})
			);
		return asked;
	}

	it.each(["heap", "shared"] as const)("a %s world goes past 256 MiB", (backing) => {
		expect(large({ backing })).toBe(7);
		expect(resolveECSMemory({ backing }).capBytes).toBe(LARGEST);
	});

	it.each([
		["growableSabAllocator", growableSabAllocator],
		["fixedSabAllocator", fixedSabAllocator],
		["heapArrayBufferAllocator", heapArrayBufferAllocator]
	])("%s without an argument goes past 256 MiB", (_, make) => {
		expect(large({ backing: { allocator: make() } })).toBe(7);
	});

	// contract: MEMORY-4
	it.each(["heap", "shared"] as const)("takes less when the runtime refuses, %s", (backing) => {
		refuseAbove(300 * MIB);
		const world = build({ backing });
		expect(world.ecs.memoryPlan.capBytes).toBe(256 * MIB);
		const { error } = fill(world, 40);
		expect(error).toBe(null);
		const err = errorOf(() => large({ backing }));
		expect(err.category).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(err.message).toContain("256.0 MiB");
	});

	it("takes less when the runtime refuses, with an entity count too", () => {
		refuseAbove(300 * MIB);
		const { capBytes, derivation } = resolveECSMemory({ entities: 1000 });
		expect(capBytes).toBe(256 * MIB);
		expect(derivation.join("\n")).toContain("the runtime refused to reserve more");
	});

	// contract: MEMORY-4
	it("control: the size that the developer gives is never changed", () => {
		refuseAbove(300 * MIB);
		expect(() => build({ maxBytes: 400 * MIB })).toThrow(RangeError);
		expect(build({ maxBytes: 300 * MIB }).ecs.memoryPlan.capBytes).toBe(300 * MIB);
	});

	// contract: MEMORY-4
	it("gives the runtime's error when it refuses every size", () => {
		const asked = refuseAbove(MIB);
		expect(() => build({})).toThrow(RangeError);
		expect(asked.length).toBeLessThan(20);
	});
});

describe("GOOD-4: memory.entities sets no byte limit", () => {
	const wide = (ecs: ECS, parts: number) =>
		Array.from({ length: parts }, (_, i) =>
			ecs.registerComponent({ x: "f32", y: "f32", z: "f32" }, { name: `C${i}` })
		);

	// contract: MEMORY-14
	it.each([
		["heap", 10_000, 12],
		["heap", 100_000, 8],
		["shared", 100_000, 8]
	] as const)(
		"a %s world takes the %i entities that it was made for",
		(backing, entities, parts) => {
			const ecs = ECS.create({ memory: { entities, backing } });
			const defs = wide(ecs, parts);
			const template = ecs.template(...defs.map((def) => def({ x: 1, y: 2, z: 3 })));
			for (let i = 0; i < entities; i++) ecs.spawn(template);
			expect(ecs.query(...defs).entityCount).toBe(entities);
		}
	);

	it.each(["heap", "shared"] as const)("a %s world takes many combinations", (backing) => {
		const ecs = ECS.create({ memory: { entities: 50_000, backing } });
		const defs = wide(ecs, 100);
		for (const def of defs) ecs.spawnBundle(def({ x: 1 }));
		expect(ecs.query(defs[99]).entityCount).toBe(1);
	});

	describe("rows for each combination", () => {
		const Wide = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`f${i}`, "f64"]));
		const start = (memory: ECSMemoryOptions) => {
			const ecs = ECS.create({ memory });
			const Data = ecs.registerComponent(Wide as Record<string, "f64">, { name: "Data" });
			const tags = Array.from({ length: 10 }, (_, i) => ecs.registerTag({ name: `T${i}` }));
			const bundle = (k: number) =>
				[Data({ f0: k }), ...tags.filter((_, i) => k & (1 << i))] as const;
			const rows = () =>
				[...ecs.columnStore.archetypes.values()]
					.filter((arch) => arch.columnsInOrder.length > 0)
					.map((arch) => arch.rowCapacity)
					.sort((x, y) => y - x);
			return { ecs, bundle, rows, Data };
		};

		it.each([{}, { archetypes: 1 }])("one entity in each of many combinations: %o", (more) => {
			const { ecs, bundle, Data } = start({ entities: 1 << 20, ...more });
			for (let k = 0; k < 1000; k++) ecs.spawnBundle(...bundle(k));
			expect(ecs.query(Data).entityCount).toBe(1000);
		});

		// contract: MEMORY-9
		it("the first ones that outgrow their rows get their whole share at once", () => {
			const { ecs, bundle, rows } = start({ entities: 32_000, archetypes: 2 });
			for (let k = 0; k < 4; k++) {
				const template = ecs.template(...bundle(k));
				for (let i = 0; i < 1025; i++) ecs.spawn(template);
			}
			ecs.spawnBundle(...bundle(4));
			expect(rows()).toEqual([16_384, 16_384, 2048, 2048, 1024]);
		});

		// contract: MEMORY-9
		it("and so do the ones that outgrow them in one flush", () => {
			const { ecs, bundle, rows } = start({ entities: 32_000, archetypes: 2 });
			for (const k of [0, 1, 3, 7]) ecs.spawnMany(ecs.template(...bundle(k)), 1024);
			ecs.addSystems(
				SCHEDULE.UPDATE,
				ecs.registerSystem({
					name: "spawner",
					reads: [],
					writes: [],
					exclusive: true,
					fn(ctx) {
						for (const k of [7, 3, 1, 0]) ctx.commands.spawn(...bundle(k));
					}
				})
			);
			ecs.startup();
			ecs.update(1 / 60);
			expect(rows()).toEqual([16_384, 16_384, 2048, 2048]);
		});

		it("control: columnCapacity is the first room of every combination", () => {
			const { ecs, bundle, rows } = start({ entities: 32_000, columnCapacity: 4096 });
			for (let k = 0; k < 3; k++) ecs.spawnBundle(...bundle(k));
			expect(rows()).toEqual([4096, 4096, 4096]);
		});
	});

	// contract: MEMORY-14
	it.each(["heap", "shared"] as const)("has the limit of a %s world without it", (backing) => {
		for (const entities of [1, 1000, 1 << 20]) {
			const plan = resolveECSMemory({ entities, backing });
			expect(plan.capBytes).toBe(LARGEST);
			expect(plan.derivation.join("\n")).toContain("the most that a world can use");
		}
	});

	it.each(["heap", "shared"] as const)(
		"control: maxBytes beside it is the limit, %s",
		(backing) => {
			const plan = resolveECSMemory({ entities: 1 << 20, maxBytes: 64 * MIB, backing });
			expect(plan.capBytes).toBe(64 * MIB);
			expect(plan.derivation.join("\n")).toContain("64.0 MiB");
		}
	);

	// contract: MEMORY-10
	it("refuses bytesPerEntity, which only shaped that limit, and names maxBytes", () => {
		for (const more of [{}, { entities: 100 }, { entities: 100, maxBytes: MIB }]) {
			const options: ECSMemoryOptions = Object.assign({ bytesPerEntity: 64 }, more);
			const err = errorOf(() => ECS.create({ memory: options }));
			expect(err.category).toBe(ECS_ERROR.INVALID_MEMORY_OPTIONS);
			expect(err.message).toContain("memory.bytesPerEntity");
			expect(err.message).toContain("memory.maxBytes");
		}
	});
});

describe("SAFE-88 the text of a refused growth", () => {
	// contract: MEMORY-5
	it("names no number of bytes as the limit when the memory does not tell one", () => {
		const own = build({ backing: { wasm: { memory: ownMemory(4, 30) } }, entities: 1000 });
		expect(fill(own, 40_000).error?.message).toMatch(/exceeds the backing's ceiling/);
		const capped = build({ maxBytes: 4 * MIB });
		expect(fill(capped, 40_000).error?.message).toMatch(/exceeds the 4194304-byte cap/);
	});
});
