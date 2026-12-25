/***
 * The snapshot seam. The host-side state a capture carries, the record `Store`
 * hands the service, and what the world calls on a service it did not build.
 *
 * The framing, the serialization and the fail-closed validation live in the
 * snapshots plugin. The core keeps this file because `Store` rebuilds its own
 * rows from a `HostState`, hands out a `SnapshotHost`, and reports the frame
 * version to a caller that never installs the plugin.
 *
 * Cold path. Every member here belongs to a capture or a mount.
 ***/

import type { EntityID } from "./entity";
import type { Archetype, ArchetypeColumnLayout } from "./archetype";
import type { ArchetypeID } from "./archetype_types";
import type { RelationStoreView } from "./relation";
import type { SparseComponentStore } from "./sparse_store";
import type { StorageProvider } from "./storage_provider";
import type { ColumnStore } from "../store";
import type { BitSet } from "../../type_primitives";
import type { SaveState } from "./saved_state";
import type { SavedEvents } from "./event";

/** Combined-frame format version. Bumped if the section framing or host-state
 * layout changes. Independent of `SIM_ABI_VERSION` (which gates the dense
 * bytes). Version 2 adds the plugin storage section. A restore still reads
 * version 1. Version 3 adds the frame clock to the host state, and a restore
 * still reads version 2. Version 4 adds the visit order of the sparse stores and
 * the relations, and a restore still reads version 3. Version 5 adds the waiting
 * events and the position of each reader, and a restore still reads version 4. */
export const ECS_SNAPSHOT_VERSION = 5;

export interface FrameClock {
	nextTick: number;
	accumulator: number;
}

/** Per-archetype host-side row bookkeeping the SAB doesn't carry authoritatively. */
export interface ArchetypeRowState {
	readonly archetypeId: number;
	/** Total live rows (enabled + disabled). */
	readonly length: number;
	/** Enabled-row partition boundary: rows `[0, enabledCount)` enabled. */
	readonly enabledCount: number;
}

/** The host-side state a snapshot captures alongside the dense + sparse bytes. */
export interface HostState {
	/** World tick at snapshot time (`Store.tick`). */
	readonly tick: number;
	/** Entity-index high-water (count of slots ever issued). Also mirrored in the
	 * SAB region's `length` header. Carried here for a cross-check on restore. */
	readonly entityHighWater: number;
	/** Live entity count. */
	readonly entityAliveCount: number;
	/** Recycle free-list in live order (LIFO: the last element is the next slot
	 * `createEntity` hands out). */
	readonly freeIndices: readonly number[];
	/** Per-archetype row state, one entry per SAB-backed archetype. */
	readonly archetypeRows: readonly ArchetypeRowState[];
	readonly clock: Readonly<FrameClock>;
}

/** What the snapshot and resume orchestration needs from `Store`, closure-
 * injected (the `RelationServiceHost` style). Accessors re-read live fields
 * per call (the column store and the entity-index views are replaced when an
 * archetype is added or grows). All cold-path. */
export interface SnapshotHost {
	readonly sparseStores: () => readonly SparseComponentStore[];
	/** The relation stores, narrowed to what the codec folds and rebuilds. A
	 * world without the relations plugin answers with an empty list. */
	readonly relationStores: () => readonly RelationStoreView[];
	readonly isAlive: (id: EntityID) => boolean;
	/** The plugin stores, in registration order. */
	readonly storages: () => readonly StorageProvider[];
	/** Live SAB generations view, for rebuilding relation ids from entity
	 * indices. */
	readonly generations: () => Int32Array;
	readonly archetypes: () => readonly Archetype[];
	readonly columnStore: () => ColumnStore;
	/** The most live entities, see `Store._entityLimit`. */
	readonly entityLimit: () => number;
	readonly tick: () => number;
	readonly setTick: (tick: number) => void;
	readonly frameClock: () => FrameClock;
	/** Stamp live row counts into the dense descriptors so a bare dense
	 * reader of the snapshot sees self-consistent counts. */
	readonly publishRowCounts: () => void;
	readonly layoutsFor: (mask: BitSet) => ArchetypeColumnLayout[] | null;
	/** Find or create the archetype of each mask, with room for `rows[i]` rows, and make the
	 * entity index hold `slots` slots. All of it or, with a throw, nothing. */
	readonly archetypesFor: (
		masks: readonly BitSet[],
		rows: readonly number[],
		slots: number
	) => ArchetypeID[];
	/** Every archetype's membership only changed, bump the query epoch and
	 * force the next descriptor publish. */
	readonly invalidateCaches: () => void;
	readonly entityArchetypes: () => Int32Array;
	readonly entityRows: () => Int32Array;
	/** The rings and the consumer regions of the live store, or of a saved one,
	 * see `storeRegionBytes`. */
	readonly regionBytes: (
		store?: Pick<ColumnStore, "buffer" | "view" | "storeBase">
	) => Uint8Array[];
	/** The row capacity of each archetype's columns, by archetype ID. */
	readonly rowCapacities: (into: number[]) => void;
	/** Give back the column space claimed since `rowCapacities`. Every archetype
	 * must be empty. False when there is none. */
	readonly shrinkColumns: (rowCapacities: readonly number[]) => boolean;
	readonly notifyLayoutMoved: () => void;
	/** `null` in a world without the events plugin. */
	readonly captureEvents: () => SavedEvents | null;
	/** Take the events of `saved` and drop those from before. */
	readonly restoreEvents: (saved: SavedEvents | null) => void;
	/** The change records and the command queues. */
	readonly saveScheduling: SaveState;
	/** What `Store.onTransact` took, in order. */
	readonly savers: () => readonly SaveState[];
}

/** What the world calls into a snapshot service it did not build.
 *
 * `Store` keeps the `DETERMINISM_DISABLED` gate and delegates the four
 * captures and mounts through this. A world without the plugin holds `null`
 * here and answers a reach with the fault that names the import. */
export interface SnapshotHooks {
	snapshot(): Uint8Array;
	restore(bytes: Uint8Array): void;
	snapshotSparse(): Uint8Array;
	restoreSparse(bytes: Uint8Array): void;
}
