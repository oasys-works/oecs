/***
 * Hierarchy walk. The entities of a `.hierarchy(R)` query by depth, and the order
 * that one walk keeps for the next.
 *
 * `relation_service.ts` owns one and gives it the store of the relation. The matches
 * come from the sparse walk of `Store`. The order of a query lives as long as its
 * filter.
 ***/

import { unsafeCast } from "../../type_primitives";
import { getEntityIndex, type EntityID } from "../../core/ecs/entity";
import type { Archetype } from "../../core/ecs/archetype";
import type { ArchetypeFilter } from "../../core/ecs/query_terms";
import type { RelationServiceHost } from "../../core/ecs/relation";
import type { SparseComponentStore } from "../../core/ecs/sparse_store";
import { NO_TICK } from "../../core/ecs/saved_state";
import { emptyArray, MAX_KEPT_ENTRIES, radixSortByIndex } from "../../core/ecs/utils/arrays";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";
import { DEV } from "../../dev_flag";

const EMPTY = new Uint32Array(0);

class KeptOrder {
	public linkTick = NO_TICK;
	public slots = NO_TICK;
	public matched = EMPTY;
	public matchedCount = 0;
	public order = EMPTY;
	public orderCount = 0;
	public walks = 0;
}

// contract: MEMORY-16
function roomFor(array: Uint32Array, count: number): Uint32Array {
	if (array.length >= count && array.length <= 2 * count + MAX_KEPT_ENTRIES) return array;
	return new Uint32Array(count + (count >> 1));
}

export class HierarchyWalk {
	private readonly _orders = new WeakMap<ArchetypeFilter, KeptOrder>();
	private _found = EMPTY;
	private _sorted = EMPTY;
	private _depths = EMPTY;
	private readonly _starts: number[] = [];
	private _radixOut = new Uint32Array(1024);
	private readonly _radixC0 = new Int32Array(1024);
	private readonly _radixC1 = new Int32Array(1024);
	private _depth = new Int32Array(0);
	private readonly _path: number[] = [];
	private _depthBase = 1;

	constructor(private readonly _host: RelationServiceHost) {}

	// contract: RELATION-17, RELATION-23
	public run(
		filter: ArchetypeFilter,
		denseArchetypes: readonly Archetype[],
		store: SparseComponentStore,
		deadParents: boolean,
		maxDepth: number,
		cb: (entityId: EntityID) => void
	): void {
		let kept = this._orders.get(filter);
		if (kept === undefined) this._orders.set(filter, (kept = new KeptOrder()));
		const count = this._collect(filter, denseArchetypes);
		// contract: RELATION-14
		const slots = deadParents ? this._host.slotsVersion() : 0;
		if (
			kept.linkTick !== store.stateTick ||
			kept.slots !== slots ||
			!this._matchesAgain(kept, count)
		) {
			this._order(kept, count, store, maxDepth);
			// contract: HASH-10
			kept.linkTick = store.stateTick < this._host.changeTick() ? store.stateTick : NO_TICK;
			kept.slots = slots;
		}
		const { order, orderCount } = kept;
		kept.walks++;
		try {
			for (let i = 0; i < orderCount; i++) cb(order[i] as EntityID);
		} finally {
			kept.walks--;
		}
	}

	private _collect(filter: ArchetypeFilter, denseArchetypes: readonly Archetype[]): number {
		let found = this._found;
		this._found = EMPTY;
		let count = 0;
		this._host.forEachSparseMatch(filter, denseArchetypes, (e) => {
			if (count === found.length) {
				const grown = new Uint32Array(Math.max(64, count * 2));
				grown.set(found);
				found = grown;
			}
			found[count++] = e as number;
		});
		this._found = found;
		return count;
	}

	private _matchesAgain(kept: KeptOrder, count: number): boolean {
		if (kept.matchedCount !== count) return false;
		const { matched } = kept;
		const found = this._found;
		for (let i = 0; i < count; i++) if (matched[i] !== found[i]) return false;
		return true;
	}

	private _order(
		kept: KeptOrder,
		count: number,
		store: SparseComponentStore,
		maxDepth: number
	): void {
		kept.linkTick = NO_TICK;
		const found = this._found;
		this._found = roomFor(kept.matched, count);
		// contract: MEMORY-16
		kept.matched = roomFor(found, count) === found ? found : found.slice(0, count);
		kept.matchedCount = count;

		const sorted = (this._sorted = roomFor(this._sorted, count));
		let last = -1;
		let rising = true;
		for (let i = 0; i < count; i++) {
			const id = found[i];
			const index = getEntityIndex(id as EntityID);
			if (index < last) rising = false;
			last = index;
			sorted[i] = id;
		}
		// contract: RELATION-16
		if (!rising) {
			const { _radixC0, _radixC1 } = this;
			this._radixOut = radixSortByIndex(sorted, this._radixOut, _radixC0, _radixC1, count);
		}

		const base = this._startDepths();
		const depths = (this._depths = roomFor(this._depths, count));
		const starts = this._starts;
		emptyArray(starts);
		for (let i = 0; i < count; i++) {
			const d = this._depthOf(getEntityIndex(sorted[i] as EntityID), store, base);
			depths[i] = d;
			while (starts.length <= d) starts.push(0);
			starts[d]++;
		}
		let end = 0;
		for (let d = 0; d < starts.length; d++) {
			const size = d > maxDepth ? 0 : starts[d];
			starts[d] = end;
			end += size;
		}
		// contract: RELATION-17
		const order = kept.walks > 0 ? new Uint32Array(end) : roomFor(kept.order, end);
		for (let i = 0; i < count; i++) {
			const d = depths[i];
			if (d <= maxDepth) order[starts[d]++] = sorted[i];
		}
		kept.order = order;
		kept.orderCount = end;
	}

	// contract: RELATION-18
	private _startDepths(): number {
		const span = this._host.entitySpan();
		if (this._depth.length < span) {
			this._depth = new Int32Array(Math.max(span, this._depth.length * 2));
			this._depthBase = 1;
		}
		if (this._depthBase > 0x7fffffff - 2 * span - 4) {
			this._depth.fill(0);
			this._depthBase = 1;
		}
		const base = this._depthBase + 1;
		this._depthBase = base + span + 1;
		return base;
	}

	private _depthOf(idx: number, store: SparseComponentStore, base: number): number {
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
