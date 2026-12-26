/**
 * Region table. The list in the shared store of the regions that a consumer
 * declared, by id.
 *
 * `column_store.ts` writes the table and places the regions, and `layout_ops.ts`
 * carries them through a move. A host finds a region here, and a compiled module
 * reads the same table.
 *
 *   region_id u32 | byte_offset u32 | byte_length u32 | next region | ...
 */

import {
	REGION_TABLE_ENTRY_BYTES,
	REGION_TABLE_ENTRY_OFFSETS,
	STORE_HEADER_OFFSETS
} from "./vendored_abi/abi";

export { REGION_TABLE_ENTRY_BYTES, REGION_TABLE_ENTRY_OFFSETS };

export interface StoreRegionSpec {
	readonly id: number;
	readonly name: string;
	readonly bytes: number;
	readonly init: (view: DataView, off: number) => void;
}

export interface RegionTableEntry {
	readonly regionId: number;
	readonly byteOffset: number;
	readonly byteLength: number;
}

export interface ColumnStoreRegionHandle {
	readonly buffer: ArrayBufferLike;
	readonly view: DataView;
	readonly offset: number;
	readonly bytes: number;
}

export class RegionRegistryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RegionRegistryError";
	}
}

export function regionTableBytes(count: number): number {
	return count * REGION_TABLE_ENTRY_BYTES;
}

function readHeaderRegionTableCount(view: DataView, tableOff: number): number {
	const count = view.getUint32(STORE_HEADER_OFFSETS.region_table_count, true);
	if (tableOff + regionTableBytes(count) > view.byteLength) {
		throw new RegionRegistryError(
			`region table of ${count} entries at byte ${tableOff} overruns the buffer (${view.byteLength} bytes)`
		);
	}
	return count;
}

export function assertRegionSpecs(regions: readonly StoreRegionSpec[]): void {
	const seen = new Set<number>();
	for (let i = 0; i < regions.length; i++) {
		const r = regions[i];
		if (!Number.isInteger(r.id) || r.id <= 0) {
			throw new RegionRegistryError(
				`region "${r.name}" has invalid id ${r.id}, region ids must be positive integers (0 is the absent sentinel)`
			);
		}
		if (seen.has(r.id)) {
			throw new RegionRegistryError(
				`duplicate region id ${r.id} (region "${r.name}"), ids must be distinct within a consumer's region set`
			);
		}
		seen.add(r.id);
		if (!Number.isInteger(r.bytes) || r.bytes <= 0) {
			throw new RegionRegistryError(
				`region "${r.name}" (id ${r.id}) has invalid byte size ${r.bytes}, must be a positive integer`
			);
		}
	}
}

export function writeRegionTableEntry(view: DataView, off: number, e: RegionTableEntry): void {
	view.setUint32(off + REGION_TABLE_ENTRY_OFFSETS.region_id, e.regionId, true);
	view.setUint32(off + REGION_TABLE_ENTRY_OFFSETS.byte_offset, e.byteOffset, true);
	view.setUint32(off + REGION_TABLE_ENTRY_OFFSETS.byte_length, e.byteLength, true);
}

export function readRegionTableEntry(view: DataView, off: number): RegionTableEntry {
	return {
		regionId: view.getUint32(off + REGION_TABLE_ENTRY_OFFSETS.region_id, true),
		byteOffset: view.getUint32(off + REGION_TABLE_ENTRY_OFFSETS.byte_offset, true),
		byteLength: view.getUint32(off + REGION_TABLE_ENTRY_OFFSETS.byte_length, true)
	};
}

export function writeRegionTable(
	view: DataView,
	tableOff: number,
	entries: readonly RegionTableEntry[]
): void {
	for (let i = 0; i < entries.length; i++) {
		writeRegionTableEntry(view, tableOff + i * REGION_TABLE_ENTRY_BYTES, entries[i]);
	}
}

export function readRegionTable(
	view: DataView,
	tableOff: number,
	count: number
): RegionTableEntry[] {
	const out: RegionTableEntry[] = new Array(count);
	for (let i = 0; i < count; i++) {
		out[i] = readRegionTableEntry(view, tableOff + i * REGION_TABLE_ENTRY_BYTES);
	}
	return out;
}

export function readHeaderRegionTable(view: DataView): RegionTableEntry[] {
	const tableOff = view.getUint32(STORE_HEADER_OFFSETS.region_table_off, true);
	if (tableOff === 0) return [];
	const count = readHeaderRegionTableCount(view, tableOff);
	return readRegionTable(view, tableOff, count);
}

export function findRegionOffset(view: DataView, regionId: number): number {
	const tableOff = view.getUint32(STORE_HEADER_OFFSETS.region_table_off, true);
	if (tableOff === 0) return 0;
	const count = readHeaderRegionTableCount(view, tableOff);
	for (let i = 0; i < count; i++) {
		const off = tableOff + i * REGION_TABLE_ENTRY_BYTES;
		if (view.getUint32(off + REGION_TABLE_ENTRY_OFFSETS.region_id, true) === regionId) {
			return view.getUint32(off + REGION_TABLE_ENTRY_OFFSETS.byte_offset, true);
		}
	}
	// contract: STORE-20
	return 0;
}

export function findRegionEntry(view: DataView, regionId: number): RegionTableEntry | null {
	const tableOff = view.getUint32(STORE_HEADER_OFFSETS.region_table_off, true);
	if (tableOff === 0) return null;
	const count = readHeaderRegionTableCount(view, tableOff);
	for (let i = 0; i < count; i++) {
		const entry = readRegionTableEntry(view, tableOff + i * REGION_TABLE_ENTRY_BYTES);
		if (entry.regionId === regionId) return entry;
	}
	return null;
}
