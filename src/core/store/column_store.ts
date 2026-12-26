/**
 * Column store. It lays out the shared store in one buffer and makes a view of
 * every column.
 *
 * `extend.ts`, `grow.ts`, `grow_index.ts`, `resize.ts` and `shrink.ts` change a store that
 * exists. `../ecs/store.ts` owns the store of a world.
 *
 *   header | rings and entity index | region table | regions of a consumer
 *   system bindings | archetype table and its spare room | columns
 */

import {
	STORE_HEADER_BYTES,
	STORE_MAGIC,
	SIM_ABI_VERSION,
	writeStoreHeader,
	type StoreHeader
} from "./header";
import {
	type ArchetypeDescriptor,
	type ColumnDescriptor,
	type TypeTagValue,
	TYPE_TAG,
	TYPE_TAG_STRIDE,
	archetypeDescriptorBytes,
	layoutDescriptorRegionBytes,
	writeLayoutDescriptorRegion
} from "./descriptor";
import {
	STORE_MAX_BYTE_OFFSET,
	foreignPages,
	DEFAULT_SAB_ALLOCATOR,
	StoreCapExceededError,
	type BufferAllocator
} from "./allocator";
import { COMMAND_RING_DEFAULT_CAPACITY_SLOTS } from "./command_ring";
import { ENTITY_INDEX_DEFAULT_CAPACITY } from "./entity_index";
import { EVENT_RING_DEFAULT_CAPACITY_SLOTS } from "./event_ring";
import { STORE_PREFIX_REGIONS, type StoreRegionOffsetField } from "./store_regions";
import {
	regionTableBytes,
	assertRegionSpecs,
	writeRegionTable,
	type RegionTableEntry,
	type StoreRegionSpec
} from "./region_table";

export interface ColumnSpec {
	readonly componentId: number;
	readonly fieldId: number;
	readonly typeTag: TypeTagValue;
}

export interface ArchetypeSpec {
	readonly archetypeId: number;
	readonly componentMask: readonly number[];
	readonly rowCapacity: number;
	readonly columns: readonly ColumnSpec[];
}

export interface ColumnView {
	readonly componentId: number;
	readonly fieldId: number;
	readonly typeTag: TypeTagValue;
	readonly byteOff: number;
	readonly stride: number;
	readonly view: AnyTypedArray;
}

export interface ArchetypeViews {
	readonly archetypeId: number;
	readonly componentMask: readonly number[];
	readonly rowCapacity: number;
	readonly columns: ReadonlyMap<number, ColumnView>;
	readonly columnsInOrder: readonly ColumnView[];
}

export interface ColumnStore {
	readonly buffer: ArrayBufferLike;
	readonly view: DataView;
	readonly header: StoreHeader;
	readonly storeBase: number;
	readonly archetypes: ReadonlyMap<number, ArchetypeViews>;
}

export type AnyTypedArray =
	| Uint8Array
	| Int8Array
	| Uint16Array
	| Int16Array
	| Uint32Array
	| Int32Array
	| Float32Array
	| Float64Array;

export function columnKey(componentId: number, fieldId: number): number {
	return (componentId << 16) | fieldId;
}

export class StoreLayoutOverflowError extends Error {
	constructor(byteOff: number) {
		super(
			`SAB column layout offset ${byteOff} reaches or exceeds the 2³¹ ` +
				`(${STORE_MAX_BYTE_OFFSET}-byte) ceiling. Past 2 GiB the signed-32-bit ` +
				`bitwise alignment math wraps to a negative or misaligned offset. This ` +
				`is a structural limit independent of the allocator cap, so a single ` +
				`store cannot back more than 2 GiB of column data.`
		);
		this.name = "StoreLayoutOverflowError";
	}
}

export function alignUp(off: number, align: number): number {
	// contract: STORE-7
	if (off + align > STORE_MAX_BYTE_OFFSET) {
		throw new StoreLayoutOverflowError(off);
	}
	return (off + (align - 1)) & ~(align - 1);
}

function createView(
	buffer: ArrayBufferLike,
	storeBase: number,
	typeTag: TypeTagValue,
	relOff: number,
	rowCapacity: number
): AnyTypedArray {
	// contract: STORE-1
	const byteOff = storeBase + relOff;
	// contract: STORE-12
	switch (typeTag) {
		case TYPE_TAG.u8:
			return new Uint8Array(buffer, byteOff, rowCapacity);
		case TYPE_TAG.i8:
			return new Int8Array(buffer, byteOff, rowCapacity);
		case TYPE_TAG.u16:
			return new Uint16Array(buffer, byteOff, rowCapacity);
		case TYPE_TAG.i16:
			return new Int16Array(buffer, byteOff, rowCapacity);
		case TYPE_TAG.u32:
			return new Uint32Array(buffer, byteOff, rowCapacity);
		case TYPE_TAG.i32:
			return new Int32Array(buffer, byteOff, rowCapacity);
		case TYPE_TAG.f32:
			return new Float32Array(buffer, byteOff, rowCapacity);
		case TYPE_TAG.f64:
			return new Float64Array(buffer, byteOff, rowCapacity);
	}
}

function planLayout(
	specs: readonly ArchetypeSpec[],
	regionOff: number,
	headroomBytes: number = 0
): { descriptors: ArchetypeDescriptor[]; totalBytes: number; regionBytes: number } {
	const naturalRegionSize = layoutDescriptorRegionBytes(
		specs.map((s) => ({
			archetypeId: s.archetypeId,
			componentMask: s.componentMask,
			rowCount: 0,
			enabledCount: 0,
			rowCapacity: s.rowCapacity,
			columns: s.columns.map((c) => ({
				componentId: c.componentId,
				fieldId: c.fieldId,
				typeTag: c.typeTag,
				byteOff: 0,
				stride: TYPE_TAG_STRIDE[c.typeTag]
			}))
		}))
	);
	// contract: STORE-14
	const regionSize = naturalRegionSize + headroomBytes;
	let cursor = regionOff + regionSize;

	const descriptors: ArchetypeDescriptor[] = new Array(specs.length);
	for (let i = 0; i < specs.length; i++) {
		const spec = specs[i];
		const columns: ColumnDescriptor[] = new Array(spec.columns.length);
		for (let j = 0; j < spec.columns.length; j++) {
			const c = spec.columns[j];
			const stride = TYPE_TAG_STRIDE[c.typeTag];
			// contract: STORE-10
			cursor = alignUp(cursor, stride);
			columns[j] = {
				componentId: c.componentId,
				fieldId: c.fieldId,
				typeTag: c.typeTag,
				byteOff: cursor,
				stride
			};
			cursor += stride * spec.rowCapacity;
		}
		descriptors[i] = {
			archetypeId: spec.archetypeId,
			componentMask: spec.componentMask,
			rowCount: 0,
			enabledCount: 0,
			rowCapacity: spec.rowCapacity,
			columns
		};
	}
	// contract: STORE-7
	if (cursor > STORE_MAX_BYTE_OFFSET) {
		throw new StoreLayoutOverflowError(cursor);
	}
	return { descriptors, totalBytes: cursor, regionBytes: regionSize };
}

export { planLayout };

export interface CreateColumnStoreOptions {
	readonly reservedDescriptorBytes?: number;
	readonly commandRingCapacitySlots?: number;
	readonly entityIndexCapacity?: number;
	readonly eventRingCapacitySlots?: number;
	readonly actionRingCapacitySlots?: number;
	readonly regions?: readonly StoreRegionSpec[];
	readonly bindingsRegionBytes?: number;
	readonly storeBase?: number;
	readonly layoutFloor?: number;
}

// contract: STORE-10
export const STORE_BASE_ALIGNMENT = 16;

const REGION_ALIGNMENT = 8;

export function assertStoreBase(storeBase: number): void {
	if (!Number.isInteger(storeBase) || storeBase < 0) {
		throw new RangeError(`createColumnStore: storeBase must be an integer >= 0, got ${storeBase}`);
	}
	if (storeBase % STORE_BASE_ALIGNMENT !== 0) {
		throw new RangeError(
			`createColumnStore: storeBase must be a multiple of ${STORE_BASE_ALIGNMENT}, got ${storeBase}`
		);
	}
}

export interface ColumnStoreInternal extends ColumnStore {
	readonly _regionBytes: number;
	readonly _allocator: BufferAllocator;
	readonly _reservedDescriptorBytes: number;
	readonly _usedDescriptorBytes?: number;
	readonly _layoutFloor?: number;
}

export function usedDescriptorBytes(archetypes: ReadonlyMap<number, ArchetypeViews>): number {
	let used = 0;
	for (const [, arch] of archetypes) used += archetypeDescriptorBytes(arch.columnsInOrder.length);
	return used;
}

export function isColumnStoreInternal(store: ColumnStore): store is ColumnStoreInternal {
	const s = store as Partial<ColumnStoreInternal>;
	return (
		typeof s._regionBytes === "number" &&
		typeof s._allocator === "function" &&
		typeof s._reservedDescriptorBytes === "number"
	);
}

export function holdsForeignPage(allocator: BufferAllocator, start: number, end: number): boolean {
	return foreignPages(allocator).some(([from, to]) => start < to && end > from);
}

export function createColumnStore(
	specs: readonly ArchetypeSpec[],
	allocator: BufferAllocator = DEFAULT_SAB_ALLOCATOR,
	options: CreateColumnStoreOptions = {}
): ColumnStore {
	const storeBase = options.storeBase ?? 0;
	assertStoreBase(storeBase);
	const regionOffsets = {} as Record<StoreRegionOffsetField, number>;
	// contract: STORE-23
	let cursor = STORE_HEADER_BYTES + alignUp(options.layoutFloor ?? 0, STORE_BASE_ALIGNMENT);
	for (let i = 0; i < STORE_PREFIX_REGIONS.length; i++) {
		const region = STORE_PREFIX_REGIONS[i];
		const bytes = region.sizeFromOptions(options);
		if (bytes > 0) cursor = alignUp(cursor, REGION_ALIGNMENT);
		// contract: STORE-20
		regionOffsets[region.headerOff] = bytes === 0 ? 0 : cursor;
		cursor += bytes;
	}

	const consumerRegions = options.regions ?? [];
	assertRegionSpecs(consumerRegions);
	const regionTableCount = consumerRegions.length;
	const regionTableOff = regionTableCount > 0 ? cursor : 0;
	cursor += regionTableBytes(regionTableCount);
	const regionEntries: RegionTableEntry[] = new Array(regionTableCount);
	for (let i = 0; i < consumerRegions.length; i++) {
		const spec = consumerRegions[i];
		cursor = alignUp(cursor, REGION_ALIGNMENT);
		regionEntries[i] = { regionId: spec.id, byteOffset: cursor, byteLength: spec.bytes };
		cursor += spec.bytes;
	}

	// contract: STORE-19
	const bindingsBytes = options.bindingsRegionBytes ?? 0;
	if (bindingsBytes > 0) cursor = alignUp(cursor, REGION_ALIGNMENT);
	const bindingsOff = bindingsBytes === 0 ? 0 : cursor;
	cursor += bindingsBytes;

	const layoutDescriptorOff = cursor;
	const { descriptors, totalBytes, regionBytes } = planLayout(
		specs,
		layoutDescriptorOff,
		options.reservedDescriptorBytes ?? 0
	);

	// contract: STORE-21
	if (holdsForeignPage(allocator, storeBase, storeBase + totalBytes)) {
		throw new StoreCapExceededError(
			`the store must be one piece of ${totalBytes} bytes from byte ${storeBase}, and something else added pages to the memory there. Give the memory more initial pages`,
			storeBase + totalBytes,
			null
		);
	}
	const buffer = allocator(storeBase + totalBytes);
	const view = new DataView(buffer, storeBase);

	const header: StoreHeader = {
		magic: STORE_MAGIC,
		simAbiVersion: SIM_ABI_VERSION,
		viewStamp: 0,
		// contract: STORE-11
		capacity: totalBytes,
		archetypeCount: specs.length,
		layoutDescriptorOff,
		bindingsOff,
		regionTableOff,
		regionTableCount,
		commandRingOff: regionOffsets.command_ring_off,
		entityIndexOff: regionOffsets.entity_index_off,
		eventRingOff: regionOffsets.event_ring_off,
		actionRingOff: regionOffsets.action_ring_off
	};
	writeStoreHeader(view, header);
	// contract: STORE-18
	if (bindingsBytes > 0) new Uint8Array(buffer, storeBase + bindingsOff, bindingsBytes).fill(0);
	for (let i = 0; i < STORE_PREFIX_REGIONS.length; i++) {
		const region = STORE_PREFIX_REGIONS[i];
		const off = regionOffsets[region.headerOff];
		if (off !== 0) region.init(view, off, options);
	}
	if (regionTableOff !== 0) writeRegionTable(view, regionTableOff, regionEntries);
	for (let i = 0; i < consumerRegions.length; i++) {
		consumerRegions[i].init(view, regionEntries[i].byteOffset);
	}
	writeLayoutDescriptorRegion(view, layoutDescriptorOff, descriptors);

	const archetypes = createArchetypeViews(buffer, storeBase, descriptors);

	const store: ColumnStoreInternal = {
		buffer,
		view,
		header,
		storeBase,
		archetypes,
		_regionBytes: regionBytes,
		_allocator: allocator,
		_reservedDescriptorBytes: options.reservedDescriptorBytes ?? 0,
		_usedDescriptorBytes: usedDescriptorBytes(archetypes),
		_layoutFloor: options.layoutFloor
	};
	return store;
}

export { COMMAND_RING_DEFAULT_CAPACITY_SLOTS };

export { ENTITY_INDEX_DEFAULT_CAPACITY };

export { EVENT_RING_DEFAULT_CAPACITY_SLOTS };

export function createArchetypeViews(
	buffer: ArrayBufferLike,
	storeBase: number,
	descriptors: readonly ArchetypeDescriptor[]
): Map<number, ArchetypeViews> {
	const archetypes = new Map<number, ArchetypeViews>();
	for (let i = 0; i < descriptors.length; i++) {
		const d = descriptors[i];
		const columnsInOrder: ColumnView[] = new Array(d.columns.length);
		const columns = new Map<number, ColumnView>();
		for (let j = 0; j < d.columns.length; j++) {
			const c = d.columns[j];
			const colView: ColumnView = {
				componentId: c.componentId,
				fieldId: c.fieldId,
				typeTag: c.typeTag,
				byteOff: c.byteOff,
				stride: c.stride,
				view: createView(buffer, storeBase, c.typeTag, c.byteOff, d.rowCapacity)
			};
			columnsInOrder[j] = colView;
			columns.set(columnKey(c.componentId, c.fieldId), colView);
		}
		archetypes.set(d.archetypeId, {
			archetypeId: d.archetypeId,
			componentMask: d.componentMask,
			rowCapacity: d.rowCapacity,
			columns,
			columnsInOrder
		});
	}
	return archetypes;
}
