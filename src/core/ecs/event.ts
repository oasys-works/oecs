/***
 * The event seam. The keys, the schema types, and what the world calls on an
 * event registry it did not build.
 *
 * The channel storage and the registry live in the events plugin. This file
 * holds what the core spells: `ctx.emit` and `ctx.readEvents` take an
 * `EventKey`, and `ECS.update` tells the registry when an update and a fixed
 * step start and end.
 *
 * Events are fire-and-forget messages. A reader gets every event after its
 * previous run, once, in the order of emission. An event waits for one whole
 * update, and then it is gone. For the fixed loop it waits for one whole step.
 *
 * Events use SoA (Structure of Arrays) layout matching the component
 * pattern: each field is a separate number[] column, and a shared reader
 * object exposes named field arrays plus a length property.
 *
 * Signals are zero-field events. They carry no payload, only a count
 * of how many times they were emitted.
 *
 * Events are identified by module-scope EventKey symbols, analogous
 * to ResourceKey. The schema is a field → value-type record. A field's
 * value type may be a branded number (e.g. `EntityID`), so emitters and
 * readers round-trip the brand without casts. Register once, import the
 * key anywhere:
 *
 *   // definition (module scope)
 *   export const ContactEvent = eventKey<{ a: EntityID; b: EntityID }>("Contact");
 *
 *   // registration (plugin and setup)
 *   ecs.events.register(ContactEvent, ["a", "b"]);
 *
 *   // usage (system)
 *   ctx.emit(ContactEvent, { a: entityId, b: otherId });
 *   const hits = ctx.readEvents(ContactEvent);
 *   for (let i = 0; i < hits.length; i++) { ... }  // hits.a[i] is a StoredEntity
 *
 ***/

import type { EntityID, StoredEntity } from "./entity";
import { Brand, unsafeCast } from "../../type_primitives";
import { DEV } from "../../dev_flag";
import { ECSError, ECS_ERROR } from "./utils/error";

export type EventID = Brand<number, "event_id">;

// The fault is an `ECSError` and not an assertion. An assertion class extends a
// second error base, and the events plugin ships in its own bundle, so that base
// would be copied or bound. `ECSError` already resolves to the package root.
export const asEventId = (value: number): EventID => {
	if (DEV && !(Number.isInteger(value) && value >= 0)) {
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
export type EventShape<S> = {
	readonly [K in keyof S]: K extends ReservedEventField ? ReservedEventFieldError : number;
};

/** The names a field can't have. The reader keeps its count in `length`, and
 * `__proto__` in an object literal sets no property. */
export const RESERVED_EVENT_FIELDS = ["length", "__proto__"] as const;
type ReservedEventField = (typeof RESERVED_EVENT_FIELDS)[number];
type ReservedEventFieldError = "ERROR, an event field cannot have this name";

/** Schema of a signal, a zero-field event. */
export type EmptyEventSchema = Readonly<Record<never, number>>;

// Phantom symbol for the field schema, never exists at runtime. The
// function-typed slot makes `S` invariant (mirroring `ResourceKey`,
// resource.ts): a def is used for both emits (contravariant in the payload)
// and reads (covariant), so covariant erasure, `EventDef<{a; b}>` widening
// to `EventDef<{a}>`, would let `emit` under-fill the channel's columns.
// Erased positions must spell `EventDef<any>`.
declare const __eventSchema: unique symbol;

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

/** An entity named in an event can die before the read. */
type ReadField<V> = V extends EntityID ? StoredEntity : V;

/** The event registry, as everything outside the plugin sees it.
 *
 * `Store.events` is public, so this is the whole crossing surface. The
 * plugin's class implements it, and the compiler holds the two in step.
 *
 * `SystemContext` resolves a key and emits or reads through this. The world
 * calls the rest around its updates, its steps and its saves. */
export interface EventHooks {
	/** Register a channel and take its def. The key form is what a caller
	 * uses, and this is the anonymous one the key form builds on. */
	register<S extends EventShape<S>>(fields: readonly (keyof S & string)[]): EventDef<S>;
	/** Register a channel under a module-scope key. Throws on a repeat. */
	registerByKey<S extends EventShape<S>>(
		key: symbol,
		fields: readonly (keyof S & string)[]
	): EventDef<S>;
	/** The def a key was registered under. Throws when it was not. */
	defByKey(key: symbol): EventDef<any>;
	hasKey(key: symbol): boolean;
	emit(def: EventDef<any>, values: Record<string, number>): void;
	emitSignal(def: EventDef<EmptyEventSchema>): void;
	/** The events after the change tick `since` that still wait for the caller. */
	reader<S extends EventShape<S>>(def: EventDef<S>, since?: number): EventReader<S>;
	/** `DEV` only. Warn once when events after `since` are gone. */
	checkMissed(def: EventDef<any>, since: number, system: EventReaderName): void;
	/** `steps`: the world has a system in the fixed loop. */
	beginUpdate(dt: number, steps: boolean): void;
	beginStep(): void;
	/** Not called after a step that threw. */
	endStep(): void;
	/** `whole`: the update did not throw. */
	endUpdate(whole: boolean): void;
	/** Drop the events after the change tick `tick` that no update followed. */
	dropAfter(tick: number): void;
	/** Drop every event. */
	clear(): void;
	/** The events that wait right now. */
	devBufferedCount(): number;
	capture(systems: readonly EventPosition[], observers: readonly EventPosition[]): SavedEvents;
	/** Take the events and the positions of `saved`, and drop those from before.
	 * False when `saved` holds events for a world of another shape. */
	restore(
		saved: SavedEvents | null,
		systems: readonly EventPosition[],
		observers: readonly EventPosition[]
	): boolean;
}

/** The part of a `SystemDescriptor` that a warning names. */
export interface EventReaderName {
	readonly id: number;
	readonly name?: string;
}

/** How far a system or an observer has read, and what finds it in a save. */
export interface EventPosition {
	readonly key: string;
	/** The change tick at the end of the previous run, 0 before the first. */
	readonly tick: number;
	readonly put: (tick: number) => void;
}

/** Events in the order of emission. `ticks[i]` is the tick of the rows from
 * `starts[i]` to the next start. */
export interface SavedEventRows {
	readonly columns: readonly (readonly number[])[];
	readonly ticks: readonly number[];
	readonly starts: readonly number[];
	readonly count: number;
}

export interface SavedEventChannel {
	readonly name: string;
	readonly fields: readonly string[];
	/** What only the fixed loop still gets, the previous update, and this one. */
	readonly rows: readonly SavedEventRows[];
	/** Where the host reads on, and where its running stretch began to read, as
	 * places in the last two of `rows`. */
	readonly hostRead: number | null;
	readonly hostStart: number | null;
}

/** What a save holds of the events. A tick is saved as a rank: how many of the
 * ticks of the waiting events are not above it. */
export interface SavedEvents {
	/** How many ticks the waiting events have, 0 when none waits. */
	readonly ranks: number;
	readonly whole: boolean;
	/** The start of the last whole step, and of the one before it. */
	readonly lastStep: number;
	readonly floor: number;
	/** `null` outside a pause. */
	readonly pausedAfter: number | null;
	readonly channels: readonly SavedEventChannel[];
	readonly systems: readonly SavedEventPosition[];
	readonly observers: readonly SavedEventPosition[];
}

export interface SavedEventPosition {
	readonly key: string;
	/** `null` before the first run. */
	readonly rank: number | null;
}

// =======================================================
// Event keys, module-scope symbol handles for events
// =======================================================

// Function-typed slot ⇒ `S` is invariant, same rationale as `EventDef`
// above: a key authorises both `emit` (contravariant) and `read` (covariant),
// so one-sided variance is a payload-shape hole. Erased positions must spell
// `EventKey<any>`.
declare const __eventKeySchema: unique symbol;

export type EventKey<S extends EventShape<S> = EventSchema> = symbol & {
	readonly [__eventKeySchema]: (value: S) => S;
};

// Distinguishes a signal key from a payload event key at the type layer, so
// the no-payload `emit(key)` overload accepts only keys minted by
// `signalKey`. The empty-record schema alone wouldn't be enough, every
// payload schema is structurally assignable to `{}`, so without the extra
// phantom a payload event would match the signal overload and emit with no
// column pushes, desyncing `reader.length` from the columns.
declare const __signalKey: unique symbol;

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
