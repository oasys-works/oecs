/***
 * The members that a world holds for the plugins of this package, and the way a
 * facade gets onto the world.
 *
 * `ECS` puts the slots on each new world and calls the two functions for each
 * plugin in its list. The world is a plain object here, because `plugin.ts` and
 * `ecs.ts` name the types of a world and import each other.
 ***/

import { ECSError, ECS_ERROR } from "./utils/error";
import { pluginMissingError } from "./utils/plugin_error";

// contract: PLUGIN-4
function reservePluginSlot(plugin: string): object {
	return Object.freeze(
		new Proxy(Object.freeze({}), {
			get(_target: object, key: string | symbol): unknown {
				if (
					typeof key === "symbol" ||
					key in Object.prototype ||
					key === "toJSON" ||
					key === "then"
				) {
					return Reflect.get(Object.prototype, key);
				}
				throw pluginMissingError(plugin, `ecs.${plugin}.${key}`);
			}
		})
	);
}

export const MISSING_RELATIONS: object = reservePluginSlot("relations");
export const MISSING_EVENTS: object = reservePluginSlot("events");
export const MISSING_WORKERS: object = reservePluginSlot("workers");

// contract: PLUGIN-3
const PLUGIN_RESERVED_SLOTS: readonly string[] = [
	"relations",
	"events",
	"observe",
	"snapshots",
	"transact",
	"workers"
];

// contract: PLUGIN-4
export function missingObserve(): never {
	throw pluginMissingError("observers", "ecs.observe");
}

// contract: PLUGIN-4
export function missingTransact(): never {
	throw pluginMissingError("snapshots", "ecs.transact");
}

const isRoot = (proto: object | null): boolean =>
	proto === null || Object.getPrototypeOf(proto) === null;

// contract: PLUGIN-2
function surfaceMembers(surface: object): Map<string, PropertyDescriptor> {
	const members = new Map(Object.entries(Object.getOwnPropertyDescriptors(surface)));
	for (const [key, member] of members) if (!member.enumerable) members.delete(key);
	let from: object | null = Object.getPrototypeOf(surface);
	for (; !isRoot(from); from = Object.getPrototypeOf(from))
		for (const [key, member] of Object.entries(Object.getOwnPropertyDescriptors(from)))
			if (key !== "constructor" && !members.has(key)) members.set(key, member);
	return members;
}

// contract: PLUGIN-2
export function addPluginSurface(world: object, surface: object): void {
	if (isRoot(Object.getPrototypeOf(surface))) {
		Object.assign(world, surface);
		return;
	}
	const from = surface as Record<string, unknown>;
	for (const [key, { value }] of surfaceMembers(surface)) {
		const method = typeof value === "function" && !Object.hasOwn(from, key);
		Object.defineProperty(world, key, {
			configurable: true,
			enumerable: true,
			...(method
				? { value: value.bind(from), writable: true }
				: { get: () => from[key], set: (next) => void (from[key] = next) })
		});
	}
}

// contract: PLUGIN-3
export function assertPluginSurface(world: object, plugin: string, surface: object): void {
	for (const key of surfaceMembers(surface).keys()) {
		if (PLUGIN_RESERVED_SLOTS.indexOf(key) >= 0) continue;
		if (key in world) {
			throw new ECSError(
				ECS_ERROR.PLUGIN_SURFACE_COLLISION,
				`the ${plugin} plugin contributes ${key}, and the world already carries that member. Rename the member the plugin adds`,
				{ plugin, key }
			);
		}
	}
}
