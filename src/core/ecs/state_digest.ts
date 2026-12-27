/***
 * State digest. The hash of the state of a world, part by part, and the hashes that
 * one call of `stateHash` keeps for the next.
 *
 * `Store` owns one for each world and gives it the parts in a fixed order. The parts
 * are the ids and the columns of an archetype, a sparse component, the links of a
 * multi relation and the entity slots. Each has a hash of its own, and the hash of
 * the world mixes these. The word hash comes from `../store/state_hash.ts`.
 ***/

import type { AnyTypedArray } from "../../type_primitives";
import { FNV1A_OFFSET_BASIS, mixColumn, mixWord, mixWords } from "../store/state_hash";
import { DEV } from "../../dev_flag";
import type { ChangeClock } from "./ref";
import { NO_TICK, unreportedWriteError } from "./saved_state";
import { SPARSE_ID_BASE } from "./component";

interface HashedArchetype {
	readonly id: number;
	readonly mask: { readonly words: ArrayLike<number> };
	readonly length: number;
	readonly enabledCount: number;
	readonly entityIds: unknown;
	readonly rowsTick: number;
	readonly changedTick: readonly number[];
	readonly columnIds: readonly number[];
	readonly colOffset: readonly number[];
	readonly fieldCount: readonly number[];
	readonly flatColumns: readonly { readonly buf: AnyTypedArray }[];
}

interface HashedMembers {
	readonly stateTick: number;
	readonly size: number;
	readonly fieldNames: readonly string[];
	canonicalIndices(): Uint32Array;
	memberField(index: number, fieldIdx: number): number;
}

interface HashedLinks {
	readonly stateTick: number;
	readonly exclusive: boolean;
	forEachCanonicalTargetSet(
		cb: (source: number, targets: Uint32Array, count: number) => void
	): void;
}

interface HashedSlots {
	readonly version: number;
	readonly generations: Int32Array;
	readonly highWater: number;
	readonly wornIndices: readonly number[];
	readonly freeIndices: readonly number[];
}

const F64_HASH_SCRATCH = new DataView(new ArrayBuffer(8));

const START = FNV1A_OFFSET_BASIS | 0;

class KeptHash {
	public stamp = NO_TICK;
	public hash = 0;

	// contract: HASH-10, HASH-12
	public settle(stamp: number, before: number, hash: number): boolean {
		const reported = this.stamp !== stamp || this.hash === hash;
		this.hash = hash;
		this.stamp = stamp < before ? stamp : NO_TICK;
		return reported;
	}
}

class KeptArchetype {
	public readonly ids = new KeptHash();
	public readonly columns: KeptHash[] = [];
}

function hashColumns(arch: HashedArchetype, cid: number): number {
	const cols = arch.flatColumns;
	const end = arch.colOffset[cid] + arch.fieldCount[cid];
	let h = START;
	for (let j = arch.colOffset[cid]; j < end; j++) {
		const buf = cols[j].buf;
		h = mixColumn(h, buf, arch.length * buf.BYTES_PER_ELEMENT);
	}
	return h;
}

function hashMembers(store: HashedMembers): number {
	let h = mixWord(START, store.size);
	// contract: SPARSE-2
	const idxs = store.canonicalIndices();
	const fieldCount = store.fieldNames.length;
	for (let i = 0; i < idxs.length; i++) {
		const index = idxs[i];
		h = mixWord(h, index);
		for (let f = 0; f < fieldCount; f++) {
			F64_HASH_SCRATCH.setFloat64(0, store.memberField(index, f), true);
			h = mixWord(h, F64_HASH_SCRATCH.getInt32(0, true));
			h = mixWord(h, F64_HASH_SCRATCH.getInt32(4, true));
		}
	}
	return h;
}

function hashLinks(rel: HashedLinks): number {
	let h = START;
	rel.forEachCanonicalTargetSet((idx, targets, count) => {
		h = mixWord(h, idx);
		h = mixWord(h, count);
		for (let t = 0; t < count; t++) h = mixWord(h, targets[t]);
	});
	return h;
}

// contract: HASH-6
function hashSlots(slots: HashedSlots): number {
	const { generations, highWater, wornIndices, freeIndices } = slots;
	let h = mixWord(START, highWater);
	for (let i = 0; i < highWater; i++) h = mixWord(h, generations[i]);
	for (let i = 0; i < wornIndices.length; i++) h = mixWord(h, wornIndices[i]);
	for (let i = 0; i < freeIndices.length; i++) h = mixWord(h, freeIndices[i]);
	return h;
}

function foldMask(digest: number, words: ArrayLike<number>): number {
	let last = words.length;
	while (last > 0 && words[last - 1] === 0) last--;
	let h = mixWord(digest, last);
	for (let i = 0; i < last; i++) h = mixWord(h, words[i]);
	return h;
}

export class StateDigest {
	private readonly _archetypes: KeptArchetype[] = [];
	private readonly _sparse: KeptHash[] = [];
	private readonly _links: KeptHash[] = [];
	private readonly _slots = new KeptHash();

	constructor(
		private readonly _clock: ChangeClock,
		private readonly _label: (cid: number) => string
	) {}

	public foldArchetypes(digest: number, archs: readonly HashedArchetype[]): number {
		let h = digest;
		for (let i = 0; i < archs.length; i++) {
			const arch = archs[i];
			// contract: HASH-5
			if (arch.length === 0) continue;
			h = foldMask(h, arch.mask.words);
			h = mixWord(h, arch.length);
			// contract: HASH-7
			h = mixWord(h, arch.enabledCount);
			h = this._foldArchetype(h, arch);
		}
		return h;
	}

	private _foldArchetype(digest: number, arch: HashedArchetype): number {
		const id = arch.id;
		while (this._archetypes.length <= id) this._archetypes.push(new KeptArchetype());
		const { ids, columns } = this._archetypes[id];
		const cids = arch.columnIds;
		while (columns.length < cids.length) columns.push(new KeptHash());
		const now = this._clock.changeTick;
		const { rowsTick } = arch;
		const stayed = ids.stamp === rowsTick;
		if (!stayed) for (let i = 0; i < columns.length; i++) columns[i].stamp = NO_TICK;
		if (DEV || !stayed) {
			const hash = mixWords(START, arch.entityIds as Uint32Array, arch.length);
			if (!ids.settle(rowsTick, now, hash))
				throw unreportedWriteError(`stateHash: the entity ids of archetype ${id}`);
		}
		let h = mixWord(digest, ids.hash);
		for (let i = 0; i < cids.length; i++) {
			const cid = cids[i];
			const kept = columns[i];
			// contract: HASH-12
			if (DEV || kept.stamp !== arch.changedTick[cid]) {
				if (!kept.settle(arch.changedTick[cid], now, hashColumns(arch, cid)))
					throw unreportedWriteError(`stateHash: ${this._label(cid)}`);
			}
			h = mixWord(h, kept.hash);
		}
		return h;
	}

	public foldSparse(digest: number, stores: readonly HashedMembers[]): number {
		let h = digest;
		for (let s = 0; s < stores.length; s++) {
			const store = stores[s];
			const kept = (this._sparse[s] ??= new KeptHash());
			// contract: HASH-12
			if (DEV || kept.stamp !== store.stateTick) {
				if (!kept.settle(store.stateTick, this._clock.changeTick, hashMembers(store)))
					throw unreportedWriteError(`stateHash: ${this._label(SPARSE_ID_BASE + s)}`);
			}
			h = mixWord(h, kept.hash);
		}
		return h;
	}

	public foldRelations(digest: number, rels: readonly HashedLinks[]): number {
		let h = digest;
		for (let r = 0; r < rels.length; r++) {
			const rel = rels[r];
			if (rel.exclusive) continue;
			h = mixWord(h, r);
			const kept = (this._links[r] ??= new KeptHash());
			if (DEV || kept.stamp !== rel.stateTick) {
				if (!kept.settle(rel.stateTick, this._clock.changeTick, hashLinks(rel)))
					throw unreportedWriteError(`stateHash: the links of relation ${r}`);
			}
			h = mixWord(h, kept.hash);
		}
		return h;
	}

	public foldSlots(digest: number, slots: HashedSlots): number {
		const kept = this._slots;
		if (DEV || kept.stamp !== slots.version) {
			if (!kept.settle(slots.version, Infinity, hashSlots(slots)))
				throw unreportedWriteError("stateHash: the entity slots");
		}
		return mixWord(digest, kept.hash);
	}
}
