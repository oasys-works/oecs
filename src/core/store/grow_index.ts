/**
 * Grow index. It gives the entity index of a store more slots, in place.
 *
 * `resize.ts` calls it for a world. `entity_index.ts` holds the layout of the table.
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

export function grownIndexSpan(old: ColumnStore, capacity: number): number {
	const spanFrom = indexSpanFrom(capacity);
	return spanFrom(tailCursor(inPlaceStore(old), spanFrom));
}

// contract: STORE-8, STORE-9, STORE-10
export const indexSpanFrom =
	(capacity: number) =>
	(cursor: number): number =>
		Math.ceil(cursor / REGION_ALIGN) * REGION_ALIGN + entityIndexRegionBytes(capacity);

export function growEntityIndex(old: ColumnStore, capacity: number): ColumnStore {
	const store = inPlaceStore(old);
	const { newTotal: span, grownBuffer, newView: view } = claimTail(store, indexSpanFrom(capacity));
	// contract: STORE-3
	const to = span - entityIndexRegionBytes(capacity);

	const from = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
	initEntityIndexRegion(view, to, capacity);
	copyEntityIndex(view, to, view, from);

	// contract: STORE-4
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
