/***
 * SparseMap. O(1) integer-keyed map with cache-friendly dense iteration.
 *
 * Keys are non-negative integers. Two parallel dense arrays (keys + values)
 * enable linear iteration. A sparse number[] maps key → dense index, so get,
 * set and delete are each O(1).
 *
 * Membership is verified by cross-referencing dense_keys[sparse[key]] === key,
 * so stale sparse entries are harmless. Deletion uses swap-and-pop.
 *
 ***/

import { DEV } from "../../dev_flag";
import { assertKey } from "../sparse_set/key";
import { OpenLoops, RowLoop } from "../sparse_set/loops";

class SparseMapIterator<V> implements IterableIterator<[number, V]> {
	private readonly _keys: readonly number[];
	private readonly _vals: readonly V[];
	private readonly _loop: RowLoop;
	private _row = 0;

	constructor(keys: readonly number[], vals: readonly V[], loops: OpenLoops) {
		this._keys = keys;
		this._vals = vals;
		this._loop = new RowLoop(loops);
	}

	next(): IteratorResult<[number, V]> {
		const keys = this._keys;
		const loop = this._loop;
		let row = this._row;
		let next = row + 1;
		if (loop.ahead.next !== null || row >= keys.length) {
			row = loop.turn(row, keys.length);
			next = loop.row;
		}
		this._row = next;
		const done = row < 0;
		return {
			value: done ? undefined : [keys[row], this._vals[row]],
			done
		} as IteratorResult<[number, V]>;
	}

	return(): IteratorResult<[number, V]> {
		this._loop.end();
		return { value: undefined, done: true };
	}

	[Symbol.iterator](): this {
		return this;
	}
}

export class SparseMap<V> {
	private _denseKeys: number[] = [];
	private _denseVals: V[] = [];
	private _sparse: number[] = [];
	private readonly _loops = new OpenLoops();

	public get size(): number {
		return this._denseKeys.length;
	}

	public get keys(): readonly number[] {
		return this._denseKeys;
	}

	public has(key: number): boolean {
		if (DEV) assertKey(key, "SparseMap.has");
		return this._denseKeys[this._sparse[key]] === key;
	}

	public get(key: number): V | undefined {
		if (DEV) assertKey(key, "SparseMap.get");
		return this.has(key) ? this._denseVals[this._sparse[key]] : undefined;
	}

	public set(key: number, value: V): void {
		if (DEV) assertKey(key, "SparseMap.set");
		if (this.has(key)) {
			this._denseVals[this._sparse[key]] = value;
			return;
		}
		this._sparse[key] = this._denseKeys.length;
		this._denseKeys.push(key);
		this._denseVals.push(value);
	}

	public delete(key: number): boolean {
		if (DEV) assertKey(key, "SparseMap.delete");
		if (!this.has(key)) return false;
		const row = this._sparse[key];
		const lastKey = this._denseKeys[this._denseKeys.length - 1];
		// Swap-and-pop: move last entry into the deleted slot
		this._denseKeys[row] = lastKey;
		this._denseVals[row] = this._denseVals[this._denseVals.length - 1];
		this._sparse[lastKey] = row;
		this._denseKeys.pop();
		this._denseVals.pop();
		this._loops.moved(row, this._denseKeys.length);
		return true;
	}

	public clear(): void {
		this._denseKeys.length = 0;
		this._denseVals.length = 0;
		this._sparse.length = 0;
		this._loops.moved(0, 0);
	}

	public forEach(fn: (key: number, value: V) => void): void {
		const keys = this._denseKeys;
		const vals = this._denseVals;
		const loop = new RowLoop(this._loops);
		let next = 0;
		try {
			for (;;) {
				let row = next++;
				if (loop.ahead.next !== null || row >= keys.length) {
					row = loop.turn(row, keys.length);
					if (row < 0) break;
					next = loop.row;
				}
				fn(keys[row], vals[row]);
			}
		} finally {
			loop.end();
		}
	}

	[Symbol.iterator](): Iterator<[number, V]> {
		return new SparseMapIterator(this._denseKeys, this._denseVals, this._loops);
	}
}
