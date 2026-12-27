import { describe, expect, it } from "vitest";
import { BitSet } from "../../../../type_primitives";
import type { Query } from "../../query";
import { QueryCache } from "../../query_cache";

const mask = (...ids: number[]): BitSet => {
	const out = new BitSet();
	for (const id of ids) out.set(id);
	return out;
};

describe("QueryCache", () => {
	// contract: QUERY-3
	it("tells queries with the same key apart by all three masks", () => {
		const cache = new QueryCache();
		const masks: [BitSet, BitSet | null, BitSet | null][] = [
			[mask(1), null, null],
			[mask(2), null, null],
			[mask(1), mask(2), null],
			[mask(1), mask(3), null],
			[mask(1), null, mask(2)],
			[mask(1), null, mask(3)]
		];
		const missed: number[] = [];
		masks.forEach(([includeMask, excludeMask, anyOfMask], i) => {
			if (cache.findDedup(7, includeMask, excludeMask, anyOfMask) === undefined) missed.push(i);
			const query = { id: i } as unknown as Query<any>;
			cache.addDedup(7, { includeMask, excludeMask, anyOfMask, query });
		});
		expect(missed).toEqual([0, 1, 2, 3, 4, 5]);
		expect(masks.map((m) => cache.findDedup(7, ...m)?.query.id)).toEqual([0, 1, 2, 3, 4, 5]);
	});
});
