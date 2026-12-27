/** A save holds the rows and the slots in use, and none of the room around them. */
import { describe, expect, it } from "vitest";
import { ECS, type EntityID } from "../../../index";
import { snapshots } from "../index";
import {
	SAVE_VERSION_5,
	worldOfVersion5
} from "../../../core/ecs/__tests__/fixtures/save_version_5";
import { SAVE_VERSION_6 } from "../../../core/ecs/__tests__/fixtures/save_version_6";
import { unframeWorldSnapshot } from "../resume";
import {
	createColumnStore,
	entityIndexCapacity,
	entityIndexLimit,
	packColumnStore,
	readLayoutDescriptorRegion,
	readStoreHeader,
	restoreColumnStore,
	TYPE_TAG
} from "../../../core/store";

const FLAGS = 7;

function build(columnCapacity: number, entities = 5000) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { columnCapacity, entities },
		regions: [{ id: FLAGS, name: "flags", bytes: 13, init: () => {} }],
		bindingsRegionBytes: 24,
		plugins: [snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32", y: "u8" }, { name: "P" });
	const W = ecs.registerComponent({ a: "i16", b: "i32" }, { name: "W" });
	const T = ecs.registerTag();
	return { ecs, P, W, T };
}

function fill({ ecs, P, W, T }: ReturnType<typeof build>, count: number): EntityID[] {
	const ids = Array.from({ length: count }, (_, i) =>
		i % 3 === 0
			? ecs.spawnBundle(P({ x: i, y: i & 255 }), W({ a: -i, b: i * 7 }))
			: ecs.spawnBundle(P({ x: i, y: i & 255 }))
	);
	for (let i = 0; i < count; i += 10) ecs.addComponent(ids[i], T);
	for (let i = 5; i < count; i += 10) ecs.disable(ids[i]);
	for (let i = 7; i < count; i += 10) ecs.despawn(ids[i]);
	ecs.addComponent(ecs.spawn(), T);
	return ids;
}

const denseView = (save: Uint8Array) => {
	const { dense } = unframeWorldSnapshot(save);
	return new DataView(dense.buffer, dense.byteOffset, dense.byteLength);
};

describe("a packed save", () => {
	// contract: SAVE-6
	it("does not grow with the room of the columns, nor with the most entities", () => {
		const sizes = [
			[64, 5000],
			[4096, 5000],
			[4096, 1 << 18]
		].map(([capacity, entities]) => {
			const w = build(capacity, entities);
			fill(w, 50);
			return w.ecs.snapshots.capture().length;
		});
		expect(new Set(sizes).size).toBe(1);
	});

	// contract: SAVE-6
	it("grows by the bytes of the rows and the slots", () => {
		const size = (count: number) => {
			const { ecs, P } = build(16);
			for (let i = 0; i < count; i++) ecs.spawnBundle(P({ x: i, y: 1 }));
			return ecs.snapshots.capture().length;
		};
		// A row has an i32 and a u8, and a slot three numbers of 4 bytes.
		expect(size(4000) - size(1000)).toBe(3000 * (4 + 1 + 3 * 4));
	});

	// contract: SAVE-6
	it("holds the counts of the store, and the limit of the entity slots", () => {
		const w = build(256);
		fill(w, 50);
		const view = denseView(w.ecs.snapshots.capture());
		const header = readStoreHeader(view);
		expect(header.capacity).toBe(view.byteLength);
		expect(entityIndexCapacity(view, header.entityIndexOff)).toBe(50);
		const live = w.ecs.columnStore;
		expect(entityIndexLimit(view, header.entityIndexOff)).toBe(
			entityIndexLimit(live.view, live.header.entityIndexOff)
		);
		const saved = readLayoutDescriptorRegion(
			view,
			header.layoutDescriptorOff,
			header.archetypeCount
		);
		expect(saved.map((d) => d.rowCapacity)).toEqual(saved.map((d) => d.rowCount));
		expect(saved.reduce((sum, d) => sum + d.rowCount, 0)).toBe(45);
		expect(saved.some((d) => d.enabledCount < d.rowCount)).toBe(true);
	});

	// contract: SAVE-6, RESTORE-3
	it.each([
		[4, 1024],
		[1024, 4]
	])("of a world with room for %i rows loads into one with room for %i", (from, to) => {
		const a = build(from);
		const ids = fill(a, 300);
		const flags = (w: typeof a) => {
			const { buffer, offset, bytes } = w.ecs.regionHandle(FLAGS)!;
			return new Uint8Array(buffer, offset, bytes);
		};
		flags(a).set([1, 2, 3], 10);
		const b = build(to);
		fill(b, 20);
		b.ecs.snapshots.restore(a.ecs.snapshots.capture());
		expect(b.ecs.snapshots.stateHash()).toBe(a.ecs.snapshots.stateHash());
		expect([...flags(b)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
		expect(b.ecs.getField(ids[3], b.W, "b")).toBe(21);
		expect(b.ecs.spawnBundle(b.P({ x: 1, y: 1 }))).toBe(a.ecs.spawnBundle(a.P({ x: 1, y: 1 })));
		expect(b.ecs.snapshots.capture()).toEqual(a.ecs.snapshots.capture());
	});

	// contract: SAVE-6
	it("of a world without entities loads", () => {
		const b = build(4);
		fill(b, 20);
		b.ecs.snapshots.restore(build(4).ecs.snapshots.capture());
		expect(b.ecs.entityCount).toBe(0);
	});

	// contract: SAVE-6
	it("keeps a store of its own at another start in a larger buffer", () => {
		const store = createColumnStore(
			[
				{
					archetypeId: 0,
					componentMask: [1, 0, 0, 0],
					rowCapacity: 8,
					columns: [
						{ componentId: 0, fieldId: 0, typeTag: TYPE_TAG.u8 },
						{ componentId: 0, fieldId: 1, typeTag: TYPE_TAG.f64 }
					]
				}
			],
			undefined,
			{ storeBase: 16, bindingsRegionBytes: 24, layoutFloor: 4096 }
		);
		const packed = packColumnStore(store, (bytes) => new ArrayBuffer(bytes + 64), 48);
		expect(packed.archetypes.get(0)!.rowCapacity).toBe(0);
		expect(packed.header.bindingsOff).toBe(0);
		expect(packed.header.capacity).toBeLessThan(4096);
		expect(() => restoreColumnStore(new Uint8Array(packed.buffer, 48))).not.toThrow();
	});
});

describe("a save of version 6", () => {
	// contract: SAVE-5
	it("loads with its rows, its count of steps and its events, and is written again without the room", () => {
		expect(new DataView(SAVE_VERSION_6.buffer).getUint32(4, true)).toBe(6);
		const w = worldOfVersion5();
		const { ecs, Pos, Mark, Likes } = w;
		ecs.startup();
		ecs.snapshots.restore(SAVE_VERSION_6);
		const rows: number[][] = [];
		ecs.query(Pos).forEachEntity((e) => {
			const mark = ecs.hasSparse(e, Mark) ? ecs.getField(e, Mark, "n") : 0;
			const [x, y] = [ecs.getField(e, Pos, "x"), ecs.getField(e, Pos, "y")];
			rows.push([x, y, mark, ecs.relations.targetsOf(e, Likes).length]);
		});
		expect(rows).toEqual([
			[9, 3, 7, 0],
			[15, -2, 0, 1]
		]);
		const hash = ecs.snapshots.stateHash();
		const old = worldOfVersion5();
		old.ecs.startup();
		old.ecs.snapshots.restore(SAVE_VERSION_5);
		expect(old.ecs.snapshots.stateHash()).toBe(hash);
		const again = ecs.snapshots.capture();
		expect(new DataView(again.buffer).getUint32(4, true)).toBe(7);
		expect(again.length).toBeLessThan(SAVE_VERSION_6.length);
		for (const save of [SAVE_VERSION_6, again]) {
			const next = worldOfVersion5();
			next.ecs.startup();
			next.ecs.snapshots.restore(save);
			expect(next.ecs.snapshots.stateHash()).toBe(hash);
			next.now = 3;
			next.ecs.events.emit(next.Hit, { n: 4 });
			// The engine of version 6 gave this from the same save.
			next.ecs.update(0.125);
			expect(next.got).toEqual([
				["step", 3, 4],
				["frame", 4],
				["late", 4]
			]);
			expect([next.ecs.fixedAlpha, next.warnings]).toEqual([0, []]);
		}
	});
});
