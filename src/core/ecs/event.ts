/***
 * The event seam. The keys and the schema types of events, and the interface that
 * the world calls.
 *
 * The events plugin in `src/plugins/events` implements `EventHooks` and holds the
 * channels, with one list of numbers for each field of an event. `store.ts` holds
 * the registry, and `ecs.ts` and `system_context.ts` call it. The saved shapes
 * travel through `snapshot.ts`.
 ***/

import type { EntityID, StoredEntity } from "./entity";
import type { Heard, ReaderPosition } from "./heard";
import { Brand, unsafeCast } from "../../type_primitives";
import { DEV } from "../../dev_flag";
import { ECSError, ECS_ERROR } from "./utils/error";

export type EventID = Brand<number, "event_id">;

export const asEventId = (value: number): EventID => {
	if (DEV && !(Number.isInteger(value) && value >= 0)) {
		// contract: ERROR-3
		throw new ECSError(
			ECS_ERROR.INVALID_EVENT_ID,
			`event id must be an integer >= 0, got ${value}`
		);
	}
	return unsafeCast<EventID>(value);
};

/** Event schema: field name → value type. Every value is a number at
 * runtime. The declared type may be a branded number (e.g. `EntityID`)
 * so the brand survives the emit → read round trip at the type layer.
 * This is the erased and default schema type. The public surfaces constrain
 * on `EventShape<S>` (below) instead, so schemas may be declared as type
 * literals or interfaces, an interface lacks the implicit index
 * signature literals get (and so isn't assignable to this `Record`
 * alias), but satisfies the homomorphic `EventShape` check. */
export type EventSchema = Readonly<Record<string, number>>;

/**
 * Homomorphic constraint for event-schema type params:
 * `S extends EventShape<S>` checks every property of `S` is a number without
 * requiring an index signature, so `interface`-declared schemas (which lack
 * the implicit index signature type literals get) are accepted too.
 */
// contract: EVENT-22
export type EventShape<S> = {
	readonly [K in keyof S]: K extends ReservedEventField ? ReservedEventFieldError : number;
};

// contract: EVENT-22
export const RESERVED_EVENT_FIELDS = ["length", "__proto__"] as const;
type ReservedEventField = (typeof RESERVED_EVENT_FIELDS)[number];
type ReservedEventFieldError = "ERROR, an event field cannot have this name";

/** Schema of a signal, a zero-field event. */
export type EmptyEventSchema = Readonly<Record<never, number>>;

declare const __eventSchema: unique symbol;

// contract: EVENT-23
export type EventDef<S extends EventShape<S> = EventSchema> = EventID & {
	readonly [__eventSchema]: (value: S) => S;
};

/**
 * Reader view over an event channel's SoA columns. Columns are read-only
 * arrays typed per the event schema: consumers index them and read
 * `.length`. A field declared as a branded number (e.g. `EntityID`) reads
 * back branded, no cast at the consumer. An `EntityID` field reads back as
 * `StoredEntity`, because the entity can die before the read.
 *
 * The "cannot mutate the live channel through the reader" property is
 * **advisory**, the columns are the same live `number[]` objects the channel
 * mutates, so the `readonly` typing blocks writes at the type layer only. A
 * deliberate cast can still write through.
 */
export type EventReader<S extends EventShape<S>> = {
	readonly length: number;
} & { readonly [K in keyof S]: ReadonlyArray<ReadField<S[K]>> };

// contract: ENTITY-18
type ReadField<V> = V extends EntityID ? StoredEntity : V;

export interface EventHooks {
	register<S extends EventShape<S>>(fields: readonly (keyof S & string)[]): EventDef<S>;
	registerByKey<S extends EventShape<S>>(
		key: symbol,
		fields: readonly (keyof S & string)[]
	): EventDef<S>;
	defByKey(key: symbol): EventDef<any>;
	hasKey(key: symbol): boolean;
	emit(def: EventDef<any>, values: Record<string, number>): void;
	emitSignal(def: EventDef<EmptyEventSchema>): void;
	reader<S extends EventShape<S>>(def: EventDef<S>, since?: number): EventReader<S>;
	checkMissed(def: EventDef<any>, since: number, system: EventReaderName): void;
	beginUpdate(dt: number, steps: boolean): void;
	beginStep(): void;
	endStep(): void;
	endUpdate(whole: boolean): void;
	dropAfter(tick: number): void;
	flushBegan(heard: Heard): void;
	flushEnded(): void;
	runEnded(heard: Heard, end: number, reader: ReaderPosition): void;
	clear(): void;
	devBufferedCount(): number;
	capture(systems: readonly EventPosition[], observers: readonly EventPosition[]): SavedEvents;
	restore(
		saved: SavedEvents | null,
		systems: readonly EventPosition[],
		observers: readonly EventPosition[]
	): boolean;
}

export interface EventReaderName {
	readonly id: number;
	readonly name?: string;
}

export interface EventPosition {
	readonly key: string;
	readonly tick: number;
	readonly put: (tick: number) => void;
}

export interface SavedEventRows {
	readonly columns: readonly (readonly number[])[];
	readonly ticks: readonly number[];
	readonly starts: readonly number[];
	readonly count: number;
}

export interface SavedEventChannel {
	readonly name: string;
	readonly fields: readonly string[];
	readonly rows: readonly SavedEventRows[];
	readonly hostRead: number | null;
	readonly hostStart: number | null;
}

export interface SavedEvents {
	readonly ranks: number;
	readonly whole: boolean;
	readonly lastStep: number;
	readonly floor: number;
	readonly pausedAfter: number | null;
	readonly channels: readonly SavedEventChannel[];
	readonly systems: readonly SavedEventPosition[];
	readonly observers: readonly SavedEventPosition[];
}

export interface SavedEventPosition {
	readonly key: string;
	readonly rank: number | null;
	readonly unread: readonly SavedUnread[];
}

export interface SavedUnread {
	readonly channel: number;
	readonly spans: readonly number[];
}

declare const __eventKeySchema: unique symbol;

// contract: EVENT-23
export type EventKey<S extends EventShape<S> = EventSchema> = symbol & {
	readonly [__eventKeySchema]: (value: S) => S;
};

declare const __signalKey: unique symbol;

// contract: EVENT-24
export type SignalKey = EventKey<EmptyEventSchema> & {
	readonly [__signalKey]: true;
};

/**
 * Compile-time exact-cover check for `registerEvent`'s `fields` list. The
 * element type (`keyof S & string`) already rejects foreign fields. This
 * catches the inverse mistake, an under-registered channel. Registering
 * `eventKey<{a; b}>` with `["a"]` used to compile, but `emit` requires the
 * full payload while the channel only has an `a` column, so `b` was silently
 * dropped and `reader.b` (typed as an array) was `undefined` at runtime.
 * Resolves to `unknown` (intersection no-op) when `F` covers every key, and
 * to an impossible tuple naming the missing fields otherwise. A schema with a
 * string index signature (erased or untyped keys) skips the check. There is no
 * finite key set to cover.
 */
// contract: EVENT-22, EVENT-25
export type EventFieldsCover<
	S extends EventShape<S>,
	F extends readonly (keyof S & string)[]
> = string extends keyof S
	? Extract<F[number], ReservedEventField> extends never
		? unknown
		: readonly [ReservedEventFieldError]
	: Exclude<keyof S & string, F[number]> extends never
		? unknown
		: readonly [`ERROR, missing event field: ${Exclude<keyof S & string, F[number]>}`];

export function eventKey<S extends EventShape<S>>(name: string): EventKey<S> {
	return unsafeCast<EventKey<S>>(Symbol(name));
}

export function signalKey(name: string): SignalKey {
	return unsafeCast<SignalKey>(Symbol(name));
}
