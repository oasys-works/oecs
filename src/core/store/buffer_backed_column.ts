/**
 * Buffer-backed column. One column of an archetype, as a list over a view of the
 * shared store.
 *
 * `../ecs/archetype.ts` owns the columns and gives each a new view after a growth.
 * `column_store.ts` makes the views.
 */

import type { ColumnBacking } from "../../type_primitives";

import type { AnyTypedArray } from "./column_store";

export class StoreColumnOverflowError extends Error {
	public readonly capacity: number;
	public readonly requested: number;

	constructor(capacity: number, requested: number) {
		super(
			`BufferBackedColumn overflow: requested length ${requested} exceeds capacity ${capacity}`
		);
		this.name = "StoreColumnOverflowError";
		this.capacity = capacity;
		this.requested = requested;
	}
}

export class BufferBackedColumn<T extends AnyTypedArray> implements ColumnBacking<T> {
	private _buf: T;
	private _capacity: number;
	private _len = 0;

	constructor(view: T) {
		this._buf = view;
		this._capacity = view.length;
	}

	public refreshView(newView: T): void {
		if (newView.length < this._len) {
			throw new StoreColumnOverflowError(newView.length, this._len);
		}
		this._buf = newView;
		this._capacity = newView.length;
	}

	public get length(): number {
		return this._len;
	}

	public get capacity(): number {
		return this._capacity;
	}

	public push(value: number): void {
		if (this._len >= this._capacity) {
			throw new StoreColumnOverflowError(this._capacity, this._len + 1);
		}
		this._buf[this._len++] = value;
	}

	public pop(): number {
		return this._buf[--this._len];
	}

	public getAt(i: number): number {
		return this._buf[i];
	}

	public setAt(i: number, value: number): void {
		this._buf[i] = value;
	}

	public swapRemove(i: number): number {
		const removed = this._buf[i];
		this._buf[i] = this._buf[--this._len];
		return removed;
	}

	public clear(): void {
		this._len = 0;
	}

	// contract: PRIMITIVE-11
	public setLength(len: number): void {
		if (len > this._capacity) {
			throw new StoreColumnOverflowError(this._capacity, len);
		}
		this._len = len;
	}

	public get buf(): T {
		return this._buf;
	}

	public view(): T {
		return this._buf.subarray(0, this._len) as unknown as T;
	}

	[Symbol.iterator](): Iterator<number> {
		let i = 0;
		const buf = this._buf;
		const len = this._len;
		return {
			next(): IteratorResult<number> {
				if (i < len) return { value: buf[i++], done: false };
				return { value: 0, done: true };
			}
		};
	}

	// contract: PRIMITIVE-11
	public reserve(capacity: number): void {
		if (capacity > this._capacity) {
			throw new StoreColumnOverflowError(this._capacity, capacity);
		}
	}

	public bulkAppend(src: T, srcOffset: number, count: number): void {
		this.reserve(this._len + count);
		this._buf.set(src.subarray(srcOffset, srcOffset + count) as unknown as T, this._len);
		this._len += count;
	}

	public bulkAppendZeroes(count: number): void {
		this.reserve(this._len + count);
		this._buf.fill(0, this._len, this._len + count);
		this._len += count;
	}

	public bulkAppendValue(value: number, count: number): void {
		this.reserve(this._len + count);
		this._buf.fill(value, this._len, this._len + count);
		this._len += count;
	}
}
