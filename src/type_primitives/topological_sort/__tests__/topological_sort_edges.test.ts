import { describe, expect, it } from "vitest";
import { topologicalSort } from "../topological_sort";

const byName = (a: string, b: string) => (a < b ? -1 : 1);
const sort = (nodes: string[], edges: [string, string[]][]) =>
	topologicalSort(nodes, new Map(edges), byName);

describe("SAFE-89 topologicalSort", () => {
	// contract: PRIMITIVE-7
	it("ignores an edge from a node that isn't in the list", () => {
		expect(sort(["b", "a"], [["z", ["b"]]])).toEqual(["a", "b"]);
		expect(
			sort(
				["a", "b"],
				[
					["z", ["a", "b"]],
					["b", ["a"]]
				]
			)
		).toEqual(["b", "a"]);
	});

	// contract: PRIMITIVE-7
	it("control: ignores an edge to a node that isn't in the list", () => {
		expect(sort(["b", "a"], [["b", ["z", "a"]]])).toEqual(["b", "a"]);
	});

	// contract: PRIMITIVE-7
	it("ignores a path that runs through a node that isn't in the list", () => {
		const path: [string, string[]][] = [
			["b", ["z"]],
			["z", ["a"]]
		];
		expect(sort(["a", "b"], path)).toEqual(["a", "b"]);
	});

	it("refuses a repeated node and names it", () => {
		for (const nodes of [
			["a", "b", "b"],
			["b", "a", "b"],
			["b", "b"]
		]) {
			expect(() => sort(nodes, [])).toThrow(TypeError);
			expect(() => sort(nodes, [["a", ["b"]]])).toThrow(/topologicalSort: b is in nodes twice/);
		}
		const node = { label: "physics" };
		expect(() =>
			topologicalSort(
				[node, node],
				new Map(),
				() => 0,
				(n) => n.label
			)
		).toThrow(/physics is in nodes twice/);
	});

	const cycle: [string, string[]][] = [
		["a", ["b"]],
		["b", ["a"]]
	];
	const reported = new TypeError("Cycle detected in topological sort. Nodes still pending: a, b");

	it("control: reports a real cycle", () => {
		expect(() => sort(["a", "b", "c"], cycle)).toThrow(reported);
	});

	it("names only the nodes of a cycle beside an edge from an unknown node", () => {
		expect(() => sort(["a", "b", "c"], [["z", ["c"]], ...cycle])).toThrow(reported);
	});
});
