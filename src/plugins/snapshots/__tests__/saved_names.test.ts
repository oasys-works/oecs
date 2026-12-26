/**
 * The names in a save. A save writes them as UTF-8, and a world has to know
 * its own names again.
 */

import { describe, expect, it } from "vitest";
import { ECS } from "../../../core/ecs/ecs";
import { eventKey } from "../../../core/ecs/event";
import { SCHEDULE } from "../../../core/ecs/phase";
import { ECSRestoreError } from "../../../core/ecs/utils/error";
import { events } from "../../events";
import { snapshots } from "..";
import { parseHostState } from "../resume";

const NAMES = [
	["a byte order mark at the start", "\uFEFFgrid"],
	["the first half of a surrogate pair", "a\uD800"],
	["the second half of a surrogate pair", "\uDC00a"],
	["a whole surrogate pair", "a\u{1F600}"]
] as const;

describe.each(NAMES)("a name with %s", (_, name) => {
	// contract: EVENT-21
	it("of a plugin store loads into its own world", () => {
		let held = 0;
		const ecs = ECS.create({
			deterministic: true,
			plugins: [
				snapshots(),
				{
					name: "grid",
					install(host) {
						host.registerStorage({
							name,
							purge() {},
							hash: (h) => h,
							capture: () => Uint8Array.of(held),
							restore: (bytes) => void (held = bytes[0])
						});
						return {};
					}
				}
			]
		});
		held = 7;
		const save = ecs.snapshots.capture();
		held = 0;
		ecs.snapshots.restore(save);
		expect(held).toBe(7);
	});

	// contract: EVENT-21
	it("of a system, an event and a field keeps the events that wait", () => {
		const warnings: string[] = [];
		const ecs = ECS.create({
			deterministic: true,
			plugins: [events(), snapshots()],
			onWarn: (text) => void warnings.push(text)
		});
		const Hit = eventKey<Record<string, number>>(name);
		ecs.events.register(Hit, [name] as never);
		const got: number[] = [];
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({
				name,
				reads: [],
				writes: [],
				fn: (ctx) => {
					const hits = ctx.readEvents(Hit) as unknown as Record<string, number[]>;
					got.push(...hits[name]);
				}
			})
		);
		ecs.startup();
		ecs.update(1);
		ecs.events.emit(Hit, { [name]: 5 });
		const save = ecs.snapshots.capture();
		ecs.update(1);
		ecs.snapshots.restore(save);
		ecs.update(1);
		expect(got).toEqual([5, 5]);
		expect(warnings).toEqual([]);
	});
});

describe("a damaged count in the host section", () => {
	// contract: RESTORE-17
	it.each([
		["free slots", 3],
		["archetypes", 4]
	])("of %s refuses before it takes memory for them", (_, word) => {
		const bytes = new Uint8Array(20);
		new DataView(bytes.buffer).setUint32(word * 4, 0x7fff_ffff, true);
		expect(() => parseHostState(bytes)).toThrow(ECSRestoreError);
		expect(() => parseHostState(bytes)).toThrow(/truncated: need \d{10,} more bytes/);
	});
});
