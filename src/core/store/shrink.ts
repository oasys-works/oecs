/**
 * Shrink, the inverse of grow. It packs every archetype's columns again behind
 * the descriptor region, at the row capacity the caller gives, and lowers the
 * header `capacity` to the new end.
 */

import {
	createArchetypeViews,
	isColumnStoreInternal,
	type ColumnStore,
	type ColumnStoreInternal
} from "./column_store";
import { writeArchetypeDescriptor } from "./descriptor";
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
	const columnsOff = regionOff + old._regionBytes;
	const oldCapacity = view.getUint32(STORE_HEADER_OFFSETS.capacity, true);
	const { descriptors, newTotal } = layoutColumnsAtTail(columnsOff, layouts);
	if (newTotal >= oldCapacity) return null;

	// A later column expects zeroed bytes, so the freed span is cleared as well.
	new Uint8Array(old.buffer, storeBase + columnsOff, oldCapacity - columnsOff).fill(0);
	let off = regionOff;
	for (let i = 0; i < descriptors.length; i++)
		off = writeArchetypeDescriptor(view, off, descriptors[i]);

	const viewStamp = (view.getUint32(STORE_HEADER_OFFSETS.view_stamp, true) + 1) >>> 0;
	view.setUint32(STORE_HEADER_OFFSETS.view_stamp, viewStamp, true);
	view.setUint32(STORE_HEADER_OFFSETS.capacity, newTotal, true);

	const store: ColumnStoreInternal = {
		...old,
		header: { ...old.header, viewStamp, capacity: newTotal },
		archetypes: createArchetypeViews(old.buffer, storeBase, descriptors),
		_shrunk: true
	};
	return store;
}
