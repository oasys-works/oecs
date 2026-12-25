/***
 * EventRegistry, the event channels and the clock that ends their events.
 *
 * Owns the `EventChannel` array (parallel, indexed by EventID), the
 * symbol-key → def map behind `eventKey` and `signalKey` registration, and the
 * list of the channels that hold events. The store holds this registry in its
 * events slot and calls it through the `EventHooks` seam.
 *
 * An event carries the change tick of its emit. The schedule and the observer
 * registry keep the tick at the end of each run. A reader passes the tick of its
 * previous run, and it gets the events above it.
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
	type SavedEvents
} from "../../core/ecs/event";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";

const isReservedEventField = (name: string): boolean =>
	(RESERVED_EVENT_FIELDS as readonly string[]).includes(name);

const reservedFieldError = (field: string): ECSError =>
	new ECSError(
		ECS_ERROR.FIELD_NOT_REGISTERED,
		`Cannot register event field "${field}": the name is reserved, because the reader ` +
			`of an event can't hold a column under it. Rename the field.`,
		{ field }
	);

/** What the registry reads of the store. */
export interface EventHost {
	readonly changeTick: number;
	advanceChangeTick(): number;
	warn(message: string): void;
}

const NO_HOST: EventHost = { changeTick: 1, advanceChangeTick: () => 1, warn: () => {} };

export class EventRegistry implements EventHooks {
	// Parallel array indexed by EventID.
	private readonly _channels: EventChannel[] = [];
	// IDs of the channels that hold events, so an update walks only these.
	private readonly _listed: number[] = [];
	private _nextEventId = 0;

	/** Grows at the start and at the end of an update: one value, one run of the host. */
	private _hostRun = 0;
	/** The previous update did not throw. */
	private _whole = true;
	/** The events after this tick are from a pause. */
	private _pausedAfter = Infinity;
	private _inStep = false;
	private _stepStart = 0;
	/** The change tick at the start of the last whole step, and of the last one
	 * before the running step. */
	private _lastStep = 0;
	private _floor = 0;
	/** DEV-only: for a step, the events up to here went away before a restore. */
	private _goneBefore = 0;

	// DEV-only: the channels that each reader was warned about.
	private readonly _warned = DEV ? new WeakMap<object, Set<EventChannel>>() : null;

	// any: type-erased. EventDef<F> phantom is lost in the map, recovered by
	// callers via EventKey<F>
	private readonly _defsByKey: Map<symbol, EventDef<any>> = new Map();

	constructor(private readonly _host: EventHost = NO_HOST) {}

	public register<S extends EventShape<S>>(
		fields: readonly (keyof S & string)[],
		name = ""
	): EventDef<S> {
		const names: string[] = [...fields];
		for (const field of names) if (isReservedEventField(field)) throw reservedFieldError(field);
		const id = asEventId(this._nextEventId++);
		this._channels.push(new EventChannel(name, names));
		return unsafeCast<EventDef<S>>(id);
	}

	public emit(def: EventDef<any>, values: Record<string, number>): void {
		const id = def as unknown as number;
		const channel = this._channels[id];
		channel.emit(values, this._host.changeTick);
		if (!channel.listed) this._list(id);
	}

	public emitSignal(def: EventDef<EmptyEventSchema>): void {
		const id = def as unknown as number;
		const channel = this._channels[id];
		channel.emitSignal(this._host.changeTick);
		if (!channel.listed) this._list(id);
	}

	private _list(id: number): void {
		this._channels[id].listed = true;
		this._listed.push(id);
	}

	public reader<S extends EventShape<S>>(def: EventDef<S>, since = 0): EventReader<S> {
		const channel = this._channels[def as unknown as number];
		const reader = this._inStep ? channel.afterInStep(since, this._floor) : channel.after(since);
		return reader as EventReader<S>;
	}

	public hostReader<S extends EventShape<S>>(def: EventDef<S>): EventReader<S> {
		const channel = this._channels[def as unknown as number];
		if (DEV && channel.hostMissed() && this._first(this, channel)) {
			this._host.warn(
				`ecs.events.read: events of '${channel.name}' are gone since the last read of the host. ` +
					"An event waits for one whole update. Read in every update and test the condition after it"
			);
		}
		return channel.forHost(this._hostRun) as EventReader<S>;
	}

	public checkMissed(def: EventDef<any>, since: number, system: EventReaderName): void {
		const channel = this._channels[def as unknown as number];
		// No previous run.
		if (since === 0) return;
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

	public beginUpdate(dt: number, steps: boolean): void {
		this._hostRun++;
		const channels = this._channels;
		const listed = this._listed;
		let kept = 0;
		for (let i = 0; i < listed.length; i++) {
			const channel = channels[listed[i]];
			if (this._whole) channel.next(steps, this._lastStep, this._pausedAfter);
			else channel.joinHost(steps, this._lastStep);
			if (channel.count > 0) listed[kept++] = listed[i];
			else channel.listed = false;
		}
		while (listed.length > kept) listed.pop();
		// After the walk, so what the update before a pause's end kept waits for a step.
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
		this._lastStep = this._stepStart;
	}

	public endUpdate(whole: boolean): void {
		this._hostRun++;
		this._inStep = false;
		this._whole = whole;
		if (!whole) this.dropAfter(0);
	}

	public dropAfter(tick: number): void {
		for (const id of this._listed) this._channels[id].dropAfter(tick);
	}

	public clear(): void {
		for (const channel of this._channels) {
			channel.clear();
			channel.listed = false;
		}
		this._listed.length = 0;
	}

	public devBufferedCount(): number {
		let n = 0;
		for (const id of this._listed) n += this._channels[id].count;
		return n;
	}

	public save(): () => void {
		const { _hostRun, _whole, _pausedAfter, _lastStep, _floor } = this;
		const channels = this._channels.map((channel) => channel.keep());
		return () => {
			this.clear();
			for (const putBack of channels) putBack();
			this._listAll();
			Object.assign(this, { _hostRun, _whole, _pausedAfter, _lastStep, _floor });
		};
	}

	private _listAll(): void {
		this._channels.forEach((channel, id) => {
			if (channel.count > 0) this._list(id);
		});
	}

	/** Ticks go out as ranks among the ticks of the events, because the change
	 * tick of another world says nothing about this one. */
	public capture(
		systems: readonly EventPosition[],
		observers: readonly EventPosition[]
	): SavedEvents {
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
		const position = ({ key, tick }: EventPosition) => ({
			key,
			rank: tick === 0 ? null : rank(tick)
		});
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

	/** Take the events of a capture, or none. False when they are for another world. */
	public restore(
		saved: SavedEvents | null,
		systems: readonly EventPosition[],
		observers: readonly EventPosition[]
	): boolean {
		this.clear();
		const base = this._host.changeTick;
		this._whole = saved?.whole ?? true;
		this._lastStep = base;
		this._floor = base;
		this._goneBefore = base;
		this._pausedAfter = Infinity;
		if (saved === null) return true;

		const list = (names: readonly string[]): string => JSON.stringify(names);
		const shape = ({ name, fields }: { name: string; fields: readonly string[] }): string =>
			list([name, ...fields]);
		const same =
			list(saved.systems.map(({ key }) => key)) === list(systems.map(({ key }) => key)) &&
			list(saved.channels.map(shape)) ===
				list(this._channels.map(({ name, fieldNames }) => shape({ name, fields: fieldNames })));
		if (!same) return saved.ranks === 0;

		for (let i = 0; i < saved.ranks; i++) this._host.advanceChangeTick();
		const tick = (rank: number): number => base + rank;
		this._lastStep = tick(saved.lastStep);
		this._floor = tick(saved.floor);
		this._goneBefore = this._floor;
		if (saved.pausedAfter !== null) this._pausedAfter = tick(saved.pausedAfter);
		saved.channels.forEach((channel, id) => {
			this._channels[id].load(channel, this._hostRun, tick);
		});
		this._listAll();
		const put = (position: EventPosition, rank: number | null): void =>
			position.put(rank === null ? 0 : tick(rank));
		systems.forEach((system, i) => put(system, saved.systems[i].rank));

		const byKey = new Map<string, (number | null)[]>();
		for (const { key, rank } of saved.observers) byKey.set(key, [...(byKey.get(key) ?? []), rank]);
		const live = new Map<string, EventPosition[]>();
		for (const o of observers) live.set(o.key, [...(live.get(o.key) ?? []), o]);
		for (const [key, group] of live) {
			const ranks = byKey.get(key);
			group.forEach((o, i) => put(o, ranks?.length === group.length ? ranks[i] : null));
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

	// any: type-erased, caller recovers F from EventKey<F>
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
