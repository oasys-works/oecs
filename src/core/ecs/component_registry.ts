/***
 * Component registry. The checks of a registration, and the metadata that a
 * component id stands for.
 *
 * `Store` owns the list of metadata, and the position in it is the component id.
 ***/

import { ECSError, ECS_ERROR } from "./utils/error";
import { setComponentDebugName } from "./debug_names";
import { fieldGids, RESERVED_FIELD_NAMES } from "./ref";
import {
	asComponentId,
	createComponentDef,
	type ComponentDef,
	type ComponentHandle
} from "./component";
import type { ComponentMeta } from "./store_types";
import { STORE_DESCRIPTOR_COMPONENT_LIMIT } from "../store/descriptor";
import type { TypedArrayTag } from "../../type_primitives";

// contract: REF-5
export function assertFieldNamesFree(fieldNames: readonly string[], kind: string): void {
	for (let i = 0; i < fieldNames.length; i++) {
		if (RESERVED_FIELD_NAMES.includes(fieldNames[i])) {
			throw new ECSError(
				ECS_ERROR.FIELD_NOT_REGISTERED,
				`Cannot register ${kind} field "${fieldNames[i]}": the name is reserved for the ` +
					`state of a ref or cursor. Rename the field.`,
				{ field: fieldNames[i], kind }
			);
		}
	}
}

// contract: COMP-5
export function assertDeterministicFieldTypes(
	deterministic: boolean,
	fieldNames: readonly string[],
	fieldTypes: readonly TypedArrayTag[],
	kind: string
): void {
	if (!deterministic) return;
	for (let i = 0; i < fieldTypes.length; i++) {
		const t = fieldTypes[i];
		if (t === "f32" || t === "f64") {
			throw new ECSError(
				ECS_ERROR.NON_DETERMINISTIC_COLUMN_TYPE,
				`Cannot register ${kind} field "${fieldNames[i]}" as "${t}" on a ` +
					`{ deterministic: true } world: floating-point columns round differently ` +
					`across hosts, breaking cross-host stateHash agreement. Use an integer ` +
					`type (e.g. "i32"), or represent fractional quantities as fixed-point ` +
					`(Q16.16). The array shorthand defaults to "f64", so pass an explicit ` +
					`integer type there.`,
				{ field: fieldNames[i], type: t, kind }
			);
		}
	}
}

// contract: COMP-6
export function appendComponentMeta<S extends Record<string, TypedArrayTag>>(
	metas: ComponentMeta[],
	deterministic: boolean,
	schema: S,
	name?: string
): ComponentDef<S> {
	// contract: COMP-4
	if (metas.length >= STORE_DESCRIPTOR_COMPONENT_LIMIT) {
		throw new ECSError(
			ECS_ERROR.COMPONENT_LIMIT_EXCEEDED,
			`registerComponent exceeds the dense component limit of ` +
				`${STORE_DESCRIPTOR_COMPONENT_LIMIT}, because the archetype descriptor mask is ` +
				`that many bits wide. Register this component with { storage: "sparse" }, ` +
				`which costs no mask bit.`,
			{ componentCount: metas.length, limit: STORE_DESCRIPTOR_COMPONENT_LIMIT }
		);
	}
	const fieldNames = Object.keys(schema);
	const fieldTypes: TypedArrayTag[] = new Array(fieldNames.length);
	// contract: COMP-8
	const fieldIndex: Record<string, number> = Object.create(null);
	for (let i = 0; i < fieldNames.length; i++) {
		fieldIndex[fieldNames[i]] = i;
		fieldTypes[i] = schema[fieldNames[i]];
	}
	assertFieldNamesFree(fieldNames, "component");
	assertDeterministicFieldTypes(deterministic, fieldNames, fieldTypes, "component");
	const id = asComponentId(metas.length);
	metas.push({
		name,
		fieldNames,
		fieldIndex,
		fieldTypes,
		fieldGid: fieldGids(fieldNames, fieldTypes),
		obsAdd: false,
		obsRem: false,
		obsDisable: false,
		obsEnable: false,
		rowTicks: false,
		trackDirty: false,
		drainTick: 0,
		scanTick: 0,
		listCap: 0,
		lastDrainRun: 0
	});
	const def = createComponentDef<S>(id);
	if (name !== undefined) setComponentDebugName(def, name);
	return def;
}

export function componentMetaLabel(metas: readonly ComponentMeta[], cid: number): string {
	const name = metas[cid]?.name;
	return name !== undefined ? `'${name}' (component ${cid})` : `component ${cid}`;
}

export function fieldIdOfMeta(
	metas: readonly ComponentMeta[],
	def: ComponentHandle,
	fieldName: string
): number {
	const cid = def.id;
	const meta = metas[cid];
	if (meta === undefined) {
		throw new ECSError(
			ECS_ERROR.COMPONENT_NOT_REGISTERED,
			`fieldId: component ${cid} is not registered`
		);
	}
	const idx = meta.fieldIndex[fieldName];
	if (idx === undefined) {
		throw new ECSError(
			ECS_ERROR.FIELD_NOT_REGISTERED,
			`fieldId: component ${cid} has no field "${fieldName}"`
		);
	}
	return idx;
}
