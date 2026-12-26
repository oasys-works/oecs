/**
 * The editor: undo and redo over the queue of host commands.
 *
 * `Editor` holds the two stacks of transactions, and an `EditStep` is one edit in
 * them. It goes to the `HostCommandQueue` of `core/ecs/host_commands.ts` and changes
 * the world through the `HostEditWorld` that the queue hands it. `EntityRefs` knows
 * the entities of the edits by their current id.
 */
import { DEV } from "../../dev_flag";
import type {
	ComponentDef,
	ComponentHandle,
	ComponentSchema,
	EntityID,
	RelationDef,
	StoredEntity,
	CompleteFieldValues,
	FieldValues,
	HostCommand,
	HostCommandQueue,
	HostEdit,
	HostEditWorld,
	SpawnEntry,
	SpawnEntries
} from "../../core/ecs";

/**
 * Reads the committed value of one `(entity, component, field)` slot, the editor
 * uses it to tell when a pending value has landed. Wire it to a live read
 * channel, such as a `@oasys/oecs/solid` view, or to `ecs.tryGetField`.
 * `undefined` means that the slot does not exist.
 */
export type FieldReader = (
	entityId: EntityID,
	def: ComponentDef,
	field: string
) => number | undefined;

/**
 * A reified, undoable unit of editor work: the `forward` commands and their
 * `inverse`, both plain `HostCommand` data. An edit records its inverse when it
 * applies, so `inverse` is empty before that tick and after an undo. The links and
 * the disabled state of a despawned entity are not in it, because they need the id
 * that the respawn makes.
 */
export interface EditorTransaction {
	readonly forward: readonly HostCommand[];
	readonly inverse: readonly HostCommand[];
}

interface EntityRef {
	id: StoredEntity | undefined;
	readonly key: number;
}

type Op =
	| {
			readonly kind: "spawn";
			readonly ref: EntityRef;
			readonly components: readonly SpawnEntry[];
			readonly onSpawned?: (entityId: EntityID) => void;
	  }
	| { readonly kind: "despawn" | "disable" | "enable"; readonly ref: EntityRef }
	| {
			readonly kind: "add_component";
			readonly ref: EntityRef;
			readonly def: ComponentDef;
			readonly values: FieldValues<ComponentSchema>;
	  }
	| { readonly kind: "remove_component"; readonly ref: EntityRef; readonly def: ComponentDef }
	| {
			readonly kind: "set_field";
			readonly ref: EntityRef;
			readonly def: ComponentDef;
			readonly field: string;
			readonly value: number;
	  }
	| {
			readonly kind: "link";
			readonly ref: EntityRef;
			readonly target: EntityRef;
			readonly was: StoredEntity;
			readonly relation: RelationDef;
			readonly exclusive: boolean;
	  };

class EntityRefs {
	private _byId = new Map<StoredEntity, EntityRef>();
	private _saved: ReadonlyMap<StoredEntity, EntityRef> | null = null;
	private _nextKey = 0;

	create(): EntityRef {
		return { id: undefined, key: this._nextKey++ };
	}

	of(id: StoredEntity): EntityRef {
		if (DEV && ((id | 0) !== id || id < 0)) {
			throw new TypeError(
				`editor: ${String(id)} is not an entity id. A read past the end of an array and a call that found nothing both give such a value. Pass an id that spawn returned`
			);
		}
		const known = this._byId.get(id);
		if (known !== undefined) return known;
		const ref = this.create();
		this.bind(ref, id);
		return ref;
	}

	peek(id: StoredEntity): EntityRef | undefined {
		return this._byId.get(id);
	}

	// contract: EDITOR-2
	bind(ref: EntityRef, id: StoredEntity): void {
		this._saved = null;
		if (ref.id !== undefined && this._byId.get(ref.id) === ref) this._byId.delete(ref.id);
		ref.id = id;
		this._byId.set(id, ref);
	}

	// contract: COMMAND-12
	save(): () => void {
		const saved = (this._saved ??= new Map(this._byId));
		return () => {
			for (const ref of this._byId.values()) ref.id = undefined;
			for (const [id, ref] of saved) ref.id = id;
			this._byId = new Map(saved);
		};
	}

	clear(): void {
		this._saved = null;
		this._byId.clear();
	}
}

function commandOf(op: Op): HostCommand | null {
	if (op.kind === "spawn") {
		const { components, onSpawned } = op;
		return { kind: "spawn", components, onSpawned };
	}
	const eid = op.ref.id;
	if (eid === undefined) return null;
	switch (op.kind) {
		case "add_component":
			return { kind: op.kind, eid, def: op.def, values: op.values };
		case "remove_component":
			return { kind: op.kind, eid, def: op.def };
		case "set_field":
			return { kind: op.kind, eid, def: op.def, field: op.field, value: op.value };
		case "link":
			return op.target.id === undefined
				? null
				: { kind: "add_relation", eid, relation: op.relation, target: op.target.id };
		default:
			return { kind: op.kind, eid };
	}
}

class EditStep {
	inverse: readonly Op[] | null = null;
	pendingBefore: number | undefined;
	readonly redo: HostEdit;
	readonly undo: HostEdit;

	constructor(
		readonly forward: Op,
		private readonly _refs: EntityRefs,
		private readonly _onDone: (step: EditStep, stored: number | undefined) => void
	) {
		const save = () => this._save();
		// contract: COMMAND-9, EDITOR-5
		const drop = () => this._onDone(this, undefined);
		this.redo = {
			kind: "edit",
			// contract: COMMAND-10
			settled: forward.kind !== "spawn",
			run: (world) => {
				this._apply(world);
				this._land(world);
			},
			save,
			drop
		};
		this.undo = {
			kind: "edit",
			// contract: COMMAND-10
			settled: true,
			run: (world) => {
				this._revert(world);
				this._land(world);
			},
			save,
			drop
		};
	}

	private _land(world: HostEditWorld): void {
		const op = this.forward;
		if (op.kind !== "set_field") return;
		const { id } = op.ref;
		const stored =
			id !== undefined && world.isAlive(id) ? world.fieldOf(id, op.def, op.field) : undefined;
		this._onDone(this, stored);
	}

	private _apply(world: HostEditWorld): void {
		// contract: EDITOR-1
		if (this.inverse !== null) return;
		this.inverse = this._inverseOf(world);
		this._execute(this.forward, world);
	}

	private _revert(world: HostEditWorld): void {
		const { inverse } = this;
		// contract: EDITOR-1
		if (inverse === null) return;
		this.inverse = null;
		for (const op of inverse) this._execute(op, world);
	}

	// contract: COMMAND-12
	private _save(): () => void {
		const { inverse } = this;
		const refs = this._refs.save();
		return () => {
			this.inverse = inverse;
			refs();
		};
	}

	private _execute(op: Op, world: HostEditWorld): void {
		if (op.kind === "link") {
			this._link(op, world);
			return;
		}
		const cmd = commandOf(op);
		if (cmd === null) return;
		if (op.kind !== "spawn" || cmd.kind !== "spawn") {
			world.apply(cmd);
			return;
		}
		world.apply({
			kind: "spawn",
			components: op.components,
			onSpawned: (id) => {
				// contract: EDITOR-2
				this._refs.bind(op.ref, id);
				op.onSpawned?.(id);
			}
		});
	}

	// contract: EDITOR-4
	private _link(op: Op & { kind: "link" }, world: HostEditWorld): void {
		const eid = op.ref.id;
		const target = op.target.id;
		if (eid === undefined || target === undefined) return;
		if (!world.isAlive(eid) || !world.isAlive(target)) return;
		const { relation, was } = op;
		if (was !== target && world.targetsOf(eid, relation).includes(was))
			world.apply({ kind: "remove_relation", eid, relation, target: was });
		if (op.exclusive && world.targetsOf(eid, relation).length > 0) return;
		world.apply({ kind: "add_relation", eid, relation, target });
	}

	// contract: EDITOR-1
	private _inverseOf(world: HostEditWorld): Op[] {
		const op = this.forward;
		const { ref } = op;
		if (op.kind === "spawn") return [{ kind: "despawn", ref }];
		const eid = ref.id;
		if (eid === undefined || !world.isAlive(eid)) return [];
		switch (op.kind) {
			case "despawn":
				return this._respawnOf(eid, world);
			case "set_field": {
				const value = world.fieldOf(eid, op.def, op.field);
				return value === undefined ? [] : [{ ...op, value }];
			}
			case "add_component": {
				const { def } = op;
				const values = world.valuesOf(eid, def);
				return [
					values === undefined
						? { kind: "remove_component", ref, def }
						: { kind: "add_component", ref, def, values }
				];
			}
			case "remove_component": {
				const { def } = op;
				const values = world.valuesOf(eid, def);
				if (values === undefined) return [];
				return [{ kind: "add_component", ref, def, values }];
			}
			case "disable":
				return world.isDisabled(eid) ? [] : [{ kind: "enable", ref }];
			case "enable":
				return world.isDisabled(eid) ? [{ kind: "disable", ref }] : [];
			default:
				return [];
		}
	}

	// contract: EDITOR-3
	private _respawnOf(root: EntityID, world: HostEditWorld): Op[] {
		const spawns: Op[] = [];
		const links: Op[] = [];
		const toggles: Op[] = [];
		// contract: RELATION-20
		const doomed = world.doomedWith(root);
		const dying = new Set<StoredEntity>(doomed);
		for (const id of doomed) {
			const ref = this._refs.of(id);
			spawns.push({ kind: "spawn", ref, components: world.componentsOf(id) });
			for (const { relation, exclusive, source, target } of world.linksOf(id)) {
				if (source !== id && dying.has(source)) continue;
				links.push({
					kind: "link",
					ref: this._refs.of(source),
					target: this._refs.of(target),
					was: target,
					relation,
					exclusive
				});
			}
			if (world.isDisabled(id)) toggles.push({ kind: "disable", ref });
		}
		return [...spawns, ...links, ...toggles];
	}
}

class EditTxn implements EditorTransaction {
	readonly steps: EditStep[] = [];

	get forward(): readonly HostCommand[] {
		return commandsOf(this.steps.map((step) => step.forward));
	}

	get inverse(): readonly HostCommand[] {
		return commandsOf(
			this.steps.flatMap(({ forward, inverse }) =>
				(inverse ?? []).filter((op) => forward.kind !== "despawn" || op.kind === "spawn")
			)
		);
	}
}

function commandsOf(ops: readonly Op[]): HostCommand[] {
	return ops.flatMap((op) => commandOf(op) ?? []);
}

function fieldKey(ref: EntityRef, def: ComponentHandle, field: string): string {
	return `${ref.key}:${def.id}:${field}`;
}

interface PendingValue {
	readonly step: EditStep;
	readonly value: number;
	readonly seen: number | undefined;
}

const txns = new WeakMap<TransactionBuilder, EditTxn>();

/**
 * Accumulates the edits of one transaction. Each method appends one edit, and the
 * edit records its own inverse when it applies.
 *
 * Obtained from {@link Editor.transaction}. Never constructed directly.
 */
export class TransactionBuilder {
	private readonly _staged = new Map<string, number>();

	/** @internal */
	constructor(
		private readonly _refs: EntityRefs,
		private readonly _pending: (
			entityId: EntityID,
			def: ComponentHandle,
			field: string
		) => number | undefined,
		private readonly _onDone: (step: EditStep, stored: number | undefined) => void,
		private readonly _copyValues: HostCommandQueue["_copyValues"]
	) {
		txns.set(this, new EditTxn());
	}

	private _push(op: Op): EditStep {
		const step = new EditStep(op, this._refs, this._onDone);
		txns.get(this)!.steps.push(step);
		return step;
	}

	/**
	 * Spawn an entity carrying `components`. Inverse: despawn the created entity.
	 * `onSpawned` receives the new id, and it runs again on each redo.
	 */
	spawn<Defs extends readonly ComponentDef[]>(
		components: SpawnEntries<Defs>,
		onSpawned?: (entityId: EntityID) => void
	): this;
	spawn(components: readonly SpawnEntry[], onSpawned?: (entityId: EntityID) => void): this {
		// contract: COMMAND-4
		const copies = components.map(({ def, values }) => ({
			def,
			values: this._copyValues(def, values)
		}));
		this._push({ kind: "spawn", ref: this._refs.create(), components: copies, onSpawned });
		return this;
	}

	/**
	 * Despawn `entityId`. Inverse: spawn it again with the components, the links and
	 * the disabled state that it had, together with each entity that a relation
	 * destroyed with it. Undo brings back the data, not the identity: the new entity
	 * gets a fresh id, and the other steps of the entity follow it.
	 *
	 * `_restore` has no effect, because the edit reads the state when it applies.
	 */
	despawn<Defs extends readonly ComponentDef[]>(
		entityId: EntityID,
		_restore?: SpawnEntries<Defs>
	): this;
	despawn(entityId: EntityID, _restore?: readonly SpawnEntry[]): this {
		this._push({ kind: "despawn", ref: this._refs.of(entityId) });
		return this;
	}

	/** Set `field` of `def` on `entityId` to `value`. Inverse: set it back to the
	 * value it had just before this edit applied. */
	setField<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		field: string & keyof S,
		value: number
	): this {
		const ref = this._refs.of(entityId);
		const key = fieldKey(ref, def, field);
		const before = this._staged.get(key) ?? this._pending(entityId, def, field);
		this._staged.set(key, value);
		this._push({ kind: "set_field", ref, def: def as ComponentDef, field, value }).pendingBefore =
			before;
		return this;
	}

	/** Attach `def` (with complete `values`) to `entityId`. Inverse: remove it, or
	 * put its old values back when the entity already had it.
	 * Bare `add`, the namespaced-handle grammar (matches `ctx.commands.add` and
	 * the queue's `add`), not `addComponent`. */
	add<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		values: CompleteFieldValues<S>
	): this {
		this._push({
			kind: "add_component",
			ref: this._refs.of(entityId),
			def: def as ComponentDef,
			// contract: COMMAND-4
			values: this._copyValues(def as ComponentDef, values)
		});
		return this;
	}

	/**
	 * Detach `def` from `entityId`. Inverse: add it again with the values it had.
	 * Bare `remove`, see `add`.
	 *
	 * `_restore` has no effect, because the edit reads the values when it applies.
	 */
	remove<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		_restore?: CompleteFieldValues<S>
	): this {
		this._push({
			kind: "remove_component",
			ref: this._refs.of(entityId),
			def: def as ComponentDef
		});
		return this;
	}

	/** Disable `entityId`. Inverse: enable it, if this edit disabled it. */
	disable(entityId: EntityID): this {
		this._push({ kind: "disable", ref: this._refs.of(entityId) });
		return this;
	}

	/** Enable `entityId`. Inverse: disable it, if this edit enabled it. */
	enable(entityId: EntityID): this {
		this._push({ kind: "enable", ref: this._refs.of(entityId) });
		return this;
	}
}

/**
 * The editor's undo and redo manager over a {@link HostCommandQueue}. Each action is a
 * reified {@link EditorTransaction} pushed onto the undo stack. `undo()` and `redo()`
 * enqueue its inverse and forward on the same bus. The single-action methods
 * (`spawn`, `setField`, …) are sugar for one-command transactions. `transaction`
 * groups several into one undo entry.
 *
 * Construct with the queue and a {@link FieldReader} for the committed read
 * channel.
 */
export class Editor {
	private readonly _undoStack: EditTxn[] = [];
	private readonly _redoStack: EditTxn[] = [];
	private readonly _listeners: (() => void)[] = [];
	private readonly _shadow = new Map<string, PendingValue>();
	private readonly _refs = new EntityRefs();

	constructor(
		private readonly _queue: HostCommandQueue,
		private readonly _readField: FieldReader
	) {}

	/**
	 * Group several actions into one undo entry. Build them on the passed
	 * {@link TransactionBuilder}. The whole group commits, which enqueues its
	 * forward commands, and lands on the undo stack atomically, clearing the redo stack.
	 */
	transaction(build: (tx: TransactionBuilder) => void): EditorTransaction {
		const builder = new TransactionBuilder(
			this._refs,
			(entityId, def, field) => this.pendingField(entityId, def, field),
			(step, stored) => this._land(step, stored),
			this._queue["_copyValues"]
		);
		// contract: EDITOR-6
		build(builder);
		return this._commit(txns.get(builder)!);
	}

	/** Spawn `components` as its own undo entry. `onSpawned` reports the new id. */
	spawn<Defs extends readonly ComponentDef[]>(
		components: SpawnEntries<Defs>,
		onSpawned?: (entityId: EntityID) => void
	): EditorTransaction;
	spawn(
		components: readonly SpawnEntry[],
		onSpawned?: (entityId: EntityID) => void
	): EditorTransaction {
		return this.transaction((tx) => tx.spawn(components, onSpawned));
	}

	/** Despawn `entityId` as its own undo entry. `_restore` has no effect, see
	 * `TransactionBuilder.despawn`. */
	despawn<Defs extends readonly ComponentDef[]>(
		entityId: EntityID,
		_restore?: SpawnEntries<Defs>
	): EditorTransaction;
	despawn(entityId: EntityID, _restore?: readonly SpawnEntry[]): EditorTransaction {
		return this.transaction((tx) => tx.despawn(entityId));
	}

	/** Set one field as its own undo entry. */
	setField<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		field: string & keyof S,
		value: number
	): EditorTransaction {
		return this.transaction((tx) => tx.setField(entityId, def, field, value));
	}

	/** Attach a component as its own undo entry. Bare `add` (see `TransactionBuilder.add`). */
	add<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		values: CompleteFieldValues<S>
	): EditorTransaction {
		return this.transaction((tx) => tx.add(entityId, def, values));
	}

	/** Detach a component as its own undo entry. `_restore` has no effect, see
	 * `TransactionBuilder.remove`. */
	remove<S extends ComponentSchema>(
		entityId: EntityID,
		def: ComponentDef<S>,
		_restore?: CompleteFieldValues<S>
	): EditorTransaction {
		return this.transaction((tx) => tx.remove(entityId, def));
	}

	/** Disable `entityId` as its own undo entry. */
	disable(entityId: EntityID): EditorTransaction {
		return this.transaction((tx) => tx.disable(entityId));
	}

	/** Enable `entityId` as its own undo entry. */
	enable(entityId: EntityID): EditorTransaction {
		return this.transaction((tx) => tx.enable(entityId));
	}

	/**
	 * Undo the most recent transaction: enqueue its inverse commands (in reverse
	 * order, a group unwinds last-action-first) on the bus and move it to the redo
	 * stack. Returns `false` if the undo stack is empty.
	 */
	undo(): boolean {
		const txn = this._undoStack.pop();
		if (txn === undefined) return false;
		for (const step of txn.steps.slice().reverse()) {
			this._queue.push(step.undo);
			const old = step.inverse?.[0];
			this._setShadow(step, old?.kind === "set_field" ? old.value : step.pendingBefore);
		}
		this._redoStack.push(txn);
		this._notify();
		return true;
	}

	/**
	 * Redo the most recently undone transaction: re-enqueue its forward commands on
	 * the bus and move it back to the undo stack. Returns `false` if the redo stack
	 * is empty.
	 */
	redo(): boolean {
		const txn = this._redoStack.pop();
		if (txn === undefined) return false;
		this._enqueue(txn);
		this._undoStack.push(txn);
		this._notify();
		return true;
	}

	/** Drop both stacks (e.g. on load). Does not touch the world. */
	clear(): void {
		this._undoStack.length = 0;
		this._redoStack.length = 0;
		this._shadow.clear();
		this._refs.clear();
		this._notify();
	}

	/** Current stack depths, for an "Undo (3)" or "Redo" affordance. */
	depths(): { undo: number; redo: number } {
		return { undo: this._undoStack.length, redo: this._redoStack.length };
	}

	/** `true` when `undo()` would do something, allocation-free. */
	get canUndo(): boolean {
		return this._undoStack.length > 0;
	}

	/** `true` when `redo()` would do something, allocation-free. */
	get canRedo(): boolean {
		return this._redoStack.length > 0;
	}

	/**
	 * Subscribe to undo-stack and redo-stack changes: fires after every commit, undo,
	 * redo, and clear, the push signal an "Undo (3)" affordance needs instead
	 * of polling `depths()` per frame. Returns an unsubscribe function.
	 * Callbacks run synchronously in subscription order. Read `canUndo`,
	 * `canRedo` and `depths()` inside.
	 */
	onChange(cb: () => void): () => void {
		this._listeners.push(cb);
		return () => {
			const i = this._listeners.indexOf(cb);
			if (i !== -1) this._listeners.splice(i, 1);
		};
	}

	private _notify(): void {
		for (const cb of this._listeners.slice()) cb();
	}

	/** Read one committed `(entity, component, field)` slot through the reader
	 * this editor was constructed with, the default read for `fieldHandle`
	 * when no channel thunk is supplied. */
	committedField(entityId: EntityID, def: ComponentDef, field: string): number | undefined {
		return this._readField(entityId, def, field);
	}

	/**
	 * The pending value the editor believes for a field that the committed read
	 * channel has not caught up to yet (the shadow), or `undefined` if none. Lets an
	 * inspector echo an edit between the `set` and the tick that commits it.
	 *
	 * It ends once the read channel reports the value that the field stored, which can
	 * be a rounded one, or any newer value. It also ends when the slot is gone
	 * (entity despawned or component removed), or when the queue drops the edit. `value` (the read channel) is always
	 * the source of truth. `pending` is only the optimistic bridge.
	 */
	// contract: EDITOR-5
	pendingField(entityId: EntityID, def: ComponentHandle, field: string): number | undefined {
		const ref = this._refs.peek(entityId);
		if (ref === undefined) return undefined;
		const key = fieldKey(ref, def, field);
		const pending = this._shadow.get(key);
		if (pending === undefined) return undefined;
		const committed = this._readField(entityId, def as ComponentDef, field);
		const done =
			committed === undefined ||
			Object.is(committed, pending.value) ||
			(pending.seen !== undefined && !Object.is(committed, pending.seen));
		if (!done) return pending.value;
		this._shadow.delete(key);
		return undefined;
	}

	private _commit(txn: EditTxn): EditorTransaction {
		// contract: EDITOR-7
		if (txn.steps.length === 0) return txn;
		this._enqueue(txn);
		this._undoStack.push(txn);
		this._redoStack.length = 0;
		this._notify();
		return txn;
	}

	private _enqueue(txn: EditTxn): void {
		for (const step of txn.steps) {
			this._queue.push(step.redo);
			if (step.forward.kind === "set_field") this._setShadow(step, step.forward.value);
		}
	}

	private _setShadow(step: EditStep, value: number | undefined): void {
		const op = step.forward;
		if (op.kind !== "set_field") return;
		const key = fieldKey(op.ref, op.def, op.field);
		if (value === undefined) this._shadow.delete(key);
		else this._shadow.set(key, { step, value, seen: undefined });
	}

	// contract: EDITOR-5
	private _land(step: EditStep, stored: number | undefined): void {
		const op = step.forward;
		if (op.kind !== "set_field") return;
		const key = fieldKey(op.ref, op.def, op.field);
		if (this._shadow.get(key)?.step !== step) return;
		const seen =
			stored === undefined ? undefined : this._readField(op.ref.id as EntityID, op.def, op.field);
		if (stored === undefined || seen === undefined || Object.is(seen, stored))
			this._shadow.delete(key);
		else this._shadow.set(key, { step, value: stored, seen });
	}
}
