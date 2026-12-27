/***
 * The relations plugin. Links between two entities.
 *
 * It builds the RelationService, installs it in the store, and gives the world
 * ecs.relations (facade.ts). The relation methods of a query and of a system
 * context reach the service through the store. The members and the exclusive
 * targets are in sparse components, which the core owns.
 ***/

import { RelationService } from "./relation_service";
import { ECSRelations } from "./facade";
import type { Plugin, PluginHost } from "../../core/ecs/plugin";

export { ECSRelations } from "./facade";
export { registerIsA, registerChildOf, type BuiltinRelationOptions } from "./builtin_relations";

/** The world surface this plugin adds. */
export interface RelationsPlugin {
	readonly relations: ECSRelations;
}

/** The relations plugin, for `ECS.create({ plugins: [relations()] })`. */
export function relations(): Plugin<RelationsPlugin> {
	return {
		name: "relations",
		install(host: PluginHost): RelationsPlugin {
			const store = host.store;
			const service = new RelationService(store.relationHost());
			store.installRelations(service);
			return { relations: new ECSRelations(service) };
		}
	};
}
