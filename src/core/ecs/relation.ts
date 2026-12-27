/***
 * The relation seam. The handle types of relations, and the two interfaces between
 * the world and the relations plugin.
 *
 * `store.ts` implements `RelationServiceHost`, and the service in
 * `src/plugins/relations` implements `RelationHooks`. Queries, the declared access
 * of a system and the access check use the handle types. The links are in sparse
 * components of `sparse_store.ts`, and not in an archetype.
 ***/

import { Brand, unsafeCast } from "../../type_primitives";
import type { TypedArrayTag } from "../../type_primitives";
import type { EntityID, StoredEntity } from "./entity";
import type { Archetype } from "./archetype";
import type { ArchetypeFilter } from "./query_terms";
import type { SparseComponentDef, SparseComponentID, SparseComponentStore } from "./sparse_store";

export type RelationID = Brand<number, "relation_id">;

declare const __relationBrand: unique symbol;

/** A relation's registration-time cardinality: `exclusive` = one target per
 * source (re-add replaces), `multi` = a target set per source. */
export type RelationCardinality = "exclusive" | "multi";

declare const __relationCardinality: unique symbol;

declare const __relationTarget: unique symbol;

/** `T` is what a target read gives. It is `EntityID` when the policy keeps no
 * dead target, and `StoredEntity` for `keep` or for a handle that lost its
 * policy. */
// contract: RELATION-21
export type RelationDef<
	C extends RelationCardinality = RelationCardinality,
	T extends StoredEntity = StoredEntity
> = RelationID & {
	readonly [__relationBrand]: "relation";
	readonly [__relationCardinality]?: [C];
	readonly [__relationTarget]?: [T];
};

// contract: RELATION-21
export type TargetOf<D extends RelationDef> =
	D extends RelationDef<RelationCardinality, infer T> ? T : StoredEntity;

/** Access sentinel for the `(*, T)` wildcard query iteration
 * (`Query.forEachRelatedTo`). A `(*, T)` term reads **every** registered
 * relation's reverse index to find sources of `T`, so it can't name a specific
 * relation in `relationReads` the way `andRelation(R)` (`(R, *)`) can. A
 * system that iterates a `(*, T)` wildcard lists `ANY_RELATION` in `relationReads`
 * instead. `accessCheck.assertRelationReadAny` honors it. The numeric value is a
 * reserved sentinel far past any real registration-order relation id (relations are
 * minted from 0 upward), so it can never collide with a registered relation. */
// contract: ACCESS-10
export const ANY_RELATION: RelationDef = unsafeCast<RelationDef>(0x7fff_ffff);

/** Cleanup policy applied to a relation's **sources** when one of its
 * **targets** is destroyed. Chosen per-relation at registration, run at
 * destroy-flush (and the immediate-destroy path) off the reverse index:
 *
 *   - **`delete`**, cascade: destroy every source of the dead target too,
 *     recursively for chains and trees (the canonical ChildOf case).
 *   - **`clear`**, remove the relation from every source. The sources survive.
 *   - **`keep`**, leave the link intact but dangling. Reads stay safe (the
 *     reverse index is `EntityID`-keyed, so the dead handle never aliases a
 *     recycled slot). `targetOf` returns a dead handle until the source
 *     re-targets or is removed.
 *
 * The default is `clear`.
 */
export type OnDeleteTarget = "delete" | "clear" | "keep";

// contract: RELATION-21
export type TargetUnder<P extends OnDeleteTarget> = [P] extends ["clear" | "delete"]
	? EntityID
	: StoredEntity;

// contract: RELATION-7
export const DEFAULT_ON_DELETE_TARGET = "clear" satisfies OnDeleteTarget;

/** Registration options. `exclusive` (one target per source) is the default.
 * Pass `{ multi: true }` for a multi-target relation. The two are mutually
 * exclusive, the union makes `{ exclusive: true, multi: true }` a compile
 * error (it also throws at runtime, for JS callers). `onDeleteTarget` selects
 * the cleanup policy applied to sources when a target is destroyed (default
 * `clear`). */
export type RelationOptions =
	| {
			readonly exclusive?: true;
			readonly multi?: false;
			readonly onDeleteTarget?: OnDeleteTarget;
	  }
	| {
			readonly multi: true;
			readonly exclusive?: false;
			readonly onDeleteTarget?: OnDeleteTarget;
	  };

export const RELATION_TARGET_FIELD = "target";

export type CanonicalTargetSetFn = (
	sourceIndex: number,
	targets: Uint32Array,
	count: number
) => void;

export type CanonicalPairFn = (source: EntityID, target: EntityID) => void;

export type MakeSourceID = (index: number) => EntityID;

export interface SourceOrder {
	readonly target: number;
	readonly ids: Uint32Array;
}

export interface RelationLink {
	readonly relation: RelationDef;
	readonly exclusive: boolean;
	readonly source: EntityID;
	readonly target: StoredEntity;
}

export interface RelationStoreView {
	readonly exclusive: boolean;
	readonly stateTick: number;
	forEachCanonicalTargetSet(cb: CanonicalTargetSetFn): void;
	resetIndices(): void;
	restoreAddTarget(index: number, tgt: EntityID, src: EntityID): void;
	rebuildReverse(createId: MakeSourceID): void;
	dropDeadTargets(isAlive: (id: EntityID) => boolean): void;
	sourceOrder(): SourceOrder[];
	applySourceOrder(orders: readonly SourceOrder[]): void;
	startRecord(): void;
	endRecord(): void;
	undoRecord(): void;
}

export interface RelationServiceHost {
	isAlive(id: EntityID): boolean;
	changeTick(): number;
	slotsVersion(): number;
	hasSparse(entityId: EntityID, def: SparseComponentDef): boolean;
	pushSparseStore(fieldNames: string[], fieldTypes: TypedArrayTag[]): SparseComponentDef;
	sparseStoreOf(def: SparseComponentDef): SparseComponentStore;
	sparseStores(): readonly SparseComponentStore[];
	generations(): Int32Array;
	entitySpan(): number;
	entityArchetypes(): Int32Array;
	entityRows(): Int32Array;
	archetypes(): readonly Archetype[];
	forEachSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (entityId: EntityID) => void
	): void;
}

export interface RelationHooks {
	readonly stores: readonly RelationStoreView[];
	readonly count: number;
	readonly hasTargetCleanup: boolean;
	isTarget(id: EntityID): boolean;
	purgeSource(entityId: EntityID): void;
	cleanupTarget(targetId: EntityID, cascade: EntityID[]): void;
	registerRelation(opts?: RelationOptions): RelationDef;
	addRelation(src: EntityID, def: RelationDef, tgt: EntityID): void;
	removeRelation(src: EntityID, def: RelationDef, tgt?: StoredEntity): void;
	targetOf(src: EntityID, def: RelationDef): EntityID | undefined;
	targetsOf(src: EntityID, def: RelationDef): EntityID[];
	sourcesOf(tgt: StoredEntity, def: RelationDef): EntityID[];
	forEachSource(tgt: StoredEntity, def: RelationDef, cb: (src: EntityID) => void): void;
	hasRelation(src: EntityID, def: RelationDef): boolean;
	pairsOf(def: RelationDef): readonly (readonly [EntityID, EntityID])[];
	sourcesOfAny(tgt: StoredEntity): readonly (readonly [RelationDef, EntityID])[];
	ancestorsOf(src: EntityID, def: RelationDef): EntityID[];
	rootOf(src: EntityID, def: RelationDef): EntityID;
	cascadeOf(root: EntityID, def: RelationDef): EntityID[];
	compactRelations(): number;
	linksOf(id: EntityID): RelationLink[];
	doomedWith(root: EntityID): EntityID[];
	walkNeeds(root: EntityID): boolean;
	relationBackingSparseId(def: RelationDef): SparseComponentID;
	forEachTargetMatch(
		target: EntityID,
		filter: ArchetypeFilter,
		cb: (entityId: EntityID) => void
	): void;
	forEachHierarchyMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		relation: RelationDef,
		maxDepth: number,
		cb: (entityId: EntityID) => void
	): void;
}
