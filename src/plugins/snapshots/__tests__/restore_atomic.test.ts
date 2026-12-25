import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import type { EntityID } from "../../../core/ecs/entity";
import { SparseRestoreError } from "../../../core/restore_errors";
import { relations } from "../../relations";
import { snapshots } from "../index";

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

function sections(save: Uint8Array) {
	const v = new DataView(save.buffer, save.byteOffset, save.byteLength);
	const sparse = 28 + v.getUint32(8, true);
	return { sparseData: sparse + 8, relation: sparse + 8 + v.getUint32(sparse, true) };
}

const AT = sections(SAVE);

function patched(offset: number, value: number): Uint8Array {
	const out = SAVE.slice();
	new DataView(out.buffer).setUint32(offset, value, true);
	return out;
}

describe("a refused restore changes nothing", () => {
	it.each([
		["a wrong relation count", AT.relation, 77],
		["a wrong cardinality flag", AT.relation + 4, 1],
		["a sparse store with a wrong field count", AT.sparseData + 4, 9]
	])("%s", (_, offset, value) => {
		const w = live();
		const before = w.ecs.snapshots.capture();
		expect(() => w.ecs.snapshots.restore(patched(offset, value))).toThrow(SparseRestoreError);
		expect(w.ecs.snapshots.capture()).toEqual(before);
	});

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
