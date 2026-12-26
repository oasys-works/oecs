/** `onAdded` runs once, right before the first run of a system that a phase holds. */
import { describe, expect, it } from "vitest";
import { systemSet } from "../../../../index";
import { boom, PHASE, smallWorld, STEP, thrownBy } from "../fixtures/small_world";

const never = { name: "never", evaluate: () => false };

function logged() {
	const w = smallWorld();
	const log: string[] = [];
	const add = (name: string, phase: string, more: object = {}) =>
		w.on(phase as never, () => void log.push(name), {
			onAdded: () => void log.push(`+${name}`),
			...more
		});
	return { ...w, log, add };
}

describe("onAdded", () => {
	it("control: runs in startup(), in the order of the systems", () => {
		const { ecs, log, add } = logged();
		add("late", PHASE.POST_UPDATE);
		add("early", PHASE.PRE_UPDATE);
		add("first", PHASE.STARTUP);
		ecs.startup();
		expect(log).toEqual(["+late", "+early", "+first", "first"]);
		ecs.update(0);
		ecs.update(0);
		expect(log.slice(4)).toEqual(["early", "late", "early", "late"]);
	});

	// contract: SYSTEM-16
	it.each([PHASE.PRE_UPDATE, PHASE.POST_UPDATE, PHASE.FIXED_UPDATE])(
		"of a system that is added later runs right before %s starts",
		(phase) => {
			const { ecs, log, add } = logged();
			add("old", phase);
			ecs.startup();
			ecs.update(STEP);
			add("new", phase);
			expect(log).toEqual(["+old", "old"]);
			ecs.update(STEP);
			ecs.update(STEP);
			expect(log.slice(2)).toEqual(["+new", "old", "new", "old", "new"]);
		}
	);

	// contract: SYSTEM-16
	it("lands its commands before the first system of the phase", () => {
		const { ecs, P, on } = smallWorld();
		const seen: number[] = [];
		const count = () => void seen.push(ecs.query(P).entityCount);
		on(PHASE.UPDATE, count);
		ecs.startup();
		for (let i = 0; i < 2; i++)
			on(PHASE.UPDATE, count, { onAdded: (ctx) => void ctx.commands.spawn(P({ x: i })) });
		ecs.update(0);
		expect(seen).toEqual([2, 2, 2]);
	});

	// contract: SYSTEM-16
	it("doesn't run for a system that no phase holds, until one does", () => {
		const { ecs, system } = smallWorld();
		const log: string[] = [];
		const s = system(() => void log.push("run"), { onAdded: () => void log.push("added") });
		ecs.startup();
		ecs.update(0);
		expect(log).toEqual([]);
		ecs.addSystems(PHASE.UPDATE, s);
		ecs.update(0);
		ecs.update(0);
		expect(log).toEqual(["added", "run", "run"]);
	});

	// contract: SYSTEM-16
	it.each(["its own condition", "a set"])("runs also when %s holds the system back", (how) => {
		const { ecs, log, add } = logged();
		ecs.startup();
		const set = systemSet("held");
		ecs.configureSet(set, { runIf: never });
		add("held", PHASE.UPDATE, how === "a set" ? { set } : { runIf: never });
		ecs.update(0);
		ecs.update(0);
		expect(log).toEqual(["+held"]);
	});

	// contract: SYSTEM-16
	it("that throws ends the frame, and runs again next time", () => {
		const { ecs, P, on } = smallWorld();
		let bad = true;
		const log: string[] = [];
		on(PHASE.PRE_UPDATE, () => void log.push("before"));
		on(PHASE.UPDATE, () => void log.push("beside"));
		ecs.startup();
		on(PHASE.UPDATE, () => void log.push("run"), {
			onAdded: (ctx) => {
				log.push("added");
				ctx.commands.spawn(P({ x: 1 }));
				if (bad) boom();
			}
		});
		on(PHASE.UPDATE, () => {}, { onAdded: () => void log.push("other") });
		expect(thrownBy(() => ecs.update(0))).toBe("boom");
		expect([log, ecs.entityCount]).toEqual([["before", "added"], 0]);
		bad = false;
		log.length = 0;
		ecs.update(0);
		ecs.update(0);
		const [retried, next] = [
			["before", "added", "other", "beside", "run"],
			["before", "beside", "run"]
		];
		expect(log).toEqual([...retried, ...next]);
		expect(ecs.entityCount).toBe(1);
	});

	it("that ended before another one threw doesn't run again, and its commands stay", () => {
		const { ecs, P, on } = smallWorld();
		let bad = true;
		let first = 0;
		ecs.startup();
		on(PHASE.UPDATE, () => {}, {
			onAdded: (ctx) => {
				first++;
				ctx.commands.spawn(P({ x: 1 }));
			}
		});
		on(PHASE.UPDATE, () => {}, { onAdded: () => void (bad && boom()) });
		expect(thrownBy(() => ecs.update(0))).toBe("boom");
		bad = false;
		ecs.update(0);
		expect([first, ecs.entityCount]).toEqual([1, 1]);
	});

	// contract: SYSTEM-14
	it("runs again after a frame that transact put back", () => {
		const { ecs, P, on } = smallWorld();
		let bad = true;
		let added = 0;
		on(PHASE.POST_UPDATE, () => void (bad && boom()));
		ecs.startup();
		on(PHASE.UPDATE, () => {}, {
			onAdded: (ctx) => {
				added++;
				ctx.commands.spawn(P({ x: 1 }));
			}
		});
		expect(thrownBy(() => ecs.transact(0))).toBe("boom");
		expect([added, ecs.entityCount]).toEqual([1, 0]);
		bad = false;
		ecs.transact(0);
		ecs.transact(0);
		expect([added, ecs.entityCount]).toEqual([2, 1]);
	});

	// contract: SYSTEM-16
	it("never runs for a system that was removed before", () => {
		const { ecs, log, add } = logged();
		ecs.removeSystem(add("a", PHASE.UPDATE));
		ecs.startup();
		const b = add("b", PHASE.POST_UPDATE);
		add("c", PHASE.UPDATE, { onAdded: () => void ecs.removeSystem(b) });
		ecs.update(0);
		ecs.update(0);
		expect(log).toEqual(["c", "c"]);
	});

	it("never runs for a system that a startup phase takes after startup()", () => {
		const { ecs, log, add } = logged();
		ecs.startup();
		add("a", PHASE.STARTUP);
		ecs.update(0);
		expect(log).toEqual([]);
	});

	// contract: SYSTEM-16
	it("runs for a system that a hook or a startup system adds", () => {
		const { ecs, log, add, on } = logged();
		on(PHASE.UPDATE, () => {}, { onAdded: () => void add("from a hook", PHASE.UPDATE) });
		on(PHASE.STARTUP, () => void add("from startup", PHASE.POST_STARTUP));
		ecs.startup();
		expect(log).toEqual(["+from a hook", "+from startup", "from startup"]);
		on(PHASE.PRE_UPDATE, () => {}, { onAdded: () => void add("same phase", PHASE.PRE_UPDATE) });
		ecs.update(0);
		expect(log.slice(3)).toEqual(["+same phase", "same phase", "from a hook"]);
	});

	it("runs once when its startup phase throws after it and startup() is called again", () => {
		const { ecs, on } = smallWorld();
		let bad = true;
		let added = 0;
		on(PHASE.PRE_STARTUP, () => {
			if (added > 0) return;
			on(PHASE.STARTUP, () => void (bad && boom()), { onAdded: () => void added++ });
		});
		expect(thrownBy(() => ecs.startup())).toBe("boom");
		bad = false;
		ecs.startup();
		expect(added).toBe(1);
	});
});
