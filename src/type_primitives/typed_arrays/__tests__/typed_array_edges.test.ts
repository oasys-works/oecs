import { describe, expect, it } from "vitest";
import { DEV } from "../../../dev_flag";
import { GrowableInt32Array, TypedArrayFor, type TypedArrayTag } from "../typed_arrays";

const TAGS = Object.keys(TypedArrayFor) as TypedArrayTag[];

describe("SAFE-89 a growable array with any start capacity", () => {
	for (const tag of TAGS) {
		for (const capacity of [0, 1, 3]) {
			// contract: PRIMITIVE-8, PRIMITIVE-11
			it(`${tag}, ${capacity === 0 ? "" : "control: "}capacity ${capacity}`, () => {
				const make = () => new TypedArrayFor[tag](capacity);
				const source = make().view().constructor as new (values: number[]) => never;
				const adds: Record<string, (into: ReturnType<typeof make>) => void> = {
					push: (into) => [1, 2, 3].forEach((value) => into.push(value)),
					bulkAppend: (into) => into.bulkAppend(new source([9, 1, 2, 3]), 1, 3),
					"bulkAppend and push": (into) => {
						into.bulkAppend(new source([]), 0, 0);
						into.push(1);
						into.bulkAppend(new source([2, 3]), 0, 2);
					},
					"reserve and push": (into) => {
						into.reserve(0);
						into.push(1);
						into.reserve(7);
						into.push(2);
						into.push(3);
					}
				};
				for (const add of Object.values(adds)) {
					const array = make();
					expect([...array]).toEqual([]);
					expect(array.view()).toHaveLength(0);
					add(array);
					expect([...array.view()]).toEqual([1, 2, 3]);
					expect([...array]).toEqual([1, 2, 3]);
					expect([array.length, array.getAt(2), array.pop()]).toEqual([3, 3, 3]);
				}
				const zeroes = make();
				zeroes.bulkAppendZeroes(2);
				zeroes.bulkAppendValue(7, 2);
				expect([...zeroes.view()]).toEqual([0, 0, 7, 7]);
				const sized = make();
				sized.setLength(2);
				expect([...sized.view()]).toEqual([0, 0]);
			});
		}
	}
});

describe("SAFE-111 a growable array refuses a bad argument in dev", () => {
	const two = () => {
		const array = new GrowableInt32Array(4);
		array.push(1);
		array.push(2);
		return array;
	};

	for (const [name, call] of [
		["getAt", (i: number) => two().getAt(i)],
		["setAt", (i: number) => two().setAt(i, 5)],
		["swapRemove", (i: number) => two().swapRemove(i)]
	] as const) {
		it.runIf(DEV)(`${name} names an index with no item`, () => {
			for (const i of [2, 9, -1, 0.5, NaN])
				expect(() => call(i)).toThrow(
					new RegExp(`Growable\\w*Array\\.${name}: index must be .*got ${i}`)
				);
		});
		it(`control: ${name} takes each index that has an item`, () => {
			for (const i of [0, 1]) expect(() => call(i)).not.toThrow();
		});
	}

	it.runIf(DEV)("an item that was removed is gone", () => {
		const array = two();
		array.pop();
		expect(() => array.getAt(1)).toThrow(/index must be/);
		array.clear();
		expect(() => array.getAt(0)).toThrow(/index must be/);
	});

	it.runIf(DEV)("pop on an empty array", () => {
		const array = new GrowableInt32Array(4);
		expect(() => array.pop()).toThrow(/pop: the array is empty/);
		array.push(7);
		expect([...array]).toEqual([7]);
	});

	for (const [name, what, call] of [
		["constructor", "initialCapacity", (n: number) => new GrowableInt32Array(n)],
		["reserve", "capacity", (n: number) => two().reserve(n)],
		["setLength", "len", (n: number) => two().setLength(n)],
		["bulkAppendZeroes", "count", (n: number) => two().bulkAppendZeroes(n)],
		["bulkAppendValue", "count", (n: number) => two().bulkAppendValue(3, n)],
		["bulkAppend", "count", (n: number) => two().bulkAppend(new Int32Array(9), 0, n)],
		["bulkAppend", "srcOffset", (n: number) => two().bulkAppend(new Int32Array(9), n, 1)]
	] as const) {
		it.runIf(DEV)(`${name} names a bad ${what}`, () => {
			for (const n of [-1, 1.5, NaN])
				expect(() => call(n)).toThrow(new RegExp(`${name}: ${what} must be .*got ${n}`));
		});
		it(`control: ${name} takes 0 and 4 as ${what}`, () => {
			for (const n of [0, 4]) expect(() => call(n)).not.toThrow();
		});
	}

	it.runIf(DEV)("bulkAppend names a source that is too short, and adds nothing", () => {
		const array = two();
		const source = new Int32Array([1, 2]);
		expect(() => array.bulkAppend(source, 0, 4)).toThrow(/bulkAppend: .*4.*from 0.*2/);
		expect(() => array.bulkAppend(source, 1, 2)).toThrow(/bulkAppend: /);
		expect([...array]).toEqual([1, 2]);
		array.bulkAppend(source, 1, 1);
		array.bulkAppend(source, 2, 0);
		expect([...array]).toEqual([1, 2, 2]);
	});

	it.runIf(!DEV)("control: production doesn't check", () => {
		expect(two().getAt(9)).toBeUndefined();
		expect(() => new GrowableInt32Array(4).pop()).not.toThrow();
	});
});
