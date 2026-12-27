/** GOOD-8: each memory region starts at a multiple of 8 bytes, and a save from before still loads. */

import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { ECS } from "../../../../index";
import { snapshots } from "../../../../plugins/snapshots";
import { readStoreHeader } from "../../../store";

/** A save of `build()` that commit 17c9f13 wrote, with its state hash. */
const OLD_SAVE = new Uint8Array(
	inflateRawSync(
		Buffer.from(
			"7dvJTpRBFAbQ72+7xQ1JP4omLFz2wg0LNkLiC+AEii54DF6ANxJRxFm0ERxQENAfcZbBtPSiJc2amD4nualU1U1q2t2kLpwfPl1L0twqUk9yNkk1yakcGB4cOlMkqbRzWu1CmQwkGV1OztWTkflksjzI+UcRAAAAoEf8LQPUD/UBAAAAAAAAAAAAAAAAAACAY+X/PwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB0KFwBAAAA9Bz1AAAAAOgZrTLAVJn0J6kkmS6TRpLRi5cuX7k6Nn7t+sSNm7dmbs/euTt3b/7+g4ePHj95+mzh+Yvm4sul5Vev37xdefd+de3D+sbmx0/l1uftL1+/ff/x89fvnd29/RSVE9Xayb6jFm902UzRZazRZa6WpFkWqXpDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACA/0lfj5+/2o5ORTtaKkfMdeYc9gc=",
			"base64"
		)
	)
);
const OLD_HASH = 2922262369;

const FLAGS = 1;
const HEIGHTS = 2;

function build(memory: object = {}) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 32, maxBytes: 4 << 20, ...memory },
		plugins: [snapshots()],
		bindingsRegionBytes: 5,
		regions: [
			{ id: FLAGS, name: "flags", bytes: 13, init: () => {} },
			{ id: HEIGHTS, name: "heights", bytes: 64, init: () => {} }
		]
	});
	const Pos = ecs.registerComponent({ x: "i32" }, { name: "Pos" });
	const bytes = (id: number, length: number) => {
		const { buffer, offset } = ecs.regionHandle(id)!;
		return new Uint8Array(buffer, offset, length);
	};
	return { ecs, Pos, bytes };
}

const pattern = (id: number, length: number) =>
	Array.from({ length }, (_, i) => (id * 100 + i) & 255);

function offsets(ecs: ECS) {
	const { view, storeBase } = ecs.columnStore;
	const h = readStoreHeader(view);
	return {
		command: storeBase + h.commandRingOff,
		entityIndex: storeBase + h.entityIndexOff,
		event: storeBase + h.eventRingOff,
		action: storeBase + h.actionRingOff,
		bindings: storeBase + h.bindingsOff,
		flags: ecs.regionHandle(FLAGS)!.offset,
		heights: ecs.regionHandle(HEIGHTS)!.offset
	};
}

function expectAligned(ecs: ECS): void {
	const found = offsets(ecs);
	expect(Object.values(found).every((offset) => offset > 0)).toBe(true);
	expect(Object.entries(found).filter(([, offset]) => offset % 8 !== 0)).toEqual([]);
}

describe("each region starts at a multiple of 8 bytes", () => {
	// contract: STORE-10
	it("in a new world", () => {
		const { ecs } = build();
		expectAligned(ecs);
		const { buffer, offset } = ecs.regionHandle(HEIGHTS)!;
		expect(new Float64Array(buffer, offset, 8).length).toBe(8);
	});

	// contract: STORE-10
	it("the bindings behind a region with an odd size", () => {
		const ecs = ECS.create({
			memory: { entities: 32, maxBytes: 4 << 20 },
			bindingsRegionBytes: 5,
			regions: [{ id: FLAGS, name: "flags", bytes: 13, init: () => {} }]
		});
		const { view, storeBase } = ecs.columnStore;
		const { bindingsOff } = readStoreHeader(view);
		expect(bindingsOff).toBeGreaterThan(0);
		expect((storeBase + bindingsOff) % 8).toBe(0);
	});

	// contract: STORE-10
	it("after the store moved, with the bytes of the region", () => {
		const { ecs, Pos, bytes } = build({ entities: undefined, columnCapacity: 1 });
		bytes(FLAGS, 13).set(pattern(FLAGS, 13));
		bytes(HEIGHTS, 64).set(pattern(HEIGHTS, 64));
		for (let i = 0; i < 200; i++) ecs.spawnBundle(Pos({ x: i }));
		expectAligned(ecs);
		expect([...bytes(FLAGS, 13)]).toEqual(pattern(FLAGS, 13));
		expect([...bytes(HEIGHTS, 64)]).toEqual(pattern(HEIGHTS, 64));
	});
});

describe("control: saves", () => {
	it("loads a save with regions from before", () => {
		const { ecs, Pos, bytes } = build();
		ecs.startup();
		ecs.snapshots.restore(OLD_SAVE);
		expect(ecs.snapshots.stateHash()).toBe(OLD_HASH);
		expect([...bytes(FLAGS, 13)]).toEqual(pattern(FLAGS, 13));
		expect([...bytes(HEIGHTS, 64)]).toEqual(pattern(HEIGHTS, 64));
		const xs: number[] = [];
		ecs.query(Pos).forEachEntity((e) => void xs.push(ecs.getField(e, Pos, "x")));
		expect(xs).toEqual([7]);
	});

	it("loads its own save", () => {
		const from = build();
		from.bytes(FLAGS, 13).set(pattern(FLAGS, 13));
		from.ecs.startup();
		const to = build();
		to.ecs.snapshots.restore(from.ecs.snapshots.capture());
		expect([...to.bytes(FLAGS, 13)]).toEqual(pattern(FLAGS, 13));
	});
});
