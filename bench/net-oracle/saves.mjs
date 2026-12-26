/**
 * A save of version 5, from the build before the version 6. `oldWorld` makes the world that it
 * fits. It has regions with odd sizes, and they start between two multiples of 8 bytes.
 */
import { gunzipSync } from "node:zlib";

const BYTES =
	"H4sIAAAAAAACE+3YO47UQBAG4L/9EIvwSHMEDsCjkchJNiEgYZG4AAeYgMOQIJGvtBEHICDkAEgkHAQw8oyHNdbABeb7pHJbXeVyq8N6/fKq9km+1U22SS6TdEkucnD1/MWTkqSda6b1ug55muTN/SGX2+TVdsjbOuxzfykBAAAAzkS/f94OA8qJAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADOW5OkrFYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgEmZo3EVAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMBRcQUAAABwdswDAAAA4Hzsknd1SD+NBHbJ+zqkTdLskg91yL1pf9I0TXvrX93WiXJi0tDMde38vnRdN3N92edu6mauafZH/Fg36RY91v+eojuR+7Tq+3nV98vc93jWr3/qAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA+J/Sdg/L41LLOI7jz3Ecf4zjmKbLg/Ko1HIo+jXv373Td0m6xfdNkn6OSbvuP9cco13Ewfdny/rfFzxIv1sxDQA=";

let whole = null;
export const OLD_SAVE = {
	bytes: () => (whole ??= new Uint8Array(gunzipSync(Buffer.from(BYTES, "base64")))),
	tick: 3,
	owed: 0.5
};

/** Regions of the caller, each full of its own number. */
export const regionsOf = (sizes) =>
	sizes.map((bytes, i) => ({
		id: 0x7000 + i,
		bytes,
		init: (view, at) => new Uint8Array(view.buffer, view.byteOffset + at, bytes).fill(i + 1)
	}));

/** The world of the save. The caller adds its own systems, because a save holds none. */
export function oldWorld(lib) {
	const ecs = lib.ECS.create({
		deterministic: true,
		fixedTimestep: 1,
		maxFixedSteps: 4,
		memory: { maxBytes: 4 << 20, columnCapacity: 3 },
		onWarn: () => {},
		regions: regionsOf([5, 3, 11]),
		plugins: [lib.snapshots()]
	});
	const B = ecs.registerComponent({ a: "u8", b: "u16", c: "i32" }, { name: "B" });
	const F = ecs.registerComponent({ v: "u8" }, { name: "F" });
	const rows = [];
	for (let i = 0; i < 5; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, B, { a: i, b: 300 + i, c: -i });
		if (i % 2 === 0) ecs.addComponent(e, F, { v: 9 - i });
		rows.push(e);
	}
	return { ecs, B, F, rows, steps: { count: 0 } };
}
