/** SAFE-9: a target that is `undefined` is a mistake, and it is not the call that removes every link. */

import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE, installHostCommands } from "../../../index";
import type { EntityID, HostCommand, SystemContext } from "../../../index";
import { relations } from "../../relations";

const NOTHING = undefined as unknown as EntityID;

function build(multi: boolean) {
	const ecs = ECS.create({ memory: { maxBytes: 4 << 20 }, plugins: [relations()] });
	const R = multi ? ecs.relations.register({ multi: true }) : ecs.relations.register();
	const queue = installHostCommands(ecs);
	const src = ecs.spawn();
	const targets = multi ? [ecs.spawn(), ecs.spawn()] : [ecs.spawn()];
	for (const target of targets) ecs.relations.add(src, R, target);
	let body: ((ctx: SystemContext) => void) | undefined;
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: (ctx) => body?.(ctx) })
	);
	ecs.startup();
	const inSystem = (fn: (ctx: SystemContext) => void) => {
		body = fn;
		try {
			ecs.update(0);
		} finally {
			body = undefined;
		}
	};
	const left = () => ecs.relations.targetsOf(src, R);
	return { ecs, R, queue, src, targets, inSystem, left };
}
type World = ReturnType<typeof build>;

const DOORS: Record<string, (w: World, target: EntityID) => void> = {
	"ecs.relations.remove": ({ ecs, src, R }, target) => void ecs.relations.remove(src, R, target),
	"ctx.removeRelation": ({ inSystem, src, R }, target) =>
		inSystem((ctx) => void ctx.removeRelation(src, R, target)),
	"a remove_relation command": ({ ecs, queue, src, R }, target) => {
		queue.push({ kind: "remove_relation", eid: src, relation: R, target });
		ecs.update(0);
	},
	"a remove_relation command without the key": ({ ecs, queue, src, R }, target) => {
		const command = { kind: "remove_relation", eid: src, relation: R };
		queue.push((target === undefined ? command : { ...command, target }) as HostCommand);
		ecs.update(0);
	}
};

describe.each([
	["multi", true],
	["exclusive", false]
])("%s", (_name, multi) => {
	describe.each(Object.keys(DOORS))("%s", (door) => {
		// contract: RELATION-22
		it("throws for a target that is undefined, and removes nothing", () => {
			const w = build(multi);
			expect(() => DOORS[door](w, NOTHING)).toThrow(/undefined is not an entity id/);
			expect(w.left()).toEqual(w.targets);
		});

		it("control: removes the named link", () => {
			const w = build(multi);
			DOORS[door](w, w.targets[0]);
			expect(w.left()).toEqual(w.targets.slice(1));
		});
	});

	// contract: RELATION-22
	it("control: a call without the target removes every link", () => {
		const host = build(multi);
		host.ecs.relations.remove(host.src, host.R);
		expect(host.left()).toEqual([]);
		const system = build(multi);
		system.inSystem((ctx) => void ctx.removeRelation(system.src, system.R));
		expect(system.left()).toEqual([]);
	});
});
