/***
 * `ChangedQuery`. A query that keeps only the archetypes with a changed component.
 *
 * `Query.changed` makes one. It wraps that query and reads the change ticks of
 * `archetype.ts`.
 ***/

import type { ArchetypeView } from "./archetype";
import { allRowsOf } from "./archetype";
import type { ComponentDef, DenseOnly } from "./component";
import type { Query } from "./query";
import { ChunkColumns } from "./chunk_columns";
import { ECSError, ECS_ERROR } from "./utils/error";
import { accessCheck } from "./access_check";
import { DEV } from "../../dev_flag";

export class ChangedQuery<Defs extends readonly ComponentDef[]> {
	private readonly _query: Query<Defs>;
	// contract: QUERY-5
	private readonly _changedIds: number[];

	constructor(query: Query<Defs>, changedIds: number[]) {
		this._query = query;
		this._changedIds = changedIds;
		if (DEV) {
			for (let i = 0; i < changedIds.length; i++) {
				if (!query.include.has(changedIds[i])) {
					throw new ECSError(
						ECS_ERROR.COMPONENT_NOT_REGISTERED,
						`changed() component ${changedIds[i]} is not in the query's include mask. Require it with and() before changed()`
					);
				}
			}
		}
	}

	/** Also require these components (mirrors `Query.and`). */
	public and<D extends ComponentDef[]>(...comps: D): ChangedQuery<[...Defs, ...D]> {
		return new ChangedQuery(this._query.and(...comps), this._changedIds);
	}

	/** Exclude archetypes holding any of these (mirrors `Query.not`). */
	public not(...comps: ComponentDef[]): ChangedQuery<Defs> {
		return new ChangedQuery(this._query.not(...comps), this._changedIds);
	}

	/** Require at least one of these (mirrors `Query.or`). */
	public or(...comps: ComponentDef[]): ChangedQuery<Defs> {
		return new ChangedQuery(this._query.or(...comps), this._changedIds);
	}

	/** Permit optional-component data access in the loop (mirrors `Query.optional`). */
	public optional(...defs: ComponentDef[]): ChangedQuery<Defs> {
		return new ChangedQuery(this._query.optional(...defs), this._changedIds);
	}

	public forEachArchetype(
		cb: ((arch: ArchetypeView<Defs>) => void) & DenseOnly<Defs[number]>
	): void;
	public forEachArchetype(cb: (arch: ArchetypeView<Defs>) => void): void {
		if (this._query.includesDisabled) {
			this._forEachAllRows(cb);
			return;
		}
		const lastTick = this._query.lastRunTick();
		const archs = this._query.nonEmptyArchs();
		const ids = this._changedIds;
		// contract: ACCESS-11, QUERY-6, QUERY-17, ROW-11
		if (DEV) {
			this._query.assertDenseOnly("changed().forEachArchetype");
			accessCheck.enterOptionalScope(this._query.terms.optionalTerms);
			try {
				for (let i = 0; i < archs.length; i++) {
					const arch = archs[i];
					// contract: QUERY-15
					for (let j = 0; j < ids.length; j++) {
						if (arch.changedTick[ids[j]] > lastTick) {
							arch.iterDepth++;
							try {
								cb(arch);
							} finally {
								arch.iterDepth--;
							}
							break;
						}
					}
				}
			} finally {
				accessCheck.leaveOptionalScope();
			}
			return;
		}
		for (let i = 0; i < archs.length; i++) {
			const arch = archs[i];
			// contract: QUERY-15
			for (let j = 0; j < ids.length; j++) {
				if (arch.changedTick[ids[j]] > lastTick) {
					cb(arch);
					break;
				}
			}
		}
	}

	/** The chunk form of `forEachArchetype`: the changed archetypes, as column groups.
	 * The row grain sits inside: `cols.ticksRead(def)` is the row tick column,
	 * and a row above `cols.since` changed since the previous run of the
	 * system. `def` needs row ticks (`ecs.trackRows`). Same include-disabled
	 * handling as `Query.forEachColumns`. */
	public forEachColumns(
		cb: ((cols: ChunkColumns<Defs>, count: number) => void) & DenseOnly<Defs[number]>
	): void;
	public forEachColumns(cb: (cols: ChunkColumns<Defs>, count: number) => void): void {
		const q = this._query;
		const all = q.includesDisabled;
		// contract: QUERY-11
		const view = new ChunkColumns<Defs>();
		view.tick = q.changeTick();
		view.since = q.lastRunTick();
		view.resolver = q.resolver();
		const lastTick = view.since;
		const archs = q.nonEmptyArchs();
		const ids = this._changedIds;
		// contract: ACCESS-11, QUERY-6, QUERY-17, ROW-11
		if (DEV) {
			q.assertDenseOnly("changed().forEachColumns");
			accessCheck.enterOptionalScope(q.terms.optionalTerms);
			try {
				for (let i = 0; i < archs.length; i++) {
					const arch = archs[i];
					// contract: QUERY-15
					for (let j = 0; j < ids.length; j++) {
						if (arch.changedTick[ids[j]] > lastTick) {
							view["_arch"] = arch;
							// contract: ROW-3
							view.arch = all ? allRowsOf(arch) : arch;
							arch.iterDepth++;
							try {
								cb(view, all ? arch.length : arch.enabledCount);
							} finally {
								arch.iterDepth--;
							}
							break;
						}
					}
				}
			} finally {
				accessCheck.leaveOptionalScope();
			}
			return;
		}
		for (let i = 0; i < archs.length; i++) {
			const arch = archs[i];
			// contract: QUERY-15
			for (let j = 0; j < ids.length; j++) {
				if (arch.changedTick[ids[j]] > lastTick) {
					view["_arch"] = arch;
					// contract: ROW-3
					view.arch = all ? allRowsOf(arch) : arch;
					cb(view, all ? arch.length : arch.enabledCount);
					break;
				}
			}
		}
	}

	/** @internal */
	// contract: ROW-3
	private _forEachAllRows(cb: (arch: ArchetypeView<Defs>) => void): void {
		const lastTick = this._query.lastRunTick();
		const archs = this._query.nonEmptyArchs();
		const ids = this._changedIds;
		// contract: ACCESS-11, QUERY-6, QUERY-17, ROW-11
		if (DEV) {
			this._query.assertDenseOnly("changed().forEachArchetype");
			accessCheck.enterOptionalScope(this._query.terms.optionalTerms);
			try {
				for (let i = 0; i < archs.length; i++) {
					const arch = archs[i];
					// contract: QUERY-15
					for (let j = 0; j < ids.length; j++) {
						if (arch.changedTick[ids[j]] > lastTick) {
							arch.iterDepth++;
							try {
								cb(allRowsOf(arch));
							} finally {
								arch.iterDepth--;
							}
							break;
						}
					}
				}
			} finally {
				accessCheck.leaveOptionalScope();
			}
			return;
		}
		for (let i = 0; i < archs.length; i++) {
			const arch = archs[i];
			// contract: QUERY-15
			for (let j = 0; j < ids.length; j++) {
				if (arch.changedTick[ids[j]] > lastTick) {
					cb(allRowsOf(arch));
					break;
				}
			}
		}
	}
}
