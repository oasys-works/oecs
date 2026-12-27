/***
 * Link sets. The members of each key, in the order in which they were linked.
 *
 * `relation_store.ts` holds the sources of each target in one, and the targets of
 * each source of a multi relation in another. `../snapshots/transaction.ts` starts
 * a record before a frame and undoes or forgets it after.
 ***/

const NONE: ReadonlySet<number> = new Set();

export function listOf(set: ReadonlySet<number>): Uint32Array {
	const list = new Uint32Array(set.size);
	let i = 0;
	set.forEach((member) => {
		list[i++] = member;
	});
	return list;
}

export class LinkSets {
	private readonly _sets = new Map<number, Set<number>>();
	private readonly _before = new Map<number, Uint32Array | null>();
	private _recording = false;

	public get size(): number {
		return this._sets.size;
	}

	public keys(): IterableIterator<number> {
		return this._sets.keys();
	}

	public entries(): Iterable<[number, ReadonlySet<number>]> {
		return this._sets;
	}

	public of(key: number): ReadonlySet<number> {
		return this._sets.get(key) ?? NONE;
	}

	public add(key: number, member: number): boolean {
		const set = this._sets.get(key);
		if (set !== undefined) {
			if (this._recording && !set.has(member)) this._record(key);
			set.add(member);
			return false;
		}
		if (this._recording) this._record(key);
		this._sets.set(key, new Set<number>().add(member));
		return true;
	}

	public delete(key: number, member: number): boolean {
		const set = this._sets.get(key);
		if (set === undefined) return false;
		if (this._recording && set.has(member)) this._record(key);
		if (!set.delete(member) || set.size > 0) return false;
		this._sets.delete(key);
		return true;
	}

	public drop(key: number): ReadonlySet<number> {
		const set = this._sets.get(key);
		if (set === undefined) return NONE;
		if (this._recording) this._record(key);
		this._sets.delete(key);
		return set;
	}

	public order(key: number, ordered: Set<number>): void {
		if (this._recording) this._record(key);
		this._sets.set(key, ordered);
	}

	public clear(): void {
		if (this._recording) for (const key of this._sets.keys()) this._record(key);
		this._sets.clear();
	}

	// contract: RESTORE-19
	private _record(key: number): void {
		if (this._before.has(key)) return;
		const set = this._sets.get(key);
		if (set === undefined) {
			this._before.set(key, null);
			return;
		}
		this._before.set(key, listOf(set));
	}

	// contract: RESTORE-19
	public startRecord(): void {
		this._before.clear();
		this._recording = true;
	}

	public endRecord(): void {
		this._recording = false;
		this._before.clear();
	}

	// contract: RESTORE-19
	public undo(putBack?: (key: number) => void): void {
		this._recording = false;
		for (const [key, members] of this._before) {
			if (members === null) {
				this._sets.delete(key);
				continue;
			}
			this._sets.set(key, new Set(members));
			if (putBack !== undefined) putBack(key);
		}
		this._before.clear();
	}
}
