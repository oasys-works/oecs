/**
 * The entry of the shared memory profile, `@oasys/oecs/shared`: the allocators for a
 * world on a `SharedArrayBuffer`, and the types for an allocator of your own.
 *
 * It takes them from `core/store`. A world gets one through `memory.backing`.
 *
 * @module
 */

// contract: PACKAGE-4
export {
	growableSabAllocator,
	fixedSabAllocator,
	DEFAULT_SAB_ALLOCATOR,
	SabUnavailableError
} from "./core/store";
export type { BufferAllocator, InPlaceBufferAllocator } from "./core/store";
