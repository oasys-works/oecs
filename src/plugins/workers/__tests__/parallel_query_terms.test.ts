import { afterEach, describe, expect, it } from "vitest";
import type { ComponentDef } from "../../../core/ecs/component";
import { ECS } from "../../../core/ecs/ecs";
import { SCHEDULE } from "../../../core/ecs/phase";
import type { Query } from "../../../core/ecs/query";
import { and, not, or } from "../../../core/ecs/query_terms";
import { ECS_ERROR } from "../../../core/ecs/utils/error";
import { relations } from "../../relations";
import { workers } from "../../workers";
import type { WorkerPool } from "../../workers/pool";
import { KERNELS_URL, WORKER_URL } from "./parallel_fixture";
import { KERNEL_MARK } from "./parallel_kernels.mjs";

let pools: WorkerPool[] = [];

afterEach(async () => {
	const open = pools;
	pools = [];
	await Promise.all(open.map((pool) => pool.detach()));
});

function build(backing: "shared" | "wasm" = "shared") {
	const ecs = ECS.create({
		memory:
			backing === "wasm"
				? { backing: { wasm: { maximumPages: 512 } } }
				: { backing: "shared", maxBytes: 8 * 1024 * 1024 },
		plugins: [workers(), relations()]
	});
	const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
	const Vel = ecs.registerComponent({ vx: "i32", vy: "i32" }, { name: "Vel" });
	const A = ecs.registerTag({ name: "A" });
	// The mask is several words, so `B` sits in a later word than `A`.
	const fillers = Array.from({ length: 40 }, () => ecs.registerTag());
	const B = ecs.registerTag({ name: "B" });
	const C = ecs.registerTag({ name: "C" });
	const sets: Record<string, ComponentDef<any>[]> = {
		none: [],
		A: [A],
		B: [B],
		C: [C],
		AB: [A, B],
		AC: [A, C],
		BC: [B, C]
	};
	const spawn = (tags: ComponentDef<any>[]) => {
		const e = ecs.spawnBundle(Pos({ x: 0, y: 0 }), Vel({ vx: 0, vy: 0 }));
		for (const tag of tags) ecs.addComponent(e, tag);
		return e;
	};
	const ids = Object.entries(sets).map(
		([name, tags]) => [name, [spawn(tags), spawn(tags)]] as const
	);
	const seq = { runs: 0 };
	const system = (query: unknown, extraReads: ComponentDef<any>[] = []) =>
		ecs.registerSystem({
			name: "mark",
			reads: [Vel, C, ...extraReads],
			writes: [Pos],
			parallel: {
				kernel: { js: KERNELS_URL, export: "markKernel" },
				columns: [
					[Pos, "x"],
					[Pos, "y"],
					[Vel, "vx"],
					[Vel, "vy"]
				],
				minRows: 1,
				query: query as Query<any>
			},
			fn: () => {
				seq.runs++;
				(query as Query<any>).forEachColumns((cols, count) => {
					const { x, y } = cols.mut(Pos);
					x.fill(KERNEL_MARK, 0, count);
					y.fill(KERNEL_MARK, 0, count);
				});
			}
		});
	const marked = () =>
		ids
			.filter(([, group]) => group.some((e) => ecs.getField(e, Pos, "x") === KERNEL_MARK))
			.map(([name]) => name);
	return { ecs, Pos, Vel, A, B, C, fillers, base: ecs.query(Pos, Vel), spawn, seq, system, marked };
}

type World = ReturnType<typeof build>;
type Shape = [string, (w: World) => Query<any>, string[]];

const SHAPES: Shape[] = [
	["no tag term", (w) => w.base, ["none", "A", "B", "C", "AB", "AC", "BC"]],
	["not", (w) => w.base.not(w.C), ["none", "A", "B", "AB"]],
	["optional", (w) => w.base.not(w.C).optional(w.A), ["none", "A", "B", "AB"]],
	["or", (w) => w.base.or(w.A, w.B), ["A", "B", "AB", "AC", "BC"]],
	["or over one tag", (w) => w.base.or(w.B), ["B", "AB", "BC"]],
	["or with not", (w) => w.base.or(w.A, w.B).not(w.C), ["A", "B", "AB"]],
	["not with or", (w) => w.base.not(w.C).or(w.A, w.B), ["A", "B", "AB"]],
	["or with and", (w) => w.base.or(w.A, w.B).and(w.C), ["AC", "BC"]],
	["or with optional", (w) => w.base.or(w.A, w.B).optional(w.C), ["A", "B", "AB", "AC", "BC"]]
];

describe.each(["shared", "wasm"] as const)("a parallel query on the %s backing", (backing) => {
	it.each(SHAPES)("%s: the workers change what the function changes", async (_, shape, want) => {
		const alone = build(backing);
		alone.ecs.addSystems(SCHEDULE.UPDATE, alone.system(shape(alone)));
		alone.ecs.startup();
		alone.ecs.update(1);
		expect(alone.marked()).toEqual(want);
		expect(alone.seq.runs).toBe(1);

		const pooled = build(backing);
		pooled.ecs.addSystems(SCHEDULE.UPDATE, pooled.system(shape(pooled)));
		pooled.ecs.startup();
		pools.push(await pooled.ecs.workers.attach({ count: 2, workerUrl: WORKER_URL }));
		pooled.ecs.update(1);
		expect(pooled.marked()).toEqual(want);
		expect(pooled.seq.runs).toBe(0);
	});
});

describe("a parallel query on the top bit of a mask word", () => {
	// contract: PRIMITIVE-1
	it.each([30, 31, 32])("the workers reach a required component with id %i", async (id) => {
		const w = build();
		const top = w.fillers.find((tag) => (tag.id as number) === id)!;
		const inside = w.spawn([top]);
		w.ecs.addSystems(SCHEDULE.UPDATE, w.system(w.base.and(top), [top]));
		w.ecs.startup();
		pools.push(await w.ecs.workers.attach({ count: 2, workerUrl: WORKER_URL }));
		w.ecs.update(1);
		expect(w.ecs.getField(inside, w.Pos, "x")).toBe(KERNEL_MARK);
		expect(w.marked()).toEqual([]);
		expect(w.seq.runs).toBe(0);
	});
});

describe("a parallel query with or, on a live pool", () => {
	it("keeps two systems with different or terms apart, and follows a new archetype", async () => {
		const w = build();
		const Out = w.ecs.registerTag();
		w.ecs.addSystems(SCHEDULE.UPDATE, w.system(w.base.or(w.A)));
		w.ecs.addSystems(SCHEDULE.UPDATE, w.system(w.base.or(w.B).not(w.A)));
		w.ecs.startup();
		pools.push(await w.ecs.workers.attach({ count: 2, workerUrl: WORKER_URL }));
		w.ecs.update(1);
		expect(w.marked()).toEqual(["A", "B", "AB", "AC", "BC"]);

		const inside = w.spawn([w.A, Out]);
		const outside = w.spawn([Out]);
		w.ecs.update(1);
		expect(w.ecs.getField(inside, w.Pos, "x")).toBe(KERNEL_MARK);
		expect(w.ecs.getField(outside, w.Pos, "x")).toBe(0);
		expect(w.seq.runs).toBe(0);
	});
});

describe("a parallel registration", () => {
	// contract: WORKER-15
	it.each<[string, (w: World) => unknown]>([
		["where(or)", (w) => w.base.where(or(w.A, w.B))],
		["where(not)", (w) => w.base.where(not(w.A))],
		["where beside or", (w) => w.base.or(w.A).where(and(w.B))],
		["a sparse and", (w) => w.base.and(w.ecs.registerTag({ storage: "sparse" }))],
		["a sparse not", (w) => w.base.not(w.ecs.registerTag({ storage: "sparse" }))],
		["andRelation", (w) => w.base.andRelation(w.ecs.relations.register())],
		["notRelation", (w) => w.base.notRelation(w.ecs.relations.register())],
		["hierarchy", (w) => w.base.hierarchy(w.ecs.relations.register())],
		["includeDisabled", (w) => w.base.includeDisabled()]
	])("refuses %s in every build", (_, shape) => {
		const w = build();
		expect(() => w.system(shape(w))).toThrow(
			expect.objectContaining({ category: ECS_ERROR.PARALLEL_ACCESS })
		);
	});

	it("refuses changed, which is not a Query", () => {
		const w = build();
		expect(() => w.system(w.base.changed(w.Pos))).toThrow();
	});
});
