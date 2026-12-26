/***
 * EventChannel, the events of one key that still wait for a reader.
 *
 * They are in three `EventRows`. `_now` has the events of this update and of the
 * host after it, `_before` the ones of the update before, and `_older` the ones
 * that only the fixed loop still gets. A signal is a channel without a field.
 *
 * `event_registry.ts` owns the channels, and tells them when an update starts.
 ***/

import { DEV } from "../../dev_flag";
import { changedByGetterError } from "../../core/ecs/value_read";
import { ECSError, ECS_ERROR } from "../../core/ecs/utils/error";
import type { EventReader, SavedEventChannel, SavedEventRows } from "../../core/ecs/event";
import { EventRows } from "./event_rows";

const missingFieldError = (field: string): ECSError =>
	new ECSError(ECS_ERROR.FIELD_NOT_REGISTERED, `emit: event field "${field}" missing from values`);

// contract: EVENT-11
function holdsField(values: object, name: string): boolean {
	if (!(name in values)) return false;
	if (!(name in Object.prototype)) return true;
	for (let o: object | null = values; o !== null; o = Object.getPrototypeOf(o) as object | null) {
		const member = Object.getOwnPropertyDescriptor(o, name);
		if (member === undefined) continue;
		if (o === Object.prototype) return false;
		const value: unknown = member.value;
		return !(name === "constructor" && typeof value === "function" && value.prototype === o);
	}
	return true;
}

const NEVER = -1;

export class EventChannel {
	public listed = false;
	private _now: EventRows;
	private _before: EventRows;
	private readonly _older: EventRows;
	private readonly _open: EventRows[] = [];
	private readonly _spare: EventRows[] = [];
	private _hostRead = NEVER;
	private _hostStart = 0;
	private _hostRun = 0;
	private _gone = 0;
	private _goneInStep = 0;
	private _emitting = false;

	constructor(
		public readonly name: string,
		public readonly fieldNames: readonly string[]
	) {
		this._now = new EventRows(fieldNames);
		this._before = new EventRows(fieldNames);
		this._older = new EventRows(fieldNames);
	}

	public get count(): number {
		return this._older.count + this._before.count + this._now.count;
	}

	public emit(values: Record<string, number>, tick: number): void {
		const names = this.fieldNames;
		const now = this._now;
		const cols = now.columns;
		if (DEV) {
			for (let i = 0; i < names.length; i++) {
				// contract: EVENT-11
				if (!holdsField(values, names[i])) throw missingFieldError(names[i]);
			}
			// contract: EVENT-12
			if (this._emitting) throw changedByGetterError("emit");
			this._emitting = true;
		}
		try {
			for (let i = 0; i < names.length; i++) cols[i].push(values[names[i]]);
		} catch (error) {
			// contract: EVENT-10
			for (let i = 0; i < cols.length; i++) cols[i].length = now.count;
			if (DEV) this._emitting = false;
			throw error;
		}
		if (DEV) this._emitting = false;
		now.add(tick);
		if (this._open.length !== 0) this._showLast();
	}

	public emitSignal(tick: number): void {
		// contract: EVENT-11
		if (DEV && this.fieldNames.length > 0) throw missingFieldError(this.fieldNames[0]);
		this._now.add(tick);
		if (this._open.length !== 0) this._showLast();
	}

	// contract: EVENT-7
	private _showLast(): void {
		const now = this._now;
		for (let i = 0; i < this._open.length; i++) this._open[i].show(now, now.count - 1, now.count);
	}

	// contract: EVENT-1, EVENT-2
	public after(since: number): EventReader<any> {
		const now = this._now;
		if (since >= this._before.lastTick && since < now.firstTick) return now.reader;
		return this._from(Math.max(this._before.first, this._indexAfter(since)));
	}

	// contract: EVENT-1, EVENT-3
	public afterInStep(since: number, floor: number): EventReader<any> {
		return this._from(this._indexAfter(Math.max(since, floor)));
	}

	// contract: EVENT-2, EVENT-6
	public forHost(run: number): EventReader<any> {
		if (this._hostRun !== run) {
			this._hostRun = run;
			this._hostStart = Math.max(0, this._hostRead);
		}
		this._hostRead = this._now.first + this._now.count;
		return this._from(Math.max(this._before.first, this._hostStart));
	}

	public hostMissed(): boolean {
		return this._hostRead !== NEVER && this._hostRead < this._before.first;
	}

	public missed(since: number): boolean {
		return this._gone > since;
	}

	public missedInStep(since: number, floor: number): boolean {
		return this._goneInStep > since || this._indexAfter(since) < this._indexAfter(floor);
	}

	private _indexAfter(tick: number): number {
		const now = this._now;
		const inNow = now.upTo(tick);
		if (inNow > 0) return now.first + inNow;
		const before = this._before;
		const inBefore = before.upTo(tick);
		if (inBefore > 0) return before.first + inBefore;
		return this._older.first + this._older.upTo(tick);
	}

	private _from(start: number): EventReader<any> {
		const now = this._now;
		if (start === now.first) return now.reader;
		const open = this._open;
		for (let i = 0; i < open.length; i++) if (open[i].first === start) return open[i].reader;

		const before = this._before;
		// contract: EVENT-9
		let rows = before;
		if (start !== before.first) {
			rows = this._spare.pop() ?? new EventRows(this.fieldNames);
			rows.first = start;
			const older = this._older;
			if (start < before.first) rows.show(older, start - older.first, older.count);
			if (start < now.first) rows.show(before, Math.max(0, start - before.first), before.count);
		}
		rows.show(now, Math.max(0, start - now.first), now.count);
		open.push(rows);
		return rows.reader;
	}

	private _close(): void {
		const open = this._open;
		while (open.length > 0) {
			const rows = open.pop()!;
			// contract: EVENT-9
			if (rows === this._before) rows.cut(rows.count);
			else {
				rows.cut(0);
				this._spare.push(rows);
			}
		}
	}

	// contract: EVENT-2
	public next(steps: boolean, step: number, pause: number): void {
		this._close();
		this._endOlder(steps, step);
		const older = this._older;
		const before = this._before;
		if (steps) {
			const inBefore = before.upTo(step);
			if (inBefore > 0) this._goneInStep = before.tickOf(inBefore - 1);
			// contract: EVENT-3, EVENT-4
			older.append(before, inBefore, Math.max(inBefore, before.upTo(pause)));
		}
		if (before.count > 0) this._gone = before.lastTick;
		before.cut(0);
		this._before = this._now;
		this._now = before;
		this._number();
	}

	// contract: EVENT-2, EVENT-3
	public joinHost(steps: boolean, step: number): void {
		this._close();
		this._endOlder(steps, step);
		this._before.append(this._now, 0, this._now.count);
		this._now.cut(0);
		this._number();
	}

	// contract: EVENT-3
	private _endOlder(steps: boolean, step: number): void {
		const older = this._older;
		if (!steps) older.cut(0);
		else if (older.count > 0 && older.lastTick <= step) {
			this._goneInStep = older.lastTick;
			older.cut(0);
		}
	}

	public endOlder(step: number): void {
		this._endOlder(true, step);
		this._number();
	}

	// contract: EVENT-8
	private _number(): void {
		const before = this._before;
		this._older.first = before.first - this._older.count;
		this._now.first = before.first + before.count;
	}

	// contract: EVENT-5
	public dropAfter(tick: number): void {
		this._close();
		this._now.cut(this._now.upTo(tick));
		this._hostRead = Math.min(this._hostRead, this._now.first + this._now.count);
	}

	public clear(): void {
		this._close();
		for (const rows of this._rows()) rows.cut(0);
		this._number();
		// contract: EVENT-20
		this._gone = 0;
		this._goneInStep = 0;
		if (this._hostRead !== NEVER) this._hostRead = this._now.first;
		this._hostStart = this._now.first;
	}

	public ticks(): number[] {
		return this._rows().flatMap((rows) => [...rows.ticks()]);
	}

	// contract: EVENT-15
	public save(run: number): SavedEventChannel {
		const { first } = this._before;
		return {
			name: this.name,
			fields: this.fieldNames,
			rows: this._rows().map((rows) => rows.save()),
			hostRead: this._hostRead === NEVER ? null : Math.max(0, this._hostRead - first),
			hostStart: this._hostRun === run ? Math.max(0, this._hostStart - first) : null
		};
	}

	// contract: EVENT-15
	public load(saved: SavedEventChannel, run: number, tick: (saved: number) => number): void {
		this.clear();
		this._loadRows(saved.rows, 0, tick);
		const { first } = this._before;
		this._hostRead = saved.hostRead === null ? NEVER : first + saved.hostRead;
		this._hostStart = first + (saved.hostStart ?? 0);
		this._hostRun = saved.hostStart === null ? run - 1 : run;
	}

	// contract: EVENT-19
	public keep(): () => void {
		const rows = this._rows().map((each) => each.save());
		const { first } = this._older;
		const { _hostRead, _hostStart, _hostRun, _gone, _goneInStep } = this;
		return () => {
			this.clear();
			this._loadRows(rows, first, (tick) => tick);
			Object.assign(this, { _hostRead, _hostStart, _hostRun, _gone, _goneInStep });
		};
	}

	private _loadRows(
		saved: readonly SavedEventRows[],
		first: number,
		tick: (saved: number) => number
	): void {
		this._rows().forEach((rows, i) => rows.load(saved[i], tick));
		this._before.first = first + this._older.count;
		this._number();
	}

	private _rows(): EventRows[] {
		return [this._older, this._before, this._now];
	}
}
