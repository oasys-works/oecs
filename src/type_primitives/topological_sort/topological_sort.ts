/***
 * topologicalSort. Kahn's algorithm, with a `BinaryHeap` for the nodes that are
 * ready.
 *
 * `schedule.ts` orders the phases with it, and `schedule_plan.ts` the systems.
 ***/

import { BinaryHeap } from "../binary_heap/binary_heap";

/**
 * Topologically sorts `nodes` respecting the dependency edges, breaking ties
 * with the supplied comparator.
 *
 * @param nodes      - All items to sort.
 * @param edges      - Adjacency list: `edges.get(a)` = items that must come after `a`.
 * @param tiebreaker - Comparator for the ready queue (min-heap semantics: lower = higher priority).
 * @param nodeName  - Optional label function for cycle error messages. Defaults to `String(node)`.
 * @returns Sorted array in topological order.
 * @throws {TypeError} If a cycle is detected among the nodes, or a node is in `nodes` twice.
 */
export function topologicalSort<T>(
	nodes: readonly T[],
	edges: Map<T, T[]>,
	tiebreaker: (a: T, b: T) => number,
	nodeName?: (node: T) => string
): T[] {
	const name = nodeName ?? ((n: T) => String(n));

	const inDegree = new Map<T, number>();
	for (let i = 0; i < nodes.length; i++) {
		inDegree.set(nodes[i], 0);
		if (inDegree.size === i)
			throw new TypeError(`topologicalSort: ${name(nodes[i])} is in nodes twice`);
	}

	for (const [node, successors] of edges) {
		// contract: PRIMITIVE-7
		if (!inDegree.has(node)) continue;
		for (let i = 0; i < successors.length; i++) {
			const s = successors[i];
			// contract: PRIMITIVE-7
			if (inDegree.has(s)) {
				inDegree.set(s, inDegree.get(s)! + 1);
			}
		}
	}

	const ready = new BinaryHeap<T>(tiebreaker);
	for (let i = 0; i < nodes.length; i++) {
		if (inDegree.get(nodes[i]) === 0) {
			ready.push(nodes[i]);
		}
	}

	const result: T[] = [];

	while (ready.size > 0) {
		const node = ready.pop()!;
		result.push(node);

		const successors = edges.get(node);
		if (successors !== undefined) {
			for (let i = 0; i < successors.length; i++) {
				const s = successors[i];
				// contract: PRIMITIVE-7
				if (!inDegree.has(s)) continue;
				const deg = inDegree.get(s)! - 1;
				inDegree.set(s, deg);
				if (deg === 0) {
					ready.push(s);
				}
			}
		}
	}

	if (result.length !== nodes.length) {
		const remaining: string[] = [];
		for (const [node, deg] of inDegree) {
			if (deg > 0) remaining.push(name(node));
		}
		throw new TypeError(
			`Cycle detected in topological sort. Nodes still pending: ${remaining.join(", ")}`
		);
	}

	return result;
}
