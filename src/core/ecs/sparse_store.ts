/***
 * Sparse storage class, out-of-identity, id-indexed components (flecs
 * `DontFragment`, Bevy sparse-set storage).
 *
 * A sparse component's membership and data live in an engine-managed sparse
 * set keyed by entity index, outside the 128-bit archetype mask. Add,
 * remove, has, get and set touch no archetype graph: no transition, no row
 * copy, and no bitmask identity bit consumed, so sparse components do **not**
 * count against `STORE_DESCRIPTOR_COMPONENT_LIMIT`. This is the substrate of the
 * relations work. Membership must leave the identity (not only the data): our
 * `moveEntityFrom` copies the whole payload row on every transition, so
 * in-identity churn cost scales with payload width while out-of-identity churn
 * is flat.
 *
 * The data is **id-indexed**: each field is one typed array of the field's
 * declared type, and the value for an entity sits at the entity's index. A
 * read by id is therefore one load, with no archetype and no row to resolve
 * first, which is the fast path that the packed archetype layout cannot give.
 * A dense component keeps its values packed for the column loop. A sparse
 * component keeps its values addressable for the lookup. A component chooses
 * one side at registration.
 *
 * Membership is a sparse set beside the columns: `_dense` lists the member
 * indices, and `_pos` maps an index to its position in that list, or `-1`. A
 * remove is a swap-remove in `_dense`, and the data at the index stays where
 * it is until the next add overwrites it. Because the store is keyed by entity
 * index, not by archetype row, a dense neighbour's swap-remove never disturbs
 * sparse data. Only entity destruction does, via `Store`'s purge hook.
 *
 * The columns grow by doubling to fit the highest member index, so the memory
 * of one store is proportional to the highest entity index that ever held the
 * component, and not to the number of members. That is the cost of the
 * one-load read, and it is the same cost an id-indexed engine pays for every
 * component. The columns live on the heap. The snapshot below carries the
 * members and their values, so the sparse half of a world stays a separate
 * byte section from the dense arena.
 *
 * Refs and cursors read a sparse store through the same shared prototype as
 * the dense accessors (ref.ts): `accCols` holds the columns at the global ids
 * of their field names, and the store refills it in place when it grows, so a
 * cursor made before a grow keeps reading the live columns.
 *
 * Deterministic snapshot and state-hash coverage, hashing and serializing in
 * canonical entity-index order, is in place (`canonicalIndices`,
 * `snapshotSparseStores` and `restoreSparseStores` below).
 ***/

import { Brand, type AnyTypedArray, type TypedArrayTag } from "../../type_primitives";
import { FNV1A_OFFSET_BASIS, fnv1aStep } from "../store/state_hash";
import { TYPE_TAG, TYPED_ARRAY_TAG_TO_TYPE_TAG } from "../store/descriptor";
import { DEV } from "../../dev_flag";
import { enterValues, leaveValues } from "./value_read";
import { MAX_INDEX, type EntityID } from "./entity";
import { fieldGids, NO_COLUMN, valuesAfterThrow, type AccessorColumns } from "./ref";
import { readElemOf, writeElem } from "./row_kinds";
// Declared two directories up, so the snapshot plugin's own rollup graph
// can bind to the same class this module throws instead of copying it.
import { SparseRestoreError } from "../restore_errors";
import { keepPrefix, putPrefix } from "./saved_state";
import { INSERTION_SORT_LIMIT, sortPrefix, withCapacity } from "./utils/arrays";

export { SparseRestoreError };

/** Position of a store in `Store`'s `sparseStores`. The `id` of the handle is
 * this plus `SPARSE_ID_BASE`, so it is past the archetype mask, which is the
 * mechanism by which sparse components escape the 128-bit identity cap. */
export type SparseComponentID = Brand<number, "sparse_component_id">;

export type { SparseComponentDef } from "./component";

/** The typed-array class of each column type. */
const COLUMN_CLASS: Record<TypedArrayTag, new (n: number) => AnyTypedArray> = {
	f64: Float64Array,
	f32: Float32Array,
	i32: Int32Array,
	u32: Uint32Array,
	i16: Int16Array,
	u16: Uint16Array,
	i8: Int8Array,
	u8: Uint8Array
};

/** The index capacity a store starts with. Small, because most sparse
 * components hold few members. The columns double as the highest member
 * index grows. */
const INITIAL_CAPACITY = 64;

/** The largest index capacity a store can reach: every entity index fits. */
const CAPACITY_LIMIT = MAX_INDEX + 1;

const CANONICAL_SCAN_RATIO = 8;

const NO_INDICES = new Uint32Array(0);

const EMPTY_ROW: readonly number[] = Object.freeze([]);

/** What `SparseComponentStore.saveMembers` copies. */
export interface SavedMembers {
	cap: number;
	size: number;
	pos: Int32Array;
	dense: Uint32Array;
	readonly cols: AnyTypedArray[];
	ticks: Uint32Array | null;
	/** `changedTick`, `drainTick` and `lastDrainRun`. */
	marks: [number, number, number];
	left: EntityID[];
}

/** One sparse component's membership + data. Pure data structure, the `Store`
 * owns liveness checks and dev-mode error throwing. This class only knows
 * entity indices and field values. */
export class SparseComponentStore {
	public readonly fieldNames: string[];
	public readonly fieldTypes: TypedArrayTag[];
	public readonly fieldIndex: Record<string, number>;
	/** The columns a ref or cursor reads through (ref.ts): the field columns at
	 * the global ids of their names, `NO_COLUMN` elsewhere. Refilled in place
	 * on every grow, so its identity is stable for the life of the store. */
	public readonly accCols: AccessorColumns;

	/** One column for each field, indexed by entity index. All of one length,
	 * `_cap`. Replaced together on a grow. */
	private _cols: AnyTypedArray[];
	/** The numeric type tag of each field, for the kind-split element writes. */
	private readonly _kinds: Uint8Array;
	/** True when every field is `f64`: the value writes then take one inline
	 * loop whose site sees `Float64Array` alone. */
	private readonly _allF64: boolean;
	/** The global name id of each field, in schema order. */
	private readonly _gids: Int32Array;
	/** One row of values, read before the call that takes them changes a row. */
	private readonly _staged: Float64Array;
	/** The index capacity of `_cols` and `_pos`. */
	private _cap: number;
	/** Entity index → position in `_dense`, or `-1` when not a member. */
	private _pos: Int32Array;
	/** The member indices, valid in `[0, _size)`. */
	private _dense: Uint32Array;
	private _size = 0;
	private _canonical: Uint32Array = NO_INDICES;
	/** The row ticks, one for each entity index, or `null` until `trackTicks`.
	 * The row grain of change detection for a sparse component: `setField`, a
	 * mutable cursor's `at`, an overwrite and an enable stamp the member's entry,
	 * and a join zeroes it, because an add is structural. Grows with the columns.
	 * A scheduling artifact: not in the snapshot or the hash. */
	public ticks: Uint32Array | null = null;
	/** The change tick of the last stamp on any member: the gate an entity-level
	 * onSet drain reads before it walks the members. */
	public changedTick = 0;
	/** The change tick below which every record was drained. See
	 * `Store.drainSparseSet`. */
	public drainTick = 0;
	/** The `run` of the last `Store.drainSparseSet`. A second drain at the same
	 * run returns the first one's array, so several consumers of the change
	 * feed share one drain instead of taking the members away from each
	 * other. */
	public lastDrainRun = 0;
	/** An entity-level onSet observes the component, so `left` is drained. */
	public trackDirty = false;
	/** The entities that left with a record that no drain has read. A join zeroes
	 * the tick, so the record of a member that comes back lives here. */
	public readonly left: EntityID[] = [];

	constructor(fieldNames: string[], fieldTypes: TypedArrayTag[]) {
		this.fieldNames = fieldNames;
		this.fieldTypes = fieldTypes;
		const fieldIndex: Record<string, number> = Object.create(null);
		for (let i = 0; i < fieldNames.length; i++) fieldIndex[fieldNames[i]] = i;
		this.fieldIndex = fieldIndex;
		const n = fieldNames.length;
		const kinds = new Uint8Array(n);
		let allF64 = true;
		for (let i = 0; i < n; i++) {
			kinds[i] = TYPED_ARRAY_TAG_TO_TYPE_TAG[fieldTypes[i]];
			if (kinds[i] !== TYPE_TAG.f64) allF64 = false;
		}
		this._kinds = kinds;
		this._allF64 = allF64;
		this._staged = new Float64Array(n);
		this._gids = fieldGids(fieldNames, fieldTypes);
		let maxGid = -1;
		for (let i = 0; i < n; i++) if (this._gids[i] > maxGid) maxGid = this._gids[i];
		this.accCols = new Array<AnyTypedArray>(maxGid + 1).fill(NO_COLUMN);
		this._cap = INITIAL_CAPACITY;
		this._cols = new Array<AnyTypedArray>(n);
		for (let i = 0; i < n; i++) {
			const col = new COLUMN_CLASS[fieldTypes[i]](INITIAL_CAPACITY);
			this._cols[i] = col;
			this.accCols[this._gids[i]] = col;
		}
		this._pos = new Int32Array(INITIAL_CAPACITY).fill(-1);
		this._dense = new Uint32Array(INITIAL_CAPACITY);
	}

	/** Number of entities holding this sparse component. */
	public get size(): number {
		return this._size;
	}

	/** Live entity indices that hold this component, as a view over the member
	 * list at the time of the call (iteration order is insertion and swap order.
	 * Not canonical). The view has a fixed length: a later add or remove is not
	 * visible through it, and a remove moves the last member into the hole. For
	 * a walk that must see its own mutations, loop `size` with `indexAt`, as the
	 * query driver does. For the determinism surface use `canonicalIndices`. */
	public get indices(): Uint32Array {
		return this._dense.subarray(0, this._size);
	}

	/** The member list, valid in `[0, size)`. The live array: a grow replaces
	 * it. For a loop that makes no call, and so cannot grow the store. */
	public get members(): Uint32Array {
		return this._dense;
	}

	/** Entity index → member position, or `-1`. The live array, as `members`. */
	public get positions(): Int32Array {
		return this._pos;
	}

	/** The member index at position `i` of the member list, `0 <= i < size`.
	 * Reads the live list, so a walk over `size` sees a swap-remove and an
	 * append made during the walk, exactly as a walk over a shrinking array
	 * did. */
	public indexAt(i: number): number {
		return this._dense[i];
	}

	/** Live entity indices in **canonical** (ascending) order, the determinism
	 * ordering for `stateHash`, snapshot and restore. The native
	 * `indices` order is insertion and swap order and would make two worlds with
	 * identical contents reached by different add and remove histories diverge, so
	 * the cold determinism paths sort here. Sorts on each call, so never call it
	 * on the hot query path. The result is scratch, and the next call reuses it. */
	public canonicalIndices(): Uint32Array {
		const size = this._size;
		const out = withCapacity(this._canonical, size);
		this._canonical = out;
		if (size > INSERTION_SORT_LIMIT && this._cap <= size * CANONICAL_SCAN_RATIO) {
			const pos = this._pos;
			for (let i = 0, n = 0; n < size; i++) if (pos[i] >= 0) out[n++] = i;
			return out.subarray(0, size);
		}
		for (let i = 0; i < size; i++) out[i] = this._dense[i];
		sortPrefix(out, size);
		return out.subarray(0, size);
	}

	/** The field-value row for `index` (length = field count, `[]` for a tag),
	 * or `undefined` if `index` isn't a member. A copy, read out of the columns
	 * for the determinism paths (`stateHash`, snapshot). Mutate via `setField`. */
	public getRow(index: number): readonly number[] | undefined {
		if (!(this._pos[index] >= 0)) return undefined;
		const n = this._cols.length;
		if (n === 0) return EMPTY_ROW;
		const row = new Array<number>(n);
		for (let f = 0; f < n; f++) row[f] = this._cols[f][index];
		return row;
	}

	/** Drop all membership + data. Restore path only, `restoreSparseStores`
	 * repopulates a cleared store from snapshot bytes. */
	public clear(): void {
		this._pos.fill(-1);
		this._size = 0;
	}

	/** Insert the positional field-value `row` for `index`. Restore path only.
	 * It bypasses the name→index mapping `setRow` does, because snapshot bytes
	 * are already positional. Each value converts to its field's type. */
	public setRawRow(index: number, row: readonly number[]): void {
		this._join(index);
		const cols = this._cols;
		const kinds = this._kinds;
		for (let f = 0; f < cols.length; f++) writeElem(kinds[f], cols[f], index, row[f]);
	}

	public has(index: number): boolean {
		// An index past the capacity reads `undefined`, and the compare is false.
		return this._pos[index] >= 0;
	}

	/** Insert or overwrite the row for `index`, building it from `values`.
	 * Fields absent from `values` default to 0. A tag stores nothing. Each
	 * value converts to its field's type, as a typed array converts it. */
	public setRow(index: number, values: Record<string, number | undefined>): void {
		// A value can read the row that this writes, or throw.
		if (this._pos[index] >= 0 && this.fieldNames.length > 1) {
			this.stageValues(values);
			this.commitStaged(index);
			return;
		}
		if (index >= this._cap) this._growToFit(index);
		try {
			if (DEV) enterValues();
			this._writeValues(index, values);
			if (DEV) leaveValues();
		} catch (error) {
			if (DEV) leaveValues();
			this._writeValues(index, valuesAfterThrow(values, error));
		}
		this._join(index);
	}

	private _writeValues(index: number, values: Record<string, number | undefined>): void {
		const names = this.fieldNames;
		const cols = this._cols;
		if (this._allF64) {
			for (let f = 0; f < names.length; f++) {
				(cols[f] as Float64Array)[index] = values[names[f]] ?? 0;
			}
			return;
		}
		const kinds = this._kinds;
		for (let f = 0; f < names.length; f++)
			writeElem(kinds[f], cols[f], index, values[names[f]] ?? 0);
	}

	/** Read the fields of `values` for `commitStaged`. */
	public stageValues(values: Readonly<Record<string, number | undefined>>): void {
		const names = this.fieldNames;
		try {
			if (DEV) enterValues();
			for (let f = 0; f < names.length; f++) this._staged[f] = values[names[f]] ?? 0;
			if (DEV) leaveValues();
		} catch (error) {
			if (DEV) leaveValues();
			this.stageValues(valuesAfterThrow(values, error));
		}
	}

	public stageRow(row: readonly number[]): void {
		for (let f = 0; f < row.length; f++) this._staged[f] = row[f];
	}

	public stageField(fieldIdx: number, value: number): void {
		this._staged[fieldIdx] = value;
	}

	public commitStaged(index: number): void {
		this.setRowFrom(index, this._staged, 0);
	}

	/** Insert or overwrite the row for `index` with the values of `source` from `at` on. */
	public setRowFrom(index: number, source: Float64Array, at: number): void {
		this._join(index);
		const cols = this._cols;
		if (this._allF64) {
			for (let f = 0; f < cols.length; f++) (cols[f] as Float64Array)[index] = source[at + f];
			return;
		}
		const kinds = this._kinds;
		for (let f = 0; f < cols.length; f++) writeElem(kinds[f], cols[f], index, source[at + f]);
	}

	/** Drop `index`'s membership. Returns whether it was present. The data at
	 * the index stays until the next add overwrites it. */
	public remove(index: number): boolean {
		const p = this._pos[index];
		if (!(p >= 0)) return false;
		const last = --this._size;
		const moved = this._dense[last];
		this._dense[p] = moved;
		this._pos[moved] = p;
		this._pos[index] = -1;
		return true;
	}

	/** `remove` for an entity that lives on. */
	public removeFrom(index: number, id: EntityID): void {
		if (this.trackDirty && this.has(index) && this.ticks![index] > this.drainTick)
			this.left.push(id);
		this.remove(index);
	}

	/** Read one field, or `undefined` if `index` doesn't hold this component. */
	public getField(index: number, fieldIdx: number): number | undefined {
		if (!(this._pos[index] >= 0)) return undefined;
		return this._cols[fieldIdx][index];
	}

	// One access site for each column type. A shared site makes V8 box each value.
	public memberField(index: number, fieldIdx: number): number {
		return readElemOf(this._cols[fieldIdx], index);
	}

	/** Write one field, and stamp the row tick with `tick` when the store keeps
	 * one. Returns `false` (no-op) if `index` isn't a member. */
	public setField(index: number, fieldIdx: number, value: number, tick: number): boolean {
		if (!(this._pos[index] >= 0)) return false;
		writeElem(this._kinds[fieldIdx], this._cols[fieldIdx], index, value);
		const t = this.ticks;
		if (t !== null) {
			t[index] = tick;
			this.changedTick = tick;
		}
		return true;
	}

	/** Keep a row tick for each entity index. Idempotent, never undone. */
	public trackTicks(): void {
		if (this.ticks === null) this.ticks = new Uint32Array(this._cap);
	}

	/** Record a write to `index`, if it is a member. */
	public stampMember(index: number, tick: number): void {
		const t = this.ticks;
		if (t === null || !(this._pos[index] >= 0)) return;
		t[index] = tick;
		this.changedTick = tick;
	}

	/** Record an add over the value of `index`. A tag has no value to replace. */
	public stampOverwrite(index: number, tick: number): void {
		if (this._cols.length !== 0) this.stampMember(index, tick);
	}

	/** Record a write to every member. */
	public stampMembers(tick: number): void {
		const t = this.ticks;
		if (t === null || this._size === 0) return;
		for (let i = 0; i < this._size; i++) t[this._dense[i]] = tick;
		this.changedTick = tick;
	}

	/** Forget every record. A restore replaces the members and their values,
	 * so a tick that survived it would name a write that never happened. */
	public resetTicks(): void {
		if (this.ticks !== null) this.ticks.fill(0);
		this.changedTick = 0;
		this.left.length = 0;
	}

	/** Mark every member as written at `tick`, and as already drained, so
	 * `sparseChanged` sees a restore and an onSet observer does not. */
	public stampRestored(tick: number): void {
		this.resetTicks();
		this.stampMembers(tick);
		this.changedTick = tick;
		this.drainTick = tick;
	}

	/** Trusts `order` to name each member once. */
	public orderMembers(order: ArrayLike<number>): void {
		for (let i = 0; i < order.length; i++) {
			this._dense[i] = order[i];
			this._pos[order[i]] = i;
		}
	}

	public saveMembers(into?: SavedMembers): SavedMembers {
		const cap = this._cap;
		const save: SavedMembers = into ?? {
			cap: 0,
			size: 0,
			pos: this._pos,
			dense: this._dense,
			cols: [],
			ticks: null,
			marks: [0, 0, 0],
			left: []
		};
		save.cap = cap;
		save.size = this._size;
		save.pos = keepPrefix(into?.pos, this._pos, cap);
		save.dense = keepPrefix(into?.dense, this._dense, this._size);
		for (let f = 0; f < this._cols.length; f++)
			save.cols[f] = keepPrefix(save.cols[f], this._cols[f], cap);
		save.ticks = this.ticks === null ? null : keepPrefix(save.ticks ?? undefined, this.ticks, cap);
		save.marks = [this.changedTick, this.drainTick, this.lastDrainRun];
		save.left = this.left.slice();
		return save;
	}

	/** `undefined` empties a store that did not exist at the save. */
	public loadMembers(save: SavedMembers | undefined): void {
		this.clear();
		if (save === undefined) return this.resetTicks();
		const cap = save.cap;
		putPrefix(this._pos, save.pos, cap);
		putPrefix(this._dense, save.dense, save.size);
		for (let f = 0; f < this._cols.length; f++) putPrefix(this._cols[f], save.cols[f], cap);
		this._size = save.size;
		if (this.ticks !== null) {
			this.ticks.fill(0);
			if (save.ticks !== null) putPrefix(this.ticks, save.ticks, cap);
		}
		[this.changedTick, this.drainTick, this.lastDrainRun] = save.marks;
		this.left.length = 0;
		for (const id of save.left) this.left.push(id);
	}

	/** Make `index` a member, growing the columns to fit it. No-op for a
	 * member. */
	private _join(index: number): void {
		if (index >= this._cap) this._growToFit(index);
		if (this._pos[index] >= 0) return;
		// A join is structural, and the slot may hold the tick of a member that
		// left. Zero it, so the new member is not reported for a write it never had.
		if (this.ticks !== null) this.ticks[index] = 0;
		if (this._size === this._dense.length) {
			const next = new Uint32Array(this._dense.length * 2);
			next.set(this._dense);
			this._dense = next;
		}
		this._pos[index] = this._size;
		this._dense[this._size++] = index;
	}

	/** Double the index capacity until `index` fits, and move every column and
	 * the position map across. The accessor column array is refilled in place,
	 * so a held cursor keeps reading the live columns. */
	private _growToFit(index: number): void {
		let cap = this._cap;
		while (cap <= index) cap *= 2;
		if (cap > CAPACITY_LIMIT) cap = CAPACITY_LIMIT;
		const cols = this._cols;
		for (let f = 0; f < cols.length; f++) {
			const next = new COLUMN_CLASS[this.fieldTypes[f]](cap);
			next.set(cols[f] as never);
			cols[f] = next;
			this.accCols[this._gids[f]] = next;
		}
		const pos = new Int32Array(cap).fill(-1);
		pos.set(this._pos);
		this._pos = pos;
		if (this.ticks !== null) {
			const ticks = new Uint32Array(cap);
			ticks.set(this.ticks);
			this.ticks = ticks;
		}
		this._cap = cap;
	}
}

/** Per-store snapshot header: `u32 fieldCount` + `u32 schemaHash` +
 * `u32 memberCount`. */
const SPARSE_STORE_HEADER_BYTES = 12;
/** Per-member fixed cost: `u32 entityIndex` (the f64 fields follow). */
const SPARSE_MEMBER_INDEX_BYTES = 4;
const F64_BYTES = 8;

/** FNV-1a 32-bit fingerprint of a store's field schema, every `name:type`
 * pair, in registration order, with separators so neither the name-to-type split
 * nor the field boundary is ambiguous. Folded into the snapshot header so
 * `restoreSparseStores` can reject a buffer whose store *shapes* match
 * field-for-field but whose field **identity** doesn't, the case that lets an
 * exclusive relation's `{target:f64}` backing (byte-identical to any user
 * single-`f64` component) load into the wrong slot when relations and user
 * sparse components are registered in a different interleaving between the
 * snapshot and restore worlds. Field count is already in the header, so
 * the fingerprint exists to catch a same-shape store with a different identity. */
function schemaFingerprint(
	fieldNames: readonly string[],
	fieldTypes: readonly TypedArrayTag[]
): number {
	// Folds bytes (each `charCodeAt & 0xff`, handled by `fnv1aStep`) through the
	// shared FNV-1a byte step, same constants and round as `fnv1a32` and the
	// other determinism folds, so there is one definition, not a copy each.
	let h = FNV1A_OFFSET_BASIS;
	const fold = (s: string): void => {
		for (let i = 0; i < s.length; i++) h = fnv1aStep(h, s.charCodeAt(i));
	};
	for (let i = 0; i < fieldNames.length; i++) {
		fold(fieldNames[i]);
		h = fnv1aStep(h, 0x1f); // name-type separator (unit separator)
		fold(fieldTypes[i]);
		h = fnv1aStep(h, 0x1e); // field boundary (record separator)
	}
	return h >>> 0; // canonical u32
}

/** Serialize a registry of sparse stores into a self-contained byte buffer,
 * the **sparse half** of a world snapshot (the dense half is the SAB snapshot,
 * `columnStoreBytesView`). Members are emitted in canonical (ascending
 * entity-index) order so the bytes are independent of insertion and removal
 * history: two worlds with identical sparse contents reached by different
 * mutation orders serialize byte-for-byte the same.
 *
 * Layout (all integers little-endian, to match the dense SAB snapshot and stay
 * architecture-independent):
 *
 *   u32 storeCount
 *   repeat storeCount times:
 *     u32 fieldCount
 *     u32 schemaHash
 *     u32 memberCount
 *     repeat memberCount times (canonical entity-index order):
 *       u32 entityIndex
 *       f64 × fieldCount   (the positional field row, none for a tag)
 *
 * `fieldCount` is redundant with the registered schema but is written so
 * `restoreSparseStores` can reject a snapshot whose shape doesn't match the
 * stores it's restoring into. `schemaHash` (a `schemaFingerprint` over the
 * field names + types) goes further and rejects a buffer whose shape matches
 * field-for-field but whose field **identity** doesn't. */
export function snapshotSparseStores(stores: readonly SparseComponentStore[]): Uint8Array {
	let total = 4; // storeCount
	for (let s = 0; s < stores.length; s++) {
		const store = stores[s];
		const fieldCount = store.fieldNames.length;
		total +=
			SPARSE_STORE_HEADER_BYTES + store.size * (SPARSE_MEMBER_INDEX_BYTES + fieldCount * F64_BYTES);
	}

	const bytes = new Uint8Array(total);
	const view = new DataView(bytes.buffer);
	let off = 0;
	view.setUint32(off, stores.length, true);
	off += 4;

	for (let s = 0; s < stores.length; s++) {
		const store = stores[s];
		const fieldCount = store.fieldNames.length;
		const idxs = store.canonicalIndices();
		view.setUint32(off, fieldCount, true);
		off += 4;
		view.setUint32(off, schemaFingerprint(store.fieldNames, store.fieldTypes), true);
		off += 4;
		view.setUint32(off, idxs.length, true);
		off += 4;
		for (let i = 0; i < idxs.length; i++) {
			const index = idxs[i];
			view.setUint32(off, index, true);
			off += 4;
			const row = store.getRow(index)!;
			for (let f = 0; f < fieldCount; f++) {
				view.setFloat64(off, row[f], true);
				off += F64_BYTES;
			}
		}
	}

	return bytes;
}

/** Repopulate already-registered sparse stores from `snapshotSparseStores`
 * bytes, giving full-equality round-trip (membership + data). The `stores`
 * registry must already exist with the same shape the snapshot was taken from.
 * Restore replays data into a world whose sparse components are registered
 * in the same order (the registration is code, not snapshot state). Each store
 * is cleared first, so restoring is idempotent and drops any pre-existing rows.
 *
 * Trusts `bytes`. Run `assertSparseStores` first on bytes from outside. */
export function restoreSparseStores(
	stores: readonly SparseComponentStore[],
	bytes: Uint8Array
): void {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let off = 4;
	for (let s = 0; s < stores.length; s++) {
		const store = stores[s];
		const fieldCount = store.fieldNames.length;
		const memberCount = view.getUint32(off + SPARSE_STORE_HEADER_BYTES - 4, true);
		off += SPARSE_STORE_HEADER_BYTES;
		store.clear();
		for (let m = 0; m < memberCount; m++) {
			const index = view.getUint32(off, true);
			off += SPARSE_MEMBER_INDEX_BYTES;
			const row = new Array<number>(fieldCount);
			for (let f = 0; f < fieldCount; f++) {
				row[f] = view.getFloat64(off, true);
				off += F64_BYTES;
			}
			store.setRawRow(index, row);
		}
	}
}

/** Read-only validation of a `snapshotSparseStores` buffer against the live
 * registry, without mutating any store. Throws `SparseRestoreError` on any
 * shape or identity mismatch (store count, field count, schema-hash field
 * identity, a member index past `MAX_INDEX`, or a truncated or
 * over-long buffer). The index bound matters because the columns of a store grow
 * to fit the highest member index, an unvalidated crafted u32 (up to ~4.29e9)
 * would ask for a multi-GB column for each field. Returns the member indices of
 * each store. */
export function assertSparseStores(
	stores: readonly SparseComponentStore[],
	bytes: Uint8Array
): Uint32Array[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const end = bytes.byteLength;
	let off = 0;

	const need = (n: number): void => {
		if (off + n > end) {
			throw new SparseRestoreError(
				`sparse snapshot truncated: need ${n} more bytes at offset ${off}, have ${end - off}`
			);
		}
	};

	need(4);
	const storeCount = view.getUint32(off, true);
	off += 4;
	if (storeCount !== stores.length) {
		throw new SparseRestoreError(
			`sparse store count mismatch: snapshot=${storeCount}, registered=${stores.length}`
		);
	}

	const members: Uint32Array[] = [];
	for (let s = 0; s < stores.length; s++) {
		const store = stores[s];
		need(SPARSE_STORE_HEADER_BYTES);
		const fieldCount = view.getUint32(off, true);
		off += 4;
		const schemaHash = view.getUint32(off, true);
		off += 4;
		const memberCount = view.getUint32(off, true);
		off += 4;
		if (fieldCount !== store.fieldNames.length) {
			throw new SparseRestoreError(
				`sparse store ${s} field-count mismatch: snapshot=${fieldCount}, registered=${store.fieldNames.length}`
			);
		}
		const expectedHash = schemaFingerprint(store.fieldNames, store.fieldTypes);
		if (schemaHash !== expectedHash) {
			throw new SparseRestoreError(
				`sparse store ${s} schema identity mismatch: snapshot hash=${schemaHash}, registered=${expectedHash} (same field count, different field names or types, likely a registration-order divergence between the snapshot and restore worlds)`
			);
		}
		const rowBytes = SPARSE_MEMBER_INDEX_BYTES + fieldCount * F64_BYTES;
		need(memberCount * rowBytes);
		const indices = new Uint32Array(memberCount);
		members.push(indices);
		for (let m = 0; m < memberCount; m++) {
			const index = view.getUint32(off, true);
			if (index > MAX_INDEX) {
				throw new SparseRestoreError(
					`sparse store ${s} member ${m} entity index ${index} exceeds MAX_INDEX (${MAX_INDEX})`
				);
			}
			indices[m] = index;
			off += rowBytes;
		}
	}

	if (off !== end) {
		throw new SparseRestoreError(
			`sparse snapshot has ${end - off} trailing bytes after the last store (not a canonical encoding)`
		);
	}
	return members;
}
