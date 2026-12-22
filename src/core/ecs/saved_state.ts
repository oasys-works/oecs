/***
 * The transaction seam. An owner saves its state before a frame, and puts it
 * back when the frame throws.
 *
 * `ECS.onTransact` takes a `SaveState`. The transaction itself lives in the
 * snapshots plugin.
 ***/

import type { AnyTypedArray } from "../../type_primitives";

/** Save now, and return the call that puts the saved state back. */
export type SaveState = () => () => void;

/** Copy the first `n` elements of `src`, into `into` when it has the room. */
export function keepPrefix<T extends AnyTypedArray>(into: T | undefined, src: T, n: number): T {
	if (into === undefined || into.length < n) return src.slice(0, n + (n >> 1)) as T;
	into.set(src.subarray(0, n) as never);
	return into;
}

export function putPrefix<T extends AnyTypedArray>(dst: T, from: T, n: number): void {
	dst.set(from.subarray(0, n) as never);
}
