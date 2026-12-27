import { describe, expect, it } from "vitest";
import { ECS, ECS_ERROR, type ECSMemoryOptions } from "../../../../index";
import * as shared from "../../../../shared";

const PAGE = 64 * 1024;

function spawnOn(memory: WebAssembly.Memory, options: ECSMemoryOptions) {
	new Uint8Array(memory.buffer).fill(0xaa);
	const ecs = new ECS({ memory: { entities: 100, ...options } });
	const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
	ecs.spawnBundle(P({ x: 1 }));
	return ecs;
}
const ownMemory = () => new WebAssembly.Memory({ initial: 4, maximum: 64, shared: true });
const firstPage = (memory: WebAssembly.Memory) => new Uint8Array(memory.buffer, 0, PAGE);

describe("SAFE-102 a world leaves the first page of your WebAssembly.Memory alone", () => {
	it("control: on the wasm backing", () => {
		const memory = ownMemory();
		const ecs = spawnOn(memory, { backing: { wasm: { memory } } });
		expect(firstPage(memory).every((b) => b === 0xaa)).toBe(true);
		expect([ecs.wasmMemory, ecs.memoryPlan.storeBase]).toEqual([memory, PAGE]);
	});

	it("has no allocator that starts at byte 0", () => {
		expect(Object.keys(shared)).not.toContain("wasmMemoryAllocator");
	});

	it("the error for a wrong allocator names the wasm backing", () => {
		const allocator = shared.DEFAULT_SAB_ALLOCATOR as shared.InPlaceBufferAllocator;
		expect(() => new ECS({ memory: { backing: { allocator } } })).toThrow(
			expect.objectContaining({
				category: ECS_ERROR.INVALID_MEMORY_OPTIONS,
				message: expect.stringMatching(/^(?!.*wasmMemoryAllocator).*wasm: \{ memory \}/s)
			})
		);
	});
});
