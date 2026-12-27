/***
 * Saved state. The type of a saver, the copies of arrays that a rollback uses, and
 * what tells a kept copy from a stale one.
 *
 * `ECS.onTransact` takes a `SaveState`. The transaction lives in the snapshots plugin.
 * `archetype.ts`, `sparse_store.ts` and `state_digest.ts` stamp and compare the ticks.
 ***/

import type { AnyTypedArray } from "../../type_primitives";
import type { ChangeClock } from "./ref";
import { ECS_ERROR, ECSError } from "./utils/error";

// contract: HASH-10
export const NO_TICK = -1;

export const NO_CLOCK: ChangeClock = Object.freeze({ changeTick: 0 });

export type SaveState = () => () => void;

export function keepPrefix<T extends AnyTypedArray>(into: T | undefined, src: T, n: number): T {
	if (into === undefined || into.length < n) return src.slice(0, n + (n >> 1)) as T;
	into.set(src.subarray(0, n) as never);
	return into;
}

// contract: HASH-12
export function samePrefix(kept: AnyTypedArray, live: AnyTypedArray, n: number): boolean {
	const bytes = n * live.BYTES_PER_ELEMENT;
	let at = 0;
	if (((kept.byteOffset | live.byteOffset) & 3) === 0) {
		const words = bytes >> 2;
		const a = new Int32Array(kept.buffer, kept.byteOffset, words);
		const b = new Int32Array(live.buffer, live.byteOffset, words);
		for (let i = 0; i < words; i++) if (a[i] !== b[i]) return false;
		at = words * 4;
	}
	const a = new Uint8Array(kept.buffer, kept.byteOffset, bytes);
	const b = new Uint8Array(live.buffer, live.byteOffset, bytes);
	for (; at < bytes; at++) if (a[at] !== b[at]) return false;
	return true;
}

export function unreportedWriteError(what: string): ECSError {
	return new ECSError(
		ECS_ERROR.UNREPORTED_WRITE,
		`${what} changed, and no change tick tells it. A kept hash or copy would be wrong in a production build. ` +
			`Take write access again for each run (cols.mut, ctx.ref, cursor.at), name the component in the writes of the backend, ` +
			`or call ctx.markChanged after a write straight into memory`
	);
}

export function putPrefix<T extends AnyTypedArray>(dst: T, from: T, n: number): void {
	dst.set(from.subarray(0, n) as never);
}
