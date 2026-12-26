/** A run condition declares the relations it reads, as a system does. */
import { describe, expect, it } from "vitest";
import {
	ANY_RELATION,
	ECS_ERROR,
	runIfAll,
	runIfAny,
	runIfNot,
	type RunCondition
} from "../../../../index";
import { DEV } from "../../../../dev_flag";
import { PHASE, smallWorld, type SmallWorld } from "../fixtures/small_world";

function world() {
	const w = smallWorld();
	const Likes = w.ecs.relations.register();
	const Hates = w.ecs.relations.register({ multi: true });
	const b = w.ecs.spawnBundle(w.P({ x: 2 }));
	w.ecs.relations.add(w.ecs.spawnBundle(w.P({ x: 1 })), Likes, b);
	return { ...w, Likes, Hates, b };
}
type World = ReturnType<typeof world>;

/** What a system with `gate` does in an update: it runs, it waits, or it throws. */
function verdict(w: SmallWorld, gate: RunCondition): string {
	let ran = 0;
	w.on(PHASE.UPDATE, () => void ran++, { runIf: gate });
	w.ecs.startup();
	try {
		w.ecs.update(0);
	} catch (error) {
		return (error as { category: string }).category;
	}
	return ran === 1 ? "runs" : "waits";
}

const REFUSED = DEV ? ECS_ERROR.ACCESS_UNDECLARED : "runs";

const reads: [string, (w: World) => boolean, (w: World) => readonly unknown[]][] = [
	[
		"a query of the relation",
		({ ecs, P, Likes }) => {
			let n = 0;
			ecs
				.query(P)
				.andRelation(Likes)
				.forEachEntity(() => void n++);
			return n > 0;
		},
		(w) => [w.Likes]
	],
	[
		"forEachRelatedTo",
		({ ecs, P, b }) => {
			let n = 0;
			ecs.query(P).forEachRelatedTo(b, () => void n++);
			return n > 0;
		},
		() => [ANY_RELATION]
	]
];

describe("relationReads of a run condition", () => {
	// contract: ACCESS-15
	it.each(reads)("lets it use %s", (name, evaluate, declared) => {
		const w = world();
		const relationReads = declared(w) as RunCondition["relationReads"];
		expect(verdict(w, { name, relationReads, evaluate: () => evaluate(w) })).toBe("runs");
	});

	// contract: ACCESS-15
	it.each(reads)("without it, dev refuses %s", (name, evaluate) => {
		const w = world();
		expect(verdict(w, { name, evaluate: () => evaluate(w) })).toBe(REFUSED);
		const other = world();
		const relationReads = [other.Hates];
		expect(verdict(other, { name, relationReads, evaluate: () => evaluate(other) })).toBe(REFUSED);
	});

	// contract: ACCESS-6
	it.each([
		["runIfNot", (c: RunCondition) => runIfNot(runIfNot(c))],
		["runIfAll", (c: RunCondition) => runIfAll({ name: "yes", evaluate: () => true }, c)],
		["runIfAny", (c: RunCondition) => runIfAny({ name: "no", evaluate: () => false }, c)]
	])("is carried over by %s", (_name, wrap) => {
		const w = world();
		const { ecs, P, Likes } = w;
		const gate = {
			name: "likes",
			relationReads: [Likes],
			evaluate: () => {
				let n = 0;
				ecs
					.query(P)
					.andRelation(Likes)
					.forEachEntity(() => void n++);
				return n > 0;
			}
		};
		expect(verdict(w, wrap(gate))).toBe("runs");
	});
});
