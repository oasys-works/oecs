import { describe, expect, it } from "vitest";
import { heapAfterGc } from "../../__tests__/memory_helpers";
import { MAX_KEPT_ENTRIES, bucketPush, emptyArray } from "../arrays";

describe("emptyArray", () => {
	// contract: PRIMITIVE-9
	it("gives back the room of a very large array", async () => {
		const array: number[] = [];
		const fill = (count: number): void => {
			for (let i = 0; i < count; i++) array.push(i);
		};
		for (let round = 0; round < 3000; round++) {
			fill(200);
			emptyArray(array);
		}
		const before = await heapAfterGc();
		fill(40 * MAX_KEPT_ENTRIES);
		emptyArray(array);
		expect(array).toEqual([]);
		expect((await heapAfterGc()) - before).toBeLessThan(1_000_000);
		expect(array.push(1)).toBe(1);
	});
});

describe("bucket_push", () => {
	//=========================================================
	// Creating new buckets
	//=========================================================

	it("creates a new bucket when key does not exist", () => {
		const map = new Map<number, number[]>();
		bucketPush(map, 1, 100);

		expect(map.get(1)).toEqual([100]);
	});

	it("creates separate buckets for different keys", () => {
		const map = new Map<number, number[]>();
		bucketPush(map, 1, 10);
		bucketPush(map, 2, 20);

		expect(map.get(1)).toEqual([10]);
		expect(map.get(2)).toEqual([20]);
	});

	//=========================================================
	// Pushing into existing buckets
	//=========================================================

	it("appends to an existing bucket", () => {
		const map = new Map<number, number[]>();
		bucketPush(map, 1, 10);
		bucketPush(map, 1, 20);
		bucketPush(map, 1, 30);

		expect(map.get(1)).toEqual([10, 20, 30]);
	});

	it("preserves insertion order within a bucket", () => {
		const map = new Map<number, string[]>();
		bucketPush(map, 0, "a");
		bucketPush(map, 0, "b");
		bucketPush(map, 0, "c");

		const bucket = map.get(0)!;
		expect(bucket[0]).toBe("a");
		expect(bucket[1]).toBe("b");
		expect(bucket[2]).toBe("c");
	});

	//=========================================================
	// Edge cases
	//=========================================================

	it("handles key 0", () => {
		const map = new Map<number, number[]>();
		bucketPush(map, 0, 42);

		expect(map.get(0)).toEqual([42]);
	});

	it("does not affect other buckets when pushing", () => {
		const map = new Map<number, number[]>();
		bucketPush(map, 1, 10);
		bucketPush(map, 2, 20);
		bucketPush(map, 1, 30);

		expect(map.get(1)).toEqual([10, 30]);
		expect(map.get(2)).toEqual([20]);
	});

	it("returns void", () => {
		const map = new Map<number, number[]>();
		const result = bucketPush(map, 1, 10);

		expect(result).toBeUndefined();
	});
});
