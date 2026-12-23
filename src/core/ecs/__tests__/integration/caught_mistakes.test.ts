// Mistakes that a development build reports, and that once passed without a sign.

import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { SCHEDULE } from "../../phase";
import type { EntityID } from "../../entity";
import type { SystemConfig } from "../../system";
import type { SystemContext } from "../../system_context";
import { systemSet } from "../../system_set";
import { ECSError, ECS_ERROR } from "../../utils/error";
import { relations } from "../../../../plugins/relations";

function build() {
	const ecs = ECS.create({ plugins: [relations()] });
	const P = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ v: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	const M = ecs.relations.register({ multi: true });
	const spawn = (x: number): EntityID => ecs.spawnBundle(P({ x, y: x }));
	const system = (config: Partial<SystemConfig>) =>
		ecs.registerSystem({ reads: [], writes: [], exclusive: true, ...config } as SystemConfig);
	const inSystem = (fn: (ctx: SystemContext) => void): void => {
		ecs.addSystems(SCHEDULE.UPDATE, system({ fn }));
		ecs.startup();
		ecs.update(0);
	};
	return { ecs, P, Q, S, M, spawn, system, inSystem };
}

function category(fn: () => unknown): ECS_ERROR | "no error" {
	try {
		fn();
	} catch (e) {
		if (e instanceof ECSError) return e.category;
		throw e;
	}
	return "no error";
}

describe("changed().forEachArchetype", () => {
	it.each([false, true])("refuses a term it cannot apply, includeDisabled %s", (disabled) => {
		const { ecs, P, S, M, spawn } = build();
		spawn(1);
		const all = disabled ? ecs.query(P).includeDisabled() : ecs.query(P);
		for (const q of [all.not(S), all.andRelation(M), all.notRelation(M)]) {
			expect(category(() => q.changed(P).forEachArchetype(() => {}))).toBe(
				ECS_ERROR.SPARSE_QUERY_DENSE_PATH
			);
		}
	});
});

describe("a ref or a cursor after its entity left the row", () => {
	it("throws when the entity moved to another archetype", () => {
		const { P, Q, spawn, inSystem } = build();
		const [, b, c] = [spawn(1), spawn(2), spawn(3)];
		inSystem((ctx) => {
			const held = [ctx.ref(P, b), ctx.refRead(P, b), ctx.cursor(P).at(b)];
			ctx.commands.add(b, Q({ v: 1 }));
			ctx.flush();
			for (const r of held) {
				expect(category(() => r.x)).toBe(ECS_ERROR.REF_STALE);
				expect(category(() => ((r as { x: number }).x = 5))).toBe(ECS_ERROR.REF_STALE);
			}
			expect(ctx.refRead(P, c).x).toBe(3);
			expect(ctx.refRead(P, b).x).toBe(2);
		});
	});

	it("throws when the entity died and another took its row", () => {
		const { ecs, P, spawn } = build();
		const a = spawn(1);
		spawn(2);
		const r = ecs.refRead(P, a);
		ecs.despawn(a);
		expect(category(() => r.x)).toBe(ECS_ERROR.REF_STALE);
	});

	it("throws when the entity died and the slot was reused", () => {
		const { ecs, P, spawn } = build();
		const a = spawn(1);
		const r = ecs.refRead(P, a);
		ecs.despawn(a);
		spawn(2);
		expect(category(() => r.x)).toBe(ECS_ERROR.REF_STALE);
	});

	it("throws when another despawn moved the entity to a new row", () => {
		const { ecs, P, spawn } = build();
		const a = spawn(1);
		const b = spawn(2);
		const r = ecs.refRead(P, b);
		ecs.despawn(a);
		expect(category(() => r.x)).toBe(ECS_ERROR.REF_STALE);
	});

	it("keeps working while the entity stays, across a grow", () => {
		const { ecs, P, spawn } = build();
		const a = spawn(1);
		const r = ecs.refRead(P, a);
		const c = ecs.cursor(P).at(a);
		for (let i = 0; i < 5000; i++) spawn(i);
		c.x = 7;
		expect([r.x, c.x]).toEqual([7, 7]);
	});

	it("a cursor works again after at()", () => {
		const { ecs, P, Q, spawn } = build();
		const a = spawn(1);
		spawn(2);
		const c = ecs.cursor(P).at(a);
		ecs.addComponent(a, Q, { v: 1 });
		expect(category(() => c.x)).toBe(ECS_ERROR.REF_STALE);
		expect(c.at(a).x).toBe(1);
	});
});

describe("ordering against a backend system with no fn", () => {
	it.each(["after", "before"] as const)("%s applies", (direction) => {
		const { ecs, system } = build();
		const log: string[] = [];
		ecs.attachBackend({ run: () => void log.push("backend"), setLayout: () => {} });
		const backend = system({ backendHandle: 1 as never });
		const user = system({ fn: () => void log.push("user") });
		const entries =
			direction === "after"
				? [{ system: user, ordering: { after: [backend] } }, backend]
				: [backend, { system: user, ordering: { before: [backend] } }];
		ecs.addSystems(SCHEDULE.UPDATE, ...entries);
		ecs.startup();
		ecs.update(0);
		expect(log).toEqual(direction === "after" ? ["backend", "user"] : ["user", "backend"]);
	});

	it("a set still orders its members", () => {
		const { ecs, system } = build();
		const log: string[] = [];
		const set = systemSet("s");
		const first = system({ fn: () => void log.push("first") });
		const last = system({ fn: () => void log.push("last") });
		ecs.addSystems(
			SCHEDULE.UPDATE,
			{ system: last, ordering: { after: [set] } },
			{ system: first, set }
		);
		ecs.startup();
		ecs.update(0);
		expect(log).toEqual(["first", "last"]);
	});
});

describe("life cycle", () => {
	it("a second startup() throws, and runs nothing", () => {
		const { ecs, system } = build();
		let runs = 0;
		ecs.addSystems(SCHEDULE.STARTUP, system({ fn: () => void runs++ }));
		ecs.startup();
		expect(category(() => ecs.startup())).toBe(ECS_ERROR.STARTUP_REPEATED);
		expect(runs).toBe(1);
	});

	it("startup() can run again after it threw", () => {
		const { ecs, system } = build();
		let fail = true;
		ecs.addSystems(
			SCHEDULE.STARTUP,
			system({
				fn: () => {
					if (fail) throw new RangeError("once");
				}
			})
		);
		expect(() => ecs.startup()).toThrow(RangeError);
		fail = false;
		expect(category(() => ecs.startup())).toBe("no error");
	});

	it.each(["a startup system", "onAdded"])("update() that would skip %s throws", (work) => {
		const { ecs, system } = build();
		if (work === "onAdded") system({ fn: () => {}, onAdded: () => {} });
		else ecs.addSystems(SCHEDULE.POST_STARTUP, system({ fn: () => {} }));
		expect(category(() => ecs.update(0))).toBe(ECS_ERROR.STARTUP_SKIPPED);
		ecs.startup();
		expect(category(() => ecs.update(0))).toBe("no error");
	});

	it("update() with no startup work needs no startup()", () => {
		const { ecs, system } = build();
		ecs.addSystems(SCHEDULE.UPDATE, system({ fn: () => {} }));
		expect(category(() => ecs.update(0))).toBe("no error");
	});

	it("a disposed world refuses work, and a second dispose() does nothing", () => {
		const { ecs, P, spawn, system } = build();
		const e = spawn(1);
		let removed = 0;
		system({ fn: () => {}, onRemoved: () => void removed++ });
		ecs.startup();
		ecs.dispose();
		ecs.dispose();
		expect(removed).toBe(1);
		for (const use of [
			() => ecs.update(0),
			() => ecs.startup(),
			() => ecs.spawn(),
			() => spawn(2),
			() => ecs.despawn(e),
			() => system({ fn: () => {} })
		]) {
			expect(category(use)).toBe(ECS_ERROR.WORLD_DISPOSED);
		}
		expect(ecs.getField(e, P, "x")).toBe(1);
	});

	it("removeSystem refuses a system that this world does not hold", () => {
		const { ecs, system } = build();
		let removed = 0;
		const s = system({ fn: () => {}, onRemoved: () => void removed++ });
		expect(category(() => build().ecs.removeSystem(s))).toBe(ECS_ERROR.SYSTEM_NOT_REGISTERED);
		expect(removed).toBe(0);
		ecs.removeSystem(s);
		expect(category(() => ecs.removeSystem(s))).toBe(ECS_ERROR.SYSTEM_NOT_REGISTERED);
		expect(removed).toBe(1);
	});
});
