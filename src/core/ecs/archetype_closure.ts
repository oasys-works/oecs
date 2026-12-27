/***
 * Archetype closure. Finds every set of components that the declared spawns and
 * transitions of the systems and observers can make.
 *
 * `ECS.startup` passes the result to the archetype graph.
 ***/

import { BitSet } from "../../type_primitives";
import { isSparseDef, type ComponentDef } from "./component";
import type { SystemDescriptor } from "./system";

export function computeArchetypeClosure(descriptors: Iterable<SystemDescriptor>): BitSet[] {
	const seen = new Map<number, BitSet[]>();
	const work: BitSet[] = [];

	const tryPush = (mask: BitSet): void => {
		const h = mask.hash();
		const bucket = seen.get(h);
		if (bucket !== undefined) {
			for (let i = 0; i < bucket.length; i++) if (bucket[i].equals(mask)) return;
			bucket.push(mask);
		} else {
			seen.set(h, [mask]);
		}
		work.push(mask);
	};

	// contract: SPARSE-1
	const maskFromDefs = (defs: readonly ComponentDef[]): BitSet => {
		const m = new BitSet();
		for (let i = 0; i < defs.length; i++) if (!isSparseDef(defs[i])) m.set(defs[i].id);
		return m;
	};

	const cachedTransitions: {
		readonly whenHas: BitSet;
		readonly add?: readonly ComponentDef[];
		readonly remove?: readonly ComponentDef[];
	}[] = [];
	for (const desc of descriptors) {
		const transitions = desc.transitions;
		for (let i = 0; i < transitions.length; i++) {
			const t = transitions[i];
			cachedTransitions.push({
				whenHas: maskFromDefs(t.whenHas),
				// contract: SPARSE-1
				add: t.add?.filter((def) => !isSparseDef(def)),
				remove: t.remove?.filter((def) => !isSparseDef(def))
			});
		}
	}

	for (const desc of descriptors) {
		const spawns = desc.spawns;
		for (let i = 0; i < spawns.length; i++) tryPush(maskFromDefs(spawns[i]));
	}

	while (work.length > 0) {
		const mask = work.pop()!;
		for (let i = 0; i < cachedTransitions.length; i++) {
			const t = cachedTransitions[i];
			if (!mask.contains(t.whenHas)) continue;
			const next = mask.copy();
			if (t.add !== undefined) {
				for (let j = 0; j < t.add.length; j++) {
					next.set(t.add[j].id);
				}
			}
			if (t.remove !== undefined) {
				for (let j = 0; j < t.remove.length; j++) {
					next.clear(t.remove[j].id);
				}
			}
			tryPush(next);
		}
	}

	const out: BitSet[] = [];
	for (const bucket of seen.values()) for (let i = 0; i < bucket.length; i++) out.push(bucket[i]);
	return out;
}
