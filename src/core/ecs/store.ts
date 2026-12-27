/***
 * Store. The state of a world, and every operation that changes it.
 *
 * `ECS` owns one and forwards to it, `SystemContext` queues into it, and a
 * plugin gets it as `PluginHost.store`. The store holds the parts and joins
 * them: `entity_allocator.ts` gives out the slots, `archetype_graph.ts` holds
 * the archetypes, `sparse_store.ts` the sparse components, `query_registry.ts`
 * the queries and `deferred_commands.ts` the queued commands. Relations, events,
 * snapshots and observers install through the seams below, and the store imports
 * none of their modules.
 *
 *   entity index, by slot: generation | archetype | row, views of the shared store
 *   values of an entity: its row in the columns of its archetype, and its slot in each sparse store
 ***/

import {
	getEntityIndex,
	getEntityGeneration,
	createEntityId,
	INDEX_BITS as INDEX_BITS_IMPORT,
	INDEX_MASK as INDEX_MASK_IMPORT,
	RETIRED_GENERATION as RETIRED_GENERATION_IMPORT,
	type EntityID,
	StoredEntity,
	type ReadonlyEntityIDArray,
	assertEntityId,
	entityNotAliveError,
	MAX_INDEX,
	FIRST_WORN_GENERATION,
	MAX_LIVE_GENERATION
} from "./entity";
import {
	type AccessorColumns,
	type CursorBinder,
	type SparseCursorCheck,
	plainValues,
	rememberRow,
	valuesAfterThrow
} from "./ref";
import type { FrameTraceSink } from "./frame_trace";
import {
	appendComponentMeta,
	assertDeterministicFieldTypes,
	assertFieldNamesFree,
	componentMetaLabel,
	fieldIdOfMeta
} from "./component_registry";
import {
	asComponentId,
	bundleDef,
	createComponentDef,
	isSparseDef,
	SPARSE_ID_BASE,
	sparseIdOf,
	type BundleOrDef,
	type ComponentDef,
	type ComponentHandle,
	type ComponentID,
	type ComponentSchema,
	type FieldValues
} from "./component";
import {
	SLOTS_PER_WORD,
	slotBitChanges,
	SparseComponentStore,
	WORD_SHIFT,
	type SparseComponentDef,
	type SparseComponentID
} from "./sparse_store";
import type { RelationDef, RelationHooks, RelationLink, RelationServiceHost } from "./relation";
import type { EventHooks, EventPosition } from "./event";
import { NO_READER, type Heard, type ReaderPosition } from "./heard";
import { ResourceRegistry } from "./resource_registry";
import { QueryRegistry, staleQueryLists, type MatchedArchetypes } from "./query_registry";
import { unsafeCast, BitSet, type TypedArrayTag } from "../../type_primitives";
import {
	Archetype,
	_moveResult,
	structuralMidWalkError,
	type ArchetypeColumnLayout,
	type ArchetypeID
} from "./archetype";
import { UNPLACED_DISABLED as UNPLACED_DISABLED_IMPORT } from "./utils/unplaced";
import type { Query } from "./query";
import type { QueryHost } from "./query_cache";
import type { ArchetypeFilter, QueryTerms } from "./query_terms";
import type {
	ComponentMeta,
	DrainResult,
	ObservationFlags,
	StructuralObserverEvents,
	Template,
	TemplateSparseRow
} from "./store_types";
export type {
	ComponentMeta,
	DrainResult,
	ObservationFlags,
	StructuralObserverEvents,
	Template
} from "./store_types";
import type { ObserverHost } from "./observer";
import type { ChangeFeed } from "./change_feed";
import { ECS_ERROR, ECSError } from "./utils/error";
import { MAX_KEPT_ENTRIES, emptyArray, withCapacity } from "./utils/arrays";
import { pluginMissingError, pluginInstalledTwiceError } from "./utils/plugin_error";
import { EntityAllocator } from "./entity_allocator";
import { DeferredCommandBuffer } from "./deferred_commands";
import type { SaveState } from "./saved_state";
import type { WorldWatch } from "./world_watch";
import { storeRegionBytes } from "../store/store_regions";
import type { FrameClock, SnapshotHooks, SnapshotHost } from "./snapshot";
import type { StorageProvider } from "./storage_provider";
import { ArchetypeGraph, doubledCapacity, type RowRoom } from "./archetype_graph";
import { accessCheck } from "./access_check";
import {
	assertNoValueRead,
	duringValues,
	enterValues,
	fieldValue,
	holdsField,
	leaveValues,
	PlainValues
} from "./value_read";
import { StateDigest } from "./state_digest";
import { memberLeavesWalkError, WalkGuard } from "./walk_guard";
import {
	UNASSIGNED as UNASSIGNED_IMPORT,
	EMPTY_VALUES,
	DEFAULT_COLUMN_CAPACITY
} from "./utils/constants";
import {
	ACTION_RING_DEFAULT_CAPACITY_SLOTS,
	createEntityIndexViews,
	COMMAND_RING_DEFAULT_CAPACITY_SLOTS,
	createColumnStore,
	ENTITY_INDEX_DEFAULT_CAPACITY,
	ENTITY_INDEX_HEADER_OFFSETS,
	entityIndexCapacity,
	EVENT_RING_DEFAULT_CAPACITY_SLOTS,
	extendColumnStore,
	findRegionEntry,
	findRegionOffset,
	FNV1A_OFFSET_BASIS,
	mixWord,
	growColumnStore,
	growEntityIndex,
	grownIndexSpan,
	moveColumns,
	packColumnStore,
	resizeColumnStore,
	shrinkColumnStore,
	growableSabAllocator,
	ARCHETYPE_DESCRIPTOR_HEADER_BYTES,
	ARCHETYPE_DESCRIPTOR_OFFSETS,
	COLUMN_DESCRIPTOR_BYTES,
	STORE_HEADER_OFFSETS,
	STORE_MAX_BYTE_OFFSET,
	StoreCapExceededError,
	StoreLayoutOverflowError,
	type ArchetypeGrowSpec,
	type ArchetypeSpec,
	type InPlaceBufferAllocator,
	type ColumnStoreRegionHandle,
	type StoreRegionSpec,
	type ColumnStore
} from "../store";
import type { ColumnShare, ECSMemoryCapContext } from "./ecs_memory";
import { DEV } from "../../dev_flag";

const INDEX_BITS = INDEX_BITS_IMPORT;
const INDEX_MASK = INDEX_MASK_IMPORT;
const RETIRED_GENERATION = RETIRED_GENERATION_IMPORT;
const UNASSIGNED = UNASSIGNED_IMPORT;
const UNPLACED_DISABLED = UNPLACED_DISABLED_IMPORT;

const TEMPLATE_OVERRIDE_AMBIGUOUS = -1;

const NO_NAMES: readonly string[] = Object.freeze([]);
const NO_ROW = -1;
const NO_ENTITY = unsafeCast<EntityID>(-1);

const SPARSE_BATCH = 1024;
// contract: SPARSE-6
const ROW_COST = 4;
const FROM_MEMBERS = -1;
const FROM_SLOTS = -2;

interface Members {
	members: Uint32Array;
	size: number;
}

const NO_MEMBERS = new Uint32Array(0);

// contract: ARCH-7
const COMPOSITE_ADD_ID_STRIDE = 129;
// contract: ARCH-7
const COMPOSITE_ADD_MAX_ENTRIES = 7;
const COMPOSITE_ADD_UNKEYABLE = -1;

type TemplateEntryData = {
	readonly def: ComponentDef;
	readonly values?: Readonly<Record<string, number>>;
};

type TemplateFieldNames<Defs extends readonly ComponentDef[]> =
	Defs[number] extends ComponentDef<infer S> ? keyof S & string : never;

/** Flat per-instance override map for `ECS.spawn`: any field of any
 * component in the template, each optional. A misspelled field is a compile
 * error (and still a `DEV` throw at runtime for untyped call sites). */
export type TemplateOverrides<Defs extends readonly ComponentDef[]> = {
	readonly [K in TemplateFieldNames<Defs>]?: number;
};

export interface StoreOptions {
	initialCapacity?: number;
	columnShare?: ColumnShare | null;
	bufferAllocator?: InPlaceBufferAllocator;
	capContext?: ECSMemoryCapContext;
	onBufferReplaced?: () => void;
	entityIndexCapacity?: number;
	onWarn?: (message: string) => void;
	storeBase?: number;
	regions?: readonly StoreRegionSpec[];
	bindingsRegionBytes?: number;
	deterministic?: boolean;
}

const USED_UP_REASON = `A slot is used up after ${FIRST_WORN_GENERATION - 1} entities, because higher ids are slow in Chrome`;
const RETIRED_REASON = `A slot retires after ${MAX_LIVE_GENERATION} entities, so that no id names two of them`;

const wordsFor = (slots: number): number => (slots + SLOTS_PER_WORD - 1) >> WORD_SHIFT;

const isRefusal = (cause: unknown): cause is StoreCapExceededError | StoreLayoutOverflowError =>
	cause instanceof StoreCapExceededError || cause instanceof StoreLayoutOverflowError;

function missingSparseError(): ECSError {
	return new ECSError(
		ECS_ERROR.COMPONENT_NOT_REGISTERED,
		`entity does not hold this sparse component`
	);
}

export class Store implements ChangeFeed, ObserverHost, QueryHost {
	// --- Entity ID management ---
	private readonly _entityAllocator: EntityAllocator;

	// --- Component metadata ---
	private readonly _componentMetas: ComponentMeta[] = [];

	// --- Sparse storage class (out-of-identity components) ---
	private readonly _sparseStores: SparseComponentStore[] = [];
	private readonly _sparseNames: (string | undefined)[] = [];
	private readonly _sparseDrains: (EntityID[] | undefined)[] = [];

	// --- Relations (sparse (relation, target) pairs) ---
	private _relations: RelationHooks | null;

	// --- Event channels ---
	private _events: EventHooks | null;
	public readonly eventReaders: {
		systems: () => readonly EventPosition[];
		observers: () => readonly EventPosition[];
	};

	// --- Archetype management ---
	private readonly _archGraph: ArchetypeGraph;
	private _emptyArchetypeId: ArchetypeID;

	private _entityArchetypes: Int32Array;
	private _entityRows: Int32Array;

	// --- Query registry ---
	private readonly _queries: QueryRegistry;

	// --- Deferred operation buffers ---
	private readonly _deferred: DeferredCommandBuffer;

	// --- Snapshot and resume service ---
	private _snapshots: SnapshotHooks | null;

	// --- Plugin storage providers ---
	private readonly _storages: StorageProvider[] = [];
	private readonly _purgers: StorageProvider[] = [];
	private _savers: readonly SaveState[] = [];
	private readonly _restoreHooks: (() => void)[] = [];
	public readonly publishHooks: ((run: number) => void)[] = [];

	// =======================================================
	// Plugin install seams and the accessors a caller reaches by name
	// =======================================================

	public get relations(): RelationHooks {
		if (this._relations === null) throw pluginMissingError("relations", "ecs.relations");
		return this._relations;
	}

	public requireRelations(api: string): RelationHooks {
		if (this._relations === null) throw pluginMissingError("relations", api);
		return this._relations;
	}

	public relationHost(): RelationServiceHost {
		return {
			isAlive: (id) => this.isAlive(id),
			changeTick: () => this.changeTick,
			slotsVersion: () => this._entityAllocator.version,
			hasSparse: (entityId, def) => this.hasSparse(entityId, def),
			pushSparseStore: (fieldNames, fieldTypes) => this._pushSparseStore(fieldNames, fieldTypes),
			sparseStoreOf: (def) => this._sparseStoreOf(def),
			sparseStores: () => this._sparseStores,
			entitySpan: () => this._entityAllocator.highWater,
			// contract: ENTITY-14
			generations: () => this._entityAllocator.generations,
			entityArchetypes: () => this._entityArchetypes,
			entityRows: () => this._entityRows,
			archetypes: () => this._archGraph.archetypes,
			forEachSparseMatch: (filter, denseArchetypes, cb) =>
				this.forEachSparseMatch(filter, denseArchetypes, cb)
		};
	}

	public registerStorage(provider: StorageProvider): void {
		const name = provider.name;
		if (typeof name !== "string" || name.length === 0) {
			throw new ECSError(
				ECS_ERROR.INVALID_STORAGE_PROVIDER,
				"a storage provider needs a non-empty name. The snapshot matches its section to the live store by that name"
			);
		}
		if ((provider.capture === undefined) !== (provider.restore === undefined)) {
			throw new ECSError(
				ECS_ERROR.INVALID_STORAGE_PROVIDER,
				`storage '${name}' supplies ${provider.capture === undefined ? "restore" : "capture"} ` +
					`alone. A store that writes a snapshot section must read it back, so supply both or neither`,
				{ storage: name }
			);
		}
		for (let i = 0; i < this._storages.length; i++) {
			if (this._storages[i].name === name) {
				throw new ECSError(
					ECS_ERROR.INVALID_STORAGE_PROVIDER,
					`a storage named '${name}' is already registered on this world. Give each store its own name`,
					{ storage: name }
				);
			}
		}
		this._storages.push(provider);
		if (provider.purge !== undefined) this._purgers.push(provider);
	}

	public installRelations(service: RelationHooks): void {
		if (this._relations !== null) throw pluginInstalledTwiceError("relations");
		this._relations = service;
	}
	public get events(): EventHooks {
		if (this._events === null) throw pluginMissingError("events", "ecs.events");
		return this._events;
	}

	public requireEvents(api: string): EventHooks {
		if (this._events === null) throw pluginMissingError("events", api);
		return this._events;
	}

	public get hasEvents(): boolean {
		return this._events !== null;
	}

	public installEvents(registry: EventHooks): void {
		if (this._events !== null) throw pluginInstalledTwiceError("events");
		this._events = registry;
	}
	public snapshotHost(): SnapshotHost {
		return {
			sparseStores: () => this._sparseStores,
			relationStores: () => (this._relations === null ? [] : this._relations.stores),
			isAlive: (id) => this.isAlive(id),
			storages: () => this._storages,
			// contract: ENTITY-14
			generations: () => this._entityAllocator.generations,
			archetypes: () => this._archGraph.archetypes,
			packColumns: (allocate, at) => void packColumnStore(this._columnStore, allocate, at),
			entityLimit: () => this._entityLimit,
			tick: () => this.tick,
			advanceChangeTick: () => this.advanceChangeTick(),
			componentLabel: (cid) => this.componentLabel(cid),
			setTick: (tick) => {
				this.tick = tick;
			},
			frameClock: () => this.frameClock,
			publishRowCounts: () => this.publishRowCounts(),
			layoutsFor: (mask) => this._archGraph.layoutsFor(mask),
			archetypesFor: (masks, rows, slots) => {
				if (DEV) assertNoValueRead("startup");
				return this._archGraph.getOrCreateFromMasks(
					masks,
					(i, arch) => rows[i] - (arch === null ? 0 : arch.length),
					slots
				);
			},
			invalidateCaches: () => {
				// contract: QUERY-10
				this._queries.staleAll();
				// contract: BACKEND-2
				this._rowCountsDirty = true;
				// contract: ROW-5
				this._emptyArchetype().holdsUnplacedDisabled = true;
			},
			entityArchetypes: () => this._entityArchetypes,
			entityRows: () => this._entityRows,
			regionBytes: (store = this._columnStore) => storeRegionBytes(store),
			rowCapacities: (into) => {
				for (const [id, arch] of this._columnStore.archetypes) into[id] = arch.rowCapacity;
			},
			shrinkColumns: (rowCapacities) => this._shrinkColumns(rowCapacities),
			notifyLayoutMoved: () => this._notifyLayoutMoved(),
			captureEvents: () => {
				const { systems, observers } = this.eventReaders;
				return this._events === null ? null : this._events.capture(systems(), observers());
			},
			restoreEvents: (saved) => {
				const { systems, observers } = this.eventReaders;
				const fits =
					this._events === null
						? saved === null || saved.ranks === 0
						: this._events.restore(saved, systems(), observers());
				if (DEV && !fits) {
					this.warn(
						"restore: the save holds events for a world with other systems or other events, and " +
							"they are dropped. Add the same systems and register the same events, in the same order"
					);
				}
			},
			saveScheduling: () => this._saveScheduling(),
			savers: () => this._savers
		};
	}

	public warn(message: string): void {
		this._onWarn(message);
	}

	public onTransact(save: SaveState): () => void {
		// contract: PLUGIN-11
		this._savers = [...this._savers, save];
		return () => {
			const i = this._savers.indexOf(save);
			if (i >= 0) this._savers = this._savers.filter((_, at) => at !== i);
		};
	}

	public onRestore(fn: () => void): () => void {
		this._restoreHooks.push(fn);
		return () => {
			const i = this._restoreHooks.indexOf(fn);
			if (i >= 0) this._restoreHooks.splice(i, 1);
		};
	}

	public get entityAllocator(): EntityAllocator {
		return this._entityAllocator;
	}

	public installSnapshots(service: SnapshotHooks): void {
		if (this._snapshots !== null) throw pluginInstalledTwiceError("snapshots");
		this._snapshots = service;
	}

	public get snapshots(): SnapshotHooks {
		if (this._snapshots === null) throw pluginMissingError("snapshots", "snapshot()");
		return this._snapshots;
	}
	public get resources(): ResourceRegistry {
		return this._resources;
	}

	// =======================================================
	// Scheduling state: the world ticks, the observers, the row grain
	// =======================================================

	// --- World tick, change tick and trace ---
	public tick: number = 0;
	public readonly frameClock: FrameClock;

	// contract: CHANGE-16
	public changeTick: number = 1;

	public simulating = false;

	public watches: readonly WorldWatch[] = [];

	public advanceChangeTick(): number {
		return ++this.changeTick;
	}

	public heard: Heard | null = NO_READER;

	// contract: PHASE-8
	public openHeardFlush(): Heard | null {
		const running = this.heard;
		if (running === NO_READER) return null;
		const tick = this.advanceChangeTick() - 1;
		const heard: Heard = running ?? { tick, spans: [], reads: new Map(), copied: new Map() };
		heard.spans.push(tick);
		this.heard = NO_READER;
		if (this._events !== null) this._events.flushBegan(heard);
		return heard;
	}

	public closeHeardFlush(heard: Heard): void {
		heard.spans.push(this.advanceChangeTick() - 1);
		if (this._events !== null) this._events.flushEnded();
		this.heard = heard;
	}

	private _dropHeard(): void {
		this.heard = NO_READER;
	}

	// contract: PHASE-8
	public endRun(end: number, reader: ReaderPosition): number {
		const heard = this.heard;
		if (heard === null || heard === NO_READER) return end;
		this.heard = null;
		if (this._events !== null) this._events.runEnded(heard, end, reader);
		return heard.tick;
	}

	public trace: FrameTraceSink | null = null;

	// --- Component observers ---
	private _structuralObserverCount = 0;
	private _toggleObserverCount = 0;
	private readonly _observationFlags = new Map<string, ObservationFlags[]>();
	private readonly _sparseObservationFlags = new Map<string, boolean[]>();
	private readonly _obsEvents: StructuralObserverEvents = {
		addComp: [],
		addEid: [],
		addLen: 0,
		remComp: [],
		remEid: [],
		remLen: 0,
		disComp: [],
		disEid: [],
		disLen: 0,
		enaComp: [],
		enaEid: [],
		enaLen: 0
	};
	// contract: DEFER-20
	private readonly _structuralHooks: ((ev: StructuralObserverEvents) => void)[] = [];

	public addStructuralHook(fn: (ev: StructuralObserverEvents) => void): void {
		this._structuralHooks.push((ev) => {
			const { simulating } = this;
			// contract: COMMAND-21
			this.simulating = false;
			try {
				fn(ev);
			} finally {
				this.simulating = simulating;
			}
		});
	}

	private _collectDestroyEid = 0;
	private readonly _collectDestroyRemoveBit = (cid: number): void => {
		if (!this._componentMetas[cid].obsRem) return;
		const ev = this._obsEvents;
		ev.remComp[ev.remLen] = cid;
		ev.remEid[ev.remLen] = this._collectDestroyEid;
		ev.remLen++;
	};

	private _collectToggleEid = 0;
	private readonly _collectDisableBit = (cid: number): void => {
		if (!this._componentMetas[cid].obsDisable) return;
		const ev = this._obsEvents;
		ev.disComp[ev.disLen] = cid;
		ev.disEid[ev.disLen] = this._collectToggleEid;
		ev.disLen++;
	};
	private readonly _collectEnableBit = (cid: number): void => {
		if (!this._componentMetas[cid].obsEnable) return;
		const ev = this._obsEvents;
		ev.enaComp[ev.enaLen] = cid;
		ev.enaEid[ev.enaLen] = this._collectToggleEid;
		ev.enaLen++;
	};
	private readonly _toggleInitial = new Map<EntityID, boolean>();

	// --- The row grain: the row tick plane and the dirty list ---
	public anyDirtyTracked = false;
	private readonly _dirtyTrackedCids: number[] = [];
	private readonly _dirtyLists: (EntityID[] | undefined)[] = [];
	private readonly _drainResults: (DrainResult | undefined)[] = [];

	private _rowCountsDirty: boolean = false;

	// =======================================================
	// Construction, the SAB backing and the memory plan
	// =======================================================

	// --- SAB-backed ECS columns ---
	private _columnStore: ColumnStore;

	private readonly _initialCapacity: number;
	private readonly _columnShare: ColumnShare | null;

	// contract: MEMORY-9
	private _growWithShare<T>(grow: (share: ColumnShare | null) => T): T {
		if (this._columnShare === null) return grow(null);
		try {
			return grow(this._columnShare);
		} catch {
			return grow(null);
		}
	}

	private _grownCapacity(
		capacity: number,
		rows: number,
		share: ColumnShare | null,
		grown: readonly ArchetypeGrowSpec[] = []
	): number {
		const doubled = doubledCapacity(capacity, rows);
		if (share === null || rows <= capacity || rows > share.rows) return doubled;
		// contract: MEMORY-9
		let given = 0;
		for (const arch of this._columnStore.archetypes.values())
			if (arch.rowCapacity >= share.rows && arch.columnsInOrder.length > 0) given++;
		for (const spec of grown) if (spec.newRowCapacity >= share.rows) given++;
		return given < share.archetypes ? share.rows : doubled;
	}

	private readonly _growHandler = (arch: Archetype, additional: number): void => {
		const archId = arch.id as number;
		const storeArch = this._columnStore.archetypes.get(archId);
		if (storeArch === undefined) {
			throw new ECSError(
				ECS_ERROR.ARCHETYPE_NOT_FOUND,
				`growHandler invoked on archetype ${archId} which has no SAB region`
			);
		}
		// contract: ROW-7, STORE-16
		const live = this._liveRows();
		let growResult;
		try {
			growResult = this._growWithShare((share) => {
				const newRowCapacity = this._grownCapacity(
					storeArch.rowCapacity,
					arch.length + additional,
					share
				);
				return growColumnStore(
					this._columnStore,
					{
						archetypes: live.map((spec) =>
							spec.archetypeId === archId ? { ...spec, newRowCapacity } : spec
						)
					},
					this._bufferAllocator
				);
			});
		} catch (cause) {
			throw this._explainRefusal(cause);
		}
		this._columnStore = growResult.store;
		// contract: ROW-6
		if (growResult.viewsPreserved) {
			const grownIds = growResult.grownArchetypeIds;
			for (let i = 0; i < grownIds.length; i++) {
				const a = this._archGet(grownIds[i] as ArchetypeID);
				if (a.isBufferBacked) a.refreshViews(this._columnStore);
			}
		} else {
			const archs = this._archGraph.archetypes;
			for (let i = 0; i < archs.length; i++) {
				if (archs[i].isBufferBacked) archs[i].refreshViews(this._columnStore);
			}
		}
		this._handleBufferResized();
	};

	/** @internal */
	public leaveColumns(archetypes: readonly Archetype[]): void {
		const moved = archetypes.filter((arch) => arch.isBufferBacked && arch.hasColumns);
		this._columnStore = moveColumns(
			this._columnStore,
			moved.map((arch) => ({ archetypeId: arch.id as number, rowCount: arch.length }))
		);
		// contract: ROW-6
		for (const arch of moved) arch.refreshViews(this._columnStore);
		this._handleBufferResized();
	}

	private _notifyLayoutMoved(): void {
		this._onBufferResized?.();
	}

	private _shrinkColumns(rowCapacities: readonly number[]): boolean {
		const shrunk = shrinkColumnStore(
			this._columnStore,
			(id) => rowCapacities[id] ?? this._initialCapacity
		);
		if (shrunk === null) return false;
		this._columnStore = shrunk;
		// contract: ENTITY-14
		this._refreshEntityIndexViews();
		// contract: ROW-6
		for (const arch of this._archGraph.archetypes)
			if (arch.isBufferBacked) arch.refreshViews(shrunk);
		return true;
	}

	private _growEntityIndex(slots: number): void {
		const capacity = this._indexCapacityFor(slots);
		if (capacity === 0) return;
		try {
			this._columnStore = growEntityIndex(this._columnStore, capacity);
		} catch (cause) {
			throw this._explainSlots(cause, capacity);
		}
		this._handleBufferResized();
	}

	private _indexCapacityFor(slots: number): number {
		let capacity = this._entityIndexCapacity;
		if (slots <= capacity) return 0;
		while (capacity < slots) capacity *= 2;
		return Math.min(capacity, MAX_INDEX + 1);
	}

	private _explainSlots(cause: unknown, capacity: number): unknown {
		if (!isRefusal(cause)) return cause;
		const bytes = cause instanceof StoreCapExceededError ? cause.requestedBytes : Infinity;
		const limit = (cause instanceof StoreCapExceededError ? cause.capBytes : null) ?? 0;
		// contract: ENTITY-15, MEMORY-6
		if (this._storeBase + grownIndexSpan(this._columnStore, capacity) <= limit)
			return this._explainRefusal(cause);
		return new ECSError(
			ECS_ERROR.EID_MAX_INDEX_OVERFLOW,
			`This world needs more entity slots, and its memory limit leaves no room for them: ` +
				`${this._entityAllocator.usedUpCount} of its ${this._entityIndexCapacity} slots are used up. ${USED_UP_REASON}. ` +
				`${this._howToGetSlots(bytes)}. ` +
				`Caused by: ${cause.message}`
		);
	}

	private _howToGetSlots(bytes: number): string {
		return bytes > STORE_MAX_BYTE_OFFSET
			? "A world cannot use more memory than this one has. Move the entities to a new world"
			: "Raise memory.maxBytes, or the maximum of the wasm memory";
	}

	// contract: ENTITY-16
	private _warnUsedUpSlots(): void {
		const capacity = this._entityIndexCapacity;
		const full = capacity > MAX_INDEX;
		// contract: ENTITY-19
		const lost = full ? this._entityAllocator.retiredCount : this._entityAllocator.usedUpCount;
		if (this._warnedUsedUp || lost * 2 < capacity) return;
		const capBytes = this._capContext?.capBytes ?? Infinity;
		const span = full ? 0 : grownIndexSpan(this._columnStore, capacity * 2);
		const bytes = this._storeBase + span;
		if (!full && span <= STORE_MAX_BYTE_OFFSET && bytes <= capBytes) return;
		this._warnedUsedUp = true;
		this._onWarn(
			`${lost} of ${capacity} entity slots are ${full ? "retired" : "used up"}, and this world cannot add slots. ${full ? RETIRED_REASON : USED_UP_REASON}. ` +
				`Spawning stops when no slot is left. ` +
				(full ? "Move the entities to a new world before that" : this._howToGetSlots(bytes))
		);
	}

	private _capExceededError(cause: StoreCapExceededError | StoreLayoutOverflowError): ECSError {
		const ctx = this._capContext;
		// contract: MEMORY-8
		const live = (this._entityAllocator as EntityAllocator | undefined)?.aliveCount ?? 0;
		// contract: MEMORY-5
		const requested =
			cause instanceof StoreLayoutOverflowError
				? `SAB grow refused: a store cannot use more than ${STORE_MAX_BYTE_OFFSET} bytes.`
				: `SAB grow refused: requested ${cause.requestedBytes} bytes exceeds ` +
					(cause.capBytes !== null ? `the ${cause.capBytes}-byte cap.` : `the backing's ceiling.`);
		let intent: string;
		if (ctx === undefined) {
			intent = ` The ECS holds ${live} live entities (no sizing intent declared).`;
		} else {
			const count = ctx.budgetEntities;
			const declared = count === null ? "" : `, and memory.entities is ${count}`;
			intent = ` Declared ${ctx.intentLabel}. The ECS holds ${live} live entities${declared}.`;
		}
		return new ECSError(
			ECS_ERROR.STORE_CAP_EXCEEDED,
			requested +
				intent +
				` The cap is a hard ceiling with no grow-beyond fallback, ` +
				`diagnose growth before raising it. Caused by: ${cause.message}`
		);
	}

	// contract: MEMORY-5
	private _explainRefusal(cause: unknown): unknown {
		return isRefusal(cause) ? this._capExceededError(cause) : cause;
	}

	private readonly _bufferAllocator: InPlaceBufferAllocator;
	private readonly _capContext: ECSMemoryCapContext | undefined;
	private readonly _onBufferResized: (() => void) | undefined;
	private readonly _onWarn: (message: string) => void;
	private _warnedUsedUp = false;

	constructor(arg?: number | StoreOptions) {
		const opts: StoreOptions = typeof arg === "number" ? { initialCapacity: arg } : (arg ?? {});
		this._initialCapacity = opts.initialCapacity ?? DEFAULT_COLUMN_CAPACITY;
		this._columnShare = opts.columnShare ?? null;
		this._bufferAllocator = opts.bufferAllocator ?? growableSabAllocator();
		// contract: MEMORY-1
		if (this._bufferAllocator.isInPlace !== true) {
			throw new ECSError(
				ECS_ERROR.INVALID_MEMORY_OPTIONS,
				"Store requires an in-place SAB allocator. The flush loops keep " +
					"writing through hoisted entity-index views across grows, so an allocator " +
					"that is not in-place (DEFAULT_SAB_ALLOCATOR, for example) corrupts the " +
					"entity→row mapping. Use growableSabAllocator or wasmMemoryAllocator. An " +
					"allocator that is not in-place is for snapshot or test sizing only."
			);
		}
		this._capContext = opts.capContext;
		this._onBufferResized = opts.onBufferReplaced;
		this._onWarn = opts.onWarn ?? ((message) => console.warn(message));
		this._entityLimit = opts.entityIndexCapacity ?? ENTITY_INDEX_DEFAULT_CAPACITY;
		this._storeBase = opts.storeBase ?? 0;
		this._regions = opts.regions;
		this._bindingsRegionBytes = opts.bindingsRegionBytes ?? 0;
		this._deterministic = opts.deterministic ?? false;
		this._deferred = new DeferredCommandBuffer(
			{
				settleOrder: () => this._settleCommandOrder(),
				applyAdds: () => {
					try {
						this._flushAdds();
					} finally {
						// contract: QUERY-10, BACKEND-2
						this._settleFlushDirty();
					}
				},
				applyRemoves: () => {
					try {
						this._flushRemoves();
					} finally {
						// contract: QUERY-10, BACKEND-2
						this._settleFlushDirty();
					}
				},
				applyDestroys: () => this._flushDestroys(),
				applyToggles: () => this._flushToggles(),
				structuralObserverCount: () => this._structuralObserverCount,
				toggleObserverCount: () => this._toggleObserverCount,
				structuralHooks: () => this._structuralHooks,
				unfinishedSpawns: (from) => this._unfinishedSpawns(from),
				destroyNow: (id) => {
					if (this.isAlive(id)) this.destroyEntity(id);
				}
			},
			this._obsEvents
		);
		this._snapshots = null;
		this._relations = null;
		this._events = null;
		this.eventReaders = { systems: () => [], observers: () => [] };
		try {
			this._columnStore = createColumnStore([], this._bufferAllocator, {
				storeBase: this._storeBase,
				reservedDescriptorBytes: 64 * 1024,
				entityIndexCapacity: this._entityLimit,
				eventRingCapacitySlots: EVENT_RING_DEFAULT_CAPACITY_SLOTS,
				commandRingCapacitySlots: COMMAND_RING_DEFAULT_CAPACITY_SLOTS,
				actionRingCapacitySlots: ACTION_RING_DEFAULT_CAPACITY_SLOTS,
				regions: this._regions,
				bindingsRegionBytes: this._bindingsRegionBytes
			});
		} catch (cause) {
			// contract: MEMORY-8
			throw this._explainRefusal(cause);
		}
		const views = createEntityIndexViews(
			this._columnStore.buffer,
			this._storeBase + this._columnStore.header.entityIndexOff,
			this._entityLimit
		);
		this._entityArchetypes = views.archetypes;
		this._entityRows = views.rows;
		this._entityAllocator = new EntityAllocator(
			this._entityLimit,
			views.generations,
			new Uint32Array(
				this._columnStore.buffer,
				this._storeBase +
					this._columnStore.header.entityIndexOff +
					ENTITY_INDEX_HEADER_OFFSETS.length,
				1
			),
			{
				grow: (slots) => this._growEntityIndex(slots),
				onUsedUp: () => this._warnUsedUpSlots()
			}
		);
		this._queries = new QueryRegistry({
			archetypes: () => this._archGraph.ordered,
			componentIndex: () => this._archGraph.componentIndex,
			archetypeAt: (id) => this._archGraph.get(id)
		});
		this._archGraph = new ArchetypeGraph({
			componentMetas: () => this._componentMetas,
			initialCapacity: () => this._initialCapacity,
			extendStore: (specs, room, slots) => this._extendStore(specs, room, slots),
			materialize: (id, ownedMask, layouts) => this._materializeArchetype(id, ownedMask, layouts),
			fanIntoQueries: (archetype) => this._queries.fanIn(archetype)
		});
		this._emptyArchetypeId = this._archGetOrCreateFromMask(new BitSet());
		this.frameClock = { nextTick: 0, accumulator: 0, nextStep: 0 };
	}

	private readonly _entityLimit: number;
	private get _entityIndexCapacity(): number {
		return this._entityAllocator.generations.length;
	}
	private readonly _storeBase: number;
	private readonly _regions: readonly StoreRegionSpec[] | undefined;
	private readonly _bindingsRegionBytes: number;
	private readonly _deterministic: boolean;

	public get deterministic(): boolean {
		return this._deterministic;
	}

	// contract: HASH-9
	private _assertDeterministic(method: string): void {
		if (!this._deterministic) {
			throw new ECSError(
				ECS_ERROR.DETERMINISM_DISABLED,
				`${method} requires determinism. Construct the world with ` +
					`{ deterministic: true }. The canonical-ordering determinism surface ` +
					`is opt-in: stateHash, snapshotSparse, restoreSparse.`
			);
		}
	}

	private _refreshEntityIndexViews(): void {
		const off = this._columnStore.view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
		// contract: STORE-1
		const base = this._columnStore.storeBase;
		const views = createEntityIndexViews(
			this._columnStore.buffer,
			base + off,
			entityIndexCapacity(this._columnStore.view, off)
		);
		this._entityArchetypes = views.archetypes;
		this._entityRows = views.rows;
		this._entityAllocator.replantViews(
			views.generations,
			new Uint32Array(this._columnStore.buffer, base + off + ENTITY_INDEX_HEADER_OFFSETS.length, 1)
		);
	}

	// contract: ENTITY-14
	private _handleBufferResized(): void {
		// contract: BACKEND-2
		this._rowCountsDirty = true;
		this._refreshEntityIndexViews();
		this._entityAllocator.publishLength();
		this._onBufferResized?.();
	}

	public get columnStore(): ColumnStore {
		return this._columnStore;
	}

	public regionOffset(regionId: number): number {
		const rel = findRegionOffset(this._columnStore.view, regionId);
		// contract: STORE-1, STORE-20
		return rel === 0 ? 0 : this._columnStore.storeBase + rel;
	}

	public regionHandle(regionId: number): ColumnStoreRegionHandle | null {
		const entry = findRegionEntry(this._columnStore.view, regionId);
		if (entry === null) return null;
		return {
			buffer: this._columnStore.buffer,
			view: this._columnStore.view,
			// contract: STORE-1
			offset: this._columnStore.storeBase + entry.byteOffset,
			bytes: entry.byteLength
		};
	}

	public publishRowCounts(): void {
		if (!this._rowCountsDirty) return;
		const view = this._columnStore.view;
		// contract: STORE-13
		let archAddr = view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
		const archs = this._archGraph.archetypes;
		for (let i = 0; i < archs.length; i++) {
			const a = archs[i];
			if (!a.isBufferBacked) continue;
			const columnCount = view.getUint32(
				archAddr + ARCHETYPE_DESCRIPTOR_OFFSETS.column_count,
				true
			);
			if (DEV) {
				const descArchId = view.getUint32(
					archAddr + ARCHETYPE_DESCRIPTOR_OFFSETS.archetype_id,
					true
				);
				if (descArchId !== (a.id as number)) {
					throw new Error(
						`descriptor order drift: archetypes[${i}].id=${a.id as number} but ` +
							`descriptor at +${archAddr} reports archetype_id=${descArchId}`
					);
				}
			}
			view.setUint32(
				archAddr + ARCHETYPE_DESCRIPTOR_OFFSETS.row_count,
				// contract: ROW-7
				a.hasColumns ? a.length : 0,
				true
			);
			view.setUint32(
				archAddr + ARCHETYPE_DESCRIPTOR_OFFSETS.enabled_count,
				// contract: ROW-7
				a.hasColumns ? a.enabledCount : 0,
				true
			);
			archAddr += ARCHETYPE_DESCRIPTOR_HEADER_BYTES + columnCount * COLUMN_DESCRIPTOR_BYTES;
		}
		this._rowCountsDirty = false;
	}

	// =======================================================
	// The world state hash
	// =======================================================

	private readonly _stateDigest = new StateDigest(this, (cid) => this.componentLabel(cid));

	// contract: HASH-11
	public stateHash(): number {
		this._assertDeterministic("stateHash()");
		const digest = this._stateDigest;
		// contract: ARCH-1
		let h = digest.foldArchetypes(FNV1A_OFFSET_BASIS | 0, this._archGraph.ordered);
		h = digest.foldSlots(h, this._entityAllocator);
		h = this._foldUnplacedDisabled(h);
		h = digest.foldSparse(h, this._sparseStores);
		if (this._relations !== null) h = digest.foldRelations(h, this._relations.stores);
		if (this._storages.length > 0) h = this._foldStorages(h);
		return h >>> 0;
	}

	// contract: HASH-7
	private _foldUnplacedDisabled(digest: number): number {
		const empty = this._emptyArchetype();
		if (!empty.holdsUnplacedDisabled) return digest;
		const rows = this._entityRows;
		const n = this._entityAllocator.highWater;
		let h = digest;
		let found = false;
		for (let i = 0; i < n; i++) {
			if (rows[i] !== UNPLACED_DISABLED) continue;
			found = true;
			h = mixWord(h, i);
		}
		// contract: ROW-5
		if (!found) empty.holdsUnplacedDisabled = false;
		return h;
	}

	private _emptyArchetype(): Archetype {
		return this._archGet(this._emptyArchetypeId);
	}

	private _foldStorages(digest: number): number {
		let h = digest;
		const fold = (word: number): void => {
			h = mixWord(h, word | 0);
		};
		const storages = this._storages;
		for (let s = 0; s < storages.length; s++) {
			const provider = storages[s];
			if (provider.hash === undefined) continue;
			// contract: HASH-8
			h = mixWord(h, s);
			provider.hash(fold);
		}
		return h;
	}

	// =======================================================
	// Archetype graph
	// =======================================================

	private _archGet(id: ArchetypeID): Archetype {
		return this._archGraph.get(id);
	}

	public entityIdAtRow(archetypeId: number, row: number): EntityID {
		const arch = this._archGet(archetypeId as ArchetypeID);
		if (DEV) {
			if (row < 0 || row >= arch.totalCount) {
				throw new ECSError(
					ECS_ERROR.ARCHETYPE_NOT_FOUND,
					`entity_id_at_row: archetype ${archetypeId} has ${arch.totalCount} rows, requested row ${row}`
				);
			}
		}
		return arch.entityIds[row] as EntityID;
	}

	private _archGetOrCreateFromMask(mask: BitSet): ArchetypeID {
		return this._archGraph.getOrCreateFromMask(mask);
	}

	public archCreateManyFromMasks(masks: readonly BitSet[]): ArchetypeID[] {
		if (DEV) assertNoValueRead("startup");
		return this._archGraph.getOrCreateFromMasks(masks);
	}

	private _extendStore(newSpecs: ArchetypeSpec[], room: readonly RowRoom[] = [], slots = 0): void {
		if (room.length > 0 || slots > 0) {
			this._resize(newSpecs, room, slots);
			return;
		}
		let extendResult;
		try {
			extendResult = extendColumnStore(
				this._columnStore,
				{ newArchetypes: newSpecs, existing: () => this._liveRows() },
				this._bufferAllocator
			);
		} catch (cause) {
			throw this._explainRefusal(cause);
		}
		this._columnStore = extendResult.store;
		// contract: ROW-6
		if (!extendResult.viewsPreserved) {
			const archs = this._archGraph.archetypes;
			for (let i = 0; i < archs.length; i++) {
				if (archs[i].isBufferBacked) archs[i].refreshViews(this._columnStore);
			}
		}
		this._handleBufferResized();
	}

	private _liveRows(): ArchetypeGrowSpec[] {
		const list: ArchetypeGrowSpec[] = [];
		const archs = this._archGraph.archetypes;
		for (let i = 0; i < archs.length; i++) {
			const a = archs[i];
			const storeArch = this._columnStore.archetypes.get(a.id as number);
			if (storeArch === undefined) continue;
			list.push({
				archetypeId: a.id as number,
				newRowCapacity: storeArch.rowCapacity,
				// contract: STORE-16, ROW-7
				rowCount: a.hasColumns ? a.length : 0
			});
		}
		return list;
	}

	private _resize(newSpecs: ArchetypeSpec[], room: readonly RowRoom[], slots: number): void {
		const growing = room.filter(
			({ arch, rows }) =>
				// contract: ROW-7
				arch.hasColumns &&
				arch.length + rows > this._columnStore.archetypes.get(arch.id as number)!.rowCapacity
		);
		const indexCapacity = this._indexCapacityFor(slots);
		if (newSpecs.length === 0 && growing.length === 0 && indexCapacity === 0) return;
		let resized;
		try {
			resized = this._growWithShare((share) => {
				const grown: ArchetypeGrowSpec[] = [];
				for (const { arch, rows } of growing) {
					const { rowCapacity } = this._columnStore.archetypes.get(arch.id as number)!;
					grown.push({
						archetypeId: arch.id as number,
						// contract: MEMORY-9
						newRowCapacity: this._grownCapacity(rowCapacity, arch.length + rows, share, grown),
						rowCount: arch.length
					});
				}
				return resizeColumnStore(
					this._columnStore,
					{ newArchetypes: newSpecs, grown, indexCapacity, existing: () => this._liveRows() },
					this._bufferAllocator
				);
			});
		} catch (cause) {
			// contract: ENTITY-15
			throw indexCapacity > 0
				? this._explainSlots(cause, indexCapacity)
				: this._explainRefusal(cause);
		}
		this._columnStore = resized.store;
		// contract: ROW-6
		const moved = resized.viewsPreserved
			? growing.map(({ arch }) => arch)
			: this._archGraph.archetypes;
		for (const arch of moved) if (arch.isBufferBacked) arch.refreshViews(this._columnStore);
		this._handleBufferResized();
	}

	private _materializeArchetype(
		id: ArchetypeID,
		ownedMask: BitSet,
		layouts: ArchetypeColumnLayout[]
	): Archetype {
		const archetype = Archetype.fromColumnStore(
			id,
			ownedMask,
			layouts,
			this._columnStore,
			id as number
		);
		archetype.growHandler = this._growHandler;
		archetype.follow(this);
		// contract: CHANGE-17
		if (this.anyDirtyTracked) {
			const cids = this._dirtyTrackedCids;
			for (let i = 0; i < cids.length; i++) archetype.installTicks(cids[i]);
		}
		return archetype;
	}

	private _archResolveAdd(archetypeId: ArchetypeID, componentId: ComponentID): ArchetypeID {
		return this._archGraph.resolveAdd(archetypeId, componentId);
	}

	private _archResolveRemove(archetypeId: ArchetypeID, componentId: ComponentID): ArchetypeID {
		return this._archGraph.resolveRemove(archetypeId, componentId);
	}

	// =======================================================
	// Entity lifecycle
	// =======================================================

	public createEntity(): EntityID {
		if (DEV) assertNoValueRead("spawn");
		const id = this._entityAllocator.alloc();
		const index = this._entityAllocator.lastIndex;

		// contract: ENTITY-7
		this._entityArchetypes[index] = this._emptyArchetypeId;
		this._entityRows[index] = UNASSIGNED;

		return id;
	}

	// =======================================================
	// Template and direct spawn
	// =======================================================

	private _allocEntity(): EntityID {
		return this._entityAllocator.alloc();
	}

	private _assertEntityIndexCapacity(count: number): void {
		this._entityAllocator.assertCapacity(count);
	}

	public createTemplate(items: readonly TemplateEntryData[]): Template {
		if (DEV) assertNoValueRead("template");
		// contract: COMP-2
		const entries = this._readEntries(items);
		const mask = new BitSet();
		for (const { def } of entries) if (!isSparseDef(def)) mask.set(def.id);
		const archetypeId = this._archGetOrCreateFromMask(mask);
		const arch = this._archGet(archetypeId);

		const flatCount = arch.flatColumns.length;
		const flatValues = new Array<number>(flatCount).fill(0);
		const sparse: TemplateSparseRow[] = [];
		let sparseBase = flatCount;
		const overrideIndex = new Map<string, number>();
		const defs: ComponentDef[] = new Array(entries.length);

		for (let i = 0; i < entries.length; i++) {
			const def = entries[i].def;
			defs[i] = def;
			if (isSparseDef(def)) {
				const store = this._sparseStoreOf(def);
				const given: Record<string, number | undefined> = entries[i].values ?? EMPTY_VALUES;
				const names = store.fieldNames;
				for (let j = 0; j < names.length; j++)
					// contract: SPAWN-1
					overrideIndex.set(
						names[j],
						overrideIndex.has(names[j]) ? TEMPLATE_OVERRIDE_AMBIGUOUS : sparseBase + j
					);
				// contract: COMP-1
				sparse.push({ store, base: sparseBase, row: names.map((name) => fieldValue(given, name)) });
				sparseBase += names.length;
				continue;
			}
			const cid = def.id;
			const meta = this._componentMetas[cid as number];
			if (meta === undefined) {
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`template: component ${cid as number} is not registered`
				);
			}
			const vals: Record<string, number | undefined> = entries[i].values ?? EMPTY_VALUES;
			const base = arch.colOffset[cid as number];
			for (let j = 0; j < meta.fieldNames.length; j++) {
				const name = meta.fieldNames[j];
				// contract: COMP-1
				flatValues[base + j] = fieldValue(vals, name);
				// contract: SPAWN-1
				overrideIndex.set(name, overrideIndex.has(name) ? TEMPLATE_OVERRIDE_AMBIGUOUS : base + j);
			}
		}

		return {
			archetypeId,
			flatValues,
			// contract: ROW-8
			flatBits: arch.widthBits(flatValues),
			overrideIndex,
			defs,
			sparse: sparse.length > 0 ? sparse : null
		};
	}

	// contract: SPAWN-1
	private _resolveOverrideColumn(p: Template, key: string): number {
		const idx = p.overrideIndex.get(key);
		if (idx === undefined) {
			if (DEV) {
				throw new ECSError(
					ECS_ERROR.FIELD_NOT_REGISTERED,
					`template override: no field "${key}" in this template`
				);
			}
			return -1;
		}
		if (idx === TEMPLATE_OVERRIDE_AMBIGUOUS) {
			if (DEV) {
				throw new ECSError(
					ECS_ERROR.FIELD_NOT_REGISTERED,
					`template override: field "${key}" is ambiguous (owned by more than one component in this template); set it via the template defaults instead of a flat override`
				);
			}
			return -1;
		}
		return idx;
	}

	private _applyOverrides(
		arch: Archetype,
		start: number,
		count: number,
		p: Template,
		overrides: Record<string, number | undefined>
	): void {
		// contract: COMP-3
		if (DEV) duringValues(() => this._writeOverrides(arch, start, count, p, overrides));
		else this._writeOverrides(arch, start, count, p, overrides);
	}

	private _writeOverrides(
		arch: Archetype,
		start: number,
		count: number,
		p: Template,
		overrides: Record<string, number | undefined>
	): void {
		for (const key in overrides) {
			// contract: SPAWN-2
			if (key === "__cols") {
				this._writeOverrides(arch, start, count, p, plainValues(overrides));
				return;
			}
			const v = overrides[key];
			// contract: SPAWN-2
			if (v === undefined) continue;
			const idx = this._resolveOverrideColumn(p, key);
			if (idx < 0 || idx >= p.flatValues.length) continue;
			if (count === 1) arch.writeFlatElem(idx, start, v);
			else arch.flatColumns[idx].buf.fill(v, start, start + count);
		}
	}

	private _stageSparseRows(
		p: Template,
		overrides: Record<string, number | undefined> | undefined
	): void {
		// contract: COMP-3
		if (DEV) duringValues(() => this._readSparseRows(p, overrides));
		else this._readSparseRows(p, overrides);
	}

	private _readSparseRows(
		p: Template,
		overrides: Record<string, number | undefined> | undefined
	): void {
		const parts = p.sparse!;
		for (let s = 0; s < parts.length; s++) {
			const { store, base, row } = parts[s];
			store.stageRow(row);
			if (overrides === undefined) continue;
			for (const key in overrides) {
				// contract: SPAWN-2
				if (key === "__cols") {
					this._readSparseRows(p, plainValues(overrides));
					return;
				}
				const v = overrides[key];
				// contract: SPAWN-2
				if (v === undefined) continue;
				const f = this._resolveOverrideColumn(p, key) - base;
				if (f >= 0 && f < row.length) store.stageField(f, v);
			}
		}
	}

	public spawnSparse(p: Template, overrides?: Record<string, number | undefined>): EntityID {
		if (DEV) assertNoValueRead("spawn");
		const sparse = p.sparse!;
		// contract: COMP-2
		this._stageSparseRows(p, overrides);
		const id = this.spawn(p, overrides);
		const index = getEntityIndex(id);
		for (let s = 0; s < sparse.length; s++) sparse[s].store.commitStaged(index);
		return id;
	}

	public spawn(p: Template, overrides?: Record<string, number | undefined>): EntityID {
		if (DEV) assertNoValueRead("spawn");
		const arch = this._archGraph.archetypes[p.archetypeId as number];
		if (overrides !== undefined && arch.materializesRows)
			return this._spawnWith(p, arch, overrides);
		// contract: ENTITY-5
		if (arch.materializesRows && arch.isFull) this._reserveNew(arch, 1);
		const id = this._allocEntity();
		const idx = this._entityAllocator.lastIndex;
		// contract: ENTITY-7
		if (!arch.materializesRows) {
			this._entityArchetypes[idx] = p.archetypeId as number;
			this._entityRows[idx] = UNASSIGNED;
			return id;
		}
		const pre = arch.length;
		const preE = arch.enabledCount;
		const row = arch.addEntityWithBits(id, p.flatBits, this.changeTick, this._entityRows);
		this._entityArchetypes[idx] = p.archetypeId as number;
		this._entityRows[idx] = row;
		this._onArchGrow(arch, pre, preE);
		return id;
	}

	// contract: ENTITY-5
	private _reserveNew(arch: Archetype, count: number): void {
		const slots = this._entityAllocator.slotsFor(count);
		if (slots > 0) this._resize([], [{ arch, rows: count }], slots);
		arch.reserveRows(count);
	}

	private _spawnWith(
		p: Template,
		arch: Archetype,
		overrides: Record<string, number | undefined>
	): EntityID {
		// contract: ENTITY-5
		if (arch.isFull || this._entityAllocator.isSpent) this._reserveNew(arch, 1);
		const staged = arch.stageBits(p.flatBits);
		// contract: COMP-2
		this._applyOverrides(arch, staged, 1, p, overrides);
		const id = this._allocEntity();
		this._placeStaged(arch, staged, id, this._entityAllocator.lastIndex, false);
		return id;
	}

	private _placeStaged(
		arch: Archetype,
		staged: number,
		id: EntityID,
		index: number,
		disabled: boolean
	): void {
		const pre = arch.length;
		const preE = arch.enabledCount;
		const row = arch.commitRow(staged, id, disabled, this.changeTick, this._entityRows);
		this._entityArchetypes[index] = arch.id;
		this._entityRows[index] = row;
		this._onArchGrow(arch, pre, preE);
	}

	public nextArchetype(from: Archetype | null, def: ComponentDef): Archetype | null {
		const arch = from ?? this._emptyArchetype();
		if (isSparseDef(def) || arch.hasComponent(def.id)) return arch;
		const next = arch.getEdge(def.id)?.add ?? null;
		return next === null ? null : this._archGet(next);
	}

	public plantBundle(items: readonly BundleOrDef[]): void {
		let id = this._emptyArchetypeId;
		const defs = items.map((item) => bundleDef(item));
		const masks = this._masksOnTheWay(this._archGet(id), defs);
		const last = masks.length - 1;
		// contract: ENTITY-5, ARCH-5
		const slots = this._entityAllocator.slotsFor(1);
		this._archGraph.getOrCreateFromMasks(masks, (i) => (i === last ? 1 : 0), slots);
		for (let i = 0; i < items.length; i++) {
			const def = bundleDef(items[i]);
			if (!isSparseDef(def)) id = this._archResolveAdd(id, def.id);
		}
	}

	private _masksOnTheWay(from: Archetype, defs: readonly ComponentDef[]): BitSet[] {
		const masks: BitSet[] = [];
		let { mask } = from;
		for (const def of defs) {
			if (isSparseDef(def) || mask.has(def.id as number)) continue;
			mask = mask.copyWithSet(def.id as number);
			masks.push(mask);
		}
		return masks;
	}

	public stageBundle(arch: Archetype | null): number {
		if (DEV) assertNoValueRead("spawnBundle");
		if (arch === null || !arch.materializesRows) return NO_ROW;
		// contract: ENTITY-5
		if (arch.isFull || this._entityAllocator.isSpent) this._reserveNew(arch, 1);
		return arch.stageRow();
	}

	public stageBundleValues(
		arch: Archetype | null,
		staged: number,
		def: ComponentDef,
		values: Readonly<Record<string, number>>
	): void {
		if (isSparseDef(def)) this._sparseStoreOf(def).stageValues(values);
		else arch!.stageFields(staged, def.id, values);
	}

	public commitBundle(arch: Archetype | null, staged: number): EntityID {
		const id = this.createEntity();
		if (staged !== NO_ROW)
			this._placeStaged(arch!, staged, id, this._entityAllocator.lastIndex, false);
		return id;
	}

	public commitSparse(id: EntityID, def: SparseComponentDef): void {
		this._sparseStoreOf(def).commitStaged(getEntityIndex(id));
	}

	private _readEntries(
		entries: readonly TemplateEntryData[]
	): { def: ComponentDef; values: Record<string, number> }[] {
		return entries.map(({ def, values }) => ({ def, values: this.readValues(def, values) }));
	}

	public readValues(
		def: ComponentDef,
		values: Readonly<Record<string, number>> = EMPTY_VALUES
	): Record<string, number> {
		const names = this._fieldNamesOf(def);
		const copy = new PlainValues();
		try {
			// contract: COMP-3
			if (DEV) enterValues();
			for (let i = 0; i < names.length; i++) {
				const v = values[names[i]];
				if (typeof v === "number" || (v !== undefined && holdsField(values, names[i])))
					copy[names[i]] = v;
			}
			if (DEV) leaveValues();
		} catch (error) {
			if (DEV) leaveValues();
			// contract: COMP-1
			return this.readValues(def, valuesAfterThrow(values, error));
		}
		return copy;
	}

	private _fieldNamesOf(def: ComponentDef): readonly string[] {
		const holder = isSparseDef(def)
			? this._sparseStores[sparseIdOf(def)]
			: this._componentMetas[def.id as number];
		return holder === undefined ? NO_NAMES : holder.fieldNames;
	}

	public spawnMany(
		p: Template,
		count: number,
		overrides?: Record<string, number | undefined>
	): EntityID[] {
		if (DEV) assertNoValueRead("spawnMany");
		if (count <= 0) return [];
		const arch = this._archGraph.archetypes[p.archetypeId as number];
		const placed = arch.materializesRows;
		// contract: ENTITY-5
		if (placed) this._reserveNew(arch, count);
		else this._assertEntityIndexCapacity(count);
		const start = placed ? arch.stageValues(count, p.flatValues) : 0;
		// contract: COMP-2
		if (placed && overrides !== undefined) this._applyOverrides(arch, start, count, p, overrides);
		if (p.sparse !== null) this._stageSparseRows(p, overrides);
		const out: EntityID[] = new Array(count);
		for (let i = 0; i < count; i++) {
			out[i] = this._allocEntity();
		}
		if (p.sparse !== null) {
			for (let s = 0; s < p.sparse.length; s++) {
				const store = p.sparse[s].store;
				for (let i = 0; i < count; i++) store.commitStaged(getEntityIndex(out[i]));
			}
		}
		// contract: ENTITY-14
		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;
		// contract: ENTITY-7
		if (!placed) {
			for (let i = 0; i < count; i++) {
				const eIdx = getEntityIndex(out[i]);
				entArch[eIdx] = p.archetypeId as number;
				entRow[eIdx] = UNASSIGNED;
			}
			return out;
		}
		// contract: ROW-2
		if (arch.disabledCount > 0) {
			for (let i = 0; i < count; i++)
				this._placeStaged(arch, start + i, out[i], getEntityIndex(out[i]), false);
			return out;
		}
		const pre = arch.length;
		const preE = arch.enabledCount;
		arch.commitRows(start, out, this.changeTick);
		for (let i = 0; i < count; i++) {
			const eIdx = getEntityIndex(out[i]);
			entArch[eIdx] = p.archetypeId as number;
			entRow[eIdx] = start + i;
		}
		this._onArchGrow(arch, pre, preE);
		return out;
	}

	public destroyEntity(id: EntityID): void {
		if (DEV) assertNoValueRead("despawn");
		if (!this.isAlive(id)) {
			if (DEV) throw entityNotAliveError("destroyEntity", id);
			return;
		}
		if (DEV) this._assertOffWalks(id);

		if (this._relations === null || !this._relations.isTarget(id)) {
			this._destroyOne(id, null);
			return;
		}

		const work: EntityID[] = [id];
		// contract: ENTITY-17
		for (let i = 0; i < work.length; i++) {
			const next = work[i];
			if (this.isAlive(next)) this._destroyOne(next, work);
		}
	}

	private _destroyOne(id: EntityID, cascade: EntityID[] | null): void {
		const index = getEntityIndex(id);
		const row = this._entityRows[index];

		if (row >= 0) {
			const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
			arch.removeRow(row, this._entityRows);
			this._onArchShrink(arch);
		}

		this._entityArchetypes[index] = UNASSIGNED;
		this._entityRows[index] = UNASSIGNED;

		const rel = this._relations;
		if (rel !== null && rel.count > 0) {
			// contract: ENTITY-11
			rel.purgeSource(id);
			if (cascade !== null && rel.isTarget(id)) rel.cleanupTarget(id, cascade);
		}
		if (this._sparseStores.length > 0) this._purgeSparse(index);
		if (this._purgers.length > 0) this._purgeStorages(id);

		// contract: ENTITY-10
		this._entityAllocator.release(index, getEntityGeneration(id));
	}

	public isAlive(id: StoredEntity): boolean {
		return this._liveIndex(id) >= 0;
	}

	private _liveIndex(id: StoredEntity): number {
		const raw = (id as number) | 0;
		// contract: ENTITY-13
		if (raw !== id) return -1;
		const generation = raw >> INDEX_BITS;
		// contract: ENTITY-2
		if (generation === RETIRED_GENERATION) return -1;
		const index = raw & INDEX_MASK;
		const alloc = this._entityAllocator;
		// contract: ENTITY-12
		if (index >= alloc.highWater || alloc.generations[index] !== generation) return -1;
		return index;
	}

	public get entityCount(): number {
		return this._entityAllocator.aliveCount;
	}

	// contract: QUERY-10, BACKEND-2
	private _onArchShrink(arch: Archetype): void {
		this._rowCountsDirty = true;
		if (arch.enabledCount === 0) staleQueryLists(arch);
	}

	// contract: QUERY-10, BACKEND-2
	private _onArchGrow(arch: Archetype, preLen: number, preEnabled: number): void {
		this._rowCountsDirty = true;
		if (preLen === 0 || (preEnabled === 0 && arch.enabledCount !== 0)) staleQueryLists(arch);
	}

	// contract: QUERY-10, BACKEND-2
	private _onArchEnabledChange(arch: Archetype, preEnabled: number): void {
		this._rowCountsDirty = true;
		if ((preEnabled === 0) !== (arch.enabledCount === 0)) staleQueryLists(arch);
	}

	// =======================================================
	// Entity enable and disable
	// =======================================================

	public disableEntity(id: EntityID): void {
		if (DEV) assertNoValueRead("disable");
		if (!this.isAlive(id)) {
			if (DEV) throw entityNotAliveError("disableEntity", id);
			return;
		}
		const index = getEntityIndex(id);
		const row = this._entityRows[index];
		if (row < 0) {
			// contract: ENTITY-7
			this._entityRows[index] = UNPLACED_DISABLED;
			// contract: ROW-5
			this._emptyArchetype().holdsUnplacedDisabled = true;
			this._emptyArchetype().stampRowsMoved();
			return;
		}
		const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
		if (row >= arch.enabledCount) return;
		const preEnabled = arch.enabledCount;
		arch.disableRow(row, this._entityRows);
		this._onArchEnabledChange(arch, preEnabled);
	}

	public enableEntity(id: EntityID): void {
		if (DEV) assertNoValueRead("enable");
		if (!this.isAlive(id)) {
			if (DEV) throw entityNotAliveError("enableEntity", id);
			return;
		}
		const index = getEntityIndex(id);
		const row = this._entityRows[index];
		if (row < 0) {
			// contract: ENTITY-7
			if (row !== UNPLACED_DISABLED) return;
			this._entityRows[index] = UNASSIGNED;
			this._emptyArchetype().stampRowsMoved();
			// contract: CHANGE-12
			this._noteSparseEnabled(index);
			return;
		}
		const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
		if (row < arch.enabledCount) return;
		const preEnabled = arch.enabledCount;
		arch.enableRow(row, this._entityRows);
		this._onArchEnabledChange(arch, preEnabled);
		const cids = arch.columnIds;
		// contract: CHANGE-12
		for (let i = 0; i < cids.length; i++) {
			// contract: CHANGE-14
			arch.changedTick[cids[i]] = this.changeTick;
			// contract: ROW-1
			this._noteWrite(cids[i], arch, this._entityRows[index], id);
		}
		// contract: CHANGE-12
		this._noteSparseEnabled(index);
	}

	public isDisabled(id: EntityID): boolean {
		if (!this.isAlive(id)) {
			if (DEV) throw entityNotAliveError("isDisabled", id);
			return false;
		}
		const index = getEntityIndex(id);
		const row = this._entityRows[index];
		// contract: ENTITY-7
		if (row < 0) return row === UNPLACED_DISABLED;
		const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
		return row >= arch.enabledCount;
	}

	private _flushEpoch = 0;
	private readonly _flushTouched: Archetype[] = [];

	// contract: QUERY-10, BACKEND-2
	private _settleFlushDirty(): void {
		const touched = this._flushTouched;
		if (touched.length === 0) return;
		this._rowCountsDirty = true;
		for (let i = 0; i < touched.length; i++) {
			const arch = touched[i];
			if (
				(arch.flushPreLen === 0) !== (arch.length === 0) ||
				(arch.flushPreEnabled === 0) !== (arch.enabledCount === 0)
			)
				staleQueryLists(arch);
		}
		emptyArray(touched);
		this._flushEpoch++;
	}

	// =======================================================
	// Deferred destruction
	// =======================================================

	public destroyEntityDeferred(id: EntityID): void {
		if (DEV) assertNoValueRead("commands.despawn");
		if (DEV && !this.isAlive(id)) throw entityNotAliveError("destroyEntityDeferred", id);
		this._deferred.queueDestroy(id);
	}

	public disableEntityDeferred(id: EntityID): void {
		if (DEV) assertNoValueRead("commands.disable");
		if (DEV && !this.isAlive(id)) throw entityNotAliveError("disableEntityDeferred", id);
		this._deferred.queueToggle(id, true);
	}

	public enableEntityDeferred(id: EntityID): void {
		if (DEV) assertNoValueRead("commands.enable");
		if (DEV && !this.isAlive(id)) throw entityNotAliveError("enableEntityDeferred", id);
		this._deferred.queueToggle(id, false);
	}

	private _flushToggles(): void {
		const ids = this._deferred.toggleIds;
		const dis = this._deferred.toggleDisable;
		// contract: DEFER-18
		const n = this._deferred.toggleLen;
		const collecting = this._toggleObserverCount > 0;

		if (!collecting) {
			for (let i = 0; i < n; i++) {
				const id = ids[i];
				if (!this.isAlive(id)) continue;
				if (dis[i]) this.disableEntity(id);
				else this.enableEntity(id);
			}
			this._deferred.clearToggles();
			return;
		}

		// contract: DEFER-14
		const init = this._toggleInitial;
		init.clear();
		for (let i = 0; i < n; i++) {
			const id = ids[i];
			if (!this.isAlive(id)) continue;
			if (!init.has(id)) init.set(id, this.isDisabled(id));
		}
		for (let i = 0; i < n; i++) {
			const id = ids[i];
			if (!this.isAlive(id)) continue;
			if (dis[i]) this.disableEntity(id);
			else this.enableEntity(id);
		}
		this._deferred.clearToggles();
		for (const [id, wasDisabled] of init) {
			if (!this.isAlive(id)) continue;
			const nowDisabled = this.isDisabled(id);
			if (wasDisabled === nowDisabled) continue;
			this._collectToggle(id, nowDisabled);
		}
		init.clear();
	}

	private _collectToggle(id: EntityID, nowDisabled: boolean): void {
		const index = getEntityIndex(id);
		if (this._entityRows[index] < 0) return;
		const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
		this._collectToggleEid = id as number;
		arch.mask.forEach(nowDisabled ? this._collectDisableBit : this._collectEnableBit);
	}

	public get pendingToggleCount(): number {
		return this._deferred.toggleCount;
	}

	// contract: PHASE-8
	public openQueuedFlush(): Heard | null {
		if (this._deferred.waiting === 0) return null;
		this._deferred.waiting = 0;
		return this.openHeardFlush();
	}

	public beginRun(): void {
		this._deferred.beginRun();
	}

	public flushDestroys(): void {
		this._deferred.flushDestroys();
	}

	private _flushDestroys(): void {
		const deferred = this._deferred;
		if (deferred.destroyLen === 0) return;
		const buf = deferred.destroyIds;
		if (DEV)
			for (let i = 0; i < deferred.destroyLen; i++)
				if (this.isAlive(buf[i])) this._assertOffWalks(buf[i]);

		const alloc = this._entityAllocator;
		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;
		const entGens = alloc.generations;
		const archs = this._archGraph.archetypes;
		const hw = alloc.highWater;

		let removedRow = false;

		const hasSparse = this._sparseStores.length > 0;
		const relations = this._relations;
		const hasRelations = relations !== null && relations.count > 0;
		const hasTargetCleanup = hasRelations && relations!.hasTargetCleanup;
		const cascade: EntityID[] | null = hasTargetCleanup ? [] : null;
		const collecting = this._structuralObserverCount > 0;
		const hasPurgers = this._purgers.length > 0;

		// contract: ENTITY-17
		for (let i = 0; i < deferred.destroyLen; i++) {
			const eid = buf[i];
			const idx = (eid as number) & INDEX_MASK;
			const gen = (eid as number) >> INDEX_BITS;
			// contract: ENTITY-12
			if (idx >= hw || entGens[idx] !== gen) continue;

			const row = entRow[idx];
			if (row >= 0) {
				const arch = archs[entArch[idx] as ArchetypeID];
				// contract: DEFER-17
				if (collecting) {
					this._collectDestroyEid = eid as number;
					arch.mask.forEach(this._collectDestroyRemoveBit);
				}
				arch.removeRow(row, entRow);
				removedRow = true;
				// contract: QUERY-10
				if (arch.enabledCount === 0) staleQueryLists(arch);
			}

			// contract: ENTITY-11
			if (hasRelations) relations!.purgeSource(eid);
			if (cascade !== null && relations!.isTarget(eid)) {
				relations!.cleanupTarget(eid, cascade);
				for (let c = 0; c < cascade.length; c++) deferred.queueDestroy(cascade[c]);
				cascade.length = 0;
			}
			if (hasSparse) this._purgeSparse(idx);
			if (hasPurgers) this._purgeStorages(eid);

			entArch[idx] = UNASSIGNED;
			entRow[idx] = UNASSIGNED;
			// contract: ENTITY-10
			alloc.release(idx, gen);
		}

		deferred.clearDestroys();
		// contract: BACKEND-2
		if (removedRow) this._rowCountsDirty = true;
	}

	private _purgeStorages(id: EntityID): void {
		const purgers = this._purgers;
		for (let p = 0; p < purgers.length; p++) purgers[p].purge!(id);
	}

	public get pendingDestroyCount(): number {
		return this._deferred.destroyCount;
	}

	// =======================================================
	// Deferred structural changes
	// =======================================================

	public get hasPendingCommands(): boolean {
		return this._deferred.pendingCount > 0;
	}

	public hasPendingAdd(entityId: EntityID, def: ComponentDef): boolean {
		return this._deferred.hasAdd(entityId, def);
	}

	public addComponentDeferred(entityId: EntityID, def: ComponentDef<Record<string, never>>): void;
	public addComponentDeferred<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		values: FieldValues<S>
	): void;
	public addComponentDeferred(
		entityId: EntityID,
		def: ComponentDef,
		values?: Record<string, number>
	): void {
		if (DEV && !this.isAlive(entityId))
			throw entityNotAliveError("addComponentDeferred", entityId, this.componentLabel(def.id));
		this._deferred.queueAdd(entityId, def, this._fieldNamesOf(def), values ?? EMPTY_VALUES);
	}

	public queueSpawnAdd(def: ComponentDef, values: Readonly<Record<string, number>>): void {
		this._deferred.queueAdd(NO_ENTITY, def, this._fieldNamesOf(def), values);
	}

	public openAdds(): number {
		if (DEV) assertNoValueRead("commands.add");
		return this._deferred.addLen;
	}

	public dropAdds(from: number): void {
		this._deferred.dropAdds(from);
	}

	public removeComponentDeferred(entityId: EntityID, def: ComponentDef): void {
		if (DEV) assertNoValueRead("commands.remove");
		if (DEV && !this.isAlive(entityId))
			throw entityNotAliveError("removeComponentDeferred", entityId, this.componentLabel(def.id));
		this._deferred.queueRemove(entityId, def);
	}

	public spawnDeferred(adds: number): EntityID {
		const id = this.createEntity();
		this._deferred.nameAdds(adds, id);
		// contract: DEFER-9, DEFER-10
		this._deferred.queueSpawn(id);
		return id;
	}

	// contract: DEFER-9, DEFER-10
	private _unfinishedSpawns(from: number): EntityID[] {
		const { spawnIds, spawnLen, addIds, addDefs, addLen } = this._deferred;
		if (from >= spawnLen) return [];
		const finished = new Map<EntityID, boolean>();
		for (let i = from; i < spawnLen; i++) finished.set(spawnIds[i], false);
		for (let i = addLen - 1; i >= 0; i--)
			if (finished.has(addIds[i])) finished.set(addIds[i], true);
		for (let i = 0; i < addLen; i++) {
			const id = addIds[i];
			if (finished.get(id) === true && !this._holds(id, addDefs[i])) finished.set(id, false);
		}
		const out: EntityID[] = [];
		for (const [id, done] of finished) if (!done && this.isAlive(id)) out.push(id);
		return out;
	}

	private _holds(id: EntityID, def: ComponentDef): boolean {
		if (!this.isAlive(id)) return false;
		if (isSparseDef(def)) return this._sparseStoreOf(def)?.has(getEntityIndex(id)) === true;
		return this.hasComponent(id, def);
	}

	public beginFrame(): void {
		if (DEV) assertNoValueRead("update");
		this._deferred.begin();
	}

	public abandonFrame(): void {
		this._dropHeard();
		this._deferred.abandon();
		// contract: PHASE-7
		this.advanceChangeTick();
	}

	public flushStructural(): void {
		if (DEV) assertNoValueRead("flush");
		this._deferred.flushStructural();
	}

	private _settleRemoved = new Uint8Array(0);
	private _settleSlots = new Int32Array(0);
	private _settleWins = new Int32Array(0);
	private _settleDrop = new Uint8Array(0);
	private _settledAdds: Uint8Array | null = null;

	// contract: DEFER-7
	private _settleCommandOrder(): void {
		const { addIds, addDefs, addValues, removeIds, removeDefs, removeAt } = this._deferred;
		const addLen = this._deferred.addLen;
		const removeLen = this._deferred.removeLen;
		const metas = this._componentMetas;
		const compCount = SPARSE_ID_BASE + this._sparseStores.length;
		if (this._settleRemoved.length < compCount) this._settleRemoved = new Uint8Array(compCount);
		const removed = this._settleRemoved.fill(0);
		for (let i = 0; i < removeLen; i++) removed[removeDefs[i].id as number] = 1;
		let shared = 0;
		for (let i = 0; i < addLen; i++) shared += removed[addDefs[i].id as number];

		if (shared > 0) {
			let size = 16;
			while (size < shared * 2) size *= 2;
			if (this._settleSlots.length < size) {
				this._settleSlots = new Int32Array(size);
				this._settleWins = new Int32Array(size);
			} else {
				this._settleSlots.fill(0, 0, size);
				this._settleWins.fill(0, 0, size);
			}
			const slots = this._settleSlots;
			const wins = this._settleWins;
			const mask = size - 1;
			const find = (id: EntityID, cid: number): number => {
				let s = Math.imul((id as number) ^ (cid << 24), 0x9e3779b1);
				s = (s ^ (s >>> 15)) & mask;
				for (;;) {
					const a = slots[s];
					if (a === 0 || (addIds[a - 1] === id && (addDefs[a - 1].id as number) === cid)) return s;
					s = (s + 1) & mask;
				}
			};
			for (let i = 0; i < addLen; i++) {
				const cid = addDefs[i].id as number;
				if (removed[cid] === 1) slots[find(addIds[i], cid)] = i + 1;
			}
			const collecting = this._structuralObserverCount > 0;
			const ev = this._obsEvents;
			let keptRemoves = removeLen;
			for (let i = removeLen - 1; i >= 0; i--) {
				const id = removeIds[i];
				const def = removeDefs[i];
				const cid = def.id as number;
				const slot = find(id, cid);
				const add = slots[slot];
				if (add === 0) {
					removeIds[--keptRemoves] = id;
					removeDefs[keptRemoves] = def;
					continue;
				}
				if (wins[slot] === 0) {
					wins[slot] = add - 1 >= removeAt[i] ? removeAt[i] + 1 : -1;
					if (
						wins[slot] > 0 &&
						collecting &&
						!isSparseDef(def) &&
						this.isAlive(id) &&
						this.hasComponent(id, def)
					) {
						if (metas[cid].obsRem) {
							ev.remComp[ev.remLen] = cid;
							ev.remEid[ev.remLen] = id as number;
							ev.remLen++;
						}
						if (metas[cid].obsAdd) {
							ev.addComp[ev.addLen] = cid;
							ev.addEid[ev.addLen] = id as number;
							ev.addLen++;
						}
					}
				}
				if (wins[slot] === -1) {
					removeIds[--keptRemoves] = id;
					removeDefs[keptRemoves] = def;
				}
			}
			if (keptRemoves > 0) {
				for (let i = keptRemoves; i < removeLen; i++) {
					removeIds[i - keptRemoves] = removeIds[i];
					removeDefs[i - keptRemoves] = removeDefs[i];
				}
				this._deferred.removeLen = removeLen - keptRemoves;
			}
			const drop =
				this._settleDrop.length >= addLen
					? this._settleDrop
					: (this._settleDrop = new Uint8Array(addLen * 2));
			for (let i = 0; i < addLen; i++) {
				const cid = addDefs[i].id as number;
				drop[i] = 0;
				if (removed[cid] !== 1) continue;
				const slot = find(addIds[i], cid);
				const verdict = wins[slot];
				if (verdict === 0) continue;
				drop[i] = verdict === -1 ? 1 : 2;
				if (verdict > 0 && i >= verdict - 1) wins[slot] = 0;
			}
			let kept = 0;
			for (let i = 0; i < addLen; i++) {
				if (drop[i] === 1) continue;
				drop[kept] = drop[i];
				addIds[kept] = addIds[i];
				addDefs[kept] = addDefs[i];
				addValues[kept++] = addValues[i];
			}
			if (kept === 0) this._deferred.clearAdds();
			else {
				this._deferred.addLen = kept;
				this._settledAdds = drop;
			}
			// contract: PRIMITIVE-9
			if (size > 2 * MAX_KEPT_ENTRIES) {
				this._settleSlots = new Int32Array(0);
				this._settleWins = new Int32Array(0);
			}
			// contract: PRIMITIVE-9
			if (addLen > MAX_KEPT_ENTRIES) this._settleDrop = new Uint8Array(0);
		}
		removeAt.fill(0, 0, this._deferred.removeLen);
	}

	private _flushAdds(): void {
		const ids = this._deferred.addIds;
		const defs = this._deferred.addDefs;
		const valueAt = this._deferred.addValues;
		const vals = this._deferred.values;
		// contract: DEFER-18
		const n = this._deferred.addLen;

		let entArch = this._entityArchetypes;
		let entRow = this._entityRows;
		let entGens = this._entityAllocator.generations;
		const archs = this._archGraph.archetypes;
		const metas = this._componentMetas;
		const hw = this._entityAllocator.highWater;
		const tick = this.changeTick;
		const epoch = this._flushEpoch;
		const touched = this._flushTouched;
		const collecting = this._structuralObserverCount > 0;
		const ev = this._obsEvents;
		const settled = this._settledAdds;
		// contract: DEFER-7
		this._settledAdds = null;
		let nextId = ids[0];

		for (let i = 0; i < n; i++) {
			const eid = nextId;
			if (i + 1 < n) nextId = ids[i + 1];
			const idx = (eid as number) & INDEX_MASK;
			const gen = (eid as number) >> INDEX_BITS;
			// contract: ENTITY-12
			if (idx >= hw || entGens[idx] !== gen) continue;

			// contract: DEFER-11
			if (nextId === eid && i + 1 < n) {
				const end = this._flushAddRun(i, eid, idx, settled);
				// contract: ENTITY-14
				entArch = this._entityArchetypes;
				entRow = this._entityRows;
				entGens = this._entityAllocator.generations;
				i = end - 1;
				if (end < n) nextId = ids[end];
				continue;
			}
			const def = defs[i];
			if (isSparseDef(def)) {
				const store = this._sparseStoreOf(def);
				// contract: CHANGE-11, DEFER-7
				if (settled === null || settled[i] !== 2) store.stampOverwrite(idx, tick);
				store.setRowFrom(idx, vals, valueAt[i]);
				continue;
			}
			const srcArchId = entArch[idx] as ArchetypeID;
			const compId = def.id;
			const src = archs[srcArchId];
			const meta = metas[compId as number];

			if (src.mask.has(compId as number)) {
				if (meta.fieldNames.length > 0) {
					src.writeFieldsFrom(entRow[idx], compId, vals, valueAt[i], tick);
					// contract: CHANGE-11, DEFER-7
					if (settled === null || settled[i] !== 2) this._noteWrite(compId, src, entRow[idx], eid);
				}
				continue;
			}

			const srcRow = entRow[idx];
			let tgtId = src.getEdge(compId)?.add;
			if (tgtId == null) {
				tgtId = this._archResolveAdd(srcArchId, compId);
				// contract: ENTITY-14
				entArch = this._entityArchetypes;
				entRow = this._entityRows;
				entGens = this._entityAllocator.generations;
			}
			const tgt = archs[tgtId];
			const tagOnly = !tgt.hasColumns && !src.hasColumns;

			// contract: QUERY-10
			if (srcRow >= 0 && src.flushSeenEpoch !== epoch) {
				src.flushSeenEpoch = epoch;
				src.flushPreLen = src.length;
				src.flushPreEnabled = src.enabledCount;
				touched.push(src);
			}
			// contract: QUERY-10
			if (tgt.flushSeenEpoch !== epoch) {
				tgt.flushSeenEpoch = epoch;
				tgt.flushPreLen = tgt.length;
				tgt.flushPreEnabled = tgt.enabledCount;
				touched.push(tgt);
			}

			let dstRow: number;

			if (srcRow >= 0) {
				if (tagOnly) {
					tgt.moveEntityFromTag(src, srcRow, eid, entRow);
				} else {
					const edge = src.getEdge(compId)!;
					tgt.moveEntityFrom(src, srcRow, eid, edge.addMap!, tick, entRow);
				}
				dstRow = _moveResult[0];
			} else {
				// contract: ROW-4
				const disabled = srcRow === UNPLACED_DISABLED;
				dstRow = tagOnly
					? tgt.addEntityTag(eid, entRow, disabled)
					: tgt.addEntity(eid, entRow, disabled);
			}

			if (meta.fieldNames.length > 0) {
				tgt.writeFieldsFrom(dstRow, compId, vals, valueAt[i], tick);
			}

			entArch[idx] = tgtId;
			entRow[idx] = dstRow;

			if (collecting && meta.obsAdd) {
				ev.addComp[ev.addLen] = compId as number;
				ev.addEid[ev.addLen] = eid as number;
				ev.addLen++;
			}
		}

		this._deferred.clearAdds();
		this._settleFlushDirty();
	}

	private readonly _runTargetMask: BitSet = new BitSet();
	private readonly _runHeldMask: BitSet = new BitSet();

	private _flushAddRun(
		from: number,
		eid: EntityID,
		idx: number,
		settled: Uint8Array | null
	): number {
		const { addIds, addDefs, addValues, addLen, values } = this._deferred;
		const src = this._archGraph.archetypes[this._entityArchetypes[idx]];
		let end = from;
		let dense = 0;
		let arrives = false;
		for (; end < addLen && addIds[end] === eid; end++) {
			const def = addDefs[end];
			if (isSparseDef(def)) continue;
			dense++;
			if (!src.mask.has(def.id as number)) arrives = true;
		}

		const tick = this.changeTick;
		const collecting = this._structuralObserverCount > 0;
		const watched = collecting || this.anyDirtyTracked;
		const has = watched ? src.mask.copyInto(this._runHeldMask) : null;
		// contract: ARCH-8, DEFER-11
		const arch = arrives ? this._moveAddRun(from, end, dense, eid, idx, src) : src;
		const row = this._entityRows[idx];
		const ev = this._obsEvents;
		for (let i = from; i < end; i++) {
			const def = addDefs[i];
			// contract: CHANGE-11, DEFER-7
			const replaces = settled === null || settled[i] !== 2;
			if (isSparseDef(def)) {
				const store = this._sparseStoreOf(def);
				if (replaces) store.stampOverwrite(idx, tick);
				store.setRowFrom(idx, values, addValues[i]);
				continue;
			}
			const cid = def.id as number;
			const meta = this._componentMetas[cid];
			if (meta.fieldNames.length > 0) arch.writeFieldsFrom(row, def.id, values, addValues[i], tick);
			if (has === null) continue;
			if (has.has(cid)) {
				if (meta.fieldNames.length > 0 && replaces) this._noteWrite(cid, arch, row, eid);
				continue;
			}
			has.set(cid);
			if (collecting && meta.obsAdd) {
				ev.addComp[ev.addLen] = cid;
				ev.addEid[ev.addLen] = eid as number;
				ev.addLen++;
			}
		}
		return end;
	}

	private _moveAddRun(
		from: number,
		end: number,
		dense: number,
		eid: EntityID,
		idx: number,
		src: Archetype
	): Archetype {
		const defs = this._deferred.addDefs;
		let key = dense > COMPOSITE_ADD_MAX_ENTRIES ? COMPOSITE_ADD_UNKEYABLE : dense;
		for (let i = from; i < end && key !== COMPOSITE_ADD_UNKEYABLE; i++) {
			const def = defs[i];
			if (isSparseDef(def)) continue;
			const cid = def.id as number;
			// contract: ARCH-7
			key =
				cid >= COMPOSITE_ADD_ID_STRIDE - 1
					? COMPOSITE_ADD_UNKEYABLE
					: key * COMPOSITE_ADD_ID_STRIDE + (cid + 1);
		}
		const archs = this._archGraph.archetypes;
		const known = src.getCompositeAddEdge(key);
		let tgt = known === undefined ? undefined : archs[known.target];
		if (tgt === undefined || tgt.isFull) {
			const mask = src.mask.copyInto(this._runTargetMask);
			for (let i = from; i < end; i++) if (!isSparseDef(defs[i])) mask.set(defs[i].id as number);
			const [id] = this._archGraph.getOrCreateFromMasks([mask], () => 1);
			tgt = archs[id];
			if (key !== COMPOSITE_ADD_UNKEYABLE)
				src.cacheCompositeAddEdge(key, id, src.transitionMapTo(tgt));
		}
		const map = known === undefined ? src.transitionMapTo(tgt) : known.map;

		const entRow = this._entityRows;
		const srcRow = entRow[idx];
		if (srcRow >= 0) this._touchInFlush(src);
		this._touchInFlush(tgt);
		const tagOnly = !tgt.hasColumns && !src.hasColumns;
		if (srcRow < 0) {
			// contract: ROW-4
			const disabled = srcRow === UNPLACED_DISABLED;
			entRow[idx] = tagOnly
				? tgt.addEntityTag(eid, entRow, disabled)
				: tgt.addEntity(eid, entRow, disabled);
		} else {
			if (tagOnly) tgt.moveEntityFromTag(src, srcRow, eid, entRow);
			else tgt.moveEntityFrom(src, srcRow, eid, map, this.changeTick, entRow);
			entRow[idx] = _moveResult[0];
		}
		this._entityArchetypes[idx] = tgt.id;
		return tgt;
	}

	// contract: QUERY-10
	private _touchInFlush(arch: Archetype): void {
		if (arch.flushSeenEpoch === this._flushEpoch) return;
		arch.flushSeenEpoch = this._flushEpoch;
		arch.flushPreLen = arch.length;
		arch.flushPreEnabled = arch.enabledCount;
		this._flushTouched.push(arch);
	}

	private _flushRemoves(): void {
		const ids = this._deferred.removeIds;
		const defs = this._deferred.removeDefs;
		// contract: DEFER-18
		const n = this._deferred.removeLen;

		let entArch = this._entityArchetypes;
		let entRow = this._entityRows;
		let entGens = this._entityAllocator.generations;
		const archs = this._archGraph.archetypes;
		const hw = this._entityAllocator.highWater;
		const tick = this.changeTick;
		const epoch = this._flushEpoch;
		const touched = this._flushTouched;
		const metas = this._componentMetas;
		const collecting = this._structuralObserverCount > 0;
		const ev = this._obsEvents;

		for (let i = 0; i < n; i++) {
			const eid = ids[i];
			const idx = (eid as number) & INDEX_MASK;
			const gen = (eid as number) >> INDEX_BITS;
			// contract: ENTITY-12
			if (idx >= hw || entGens[idx] !== gen) continue;

			// contract: DEFER-11
			if (i + 1 < n && ids[i + 1] === eid) {
				i = this._flushRemoveRun(i, eid, idx) - 1;
				// contract: ENTITY-14
				entArch = this._entityArchetypes;
				entRow = this._entityRows;
				entGens = this._entityAllocator.generations;
				continue;
			}
			const def = defs[i];
			if (isSparseDef(def)) {
				this._sparseStoreOf(def).removeFrom(idx, eid);
				continue;
			}
			const srcArchId = entArch[idx] as ArchetypeID;
			const compId = def.id;
			const src = archs[srcArchId];

			if (!src.mask.has(compId as number)) continue;

			let tgtId = src.getEdge(compId)?.remove;
			if (tgtId == null) {
				tgtId = this._archResolveRemove(srcArchId, compId);
				// contract: ENTITY-14
				entArch = this._entityArchetypes;
				entRow = this._entityRows;
				entGens = this._entityAllocator.generations;
			}
			const tgt = archs[tgtId];
			const srcRow = entRow[idx];
			const tagOnly = !tgt.hasColumns && !src.hasColumns;

			// contract: QUERY-10
			if (src.flushSeenEpoch !== epoch) {
				src.flushSeenEpoch = epoch;
				src.flushPreLen = src.length;
				src.flushPreEnabled = src.enabledCount;
				touched.push(src);
			}
			// contract: QUERY-10
			if (tgt.flushSeenEpoch !== epoch) {
				tgt.flushSeenEpoch = epoch;
				tgt.flushPreLen = tgt.length;
				tgt.flushPreEnabled = tgt.enabledCount;
				touched.push(tgt);
			}

			if (tagOnly) {
				tgt.moveEntityFromTag(src, srcRow, eid, entRow);
			} else {
				// contract: CHANGE-8
				this._keepRecord(compId, src, srcRow, eid, tgt);
				const edge = src.getEdge(compId)!;
				tgt.moveEntityFrom(src, srcRow, eid, edge.removeMap!, tick, entRow);
			}

			entArch[idx] = tgtId;
			entRow[idx] = _moveResult[0];

			if (collecting && metas[compId as number].obsRem) {
				ev.remComp[ev.remLen] = compId as number;
				ev.remEid[ev.remLen] = eid as number;
				ev.remLen++;
			}
		}

		this._deferred.clearRemoves();
		this._settleFlushDirty();
	}

	private _flushRemoveRun(from: number, eid: EntityID, idx: number): number {
		const { removeIds, removeDefs, removeLen } = this._deferred;
		const src = this._archGraph.archetypes[this._entityArchetypes[idx]];
		const left = src.mask.copyInto(this._runTargetMask);
		let end = from;
		let leaves = false;
		for (; end < removeLen && removeIds[end] === eid; end++) {
			const def = removeDefs[end];
			if (isSparseDef(def) || !left.has(def.id as number)) continue;
			left.clear(def.id as number);
			leaves = true;
		}
		// contract: ARCH-8, DEFER-11
		const tgt = leaves ? this._removeRunTarget(left) : src;

		const srcRow = this._entityRows[idx];
		const collecting = this._structuralObserverCount > 0;
		const ev = this._obsEvents;
		const has = src.mask.copyInto(this._runHeldMask);
		for (let i = from; i < end; i++) {
			const def = removeDefs[i];
			if (isSparseDef(def)) {
				this._sparseStoreOf(def).removeFrom(idx, eid);
				continue;
			}
			const cid = def.id as number;
			if (!has.has(cid)) continue;
			has.clear(cid);
			// contract: CHANGE-8
			this._keepRecord(cid, src, srcRow, eid, tgt);
			if (collecting && this._componentMetas[cid].obsRem) {
				ev.remComp[ev.remLen] = cid;
				ev.remEid[ev.remLen] = eid as number;
				ev.remLen++;
			}
		}
		if (!leaves) return end;

		this._touchInFlush(src);
		this._touchInFlush(tgt);
		const entRow = this._entityRows;
		if (!tgt.hasColumns && !src.hasColumns) tgt.moveEntityFromTag(src, srcRow, eid, entRow);
		else tgt.moveEntityFrom(src, srcRow, eid, src.transitionMapTo(tgt), this.changeTick, entRow);
		this._entityArchetypes[idx] = tgt.id;
		entRow[idx] = _moveResult[0];
		return end;
	}

	private _removeRunTarget(mask: BitSet): Archetype {
		const found = this._archGraph.find(mask);
		if (found !== null && !(found.materializesRows && found.isFull)) return found;
		const [id] = this._archGraph.getOrCreateFromMasks([mask], () => 1);
		return this._archGraph.archetypes[id];
	}

	public get pendingStructuralCount(): number {
		return this._deferred.addRemoveCount;
	}

	// =======================================================
	// Component observers
	// =======================================================

	public configureObservation(consumer: string, cid: number, flags: ObservationFlags): void {
		let byCid = this._observationFlags.get(consumer);
		if (byCid === undefined) {
			byCid = [];
			this._observationFlags.set(consumer, byCid);
		}
		byCid[cid] = flags;
		let add = false;
		let remove = false;
		let disable = false;
		let enable = false;
		let set = false;
		// contract: CHANGE-15
		for (const rec of this._observationFlags.values()) {
			const f = rec[cid];
			if (f === undefined) continue;
			if (f.add) add = true;
			if (f.remove) remove = true;
			if (f.disable) disable = true;
			if (f.enable) enable = true;
			if (f.set) set = true;
		}
		this._applyObservation(cid, add, remove, disable, enable, set);
	}

	private _applyObservation(
		cid: number,
		hasAdd: boolean,
		hasRem: boolean,
		hasDisable: boolean,
		hasEnable: boolean,
		trackDirty: boolean
	): void {
		const meta = this._componentMetas[cid];
		if (meta === undefined) {
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				`observe(): component ${cid} is not registered`
			);
		}
		const wasStructural = meta.obsAdd || meta.obsRem;
		meta.obsAdd = hasAdd;
		meta.obsRem = hasRem;
		const nowStructural = hasAdd || hasRem;
		if (wasStructural && !nowStructural) this._structuralObserverCount--;
		else if (!wasStructural && nowStructural) this._structuralObserverCount++;

		const wasToggle = meta.obsDisable || meta.obsEnable;
		meta.obsDisable = hasDisable;
		meta.obsEnable = hasEnable;
		const nowToggle = hasDisable || hasEnable;
		if (wasToggle && !nowToggle) this._toggleObserverCount--;
		else if (!wasToggle && nowToggle) this._toggleObserverCount++;

		if (trackDirty && !meta.trackDirty) {
			this._trackRowsById(cid);
			meta.trackDirty = true;
			if (this._dirtyLists[cid] === undefined) {
				this._dirtyLists[cid] = [];
				this._drainResults[cid] = { scanned: [], listed: [] };
			}
			meta.listCap = this._listCap();
			// contract: CHANGE-13
			meta.drainTick = this.advanceChangeTick() - 1;
			meta.scanTick = 0;
		} else if (!trackDirty && meta.trackDirty) {
			meta.trackDirty = false;
			// contract: CHANGE-13
			this._dirtyLists[cid]!.length = 0;
			meta.drainTick = this.changeTick;
			meta.scanTick = 0;
		}
	}

	public trackRows(def: ComponentHandle): void {
		if (isSparseDef(def)) {
			this._sparseStoreOf(def).trackTicks();
			return;
		}
		const cid = def.id as number;
		if (typeof cid !== "number") {
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				"trackRows(): the definition is not a registered component. Track a dense or a sparse component"
			);
		}
		this._trackRowsById(cid);
	}

	public configureSparseObservation(consumer: string, sid: number, hasSet: boolean): void {
		let bySid = this._sparseObservationFlags.get(consumer);
		if (bySid === undefined) {
			bySid = [];
			this._sparseObservationFlags.set(consumer, bySid);
		}
		bySid[sid] = hasSet;
		let set = false;
		// contract: CHANGE-15
		for (const rec of this._sparseObservationFlags.values()) if (rec[sid] === true) set = true;
		this._applySparseObservation(sid, set);
	}

	private _applySparseObservation(sid: number, hasSet: boolean): void {
		const st = this._sparseStores[sid];
		if (st === undefined) {
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				`observe(): sparse component ${sid} is not registered`
			);
		}
		if (st.trackDirty === hasSet) return;
		st.trackDirty = hasSet;
		// contract: CHANGE-13
		st.drainTick = this.advanceChangeTick() - 1;
		if (hasSet) {
			st.trackTicks();
			if (this._sparseDrains[sid] === undefined) this._sparseDrains[sid] = [];
		} else {
			// contract: CHANGE-13
			st.left.length = 0;
		}
	}

	public drainSparseSet(sid: number, run: number): EntityID[] {
		const st = this._sparseStores[sid];
		const out = this._sparseDrains[sid]!;
		// contract: CHANGE-9
		if (st.lastDrainRun === run) return out;
		st.lastDrainRun = run;
		out.length = 0;
		const since = st.drainTick;
		// contract: CHANGE-9
		st.drainTick = this.advanceChangeTick() - 1;
		if (st.changedTick <= since) return out;
		const t = st.ticks!;
		const gens = this._entityAllocator.generations;
		const n = st.size;
		for (let p = 0; p < n; p++) {
			const index = st.indexAt(p);
			if (t[index] <= since) continue;
			const eid = createEntityId(index, gens[index]);
			if (this.reportsSparseSet(sid, eid)) out.push(eid);
		}
		if (st.left.length !== 0) {
			// contract: CHANGE-8, CHANGE-19
			for (const eid of new Set(st.left)) {
				const index = (eid as number) & INDEX_MASK;
				if (this.reportsSparseSet(sid, eid) && t[index] <= since) out.push(eid);
			}
			st.left.length = 0;
		}
		return out;
	}

	// contract: CHANGE-9
	public reportsSparseSet(sid: number, eid: EntityID): boolean {
		const index = this._liveIndex(eid);
		return index >= 0 && this._sparseStores[sid].has(index) && !this.isDisabled(eid);
	}

	// contract: CHANGE-9
	public reportsSet(cid: number, eid: EntityID): boolean {
		const index = this._liveIndex(eid);
		if (index < 0) return false;
		const arch = this._archGraph.archetypes[this._entityArchetypes[index]];
		const row = this._entityRows[index];
		return row >= 0 && row < arch.enabledCount && arch.mask.has(cid);
	}

	public sparseTickOf(def: SparseComponentDef, entityId: EntityID): number {
		if (DEV) assertEntityId("ctx.sparseChanged", entityId);
		const st = this._sparseStoreOf(def);
		const t = st.ticks;
		if (t === null) {
			throw new ECSError(
				ECS_ERROR.ROW_TICKS_NOT_TRACKED,
				`sparseChanged: ${this.sparseLabel(sparseIdOf(def))} has no row ticks. Call ecs.trackRows(def), or register an onSet observer with granularity "entity", first`,
				{ sparse: sparseIdOf(def) }
			);
		}
		const index = (entityId as number) & INDEX_MASK;
		// contract: CHANGE-16
		return st.has(index) ? t[index] : 0;
	}

	public sparseTickPlane(def: SparseComponentDef): SparseComponentStore {
		return this._sparseStoreOf(def);
	}

	private _trackRowsById(cid: number): void {
		const meta = this._componentMetas[cid];
		if (meta === undefined) {
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				`trackRows(): component ${cid} is not registered`
			);
		}
		if (meta.rowTicks) return;
		// contract: CHANGE-7
		if (meta.fieldNames.length === 0) return;
		meta.rowTicks = true;
		const bucket = this._archGraph.componentIndex[cid];
		// contract: CHANGE-17
		if (bucket !== undefined) {
			const archs = this._archGraph.archetypes;
			for (let b = 0; b < bucket.length; b++) archs[bucket[b] as number].installTicks(cid);
		}
		this._dirtyTrackedCids.push(cid);
		this.anyDirtyTracked = true;
	}

	private _listCap(): number {
		const cap = this._entityAllocator.aliveCount >>> 5;
		return cap < 64 ? 64 : cap;
	}

	public noteSet(cid: number, arch: Archetype, row: number, eid: EntityID): void {
		const meta = this._componentMetas[cid];
		if (!meta.rowTicks) return;
		const t = arch.rowTicks[cid]!;
		// contract: CHANGE-19
		if (meta.trackDirty && t[row] <= meta.drainTick && meta.scanTick <= meta.drainTick) {
			const list = this._dirtyLists[cid]!;
			list.push(eid);
			if (list.length > meta.listCap) meta.scanTick = this.changeTick;
		}
		t[row] = this.changeTick;
	}

	private _noteWrite(cid: number, arch: Archetype, row: number, eid: EntityID): void {
		if (this.anyDirtyTracked) this.noteSet(cid, arch, row, eid);
	}

	// contract: CHANGE-8
	private _keepRecord(
		cid: number,
		arch: Archetype,
		row: number,
		eid: EntityID,
		target: Archetype
	): void {
		if (!this.anyDirtyTracked) return;
		const meta = this._componentMetas[cid];
		if (!meta.trackDirty || meta.scanTick <= meta.drainTick) return;
		const t = arch.rowTicks[cid];
		if (t === undefined || t[row] <= meta.drainTick) return;
		// contract: CHANGE-18
		if (target.materializesRows) target.reserveRows(1);
		this._dirtyLists[cid]!.push(eid);
	}

	private _keepRecords(cid: number, arch: Archetype, target: Archetype): void {
		if (!this.anyDirtyTracked) return;
		const eids = arch.entityIds;
		for (let r = 0; r < arch.length; r++)
			this._keepRecord(cid, arch, r, eids[r] as EntityID, target);
	}

	// contract: BACKEND-3, WORKER-24
	public notePass(writes: readonly ComponentDef[], tick: number, query?: Query<any>): void {
		const archs = this._archGraph.archetypes;
		const matched = query?.archetypes as readonly Archetype[] | undefined;
		for (let w = 0; w < writes.length; w++) {
			const def = writes[w];
			if (isSparseDef(def)) {
				const store = this._sparseStoreOf(def);
				// contract: CHANGE-7
				if (store.fieldNames.length > 0) store.stampMembers(tick);
				continue;
			}
			const cid = def.id as number;
			const bucket = this._archGraph.componentIndex[cid];
			// contract: CHANGE-7
			if (bucket === undefined || this._componentMetas[cid].fieldNames.length === 0) continue;
			// contract: WORKER-24
			if (matched !== undefined) {
				for (const arch of matched)
					if (arch.enabledCount > 0 && arch.mask.has(cid))
						arch.stampRows(cid, tick, arch.enabledCount);
			} else {
				for (let b = 0; b < bucket.length; b++) {
					const arch = archs[bucket[b] as number];
					if (arch.length > 0) arch.stampRows(cid, tick, arch.length);
				}
			}
			// contract: CHANGE-10
			this.noteScan(cid);
		}
	}

	public noteSetEntity(def: ComponentHandle, eid: EntityID): void {
		if (DEV) assertEntityId("ctx.markChanged", eid);
		if (isSparseDef(def)) {
			const store = this._sparseStoreOf(def);
			const live = this._liveIndex(eid);
			// contract: CHANGE-7
			if (live >= 0 && store.fieldNames.length > 0) store.stampMember(live, this.changeTick);
			return;
		}
		const cid = def.id as number;
		const meta = this._componentMetas[cid];
		// contract: CHANGE-7
		if (meta === undefined || meta.fieldNames.length === 0 || !this.isAlive(eid)) return;
		const index = (eid as number) & INDEX_MASK;
		const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
		if (!arch.mask.has(cid)) return;
		// contract: CHANGE-14
		arch.changedTick[cid] = this.changeTick;
		this._noteWrite(cid, arch, this._entityRows[index], eid);
	}

	public noteScan(cid: number): void {
		const meta = this._componentMetas[cid];
		if (meta.rowTicks) meta.scanTick = this.changeTick;
	}

	public drainSet(cid: number, run: number): DrainResult {
		const meta = this._componentMetas[cid];
		const res = this._drainResults[cid]!;
		// contract: CHANGE-9
		if (meta.lastDrainRun === run) return res;
		meta.lastDrainRun = run;
		res.scanned.length = 0;
		res.listed.length = 0;
		const since = meta.drainTick;
		// contract: CHANGE-9
		meta.drainTick = this.advanceChangeTick() - 1;
		meta.listCap = this._listCap();
		this._collectRecords(cid, since, res);
		this._dirtyLists[cid]!.length = 0;
		return res;
	}

	private _collectRecords(cid: number, since: number, res: DrainResult): void {
		const scan = this._componentMetas[cid].scanTick > since;
		const archs = this._archGraph.archetypes;
		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;
		if (scan) {
			const bucket = this._archGraph.componentIndex[cid];
			if (bucket !== undefined) {
				for (let b = 0; b < bucket.length; b++) {
					const arch = archs[bucket[b] as number];
					if (arch.enabledCount === 0 || arch.changedTick[cid] <= since) continue;
					const t = arch.rowTicks[cid];
					if (t === undefined) continue;
					const eids = arch.entityIds;
					const n = arch.enabledCount;
					for (let r = 0; r < n; r++) if (t[r] > since) res.scanned.push(eids[r]);
				}
			}
		}
		const list = this._dirtyLists[cid]!;
		for (let i = 0; i < list.length; i++) {
			const eid = list[i];
			if (!this.reportsSet(cid, eid)) continue;
			// contract: CHANGE-19
			if (scan) {
				const index = (eid as number) & INDEX_MASK;
				const arch = archs[entArch[index]];
				if (arch.changedTick[cid] > since && arch.rowTicks[cid]![entRow[index]] > since) continue;
			}
			res.listed.push(eid);
		}
	}

	// contract: CHANGE-9
	public forEachRecorded(
		consumer: string,
		cid: number,
		run: number,
		since: number,
		cb: (eid: EntityID) => void
	): number {
		const meta = this._componentMetas[cid];
		if (meta.lastDrainRun !== run) {
			let shared = false;
			for (const [name, flags] of this._observationFlags)
				if (name !== consumer && flags[cid]?.set) shared = true;
			if (!shared) this.drainSet(cid, run);
		}
		const { drainTick } = meta;
		if (meta.lastDrainRun === run) {
			const { scanned, listed } = this._drainResults[cid]!;
			this._visitRecords(cid, scanned, since, drainTick, cb);
			this._visitRecords(cid, listed, since, drainTick, cb);
		}
		if (meta.scanTick <= drainTick && this._dirtyLists[cid]!.length === 0)
			return Math.max(since, drainTick);
		const next = this.advanceChangeTick() - 1;
		const late: DrainResult = { scanned: [], listed: [] };
		this._collectRecords(cid, drainTick, late);
		this._visitRecords(cid, late.scanned, since, next, cb);
		this._visitRecords(cid, late.listed, since, next, cb);
		return next;
	}

	private _visitRecords(
		cid: number,
		eids: readonly EntityID[],
		since: number,
		until: number,
		cb: (eid: EntityID) => void
	): void {
		for (let i = 0; i < eids.length; i++) {
			const eid = eids[i];
			// contract: CHANGE-9
			if (!this.reportsSet(cid, eid)) continue;
			const index = (eid as number) & INDEX_MASK;
			const arch = this._archGraph.archetypes[this._entityArchetypes[index]];
			const tick = arch.rowTicks[cid]![this._entityRows[index]];
			if (tick === 0 || (tick > since && tick <= until)) cb(eid);
		}
	}

	public forEachChangedArchetype(
		cid: number,
		baseline: number,
		cb: (arch: Archetype) => void
	): void {
		const bucket = this._archGraph.componentIndex[cid];
		if (bucket === undefined) return;
		const archs = this._archGraph.archetypes;
		for (let i = 0; i < bucket.length; i++) {
			const arch = archs[bucket[i] as number];
			if (arch.length > 0 && arch.changedTick[cid] > baseline) cb(arch);
		}
	}

	public collectEnabledWith(cid: number): EntityID[] {
		const out: EntityID[] = [];
		const bucket = this._archGraph.componentIndex[cid];
		if (bucket === undefined) return out;
		const archs = this._archGraph.archetypes;
		for (let b = 0; b < bucket.length; b++) {
			const arch = archs[bucket[b] as number];
			const eids = arch.entityIds;
			for (let i = 0; i < arch.enabledCount; i++) out.push(unsafeCast<EntityID>(eids[i]));
		}
		return out;
	}

	// =======================================================
	// Component registration
	// =======================================================

	public registerComponent<S extends Record<string, TypedArrayTag>>(
		schema: S,
		name?: string
	): ComponentDef<S> {
		return appendComponentMeta(this._componentMetas, this._deterministic, schema, name);
	}

	public componentLabel(cid: number): string {
		if (cid >= SPARSE_ID_BASE) return this.sparseLabel(cid - SPARSE_ID_BASE);
		return componentMetaLabel(this._componentMetas, cid);
	}

	public fieldIdOf(def: ComponentHandle, fieldName: string): number {
		return fieldIdOfMeta(this._componentMetas, def, fieldName);
	}

	// =======================================================
	// Sparse storage class (out-of-identity components)
	// =======================================================

	public registerSparseComponent<S extends Record<string, TypedArrayTag>>(
		schema: S,
		name?: string
	): SparseComponentDef<S> {
		const fieldNames = Object.keys(schema);
		const fieldTypes: TypedArrayTag[] = new Array(fieldNames.length);
		for (let i = 0; i < fieldNames.length; i++) fieldTypes[i] = schema[fieldNames[i]];
		// contract: REF-5, COMP-6
		assertFieldNamesFree(fieldNames, "sparse component");
		// contract: COMP-5, COMP-6
		assertDeterministicFieldTypes(this._deterministic, fieldNames, fieldTypes, "sparse component");
		return this._pushSparseStore<S>(fieldNames, fieldTypes, name);
	}

	public sparseLabel(sid: number): string {
		const name = this._sparseNames[sid];
		return name !== undefined ? `'${name}' (sparse component ${sid})` : `sparse component ${sid}`;
	}

	private _pushSparseStore<S extends Record<string, TypedArrayTag> = Record<string, never>>(
		fieldNames: string[],
		fieldTypes: TypedArrayTag[],
		name?: string
	): SparseComponentDef<S> {
		// contract: SPARSE-1
		const id = asComponentId(SPARSE_ID_BASE + this._sparseStores.length);
		// contract: COMP-5
		this._sparseStores.push(new SparseComponentStore(fieldNames, fieldTypes, this));
		this._sparseNames.push(name);
		return createComponentDef<S, "sparse">(id);
	}

	private _sparseStoreOf(def: SparseComponentDef): SparseComponentStore {
		const id = sparseIdOf(def);
		const store = this._sparseStores[id];
		if (store === undefined) {
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				`sparse component ${id} is not registered`
			);
		}
		return store;
	}

	public addSparse(
		entityId: EntityID,
		def: SparseComponentDef,
		values?: Record<string, number>
	): void {
		if (DEV) assertNoValueRead("addComponent");
		const entityIndex = this._liveIndex(entityId);
		if (entityIndex < 0) {
			if (DEV)
				throw entityNotAliveError("addComponent", entityId, this.sparseLabel(sparseIdOf(def)));
			return;
		}
		const store = this._sparseStoreOf(def);
		const held = store.has(entityIndex);
		store.setRow(entityIndex, values ?? EMPTY_VALUES);
		// contract: CHANGE-11
		if (held) store.stampOverwrite(entityIndex, this.changeTick);
	}

	public removeSparse(entityId: EntityID, def: SparseComponentDef): void {
		if (DEV) assertNoValueRead("removeComponent");
		const entityIndex = this._liveIndex(entityId);
		if (entityIndex < 0) {
			if (DEV)
				throw entityNotAliveError("removeComponent", entityId, this.sparseLabel(sparseIdOf(def)));
			return;
		}
		this._sparseStoreOf(def).removeFrom(entityIndex, entityId);
	}

	public hasSparse(entityId: EntityID, def: SparseComponentDef): boolean {
		const entityIndex = this._liveIndex(entityId);
		if (entityIndex < 0) {
			if (DEV) assertEntityId("hasSparse", entityId);
			return false;
		}
		return this._sparseStoreOf(def).has(entityIndex);
	}

	public getSparseField(entityId: EntityID, def: SparseComponentDef, field: string): number {
		const index = this._liveIndex(entityId);
		// contract: ENTITY-12
		if (index < 0)
			throw entityNotAliveError(
				"getField",
				entityId,
				`${this.sparseLabel(sparseIdOf(def))}.${field}`
			);
		const store = this._sparseStoreOf(def);
		const fieldIdx = store.fieldIndex[field];
		if (fieldIdx === undefined) {
			if (DEV) {
				throw new ECSError(
					ECS_ERROR.FIELD_NOT_REGISTERED,
					`sparse component has no field "${field}"`
				);
			}
			return 0;
		}
		const value = store.getField(index, fieldIdx);
		if (value === undefined) throw missingSparseError();
		return value;
	}

	public setSparseField(
		entityId: EntityID,
		def: SparseComponentDef,
		field: string,
		value: number
	): void {
		const index = this._liveIndex(entityId);
		// contract: ENTITY-12
		if (index < 0)
			throw entityNotAliveError(
				"setField",
				entityId,
				`${this.sparseLabel(sparseIdOf(def))}.${field}`
			);
		const store = this._sparseStoreOf(def);
		const fieldIdx = store.fieldIndex[field];
		if (fieldIdx === undefined) {
			if (DEV) {
				throw new ECSError(
					ECS_ERROR.FIELD_NOT_REGISTERED,
					`sparse component has no field "${field}"`
				);
			}
			return;
		}
		const ok = store.setField(index, fieldIdx, value, this.changeTick);
		if (!ok) throw missingSparseError();
	}

	private _noteSparseEnabled(index: number): void {
		const stores = this._sparseStores;
		for (let i = 0; i < stores.length; i++) stores[i].stampOverwrite(index, this.changeTick);
	}

	private _purgeSparse(index: number): void {
		const stores = this._sparseStores;
		for (let i = 0; i < stores.length; i++) stores[i].remove(index);
	}

	public sparseFieldNames(def: SparseComponentDef): readonly string[] {
		return this._sparseStoreOf(def).fieldNames;
	}

	public sparseAccessorColumns(def: SparseComponentDef): AccessorColumns {
		return this._sparseStoreOf(def).accCols;
	}

	public sparseCursorCheck(def: SparseComponentDef, write: boolean): SparseCursorCheck {
		const store = this._sparseStoreOf(def);
		const sid = sparseIdOf(def);
		return (entity) => {
			// contract: ACCESS-14
			if (write) accessCheck.assertWrite(def);
			else accessCheck.assertRead(def);
			if (!this.isAlive(entity as EntityID))
				throw entityNotAliveError("cursor.at", entity as EntityID, this.sparseLabel(sid));
			if (!store.has((entity as number) & INDEX_MASK))
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`cursor.at: entity ${String(entity)} does not hold ${this.sparseLabel(sid)}`,
					{ sparse: sid, entity: entity as number }
				);
		};
	}

	public snapshotSparse(): Uint8Array {
		this._assertDeterministic("snapshot_sparse()");
		return this.snapshots.snapshotSparse();
	}

	public restoreSparse(bytes: Uint8Array): void {
		if (DEV) assertNoValueRead("restoreSparse");
		this._assertDeterministic("restore_sparse()");
		this.snapshots.restoreSparse(bytes);
		// contract: CHANGE-4
		this._stampSparseRestored(this.advanceChangeTick());
		// contract: PHASE-7
		this.advanceChangeTick();
		for (const watch of this.watches) watch.restoredSparse();
	}

	private _stampSparseRestored(tick: number): void {
		const stores = this._sparseStores;
		for (let i = 0; i < stores.length; i++) stores[i].stampRestored(tick);
	}

	// =======================================================
	// World snapshot and resume, mount onto a live world
	// =======================================================

	public snapshot(): Uint8Array {
		this._assertDeterministic("snapshot()");
		const pending = this._deferred.pendingCount;
		// contract: DEFER-19
		if (pending > 0) {
			throw new ECSError(
				ECS_ERROR.SNAPSHOT_PENDING_COMMANDS,
				`capture: ${pending} commands are pending, and a snapshot does not hold them. Call ecs.flush() first`
			);
		}
		const save = this.snapshots.snapshot();
		for (const watch of this.watches) watch.captured(save);
		return save;
	}

	public restore(bytes: Uint8Array): void {
		if (DEV) assertNoValueRead("restore");
		this._assertDeterministic("restore()");
		this.snapshots.restore(bytes);
		// contract: DEFER-19
		this._deferred.clear();
		const tick = this.advanceChangeTick();
		// contract: CHANGE-4
		for (const arch of this._archGraph.archetypes) arch.stampRestored(tick);
		this._stampSparseRestored(tick);
		// contract: CHANGE-4
		for (const cid of this._dirtyTrackedCids) {
			this._componentMetas[cid].drainTick = tick;
			this._componentMetas[cid].scanTick = 0;
			const list = this._dirtyLists[cid];
			if (list !== undefined) list.length = 0;
		}
		// contract: PHASE-7
		this.advanceChangeTick();
		for (const watch of this.watches) watch.restored(bytes);
		for (const hook of this._restoreHooks.slice()) hook();
	}

	private _saveScheduling(): () => void {
		// contract: DEFER-15
		const queues = this._deferred.save();
		// contract: CHANGE-5
		const records = new Map(
			this._dirtyTrackedCids.map((cid) => {
				const { trackDirty, drainTick, listCap, scanTick, lastDrainRun } =
					this._componentMetas[cid];
				const marks = { drainTick, listCap, scanTick, lastDrainRun };
				return [cid, trackDirty ? { marks, list: this._dirtyLists[cid]!.slice() } : undefined];
			})
		);
		return () => {
			queues();
			this.advanceChangeTick();
			for (const cid of this._dirtyTrackedCids) {
				const meta = this._componentMetas[cid];
				const saved = records.get(cid);
				const live = this._dirtyLists[cid];
				if (live !== undefined) live.length = 0;
				if (meta.trackDirty && saved !== undefined) {
					Object.assign(meta, saved.marks);
					for (const id of saved.list) live!.push(id);
				} else {
					meta.scanTick = 0;
				}
			}
		};
	}

	// =======================================================
	// Relations, (relation, target) pairs on the sparse store
	// =======================================================

	public componentsOf(entityId: EntityID): { def: ComponentDef; values: Record<string, number> }[] {
		if (DEV) assertEntityId("componentsOf", entityId);
		const ids: number[] = [];
		this.resolveEntity(entityId).mask.forEach((id) => ids.push(id));
		const index = getEntityIndex(entityId);
		const backing = new Set<number>();
		const relations = this._relations;
		for (let r = 0; relations !== null && r < relations.count; r++)
			backing.add(relations.relationBackingSparseId(unsafeCast<RelationDef>(r)));
		for (let s = 0; s < this._sparseStores.length; s++)
			if (!backing.has(s) && this._sparseStores[s].has(index)) ids.push(SPARSE_ID_BASE + s);
		return ids.map((id) => {
			const def: ComponentDef = createComponentDef(asComponentId(id));
			return { def, values: this.componentValues(entityId, def)! };
		});
	}

	public linksOf(entityId: EntityID): RelationLink[] {
		return this._relations === null ? [] : this._relations.linksOf(entityId);
	}

	public doomedWith(entityId: EntityID): EntityID[] {
		return this._relations === null ? [entityId] : this._relations.doomedWith(entityId);
	}

	public forEachSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (entityId: EntityID) => void
	): void {
		if (DEV && !this._walkGuard!.holds(cb)) {
			const guarded = this._walkGuard!.each(cb);
			this._guardWalk(filter, () => this.forEachSparseMatch(filter, denseArchetypes, guarded));
			return;
		}
		const { sparseIncludes, sparseExcludes, includesDisabled } = filter.terms;
		const stores = this._sparseStores;
		if (DEV) {
			this._assertSparseRegistered(filter.terms.sparseIncludes);
			this._assertSparseRegistered(filter.terms.sparseExcludes);
		}

		const nIncludes = sparseIncludes.length;
		const side = nIncludes > 0 ? this._cheapestSide(filter, denseArchetypes) : FROM_MEMBERS;
		if (side === FROM_SLOTS) {
			this._forEachJoinedSlot(filter, cb);
			return;
		}
		if (side >= 0) {
			this._forEachSettledRow(side, filter, denseArchetypes, cb);
			return;
		}
		if (nIncludes > 0 && nIncludes <= 2 && sparseExcludes.length === 0) {
			let driver = stores[sparseIncludes[0] as number];
			let other: SparseComponentStore | null = null;
			if (sparseIncludes.length === 2) {
				other = stores[sparseIncludes[1] as number];
				// contract: SPARSE-6
				if (other.size < driver.size) {
					const first = driver;
					driver = other;
					other = first;
				}
			}
			this._forEachSparsePair(driver, other, filter, includesDisabled, cb);
			return;
		}

		if (sparseIncludes.length > 0) {
			// contract: SPARSE-6
			const driver = stores[sparseIncludes[this._smallestInclude(sparseIncludes)] as number];
			const archetypes = this._archGraph.archetypes;
			let memoArch = -2;
			let memoOk = false;
			let arch = archetypes[0];
			let enabled = 0;
			for (let i = 0; i < driver.size; i++) {
				const idx = driver.indexAt(i);
				let ok = true;
				for (let j = 0; j < sparseIncludes.length; j++) {
					const s = stores[sparseIncludes[j] as number];
					if (s !== driver && !s.has(idx)) {
						ok = false;
						break;
					}
				}
				if (!ok) continue;
				for (let j = 0; j < sparseExcludes.length; j++) {
					if (stores[sparseExcludes[j] as number].has(idx)) {
						ok = false;
						break;
					}
				}
				if (!ok) continue;
				// contract: ENTITY-14
				const archId = this._entityArchetypes[idx];
				if (archId === UNASSIGNED) continue;
				if (archId !== memoArch) {
					arch = archetypes[archId];
					memoArch = archId;
					// contract: QUERY-16
					memoOk = filter.admits(arch);
					enabled = arch.enabledCount;
				}
				if (!memoOk) continue;
				if (!includesDisabled) {
					const row = this._entityRows[idx];
					// contract: ENTITY-7, SPARSE-8
					if (row === UNPLACED_DISABLED) continue;
					if (row >= enabled && row >= (enabled = arch.enabledCount)) continue;
				}
				cb(((this._entityAllocator.generations[idx] << INDEX_BITS) | idx) as EntityID);
			}
			return;
		}

		const hasExcl = sparseExcludes.length > 0;
		for (let a = 0; a < denseArchetypes.length; a++) {
			const arch = denseArchetypes[a];
			const eids = arch.entityIds;
			const n = includesDisabled ? arch.totalCount : arch.enabledCount;
			for (let r = 0; r < n; r++) {
				const id = eids[r] as EntityID;
				if (hasExcl) {
					const idx = getEntityIndex(id);
					let excluded = false;
					for (let j = 0; j < sparseExcludes.length; j++) {
						if (stores[sparseExcludes[j] as number].has(idx)) {
							excluded = true;
							break;
						}
					}
					if (excluded) continue;
				}
				cb(id);
			}
		}
	}

	private _assertSparseRegistered(ids: readonly SparseComponentID[]): void {
		for (let i = 0; i < ids.length; i++) {
			if (this._sparseStores[ids[i] as number] === undefined)
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`sparse component ${ids[i]} is not registered`
				);
		}
	}

	private readonly _walkGuard: WalkGuard | null = DEV
		? new WalkGuard((id) => {
				const index = getEntityIndex(id);
				const archId = this._entityArchetypes[index];
				if (archId === UNASSIGNED || this._entityRows[index] === UNASSIGNED) return undefined;
				return this._archGraph.archetypes[archId];
			})
		: null;

	// contract: QUERY-18
	private _guardWalk(filter: ArchetypeFilter, walk: () => void): void {
		const stores = filter.terms.sparseIncludes.map((id) => this._sparseStores[id as number]);
		this._walkGuard!.walk(
			stores.filter((store) => store !== undefined),
			walk
		);
	}

	// contract: QUERY-18, ROW-11
	private _assertOffWalks(root: EntityID): void {
		if (this._walkGuard!.running === 0 && !accessCheck.inArchetypeLoop()) return;
		const relations = this._relations;
		for (const id of relations === null ? [root] : relations.doomedWith(root)) {
			if (!this.isAlive(id)) continue;
			const index = getEntityIndex(id);
			if (this._entityRows[index] >= 0) {
				const arch = this._archGraph.archetypes[this._entityArchetypes[index]];
				if (arch.iterDepth > 0) throw structuralMidWalkError("despawn");
			}
			for (const store of this._sparseStores) store.assertMayLeave(index);
		}
		if (relations !== null && relations.walkNeeds(root)) throw memberLeavesWalkError("despawn");
	}

	private _forEachSparsePair(
		driver: SparseComponentStore,
		other: SparseComponentStore | null,
		filter: ArchetypeFilter,
		includesDisabled: boolean,
		cb: (entityId: EntityID) => void
	): void {
		const archetypes = this._archGraph.archetypes;
		let memoArch = -2;
		let memoOk = false;
		let arch = archetypes[0];
		let enabled = 0;
		for (let i = 0; i < driver.size; i++) {
			const idx = driver.indexAt(i);
			if (other !== null && !other.has(idx)) continue;
			// contract: ENTITY-14
			const archId = this._entityArchetypes[idx];
			if (archId === UNASSIGNED) continue;
			if (archId !== memoArch) {
				arch = archetypes[archId];
				memoArch = archId;
				// contract: QUERY-16
				memoOk = filter.admits(arch);
				enabled = arch.enabledCount;
			}
			if (!memoOk) continue;
			if (!includesDisabled) {
				const row = this._entityRows[idx];
				// contract: ENTITY-7, SPARSE-8
				if (row === UNPLACED_DISABLED) continue;
				if (row >= enabled && row >= (enabled = arch.enabledCount)) continue;
			}
			cb(((this._entityAllocator.generations[idx] << INDEX_BITS) | idx) as EntityID);
		}
	}

	// contract: SPARSE-6
	private _cheapestSide(filter: ArchetypeFilter, archetypes: readonly Archetype[]): number {
		const { sparseIncludes, sparseExcludes, includesDisabled } = filter.terms;
		let side = FROM_MEMBERS;
		let cost = Infinity;
		for (let i = 0; i < sparseIncludes.length; i++)
			cost = Math.min(cost, this._sparseStores[sparseIncludes[i] as number].size);
		const terms = sparseIncludes.length + sparseExcludes.length;
		if (terms > 1) {
			const words = wordsFor(this._entityAllocator.highWater) * terms;
			if (words < cost) {
				side = FROM_SLOTS;
				cost = words;
			}
		}
		if (filter.admits(this._emptyArchetype())) return side;
		let rows = 0;
		for (let a = 0; a < archetypes.length; a++) {
			rows += includesDisabled ? archetypes[a].totalCount : archetypes[a].enabledCount;
			if (rows * ROW_COST > cost) return side;
		}
		return rows;
	}

	private readonly _settledRows: Uint32Array[] = [];
	private _settledDepth = 0;

	// contract: SPARSE-8
	private _settleRows(
		size: number,
		archetypes: readonly Archetype[],
		includesDisabled: boolean
	): Uint32Array {
		const kept = (this._settledRows[this._settledDepth] ??= new Uint32Array(size));
		const members = withCapacity(kept, size);
		let n = 0;
		for (let a = 0; a < archetypes.length; a++) {
			const arch = archetypes[a];
			const eids = arch.entityIds;
			const rows = includesDisabled ? arch.totalCount : arch.enabledCount;
			for (let r = 0; r < rows; r++) members[n++] = eids[r] & INDEX_MASK;
		}
		this._settledRows[this._settledDepth++] = members;
		return members;
	}

	private _leaveSettledRows(): void {
		const depth = --this._settledDepth;
		// contract: PRIMITIVE-9
		this._heldRun.members = NO_MEMBERS;
		if (this._settledRows[depth].length > MAX_KEPT_ENTRIES) this._settledRows.length = depth;
	}

	private _forEachSettledRow(
		rows: number,
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (entityId: EntityID) => void
	): void {
		if (rows === 0) return;
		const { sparseIncludes, sparseExcludes, includesDisabled } = filter.terms;
		const first = this._sparseStores[sparseIncludes[0] as number];
		const rest = sparseIncludes.length > 1 || sparseExcludes.length > 0 ? filter.terms : null;
		const archetypes = this._archGraph.archetypes;
		const members = this._settleRows(rows, denseArchetypes, includesDisabled);
		let memoArch = -2;
		let memoOk = false;
		let arch = archetypes[0];
		let enabled = 0;
		try {
			for (let i = 0; i < rows; i++) {
				const idx = members[i];
				if (!first.has(idx)) continue;
				if (rest !== null && !this._sparseTermsHold(rest, first, idx)) continue;
				// contract: ENTITY-14
				const archId = this._entityArchetypes[idx];
				if (archId !== memoArch) {
					arch = archetypes[archId];
					memoArch = archId;
					// contract: SPARSE-8
					memoOk = filter.admits(arch);
					enabled = arch.enabledCount;
				}
				if (!memoOk) continue;
				if (!includesDisabled) {
					const row = this._entityRows[idx];
					// contract: SPARSE-8
					if (row >= enabled && row >= (enabled = arch.enabledCount)) continue;
				}
				cb(((this._entityAllocator.generations[idx] << INDEX_BITS) | idx) as EntityID);
			}
		} finally {
			this._leaveSettledRows();
		}
	}

	private _joinSpan(terms: QueryTerms): number {
		let words = wordsFor(this._entityAllocator.highWater);
		for (let i = 0; i < terms.sparseIncludes.length; i++) {
			const bits = this._sparseStores[terms.sparseIncludes[i] as number].slotBits();
			words = Math.min(words, bits.length);
		}
		return words * SLOTS_PER_WORD;
	}

	private _joinWord(terms: QueryTerms, w: number): number {
		const stores = this._sparseStores;
		const { sparseIncludes: inc, sparseExcludes: exc } = terms;
		let word = stores[inc[0] as number].slotBits()[w];
		for (let j = 1; word !== 0 && j < inc.length; j++)
			word &= stores[inc[j] as number].slotBits()[w];
		for (let j = 0; word !== 0 && j < exc.length; j++) {
			const bits = stores[exc[j] as number].slotBits();
			if (w < bits.length) word &= ~bits[w];
		}
		return word;
	}

	// contract: SPARSE-6
	private _forEachJoinedSlot(filter: ArchetypeFilter, cb: (entityId: EntityID) => void): void {
		const terms = filter.terms;
		const { includesDisabled } = terms;
		const archetypes = this._archGraph.archetypes;
		const words = this._joinSpan(terms) >> WORD_SHIFT;
		let memoArch = -2;
		let memoOk = false;
		let arch = archetypes[0];
		let enabled = 0;
		for (let w = 0; w < words; w++) {
			const readAt = slotBitChanges;
			let word = this._joinWord(terms, w);
			while (word !== 0) {
				const idx = (w << WORD_SHIFT) + 31 - Math.clz32(word & -word);
				word &= word - 1;
				// contract: SPARSE-8, SPARSE-9
				if (slotBitChanges !== readAt && !this._sparseTermsHold(terms, null, idx)) continue;
				// contract: ENTITY-14
				const archId = this._entityArchetypes[idx];
				if (archId !== memoArch) {
					arch = archetypes[archId];
					memoArch = archId;
					// contract: QUERY-16
					memoOk = filter.admits(arch);
					enabled = arch.enabledCount;
				}
				if (!memoOk) continue;
				if (!includesDisabled) {
					const row = this._entityRows[idx];
					// contract: ENTITY-7, SPARSE-8
					if (row === UNPLACED_DISABLED) continue;
					if (row >= enabled && row >= (enabled = arch.enabledCount)) continue;
				}
				cb(((this._entityAllocator.generations[idx] << INDEX_BITS) | idx) as EntityID);
			}
		}
	}

	// contract: SPARSE-6
	private _fillJoinedSlots(
		terms: QueryTerms,
		span: number,
		buf: Uint32Array,
		limit: number,
		start: number
	): number {
		const words = span >> WORD_SHIFT;
		let from = -1 << start;
		let m = 0;
		for (let w = start >> WORD_SHIFT; w < words; w++) {
			let word = this._joinWord(terms, w) & from;
			from = -1;
			while (word !== 0) {
				const slot = (w << WORD_SHIFT) + 31 - Math.clz32(word & -word);
				word &= word - 1;
				buf[m++] = slot;
				if (m === limit) {
					this._runNext = slot + 1;
					return m;
				}
			}
		}
		this._runNext = span;
		return m;
	}

	private _fillJoinedBatch(
		filter: ArchetypeFilter,
		buf: Uint32Array,
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void {
		const span = this._joinSpan(filter.terms);
		for (let next = 0; next < span;) {
			const n = this._fillJoinedSlots(filter.terms, span, buf, buf.length, next);
			next = this._runNext;
			const m = this._fillSparseRun(this._runOf(buf, n), null, null, null, filter, buf, n, 0);
			if (m > 0) cb(unsafeCast<ReadonlyEntityIDArray>(buf), m);
		}
	}

	// contract: QUERY-20
	public firstSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		only: boolean
	): EntityID | undefined {
		if (DEV) {
			this._assertSparseRegistered(filter.terms.sparseIncludes);
			this._assertSparseRegistered(filter.terms.sparseExcludes);
		}
		const limit = only ? 2 : 1;
		const ids = this._openRun();
		try {
			const { sparseIncludes } = filter.terms;
			const side = sparseIncludes.length > 0 ? this._cheapestSide(filter, denseArchetypes) : 0;
			if (side === FROM_SLOTS) return this._firstJoined(filter, ids, limit);
			const found =
				side === FROM_MEMBERS
					? this._firstMembers(filter, ids, limit)
					: this._firstRows(filter.terms, denseArchetypes, ids, limit);
			return found === 1 ? (ids[0] as EntityID) : undefined;
		} finally {
			// contract: SPARSE-7
			this._batchDepth--;
		}
	}

	private _firstMembers(filter: ArchetypeFilter, ids: Uint32Array, limit: number): number {
		const { sparseIncludes, sparseExcludes } = filter.terms;
		const driver =
			this._sparseStores[sparseIncludes[this._smallestInclude(sparseIncludes)] as number];
		const rest = sparseIncludes.length > 1 || sparseExcludes.length > 0 ? filter.terms : null;
		return this._fillSparseRun(driver, driver, null, rest, filter, ids, limit, 0);
	}

	private _firstRows(
		terms: QueryTerms,
		archetypes: readonly Archetype[],
		ids: Uint32Array,
		limit: number
	): number {
		let m = 0;
		for (let a = 0; a < archetypes.length && m < limit; a++) {
			const arch = archetypes[a];
			const eids = arch.entityIds;
			const rows = terms.includesDisabled ? arch.totalCount : arch.enabledCount;
			for (let r = 0; r < rows && m < limit; r++)
				if (this._sparseTermsHold(terms, null, eids[r] & INDEX_MASK)) ids[m++] = eids[r];
		}
		return m;
	}

	private _firstJoined(
		filter: ArchetypeFilter,
		ids: Uint32Array,
		limit: number
	): EntityID | undefined {
		const span = this._joinSpan(filter.terms);
		let first: number | undefined;
		let found = 0;
		let room = limit;
		for (let next = 0; next < span && found < limit;) {
			const n = this._fillJoinedSlots(filter.terms, span, ids, room, next);
			next = this._runNext;
			const run = this._runOf(ids, n);
			const m = this._fillSparseRun(run, null, null, null, filter, ids, limit, 0);
			if (m > 0) first = ids[0];
			found += m;
			room = Math.min(room * 2, ids.length);
		}
		return found === 1 ? (first as EntityID) : undefined;
	}

	private readonly _batchBufs: Uint32Array[] = [];
	private _batchDepth = 0;
	private _runNext = 0;
	private readonly _heldRun: Members = { members: NO_MEMBERS, size: 0 };

	private _runOf(members: Uint32Array, size: number): Readonly<Members> {
		this._heldRun.members = members;
		this._heldRun.size = size;
		return this._heldRun;
	}

	public forEachSparseIds(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void {
		if (DEV && !this._walkGuard!.holds(cb)) {
			const guarded = this._walkGuard!.runs(cb);
			this._guardWalk(filter, () => this.forEachSparseIds(filter, denseArchetypes, guarded));
			return;
		}
		const { sparseIncludes, sparseExcludes, includesDisabled } = filter.terms;
		const stores = this._sparseStores;
		if (DEV) {
			this._assertSparseRegistered(filter.terms.sparseIncludes);
			this._assertSparseRegistered(filter.terms.sparseExcludes);
		}

		if (sparseIncludes.length === 0 && sparseExcludes.length === 0) {
			for (let a = 0; a < denseArchetypes.length; a++) {
				const arch = denseArchetypes[a];
				const n = includesDisabled ? arch.totalCount : arch.enabledCount;
				if (n > 0) cb(arch.entityIds, n);
			}
			return;
		}

		const buf = this._openRun();
		try {
			const side =
				sparseIncludes.length > 0 ? this._cheapestSide(filter, denseArchetypes) : FROM_MEMBERS;
			if (side === FROM_SLOTS) {
				this._fillJoinedBatch(filter, buf, cb);
			} else if (side >= 0) {
				this._fillSettledBatch(side, filter, denseArchetypes, buf, cb);
			} else if (sparseIncludes.length > 0) {
				const d = this._smallestInclude(sparseIncludes);
				const driver = stores[sparseIncludes[d] as number];
				const pair = sparseIncludes.length <= 2 && sparseExcludes.length === 0;
				const other =
					pair && sparseIncludes.length === 2 ? stores[sparseIncludes[1 - d] as number] : null;
				this._fillSparseBatch(driver, other, pair ? null : filter.terms, filter, buf, cb);
			} else {
				this._fillExcludeBatch(sparseExcludes, denseArchetypes, includesDisabled, buf, cb);
			}
		} finally {
			// contract: SPARSE-7
			this._batchDepth--;
		}
	}

	// contract: SPARSE-7
	private _openRun(): Uint32Array {
		return (this._batchBufs[this._batchDepth++] ??= new Uint32Array(SPARSE_BATCH));
	}

	// contract: SPARSE-6
	private _smallestInclude(sparseIncludes: readonly SparseComponentID[]): number {
		const stores = this._sparseStores;
		let d = 0;
		for (let i = 1; i < sparseIncludes.length; i++)
			if (stores[sparseIncludes[i] as number].size < stores[sparseIncludes[d] as number].size)
				d = i;
		return d;
	}

	private _fillSparseBatch(
		driver: SparseComponentStore,
		other: SparseComponentStore | null,
		rest: QueryTerms | null,
		filter: ArchetypeFilter,
		buf: Uint32Array,
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void {
		let i = 0;
		for (;;) {
			const m = this._fillSparseRun(driver, driver, other, rest, filter, buf, buf.length, i);
			i = this._runNext;
			if (m === 0) return;
			cb(unsafeCast<ReadonlyEntityIDArray>(buf), m);
		}
	}

	private _fillSettledBatch(
		rows: number,
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		buf: Uint32Array,
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void {
		const { sparseIncludes, sparseExcludes, includesDisabled } = filter.terms;
		const first = this._sparseStores[sparseIncludes[0] as number];
		const rest = sparseIncludes.length > 1 || sparseExcludes.length > 0 ? filter.terms : null;
		const members = this._settleRows(rows, denseArchetypes, includesDisabled);
		try {
			let i = 0;
			for (;;) {
				const run = this._runOf(members, rows);
				const m = this._fillSparseRun(run, first, first, rest, filter, buf, buf.length, i);
				i = this._runNext;
				if (m === 0) return;
				cb(unsafeCast<ReadonlyEntityIDArray>(buf), m);
			}
		} finally {
			this._leaveSettledRows();
		}
	}

	private _fillSparseRun(
		from: Readonly<Members>,
		driver: SparseComponentStore | null,
		other: SparseComponentStore | null,
		rest: QueryTerms | null,
		filter: ArchetypeFilter,
		buf: Uint32Array,
		limit: number,
		start: number
	): number {
		// contract: ENTITY-14
		const gens = this._entityAllocator.generations;
		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;
		const archetypes = this._archGraph.archetypes;
		const { includesDisabled } = filter.terms;
		const { members, size } = from;
		const otherPos = other !== null ? other.positions : null;
		const cap = Math.min(limit, buf.length);
		let m = 0;
		let memoArch = -2;
		let memoOk = false;
		let memoEnabled = 0;
		let memoPartial = false;
		let i = start;
		for (; i < size && m < cap; i++) {
			const idx = members[i];
			if (otherPos !== null && !(otherPos[idx] >= 0)) continue;
			if (rest !== null && !this._sparseTermsHold(rest, driver, idx)) continue;
			const archId = entArch[idx];
			if (archId === UNASSIGNED) continue;
			if (archId !== memoArch) {
				const arch = archetypes[archId];
				memoArch = archId;
				// contract: QUERY-16
				memoOk = filter.admits(arch);
				memoEnabled = arch.enabledCount;
				memoPartial = !includesDisabled && memoEnabled < arch.totalCount;
				// contract: ROW-5
				if (!includesDisabled && arch.holdsUnplacedDisabled) memoPartial = true;
			}
			if (!memoOk) continue;
			if (memoPartial) {
				const row = entRow[idx];
				// contract: ENTITY-7
				if (row >= memoEnabled || row === UNPLACED_DISABLED) continue;
			}
			buf[m++] = (gens[idx] << INDEX_BITS) | idx;
		}
		this._runNext = i;
		return m;
	}

	private _sparseTermsHold(
		terms: QueryTerms,
		driver: SparseComponentStore | null,
		idx: number
	): boolean {
		const stores = this._sparseStores;
		const inc = terms.sparseIncludes;
		for (let j = 0; j < inc.length; j++) {
			const s = stores[inc[j] as number];
			if (s !== driver && !s.has(idx)) return false;
		}
		const exc = terms.sparseExcludes;
		for (let j = 0; j < exc.length; j++) {
			if (stores[exc[j] as number].has(idx)) return false;
		}
		return true;
	}

	private _fillExcludeBatch(
		sparseExcludes: readonly SparseComponentID[],
		denseArchetypes: readonly Archetype[],
		includesDisabled: boolean,
		buf: Uint32Array,
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void {
		const stores = this._sparseStores;
		const cap = buf.length;
		let m = 0;
		for (let a = 0; a < denseArchetypes.length; a++) {
			const arch = denseArchetypes[a];
			const eids = arch.entityIds;
			const n = includesDisabled ? arch.totalCount : arch.enabledCount;
			for (let r = 0; r < n; r++) {
				const id = eids[r];
				const idx = getEntityIndex(id);
				let excluded = false;
				for (let j = 0; j < sparseExcludes.length; j++) {
					if (stores[sparseExcludes[j] as number].has(idx)) {
						excluded = true;
						break;
					}
				}
				if (excluded) continue;
				buf[m++] = id;
				if (m === cap) {
					cb(unsafeCast<ReadonlyEntityIDArray>(buf), m);
					m = 0;
				}
			}
		}
		if (m > 0) cb(unsafeCast<ReadonlyEntityIDArray>(buf), m);
	}

	public forEachHierarchyMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		relation: RelationDef,
		maxDepth: number,
		cb: (entityId: EntityID) => void
	): void {
		this.requireRelations("query.hierarchy").forEachHierarchyMatch(
			filter,
			denseArchetypes,
			relation,
			maxDepth,
			cb
		);
	}

	public forEachTargetMatch(
		target: EntityID,
		filter: ArchetypeFilter,
		cb: (entityId: EntityID) => void
	): void {
		this.requireRelations("query.forEachRelatedTo").forEachTargetMatch(target, filter, cb);
	}

	public relationBackingSparseId(def: RelationDef, api: string): SparseComponentID {
		return this.requireRelations(api).relationBackingSparseId(def);
	}

	// =======================================================
	// Immediate component operations (for setup and spawning)
	// =======================================================

	private readonly _scratchTargetMask: BitSet = new BitSet();

	public addComponent(entityId: EntityID, def: ComponentDef<Record<string, never>>): void;
	public addComponent<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		values: FieldValues<S>
	): void;
	public addComponent(
		entityId: EntityID,
		def: ComponentDef,
		values?: Record<string, number>
	): void {
		if (DEV) assertNoValueRead("addComponent");
		const entityIndex = this._liveIndex(entityId);
		if (entityIndex < 0) {
			if (DEV) throw entityNotAliveError("addComponent", entityId, this.componentLabel(def.id));
			return;
		}

		const cid = def.id;
		const currentArchetypeId = this._entityArchetypes[entityIndex] as ArchetypeID;
		const currentArch = this._archGet(currentArchetypeId);

		const edge = currentArch.getEdge(cid);
		if (edge === undefined || edge.add === null) {
			this._addComponentCold(entityId, entityIndex, currentArch, currentArchetypeId, def, values);
			return;
		}
		const targetArchetypeId = edge.add;
		const targetArch = this._archGet(targetArchetypeId);
		const srcRow = this._entityRows[entityIndex];

		let dstRow: number;

		if (srcRow >= 0) {
			const tgtPre = targetArch.length;
			const tgtPreE = targetArch.enabledCount;
			const tagOnly = !targetArch.hasColumns && !currentArch.hasColumns;

			if (tagOnly) {
				targetArch.moveEntityFromTag(currentArch, srcRow, entityId, this._entityRows);
			} else {
				targetArch.moveEntityFrom(
					currentArch,
					srcRow,
					entityId,
					edge.addMap!,
					this.changeTick,
					this._entityRows,
					cid,
					values as Record<string, number>
				);
			}
			dstRow = _moveResult[0];
			this._onArchShrink(currentArch);
			this._onArchGrow(targetArch, tgtPre, tgtPreE);
		} else {
			const staged = targetArch.stageRow();
			targetArch.stageFields(staged, cid, values as Record<string, number>);
			// contract: ROW-4
			this._placeStaged(targetArch, staged, entityId, entityIndex, srcRow === UNPLACED_DISABLED);
			return;
		}

		this._entityArchetypes[entityIndex] = targetArchetypeId;
		this._entityRows[entityIndex] = dstRow;
	}

	/** @internal */
	private _addComponentCold(
		entityId: EntityID,
		entityIndex: number,
		currentArch: Archetype,
		currentArchetypeId: ArchetypeID,
		def: ComponentDef,
		values?: Record<string, number>
	): void {
		if (currentArch.hasComponent(def.id)) {
			currentArch.writeFields(
				this._entityRows[entityIndex],
				def.id,
				values as Record<string, number>,
				this.changeTick
			);
			// contract: CHANGE-11
			this._noteWrite(def.id, currentArch, this._entityRows[entityIndex], entityId);
			return;
		}
		// contract: COMP-2
		const plain = this.readValues(def, values);
		this._archResolveAdd(currentArchetypeId, def.id);
		(this.addComponent as (e: EntityID, d: ComponentDef, v?: Record<string, number>) => void)(
			entityId,
			def,
			plain
		);
	}

	public addComponents(entityId: EntityID, entries: readonly TemplateEntryData[]): void {
		if (DEV) assertNoValueRead("addComponents");
		if (!this.isAlive(entityId)) {
			if (DEV) throw entityNotAliveError("addComponents", entityId);
			return;
		}

		const entityIndex = getEntityIndex(entityId);
		const currentArchetypeId = this._entityArchetypes[entityIndex] as ArchetypeID;
		const currentArch = this._archGet(currentArchetypeId);

		const n = entries.length;
		let key = n;
		for (let i = 0; i < n; i++) {
			const cid = entries[i].def.id;
			// contract: ARCH-7
			if (cid >= COMPOSITE_ADD_ID_STRIDE - 1 || n > COMPOSITE_ADD_MAX_ENTRIES) {
				key = COMPOSITE_ADD_UNKEYABLE;
				break;
			}
			key = key * COMPOSITE_ADD_ID_STRIDE + (cid + 1);
		}

		if (key !== COMPOSITE_ADD_UNKEYABLE) {
			const ce = currentArch.getCompositeAddEdge(key);
			if (ce !== undefined) {
				this._addComponentsInto(
					entityId,
					entityIndex,
					currentArch,
					this._archGet(ce.target),
					ce.target,
					ce.map,
					entries
				);
				return;
			}
		}

		if (key === COMPOSITE_ADD_UNKEYABLE && entries.some((entry) => isSparseDef(entry.def))) {
			const dense = entries.filter((entry) => !isSparseDef(entry.def));
			// contract: COMP-2
			for (const { def, values } of entries)
				if (isSparseDef(def)) this._sparseStoreOf(def).stageValues(values ?? EMPTY_VALUES);
			if (dense.length > 0) this.addComponents(entityId, dense);
			// contract: CHANGE-11
			for (const { def } of entries)
				if (isSparseDef(def)) this._sparseStoreOf(def).stampOverwrite(entityIndex, this.changeTick);
			for (const { def } of entries)
				if (isSparseDef(def)) this._sparseStoreOf(def).commitStaged(entityIndex);
			return;
		}

		let targetMask: BitSet | null = null;
		for (let i = 0; i < n; i++) {
			const cid = entries[i].def.id;
			if (targetMask !== null) {
				targetMask.set(cid);
			} else if (!currentArch.mask.has(cid)) {
				// contract: ARCH-4
				targetMask = currentArch.mask.copyInto(this._scratchTargetMask);
				targetMask.set(cid);
			}
		}

		if (targetMask === null) {
			const row = this._entityRows[entityIndex];
			let end = 0;
			// contract: COMP-2
			for (let i = 0; i < n; i++)
				end = currentArch.readFields(entries[i].def.id, entries[i].values ?? EMPTY_VALUES, end);
			end = 0;
			for (let i = 0; i < n; i++)
				end = currentArch.writeStaged(row, entries[i].def.id, end, this.changeTick);
			// contract: CHANGE-11
			for (let i = 0; i < n; i++) this._noteWrite(entries[i].def.id, currentArch, row, entityId);
			return;
		}

		// contract: COMP-2
		const items = this._archGraph.has(targetMask) ? entries : this._readEntries(entries);
		// contract: ARCH-8
		const targetArchetypeId = this._archGetOrCreateFromMask(targetMask);
		const targetArch = this._archGet(targetArchetypeId);
		const map = currentArch.transitionMapTo(targetArch);
		if (key !== COMPOSITE_ADD_UNKEYABLE) {
			currentArch.cacheCompositeAddEdge(key, targetArchetypeId, map);
		}
		this._addComponentsInto(
			entityId,
			entityIndex,
			currentArch,
			targetArch,
			targetArchetypeId,
			map,
			items
		);
	}

	private _addComponentsInto(
		entityId: EntityID,
		entityIndex: number,
		currentArch: Archetype,
		targetArch: Archetype,
		targetArchetypeId: ArchetypeID,
		map: Int16Array,
		entries: readonly { def: ComponentDef; values?: Readonly<Record<string, number>> }[]
	): void {
		const srcRow = this._entityRows[entityIndex];
		const placed = srcRow >= 0;
		const staged = placed ? targetArch.stageMove(currentArch, srcRow, map) : targetArch.stageRow();
		// contract: COMP-2
		for (let i = 0; i < entries.length; i++)
			targetArch.stageFields(staged, entries[i].def.id, entries[i].values ?? EMPTY_VALUES);

		// contract: COMP-3
		if (DEV && placed) {
			const given = entries.map((entry) => entry.def.id);
			targetArch.assertCopied(currentArch, srcRow, staged, given, "addComponents");
		}

		if (!placed) {
			// contract: ROW-4
			const disabled = srcRow === UNPLACED_DISABLED;
			this._placeStaged(targetArch, staged, entityId, entityIndex, disabled);
			return;
		}
		const tgtPre = targetArch.length;
		const tgtPreE = targetArch.enabledCount;
		const dstRow = targetArch.commitMove(
			currentArch,
			srcRow,
			staged,
			entityId,
			this.changeTick,
			this._entityRows
		);
		this._onArchShrink(currentArch);
		this._onArchGrow(targetArch, tgtPre, tgtPreE);

		this._entityArchetypes[entityIndex] = targetArchetypeId;
		this._entityRows[entityIndex] = dstRow;
		for (let i = 0; i < entries.length; i++) {
			const cid = entries[i].def.id;
			// contract: CHANGE-11
			if (currentArch.mask.has(cid)) this._noteWrite(cid, targetArch, dstRow, entityId);
		}
	}

	public removeComponent(entityId: EntityID, def: ComponentDef): void {
		if (DEV) assertNoValueRead("removeComponent");
		const entityIndex = this._liveIndex(entityId);
		if (entityIndex < 0) {
			if (DEV) throw entityNotAliveError("removeComponent", entityId, this.componentLabel(def.id));
			return;
		}

		const currentArchetypeId = this._entityArchetypes[entityIndex] as ArchetypeID;
		const currentArch = this._archGet(currentArchetypeId);

		const edge = currentArch.getEdge(def.id);
		if (edge === undefined || edge.remove === null) {
			this._removeComponentCold(entityId, currentArch, currentArchetypeId, def);
			return;
		}
		const targetArchetypeId = edge.remove;
		const targetArch = this._archGet(targetArchetypeId);
		const srcRow = this._entityRows[entityIndex];
		const tagOnly = !targetArch.hasColumns && !currentArch.hasColumns;
		const tgtPre = targetArch.length;
		const tgtPreE = targetArch.enabledCount;

		if (tagOnly) {
			targetArch.moveEntityFromTag(currentArch, srcRow, entityId, this._entityRows);
		} else {
			// contract: CHANGE-8
			this._keepRecord(def.id, currentArch, srcRow, entityId, targetArch);
			targetArch.moveEntityFrom(
				currentArch,
				srcRow,
				entityId,
				edge.removeMap!,
				this.changeTick,
				this._entityRows
			);
		}

		this._entityArchetypes[entityIndex] = targetArchetypeId;
		this._entityRows[entityIndex] = _moveResult[0];
		this._onArchShrink(currentArch);
		this._onArchGrow(targetArch, tgtPre, tgtPreE);
	}

	/** @internal */
	private _removeComponentCold(
		entityId: EntityID,
		currentArch: Archetype,
		currentArchetypeId: ArchetypeID,
		def: ComponentDef
	): void {
		if (!currentArch.hasComponent(def.id)) return;
		this._archResolveRemove(currentArchetypeId, def.id);
		this.removeComponent(entityId, def);
	}

	public removeComponents(entityId: EntityID, defs: ComponentDef[]): void {
		if (DEV) assertNoValueRead("removeComponents");
		if (!this.isAlive(entityId)) {
			if (DEV) throw entityNotAliveError("removeComponents", entityId);
			return;
		}

		const entityIndex = getEntityIndex(entityId);
		const currentArchetypeId = this._entityArchetypes[entityIndex] as ArchetypeID;
		const currentArch = this._archGet(currentArchetypeId);

		let targetMask: BitSet | null = null;
		let sparse = false;
		for (let i = 0; i < defs.length; i++) {
			const def = defs[i];
			if (isSparseDef(def)) {
				// contract: COMP-9
				this._sparseStoreOf(def);
				sparse = true;
				continue;
			}
			const cid = def.id;
			if (targetMask !== null) {
				targetMask.clear(cid);
			} else if (currentArch.mask.has(cid)) {
				targetMask = currentArch.mask.copyInto(this._scratchTargetMask);
				targetMask.clear(cid);
			}
		}

		if (targetMask !== null)
			this._removeDense(entityId, entityIndex, currentArch, targetMask, defs);
		if (!sparse) return;
		for (const def of defs)
			if (isSparseDef(def)) this._sparseStoreOf(def).removeFrom(entityIndex, entityId);
	}

	private _removeDense(
		entityId: EntityID,
		entityIndex: number,
		currentArch: Archetype,
		targetMask: BitSet,
		defs: readonly ComponentDef[]
	): void {
		// contract: ARCH-8
		const targetArchetypeId = this._archGetOrCreateFromMask(targetMask);
		const targetArch = this._archGet(targetArchetypeId);
		const srcRow = this._entityRows[entityIndex];
		const tgtPre = targetArch.length;
		const tgtPreE = targetArch.enabledCount;

		// contract: CHANGE-8
		for (let i = 0; i < defs.length; i++)
			if (!isSparseDef(defs[i]))
				this._keepRecord(defs[i].id, currentArch, srcRow, entityId, targetArch);
		const map = currentArch.transitionMapTo(targetArch);
		targetArch.moveEntityFrom(
			currentArch,
			srcRow,
			entityId,
			map,
			this.changeTick,
			this._entityRows
		);

		this._entityArchetypes[entityIndex] = targetArchetypeId;
		this._entityRows[entityIndex] = _moveResult[0];
		this._onArchShrink(currentArch);
		this._onArchGrow(targetArch, tgtPre, tgtPreE);
	}

	public hasComponent(entityId: EntityID, def: ComponentHandle): boolean {
		if (DEV && isSparseDef(def))
			throw new ECSError(
				ECS_ERROR.SPARSE_QUERY_DENSE_PATH,
				`hasComponent: ${this.componentLabel(def.id)} is not in an archetype. Use hasSparse`,
				{ component: def.id }
			);
		const entityIndex = this._liveIndex(entityId);
		if (entityIndex < 0) {
			if (DEV) assertEntityId("hasComponent", entityId);
			return false;
		}
		return this._archGet(this._entityArchetypes[entityIndex] as ArchetypeID).hasComponent(def.id);
	}

	public batchAddComponent(
		src: ArchetypeID,
		def: ComponentDef,
		values?: Record<string, number>
	): void {
		if (DEV) assertNoValueRead("batchAddComponent");
		const srcArch = this._archGet(src);
		if (srcArch.length === 0) return;
		const compId = def.id;
		if (srcArch.mask.has(compId as number)) return;
		// contract: ROW-11
		if (DEV && srcArch.iterDepth > 0) throw structuralMidWalkError("batchAddComponent");

		// contract: COMP-2
		const plain = this.readValues(def, values);
		const tgt = this._batchTarget(srcArch, compId, true);
		const tgtId = tgt.id;
		const edge = srcArch.getEdge(compId)!;
		const count = srcArch.length;
		const tgtPre = tgt.length;
		const tgtPreE = tgt.enabledCount;

		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;

		const dstStart = tgt.bulkMoveAllFrom(srcArch, edge.addMap!, this.changeTick);

		for (let i = 0; i < count; i++) {
			const idx = getEntityIndex(tgt.entityIds[dstStart + i] as EntityID);
			entArch[idx] = tgtId;
			entRow[idx] = dstStart + i;
		}

		const meta = this._componentMetas[compId as number];
		if (meta.fieldNames.length > 0 && values) {
			tgt.readFields(compId, plain, 0);
			tgt.fillStaged(dstStart, count, compId, this.changeTick);
		}
		this._onArchShrink(srcArch);
		this._onArchGrow(tgt, tgtPre, tgtPreE);
	}

	private _batchTarget(src: Archetype, compId: ComponentID, add: boolean): Archetype {
		const mask = add
			? src.mask.copyWithSet(compId as number)
			: src.mask.copyWithClear(compId as number);
		const found = this._archGraph.find(mask);
		// contract: ROW-2
		if (src.disabledCount > 0 || (found !== null && found.disabledCount > 0)) {
			const op = add ? "addComponent" : "removeComponent";
			throw new ECSError(
				ECS_ERROR.PARTITION_BULK_INTO_DISABLED,
				`batch${op[0].toUpperCase()}${op.slice(1)} is unsupported on archetypes with disabled entities, enable them first or use per-entity ${op}`
			);
		}
		// contract: ARCH-5
		this._archGraph.getOrCreateFromMasks([mask], () => src.length);
		return this._archGet(
			add ? this._archResolveAdd(src.id, compId) : this._archResolveRemove(src.id, compId)
		);
	}

	public batchRemoveComponent(src: ArchetypeID, def: ComponentDef): void {
		if (DEV) assertNoValueRead("batchRemoveComponent");
		const srcArch = this._archGet(src);
		if (srcArch.length === 0) return;
		const compId = def.id;
		if (!srcArch.mask.has(compId as number)) return;
		// contract: ROW-11
		if (DEV && srcArch.iterDepth > 0) throw structuralMidWalkError("batchRemoveComponent");

		const tgt = this._batchTarget(srcArch, compId, false);
		const tgtId = tgt.id;
		const edge = srcArch.getEdge(compId)!;
		const count = srcArch.length;
		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;
		// contract: CHANGE-8
		this._keepRecords(compId, srcArch, tgt);

		// contract: ENTITY-7
		if (!tgt.materializesRows) {
			const eids = srcArch.entityIds;
			for (let i = 0; i < count; i++) {
				const idx = getEntityIndex(eids[i] as EntityID);
				entArch[idx] = tgtId as number;
				entRow[idx] = UNASSIGNED;
			}
			srcArch.clearRows();
			this._onArchShrink(srcArch);
			return;
		}

		const tgtPre = tgt.length;
		const tgtPreE = tgt.enabledCount;
		const dstStart = tgt.bulkMoveAllFrom(srcArch, edge.removeMap!, this.changeTick);

		for (let i = 0; i < count; i++) {
			const idx = getEntityIndex(tgt.entityIds[dstStart + i] as EntityID);
			entArch[idx] = tgtId;
			entRow[idx] = dstStart + i;
		}
		this._onArchShrink(srcArch);
		this._onArchGrow(tgt, tgtPre, tgtPreE);
	}

	// =======================================================
	// Direct data access (used by SystemContext)
	// =======================================================

	public componentValues(
		entityId: EntityID,
		def: ComponentDef
	): Record<string, number> | undefined {
		const values: Record<string, number> = {};
		if (isSparseDef(def)) {
			if (!this.hasSparse(entityId, def)) return undefined;
			const store = this._sparseStoreOf(def);
			const row = store.getRow(getEntityIndex(entityId))!;
			for (let f = 0; f < row.length; f++) values[store.fieldNames[f]] = row[f];
			return values;
		}
		if (!this.hasComponent(entityId, def)) return undefined;
		const arch = this.resolveEntity(entityId);
		const row = this.resolvedRow;
		for (const name of this._componentMetas[def.id as number].fieldNames)
			values[name] = arch.readField(row, def.id, name);
		return values;
	}

	public getEntityArchetype(entityId: EntityID): Archetype {
		return this._archGet(this._entityArchetypes[getEntityIndex(entityId)] as ArchetypeID);
	}

	public getEntityRow(entityId: EntityID): number {
		return this._entityRows[getEntityIndex(entityId)];
	}

	public resolvedRow = 0;

	public resolveEntity(entityId: EntityID): Archetype {
		const index = (entityId as number) & INDEX_MASK;
		this.resolvedRow = this._entityRows[index];
		return this._archGet(this._entityArchetypes[index] as ArchetypeID);
	}

	public resolveLiveEntity(op: string, entityId: EntityID): Archetype {
		const index = this._liveIndex(entityId);
		// contract: ENTITY-12
		if (index < 0) throw entityNotAliveError(op, entityId);
		this.resolvedRow = this._entityRows[index];
		return this._archGet(this._entityArchetypes[index] as ArchetypeID);
	}

	public cursorBinder(def: ComponentHandle, stampTick: boolean): CursorBinder {
		const cid = def.id as number;
		const mask = INDEX_MASK;
		return (cursor, entity) => {
			if (DEV) {
				// contract: ACCESS-14
				if (stampTick) accessCheck.assertWrite(def);
				else accessCheck.assertRead(def);
				if (!this.isAlive(entity as EntityID))
					throw entityNotAliveError("cursor.at", entity as EntityID, this.componentLabel(cid));
			}
			const index = (entity as number) & mask;
			const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
			if (DEV) {
				if (arch.accessorColumns[cid] === undefined)
					throw new ECSError(
						ECS_ERROR.COMPONENT_NOT_REGISTERED,
						`cursor.at: ${this.componentLabel(cid)} has no columns in the archetype of entity ` +
							`${String(entity)}, the entity doesn't hold it, or it is a tag (no fields to point at)`,
						{ component: cid, entity: entity as number }
					);
			}
			// contract: CHANGE-1, CHANGE-14
			if (stampTick) {
				arch.changedTick[cid] = this.changeTick;
				if (this.anyDirtyTracked)
					this.noteSet(cid, arch, this._entityRows[index], entity as EntityID);
			}
			cursor.__cols = arch.accessorColumns[cid]!;
			cursor.__row = this._entityRows[index];
			if (DEV) rememberRow(cursor, this, entity as EntityID, arch.id);
		};
	}

	// contract: REF-3
	public isAt(entity: EntityID, archetype: number, row: number): boolean {
		const index = (entity as number) & INDEX_MASK;
		return (
			this.isAlive(entity) &&
			this._entityRows[index] === row &&
			this._entityArchetypes[index] === archetype
		);
	}

	public componentFieldNames(def: ComponentHandle): readonly string[] {
		return this._componentMetas[def.id as number].fieldNames;
	}

	// =======================================================
	// Query support
	// =======================================================

	public getMatchingArchetypes(
		required: BitSet,
		excluded?: BitSet,
		anyOf?: BitSet
	): readonly Archetype[] {
		return this._queries.matching(required, excluded, anyOf);
	}

	public registerQuery(include: BitSet, exclude?: BitSet, anyOf?: BitSet): MatchedArchetypes {
		return this._queries.register(include, exclude, anyOf);
	}

	public get archetypeCount(): number {
		return this._archGraph.archetypes.length;
	}

	// =======================================================
	// Event channels, delegations to the event registry
	// =======================================================

	// =======================================================
	// Resource storage, delegations to `ResourceRegistry` (resource_registry.ts)
	// =======================================================

	private readonly _resources = new ResourceRegistry();
}
