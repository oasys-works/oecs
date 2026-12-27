/**
 * The engine puts teeth on the determinism opt-in's float ban.
 *
 * A `{ deterministic: true }` world exists to keep per-tick `stateHash` in
 * agreement across hosts. `f32` or `f64` columns break that. Hosts round a
 * float operation to different last bits, so registering
 * one on a deterministic world now throws `NON_DETERMINISTIC_COLUMN_TYPE` at
 * registration time, rather than surfacing as a silent cross-host divergence.
 * Non-deterministic worlds are unaffected (floats stay allowed).
 */
import { describe, expect, it } from "vitest";
import { ECS } from "../../ecs";
import { ECS_ERROR, isEcsError } from "../../utils/error";
import { relations } from "../../../../plugins/relations";

function expectRejected(fn: () => void, field: string): void {
	let err: unknown;
	expect(fn).toThrow();
	try {
		fn();
	} catch (e) {
		err = e;
	}
	expect(isEcsError(err)).toBe(true);
	if (isEcsError(err)) {
		expect(err.category).toBe(ECS_ERROR.NON_DETERMINISTIC_COLUMN_TYPE);
		expect(err.message).toContain(`"${field}"`); // names the offending field
	}
}

describe("determinism float-column guard", () => {
	// contract: COMP-5
	it("rejects an f64 dense field on a deterministic world (record syntax), naming the field", () => {
		const world = new ECS({ deterministic: true });
		expectRejected(() => world.registerComponent({ x: "i32", heat: "f64" }), "heat");
	});

	// contract: COMP-5
	it("rejects an f32 dense field on a deterministic world", () => {
		const world = new ECS({ deterministic: true });
		expectRejected(() => world.registerComponent({ temp: "f32" }), "temp");
	});

	it("rejects the array-shorthand f64 default on a deterministic world", () => {
		const world = new ECS({ deterministic: true });
		// No explicit type ⇒ the shorthand defaults to "f64", the footgun the guard closes.
		expectRejected(() => world.registerComponent(["x", "y"]), "x");
	});

	it("allows the array shorthand with an explicit integer type on a deterministic world", () => {
		const world = new ECS({ deterministic: true });
		expect(() => world.registerComponent(["x", "y"], "i32")).not.toThrow();
	});

	// contract: COMP-5
	it("rejects an f64 sparse field on a deterministic world, naming it a sparse component", () => {
		const world = new ECS({ deterministic: true });
		let err: unknown;
		try {
			world.registerComponent({ ready_at: "f64" }, { storage: "sparse" });
		} catch (e) {
			err = e;
		}
		expect(isEcsError(err)).toBe(true);
		if (isEcsError(err)) {
			expect(err.category).toBe(ECS_ERROR.NON_DETERMINISTIC_COLUMN_TYPE);
			expect(err.message).toContain("sparse component");
			expect(err.message).toContain('"ready_at"');
		}
	});

	it("allows integer dense and sparse columns on a deterministic world", () => {
		const world = new ECS({ deterministic: true });
		expect(() =>
			world.registerComponent({ x: "i32", y: "i16", flags: "u8", id: "u32" })
		).not.toThrow();
		expect(() => world.registerComponent({ ready_at: "i32" }, { storage: "sparse" })).not.toThrow();
		expect(() => world.registerTag()).not.toThrow();
	});

	it("leaves non-deterministic worlds unaffected, floats still allowed (dense + sparse + shorthand)", () => {
		const world = new ECS(); // default: deterministic = false
		expect(() => world.registerComponent({ x: "f64", y: "f64" })).not.toThrow();
		expect(() => world.registerComponent(["vx", "vy"])).not.toThrow(); // f64 default
		expect(() => world.registerComponent({ cooldown: "f32" }, { storage: "sparse" })).not.toThrow();
		expect(world.snapshots.deterministic).toBe(false);
	});

	it("rejecting a registration leaves no partial state, a retry with an integer type succeeds", () => {
		const world = new ECS({ deterministic: true });
		expect(() => world.registerComponent({ heat: "f64" })).toThrow();
		// The failed registration must not have consumed a component id or pushed
		// metas. The corrected one registers cleanly and is usable.
		const Cell = world.registerComponent({ heat: "i32" });
		const e = world.spawn();
		world.addComponent(e, Cell, { heat: 7 });
		expect(world.getField(e, Cell, "heat")).toBe(7);
	});
});

describe("the ids after a refused registration", () => {
	// contract: COMP-6
	it("the component after a refused one takes the id that the refused one would have had", () => {
		const world = new ECS({ deterministic: true });
		const before = world.registerComponent({ a: "i32" });
		expect(() => world.registerComponent({ b: "f64" })).toThrow();
		const after = world.registerComponent({ b: "i32" });
		expect(after.id).toBe((before.id as number) + 1);
	});
});

describe("the target of an exclusive relation in a deterministic world", () => {
	// contract: COMP-5
	it("comes back as it went in, for a high generation in an odd slot", () => {
		const world = ECS.create({ deterministic: true, plugins: [relations()] });
		const One = world.relations.register();
		const [source, , last] = [world.spawn(), world.spawn(), world.spawn()];
		world.despawn(last);
		world["_store"].entityAllocator.generations[2] = ~1500;
		const target = world.spawn();
		world.despawn(world.spawn());
		const odd = Array.from({ length: 3 }, () => world.spawn()).concat(target);
		for (const e of odd) {
			world.relations.add(source, One, e);
			expect(world.relations.targetOf(source, One)).toBe(e);
		}
		expect((target as number) > 2 ** 30).toBe(true);
	});
});

describe("the sparse ids after a refused registration", () => {
	// contract: COMP-6
	it("the sparse component after a refused one takes the id that the refused one would have had", () => {
		const world = new ECS({ deterministic: true });
		const before = world.registerComponent({ a: "i32" }, { storage: "sparse" });
		expect(() => world.registerComponent({ b: "f64" }, { storage: "sparse" })).toThrow();
		const after = world.registerComponent({ b: "i32" }, { storage: "sparse" });
		expect(after.id).toBe((before.id as number) + 1);
	});
});
