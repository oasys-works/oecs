/** RES-5: `updateField` returns the value that the world holds after the call. */

import { describe, expect, it } from "vitest";
import { ECS, SCHEDULE } from "../../../../index";

const CASES = {
	"i8 wraps": ["i8", 300, 44],
	"i32 drops the fraction": ["i32", 2.75, 2],
	"u8 drops the fraction": ["u8", 7.5, 7],
	"f32 rounds": ["f32", 0.1, Math.fround(0.1)],
	"control: a value that fits": ["i32", 12, 12],
	"control: f64 holds every number": ["f64", 0.1, 0.1]
} as const;

describe.each(["dense", "sparse"] as const)("updateField on a %s component", (kind) => {
	describe.each(Object.keys(CASES) as (keyof typeof CASES)[])("%s", (name) => {
		const [type, written, stored] = CASES[name];

		function build() {
			const ecs = new ECS({ memory: { maxBytes: 4 << 20 } });
			const C =
				kind === "dense"
					? ecs.registerComponent({ v: type }, { name: "C" })
					: ecs.registerComponent({ v: type }, { name: "C", storage: "sparse" });
			const e = ecs.spawn();
			ecs.addComponent(e, C, { v: 1 });
			return { ecs, C, e };
		}

		// contract: COMP-10
		it("on ecs", () => {
			const { ecs, C, e } = build();
			const result = ecs.updateField(e, C, "v", () => written);
			expect(result).toBe(ecs.getField(e, C, "v"));
			expect(result).toBe(stored);
		});

		// contract: COMP-10
		it("on ctx", () => {
			const { ecs, C, e } = build();
			let result: number | undefined;
			ecs.addSystems(
				SCHEDULE.UPDATE,
				ecs.registerSystem({
					reads: [],
					writes: [C],
					fn: (ctx) => void (result = ctx.updateField(e, C, "v", () => written))
				})
			);
			ecs.startup();
			ecs.update(0);
			expect(result).toBe(ecs.getField(e, C, "v"));
			expect(result).toBe(stored);
		});
	});
});
