/**
 * Packed store. A copy of a store in the layout of `column_store.ts`, without the
 * room that no row and no entity slot uses.
 *
 * The snapshots plugin writes the dense section of a save with it. The caller gives
 * the memory through the allocator, so the copy can stand inside of a larger buffer.
 */

import type { BufferAllocator } from "./allocator";
import { createColumnStore, type ColumnStore } from "./column_store";
import { readLayoutDescriptorRegion, writeLayoutDescriptorRegion } from "./descriptor";
import { copyEntityIndex, ENTITY_INDEX_HEADER_OFFSETS } from "./entity_index";
import { readStoreHeader } from "./header";
import { optionsFromOld } from "./layout_ops";
import { storeRegionBytes } from "./store_regions";

// contract: SAVE-6
export function packColumnStore(
	source: ColumnStore,
	allocator: BufferAllocator,
	storeBase: number
): ColumnStore {
	const { view } = source;
	const header = readStoreHeader(view);
	const { entityIndexOff } = header;
	const used = readLayoutDescriptorRegion(
		view,
		header.layoutDescriptorOff,
		header.archetypeCount
	).map((desc) => ({ ...desc, rowCapacity: desc.rowCount }));
	const packed = createColumnStore(used, allocator, {
		...optionsFromOld(source),
		storeBase,
		layoutFloor: 0,
		reservedDescriptorBytes: 0,
		bindingsRegionBytes: 0,
		entityIndexCapacity:
			entityIndexOff === 0
				? undefined
				: view.getUint32(entityIndexOff + ENTITY_INDEX_HEADER_OFFSETS.length, true)
	});

	const regions = storeRegionBytes(packed);
	storeRegionBytes(source).forEach((bytes, i) => regions[i].set(bytes));
	if (entityIndexOff !== 0)
		copyEntityIndex(packed.view, packed.header.entityIndexOff, view, entityIndexOff);

	const from = new Uint8Array(source.buffer, source.storeBase);
	const to = new Uint8Array(packed.buffer, storeBase);
	const placed = used.map((desc) => {
		const columns = packed.archetypes.get(desc.archetypeId)!.columnsInOrder;
		desc.columns.forEach(({ byteOff, stride }, i) =>
			to.set(from.subarray(byteOff, byteOff + desc.rowCount * stride), columns[i].byteOff)
		);
		return { ...desc, columns };
	});
	writeLayoutDescriptorRegion(packed.view, packed.header.layoutDescriptorOff, placed);
	return packed;
}
