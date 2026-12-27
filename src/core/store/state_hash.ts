/**
 * Hashes. A byte hash and a faster word hash, both of 32 bits.
 *
 * `../ecs/store.ts` hashes the state of a world with the word hash. The byte hash
 * covers a whole store, and `../ecs/sparse_store.ts` names the fields of a sparse
 * component with it.
 */

import { columnStoreBytesView } from "./snapshot";
import type { ColumnStore } from "./column_store";

// contract: HASH-4
export const FNV1A_OFFSET_BASIS = 0x811c9dc5;
export const FNV1A_PRIME = 0x01000193;

// contract: HASH-4
export function fnv1aStep(hash: number, b: number): number {
	hash = (hash ^ (b & 0xff)) >>> 0;
	return Math.imul(hash, FNV1A_PRIME) >>> 0;
}

const PRIME_1 = 0x9e3779b1 | 0;
const PRIME_2 = 0x85ebca77 | 0;
const BLOCK_WORDS = 1024;
const BLOCK = new Uint32Array(BLOCK_WORDS);
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

// contract: HASH-2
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

// contract: HASH-1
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

export function fnv1a32(bytes: Uint8Array): number {
	let hash = FNV1A_OFFSET_BASIS;
	for (let i = 0; i < bytes.length; i++) hash = fnv1aStep(hash, bytes[i]!);
	return hash >>> 0;
}

// contract: HASH-3
export function columnStoreStateHash(store: ColumnStore): number {
	return fnv1a32(columnStoreBytesView(store));
}
