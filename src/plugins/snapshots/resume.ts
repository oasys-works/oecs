/**
 * World snapshot and resume framing, and host-state serialization.
 *
 * `Store.snapshot()` and `Store.restore()` mount a captured world back onto a
 * live, ticking `Store` ("rewind a running world and keep ticking"). A full
 * snapshot is six sections:
 *
 *   1. **dense**, the store column bytes (`columnStoreBytesView`): every
 *      component column, the entity-index region (generations, archetype and row
 *      per slot, plus the high-water `length` header), and the layout
 *      descriptors. The section starts at the store's header and every offset
 *      inside it is relative, so it carries no store base. A world at one base
 *      therefore mounts a world captured at another.
 *   2. **sparse**, out-of-identity components + relations (`snapshotSparse`).
 *   3. **host-state**, the host-side bookkeeping the SAB does not carry: the
 *      world tick, the entity recycle free-list (in live LIFO order. There is no
 *      byte source for it, and its order is load-bearing for byte-identical
 *      resume, see below), the alive count, and per-archetype `length` and
 *      `enabledCount` (the SAB descriptor omits these for tag-only archetypes,
 *      so the capture takes them for every archetype uniformly).
 *   4. **storage**, one named entry for each plugin store. A version 1
 *      frame has no such section.
 *   5. **order**, the visit order that `visit_order.ts` writes. Frames before
 *      version 4 have no such section.
 *   6. **events**, the waiting events and the position of each reader, which
 *      `saved_events.ts` writes. Frames before version 5 have no such section.
 *
 * **Why serialize the free-list rather than rescan it.** A scan of the restored
 * entity-index region recovers the *set* of recycled slots but not the *order*
 * they sit on the recycle stack, that order is pure destroy history with no byte
 * source. The order is load-bearing: a post-resume `spawn` reuses the stack top,
 * and the index it draws feeds the canonical-ordered sparse `stateHash` fold (and
 * the whole-SAB `columnStoreStateHash` via the entity-index region). A different
 * reuse order means a diverged hash on the first post-resume spawn that touches
 * a sparse store or relation. Serializing the list costs a small block off the
 * tick path, and it keeps the runtime LIFO allocator untouched while making
 * resume exact.
 *
 * This module holds only the *pure* framing and serialization. `dense_rows.ts`
 * reads and checks the dense section, and `snapshot_service.ts` loads it.
 */

import {
	ECS_SNAPSHOT_VERSION,
	type ArchetypeRowState,
	type HostState
} from "../../core/ecs/snapshot";

/** Magic for the combined world-snapshot frame (`"WRS0"` little-endian). Distinct
 * from the SAB `STORE_MAGIC` so a bare dense snapshot fed to `restore` is
 * rejected with a clear error instead of being mis-parsed as a combined frame. */
export const WORLD_SNAPSHOT_MAGIC = 0x30535257;

// `ECSRestoreError` lives in `utils/error.ts` and is re-exported here.
// The store's restore-time host-row rebuild throws it, and a value import of
// this module from the store would pin the framing and serialization code into
// every world, including one that installs no snapshot plugin.
import { ECSRestoreError } from "../../core/ecs/utils/error";
export { ECSRestoreError };

// The frame version and the host-state shapes are the core's, because `Store`
// rebuilds its rows from a `HostState` and the root entry reports the version.
export { ECS_SNAPSHOT_VERSION };
export type { ArchetypeRowState, HostState };

const U32 = 4;
const F64 = 8;

/** Serialize host-state to a self-contained little-endian byte buffer. Layout:
 *
 *   [u32 tick][u32 highWater][u32 alive_count]
 *   [u32 freeCount][u32 free_index × freeCount]
 *   [u32 archCount][(u32 id, u32 length, u32 enabled_count) × archCount]
 *   [u32 nextTick][f64 accumulator]
 */
export function serializeHostState(hs: HostState): Uint8Array {
	const freeCount = hs.freeIndices.length;
	const archCount = hs.archetypeRows.length;
	const bytes = U32 * (3 + 1 + freeCount + 1 + archCount * 3 + 1) + F64;
	const out = new Uint8Array(bytes);
	const view = new DataView(out.buffer);
	let off = 0;
	const put = (v: number): void => {
		view.setUint32(off, v, true);
		off += U32;
	};
	put(hs.tick);
	put(hs.entityHighWater);
	put(hs.entityAliveCount);
	put(freeCount);
	for (let i = 0; i < freeCount; i++) put(hs.freeIndices[i]);
	put(archCount);
	for (let i = 0; i < archCount; i++) {
		const a = hs.archetypeRows[i];
		put(a.archetypeId);
		put(a.length);
		put(a.enabledCount);
	}
	put(hs.clock.nextTick);
	view.setFloat64(off, hs.clock.accumulator, true);
	return out;
}

/** Parse host-state bytes produced by `serializeHostState`. Throws
 * `ECSRestoreError` on truncation or a trailing-byte (non-canonical) buffer.
 * Frames before version 3 carry no clock, so `hasClock` is false for them. */
export function parseHostState(bytes: Uint8Array, hasClock = true): HostState {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const end = bytes.byteLength;
	let off = 0;
	const need = (n: number): void => {
		if (off + n > end) {
			throw new ECSRestoreError(
				`host-state truncated: need ${n} more bytes at offset ${off}, have ${end - off}`
			);
		}
	};
	const get = (): number => {
		need(U32);
		const v = view.getUint32(off, true);
		off += U32;
		return v;
	};
	const tick = get();
	const entityHighWater = get();
	const entityAliveCount = get();
	const freeCount = get();
	const freeIndices = new Array<number>(freeCount);
	for (let i = 0; i < freeCount; i++) freeIndices[i] = get();
	const archCount = get();
	const archetypeRows = new Array<ArchetypeRowState>(archCount);
	for (let i = 0; i < archCount; i++) {
		const archetypeId = get();
		const length = get();
		const enabledCount = get();
		archetypeRows[i] = { archetypeId, length, enabledCount };
	}
	const clock = { nextTick: tick + 1, accumulator: 0 };
	if (hasClock) {
		clock.nextTick = get();
		need(F64);
		clock.accumulator = view.getFloat64(off, true);
		off += F64;
		if (!(clock.accumulator >= 0) || clock.accumulator === Infinity) {
			throw new ECSRestoreError(
				`host-state holds an accumulator of ${clock.accumulator}, which is not a time`
			);
		}
	}
	if (off !== end) {
		throw new ECSRestoreError(
			`host-state has ${end - off} trailing bytes after its last field (not a canonical encoding)`
		);
	}
	return { tick, entityHighWater, entityAliveCount, freeIndices, archetypeRows, clock };
}

/** Assemble the combined world-snapshot frame from its six sections. Layout:
 *
 *   [u32 magic][u32 version][u32 denseLen][u32 sparseLen][u32 hostLen][u32 storageLen][u32 orderLen][u32 eventsLen]
 *   [dense][sparse][host][storage][order][events]
 */
export function frameWorldSnapshot(
	dense: Uint8Array,
	sparse: Uint8Array,
	host: Uint8Array,
	storage: Uint8Array,
	order: Uint8Array = new Uint8Array(0),
	events: Uint8Array = new Uint8Array(0)
): Uint8Array {
	const header = U32 * 8;
	const sections = [dense, sparse, host, storage, order, events];
	const out = new Uint8Array(sections.reduce((sum, { length }) => sum + length, header));
	const view = new DataView(out.buffer);
	view.setUint32(0, WORLD_SNAPSHOT_MAGIC, true);
	view.setUint32(4, ECS_SNAPSHOT_VERSION, true);
	let at = header;
	sections.forEach((section, i) => {
		view.setUint32(8 + i * U32, section.length, true);
		out.set(section, at);
		at += section.length;
	});
	return out;
}

/** The frame version with no storage section and a five-word header. */
export const LEGACY_ECS_SNAPSHOT_VERSION = 1;
/** The frame version whose host state has no clock. */
export const CLOCKLESS_ECS_SNAPSHOT_VERSION = 2;
/** The frame version with no visit-order section and a six-word header. */
export const ORDERLESS_ECS_SNAPSHOT_VERSION = 3;
/** The frame version with no events section and a seven-word header. */
export const EVENTLESS_ECS_SNAPSHOT_VERSION = 4;

/** The sections of a combined frame, as zero-copy subviews over `bytes`.
 * `storage` is `null` for a version 1 frame. */
export interface WorldSnapshotSections {
	readonly dense: Uint8Array;
	readonly sparse: Uint8Array;
	readonly host: Uint8Array;
	readonly storage: Uint8Array | null;
	/** `null` for a frame with no visit order. */
	readonly order: Uint8Array | null;
	/** `null` for a frame of a world without the events plugin. */
	readonly events: Uint8Array | null;
	readonly hasClock: boolean;
}

/** Split a combined frame back into its sections. Validates magic, version, and
 * an exact (no trailing bytes) frame. Throws `ECSRestoreError` otherwise. */
export function unframeWorldSnapshot(bytes: Uint8Array): WorldSnapshotSections {
	const legacyHeader = U32 * 5;
	if (bytes.byteLength < legacyHeader) {
		throw new ECSRestoreError(
			`world snapshot too small: ${bytes.byteLength} bytes (frame header needs ${legacyHeader})`
		);
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const magic = view.getUint32(0, true);
	if (magic !== WORLD_SNAPSHOT_MAGIC) {
		throw new ECSRestoreError(
			`bad world-snapshot magic: 0x${magic.toString(16).padStart(8, "0")} ` +
				`(expected 0x${WORLD_SNAPSHOT_MAGIC.toString(16).padStart(8, "0")}). ` +
				`A bare dense (SAB) snapshot is not a combined world snapshot, pass the ` +
				`bytes from ECS.snapshot(), not columnStoreBytesView().`
		);
	}
	const version = view.getUint32(4, true);
	if (
		version !== ECS_SNAPSHOT_VERSION &&
		version !== EVENTLESS_ECS_SNAPSHOT_VERSION &&
		version !== ORDERLESS_ECS_SNAPSHOT_VERSION &&
		version !== CLOCKLESS_ECS_SNAPSHOT_VERSION &&
		version !== LEGACY_ECS_SNAPSHOT_VERSION
	) {
		throw new ECSRestoreError(
			`incompatible world-snapshot version: snapshot=${version}, build=${ECS_SNAPSHOT_VERSION}`
		);
	}
	const legacy = version === LEGACY_ECS_SNAPSHOT_VERSION;
	const ordered = version > ORDERLESS_ECS_SNAPSHOT_VERSION;
	const hasEvents = version > EVENTLESS_ECS_SNAPSHOT_VERSION;
	const header = legacy ? legacyHeader : U32 * (hasEvents ? 8 : ordered ? 7 : 6);
	if (bytes.byteLength < header) {
		throw new ECSRestoreError(
			`world snapshot too small: ${bytes.byteLength} bytes (frame header needs ${header})`
		);
	}
	const denseLen = view.getUint32(8, true);
	const sparseLen = view.getUint32(12, true);
	const hostLen = view.getUint32(16, true);
	const storageLen = legacy ? 0 : view.getUint32(20, true);
	const orderLen = ordered ? view.getUint32(24, true) : 0;
	const eventsLen = hasEvents ? view.getUint32(28, true) : 0;
	const total = header + denseLen + sparseLen + hostLen + storageLen + orderLen + eventsLen;
	if (total !== bytes.byteLength) {
		throw new ECSRestoreError(
			`world-snapshot frame mismatch: header declares ${header}+${denseLen}+${sparseLen}+` +
				`${hostLen}+${storageLen}+${orderLen}+${eventsLen}=${total} bytes, buffer is ${bytes.byteLength}`
		);
	}
	const base = bytes.byteOffset;
	const buf = bytes.buffer;
	let at = base + header;
	const dense = new Uint8Array(buf, at, denseLen);
	at += denseLen;
	const sparse = new Uint8Array(buf, at, sparseLen);
	at += sparseLen;
	const host = new Uint8Array(buf, at, hostLen);
	at += hostLen;
	const storage = legacy ? null : new Uint8Array(buf, at, storageLen);
	at += storageLen;
	const order = orderLen === 0 ? null : new Uint8Array(buf, at, orderLen);
	at += orderLen;
	const events = eventsLen === 0 ? null : new Uint8Array(buf, at, eventsLen);
	return {
		dense,
		sparse,
		host,
		storage,
		order,
		events,
		hasClock: version > CLOCKLESS_ECS_SNAPSHOT_VERSION
	};
}

/** One section of a plugin store, as a subview over the frame. */
export interface StorageSection {
	readonly name: string;
	readonly bytes: Uint8Array;
}

const utf8Encoder = new TextEncoder();
// `fatal`, so a damaged name refuses.
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/** Serialize the plugin stores' sections. Layout:
 *
 *   [u32 count] then, per store, [u32 nameLen][name utf-8][u32 dataLen][data]
 *
 * In registration order. */
export function serializeStorageSections(sections: readonly StorageSection[]): Uint8Array {
	const names = sections.map((s) => utf8Encoder.encode(s.name));
	let len = U32;
	for (let i = 0; i < sections.length; i++)
		len += U32 + names[i].length + U32 + sections[i].bytes.length;
	const out = new Uint8Array(len);
	const view = new DataView(out.buffer);
	view.setUint32(0, sections.length, true);
	let at = U32;
	for (let i = 0; i < sections.length; i++) {
		view.setUint32(at, names[i].length, true);
		at += U32;
		out.set(names[i], at);
		at += names[i].length;
		view.setUint32(at, sections[i].bytes.length, true);
		at += U32;
		out.set(sections[i].bytes, at);
		at += sections[i].bytes.length;
	}
	return out;
}

/** Parse the storage section into subviews over `bytes`. Throws
 * `ECSRestoreError` on a bad length or trailing bytes. */
export function parseStorageSections(bytes: Uint8Array): StorageSection[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const need = (at: number, n: number, what: string): void => {
		if (at + n > bytes.byteLength) {
			throw new ECSRestoreError(
				`storage section truncated: ${what} needs ${n} bytes at ${at}, section is ${bytes.byteLength}`
			);
		}
	};
	need(0, U32, "the store count");
	const count = view.getUint32(0, true);
	const out: StorageSection[] = [];
	let at = U32;
	for (let i = 0; i < count; i++) {
		need(at, U32, `the name length of store ${i}`);
		const nameLen = view.getUint32(at, true);
		at += U32;
		need(at, nameLen, `the name of store ${i}`);
		let name: string;
		try {
			name = utf8Decoder.decode(bytes.subarray(at, at + nameLen));
		} catch {
			throw new ECSRestoreError(`storage section: the name of store ${i} is not valid UTF-8`);
		}
		at += nameLen;
		need(at, U32, `the data length of store '${name}'`);
		const dataLen = view.getUint32(at, true);
		at += U32;
		need(at, dataLen, `the data of store '${name}'`);
		out.push({ name, bytes: bytes.subarray(at, at + dataLen) });
		at += dataLen;
	}
	if (at !== bytes.byteLength) {
		throw new ECSRestoreError(
			`storage section frame mismatch: ${count} stores end at byte ${at}, section is ${bytes.byteLength}`
		);
	}
	return out;
}
