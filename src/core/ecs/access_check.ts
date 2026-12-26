/***
 * The access check. Holds what the running system declared, and refuses what it
 * did not.
 *
 * One instance serves the process. `schedule.ts`, `ecs.ts` and the observers
 * plugin say what runs now. `system_context.ts`, `archetype.ts`, the queries and
 * the plugins ask it before they touch the world.
 ***/

import type { ComponentDef, ComponentHandle } from "./component";
import { ANY_RELATION, type RelationDef } from "./relation";
import type { ResourceKey } from "./resource";
import type { AccessDomain } from "./access_domain_types";
import type { SystemDescriptor } from "./system";
import { ECSError, ECS_ERROR } from "./utils/error";
import { componentLabel } from "./debug_names";
import { assertNoValueRead } from "./value_read";

// contract: ACCESS-1, ACCESS-7
interface AccessSets {
	reads: Set<number>;
	writes: Set<number>;
	addAllowed: Set<number>;
	removeAllowed: Set<number>;
	canDespawn: boolean;
	resourceReads: Set<symbol>;
	resourceWrites: Set<symbol>;
	relationReads: Set<number>;
	relationWrites: Set<number>;
	domainReads: Set<AccessDomain>;
	domainWrites: Set<AccessDomain>;
}

const accessSetsCache = new WeakMap<SystemDescriptor, AccessSets>();

// contract: ACCESS-1, ACCESS-7
function computeSets(desc: SystemDescriptor): AccessSets {
	const reads = new Set<number>();
	const writes = new Set<number>();
	const addAllowed = new Set<number>();
	const removeAllowed = new Set<number>();
	const resourceReads = new Set<symbol>();
	const resourceWrites = new Set<symbol>();
	const relationReads = new Set<number>();
	const relationWrites = new Set<number>();
	const domainReads = new Set<AccessDomain>();
	const domainWrites = new Set<AccessDomain>();

	for (let i = 0; i < desc.writes.length; i++) {
		const cid = desc.writes[i].id;
		writes.add(cid);
		reads.add(cid);
		addAllowed.add(cid);
	}
	for (let i = 0; i < desc.reads.length; i++) {
		reads.add(desc.reads[i].id);
	}
	for (let i = 0; i < desc.spawns.length; i++) {
		const spawn = desc.spawns[i];
		for (let j = 0; j < spawn.length; j++) {
			addAllowed.add(spawn[j].id);
		}
	}
	for (let i = 0; i < desc.transitions.length; i++) {
		const t = desc.transitions[i];
		if (t.add) {
			for (let j = 0; j < t.add.length; j++) {
				addAllowed.add(t.add[j].id);
			}
		}
		if (t.remove) {
			for (let j = 0; j < t.remove.length; j++) {
				removeAllowed.add(t.remove[j].id);
			}
		}
	}
	for (let i = 0; i < desc.removes.length; i++) {
		removeAllowed.add(desc.removes[i].id);
	}
	for (let i = 0; i < desc.resourceReads.length; i++) {
		resourceReads.add(desc.resourceReads[i] as unknown as symbol);
	}
	for (let i = 0; i < desc.resourceWrites.length; i++) {
		const key = desc.resourceWrites[i] as unknown as symbol;
		resourceWrites.add(key);
		resourceReads.add(key);
	}
	const relationW = desc.relationWrites;
	if (relationW !== undefined) {
		for (let i = 0; i < relationW.length; i++) {
			const rid = relationW[i] as unknown as number;
			relationWrites.add(rid);
			relationReads.add(rid);
		}
	}
	const relationR = desc.relationReads;
	if (relationR !== undefined) {
		for (let i = 0; i < relationR.length; i++) relationReads.add(relationR[i] as unknown as number);
	}
	const domainW = desc.domainWrites;
	if (domainW !== undefined) {
		for (let i = 0; i < domainW.length; i++) {
			domainWrites.add(domainW[i]);
			domainReads.add(domainW[i]);
		}
	}
	const domainR = desc.domainReads;
	if (domainR !== undefined) {
		for (let i = 0; i < domainR.length; i++) domainReads.add(domainR[i]);
	}

	return {
		reads,
		writes,
		addAllowed,
		removeAllowed,
		canDespawn: desc.despawns,
		resourceReads,
		resourceWrites,
		relationReads,
		relationWrites,
		domainReads,
		domainWrites
	};
}

function setsFor(desc: SystemDescriptor): AccessSets {
	const cached = accessSetsCache.get(desc);
	if (cached !== undefined) return cached;
	const computed = computeSets(desc);
	accessSetsCache.set(desc, computed);
	return computed;
}

interface ConditionAccess {
	readonly name: string;
	readonly reads?: readonly ComponentDef[];
	readonly resourceReads?: readonly ResourceKey<any>[];
	readonly relationReads?: readonly RelationDef[];
	readonly domainReads?: readonly AccessDomain[];
}

const conditionSetsCache = new WeakMap<ConditionAccess, AccessSets>();

// contract: ACCESS-5
function computeConditionSets(cond: ConditionAccess): AccessSets {
	const reads = new Set<number>();
	const resourceReads = new Set<symbol>();
	const relationReads = new Set<number>();
	const domainReads = new Set<AccessDomain>();
	// contract: ACCESS-15
	if (cond.relationReads !== undefined) {
		for (const relation of cond.relationReads) relationReads.add(relation as unknown as number);
	}
	if (cond.domainReads !== undefined) {
		for (let i = 0; i < cond.domainReads.length; i++) domainReads.add(cond.domainReads[i]);
	}
	if (cond.reads !== undefined) {
		for (let i = 0; i < cond.reads.length; i++) reads.add(cond.reads[i].id);
	}
	if (cond.resourceReads !== undefined) {
		for (let i = 0; i < cond.resourceReads.length; i++) {
			resourceReads.add(cond.resourceReads[i] as unknown as symbol);
		}
	}
	return {
		reads,
		writes: new Set<number>(),
		addAllowed: new Set<number>(),
		removeAllowed: new Set<number>(),
		canDespawn: false,
		resourceReads,
		resourceWrites: new Set<symbol>(),
		relationReads,
		relationWrites: new Set<number>(),
		domainReads,
		domainWrites: new Set<AccessDomain>()
	};
}

function conditionSetsFor(cond: ConditionAccess): AccessSets {
	const cached = conditionSetsCache.get(cond);
	if (cached !== undefined) return cached;
	const computed = computeConditionSets(cond);
	conditionSetsCache.set(cond, computed);
	return computed;
}

class AccessCheck {
	private _activeSystem: SystemDescriptor | null = null;
	// contract: ACCESS-2
	private _activeSets: AccessSets | null = null;
	private _activeName: string | null = null;
	private _exclusive = false;

	// contract: ACCESS-2, ACCESS-4
	enter(desc: SystemDescriptor): void {
		const exclusive = desc.exclusive === true;
		const sets = exclusive ? null : setsFor(desc);
		this._activeSystem = desc;
		this._activeName = desc.name ?? `system_${desc.id}`;
		this._exclusive = exclusive;
		this._activeSets = sets;
	}

	enterCondition(cond: ConditionAccess): void {
		const sets = conditionSetsFor(cond);
		this._activeSystem = null;
		this._activeName = cond.name;
		this._activeSets = sets;
	}

	// contract: ACCESS-3
	leave(): void {
		this._activeSystem = null;
		this._activeName = null;
		this._activeSets = null;
		this._exclusive = false;
	}

	isActive(): boolean {
		return this._activeSets !== null || this._exclusive;
	}

	current(): SystemDescriptor | null {
		return this._activeSystem;
	}

	// contract: PACKAGE-2
	assertNoValueRead(op: string): void {
		assertNoValueRead(op);
	}

	assertRead(def: ComponentHandle): void {
		if (this._activeSets === null) return;
		if (this._activeSets.reads.has(def.id)) return;
		this._failComponent("read", def, "reads");
	}

	assertWrite(def: ComponentHandle): void {
		if (this._activeSets === null) return;
		if (this._activeSets.writes.has(def.id)) return;
		this._failComponent("write", def, "writes");
	}

	assertAdd(def: ComponentHandle): void {
		if (this._activeSets === null) return;
		if (this._activeSets.addAllowed.has(def.id)) return;
		this._failComponent("addComponent", def, "spawns, transitions.add or writes");
	}

	assertRemove(def: ComponentHandle): void {
		if (this._activeSets === null) return;
		if (this._activeSets.removeAllowed.has(def.id)) return;
		this._failComponent("removeComponent", def, "removes or transitions.remove");
	}

	assertDespawn(): void {
		if (this._activeSets === null) return;
		if (this._activeSets.canDespawn) return;
		const name = this._activeName!;
		throw new ECSError(
			ECS_ERROR.ACCESS_UNDECLARED,
			`system '${name}' called despawn but did not declare it. Add 'despawns: true' to the system`,
			{ system: name, op: "despawn" }
		);
	}

	assertResourceRead(key: ResourceKey<any>): void {
		if (this._activeSets === null) return;
		const sym = key as unknown as symbol;
		if (this._activeSets.resourceReads.has(sym)) return;
		this._failResource("read", key, "resourceReads");
	}

	assertResourceWrite(key: ResourceKey<any>): void {
		if (this._activeSets === null) return;
		const sym = key as unknown as symbol;
		if (this._activeSets.resourceWrites.has(sym)) return;
		this._failResource("write", key, "resourceWrites");
	}

	assertRelationRead(def: RelationDef): void {
		if (this._activeSets === null) return;
		const rid = def as unknown as number;
		if (this._activeSets.relationReads.has(rid)) return;
		this._failRelation("read", rid, "relationReads");
	}

	assertRelationWrite(def: RelationDef): void {
		if (this._activeSets === null) return;
		const rid = def as unknown as number;
		if (this._activeSets.relationWrites.has(rid)) return;
		this._failRelation("write", rid, "relationWrites");
	}

	assertDomainRead(domain: AccessDomain): void {
		if (this._activeSets === null) return;
		if (this._activeSets.domainReads.has(domain)) return;
		this._failDomain("read", domain, "domainReads or domainWrites");
	}

	assertDomainWrite(domain: AccessDomain): void {
		if (this._activeSets === null) return;
		if (this._activeSets.domainWrites.has(domain)) return;
		this._failDomain("write", domain, "domainWrites");
	}

	// contract: ACCESS-10
	assertRelationReadAny(): void {
		if (this._activeSets === null) return;
		if (this._activeSets.relationReads.has(ANY_RELATION as unknown as number)) return;
		this._failRelation(
			"(*, T) wildcard read",
			ANY_RELATION as unknown as number,
			"relationReads (as ANY_RELATION)"
		);
	}

	// contract: ACCESS-11
	private _optionalScopes: (readonly number[])[] = [];

	enterOptionalScope(optional: readonly number[]): void {
		this._optionalScopes.push(optional);
	}

	leaveOptionalScope(): void {
		this._optionalScopes.pop();
	}

	inArchetypeLoop(): boolean {
		return this._optionalScopes.length > 0;
	}

	// contract: ACCESS-11
	assertOptionalFetch(def: ComponentHandle): void {
		const depth = this._optionalScopes.length;
		if (depth === 0) return;
		const scope = this._optionalScopes[depth - 1];
		const cid = def.id;
		for (let i = 0; i < scope.length; i++) {
			if (scope[i] === cid) return;
		}
		throw new ECSError(
			ECS_ERROR.OPTIONAL_TERM_NOT_DECLARED,
			`getOptionalColumnRead fetched optional component ${cid} but the iterating query did not declare it. Add .optional(component) to the query before the fetch`
		);
	}

	private _failComponent(op: string, def: ComponentHandle, missingField: string): never {
		const name = this._activeName!;
		const label = componentLabel(def);
		throw new ECSError(
			ECS_ERROR.ACCESS_UNDECLARED,
			`system '${name}' performed ${op} on ${label} but did not declare it. Add it to '${missingField}'`,
			{ system: name, op, component: def.id }
		);
	}

	private _failRelation(op: string, rid: number, missingField: string): never {
		const name = this._activeName!;
		throw new ECSError(
			ECS_ERROR.ACCESS_UNDECLARED,
			`system '${name}' performed ${op} on relation ${rid} but did not declare it. Add it to '${missingField}'`,
			{ system: name, op, relation: rid }
		);
	}

	private _failDomain(op: string, domain: AccessDomain, missingField: string): never {
		const name = this._activeName!;
		throw new ECSError(
			ECS_ERROR.ACCESS_UNDECLARED,
			`system '${name}' performed ${op} on access domain '${domain.name}' but did not declare it. Add the domain to '${missingField}'`,
			{ system: name, op, domain: domain.name }
		);
	}

	private _failResource(op: string, key: ResourceKey<any>, missingField: string): never {
		const name = this._activeName!;
		const label = (key as unknown as symbol).description ?? "<unnamed>";
		throw new ECSError(
			ECS_ERROR.ACCESS_UNDECLARED,
			`system '${name}' performed resource ${op} on '${label}' but did not declare it. Add the resource key to '${missingField}'`,
			{ system: name, op, resource: label }
		);
	}
}

export const accessCheck: AccessCheck = new AccessCheck();

/** @internal */
export const _accessCheckInternals = {
	create: () => new AccessCheck(),
	setsFor
};
