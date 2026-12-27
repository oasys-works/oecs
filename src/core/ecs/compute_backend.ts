/**
 * Compute backend. The interface of code outside TypeScript that runs systems,
 * such as a compiled module.
 *
 * `ECS.attachBackend` attaches one, a system names its part of it with
 * `backendHandle`, and `schedule.ts` calls it. The backend hears of the layout of
 * the shared store through `store_layout_listener.ts`.
 */

import { Brand } from "../../type_primitives";
import type { StoreLayoutListener } from "./store_layout_listener";

/**
 * An opaque token identifying one of a backend's entry points (one
 * "backend-system"). The engine **never interprets** it, the backend mints it
 * and is the only thing that maps it back to a concrete computation. Carried on
 * `SystemConfig.backendHandle` and handed verbatim to `ComputeBackend.run`.
 *
 * Branded so a stray `number` can't be mistaken for a handle. Consumers mint
 * one by casting (the backend owns the id space, like flecs's `run` function
 * pointer or a small index into the backend's entry table).
 */
export type BackendSystemHandle = Brand<number, "backend_system_handle">;

/**
 * The engine-side contract a compute backend implements. Composes
 * `StoreLayoutListener` (the already-clean SAB handshake, `setLayout` is called
 * once on attach to seed the layout and again after every SAB grow and extend) with
 * a single generic `run` entry point.
 *
 * A backend is attached opt-in via `ECS.attachBackend(backend)`, which also
 * subscribes it as a layout listener, so a backend re-walks the layout on attach
 * and republish for free.
 */
export interface ComputeBackend extends StoreLayoutListener {
	/**
	 * Execute the backend-system identified by `handle`. Called by the
	 * `Schedule` in place of the system's `fn` closure, inside the same
	 * `accessCheck` span, so the system's declared `writes` authorise whatever
	 * shared-memory columns the backend mutates, exactly as a TS body that calls
	 * out to the backend would be authorised today.
	 *
	 * `handle` is opaque to the engine. It is one the backend minted and the
	 * engine merely round-trips from `SystemConfig.backendHandle`.
	 *
	 * `deltaTime` is the seconds the phase runs with, the same value a TS body
	 * receives. A module body needs it, and it is not in the store bytes, so it
	 * travels as a call argument. `tick` is the world's frame tick, the count of
	 * `update()` calls so far, and it is not in the bytes either. A backend that
	 * stamps its own frame state reads it here rather than counting calls, which
	 * would drift on a frame that runs the phase more than once.
	 *
	 * The engine publishes the descriptor row counts before this call when a
	 * mutation left them stale, so a module that walks the descriptors sees the
	 * live row count of every archetype.
	 */
	run(handle: BackendSystemHandle, deltaTime: number, tick: number): void;
}
