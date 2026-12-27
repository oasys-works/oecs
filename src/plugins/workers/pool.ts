/***
 * The worker pool. It starts the threads, sends them kernels and runs one pass at
 * a time.
 *
 * `index.ts` makes one for a world and gives it to the schedule as its route.
 * `plan.ts` builds the plan that a pass runs, `protocol.ts` holds the words and the
 * messages that the pool shares with a worker, and `worker_loop.ts` is the other
 * side.
 ***/

import { COMPONENT_MASK_WORDS } from "../../core/store/vendored_abi/abi";
import type { Archetype } from "../../core/ecs/archetype";
import type { SystemContext } from "../../core/ecs/system_context";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";
import { DEV } from "../../dev_flag";
import { loadNodeThreads } from "./node_threads";
import type { ParallelPlan } from "./plan";
import {
	CONTROL_BYTES,
	CTL_ANY_OF,
	CTL_DONE,
	CTL_DT,
	CTL_EPOCH,
	CTL_EXCLUDE,
	CTL_FAILED,
	CTL_HAS_ANY_OF,
	CTL_HAS_EXCLUDE,
	CTL_INCLUDE,
	CTL_KERNEL,
	CTL_MOVED,
	CTL_NEXT_ROW,
	JOB_STOP,
	JOB_YIELD,
	KERNEL_STACK_ALIGN,
	KERNEL_STACK_MIN_BYTES,
	type HostMessage,
	type WorkerReply,
	type WorkerStart
} from "./protocol";

export interface PoolWorld {
	readonly store: SharedArrayBuffer | WebAssembly.Memory;
	readonly storeBase: number;
	leaveColumns(archetypes: readonly Archetype[]): void;
	warn(message: string): void;
	plans(): ReadonlySet<ParallelPlan>;
	started(pool: WorkerPool): void;
	released(): void;
}

/**
 * How long the host waits at the join before it gives up on a worker.
 *
 * A safety net, and not a budget. A pass that takes this long has already
 * missed every frame the host meant to draw, so the value only has to sit above
 * any pass a working kernel runs, on slow hardware and under load. It is far
 * above that, and still short enough that a person watching a hung process gets
 * an error instead of a dead prompt. Tune it down only to make a hang surface
 * sooner, never to bound a frame.
 */
export const DEFAULT_JOIN_TIMEOUT_MS = 30_000;

const THREAD_END_MS = 100;

export interface AttachWorkersOptions {
	/** Workers to start. Defaults to one below the reported parallelism, floor
	 * one. One worker is always a loss against the sequential body, so a caller
	 * that wants a split gives more than one. */
	readonly count?: number;
	/** Where the engine's worker entry lives. Defaults to `@oasys/oecs/worker`,
	 * which the package ships one directory above the module this pool lands in.
	 *
	 * A bundler moves the pool into a chunk of its own and leaves the worker
	 * entry out of the graph, so the default resolves to a file the server does
	 * not hold. Pass the URL the bundler emits for `@oasys/oecs/worker`. */
	readonly workerUrl?: string | URL;
	/** Milliseconds the host waits at the join before it gives up on the pass.
	 * A positive integer. Defaults to `DEFAULT_JOIN_TIMEOUT_MS`.
	 *
	 * A kernel that throws is caught in the worker and reported. A worker that
	 * dies outright reports nothing, so without this the host parks for the life
	 * of the process. */
	readonly joinTimeoutMs?: number;
	/**
	 * Bytes of shadow stack one instance of a `wasm` kernel module gets. An
	 * integer, a multiple of `KERNEL_STACK_ALIGN`, at least
	 * `KERNEL_STACK_MIN_BYTES`.
	 *
	 * The regions are carved downward from the store base, so with this given
	 * everything below the lowest region stays the module's heap. Without it the
	 * pool divides the whole span between the module's `__heap_base` and the
	 * store base, and the module then has no heap.
	 *
	 * A wasm stack has no guard page. A kernel that runs deeper than its region
	 * writes into the region below it and nothing reports the overrun, so this is
	 * a number only the caller can pick.
	 */
	readonly stackBytes?: number;
}

function resolveStackBytes(given: number | undefined): number {
	if (given === undefined) return 0;
	if (!Number.isInteger(given) || given < 1) {
		throw new ECSError(
			ECS_ERROR.WORKERS_COUNT_INVALID,
			`workers.attach: stackBytes must be an integer >= 1, got ${String(given)}`
		);
	}
	if (given % KERNEL_STACK_ALIGN !== 0) {
		throw new ECSError(
			ECS_ERROR.WORKERS_COUNT_INVALID,
			`workers.attach: stackBytes must be a multiple of ${KERNEL_STACK_ALIGN}, the frame alignment of a wasm shadow stack, got ${given}`
		);
	}
	if (given < KERNEL_STACK_MIN_BYTES) {
		throw new ECSError(
			ECS_ERROR.WORKERS_COUNT_INVALID,
			`workers.attach: stackBytes must be at least ${KERNEL_STACK_MIN_BYTES}, one WASM page, got ${given}`
		);
	}
	return given;
}

interface PoolWorker {
	post(message: HostMessage): void;
	expect(type: WorkerReply["type"], slot?: number): Promise<WorkerReply>;
	terminate(): Promise<unknown>;
	ended(): boolean | undefined;
}

type PoolState = "starting" | "idle" | "running" | "failed" | "detached";

function attachStopped(): ECSError {
	return new ECSError(
		ECS_ERROR.WORKERS_DETACHED,
		"workers.attach: detach() was called before the workers had started. Call workers.attach() again to start them."
	);
}

function entryUnreachable(index: number, url: URL | string, reason: string): ECSError {
	return new ECSError(
		ECS_ERROR.WORKERS_ENTRY_UNREACHABLE,
		`workers.attach: worker ${index} did not start from '${String(url)}': ${reason.replace(/\.$/, "")}. Pass workerUrl with the URL your bundler emits for the '@oasys/oecs/worker' entry.`
	);
}

// contract: WORKER-3
function hostCanPark(): boolean {
	try {
		const probe = new Int32Array(new SharedArrayBuffer(4));
		Atomics.wait(probe, 0, 1, 0);
		return true;
	} catch {
		return false;
	}
}

function usesNodeWorkers(): boolean {
	const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
	return typeof proc === "object" && proc !== null && typeof proc.versions?.node === "string";
}

function defaultWorkerCount(): number {
	const reported = (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator
		?.hardwareConcurrency;
	if (typeof reported !== "number" || !Number.isFinite(reported)) return 1;
	return Math.max(1, Math.floor(reported) - 1);
}

// contract: WORKER-32
function defaultWorkerUrl(): URL {
	const self = new URL(import.meta.url);
	const path = self.pathname;
	const slash = path.lastIndexOf("/");
	const file = path.slice(slash + 1);
	const dot = file.indexOf(".");
	let dir = path.slice(0, slash);
	if (path.slice(0, slash + 1 + dot).endsWith("/plugins/workers/pool"))
		dir = dir.slice(0, dir.lastIndexOf("/"));
	const parent = dir.slice(0, dir.lastIndexOf("/") + 1);
	self.pathname = `${parent}worker${dot < 0 ? "" : file.slice(dot)}`;
	return self;
}

class ReplyRouter {
	private readonly _waiting: Map<string, ((reply: WorkerReply) => void)[]> = new Map();
	private readonly _arrived: Map<string, WorkerReply[]> = new Map();
	private _failure: string | null = null;

	public deliver(reply: WorkerReply): void {
		const key = reply.slot === undefined ? reply.type : `${reply.type}:${reply.slot}`;
		const waiters = this._waiting.get(key);
		if (waiters !== undefined && waiters.length > 0) {
			waiters.shift()!(reply);
			return;
		}
		const queue = this._arrived.get(key);
		if (queue === undefined) this._arrived.set(key, [reply]);
		else queue.push(reply);
	}

	// contract: WORKER-33
	public fail(error: string): void {
		this._failure ??= error;
		for (const waiters of this._waiting.values()) {
			while (waiters.length > 0) waiters.shift()!({ type: "kernel", error });
		}
		this._waiting.clear();
	}

	public expect(type: WorkerReply["type"], slot?: number): Promise<WorkerReply> {
		if (this._failure !== null) return Promise.resolve({ type, slot, error: this._failure });
		const key = slot === undefined ? type : `${type}:${slot}`;
		const queue = this._arrived.get(key);
		if (queue !== undefined && queue.length > 0) return Promise.resolve(queue.shift()!);
		return new Promise<WorkerReply>((resolve) => {
			const waiters = this._waiting.get(key);
			if (waiters === undefined) this._waiting.set(key, [resolve]);
			else waiters.push(resolve);
		});
	}
}

type NodeThreads = Awaited<ReturnType<typeof loadNodeThreads>>;
type NodeWorker = InstanceType<NodeThreads["Worker"]>;

// contract: WORKER-28
function loopTime(worker: NodeWorker): { idle: number; active: number } | undefined {
	if (typeof process.versions.bun === "string") return undefined;
	return worker.performance?.eventLoopUtilization?.();
}

function startNodeWorker(threads: NodeThreads, url: URL | string, start: WorkerStart): PoolWorker {
	// contract: WORKER-7
	const worker = new threads.Worker(url as URL, { workerData: start });
	const router = new ReplyRouter();
	let exited = false;
	let reports = false;
	worker.on("message", (reply: WorkerReply) => {
		// contract: WORKER-28
		if (reply.type === "ready") reports = (loopTime(worker)?.active ?? 0) > 0;
		router.deliver(reply);
	});
	worker.on("error", (error: Error) => router.fail(error.message));
	// contract: WORKER-33
	worker.on("exit", () => {
		exited = true;
		router.fail("the thread ended before it answered");
	});
	return {
		post: (message) => worker.postMessage(message),
		expect: (type, slot) => router.expect(type, slot),
		terminate: () => {
			router.fail("the pool ended it");
			return worker.terminate();
		},
		// contract: WORKER-28
		ended: () => (reports ? exited || loopTime(worker)?.idle === -1 : undefined)
	};
}

function startBrowserWorker(url: URL | string, start: WorkerStart): PoolWorker {
	const worker = new Worker(url as URL, { type: "module" });
	const router = new ReplyRouter();
	worker.addEventListener("message", (event: MessageEvent) =>
		router.deliver(event.data as WorkerReply)
	);
	// contract: WORKER-33
	worker.addEventListener("error", (event: Event) => {
		const thrown = (event as ErrorEvent).message;
		router.fail(
			typeof thrown === "string" && thrown !== ""
				? thrown
				: `the script at '${String(url)}' did not load`
		);
	});
	// contract: WORKER-7
	worker.postMessage(start);
	return {
		post: (message) => worker.postMessage(message),
		expect: (type, slot) => router.expect(type, slot),
		terminate: () => {
			router.fail("the pool ended it");
			worker.terminate();
			return Promise.resolve();
		},
		ended: () => undefined
	};
}

/**
 * The pool a world attaches. One per world, started once, and the only thing
 * that speaks to a worker.
 */
export class WorkerPool {
	private readonly _world: PoolWorld;
	private readonly _url: URL | string;
	private readonly _starts: readonly WorkerStart[];
	private readonly _workers: PoolWorker[] = [];
	private readonly _ctl: Int32Array;
	private readonly _ctlF64: Float64Array;
	private readonly _joinTimeoutMs: number;
	private _state: PoolState = "starting";
	private _epoch = 0;
	private _nextSlot = 0;
	private readonly _freeSlots: number[] = [];
	private _loading: ParallelPlan | null = null;
	private _skipLoad: () => void = () => {};
	private _pending: ParallelPlan[] = [];
	private _syncing: Promise<void> = Promise.resolve();
	private readonly _failures = new Map<ParallelPlan, ECSError>();
	private _attached = false;
	private _ending: Promise<unknown> | null = null;
	private _detaching: Promise<void> | null = null;

	private constructor(
		world: PoolWorld,
		url: URL | string,
		starts: readonly WorkerStart[],
		control: SharedArrayBuffer,
		joinTimeoutMs: number
	) {
		this._world = world;
		this._url = url;
		this._starts = starts;
		this._ctl = new Int32Array(control);
		this._ctlF64 = new Float64Array(control);
		this._joinTimeoutMs = joinTimeoutMs;
	}

	/** How many workers the pool runs. */
	public get count(): number {
		return this._workers.length;
	}

	/**
	 * Start the workers, hand each the store and the control buffer, and load
	 * every kernel the world has declared. Resolves when each worker is parked on
	 * the barrier with its kernels in hand. Cold path, and a caller runs it once.
	 *
	 * Throws `WORKERS_ENTRY_UNREACHABLE` when a worker's script does not load,
	 * which is what a wrong `workerUrl` looks like from here.
	 */
	public static async attach(
		world: PoolWorld,
		options?: AttachWorkersOptions
	): Promise<WorkerPool> {
		const pool = WorkerPool.prepare(world, options);
		await pool.start();
		return pool;
	}

	/** @internal */
	public static prepare(world: PoolWorld, options?: AttachWorkersOptions): WorkerPool {
		if (!hostCanPark()) {
			throw new ECSError(
				ECS_ERROR.WORKERS_HOST_CANNOT_PARK,
				"workers.attach: this host refuses Atomics.wait, so it cannot park while the workers run. Host the world inside a worker and attach the pool from there."
			);
		}
		const count = options?.count ?? defaultWorkerCount();
		if (!Number.isInteger(count) || count < 1) {
			throw new ECSError(
				ECS_ERROR.WORKERS_COUNT_INVALID,
				`workers.attach: count must be an integer >= 1, got ${String(count)}`
			);
		}
		const joinTimeoutMs = options?.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
		if (!Number.isInteger(joinTimeoutMs) || joinTimeoutMs < 1) {
			throw new ECSError(
				ECS_ERROR.WORKERS_COUNT_INVALID,
				`workers.attach: joinTimeoutMs must be an integer >= 1, got ${String(joinTimeoutMs)}`
			);
		}
		const stackBytes = resolveStackBytes(options?.stackBytes);
		const control = new SharedArrayBuffer(CONTROL_BYTES);
		const starts: WorkerStart[] = [];
		for (let i = 0; i < count; i++) {
			starts.push({
				store: world.store,
				storeBase: world.storeBase,
				control,
				index: i,
				count,
				stackBytes
			});
		}
		const url = options?.workerUrl ?? defaultWorkerUrl();
		return new WorkerPool(world, url, starts, control, joinTimeoutMs);
	}

	/** @internal */
	public async start(): Promise<void> {
		try {
			await this._start();
		} catch (error) {
			const fault = this._stopped() ? attachStopped() : error;
			await this.detach();
			throw fault;
		}
	}

	private async _start(): Promise<void> {
		const url = this._url;
		const threads = usesNodeWorkers() ? await loadNodeThreads() : null;
		// contract: WORKER-18
		if (this._stopped()) throw attachStopped();
		for (const start of this._starts) {
			try {
				this._workers.push(
					threads === null ? startBrowserWorker(url, start) : startNodeWorker(threads, url, start)
				);
			} catch (error) {
				throw entryUnreachable(start.index, url, String(error));
			}
		}
		const slow = DEV ? setTimeout(() => this._warnSlowStart(), this._joinTimeoutMs) : undefined;
		const ready = await Promise.all(this._workers.map((worker) => worker.expect("ready")));
		clearTimeout(slow);
		// contract: WORKER-18
		if (this._stopped()) throw attachStopped();
		for (let i = 0; i < ready.length; i++) {
			const error = ready[i].error;
			if (error !== undefined) throw entryUnreachable(i, url, error);
		}

		this._state = "idle";
		for (const plan of this._world.plans()) this._pending.push(plan);
		do {
			this._kick();
			await this._synced();
			// contract: WORKER-18
			if (this._stopped()) throw attachStopped();
			this._throwFirstFailure();
		} while (this._pending.length > 0);
		this._attached = true;
		this._world.started(this);
	}

	// contract: WORKER-33
	private _warnSlowStart(): void {
		this._world.warn(
			`workers.attach: not every worker answered from '${String(this._url)}' within joinTimeoutMs of ${this._joinTimeoutMs}, and attach() goes on waiting. A script that is not the '@oasys/oecs/worker' entry never answers. Check workerUrl, or stop the start with workers.detach().`
		);
	}

	private _stopped(): boolean {
		return this._state === "detached";
	}

	/** Take one kernel. The system runs `fn` until every worker holds it. */
	public register(plan: ParallelPlan): void {
		// contract: WORKER-20
		if (this._state !== "idle" && this._state !== "running") return;
		this._pending.push(plan);
		this._kick();
	}

	/** Let go of one kernel, because its system is gone. The workers keep it
	 * until another one takes its slot. */
	public release(plan: ParallelPlan): void {
		// contract: WORKER-22
		if (plan.ready) this._freeSlots.push(plan.slot);
		// contract: WORKER-23
		plan.ready = false;
		plan.slot = -1;
		this._failures.delete(plan);
		// contract: WORKER-21
		if (this._loading === plan) this._skipLoad();
	}

	private _kick(): void {
		this._syncing = this._syncing.then(() => this._sync());
	}

	/** Resolves when every kernel registered so far is loaded on every worker.
	 * Rejects with `PARALLEL_KERNEL_FAILED` for the first one that would not load,
	 * as long as the world holds its system. That system runs `fn`, and every
	 * other one runs on the pool. */
	public settled(): Promise<void> {
		const settled = this._synced().then(() => this._throwFirstFailure());
		// contract: WORKER-19
		settled.catch(() => {});
		return settled;
	}

	// contract: WORKER-20
	private async _synced(): Promise<void> {
		let syncing;
		do {
			syncing = this._syncing;
			await syncing;
		} while (syncing !== this._syncing);
	}

	// contract: WORKER-37
	private _throwFirstFailure(): void {
		for (const error of this._failures.values()) throw error;
	}

	private async _sync(): Promise<void> {
		if (this._state !== "idle" && this._state !== "running") return;
		const pending = this._pending;
		this._pending = [];
		// contract: WORKER-6
		if (pending.length > 0 && this._state === "running") await this._park();
		for (let p = 0; p < pending.length; p++) {
			const plan = pending[p];
			if (this._stopped()) return;
			// contract: WORKER-21
			if (!this._world.plans().has(plan)) continue;
			const replies = await this._load(plan);
			if (this._stopped()) return;
			// contract: WORKER-21
			if (!this._world.plans().has(plan)) continue;
			this._loading = null;
			const bad = replies.findIndex(({ error }) => error !== undefined);
			if (bad < 0) {
				plan.ready = true;
				if (DEV) this._warnMisfit(plan, replies[0].misfit);
				continue;
			}
			this._freeSlots.push(plan.slot);
			plan.slot = -1;
			const failure = new ECSError(
				ECS_ERROR.PARALLEL_KERNEL_FAILED,
				`worker ${bad} could not load the kernel export '${plan.exportName}': ${String(replies[bad].error).replace(/\.$/, "")}. Check the module and the export name.`
			);
			this._failures.set(plan, failure);
			// contract: WORKER-37
			if (!this._attached) {
				this._pending.unshift(...pending.slice(p + 1));
				break;
			}
			if (DEV) this._world.warn(`${failure.message} Its system runs \`fn\`.`);
		}
		this._resume();
	}

	// contract: WORKER-36
	private _warnMisfit(plan: ParallelPlan, count: number | undefined): void {
		if (count === undefined) return;
		const columns = plan.specs.length >> 1;
		this._world.warn(
			`the js kernel export '${plan.exportName}' takes ${count} parameters, and its system names ${columns} columns. A worker calls it with each column, then begin, end and dt. Give it ${columns + 3} parameters, or ${columns + 2} without dt.`
		);
	}

	private _load(plan: ParallelPlan): Promise<readonly WorkerReply[]> {
		const slot = this._freeSlots.pop() ?? this._nextSlot++;
		plan.slot = slot;
		const message: HostMessage = {
			type: "kernel",
			slot,
			wasm: plan.kernel.wasm,
			js: plan.kernel.js,
			exportName: plan.exportName,
			specs: plan.specs
		};
		const answered = Promise.all(
			this._workers.map((worker): Promise<WorkerReply> => {
				try {
					worker.post(message);
				} catch (error) {
					// contract: WORKER-37
					return Promise.resolve({ type: "kernel", slot, error: String(error) });
				}
				return worker.expect("kernel", slot);
			})
		);
		const skipped = new Promise<readonly WorkerReply[]>((resolve) => {
			this._skipLoad = () => {
				resolve([]);
				// contract: WORKER-22
				void answered.then(() => this._freeSlots.push(slot));
			};
		});
		this._loading = plan;
		// contract: WORKER-21
		return Promise.race([answered, skipped]);
	}

	private async _park(): Promise<void> {
		this._state = "idle";
		const ctl = this._ctl;
		Atomics.store(ctl, CTL_KERNEL, JOB_YIELD);
		Atomics.store(ctl, CTL_EPOCH, ++this._epoch);
		Atomics.notify(ctl, CTL_EPOCH);
		await Promise.all(this._workers.map((worker) => worker.expect("yielded")));
	}

	private _resume(): void {
		if (this._state !== "idle") return;
		for (const worker of this._workers) worker.post({ type: "run" });
		this._state = "running";
	}

	/**
	 * Run one parallel system across the pool, or say no.
	 *
	 * Returns `false` when the kernel is not loaded yet, when the pool is not on
	 * the barrier, when an earlier pass timed out, or when the matched row count
	 * is below the system's threshold. The caller then runs the sequential body,
	 * which is the same answer.
	 *
	 * Throws `PARALLEL_KERNEL_FAILED` when a kernel throws, and when a worker
	 * misses the join inside `joinTimeoutMs`. The second case is a dead or hung
	 * worker, which reports nothing, so the pool fails the pass itself. No worker
	 * changes the world after that.
	 *
	 * Hot path. The host parks for the length of the pass, so no structural
	 * change can overlap it.
	 */
	public run(plan: ParallelPlan, ctx: SystemContext, deltaTime: number): boolean {
		if (!plan.ready || this._state !== "running") return false;
		// contract: BACKEND-2
		ctx.publishRowCounts();
		if (plan.query.entityCount < plan.minRows) return false;

		const ctl = this._ctl;
		const exclude = plan.exclude;
		const anyOf = plan.anyOf;
		Atomics.store(ctl, CTL_DONE, 0);
		Atomics.store(ctl, CTL_FAILED, 0);
		Atomics.store(ctl, CTL_NEXT_ROW, 0);
		for (let w = 0; w < COMPONENT_MASK_WORDS; w++) {
			ctl[CTL_INCLUDE + w] = plan.include[w] | 0;
			ctl[CTL_EXCLUDE + w] = exclude === null ? 0 : exclude[w] | 0;
			ctl[CTL_ANY_OF + w] = anyOf === null ? 0 : anyOf[w] | 0;
		}
		ctl[CTL_HAS_EXCLUDE] = exclude === null ? 0 : 1;
		ctl[CTL_HAS_ANY_OF] = anyOf === null ? 0 : 1;
		this._ctlF64[CTL_DT] = deltaTime;
		Atomics.store(ctl, CTL_KERNEL, plan.slot);
		// contract: WORKER-4
		Atomics.store(ctl, CTL_EPOCH, ++this._epoch);
		Atomics.notify(ctl, CTL_EPOCH);

		const expected = this._workers.length;
		// contract: WORKER-26
		const deadline = performance.now() + this._joinTimeoutMs;
		for (;;) {
			// contract: WORKER-1
			const done = Atomics.load(ctl, CTL_DONE);
			if (done === expected) break;
			const left = deadline - performance.now();
			if (left <= 0) {
				const danger = this._cutOff(plan);
				throw new ECSError(
					ECS_ERROR.PARALLEL_KERNEL_FAILED,
					`a worker did not reach the join of the kernel export '${plan.exportName}' within joinTimeoutMs of ${this._joinTimeoutMs}.${danger} The world holds whatever the pass wrote, and every later frame runs the sequential body. Detach the pool and fix the kernel.`
				);
			}
			Atomics.wait(ctl, CTL_DONE, done, left);
		}

		const failed = Atomics.load(ctl, CTL_FAILED);
		// contract: WORKER-38
		if (failed < 0) {
			throw new ECSError(
				ECS_ERROR.PARALLEL_KERNEL_FAILED,
				`the kernel export '${plan.exportName}' answered with a promise, and a kernel must not be async. The pass ends when the kernel returns, so nothing waits for the rest. Take async and await out of it.`
			);
		}
		if (failed !== 0) {
			throw new ECSError(
				ECS_ERROR.PARALLEL_KERNEL_FAILED,
				`worker ${failed - 1} threw inside the kernel export '${plan.exportName}'. The rows that it wrote before that stay written. Fix the kernel, or raise parallel.minRows to keep the system sequential.`
			);
		}
		return true;
	}

	// contract: WORKER-27
	private _cutOff(plan: ParallelPlan): string {
		// contract: WORKER-26
		this._state = "failed";
		void this._endThreads();
		if (this._waitForThreads(THREAD_END_MS)) return "";
		// contract: WORKER-29
		Atomics.or(this._ctl, CTL_MOVED, 1);
		try {
			this._world.leaveColumns(plan.query.archetypes as unknown as readonly Archetype[]);
			return "";
		} catch (error) {
			// contract: WORKER-31
			if (this._waitForThreads(this._joinTimeoutMs)) return "";
			return ` That worker may still write to the world, because its columns could not move: ${String(error).replace(/\.$/, "")}. Don't use this world until that thread has ended. In Node, workers.detach() waits for it.`;
		}
	}

	private _waitForThreads(ms: number): boolean {
		const sleep = new Int32Array(new SharedArrayBuffer(4));
		const deadline = performance.now() + ms;
		for (;;) {
			const ended = this._workers.map((worker) => worker.ended());
			if (ended.every((is) => is === true)) return true;
			if (ended.includes(undefined) || performance.now() >= deadline) return false;
			Atomics.wait(sleep, 0, 0, 1);
		}
	}

	private _endThreads(): Promise<unknown> {
		this._ending ??= Promise.all(this._workers.map((worker) => worker.terminate()));
		return this._ending;
	}

	/**
	 * Stop every worker and release the pool. Every call resolves when the last
	 * thread has ended.
	 *
	 * `terminate` ends a worker that is spinning inside a kernel, or that waits
	 * for a kernel module. A failed pool is never released back into the barrier,
	 * so no stop job is written for it.
	 */
	public detach(): Promise<void> {
		// contract: WORKER-17
		this._detaching ??= this._detach();
		return this._detaching;
	}

	private async _detach(): Promise<void> {
		const running = this._state === "running";
		this._state = "detached";
		this._pending.length = 0;
		if (running) {
			const ctl = this._ctl;
			Atomics.store(ctl, CTL_KERNEL, JOB_STOP);
			Atomics.store(ctl, CTL_EPOCH, ++this._epoch);
			Atomics.notify(ctl, CTL_EPOCH);
		}
		// contract: WORKER-17
		await this._endThreads();
		// contract: WORKER-23
		for (const plan of this._world.plans()) {
			plan.ready = false;
			plan.slot = -1;
		}
		this._world.released();
	}
}
