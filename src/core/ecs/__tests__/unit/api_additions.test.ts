/**
 * Total probes, query singletons, run-condition combinators and dispose:
 *  - total `has*` probes + `tryGetField` (dead or missing → undefined, no throw)
 *  - `Query.firstEntity` and `Query.singleEntity`
 *  - host-side `ecs.refRead` parity with `ctx.refRead`
 *  - run-condition combinators `runIfNot`, `runIfAll` and `runIfAny`
 *  - `ObserverHandle[Symbol.dispose]` (`using` support).
 */

import { describe, expect, it, vi } from "vitest";
import { ECS } from "../../ecs";
import { ECS_ERROR, isEcsError } from "../../utils/error";
import {
	runIfNot,
	runIfAll,
	runIfAny,
	runEveryNTicks,
	type ConditionContext
} from "../../run_condition";
import { SCHEDULE } from "../../phase";
import { openAccess } from "../test_helpers";
import { relations } from "../../../../plugins/relations";
import { observers } from "../../../../plugins/observers";

function staleOf(e: number): never {
	return (e + (1 << 20)) as never; // same index, bumped generation, dead
}

describe("total has* + tryGetField", () => {
	it("hasComponent, hasSparse and hasRelation return false for a dead entity", () => {
		const world = ECS.create({ plugins: [relations(), observers()] });
		const Pos = world.registerComponent({ x: "f64" });
		const Tag = world.registerComponent({ v: "f64" }, { storage: "sparse" });
		const R = world.relations.register();
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 1 });
		world.addComponent(e, Tag, { v: 2 });
		const stale = staleOf(e as number);
		expect(world.hasComponent(stale, Pos)).toBe(false);
		expect(world.hasSparse(stale, Tag)).toBe(false);
		expect(world.relations.has(stale, R)).toBe(false);
	});

	it("tryGetField: value when held, undefined for missing component or dead id", () => {
		const world = ECS.create({ plugins: [relations(), observers()] });
		const Pos = world.registerComponent({ x: "f64" });
		const Vel = world.registerComponent({ vx: "f64" });
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 42 });
		expect(world.tryGetField(e, Pos, "x")).toBe(42);
		expect(world.tryGetField(e, Vel, "vx")).toBeUndefined();
		expect(world.tryGetField(staleOf(e as number), Pos, "x")).toBeUndefined();
	});

	it("ctx.tryGetField mirrors the host total read inside a system", () => {
		const world = ECS.create({ plugins: [relations(), observers()] });
		const Pos = world.registerComponent({ x: "f64" });
		const Vel = world.registerComponent({ vx: "f64" });
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 42 });

		const seen: (number | undefined)[] = [];
		const sys = world.registerSystem({
			reads: [Pos, Vel],
			writes: [],
			fn(ctx) {
				seen.push(ctx.tryGetField(e, Pos, "x"));
				seen.push(ctx.tryGetField(e, Vel, "vx"));
				seen.push(ctx.tryGetField(staleOf(e as number), Pos, "x"));
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		world.update(0);

		expect(seen).toEqual([42, undefined, undefined]);
	});
});

describe("Query.firstEntity and singleEntity", () => {
	it("firstEntity: undefined on no match, an entity on match", () => {
		const world = ECS.create({ plugins: [relations(), observers()] });
		const Pos = world.registerComponent({ x: "f64" });
		const q = world.query(Pos);
		expect(q.firstEntity()).toBeUndefined();
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 1 });
		expect(q.firstEntity()).toBe(e);
	});

	it("singleEntity: returns the singleton, throws on 0 and on >1", () => {
		const world = ECS.create({ plugins: [relations(), observers()] });
		const Pos = world.registerComponent({ x: "f64" });
		const q = world.query(Pos);

		let caught: unknown;
		try {
			q.singleEntity();
		} catch (err) {
			caught = err;
		}
		expect(isEcsError(caught)).toBe(true);
		if (isEcsError(caught)) expect(caught.category).toBe(ECS_ERROR.QUERY_NOT_SINGLETON);

		const e = world.spawn();
		world.addComponent(e, Pos, { x: 1 });
		expect(q.singleEntity()).toBe(e);

		const e2 = world.spawn();
		world.addComponent(e2, Pos, { x: 2 });
		expect(() => q.singleEntity()).toThrow(/found 2/);
	});

	it("firstEntity honors sparse terms via the walk fallback", () => {
		const world = ECS.create({ plugins: [relations(), observers()] });
		const Pos = world.registerComponent({ x: "f64" });
		const Mark = world.registerComponent({ v: "f64" }, { storage: "sparse" });
		const a = world.spawn();
		world.addComponent(a, Pos, { x: 1 });
		const b = world.spawn();
		world.addComponent(b, Pos, { x: 2 });
		world.addComponent(b, Mark, { v: 1 });
		expect(world.query(Pos).and(Mark).firstEntity()).toBe(b);
	});
});

describe("host refRead", () => {
	it("reads whole-component fields through a readonly ref", () => {
		const world = ECS.create({ plugins: [relations(), observers()] });
		const Pos = world.registerComponent({ x: "f64", y: "f64" });
		const e = world.spawn();
		world.addComponent(e, Pos, { x: 3, y: 4 });
		const ref = world.refRead(Pos, e);
		expect(ref.x).toBe(3);
		expect(ref.y).toBe(4);
	});
});

describe("run-condition combinators", () => {
	const ctx = { ecsTick: 4, loopTick: 4 } as unknown as ConditionContext;
	it("runIfNot, runIfAll and runIfAny evaluate and merge declares", () => {
		const every2 = runEveryNTicks(2); // true at tick 4
		const every3 = runEveryNTicks(3); // false at tick 4
		expect(runIfNot(every3).evaluate(ctx)).toBe(true);
		expect(runIfAll(every2, every3).evaluate(ctx)).toBe(false);
		expect(runIfAny(every2, every3).evaluate(ctx)).toBe(true);
		expect(runIfNot(every3).name).toBe("runIfNot(runEveryNTicks(3))");
		expect(runIfAll(every2, every3).name).toContain("runIfAll(");
	});
});

describe("ObserverHandle Symbol.dispose", () => {
	// contract: OBSERVER-16
	it("using-disposal unregisters the observer (parity with dispose())", () => {
		const world = ECS.create({
			deterministic: true,
			plugins: [relations(), observers()]
		});
		const Tag = world.registerTag();
		let fires = 0;
		const e1 = world.spawn();
		const e2 = world.spawn();
		const sys = world.registerSystem({
			...openAccess([Tag]),
			fn: (ctx) => {
				if (!ctx.hasComponent(e1, Tag)) ctx.commands.add(e1, Tag);
				else if (!ctx.hasComponent(e2, Tag)) ctx.commands.add(e2, Tag);
			}
		});
		world.addSystems(SCHEDULE.UPDATE, sys);
		world.startup();
		{
			using h = world.observe(Tag, { onAdd: () => fires++, access: openAccess([Tag]) });
			void h;
			world.update(1 / 60); // deferred add flushes → onAdd fires
			expect(fires).toBe(1);
		}
		// handle disposed at block exit, e2 gains Tag, observer is gone
		world.update(1 / 60);
		expect(fires).toBe(1);
		expect(world.hasComponent(e2, Tag)).toBe(true);
	});

	// contract: OBSERVER-16
	it("answers to Symbol.for in an engine without Symbol.dispose", async () => {
		const real = Symbol;
		const Old = (name?: string) => real(name);
		for (const key of Object.getOwnPropertyNames(Symbol)) {
			if (key === "dispose" || key in Old) continue;
			Object.defineProperty(Old, key, Object.getOwnPropertyDescriptor(Symbol, key)!);
		}
		vi.resetModules();
		vi.stubGlobal("Symbol", Old);
		try {
			const older = await import("../../../../plugins/observers");
			const world = ECS.create({ plugins: [older.observers()] });
			const Tag = world.registerTag();
			let fires = 0;
			const handle = world.observe(Tag, { onAdd: () => fires++ });
			const dispose = Reflect.get(handle, Symbol.for("Symbol.dispose")) as () => void;
			dispose();
			world.addSystems(
				SCHEDULE.UPDATE,
				world.registerSystem({
					...openAccess([]),
					spawns: [[Tag]],
					fn: (ctx) => void ctx.commands.spawn(Tag)
				})
			);
			world.startup();
			world.update(0);
			expect(world.query(Tag).entityCount).toBe(1);
			expect(fires).toBe(0);
		} finally {
			vi.unstubAllGlobals();
			vi.resetModules();
		}
	});
});
