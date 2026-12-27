import { describe, expect, it, vi } from "vitest";
import {
	ECS,
	ECS_ERROR,
	getEntityIndex,
	SCHEDULE,
	type ECSOptions,
	type EntityID
} from "../../../../index";
import { DEV } from "../../../../dev_flag";
import { snapshots } from "../../../../plugins/snapshots";
import { createEntityId, getEntityGeneration, MAX_INDEX, MAX_LIVE_GENERATION } from "../../entity";

const LARGE = 2 ** 30;
const LAST_SMALL_GENERATION = 1023;
/** The number of entities that `memory: { entities: 1 }` has room for. */
const LIMIT = 4096;
/** Room for the slots of `LIMIT` entities, and not for twice as many. */
const NO_MORE_SLOTS = { entities: 1, columnCapacity: 4, maxBytes: 180_000 };

function build(
	memory: ECSOptions["memory"] = { entities: 1 },
	onWarn: (text: string) => void = () => {}
) {
	const ecs = ECS.create({
		deterministic: true,
		memory,
		onWarn,
		plugins: [snapshots()]
	});
	return { ecs, P: ecs.registerComponent({ x: "i32" }, { name: "P" }) };
}
type World = ReturnType<typeof build>;

const spawnMany = (ecs: ECS, count: number) => ecs.spawnMany(ecs.template(), count);

/** Gives `count` slots their last small id, and despawns it. It sets the generation of the
 * free slots by hand, and then the public calls use them once more. */
function wear(ecs: ECS, count: number): void {
	const young = spawnMany(ecs, count);
	for (const e of young) ecs.despawn(e);
	const { generations } = ecs["_store"].entityAllocator;
	for (const e of young) generations[getEntityIndex(e)] = ~LAST_SMALL_GENERATION;
	const old = spawnMany(ecs, count);
	expect(old.every((e) => getEntityGeneration(e) === LAST_SMALL_GENERATION)).toBe(true);
	for (const e of old) ecs.despawn(e);
}

const slotsOf = (ecs: ECS) => ecs["_store"].entityAllocator.generations.length;
const isWorn = (e: EntityID) => getEntityGeneration(e) === LAST_SMALL_GENERATION + 1;

const SPAWNS: Record<string, (w: World, count: number) => EntityID[]> = {
	"one spawn at a time": ({ ecs }, count) => Array.from({ length: count }, () => ecs.spawn()),
	spawnMany: ({ ecs }, count) => spawnMany(ecs, count),
	spawnBundle: ({ ecs, P }, count) =>
		Array.from({ length: count }, (_, x) => ecs.spawnBundle(P({ x }))),
	"spawnMany of a template with a component": ({ ecs, P }, count) =>
		ecs.spawnMany(ecs.template(P({ x: 1 })), count)
};

function throwOnce(ecs: ECS): void {
	let on = true;
	const system = ecs.registerSystem({
		exclusive: true,
		reads: [],
		writes: [],
		fn: ({ commands }) => {
			if (!on) return;
			for (let i = 0; i < 30; i++) commands.despawn(commands.spawn());
			throw new Error("boom");
		}
	});
	ecs.addSystems(SCHEDULE.UPDATE, system);
	ecs.startup();
	expect(() => (ecs as World["ecs"]).transact(1)).toThrow("boom");
	on = false;
}

describe("worn slots", () => {
	// contract: ENTITY-19
	it("ids stay below 2^30 while the world has another slot", () => {
		const { ecs } = build();
		const kept = spawnMany(ecs, 3);
		let highest = 0;
		for (let i = 0; i < 5000; i++) {
			const e = ecs.spawn();
			highest = Math.max(highest, e);
			ecs.despawn(e);
		}
		expect(highest).toBeLessThan(LARGE);
		expect(kept.every((e) => ecs.isAlive(e))).toBe(true);

		wear(ecs, LIMIT - 10);
		const [first, ...rest] = spawnMany(ecs, 200);
		expect([first, ...rest].every((e) => e < LARGE)).toBe(true);
		ecs.despawn(first);
		expect(ecs.spawn()).toBe(first + 2 ** 20);
	});

	// contract: ENTITY-19
	it("a world with a small limit and one with a large limit give the same ids", () => {
		const run = (entities: number) => {
			const { ecs } = build({ entities });
			const kept = spawnMany(ecs, 7);
			wear(ecs, LIMIT - 20);
			ecs.despawn(kept[3]);
			const ids = [...spawnMany(ecs, 50), ecs.spawn()];
			return { ids, hash: ecs.snapshots.stateHash() };
		};
		const small = run(1);
		expect(small.ids.some((e) => getEntityIndex(e) >= LIMIT)).toBe(true);
		expect(run(1 << 15)).toEqual(small);
	});

	// contract: ENTITY-19
	it.each(Object.keys(SPAWNS))(
		"a world without memory for more slots refuses the spawn and gives no other id, with %s",
		(name) => {
			const run = (memory: ECSOptions["memory"]) => {
				const w = build(memory);
				const { ecs, P } = w;
				ecs.template(P({ x: 1 }));
				const kept = spawnMany(ecs, 5);
				wear(ecs, LIMIT - 10);
				return { ...w, kept, hash: ecs.snapshots.stateHash() };
			};
			const [small, roomy] = [
				run({ ...NO_MORE_SLOTS, columnCapacity: LIMIT }),
				run({ entities: 1 })
			];
			const few = [SPAWNS[name](small, 5), SPAWNS[name](roomy, 5)];
			expect(few[0]).toEqual(few[1]);
			expect(() => SPAWNS[name](small, 1)).toThrowError(
				expect.objectContaining({
					category: ECS_ERROR.EID_MAX_INDEX_OVERFLOW,
					message: expect.stringMatching(
						/4086 of its 4096 slots are used up.*Raise memory.maxBytes/
					)
				})
			);
			expect(slotsOf(small.ecs)).toBe(LIMIT);
			for (const w of [small, roomy]) w.ecs.despawn(w.kept[2]);
			expect(small.ecs.snapshots.stateHash()).toBe(roomy.ecs.snapshots.stateHash());
			expect(small.ecs.spawn()).toBe(roomy.ecs.spawn());
		}
	);

	// contract: ENTITY-19
	it("worn slots come back when ids can name no more slots", () => {
		const { ecs } = build({ entities: MAX_INDEX + 1 });
		const kept = spawnMany(ecs, 5);
		const rest = MAX_INDEX + 1 - 5;
		wear(ecs, rest);
		const ids = [ecs.spawn(), ...spawnMany(ecs, rest - 1)];
		expect(ids.every(isWorn)).toBe(true);
		expect(ids.every((e) => ecs.isAlive(e))).toBe(true);
		expect(new Set([...kept, ...ids].map(getEntityIndex)).size).toBe(MAX_INDEX + 1);
		ecs.despawn(ids[8]);
		ecs.despawn(ids[9]);
		expect([ecs.spawn(), ecs.spawn()]).toEqual([ids[9] + 2 ** 20, ids[8] + 2 ** 20]);
	}, 30_000);

	// contract: ENTITY-16
	it("development warns once when half of the slots are worn and the memory has no room", () => {
		const onWarn = vi.fn();
		const { ecs } = build(NO_MORE_SLOTS, onWarn);
		wear(ecs, LIMIT / 2 - 1);
		expect(onWarn).not.toHaveBeenCalled();
		wear(ecs, LIMIT / 2 - 1);
		expect(onWarn.mock.calls.length).toBe(DEV ? 1 : 0);
		if (DEV)
			expect(onWarn.mock.calls[0][0]).toMatch(
				/^2048 of 4096 entity slots are used up.*after 1023 entities.*Raise memory\.maxBytes/
			);
	});

	// contract: ENTITY-16
	it("development does not count the free slots as used up", () => {
		const onWarn = vi.fn();
		const { ecs } = build(NO_MORE_SLOTS, onWarn);
		for (const e of spawnMany(ecs, LIMIT - 1)) ecs.despawn(e);
		wear(ecs, 1);
		expect(onWarn).not.toHaveBeenCalled();
	});

	// contract: ENTITY-16
	it("a world with every slot warns about the retired slots, and not about the worn ones", () => {
		const onWarn = vi.fn();
		const { ecs } = build({ entities: MAX_INDEX + 1 }, onWarn);
		wear(ecs, MAX_INDEX + 1);
		expect(onWarn).not.toHaveBeenCalled();
		const { generations } = ecs["_store"].entityAllocator;
		for (const e of spawnMany(ecs, (MAX_INDEX + 1) / 2)) {
			const index = getEntityIndex(e);
			generations[index] = MAX_LIVE_GENERATION;
			ecs.despawn(createEntityId(index, MAX_LIVE_GENERATION));
		}
		expect(onWarn.mock.calls.length).toBe(DEV ? 1 : 0);
		if (DEV)
			expect(onWarn.mock.calls[0][0]).toMatch(
				/^524288 of 1048576 entity slots are retired.*after 2046 entities.*Move the entities to a new world/
			);
	}, 30_000);

	// contract: HASH-6
	it("the state hash sees the order of the worn slots, because it decides later ids", () => {
		const run = (order: readonly number[]) => {
			const { ecs } = build();
			const kept = spawnMany(ecs, 3);
			const { generations } = ecs["_store"].entityAllocator;
			for (const e of kept) {
				const index = getEntityIndex(e);
				generations[index] = LAST_SMALL_GENERATION;
				kept[index] = createEntityId(index, LAST_SMALL_GENERATION);
			}
			for (const i of order) ecs.despawn(kept[i]);
			return ecs.snapshots.stateHash();
		};
		expect(run([0, 1, 2])).toBe(run([0, 1, 2]));
		expect(run([0, 2, 1])).not.toBe(run([0, 1, 2]));
	});

	// contract: ENTITY-19
	it("the next ids are the same after a save, a rollback, and a save into a used world", () => {
		const { ecs } = build({ entities: MAX_INDEX + 1 });
		const kept = spawnMany(ecs, 30);
		wear(ecs, MAX_INDEX + 1 - 40);
		for (const i of [4, 9, 2]) ecs.despawn(kept[i]);
		const hash = ecs.snapshots.stateHash();
		const save = ecs.snapshots.capture();
		throwOnce(ecs);

		const { ecs: fresh } = build({ entities: MAX_INDEX + 1 });
		const { ecs: used } = build({ entities: MAX_INDEX + 1 });
		for (const e of spawnMany(used, 900)) used.despawn(e);
		wear(used, 40);
		for (const world of [fresh, used]) world.snapshots.restore(save);

		const next = [ecs, fresh, used].map((world) => {
			expect(world.snapshots.stateHash()).toBe(hash);
			return [...spawnMany(world, 200), world.spawn()];
		});
		expect(next[0].map((e) => getEntityIndex(e)).slice(0, 3)).toEqual([2, 9, 4]);
		expect(next[0].findIndex(isWorn)).toBe(13);
		expect(next[1]).toEqual(next[0]);
		expect(next[2]).toEqual(next[0]);
	}, 30_000);
});
