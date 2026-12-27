import { describe, expect, it } from "vitest";
import {
	ECS,
	ECS_ERROR,
	getEntityIndex,
	SCHEDULE,
	type ECSMemoryOptions,
	type EntityID,
	type SystemContext
} from "../../../../index";
import { observers } from "../../../../plugins/observers";
import { registerChildOf, relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";
import { MAX_LIVE_GENERATION } from "../../entity";

const ROOMY = 8 * 2 ** 20;
const XY = { x: "i32", y: "i32" } as const;

function build(maxBytes: number, memory: ECSMemoryOptions = {}) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 64, columnCapacity: 4, backing: "shared", ...memory, maxBytes },
		onWarn: () => {},
		plugins: [snapshots(), relations(), observers()]
	});
	const [A, B, C] = ["A", "B", "C"].map((name) => ecs.registerComponent(XY, { name }));
	const T = ecs.registerComponent({}, { name: "T" });
	const S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
	const ChildOf = registerChildOf(ecs);
	return { ecs, A, B, C, T, S, ChildOf };
}
type World = ReturnType<typeof build>;

const at = { x: 1, y: 2 };
const wide = (w: World) => [w.A(at), w.B(at), w.C(at)] as const;

const archetypeOf = ({ ecs }: World, e: EntityID) =>
	ecs.query().archetypes.find((arch) => Array.from(arch.entityIds).includes(e))!;

/** Fill the archetype of the entities of `make` to its row capacity. */
function fill(w: World, make: () => EntityID): void {
	const arch = archetypeOf(w, make());
	const { archetypes } = w.ecs.columnStore;
	while (arch.totalCount < archetypes.get(arch.id as number)!.rowCapacity) make();
}

/** Retire every free slot, without the many spawns that each of them takes. */
function wearOut({ ecs }: World): void {
	const { generations } = ecs["_store"].entityAllocator;
	const spawnRest = () =>
		Array.from({ length: generations.length - ecs.entityCount }, () => ecs.spawn());
	const free = spawnRest();
	for (const e of free) ecs.despawn(e);
	for (const e of free) generations[getEntityIndex(e)] = ~MAX_LIVE_GENERATION;
	for (const e of spawnRest()) ecs.despawn(e);
}

const SAVES = new Map<string, Uint8Array>();
function save(name: string, make: () => World): Uint8Array {
	let bytes = SAVES.get(name);
	if (bytes === undefined) SAVES.set(name, (bytes = make().ecs.snapshots.capture()));
	return bytes;
}

interface Case {
	readonly memory?: ECSMemoryOptions;
	/** Returns the call. */
	readonly make: (w: World) => () => void;
}

/** One archetype of this component needs more descriptor bytes than a new world has, so the
 * whole store moves. */
const MANY_FIELDS = Object.fromEntries(
	Array.from({ length: 4500 }, (_, i) => [`f${i}`, "i8"] as const)
);

const withManyFields = (w: World) => {
	const Many = w.ecs.registerComponent(MANY_FIELDS, { name: "Many" });
	return () => w.ecs.spawnBundle(w.A(at), Many({ f7: 7 }), w.B(at));
};

const later = (w: World, count: number) =>
	Array.from({ length: count }, () => w.ecs.spawnBundle(...wide(w)));

const ONE_STEP: Record<string, Case> = {
	"addComponent to a new archetype": {
		make: (w) => {
			const e = w.ecs.spawnBundle(w.A(at));
			return () => w.ecs.addComponent(e, w.B, at);
		}
	},
	"addComponents of dense and sparse to a new archetype": {
		make: (w) => {
			const e = w.ecs.spawnBundle(w.A(at));
			return () => w.ecs.addComponents(e, w.S({ x: 4 }), w.B(at), w.C(at));
		}
	},
	"addComponents of dense and sparse to a full archetype": {
		make: (w) => {
			fill(w, () => w.ecs.spawnBundle(w.A(at), w.B(at)));
			const e = w.ecs.spawnBundle(w.A(at));
			return () => w.ecs.addComponents(e, w.S({ x: 4 }), w.B(at));
		}
	},
	"removeComponent to a new archetype": {
		make: (w) => {
			const e = w.ecs.spawn(w.ecs.template(w.A(at), w.B(at)));
			return () => w.ecs.removeComponent(e, w.A);
		}
	},
	"template of a new archetype": { make: (w) => () => w.ecs.template(...wide(w)) },
	"spawn with overrides in a full archetype": {
		make: (w) => {
			const template = w.ecs.template(w.A(at), w.S({ x: 1 }));
			fill(w, () => w.ecs.spawn(template));
			return () => w.ecs.spawn(template, { y: 9 } as object);
		}
	},
	"spawnMany in a full archetype": {
		make: (w) => {
			const template = w.ecs.template(w.A(at));
			fill(w, () => w.ecs.spawn(template));
			return () => w.ecs.spawnMany(template, 20, { y: 9 });
		}
	}
};

const MANY_STEPS: Record<string, Case> = {
	"spawnBundle through new archetypes": {
		make: (w) => () => w.ecs.spawnBundle(w.B(at), w.T, w.C(at), w.S({ x: 3 }))
	},
	"spawnBundle that moves the whole store": { make: withManyFields },
	"spawnBundle through a new archetype into a full one": {
		make: (w) => {
			const template = w.ecs.template(w.A(at), w.B(at));
			fill(w, () => w.ecs.spawn(template));
			return () => w.ecs.spawnBundle(w.A(at), w.B(at));
		}
	},
	"removeComponents of dense and sparse to a new archetype": {
		make: (w) => {
			const e = w.ecs.spawn(w.ecs.template(w.A(at), w.B(at), w.S({ x: 3 })));
			return () => w.ecs.removeComponents(e, w.S, w.A);
		}
	},
	"removeComponents of dense and sparse to a full archetype": {
		make: (w) => {
			fill(w, () => w.ecs.spawnBundle(w.B(at)));
			const e = w.ecs.spawn(w.ecs.template(w.A(at), w.B(at), w.S({ x: 3 })));
			return () => w.ecs.removeComponents(e, w.A, w.S);
		}
	},
	"batchAddComponent of many rows to a new archetype": {
		make: (w) => {
			const [e] = w.ecs.spawnMany(w.ecs.template(w.A(at)), 20);
			return () => w.ecs.batchAddComponent(archetypeOf(w, e).id, w.B, at);
		}
	},
	"batchRemoveComponent of many rows to a new archetype": {
		make: (w) => {
			const [e] = w.ecs.spawnMany(w.ecs.template(w.A(at), w.B(at)), 20);
			return () => w.ecs.batchRemoveComponent(archetypeOf(w, e).id, w.A);
		}
	},
	"restore of new and larger archetypes": {
		make: (w) => {
			w.ecs.spawnBundle(w.A(at));
			const bytes = save("wide", () => {
				const big = build(ROOMY);
				for (let i = 0; i < 9; i++) big.ecs.spawnBundle(big.A(at));
				later(big, 18);
				big.ecs.spawnBundle(big.C(at), big.T);
				return big;
			});
			return () => w.ecs.snapshots.restore(bytes);
		}
	}
};

const WORN = { entities: 2, columnCapacity: 1 };
const NEW_SLOTS: Record<string, Case> = {
	"spawn in a full archetype": {
		memory: WORN,
		make: (w) => {
			const template = w.ecs.template(w.A(at));
			fill(w, () => w.ecs.spawn(template));
			wearOut(w);
			return () => w.ecs.spawn(template);
		}
	},
	"spawn with overrides in a full archetype": {
		memory: WORN,
		make: (w) => {
			const template = w.ecs.template(w.A(at));
			fill(w, () => w.ecs.spawn(template));
			wearOut(w);
			return () => w.ecs.spawn(template, { y: 3 });
		}
	},
	"spawnMany in a full archetype": {
		memory: WORN,
		make: (w) => {
			const template = w.ecs.template(w.A(at));
			fill(w, () => w.ecs.spawn(template));
			wearOut(w);
			return () => w.ecs.spawnMany(template, 2);
		}
	},
	"spawnBundle in a full archetype": {
		memory: WORN,
		make: (w) => {
			fill(w, () => w.ecs.spawnBundle(w.A(at)));
			wearOut(w);
			return () => w.ecs.spawnBundle(w.A(at));
		}
	},
	"spawnBundle through new archetypes": {
		memory: WORN,
		make: (w) => {
			w.ecs.spawn();
			wearOut(w);
			return () => w.ecs.spawnBundle(...wide(w));
		}
	},
	"spawnBundle that moves the whole store": {
		memory: WORN,
		make: (w) => {
			w.ecs.spawnBundle(w.A(at));
			wearOut(w);
			return withManyFields(w);
		}
	},
	"spawnBundle into a full archetype that moves the whole store": {
		memory: WORN,
		make: (w) => {
			const Many = w.ecs.registerComponent(MANY_FIELDS, { name: "Many" });
			const template = w.ecs.template(Many({ f7: 7 }), w.A(at));
			fill(w, () => w.ecs.spawn(template));
			wearOut(w);
			return () => w.ecs.spawnBundle(Many({ f7: 7 }), w.A(at));
		}
	},
	"restore of a world with more slots": {
		memory: WORN,
		make: (w) => {
			const bytes = save("worn", () => {
				const big = build(ROOMY, WORN);
				big.ecs.spawnBundle(big.A(at), big.B(at));
				wearOut(big);
				big.ecs.spawnBundle(big.A(at), big.B(at));
				return big;
			});
			w.ecs.spawnBundle(w.B(at));
			return () => w.ecs.snapshots.restore(bytes);
		}
	},
	"spawn with overrides in an archetype with room": {
		memory: WORN,
		make: (w) => {
			const template = w.ecs.template(w.A(at));
			wearOut(w);
			return () => w.ecs.spawn(template, { y: 9 });
		}
	},
	"spawnBundle in an archetype with room": {
		memory: WORN,
		make: (w) => {
			w.ecs.despawn(w.ecs.spawnBundle(w.A({ x: 7, y: 7 }), w.B(at)));
			wearOut(w);
			return () => w.ecs.spawnBundle(w.A(at), w.B(at));
		}
	},
	"spawnMany with overrides in an archetype with room": {
		memory: WORN,
		make: (w) => {
			const template = w.ecs.template(w.A(at));
			wearOut(w);
			return () => w.ecs.spawnMany(template, 2, { y: 9 });
		}
	}
};

const REFUSED: readonly unknown[] = [
	ECS_ERROR.STORE_CAP_EXCEEDED,
	ECS_ERROR.EID_MAX_INDEX_OVERFLOW
];

const used = ({ ecs }: World) => ecs.columnStore.buffer.byteLength;
const state = ({ ecs }: World) => ({
	bytes: ecs.columnStore.header.capacity,
	hash: ecs.snapshots.stateHash(),
	archetypes: ecs.archetypeCount,
	slots: ecs["_store"].entityAllocator.generations.length,
	view: ecs.columnStore.header.viewStamp
});

function refusal(call: () => void): unknown {
	try {
		call();
	} catch (err) {
		return (err as { category?: unknown }).category ?? err;
	}
	return null;
}

/** Try the call at limits from "no room at all" to "the last byte is missing". */
function everyRefusal({ memory, make }: Case, backing: "heap" | "shared"): void {
	const meter = build(ROOMY, memory);
	const call = make(meter);
	const before = used(meter);
	call();
	const after = used(meter);
	expect(after).toBeGreaterThan(before);

	const step = Math.max(4, Math.ceil((after - before) / 40 / 4) * 4);
	for (let limit = after - 1; limit >= before; limit -= step) {
		const w = build(limit, { ...memory, backing });
		const refusedCall = make(w);
		const [was, bytes] = [state(w), w.ecs.snapshots.capture()];
		expect(REFUSED, `limit ${limit}`).toContain(refusal(refusedCall));
		expect(state(w), `limit ${limit} of ${before} to ${after}`).toEqual(was);
		const same = Buffer.compare(bytes, w.ecs.snapshots.capture()) === 0;
		expect(same, `the save at limit ${limit} of ${before} to ${after}`).toBe(true);
	}

	const w = build(after, { ...memory, backing });
	expect(refusal(make(w))).toBeNull();
	expect(w.ecs.snapshots.stateHash()).toBe(meter.ecs.snapshots.stateHash());
}

const groups = {
	"in one step": ONE_STEP,
	"in many steps": MANY_STEPS,
	"with new slots": NEW_SLOTS
};
describe.each(["heap", "shared"] as const)("a refused call changes nothing on %s", (backing) => {
	describe.each(Object.entries(groups))("%s", (_, cases) => {
		// contract: STORE-5, STORE-9, ENTITY-5, ARCH-5
		it.each(Object.keys(cases))("%s", (name) => everyRefusal(cases[name], backing));
	});

	it("a world with no room left still takes the calls that need none", () => {
		const setUp = (w: World) => {
			const [a, b] = [w.ecs.spawnBundle(w.A(at)), w.ecs.spawnBundle(w.A(at))];
			return () => {
				w.ecs.disable(a).enable(a);
				w.ecs.relations.add(a, w.ChildOf, b);
				w.ecs.addComponent(a, w.S, { x: 1 });
				w.ecs.removeComponents(a, w.S);
				w.ecs.addComponents(a, w.A(at));
				w.ecs.despawn(b);
			};
		};
		const meter = build(ROOMY);
		setUp(meter);
		const w = build(used(meter), { backing });
		expect(refusal(setUp(w))).toBeNull();
	});
});

describe("a queued spawn that is refused", () => {
	const flush = (w: World, act: (ctx: SystemContext) => void) => {
		w.ecs.addSystems(
			SCHEDULE.UPDATE,
			w.ecs.registerSystem({
				name: "act",
				reads: [],
				writes: [],
				exclusive: true,
				fn: act
			})
		);
		w.ecs.startup();
		return () => w.ecs.update(1);
	};

	// contract: DEFER-11
	it.each([
		["the world has only the empty one", 0],
		["one with a part of its components exists", 2]
	])("leaves no archetype when %s", (_, known) => {
		const act = (w: World) => {
			if (known > 0) w.ecs.despawn(w.ecs.spawnBundle(...wide(w).slice(0, known)));
			return flush(w, (ctx) => ctx.commands.spawn(...wide(w), w.S({ x: 1 })));
		};
		const meter = build(ROOMY);
		const call = act(meter);
		const before = used(meter);
		call();
		const after = used(meter);
		for (let limit = after - 1; limit >= before; limit -= 8) {
			const w = build(limit);
			const run = act(w);
			const { archetypes, bytes } = state(w);
			expect(refusal(run)).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			expect(state(w), `limit ${limit}`).toMatchObject({ archetypes, bytes });
			expect(w.ecs.entityCount).toBe(0);
		}
		expect(refusal(act(build(after)))).toBeNull();
	});

	// contract: DEFER-11
	it.each([
		["a new archetype", false],
		["a full archetype", true]
	])("SAFE-133: adds of one entity land together, with %s", (_, full) => {
		const act = (w: World) => {
			if (full) fill(w, () => w.ecs.spawnBundle(...wide(w)));
			const e = w.ecs.spawnBundle(w.T);
			w.ecs.removeComponent(e, w.T);
			const run = flush(w, (ctx) => ctx.commands.add(e, w.S({ x: 1 }), ...wide(w)));
			return { e, run };
		};
		const meter = build(ROOMY);
		const call = act(meter);
		const before = used(meter);
		call.run();
		const after = used(meter);
		expect(after).toBeGreaterThan(before);
		for (let limit = after - 1; limit >= before; limit -= 8) {
			const w = build(limit);
			const { e, run } = act(w);
			const was = state(w);
			expect(refusal(run)).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			expect(state(w), `limit ${limit} of ${before} to ${after}`).toEqual(was);
			for (const def of [w.A, w.B, w.C]) expect(w.ecs.hasComponent(e, def)).toBe(false);
			expect(w.ecs.hasSparse(e, w.S)).toBe(false);
		}
		const w = build(after);
		expect(refusal(act(w).run)).toBeNull();
		expect(w.ecs.snapshots.stateHash()).toBe(meter.ecs.snapshots.stateHash());
	});

	// contract: DEFER-11
	it.each([
		["a new archetype", false],
		["a full archetype", true]
	])("removes of one entity land together, with %s", (_, full) => {
		const act = (w: World) => {
			if (full) fill(w, () => w.ecs.spawnBundle(w.C(at)));
			const e = w.ecs.spawn(w.ecs.template(...wide(w), w.S({ x: 1 })));
			const run = flush(w, ({ commands }) => commands.remove(e, w.S).remove(e, w.A).remove(e, w.B));
			return { e, run };
		};
		const meter = build(ROOMY);
		const call = act(meter);
		const before = used(meter);
		call.run();
		const after = used(meter);
		expect(after).toBeGreaterThan(before);
		for (let limit = after - 1; limit >= before; limit -= 8) {
			const w = build(limit);
			const { e, run } = act(w);
			const was = state(w);
			expect(refusal(run)).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
			expect(state(w), `limit ${limit} of ${before} to ${after}`).toEqual(was);
			for (const def of [w.A, w.B, w.C]) expect(w.ecs.hasComponent(e, def)).toBe(true);
			expect(w.ecs.hasSparse(e, w.S)).toBe(true);
		}
		expect(refusal(act(build(after)).run)).toBeNull();
	});

	it("SAFE-133: the commands before the refused one land, and no part of it", () => {
		const act = (w: World, a: EntityID, b: EntityID) =>
			flush(w, (ctx) => ctx.commands.add(a, w.A(at)).add(b, w.A(at), w.B(at)));
		const meter = build(ROOMY);
		meter.ecs.spawnBundle(meter.A(at));
		const w = build(used(meter));
		const [a, b] = [w.ecs.spawn(), w.ecs.spawn()];
		expect(refusal(act(w, a, b))).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(w.ecs.hasComponent(a, w.A)).toBe(true);
		expect(w.ecs.hasComponent(b, w.A)).toBe(false);
	});
});

describe("a refused remove beside an onSet observer", () => {
	const calls: Record<string, (w: World, e: EntityID) => void> = {
		removeComponent: (w, e) => void w.ecs.removeComponent(e, w.A),
		removeComponents: (w, e) => void w.ecs.removeComponents(e, w.A, w.T),
		batchRemoveComponent: (w, e) => void w.ecs.batchRemoveComponent(archetypeOf(w, e).id, w.A)
	};

	function make(limit: number) {
		const w = build(limit);
		const seen: EntityID[] = [];
		w.ecs.observe(w.A, {
			access: { reads: [w.A] },
			granularity: "entity",
			onSet: (e) => void seen.push(e)
		});
		w.ecs.startup();
		const ids = w.ecs.spawnMany(w.ecs.template(w.A(at), w.B(at), w.T), 100);
		const [some, one] = [w.ecs.template(w.B(at), w.T), w.ecs.template(w.B(at))];
		fill(w, () => w.ecs.spawn(some));
		fill(w, () => w.ecs.spawn(one));
		w.ecs.update(1);
		seen.length = 0;
		return { w, seen, ids };
	}

	// contract: CHANGE-18
	it.each(Object.keys(calls))("%s reports each write once", (name) => {
		const { w, seen, ids } = make(used(make(ROOMY).w));
		for (const e of ids) w.ecs.setField(e, w.A, "x", 5);
		const marks = () => w.ecs["_store"]["_dirtyLists"][w.A.id as number]!.length;
		const before = marks();
		expect(refusal(() => calls[name](w, ids[3]))).toBe(ECS_ERROR.STORE_CAP_EXCEEDED);
		expect(marks()).toBe(before);
		w.ecs.update(1);
		expect([...seen].sort((a, b) => a - b)).toEqual(ids);
	});
});

describe("a batch call that cannot move disabled entities", () => {
	// contract: ROW-2
	it.each(["add", "remove"])("%s leaves no archetype and no larger one", (kind) => {
		const w = build(ROOMY);
		const { ecs, A, B, C } = w;
		const [e] = ecs.spawnMany(ecs.template(A(at), B(at)), 20);
		const { id } = archetypeOf(w, e);
		const call = () =>
			kind === "add" ? ecs.batchAddComponent(id, C, at) : ecs.batchRemoveComponent(id, A);
		ecs.disable(e);
		const was = state(w);
		expect(refusal(call)).toBe(ECS_ERROR.PARTITION_BULK_INTO_DISABLED);
		expect(state(w)).toEqual(was);

		ecs.enable(e);
		const other = kind === "add" ? ecs.spawn(ecs.template(...wide(w))) : ecs.spawnBundle(B(at));
		ecs.disable(other);
		const full = state(w);
		expect(refusal(call)).toBe(ECS_ERROR.PARTITION_BULK_INTO_DISABLED);
		expect(state(w)).toEqual(full);
	});
});

describe("a call that was taken", () => {
	// contract: STORE-14, STORE-15, STORE-16, ROW-6
	it("keeps every entity when the store moves as a whole for rows, slots and an archetype", () => {
		const w = build(ROOMY, WORN);
		const { ecs, A, B } = w;
		const Many = ecs.registerComponent(MANY_FIELDS, { name: "Many" });
		const live = new Map<EntityID, number>();
		const add = (x: number, e: EntityID) => live.set(e, x);
		for (let x = 0; x < 3; x++) add(x, ecs.spawnBundle(B({ x, y: -x })));
		const full = ecs.template(Many({ f7: 7 }), A(at));
		fill(w, () => {
			const [x, e] = [live.size, ecs.spawn(full)];
			ecs.setField(e, A, "x", x);
			add(x, e);
			return e;
		});
		wearOut(w);
		const slots = state(w).slots;

		add(live.size, ecs.spawnBundle(Many({ f7: 7 }), A({ x: live.size, y: 0 })));
		expect(state(w).slots).toBe(2 * slots);
		for (const [e, x] of live) {
			const def = ecs.hasComponent(e, A) ? A : B;
			expect([ecs.isAlive(e), ecs.getField(e, def, "x")]).toEqual([true, x]);
			if (def === A) expect(ecs.getField(e, Many, "f7")).toBe(7);
		}
	});

	it("removes the dense and the sparse components, also beside one that is not there", () => {
		const { ecs, A, B, C, S } = build(ROOMY);
		const e = ecs.spawnBundle(A(at), B(at), S({ x: 3 }));
		ecs.removeComponents(e, S, A, C);
		const held = [A, B, C].map((def) => ecs.hasComponent(e, def));
		expect([...held, ecs.hasSparse(e, S)]).toEqual([false, true, false, false]);
		const free = ecs.spawnBundle(S({ x: 4 }));
		ecs.removeComponents(free, S);
		expect(ecs.hasSparse(free, S)).toBe(false);
	});

	it("makes its archetypes in the order that the components name", () => {
		const { ecs, B, C, T } = build(ROOMY);
		ecs.spawnBundle(B(at), T, C(at));
		const masks = [...ecs.columnStore.archetypes.values()].map((arch) => arch.componentMask[0]);
		const [b, c, t] = [B, C, T].map((def) => 1 << (def.id as number));
		expect(masks).toEqual([0, b, b | t, b | t | c]);
	});
});
