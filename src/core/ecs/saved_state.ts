/***
 * Saved state. The type of a saver, and the copies of arrays that a rollback uses.
 *
 * `ECS.onTransact` takes a `SaveState`. The transaction lives in the snapshots plugin.
 ***/

import type { AnyTypedArray } from "../../type_primitives";

export type SaveState = () => () => void;

export function keepPrefix<T extends AnyTypedArray>(into: T | undefined, src: T, n: number): T {
	if (into === undefined || into.length < n) return src.slice(0, n + (n >> 1)) as T;
	into.set(src.subarray(0, n) as never);
	return into;
}

export function putPrefix<T extends AnyTypedArray>(dst: T, from: T, n: number): void {
	dst.set(from.subarray(0, n) as never);
}
