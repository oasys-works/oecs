import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import type { EntityID } from "../../../core/ecs/entity";
import { fnv1a32 } from "../../../core/store/state_hash";
import { bytesAllocatedIn } from "../../../core/ecs/__tests__/memory_helpers";
import { relations } from "../../relations";
import { snapshots } from "..";

const make = () =>
	ECS.create({
		deterministic: true,
		memory: { entities: 4096 },
		plugins: [relations(), snapshots()]
	});

const scrambled = (n: number): number[] => Array.from({ length: n }, (_, i) => (i * 37 + 11) % n);

function sparseWorld() {
	const world = make();
	const Wide = world.registerComponent(
		{
			a: "i8",
			b: "u8",
			c: "i16",
			d: "u16",
			e: "i32",
			f: "u32"
		},
		{ storage: "sparse" }
	);
	const Tag = world.registerTag({ storage: "sparse" });
	const ids = Array.from({ length: 200 }, () => world.spawn());
	for (const i of scrambled(200)) {
		world.addComponent(ids[i], Wide, {
			a: -i,
			b: i,
			c: -i * 100,
			d: i * 300,
			e: -i * 1_000_003,
			f: i * 20_000_003
		});
		if (i % 3 === 0) world.addComponent(ids[i], Tag);
	}
	for (let i = 0; i < 200; i += 7) world.removeComponent(ids[i], Wide);
	return { world, ids };
}

function multiWorld() {
	const world = make();
	const Likes = world.relations.register({ multi: true });
	const Parent = world.relations.register();
	const Empty = world.relations.register({ multi: true });
	const ids = Array.from({ length: 200 }, () => world.spawn());
	for (const i of scrambled(200)) {
		const links = i % 50 === 0 ? 120 : i % 4;
		for (const t of scrambled(120).slice(0, links)) {
			world.relations.add(ids[i], Likes, ids[(t + i) % 200]);
		}
		world.relations.add(ids[i], Parent, ids[i >> 1]);
	}
	for (let i = 0; i < 200; i += 9) world.relations.remove(ids[i], Likes);
	return { world, ids, Likes, Empty };
}

describe("stateHash of sparse and relation data", () => {
	it("keeps the digest and the snapshot bytes of a sparse world", () => {
		const { world } = sparseWorld();
		expect([world.snapshots.stateHash(), fnv1a32(world.snapshots.captureSparse())]).toEqual([
			2018571104, 1848564537
		]);
	});

	it("keeps the digest and the snapshot bytes of a world with relations", () => {
		const { world } = multiWorld();
		expect([world.snapshots.stateHash(), fnv1a32(world.snapshots.captureSparse())]).toEqual([
			3027584318, 4149039955
		]);
	});

	it("gives the same digest after a restore, and lists each source with its own targets", () => {
		const { world, ids, Likes } = multiWorld();
		const digest = world.snapshots.stateHash();
		const pairs = world.relations.pairsOf(Likes);
		expect(pairs).toEqual(
			ids.flatMap((src) => world.relations.targetsOf(src, Likes).map((tgt) => [src, tgt]))
		);
		world.snapshots.restoreSparse(world.snapshots.captureSparse());
		expect(world.snapshots.stateHash()).toBe(digest);
		expect(world.relations.pairsOf(Likes)).toEqual(pairs);
	});

	it("follows a store that shrinks and grows between two digests", () => {
		const build = (extra: boolean) => {
			const world = make();
			const S = world.registerComponent({ v: "i32" }, { storage: "sparse" });
			const ids = Array.from({ length: 300 }, () => world.spawn());
			for (let i = 260; i < 300; i++) world.addComponent(ids[i], S, { v: i });
			if (extra) {
				for (let i = 0; i < 260; i++) world.addComponent(ids[i], S, { v: i });
				world.snapshots.stateHash();
				for (let i = 0; i < 260; i++) world.removeComponent(ids[i], S);
			}
			return world.snapshots.stateHash();
		};
		expect(build(true)).toBe(build(false));
	});

	// contract: SPARSE-2
	it("does not depend on the order in which members joined", () => {
		const build = (order: number[]) => {
			const world = make();
			const S = world.registerComponent({ v: "i32" }, { storage: "sparse" });
			const ids = Array.from({ length: 2000 }, () => world.spawn());
			for (const i of order) world.addComponent(ids[i], S, { v: i });
			return world.snapshots.stateHash();
		};
		for (const step of [1, 4, 40, 150]) {
			const members = Array.from({ length: Math.floor(2000 / step) }, (_, i) => i * step);
			const mixed = scrambled(members.length).map((i) => members[i]);
			expect(new Set(mixed).size).toBe(members.length);
			expect(build(mixed)).toBe(build(members));
		}
	});

	it("keeps the digest of dense columns of each width and an odd row count", () => {
		const world = make();
		const Wide = world.registerComponent({
			a: "i8",
			b: "u8",
			c: "i16",
			d: "u16",
			e: "i32",
			f: "u32"
		});
		for (let i = 0; i < 203; i++) {
			world.spawnBundle(
				Wide({ a: -i, b: i, c: -i * 100, d: i * 300, e: -i * 1_000_003, f: i * 20_000_003 })
			);
		}
		expect(world.snapshots.stateHash()).toBe(861823345);
	});

	const FOLDS = [
		"stateHash",
		"foldArchetypes",
		"foldSparse",
		"foldRelations",
		"foldSlots",
		"hashColumns",
		"hashMembers",
		"hashLinks",
		"hashSlots",
		"settle",
		"canonicalIndices",
		"getField",
		"readElemOf",
		"memberField",
		"mixWord",
		"mixWords",
		"mixRange",
		"mixColumn",
		"forEachCanonicalTargetSet",
		"targetsAt",
		"sortPrefix"
	];

	const digestBytes = async (world: { snapshots: { stateHash(): number } }): Promise<number> => {
		for (let i = 0; i < 200; i++) world.snapshots.stateHash();
		const calls = 100;
		const bytes = await bytesAllocatedIn(FOLDS, () => {
			for (let i = 0; i < calls; i++) world.snapshots.stateHash();
		});
		return bytes / calls;
	};

	it("does not allocate for each sparse member", async () => {
		const world = make();
		const S = world.registerComponent({ v: "i32", w: "u32" }, { storage: "sparse" });
		for (let i = 0; i < 1000; i++) world.addComponent(world.spawn(), S, { v: i, w: 4e9 });
		expect(await digestBytes(world)).toBeLessThan(2000);
	});

	it("does not allocate for each member when the fields have six types", async () => {
		const world = make();
		const S = world.registerComponent(
			{
				c: "i32",
				d: "u32",
				e: "i16",
				f: "u16",
				g: "i8",
				h: "u8"
			},
			{ storage: "sparse" }
		);
		const row = { c: -2e9, d: 4e9, e: -3e4, f: 6e4, g: -100, h: 200 };
		for (let i = 0; i < 1000; i++) world.addComponent(world.spawn(), S, row);
		expect(await digestBytes(world)).toBeLessThan(2000);
	});

	it("does not allocate for each link of an exclusive relation", async () => {
		const world = make();
		const Parent = world.relations.register();
		const ids: EntityID[] = Array.from({ length: 1000 }, () => world.spawn());
		for (let i = 0; i < 1000; i++) world.relations.add(ids[i], Parent, ids[i >> 1]);
		expect(await digestBytes(world)).toBeLessThan(2000);
	});

	it("does not allocate for each link of a multi relation", async () => {
		const world = make();
		const Likes = world.relations.register({ multi: true });
		const ids: EntityID[] = Array.from({ length: 1000 }, () => world.spawn());
		for (let i = 0; i < 1000; i++) {
			for (let t = 1; t <= 3; t++) world.relations.add(ids[i], Likes, ids[(i + t * 7) % 1000]);
		}
		expect(await digestBytes(world)).toBeLessThan(2000);
	});
});
