/***
 * Store types. The shapes that `store.ts` shares with other files: the metadata
 * of a component, the events of a flush, the result of a drain, and a template.
 *
 * This file imports no storage code, and `store.ts` exports its names again.
 ***/

import type { TypedArrayTag } from "../../type_primitives";
import type { ArchetypeID } from "./archetype_types";
import type { ComponentDef } from "./component";
import type { EntityID } from "./entity";
import type { SparseComponentStore } from "./sparse_store";

export interface ComponentMeta {
	name?: string;
	fieldNames: string[];
	fieldIndex: Record<string, number>;
	fieldTypes: TypedArrayTag[];
	fieldGid: Int32Array;
	obsAdd: boolean;
	obsRem: boolean;
	obsDisable: boolean;
	obsEnable: boolean;
	rowTicks: boolean;
	trackDirty: boolean;
	drainTick: number;
	listCap: number;
	scanTick: number;
	// contract: CHANGE-9
	lastDrainRun: number;
}

/** What one consumer of the change feed asks the store to record for a
 * component. Each flag maps to one observer hook. `set` is the row grain:
 * it turns on the row tick plane and the dirty list. */
export interface ObservationFlags {
	readonly add: boolean;
	readonly remove: boolean;
	readonly disable: boolean;
	readonly enable: boolean;
	readonly set: boolean;
}

/**
 * Effective `(component, entity)` structural events for one fixed-point round,
 * collected during `_flushAdds` and `_flushRemoves`, then handed to the observer
 * dispatch hook. Flat parallel arrays, count-bounded (`*_len`), reused across
 * rounds, never reallocated in the flush. This is a scheduling artifact: it is
 * not part of `stateHash` or snapshot. See the observers plugin.
 */
export interface StructuralObserverEvents {
	addComp: number[];
	addEid: number[];
	addLen: number;
	remComp: number[];
	remEid: number[];
	remLen: number;
	/** Effective disable events, collected during the toggle drain
	 * (`_flushToggles`), one per `(component, entity)` of each net-disabled
	 * entity's mask. Empty on a structural (add, remove and destroy) round. */
	disComp: number[];
	disEid: number[];
	disLen: number;
	/** Effective enable events, symmetric with the disable arrays. */
	enaComp: number[];
	enaEid: number[];
	enaLen: number;
}

/** What `Store.drainSet` hands a consumer of the change feed: the rows a
 * tick-plane scan found and the rows the dirty list held.
 *
 * Each entity was alive, a member and enabled at the drain. An observer that
 * runs before a consumer can change that, so a consumer checks each one again.
 * `listed` can hold an entity twice, and no entity is in both.
 *
 * Both arrays belong to the store and both are reused. A consumer may sort,
 * dedupe or truncate them in place, and the observer registry does exactly
 * that. The drain is memoized on its run, so a second consumer in the same run
 * sees the arrays as the first consumer left them. Every consumer must plan
 * around that. */
export interface DrainResult {
	scanned: EntityID[];
	listed: EntityID[];
}

declare const __templateDefs: unique symbol;

export interface TemplateSparseRow {
	readonly store: SparseComponentStore;
	readonly base: number;
	readonly row: readonly number[];
}

/** A resolved template, an archetype template produced by
 * `ECS.template(...)`. Opaque apart from `defs`. A caller holds it and passes
 * it to `ECS.spawn` or to `ECS.spawnMany`. A caller may also name it in a
 * system's `spawns` or `removes` access declaration, which the scheduler
 * expands to `defs`. The remaining fields are engine-internal and may change.
 * `spawn` lands an entity directly in `archetype_id` with no archetype
 * transition, and writes `flatValues` (defaults in `_flatColumns` order) in one
 * append pass. */
export interface Template<Defs extends readonly ComponentDef[] = readonly ComponentDef[]> {
	readonly archetypeId: ArchetypeID;
	readonly flatValues: number[];
	/** `flatValues` converted one time to each column's stored bit pattern
	 * (`Archetype.widthBits`), so a single `spawn` writes them with no
	 * conversion, see `Archetype.addEntityWithBits`. */
	readonly flatBits: Float64Array;
	readonly overrideIndex: Map<string, number>;
	/** The component set this template spawns into, in entry order. */
	readonly defs: readonly ComponentDef[];
	readonly sparse: readonly TemplateSparseRow[] | null;
	readonly [__templateDefs]?: Defs;
}
