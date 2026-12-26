/***
 * SparseSet. O(1) integer-key set with cache-friendly dense iteration.
 *
 * Keys are non-negative integers. A dense number[] holds members packed
 * at 0..size-1 for linear iteration. A sparse number[] maps
 * key → dense index, so has, add and delete are each O(1).
 *
 * Membership is verified by cross-referencing dense[sparse[key]] === key,
 * so stale sparse entries are harmless (no clearing needed on delete).
 * Deletion uses swap-and-pop to keep data contiguous.
 *
 ***/

import { DEV } from "../../dev_flag";
import { assertKey } from "./key";
import { OpenLoops, RowLoop } from "./loops";

class SparseSetIterator implements IterableIterator<number> {
	private readonly _dense: readonly number[];
	private readonly _loop: RowLoop;
	private _row = 0;

	constructor(dense: readonly number[], loops: OpenLoops) {
		this._dense = dense;
		this._loop = new RowLoop(loops);
	}

	next(): IteratorResult<number> {
		const dense = this._dense;
		const loop = this._loop;
		let row = this._row;
		let next = row + 1;
		if (loop.ahead.next !== null || row >= dense.length) {
			row = loop.turn(row, dense.length);
			next = loop.row;
		}
		this._row = next;
		// One literal for both cases, because V8 then allocates no result in a warm loop.
		const done = row < 0;
		return { value: done ? undefined : dense[row], done } as IteratorResult<number>;
	}

	return(): IteratorResult<number> {
		this._loop.end();
		return { value: undefined, done: true };
	}

	[Symbol.iterator](): this {
		return this;
	}
}

export class SparseSet {
	private _dense: number[] = [];
	private _sparse: number[] = [];
	private readonly _loops = new OpenLoops();

	public get size(): number {
		return this._dense.length;
	}

	public get values(): readonly number[] {
		return this._dense;
	}

	public has(key: number): boolean {
		if (DEV) assertKey(key, "SparseSet.has");
		return this._dense[this._sparse[key]] === key;
	}

	public add(key: number): void {
		if (DEV) assertKey(key, "SparseSet.add");
		if (this.has(key)) return;
		this._sparse[key] = this._dense.length;
		this._dense.push(key);
	}

	public delete(key: number): boolean {
		if (DEV) assertKey(key, "SparseSet.delete");
		if (!this.has(key)) return false;
		const row = this._sparse[key];
		const last = this._dense[this._dense.length - 1];
		// Swap the last element into the deleted slot, then pop
		this._dense[row] = last;
		this._sparse[last] = row;
		this._dense.pop();
		this._loops.moved(row, this._dense.length);
		return true;
	}

	public clear(): void {
		this._dense.length = 0;
		this._sparse.length = 0;
		this._loops.moved(0, 0);
	}

	[Symbol.iterator](): Iterator<number> {
		return new SparseSetIterator(this._dense, this._loops);
	}
}
