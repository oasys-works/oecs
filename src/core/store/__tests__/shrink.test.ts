import { describe, expect, it } from "vitest";

import {
	columnKey,
	createColumnStore,
	readStoreHeader,
	TYPE_TAG,
	type ArchetypeSpec,
	type ColumnStore
} from "..";
import {
	fixedSabAllocator,
	growableSabAllocator,
	heapArrayBufferAllocator,
	wasmMemoryAllocator,
	type InPlaceBufferAllocator
} from "../allocator";
import { createEntityIndexViews } from "../entity_index";
import { extendColumnStore } from "../extend";
import { growColumnStore } from "../grow";
import { growEntityIndex } from "../grow_index";
import { shrinkColumnStore } from "../shrink";
import { restoreColumnStore, columnStoreBytesView } from "../snapshot";

const CAP = 1 << 20;
const allocators: Record<string, () => InPlaceBufferAllocator> = {
	heap: () => heapArrayBufferAllocator(CAP),
	"growable shared": () => growableSabAllocator(CAP),
	"fixed shared": () => fixedSabAllocator(CAP),
	wasm: () => wasmMemoryAllocator(new WebAssembly.Memory({ initial: 1, maximum: 16, shared: true }))
};

const spec = (archetypeId: number, rowCapacity: number): ArchetypeSpec => ({
	archetypeId,
	componentMask: [1 << (archetypeId % 32), 0, 0, 0],
	rowCapacity,
	columns: [
		{ componentId: archetypeId, fieldId: 0, typeTag: TYPE_TAG.u8 },
		{ componentId: archetypeId, fieldId: 1, typeTag: TYPE_TAG.f64 }
	]
});

const capacityOf = (store: ColumnStore) => readStoreHeader(store.view).capacity;
const grow = (store: ColumnStore, id: number, rows: number, allocator: InPlaceBufferAllocator) =>
	growColumnStore(
		store,
		{ archetypes: [{ archetypeId: id, newRowCapacity: rows, rowCount: 0 }] },
		allocator
	).store;

for (const [name, make] of Object.entries(allocators)) {
	describe(`shrinkColumnStore, ${name}`, () => {
		function grown() {
			const allocator = make();
			const start = createColumnStore([spec(0, 16), spec(1, 16)], allocator, {
				reservedDescriptorBytes: 4096,
				storeBase: 64
			});
			const before = capacityOf(start);
			let store = grow(start, 0, 4096, allocator);
			store = extendColumnStore(store, { newArchetypes: [spec(2, 16)] }, allocator).store;
			store = grow(store, 2, 2048, allocator);
			for (const arch of store.archetypes.values())
				for (const c of arch.columnsInOrder) c.view.fill(7);
			return { allocator, before, store };
		}

		// contract: STORE-4, STORE-22
		it("gives the bytes back, and the columns stay inside the span, apart and zeroed", () => {
			const { before, store } = grown();
			const stamp = readStoreHeader(store.view).viewStamp;
			const small = shrinkColumnStore(store, () => 16)!;
			expect(capacityOf(small)).toBeLessThan(before + 1024);
			expect(readStoreHeader(small.view).viewStamp).toBe(stamp + 1);
			expect(readStoreHeader(small.view).archetypeCount).toBe(3);
			const spans = [...small.archetypes.values()]
				.flatMap((a) => a.columnsInOrder)
				.map((c) => ({ from: c.byteOff, to: c.byteOff + c.view.byteLength, c }))
				.sort((a, b) => a.from - b.from);
			expect(spans.length).toBe(6);
			spans.forEach(({ from, to, c }, i) => {
				expect(c.view.length).toBe(16);
				expect(c.view.every((v) => v === 0)).toBe(true);
				if (i > 0) expect(from).toBeGreaterThanOrEqual(spans[i - 1].to);
				expect(to).toBeLessThanOrEqual(capacityOf(small));
			});
		});

		// contract: STORE-6
		it("a later grow and a later archetype take the freed bytes, and find them zeroed", () => {
			const { allocator, store } = grown();
			const peak = capacityOf(store);
			let next = shrinkColumnStore(store, () => 16)!;
			next = grow(next, 1, 1024, allocator);
			next = extendColumnStore(next, { newArchetypes: [spec(3, 512)] }, allocator).store;
			expect(capacityOf(next)).toBeLessThan(peak);
			expect(next.buffer.byteLength).toBe(store.buffer.byteLength);
			for (const id of [1, 3])
				for (const c of next.archetypes.get(id)!.columnsInOrder)
					expect(c.view.every((v) => v === 0)).toBe(true);
		});

		it("the descriptors in the bytes agree with the views", () => {
			const { store } = grown();
			const small = shrinkColumnStore(store, (id) => (id === 1 ? 16 : 32))!;
			small.archetypes.get(2)!.columnsInOrder[1].view[31] = 5;
			const copy = restoreColumnStore(columnStoreBytesView(small).slice());
			expect([...copy.archetypes.values()].map((a) => a.rowCapacity)).toEqual([32, 16, 32]);
			expect(copy.archetypes.get(2)!.columns.get(columnKey(2, 1))!.view[31]).toBe(5);
		});

		it("a freed store that runs out of descriptor room still reuses its bytes", () => {
			const { allocator, store } = grown();
			const peak = capacityOf(store);
			let next: ColumnStore = shrinkColumnStore(store, () => 16)!;
			for (let id = 3; id < 60; id++)
				next = extendColumnStore(next, { newArchetypes: [spec(id % 256, 1)] }, allocator).store;
			expect(capacityOf(next)).toBeLessThan(peak);
			next = grow(next, 1, 64, allocator);
			expect(capacityOf(next)).toBeLessThan(peak);
		});

		// contract: STORE-22
		it("an entity index behind the columns comes back in front of them with its contents", () => {
			const allocator = make();
			const start = createColumnStore([spec(0, 16)], allocator, { entityIndexCapacity: 4 });
			const store = growEntityIndex(grow(start, 0, 4096, allocator), 8);
			const at = (s: ColumnStore) => readStoreHeader(s.view).entityIndexOff;
			const rows = (s: ColumnStore) =>
				createEntityIndexViews(s.buffer, s.storeBase + at(s), 8).rows;
			const length = (s: ColumnStore) => s.view.getUint32(at(s), true);
			rows(store).set([5, 6, 7, 8, 9, 10, 11, 12]);
			store.view.setUint32(at(store), 8, true);

			const before = at(store);
			const small = shrinkColumnStore(store, () => 16)!;
			const columns = small.archetypes.get(0)!.columnsInOrder;
			expect(at(small)).toBeLessThan(before);
			expect(at(small)).toBeLessThan(Math.min(...columns.map((c) => c.byteOff)));
			expect(length(small)).toBe(8);
			expect([...rows(small)]).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
		});

		// contract: STORE-1, STORE-6
		it("clears every byte that it frees, up to the old end of the store", () => {
			const { store } = grown();
			const end = capacityOf(store);
			expect(new Uint8Array(store.buffer, store.storeBase)[end - 1]).toBe(64);
			const small = shrinkColumnStore(store, () => 16)!;
			const from = capacityOf(small);
			const freed = new Uint8Array(small.buffer, small.storeBase + from, end - from);
			expect(freed.every((v) => v === 0)).toBe(true);
		});

		it("returns null when no capacity goes down", () => {
			const { store } = grown();
			expect(shrinkColumnStore(store, (id) => store.archetypes.get(id)!.rowCapacity)).toBeNull();
		});
	});
}
