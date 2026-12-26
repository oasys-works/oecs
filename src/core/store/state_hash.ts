/**
 * SAB state hash.
 *
 * One pass of FNV-1a (32-bit) over the SAB snapshot. Replaces the per-column
 * hash traversal: with every column already living inside a single
 * `SharedArrayBuffer`, "the simulation state" is exactly the bytes
 * of the SAB, and the hash collapses to a single scan over that contiguous
 * region.
 *
 * Why FNV-1a-32:
 *   - Avalanches well enough for the cross-replay equality check this hash
 *     exists to power. We are not using it as a security or sharding hash.
 *   - One round per byte. No table or seed state, fits a single tight loop
 *     readable next to the SAB it scans.
 *   - 32-bit fits a JS `number` exactly (kept unsigned via `>>> 0`), so it
 *     prints cleanly in test failures and serialises without BigInt fuss.
 *
 * The constants come from Fowler, Noll and Vo:
 *   offset basis = 0x811c9dc5 (2166136261)
 *   prime        = 0x01000193 (16777619)
 *
 * `Math.imul` performs the 32-bit C-style multiplication. The trailing
 * `>>> 0` on the result keeps the unsigned interpretation that callers
 * (test goldens, log lines, equality compares) expect.
 *
 * Determinism: this function reads only the snapshot bytes, which start at the
 * store base and carry no absolute offset, so the digest is the same at any
 * base. The header field `view_stamp` is part of the snapshot, so two stores at
 * the same logical state but different realloc generations hash differently.
 * That matches the cross-replay model where both replays share the same
 * grow trajectory. If you need a logical-only hash, slice the snapshot to
 * skip the header before passing it in.
 */

import { columnStoreBytesView } from "./snapshot";
import type { ColumnStore } from "./column_store";

/** FNV-1a 32-bit offset basis (Fowler, Noll and Vo). */
export const FNV1A_OFFSET_BASIS = 0x811c9dc5;
/** FNV-1a 32-bit prime. */
export const FNV1A_PRIME = 0x01000193;

/** One FNV-1a round folding a single **byte** (the low 8 bits of `b`) into the
 * running `hash`: `hash = imul((hash ^ (b & 0xff)) >>> 0, PRIME) >>> 0`. The
 * single canonical definition of the byte step, reused by `fnv1a32`
 * here, by the sparse-store `schemaFingerprint`, and by the determinism
 * byte and u32 folds, so the constants and the round live in exactly one place.
 *
 * Trivially inlinable, monomorphic and allocation-free. The intermediate `>>> 0`s
 * never change a later round (xor and imul see the same 32-bit pattern signed or
 * unsigned), they only keep the value unsigned for readers. */
export function fnv1aStep(hash: number, b: number): number {
	hash = (hash ^ (b & 0xff)) >>> 0;
	return Math.imul(hash, FNV1A_PRIME) >>> 0;
}

const PRIME_1 = 0x9e3779b1 | 0;
const PRIME_2 = 0x85ebca77 | 0;
const BLOCK_WORDS = 1024;
const BLOCK = new Uint32Array(BLOCK_WORDS);
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Like the round of xxHash32. The rotation keeps two changes of a top bit from cancelling.
 * It has an xor and not a sum, because a sum leaves the int32 range and is slow. */
export function mixWord(hash: number, word: number): number {
	const h = hash ^ Math.imul(word, PRIME_2);
	return Math.imul((h << 13) | (h >>> 19), PRIME_1);
}

export function mixWords(hash: number, words: Uint32Array, count: number): number {
	return mixRange(hash, words, 0, count);
}

function mixRange(hash: number, words: Uint32Array, start: number, end: number): number {
	let a = hash | 0;
	let i = start;
	if (end - start >= 8) {
		let b = PRIME_1;
		let c = PRIME_2;
		let d = 0;
		for (const last = end - 3; i < last; i += 4) {
			a = mixWord(a, words[i] | 0);
			b = mixWord(b, words[i + 1] | 0);
			c = mixWord(c, words[i + 2] | 0);
			d = mixWord(d, words[i + 3] | 0);
		}
		a = mixWord(mixWord(mixWord(a, b), c), d);
	}
	for (; i < end; i++) a = mixWord(a, words[i] | 0);
	return a;
}

/** The bytes decide the result, and their alignment and the byte order of the host don't. */
export function mixColumn(hash: number, column: ArrayBufferView, bytes: number): number {
	const count = (bytes + 3) >>> 2;
	let h = hash;
	if (LITTLE_ENDIAN && (column.byteOffset & 3) === 0 && (bytes & 3) === 0) {
		const words = new Uint32Array(column.buffer, column.byteOffset, count);
		for (let start = 0; start < count; start += BLOCK_WORDS) {
			h = mixRange(h, words, start, Math.min(start + BLOCK_WORDS, count));
		}
		return h;
	}
	const view = new Uint8Array(column.buffer, column.byteOffset, bytes);
	for (let start = 0; start < count; start += BLOCK_WORDS) {
		const n = Math.min(BLOCK_WORDS, count - start);
		for (let w = 0; w < n; w++) {
			const k = (start + w) << 2;
			let word = view[k];
			if (k + 1 < bytes) word |= view[k + 1] << 8;
			if (k + 2 < bytes) word |= view[k + 2] << 16;
			if (k + 3 < bytes) word |= view[k + 3] << 24;
			BLOCK[w] = word;
		}
		h = mixRange(h, BLOCK, 0, n);
	}
	return h;
}

/** FNV-1a 32-bit hash of a byte buffer. Returned as an unsigned 32-bit
 * `number` (i.e. always in `[0, 2^32)`).
 *
 * Standalone export so callers that already have a `Uint8Array` (a sliced
 * snapshot, bytes off disk, a hot subrange) can hash without round-tripping
 * through `ColumnStore`. */
export function fnv1a32(bytes: Uint8Array): number {
	let hash = FNV1A_OFFSET_BASIS;
	for (let i = 0; i < bytes.length; i++) hash = fnv1aStep(hash, bytes[i]!);
	return hash >>> 0;
}

/** FNV-1a 32-bit hash of the entire SAB region, header + descriptors +
 * column bytes. The canonical state identifier for cross-replay determinism
 * checks.
 *
 * The snapshot view is zero-copy (`columnStoreBytesView` is a view, not a
 * copy), so this is one scan over the live SAB with no allocation. */
export function columnStoreStateHash(store: ColumnStore): number {
	return fnv1a32(columnStoreBytesView(store));
}
