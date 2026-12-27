import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import type { OnDeleteTarget } from "../../../core/ecs/relation";
import { relations } from "../index";
import { snapshots } from "../../snapshots";

function build(onDeleteTarget?: OnDeleteTarget) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 64 },
		plugins: [relations(), snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const options = onDeleteTarget === undefined ? {} : { onDeleteTarget };
	const One = ecs.relations.register({ ...options });
	const Many = ecs.relations.register({ multi: true, ...options });
	const [src, other, dead, live] = [1, 2, 3, 4].map((x) => ecs.spawnBundle(P({ x })));
	ecs.relations.add(src, One, dead).add(other, One, live);
	ecs.relations.add(src, Many, dead).add(other, Many, dead).add(other, Many, live);
	ecs.startup();
	return { ecs, P, One, Many, src, other, dead, live };
}

describe("a relation registered with no policy", () => {
	// contract: RELATION-7
	it("drops the link when the target dies", () => {
		const { ecs, One, Many, src, other, dead, live } = build();
		ecs.despawn(dead);
		expect(ecs.relations.targetOf(src, One)).toBeUndefined();
		expect(ecs.relations.has(src, Many)).toBe(false);
		expect(ecs.relations.targetsOf(other, Many)).toEqual([live]);
		expect(ecs.isAlive(src)).toBe(true);
	});
});

describe("a save that holds links to a dead entity", () => {
	const save = () => {
		const old = build("keep");
		old.ecs.despawn(old.dead);
		return { full: old.ecs.snapshots.capture(), sparse: old.ecs.snapshots.captureSparse() };
	};

	// contract: RELATION-9
	it.each(["clear", "delete"] as const)("loads into a %s relation without them", (policy) => {
		const { ecs, One, Many, src, other, dead, live } = build(policy);
		ecs.snapshots.restore(save().full);
		expect(ecs.isAlive(dead)).toBe(false);
		expect([src, other, live].map((e) => ecs.isAlive(e))).toEqual([true, true, true]);
		expect(ecs.relations.targetOf(src, One)).toBeUndefined();
		expect(ecs.relations.targetOf(other, One)).toBe(live);
		expect(ecs.relations.has(src, Many)).toBe(false);
		expect(ecs.relations.targetsOf(other, Many)).toEqual([live]);
		expect(ecs.relations.sourcesOf(dead, Many)).toEqual([]);
		expect(ecs.relations.pairsOf(Many)).toEqual([[other, live]]);
	});

	// contract: RELATION-9
	it("loads into a keep relation with them", () => {
		const { ecs, One, Many, src, other, dead, live } = build("keep");
		ecs.snapshots.restore(save().full);
		expect(ecs.relations.targetOf(src, One)).toBe(dead);
		expect(ecs.relations.targetsOf(other, Many)).toEqual([dead, live]);
	});

	// contract: RELATION-9, RELATION-12
	it("restoreSparse drops them too", () => {
		const { ecs, One, src, dead } = build("clear");
		ecs.despawn(dead);
		ecs.snapshots.restoreSparse(save().sparse);
		expect(ecs.relations.targetOf(src, One)).toBeUndefined();
	});
});
