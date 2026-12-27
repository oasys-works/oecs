/***
 * Archetype. The rows of all entities that have one set of components.
 *
 * Each field is one typed array, and the values of an entity stand at its row
 * in all of them. `Store` moves entities between archetypes and keeps the row
 * of each entity. `archetype_graph.ts` makes the archetypes, and the query files
 * walk them. The columns are views of the shared store of `../store/column_store.ts`.
 *
 *   rows: enabled [0, enabledCount) | disabled [enabledCount, length)
 *   row arrays: one for each field, then one of row ticks for each tracked component
 ***/

import type { ArchetypeID, ArchetypeView } from "./archetype_types";
export type { ArchetypeID, ArchetypeView } from "./archetype_types";
import {
	validateAndCast,
	isNonNegativeInteger,
	GrowableUint32Array,
	type AnyTypedArray,
	type ColumnBacking,
	type TypedArrayTag
} from "../../type_primitives";
import { BufferBackedColumn } from "../store/buffer_backed_column";
import { columnKey, type ColumnStore } from "../store/column_store";
import { TYPE_TAG, TYPED_ARRAY_TAG_TO_TYPE_TAG } from "../store/descriptor";
import { toWidthBits, writeElem, widthView } from "./row_kinds";
import type {
	ComponentID,
	ComponentDef,
	ComponentSchema,
	TagToTypedArray,
	ColumnsForSchema,
	MutableColumnsForSchema,
	ReadonlyColumn,
	ReadonlyUint32Array
} from "./component";
import { getEntityIndex, type EntityID, type ReadonlyEntityIDArray } from "./entity";
import { ECS_ERROR, ECSError } from "./utils/error";
import {
	NO_SWAP as NO_SWAP_IMPORT,
	UNASSIGNED as UNASSIGNED_IMPORT,
	DEFAULT_COLUMN_CAPACITY
} from "./utils/constants";

const NO_SWAP = NO_SWAP_IMPORT;
const UNASSIGNED = UNASSIGNED_IMPORT;
const UNPLACED_DISABLED = UNPLACED_DISABLED_IMPORT;
import type { MatchedArchetypes } from "./query_registry";
import type { BitSet } from "../../type_primitives";
import { NO_COLUMN, valuesAfterThrow, type AccessorColumns, type ChangeClock } from "./ref";
import { accessCheck } from "./access_check";
import { changedByGetterError, enterValues, fieldValue, leaveValues } from "./value_read";
import { UNPLACED_DISABLED as UNPLACED_DISABLED_IMPORT } from "./utils/unplaced";
import { DEV } from "../../dev_flag";
import { keepPrefix, NO_CLOCK, NO_TICK, putPrefix, samePrefix } from "./saved_state";

const NO_COLUMN_CAP = 0x7fffffff;
const EMPTY_U8 = new Uint8Array(0);
const TAG_F64 = TYPE_TAG.f64;

let staged = new Float64Array(16);

function identityGids(n: number): Int32Array {
	const ids = new Int32Array(n);
	for (let i = 0; i < n; i++) ids[i] = i;
	return ids;
}

export const asArchetypeId = (value: number) =>
	validateAndCast<number, ArchetypeID>(
		value,
		isNonNegativeInteger,
		"ArchetypeID must be a non-negative integer"
	);

export interface ArchetypeEdge {
	add: ArchetypeID | null;
	remove: ArchetypeID | null;
	addMap: Int16Array | null;
	removeMap: Int16Array | null;
}

export interface CompositeAddEdge {
	target: ArchetypeID;
	map: Int16Array;
}

export interface ArchetypeColumnLayout {
	componentId: ComponentID;
	fieldNames: string[];
	fieldIndex: Record<string, number>;
	fieldTypes: TypedArrayTag[];
	fieldGid?: Int32Array;
}

export type ColumnFactory = (
	componentId: ComponentID,
	fieldIdx: number,
	tag: TypedArrayTag
) => ColumnBacking<AnyTypedArray>;

export type ArchetypeGrowHandler = (arch: Archetype, additional: number) => void;

function missingColumnError(component: number, field: string): ECSError {
	return new ECSError(
		ECS_ERROR.COMPONENT_NOT_REGISTERED,
		`readField: component ${component} has no column in this archetype, the entity doesn't hold it`,
		{ component, field }
	);
}

export interface SavedRows {
	rowsTick: number;
	length: number;
	enabledCount: number;
	eids: Uint32Array;
	readonly bufs: AnyTypedArray[];
	readonly ticks: number[];
}

export class Archetype implements ArchetypeView {
	public readonly id: ArchetypeID;
	public readonly mask: BitSet;
	public readonly hasColumns: boolean;
	// contract: ENTITY-7
	public readonly materializesRows: boolean;
	// contract: ROW-5
	public holdsUnplacedDisabled = false;

	private readonly _entityIds: GrowableUint32Array;
	public length: number = 0;
	// contract: ROW-1
	public enabledCount: number = 0;
	public flushSeenEpoch: number = -1;
	public flushPreLen: number = 0;
	public flushPreEnabled: number = 0;
	// contract: QUERY-10
	public readonly queryLists: MatchedArchetypes[] = [];
	// contract: QUERY-21
	public queryListsStale = false;
	// contract: ROW-11
	public iterDepth: number = 0;
	private _allRows: Archetype | null = null;
	// contract: ARCH-2
	private readonly _edges: ArchetypeEdge[] = [];
	private readonly _batchTransitionMaps: Map<ArchetypeID, Int16Array> = new Map();
	private _compositeAddEdges: Map<number, CompositeAddEdge> | null = null;

	public readonly flatColumns: ColumnBacking<AnyTypedArray>[] = [];
	public bufs: AnyTypedArray[] = [];
	private _widthBufs: AnyTypedArray[] = [];
	// contract: CHANGE-20
	public readonly rowTicks: (Float64Array | undefined)[] = [];
	// contract: CHANGE-3
	private _tickBufs: Float64Array[] = [];
	private _tickCids: number[] = [];
	private _colKind: Uint8Array = EMPTY_U8;
	private _allF64 = true;
	private _eids!: Uint32Array;
	private _rowCap = 0;
	private _colCap = 0;
	private _storeArchetypeId: number | null = null;
	public readonly colOffset: number[] = [];
	public readonly fieldCount: number[] = [];
	private readonly _fieldIndex: Record<string, number>[] = [];
	private readonly _fieldNames: string[][] = [];

	public readonly accessorColumns: (AccessorColumns | undefined)[] = [];
	private readonly _fieldGid: Int32Array[] = [];
	public readonly columnIds: number[] = [];
	public readonly changedTick: number[] = [];
	// contract: HASH-10
	public rowsTick = 0;
	#clock: ChangeClock = NO_CLOCK;

	private readonly _mutGroupCache: (Record<string, AnyTypedArray> | undefined)[] = [];
	private readonly _readGroupCache: (Record<string, AnyTypedArray> | undefined)[] = [];

	public growHandler: ArchetypeGrowHandler | null = null;

	constructor(
		id: ArchetypeID,
		mask: BitSet,
		layouts?: ArchetypeColumnLayout[],
		initialCapacity: number = DEFAULT_COLUMN_CAPACITY,
		columnFactory?: ColumnFactory
	) {
		this.id = id;
		this.mask = mask;
		this._entityIds = new GrowableUint32Array(initialCapacity);

		if (layouts) {
			let flatIdx = 0;
			const colTags: number[] = [];
			for (let i = 0; i < layouts.length; i++) {
				const layout = layouts[i];
				const cid = layout.componentId as number;
				const columns: ColumnBacking<AnyTypedArray>[] = new Array(layout.fieldNames.length);

				this.colOffset[cid] = flatIdx;
				this.fieldCount[cid] = layout.fieldNames.length;
				this._fieldIndex[cid] = layout.fieldIndex;
				this._fieldNames[cid] = layout.fieldNames;
				this._fieldGid[cid] = layout.fieldGid ?? identityGids(layout.fieldNames.length);

				if (layout.fieldNames.length > 0 && !columnFactory) {
					throw new ECSError(
						ECS_ERROR.COMPONENT_NOT_REGISTERED,
						`Archetype ${id}: layouts with fields require a columnFactory, use Archetype.fromColumnStore for SAB-backed columns, or pass a heap factory explicitly in tests`
					);
				}

				// contract: ARCH-6
				for (let j = 0; j < layout.fieldNames.length; j++) {
					const tag = layout.fieldTypes[j];
					const col = columnFactory!(layout.componentId, j, tag);
					columns[j] = col;
					colTags.push(TYPED_ARRAY_TAG_TO_TYPE_TAG[tag]);
					this.flatColumns[flatIdx++] = col;
				}

				this.columnIds.push(cid);
				this.changedTick[cid] = 0;
			}
			this._colKind = Uint8Array.from(colTags);
			for (let i = 0; i < colTags.length; i++) {
				if (colTags[i] !== TYPE_TAG.f64) {
					this._allF64 = false;
					break;
				}
			}
		}

		this.hasColumns = this.columnIds.length > 0;
		this.materializesRows = !mask.isEmpty();
		this._syncRowPlane();
	}

	public follow(clock: ChangeClock): void {
		this.#clock = clock;
	}

	// contract: HASH-10
	public stampRowsMoved(): void {
		this.rowsTick = this.#clock.changeTick;
	}

	// contract: CHANGE-5, RESTORE-18
	public saveRows(into?: SavedRows): SavedRows {
		const n = this.length;
		const save: SavedRows = into ?? {
			rowsTick: NO_TICK,
			length: 0,
			enabledCount: 0,
			eids: this._eids,
			bufs: [],
			ticks: []
		};
		const bufs = this._widthBufs;
		const stayed = this._rowsStayed(save);
		save.rowsTick = NO_TICK;
		if (!stayed) {
			save.length = n;
			save.enabledCount = this.enabledCount;
			save.eids = keepPrefix(into?.eids, this._eids, n);
			save.bufs.length = bufs.length;
		}
		for (let i = 0; i < this.columnIds.length; i++) {
			const cid = this.columnIds[i];
			const tick = this.changedTick[cid];
			if (stayed && save.ticks[i] === tick) continue;
			const end = this.colOffset[cid] + this.fieldCount[cid];
			for (let b = this.colOffset[cid]; b < end; b++)
				save.bufs[b] = keepPrefix(save.bufs[b], bufs[b], n);
			const plane = this._tickCids.indexOf(cid);
			if (plane >= 0) {
				const b = this.flatColumns.length + plane;
				save.bufs[b] = keepPrefix(save.bufs[b], bufs[b], n);
			}
			save.ticks[i] = tick;
		}
		save.rowsTick = this.rowsTick;
		return save;
	}

	private _rowsStayed(save: SavedRows): boolean {
		return save.rowsTick === this.rowsTick && save.bufs.length === this._widthBufs.length;
	}

	// contract: HASH-12
	public unreportedIn(save: SavedRows): number | null {
		if (!this._rowsStayed(save)) return null;
		for (let i = 0; i < this.columnIds.length; i++) {
			const cid = this.columnIds[i];
			if (save.ticks[i] !== this.changedTick[cid]) continue;
			const end = this.colOffset[cid] + this.fieldCount[cid];
			for (let b = this.colOffset[cid]; b < end; b++)
				if (!samePrefix(save.bufs[b], this._widthBufs[b], save.length)) return cid;
		}
		return null;
	}

	// contract: ARCH-2, CHANGE-5
	public loadRows(save: SavedRows | undefined): void {
		this.stampRowsMoved();
		this.length = save === undefined ? 0 : save.length;
		this.enabledCount = save === undefined ? 0 : save.enabledCount;
		if (save === undefined) return;
		const n = save.length;
		putPrefix(this._eids, save.eids, n);
		const bufs = this._widthBufs;
		for (let i = 0; i < bufs.length; i++) {
			if (i < save.bufs.length) putPrefix(bufs[i], save.bufs[i], n);
			else bufs[i].fill(0);
		}
		for (let i = 0; i < this.columnIds.length; i++)
			this.changedTick[this.columnIds[i]] = save.ticks[i];
		this.rowsTick = save.rowsTick;
	}

	// contract: ROW-8
	private _copyRowFrom(src: Archetype, map: Int16Array, to: number, from: number): void {
		const dst = this._widthBufs;
		const sb = src._widthBufs;
		const n = map.length;
		for (let i = 0; i < n; i++) {
			const si = map[i];
			dst[i][to] = si >= 0 ? sb[si][from] : 0;
		}
		if (n !== dst.length) this._copyTicksFrom(src, to, from);
	}

	// contract: CHANGE-2, CHANGE-3
	private _copyTicksFrom(src: Archetype, to: number, from: number): void {
		const cids = this._tickCids;
		const bufs = this._tickBufs;
		for (let i = 0; i < cids.length; i++) {
			const st = src.rowTicks[cids[i]];
			bufs[i][to] = st !== undefined ? st[from] : 0;
		}
	}

	public installTicks(cid: number): void {
		if (this.rowTicks[cid] !== undefined) return;
		const fc = this.fieldCount[cid];
		if (fc === undefined || fc === 0) return;
		const buf = new Float64Array(Math.max(1, this._rowCap));
		this.rowTicks[cid] = buf;
		this._tickCids.push(cid);
		this._tickBufs.push(buf);
		this._syncRowPlane();
	}

	public resetTicks(): void {
		this.stampRowsMoved();
		const bufs = this._tickBufs;
		for (let i = 0; i < bufs.length; i++) bufs[i].fill(0);
	}

	public stampRows(cid: number, tick: number, count: number): void {
		this.changedTick[cid] = tick;
		const ticks = this.rowTicks[cid];
		if (ticks !== undefined) ticks.fill(tick, 0, count);
	}

	// contract: CHANGE-4
	public stampRestored(tick: number): void {
		this.resetTicks();
		if (this.length === 0) return;
		for (let i = 0; i < this.columnIds.length; i++) this.changedTick[this.columnIds[i]] = tick;
		for (let i = 0; i < this._tickBufs.length; i++) this._tickBufs[i].fill(tick, 0, this.length);
	}

	private _syncTicks(rowBufs: AnyTypedArray[], base: number): void {
		const cids = this._tickCids;
		const bufs = this._tickBufs;
		const cap = this._rowCap;
		for (let i = 0; i < bufs.length; i++) {
			let buf = bufs[i];
			if (buf.length < cap) {
				const grown = new Float64Array(cap);
				grown.set(buf);
				buf = bufs[i] = grown;
				this.rowTicks[cids[i]] = grown;
			}
			rowBufs[base + i] = buf;
		}
	}

	private _moveRow(to: number, from: number): void {
		const bufs = this._widthBufs;
		for (let i = 0; i < bufs.length; i++) bufs[i][to] = bufs[i][from];
	}

	private _swapRow(a: number, b: number): void {
		const bufs = this._widthBufs;
		for (let i = 0; i < bufs.length; i++) {
			const c = bufs[i];
			const t = c[a];
			c[a] = c[b];
			c[b] = t;
		}
	}

	private _zeroRow(row: number): void {
		const bufs = this._widthBufs;
		for (let i = 0; i < bufs.length; i++) bufs[i][row] = 0;
	}

	// contract: ROW-8
	private _writeRowBits(row: number, bits: Float64Array): void {
		const bufs = this._widthBufs;
		const n = bits.length;
		for (let i = 0; i < n; i++) bufs[i][row] = bits[i];
		// contract: CHANGE-2
		for (let i = n; i < bufs.length; i++) bufs[i][row] = 0;
	}

	// contract: ROW-6
	private _syncRowPlane(): void {
		const cols = this.flatColumns;
		let bufs = this.bufs;
		if (bufs.length !== cols.length) bufs = this.bufs = new Array(cols.length);
		let rowBufs = this._widthBufs;
		const total = cols.length + this._tickBufs.length;
		if (rowBufs.length !== total) rowBufs = this._widthBufs = new Array(total);
		const colKind = this._colKind;
		this._eids = this._entityIds.buf;
		let colCap = NO_COLUMN_CAP;
		for (let i = 0; i < cols.length; i++) {
			const buf = cols[i].buf;
			bufs[i] = buf;
			// contract: ROW-8
			rowBufs[i] = widthView(colKind[i], buf);
			if (buf.length < colCap) colCap = buf.length;
		}
		this._colCap = colCap;
		const eidCap = this._eids.length;
		this._rowCap = eidCap < colCap ? eidCap : colCap;
		if (this._tickBufs.length !== 0) this._syncTicks(rowBufs, cols.length);
		this._refreshColumnCaches();
	}

	// contract: REF-2
	private _refreshColumnCaches(): void {
		const ids = this.columnIds;
		const bufs = this.bufs;
		for (let i = 0; i < ids.length; i++) {
			const cid = ids[i];
			let mut = this._mutGroupCache[cid];
			if (mut === undefined) mut = this._mutGroupCache[cid] = {};
			let read = this._readGroupCache[cid];
			if (read === undefined) read = this._readGroupCache[cid] = {};
			const offset = this.colOffset[cid];
			const gids = this._fieldGid[cid];
			let acc = this.accessorColumns[cid];
			if (acc === undefined) {
				let max = -1;
				for (let f = 0; f < gids.length; f++) if (gids[f] > max) max = gids[f];
				// contract: REF-4
				acc = this.accessorColumns[cid] = new Array<AnyTypedArray>(max + 1).fill(NO_COLUMN);
			}
			const names = this._fieldNames[cid];
			for (let f = 0; f < names.length; f++) {
				const buf = bufs[offset + f];
				mut[names[f]] = buf;
				read[names[f]] = buf;
				acc[gids[f]] = buf;
			}
		}
	}

	private _assertRowPlaneFresh(where: string): void {
		const cols = this.flatColumns;
		const split =
			this._eids !== this._entityIds.buf || (cols.length > 0 && this.bufs[0] !== cols[0].buf);
		if (split) {
			throw new ECSError(
				ECS_ERROR.ARCHETYPE_ROW_INVARIANT,
				`Archetype ${this.id}: cached row plane is stale at ${where}, a buffer changed identity without a _syncRowPlane`
			);
		}
	}

	public reserveRows(additional: number): void {
		if (this.length + additional > this._rowCap) this._growRows(additional);
	}

	public get isFull(): boolean {
		return this.length >= this._rowCap;
	}

	private _growRows(additional: number): void {
		const need = this.length + additional;
		// contract: ROW-9
		this._entityIds.setLength(this.length);
		this._entityIds.reserve(need);
		// contract: ROW-7
		if (need <= this._colCap) {
			this._syncRowPlane();
			return;
		}
		try {
			if (this.growHandler !== null) {
				this.growHandler(this, additional);
			} else {
				// contract: ROW-9
				this._publishRowCounts();
				const cols = this.flatColumns;
				for (let i = 0; i < cols.length; i++) cols[i].reserve(need);
			}
		} finally {
			// contract: ROW-6
			this._syncRowPlane();
		}
		if (DEV && need > this._rowCap) {
			throw new ECSError(
				ECS_ERROR.ARCHETYPE_ROW_INVARIANT,
				`Archetype ${this.id}: reserve of ${additional} row(s) left capacity ${this._rowCap} below the required ${need}`
			);
		}
	}

	private _publishRowCounts(): void {
		const cols = this.flatColumns;
		const len = this.length;
		for (let i = 0; i < cols.length; i++) cols[i].setLength(len);
		this._entityIds.setLength(len);
	}

	public static fromColumnStore(
		id: ArchetypeID,
		mask: BitSet,
		layouts: ArchetypeColumnLayout[],
		columnStore: ColumnStore,
		storeArchetypeId: number
	): Archetype {
		const storeArchetype = columnStore.archetypes.get(storeArchetypeId);
		if (!storeArchetype) {
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				`ColumnStore has no archetype ${storeArchetypeId}`
			);
		}
		const factory: ColumnFactory = (componentId, fieldIdx) => {
			const view = storeArchetype.columns.get(columnKey(componentId as number, fieldIdx));
			if (!view) {
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`ColumnStore archetype ${storeArchetypeId} has no column for (${componentId}, ${fieldIdx})`
				);
			}
			return new BufferBackedColumn(view.view);
		};
		const archetype = new Archetype(id, mask, layouts, storeArchetype.rowCapacity, factory);
		archetype._storeArchetypeId = storeArchetypeId;
		return archetype;
	}

	public get isBufferBacked(): boolean {
		return this._storeArchetypeId !== null;
	}

	public refreshViews(newColumnStore: ColumnStore): void {
		if (this._storeArchetypeId === null) {
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				`Archetype ${this.id} is not SAB-backed`
			);
		}
		const storeArch = newColumnStore.archetypes.get(this._storeArchetypeId);
		if (!storeArch) {
			throw new ECSError(
				ECS_ERROR.COMPONENT_NOT_REGISTERED,
				`new ColumnStore has no archetype ${this._storeArchetypeId}`
			);
		}
		// contract: ARCH-6
		const newViews = storeArch.columnsInOrder;
		const allCols = this.flatColumns as BufferBackedColumn<AnyTypedArray>[];
		this._publishRowCounts();
		if (DEV) {
			for (let i = 0; i < newViews.length; i++) {
				if (!(allCols[i] instanceof BufferBackedColumn)) {
					throw new ECSError(
						ECS_ERROR.COMPONENT_NOT_REGISTERED,
						`Archetype ${this.id} column at index ${i} is not SAB-backed (internal)`
					);
				}
			}
		}
		for (let i = 0; i < newViews.length; i++) {
			allCols[i].refreshView(newViews[i].view);
		}
		// contract: ROW-6
		this._syncRowPlane();
	}

	public get entityCount(): number {
		return this.enabledCount;
	}

	public get totalCount(): number {
		return this.length;
	}

	public get disabledCount(): number {
		return this.length - this.enabledCount;
	}

	public get entityIds(): ReadonlyEntityIDArray {
		const ids: ReadonlyUint32Array = this._eids;
		return ids as ReadonlyEntityIDArray;
	}

	public swapRows(a: number, b: number): void {
		if (a === b) return;
		this.stampRowsMoved();
		const eids = this._eids;
		const tmp = eids[a];
		eids[a] = eids[b];
		eids[b] = tmp;
		this._swapRow(a, b);
	}

	// contract: ROW-1
	private _placeTail(tail: number, entityRows?: Int32Array): number {
		this.stampRowsMoved();
		const ec = this.enabledCount;
		if (ec === tail) {
			this.enabledCount = tail + 1;
			return tail;
		}
		if (DEV && entityRows === undefined) throw partitionNoEntityRowError();
		this.swapRows(ec, tail);
		if (entityRows !== undefined) {
			const eids = this._eids;
			entityRows[getEntityIndex(eids[tail] as EntityID)] = tail;
		}
		this.enabledCount = ec + 1;
		return ec;
	}

	// contract: ROW-2
	private _placeTailBulk(start: number, count: number): number {
		this.stampRowsMoved();
		if (DEV && this.enabledCount !== start) throw bulkIntoDisabledError();
		this.enabledCount += count;
		return start;
	}

	// contract: ROW-1, ROW-11
	public disableRow(row: number, entityRows: Int32Array): void {
		if (DEV && this.iterDepth > 0) throw structuralMidWalkError("disable");
		this.stampRowsMoved();
		const lastEnabled = this.enabledCount - 1;
		if (row !== lastEnabled) {
			this.swapRows(row, lastEnabled);
			const eids = this._eids;
			entityRows[getEntityIndex(eids[row] as EntityID)] = row;
			entityRows[getEntityIndex(eids[lastEnabled] as EntityID)] = lastEnabled;
		}
		this.enabledCount = lastEnabled;
	}

	// contract: ROW-1, ROW-11
	public enableRow(row: number, entityRows: Int32Array): void {
		if (DEV && this.iterDepth > 0) throw structuralMidWalkError("enable");
		this.stampRowsMoved();
		const firstDisabled = this.enabledCount;
		if (row !== firstDisabled) {
			this.swapRows(row, firstDisabled);
			const eids = this._eids;
			entityRows[getEntityIndex(eids[row] as EntityID)] = row;
			entityRows[getEntityIndex(eids[firstDisabled] as EntityID)] = firstDisabled;
		}
		this.enabledCount = firstDisabled + 1;
	}

	// contract: ROW-1
	public removeRow(row: number, entityRows: Int32Array): void {
		this.stampRowsMoved();
		if (this.enabledCount === this.length) {
			const eids = this._eids;
			const last = this.length - 1;
			if (row !== last) {
				eids[row] = eids[last];
				this._moveRow(row, last);
				entityRows[getEntityIndex(eids[row] as EntityID)] = row;
			}
			this.length = last;
			this.enabledCount = last;
			return;
		}
		this._removeRowPartitioned(row, entityRows);
	}

	// contract: ROW-1
	/** @internal */
	private _removeRowPartitioned(row: number, entityRows: Int32Array): void {
		const eids = this._eids;
		const ec = this.enabledCount;
		const last = this.length - 1;

		if (row >= ec) {
			if (row !== last) {
				eids[row] = eids[last];
				this._moveRow(row, last);
				entityRows[getEntityIndex(eids[row] as EntityID)] = row;
			}
			this.length--;
			return;
		}

		const lastEnabled = ec - 1;
		if (row !== lastEnabled) {
			this.swapRows(row, lastEnabled);
			entityRows[getEntityIndex(eids[row] as EntityID)] = row;
		}
		if (lastEnabled !== last) {
			eids[lastEnabled] = eids[last];
			this._moveRow(lastEnabled, last);
			entityRows[getEntityIndex(eids[lastEnabled] as EntityID)] = lastEnabled;
		}
		this.length--;
		this.enabledCount = lastEnabled;
	}

	public get rowEntityIds(): Uint32Array {
		return this._eids.subarray(0, this.length);
	}

	public hasComponent(id: ComponentID): boolean {
		return this.mask.has(id);
	}

	public matches(required: BitSet): boolean {
		return this.mask.contains(required);
	}

	public getColumnRead<S extends ComponentSchema, K extends string & keyof S>(
		def: ComponentDef<S>,
		field: K
	): ReadonlyColumn {
		const cid = def.id;
		if (DEV) {
			accessCheck.assertRead(def);
			if (this.colOffset[cid] === undefined) {
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`Component ${def} not in archetype ${this.id}`
				);
			}
			this._assertRowPlaneFresh("getColumnRead");
		}
		const fi = this._fieldIndex[cid][field];
		if (DEV) {
			if (fi === undefined) {
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`Field "${field}" does not exist on component`
				);
			}
		}
		return this.flatColumns[this.colOffset[cid] + fi].buf as unknown as ReadonlyColumn;
	}

	public getColumnsRead<S extends ComponentSchema, const K extends readonly (string & keyof S)[]>(
		def: ComponentDef<S>,
		...fields: K
	): { [I in keyof K]: ReadonlyColumn } {
		const out = fields.map((f) => this.getColumnRead(def, f));
		return out as { [I in keyof K]: ReadonlyColumn };
	}

	public getOptionalColumnRead<S extends ComponentSchema, K extends string & keyof S>(
		def: ComponentDef<S>,
		field: K
	): ReadonlyColumn | undefined {
		const cid = def.id;
		if (DEV) {
			accessCheck.assertRead(def);
			accessCheck.assertOptionalFetch(def);
		}
		const offset = this.colOffset[cid];
		if (offset === undefined) return undefined;
		const fi = this._fieldIndex[cid][field];
		if (DEV) {
			if (fi === undefined) {
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`Field "${field}" does not exist on component`
				);
			}
		}
		return this.flatColumns[offset + fi].buf as unknown as ReadonlyColumn;
	}

	// contract: CHANGE-1
	public getColumnMut<S extends ComponentSchema, K extends string & keyof S>(
		def: ComponentDef<S>,
		field: K,
		tick: number
	): TagToTypedArray[S[K]] {
		const cid = def.id;
		if (DEV) {
			accessCheck.assertWrite(def);
			if (this.colOffset[cid] === undefined) {
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`Component ${def} not in archetype ${this.id}`
				);
			}
		}
		this.changedTick[cid] = tick;
		const fi = this._fieldIndex[cid][field];
		if (DEV) {
			if (fi === undefined) {
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`Field "${field}" does not exist on component`
				);
			}
		}
		return this.flatColumns[this.colOffset[cid] + fi].buf as TagToTypedArray[S[K]];
	}

	// contract: CHANGE-1
	public columnGroupMut<S extends ComponentSchema>(
		def: ComponentDef<S>,
		tick: number
	): MutableColumnsForSchema<S> {
		const cid = def.id;
		if (DEV) {
			accessCheck.assertWrite(def);
			if (this.colOffset[cid] === undefined) {
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`Component ${def} not in archetype ${this.id}`
				);
			}
		}
		this.changedTick[cid] = tick;
		return this._mutGroupCache[cid] as MutableColumnsForSchema<S>;
	}

	public columnGroupRead<S extends ComponentSchema>(def: ComponentDef<S>): ColumnsForSchema<S> {
		const cid = def.id;
		if (DEV) {
			accessCheck.assertRead(def);
			if (this.colOffset[cid] === undefined) {
				throw new ECSError(
					ECS_ERROR.COMPONENT_NOT_REGISTERED,
					`Component ${def} not in archetype ${this.id}`
				);
			}
		}
		return this._readGroupCache[cid] as MutableColumnsForSchema<S>;
	}

	public writeFields(
		row: number,
		componentId: ComponentID,
		values: Record<string, number>,
		tick: number
	): void {
		if (DEV) this._assertRowPlaneFresh("writeFields");
		// contract: COMP-2
		this.readFields(componentId, values, 0);
		this.writeStaged(row, componentId, 0, tick);
	}

	// contract: COMP-1, COMP-3
	public readFields(componentId: ComponentID, values: Record<string, number>, at: number): number {
		const names = this._fieldNames[componentId as number];
		if (names === undefined) return at;
		const end = at + names.length;
		if (end > staged.length) {
			const grown = new Float64Array(end * 2);
			grown.set(staged);
			staged = grown;
		}
		try {
			if (DEV) enterValues();
			for (let i = 0; i < names.length; i++) staged[at + i] = fieldValue(values, names[i]);
			if (DEV) leaveValues();
		} catch (error) {
			if (DEV) leaveValues();
			return this.readFields(componentId, valuesAfterThrow(values, error), at);
		}
		return end;
	}

	public writeStaged(row: number, componentId: ComponentID, at: number, tick: number): number {
		return this.writeFieldsFrom(row, componentId, staged, at, tick);
	}

	public writeFieldsFrom(
		row: number,
		componentId: ComponentID,
		source: Float64Array,
		at: number,
		tick: number
	): number {
		const cid = componentId as number;
		const offset = this.colOffset[cid];
		if (offset === undefined) return at;
		this.changedTick[cid] = tick;
		const bufs = this.bufs;
		const n = this.fieldCount[cid];
		if (this._allF64) {
			for (let i = 0; i < n; i++) (bufs[offset + i] as Float64Array)[row] = source[at + i];
			return at + n;
		}
		const kind = this._colKind;
		for (let i = 0; i < n; i++) {
			const k = kind[offset + i];
			if (k === TAG_F64) (bufs[offset + i] as Float64Array)[row] = source[at + i];
			else writeElem(k, bufs[offset + i], row, source[at + i]);
		}
		return at + n;
	}

	// contract: COMP-1, COMP-3
	public stageFields(row: number, componentId: ComponentID, values: Record<string, number>): void {
		try {
			if (DEV) enterValues();
			this._stageFields(row, componentId, values);
			if (DEV) leaveValues();
		} catch (error) {
			if (DEV) leaveValues();
			this._stageFields(row, componentId, valuesAfterThrow(values, error));
		}
	}

	// contract: COMP-1
	private _stageFields(
		row: number,
		componentId: ComponentID,
		values: Record<string, number>
	): void {
		const cid = componentId as number;
		const offset = this.colOffset[cid];
		if (offset === undefined) return;
		if (DEV) this._assertRowPlaneFresh("stageFields");
		const names = this._fieldNames[cid];
		const bufs = this.bufs;
		if (this._allF64) {
			for (let i = 0; i < names.length; i++) {
				(bufs[offset + i] as Float64Array)[row] = fieldValue(values, names[i]);
			}
			return;
		}
		const kind = this._colKind;
		for (let i = 0; i < names.length; i++) {
			const v = fieldValue(values, names[i]);
			const k = kind[offset + i];
			if (k === TAG_F64) (bufs[offset + i] as Float64Array)[row] = v;
			else writeElem(k, bufs[offset + i], row, v);
		}
	}

	public fillStaged(dstStart: number, count: number, componentId: ComponentID, tick: number): void {
		const cid = componentId as number;
		const offset = this.colOffset[cid];
		if (offset === undefined) return;
		this.changedTick[cid] = tick;
		const cols = this.flatColumns;
		const n = this.fieldCount[cid];
		for (let i = 0; i < n; i++) cols[offset + i].buf.fill(staged[i], dstStart, dstStart + count);
	}

	public writeFieldsPositional(
		row: number,
		componentId: ComponentID,
		values: ArrayLike<number>,
		tick: number
	): void {
		const cid = componentId as number;
		const offset = this.colOffset[cid];
		if (offset === undefined) return;
		this.changedTick[cid] = tick;
		const cols = this.flatColumns;
		for (let i = 0; i < values.length; i++) {
			cols[offset + i].buf[row] = values[i];
		}
	}

	public readField(row: number, componentId: ComponentID, field: string): number {
		const cid = componentId as number;
		const offset = this.colOffset[cid];
		if (offset === undefined) throw missingColumnError(cid, field);
		const fi = this._fieldIndex[cid][field];
		if (fi === undefined) {
			if (DEV)
				throw new ECSError(
					ECS_ERROR.FIELD_NOT_REGISTERED,
					`readField: component ${cid} has no field "${field}", check the schema passed to registerComponent`,
					{ component: cid, field }
				);
			return NaN;
		}
		if (DEV) this._assertRowPlaneFresh("readField");
		return this.bufs[offset + fi][row];
	}

	public copySharedFrom(source: Archetype, srcRow: number, dstRow: number, tick: number): void {
		const srcOffsets = source.colOffset;
		const srcFcounts = source.fieldCount;
		const srcCols = source.flatColumns;
		const dstCols = this.flatColumns;
		const ids = this.columnIds;
		for (let i = 0; i < ids.length; i++) {
			const cid = ids[i];
			const srcOff = srcOffsets[cid];
			if (srcOff === undefined) continue;
			this.changedTick[cid] = tick;
			const dstOff = this.colOffset[cid];
			const fc = srcFcounts[cid];
			for (let j = 0; j < fc; j++) {
				dstCols[dstOff + j].buf[dstRow] = srcCols[srcOff + j].buf[srcRow];
			}
		}
		if (this._tickBufs.length !== 0) this._copyTicksFrom(source, dstRow, srcRow);
	}

	public addEntity(entityId: EntityID, entityRows?: Int32Array, disabled = false): number {
		if (DEV && !this.materializesRows) throw emptyArchetypeRowError();
		this.reserveRows(1);
		const tail = this.length;
		this._eids[tail] = entityId as number;
		this._zeroRow(tail);
		this.stampRowsMoved();
		this.length++;
		return disabled ? tail : this._placeTail(tail, entityRows);
	}

	// contract: ROW-11
	public stageMove(src: Archetype, srcRow: number, transitionMap: Int16Array): number {
		if (DEV && src.iterDepth > 0) throw structuralMidWalkError("moveEntityFrom");
		this.reserveRows(1);
		const tail = this.length;
		this._copyRowFrom(src, transitionMap, tail, srcRow);
		return tail;
	}

	// contract: COMP-3
	public assertCopied(
		src: Archetype,
		srcRow: number,
		tail: number,
		given: readonly ComponentID[],
		op: string
	): void {
		for (const cid of this.columnIds) {
			if (given.includes(cid as ComponentID) || src.colOffset[cid] === undefined) continue;
			for (let f = 0; f < this.fieldCount[cid]; f++) {
				const now = src.flatColumns[src.colOffset[cid] + f].buf[srcRow];
				const copied = this.flatColumns[this.colOffset[cid] + f].buf[tail];
				if (!Object.is(now, copied)) throw changedByGetterError(op);
			}
		}
	}

	public stageRow(): number {
		if (DEV && !this.materializesRows) throw emptyArchetypeRowError();
		this.reserveRows(1);
		// contract: ROW-10
		this._zeroRow(this.length);
		return this.length;
	}

	public stageBits(flatBits: Float64Array): number {
		if (DEV && !this.materializesRows) throw emptyArchetypeRowError();
		this.reserveRows(1);
		this._writeRowBits(this.length, flatBits);
		return this.length;
	}

	public commitMove(
		src: Archetype,
		srcRow: number,
		tail: number,
		entityId: EntityID,
		tick: number,
		entityRows: Int32Array
	): number {
		// contract: ROW-4
		const row = this.commitRow(tail, entityId, srcRow >= src.enabledCount, tick, entityRows);
		src.removeRow(srcRow, entityRows);
		return row;
	}

	// contract: ROW-1, CHANGE-2
	public commitRow(
		tail: number,
		entityId: EntityID,
		disabled: boolean,
		tick: number,
		entityRows: Int32Array
	): number {
		this._eids[tail] = entityId as number;
		const ids = this.columnIds;
		for (let i = 0; i < ids.length; i++) this.changedTick[ids[i]] = tick;
		this.stampRowsMoved();
		this.length++;
		return disabled ? tail : this._placeTail(tail, entityRows);
	}

	public swapRemoveRow(row: number): number {
		this.stampRowsMoved();
		const lastRow = this.length - 1;
		let swappedEntityIndex = NO_SWAP;
		const eids = this._eids;

		if (row !== lastRow) {
			eids[row] = eids[lastRow];
			swappedEntityIndex = getEntityIndex(eids[row] as EntityID);
			this._moveRow(row, lastRow);
		}

		this.length--;
		if (row < this.enabledCount) this.enabledCount--;
		return swappedEntityIndex;
	}

	public addEntityTag(entityId: EntityID, entityRows?: Int32Array, disabled = false): number {
		if (DEV && !this.materializesRows) throw emptyArchetypeRowError();
		this.reserveRows(1);
		const tail = this.length;
		this._eids[tail] = entityId as number;
		this.stampRowsMoved();
		this.length++;
		return disabled ? tail : this._placeTail(tail, entityRows);
	}

	public addEntities(entityIds: Uint32Array, count: number = entityIds.length): number {
		if (count === 0) return this.length;
		if (DEV && !this.materializesRows) throw emptyArchetypeRowError();

		this.reserveRows(count);
		const startRow = this.length;
		this._eids.set(entityIds.subarray(0, count), startRow);
		const bufs = this.bufs;
		const end = startRow + count;
		for (let i = 0; i < bufs.length; i++) bufs[i].fill(0, startRow, end);
		const ticks = this._tickBufs;
		for (let i = 0; i < ticks.length; i++) ticks[i].fill(0, startRow, end);
		this.length += count;
		return this._placeTailBulk(startRow, count);
	}

	public addEntitiesTag(entityIds: Uint32Array, count: number = entityIds.length): number {
		if (count === 0) return this.length;
		if (DEV && !this.materializesRows) throw emptyArchetypeRowError();
		this.reserveRows(count);
		const startRow = this.length;
		this._eids.set(entityIds.subarray(0, count), startRow);
		this.length += count;
		return this._placeTailBulk(startRow, count);
	}

	public addEntityWithBits(
		entityId: EntityID,
		flatBits: Float64Array,
		tick: number,
		entityRows?: Int32Array
	): number {
		if (DEV && !this.materializesRows) throw emptyArchetypeRowError();
		this.reserveRows(1);
		const tail = this.length;
		this._eids[tail] = entityId as number;
		this._writeRowBits(tail, flatBits);
		this.length++;
		const ids = this.columnIds;
		// contract: CHANGE-2
		for (let i = 0; i < ids.length; i++) this.changedTick[ids[i]] = tick;
		return this._placeTail(tail, entityRows);
	}

	public widthBits(flatValues: number[]): Float64Array {
		const kind = this._colKind;
		const out = new Float64Array(flatValues.length);
		for (let i = 0; i < flatValues.length; i++) out[i] = toWidthBits(kind[i], flatValues[i]);
		return out;
	}

	public writeFlatElem(idx: number, row: number, value: number): void {
		if (DEV) this._assertRowPlaneFresh("writeFlatElem");
		const k = this._colKind[idx];
		if (k === TAG_F64) (this.bufs[idx] as Float64Array)[row] = value;
		else writeElem(k, this.bufs[idx], row, value);
	}

	public stageValues(count: number, flatValues: number[]): number {
		if (DEV && !this.materializesRows) throw emptyArchetypeRowError();
		this.reserveRows(count);
		const startRow = this.length;
		const bufs = this.bufs;
		const end = startRow + count;
		for (let i = 0; i < bufs.length; i++) bufs[i].fill(flatValues[i], startRow, end);
		const ticks = this._tickBufs;
		// contract: CHANGE-2
		for (let i = 0; i < ticks.length; i++) ticks[i].fill(0, startRow, end);
		return startRow;
	}

	// contract: CHANGE-2
	public commitRows(startRow: number, entityIds: readonly EntityID[], tick: number): void {
		this._eids.set(entityIds, startRow);
		this.length += entityIds.length;
		const ids = this.columnIds;
		for (let i = 0; i < ids.length; i++) this.changedTick[ids[i]] = tick;
		this._placeTailBulk(startRow, entityIds.length);
	}

	public swapRemoveRowTag(row: number): number {
		this.stampRowsMoved();
		const lastRow = this.length - 1;
		let swappedEntityIndex = NO_SWAP;
		const eids = this._eids;

		if (row !== lastRow) {
			eids[row] = eids[lastRow];
			swappedEntityIndex = getEntityIndex(eids[row] as EntityID);
		}

		this.length--;
		if (row < this.enabledCount) this.enabledCount--;
		return swappedEntityIndex;
	}

	// contract: ENTITY-7, ROW-4, ROW-5
	private _unplacedRow(disabled: boolean): number {
		if (!disabled) return UNASSIGNED;
		this.holdsUnplacedDisabled = true;
		return UNPLACED_DISABLED;
	}

	public moveEntityFrom(
		src: Archetype,
		srcRow: number,
		entityId: EntityID,
		transitionMap: Int16Array,
		tick: number,
		entityRows: Int32Array,
		added?: ComponentID,
		values?: Record<string, number>
	): void {
		if (DEV && src.iterDepth > 0) throw structuralMidWalkError("moveEntityFrom");
		const wasDisabled = srcRow >= src.enabledCount;
		// contract: ENTITY-7
		if (!this.materializesRows) {
			src.removeRow(srcRow, entityRows);
			_moveResult[0] = this._unplacedRow(wasDisabled);
			_moveResult[1] = NO_SWAP;
			return;
		}
		const tail = this.stageMove(src, srcRow, transitionMap);
		// contract: COMP-2
		if (values !== undefined) this.stageFields(tail, added!, values);
		if (DEV && values !== undefined) this.assertCopied(src, srcRow, tail, [added!], "addComponent");
		_moveResult[0] = this.commitMove(src, srcRow, tail, entityId, tick, entityRows);
		_moveResult[1] = NO_SWAP;
	}

	public moveEntityFromTag(
		src: Archetype,
		srcRow: number,
		entityId: EntityID,
		entityRows: Int32Array
	): void {
		// contract: ROW-11
		if (DEV && src.iterDepth > 0) throw structuralMidWalkError("moveEntityFrom");
		const wasDisabled = srcRow >= src.enabledCount;
		// contract: ENTITY-7
		if (!this.materializesRows) {
			src.removeRow(srcRow, entityRows);
			_moveResult[0] = this._unplacedRow(wasDisabled);
			_moveResult[1] = NO_SWAP;
			return;
		}
		this.reserveRows(1);
		const tail = this.length;
		this._eids[tail] = entityId as number;
		this.stampRowsMoved();
		this.length++;

		// contract: ROW-4
		const dstRow = wasDisabled ? tail : this._placeTail(tail, entityRows);

		src.removeRow(srcRow, entityRows);

		_moveResult[0] = dstRow;
		_moveResult[1] = NO_SWAP;
	}

	public bulkMoveAllFrom(src: Archetype, transitionMap: Int16Array, tick: number): number {
		const count = src.length;
		if (count === 0) return this.length;
		if (DEV && !this.materializesRows) throw emptyArchetypeRowError();

		this.reserveRows(count);
		const dstStart = this.length;
		const dstBufs = this.bufs;
		const srcBufs = src.bufs;

		this._eids.set(src._eids.subarray(0, count), dstStart);

		for (let i = 0; i < dstBufs.length; i++) {
			const si = transitionMap[i];
			if (si >= 0) {
				dstBufs[i].set(srcBufs[si].subarray(0, count) as never, dstStart);
			} else {
				// contract: ROW-10
				dstBufs[i].fill(0, dstStart, dstStart + count);
			}
		}
		// contract: CHANGE-3
		const tickCids = this._tickCids;
		for (let i = 0; i < tickCids.length; i++) {
			const st = src.rowTicks[tickCids[i]];
			const dt = this._tickBufs[i];
			if (st !== undefined) dt.set(st.subarray(0, count), dstStart);
			else dt.fill(0, dstStart, dstStart + count);
		}

		const ids = this.columnIds;
		for (let i = 0; i < ids.length; i++) {
			// contract: CHANGE-2
			this.changedTick[ids[i]] = tick;
		}

		this.stampRowsMoved();
		this.length += count;

		// contract: ROW-2
		if (DEV && this.enabledCount !== dstStart) throw bulkIntoDisabledError();
		this.enabledCount = dstStart + src.enabledCount;

		src.clearRows();

		return dstStart;
	}

	public clearRows(): void {
		this.stampRowsMoved();
		this.length = 0;
		this.enabledCount = 0;
		this._entityIds.clear();
		const cols = this.flatColumns;
		for (let i = 0; i < cols.length; i++) cols[i].clear();
	}

	public restoreHostRows(rowEntityIds: ArrayLike<number>, enabledCount: number): void {
		const len = rowEntityIds.length;
		if (DEV && (enabledCount < 0 || enabledCount > len)) {
			throw new ECSError(
				ECS_ERROR.ARCHETYPE_ROW_INVARIANT,
				`Archetype ${this.id}: restore enabledCount ${enabledCount} out of range [0, ${len}]`
			);
		}
		this._entityIds.clear();
		this._entityIds.reserve(len);
		this._entityIds.setLength(len);
		// contract: ROW-6
		this._syncRowPlane();
		const eids = this._eids;
		for (let r = 0; r < len; r++) eids[r] = rowEntityIds[r];
		const cols = this.flatColumns;
		for (let i = 0; i < cols.length; i++) cols[i].setLength(len);
		this.stampRowsMoved();
		this.length = len;
		this.enabledCount = enabledCount;
	}

	public getEdge(componentId: ComponentID): ArchetypeEdge | undefined {
		return this._edges[componentId];
	}

	public setEdge(componentId: ComponentID, edge: ArchetypeEdge): void {
		this._edges[componentId] = edge;
	}

	// contract: ARCH-2
	public transitionMapTo(target: Archetype): Int16Array {
		const cached = this._batchTransitionMaps.get(target.id);
		if (cached !== undefined) return cached;
		const map = createTransitionMap(this, target);
		this._batchTransitionMaps.set(target.id, map);
		return map;
	}

	public getCompositeAddEdge(key: number): CompositeAddEdge | undefined {
		return this._compositeAddEdges === null ? undefined : this._compositeAddEdges.get(key);
	}

	public cacheCompositeAddEdge(key: number, target: ArchetypeID, map: Int16Array): void {
		(this._compositeAddEdges ??= new Map()).set(key, { target, map });
	}
}

export const _moveResult: [number, number] = [0, NO_SWAP];

// contract: ROW-3
class AllRowsView implements ArchetypeView {
	private readonly _arch: Archetype;

	constructor(arch: Archetype) {
		this._arch = arch;
	}

	public get id(): ArchetypeID {
		return this._arch.id;
	}

	public get entityCount(): number {
		return this._arch.length;
	}

	public get length(): number {
		return this._arch.length;
	}

	public get enabledCount(): number {
		return this._arch.enabledCount;
	}

	public get totalCount(): number {
		return this._arch.length;
	}

	public get disabledCount(): number {
		return this._arch.disabledCount;
	}

	public get entityIds(): ReadonlyEntityIDArray {
		return this._arch.entityIds;
	}

	public hasComponent(id: ComponentID): boolean {
		return this._arch.hasComponent(id);
	}

	public getColumnRead<S extends ComponentSchema, K extends string & keyof S>(
		def: ComponentDef<S>,
		field: K
	): ReadonlyColumn {
		return this._arch.getColumnRead(def, field);
	}

	public getColumnsRead<S extends ComponentSchema, const K extends readonly (string & keyof S)[]>(
		def: ComponentDef<S>,
		...fields: K
	): { [I in keyof K]: ReadonlyColumn } {
		return this._arch.getColumnsRead(def, ...fields);
	}

	public getOptionalColumnRead<S extends ComponentSchema, K extends string & keyof S>(
		def: ComponentDef<S>,
		field: K
	): ReadonlyColumn | undefined {
		return this._arch.getOptionalColumnRead(def, field);
	}
}

let viewIsComplete = false;

// contract: ROW-3
function completeView(arch: Archetype): void {
	const view = AllRowsView.prototype;
	const methods = Archetype.prototype as unknown as Record<string, unknown>;
	for (const name of [...Object.keys(arch), ...Object.getOwnPropertyNames(methods)]) {
		if (name in view) continue;
		const isMethod = Object.getOwnPropertyDescriptor(methods, name)?.value !== undefined;
		Object.defineProperty(view, name, {
			get(this: { _arch: Record<string, any> }): unknown {
				const real = this._arch;
				return isMethod ? real[name].bind(real) : real[name];
			},
			set(this: { _arch: Record<string, any> }, value: unknown): void {
				this._arch[name] = value;
			}
		});
	}
	viewIsComplete = true;
}

export function allRowsOf(arch: Archetype): Archetype {
	const made = arch["_allRows"];
	if (made !== null) return made;
	if (!viewIsComplete) completeView(arch);
	return (arch["_allRows"] = new AllRowsView(arch) as unknown as Archetype);
}

function emptyArchetypeRowError(): ECSError {
	return new ECSError(
		ECS_ERROR.EMPTY_ARCHETYPE_MATERIALIZE,
		"the empty archetype must not materialise rows: a component-less entity is unplaced (entityRows[index] === UNASSIGNED). A Store mutation path is missing its rowless-destination branch."
	);
}

export function structuralMidWalkError(op: string): ECSError {
	return new ECSError(
		ECS_ERROR.STRUCTURAL_DURING_ITERATION,
		`${op} hit an archetype a live query iteration is visiting. An immediate structural mutation mid-walk relocates rows under the iterator, so entities get skipped or visited twice. Collect ids during the walk and mutate after it. Inside a system, use the deferred ctx.commands`
	);
}

function partitionNoEntityRowError(): ECSError {
	return new ECSError(
		ECS_ERROR.PARTITION_APPEND_NEEDS_ENTITY_ROW,
		"appending into a disabled-bearing archetype requires the entityRows map (to repoint the displaced disabled row). A Store append path is missing its entityRows argument."
	);
}

function bulkIntoDisabledError(): ECSError {
	return new ECSError(
		ECS_ERROR.PARTITION_BULK_INTO_DISABLED,
		"bulk append and move into a disabled-bearing archetype is unsupported, the caller must fall back to per-entity placement to keep the enabled prefix contiguous."
	);
}

export function createTransitionMap(src: Archetype, dst: Archetype): Int16Array {
	const dstCols = dst.flatColumns;
	const map = new Int16Array(dstCols.length);

	const dstIds = dst.columnIds;
	const srcOffsets = src.colOffset;
	const dstOffsets = dst.colOffset;
	const dstFcounts = dst.fieldCount;

	for (let i = 0; i < dstIds.length; i++) {
		const cid = dstIds[i];
		const dstOff = dstOffsets[cid];
		const fc = dstFcounts[cid];
		const srcOff = srcOffsets[cid];

		if (srcOff !== undefined) {
			for (let j = 0; j < fc; j++) {
				map[dstOff + j] = srcOff + j;
			}
		} else {
			for (let j = 0; j < fc; j++) {
				map[dstOff + j] = -1;
			}
		}
	}

	return map;
}
