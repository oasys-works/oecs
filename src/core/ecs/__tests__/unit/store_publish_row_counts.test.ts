/**
 * `Store.publishRowCounts` correctness and idempotence.
 *
 * The lockstep descriptor walk must stamp every SAB-backed
 * archetype's live `length` into its descriptor's `row_count` field
 * without allocating a per-call lookup Map. Equivalence with the prior
 * behaviour is verified by reading back the descriptor region and
 * checking each archetype's `row_count` matches `Archetype.length`.
 *
 * The publish path is gated by an internal `_rowCountsDirty`
 * flag that every mutation site sets through `_onArchShrink`, `_onArchGrow`,
 * `_onArchEnabledChange` or `_settleFlushDirty`, and that publish clears.
 * Read-only tick phases
 * call `ctx.flush()` which drains empty buffers and then invokes
 * publish. The descriptor walk must skip the work entirely when nothing
 * has changed. Verified by overwriting a descriptor's `row_count` with a
 * sentinel and confirming a no-op publish leaves the sentinel intact.
 */

import { describe, expect, it } from "vitest";
import { Store } from "../../store";
import {
	ARCHETYPE_DESCRIPTOR_OFFSETS,
	STORE_HEADER_OFFSETS,
	readLayoutDescriptorRegion
} from "../../../store";
import { ECS } from "../../ecs";
import { snapshots } from "../../../../plugins/snapshots";

const Position = { x: "f64", y: "f64" } as const;
const Velocity = { vx: "f64", vy: "f64" } as const;

function rowCountByArchId(store: Store): Map<number, number> {
	const view = store.columnStore.view;
	const regionOff = view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
	const archCount = view.getUint32(STORE_HEADER_OFFSETS.archetype_count, true);
	const region = readLayoutDescriptorRegion(view, regionOff, archCount);
	const out = new Map<number, number>();
	for (const d of region) out.set(d.archetypeId, d.rowCount);
	return out;
}

describe("Store.publishRowCounts", () => {
	// contract: STORE-13
	it("stamps live archetype length into every SAB descriptor's row_count", () => {
		const store = new Store(8);
		const Pos = store.registerComponent(Position);
		const Vel = store.registerComponent(Velocity);

		// Mix two archetypes: [Pos] with 3 rows, [Pos,Vel] with 2 rows.
		const posEntities = [];
		for (let i = 0; i < 3; i++) {
			const e = store.createEntity();
			store.addComponent(e, Pos, { x: i, y: i });
			posEntities.push(e);
		}
		const posVelEntities = [];
		for (let i = 0; i < 2; i++) {
			const e = store.createEntity();
			store.addComponent(e, Pos, { x: i, y: i });
			store.addComponent(e, Vel, { vx: i, vy: i });
			posVelEntities.push(e);
		}

		store.publishRowCounts();

		const counts = rowCountByArchId(store);
		// Every SAB-backed archetype must be represented in the descriptor region.
		for (const arch of store.columnStore.archetypes.keys()) {
			expect(counts.has(arch)).toBe(true);
		}
		// Assert the literal row counts the test arranged, 3 in the [Pos]-only
		// archetype, 2 in [Pos,Vel], not values re-derived from
		// `Archetype.length` (which `publish` itself stamps with the same rule,
		// so a shared off-by-one would pass). Locate each archetype by an
		// entity known to live in it.
		const posOnlyArch = store.getEntityArchetype(posEntities[0]).id as number;
		const posVelArch = store.getEntityArchetype(posVelEntities[0]).id as number;
		expect(posOnlyArch).not.toBe(posVelArch);
		expect(counts.get(posOnlyArch)).toBe(3);
		expect(counts.get(posVelArch)).toBe(2);
	});

	it("is a no-op when nothing has changed since the last publish", () => {
		const store = new Store(8);
		const Pos = store.registerComponent(Position);

		for (let i = 0; i < 4; i++) {
			const e = store.createEntity();
			store.addComponent(e, Pos, { x: i, y: i });
		}
		store.publishRowCounts();

		// Overwrite every descriptor's row_count with a sentinel value.
		// A real publish would clobber these. A no-op publish must not.
		const view = store.columnStore.view;
		const regionOff = view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
		const archCount = view.getUint32(STORE_HEADER_OFFSETS.archetype_count, true);
		const SENTINEL = 0xdeadbeef >>> 0;
		const descs = readLayoutDescriptorRegion(view, regionOff, archCount);
		let off = regionOff;
		for (const d of descs) {
			view.setUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.row_count, SENTINEL, true);
			// advance by descriptor size (header + column_count * column_size)
			off += 24 + d.columns.length * 16;
		}

		// No mutations between this and the previous publish, flag is clean.
		store.publishRowCounts();

		// Sentinel must survive: every descriptor still reads the sentinel.
		off = regionOff;
		for (const d of descs) {
			const rc = view.getUint32(off + ARCHETYPE_DESCRIPTOR_OFFSETS.row_count, true);
			expect(rc).toBe(SENTINEL);
			off += 24 + d.columns.length * 16;
		}
	});

	// contract: BACKEND-2
	it("re-marks dirty after deferred destroy + flush, re-stamps on next publish", () => {
		const store = new Store(8);
		const Pos = store.registerComponent(Position);
		const entities = [];
		for (let i = 0; i < 5; i++) {
			const e = store.createEntity();
			store.addComponent(e, Pos, { x: i, y: i });
			entities.push(e);
		}
		store.publishRowCounts();
		expect(rowCountByArchId(store).get(store.getEntityArchetype(entities[0]).id as number)).toBe(5);

		// Defer-destroy two. Flush. Publish. Descriptor row_count must drop.
		store.destroyEntityDeferred(entities[0]);
		store.destroyEntityDeferred(entities[1]);
		store.flushDestroys();
		store.publishRowCounts();
		expect(rowCountByArchId(store).get(store.getEntityArchetype(entities[2]).id as number)).toBe(3);
	});

	// contract: BACKEND-2
	it("re-marks dirty after immediate destroyEntity, re-stamps on next publish", () => {
		const store = new Store(8);
		const Pos = store.registerComponent(Position);
		const entities = [];
		for (let i = 0; i < 4; i++) {
			const e = store.createEntity();
			store.addComponent(e, Pos, { x: i, y: i });
			entities.push(e);
		}
		store.publishRowCounts();
		const archId = store.getEntityArchetype(entities[0]).id as number;
		expect(rowCountByArchId(store).get(archId)).toBe(4);

		// Immediate-mode destroy takes its own path to `_onArchShrink`, and it
		// must still flag row counts dirty. Otherwise the SAB descriptor keeps
		// the pre-destroy count, and a WASM tick reading it loops over a freed
		// slot.
		store.destroyEntity(entities[0]);
		store.publishRowCounts();
		expect(rowCountByArchId(store).get(archId)).toBe(3);
	});
});

describe("Store.publishRowCounts, the changes that move no row", () => {
	const enabledOf = (store: Store, archId: number): number[] => {
		const { view } = store.columnStore;
		const off = view.getUint32(STORE_HEADER_OFFSETS.layout_descriptor_off, true);
		const count = view.getUint32(STORE_HEADER_OFFSETS.archetype_count, true);
		return readLayoutDescriptorRegion(view, off, count)
			.filter((d) => d.archetypeId === archId)
			.flatMap((d) => [d.rowCount, d.enabledCount]);
	};

	// contract: BACKEND-2
	it("writes the enabled count again after a disable and after an enable", () => {
		const store = new Store(8);
		const Pos = store.registerComponent(Position);
		const [a, b] = [store.createEntity(), store.createEntity()];
		for (const e of [a, b]) store.addComponent(e, Pos, { x: 0, y: 0 });
		const archId = store.getEntityArchetype(a).id as number;
		store.publishRowCounts();
		expect(enabledOf(store, archId)).toEqual([2, 2]);
		store.disableEntity(a);
		store.publishRowCounts();
		expect(enabledOf(store, archId)).toEqual([2, 1]);
		store.enableEntity(a);
		store.publishRowCounts();
		expect(enabledOf(store, archId)).toEqual([2, 2]);
	});

	// contract: ROW-6, BACKEND-2
	it("writes the counts again after a restore and after the columns leave their memory", () => {
		const world = ECS.create({ deterministic: true, plugins: [snapshots()] });
		const Pos = world.registerComponent({ x: "i32" });
		const ids = [1, 2, 3].map((x) => world.spawnBundle(Pos({ x })));
		const store = (world as unknown as { _store: Store })._store;
		const arch = store.getEntityArchetype(ids[0]);
		world.startup();
		world.update(0);
		const save = world.snapshots.capture();
		world.despawn(ids[2]).despawn(ids[1]);
		world.update(0);
		expect(enabledOf(store, arch.id as number)).toEqual([1, 1]);
		world.snapshots.restore(save);
		store.publishRowCounts();
		expect(enabledOf(store, arch.id as number)).toEqual([3, 3]);

		store.leaveColumns([arch]);
		store.publishRowCounts();
		expect(enabledOf(store, arch.id as number)).toEqual([3, 3]);
		world.setField(ids[0], Pos, "x", 9);
		for (let i = 0; i < 5000; i++) world.spawnBundle(Pos({ x: 0 }));
		expect(world.getField(ids[0], Pos, "x")).toBe(9);
	});

	// contract: ROW-7
	it("writes 0 for an archetype with rows and no columns", () => {
		const store = new Store(8);
		const Mark = store.registerComponent({});
		const e = store.createEntity();
		store.addComponent(e, Mark);
		store.publishRowCounts();
		const arch = store.getEntityArchetype(e);
		expect(arch.length).toBe(1);
		expect(enabledOf(store, arch.id as number)).toEqual([0, 0]);
	});
});
