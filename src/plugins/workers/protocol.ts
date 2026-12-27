/***
 * What the pool and its workers share: the words of the control buffer and the
 * messages.
 *
 * The control buffer is a small shared buffer beside the store. It holds 32-bit
 * words, which `CTL_*` names by index, and then the delta time as a 64-bit float.
 * `pool.ts` writes the job there, and `worker_loop.ts` reads it.
 ***/

// contract: PACKAGE-6
import { COMPONENT_MASK_WORDS } from "../../core/store/vendored_abi/abi.ts";

export const CTL_EPOCH = 0;
export const CTL_DONE = 1;
export const CTL_KERNEL = 2;
export const CTL_FAILED = 3;
export const CTL_INCLUDE = 4;
export const CTL_EXCLUDE = CTL_INCLUDE + COMPONENT_MASK_WORDS;
export const CTL_HAS_EXCLUDE = CTL_EXCLUDE + COMPONENT_MASK_WORDS;
export const CTL_ANY_OF = CTL_HAS_EXCLUDE + 1;
export const CTL_HAS_ANY_OF = CTL_ANY_OF + COMPONENT_MASK_WORDS;
export const CTL_MOVED = CTL_HAS_ANY_OF + 1;
export const CTL_NEXT_ROW = CTL_MOVED + 1;

const CTL_WORDS = CTL_NEXT_ROW + 1;

// contract: WORKER-34
export const CTL_DT = (CTL_WORDS + 1) >> 1;

export const CONTROL_BYTES = (CTL_DT + 1) * 8;

export const JOB_YIELD = -1;
export const JOB_STOP = -2;

export const KERNEL_STACK_ALIGN = 16;

export const KERNEL_STACK_MIN_BYTES = 65_536;

export interface WorkerStart {
	readonly store: SharedArrayBuffer | WebAssembly.Memory;
	readonly storeBase: number;
	readonly control: SharedArrayBuffer;
	readonly index: number;
	readonly count: number;
	readonly stackBytes: number;
}

export interface KernelMessage {
	readonly type: "kernel";
	readonly slot: number;
	readonly wasm?: WebAssembly.Module;
	readonly js?: string;
	readonly exportName: string;
	readonly specs: Int32Array;
}

export interface RunMessage {
	readonly type: "run";
}

export type HostMessage = KernelMessage | RunMessage;

export interface WorkerReply {
	readonly type: "ready" | "kernel" | "yielded";
	readonly slot?: number;
	readonly error?: string;
	readonly misfit?: number;
}
