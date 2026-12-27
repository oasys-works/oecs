/**
 * Command ring. It carries structural commands from a compiled module to the
 * host, in the shared store.
 *
 * `column_store.ts` places it and `header.ts` points at it. The host drains it
 * through `command_dispatch.ts` or `../ecs/host_commands.ts`. The event ring
 * and the action ring have the same layout.
 *
 *   write_head u32 | read_head u32 | capacity u32 | overflow u32
 *   slots: code u8, payload 15 bytes
 */

import { DEV } from "../../dev_flag";

// contract: STORE-2
export const COMMAND_RING_HEADER_BYTES = 16;

export const COMMAND_RING_SLOT_BYTES = 16;

export const COMMAND_RING_DEFAULT_CAPACITY_SLOTS = 256;

// contract: STORE-2
export const COMMAND_RING_HEADER_OFFSETS = {
	write_head: 0,
	read_head: 4,
	capacity_slots: 8,
	overflow_flag: 12
} as const;

// contract: RING-1
export const COMMAND_OP_EMPTY = 0;

export function commandRingBytes(capacitySlots: number): number {
	return COMMAND_RING_HEADER_BYTES + capacitySlots * COMMAND_RING_SLOT_BYTES;
}

// contract: RING-3
function isPow2(n: number): boolean {
	return n > 0 && (n & (n - 1)) === 0;
}

export class CommandRingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CommandRingError";
	}
}

export function initCommandRing(view: DataView, ringOff: number, capacitySlots: number): void {
	if (!isPow2(capacitySlots)) {
		throw new CommandRingError(
			`command ring capacity_slots must be a positive power of two (got ${capacitySlots})`
		);
	}
	view.setUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.write_head, 0, true);
	view.setUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.read_head, 0, true);
	view.setUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.capacity_slots, capacitySlots, true);
	view.setUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.overflow_flag, 0, true);
}

export function commandRingWriteHead(view: DataView, ringOff: number): number {
	return view.getUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.write_head, true);
}
export function commandRingReadHead(view: DataView, ringOff: number): number {
	return view.getUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.read_head, true);
}
export function commandRingCapacitySlots(view: DataView, ringOff: number): number {
	return view.getUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.capacity_slots, true);
}
export function commandRingOverflow(view: DataView, ringOff: number): boolean {
	return view.getUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.overflow_flag, true) !== 0;
}

// contract: RING-3
export function pendingCommandCount(view: DataView, ringOff: number): number {
	return (commandRingWriteHead(view, ringOff) - commandRingReadHead(view, ringOff)) >>> 0;
}

// contract: RING-1, RING-2, RING-5
export function pushCommand(
	view: DataView,
	ringOff: number,
	opCode: number,
	payload: Uint8Array
): boolean {
	if (opCode === COMMAND_OP_EMPTY) {
		throw new CommandRingError(
			`command opCode must be > 0 (0 is reserved as the empty-slot marker)`
		);
	}
	if (opCode < 0 || opCode > 0xff || !Number.isInteger(opCode)) {
		throw new CommandRingError(`command opCode must be a u8 in [1, 255] (got ${opCode})`);
	}
	if (payload.byteLength !== COMMAND_RING_SLOT_BYTES - 1) {
		throw new CommandRingError(
			`command payload must be ${COMMAND_RING_SLOT_BYTES - 1} bytes (got ${payload.byteLength})`
		);
	}
	const writeHead = commandRingWriteHead(view, ringOff);
	const readHead = commandRingReadHead(view, ringOff);
	const capacity = commandRingCapacitySlots(view, ringOff);
	if ((writeHead - readHead) >>> 0 >= capacity) {
		view.setUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.overflow_flag, 1, true);
		return false;
	}
	const slotIdx = writeHead & (capacity - 1);
	const slotOff = ringOff + COMMAND_RING_HEADER_BYTES + slotIdx * COMMAND_RING_SLOT_BYTES;
	view.setUint8(slotOff, opCode);
	// contract: STORE-1
	const dest = new Uint8Array(
		view.buffer,
		view.byteOffset + slotOff + 1,
		COMMAND_RING_SLOT_BYTES - 1
	);
	dest.set(payload);
	view.setUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.write_head, (writeHead + 1) >>> 0, true);
	return true;
}

export function popCommand(view: DataView, ringOff: number, outPayload: Uint8Array): number {
	if (outPayload.byteLength !== COMMAND_RING_SLOT_BYTES - 1) {
		throw new CommandRingError(
			`outPayload must be ${COMMAND_RING_SLOT_BYTES - 1} bytes (got ${outPayload.byteLength})`
		);
	}
	const writeHead = commandRingWriteHead(view, ringOff);
	const readHead = commandRingReadHead(view, ringOff);
	if (writeHead === readHead) return COMMAND_OP_EMPTY;
	const capacity = commandRingCapacitySlots(view, ringOff);
	const slotIdx = readHead & (capacity - 1);
	const slotOff = ringOff + COMMAND_RING_HEADER_BYTES + slotIdx * COMMAND_RING_SLOT_BYTES;
	const opCode = view.getUint8(slotOff);
	const src = new Uint8Array(
		view.buffer,
		view.byteOffset + slotOff + 1,
		COMMAND_RING_SLOT_BYTES - 1
	);
	outPayload.set(src);
	view.setUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.read_head, (readHead + 1) >>> 0, true);
	return opCode;
}

// contract: RING-2
function reportLostCommands(view: DataView, ringOff: number): void {
	if (!commandRingOverflow(view, ringOff)) return;
	view.setUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.overflow_flag, 0, true);
	throw new CommandRingError(
		`the command ring was full, so commands were lost. It holds ${commandRingCapacitySlots(view, ringOff)} ` +
			`commands between two drains. A push that gives false was lost, so push it again after the next drain`
	);
}

// contract: RING-4
export function drainCommandRing(
	view: DataView,
	ringOff: number,
	handler: (opCode: number, payload: Uint8Array) => void
): number {
	let drained = 0;
	const scratch = new Uint8Array(COMMAND_RING_SLOT_BYTES - 1);
	for (;;) {
		const op = popCommand(view, ringOff, scratch);
		if (op === COMMAND_OP_EMPTY) {
			if (DEV) reportLostCommands(view, ringOff);
			return drained;
		}
		handler(op, scratch.slice());
		drained++;
	}
}
