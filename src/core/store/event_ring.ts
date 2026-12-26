/**
 * Event ring. It carries event payloads between the host and a compiled
 * module, in the shared store.
 *
 * `column_store.ts` places it and `header.ts` points at it. The layout is that
 * of `command_ring.ts`.
 */

// contract: STORE-2
export const EVENT_RING_HEADER_BYTES = 16;

export const EVENT_RING_SLOT_BYTES = 16;

export const EVENT_RING_DEFAULT_CAPACITY_SLOTS = 256;

// contract: STORE-2
export const EVENT_RING_HEADER_OFFSETS = {
	write_head: 0,
	read_head: 4,
	capacity_slots: 8,
	overflow_flag: 12
} as const;

// contract: RING-1
export const EVENT_OP_EMPTY = 0;

export function eventRingBytes(capacitySlots: number): number {
	return EVENT_RING_HEADER_BYTES + capacitySlots * EVENT_RING_SLOT_BYTES;
}

// contract: RING-3
function isPow2(n: number): boolean {
	return n > 0 && (n & (n - 1)) === 0;
}

export class EventRingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EventRingError";
	}
}

export function initEventRing(view: DataView, ringOff: number, capacitySlots: number): void {
	if (!isPow2(capacitySlots)) {
		throw new EventRingError(
			`event ring capacity_slots must be a positive power of two (got ${capacitySlots})`
		);
	}
	view.setUint32(ringOff + EVENT_RING_HEADER_OFFSETS.write_head, 0, true);
	view.setUint32(ringOff + EVENT_RING_HEADER_OFFSETS.read_head, 0, true);
	view.setUint32(ringOff + EVENT_RING_HEADER_OFFSETS.capacity_slots, capacitySlots, true);
	view.setUint32(ringOff + EVENT_RING_HEADER_OFFSETS.overflow_flag, 0, true);
}

export function eventRingWriteHead(view: DataView, ringOff: number): number {
	return view.getUint32(ringOff + EVENT_RING_HEADER_OFFSETS.write_head, true);
}
export function eventRingReadHead(view: DataView, ringOff: number): number {
	return view.getUint32(ringOff + EVENT_RING_HEADER_OFFSETS.read_head, true);
}
export function eventRingCapacitySlots(view: DataView, ringOff: number): number {
	return view.getUint32(ringOff + EVENT_RING_HEADER_OFFSETS.capacity_slots, true);
}
export function eventRingOverflow(view: DataView, ringOff: number): boolean {
	return view.getUint32(ringOff + EVENT_RING_HEADER_OFFSETS.overflow_flag, true) !== 0;
}

// contract: RING-3
export function pendingEventCount(view: DataView, ringOff: number): number {
	return (eventRingWriteHead(view, ringOff) - eventRingReadHead(view, ringOff)) >>> 0;
}

// contract: RING-1, RING-2, RING-5
export function pushEvent(
	view: DataView,
	ringOff: number,
	opCode: number,
	payload: Uint8Array
): boolean {
	if (opCode === EVENT_OP_EMPTY) {
		throw new EventRingError(`event opCode must be > 0 (0 is reserved as the empty-slot marker)`);
	}
	if (opCode < 0 || opCode > 0xff || !Number.isInteger(opCode)) {
		throw new EventRingError(`event opCode must be a u8 in [1, 255] (got ${opCode})`);
	}
	if (payload.byteLength !== EVENT_RING_SLOT_BYTES - 1) {
		throw new EventRingError(
			`event payload must be ${EVENT_RING_SLOT_BYTES - 1} bytes (got ${payload.byteLength})`
		);
	}
	const writeHead = eventRingWriteHead(view, ringOff);
	const readHead = eventRingReadHead(view, ringOff);
	const capacity = eventRingCapacitySlots(view, ringOff);
	if ((writeHead - readHead) >>> 0 >= capacity) {
		view.setUint32(ringOff + EVENT_RING_HEADER_OFFSETS.overflow_flag, 1, true);
		return false;
	}
	const slotIdx = writeHead & (capacity - 1);
	const slotOff = ringOff + EVENT_RING_HEADER_BYTES + slotIdx * EVENT_RING_SLOT_BYTES;
	view.setUint8(slotOff, opCode);
	// contract: STORE-1
	const dest = new Uint8Array(
		view.buffer,
		view.byteOffset + slotOff + 1,
		EVENT_RING_SLOT_BYTES - 1
	);
	dest.set(payload);
	view.setUint32(ringOff + EVENT_RING_HEADER_OFFSETS.write_head, (writeHead + 1) >>> 0, true);
	return true;
}

export function popEvent(view: DataView, ringOff: number, outPayload: Uint8Array): number {
	if (outPayload.byteLength !== EVENT_RING_SLOT_BYTES - 1) {
		throw new EventRingError(
			`outPayload must be ${EVENT_RING_SLOT_BYTES - 1} bytes (got ${outPayload.byteLength})`
		);
	}
	const writeHead = eventRingWriteHead(view, ringOff);
	const readHead = eventRingReadHead(view, ringOff);
	if (writeHead === readHead) return EVENT_OP_EMPTY;
	const capacity = eventRingCapacitySlots(view, ringOff);
	const slotIdx = readHead & (capacity - 1);
	const slotOff = ringOff + EVENT_RING_HEADER_BYTES + slotIdx * EVENT_RING_SLOT_BYTES;
	const opCode = view.getUint8(slotOff);
	const src = new Uint8Array(view.buffer, view.byteOffset + slotOff + 1, EVENT_RING_SLOT_BYTES - 1);
	outPayload.set(src);
	view.setUint32(ringOff + EVENT_RING_HEADER_OFFSETS.read_head, (readHead + 1) >>> 0, true);
	return opCode;
}

// contract: RING-4
export function drainEventRing(
	view: DataView,
	ringOff: number,
	handler: (opCode: number, payload: Uint8Array) => void
): number {
	let drained = 0;
	const scratch = new Uint8Array(EVENT_RING_SLOT_BYTES - 1);
	for (;;) {
		const op = popEvent(view, ringOff, scratch);
		if (op === EVENT_OP_EMPTY) return drained;
		handler(op, scratch.slice());
		drained++;
	}
}
