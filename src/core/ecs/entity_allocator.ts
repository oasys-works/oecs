/***
 * EntityAllocator, generational entity-slot allocator.
 *
 * Owns the allocation half of the entity index: the SAB-backed generations
 * view, the high-water mark, the free-list, and the alive count. `Store`
 * keeps the membership half (`_entityArchetypes` and `_entityRows`), because which
 * archetype and row a live slot occupies is archetype state, not allocation
 * state.
 *
 * Slot protocol (see entity.ts for the packed-ID layout):
 *   - `alloc()` pops the free-list (reusing the slot at its already-bumped
 *     generation) or bump-allocates a fresh index at INITIAL_GENERATION,
 *     mirroring the new high-water into the SAB region's `length` header so
 *     an external (WASM) reader knows the in-use range.
 *   - `release(index, generation)` bumps the generation so stale handles die.
 *     Once the counter would reach the RETIRED_GENERATION tombstone the slot
 *     is retired instead of recycled. The tombstone is never issued
 *     to a live handle, so it closes the ABA stale-handle window.
 *
 * SAB replant contract: `generations` and the length view are TypedArray
 * views into the column store's entity-index region, which is reallocated on
 * snapshot restore. The owner must call `replantViews` whenever the backing
 * moves (Store does this from `_refreshEntityIndexViews`). Collaborators that
 * hold this allocator re-read `generations` per operation via the getter,
 * the same closure-accessor discipline `RelationServiceHost` uses.
 */

import { ECS_ERROR, ECSError } from "./utils/error";
import {
	createEntityId,
	MAX_INDEX,
	MAX_LIVE_GENERATION,
	RETIRED_GENERATION,
	type EntityID
} from "./entity";
import { INITIAL_GENERATION } from "./utils/constants";
import { DEV } from "../../dev_flag";

export interface EntityAllocatorHost {
	/** Make the entity index hold `slots` slots, and call `replantViews`. */
	readonly grow: (slots: number) => void;
	/** Dev-only: a slot retired. */
	readonly onRetired: () => void;
}

export class EntityAllocator {
	/** SAB-backed per-slot generation counters, replanted on restore. */
	private _generations: Int32Array;
	/** Single-slot view over the entity-index region's `length` header field,
	 * replanted on restore. Written on every high-water bump. */
	private _lengthView: Uint32Array;
	private _highWater = 0;
	private readonly _freeIndices: number[] = [];
	private _aliveCount = 0;
	/** The most live entities. The slots themselves can go past it. */
	private readonly _limit: number;
	private readonly _host: EntityAllocatorHost;

	/** Slot index of the entity allocated by the most recent `alloc` call,
	 * alloc-free out-param, read immediately after the call (the `_spawnIndex`
	 * pattern the pre-extraction Store used). */
	public lastIndex = 0;

	constructor(
		limit: number,
		generations: Int32Array,
		lengthView: Uint32Array,
		host: EntityAllocatorHost
	) {
		this._limit = limit;
		this._host = host;
		this._generations = generations;
		this._lengthView = lengthView;
	}

	/** Re-point the SAB views after the backing buffer was reallocated
	 * (grow, extend and restore). Does not touch host-side counters. */
	public replantViews(generations: Int32Array, lengthView: Uint32Array): void {
		this._generations = generations;
		this._lengthView = lengthView;
	}

	/** The live generations view. Hot flush loops hoist this to a local once
	 * per flush. Do not cache it across a potential SAB replant. */
	public get generations(): Int32Array {
		return this._generations;
	}

	public get highWater(): number {
		return this._highWater;
	}

	public get aliveCount(): number {
		return this._aliveCount;
	}

	public get freeCount(): number {
		return this._freeIndices.length;
	}

	/** The slots of the next entities, the last one first. */
	public get freeIndices(): readonly number[] {
		return this._freeIndices;
	}

	/** Allocate a slot and return its packed id. The slot index is left in
	 * `lastIndex`. This *commits* the slot (bumps counts, stamps the generation
	 * so `isAliveIndex` is already true), a caller placing the entity into an
	 * archetype row must have reserved column capacity first. */
	public alloc(): EntityID {
		let index: number;
		let generation: number;
		if (this._freeIndices.length > 0) {
			// ! safe: length > 0 guarantees pop() returns a value
			index = this._freeIndices.pop()!;
			generation = ~this._generations[index];
			this._generations[index] = generation;
		} else {
			if (this._highWater >= this._limit) this._makeRoom(1, 1);
			index = this._highWater++;
			this._generations[index] = INITIAL_GENERATION;
			generation = INITIAL_GENERATION;
			// Mirror the high-water index into the SAB region's `length`
			// field so an external reader knows the in-use range.
			this._lengthView[0] = this._highWater;
		}
		this._aliveCount++;
		this.lastIndex = index;
		return createEntityId(index, generation);
	}

	/** Pre-check that `count` fresh slots fit, so a bulk-spawn commits
	 * all-or-nothing: `alloc`'s own per-call guard would otherwise
	 * throw partway through the loop, leaving committed slots phantom-alive.
	 * Free-list reuse covers the first `freeCount` slots. Only the remainder
	 * draws down the high-water headroom. */
	public assertCapacity(count: number): void {
		const fresh = count - this._freeIndices.length;
		if (fresh > 0 && this._highWater + fresh > this._limit) this._makeRoom(count, fresh);
	}

	/** Whether the next entity needs `slotsFor`. */
	public get isSpent(): boolean {
		return this._freeIndices.length === 0 && this._highWater >= this._limit;
	}

	/** The slots that the index must hold for `count` more entities, or 0 when it has them. */
	public slotsFor(count: number): number {
		const fresh = count - this._freeIndices.length;
		if (fresh <= 0 || this._highWater + fresh <= this._limit) return 0;
		const needed = this._slotsWith(count, fresh);
		return needed > this._generations.length ? needed : 0;
	}

	private _makeRoom(count: number, fresh: number): void {
		const needed = this._slotsWith(count, fresh);
		if (needed > this._generations.length) this._host.grow(needed);
	}

	/** Cold. A free or live slot counts against the limit, and a retired one does
	 * not, so the slots can go past the limit up to the end of the index bits. */
	private _slotsWith(count: number, fresh: number): number {
		const alive = this._aliveCount;
		if (alive + this._freeIndices.length + fresh > this._limit) {
			const help =
				this._limit > MAX_INDEX
					? "That is the most that entity ids can name. Despawn entities first, or divide them over more worlds"
					: "Raise memory.entities, or despawn entities first";
			throw new ECSError(
				ECS_ERROR.EID_MAX_INDEX_OVERFLOW,
				`Cannot spawn ${count} more, the room is exhausted: ${alive} entities are alive, and this world holds ${this._limit}. ${help}`
			);
		}
		const needed = this._highWater + fresh;
		if (needed > MAX_INDEX + 1) {
			throw new ECSError(
				ECS_ERROR.EID_MAX_INDEX_OVERFLOW,
				`Cannot spawn ${count} more: of the ${MAX_INDEX + 1} entity slots that ids can name, ${alive} hold an entity and ${this.retiredCount} are retired. ` +
					`A slot retires after ${MAX_LIVE_GENERATION} entities, so that no id names two of them. A despawn does not bring it back. Move the entities to a new world`
			);
		}
		return needed;
	}

	/** Slots that used up their generations. */
	public get retiredCount(): number {
		return this._highWater - this._aliveCount - this._freeIndices.length;
	}

	/** Release a slot whose entity carried `generation`, for reuse or for
	 * retirement. Bumps the generation so stale IDs read dead, and stores
	 * it as its complement: a negative value, which no id carries. Once the counter
	 * would reach the reserved tombstone the slot retires instead of returning
	 * to the free list: stamp
	 * RETIRED_GENERATION (never issued to a live handle) and skip the
	 * free-list push, closing the ABA window. Burning one of 2^20 indices
	 * after 2046 uses is cheap. The branch is predicted not-taken on
	 * essentially every destroy. */
	public release(index: number, generation: number): void {
		this._aliveCount--;
		const nextGen = generation + 1;
		if (nextGen < RETIRED_GENERATION) {
			this._generations[index] = ~nextGen;
			this._freeIndices.push(index);
		} else {
			this._generations[index] = RETIRED_GENERATION;
			if (DEV) this._host.onRetired();
		}
	}

	/** Allocation-side liveness: the slot is in the issued range and its
	 * current generation matches the handle's. (`Store.isAlive` layers the
	 * malformed-handle guards on top of this.) */
	public isAliveIndex(index: number, generation: number): boolean {
		return index < this._highWater && this._generations[index] === generation;
	}

	/** Mirror the current high-water into the SAB `length` header, called
	 * after a buffer replant so the fresh region carries the host value. */
	public publishLength(): void {
		this._lengthView[0] = this._highWater;
	}

	// --- Snapshot and restore (host-side state, the generations bytes travel
	// --- inside the dense SAB section, not here) ---

	public snapshotFreeIndices(): number[] {
		return this._freeIndices.slice();
	}

	/** Restore path. Adopt the high-water recovered from the restored
	 * region's length header, before the replant republishes it. */
	public setHighWater(value: number): void {
		this._highWater = value;
	}

	/** Restore path. Adopt the captured free list and alive count, after
	 * `setHighWater` has taken the high-water. */
	public restoreHostState(freeIndices: readonly number[], aliveCount: number): void {
		this._freeIndices.length = 0;
		const generations = this._generations;
		for (let i = 0; i < freeIndices.length; i++) {
			const index = freeIndices[i];
			this._freeIndices.push(index);
			// A save of an older version holds the next generation without the mark.
			if (generations[index] >= 0) generations[index] = ~generations[index];
		}
		this._aliveCount = aliveCount;
	}
}
