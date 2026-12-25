/***
 * RelationService, relation registry, traversal, and hierarchy query ordering.
 *
 * `RelationStore` (relation_store.ts) owns one relation kind's storage
 * mechanics. This service owns the registry-level algorithms that used to live
 * directly on `Store`: registration, the pair mutators and readers, the
 * `(R, *)` and `(*, T)` wildcard drivers, parent-chain traversal, destroy-path
 * cleanup, and the hierarchy depth-ordering query driver. The store holds the
 * service in its relations slot, and the query internals reach it through
 * `requireRelations`, which names the surface the caller asked for.
 *
 * The service reaches back into `Store` only through the narrow
 * `RelationServiceHost` seam, which the core declares. `RelationHooks`, also
 * in the core, names the half of this class the world calls.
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
// Value import (the hierarchy driver reuses the canonical eid radix). The
// helper sits in the core, so this plugin never reaches the observers plugin.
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
	// Parallel array indexed by RelationID. Each entry owns a backing sparse
	// component (membership + the target field when exclusive) plus the reverse
	// index and multi-target forward sets. Layered on the sparse storage class,
	// so add, remove and re-target of a pair cause no archetype transition.
	private readonly _relations: RelationStore[] = [];
	// True once any relation registers a non-`keep` `onDeleteTarget` policy.
	// Gates the target-role cleanup branch in both of the Store's
	// destroy paths so the common case (no cleanup policies) leaves the destroy
	// hot path untouched, mirrors the Store's `count > 0` and sparse-store gates.
	private _hasTargetCleanup = false;
	private readonly _targetMarks = new TargetMarks();

	// Reused radix scratch for the hierarchy depth-ordering driver.
	// The motivating use case, transform propagation, is a per-tick depth-ordered
	// pass, so `forEachHierarchyMatch` allocating two 1024-entry histograms and
	// an `out` array per call would be per-tick GC churn. `radixSortByIndex` fully
	// consumes these three before any `cb` fires, so unlike
	// the call-local `matched` and `buckets` (which stay
	// live across the emit loop and would corrupt under a re-entrant callback) they
	// are safe to share as instance state. The observers plugin keeps the same
	// scratch privately, so this one cannot be shared with it.
	private _hierarchyRadixOut = new Uint32Array(1024);
	private readonly _hierarchyRadixC0 = new Int32Array(1024);
	private readonly _hierarchyRadixC1 = new Int32Array(1024);
	private _depth = new Int32Array(0);
	private readonly _path: number[] = [];
	private _depthBase = 1;

	constructor(private readonly _host: RelationServiceHost) {}

	/** The registry, indexed by RelationID, the read-only view the Store's
	 * `stateHash`, snapshot and restore paths iterate. */
	public get stores(): readonly RelationStore[] {
		return this._relations;
	}

	/** Number of registered relations. */
	public get count(): number {
		return this._relations.length;
	}

	/** Whether any relation registered a non-`keep` `onDeleteTarget` policy,
	 * the destroy paths' gate for `cleanupTarget`. */
	public get hasTargetCleanup(): boolean {
		return this._hasTargetCleanup;
	}

	/** Whether `id` may have a source under a non-`keep` relation. */
	public isTarget(id: EntityID): boolean {
		return this._targetMarks.has(getEntityIndex(id));
	}

	/** Register a relation kind. `exclusive` (the default) → one target per
	 * source, stored in a backing `{ target: f64 }` sparse component, so the
	 * forward index rides the sparse store and inherits query membership,
	 * `stateHash` + snapshot and restore for free. `multi` → a set of
	 * targets per source, backed by a sparse tag for membership plus a side
	 * forward index the relation owns. The two cardinalities are mutually
	 * exclusive. `onDeleteTarget` selects the cleanup policy run when a target
	 * is destroyed, `delete` (cascade-destroy sources), `clear` (default: drop the
	 * link, sources survive), or `keep` (leave it dangling). See
	 * `relation_store.ts`.
	 *
	 * The backing sparse store is resolved and handed to the relation so it can
	 * drive forward and membership rows directly, the cardinality-specific
	 * interaction belongs to `ExclusiveRelationStore` and `MultiRelationStore`, not to a
	 * branch here. */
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
		const onDeleteTarget = opts?.onDeleteTarget ?? DEFAULT_ON_DELETE_TARGET;
		// The exclusive `{ target: f64 }` slot holds an exact-integer EntityID, so
		// it bypasses the float guard, see `Store._pushSparseStore`. A
		// deterministic world must be free to use relations. Multi is a
		// membership tag (no fields).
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

	/** Add a `(R, tgt)` pair to `src`. No archetype transition. Exclusive:
	 * replaces any existing target (engine-enforced one-per-source), a no-op if
	 * `tgt` is already the target. Multi: adds `tgt` to the set, a no-op if
	 * already present. A dead `src` *or* `tgt` is caller error: it throws in
	 * `DEV` and is a no-op in production, symmetric, so a production build
	 * never links a reverse-index entry keyed by a destroyed handle. */
	public addRelation(src: EntityID, def: RelationDef, tgt: EntityID): void {
		const rs = this._relationOf(def);
		// Liveness must be checked for both ends symmetrically before any
		// linking: a dead `src` or `tgt` throws in `DEV` and is a silent
		// no-op in production, so a production build never seeds a reverse-index
		// entry keyed by a destroyed handle. The relation owns the lockstep of
		// the forward link, the reverse index and the membership row, because
		// that lockstep is cardinality-specific.
		if (!this._host.isAlive(src)) {
			if (DEV) throw entityNotAliveError("addRelation", src, "source");
			return;
		}
		if (!this._host.isAlive(tgt)) {
			if (DEV) throw entityNotAliveError("addRelation", tgt, "target");
			return;
		}
		rs.link(src, tgt);
	}

	/** Remove a `(R, tgt)` pair from `src`. No archetype transition. Exclusive:
	 * `tgt` is optional and the removal is a no-op when it names a target other
	 * than the current one. Multi: omitting `tgt` removes *all* of `src`'s
	 * targets. Passing one removes only that pair (dropping membership when the
	 * set empties). */
	public removeRelation(src: EntityID, def: RelationDef, tgt?: StoredEntity): void {
		const rs = this._relationOf(def);
		if (!this._host.isAlive(src)) {
			if (DEV) {
				throw entityNotAliveError("removeRelation", src, "source");
			}
			return;
		}
		if (DEV && tgt !== undefined) assertEntityId("removeRelation target", tgt);
		rs.unlink(src, tgt);
	}

	/** The single target of `src` under an exclusive relation, or `undefined`.
	 * Throws in `DEV` on a multi-target relation (use `targetsOf`). */
	public targetOf(src: EntityID, def: RelationDef): EntityID | undefined {
		const rs = this._relationOf(def);
		if (DEV) {
			// Traversal and single-target reads are exclusive-only by contract. The mode
			// guard stays at the API boundary. The forward read is virtual.
			if (!rs.exclusive) {
				throw new ECSError(
					ECS_ERROR.RELATION_MODE_MISMATCH,
					`targetOf: relation is multi-target, use targetsOf`
				);
			}
			if (!this._host.isAlive(src)) throw entityNotAliveError("targetOf", src);
		}
		return rs.singleTargetAt(getEntityIndex(src));
	}

	/** All targets of `src` under `R`, one or zero for exclusive, the full set
	 * for multi, ascending by id. */
	public targetsOf(src: EntityID, def: RelationDef): EntityID[] {
		const rs = this._relationOf(def);
		if (DEV && !this._host.isAlive(src)) throw entityNotAliveError("targetsOf", src);
		return rs.targetsAt(getEntityIndex(src));
	}

	/** Sources that point at `tgt` under `R` (the reverse index), ascending by
	 * id. Empty when none. */
	public sourcesOf(tgt: StoredEntity, def: RelationDef): EntityID[] {
		if (DEV) assertEntityId("sourcesOf", tgt);
		return this._relationOf(def).sourcesOf(tgt);
	}

	public forEachSource(tgt: StoredEntity, def: RelationDef, cb: (src: EntityID) => void): void {
		if (DEV) assertEntityId("forEachSource", tgt);
		this._relationOf(def).forEachSource(tgt, cb);
	}

	/** Whether `src` holds any pair under `R`. */
	public hasRelation(src: EntityID, def: RelationDef): boolean {
		if (DEV) assertEntityId("hasRelation", src);
		return this._host.hasSparse(src, this._relationOf(def).sparse);
	}

	/** All `(source, target)` pairs of relation `R`, the `(R, *)` wildcard.
	 * Sources are emitted in **canonical entity-index order** (the
	 * determinism convention): exclusive relations ride the backing sparse
	 * store's `canonicalIndices`, multi relations ride the same
	 * `forEachCanonicalTargetSet` traversal that `stateHash` and
	 * `snapshotRelations` use. A multi source's targets follow ascending by id.
	 * Empty when the relation holds no pairs. Cold path, it allocates the result
	 * array, and for multi it sorts each source's target set. Not for per-tick
	 * use. The point-query forms are `targetOf` and `targetsOf`. */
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

	/** Every `(relation, source)` pointing at `tgt`, across **all** registered
	 * relation kinds, the `(*, T)` wildcard. Walks the relation registry
	 * in id order (each relation's reverse index already returns sources
	 * ascending by id), so the result is ordered by relation id then source id.
	 * Empty when nothing targets `tgt`. The single-relation form is
	 * `sourcesOf(tgt, def)`. */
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

	// --- Wildcard query terms ---
	// `(R, *)` and `(*, T)` as composable query terms (vs the cold materializing
	// helpers `pairsOf` and `sourcesOfAny` above). Membership semantics: each
	// matching source is yielded once. Fetch its targets on demand with
	// `targetsOf`. Insertion order, consistent with the sparse-term path
	// (deterministic by construction across lockstep peers, canonical sorting is
	// reserved for `stateHash` and for snapshot). Canonical ordering costs far
	// more for each iteration and buys no determinism here.

	/** The backing sparse component id of relation `R`, the membership store a
	 * `(R, *)` wildcard term (`Query.andRelation`) drives through the shared
	 * sparse-match path. Exclusive relations back a `{ target: f64 }` sparse
	 * component, multi a tag. Both carry per-source membership, so "has any
	 * `(R, *)` pair" is exactly membership in this store (including an
	 * dangling source, whose membership row persists, consistent with
	 * `pairsOf`). The def is engine-owned and never handed to callers. This hands
	 * the query builder only its erased id for the `sparseIncludes` list. */
	public relationBackingSparseId(def: RelationDef): SparseComponentID {
		return sparseIdOf(this._relationOf(def).sparse) as SparseComponentID;
	}

	/** Drive a `(*, T)` wildcard query (`Query.forEachRelatedTo`): every source
	 * related to `target` under **any** relation, intersected with the query's
	 * dense mask, its sparse require and exclude terms, and the default
	 * enabled-row filter,
	 * each source yielded once. Unions `sourcesOf(target, R)` across every
	 * relation into a `Set` (dedup by full `EntityID`, a source related to `T`
	 * via two relations is yielded once), then sorts ascending: the cross-relation
	 * union has no inherent order, so one cold sort gives a deterministic,
	 * canonical `(*, T)` order matching `sourcesOf` and `sourcesOfAny` (which sort
	 * the same way). Cold and structural, not a per-tick hot loop over many targets.
	 * `sparseIncludes` and `sparseExcludes` carry both raw sparse terms and the backing
	 * stores of any composed `(R, *)` terms, so it intersects with them uniformly. */
	public forEachTargetMatch(
		target: EntityID,
		filter: ArchetypeFilter,
		cb: (entityId: EntityID) => void
	): void {
		if (DEV) assertEntityId("forEachRelatedTo", target);
		// Unpacked once, the loops below read locals (see `Store.forEachSparseMatch`).
		const { sparseIncludes, sparseExcludes, includesDisabled } = filter.terms;
		const rels = this._relations;
		if (rels.length === 0) return;
		const seen = new Set<number>();
		for (let r = 0; r < rels.length; r++) {
			const sources = rels[r].sourcesOf(target);
			for (let s = 0; s < sources.length; s++) seen.add(sources[s] as number);
		}
		if (seen.size === 0) return;
		const out = Array.from(seen).sort((a, b) => a - b);
		const stores = this._host.sparseStores();
		const archetypes = this._host.archetypes();
		for (let i = 0; i < out.length; i++) {
			// Read for each entity: `cb` can spawn, and a spawn can move the tables.
			const entArch = this._host.entityArchetypes();
			const entRow = this._host.entityRows();
			const id = unsafeCast<EntityID>(out[i]);
			const idx = getEntityIndex(id);
			const archId = entArch[idx];
			if (archId === UNASSIGNED) continue;
			const arch = archetypes[archId];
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
				if (row === UNPLACED_DISABLED) continue;
				if (row !== UNASSIGNED && row >= arch.enabledCount) continue;
			}
			cb(id);
		}
	}

	/** Reclaim reverse-index memory: drop every relation's reverse entries whose
	 * **target** has been destroyed, returning the total dropped across all
	 * relations. Under the `keep` policy a destroyed target
	 * leaves its reverse entry intact until each source re-targets or dies, so a
	 * long-lived source that points at a churn of short-lived targets and
	 * never re-targets accumulates dead-target keys without bound. This cold-path
	 * hook drops them on demand, call it at scene or snapshot boundaries.
	 *
	 * Purely a memory reclaim with no observable state change: forward links stay
	 * dangling (so `keep`'s `targetOf`-returns-the-dead-handle contract is
	 * unchanged), `stateHash` is unaffected (the reverse index is derived, never
	 * folded), and the dropped entries are faithfully rebuilt by snapshot and restore
	 * from the surviving forward links (the snapshot plugin's
	 * `_rebuildRelationIndices`). The only
	 * difference a caller can see is `sourcesOf(deadHandle, R)` going from the
	 * dangling sources to `[]`, both meaningless once the target is gone.
	 * No-op (returns 0) when no relations are registered. */
	public compactRelations(): number {
		const rels = this._relations;
		if (rels.length === 0) return 0;
		const isAlive = (id: EntityID): boolean => this._host.isAlive(id);
		let dropped = 0;
		for (let r = 0; r < rels.length; r++) dropped += rels[r].pruneDeadReverse(isAlive);
		return dropped;
	}

	// --- Traversal (parent and IsA chains over an exclusive relation) ---
	// Traversal is **exclusive-only**: an exclusive relation gives each source at
	// most one target ("parent"), so the forward direction is a chain and the
	// reverse index (`sourcesOf`) gives children, together a proper tree. A
	// multi relation is a dag with no single parent chain, so these throw
	// `RELATION_MODE_MISMATCH` in `DEV` (mirroring `targetOf`). Acyclicity
	// is assumed. Every walk carries a visited set so a malformed (cyclic) chain
	// is a loud `RELATION_CYCLE` in `DEV` and a safe early-out (never a hang)
	// in production. Cold path, allocates the result array. Not for per-tick use.

	/** Walk exclusive relation `R` from `src` toward the root, returning the
	 * **up**-chain `[src, parent, grandparent, …, root]` (nearest-ancestor-first,
	 * inclusive of both endpoints). A source with no target returns `[src]`. The
	 * root is the first entity in the chain with no `R`-target, **or** a dangling
	 * dead target handle (see below). Throws `RELATION_MODE_MISMATCH` on a multi
	 * relation and `RELATION_CYCLE` on a cycle (both `DEV`-only, in production
	 * a cycle stops at the repeated node).
	 *
	 * **Dangling links terminate the chain.** Under the `keep` policy a source
	 * keeps pointing at a destroyed target (a dead handle). The walk must *not*
	 * advance through such a handle: the backing store is keyed by entity
	 * **index**, so reading the dead handle's index would return whatever now
	 * occupies that recycled slot, splicing the chain onto an unrelated entity
	 * (the ABA the `EntityID`-keyed reverse index avoids for `cascadeOf`). So a
	 * dead next-hop is appended as the chain's (dangling) terminus and the walk
	 * stops. The caller can detect it with `isAlive`, exactly as `targetOf`
	 * returns a dead handle. */
	public ancestorsOf(src: EntityID, def: RelationDef): EntityID[] {
		const rs = this._relationOf(def);
		if (DEV) {
			if (!rs.exclusive) {
				throw new ECSError(
					ECS_ERROR.RELATION_MODE_MISMATCH,
					`ancestorsOf: relation is multi-target, traversal needs an exclusive (parent) chain`
				);
			}
			if (!this._host.isAlive(src)) throw entityNotAliveError("ancestorsOf", src);
		}
		const store = this._host.sparseStoreOf(rs.sparse);
		const out: EntityID[] = [src];
		const seen = new Set<number>([getEntityIndex(src)]);
		let cur = src;
		for (;;) {
			const next = store.getField(getEntityIndex(cur), 0);
			if (next === undefined) break;
			const nextId = unsafeCast<EntityID>(next);
			// A dangling (dead) target handle ends the chain: following it by
			// index would read its recycled slot's current occupant. Record the
			// dead handle as the terminus, then stop, never advance past it.
			if (!this._host.isAlive(nextId)) {
				out.push(nextId);
				break;
			}
			const nextIdx = getEntityIndex(nextId);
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

	/** The root of `src`'s exclusive-relation chain, the last entity of
	 * `ancestorsOf` (the one with no `R`-target). `src` itself when it has no
	 * target. If the chain ends in a dangling dead target handle (keep policy),
	 * that handle is the root, `isAlive`-check the result if dangling links are
	 * possible. Same `DEV` guards as `ancestorsOf`. */
	public rootOf(src: EntityID, def: RelationDef): EntityID {
		const chain = this.ancestorsOf(src, def);
		return chain[chain.length - 1];
	}

	/** Walk exclusive relation `R` **down** from `root` over the reverse index,
	 * returning the subtree (including `root`) breadth-first, **parents before
	 * children** (the `cascade` order). Children of each node come from
	 * `sourcesOf` (ascending by id), so the traversal is deterministic. Throws
	 * `RELATION_MODE_MISMATCH` on a multi relation and `RELATION_CYCLE` on a cycle
	 * (both `DEV`-only, in production an already-visited node is skipped, so
	 * it never hangs). */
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
		// Breadth-first: a node is emitted before any of its children are
		// expanded, so parents always precede children.
		for (let head = 0; head < out.length; head++) {
			const children = rs.sourcesOf(out[head]);
			for (let i = 0; i < children.length; i++) {
				const child = children[i];
				const childIdx = getEntityIndex(child);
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

	/** Purge a destroyed entity from the relation indices, its **source** role
	 * only: drop its forward target(s) and unlink it from every target's reverse
	 * set. The backing sparse membership row is dropped separately by the Store's
	 * `_purgeSparse`, so this must run *before* it (it reads the sparse target
	 * field for exclusive relations). The entity's **target** role is left
	 * intact: the reverse index is keyed by full `EntityID`, so a recycled slot
	 * never aliases the dead target's sources. The destroyed entity's **target**
	 * role is handled separately by `cleanupTarget` per each relation's
	 * `OnDeleteTarget` policy. Gated by the caller on `count > 0`. */
	public purgeSource(entityId: EntityID): void {
		const rels = this._relations;
		for (let r = 0; r < rels.length; r++) rels[r].purgeSource(entityId);
	}

	/** Apply each relation's `OnDeleteTarget` policy for a destroyed **target**
	 * `targetId`. Walks the registry. For every relation whose reverse
	 * index has sources pointing at the dead target:
	 *
	 *  - **`delete`**, append each source to `cascade`. The caller destroys them
	 *    through the same path, so chains and trees cascade recursively. The sources'
	 *    own source-role purge (`purgeSource`) drops their forward link and
	 *    unlinks them from `targetId`'s reverse set, so no reverse entry leaks.
	 *  - **`clear`**, drop each source's link to the dead target in place via
	 *    `rs.clearTarget(targetId)` (exclusive drops the row, multi removes the
	 *    target from the set, dropping membership when it empties). Sources
	 *    survive, the cardinality bookkeeping is the relation's, not branched here.
	 *  - **`keep`**, skipped (the link is left dangling, safe because the
	 *    reverse key carries the generation).
	 *
	 * `sourcesOf` returns a fresh snapshot, so mutating the reverse index while
	 * iterating is safe. Gated by the caller on `isTarget`, so the
	 * whole walk is skipped for an entity that nothing links to. */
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
		this._targetMarks.clear(getEntityIndex(targetId));
	}

	/** A query-match path: yield the matched entities, the exact
	 * sparse-match intersection (dense mask, sparse require and exclude, and the
	 * default enabled-row filter), in canonical **hierarchy depth order** over
	 * exclusive relation `R`: depth ascending (parents before children), **entity
	 * index ascending within each depth band**. Entities deeper than `maxDepth`
	 * are skipped (`Infinity` = unbounded). Only reached via `Query.forEachEntity`
	 * on a query carrying a `.hierarchy(R)` term.
	 *
	 * `.hierarchy(R)` does not narrow the matched set. It reorders it, so an
	 * entity with no `R`-parent is a root (depth 0) and is yielded first. Depth is a
	 * structural property of the *full* tree (an ancestor outside the matched set
	 * still counts toward depth), computed by a memoised upward walk shared across
	 * the whole batch, so a shared or deep chain costs O(nodes), not O(nodes²).
	 *
	 * The canonical order is produced without a comparator sort, which is far
	 * slower: (1) collect the matched ids via
	 * the host's `forEachSparseMatch`, (2) `radixSortByIndex` → entity-index
	 * ascending, and (3) stable-bucket by depth, since the input is index-ascending
	 * and the bucket append is stable, each depth band stays index-ascending.
	 * Tuned for the motivating per-tick case (transform propagation): the radix
	 * scratch is reused instance state (`_hierarchyRadix*`), so a per-tick pass
	 * churns no histograms. The working set (`matched` and
	 * `buckets`) is still allocated per call, as it must stay call-local for
	 * re-entrancy.
	 *
	 * Exclusive-only, a multi relation throws `RELATION_MODE_MISMATCH` in `DEV`
	 * (mirrors `cascadeOf` and `ancestorsOf`). A cycle is a loud `RELATION_CYCLE`
	 * in `DEV` and a safe break in production. */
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
		// 1. Collect the matched set, reusing the full sparse-match intersection so
		//    the dense mask, the sparse require and exclude (which carries any
		//    composed `(R, *)` backing ids) and the enabled-row filter all apply
		//    identically.
		const matched: number[] = [];
		this._host.forEachSparseMatch(filter, denseArchetypes, (e) => matched.push(e as number));
		if (matched.length === 0) return;
		// 2. Sort by entity index, the canonical within-band (secondary) order.
		//    Reuses instance radix scratch (`_hierarchyRadix*`): it is fully
		//    consumed here, before any `cb` fires, so it is safe to share across
		//    calls even under a re-entrant callback, unlike `matched` and `buckets`,
		//    which stay call-local.
		this._hierarchyRadixOut = radixSortByIndex(
			matched,
			this._hierarchyRadixOut,
			this._hierarchyRadixC0,
			this._hierarchyRadixC1
		);
		// 3. Bucket by depth (the primary order). Stable append over an
		//    index-ascending input keeps each band index-ascending. Depth is memoised
		//    across the whole batch (`_depth`), which also
		//    holds the per-walk cycle guard. No `cb` fires while it is in use.
		const store = this._host.sparseStoreOf(rs.sparse);
		const span = this._host.entitySpan();
		if (this._depth.length < span) {
			this._depth = new Int32Array(Math.max(span, this._depth.length * 2));
			this._depthBase = 1;
		}
		// A pass writes at most `base + span`, and `base - 1` of the next pass is above that.
		if (this._depthBase > 0x7fffffff - 2 * span - 4) {
			this._depth.fill(0);
			this._depthBase = 1;
		}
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
		// 4. Emit depth band 0, 1, 2, … in order (a band may be empty, a depth with
		//    no matched member but a deeper one present, hence the undefined skip).
		for (let d = 0; d < buckets.length; d++) {
			const bucket = buckets[d];
			if (bucket === undefined) continue;
			for (let i = 0; i < bucket.length; i++) cb(bucket[i] as EntityID);
		}
	}

	/** Depth of entity index `idx` in the exclusive-relation tree backing `store`
	 * (root = 0), for `forEachHierarchyMatch`. Memoised across the batch (`_depth`),
	 * so a shared ancestor chain is walked once. Walks upward via the backing store's
	 * target field 0 (mirroring `ancestorsOf`), stopping at: a root (no target), an
	 * already-memoised node, or a dangling or dead parent (the child is then treated as
	 * a root, never advance through a recycled slot, the ABA `ancestorsOf` guards).
	 * `base - 1` flags the nodes on the current upward path to catch a cycle,
	 * `RELATION_CYCLE` in `DEV`, treated as a root in production, and the unwind
	 * replaces it with the depth. */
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
			// Live parent index, or -1 when `cur` is a root or its parent is dead.
			const next = store.getField(cur, 0);
			let parent = -1;
			if (next !== undefined) {
				const nextId = unsafeCast<EntityID>(next);
				if (this._host.isAlive(nextId)) parent = getEntityIndex(nextId);
			}
			if (parent === -1) {
				stop = depth[cur] = base;
				break;
			}
			if (depth[parent] === base - 1) {
				if (DEV) {
					throw new ECSError(
						ECS_ERROR.RELATION_CYCLE,
						`hierarchy(): cycle in relation chain at entity index ${parent}`
					);
				}
				// Production: break the cycle, treat `cur` as a root.
				stop = depth[cur] = base;
				break;
			}
			path[n++] = cur;
			depth[cur] = base - 1;
			cur = parent;
		}
		// Unwind: `cur` (the stop node) has depth `stop`. `path` is
		// [start, …, child-of-cur], so the last entry is stop+1, the next stop+2, …
		while (n > 0) depth[path[--n]] = ++stop;
		return depth[idx] - base;
	}
}
