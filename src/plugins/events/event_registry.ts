/***
 * EventRegistry, the event channels of a world and the clock that ends their events.
 *
 * It holds a channel for each `EventID`, the map from the keys to these ids, and
 * the list of the channels that hold events. `Store` has it in its events slot and
 * calls it through `EventHooks`. `ECS` tells it when an update and a step start and
 * end. `facade.ts` is its surface for the host.
 ***/
import { unsafeCast } from "../../type_primitives";
import { DEV } from "../../dev_flag";
import { EventChannel } from "./event_channel";
import {
	asEventId,
	RESERVED_EVENT_FIELDS,
	type EmptyEventSchema,
	type EventDef,
	type EventHooks,
	type EventPosition,
	type EventReader,
	type EventReaderName,
	type EventShape,
	type SavedEventPosition,
	type SavedEvents,
	type SavedUnread
} from "../../core/ecs/event";
import type { Heard, ReaderPosition } from "../../core/ecs/heard";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";
import { wellFormed } from "../../core/ecs/utils/names";

const isReservedEventField = (name: string): boolean =>
	(RESERVED_EVENT_FIELDS as readonly string[]).includes(name);

const reservedFieldError = (field: string): ECSError =>
	new ECSError(
		ECS_ERROR.FIELD_NOT_REGISTERED,
		`Cannot register event field "${field}": the name is reserved, because the reader ` +
			`of an event can't hold a column under it. Rename the field.`,
		{ field }
	);

export interface EventHost {
	readonly changeTick: number;
	readonly heard: Heard | null;
	advanceChangeTick(): number;
	warn(message: string): void;
}

const NO_HOST: EventHost = {
	changeTick: 1,
	heard: null,
	advanceChangeTick: () => 1,
	warn: () => {}
};

interface Unread {
	readonly reader: ReaderPosition;
	readonly end: number;
	readonly spans: ReadonlyMap<number, readonly number[]>;
}

interface OpenFlush {
	readonly heard: Heard;
	readonly outer: OpenFlush | null;
	readonly held: Map<EventChannel, number>;
}

export class EventRegistry implements EventHooks {
	private readonly _channels: EventChannel[] = [];
	private readonly _listed: number[] = [];
	private _nextEventId = 0;

	private _hostRun = 0;
	private _whole = true;
	private _pausedAfter = Infinity;
	private _inStep = false;
	private _stepStart = 0;
	private _lastStep = 0;
	private _floor = 0;
	private _goneBefore = 0;

	private _unread: Map<number, Unread> | null = null;
	private _flush: OpenFlush | null = null;

	private readonly _warned = DEV ? new WeakMap<object, Set<EventChannel>>() : null;

	private readonly _defsByKey: Map<symbol, EventDef<any>> = new Map();

	constructor(private readonly _host: EventHost = NO_HOST) {}

	public register<S extends EventShape<S>>(
		fields: readonly (keyof S & string)[],
		name = ""
	): EventDef<S> {
		// contract: EVENT-13
		const names: string[] = [...fields];
		// contract: EVENT-14, EVENT-22
		for (const field of names) if (isReservedEventField(field)) throw reservedFieldError(field);
		const id = asEventId(this._nextEventId++);
		this._channels.push(new EventChannel(name, names));
		return unsafeCast<EventDef<S>>(id);
	}

	public emit(def: EventDef<any>, values: Record<string, number>): void {
		const id = def as unknown as number;
		const channel = this._channels[id];
		if (!channel.ready) this._list(id);
		channel.emit(values, this._host.changeTick);
	}

	public emitSignal(def: EventDef<EmptyEventSchema>): void {
		const id = def as unknown as number;
		const channel = this._channels[id];
		if (!channel.ready) this._list(id);
		channel.emitSignal(this._host.changeTick);
	}

	private _list(id: number): void {
		const channel = this._channels[id];
		channel.ready = true;
		if (!channel.listed) {
			channel.listed = true;
			this._listed.push(id);
		}
		// contract: EVENT-7
		if (this._flush === null) return;
		const { copied, reads } = this._flush.heard;
		const last = copied.get(id);
		this._flush.held.set(
			channel,
			channel.holdBack(last === undefined || (reads.get(id) ?? 0) > last)
		);
		copied.set(id, this._host.changeTick);
	}

	// contract: EVENT-26
	public flushBegan(heard: Heard): void {
		this._flush = { heard, outer: this._flush, held: new Map() };
		for (const id of this._listed) this._channels[id].ready = false;
	}

	public flushEnded(): void {
		const { outer, held } = this._flush!;
		this._flush = outer;
		for (const [channel, mark] of held) channel.holdOn(mark);
		for (const id of this._listed) {
			const channel = this._channels[id];
			channel.ready = outer === null || outer.held.has(channel);
		}
	}

	// contract: EVENT-26
	public runEnded(heard: Heard, end: number, reader: ReaderPosition): void {
		const spans = new Map<number, readonly number[]>();
		let emitted = false;
		for (const id of this._listed) {
			const channel = this._channels[id];
			if (channel.newest <= heard.tick) continue;
			emitted = true;
			const unread = channel.spansWithEvents(heard.spans, heard.reads.get(id) ?? 0);
			if (unread.length > 0) spans.set(id, unread);
		}
		if (emitted) (this._unread ??= new Map()).set(heard.tick, { reader, end, spans });
	}

	public reader<S extends EventShape<S>>(def: EventDef<S>, since = 0): EventReader<S> {
		const id = def as unknown as number;
		const channel = this._channels[id];
		const { heard } = this._host;
		if (this._unread !== null || heard !== null) {
			// contract: EVENT-26
			if (heard !== null && heard.spans.length > 0) heard.reads.set(id, this._host.changeTick);
			const unread = this._unread?.get(since);
			const spans = unread?.spans.get(id);
			if (spans !== undefined)
				return channel.unread(
					spans,
					unread!.end,
					this._inStep ? this._floor : -1
				) as EventReader<S>;
			since = unread?.end ?? since;
		}
		const reader = this._inStep ? channel.afterInStep(since, this._floor) : channel.after(since);
		return reader as EventReader<S>;
	}

	public hostReader<S extends EventShape<S>>(def: EventDef<S>): EventReader<S> {
		const channel = this._channels[def as unknown as number];
		// contract: EVENT-20
		if (DEV && channel.hostMissed() && this._first(this, channel)) {
			this._host.warn(
				`ecs.events.read: events of '${channel.name}' are gone since the last read of the host. ` +
					"An event waits for one whole update. Read in every update and test the condition after it"
			);
		}
		return channel.forHost(this._hostRun) as EventReader<S>;
	}

	// contract: EVENT-20
	public checkMissed(def: EventDef<any>, since: number, system: EventReaderName): void {
		const id = def as unknown as number;
		const channel = this._channels[id];
		if (since === 0) return;
		const unread = this._unread?.get(since);
		if (unread !== undefined) since = unread.spans.get(id)?.[0] ?? unread.end;
		const missed = this._inStep
			? channel.missedInStep(Math.max(since, this._goneBefore), this._floor)
			: channel.missed(since);
		if (!missed || !this._first(system, channel)) return;
		const every = this._inStep ? "step" : "update";
		this._host.warn(
			`readEvents: runIf skipped system '${system.name ?? `system_${system.id}`}', and events of ` +
				`'${channel.name}' are gone since its previous run. An event waits for one whole ${every}. ` +
				`Run the system in every ${every} and test the condition in its body`
		);
	}

	private _first(reader: object, channel: EventChannel): boolean {
		let channels = this._warned!.get(reader);
		if (channels === undefined) this._warned!.set(reader, (channels = new Set()));
		if (channels.has(channel)) return false;
		channels.add(channel);
		return true;
	}

	// contract: EVENT-6
	public beginUpdate(dt: number, steps: boolean): void {
		this._hostRun++;
		const channels = this._channels;
		const listed = this._listed;
		let kept = 0;
		for (let i = 0; i < listed.length; i++) {
			const channel = channels[listed[i]];
			// contract: EVENT-2
			if (this._whole) channel.next(steps, this._lastStep, this._pausedAfter);
			else channel.joinHost(steps, this._lastStep);
			if (channel.count > 0) listed[kept++] = listed[i];
			else channel.listed = channel.ready = false;
		}
		// contract: PRIMITIVE-9
		while (listed.length > kept) listed.pop();
		if (this._unread !== null) {
			for (const [tick, { reader }] of this._unread)
				if (reader.lastRunTick !== tick) this._unread.delete(tick);
			if (this._unread.size === 0) this._unread = null;
		}
		// contract: EVENT-4
		if (dt > 0) this._pausedAfter = Infinity;
		else if (this._pausedAfter === Infinity) this._pausedAfter = this._host.changeTick;
		this._whole = false;
	}

	public beginStep(): void {
		this._inStep = true;
		this._floor = this._lastStep;
		this._stepStart = this._host.changeTick;
	}

	public endStep(): void {
		this._inStep = false;
		// contract: EVENT-3
		this._lastStep = this._stepStart;
	}

	public endUpdate(whole: boolean): void {
		// contract: EVENT-6
		this._hostRun++;
		this._inStep = false;
		this._whole = whole;
		// contract: EVENT-5
		if (!whole) this.dropAfter(0);
	}

	public dropAfter(tick: number): void {
		for (const id of this._listed) this._channels[id].dropAfter(tick);
	}

	public clear(): void {
		for (const channel of this._channels) {
			channel.clear();
			channel.listed = channel.ready = false;
		}
		this._listed.length = 0;
		this._unread = null;
	}

	public devBufferedCount(): number {
		let n = 0;
		for (const id of this._listed) n += this._channels[id].count;
		return n;
	}

	// contract: EVENT-19
	public save(): () => void {
		const { _hostRun, _whole, _pausedAfter, _lastStep, _floor } = this;
		const unread = this._unread === null ? null : new Map(this._unread);
		const channels = this._channels.map((channel) => channel.keep());
		return () => {
			this.clear();
			for (const putBack of channels) putBack();
			this._listAll();
			this._unread = unread;
			Object.assign(this, { _hostRun, _whole, _pausedAfter, _lastStep, _floor });
		};
	}

	private _listAll(): void {
		this._channels.forEach((channel, id) => {
			if (channel.count > 0) this._list(id);
		});
	}

	// contract: EVENT-15, EVENT-16
	public capture(
		systems: readonly EventPosition[],
		observers: readonly EventPosition[]
	): SavedEvents {
		// contract: EVENT-18
		for (const id of this._listed) this._channels[id].endOlder(this._floor);
		const ticks = [...new Set(this._listed.flatMap((id) => this._channels[id].ticks()))].sort(
			(a, b) => a - b
		);
		const rank = (tick: number): number => {
			let low = 0;
			let high = ticks.length;
			while (low < high) {
				const mid = (low + high) >> 1;
				if (ticks[mid] > tick) high = mid;
				else low = mid + 1;
			}
			return low;
		};
		const position = ({ key, tick }: EventPosition): SavedEventPosition => {
			const held = this._unread?.get(tick);
			const unread: SavedUnread[] = [];
			for (const [channel, spans] of held?.spans ?? []) {
				const ranks = spans.map(rank);
				const kept = ranks.filter((_, i) => ranks[i & ~1] < ranks[i | 1]);
				if (kept.length > 0) unread.push({ channel, spans: kept });
			}
			unread.sort((a, b) => a.channel - b.channel);
			return { key, rank: tick === 0 ? null : rank(held?.end ?? tick), unread };
		};
		return {
			ranks: ticks.length,
			whole: this._whole,
			lastStep: rank(this._lastStep),
			floor: rank(this._floor),
			pausedAfter: this._pausedAfter === Infinity ? null : rank(this._pausedAfter),
			channels: this._channels.map((channel) => {
				const saved = channel.save(this._hostRun);
				const rows = saved.rows.map((each) => ({ ...each, ticks: each.ticks.map(rank) }));
				return { ...saved, rows };
			}),
			systems: systems.map(position),
			observers: observers.map(position)
		};
	}

	public restore(
		saved: SavedEvents | null,
		systems: readonly EventPosition[],
		observers: readonly EventPosition[]
	): boolean {
		this.clear();
		let base = this._host.changeTick;
		this._whole = saved?.whole ?? true;
		this._lastStep = base;
		this._floor = base;
		this._goneBefore = base;
		// contract: EVENT-17
		this._pausedAfter = Infinity;
		if (saved === null) return true;

		// contract: EVENT-21
		const list = (names: readonly string[]): string => JSON.stringify(names.map(wellFormed));
		const shape = ({ name, fields }: { name: string; fields: readonly string[] }): string =>
			list([name, ...fields]);
		// contract: EVENT-17, SYSTEM-15
		const same =
			list(saved.systems.map(({ key }) => key)) === list(systems.map(({ key }) => key)) &&
			list(saved.channels.map(shape)) ===
				list(this._channels.map(({ name, fieldNames }) => shape({ name, fields: fieldNames })));
		if (!same) return saved.ranks === 0;

		let own = base;
		for (const { unread } of [...saved.systems, ...saved.observers])
			if (unread.length > 0) base = this._host.advanceChangeTick();
		if (base > own) base = this._host.advanceChangeTick();
		// contract: EVENT-15, EVENT-16
		for (let i = 0; i < saved.ranks; i++) this._host.advanceChangeTick();
		const tick = (rank: number): number => base + rank;
		this._lastStep = tick(saved.lastStep);
		this._floor = tick(saved.floor);
		// contract: EVENT-20
		this._goneBefore = this._floor;
		if (saved.pausedAfter !== null) this._pausedAfter = tick(saved.pausedAfter);
		saved.channels.forEach((channel, id) => {
			this._channels[id].load(channel, this._hostRun, tick);
		});
		this._listAll();
		const put = (reader: EventPosition, from: SavedEventPosition | undefined): void => {
			const rank = from?.rank ?? null;
			const at = rank === null ? 0 : tick(rank);
			reader.put(from === undefined || from.unread.length === 0 ? at : ++own);
			if (from === undefined || from.unread.length === 0) return;
			const spans = new Map(from.unread.map((each) => [each.channel, each.spans.map(tick)]));
			const position = {
				get lastRunTick() {
					return reader.tick;
				}
			};
			(this._unread ??= new Map()).set(own, { reader: position, end: at, spans });
		};
		systems.forEach((system, i) => put(system, saved.systems[i]));

		// contract: OBSERVER-15
		const byKey = new Map<string, SavedEventPosition[]>();
		const add = <T extends { readonly key: string }>(to: Map<string, T[]>, each: T): void => {
			const key = wellFormed(each.key);
			to.set(key, [...(to.get(key) ?? []), each]);
		};
		for (const each of saved.observers) add(byKey, each);
		const live = new Map<string, EventPosition[]>();
		for (const o of observers) add(live, o);
		for (const [key, group] of live) {
			const from = byKey.get(key);
			group.forEach((o, i) => put(o, from?.length === group.length ? from[i] : undefined));
		}
		return true;
	}

	public registerByKey<S extends EventShape<S>>(
		key: symbol,
		fields: readonly (keyof S & string)[]
	): EventDef<S> {
		if (this._defsByKey.has(key)) {
			throw new ECSError(
				ECS_ERROR.EVENT_ALREADY_REGISTERED,
				`event '${key.description ?? "<unnamed>"}' is already registered`,
				{ event: key.description }
			);
		}
		const def = this.register<S>(fields, key.description ?? "<unnamed>");
		this._defsByKey.set(key, def);
		return def;
	}

	public defByKey(key: symbol): EventDef<any> {
		const def = this._defsByKey.get(key);
		if (def === undefined) {
			throw new ECSError(
				ECS_ERROR.EVENT_NOT_REGISTERED,
				`event '${key.description ?? "<unnamed>"}' is not registered, call ecs.events.register(key, fields) at world setup`,
				{ event: key.description }
			);
		}
		return def;
	}

	public hasKey(key: symbol): boolean {
		return this._defsByKey.has(key);
	}
}
