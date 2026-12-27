import { describe, expect, it } from "vitest";
import {
	ECS,
	eventKey,
	installHostCommands,
	SCHEDULE,
	spawnEntry,
	type ArchetypeID,
	type EntityID,
	type SystemContext
} from "../../../../index";
import { events } from "../../../../plugins/events";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";
import { Editor } from "../../../../plugins/editor";

const STEP = 1 / 60;
const Hit = eventKey<{ x: number; y: number }>("Hit");
type Vec = { x: number; y: number };

function build(made = false) {
	const ecs = ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		plugins: [snapshots(), events(), observers(), relations()]
	});
	const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
	const Prev = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Prev" });
	const Mark = ecs.registerTag({ name: "Mark" });
	const Spark = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Spark", storage: "sparse" });
	const Glow = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Glow", storage: "sparse" });
	ecs.events.register(Hit, ["x", "y"]);
	const queue = installHostCommands(ecs);
	const editor = new Editor(queue, (e, def, field) => ecs.tryGetField(e, def, field as never));
	let body: ((ctx: SystemContext) => void) | null = null;
	const seen: number[][] = [];
	ecs.addSystems(
		SCHEDULE.UPDATE,
		ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				const run = body;
				body = null;
				run?.(ctx);
			}
		})
	);
	ecs.addSystems(
		SCHEDULE.POST_UPDATE,
		ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				const hits = ctx.readEvents(Hit);
				for (let i = 0; i < hits.length; i++) seen.push([hits.x[i], hits.y[i]]);
			}
		})
	);
	const PosOnly = ecs.template(Pos({ x: 0, y: 0 }));
	if (made) {
		const e = ecs.spawn(PosOnly);
		ecs.addComponent(e, Prev, { x: 0, y: 0 }).addComponent(e, Mark).removeComponents(e, Prev, Mark);
		ecs.addComponents(e, Prev, Mark);
		ecs.despawn(e).despawn(ecs.spawnBundle(Mark, Prev));
	}
	const ids = [1, 2, 3, 4, 5].map((n) => {
		const e = ecs.spawn(PosOnly);
		ecs.addComponent(e, Pos, { x: n * 10, y: n * 10 + 1 });
		ecs.addComponent(e, Spark, { x: n * 100, y: n * 100 + 1 });
		return e;
	});
	ecs.disable(ids[4]);
	ecs.startup();
	const frame = (fn: (ctx: SystemContext) => void) => {
		body = fn;
		ecs.update(STEP);
	};
	const pairOf = (e: EntityID, def: typeof Pos): number[] => [
		ecs.getField(e, def, "x"),
		ecs.getField(e, def, "y")
	];
	return {
		ecs,
		Pos,
		Prev,
		Mark,
		Spark,
		Glow,
		queue,
		editor,
		ids,
		frame,
		seen,
		PosOnly,
		pairOf
	};
}

type World = ReturnType<typeof build>;

class Halves {
	constructor(private readonly read: (field: "x" | "y") => number) {}
	get x() {
		return this.read("x");
	}
	get y() {
		return this.read("y");
	}
}

const SOURCES: [string, (w: World, e: EntityID) => Vec][] = [
	[
		"a plain object",
		(w, e) => ({ x: w.ecs.getField(e, w.Pos, "x"), y: w.ecs.getField(e, w.Pos, "y") })
	],
	["a dense ref", (w, e) => w.ecs.refRead(w.Pos, e)],
	["a cursor", (w, e) => w.ecs.cursorRead(w.Pos).at(e)],
	[
		"own getters",
		(w, e) => ({
			get x() {
				return w.ecs.getField(e, w.Pos, "x");
			},
			get y() {
				return w.ecs.getField(e, w.Pos, "y");
			}
		})
	],
	[
		"class getters over a ref",
		(w, e) => {
			const ref = w.ecs.refRead(w.Pos, e);
			return new Halves((field) => ref[field]);
		}
	]
];

// An add takes another path once the archetype it leads to exists.
const EACH = SOURCES.flatMap(([name, source]): [string, string, typeof source, boolean][] => [
	[name, "into a new archetype", source, false],
	[name, "into one that exists", source, true]
]);

type Write = (w: World, a: EntityID, values: Vec) => number[];
const archetypeOf = (w: World): ArchetypeID => {
	let id: ArchetypeID | undefined;
	w.ecs.query(w.Pos).forEachArchetype((arch) => void (id = arch.id));
	return id!;
};

const WRITES: [string, Write][] = [
	["addComponent", (w, a, v) => (w.ecs.addComponent(a, w.Prev, v), w.pairOf(a, w.Prev))],
	[
		"addComponent with a bundle",
		(w, a, v) => (w.ecs.addComponent(a, w.Prev(v)), w.pairOf(a, w.Prev))
	],
	["addComponents", (w, a, v) => (w.ecs.addComponents(a, w.Prev(v), w.Mark), w.pairOf(a, w.Prev))],
	[
		"addComponents, a second time",
		(w, a, v) => {
			w.ecs.addComponents(w.ids[1], w.Prev({ x: 0, y: 0 }), w.Mark);
			w.ecs.removeComponents(w.ids[1], w.Prev, w.Mark);
			w.ecs.addComponents(a, w.Prev(v), w.Mark);
			return w.pairOf(a, w.Prev);
		}
	],
	[
		"addComponents with a sparse one",
		(w, a, v) => (
			w.ecs.addComponents(a, w.Prev(v), w.Glow(v)),
			[...w.pairOf(a, w.Prev), ...w.pairOf(a, w.Glow as never)]
		)
	],
	[
		"addComponent, sparse",
		(w, a, v) => (w.ecs.addComponent(a, w.Glow, v), w.pairOf(a, w.Glow as never))
	],
	[
		"batchAddComponent",
		(w, a, v) => {
			w.ecs.enable(w.ids[4]);
			w.ecs.batchAddComponent(archetypeOf(w), w.Prev, v);
			return w.pairOf(a, w.Prev);
		}
	],
	["template", (w, _a, v) => w.pairOf(w.ecs.spawn(w.ecs.template(w.Prev(v), w.Mark)), w.Prev)],
	[
		"spawnBundle",
		(w, _a, v) => w.pairOf(w.ecs.spawnBundle(w.Pos({ x: 0, y: 0 }), w.Prev(v)), w.Prev)
	],
	[
		"spawnBundle into the source archetype",
		(w, _a, v) => w.pairOf(w.ecs.spawnBundle(w.Pos(v)), w.Pos)
	],
	["spawnBundle, sparse", (w, _a, v) => w.pairOf(w.ecs.spawnBundle(w.Glow(v)), w.Glow as never)],
	[
		"ctx.commands.add",
		(w, a, v) => {
			w.frame((ctx) => void ctx.commands.add(a, w.Prev(v)));
			return w.pairOf(a, w.Prev);
		}
	],
	[
		"ctx.commands.add with values, after another move",
		(w, a, v) => {
			w.frame((ctx) => void ctx.commands.add(w.ids[1], w.Mark).add(a, w.Prev, v));
			return w.pairOf(a, w.Prev);
		}
	],
	[
		"ctx.commands.add, sparse",
		(w, a, v) => {
			w.frame((ctx) => void ctx.commands.remove(a, w.Pos).add(a, w.Glow(v)));
			return w.pairOf(a, w.Glow as never);
		}
	],
	[
		"ctx.commands.spawn",
		(w, a, v) => {
			let e!: EntityID;
			w.frame((ctx) => {
				ctx.commands.despawn(a);
				e = ctx.commands.spawn(w.Mark, w.Prev(v));
			});
			return w.pairOf(e, w.Prev);
		}
	],
	[
		"host queue add",
		(w, a, v) => {
			w.queue.add(w.ids[1], w.Mark, {}).add(a, w.Prev, v);
			w.frame(() => {});
			return w.pairOf(a, w.Prev);
		}
	],
	[
		"host queue spawn",
		(w, a, v) => {
			let e!: EntityID;
			w.queue.spawn([spawnEntry(w.Prev, v)], (id) => void (e = id));
			w.ecs.despawn(a);
			w.frame(() => {});
			return w.pairOf(e, w.Prev);
		}
	],
	[
		"host queue push",
		(w, a, v) => {
			w.queue.push({ kind: "add_component", eid: w.ids[1], def: w.Prev as never, values: v });
			w.ecs.despawn(a);
			w.frame(() => {});
			return w.pairOf(w.ids[1], w.Prev);
		}
	],
	[
		"editor add",
		(w, a, v) => {
			w.editor.add(w.ids[1], w.Prev, v);
			w.ecs.despawn(a);
			w.frame(() => {});
			w.editor.undo();
			w.editor.redo();
			w.frame(() => {});
			return w.pairOf(w.ids[1], w.Prev);
		}
	],
	[
		"editor spawn",
		(w, a, v) => {
			let e!: EntityID;
			w.editor.spawn([spawnEntry(w.Prev, v)], (id) => void (e = id));
			w.ecs.despawn(a);
			w.frame(() => {});
			return w.pairOf(e, w.Prev);
		}
	],
	[
		"events.emit",
		(w, _a, v) => {
			w.frame((ctx) => ctx.emit(Hit, v));
			return w.seen[0];
		}
	]
];

const expectedOf = (got: number[], x: number, y: number) =>
	got.length === 4 ? [x, y, x, y] : [x, y];

describe("SAFE-16 values are read before the engine moves a row", () => {
	for (const [write, run] of WRITES) {
		// contract: COMP-2
		it.each(EACH)(
			`${write} takes the values of the entity itself from %s, %s`,
			(_, _m, source, made) => {
				const w = build(made);
				const got = run(w, w.ids[0], source(w, w.ids[0]));
				expect(got).toEqual(expectedOf(got, 10, 11));
			}
		);

		it.each(EACH)(
			`${write} takes the values of the disabled row from %s, %s`,
			(_, _m, source, made) => {
				const w = build(made);
				const got = run(w, w.ids[0], source(w, w.ids[4]));
				expect(got).toEqual(expectedOf(got, 50, 51));
			}
		);
	}

	it("takes the values of a sparse cursor", () => {
		const w = build();
		const { ecs, ids, Spark, Prev, Glow } = w;
		ecs.addComponent(ids[0], Prev, ecs.cursor(Spark).at(ids[0]));
		ecs.addComponent(ids[1], Prev, ecs.cursor(Spark).at(ids[1]));
		ecs.addComponent(ids[2], Glow, ecs.cursor(Spark).at(ids[2]));
		expect([
			w.pairOf(ids[0], Prev),
			w.pairOf(ids[1], Prev),
			w.pairOf(ids[2], Glow as never)
		]).toEqual([
			[100, 101],
			[200, 201],
			[300, 301]
		]);
	});

	// contract: COMP-2
	it.each(["Pos", "Spark"] as const)("an overwrite can swap the two fields of %s", (name) => {
		const { ecs, ids, pairOf, ...defs } = build();
		const def = defs[name] as typeof defs.Pos;
		const [x, y] = pairOf(ids[1], def);
		const crossed = () => {
			const ref = ecs.cursor(def).at(ids[1]);
			return {
				get x() {
					return ref.y;
				},
				get y() {
					return ref.x;
				}
			};
		};
		ecs.addComponent(ids[1], def, crossed());
		expect(pairOf(ids[1], def)).toEqual([y, x]);
		ecs.addComponents(ids[1], def(crossed()));
		expect(pairOf(ids[1], def)).toEqual([x, y]);
	});

	it("addComponents can swap two components that the entity already has", () => {
		const { ecs, ids, Pos, Prev, pairOf } = build();
		ecs.addComponent(ids[0], Prev, { x: 7, y: 8 });
		ecs.addComponents(ids[0], Pos(ecs.refRead(Prev, ids[0])), Prev(ecs.refRead(Pos, ids[0])));
		expect([pairOf(ids[0], Pos), pairOf(ids[0], Prev)]).toEqual([
			[7, 8],
			[10, 11]
		]);
	});

	it("the overrides of a spawn can read a row that the spawn moves", () => {
		const { ecs, ids, Pos, PosOnly, pairOf } = build();
		const disabled = ids[4];
		const lazy = () => {
			const ref = ecs.refRead(Pos, disabled);
			return {
				get x() {
					return ref.x;
				},
				get y() {
					return ref.y;
				}
			};
		};
		expect(pairOf(ecs.spawn(PosOnly, lazy()), Pos)).toEqual([50, 51]);
		const many = ecs.spawnMany(PosOnly, 3, lazy());
		expect(many.map((e) => pairOf(e, Pos))).toEqual([
			[50, 51],
			[50, 51],
			[50, 51]
		]);
		expect([pairOf(disabled, Pos), ecs.isDisabled(disabled)]).toEqual([[50, 51], true]);
		ecs.enable(disabled);
		expect(ecs.spawnMany(PosOnly, 2, lazy()).map((e) => pairOf(e, Pos))).toEqual([
			[50, 51],
			[50, 51]
		]);
	});

	it("a grow of the columns during the add keeps the values", () => {
		const ecs = ECS.create({ memory: { entities: 64, columnCapacity: 2 } });
		const Pos = ecs.registerComponent({ x: "f64", y: "f64" });
		const Prev = ecs.registerComponent({ x: "f64", y: "f64" });
		const ids = Array.from({ length: 40 }, (_, i) => ecs.spawnBundle(Pos({ x: i, y: -i })));
		for (const e of ids) ecs.addComponent(e, Prev(ecs.refRead(Pos, e)));
		expect(ids.map((e) => [ecs.getField(e, Prev, "x"), ecs.getField(e, Prev, "y")])).toEqual(
			ids.map((_, i) => [i, -i])
		);
	});

	it("a frame that removes everything it adds gives the queued values back", () => {
		const w = build();
		const held = () => w.ecs["_store"]["_deferred"].values.length;
		const churn = () =>
			w.frame((ctx) => {
				for (const e of w.ids) ctx.commands.add(e, w.Prev({ x: 1, y: 2 })).remove(e, w.Prev);
			});
		churn();
		const first = held();
		for (let i = 0; i < 200; i++) churn();
		expect(held()).toBe(first);
	});

	// contract: DEFER-8
	it("a queued command keeps the values of the moment of the call", () => {
		const w = build();
		const { Prev, ids, queue, editor } = w;
		const values = { x: 1, y: 2 };
		queue.add(ids[0], Prev, values);
		editor.add(ids[1], Prev, values);
		w.frame((ctx) => {
			ctx.commands.add(ids[2], Prev(values));
			values.x = 9;
		});
		expect([ids[0], ids[1], ids[2]].map((e) => w.pairOf(e, Prev))).toEqual([
			[1, 2],
			[1, 2],
			[1, 2]
		]);
	});
});

describe("SAFE-16 a value that throws leaves the world as it was", () => {
	const bad = (): Vec => ({
		x: 77,
		get y(): number {
			throw new Error("no y");
		}
	});
	const stateOf = ({ ecs, ids, Pos, Prev, Spark, Glow }: World) => ({
		hash: ecs.snapshots.stateHash(),
		count: ecs.entityCount,
		archetypes: ecs.archetypeCount,
		rows: ids.map((e) => [
			ecs.isDisabled(e),
			...[Pos, Prev, Spark, Glow].flatMap((def) => [
				ecs.tryGetField(e, def as typeof Pos, "x"),
				ecs.tryGetField(e, def as typeof Pos, "y")
			])
		]),
		found: ecs.query(Pos).includeDisabled().entityCount
	});

	const CALLS: [string, (w: World) => void][] = [
		["addComponent", (w) => w.ecs.addComponent(w.ids[0], w.Prev, bad())],
		["addComponent over a value", (w) => w.ecs.addComponent(w.ids[0], w.Pos, bad())],
		["addComponent, sparse", (w) => w.ecs.addComponent(w.ids[0], w.Glow, bad())],
		["addComponent over a sparse value", (w) => w.ecs.addComponent(w.ids[0], w.Spark, bad())],
		["addComponents", (w) => w.ecs.addComponents(w.ids[0], w.Mark, w.Prev(bad()))],
		[
			"addComponents over a value",
			(w) => w.ecs.addComponents(w.ids[0], w.Pos({ x: 1, y: 1 }), w.Pos(bad()))
		],
		[
			"addComponents with a sparse one",
			(w) => w.ecs.addComponents(w.ids[0], w.Prev({ x: 1, y: 1 }), w.Glow(bad()))
		],
		[
			"addComponents, sparse first",
			(w) => w.ecs.addComponents(w.ids[0], w.Glow({ x: 1, y: 1 }), w.Prev(bad()))
		],
		["batchAddComponent", (w) => w.ecs.batchAddComponent(archetypeOf(w), w.Prev, bad())],
		["template", (w) => void w.ecs.template(w.Prev(bad()), w.Mark)],
		["spawn with overrides", (w) => void w.ecs.spawn(w.PosOnly, bad())],
		["spawnMany with overrides", (w) => void w.ecs.spawnMany(w.PosOnly, 3, bad())],
		["spawnBundle", (w) => void w.ecs.spawnBundle(w.Pos({ x: 1, y: 1 }), w.Prev(bad()))],
		["spawnBundle, sparse", (w) => void w.ecs.spawnBundle(w.Pos({ x: 1, y: 1 }), w.Glow(bad()))],
		["ctx.commands.add", (w) => inFrame(w, (ctx) => ctx.commands.add(w.ids[0], w.Prev(bad())))],
		[
			"ctx.commands.add of two",
			(w) => inFrame(w, (ctx) => ctx.commands.add(w.ids[0], w.Mark, w.Prev(bad())))
		],
		[
			"ctx.commands.spawn",
			(w) => inFrame(w, (ctx) => ctx.commands.spawn(w.Pos({ x: 1, y: 1 }), w.Prev(bad())))
		],
		["host queue add", (w) => settled(w, () => w.queue.add(w.ids[0], w.Prev, bad()))],
		["host queue spawn", (w) => settled(w, () => w.queue.spawn([spawnEntry(w.Prev, bad())]))],
		["editor add", (w) => settled(w, () => w.editor.add(w.ids[0], w.Prev, bad()))]
	];

	function inFrame(w: World, fn: (ctx: SystemContext) => void) {
		let error: unknown;
		w.frame((ctx) => {
			try {
				fn(ctx);
			} catch (e) {
				error = e;
			}
		});
		if (error !== undefined) throw error;
	}
	function settled(w: World, fn: () => void) {
		let error: unknown;
		try {
			fn();
		} catch (e) {
			error = e;
		}
		w.frame(() => {});
		if (error !== undefined) throw error;
	}

	const EACH_CALL = CALLS.flatMap(([name, call]): [string, string, typeof call, boolean][] => [
		[name, "into a new archetype", call, false],
		[name, "into one that exists", call, true]
	]);
	// contract: DEFER-3, COMP-2
	it.each(EACH_CALL)("%s, %s", (name, _, call, made) => {
		const w = build(made);
		if (name === "batchAddComponent") w.ecs.enable(w.ids[4]);
		const before = stateOf(w);
		expect(() => call(w)).toThrow("no y");
		expect(stateOf(w)).toEqual(before);
		w.ecs.addComponent(w.ids[0], w.Prev, { x: 3, y: 4 });
		expect(w.pairOf(w.ids[0], w.Prev)).toEqual([3, 4]);
	});

	// contract: EVENT-10
	it("events.emit keeps the columns of a channel in step", () => {
		const w = build();
		inFrame(w, (ctx) => {
			ctx.emit(Hit, { x: 1, y: 2 });
			expect(() => ctx.emit(Hit, bad())).toThrow("no y");
			ctx.emit(Hit, { x: 3, y: 4 });
		});
		expect(w.seen).toEqual([
			[1, 2],
			[3, 4]
		]);
	});

	it("an overwrite that throws is not a change", () => {
		const { ecs, ids, Pos } = build();
		const changed = ecs.query(Pos).changed(Pos);
		let hits = 0;
		ecs.addSystems(
			SCHEDULE.POST_UPDATE,
			ecs.registerSystem({
				exclusive: true,
				reads: [],
				writes: [],
				fn: () => {
					hits = 0;
					changed.forEachColumns(() => void hits++);
				}
			})
		);
		ecs.update(STEP);
		ecs.update(STEP);
		expect(hits).toBe(0);
		expect(() => ecs.addComponent(ids[0], Pos, bad())).toThrow("no y");
		ecs.update(STEP);
		expect(hits).toBe(0);
		ecs.addComponent(ids[0], Pos, { x: 1, y: 1 });
		ecs.update(STEP);
		expect(hits).toBe(1);
	});
});
