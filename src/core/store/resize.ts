/**
 * Gives a store new archetypes, longer columns and more entity slots with one
 * request to the allocator. So a refusal comes before the first write, and it
 * leaves the store as it was.
 */

import type { BufferAllocator } from "./allocator";
import {
	isColumnStoreInternal,
	usedDescriptorBytes,
	type ArchetypeSpec,
	type ColumnStore,
	type ColumnStoreInternal
} from "./column_store";
import { archetypeDescriptorBytes, TYPE_TAG_STRIDE } from "./descriptor";
import { extendColumnStore } from "./extend";
import { growColumnStore } from "./grow";
import { growEntityIndex, indexSpanFrom } from "./grow_index";
import { STORE_HEADER_OFFSETS } from "./header";
import { claimTail, columnsSpan, reallocAndRepublish, type ArchetypeGrowSpec } from "./layout_ops";

export interface ResizePlan {
	readonly newArchetypes: readonly ArchetypeSpec[];
	/** The archetypes that get more rows, and no other ones. */
	readonly grown: readonly ArchetypeGrowSpec[];
	/** The new count of entity slots, or 0 to keep the entity index. */
	readonly indexCapacity: number;
	/** Every archetype with its live rows, for a store that has to move as a whole. */
	readonly existing: () => readonly ArchetypeGrowSpec[];
}

export interface ResizeResult {
	readonly store: ColumnStore;
	/** False when every archetype needs `refreshViews`, and not only the grown ones. */
	readonly viewsPreserved: boolean;
}

export function resizeColumnStore(
	old: ColumnStore,
	plan: ResizePlan,
	allocator: BufferAllocator
): ResizeResult {
	if (
		allocator.isInPlace === true &&
		isColumnStoreInternal(old) &&
		old._allocator === allocator &&
		hasDescriptorRoom(old, plan.newArchetypes)
	)
		return { store: resizeInPlace(old, plan, allocator), viewsPreserved: true };

	const grown = new Map(plan.grown.map((spec) => [spec.archetypeId, spec.newRowCapacity]));
	const specs: ArchetypeSpec[] = [];
	for (const [archetypeId, arch] of old.archetypes) {
		specs.push({
			archetypeId,
			componentMask: arch.componentMask,
			rowCapacity: grown.get(archetypeId) ?? arch.rowCapacity,
			columns: arch.columnsInOrder
		});
	}
	specs.push(...plan.newArchetypes);
	const rows = new Map(plan.existing().map((spec) => [spec.archetypeId, spec.rowCount]));
	const { store } = reallocAndRepublish(old, specs, rows, allocator, plan.indexCapacity);
	return { store, viewsPreserved: false };
}

function hasDescriptorRoom(
	old: ColumnStoreInternal,
	newArchetypes: readonly ArchetypeSpec[]
): boolean {
	let bytes = old._usedDescriptorBytes ?? usedDescriptorBytes(old.archetypes);
	for (const { columns } of newArchetypes) bytes += archetypeDescriptorBytes(columns.length);
	return bytes <= old._regionBytes;
}

function resizeInPlace(
	old: ColumnStoreInternal,
	{ newArchetypes, grown, indexCapacity }: ResizePlan,
	allocator: BufferAllocator
): ColumnStore {
	const columns = [
		...newArchetypes.map((spec) => ({
			rowCapacity: spec.rowCapacity,
			columns: spec.columns.map(({ typeTag }) => ({ stride: TYPE_TAG_STRIDE[typeTag] }))
		})),
		...grown.map((spec) => ({
			rowCapacity: spec.newRowCapacity,
			columns: old.archetypes.get(spec.archetypeId)!.columnsInOrder
		}))
	];
	const indexSpan = indexCapacity > 0 ? indexSpanFrom(indexCapacity) : (end: number) => end;
	const { from, grownBuffer, newView } = claimTail(old, (cursor) =>
		indexSpan(columnsSpan(cursor, columns))
	);

	// The steps below take the claimed bytes in order.
	newView.setUint32(STORE_HEADER_OFFSETS.capacity, from, true);
	const claimed: ColumnStoreInternal = {
		...old,
		buffer: grownBuffer,
		view: newView
	};
	let store: ColumnStore = claimed;
	if (newArchetypes.length > 0)
		store = extendColumnStore(store, { newArchetypes }, allocator).store;
	if (grown.length > 0) store = growColumnStore(store, { archetypes: grown }, allocator).store;
	if (indexCapacity > 0) store = growEntityIndex(store, indexCapacity);
	return store;
}
