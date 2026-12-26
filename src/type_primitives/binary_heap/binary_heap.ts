/***
 * BinaryHeap. A priority queue over one array. `topological_sort.ts` keeps its
 * ready nodes in one.
 *
 *   root: 0 | children of i: 2i + 1 and 2i + 2 | parent of i: (i - 1) >> 1
 ***/

export type CompareFn<T> = (a: T, b: T) => number;

export class BinaryHeap<T> {
	private readonly _compare: CompareFn<T>;
	private readonly _data: T[] = [];

	constructor(compare: CompareFn<T>) {
		this._compare = compare;
	}

	public get size(): number {
		return this._data.length;
	}

	/** Returns the highest-priority element without removing it, or undefined if empty. */
	public peek(): T | undefined {
		return this._data[0];
	}

	/** Inserts a value and restores heap order by sifting up. O(log n). */
	public push(value: T): void {
		this._data.push(value);
		this._siftUp(this._data.length - 1);
	}

	/** Removes and returns the highest-priority element, or undefined if empty. O(log n). */
	public pop(): T | undefined {
		const data = this._data;
		const len = data.length;
		if (len === 0) return undefined;

		const top = data[0];
		const last = data.pop()!;
		if (data.length > 0) {
			data[0] = last;
			this._siftDown(0);
		}
		return top;
	}

	/** Removes all elements. O(1). */
	public clear(): void {
		this._data.length = 0;
	}

	private _siftUp(index: number): void {
		const data = this._data;
		const compare = this._compare;
		const value = data[index];

		while (index > 0) {
			const parent = (index - 1) >> 1;
			if (compare(value, data[parent]) >= 0) break;
			data[index] = data[parent];
			index = parent;
		}
		data[index] = value;
	}

	private _siftDown(index: number): void {
		const data = this._data;
		const compare = this._compare;
		const len = data.length;
		const half = len >> 1;
		const value = data[index];

		while (index < half) {
			let best = (index << 1) + 1;
			const right = best + 1;

			if (right < len && compare(data[right], data[best]) < 0) {
				best = right;
			}

			if (compare(data[best], value) >= 0) break;
			data[index] = data[best];
			index = best;
		}
		data[index] = value;
	}
}
