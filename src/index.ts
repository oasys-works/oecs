/**
 * The root entry of the package, `@oasys/oecs`: the world, its systems, queries and
 * components, the write seam of the host, and the types that a plugin implements.
 *
 * It takes its names from `core/ecs` and `core/store`. The other entries are
 * `internal.ts`, `primitives.ts`, `shared.ts`, `worker.ts` and one for each plugin.
 *
 * @module oecs
 */

// contract: PACKAGE-4
export { ECS, type ECSOptions } from "./core/ecs";
export type { ECSResources, ECSSnapshots } from "./core/ecs";

export type { Plugin, PluginHost, PluginsOf, ChangeFeed } from "./core/ecs";
export type { SystemRoutePlanner, RouteControl, RouteDispatch, PluginMemory } from "./core/ecs";
export type { StorageProvider, StorageHashFold } from "./core/ecs";
export { accessDomain } from "./core/ecs";
export type { AccessDomain } from "./core/ecs";

export type { ObservationFlags, DrainResult, StructuralObserverEvents } from "./core/ecs";

export type { ECSMemoryOptions, MemoryBacking, WasmMemoryArm } from "./core/ecs";
export type { BufferAllocator, InPlaceBufferAllocator } from "./core/store";

export { storeBaseAbove } from "./core/ecs";

export type { Template, TemplateOverrides } from "./core/ecs";

export type { StoreLayoutListener } from "./core/ecs";

export type { ComputeBackend, BackendSystemHandle } from "./core/ecs";

export {
	SCHEDULE,
	type Phase,
	type PhaseConfig,
	type PhaseLoop,
	type PhaseName,
	type SchedulePhase,
	type SystemEntry,
	type SystemOrdering,
	type SystemOrderingTarget,
	systemSet,
	type SystemSet,
	type SystemSetConfig
} from "./core/ecs";

export {
	type RunCondition,
	type ConditionContext,
	runIfResourceEq,
	runEveryNTicks,
	runIfAnyMatch,
	runIfNot,
	runIfAll,
	runIfAny
} from "./core/ecs";

export { SystemContext } from "./core/ecs";
export type {
	SystemFn,
	SystemConfig,
	SystemDescriptor,
	SystemAccessConfig,
	SystemAccessDeclaration,
	SystemTransition
} from "./core/ecs";
export type { ParallelConfig, ParallelKernel, ParallelColumn } from "./core/ecs";
export type {
	SystemAccess,
	DeclaredAccess,
	TypedSystemConfig,
	DeclaredRead,
	DeclaredWrite,
	DeclaredAdd,
	DeclaredRemove,
	DeclaredRelationRead,
	DeclaredRelationWrite,
	DeclaredResourceRead,
	DeclaredResourceWrite,
	DespawnArg,
	DeclaredBundleOrDef,
	DenseAccessDecl,
	SpawnsAccessDecl,
	RemovesAccessDecl,
	TransitionsAccessDecl,
	RelationsAccessDecl,
	ResourcesAccessDecl
} from "./core/ecs";

export type {
	ObserverConfig,
	ObserverHandle,
	ObserverFn,
	RemoveObserverFn,
	ArchetypeObserverFn,
	StructuralObserverConfig,
	EntitySetObserverConfig,
	ArchetypeSetObserverConfig
} from "./core/ecs";

export {
	installHostCommands,
	uninstallHostCommands,
	applyHostCommand,
	HostCommandQueue,
	spawnEntry
} from "./core/ecs";
export type {
	HostCommand,
	HostEdit,
	HostEditWorld,
	SpawnEntry,
	SpawnEntryFor,
	SpawnEntries,
	HostCommandsOptions,
	HostCommandSink
} from "./core/ecs";

export {
	HostCommandRecorder,
	serializeCommandLog,
	deserializeCommandLog,
	replayCommandLog
} from "./core/ecs";
export type { CommandLog, RecordedTick, ReplayResult, ReplayOptions } from "./core/ecs";

export { FrameTraceRecorder } from "./core/ecs";
export type {
	FrameTraceSink,
	FrameTrace,
	FrameTraceEvent,
	StructuralOp,
	ObserverOp
} from "./core/ecs";

export { FrameStepper } from "./core/ecs";
export type { FrameStepperOptions } from "./core/ecs";

// contract: PACKAGE-3
export { ECSRestoreError, ECS_SNAPSHOT_VERSION } from "./core/ecs";
// contract: PACKAGE-3
export { StoreRestoreError } from "./core/store";

export type {
	ComponentCursor,
	ComponentRef,
	CursorSeek,
	ReadonlyComponentCursor,
	ReadonlyComponentRef
} from "./core/ecs";

export { Query, QueryBuilder, ChangedQuery, HIERARCHY_UNBOUNDED, and, or, not } from "./core/ecs";
export type { ArchetypeTerm, ArchetypeExpr, HierarchyTerm } from "./core/ecs";
export { ChunkColumns, Commands } from "./core/ecs";

export type { ArchetypeView, ArchetypeID } from "./core/ecs";

export type { EntityID, StoredEntity, ReadonlyEntityIDArray } from "./core/ecs";
export { getEntityIndex } from "./core/ecs";

export type { TypedArrayTag } from "./type_primitives";
export type {
	ComponentDef,
	ComponentHandle,
	ComponentRegisterOptions,
	DenseComponentDef,
	StorageKind,
	ComponentSchema,
	SchemaOf,
	DeclaredQueryTerm,
	FieldValues,
	CompleteFieldValues,
	ValuesArg,
	AttachValuesArg,
	TagToTypedArray,
	ColumnsForSchema,
	MutableColumnsForSchema,
	ReadonlyColumn,
	ReadonlyUint32Array
} from "./core/ecs";
export { bundle } from "./core/ecs";
export type { Bundle, BundleOrDef, StrictBundle, StrictBundles, DefsOf } from "./core/ecs";

export type { SparseComponentDef, SparseComponentID } from "./core/ecs";
// contract: PACKAGE-3
export { SparseRestoreError } from "./core/ecs";

export type {
	RelationDef,
	RelationID,
	RelationCardinality,
	RelationOptions,
	OnDeleteTarget
} from "./core/ecs";
// contract: PACKAGE-5
export { ANY_RELATION } from "./core/ecs";

export type {
	EventReader,
	EventKey,
	EventSchema,
	EventShape,
	EventFieldsCover,
	EmptyEventSchema,
	SignalKey
} from "./core/ecs";
export { eventKey, signalKey } from "./core/ecs";

export type { ResourceKey, ResourceValueOf } from "./core/ecs";
export { resourceKey } from "./core/ecs";

// contract: PACKAGE-3
export { ECSError, ECS_ERROR, isEcsError } from "./core/ecs";
export { SabUnavailableError } from "./core/store";

export { VERSION } from "./version";
