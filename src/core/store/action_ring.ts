/**
 * Action ring. It carries the input of a client from the main thread to a
 * worker, in the shared store.
 *
 * `column_store.ts` places it and `header.ts` points at it. The header is that
 * of `command_ring.ts`, and a slot holds a length instead of a code.
 *
 *   write_head u32 | read_head u32 | capacity u32 | overflow u32
 *   slots: length u8, payload 15 bytes
 */

// contract: STORE-2
export const ACTION_RING_HEADER_BYTES = 16;

export const ACTION_RING_SLOT_BYTES = 16;

export const ACTION_RING_DEFAULT_CAPACITY_SLOTS = 256;

export const ACTION_RING_MAX_PAYLOAD_BYTES = ACTION_RING_SLOT_BYTES - 1;

// contract: STORE-2
export const ACTION_RING_HEADER_OFFSETS = {
	write_head: 0,
	read_head: 4,
	capacity_slots: 8,
	overflow_flag: 12
} as const;

const HEAD_WRITE_IDX = ACTION_RING_HEADER_OFFSETS.write_head / 4;
const HEAD_READ_IDX = ACTION_RING_HEADER_OFFSETS.read_head / 4;
const HEAD_CAPACITY_IDX = ACTION_RING_HEADER_OFFSETS.capacity_slots / 4;
const HEAD_OVERFLOW_IDX = ACTION_RING_HEADER_OFFSETS.overflow_flag / 4;

// contract: RING-5
function headView(view: DataView, ringOff: number): Int32Array {
	return new Int32Array(view.buffer, view.byteOffset + ringOff, 4);
}

export function actionRingBytes(capacitySlots: number): number {
	return ACTION_RING_HEADER_BYTES + capacitySlots * ACTION_RING_SLOT_BYTES;
}

// contract: RING-3
function isPow2(n: number): boolean {
	return n > 0 && (n & (n - 1)) === 0;
}

export class ActionRingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ActionRingError";
	}
}

export function initActionRing(view: DataView, ringOff: number, capacitySlots: number): void {
	if (!isPow2(capacitySlots)) {
		throw new ActionRingError(
			`action ring capacity_slots must be a positive power of two (got ${capacitySlots})`
		);
	}
	// contract: RING-7
	if ((view.byteOffset + ringOff) % 4 !== 0) {
		throw new ActionRingError(
			`action ring header must be 4-byte aligned for Atomics ` +
				`(view.byteOffset ${view.byteOffset} + ringOff ${ringOff} is not a multiple of 4)`
		);
	}
	const heads = headView(view, ringOff);
	Atomics.store(heads, HEAD_WRITE_IDX, 0);
	Atomics.store(heads, HEAD_READ_IDX, 0);
	Atomics.store(heads, HEAD_CAPACITY_IDX, capacitySlots);
	Atomics.store(heads, HEAD_OVERFLOW_IDX, 0);
}

export function actionRingWriteHead(view: DataView, ringOff: number): number {
	return Atomics.load(headView(view, ringOff), HEAD_WRITE_IDX) >>> 0;
}
export function actionRingReadHead(view: DataView, ringOff: number): number {
	return Atomics.load(headView(view, ringOff), HEAD_READ_IDX) >>> 0;
}
export function actionRingCapacitySlots(view: DataView, ringOff: number): number {
	return Atomics.load(headView(view, ringOff), HEAD_CAPACITY_IDX) >>> 0;
}
export function actionRingOverflow(view: DataView, ringOff: number): boolean {
	return Atomics.load(headView(view, ringOff), HEAD_OVERFLOW_IDX) !== 0;
}

// contract: RING-3
export function pendingActionCount(view: DataView, ringOff: number): number {
	return (actionRingWriteHead(view, ringOff) - actionRingReadHead(view, ringOff)) >>> 0;
}

// contract: RING-1, RING-2
export function pushAction(view: DataView, ringOff: number, payload: Uint8Array): boolean {
	const len = payload.byteLength;
	if (len === 0) {
		throw new ActionRingError("action payload must be at least 1 byte (got 0)");
	}
	if (len > ACTION_RING_MAX_PAYLOAD_BYTES) {
		throw new ActionRingError(
			`action payload of ${len} bytes exceeds slot limit ${ACTION_RING_MAX_PAYLOAD_BYTES}`
		);
	}
	const heads = headView(view, ringOff);
	const writeHead = Atomics.load(heads, HEAD_WRITE_IDX) >>> 0;
	const readHead = Atomics.load(heads, HEAD_READ_IDX) >>> 0;
	const capacity = Atomics.load(heads, HEAD_CAPACITY_IDX) >>> 0;
	if ((writeHead - readHead) >>> 0 >= capacity) {
		Atomics.store(heads, HEAD_OVERFLOW_IDX, 1);
		return false;
	}
	const slotIdx = writeHead & (capacity - 1);
	const slotOff = ringOff + ACTION_RING_HEADER_BYTES + slotIdx * ACTION_RING_SLOT_BYTES;
	view.setUint8(slotOff, len);
	// contract: STORE-1
	const dest = new Uint8Array(
		view.buffer,
		view.byteOffset + slotOff + 1,
		ACTION_RING_MAX_PAYLOAD_BYTES
	);
	dest.set(payload);
	// contract: RING-5
	Atomics.store(heads, HEAD_WRITE_IDX, (writeHead + 1) >>> 0);
	return true;
}

export function popAction(view: DataView, ringOff: number, outPayload: Uint8Array): number {
	if (outPayload.byteLength < ACTION_RING_MAX_PAYLOAD_BYTES) {
		throw new ActionRingError(
			`outPayload must be at least ${ACTION_RING_MAX_PAYLOAD_BYTES} bytes (got ${outPayload.byteLength})`
		);
	}
	const heads = headView(view, ringOff);
	const writeHead = Atomics.load(heads, HEAD_WRITE_IDX) >>> 0;
	const readHead = Atomics.load(heads, HEAD_READ_IDX) >>> 0;
	if (writeHead === readHead) return 0;
	const capacity = Atomics.load(heads, HEAD_CAPACITY_IDX) >>> 0;
	const slotIdx = readHead & (capacity - 1);
	const slotOff = ringOff + ACTION_RING_HEADER_BYTES + slotIdx * ACTION_RING_SLOT_BYTES;
	const len = view.getUint8(slotOff);
	const src = new Uint8Array(
		view.buffer,
		view.byteOffset + slotOff + 1,
		ACTION_RING_MAX_PAYLOAD_BYTES
	);
	outPayload.set(src);
	// contract: RING-5
	Atomics.store(heads, HEAD_READ_IDX, (readHead + 1) >>> 0);
	return len;
}

// contract: RING-4, RING-6
export function drainActionRing(
	view: DataView,
	ringOff: number,
	handler: (payload: Uint8Array) => void
): number {
	let drained = 0;
	const scratch = new Uint8Array(ACTION_RING_MAX_PAYLOAD_BYTES);
	while (pendingActionCount(view, ringOff) > 0) {
		const len = popAction(view, ringOff, scratch);
		handler(scratch.slice(0, len));
		drained++;
	}
	return drained;
}

export function clearActionRingOverflow(view: DataView, ringOff: number): void {
	Atomics.store(headView(view, ringOff), HEAD_OVERFLOW_IDX, 0);
}
