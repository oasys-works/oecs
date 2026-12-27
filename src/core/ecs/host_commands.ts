/**
 * Host commands. The way in which code outside the schedule changes a world.
 *
 * `HostCommandQueue` holds the commands, and `HostCommandDispatcher` reads them from
 * the command ring of the shared store. `installHostCommands` adds the systems that
 * apply both through `applyHostCommand`. The editor plugin queues `HostEdit`s here,
 * and `HostRecording` passes what happens to the recorder of `command_log.ts`.
 */
import {
	isSparseDef,
	type ComponentDef,
	type ComponentSchema,
	type CompleteFieldValues,
	type FieldValues
} from "./component";
import type { ECS } from "./ecs";
import { assertEntityId, type EntityID, type StoredEntity } from "./entity";
import type { RelationDef, RelationLink } from "./relation";
import type { Store } from "./store";
import type { SystemContext } from "./system_context";
import type { SystemDescriptor } from "./system";
import { SCHEDULE, phaseLoopOf, phaseNameOf } from "./phase";
import type { SchedulePhase } from "./phase";
import { ECSError, ECS_ERROR } from "./utils/error";
import type { WorldWatch } from "./world_watch";
import { assertNever } from "../../type_primitives";
import {
	COMMAND_OP_EMPTY,
	COMMAND_RING_SLOT_BYTES,
	CommandRingError,
	drainCommandRing,
	type PayloadCodec
} from "../store";
import { DEV } from "../../dev_flag";

/** One component to attach to a freshly spawned entity. `values` are required
 * and complete as a *strictness* choice, not a runtime need: every
 * attach path (deferred included, `writeFields`'s `?? 0`) zero-fills omitted
 * fields, same as templates. A host command is a reified, replayable record,
 * so it carries explicit intent for every field rather than relying on the
 * zero-fill. A tag component takes `{}`. Build type-safely with `spawnEntry`. */
export interface SpawnEntry {
	readonly def: ComponentDef;
	readonly values: FieldValues<ComponentSchema>;
}

type SchemaOf<D extends ComponentDef> = D extends ComponentDef<infer S> ? S : ComponentSchema;

/** One schema-checked spawn entry: `values` is complete for its own def (see
 * the `SpawnEntry` doc, explicit intent per field, though the attach path
 * zero-fills), and a tag takes exactly `{}`. */
export type SpawnEntryFor<D extends ComponentDef> = {
	readonly def: D;
	readonly values: CompleteFieldValues<SchemaOf<D>>;
};

/** The entries tuple for `HostCommandQueue.spawn`, each element's `values` is
 * checked against its own `def`'s schema. Unlike the authoring-side bundle
 * varargs (`StrictBundles`, `Partial`, a template and attach zero-fills omitted
 * fields), a host command demands complete values: it is a reified, replayable
 * record, so every field is explicit even though the attach path would
 * zero-fill. This is the one attach surface that stays on entry-objects.
 * It is transport (record and replay, editor undo), not authoring. */
export type SpawnEntries<Defs extends readonly ComponentDef[]> = readonly [
	...{ [K in keyof Defs]: SpawnEntryFor<Defs[K]> }
];

/** Type-checked `SpawnEntry` constructor, keeps `values` aligned to `def`'s
 * schema at the call site even though the stored entry is schema-erased. */
export function spawnEntry<S extends ComponentSchema>(
	def: ComponentDef<S>,
	values: CompleteFieldValues<S>
): SpawnEntry {
	return { def: def as ComponentDef, values };
}

/**
 * A single world mutation, as plain data. Every transport (typed queue today, a
 * SAB ring codec tomorrow) and every consumer (editor undo, record and replay)
 * speaks this one vocabulary, applied by the one `applyHostCommand` dispatch.
 *
 * Component fields are `string` and `def: ComponentDef` (schema-erased) so the
 * union stays flat. The typed `HostCommandQueue` methods preserve type-safety at
 * the enqueue site. `applyHostCommand` re-applies them through `SystemContext`,
 * which type-checks because `ComponentDef` defaults its schema to
 * `ComponentSchema` (whose `keyof` is `string`).
 */
export type HostCommand =
	| {
			readonly kind: "spawn";
			readonly components: readonly SpawnEntry[];
			/** Fired with the new id once the spawn applies (the id only exists
			 * after the deferred create), lets a producer or editor learn it. */
			readonly onSpawned?: (entityId: EntityID) => void;
	  }
	| { readonly kind: "despawn"; readonly eid: StoredEntity }
	| {
			readonly kind: "add_component";
			readonly eid: StoredEntity;
			readonly def: ComponentDef;
			readonly values: FieldValues<ComponentSchema>;
	  }
	| { readonly kind: "remove_component"; readonly eid: StoredEntity; readonly def: ComponentDef }
	| {
			readonly kind: "set_field";
			readonly eid: StoredEntity;
			readonly def: ComponentDef;
			readonly field: string;
			readonly value: number;
	  }
	| { readonly kind: "disable"; readonly eid: StoredEntity }
	| { readonly kind: "enable"; readonly eid: StoredEntity }
	| {
			readonly kind: "add_relation" | "remove_relation";
			readonly eid: StoredEntity;
			readonly relation: RelationDef;
			readonly target: StoredEntity;
	  }
	| { readonly kind: "flush" };

/** The world as a {@link HostEdit} sees it when it applies. */
export class HostEditWorld {
	private readonly _store: Store;

	/** @internal */
	constructor(
		private readonly _ctx: SystemContext,
		private readonly _tap: ((cmd: HostCommand) => void) | undefined
	) {
		this._store = _ctx["_store"];
	}

	/** Apply one plain command, and record it when the queue has a recorder. */
	// contract: COMMAND-11
	apply(cmd: HostCommand): void {
		this._tap?.(cmd);
		applyHostCommand(this._ctx, cmd);
	}

	/** @internal */
	// contract: COMMAND-10, COMMAND-11
	settle(): void {
		if (this._store.hasPendingCommands) this.apply({ kind: "flush" });
	}

	isAlive(id: StoredEntity): id is EntityID {
		return this._store.isAlive(id);
	}

	isDisabled(id: EntityID): boolean {
		return this._store.isDisabled(id);
	}

	fieldOf(id: EntityID, def: ComponentDef, field: string): number | undefined {
		return this._ctx.tryGetField(id, def, field);
	}

	valuesOf(id: EntityID, def: ComponentDef): FieldValues<ComponentSchema> | undefined {
		return this._store.componentValues(id, def);
	}

	componentsOf(id: EntityID): SpawnEntry[] {
		return this._store.componentsOf(id);
	}

	linksOf(id: EntityID): RelationLink[] {
		return this._store.linksOf(id);
	}

	targetsOf(id: EntityID, relation: RelationDef): StoredEntity[] {
		return this._ctx.targetsOf(id, relation);
	}

	/** `id`, then every entity that a despawn of `id` destroys with it. */
	doomedWith(id: EntityID): EntityID[] {
		return this._store.doomedWith(id);
	}
}

/**
 * A queued write that reads the world when it applies, and then sends plain
 * commands through {@link HostEditWorld.apply}. A recorder logs those commands,
 * so a replay needs no `HostEdit`.
 */
export interface HostEdit {
	readonly kind: "edit";
	/** Whether the commands before this one must apply first. */
	readonly settled: boolean;
	run(world: HostEditWorld): void;
	/** Save what `run` changes. The function that it returns puts it back, for a
	 * frame that is rolled back. */
	save(): () => void;
	/** The queue dropped this edit, so `run` will not be called for it. */
	drop(): void;
}

/**
 * The one apply dispatch. Maps a `HostCommand` onto `SystemContext` ops. Only
 * ever called from inside the blessed apply system, which holds the `ctx` and is
 * `exclusive` (full access). A structural change (`spawn`, `despawn`, and a
 * component add or remove) is deferred to the phase flush, exactly like a normal
 * system's. `setField` is immediate and stamps the change tick. Returns the new
 * entity for `spawn`, otherwise `undefined`.
 *
 * A command for an entity that died, or a `setField` for a component that is
 * gone, does nothing.
 *
 * The immediate and deferred split is a sharp edge: a `setField` targeting a
 * component the entity does not yet have, because an `add` or `spawn`
 * enqueued in the same drain is still pending its flush, would be dropped too.
 * The `DEV` guard below reports that. The fix is structural, not a
 * retry: pass the value in `add` and `spawnEntry` (which carries complete
 * field values), or issue the `setField` on a later frame.
 */
export function applyHostCommand(ctx: SystemContext, cmd: HostCommand): EntityID | undefined {
	if (cmd.kind === "spawn") {
		const eid = ctx.commands.spawn();
		for (const entry of cmd.components) {
			ctx.commands.add(eid, entry.def, entry.values);
		}
		cmd.onSpawned?.(eid);
		return eid;
	}
	if (cmd.kind === "flush") {
		ctx.flush();
		return undefined;
	}
	if (DEV) {
		assertEntityId(`host ${cmd.kind}`, cmd.eid);
		if ("target" in cmd) assertEntityId(`host ${cmd.kind} target`, cmd.target);
	}
	// contract: COMMAND-3
	if (!ctx.isAlive(cmd.eid)) return undefined;
	switch (cmd.kind) {
		case "despawn":
			ctx.commands.despawn(cmd.eid);
			return undefined;
		case "add_component":
			ctx.commands.add(cmd.eid, cmd.def, cmd.values);
			return undefined;
		case "remove_component":
			ctx.commands.remove(cmd.eid, cmd.def);
			return undefined;
		case "set_field":
			// contract: COMMAND-2, COMMAND-3
			if (
				!(isSparseDef(cmd.def)
					? ctx.hasSparse(cmd.eid, cmd.def)
					: ctx.hasComponent(cmd.eid, cmd.def))
			) {
				if (DEV && ctx.commands.hasPendingAdd(cmd.eid, cmd.def)) {
					throw new ECSError(
						ECS_ERROR.COMPONENT_NOT_REGISTERED,
						`host set_field on entity ${cmd.eid} targets a component whose add is in this same frame. ` +
							`The add is deferred to the phase flush while set_field is immediate. Carry the value in ` +
							`add_component or in spawnEntry instead of a separate set_field, or set it next frame. ` +
							`(host write seam)`
					);
				}
				return undefined;
			}
			ctx.setField(cmd.eid, cmd.def, cmd.field, cmd.value);
			return undefined;
		case "disable":
			ctx.commands.disable(cmd.eid);
			return undefined;
		case "enable":
			ctx.commands.enable(cmd.eid);
			return undefined;
		case "add_relation":
			// contract: COMMAND-3
			if (ctx.isAlive(cmd.target)) ctx.addRelation(cmd.eid, cmd.relation, cmd.target);
			return undefined;
		case "remove_relation":
			ctx.removeRelation(cmd.eid, cmd.relation, cmd.target);
			return undefined;
		default:
			// contract: ERROR-5
			return assertNever(cmd, "HostCommand kind");
	}
}

export class SimulatedEntry implements HostEdit {
	readonly kind = "edit";
	readonly settled: boolean;

	constructor(
		private readonly _store: Store,
		private readonly _entry: HostCommand | HostEdit
	) {
		this.settled = _entry.kind === "edit" && _entry.settled;
	}

	run(world: HostEditWorld): void {
		const store = this._store;
		const entry = this._entry;
		const before = store.simulating;
		// contract: COMMAND-21
		store.simulating = true;
		try {
			if (entry.kind === "edit") entry.run(world);
			else world.apply(entry);
		} finally {
			store.simulating = before;
		}
	}

	save(): () => void {
		return this._entry.kind === "edit" ? this._entry.save() : () => {};
	}

	drop(): void {
		// contract: COMMAND-9
		if (this._entry.kind === "edit") this._entry.drop();
	}
}

export interface ReplayFeed {
	openDrain(): void;
	nextOutside(): HostCommand | undefined;
	check(cmd: HostCommand): void;
	readonly refuse: (cmd: HostCommand | HostEdit) => never;
	closeDrain(): void;
}

// contract: COMMAND-9
function dropEdits(dropped: readonly (HostCommand | HostEdit)[]): void {
	for (const cmd of dropped) if (cmd.kind === "edit") cmd.drop();
}

type CopyValues = (
	def: ComponentDef,
	values: FieldValues<ComponentSchema>
) => FieldValues<ComponentSchema>;

/**
 * The host-facing write handle. A mutating method enqueues, off-schedule and
 * pure. Nothing reaches the world until the apply system drains it at the next
 * schedule head. Mirrors Bevy's `Commands` ergonomics over the flat `HostCommand`
 * vocabulary. The returned-from-`installHostCommands` instance is the
 * write counterpart to a read view the Solid plugin returns.
 */
export class HostCommandQueue {
	private _pending: (HostCommand | HostEdit)[] = [];
	private _batch: (HostCommand | HostEdit)[] = [];
	private _next = 0;
	private _copyValues: CopyValues = (_def, values) => values;
	private _tracked: Store | null = null;
	private _onHostClear: () => void = () => {};
	private _replay: ReplayFeed | null = null;

	// contract: COMMAND-1, COMMAND-21
	private _put(entry: HostCommand | HostEdit): void {
		const store = this._tracked;
		this._pending.push(
			store !== null && store.simulating ? new SimulatedEntry(store, entry) : entry
		);
	}

	/** Spawn an entity carrying `components`. `onSpawned` receives the new id
	 * once the spawn applies. Each entry's `values` is checked against its own
	 * `def`'s schema (`SpawnEntries`). The stored command stays schema-erased. */
	spawn<Defs extends readonly ComponentDef[]>(
		components: SpawnEntries<Defs>,
		onSpawned?: (entityId: EntityID) => void
	): this;
	spawn(components: readonly SpawnEntry[], onSpawned?: (entityId: EntityID) => void): this {
		this._put({ kind: "spawn", components: this._copyEntries(components), onSpawned });
		return this;
	}

	despawn(entityId: StoredEntity): this {
		if (DEV) assertEntityId("HostCommandQueue.despawn", entityId);
		this._put({ kind: "despawn", eid: entityId });
		return this;
	}

	/** Attach `def` (with complete `values`) to `entityId` (deferred to the
	 * drain). The namespaced-handle grammar, the queue is a commands buffer, so
	 * it drops the noun (`add`, not `addComponent`), matching `ctx.commands.add`
	 * and the queue's own bare `spawn`, `despawn`, `disable` and `enable`. Values are
	 * complete (transport carries explicit intent per field, see `spawnEntry`),
	 * unlike the authoring-side bundle sugar. */
	add<S extends ComponentSchema>(
		entityId: StoredEntity,
		def: ComponentDef<S>,
		values: CompleteFieldValues<S>
	): this {
		if (DEV) assertEntityId("HostCommandQueue.add", entityId);
		const added = def as ComponentDef;
		this._put({
			kind: "add_component",
			eid: entityId,
			def: added,
			// contract: COMMAND-4
			values: this._copyValues(added, values)
		});
		return this;
	}

	/** Detach `def` from `entityId` (deferred to the drain). Bare `remove`
	 * matching `ctx.commands.remove`, see `add`. */
	remove(entityId: StoredEntity, def: ComponentDef): this {
		if (DEV) assertEntityId("HostCommandQueue.remove", entityId);
		this._put({ kind: "remove_component", eid: entityId, def });
		return this;
	}

	/** Set `field` of `def` on `entityId`. Applied immediately at the drain, unlike
	 * the deferred structural ops, so `def` must already be on `entityId`. Do not
	 * `add` and `spawn` `def` and `setField` it in the same frame: the add is
	 * still pending its flush when the immediate set runs (carry the value in
	 * `add` or `spawnEntry` instead). `applyHostCommand` throws an
	 * actionable error in `DEV` if you do. */
	setField<S extends ComponentSchema>(
		entityId: StoredEntity,
		def: ComponentDef<S>,
		field: string & keyof S,
		value: number
	): this {
		if (DEV) assertEntityId("HostCommandQueue.setField", entityId);
		this._put({
			kind: "set_field",
			eid: entityId,
			def: def as ComponentDef,
			field,
			value
		});
		return this;
	}

	disable(entityId: StoredEntity): this {
		if (DEV) assertEntityId("HostCommandQueue.disable", entityId);
		this._put({ kind: "disable", eid: entityId });
		return this;
	}

	enable(entityId: StoredEntity): this {
		if (DEV) assertEntityId("HostCommandQueue.enable", entityId);
		this._put({ kind: "enable", eid: entityId });
		return this;
	}

	/** Enqueue a pre-built command. The path for a SAB-ring codec, an editor's
	 * reified inverse, or a replay log, all of which produce `HostCommand` data
	 * directly rather than calling the typed sugar above. */
	push(cmd: HostCommand | HostEdit): this {
		this._put(cmd.kind === "edit" ? cmd : this._copyCommand(cmd));
		return this;
	}

	// contract: COMMAND-4, COMMAND-5
	private _copyCommand(cmd: HostCommand): HostCommand {
		switch (cmd.kind) {
			case "spawn":
				return {
					...cmd,
					kind: "spawn",
					components: this._copyEntries(cmd.components),
					onSpawned: cmd.onSpawned?.bind(cmd)
				};
			case "add_component":
				return {
					...cmd,
					kind: "add_component",
					eid: cmd.eid,
					def: cmd.def,
					values: this._copyValues(cmd.def, cmd.values)
				};
			case "set_field":
				return {
					...cmd,
					kind: "set_field",
					eid: cmd.eid,
					def: cmd.def,
					field: cmd.field,
					value: cmd.value
				};
			case "remove_component":
				return { ...cmd, kind: "remove_component", eid: cmd.eid, def: cmd.def };
			case "add_relation":
			case "remove_relation":
				return {
					...cmd,
					kind: cmd.kind,
					eid: cmd.eid,
					relation: cmd.relation,
					target: cmd.target
				};
			case "despawn":
			case "disable":
			case "enable":
				return { ...cmd, kind: cmd.kind, eid: cmd.eid };
			default:
				return { ...cmd };
		}
	}

	// contract: COMMAND-4
	private _copyEntries(entries: readonly SpawnEntry[]): SpawnEntry[] {
		const copies: SpawnEntry[] = new Array(entries.length);
		for (let i = 0; i < entries.length; i++) {
			const { def, values } = entries[i];
			copies[i] = { def, values: this._copyValues(def, values) };
		}
		return copies;
	}

	/** Commands buffered but not yet applied. */
	get pendingCount(): number {
		return this._pending.length + this._batch.length - this._next;
	}

	save(): () => void {
		const saved = this._pending.slice();
		const edits = saved.flatMap((cmd) => (cmd.kind === "edit" ? cmd.save() : []));
		// contract: COMMAND-9, COMMAND-12
		return () => {
			const kept = new Set(saved);
			const dropped = this._pending.filter((cmd) => !kept.has(cmd));
			for (const restore of edits) restore();
			this._pending.length = 0;
			for (const cmd of saved) this._pending.push(cmd);
			dropEdits(dropped);
		};
	}

	/** Drop every buffered command without applying it, e.g. abandoning
	 * queued edits on a scene unload. Returns how many were dropped. Does not
	 * touch commands already drained into the world. */
	clear(): number {
		// contract: COMMAND-8, COMMAND-9
		const dropped = this._batch.slice(this._next).concat(this._pending);
		this._pending.length = 0;
		this._batch.length = this._next;
		if (!this._tracked?.simulating && dropped.some((cmd) => cmd instanceof SimulatedEntry))
			this._onHostClear();
		dropEdits(dropped);
		return dropped.length;
	}

	/**
	 * Apply and clear every buffered command. Called by the blessed apply system
	 * inside its schedule span. Not part of the host-facing surface. Returns the
	 * count applied. A command that throws leaves the queue, and the ones behind
	 * it stay for the next drain.
	 *
	 * `tap`, when present, is invoked with each command in apply order immediately before
	 * it is applied, the record and replay hook ({@link HostCommandRecorder}). It is
	 * an opt-in observer: the tap-free path keeps the original tight loop, so an
	 * un-recorded drain pays nothing.
	 */
	drain(ctx: SystemContext, tap?: (cmd: HostCommand) => void): number {
		if (this._replay !== null) return this._drainReplay(ctx, this._replay, tap);
		if (this._pending.length === 0 || this._batch.length > 0) return 0;
		// contract: COMMAND-6
		const batch = this._pending;
		this._pending = this._batch;
		this._batch = batch;
		let world: HostEditWorld | undefined;
		try {
			// contract: COMMAND-8
			while (this._next < batch.length) {
				const cmd = batch[this._next];
				if (cmd.kind === "edit") {
					world ??= new HostEditWorld(ctx, tap);
					// contract: COMMAND-10
					if (cmd.settled) world.settle();
					// contract: COMMAND-8
					if (this._next >= batch.length) break;
					this._next++;
					cmd.run(world);
					continue;
				}
				this._next++;
				if (tap !== undefined) tap(cmd);
				applyHostCommand(ctx, cmd);
			}
			return this._next;
		} finally {
			// contract: COMMAND-7
			if (this._next < batch.length) this._pending = batch.slice(this._next).concat(this._pending);
			batch.length = 0;
			this._next = 0;
		}
	}

	private _drainReplay(
		ctx: SystemContext,
		feed: ReplayFeed,
		tap: ((cmd: HostCommand) => void) | undefined
	): number {
		if (this._batch.length > 0) return 0;
		const store = ctx["_store"];
		const { simulating } = store;
		// contract: COMMAND-6
		const batch = this._pending;
		this._pending = this._batch;
		this._batch = batch;
		// contract: COMMAND-21
		const world = new HostEditWorld(ctx, (cmd) => {
			feed.check(cmd);
			tap?.(cmd);
		});
		let outside = 0;
		store.simulating = false;
		try {
			feed.openDrain();
			while (true) {
				for (let cmd = feed.nextOutside(); cmd !== undefined; cmd = feed.nextOutside()) {
					outside++;
					tap?.(cmd);
					applyHostCommand(ctx, cmd);
				}
				if (this._next >= batch.length) break;
				const entry = batch[this._next];
				// contract: COMMAND-22
				if (!(entry instanceof SimulatedEntry)) throw feed.refuse(entry);
				if (entry.settled) world.settle();
				if (this._next >= batch.length) continue;
				this._next++;
				entry.run(world);
			}
			feed.closeDrain();
			return outside + this._next;
		} finally {
			store.simulating = simulating;
			// contract: COMMAND-7
			this._pending = batch.splice(this._next).concat(this._pending);
			batch.length = 0;
			this._next = 0;
		}
	}
}

export const HOST_COMMAND_PAYLOAD_BYTES = COMMAND_RING_SLOT_BYTES - 1;

// contract: RING-1
function assertRingOpCode(opCode: number): void {
	if (opCode === COMMAND_OP_EMPTY) {
		throw new CommandRingError(
			`cannot bind opCode 0 (reserved as the command-ring empty-slot marker)`
		);
	}
	if (opCode < 0 || opCode > 0xff || !Number.isInteger(opCode)) {
		throw new CommandRingError(`command opCode must be a u8 in [1, 255] (got ${opCode})`);
	}
}

function encodeEid(eid: StoredEntity): Uint8Array {
	const out = new Uint8Array(HOST_COMMAND_PAYLOAD_BYTES);
	// contract: COMMAND-14
	new DataView(out.buffer).setUint32(0, eid, true);
	return out;
}

function decodeEid(payload: Uint8Array): EntityID {
	const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	// contract: COMMAND-14
	return dv.getUint32(0, true) as EntityID;
}

export function ringSetFieldCodec<S extends ComponentSchema>(
	def: ComponentDef<S>,
	field: string & keyof S
): PayloadCodec<HostCommand> {
	return {
		encode(cmd) {
			if (cmd.kind !== "set_field") {
				throw new CommandRingError(
					`ringSetFieldCodec encodes a "set_field" command (got "${cmd.kind}")`
				);
			}
			const out = new Uint8Array(HOST_COMMAND_PAYLOAD_BYTES);
			const dv = new DataView(out.buffer);
			// contract: COMMAND-14
			dv.setUint32(0, cmd.eid, true);
			dv.setFloat64(4, cmd.value, true);
			return out;
		},
		decode(payload) {
			// contract: COMMAND-14
			const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
			return {
				kind: "set_field",
				eid: dv.getUint32(0, true) as EntityID,
				def: def as ComponentDef,
				field,
				value: dv.getFloat64(4, true)
			};
		}
	};
}

export function ringDespawnCodec(): PayloadCodec<HostCommand> {
	return {
		encode(cmd) {
			if (cmd.kind !== "despawn") {
				throw new CommandRingError(
					`ringDespawnCodec encodes a "despawn" command (got "${cmd.kind}")`
				);
			}
			return encodeEid(cmd.eid);
		},
		decode: (payload) => ({ kind: "despawn", eid: decodeEid(payload) })
	};
}

export function ringDisableCodec(): PayloadCodec<HostCommand> {
	return {
		encode(cmd) {
			if (cmd.kind !== "disable") {
				throw new CommandRingError(
					`ringDisableCodec encodes a "disable" command (got "${cmd.kind}")`
				);
			}
			return encodeEid(cmd.eid);
		},
		decode: (payload) => ({ kind: "disable", eid: decodeEid(payload) })
	};
}

export function ringEnableCodec(): PayloadCodec<HostCommand> {
	return {
		encode(cmd) {
			if (cmd.kind !== "enable") {
				throw new CommandRingError(
					`ringEnableCodec encodes an "enable" command (got "${cmd.kind}")`
				);
			}
			return encodeEid(cmd.eid);
		},
		decode: (payload) => ({ kind: "enable", eid: decodeEid(payload) })
	};
}

export function ringRemoveComponentCodec(def: ComponentDef): PayloadCodec<HostCommand> {
	return {
		encode(cmd) {
			if (cmd.kind !== "remove_component") {
				throw new CommandRingError(
					`ringRemoveComponentCodec encodes a "remove_component" command (got "${cmd.kind}")`
				);
			}
			return encodeEid(cmd.eid);
		},
		decode: (payload) => ({ kind: "remove_component", eid: decodeEid(payload), def })
	};
}

export type RingCommandApplier = (
	ctx: SystemContext,
	payload: Uint8Array,
	tap?: (cmd: HostCommand) => void
) => void;

export class HostCommandDispatcher {
	private readonly _appliers = new Map<number, RingCommandApplier>();

	on(opCode: number, applier: RingCommandApplier): this {
		assertRingOpCode(opCode);
		this._appliers.set(opCode, applier);
		return this;
	}

	off(opCode: number): boolean {
		return this._appliers.delete(opCode);
	}

	onCommand(opCode: number, codec: PayloadCodec<HostCommand>): this {
		return this.on(opCode, (ctx, payload, tap) => {
			const cmd = codec.decode(payload);
			tap?.(cmd);
			applyHostCommand(ctx, cmd);
		});
	}

	drain(
		ctx: SystemContext,
		view: DataView,
		ringOff: number,
		tap?: (cmd: HostCommand) => void
	): number {
		return drainCommandRing(view, ringOff, (opCode, payload) => {
			const applier = this._appliers.get(opCode);
			// contract: STORE-26
			if (applier === undefined) return;
			applier(ctx, payload, tap);
		});
	}
}

/**
 * A per-tick sink the apply system feeds drained commands into, the record side
 * of record and replay. Declared structurally here (not imported from
 * `command_log.ts`) so the seam needs no dependency on the recorder: the one-way
 * edge is `command_log` → `host_commands`, never back. {@link HostCommandRecorder}
 * is the in-tree implementation.
 *
 * The protocol the apply system follows: at each `UPDATE`-phase drain it calls
 * `openTick(tick, dt)`. A `STARTUP`-phase drain skips `openTick`, so seed-time
 * commands land in the recorder's startup bucket. Then every applied command
 * (both transports) is handed to `record`. A sink that also has the optional
 * methods hears of each update and each save of the world.
 */
// contract: COMMAND-29
export interface HostCommandSink {
	/** Called at each drain of an update phase, before its commands. Several
	 * drains in one update give the same `tick` and `dt`. */
	openTick(tick: number, dt: number): void;
	/** Record one applied command, in apply order. `drain` counts the drains of
	 * this update, or of the startup, from 0. `simulated` says that the
	 * simulation queued the command: a system, its hooks, a run condition or an
	 * observer. */
	readonly record: (cmd: HostCommand, drain: number, simulated: boolean) => void;
	/** Lets `ecs.transact` drop what a failed frame recorded. */
	save?(): () => void;
	/** An update begins. `loaded` says that the world loaded a save since the
	 * last one: `"rewound"` after `mark` took the log back to that save, and
	 * `"restored"` for a save that the log does not hold. `also` holds the
	 * other marks of the entry: `restored` when both happened, and `cleared`
	 * when the host dropped commands of the simulation. */
	openUpdate?(
		tick: number,
		dt: number,
		loaded: "restored" | "rewound" | undefined,
		also?: { readonly restored?: true; readonly cleared?: true }
	): void;
	/** The first `startup()` that did not throw has ended. Called only on a
	 * deterministic world, with its state hash. */
	closeStartup?(hash: number): void;
	/** The update has ended. A deterministic world gives its state hash. */
	closeUpdate?(failed: boolean, hash: number | undefined): void;
	/** A save is captured between two updates. The returned call takes the log
	 * back to this point, and returns `false` when the log does not hold the
	 * point any more. */
	mark?(): () => boolean;
}

interface Loaded {
	readonly rewound: boolean;
	readonly restored: boolean;
	readonly whole: boolean;
}

const NOT_LOADED: Loaded = { rewound: false, restored: false, whole: false };

interface LogPoint {
	readonly back: () => boolean;
	readonly loaded: Loaded;
}

export class HostRecording implements WorldWatch {
	private readonly _points = new WeakMap<Uint8Array, LogPoint>();
	private _loaded = NOT_LOADED;
	private _cleared = false;
	private _drain = -1;
	private _depth = 0;
	private _started = false;

	constructor(
		private readonly _store: Store,
		private readonly _sink: HostCommandSink,
		private readonly _clearQueue: () => void
	) {}

	readonly tap = (cmd: HostCommand): void => {
		// contract: COMMAND-21
		this._sink.record(cmd, this._drain, this._store.simulating);
	};

	// contract: COMMAND-20
	openDrain(): void {
		this._drain++;
	}

	startupEnded(): void {
		this._started = true;
		const { _sink: sink, _store: store } = this;
		if (store.deterministic) sink.closeStartup?.(store.stateHash());
	}

	updateBegan(tick: number, dt: number): void {
		// contract: COMMAND-19
		if (this._depth++ > 0) return;
		this._drain = -1;
		const { rewound, restored } = this._loaded;
		const cleared = this._cleared;
		this._loaded = NOT_LOADED;
		this._cleared = false;
		const loaded = rewound ? "rewound" : restored ? "restored" : undefined;
		const both = rewound && restored;
		// contract: COMMAND-18, COMMAND-24, COMMAND-34
		this._sink.openUpdate?.(
			tick,
			dt,
			loaded,
			both || cleared
				? { ...(both && { restored: true }), ...(cleared && { cleared: true }) }
				: undefined
		);
	}

	// contract: COMMAND-34
	readonly queueCleared = (): void => {
		if (this._started && this._depth === 0) this._cleared = true;
	};

	updateEnded(ok: boolean): void {
		// contract: COMMAND-19
		if (--this._depth > 0) return;
		this._started = true;
		const { _sink: sink, _store: store } = this;
		if (sink.closeUpdate === undefined) return;
		let hash: number | undefined;
		// contract: COMMAND-26
		try {
			if (store.deterministic) hash = store.stateHash();
		} catch (error) {
			if (ok) throw error;
		}
		sink.closeUpdate(!ok, hash);
	}

	captured(save: Uint8Array): void {
		// contract: COMMAND-25
		if (this._depth > 0 || !this._started || this._sink.mark === undefined) return;
		this._points.set(save, { back: this._sink.mark(), loaded: this._loaded });
	}

	restored(save: Uint8Array): void {
		this._clearQueue();
		this._cleared = false;
		// contract: COMMAND-25
		if (!this._started) return;
		// contract: COMMAND-23, COMMAND-24
		const point = this._depth > 0 ? undefined : this._points.get(save);
		if (!point?.back()) this._loaded = { rewound: false, restored: true, whole: true };
		else this._loaded = point.loaded.whole ? point.loaded : { ...point.loaded, rewound: true };
	}

	// contract: COMMAND-24
	restoredSparse(): void {
		if (!this._started || this._depth > 0) return;
		this._loaded = { ...this._loaded, restored: true };
	}

	save(): () => void {
		const { _loaded: loaded, _cleared: cleared } = this;
		return () => {
			this._loaded = loaded;
			// contract: COMMAND-12
			this._cleared = cleared;
		};
	}
}

/** Options for {@link installHostCommands}. */
export interface HostCommandsOptions {
	/** Schedule phases whose head drains the queue. Default
	 * `[PRE_STARTUP, PRE_UPDATE]`, seed-time edits plus every frame. Either
	 * spelling of a phase is accepted, so a plugin drains at the phase its own
	 * `addPhase` returned. A phase of the startup loop drains at seed time, and
	 * a recorder buckets it as startup rather than as a tick. */
	readonly schedules?: readonly SchedulePhase[];
	/** Apply-system name (diagnostics). Default `"host_command_apply"`. */
	readonly name?: string;
	/** When provided, the apply system also drains the world's SAB `command_ring`
	 * through this dispatcher at each schedule head, the cross-thread and wire
	 * transport, resolving to the same `applyHostCommand` as the typed queue.
	 * The ECS `Store` always allocates a ring. If one is somehow absent
	 * (`command_ring_off === 0`) the ring drain is a no-op. Bind opcodes with the
	 * `ring_*_codec` factories, or `dispatcher.on` for a consumer's own ops. */
	readonly ring?: HostCommandDispatcher;
	/** When provided, every command the apply system drains, from both transports
	 * (typed queue and `onCommand`-bound ring ops), is logged into this sink,
	 * tagged with the tick and the `dt`, for record and replay. Off by default: an
	 * un-recorded seam keeps the original tap-free drain and pays nothing.
	 * {@link HostCommandRecorder} is the in-tree sink. Replay it with
	 * `replayCommandLog`. */
	readonly recorder?: HostCommandSink;
}

interface Seam {
	readonly ecs: ECS;
	readonly systems: SystemDescriptor[];
	readonly off: () => void;
}

const seams = new WeakMap<HostCommandQueue, Seam>();

function removeSeam({ ecs, systems, off }: Seam): void {
	for (const desc of systems) ecs.removeSystem(desc);
	off();
}

/**
 * Tear down a seam installed by {@link installHostCommands}: removes
 * its apply systems from the world's schedule and clears any still-buffered
 * commands. The queue itself stays usable as a buffer, but nothing drains it
 * until a new seam is installed. No-op (returns `false`) if `queue` was not
 * produced by `installHostCommands` on this world.
 */
export function uninstallHostCommands(ecs: ECS, queue: HostCommandQueue): boolean {
	const seam = seams.get(queue);
	// contract: COMMAND-36
	if (seam?.ecs !== ecs) return false;
	seams.delete(queue);
	removeSeam(seam);
	queue.clear();
	return true;
}

/**
 * Install the write seam on `world`: registers the blessed `exclusive`
 * command-apply system at the head of the given schedules and returns the
 * {@link HostCommandQueue} to enqueue into. Opt-in and explicit, the write
 * counterpart to the Solid plugin's `solid()` read view.
 *
 * Call this before adding your own systems and before `ecs.startup()`: the
 * apply system must be registered first so insertion order runs it at the head
 * of its phase (a phase has no dedicated "first" slot), and the PRE_STARTUP
 * drain only fires if it exists before startup.
 *
 * Lives in the world core, and not in a plugin: unlike the read side there is
 * no framework dependency to quarantine. This is pure ECS plumbing over the
 * deferred buffers and `SystemContext` the core already owns.
 */
export function installHostCommands(ecs: ECS, opts?: HostCommandsOptions): HostCommandQueue {
	const schedules: readonly SchedulePhase[] = [
		...(opts?.schedules ?? [SCHEDULE.PRE_STARTUP, SCHEDULE.PRE_UPDATE])
	];
	const recorder = opts?.recorder;
	for (const phase of schedules) {
		// contract: COMMAND-15
		if (recorder === undefined || phaseLoopOf(phase) !== "fixed") continue;
		throw new ECSError(
			ECS_ERROR.INVALID_RECORDER_SCHEDULE,
			`installHostCommands: a recorder cannot drain at ${phaseNameOf(phase)}, a phase of the fixed loop. It would log the fixed timestep and not the host update dt, so a replay would diverge. Drain at a phase of the update loop instead.`
		);
	}
	const queue = new HostCommandQueue();
	const store = ecs["_store"];
	// contract: COMMAND-4
	queue["_copyValues"] = (def, values) =>
		!DEV && Object.getPrototypeOf(values) === Object.prototype
			? { ...values }
			: store.readValues(def, values);
	const installed: SystemDescriptor[] = [];
	const name = opts?.name ?? "host_command_apply";
	const ring = opts?.ring;
	const recording =
		recorder === undefined ? undefined : new HostRecording(store, recorder, () => queue.clear());
	// contract: COMMAND-12
	const offTransact = ecs.onTransact(() => {
		const pending = queue.save();
		const loaded = recording?.save();
		const recorded = recorder?.save?.();
		return () => {
			pending();
			loaded?.();
			recorded?.();
		};
	});
	// contract: COMMAND-13
	const offRestore = ecs.onRestore(() => queue.clear());
	const seam: Seam = {
		ecs,
		systems: installed,
		off: () => {
			offTransact();
			offRestore();
			// contract: COMMAND-16
			store.watches = store.watches.filter((watch) => watch !== recording);
			queue["_tracked"] = null;
			queue["_onHostClear"] = () => {};
		}
	};
	seams.set(queue, seam);
	const tap = recording?.tap;
	if (recording !== undefined) {
		// contract: COMMAND-16
		store.watches = [...store.watches, recording];
		queue["_tracked"] = store;
		queue["_onHostClear"] = recording.queueCleared;
	}
	const drain = (ctx: SystemContext): void => {
		try {
			// contract: COMMAND-1
			queue.drain(ctx, tap);
			if (ring !== undefined) {
				const buffer = ecs.columnStore;
				const ringOff = buffer.header.commandRingOff;
				// contract: RING-2
				if (ringOff !== 0) ring.drain(ctx, buffer.view, ringOff, queue["_replay"]?.refuse ?? tap);
			}
		} catch (error) {
			// contract: COMMAND-7
			try {
				ctx.flush();
			} catch {}
			throw error;
		}
	};
	try {
		for (const label of schedules) {
			const isUpdateDrain = phaseLoopOf(label) !== "startup";
			const apply = ecs.registerSystem({
				name: `${name}:${phaseNameOf(label)}`,
				reads: [],
				writes: [],
				// contract: ACCESS-2
				exclusive: true,
				fn:
					recorder === undefined || recording === undefined
						? drain
						: (ctx, dt) => {
								const { simulating } = store;
								// contract: COMMAND-21
								store.simulating = false;
								recording.openDrain();
								// contract: COMMAND-29
								if (isUpdateDrain) recorder.openTick(ctx.ecsTick, dt);
								try {
									drain(ctx);
								} finally {
									store.simulating = simulating;
								}
							}
			});
			installed.push(apply);
			ecs.addSystems(label, apply);
		}
	} catch (error) {
		// contract: COMMAND-35
		seams.delete(queue);
		removeSeam(seam);
		throw error;
	}
	return queue;
}
