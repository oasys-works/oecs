/***
 * `ecs.events`, the surface that the events plugin adds to the world.
 *
 * It is the host's half of the events. A system emits and reads through `ctx`,
 * which reaches the same `EventRegistry`.
 ***/

import type {
	EmptyEventSchema,
	EventDef,
	EventFieldsCover,
	EventKey,
	EventReader,
	EventShape,
	SignalKey
} from "../../core/ecs/event";
import { dispatchTrace } from "../../core/ecs/dispatch_trace";
import { DEV } from "../../dev_flag";
import type { EventRegistry } from "./event_registry";

/** Event channels and signals. Each reader gets an event once, and the event
 * waits for one whole `update()`. System-side reads and emits go through `ctx`.
 * This facade is the host-side surface, and all its callers are one reader. */
export class ECSEvents {
	private readonly _registry: EventRegistry;
	/** @internal */
	constructor(registry: EventRegistry) {
		this._registry = registry;
	}

	/** Register an event channel at world setup, before anything emits on it.
	 * `fields` must name every schema key, an under-registered channel would
	 * silently drop the missing fields at emit (see `EventFieldsCover`).
	 *
	 * @example
	 * const Damaged = eventKey<{ target: EntityID; amount: number }>("Damaged");
	 * ecs.events.register(Damaged, ["target", "amount"]);
	 * ecs.events.emit(Damaged, { target: e, amount: 10 }); // or ctx.emit inside a system
	 */
	public register<S extends EventShape<S>, const F extends readonly (keyof S & string)[]>(
		key: EventKey<S>,
		fields: F & EventFieldsCover<S, F>
	): void {
		this._registry.registerByKey<S>(key, fields);
	}

	/** Register a signal (empty-payload event channel). */
	public registerSignal(key: SignalKey): void {
		this._registry.registerByKey<EmptyEventSchema>(key, []);
	}

	/** Emit an event. Every reader gets it once, in its next run. It waits for one
	 * whole update, and then it is gone. For the fixed loop it waits until the
	 * next step. */
	public emit(key: SignalKey): void;
	public emit<S extends EventShape<S>>(key: EventKey<S>, values: NoInfer<S>): void;
	public emit(key: EventKey<any>, values?: Record<string, number>): void {
		if (DEV && dispatchTrace.isActive()) {
			dispatchTrace.recordEventEmit(key.description ?? "");
		}
		const def = this._registry.defByKey(key);
		if (values === undefined) {
			this._registry.emitSignal(def as EventDef<EmptyEventSchema>);
		} else {
			this._registry.emit(def, values);
		}
	}

	/** Read the events after the last read of the host on this channel. A second
	 * read before the next update gets the same ones and what came after it. */
	public read<S extends EventShape<S>>(key: EventKey<S>): EventReader<S> {
		if (DEV && dispatchTrace.isActive()) {
			dispatchTrace.recordEventRead(key.description ?? "");
		}
		const def = this._registry.defByKey(key);
		return this._registry.hostReader(def) as EventReader<S>;
	}
}
