/***
 * The snapshot seam. The state outside the columns that a save carries, and the two
 * interfaces between the world and the snapshots plugin.
 *
 * `store.ts` implements `SnapshotHost`, and the service in
 * `src/plugins/snapshots` implements `SnapshotHooks`. The plugin also holds the
 * layout of the bytes.
 ***/

import type { EntityID } from "./entity";
import type { Archetype, ArchetypeColumnLayout } from "./archetype";
import type { ArchetypeID } from "./archetype_types";
import type { RelationStoreView } from "./relation";
import type { SparseComponentStore } from "./sparse_store";
import type { StorageProvider } from "./storage_provider";
import type { BufferAllocator, ColumnStore } from "../store";
import type { BitSet } from "../../type_primitives";
import type { SaveState } from "./saved_state";
import type { SavedEvents } from "./event";

/** Combined-frame format version. Bumped if the section framing or host-state
 * layout changes. Independent of `SIM_ABI_VERSION` (which gates the dense
 * bytes). Version 2 adds the plugin storage section. A restore still reads
 * version 1. Version 3 adds the frame clock to the host state, and a restore
 * still reads version 2. Version 4 adds the visit order of the sparse stores and
 * the relations, and a restore still reads version 3. Version 5 adds the waiting
 * events and the position of each reader, and a restore still reads version 4.
 * Version 6 adds the count of the fixed steps and what a reader did not read of its
 * own flush, and a restore still reads version 5. Version 7 holds only the rows and
 * the entity slots in use, and a restore still reads version 6. */
// contract: SAVE-5
export const ECS_SNAPSHOT_VERSION = 7;

export interface FrameClock {
	nextTick: number;
	accumulator: number;
	nextStep: number;
}

export interface ArchetypeRowState {
	readonly archetypeId: number;
	readonly length: number;
	readonly enabledCount: number;
}

export interface HostState {
	readonly tick: number;
	readonly entityHighWater: number;
	readonly entityAliveCount: number;
	readonly freeIndices: readonly number[];
	readonly archetypeRows: readonly ArchetypeRowState[];
	readonly clock: Readonly<FrameClock>;
}

export interface SnapshotHost {
	readonly sparseStores: () => readonly SparseComponentStore[];
	readonly relationStores: () => readonly RelationStoreView[];
	readonly isAlive: (id: EntityID) => boolean;
	readonly storages: () => readonly StorageProvider[];
	readonly generations: () => Int32Array;
	readonly archetypes: () => readonly Archetype[];
	readonly packColumns: (allocate: BufferAllocator, at: number) => void;
	readonly entityLimit: () => number;
	readonly tick: () => number;
	readonly advanceChangeTick: () => number;
	readonly componentLabel: (cid: number) => string;
	readonly setTick: (tick: number) => void;
	readonly frameClock: () => FrameClock;
	readonly publishRowCounts: () => void;
	readonly layoutsFor: (mask: BitSet) => ArchetypeColumnLayout[] | null;
	readonly archetypesFor: (
		masks: readonly BitSet[],
		rows: readonly number[],
		slots: number
	) => ArchetypeID[];
	readonly invalidateCaches: () => void;
	readonly entityArchetypes: () => Int32Array;
	readonly entityRows: () => Int32Array;
	readonly regionBytes: (
		store?: Pick<ColumnStore, "buffer" | "view" | "storeBase">
	) => Uint8Array[];
	readonly rowCapacities: (into: number[]) => void;
	readonly shrinkColumns: (rowCapacities: readonly number[]) => boolean;
	readonly notifyLayoutMoved: () => void;
	readonly captureEvents: () => SavedEvents | null;
	readonly restoreEvents: (saved: SavedEvents | null) => void;
	readonly saveScheduling: SaveState;
	readonly savers: () => readonly SaveState[];
}

export interface SnapshotHooks {
	snapshot(): Uint8Array;
	restore(bytes: Uint8Array): void;
	snapshotSparse(): Uint8Array;
	restoreSparse(bytes: Uint8Array): void;
}
