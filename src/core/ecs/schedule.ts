/***
 * Schedule. The phases of a world, the systems in them and the run of each
 * phase.
 *
 * `ECS` owns one and drives it through `runStartup`, `runFixedUpdate` and
 * `runUpdate`. `phase.ts` holds the names of the phases, `system_set.ts` the
 * entries and sets that a caller passes, and `schedule_plan.ts` sorts the
 * systems of one phase into the plan that the run walks.
 ***/

import { topologicalSort } from "../../type_primitives";
import { SCHEDULE } from "./phase";
import { membersBySet, sortSystems } from "./schedule_plan";
import type { PhasePlan, SetMembers, SetOrdering, SystemNode } from "./schedule_plan";
import type { SystemEntry, SystemSet, SystemSetConfig } from "./system_set";
import type { Phase, PhaseConfig, PhaseLoop, SchedulePhase } from "./phase";
import type { SystemContext } from "./system_context";
import type { SystemFn, SystemDescriptor } from "./system";
import type { ComputeBackend } from "./compute_backend";
import type { RunCondition } from "./run_condition";
import { ECS_ERROR, ECSError } from "./utils/error";
import { STARTUP_DELTA_TIME } from "./utils/constants";
import { accessCheck } from "./access_check";
import type { EventPosition } from "./event";
import { DEV } from "../../dev_flag";

/** What the schedule needs of a worker pool, and nothing more.
 *
 * The pool ships in the workers plugin, so a class reference here would pull
 * the pool, the plan builder and the node threads shim into every program.
 * This interface is structural, and it erases, so the core graph reaches none
 * of them. `run` answers false below the row threshold, before the kernel is
 * loaded, and after a failed join. Then the sequential body runs. */
export interface RouteDispatch {
	/** `plan` is the opaque value the descriptor carries. The schedule loads
	 * it and passes it on, and only the route reads inside it. Answering false
	 * puts this dispatch back on the system's own `fn`. */
	run(plan: object, ctx: SystemContext, deltaTime: number, runTick: number): boolean;
}

class PhaseNode implements Phase {
	public readonly nodes: SystemNode[] = [];
	public plan: PhasePlan | null = null;
	public running: PhasePlan | null = null;
	public readonly before: SchedulePhase[] = [];
	public readonly after: SchedulePhase[] = [];

	constructor(
		public readonly owner: object,
		public readonly name: string,
		public readonly loop: PhaseLoop,
		public readonly insertionOrder: number
	) {}
}

const EMPTY_ARRAY: readonly never[] = Object.freeze([]);

// contract: SYSTEM-11
function toArray<T>(value: T | readonly T[] | undefined): readonly T[] {
	if (value === undefined) return EMPTY_ARRAY;
	return Array.isArray(value) ? [...(value as readonly T[])] : [value as T];
}

// contract: SYSTEM-12
function invokeSystem(
	fn: SystemFn,
	self: object | undefined,
	ctx: SystemContext,
	deltaTime: number
): void {
	fn.call(self, ctx, deltaTime);
}

function seedDispatchSite(): void {
	const seeds: SystemFn[] = [
		function seedA() {},
		function seedB() {},
		function seedC() {},
		function seedD() {},
		function seedE() {}
	];
	const none = null as unknown as SystemContext;
	for (let round = 0; round < 500; round++) {
		for (let i = 0; i < seeds.length; i++) invokeSystem(seeds[i], undefined, none, 0);
	}
}

seedDispatchSite();

export class Schedule {
	private readonly _phases: PhaseNode[] = [];
	private readonly _builtins: Map<string, PhaseNode> = new Map();
	private _startupOrder: PhaseNode[] = [];
	private readonly _startupDone = new Set<PhaseNode>();
	private _fixedOrder: PhaseNode[] = [];
	private _updateOrder: PhaseNode[] = [];
	private readonly _phaseBySystem: Map<SystemDescriptor, PhaseNode> = new Map();
	private readonly _lastRunTicks: number[] = [];
	private readonly _slotBySystem: Map<SystemDescriptor, number> = new Map();
	private readonly _freeSlots: number[] = [];
	private _driveDepth = 0;
	private readonly _removed = DEV ? new WeakMap<SystemDescriptor, number>() : null;
	private _phaseRun = 0;
	private readonly _gatedSystems: Map<SystemDescriptor, SystemNode> = new Map();
	private readonly _conditionsBySet: Map<SystemSet, RunCondition[]> = new Map();
	private readonly _orderingBySet: Map<SystemSet, SetOrdering> = new Map();
	private _nextInsertionOrder = 0;
	private _backend: ComputeBackend | null = null;
	private _route: RouteDispatch | null = null;

	private readonly _onWarn: (message: string) => void;

	private _fixedSystemCount = 0;

	private _nextPhaseOrder = 0;

	constructor(onWarn?: (message: string) => void) {
		this._onWarn = onWarn ?? ((message) => console.warn(message));
		const preStartup = this._declarePhase(SCHEDULE.PRE_STARTUP, "startup");
		const startup = this._declarePhase(SCHEDULE.STARTUP, "startup");
		// contract: PHASE-2
		startup.after.push(preStartup);
		const postStartup = this._declarePhase(SCHEDULE.POST_STARTUP, "startup");
		// contract: PHASE-2
		postStartup.after.push(startup);
		this._declarePhase(SCHEDULE.FIXED_UPDATE, "fixed");
		const preUpdate = this._declarePhase(SCHEDULE.PRE_UPDATE, "update");
		const update = this._declarePhase(SCHEDULE.UPDATE, "update");
		// contract: PHASE-2
		update.after.push(preUpdate);
		const postUpdate = this._declarePhase(SCHEDULE.POST_UPDATE, "update");
		// contract: PHASE-2
		postUpdate.after.push(update);
		for (const node of this._phases) this._builtins.set(node.name, node);
		this._resolveOrder("startup");
		this._resolveOrder("fixed");
		this._resolveOrder("update");
	}

	public addPhase(name: string, config: PhaseConfig): Phase {
		const node = this._declarePhase(name, config.loop);
		for (const target of config.before ?? EMPTY_ARRAY) {
			node.before.push(this._checkPhase(target));
		}
		for (const target of config.after ?? EMPTY_ARRAY) {
			node.after.push(this._checkPhase(target));
		}
		this._resolveOrder(config.loop);
		return node;
	}

	private _declarePhase(name: string, loop: PhaseLoop): PhaseNode {
		const node = new PhaseNode(this, name, loop, this._nextPhaseOrder++);
		this._phases.push(node);
		return node;
	}

	private _checkPhase(phase: SchedulePhase): SchedulePhase {
		this._resolvePhase(phase);
		return phase;
	}

	private _resolvePhase(phase: SchedulePhase): PhaseNode {
		if (typeof phase === "string") {
			const found = this._builtins.get(phase);
			if (found !== undefined) return found;
			throw new ECSError(
				ECS_ERROR.UNKNOWN_PHASE,
				`${phase} is not a phase of this world. Pass a SCHEDULE member, or the handle addPhase returned`
			);
		}
		const node = phase as PhaseNode;
		// contract: PHASE-4
		if (node.owner !== this) {
			throw new ECSError(
				ECS_ERROR.UNKNOWN_PHASE,
				`phase ${node.name} belongs to another world. Call addPhase on the world you are scheduling into`
			);
		}
		return node;
	}

	// contract: PHASE-1, PHASE-3
	private _resolveOrder(loop: PhaseLoop): void {
		const members: PhaseNode[] = [];
		for (let i = 0; i < this._phases.length; i++) {
			if (this._phases[i].loop === loop) members.push(this._phases[i]);
		}
		const edges = new Map<PhaseNode, PhaseNode[]>();
		for (const node of members) edges.set(node, []);
		const inLoop = new Set(members);
		for (const node of members) {
			for (const target of node.before) {
				const other = this._resolvePhase(target);
				if (other !== node && inLoop.has(other)) edges.get(node)!.push(other);
			}
			for (const target of node.after) {
				const other = this._resolvePhase(target);
				if (other !== node && inLoop.has(other)) edges.get(other)!.push(node);
			}
		}
		let sorted: PhaseNode[];
		try {
			sorted = topologicalSort(
				members,
				edges,
				(a, b) => a.insertionOrder - b.insertionOrder,
				(n) => n.name
			);
		} catch (err) {
			if (err instanceof TypeError) {
				throw new ECSError(
					ECS_ERROR.CIRCULAR_PHASE_DEPENDENCY,
					`the ${loop} phases cannot be ordered: ${err.message}. Drop one before or after from addPhase`
				);
			}
			throw err;
		}
		if (loop === "startup") this._startupOrder = sorted;
		else if (loop === "fixed") this._fixedOrder = sorted;
		else this._updateOrder = sorted;
	}

	public addSystems(phase: SchedulePhase, ...entries: (SystemDescriptor | SystemEntry)[]): void {
		const target = this._resolvePhase(phase);
		// contract: SYSTEM-13
		if (DEV) this._assertEachOnce(entries);
		for (const entry of entries) {
			const isEntry = "system" in entry;
			const descriptor = isEntry ? entry.system : entry;
			const ordering = isEntry ? entry.ordering : undefined;
			const conditions = isEntry ? toArray(entry.runIf) : EMPTY_ARRAY;
			const sets = isEntry ? toArray(entry.set) : EMPTY_ARRAY;

			const node: SystemNode = {
				descriptor,
				insertionOrder: this._nextInsertionOrder++,
				before: new Set(ordering?.before ?? []),
				after: new Set(ordering?.after ?? []),
				conditions,
				sets,
				seen: sets.map(() => 0),
				looks: sets.map(() => 0)
			};

			target.nodes.push(node);
			if (target.loop === "fixed") this._fixedSystemCount++;
			this._phaseBySystem.set(descriptor, target);
			this._assignLastRunSlot(descriptor);
			if (conditions.length > 0 || sets.length > 0) {
				this._gatedSystems.set(descriptor, node);
			}
			target.plan = null;
		}
	}

	private _assertEachOnce(entries: readonly (SystemDescriptor | SystemEntry)[]): void {
		const named = new Set<SystemDescriptor>();
		for (const entry of entries) {
			const system = "system" in entry ? entry.system : entry;
			const scheduled = this._phaseBySystem.has(system);
			if (scheduled || named.has(system)) {
				throw new ECSError(
					ECS_ERROR.DUPLICATE_SYSTEM,
					`System ${system.name ?? system.id} is ${scheduled ? "already scheduled" : "in this call two times"}`
				);
			}
			named.add(system);
		}
	}

	// contract: SYSTEM-9
	public configureSet(set: SystemSet, config: SystemSetConfig): void {
		const newConditions = toArray(config.runIf);
		if (newConditions.length > 0) {
			const existing = this._conditionsBySet.get(set);
			if (existing === undefined) {
				this._conditionsBySet.set(set, [...newConditions]);
			} else {
				existing.push(...newConditions);
			}
		}

		if (config.before !== undefined || config.after !== undefined) {
			let ord = this._orderingBySet.get(set);
			if (ord === undefined) {
				ord = { before: new Set(), after: new Set() };
				this._orderingBySet.set(set, ord);
			}
			for (const t of config.before ?? EMPTY_ARRAY) ord.before.add(t);
			for (const t of config.after ?? EMPTY_ARRAY) ord.after.add(t);
			this._invalidatePlans();
		}
	}

	public removeSystem(system: SystemDescriptor): void {
		if (DEV) this._removed!.set(system, this._nextInsertionOrder);
		const phase = this._phaseBySystem.get(system);
		if (phase === undefined) return;

		const running = phase.running?.sorted;
		const due = running === undefined ? -1 : running.indexOf(system);
		// contract: SYSTEM-4
		if (due !== -1) running![due] = undefined;

		const nodes = phase.nodes;
		const index = nodes.findIndex((n) => n.descriptor === system);
		if (index !== -1) {
			const last = nodes.length - 1;
			if (index !== last) {
				nodes[index] = nodes[last];
			}
			nodes.pop();
			if (phase.loop === "fixed") this._fixedSystemCount--;

			// contract: SYSTEM-3
			if (!DEV) {
				for (const node of nodes) {
					node.before.delete(system);
					node.after.delete(system);
				}
			}
		}

		this._phaseBySystem.delete(system);
		const removedSlot = this._slotBySystem.get(system);
		if (removedSlot !== undefined) {
			this._lastRunTicks[removedSlot] = 0;
			this._slotBySystem.delete(system);
			this._freeSlots.push(removedSlot);
		}
		this._gatedSystems.delete(system);
		this._invalidatePlans();
	}

	private _invalidatePlans(): void {
		for (let i = 0; i < this._phases.length; i++) this._phases[i].plan = null;
	}

	public setBackend(backend: ComputeBackend | null): void {
		this._backend = backend;
	}

	public setRoute(dispatch: RouteDispatch | null): void {
		this._route = dispatch;
	}

	// contract: PHASE-6, SYSTEM-5
	public runStartup(ctx: SystemContext, onPhaseEnd: () => void = () => {}): void {
		const callerTick = ctx.lastRunTick;
		this._driveDepth++;
		try {
			const order = this._startupOrder;
			for (let i = 0; i < order.length; i++) {
				if (this._startupDone.has(order[i])) continue;
				this._runPhase(order[i], ctx, STARTUP_DELTA_TIME);
				this._startupDone.add(order[i]);
				onPhaseEnd();
			}
			this._startupDone.clear();
		} finally {
			ctx.lastRunTick = callerTick;
			this._driveDepth--;
		}
	}

	// contract: PHASE-9, SYSTEM-5
	public runUpdate(ctx: SystemContext, deltaTime: number): void {
		const callerTick = ctx.lastRunTick;
		this._driveDepth++;
		try {
			const order = this._updateOrder;
			for (let i = 0; i < order.length; i++) {
				this._runPhase(order[i], ctx, deltaTime);
			}
		} finally {
			ctx.lastRunTick = callerTick;
			this._driveDepth--;
		}
	}

	// contract: PHASE-9, SYSTEM-5
	public runFixedUpdate(ctx: SystemContext, fixedDt: number): void {
		const callerTick = ctx.lastRunTick;
		this._driveDepth++;
		try {
			const order = this._fixedOrder;
			for (let i = 0; i < order.length; i++) {
				this._runPhase(order[i], ctx, fixedDt);
			}
		} finally {
			ctx.lastRunTick = callerTick;
			this._driveDepth--;
		}
	}

	public hasStartupSystems(): boolean {
		return this._startupOrder.some((phase) => phase.nodes.length > 0);
	}

	// contract: PHASE-5
	public hasFixedSystems(): boolean {
		return this._fixedSystemCount > 0;
	}

	// contract: SYSTEM-14
	public saveRunTicks(): () => void {
		const saved = this._lastRunTicks.slice();
		const seen = new Map<SystemNode, number[]>();
		if (this._conditionsBySet.size > 0)
			for (const node of this._gatedSystems.values()) seen.set(node, node.seen.slice());
		return () => {
			for (const node of this._gatedSystems.values())
				node.seen = seen.get(node) ?? node.seen.fill(0);
			for (let i = 0; i < saved.length && i < this._lastRunTicks.length; i++)
				this._lastRunTicks[i] = saved[i];
		};
	}

	// contract: SYSTEM-15
	public eventPositions(): EventPosition[] {
		const nodes = this._phases.flatMap((phase) => phase.nodes);
		return nodes
			.sort((a, b) => a.insertionOrder - b.insertionOrder)
			.map(({ descriptor }) => {
				const slot = this._slotBySystem.get(descriptor)!;
				return {
					key: descriptor.name ?? "",
					tick: this._lastRunTicks[slot],
					put: (tick) => void (this._lastRunTicks[slot] = tick)
				};
			});
	}

	public getAllSystems(): SystemDescriptor[] {
		const all: SystemDescriptor[] = [];
		for (const phase of this._phases) {
			for (const node of phase.nodes) {
				all.push(node.descriptor);
			}
		}
		return all;
	}

	public wasRemoved(system: SystemDescriptor): boolean {
		return this._removed!.has(system);
	}

	public hasSystem(system: SystemDescriptor): boolean {
		return this._phaseBySystem.has(system);
	}

	// contract: SYSTEM-5
	private _assignLastRunSlot(descriptor: SystemDescriptor): number {
		let slot = this._slotBySystem.get(descriptor);
		if (slot === undefined) {
			const reused = this._driveDepth === 0 ? this._freeSlots.pop() : undefined;
			if (reused !== undefined) {
				slot = reused;
				this._lastRunTicks[slot] = 0;
			} else {
				slot = this._lastRunTicks.length;
				this._lastRunTicks.push(0);
			}
			this._slotBySystem.set(descriptor, slot);
		}
		return slot;
	}

	public clear(): void {
		for (const phase of this._phases) {
			phase.nodes.length = 0;
			phase.plan = null;
			// contract: SYSTEM-4
			phase.running?.sorted.fill(undefined);
		}
		this._fixedSystemCount = 0;
		this._phaseBySystem.clear();
		// contract: SYSTEM-5
		if (this._driveDepth === 0) this._lastRunTicks.length = 0;
		else this._lastRunTicks.fill(0);
		this._slotBySystem.clear();
		this._freeSlots.length = 0;
		this._gatedSystems.clear();
		this._conditionsBySet.clear();
		this._orderingBySet.clear();
	}

	private _runPhase(phase: PhaseNode, ctx: SystemContext, deltaTime: number): void {
		const cached = phase.plan;
		const plan = cached !== null ? cached : this._buildPlan(phase);
		const sorted = plan.sorted;
		const slots = plan.slots;
		phase.running = plan;
		const callerTick = ctx.lastRunTick;
		const hasGates = this._gatedSystems.size > 0;
		const backend = this._backend;
		const route = this._route;
		const routed = backend !== null || route !== null;
		const frameTick = backend !== null ? ctx.ecsTick : 0;
		const phaseRun = ++this._phaseRun;
		for (let i = 0; i < sorted.length; i++) {
			const desc = sorted[i];
			// contract: SYSTEM-4
			if (desc === undefined) continue;
			let node: SystemNode | undefined;
			if (hasGates) {
				// contract: SYSTEM-6
				node = this._gatedSystems.get(desc);
				if (
					node !== undefined &&
					!this._shouldRun(node, ctx, plan.setMembers, this._lastRunTicks[slots[i]], phaseRun)
				)
					continue;
				// contract: SYSTEM-4
				if (sorted[i] === undefined) continue;
			}
			ctx.lastRunTick = this._lastRunTicks[slots[i]];
			// contract: PHASE-7
			const run = ctx.advanceChangeTick();
			if (DEV) accessCheck.enter(desc);
			if (DEV) ctx.gatedSystem = node === undefined ? null : desc;
			if (DEV) ctx.trace?.systemBegin(desc, phase.name);
			try {
				// contract: BACKEND-1
				if (routed) {
					const plan = route !== null ? desc.routePlan : undefined;
					if (plan !== undefined && route!.run(plan, ctx, deltaTime, run)) {
					} else {
						const handle = backend !== null ? desc.backendHandle : undefined;
						if (handle !== undefined) {
							// contract: BACKEND-2
							ctx.publishRowCounts();
							try {
								backend!.run(handle, deltaTime, frameTick);
							} finally {
								// contract: BACKEND-3
								ctx["_store"].notePass(desc.writes, run);
							}
						} else if (desc.fn !== undefined) invokeSystem(desc.fn, desc.self, ctx, deltaTime);
					}
				} else if (desc.fn !== undefined) invokeSystem(desc.fn, desc.self, ctx, deltaTime);
			} finally {
				if (DEV) ctx.trace?.systemEnd(desc);
				if (DEV) accessCheck.leave();
			}
			// contract: PHASE-8
			this._lastRunTicks[slots[i]] = ctx.changeTick;
			// contract: SYSTEM-8
			if (node !== undefined)
				for (let k = 0; k < node.looks.length; k++)
					if (node.looks[k] !== 0) node.seen[k] = node.looks[k];
		}
		phase.running = null;
		ctx.lastRunTick = callerTick;
		// contract: PHASE-7
		ctx.advanceChangeTick();
		if (DEV) ctx.trace?.flushBegin(phase.name);
		// contract: DEFER-1
		ctx.flush();
		if (DEV) ctx.trace?.flushEnd(phase.name);
		// contract: TRACE-1
		if (DEV) ctx.trace?.phaseBoundary(phase.name);
	}

	private _shouldRun(
		node: SystemNode,
		ctx: SystemContext,
		setMembers: ReadonlyMap<SystemSet, SetMembers>,
		lastRunTick: number,
		phaseRun: number
	): boolean {
		ctx.lastRunTick = lastRunTick;
		if (node.conditions.length > 0 && !this._evalConditions(node.conditions, ctx)) {
			return false;
		}
		for (let s = 0; s < node.sets.length; s++) {
			const members = setMembers.get(node.sets[s])!;
			if (members.run !== phaseRun) {
				this._lookAt(node.sets[s], members, ctx);
				members.run = phaseRun;
			}
			if (node.looks[s] < 0) return false;
		}
		return true;
	}

	// contract: SYSTEM-7, SYSTEM-8
	private _lookAt(set: SystemSet, { nodes, at, ticks }: SetMembers, ctx: SystemContext): void {
		const conditions = this._conditionsBySet.get(set);
		const gated = conditions !== undefined && conditions.length > 0;
		for (let m = 0; m < nodes.length; m++) {
			const seen = nodes[m].seen[at[m]];
			let look = 0;
			if (gated) {
				const slot = this._slotBySystem.get(nodes[m].descriptor);
				const tick = slot === undefined ? 0 : this._lastRunTicks[slot];
				let same = 0;
				while (
					same < m &&
					(nodes[same].seen[at[same]] !== seen || (ticks[same] !== -1 && ticks[same] !== tick))
				)
					same++;
				if (same < m) {
					look = nodes[same].looks[at[same]];
					ticks[m] = ticks[same];
				} else {
					ctx.lastRunTick = seen;
					ctx.memberTick = tick;
					ctx.memberRead = false;
					try {
						look = this._evalConditions(conditions, ctx) ? ctx.changeTick : -1;
					} finally {
						ctx.memberTick = -1;
					}
					ticks[m] = ctx.memberRead ? tick : -1;
				}
			}
			nodes[m].looks[at[m]] = look;
		}
	}

	private _evalConditions(conditions: readonly RunCondition[], ctx: SystemContext): boolean {
		for (let i = 0; i < conditions.length; i++) {
			const cond = conditions[i];
			if (DEV) accessCheck.enterCondition(cond);
			let ok: boolean;
			try {
				ok = cond.evaluate(ctx);
			} finally {
				if (DEV) accessCheck.leave();
			}
			if (!ok) return false;
		}
		return true;
	}

	private _buildPlan(phase: PhaseNode): PhasePlan {
		const sorted = sortSystems(
			phase.nodes,
			phase.name,
			this._orderingBySet,
			this._phaseBySystem,
			this._removed,
			this._onWarn
		);
		const slots = new Int32Array(sorted.length);
		for (let i = 0; i < sorted.length; i++) slots[i] = this._assignLastRunSlot(sorted[i]);
		const plan: PhasePlan = { sorted, slots, setMembers: membersBySet(phase.nodes) };
		phase.plan = plan;
		return plan;
	}
}
