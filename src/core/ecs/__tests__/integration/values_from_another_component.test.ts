import { describe, expect, it } from "vitest";
import {
	ECS,
	installHostCommands,
	SCHEDULE,
	spawnEntry,
	type EntityID,
	type SystemContext
} from "../../../../index";
import { snapshots } from "../../../../plugins/snapshots";
import { Editor } from "../../../../plugins/editor";

const STEP = 1 / 60;

function build(made: boolean) {
	const ecs = ECS.create({ deterministic: true, fixedTimestep: STEP, plugins: [snapshots()] });
	const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
	const Near = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Near", storage: "sparse" });
	// Names that no other test file registers, so their ids come after the ids of `x` and `y`.
	const schema = { depth3: "i32", x: "i32", y: "i32", level3: "i32" } as const;
	const Pos3 = ecs.registerComponent(schema, { name: "Pos3" });
	const Near3 = ecs.registerComponent(schema, { name: "Near3", storage: "sparse" });
	const Mark = ecs.registerTag({ name: "Mark" });
	const queue = installHostCommands(ecs);
	const editor = new Editor(queue, (e, def, field) => ecs.tryGetField(e, def, field as never));
	let body: ((ctx: SystemContext) => void) | null = null;
	const run = ecs.registerSystem({
		exclusive: true,
		reads: [],
		writes: [],
		fn: (ctx) => {
			body?.(ctx);
			body = null;
		}
	});
	ecs.addSystems(SCHEDULE.UPDATE, run);
	const Body = ecs.template(Pos({ x: 1, y: 2 }));
	const Full = ecs.template(Pos3({ depth3: 5, x: 6, y: 7, level3: 8 }));
	const Loose = ecs.template(Near3({ depth3: 5, x: 6, y: 7, level3: 8 }));
	if (made) {
		const e = ecs.spawn(Body);
		ecs.addComponents(e, Pos3, Mark).removeComponents(e, Pos3, Mark);
		ecs.addComponent(e, Pos3({})).despawn(e);
		ecs.despawn(ecs.spawnBundle(Pos3));
	}
	const ids = [10, 20, 30].map((x) => ecs.spawnBundle(Pos({ x, y: x + 1 }), Near({ x, y: x + 1 })));
	ecs.startup();
	const frame = (fn: (ctx: SystemContext) => void = () => {}) => {
		body = fn;
		ecs.update(STEP);
	};
	return { ecs, Pos, Near, Pos3, Near3, Mark, queue, editor, Body, Full, Loose, ids, frame };
}

type World = ReturnType<typeof build>;
type Flat = { x: number; y: number };

const SOURCES: [string, (w: World, e: EntityID) => Flat][] = [
	["a plain object", () => ({ x: 10, y: 11 })],
	["a ref", (w, e) => w.ecs.refRead(w.Pos, e)],
	["a cursor", (w, e) => w.ecs.cursorRead(w.Pos).at(e)],
	["a sparse cursor", (w, e) => w.ecs.cursor(w.Near).at(e)]
];

const read = (w: World, e: EntityID, def: World["Pos3"]) =>
	(["depth3", "x", "y", "level3"] as const).map((field) => w.ecs.getField(e, def, field));
const sparse = (w: World) => w.Near3 as unknown as World["Pos3"];

const WRITES: [string, (w: World, a: EntityID, v: Flat) => number[]][] = [
	["addComponent", (w, a, v) => (w.ecs.addComponent(a, w.Pos3(v)), read(w, a, w.Pos3))],
	[
		"addComponent over a value",
		(w, _a, v) => {
			w.ecs.addComponent(w.ids[1], w.Pos3({ depth3: 1, x: 1, y: 1, level3: 1 }));
			w.ecs.addComponent(w.ids[1], w.Pos3(v));
			return read(w, w.ids[1], w.Pos3);
		}
	],
	["addComponents", (w, a, v) => (w.ecs.addComponents(a, w.Mark, w.Pos3(v)), read(w, a, w.Pos3))],
	[
		"addComponents over a value",
		(w, _a, v) => {
			w.ecs.addComponent(w.ids[1], w.Pos3({ depth3: 1, x: 1, y: 1, level3: 1 }));
			w.ecs.addComponents(w.ids[1], w.Pos({ x: 0, y: 0 }), w.Pos3(v));
			return read(w, w.ids[1], w.Pos3);
		}
	],
	["addComponent, sparse", (w, a, v) => (w.ecs.addComponent(a, w.Near3(v)), read(w, a, sparse(w)))],
	[
		"addComponent over a sparse value",
		(w, a, v) => {
			w.ecs.addComponent(a, w.Near3({ depth3: 1, x: 1, y: 1, level3: 1 }));
			w.ecs.addComponent(a, w.Near3(v));
			return read(w, a, sparse(w));
		}
	],
	[
		"batchAddComponent",
		(w, a, v) => {
			const at: number[] = [];
			w.ecs.query(w.Pos).forEachArchetype((arch) => void at.push(arch.id));
			w.ecs.batchAddComponent(at[0] as never, w.Pos3, v as never);
			return read(w, a, w.Pos3);
		}
	],
	["template", (w, _a, v) => read(w, w.ecs.spawn(w.ecs.template(w.Pos3(v))), w.Pos3)],
	["spawnBundle", (w, _a, v) => read(w, w.ecs.spawnBundle(w.Pos3(v)), w.Pos3)],
	["spawnBundle, sparse", (w, _a, v) => read(w, w.ecs.spawnBundle(w.Near3(v)), sparse(w))],
	[
		"ctx.commands.add",
		(w, a, v) => (w.frame((ctx) => void ctx.commands.add(a, w.Pos3(v))), read(w, a, w.Pos3))
	],
	[
		"ctx.commands.spawn",
		(w, _a, v) => {
			let e!: EntityID;
			w.frame((ctx) => void (e = ctx.commands.spawn(w.Pos3(v))));
			return read(w, e, w.Pos3);
		}
	],
	[
		"host queue add",
		(w, a, v) => (w.queue.add(a, w.Pos3, v as never), w.frame(), read(w, a, w.Pos3))
	],
	[
		"host queue spawn",
		(w, _a, v) => {
			let e!: EntityID;
			w.queue.spawn([spawnEntry(w.Pos3, v as never)], (id) => void (e = id));
			w.frame();
			return read(w, e, w.Pos3);
		}
	],
	["editor add", (w, a, v) => (w.editor.add(a, w.Pos3, v as never), w.frame(), read(w, a, w.Pos3))]
];

const EACH = SOURCES.flatMap(([name, source]): [string, string, typeof source, boolean][] => [
	[name, "into a new archetype", source, false],
	[name, "into one that exists", source, true]
]);

describe("a ref or a cursor gives the default for a field that its component lacks", () => {
	for (const [write, run] of WRITES) {
		// contract: COMP-1, DEFER-3
		it.each(EACH)(`${write} from %s, %s`, (_, _m, source, made) => {
			const w = build(made);
			const got = run(w, w.ids[0], source(w, w.ids[0]));
			expect(got).toEqual([0, 10, 11, 0]);
		});
	}

	// contract: COMP-1
	it("a cursor that points at no entity still throws, and changes nothing", () => {
		const w = build(true);
		const before = [w.ecs.snapshots.stateHash(), w.ecs.entityCount];
		const lost = w.ecs.cursorRead(w.Pos);
		expect(() => w.ecs.addComponent(w.ids[0], w.Pos3(lost))).toThrow();
		expect(() => w.ecs.spawnBundle(w.Pos3(lost))).toThrow();
		expect(() => w.ecs.spawn(w.Body, lost)).toThrow();
		expect([w.ecs.snapshots.stateHash(), w.ecs.entityCount]).toEqual(before);
	});

	it("a getter of the caller that throws is not taken for a missing field", () => {
		const w = build(true);
		const values = {
			get x(): number {
				throw new TypeError("mine");
			}
		};
		expect(() => w.ecs.spawnBundle(w.Pos3(values))).toThrow("mine");
	});
});

describe("a ref or a cursor as the overrides of a spawn", () => {
	// contract: SPAWN-2
	it.each(SOURCES)("spawn and spawnMany take %s", (_, source) => {
		const w = build(false);
		const from = () => source(w, w.ids[0]);
		const [Full, Loose] = [w.Full, w.Loose] as unknown as [World["Body"], World["Body"]];
		for (const e of [w.ecs.spawn(w.Body, from()), ...w.ecs.spawnMany(w.Body, 2, from())])
			expect([w.ecs.getField(e, w.Pos, "x"), w.ecs.getField(e, w.Pos, "y")]).toEqual([10, 11]);
		for (const e of [w.ecs.spawn(Full, from()), ...w.ecs.spawnMany(Full, 2, from())])
			expect(read(w, e, w.Pos3)).toEqual([5, 10, 11, 8]);
		for (const e of [w.ecs.spawn(Loose, from()), ...w.ecs.spawnMany(Loose, 2, from())])
			expect(read(w, e, sparse(w))).toEqual([5, 10, 11, 8]);
	});
});

describe("a ref over a component that shares no first field name", () => {
	// contract: COMP-1
	it("leaves out a field whose name was registered before those of the component", () => {
		const ecs = new ECS();
		const First = ecs.registerComponent({ hole_a: "f64" });
		const Second = ecs.registerComponent({ hole_b: "f64" });
		const Both = ecs.registerComponent({ hole_a: "f64", hole_b: "f64" });
		const from = ecs.spawnBundle(First({ hole_a: 3 }), Second({ hole_b: 4 }));
		const to = ecs.spawn();
		ecs.addComponent(to, Both, ecs.refRead(Second, from) as never);
		expect([ecs.getField(to, Both, "hole_a"), ecs.getField(to, Both, "hole_b")]).toEqual([0, 4]);
	});
});
