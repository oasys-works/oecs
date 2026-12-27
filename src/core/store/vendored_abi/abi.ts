/**
 * ABI constants. The offsets and sizes of the header, the tables and their entries
 * in the shared store.
 *
 * `../header.ts`, `../descriptor.ts` and `../region_table.ts` export them again. The
 * worker pool imports this file directly, because it has no other imports.
 */

// contract: STORE-2
export const STORE_MAGIC = 0x314d4953;
export const SIM_ABI_VERSION = 1;
// contract: SAVE-2
export const LEGACY_ABSOLUTE_ABI_VERSION = 0;
export const LEGACY_ARCHETYPE_DESCRIPTOR_HEADER_BYTES = 36;
// contract: STORE-2
export const COMPONENT_MASK_WORDS = 4;

// contract: STORE-2
export const STORE_HEADER_BYTES = 52;
export const STORE_HEADER_OFFSETS = {
	magic: 0,
	sim_abi_version: 4,
	view_stamp: 8,
	capacity: 12,
	archetype_count: 16,
	layout_descriptor_off: 20,
	command_ring_off: 24,
	action_ring_off: 28,
	entity_index_off: 32,
	event_ring_off: 36,
	region_table_off: 40,
	region_table_count: 44,
	bindings_off: 48
} as const;

// contract: STORE-2
export const REGION_TABLE_ENTRY_BYTES = 12;
export const REGION_TABLE_ENTRY_OFFSETS = {
	region_id: 0,
	byte_offset: 4,
	byte_length: 8
} as const;

// contract: STORE-2
export const COLUMN_DESCRIPTOR_BYTES = 16;
export const COLUMN_DESCRIPTOR_OFFSETS = {
	component_id: 0,
	field_id: 2,
	type_tag: 4,
	byte_off: 8,
	stride: 12
} as const;

// contract: STORE-2
export const ARCHETYPE_DESCRIPTOR_HEADER_BYTES = 40;
export const ARCHETYPE_DESCRIPTOR_OFFSETS = {
	archetype_id: 0,
	component_mask: 4,
	row_count: 20,
	row_capacity: 24,
	column_count: 28,
	enabled_count: 32,
	entity_ids_off: 36
} as const;
