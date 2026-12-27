/***
 * The plan of a phase. Sorts the systems of one phase, with their sets, into the
 * arrays that a run walks.
 *
 * `schedule.ts` owns the phases and the plans, and builds a plan here after its
 * systems or their order changed. `sorted[i]` and `slots[i]` of a plan describe
 * one system: the system itself, and the place of its last run.
 ***/

import { topologicalSort } from "../../type_primitives";
import { isSystemSet } from "./system_set";
import type { SystemOrderingTarget, SystemSet } from "./system_set";
import type { SystemDescriptor } from "./system";
import type { RunCondition } from "./run_condition";
import { ECS_ERROR, ECSError } from "./utils/error";
import { DEV } from "../../dev_flag";

export interface PhasePlan {
	readonly sorted: (SystemDescriptor | undefined)[];
	readonly slots: Int32Array;
	readonly setMembers: ReadonlyMap<SystemSet, SetMembers>;
	readonly routed: boolean;
}

export interface SystemNode {
	descriptor: SystemDescriptor;
	insertionOrder: number;
	before: Set<SystemOrderingTarget>;
	after: Set<SystemOrderingTarget>;
	conditions: readonly RunCondition[];
	sets: readonly SystemSet[];
	seen: number[];
	looks: number[];
	hookWaits: boolean;
}

export interface SetMembers {
	readonly nodes: SystemNode[];
	readonly at: number[];
	readonly ticks: number[];
	run: number;
}

export interface SetOrdering {
	before: Set<SystemOrderingTarget>;
	after: Set<SystemOrderingTarget>;
}

export function membersBySet(nodes: readonly SystemNode[]): Map<SystemSet, SetMembers> {
	const bySet = new Map<SystemSet, SetMembers>();
	for (const node of nodes)
		for (let s = 0; s < node.sets.length; s++) {
			let members = bySet.get(node.sets[s]);
			if (members === undefined)
				bySet.set(node.sets[s], (members = { nodes: [], at: [], ticks: [], run: 0 }));
			members.nodes.push(node);
			members.at.push(s);
			members.ticks.push(-1);
		}
	return bySet;
}

// contract: SYSTEM-1
export function sortSystems(
	nodes: SystemNode[],
	phase: string,
	orderingBySet: ReadonlyMap<SystemSet, SetOrdering>,
	scheduledSystems: ReadonlyMap<SystemDescriptor, unknown>,
	removed: WeakMap<SystemDescriptor, number> | null,
	onWarn: (message: string) => void
): SystemDescriptor[] {
	if (nodes.length === 0) return [];

	const descriptors: SystemDescriptor[] = [];
	const insertionOrder = new Map<SystemDescriptor, number>();
	const nodeSet = new Set<SystemDescriptor>();
	const setMembers = new Map<SystemSet, SystemDescriptor[]>();

	for (const node of nodes) {
		descriptors.push(node.descriptor);
		insertionOrder.set(node.descriptor, node.insertionOrder);
		nodeSet.add(node.descriptor);
		for (let s = 0; s < node.sets.length; s++) {
			const set = node.sets[s];
			let members = setMembers.get(set);
			if (members === undefined) {
				members = [];
				setMembers.set(set, members);
			}
			members.push(node.descriptor);
		}
	}

	const edges = new Map<SystemDescriptor, SystemDescriptor[]>();
	for (const node of nodes) {
		edges.set(node.descriptor, []);
	}

	const newest = DEV ? Math.max(...insertionOrder.values()) : 0;

	for (const node of nodes) {
		resolveEdges(
			node.descriptor,
			node.before,
			"before",
			nodeSet,
			newest,
			setMembers,
			edges,
			phase,
			scheduledSystems,
			removed,
			onWarn
		);
		resolveEdges(
			node.descriptor,
			node.after,
			"after",
			nodeSet,
			newest,
			setMembers,
			edges,
			phase,
			scheduledSystems,
			removed,
			onWarn
		);
		for (let s = 0; s < node.sets.length; s++) {
			const ord = orderingBySet.get(node.sets[s]);
			if (ord === undefined) continue;
			// contract: SYSTEM-2
			if (ord.before.has(node.descriptor)) throw ownMemberError(node, s, "before", phase);
			if (ord.after.has(node.descriptor)) throw ownMemberError(node, s, "after", phase);
			resolveEdges(
				node.descriptor,
				ord.before,
				"before",
				nodeSet,
				newest,
				setMembers,
				edges,
				phase,
				scheduledSystems,
				removed,
				onWarn
			);
			resolveEdges(
				node.descriptor,
				ord.after,
				"after",
				nodeSet,
				newest,
				setMembers,
				edges,
				phase,
				scheduledSystems,
				removed,
				onWarn
			);
		}
	}

	const tiebreaker = (a: SystemDescriptor, b: SystemDescriptor) =>
		insertionOrder.get(a)! - insertionOrder.get(b)!;

	try {
		return topologicalSort(descriptors, edges, tiebreaker, nameOf);
	} catch (err) {
		if (err instanceof TypeError) {
			throw new ECSError(
				ECS_ERROR.CIRCULAR_SYSTEM_DEPENDENCY,
				`Circular system dependency detected in ${phase}: ${err.message}`
			);
		}
		throw err;
	}
}

// contract: SYSTEM-2, SYSTEM-3
function resolveEdges(
	source: SystemDescriptor,
	targets: Set<SystemOrderingTarget>,
	direction: "before" | "after",
	nodeSet: Set<SystemDescriptor>,
	newest: number,
	setMembers: Map<SystemSet, SystemDescriptor[]>,
	edges: Map<SystemDescriptor, SystemDescriptor[]>,
	phase: string,
	scheduledSystems: ReadonlyMap<SystemDescriptor, unknown>,
	removed: WeakMap<SystemDescriptor, number> | null,
	onWarn: (message: string) => void
): void {
	for (const target of targets) {
		if (isSystemSet(target)) {
			const members = setMembers.get(target);
			if (members === undefined) continue;
			for (let i = 0; i < members.length; i++) {
				const member = members[i];
				if (member === source) continue;
				addDirectedEdge(source, member, direction, edges);
			}
			continue;
		}
		if (!nodeSet.has(target)) {
			if (DEV) {
				const removedAt = removed!.get(target);
				if (removedAt !== undefined) {
					if (newest < removedAt) continue;
					warnRemovedTarget(source, target, direction, phase, onWarn);
					targets.delete(target);
				} else warnDroppedEdge(source, target, direction, phase, scheduledSystems, onWarn);
			}
			continue;
		}
		addDirectedEdge(source, target, direction, edges);
	}
}

function ownMemberError(
	{ descriptor, sets }: SystemNode,
	s: number,
	direction: "before" | "after",
	phase: string
): ECSError {
	const [set, member] = [sets[s].name, nameOf(descriptor)];
	return new ECSError(
		ECS_ERROR.CIRCULAR_SYSTEM_DEPENDENCY,
		`Circular system dependency detected in ${phase}: set \`${set}\` runs ${direction} \`${member}\`, ` +
			`and \`${member}\` is in that set. Order the set against a system outside of it. To order ` +
			`systems inside a set, use \`ordering\` of addSystems.`
	);
}

const nameOf = (d: SystemDescriptor): string => d.name ?? `system_${d.id}`;

function warnRemovedTarget(
	source: SystemDescriptor,
	target: SystemDescriptor,
	direction: "before" | "after",
	phase: string,
	onWarn: (message: string) => void
): void {
	onWarn(
		`Schedule[${phase}]: \`${nameOf(source)}\` asks to run ${direction} \`${nameOf(target)}\`, and ` +
			`\`${nameOf(target)}\` was removed, so that order has no effect. A system that takes its place ` +
			`is a new system, and it doesn't take over the order. To keep an order when you replace a ` +
			`system, name a systemSet in it, and add each replacement with that set.`
	);
}

function addDirectedEdge(
	source: SystemDescriptor,
	target: SystemDescriptor,
	direction: "before" | "after",
	edges: Map<SystemDescriptor, SystemDescriptor[]>
): void {
	if (direction === "before") {
		edges.get(source)!.push(target);
	} else {
		edges.get(target)!.push(source);
	}
}

function warnDroppedEdge(
	source: SystemDescriptor,
	target: SystemDescriptor,
	relation: "before" | "after",
	phase: string,
	scheduledSystems: ReadonlyMap<SystemDescriptor, unknown>,
	onWarn: (message: string) => void
): void {
	// contract: SYSTEM-3
	if (scheduledSystems.has(target)) return;

	onWarn(
		`Schedule[${phase}]: \`${nameOf(source)}\` declares \`${relation}\` ordering against ` +
			`\`${nameOf(target)}\`, which is not registered in any phase, the constraint is ignored. ` +
			`Check for a typo or a missing addSystems() call.`
	);
}
