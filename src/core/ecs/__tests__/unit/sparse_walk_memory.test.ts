/** What a sparse walk that starts from the archetypes or goes by slot allocates, and what it
 * keeps. */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { bytesAllocatedIn, heapAfterGc } from "../memory_helpers";

const FORMS = ["forEachEntity", "forEachIds"] as const;

function setup(rows: number) {
	const ecs = new ECS();
	const P = ecs.registerTag();
	const Elsewhere = ecs.registerTag();
	const S = ecs.registerTag({ storage: "sparse" });
	const T = ecs.registerTag({ storage: "sparse" });
	const plain = ecs.template(Elsewhere, S);
	const placed = ecs.template(P, S, T);
	ecs.spawnMany(plain, rows * 3);
	const ids = ecs.spawnMany(placed, rows);
	return { ecs, ids, q: ecs.query(P).and(S), bySlot: ecs.query().and(S, T) };
}

const WALKS = 1_000;
const BUDGET = 8;

/** The least of a few measurements, because the compiler runs beside them and allocates once.
 * What a walk allocates itself is in each of them. */
const bytesPerWalk = async (names: readonly string[], walk: () => void): Promise<number> => {
	let least = Infinity;
	for (let round = 0; round < 20 && least >= BUDGET; round++) {
		for (let i = 0; i < WALKS; i++) walk();
		await new Promise((resolve) => setTimeout(resolve, 5));
		const bytes = await bytesAllocatedIn(names, () => {
			for (let i = 0; i < WALKS; i++) walk();
		});
		least = Math.min(least, bytes / WALKS);
	}
	return least;
};

describe("a sparse walk by slot", () => {
	const names = [
		"_cheapestSide",
		"_joinSpan",
		"_fillJoinedSlots",
		"_forEachJoinedSlot",
		"_fillJoinedBatch",
		"_joinWord",
		"_firstJoined",
		"_openRun",
		"slotBits"
	];

	// contract: PRIMITIVE-9
	it.each(FORMS)("allocates nothing in warm frames by slot: %s", async (form) => {
		const { bySlot } = setup(100);
		let visits = 0;
		const visit = (): void => void visits++;
		expect(await bytesPerWalk(names, () => bySlot[form](visit))).toBeLessThan(BUDGET);
		expect(visits).toBeGreaterThan(WALKS);
	});

	// contract: QUERY-20
	it("allocates nothing in a warm firstEntity or singleEntity", async () => {
		const { ecs, ids, q, bySlot } = setup(100);
		const Player = ecs.registerTag({ storage: "sparse" });
		ecs.addComponent(ids[50], Player);
		const player = ecs.query().and(Player);
		// Callbacks of many kinds, as in a game, so that the compiler builds none of them in.
		let sum = 0;
		const kinds = [
			(e: number) => void (sum += e),
			(e: number) => void (sum -= e),
			(e: number) => void (sum ^= e),
			(e: number) => void (sum |= e),
			(e: number) => void (sum &= e),
			(e: number) => void (sum = e)
		];
		for (let i = 0; i < 5 * WALKS; i++) player.forEachEntity(kinds[i % kinds.length]);
		const all = [...names, "firstSparseMatch", "_firstMembers", "_firstRows", "_firstMatch"];
		all.push("_walkAll", "firstEntity", "singleEntity");
		// The bytes of a call that the compiler builds in count for the caller.
		const ask = [
			() => void bySlot.firstEntity(),
			() => void q.firstEntity(),
			() => void player.singleEntity()
		];
		for (const walk of ask) expect(await bytesPerWalk([...all, "ask"], walk)).toBeLessThan(BUDGET);
	});
});

describe("a sparse walk from the archetypes", () => {
	// contract: PRIMITIVE-9
	it.each(FORMS)("allocates nothing in warm frames: %s", async (form) => {
		const { q } = setup(100);
		let visits = 0;
		const visit = (): void => void visits++;
		const names = ["_settleRows", "_leaveSettledRows", "_forEachSettledRow", "_fillSettledBatch"];
		expect(await bytesPerWalk(names, () => q[form](visit))).toBeLessThan(BUDGET);
		expect(visits).toBeGreaterThan(WALKS);
	});

	// contract: PRIMITIVE-9
	it.each(FORMS)("keeps no more buffers after callbacks that throw: %s", async (form) => {
		const { q } = setup(10_000);
		const buffers = async (): Promise<number> => {
			await heapAfterGc();
			return process.memoryUsage().arrayBuffers;
		};
		const before = await buffers();
		for (let i = 0; i < 100; i++)
			expect(() =>
				q[form](() => {
					throw new Error("mine");
				})
			).toThrow("mine");
		expect((await buffers()) - before).toBeLessThan(500_000);
	});

	// contract: PRIMITIVE-9
	it.each(FORMS)("gives back the buffer of one very large walk: %s", async (form) => {
		const { q } = setup(200_000);
		const buffers = async (): Promise<number> => {
			await heapAfterGc();
			return process.memoryUsage().arrayBuffers;
		};
		const before = await buffers();
		let visits = 0;
		q[form](() => void visits++);
		expect(visits).toBeGreaterThan(100);
		// V8 frees array buffers some time after the collection.
		let kept = (await buffers()) - before;
		for (let i = 0; i < 40 && kept >= 500_000; i++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			kept = (await buffers()) - before;
		}
		expect(kept).toBeLessThan(500_000);
	});
});
