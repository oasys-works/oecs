/**
 * Layout steps. The parts of a layout change that `extend.ts`, `grow.ts`,
 * `grow_index.ts`, `resize.ts` and `shrink.ts` share.
 *
 * One group works in place: it finds the end of the store, claims bytes behind it
 * and places columns there. The other moves a whole store into a new layout of
 * `column_store.ts`, with its rows and regions.
 */

import { STORE_MAX_BYTE_OFFSET, foreignPages, type BufferAllocator } from "./allocator";
import {
	alignUp,
	createColumnStore,
	StoreLayoutOverflowError,
	isColumnStoreInternal,
	type ArchetypeSpec,
	type ColumnStore,
	type ColumnStoreInternal
} from "./column_store";
import type { ArchetypeDescriptor, ColumnDescriptor, TypeTagValue } from "./descriptor";
import { copyEntityIndex } from "./entity_index";
import { STORE_HEADER_OFFSETS } from "./header";
import { findRegionOffset, readHeaderRegionTable, type StoreRegionSpec } from "./region_table";
import {
	STORE_PREFIX_REGIONS,
	type MutableColumnStoreOptions,
	type StoreRegionOffsetField
} from "./store_regions";

export interface ArchetypeGrowSpec {
	readonly archetypeId: number;
	readonly newRowCapacity: number;
	readonly rowCount: number;
}

export interface TailArchetypeLayout {
	readonly archetypeId: number;
	readonly componentMask: ArchetypeDescriptor["componentMask"];
	readonly rowCapacity: number;
	readonly columns: readonly {
		readonly componentId: number;
		readonly fieldId: number;
		readonly typeTag: TypeTagValue;
		readonly stride: number;
	}[];
}

export function layoutColumnsAtTail(
	startCursor: number,
	archetypes: readonly TailArchetypeLayout[]
): { descriptors: ArchetypeDescriptor[]; newTotal: number } {
	let cursor = startCursor;
	const descriptors: ArchetypeDescriptor[] = new Array(archetypes.length);
	for (let i = 0; i < archetypes.length; i++) {
		const arch = archetypes[i];
		const columns: ColumnDescriptor[] = new Array(arch.columns.length);
		for (let j = 0; j < arch.columns.length; j++) {
			const c = arch.columns[j];
			// contract: STORE-9, STORE-10
			cursor = alignUp(cursor, c.stride);
			columns[j] = {
				componentId: c.componentId,
				fieldId: c.fieldId,
				typeTag: c.typeTag,
				byteOff: cursor,
				stride: c.stride
			};
			cursor += c.stride * arch.rowCapacity;
		}
		descriptors[i] = {
			archetypeId: arch.archetypeId,
			componentMask: arch.componentMask,
			rowCount: 0,
			enabledCount: 0,
			rowCapacity: arch.rowCapacity,
			columns
		};
	}
	if (cursor > STORE_MAX_BYTE_OFFSET) {
		throw new StoreLayoutOverflowError(cursor);
	}
	return { descriptors, newTotal: cursor };
}

function growBufferInPlace(
	old: ColumnStoreInternal,
	newTotal: number,
	from: number
): { grownBuffer: ArrayBufferLike; newView: DataView } {
	const end = Math.min(newTotal, old.buffer.byteLength - old.storeBase);
	// contract: STORE-1
	const grownBuffer = old._allocator(old.storeBase + newTotal);
	// contract: MEMORY-2
	const newView = grownBuffer !== old.buffer ? new DataView(grownBuffer, old.storeBase) : old.view;
	// contract: STORE-6
	if (from < end && !isReservedAtCap(old))
		new Uint8Array(grownBuffer, old.storeBase + from, end - from).fill(0);
	return { grownBuffer, newView };
}

// contract: STORE-5
export function claimTail(
	old: ColumnStoreInternal,
	spanFrom: (cursor: number) => number
): { from: number; newTotal: number; grownBuffer: ArrayBufferLike; newView: DataView } {
	const from = tailCursor(old, spanFrom);
	const newTotal = spanFrom(from);
	// contract: STORE-7
	if (newTotal > STORE_MAX_BYTE_OFFSET) throw new StoreLayoutOverflowError(newTotal);
	return { from, newTotal, ...growBufferInPlace(old, newTotal, from) };
}

// contract: STORE-9
export function columnsSpan(
	cursor: number,
	archetypes: readonly {
		readonly rowCapacity: number;
		readonly columns: readonly { readonly stride: number }[];
	}[]
): number {
	for (const { columns, rowCapacity } of archetypes)
		for (const { stride } of columns)
			cursor = Math.ceil(cursor / stride) * stride + stride * rowCapacity;
	return cursor;
}

export function placeColumnsAtTail(
	old: ColumnStoreInternal,
	archetypes: readonly TailArchetypeLayout[]
): {
	descriptors: ArchetypeDescriptor[];
	newTotal: number;
	grownBuffer: ArrayBufferLike;
	newView: DataView;
} {
	const { from, grownBuffer, newView } = claimTail(old, (cursor) =>
		columnsSpan(cursor, archetypes)
	);
	return { ...layoutColumnsAtTail(from, archetypes), grownBuffer, newView };
}

// contract: STORE-6
function isReservedAtCap(old: ColumnStoreInternal): boolean {
	return old._allocator.reservedAtCap === true || old.buffer instanceof ArrayBuffer;
}

export function tailCursor(old: ColumnStoreInternal, spanFrom: (cursor: number) => number): number {
	const base = old.storeBase;
	// contract: STORE-11
	let cursor = old.view.getUint32(STORE_HEADER_OFFSETS.capacity, true);
	// contract: STORE-21
	for (const [from, to] of foreignPages(old._allocator)) {
		if (base + cursor < to && base + spanFrom(cursor) > from) cursor = to - base;
	}
	return cursor;
}

export function optionsFromOld(old: ColumnStore): MutableColumnStoreOptions {
	const options: MutableColumnStoreOptions = {};
	for (let i = 0; i < STORE_PREFIX_REGIONS.length; i++) {
		const region = STORE_PREFIX_REGIONS[i];
		const off = old.view.getUint32(STORE_HEADER_OFFSETS[region.headerOff], true);
		// contract: STORE-17
		if (off !== 0) region.readOptions(old.view, off, options);
	}
	const table = readHeaderRegionTable(old.view);
	if (table.length > 0) {
		options.regions = table.map((e): StoreRegionSpec => ({
			id: e.regionId,
			name: `region:${e.regionId}`,
			bytes: e.byteLength,
			init: () => {}
		}));
	}
	const bindingsOff = old.view.getUint32(STORE_HEADER_OFFSETS.bindings_off, true);
	if (bindingsOff !== 0) {
		const descriptorOff = old.view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
		// contract: STORE-19
		options.bindingsRegionBytes = descriptorOff - bindingsOff;
	}
	if (isColumnStoreInternal(old) && old._reservedDescriptorBytes > 0) {
		// contract: STORE-14
		options.reservedDescriptorBytes = old._reservedDescriptorBytes;
	}
	options.storeBase = old.storeBase;
	// contract: STORE-23
	if (isColumnStoreInternal(old)) options.layoutFloor = old._layoutFloor;
	return options;
}

export interface PrefixRegionSnapshot {
	readonly mechanism: Map<StoreRegionOffsetField, Uint8Array>;
	readonly consumer: Map<number, Uint8Array>;
}

// contract: STORE-1, STORE-15, STORE-17
export function snapshotRegions(old: ColumnStore): PrefixRegionSnapshot {
	const mechanism = new Map<StoreRegionOffsetField, Uint8Array>();
	for (let i = 0; i < STORE_PREFIX_REGIONS.length; i++) {
		const region = STORE_PREFIX_REGIONS[i];
		const off = old.view.getUint32(STORE_HEADER_OFFSETS[region.headerOff], true);
		// contract: STORE-20
		if (off === 0) continue;
		const bytes = region.regionBytes(old.view, off);
		mechanism.set(region.headerOff, new Uint8Array(old.buffer, old.storeBase + off, bytes).slice());
	}
	const consumer = new Map<number, Uint8Array>();
	const table = readHeaderRegionTable(old.view);
	for (let i = 0; i < table.length; i++) {
		const e = table[i];
		consumer.set(
			e.regionId,
			new Uint8Array(old.buffer, old.storeBase + e.byteOffset, e.byteLength).slice()
		);
	}
	return { mechanism, consumer };
}

// contract: STORE-1, STORE-17
export function restoreRegions(newStore: ColumnStore, snap: PrefixRegionSnapshot): void {
	for (const [headerOff, bytes] of snap.mechanism) {
		const off = newStore.view.getUint32(STORE_HEADER_OFFSETS[headerOff], true);
		const dst = new Uint8Array(newStore.buffer, newStore.storeBase + off, bytes.byteLength);
		dst.set(bytes);
	}
	for (const [regionId, bytes] of snap.consumer) {
		const off = findRegionOffset(newStore.view, regionId);
		if (off === 0) continue;
		const dst = new Uint8Array(newStore.buffer, newStore.storeBase + off, bytes.byteLength);
		dst.set(bytes);
	}
}

export function snapshotLiveColumns(
	old: ColumnStore,
	rowCountsById: Map<number, number>
): Map<number, Uint8Array[]> {
	const out = new Map<number, Uint8Array[]>();
	for (const [archetypeId, oldArch] of old.archetypes) {
		// contract: STORE-16
		const rowCount = rowCountsById.get(archetypeId) ?? 0;
		if (rowCount === 0) continue;
		const cols: Uint8Array[] = [];
		for (let i = 0; i < oldArch.columnsInOrder.length; i++) {
			const c = oldArch.columnsInOrder[i];
			const liveBytes = rowCount * c.stride;
			// contract: STORE-15
			const snap = new Uint8Array(liveBytes);
			snap.set(new Uint8Array(c.view.buffer, c.view.byteOffset, liveBytes));
			cols.push(snap);
		}
		out.set(archetypeId, cols);
	}
	return out;
}

export function restoreLiveColumns(
	newStore: ColumnStore,
	snapshots: Map<number, Uint8Array[]>
): void {
	for (const [archetypeId, cols] of snapshots) {
		const newArch = newStore.archetypes.get(archetypeId);
		if (newArch === undefined) {
			throw new Error(
				`restoreLiveColumns: the new store is missing archetype ${archetypeId}. Build the spec list so it carries every archetype the snapshot holds.`
			);
		}
		const newCols = newArch.columnsInOrder;
		for (let i = 0; i < cols.length; i++) {
			const v = newCols[i].view;
			const dst = new Uint8Array(v.buffer, v.byteOffset, cols[i].byteLength);
			dst.set(cols[i]);
		}
	}
}

export function reallocAndRepublish(
	old: ColumnStore,
	specs: readonly ArchetypeSpec[],
	rowCountsById: Map<number, number>,
	allocator: BufferAllocator | undefined,
	indexCapacity = 0
): { store: ColumnStore; oldViewStamp: number; newViewStamp: number } {
	const oldViewStamp = old.view.getUint32(STORE_HEADER_OFFSETS.view_stamp, true);
	const snapshots = snapshotLiveColumns(old, rowCountsById);
	const prefixSnap = snapshotRegions(old);
	const derivedOptions = optionsFromOld(old);
	if (indexCapacity > 0) derivedOptions.entityIndexCapacity = indexCapacity;
	const oldIndex = prefixSnap.mechanism.get("entity_index_off");

	// contract: STORE-15
	const newStore = createColumnStore(specs, allocator, derivedOptions);

	restoreLiveColumns(newStore, snapshots);
	// contract: STORE-17
	if (indexCapacity > 0) prefixSnap.mechanism.delete("entity_index_off");
	restoreRegions(newStore, prefixSnap);
	if (indexCapacity > 0 && oldIndex !== undefined)
		copyEntityIndex(
			newStore.view,
			newStore.header.entityIndexOff,
			new DataView(oldIndex.buffer, oldIndex.byteOffset),
			0
		);

	// contract: STORE-4
	const newViewStamp = (oldViewStamp + 1) >>> 0;
	newStore.view.setUint32(STORE_HEADER_OFFSETS.view_stamp, newViewStamp, true);

	const patchedStore: ColumnStore = {
		...newStore,
		header: { ...newStore.header, viewStamp: newViewStamp }
	};
	return { store: patchedStore, oldViewStamp, newViewStamp };
}
