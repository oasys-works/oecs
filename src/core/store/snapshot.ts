/**
 * Store bytes. It gives the bytes of a store as one view, and makes a store from
 * such bytes again.
 *
 * The snapshots plugin saves the view, and `state_hash.ts` hashes it.
 */

import {
	STORE_HEADER_BYTES,
	STORE_HEADER_OFFSETS,
	STORE_MAGIC,
	SIM_ABI_VERSION,
	LEGACY_ABSOLUTE_ABI_VERSION,
	readStoreHeader
} from "./header";
import {
	ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	LEGACY_ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	TYPE_TAG_STRIDE,
	readLayoutDescriptorRegion,
	writeLayoutDescriptorRegion,
	type ArchetypeDescriptor
} from "./descriptor";
import { alignUp, assertStoreBase, createArchetypeViews, type ColumnStore } from "./column_store";
import { DEFAULT_SAB_ALLOCATOR, type BufferAllocator } from "./allocator";
import { StoreRestoreError } from "../restore_errors";

export { StoreRestoreError };

export interface RestoreColumnStoreOptions {
	readonly storeBase?: number;
}

// contract: SAVE-4, STORE-1, STORE-11
export function columnStoreBytesView(store: ColumnStore): Uint8Array {
	const capacity = store.view.getUint32(STORE_HEADER_OFFSETS.capacity, true);
	return new Uint8Array(store.buffer, store.storeBase, capacity);
}

const WIDEST_COLUMN_STRIDE = Math.max(...Object.values(TYPE_TAG_STRIDE));

// contract: SAVE-2
function legacyDescriptorShift(archetypeCount: number): number {
	const perArchetype = ARCHETYPE_DESCRIPTOR_HEADER_BYTES - LEGACY_ARCHETYPE_DESCRIPTOR_HEADER_BYTES;
	return alignUp(archetypeCount * perArchetype, WIDEST_COLUMN_STRIDE);
}

function migrateLegacyDescriptorRegion(bytes: Uint8Array): Uint8Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const regionOff = view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
	const archetypeCount = view.getUint32(STORE_HEADER_OFFSETS.archetype_count, true);
	const shift = legacyDescriptorShift(archetypeCount);
	if (shift === 0) return bytes;

	const old = readLayoutDescriptorRegion(
		view,
		regionOff,
		archetypeCount,
		LEGACY_ARCHETYPE_DESCRIPTOR_HEADER_BYTES
	);
	const out = new Uint8Array(bytes.byteLength + shift);
	out.set(bytes.subarray(0, regionOff), 0);
	out.set(bytes.subarray(regionOff), regionOff + shift);

	const outView = new DataView(out.buffer);
	const moved: ArchetypeDescriptor[] = old.map((d) => ({
		...d,
		columns: d.columns.map((c) => ({ ...c, byteOff: c.byteOff + shift }))
	}));
	writeLayoutDescriptorRegion(outView, regionOff, moved);
	const capacity = view.getUint32(STORE_HEADER_OFFSETS.capacity, true);
	outView.setUint32(STORE_HEADER_OFFSETS.capacity, capacity + shift, true);
	return out;
}

export function restoreColumnStore(
	bytes: Uint8Array,
	allocator: BufferAllocator = DEFAULT_SAB_ALLOCATOR,
	options: RestoreColumnStoreOptions = {}
): ColumnStore {
	const storeBase = options.storeBase ?? 0;
	assertStoreBase(storeBase);
	const inputView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

	if (bytes.byteLength < STORE_HEADER_BYTES) {
		throw new StoreRestoreError(
			`snapshot too small: ${bytes.byteLength} bytes (header alone needs ${STORE_HEADER_BYTES})`
		);
	}

	const magic = inputView.getUint32(STORE_HEADER_OFFSETS.magic, true);
	if (magic !== STORE_MAGIC) {
		throw new StoreRestoreError(
			`bad magic: 0x${magic.toString(16).padStart(8, "0")} (expected 0x${STORE_MAGIC.toString(16).padStart(8, "0")})`
		);
	}

	const abi = inputView.getUint32(STORE_HEADER_OFFSETS.sim_abi_version, true);
	// contract: SAVE-2, STORE-2
	if (abi !== SIM_ABI_VERSION && abi !== LEGACY_ABSOLUTE_ABI_VERSION) {
		throw new StoreRestoreError(
			`incompatible sim_abi_version: snapshot=${abi}, build=${SIM_ABI_VERSION}`
		);
	}

	const inputRegionOff = inputView.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
	if (inputRegionOff > bytes.byteLength) {
		throw new StoreRestoreError(
			`layout_descriptor_off ${inputRegionOff} is outside the snapshot (${bytes.byteLength} bytes)`
		);
	}
	let dense = bytes;
	if (abi === LEGACY_ABSOLUTE_ABI_VERSION) {
		try {
			dense = migrateLegacyDescriptorRegion(bytes);
		} catch (e) {
			// contract: SAVE-3
			if (e instanceof RangeError) {
				throw new StoreRestoreError(
					`snapshot layout is corrupt or truncated: a version 0 descriptor reads past ` +
						`the ${bytes.byteLength}-byte span (${e.message})`
				);
			}
			throw e;
		}
	}

	const buffer = allocator(storeBase + dense.byteLength);
	// contract: SAVE-1
	new Uint8Array(buffer, storeBase, dense.byteLength).set(dense);

	const view = new DataView(buffer, storeBase);
	// contract: SAVE-2
	view.setUint32(STORE_HEADER_OFFSETS.sim_abi_version, SIM_ABI_VERSION, true);
	const header = readStoreHeader(view);

	if (header.layoutDescriptorOff < 0 || header.layoutDescriptorOff > dense.byteLength) {
		throw new StoreRestoreError(
			`layout_descriptor_off ${header.layoutDescriptorOff} is outside the snapshot (${dense.byteLength} bytes)`
		);
	}
	try {
		const descriptors = readLayoutDescriptorRegion(
			view,
			header.layoutDescriptorOff,
			header.archetypeCount
		);
		const archetypes = createArchetypeViews(buffer, storeBase, descriptors);
		return { buffer, view, header, storeBase, archetypes };
	} catch (e) {
		// contract: SAVE-3
		if (e instanceof RangeError) {
			throw new StoreRestoreError(
				`snapshot layout is corrupt or truncated: a descriptor offset or column ` +
					`extent reads past the ${dense.byteLength}-byte span (${e.message})`
			);
		}
		throw e;
	}
}
