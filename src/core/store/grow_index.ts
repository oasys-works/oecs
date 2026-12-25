/**
 * Gives the entity index more slots. The region moves to the tail of the store,
 * because the regions behind it cannot move while views are open over them. The
 * old region stays behind as a hole. Callers double the capacity, so all holes
 * together are smaller than the last region.
 */

import { isColumnStoreInternal, type ColumnStore, type ColumnStoreInternal } from "./column_store";
import { copyEntityIndex, entityIndexRegionBytes, initEntityIndexRegion } from "./entity_index";
import { STORE_HEADER_OFFSETS } from "./header";
import { claimTail, tailCursor } from "./layout_ops";

const REGION_ALIGN = 16;

function inPlaceStore(old: ColumnStore): ColumnStoreInternal {
	if (!isColumnStoreInternal(old) || old._allocator.isInPlace !== true)
		throw new Error("growEntityIndex needs a store with an in-place allocator");
	return old;
}

/** The store span after a growth to `capacity` slots. */
export function grownIndexSpan(old: ColumnStore, capacity: number): number {
	const spanFrom = indexSpanFrom(capacity);
	return spanFrom(tailCursor(inPlaceStore(old), spanFrom));
}

export const indexSpanFrom =
	(capacity: number) =>
	(cursor: number): number =>
		Math.ceil(cursor / REGION_ALIGN) * REGION_ALIGN + entityIndexRegionBytes(capacity);

/** Every column view stays valid. The entity-index views do not. */
export function growEntityIndex(old: ColumnStore, capacity: number): ColumnStore {
	const store = inPlaceStore(old);
	const { newTotal: span, grownBuffer, newView: view } = claimTail(store, indexSpanFrom(capacity));
	const to = span - entityIndexRegionBytes(capacity);

	const from = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
	initEntityIndexRegion(view, to, capacity);
	copyEntityIndex(view, to, view, from);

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
