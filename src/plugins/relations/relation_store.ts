/***
 * The storage of one relation: its links, both ways.
 *
 * The relation service owns one store for each relation and drives it. An
 * exclusive relation keeps the target of a source in a field of a sparse
 * component. A multi relation keeps a tag there, and a map from the slot of a
 * source to its set of targets here. Both keep a map from a target to its set
 * of sources. The codec for snapshots is at the end of the file.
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
import { DEV } from "../../dev_flag";
import { LinkSets, listOf } from "./link_sets";
import { sortIds, sortPrefix, withCapacity } from "../../core/ecs/utils/arrays";

const EMPTY_TAG_VALUES: Readonly<Record<string, number>> = Object.freeze({});

// contract: RELATION-8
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

export abstract class RelationStore implements RelationStoreView {
	public readonly exclusive: boolean;
	public readonly sparse: SparseComponentDef;
	public readonly onDeleteTarget: OnDeleteTarget;
	protected readonly _store: SparseComponentStore;
	// contract: RELATION-2
	private readonly _reverse = new LinkSets();
	private readonly _marks: TargetMarks | null;

	constructor(
		exclusive: boolean,
		sparse: SparseComponentDef,
		store: SparseComponentStore,
		onDeleteTarget: OnDeleteTarget,
		marks: TargetMarks
	) {
		// contract: RELATION-8
		this._marks = onDeleteTarget === "keep" ? null : marks;
		this.exclusive = exclusive;
		this.sparse = sparse;
		this._store = store;
		this.onDeleteTarget = onDeleteTarget;
	}

	// contract: HASH-10
	public get stateTick(): number {
		return this._store.stateTick;
	}

	// contract: QUERY-18
	public walkNeeds(id: EntityID): boolean {
		if (this.onDeleteTarget !== "clear" || this._store.walkDepth === 0) return false;
		const single = (source: EntityID) => this.targetsAt(getEntityIndex(source)).length === 1;
		return this.sourcesOf(id).some(single);
	}

	protected _linkReverse(tgt: EntityID, src: EntityID): void {
		// contract: RELATION-8
		if (this._reverse.add(tgt as number, src as number)) this._mark(tgt as number);
	}

	private _mark(tgt: number): void {
		if (this._marks !== null) this._marks.set(getEntityIndex(unsafeCast<EntityID>(tgt)));
	}

	protected _unlinkReverse(tgt: StoredEntity, src: EntityID): void {
		this._reverse.delete(tgt as number, src as number);
	}

	// contract: RELATION-1
	public clearTarget(tgt: EntityID): void {
		const set = this._reverse.drop(tgt as number);
		if (set.size === 1) {
			for (const src of set) this._dropForward(getEntityIndex(unsafeCast<EntityID>(src)), tgt);
			return;
		}
		const sources = sortIds(Array.from(set) as EntityID[]);
		for (let i = 0; i < sources.length; i++) this._dropForward(getEntityIndex(sources[i]), tgt);
	}

	// contract: RELATION-9
	public dropDeadTargets(isAlive: (id: EntityID) => boolean): void {
		if (this._marks === null) return;
		for (const tgt of this._reverse.keys()) {
			const id = unsafeCast<EntityID>(tgt);
			if (!isAlive(id)) this.clearTarget(id);
		}
	}

	// contract: RELATION-10
	public pruneDeadReverse(isAlive: (id: EntityID) => boolean): number {
		let dropped = 0;
		for (const tgt of this._reverse.keys()) {
			if (!isAlive(unsafeCast<EntityID>(tgt))) {
				this._reverse.drop(tgt);
				dropped++;
			}
		}
		return dropped;
	}

	public sourcesOf(tgt: StoredEntity): EntityID[] {
		const set = this._reverse.of(tgt as number);
		if (set.size === 0) return [];
		const out: EntityID[] = new Array(set.size);
		let i = 0;
		set.forEach((s) => {
			out[i++] = unsafeCast<EntityID>(s);
		});
		// contract: RELATION-5
		return sortIds(out);
	}

	// contract: RELATION-5
	public forEachSource(tgt: StoredEntity, cb: (src: EntityID) => void): void {
		const set = this._reverse.of(tgt as number);
		if (set.size === 0) return;
		// contract: RELATION-6
		let left = set.size;
		for (const src of set) {
			cb(unsafeCast<EntityID>(src));
			if (--left === 0) return;
		}
	}

	// contract: RELATION-5
	public sourceOrder(): SourceOrder[] {
		const out: SourceOrder[] = [];
		for (const [target, set] of this._reverse.entries())
			if (set.size > 1) out.push({ target, ids: listOf(set) });
		return out.sort((a, b) => a.target - b.target);
	}

	// contract: RELATION-5
	public applySourceOrder(orders: readonly SourceOrder[]): void {
		for (const { target, ids } of orders) {
			const set = this._reverse.of(target);
			const ordered = new Set<number>(ids);
			if (set.size === 0 || ordered.size !== set.size) continue;
			if (ids.every((id) => set.has(id))) this._reverse.order(target, ordered);
		}
	}

	// contract: RELATION-12
	public resetIndices(): void {
		this._reverse.clear();
		this._resetForward();
	}

	// contract: RESTORE-19
	public startRecord(): void {
		this._reverse.startRecord();
	}

	public endRecord(): void {
		this._reverse.endRecord();
	}

	// contract: RESTORE-19, RELATION-8
	public undoRecord(): void {
		this._reverse.undo((tgt) => this._mark(tgt));
	}

	protected abstract _resetForward(): void;

	protected abstract _dropForward(index: number, tgt: EntityID): void;

	public abstract link(src: EntityID, tgt: EntityID): void;

	public abstract unlink(src: EntityID, tgt?: StoredEntity): void;

	public abstract purgeSource(src: EntityID): void;

	public abstract singleTargetAt(index: number): EntityID | undefined;

	public abstract targetsAt(index: number): EntityID[];

	public abstract hasIndex(index: number): boolean;

	public abstract forEachCanonicalTargetSet(cb: CanonicalTargetSetFn): void;

	public abstract forEachCanonicalPair(createId: MakeSourceID, cb: CanonicalPairFn): void;

	public abstract rebuildReverse(createId: MakeSourceID): void;

	public abstract restoreAddTarget(index: number, tgt: EntityID, src: EntityID): void;
}

class ExclusiveRelationStore extends RelationStore {
	constructor(
		sparse: SparseComponentDef,
		store: SparseComponentStore,
		policy: OnDeleteTarget,
		marks: TargetMarks
	) {
		super(true, sparse, store, policy, marks);
	}

	// contract: RELATION-1
	protected _dropForward(index: number): void {
		this._store.remove(index);
	}

	protected _resetForward(): void {}

	// contract: RELATION-1
	public link(src: EntityID, tgt: EntityID): void {
		const idx = getEntityIndex(src);
		const prev = this._store.getField(idx, 0);
		if (prev !== undefined) {
			if (prev === (tgt as number)) return;
			this._unlinkReverse(unsafeCast<EntityID>(prev), src);
		}
		this._store.setRow(idx, { [RELATION_TARGET_FIELD]: tgt as number });
		this._linkReverse(tgt, src);
	}

	// contract: RELATION-1
	public unlink(src: EntityID, tgt?: StoredEntity): void {
		const idx = getEntityIndex(src);
		const cur = this._store.getField(idx, 0);
		if (cur === undefined) return;
		if (tgt !== undefined && cur !== (tgt as number)) return;
		if (DEV) this._store.assertMayLeave(idx);
		this._unlinkReverse(unsafeCast<EntityID>(cur), src);
		this._store.remove(idx);
	}

	// contract: RELATION-1, ENTITY-11
	public purgeSource(src: EntityID): void {
		const idx = getEntityIndex(src);
		const cur = this._store.getField(idx, 0);
		if (cur !== undefined) this._unlinkReverse(unsafeCast<EntityID>(cur), src);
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

	// contract: RELATION-3
	public forEachCanonicalTargetSet(_cb: CanonicalTargetSetFn): void {}

	// contract: RELATION-4
	public forEachCanonicalPair(createId: MakeSourceID, cb: CanonicalPairFn): void {
		const idxs = this._store.canonicalIndices();
		for (let i = 0; i < idxs.length; i++) {
			const idx = idxs[i];
			cb(createId(idx), unsafeCast<EntityID>(this._store.getField(idx, 0)!));
		}
	}

	// contract: RELATION-12
	public rebuildReverse(createId: MakeSourceID): void {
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

class MultiRelationStore extends RelationStore {
	// contract: RELATION-3
	private readonly _forward = new LinkSets();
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

	// contract: RELATION-1
	protected _dropForward(index: number, tgt: EntityID): void {
		this._store.touch();
		if (this._forward.delete(index, tgt as number)) this._store.remove(index);
	}

	protected _resetForward(): void {
		this._store.touch();
		this._forward.clear();
	}

	public override startRecord(): void {
		super.startRecord();
		this._forward.startRecord();
	}

	public override endRecord(): void {
		super.endRecord();
		this._forward.endRecord();
	}

	public override undoRecord(): void {
		super.undoRecord();
		this._forward.undo();
	}

	// contract: RELATION-1
	public link(src: EntityID, tgt: EntityID): void {
		const idx = getEntityIndex(src);
		this._store.touch();
		if (this._forward.add(idx, tgt as number)) this._store.setRow(idx, EMPTY_TAG_VALUES);
		this._linkReverse(tgt, src);
	}

	// contract: RELATION-1
	public unlink(src: EntityID, tgt?: StoredEntity): void {
		const idx = getEntityIndex(src);
		const set = this._forward.of(idx);
		if (set.size === 0) return;
		if (tgt === undefined) {
			if (DEV) this._store.assertMayLeave(idx);
			this._forward.drop(idx);
			set.forEach((t) => this._unlinkReverse(unsafeCast<EntityID>(t), src));
			this._store.remove(idx);
			return;
		}
		if (!set.has(tgt as number)) return;
		if (DEV && set.size === 1) this._store.assertMayLeave(idx);
		this._store.touch();
		const emptied = this._forward.delete(idx, tgt as number);
		this._unlinkReverse(tgt, src);
		if (emptied) this._store.remove(idx);
	}

	// contract: RELATION-1
	public purgeSource(src: EntityID): void {
		const idx = getEntityIndex(src);
		const set = this._forward.drop(idx);
		if (set.size === 0) return;
		this._store.touch();
		set.forEach((t) => this._unlinkReverse(unsafeCast<EntityID>(t), src));
	}

	public singleTargetAt(): EntityID | undefined {
		return undefined;
	}

	public targetsAt(index: number): EntityID[] {
		const set = this._forward.of(index);
		if (set.size === 0) return [];
		const out: EntityID[] = new Array(set.size);
		let i = 0;
		set.forEach((t) => {
			out[i++] = unsafeCast<EntityID>(t);
		});
		// contract: RELATION-5
		return sortIds(out);
	}

	public hasIndex(index: number): boolean {
		return this._store.has(index);
	}

	// contract: RELATION-4
	public forEachCanonicalTargetSet(cb: CanonicalTargetSetFn): void {
		const forward = this._forward;
		const sourceCount = forward.size;
		const sources = withCapacity(this._sourceScratch, sourceCount);
		this._sourceScratch = sources;
		let s = 0;
		for (const idx of forward.keys()) sources[s++] = idx;
		sortPrefix(sources, sourceCount);
		for (let i = 0; i < sourceCount; i++) {
			const set = forward.of(sources[i]);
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

	public rebuildReverse(): void {}

	// contract: RELATION-12
	public restoreAddTarget(index: number, tgt: EntityID, src: EntityID): void {
		this._store.touch();
		this._forward.add(index, tgt as number);
		this._linkReverse(tgt, src);
	}
}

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

const RELATION_HEADER_BYTES = 4;
const MULTI_SOURCE_COUNT_BYTES = 4;
const MULTI_SOURCE_PREFIX_BYTES = 8;
const F64_BYTES = 8;

// contract: RELATION-3
export function snapshotRelations(relations: readonly RelationStoreView[]): Uint8Array {
	const perRelation: ([number, Uint32Array][] | null)[] = new Array(relations.length);
	let total = 4;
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

// contract: RELATION-11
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

// contract: RELATION-11, RELATION-12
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
