/** Worlds whose parallel system can miss the join, and the host's way to talk to the late worker. */

import { fixedSabAllocator } from "../../../core/store";
import { ECS } from "../../../core/ecs/ecs";
import type { ECSMemoryOptions } from "../../../core/ecs/ecs_memory";
import type { EntityID } from "../../../core/ecs/entity";
import { SCHEDULE } from "../../../core/ecs/phase";
import type { SystemContext } from "../../../core/ecs/system_context";
import { ECS_ERROR, ECSError } from "../../../core/ecs/utils/error";
import { snapshots } from "../../snapshots";
import { workers, type WorkerPool } from "../../workers";
import { CTL_DONE } from "../protocol";
import { DONE, GO, LATE, STARTED } from "./late_kernels.mjs";
import { WORKER_URL } from "./parallel_fixture";
import { entryWith, until, type WatchedThreads } from "./thread_fixture";

const MAXIMUM_PAGES = 512;
const FLAGS_REGION = 77;

// ── The wasm twins of `late` and `mark` ─────────────────────────────────────

const leb = (n: number): number[] => (n < 64 ? [n] : [(n & 0x7f) | 0x80, ...leb(n >> 7)]);
const text = (s: string): number[] => [s.length, ...new TextEncoder().encode(s)];
const part = (id: number, ...items: number[][]): number[] => {
	const body = [items.length, ...items.flat()];
	return [id, ...leb(body.length), ...body];
};
const get = (local: number): number[] => [0x20, local];
const constant = (n: number): number[] => [0x41, ...leb(n)];
const [X, SAID, HEARD, BEGIN, END, ROW] = [0, 1, 2, 3, 4, 6];
const address = (column: number, row: number): number[] => [
	...get(column),
	...get(row),
	...constant(4),
	0x6c,
	0x6a
];
const say = (word: number): number[] =>
	[address(SAID, BEGIN), constant(word), [0xfe, 0x17, 2, 0]].flat();
const hear = [
	[0x03, 0x40],
	address(HEARD, BEGIN),
	[0xfe, 0x10, 2, 0],
	constant(GO),
	[0x47, 0x0d, 0, 0x0b]
].flat();
const write = [
	[...get(BEGIN), 0x21, ROW, 0x02, 0x40, 0x03, 0x40],
	[...get(ROW), ...get(END), 0x4f, 0x0d, 1],
	[...address(X, ROW), ...constant(LATE), 0x36, 2, 0],
	[...get(ROW), ...constant(1), 0x6a, 0x21, ROW, 0x0c, 0, 0x0b, 0x0b]
].flat();

function lateModule(): WebAssembly.Module {
	const kernel = (code: number[]): number[] => {
		const body = [1, 1, 0x7f, ...code, 0x0b];
		return [...leb(body.length), ...body];
	};
	const i32 = 0x7f;
	const parts = [
		[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
		part(1, [0x60, 6, i32, i32, i32, i32, i32, i32, 0]),
		part(2, [...text("env"), ...text("memory"), 2, 3, 1, ...leb(MAXIMUM_PAGES)]),
		part(3, [0], [0]),
		part(7, [...text("late"), 0, 0], [...text("mark"), 0, 1]),
		part(10, kernel([...say(STARTED), ...hear, ...write, ...say(DONE)]), kernel(write))
	];
	return new WebAssembly.Module(new Uint8Array(parts.flat()));
}

// ── The world ───────────────────────────────────────────────────────────────

const KERNELS = new URL("./late_kernels.mjs", import.meta.url).href;

export const SETUPS = {
	"js on shared": { kernel: "js", memory: { backing: "shared", maxBytes: 1 << 26 } },
	"js on a fixed allocator": {
		kernel: "js",
		memory: () => ({ backing: { allocator: fixedSabAllocator(1 << 24) } })
	},
	"js on wasm": { kernel: "js", memory: { backing: { wasm: { maximumPages: MAXIMUM_PAGES } } } },
	"wasm on wasm": { kernel: "wasm", memory: { backing: { wasm: { maximumPages: MAXIMUM_PAGES } } } }
} as const satisfies Record<
	string,
	{ kernel: "js" | "wasm"; memory: ECSMemoryOptions | (() => ECSMemoryOptions) }
>;

export type Setup = keyof typeof SETUPS;

interface LateOptions {
	setup: Setup;
	export?: string;
	rows?: number;
	memory?: Partial<ECSMemoryOptions>;
}

/** Raw views over the bytes that a pass writes, which stay on those bytes when the columns move. */
type RawColumns = { x: Int32Array; y: Int32Array; vx: Int32Array };

export function lateWorld(options: LateOptions) {
	const rows = options.rows ?? 8;
	const { kernel, memory } = SETUPS[options.setup];
	const ecs = ECS.create({
		deterministic: true,
		memory: {
			columnCapacity: 16,
			...(typeof memory === "function" ? memory() : memory),
			...options.memory
		} as ECSMemoryOptions,
		regions: [{ id: FLAGS_REGION, name: "flags", bytes: 16, init: () => {} }],
		plugins: [snapshots(), workers()]
	});
	const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
	const Vel = ecs.registerComponent({ vx: "i32" }, { name: "Vel" });
	const Other = ecs.registerComponent({ n: "i32" }, { name: "Other" });
	const Tag = ecs.registerTag();
	const query = ecs.query(Pos, Vel);
	const runs = { fn: 0 };
	const frame = { before: (_ctx: SystemContext): void => {}, run: true };
	const passBytes: RawColumns[] = [];

	const ids: EntityID[] = [];
	for (let i = 0; i < rows * 2; i++) {
		const parts = [Pos({ x: i + 1, y: 0 }), Vel({ vx: 1 })] as const;
		ids.push(i % 2 === 0 ? ecs.spawnBundle(...parts) : ecs.spawnBundle(...parts, Tag));
	}
	ecs.spawnBundle(Other({ n: 5 }));

	const raw = (view: unknown, count: number): Int32Array => {
		const { buffer, byteOffset } = view as Int32Array;
		return new Int32Array(buffer, byteOffset, count);
	};
	ecs.addSystems(
		SCHEDULE.PRE_UPDATE,
		ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => frame.before(ctx) })
	);
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			reads: [Pos, Vel],
			writes: [],
			fn: () => {
				passBytes.length = 0;
				query.forEachColumns((cols, count) => {
					const p = cols.read(Pos);
					passBytes.push({
						x: raw(p.x, count),
						y: raw(p.y, count),
						vx: raw(cols.read(Vel).vx, count)
					});
				});
			}
		})
	);
	const system = ecs.registerSystem({
		reads: [Vel],
		writes: [Pos],
		parallel: {
			kernel:
				kernel === "wasm"
					? { wasm: lateModule(), export: options.export ?? "late" }
					: { js: KERNELS, export: options.export ?? "late" },
			columns: [
				[Pos, "x"],
				[Pos, "y"],
				[Vel, "vx"]
			],
			minRows: 1,
			query
		},
		fn: () => void runs.fn++
	} as never);
	ecs.addSystems(SCHEDULE.UPDATE, {
		system,
		runIf: { name: "run", evaluate: () => frame.run }
	});
	ecs.startup();

	const flags = (): Int32Array => {
		const { buffer, offset } = ecs.regionHandle(FLAGS_REGION)!;
		return new Int32Array(buffer, offset, 4);
	};
	return {
		ecs,
		Pos,
		Vel,
		Other,
		Tag,
		query,
		ids,
		runs,
		frame,
		passBytes,
		flags,
		/** The worker entry of `held_worker.mjs`, which reads `flags`. */
		heldEntry: () =>
			entryWith("./held_worker.mjs", {
				at: String(ecs.regionHandle(FLAGS_REGION)!.offset),
				entry: WORKER_URL.href
			}),
		/** Each value that a kernel can write, by entity. */
		values: () =>
			ids
				.filter((id) => ecs.isAlive(id))
				.map((id) => [id, ecs.getField(id, Pos, "x"), ecs.getField(id, Pos, "y")])
	};
}

export type LateWorld = ReturnType<typeof lateWorld>;

export function category(call: () => void): string {
	try {
		call();
		return "no error";
	} catch (error) {
		if (error instanceof ECSError) return error.category;
		throw error;
	}
}

export const MISSED = ECS_ERROR.PARALLEL_KERNEL_FAILED;

/** Resolves when no worker of the failed pass can write any more: each one is at the end of the
 * pass, or its thread has ended. */
export async function passIsOver(pool: WorkerPool, threads: WatchedThreads): Promise<void> {
	const ctl = (pool as unknown as { _ctl: Int32Array })._ctl;
	await until(() => Atomics.load(ctl, CTL_DONE) === pool.count || threads.running() === 0);
}

/** Let the late workers write, and wait until they have. */
export async function letLateWorkersWrite(
	w: LateWorld,
	pool: WorkerPool,
	threads: WatchedThreads
): Promise<void> {
	for (const { vx } of w.passBytes) for (let i = 0; i < vx.length; i++) Atomics.store(vx, i, GO);
	await passIsOver(pool, threads);
	// The loop above writes straight into memory, and a column that did not move is still live.
	w.query.forEachColumns((cols) => void cols.mut(w.Vel));
}

export { LATE };
