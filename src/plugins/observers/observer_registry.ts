/***
 * ObserverRegistry, the observers of a world and the code that calls them.
 *
 * The observers plugin (index.ts) owns it. The flush of the store hands it the
 * structural events of a round, and the end of an update asks it for the onSet
 * reports. The store collects the events and the written entities. This file
 * holds the list of observers, their order and their clocks.
 ***/

import { unsafeCast } from "../../type_primitives";
import {
	isSparseDef,
	sparseIdOf,
	type ComponentDef,
	type ComponentHandle
} from "../../core/ecs/component";
import type { EntityID } from "../../core/ecs/entity";
import type { ObserverOp } from "../../core/ecs/frame_trace";
import type { SystemContext } from "../../core/ecs/system_context";
import type { Heard } from "../../core/ecs/heard";
import type { DrainResult, StructuralObserverEvents } from "../../core/ecs/store";
import {
	_INTERNAL_EMPTY_ACCESS,
	asSystemId,
	type SystemAccessDeclaration,
	type SystemDescriptor
} from "../../core/ecs/system";
import type { EventPosition } from "../../core/ecs/event";
import type {
	ArchetypeObserverFn,
	ObserverConfig,
	ObserverFn,
	RemoveObserverFn,
	ObserverHandle,
	ObserverHooks,
	ObserverHost
} from "../../core/ecs/observer";
import { accessCheck } from "../../core/ecs/access_check";
import { componentDebugName } from "../../core/ecs/debug_names";
import { ECS_ERROR, ECSError } from "../../core/ecs/utils/error";
import { radixSortByIndex } from "../../core/ecs/utils/arrays";
import { DEV } from "../../dev_flag";

// contract: CHANGE-15
const OBSERVERS_CONSUMER = "observers";

// contract: OBSERVER-16
const DISPOSE: typeof Symbol.dispose =
	Symbol.dispose ?? (Symbol.for("Symbol.dispose") as typeof Symbol.dispose);

interface ObserverEntry {
	readonly id: number;
	readonly cid: number;
	readonly def: ComponentHandle;
	readonly config: ObserverConfig;
	readonly onAdd: ObserverFn | undefined;
	readonly onRemove: RemoveObserverFn | undefined;
	readonly onDisable: ObserverFn | undefined;
	readonly onEnable: ObserverFn | undefined;
	readonly onSetEntity: ObserverFn | undefined;
	readonly onSetArch: ArchetypeObserverFn | undefined;
	readonly descriptor: SystemDescriptor;
	readonly writes: ReadonlySet<number>;
	readonly reads: ReadonlySet<number>;
	readonly yieldExisting: boolean;
	lastSetTick: number;
	lastRunTick: number;
	disposed: boolean;
}

const INDEX_MASK = (1 << 20) - 1;

let nextObserverId = 0;

interface SparseSetEntry {
	readonly id: number;
	readonly sid: number;
	readonly config: ObserverConfig;
	readonly onSet: ObserverFn;
	readonly descriptor: SystemDescriptor;
	lastRunTick: number;
	disposed: boolean;
}

interface Faults {
	readonly fault: { error: unknown } | null;
	readonly count: number;
}

function synthDescriptor(
	name: string,
	access: NonNullable<ObserverConfig["access"]>
): SystemDescriptor {
	// contract: OBSERVER-11
	const merged: Record<string, unknown> = {};
	for (const term of Object.keys(_INTERNAL_EMPTY_ACCESS) as (keyof SystemAccessDeclaration)[]) {
		const value = access[term] ?? _INTERNAL_EMPTY_ACCESS[term];
		merged[term] = Array.isArray(value) ? [...value] : value;
	}
	return Object.freeze({
		...(merged as unknown as SystemAccessDeclaration),
		exclusive: access.exclusive,
		id: asSystemId(nextObserverId++),
		name,
		fn: noopSystem
	});
}

function noopSystem(): void {}

function idSet(defs: readonly ComponentDef[] | undefined): Set<number> {
	const s = new Set<number>();
	if (defs) for (let i = 0; i < defs.length; i++) s.add(defs[i].id);
	return s;
}

// contract: OBSERVER-1
function topoOrder(entries: readonly ObserverEntry[]): ObserverEntry[] {
	const tie = (a: ObserverEntry, b: ObserverEntry): number => a.cid - b.cid || a.id - b.id;
	const edges = new Map<ObserverEntry, ObserverEntry[]>();
	const indeg = new Map<ObserverEntry, number>();
	for (const o of entries) {
		edges.set(o, []);
		indeg.set(o, 0);
	}
	for (const producer of entries) {
		if (producer.writes.size === 0) continue;
		for (const consumer of entries) {
			if (producer === consumer) continue;
			let dependent = false;
			for (const w of producer.writes) {
				if (consumer.reads.has(w)) {
					dependent = true;
					break;
				}
			}
			if (dependent) {
				edges.get(producer)!.push(consumer);
				indeg.set(consumer, indeg.get(consumer)! + 1);
			}
		}
	}
	const ready = entries.filter((o) => indeg.get(o) === 0).sort(tie);
	const out: ObserverEntry[] = [];
	while (ready.length > 0) {
		const n = ready.shift()!;
		out.push(n);
		for (const c of edges.get(n)!) {
			const d = indeg.get(c)! - 1;
			indeg.set(c, d);
			if (d === 0) {
				ready.push(c);
				ready.sort(tie);
			}
		}
	}
	if (out.length !== entries.length) {
		const seen = new Set(out);
		for (const o of entries.slice().sort(tie)) if (!seen.has(o)) out.push(o);
	}
	return out;
}

/**
 * Registry of component observers. Owned by the observers plugin, which builds
 * it at install. The store calls `dispatchStructural` through its structural
 * hook between fixed-point rounds of `flushStructural`, and the world calls
 * `dispatchSet` through the plugin's settle hook at the post-update detection
 * point.
 */
export class ObserverRegistry implements ObserverHooks {
	private readonly _entries: ObserverEntry[] = [];
	private readonly _byCid = new Map<number, ObserverEntry[]>();
	// contract: OBSERVER-4
	private _sparseEntries: readonly SparseSetEntry[] = [];
	private readonly _sparseDrainCache = new Map<number, EntityID[]>();
	private _topo: ObserverEntry[] | null = null;

	private readonly _addBuckets = new Map<number, number[]>();
	private readonly _remBuckets = new Map<number, number[]>();
	private readonly _disBuckets = new Map<number, number[]>();
	private readonly _enaBuckets = new Map<number, number[]>();
	private _radixOut = new Uint32Array(1024);
	private readonly _radixC0 = new Int32Array(1024);
	private readonly _radixC1 = new Int32Array(1024);
	private readonly _setDrainCache = new Map<number, DrainResult>();
	private _fault: { error: unknown } | null = null;
	private _faultCount = 0;
	private _fired = false;
	private _flush: Heard | null | undefined = undefined;

	constructor(
		private readonly _store: ObserverHost,
		private readonly _ctx: SystemContext
	) {}

	// contract: CHANGE-5, OBSERVER-6
	save(): () => void {
		const baselines = this._entries.map((entry) => [entry, entry.lastSetTick] as const);
		const runs = [...this._entries, ...this._sparseEntries].map(
			(entry) => [entry, entry.lastRunTick] as const
		);
		return () => {
			for (const [entry, tick] of baselines) entry.lastSetTick = tick;
			for (const [entry, tick] of runs) entry.lastRunTick = tick;
		};
	}

	/** The position of each observer. The key names its component and itself. */
	eventPositions(): EventPosition[] {
		const position = (entry: ObserverEntry | SparseSetEntry, component: string): EventPosition => ({
			// contract: OBSERVER-15
			key: `${component} ${entry.descriptor.name}`,
			get tick() {
				return entry.lastRunTick;
			},
			put: (tick) => void (entry.lastRunTick = tick)
		});
		return [
			...this._entries.map((entry) => position(entry, `dense ${entry.cid}`)),
			...this._sparseEntries.map((entry) => position(entry, `sparse ${entry.sid}`))
		];
	}

	/** Take every write up to `tick` as reported. */
	skipTo(tick: number): void {
		for (const entry of this._entries) entry.lastSetTick = tick;
	}

	get count(): number {
		return this._entries.length + this._sparseEntries.length;
	}

	/** The synthesized `SystemDescriptor`s of every registered observer, in
	 * registration order (`dispose()` splices entries out, so none are stale).
	 * Fed into the `startup()` archetype-prewarm closure so an observer's declared
	 * `spawns` and `transitions` create their target archetypes eagerly, exactly as a
	 * system's do. Without this an archetype an observer spawns into or transitions to
	 * first-touches lazily mid-tick, the one asymmetry left in the otherwise
	 * uniform "no lazy archetypes" prewarm. */
	descriptors(): SystemDescriptor[] {
		const out: SystemDescriptor[] = [];
		for (let i = 0; i < this._entries.length; i++) out.push(this._entries[i].descriptor);
		for (let i = 0; i < this._sparseEntries.length; i++)
			out.push(this._sparseEntries[i].descriptor);
		return out;
	}

	register(def: ComponentHandle, config: ObserverConfig): ObserverHandle {
		if (isSparseDef(def)) return this._registerSparse(sparseIdOf(def), config);
		const cid = def.id;
		if (typeof cid !== "number") {
			throw new ECSError(
				ECS_ERROR.OBSERVER_INVALID_CONFIG,
				"observe(): the definition is not a registered component. Observe a dense or a sparse component"
			);
		}
		// contract: OBSERVER-11
		const { onAdd, onRemove, onDisable, onEnable, onSet, granularity } = config;
		const isEntitySet = onSet !== undefined && granularity === "entity";
		const isArchSet = onSet !== undefined && granularity !== "entity";
		if (DEV && onSet === undefined && granularity !== undefined) {
			throw new ECSError(
				ECS_ERROR.OBSERVER_INVALID_CONFIG,
				"observe(): `granularity` is meaningless without `onSet`"
			);
		}
		if (
			DEV &&
			onAdd === undefined &&
			onRemove === undefined &&
			onDisable === undefined &&
			onEnable === undefined &&
			onSet === undefined
		) {
			throw new ECSError(
				ECS_ERROR.OBSERVER_INVALID_CONFIG,
				"observe(): at least one of onAdd, onRemove, onDisable, onEnable and onSet is required"
			);
		}

		const descriptor = synthDescriptor(
			config.name ?? `observer(${componentDebugName(def) ?? cid})`,
			config.access ?? {}
		);
		const entry: ObserverEntry = {
			id: descriptor.id as unknown as number,
			cid,
			def,
			config,
			onAdd,
			onRemove,
			onDisable,
			onEnable,
			onSetEntity: isEntitySet ? (onSet as ObserverFn) : undefined,
			onSetArch: isArchSet ? (onSet as ArchetypeObserverFn) : undefined,
			descriptor,
			writes: idSet(descriptor.writes),
			reads: idSet(descriptor.reads),
			yieldExisting: config.yieldExisting ?? false,
			// contract: OBSERVER-8
			lastSetTick: 0,
			lastRunTick: 0,
			disposed: false
		};

		this._entries.push(entry);
		let bucket = this._byCid.get(cid);
		if (bucket === undefined) {
			bucket = [];
			this._byCid.set(cid, bucket);
		}
		bucket.push(entry);
		this._topo = null;
		const dispose = (): void => this._dispose(entry);
		try {
			this._reconfigureComponent(cid);
			if (entry.yieldExisting && entry.onAdd !== undefined) this._yieldExisting(entry);
			// contract: OBSERVER-13
		} catch (error) {
			dispose();
			throw error;
		}
		return { dispose, [DISPOSE]: dispose };
	}

	private _registerSparse(sid: number, config: ObserverConfig): ObserverHandle {
		// contract: OBSERVER-11
		const { onAdd, onRemove, onDisable, onEnable, onSet, granularity } = config;
		// contract: OBSERVER-10
		if (
			onSet === undefined ||
			granularity !== "entity" ||
			onAdd !== undefined ||
			onRemove !== undefined ||
			onDisable !== undefined ||
			onEnable !== undefined
		) {
			throw new ECSError(
				ECS_ERROR.OBSERVER_INVALID_CONFIG,
				'observe(): a sparse component takes onSet with granularity "entity" and no other callback. Move onAdd, onRemove, onDisable, onEnable and the archetype grain to a dense component'
			);
		}
		const descriptor = synthDescriptor(
			config.name ?? `observer(sparse ${sid})`,
			config.access ?? {}
		);
		const entry: SparseSetEntry = {
			id: descriptor.id as unknown as number,
			sid,
			config,
			onSet: onSet as ObserverFn,
			descriptor,
			lastRunTick: 0,
			disposed: false
		};
		this._sparseEntries = [...this._sparseEntries, entry];
		const dispose = (): void => {
			if (entry.disposed) return;
			// contract: OBSERVER-4
			entry.disposed = true;
			entry.lastRunTick = -1;
			this._sparseEntries = this._sparseEntries.filter((other) => other !== entry);
			let left = false;
			for (let k = 0; k < this._sparseEntries.length; k++)
				if (this._sparseEntries[k].sid === sid) left = true;
			// contract: CHANGE-13
			if (!left) this._store.configureSparseObservation(OBSERVERS_CONSUMER, sid, false);
		};
		try {
			this._store.configureSparseObservation(OBSERVERS_CONSUMER, sid, true);
			// contract: OBSERVER-13
		} catch (error) {
			dispose();
			throw error;
		}
		return { dispose, [DISPOSE]: dispose };
	}

	private _dispose(entry: ObserverEntry): void {
		if (entry.disposed) return;
		// contract: OBSERVER-4
		entry.disposed = true;
		entry.lastRunTick = -1;
		const i = this._entries.indexOf(entry);
		if (i >= 0) this._entries.splice(i, 1);
		const bucket = this._byCid.get(entry.cid);
		if (bucket !== undefined) {
			const j = bucket.indexOf(entry);
			if (j >= 0) bucket.splice(j, 1);
			if (bucket.length === 0) this._byCid.delete(entry.cid);
		}
		// contract: OBSERVER-4
		this._topo = null;
		// contract: CHANGE-13
		this._reconfigureComponent(entry.cid);
	}

	// contract: CHANGE-15
	private _reconfigureComponent(cid: number): void {
		const bucket = this._byCid.get(cid);
		let hasAdd = false;
		let hasRem = false;
		let hasDisable = false;
		let hasEnable = false;
		let trackDirty = false;
		if (bucket !== undefined) {
			for (let i = 0; i < bucket.length; i++) {
				const e = bucket[i];
				if (e.onAdd !== undefined) hasAdd = true;
				if (e.onRemove !== undefined) hasRem = true;
				if (e.onDisable !== undefined) hasDisable = true;
				if (e.onEnable !== undefined) hasEnable = true;
				if (e.onSetEntity !== undefined) trackDirty = true;
			}
		}
		this._store.configureObservation(OBSERVERS_CONSUMER, cid, {
			add: hasAdd,
			remove: hasRem,
			disable: hasDisable,
			enable: hasEnable,
			set: trackDirty
		});
	}

	private _getTopo(): ObserverEntry[] {
		if (this._topo === null) this._topo = topoOrder(this._entries);
		return this._topo;
	}

	/**
	 * Fire onAdd, onRemove, onDisable and onEnable for one fixed-point round's
	 * effective events, in canonical order: access-topological across observers,
	 * entity-id order (radix) within each observer. Called through the store's
	 * structural hook after the batch commits. Observer callbacks may
	 * enqueue further structural ops (or toggles) onto the deferred buffers (the
	 * store loops until quiescent).
	 *
	 * The events arrive as flat `(comp, eid)` parallel arrays collected during the
	 * flush. This dispatch buckets by component once (O(K)), then walks observers
	 * in topo order so a producer's writes are visible to a consumer
	 * (glitch-free). A round
	 * carries either structural (add, remove) or toggle (disable, enable) events, never both,
	 * toggles drain only once add, remove and destroy are quiescent (`flushStructural`),
	 * but all four bucket uniformly. The empty pairs are no-ops. Within an
	 * observer the fire order is remove, add, disable, enable (the "leaving" edges
	 * before the "entering" edges).
	 */
	dispatchStructural(ev: StructuralObserverEvents): void {
		// contract: OBSERVER-4
		const order = this._getTopo();
		this._bucket(ev.addComp, ev.addEid, ev.addLen, this._addBuckets);
		this._bucket(ev.remComp, ev.remEid, ev.remLen, this._remBuckets);
		this._bucket(ev.disComp, ev.disEid, ev.disLen, this._disBuckets);
		this._bucket(ev.enaComp, ev.enaEid, ev.enaLen, this._enaBuckets);

		// contract: ACCESS-3
		const prev = DEV ? accessCheck.current() : null;
		const { simulating } = this._store;
		// contract: COMMAND-21
		this._store.simulating = true;
		const outer = this._openFaults();
		this._flush = undefined;
		for (let oi = 0; oi < order.length; oi++) {
			const obs = order[oi];
			if (obs.disposed) continue;
			const callerTick = this._ctx.lastRunTick;
			const faults = this._faultCount;
			// contract: OBSERVER-6
			this._ctx.lastRunTick = obs.lastRunTick;
			this._fired = false;
			// contract: OBSERVER-3
			if (obs.onRemove !== undefined) {
				const eids = this._remBuckets.get(obs.cid);
				if (eids !== undefined && eids.length > 0)
					this._fireEach(obs, obs.onRemove, eids, "remove");
			}
			if (obs.onAdd !== undefined) {
				const eids = this._addBuckets.get(obs.cid);
				if (eids !== undefined && eids.length > 0) this._fireEach(obs, obs.onAdd, eids, "add");
			}
			// contract: OBSERVER-3
			if (obs.onDisable !== undefined) {
				const eids = this._disBuckets.get(obs.cid);
				if (eids !== undefined && eids.length > 0)
					this._fireEach(obs, obs.onDisable, eids, "disable");
			}
			if (obs.onEnable !== undefined) {
				const eids = this._enaBuckets.get(obs.cid);
				if (eids !== undefined && eids.length > 0)
					this._fireEach(obs, obs.onEnable, eids, "enable");
			}
			if (this._fired) this._closeRun(obs, this._faultCount === faults);
			// contract: OBSERVER-7
			this._ctx.lastRunTick = callerTick;
		}
		if (this._flush) this._store.closeHeardFlush(this._flush);
		this._store.simulating = simulating;
		if (DEV && prev !== null) accessCheck.enter(prev);

		this._clearBuckets(this._addBuckets);
		this._clearBuckets(this._remBuckets);
		this._clearBuckets(this._disBuckets);
		this._clearBuckets(this._enaBuckets);
		// contract: DEFER-16
		this._throwFault(outer);
	}

	// contract: OBSERVER-6
	private _closeRun(obs: { lastRunTick: number; disposed: boolean }, ok: boolean): number {
		const tick = this._store.endRun(this._ctx.advanceChangeTick() - 1, obs);
		if (ok && !obs.disposed) obs.lastRunTick = tick;
		return tick;
	}

	// contract: DEFER-16
	private _openFaults(): Faults {
		const outer = { fault: this._fault, count: this._faultCount };
		this._fault = null;
		return outer;
	}

	// contract: DEFER-16, OBSERVER-5
	private _addFault(error: unknown): void {
		this._faultCount++;
		this._fault ??= { error };
	}

	private _throwFault(outer: Faults): void {
		const fault = this._fault;
		this._fault = outer.fault;
		this._faultCount = outer.count;
		if (fault !== null) throw fault.error;
	}

	private _fireEach(obs: ObserverEntry, fn: ObserverFn, eids: number[], op: ObserverOp): void {
		this._fired = true;
		if (this._flush === undefined) this._flush = this._store.openHeardFlush();
		const config = obs.config;
		// contract: OBSERVER-2
		this._radixOut = radixSortByIndex(eids, this._radixOut, this._radixC0, this._radixC1);
		if (DEV) accessCheck.enter(obs.descriptor);
		try {
			const trace = DEV ? this._store.trace : null;
			let i = 0;
			// contract: OBSERVER-4
			while (i < eids.length && !obs.disposed) {
				try {
					while (i < eids.length && !obs.disposed) {
						const eid = eids[i++];
						// contract: OBSERVER-12
						fn.call(config, unsafeCast<EntityID>(eid), this._ctx);
						if (DEV) trace?.observerFired(op, obs.cid, eid, obs.descriptor);
					}
					// contract: DEFER-16
				} catch (error) {
					this._addFault(error);
				}
			}
		} finally {
			if (DEV) accessCheck.leave();
		}
	}

	private _bucket(cids: number[], eids: number[], len: number, into: Map<number, number[]>): void {
		for (let i = 0; i < len; i++) {
			const cid = cids[i];
			let b = into.get(cid);
			if (b === undefined) {
				b = [];
				into.set(cid, b);
			}
			b.push(eids[i]);
		}
	}

	private _clearBuckets(buckets: Map<number, number[]>): void {
		for (const b of buckets.values()) b.length = 0;
	}

	/**
	 * Fire onSet observers for the current frame, in canonical order. Per-entity
	 * onSet drains the opt-in dirty list, once for each changed entity.
	 * Archetype-granular onSet scans the change tick, once for each changed
	 * archetype column.
	 * Called through the plugin's settle hook, after every phase of the frame.
	 * `run` is the change tick advanced
	 * for this dispatch: above every system run of the frame, and the key that
	 * lets every consumer share one drain.
	 */
	dispatchSet(run: number): void {
		if (this._entries.length === 0 && this._sparseEntries.length === 0) return;
		const prev = DEV ? accessCheck.current() : null;
		const order = this._getTopo();
		// contract: OBSERVER-4
		const sparse = this._sparseEntries;
		const drained = this._setDrainCache;
		const { simulating, heard } = this._store;
		// contract: COMMAND-21
		this._store.simulating = true;
		this._store.heard = null;
		const outer = this._openFaults();
		for (let oi = 0; oi < order.length; oi++) {
			const obs = order[oi];
			if (obs.disposed) continue;
			if (obs.onSetEntity !== undefined) this._dispatchSetEntity(obs, drained, run);
			else if (obs.onSetArch !== undefined) this._dispatchSetArch(obs);
		}
		drained.clear();
		// contract: OBSERVER-1
		if (sparse.length !== 0) {
			const cache = this._sparseDrainCache;
			for (let i = 0; i < sparse.length; i++) {
				const obs = sparse[i];
				if (obs.disposed) continue;
				this._dispatchSparseSet(obs, cache, run);
			}
			cache.clear();
		}
		this._store.simulating = simulating;
		this._store.heard = heard;
		if (DEV && prev !== null) accessCheck.enter(prev);
		// contract: OBSERVER-5
		this._throwFault(outer);
	}

	private _dispatchSparseSet(
		obs: SparseSetEntry,
		cache: Map<number, EntityID[]>,
		run: number
	): void {
		let eids = cache.get(obs.sid);
		if (eids === undefined) {
			eids = this._store.drainSparseSet(obs.sid, run);
			// contract: OBSERVER-2
			this._radixOut = radixSortByIndex(eids, this._radixOut, this._radixC0, this._radixC1);
			cache.set(obs.sid, eids);
		}
		if (eids.length === 0) return;
		const fn = obs.onSet;
		const config = obs.config;
		const callerTick = this._ctx.lastRunTick;
		const faults = this._faultCount;
		// contract: OBSERVER-6
		this._ctx.lastRunTick = obs.lastRunTick;
		this._store.beginRun();
		let ran = false;
		if (DEV) accessCheck.enter(obs.descriptor);
		try {
			let i = 0;
			// contract: OBSERVER-4
			while (i < eids.length && !obs.disposed) {
				try {
					while (i < eids.length && !obs.disposed) {
						const eid = eids[i++];
						// contract: CHANGE-9
						if (!this._store.reportsSparseSet(obs.sid, eid)) continue;
						ran = true;
						// contract: OBSERVER-12
						fn.call(config, eid, this._ctx);
						if (DEV) this._store.trace?.observerFired("set", obs.sid, eid, obs.descriptor);
					}
					// contract: OBSERVER-5
				} catch (error) {
					this._addFault(error);
				}
			}
		} finally {
			if (DEV) accessCheck.leave();
		}
		if (ran) this._closeRun(obs, this._faultCount === faults);
		// contract: OBSERVER-7
		this._ctx.lastRunTick = callerTick;
	}

	private _dispatchSetEntity(
		obs: ObserverEntry,
		drained: Map<number, DrainResult>,
		run: number
	): void {
		let res = drained.get(obs.cid);
		if (res === undefined) {
			res = this._store.drainSet(obs.cid, run);
			// contract: OBSERVER-2
			this._radixOut = radixSortByIndex(res.scanned, this._radixOut, this._radixC0, this._radixC1);
			this._radixOut = radixSortByIndex(res.listed, this._radixOut, this._radixC0, this._radixC1);
			dedupeSorted(res.listed);
			drained.set(obs.cid, res);
		}
		const scanned = res.scanned;
		const listed = res.listed;
		const n = scanned.length;
		const m = listed.length;
		if (n === 0 && m === 0) return;
		const fn = obs.onSetEntity!;
		const config = obs.config;
		const callerTick = this._ctx.lastRunTick;
		const faults = this._faultCount;
		// contract: OBSERVER-6
		this._ctx.lastRunTick = obs.lastRunTick;
		this._store.beginRun();
		let ran = false;
		if (DEV) accessCheck.enter(obs.descriptor);
		try {
			let i = 0;
			let j = 0;
			// contract: OBSERVER-4
			while ((i < n || j < m) && !obs.disposed) {
				try {
					while ((i < n || j < m) && !obs.disposed) {
						let eid: EntityID;
						// contract: OBSERVER-2
						if (
							j >= m ||
							(i < n &&
								((scanned[i] as number) & INDEX_MASK) < ((listed[j] as number) & INDEX_MASK))
						) {
							eid = scanned[i++];
						} else {
							eid = listed[j++];
						}
						// contract: CHANGE-9
						if (!this._store.reportsSet(obs.cid, eid)) continue;
						ran = true;
						// contract: OBSERVER-12
						fn.call(config, eid, this._ctx);
						if (DEV) this._store.trace?.observerFired("set", obs.cid, eid, obs.descriptor);
					}
					// contract: OBSERVER-5
				} catch (error) {
					this._addFault(error);
				}
			}
		} finally {
			if (DEV) accessCheck.leave();
		}
		if (ran) this._closeRun(obs, this._faultCount === faults);
		// contract: OBSERVER-7
		this._ctx.lastRunTick = callerTick;
	}

	private _dispatchSetArch(obs: ObserverEntry): void {
		const fn = obs.onSetArch!;
		const baseline = obs.lastSetTick;
		const callerTick = this._ctx.lastRunTick;
		const faults = this._faultCount;
		// contract: OBSERVER-6
		this._ctx.lastRunTick = obs.lastRunTick;
		this._store.beginRun();
		let ran = false;
		if (DEV) accessCheck.enter(obs.descriptor);
		try {
			this._store.forEachChangedArchetype(obs.cid, baseline, (arch) => {
				// contract: OBSERVER-4, OBSERVER-17
				if (obs.disposed || arch.entityCount === 0) return;
				ran = true;
				try {
					// contract: OBSERVER-12
					fn.call(obs.config, arch, this._ctx);
					// contract: OBSERVER-5
				} catch (error) {
					this._addFault(error);
				}
				// contract: TRACE-7
				if (DEV) this._store.trace?.observerFired("set", obs.cid, -1, obs.descriptor);
			});
		} finally {
			if (DEV) accessCheck.leave();
		}
		// contract: OBSERVER-9
		if (ran) obs.lastSetTick = this._closeRun(obs, this._faultCount === faults);
		// contract: OBSERVER-7
		this._ctx.lastRunTick = callerTick;
	}

	private _yieldExisting(obs: ObserverEntry): void {
		const fn = obs.onAdd!;
		// contract: OBSERVER-14
		const eids = this._store.collectEnabledWith(obs.cid);
		if (eids.length === 0) return;
		// contract: OBSERVER-2
		this._radixOut = radixSortByIndex(eids, this._radixOut, this._radixC0, this._radixC1);
		const prev = DEV ? accessCheck.current() : null;
		const callerTick = this._ctx.lastRunTick;
		// contract: OBSERVER-6
		this._ctx.lastRunTick = obs.lastRunTick;
		let ok = false;
		const { simulating, heard: running } = this._store;
		const heard = this._store.openHeardFlush();
		this._store.beginRun();
		// contract: COMMAND-21
		this._store.simulating = true;
		this._store.heard = null;
		if (DEV) accessCheck.enter(obs.descriptor);
		try {
			for (let i = 0; i < eids.length; i++) {
				const eid = unsafeCast<EntityID>(eids[i]);
				// contract: OBSERVER-12, OBSERVER-14
				if (this._store.reportsSet(obs.cid, eid)) fn.call(obs.config, eid, this._ctx);
			}
			ok = true;
		} finally {
			this._closeRun(obs, ok);
			if (heard !== null) this._store.closeHeardFlush(heard);
			else this._store.heard = running;
			// contract: OBSERVER-7
			this._ctx.lastRunTick = callerTick;
			this._store.simulating = simulating;
			if (DEV) {
				accessCheck.leave();
				// contract: ACCESS-3
				if (prev !== null) accessCheck.enter(prev);
			}
		}
	}
}

// contract: CHANGE-19
function dedupeSorted(eids: EntityID[]): void {
	const n = eids.length;
	if (n < 2) return;
	let w = 1;
	for (let r = 1; r < n; r++) {
		if (eids[r] === eids[w - 1]) continue;
		eids[w++] = eids[r];
	}
	eids.length = w;
}
