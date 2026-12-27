/** SAFE-7 and COPY-4: installing, removing and filling the queue of the host. */

import { describe, expect, it } from "vitest";
import {
	ECS,
	HostCommandRecorder,
	SCHEDULE,
	installHostCommands,
	spawnEntry,
	uninstallHostCommands
} from "../../../../index";
import type {
	ComponentDef,
	EntityID,
	HostCommand,
	HostCommandsOptions,
	HostEdit,
	Plugin,
	RelationDef
} from "../../../../index";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";
import { DEV } from "../../../../dev_flag";

function build() {
	const refusing: Plugin<{}> = {
		name: "refusing",
		install(host) {
			host.installRoute({
				plan: (config) => {
					if (config.name?.startsWith("refused:PRE_UPDATE")) throw new Error("no such route");
					return undefined;
				}
			});
			return {};
		}
	};
	const ecs = ECS.create({
		deterministic: true,
		memory: { maxBytes: 4 << 20 },
		plugins: [relations(), snapshots(), refusing]
	});
	const P = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const S = ecs.registerComponent({ n: "i32" }, { name: "S", storage: "sparse" });
	const R = ecs.relations.register();
	return { ecs, P, S, R };
}

/** What an install adds to a world. */
function parts(ecs: ECS) {
	const store = ecs["_store"];
	return {
		systems: ecs.systemCount,
		scheduled: ecs["_schedule"]["_phaseBySystem"].size,
		savers: store["_savers"].length,
		restoreHooks: store["_restoreHooks"].length,
		watches: store.watches.length
	};
}

describe("R5, an installHostCommands that throws changes nothing", () => {
	const { PRE_UPDATE, FIXED_UPDATE, PRE_STARTUP } = SCHEDULE;
	const BAD: Record<string, () => HostCommandsOptions> = {
		"a recorder in the fixed loop": () => ({
			recorder: new HostCommandRecorder(),
			schedules: [PRE_UPDATE, FIXED_UPDATE]
		}),
		"a phase of another world": () => ({
			schedules: [PRE_UPDATE, build().ecs.addPhase("other", { loop: "update" })]
		}),
		"a phase of another world, with a recorder": () => ({
			recorder: new HostCommandRecorder(),
			schedules: [PRE_UPDATE, build().ecs.addPhase("other", { loop: "update" })]
		}),
		"a phase that does not exist": () => ({ schedules: [PRE_UPDATE, "NO_SUCH_PHASE" as never] }),
		"a plugin that refuses the second system": () => ({
			recorder: new HostCommandRecorder(),
			name: "refused",
			schedules: [PRE_STARTUP, PRE_UPDATE]
		})
	};

	// contract: COMMAND-35
	it.each(Object.keys(BAD))("%s", (name) => {
		const { ecs } = build();
		const before = parts(ecs);
		expect(() => installHostCommands(ecs, BAD[name]())).toThrow();
		expect(parts(ecs)).toEqual(before);
	});

	// contract: COMMAND-35
	it("the world records nothing for the recorder of that call", () => {
		const { ecs } = build();
		const recorder = new HostCommandRecorder();
		expect(() => installHostCommands(ecs, { recorder, schedules: [FIXED_UPDATE] })).toThrow();
		ecs.startup();
		ecs.update(0);
		expect(recorder.log().ticks).toEqual([]);
	});

	it("control: a call that does not throw, and its uninstall", () => {
		const { ecs } = build();
		const before = parts(ecs);
		const queue = installHostCommands(ecs, { recorder: new HostCommandRecorder() });
		expect(parts(ecs)).not.toEqual(before);
		expect(uninstallHostCommands(ecs, queue)).toBe(true);
		expect(parts(ecs)).toEqual(before);
	});
});

describe("R6, uninstallHostCommands with another world", () => {
	const OTHERS: Record<string, () => ECS> = {
		"a world of its own": () => build().ecs,
		"a world with a seam": () => {
			const { ecs } = build();
			installHostCommands(ecs);
			return ecs;
		},
		"a disposed world": () => {
			const { ecs } = build();
			ecs.dispose();
			return ecs;
		}
	};

	// contract: COMMAND-36
	it.each(Object.keys(OTHERS))("%s", (name) => {
		const { ecs, P } = build();
		const recorder = new HostCommandRecorder();
		const queue = installHostCommands(ecs, { recorder });
		const before = parts(ecs);
		const other = OTHERS[name]();
		const others = parts(other);
		queue.spawn([spawnEntry(P, { x: 1, y: 2 })]);
		expect(uninstallHostCommands(other, queue)).toBe(false);
		expect(parts(ecs)).toEqual(before);
		expect(parts(other)).toEqual(others);
		expect(queue.pendingCount).toBe(1);
		ecs.startup();
		ecs.update(0);
		expect(ecs.entityCount).toBe(1);
		expect(recorder.log().ticks.length).toBe(1);
		expect(uninstallHostCommands(ecs, queue)).toBe(true);
	});

	it("control: the second uninstall of a world returns false", () => {
		const { ecs } = build();
		const queue = installHostCommands(ecs);
		expect(uninstallHostCommands(ecs, queue)).toBe(true);
		expect(uninstallHostCommands(ecs, queue)).toBe(false);
	});

	it("control: a disposed world gives up its own queue", () => {
		const { ecs } = build();
		const queue = installHostCommands(ecs);
		ecs.dispose();
		expect(uninstallHostCommands(ecs, queue)).toBe(true);
	});
});

describe("R7, push copies the command", () => {
	type Setup = ReturnType<typeof setup>;
	function setup() {
		const { ecs, P, S, R } = build();
		const queue = installHostCommands(ecs);
		const [a, b, c] = [1, 2, 3].map((x) => ecs.spawnBundle(P({ x, y: 0 })));
		ecs.startup();
		return { ecs, P, S, R, queue, a, b, c };
	}
	const xs = ({ ecs, P, a, b }: Setup) => [a, b].map((e) => ecs.tryGetField(e, P, "x"));

	const COMMANDS: Record<
		string,
		{ make(w: Setup): HostCommand; change(w: Setup): object; seen(w: Setup): unknown; is: unknown }
	> = {
		set_field: {
			make: ({ a, P }) => ({
				kind: "set_field",
				eid: a,
				def: P as ComponentDef,
				field: "x",
				value: 7
			}),
			change: ({ b }) => ({ eid: b, value: 8 }),
			seen: xs,
			is: [7, 2]
		},
		despawn: {
			make: ({ a }) => ({ kind: "despawn", eid: a }),
			change: ({ b }) => ({ eid: b }),
			seen: xs,
			is: [undefined, 2]
		},
		remove_component: {
			make: ({ a, P }) => ({ kind: "remove_component", eid: a, def: P as ComponentDef }),
			change: ({ b }) => ({ eid: b }),
			seen: xs,
			is: [undefined, 2]
		},
		disable: {
			make: ({ a }) => ({ kind: "disable", eid: a }),
			change: ({ b }) => ({ eid: b }),
			seen: ({ ecs, a, b }) => [ecs.isDisabled(a), ecs.isDisabled(b)],
			is: [true, false]
		},
		add_component: {
			make: ({ a, S }) => ({
				kind: "add_component",
				eid: a,
				def: S as ComponentDef,
				values: { n: 5 }
			}),
			change: ({ b }) => ({ eid: b }),
			seen: ({ ecs, S, a, b }) => [a, b].map((e) => ecs.tryGetField(e, S, "n")),
			is: [5, undefined]
		},
		add_relation: {
			make: ({ a, c, R }) => ({
				kind: "add_relation",
				eid: a,
				relation: R as RelationDef,
				target: c
			}),
			change: ({ b }) => ({ eid: b, target: b }),
			seen: ({ ecs, R, a, b }) => [ecs.relations.targetsOf(a, R).length, ecs.relations.has(b, R)],
			is: [1, false]
		}
	};

	// contract: COMMAND-4
	it.each(Object.keys(COMMANDS))("%s", (kind) => {
		const { make, change, seen, is } = COMMANDS[kind];
		const w = setup();
		const command = make(w);
		w.queue.push(command);
		Object.assign(command, change(w));
		w.ecs.update(0);
		expect(seen(w)).toEqual(is);
	});

	it.each(Object.keys(COMMANDS))("control: %s that nobody changes", (kind) => {
		const { make, seen, is } = COMMANDS[kind];
		const w = setup();
		w.queue.push(make(w));
		w.ecs.update(0);
		expect(seen(w)).toEqual(is);
	});

	// contract: COMMAND-5
	it.each(Object.keys(COMMANDS))("%s, whose class holds every member", (kind) => {
		const { make, seen, is } = COMMANDS[kind];
		const w = setup();
		w.queue.push(Object.create(make(w)));
		w.ecs.update(0);
		expect(seen(w)).toEqual(is);
	});

	// contract: COMMAND-4
	it("one object for many commands", () => {
		const w = setup();
		const command = {
			kind: "set_field" as const,
			eid: 0 as EntityID,
			def: w.P as ComponentDef,
			field: "x",
			value: 0
		};
		for (const [eid, value] of [
			[w.a, 50],
			[w.b, 60]
		] as const)
			w.queue.push(Object.assign(command, { eid, value }));
		w.ecs.update(0);
		expect(xs(w)).toEqual([50, 60]);
	});

	// contract: COMMAND-5
	it("an instance whose fields sit on its class", () => {
		const w = setup();
		class Kill {
			readonly kind = "despawn";
			constructor(private _eid: EntityID) {}
			get eid() {
				return this._eid;
			}
			aim(eid: EntityID) {
				this._eid = eid;
			}
		}
		const command = new Kill(w.a);
		w.queue.push(command);
		command.aim(w.b);
		w.ecs.update(0);
		expect(xs(w)).toEqual([undefined, 2]);
	});

	// contract: COMMAND-4
	it("control: an edit stays the object of the caller", () => {
		const w = setup();
		const runs: unknown[] = [];
		const edit: HostEdit = {
			kind: "edit",
			settled: false,
			run() {
				runs.push(this);
			},
			save: () => () => {},
			drop: () => {}
		};
		w.queue.push(edit);
		w.ecs.update(0);
		expect(runs).toEqual([edit]);
		expect(runs[0]).toBe(edit);
	});

	it("control: a kind that does not exist still fails at the drain", () => {
		const w = setup();
		w.queue.push({ kind: "no_such_kind", eid: w.a } as never);
		if (DEV) expect(() => w.ecs.update(0)).toThrow(/HostCommand kind/);
		else expect(() => w.ecs.update(0)).toThrow();
	});
});
