/***
 * The events plugin. Host-side channels and signals.
 *
 * Install it to give a world `ecs.events`, and to let a system body call
 * `ctx.emit` and `ctx.readEvents`. A world that does not install it carries no
 * channel array, no key map and no ring.
 *
 * A reader gets every event after its previous run, once. An event waits for
 * one whole update, and then it is gone. The world tells the registry when an
 * update starts and ends, so the plugin is a construction-time choice.
 *
 * Cold path. Registration is world setup, and emit and read are per-event.
 ***/

import { EventRegistry } from "./event_registry";
import { ECSEvents } from "./facade";
import type { Plugin, PluginHost } from "../../core/ecs/plugin";

export { ECSEvents } from "./facade";

/** The world surface this plugin adds. */
export interface EventsPlugin {
	readonly events: ECSEvents;
}

/** The events plugin, for `ECS.create({ plugins: [events()] })`. */
export function events(): Plugin<EventsPlugin> {
	return {
		name: "events",
		install(host: PluginHost): EventsPlugin {
			const registry = new EventRegistry(host.store);
			host.store.installEvents(registry);
			host.store.onTransact(() => registry.save());
			return { events: new ECSEvents(registry) };
		}
	};
}
