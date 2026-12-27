/** The version before this one has no count of the fixed steps. */
import { describe, expect, it } from "vitest";
import {
	HASH_VERSION_5,
	SAVE_VERSION_5,
	worldOfVersion5
} from "../../../core/ecs/__tests__/fixtures/save_version_5";

describe("a save of version 5", () => {
	// contract: SAVE-5
	it("loads with its rows, its clock and its events", () => {
		expect(new DataView(SAVE_VERSION_5.buffer).getUint32(4, true)).toBe(5);
		const w = worldOfVersion5();
		const { ecs, Pos, Mark, Likes } = w;
		ecs.startup();
		ecs.snapshots.restore(SAVE_VERSION_5);
		expect(ecs.snapshots.stateHash()).toBe(HASH_VERSION_5);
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
		w.now = 3;
		ecs.events.emit(w.Hit, { n: 3 });
		// The save holds half a step, so this frame ends it.
		ecs.update(0.125);
		expect(w.got).toEqual([
			["step", 2, 3],
			["frame", 3],
			["late", 3]
		]);
		expect([ecs.fixedAlpha, w.warnings]).toEqual([0, []]);
	});
});
