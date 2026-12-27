/** How the workers of a pool divide the rows of a pass. */

import { afterEach, describe, expect, it } from "vitest";
import { ECS, SCHEDULE, type EntityID } from "../../../index";
import { workers } from "../../workers";
import { WORKER_URL } from "./parallel_fixture";

const KERNELS = new URL("./parallel_chunk_kernels.mjs", import.meta.url).href;

const open: { dispose(): void }[] = [];
afterEach(() => {
	for (const ecs of open.splice(0)) ecs.dispose();
});

async function build(exportName: string, count: number, fill: (world: World) => void) {
	const ecs = ECS.create({
		memory: { backing: "shared", maxBytes: 16 << 20 },
		plugins: [workers()]
	});
	open.push(ecs);
	const Cell = ecs.registerComponent({ a: "i32", b: "i32" });
	const Tags = Array.from({ length: 5 }, () => ecs.registerTag());
	const world = { ecs, Cell, Tags };
	fill(world);
	let own = 0;
	const system = ecs.registerSystem({
		name: "cells",
		reads: [],
		writes: [Cell],
		parallel: {
			kernel: { js: KERNELS, export: exportName },
			columns: [
				[Cell, "a"],
				[Cell, "b"]
			],
			minRows: 1,
			query: ecs.query(Cell)
		},
		fn: () => void own++
	});
	ecs.addSystems(SCHEDULE.UPDATE, system);
	ecs.startup();
	await ecs.workers.attach({ count, workerUrl: WORKER_URL });
	return { ...world, ranAlone: () => own };
}
interface World {
	ecs: ECS;
	Cell: ReturnType<typeof cellOf>;
	Tags: ReturnType<ECS["registerTag"]>[];
}
const cellOf = (ecs: ECS) => ecs.registerComponent({ a: "i32", b: "i32" });

describe("the rows of a pass", () => {
	// contract: WORKER-9
	it("go to the other workers while one is busy", async () => {
		const ROWS = 4_000;
		let ids: EntityID[] = [];
		const { ecs, Cell, ranAlone } = await build("holdTheFirst", 2, (w) => {
			ids = w.ecs.spawnMany(w.ecs.template(w.Cell()), ROWS);
		});
		for (let pass = 0; pass < 3; pass++) {
			for (const e of ids) ecs.setField(e, Cell, "a", 0);
			ecs.update(ROWS);
			const owners = ids.map((e) => ecs.getField(e, Cell, "b"));
			const ofTheBusy = owners.filter((owner) => owner === owners[0]).length;
			expect(ofTheBusy).toBeLessThan(ROWS / 4);
			expect(new Set(owners).size).toBe(2);
			expect(ids.every((e) => ecs.getField(e, Cell, "a") === 1)).toBe(true);
		}
		expect(ranAlone()).toBe(0);
	});

	// contract: WORKER-9
	it.each([1, 2, 3, 8])(
		"run one time each, over archetypes of every size, with %i worker(s)",
		async (count) => {
			const on: EntityID[] = [];
			const off: EntityID[] = [];
			const { ecs, Cell, ranAlone } = await build("addOneAndLength", count, (w) => {
				for (let mask = 0; mask < 32; mask++) {
					const tags = w.Tags.filter((_, i) => (mask >> i) & 1);
					const rows = mask % 4 === 3 ? 700 + mask : mask % 6;
					const ids = w.ecs.spawnMany(w.ecs.template(w.Cell(), ...tags), rows);
					ids.forEach((e, i) => (i % 5 === 4 ? off : on).push(e));
				}
				for (const e of off) w.ecs.disable(e);
			});
			for (let pass = 0; pass < 3; pass++) ecs.update(1);
			expect(on.filter((e) => ecs.getField(e, Cell, "a") !== 3)).toEqual([]);
			expect(off.filter((e) => ecs.getField(e, Cell, "a") !== 0)).toEqual([]);
			expect(ranAlone()).toBe(0);
		}
	);

	// contract: WORKER-39
	it.each([
		[1, 10_000, 800],
		[4, 10_000, 400],
		[4, 40_000, 800],
		[8, 3, 3]
	])("come in chunks: %i worker(s) and %i rows make chunks of %i", async (count, rows, chunk) => {
		let ids: EntityID[] = [];
		const { ecs, Cell } = await build("addOneAndLength", count, (w) => {
			ids = w.ecs.spawnMany(w.ecs.template(w.Cell()), rows);
		});
		ecs.update(1);
		const lengths = ids.map((e) => ecs.getField(e, Cell, "b"));
		const last = rows % chunk || chunk;
		expect(lengths.slice(0, rows - last).every((length) => length === chunk)).toBe(true);
		expect(lengths.slice(rows - last).every((length) => length === last)).toBe(true);
	});
});
