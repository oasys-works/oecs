/***
 * The events plugin. It makes the `EventRegistry` of a world, puts it into the
 * events slot of `Store`, and adds `ecs.events`.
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
			// contract: EVENT-19
			host.store.onTransact(() => registry.save());
			return { events: new ECSEvents(registry) };
		}
	};
}
