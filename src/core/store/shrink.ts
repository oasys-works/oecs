/**
 * Shrink, the inverse of grow. It packs every archetype's columns again behind
 * the descriptor region, at the row capacity the caller gives, and lowers the
 * header `capacity` to the new end.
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

/** Returns null when the pack frees nothing. The rows are not carried over:
 * every column comes back zeroed, and the caller writes its rows again. */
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
	const columnsOff = Math.max(regionOff + old._regionBytes, old._layoutFloor ?? 0);
	const oldCapacity = view.getUint32(STORE_HEADER_OFFSETS.capacity, true);
	// An entity index that grew sits among the columns, so it goes first here.
	const indexFrom = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
	const indexMoves = indexFrom >= columnsOff;
	const indexOff = indexMoves ? alignUp(columnsOff, 16) : indexFrom;
	const indexBytes = indexMoves ? entityIndexRegionBytes(entityIndexCapacity(view, indexFrom)) : 0;
	const { descriptors, newTotal } = layoutColumnsAtTail(
		indexMoves ? indexOff + indexBytes : columnsOff,
		layouts
	);
	if (newTotal >= oldCapacity) return null;
	if (holdsForeignPage(old._allocator, storeBase + columnsOff, storeBase + newTotal)) return null;
	const index = new Uint8Array(old.buffer, storeBase + indexFrom, indexBytes).slice();

	// A later column expects zeroed bytes, so the freed span is cleared as well.
	const freed = new Uint8Array(old.buffer, storeBase, oldCapacity);
	let clearFrom = columnsOff;
	for (const [from, to] of foreignPages(old._allocator)) {
		if (from - storeBase >= oldCapacity) break;
		freed.fill(0, clearFrom, Math.max(clearFrom, from - storeBase));
		clearFrom = Math.max(clearFrom, to - storeBase);
	}
	freed.fill(0, clearFrom);
	new Uint8Array(old.buffer, storeBase + indexOff, indexBytes).set(index);
	view.setUint32(STORE_HEADER_OFFSETS.entity_index_off, indexOff, true);
	let off = regionOff;
	for (let i = 0; i < descriptors.length; i++)
		off = writeArchetypeDescriptor(view, off, descriptors[i]);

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
