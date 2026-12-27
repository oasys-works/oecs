/** Declarations for the kernel bodies the parallel tests run. The bodies live
 * in a plain module, because a worker imports them by URL. */
import type { ReadonlyColumn } from "../../../core/ecs/component";

export declare const KERNEL_MARK: number;
export declare const SEQUENTIAL_MARK: number;
export declare function integrateI32(
	px: Int32Array,
	py: Int32Array,
	vx: ReadonlyColumn,
	vy: ReadonlyColumn,
	begin: number,
	end: number,
	dt: number
): void;
export declare function integrateF32(
	px: Float32Array,
	py: Float32Array,
	vx: ReadonlyColumn,
	vy: ReadonlyColumn,
	begin: number,
	end: number,
	dt: number
): void;
export declare function markKernel(
	px: Int32Array,
	py: Int32Array,
	vx: ReadonlyColumn,
	vy: ReadonlyColumn,
	begin: number,
	end: number
): void;
export declare function throwing(): void;
export declare function spinning(): void;
export declare const SLOTS: number;
export declare const TABLE: Int32Array;
/** The signature every JavaScript twin of a compiled module body carries.
 * Every step is an i32 operation, so the two lanes agree bit for bit. */
export type KernelBody = (
	px: Int32Array,
	py: Int32Array,
	vx: ReadonlyColumn,
	vy: ReadonlyColumn,
	begin: number,
	end: number,
	dt: number
) => void;
export declare const integrateWrapI32: KernelBody;
export declare const mixI32: KernelBody;
export declare const stackI32: KernelBody;
export declare const tableI32: KernelBody;
