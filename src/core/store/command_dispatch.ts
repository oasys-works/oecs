/**
 * Command dispatch. It pairs each command code with a codec and a handler, and
 * drains a command ring through them.
 *
 * A host registers its own codes. `command_ring.ts` holds the ring.
 */

import { CommandRingError, COMMAND_OP_EMPTY, drainCommandRing } from "./command_ring";

export interface PayloadCodec<T> {
	encode(value: T): Uint8Array;
	decode(payload: Uint8Array): T;
}

interface OpcodeBinding {
	readonly decode: (payload: Uint8Array) => unknown;
	readonly handle: (value: unknown) => void;
}

export class CommandDispatcher {
	private readonly _bindings = new Map<number, OpcodeBinding>();

	on<T>(opCode: number, codec: PayloadCodec<T>, handler: (value: T) => void): this {
		// contract: RING-1
		if (opCode === COMMAND_OP_EMPTY) {
			throw new CommandRingError(
				`cannot register a handler for opCode 0 (reserved as the empty-slot marker)`
			);
		}
		if (opCode < 0 || opCode > 0xff || !Number.isInteger(opCode)) {
			throw new CommandRingError(`command opCode must be a u8 in [1, 255] (got ${opCode})`);
		}
		this._bindings.set(opCode, {
			decode: (payload) => codec.decode(payload),
			handle: (value) => handler(value as T)
		});
		return this;
	}

	drain(view: DataView, ringOff: number): number {
		return drainCommandRing(view, ringOff, (opCode, payload) => {
			const binding = this._bindings.get(opCode);
			// contract: STORE-26
			if (binding === undefined) return;
			binding.handle(binding.decode(payload));
		});
	}
}
