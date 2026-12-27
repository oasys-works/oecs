import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { createEntityId, getEntityIndex, type EntityID } from "../../../core/ecs/entity";
import { SparseRestoreError } from "../../../core/restore_errors";
import {
	ARCHETYPE_DESCRIPTOR_OFFSETS,
	archetypeDescriptorBytes,
	ENTITY_INDEX_HEADER_BYTES,
	entityIndexCapacity,
	readStoreHeader,
	STORE_HEADER_OFFSETS
} from "../../../core/store";
import { relations } from "../../relations";
import { snapshots } from "../index";
import {
	ECSRestoreError,
	frameWorldSnapshot,
	parseHostState,
	serializeHostState,
	unframeWorldSnapshot,
	WORLD_SNAPSHOT_MAGIC,
	type HostState
} from "../resume";
import { parseVisitOrder, serializeVisitOrder, type VisitOrder } from "../visit_order";

function build() {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 16 },
		plugins: [relations(), snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ v: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" });
	const R = ecs.relations.register();
	const M = ecs.relations.register({ multi: true });
	const es: EntityID[] = [];
	for (let i = 0; i < 6; i++) es.push(ecs.spawnBundle(P({ x: i + 1, y: i + 2 })));
	ecs.addComponent(es[1], Q, { v: 7 });
	ecs.addComponent(es[2], S, { s: 9 });
	ecs.relations.add(es[0], R, es[1]);
	ecs.relations.add(es[3], M, es[4]);
	ecs.relations.add(es[3], M, es[5]);
	ecs.disable(es[4]);
	ecs.spawn();
	ecs.despawn(ecs.spawn());
	ecs.startup();
	return { ecs, P, Q, S, R, M, es };
}

const SAVE = build().ecs.snapshots.capture();

function live() {
	const w = build();
	w.ecs.setField(w.es[0], w.P, "x", 999);
	return w;
}

/** Where the numbers of the sparse part are in `SAVE`. */
function sections(save: Uint8Array) {
	const { sparse } = unframeWorldSnapshot(save);
	const at = sparse.byteOffset - save.byteOffset;
	const length = new DataView(sparse.buffer, sparse.byteOffset).getUint32(0, true);
	return { relationLength: at + 4, sparseData: at + 8, relation: at + 8 + length };
}

const AT = sections(SAVE);

function patched(offset: number, value: number): Uint8Array {
	const out = SAVE.slice();
	new DataView(out.buffer).setUint32(offset, value, true);
	return out;
}

describe("a refused restore changes nothing", () => {
	// contract: SPARSE-4, RELATION-11, RESTORE-1, RESTORE-2
	it.each([
		["a wrong relation count", AT.relation, 77, /relation count mismatch: snapshot=77/],
		["a wrong cardinality flag", AT.relation + 4, 1, /relation 0 cardinality mismatch/],
		[
			"a sparse store with a wrong field count",
			AT.sparseData + 4,
			9,
			/store 0 field-count mismatch/
		],
		["a wrong length of the relation part", AT.relationLength, 9, /frame mismatch/]
	])("%s", (_, offset, value, message) => {
		const w = live();
		const before = w.ecs.snapshots.capture();
		let error: unknown;
		try {
			w.ecs.snapshots.restore(patched(offset, value));
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(SparseRestoreError);
		expect((error as Error).message).toMatch(message);
		expect(Buffer.compare(w.ecs.snapshots.capture(), before)).toBe(0);
	});

	// contract: RELATION-11, RESTORE-1
	it("restoreSparse with a wrong relation count", () => {
		const w = live();
		const bytes = w.ecs.snapshots.captureSparse();
		const at = 8 + new DataView(bytes.buffer).getUint32(0, true);
		new DataView(bytes.buffer).setUint32(at, 77, true);
		expect(() => w.ecs.snapshots.restoreSparse(bytes)).toThrow(SparseRestoreError);
		expect(w.ecs.getField(w.es[2], w.S, "s")).toBe(9);
		expect(w.ecs.relations.targetsOf(w.es[3], w.M)).toEqual([w.es[4], w.es[5]]);
	});
});

const isRestoreError = (error: unknown) =>
	error instanceof ECSRestoreError || error instanceof SparseRestoreError;

describe("a save that is no good save", () => {
	// contract: RESTORE-2
	it("a damaged number in any part gives a restore error, or a world that works", () => {
		const { dense } = unframeWorldSnapshot(SAVE);
		const view = new DataView(dense.buffer, dense.byteOffset, dense.byteLength);
		const start = dense.byteOffset - SAVE.byteOffset;
		// The entity slots and the rows are large, so only the header, the layout and
		// the start of the slots are damaged, and each word behind the dense part.
		const layout = view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
		const slots = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
		const places: number[] = [];
		const add = (from: number, to: number) => {
			for (let at = from; at + 4 <= to; at += 4) places.push(at);
		};
		add(0, start + 128);
		add(start + layout, Math.min(start + layout + 1024, SAVE.length));
		add(start + slots, start + slots + 64);
		add(start + dense.byteLength, SAVE.length);

		const w = live();
		let refused = 0;
		for (const at of places)
			for (const value of [0xffffffff, 0x7fffffff, 9]) {
				try {
					w.ecs.snapshots.restore(patched(at, value));
				} catch (error) {
					refused++;
					if (!isRestoreError(error)) throw new Error(`byte ${at} = ${value}`, { cause: error });
					continue;
				}
				w.ecs.update(0);
				w.ecs.snapshots.capture();
				w.ecs.snapshots.restore(SAVE);
			}
		expect(refused).toBeGreaterThan(200);
	});

	/** `SAVE` with another host state, or with another number in its entity slots. */
	const withHost = (change: (host: HostState) => Partial<HostState>) => {
		const { dense, sparse, host, storage, order } = unframeWorldSnapshot(SAVE);
		const state = parseHostState(host);
		const bytes = serializeHostState({ ...state, ...change(state) });
		return frameWorldSnapshot(dense, sparse, bytes, storage!, order!);
	};
	const withSlot = (column: number, slot: number, value: number) => {
		const { dense } = unframeWorldSnapshot(SAVE);
		const view = new DataView(dense.buffer, dense.byteOffset, dense.byteLength);
		const index = view.getUint32(STORE_HEADER_OFFSETS.entity_index_off, true);
		const at = index + ENTITY_INDEX_HEADER_BYTES;
		const cell = at + (column * entityIndexCapacity(view, index) + slot) * 4;
		return patched(dense.byteOffset - SAVE.byteOffset + cell, value);
	};
	const FREE = 7;
	/** The first archetype that has rows, with other numbers. */
	const rows = (host: HostState, change: object) => {
		const at = host.archetypeRows.findIndex(({ length }) => length > 1);
		return {
			archetypeRows: host.archetypeRows.map((each, i) => (i === at ? { ...each, ...change } : each))
		};
	};

	const withOrder = (change: (order: VisitOrder) => unknown) => {
		const { dense, sparse, host, storage, order } = unframeWorldSnapshot(SAVE);
		const parsed = parseVisitOrder(order!);
		change(parsed);
		return frameWorldSnapshot(dense, sparse, host, storage!, serializeVisitOrder(parsed));
	};

	// contract: RESTORE-2
	it.each<[string, number]>([
		["sparse", 1],
		["host", 2],
		["storage", 3],
		["order", 4]
	])("bytes behind the last value of a part are refused: %s", (_, part) => {
		const { dense, sparse, host, storage, order } = unframeWorldSnapshot(SAVE);
		const parts = [dense, sparse, host, storage!, order!];
		parts[part] = Uint8Array.from([...parts[part], 0, 0, 0, 0]);
		const [d, sp, h, st, o] = parts;
		const w = live();
		expect(() => w.ecs.snapshots.restore(frameWorldSnapshot(d, sp, h, st, o))).toThrow(
			part === 1 ? SparseRestoreError : ECSRestoreError
		);
	});

	// contract: SAVE-5
	it.each([1, 2, 3, 4])(
		"a save of frame version %i loads, without the parts it lacks",
		(version) => {
			const { dense, sparse, host, storage, order } = unframeWorldSnapshot(SAVE);
			const old = host.subarray(0, host.length - 8);
			const clock = old.subarray(0, old.length - 12);
			const parts = [dense, sparse, version < 3 ? clock : old];
			if (version > 1) parts.push(storage!);
			if (version > 3) parts.push(order!);
			const head = Uint32Array.from([WORLD_SNAPSHOT_MAGIC, version, ...parts.map((p) => p.length)]);
			const save = Buffer.concat([new Uint8Array(head.buffer), ...parts]);
			const from = build();
			const w = live();
			w.ecs.update(1);
			w.ecs.snapshots.restore(save);
			expect(w.ecs.snapshots.stateHash()).toBe(from.ecs.snapshots.stateHash());
			expect(w.ecs.fixedAlpha).toBe(0);
			expect(w.ecs.spawn()).toBe(from.ecs.spawn());
		}
	);

	// contract: ENTITY-3
	it("control: the same parts again give a save that loads", () => {
		const w = live();
		w.ecs.snapshots.restore(withHost((host) => host));
		expect(w.ecs.getField(w.es[0], w.P, "x")).toBe(1);
		expect(parseHostState(unframeWorldSnapshot(SAVE).host).freeIndices).toEqual([FREE]);
	});

	// contract: RESTORE-9
	it.each<[string, () => Uint8Array]>([
		["a slot is free twice", () => withHost(() => ({ freeIndices: [FREE, FREE] }))],
		["a living slot is free", () => withHost(() => ({ freeIndices: [0] }))],
		["a free slot was never used", () => withHost(() => ({ freeIndices: [15] }))],
		["one entity too many", () => withHost((h) => ({ entityAliveCount: h.entityAliveCount + 1 }))],
		["one slot too many", () => withHost((h) => ({ entityHighWater: h.entityHighWater + 1 }))],
		[
			"an archetype with one row less",
			() => withHost((h) => rows(h, { length: 1, enabledCount: 1 }))
		],
		["more enabled rows than rows", () => withHost((h) => rows(h, { enabledCount: 9 }))],
		["the rows of another archetype", () => withHost((h) => rows(h, { archetypeId: 77 }))],
		["two entities in one row", () => withSlot(2, 0, 1)],
		["an entity in no archetype of the save", () => withSlot(1, 0, 77)],
		["an entity past the last row", () => withSlot(2, 0, 9)],
		["an archetype with one row more", () => withHost((h) => rows(h, { length: 6 }))],
		["another member in the visit order", () => withOrder((o) => o.members[0].fill(5))]
	])("a save whose parts contradict each other: %s", (_, damaged) => {
		const w = live();
		const before = w.ecs.snapshots.capture();
		expect(() => w.ecs.snapshots.restore(damaged())).toThrow(ECSRestoreError);
		expect(Buffer.compare(w.ecs.snapshots.capture(), before)).toBe(0);
	});

	// contract: SAVE-5
	it("a free slot with a plain generation loads, as an older version saved it", () => {
		const w = live();
		w.ecs.snapshots.restore(withSlot(0, FREE, 0));
		expect(w.ecs.isAlive(createEntityId(FREE, 0))).toBe(false);
		expect(getEntityIndex(w.ecs.spawn())).toBe(FREE);
	});

	// contract: RESTORE-9
	it("two archetypes with the same components are refused", () => {
		const world = () => {
			const ecs = ECS.create({ deterministic: true, plugins: [snapshots()] });
			const [A, B] = [ecs.registerTag({ name: "A" }), ecs.registerTag({ name: "B" })];
			for (const tag of [A, B]) ecs.addComponent(ecs.spawn(), tag);
			return ecs;
		};
		const save = world().snapshots.capture();
		const { dense } = unframeWorldSnapshot(save);
		const view = new DataView(dense.buffer, dense.byteOffset, dense.byteLength);
		const { layoutDescriptorOff } = readStoreHeader(view);
		const last = layoutDescriptorOff + 2 * archetypeDescriptorBytes(0);
		const mask = last + ARCHETYPE_DESCRIPTOR_OFFSETS.component_mask;
		expect(view.getUint32(mask, true)).toBe(2);
		view.setUint32(mask, 1, true);
		expect(() => world().snapshots.restore(save)).toThrow(ECSRestoreError);
	});

	// contract: RESTORE-4
	it.each([
		["another size", [{ id: 7, name: "seven", bytes: 32, init: () => {} }]],
		["no region", []]
	])("a save with other memory regions: %s", (_, regions) => {
		const world = (list: { id: number; name: string; bytes: number; init: () => void }[]) =>
			ECS.create({
				deterministic: true,
				memory: { entities: 16 },
				regions: list,
				plugins: [snapshots()]
			});
		const save = world([{ id: 7, name: "seven", bytes: 16, init: () => {} }]).snapshots.capture();
		expect(() => world(regions).snapshots.restore(save)).toThrow(/region/);
	});
});
