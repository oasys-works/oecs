/**
 * The tooling entry of the package, `@oasys/oecs/internal`: the codecs, the memory
 * inspectors, the development singletons, and what the plugin bundles share with
 * the core.
 *
 * The tests, the tools and `scripts/core_boundary.ts` use it.
 *
 * @module oecs/internal
 */

// contract: PACKAGE-4
export { resolveECSMemory, WASM_STORE_BASE_BYTES, BUDGET_DEFAULT_ARCHETYPES } from "./core/ecs";
export type { ResolvedECSMemory, ECSMemoryCapContext } from "./core/ecs";

// contract: PACKAGE-3
export { accessCheck } from "./core/ecs";

// contract: PACKAGE-3
export { dispatchTrace, type DispatchTraceSnapshot, type DispatchTraceEntry } from "./core/ecs";

export {
	HostCommandDispatcher,
	ringSetFieldCodec,
	ringDespawnCodec,
	ringDisableCodec,
	ringEnableCodec,
	ringRemoveComponentCodec,
	HOST_COMMAND_PAYLOAD_BYTES
} from "./core/ecs";
export type { RingCommandApplier } from "./core/ecs";

export {
	createEntityId,
	getEntityGeneration,
	MAX_INDEX,
	MAX_GENERATION,
	MAX_LIVE_GENERATION,
	RETIRED_GENERATION,
	MAX_ENTITY_ID
} from "./core/ecs";

export { storeOnlyHost } from "./core/ecs";

// contract: PACKAGE-3
export { pluginMissingError, pluginInstalledTwiceError } from "./core/ecs/utils/plugin_error";

// contract: PACKAGE-3
export { setComponentDebugName, componentDebugName, componentLabel } from "./core/ecs/debug_names";
