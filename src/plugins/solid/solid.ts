/***
 * The solid plugin. It shows the state of a world in Solid signals and stores.
 *
 * `SolidViews` is `ecs.solid` and owns the views. A `ComponentView` holds one signal
 * for each entity, and a `SingletonView` holds one Solid store. Both read the change
 * feed of the store, which `core/ecs/plugin.ts` gives them, at the settle hook of an
 * update.
 ***/

import { batch, createSignal, getOwner, onCleanup, type Accessor } from "solid-js";
import { createStore, type Store } from "solid-js/store";
import type { DenseOnly, SPARSE_ID_BASE, StorageKind } from "../../core/ecs/component";
import { DEV } from "../../dev_flag";
import type {
	ArchetypeView,
	Plugin,
	PluginHost,
	ChangeFeed,
	ComponentDef,
	ComponentSchema,
	EntityID,
	ObservationFlags,
	ReadonlyColumn,
	ReadonlyComponentCursor,
	StructuralObserverEvents
} from "../../core/ecs";

/**
 * A read cursor over one entity's single-component state, handed to a
 * projection. `field` reads a column under the `"archetype"` granularity, and it reads
 * by id through a cursor under the `"entity"` granularity.
 *
 * The cursor is a reused mutable singleton, valid only during the synchronous
 * `project` call for the current row. Read what you need and return. A captured
 * reader reads the next row, because the next row mutates it in place.
 */
export interface RowReader<S extends ComponentSchema> {
	/** The entity of the row being projected. */
	readonly eid: EntityID;
	/** Read one field of the projected component, for the current row. */
	field<K extends string & keyof S>(name: K): number;
}

const SOLID_CONSUMER = "solid";

/** Per-component granularity of the set half of a view. */
export type SolidGranularity = "entity" | "archetype";

/** The world surface this plugin adds. */
export interface SolidPlugin {
	readonly solid: ECSSolid;
}

/** One component projected into one Solid signal per entity. */
export interface SolidComponentView<V> {
	/** The row's live value, as one Solid signal. The first call for an id
	 * makes that signal, seeded with the value the view holds now, and every
	 * later call returns the same accessor. Bind it once for each row, in the
	 * row's own scope, and never inside a jsx expression that re-evaluates.
	 *
	 * `undefined` while the view does not hold the id. A cell outlives a
	 * delete, so the same accessor reports the row leaving and returning, and
	 * the view keeps every cell a caller ever asked for. */
	cell(id: EntityID): Accessor<V | undefined>;
	/** The live key set, for a keyed `<For each={view.keys()}>`. A new array
	 * only when membership changed. */
	readonly keys: Accessor<readonly EntityID[]>;
	dispose(): void;
}

export interface SolidViewOptions<V = unknown> {
	/** `"entity"` publishes the rows the by-id write paths recorded. `"archetype"`
	 * republishes every enabled row of an archetype whose column changed, and
	 * costs the write path nothing. Default `"entity"`. */
	granularity?: SolidGranularity;
	/** Publish the current enabled members at creation. Default `true`. */
	seedExisting?: boolean;
	/** Value equality for each cell, handed to Solid as the signal's `equals`.
	 * An equal publish wakes nobody. Default is Solid's own `===`, so a
	 * projection that returns a fresh object every tick wakes its reader every
	 * tick unless it passes one. `fields` supplies its own. */
	eq?: (a: V, b: V) => boolean;
}

/** One entity's fields, published into a Solid store with no key. */
export interface SolidSingletonView<V extends object> {
	readonly value: Store<V>;
	dispose(): void;
}

/** The `ecs.solid` facade. Each entry point returns a view and its disposer. */
export interface ECSSolid {
	/** Project one component into one signal per entity. `project` runs once
	 * per published entity, and the reader it receives is a reused singleton:
	 * read what you need and return, never capture it. The projected value must
	 * not be a function, which a Solid setter reads as an updater. */
	component<S extends ComponentSchema, V, K extends StorageKind = StorageKind>(
		def: ComponentDef<S, K> & DenseOnly<ComponentDef<any, K>>,
		project: (row: RowReader<S>) => V,
		opts?: SolidViewOptions<V>
	): SolidComponentView<V>;
	/** Sugar over {@link component}: publish a fixed field list as a
	 * `{ field: value }` record, with an `eq` that compares those fields. A
	 * fresh record per published entity, so prefer a scalar projection for a
	 * high-churn component. */
	fields<
		S extends ComponentSchema,
		const F extends readonly (string & keyof S)[],
		K extends StorageKind = StorageKind
	>(
		def: ComponentDef<S, K> & DenseOnly<ComponentDef<any, K>>,
		fields: F,
		opts?: SolidViewOptions<{ [K in F[number]]: number }>
	): SolidComponentView<{ [K in F[number]]: number }>;
	/** Publish one entity's fields into a keyless Solid store. A remove or a
	 * disable of that entity resets the fields to the values the store held at
	 * creation.
	 *
	 * A store, and not a signal per field: one entity carries a fixed key set,
	 * a publish writes only the fields that moved, and a reader tracks the
	 * field it reads. None of that sits on the per-entity path. */
	singleton<
		S extends ComponentSchema,
		const F extends readonly (string & keyof S)[],
		K extends StorageKind = StorageKind
	>(
		def: ComponentDef<S, K> & DenseOnly<ComponentDef<any, K>>,
		eid: EntityID,
		fields: F,
		opts?: { seedExisting?: boolean }
	): SolidSingletonView<{ [K in F[number]]: number }>;
}

interface InstalledView {
	readonly cid: number;
	readonly wantsSet: boolean;
	readonly pending: Set<EntityID>;
	readonly ended: boolean;
	publish(run: number): void;
	resync(baseline: number): void;
	dispose(): void;
}

class CursorRowReader<S extends ComponentSchema> implements RowReader<S> {
	public eid: EntityID = 0 as EntityID;
	private readonly _cols: Readonly<Record<string, number>>;
	constructor(cursor: ReadonlyComponentCursor<S>) {
		this._cols = cursor as unknown as Readonly<Record<string, number>>;
	}
	field<K extends string & keyof S>(name: K): number {
		return this._cols[name];
	}
}

class ColumnRowReader<S extends ComponentSchema> implements RowReader<S> {
	public eid: EntityID = 0 as EntityID;
	public row = 0;
	private readonly _cols = new Map<string, ReadonlyColumn>();
	private _arch!: ArchetypeView;
	private readonly _def: ComponentDef<S>;
	constructor(def: ComponentDef<S>) {
		this._def = def;
	}
	bind(arch: ArchetypeView): void {
		this._arch = arch;
		this._cols.clear();
	}
	field<K extends string & keyof S>(name: K): number {
		let col = this._cols.get(name);
		if (col === undefined) {
			col = this._arch.getColumnRead(this._def, name);
			this._cols.set(name, col);
		}
		return col[this.row];
	}
}

// contract: PACKAGE-10
const FIRST_SPARSE_ID: typeof SPARSE_ID_BASE = 128;

// contract: SOLID-10
function denseCid(def: unknown, api: string): number {
	const id = (def as { id?: unknown } | null | undefined)?.id;
	if (typeof id !== "number" || id >= FIRST_SPARSE_ID) {
		throw new TypeError(
			`${api}: the definition is not a dense component, got ${String(def)}. Pass a dense component definition`
		);
	}
	return id;
}

class ComponentView<S extends ComponentSchema, V> implements InstalledView, SolidComponentView<V> {
	public readonly keys: Accessor<readonly EntityID[]>;
	public readonly pending = new Set<EntityID>();
	public readonly cid: number;
	public readonly wantsSet: boolean;

	private readonly _owner: SolidViews;
	private readonly _changes: ChangeFeed;
	private readonly _store: PluginHost["store"];
	private readonly _def: ComponentDef<S>;
	private readonly _project: (row: RowReader<S>) => V;
	private readonly _cursor: ReadonlyComponentCursor<S>;
	private readonly _hasFields: boolean;
	private readonly _entityReader: CursorRowReader<S>;
	private readonly _columnReader: ColumnRowReader<S> | null;
	private readonly _setKeys: (value: readonly EntityID[]) => void;
	private readonly _values = new Map<EntityID, V>();
	private readonly _cellGet = new Map<EntityID, Accessor<V | undefined>>();
	private readonly _cellSet = new Map<EntityID, (value: V | undefined) => void>();
	private readonly _equals: ((a: V | undefined, b: V | undefined) => boolean) | undefined;
	private readonly _failed: EntityID[] = [];
	private _keysDirty = false;
	private _baseline: number;
	public ended = false;

	constructor(
		owner: SolidViews,
		host: PluginHost,
		cid: number,
		def: ComponentDef<S>,
		project: (row: RowReader<S>) => V,
		granularity: SolidGranularity,
		eq: ((a: V, b: V) => boolean) | undefined
	) {
		this._owner = owner;
		this._changes = host.changes;
		this._store = host.store;
		this.cid = cid;
		this._def = def;
		this._project = project;
		this.wantsSet = granularity === "entity";
		this._cursor = host.world.cursorRead(def);
		this._hasFields = host.store.componentFieldNames(def).length > 0;
		this._entityReader = new CursorRowReader<S>(this._cursor);
		this._columnReader = granularity === "archetype" ? new ColumnRowReader<S>(def) : null;
		// contract: SOLID-3
		this._equals =
			eq === undefined
				? undefined
				: (a, b) => a === b || (a !== undefined && b !== undefined && eq(a, b));
		// contract: SOLID-4
		this._baseline = host.store.advanceChangeTick() - 1;
		const [keys, setKeys] = createSignal<readonly EntityID[]>([]);
		this.keys = keys;
		this._setKeys = setKeys as unknown as (value: readonly EntityID[]) => void;
	}

	cell(id: EntityID): Accessor<V | undefined> {
		// contract: SOLID-12
		if (DEV) this._changes.hasComponent(id, this._def);
		// contract: SOLID-2
		let get = this._cellGet.get(id);
		if (get === undefined) {
			const seed = this._values.get(id);
			// contract: SOLID-3
			const [read, write] =
				this._equals === undefined
					? createSignal<V | undefined>(seed)
					: createSignal<V | undefined>(seed, { equals: this._equals });
			get = read;
			this._cellGet.set(id, read);
			this._cellSet.set(id, write as unknown as (value: V | undefined) => void);
		}
		return get;
	}

	seed(): void {
		const eids = this._changes.collectEnabledWith(this.cid);
		// contract: SOLID-7
		for (let i = 0; i < eids.length && !this.ended; i++) this._publishOne(eids[i]);
		this._keepFailed();
		this._flushKeys();
	}

	publish(run: number): void {
		if (this._columnReader !== null) {
			this._changes.forEachChangedArchetype(this.cid, this._baseline, this._onArchetype);
			// contract: SOLID-4
			this._baseline = this._store.advanceChangeTick() - 1;
		} else {
			// contract: CHANGE-9
			this._baseline = this._store.forEachRecorded(
				SOLID_CONSUMER,
				this.cid,
				run,
				this._baseline,
				this._onRecord
			);
		}
		if (this.pending.size !== 0) {
			this.pending.forEach(this._resolvePending);
			this.pending.clear();
		}
		this._keepFailed();
		this._flushKeys();
	}

	resync(baseline: number): void {
		this._baseline = baseline;
		for (const eid of this._values.keys()) if (!this._isPublishable(eid)) this._deleteOne(eid);
		this.pending.clear();
		this.seed();
	}

	dispose(): void {
		if (this.ended) return;
		this.ended = true;
		this._owner._remove(this);
	}

	private readonly _onArchetype = (arch: ArchetypeView): void => {
		const reader = this._columnReader!;
		reader.bind(arch);
		const eids = arch.entityIds;
		const n = arch.entityCount;
		// contract: SOLID-7
		for (let i = 0; i < n && !this.ended; i++) {
			reader.row = i;
			const eid = eids[i] as EntityID;
			reader.eid = eid;
			this._publishRow(eid, reader);
		}
	};

	private readonly _onRecord = (eid: EntityID): void => {
		// contract: SOLID-7
		if (!this.ended) this._publishOne(eid);
	};

	private readonly _resolvePending = (eid: EntityID): void => {
		// contract: SOLID-7
		if (this.ended) return;
		if (this._isPublishable(eid)) this._publishOne(eid);
		else this._deleteOne(eid);
	};

	private _isPublishable(eid: EntityID): boolean {
		const changes = this._changes;
		return changes.isAlive(eid) && changes.hasComponent(eid, this._def) && !changes.isDisabled(eid);
	}

	private _publishOne(eid: EntityID): void {
		// contract: SOLID-5
		if (this._hasFields) this._cursor.at(eid);
		this._entityReader.eid = eid;
		this._publishRow(eid, this._entityReader);
	}

	// contract: SOLID-13
	private _publishRow(eid: EntityID, reader: RowReader<S>): void {
		try {
			this._writeRow(eid, this._project(reader));
		} catch (error) {
			this._failed.push(eid);
			this._owner._fail(error);
		}
	}

	// contract: SOLID-13
	private _keepFailed(): void {
		for (const eid of this._failed) this.pending.add(eid);
		this._failed.length = 0;
	}

	private _writeRow(eid: EntityID, value: V): void {
		const before = this._values.size;
		this._values.set(eid, value);
		if (this._values.size !== before) this._keysDirty = true;
		const set = this._cellSet.get(eid);
		if (set !== undefined) set(value);
	}

	private _deleteOne(eid: EntityID): void {
		if (!this._values.delete(eid)) return;
		this._keysDirty = true;
		const set = this._cellSet.get(eid);
		// contract: SOLID-2
		if (set !== undefined) set(undefined);
	}

	private _flushKeys(): void {
		if (!this._keysDirty) return;
		this._keysDirty = false;
		this._setKeys(Array.from(this._values.keys()));
	}
}

class SingletonView<S extends ComponentSchema, V extends object>
	implements InstalledView, SolidSingletonView<V>
{
	public readonly value: Store<V>;
	public readonly pending = new Set<EntityID>();
	public readonly cid: number;
	public readonly wantsSet = true;

	private readonly _owner: SolidViews;
	private readonly _changes: ChangeFeed;
	private readonly _def: ComponentDef<S>;
	private readonly _eid: EntityID;
	private readonly _fields: readonly string[];
	private readonly _defaults: readonly number[];
	private readonly _cursor: ReadonlyComponentCursor<S>;
	private readonly _hasFields: boolean;
	private readonly _cols: Readonly<Record<string, number>>;
	private readonly _write: (field: string, value: number) => void;
	private readonly _store: PluginHost["store"];
	private _baseline: number;
	private _hit = false;
	public ended = false;

	constructor(
		owner: SolidViews,
		host: PluginHost,
		cid: number,
		def: ComponentDef<S>,
		eid: EntityID,
		fields: readonly string[]
	) {
		this._owner = owner;
		this._changes = host.changes;
		this.cid = cid;
		this._def = def;
		this._eid = eid;
		this._fields = fields;
		this._cursor = host.world.cursorRead(def);
		this._hasFields = host.store.componentFieldNames(def).length > 0;
		this._cols = this._cursor as unknown as Readonly<Record<string, number>>;
		const initial: Record<string, number> = {};
		for (let i = 0; i < fields.length; i++) initial[fields[i]] = 0;
		const [value, setValue] = createStore<V>(initial as V);
		this.value = value;
		this._write = setValue as unknown as (field: string, next: number) => void;
		const defaults: number[] = [];
		for (let i = 0; i < fields.length; i++) defaults.push(initial[fields[i]]);
		this._defaults = defaults;
		this._store = host.store;
		this._baseline = host.store.advanceChangeTick() - 1;
	}

	seed(): void {
		if (this._isPublishable()) this._publish();
	}

	publish(run: number): void {
		this._hit = false;
		// contract: CHANGE-9
		this._baseline = this._store.forEachRecorded(
			SOLID_CONSUMER,
			this.cid,
			run,
			this._baseline,
			this._onRecord
		);
		if (this._hit) this._publish();
		if (this.pending.size !== 0) {
			if (this.pending.has(this._eid)) {
				if (this._isPublishable()) this._publish();
				else this._reset();
			}
			this.pending.clear();
		}
	}

	resync(baseline: number): void {
		this._baseline = baseline;
		this.pending.clear();
		if (this._isPublishable()) this._publish();
		else this._reset();
	}

	private readonly _onRecord = (eid: EntityID): void => {
		if (eid === this._eid) this._hit = true;
	};

	dispose(): void {
		if (this.ended) return;
		this.ended = true;
		this._owner._remove(this);
	}

	private _isPublishable(): boolean {
		const changes = this._changes;
		const eid = this._eid;
		return changes.isAlive(eid) && changes.hasComponent(eid, this._def) && !changes.isDisabled(eid);
	}

	private _publish(): void {
		// contract: SOLID-5
		if (this._hasFields) this._cursor.at(this._eid);
		const fields = this._fields;
		for (let i = 0; i < fields.length; i++) this._write(fields[i], this._cols[fields[i]]);
	}

	// contract: SOLID-9
	private _reset(): void {
		const fields = this._fields;
		for (let i = 0; i < fields.length; i++) this._write(fields[i], this._defaults[i]);
	}
}

class SolidViews implements ECSSolid {
	private readonly _host: PluginHost;
	private _views: readonly InstalledView[] = [];
	private readonly _byCid = new Map<number, InstalledView[]>();
	private _settled = false;
	private _fault: { readonly error: unknown } | null = null;
	private readonly _seeded = new Set<InstalledView>();

	constructor(host: PluginHost) {
		this._host = host;
		host.changes.addStructuralHook(this._onStructural);
		// contract: SOLID-1
		host.store.publishHooks.push(this._onPublish);
		// contract: SOLID-8
		host.store.onTransact(() => {
			this._settled = false;
			this._seeded.clear();
			return () => this._resync(this._settled ? this._views : [...this._seeded]);
		});
		// contract: SOLID-8
		host.store.onRestore(() => this._resync(this._views));
	}

	private _resync(views: readonly InstalledView[]): void {
		const baseline = this._host.store.changeTick - 1;
		this._batch(() => {
			for (const view of views) if (!view.ended) view.resync(baseline);
		});
	}

	// contract: SOLID-13
	private _seed(view: InstalledView & { seed(): void }): void {
		this._seeded.add(view);
		try {
			this._batch(() => view.seed());
		} catch (error) {
			view.dispose();
			throw error;
		}
	}

	_fail(error: unknown): void {
		this._fault ??= { error };
	}

	// contract: SOLID-13
	private _batch(run: () => void): void {
		const outer = this._fault;
		this._fault = null;
		let fault: SolidViews["_fault"];
		try {
			batch(run);
		} finally {
			fault = this._fault as SolidViews["_fault"];
			this._fault = outer;
		}
		if (fault !== null) throw fault.error;
	}

	component<S extends ComponentSchema, V>(
		def: ComponentDef<S>,
		project: (row: RowReader<S>) => V,
		opts: SolidViewOptions<V> = {}
	): SolidComponentView<V> {
		const cid = denseCid(def, "solid.component");
		const view = new ComponentView<S, V>(
			this,
			this._host,
			cid,
			def,
			project,
			opts.granularity ?? "entity",
			opts.eq
		);
		this._add(view);
		if (opts.seedExisting ?? true) this._seed(view);
		return view;
	}

	fields<S extends ComponentSchema, const F extends readonly (string & keyof S)[]>(
		def: ComponentDef<S>,
		fields: F,
		opts: SolidViewOptions<{ [K in F[number]]: number }> = {}
	): SolidComponentView<{ [K in F[number]]: number }> {
		type V = { [K in F[number]]: number };
		const project = (row: RowReader<S>): V => {
			const out: Record<string, number> = {};
			for (let i = 0; i < fields.length; i++) out[fields[i]] = row.field(fields[i]);
			return out as V;
		};
		const eq =
			opts.eq ??
			((a: V, b: V): boolean => {
				const x = a as Record<string, number>;
				const y = b as Record<string, number>;
				for (let i = 0; i < fields.length; i++) if (x[fields[i]] !== y[fields[i]]) return false;
				return true;
			});
		const cid = denseCid(def, "solid.fields");
		const view = new ComponentView<S, V>(
			this,
			this._host,
			cid,
			def,
			project,
			opts.granularity ?? "entity",
			eq
		);
		this._add(view);
		if (opts.seedExisting ?? true) this._seed(view);
		return view;
	}

	singleton<S extends ComponentSchema, const F extends readonly (string & keyof S)[]>(
		def: ComponentDef<S>,
		eid: EntityID,
		fields: F,
		opts: { seedExisting?: boolean } = {}
	): SolidSingletonView<{ [K in F[number]]: number }> {
		type V = { [K in F[number]]: number };
		const cid = denseCid(def, "solid.singleton");
		const view = new SingletonView<S, V>(this, this._host, cid, def, eid, fields);
		this._add(view);
		if (opts.seedExisting ?? true) this._seed(view);
		return view;
	}

	_remove(view: InstalledView): void {
		// contract: SOLID-7
		const views = this._views.slice();
		views.splice(views.indexOf(view), 1);
		this._views = views;
		const bucket = this._byCid.get(view.cid);
		if (bucket !== undefined) {
			const j = bucket.indexOf(view);
			if (j >= 0) bucket.splice(j, 1);
			if (bucket.length === 0) this._byCid.delete(view.cid);
		}
		this._reconfigure(view.cid);
	}

	private _add(view: InstalledView): void {
		this._views = [...this._views, view];
		let bucket = this._byCid.get(view.cid);
		if (bucket === undefined) {
			bucket = [];
			this._byCid.set(view.cid, bucket);
		}
		bucket.push(view);
		this._reconfigure(view.cid);
		if (getOwner() === null) return;
		// contract: SOLID-6
		const ref = new WeakRef(view);
		onCleanup(() => ref.deref()?.dispose());
	}

	// contract: SOLID-11
	private _reconfigure(cid: number): void {
		const bucket = this._byCid.get(cid);
		let live = false;
		let set = false;
		if (bucket !== undefined) {
			for (let i = 0; i < bucket.length; i++) {
				live = true;
				if (bucket[i].wantsSet) set = true;
			}
		}
		const flags: ObservationFlags = {
			add: live,
			remove: live,
			disable: live,
			enable: live,
			set
		};
		this._host.changes.configureObservation(SOLID_CONSUMER, cid, flags);
	}

	// contract: SOLID-1
	private readonly _onStructural = (ev: StructuralObserverEvents): void => {
		if (this._views.length === 0) return;
		this._record(ev.addComp, ev.addEid, ev.addLen);
		this._record(ev.remComp, ev.remEid, ev.remLen);
		this._record(ev.disComp, ev.disEid, ev.disLen);
		this._record(ev.enaComp, ev.enaEid, ev.enaLen);
	};

	private _record(comps: number[], eids: number[], len: number): void {
		for (let i = 0; i < len; i++) {
			const bucket = this._byCid.get(comps[i]);
			if (bucket === undefined) continue;
			const eid = eids[i] as EntityID;
			for (let v = 0; v < bucket.length; v++) bucket[v].pending.add(eid);
		}
	}

	private _run = 0;

	private readonly _publishAll = (): void => {
		const views = this._views;
		const run = this._run;
		// contract: SOLID-7
		for (let i = 0; i < views.length; i++) if (!views[i].ended) views[i].publish(run);
	};

	// contract: SOLID-1
	private readonly _onPublish = (run: number): void => {
		this._seeded.clear();
		if (this._views.length === 0) return;
		this._run = run;
		this._settled = true;
		this._batch(this._publishAll);
	};
}

/**
 * The solid plugin, for `ECS.create({ plugins: [solid()] })`. It requires
 * no other plugin, and observers are not involved.
 *
 * A world that installs it carries `ecs.solid`. A world that does not carries
 * no member of that name, so `ecs.solid` is a compile error rather than a
 * fault at run time. There is no reserved slot to name the missing import.
 */
export function solid(): Plugin<SolidPlugin> {
	return {
		name: "solid",
		requires: [],
		install(host: PluginHost): SolidPlugin {
			return { solid: new SolidViews(host) };
		}
	};
}
