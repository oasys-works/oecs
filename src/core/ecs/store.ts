/***
 * Store. The world's mutable state, and every operation that changes it.
 *
 * Owns entity id allocation, component metadata, the archetype graph, the
 * entity-to-archetype map, sparse storage, the deferred buffers and the
 * change feed. A world holds one store and delegates every data operation
 * to it.
 *
 * **Who reaches a store.** `ECS` owns one and forwards to it. `SystemContext`
 * holds the same one, so a system body queues its deferred operations
 * straight into it. A plugin receives it as `PluginHost.store`, which is a
 * published type, so a plugin written outside this package calls store
 * methods directly. `Store` itself is not exported from the package entry,
 * and that alone narrows the surface. `plugin.ts` names the host members a
 * plugin is meant to use, and
 * `__tests__/integration/third_party_plugin.test.ts` writes one from them.
 *
 * **What the store refuses.** It builds no facade, runs no schedule, and
 * imports no plugin module. Relations, events, snapshots and observers each
 * install through a seam declared here, rather than living here, so a world
 * that installs none of them ships none of their code.
 *
 * Archetype-based storage with cached graph edges. Component data lives in
 * typed array columns inside each archetype. Moving an entity between
 * archetypes copies its column data from the source row to a fresh row in the
 * target archetype, then swap-removes the source row. Thus a structural
 * change moves a row, and a held row index goes stale.
 *
 * The archetype graph caches add and remove edges, so a repeated transition
 * such as "add Velocity to [Position]" resolves in O(1) after the first one.
 *
 * The deferred operations buffer into flat parallel arrays and flush in
 * batch. A system body queues, and the flush applies. That keeps an archetype
 * transition out of the middle of an iteration, where it would move the row
 * under the loop.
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
	SparseComponentStore,
	type SparseComponentDef,
	type SparseComponentID
} from "./sparse_store";
// Type-only, and every one of these is a seam the core declares and a plugin
// implements. The bodies live under `src/plugins`, which the core never names.
import type {
	RelationDef,
	RelationHooks,
	RelationLink,
	RelationServiceHost,
	RelationStoreView
} from "./relation";
import type { EventHooks, EventPosition } from "./event";
import { ResourceRegistry } from "./resource_registry";
import { QueryRegistry } from "./query_registry";
import { unsafeCast, BitSet, type TypedArrayTag } from "../../type_primitives";
import { Archetype, _moveResult, type ArchetypeColumnLayout, type ArchetypeID } from "./archetype";
import { UNPLACED_DISABLED as UNPLACED_DISABLED_IMPORT } from "./utils/unplaced";
import type { Query } from "./query";
import type { QueryHost } from "./query_cache";
import type { ArchetypeFilter, QueryTerms } from "./query_terms";
// The store shapes a consumer names without holding a `Store`. They live in a
// leaf so a module that only needs one does not import this file.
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
// Type-only: the per-consumer host seams Store implements. Neither observer.ts
// nor query.ts imports store.ts back, and both edges here erase, so no cycle
// reaches the bundle. `src/__tests__/import_graph.test.ts` holds that.
import type { ObserverHost } from "./observer";
import type { ChangeFeed } from "./change_feed";
import { ECS_ERROR, ECSError } from "./utils/error";
import { MAX_KEPT_ENTRIES, emptyArray } from "./utils/arrays";
import { pluginMissingError, pluginInstalledTwiceError } from "./utils/plugin_error";
import { EntityAllocator } from "./entity_allocator";
import { DeferredCommandBuffer } from "./deferred_commands";
import type { SaveState } from "./saved_state";
import { storeRegionBytes } from "../store/store_regions";
import type { FrameClock, SnapshotHooks, SnapshotHost } from "./snapshot";
import type { StorageProvider } from "./storage_provider";
import { ArchetypeGraph, doubledCapacity, type RowRoom } from "./archetype_graph";
import { accessCheck } from "./access_check";
import { assertNoValueRead, duringValues, enterValues, leaveValues } from "./value_read";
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
	FNV1A_PRIME,
	fnv1aStepWord,
	growColumnStore,
	growEntityIndex,
	grownIndexSpan,
	moveColumns,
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

// Local copies of the entity-id constants and `UNASSIGNED`. The by-id paths
// (`_liveIndex`, `resolveEntity`, the cursor binders) and the sparse drivers
// compare and mask with them for each entity, and an imported binding is not a
// constant to the optimizer: the package build puts this file and the modules
// of these constants in different chunks, and a value read through the import
// cell is a load, not an immediate. For the same reason the sparse drivers
// compose an id inline and do not call `createEntityId`. See the note on the
// accessor state in ref.ts for the measurement.
const INDEX_BITS = INDEX_BITS_IMPORT;
const INDEX_MASK = INDEX_MASK_IMPORT;
const RETIRED_GENERATION = RETIRED_GENERATION_IMPORT;
const UNASSIGNED = UNASSIGNED_IMPORT;
const UNPLACED_DISABLED = UNPLACED_DISABLED_IMPORT;

/** Sentinel in a `Template.overrideIndex`: the field name is owned by more
 * than one component, so a flat per-instance override cannot disambiguate
 * which column it means. Overriding such a field throws in `DEV`. */
const TEMPLATE_OVERRIDE_AMBIGUOUS = -1;

const NO_NAMES: readonly string[] = Object.freeze([]);
const NO_ROW = -1;
/** The id of a queued add until its spawn has one. */
const NO_ENTITY = unsafeCast<EntityID>(-1);

/** The ids in one run of `forEachSparseIds`. The buffer stays in L1. */
const SPARSE_BATCH = 1024;

/** Scratch buffer for folding an f64 sparse field into `stateHash` as two
 * little-endian u32 words. One `Store` runs on one thread, so calls reuse it.
 * The explicit little-endian read matches the dense column path's byte
 * assembly, so the digest stays architecture-independent. */
const F64_HASH_SCRATCH = new DataView(new ArrayBuffer(8));

/**
 * Composite-add edge cache key construction. The plural-add key packs
 * the entry def ids as a base-`COMPOSITE_ADD_ID_STRIDE` number seeded with the
 * entry count: digits are `def + 1` (so id 0 is never a vanishing leading
 * zero), the stride exceeds the `< 128` dense-component-id ceiling, and the
 * count seed keeps different-arity adds in disjoint magnitude bands. The result
 * is an exact key, equal keys ⇔ equal (ordered) id lists, so a cache hit
 * needs no `equals` verification. `MAX_ENTRIES` caps the pack at
 * `MAX_SAFE_INTEGER` (8 × 129⁷ < 2⁵³). A larger or out-of-range add skips the
 * cache and takes the final-mask resolve, which is correct but uncached. */
const COMPOSITE_ADD_ID_STRIDE = 129; // STORE_DESCRIPTOR_COMPONENT_LIMIT (128) + 1
const COMPOSITE_ADD_MAX_ENTRIES = 7;
/** Sentinel `key`: this add is not cacheable, because it holds too many entries
 * or a def id at the stride or past it. Negative, so it cannot collide with any
 * real packed key. */
const COMPOSITE_ADD_UNKEYABLE = -1;

/** Runtime shape of one template entry or `addComponents` entry: a def plus
 * optional field values (an omitted field zero-fills). The public authoring
 * surface is callable-bundle varargs, schema-checked for each item by
 * `StrictBundles` in `component.ts`. The `ECS` facade normalizes those bundles
 * into this erased array before it calls the store, so the store stays
 * schema-agnostic. */
type TemplateEntryData = {
	readonly def: ComponentDef;
	readonly values?: Readonly<Record<string, number>>;
};

/** Union of every field name owned by a component in `Defs` (distributes
 * over the def list). */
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
	/** Rows for the first archetypes that outgrow `initialCapacity`. Default none,
	 * so each one doubles. */
	columnShare?: ColumnShare | null;
	/** Pluggable SAB buffer source. When provided, `createColumnStore`,
	 * `extendColumnStore`, and `growColumnStore` route through it. Default is
	 * `growableSabAllocator`. Typed `InPlaceBufferAllocator`: a live
	 * Store's flush loops hoist entity-index views across grows, so only
	 * in-place allocators may back one, the constructor also
	 * runtime-asserts the marker for untyped JS callers. Consumers normally
	 * don't touch this directly. `ECSOptions.memory` resolves to it. */
	bufferAllocator?: InPlaceBufferAllocator;
	/** Sizing intent the world was constructed with, used to phrase
	 * allocator-cap and entity-index-overflow errors in the caller's own
	 * terms instead of raw bytes. Wired by
	 * `ECS` from `resolveECSMemory`. Absent for bare test Stores. */
	capContext?: ECSMemoryCapContext;
	/** Fired after every SAB resize (extend or grow). The new SAB has
	 * already been built and archetypes have already refreshed their
	 * views by the time this fires. `ECS` uses it to call `setLayout` on every
	 * subscribed layout listener, so a WASM-side cached pointer re-walks. */
	onBufferReplaced?: () => void;
	/** Max live entities. The entity-index region starts with this many slots,
	 * and it grows when retired slots use them up.
	 * Default `ENTITY_INDEX_DEFAULT_CAPACITY` (`1 << 20`, the full EntityID
	 * index space). Exceeding this at runtime throws `EID_MAX_INDEX_OVERFLOW`.
	 * Tests with small entity counts may set lower to shrink the SAB region or
	 * to make index exhaustion reachable. */
	entityIndexCapacity?: number;
	/** `ECSOptions.onWarn`. Default `console.warn`. */
	onWarn?: (message: string) => void;
	/** Byte offset inside the backing where the store header goes. Default 0.
	 * Forwarded verbatim to `createColumnStore`, and every offset in the bytes
	 * is relative to it. `ECSOptions.memory.storeBase` resolves to it. */
	storeBase?: number;
	/** Consumer-declared SAB regions, forwarded verbatim to
	 * `createColumnStore`. Each `StoreRegionSpec` carries an opaque `region_id`,
	 * a precomputed byte size, and an `init` closure. The engine lays them out
	 * generically and exposes them through `regionHandle(id)` and
	 * `regionOffset(id)`. A consumer supplies the specs. The engine ships no
	 * region of its own. Omitted ⇒ none. */
	regions?: readonly StoreRegionSpec[];
	/** Byte size of the opt-in sim-bindings region, forwarded verbatim to
	 * `createColumnStore`. A consumer that attaches a WASM backend passes its own
	 * size, computed from its own binding manifest. The host then writes the
	 * `(component_id, field_id)` ids into the region. Omitted or 0 ⇒ no region,
	 * so a pure-TS world pays nothing for the WASM seam. The size stays out of
	 * the engine ABI, so a manifest edit does not drift an engine golden. */
	bindingsRegionBytes?: number;
	/** Opt into the **determinism surface**. Default `false`.
	 * Gates the three methods that fold and serialize state in canonical (sorted)
	 * order: `stateHash`, `snapshotSparse`, `restoreSparse`. When `false`
	 * those throw `DETERMINISM_DISABLED`, the canonical-ordering tax (sparse
	 * `canonicalIndices` sort + relation target-set sort) is never paid, and a
	 * consumer can't accidentally read a non-canonical digest. When `true`,
	 * today's behavior is reproduced bit-for-bit. This is the only effect of the
	 * flag: it does not touch the per-tick path, the in-place-allocator invariant
	 * (a memory-safety requirement that holds regardless), or the
	 * always-on `enabled_count` partition maintenance. The flag's value is a
	 * plugin gate, not a hot-path switch. `stateHash` and the snapshot are
	 * never called per tick. */
	deterministic?: boolean;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

const RETIRED_SLOT_REASON = `A slot retires after ${MAX_LIVE_GENERATION} entities, so that no id names two of them`;

function missingSparseError(): ECSError {
	return new ECSError(
		ECS_ERROR.COMPONENT_NOT_REGISTERED,
		`entity does not hold this sparse component`
	);
}

function foldWords(digest: number, words: Uint32Array): number {
	let h = digest | 0;
	for (let w = 0; w < words.length; w++) h = Math.imul(h ^ words[w], FNV1A_PRIME);
	return h;
}

export class Store implements ChangeFeed, ObserverHost, QueryHost {
	// --- Entity ID management ---
	// Generational slot allocation (generations view, high-water, free-list,
	// alive count) lives in `EntityAllocator`. `_entityArchetypes` and
	// `_entityRows` stay here, which archetype and row a live slot occupies is
	// membership state, not allocation state.
	//
	// The generations, archetype and row views are
	// Int32Arrays into the SAB's entity-index region, so a WASM system can
	// resolve `entityId → (archetype_id, row)` with no callback into TS.
	// A reallocation of the SAB replaces the view objects, on an extend and on
	// a grow. The engine refreshes them, and replants the allocator's, inside
	// `_handleBufferResized` before any caller observes the new SAB.
	private readonly _entityAllocator: EntityAllocator;

	// --- Component metadata ---
	// Parallel array indexed by ComponentID: fieldNames, fieldIndex, and fieldTypes
	// for building archetype column layouts. The array's length is the next
	// component id, so no separate counter exists to fall out of step with it.
	// A flush loop, a spawn and the observer dispatch each hoist this array to
	// a local, which is why it stays a Store field while the code that fills it
	// lives in `component_registry.ts`.
	private readonly _componentMetas: ComponentMeta[] = [];

	// --- Sparse storage class (out-of-identity components) ---
	// Parallel array indexed by SparseComponentID. Each store holds a sparse
	// component's membership + data keyed by entity index, outside the archetype
	// mask, add and remove cause no archetype transition and consume no identity
	// bit. A separate id space from the dense component ids, which is the
	// mechanism by which sparse components escape the
	// STORE_DESCRIPTOR_COMPONENT_LIMIT cap.
	private readonly _sparseStores: SparseComponentStore[] = [];
	/** Debug names parallel to `_sparseStores`, diagnostics only. */
	private readonly _sparseNames: (string | undefined)[] = [];
	/** The reused result of `drainSparseSet`, parallel to `_sparseStores`,
	 * allocated for a sparse component with an entity-level onSet. */
	private readonly _sparseDrains: (EntityID[] | undefined)[] = [];

	// --- Relations (sparse (relation, target) pairs) ---
	// Registry + traversal algorithms live in the relations plugin. The Store's
	// relation methods below are one-line delegations. Wired in the constructor
	// through the narrow `RelationServiceHost` seam.
	// Installed by the relations plugin, `null` until then. The destroy
	// paths test it before the existing `count > 0` gate, which keeps the
	// no-relation world on the same branch it already took.
	private _relations: RelationHooks | null;

	// --- Event channels ---
	// The channel array, the key map and the clock of the events live in the
	// events plugin registry. The event methods below delegate to it.
	// Installed by the events plugin, `null` until then. `ECS.update` tells it
	// when an update starts and ends, and a world without the plugin pays a few
	// null tests per frame.
	private _events: EventHooks | null;
	/** Who holds the position of each reader of events. A save asks here. */
	public readonly eventReaders: {
		systems: () => readonly EventPosition[];
		observers: () => readonly EventPosition[];
	};

	// --- Archetype management ---
	// Topology (archetype list, mask→id map, id counter, inverted component
	// index, edge resolution and creation) lives in `ArchetypeGraph`.
	// Storage lifecycle stays here: `_extendStore` (SAB
	// extend + view refresh), `_materializeArchetype` (column-store binding
	// + grow handler) are the graph's storage host seams, and its
	// `fanIntoQueries` seam calls `QueryRegistry` below. Flush loops hoist
	// `_archGraph.archetypes` and
	// `.componentIndex` to locals, the graph is their sole writer and
	// archetypes are never removed, so hoisted references stay valid.
	private readonly _archGraph: ArchetypeGraph;
	private _emptyArchetypeId: ArchetypeID;

	// entityIndex → ArchetypeID (`UNASSIGNED` = not in any archetype).
	// SAB-backed. `EntityAllocator.generations` carries the lifecycle comment.
	private _entityArchetypes: Int32Array;
	// entityIndex → row within its archetype (`UNASSIGNED` = no row,
	// `UNPLACED_DISABLED` = no row and disabled).
	// SAB-backed.
	private _entityRows: Int32Array;

	// --- Query registry ---
	// The registered-query records, the mask resolver that fills them, and the
	// fan-in of a new archetype live in `QueryRegistry`. The Store's query
	// methods below are one-line delegations, and the graph's
	// `fanIntoQueries` host seam calls the registry directly. It reads the
	// graph through its own closure host and writes nothing the Store owns.
	private readonly _queries: QueryRegistry;

	// --- Deferred operation buffers ---
	// The pending buffers and the phase-flush drain policy (fast path,
	// observed fixed point, re-entrancy guard) live in `DeferredCommandBuffer`.
	// The batch appliers (`_flushAdds` etc.) stay here with the
	// transition, dirty and observer machinery they are entangled with, reached
	// through the collaborator's closure host.
	private readonly _deferred: DeferredCommandBuffer;

	// --- Snapshot and resume service ---
	// Snapshot and resume orchestration, serialization, framing,
	// and fail-closed validation live in the snapshots plugin. The Store keeps
	// the DETERMINISM_DISABLED gates and the scheduling state around a restore.
	// Installed by the snapshot plugin, `null` until then. Cold path: every
	// read goes through the `snapshots` accessor, which is never in a loop.
	private _snapshots: SnapshotHooks | null;

	// --- Plugin storage providers ---
	// Registration order sets the digest fold order and the snapshot section
	// order. `_purgers` holds the providers that supply `purge`.
	private readonly _storages: StorageProvider[] = [];
	private readonly _purgers: StorageProvider[] = [];
	private readonly _savers: SaveState[] = [];
	private readonly _restoreHooks: (() => void)[] = [];

	// =======================================================
	// Plugin install seams and the accessors a caller reaches by name
	// =======================================================

	// The collaborators a caller reaches by name.
	//
	// These used to be reached through one delegating method per operation on
	// this class: `store.addRelation` forwarded to `_relationService.addRelation`
	// and so on, for thirty operations across four collaborators. The forwarding
	// carried no logic. It only widened this class and hid which object owns
	// the state. A caller now names the owner, and a new operation on a
	// collaborator needs no edit here.
	//
	// Cold path, every one. The hot paths (`forEachSparseMatch`, the destroy
	// loops, the state digest) still reach `_relationService` through the
	// private field, so no accessor sits inside a loop.
	public get relations(): RelationHooks {
		if (this._relations === null) throw pluginMissingError("relations", "ecs.relations");
		return this._relations;
	}

	/** The relation service, for a caller that is not `ecs.relations`.
	 *
	 * The getter above names `ecs.relations` in its fault. That is the wrong
	 * remedy when a system context or a query term reached the service. Every
	 * seam a user can reach passes its own name here. Error path only. The
	 * successful read is the same field read the getter makes. */
	public requireRelations(api: string): RelationHooks {
		if (this._relations === null) throw pluginMissingError("relations", api);
		return this._relations;
	}

	/** Build the host the relation service needs. Closures, not field
	 * references: `generations`, `entityArchetypes` and `entityRows` are
	 * reallocated when capacity grows, so each accessor re-reads the live
	 * field. */
	public relationHost(): RelationServiceHost {
		return {
			isAlive: (id) => this.isAlive(id),
			hasSparse: (entityId, def) => this.hasSparse(entityId, def),
			pushSparseStore: (fieldNames, fieldTypes) => this._pushSparseStore(fieldNames, fieldTypes),
			sparseStoreOf: (def) => this._sparseStoreOf(def),
			sparseStores: () => this._sparseStores,
			entitySpan: () => this._entityAllocator.highWater,
			generations: () => this._entityAllocator.generations,
			entityArchetypes: () => this._entityArchetypes,
			entityRows: () => this._entityRows,
			archetypes: () => this._archGraph.archetypes,
			forEachSparseMatch: (filter, denseArchetypes, cb) =>
				this.forEachSparseMatch(filter, denseArchetypes, cb)
		};
	}

	/** See `PluginHost.registerStorage`. Cold. */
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

	/** Install the relations plugin. Called once, by the plugin. */
	public installRelations(service: RelationHooks): void {
		if (this._relations !== null) throw pluginInstalledTwiceError("relations");
		this._relations = service;
	}
	public get events(): EventHooks {
		if (this._events === null) throw pluginMissingError("events", "ecs.events");
		return this._events;
	}

	/** The event registry, for a caller that is not `ecs.events`. Names the
	 * seam the user reached, the way `requireRelations` does. */
	public requireEvents(api: string): EventHooks {
		if (this._events === null) throw pluginMissingError("events", api);
		return this._events;
	}

	/** The events plugin is installed. */
	public get hasEvents(): boolean {
		return this._events !== null;
	}

	/** Install the events plugin. Called once, by the plugin. */
	public installEvents(registry: EventHooks): void {
		if (this._events !== null) throw pluginInstalledTwiceError("events");
		this._events = registry;
	}
	/** Build the host a snapshot plugin needs. Only the store can reach
	 * these fields, so it builds the record and the plugin owns the service.
	 * The accessors re-read live fields per call: the column store and the
	 * entity-index views are replaced on a restore. All cold path. */
	public snapshotHost(): SnapshotHost {
		return {
			sparseStores: () => this._sparseStores,
			// A world with no relation plugin has no relation side data, and
			// an empty section is what the snapshot format already writes for a
			// world that registered no relation.
			relationStores: () => (this._relations === null ? [] : this._relations.stores),
			isAlive: (id) => this.isAlive(id),
			storages: () => this._storages,
			generations: () => this._entityAllocator.generations,
			archetypes: () => this._archGraph.archetypes,
			columnStore: () => this._columnStore,
			entityLimit: () => this._entityLimit,
			tick: () => this.tick,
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
				this.queryDirtyEpoch++;
				this._rowCountsDirty = true;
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

	/** Send a dev diagnostic to `ECSOptions.onWarn`. */
	public warn(message: string): void {
		this._onWarn(message);
	}

	/** See `ECS.onTransact`. */
	public onTransact(save: SaveState): () => void {
		this._savers.push(save);
		return () => {
			const i = this._savers.indexOf(save);
			if (i >= 0) this._savers.splice(i, 1);
		};
	}

	/** See `ECS.onRestore`. */
	public onRestore(fn: () => void): () => void {
		this._restoreHooks.push(fn);
		return () => {
			const i = this._restoreHooks.indexOf(fn);
			if (i >= 0) this._restoreHooks.splice(i, 1);
		};
	}

	/** The allocator, which is its own snapshot seam. Handed to the plugin
	 * so the store need not construct the service itself. */
	public get entityAllocator(): EntityAllocator {
		return this._entityAllocator;
	}

	/** Install the snapshot plugin. Called once, by the plugin. */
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
	// Three sub-banners, one property. None of this state folds into
	// `stateHash` and none of it survives a snapshot. A world that replays the
	// same operations from the same bytes reaches the same digest whatever the
	// schedule did to the ticks, the observer counters or the dirty lists. The
	// three field comments below each say so on their own. The banner says it
	// once for all three, so a reader knows why they sit together and a split
	// knows they move together.

	// --- World tick, change tick and trace ---
	// Shared core state. Every section stamps or reads the change tick, so it
	// is core the way the entity index is core, not state the deferred buffers
	// own. It sat under the deferred-buffer banner only because no banner
	// separated the two.
	public tick: number = 0;
	public readonly frameClock: FrameClock;

	/** The change tick. A monotonic counter that the schedule advances before
	 * each system run, before each phase flush, before the onSet dispatch and
	 * at the end of each update. Every write stamps it on the archetype column
	 * it touches, and a consumer compares against the value of its own last
	 * run. The frame tick above cannot order a writer and a reader inside one
	 * frame, so a write by an earlier system was reported on two frames. This
	 * counter orders them. It starts above the initial column stamp, so the
	 * first run of a system sees every row that exists. A scheduling artifact:
	 * not in `stateHash` or the snapshot, and monotonic across a restore. */
	public changeTick: number = 1;

	/** Advance the change tick and return the new value, the stamp for the
	 * run that follows. Hot path: one increment per system run. */
	public advanceChangeTick(): number {
		return ++this.changeTick;
	}

	/** Per-world frame-trace sink, installed via `ECS.setTrace`.
	 * `null` unless a consumer attaches a recorder. Every call site is
	 * `if (DEV) store.trace?.…`, so production builds dead-code-eliminate
	 * the seam and pay only this one nullable field. The sink observes. It never
	 * folds into `stateHash`. It is a scheduling artifact, like `_changedTick`
	 * and like the observer state below. */
	public trace: FrameTraceSink | null = null;

	// --- Component observers ---
	// Count of components with any onAdd and onRemove observer. While 0, the
	// structural-flush fast path is byte-for-byte unchanged (no event collection,
	// no fixed-point loop). The whole subsystem is additive and inert until an
	// observer registers, observer, dirty and event state lives entirely here and is
	// not folded into `stateHash` or snapshot (a scheduling artifact, like
	// `_changedTick`).
	private _structuralObserverCount = 0;
	/** Count of components with any onDisable and onEnable observer. While 0
	 * (with `_structuralObserverCount` also 0), `flushStructural` takes the
	 * byte-for-byte fast path and the toggle drain skips event collection. */
	private _toggleObserverCount = 0;
	/** One flag record for each consumer of the change feed, keyed by the
	 * plugin name, each array indexed by component id and sparse. The
	 * store merges by OR across the records, so the flags a component carries
	 * are the union of what every consumer asked for. Cold: written when a
	 * consumer gains or loses an observer, read on the same call. */
	private readonly _observationFlags = new Map<string, ObservationFlags[]>();
	/** The sparse half of the record above, one boolean for each sparse
	 * component a consumer wants the entity grain of. */
	private readonly _sparseObservationFlags = new Map<string, boolean[]>();
	/** Reused effective-event scratch for the current flush round. */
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
	/** Installed via `addStructuralHook`, each one dispatches a round's
	 * collected events to one consumer of the change feed, which may enqueue
	 * further structural ops. Empty on a world that installed no consumer, and
	 * the flush reads it once per round. */
	private readonly _structuralHooks: ((ev: StructuralObserverEvents) => void)[] = [];

	/** Add a consumer of the structural event batches. Each round of the
	 * observed flush hands its effective events to every hook, in install
	 * order. The events scratch is store-owned and reused, so a hook reads it
	 * during the call and copies whatever it keeps. Cold path. */
	public addStructuralHook(fn: (ev: StructuralObserverEvents) => void): void {
		this._structuralHooks.push(fn);
	}

	// Destroy fires onRemove for every component the entity carried (a destroy is
	// a remove of the whole mask). `flushDestroys` walks the dying entity's
	// archetype mask through this reused, pre-bound bit visitor, one allocation
	// at construction, none per destroyed entity, collecting an effective-remove
	// event per observed component into `_obsEvents`. `_collectDestroyEid`
	// carries the current entity across the `BitSet.forEach` callback. Inert
	// unless `_structuralObserverCount > 0`. See `flushDestroys`.
	private _collectDestroyEid = 0;
	private readonly _collectDestroyRemoveBit = (cid: number): void => {
		if (!this._componentMetas[cid].obsRem) return;
		const ev = this._obsEvents;
		ev.remComp[ev.remLen] = cid;
		ev.remEid[ev.remLen] = this._collectDestroyEid;
		ev.remLen++;
	};

	// Disable and enable fan a *net* toggle transition out to an onDisable and onEnable
	// per carried component, like the destroy fan-out above, a disable is a
	// soft remove of the whole mask from default queries. `_flushToggles` walks
	// each net-toggled entity's archetype mask through the matching pre-bound
	// visitor, collecting an event per observed component into `_obsEvents`.
	// `_collectToggleEid` carries the current entity across `BitSet.forEach`.
	// Inert unless `_toggleObserverCount > 0`.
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
	/** Net-transition snapshot for the toggle drain: entity → its disabled
	 * state at the start of the drain. Reused, cleared each drain. Lets
	 * `_flushToggles` emit one event per *net* transition (disable→enable→disable
	 * within a tick = a single onDisable) instead of one per buffered op, required
	 * because the radix canonical-order pass would otherwise reorder duplicate eids
	 * and mis-sequence a consumer's delete and republish. */
	private readonly _toggleInitial = new Map<EntityID, boolean>();

	// --- The row grain: the row tick plane and the dirty list ---
	// A component with row ticks (`trackRows`) has a tick column in every
	// archetype that holds it (`Archetype.rowTicks`), and every write path
	// stamps the row. A reader compares a row's tick with its own last run
	// (`cols.ticksRead`, `ChangedQuery.forEachColumns`). An entity-level onSet
	// adds the dirty list: a by-id record (`setField`, `ref`, a cursor,
	// `markChanged`, an overwrite, an enable) also pushes the entity when the
	// row's previous stamp lay at or below the last drain, so a row joins the
	// list one time per drain and no per-entity dedup byte exists. A chunk loop records through
	// `cols.ticksMut(def)` with one store per row and no push, and the drain
	// scans the plane of each stamped archetype in the frames where that
	// happened, or where the list outgrew `listCap`. Drained at the
	// post-update detection point.
	/** True once any component has row ticks. Gates the record at every write
	 * site, so a world without one pays a load and a branch there. */
	public anyDirtyTracked = false;
	/** The components with row ticks, for the archetypes born later. */
	private readonly _dirtyTrackedCids: number[] = [];
	private readonly _dirtyLists: (EntityID[] | undefined)[] = [];
	private readonly _drainResults: (DrainResult | undefined)[] = [];

	/** Set by any path that changes a SAB-backed archetype's live row count
	 * (`flushStructural` and `flushDestroys` when they did work, immediate
	 * `destroyEntity`, `addComponent(s)`, `removeComponent(s)` on the
	 * Store). Cleared by `publishRowCounts`. Lets read-only
	 * phases' `ctx.flush` skip the descriptor walk entirely. */
	private _rowCountsDirty: boolean = false;

	/** Monotonic counter bumped by every membership-changing path (immediate
	 * `addComponent(s)`, `removeComponent(s)`, `destroyEntity`,
	 * `batchAddComponent`, `batchRemoveComponent`, `flushStructural`,
	 * `flushDestroys`, and new-archetype installs in `ArchetypeGraph.install`).
	 * Read by `Query.nonEmptyArchs()` via `QueryResolver.getQueryDirtyEpoch`.
	 * A query whose stored `_lastSeenEpoch` matches the current epoch
	 * reuses its cached non-empty list. Replaces the previous walk
	 * over `_registeredQueries` that wrote one dirty bit per query per
	 * mutation. A startup that adds many rows used to write one bit for each
	 * query at each mutation. Now it writes one integer increment. Public, so
	 * ECS can forward through its `QueryResolver` impl. It is not part of the
	 * user-facing API. */
	public queryDirtyEpoch: number = 0;

	// =======================================================
	// Construction, the SAB backing and the memory plan
	// =======================================================

	// --- SAB-backed ECS columns ---
	// every Archetype's column views are TypedArrays over this SAB. When a
	// new archetype is discovered we `extendColumnStore` to plant its region
	// at the SAB tail, refresh every pre-existing archetype's column views
	// (the realloc moved them, that's the `view_stamp` contract), then
	// construct the new archetype via `Archetype.fromColumnStore`. The
	// heap-backed `TypedArrayFor[tag]` fallback in `archetype.ts` is no
	// longer reached from this code path. It stays compileable until a
	// later change removes it.
	private _columnStore: ColumnStore;

	/** Row capacity every new archetype's columns start with. Taken from
	 * `StoreOptions.initialCapacity` at construction, read again by the
	 * archetype graph's `initialCapacity` host closure whenever it plants a
	 * new archetype. It sat under the row-grain banner, which owns the change
	 * detection state, and it sizes the backing instead. */
	private readonly _initialCapacity: number;
	private readonly _columnShare: ColumnShare | null;

	private _grownCapacity(
		capacity: number,
		rows: number,
		grown: readonly ArchetypeGrowSpec[] = []
	): number {
		const doubled = doubledCapacity(capacity, rows);
		const share = this._columnShare;
		if (share === null || rows <= capacity || doubled >= share.rows) return doubled;
		let given = 0;
		for (const arch of this._columnStore.archetypes.values())
			if (arch.rowCapacity >= share.rows && arch.columnsInOrder.length > 0) given++;
		for (const spec of grown) if (spec.newRowCapacity >= share.rows) given++;
		return given < share.archetypes ? share.rows : doubled;
	}

	/** Installed on every SAB-backed Archetype so the Archetype can
	 * request a SAB grow when an insertion would exceed its column
	 * capacity. Doubles the offending archetype's row capacity (or jumps
	 * to whatever fits `arch.length + additional`, whichever is larger),
	 * reallocs the SAB via `growColumnStore` (live rows of every archetype
	 * are carried forward), and republishes column views to every
	 * SAB-backed archetype. */
	private readonly _growHandler = (arch: Archetype, additional: number): void => {
		const archId = arch.id as number;
		const storeArch = this._columnStore.archetypes.get(archId);
		if (storeArch === undefined) {
			throw new ECSError(
				ECS_ERROR.ARCHETYPE_NOT_FOUND,
				`growHandler invoked on archetype ${archId} which has no SAB region`
			);
		}
		const oldCapacity = storeArch.rowCapacity;
		// Double until the new capacity covers the rows. Doubling keeps the
		// amortised cost of N inserts O(N).
		const newCapacity = this._grownCapacity(oldCapacity, arch.length + additional);

		const growSpecs: ArchetypeGrowSpec[] = [];
		const archs = this._archGraph.archetypes;
		for (let i = 0; i < archs.length; i++) {
			const a = archs[i];
			const sa = this._columnStore.archetypes.get(a.id as number);
			if (sa === undefined) continue;
			growSpecs.push({
				archetypeId: a.id as number,
				// only the overflowing archetype's capacity grows. The rest stay
				// at their current capacity (growColumnStore rejects shrinks).
				newRowCapacity: (a.id as number) === archId ? newCapacity : sa.rowCapacity,
				// Tag-only archetypes have no SAB column data, their `length`
				// grows on the heap-backed `_entityIds` past `sa.row_capacity`
				// (the SAB descriptor's capacity is metadata only when columns
				// is empty). Report row_count=0 for them so growColumnStore
				// doesn't reject the spec on a vacuous bound check.
				rowCount: a.hasColumns ? a.length : 0
			});
		}
		// No cap-fallback, by design. This call throws once the requested size
		// crosses the allocator's cap. The throw propagates, rather than being
		// caught to realloc into a fresh allocator or compact holes.
		// The catch below does not soften that: a cap hit is re-thrown, still
		// fatal, with the caller's declared sizing intent attached so
		// the failure is diagnosable in the caller's own terms.
		let growResult;
		try {
			growResult = growColumnStore(
				this._columnStore,
				{ archetypes: growSpecs },
				this._bufferAllocator
			);
		} catch (cause) {
			throw this._explainRefusal(cause);
		}
		this._columnStore = growResult.store;
		// In-place fast path (the grow-side analogue): only the grown
		// archetypes' columns moved, so every other archetype's views are
		// still valid, refresh only the grown ones. The realloc path moved
		// everything, so `viewsPreserved` is false and we refresh all.
		if (growResult.viewsPreserved) {
			const grownIds = growResult.grownArchetypeIds;
			for (let i = 0; i < grownIds.length; i++) {
				const a = this._archGet(grownIds[i] as ArchetypeID);
				if (a.isBufferBacked) a.refreshViews(this._columnStore);
			}
		} else {
			for (let i = 0; i < archs.length; i++) {
				if (archs[i].isBufferBacked) archs[i].refreshViews(this._columnStore);
			}
		}
		this._handleBufferResized();
	};

	/** @internal Leave the bytes of these columns to a worker that may still write to them. Throws
	 * when the backing has no room for new ones, and then nothing has moved. */
	public leaveColumns(archetypes: readonly Archetype[]): void {
		const moved = archetypes.filter((arch) => arch.isBufferBacked && arch.hasColumns);
		this._columnStore = moveColumns(
			this._columnStore,
			moved.map((arch) => ({ archetypeId: arch.id as number, rowCount: arch.length }))
		);
		for (const arch of moved) arch.refreshViews(this._columnStore);
		this._rowCountsDirty = true;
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
		this._refreshEntityIndexViews();
		for (const arch of this._archGraph.archetypes)
			if (arch.isBufferBacked) arch.refreshViews(shrunk);
		return true;
	}

	/** Only retired slots push the index past its first capacity, so this runs
	 * once for each doubling and never on the path of a live entity. */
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

	/** The next capacity of an index that must hold `slots`, or 0 when it holds them. */
	private _indexCapacityFor(slots: number): number {
		let capacity = this._entityIndexCapacity;
		if (slots <= capacity) return 0;
		while (capacity < slots) capacity *= 2;
		return Math.min(capacity, MAX_INDEX + 1);
	}

	private _explainSlots(cause: unknown, capacity: number): unknown {
		if (!(cause instanceof StoreCapExceededError || cause instanceof StoreLayoutOverflowError))
			return cause;
		const bytes = cause instanceof StoreCapExceededError ? cause.requestedBytes : Infinity;
		const limit = (cause instanceof StoreCapExceededError ? cause.capBytes : null) ?? 0;
		// The slots fit alone, so it is the columns that have no room.
		if (this._storeBase + grownIndexSpan(this._columnStore, capacity) <= limit)
			return this._explainRefusal(cause);
		return new ECSError(
			ECS_ERROR.EID_MAX_INDEX_OVERFLOW,
			`This world needs more entity slots, and its memory limit leaves no room for them: ` +
				`${this._entityAllocator.retiredCount} of its ${this._entityIndexCapacity} slots are retired. ${RETIRED_SLOT_REASON}. ` +
				`${this._howToGetSlots(bytes)}. ` +
				`Caused by: ${cause.message}`
		);
	}

	private _howToGetSlots(bytes: number): string {
		return bytes > STORE_MAX_BYTE_OFFSET
			? "A world cannot use more memory than this one has. Move the entities to a new world"
			: "Raise memory.maxBytes, or the maximum of the wasm memory";
	}

	private _warnRetiredSlots(): void {
		const capacity = this._entityIndexCapacity;
		const retired = this._entityAllocator.retiredCount;
		if (this._warnedRetired || retired * 2 < capacity) return;
		const capBytes = this._capContext?.capBytes ?? Infinity;
		const usedUp = capacity > MAX_INDEX;
		const span = usedUp ? 0 : grownIndexSpan(this._columnStore, capacity * 2);
		const bytes = this._storeBase + span;
		if (!usedUp && span <= STORE_MAX_BYTE_OFFSET && bytes <= capBytes) return;
		this._warnedRetired = true;
		this._onWarn(
			`${retired} of ${capacity} entity slots are retired, and this world cannot add slots. ${RETIRED_SLOT_REASON}. ` +
				`Spawning stops when no slot is left. ` +
				(usedUp ? "Move the entities to a new world before that" : this._howToGetSlots(bytes))
		);
	}

	/** Build the intent-aware fatal for an allocator cap hit. The
	 * allocator can only name raw bytes. The Store knows what the caller
	 * declared (`capContext`) and how many entities are live, so the error
	 * names the live count beside the declared one instead of leaving the
	 * caller to reverse-engineer byte counts. Fatality is
	 * unchanged (no grow-beyond-cap fallback). */
	private _capExceededError(cause: StoreCapExceededError | StoreLayoutOverflowError): ECSError {
		const ctx = this._capContext;
		// The constructor can get here before it makes the entity allocator.
		const live = (this._entityAllocator as EntityAllocator | undefined)?.aliveCount ?? 0;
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

	private _explainRefusal(cause: unknown): unknown {
		return cause instanceof StoreCapExceededError || cause instanceof StoreLayoutOverflowError
			? this._capExceededError(cause)
			: cause;
	}

	private readonly _bufferAllocator: InPlaceBufferAllocator;
	private readonly _capContext: ECSMemoryCapContext | undefined;
	private readonly _onBufferResized: (() => void) | undefined;
	private readonly _onWarn: (message: string) => void;
	private _warnedRetired = false;

	/** Construct with an `_initialCapacity` number (legacy form) or an
	 * options object (adds `bufferAllocator` and
	 * `onBufferReplaced` callback). Both signatures coexist so test fixtures
	 * that pass `new Store(4)` keep working. */
	constructor(arg?: number | StoreOptions) {
		const opts: StoreOptions = typeof arg === "number" ? { initialCapacity: arg } : (arg ?? {});
		this._initialCapacity = opts.initialCapacity ?? DEFAULT_COLUMN_CAPACITY;
		this._columnShare = opts.columnShare ?? null;
		// Default to `growableSabAllocator`. Existing
		// TypedArray column views survive `.grow()` in-place, the engine's
		// hot extend path skips the realloc-and-republish work that
		// dominated lazy archetype registration. Callers wanting the
		// classical per-extend fresh-SAB behavior (or `wasmMemoryAllocator`
		// for the WASM FFI) pass an explicit `bufferAllocator`.
		this._bufferAllocator = opts.bufferAllocator ?? growableSabAllocator();
		// Enforced at the boundary: a live Store's flush loops
		// hoist entity-index views across grows, which is only correct for an
		// in-place allocator. The option type already rejects non-in-place
		// allocators at compile time. This backstop catches untyped JS callers.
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
		// Initialise empty so the first `extendColumnStore` call in
		// `_archGetOrCreateFromMask` has a base to extend. An empty store is
		// 32 bytes, the header alone. The constructor's
		// `archGetOrCreateFromMask(new BitSet())` below plants the empty
		// archetype. The allocator is always an in-place grower (asserted
		// above), so pre-reserve descriptor-region headroom. A later
		// `extendColumnStore` call then appends a new archetype descriptor
		// without shifting any existing column byte_offs. This is the
		// engine-side wiring for the in-place growable-SAB fast path. 64 KiB
		// holds enough descriptors for runtime archetype discovery, and it
		// leaves an empty store small.
		this._entityLimit = opts.entityIndexCapacity ?? ENTITY_INDEX_DEFAULT_CAPACITY;
		this._storeBase = opts.storeBase ?? 0;
		this._regions = opts.regions;
		this._bindingsRegionBytes = opts.bindingsRegionBytes ?? 0;
		this._deterministic = opts.deterministic ?? false;
		// Deferred-command queue + drain policy. Closure host (the
		// `RelationServiceHost` style): appliers and observer gates re-read
		// live Store state per flush call, never per entity.
		this._deferred = new DeferredCommandBuffer(
			{
				settleOrder: () => this._settleCommandOrder(),
				applyAdds: () => {
					try {
						this._flushAdds();
					} finally {
						this._settleFlushDirty();
					}
				},
				applyRemoves: () => {
					try {
						this._flushRemoves();
					} finally {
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
		// Assigned here, not at the declaration, and the order is load-bearing.
		// A class field with an initializer is defined at the top of the
		// constructor, which moved these three ahead of every field the engine
		// assigns and shifted the rest of the object's layout. That cost `spawn`
		// measurable time for no reason. Keep the assignment here.
		this._snapshots = null;
		this._relations = null;
		this._events = null;
		this.eventReaders = { systems: () => [], observers: () => [] };
		// Always-on event ring. 4 KiB + 16 B header per
		// Store is negligible and means any system that needs to emit
		// SAB-visible events finds `header.event_ring_off` non-zero
		// without per-test wiring. Symmetric with `entityIndex` being
		// always-on.
		// Always-on command ring. Same reasoning as the
		// always-on event ring: a consumer's WASM structural-change drain
		// needs it. Bare-SAB tests pay the negligible 4 KiB + 16 B cost.
		// Without it, the drain reports the ring absent and returns nothing.
		// Always-on action ring. Was an opt-in `actionRingCapacitySlots`
		// ECS option. Now an always-on engine region at the
		// default capacity (like the command and event rings), so the public surface
		// carries no ring-sizing knob. The TS→WASM action drain finds it present.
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
			throw this._explainRefusal(cause);
		}
		// Build the initial Int32Array views over the SAB entity-index
		// region. Mutated by every entity create, destroy and move. Refreshed
		// inside `_handleBufferResized` after an extend and a grow.
		const views = createEntityIndexViews(
			this._columnStore.buffer,
			this._storeBase + this._columnStore.header.entityIndexOff,
			this._entityLimit
		);
		this._entityArchetypes = views.archetypes;
		this._entityRows = views.rows;
		// boundary: TypedArray interop. The allocator owns the generations
		// view plus a single-slot view over the region's `length` field (the
		// pre-built-view optimization).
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
				onRetired: () => this._warnRetiredSlots()
			}
		);
		// Snapshot and resume orchestration. Closure host, accessors
		// re-read live fields per call, because restore replaces the column
		// store and the entity-index views. The allocator rides in whole and
		// carries its own snapshot seam. All cold-path.
		// The query registry reads the graph, and the graph fans a new
		// archetype into the registry, so one of the two has to resolve the
		// other late. The registry's closures do, which keeps the graph's
		// `fanIntoQueries` a direct call on the creation path.
		this._queries = new QueryRegistry({
			archetypes: () => this._archGraph.ordered,
			componentIndex: () => this._archGraph.componentIndex,
			archetypeAt: (id) => this._archGraph.get(id)
		});
		// Archetype topology. Creation-path-only closures, an
		// edge-cache hit never calls the host.
		this._archGraph = new ArchetypeGraph({
			componentMetas: () => this._componentMetas,
			initialCapacity: () => this._initialCapacity,
			extendStore: (specs, room, slots) => this._extendStore(specs, room, slots),
			materialize: (id, ownedMask, layouts) => this._materializeArchetype(id, ownedMask, layouts),
			fanIntoQueries: (archetype) => this._queries.fanIn(archetype)
		});
		this._emptyArchetypeId = this._archGetOrCreateFromMask(new BitSet());
		this.frameClock = { nextTick: 0, accumulator: 0 };
	}

	/** The most live entities, and the first capacity of the entity index. */
	private readonly _entityLimit: number;
	private get _entityIndexCapacity(): number {
		return this._entityAllocator.generations.length;
	}
	/** Byte offset of the store header inside the backing. Fixed at
	 * construction, and every offset in the bytes is relative to it. */
	private readonly _storeBase: number;
	/** Consumer-declared SAB regions, captured so the realloc path
	 * re-lays them out. `undefined` when no consumer regions were declared.
	 * The region contents survive a grow via the self-describing region table
	 * (`extend.ts` snapshot and restore), so this is only the layout recipe. */
	private readonly _regions: readonly StoreRegionSpec[] | undefined;
	/** Byte size of the opt-in sim-bindings region. 0 ⇒ no region (the
	 * pure-TS default). Captured so the initial `createColumnStore` reserves it.
	 * Across a realloc the size is re-derived from the old header by
	 * `optionsFromOld`, so it is not threaded through the grow and extend path. */
	private readonly _bindingsRegionBytes: number;
	/** Determinism opt-in. When `false` (the default), the canonical-ordering
	 * determinism surface throws `DETERMINISM_DISABLED` rather than run its
	 * sort. That surface is `stateHash`, `snapshotSparse` and `restoreSparse`.
	 * The memory-safety invariant of the in-place allocator and the
	 * `enabled_count` partition hold regardless. */
	private readonly _deterministic: boolean;

	/** Whether the determinism surface is enabled. `false` ⇒ `stateHash`,
	 * `snapshotSparse` and `restoreSparse` throw `DETERMINISM_DISABLED`. */
	public get deterministic(): boolean {
		return this._deterministic;
	}

	/** Guard the canonical-ordering determinism surface. Throws
	 * `DETERMINISM_DISABLED` when determinism wasn't opted into, naming the
	 * method so the caller knows to pass `{ deterministic: true }`. Always on
	 * (not `DEV`-gated): the surface is cold (never per-tick) so one boolean
	 * check is free, and a silent non-canonical digest is the failure mode we're
	 * preventing. */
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

	/** Rebuild the Int32Array views over the SAB entity-index region
	 * after a host-side SAB realloc (extend and grow). Called from
	 * `_handleBufferResized`, before the user-supplied `onBufferReplaced`
	 * callback fires, so any downstream reader sees coherent views. */
	private _refreshEntityIndexViews(): void {
		const off = this._columnStore.view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
		// boundary: TypedArray interop. The new region's bytes were either
		// preserved (slow path via snapshot and restore in extend and grow) or
		// untouched (in-place fast path). Re-derive the views from the new SAB.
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

	/** Centralised "SAB was only reallocated" handler. Refreshes the
	 * Int32Array views first (so user callbacks observe valid views),
	 * then mirrors `entityHighWater` into the region's length header,
	 * then fires the user-supplied callback. */
	private _handleBufferResized(): void {
		this._refreshEntityIndexViews();
		this._entityAllocator.publishLength();
		this._onBufferResized?.();
	}

	/** SAB backing every archetype's column views. Read-only handle. The
	 * live mutation happens through `_archGetOrCreateFromMask`.
	 * Exposed for tests, snapshot and restore, and `columnStoreStateHash`.
	 * Production reads of column data should
	 * still go through `Archetype.getColumnRead` (which sources from this
	 * SAB under the hood). */
	public get columnStore(): ColumnStore {
		return this._columnStore;
	}

	/** Resolve a consumer-declared SAB region's byte offset by `region_id`, or
	 * 0 when the region is absent (no region was declared with that id). The
	 * generic replacement for the removed game-named accessors, such as
	 * `terrain_view` and `spatial_grid_view`. A consumer pairs this with its own
	 * region module to materialise a typed view. It is the TS twin of the
	 * `abi.find_region` a WASM backend calls. */
	public regionOffset(regionId: number): number {
		const rel = findRegionOffset(this._columnStore.view, regionId);
		// The bytes carry a store-relative offset. A JS caller pairs the result
		// with `columnStore.buffer`, so add the base back. 0 stays the "absent"
		// answer at any base.
		return rel === 0 ? 0 : this._columnStore.storeBase + rel;
	}

	/** A handle to a consumer-declared SAB region resolved by `region_id`, or
	 * `null` when absent. Carries the live `buffer` and `view` plus the region's byte
	 * `offset` and `bytes`, so a consumer's region module can build a TypedArray
	 * view over exactly the region's span without re-reading the directory.
	 * Re-fetch after a SAB grow (the offset and view may have moved). */
	public regionHandle(regionId: number): ColumnStoreRegionHandle | null {
		const entry = findRegionEntry(this._columnStore.view, regionId);
		if (entry === null) return null;
		return {
			buffer: this._columnStore.buffer,
			view: this._columnStore.view,
			// Buffer-absolute, so `new Uint8Array(handle.buffer, handle.offset,
			// handle.bytes)` reads the region. `view` starts at the store base,
			// so a read through it uses `offset - view.byteOffset`.
			offset: this._columnStore.storeBase + entry.byteOffset,
			bytes: entry.byteLength
		};
	}

	/**
	 * Stamp every SAB-backed archetype's live `length` into its descriptor's
	 * `row_count` field. `extendColumnStore` and
	 * `growColumnStore` are the only other writers of `row_count`, and they
	 * record the count at the moment of the resize, `Archetype.addEntity`
	 * does not update it, so any insertion after the most recent resize
	 * leaves the descriptor stale. A compute backend that drives its per-row
	 * loop off the descriptor's `row_count` reads those stale bytes and
	 * silently skips the newly spawned rows.
	 *
	 * Lockstep walk: SAB descriptors are written by `extendColumnStore` in
	 * the order non-SAB archetypes are promoted, which is the same id-order
	 * those archetypes occupy in `this._archGraph.archetypes`. Iterating that array
	 * once, skipping non-SAB entries, and advancing an `archAddr` cursor
	 * by the descriptor's `column_count` lets us write `row_count` without
	 * the throwaway `Map<archId, length>` the previous version allocated
	 * on every call. Cheap: descriptor-region seeks only, no column
	 * I/O.
	 *
	 * Gated by `_rowCountsDirty`, mutation paths
	 * (`flushStructural`, `flushDestroys`, immediate `destroyEntity`,
	 * `addComponent(s)`, `removeComponent(s)`) set the flag. This method
	 * clears it. Read-only phases that flush only to drain empty buffers
	 * pay nothing. */
	public publishRowCounts(): void {
		if (!this._rowCountsDirty) return;
		const view = this._columnStore.view;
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
				a.hasColumns ? a.length : 0,
				true
			);
			// Publish the enabled-row count too so a compute backend's
			// per-row scan loops skip disabled rows. Mirrors row_count: 0 for a
			// column-less archetype (no SAB rows to scan).
			view.setUint32(
				archAddr + ARCHETYPE_DESCRIPTOR_OFFSETS.enabled_count,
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

	/** FNV-1a-style 32-bit digest over (archetype_id, live_row_count, live
	 * column bytes) for each archetype in id order, followed by the sparse
	 * stores (out-of-identity components) in registration order.
	 * This is the canonical "live ECS state digest" for cross-replay
	 * determinism. It replaces the earlier per-networked-component fold.
	 *
	 * **Sparse coverage.** Sparse data lives outside the archetype
	 * graph, so it is folded separately after the archetype loop, per store:
	 * the sparse-component id, the member count, then each member's source
	 * entity index + f64 field words, walked in canonical ascending-index order
	 * (`SparseComponentStore.canonicalIndices`). Canonical order is what makes
	 * the digest insertion-order-independent: two worlds with identical sparse
	 * contents built by different add and remove sequences agree. Keyed by entity
	 * index, and destruction purges the slot, so a recycled index never carries
	 * a stale occupant's data into the hash.
	 *
	 * It is strictly broader than the prior per-networked-component fold
	 * (covers every column, not only a hand-picked subset of networked
	 * components), and strictly tighter than `columnStoreStateHash(...)`
	 * which scans the full SAB including trailing unused capacity.
	 *
	 * **Per-word fold.** The inner column loop folds one 32-bit
	 * word at a time using FNV-1a's `xor + imul(PRIME)` step. This is not
	 * byte-for-byte FNV-1a-32 of the column bytes. It's a deterministic
	 * digest with the same equality semantics, and much quicker than the
	 * per-byte loop it replaces. Trailing 0 to 3 tail bytes (only possible for
	 * u8 or u16 columns at odd row counts) are folded together as a single
	 * little-endian word so the algorithm stays branch-free in the inner
	 * loop. The 4-byte mask and `len` headers are folded as words for the
	 * same reason. Byte order is little-endian to match the platform's
	 * native TypedArray layout. The digest is opaque (no consumer compares
	 * against a literal value), so endianness is an implementation detail
	 * rather than wire contract.
	 *
	 * Determinism: same store ⇒ same digest within a process, and across
	 * processes on the same architecture, which is all a lockstep replay
	 * needs, because both replays run the same algorithm on the same words.
	 *
	 * **Opt-in.** Throws `DETERMINISM_DISABLED` unless the
	 * Store was constructed with `{ deterministic: true }`. The canonical
	 * ordering this fold relies on (sparse `canonicalIndices`, sorted relation
	 * target sets) is the determinism tax the flag gates. */
	public stateHash(): number {
		this._assertDeterministic("stateHash()");
		let h = FNV1A_OFFSET_BASIS;
		const archs = this._archGraph.ordered;
		for (let i = 0; i < archs.length; i++) {
			const arch = archs[i];
			const len = arch.length;
			// An archetype outlives its last entity, a failed transact and a
			// restore, so an empty one is history and not state.
			if (len === 0) continue;
			h = fnv1aStepWord(h, arch.mask.hash());
			// Fold live row count as one word, so removed rows show up even
			// when their bytes happen to remain in trailing slots.
			h = fnv1aStepWord(h, len);
			// Fold the enabled and disabled partition boundary: the disabled set
			// is real game state, so two worlds with identical row bytes but a
			// different `enabled_count` must diverge. The disabled rows' bytes are
			// still folded below, because they sit within `[0, len)`. This word
			// pins which of those rows are inert. Determinism holds under lockstep, same op
			// sequence ⇒ same row order ⇒ same boundary (same basis as swap-remove).
			h = fnv1aStepWord(h, arch.enabledCount);
			const cols = arch.flatColumns;
			for (let j = 0; j < cols.length; j++) {
				const buf = cols[j].buf;
				const lenBytes = len * buf.BYTES_PER_ELEMENT;
				if (LITTLE_ENDIAN && (buf.byteOffset & 3) === 0 && (lenBytes & 3) === 0) {
					h = foldWords(h, new Uint32Array(buf.buffer, buf.byteOffset, lenBytes >>> 2));
					continue;
				}
				const view = new Uint8Array(buf.buffer, buf.byteOffset, lenBytes);
				const wordCount = lenBytes >>> 2;
				let k = 0;
				// Hot inner loop: the per-word FNV step is deliberately inlined here
				// rather than calling `fnv1aStepWord` (the shared definition the
				// cold folds below use). Inlining the column fold is a
				// deliberate perf decision. It is much quicker than the per-byte loop
				// it replaced, and this
				// scan dominates `stateHash`, run per tick over every live column.
				// The step is identical to `fnv1aStepWord`. Keep them in sync.
				for (let w = 0; w < wordCount; w++) {
					// Assemble little-endian u32 from four byte loads. Works at
					// any byteOffset alignment (u8 or u16 SAB columns may sit at
					// 1- or 2-byte boundaries. A Uint32Array view would throw).
					const word =
						(view[k] | (view[k + 1] << 8) | (view[k + 2] << 16) | (view[k + 3] << 24)) >>> 0;
					h = (h ^ word) >>> 0;
					h = Math.imul(h, FNV1A_PRIME);
					k += 4;
				}
				const tail = lenBytes & 3;
				if (tail !== 0) {
					// Zero-pad tail bytes into one little-endian word so the
					// inner loop stays branchless. Three byte loads max.
					let tailWord = view[k];
					if (tail > 1) tailWord |= view[k + 1] << 8;
					if (tail > 2) tailWord |= view[k + 2] << 16;
					h = (h ^ (tailWord >>> 0)) >>> 0;
					h = Math.imul(h, FNV1A_PRIME);
				}
			}
		}

		h = this._foldUnplacedDisabled(h);

		// Fold the sparse stores (out-of-identity components) so the
		// per-tick digest covers their membership + data too. Sparse data lives
		// outside the archetype graph, so the loop above misses it entirely.
		// Each store is walked in canonical entity-index order: SparseMap's
		// native iteration is insertion and swap order, so two worlds with identical
		// sparse contents reached by different add and remove histories would
		// otherwise diverge. Stores are folded in registration order,
		// their `SparseComponentID` is their index here, stable across a run.
		const sparse = this._sparseStores;
		for (let s = 0; s < sparse.length; s++) {
			const store = sparse[s];
			// Fold the sparse-component id + member count, mirroring the
			// archetype header: a store that exists on one side but is empty on
			// the other still perturbs the digest. Cold path (scales with sparse
			// members, not capacity), folds via the shared `fnv1aStepWord`.
			h = fnv1aStepWord(h, s);
			h = fnv1aStepWord(h, store.size);
			const idxs = store.canonicalIndices();
			const fieldCount = store.fieldNames.length;
			for (let i = 0; i < idxs.length; i++) {
				const index = idxs[i];
				// Fold the source entity index so identical rows on different
				// entities don't collide, and so the membership set is part of
				// the digest (the destroy and purge path drops stale indices, so a
				// recycled slot can't smuggle a previous occupant's data in).
				h = fnv1aStepWord(h, index);
				for (let f = 0; f < fieldCount; f++) {
					// f64 field → two little-endian u32 words, matching the dense
					// column path's explicit LE byte order (architecture-stable).
					F64_HASH_SCRATCH.setFloat64(0, store.memberField(index, f), true);
					h = fnv1aStepWord(h, F64_HASH_SCRATCH.getUint32(0, true));
					h = fnv1aStepWord(h, F64_HASH_SCRATCH.getUint32(4, true));
				}
			}
		}

		if (this._relations !== null) h = this._foldRelations(h, this._relations.stores);

		// A world with no provider keeps the digest it had before this seam.
		if (this._storages.length > 0) h = this._foldStorages(h);
		return h >>> 0;
	}

	/** The disabled entities with no component are in no archetype row. */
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
			h = fnv1aStepWord(h, i);
		}
		if (!found) empty.holdsUnplacedDisabled = false;
		return h;
	}

	private _emptyArchetype(): Archetype {
		return this._archGet(this._emptyArchetypeId);
	}

	// The closure captures `h`. An int32 there is a small integer, and a uint32 would be boxed.
	private _foldRelations(digest: number, rels: readonly RelationStoreView[]): number {
		// Fold multi-relation forward target sets. Their *values* live in the
		// relation store's side map, not the sparse store (which carries only
		// multi membership as a tag), so the sparse loop above misses them.
		// Exclusive relations need nothing here, their target is a sparse field,
		// already folded above. Walked in canonical order (sources ascending by
		// index, targets ascending by id) so add and remove history doesn't perturb
		// the digest. The relation id is folded as a header, mirroring the
		// sparse-store and archetype headers.
		let h = digest | 0;
		for (let r = 0; r < rels.length; r++) {
			const rs = rels[r];
			if (rs.exclusive) continue; // exclusive targets already folded via their sparse field
			// Fold the relation id header even for an empty multi relation (mirrors
			// the sparse-store and archetype headers): a relation present on one
			// side but empty on the other still perturbs the digest.
			h = fnv1aStepWord(h, r) | 0;
			// Canonical source and target ordering and the empty-set skip live solely in
			// `forEachCanonicalTargetSet`, shared with
			// `snapshotRelations` and `pairsOf`, so the three can't disagree. Fold
			// the source index + target count, then each target id (full EntityID,
			// generation included, matching the exclusive sparse-field path).
			rs.forEachCanonicalTargetSet((idx, targets, count) => {
				h = fnv1aStepWord(h, idx) | 0;
				h = fnv1aStepWord(h, count) | 0;
				for (let t = 0; t < count; t++) h = fnv1aStepWord(h, targets[t]) | 0;
			});
		}
		return h >>> 0;
	}

	/** The position folds first, so a store that folds no word still moves
	 * the digest.
	 *
	 * Keep this out of `stateHash`. A `fold` closure there captures its `h`,
	 * and V8 then moves `h` to a heap context for the whole column loop. */
	private _foldStorages(digest: number): number {
		let h = digest;
		const fold = (word: number): void => {
			h = fnv1aStepWord(h, word >>> 0);
		};
		const storages = this._storages;
		for (let s = 0; s < storages.length; s++) {
			const provider = storages[s];
			if (provider.hash === undefined) continue;
			h = fnv1aStepWord(h, s);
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

	/** Look up the `EntityID` at `row` in archetype `archetype_id`. A compute
	 * backend resolves an `EntityID` from an event-ring payload through it. The
	 * backend writes `(archId, row, …)` to the event ring, and TS bridges it
	 * back through `ctx.emit(...)` via this method.
	 *
	 * Throws `ECSError` if `archetype_id` is out of range or `row` is
	 * past the archetype's live row count. Either one means a corrupt
	 * ring payload or a stale row index (an extend or a grow happened
	 * mid-tick), and both are defects. */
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

	/** Find or create an archetype for the given component mask, see
	 * `ArchetypeGraph.getOrCreateFromMask`. */
	private _archGetOrCreateFromMask(mask: BitSet): ArchetypeID {
		return this._archGraph.getOrCreateFromMask(mask);
	}

	/** Bulk variant of `_archGetOrCreateFromMask`, one `extendColumnStore`
	 * call for the whole batch (the prewarm pass). See
	 * `ArchetypeGraph.getOrCreateFromMasks`. */
	public archCreateManyFromMasks(masks: readonly BitSet[]): ArchetypeID[] {
		if (DEV) assertNoValueRead("startup");
		return this._archGraph.getOrCreateFromMasks(masks);
	}

	/** Call `extendColumnStore` once with `newSpecs`, then refresh every
	 * pre-existing SAB-backed Archetype's TypedArray views when the extend had
	 * to realloc. The `existing` row counts are built only when that realloc
	 * path runs: the in-place path moves no rows and reads no list, and to walk
	 * every archetype on every extend made the cost of the N-th archetype grow
	 * with N. The bulk variant makes one extend for many archetypes, so the
	 * list is built at most one time for them all. */
	private _extendStore(newSpecs: ArchetypeSpec[], room: readonly RowRoom[] = [], slots = 0): void {
		if (room.length > 0 || slots > 0) {
			this._resize(newSpecs, room, slots);
			return;
		}
		// Like the grow path: a cap hit here stays fatal, it's only
		// re-thrown with the declared sizing intent attached.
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
		// In-place fast path, generalised to the wasm allocator. When
		// extendColumnStore took the in-place branch (isInPlace allocator plus
		// descriptor headroom), every existing archetype's TypedArray column
		// view is still valid. `isInPlace` guarantees that a view built before
		// the allocator call still operates on the same memory after, even if
		// the SAB ref itself changed. wasmMemoryAllocator's post-grow ref points
		// at the same underlying linear memory. `viewsPreserved` is the explicit
		// signal. Relying on `buffer` instance equality misses the wasm-memory
		// fast path.
		if (!extendResult.viewsPreserved) {
			const archs = this._archGraph.archetypes;
			for (let i = 0; i < archs.length; i++) {
				if (archs[i].isBufferBacked) archs[i].refreshViews(this._columnStore);
			}
		}
		this._handleBufferResized();
	}

	/** Every archetype with its live rows, for a step that moves the whole store. */
	private _liveRows(): ArchetypeGrowSpec[] {
		const list: ArchetypeGrowSpec[] = [];
		const archs = this._archGraph.archetypes;
		for (let i = 0; i < archs.length; i++) {
			const a = archs[i];
			const storeArch = this._columnStore.archetypes.get(a.id as number);
			if (storeArch === undefined) continue;
			list.push({
				archetypeId: a.id as number,
				// `newRowCapacity` is required by the shared `ArchetypeGrowSpec`
				// shape but is ignored by `extendColumnStore` (extend never resizes
				// existing rows. That's `growColumnStore`'s job). Carry the
				// current capacity for clarity.
				newRowCapacity: storeArch.rowCapacity,
				// Tag-only archetypes' `length` lives on the heap-backed
				// `_entityIds` and is allowed to exceed the SAB descriptor's
				// `row_capacity` (which is meaningless when there are no
				// columns). Report row_count=0 for them so extendColumnStore
				// doesn't reject the spec on a vacuous bound check.
				rowCount: a.hasColumns ? a.length : 0
			});
		}
		return list;
	}

	/** Make archetypes, rows and entity slots in one step. A refusal changes nothing. */
	private _resize(newSpecs: ArchetypeSpec[], room: readonly RowRoom[], slots: number): void {
		const grown: ArchetypeGrowSpec[] = [];
		for (const { arch, rows } of room) {
			const { rowCapacity } = this._columnStore.archetypes.get(arch.id as number)!;
			if (!arch.hasColumns || arch.length + rows <= rowCapacity) continue;
			grown.push({
				archetypeId: arch.id as number,
				newRowCapacity: this._grownCapacity(rowCapacity, arch.length + rows, grown),
				rowCount: arch.length
			});
		}
		const indexCapacity = this._indexCapacityFor(slots);
		if (newSpecs.length === 0 && grown.length === 0 && indexCapacity === 0) return;
		let resized;
		try {
			resized = resizeColumnStore(
				this._columnStore,
				{ newArchetypes: newSpecs, grown, indexCapacity, existing: () => this._liveRows() },
				this._bufferAllocator
			);
		} catch (cause) {
			throw indexCapacity > 0
				? this._explainSlots(cause, indexCapacity)
				: this._explainRefusal(cause);
		}
		this._columnStore = resized.store;
		const moved = resized.viewsPreserved
			? grown.map((spec) => this._archGet(spec.archetypeId as ArchetypeID))
			: this._archGraph.archetypes;
		for (const arch of moved) if (arch.isBufferBacked) arch.refreshViews(this._columnStore);
		this._handleBufferResized();
	}

	/** Materialise the `Archetype` object for a freshly-minted graph node,
	 * binds the graph's topology to this store's column backing and grow
	 * handler (`ArchetypeGraphHost.materialize`). Store-owned so the graph
	 * never touches `_columnStore`. */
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
		// A tracked component's row tick column, for the archetypes born after
		// the observer registered. `installTicks` skips the components it lacks.
		if (this.anyDirtyTracked) {
			const cids = this._dirtyTrackedCids;
			for (let i = 0; i < cids.length; i++) archetype.installTicks(cids[i]);
		}
		return archetype;
	}

	/** Resolve "add component_id to archetype_id" → target ArchetypeID (edge-cached). */
	private _archResolveAdd(archetypeId: ArchetypeID, componentId: ComponentID): ArchetypeID {
		return this._archGraph.resolveAdd(archetypeId, componentId);
	}

	/** Resolve "remove component_id from archetype_id" → target ArchetypeID (edge-cached). */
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

		// New entities start in the empty archetype with no row assignment
		this._entityArchetypes[index] = this._emptyArchetypeId;
		this._entityRows[index] = UNASSIGNED;

		return id;
	}

	// =======================================================
	// Template and direct spawn
	// =======================================================
	//
	// A template resolves a component set + default field values to a target
	// archetype once, at registration. `spawn` and `spawnMany` then bump-allocate
	// the entity straight into that archetype, no empty-archetype detour, no
	// `moveEntityFrom` column copy. The default values are pre-flattened into
	// one array in `_flatColumns` order so the append writes them in a single
	// pass (`addEntityWithBits`), skipping the zero-fill-then-overwrite of
	// the `addComponent` path.

	/** Allocate an entity slot without placing it in the empty archetype, for
	 * the template spawn paths. Returns the packed `EntityID`. The slot index
	 * is left in `_entityAllocator.lastIndex`. Skips the empty-archetype
	 * membership write `createEntity` performs (the caller installs the real
	 * archetype + row). This *commits* the slot (bumps counts, stamps the
	 * generation so `isAlive` is already true), so the caller must have
	 * reserved the column capacity for the row first
	 * (`Archetype.reserveRows`), otherwise a cap throw from the
	 * subsequent append leaves the slot phantom-alive. */
	private _allocEntity(): EntityID {
		return this._entityAllocator.alloc();
	}

	/** Pre-check that `count` fresh entity slots can be allocated without
	 * exhausting the entity-index space, so `spawnMany` commits all-or-nothing.
	 * `_allocEntity`'s own per-call high-water guard would otherwise
	 * throw `EID_MAX_INDEX_OVERFLOW` partway through the alloc loop, leaving the
	 * slots it already committed phantom-alive. Free-list reuse covers the first
	 * `entityFreeIndices.length` slots. Only the remainder draws down the
	 * high-water headroom. */
	private _assertEntityIndexCapacity(count: number): void {
		this._entityAllocator.assertCapacity(count);
	}

	/** Build a template: compute the target archetype (creating it if absent,
	 * fits the prewarm model), pre-flatten default field values into
	 * `_flatColumns` order, and build the override index (field name → flat
	 * column index. `TEMPLATE_OVERRIDE_AMBIGUOUS` for a name shared by more than
	 * one component, which a flat override cannot target). */
	public createTemplate(items: readonly TemplateEntryData[]): Template {
		if (DEV) assertNoValueRead("template");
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
					overrideIndex.set(
						names[j],
						overrideIndex.has(names[j]) ? TEMPLATE_OVERRIDE_AMBIGUOUS : sparseBase + j
					);
				sparse.push({ store, base: sparseBase, row: names.map((name) => given[name] ?? 0) });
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
				flatValues[base + j] = vals[name] ?? 0;
				// A field name owned by >1 component is ambiguous for a flat
				// override, mark it so an override on it throws (dev) instead of
				// silently writing the wrong column.
				overrideIndex.set(name, overrideIndex.has(name) ? TEMPLATE_OVERRIDE_AMBIGUOUS : base + j);
			}
		}

		return {
			archetypeId,
			flatValues,
			flatBits: arch.widthBits(flatValues),
			overrideIndex,
			defs,
			sparse: sparse.length > 0 ? sparse : null
		};
	}

	/** Resolve an override key to its flat column index, with the DEV guards
	 * for unknown and ambiguous field names. `-1` means skip (the production
	 * fallback where DEV would have thrown). */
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

	/** Write per-instance overrides into the staged rows `[start, start + count)`.
	 * Each key is a field name resolved through the template's override index. */
	private _applyOverrides(
		arch: Archetype,
		start: number,
		count: number,
		p: Template,
		overrides: Record<string, number | undefined>
	): void {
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
			// A ref or a cursor lists its own state first, and then every field name there is.
			if (key === "__cols") {
				this._writeOverrides(arch, start, count, p, plainValues(overrides));
				return;
			}
			// An explicitly-undefined optional override means "keep the template
			// default", skip it rather than writing NaN into the column.
			const v = overrides[key];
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
				if (key === "__cols") {
					this._readSparseRows(p, plainValues(overrides));
					return;
				}
				const v = overrides[key];
				if (v === undefined) continue;
				const f = this._resolveOverrideColumn(p, key) - base;
				if (f >= 0 && f < row.length) store.stageField(f, v);
			}
		}
	}

	public spawnSparse(p: Template, overrides?: Record<string, number | undefined>): EntityID {
		if (DEV) assertNoValueRead("spawn");
		const sparse = p.sparse!;
		this._stageSparseRows(p, overrides);
		const id = this.spawn(p, overrides);
		const index = getEntityIndex(id);
		for (let s = 0; s < sparse.length; s++) sparse[s].store.commitStaged(index);
		return id;
	}

	/** Spawn one entity directly into the template's archetype (zero archetype
	 * transitions). Writes the template defaults in a single append pass, then
	 * applies any per-instance overrides. */
	public spawn(p: Template, overrides?: Record<string, number | undefined>): EntityID {
		if (DEV) assertNoValueRead("spawn");
		const arch = this._archGraph.archetypes[p.archetypeId as number];
		if (overrides !== undefined && arch.materializesRows)
			return this._spawnWith(p, arch, overrides);
		// Fail-closed: reserve the target's column capacity for the new row
		// before committing the entity slot. A SAB-cap grow throws here, while the
		// world is still untouched, so there is no phantom-alive slot left behind
		// (slot committed, but `_entityArchetypes` and `_entityRows` never written, and
		// `entityCount` over-counted). Mirrors the `addComponent` path, which
		// grows before the row write. No-op for the empty or tag archetype.
		if (arch.materializesRows && arch.isFull) this._reserveNew(arch, 1);
		const id = this._allocEntity();
		const idx = this._entityAllocator.lastIndex;
		// Empty template (no components): the spawned entity is component-less, so
		// it stays unplaced (row `UNASSIGNED`) in the rowless empty archetype, the
		// same canonical form as `createEntity`. No fields ⇒ no overrides apply.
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

	/** Rows and entity slots for `count` new entities of `arch`, in one step. */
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
		if (arch.isFull || this._entityAllocator.isSpent) this._reserveNew(arch, 1);
		const staged = arch.stageBits(p.flatBits);
		this._applyOverrides(arch, staged, 1, p, overrides);
		const id = this._allocEntity();
		this._placeStaged(arch, staged, id, this._entityAllocator.lastIndex, false);
		return id;
	}

	/** Give a staged row to an entity that has no row. */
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

	// `ECS.spawnBundle` drives the methods below from its own loop. V8 allocates
	// the array of a rest parameter as soon as a call takes it.

	/** The archetype of `from` plus `def`, or `null` when no add has made it yet. */
	public nextArchetype(from: Archetype | null, def: ComponentDef): Archetype | null {
		const arch = from ?? this._emptyArchetype();
		if (isSparseDef(def) || arch.hasComponent(def.id)) return arch;
		const next = arch.getEdge(def.id)?.add ?? null;
		return next === null ? null : this._archGet(next);
	}

	/** Make every archetype that `nextArchetype` walks for `items`, with room for the entity. */
	public plantBundle(items: readonly BundleOrDef[]): void {
		let id = this._emptyArchetypeId;
		const defs = items.map((item) => bundleDef(item));
		const masks = this._masksOnTheWay(this._archGet(id), defs);
		const last = masks.length - 1;
		const slots = this._entityAllocator.slotsFor(1);
		this._archGraph.getOrCreateFromMasks(masks, (i) => (i === last ? 1 : 0), slots);
		for (let i = 0; i < items.length; i++) {
			const def = bundleDef(items[i]);
			if (!isSparseDef(def)) id = this._archResolveAdd(id, def.id);
		}
	}

	/** The mask after each dense component of `defs` that is new to `from`. */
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

	/** `entries` with plain copies of their values, for a path that makes an archetype. */
	private _readEntries(
		entries: readonly TemplateEntryData[]
	): { def: ComponentDef; values: Record<string, number> }[] {
		return entries.map(({ def, values }) => ({ def, values: this.readValues(def, values) }));
	}

	/** A plain copy of the fields of `def` in `values`. */
	public readValues(
		def: ComponentDef,
		values: Readonly<Record<string, number>> = EMPTY_VALUES
	): Record<string, number> {
		const names = this._fieldNamesOf(def);
		const copy: Record<string, number> = {};
		try {
			if (DEV) enterValues();
			for (let i = 0; i < names.length; i++) {
				const v = values[names[i]];
				if (v !== undefined) copy[names[i]] = v;
			}
			if (DEV) leaveValues();
		} catch (error) {
			if (DEV) leaveValues();
			return this.readValues(def, valuesAfterThrow(values, error));
		}
		return copy;
	}

	/** The fields of `def`, or none for a definition of another world. */
	private _fieldNamesOf(def: ComponentDef): readonly string[] {
		const holder = isSparseDef(def)
			? this._sparseStores[sparseIdOf(def)]
			: this._componentMetas[def.id as number];
		return holder === undefined ? NO_NAMES : holder.fieldNames;
	}

	/** Bulk-spawn `count` identical entities into the template's archetype. The
	 * field writes are O(columns), one `TypedArray.fill` per column via
	 * `stageValues`, not O(count×columns). Returns the new ids in
	 * spawn order. */
	public spawnMany(
		p: Template,
		count: number,
		overrides?: Record<string, number | undefined>
	): EntityID[] {
		if (DEV) assertNoValueRead("spawnMany");
		// Guard before `new Array(count)`: a negative count makes the allocation
		// throw `RangeError('Invalid array length')`, so the `count <= 0` guard was
		// dead for negatives.
		if (count <= 0) return [];
		const arch = this._archGraph.archetypes[p.archetypeId as number];
		// Fail-closed + atomic: reserve both the entity-index headroom and
		// the target's column capacity for all `count` rows before committing any
		// slot. Either pre-check throws with the world untouched (no partial
		// spawn), or neither the commit loop nor the append below can hit a cap,
		// so `spawnMany` is all-or-nothing, never a partial or phantom-alive batch.
		const placed = arch.materializesRows;
		if (placed) this._reserveNew(arch, count);
		else this._assertEntityIndexCapacity(count);
		const start = placed ? arch.stageValues(count, p.flatValues) : 0;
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
		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;
		// Empty template: all spawned entities are component-less and stay unplaced
		// in the rowless empty archetype (see `spawn`).
		if (!placed) {
			for (let i = 0; i < count; i++) {
				const eIdx = getEntityIndex(out[i]);
				entArch[eIdx] = p.archetypeId as number;
				entRow[eIdx] = UNASSIGNED;
			}
			return out;
		}
		// Common case, no disabled rows in the target: one bulk append, rows land
		// contiguously at [start, start+count). Rare case, the target already holds
		// disabled rows: commit one at a time so each enabled row is placed in front
		// of the disabled tail (`commitRow` → `_placeTail`).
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

	/** Immediately destroy an entity, removing it from its archetype.
	 *
	 * When no `delete` or `clear` relation links to the entity (the common
	 * case) this tears the one entity down and returns, no allocation.
	 * Otherwise a `delete`-target's sources are appended to a local
	 * work-list this method then drains in the same iterative pass:
	 * the `work.length` re-read drives chains and trees out without recursion, so
	 * depth is bounded by entity count, not tree depth. This mirrors the deferred
	 * `flushDestroys` buffer mechanism, both paths are iterative and reach the
	 * identical end state. The only difference is the shared `pendingDestroy`
	 * buffer there vs. a local work-list here. `isAlive` dedups a source reached
	 * twice (diamonds) and terminates cycles, exactly as the generation guard does
	 * in the deferred loop. */
	public destroyEntity(id: EntityID): void {
		if (DEV) assertNoValueRead("despawn");
		if (!this.isAlive(id)) {
			if (DEV) throw entityNotAliveError("destroyEntity", id);
			return;
		}

		// Nothing links to the entity → no cascade can form, so skip the
		// work-list allocation and tear the single entity down directly.
		if (this._relations === null || !this._relations.isTarget(id)) {
			this._destroyOne(id, null);
			return;
		}

		// `delete`-policy cascade: `_destroyOne` appends each dead
		// target's sources to `work`. The `work.length` re-read drains them in
		// this same loop. `isAlive` guards already-dead sources (a diamond or
		// cycle reaching the same entity twice), which terminates the walk.
		const work: EntityID[] = [id];
		for (let i = 0; i < work.length; i++) {
			const next = work[i];
			if (this.isAlive(next)) this._destroyOne(next, work);
		}
	}

	/** Tear a single entity out of its archetype, relation, and sparse stores,
	 * then recycle (or retire) its slot. Shared by both immediate-destroy entry
	 * points (the fast no-cascade path and the work-list driver in
	 * `destroyEntity`). When `cascade` is non-null, a `delete`-policy target's
	 * surviving sources are appended to it for the driver to drain.
	 * `null` skips that collection for callers that cannot cascade. The caller
	 * must have already confirmed `id` is alive. */
	private _destroyOne(id: EntityID, cascade: EntityID[] | null): void {
		const index = getEntityIndex(id);
		const row = this._entityRows[index];

		if (row >= 0) {
			const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
			// Partition-aware swap-remove: keeps the enabled prefix contiguous
			// and owns its own _entityRows updates for any relocated rows.
			arch.removeRow(row, this._entityRows);
			// Dirty bookkeeping: previously this path
			// only flagged row counts, leaving query caches stale if the entity
			// was the last in its archetype. Pure shrink, no enabled-crossing test.
			this._onArchShrink(arch);
		}

		this._entityArchetypes[index] = UNASSIGNED;
		this._entityRows[index] = UNASSIGNED;

		// Relations ride the sparse store. Purge the entity's source role first
		// (it reads the exclusive target field, which `_purgeSparse` clears).
		// Then apply each relation's target-role cleanup policy: `clear`
		// drops surviving sources' links in place. `delete` appends them to
		// `cascade` for the driver to destroy through this same path.
		const rel = this._relations;
		if (rel !== null && rel.count > 0) {
			rel.purgeSource(id);
			if (cascade !== null && rel.isTarget(id)) rel.cleanupTarget(id, cascade);
		}
		// Out-of-identity sparse data is keyed by entity index, so it's untouched
		// by the archetype swap-remove above, purge it explicitly so a recycled
		// slot can't inherit stale sparse components.
		if (this._sparseStores.length > 0) this._purgeSparse(index);
		// Before the release, so the id still names this entity.
		if (this._purgers.length > 0) this._purgeStorages(id);

		// Generation bump, `RETIRED_GENERATION` tombstone, free-list push,
		// see `EntityAllocator.release`.
		this._entityAllocator.release(index, getEntityGeneration(id));
	}

	/**
	 * Liveness check, **fail-closed** against a forged, retired or out-of-bounds
	 * handles. For a general-purpose engine that may receive a handle from
	 * serialization, ipc, or any untrusted caller, three malformed inputs must read
	 * dead rather than alias a slot:
	 *   - **Not a packed id**, a value outside the 31-bit space, a fraction or a
	 *     value of another type. Without this, the bit operations below silently
	 *     fold it onto a valid slot, and `undefined`, `null` and `NaN` onto slot 0.
	 *   - **Tombstone generation**, a handle carrying `RETIRED_GENERATION`, which
	 *     the allocator stamps into a retired slot and never issues to a live
	 *     entity, would otherwise match a retired slot's parked generation and read
	 *     alive (the ABA tombstone, previously documented as a known gap).
	 * Both guards are comparisons predicted not-taken on the live path, so a
	 * well-formed handle pays two branches and nothing else.
	 */
	public isAlive(id: StoredEntity): boolean {
		return this._liveIndex(id) >= 0;
	}

	/**
	 * Liveness and the packed index in one result: the entity index if `id` is
	 * live, else `-1`. Same three fail-closed guards as `isAlive` (documented
	 * above), and the sole implementation of them, `isAlive` is a comparison on
	 * top of this.
	 *
	 * Why it returns the index instead of a boolean: every by-id caller needs
	 * both answers, and the pair used to cost two derivations of the same index.
	 * `hasComponent` called `isAlive(id)`, which computed `getEntityIndex(id)`
	 * internally, and then computed `getEntityIndex(id)` again to reach
	 * `_entityArchetypes`. The generational check has already touched the index. A
	 * caller that is about to index a parallel array with it should be handed the
	 * one that was computed, not re-derive it. The generations read is inlined
	 * here for the same reason, rather than delegated to
	 * `_entityAllocator.isAliveIndex`, which stays as the index-domain entry point
	 * for callers that already hold an index.
	 *
	 * **This gives much less than it appears to give.** The estimate for this
	 * change was a large decrease. The measurement shows that `has` and `isAlive`
	 * are only a little faster. The decrease is real, but it is much smaller than
	 * the estimate. The work that we removed was truly not necessary. But V8
	 * already made both one-line functions inline, and it already removed most of
	 * the duplicated calculation. Therefore "the work is plainly not necessary" is
	 * not an argument about performance for a jit compiler. This note stops the
	 * next reader from making the same estimate again.
	 */
	private _liveIndex(id: StoredEntity): number {
		const raw = (id as number) | 0;
		if (raw !== id) return -1;
		const generation = raw >> INDEX_BITS;
		if (generation === RETIRED_GENERATION) return -1;
		const index = raw & INDEX_MASK;
		const alloc = this._entityAllocator;
		if (index >= alloc.highWater || alloc.generations[index] !== generation) return -1;
		return index;
	}

	public get entityCount(): number {
		return this._entityAllocator.aliveCount;
	}

	/** Rows left an archetype: the source of a transition, a destroy, a
	 * batch-source drain. Always marks SAB row counts dirty (the descriptor walk
	 * only needs "something moved"). It bumps the query-dirty epoch when no
	 * enabled row is left, because the archetype can then leave
	 * `Query._nonEmptyArchetypes`. An empty archetype has no enabled row, so the
	 * one test covers `includeDisabled` queries too. Mutations that move row
	 * counts within the same side (6→5) leave the non-empty set unchanged and
	 * skip the bump.
	 *
	 * Inlining-sensitive, keep the body tiny. Each immediate-mode `addComponent`
	 * or `removeComponent` calls it once or twice. The mutation hot path depends
	 * on the inline at every call site.
	 * An earlier change added an `if (_registeredQueries.length === 0) return;`
	 * gate to skip the bump for no-query workloads. The mutation churn loop got
	 * far slower, because the extra statement pushed the function past V8's
	 * per-call inlining budget. The gate is no longer in the code. Measure the
	 * mutation hot path before you merge a change here. Code review alone is
	 * not sufficient. */
	private _onArchShrink(arch: Archetype): void {
		this._rowCountsDirty = true;
		if (arch.enabledCount === 0) this.queryDirtyEpoch++;
	}

	/** An archetype **grew**, rows were appended (the target of a transition, a
	 * spawn, a batch-target fill). Like `_onArchShrink` it marks row counts
	 * dirty and bumps the query-dirty epoch on a `length` 0/non-zero crossing
	 * (`includeDisabled` membership), but it *also* bumps on an `enabledCount`
	 * 0→1 crossing. The non-empty filter is field-split: a default
	 * query keeps archetypes with `enabledCount > 0`. An enabled row appended to
	 * an archetype that is non-empty but all-disabled (`length > 0,
	 * enabledCount == 0`) crosses `enabledCount` 0→1 without touching `length`,
	 * so the `preLen` test alone (the earlier proxy, valid only while
	 * `enabledCount === length`) misses it and a cached default query keeps a stale
	 * `nonEmptyArchs` list. Only grows can do this, so only grow sites carry the test.
	 *
	 * **Precondition: ≥1 row was appended** (every caller adds at least one row),
	 * so `arch.length > 0` afterward, which is why the crossings simplify and the
	 * body stays inlinable (the inlining caveat on `_onArchShrink` applies
	 * here too). The general
	 * `(pre === 0) !== (post === 0)` boundary test collapses given the post side:
	 *   - `length`: post > 0 always ⇒ a crossing iff `preLen === 0`.
	 *   - `enabledCount`: non-decreasing on a grow ⇒ a 0-crossing iff it was 0
	 *     before and is non-zero now (`preEnabled === 0 && enabledCount !== 0`);
	 *     a disabled-row append leaves it 0 and correctly skips. The `enabledCount`
	 *     read is short-circuited away on the hot path (`preLen` or `preEnabled`
	 *     non-zero), so a no-disabled workload pays only two scalar compares. */
	private _onArchGrow(arch: Archetype, preLen: number, preEnabled: number): void {
		this._rowCountsDirty = true;
		if (preLen === 0 || (preEnabled === 0 && arch.enabledCount !== 0)) this.queryDirtyEpoch++;
	}

	/** Dirty bookkeeping for an enable and disable toggle. `length` is
	 * unchanged (no row added or removed) but `enabled_count` moved, so: republish
	 * row counts, because the descriptor's `enabled_count` changed and a compute
	 * backend and the snapshot must see the new partition. Bump the query epoch only when
	 * the *enabled* count crossed 0. That is the boundary at which an archetype
	 * enters and leaves a query's non-empty set, because `Query.nonEmptyArchs`
	 * filters on `entityCount`, which is now `enabled_count`. */
	private _onArchEnabledChange(arch: Archetype, preEnabled: number): void {
		this._rowCountsDirty = true;
		if ((preEnabled === 0) !== (arch.enabledCount === 0)) this.queryDirtyEpoch++;
	}

	// =======================================================
	// Entity enable and disable
	// =======================================================
	//
	// A disabled entity keeps its components, relations, sparse data, and stable
	// `EntityID`. It is only moved to the disabled tail of its archetype so the
	// default-iteration bound (`Archetype.entityCount` = `enabled_count`) skips
	// it. No archetype transition, no data loss. Host-side calls are immediate.
	// The system-side mirrors (`disableEntityDeferred`, `enableEntityDeferred`)
	// buffer instead, because the row swap would corrupt an in-flight `forEachArchetype`
	// over that archetype.

	/** Immediately disable an entity (idempotent). It works with no component
	 * too, and an added component then lands in a disabled row. */
	public disableEntity(id: EntityID): void {
		if (DEV) assertNoValueRead("disable");
		if (!this.isAlive(id)) {
			if (DEV) throw entityNotAliveError("disableEntity", id);
			return;
		}
		const index = getEntityIndex(id);
		const row = this._entityRows[index];
		if (row < 0) {
			this._entityRows[index] = UNPLACED_DISABLED;
			this._emptyArchetype().holdsUnplacedDisabled = true;
			return;
		}
		const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
		if (row >= arch.enabledCount) return; // already disabled
		const preEnabled = arch.enabledCount;
		arch.disableRow(row, this._entityRows);
		this._onArchEnabledChange(arch, preEnabled);
	}

	/** Immediately enable an entity (idempotent). */
	public enableEntity(id: EntityID): void {
		if (DEV) assertNoValueRead("enable");
		if (!this.isAlive(id)) {
			if (DEV) throw entityNotAliveError("enableEntity", id);
			return;
		}
		const index = getEntityIndex(id);
		const row = this._entityRows[index];
		if (row < 0) {
			if (row !== UNPLACED_DISABLED) return;
			this._entityRows[index] = UNASSIGNED;
			this._noteSparseEnabled(index);
			return;
		}
		const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
		if (row < arch.enabledCount) return; // already enabled
		const preEnabled = arch.enabledCount;
		arch.enableRow(row, this._entityRows);
		this._onArchEnabledChange(arch, preEnabled);
		// A reader skipped the row while it was disabled, so the enable is a change
		// of each component.
		const cids = arch.columnIds;
		for (let i = 0; i < cids.length; i++) {
			arch.changedTick[cids[i]] = this.changeTick;
			this._noteWrite(cids[i], arch, this._entityRows[index], id);
		}
		this._noteSparseEnabled(index);
	}

	/** Whether `id` is currently disabled. */
	public isDisabled(id: EntityID): boolean {
		if (!this.isAlive(id)) {
			if (DEV) throw entityNotAliveError("isDisabled", id);
			return false;
		}
		const index = getEntityIndex(id);
		const row = this._entityRows[index];
		if (row < 0) return row === UNPLACED_DISABLED;
		const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
		return row >= arch.enabledCount;
	}

	/** 0-crossing detection for the per-entity flush paths (`_flushAdds`,
	 * `_flushRemoves`) without per-entity Map traffic, the same cost the
	 * destroy drain also avoids. Each touched archetype is stamped with the
	 * current flush epoch (`Archetype._flushSeenEpoch`), its pre-length and
	 * pre-enabled-count recorded on first sight (`_flushPreLen` and
	 * `_flushPreEnabled`), and pushed onto this scratch list
	 * `_settleFlushDirty` walks the list once after the loop. The field
	 * accesses per entity replace a `Map.has` + `Map.set` hash probe pair. The
	 * epoch is bumped at settle so the next flush re-records. */
	private _flushEpoch = 0;
	private readonly _flushTouched: Archetype[] = [];

	/** Resolve dirty flags for a per-entity batch flush from the captured
	 * pre-counts. Marks row counts dirty if any archetype was touched. Bumps
	 * the query epoch once if any touched archetype crossed the 0 boundary on
	 * *either* `length` (includeDisabled membership) or `enabledCount`
	 * (default-query membership), the deferred analog of the immediate
	 * `_onArchShrink` two-field check. A single bump is sufficient
	 * (queries only need to know "something changed"). Clears the touched list
	 * and advances the flush epoch on exit. */
	private _settleFlushDirty(): void {
		const touched = this._flushTouched;
		if (touched.length === 0) return;
		this._rowCountsDirty = true;
		let crossed = false;
		for (let i = 0; i < touched.length; i++) {
			const arch = touched[i];
			if (
				(arch.flushPreLen === 0) !== (arch.length === 0) ||
				(arch.flushPreEnabled === 0) !== (arch.enabledCount === 0)
			)
				crossed = true;
		}
		if (crossed) this.queryDirtyEpoch++;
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

	/** Buffer an enable and disable toggle for the phase flush. The row swap a
	 * toggle performs would corrupt a `forEachArchetype` over that archetype if applied
	 * mid-system, so it is deferred like an add and a remove. */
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

	/** Drain buffered enable and disable toggles, applying each in operation order via
	 * the immediate path (which is idempotent and updates dirty flags). Called at
	 * the flush boundary after structural adds and removes settle, so a toggle sees the
	 * entity's final archetype placement for the tick.
	 *
	 * When an onDisable and onEnable observer is registered (`_toggleObserverCount >
	 * 0`) this also collects effective toggle events into `_obsEvents` for
	 * the dispatch hook, collapsed to one event per *net* transition across the
	 * drain (see `_toggleInitial`). The no-observer path is byte-for-byte the
	 * earlier drain. */
	private _flushToggles(): void {
		const ids = this._deferred.toggleIds;
		const dis = this._deferred.toggleDisable;
		const n = this._deferred.toggleLen;
		const collecting = this._toggleObserverCount > 0;

		if (!collecting) {
			for (let i = 0; i < n; i++) {
				const id = ids[i];
				// A stale (already destroyed or recycled) handle is skipped, same liveness
				// guard the other flush paths use.
				if (!this.isAlive(id)) continue;
				if (dis[i]) this.disableEntity(id);
				else this.enableEntity(id);
			}
			this._deferred.clearToggles();
			return;
		}

		// Observed path: snapshot each distinct entity's pre-drain disabled state,
		// apply every toggle in operation order (idempotent), then emit one event per
		// net transition. A toggle never adds, removes or destroys, so every snapshotted
		// entity is still alive at the diff (the guards are defensive).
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
			if (wasDisabled === nowDisabled) continue; // no net transition
			this._collectToggle(id, nowDisabled);
		}
		init.clear();
	}

	/** Fan one entity's net toggle transition out to an onDisable and onEnable event
	 * per carried component. Walks the entity's archetype mask through the
	 * matching pre-bound bit visitor. A component-less entity (no row) carries
	 * nothing and is skipped. */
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

	/** Flush all buffered entity destructions in batch.
	 *
	 * When onRemove observers are registered (`_structuralObserverCount > 0`),
	 * a destroy fires onRemove for every component the entity carried, a destroy
	 * *is* a remove of the whole mask, collected here and dispatched by the
	 * `flushStructural` fixed-point loop, the only caller in that mode (it drains
	 * `pendingDestroy` each round so the trailing `ctx.flush()` call is a no-op).
	 * Same commit-then-observe discipline as `_flushRemoves`: the entity is fully
	 * freed before the callback runs, so onRemove receives the (now dead) eid as
	 * the identity of what was destroyed, not a live handle to read. The
	 * no-observer path is byte-for-byte unchanged (`collecting` gate).
	 *
	 * Re-entrancy: while the observed fixed point owns the flush, the loop
	 * drains destroys itself via `_flushDestroys`, so a re-entrant
	 * `ctx.flush()` from a callback no-ops (the guard lives in
	 * `DeferredCommandBuffer.flushDestroys`), otherwise it would collect
	 * into the shared `_obsEvents` scratch mid-dispatch and corrupt it. */
	public flushDestroys(): void {
		this._deferred.flushDestroys();
	}

	private _flushDestroys(): void {
		const deferred = this._deferred;
		if (deferred.destroyLen === 0) return;
		const buf = deferred.destroyIds;

		// Hot loop, hoist fields to locals for faster access
		const alloc = this._entityAllocator;
		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;
		const entGens = alloc.generations;
		const archs = this._archGraph.archetypes;
		const hw = alloc.highWater;

		// 0-crossing detection without per-entity Map traffic. The
		// generic settle path (the `_flushEpoch` stamps + `_settleFlushDirty`)
		// captures each touched archetype's pre-length so it can compare
		// `(pre === 0) !== (cur === 0)` afterwards, one `Map.has` per entity,
		// which profiling showed was the dominant cost of this loop.
		//
		// Destruction only *removes* rows, so an archetype can only leave a
		// non-empty set, and only with no enabled row left right after a removal:
		// a local numeric compare, no pre-length capture and no touched-set
		// bookkeeping. See `_onArchShrink`.
		let removedRow = false;
		let crossed = false;

		// Out-of-identity sparse data is keyed by entity index, purge it per
		// destroyed entity so a recycled slot can't inherit stale sparse
		// components. Gated so the no-sparse-storage path is untouched.
		const hasSparse = this._sparseStores.length > 0;
		// Relations layer on the sparse store. Purge each destroyed entity's
		// source role *before* its sparse rows go (the exclusive purge reads the
		// target field). Gated so the no-relations path is untouched.
		const relations = this._relations;
		const hasRelations = relations !== null && relations.count > 0;
		// Target-role cleanup policies: `clear` drops surviving sources'
		// links in place. `delete` queues the sources again so this same
		// loop destroys them (the `destroyLen` re-read drives the cascade, chains
		// and trees fall out, the generation guard dedups and terminates cycles).
		// Gated so no-policy worlds skip the whole reverse-index walk.
		const hasTargetCleanup = hasRelations && relations!.hasTargetCleanup;
		const cascade: EntityID[] | null = hasTargetCleanup ? [] : null;
		// onRemove fan-out: collect an effective-remove event per observed
		// component on each dying entity. Gated so the no-observer path is
		// byte-for-byte unchanged. Dispatched by `flushStructural`.
		const collecting = this._structuralObserverCount > 0;
		// Hoisted, and the loop stays out of this body to keep its size.
		const hasPurgers = this._purgers.length > 0;

		for (let i = 0; i < deferred.destroyLen; i++) {
			const eid = buf[i];
			// Inline entity ID unpacking (avoids function call overhead in hot path)
			const idx = (eid as number) & INDEX_MASK;
			const gen = (eid as number) >> INDEX_BITS;
			// Skip if entity was already destroyed (stale generation)
			if (idx >= hw || entGens[idx] !== gen) continue;

			const row = entRow[idx];
			if (row >= 0) {
				const arch = archs[entArch[idx] as ArchetypeID];
				// Fan a destroy out to an onRemove per carried component.
				// Read the mask before the row goes. The event fires post-free.
				// A component-less entity (negative row) carries nothing, so
				// it is correctly skipped along with this whole block.
				if (collecting) {
					this._collectDestroyEid = eid as number;
					arch.mask.forEach(this._collectDestroyRemoveBit);
				}
				// Partition-aware swap-remove, owns its _entityRows updates and
				// handles tag-only archetypes via its hasColumns guard.
				arch.removeRow(row, entRow);
				removedRow = true;
				if (arch.enabledCount === 0) crossed = true;
			}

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
			// Generation bump, tombstone retire, free-list push,
			// the inline block this loop carried before the extraction lives in
			// `EntityAllocator.release` now (monomorphic call).
			alloc.release(idx, gen);
		}

		deferred.clearDestroys();
		// Settle dirty flags inline (mirrors `_settleFlushDirty`, but for the
		// remove-only case computed above without the pre-length Map).
		if (removedRow) {
			this._rowCountsDirty = true;
			if (crossed) this.queryDirtyEpoch++;
		}
	}

	/** Both destroy paths call this, only when a purger exists. */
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

	/** Queue an add for an entity that `spawnDeferred` makes later. */
	public queueSpawnAdd(def: ComponentDef, values: Readonly<Record<string, number>>): void {
		this._deferred.queueAdd(NO_ENTITY, def, this._fieldNamesOf(def), values);
	}

	/** The adds from here on go together: `dropAdds` takes them back if one throws. */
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

	/** `createEntity` for a system, with the adds queued since `openAdds`. The entity
	 * goes again if the frame throws before its components land. */
	public spawnDeferred(adds: number): EntityID {
		const id = this.createEntity();
		this._deferred.nameAdds(adds, id);
		this._deferred.queueSpawn(id);
		return id;
	}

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
		// A definition of another world has no store here.
		if (isSparseDef(def)) return this._sparseStoreOf(def)?.has(getEntityIndex(id)) === true;
		return this.hasComponent(id, def);
	}

	/** Open a frame. A throw before `abandonFrame` leaves nothing of it queued. */
	public beginFrame(): void {
		if (DEV) assertNoValueRead("update");
		this._deferred.begin();
	}

	public abandonFrame(): void {
		this._deferred.abandon();
		// A host write from here on is above the last run of each system.
		this.advanceChangeTick();
	}

	/** Phase-boundary structural flush. The drain policy, no-observer fast
	 * path, observed fixed point (adds and removes → destroys → toggles),
	 * convergence guard, re-entrancy, lives in `DeferredCommandBuffer`.
	 * The batch appliers it drives are the `_flush*` and
	 * `_flushDestroys` methods below. */
	public flushStructural(): void {
		if (DEV) assertNoValueRead("flush");
		this._deferred.flushStructural();
	}

	private _settleRemoved = new Uint8Array(0);
	private _settleSlots = new Int32Array(0);
	private _settleWins = new Int32Array(0);
	private _settleDrop = new Uint8Array(0);
	/** For the adds of the next `_flushAdds`, 2 marks one that makes a new component. */
	private _settledAdds: Uint8Array | null = null;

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
			// Open addressing. A slot holds the last add of its pair plus one, and the
			// verdict: -1 when the remove wins, or else 1 plus the adds before the last remove.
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
			// A dropped add leaves its verdict in the slot, so resolve every verdict before the compaction.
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
				// The first add after the last remove makes the component. A later one replaces it.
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
			// Twice the limit is the table of the largest queue that is kept.
			if (size > 2 * MAX_KEPT_ENTRIES) {
				this._settleSlots = new Int32Array(0);
				this._settleWins = new Int32Array(0);
			}
			if (addLen > MAX_KEPT_ENTRIES) this._settleDrop = new Uint8Array(0);
		}
		// No pair is in both queues now, so any add queued from here on is the later one.
		removeAt.fill(0, 0, this._deferred.removeLen);
	}

	/** Batch-apply all deferred component additions. */
	private _flushAdds(): void {
		const ids = this._deferred.addIds;
		const defs = this._deferred.addDefs;
		const valueAt = this._deferred.addValues;
		const vals = this._deferred.values;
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
		// Effective-event collection. `collecting` is a single hoisted
		// guard, false on the no-observer fast path, so the loop body is the
		// earlier flush plus one predicted-not-taken branch (measured free).
		const collecting = this._structuralObserverCount > 0;
		const ev = this._obsEvents;
		const settled = this._settledAdds;
		this._settledAdds = null;
		let reserved = 0;
		let nextId = ids[0];

		for (let i = 0; i < n; i++) {
			const eid = nextId;
			if (i + 1 < n) nextId = ids[i + 1];
			// Inline entity ID unpacking
			const idx = (eid as number) & INDEX_MASK;
			const gen = (eid as number) >> INDEX_BITS;
			if (idx >= hw || entGens[idx] !== gen) continue;

			if (nextId === eid && i >= reserved && i + 1 < n) {
				reserved = this._reserveAdds(i, archs[entArch[idx]]);
				// A new archetype can move the whole store.
				entArch = this._entityArchetypes;
				entRow = this._entityRows;
				entGens = this._entityAllocator.generations;
			}
			const def = defs[i];
			if (isSparseDef(def)) {
				const store = this._sparseStoreOf(def);
				if (settled === null || settled[i] !== 2) store.stampOverwrite(idx, tick);
				store.setRowFrom(idx, vals, valueAt[i]);
				continue;
			}
			const srcArchId = entArch[idx] as ArchetypeID;
			const compId = def.id;
			const src = archs[srcArchId];
			const meta = metas[compId as number];

			// Already has this component → overwrite field values in-place (no transition)
			if (src.mask.has(compId as number)) {
				if (meta.fieldNames.length > 0) {
					src.writeFieldsFrom(entRow[idx], compId, vals, valueAt[i], tick);
					if (settled === null || settled[i] !== 2) this._noteWrite(compId, src, entRow[idx], eid);
				}
				continue;
			}

			const srcRow = entRow[idx];
			let tgtId = src.getEdge(compId)?.add;
			if (tgtId == null) {
				tgtId = this._archResolveAdd(srcArchId, compId);
				// A new archetype can move the whole store.
				entArch = this._entityArchetypes;
				entRow = this._entityRows;
				entGens = this._entityAllocator.generations;
			}
			const tgt = archs[tgtId];
			const tagOnly = !tgt.hasColumns && !src.hasColumns;

			// Record pre-counts for the 0-crossing detector before
			// the move mutates either side. Both `length` and `enabledCount` are
			// snapshotted, an enabled append into an all-disabled archetype crosses
			// `enabledCount` 0→1 without touching `length`. Only first sight
			// per archetype counts, epoch-stamped on the archetype itself, not a
			// Map probe (see `_flushEpoch`).
			if (srcRow >= 0 && src.flushSeenEpoch !== epoch) {
				src.flushSeenEpoch = epoch;
				src.flushPreLen = src.length;
				src.flushPreEnabled = src.enabledCount;
				touched.push(src);
			}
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
				const disabled = srcRow === UNPLACED_DISABLED;
				dstRow = tagOnly
					? tgt.addEntityTag(eid, entRow, disabled)
					: tgt.addEntity(eid, entRow, disabled);
			}

			// Write the new component's field values
			if (meta.fieldNames.length > 0) {
				tgt.writeFieldsFrom(dstRow, compId, vals, valueAt[i], tick);
			}

			entArch[idx] = tgtId;
			entRow[idx] = dstRow;

			// Effective add committed, collect for onAdd dispatch (observers fire
			// only after the whole batch commits. See `flushStructural`).
			if (collecting && meta.obsAdd) {
				ev.addComp[ev.addLen] = compId as number;
				ev.addEid[ev.addLen] = eid as number;
				ev.addLen++;
			}
		}

		this._deferred.clearAdds();
		this._settleFlushDirty();
	}

	/** The queued adds of one entity that follow each other land together. So each archetype on
	 * their way from `src` gets its row before the first write. Returns where the adds end. */
	private _reserveAdds(from: number, src: Archetype): number {
		const { addIds, addDefs, addLen } = this._deferred;
		const archs = this._archGraph.archetypes;
		const eid = addIds[from];
		let at: Archetype | null = src;
		let end = from;
		for (; end < addLen && addIds[end] === eid; end++) {
			if (at === null) continue;
			const def = addDefs[end];
			const next: ArchetypeID | null | undefined = at.getEdge(def.id)?.add;
			if (next != null) at = archs[next].isFull ? null : archs[next];
			else if (!isSparseDef(def) && !at.mask.has(def.id as number)) at = null;
		}
		if (at === null) {
			const masks = this._masksOnTheWay(src, addDefs.slice(from, end));
			this._archGraph.getOrCreateFromMasks(masks, () => 1);
		}
		return end;
	}

	/** Batch-apply all deferred component removals. */
	private _flushRemoves(): void {
		const ids = this._deferred.removeIds;
		const defs = this._deferred.removeDefs;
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
			if (idx >= hw || entGens[idx] !== gen) continue;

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
				// A new archetype can move the whole store.
				entArch = this._entityArchetypes;
				entRow = this._entityRows;
				entGens = this._entityAllocator.generations;
			}
			const tgt = archs[tgtId];
			const srcRow = entRow[idx];
			const tagOnly = !tgt.hasColumns && !src.hasColumns;

			// Record pre-counts for 0-crossing detection, both
			// `length` and `enabledCount`, epoch-stamped, not a Map probe (see
			// `_flushEpoch`).
			if (src.flushSeenEpoch !== epoch) {
				src.flushSeenEpoch = epoch;
				src.flushPreLen = src.length;
				src.flushPreEnabled = src.enabledCount;
				touched.push(src);
			}
			if (tgt.flushSeenEpoch !== epoch) {
				tgt.flushSeenEpoch = epoch;
				tgt.flushPreLen = tgt.length;
				tgt.flushPreEnabled = tgt.enabledCount;
				touched.push(tgt);
			}

			if (tagOnly) {
				tgt.moveEntityFromTag(src, srcRow, eid, entRow);
			} else {
				this._keepRecord(compId, src, srcRow, eid, tgt);
				const edge = src.getEdge(compId)!;
				tgt.moveEntityFrom(src, srcRow, eid, edge.removeMap!, tick, entRow);
			}

			entArch[idx] = tgtId;
			entRow[idx] = _moveResult[0];

			// Effective remove committed, collect for onRemove dispatch. The
			// component is gone from the entity, but the eid is still live, so the
			// callback can read other components and the entity itself.
			if (collecting && metas[compId as number].obsRem) {
				ev.remComp[ev.remLen] = compId as number;
				ev.remEid[ev.remLen] = eid as number;
				ev.remLen++;
			}
		}

		this._deferred.clearRemoves();
		this._settleFlushDirty();
	}

	public get pendingStructuralCount(): number {
		return this._deferred.addRemoveCount;
	}

	// =======================================================
	// Component observers
	// =======================================================
	// The observer registry (the observers plugin, owned by ECS) drives ordering +
	// callback dispatch. The Store owns the hot-path flags, the effective-event
	// collection (in `_flushAdds` and `_flushRemoves`), the fixed-point loop
	// (`flushStructural`), and the per-row dirty list for per-entity onSet. All
	// of this is a scheduling artifact, never folded into `stateHash` or the
	// snapshot.

	/** Record what one consumer of the change feed asks the store to collect
	 * for `cid`, then apply the OR of every consumer's ask.
	 *
	 * `consumer` is the plugin name. The observer registry passes
	 * `"observers"`. One consumer dropping a flag never takes that flag away
	 * from another, which is why the merge sits in front of the transition
	 * logic. All-false is the same as absent. Cold path: a consumer calls this
	 * when it gains or loses an observer. */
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

	/** Set the per-component observation flags from the merged ask of every
	 * consumer for `cid`. Maintains `_structuralObserverCount` and
	 * `_toggleObserverCount` (the fast-path gates) and lazily allocates the
	 * dirty list when per-entity onSet tracking turns on. */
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
			// Move the baseline above every stamp the plane already holds. The
			// plane outlives an observer, and `trackRows` alone fills it, so a row
			// written before this observer existed carries a stamp above a stale
			// baseline. `noteSet` would then read that row as already listed and
			// push nothing, and the first write after registration would be lost.
			meta.drainTick = this.advanceChangeTick() - 1;
			meta.scanTick = 0;
		} else if (!trackDirty && meta.trackDirty) {
			meta.trackDirty = false;
			// Drop the pending records. The tick plane stays, and the baseline moves
			// above every stamp it holds, so none comes back on a re-enable.
			this._dirtyLists[cid]!.length = 0;
			meta.drainTick = this.changeTick;
			meta.scanTick = 0;
		}
	}

	/** Give `cid` a row tick plane: one change tick for each row of every
	 * archetype that holds it, stamped by every write path. The row grain of
	 * change detection. An entity-level onSet observer calls this. Idempotent,
	 * and never undone. Cold. */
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

	/** Record what one consumer of the change feed asks the store to collect
	 * for sparse component `sid`, then apply the OR of every consumer's ask.
	 * Same merge rule as the dense form. Cold path. */
	public configureSparseObservation(consumer: string, sid: number, hasSet: boolean): void {
		let bySid = this._sparseObservationFlags.get(consumer);
		if (bySid === undefined) {
			bySid = [];
			this._sparseObservationFlags.set(consumer, bySid);
		}
		bySid[sid] = hasSet;
		let set = false;
		for (const rec of this._sparseObservationFlags.values()) if (rec[sid] === true) set = true;
		this._applySparseObservation(sid, set);
	}

	/** Row ticks on for sparse component `sid`, or the pending records dropped
	 * when the last consumer of its change feed leaves. */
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
		// The baseline moves above every stamp of the plane, which outlives an
		// observer and which `trackRows` alone fills. See `_applyObservation`.
		st.drainTick = this.advanceChangeTick() - 1;
		if (hasSet) {
			st.trackTicks();
			if (this._sparseDrains[sid] === undefined) this._sparseDrains[sid] = [];
		} else {
			st.left.length = 0;
		}
	}

	/** Collect the members of sparse component `sid` recorded since the last
	 * drain, for the entity-level onSet dispatch. `run` is the change tick of
	 * the dispatch. A member is alive by construction, because a destroy purges
	 * it, and the walk skips a disabled one, which default queries hide. The
	 * component-level change tick gates the walk, so an idle component costs
	 * one compare. Member order, then the members that left and came back with a
	 * record from before. The result array is reused. */
	public drainSparseSet(sid: number, run: number): EntityID[] {
		const st = this._sparseStores[sid];
		const out = this._sparseDrains[sid]!;
		// One drain per run. A second consumer at the same run takes the array
		// the first one left, because a fresh walk would find the records gone.
		if (st.lastDrainRun === run) return out;
		st.lastDrainRun = run;
		out.length = 0;
		const since = st.drainTick;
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
			for (const eid of new Set(st.left)) {
				const index = (eid as number) & INDEX_MASK;
				if (this.reportsSparseSet(sid, eid) && t[index] <= since) out.push(eid);
			}
			st.left.length = 0;
		}
		return out;
	}

	/** Whether an onSet of sparse component `sid` still fires for `eid`: a
	 * callback of the same dispatch can change the world. */
	public reportsSparseSet(sid: number, eid: EntityID): boolean {
		const index = this._liveIndex(eid);
		return index >= 0 && this._sparseStores[sid].has(index) && !this.isDisabled(eid);
	}

	/** The dense form of `reportsSparseSet`. */
	public reportsSet(cid: number, eid: EntityID): boolean {
		const index = this._liveIndex(eid);
		if (index < 0) return false;
		const arch = this._archGraph.archetypes[this._entityArchetypes[index]];
		const row = this._entityRows[index];
		return row >= 0 && row < arch.enabledCount && arch.mask.has(cid);
	}

	/** The row tick of `entityId`'s sparse component, 0 for a non-member, for
	 * `ctx.sparseChanged`. Throws when the component keeps no row ticks. */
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
		return st.has(index) ? t[index] : 0;
	}

	/** The store a mutable sparse cursor stamps through on each `at()`
	 * (ref.ts `createSparseCursor`). */
	public sparseTickPlane(def: SparseComponentDef): SparseComponentStore {
		return this._sparseStoreOf(def);
	}

	/** `trackRows` by component id, for the observer registry, which holds
	 * the id alone. */
	private _trackRowsById(cid: number): void {
		const meta = this._componentMetas[cid];
		if (meta === undefined) {
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				`trackRows(): component ${cid} is not registered`
			);
		}
		if (meta.rowTicks) return;
		// A tag has no field, so no write can record one, and `installTicks`
		// gives it no column. Leaving the flag set would promise `noteSet` a
		// plane that no archetype holds, and the by-id write paths read that
		// plane with no test. The flag stays false, and every record path takes
		// its early return.
		if (meta.fieldNames.length === 0) return;
		meta.rowTicks = true;
		// Every archetype that holds the component gets a row tick column. A
		// later archetype gets one at birth (`_materializeArchetype`).
		const bucket = this._archGraph.componentIndex[cid];
		if (bucket !== undefined) {
			const archs = this._archGraph.archetypes;
			for (let b = 0; b < bucket.length; b++) archs[bucket[b] as number].installTicks(cid);
		}
		this._dirtyTrackedCids.push(cid);
		this.anyDirtyTracked = true;
	}

	/** The list length past which a frame switches to the scan. A list entry
	 * costs a push, three checks and a sort slot. A scan costs one compare per
	 * row of each stamped archetype, and those rows are at most the live
	 * entities, so a cap of a fraction of the live count keeps the list cost
	 * paid below the scan cost that replaces it, whatever the world's size. */
	private _listCap(): number {
		const cap = this._entityAllocator.aliveCount >>> 5;
		return cap < 64 ? 64 : cap;
	}

	/** Record a row for the entity-level onSet of `cid`, from a path that has
	 * resolved the archetype and the row (`setField`, `ref`, a cursor). Gated
	 * by the caller on `anyDirtyTracked`. Stamps the row tick, and pushes the
	 * entity onto the dirty list when the row's previous stamp lay at or below
	 * the last drain: the row is then new to the list. Hot path on the by-id
	 * writes of a tracked component: two loads, one compare, one store. */
	public noteSet(cid: number, arch: Archetype, row: number, eid: EntityID): void {
		const meta = this._componentMetas[cid];
		if (!meta.rowTicks) return;
		// ! safe: `rowTicks` is set only for a component with a field, and every
		// archetype that holds such a component has a plane, from `_trackRowsById`
		// or from its own birth. The caller resolved `arch` from an entity that
		// holds the component.
		const t = arch.rowTicks[cid]!;
		// The list entry, for an entity-level onSet, when the row is new to this
		// drain and the frame has not switched to the scan. The caller stamped the
		// archetype, so the scan covers this row once the frame switches.
		if (meta.trackDirty && t[row] <= meta.drainTick && meta.scanTick <= meta.drainTick) {
			const list = this._dirtyLists[cid]!;
			list.push(eid);
			if (list.length > meta.listCap) meta.scanTick = this.changeTick;
		}
		t[row] = this.changeTick;
	}

	/** `noteSet` with its gate, for a path that is not hot enough to test the
	 * gate itself. The caller stamps the archetype. */
	private _noteWrite(cid: number, arch: Archetype, row: number, eid: EntityID): void {
		if (this.anyDirtyTracked) this.noteSet(cid, arch, row, eid);
	}

	/** List the entity before a remove drops row `row` of `cid`. In a frame that
	 * scans, the tick of the row is the only record, and it goes with the row.
	 * `target` takes the row, and it can refuse it. */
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
		if (target.materializesRows) target.reserveRows(1);
		this._dirtyLists[cid]!.push(eid);
	}

	/** `_keepRecord` for every row of `arch`. */
	private _keepRecords(cid: number, arch: Archetype, target: Archetype): void {
		if (!this.anyDirtyTracked) return;
		const eids = arch.entityIds;
		for (let r = 0; r < arch.length; r++)
			this._keepRecord(cid, arch, r, eids[r] as EntityID, target);
	}

	/** Record that a body outside the engine may have written every row of each
	 * component of `writes`. */
	public notePass(writes: readonly ComponentDef[], tick: number): void {
		const archs = this._archGraph.archetypes;
		for (let w = 0; w < writes.length; w++) {
			const def = writes[w];
			if (isSparseDef(def)) {
				const store = this._sparseStoreOf(def);
				if (store.fieldNames.length > 0) store.stampMembers(tick);
				continue;
			}
			const cid = def.id as number;
			const bucket = this._archGraph.componentIndex[cid];
			if (bucket === undefined || this._componentMetas[cid].fieldNames.length === 0) continue;
			for (let b = 0; b < bucket.length; b++) {
				const arch = archs[bucket[b] as number];
				if (arch.length > 0) arch.stampRows(cid, tick, arch.length);
			}
			this.noteScan(cid);
		}
	}

	/** `noteSet` for a caller that holds the entity alone (`ctx.markChanged`).
	 * A dead entity, and one that does not hold the component, record nothing. */
	public noteSetEntity(def: ComponentHandle, eid: EntityID): void {
		if (DEV) assertEntityId("ctx.markChanged", eid);
		if (isSparseDef(def)) {
			const store = this._sparseStoreOf(def);
			const live = this._liveIndex(eid);
			if (live >= 0 && store.fieldNames.length > 0) store.stampMember(live, this.changeTick);
			return;
		}
		const cid = def.id as number;
		const meta = this._componentMetas[cid];
		if (meta === undefined || meta.fieldNames.length === 0 || !this.isAlive(eid)) return;
		const index = (eid as number) & INDEX_MASK;
		const arch = this._archGet(this._entityArchetypes[index] as ArchetypeID);
		if (!arch.mask.has(cid)) return;
		arch.changedTick[cid] = this.changeTick;
		this._noteWrite(cid, arch, this._entityRows[index], eid);
	}

	/** A chunk loop took the row tick column of `cid` (`cols.ticksMut`). Its
	 * stores make no list entry, so the next drain scans the plane. */
	public noteScan(cid: number): void {
		const meta = this._componentMetas[cid];
		if (meta.rowTicks) meta.scanTick = this.changeTick;
	}

	/** Collect the rows recorded for `cid` since the last drain, for the
	 * entity-level onSet dispatch. `run` is the change tick of the dispatch.
	 *
	 * Two sources. `scanned` comes from a walk of the tick plane of every
	 * archetype stamped since the last drain, taken only in a frame where a
	 * chunk loop took `cols.ticksMut(def)` or the list outgrew its cap. A row
	 * inside the enabled partition is alive, a member and enabled by
	 * construction, and the walk costs one compare per row of each stamped
	 * archetype. `listed` comes from the dirty list the by-id paths and a remove
	 * keep, minus the rows of the walk and the entities that died, lost the
	 * component or are disabled. The result object is reused. */
	public drainSet(cid: number, run: number): DrainResult {
		const meta = this._componentMetas[cid];
		const res = this._drainResults[cid]!;
		// One drain per run. A second consumer at the same run takes the result
		// the first one left, because a fresh walk would find the records gone.
		if (meta.lastDrainRun === run) return res;
		meta.lastDrainRun = run;
		res.scanned.length = 0;
		res.listed.length = 0;
		const since = meta.drainTick;
		// The drain closes its tick, so a later write stamps above it.
		meta.drainTick = this.advanceChangeTick() - 1;
		meta.listCap = this._listCap();
		const scan = meta.scanTick > since;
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
			if (scan) {
				// A row that came back after a remove has a tick of 0, so the walk
				// passed it by.
				const index = (eid as number) & INDEX_MASK;
				const arch = archs[entArch[index]];
				if (arch.changedTick[cid] > since && arch.rowTicks[cid]![entRow[index]] > since) continue;
			}
			res.listed.push(eid);
		}
		list.length = 0;
		return res;
	}

	/** Visit every non-empty archetype containing `cid` whose component-column
	 * changed after `baseline`, in canonical (component mask) order,
	 * the archetype-granular onSet detection point. Reuses the existing
	 * per-archetype change tick (free, no write-path cost). `baseline` is the
	 * change tick of the consumer's previous visit, so a stamp equal to it was
	 * made by that visit and is not reported again. */
	public forEachChangedArchetype(
		cid: number,
		baseline: number,
		cb: (arch: Archetype) => void
	): void {
		const bucket = this._archGraph.componentIndex[cid];
		if (bucket === undefined) return;
		// `bucket` is in canonical order by construction, see `ArchetypeGraph`.
		const archs = this._archGraph.archetypes;
		for (let i = 0; i < bucket.length; i++) {
			const arch = archs[bucket[i] as number];
			if (arch.length > 0 && arch.changedTick[cid] > baseline) cb(arch);
		}
	}

	/** Enabled live entities currently carrying `cid`, used by `yieldExisting` to
	 * replay onAdd on registration. Bounded by `enabled_count`: a disabled
	 * entity is excluded from default queries, so seeding it via onAdd would
	 * publish a row that an immediate onDisable should have removed. It is
	 * absent at seed (the "delete on disable" semantics). Unordered here, the
	 * registry radix-sorts. */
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

	/** `'Pos' (component 5)` when the component was registered with a debug
	 * name, else `component 5`, the label diagnostics interpolate. */
	public componentLabel(cid: number): string {
		if (cid >= SPARSE_ID_BASE) return this.sparseLabel(cid - SPARSE_ID_BASE);
		return componentMetaLabel(this._componentMetas, cid);
	}

	/** The field index assigned to `(def, fieldName)` at registration. A system
	 * that passes `(component_id, field_id)` pairs across the WASM FFI resolves
	 * them once, at setup. */
	public fieldIdOf(def: ComponentHandle, fieldName: string): number {
		return fieldIdOfMeta(this._componentMetas, def, fieldName);
	}

	// =======================================================
	// Sparse storage class (out-of-identity components)
	// =======================================================

	/** Register a sparse component or tag. Unlike `registerComponent`, this
	 * allocates ids past the mask width and never touches the archetype mask,
	 * so it does **not** count against `STORE_DESCRIPTOR_COMPONENT_LIMIT`. See
	 * `sparse_store.ts`. */
	public registerSparseComponent<S extends Record<string, TypedArrayTag>>(
		schema: S,
		name?: string
	): SparseComponentDef<S> {
		const fieldNames = Object.keys(schema);
		const fieldTypes: TypedArrayTag[] = new Array(fieldNames.length);
		for (let i = 0; i < fieldNames.length; i++) fieldTypes[i] = schema[fieldNames[i]];
		// Same float ban as dense registration, a sparse column feeds stateHash
		// too. Check before allocating the store id, no partial state.
		assertFieldNamesFree(fieldNames, "sparse component");
		assertDeterministicFieldTypes(this._deterministic, fieldNames, fieldTypes, "sparse component");
		return this._pushSparseStore<S>(fieldNames, fieldTypes, name);
	}

	/** Sparse sibling of `componentLabel`, sparse ids are a separate id space. */
	public sparseLabel(sid: number): string {
		const name = this._sparseNames[sid];
		return name !== undefined ? `'${name}' (sparse component ${sid})` : `sparse component ${sid}`;
	}

	/** Allocate the backing sparse store without the float guard, for
	 * engine-internal backings whose `f64` holds an exact integer rather than a
	 * user quantity: the exclusive-relation `{ target }` slot stores an `EntityID`
	 * (≤ 2^53, so f64 is bit-exact and cross-host identical, the ban targets float
	 * *arithmetic* rounding, which a target slot never undergoes). User schemas go
	 * through `registerSparseComponent`, which guards first. */
	private _pushSparseStore<S extends Record<string, TypedArrayTag> = Record<string, never>>(
		fieldNames: string[],
		fieldTypes: TypedArrayTag[],
		name?: string
	): SparseComponentDef<S> {
		const id = asComponentId(SPARSE_ID_BASE + this._sparseStores.length);
		this._sparseStores.push(new SparseComponentStore(fieldNames, fieldTypes));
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

	/** Add (or overwrite) a sparse component on an entity. No archetype
	 * transition, no row copy, the entity's `archetype_id` is unchanged. */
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
		if (held) store.stampOverwrite(entityIndex, this.changeTick);
	}

	/** Remove a sparse component from an entity. No-op if absent. */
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

	/** Total, like `hasComponent`, `false` for a dead entity, never a throw. */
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

	/** An enable is a change of each sparse value of the entity. */
	private _noteSparseEnabled(index: number): void {
		const stores = this._sparseStores;
		for (let i = 0; i < stores.length; i++) stores[i].stampOverwrite(index, this.changeTick);
	}

	/** Drop all sparse data for a destroyed entity index so a recycled slot
	 * can't inherit it. Gated by the caller on `_sparseStores.length > 0` to
	 * keep the destroy hot path free when sparse storage is unused. */
	private _purgeSparse(index: number): void {
		const stores = this._sparseStores;
		for (let i = 0; i < stores.length; i++) stores[i].remove(index);
	}

	/** A sparse component's field names in schema order, the cursor's reserved
	 * name check (ref.ts). */
	public sparseFieldNames(def: SparseComponentDef): readonly string[] {
		return this._sparseStoreOf(def).fieldNames;
	}

	/** A sparse component's accessor column array (ref.ts). Its identity is
	 * stable for the life of the store, so a cursor holds it from creation. */
	public sparseAccessorColumns(def: SparseComponentDef): AccessorColumns {
		return this._sparseStoreOf(def).accCols;
	}

	/**
	 * The DEV-only check a sparse cursor runs on every `at()` (ref.ts
	 * `createSparseCursor`): the access declaration (the same reason
	 * `cursorBinder` checks on `at()`), the liveness of the entity, and its
	 * membership. Production code never calls it, so a read of a non-member
	 * there gives whatever the column holds at that index, test with
	 * `hasComponent` first when the component can be absent. `getField` throws
	 * instead.
	 */
	public sparseCursorCheck(def: SparseComponentDef, write: boolean): SparseCursorCheck {
		const store = this._sparseStoreOf(def);
		const sid = sparseIdOf(def);
		return (entity) => {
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

	/** Serialize the sparse stores **and** relation side data to a self-contained
	 * byte buffer, the sparse half of a world snapshot (the dense half is the
	 * SAB snapshot). Two framed sections: the sparse stores
	 * (`snapshotSparseStores`, exclusive relation targets and multi membership
	 * ride here) followed
	 * by the relation side data (`snapshotRelations`, multi forward target
	 * sets, which live outside the sparse store). Both are written in canonical
	 * entity-index order, so two worlds with identical contents inserted in
	 * different orders snapshot byte-for-byte the same. The reverse index
	 * is derived and never serialized, `restoreSparse` rebuilds it. Pairs with
	 * `restoreSparse`.
	 *
	 * **Opt-in.** Throws `DETERMINISM_DISABLED` unless the
	 * Store was constructed with `{ deterministic: true }`, the canonical
	 * entity-index ordering is the determinism tax the flag gates. */
	public snapshotSparse(): Uint8Array {
		this._assertDeterministic("snapshot_sparse()");
		return this.snapshots.snapshotSparse();
	}

	/** Repopulate the sparse stores from `snapshotSparse` bytes, replacing all
	 * current sparse data (full-equality round-trip of membership + data), then
	 * rebuild every relation's derived side indices: multi forward sets from the
	 * relation section, and the reverse index for both cardinalities (exclusive
	 * from the newly restored sparse target field, multi from the rebuilt forward
	 * sets). The sparse components and relations must already be registered in
	 * the same order, restore carries data, not the registration (which is
	 * code). Throws `SparseRestoreError` if the snapshot's shape, field identity,
	 * entity-index bounds, or frame length don't validate.
	 *
	 * **Opt-in.** Throws `DETERMINISM_DISABLED` unless the
	 * Store was constructed with `{ deterministic: true }`. Paired with
	 * `snapshotSparse`, which produces the canonical bytes restore consumes. */
	public restoreSparse(bytes: Uint8Array): void {
		if (DEV) assertNoValueRead("restoreSparse");
		this._assertDeterministic("restore_sparse()");
		this.snapshots.restoreSparse(bytes);
		this._stampSparseRestored(this.advanceChangeTick());
		this.advanceChangeTick();
	}

	private _stampSparseRestored(tick: number): void {
		const stores = this._sparseStores;
		for (let i = 0; i < stores.length; i++) stores[i].stampRestored(tick);
	}

	// =======================================================
	// World snapshot and resume, mount onto a live world
	// =======================================================

	/**
	 * Capture the full live world to one self-contained byte buffer that
	 * `restore` can mount back onto a live, ticking world ("rewind a running
	 * world and keep ticking"). Three sections, which the snapshots plugin
	 * frames: the dense SAB
	 * column bytes (`columnStoreBytesView`), the sparse + relation bytes
	 * (`snapshotSparse`), and the host-side bookkeeping the SAB omits, the world
	 * tick, the entity recycle free-list (in live order, no byte source, and its
	 * order is load-bearing for byte-identical resume), the alive count, and each
	 * archetype's `length` and `enabledCount`.
	 *
	 * **Opt-in.** Throws `DETERMINISM_DISABLED` unless constructed with
	 * `{ deterministic: true }`, the sparse section rides the canonical-ordering
	 * surface and byte-identical resume is a determinism property. Pairs with
	 * `restore`.
	 *
	 * Scope. It captures no resource, because resume requires resource-free
	 * per-tick state. It captures the waiting events and how far each reader is,
	 * and `stateHash` leaves both out. It captures no change-detection baseline,
	 * so a `changed()` query starts fresh. Take the snapshot at a tick boundary,
	 * between two `update()` calls. */
	public snapshot(): Uint8Array {
		this._assertDeterministic("snapshot()");
		const pending = this._deferred.pendingCount;
		if (pending > 0) {
			throw new ECSError(
				ECS_ERROR.SNAPSHOT_PENDING_COMMANDS,
				`capture: ${pending} commands are pending, and a snapshot does not hold them. Call ecs.flush() first`
			);
		}
		return this.snapshots.snapshot();
	}

	/**
	 * Mount a `snapshot()` buffer onto this live world and leave it ready to keep
	 * ticking. Fails closed on a malformed frame or a registration mismatch
	 * before any live state is touched (the archetype and component graph is rebuilt
	 * from code, not the snapshot, same contract as `restoreSparse`). On
	 * success the world's dense + sparse state, entity allocator, and tick are
	 * exactly the captured world's.
	 *
	 * Requires a world that registered the same components, in the same order,
	 * with the same entity-index capacity. The archetypes of the two worlds may
	 * differ. **Opt-in:** throws `DETERMINISM_DISABLED`
	 * unless `{ deterministic: true }`. See `snapshot()` for the v1 scope. */
	public restore(bytes: Uint8Array): void {
		if (DEV) assertNoValueRead("restore");
		this._assertDeterministic("restore()");
		this.snapshots.restore(bytes);
		this._deferred.clear();
		// Every loaded value is a change to a `changed()` query. The drain marks
		// take the same tick, so no onSet observer reports a write from before.
		const tick = this.advanceChangeTick();
		for (const arch of this._archGraph.archetypes) arch.stampRestored(tick);
		this._stampSparseRestored(tick);
		for (const cid of this._dirtyTrackedCids) {
			this._componentMetas[cid].drainTick = tick;
			this._componentMetas[cid].scanTick = 0;
			const list = this._dirtyLists[cid];
			if (list !== undefined) list.length = 0;
		}
		this.advanceChangeTick();
		for (const hook of this._restoreHooks.slice()) hook();
	}

	private _saveScheduling(): () => void {
		const queues = this._deferred.save();
		const records = this._dirtyTrackedCids.map((cid) => {
			const { drainTick, listCap, scanTick, lastDrainRun } = this._componentMetas[cid];
			const marks = { drainTick, listCap, scanTick, lastDrainRun };
			return { cid, marks, list: this._dirtyLists[cid]?.slice() };
		});
		return () => {
			queues();
			for (const { cid, marks, list } of records) {
				Object.assign(this._componentMetas[cid], marks);
				const live = this._dirtyLists[cid];
				if (live === undefined) continue;
				live.length = 0;
				if (list !== undefined) for (const id of list) live.push(id);
			}
			// The saved stamps stay below the change tick, so it never goes back.
			this.advanceChangeTick();
		};
	}

	// =======================================================
	// Relations, (relation, target) pairs on the sparse store
	// =======================================================
	// Registry, traversal, and hierarchy ordering live in the relation service
	// (the relations plugin), semantics and rationale are documented there.
	// These delegations keep the Store surface stable for ecs.ts and the query
	// internals.

	/** Every component of a live entity, without the ones that back a relation. */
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

	/** Second query-match path: iterate entities matching a
	 * dense mask **and** sparse-membership terms, invoking `cb` per entity.
	 * Yields `EntityID`s, not archetype spans, sparse members are scattered
	 * across archetypes, so there is no SoA column to hand back. Driven by the
	 * cheapest candidate set:
	 *
	 *  - **sparse require present** → walk the *smallest* required store's
	 *    `indices` (an upper bound on the result), filtering each by the other
	 *    required stores, the excluded stores, and the dense mask resolved from
	 *    the entity's own archetype. Independent of archetype count.
	 *  - **sparse exclude only** → walk `denseArchetypes` (already dense-mask-
	 *    matched and non-empty by the caller), skipping rows in any excluded
	 *    store.
	 *  - **neither** → walk `denseArchetypes`' entity ids (dense-only fallback).
	 *
	 * Only reached via `Query.forEachEntity`. Dense `forEachArchetype` never consults
	 * the sparse stores, so dense-only queries are unaffected. */
	public forEachSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (entityId: EntityID) => void
	): void {
		// Unpacked once per call into the locals the driver below reads, which is
		// what the old positional parameters already were. The loops keep reading
		// locals, never a property off `terms`.
		const { sparseIncludes, sparseExcludes, includesDisabled } = filter.terms;
		const stores = this._sparseStores;
		if (DEV) {
			for (let i = 0; i < sparseIncludes.length; i++) {
				if (stores[sparseIncludes[i] as number] === undefined)
					throw new ECSError(
						ECS_ERROR.COMPONENT_NOT_REGISTERED,
						`sparse component ${sparseIncludes[i]} is not registered`
					);
			}
			for (let i = 0; i < sparseExcludes.length; i++) {
				if (stores[sparseExcludes[i] as number] === undefined)
					throw new ECSError(
						ECS_ERROR.COMPONENT_NOT_REGISTERED,
						`sparse component ${sparseExcludes[i]} is not registered`
					);
			}
		}

		// Fast path: one or two sparse requires, no sparse exclude. The term-list
		// loops below cost more than their tests. Driver and order are the same.
		const nIncludes = sparseIncludes.length;
		if (nIncludes > 0 && nIncludes <= 2 && sparseExcludes.length === 0) {
			let driver = stores[sparseIncludes[0] as number];
			let other: SparseComponentStore | null = null;
			if (sparseIncludes.length === 2) {
				other = stores[sparseIncludes[1] as number];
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
			// Drive from the smallest required store, its membership is an
			// upper bound on the match, so the scan is sized to the rarest term.
			let driver = stores[sparseIncludes[0] as number];
			for (let i = 1; i < sparseIncludes.length; i++) {
				const s = stores[sparseIncludes[i] as number];
				if (s.size < driver.size) driver = s;
			}
			const archetypes = this._archGraph.archetypes;
			// The slot tables are read from the fields each time: `cb` can spawn, and a
			// spawn can move the entity index.
			// A live walk over the driver's member list: `size` and `indexAt` read
			// the list as it is now, so a remove during the walk (a swap-remove)
			// and an add (an append) are seen, as a walk over a shrinking array
			// saw them. The docs ask callers to buffer such edits regardless.
			// The dense verdict depends on the archetype alone, and the members of
			// one archetype sit together in the sparse list more often than not, so
			// a memo of the last archetype and its verdict removes the mask walk for
			// each entity. A memo of one entry: an archetype id is a small integer,
			// and `UNASSIGNED` is negative, so `-2` is a value no archetype has.
			let memoArch = -2;
			let memoOk = false;
			let memoEnabled = 0;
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
				const archId = this._entityArchetypes[idx];
				if (archId === UNASSIGNED) continue;
				if (archId !== memoArch) {
					const arch = archetypes[archId];
					memoArch = archId;
					memoOk = filter.admits(arch);
					memoEnabled = arch.enabledCount;
				}
				if (!memoOk) continue;
				// Skip disabled entities by default: a disabled entity's sparse
				// data is still present (disable doesn't touch sparse stores), so this
				// membership-driven path would otherwise yield it. The enabled count is read
				// with the memo: a callback that disables an entity of the same
				// archetype during the walk edits the partition under it, which the
				// docs already ask callers not to do.
				if (!includesDisabled) {
					const row = this._entityRows[idx];
					if (row >= memoEnabled || row === UNPLACED_DISABLED) continue;
				}
				cb(((this._entityAllocator.generations[idx] << INDEX_BITS) | idx) as EntityID);
			}
			return;
		}

		// No sparse require: `denseArchetypes` already encodes the dense mask
		// match, so only walk its entity ids (which carry their own generation),
		// optionally dropping rows present in an excluded store.
		const hasExcl = sparseExcludes.length > 0;
		for (let a = 0; a < denseArchetypes.length; a++) {
			const arch = denseArchetypes[a];
			const eids = arch.entityIds;
			// The default is the enabled prefix only. `includeDisabled` gives all rows.
			// Read the partition fields directly (not the flag-dependent
			// `entityCount` getter, `forEachEntity` doesn't set that flag).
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

	/** The fast path of `forEachSparseMatch`. `other` is the second required
	 * store, or `null`. The checks are those of the general loop. */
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
		let memoEnabled = 0;
		for (let i = 0; i < driver.size; i++) {
			const idx = driver.indexAt(i);
			if (other !== null && !other.has(idx)) continue;
			const archId = this._entityArchetypes[idx];
			if (archId === UNASSIGNED) continue;
			if (archId !== memoArch) {
				const arch = archetypes[archId];
				memoArch = archId;
				memoOk = filter.admits(arch);
				memoEnabled = arch.enabledCount;
			}
			if (!memoOk) continue;
			if (!includesDisabled) {
				const row = this._entityRows[idx];
				if (row >= memoEnabled || row === UNPLACED_DISABLED) continue;
			}
			cb(((this._entityAllocator.generations[idx] << INDEX_BITS) | idx) as EntityID);
		}
	}

	/** The id buffers of `forEachSparseIds`, one for each nesting depth. A
	 * nested walk must not refill the buffer its caller still reads. */
	private readonly _batchBufs: Uint32Array[] = [];
	private _batchDepth = 0;
	/** The second result of `_fillSparseRun`. */
	private _runNext = 0;

	/** `forEachSparseMatch` in runs. The same entities in the same order, given
	 * to `cb` as a buffer of ids and a count. One call for each run, not for
	 * each entity. A call for each entity through a shared site does not inline.
	 *
	 * A run is a copy. An entity that `cb` removes still shows in the rest of
	 * its run. A dense-only query with no sparse exclude gives each
	 * archetype's own id column, with no copy. */
	public forEachSparseIds(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void {
		const { sparseIncludes, sparseExcludes, includesDisabled } = filter.terms;
		const stores = this._sparseStores;
		if (DEV) {
			for (let i = 0; i < sparseIncludes.length; i++) {
				if (stores[sparseIncludes[i] as number] === undefined)
					throw new ECSError(
						ECS_ERROR.COMPONENT_NOT_REGISTERED,
						`sparse component ${sparseIncludes[i]} is not registered`
					);
			}
			for (let i = 0; i < sparseExcludes.length; i++) {
				if (stores[sparseExcludes[i] as number] === undefined)
					throw new ECSError(
						ECS_ERROR.COMPONENT_NOT_REGISTERED,
						`sparse component ${sparseExcludes[i]} is not registered`
					);
			}
		}

		if (sparseIncludes.length === 0 && sparseExcludes.length === 0) {
			for (let a = 0; a < denseArchetypes.length; a++) {
				const arch = denseArchetypes[a];
				const n = includesDisabled ? arch.totalCount : arch.enabledCount;
				if (n > 0) cb(arch.entityIds, n);
			}
			return;
		}

		const depth = this._batchDepth;
		let buf = this._batchBufs[depth];
		if (buf === undefined) {
			buf = new Uint32Array(SPARSE_BATCH);
			this._batchBufs[depth] = buf;
		}
		this._batchDepth = depth + 1;
		try {
			if (sparseIncludes.length > 0) {
				// The driver rule of `forEachSparseMatch`: the first smallest store.
				let d = 0;
				for (let i = 1; i < sparseIncludes.length; i++) {
					if (stores[sparseIncludes[i] as number].size < stores[sparseIncludes[d] as number].size)
						d = i;
				}
				const driver = stores[sparseIncludes[d] as number];
				const pair = sparseIncludes.length <= 2 && sparseExcludes.length === 0;
				const other =
					pair && sparseIncludes.length === 2 ? stores[sparseIncludes[1 - d] as number] : null;
				this._fillSparseBatch(
					driver,
					other,
					pair ? null : filter.terms,
					filter,
					includesDisabled,
					buf,
					cb
				);
			} else {
				this._fillExcludeBatch(sparseExcludes, denseArchetypes, includesDisabled, buf, cb);
			}
		} finally {
			this._batchDepth = depth;
		}
	}

	/** The require path of `forEachSparseIds`. `other` is the second require
	 * of a pair. `rest` is set for the other shapes, and the slow term check
	 * then runs for each entity. */
	private _fillSparseBatch(
		driver: SparseComponentStore,
		other: SparseComponentStore | null,
		rest: QueryTerms | null,
		filter: ArchetypeFilter,
		includesDisabled: boolean,
		buf: Uint32Array,
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void {
		let i = 0;
		for (;;) {
			const m = this._fillSparseRun(driver, other, rest, filter, includesDisabled, buf, i);
			i = this._runNext;
			if (m === 0) return;
			cb(unsafeCast<ReadonlyEntityIDArray>(buf), m);
		}
	}

	/** Fill `buf` from member position `start`. Gives the count, and puts the
	 * next position in `_runNext`. The loop makes no call, so V8 keeps the
	 * store fields in registers. */
	private _fillSparseRun(
		driver: SparseComponentStore,
		other: SparseComponentStore | null,
		rest: QueryTerms | null,
		filter: ArchetypeFilter,
		includesDisabled: boolean,
		buf: Uint32Array,
		start: number
	): number {
		const gens = this._entityAllocator.generations;
		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;
		const archetypes = this._archGraph.archetypes;
		const cap = buf.length;
		const n = driver.size;
		const members = driver.members;
		const otherPos = other !== null ? other.positions : null;
		let m = 0;
		let memoArch = -2;
		let memoOk = false;
		let memoEnabled = 0;
		let memoPartial = false;
		let i = start;
		for (; i < n && m < cap; i++) {
			const idx = members[i];
			// An index past the capacity reads `undefined`, and the compare is false.
			if (otherPos !== null && !(otherPos[idx] >= 0)) continue;
			if (rest !== null && !this._sparseTermsHold(rest, driver, idx)) continue;
			const archId = entArch[idx];
			if (archId === UNASSIGNED) continue;
			if (archId !== memoArch) {
				const arch = archetypes[archId];
				memoArch = archId;
				memoOk = filter.admits(arch);
				memoEnabled = arch.enabledCount;
				memoPartial = !includesDisabled && memoEnabled < arch.totalCount;
				if (!includesDisabled && arch.holdsUnplacedDisabled) memoPartial = true;
			}
			if (!memoOk) continue;
			if (memoPartial) {
				const row = entRow[idx];
				if (row >= memoEnabled || row === UNPLACED_DISABLED) continue;
			}
			buf[m++] = (gens[idx] << INDEX_BITS) | idx;
		}
		this._runNext = i;
		return m;
	}

	/** Every sparse term but the driver holds for `idx`. */
	private _sparseTermsHold(terms: QueryTerms, driver: SparseComponentStore, idx: number): boolean {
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

	/** The sparse-exclude-only path of `forEachSparseIds`. */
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

	/** Fourth query-match path: the matched set in hierarchy depth order
	 * (parents before children), see `forEachHierarchyMatch` on the relation service. */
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

	/** Third query-match path: the `(*, T)` wildcard, every source pointing at
	 * one target. `Query.forEachRelatedTo` is the seam the user reaches. */
	public forEachTargetMatch(
		target: EntityID,
		filter: ArchetypeFilter,
		cb: (entityId: EntityID) => void
	): void {
		this.requireRelations("query.forEachRelatedTo").forEachTargetMatch(target, filter, cb);
	}

	/** The sparse membership store a relation rides, which is how a query turns
	 * a `(R, *)` term into a sparse term. `api` names the query verb the user
	 * called, because `andRelation` and `notRelation` both land here. */
	public relationBackingSparseId(def: RelationDef, api: string): SparseComponentID {
		return this.requireRelations(api).relationBackingSparseId(def);
	}

	// =======================================================
	// Immediate component operations (for setup and spawning)
	// =======================================================

	// Scratch BitSet for the `addComponents` and `removeComponents` target-mask
	// computation. The earlier `currentArch.mask.copy()` allocated a fresh
	// BitSet and a `_words.slice()` for each call, so every spawn that
	// introduces a new bit paid that cost. The scratch is safe because the only
	// caller that holds the mask long-term is `ArchetypeGraph.install`, which
	// clones before it stores into the archetype map. `_archGetOrCreateFromMask`
	// clones when it hands off to that `install`. Neither `addComponents` nor
	// `removeComponents` recurses, and their callees (`ArchetypeGraph.install`,
	// `moveEntityFrom`, `writeFields`, `_onArchShrink`) never call back into
	// them.
	//
	// Declared here, in the only section that names it. It sat under the
	// row-grain banner and the guard read it as change detection state, which
	// it is not.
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

		// Single edge probe. The steady state, a repeated (source
		// archetype, added component) pair, used to pay four redundant lookups
		// before touching a row: `mask.has(cid)`, then `_archResolveAdd` (which
		// re-reads `mask.has(cid)` and the same `edges[cid]` slot), then
		// `archGet(target)`, then `getEdge(cid)` a second time for `addMap`.
		// `edges[cid]` is a holey array, so each probe is a hole-check load.
		//
		// One probe answers all of it: `cacheEdge` records the add direction on
		// the source (`edge.add` and `addMap`) and the remove direction on the
		// target, so a non-null `edge.add` means *exactly* "this archetype does
		// not hold cid, and the destination is already resolved", an archetype
		// that holds cid can never be the `from` of an add edge for cid. The
		// cold path (first time this pair is seen, or the entity already holds
		// the component) falls through to the original resolve below.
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
			this._placeStaged(targetArch, staged, entityId, entityIndex, srcRow === UNPLACED_DISABLED);
			return;
		}

		this._entityArchetypes[entityIndex] = targetArchetypeId;
		this._entityRows[entityIndex] = dstRow;
	}

	/** @internal, cold tail of `addComponent`: the entity already holds `def`
	 * (overwrite in place, no transition), or the (source, component) add edge
	 * has not been cached yet (first time this pair is seen, resolve, which
	 * plants the edge, then re-enter the hot body). Split out so the edge-hit
	 * path above stays a straight line with one holey-array probe. This runs at
	 * most once per (archetype, component) pair plus on in-place overwrites. */
	private _addComponentCold(
		entityId: EntityID,
		entityIndex: number,
		currentArch: Archetype,
		currentArchetypeId: ArchetypeID,
		def: ComponentDef,
		values?: Record<string, number>
	): void {
		// Already has this component → overwrite in-place (no archetype transition)
		if (currentArch.hasComponent(def.id)) {
			currentArch.writeFields(
				this._entityRows[entityIndex],
				def.id,
				values as Record<string, number>,
				this.changeTick
			);
			this._noteWrite(def.id, currentArch, this._entityRows[entityIndex], entityId);
			return;
		}
		// Plant the add edge (and its transition map), then take the hot path.
		// `resolveAdd` caches both directions and we have ruled out
		// `mask.has(cid)`, so `edge.add` is non-null on re-entry, the recursion
		// is depth-1 by construction. The values come first, because one that throws
		// must leave no new archetype.
		const plain = this.readValues(def, values);
		this._archResolveAdd(currentArchetypeId, def.id);
		(this.addComponent as (e: EntityID, d: ComponentDef, v?: Record<string, number>) => void)(
			entityId,
			def,
			plain
		);
	}

	/** Add multiple components in one transition (resolves final archetype, then moves once).
	 *
	 * Final-mask resolve, not graph walk. The previous implementation called
	 * `_archResolveAdd` once per entry, which threaded through every
	 * intermediate archetype on the path, and each unseen intermediate
	 * triggered a fresh `extendColumnStore` even though no entity ever lived
	 * there. Computing the union mask up front and resolving once via
	 * `_archGetOrCreateFromMask` collapses N-1 intermediate-archetype
	 * creations into zero for the batched case. The lazy
	 * single-mask path remains the same. This only avoids feeding it
	 * archetypes the entity never visits.
	 *
	 * Composite-add edge cache. The final-mask resolve, unlike the
	 * single-add `edges[]` walk, re-pays a per-call `mask.hash()`, `ArchetypeGraph.lookup`
	 * (the Map-of-buckets + `equals` scan), and `transitionMapTo` on
	 * every call. That is much slower than a cached edge walk, and a probe put the
	 * cost on the two `Map.get` calls, and not on the hash. So a repeated (source,
	 * added-set) add now resolves through `currentArch`'s composite-add cache: one
	 * `Map.get` on an exact packed key yields the target + transition map, and we
	 * skip the union-mask build entirely. First call per key still resolves via
	 * the final-mask path below (no intermediate planting) and plants the edge. */
	public addComponents(entityId: EntityID, entries: readonly TemplateEntryData[]): void {
		if (DEV) assertNoValueRead("addComponents");
		if (!this.isAlive(entityId)) {
			if (DEV) throw entityNotAliveError("addComponents", entityId);
			return;
		}

		const entityIndex = getEntityIndex(entityId);
		const currentArchetypeId = this._entityArchetypes[entityIndex] as ArchetypeID;
		const currentArch = this._archGet(currentArchetypeId);

		// Pack the entry def ids into an exact composite-add key and try
		// the cache before touching a mask. The pack also serves as the loop
		// that would otherwise begin the union build, on a hit it replaces it.
		const n = entries.length;
		let key = n;
		for (let i = 0; i < n; i++) {
			const cid = entries[i].def.id;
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
			for (const { def, values } of entries)
				if (isSparseDef(def)) this._sparseStoreOf(def).stageValues(values ?? EMPTY_VALUES);
			if (dense.length > 0) this.addComponents(entityId, dense);
			// Before the commits, because a component given twice is held after the first.
			for (const { def } of entries)
				if (isSparseDef(def)) this._sparseStoreOf(def).stampOverwrite(entityIndex, this.changeTick);
			for (const { def } of entries)
				if (isSparseDef(def)) this._sparseStoreOf(def).commitStaged(entityIndex);
			return;
		}

		// Cold path. Compute the final target mask = current ∪ {entries[*].def}.
		// Lazy-init the scratch: only seed it from `currentArch.mask` if at
		// least one entry would actually introduce a new bit. Entries that fully
		// overlap the current mask short-circuit to an in-place overwrite below.
		// Scratch is owned by Store and reused across calls, the terminal
		// `_archGetOrCreateFromMask` → `ArchetypeGraph.install` path clones it before
		// storing long-term.
		let targetMask: BitSet | null = null;
		for (let i = 0; i < n; i++) {
			const cid = entries[i].def.id;
			if (targetMask !== null) {
				targetMask.set(cid);
			} else if (!currentArch.mask.has(cid)) {
				targetMask = currentArch.mask.copyInto(this._scratchTargetMask);
				targetMask.set(cid);
			}
		}

		if (targetMask === null) {
			// All components already present, overwrite in-place. No transition,
			// so nothing to cache (the composite edge only spans real moves).
			const row = this._entityRows[entityIndex];
			let end = 0;
			for (let i = 0; i < n; i++)
				end = currentArch.readFields(entries[i].def.id, entries[i].values ?? EMPTY_VALUES, end);
			end = 0;
			for (let i = 0; i < n; i++)
				end = currentArch.writeStaged(row, entries[i].def.id, end, this.changeTick);
			for (let i = 0; i < n; i++) this._noteWrite(entries[i].def.id, currentArch, row, entityId);
			return;
		}

		const items = this._archGraph.has(targetMask) ? entries : this._readEntries(entries);
		const targetArchetypeId = this._archGetOrCreateFromMask(targetMask);
		const targetArch = this._archGet(targetArchetypeId);
		// Build the src→target map once and plant the composite edge so the next
		// add of this set from this archetype skips straight to the move. The map
		// is unused when the source is rowless (append, not move), but caching it
		// now primes the live-entity case that follows.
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

	/** Shared move+write tail of `addComponents`: stage a row in the
	 * already-resolved `targetArch`, a copy along the cached `map` when the entity
	 * has a row, else zeroes (the rowless empty-archetype source ignores `map`),
	 * write every entry's fields into it, then commit it. Both the
	 * composite-edge-cache hit and the final-mask cold path funnel through here so
	 * the placement logic lives once. */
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
		for (let i = 0; i < entries.length; i++)
			targetArch.stageFields(staged, entries[i].def.id, entries[i].values ?? EMPTY_VALUES);

		if (DEV && placed) {
			const given = entries.map((entry) => entry.def.id);
			targetArch.assertCopied(currentArch, srcRow, staged, given, "addComponents");
		}

		if (!placed) {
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
		// The move carried the row ticks. A component that the source held is replaced.
		for (let i = 0; i < entries.length; i++) {
			const cid = entries[i].def.id;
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

		// Single edge probe, the mirror of `addComponent`'s (see the note
		// there). `cacheEdge` records the remove direction on the archetype that
		// holds the component, so a non-null `edge.remove` means exactly "this
		// archetype holds cid and the destination is resolved", collapsing
		// `hasComponent` + `_archResolveRemove` + a second `getEdge` into one
		// holey-array probe.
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

	/** @internal, cold tail of `removeComponent`: the entity doesn't hold `def`
	 * (no-op), or the (source, component) remove edge has not been cached yet.
	 * Mirror of `_addComponentCold`. Same depth-1 re-entry argument. */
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

	/** Remove multiple components in one transition (resolves final archetype, then moves once).
	 *
	 * Final-mask resolve, not graph walk. Same rationale as `addComponents`
	 * above, the previous per-step path threaded `_archResolveRemove`
	 * once per def, which materialised every intermediate archetype on the
	 * removal path. Computing the difference mask up front and resolving
	 * once avoids planting N-1 intermediates the entity never lives in. */
	public removeComponents(entityId: EntityID, defs: ComponentDef[]): void {
		if (DEV) assertNoValueRead("removeComponents");
		if (!this.isAlive(entityId)) {
			if (DEV) throw entityNotAliveError("removeComponents", entityId);
			return;
		}

		const entityIndex = getEntityIndex(entityId);
		const currentArchetypeId = this._entityArchetypes[entityIndex] as ArchetypeID;
		const currentArch = this._archGet(currentArchetypeId);

		// Compute the final target mask = current \ {defs[*]}. Lazy-init the
		// scratch: only seed it from `currentArch.mask` if at least one entry
		// would actually clear a bit. Defs that don't overlap short-circuit
		// to a no-op below. Scratch is owned by Store and reused across
		// calls, see the matching comment in `addComponents`.
		let targetMask: BitSet | null = null;
		let sparse = false;
		for (let i = 0; i < defs.length; i++) {
			const def = defs[i];
			if (isSparseDef(def)) {
				// The remove itself comes last, and this lookup throws for a foreign definition.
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
		const targetArchetypeId = this._archGetOrCreateFromMask(targetMask);
		const targetArch = this._archGet(targetArchetypeId);
		const srcRow = this._entityRows[entityIndex];
		const tgtPre = targetArch.length;
		const tgtPreE = targetArch.enabledCount;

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

	/** Total: a dead or stale `entityId` returns `false` rather
	 * than throwing, a "has" probe is exactly what callers reach for to avoid
	 * touching dead entities, so it must be safe to ask. */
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

	/**
	 * Bulk add a component to all entities in the given archetype.
	 * Uses TypedArray.set() for O(columns) instead of O(N×columns).
	 * The archetype must not already contain this component.
	 */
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

		const plain = this.readValues(def, values);
		const tgt = this._batchTarget(srcArch, compId, true);
		const tgtId = tgt.id;
		// The bulk move maintains the enabled and disabled partition only when the
		// destination has no disabled rows. Disabled entities + whole-
		// archetype batch ops is an exotic combination. Reject it loudly rather
		// than corrupt the partition. Enable first, or use per-entity addComponent.
		const edge = srcArch.getEdge(compId)!;
		const count = srcArch.length;
		// src always crosses to 0, because the guard at the top requires
		// count > 0. tgt crosses only if it was empty before the bulk move. Both
		// archetypes are disabled-free here, because the guard above throws
		// otherwise, so `enabledCount === length`. The tgt grow's enabled-pre
		// value equals its length-pre value.
		const tgtPre = tgt.length;
		const tgtPreE = tgt.enabledCount;

		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;

		const dstStart = tgt.bulkMoveAllFrom(srcArch, edge.addMap!, this.changeTick);

		// Update entity→archetype and row mappings for all moved entities
		for (let i = 0; i < count; i++) {
			const idx = getEntityIndex(tgt.entityIds[dstStart + i] as EntityID);
			entArch[idx] = tgtId;
			entRow[idx] = dstStart + i;
		}

		// Write field values to all new entries via one TypedArray.fill per
		// field (instead of N×fieldCount per-row JS writes through
		// `writeFields`). The freshly-moved rows for the added component were
		// zero-filled by `bulkMoveAllFrom`. This overwrites those zeroes
		// with the caller-supplied values.
		const meta = this._componentMetas[compId as number];
		if (meta.fieldNames.length > 0 && values) {
			tgt.readFields(compId, plain, 0);
			tgt.fillStaged(dstStart, count, compId, this.changeTick);
		}
		this._onArchShrink(srcArch);
		this._onArchGrow(tgt, tgtPre, tgtPreE);
	}

	/** The archetype that a batch call moves every row of `src` to. A new one has room for them. */
	private _batchTarget(src: Archetype, compId: ComponentID, add: boolean): Archetype {
		const mask = add
			? src.mask.copyWithSet(compId as number)
			: src.mask.copyWithClear(compId as number);
		const found = this._archGraph.find(mask);
		if (src.disabledCount > 0 || (found !== null && found.disabledCount > 0)) {
			const op = add ? "addComponent" : "removeComponent";
			throw new ECSError(
				ECS_ERROR.PARTITION_BULK_INTO_DISABLED,
				`batch${op[0].toUpperCase()}${op.slice(1)} is unsupported on archetypes with disabled entities, enable them first or use per-entity ${op}`
			);
		}
		this._archGraph.getOrCreateFromMasks([mask], () => src.length);
		return this._archGet(
			add ? this._archResolveAdd(src.id, compId) : this._archResolveRemove(src.id, compId)
		);
	}

	/**
	 * Bulk remove a component from all entities in the given archetype.
	 * Uses TypedArray.set() for O(columns) instead of O(N×columns).
	 * The archetype must contain this component.
	 */
	public batchRemoveComponent(src: ArchetypeID, def: ComponentDef): void {
		if (DEV) assertNoValueRead("batchRemoveComponent");
		const srcArch = this._archGet(src);
		if (srcArch.length === 0) return;
		const compId = def.id;
		if (!srcArch.mask.has(compId as number)) return;

		const tgt = this._batchTarget(srcArch, compId, false);
		const tgtId = tgt.id;
		const edge = srcArch.getEdge(compId)!;
		const count = srcArch.length;
		// src always crosses to 0, because the guard at the top requires
		// count > 0. tgt crosses only if it was empty before the bulk move. Both
		// archetypes are disabled-free here, because the guard above throws
		// otherwise, so `enabledCount === length`.
		const entArch = this._entityArchetypes;
		const entRow = this._entityRows;
		this._keepRecords(compId, srcArch, tgt);

		// Removing the last component: every entity becomes component-less. The
		// empty archetype is rowless, so unplace them all (`UNASSIGNED`) and clear
		// src directly instead of bulk-moving into a destination, the canonical
		// component-less form (matches `createEntity`), keeping `stateHash` and
		// zero-require iteration history-independent.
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

		// Update entity→archetype and row mappings for all moved entities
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

	/**
	 * The row `resolveEntity` placed the entity at, the alloc-free second
	 * return value of a resolve, read immediately after the call. Same out-param
	 * pattern as `EntityAllocator.lastIndex` and `_moveResult`. Returning a
	 * `{ arch, row }` pair instead would allocate on every by-id read.
	 */
	public resolvedRow = 0;

	/**
	 * (archetype, row) for a by-id access, derived from one index computation.
	 *
	 * `getEntityArchetype` and `getEntityRow` are each one line, and every by-id
	 * caller needs both, so the pair cost two derivations of the same packed
	 * index and two call frames to read two elements of two parallel arrays
	 * addressed identically. This is that pair, fused: index once, publish the
	 * row on `resolvedRow`, return the archetype.
	 *
	 * The two single-purpose accessors stay above, tests reach for one half at a
	 * time, but no runtime path uses them in a pair any more.
	 */
	public resolveEntity(entityId: EntityID): Archetype {
		const index = (entityId as number) & INDEX_MASK;
		this.resolvedRow = this._entityRows[index];
		return this._archGet(this._entityArchetypes[index] as ArchetypeID);
	}

	/** `resolveEntity` that throws in both builds when the id names no live entity. */
	public resolveLiveEntity(op: string, entityId: EntityID): Archetype {
		const index = this._liveIndex(entityId);
		if (index < 0) throw entityNotAliveError(op, entityId);
		this.resolvedRow = this._entityRows[index];
		return this._archGet(this._entityArchetypes[index] as ArchetypeID);
	}

	/**
	 * Build the `at(entity)` binder a `ComponentCursor` repoints itself through
	 * (ref.ts). Handing the cursor a closure rather than the Store keeps the
	 * mutation surface out of a value that user code holds onto.
	 *
	 * `stampTick` distinguishes the two variants once, here, instead of per
	 * `at()`: a mutable cursor bumps the component's change tick on every
	 * repoint (matching `ctx.ref`), a read-only one never does.
	 *
	 * The access check lives here, in the binder, and not only at the call that
	 * creates the cursor. A cursor is made one time and then kept, so it outlives
	 * the span that made it. A cursor made at host level writes an undeclared
	 * component when a system body uses it, because no system is active at
	 * creation and the check there passes. A `ctx.cursor` that a system stores in
	 * an outer variable does the same in the next system. Both slip
	 * past a check that only runs at creation. `at()` is the point of use, so the
	 * check belongs on it. The creation-site check stays as well: it fails early,
	 * and its stack names the line that made the cursor.
	 */
	public cursorBinder(def: ComponentHandle, stampTick: boolean): CursorBinder {
		const cid = def.id as number;
		// A local copy: an imported binding is not a constant to the optimizer
		// (ref.ts gives the measurement).
		const mask = INDEX_MASK;
		return (cursor, entity) => {
			if (DEV) {
				// A mutable cursor writes through its setters, so it needs `writes`
				// a read-only one needs `reads`. Same split as the creation site.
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
			if (stampTick) {
				arch.changedTick[cid] = this.changeTick;
				// A mutable cursor records the entity for a per-entity onSet at the
				// repoint, as `ctx.ref` does at creation: the setters write raw
				// columns and cannot record, so the record is conservative and lands
				// here. One predicted branch when nothing is tracked.
				if (this.anyDirtyTracked)
					this.noteSet(cid, arch, this._entityRows[index], entity as EntityID);
			}
			// ! safe in prod (dev guard above): every column-bearing component of the archetype has an array
			cursor.__cols = arch.accessorColumns[cid]!;
			cursor.__row = this._entityRows[index];
			if (DEV) rememberRow(cursor, this, entity as EntityID, arch.id);
		};
	}

	/** DEV-only, see `RowHome`. */
	public isAt(entity: EntityID, archetype: number, row: number): boolean {
		const index = (entity as number) & INDEX_MASK;
		return (
			this.isAlive(entity) &&
			this._entityRows[index] === row &&
			this._entityArchetypes[index] === archetype
		);
	}

	/** A component's field names in schema order, the cursor prototype key and
	 * ordinal source (ref.ts). One array per component, owned by its meta. */
	public componentFieldNames(def: ComponentHandle): readonly string[] {
		return this._componentMetas[def.id as number].fieldNames;
	}

	// =======================================================
	// Query support
	// =======================================================

	/**
	 * Find all archetypes matching the given masks. Delegates to
	 * `QueryRegistry`, which starts the superset scan from the smallest
	 * component bucket. Query mint path only.
	 */
	public getMatchingArchetypes(
		required: BitSet,
		excluded?: BitSet,
		anyOf?: BitSet
	): readonly Archetype[] {
		return this._queries.matching(required, excluded, anyOf);
	}

	/**
	 * Register a live query. Returns a mutable Archetype[] that the registry
	 * pushes newly-created matching archetypes into, keeping the query always
	 * up-to-date.
	 */
	public registerQuery(include: BitSet, exclude?: BitSet, anyOf?: BitSet): Archetype[] {
		return this._queries.register(include, exclude, anyOf);
	}

	public updateQueryRef(result: Archetype[], query: Query<any>): void {
		this._queries.updateRef(result, query);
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
