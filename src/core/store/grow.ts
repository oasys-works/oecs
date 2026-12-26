/**
 * Grow. It gives archetypes more rows, in place or by a move of the whole store.
 *
 * `resize.ts` calls it for a world. `../ecs/store.ts` also moves columns with it,
 * for the worker pool. `layout_ops.ts` holds the steps that it shares with
 * `extend.ts`.
 */

import {
	archetypeDescriptorBytes,
	ARCHETYPE_DESCRIPTOR_OFFSETS,
	writeArchetypeDescriptor,
	type ArchetypeDescriptor
} from "./descriptor";
import { STORE_HEADER_OFFSETS } from "./header";
import {
	createArchetypeViews,
	type ArchetypeSpec,
	type ArchetypeViews,
	type ColumnStore,
	isColumnStoreInternal,
	type ColumnStoreInternal
} from "./column_store";
import type { BufferAllocator } from "./allocator";
import {
	placeColumnsAtTail,
	reallocAndRepublish,
	type ArchetypeGrowSpec,
	type TailArchetypeLayout
} from "./layout_ops";
import { DEV } from "../../dev_flag";

export type { ArchetypeGrowSpec } from "./layout_ops";

export interface GrowPlan {
	readonly archetypes: readonly ArchetypeGrowSpec[];
}

export interface GrowResult {
	readonly store: ColumnStore;
	readonly oldViewStamp: number;
	readonly newViewStamp: number;
	readonly viewsPreserved: boolean;
	readonly grownArchetypeIds: readonly number[];
}

interface GrowTarget {
	readonly archetypeId: number;
	readonly newRowCapacity: number;
	readonly rowCount: number;
}

function growColumnStoreInPlace(
	old: ColumnStoreInternal,
	growTargets: readonly GrowTarget[],
	regionOff: number
): GrowResult {
	const tailLayouts: TailArchetypeLayout[] = new Array(growTargets.length);
	for (let t = 0; t < growTargets.length; t++) {
		const target = growTargets[t];
		const oldArch = old.archetypes.get(target.archetypeId)!;
		tailLayouts[t] = {
			archetypeId: target.archetypeId,
			componentMask: oldArch.componentMask,
			rowCapacity: target.newRowCapacity,
			columns: oldArch.columnsInOrder
		};
	}
	const { descriptors, newTotal, grownBuffer, newView } = placeColumnsAtTail(old, tailLayouts);
	const newDescriptors = new Map<number, ArchetypeDescriptor>();
	for (let i = 0; i < descriptors.length; i++) {
		newDescriptors.set(descriptors[i].archetypeId, descriptors[i]);
	}

	const bytes = new Uint8Array(grownBuffer, old.storeBase, newTotal);
	for (let t = 0; t < growTargets.length; t++) {
		const target = growTargets[t];
		const oldArch = old.archetypes.get(target.archetypeId)!;
		const desc = newDescriptors.get(target.archetypeId)!;
		for (let j = 0; j < oldArch.columnsInOrder.length; j++) {
			const oldc = oldArch.columnsInOrder[j];
			// contract: STORE-16
			const live = target.rowCount * oldc.stride;
			if (live > 0) {
				bytes.copyWithin(desc.columns[j].byteOff, oldc.byteOff, oldc.byteOff + live);
			}
		}
	}

	// contract: STORE-13
	let descOff = regionOff;
	for (const [archetypeId, arch] of old.archetypes) {
		if (DEV) {
			const onStore = newView.getUint32(descOff + ARCHETYPE_DESCRIPTOR_OFFSETS.archetype_id, true);
			if (onStore !== archetypeId) {
				throw new StoreGrowError(
					`descriptor cursor desync at byte ${descOff}: store holds archetype ${onStore}, expected ${archetypeId} (Map order diverged from on-store write order)`
				);
			}
		}
		const grown = newDescriptors.get(archetypeId);
		if (grown !== undefined) {
			writeArchetypeDescriptor(newView, descOff, grown);
		}
		descOff += archetypeDescriptorBytes(arch.columnsInOrder.length);
	}

	const oldViewStamp = newView.getUint32(STORE_HEADER_OFFSETS.view_stamp, true);
	// contract: STORE-4
	const newViewStamp = (oldViewStamp + 1) >>> 0;
	newView.setUint32(STORE_HEADER_OFFSETS.view_stamp, newViewStamp, true);
	newView.setUint32(STORE_HEADER_OFFSETS.capacity, newTotal, true);

	const grownViews = createArchetypeViews(grownBuffer, old.storeBase, [...newDescriptors.values()]);
	const merged = new Map<number, ArchetypeViews>();
	for (const [archetypeId, arch] of old.archetypes) {
		const rebuilt = grownViews.get(archetypeId);
		merged.set(archetypeId, rebuilt ?? arch);
	}

	const newStore: ColumnStoreInternal = {
		buffer: grownBuffer,
		view: newView,
		header: { ...old.header, viewStamp: newViewStamp, capacity: newTotal },
		storeBase: old.storeBase,
		archetypes: merged,
		_regionBytes: old._regionBytes,
		_allocator: old._allocator,
		// contract: STORE-14
		_reservedDescriptorBytes: old._reservedDescriptorBytes,
		_usedDescriptorBytes: old._usedDescriptorBytes,
		// contract: STORE-23
		_layoutFloor: old._layoutFloor
	};

	const grownArchetypeIds: number[] = new Array(growTargets.length);
	for (let t = 0; t < growTargets.length; t++) grownArchetypeIds[t] = growTargets[t].archetypeId;

	return {
		store: newStore,
		oldViewStamp,
		newViewStamp,
		viewsPreserved: true,
		grownArchetypeIds
	};
}

export class StoreGrowError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StoreGrowError";
	}
}

// contract: STORE-23
export function moveColumns(
	old: ColumnStore,
	archetypes: readonly { readonly archetypeId: number; readonly rowCount: number }[]
): ColumnStore {
	if (!isColumnStoreInternal(old) || old._allocator.isInPlace !== true)
		throw new Error("moveColumns needs a store with an in-place allocator");
	const targets = archetypes.map(({ archetypeId, rowCount }) => ({
		archetypeId,
		rowCount,
		newRowCapacity: old.archetypes.get(archetypeId)!.rowCapacity
	}));
	const regionOff = old.view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
	const floor = old.view.getUint32(STORE_HEADER_OFFSETS.capacity, true);
	const { store } = growColumnStoreInPlace(old, targets, regionOff);
	return { ...(store as ColumnStoreInternal), _layoutFloor: floor } as ColumnStore;
}

export function growColumnStore(
	old: ColumnStore,
	plan: GrowPlan,
	allocator?: BufferAllocator
): GrowResult {
	const growById = new Map<number, ArchetypeGrowSpec>();
	for (let i = 0; i < plan.archetypes.length; i++) {
		const spec = plan.archetypes[i];
		growById.set(spec.archetypeId, spec);
	}

	const newSpecs: ArchetypeSpec[] = [];
	const growTargets: GrowTarget[] = [];
	for (const [archetypeId, oldArch] of old.archetypes) {
		const growSpec = growById.get(archetypeId);
		const newCapacity = growSpec?.newRowCapacity ?? oldArch.rowCapacity;
		if (newCapacity < (growSpec?.rowCount ?? 0)) {
			throw new StoreGrowError(
				`archetype ${archetypeId}: newRowCapacity ${newCapacity} < rowCount ${growSpec?.rowCount}`
			);
		}
		if (newCapacity < oldArch.rowCapacity) {
			throw new StoreGrowError(
				`archetype ${archetypeId}: shrinking from ${oldArch.rowCapacity} to ${newCapacity} is not supported`
			);
		}
		// contract: STORE-3
		if (newCapacity > oldArch.rowCapacity) {
			growTargets.push({
				archetypeId,
				newRowCapacity: newCapacity,
				rowCount: growSpec?.rowCount ?? 0
			});
		}

		newSpecs.push({
			archetypeId,
			componentMask: oldArch.componentMask,
			rowCapacity: newCapacity,
			columns: oldArch.columnsInOrder
		});
	}

	const rowCountsById = new Map<number, number>();
	for (const [archetypeId, oldArch] of old.archetypes) {
		const growSpec = growById.get(archetypeId);
		const rowCount = growSpec?.rowCount ?? 0;
		if (rowCount > oldArch.rowCapacity) {
			throw new StoreGrowError(
				`archetype ${archetypeId}: row_count ${rowCount} > old row_capacity ${oldArch.rowCapacity}`
			);
		}
		if (rowCount > 0) {
			rowCountsById.set(archetypeId, rowCount);
		}
	}

	if (
		allocator?.isInPlace === true &&
		isColumnStoreInternal(old) &&
		old._allocator === allocator &&
		growTargets.length > 0
	) {
		const regionOff = old.view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
		return growColumnStoreInPlace(old, growTargets, regionOff);
	}

	const { store, oldViewStamp, newViewStamp } = reallocAndRepublish(
		old,
		newSpecs,
		rowCountsById,
		allocator
	);

	return {
		store,
		oldViewStamp,
		newViewStamp,
		viewsPreserved: false,
		grownArchetypeIds: []
	};
}
