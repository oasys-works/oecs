/***
 * The rows of a saved world, read from its dense section and checked.
 *
 * A restore copies these rows into the live store. It does not mount the saved
 * bytes, so the save may have other archetypes and other capacities than the
 * live world. Everything here is read-only: a refusal leaves the world as it was.
 *
 * Cold path.
 ***/

import { BitSet } from "../../type_primitives";
import type { ArchetypeColumnLayout } from "../../core/ecs/archetype";
import type { HostState, SnapshotHost } from "../../core/ecs/snapshot";
import { createEntityId, MAX_INDEX, MAX_LIVE_GENERATION } from "../../core/ecs/entity";
import { UNASSIGNED } from "../../core/ecs/utils/constants";
import { UNPLACED_DISABLED } from "../../core/ecs/utils/unplaced";
import {
	ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	COMPONENT_MASK_WORDS,
	entityIndexCapacity,
	entityIndexLimit,
	entityIndexRegionBytes,
	ENTITY_INDEX_HEADER_BYTES,
	ENTITY_INDEX_HEADER_OFFSETS,
	LEGACY_ABSOLUTE_ABI_VERSION,
	LEGACY_ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	readLayoutDescriptorRegion,
	readStoreHeader,
	SIM_ABI_VERSION,
	STORE_HEADER_BYTES,
	STORE_HEADER_OFFSETS,
	STORE_MAGIC,
	TYPED_ARRAY_TAG_TO_TYPE_TAG,
	type ArchetypeDescriptor
} from "../../core/store";
import { ECSRestoreError } from "../../core/ecs/utils/error";

export interface SavedArchetype {
	readonly mask: BitSet;
	/** Entity id of each row. */
	readonly ids: Int32Array;
	readonly enabledCount: number;
	/** The live rows of each column, in layout order. */
	readonly columns: readonly Uint8Array[];
}

export interface SavedRows {
	readonly archetypes: readonly SavedArchetype[];
	/** One entry for each slot ever issued. */
	readonly generations: Int32Array;
	/** Position in `archetypes`, or `UNASSIGNED` for a free slot. */
	readonly entityArchetypes: Int32Array;
	readonly entityRows: Int32Array;
	readonly regions: readonly Uint8Array[];
}

const refuse = (message: string): never => {
	throw new ECSRestoreError(message);
};

function readDescriptors(dense: Uint8Array): {
	view: DataView;
	entityIndexOff: number;
	descriptors: readonly ArchetypeDescriptor[];
} {
	if (dense.byteLength < STORE_HEADER_BYTES) {
		refuse(
			`dense section too small: ${dense.byteLength} bytes (SAB header needs ${STORE_HEADER_BYTES})`
		);
	}
	const view = new DataView(dense.buffer, dense.byteOffset, dense.byteLength);
	const magic = view.getUint32(STORE_HEADER_OFFSETS.magic, true);
	if (magic !== STORE_MAGIC) {
		refuse(
			`dense section bad magic: 0x${magic.toString(16).padStart(8, "0")} ` +
				`(expected SAB magic 0x${STORE_MAGIC.toString(16).padStart(8, "0")})`
		);
	}
	const abi = view.getUint32(STORE_HEADER_OFFSETS.sim_abi_version, true);
	// Version 0 reads as version 1: a version 0 store always sat at byte 0, so
	// its offsets are offsets from the header. The 0.5 line wrote version 0.
	if (abi !== SIM_ABI_VERSION && abi !== LEGACY_ABSOLUTE_ABI_VERSION) {
		refuse(`dense section incompatible sim_abi_version: snapshot=${abi}, build=${SIM_ABI_VERSION}`);
	}
	const header = readStoreHeader(view);
	if (header.layoutDescriptorOff > dense.byteLength) {
		refuse(
			`dense layoutDescriptorOff ${header.layoutDescriptorOff} is outside the section ` +
				`(${dense.byteLength} bytes)`
		);
	}
	if (header.entityIndexOff + ENTITY_INDEX_HEADER_BYTES > dense.byteLength) {
		refuse(
			`dense entityIndexOff ${header.entityIndexOff} is outside the section (${dense.byteLength} bytes)`
		);
	}
	const descriptors = readLayoutDescriptorRegion(
		view,
		header.layoutDescriptorOff,
		header.archetypeCount,
		abi === LEGACY_ABSOLUTE_ABI_VERSION
			? LEGACY_ARCHETYPE_DESCRIPTOR_HEADER_BYTES
			: ARCHETYPE_DESCRIPTOR_HEADER_BYTES
	);
	return { view, entityIndexOff: header.entityIndexOff, descriptors };
}

function readMask(words: readonly number[]): BitSet {
	const mask = new BitSet();
	for (let bit = 0; bit < COMPONENT_MASK_WORDS * 32; bit++)
		if ((words[bit >>> 5] >>> (bit & 31)) & 1) mask.set(bit);
	return mask;
}

function readColumns(
	dense: Uint8Array,
	desc: ArchetypeDescriptor,
	layouts: readonly ArchetypeColumnLayout[] | null,
	rows: number
): Uint8Array[] {
	if (layouts === null) {
		return refuse(
			`archetype ${desc.archetypeId} holds a component that this world did not register. ` +
				`Register the same components, in the same order, before you restore`
		);
	}
	const columns: Uint8Array[] = [];
	for (const layout of layouts) {
		for (let field = 0; field < layout.fieldTypes.length; field++) {
			const saved = desc.columns[columns.length];
			const type = TYPED_ARRAY_TAG_TO_TYPE_TAG[layout.fieldTypes[field]];
			if (
				saved === undefined ||
				saved.componentId !== (layout.componentId as number) ||
				saved.fieldId !== field ||
				saved.typeTag !== type
			) {
				const has =
					saved === undefined
						? "no column"
						: `(c${saved.componentId},f${saved.fieldId},t${saved.typeTag})`;
				refuse(
					`archetype ${desc.archetypeId} column ${columns.length} layout mismatch: ` +
						`live=(c${layout.componentId},f${field},t${type}), snapshot=${has}`
				);
			}
			const bytes = rows * saved.stride;
			if (saved.byteOff + bytes > dense.byteLength) {
				refuse(
					`archetype ${desc.archetypeId} column ${columns.length} reads past the ` +
						`${dense.byteLength}-byte section`
				);
			}
			columns.push(dense.subarray(saved.byteOff, saved.byteOff + bytes));
		}
	}
	if (columns.length !== desc.columns.length) {
		refuse(
			`archetype ${desc.archetypeId} column-count mismatch: live=${columns.length}, ` +
				`snapshot=${desc.columns.length}`
		);
	}
	return columns;
}

function checkGeneration(index: number, generation: number): void {
	if (generation < 0 || generation > MAX_LIVE_GENERATION)
		refuse(`slot ${index} holds generation ${generation}, which no entity can have`);
}

function checkFreeList(host: HostState, archetypes: Int32Array, generations: Int32Array): void {
	let alive = 0;
	for (let i = 0; i < archetypes.length; i++) if (archetypes[i] !== UNASSIGNED) alive++;
	if (alive !== host.entityAliveCount) {
		refuse(
			`the snapshot holds ${alive} entities, and its host state says ${host.entityAliveCount}`
		);
	}
	const seen = new Uint8Array(archetypes.length);
	for (const index of host.freeIndices) {
		if (index >= archetypes.length || archetypes[index] !== UNASSIGNED || seen[index] === 1)
			refuse(`the free list names slot ${index}, which is not free`);
		seen[index] = 1;
		// The complement marks a free slot. An older version saved none.
		checkGeneration(index, generations[index] < 0 ? ~generations[index] : generations[index]);
	}
}

export function readSavedRows(
	dense: Uint8Array,
	host: HostState,
	limit: number,
	live: Pick<SnapshotHost, "layoutsFor" | "regionBytes">
): SavedRows {
	try {
		const { view, entityIndexOff, descriptors } = readDescriptors(dense);
		const capacity = entityIndexCapacity(view, entityIndexOff);
		const savedLimit = entityIndexLimit(view, entityIndexOff);
		if (savedLimit !== limit || capacity > MAX_INDEX + 1) {
			refuse(
				`entity-index capacity mismatch: live=${limit}, snapshot=${savedLimit}. ` +
					`Create this world with the memory.entities of the saved one`
			);
		}
		const issued = view.getUint32(entityIndexOff + ENTITY_INDEX_HEADER_OFFSETS.length, true);
		if (issued > capacity || issued !== host.entityHighWater) {
			refuse(`the entity index holds ${issued} slots, and its host state ${host.entityHighWater}`);
		}
		if (entityIndexOff + entityIndexRegionBytes(capacity) > dense.byteLength) {
			refuse(`the entity index reads past the ${dense.byteLength}-byte dense section`);
		}
		// Copies, because a section can start at any byte of the frame.
		const slots = (column: number): Int32Array => {
			const at = entityIndexOff + ENTITY_INDEX_HEADER_BYTES + column * capacity * 4;
			return new Int32Array(dense.slice(at, at + issued * 4).buffer);
		};
		const generations = slots(0);
		const entityArchetypes = slots(1);
		const entityRows = slots(2);

		if (host.archetypeRows.length !== descriptors.length) {
			refuse(
				`the snapshot holds ${descriptors.length} archetypes, and its host state ` +
					`${host.archetypeRows.length}`
			);
		}
		const positions = new Map<number, number>();
		const masks = new Set<string>();
		const archetypes = descriptors.map((desc, i): SavedArchetype => {
			const { archetypeId, length, enabledCount } = host.archetypeRows[i];
			if (archetypeId !== desc.archetypeId || positions.has(archetypeId)) {
				refuse(`the host state names archetype ${archetypeId}, expected ${desc.archetypeId}`);
			}
			if (length > issued || enabledCount > length) {
				refuse(`archetype ${archetypeId} has ${length} rows, ${enabledCount} of them enabled`);
			}
			positions.set(archetypeId, i);
			masks.add(desc.componentMask.join());
			const mask = readMask(desc.componentMask);
			return {
				mask,
				ids: new Int32Array(length).fill(UNASSIGNED),
				enabledCount,
				columns: readColumns(dense, desc, live.layoutsFor(mask), length)
			};
		});

		if (masks.size !== descriptors.length) refuse("two archetypes hold the same components");

		let placed = 0;
		for (let i = 0; i < issued; i++) {
			if (entityArchetypes[i] === UNASSIGNED) continue;
			const at = positions.get(entityArchetypes[i]);
			const row = entityRows[i];
			const ids = at === undefined ? undefined : archetypes[at].ids;
			const rowless =
				at !== undefined &&
				(row === UNASSIGNED || row === UNPLACED_DISABLED) &&
				archetypes[at].mask.isEmpty();
			if (ids === undefined || (!rowless && ids[row] !== UNASSIGNED)) {
				refuse(`entity slot ${i} names row ${row} of archetype ${entityArchetypes[i]}`);
			}
			checkGeneration(i, generations[i]);
			entityArchetypes[i] = at!;
			if (rowless) continue;
			ids![row] = createEntityId(i, generations[i]) as number;
			placed++;
		}
		const rows = archetypes.reduce((sum, a) => sum + a.ids.length, 0);
		if (placed !== rows) refuse(`the snapshot has ${rows} rows and ${placed} entities in them`);
		checkFreeList(host, entityArchetypes, generations);

		const regions = live.regionBytes({ buffer: dense.buffer, view, storeBase: dense.byteOffset });
		return { archetypes, generations, entityArchetypes, entityRows, regions };
	} catch (e) {
		if (e instanceof ECSRestoreError) throw e;
		const why = e instanceof Error ? e.message : String(e);
		throw new ECSRestoreError(`dense section layout is corrupt or truncated: ${why}`);
	}
}
