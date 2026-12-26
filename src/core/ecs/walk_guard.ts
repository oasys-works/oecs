/***
 * WalkGuard, the DEV guard of the walks that give one entity or a run of ids.
 *
 * While a callback runs, the rows it got may not leave their archetypes, and no
 * member may leave the stores that the walk goes over. Production builds none.
 ***/

import type { EntityID, ReadonlyEntityIDArray } from "./entity";
import { ECS_ERROR, ECSError } from "./utils/error";

interface Rows {
	iterDepth: number;
}
interface Members {
	walkDepth: number;
}
export type EachCallback = (id: EntityID) => void;
export type RunCallback = (ids: ReadonlyEntityIDArray, count: number) => void;

export function memberLeavesWalkError(op: string): ECSError {
	return new ECSError(
		ECS_ERROR.STRUCTURAL_DURING_ITERATION,
		`${op} takes a member out of a sparse component or relation that a live query walk goes over, so the walk could skip an entity. Collect ids during the walk and change them after it. Inside a system, use the deferred ctx.commands and don't flush in the walk`
	);
}

export class WalkGuard {
	public running = 0;
	private readonly _guarded = new WeakSet<object>();

	constructor(private readonly _rowsOf: (id: EntityID) => Rows | undefined) {}

	public holds(cb: EachCallback | RunCallback): boolean {
		return this._guarded.has(cb);
	}

	// contract: ROW-11
	public each(cb: EachCallback): EachCallback {
		const guarded = (id: EntityID): void => {
			const arch = this._rowsOf(id);
			if (arch !== undefined) arch.iterDepth++;
			try {
				cb(id);
			} finally {
				if (arch !== undefined) arch.iterDepth--;
			}
		};
		this._guarded.add(guarded);
		return guarded;
	}

	// contract: ROW-11
	public runs(cb: RunCallback): RunCallback {
		const guarded = (ids: ReadonlyEntityIDArray, count: number): void => {
			const archs = new Set<Rows | undefined>();
			for (let i = 0; i < count; i++) archs.add(this._rowsOf(ids[i] as EntityID));
			archs.delete(undefined);
			for (const arch of archs) arch!.iterDepth++;
			try {
				cb(ids, count);
			} finally {
				for (const arch of archs) arch!.iterDepth--;
			}
		};
		this._guarded.add(guarded);
		return guarded;
	}

	// contract: QUERY-18
	public walk(stores: readonly Members[], run: () => void): void {
		this.running++;
		for (const store of stores) store.walkDepth++;
		try {
			run();
		} finally {
			for (const store of stores) store.walkDepth--;
			this.running--;
		}
	}
}
