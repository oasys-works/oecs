/** SAFE-52 and SAFE-53: a removed system does not come back, and dev says what to do instead. */

import { describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, ECSError, SCHEDULE, systemSet } from "../../../../index";
import type { SystemDescriptor, SystemOrdering } from "../../../../index";
import { DEV } from "../../../../dev_flag";

const { UPDATE } = SCHEDULE;

function build() {
	const warnings: string[] = [];
	const ecs = ECS.create({
		memory: { maxBytes: 4 << 20 },
		onWarn: (message) => void warnings.push(message)
	});
	const log: string[] = [];
	const system = (name: string) =>
		ecs.registerSystem({
			name,
			reads: [],
			writes: [],
			fn: () => void log.push(name),
			onRemoved: () => void log.push(`${name} removed`)
		});
	const frame = () => {
		log.length = 0;
		ecs.update(1);
		return log.slice();
	};
	return { ecs, system, frame, log, warnings };
}
type World = ReturnType<typeof build>;

const refusal = (call: () => unknown): ECSError => {
	try {
		call();
	} catch (error) {
		return error as ECSError;
	}
	throw new Error("the call was not refused");
};

describe("SAFE-52 switching a system off and on", () => {
	it("runIf keeps its place in the order, and it can be removed once", () => {
		const { ecs, system, frame, warnings } = build();
		const [move, debug, render] = [system("move"), system("debug"), system("render")];
		let on = true;
		ecs.addSystems(
			UPDATE,
			{ system: render, ordering: { after: [move, debug] } },
			{ system: debug, ordering: { after: [move] }, runIf: { name: "on", evaluate: () => on } },
			move
		);
		ecs.startup();
		for (let i = 0; i < 2; i++) {
			on = true;
			expect(frame()).toEqual(["move", "debug", "render"]);
			on = false;
			expect(frame()).toEqual(["move", "render"]);
		}
		on = true;
		ecs.removeSystem(debug);
		expect(frame()).toEqual(["move", "render"]);
		expect(ecs.systemCount).toBe(2);
		if (DEV)
			expect(refusal(() => ecs.removeSystem(debug)).category).toBe(ECS_ERROR.SYSTEM_NOT_REGISTERED);
		expect(warnings).toEqual([]);
	});

	it("a system that is registered again runs, can be ordered and can be removed", () => {
		const { ecs, system, frame, warnings } = build();
		const render = system("render");
		ecs.addSystems(UPDATE, render);
		ecs.startup();
		for (let i = 0; i < 3; i++) {
			const debug = system("debug");
			ecs.addSystems(UPDATE, { system: debug, ordering: { before: [render] } });
			expect(frame()).toEqual(["debug", "render"]);
			ecs.removeSystem(debug);
			expect(frame()).toEqual(["render"]);
			expect(ecs.systemCount).toBe(1);
		}
		expect(warnings).toEqual([]);
	});
});

describe.runIf(DEV)("SAFE-52 addSystems refuses a removed system", () => {
	it("and changes nothing", () => {
		const { ecs, system, frame, log } = build();
		const [move, debug, render] = [system("move"), system("debug"), system("render")];
		ecs.addSystems(UPDATE, { system: render, ordering: { after: [move] } }, move, debug);
		ecs.startup();
		ecs.removeSystem(debug);
		log.length = 0;
		refusal(() => ecs.addSystems(UPDATE, { system: debug, ordering: { before: [move] } }));
		expect(log).toEqual([]);
		expect(ecs.systemCount).toBe(2);
		expect(frame()).toEqual(["move", "render"]);
	});

	it("and says how to toggle it and how to bring it back", () => {
		const { ecs, system } = build();
		const debug = system("debug");
		ecs.removeSystem(debug);
		const { message } = refusal(() => ecs.addSystems(UPDATE, debug));
		expect(message).toContain("'debug' was removed");
		expect(message).toContain("{ system, runIf }");
		expect(message).toContain("registerSystem");
	});

	it("control: a system of another world gets another message", () => {
		const { message } = refusal(() => build().ecs.addSystems(UPDATE, build().system("debug")));
		expect(message).toContain("another world");
		expect(message).not.toContain("removed");
	});
});

const other = { before: "after", after: "before" } as const;

/** Each one leaves `render` with an order against the removed `old`. */
const leaves: Record<
	string,
	(w: World, old: SystemDescriptor, render: SystemDescriptor, ordering: SystemOrdering) => void
> = {
	"an order from addSystems, then the removal": ({ ecs }, old, render, ordering) => {
		ecs.addSystems(UPDATE, old, { system: render, ordering });
		ecs.removeSystem(old);
	},
	"an order from configureSet, then the removal": ({ ecs }, old, render, ordering) => {
		const drawing = systemSet("drawing");
		ecs.configureSet(drawing, ordering);
		ecs.addSystems(UPDATE, old, { system: render, set: drawing });
		ecs.removeSystem(old);
	},
	"the removal, then an order from addSystems": ({ ecs }, old, render, ordering) => {
		ecs.addSystems(UPDATE, old);
		ecs.removeSystem(old);
		ecs.addSystems(UPDATE, { system: render, ordering });
	},
	"the removal, then an order from configureSet": ({ ecs }, old, render, ordering) => {
		const drawing = systemSet("drawing");
		ecs.addSystems(UPDATE, old);
		ecs.removeSystem(old);
		ecs.configureSet(drawing, ordering);
		ecs.addSystems(UPDATE, { system: render, set: drawing });
	},
	"a system that was removed before it was scheduled": ({ ecs }, old, render, ordering) => {
		ecs.removeSystem(old);
		ecs.addSystems(UPDATE, { system: render, ordering });
	}
};

describe("SAFE-53 an order against a removed system", () => {
	describe.each(Object.keys(leaves))("%s", (name) => {
		it.each(["before", "after"] as const)("%s", (side) => {
			const w = build();
			const [old, render] = [w.system("move"), w.system("render")];
			leaves[name](w, old, render, { [side]: [old] });
			const { ecs, system, frame, warnings } = w;
			ecs.addSystems(UPDATE, system("move"));
			ecs.startup();
			expect(frame()).toEqual(["render", "move"]);
			ecs.addSystems(UPDATE, system("late"));
			frame();
			expect(warnings.length).toBe(DEV ? 1 : 0);
			if (!DEV) return;
			expect(warnings[0]).toContain(`\`render\` asks to run ${side} \`move\``);
			expect(warnings[0]).not.toContain(other[side]);
			expect(warnings[0]).toContain("was removed");
			expect(warnings[0]).toContain("systemSet");
		});
	});

	// contract: SYSTEM-3
	it.each(["addSystems", "configureSet"])("from %s: quiet until a system is added", (from) => {
		const { ecs, system, frame, warnings } = build();
		const [old, render] = [system("move"), system("render")];
		const ordering = { after: [old] };
		const drawing = systemSet("drawing");
		if (from === "configureSet") ecs.configureSet(drawing, ordering);
		const entry = { system: render, set: drawing };
		ecs.addSystems(UPDATE, old, from === "addSystems" ? { ...entry, ordering } : entry);
		ecs.startup();
		frame();
		ecs.removeSystem(old);
		for (let i = 0; i < 3; i++) {
			expect(frame()).toEqual(["render"]);
			// It makes each phase sort again.
			ecs.configureSet(systemSet("other"), { after: [render] });
			const elsewhere = system("elsewhere");
			ecs.addSystems(SCHEDULE.POST_UPDATE, elsewhere);
			ecs.removeSystem(elsewhere);
		}
		expect(warnings).toEqual([]);
		ecs.addSystems(UPDATE, system("move"));
		for (let i = 0; i < 3; i++) {
			expect(frame()).toEqual(["render", "move"]);
			ecs.configureSet(systemSet("other"), { after: [render] });
		}
		expect(warnings.length).toBe(DEV ? 1 : 0);
	});

	it("is named once when the replacement comes in the same step", () => {
		const { ecs, system, frame, warnings } = build();
		const [old, render] = [system("move"), system("render")];
		ecs.addSystems(UPDATE, old, { system: render, ordering: { after: [old] } });
		ecs.startup();
		frame();
		ecs.removeSystem(old).addSystems(UPDATE, system("move"));
		for (let i = 0; i < 3; i++) {
			frame();
			ecs.configureSet(systemSet("other"), { after: [render] });
		}
		expect(warnings.length).toBe(DEV ? 1 : 0);
	});

	it("control: is not named when both are replaced in one step", () => {
		const { ecs, system, frame, warnings } = build();
		const [old, render] = [system("move"), system("render")];
		ecs.addSystems(UPDATE, old, { system: render, ordering: { after: [old] } });
		ecs.startup();
		frame();
		ecs.removeSystem(old).removeSystem(render);
		const next = system("move");
		ecs.addSystems(UPDATE, { system: system("render"), ordering: { after: [next] } }, next);
		expect(frame()).toEqual(["move", "render"]);
		expect(warnings).toEqual([]);
	});

	it("control: an order against a set holds for each system that joins it", () => {
		const { ecs, system, frame, warnings } = build();
		const [moving, render] = [systemSet("moving"), system("render")];
		let move = system("move");
		ecs.addSystems(UPDATE, { system: render, ordering: { after: [moving] } });
		ecs.addSystems(UPDATE, { system: move, set: moving });
		ecs.startup();
		for (let i = 0; i < 3; i++) {
			expect(frame()).toEqual(["move", "render"]);
			ecs.removeSystem(move);
			move = system("move");
			ecs.addSystems(UPDATE, { system: move, set: moving });
		}
		expect(warnings).toEqual([]);
	});

	it.runIf(DEV)("control: a system that was never added keeps its own message", () => {
		const { ecs, system, frame, warnings } = build();
		const move = system("move");
		ecs.addSystems(UPDATE, { system: system("render"), ordering: { after: [move] } });
		ecs.startup();
		frame();
		expect(warnings.length).toBe(1);
		expect(warnings[0]).toContain("missing addSystems()");
		ecs.addSystems(UPDATE, move);
		expect(frame()).toEqual(["move", "render"]);
	});
});
