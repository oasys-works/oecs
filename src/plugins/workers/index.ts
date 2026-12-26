/***
 * The workers plugin, `@oasys/oecs/workers`. It adds `ecs.workers`.
 *
 * `ECSWorkers` is the route of the world. It keeps the plan of each parallel system,
 * which `plan.ts` builds, and owns the pool of `pool.ts`. The schedule in
 * `core/ecs/schedule.ts` asks the pool to run a plan.
 ***/

import { WorkerPool, type AttachWorkersOptions } from "./pool";
import {
	assertParallelConfig,
	assertParallelQuery,
	createParallelPlan,
	type ParallelPlan
} from "./plan";
import type {
	Plugin,
	PluginHost,
	PluginMemory,
	RouteControl,
	SystemRoutePlanner
} from "../../core/ecs/plugin";
import type { Archetype } from "../../core/ecs/archetype";
import type { ComponentDef } from "../../core/ecs/component";
import type { Query } from "../../core/ecs/query";
import type { SystemConfig } from "../../core/ecs/system";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";
import { DEV } from "../../dev_flag";

export { WorkerPool, DEFAULT_JOIN_TIMEOUT_MS } from "./pool";
export type { AttachWorkersOptions } from "./pool";

/**
 * Start, report and stop the one pool a world runs its parallel systems on.
 *
 * It is also what the world calls back into. `plan` runs at registration, for
 * every system, and claims the ones that declare `parallel`. `release` runs
 * when one of those is removed, and the dispose hook runs with the world. All
 * three are the plugin's half of the seam, not surface a caller uses.
 */
export class ECSWorkers implements SystemRoutePlanner {
	private readonly _memory: PluginMemory;
	private readonly _control: RouteControl;
	private readonly _resolveQuery: (defs: ComponentDef[]) => Query<any>;
	private readonly _fieldId: (def: ComponentDef<any>, field: string) => number;
	private readonly _plans: Set<ParallelPlan> = new Set();
	private _pool: WorkerPool | null = null;
	private _held: WorkerPool | null = null;
	private _disposed = false;
	private readonly _leaveColumns: (archetypes: readonly Archetype[]) => void;
	private readonly _warn: (message: string) => void;

	/** @internal */
	constructor(host: PluginHost) {
		const store = host.store;
		const world = host.world;
		this._resolveQuery = (defs) => world.query(...defs);
		this._fieldId = (def, field) => store.fieldIdOf(def, field);
		this._leaveColumns = (archetypes) => store.leaveColumns(archetypes);
		this._warn = (message) => store.warn(message);
		this._memory = host.memory;
		// contract: WORKER-16
		host.onDispose(() => {
			this._disposed = true;
			this.dispose();
			for (const plan of this._plans) this.release(plan);
		});
		this._control = host.installRoute(this);
	}

	/** The attached pool, or `null`. */
	public get pool(): WorkerPool | null {
		return this._pool;
	}

	/**
	 * Start a pool of workers and run this world's parallel systems on it.
	 *
	 * Each worker gets the store bytes, the store base and a control buffer, and
	 * loads the kernel of every parallel system already registered. The promise
	 * resolves when every worker is parked on the barrier with its kernels in
	 * hand. A system registered later runs `fn` until `pool.settled()` resolves.
	 *
	 * The world's backing must be `shared` or `wasm`, because a worker reads the
	 * bytes directly. The host must be able to block on `Atomics.wait`, which a
	 * browser main thread refuses. One pool per world, counted from this call. A
	 * `detach` or a `dispose` that comes before the promise resolves stops the
	 * start, and the promise rejects.
	 *
	 * The host parks on every pass, so a worker that dies would park it for the
	 * life of the process. `joinTimeoutMs` bounds that wait, fails the frame
	 * with `PARALLEL_KERNEL_FAILED`, and leaves every later frame on the
	 * sequential body until the caller detaches.
	 *
	 * Cold path. Call it once, outside any frame.
	 *
	 * @example
	 * const pool = await world.workers.attach({ count: 4 });
	 * // later
	 * await world.workers.detach();
	 */
	public async attach(options?: AttachWorkersOptions): Promise<WorkerPool> {
		if (this._disposed) throw worldDisposed();
		// contract: WORKER-17
		if (this._held !== null) {
			throw new ECSError(
				ECS_ERROR.WORKERS_ATTACHED,
				"workers.attach: this world already holds a pool. One pool per world, so await workers.detach() before you attach another."
			);
		}
		const store = this._memory.backing;
		if (store === null) {
			throw new ECSError(
				ECS_ERROR.WORKERS_NEED_SHARED_BACKING,
				`workers.attach: this world's backing is '${this._memory.backingSource}', and a worker cannot reach its bytes. Build the world with memory.backing "shared" or { wasm }.`
			);
		}
		const pool = WorkerPool.prepare(
			{
				store,
				storeBase: this._memory.storeBase,
				leaveColumns: this._leaveColumns,
				warn: this._warn,
				plans: () => this._plans,
				started: (pool) => {
					this._pool = pool;
					this._control.route(pool);
				},
				released: () => {
					// contract: WORKER-17
					this._held = null;
					this._pool = null;
					this._control.route(null);
				}
			},
			options
		);
		this._held = pool;
		try {
			await pool.start();
		} catch (error) {
			// contract: WORKER-18
			const stopped = (error as ECSError)?.category === ECS_ERROR.WORKERS_DETACHED;
			throw this._disposed && stopped ? worldDisposed() : error;
		}
		return pool;
	}

	/** Stop the workers and put every parallel system back on its `fn`. An
	 * `attach` that is still running rejects. Resolves when the last thread has
	 * ended, and at once on a world that holds no pool. */
	public async detach(): Promise<void> {
		await this._held?.detach();
	}

	/** @internal */
	public plan(config: SystemConfig): ParallelPlan | undefined {
		const parallel = config.parallel;
		if (parallel === undefined) return undefined;
		let query = parallel.query;
		if (query === undefined) {
			const group = config.queries?.[0];
			if (group === undefined) {
				throw new ECSError(
					ECS_ERROR.PARALLEL_ACCESS,
					`registerSystem: config${config.name ? ` '${config.name}'` : ""} declares 'parallel' with neither 'parallel.query' nor a first entry in 'queries'. A worker resolves the matched archetypes from a query, so one is required.`
				);
			}
			query = this._resolveQuery(group as ComponentDef[]);
		}
		// contract: WORKER-15
		assertParallelQuery(config, query);
		if (DEV) assertParallelConfig(config, query);
		const plan = createParallelPlan(parallel, query, this._fieldId);
		this._plans.add(plan);
		this._held?.register(plan);
		return plan;
	}

	/** @internal */
	public release(plan: ParallelPlan): void {
		// contract: WORKER-21
		this._plans.delete(plan);
		this._held?.release(plan);
	}

	/** @internal */
	public dispose(): void {
		void this._held?.detach();
	}
}

function worldDisposed(): ECSError {
	return new ECSError(
		ECS_ERROR.WORLD_DISPOSED,
		"workers.attach: this world is disposed, so it gets no pool. Make a new world with ECS.create."
	);
}

/** The world surface this plugin adds. */
export interface WorkersPlugin {
	readonly workers: ECSWorkers;
}

/** The workers plugin, for `ECS.create({ plugins: [workers()] })`. */
export function workers(): Plugin<WorkersPlugin> {
	return {
		name: "workers",
		install(host: PluginHost): WorkersPlugin {
			return { workers: new ECSWorkers(host) };
		}
	};
}
