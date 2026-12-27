import { describe, expect, it } from "vitest";
import { ECS, installHostCommands, spawnEntry, type EntityID } from "../../../../index";

class Vec {
	constructor(private readonly v: readonly [number, number]) {}
	get x(): number {
		return this.v[0];
	}
	get y(): number {
		return this.v[1];
	}
}

function build() {
	const ecs = ECS.create({ memory: { columnCapacity: 4 } });
	const P = ecs.registerComponent({ x: "i32", y: "i32" });
	const queue = installHostCommands(ecs);
	const from = ecs.spawnBundle(P({ x: 1, y: 2 }));
	const read = (e: EntityID) => [ecs.getField(e, P, "x"), ecs.getField(e, P, "y")];
	return { ecs, P, queue, from, read };
}
type World = ReturnType<typeof build>;

const SOURCES: Record<string, (w: World) => { values: { x: number; y: number }; spoil(): void }> = {
	"an object that the caller uses again": () => {
		const values = { x: 1, y: 2 };
		return { values, spoil: () => void Object.assign(values, { x: 8, y: 9 }) };
	},
	"an object with no prototype": () => {
		const values = Object.assign(Object.create(null) as object, { x: 1, y: 2 });
		return { values, spoil: () => void Object.assign(values, { x: 8, y: 9 }) };
	},
	"an instance whose getters sit on its class": () => {
		const pair: [number, number] = [1, 2];
		return { values: new Vec(pair), spoil: () => void pair.splice(0, 2, 8, 9) };
	},
	"a ref to an entity that dies first": ({ ecs, P, from }) => ({
		values: ecs.refRead(P, from),
		spoil: () => {
			ecs.spawnBundle(P({ x: 8, y: 9 }));
			ecs.despawn(from);
		}
	})
};

describe("SAFE-16 the host queue keeps the values of the call", () => {
	describe.each(Object.keys(SOURCES))("%s", (name) => {
		// contract: COMMAND-4
		it("spawn", () => {
			const w = build();
			const { values, spoil } = SOURCES[name](w);
			let e = -1 as EntityID;
			w.queue.spawn([spawnEntry(w.P, values)], (id) => void (e = id));
			spoil();
			w.ecs.startup();
			w.ecs.update(1);
			expect(w.read(e)).toEqual([1, 2]);
		});

		// contract: COMMAND-4
		it("add", () => {
			const w = build();
			const e = w.ecs.spawn();
			const { values, spoil } = SOURCES[name](w);
			w.queue.add(e, w.P, values);
			spoil();
			w.ecs.startup();
			w.ecs.update(1);
			expect(w.read(e)).toEqual([1, 2]);
		});

		// contract: COMMAND-4
		it("push of a spawn and of an add", () => {
			const w = build();
			const old = w.ecs.spawn();
			const { values, spoil } = SOURCES[name](w);
			let e = -1 as EntityID;
			w.queue
				.push({
					kind: "spawn",
					components: [spawnEntry(w.P, values)],
					onSpawned: (id) => void (e = id)
				})
				.push({ kind: "add_component", eid: old, def: w.P, values });
			spoil();
			w.ecs.startup();
			w.ecs.update(1);
			expect([w.read(e), w.read(old)]).toEqual([
				[1, 2],
				[1, 2]
			]);
		});
	});
});
