import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import type { EntityID } from "../../entity";
import { installHostCommands } from "../../host_commands";
import type { HostCommandQueue } from "../../host_commands";
import { relations } from "../../../../plugins/relations";

function build() {
	const ecs = ECS.create();
	const Hp = ecs.registerComponent({ v: "i32" }, { name: "Hp" });
	const Burn = ecs.registerComponent({ v: "i32" }, { name: "Burn" });
	const Mark = ecs.registerComponent({ v: "i32" }, { name: "Mark", storage: "sparse" });
	const ui = installHostCommands(ecs);
	ecs.startup();
	const spawn = (v: number): EntityID => ecs.spawnBundle(Hp({ v }));
	return { ecs, Hp, Burn, Mark, ui, spawn };
}

type World = ReturnType<typeof build>;

describe("a host command whose entity died first", () => {
	const commands: [string, (ui: HostCommandQueue, e: EntityID, w: World) => void][] = [
		["setField", (ui, e, w) => ui.setField(e, w.Hp, "v", 0)],
		["setField, sparse", (ui, e, w) => ui.setField(e, w.Mark, "v", 0)],
		["add", (ui, e, w) => ui.add(e, w.Burn, { v: 1 })],
		["remove", (ui, e, w) => ui.remove(e, w.Hp)],
		["despawn", (ui, e) => ui.despawn(e)],
		["disable", (ui, e) => ui.disable(e)],
		["enable", (ui, e) => ui.enable(e)]
	];
	// contract: COMMAND-3
	it.each(commands)("%s leaves the entity in its slot alone", (_, send) => {
		const w = build();
		const { ecs, Hp, Burn, Mark, ui, spawn } = w;
		const enemy = spawn(50);
		send(ui, enemy, w);
		ecs.despawn(enemy);
		const next = spawn(100);
		ecs.addComponent(next, Mark, { v: 7 });
		const last = spawn(1);
		ui.setField(last, Hp, "v", 2);
		ecs.update(0);
		expect(next & 0xfffff).toBe(enemy & 0xfffff);
		expect([ecs.isAlive(next), ecs.isDisabled(next), ecs.hasComponent(next, Burn)]).toEqual([
			true,
			false,
			false
		]);
		expect([ecs.getField(next, Hp, "v"), ecs.getField(next, Mark, "v")]).toEqual([100, 7]);
		expect(ecs.getField(last, Hp, "v")).toBe(2);
		expect(ui.pendingCount).toBe(0);
	});
});

describe("a host setField whose component is gone", () => {
	// contract: COMMAND-3
	it.each(["dense", "sparse"])("is dropped, and the rest of the queue runs, %s", (kind) => {
		const { ecs, Hp, Burn, Mark, ui, spawn } = build();
		const def = kind === "dense" ? Burn : Mark;
		const e = spawn(1);
		ecs.addComponent(e, def, { v: 5 });
		ui.setField(e, def, "v", 9).setField(e, Hp, "v", 2);
		ecs.removeComponent(e, def);
		ecs.update(0);
		expect(ecs.query(Hp, def).firstEntity()).toBeUndefined();
		expect(ecs.getField(e, Hp, "v")).toBe(2);
	});

	// contract: COMMAND-2
	it.each(["dense", "sparse"])("still throws when its add is in the same frame, %s", (kind) => {
		const { ecs, Burn, Mark, ui, spawn } = build();
		const def = kind === "dense" ? Burn : Mark;
		const e = spawn(1);
		ui.add(e, def, { v: 0 }).setField(e, def, "v", 9);
		expect(() => ecs.update(0)).toThrow(/same frame/);
	});

	// contract: COMMAND-2
	it("is dropped when another entity has an add in the same frame", () => {
		const { ecs, Burn, ui, spawn } = build();
		const [a, b] = [spawn(1), spawn(2)];
		ui.add(a, Burn, { v: 3 }).setField(b, Burn, "v", 9);
		ecs.update(0);
		expect([ecs.getField(a, Burn, "v"), ecs.hasComponent(b, Burn)]).toEqual([3, false]);
	});
});

describe("a host addRelation whose target died first", () => {
	// contract: COMMAND-3
	it("a relation to a target that died first is dropped", () => {
		const ecs = ECS.create({ plugins: [relations()] });
		const Hp = ecs.registerComponent({ v: "i32" });
		const Likes = ecs.relations.register({ multi: true });
		const ui = installHostCommands(ecs);
		ecs.startup();
		const [source, target, other] = [1, 2, 3].map((v) => ecs.spawnBundle(Hp({ v })));
		for (const to of [target, other])
			ui.push({ kind: "add_relation", eid: source, relation: Likes, target: to });
		ecs.despawn(target);
		ecs.update(0);
		expect(ecs.relations.targetsOf(source, Likes)).toEqual([other]);
	});
});
