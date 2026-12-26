export { ECS, type ECSOptions } from "./ecs";
export type { ECSResources, ECSSnapshots } from "./facades";

export {
	resolveECSMemory,
	WASM_STORE_BASE_BYTES,
	storeBaseAbove,
	BUDGET_DEFAULT_ARCHETYPES,
	type ECSMemoryOptions,
	type ResolvedECSMemory,
	type ECSMemoryCapContext,
	type MemoryBacking,
	type WasmMemoryArm
} from "./ecs_memory";

export type { Template, TemplateOverrides } from "./store";

export type { StoreLayoutListener } from "./store_layout_listener";

export type { ComputeBackend, BackendSystemHandle } from "./compute_backend";

export {
	SCHEDULE,
	type Phase,
	type PhaseConfig,
	type PhaseLoop,
	type PhaseName,
	type SchedulePhase
} from "./phase";

export {
	type SystemEntry,
	type SystemOrdering,
	type SystemOrderingTarget,
	systemSet,
	type SystemSet,
	type SystemSetConfig
} from "./system_set";

export {
	type RunCondition,
	type ConditionContext,
	runIfResourceEq,
	runEveryNTicks,
	runIfAnyMatch,
	runIfNot,
	runIfAll,
	runIfAny
} from "./run_condition";

export { SystemContext } from "./system_context";
export type {
	SystemFn,
	SystemConfig,
	SystemDescriptor,
	SystemAccessConfig,
	SystemAccessDeclaration,
	SystemTransition
} from "./system";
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
	DenseAccessDecl,
	SpawnsAccessDecl,
	RemovesAccessDecl,
	TransitionsAccessDecl,
	RelationsAccessDecl,
	ResourcesAccessDecl
} from "./system";
export type { DeclaredBundleOrDef } from "./system_context";

export type { ParallelConfig, ParallelKernel, ParallelColumn } from "./system";

export { accessCheck } from "./access_check";

export type {
	ObserverConfig,
	ObserverHandle,
	ObserverFn,
	RemoveObserverFn,
	ArchetypeObserverFn,
	StructuralObserverConfig,
	EntitySetObserverConfig,
	ArchetypeSetObserverConfig
} from "./observer";

export {
	installHostCommands,
	uninstallHostCommands,
	applyHostCommand,
	HostCommandQueue,
	HostCommandDispatcher,
	spawnEntry,
	ringSetFieldCodec,
	ringDespawnCodec,
	ringDisableCodec,
	ringEnableCodec,
	ringRemoveComponentCodec,
	HOST_COMMAND_PAYLOAD_BYTES
} from "./host_commands";
export type {
	HostCommand,
	HostEdit,
	HostEditWorld,
	SpawnEntry,
	SpawnEntryFor,
	SpawnEntries,
	HostCommandsOptions,
	HostCommandSink,
	RingCommandApplier
} from "./host_commands";

export {
	HostCommandRecorder,
	serializeCommandLog,
	deserializeCommandLog,
	replayCommandLog
} from "./command_log";
export type { CommandLog, RecordedTick, ReplayResult, ReplayOptions } from "./command_log";

export { FrameTraceRecorder } from "./frame_trace";
export type {
	FrameTraceSink,
	FrameTrace,
	FrameTraceEvent,
	StructuralOp,
	ObserverOp
} from "./frame_trace";

export { FrameStepper } from "./frame_stepper";
export type { FrameStepperOptions } from "./frame_stepper";

export { ECSRestoreError } from "./utils/error";
export { ECS_SNAPSHOT_VERSION } from "./snapshot";

export type {
	ComponentCursor,
	ComponentRef,
	CursorSeek,
	ReadonlyComponentCursor,
	ReadonlyComponentRef
} from "./ref";

export { Query, QueryBuilder } from "./query";
export { ChangedQuery } from "./changed_query";
export { HIERARCHY_UNBOUNDED, and, or, not } from "./query_terms";
export type { ArchetypeTerm, ArchetypeExpr, HierarchyTerm, QueryTerms } from "./query_terms";
export { ChunkColumns } from "./chunk_columns";
export { Commands } from "./system_context";

export type { ArchetypeView, ArchetypeID } from "./archetype";

export type { EntityID, StoredEntity, ReadonlyEntityIDArray } from "./entity";
export { getEntityIndex } from "./entity";

export {
	createEntityId,
	getEntityGeneration,
	MAX_INDEX,
	MAX_GENERATION,
	MAX_LIVE_GENERATION,
	RETIRED_GENERATION,
	MAX_ENTITY_ID
} from "./entity";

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
} from "./component";
export { bundle } from "./component";
export type { Bundle, BundleOrDef, StrictBundle, StrictBundles, DefsOf } from "./component";

export type { SparseComponentDef, SparseComponentID } from "./sparse_store";
export { SparseRestoreError } from "./sparse_store";

export type {
	RelationDef,
	RelationID,
	RelationCardinality,
	RelationOptions,
	OnDeleteTarget
} from "./relation";
export { ANY_RELATION } from "./relation";

export type {
	EventReader,
	EventKey,
	EventSchema,
	EventShape,
	EventFieldsCover,
	EmptyEventSchema,
	SignalKey
} from "./event";
export { eventKey, signalKey } from "./event";

export type { ResourceKey, ResourceValueOf } from "./resource";
export { resourceKey } from "./resource";
export type { AccessDomain } from "./access_domain_types";
export { accessDomain } from "./access_domain";

export {
	dispatchTrace,
	type DispatchTraceSnapshot,
	type DispatchTraceEntry
} from "./dispatch_trace";

export { ECSError, ECS_ERROR, isEcsError } from "./utils/error";

export type { Plugin, PluginHost, PluginsOf, ChangeFeed } from "./plugin";
export type { SystemRoutePlanner, RouteControl, PluginMemory } from "./plugin";
export type { StorageProvider, StorageHashFold } from "./storage_provider";
export type { RouteDispatch } from "./schedule";
export { storeOnlyHost } from "./plugin";

export type { ObservationFlags, DrainResult, StructuralObserverEvents } from "./store";
