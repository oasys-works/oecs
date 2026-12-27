/***
 * ECS. The world object that an application holds.
 *
 * It owns the parts of a world and joins them: `store.ts` holds the data,
 * `schedule.ts` runs the systems, `system_context.ts` is what a system receives,
 * and `query_cache.ts` keeps the queries. `ecs_options.ts` and `ecs_memory.ts` read
 * its options. A plugin adds its facade through the host of `plugin.ts`.
 *
 * The band at the end of the class holds the members that only pass a call on.
 ***/

import { Store, type Template, type TemplateOverrides } from "./store";
import type { FrameTraceSink } from "./frame_trace";
import type { ColumnStore } from "../store";
import { ECSResources, ECSSnapshots } from "./facades";
import type { Plugin, PluginHost, PluginMemory, PluginsOf, SystemRoutePlanner } from "./plugin";
import { Schedule } from "./schedule";
import type { Phase, PhaseConfig, SchedulePhase } from "./phase";
import type { Archetype, ArchetypeID } from "./archetype";
import { composeQuery, Query, QueryBuilder } from "./query";
import { assertDenseDef } from "./query_terms";
import { QueryCache, type QueryResolver } from "./query_cache";
import type { ArchetypeFilter } from "./query_terms";
import { SystemContext } from "./system_context";
import type { EntityID, StoredEntity, ReadonlyEntityIDArray } from "./entity";
import { entityNotAliveError } from "./entity";
import { componentLabel } from "./debug_names";
import {
	createCursor,
	createRef,
	rememberRow,
	type ComponentCursor,
	type ReadonlyComponentCursor,
	type ReadonlyComponentRef
} from "./ref";
import { sparseCursor } from "./system_context";
import type {
	ComponentDef,
	DenseComponentDef,
	SparseComponentDef,
	ComponentHandle,
	ComponentRegisterOptions,
	ComponentSchema,
	CompleteFieldValues,
	Bundle,
	BundleOrDef,
	StrictBundles,
	DefsOf
} from "./component";
import {
	bundleDef,
	bundleValues,
	isSparseDef,
	SPARSE_ID_BASE,
	type DenseOnly,
	type HasDense,
	type StorageKind
} from "./component";
import type { SparseComponentID } from "./sparse_store";
import type { RelationDef } from "./relation";
import {
	_INTERNAL_EMPTY_ACCESS,
	_assertQueriesDeclared,
	_assertSystemRunnable,
	_createBareSystemConfig,
	_createSystemDescriptor,
	_readSystemConfig,
	type SystemFn,
	type SystemConfig,
	type SystemDescriptor,
	type TypedSystemConfig,
	type DenseAccessDecl,
	type SpawnsAccessDecl,
	type RemovesAccessDecl,
	type TransitionsAccessDecl,
	type RelationsAccessDecl,
	type ResourcesAccessDecl
} from "./system";
import { accessCheck } from "./access_check";
import type { SystemEntry, SystemSet, SystemSetConfig } from "./system_set";
import { BitSet, type TypedArrayTag } from "../../type_primitives";
import { ECSError, ECS_ERROR } from "./utils/error";
import { pluginMissingError, pluginInstalledTwiceError } from "./utils/plugin_error";
import {
	DEFAULT_FIXED_TIMESTEP,
	DEFAULT_MAX_FIXED_STEPS,
	HASH_GOLDEN_RATIO,
	HASH_SECONDARY_PRIME
} from "./utils/constants";
import type { StoreLayoutListener } from "./store_layout_listener";
import type { ComputeBackend } from "./compute_backend";
import type { ColumnStoreRegionHandle } from "../store";
import { resolveECSMemory, type ResolvedECSMemory } from "./ecs_memory";
import type { SaveState } from "./saved_state";
import {
	ECS_OPTION_KEYS,
	assertTemplate,
	validateDeltaTime,
	validateFixedTimestep,
	validateMaxFixedSteps,
	type ECSOptions
} from "./ecs_options";
import { computeArchetypeClosure } from "./archetype_closure";
import {
	MISSING_EVENTS,
	MISSING_RELATIONS,
	MISSING_WORKERS,
	addPluginSurface,
	assertPluginSurface,
	missingObserve,
	missingTransact
} from "./plugin_slots";
import { DEV } from "../../dev_flag";

export type { ECSOptions };

export type Plugins = object;

export class ECS<C extends Plugins = object> implements QueryResolver {
	declare readonly __plugins?: C;

	/** Build a world with plugins installed.
	 *
	 * The returned type is the world intersected with the facades its plugins
	 * contribute, so `ECS.create({ plugins: [relations()] }).relations` type-checks
	 * and the same read on a bare `new ECS()` does not. Reach for `new ECS()`
	 * when the world needs none of the optional subsystems: that world does not
	 * carry their code.
	 *
	 * @example
	 * import { relations } from "@oasys/oecs/relations";
	 * const world = ECS.create({ plugins: [relations()] });
	 * world.relations.register();
	 */
	public static create<const P extends readonly Plugin<object>[]>(
		options?: ECSOptions & { readonly plugins?: P }
	): ECS<PluginsOf<P>> & PluginsOf<P> {
		const world = new ECS<PluginsOf<P>>(options);
		const plugins = options?.plugins;
		if (plugins !== undefined) {
			try {
				world._install(plugins as unknown as readonly Plugin<object>[]);
			} catch (error) {
				// contract: PLUGIN-12
				try {
					world.dispose();
				} catch {}
				throw error;
			}
		}
		return world as ECS<PluginsOf<P>> & PluginsOf<P>;
	}

	private _install(plugins: readonly Plugin<object>[]): void {
		const installed = new Set<string>();
		for (let i = 0; i < plugins.length; i++) {
			const plugin = plugins[i];
			// contract: PLUGIN-1
			const requires = plugin.requires;
			if (requires !== undefined) {
				for (let r = 0; r < requires.length; r++) {
					if (!installed.has(requires[r]))
						throw pluginMissingError(requires[r], `${plugin.name} plugin`);
				}
			}
			// contract: PLUGIN-1
			if (installed.has(plugin.name)) throw pluginInstalledTwiceError(plugin.name);
			installed.add(plugin.name);
			const surface = plugin.install(this._pluginHost());
			// contract: PLUGIN-3
			if (DEV) assertPluginSurface(this, plugin.name, surface);
			addPluginSurface(this, surface);
		}
	}

	private _pluginHost(): PluginHost {
		return {
			store: this._store,
			changes: this._store,
			world: this,
			context: this._ctx,
			onSettle: (fn) => {
				this._settleHooks.push(fn);
			},
			onPrewarm: (fn) => {
				this._prewarmSources.push(fn);
			},
			onDispose: (fn) => {
				this._disposeHooks.push(fn);
			},
			memory: this._pluginMemory(),
			installRoute: (planner) => {
				// contract: PLUGIN-5
				if (this._routePlanner !== null) throw pluginInstalledTwiceError("route");
				this._routePlanner = planner;
				const schedule = this._schedule;
				return { route: (dispatch) => schedule.setRoute(dispatch) };
			},
			registerStorage: (provider) => this._store.registerStorage(provider)
		};
	}

	private _pluginMemory(): PluginMemory {
		const memory = this._memory;
		const store = this._store;
		return {
			get backing(): SharedArrayBuffer | WebAssembly.Memory | null {
				// contract: PLUGIN-6
				if (memory.wasmMemory !== null) return memory.wasmMemory;
				const buffer = store.columnStore.buffer;
				// contract: MEMORY-7, PLUGIN-6
				const hasShared = typeof SharedArrayBuffer !== "undefined";
				return hasShared && buffer instanceof SharedArrayBuffer ? buffer : null;
			},
			backingSource: memory.source,
			storeBase: memory.storeBase
		};
	}

	private readonly _store: Store;
	private readonly _schedule: Schedule;
	private readonly _ctx: SystemContext;
	private readonly _prewarmSources: (() => readonly SystemDescriptor[])[] = [];
	private readonly _disposeHooks: (() => void)[] = [];
	private readonly _settleHooks: ((run: number) => void)[] = [];

	/** World resources, to register, get, set, remove and test. See
	 * `ECSResources`. */
	public readonly resources: ECSResources;
	/** Determinism: `stateHash()` and the `deterministic` flag, both properties
	 * of the world itself. Capture and restore are not here. They arrive with
	 * the snapshot plugin, which replaces this with a widened facade, so a
	 * world that never installs it carries no serialization code. */
	public readonly snapshots: ECSSnapshots;

	private readonly _systems: Set<SystemDescriptor> = new Set();
	private _nextSystemId = 0;

	private _updating = false;
	private _started = false;
	private _updateEndTick = 0;
	private _disposed = false;

	private _fixedTimestep: number;
	private _maxFixedSteps: number;

	private readonly _scratchMask: BitSet = new BitSet();

	private _nextQueryIdCounter: number = 0;
	/** @internal */
	public readonly caches: QueryCache = new QueryCache();

	private _layoutSubscribers: readonly { listener: StoreLayoutListener | null }[] = [];

	private _backend: ComputeBackend | null = null;

	private _routePlanner: SystemRoutePlanner | null = null;

	private readonly _memory: ResolvedECSMemory;

	/** What `ECSOptions.memory` resolved to: backing allocator kind,
	 * column capacity, entity-index reservation, byte cap, and a
	 * human-readable derivation trace. Diagnostics surface, log it when
	 * sizing questions come up instead of reverse-engineering the SAB. */
	public get memoryPlan(): ResolvedECSMemory {
		return this._memory;
	}

	/** The backing `WebAssembly.Memory` when `memory.wasm` was used (both
	 * bring-your-own and engine-constructed), else `null`. A consumer hands
	 * this to its WASM `ComputeBackend` so the module and the live columns
	 * share the same bytes. */
	public get wasmMemory(): WebAssembly.Memory | null {
		return this._memory.wasmMemory;
	}

	constructor(options?: ECSOptions) {
		const hasOwn = Object.prototype.hasOwnProperty;
		// contract: MEMORY-10
		if (
			options !== undefined &&
			(hasOwn.call(options, "initial_capacity") || hasOwn.call(options, "buffer_allocator"))
		) {
			throw new ECSError(
				ECS_ERROR.INVALID_MEMORY_OPTIONS,
				"ECSOptions.initial_capacity and buffer_allocator were replaced by ECSOptions.memory. " +
					"Pass initial_capacity as memory.columnCapacity (or memory.budget), " +
					"and buffer_allocator as memory.wasm (WASM-backed) or memory.allocator (custom in-place)"
			);
		}
		// contract: WORLD-7
		if (DEV && options !== undefined) {
			for (const key of Object.keys(options)) {
				if (!ECS_OPTION_KEYS.has(key)) {
					(options.onWarn ?? console.warn)(
						`ECSOptions: unknown option '${key}' ignored, known options: ${[...ECS_OPTION_KEYS].join(", ")}`
					);
				}
			}
		}
		const memory: ResolvedECSMemory = resolveECSMemory(options?.memory);
		this._memory = memory;
		this._store = new Store({
			initialCapacity: memory.columnCapacity,
			columnShare: memory.columnShare,
			bufferAllocator: memory.allocator,
			entityIndexCapacity: memory.entityIndexCapacity,
			capContext: {
				capBytes: memory.capBytes,
				intentLabel: memory.intentLabel,
				budgetEntities: memory.budgetEntities
			},
			storeBase: memory.storeBase,
			// contract: BACKEND-4
			onBufferReplaced: () => {
				const subs = this._layoutSubscribers;
				for (let i = 0; i < subs.length; i++) {
					subs[i].listener?.setLayout(memory.storeBase);
				}
			},
			regions: options?.regions,
			bindingsRegionBytes: options?.bindingsRegionBytes,
			deterministic: options?.deterministic,
			onWarn: options?.onWarn
		});
		this._schedule = new Schedule(options?.onWarn);
		this.resources = new ECSResources(this._store);
		this.snapshots = new ECSSnapshots(this._store);
		const slots = this as unknown as Record<string, unknown>;
		// contract: PLUGIN-4
		slots.relations = MISSING_RELATIONS;
		slots.events = MISSING_EVENTS;
		slots.observe = missingObserve;
		slots.transact = missingTransact;
		slots.workers = MISSING_WORKERS;
		this._ctx = new SystemContext(this._store);

		// contract: SYSTEM-14
		this._store.onTransact(() => this._schedule.saveRunTicks());
		// contract: SYSTEM-15
		this._store.eventReaders.systems = () => this._schedule.eventPositions();
		// contract: CHANGE-5
		this._store.onTransact(() => {
			const { lastRunTick } = this._ctx;
			const updateEndTick = this._updateEndTick;
			return () => {
				this._ctx.lastRunTick = lastRunTick;
				this._updateEndTick = updateEndTick;
			};
		});
		// contract: RESOURCE-2
		this._store.onTransact(() => this._store.resources.save());

		this._fixedTimestep = validateFixedTimestep(options?.fixedTimestep ?? DEFAULT_FIXED_TIMESTEP);
		this._maxFixedSteps = validateMaxFixedSteps(options?.maxFixedSteps ?? DEFAULT_MAX_FIXED_STEPS);
	}

	/** Batch variant of `regionHandle` for hosts wiring several consumer
	 * regions at startup: returns the handles in argument order, never null,
	 * throws one `REGION_NOT_DECLARED` naming every missing region id instead
	 * of a null-guard per region. Same staleness rule as `regionHandle`:
	 * re-fetch after a SAB grow. */
	public regionHandles(...regionIds: number[]): ColumnStoreRegionHandle[] {
		const out: ColumnStoreRegionHandle[] = new Array(regionIds.length);
		let missing: number[] | null = null;
		for (let i = 0; i < regionIds.length; i++) {
			const handle = this._store.regionHandle(regionIds[i]);
			if (handle === null) (missing ??= []).push(regionIds[i]);
			else out[i] = handle;
		}
		if (missing !== null) {
			throw new ECSError(
				ECS_ERROR.REGION_NOT_DECLARED,
				`regionHandles: region ids [${missing.join(", ")}] are not declared. Pass them in ECSOptions.regions`
			);
		}
		return out;
	}

	/** Subscribe to store-layout publications. `listener.setLayout(storeBase)`
	 * is called immediately to seed the initial layout, then again after every
	 * grow and extend (the `view_stamp` republish protocol). The argument is the
	 * byte offset of the header inside the backing, and every offset the
	 * listener then reads from the bytes is relative to it. Returns an
	 * unsubscribe function.
	 *
	 * The engine has no concept of what subscribes. It publishes SAB layouts
	 * and walks away. A consumer subscribes whatever wrapper it owns (a compute
	 * backend, a Worker proxy, a debug recorder) and drives it from its own
	 * code. A `ComputeBackend` is subscribed automatically by `attachBackend`,
	 * so most consumers call that rather than this directly. */
	// contract: BACKEND-4
	public subscribeLayout(listener: StoreLayoutListener): () => void {
		const entry: { listener: StoreLayoutListener | null } = { listener };
		this._layoutSubscribers = [...this._layoutSubscribers, entry];
		listener.setLayout(this._memory.storeBase);
		return () => {
			entry.listener = null;
			this._layoutSubscribers = this._layoutSubscribers.filter((each) => each !== entry);
		};
	}

	/** Attach an opt-in compute backend. Default is none: a bare `ECS`
	 * runs pure-TS systems and the schedule's dispatch is byte-for-byte the
	 * no-backend path. Once attached, a scheduled system carrying a
	 * `backendHandle` (its `SystemConfig`) is executed via `backend.run(handle)`
	 * instead of its `fn` closure. Systems without a handle are unaffected.
	 *
	 * The backend is also subscribed as a SAB-layout listener (seeded now, then
	 * republished on every grow), folding in the `subscribeLayout` seam.
	 * Returns a detach function that unsubscribes the layout listener and reverts
	 * the schedule to the pure-TS path.
	 *
	 * One backend per ECS: attaching while one is already attached throws in
	 * `DEV` (detach first). The engine never inspects the backend beyond
	 * `setLayout` and `run`. It carries no game vocabulary. */
	public attachBackend(backend: ComputeBackend): () => void {
		if (DEV && this._backend !== null) {
			throw new ECSError(
				ECS_ERROR.BACKEND_ALREADY_ATTACHED,
				"a ComputeBackend is already attached to this world. Detach it before attaching another, because a world holds one backend"
			);
		}
		this._backend = backend;
		this._schedule.setBackend(backend);
		// contract: BACKEND-4
		const unsubscribeLayout = this.subscribeLayout(backend);
		return () => {
			unsubscribeLayout();
			// contract: BACKEND-5
			if (this._backend === backend) {
				this._backend = null;
				this._schedule.setBackend(null);
			}
		};
	}

	public get fixedTimestep(): number {
		return this._fixedTimestep;
	}

	/** The length of a fixed step in seconds. A new length keeps the part of a
	 * step that waits, so `fixedAlpha` stays. */
	public set fixedTimestep(value: number) {
		// contract: WORLD-8
		const step = validateFixedTimestep(value);
		const clock = this._store.frameClock;
		clock.accumulator = (clock.accumulator / this._fixedTimestep) * step;
		this._fixedTimestep = step;
	}

	public get fixedAlpha(): number {
		return this._store.frameClock.accumulator / this._fixedTimestep;
	}

	/** Attach (or detach with `null`) a per-world frame-trace sink:
	 * the engine then fires structured `FrameTraceSink` events at each system,
	 * flush, command, observer firing, and event during `update()`, so a consumer
	 * can reconstruct exactly what travelled through the ECS each frame. The sink
	 * also receives a `phaseBoundary(phase)` at each phase's post-flush settle
	 * point, the safe seam to read `stateHash()` between phases of one frame and
	 * bisect a divergence to the exact phase. The seam is
	 * `DEV`-gated end to end, in a production build this setter keeps an empty
	 * body and the world never retains a sink. The sink only observes. It does not
	 * perturb `stateHash`, ordering, or any behaviour. */
	public setTrace(sink: FrameTraceSink | null): void {
		if (DEV) this._store.trace = sink;
	}

	/**
	 * Register a component and get back its typed handle. Record syntax
	 * gives per-field type control. The array shorthand types every field the
	 * same (default `"f64"`, rejected on a `{ deterministic: true }` world,
	 * pass an explicit integer type there). An empty schema `{}` is a
	 * tag. `opts.name` labels dev-mode diagnostics (`'Pos' (component 5)`
	 * instead of `component 5`), diagnostic only, no behavioural effect.
	 *
	 * The handle is *callable*: `Pos({ x: 1 })` mints a `Bundle` for the
	 * attach surfaces (`spawnBundle`, `ctx.commands.spawn`, `addComponent`).
	 *
	 * @example
	 * const Pos = ecs.registerComponent({ x: "f64", y: "f64" });
	 * const Hp = ecs.registerComponent(["current", "max"], "i32");
	 * const Frozen = ecs.registerComponent({}, { name: "Frozen" }); // tag
	 * const Cooldown = ecs.registerComponent({ until: "f64" }, { storage: "sparse" });
	 * ecs.getField(e, Pos, "x"); // field names and types flow from the schema
	 */
	public registerComponent<S extends Record<string, TypedArrayTag>>(
		schema: S,
		opts: ComponentRegisterOptions<"sparse"> & { readonly storage: "sparse" }
	): SparseComponentDef<S>;
	public registerComponent<S extends Record<string, TypedArrayTag>>(
		schema: S,
		opts?: ComponentRegisterOptions<"dense">
	): DenseComponentDef<S>;
	public registerComponent<const F extends readonly string[]>(
		fields: F,
		opts: ComponentRegisterOptions<"sparse"> & { readonly storage: "sparse" }
	): SparseComponentDef<{ readonly [K in F[number]]: "f64" }>;
	public registerComponent<const F extends readonly string[], T extends TypedArrayTag>(
		fields: F,
		type: T,
		opts: ComponentRegisterOptions<"sparse"> & { readonly storage: "sparse" }
	): SparseComponentDef<{ readonly [K in F[number]]: T }>;
	public registerComponent<const F extends readonly string[], T extends TypedArrayTag = "f64">(
		fields: F,
		type?: T,
		opts?: ComponentRegisterOptions<"dense">
	): DenseComponentDef<{ readonly [K in F[number]]: T }>;
	public registerComponent(
		schemaOrFields: Record<string, TypedArrayTag> | readonly string[],
		typeOrOpts?: TypedArrayTag | ComponentRegisterOptions,
		opts?: ComponentRegisterOptions
	): ComponentDef<any> {
		const o = typeof typeOrOpts === "object" ? typeOrOpts : opts;
		let schema = schemaOrFields as Record<string, TypedArrayTag>;
		if (Array.isArray(schemaOrFields)) {
			const t = typeof typeOrOpts === "string" ? typeOrOpts : "f64";
			// contract: COMP-8
			schema = Object.create(null) as Record<string, TypedArrayTag>;
			for (const field of schemaOrFields) schema[field] = t;
		}
		return o?.storage === "sparse"
			? this._store.registerSparseComponent(schema, o.name)
			: this._store.registerComponent(schema, o?.name);
	}

	public registerTag(
		opts: ComponentRegisterOptions<"sparse"> & { readonly storage: "sparse" }
	): SparseComponentDef<Record<string, never>>;
	public registerTag(
		opts?: ComponentRegisterOptions<"dense">
	): DenseComponentDef<Record<string, never>>;
	public registerTag(opts?: ComponentRegisterOptions): ComponentDef<any> {
		return this.registerComponent({}, opts as ComponentRegisterOptions<"dense">);
	}

	/**
	 * Spawn an entity, immediately. Bare `spawn()` creates an empty entity,
	 * attach components afterward. `spawn(template, overrides?)` lands
	 * directly in the template's archetype with zero archetype transitions,
	 * applying optional flat per-field overrides on top of the template
	 * defaults. Inside a system use `ctx.commands.spawn(...)` instead.
	 *
	 * `spawn` takes a template. It does not take a component definition, and it
	 * does not take a bundle. For components with no template, use `spawnBundle`.
	 *
	 * @example
	 * const e = ecs.spawn();
	 * ecs.addComponent(e, Pos, { x: 0, y: 0 });
	 *
	 * // Build a template from callable bundles.
	 * const Bullet = ecs.template(Pos({ x: 0, y: 0 }), Vel({ vx: 1, vy: 0 }));
	 * const b = ecs.spawn(Bullet, { x: 5 }); // override a template default
	 *
	 * // One entity, components given directly, no template.
	 * const c = ecs.spawnBundle(Pos({ x: 0, y: 0 }), Vel({ vx: 1, vy: 0 }));
	 */
	public spawn(): EntityID;
	public spawn<Defs extends readonly ComponentDef[]>(
		template: Template<Defs>,
		overrides?: TemplateOverrides<Defs>
	): EntityID;
	public spawn<Defs extends readonly ComponentDef[]>(
		template?: Template<Defs>,
		overrides?: TemplateOverrides<Defs>
	): EntityID {
		if (DEV) {
			this._assertOutsideSystem("spawn", "ctx.commands.spawn (deferred to the phase flush)");
			if (template !== undefined) assertTemplate(template, "spawn");
		}
		if (template === undefined) return this._store.createEntity();
		if (template.sparse !== null) return this._store.spawnSparse(template, overrides);
		return this._store.spawn(template, overrides);
	}

	/**
	 * Spawn an entity from varargs bundles, the immediate
	 * host-side analog of `ctx.commands.spawn`, and the same callable-bundle
	 * grammar as `addComponents` and `template`. `ecs.spawnBundle(Pos({x,y}),
	 * Vel({vx:1}), IsEnemy)` collapses the attach shapes into one. Each item is
	 * checked against its own def's schema (`StrictBundles`). Bundles are applied
	 * immediately, in one insertion into the last archetype.
	 *
	 * Immediate, inside a system use the deferred `ctx.commands.spawn(...)`
	 * (calling this from a system body throws in DEV). Note the redirect trades
	 * timing: `commands.spawn` returns the id now but defers the attaches to the
	 * phase flush, so the entity sits in its empty and partial archetype until then,
	 * unlike `spawnBundle`'s immediate, fully-populated archetype.
	 */
	public spawnBundle<Items extends readonly BundleOrDef[]>(
		...items: StrictBundles<Items>
	): EntityID {
		if (DEV)
			this._assertOutsideSystem("spawnBundle", "ctx.commands.spawn (deferred to the phase flush)");
		if (DEV)
			for (let i = 0; i < items.length; i++)
				accessCheck.assertAdd(bundleDef(items[i] as BundleOrDef));
		const store = this._store;
		let arch: Archetype | null = null;
		for (let i = 0; i < items.length; i++) {
			arch = store.nextArchetype(arch, bundleDef(items[i] as BundleOrDef));
			if (arch !== null) continue;
			// contract: COMP-2
			const plain: BundleOrDef[] = [];
			for (let n = 0; n < items.length; n++) {
				const item = items[n] as BundleOrDef;
				const def = bundleDef(item);
				plain.push({ def, values: store.readValues(def, bundleValues(item)) });
			}
			store.plantBundle(plain);
			return this.spawnBundle(...plain);
		}
		// contract: COMP-2
		const staged = store.stageBundle(arch);
		for (let i = 0; i < items.length; i++) {
			const item = items[i] as BundleOrDef;
			store.stageBundleValues(arch, staged, bundleDef(item), bundleValues(item));
		}
		const e = store.commitBundle(arch, staged);
		for (let i = 0; i < items.length; i++) {
			const def = bundleDef(items[i] as BundleOrDef);
			if (isSparseDef(def)) store.commitSparse(e, def);
		}
		return e;
	}

	/** Bulk-spawn `count` entities from `template`, optionally applying one
	 * shared `overrides` object to every spawned row (same typed keys as
	 * `spawn`). Field writes are O(columns) (one `TypedArray.fill` per
	 * column), not O(count×columns). Returns the new ids in spawn order.
	 * Immediate, inside a system use `ctx.commands.spawn` per entity (calling
	 * this from a system body throws in DEV). */
	public spawnMany<Defs extends readonly ComponentDef[]>(
		template: Template<Defs>,
		count: number,
		overrides?: TemplateOverrides<Defs>
	): EntityID[] {
		if (DEV) {
			this._assertOutsideSystem("spawnMany", "ctx.commands.spawn (deferred to the phase flush)");
			assertTemplate(template, "spawnMany");
		}
		return this._store.spawnMany(template, count, overrides);
	}

	// contract: WORLD-1
	private _assertOutsideSystem(op: string, alternative: string): void {
		this._assertNotDisposed(op);
		if (this._updating && accessCheck.current() !== null) {
			const desc = accessCheck.current()!;
			const name = desc.name ?? `system_${desc.id}`;
			throw new ECSError(
				ECS_ERROR.ACCESS_UNDECLARED,
				`ecs.${op} was called from inside system '${name}'. The host ${op} is immediate, unsafe mid-iteration, and invisible to observers. Use ${alternative} instead`,
				{ op }
			);
		}
	}

	private _assertNotDisposed(op: string): void {
		if (this._disposed) {
			throw new ECSError(
				ECS_ERROR.WORLD_DISPOSED,
				`ecs.${op} was called after ecs.dispose(). Make a new world with ECS.create`,
				{ op }
			);
		}
	}

	/** Immediately destroy an entity, `ecs.despawn(e); ecs.isAlive(e)` is
	 *  `false` on the next line, matching the immediacy of every other host
	 *  facade mutation. Inside a system the buffered path is
	 *  `ctx.commands.despawn`, applied at the phase flush. A call from a system
	 *  body throws in DEV, because an immediate destroy mid-iteration can
	 *  invalidate rows the running query is walking. */
	public despawn(entityId: EntityID): this {
		if (DEV)
			this._assertOutsideSystem("despawn", "ctx.commands.despawn (deferred to the phase flush)");
		this._store.destroyEntity(entityId);
		return this;
	}

	/** Disable `entityId` (idempotent). Excluded from default queries until re-enabled. */
	public disable(entityId: EntityID): this {
		if (DEV)
			this._assertOutsideSystem("disable", "ctx.commands.disable (deferred to the phase flush)");
		this._store.disableEntity(entityId);
		return this;
	}

	/** Re-enable a disabled `entityId` (idempotent). */
	public enable(entityId: EntityID): this {
		if (DEV)
			this._assertOutsideSystem("enable", "ctx.commands.enable (deferred to the phase flush)");
		this._store.enableEntity(entityId);
		return this;
	}

	/**
	 * Attach a component to an entity, immediately (inside a system, use the
	 * deferred `ctx.commands.add`). Three shapes: a bare def attaches a tag. A
	 * bundle (`Pos({ x: 1 })`) zero-fills omitted fields. The explicit
	 * `(e, def, values)` form demands every field, so a typo'd or missing
	 * field is a compile error.
	 *
	 * @example
	 * ecs.addComponent(e, Frozen);                 // tag
	 * ecs.addComponent(e, Pos({ x: 1 }));          // bundle, y zero-fills
	 * ecs.addComponent(e, Pos, { x: 1, y: 2 });    // complete values
	 */
	public addComponent(entityId: EntityID, def: ComponentDef<Record<string, never>>): this;
	public addComponent<S extends ComponentSchema>(entityId: EntityID, bundle: Bundle<S>): this;
	public addComponent<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		values: CompleteFieldValues<S>
	): this;
	public addComponent(
		entityId: EntityID,
		item: BundleOrDef,
		values?: Record<string, number>
	): this {
		const def = bundleDef(item);
		if (DEV) {
			this._assertOutsideSystem("addComponent", "ctx.commands.add (deferred to the phase flush)");
			accessCheck.assertAdd(def);
		}
		if (isSparseDef(def)) this._store.addSparse(entityId, def, values ?? bundleValues(item));
		else this._store.addComponent(entityId, def, values ?? bundleValues(item));
		return this;
	}

	/** Batch-attach several components in one archetype transition. Takes the
	 * same callable-bundle varargs as `spawnBundle`, `world.addComponents(e,
	 * Pos({ x, y }), Vel({ vx }), Frozen)`, each item checked against its own
	 * def's schema (a misspelled or cross-component field is a compile error,
	 * and a tag refuses values). Omitted fields zero-fill. */
	public addComponents<Items extends readonly BundleOrDef[]>(
		entityId: EntityID,
		...items: StrictBundles<Items>
	): this {
		const entries: { def: ComponentDef; values: Readonly<Record<string, number>> }[] = [];
		for (let i = 0; i < items.length; i++) {
			const item = items[i] as BundleOrDef;
			entries.push({ def: bundleDef(item), values: bundleValues(item) });
		}
		if (DEV) {
			this._assertOutsideSystem("addComponents", "ctx.commands.add (deferred to the phase flush)");
			for (let i = 0; i < entries.length; i++) accessCheck.assertAdd(entries[i].def);
		}
		this._store.addComponents(entityId, entries);
		return this;
	}

	public removeComponent(entityId: EntityID, def: ComponentDef): this {
		if (DEV) {
			this._assertOutsideSystem(
				"removeComponent",
				"ctx.commands.remove (deferred to the phase flush)"
			);
			accessCheck.assertRemove(def);
		}
		if (isSparseDef(def)) this._store.removeSparse(entityId, def);
		else this._store.removeComponent(entityId, def);
		return this;
	}

	/** Detach several components in one archetype transition, the varargs
	 * mirror of `addComponents` (bare defs, removing needs no values). */
	public removeComponents(entityId: EntityID, ...defs: ComponentDef[]): this {
		if (DEV) {
			this._assertOutsideSystem(
				"removeComponents",
				"ctx.commands.remove (deferred to the phase flush)"
			);
			for (let i = 0; i < defs.length; i++) accessCheck.assertRemove(defs[i]);
		}
		this._store.removeComponents(entityId, defs);
		return this;
	}

	/**
	 * Bulk add a component to all entities in the given archetype.
	 * O(columns) via TypedArray.set() instead of O(N×columns).
	 *
	 * Takes an `ArchetypeID` (from `ArchetypeView.id`) rather than a concrete
	 * `Archetype`, the concrete type is internal.
	 */
	public batchAddComponent(src: ArchetypeID, def: DenseComponentDef<Record<string, never>>): this;
	public batchAddComponent<S extends ComponentSchema>(
		src: ArchetypeID,
		def: DenseComponentDef<S>,
		values: CompleteFieldValues<S>
	): this;
	public batchAddComponent(
		src: ArchetypeID,
		def: ComponentDef,
		values?: Record<string, number>
	): this {
		if (DEV) {
			this._assertOutsideSystem(
				"batchAddComponent",
				"ctx.commands.add per entity, or the batch after update() returns"
			);
			accessCheck.assertAdd(def);
			assertDenseDef(def, "batchAddComponent");
		}
		this._store.batchAddComponent(src, def, values);
		return this;
	}

	/**
	 * Bulk remove a component from all entities in the given archetype.
	 * O(columns) via TypedArray.set() instead of O(N×columns).
	 *
	 * Takes an `ArchetypeID`, from `ArchetypeView.id`. See `batchAddComponent`.
	 */
	public batchRemoveComponent(src: ArchetypeID, def: DenseComponentDef): this {
		if (DEV) {
			this._assertOutsideSystem(
				"batchRemoveComponent",
				"ctx.commands.remove per entity, or the batch after update() returns"
			);
			accessCheck.assertRemove(def);
			assertDenseDef(def, "batchRemoveComponent");
		}
		this._store.batchRemoveComponent(src, def);
		return this;
	}

	public getField<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		field: string & keyof S
	): number {
		if (DEV) {
			accessCheck.assertRead(def);
			if (!this._store.isAlive(entityId))
				throw entityNotAliveError("getField", entityId, componentLabel(def));
		}
		const id = def.id;
		if (id >= SPARSE_ID_BASE)
			return this._store.getSparseField(entityId, def as SparseComponentDef, field);
		// contract: ENTITY-12
		const arch = this._store.resolveLiveEntity("getField", entityId);
		return arch.readField(this._store.resolvedRow, id, field);
	}

	/** Host-side parity with `SystemContext.refRead`: a
	 * read-only whole-component view for tooling and tests, instead of reading
	 * field-by-field. Same advisory-`readonly` semantics as the ctx variant,
	 * and no `_changedTick` bump. Dev-throws on a dead entity, or when the entity
	 * doesn't hold the component (tags included, no fields, nothing to ref).
	 *
	 * **Staleness:** unlike ctx refs (protected by deferred structural changes
	 * until the phase flush), host-side structural mutations apply immediately,
	 * any `addComponent`, `removeComponent` and `despawn` after creating the ref can
	 * row-swap so the old ref silently reads *another entity's* data. The ref is
	 * only valid until the next structural mutation. Treat it as an immediate
	 * single-expression read and re-create it after any structural change. */
	public refRead<S extends ComponentSchema, K extends StorageKind>(
		def: ComponentDef<S, K> & DenseOnly<ComponentDef<any, K>>,
		entityId: EntityID
	): ReadonlyComponentRef<S> {
		if (DEV) {
			assertDenseDef(def, "refRead");
			accessCheck.assertRead(def);
			if (!this._store.isAlive(entityId))
				throw entityNotAliveError("refRead", entityId, componentLabel(def));
		}
		const arch = this._store.resolveEntity(entityId);
		const row = this._store.resolvedRow;
		if (DEV && arch.accessorColumns[def.id] === undefined)
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				`refRead: ${componentLabel(def)} has no columns in this archetype, the entity doesn't hold it, or it is a tag (no fields to ref)`,
				{ component: def.id, entity: entityId }
			);
		const ref = createRef<S>(arch.accessorColumns[def.id]!, row);
		// contract: REF-3
		if (DEV) rememberRow(ref, this._store, entityId, arch.id);
		return ref;
	}

	/**
	 * A re-pointable single-entity cursor over `def`, the by-id sweep accessor.
	 *
	 * `refRead` resolves an entity one time, and each field after that is almost
	 * free. But it allocates one accessor for each entity. That allocation is the
	 * largest part of the cost of a read of one field by id, because to make an
	 * accessor and to read through it costs much more than to move an accessor
	 * that exists. In a loop over a list of entities, the allocation is not
	 * necessary: the code discards each accessor, and it then makes an equal
	 * accessor for the next entity. You make a cursor one time, and you then
	 * move it again:
	 *
	 *   const p = ecs.cursor(Pos);
	 *   for (let i = 0; i < ids.length; i++) {
	 *     p.at(ids[i]);
	 *     p.x += p.y
	 *   }
	 *
	 * Reach for it when you touch many entities by id. Reach for `refRead` or
	 * `ref` for a single entity, and for `forEachColumns` whenever a query can express
	 * the set. A column walk resolves nothing for each row, so it stays quicker
	 * than a cursor, a cursor removes the allocation, not the resolution.
	 *
	 * A sparse component has no row to resolve, so its cursor is the fastest read
	 * by id. In production `at()` does not test membership: test `hasComponent`
	 * first when the component can be absent.
	 *
	 * Mutable, every `at()` stamps the component's change tick, like `ctx.ref`.
	 * See `cursorRead` for the read-only variant.
	 *
	 * **Staleness:** safer than a held ref, because `at()` re-resolves the
	 * archetype and row each time, a structural mutation between two `at()` calls
	 * cannot make it read the wrong entity. Only the window between one `at()` and
	 * the field accesses following it must be free of structural mutation.
	 */
	public cursor<S extends ComponentSchema>(def: ComponentDef<S>): ComponentCursor<S> {
		if (DEV) accessCheck.assertWrite(def);
		if (isSparseDef(def)) return sparseCursor<S>(this._store, def, true);
		return createCursor<S>(
			this._store.componentFieldNames(def),
			this._store.cursorBinder(def, true)
		);
	}

	/** Read-only {@link cursor}: no change-tick stamp on `at()`. Advisory only,
	 * same caveat as `refRead` (the setters exist on the shared prototype). */
	public cursorRead<S extends ComponentSchema>(def: ComponentDef<S>): ReadonlyComponentCursor<S> {
		if (DEV) accessCheck.assertRead(def);
		if (isSparseDef(def)) return sparseCursor<S>(this._store, def, false);
		return createCursor<S>(
			this._store.componentFieldNames(def),
			this._store.cursorBinder(def, false)
		) as ReadonlyComponentCursor<S>;
	}

	/** Total sibling of {@link getField}: `undefined` when the
	 * entity is dead or doesn't hold the component, instead of a throw. The safe way to probe-and-read in one call:
	 * `ecs.tryGetField(e, Health, "current") ?? 0`. */
	public tryGetField<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		field: string & keyof S
	): number | undefined {
		if (DEV) {
			accessCheck.assertRead(def);
			if (!this._store.isAlive(entityId)) return undefined;
		}
		if (isSparseDef(def))
			return this._store.hasSparse(entityId, def)
				? this._store.getSparseField(entityId, def, field)
				: undefined;
		// contract: ENTITY-12
		if (!this._store.hasComponent(entityId, def)) return undefined;
		const arch = this._store.resolveEntity(entityId);
		return arch.readField(this._store.resolvedRow, def.id, field);
	}

	public setField<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		field: string & keyof S,
		value: number
	): void {
		if (DEV) {
			if (!this._store.isAlive(entityId))
				throw entityNotAliveError("setField", entityId, componentLabel(def));
		}
		if (isSparseDef(def)) {
			if (DEV) accessCheck.assertWrite(def);
			this._store.setSparseField(entityId, def, field, value);
			return;
		}
		// contract: ENTITY-12
		const arch = this._store.resolveLiveEntity("setField", entityId);
		const row = this._store.resolvedRow;
		const col = arch.getColumnMut(def, field, this._store.changeTick);
		col[row] = value;
		if (this._store.anyDirtyTracked) this._store.noteSet(def.id as number, arch, row, entityId);
	}

	/** Read-modify-write one field: `updateField(e, Gold, "value", v => v - cost)`
	 * is the one-line form of the `getField` → compute → `setField` round trip.
	 * Returns the stored value. Same access-check and observer semantics as the
	 * two calls it composes. */
	public updateField<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		field: string & keyof S,
		fn: (current: number) => number
	): number {
		this.setField(entityId, def, field, fn(this.getField(entityId, def, field)));
		// contract: COMP-10
		return this.getField(entityId, def, field);
	}

	/**
	 * Get the live, cached query matching entities that have **all** of
	 * `defs`. Queries are deduplicated by mask, calling this twice with the
	 * same terms returns the same instance, so build once at setup and reuse.
	 * The view stays live as archetypes appear. Refine with `.and()`,
	 * `.not()` or `.or()`. Iterate with `forEachColumns` (mutating hot path),
	 * `forEachArchetype` (per-archetype), or `forEachEntity` (per-entity).
	 *
	 * @example
	 * const movers = ecs.query(Pos, Vel);
	 * movers.forEachColumns((cols, count) => {
	 *   const { x, y } = cols.mut(Pos);
	 *   const { vx, vy } = cols.read(Vel);
	 *   for (let i = 0; i < count; i++) { x[i] += vx[i]; y[i] += vy[i]; }
	 * });
	 */
	public query<T extends ComponentDef[]>(...defs: T): Query<T> {
		// contract: QUERY-2
		const mask = this._scratchMask;
		mask.words.fill(0);
		return composeQuery(this, mask, defs);
	}

	public nextQueryId(): number {
		return this._nextQueryIdCounter++;
	}

	/** QueryResolver implementation, creates or retrieves a cached Query.
	 *
	 * **Mask ownership: borrowed.** The three mask arguments are read, never
	 * retained, the mint path copies each one into the `Query`, into the dedup
	 * entry, and (via `Store.registerQuery`) into the registered-query record.
	 * So callers may pass a scratch mask they intend to reuse (`ecs.query`) or
	 * a live mask they still own (`Query.and`, `.not` and `.or` pass
	 * `this._include` etc.). Do not add a caller-side `.copy()` "for safety":
	 * on the cache-hit path that is a per-call BitSet + `number[]` allocation
	 * for nothing. */
	public resolveQuery(
		include: BitSet,
		exclude: BitSet | null,
		anyOf: BitSet | null,
		defs: readonly ComponentDef[]
	): Query<any> {
		const incHash = include.hash();
		const excHash = exclude ? exclude.hash() : 0;
		const anyHash = anyOf ? anyOf.hash() : 0;
		const key =
			(incHash ^ Math.imul(excHash, HASH_GOLDEN_RATIO) ^ Math.imul(anyHash, HASH_SECONDARY_PRIME)) |
			0;

		// contract: QUERY-3
		const cached = this.caches.findDedup(key, include, exclude, anyOf);
		if (cached !== undefined) return cached.query;

		// contract: QUERY-1
		const matched = this._store.registerQuery(include, exclude ?? undefined, anyOf ?? undefined);
		// contract: QUERY-2
		const q = new Query(
			matched,
			defs as ComponentDef[],
			this,
			include.copy(),
			exclude?.copy() ?? null,
			anyOf?.copy() ?? null,
			this._nextQueryIdCounter++
		);
		// contract: QUERY-2, QUERY-3
		this.caches.addDedup(key, {
			includeMask: include.copy(),
			excludeMask: exclude?.copy() ?? null,
			anyOfMask: anyOf?.copy() ?? null,
			query: q
		});
		return q;
	}

	/**
	 * Register a system and get its scheduling handle. The config form is the
	 * production shape. It declares the access surface. `reads` and `writes` are
	 * mandatory. The `spawns`, `removes`, `despawns`, resource, sparse and relation terms
	 * are optional. The runtime enforces the surface in dev, and it narrows `ctx` at
	 * the type level so undeclared access fails to compile. Registration does
	 * not schedule, pass the returned descriptor to
	 * `ecs.addSystems(SCHEDULE.UPDATE, ...)`.
	 *
	 * @example
	 * // Full config, declared access, dev-checked and compile-checked
	 * const move = ecs.registerSystem({
	 *   reads: [Vel],
	 *   writes: [Pos],
	 *   fn(ctx, dt) {
	 *     movers.forEachColumns((cols, count) => { ... });
	 *   },
	 * });
	 * ecs.addSystems(SCHEDULE.UPDATE, move);
	 *
	 * @example
	 * // Bare function (no declared access, any component touch throws in dev)
	 * ecs.registerSystem((ctx, dt) => { ... });
	 * // Function + query builder (query resolved at registration time)
	 * ecs.registerSystem((q, ctx, dt) => { q.forEach((arch) => { ... }); }, (qb) => qb.and(Pos, Vel));
	 */
	public registerSystem(fn: SystemFn): SystemDescriptor;
	public registerSystem<Defs extends readonly ComponentDef[]>(
		fn: (q: Query<Defs>, ctx: SystemContext, dt: number) => void,
		queryFn: (qb: QueryBuilder) => Query<Defs>
	): SystemDescriptor;
	/** `exclusive: true` grants full world access at runtime (system.ts), so
	 * the context stays fully permissive at the type layer too. Declared before
	 * the typed-config overload so exclusive configs never get narrowed. */
	public registerSystem(config: SystemConfig & { readonly exclusive: true }): SystemDescriptor;
	/** Config form (system.ts): the declaration lists are inferred
	 * as literal tuples, and `fn` and `onAdded` receive
	 * `SystemContext<DeclaredAccess<…>>`, undeclared access fails to compile
	 * with the same taxonomy the runtime `accessCheck` throws with in
	 * `DEV`. A config value typed as plain `SystemConfig` (dynamically
	 * built) still matches: its erased declaration lists compute a permissive
	 * access record. Escape hatch: annotate `fn(ctx: SystemContext, dt)`
	 * explicitly to keep a system permissive at compile time. */
	public registerSystem<
		R extends DenseAccessDecl,
		W extends DenseAccessDecl,
		Sp extends SpawnsAccessDecl = readonly never[],
		Rm extends RemovesAccessDecl = readonly never[],
		De extends boolean = false,
		Tr extends TransitionsAccessDecl = readonly never[],
		RR extends RelationsAccessDecl = readonly never[],
		RW extends RelationsAccessDecl = readonly never[],
		QR extends ResourcesAccessDecl = readonly never[],
		QW extends ResourcesAccessDecl = readonly never[]
	>(config: TypedSystemConfig<R, W, Sp, Rm, De, Tr, RR, RW, QR, QW>): SystemDescriptor;
	public registerSystem(
		fnOrConfig:
			| ((q: Query<any>, ctx: SystemContext, dt: number) => void)
			| SystemFn
			| SystemConfig
			| TypedSystemConfig<any, any, any, any, any, any, any, any, any, any, any>,
		queryFn?: (qb: QueryBuilder) => Query<any>
	): SystemDescriptor {
		let config: SystemConfig;
		let self: SystemConfig | undefined;

		if (typeof fnOrConfig === "function") {
			if (queryFn !== undefined) {
				const q = queryFn(new QueryBuilder(this));
				const ctx = this._ctx;
				const fn = fnOrConfig as (q: Query<any>, ctx: SystemContext, dt: number) => void;
				config = { ..._INTERNAL_EMPTY_ACCESS, fn: (_ctx, dt) => fn(q, ctx, dt) };
			} else {
				config = _createBareSystemConfig(fnOrConfig as SystemFn);
			}
		} else {
			self = fnOrConfig as SystemConfig;
			// contract: SYSTEM-11
			config = _readSystemConfig(self);
		}

		if (DEV) this._assertNotDisposed("registerSystem");
		if (DEV) _assertQueriesDeclared(config);
		if (DEV) _assertSystemRunnable(config);

		const planner = this._routePlanner;
		// contract: PLUGIN-5
		const routePlan: object | undefined =
			planner === null ? undefined : planner.plan(self ?? config);

		const { parallel, queries } = config;
		const passQuery =
			parallel === undefined
				? undefined
				: (parallel.query ?? (queries?.[0] && this.query(...queries[0])));

		const descriptor: SystemDescriptor = _createSystemDescriptor(
			config,
			self,
			routePlan,
			passQuery,
			this._nextSystemId++
		);
		this._systems.add(descriptor);
		return descriptor;
	}

	public addSystems(phase: SchedulePhase, ...entries: (SystemDescriptor | SystemEntry)[]): this {
		// contract: SYSTEM-13
		if (DEV) this._assertHoldsSystems(entries);
		this._schedule.addSystems(phase, ...entries);
		return this;
	}

	private _assertHoldsSystems(entries: readonly (SystemDescriptor | SystemEntry)[]): void {
		this._assertNotDisposed("addSystems");
		for (const entry of entries) {
			const system = "system" in entry ? entry.system : entry;
			if (this._systems.has(system)) continue;
			const name = system.name ?? `system_${system.id}`;
			throw new ECSError(
				ECS_ERROR.SYSTEM_NOT_REGISTERED,
				this._schedule.wasRemoved(system)
					? `addSystems: system '${name}' was removed, and a removed system can't come back. To switch a system off and on, don't remove it: add it once with a condition, as in addSystems(phase, { system, runIf }). To start a new one, call registerSystem again and add the system that it returns`
					: `addSystems: this world does not hold system '${name}', it belongs to another world. Call registerSystem on this world and add the system that it returns`
			);
		}
	}

	public removeSystem(system: SystemDescriptor): this {
		if (!this._systems.has(system)) {
			if (DEV && !this._disposed) {
				throw new ECSError(
					ECS_ERROR.SYSTEM_NOT_REGISTERED,
					`removeSystem: this world does not hold system '${system.name ?? `system_${system.id}`}'. It belongs to another world, or it was already removed`
				);
			}
			return this;
		}
		// contract: WORLD-5
		this._systems.delete(system);
		this._schedule.removeSystem(system);
		// contract: PLUGIN-5
		if (system.routePlan !== undefined) this._routePlanner?.release?.(system.routePlan);
		// contract: COMMAND-21
		const { simulating } = this._store;
		this._store.simulating = true;
		try {
			// contract: SYSTEM-12
			system.onRemoved?.call(system.self);
		} finally {
			this._store.simulating = simulating;
		}
		return this;
	}

	public get systemCount(): number {
		return this._systems.size;
	}

	/**
	 * Run the startup phases, once, before the first `update()`. Prewarms
	 * every archetype the registered systems and observers can produce, runs the
	 * `onAdded` hook of each system that a phase holds, then the `PRE_STARTUP` →
	 * `STARTUP` → `POST_STARTUP` schedule. A system that is added later gets its hook
	 * right before its phase next runs. Startup is no update, so its events also reach
	 * the first `update()`.
	 *
	 * If it throws, you can call it again. The second call skips each `onAdded`
	 * and each phase that ended, and the events of those stay.
	 *
	 * @example
	 * ecs.addSystems(SCHEDULE.UPDATE, move);
	 * ecs.startup();
	 * ecs.update(1 / 60); // now tick every frame
	 */
	public startup(): void {
		if (DEV) {
			this._assertNotDisposed("startup");
			if (this._started) {
				throw new ECSError(
					ECS_ERROR.STARTUP_REPEATED,
					"ecs.startup() already ran. Call it once, before the first update()"
				);
			}
		}
		this._prewarmArchetypes();

		if (DEV) this._updating = true;
		let done = false;
		// contract: DEFER-10
		this._store.beginFrame();
		const events = this._store.hasEvents ? this._store.events : null;
		let keptTick = 0;
		// contract: PHASE-15
		const keepEvents = (): void => {
			keptTick = this._store.advanceChangeTick() - 1;
		};
		keepEvents();
		try {
			// contract: COMMAND-21
			this._store.simulating = true;
			for (const descriptor of this._systems.values()) {
				// contract: PHASE-6, SYSTEM-16
				if (descriptor.onAdded === undefined || !this._schedule.hookWaits(descriptor)) continue;
				this._schedule.runHook(descriptor, this._ctx);
				// contract: PHASE-15
				this._store.beginFrame();
				keepEvents();
			}
			this._schedule.runStartup(this._ctx, keepEvents);
			done = true;
			if (DEV) this._started = true;
		} finally {
			if (!done) {
				// contract: DEFER-10, PHASE-15
				this._store.abandonFrame();
				if (events !== null) events.dropAfter(keptTick);
			}
			this._store.simulating = false;
			if (DEV) this._updating = false;
		}
		for (const watch of this._store.watches) watch.startupEnded();
	}

	private _assertNoStartupWork(): void {
		let waiting = this._schedule.hasStartupSystems();
		for (const system of this._systems)
			waiting ||= system.onAdded !== undefined && this._schedule.hookWaits(system);
		if (waiting) {
			throw new ECSError(
				ECS_ERROR.STARTUP_SKIPPED,
				"ecs.update() ran before ecs.startup(), and this world has a startup system or an onAdded hook. Call ecs.startup() first"
			);
		}
	}

	// contract: ARCH-9
	private _prewarmArchetypes(): void {
		const sources = this._prewarmSources;
		const contributed: SystemDescriptor[] = [];
		for (let i = 0; i < sources.length; i++) contributed.push(...sources[i]());
		const closure = computeArchetypeClosure([...this._systems, ...contributed]);
		if (closure.length === 0) return;
		this._store.archCreateManyFromMasks(closure);
	}

	/**
	 * Advance the world one frame. Runs the fixed-timestep accumulator loop
	 * (`FIXED_UPDATE`, when any fixed system is registered), then
	 * `PRE_UPDATE` → `UPDATE` → `POST_UPDATE`, flushing deferred structural
	 * commands at each phase boundary. An event waits for one whole update after
	 * its emission. `dt` is in seconds.
	 *
	 * If a system throws, the frame ends there. The phases that ended and the
	 * writes stay, and the commands of the phase that threw are dropped. The
	 * events of this update are dropped too, and older ones go on waiting.
	 * `ecs.transact` undoes the whole frame instead.
	 *
	 * @example
	 * let last = performance.now();
	 * function frame(now: number) {
	 *   ecs.update((now - last) / 1000);
	 *   last = now;
	 *   requestAnimationFrame(frame);
	 * }
	 * requestAnimationFrame(frame);
	 */
	public update(dt: number): void {
		if (DEV) {
			this._assertNotDisposed("update");
			if (!this._started) this._assertNoStartupWork();
		}
		// contract: WORLD-2
		validateDeltaTime(dt);
		const clock = this._store.frameClock;
		let settled = false;
		// contract: ACCESS-3
		const prevAccessSpan = DEV ? accessCheck.current() : null;
		// contract: DEFER-10
		this._store.beginFrame();
		// contract: PHASE-9
		this._ctx.lastRunTick = this._updateEndTick;
		const events = this._store.hasEvents ? this._store.events : null;
		// contract: COMMAND-16, COMMAND-21
		const { simulating, watches } = this._store;
		for (let i = 0; i < watches.length; i++) watches[i].updateBegan(clock.nextTick, dt);
		try {
			if (DEV) this._updating = true;
			this._store.simulating = true;
			if (events !== null) events.beginUpdate(dt, this._schedule.hasFixedSystems());
			this._store.tick = clock.nextTick;
			if (DEV) this._store.trace?.tickBegin(clock.nextTick, dt);

			// contract: BACKEND-2
			this._store.publishRowCounts();

			// contract: PHASE-5
			if (this._schedule.hasFixedSystems()) {
				const left = clock.accumulator;
				const oneStep = dt === this._fixedTimestep && left < dt;
				clock.accumulator += dt;
				const maxAcc = this._maxFixedSteps * this._fixedTimestep;
				// contract: WORLD-3
				if (clock.accumulator > maxAcc) {
					clock.accumulator = maxAcc;
				}
				while (clock.accumulator >= this._fixedTimestep) {
					// contract: PHASE-17
					clock.accumulator -= this._fixedTimestep;
					// contract: WORLD-4
					if (oneStep && clock.accumulator >= dt) clock.accumulator = left;
					if (events !== null) events.beginStep();
					// contract: PHASE-10, PHASE-17
					this._schedule.runFixedUpdate(this._ctx, this._fixedTimestep, clock.nextStep++);
					if (events !== null) events.endStep();
				}
			}

			this._schedule.runUpdate(this._ctx, dt);
			this._store.simulating = false;
			const setTick = this._store.advanceChangeTick();
			const settle = this._settleHooks;
			let fault: { error: unknown } | null = null;
			// contract: PLUGIN-7
			for (let i = 0; i < settle.length; i++) {
				try {
					settle[i](setTick);
				} catch (error) {
					fault ??= { error };
				}
			}
			// contract: PLUGIN-10
			if (fault === null && settle.length !== 0) {
				this._store.advanceChangeTick();
				this._store.simulating = true;
				try {
					this._ctx.flush();
				} catch (error) {
					fault = { error };
				}
				this._store.simulating = false;
			}
			// contract: SOLID-1
			const publish = this._store.publishHooks;
			for (let i = 0; i < publish.length; i++) {
				try {
					publish[i](setTick);
				} catch (error) {
					fault ??= { error };
				}
			}
			if (fault !== null) throw fault.error;
			if (DEV) this._store.trace?.tickEnd(clock.nextTick);
			// contract: PHASE-17
			clock.nextTick++;
			// contract: PHASE-9, PHASE-16
			this._updateEndTick = this._store.advanceChangeTick() - 1;
			settled = true;
		} finally {
			// contract: DEFER-10
			if (!settled) this._store.abandonFrame();
			if (events !== null) events.endUpdate(settled);
			if (DEV) this._updating = false;
			// contract: ACCESS-3
			if (DEV && prevAccessSpan !== null) accessCheck.enter(prevAccessSpan);
			// contract: COMMAND-21
			this._store.simulating = simulating;
			for (let i = 0; i < watches.length; i++) watches[i].updateEnded(settled);
		}
	}

	/** Give `ecs.transact` state that the world does not own, such as a random
	 * number generator or the inside of a resource. `save` runs before each
	 * transacted frame, and the call it returns runs only when the frame throws.
	 * Returns a function that takes the hook out.
	 *
	 * @example
	 * ecs.onTransact(() => {
	 *   const seed = random.seed;
	 *   return () => { random.seed = seed; };
	 * });
	 */
	public onTransact(save: SaveState): () => void {
		return this._store.onTransact(save);
	}

	/** Run `fn` after each `ecs.snapshots.restore` that loads, and not after one
	 * that is refused. A restore gives entity ids out again, so clear or rebuild
	 * here what you keep outside the world. Returns a function that takes the
	 * hook out.
	 *
	 * @example
	 * ecs.onRestore(() => selection.clear());
	 */
	public onRestore(fn: () => void): () => void {
		return this._store.onRestore(fn);
	}

	/** End the world and run each clean-up hook, also when one throws. Then the
	 * first error is thrown. */
	public dispose(): void {
		if (this._disposed) return;
		this._disposed = true;
		const faults: unknown[] = [];
		// contract: WORLD-6
		const attempt = (hook: () => void): void => {
			try {
				hook();
			} catch (error) {
				faults.push(error);
			}
		};
		const disposers = this._disposeHooks;
		for (let i = 0; i < disposers.length; i++) attempt(disposers[i]);
		for (const descriptor of this._systems.values()) {
			// contract: WORLD-6
			this._systems.delete(descriptor);
			// contract: SYSTEM-12
			attempt(() => descriptor.dispose?.call(descriptor.self));
			attempt(() => descriptor.onRemoved?.call(descriptor.self));
		}
		this._systems.clear();
		this._schedule.clear();
		if (faults.length > 0) throw faults[0];
	}

	/** Register an archetype template. Resolves the component set +
	 * default field values to a target archetype once (creating it if absent,
	 * fits the prewarm model), so a later `spawn` or `spawnMany` call lands
	 * entities directly in that archetype with no archetype transition.
	 *
	 *   const Bullet = ecs.template(Position({ x: 0, y: 0 }), Velocity({ vx: 0, vy: 0 }));
	 *
	 * Takes the same callable-bundle varargs as `spawnBundle` and
	 * `addComponents`, each item schema-checked against its own def. The resulting
	 * `Template<[Position, Velocity]>` keeps the typed key set that `spawn`'s
	 * `overrides` map over. Not a pass-through. It normalizes bundles to the
	 * store's entry shape, so it lives here with the other real logic, not in the
	 * delegation band. The big win is multi-component entities and bulk spawns. A
	 * single-component spawn is no faster than `spawn` + `addComponent`, which
	 * already bump-allocates a fresh entity into the target archetype. */
	public template<Items extends readonly BundleOrDef[]>(
		...items: StrictBundles<Items>
	): Template<DefsOf<Items>> {
		if (DEV && items.length === 1 && Array.isArray(items[0])) {
			throw new ECSError(
				ECS_ERROR.INVALID_TEMPLATE,
				`template: got an array. This is the pre-0.5 shape ` +
					`\`template([{ def: Pos, values: { x: 0 } }])\`, which no longer works. ` +
					`Pass callable bundles instead: \`template(Pos({ x: 0 }), Vel)\`.`,
				{ op: "template" }
			);
		}
		const entries: { def: ComponentDef; values: Readonly<Record<string, number>> }[] = [];
		for (let i = 0; i < items.length; i++) {
			const item = items[i] as BundleOrDef;
			entries.push({ def: bundleDef(item), values: bundleValues(item) });
		}
		return this._store.createTemplate(entries) as unknown as Template<DefsOf<Items>>;
	}

	// === BEGIN STORE PASS-THROUGH BAND ===

	/** Resolve a consumer-declared SAB region's byte offset by `region_id`, or
	 * 0 when absent. Generic, de-gamed replacement for the removed
	 * game-named accessors. Pair with the consumer's own region module to
	 * materialise a typed view. Delegates to `Store.regionOffset`. */
	public regionOffset(regionId: number): number {
		return this._store.regionOffset(regionId);
	}

	/** A handle (`{ buffer, view, offset, bytes }`) to a consumer-declared SAB
	 * region resolved by `region_id`, or `null` when absent. A consumer's
	 * region module builds a TypedArray view over the region's span from this.
	 * Re-fetch after a SAB grow. Delegates to `Store.regionHandle`. */
	public regionHandle(regionId: number): ColumnStoreRegionHandle | null {
		return this._store.regionHandle(regionId);
	}

	/** Look up the field index a component reserves for `fieldName`. The
	 * index is assigned by `registerComponent` in insertion order and is
	 * stable for the lifetime of the ECS. Used by systems that need to
	 * pass `(component_id, field_id)` pairs across the WASM FFI, because the
	 * module identifies columns by these numeric ids. */
	public fieldId<S extends Record<string, TypedArrayTag>>(
		def: ComponentDef<S>,
		fieldName: Extract<keyof S, string>
	): number {
		return this._store.fieldIdOf(def, fieldName);
	}

	/** Resolve an archetype's row index to the `EntityID` at that slot.
	 * A WASM system that drains events from the event ring as
	 * `(archId, row, …)` payloads uses this to convert the (archId, row)
	 * pair into the `EntityID` the `ctx.emit(...)` API expects.
	 * Throws if the (archId, row) pair is out of range. */
	public entityIdAtRow(archetypeId: number, row: number): EntityID {
		return this._store.entityIdAtRow(archetypeId, row);
	}

	/** The single SAB backing every archetype's column views. Exposed for
	 * snapshot and restore, `columnStoreStateHash`-based determinism checks, and
	 * WASM or worker hand-off paths. Mutation flows through the
	 * usual `addComponent`, `removeComponent` and `flush` APIs. Readers
	 * that hold a column view across a grow must consult
	 * `header.view_stamp` to detect a republish. */
	public get columnStore(): ColumnStore {
		return this._store.columnStore;
	}

	/** Count of live archetypes (including the empty one). Surfaces the
	 * Store-side `archetype_count` so tests can assert the
	 * pre-warmed closure was materialised. Equally useful for diagnostics. */
	public get archetypeCount(): number {
		return this._store.archetypeCount;
	}

	public isAlive(entityId: EntityID): boolean;
	public isAlive(entityId: StoredEntity): entityId is EntityID;
	public isAlive(entityId: StoredEntity): boolean {
		return this._store.isAlive(entityId);
	}

	public get entityCount(): number {
		return this._store.entityCount;
	}

	// contract: ACCESS-9
	public hasComponent<D extends ComponentDef<any>>(
		entityId: EntityID,
		def: D & HasDense<D>
	): boolean {
		return this._store.hasComponent(entityId, def);
	}

	// contract: ACCESS-9
	public hasSparse(entityId: EntityID, def: SparseComponentDef<any>): boolean {
		return this._store.hasSparse(entityId, def);
	}

	/** Whether `entityId` is currently disabled. Toggle with `disable` or `enable`
	 * (immediate, above the band. They carry the in-system dev guard). */
	public isDisabled(entityId: EntityID): boolean {
		return this._store.isDisabled(entityId);
	}

	public getLastRunTick(): number {
		return this._ctx.lastRunTick;
	}

	/** The change tick, the stamp `forEachColumns` makes via `cols.mut`. */
	public getChangeTick(): number {
		return this._store.changeTick;
	}

	/** QueryResolver implementation: a chunk loop took `cols.ticksMut(def)`. */
	public noteScan(cid: number): void {
		this._store.noteScan(cid);
	}

	/** QueryResolver implementation, sparse-membership match path. */
	public forEachSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (entityId: EntityID) => void
	): void {
		this._store.forEachSparseMatch(filter, denseArchetypes, cb);
	}

	/** QueryResolver implementation, the first sparse match, or the only one. */
	public firstSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		only: boolean
	): EntityID | undefined {
		return this._store.firstSparseMatch(filter, denseArchetypes, only);
	}

	/** QueryResolver implementation, the sparse match in runs of ids. */
	public forEachSparseIds(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void {
		this._store.forEachSparseIds(filter, denseArchetypes, cb);
	}

	/** QueryResolver implementation, backing sparse id of a relation, for the
	 * `(R, *)` wildcard term (`Query.andRelation`). */
	public relationBackingSparseId(def: RelationDef, api: string): SparseComponentID {
		return this._store.relationBackingSparseId(def, api);
	}

	/** QueryResolver implementation, `(*, T)` wildcard match path. */
	public forEachTargetMatch(
		target: EntityID,
		filter: ArchetypeFilter,
		cb: (entityId: EntityID) => void
	): void {
		this._store.forEachTargetMatch(target, filter, cb);
	}

	/** QueryResolver implementation, depth-ordered hierarchy match path. */
	public forEachHierarchyMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		relation: RelationDef,
		maxDepth: number,
		cb: (entityId: EntityID) => void
	): void {
		this._store.forEachHierarchyMatch(filter, denseArchetypes, relation, maxDepth, cb);
	}

	/**
	 * Add one phase to a loop, and hand back its handle. Setup only, cold path.
	 *
	 * A plugin that owns a slot no longer contends for insertion order inside a
	 * phase the application also writes to. `before` and `after` order the new
	 * phase against the other phases of the same loop, built-in or added.
	 *
	 * The handle belongs to this world, and identity and not name decides which
	 * phase it is, the rule `systemSet` follows.
	 *
	 * @example
	 * const physics = ecs.addPhase("physics", {
	 *   loop: "update",
	 *   after: [SCHEDULE.PRE_UPDATE],
	 *   before: [SCHEDULE.UPDATE]
	 * });
	 * ecs.addSystems(physics, integrate);
	 */
	public addPhase(name: string, config: PhaseConfig): Phase {
		return this._schedule.addPhase(name, config);
	}

	/**
	 * Configure a `SystemSet`, the shared run condition, or its ordering,
	 * every member inherits. Additive and order-independent with respect to
	 * `addSystems`: see `Schedule.configureSet`. Returns `this` to chain.
	 */
	public configureSet(set: SystemSet, config: SystemSetConfig): this {
		this._schedule.configureSet(set, config);
		return this;
	}

	/**
	 * Keep a change tick for each row of `def`, the row grain of change
	 * detection. `cols.ticksRead(def)` and `changed(def).forEachColumns` read it
	 * against `cols.since`, and every write path stamps it: `setField`, `ref`,
	 * a cursor, `markChanged`, an add over a held component, an enable, a worker
	 * or backend pass, and a store into `cols.ticksMut(def)`. An `onSet`
	 * observer with entity granularity turns it on as well. Costs one word for
	 * each row of every archetype that holds `def`, and one store on each by-id
	 * write. Never turned off. Idempotent. A sparse component keeps one tick
	 * for each entity index instead, read through `ctx.sparseChanged`.
	 */
	public trackRows(def: ComponentHandle): void {
		this._store.trackRows(def);
	}

	/**
	 * Stamp every SAB-backed archetype's live `length` into its SAB
	 * descriptor's `row_count` field. **You usually don't need to call
	 * this directly**, `update()` publishes at tick start and
	 * `SystemContext.flush()` publishes at every phase boundary, so any
	 * WASM scan running inside the schedule sees fresh counts for free.
	 * This is an escape hatch for code that mutates archetype state
	 * outside the system framework and wants to force a republish without
	 * going through `flush()`. No in-repo callers today.
	 *
	 * Cheap: walks the descriptor region once, does no column I/O.
	 */
	public publishRowCounts(): void {
		this._store.publishRowCounts();
	}

	public flush(): void {
		this._ctx.flush();
	}
	// === END STORE PASS-THROUGH BAND ===
}

/** @internal */
export const _ecsInternals = {
	computeArchetypeClosure
};
