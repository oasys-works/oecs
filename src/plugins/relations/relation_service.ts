/***
 * RelationService, the registry of the relations of a world.
 *
 * It owns one RelationStore (relation_store.ts) for each relation, the walks
 * over chains and trees of links, and the order of hierarchy queries. The
 * store calls it when an entity dies, the queries call it for their relation
 * terms, and ECSRelations (facade.ts) is its public face. It reaches the store
 * through RelationServiceHost, in the core.
 ***/

import { unsafeCast } from "../../type_primitives";
import type { Archetype } from "../../core/ecs/archetype";
import type { ArchetypeFilter } from "../../core/ecs/query_terms";
import {
	type EntityID,
	type StoredEntity,
	assertEntityId,
	createEntityId,
	entityNotAliveError,
	getEntityIndex
} from "../../core/ecs/entity";
import { radixSortByIndex } from "../../core/ecs/utils/arrays";
import {
	DEFAULT_ON_DELETE_TARGET,
	RELATION_TARGET_FIELD,
	type RelationDef,
	type RelationHooks,
	type RelationID,
	type RelationLink,
	type RelationOptions,
	type RelationServiceHost
} from "../../core/ecs/relation";
import { createRelationStore, TargetMarks, type RelationStore } from "./relation_store";
import {
	type SparseComponentDef,
	type SparseComponentID,
	type SparseComponentStore
} from "../../core/ecs/sparse_store";
import { sparseIdOf } from "../../core/ecs/component";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";
import { UNASSIGNED } from "../../core/ecs/utils/constants";
import { UNPLACED_DISABLED } from "../../core/ecs/utils/unplaced";
import { DEV } from "../../dev_flag";

export class RelationService implements RelationHooks {
	private readonly _relations: RelationStore[] = [];
	private _hasTargetCleanup = false;
	private readonly _targetMarks = new TargetMarks();

	private _hierarchyRadixOut = new Uint32Array(1024);
	private readonly _hierarchyRadixC0 = new Int32Array(1024);
	private readonly _hierarchyRadixC1 = new Int32Array(1024);
	private _depth = new Int32Array(0);
	private readonly _path: number[] = [];
	private _depthBase = 1;

	constructor(private readonly _host: RelationServiceHost) {}

	public get stores(): readonly RelationStore[] {
		return this._relations;
	}

	public get count(): number {
		return this._relations.length;
	}

	public get hasTargetCleanup(): boolean {
		return this._hasTargetCleanup;
	}

	public isTarget(id: EntityID): boolean {
		return this._targetMarks.has(getEntityIndex(id));
	}

	public registerRelation(opts?: RelationOptions): RelationDef {
		const wantMulti = opts?.multi === true;
		const wantExclusive = opts?.exclusive === true;
		if (wantMulti && wantExclusive) {
			throw new ECSError(
				ECS_ERROR.RELATION_MODE_INVALID,
				`relations.register: a relation cannot be both exclusive and multi-target`
			);
		}
		const exclusive = !wantMulti;
		// contract: RELATION-7
		const onDeleteTarget = opts?.onDeleteTarget ?? DEFAULT_ON_DELETE_TARGET;
		// contract: RELATION-3, COMP-5
		const sparse: SparseComponentDef = exclusive
			? this._host.pushSparseStore([RELATION_TARGET_FIELD], ["f64"])
			: this._host.pushSparseStore([], []);
		const id = this._relations.length as RelationID;
		this._relations.push(
			createRelationStore(
				exclusive,
				sparse,
				this._host.sparseStoreOf(sparse),
				onDeleteTarget,
				this._targetMarks
			)
		);
		// contract: RELATION-8
		if (onDeleteTarget !== "keep") this._hasTargetCleanup = true;
		return unsafeCast<RelationDef>(id);
	}

	private _relationOf(def: RelationDef): RelationStore {
		const id = def as number;
		const rs = this._relations[id];
		if (rs === undefined) {
			throw new ECSError(ECS_ERROR.RELATION_NOT_REGISTERED, `relation ${id} is not registered`);
		}
		return rs;
	}

	public addRelation(src: EntityID, def: RelationDef, tgt: EntityID): void {
		const rs = this._relationOf(def);
		// contract: RELATION-13
		if (!this._host.isAlive(src)) {
			if (DEV) throw entityNotAliveError("addRelation", src, "source");
			return;
		}
		// contract: RELATION-13
		if (!this._host.isAlive(tgt)) {
			if (DEV) throw entityNotAliveError("addRelation", tgt, "target");
			return;
		}
		rs.link(src, tgt);
	}

	public removeRelation(src: EntityID, def: RelationDef, tgt?: StoredEntity): void {
		const rs = this._relationOf(def);
		// contract: RELATION-13
		if (!this._host.isAlive(src)) {
			if (DEV) {
				throw entityNotAliveError("removeRelation", src, "source");
			}
			return;
		}
		if (DEV && tgt !== undefined) assertEntityId("removeRelation target", tgt);
		rs.unlink(src, tgt);
	}

	public targetOf(src: EntityID, def: RelationDef): EntityID | undefined {
		const rs = this._relationOf(def);
		if (DEV) {
			if (!rs.exclusive) {
				throw new ECSError(
					ECS_ERROR.RELATION_MODE_MISMATCH,
					`targetOf: relation is multi-target, use targetsOf`
				);
			}
		}
		// contract: ENTITY-12
		if (!this._host.isAlive(src)) {
			if (DEV) throw entityNotAliveError("targetOf", src);
			return undefined;
		}
		return rs.singleTargetAt(getEntityIndex(src));
	}

	public targetsOf(src: EntityID, def: RelationDef): EntityID[] {
		const rs = this._relationOf(def);
		// contract: ENTITY-12
		if (!this._host.isAlive(src)) {
			if (DEV) throw entityNotAliveError("targetsOf", src);
			return [];
		}
		return rs.targetsAt(getEntityIndex(src));
	}

	public sourcesOf(tgt: StoredEntity, def: RelationDef): EntityID[] {
		if (DEV) assertEntityId("sourcesOf", tgt);
		return this._relationOf(def).sourcesOf(tgt);
	}

	public forEachSource(tgt: StoredEntity, def: RelationDef, cb: (src: EntityID) => void): void {
		if (DEV) assertEntityId("forEachSource", tgt);
		this._relationOf(def).forEachSource(tgt, cb);
	}

	public hasRelation(src: EntityID, def: RelationDef): boolean {
		if (DEV) assertEntityId("hasRelation", src);
		return this._host.hasSparse(src, this._relationOf(def).sparse);
	}

	// contract: RELATION-4
	public pairsOf(def: RelationDef): readonly (readonly [EntityID, EntityID])[] {
		const rs = this._relationOf(def);
		const out: [EntityID, EntityID][] = [];
		const gens = this._host.generations();
		rs.forEachCanonicalPair(
			(idx) => createEntityId(idx, gens[idx]),
			(src, tgt) => out.push([src, tgt])
		);
		return out;
	}

	public sourcesOfAny(tgt: StoredEntity): readonly (readonly [RelationDef, EntityID])[] {
		if (DEV) assertEntityId("sourcesOfAny", tgt);
		const out: [RelationDef, EntityID][] = [];
		const rels = this._relations;
		for (let id = 0; id < rels.length; id++) {
			const def = unsafeCast<RelationDef>(id);
			const sources = rels[id].sourcesOf(tgt);
			for (let i = 0; i < sources.length; i++) out.push([def, sources[i]]);
		}
		return out;
	}

	public linksOf(id: EntityID): RelationLink[] {
		const out: RelationLink[] = [];
		for (let r = 0; r < this._relations.length; r++) {
			const relation = unsafeCast<RelationDef>(r);
			const { exclusive } = this._relations[r];
			for (const target of this.targetsOf(id, relation))
				out.push({ relation, exclusive, source: id, target });
			for (const source of this._relations[r].sourcesOf(id))
				if (source !== id) out.push({ relation, exclusive, source, target: id });
		}
		return out;
	}

	// contract: RELATION-20
	public doomedWith(root: EntityID): EntityID[] {
		if (DEV) assertEntityId("doomedWith", root);
		const doomed = new Set<EntityID>([root]);
		for (const id of doomed) {
			for (const rs of this._relations) {
				if (rs.onDeleteTarget !== "delete") continue;
				for (const source of rs.sourcesOf(id)) doomed.add(source);
			}
		}
		return [...doomed];
	}

	public walkNeeds(root: EntityID): boolean {
		return this.doomedWith(root).some((id) => this._relations.some((rs) => rs.walkNeeds(id)));
	}

	public relationBackingSparseId(def: RelationDef): SparseComponentID {
		return sparseIdOf(this._relationOf(def).sparse) as SparseComponentID;
	}

	public forEachTargetMatch(
		target: EntityID,
		filter: ArchetypeFilter,
		cb: (entityId: EntityID) => void
	): void {
		if (DEV) assertEntityId("forEachRelatedTo", target);
		const { sparseIncludes, sparseExcludes, includesDisabled } = filter.terms;
		const rels = this._relations;
		if (rels.length === 0) return;
		// contract: RELATION-19
		const seen = new Set<number>();
		for (let r = 0; r < rels.length; r++) {
			const sources = rels[r].sourcesOf(target);
			for (let s = 0; s < sources.length; s++) seen.add(sources[s] as number);
		}
		if (seen.size === 0) return;
		// contract: RELATION-19
		const out = Array.from(seen).sort((a, b) => a - b);
		const stores = this._host.sparseStores();
		const archetypes = this._host.archetypes();
		for (let i = 0; i < out.length; i++) {
			// contract: ENTITY-14
			const entArch = this._host.entityArchetypes();
			const entRow = this._host.entityRows();
			const id = unsafeCast<EntityID>(out[i]);
			const idx = getEntityIndex(id);
			const archId = entArch[idx];
			// contract: RELATION-19
			if (!this._host.isAlive(id)) continue;
			const arch = archetypes[archId];
			// contract: QUERY-16
			if (!filter.admits(arch)) continue;
			let ok = true;
			for (let j = 0; j < sparseIncludes.length; j++) {
				if (!stores[sparseIncludes[j] as number].has(idx)) {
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
			if (!includesDisabled) {
				const row = entRow[idx];
				// contract: ENTITY-7
				if (row === UNPLACED_DISABLED) continue;
				if (row !== UNASSIGNED && row >= arch.enabledCount) continue;
			}
			cb(id);
		}
	}

	public compactRelations(): number {
		const rels = this._relations;
		if (rels.length === 0) return 0;
		const isAlive = (id: EntityID): boolean => this._host.isAlive(id);
		let dropped = 0;
		for (let r = 0; r < rels.length; r++) dropped += rels[r].pruneDeadReverse(isAlive);
		return dropped;
	}

	public ancestorsOf(src: EntityID, def: RelationDef): EntityID[] {
		const rs = this._relationOf(def);
		if (DEV) {
			if (!rs.exclusive) {
				throw new ECSError(
					ECS_ERROR.RELATION_MODE_MISMATCH,
					`ancestorsOf: relation is multi-target, traversal needs an exclusive (parent) chain`
				);
			}
		}
		// contract: ENTITY-12
		if (!this._host.isAlive(src)) {
			if (DEV) throw entityNotAliveError("ancestorsOf", src);
			return [src];
		}
		const store = this._host.sparseStoreOf(rs.sparse);
		const out: EntityID[] = [src];
		const seen = new Set<number>([getEntityIndex(src)]);
		let cur = src;
		for (;;) {
			const next = store.getField(getEntityIndex(cur), 0);
			if (next === undefined) break;
			const nextId = unsafeCast<EntityID>(next);
			// contract: RELATION-14
			if (!this._host.isAlive(nextId)) {
				out.push(nextId);
				break;
			}
			const nextIdx = getEntityIndex(nextId);
			// contract: RELATION-15
			if (seen.has(nextIdx)) {
				if (DEV) {
					throw new ECSError(
						ECS_ERROR.RELATION_CYCLE,
						`ancestorsOf: cycle in relation chain at entity index ${nextIdx}`
					);
				}
				break;
			}
			seen.add(nextIdx);
			cur = nextId;
			out.push(cur);
		}
		return out;
	}

	public rootOf(src: EntityID, def: RelationDef): EntityID {
		const chain = this.ancestorsOf(src, def);
		return chain[chain.length - 1];
	}

	public cascadeOf(root: EntityID, def: RelationDef): EntityID[] {
		const rs = this._relationOf(def);
		if (DEV) {
			if (!rs.exclusive) {
				throw new ECSError(
					ECS_ERROR.RELATION_MODE_MISMATCH,
					`cascadeOf: relation is multi-target, traversal needs an exclusive (parent) chain`
				);
			}
			if (!this._host.isAlive(root)) throw entityNotAliveError("cascadeOf", root);
		}
		const out: EntityID[] = [root];
		const seen = new Set<number>([getEntityIndex(root)]);
		for (let head = 0; head < out.length; head++) {
			const children = rs.sourcesOf(out[head]);
			for (let i = 0; i < children.length; i++) {
				const child = children[i];
				const childIdx = getEntityIndex(child);
				// contract: RELATION-15
				if (seen.has(childIdx)) {
					if (DEV) {
						throw new ECSError(
							ECS_ERROR.RELATION_CYCLE,
							`cascadeOf: cycle in relation chain at entity index ${childIdx}`
						);
					}
					continue;
				}
				seen.add(childIdx);
				out.push(child);
			}
		}
		return out;
	}

	public purgeSource(entityId: EntityID): void {
		const rels = this._relations;
		for (let r = 0; r < rels.length; r++) rels[r].purgeSource(entityId);
	}

	// contract: RELATION-7, RELATION-20
	public cleanupTarget(targetId: EntityID, cascade: EntityID[]): void {
		const rels = this._relations;
		for (let r = 0; r < rels.length; r++) {
			const rs = rels[r];
			if (rs.onDeleteTarget === "keep") continue;
			if (rs.onDeleteTarget === "clear") {
				rs.clearTarget(targetId);
				continue;
			}
			const sources = rs.sourcesOf(targetId);
			for (let i = 0; i < sources.length; i++) cascade.push(sources[i]);
		}
		// contract: RELATION-8
		this._targetMarks.clear(getEntityIndex(targetId));
	}

	public forEachHierarchyMatch(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		relation: RelationDef,
		maxDepth: number,
		cb: (entityId: EntityID) => void
	): void {
		const rs = this._relationOf(relation);
		if (DEV && !rs.exclusive) {
			throw new ECSError(
				ECS_ERROR.RELATION_MODE_MISMATCH,
				`hierarchy(): relation is multi-target, depth ordering needs an exclusive (parent) chain`
			);
		}
		// contract: RELATION-17
		const matched: number[] = [];
		this._host.forEachSparseMatch(filter, denseArchetypes, (e) => matched.push(e as number));
		if (matched.length === 0) return;
		// contract: RELATION-16
		this._hierarchyRadixOut = radixSortByIndex(
			matched,
			this._hierarchyRadixOut,
			this._hierarchyRadixC0,
			this._hierarchyRadixC1
		);
		const store = this._host.sparseStoreOf(rs.sparse);
		const span = this._host.entitySpan();
		if (this._depth.length < span) {
			this._depth = new Int32Array(Math.max(span, this._depth.length * 2));
			this._depthBase = 1;
		}
		// contract: RELATION-18
		if (this._depthBase > 0x7fffffff - 2 * span - 4) {
			this._depth.fill(0);
			this._depthBase = 1;
		}
		// contract: RELATION-18
		const base = this._depthBase + 1;
		this._depthBase = base + span + 1;
		const buckets: number[][] = [];
		for (let i = 0; i < matched.length; i++) {
			const id = matched[i];
			const d = this._hierarchyDepthOf(getEntityIndex(id as EntityID), store, base);
			if (d > maxDepth) continue;
			let bucket = buckets[d];
			if (bucket === undefined) {
				bucket = [];
				buckets[d] = bucket;
			}
			bucket.push(id);
		}
		for (let d = 0; d < buckets.length; d++) {
			const bucket = buckets[d];
			if (bucket === undefined) continue;
			for (let i = 0; i < bucket.length; i++) cb(bucket[i] as EntityID);
		}
	}

	private _hierarchyDepthOf(idx: number, store: SparseComponentStore, base: number): number {
		const depth = this._depth;
		const path = this._path;
		let n = 0;
		let cur = idx;
		let stop: number;
		for (;;) {
			const known = depth[cur];
			if (known >= base) {
				stop = known;
				break;
			}
			const next = store.getField(cur, 0);
			let parent = -1;
			if (next !== undefined) {
				const nextId = unsafeCast<EntityID>(next);
				// contract: RELATION-14
				if (this._host.isAlive(nextId)) parent = getEntityIndex(nextId);
			}
			if (parent === -1) {
				stop = depth[cur] = base;
				break;
			}
			// contract: RELATION-15
			if (depth[parent] === base - 1) {
				if (DEV) {
					throw new ECSError(
						ECS_ERROR.RELATION_CYCLE,
						`hierarchy(): cycle in relation chain at entity index ${parent}`
					);
				}
				stop = depth[cur] = base;
				break;
			}
			path[n++] = cur;
			depth[cur] = base - 1;
			cur = parent;
		}
		// contract: RELATION-16
		while (n > 0) depth[path[--n]] = ++stop;
		return depth[idx] - base;
	}
}
