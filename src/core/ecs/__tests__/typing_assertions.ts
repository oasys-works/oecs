/***
 * Compile-time typing assertions, never executed, never imported by a test
 * runner. `tsconfig.json` includes all of `src`, so `tsc --noEmit` checks this
 * file on every typecheck: an `@ts-expect-error` that stops erroring (a typing
 * regression loosened a signature) fails the build as "Unused '@ts-expect-error'
 * directive", and a positive case that stops compiling fails directly.
 *
 * Covers the schema-precision seams: the callable-bundle varargs shared by
 * `addComponents`, `spawnBundle` and `template` (`StrictBundles`), the
 * declared-access strictness on `ctx.commands` (distributive
 * `DeclaredBundleOrDef`), tag components refusing values, and `registerEvent`
 * field coverage.
 ***/

import { ECS } from "../ecs";
import { snapshots, type SnapshotsPlugin } from "../../../plugins/snapshots";
import type { ArchetypeView } from "../archetype";
import type { ComponentDef, ComponentSchema } from "../component";
import type { EntityID } from "../entity";
import { eventKey } from "../event";
import type { EventDef, EventKey, EventReader, SignalKey } from "../event";
import type { HostCommandQueue } from "../host_commands";
import { spawnEntry } from "../host_commands";
import { bundle } from "../component";
import type { SystemContext } from "../system_context";
import type { SystemConfig } from "../system";
import type { SparseComponentDef } from "../sparse_store";
import type { RelationDef, RelationCardinality } from "../relation";
import type { ResourceKey } from "../resource";
import type { Template } from "../store";
import type { AccessDomain } from "../access_domain_types";
import { events, type EventsPlugin } from "../../../plugins/events";
import { relations, type RelationsPlugin } from "../../../plugins/relations";
import { observers, type ObserversPlugin } from "../../../plugins/observers";

// The ambient world carries every plugin these assertions reach for. The
// gate itself is asserted in `pluginGateAssertions`, against worlds built
// with and without one.
declare const world: ECS<EventsPlugin & SnapshotsPlugin & RelationsPlugin & ObserversPlugin> &
	EventsPlugin &
	SnapshotsPlugin &
	RelationsPlugin &
	ObserversPlugin;
declare const e: EntityID;
declare const Pos: ComponentDef<{ x: "f64"; y: "f64" }>;
declare const Vel: ComponentDef<{ vx: "f64"; vy: "f64" }>;
declare const Frozen: ComponentDef<Record<string, never>>;

// Wrapped in a never-exported, never-called function so runtime cost is nil
// and `noUnusedLocals` stays satisfied via the void reference below.
function addComponentsAssertions(): void {
	// Callable-bundle varargs, each item checked against its own def's schema.
	world.addComponents(e, Pos({ x: 1, y: 2 }), Vel({ vx: 3 })); // partial zero-fills
	world.addComponents(e, Pos, Frozen); // bare defs: all-zero / tag

	// @ts-expect-error, 'vx' is a Vel field, not a Pos field (callable form)
	world.addComponents(e, Pos({ vx: 1 }));

	// @ts-expect-error, StrictBundles rejects a raw literal whose values ⊄ its def
	world.addComponents(e, { def: Pos, values: { vx: 1 } });

	// @ts-expect-error, cross-item mixup: Pos values on Vel (raw literal)
	world.addComponents(e, { def: Vel, values: { x: 1 } });

	// @ts-expect-error, tags carry no fields
	world.addComponents(e, Frozen({ x: 1 }));

	// @ts-expect-error, field values are numbers
	world.addComponents(e, Pos({ x: "one" }));
}

function tagValueAssertions(): void {
	// Valued defs: callable with partial values. Tags: callable with none.
	void Pos({ x: 1 });
	void Pos();
	void Frozen();
	void bundle(Pos, { y: 2 });
	void bundle(Frozen);

	// @ts-expect-error, tag def call takes no values
	void Frozen({ x: 1 });

	// @ts-expect-error, bundle on a tag takes no values
	void bundle(Frozen, { x: 1 });

	// @ts-expect-error, misspelled field in a def-call bundle
	void Pos({ vx: 1 });

	// `template` shares the callable-bundle grammar. Tags refuse values too.
	void world.template(Pos({ x: 0, y: 0 }), Frozen);

	// @ts-expect-error, tag template item carries no values
	void world.template(Frozen({ x: 1 }));
}

function componentDefVariance(): void {
	// A schema-typed def must stay assignable to the erased handle, internal
	// code (access declarations, command unions) depends on it.
	const erased: ComponentDef = Pos;
	const erasedTag: ComponentDef = Frozen;
	void erased;
	void erasedTag;
}

declare const ContactEvent: EventKey<{ a: EntityID; b: EntityID }>;
declare const ErasedEvent: EventKey<Record<string, number>>;

// contract: EVENT-25
function registerEventAssertions(): void {
	// Complete cover, any order.
	world.events.register(ContactEvent, ["a", "b"]);
	world.events.register(ContactEvent, ["b", "a"]);

	// @ts-expect-error, under-registered: 'b' missing (emit would silently drop it)
	world.events.register(ContactEvent, ["a"]);

	// @ts-expect-error, foreign field
	world.events.register(ContactEvent, ["a", "b", "c"]);

	// A schema-erased key has no finite key set, the cover check is skipped.
	world.events.register(ErasedEvent, ["whatever"]);
}

declare const queue: HostCommandQueue;

function hostSeamAssertions(): void {
	// Entry values are complete and schema-checked per def. Tags take exactly {}.
	queue.spawn([
		{ def: Pos, values: { x: 1, y: 2 } },
		{ def: Frozen, values: {} }
	]);
	void spawnEntry(Pos, { x: 1, y: 2 });

	// @ts-expect-error, misspelled field
	queue.spawn([{ def: Pos, values: { x: 1, yy: 2 } }]);

	// @ts-expect-error, cross-entry mixup: Pos values on Vel
	queue.spawn([{ def: Vel, values: { x: 1, y: 2 } }]);

	// @ts-expect-error, tag values must be empty
	queue.spawn([{ def: Frozen, values: { x: 1 } }]);

	// @ts-expect-error, junk values on a tag via the singular enqueue
	queue.add(e, Frozen, { x: 1 });

	// @ts-expect-error, junk values on a tag via the immediate world API
	world.addComponent(e, Frozen, { x: 1 });
}

function noInferAssertions(): void {
	// The key is the sole source of truth for the payload and resource generic,
	// a wider value must error at the argument, not silently widen the
	// inferred type parameter.
	world.events.emit(ContactEvent, { a: e, b: e });

	// @ts-expect-error, extra payload field must not widen S
	world.events.emit(ContactEvent, { a: e, b: e, c: 1 });

	// @ts-expect-error, missing payload field
	world.events.emit(ContactEvent, { a: e });
}

function observeHandleAssertions<S extends ComponentSchema>(genericDef: ComponentDef<S>): void {
	// `observe` takes `ComponentHandle`, so a generic `ComponentDef<S>` (whose
	// unresolved schema is not assignable to the erased `ComponentDef`, the
	// invariance ComponentHandle exists for) registers without a cast. This is
	// what a plugin's generic sync functions rely on.
	void world.observe(genericDef, { onAdd: () => {} });
	void world.observe(Frozen, { onRemove: () => {} });
}

// ═══ Compile-time access typing (system.ts) ════════════════════
// The config-form registerSystem narrows `ctx` to the declared access
// surface. These assertions pin the enforcement and the conversions that must
// keep compiling (helpers taking a bare SystemContext, dynamic configs, the
// explicit-annotation escape hatch).

declare const SPos: SparseComponentDef<{ x: "f64" }>;
declare const Rel: RelationDef;
declare const KeyA: ResourceKey<{ v: number }>;
declare const KeyB: ResourceKey<{ other: string }>;
declare const tpl: Template<[typeof Vel, typeof Frozen]>;

declare function permissiveHelper(ctx: SystemContext): void;

// contract: ACCESS-12, ACCESS-13
function typestateEnforcementAssertions(): void {
	world.registerSystem({
		reads: [Pos],
		writes: [Vel, SPos],
		spawns: [tpl],
		resourceReads: [KeyA],
		queries: [[Pos, Vel]],
		fn(ctx) {
			// Granted: declared reads, write-implies-read, declared writes.
			ctx.getField(e, Pos, "x");
			ctx.getField(e, Vel, "vx");
			ctx.setField(e, Vel, "vx", 1);
			ctx.updateField(e, Vel, "vy", (v) => v + 1);
			void ctx.ref(Vel, e);
			void ctx.refRead(Pos, e);
			// Granted: template-declared spawns authorise adds of its defs.
			ctx.commands.add(e, Frozen);
			ctx.commands.add(e, Vel, { vx: 0, vy: 0 });
			void ctx.commands.spawn(Vel({ vx: 1 }), Frozen);
			// Granted: sparse write implies sparse read.
			ctx.setField(e, SPos, "x", 1);
			void ctx.getField(e, SPos, "x");
			// Granted: declared resource read.
			void ctx.getResource(KeyA);
			// A narrowed context flows into a permissive helper unchanged.
			permissiveHelper(ctx);

			// @ts-expect-error, pos is read-only: not declared in writes
			ctx.setField(e, Pos, "x", 1);

			// @ts-expect-error, frozen (a tag) is not a universal sink: getField
			// on a component outside reads and writes is rejected even though a tag
			// appears in the spawn template (the [__schema] slot, component.ts)
			ctx.getField(e, Frozen, "x");

			// @ts-expect-error, removeComponent needs removes or transitions.remove
			ctx.commands.remove(e, Vel);

			// @ts-expect-error, no despawns declared: destroyEntity is blocked
			ctx.destroyEntity(e);

			// @ts-expect-error, no despawns declared: commands.despawn is blocked
			ctx.commands.despawn(e);

			// @ts-expect-error, no relation declared: relation writes are blocked
			ctx.addRelation(e, Rel, e);

			// @ts-expect-error, KeyA is declared read-only: setResource rejected
			ctx.setResource(KeyA, { v: 1 });

			// @ts-expect-error, KeyB is not declared at all
			void ctx.getResource(KeyB);

			// @ts-expect-error, wrong field on a declared component
			ctx.getField(e, Pos, "vx");

			// @ts-expect-error, a tag takes no values argument
			ctx.commands.add(e, Frozen, { x: 1 });

			// A bare def is the sanctioned all-zero attach (bundle semantics),
			// unlike the removed ctx.addComponent, this must compile.
			ctx.commands.add(e, Vel);

			// @ts-expect-error, the explicit-values form requires complete values
			ctx.commands.add(e, Vel, { vx: 1 });

			// Raw-literal cross-field is caught in a declared-access system (the
			// distributive `DeclaredBundleOrDef`). Vel is declared
			// (writes), so its values are schema-checked. A permissive ctx stays
			// loose by design (opted out of narrowing).
			// @ts-expect-error, 'x' is not a Vel field (raw literal via add)
			ctx.commands.add(e, { def: Vel, values: { x: 1 } });
			// @ts-expect-error, 'x' is not a Vel field (raw literal via spawn)
			void ctx.commands.spawn({ def: Vel, values: { x: 1 } });
		}
	});

	// Removes grant remove, and despawns grants destroy. Transitions feed add and remove.
	world.registerSystem({
		reads: [],
		writes: [],
		removes: [Vel],
		despawns: true,
		transitions: [{ whenHas: [Pos], add: [Frozen], remove: [Vel] }],
		fn(ctx) {
			ctx.commands.despawn(e);
			ctx.commands.despawn(e);
			ctx.commands.remove(e, Vel);
			ctx.commands.add(e, Frozen);
		}
	});

	world.registerSystem({
		reads: [],
		writes: [],
		removes: [Vel],
		fn(ctx) {
			ctx.commands.remove(e, Vel);
			// @ts-expect-error, removes does not grant despawn
			ctx.commands.despawn(e);
		}
	});

	world.registerSystem({
		reads: [],
		writes: [],
		despawns: true,
		fn(ctx) {
			ctx.commands.despawn(e);
			// @ts-expect-error, despawns does not grant remove
			ctx.commands.remove(e, Vel);
		}
	});

	// @ts-expect-error, compile-time declared-access lint: query term ∉ reads ∪ writes
	world.registerSystem({ reads: [Pos], writes: [], queries: [[Vel]], fn() {} });
}

function typestateConversionAssertions(): void {
	// Escape hatch: an explicitly-annotated permissive ctx opts the system out
	// of compile-time narrowing (the runtime check still applies).
	world.registerSystem({
		reads: [],
		writes: [],
		fn(ctx: SystemContext) {
			ctx.setField(e, Pos, "x", 1);
		}
	});

	// A dynamically-built config (typed as plain SystemConfig) still registers,
	// with a permissive context.
	const dyn: SystemConfig = { reads: [], writes: [], fn: () => {} };
	void world.registerSystem(dyn);

	// `exclusive: true` keeps the fully permissive context (runtime bypass).
	world.registerSystem({
		reads: [],
		writes: [],
		exclusive: true,
		fn(ctx) {
			ctx.setField(e, Pos, "x", 1);
			ctx.commands.despawn(e);
		}
	});
}

// contract: RESOURCE-3
function resourceKeyVarianceAssertions(): void {
	// Keys are invariant in T (resource.ts): a key must not widen, or
	// setResource could store a mismatched value behind a narrower key.
	// @ts-expect-error, covariant widening is a write hole
	const widened: ResourceKey<{ v: number | string }> = KeyA;
	void widened;

	// @ts-expect-error, a key of a wider type would read a value that KeyA never promised
	const narrowed: typeof KeyA = {} as ResourceKey<{ v: number | string }>;
	void narrowed;

	// @ts-expect-error, keys with different T never cross-assign
	const crossed: ResourceKey<{ other: string }> = KeyA;
	void crossed;

	// Erasure now spells `any` (ResourceKey<unknown> no longer erases).
	const erased: ResourceKey<any> = KeyA;
	void erased;
}

// contract: EVENT-23
function eventKeyVarianceAssertions(): void {
	// Event keys and defs are invariant in the payload schema (event.ts): a
	// covariantly-widened key would let `emit` under-fill the channel's
	// columns (the payload check runs against the widened schema).
	// @ts-expect-error, dropping a field via widening is an emit hole
	const widened: EventKey<{ a: EntityID }> = ContactEvent;
	void widened;

	// Erased positions spell `any`.
	const erased: EventKey<any> = ContactEvent;
	void erased;
}

declare const Health: ComponentDef<{ hp: "i32" }>;
declare function archHelper(arch: ArchetypeView): void;

function queryTermAssertions(): void {
	// Column accessors are constrained to the query's terms.
	const movers = world.query(Pos, Vel);
	movers.forEachColumns((cols) => {
		const { x, y } = cols.mut(Pos);
		const { vx } = cols.read(Vel);
		void x;
		void y;
		void vx;
		// @ts-expect-error, health is not a term of this query
		void cols.read(Health);
		// @ts-expect-error, mut on a non-term
		void cols.mut(Health);
	});
	movers.forEachArchetype((arch) => {
		void arch.getColumnRead(Pos, "x");
		void arch.getColumnsRead(Vel, "vx", "vy");
		// @ts-expect-error, health is not a term of this query
		void arch.getColumnRead(Health, "hp");
		// @ts-expect-error, wrong field on a term
		void arch.getColumnRead(Pos, "hp");
		// A typed view still flows into a permissive helper.
		archHelper(arch);
	});
	// .and() extends the term set.
	movers.and(Health).forEachColumns((cols) => {
		void cols.read(Health);
		void cols.read(Pos);
	});
	// Optional fetches stay compile-permissive (the runtime owns them): the
	// fetch-if-present accessor may name components outside the term set.
	movers.optional(Health).forEachArchetype((arch) => {
		void arch.getOptionalColumnRead(Health, "hp");
	});
}

declare const ExclusiveRel: RelationDef<"exclusive">;
declare const MultiRel: RelationDef<"multi">;

// contract: RELATION-21
function relationCardinalityAssertions(): void {
	// The registerRelation overloads stamp the cardinality.
	const excl = world.relations.register();
	const excl2 = world.relations.register({ onDeleteTarget: "delete" });
	const multi = world.relations.register({ multi: true });
	const _e1: RelationDef<"exclusive"> = excl;
	const _e2: RelationDef<"exclusive"> = excl2;
	const _m: RelationDef<"multi"> = multi;
	void _e1;
	void _e2;
	void _m;

	// Exclusive-only surfaces accept only the exclusive brand.
	void world.relations.targetOf(e, ExclusiveRel);
	void world.relations.ancestorsOf(e, ExclusiveRel);
	void world.relations.rootOf(e, ExclusiveRel);
	void world.relations.cascadeOf(e, ExclusiveRel);

	// @ts-expect-error, targetOf on a multi relation (use targetsOf)
	void world.relations.targetOf(e, MultiRel);
	// @ts-expect-error, traversal is exclusive-only
	void world.relations.ancestorsOf(e, MultiRel);

	// Cardinality-agnostic surfaces take either. Stamped handles erase to the
	// bare union (declaration lists, ANY_RELATION).
	world.relations.add(e, ExclusiveRel, e);
	world.relations.add(e, MultiRel, e);
	void world.relations.targetsOf(e, MultiRel);
	const erased: RelationDef = MultiRel;
	const erased2: RelationDef<RelationCardinality> = ExclusiveRel;
	void erased;
	void erased2;
}

function eventReaderReadonlyAssertions(reader: EventReader<{ a: number }>): void {
	void reader.a[0];
	void reader.length;
	// @ts-expect-error, the reader is the channel's live shared view. A length
	// write would desync every other system
	reader.length = 0;
}

function facadeCardinalityAssertions(): void {
	// The grouped facades mirror the typestate cardinality
	// surface, ecs.relations.register stamps the brand, and the facade's
	// exclusive-only traversal rejects a multi handle exactly like the flat
	// forms above. A facade must never be a typestate escape hatch.
	const fexcl = world.relations.register();
	const fmulti = world.relations.register({ multi: true });
	const _fe: RelationDef<"exclusive"> = fexcl;
	const _fm: RelationDef<"multi"> = fmulti;
	void _fe;
	void _fm;

	void world.relations.targetOf(e, ExclusiveRel);
	void world.relations.cascadeOf(e, ExclusiveRel);
	// @ts-expect-error, facade targetOf on a multi relation (use targetsOf)
	void world.relations.targetOf(e, MultiRel);
	// @ts-expect-error, facade traversal is exclusive-only
	void world.relations.ancestorsOf(e, MultiRel);
}

void addComponentsAssertions;
void tagValueAssertions;
void componentDefVariance;
// contract: PLUGIN-9
function pluginGateAssertions(): void {
	// The plugin surface is a compile-time gate, not a convention. A world
	// built without a plugin has no member to reach, and a world built with one
	// carries the widened facade. This is the whole reason `ECS.create` returns
	// an intersection rather than a plain `ECS`.
	const bare = ECS.create({ plugins: [events(), relations(), observers()] });
	const withSnap = ECS.create({ plugins: [snapshots(), events(), relations(), observers()] });

	// Determinism is core, so both worlds answer it.
	void bare.snapshots.stateHash();
	void withSnap.snapshots.stateHash();

	// Capture and restore arrive with the plugin.
	void withSnap.snapshots.capture();
	// @ts-expect-error, capture() needs the snapshots plugin installed
	void bare.snapshots.capture();
	// @ts-expect-error, restore() needs the snapshots plugin installed
	void bare.snapshots.restore(new Uint8Array());

	// An installed world is still assignable where a bare world is expected:
	// the plugin widens the surface and narrows nothing.
	const asBare: ECS = withSnap;
	void asBare;
}

// ── Access domains ───────────────────────────────────────────────────────
// The typed config form takes `domainReads` and `domainWrites` beside every
// other term, and a domain changes nothing the context narrows. A value that is
// not a domain does not pass for one.
declare const Domain: AccessDomain;
function accessDomainAssertions(): void {
	world.registerSystem({
		reads: [Pos],
		writes: [],
		domainReads: [Domain],
		domainWrites: [Domain],
		fn(ctx) {
			ctx.getField(e, Pos, "x");
			// @ts-expect-error, a domain grants no component: pos stays read-only
			ctx.setField(e, Pos, "x", 1);
		}
	});
	// @ts-expect-error, a resource key is not an access domain
	world.registerSystem({
		reads: [],
		writes: [],
		domainReads: [KeyA]
	});
}

void accessDomainAssertions;
void registerEventAssertions;
void hostSeamAssertions;
void noInferAssertions;
void observeHandleAssertions;
void typestateEnforcementAssertions;
void typestateConversionAssertions;
void resourceKeyVarianceAssertions;
void eventKeyVarianceAssertions;
void eventReaderReadonlyAssertions;
void relationCardinalityAssertions;
void queryTermAssertions;
void facadeCardinalityAssertions;
void pluginGateAssertions;

function readOnlyColumnAssertions(maybe: EntityID | undefined, M: RelationDef<"multi">): void {
	world.query(Pos).forEachColumns((cols) => {
		void cols.read(Pos).x[0];
		cols.mut(Pos).x[0] = 1;
		// @ts-expect-error, `read` gives columns that no code may write
		cols.read(Pos).x[0] = 1;
		const ticks = cols.ticksRead(Pos);
		void (ticks[0] > cols.since && ticks.length);
		cols.ticksMut(Pos)[0] = cols.tick;
		cols.ticksMut(Pos).fill(cols.tick);
		// @ts-expect-error, `ticksRead` gives ticks that no code may write
		ticks[0] = 1;
		// @ts-expect-error, and no method of them writes
		ticks.fill(1);
		// @ts-expect-error, also not into a part of them
		ticks.subarray(0, 1)[0] = 1;
	});
	world.relations.remove(e, M);
	world.relations.remove(e, M, e);
	// @ts-expect-error, an undefined target would mean every target
	world.relations.remove(e, M, maybe);
}

void readOnlyColumnAssertions;

declare const ContactDef: EventDef<{ a: EntityID; b: EntityID }>;
declare const Pinged: SignalKey;

// contract: EVENT-23
function eventDefVarianceAssertions(): void {
	// @ts-expect-error, a key of fewer fields is no key of more fields
	const narrowed: EventKey<{ a: EntityID; b: EntityID; c: number }> = ContactEvent;
	// @ts-expect-error, an emit through this would leave out a field
	const widenedDef: EventDef<{ a: EntityID }> = ContactDef;
	// @ts-expect-error, a read through this would find no such column
	const narrowedDef: EventDef<{ a: EntityID; b: EntityID; c: number }> = ContactDef;
	void [narrowed, widenedDef, narrowedDef];
}

// contract: EVENT-24
function signalKeyAssertions(ctx: SystemContext): void {
	ctx.emit(Pinged);
	ctx.emit(ContactEvent, { a: e, b: e });
	// @ts-expect-error, an event with fields needs its values
	ctx.emit(ContactEvent);
	// @ts-expect-error, a key without fields that is not from signalKey is no signal
	const signal: SignalKey = eventKey<Record<never, number>>("Pinged");
	void signal;
}

// contract: EVENT-22
function eventFieldNameAssertions(): void {
	// @ts-expect-error, the reader of an event has a length of its own
	eventKey<{ length: number; x: number }>("Rope");
	// @ts-expect-error, no plain property has this name
	eventKey<{ __proto__: number }>("Rope");
	// @ts-expect-error, a key without a schema refuses the name in the list
	world.events.register(ErasedEvent, ["length", "x"]);
}

void eventFieldNameAssertions;
void eventDefVarianceAssertions;
void signalKeyAssertions;
