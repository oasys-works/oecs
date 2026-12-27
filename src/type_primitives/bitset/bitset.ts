/***
 * BitSet. A set of small whole numbers, one bit for each.
 *
 * The archetypes and the queries of the core use it as a component mask, with one
 * bit for each component id.
 *
 *   words: 32 bits each | word of a bit: bit >>> 5 | place in it: bit & 31
 ***/

import { DEV } from "../../dev_flag";
import { assertWholeNumber } from "../argument";

export const BITS_PER_WORD = 32;
export const BITS_PER_WORD_SHIFT = 5;
export const BITS_PER_WORD_MASK = 31;

export const FNV1A_OFFSET_BASIS = 0x811c9dc5;
export const FNV1A_PRIME = 0x01000193;

const INITIAL_WORD_COUNT = 4;

const MAX_BIT = 0xffffffff;

function assertBit(bit: number, call: string): void {
	assertWholeNumber(
		bit,
		call,
		"bit",
		MAX_BIT,
		"the shift that finds its word reads a 32-bit number"
	);
}

export class BitSet {
	public words: number[];

	constructor(words?: number[]) {
		this.words = words ?? new Array(INITIAL_WORD_COUNT).fill(0);
	}

	public has(bit: number): boolean {
		if (DEV) assertBit(bit, "BitSet.has");
		const wordIndex = bit >>> BITS_PER_WORD_SHIFT;
		if (wordIndex >= this.words.length) return false;
		return (this.words[wordIndex] & (1 << (bit & BITS_PER_WORD_MASK))) !== 0;
	}

	public set(bit: number): void {
		if (DEV) assertBit(bit, "BitSet.set");
		const wordIndex = bit >>> BITS_PER_WORD_SHIFT;
		if (wordIndex >= this.words.length) this._grow(wordIndex + 1);
		this.words[wordIndex] |= 1 << (bit & BITS_PER_WORD_MASK);
	}

	public clear(bit: number): void {
		if (DEV) assertBit(bit, "BitSet.clear");
		const wordIndex = bit >>> BITS_PER_WORD_SHIFT;
		if (wordIndex >= this.words.length) return;
		this.words[wordIndex] &= ~(1 << (bit & BITS_PER_WORD_MASK));
	}

	/** True if no bit is set. */
	public isEmpty(): boolean {
		const w = this.words;
		for (let i = 0; i < w.length; i++) {
			if (w[i] !== 0) return false;
		}
		return true;
	}

	/** True if any bit is set in both this and other (non-empty intersection). */
	public overlaps(other: BitSet): boolean {
		const a = this.words,
			b = other.words;
		const len = a.length < b.length ? a.length : b.length;
		for (let i = 0; i < len; i++) {
			if ((a[i] & b[i]) !== 0) return true;
		}
		return false;
	}

	/** True if this is a superset of other (all bits in other are set in this). */
	// contract: PRIMITIVE-1, PRIMITIVE-2
	public contains(other: BitSet): boolean {
		const otherWords = other.words;
		const thisWords = this.words;
		const thisLen = thisWords.length;

		for (let i = 0; i < otherWords.length; i++) {
			const o = otherWords[i];
			if (o === 0) continue;
			if (i >= thisLen) return false;
			if ((o & ~thisWords[i]) !== 0) return false;
		}
		return true;
	}

	// contract: PRIMITIVE-1, PRIMITIVE-2
	public equals(other: BitSet): boolean {
		const a = this.words;
		const b = other.words;
		const max = a.length > b.length ? a.length : b.length;

		for (let i = 0; i < max; i++) {
			const va = i < a.length ? a[i] : 0;
			const vb = i < b.length ? b[i] : 0;
			if (va !== vb && (va ^ vb) !== 0) return false;
		}
		return true;
	}

	public copy(): BitSet {
		return new BitSet(this.words.slice());
	}

	/** Mutate `target` so it has the same set bits as `this`. Reuses
	 * `target.words` storage when capacity allows (no allocation) and
	 * grows it only when `this` is wider. Designed for hot-path scratch
	 * BitSets where callers want `.copy()` semantics without the
	 * per-call allocation. Returns `target` for chaining. */
	public copyInto(target: BitSet): BitSet {
		const src = this.words;
		const dst = target.words;
		const srcLen = src.length;
		const dstLen = dst.length;
		if (dstLen >= srcLen) {
			for (let i = 0; i < srcLen; i++) dst[i] = src[i];
			for (let i = srcLen; i < dstLen; i++) dst[i] = 0;
		} else {
			// contract: PRIMITIVE-8
			let cap = dstLen > 0 ? dstLen : 1;
			while (cap < srcLen) cap *= 2;
			const next = new Array(cap).fill(0);
			for (let i = 0; i < srcLen; i++) next[i] = src[i];
			target.words = next;
		}
		return target;
	}

	public copyWithSet(bit: number): BitSet {
		if (DEV) assertBit(bit, "BitSet.copyWithSet");
		const wordIndex = bit >>> BITS_PER_WORD_SHIFT;
		const minLen = wordIndex + 1;
		const len = this.words.length > minLen ? this.words.length : minLen;
		const words = new Array(len).fill(0);
		for (let i = 0; i < this.words.length; i++) words[i] = this.words[i];
		words[wordIndex] |= 1 << (bit & BITS_PER_WORD_MASK);
		return new BitSet(words);
	}

	public copyWithClear(bit: number): BitSet {
		if (DEV) assertBit(bit, "BitSet.copyWithClear");
		const words = this.words.slice();
		const wordIndex = bit >>> BITS_PER_WORD_SHIFT;
		if (wordIndex < words.length) {
			words[wordIndex] &= ~(1 << (bit & BITS_PER_WORD_MASK));
		}
		return new BitSet(words);
	}

	/** FNV-1a hash. Skips trailing zero words so differently-sized arrays with the same bits hash equally. */
	// contract: PRIMITIVE-2
	public hash(): number {
		let h = FNV1A_OFFSET_BASIS;
		const words = this.words;
		let last = words.length - 1;
		while (last >= 0 && words[last] === 0) last--;

		for (let i = 0; i <= last; i++) {
			h ^= words[i];
			h = Math.imul(h, FNV1A_PRIME);
		}
		return h;
	}

	/** Total order over the bits alone, so arrays of different sizes with the same bits are equal. */
	// contract: PRIMITIVE-1, PRIMITIVE-2
	public compare(other: BitSet): number {
		const a = this.words;
		const b = other.words;
		for (let i = Math.max(a.length, b.length) - 1; i >= 0; i--) {
			const x = (a[i] ?? 0) >>> 0;
			const y = (b[i] ?? 0) >>> 0;
			if (x !== y) return x < y ? -1 : 1;
		}
		return 0;
	}

	/** Iterate all set bits via lowest-set-bit extraction. */
	public forEach(fn: (bit: number) => void): void {
		const words = this.words;
		for (let i = 0; i < words.length; i++) {
			let word = words[i];
			if (word === 0) continue;
			const base = i << BITS_PER_WORD_SHIFT;
			while (word !== 0) {
				const t = word & (-word >>> 0);
				const bitPos = BITS_PER_WORD_MASK - Math.clz32(t);
				fn(base + bitPos);
				word ^= t;
			}
		}
	}

	private _grow(minWords: number): void {
		// contract: PRIMITIVE-8
		let cap = this.words.length || 1;
		while (cap < minWords) cap *= 2;
		const next = new Array(cap).fill(0);
		for (let i = 0; i < this.words.length; i++) next[i] = this.words[i];
		this.words = next;
	}
}
