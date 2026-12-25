/***
 * EventRows, a run of events in the order of emission.
 *
 * Each field is a separate `number[]` column, matching the component pattern,
 * and a reader object exposes the named columns plus a length. The rows with
 * the same change tick share one mark, so an emit in a loop adds no mark.
 ***/

import { shrinkArray } from "../../core/ecs/utils/arrays";
import type { EventReader, EventSchema, SavedEventRows } from "../../core/ecs/event";

export class EventRows {
	public readonly columns: number[][] = [];
	// any: type-erased storage, the schema is lost in the registry's channel array
	public readonly reader: EventReader<any>;
	/** The number in the channel of row 0. */
	public first = 0;
	/** The rows that belong here. A reader of the previous update can hold more,
	 * see `EventChannel.from`. */
	public count = 0;
	/** The change tick of the oldest row. Without rows it means nothing. */
	public firstTick = 0;
	/** The change tick of the newest row, 0 for none. */
	public lastTick = 0;
	private readonly _markTicks: number[] = [];
	private readonly _markRows: number[] = [];
	// The one mutable view of the reader's `length`. The public type declares it
	// readonly, because several readers can hold one reader object.
	private readonly _readerLen: { length: number };

	constructor(fieldNames: readonly string[]) {
		const columnsByField: Record<string, ReadonlyArray<number>> = {};
		for (const name of fieldNames) {
			const column: number[] = [];
			this.columns.push(column);
			columnsByField[name] = column;
		}
		// boundary: assemble the dynamic per-field columns into EventReader's mapped shape.
		const reader = { length: 0, ...columnsByField };
		this._readerLen = reader;
		this.reader = reader as EventReader<EventSchema>;
	}

	/** Count the row that the caller pushed onto each column. */
	public add(tick: number): void {
		if (tick !== this.lastTick) this._mark(tick);
		this.count++;
		this._readerLen.length++;
	}

	private _mark(tick: number): void {
		if (this.lastTick === 0) this.firstTick = tick;
		this._markTicks.push(tick);
		this._markRows.push(this.count);
		this.lastTick = tick;
	}

	/** Show the rows `[from, to)` of `src` after the own rows. */
	public show(src: EventRows, from: number, to: number): void {
		const { columns } = this;
		for (let c = 0; c < columns.length; c++) {
			const into = columns[c];
			const values = src.columns[c];
			for (let i = from; i < to; i++) into.push(values[i]);
		}
		this._readerLen.length += to - from;
	}

	/** Take the rows `[from, to)` of `src`, with their ticks. */
	public append(src: EventRows, from: number, to: number): void {
		const ticks = src._markTicks;
		const rows = src._markRows;
		for (let m = 0; m < ticks.length && rows[m] < to; m++) {
			const start = Math.max(from, rows[m]);
			const end = Math.min(to, m + 1 < rows.length ? rows[m + 1] : src.count);
			if (start >= end) continue;
			if (ticks[m] !== this.lastTick) this._mark(ticks[m]);
			this.count += end - start;
		}
		this.show(src, from, to);
	}

	/** How many rows have a tick of at most `tick`. They are the first ones. */
	public upTo(tick: number): number {
		if (tick >= this.lastTick) return this.count;
		const ticks = this._markTicks;
		let low = 0;
		let high = ticks.length - 1;
		while (low < high) {
			const mid = (low + high) >> 1;
			if (ticks[mid] > tick) high = mid;
			else low = mid + 1;
		}
		return this._markRows[low];
	}

	/** The change tick of the row `row`. */
	public tickOf(row: number): number {
		const rows = this._markRows;
		let m = rows.length - 1;
		while (rows[m] > row) m--;
		return this._markTicks[m];
	}

	/** Keep the first `count` rows, and show no others. */
	public cut(count: number): void {
		for (let c = 0; c < this.columns.length; c++) shrinkArray(this.columns[c], count);
		const ticks = this._markTicks;
		const rows = this._markRows;
		while (rows.length > 0 && rows[rows.length - 1] >= count) {
			rows.pop();
			ticks.pop();
		}
		this.lastTick = ticks.length === 0 ? 0 : ticks[ticks.length - 1];
		this.count = count;
		this._readerLen.length = count;
	}

	public ticks(): readonly number[] {
		return this._markTicks;
	}

	public save(): SavedEventRows {
		return {
			columns: this.columns.map((column) => column.slice(0, this.count)),
			ticks: this._markTicks.slice(),
			starts: this._markRows.slice(),
			count: this.count
		};
	}

	/** Take the rows of `saved`. `tick` turns a saved tick into one of this world. */
	public load(saved: SavedEventRows, tick: (saved: number) => number): void {
		this.cut(0);
		saved.columns.forEach((values, c) => {
			for (const value of values) this.columns[c].push(value);
		});
		saved.ticks.forEach((at, m) => {
			if (m === 0) this.firstTick = tick(at);
			this._markTicks.push(tick(at));
			this._markRows.push(saved.starts[m]);
			this.lastTick = tick(at);
		});
		this.count = saved.count;
		this._readerLen.length = saved.count;
	}
}
