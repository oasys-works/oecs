/***
 * The interfaces between a query and its world, and the queries of a world by
 * their component masks.
 *
 * `Store` implements `QueryHost`. `ECS` implements `QueryResolver` and holds one
 * `QueryCache`. A query that comes from another query is kept in `query.ts`.
 ***/

import type { FrameTraceSink } from "./frame_trace";
import type { Archetype } from "./archetype";
import type { EntityID, ReadonlyEntityIDArray } from "./entity";
import type { ComponentDef, ComponentHandle } from "./component";
import type { SparseComponentID } from "./sparse_store";
import type { RelationDef } from "./relation";
import type { BitSet } from "../../type_primitives";
import type { ArchetypeFilter } from "./query_terms";
import type { Query } from "./query";
import { bucketPush } from "./utils/arrays";

export interface QueryHost {
	tick: number;
	readonly changeTick: number;
	advanceChangeTick(): number;
	trace: FrameTraceSink | null;
	readonly anyDirtyTracked: boolean;
	noteSet(cid: number, arch: Archetype, row: number, eid: EntityID): void;
	noteSetEntity(def: ComponentHandle, eid: EntityID): void;
	noteScan(cid: number): void;
	forEachSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (entityId: EntityID) => void
	): void;
	firstSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		only: boolean
	): EntityID | undefined;
	forEachSparseIds(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void;
	forEachHierarchyMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		relation: RelationDef,
		maxDepth: number,
		cb: (entityId: EntityID) => void
	): void;
}

export interface QueryCacheEntry {
	includeMask: BitSet;
	excludeMask: BitSet | null;
	anyOfMask: BitSet | null;
	query: Query<any>;
}

export class QueryCache {
	private readonly _dedup = new Map<number, QueryCacheEntry[]>();

	// contract: QUERY-3
	public findDedup(
		key: number,
		include: BitSet,
		exclude: BitSet | null,
		anyOf: BitSet | null
	): QueryCacheEntry | undefined {
		const bucket = this._dedup.get(key);
		if (!bucket) return undefined;
		for (let i = 0; i < bucket.length; i++) {
			const e = bucket[i];
			if (!e.includeMask.equals(include)) continue;
			const excOk =
				exclude === null
					? e.excludeMask === null
					: e.excludeMask !== null && e.excludeMask.equals(exclude);
			if (!excOk) continue;
			const anyOk =
				anyOf === null ? e.anyOfMask === null : e.anyOfMask !== null && e.anyOfMask.equals(anyOf);
			if (!anyOk) continue;
			return e;
		}
		return undefined;
	}

	public addDedup(key: number, entry: QueryCacheEntry): void {
		bucketPush(this._dedup, key, entry);
	}
}

export interface QueryResolver {
	resolveQuery(
		include: BitSet,
		exclude: BitSet | null,
		anyOf: BitSet | null,
		defs: readonly ComponentDef[]
	): Query<any>;
	getLastRunTick(): number;
	getChangeTick(): number;
	noteScan(cid: number): void;
	nextQueryId(): number;
	forEachSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (entityId: EntityID) => void
	): void;
	firstSparseMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		only: boolean
	): EntityID | undefined;
	forEachSparseIds(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		cb: (ids: ReadonlyEntityIDArray, count: number) => void
	): void;
	relationBackingSparseId(def: RelationDef, api: string): SparseComponentID;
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
