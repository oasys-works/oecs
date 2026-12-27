import { describe, expect, it } from "vitest";
import {
	ECS,
	getEntityIndex,
	installHostCommands,
	SCHEDULE,
	type EntityID
} from "../../../../index";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";
import { createEntityIndexViews, entityIndexCapacity, STORE_HEADER_OFFSETS } from "../../../store";
import { createEntityId, getEntityGeneration, MAX_GENERATION } from "../../entity";

function build() {
	const ecs = ECS.create({ deterministic: true, plugins: [relations(), snapshots()] });
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	const S = ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	const R = ecs.relations.register();
	return { ecs, P, S, R };
}
type World = ReturnType<typeof build>;

function indexOf(ecs: ECS) {
	const { buffer, view, storeBase } = ecs.columnStore;
	const off = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
	return createEntityIndexViews(buffer, storeBase + off, entityIndexCapacity(view, off));
}

/** Each way to hold an id of a free slot. `keep` stays alive in all of them. */
const WAYS: Record<string, (w: World) => { keep: EntityID; ids: EntityID[] }> = {
	"a load takes the spawn back": ({ ecs, P }) => {
		const gone = ecs.spawnBundle(P({ x: 1 }));
		const keep = ecs.spawnBundle(P({ x: 2 }));
		ecs.despawn(gone);
		ecs.startup();
		const save = ecs.snapshots.capture();
		const id = ecs.spawnBundle(P({ x: 3 }));
		ecs.snapshots.restore(save);
		return { keep, ids: [id] };
	},
	"a rollback takes the spawn back": ({ ecs, P }) => {
		const gone = ecs.spawnBundle(P({ x: 1 }));
		const keep = ecs.spawnBundle(P({ x: 2 }));
		ecs.despawn(gone);
		const ids: EntityID[] = [];
		const spawner = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: ((ctx: { commands: { spawn(...b: unknown[]): EntityID } }) =>
				void ids.push(ctx.commands.spawn(P({ x: 3 })))) as never
		});
		const thrower = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: () => {
				throw new Error("boom");
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, spawner);
		ecs.addSystems(SCHEDULE.POST_UPDATE, thrower);
		ecs.startup();
		expect(() => ecs.transact(1 / 60)).toThrow("boom");
		return { keep, ids };
	},
	"an id made by hand": ({ ecs, P }) => {
		const gone = ecs.spawnBundle(P({ x: 1 }));
		const keep = ecs.spawnBundle(P({ x: 2 }));
		ecs.despawn(gone);
		ecs.startup();
		const ids = Array.from({ length: MAX_GENERATION + 1 }, (_, g) =>
			createEntityId(getEntityIndex(gone), g)
		);
		return { keep, ids };
	}
};

const attempt = (fn: () => unknown): unknown => {
	try {
		return fn();
	} catch (err) {
		return err;
	}
};

const WRITES: Record<string, (w: World, id: EntityID, keep: EntityID) => unknown> = {
	despawn: ({ ecs }, id) => ecs.despawn(id),
	addComponent: ({ ecs, P }, id) => ecs.addComponent(id, P, { x: 9 }),
	"addComponent sparse": ({ ecs, S }, id) => ecs.addComponent(id, S, { s: 9 }),
	removeComponent: ({ ecs, P }, id) => ecs.removeComponent(id, P),
	disable: ({ ecs }, id) => ecs.disable(id),
	enable: ({ ecs }, id) => ecs.enable(id),
	"relations.add source": ({ ecs, R }, id, keep) => ecs.relations.add(id, R, keep),
	"relations.add target": ({ ecs, R }, id, keep) => ecs.relations.add(keep, R, id),
	"queue.despawn": ({ ecs }, id) => {
		installHostCommands(ecs).despawn(id);
		ecs.update(1 / 60);
	}
};

describe("N3 a free slot is dead for every id", () => {
	it("control: a slot in use is alive for its own id alone", () => {
		const { ecs, P } = build();
		const first = ecs.spawnBundle(P({ x: 1 }));
		ecs.despawn(first);
		const second = ecs.spawnBundle(P({ x: 2 }));
		expect(getEntityIndex(second)).toBe(getEntityIndex(first));
		expect([ecs.isAlive(first), ecs.isAlive(second)]).toEqual([false, true]);
		expect(ecs.getField(second, P, "x")).toBe(2);
	});

	describe.each(Object.keys(WAYS))("%s", (way) => {
		it("isAlive is false, and a read finds nothing", () => {
			const w = build();
			const { keep, ids } = WAYS[way](w);
			expect(ids.length).toBeGreaterThan(0);
			expect(ids.filter((id) => w.ecs.isAlive(id))).toEqual([]);
			expect(ids.filter((id) => w.ecs.tryGetField(id, w.P, "x") !== undefined)).toEqual([]);
			expect(w.ecs.isAlive(keep)).toBe(true);
		});

		it.skipIf(way === "a rollback takes the spawn back").each(Object.keys(WRITES))(
			"%s changes nothing",
			(name) => {
				const w = build();
				const { keep, ids } = WAYS[way](w);
				const hash = w.ecs.snapshots.stateHash();
				const control = build();
				WAYS[way](control);
				if (name.startsWith("queue")) control.ecs.update(1 / 60);
				const want = name.startsWith("queue") ? control.ecs.snapshots.stateHash() : hash;
				for (const id of ids.slice(0, 4)) {
					attempt(() => WRITES[name](w, id, keep));
					if (name.startsWith("queue")) break;
				}
				expect(w.ecs.entityCount).toBe(1);
				expect(w.ecs.isAlive(keep)).toBe(true);
				expect(w.ecs.snapshots.stateHash()).toBe(want);
			}
		);

		it("a despawn of it does not make a later id come out twice", () => {
			const w = build();
			const { ids } = WAYS[way](w);
			for (const id of ids) attempt(() => w.ecs.despawn(id));
			expect(w.ecs.entityCount).toBe(1);
			const next = Array.from({ length: 5 }, () => w.ecs.spawn());
			expect(new Set(next).size).toBe(5);
			expect(next.every((e) => w.ecs.isAlive(e))).toBe(true);
			expect(w.ecs.entityCount).toBe(6);
		});
	});

	it("a spawn that waits for the flush is alive, and holds its slot", () => {
		const { ecs, P } = build();
		ecs.despawn(ecs.spawn());
		const seen: unknown[] = [];
		const sys = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: ((ctx: { commands: { spawn(...b: unknown[]): EntityID } }) => {
				const id = ctx.commands.spawn(P({ x: 5 }));
				seen.push(id, ecs.isAlive(id));
			}) as never
		});
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		ecs.update(1 / 60);
		expect(seen[1]).toBe(true);
		expect(ecs.getField(seen[0] as EntityID, P, "x")).toBe(5);
	});

	// contract: ENTITY-3
	it("a save of an older version, with free slots that look alive, loads as dead", () => {
		const { ecs, P } = build();
		const gone = ecs.spawnBundle(P({ x: 1 }));
		const keep = ecs.spawnBundle(P({ x: 2 }));
		ecs.despawn(gone);
		ecs.startup();
		const index = getEntityIndex(gone);
		const next = getEntityGeneration(gone) + 1;
		// An older version kept the next generation of a free slot as it is.
		indexOf(ecs).generations[index] = next;
		const old = ecs.snapshots.capture();
		const loaded = build();
		loaded.ecs.startup();
		loaded.ecs.snapshots.restore(old);
		expect(loaded.ecs.isAlive(createEntityId(index, next))).toBe(false);
		expect(loaded.ecs.isAlive(keep)).toBe(true);
		expect(loaded.ecs.spawn()).toBe(createEntityId(index, next));
	});

	// contract: RESTORE-9
	it.each([
		["a free slot past the last generation", 0, ~5000],
		["a free slot of an older version past the last generation", 0, 5000],
		["a live slot with the mark of a free one", 1, ~1],
		["a live slot past the last generation", 1, 5000]
	])("a load refuses %s, and changes nothing", (_, index, value) => {
		const { ecs, P } = build();
		const gone = ecs.spawnBundle(P({ x: 1 }));
		ecs.spawnBundle(P({ x: 2 }));
		ecs.despawn(gone);
		ecs.startup();
		const { generations } = indexOf(ecs);
		const good = generations[index];
		generations[index] = value;
		const bad = ecs.snapshots.capture();
		generations[index] = good;
		const hash = ecs.snapshots.stateHash();
		expect(() => ecs.snapshots.restore(bad)).toThrow(/slot \d+ .*generation/);
		expect(ecs.snapshots.stateHash()).toBe(hash);
	});

	// contract: ENTITY-3
	it("a kernel that compares the generation column finds no id for a free slot", () => {
		const { ecs } = build();
		const ids = Array.from({ length: 6 }, () => ecs.spawn());
		for (const e of ids.slice(0, 3)) ecs.despawn(e);
		const { generations } = indexOf(ecs);
		for (const e of ids.slice(0, 3)) expect(generations[getEntityIndex(e)]).toBeLessThan(0);
		for (const e of ids.slice(3))
			expect(generations[getEntityIndex(e)]).toBe(getEntityGeneration(e));
	});
});
