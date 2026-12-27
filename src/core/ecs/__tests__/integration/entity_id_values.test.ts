import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
	ECS,
	ECS_ERROR,
	ECSError,
	getEntityIndex,
	installHostCommands,
	replayCommandLog,
	SCHEDULE,
	type EntityID,
	type SystemContext
} from "../../../../index";
import { DEV } from "../../../../dev_flag";
import { Editor } from "../../../../plugins/editor";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";
import { getEntityGeneration, MAX_ENTITY_ID, MAX_INDEX, MAX_LIVE_GENERATION } from "../../entity";

function build() {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 1, columnCapacity: 4, maxBytes: 4 << 20 },
		plugins: [relations(), snapshots(), observers()]
	});
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const Aim = ecs.registerComponent({ target: "i32" }, { name: "Aim" });
	const S = ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	const One = ecs.relations.register();
	const Many = ecs.relations.register({ multi: true });
	return { ecs, P, Aim, S, One, Many };
}
type World = ReturnType<typeof build>;

const FOREIGN: readonly [string, unknown][] = [
	["undefined", undefined],
	["null", null],
	["NaN", NaN],
	["a fraction", 0.5],
	["a fraction of a live id", "live + 0.5"],
	["-1", -1],
	["a negative live id", "-live"],
	["Infinity", Infinity],
	["-Infinity", -Infinity],
	["one above MAX_ENTITY_ID", MAX_ENTITY_ID + 1],
	["a live id plus 2^32", "live + 2^32"],
	["a string", "live as text"],
	["an object", {}]
];
const valueOf = (value: unknown, live: number): EntityID =>
	(({
		"live + 0.5": live + 0.5,
		"-live": -live,
		"live + 2^32": live + 2 ** 32,
		"live as text": String(live)
	})[value as string] ?? value) as EntityID;

const inSystem = (w: World, fn: (ctx: SystemContext) => void) => {
	const sys = w.ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn });
	w.ecs.addSystems(SCHEDULE.UPDATE, sys);
	w.ecs.startup();
	w.ecs.update(1 / 60);
};

describe("SAFE-18 zero names no entity", () => {
	it("control: the first entity is alive, and its slot is 0", () => {
		const w = build();
		const first = w.ecs.spawnBundle(w.P({ x: 1 }));
		expect([w.ecs.isAlive(first), getEntityIndex(first), w.ecs.getField(first, w.P, "x")]).toEqual([
			true,
			0,
			1
		]);
	});

	it.each(["f64", "f32", "i32", "u32"] as const)(
		"an entity field of type %s left out names no entity, and a set one does",
		(type) => {
			const ecs = ECS.create({ memory: { entities: 1, maxBytes: 4 << 20 } });
			const Link = ecs.registerComponent({ target: type });
			const first = ecs.spawn();
			const empty = ecs.getField(ecs.spawnBundle(Link()), Link, "target") as EntityID;
			const full = ecs.getField(
				ecs.spawnBundle(Link({ target: first })),
				Link,
				"target"
			) as EntityID;
			expect([ecs.isAlive(empty), ecs.isAlive(full), full]).toEqual([false, true, first]);
		}
	);

	// contract: ENTITY-9
	it("a row number is never an id", () => {
		const w = build();
		for (let i = 0; i < 200; i++) w.ecs.spawnBundle(w.P({ x: i }));
		const alive = Array.from({ length: 5000 }, (_, i) => i).filter((i) =>
			w.ecs.isAlive(i as EntityID)
		);
		expect(alive).toEqual([]);
		expect(w.ecs.entityCount).toBe(200);
	});

	it("slots stay dense from 0", () => {
		const { ecs } = build();
		const ids = Array.from({ length: 50 }, () => ecs.spawn());
		expect(ids.map(getEntityIndex)).toEqual(ids.map((_, i) => i));
	});

	// contract: ENTITY-2
	it("a slot is used once for each live generation, and no id comes twice", () => {
		const ecs = ECS.create({ memory: { entities: MAX_INDEX + 1 } });
		let id = ecs.spawn();
		ecs.spawnMany(ecs.template(), MAX_INDEX);
		const seen = new Set<number>();
		for (; ; id = ecs.spawn()) {
			expect(getEntityIndex(id)).toBe(0);
			seen.add(id);
			ecs.despawn(id);
			if (seen.size === MAX_LIVE_GENERATION) break;
		}
		expect(seen.size).toBe(MAX_LIVE_GENERATION);
		expect(() => ecs.spawn()).toThrow(/A slot retires after 2046 entities/);
	});
});

/** capture() of the version before this change, whose first id is 0. gone(1) was
 * despawned and its slot taken again. hero(0) P{7}, pal(2) P{9} Aim{0} One->0,
 * again(1048577) P{10} S{11} Many->0,2 */
const OLD_SAVE =
	"H4sIAAAAAAACE+3cMUoDQRQG4H+yEYlVDmAtFoIK9kmRxsLGCF7AI+QCgpWl2NrZewJLe4/gEXIEWZ1FjQtWopDvg2Hnzby3b5lyij0/nR8Mk9wvSxZJZknaeDfJ/PjksCRp6n77XCyToyQXL8lsnJw9p18JAAAAsCbaO4OMv665GgAAAAAAAAAAAAAAAAAAAIC/VeoYOAoAAAAAAAAAAAAAAAAAAAD4U8URAAAAAAAAAAAAAAAAAAAAwP/gJwAAAACwftwHAAAAwNobrsSl58pgUPNKnXc2kiyW5W2vXW963tXtlZW6q1pXanxbYwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAH7XZpKtJKMaj37InyXZTdIkKUn2Jw/Xpc7f7Uzb+eTxZq99Dlbqn+62L7v8bq98GoPvLaep/Zq60KwkdHXd+Po9H5qeXn19XwEwvNjJpPEBAA==";

describe("SAFE-18 a save from the version before", () => {
	const load = () => {
		const w = build();
		w.ecs.snapshots.restore(new Uint8Array(gunzipSync(Buffer.from(OLD_SAVE, "base64"))));
		return { ...w, hero: 0 as EntityID, pal: 2 as EntityID, again: 1048577 as EntityID };
	};

	it("loads with the ids it was saved with", () => {
		const { ecs, P, Aim, S, One, Many, hero, pal, again } = load();
		expect([hero, pal, again].map((e) => ecs.getField(e, P, "x"))).toEqual([7, 9, 10]);
		expect(ecs.getField(pal, Aim, "target")).toBe(hero);
		expect(ecs.getField(again, S, "s")).toBe(11);
		expect(ecs.relations.targetOf(pal, One)).toBe(hero);
		expect(ecs.relations.targetsOf(again, Many)).toEqual([hero, pal]);
		expect(ecs.relations.sourcesOf(hero, One)).toEqual([pal]);
		expect(ecs.isAlive(1 as EntityID)).toBe(false);
	});

	it("goes on: a new slot starts at 1, and a used slot goes one up", () => {
		const { ecs, hero, One, pal } = load();
		expect(getEntityGeneration(ecs.spawn())).toBe(1);
		ecs.despawn(hero);
		expect([ecs.isAlive(hero), ecs.relations.targetOf(pal, One)]).toEqual([false, undefined]);
		const next = ecs.spawn();
		expect([getEntityIndex(next), getEntityGeneration(next)]).toEqual([0, 1]);
	});

	it("saves and loads again with the same hash", () => {
		const a = load();
		const b = build();
		b.ecs.snapshots.restore(a.ecs.snapshots.capture());
		expect(b.ecs.snapshots.stateHash()).toBe(1161751022);
		expect(a.ecs.snapshots.stateHash()).toBe(1161751022);
	});

	it.each(FOREIGN)("%s is not alive, though id 0 is", (_, value) => {
		const { ecs, hero } = load();
		expect(ecs.isAlive(hero)).toBe(true);
		expect(ecs.isAlive(valueOf(value, hero === 0 ? 1 << 20 : hero))).toBe(false);
	});
});

describe("SAFE-18 a command log from the version before", () => {
	const replay = (eid: number) => {
		const ecs = ECS.create({ deterministic: true, plugins: [snapshots()] });
		const queue = installHostCommands(ecs);
		const P = ecs.registerComponent({ x: "i32" });
		const tick = (n: number, command: object) => ({ tick: n, dt: 1 / 60, commands: [command] });
		replayCommandLog(ecs, queue, {
			seed: 1,
			startup: [],
			ticks: [
				tick(0, { kind: "spawn", components: [{ def: P, values: { x: 1 } }] }),
				tick(1, { kind: "set_field", eid, def: P, field: "x", value: 5 })
			] as never
		});
		let x = -1;
		ecs.query(P).forEachEntity((e) => void (x = ecs.getField(e, P, "x")));
		return x;
	};

	it("control: a log of this version replays", () => {
		const first = ECS.create({ memory: { entities: 1, maxBytes: 4 << 20 } }).spawn();
		expect(replay(first)).toBe(5);
	});

	// contract: COMMAND-28
	it("is refused, not replayed with its commands left out", () => {
		expect(() => replay(0)).toThrow(/recorded by an older version/);
	});
});

const refusal = (fn: () => unknown): ECSError | undefined => {
	try {
		fn();
	} catch (err) {
		return err as ECSError;
	}
	return undefined;
};

type Call = (w: World, id: EntityID, live: EntityID, ctx: SystemContext) => unknown;
const HOST_CALLS: Record<string, Call> = {
	despawn: ({ ecs }, id) => ecs.despawn(id),
	disable: ({ ecs }, id) => ecs.disable(id),
	enable: ({ ecs }, id) => ecs.enable(id),
	isDisabled: ({ ecs }, id) => ecs.isDisabled(id),
	addComponent: ({ ecs, Aim }, id) => ecs.addComponent(id, Aim, { target: 1 }),
	"addComponent sparse": ({ ecs, S }, id) => ecs.addComponent(id, S, { s: 1 }),
	addComponents: ({ ecs, Aim }, id) => ecs.addComponents(id, Aim({ target: 1 })),
	removeComponent: ({ ecs, P }, id) => ecs.removeComponent(id, P),
	"removeComponent sparse": ({ ecs, S }, id) => ecs.removeComponent(id, S),
	removeComponents: ({ ecs, P }, id) => ecs.removeComponents(id, P),
	hasComponent: ({ ecs, P }, id) => ecs.hasComponent(id, P),
	hasSparse: ({ ecs, S }, id) => ecs.hasSparse(id, S),
	getField: ({ ecs, P }, id) => ecs.getField(id, P, "x"),
	"getField sparse": ({ ecs, S }, id) => ecs.getField(id, S, "s"),
	setField: ({ ecs, P }, id) => ecs.setField(id, P, "x", 99),
	"setField sparse": ({ ecs, S }, id) => ecs.setField(id, S, "s", 99),
	updateField: ({ ecs, P }, id) => ecs.updateField(id, P, "x", () => 99),
	refRead: ({ ecs, P }, id) => ecs.refRead(P, id),
	"cursor.at": ({ ecs, P }, id) => ecs.cursor(P).at(id),
	"cursorRead.at": ({ ecs, P }, id) => ecs.cursorRead(P).at(id),
	"cursor.at sparse": ({ ecs, S }, id) => ecs.cursor(S).at(id),
	"relations.add source": ({ ecs, One }, id, live) => ecs.relations.add(id, One, live),
	"relations.add target": ({ ecs, One }, id, live) => ecs.relations.add(live, One, id),
	"relations.remove source": ({ ecs, One }, id) => ecs.relations.remove(id, One),
	"relations.has": ({ ecs, One }, id) => ecs.relations.has(id, One),
	"relations.targetOf": ({ ecs, One }, id) => ecs.relations.targetOf(id, One),
	"relations.targetsOf": ({ ecs, Many }, id) => ecs.relations.targetsOf(id, Many),
	"relations.sourcesOf": ({ ecs, One }, id) => ecs.relations.sourcesOf(id, One),
	"relations.forEachSource": ({ ecs, One }, id) => ecs.relations.forEachSource(id, One, () => {}),
	"relations.sourcesOfAny": ({ ecs }, id) => ecs.relations.sourcesOfAny(id),
	"relations.ancestorsOf": ({ ecs, One }, id) => ecs.relations.ancestorsOf(id, One),
	"relations.rootOf": ({ ecs, One }, id) => ecs.relations.rootOf(id, One),
	"relations.cascadeOf": ({ ecs, One }, id) => ecs.relations.cascadeOf(id, One),
	forEachRelatedTo: ({ ecs, P }, id) => ecs.query(P).forEachRelatedTo(id, () => {})
};
const SYSTEM_CALLS: Record<string, Call> = {
	"commands.despawn": (_, id, __, ctx) => ctx.commands.despawn(id),
	"commands.add": ({ Aim }, id, _, ctx) => ctx.commands.add(id, Aim({ target: 1 })),
	"commands.remove": ({ P }, id, _, ctx) => ctx.commands.remove(id, P),
	"commands.disable": (_, id, __, ctx) => ctx.commands.disable(id),
	"commands.enable": (_, id, __, ctx) => ctx.commands.enable(id),
	"ctx.hasComponent": ({ P }, id, _, ctx) => ctx.hasComponent(id, P),
	"ctx.hasSparse": ({ S }, id, _, ctx) => ctx.hasSparse(id, S),
	"ctx.isDisabled": (_, id, __, ctx) => ctx.isDisabled(id),
	"ctx.getField": ({ P }, id, _, ctx) => ctx.getField(id, P as never, "x" as never),
	"ctx.setField": ({ P }, id, _, ctx) => ctx.setField(id, P as never, "x" as never, 99),
	"ctx.updateField": ({ P }, id, _, ctx) => ctx.updateField(id, P as never, "x" as never, () => 99),
	"ctx.ref": ({ P }, id, _, ctx) => ctx.ref(P as never, id),
	"ctx.refRead": ({ P }, id, _, ctx) => ctx.refRead(P as never, id),
	"ctx.markChanged": ({ P }, id, _, ctx) => ctx.markChanged(id, P),
	"ctx.sparseChanged": ({ S }, id, _, ctx) => ctx.sparseChanged(S as never, id),
	"ctx.addRelation": ({ One }, id, live, ctx) => ctx.addRelation(live, One as never, id),
	"ctx.sourcesOf": ({ One }, id, _, ctx) => ctx.sourcesOf(id, One as never),
	"ctx.hasRelation": ({ One }, id, _, ctx) => ctx.hasRelation(id, One)
};
const QUEUE_CALLS: Record<string, (w: World, id: EntityID, live: EntityID) => unknown> = {
	"queue.despawn": ({ ecs }, id) => installHostCommands(ecs).despawn(id),
	"queue.add": ({ ecs, Aim }, id) => installHostCommands(ecs).add(id, Aim, { target: 1 }),
	"queue.remove": ({ ecs, P }, id) => installHostCommands(ecs).remove(id, P),
	"queue.setField": ({ ecs, P }, id) => installHostCommands(ecs).setField(id, P, "x", 99),
	"queue.disable": ({ ecs }, id) => installHostCommands(ecs).disable(id),
	"queue.enable": ({ ecs }, id) => installHostCommands(ecs).enable(id)
};

describe("SAFE-14 a value that is no id", () => {
	const world = () => {
		const w = build();
		w.ecs.trackRows(w.S);
		w.ecs.observe(w.P, { onSet: () => {}, granularity: "entity", access: { reads: [w.P] } });
		const first = w.ecs.spawnBundle(w.P({ x: 1 }), w.S({ s: 2 }));
		const live = w.ecs.spawnBundle(w.P({ x: 3 }), w.S({ s: 4 }));
		w.ecs.relations.add(first, w.One, live).add(first, w.Many, live);
		return { w, first, live };
	};

	// contract: ENTITY-13
	it.each(FOREIGN)("%s is never alive", (_, value) => {
		const { w, first, live } = world();
		expect([w.ecs.isAlive(first), w.ecs.isAlive(live)]).toEqual([true, true]);
		expect([valueOf(value, first), valueOf(value, live)].map((v) => w.ecs.isAlive(v))).toEqual([
			false,
			false
		]);
	});

	it.each(FOREIGN)("the total calls answer for %s and do not throw", (_, value) => {
		const { w, live } = world();
		const id = valueOf(value, live);
		expect([
			w.ecs.tryGetField(id, w.P, "x"),
			w.ecs.tryGetField(id, w.S, "s"),
			w.ecs.isAlive(id)
		]).toEqual([undefined, undefined, false]);
	});

	const names = (call: () => unknown, id: unknown) => {
		const err = refusal(call);
		expect(err).toBeInstanceOf(ECSError);
		expect(err!.category).toBe(ECS_ERROR.ENTITY_NOT_ALIVE);
		expect(err!.message).toContain(`${String(id)} is not an entity id`);
	};

	describe.runIf(DEV)("in development", () => {
		it.each(Object.keys(HOST_CALLS))("%s names the value", (call) => {
			for (const [, value] of FOREIGN) {
				const { w, live } = world();
				const id = valueOf(value, live);
				names(() => HOST_CALLS[call](w, id, live, undefined as never), id);
			}
		});

		it.each(Object.keys(QUEUE_CALLS))("%s names the value where the call is made", (call) => {
			for (const [, value] of FOREIGN) {
				const { w, live } = world();
				const id = valueOf(value, live);
				names(() => QUEUE_CALLS[call](w, id, live), id);
			}
		});

		it.each(FOREIGN)("the editor refuses %s where the call is made", (_, value) => {
			const { w, live } = world();
			const id = valueOf(value, live);
			const editor = new Editor(installHostCommands(w.ecs), () => undefined);
			const message = `${String(id)} is not an entity id`;
			expect(() => editor.despawn(id)).toThrow(message);
			expect(() => editor.setField(id, w.P, "x", 99)).toThrow(message);
			expect(() => editor.setField(live, w.P, "x", 99)).not.toThrow();
		});

		it.each(Object.keys(SYSTEM_CALLS))("%s names the value", (call) => {
			for (const [, value] of FOREIGN) {
				const { w, live } = world();
				const id = valueOf(value, live);
				let err: unknown = "did not run";
				inSystem(w, (ctx) => void (err = refusal(() => SYSTEM_CALLS[call](w, id, live, ctx))));
				names(() => {
					if (err !== undefined) throw err;
				}, id);
			}
		});
	});

	const quiet = new Set([
		"ctx.hasComponent",
		"ctx.hasSparse",
		"ctx.hasRelation",
		"ctx.markChanged",
		"ctx.sparseChanged",
		"ctx.sourcesOf"
	]);
	it("control: each of those calls takes a live id", () => {
		for (const [name, call] of Object.entries({ ...HOST_CALLS, ...QUEUE_CALLS })) {
			const { w, first, live } = world();
			if (name === "relations.cascadeOf") continue;
			expect([name, refusal(() => call(w, first, live, undefined as never))]).toEqual([
				name,
				undefined
			]);
		}
		for (const [name, call] of Object.entries(SYSTEM_CALLS)) {
			const { w, first, live } = world();
			let err: unknown = "did not run";
			inSystem(w, (ctx) => void (err = refusal(() => call(w, first, live, ctx))));
			expect([name, err]).toEqual([name, undefined]);
		}
	});

	// contract: ENTITY-12
	it("a dead id still gets the quiet answers", () => {
		const { w, first } = world();
		w.ecs.despawn(first);
		expect([
			w.ecs.hasComponent(first, w.P),
			w.ecs.hasSparse(first, w.S),
			w.ecs.relations.has(first, w.One),
			w.ecs.relations.sourcesOf(first, w.One)
		]).toEqual([false, false, false, []]);
		inSystem(w, (ctx) => {
			for (const name of quiet)
				expect(refusal(() => SYSTEM_CALLS[name](w, first, first, ctx))).toBe(undefined);
		});
	});

	const WRITES = [
		"despawn",
		"disable",
		"addComponent",
		"addComponent sparse",
		"addComponents",
		"removeComponent",
		"removeComponent sparse",
		"removeComponents",
		"relations.add source",
		"relations.add target",
		"relations.remove source"
	];
	it.each(WRITES)("%s changes nothing, in either build", (call) => {
		for (const [, value] of FOREIGN) {
			const { w, live } = world();
			const before = w.ecs.snapshots.stateHash();
			refusal(() => HOST_CALLS[call](w, valueOf(value, live), live, undefined as never));
			expect(w.ecs.snapshots.stateHash()).toBe(before);
		}
	});
	it.each(["commands.despawn", "commands.add", "commands.remove", "commands.disable"])(
		"%s changes nothing, in either build",
		(call) => {
			for (const [, value] of FOREIGN) {
				const { w, live } = world();
				const before = w.ecs.snapshots.stateHash();
				inSystem(
					w,
					(ctx) => void refusal(() => SYSTEM_CALLS[call](w, valueOf(value, live), live, ctx))
				);
				expect(w.ecs.snapshots.stateHash()).toBe(before);
			}
		}
	);
});

describe("SAFE-18 the queue of commands in production", () => {
	// contract: ENTITY-13
	it.runIf(!DEV)("each command for a fraction does nothing to the entity below it", () => {
		const w = build();
		const { ecs, P, S } = w;
		const e = ecs.spawnBundle(P({ x: 1 }));
		const half = ((e as number) + 0.5) as EntityID;
		inSystem(w, (ctx) => {
			refusal(() => ctx.commands.add(half, S, { s: 1 }));
			refusal(() => ctx.commands.remove(half, P));
			refusal(() => ctx.commands.disable(half));
			refusal(() => ctx.commands.despawn(half));
		});
		expect(ecs.isAlive(e)).toBe(true);
		expect([ecs.hasSparse(e, S), ecs.hasComponent(e, P), ecs.isDisabled(e)]).toEqual([
			false,
			true,
			false
		]);
	});
});
