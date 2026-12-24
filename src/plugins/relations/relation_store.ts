/***
 * Relation storage. One relation kind's forward links, reverse index and
 * snapshot codec.
 *
 * Two cardinalities, chosen at registration:
 *
 *   - **exclusive** (default), one target per source. The target `EntityID`
 *     lives directly in a **sparse field** (`{ target: f64 }`), so the forward
 *     index *is* the sparse store row. This is the load-bearing reason
 *     exclusive relations inherit determinism, snapshot and restore, and query
 *     membership *for free*: everything written through the sparse store is
 *     folded into `Store.stateHash()` and round-trips via `snapshotSparse`,
 *     and matches `Query.andRelation(R)`. Adding a second target overwrites the
 *     first (engine-enforced one-per-source).
 *
 *   - **multi**, a set of targets per source. A set can't fit a fixed-width
 *     sparse row, so membership uses a sparse **tag** (still free query
 *     integration, destroy-purge and `has`) and the target set lives in a side
 *     `Map<source index, Set<target EntityID>>` this module owns. Because that
 *     side map is *not* in the sparse store, the target-set *values* are folded
 *     into `stateHash` and serialized through `snapshotRelations` and
 *     `restoreRelations` explicitly (the sparse store carries only multi
 *     membership). Both cardinalities are now fully determinism-covered.
 *
 * The **reverse index** (target → sources) is a side `Map` for both
 * cardinalities, since the sparse store is keyed by source and can't answer
 * "who points at T". It is keyed by the **full target `EntityID`** (index *and*
 * generation), not the bare index. A destroyed target's slot recycles with a
 * fresh generation, so an `EntityID` key can never alias the new occupant.
 * `sourcesOf` on a recycled slot returns its own (empty) source set, never the
 * dead target's. This is what lets destroy-purge clean only the **source** role
 * and still keep the reverse index consistent. A destroyed *target* leaves a
 * dangling forward link (`targetOf` returns a dead handle) until the source
 * re-targets or is removed, which is the dangling-target class that
 * configurable `OnDeleteTarget` cleanup owns, deliberately out of scope here.
 *
 * **Cardinality is polymorphic, not branched.** The exclusive and multi split
 * used to be an open-coded `if (rs.exclusive)` at every mutation and read
 * site in `Store`, each of which had to keep the forward link, the reverse
 * index and the sparse membership in lockstep, and a missed site silently
 * corrupted the reverse index. It is now **virtual dispatch** on
 * `RelationStore`: an abstract
 * base owns the cardinality-agnostic reverse index, and `ExclusiveRelationStore`
 * and `MultiRelationStore` (built by `createRelationStore`) each own their forward
 * representation and the backing `SparseComponentStore` interaction for it.
 * The registry level keeps the things that are genuinely its own, entity
 * liveness (`Store`), relation and sparse registration and destroy *orchestration*
 * (purge ordering, `OnDeleteTarget` policy, `RelationService`,
 * relation_service.ts), and drives a relation through `link`, `unlink`,
 * `purgeSource` and `forEachCanonicalPair`, with no cardinality branch. Each
 * cardinality's lockstep bookkeeping lives in exactly one method on one class,
 * so there is no scattered site to miss. The cardinality-free reclaim primitive
 * (`pruneDeadReverse`) rides the shared base unchanged.
 ***/

import { unsafeCast } from "../../type_primitives";
import {
	type EntityID,
	type StoredEntity,
	getEntityIndex,
	MAX_ENTITY_ID,
	MAX_INDEX
} from "../../core/ecs/entity";
import {
	type SparseComponentDef,
	type SparseComponentStore,
	SparseRestoreError
} from "../../core/ecs/sparse_store";
import {
	RELATION_TARGET_FIELD,
	type CanonicalPairFn,
	type CanonicalTargetSetFn,
	type MakeSourceID,
	type OnDeleteTarget,
	type RelationStoreView,
	type SourceOrder
} from "../../core/ecs/relation";
import { sortIds, sortPrefix, withCapacity } from "../../core/ecs/utils/arrays";

/** Empty field-value row for a multi relation's membership **tag**, its
 * backing sparse component has no fields, so any `setRow` value object yields
 * the empty positional row `[]`. Shared frozen literal. Never mutated. */
const EMPTY_TAG_VALUES: Readonly<Record<string, number>> = Object.freeze({});

/** One byte for each entity index: whether a `clear` or `delete` relation may
 * link to the entity. A despawn reads one byte, however many relations exist.
 * An unlink leaves the byte set, and the next despawn of the slot resets it. */
export class TargetMarks {
	private _bytes = new Uint8Array(1024);

	public has(index: number): boolean {
		return index < this._bytes.length && this._bytes[index] === 1;
	}

	public set(index: number): void {
		if (index >= this._bytes.length) {
			const grown = new Uint8Array(Math.max(index + 1, this._bytes.length * 2));
			grown.set(this._bytes);
			this._bytes = grown;
		}
		this._bytes[index] = 1;
	}

	public clear(index: number): void {
		if (index < this._bytes.length) this._bytes[index] = 0;
	}
}

/** One relation's derived side state. **Abstract over cardinality:** the
 * base owns the cardinality-agnostic **reverse index** (target → sources, keyed
 * by full `EntityID` so a recycled slot can't alias a dead target's sources) and
 * a handle on the backing `SparseComponentStore`. The forward representation and
 * its sparse interaction are owned by the concrete `ExclusiveRelationStore` and
 * `MultiRelationStore` (built by `createRelationStore`).
 *
 * The registry level (`Store` and `RelationService`) owns what is genuinely its
 * own, entity liveness, registration, and destroy orchestration, and drives
 * a relation through the virtual `link`,
 * `unlink`, `purgeSource`, `forEachCanonicalPair` and their peers, without ever
 * branching on cardinality. Each cardinality keeps the forward link, the reverse
 * index and the sparse membership in lockstep inside one method on one class, so the
 * lockstep can't be broken by missing a scattered `if (rs.exclusive)` site. */
export abstract class RelationStore implements RelationStoreView {
	/** `true` → one target per source, held in the sparse field. `false` →
	 * a set of targets per source. The cardinality discriminant survives as a
	 * field because the snapshot header and the traversal and `targetOf`
	 * mode guards carry it. The forward mechanics stay virtual, never branched
	 * on it. */
	public readonly exclusive: boolean;
	/** Backing sparse component def: `{ target: f64 }` when exclusive, a tag when
	 * multi. Carries membership (and the target, when exclusive). */
	public readonly sparse: SparseComponentDef;
	/** Cleanup policy applied to this relation's sources when a target is
	 * destroyed. `keep` is a no-op, the link dangles
	 * safely. `Store` reads this at destroy-flush off `sourcesOf`. */
	public readonly onDeleteTarget: OnDeleteTarget;
	/** The backing sparse store instance. Owned for registration and liveness by
	 * `Store`, but the relation drives the forward and membership rows on it directly.
	 * That is the cardinality interaction this class now encapsulates. */
	protected readonly _store: SparseComponentStore;
	/** target `EntityID` → set of source `EntityID`s. Keyed by the full id, not
	 * the index, so a recycled target slot can't alias a dead target's sources.
	 * An entry is dropped the moment its set empties (`_unlinkReverse`). */
	private readonly _reverse = new Map<number, Set<number>>();
	/** `null` for `keep`, whose links a target's death leaves alone. */
	private readonly _marks: TargetMarks | null;

	constructor(
		exclusive: boolean,
		sparse: SparseComponentDef,
		store: SparseComponentStore,
		onDeleteTarget: OnDeleteTarget,
		marks: TargetMarks
	) {
		this._marks = onDeleteTarget === "keep" ? null : marks;
		this.exclusive = exclusive;
		this.sparse = sparse;
		this._store = store;
		this.onDeleteTarget = onDeleteTarget;
	}

	// --- shared reverse index (cardinality-agnostic) ---

	/** Record that `src` points at `tgt` in the reverse index. */
	protected _linkReverse(tgt: EntityID, src: EntityID): void {
		let set = this._reverse.get(tgt as number);
		if (set === undefined) {
			set = new Set<number>();
			this._reverse.set(tgt as number, set);
			if (this._marks !== null) this._marks.set(getEntityIndex(tgt));
		}
		set.add(src as number);
	}

	/** Drop the `src → tgt` edge from the reverse index, removing the target's
	 * entry entirely once its last source is gone (so a dead-target key doesn't
	 * linger with an empty set). */
	protected _unlinkReverse(tgt: StoredEntity, src: EntityID): void {
		const set = this._reverse.get(tgt as number);
		if (set === undefined) return;
		set.delete(src as number);
		if (set.size === 0) this._reverse.delete(tgt as number);
	}

	/** Drop every link to `tgt`, and keep the sources. The sources go in id
	 * order, so the store order does not depend on the order of the links. */
	public clearTarget(tgt: EntityID): void {
		const set = this._reverse.get(tgt as number);
		if (set === undefined) return;
		this._reverse.delete(tgt as number);
		if (set.size === 1) {
			for (const src of set) this._dropForward(getEntityIndex(unsafeCast<EntityID>(src)), tgt);
			return;
		}
		const sources = sortIds(Array.from(set) as EntityID[]);
		for (let i = 0; i < sources.length; i++) this._dropForward(getEntityIndex(sources[i]), tgt);
	}

	public dropDeadTargets(isAlive: (id: EntityID) => boolean): void {
		if (this._marks === null) return;
		for (const tgt of this._reverse.keys()) {
			const id = unsafeCast<EntityID>(tgt);
			if (!isAlive(id)) this.clearTarget(id);
		}
	}

	/** Drop every reverse-index entry whose **target** is no longer alive,
	 * returning the count dropped. The `keep` policy intentionally
	 * leaves a destroyed target's reverse entry intact (the link dangles
	 * safely), so a long-lived source that points at a stream of
	 * short-lived targets and never re-targets or dies accumulates dead-target keys
	 * without bound. This is the reclaim primitive behind `ecs.relations.compact`,
	 * a cold path the host calls at scene and snapshot boundaries. It is
	 * cardinality-free (reverse-index only), so it lives on the base unchanged.
	 *
	 * Pure index reclaim: the **forward** links (the exclusive sparse target
	 * field, the multi forward set) are left untouched, so `targetOf` and
	 * `targetsOf` still return the dangling dead handle exactly as `keep`
	 * promises. The reverse index is derived, so dropping a dead-target entry
	 * changes nothing observable except `sourcesOf` on that dead handle (which
	 * goes from the dangling sources to `[]`, meaningless either way, the target
	 * is gone) and is faithfully rebuilt by snapshot and restore from the surviving
	 * forward links. Only the **target** role can leak here: a destroyed *source*
	 * is already unlinked from every reverse set by `purgeSource`, so a live
	 * target's set never holds a dead source. `isAlive` is supplied by `Store`,
	 * which owns entity liveness. Deleting during `Map` key iteration is
	 * well-defined, already-visited and not-yet-reached keys are unaffected. */
	public pruneDeadReverse(isAlive: (id: EntityID) => boolean): number {
		let dropped = 0;
		for (const tgt of this._reverse.keys()) {
			if (!isAlive(unsafeCast<EntityID>(tgt))) {
				this._reverse.delete(tgt);
				dropped++;
			}
		}
		return dropped;
	}

	/** Sources that point at `tgt`, ascending by id (deterministic, cold-path
	 * sort), empty when none. */
	public sourcesOf(tgt: StoredEntity): EntityID[] {
		const set = this._reverse.get(tgt as number);
		if (set === undefined || set.size === 0) return [];
		const out: EntityID[] = new Array(set.size);
		let i = 0;
		set.forEach((s) => {
			out[i++] = unsafeCast<EntityID>(s);
		});
		return sortIds(out);
	}

	public forEachSource(tgt: StoredEntity, cb: (src: EntityID) => void): void {
		const set = this._reverse.get(tgt as number);
		if (set === undefined) return;
		// A Set walk also visits what the callback links, so the count is what ends it.
		let left = set.size;
		for (const src of set) {
			cb(unsafeCast<EntityID>(src));
			if (--left === 0) return;
		}
	}

	public sourceOrder(): SourceOrder[] {
		const out: SourceOrder[] = [];
		for (const [target, set] of this._reverse)
			if (set.size > 1) out.push({ target, ids: Uint32Array.from(set) });
		return out.sort((a, b) => a.target - b.target);
	}

	public applySourceOrder(orders: readonly SourceOrder[]): void {
		for (const { target, ids } of orders) {
			const set = this._reverse.get(target);
			const ordered = new Set<number>(ids);
			if (set === undefined || ordered.size !== set.size) continue;
			if (ids.every((id) => set.has(id))) this._reverse.set(target, ordered);
		}
	}

	/** Drop every derived side index, the reverse index and (for multi) the
	 * forward target sets. Restore path only (`restoreRelations`): the side
	 * indices are rebuilt from scratch, so they're cleared first to stay
	 * idempotent when restoring into a dirty world. The backing sparse store is
	 * cleared separately by `restoreSparseStores`. */
	public resetIndices(): void {
		this._reverse.clear();
		this._resetForward();
	}

	// --- virtual forward-link ops (own the cardinality and sparse interaction) ---

	/** Clear this relation's forward representation. Multi clears the side map.
	 * Exclusive clears nothing, because its forward links live in the sparse
	 * store, which `restoreSparseStores` clears. */
	protected abstract _resetForward(): void;

	/** Drop the forward link from source `index` to `tgt`, and leave the reverse
	 * index to the caller. */
	protected abstract _dropForward(index: number, tgt: EntityID): void;

	/** Add a `(R, tgt)` link from `src`, keeping the forward link, the membership
	 * row and the reverse index in lockstep. Exclusive: replaces any existing target
	 * (idempotent if `tgt` is already the target). Multi: adds to the set
	 * (idempotent on a duplicate), establishing the membership tag on the first
	 * target. `src` must be live, `Store` checks before delegating. */
	public abstract link(src: EntityID, tgt: EntityID): void;

	/** Remove `(R, tgt)` from `src`, or, when `tgt` is omitted, every target of
	 * `src`, keeping the forward link, the membership row and the reverse index
	 * in lockstep. A
	 * no-op when the link isn't present. */
	public abstract unlink(src: EntityID, tgt?: StoredEntity): void;

	/** Purge a destroyed **source**: drop its forward link(s) and unlink it from
	 * every target's reverse set, but leave the sparse **membership** row alone,
	 * `Store._purgeSparse` drops that (for every store) right after, so this
	 * runs first and must not double-remove. */
	public abstract purgeSource(src: EntityID): void;

	/** The single target of source `index`, or `undefined`. Exclusive reads the
	 * sparse field. Multi has no single target and returns `undefined` (matching
	 * the production `targetOf`-on-multi read, which the `DEV` guard rejects). */
	public abstract singleTargetAt(index: number): EntityID | undefined;

	/** All targets of source `index`, ascending by id, one or zero for
	 * exclusive, the full sorted set for multi. The symmetric counterpart to
	 * `sourcesOf`. */
	public abstract targetsAt(index: number): EntityID[];

	/** Whether source `index` holds any target under this relation (sparse
	 * membership). */
	public abstract hasIndex(index: number): boolean;

	/** Fold `cb` over this relation's **multi** forward target sets in canonical
	 * order (sources ascending by index, each source's targets ascending by id),
	 * skipping empty sets. The single source of truth for the canonical multi
	 * traversal shared by `stateHash`, `snapshotRelations`, and `pairsOf`.
	 * Exclusive relations contribute via the sparse store, so this
	 * is a no-op for them. */
	public abstract forEachCanonicalTargetSet(cb: CanonicalTargetSetFn): void;

	/** Fold `cb` over every `(source, target)` pair of this relation in canonical
	 * order, the `(R, *)` wildcard drive order. `createId` maps a source
	 * index to its full `EntityID`. Exclusive rides the backing store's
	 * `canonicalIndices`. Multi rides `forEachCanonicalTargetSet`. */
	public abstract forEachCanonicalPair(createId: MakeSourceID, cb: CanonicalPairFn): void;

	/** Rebuild the reverse index from the forward links after a restore.
	 * Exclusive reads it back from the newly restored sparse target field (the
	 * reverse index is never serialized). Multi already rebuilt its reverse edges
	 * in `restoreAddTarget`, so this is a no-op for it. `createId` maps a source
	 * index to its full `EntityID`. */
	public abstract rebuildReverse(createId: MakeSourceID): void;

	/** Restore one decoded multi forward edge `(source index → tgt)` plus its
	 * reverse edge (the source's full `EntityID` is `src`). Multi only, the
	 * snapshot header guards exclusive relations out before this is reached, so
	 * the exclusive override throws defensively. */
	public abstract restoreAddTarget(index: number, tgt: EntityID, src: EntityID): void;
}

/** Exclusive relation (one target per source): the forward link **is** the
 * `{ target: f64 }` backing sparse row, so this class drives that row directly
 * and inherits query membership, `stateHash` and snapshot for free. */
class ExclusiveRelationStore extends RelationStore {
	constructor(
		sparse: SparseComponentDef,
		store: SparseComponentStore,
		policy: OnDeleteTarget,
		marks: TargetMarks
	) {
		super(true, sparse, store, policy, marks);
	}

	protected _dropForward(index: number): void {
		this._store.remove(index);
	}

	protected _resetForward(): void {
		// Exclusive forward links live in the sparse store, cleared separately.
	}

	public link(src: EntityID, tgt: EntityID): void {
		const idx = getEntityIndex(src);
		const prev = this._store.getField(idx, 0);
		if (prev !== undefined) {
			if (prev === (tgt as number)) return; // idempotent, same target
			this._unlinkReverse(unsafeCast<EntityID>(prev), src);
		}
		this._store.setRow(idx, { [RELATION_TARGET_FIELD]: tgt as number });
		this._linkReverse(tgt, src);
	}

	public unlink(src: EntityID, tgt?: StoredEntity): void {
		const idx = getEntityIndex(src);
		const cur = this._store.getField(idx, 0);
		if (cur === undefined) return;
		if (tgt !== undefined && cur !== (tgt as number)) return;
		this._unlinkReverse(unsafeCast<EntityID>(cur), src);
		this._store.remove(idx);
	}

	public purgeSource(src: EntityID): void {
		const idx = getEntityIndex(src);
		const cur = this._store.getField(idx, 0);
		if (cur !== undefined) this._unlinkReverse(unsafeCast<EntityID>(cur), src);
		// Membership row dropped by `Store._purgeSparse`.
	}

	public singleTargetAt(index: number): EntityID | undefined {
		const cur = this._store.getField(index, 0);
		return cur === undefined ? undefined : unsafeCast<EntityID>(cur);
	}

	public targetsAt(index: number): EntityID[] {
		const cur = this._store.getField(index, 0);
		return cur === undefined ? [] : [unsafeCast<EntityID>(cur)];
	}

	public hasIndex(index: number): boolean {
		return this._store.has(index);
	}

	public forEachCanonicalTargetSet(_cb: CanonicalTargetSetFn): void {
		// Exclusive targets are folded via the backing sparse store, not here.
	}

	public forEachCanonicalPair(createId: MakeSourceID, cb: CanonicalPairFn): void {
		const idxs = this._store.canonicalIndices();
		for (let i = 0; i < idxs.length; i++) {
			const idx = idxs[i];
			cb(createId(idx), unsafeCast<EntityID>(this._store.getField(idx, 0)!));
		}
	}

	public rebuildReverse(createId: MakeSourceID): void {
		// Every member row holds `(source index → target EntityID)`, exactly one
		// reverse edge, reconstructed from the newly restored sparse store.
		const idxs = this._store.indices;
		for (let i = 0; i < idxs.length; i++) {
			const idx = idxs[i];
			this._linkReverse(unsafeCast<EntityID>(this._store.getField(idx, 0)!), createId(idx));
		}
	}

	public restoreAddTarget(): void {
		throw new SparseRestoreError(
			"exclusive relation has no multi forward sources to restore (snapshot header should have guarded this)"
		);
	}
}

/** Multi-target relation (a set of targets per source): a set can't fit a
 * fixed-width sparse row, so membership is a sparse **tag** on the backing store
 * and the target set lives in this side `Map<source index, Set<target>>`. The
 * set *values* are not in the sparse store, so they are folded into `stateHash`
 * and serialized through `snapshotRelations` and `restoreRelations` explicitly. */
class MultiRelationStore extends RelationStore {
	/** source entity **index** → set of target `EntityID`s. Keyed by source index
	 * so destroy-purge, which has the freed index, can drop it in O(1). An
	 * entry is removed the moment its set empties. */
	private readonly _forward = new Map<number, Set<number>>();
	private _sourceScratch = new Uint32Array(0);
	private _targetScratch = new Uint32Array(0);

	constructor(
		sparse: SparseComponentDef,
		store: SparseComponentStore,
		policy: OnDeleteTarget,
		marks: TargetMarks
	) {
		super(false, sparse, store, policy, marks);
	}

	protected _dropForward(index: number, tgt: EntityID): void {
		const set = this._forward.get(index)!;
		set.delete(tgt as number);
		if (set.size > 0) return;
		this._forward.delete(index);
		this._store.remove(index);
	}

	protected _resetForward(): void {
		this._forward.clear();
	}

	public link(src: EntityID, tgt: EntityID): void {
		const idx = getEntityIndex(src);
		let set = this._forward.get(idx);
		if (set === undefined) {
			set = new Set<number>();
			this._forward.set(idx, set);
			this._store.setRow(idx, EMPTY_TAG_VALUES); // first target → membership tag
		}
		set.add(tgt as number);
		this._linkReverse(tgt, src);
	}

	public unlink(src: EntityID, tgt?: StoredEntity): void {
		const idx = getEntityIndex(src);
		const set = this._forward.get(idx);
		if (set === undefined) return;
		if (tgt === undefined) {
			this._forward.delete(idx);
			set.forEach((t) => this._unlinkReverse(unsafeCast<EntityID>(t), src));
			this._store.remove(idx);
			return;
		}
		if (!set.has(tgt as number)) return;
		set.delete(tgt as number);
		this._unlinkReverse(tgt, src);
		if (set.size === 0) {
			this._forward.delete(idx);
			this._store.remove(idx);
		}
	}

	public purgeSource(src: EntityID): void {
		const idx = getEntityIndex(src);
		const set = this._forward.get(idx);
		if (set === undefined) return;
		this._forward.delete(idx);
		set.forEach((t) => this._unlinkReverse(unsafeCast<EntityID>(t), src));
		// Membership tag dropped by `Store._purgeSparse`.
	}

	public singleTargetAt(): EntityID | undefined {
		return undefined; // multi has no single target, matching the production targetOf read
	}

	public targetsAt(index: number): EntityID[] {
		const set = this._forward.get(index);
		if (set === undefined || set.size === 0) return [];
		const out: EntityID[] = new Array(set.size);
		let i = 0;
		set.forEach((t) => {
			out[i++] = unsafeCast<EntityID>(t);
		});
		return sortIds(out);
	}

	public hasIndex(index: number): boolean {
		return this._store.has(index);
	}

	public forEachCanonicalTargetSet(cb: CanonicalTargetSetFn): void {
		// Canonical source order = ascending index. Canonical target order =
		// ascending id, and an empty set is skipped. This is the
		// one place that ordering + skip-empty lives, `stateHash`,
		// `snapshotRelations`, and `pairsOf` all fold through here, so they can
		// no longer disagree on the empty-set branch (a latent divergence:
		// `snapshotRelations` used to emit a 0-target record).
		const forward = this._forward;
		const sourceCount = forward.size;
		const sources = withCapacity(this._sourceScratch, sourceCount);
		this._sourceScratch = sources;
		let s = 0;
		for (const idx of forward.keys()) sources[s++] = idx;
		sortPrefix(sources, sourceCount);
		for (let i = 0; i < sourceCount; i++) {
			const set = forward.get(sources[i])!;
			if (set.size === 0) continue;
			const targets = withCapacity(this._targetScratch, set.size);
			this._targetScratch = targets;
			let t = 0;
			for (const tgt of set) targets[t++] = tgt;
			sortPrefix(targets, t);
			cb(sources[i], targets, t);
		}
	}

	public forEachCanonicalPair(createId: MakeSourceID, cb: CanonicalPairFn): void {
		this.forEachCanonicalTargetSet((idx, targets, count) => {
			const src = createId(idx);
			for (let t = 0; t < count; t++) cb(src, unsafeCast<EntityID>(targets[t]));
		});
	}

	public rebuildReverse(): void {
		// Multi reverse edges were rebuilt alongside the forward set in
		// `restoreAddTarget`, so there is nothing left to reconstruct.
	}

	public restoreAddTarget(index: number, tgt: EntityID, src: EntityID): void {
		let set = this._forward.get(index);
		if (set === undefined) {
			set = new Set<number>();
			this._forward.set(index, set);
		}
		set.add(tgt as number);
		this._linkReverse(tgt, src);
	}
}

/** Build the right `RelationStore` for a cardinality. The only construction
 * site is `Store.registerRelation`, which resolves the backing sparse store and
 * hands it in so the relation can drive forward and membership rows directly. */
export function createRelationStore(
	exclusive: boolean,
	sparse: SparseComponentDef,
	store: SparseComponentStore,
	onDeleteTarget: OnDeleteTarget,
	marks: TargetMarks
): RelationStore {
	return exclusive
		? new ExclusiveRelationStore(sparse, store, onDeleteTarget, marks)
		: new MultiRelationStore(sparse, store, onDeleteTarget, marks);
}

/** Per-relation snapshot header: `u32 isMulti` (1 = multi, 0 = exclusive, a
 * shape check against the registered relation on restore). */
const RELATION_HEADER_BYTES = 4;
/** Multi source header: `u32 sourceCount`. */
const MULTI_SOURCE_COUNT_BYTES = 4;
/** Per multi source: `u32 sourceIndex` + `u32 targetCount` (the f64 targets
 * follow). */
const MULTI_SOURCE_PREFIX_BYTES = 8;
const F64_BYTES = 8;

/** Serialize the relation side data that does **not** live in the sparse store,
 * i.e. each **multi** relation's forward target sets (`Map<source index,
 * Set<target>>`). Exclusive relations store their target in the backing sparse
 * field, so they ride `snapshotSparseStores` and contribute only a header
 * here. The reverse index is fully derivable (from the sparse store for
 * exclusive, from these sets for multi), so it is never serialized. It is
 * rebuilt by `restoreRelations` + the caller's exclusive-reverse pass.
 *
 * Members are emitted in canonical order (sources ascending by entity index,
 * each source's targets ascending by id) so the bytes are independent of
 * add and remove history, the same byte-level determinism invariant the sparse
 * snapshot holds. Layout (integers little-endian):
 *
 *   u32 relationCount
 *   repeat relationCount times (registration and id order):
 *     u32 isMulti
 *     if multi:
 *       u32 sourceCount
 *       repeat sourceCount times (ascending source index):
 *         u32 sourceIndex
 *         u32 targetCount
 *         f64 × targetCount   (target EntityIDs, ascending) */
export function snapshotRelations(relations: readonly RelationStoreView[]): Uint8Array {
	// Materialize each multi relation's canonical `(source index, targets)` sets
	// once, so the size and write passes read the *same* list rather than folding
	// the canonical traversal twice and risking divergence. The ordering and the
	// empty-set skip both live in `forEachCanonicalTargetSet`,
	// exclusive relations yield nothing (they ride the sparse snapshot), so an
	// exclusive relation contributes only its header here.
	const perRelation: ([number, Uint32Array][] | null)[] = new Array(relations.length);
	let total = 4; // relationCount
	for (let r = 0; r < relations.length; r++) {
		total += RELATION_HEADER_BYTES;
		const rs = relations[r];
		if (rs.exclusive) {
			perRelation[r] = null;
			continue;
		}
		const sets: [number, Uint32Array][] = [];
		rs.forEachCanonicalTargetSet((idx, targets, count) =>
			sets.push([idx, targets.slice(0, count)])
		);
		perRelation[r] = sets;
		total += MULTI_SOURCE_COUNT_BYTES;
		for (let i = 0; i < sets.length; i++) {
			total += MULTI_SOURCE_PREFIX_BYTES + sets[i][1].length * F64_BYTES;
		}
	}

	const bytes = new Uint8Array(total);
	const view = new DataView(bytes.buffer);
	let off = 0;
	view.setUint32(off, relations.length, true);
	off += 4;

	for (let r = 0; r < relations.length; r++) {
		view.setUint32(off, relations[r].exclusive ? 0 : 1, true);
		off += 4;
		const sets = perRelation[r];
		if (sets === null) continue;
		view.setUint32(off, sets.length, true);
		off += 4;
		for (let i = 0; i < sets.length; i++) {
			const idx = sets[i][0];
			const targets = sets[i][1];
			view.setUint32(off, idx, true);
			off += 4;
			view.setUint32(off, targets.length, true);
			off += 4;
			for (let t = 0; t < targets.length; t++) {
				view.setFloat64(off, targets[t], true);
				off += F64_BYTES;
			}
		}
	}

	return bytes;
}

/** Read-only validation of a `snapshotRelations` buffer against the live
 * relations. Throws `SparseRestoreError` on any shape mismatch (relation count, an
 * exclusive or multi flag that disagrees with the registered relation, a multi
 * source index past `MAX_INDEX`, a malformed target, or a truncated or over-long
 * buffer). A malformed target matters because `getEntityIndex` would mask it
 * onto an unrelated live slot. */
export function assertRelations(relations: readonly RelationStoreView[], bytes: Uint8Array): void {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const end = bytes.byteLength;
	let off = 0;
	const need = (n: number): void => {
		if (off + n > end) {
			throw new SparseRestoreError(
				`relation snapshot truncated: need ${n} more bytes at offset ${off}, have ${end - off}`
			);
		}
	};
	const u32 = (): number => {
		need(4);
		const v = view.getUint32(off, true);
		off += 4;
		return v;
	};

	const relationCount = u32();
	if (relationCount !== relations.length) {
		throw new SparseRestoreError(
			`relation count mismatch: snapshot=${relationCount}, registered=${relations.length}`
		);
	}
	for (let r = 0; r < relations.length; r++) {
		const { exclusive } = relations[r];
		const isMulti = u32();
		if ((isMulti === 1) === exclusive) {
			throw new SparseRestoreError(
				`relation ${r} cardinality mismatch: snapshot ${isMulti ? "multi" : "exclusive"}, registered ${exclusive ? "exclusive" : "multi"}`
			);
		}
		if (exclusive) continue;
		const sourceCount = u32();
		for (let s = 0; s < sourceCount; s++) {
			const idx = u32();
			if (idx > MAX_INDEX) {
				throw new SparseRestoreError(
					`relation ${r} source index ${idx} exceeds MAX_INDEX (${MAX_INDEX})`
				);
			}
			const targetCount = u32();
			need(targetCount * F64_BYTES);
			for (let t = 0; t < targetCount; t++) {
				const tgt = view.getFloat64(off, true);
				off += F64_BYTES;
				if (!Number.isInteger(tgt) || tgt < 0 || tgt > MAX_ENTITY_ID) {
					throw new SparseRestoreError(
						`relation ${r} target ${tgt} is not a well-formed packed EntityID (expected an integer in [0, ${MAX_ENTITY_ID}])`
					);
				}
			}
		}
	}
	if (off !== end) {
		throw new SparseRestoreError(
			`relation snapshot has ${end - off} trailing bytes after the last relation (not a canonical encoding)`
		);
	}
}

/** Rebuild every relation's side indices from a `snapshotRelations` buffer and
 * the already-restored sparse stores. Each relation's indices are reset first
 * (idempotent into a dirty world), then:
 *
 *  - **multi**, forward target sets and their reverse edges are rebuilt from
 *    `bytes` (the sets aren't in the sparse store, so the bytes are the only
 *    source). `createId` maps a source entity index to its full `EntityID`
 *    (generation from the live slot) so reverse edges key correctly.
 *  - **exclusive**, only the reset happens here. The reverse index is rebuilt
 *    by the caller from the backing sparse store (which already round-tripped
 *    through `restoreSparseStores`), since this function can't read it.
 *
 * Trusts `bytes`. Run `assertRelations` first on bytes from outside. */
export function restoreRelations(
	relations: readonly RelationStoreView[],
	bytes: Uint8Array,
	createId: (index: number) => EntityID
): void {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let off = 4;
	for (let r = 0; r < relations.length; r++) {
		const rs = relations[r];
		rs.resetIndices();
		off += RELATION_HEADER_BYTES;
		if (rs.exclusive) continue;
		const sourceCount = view.getUint32(off, true);
		off += MULTI_SOURCE_COUNT_BYTES;
		for (let s = 0; s < sourceCount; s++) {
			const idx = view.getUint32(off, true);
			const targetCount = view.getUint32(off + 4, true);
			off += MULTI_SOURCE_PREFIX_BYTES;
			const src = createId(idx);
			for (let t = 0; t < targetCount; t++) {
				rs.restoreAddTarget(idx, unsafeCast<EntityID>(view.getFloat64(off, true)), src);
				off += F64_BYTES;
			}
		}
	}
}
