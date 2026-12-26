/**
 * Shrink. It packs the columns of a store at smaller capacities and lowers the end
 * of the store.
 *
 * `../ecs/store.ts` calls it when a rollback gives back the memory of a frame.
 */

import {
	createArchetypeViews,
	holdsForeignPage,
	isColumnStoreInternal,
	type ColumnStore,
	alignUp,
	type ColumnStoreInternal
} from "./column_store";
import { foreignPages } from "./allocator";
import { writeArchetypeDescriptor } from "./descriptor";
import { entityIndexCapacity, entityIndexRegionBytes } from "./entity_index";
import { STORE_HEADER_OFFSETS } from "./header";
import { layoutColumnsAtTail, type TailArchetypeLayout } from "./layout_ops";

export function shrinkColumnStore(
	old: ColumnStore,
	rowCapacityOf: (archetypeId: number) => number
): ColumnStore | null {
	if (!isColumnStoreInternal(old) || old._allocator.isInPlace !== true) return null;

	const layouts: TailArchetypeLayout[] = [];
	let shrinks = false;
	for (const [archetypeId, arch] of old.archetypes) {
		const rowCapacity = Math.min(arch.rowCapacity, rowCapacityOf(archetypeId));
		if (rowCapacity < arch.rowCapacity && arch.columnsInOrder.length > 0) shrinks = true;
		layouts.push({
			archetypeId,
			componentMask: arch.componentMask,
			rowCapacity,
			columns: arch.columnsInOrder
		});
	}
	if (!shrinks) return null;

	const { view, storeBase } = old;
	const regionOff = view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
	// contract: STORE-23
	const columnsOff = Math.max(regionOff + old._regionBytes, old._layoutFloor ?? 0);
	const oldCapacity = view.getUint32(STORE_HEADER_OFFSETS.capacity, true);
	const indexFrom = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
	// contract: STORE-22
	const indexMoves = indexFrom >= columnsOff;
	const indexOff = indexMoves ? alignUp(columnsOff, 16) : indexFrom;
	const indexBytes = indexMoves ? entityIndexRegionBytes(entityIndexCapacity(view, indexFrom)) : 0;
	const { descriptors, newTotal } = layoutColumnsAtTail(
		indexMoves ? indexOff + indexBytes : columnsOff,
		layouts
	);
	if (newTotal >= oldCapacity) return null;
	// contract: STORE-21
	if (holdsForeignPage(old._allocator, storeBase + columnsOff, storeBase + newTotal)) return null;
	// contract: STORE-22
	const index = new Uint8Array(old.buffer, storeBase + indexFrom, indexBytes).slice();

	// contract: STORE-1
	const freed = new Uint8Array(old.buffer, storeBase, oldCapacity);
	let clearFrom = columnsOff;
	// contract: STORE-21
	for (const [from, to] of foreignPages(old._allocator)) {
		if (from - storeBase >= oldCapacity) break;
		freed.fill(0, clearFrom, Math.max(clearFrom, from - storeBase));
		clearFrom = Math.max(clearFrom, to - storeBase);
	}
	// contract: STORE-6, STORE-22
	freed.fill(0, clearFrom);
	new Uint8Array(old.buffer, storeBase + indexOff, indexBytes).set(index);
	view.setUint32(STORE_HEADER_OFFSETS.entity_index_off, indexOff, true);
	let off = regionOff;
	for (let i = 0; i < descriptors.length; i++)
		off = writeArchetypeDescriptor(view, off, descriptors[i]);

	// contract: STORE-4
	const viewStamp = (view.getUint32(STORE_HEADER_OFFSETS.view_stamp, true) + 1) >>> 0;
	view.setUint32(STORE_HEADER_OFFSETS.view_stamp, viewStamp, true);
	view.setUint32(STORE_HEADER_OFFSETS.capacity, newTotal, true);

	const store: ColumnStoreInternal = {
		...old,
		header: { ...old.header, entityIndexOff: indexOff, viewStamp, capacity: newTotal },
		archetypes: createArchetypeViews(old.buffer, storeBase, descriptors)
	};
	return store;
}
