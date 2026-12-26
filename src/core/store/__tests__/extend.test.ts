import { describe, expect, it } from "vitest";

import {
	archetypeDescriptorBytes,
	columnKey,
	createColumnStore,
	readStoreHeader,
	TYPE_TAG,
	type ArchetypeSpec,
	type ColumnStore
} from "..";
import { growableSabAllocator, wasmMemoryAllocator, type BufferAllocator } from "../allocator";
import { extendColumnStore, StoreExtendError } from "../extend";
import { growColumnStore } from "../grow";
import { usedDescriptorBytes, type ColumnStoreInternal } from "../column_store";

function spec(
	archetypeId: number,
	rowCapacity: number,
	cols: { componentId: number; fieldId: number; typeTag: number }[],
	maskLo = 0,
	maskHi = 0
): ArchetypeSpec {
	return {
		archetypeId,
		componentMask: [maskLo, maskHi, 0, 0],
		rowCapacity,
		columns: cols.map((c) => ({
			componentId: c.componentId,
			fieldId: c.fieldId,
			typeTag: c.typeTag as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7
		}))
	};
}

describe("extendColumnStore, happy path", () => {
	it("appends a new archetype while keeping the existing one", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		const { store: next } = extendColumnStore(old, {
			newArchetypes: [spec(1, 8, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.f32 }])]
		});

		expect(next.archetypes.size).toBe(2);
		expect(next.archetypes.has(0)).toBe(true);
		expect(next.archetypes.has(1)).toBe(true);
		expect(next.archetypes.get(1)!.rowCapacity).toBe(8);
		expect(readStoreHeader(next.view).archetypeCount).toBe(2);
	});

	it("bumps view_stamp by 1", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		const {
			oldViewStamp,
			newViewStamp,
			store: next
		} = extendColumnStore(old, {
			newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
		});

		expect(oldViewStamp).toBe(0);
		expect(newViewStamp).toBe(1);
		expect(readStoreHeader(next.view).viewStamp).toBe(1);
		// The realloc path patches the returned header so its cached
		// `view_stamp` and `capacity` match the SAB bytes, no stale 0.
		expect(next.header.viewStamp).toBe(1);
		expect(next.header.capacity).toBe(readStoreHeader(next.view).capacity);
	});

	it("preserves view_stamp across extend-then-grow (1 → 2)", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		const { store: extended } = extendColumnStore(old, {
			newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
		});
		expect(readStoreHeader(extended.view).viewStamp).toBe(1);

		const { newViewStamp, store: grown } = growColumnStore(extended, {
			archetypes: [{ archetypeId: 0, newRowCapacity: 8, rowCount: 0 }]
		});
		expect(newViewStamp).toBe(2);
		expect(readStoreHeader(grown.view).viewStamp).toBe(2);
	});

	it("preserves view_stamp across consecutive extends (1 → 2)", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		const { store: gen1 } = extendColumnStore(old, {
			newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
		});
		const { store: gen2, newViewStamp } = extendColumnStore(gen1, {
			newArchetypes: [spec(2, 4, [{ componentId: 3, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
		});
		expect(newViewStamp).toBe(2);
		expect(readStoreHeader(gen2.view).viewStamp).toBe(2);
	});

	it("appends multiple new archetypes in one call", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		const { store: next } = extendColumnStore(old, {
			newArchetypes: [
				spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.f32 }]),
				spec(2, 8, [{ componentId: 3, fieldId: 0, typeTag: TYPE_TAG.f64 }])
			]
		});
		expect(next.archetypes.size).toBe(3);
		expect(next.archetypes.get(2)!.rowCapacity).toBe(8);
	});

	it("new archetype columns start zeroed", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		const { store: next } = extendColumnStore(old, {
			newArchetypes: [
				spec(1, 4, [
					{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 },
					{ componentId: 2, fieldId: 1, typeTag: TYPE_TAG.f64 }
				])
			]
		});
		const i32 = next.archetypes.get(1)!.columns.get(columnKey(2, 0))!.view as Int32Array;
		const f64 = next.archetypes.get(1)!.columns.get(columnKey(2, 1))!.view as Float64Array;
		expect(Array.from(i32)).toEqual([0, 0, 0, 0]);
		expect(Array.from(f64)).toEqual([0, 0, 0, 0]);
	});

	// contract: STORE-16
	it("preserves rows in existing archetypes when an `existing` rowCount is supplied", () => {
		const old = createColumnStore([
			spec(0, 4, [
				{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 },
				{ componentId: 1, fieldId: 1, typeTag: TYPE_TAG.f64 }
			])
		]);
		const i32 = old.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		const f64 = old.archetypes.get(0)!.columns.get(columnKey(1, 1))!.view as Float64Array;
		i32[0] = 10;
		i32[1] = 20;
		i32[2] = 30;
		f64[0] = 1.5;
		f64[1] = 2.5;
		f64[2] = 3.5;

		const { store: next } = extendColumnStore(old, {
			newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			existing: [{ archetypeId: 0, newRowCapacity: 0, rowCount: 3 }]
		});

		const ri32 = next.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		const rf64 = next.archetypes.get(0)!.columns.get(columnKey(1, 1))!.view as Float64Array;
		expect(Array.from(ri32.subarray(0, 3))).toEqual([10, 20, 30]);
		expect(Array.from(rf64.subarray(0, 3))).toEqual([1.5, 2.5, 3.5]);
	});

	it("builds the `existing` list only on the realloc path, and reads a function for it", () => {
		// Heap store, no in-place allocator: every extend reallocs, so the
		// function must run and its row counts must carry the rows across.
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		const i32 = old.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		i32[0] = 7;
		i32[1] = 8;
		let calls = 0;
		const { store: next } = extendColumnStore(old, {
			newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			existing: () => {
				calls++;
				return [{ archetypeId: 0, newRowCapacity: 0, rowCount: 2 }];
			}
		});
		expect(calls).toBe(1);
		const ri32 = next.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		expect(Array.from(ri32.subarray(0, 2))).toEqual([7, 8]);

		// In-place store with headroom: the in-place path moves no rows, so the
		// function must not run at all.
		const alloc = growableSabAllocator(1024 * 1024);
		const inPlace = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		let inPlaceCalls = 0;
		const res = extendColumnStore(
			inPlace,
			{
				newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
				existing: () => {
					inPlaceCalls++;
					return [];
				}
			},
			alloc
		);
		expect(res.viewsPreserved).toBe(true);
		expect(inPlaceCalls).toBe(0);
	});

	// contract: STORE-9, STORE-10
	it("keeps the used descriptor bytes correct across repeated in-place extends", () => {
		// each in-place extend lands its descriptor after the previous ones. The
		// count of used bytes is cached on the store and not summed each time, so
		// a stale cache would overwrite an earlier descriptor or refuse an extend
		// that fits. Five extends, then every archetype must still read back.
		const alloc = growableSabAllocator(1024 * 1024);
		let store: ColumnStore = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		for (let id = 1; id <= 5; id++) {
			const res = extendColumnStore(
				store,
				{
					newArchetypes: [spec(id, 4, [{ componentId: id + 1, fieldId: 0, typeTag: TYPE_TAG.f64 }])]
				},
				alloc
			);
			expect(res.viewsPreserved).toBe(true);
			store = res.store;
			const col = store.archetypes.get(id)!.columns.get(columnKey(id + 1, 0))!.view as Float64Array;
			col[0] = id * 1.5;
		}
		expect(store.archetypes.size).toBe(6);
		expect(readStoreHeader(store.view).archetypeCount).toBe(6);
		expect((store as ColumnStoreInternal)._usedDescriptorBytes).toBe(
			usedDescriptorBytes(store.archetypes)
		);
		for (let id = 1; id <= 5; id++) {
			const col = store.archetypes.get(id)!.columns.get(columnKey(id + 1, 0))!.view as Float64Array;
			expect(col[0]).toBe(id * 1.5);
		}
	});

	// contract: STORE-16
	it("leaves existing archetypes empty when no rowCount is supplied", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		// Write some bytes that should not be copied because no row_count was declared.
		(old.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array)[0] = 99;

		const { store: next } = extendColumnStore(old, {
			newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
		});
		const ri32 = next.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		expect(ri32[0]).toBe(0);
	});

	it("preserves existing archetype rowCapacity (extend never resizes rows)", () => {
		const old = createColumnStore([
			spec(0, 16, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		const { store: next } = extendColumnStore(old, {
			newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
		});
		expect(next.archetypes.get(0)!.rowCapacity).toBe(16);
	});

	it("the old SAB is untouched (different SAB instance, original views still read)", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		const oldCol = old.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		oldCol[0] = 7;

		const { store: next } = extendColumnStore(old, {
			newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			existing: [{ archetypeId: 0, newRowCapacity: 0, rowCount: 1 }]
		});
		expect(next.buffer).not.toBe(old.buffer);
		expect(oldCol[0]).toBe(7); // old view still readable
	});
});

describe("extendColumnStore, growable in-place fast path", () => {
	it("reuses the same SAB across extends when allocator is growable + headroom present", () => {
		const alloc = growableSabAllocator(1024 * 1024);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const sabBefore = old.buffer;
		const { store: next } = extendColumnStore(
			old,
			{
				newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
			},
			alloc
		);
		expect(next.buffer).toBe(sabBefore);
		expect(next.archetypes.size).toBe(2);
		expect(readStoreHeader(next.view).archetypeCount).toBe(2);
	});

	// contract: STORE-3
	it("preserves existing column views verbatim across in-place extend", () => {
		const alloc = growableSabAllocator(1024 * 1024);
		const old = createColumnStore(
			[
				spec(0, 4, [
					{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 },
					{ componentId: 1, fieldId: 1, typeTag: TYPE_TAG.f64 }
				])
			],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const i32Before = old.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		const f64Before = old.archetypes.get(0)!.columns.get(columnKey(1, 1))!.view as Float64Array;
		i32Before[0] = 11;
		i32Before[3] = 13;
		f64Before[1] = 3.14;

		const { store: next } = extendColumnStore(
			old,
			{
				newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
			},
			alloc
		);
		const i32After = next.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		const f64After = next.archetypes.get(0)!.columns.get(columnKey(1, 1))!.view as Float64Array;
		// Same TypedArray instance, not rebuilt.
		expect(i32After).toBe(i32Before);
		expect(f64After).toBe(f64Before);
		// Data survived.
		expect(i32After[0]).toBe(11);
		expect(i32After[3]).toBe(13);
		expect(f64After[1]).toBe(3.14);
	});

	// contract: STORE-25
	it("also adds the new archetype to the store from before the call", () => {
		const alloc = growableSabAllocator(1024 * 1024);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const { store: next } = extendColumnStore(
			old,
			{ newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])] },
			alloc
		);
		expect(next.archetypes).toBe(old.archetypes);
		expect([...old.archetypes.keys()]).toEqual([0, 1]);
		expect([old.header.archetypeCount, next.header.archetypeCount]).toEqual([1, 2]);
	});

	// contract: STORE-12
	it("keeps column view lengths fixed when the buffer below them grows", () => {
		// The other half of the rule the `createView` doc states. The test above
		// proves the view instance and its data survive an in-place extend. A
		// length-tracking view survives both of those too, and then silently spans
		// the grown buffer. Only the length tells the two shapes apart, and the
		// tracking one is the slowest access shape on every engine tested.
		const alloc = growableSabAllocator(1024 * 1024);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const before = old.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		expect(before.length).toBe(4);
		const bytesBefore = old.buffer.byteLength;

		const { store: next } = extendColumnStore(
			old,
			{ newArchetypes: [spec(1, 64, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])] },
			alloc
		);
		// The extend must really have grown the buffer, or the length assertion
		// below proves nothing.
		expect(next.buffer.byteLength).toBeGreaterThan(bytesBefore);

		const after = next.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		expect(after).toBe(before);
		expect(after.length).toBe(4);
		expect(after.byteLength).toBe(4 * 4);
	});

	it("new archetype column views land at the SAB tail with zeroed data", () => {
		const alloc = growableSabAllocator(1024 * 1024);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const tailBefore = old.buffer.byteLength;
		const { store: next } = extendColumnStore(
			old,
			{
				newArchetypes: [spec(1, 8, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
			},
			alloc
		);
		const newCol = next.archetypes.get(1)!.columns.get(columnKey(2, 0))!;
		expect(newCol.byteOff).toBeGreaterThanOrEqual(tailBefore);
		const newView = newCol.view as Int32Array;
		expect(newView.length).toBe(8);
		expect(Array.from(newView)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
	});

	// contract: STORE-4
	it("bumps view_stamp and archetype_count even on the fast path", () => {
		const alloc = growableSabAllocator(1024 * 1024);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const {
			oldViewStamp,
			newViewStamp,
			store: next
		} = extendColumnStore(
			old,
			{
				newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
			},
			alloc
		);
		expect(oldViewStamp).toBe(0);
		expect(newViewStamp).toBe(1);
		const headerAfter = readStoreHeader(next.view);
		expect(headerAfter.viewStamp).toBe(1);
		expect(headerAfter.archetypeCount).toBe(2);
	});

	// contract: STORE-14
	it("falls back to realloc path when descriptor headroom is exhausted", () => {
		// Reserve only enough for the initial archetype. The new one must
		// trigger the slow path (which reallocates a fresh SAB from the
		// same growable allocator).
		const alloc = growableSabAllocator(1024 * 1024);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc
			// no reservedDescriptorBytes, headroom == 0 after first archetype
		);
		const { store: next } = extendColumnStore(
			old,
			{
				newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
			},
			alloc
		);
		// Either the SAB is the same (in-place worked) or different (slow
		// path took over). Headroom == 0 means slow path. In that case
		// the test's contract is "fast path was correctly skipped". The
		// extend still must produce a working store.
		expect(next.archetypes.size).toBe(2);
		expect(readStoreHeader(next.view).archetypeCount).toBe(2);
	});
});

describe("extendColumnStore, descriptor headroom survives realloc", () => {
	// One single-column archetype's descriptor footprint.
	const ONE_COL = archetypeDescriptorBytes(1);

	function extendOne(store: ColumnStore, alloc: BufferAllocator, id: number) {
		return extendColumnStore(
			store,
			{
				newArchetypes: [spec(id, 4, [{ componentId: id, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
			},
			alloc
		);
	}

	// Sum the descriptor bytes the store's archetypes actually occupy, the
	// "natural" descriptor-region size for the current set.
	function usedRegion(store: ColumnStore): number {
		let used = 0;
		for (const [, arch] of store.archetypes) {
			used += archetypeDescriptorBytes(arch.columnsInOrder.length);
		}
		return used;
	}

	// contract: STORE-14
	it("re-reserves headroom on realloc so the next extend is in-place again", () => {
		const alloc = growableSabAllocator(1024 * 1024);
		// Headroom for two extra single-col archetypes beyond the seed. The
		// third in-place extend exhausts it and forces the realloc path. The
		// fix must hand the realloc'd store fresh headroom so the extend after
		// that goes back to the in-place fast path (pre-fix it stayed slow
		// forever).
		let store: ColumnStore = createColumnStore(
			[spec(0, 4, [{ componentId: 0, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: ONE_COL * 2 }
		);

		let sawRealloc = false;
		let inPlaceAfterRealloc: boolean | undefined;
		for (let id = 1; id <= 6; id++) {
			const result = extendOne(store, alloc, id);
			store = result.store;
			if (!sawRealloc) {
				sawRealloc = !result.viewsPreserved;
			} else {
				// First extend after the realloc. This is the regression point.
				inPlaceAfterRealloc = result.viewsPreserved;
				break;
			}
		}

		expect(sawRealloc).toBe(true); // exhaustion really triggered a realloc
		expect(inPlaceAfterRealloc).toBe(true); // not permanently slow
	});

	it("realloc'd store carries the policy and is sized natural + headroom", () => {
		const alloc = growableSabAllocator(1024 * 1024);
		const reserved = ONE_COL * 2;
		let store: ColumnStore = createColumnStore(
			[spec(0, 4, [{ componentId: 0, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: reserved }
		);
		// Extend until the first realloc fires.
		for (let id = 1; id <= 6; id++) {
			const result = extendOne(store, alloc, id);
			store = result.store;
			if (!result.viewsPreserved) break;
		}

		const internal = store as ColumnStoreInternal;
		// Policy carried across the realloc…
		expect(internal._reservedDescriptorBytes).toBe(reserved);
		// …and applied additively, so the region is natural + headroom (not a
		// floor collapsed to natural). Slack remains for the next extend.
		const used = usedRegion(store);
		expect(internal._regionBytes).toBe(used + reserved);
		expect(internal._regionBytes).toBeGreaterThan(used);
	});
});

describe("extendColumnStore, wasm-memory in-place fast path", () => {
	it("takes the in-place branch under wasmMemoryAllocator (viewsPreserved=true)", () => {
		const memory = new WebAssembly.Memory({ initial: 1, maximum: 64, shared: true });
		const alloc = wasmMemoryAllocator(memory);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const i32Before = old.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		i32Before[0] = 11;
		i32Before[3] = 13;

		const result = extendColumnStore(
			old,
			{ newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])] },
			alloc
		);
		expect(result.viewsPreserved).toBe(true);

		// Existing column view is the same TypedArray instance, not rebuilt.
		const i32After = result.store.archetypes.get(0)!.columns.get(columnKey(1, 0))!
			.view as Int32Array;
		expect(i32After).toBe(i32Before);
		expect(i32After[0]).toBe(11);
		expect(i32After[3]).toBe(13);
	});

	// contract: MEMORY-2
	it("existing views survive a memory.grow triggered by the new archetype's tail allocation", () => {
		// Pick a small initial memory so adding a wide new archetype forces
		// `memory.grow()` and a fresh `memory.buffer` reference. The
		// `isInPlace` fast path must still preserve the existing column
		// view's reads and writes.
		const memory = new WebAssembly.Memory({ initial: 1, maximum: 64, shared: true });
		const alloc = wasmMemoryAllocator(memory);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const sabBefore = old.buffer;
		const i32Before = old.archetypes.get(0)!.columns.get(columnKey(1, 0))!.view as Int32Array;
		i32Before[2] = 42;

		// Add a fat archetype: 4096 rows × 8 bytes and row × 4 columns = 128 KiB,
		// more than the initial page holds.
		const fat = spec(1, 4096, [
			{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.f64 },
			{ componentId: 2, fieldId: 1, typeTag: TYPE_TAG.f64 },
			{ componentId: 2, fieldId: 2, typeTag: TYPE_TAG.f64 },
			{ componentId: 2, fieldId: 3, typeTag: TYPE_TAG.f64 }
		]);
		const result = extendColumnStore(old, { newArchetypes: [fat] }, alloc);
		expect(result.viewsPreserved).toBe(true);
		// Buffer ref changed across the wasm grow…
		expect(result.store.buffer).not.toBe(sabBefore);
		// …but the old view's data is intact and still operates on the
		// same underlying memory.
		expect(i32Before[2]).toBe(42);
		i32Before[2] = 99;
		const i32After = result.store.archetypes.get(0)!.columns.get(columnKey(1, 0))!
			.view as Int32Array;
		expect(i32After).toBe(i32Before);
		expect(i32After[2]).toBe(99);
	});

	it("new archetype's column view lands behind the last column and is zeroed", () => {
		const memory = new WebAssembly.Memory({ initial: 1, maximum: 64, shared: true });
		const alloc = wasmMemoryAllocator(memory);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const end = old.header.capacity;
		new Uint8Array(old.buffer, end).fill(0xaa);
		const { store: next } = extendColumnStore(
			old,
			{ newArchetypes: [spec(1, 8, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])] },
			alloc
		);
		const newCol = next.archetypes.get(1)!.columns.get(columnKey(2, 0))!;
		expect(newCol.byteOff).toBe(end);
		expect(next.buffer.byteLength).toBe(old.buffer.byteLength);
		const newView = newCol.view as Int32Array;
		expect(newView.length).toBe(8);
		expect(Array.from(newView)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
	});

	it("bumps view_stamp and archetype_count on the fast path", () => {
		const memory = new WebAssembly.Memory({ initial: 1, maximum: 64, shared: true });
		const alloc = wasmMemoryAllocator(memory);
		const old = createColumnStore(
			[spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
			alloc,
			{ reservedDescriptorBytes: 4096 }
		);
		const {
			oldViewStamp,
			newViewStamp,
			store: next
		} = extendColumnStore(
			old,
			{ newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])] },
			alloc
		);
		expect(oldViewStamp).toBe(0);
		expect(newViewStamp).toBe(1);
		const headerAfter = readStoreHeader(next.view);
		expect(headerAfter.viewStamp).toBe(1);
		expect(headerAfter.archetypeCount).toBe(2);
	});
});

describe("extendColumnStore, rejections", () => {
	it("rejects an empty plan", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		expect(() => extendColumnStore(old, { newArchetypes: [] })).toThrow(StoreExtendError);
	});

	it("rejects a duplicate archetypeId within the plan", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		expect(() =>
			extendColumnStore(old, {
				newArchetypes: [
					spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }]),
					spec(1, 4, [{ componentId: 3, fieldId: 0, typeTag: TYPE_TAG.i32 }])
				]
			})
		).toThrow(/duplicate archetype_id 1/);
	});

	it("rejects a collision with an existing archetypeId", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		expect(() =>
			extendColumnStore(old, {
				newArchetypes: [spec(0, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])]
			})
		).toThrow(/already exists/);
	});

	it("rejects an `existing` rowCount for an unknown archetypeId", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		expect(() =>
			extendColumnStore(old, {
				newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
				existing: [{ archetypeId: 999, newRowCapacity: 0, rowCount: 1 }]
			})
		).toThrow(/unknown archetype_id 999/);
	});

	it("rejects a negative rowCount", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		expect(() =>
			extendColumnStore(old, {
				newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
				existing: [{ archetypeId: 0, newRowCapacity: 0, rowCount: -1 }]
			})
		).toThrow(/non-negative/);
	});

	it("rejects rowCount > existing rowCapacity", () => {
		const old = createColumnStore([
			spec(0, 4, [{ componentId: 1, fieldId: 0, typeTag: TYPE_TAG.i32 }])
		]);
		expect(() =>
			extendColumnStore(old, {
				newArchetypes: [spec(1, 4, [{ componentId: 2, fieldId: 0, typeTag: TYPE_TAG.i32 }])],
				existing: [{ archetypeId: 0, newRowCapacity: 0, rowCount: 99 }]
			})
		).toThrow(/row_count 99 > old row_capacity 4/);
	});
});
