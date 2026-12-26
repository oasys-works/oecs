/**
 * Store header. The first bytes of a store, which point at all of its parts.
 *
 * `column_store.ts` writes it, and every change of the layout updates it. A compiled
 * module reads it. `vendored_abi/abi.ts` holds the offsets of the fields.
 */

import {
	STORE_MAGIC,
	SIM_ABI_VERSION,
	LEGACY_ABSOLUTE_ABI_VERSION,
	STORE_HEADER_BYTES,
	STORE_HEADER_OFFSETS,
	REGION_TABLE_ENTRY_BYTES,
	REGION_TABLE_ENTRY_OFFSETS
} from "./vendored_abi/abi";

export {
	STORE_MAGIC,
	SIM_ABI_VERSION,
	LEGACY_ABSOLUTE_ABI_VERSION,
	STORE_HEADER_BYTES,
	STORE_HEADER_OFFSETS,
	REGION_TABLE_ENTRY_BYTES,
	REGION_TABLE_ENTRY_OFFSETS
};

export interface StoreHeader {
	readonly magic: number;
	readonly simAbiVersion: number;
	readonly viewStamp: number;
	readonly capacity: number;
	readonly archetypeCount: number;
	readonly layoutDescriptorOff: number;
	readonly commandRingOff: number;
	readonly actionRingOff: number;
	readonly entityIndexOff: number;
	readonly eventRingOff: number;
	readonly regionTableOff: number;
	readonly regionTableCount: number;
	readonly bindingsOff: number;
}

export function writeStoreHeader(view: DataView, h: StoreHeader): void {
	view.setUint32(STORE_HEADER_OFFSETS.magic, h.magic, true);
	view.setUint32(STORE_HEADER_OFFSETS.sim_abi_version, h.simAbiVersion, true);
	view.setUint32(STORE_HEADER_OFFSETS.view_stamp, h.viewStamp, true);
	view.setUint32(STORE_HEADER_OFFSETS.capacity, h.capacity, true);
	view.setUint32(STORE_HEADER_OFFSETS.archetype_count, h.archetypeCount, true);
	view.setUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, h.layoutDescriptorOff, true);
	view.setUint32(STORE_HEADER_OFFSETS.command_ring_off, h.commandRingOff, true);
	view.setUint32(STORE_HEADER_OFFSETS.action_ring_off, h.actionRingOff, true);
	view.setUint32(STORE_HEADER_OFFSETS.entity_index_off, h.entityIndexOff, true);
	view.setUint32(STORE_HEADER_OFFSETS.event_ring_off, h.eventRingOff, true);
	view.setUint32(STORE_HEADER_OFFSETS.region_table_off, h.regionTableOff, true);
	view.setUint32(STORE_HEADER_OFFSETS.region_table_count, h.regionTableCount, true);
	view.setUint32(STORE_HEADER_OFFSETS.bindings_off, h.bindingsOff, true);
}

export function readStoreHeader(view: DataView): StoreHeader {
	return {
		magic: view.getUint32(STORE_HEADER_OFFSETS.magic, true),
		simAbiVersion: view.getUint32(STORE_HEADER_OFFSETS.sim_abi_version, true),
		viewStamp: view.getUint32(STORE_HEADER_OFFSETS.view_stamp, true),
		capacity: view.getUint32(STORE_HEADER_OFFSETS.capacity, true),
		archetypeCount: view.getUint32(STORE_HEADER_OFFSETS.archetype_count, true),
		layoutDescriptorOff: view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true),
		commandRingOff: view.getUint32(STORE_HEADER_OFFSETS.command_ring_off, true),
		actionRingOff: view.getUint32(STORE_HEADER_OFFSETS.action_ring_off, true),
		entityIndexOff: view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true),
		eventRingOff: view.getUint32(STORE_HEADER_OFFSETS.event_ring_off, true),
		regionTableOff: view.getUint32(STORE_HEADER_OFFSETS.region_table_off, true),
		regionTableCount: view.getUint32(STORE_HEADER_OFFSETS.region_table_count, true),
		bindingsOff: view.getUint32(STORE_HEADER_OFFSETS.bindings_off, true)
	};
}

export function bumpViewStamp(view: DataView): number {
	// contract: STORE-4
	const next = (view.getUint32(STORE_HEADER_OFFSETS.view_stamp, true) + 1) >>> 0;
	view.setUint32(STORE_HEADER_OFFSETS.view_stamp, next, true);
	return next;
}

export function isValidStoreHeader(view: DataView): boolean {
	if (view.byteLength < STORE_HEADER_BYTES) return false;
	if (view.getUint32(STORE_HEADER_OFFSETS.magic, true) !== STORE_MAGIC) return false;
	// contract: STORE-2
	if (view.getUint32(STORE_HEADER_OFFSETS.sim_abi_version, true) !== SIM_ABI_VERSION) return false;
	return true;
}
