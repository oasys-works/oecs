/***
 * The visit order of the sparse stores and of the relation sources.
 *
 * A query over a sparse component and `forEachSource` walk in the order of the
 * adds, and the sparse section is in entity order. A system that depends on the
 * walk would leave the run it was saved from without this section.
 *
 * Every word is a little-endian u32:
 *   [storeCount] then, per store, [n][entity index × n]
 *   [relationCount] then, per relation, [targetCount]
 *     then, per target with two or more sources, [target][n][source id × n]
 *
 * Cold path.
 ***/

import type { SourceOrder } from "../../core/ecs/relation";
import { ECSRestoreError } from "../../core/ecs/utils/error";

export interface VisitOrder {
	readonly members: readonly Uint32Array[];
	readonly sources: readonly (readonly SourceOrder[])[];
}

export function serializeVisitOrder({ members, sources }: VisitOrder): Uint8Array {
	let words = 2;
	for (const list of members) words += 1 + list.length;
	for (const targets of sources) {
		words += 1;
		for (const { ids } of targets) words += 2 + ids.length;
	}
	const out = new Uint8Array(words * 4);
	const view = new DataView(out.buffer);
	let off = 0;
	const put = (word: number): void => {
		view.setUint32(off, word, true);
		off += 4;
	};
	put(members.length);
	for (const list of members) {
		put(list.length);
		for (let i = 0; i < list.length; i++) put(list[i]);
	}
	put(sources.length);
	for (const targets of sources) {
		put(targets.length);
		for (const { target, ids } of targets) {
			put(target);
			put(ids.length);
			for (let i = 0; i < ids.length; i++) put(ids[i]);
		}
	}
	return out;
}

export function parseVisitOrder(bytes: Uint8Array): VisitOrder {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let off = 0;
	const need = (words: number): void => {
		if (off + words * 4 > bytes.byteLength)
			throw new ECSRestoreError(`visit-order section truncated at byte ${off}`);
	};
	const get = (): number => {
		need(1);
		const word = view.getUint32(off, true);
		off += 4;
		return word;
	};
	const list = (): Uint32Array => {
		const n = get();
		need(n);
		const out = new Uint32Array(n);
		for (let i = 0; i < n; i++) out[i] = get();
		return out;
	};
	const repeat = <T>(read: () => T): T[] => {
		const n = get();
		need(n);
		return Array.from({ length: n }, read);
	};
	const members = repeat(list);
	const sources = repeat(() => repeat((): SourceOrder => ({ target: get(), ids: list() })));
	if (off !== bytes.byteLength) {
		throw new ECSRestoreError(
			`visit-order section has ${bytes.byteLength - off} trailing bytes after its last list`
		);
	}
	return { members, sources };
}
