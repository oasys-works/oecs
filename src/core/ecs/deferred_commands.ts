/***
 * DeferredCommandBuffer, deferred structural-command queue + drain policy.
 *
 * Owns the flat parallel pending buffers (no per-operation object allocation)
 * and the *transaction semantics* of the phase flush: the no-observer fast
 * path, the observed fixed-point loop with its round-robin drain policy
 * (adds and removes → destroys → toggles), the convergence guard, and the
 * re-entrancy flag. The four batch *appliers* stay on `Store` (reached via
 * the closure host below): they are archetype-transition logic entangled
 * with the graph, the 0-crossing dirty bookkeeping, and observer event
 * collection. They belong with that machinery, not with the queue.
 *
 * Ordering invariants the drain policy encodes (owned here, verbatim from
 * the pre-extraction `Store.flushStructural`):
 *  - adds and removes settle before destroys, so an explicit remove's onRemove
 *    fires with the entity live (the original behavior is preserved)
 *  - destroys settle before toggles, so a toggle sees its entity's final
 *    archetype for the tick
 *  - each observed round dispatches only effective transitions, and any
 *    structural op a callback enqueues is re-settled by a later round, up
 *    to the OBSERVER_MAX_ROUNDS runaway guard.
 */

import { DEV } from "../../dev_flag";
import { enterValues, leaveValues } from "./value_read";
import type { ComponentDef } from "./component";
import type { EntityID } from "./entity";
import { valuesAfterThrow } from "./ref";
import type { StructuralObserverEvents } from "./store_types";
import { MAX_KEPT_ENTRIES } from "./utils/arrays";
import { ECS_ERROR, ECSError } from "./utils/error";

/** Runaway guard for the observer cascade fixed point (`flushStructural`). A
 * legitimate cascade settles in a handful of rounds. Exceeding this many almost
 * certainly means two observers ping-pong forever (A adds B, B's observer adds
 * A). Throws `OBSERVER_NON_CONVERGENT`. */
const OBSERVER_MAX_ROUNDS = 1 << 16;

const MAX_KEPT_VALUES = 8 * MAX_KEPT_ENTRIES;
const NO_VALUES = new Float64Array(0);

// V8 frees the elements of an array on `length = 0`, and the next frame pays to grow them.
function release(queue: unknown[]): void {
	if (queue.length > MAX_KEPT_ENTRIES) queue.length = 0;
}

/** What the drain policy needs from `Store`, closure-injected (the
 * `RelationServiceHost` style) so nothing new goes public on `Store`. All
 * calls are flush-granularity, never per-entity. */
export interface DeferredCommandHost {
	/** Drain + apply the pending component additions. Each applier fully
	 * drains its buffer(s) and owns its dirty and 0-crossing bookkeeping. */
	readonly settleOrder: () => void;
	readonly applyAdds: () => void;
	readonly applyRemoves: () => void;
	readonly applyDestroys: () => void;
	readonly applyToggles: () => void;
	/** Hot-path gates, live counts of observed components.
	 * While both are 0 the flush takes the byte-for-byte fast path. */
	readonly structuralObserverCount: () => number;
	readonly toggleObserverCount: () => number;
	/** The consumers of the structural event batches, in install order, empty
	 * until one arrives (a plugin installs after construction, so the list
	 * is re-read per flush). */
	readonly structuralHooks: () => readonly ((ev: StructuralObserverEvents) => void)[];
	/** The entities of `spawnIds`, from an index on, that lack a queued component. */
	readonly unfinishedSpawns: (from: number) => EntityID[];
	readonly destroyNow: (id: EntityID) => void;
}

export class DeferredCommandBuffer {
	// --- Deferred operation buffers ---
	// Flat parallel arrays: addIds[i], addDefs[i], addValues[i] describe one
	// deferred add. No per-operation object allocation. Public so the Store
	// appliers can drain them with hoisted locals. Everything else goes
	// through the queue* methods.
	public readonly destroyIds: EntityID[] = [];
	public readonly addIds: EntityID[] = [];
	public readonly addDefs: ComponentDef[] = [];
	/** Where the values of each add start in `values`. */
	public readonly addValues: number[] = [];
	/** The field values of the adds, read when the add was queued. A caller's
	 * object can be a ref into a row that moves before the flush. */
	public values = NO_VALUES;
	private _valueLen = 0;
	public readonly removeIds: EntityID[] = [];
	public readonly removeDefs: ComponentDef[] = [];
	// How many adds were pending when remove i was queued.
	public readonly removeAt: number[] = [];
	// Deferred entity enable and disable. `true` = disable, `false` =
	// enable. Entries apply in operation order at flush (idempotent if
	// redundant), so last write per entity wins.
	public readonly toggleIds: EntityID[] = [];
	public readonly toggleDisable: boolean[] = [];
	/** The entities that a deferred spawn made since the last flush. */
	public readonly spawnIds: EntityID[] = [];

	// The live entries of each queue. Slots past the count are stale.
	public addLen = 0;
	public removeLen = 0;
	public destroyLen = 0;
	public toggleLen = 0;
	public spawnLen = 0;

	private _flushes = 0;
	private readonly _mark = {
		flushes: 0,
		adds: 0,
		values: 0,
		removes: 0,
		destroys: 0,
		toggles: 0,
		spawns: 0
	};

	/** Re-entrancy guard for the observed fixed-point loop. An observer
	 * callback must enqueue and let the loop settle it, a nested
	 * `ctx.flush()` becomes a no-op. The outer loop drains whatever the
	 * callback queued. */
	private _flushing = false;

	private readonly _host: DeferredCommandHost;
	/** Shared effective-event scratch, reset per observed round and handed to
	 * the dispatch hook. Owned by `Store` (its appliers collect into it). */
	private readonly _observerEvents: StructuralObserverEvents;

	constructor(host: DeferredCommandHost, obsEvents: StructuralObserverEvents) {
		this._host = host;
		this._observerEvents = obsEvents;
	}

	// The flush unpacks an id with bit operations, so a fraction or an id above
	// 2^32 would name the entity of another id there.
	public queueDestroy(id: EntityID): void {
		if ((id | 0) !== id) return;
		this.destroyIds[this.destroyLen++] = id;
	}

	public queueSpawn(id: EntityID): void {
		this.spawnIds[this.spawnLen++] = id;
	}

	/** `fields` names the fields of `def`, in schema order. */
	public queueAdd(
		id: EntityID,
		def: ComponentDef,
		fields: readonly string[],
		values: Readonly<Record<string, number>>
	): void {
		if ((id | 0) !== id) return;
		const at = this._valueLen;
		const end = at + fields.length;
		if (end > this.values.length) this._growValues(end);
		const pool = this.values;
		// A getter can queue an add, so take the range before the read.
		this._valueLen = end;
		try {
			if (DEV) enterValues();
			for (let f = 0; f < fields.length; f++) pool[at + f] = values[fields[f]] ?? 0;
			if (DEV) leaveValues();
		} catch (error) {
			if (DEV) leaveValues();
			if (this._valueLen === end) this._valueLen = at;
			this.queueAdd(id, def, fields, valuesAfterThrow(values, error));
			return;
		}
		const i = this.addLen++;
		this.addIds[i] = id;
		this.addDefs[i] = def;
		this.addValues[i] = at;
	}

	private _growValues(length: number): void {
		const grown = new Float64Array(Math.max(64, length, this.values.length * 2));
		grown.set(this.values);
		this.values = grown;
	}

	/** Take back the adds queued since `addLen` was `from`. */
	public dropAdds(from: number): void {
		if (from >= this.addLen) return;
		this._valueLen = this.addValues[from];
		this.addLen = from;
	}

	/** Give `id` to the adds queued since `addLen` was `from`. */
	public nameAdds(from: number, id: EntityID): void {
		for (let i = from; i < this.addLen; i++) this.addIds[i] = id;
	}

	public hasAdd(id: EntityID, def: ComponentDef): boolean {
		for (let i = 0; i < this.addLen; i++) {
			if (this.addIds[i] === id && this.addDefs[i].id === def.id) return true;
		}
		return false;
	}

	public queueRemove(id: EntityID, def: ComponentDef): void {
		if ((id | 0) !== id) return;
		const i = this.removeLen++;
		this.removeIds[i] = id;
		this.removeDefs[i] = def;
		this.removeAt[i] = this.addLen;
	}

	public queueToggle(id: EntityID, disable: boolean): void {
		if ((id | 0) !== id) return;
		const i = this.toggleLen++;
		this.toggleIds[i] = id;
		this.toggleDisable[i] = disable;
	}

	public get destroyCount(): number {
		return this.destroyLen;
	}

	public get addRemoveCount(): number {
		return this.addLen + this.removeLen;
	}

	public get toggleCount(): number {
		return this.toggleLen;
	}

	public get pendingCount(): number {
		return this.addRemoveCount + this.destroyCount + this.toggleCount;
	}

	public clearAdds(): void {
		this.addLen = 0;
		this._valueLen = 0;
		if (this.addIds.length > MAX_KEPT_ENTRIES || this.values.length > MAX_KEPT_VALUES)
			this.values = NO_VALUES;
		release(this.addIds);
		release(this.addDefs);
		release(this.addValues);
	}

	public clearRemoves(): void {
		this.removeLen = 0;
		release(this.removeIds);
		release(this.removeDefs);
		release(this.removeAt);
	}

	public clearDestroys(): void {
		this.destroyLen = 0;
		release(this.destroyIds);
	}

	public clearToggles(): void {
		this.toggleLen = 0;
		release(this.toggleIds);
		release(this.toggleDisable);
	}

	public clearSpawns(): void {
		this.spawnLen = 0;
		release(this.spawnIds);
	}

	public clear(): void {
		this.clearAdds();
		this.clearRemoves();
		this.clearDestroys();
		this.clearToggles();
		this.clearSpawns();
	}

	/** Open a frame. `abandon` drops what is queued from here on. */
	public begin(): void {
		const mark = this._mark;
		mark.flushes = this._flushes;
		mark.adds = this.addLen;
		mark.values = this._valueLen;
		mark.removes = this.removeLen;
		mark.destroys = this.destroyLen;
		mark.toggles = this.toggleLen;
		mark.spawns = this.spawnLen;
	}

	/** Drop the commands of a frame that threw, with the entities it spawned
	 * and never finished. */
	public abandon(): void {
		const mark = this._mark;
		// A flush in the frame has already applied what was queued before it.
		const flushed = mark.flushes !== this._flushes;
		const unfinished = this._host.unfinishedSpawns(flushed ? 0 : mark.spawns);
		if (flushed) {
			this.clear();
		} else {
			this.addLen = mark.adds;
			this._valueLen = mark.values;
			this.removeLen = mark.removes;
			this.destroyLen = mark.destroys;
			this.toggleLen = mark.toggles;
			this.spawnLen = mark.spawns;
		}
		for (let i = 0; i < unfinished.length; i++) this._host.destroyNow(unfinished[i]);
	}

	public save(): () => void {
		const { addLen, removeLen, destroyLen, toggleLen, spawnLen } = this;
		const values = this.values.slice(0, this._valueLen);
		const queues: [unknown[], number][] = [
			[this.addIds, addLen],
			[this.addDefs, addLen],
			[this.addValues, addLen],
			[this.removeIds, removeLen],
			[this.removeDefs, removeLen],
			[this.removeAt, removeLen],
			[this.destroyIds, destroyLen],
			[this.toggleIds, toggleLen],
			[this.toggleDisable, toggleLen],
			[this.spawnIds, spawnLen]
		];
		const saved = queues.map(([queue, length]) => queue.slice(0, length));
		return () => {
			this.clear();
			for (let q = 0; q < queues.length; q++) {
				const queue = queues[q][0];
				for (let i = 0; i < saved[q].length; i++) queue[i] = saved[q][i];
			}
			this.values = values;
			this._valueLen = values.length;
			this.addLen = addLen;
			this.removeLen = removeLen;
			this.destroyLen = destroyLen;
			this.toggleLen = toggleLen;
			this.spawnLen = spawnLen;
		};
	}

	/** Drain buffered destroys outside the structural flush. No-ops while the
	 * observed fixed point owns the flush, the loop drains destroys itself,
	 * and a re-entrant call would collect into the shared event scratch
	 * mid-dispatch and corrupt it (mirrors the `flushStructural` guard). */
	public flushDestroys(): void {
		if (this._flushing) return;
		try {
			this._host.applyDestroys();
		} catch (error) {
			this._recover();
			throw error;
		}
	}

	/** A flush that throws drops the rest of its commands, so the next flush does
	 * not meet the same error again. */
	public flushStructural(): void {
		// Re-entrant `ctx.flush()` from inside an observer callback, defer to
		// the running fixed-point loop (it will drain whatever the callback
		// queued).
		if (this._flushing) return;
		this._flushes++;
		try {
			this._drain();
		} catch (error) {
			this._recover();
			throw error;
		}
	}

	private _recover(): void {
		const unfinished = this._host.unfinishedSpawns(0);
		this.clear();
		if (unfinished.length === 0) return;
		for (let i = 0; i < unfinished.length; i++) this.queueDestroy(unfinished[i]);
		try {
			this._drain();
			this._host.applyDestroys();
		} catch {
			// The caller throws the error that came first.
			this.clear();
		}
	}

	private _drain(): void {
		// Each applier owns its dirty bookkeeping. It captures
		// per-archetype pre-lengths during its loop and settles the
		// row-count and query-epoch flags from those captures.

		// No-observer fast path, byte-for-byte the original flush. While no
		// onAdd, onRemove, onDisable or onEnable observer is registered we never
		// enter the fixed-point machinery below. The toggle counter
		// joins the gate so a toggle-only consumer still reaches the observed
		// path.
		if (this._host.structuralObserverCount() === 0 && this._host.toggleObserverCount() === 0) {
			if (this.addLen > 0 && this.removeLen > 0) this._host.settleOrder();
			if (this.addLen > 0) this._host.applyAdds();
			if (this.spawnLen > 0) this.clearSpawns();
			if (this.removeLen > 0) this._host.applyRemoves();
			// Toggles last: a disable and enable sees the entity's final archetype
			// for the tick (after any add and remove transition above).
			if (this.toggleLen > 0) this._host.applyToggles();
			return;
		}

		// Observed path, commit the batch, then fire observers in canonical
		// order, looping to a fixed point so cascades settle. An
		// observer that adds, removes and destroys enqueues onto the (now-drained)
		// deferred buffers. The next round commits + observes them. Observers
		// never see a torn state. They fire only after the commit.
		this._flushing = true;
		const ev = this._observerEvents;
		const hooks = this._host.structuralHooks();
		const hookCount = hooks.length;
		try {
			let rounds = 0;
			// Joint fixed point over adds and removes, destroys, and toggles.
			// Each round runs one kind of pass, never more. It runs an add and
			// remove pass, or, once those are quiescent, one destroy pass, or,
			// once destroys are quiescent too, one toggle pass. That order buys
			// three things. An explicit remove's onRemove still fires with the
			// entity live. A destroy drains only after no live structural work
			// remains. A toggle applies last, so it sees its entity's final
			// archetype.
			// A destroy fans out to an onRemove per carried component
			// with the entity already freed. A net disable and enable fans
			// out to an onDisable and onEnable per carried component. Any
			// structural op or toggle a callback queues is re-settled by a later
			// round.
			while (this.addLen > 0 || this.removeLen > 0 || this.destroyLen > 0 || this.toggleLen > 0) {
				if (++rounds > OBSERVER_MAX_ROUNDS) {
					throw new ECSError(
						ECS_ERROR.OBSERVER_NON_CONVERGENT,
						`observer cascade did not converge after ${OBSERVER_MAX_ROUNDS} rounds, two observers likely enqueue each other's structural ops forever`
					);
				}
				ev.addLen = 0;
				ev.remLen = 0;
				ev.disLen = 0;
				ev.enaLen = 0;
				let fault: { error: unknown } | null = null;
				try {
					if (this.addLen > 0 || this.removeLen > 0) {
						if (this.addLen > 0 && this.removeLen > 0) this._host.settleOrder();
						if (this.addLen > 0) this._host.applyAdds();
						if (this.spawnLen > 0) this.clearSpawns();
						if (this.removeLen > 0) this._host.applyRemoves();
					} else if (this.destroyLen > 0) {
						// Adds and removes quiescent, drain destroys (collects onRemove).
						// Call the applier directly: `flushDestroys` no-ops while
						// `_flushing` is set (re-entrancy guard).
						this._host.applyDestroys();
					} else {
						// All structural work quiescent, drain toggles (collects
						// onDisable and onEnable for net transitions). Toggles strictly
						// last preserves the "toggle sees final archetype" invariant.
						this._host.applyToggles();
					}
				} catch (error) {
					// The rows that landed stay, so the observers still hear of them.
					fault = { error };
				}
				// Dispatch only effective transitions. A pass of pure no-ops
				// (already-has, already-lacks, dead, a component-less destroy, or
				// a disable+enable that nets to nothing) fires nothing. We cannot
				// `break` here, another buffer may still hold work, so let the
				// `while` re-check own termination. Each pass fully drains at
				// least one buffer.
				if (hookCount > 0 && (ev.addLen > 0 || ev.remLen > 0 || ev.disLen > 0 || ev.enaLen > 0))
					for (let h = 0; h < hookCount; h++) {
						try {
							hooks[h](ev);
						} catch (error) {
							fault ??= { error };
						}
					}
				if (fault !== null) throw fault.error;
			}
			if (this.spawnLen > 0) this.clearSpawns();
		} finally {
			this._flushing = false;
		}
	}
}
