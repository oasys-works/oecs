/**
 * Archetype descriptors. The table in the shared store that says where the columns
 * of each archetype are.
 *
 * `header.ts` points at the table. `column_store.ts`, `extend.ts`, `grow.ts` and
 * `shrink.ts` write it, and a compiled module reads it. `vendored_abi/abi.ts` holds
 * the offsets of the fields.
 *
 *   archetype header, then one entry for each column | next archetype | ...
 */

import {
	COLUMN_DESCRIPTOR_BYTES,
	COLUMN_DESCRIPTOR_OFFSETS,
	ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	LEGACY_ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	ARCHETYPE_DESCRIPTOR_OFFSETS,
	COMPONENT_MASK_WORDS
} from "./vendored_abi/abi";

export {
	COLUMN_DESCRIPTOR_BYTES,
	COLUMN_DESCRIPTOR_OFFSETS,
	ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	LEGACY_ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	ARCHETYPE_DESCRIPTOR_OFFSETS,
	COMPONENT_MASK_WORDS
};

// contract: STORE-2
export const TYPE_TAG = {
	u8: 0,
	i8: 1,
	u16: 2,
	i16: 3,
	u32: 4,
	i32: 5,
	f32: 6,
	f64: 7
} as const;

export type TypeTagValue = (typeof TYPE_TAG)[keyof typeof TYPE_TAG];

export const TYPE_TAG_STRIDE: Readonly<Record<TypeTagValue, number>> = Object.freeze({
	[TYPE_TAG.u8]: 1,
	[TYPE_TAG.i8]: 1,
	[TYPE_TAG.u16]: 2,
	[TYPE_TAG.i16]: 2,
	[TYPE_TAG.u32]: 4,
	[TYPE_TAG.i32]: 4,
	[TYPE_TAG.f32]: 4,
	[TYPE_TAG.f64]: 8
});

export const TYPED_ARRAY_TAG_TO_TYPE_TAG = {
	u8: TYPE_TAG.u8,
	i8: TYPE_TAG.i8,
	u16: TYPE_TAG.u16,
	i16: TYPE_TAG.i16,
	u32: TYPE_TAG.u32,
	i32: TYPE_TAG.i32,
	f32: TYPE_TAG.f32,
	f64: TYPE_TAG.f64
} as const;

export interface ColumnDescriptor {
	readonly componentId: number;
	readonly fieldId: number;
	readonly typeTag: TypeTagValue;
	readonly byteOff: number;
	readonly stride: number;
}

export function writeColumnDescriptor(view: DataView, off: number, c: ColumnDescriptor): void {
	view.setUint16(off + COLUMN_DESCRIPTOR_OFFSETS.component_id, c.componentId, true);
	view.setUint16(off + COLUMN_DESCRIPTOR_OFFSETS.field_id, c.fieldId, true);
	view.setUint8(off + COLUMN_DESCRIPTOR_OFFSETS.type_tag, c.typeTag);
	view.setUint32(off + COLUMN_DESCRIPTOR_OFFSETS.byte_off, c.byteOff, true);
	view.setUint16(off + COLUMN_DESCRIPTOR_OFFSETS.stride, c.stride, true);
}

export function readColumnDescriptor(view: DataView, off: number): ColumnDescriptor {
	return {
		componentId: view.getUint16(off + COLUMN_DESCRIPTOR_OFFSETS.component_id, true),
		fieldId: view.getUint16(off + COLUMN_DESCRIPTOR_OFFSETS.field_id, true),
		typeTag: view.getUint8(off + COLUMN_DESCRIPTOR_OFFSETS.type_tag) as TypeTagValue,
		byteOff: view.getUint32(off + COLUMN_DESCRIPTOR_OFFSETS.byte_off, true),
		stride: view.getUint16(off + COLUMN_DESCRIPTOR_OFFSETS.stride, true)
	};
}

// contract: COMP-4
export const STORE_DESCRIPTOR_COMPONENT_LIMIT = COMPONENT_MASK_WORDS * 32;

export interface ArchetypeDescriptor {
	readonly archetypeId: number;
	readonly componentMask: readonly number[];
	readonly rowCount: number;
	readonly rowCapacity: number;
	readonly enabledCount: number;
	readonly columns: readonly ColumnDescriptor[];
}

export function archetypeDescriptorBytes(
	columnCount: number,
	headerBytes: number = ARCHETYPE_DESCRIPTOR_HEADER_BYTES
): number {
	return headerBytes + columnCount * COLUMN_DESCRIPTOR_BYTES;
}

export function writeArchetypeDescriptor(
	view: DataView,
	off: number,
	d: ArchetypeDescriptor
): number {
	view.setUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.archetype_id, d.archetypeId, true);
	for (let w = 0; w < COMPONENT_MASK_WORDS; w++) {
		view.setUint32(
			off + ARCHETYPE_DESCRIPTOR_OFFSETS.component_mask + w * 4,
			d.componentMask[w] ?? 0,
			true
		);
	}
	view.setUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.row_count, d.rowCount, true);
	view.setUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.row_capacity, d.rowCapacity, true);
	view.setUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.column_count, d.columns.length, true);
	view.setUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.enabled_count, d.enabledCount, true);
	// contract: STORE-24
	view.setUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.entity_ids_off, 0, true);

	let colOff = off + ARCHETYPE_DESCRIPTOR_HEADER_BYTES;
	for (let i = 0; i < d.columns.length; i++) {
		writeColumnDescriptor(view, colOff, d.columns[i]);
		colOff += COLUMN_DESCRIPTOR_BYTES;
	}
	return colOff;
}

export function readArchetypeDescriptor(
	view: DataView,
	off: number,
	headerBytes: number = ARCHETYPE_DESCRIPTOR_HEADER_BYTES
): ArchetypeDescriptor {
	const columnCount = view.getUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.column_count, true);
	const columns: ColumnDescriptor[] = new Array(columnCount);
	let colOff = off + headerBytes;
	for (let i = 0; i < columnCount; i++) {
		columns[i] = readColumnDescriptor(view, colOff);
		colOff += COLUMN_DESCRIPTOR_BYTES;
	}
	const componentMask: number[] = new Array(COMPONENT_MASK_WORDS);
	for (let w = 0; w < COMPONENT_MASK_WORDS; w++) {
		componentMask[w] = view.getUint32(
			off + ARCHETYPE_DESCRIPTOR_OFFSETS.component_mask + w * 4,
			true
		);
	}
	return {
		archetypeId: view.getUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.archetype_id, true),
		componentMask,
		rowCount: view.getUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.row_count, true),
		rowCapacity: view.getUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.row_capacity, true),
		enabledCount: view.getUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.enabled_count, true),
		columns
	};
}

export function writeLayoutDescriptorRegion(
	view: DataView,
	regionOff: number,
	descriptors: readonly ArchetypeDescriptor[]
): number {
	let off = regionOff;
	for (let i = 0; i < descriptors.length; i++) {
		off = writeArchetypeDescriptor(view, off, descriptors[i]);
	}
	return off;
}

// contract: STORE-13
export function readLayoutDescriptorRegion(
	view: DataView,
	regionOff: number,
	archetypeCount: number,
	headerBytes: number = ARCHETYPE_DESCRIPTOR_HEADER_BYTES
): readonly ArchetypeDescriptor[] {
	const out: ArchetypeDescriptor[] = new Array(archetypeCount);
	let off = regionOff;
	for (let i = 0; i < archetypeCount; i++) {
		const d = readArchetypeDescriptor(view, off, headerBytes);
		out[i] = d;
		off += archetypeDescriptorBytes(d.columns.length, headerBytes);
	}
	return out;
}

export function layoutDescriptorRegionBytes(descriptors: readonly ArchetypeDescriptor[]): number {
	let total = 0;
	for (let i = 0; i < descriptors.length; i++) {
		total += archetypeDescriptorBytes(descriptors[i].columns.length);
	}
	return total;
}
