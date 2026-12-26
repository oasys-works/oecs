/***
 * How a worker finds its columns. It walks the table of archetypes in the store and
 * gives the place of each column that a kernel names.
 *
 * `worker_loop.ts` uses it. The layout that it reads is the one of
 * `core/store/vendored_abi/abi.ts`.
 ***/

// contract: PACKAGE-6
import {
	ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	ARCHETYPE_DESCRIPTOR_OFFSETS,
	COLUMN_DESCRIPTOR_BYTES,
	COLUMN_DESCRIPTOR_OFFSETS,
	COMPONENT_MASK_WORDS,
	STORE_HEADER_OFFSETS
} from "../../core/store/vendored_abi/abi.ts";

type ColumnView =
	| Uint8Array
	| Int8Array
	| Uint16Array
	| Int16Array
	| Uint32Array
	| Int32Array
	| Float32Array
	| Float64Array;

// contract: WORKER-35
const TAG_CTOR = [
	Uint8Array,
	Int8Array,
	Uint16Array,
	Int16Array,
	Uint32Array,
	Int32Array,
	Float32Array,
	Float64Array
] as const;

export interface BoundArchetype {
	readonly descriptorOff: number;
	readonly rowCapacity: number;
	readonly views: ColumnView[];
	readonly offsets: number[];
}

export function readViewStamp(buffer: ArrayBufferLike, storeBase: number): number {
	return new DataView(buffer).getUint32(storeBase + STORE_HEADER_OFFSETS.view_stamp, true);
}

// contract: WORKER-8
export function readEnabledCount(buffer: ArrayBufferLike, descriptorOff: number): number {
	return new DataView(buffer).getUint32(
		descriptorOff + ARCHETYPE_DESCRIPTOR_OFFSETS.enabled_count,
		true
	);
}

export function bindArchetypes(
	buffer: ArrayBufferLike,
	storeBase: number,
	specs: Int32Array,
	include: Uint32Array,
	exclude: Uint32Array | null,
	anyOf: Uint32Array | null,
	wantViews: boolean
): BoundArchetype[] {
	const dv = new DataView(buffer);
	const archetypeCount = dv.getUint32(storeBase + STORE_HEADER_OFFSETS.archetype_count, true);
	let off = storeBase + dv.getUint32(storeBase + STORE_HEADER_OFFSETS.layout_descriptor_off, true);
	const wantCount = specs.length >> 1;
	const out: BoundArchetype[] = [];

	for (let a = 0; a < archetypeCount; a++) {
		const columnCount = dv.getUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.column_count, true);
		// contract: STORE-13
		const next = off + ARCHETYPE_DESCRIPTOR_HEADER_BYTES + columnCount * COLUMN_DESCRIPTOR_BYTES;
		if (columnCount === 0) {
			off = next;
			continue;
		}
		let matches = true;
		let overlap = 0;
		for (let w = 0; w < COMPONENT_MASK_WORDS; w++) {
			const mask = dv.getUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.component_mask + w * 4, true);
			// contract: PRIMITIVE-1
			if ((mask & include[w]) >>> 0 !== include[w]) {
				matches = false;
				break;
			}
			if (exclude !== null && (mask & exclude[w]) !== 0) {
				matches = false;
				break;
			}
			if (anyOf !== null) overlap |= mask & anyOf[w];
		}
		if (!matches || (anyOf !== null && overlap === 0)) {
			off = next;
			continue;
		}

		const rowCapacity = dv.getUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.row_capacity, true);
		const colBase = off + ARCHETYPE_DESCRIPTOR_HEADER_BYTES;
		const views: ColumnView[] = wantViews ? new Array<ColumnView>(wantCount) : [];
		const offsets: number[] = wantViews ? [] : new Array<number>(wantCount);
		let found = 0;
		for (let c = 0; c < columnCount && found < wantCount; c++) {
			const co = colBase + c * COLUMN_DESCRIPTOR_BYTES;
			const cid = dv.getUint16(co + COLUMN_DESCRIPTOR_OFFSETS.component_id, true);
			const fid = dv.getUint16(co + COLUMN_DESCRIPTOR_OFFSETS.field_id, true);
			// contract: WORKER-10
			for (let s = 0; s < wantCount; s++) {
				if (specs[s * 2] !== cid || specs[s * 2 + 1] !== fid) continue;
				// contract: STORE-1
				const address = storeBase + dv.getUint32(co + COLUMN_DESCRIPTOR_OFFSETS.byte_off, true);
				if (wantViews) {
					const Ctor = TAG_CTOR[dv.getUint8(co + COLUMN_DESCRIPTOR_OFFSETS.type_tag)];
					// contract: STORE-12
					views[s] = new Ctor(buffer, address, rowCapacity);
				} else {
					offsets[s] = address;
				}
				found++;
			}
		}
		if (found === wantCount) out.push({ descriptorOff: off, rowCapacity, views, offsets });
		off = next;
	}
	return out;
}

export function rangeBegin(rows: number, index: number, count: number): number {
	return Math.floor((rows * index) / count);
}
