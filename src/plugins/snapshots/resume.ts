/**
 * The frame of a world save, its host state and its storage section. Everything is
 * little-endian.
 *
 * Frame, with the lengths in the order of the sections:
 *   [u32 magic][u32 version][u32 length x 6]
 *   [dense][sparse][host][storage][order][events]
 * Host state:
 *   [u32 tick][u32 highWater][u32 aliveCount]
 *   [u32 freeCount][u32 slot x freeCount]
 *   [u32 archCount][(u32 id, u32 length, u32 enabledCount) x archCount]
 *   [u32 nextTick][f64 accumulator]
 * Storage section:
 *   [u32 count] then, per store, [u32 nameLen][name utf-8][u32 dataLen][data]
 *
 * `snapshot_service.ts` fills the frame and loads it. The other sections have their
 * layouts in `dense_rows.ts`, `saved_events.ts` and `visit_order.ts`.
 */

import {
	ECS_SNAPSHOT_VERSION,
	type ArchetypeRowState,
	type HostState
} from "../../core/ecs/snapshot";

// contract: SAVE-5
export const WORLD_SNAPSHOT_MAGIC = 0x30535257;

import { ECSRestoreError } from "../../core/ecs/utils/error";
export { ECSRestoreError };

export { ECS_SNAPSHOT_VERSION };
export type { ArchetypeRowState, HostState };

const U32 = 4;
const F64 = 8;

export function serializeHostState(hs: HostState): Uint8Array {
	const freeCount = hs.freeIndices.length;
	const archCount = hs.archetypeRows.length;
	const bytes = U32 * (3 + 1 + freeCount + 1 + archCount * 3 + 1) + 2 * F64;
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
	view.setFloat64(off + F64, hs.clock.nextStep, true);
	return out;
}

export function parseHostState(bytes: Uint8Array, hasClock = true, hasSteps = hasClock): HostState {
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
	// contract: RESTORE-17
	need(freeCount * U32);
	const freeIndices = new Array<number>(freeCount);
	for (let i = 0; i < freeCount; i++) freeIndices[i] = get();
	const archCount = get();
	// contract: RESTORE-17
	need(archCount * 3 * U32);
	const archetypeRows = new Array<ArchetypeRowState>(archCount);
	for (let i = 0; i < archCount; i++) {
		const archetypeId = get();
		const length = get();
		const enabledCount = get();
		archetypeRows[i] = { archetypeId, length, enabledCount };
	}
	const clock = { nextTick: tick + 1, accumulator: 0, nextStep: 0 };
	// contract: SAVE-5
	if (hasClock) {
		clock.nextTick = get();
		need(F64);
		clock.accumulator = view.getFloat64(off, true);
		off += F64;
		// contract: RESTORE-2
		if (!(clock.accumulator >= 0) || clock.accumulator === Infinity) {
			throw new ECSRestoreError(
				`host-state holds an accumulator of ${clock.accumulator}, which is not a time`
			);
		}
	}
	// contract: SAVE-5
	if (hasSteps) {
		need(F64);
		clock.nextStep = view.getFloat64(off, true);
		off += F64;
		// contract: RESTORE-2
		if (!Number.isSafeInteger(clock.nextStep) || clock.nextStep < 0) {
			throw new ECSRestoreError(
				`host-state holds ${clock.nextStep} fixed steps, which is not a count`
			);
		}
	}
	// contract: RESTORE-2
	if (off !== end) {
		throw new ECSRestoreError(
			`host-state has ${end - off} trailing bytes after its last field (not a canonical encoding)`
		);
	}
	return { tick, entityHighWater, entityAliveCount, freeIndices, archetypeRows, clock };
}

export function frameWorldSnapshot(
	dense: Uint8Array,
	sparse: Uint8Array,
	host: Uint8Array,
	storage: Uint8Array,
	order: Uint8Array = new Uint8Array(0),
	events: Uint8Array = new Uint8Array(0)
): Uint8Array {
	return frameWithDense(
		(allocate, at) => new Uint8Array(allocate(at + dense.length)).set(dense, at),
		[sparse, host, storage, order, events]
	);
}

export type DenseWriter = (allocate: (end: number) => ArrayBuffer, at: number) => void;

// contract: SAVE-6
export function frameWithDense(
	writeDense: DenseWriter,
	sections: readonly Uint8Array[]
): Uint8Array {
	const header = U32 * 8;
	const rest = sections.reduce((sum, { length }) => sum + length, 0);
	let out = new Uint8Array(0);
	let at = header;
	writeDense((end) => {
		at = end;
		out = new Uint8Array(end + rest);
		return out.buffer as ArrayBuffer;
	}, header);
	const view = new DataView(out.buffer);
	view.setUint32(0, WORLD_SNAPSHOT_MAGIC, true);
	view.setUint32(4, ECS_SNAPSHOT_VERSION, true);
	view.setUint32(8, at - header, true);
	sections.forEach((section, i) => {
		view.setUint32(12 + i * U32, section.length, true);
		out.set(section, at);
		at += section.length;
	});
	return out;
}

export const LEGACY_ECS_SNAPSHOT_VERSION = 1;
export const CLOCKLESS_ECS_SNAPSHOT_VERSION = 2;
export const ORDERLESS_ECS_SNAPSHOT_VERSION = 3;
export const EVENTLESS_ECS_SNAPSHOT_VERSION = 4;
export const STEPLESS_ECS_SNAPSHOT_VERSION = 5;
export const ROOMY_ECS_SNAPSHOT_VERSION = 6;

export interface WorldSnapshotSections {
	readonly dense: Uint8Array;
	readonly sparse: Uint8Array;
	readonly host: Uint8Array;
	readonly storage: Uint8Array | null;
	readonly order: Uint8Array | null;
	readonly events: Uint8Array | null;
	readonly hasClock: boolean;
	readonly hasSteps: boolean;
}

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
		version !== ROOMY_ECS_SNAPSHOT_VERSION &&
		version !== STEPLESS_ECS_SNAPSHOT_VERSION &&
		version !== EVENTLESS_ECS_SNAPSHOT_VERSION &&
		version !== ORDERLESS_ECS_SNAPSHOT_VERSION &&
		version !== CLOCKLESS_ECS_SNAPSHOT_VERSION &&
		version !== LEGACY_ECS_SNAPSHOT_VERSION
	) {
		throw new ECSRestoreError(
			`incompatible world-snapshot version: snapshot=${version}, build=${ECS_SNAPSHOT_VERSION}`
		);
	}
	// contract: SAVE-5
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
	// contract: RESTORE-2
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
		hasClock: version > CLOCKLESS_ECS_SNAPSHOT_VERSION,
		hasSteps: version > STEPLESS_ECS_SNAPSHOT_VERSION
	};
}

export interface StorageSection {
	readonly name: string;
	readonly bytes: Uint8Array;
}

const utf8Encoder = new TextEncoder();
// contract: EVENT-21, RESTORE-2
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

// contract: RESTORE-2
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
