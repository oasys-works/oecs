/***
 * The queries of a world with their component masks, and the archetypes that match
 * each of them.
 *
 * `Store` owns one. `ECS` registers each new query here, and `archetype_graph.ts`
 * passes in each new archetype. The registry reads the graph through the host
 * interface below.
 ***/

import type { BitSet } from "../../type_primitives";
import { BITS_PER_WORD_MASK, BITS_PER_WORD_SHIFT } from "../../type_primitives";
import type { Archetype, ArchetypeID } from "./archetype";
import { insertCanonical } from "./archetype_graph";
import type { Query } from "./query";

export interface QueryRegistryHost {
	readonly archetypes: () => readonly Archetype[];
	readonly componentIndex: () => readonly ArchetypeID[][];
	readonly archetypeAt: (id: ArchetypeID) => Archetype;
}

interface RegisteredQuery {
	includeMask: BitSet;
	excludeMask: BitSet | null;
	anyOfMask: BitSet | null;
	result: Archetype[];
	query: Query<any> | null;
}

export class QueryRegistry {
	private readonly _registered: RegisteredQuery[] = [];
	private readonly _host: QueryRegistryHost;

	constructor(host: QueryRegistryHost) {
		this._host = host;
	}

	public matching(required: BitSet, excluded?: BitSet, anyOf?: BitSet): readonly Archetype[] {
		const words = required.words;
		let hasAnyBit = false;
		for (let i = 0; i < words.length; i++) {
			if (words[i] !== 0) {
				hasAnyBit = true;
				break;
			}
		}
		if (!hasAnyBit) {
			const archs = this._host.archetypes();
			const result: Archetype[] = [];
			for (let i = 0; i < archs.length; i++) {
				const arch = archs[i];
				if ((!excluded || !arch.mask.overlaps(excluded)) && (!anyOf || arch.mask.overlaps(anyOf))) {
					result.push(arch);
				}
			}
			return result;
		}

		const componentIndex = this._host.componentIndex();
		let smallestSet: readonly ArchetypeID[] | undefined;
		let hasEmpty = false;
		for (let wi = 0; wi < words.length; wi++) {
			let word = words[wi];
			if (word === 0) continue;
			const base = wi << BITS_PER_WORD_SHIFT;
			while (word !== 0) {
				const t = word & (-word >>> 0);
				const bit = base + (BITS_PER_WORD_MASK - Math.clz32(t));
				word ^= t;
				const bucket = componentIndex[bit];
				if (bucket === undefined || bucket.length === 0) {
					hasEmpty = true;
					break;
				}
				if (!smallestSet || bucket.length < smallestSet.length) smallestSet = bucket;
			}
			if (hasEmpty) break;
		}
		if (hasEmpty || !smallestSet) return [];

		const result: Archetype[] = [];
		for (let i = 0; i < smallestSet.length; i++) {
			const arch = this._host.archetypeAt(smallestSet[i]);
			if (
				arch.matches(required) &&
				(!excluded || !arch.mask.overlaps(excluded)) &&
				(!anyOf || arch.mask.overlaps(anyOf))
			) {
				result.push(arch);
			}
		}
		return result;
	}

	public register(include: BitSet, exclude?: BitSet, anyOf?: BitSet): Archetype[] {
		const result = this.matching(include, exclude, anyOf) as Archetype[];
		// contract: QUERY-2
		this._registered.push({
			includeMask: include.copy(),
			excludeMask: exclude ? exclude.copy() : null,
			anyOfMask: anyOf ? anyOf.copy() : null,
			result,
			query: null
		});
		// contract: QUERY-1
		return result;
	}

	public updateRef(result: Archetype[], query: Query<any>): void {
		const registered = this._registered;
		for (let i = 0; i < registered.length; i++) {
			if (registered[i].result === result) {
				registered[i].query = query;
				return;
			}
		}
	}

	// contract: QUERY-1
	public fanIn(archetype: Archetype): void {
		const registered = this._registered;
		for (let i = 0; i < registered.length; i++) {
			const rq = registered[i];
			if (
				archetype.matches(rq.includeMask) &&
				(!rq.excludeMask || !archetype.mask.overlaps(rq.excludeMask)) &&
				(!rq.anyOfMask || archetype.mask.overlaps(rq.anyOfMask))
			) {
				// contract: ARCH-1
				insertCanonical(rq.result, archetype);
			}
		}
	}
}
