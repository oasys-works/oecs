/***
 * The debug names of components, for error messages and traces. `component_registry.ts`
 * sets a name when a world registers a component.
 ***/

import { isSparseDef, SPARSE_ID_BASE, type ComponentHandle } from "./component";

// contract: TRACE-6
const componentNames = new WeakMap<object, string>();

export function setComponentDebugName(def: ComponentHandle, name: string): void {
	componentNames.set(def as object, name);
}

export function componentDebugName(def: ComponentHandle): string | undefined {
	return componentNames.get(def as object);
}

export function componentLabel(def: ComponentHandle): string {
	const name = componentNames.get(def as object);
	const id = isSparseDef(def)
		? `sparse component ${(def.id as number) - SPARSE_ID_BASE}`
		: `component ${def.id}`;
	return name !== undefined ? `'${name}' (${id})` : id;
}
