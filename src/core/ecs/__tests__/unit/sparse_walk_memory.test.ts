/** What a sparse walk that starts from the archetypes allocates, and what it keeps. */

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { bytesAllocatedIn, heapAfterGc } from "../memory_helpers";

const FORMS = ["forEachEntity", "forEachIds"] as const;

function setup(rows: number) {
	const ecs = new ECS();
	const P = ecs.registerTag();
	const Elsewhere = ecs.registerTag();
	const S = ecs.registerTag({ storage: "sparse" });
	const plain = ecs.template(Elsewhere, S);
	const placed = ecs.template(P, S);
	ecs.spawnMany(plain, rows * 3);
	const ids = ecs.spawnMany(placed, rows);
	return { ecs, ids, q: ecs.query(P).and(S) };
}

describe("a sparse walk from the archetypes", () => {
	// contract: PRIMITIVE-9
	it.each(FORMS)("allocates nothing in warm frames: %s", async (form) => {
		const { q } = setup(100);
		let visits = 0;
		const visit = (): void => void visits++;
		for (let i = 0; i < 500; i++) q[form](visit);
		const walks = 1_000;
		const bytes = await bytesAllocatedIn(
			["_settleRows", "_leaveSettledRows", "_forEachSettledRow", "_fillSettledBatch"],
			() => {
				for (let i = 0; i < walks; i++) q[form](visit);
			}
		);
		expect(visits).toBeGreaterThan(walks);
		expect(bytes / walks).toBeLessThan(8);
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
