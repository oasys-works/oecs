/**
 * Host → ECS write seam. The write-symmetric counterpart to the Solid
 * plugin's read side (`@oasys/oecs/solid`): a sanctioned path for
 * host and UI code, a level editor, a local sim's controls, dev tools, an
 * inspector, or (as one consumer among others) a server applying validated
 * commands, to mutate the world from outside the system schedule.
 *
 * The shape, de-risked by a prototype (since removed, superseded by the shipped
 * seam + editor layer):
 *   - A host enqueues typed `HostCommand`s off-schedule. `enqueue` is pure. It
 *     only buffers. It can never touch the world from an arbitrary callback.
 *   - A blessed, `exclusive` command-apply system drains the queue at the
 *     schedule head (PRE_STARTUP for seed-time, PRE_UPDATE every frame) through
 *     one dispatch (`applyHostCommand`), issuing `SystemContext` deferred ops
 *     so every change lands at the existing phase-tail flush.
 *   - Observers then fire and the Solid plugin publishes at the settle point,
 *     and one commit per tick closes the loop.
 *
 * Why a queue and not direct mutation: structural safety (the deferred-flush
 * apply point is the same one systems use), and a reified command stream that a
 * tools layer can stack for undo and redo or log for record and replay, all of which
 * hold with or without a server. See `docs/api/host-write-seam.md`.
 *
 * `HostCommand` is plain data on purpose: it is the shared contract the SAB
 * `command_ring` codec (the second transport, `HostCommandDispatcher` +
 * `ring_*_codec`) decodes into and an editor or undo layer reifies, one
 * vocabulary, one `applyHostCommand` dispatch, regardless of transport. The
 * typed queue is the default for in-process hosts. The ring is the cross-thread
 * and wire path (the sim worker, later the server).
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

/** Extracts the schema out of a `ComponentDef` handle. */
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
	/** Apply what is deferred, so the next command sees it. */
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
	apply(cmd: HostCommand): void {
		this._tap?.(cmd);
		applyHostCommand(this._ctx, cmd);
	}

	/** @internal */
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
	// The sender cannot know what dies before the drain, so this is no mistake.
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
			if (ctx.isAlive(cmd.target)) ctx.addRelation(cmd.eid, cmd.relation, cmd.target);
			return undefined;
		case "remove_relation":
			ctx.removeRelation(cmd.eid, cmd.relation, cmd.target);
			return undefined;
		default:
			// Exhaustiveness: a new HostCommand kind that misses a case here is a
			// compile error (and a hard throw for a foreign or deserialized value),
			// without this, an unhandled kind silently returned `undefined`.
			return assertNever(cmd, "HostCommand kind");
	}
}

/** An entry of the queue that the simulation made. */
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
		// A callback of the entry queues for the side that queued the entry.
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
		if (this._entry.kind === "edit") this._entry.drop();
	}
}

/** The commands of one replayed update, or of the startup. */
export interface ReplayFeed {
	openDrain(): void;
	/** The next command from outside, or `undefined` when the simulation is next
	 * or when the drain is over. */
	nextOutside(): HostCommand | undefined;
	/** Compare a command of the simulation with the log. */
	check(cmd: HostCommand): void;
	/** Throw for a command that the log does not hold. */
	readonly refuse: (cmd: HostCommand | HostEdit) => never;
	closeDrain(): void;
}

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
	/** Copies the values that a command carries. A caller's object can be a ref
	 * into a row that moves before the drain. */
	private _copyValues: CopyValues = (_def, values) => values;
	/** The world whose simulation queues here, while a recorder or a replay
	 * tells its commands from those of the host. */
	private _tracked: Store | null = null;
	private _replay: ReplayFeed | null = null;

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
		if (cmd.kind === "spawn")
			this._put({
				...cmd,
				kind: "spawn",
				components: this._copyEntries(cmd.components),
				onSpawned: cmd.onSpawned?.bind(cmd)
			});
		else if (cmd.kind === "add_component")
			this._put({
				...cmd,
				kind: "add_component",
				eid: cmd.eid,
				def: cmd.def,
				values: this._copyValues(cmd.def, cmd.values)
			});
		else this._put(cmd);
		return this;
	}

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
		const dropped = this._batch.slice(this._next).concat(this._pending);
		this._pending.length = 0;
		this._batch.length = this._next;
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
		// Take the batch: a command's `onSpawned` could enqueue more, those run
		// next drain, not this one (keeps a frame's commands within one tick).
		const batch = this._pending;
		this._pending = this._batch;
		this._batch = batch;
		let world: HostEditWorld | undefined;
		try {
			// `clear()` in a callback cuts the batch, so read the length each time.
			while (this._next < batch.length) {
				const cmd = batch[this._next];
				if (cmd.kind === "edit") {
					world ??= new HostEditWorld(ctx, tap);
					// An observer can throw here, and the edit must still be in the queue.
					if (cmd.settled) world.settle();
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
			if (this._next < batch.length) this._pending = batch.slice(this._next).concat(this._pending);
			batch.length = 0;
			this._next = 0;
		}
	}

	/** The drain of a replay. The log gives the commands from outside, and the
	 * simulation has queued its own again. */
	private _drainReplay(
		ctx: SystemContext,
		feed: ReplayFeed,
		tap: ((cmd: HostCommand) => void) | undefined
	): number {
		if (this._batch.length > 0) return 0;
		const store = ctx["_store"];
		const { simulating } = store;
		const batch = this._pending;
		this._pending = this._batch;
		this._batch = batch;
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
			this._pending = batch.splice(this._next).concat(this._pending);
			batch.length = 0;
			this._next = 0;
		}
	}
}

// ===========================================================================
// SAB command_ring transport, the second transport.
//
// The typed `HostCommandQueue` above is the in-process transport. This is its
// cross-thread and wire counterpart. A producer on another thread (the sim
// worker, later the server applying validated commands) pushes opaque 15-byte
// slots into the SAB `command_ring`, and the apply system drains them through
// the same `applyHostCommand`. One opcode registry, one apply path, two
// serializations. Do not fork the bus.
// ===========================================================================

/** Bytes of the payload region inside one `command_ring` slot (15). The slot's
 * leading byte is the opCode. `COMMAND_RING_SLOT_BYTES` (16) is the whole slot. */
export const HOST_COMMAND_PAYLOAD_BYTES = COMMAND_RING_SLOT_BYTES - 1;

/** Validate a ring opCode the way the SAB layer does everywhere. `0` is the
 * reserved empty-slot marker (`COMMAND_OP_EMPTY`) and can never carry a command,
 * so a code is a `u8` in `[1, 255]`. */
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

/** Write an `EntityID` into the leading `u32` of a fresh 15-byte payload. The id
 * rides as a `u32` because an `EntityID` is a 31-bit packed handle (20-bit index
 * | 11-bit generation). It always fits, and packing it this way is what frees
 * room for an `f64` value within the 15-byte slot (the prototype's finding: a
 * naïve `(eid: f64, value: f64)` is 16 B and would not fit). */
function encodeEid(eid: StoredEntity): Uint8Array {
	const out = new Uint8Array(HOST_COMMAND_PAYLOAD_BYTES);
	new DataView(out.buffer).setUint32(0, eid, true);
	return out;
}

/** Read the leading `u32` of a payload back as an `EntityID`. */
function decodeEid(payload: Uint8Array): EntityID {
	const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	// boundary: branded-ID bridging, a decoded `u32` is an `EntityID` handle.
	return dv.getUint32(0, true) as EntityID;
}

/**
 * Ring codec for a `setField` on a fixed `(def, field)`. The component + field
 * are bound into the codec, not carried in the bytes, the consumer-owned-codec
 * rule (mirroring `command_dispatch`): the engine ships the mechanism, a
 * consumer's codec knows which component+field an opcode means.
 *
 *   Payload (15 B): `[ eid: u32 LE @0 ][ value: f64 LE @4 ][ _reserved: 3 B @12 ]`
 *
 * `value` rides as `f64`, which covers every numeric column type losslessly
 * within range. The trailing 3 bytes stay zero. Packing the id as `u32` makes
 * `setField` fit the 15-byte slot.
 */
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
			dv.setUint32(0, cmd.eid, true);
			dv.setFloat64(4, cmd.value, true);
			return out;
		},
		decode(payload) {
			const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
			return {
				kind: "set_field",
				// boundary: branded-ID bridging, a decoded `u32` is an `EntityID` handle.
				eid: dv.getUint32(0, true) as EntityID,
				// schema-erased into the flat HostCommand union (the callable def is invariant in S).
				def: def as ComponentDef,
				field,
				value: dv.getFloat64(4, true)
			};
		}
	};
}

/** Ring codec for `despawn`, `[ eid: u32 LE @0 ]`, trailing 11 B reserved-zero. */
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

/** Ring codec for `disable`, `[ eid: u32 LE @0 ]`, trailing 11 B reserved-zero. */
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

/** Ring codec for `enable`, `[ eid: u32 LE @0 ]`, trailing 11 B reserved-zero. */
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

/**
 * Ring codec for `removeComponent` of a fixed `def`, `[ eid: u32 LE @0 ]`, the
 * component bound into the codec (consumer-owned-codec rule). `spawn` and
 * `addComponent` are deliberately absent: they carry component field values
 * that don't fit the 15-byte slot generically, so they stay typed-transport-only
 * (the prototype's finding, the in-process queue has no width limit).
 */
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

/** A ctx-aware applier for one ring opcode: runs on the system `ctx` (which the
 * apply system holds) with the raw 15-byte payload. `tap`, when present, is the
 * record and replay hook, a generic, `onCommand`-bound applier decodes the
 * slot to a `HostCommand` and feeds it to `tap` before applying, so ring-sourced
 * commands land in the same log as typed-queue ones. A raw `on` applier (a
 * consumer's own non-`HostCommand` op, e.g. the game's `spawn_unit`) has no
 * `HostCommand` to surface and ignores `tap`. */
export type RingCommandApplier = (
	ctx: SystemContext,
	payload: Uint8Array,
	tap?: (cmd: HostCommand) => void
) => void;

/**
 * Drains the SAB `command_ring` as the second host-command transport, dispatching
 * each opcode to a bound applier. Two binding styles:
 *
 *   - `onCommand(op, codec)`, decode the slot to a `HostCommand` and run it
 *     through the one `applyHostCommand` (the same dispatch the typed queue
 *     uses). This is the generic cross-thread and wire host-write path.
 *   - `on(op, applier)`, a raw ctx-aware handler for a consumer's own ring ops
 *     that aren't generic host commands (e.g. the game's `spawn_unit`, which runs
 *     a BFS placement + game spawn). Same drain, same ring: the "one bus".
 *
 * Opcodes + codecs are consumer-supplied, the engine ships the mechanism and the
 * `ring_*_codec` factories, never the opcode numbers (mirrors `command_dispatch`).
 *
 * Exactly one dispatcher should drain a given ring, a second drain would consume
 * the first's slots. The in-process apply system passes its dispatcher via
 * `installHostCommands({ ring })`. A system that owns a timing-coupled drain
 * point (e.g. `wave_spawn`, which must drain between the spatial-index build and
 * the flow-field rebuild) constructs one and calls `drain` itself.
 */
export class HostCommandDispatcher {
	private readonly _appliers = new Map<number, RingCommandApplier>();

	/** Bind a raw ctx-aware applier to `opCode`. Re-binding replaces. */
	on(opCode: number, applier: RingCommandApplier): this {
		assertRingOpCode(opCode);
		this._appliers.set(opCode, applier);
		return this;
	}

	/** Unbind `opCode`. Returns whether a binding was removed. Subsequent
	 * slots carrying it hit the unknown-opcode path. */
	off(opCode: number): boolean {
		return this._appliers.delete(opCode);
	}

	/** Bind a `HostCommand` codec to `opCode`: each matching slot is decoded and
	 * run through `applyHostCommand`, the same dispatch the typed queue uses.
	 * A drain-time `tap` (record and replay) sees the decoded command before it
	 * applies, so ring-sourced commands share one log with the typed transport. */
	onCommand(opCode: number, codec: PayloadCodec<HostCommand>): this {
		return this.on(opCode, (ctx, payload, tap) => {
			const cmd = codec.decode(payload);
			tap?.(cmd);
			applyHostCommand(ctx, cmd);
		});
	}

	/** Drain every pending slot, dispatching each to its bound applier. Unbound
	 * opcodes are skipped (the read head still advances, matching
	 * `drainCommandRing` and `CommandDispatcher`). Returns slots drained. `tap`,
	 * when present, is forwarded to each applier as the record and replay hook.
	 * Only an `onCommand`-bound (generic `HostCommand`) opcode surfaces to it. */
	drain(
		ctx: SystemContext,
		view: DataView,
		ringOff: number,
		tap?: (cmd: HostCommand) => void
	): number {
		return drainCommandRing(view, ringOff, (opCode, payload) => {
			const applier = this._appliers.get(opCode);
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
	 * `"restored"` for a save that the log does not hold. */
	openUpdate?(tick: number, dt: number, loaded: "restored" | "rewound" | undefined): void;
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

type Loaded = "restored" | "rewound" | undefined;

interface LogPoint {
	readonly back: () => boolean;
	readonly loaded: Loaded;
}

/** Feeds one sink with the updates, the drains and the restores of a world. */
export class HostRecording implements WorldWatch {
	private readonly _points = new WeakMap<Uint8Array, LogPoint>();
	private _loaded: Loaded;
	private _drain = -1;
	private _depth = 0;
	private _started = false;

	constructor(
		private readonly _store: Store,
		private readonly _sink: HostCommandSink,
		private readonly _clearQueue: () => void
	) {}

	readonly tap = (cmd: HostCommand): void => {
		this._sink.record(cmd, this._drain, this._store.simulating);
	};

	openDrain(): void {
		this._drain++;
	}

	startupEnded(): void {
		this._started = true;
		const { _sink: sink, _store: store } = this;
		if (store.deterministic) sink.closeStartup?.(store.stateHash());
	}

	updateBegan(tick: number, dt: number): void {
		if (this._depth++ > 0) return;
		this._drain = -1;
		const loaded = this._loaded;
		this._loaded = undefined;
		this._sink.openUpdate?.(tick, dt, loaded);
	}

	updateEnded(ok: boolean): void {
		if (--this._depth > 0) return;
		this._started = true;
		const { _sink: sink, _store: store } = this;
		if (sink.closeUpdate === undefined) return;
		let hash: number | undefined;
		try {
			if (store.deterministic) hash = store.stateHash();
		} catch (error) {
			// The error of an update that threw is on its way to the caller.
			if (ok) throw error;
		}
		sink.closeUpdate(!ok, hash);
	}

	captured(save: Uint8Array): void {
		if (this._depth > 0 || !this._started || this._sink.mark === undefined) return;
		this._points.set(save, { back: this._sink.mark(), loaded: this._loaded });
	}

	restored(save: Uint8Array): void {
		this._clearQueue();
		// A save that is loaded before `startup()` is a part of the world that a replay gets.
		if (!this._started) return;
		const point = this._depth > 0 ? undefined : this._points.get(save);
		this._loaded = point?.back() ? (point.loaded ?? "rewound") : "restored";
	}

	save(): () => void {
		const { _loaded: loaded } = this;
		return () => {
			this._loaded = loaded;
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

// queue → the apply-system descriptors its seam registered, for uninstall.
const seamSystems = new WeakMap<HostCommandQueue, SystemDescriptor[]>();
const seamSavers = new WeakMap<HostCommandQueue, () => void>();

/**
 * Tear down a seam installed by {@link installHostCommands}: removes
 * its apply systems from the world's schedule and clears any still-buffered
 * commands. The queue itself stays usable as a buffer, but nothing drains it
 * until a new seam is installed. No-op (returns `false`) if `queue` was not
 * produced by `installHostCommands` on this world.
 */
export function uninstallHostCommands(ecs: ECS, queue: HostCommandQueue): boolean {
	const descs = seamSystems.get(queue);
	if (descs === undefined) return false;
	for (const desc of descs) ecs.removeSystem(desc);
	seamSystems.delete(queue);
	seamSavers.get(queue)?.();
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
	const queue = new HostCommandQueue();
	const store = ecs["_store"];
	// A spread is the fast copy, and it misses what a prototype holds, as in a ref.
	queue["_copyValues"] = (def, values) =>
		!DEV && Object.getPrototypeOf(values) === Object.prototype
			? { ...values }
			: store.readValues(def, values);
	const installed: SystemDescriptor[] = [];
	seamSystems.set(queue, installed);
	const name = opts?.name ?? "host_command_apply";
	const ring = opts?.ring;
	const recorder = opts?.recorder;
	const recording =
		recorder === undefined ? undefined : new HostRecording(store, recorder, () => queue.clear());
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
	const offRestore = ecs.onRestore(() => queue.clear());
	seamSavers.set(queue, () => {
		offTransact();
		offRestore();
		// A new list, so an update in progress still ends for each watch.
		store.watches = store.watches.filter((watch) => watch !== recording);
		queue["_tracked"] = null;
	});
	// The drain tap, or undefined for a tap-free drain. Stable across ticks, no
	// per-tick allocation.
	const tap = recording?.tap;
	const schedules: readonly SchedulePhase[] = opts?.schedules ?? [
		SCHEDULE.PRE_STARTUP,
		SCHEDULE.PRE_UPDATE
	];
	// A recorder logs each tick's `ecs.update(dt)` so `replayCommandLog` can
	// re-issue it. A fixed-loop drain receives the fixed timestep and not the
	// host's variable update dt. Recording there would replay
	// `update(fixedTimestep)` and diverge, because the fixed sub-step count
	// changes and any system that integrates dt reads another value. That breaks
	// the per-tick `stateHash` match which is replay fidelity. The refusal reads
	// the loop and not the name, because `addPhase` can put a phase of any name
	// in the fixed loop.
	if (recorder !== undefined) {
		for (const phase of schedules) {
			if (phaseLoopOf(phase) !== "fixed") continue;
			throw new ECSError(
				ECS_ERROR.INVALID_RECORDER_SCHEDULE,
				`installHostCommands: a recorder cannot drain at ${phaseNameOf(phase)}, a phase of the fixed loop. It would log the fixed timestep and not the host update dt, so a replay would diverge. Drain at a phase of the update loop instead.`
			);
		}
	}
	if (recording !== undefined) {
		store.watches = [...store.watches, recording];
		queue["_tracked"] = store;
	}
	const drain = (ctx: SystemContext): void => {
		// Both transports resolve to the same `applyHostCommand`: the typed
		// in-process queue, then the SAB ring (cross-thread or wire) if bound.
		// `tap` (the recorder, if any) observes each in apply order.
		try {
			queue.drain(ctx, tap);
			if (ring !== undefined) {
				const buffer = ecs.columnStore;
				const ringOff = buffer.header.commandRingOff;
				if (ringOff !== 0) ring.drain(ctx, buffer.view, ringOff, queue["_replay"]?.refuse ?? tap);
			}
		} catch (error) {
			// The commands before the one that threw have left the queue, so
			// apply them before the frame drops what is pending.
			try {
				ctx.flush();
			} catch {
				// The caller throws the error that came first.
			}
			throw error;
		}
	};
	// One descriptor per phase: a descriptor can only be scheduled once, and we
	// want the queue drained at the head of each listed phase. All share the one
	// queue, so a command enqueued before startup drains at `PRE_STARTUP` and a
	// command enqueued between ticks drains at the next `PRE_UPDATE`.
	for (const label of schedules) {
		const isUpdateDrain = phaseLoopOf(label) !== "startup";
		const apply = ecs.registerSystem({
			name: `${name}:${phaseNameOf(label)}`,
			// `reads` and `writes` are required by `SystemConfig` but empty here: the
			// apply system declares nothing because it mutates components not known
			// at registration. Full world access: the host may queue mutations to
			// anything. The deferred-flush apply point is unchanged, so structural
			// safety holds. `exclusive` only waives the DEV access check.
			reads: [],
			writes: [],
			exclusive: true,
			fn:
				recorder === undefined || recording === undefined
					? drain
					: (ctx, dt) => {
							const { simulating } = store;
							store.simulating = false;
							recording.openDrain();
							// A `STARTUP`-phase drain skips this, landing seed-time commands in
							// the recorder's startup bucket.
							if (isUpdateDrain) recorder.openTick(ctx.ecsTick, dt);
							try {
								drain(ctx);
							} finally {
								store.simulating = simulating;
							}
						}
		});
		ecs.addSystems(label, apply);
		installed.push(apply);
	}
	return queue;
}
