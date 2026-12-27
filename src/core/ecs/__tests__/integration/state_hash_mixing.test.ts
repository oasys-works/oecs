/** SAFE-145: two changes of the top bit don't cancel each other in the hash. */

import { describe, expect, it } from "vitest";
import { ECS } from "../../../../index";
import type { PluginHost } from "../../../../index";
import { snapshots } from "../../../../plugins/snapshots";
import { relations } from "../../../../plugins/relations";

const TOP = 0x80000000;

const make = () =>
	ECS.create({ deterministic: true, memory: { entities: 1 }, plugins: [relations(), snapshots()] });

function hashOf(type: "i32" | "u32" | "u16" | "u8", sparse: boolean, rows: number[][]): number {
	const ecs = make();
	const schema = { a: type, b: type };
	const V = sparse
		? ecs.registerComponent(schema, { storage: "sparse" })
		: ecs.registerComponent(schema);
	for (const [a, b] of rows) ecs.addComponent(ecs.spawn(), V, { a, b });
	return ecs.snapshots.stateHash();
}

const rowsOf = (n: number, at: (row: number) => number[]) =>
	Array.from({ length: n }, (_, i) => at(i));

function hashOfTags(held: number[]): number {
	const ecs = make();
	const tags = Array.from({ length: 70 }, () => ecs.registerTag());
	const id = ecs.spawn();
	for (const i of held) ecs.addComponent(id, tags[i]);
	return ecs.snapshots.stateHash();
}

describe("SAFE-145, a hash step spreads the top bit", () => {
	it("sees a sparse speed that turns round", () => {
		expect(hashOf("i32", true, [[1, 2]])).not.toBe(hashOf("i32", true, [[-1, -2]]));
	});

	// contract: HASH-2
	it("sees two sparse entities that each change one sign", () => {
		const before = hashOf("i32", true, [
			[1, 2],
			[3, 4]
		]);
		const after = hashOf("i32", true, [
			[-1, 2],
			[-3, 4]
		]);
		expect(after).not.toBe(before);
	});

	it("sees the top flag of two dense fields", () => {
		expect(hashOf("u32", false, [[1, 1]])).not.toBe(hashOf("u32", false, [[TOP + 1, TOP + 1]]));
	});

	it.each([
		["u8", 128, 4],
		["u16", 32768, 2],
		["u32", TOP, 1]
	] as const)("sees the top bit of any two rows of a %s column", (type, top, perWord) => {
		const n = 12 * perWord;
		const plain = hashOf(
			type,
			false,
			rowsOf(n, () => [0, 0])
		);
		const last = (word: number) => (word + 1) * perWord - 1;
		for (let one = 0; one < 12; one++) {
			for (let two = one + 1; two < 12; two++) {
				const flipped = rowsOf(n, (row) => [row === last(one) || row === last(two) ? top : 0, 0]);
				expect(hashOf(type, false, flipped), `words ${one} and ${two}`).not.toBe(plain);
			}
		}
	});

	it("sees two tags that are each the last bit of a mask word", () => {
		for (let first = 28; first < 32; first++) {
			const both = hashOfTags([5, 40, first, first + 32]);
			expect(both, `tags ${first} and ${first + 32}`).not.toBe(hashOfTags([5, 40]));
		}
	});

	it("sees two words of a plugin store", () => {
		const hashWith = (words: number[]) => {
			const store = {
				name: "store",
				install: (host: PluginHost) => {
					host.registerStorage({
						name: "words",
						hash: (fold) => words.forEach((word) => fold(word))
					});
					return {};
				}
			};
			const ecs = ECS.create({ deterministic: true, plugins: [snapshots(), store] });
			return ecs.snapshots.stateHash();
		};
		expect(hashWith([TOP + 1, TOP + 2])).not.toBe(hashWith([1, 2]));
	});

	it("control: the same rows give the same hash", () => {
		const rows = rowsOf(50, (row) => [row, -row]);
		expect(hashOf("i32", false, rows)).toBe(hashOf("i32", false, rows));
		expect(hashOf("u8", false, rows)).toBe(hashOf("u8", false, rows));
		expect(hashOfTags([31, 63])).toBe(hashOfTags([63, 31]));
	});
});
