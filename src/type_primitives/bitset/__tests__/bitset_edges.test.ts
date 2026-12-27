import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { DEV } from "../../../dev_flag";
import { BitSet } from "../bitset";

/** A call that doesn't end fails here, and not the whole run. */
function within<T>(ms: number, fn: () => T): T {
	return vm.runInNewContext("fn()", { fn }, { timeout: ms });
}

const from = (...bits: number[]) => {
	const set = new BitSet();
	for (const bit of bits) set.set(bit);
	return set;
};

const bitsOf = (set: BitSet) => {
	const bits: number[] = [];
	set.forEach((bit) => bits.push(bit));
	return bits;
};

describe("SAFE-89 a bit set that starts with no word", () => {
	for (const [name, make] of [
		["new BitSet([])", () => new BitSet([])],
		["control: new BitSet([0])", () => new BitSet([0])]
	] as const) {
		// contract: PRIMITIVE-2, PRIMITIVE-8
		it(`${name} works with every method`, () => {
			for (const bit of [0, 31, 32, 200]) {
				const set = make();
				expect(set.has(bit)).toBe(false);
				expect(set.isEmpty()).toBe(true);
				set.clear(bit);
				within(400, () => set.set(bit));
				expect(bitsOf(set)).toEqual([bit]);
				set.clear(bit);
				expect(set.isEmpty()).toBe(true);
			}
			expect(bitsOf(make())).toEqual([]);
			expect(make().equals(new BitSet())).toBe(true);
			expect(new BitSet().equals(make())).toBe(true);
			expect(make().contains(new BitSet())).toBe(true);
			expect(make().contains(from(3))).toBe(false);
			expect(from(3).contains(make())).toBe(true);
			expect(make().overlaps(from(3))).toBe(false);
			expect(make().compare(new BitSet())).toBe(0);
			expect(make().compare(from(3))).toBe(-1);
			expect(make().hash()).toBe(new BitSet().hash());
			expect(bitsOf(make().copyWithSet(40))).toEqual([40]);
			expect(bitsOf(make().copyWithClear(40))).toEqual([]);
			expect(bitsOf(from(3, 200).copyInto(make()))).toEqual([3, 200]);
			expect(bitsOf(make().copyInto(from(3)))).toEqual([]);
			const copy = make().copy();
			within(400, () => copy.set(5));
			expect(bitsOf(copy)).toEqual([5]);
		});
	}
});

describe("SAFE-89 equal bits are equal", () => {
	const words = [0xffffffff, 0x80000000, 0x80000001, 0xdeadbeef, 0xc0000000];

	const expectSame = (a: BitSet, b: BitSet) => {
		expect(a.equals(b)).toBe(true);
		expect(a.contains(b)).toBe(true);
		expect(a.compare(b)).toBe(0);
		expect(a.overlaps(b)).toBe(true);
		expect(a.hash()).toBe(b.hash());
		expect(bitsOf(a)).toEqual(bitsOf(b));
	};

	for (const word of words) {
		// contract: PRIMITIVE-1
		it(`0x${word.toString(16)} given as unsigned, as signed and bit by bit`, () => {
			for (const place of [0, 1, 5]) {
				const at = (value: number) => {
					const list = new Array(place + 1).fill(0);
					list[place] = value;
					return new BitSet(list);
				};
				const byBit = from(...bitsOf(at(word | 0)));
				const all = [at(word), at(word | 0), byBit];
				for (const a of all) for (const b of all) expectSame(a, b);

				for (const a of all) {
					const less = byBit.copyWithClear(place * 32 + 31);
					expect(a.contains(less)).toBe(true);
					expect(less.contains(a)).toBe(false);
					expect(less.equals(a)).toBe(false);
					expect(a.equals(less)).toBe(false);
					expect(less.compare(a)).toBe(-1);
				}
			}
		});
	}

	// contract: PRIMITIVE-1
	it("a word written into `words` counts the same", () => {
		const set = new BitSet();
		set.words[1] = 0xf0000000;
		expectSame(set, from(60, 61, 62, 63));
	});

	it("control: words with no top bit", () => {
		expectSame(new BitSet([0x7fffffff]), from(...Array.from({ length: 31 }, (_, i) => i)));
		expect(new BitSet([5]).equals(new BitSet([4]))).toBe(false);
		expect(new BitSet([4]).contains(new BitSet([5]))).toBe(false);
	});
});

describe("SAFE-89 a bad bit", () => {
	const calls = {
		has: (bit: number) => new BitSet().has(bit),
		set: (bit: number) => new BitSet().set(bit),
		clear: (bit: number) => new BitSet().clear(bit),
		copyWithSet: (bit: number) => new BitSet().copyWithSet(bit),
		copyWithClear: (bit: number) => new BitSet().copyWithClear(bit)
	};
	const bad = [-1, 1.5, NaN, Infinity, 2 ** 32, undefined as unknown as number];

	for (const [name, call] of Object.entries(calls)) {
		it.runIf(DEV)(`${name} refuses it in dev and names it`, () => {
			for (const bit of bad)
				expect(() => within(400, () => call(bit))).toThrow(
					new RegExp(`BitSet\\.${name}: bit must be .*got ${String(bit)}`)
				);
		});

		it.runIf(!DEV)(`${name} doesn't check in production`, () => {
			expect(() => call(NaN)).not.toThrow();
		});

		it(`control: ${name} takes 0 and a bit past the words`, () => {
			expect(() => call(0)).not.toThrow();
			expect(() => call(1000)).not.toThrow();
		});
	}

	it.runIf(DEV)("the message says what forces the largest bit", () => {
		expect(() => new BitSet().has(2 ** 32)).toThrow(/from 0 to 4294967295.*32-bit/);
		expect(new BitSet().has(2 ** 32 - 1)).toBe(false);
	});
});
