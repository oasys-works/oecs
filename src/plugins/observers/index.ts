/***
 * The observers plugin. Callbacks that run on a change.
 *
 * It builds one ObserverRegistry (observer_registry.ts) for a world, connects
 * it to the store and to the end of each update, and gives the world
 * ecs.observe. The callbacks get the system context of the world.
 ***/

import { ObserverRegistry } from "./observer_registry";
import type { Plugin, PluginHost } from "../../core/ecs/plugin";
import type {
	ArchetypeSetObserverConfig,
	EntitySetObserverConfig,
	ObserverConfig,
	ObserverHandle,
	StructuralObserverConfig
} from "../../core/ecs/observer";
import type { ComponentHandle, DenseOnly } from "../../core/ecs/component";

export { ObserverRegistry } from "./observer_registry";

/** The world surface this plugin adds. The overloads match the ones `ECS`
 * carried before the split, so a call site does not change.
 *
 * `observe` registers the callbacks in `config` against `def`. `onAdd`,
 * `onRemove`, `onDisable` and `onEnable` fire at the structural flush, after
 * the batch commits, in canonical order (access-topological across
 * observers, entity id order within), and the flush loops to a fixed point
 * so a cascade settles. `onSet` fires at the settle of `update()`. Register
 * before `startup()`. The handle's `dispose()` unregisters. Cold path. */
export interface ObserversPlugin {
	observe<D extends ComponentHandle>(
		def: D & DenseOnly<D>,
		config: StructuralObserverConfig
	): ObserverHandle;
	observe(def: ComponentHandle, config: EntitySetObserverConfig): ObserverHandle;
	observe<D extends ComponentHandle>(
		def: D & DenseOnly<D>,
		config: ArchetypeSetObserverConfig
	): ObserverHandle;
}

/** The observers plugin, for `ECS.create({ plugins: [observers()] })`. */
export function observers(): Plugin<ObserversPlugin> {
	return {
		name: "observers",
		install(host: PluginHost): ObserversPlugin {
			const registry = new ObserverRegistry(host.store, host.context);
			host.onSettle((run) => registry.dispatchSet(run));
			// contract: ARCH-9
			host.onPrewarm(() => registry.descriptors());
			host.changes.addStructuralHook((ev) => registry.dispatchStructural(ev));
			// contract: CHANGE-5, OBSERVER-6
			host.store.onTransact(() => registry.save());
			// contract: OBSERVER-15
			host.store.eventReaders.observers = () => registry.eventPositions();
			// contract: CHANGE-4
			host.store.onRestore(() => registry.skipTo(host.store.changeTick - 1));
			return {
				observe(def: ComponentHandle, config: ObserverConfig): ObserverHandle {
					return registry.register(def, config);
				}
			} as ObserversPlugin;
		}
	};
}
