/** SAFE-141 and SAFE-142: a list that the caller changes after the call changes nothing in the world. */

import { describe, expect, it } from "vitest";
import { ECS, ECSError, SCHEDULE, systemSet } from "../../../../index";
import type {
	BackendSystemHandle,
	ComponentDef,
	EntityID,
	RunCondition,
	SystemContext,
	SystemEntry,
	SystemSet
} from "../../../../index";
import { observers } from "../../../../plugins/observers";
import { DEV } from "../../../../dev_flag";

const { UPDATE } = SCHEDULE;
const never: RunCondition = { name: "never", evaluate: () => false };
const always: RunCondition = { name: "always", evaluate: () => true };

function build() {
	const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [observers()] });
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ x: "i32" }, { name: "Q" });
	return { ecs, P, Q, e: ecs.spawnBundle(P({ x: 0 }), Q({ x: 0 })) };
}

/** How often a system runs in one update, after `change` ran on the entry's lists. */
function runs(entry: Omit<SystemEntry, "system">, change: () => void, off?: SystemSet) {
	const { ecs } = build();
	let count = 0;
	if (off !== undefined) ecs.configureSet(off, { runIf: never });
	const system = ecs.registerSystem({ reads: [], writes: [], fn: () => void count++ });
	ecs.addSystems(UPDATE, { system, ...entry });
	change();
	ecs.startup();
	ecs.update(1);
	return count;
}

describe("SAFE-141 the lists of an addSystems entry", () => {
	it("control: a condition and a set in the list at the call hold", () => {
		const off = systemSet("off");
		expect(runs({ runIf: [always] }, () => {})).toBe(1);
		expect(runs({ runIf: [always, never] }, () => {})).toBe(0);
		expect(runs({ set: [off] }, () => {}, off)).toBe(0);
	});

	// contract: SYSTEM-11
	it.each([0, 1])("a condition pushed to a list of %i later does nothing", (length) => {
		const runIf = Array<RunCondition>(length).fill(always);
		expect(runs({ runIf }, () => void runIf.push(never))).toBe(1);
	});

	it("a condition taken out later still holds", () => {
		const runIf = [never];
		expect(runs({ runIf }, () => void runIf.pop())).toBe(0);
	});

	it.each([0, 1])("a set pushed to a list of %i later does nothing", (length) => {
		const off = systemSet("off");
		const set = Array<SystemSet>(length).fill(systemSet("on"));
		expect(runs({ set }, () => void set.push(off), off)).toBe(1);
	});

	it("a set taken out later still holds", () => {
		const off = systemSet("off");
		const set = [off];
		expect(runs({ set }, () => void set.pop(), off)).toBe(0);
	});
});

describe("SAFE-142 the access lists of a system and an observer", () => {
	it.each(["control: no change", "another component in the list"])(
		"a backend pass reports its own writes, %s",
		(name) => {
			const { ecs, P, Q } = build();
			const writes: ComponentDef<any>[] = [P];
			const handle = 1 as unknown as BackendSystemHandle;
			ecs.attachBackend({ setLayout() {}, run() {} });
			ecs.addSystems(UPDATE, ecs.registerSystem({ reads: [], writes, backendHandle: handle }));
			const heard: string[] = [];
			let on = false;
			ecs.observe(P, { onSet: () => void (on && heard.push("P")) });
			ecs.observe(Q, { onSet: () => void (on && heard.push("Q")) });
			if (!name.startsWith("control")) writes[0] = Q;
			ecs.startup();
			ecs.update(1);
			on = true;
			ecs.update(1);
			expect(heard).toEqual(["P"]);
		}
	);

	const refusal = (call: () => void): unknown => {
		try {
			call();
		} catch (error) {
			return (error as ECSError).category;
		}
		return null;
	};

	/** What a body gets for a write of P and of Q, when only P was declared at the call. */
	const outcomes = (e: EntityID, P: ComponentDef<any>, Q: ComponentDef<any>) => {
		const got: unknown[] = [];
		const body = (ctx: SystemContext) => {
			if (got.length > 0) return;
			for (const def of [P, Q])
				got.push(refusal(() => ctx.setField(e, def as never, "x", 1 as never)));
		};
		return { got, body };
	};

	// contract: SYSTEM-11
	it.runIf(DEV)("the access check of a system keeps what was declared", () => {
		const { ecs, P, Q, e } = build();
		const { got, body } = outcomes(e, P, Q);
		const writes: ComponentDef<any>[] = [P];
		ecs.addSystems(UPDATE, ecs.registerSystem({ reads: [], writes, fn: body }));
		writes[0] = Q;
		ecs.startup();
		ecs.update(1);
		expect(got).toEqual([null, "ACCESS_UNDECLARED"]);
	});

	// contract: OBSERVER-11
	it.runIf(DEV)("the access check of an observer keeps what was declared", () => {
		const { ecs, P, Q, e } = build();
		const { got, body } = outcomes(e, P, Q);
		const writes: ComponentDef<any>[] = [P];
		ecs.observe(P, {
			granularity: "entity",
			access: { writes },
			onSet: (_id, ctx) => body(ctx)
		});
		writes[0] = Q;
		ecs.startup();
		ecs.setField(e, P, "x", 5);
		ecs.update(1);
		expect(got).toEqual([null, "ACCESS_UNDECLARED"]);
	});

	// contract: SYSTEM-11
	it.runIf(DEV)("the transitions of a system keep what was declared", () => {
		const { ecs, P, Q } = build();
		const step = { whenHas: [P], add: [Q], remove: [P] };
		const got: unknown[] = [];
		const e = ecs.spawnBundle(P({ x: 1 }));
		ecs.addSystems(
			UPDATE,
			ecs.registerSystem({
				reads: [],
				writes: [],
				transitions: [step],
				fn: (ctx) =>
					void got.push(
						refusal(() => void ctx.commands.add(e, Q, { x: 1 })),
						refusal(() => void ctx.commands.remove(e, P))
					)
			})
		);
		for (const list of [step.whenHas, step.add, step.remove]) list.length = 0;
		ecs.startup();
		ecs.update(1);
		expect(got).toEqual([null, null]);
		expect(ecs.hasComponent(e, Q)).toBe(true);
	});

	it.runIf(DEV)("the archetypes that a system spawns keep what was declared", () => {
		const { ecs, P, Q } = build();
		const spawns: ComponentDef<any>[][] = [[P]];
		const got: unknown[] = [];
		ecs.addSystems(
			UPDATE,
			ecs.registerSystem({
				reads: [],
				writes: [],
				spawns,
				fn: (ctx) => void got.push(refusal(() => void ctx.commands.spawn(P({ x: 1 }))))
			})
		);
		spawns[0][0] = Q;
		ecs.startup();
		ecs.update(1);
		expect(got).toEqual([null]);
	});
});
