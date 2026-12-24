/**
 * Gives the entity index more slots. The region moves to the tail of the store,
 * because the regions behind it cannot move while views are open over them. The
 * old region stays behind as a hole. Callers double the capacity, so all holes
 * together are smaller than the last region.
 */

import {
	alignUp,
	isColumnStoreInternal,
	STORE_MAX_BYTE_OFFSET,
	StoreLayoutOverflowError,
	type ColumnStore,
	type ColumnStoreInternal
} from "./column_store";
import {
	ENTITY_INDEX_HEADER_OFFSETS,
	entityIndexArchetypesOff,
	entityIndexCapacity,
	entityIndexGenerationsOff,
	entityIndexLength,
	entityIndexLimit,
	entityIndexRegionBytes,
	entityIndexRowsOff,
	initEntityIndexRegion,
	setEntityIndexLength
} from "./entity_index";
import { STORE_HEADER_OFFSETS } from "./header";
import { growBufferInPlace, tailCursorBytes } from "./layout_ops";

const REGION_ALIGN = 16;

/** The store span after a growth to `capacity` slots. */
export function grownIndexSpan(old: ColumnStore, capacity: number): number {
	if (!isColumnStoreInternal(old) || old._allocator.isInPlace !== true)
		throw new Error("growEntityIndex needs a store with an in-place allocator");
	return alignUp(tailCursorBytes(old), REGION_ALIGN) + entityIndexRegionBytes(capacity);
}

/** Every column view stays valid. The entity-index views do not. */
export function growEntityIndex(old: ColumnStore, capacity: number): ColumnStore {
	const span = grownIndexSpan(old, capacity);
	if (span > STORE_MAX_BYTE_OFFSET) throw new StoreLayoutOverflowError(span);
	const store = old as ColumnStoreInternal;
	const { grownBuffer, newView: view } = growBufferInPlace(store, span);

	const from = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
	const to = span - entityIndexRegionBytes(capacity);
	const oldCapacity = entityIndexCapacity(view, from);
	const length = entityIndexLength(view, from);
	initEntityIndexRegion(view, to, capacity);
	setEntityIndexLength(view, to, length);
	view.setUint32(to + ENTITY_INDEX_HEADER_OFFSETS.limit, entityIndexLimit(view, from), true);
	const bytes = new Uint8Array(grownBuffer, store.storeBase, span);
	const copy = (target: number, source: number): void =>
		void bytes.copyWithin(target, source, source + length * 4);
	copy(entityIndexGenerationsOff(to), entityIndexGenerationsOff(from));
	copy(entityIndexArchetypesOff(to, capacity), entityIndexArchetypesOff(from, oldCapacity));
	copy(entityIndexRowsOff(to, capacity), entityIndexRowsOff(from, oldCapacity));

	const viewStamp = (view.getUint32(STORE_HEADER_OFFSETS.view_stamp, true) + 1) >>> 0;
	view.setUint32(STORE_HEADER_OFFSETS.entity_index_off, to, true);
	view.setUint32(STORE_HEADER_OFFSETS.view_stamp, viewStamp, true);
	view.setUint32(STORE_HEADER_OFFSETS.capacity, span, true);
	return {
		...store,
		buffer: grownBuffer,
		view,
		header: { ...store.header, entityIndexOff: to, viewStamp, capacity: span }
	} as ColumnStore;
}
