/**
 * Extend. It adds archetypes to a store, in place or by a move of the whole store.
 *
 * `resize.ts` calls it for a world. `layout_ops.ts` holds the steps that it shares
 * with `grow.ts`.
 */

import { STORE_HEADER_OFFSETS } from "./header";
import {
	createArchetypeViews,
	type ArchetypeSpec,
	type ArchetypeViews,
	type ColumnStore,
	isColumnStoreInternal,
	type ColumnStoreInternal,
	usedDescriptorBytes
} from "./column_store";
import type { BufferAllocator } from "./allocator";
import { TYPE_TAG_STRIDE, archetypeDescriptorBytes, writeArchetypeDescriptor } from "./descriptor";
import {
	placeColumnsAtTail,
	reallocAndRepublish,
	type ArchetypeGrowSpec,
	type TailArchetypeLayout
} from "./layout_ops";

export interface ExtendPlan {
	readonly newArchetypes: readonly ArchetypeSpec[];
	readonly existing?: readonly ArchetypeGrowSpec[] | (() => readonly ArchetypeGrowSpec[]);
}

export interface ExtendResult {
	readonly store: ColumnStore;
	readonly oldViewStamp: number;
	readonly newViewStamp: number;
	readonly viewsPreserved: boolean;
}

export class StoreExtendError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StoreExtendError";
	}
}

export function extendColumnStore(
	old: ColumnStore,
	plan: ExtendPlan,
	allocator?: BufferAllocator
): ExtendResult {
	if (plan.newArchetypes.length === 0) {
		throw new StoreExtendError(
			"extend plan has no new archetypes. Use growColumnStore to resize an existing one."
		);
	}

	const newIds = new Set<number>();
	for (let i = 0; i < plan.newArchetypes.length; i++) {
		const id = plan.newArchetypes[i].archetypeId;
		if (newIds.has(id)) {
			throw new StoreExtendError(`duplicate archetype_id ${id} in extend plan`);
		}
		if (old.archetypes.has(id)) {
			throw new StoreExtendError(
				`archetype_id ${id} already exists in the store. Use growColumnStore to resize it.`
			);
		}
		newIds.add(id);
	}

	if (allocator?.isInPlace === true && isColumnStoreInternal(old) && old._allocator === allocator) {
		const regionOff = old.view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
		const usedRegion = old._usedDescriptorBytes ?? usedDescriptorBytes(old.archetypes);
		let newRegion = 0;
		for (let i = 0; i < plan.newArchetypes.length; i++) {
			newRegion += archetypeDescriptorBytes(plan.newArchetypes[i].columns.length);
		}
		// contract: STORE-14
		if (usedRegion + newRegion <= old._regionBytes) {
			return extendColumnStoreInPlace(old, plan.newArchetypes, regionOff, usedRegion, newRegion);
		}
	}

	const rowCountsById = new Map<number, number>();
	const existing = typeof plan.existing === "function" ? plan.existing() : plan.existing;
	if (existing) {
		for (let i = 0; i < existing.length; i++) {
			const spec = existing[i];
			if (!old.archetypes.has(spec.archetypeId)) {
				throw new StoreExtendError(
					`existing row_count names unknown archetype_id ${spec.archetypeId}`
				);
			}
			if (spec.rowCount < 0) {
				throw new StoreExtendError(
					`archetype ${spec.archetypeId}: row_count must be non-negative (got ${spec.rowCount})`
				);
			}
			if (spec.rowCount > 0) {
				const oldArch = old.archetypes.get(spec.archetypeId)!;
				if (spec.rowCount > oldArch.rowCapacity) {
					throw new StoreExtendError(
						`archetype ${spec.archetypeId}: row_count ${spec.rowCount} > old row_capacity ${oldArch.rowCapacity}`
					);
				}
			}
			rowCountsById.set(spec.archetypeId, spec.rowCount);
		}
	}

	const mergedSpecs: ArchetypeSpec[] = [];
	for (const [archetypeId, oldArch] of old.archetypes) {
		mergedSpecs.push({
			archetypeId,
			componentMask: oldArch.componentMask,
			rowCapacity: oldArch.rowCapacity,
			columns: oldArch.columnsInOrder
		});
	}
	for (let i = 0; i < plan.newArchetypes.length; i++) {
		mergedSpecs.push(plan.newArchetypes[i]);
	}

	const { store, oldViewStamp, newViewStamp } = reallocAndRepublish(
		old,
		mergedSpecs,
		rowCountsById,
		allocator
	);
	return { store, oldViewStamp, newViewStamp, viewsPreserved: false };
}

function extendColumnStoreInPlace(
	old: ColumnStoreInternal,
	newArchetypes: readonly ArchetypeSpec[],
	regionOff: number,
	usedRegion: number,
	newRegion: number
): ExtendResult {
	const tailLayouts: TailArchetypeLayout[] = new Array(newArchetypes.length);
	for (let i = 0; i < newArchetypes.length; i++) {
		const spec = newArchetypes[i];
		tailLayouts[i] = {
			archetypeId: spec.archetypeId,
			componentMask: spec.componentMask,
			rowCapacity: spec.rowCapacity,
			columns: spec.columns.map((c) => ({
				componentId: c.componentId,
				fieldId: c.fieldId,
				typeTag: c.typeTag,
				stride: TYPE_TAG_STRIDE[c.typeTag]
			}))
		};
	}
	const {
		descriptors: newDescriptors,
		newTotal,
		grownBuffer,
		newView
	} = placeColumnsAtTail(old, tailLayouts);

	// contract: STORE-13
	let descOff = regionOff + usedRegion;
	for (let i = 0; i < newDescriptors.length; i++) {
		descOff = writeArchetypeDescriptor(newView, descOff, newDescriptors[i]);
	}

	const oldViewStamp = newView.getUint32(STORE_HEADER_OFFSETS.view_stamp, true);
	const newArchetypeCount = old.archetypes.size + newArchetypes.length;
	newView.setUint32(STORE_HEADER_OFFSETS.archetype_count, newArchetypeCount, true);
	newView.setUint32(STORE_HEADER_OFFSETS.capacity, newTotal, true);
	// contract: STORE-4
	const newViewStamp = (oldViewStamp + 1) >>> 0;
	newView.setUint32(STORE_HEADER_OFFSETS.view_stamp, newViewStamp, true);

	const newViewsMap = createArchetypeViews(grownBuffer, old.storeBase, newDescriptors);

	// contract: STORE-3, STORE-25
	const mergedArchetypes = old.archetypes as Map<number, ArchetypeViews>;
	for (const [archetypeId, arch] of newViewsMap) {
		mergedArchetypes.set(archetypeId, arch);
	}

	const newStore: ColumnStoreInternal = {
		buffer: grownBuffer,
		view: newView,
		header: {
			...old.header,
			viewStamp: newViewStamp,
			capacity: newTotal,
			archetypeCount: newArchetypeCount
		},
		storeBase: old.storeBase,
		archetypes: mergedArchetypes,
		_regionBytes: old._regionBytes,
		_allocator: old._allocator,
		// contract: STORE-14
		_reservedDescriptorBytes: old._reservedDescriptorBytes,
		_usedDescriptorBytes: usedRegion + newRegion,
		// contract: STORE-23
		_layoutFloor: old._layoutFloor
	};

	return { store: newStore, oldViewStamp, newViewStamp, viewsPreserved: true };
}
