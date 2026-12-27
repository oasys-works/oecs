/***
 * EntityAllocator. The slots behind the entity ids: their generations, the free
 * list and the counts.
 *
 * `Store` owns one, and keeps the archetype and the row of each entity itself.
 * The generations live in the entity index of `../store/entity_index.ts`.
 */

import { ECS_ERROR, ECSError } from "./utils/error";
import {
	createEntityId,
	FIRST_WORN_GENERATION,
	MAX_INDEX,
	MAX_LIVE_GENERATION,
	RETIRED_GENERATION,
	type EntityID
} from "./entity";
import { INITIAL_GENERATION } from "./utils/constants";
import { DEV } from "../../dev_flag";

export interface EntityAllocatorHost {
	readonly grow: (slots: number) => void;
	readonly onUsedUp: () => void;
}

export class EntityAllocator {
	private _generations: Int32Array;
	private _lengthView: Uint32Array;
	private _highWater = 0;
	private readonly _freeIndices: number[] = [];
	private readonly _wornIndices: number[] = [];
	private _aliveCount = 0;
	private readonly _limit: number;
	private readonly _host: EntityAllocatorHost;

	public lastIndex = 0;
	// contract: HASH-10
	public version = 0;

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

	public replantViews(generations: Int32Array, lengthView: Uint32Array): void {
		this._generations = generations;
		this._lengthView = lengthView;
	}

	public get generations(): Int32Array {
		return this._generations;
	}

	public get highWater(): number {
		return this._highWater;
	}

	public get aliveCount(): number {
		return this._aliveCount;
	}

	public get freeIndices(): readonly number[] {
		return this._freeIndices;
	}

	public get wornIndices(): readonly number[] {
		return this._wornIndices;
	}

	// contract: ENTITY-3, ENTITY-6
	public alloc(): EntityID {
		this.version++;
		let index: number;
		let generation: number;
		if (this._freeIndices.length === 0 && this._highWater >= this._limit) this._makeRoom(1, 1);
		const free =
			this._freeIndices.length > 0
				? this._freeIndices
				: this._highWater <= MAX_INDEX
					? null
					: this._wornIndices;
		if (free !== null) {
			index = free.pop()!;
			generation = ~this._generations[index];
			this._generations[index] = generation;
		} else {
			index = this._highWater++;
			this._generations[index] = INITIAL_GENERATION;
			generation = INITIAL_GENERATION;
			this._lengthView[0] = this._highWater;
		}
		this._aliveCount++;
		this.lastIndex = index;
		return createEntityId(index, generation);
	}

	// contract: ENTITY-5
	public assertCapacity(count: number): void {
		const fresh = count - this._freeIndices.length;
		if (fresh > 0 && this._highWater + fresh > this._limit) this._makeRoom(count, fresh);
	}

	public get isSpent(): boolean {
		return this._freeIndices.length === 0 && this._highWater >= this._limit;
	}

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

	// contract: ENTITY-4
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
		// contract: ENTITY-19
		if (needed > MAX_INDEX + 1 + this._wornIndices.length) {
			throw new ECSError(
				ECS_ERROR.EID_MAX_INDEX_OVERFLOW,
				`Cannot spawn ${count} more: of the ${MAX_INDEX + 1} entity slots that ids can name, ${alive} hold an entity and ${this.retiredCount} are retired. ` +
					`A slot retires after ${MAX_LIVE_GENERATION} entities, so that no id names two of them. A despawn does not bring it back. Move the entities to a new world`
			);
		}
		return Math.min(needed, MAX_INDEX + 1);
	}

	public get usedUpCount(): number {
		return this._highWater - this._aliveCount - this._freeIndices.length;
	}

	public get retiredCount(): number {
		return this.usedUpCount - this._wornIndices.length;
	}

	// contract: ENTITY-2, ENTITY-3
	public release(index: number, generation: number): void {
		this.version++;
		this._aliveCount--;
		const nextGen = generation + 1;
		if (nextGen < RETIRED_GENERATION) {
			this._generations[index] = ~nextGen;
			if (nextGen < FIRST_WORN_GENERATION) {
				this._freeIndices.push(index);
				return;
			}
			// contract: ENTITY-19
			this._wornIndices.push(index);
		} else {
			this._generations[index] = RETIRED_GENERATION;
		}
		if (DEV) this._host.onUsedUp();
	}

	public isAliveIndex(index: number, generation: number): boolean {
		return index < this._highWater && this._generations[index] === generation;
	}

	public publishLength(): void {
		this._lengthView[0] = this._highWater;
	}

	public snapshotFreeIndices(): number[] {
		return this._wornIndices.concat(this._freeIndices);
	}

	public setHighWater(value: number): void {
		this.version++;
		this._highWater = value;
	}

	public restoreHostState(freeIndices: readonly number[], aliveCount: number): void {
		this.version++;
		this._freeIndices.length = 0;
		this._wornIndices.length = 0;
		const generations = this._generations;
		for (let i = 0; i < freeIndices.length; i++) {
			const index = freeIndices[i];
			// contract: ENTITY-3
			if (generations[index] >= 0) generations[index] = ~generations[index];
			// contract: ENTITY-19
			const worn = ~generations[index] >= FIRST_WORN_GENERATION;
			(worn ? this._wornIndices : this._freeIndices).push(index);
		}
		this._aliveCount = aliveCount;
	}
}
