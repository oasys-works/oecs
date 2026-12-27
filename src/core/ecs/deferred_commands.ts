/***
 * Deferred commands. The queues of the changes that wait for a flush, and the
 * flush that empties them.
 *
 * `Store` owns one and hands it the functions that apply each kind of change,
 * because those work on the archetypes. The buffer decides when each of them
 * runs, and tells the observers that `Store` registers.
 ***/

import { DEV } from "../../dev_flag";
import { enterValues, fieldValue, leaveValues } from "./value_read";
import type { ComponentDef } from "./component";
import type { EntityID } from "./entity";
import { valuesAfterThrow } from "./ref";
import type { StructuralObserverEvents } from "./store_types";
import { MAX_KEPT_ENTRIES } from "./utils/arrays";
import { ECS_ERROR, ECSError } from "./utils/error";

const OBSERVER_MAX_ROUNDS = 1 << 16;

const MAX_KEPT_VALUES = 8 * MAX_KEPT_ENTRIES;
const NO_VALUES = new Float64Array(0);

// contract: PRIMITIVE-9
function release(queue: unknown[]): void {
	if (queue.length > MAX_KEPT_ENTRIES) queue.length = 0;
}

export interface DeferredCommandHost {
	readonly settleOrder: () => void;
	readonly applyAdds: () => void;
	readonly applyRemoves: () => void;
	readonly applyDestroys: () => void;
	readonly applyToggles: () => void;
	readonly structuralObserverCount: () => number;
	readonly toggleObserverCount: () => number;
	readonly structuralHooks: () => readonly ((ev: StructuralObserverEvents) => void)[];
	readonly unfinishedSpawns: (from: number) => EntityID[];
	readonly destroyNow: (id: EntityID) => void;
}

export class DeferredCommandBuffer {
	public readonly destroyIds: EntityID[] = [];
	public readonly addIds: EntityID[] = [];
	public readonly addDefs: ComponentDef[] = [];
	public readonly addValues: number[] = [];
	public values = NO_VALUES;
	private _valueLen = 0;
	public readonly removeIds: EntityID[] = [];
	public readonly removeDefs: ComponentDef[] = [];
	public readonly removeAt: number[] = [];
	public readonly toggleIds: EntityID[] = [];
	public readonly toggleDisable: boolean[] = [];
	public readonly spawnIds: EntityID[] = [];

	// contract: DEFER-18
	public addLen = 0;
	public removeLen = 0;
	public destroyLen = 0;
	public toggleLen = 0;
	public spawnLen = 0;

	public waiting = 0;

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

	private _flushing = false;

	private readonly _host: DeferredCommandHost;
	private readonly _observerEvents: StructuralObserverEvents;

	constructor(host: DeferredCommandHost, obsEvents: StructuralObserverEvents) {
		this._host = host;
		this._observerEvents = obsEvents;
	}

	public queueDestroy(id: EntityID): void {
		// contract: ENTITY-13
		if ((id | 0) !== id) return;
		this.destroyIds[this.destroyLen++] = id;
	}

	public queueSpawn(id: EntityID): void {
		this.spawnIds[this.spawnLen++] = id;
	}

	public queueAdd(
		id: EntityID,
		def: ComponentDef,
		fields: readonly string[],
		values: Readonly<Record<string, number>>
	): void {
		// contract: ENTITY-13
		if ((id | 0) !== id) return;
		const at = this._valueLen;
		const end = at + fields.length;
		if (end > this.values.length) this._growValues(end);
		const pool = this.values;
		this._valueLen = end;
		try {
			// contract: COMP-3
			if (DEV) enterValues();
			// contract: COMP-1, DEFER-8
			for (let f = 0; f < fields.length; f++) pool[at + f] = fieldValue(values, fields[f]);
			if (DEV) leaveValues();
		} catch (error) {
			if (DEV) leaveValues();
			if (this._valueLen === end) this._valueLen = at;
			// contract: COMP-1
			this.queueAdd(id, def, fields, valuesAfterThrow(values, error));
			return;
		}
		// contract: DEFER-3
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

	// contract: DEFER-3
	public dropAdds(from: number): void {
		if (from >= this.addLen) return;
		this._valueLen = this.addValues[from];
		this.addLen = from;
	}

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
		// contract: ENTITY-13
		if ((id | 0) !== id) return;
		const i = this.removeLen++;
		this.removeIds[i] = id;
		this.removeDefs[i] = def;
		// contract: DEFER-7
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

	public beginRun(): void {
		this.waiting = this.addLen + this.removeLen + this.destroyLen + this.toggleLen;
	}

	public clearAdds(): void {
		this.addLen = 0;
		this._valueLen = 0;
		// contract: PRIMITIVE-9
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

	// contract: DEFER-10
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

	// contract: DEFER-10
	public abandon(): void {
		const mark = this._mark;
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

	// contract: DEFER-15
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

	public flushDestroys(): void {
		// contract: DEFER-12
		if (this._flushing) return;
		try {
			this._host.applyDestroys();
		} catch (error) {
			// contract: DEFER-9
			this._recover();
			throw error;
		}
	}

	public flushStructural(): void {
		// contract: DEFER-12
		if (this._flushing) return;
		// contract: DEFER-10
		this._flushes++;
		try {
			this._drain();
		} catch (error) {
			// contract: DEFER-9
			this._recover();
			throw error;
		}
	}

	// contract: DEFER-9
	private _recover(): void {
		const unfinished = this._host.unfinishedSpawns(0);
		this.clear();
		if (unfinished.length === 0) return;
		for (let i = 0; i < unfinished.length; i++) this.queueDestroy(unfinished[i]);
		try {
			this._drain();
			this._host.applyDestroys();
		} catch {
			this.clear();
		}
	}

	private _drain(): void {
		if (this._host.structuralObserverCount() === 0 && this._host.toggleObserverCount() === 0) {
			// contract: DEFER-7
			if (this.addLen > 0 && this.removeLen > 0) this._host.settleOrder();
			if (this.addLen > 0) this._host.applyAdds();
			// contract: DEFER-9
			if (this.spawnLen > 0) this.clearSpawns();
			if (this.removeLen > 0) this._host.applyRemoves();
			if (this.toggleLen > 0) this._host.applyToggles();
			return;
		}

		this._flushing = true;
		const ev = this._observerEvents;
		const hooks = this._host.structuralHooks();
		const hookCount = hooks.length;
		try {
			let rounds = 0;
			// contract: DEFER-12
			while (this.addLen > 0 || this.removeLen > 0 || this.destroyLen > 0 || this.toggleLen > 0) {
				// contract: DEFER-13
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
				// contract: DEFER-16
				let fault: { error: unknown } | null = null;
				try {
					// contract: DEFER-12
					if (this.addLen > 0 || this.removeLen > 0) {
						// contract: DEFER-7
						if (this.addLen > 0 && this.removeLen > 0) this._host.settleOrder();
						if (this.addLen > 0) this._host.applyAdds();
						// contract: DEFER-9
						if (this.spawnLen > 0) this.clearSpawns();
						if (this.removeLen > 0) this._host.applyRemoves();
					} else if (this.destroyLen > 0) {
						this._host.applyDestroys();
					} else {
						this._host.applyToggles();
					}
				} catch (error) {
					fault = { error };
				}
				if (hookCount > 0 && (ev.addLen > 0 || ev.remLen > 0 || ev.disLen > 0 || ev.enaLen > 0))
					for (let h = 0; h < hookCount; h++) {
						// contract: DEFER-16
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
