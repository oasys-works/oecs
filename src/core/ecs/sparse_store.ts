/***
 * Sparse store. The members and the values of one sparse component, and the
 * sparse part of a save.
 *
 * `Store` owns one for each sparse component, and `../../plugins/relations` keeps
 * its targets in them. `ref.ts` reads the columns.
 *
 *   columns and row ticks: one element for each entity slot
 *   members: the slots of the entities that have the component, and the
 *   position of each slot in that list, or -1
 *
 *   save: storeCount u32, then for each store:
 *     fieldCount u32 | schemaHash u32 | memberCount u32
 *     for each member: slot u32 | f64[fieldCount]
 ***/

import { Brand, type AnyTypedArray, type TypedArrayTag } from "../../type_primitives";
import { FNV1A_OFFSET_BASIS, fnv1aStep } from "../store/state_hash";
import { TYPE_TAG, TYPED_ARRAY_TAG_TO_TYPE_TAG } from "../store/descriptor";
import { DEV } from "../../dev_flag";
import { enterValues, fieldValue, leaveValues } from "./value_read";
import { memberLeavesWalkError } from "./walk_guard";
import { MAX_INDEX, type EntityID } from "./entity";
import {
	fieldGids,
	NO_COLUMN,
	valuesAfterThrow,
	type AccessorColumns,
	type ChangeClock
} from "./ref";
import { readElemOf, writeElem } from "./row_kinds";
import { SparseRestoreError } from "../restore_errors";
import { keepPrefix, NO_CLOCK, NO_TICK, putPrefix } from "./saved_state";
import { INSERTION_SORT_LIMIT, sortPrefix, withCapacity } from "./utils/arrays";

export { SparseRestoreError };

/** Position of a store in `Store`'s `sparseStores`. The `id` of the handle is
 * this plus `SPARSE_ID_BASE`, so it is past the archetype mask, which is the
 * mechanism by which sparse components escape the 128-bit identity cap. */
export type SparseComponentID = Brand<number, "sparse_component_id">;

export type { SparseComponentDef } from "./component";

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

const INITIAL_CAPACITY = 64;

const CAPACITY_LIMIT = MAX_INDEX + 1;

export const SLOTS_PER_WORD = 32;
export const WORD_SHIFT = 5;

const CANONICAL_SCAN_RATIO = 8;

const NO_INDICES = new Uint32Array(0);

const NO_BITS = new Int32Array(0);

// contract: SPARSE-9
export let slotBitChanges = 0;

const EMPTY_ROW: readonly number[] = Object.freeze([]);

export interface SavedMembers {
	stateTick: number;
	cap: number;
	size: number;
	pos: Int32Array;
	dense: Uint32Array;
	readonly cols: AnyTypedArray[];
	ticks: Float64Array | null;
	readonly marks: [number, number, number];
	readonly left: EntityID[];
}

export class SparseComponentStore {
	public readonly fieldNames: string[];
	public readonly fieldTypes: TypedArrayTag[];
	public readonly fieldIndex: Record<string, number>;
	public readonly accCols: AccessorColumns;

	private _cols: AnyTypedArray[];
	private readonly _kinds: Uint8Array;
	private readonly _allF64: boolean;
	private readonly _gids: Int32Array;
	private readonly _staged: Float64Array;
	private _cap: number;
	private _pos: Int32Array;
	private _dense: Uint32Array;
	private _size = 0;
	// contract: SPARSE-9
	private _bits: Int32Array = NO_BITS;
	private _bitsLive = false;
	private _canonical: Uint32Array = NO_INDICES;
	// contract: CHANGE-20
	public ticks: Float64Array | null = null;
	public changedTick = 0;
	// contract: HASH-10
	public stateTick = 0;
	readonly #clock: ChangeClock;
	public drainTick = 0;
	public lastDrainRun = 0;
	public trackDirty = false;
	// contract: CHANGE-8
	public readonly left: EntityID[] = [];

	constructor(fieldNames: string[], fieldTypes: TypedArrayTag[], clock: ChangeClock = NO_CLOCK) {
		this.#clock = clock;
		this.fieldNames = fieldNames;
		this.fieldTypes = fieldTypes;
		// contract: COMP-8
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

	// contract: HASH-10
	public touch(): void {
		this.stateTick = this.#clock.changeTick;
	}

	public get size(): number {
		return this._size;
	}

	public get indices(): Uint32Array {
		return this._dense.subarray(0, this._size);
	}

	// contract: SPARSE-5
	public get members(): Uint32Array {
		return this._dense;
	}

	// contract: SPARSE-5
	public get positions(): Int32Array {
		return this._pos;
	}

	public indexAt(i: number): number {
		return this._dense[i];
	}

	// contract: SPARSE-2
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

	public getRow(index: number): readonly number[] | undefined {
		if (!(this._pos[index] >= 0)) return undefined;
		const n = this._cols.length;
		if (n === 0) return EMPTY_ROW;
		const row = new Array<number>(n);
		for (let f = 0; f < n; f++) row[f] = this._cols[f][index];
		return row;
	}

	// contract: SPARSE-9
	public slotBits(): Int32Array {
		if (!this._bitsLive) this._makeBits();
		return this._bits;
	}

	private _makeBits(): void {
		const words = this._cap / SLOTS_PER_WORD;
		if (this._bits.length === words) this._bits.fill(0);
		else this._bits = new Int32Array(words);
		const bits = this._bits;
		for (let i = 0; i < this._size; i++) {
			const index = this._dense[i];
			bits[index >> WORD_SHIFT] |= 1 << index;
		}
		this._bitsLive = true;
	}

	public clear(): void {
		this.touch();
		this._bitsLive = false;
		slotBitChanges = (slotBitChanges + 1) | 0;
		this._pos.fill(-1);
		this._size = 0;
	}

	public setRawRow(index: number, row: readonly number[]): void {
		this._join(index);
		const cols = this._cols;
		const kinds = this._kinds;
		for (let f = 0; f < cols.length; f++) writeElem(kinds[f], cols[f], index, row[f]);
	}

	public has(index: number): boolean {
		return this._pos[index] >= 0;
	}

	// contract: COMP-1, COMP-2, COMP-3
	public setRow(index: number, values: Record<string, number | undefined>): void {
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

	// contract: COMP-1
	private _writeValues(index: number, values: Record<string, number | undefined>): void {
		const names = this.fieldNames;
		const cols = this._cols;
		if (this._allF64) {
			for (let f = 0; f < names.length; f++) {
				(cols[f] as Float64Array)[index] = fieldValue(values, names[f]);
			}
			return;
		}
		const kinds = this._kinds;
		for (let f = 0; f < names.length; f++)
			writeElem(kinds[f], cols[f], index, fieldValue(values, names[f]));
	}

	// contract: COMP-1, COMP-3
	public stageValues(values: Readonly<Record<string, number | undefined>>): void {
		const names = this.fieldNames;
		try {
			if (DEV) enterValues();
			for (let f = 0; f < names.length; f++) this._staged[f] = fieldValue(values, names[f]);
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

	// contract: ROW-10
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

	public walkDepth = 0;

	// contract: QUERY-18
	public assertMayLeave(index: number): void {
		if (this.walkDepth > 0 && this.has(index)) this.refuseLeave();
	}

	public refuseLeave(): never {
		throw memberLeavesWalkError("remove");
	}

	// contract: SPARSE-3
	public remove(index: number): boolean {
		const p = this._pos[index];
		if (!(p >= 0)) return false;
		if (DEV) this.assertMayLeave(index);
		this.touch();
		const last = --this._size;
		const moved = this._dense[last];
		this._dense[p] = moved;
		this._pos[moved] = p;
		this._pos[index] = -1;
		if (this._bitsLive) {
			this._bits[index >> WORD_SHIFT] &= ~(1 << index);
			slotBitChanges = (slotBitChanges + 1) | 0;
		}
		return true;
	}

	// contract: CHANGE-8
	public removeFrom(index: number, id: EntityID): void {
		if (DEV) this.assertMayLeave(index);
		if (this.trackDirty && this.has(index) && this.ticks![index] > this.drainTick)
			this.left.push(id);
		this.remove(index);
	}

	public getField(index: number, fieldIdx: number): number | undefined {
		if (!(this._pos[index] >= 0)) return undefined;
		return this._cols[fieldIdx][index];
	}

	public memberField(index: number, fieldIdx: number): number {
		return readElemOf(this._cols[fieldIdx], index);
	}

	public setField(index: number, fieldIdx: number, value: number, tick: number): boolean {
		if (!(this._pos[index] >= 0)) return false;
		writeElem(this._kinds[fieldIdx], this._cols[fieldIdx], index, value);
		this.touch();
		const t = this.ticks;
		if (t !== null) {
			t[index] = tick;
			this.changedTick = tick;
		}
		return true;
	}

	public trackTicks(): void {
		if (this.ticks === null) this.ticks = new Float64Array(this._cap);
	}

	public stampMember(index: number, tick: number): void {
		if (!(this._pos[index] >= 0)) return;
		this.touch();
		const t = this.ticks;
		if (t === null) return;
		t[index] = tick;
		this.changedTick = tick;
	}

	// contract: CHANGE-7
	public stampOverwrite(index: number, tick: number): void {
		if (this._cols.length !== 0) this.stampMember(index, tick);
	}

	public stampMembers(tick: number): void {
		if (this._size === 0) return;
		this.touch();
		const t = this.ticks;
		if (t === null) return;
		for (let i = 0; i < this._size; i++) t[this._dense[i]] = tick;
		this.changedTick = tick;
	}

	public resetTicks(): void {
		this.touch();
		if (this.ticks !== null) this.ticks.fill(0);
		this.changedTick = 0;
		this.left.length = 0;
	}

	// contract: CHANGE-4
	public stampRestored(tick: number): void {
		this.resetTicks();
		this.stampMembers(tick);
		this.changedTick = tick;
		this.drainTick = tick;
	}

	// contract: SPARSE-3
	public orderMembers(order: ArrayLike<number>): void {
		this.touch();
		for (let i = 0; i < order.length; i++) {
			this._dense[i] = order[i];
			this._pos[order[i]] = i;
		}
	}

	// contract: SPARSE-3, CHANGE-5, RESTORE-18
	public saveMembers(into?: SavedMembers): SavedMembers {
		const cap = this._cap;
		const save: SavedMembers = into ?? {
			stateTick: NO_TICK,
			cap: 0,
			size: 0,
			pos: this._pos,
			dense: this._dense,
			cols: [],
			ticks: null,
			marks: [0, 0, 0],
			left: []
		};
		save.marks[0] = this.changedTick;
		save.marks[1] = this.drainTick;
		save.marks[2] = this.lastDrainRun;
		save.left.length = 0;
		for (let i = 0; i < this.left.length; i++) save.left.push(this.left[i]);
		if (this._stayed(save)) return save;
		save.stateTick = NO_TICK;
		save.cap = cap;
		save.size = this._size;
		save.pos = keepPrefix(into?.pos, this._pos, cap);
		save.dense = keepPrefix(into?.dense, this._dense, this._size);
		for (let f = 0; f < this._cols.length; f++)
			save.cols[f] = keepPrefix(save.cols[f], this._cols[f], cap);
		save.ticks = this.ticks === null ? null : keepPrefix(save.ticks ?? undefined, this.ticks, cap);
		save.stateTick = this.stateTick;
		return save;
	}

	private _stayed(save: SavedMembers): boolean {
		return save.stateTick === this.stateTick && (save.ticks === null) === (this.ticks === null);
	}

	// contract: HASH-12
	public hasUnreported(save: SavedMembers): boolean {
		if (!this._stayed(save)) return false;
		for (let i = 0; i < save.size; i++) {
			const at = save.dense[i];
			for (let f = 0; f < this._cols.length; f++)
				if (!Object.is(readElemOf(save.cols[f], at), readElemOf(this._cols[f], at))) return true;
		}
		return false;
	}

	// contract: SPARSE-3, CHANGE-5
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
		this.stateTick = save.stateTick;
	}

	private _join(index: number): void {
		this.touch();
		if (index >= this._cap) this._growToFit(index);
		if (this._pos[index] >= 0) return;
		// contract: ROW-10, CHANGE-2
		if (this.ticks !== null) this.ticks[index] = 0;
		if (this._size === this._dense.length) {
			const next = new Uint32Array(this._dense.length * 2);
			next.set(this._dense);
			this._dense = next;
		}
		this._pos[index] = this._size;
		this._dense[this._size++] = index;
		if (this._bitsLive) {
			this._bits[index >> WORD_SHIFT] |= 1 << index;
			slotBitChanges = (slotBitChanges + 1) | 0;
		}
	}

	// contract: REF-2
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
			const ticks = new Float64Array(cap);
			ticks.set(this.ticks);
			this.ticks = ticks;
		}
		this._cap = cap;
		if (this._bitsLive) {
			const bits = new Int32Array(cap / SLOTS_PER_WORD);
			bits.set(this._bits);
			this._bits = bits;
		}
	}
}

const SPARSE_STORE_HEADER_BYTES = 12;
const SPARSE_MEMBER_INDEX_BYTES = 4;
const F64_BYTES = 8;

// contract: SPARSE-4
function schemaFingerprint(
	fieldNames: readonly string[],
	fieldTypes: readonly TypedArrayTag[]
): number {
	let h = FNV1A_OFFSET_BASIS;
	const fold = (s: string): void => {
		for (let i = 0; i < s.length; i++) h = fnv1aStep(h, s.charCodeAt(i));
	};
	for (let i = 0; i < fieldNames.length; i++) {
		fold(fieldNames[i]);
		h = fnv1aStep(h, 0x1f);
		fold(fieldTypes[i]);
		h = fnv1aStep(h, 0x1e);
	}
	return h >>> 0;
}

export function snapshotSparseStores(stores: readonly SparseComponentStore[]): Uint8Array {
	let total = 4;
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
		// contract: SPARSE-2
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
			for (let f = 0; f < fieldCount; f++) {
				view.setFloat64(off, store.memberField(index, f), true);
				off += F64_BYTES;
			}
		}
	}

	return bytes;
}

// contract: SPARSE-4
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

// contract: SPARSE-4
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
