/**
 * The probes for the API surface. Each one is small, and each one has an exact
 * expected value.
 *
 * `driver.mjs` holds the layers that run against the continuous simulation. Those
 * layers give the deepest checks, because the reference net gives an expected value
 * at each tick. But some parts of the API cannot go into a net that must keep its
 * meaning:
 *
 *   - a cycle in a relation. The net must have no cycle in its ports, and a walk over
 *     a cycle must not run without an end. Therefore the guard needs its own world.
 *   - a mistake. A read of a resource that is absent, or a restore of a snapshot from
 *     a world with a different shape, must give a named error. A run that made the
 *     mistake could not continue.
 *   - a replay. `replayCommandLog` needs a second, fresh world. It then compares the
 *     hash of the state at each tick with the hash of the first run.
 *   - the batch paths, such as `batchAddComponent`, which take an archetype and not
 *     an entity. The net changes one agent at a time.
 *   - the combinators for a run condition, where the model must know the exact set of
 *     ticks. The simulation gates one system on one resource, and that is all that a
 *     tick-accurate model can hold there.
 *   - a refusal that a development build alone raises. The net runs in both builds,
 *     so it can hold no assertion that one build does not make. `devBuild` reads
 *     which build is under test, and a probe with two arms takes the right one.
 *   - a world with no plugin, and a plugin written outside this package. Each world
 *     the simulation builds installs four plugins. So no layer there reads what a
 *     bare slot answers.
 *   - a phase the caller added. The simulation uses the built-in seven. The order of
 *     a new phase against them needs a schedule of its own.
 *
 * Each probe below has a model, and it is not a check that the call does not throw.
 * A probe that only asked "did this throw" would pass against an ECS that gave the
 * wrong answer, and that is the failure mode of this whole tool.
 *
 * Use this tool only for local work, as you use the other tools in `bench/`. It is
 * not a part of the package.
 */
import { Divergence } from "./driver.mjs";
import { aos } from "./aos.mjs";

/** A world with the snapshot plugin installed. The tools here drive capture
 * and restore, so they take it. A consumer installs only the plugins it
 * names, and carries no code for the rest. */
function snapshotWorld(lib, options) {
	return lib.ECS.create({
		...options,
		plugins: [lib.snapshots(), lib.events(), lib.relations(), lib.observers()]
	});
}

/** Report a failure through the same channel that the driver uses. */
function bad(what, msg) {
	throw new Divergence(`surface/${what}: ${msg}`);
}

/**
 * The count of the assertions that the probes made in this process.
 *
 * Each probe gives back its own delta of this counter. `PROBES` holds a floor for
 * each probe. Therefore the number that a probe reports is the number of the
 * comparisons that it made.
 *
 * A number in the text of the file cannot show this. A probe that makes no
 * comparison still reports a number that is more than zero. Then the floor passes,
 * and it shows nothing.
 */
let CHECKS = 0;

/** Count one assertion that this file makes directly, and not with a helper. */
function counted() {
	CHECKS++;
}

function eq(what, name, got, want) {
	CHECKS++;
	if (got !== want) bad(what, `${name} is ${got}, want ${want}`);
}

function eqList(what, name, got, want) {
	CHECKS++;
	const g = [...got];
	const w = [...want];
	if (g.length !== w.length || g.some((v, i) => v !== w[i])) {
		bad(what, `${name} is [${g}], want [${w}]`);
	}
}

/** Run `fn`, and require it to throw an `ECSError` of the given category.
 *
 * An `ECSError` carries its code in `category`, and `isEcsError` is the narrow test
 * for it. Both come from the public entry, so a probe that reads them keeps the error
 * surface itself under test. */
function throwsWith(lib, what, name, category, fn) {
	counted();
	let err = null;
	try {
		fn();
	} catch (e) {
		err = e;
	}
	if (err === null) bad(what, `${name} did not throw, and ${category} was the expected error`);
	if (!lib.isEcsError(err)) {
		bad(what, `${name} threw ${err.name}, which is not an ECSError: ${err.message}`);
	}
	if (err.category !== category) bad(what, `${name} threw ${err.category}, want ${category}`);
}

/** Require the throw, and require the message to name each of `needles`.
 *
 * The category alone is a weak test. Several call sites raise one category. A
 * message that named the wrong value carries the same one. Each needle is a
 * fact the caller acts on. It names the value that caused the fault, or the
 * call to make instead. It gives the error back, so a caller reads more. */
function throwsNaming(lib, what, name, category, needles, fn) {
	let err = null;
	try {
		fn();
	} catch (e) {
		err = e;
	}
	counted();
	if (err === null) bad(what, `${name} did not throw, and ${category} was the expected error`);
	counted();
	if (!lib.isEcsError(err)) {
		bad(what, `${name} threw ${err.name}, which is not an ECSError: ${err.message}`);
	}
	eq(what, `${name}: the category`, err.category, category);
	for (const needle of needles) {
		counted();
		if (!String(err.message).includes(needle)) {
			bad(what, `${name}: the message does not name "${needle}": ${err.message}`);
		}
	}
	return err;
}

/** The length of the events section, which is the last one of a save. Version 5 brought it. */
const eventsLength = (view) => (view.getUint32(4, true) >= 5 ? view.getUint32(28, true) : 0);

/**
 * Every fact that a refused restore promises about its error.
 *
 * `ECSRestoreError` is an `ECSError` with the category
 * `SNAPSHOT_RESTORE_FAILED`. It keeps its own class beside `StoreRestoreError`
 * and `SparseRestoreError`. One caller catches a class per restore layer.
 * Another branches on the category through `isEcsError`. Both routes must
 * answer, so this reads both.
 *
 * The class test alone passed while the category was absent. This replaces
 * that state.
 */
function refusalShape(lib, what, name, err, ECSRestoreError) {
	counted();
	if (!lib.isEcsError(err)) {
		bad(what, `${name}: the restore threw ${err.name}, which is not an ECSError: ${err.message}`);
	}
	eq(
		what,
		`${name}: the category of the refusal`,
		err.category,
		lib.ECS_ERROR.SNAPSHOT_RESTORE_FAILED
	);
	eq(what, `${name}: the name of the refusal`, err.name, "ECSRestoreError");
	counted();
	if (!(err instanceof ECSRestoreError)) {
		bad(what, `${name}: the restore threw ${err.name}, want ECSRestoreError: ${err.message}`);
	}
}

/**
 * Whether the build under test keeps its development guards.
 *
 * Several refusals below exist in a development build alone. A probe that ran
 * one against a production build reads a value where it expects a throw. Or it
 * reaches a path that fails somewhere else. No export answers the question, so
 * this reads a behaviour that the two builds document differently.
 *
 * `ecs.getField` of a field that the component does not have is that behaviour.
 * A development build throws `FIELD_NOT_REGISTERED`, and a production build
 * gives `NaN`. Therefore each arm here is the documented answer of one of them.
 *
 * `ecs.getField` of a component that the entity does not hold runs here too. Both
 * builds throw `COMPONENT_NOT_REGISTERED`.
 *
 * `singleEntity` on an empty query runs here as well. Both builds throw
 * `QUERY_NOT_SINGLETON`, and the net cannot reach that arm, because the net holds
 * exactly one ROOT.
 *
 * The answer is a property of the module under test, so this runs one time. It
 * counts no assertion of its own. Therefore the work that both builds do
 * reports one number in both.
 */
let DEV_BUILD = null;
function devBuild(lib) {
	if (DEV_BUILD !== null) return DEV_BUILD;
	const what = "build";
	const ecs = new lib.ECS({ deterministic: true });
	const Absent = ecs.registerComponent({ v: "i32" }, { name: "Absent" });
	const attempt = (fn) => {
		try {
			return { err: null, got: fn() };
		} catch (err) {
			return { err, got: undefined };
		}
	};
	const single = attempt(() => ecs.query(Absent).singleEntity());
	const missing = attempt(() => ecs.getField(ecs.spawn(), Absent, "v"));
	const { err, got } = attempt(() =>
		ecs.getField(ecs.spawnBundle(Absent({ v: 1 })), Absent, "nope")
	);
	ecs.dispose();
	if (!lib.isEcsError(single.err) || single.err.category !== lib.ECS_ERROR.QUERY_NOT_SINGLETON) {
		bad(
			what,
			`singleEntity on a query with no match gave ${single.err?.category ?? single.err ?? single.got}, want QUERY_NOT_SINGLETON`
		);
	}
	const refused = missing.err?.category ?? missing.err?.name ?? missing.got;
	if (!lib.isEcsError(missing.err) || refused !== lib.ECS_ERROR.COMPONENT_NOT_REGISTERED) {
		bad(
			what,
			`getField of a component the entity lacks gave ${refused}, want COMPONENT_NOT_REGISTERED`
		);
	}
	if (err === null) {
		if (!Number.isNaN(got)) {
			bad(what, `getField of a field the component lacks gave ${got}, want NaN`);
		}
		DEV_BUILD = false;
		return DEV_BUILD;
	}
	if (!lib.isEcsError(err) || err.category !== lib.ECS_ERROR.FIELD_NOT_REGISTERED) {
		bad(
			what,
			`getField of a field the component lacks threw ${err.category ?? err.name}, want FIELD_NOT_REGISTERED`
		);
	}
	DEV_BUILD = true;
	return DEV_BUILD;
}

// ── 1. the guards on a traversal ────────────────────────────────────────────
/**
 * A cycle in a relation chain, and truncation by `maxDepth`.
 *
 * The net has no cycle in its ports, and `driver.mjs` cannot make one: a cycle would
 * break each other layer. But a walk over a cycle must not run without an end, and it
 * must report the cycle in a development build. This probe makes the cycle and pins
 * both behaviours. Refer to `cyclicWalk`.
 *
 * It also pins the meaning of `maxDepth`. `maxDepth` counts edges, so `maxDepth = 1`
 * gives two levels. The record chain in `world.mjs` checks the same rule over a chain
 * that is hundreds of levels deep. This probe checks the small values, where an error
 * of one is easy to see.
 */
export function traversalGuards(lib) {
	const what = "traversal";
	const at = CHECKS;
	const { ECS, HIERARCHY_UNBOUNDED } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const N = ecs.registerComponent({ d: "i32" }, { name: "N" });
	const P = ecs.relations.register({ exclusive: true, onDeleteTarget: "clear" });
	// A chain of five: 0 <- 1 <- 2 <- 3 <- 4, with 0 as the root.
	const chain = [];
	for (let i = 0; i < 5; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, N, { d: i });
		chain.push(e);
	}
	for (let i = 1; i < 5; i++) ecs.relations.add(chain[i], P, chain[i - 1]);

	const walk = (md) => {
		const out = [];
		const q = ecs.query(N);
		(md === undefined ? q.hierarchy(P) : q.hierarchy(P, md)).forEachEntity((e) => out.push(e));
		return out;
	};
	// A walk gives a parent before its children, so the order is the chain itself.
	eqList(what, "hierarchy with no limit", walk(), chain);
	eqList(what, "hierarchy with HIERARCHY_UNBOUNDED", walk(HIERARCHY_UNBOUNDED), chain);
	// `maxDepth` counts edges. Therefore a limit of 1 gives the root and one level.
	eqList(what, "hierarchy with maxDepth 0", walk(0), [chain[0]]);
	eqList(what, "hierarchy with maxDepth 1", walk(1), chain.slice(0, 2));
	eqList(what, "hierarchy with maxDepth 3", walk(3), chain.slice(0, 4));
	// The eager helpers over the same chain. `ancestorsOf` starts at the entity.
	eqList(what, "ancestorsOf over four edges", ecs.relations.ancestorsOf(chain[4], P), [
		chain[4],
		chain[3],
		chain[2],
		chain[1],
		chain[0]
	]);
	eq(what, "rootOf over four edges", ecs.relations.rootOf(chain[4], P), chain[0]);
	eqList(what, "cascadeOf from the root", ecs.relations.cascadeOf(chain[0], P), chain);

	// ── the cycle ───────────────────────────────────────────────────────────
	// Close the chain: the root now points at the tail.
	//
	// `relation_service.ts` promises two behaviours here, one for each build, and
	// this probe pins both:
	//
	//   - a development build must give a loud `RELATION_CYCLE`
	//   - a production build must take a safe early-out, and it must never hang. The
	//     guard for the cycle is `if (DEV)`-gated, and the visited set is not.
	//
	// The promise that matters most in production is the one about the hang, and the
	// only proof of it is that the call returns. Therefore the next line running is
	// the assertion. `cyclicWalk` below accepts either behaviour, and it requires the
	// result of the production arm to name no entity two times, a walk that repeated
	// an entity would be going around the cycle.
	ecs.relations.add(chain[0], P, chain[4]);
	cyclicWalk(lib, what, "ancestorsOf over a cycle", () => ecs.relations.ancestorsOf(chain[4], P));
	cyclicWalk(lib, what, "rootOf over a cycle", () => [ecs.relations.rootOf(chain[4], P)]);
	cyclicWalk(lib, what, "hierarchy over a cycle", () => walk());
	ecs.dispose();
	return CHECKS - at;
}

/**
 * Run a walk over a chain that holds a cycle, and accept either documented result.
 *
 * A development build must throw `RELATION_CYCLE`. A production build must return,
 * and its result must name no entity two times. Neither build may run without an end,
 * and the return of this function is the proof of that.
 */
function cyclicWalk(lib, what, name, fn) {
	counted();
	let out = null;
	try {
		out = fn();
	} catch (e) {
		if (!lib.isEcsError(e) || e.category !== lib.ECS_ERROR.RELATION_CYCLE) {
			bad(what, `${name} threw ${e.category ?? e.name}, want RELATION_CYCLE: ${e.message}`);
		}
		return; // the development arm
	}
	// The production arm. The walk stopped, so it did not hang. It must also have
	// stopped rather than gone around: no entity may appear two times.
	const seen = new Set();
	for (const e of out) {
		if (seen.has(e)) {
			bad(what, `${name} returned ${e} two times, the walk went around the cycle`);
		}
		seen.add(e);
	}
}

// ── 2. the built-in relations ───────────────────────────────────────────────
/**
 * `registerChildOf` and `registerIsA`.
 *
 * Both are thin: each one is a call of `relations.register` with a chosen cardinality
 * and cleanup policy. Therefore the value of a check is in the default of each one,
 * because a caller depends on it and a change to it is silent.
 *
 *   - `ChildOf` defaults to `"delete"`. The death of a parent must destroy the
 *     complete subtree.
 *   - `IsA` defaults to `"clear"`. The death of an exemplar must leave its instances
 *     alive, and it must drop the link.
 */
export function builtinRelations(lib) {
	const what = "builtins";
	const at = CHECKS;
	const { ECS, registerChildOf, registerIsA } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const T = ecs.registerComponent({ v: "i32" }, { name: "T" });
	const ChildOf = registerChildOf(ecs);
	const IsA = registerIsA(ecs);
	const e = [];
	for (let i = 0; i < 7; i++) {
		const x = ecs.spawn();
		ecs.addComponent(x, T, { v: i });
		e.push(x);
	}
	// A tree: 0 is the root, 1 and 2 are its children, 3 and 4 are children of 1.
	ecs.relations.add(e[1], ChildOf, e[0]);
	ecs.relations.add(e[2], ChildOf, e[0]);
	ecs.relations.add(e[3], ChildOf, e[1]);
	ecs.relations.add(e[4], ChildOf, e[1]);
	eqList(what, "the children of the root", ecs.relations.sourcesOf(e[0], ChildOf), [e[1], e[2]]);
	eqList(what, "ancestorsOf a leaf", ecs.relations.ancestorsOf(e[3], ChildOf), [e[3], e[1], e[0]]);
	eq(what, "rootOf a leaf", ecs.relations.rootOf(e[3], ChildOf), e[0]);
	// `cascadeOf` promises breadth-first order, parents before children.
	eqList(what, "cascadeOf the root", ecs.relations.cascadeOf(e[0], ChildOf), [
		e[0],
		e[1],
		e[2],
		e[3],
		e[4]
	]);
	// The default of `ChildOf` is `"delete"`. Therefore the subtree dies with the root.
	ecs.despawn(e[0]);
	for (const x of [e[0], e[1], e[2], e[3], e[4]]) {
		counted();
		if (ecs.isAlive(x)) bad(what, `entity ${x} is alive, and the ChildOf cascade must destroy it`);
	}
	counted();
	if (!ecs.isAlive(e[5]) || !ecs.isAlive(e[6])) {
		bad(what, `the ChildOf cascade destroyed an entity that is not in the tree`);
	}

	// The default of `IsA` is `"clear"`. Therefore an instance outlives its exemplar.
	ecs.relations.add(e[5], IsA, e[6]);
	eq(what, "the exemplar of an instance", ecs.relations.targetOf(e[5], IsA), e[6]);
	ecs.despawn(e[6]);
	counted();
	if (!ecs.isAlive(e[5])) bad(what, `the IsA default must not destroy an instance`);
	eq(what, "the exemplar after its death", ecs.relations.targetOf(e[5], IsA), undefined);
	ecs.dispose();
	return CHECKS - at;
}

// ── 3. the wildcard read ────────────────────────────────────────────────────
/**
 * The `(*, T)` query, "which entities point at this target, through any relation".
 *
 * `forEachRelatedTo` is that query, and a system that uses it must list
 * `ANY_RELATION` in `relationReads`. This probe runs it inside a system, so the
 * access check of the development build is watching, and it compares the result with
 * the same question asked one relation at a time.
 */
export function wildcardRead(lib) {
	const what = "wildcard";
	const at = CHECKS;
	const { ECS, SCHEDULE, ANY_RELATION } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const T = ecs.registerComponent({ v: "i32" }, { name: "T" });
	const R1 = ecs.relations.register({ exclusive: true, onDeleteTarget: "clear" });
	const R2 = ecs.relations.register({ multi: true, onDeleteTarget: "clear" });
	const e = [];
	for (let i = 0; i < 6; i++) {
		const x = ecs.spawn();
		ecs.addComponent(x, T, { v: i });
		e.push(x);
	}
	ecs.relations.add(e[1], R1, e[0]);
	ecs.relations.add(e[2], R2, e[0]);
	ecs.relations.add(e[3], R2, e[0]);
	ecs.relations.add(e[4], R2, e[5]);

	const q = ecs.query(T);
	let got = null;
	const reader = ecs.registerSystem({
		name: "wildcard-reader",
		reads: [T],
		writes: [],
		// the authorisation for a `(*, T)` walk. It does not authorise a read of one
		// named relation. The documentation says so, and `sourcesOf` below is a host
		// call outside a system, so it needs no declaration.
		relationReads: [ANY_RELATION],
		fn: () => {
			const out = [];
			q.forEachRelatedTo(e[0], (x) => out.push(x));
			out.sort((a, b) => a - b);
			got = out;
		}
	});
	ecs.addSystems(SCHEDULE.UPDATE, reader);
	ecs.startup();
	ecs.update(1);
	// The same answer, from the reads of one relation at a time.
	const want = [...ecs.relations.sourcesOf(e[0], R1), ...ecs.relations.sourcesOf(e[0], R2)].sort(
		(a, b) => a - b
	);
	eqList(what, "forEachRelatedTo against the per-relation reads", got, want);
	// `sourcesOfAny` answers the same question, and it names the relation as well.
	const anyPairs = ecs.relations.sourcesOfAny(e[0]);
	eqList(
		what,
		"sourcesOfAny against the per-relation reads",
		anyPairs.map(([, s]) => s).sort((a, b) => a - b),
		want
	);
	// `pairsOf` gives the complete relation.
	eqList(
		what,
		"pairsOf(R2)",
		ecs.relations.pairsOf(R2).map(([s, t]) => `${s}>${t}`),
		[`${e[2]}>${e[0]}`, `${e[3]}>${e[0]}`, `${e[4]}>${e[5]}`]
	);
	eq(what, "the count of the registered relations", ecs.relations.count, 2);
	ecs.dispose();
	return CHECKS - at;
}

// ── 4. the templates and the batch paths ────────────────────────────────────
/**
 * `template`, `spawn`, `spawnBundle`, `spawnMany` with overrides,
 * `batchAddComponent` and `batchRemoveComponent`, against a `Map` model.
 *
 * `batchAddComponent` takes an archetype and not an entity. The net changes one agent
 * at a time, so it cannot reach that path. The batch path writes one column at a
 * time, with a `fill`, so an error in it gives the wrong value for each row of the
 * archetype and not for one row.
 */
export function templatesAndBatch(lib) {
	const what = "templates";
	const at = CHECKS;
	const { ECS, bundle } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
	const Vel = ecs.registerComponent({ dx: "i32" }, { name: "Vel" });
	const Mark = ecs.registerComponent({}, { name: "Mark" });
	const Extra = ecs.registerComponent({ n: "i32" }, { name: "Extra" });

	// The model: entity -> { x, y, dx, mark, n }.
	const model = new Map();

	const tpl = ecs.template(bundle(Pos, { x: 1, y: 2 }), bundle(Vel, { dx: 3 }));
	// One entity from the template, with no override.
	const a = ecs.spawn(tpl);
	model.set(a, { x: 1, y: 2, dx: 3, mark: false, n: null });
	// One entity from the template, with an override for one field. The map of the
	// overrides is flat: it takes a field name, and not a component name.
	const b = ecs.spawn(tpl, { x: 10 });
	model.set(b, { x: 10, y: 2, dx: 3, mark: false, n: null });
	// A bulk spawn with one shared override. The write is one `fill` for each column,
	// so a bug gives the same wrong value to each row.
	const many = ecs.spawnMany(tpl, 5, { dx: 9 });
	for (const e of many) model.set(e, { x: 1, y: 2, dx: 9, mark: false, n: null });
	// `spawnBundle` is the authoring form with no template.
	const c = ecs.spawnBundle(bundle(Pos, { x: 7, y: 8 }), bundle(Vel, { dx: 6 }), Mark);
	model.set(c, { x: 7, y: 8, dx: 6, mark: true, n: null });

	const check = (stage) => {
		for (const [e, m] of model) {
			eq(what, `${stage}: ${e}.Pos.x`, ecs.getField(e, Pos, "x"), m.x);
			eq(what, `${stage}: ${e}.Pos.y`, ecs.getField(e, Pos, "y"), m.y);
			eq(what, `${stage}: ${e}.Vel.dx`, ecs.getField(e, Vel, "dx"), m.dx);
			eq(what, `${stage}: ${e} has Mark`, ecs.hasComponent(e, Mark), m.mark);
			eq(what, `${stage}: ${e} has Extra`, ecs.hasComponent(e, Extra), m.n !== null);
			if (m.n !== null) eq(what, `${stage}: ${e}.Extra.n`, ecs.getField(e, Extra, "n"), m.n);
		}
	};
	check("after the spawns");

	// ── the batch paths ─────────────────────────────────────────────────────
	// Find the archetype of the bulk-spawned rows, and add a component to the whole
	// archetype at one time. Each row of it must get the same value.
	let target = null;
	ecs.query(Pos, Vel).forEachArchetype((arch) => {
		if (arch.hasComponent(Mark.id)) return;
		if (target === null) target = arch.id;
	});
	counted();
	if (target === null) bad(what, `no archetype of {Pos, Vel} with no Mark was found`);
	// Collect the members before the add: the add moves every row to a new archetype.
	const members = [];
	ecs.query(Pos, Vel).forEachArchetype((arch) => {
		if (arch.id !== target) return;
		const ids = arch.entityIds;
		for (let i = 0; i < arch.entityCount; i++) members.push(ids[i]);
	});
	ecs.batchAddComponent(target, Extra, { n: 42 });
	for (const e of members) model.get(e).n = 42;
	check("after batchAddComponent");

	// And back again. `batchRemoveComponent` takes the archetype that the add made.
	let withExtra = null;
	ecs.query(Pos, Vel, Extra).forEachArchetype((arch) => {
		if (withExtra === null) withExtra = arch.id;
	});
	counted();
	if (withExtra === null) bad(what, `batchAddComponent made no archetype that holds Extra`);
	ecs.batchRemoveComponent(withExtra, Extra);
	for (const e of members) model.get(e).n = null;
	check("after batchRemoveComponent");

	// `getEntityIndex` and `entityIdAtRow` are the two helpers for an id. The model
	// above holds each id, so both have an exact expected value here.
	const { getEntityIndex } = lib;
	for (const e of model.keys()) {
		counted();
		if (getEntityIndex(e) < 0) bad(what, `getEntityIndex(${e}) is negative`);
	}
	// `entityIdAtRow` reads the id out of a row of an archetype. Therefore the two
	// helpers must agree for each row of each archetype that the model holds. The row
	// must give the same id again.
	ecs.query(Pos, Vel).forEachArchetype((arch) => {
		const ids = arch.entityIds;
		for (let row = 0; row < arch.entityCount; row++) {
			eq(what, `entityIdAtRow(${arch.id}, ${row})`, ecs.entityIdAtRow(arch.id, row), ids[row]);
		}
	});
	ecs.dispose();
	return CHECKS - at;
}

// ── 5. the complete vocabulary of the write seam ────────────────────────────
/**
 * The host commands that the simulation does not use: `spawn` and `despawn`, plus
 * `spawnEntry`, the `onSpawned` callback, `push`, `pendingCount`, `clear`, and
 * `uninstallHostCommands`.
 *
 * The quarantine in `world.mjs` uses `disable`, `enable`, `add_component`,
 * `remove_component` and `set_field`. Therefore this probe covers the two that are
 * left, and it covers the shape of the queue.
 */
export function hostSeamVocabulary(lib) {
	const what = "host-seam";
	const at = CHECKS;
	const { ECS, installHostCommands, uninstallHostCommands, spawnEntry } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const queue = installHostCommands(ecs);
	const Pos = ecs.registerComponent({ x: "i32" }, { name: "Pos" });
	const Tag = ecs.registerComponent({}, { name: "Tag" });
	ecs.startup();

	// A `spawn` command, with the typed entry builder and the callback that learns the
	// new id. The id exists only after the deferred create, so the callback is the
	// only way for the host to learn it.
	let born = null;
	queue.spawn([spawnEntry(Pos, { x: 5 }), spawnEntry(Tag, {})], (id) => {
		born = id;
	});
	eq(what, "the pending count after one spawn", queue.pendingCount, 1);
	ecs.update(1);
	eq(what, "the pending count after the drain", queue.pendingCount, 0);
	counted();
	if (born === null) bad(what, `onSpawned did not run`);
	counted();
	if (!ecs.isAlive(born)) bad(what, `the spawned entity ${born} is not alive`);
	eq(what, "the field of the spawned entity", ecs.getField(born, Pos, "x"), 5);
	eq(what, "the tag of the spawned entity", ecs.hasComponent(born, Tag), true);

	// `push` takes a command that is already built. That is the path a codec for the
	// SAB ring, or a replay of a log, uses.
	queue.push({ kind: "set_field", eid: born, def: Pos, field: "x", value: 11 });
	ecs.update(1);
	eq(what, "the field after a pushed set_field", ecs.getField(born, Pos, "x"), 11);

	// `clear` drops the buffer with no apply.
	queue.push({ kind: "set_field", eid: born, def: Pos, field: "x", value: 99 });
	eq(what, "the count that clear dropped", queue.clear(), 1);
	ecs.update(1);
	eq(what, "the field after a cleared command", ecs.getField(born, Pos, "x"), 11);

	// A `despawn` command.
	queue.despawn(born);
	ecs.update(1);
	eq(what, "the entity after a despawn command", ecs.isAlive(born), false);

	// `uninstallHostCommands` removes the apply system. Therefore a command that
	// comes after it is never applied.
	const second = ecs.spawn();
	ecs.addComponent(second, Pos, { x: 1 });
	eq(what, "uninstall reports that it found the seam", uninstallHostCommands(ecs, queue), true);
	eq(what, "a second uninstall reports nothing", uninstallHostCommands(ecs, queue), false);
	queue.setField(second, Pos, "x", 77);
	ecs.update(1);
	eq(what, "the field after the seam is gone", ecs.getField(second, Pos, "x"), 1);
	ecs.dispose();
	return CHECKS - at;
}

// ── 6. the replay of a command log ──────────────────────────────────────────
/**
 * Record a session, write it as JSON, read it back, and replay it into a fresh world.
 * The hash of the state after each tick must be equal, tick for tick.
 *
 * This is a metamorphic oracle, and it needs no reference implementation: two runs of
 * the same command stream over the same world must give the same state. It also
 * covers `serializeCommandLog` and `deserializeCommandLog`, because the replay reads
 * the log that came back from JSON, and not the log in memory.
 */
export function commandReplay(lib) {
	const what = "replay";
	const at = CHECKS;
	const {
		ECS,
		SCHEDULE,
		installHostCommands,
		HostCommandRecorder,
		serializeCommandLog,
		deserializeCommandLog,
		replayCommandLog,
		spawnEntry
	} = lib;

	// One builder, used two times. The replay needs a world with the same shape: the
	// same components, registered in the same order, and the same systems.
	const build = (recorder) => {
		const ecs = snapshotWorld(lib, { deterministic: true });
		const queue = installHostCommands(ecs, recorder === null ? undefined : { recorder });
		const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
		const Vel = ecs.registerComponent({ dx: "i32" }, { name: "Vel" });
		const Tag = ecs.registerComponent({}, { name: "Tag" });
		const q = ecs.query(Pos, Vel);
		// A system that integrates, so the state depends on the count of the ticks and
		// not on the commands alone.
		const move = ecs.registerSystem({
			name: "move",
			reads: [Vel],
			writes: [Pos],
			fn: () => {
				q.forEachColumns((cols, count) => {
					const { x } = cols.mut(Pos);
					const { dx } = cols.read(Vel);
					for (let i = 0; i < count; i++) x[i] += dx[i];
				});
			}
		});
		ecs.addSystems(SCHEDULE.UPDATE, move);
		return { ecs, queue, Pos, Vel, Tag };
	};

	const recorder = new HostCommandRecorder(7);
	const first = build(recorder);
	// Seed-time commands drain at PRE_STARTUP, so they go in before `startup()`.
	const seeded = [];
	first.queue.spawn(
		[spawnEntry(first.Pos, { x: 0, y: 0 }), spawnEntry(first.Vel, { dx: 2 })],
		(id) => seeded.push(id)
	);
	first.ecs.startup();
	counted();
	if (seeded.length !== 1) bad(what, `the seed-time spawn did not apply at PRE_STARTUP`);

	// A short session with a command of every kind that the queue offers.
	const hashes = [];
	const spawnedPerTick = [];
	for (let t = 0; t < 8; t++) {
		if (t % 2 === 0) {
			first.queue.spawn(
				[spawnEntry(first.Pos, { x: t, y: t }), spawnEntry(first.Vel, { dx: 1 })],
				(id) => spawnedPerTick.push(id)
			);
		}
		if (t === 3) first.queue.add(seeded[0], first.Tag, {});
		if (t === 5) first.queue.remove(seeded[0], first.Tag);
		if (t === 6) first.queue.disable(seeded[0]);
		if (t === 7) first.queue.enable(seeded[0]);
		first.queue.setField(seeded[0], first.Pos, "y", t);
		if (t === 4 && spawnedPerTick.length > 0) first.queue.despawn(spawnedPerTick[0]);
		first.ecs.update(0.25);
		hashes.push(first.ecs.snapshots.stateHash());
	}
	const log = recorder.snapshotLog();
	eq(what, "the count of the recorded ticks", log.ticks.length, 8);
	counted();
	if (log.startup.length !== 1) {
		bad(what, `the startup bucket holds ${log.startup.length} commands, want 1`);
	}
	eq(what, "the seed that the log carries", log.seed, 7);
	first.ecs.dispose();

	// ── the round trip through JSON, and the replay ─────────────────────────
	const revived = deserializeCommandLog(serializeCommandLog(log));
	const second = build(null);
	const result = replayCommandLog(second.ecs, second.queue, revived);
	eq(what, "the count of the replayed ticks", result.ticks, 8);
	eq(what, "the count of the seed-time commands", result.startupCommands, 1);
	eqList(what, "the hash of the state after each tick", result.stateHashes, hashes);
	second.ecs.dispose();
	return CHECKS - at;
}

// ── 7. the run conditions and the system sets ───────────────────────────────
/**
 * Each combinator for a run condition, against an exact model of the ticks.
 *
 * `driver.mjs` gates one system on `runIfResourceEq`, because the driver controls the
 * value of that resource and can therefore predict the ticks. The others need the
 * count of the ticks of the ECS itself, so they get a world of their own here, where
 * the model is a simple loop.
 *
 * A false condition must also leave no other mark: the documentation says that a tick
 * that the gate skipped is not different from a tick where the system is absent.
 */
export function runConditions(lib) {
	const what = "conditions";
	const at = CHECKS;
	const {
		ECS,
		SCHEDULE,
		resourceKey,
		runEveryNTicks,
		runIfResourceEq,
		runIfAnyMatch,
		runIfNot,
		runIfAll,
		runIfAny,
		systemSet
	} = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const Mark = ecs.registerComponent({ v: "i32" }, { name: "Mark" });
	const Mode = resourceKey("mode");
	ecs.resources.register(Mode, 0);

	const runs = {
		every2: 0,
		every3off1: 0,
		modeIs1: 0,
		notMode1: 0,
		allGates: 0,
		anyGate: 0,
		anyMark: 0,
		setA: 0,
		setB: 0
	};
	const counter = (key) => () => {
		runs[key]++;
	};
	const mk = (name, key) => ecs.registerSystem({ name, reads: [], writes: [], fn: counter(key) });

	// The driver of the value of the resource. It runs first, so a gate in a later
	// phase sees the value of this tick.
	let mode = 0;
	const setMode = ecs.registerSystem({
		name: "set-mode",
		reads: [],
		writes: [],
		resourceWrites: [Mode],
		fn: (ctx) => ctx.setResource(Mode, mode)
	});
	ecs.addSystems(SCHEDULE.PRE_UPDATE, setMode);

	const qMark = ecs.query(Mark);
	const setAll = systemSet("all-of-them");
	ecs.addSystems(
		SCHEDULE.UPDATE,
		{ system: mk("every2", "every2"), runIf: runEveryNTicks(2) },
		{ system: mk("every3off1", "every3off1"), runIf: runEveryNTicks(3, 1) },
		{ system: mk("modeIs1", "modeIs1"), runIf: runIfResourceEq(Mode, 1) },
		{ system: mk("notMode1", "notMode1"), runIf: runIfNot(runIfResourceEq(Mode, 1)) },
		{
			system: mk("allGates", "allGates"),
			runIf: runIfAll(runEveryNTicks(2), runIfResourceEq(Mode, 1))
		},
		{
			system: mk("anyGate", "anyGate"),
			runIf: runIfAny(runEveryNTicks(2), runIfResourceEq(Mode, 1))
		},
		{ system: mk("anyMark", "anyMark"), runIf: runIfAnyMatch(qMark) },
		// two members of one set. `configureSet` gives the set one condition, and each
		// member inherits it.
		{ system: mk("setA", "setA"), set: setAll },
		{ system: mk("setB", "setB"), set: setAll }
	);
	ecs.configureSet(setAll, { runIf: runIfResourceEq(Mode, 2) });
	ecs.startup();

	// The model. `runEveryNTicks` reads `ctx.ecsTick`. The tick of the ECS during the
	// N-th call of `update` is N-1, so the index of this loop is that tick. A read of
	// `getCurrentTick()` before the call gives the tick of the previous update, which
	// is one step early.
	const want = {
		every2: 0,
		every3off1: 0,
		modeIs1: 0,
		notMode1: 0,
		allGates: 0,
		anyGate: 0,
		anyMark: 0,
		setA: 0,
		setB: 0
	};
	for (let i = 0; i < 12; i++) {
		mode = i % 3;
		// A `Mark` entity exists from tick 4 on, so `runIfAnyMatch` must be false before
		// that and true after it.
		if (i === 4) {
			const e = ecs.spawn();
			ecs.addComponent(e, Mark, { v: 1 });
		}
		const tick = i;
		const e2 = tick % 2 === 0;
		const e3 = (tick - 1) % 3 === 0;
		const m1 = mode === 1;
		const m2 = mode === 2;
		const hasMark = i >= 4;
		if (e2) want.every2++;
		if (e3) want.every3off1++;
		if (m1) want.modeIs1++;
		if (!m1) want.notMode1++;
		if (e2 && m1) want.allGates++;
		if (e2 || m1) want.anyGate++;
		if (hasMark) want.anyMark++;
		if (m2) {
			want.setA++;
			want.setB++;
		}
		ecs.update(1);
	}
	for (const key of Object.keys(want)) {
		eq(what, `the runs of the system gated by ${key}`, runs[key], want[key]);
	}
	ecs.dispose();
	return CHECKS - at;
}

// ── 8. the lifecycle of a resource, and the edges of an event ───────────────
/**
 * A resource goes present, absent, present again. An event channel gives no row when
 * nobody emitted.
 *
 * Both are lifecycle rules that the continuous simulation cannot break, because it
 * registers each resource one time and emits on each tick. The rule that a read of an
 * absent resource must give a named error is what a caller depends on.
 */
export function resourceAndEventEdges(lib) {
	const what = "resources";
	const at = CHECKS;
	const { ECS, SCHEDULE, resourceKey, eventKey, signalKey, ECS_ERROR } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const Cfg = resourceKey("cfg");
	eq(what, "has() before the register", ecs.resources.has(Cfg), false);
	throwsWith(lib, what, "get() before the register", ECS_ERROR.RESOURCE_NOT_REGISTERED, () =>
		ecs.resources.get(Cfg)
	);
	ecs.resources.register(Cfg, { n: 1 });
	eq(what, "has() after the register", ecs.resources.has(Cfg), true);
	eq(what, "the value after the register", ecs.resources.get(Cfg).n, 1);
	throwsWith(lib, what, "a second register", ECS_ERROR.RESOURCE_ALREADY_REGISTERED, () =>
		ecs.resources.register(Cfg, { n: 2 })
	);
	ecs.resources.set(Cfg, { n: 3 });
	eq(what, "the value after set()", ecs.resources.get(Cfg).n, 3);
	ecs.resources.remove(Cfg);
	eq(what, "has() after remove()", ecs.resources.has(Cfg), false);
	// The key is free again. This is the present, absent, present axis.
	ecs.resources.register(Cfg, { n: 4 });
	eq(what, "the value after the second register", ecs.resources.get(Cfg).n, 4);

	// ── the events ──────────────────────────────────────────────────────────
	const Hit = eventKey("hit");
	const Ping = signalKey("ping");
	ecs.events.register(Hit, ["a", "b"]);
	ecs.events.registerSignal(Ping);
	let emit = 0;
	const seen = [];
	const signals = [];
	const em = ecs.registerSystem({
		name: "em",
		reads: [],
		writes: [],
		fn: (ctx) => {
			for (let i = 0; i < emit; i++) ctx.emit(Hit, { a: i, b: i * 2 });
			if (emit > 0) ctx.emit(Ping);
		}
	});
	const rd = ecs.registerSystem({
		name: "rd",
		reads: [],
		writes: [],
		fn: (ctx) => {
			const r = ctx.readEvents(Hit);
			const rows = [];
			for (let i = 0; i < r.length; i++) rows.push(`${r.a[i]}:${r.b[i]}`);
			seen.push(rows.join(","));
			signals.push(ctx.readEvents(Ping).length);
		}
	});
	ecs.addSystems(SCHEDULE.UPDATE, em);
	ecs.addSystems(SCHEDULE.POST_UPDATE, rd);
	ecs.startup();
	for (const n of [0, 2, 0, 3, 1, 0]) {
		emit = n;
		ecs.update(1);
	}
	// The reader runs in each update, after the emitter. Therefore a tick with no emit
	// must read nothing, and a tick that emits must read that tick alone.
	eqList(what, "the rows of the event channel per tick", seen, [
		"",
		"0:0,1:2",
		"",
		"0:0,1:2,2:4",
		"0:0",
		""
	]);
	eqList(what, "the count of the signal per tick", signals, [0, 1, 0, 1, 1, 0]);
	ecs.dispose();
	return CHECKS - at;
}

// ── 9. the guard on a sparse restore ────────────────────────────────────────
/**
 * A restore of a sparse snapshot into a world with a different shape must give a
 * named error, and it must not write a part of the state.
 *
 * The simulation restores into the world that made the bytes, so it can never reach
 * this path. A consumer that loads a save from an older build can.
 */
export function sparseRestoreGuard(lib) {
	const what = "sparse-restore";
	const at = CHECKS;
	const { ECS, SparseRestoreError } = lib;
	const a = snapshotWorld(lib, { deterministic: true });
	const A1 = a.registerComponent({ k: "i32" }, { storage: "sparse", name: "S1" });
	const ea = a.spawn();
	a.addComponent(ea, A1, { k: 5 });
	const bytes = a.snapshots.captureSparse();
	// The same shape restores.
	a.setField(ea, A1, "k", 9);
	a.snapshots.restoreSparse(bytes);
	eq(what, "the field after a restore into the same world", a.getField(ea, A1, "k"), 5);

	// A world with a different sparse shape must refuse the bytes.
	const b = snapshotWorld(lib, { deterministic: true });
	b.registerComponent({ k: "i32", extra: "i32" }, { storage: "sparse", name: "S1" });
	b.registerComponent({ z: "u8" }, { storage: "sparse", name: "S2" });
	let err = null;
	try {
		b.snapshots.restoreSparse(bytes);
	} catch (e) {
		err = e;
	}
	counted();
	if (err === null) bad(what, `a restore into a world with a different sparse shape did not throw`);
	counted();
	if (!(err instanceof SparseRestoreError)) {
		bad(what, `the restore threw ${err.name}, want SparseRestoreError: ${err.message}`);
	}
	a.dispose();
	b.dispose();
	return CHECKS - at;
}

// ── 10. the frame trace ─────────────────────────────────────────────────────
/**
 * `FrameTraceRecorder` against what the harness did.
 *
 * The trace is a development seam, and it records the systems, the commands and the
 * calls of the observers of one frame. The harness knows exactly which of those it
 * asked for. Therefore the count of each kind is a model, and this is not a check
 * that the recorder produced some output.
 */
export function frameTrace(lib) {
	const what = "trace";
	const at = CHECKS;
	const { ECS, SCHEDULE, FrameTraceRecorder } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const Pos = ecs.registerComponent({ x: "i32" }, { name: "Pos" });
	const Tag = ecs.registerComponent({}, { name: "Tag" });
	let adds = 0;
	ecs.observe(Tag, { name: "tag-watch", access: {}, onAdd: () => adds++ });
	const seeds = [];
	for (let i = 0; i < 3; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, Pos, { x: i });
		seeds.push(e);
	}
	const sys = ecs.registerSystem({
		name: "tagger",
		reads: [],
		writes: [],
		transitions: [{ whenHas: [Pos], add: [Tag], remove: [] }],
		fn: (ctx) => {
			for (const e of seeds) ctx.commands.add(e, Tag);
		}
	});
	ecs.addSystems(SCHEDULE.UPDATE, sys);
	ecs.startup();

	const rec = new FrameTraceRecorder();
	ecs.setTrace(rec);
	ecs.update(1);
	ecs.setTrace(null);
	const frames = rec.frames();
	// `setTrace` is `if (DEV)`-gated end to end, so a production build never installs
	// the sink and the recorder stays empty. That is the documented behaviour, and it
	// is the whole point of a development-only seam: the released package must pay
	// nothing for it. Therefore this probe has two arms, and the count of the frames
	// selects between them.
	//
	// The assertion about the callbacks of the observer holds in both builds, because
	// an observer is not a development seam.
	eq(what, "the calls of the onAdd observer", adds, 3);
	if (frames.length === 0) {
		// The production arm. Nothing else to read. The recorder is correctly inert.
		ecs.dispose();
		return CHECKS - at;
	}
	// One call of `update`, therefore one frame.
	eq(what, "the count of the recorded frames", frames.length, 1);
	const kinds = new Map();
	for (const ev of frames[0].events) kinds.set(ev.kind, (kinds.get(ev.kind) ?? 0) + 1);
	// The harness queued exactly three `add` commands, and the observer therefore fired
	// exactly three times. Both numbers are a model, and the trace must give them.
	eq(what, "the add commands that the trace recorded", kinds.get("command_queued") ?? 0, 3);
	eq(what, "the observer calls that the trace recorded", kinds.get("observer_fired") ?? 0, 3);
	// The trace must name the system, and it must pair each start with an end.
	eq(
		what,
		"the starts and the ends of the systems",
		kinds.get("system_start") ?? 0,
		kinds.get("system_end") ?? 0
	);
	// Every event of one kind must carry the entity that the harness named.
	const seenEntities = new Set();
	for (const ev of frames[0].events) {
		if (ev.kind === "command_queued") seenEntities.add(ev.entity);
	}
	eqList(
		what,
		"the entities of the recorded commands",
		[...seenEntities].sort((a, b) => a - b),
		[...seeds].sort((a, b) => a - b)
	);
	// `reset()` frees the recorder for a second run.
	rec.reset();
	eq(what, "the frames after reset()", rec.frames().length, 0);
	ecs.dispose();
	return CHECKS - at;
}

// ── 11. the explicit removal of a relation ──────────────────────────────────
/**
 * `relations.remove(src, R, tgt?)`, against a model.
 *
 * The simulation never calls it. A port of the net is an exclusive relation, and a
 * rewrite replaces its target with an `add`. Each other unlink in the harness comes
 * from `onDeleteTarget` when a target dies. Therefore the explicit unlink had no
 * cover. The rule for a multi relation had no cover also: if the caller gives no
 * `tgt`, the call must remove each target of that source.
 *
 * Four behaviours get an exact expected value:
 *   - an exclusive unlink removes the forward link and the reverse key
 *   - a multi unlink of one target keeps the other targets, and it keeps their
 *     reverse keys
 *   - a multi unlink with no target argument removes each target of that source. It
 *     must not change a different source that names the same target
 *   - a removal that names no live pair makes no change, and it does not throw.
 */
export function relationRemoval(lib) {
	const what = "relation-remove";
	const at = CHECKS;
	const { ECS } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const T = ecs.registerComponent({ v: "i32" }, { name: "T" });
	const Ex = ecs.relations.register({ exclusive: true, onDeleteTarget: "clear" });
	const Mu = ecs.relations.register({ multi: true, onDeleteTarget: "clear" });
	const e = [];
	for (let i = 0; i < 6; i++) {
		const x = ecs.spawn();
		ecs.addComponent(x, T, { v: i });
		e.push(x);
	}
	const asc = (xs) => [...xs].sort((a, b) => a - b);

	// ── the exclusive unlink ────────────────────────────────────────────────
	ecs.relations.add(e[1], Ex, e[0]);
	eq(what, "has() after the add", ecs.relations.has(e[1], Ex), true);
	eq(what, "targetOf() after the add", ecs.relations.targetOf(e[1], Ex), e[0]);
	eqList(what, "sourcesOf() after the add", ecs.relations.sourcesOf(e[0], Ex), [e[1]]);
	ecs.relations.remove(e[1], Ex, e[0]);
	eq(what, "has() after the remove", ecs.relations.has(e[1], Ex), false);
	eq(what, "targetOf() after the remove", ecs.relations.targetOf(e[1], Ex), undefined);
	// The reverse key must go with the forward link. A leak here is exactly the
	// `relation-reverse-leak` mutant, on the path that no other probe reaches.
	eqList(what, "sourcesOf() after the remove", ecs.relations.sourcesOf(e[0], Ex), []);
	eqList(what, "pairsOf() after the remove", ecs.relations.pairsOf(Ex), []);
	// A second remove names no live pair. It must be a no-op, and it must not throw.
	ecs.relations.remove(e[1], Ex, e[0]);
	eq(what, "has() after a second remove", ecs.relations.has(e[1], Ex), false);

	// ── the multi unlink of one target ──────────────────────────────────────
	ecs.relations.add(e[2], Mu, e[0]);
	ecs.relations.add(e[2], Mu, e[3]);
	ecs.relations.add(e[2], Mu, e[4]);
	eqList(
		what,
		"targetsOf() after three adds",
		ecs.relations.targetsOf(e[2], Mu),
		asc([e[0], e[3], e[4]])
	);
	ecs.relations.remove(e[2], Mu, e[3]);
	eqList(
		what,
		"targetsOf() after one remove",
		ecs.relations.targetsOf(e[2], Mu),
		asc([e[0], e[4]])
	);
	eqList(what, "the reverse key of the removed target", ecs.relations.sourcesOf(e[3], Mu), []);
	eqList(what, "the reverse key of a target that stayed", ecs.relations.sourcesOf(e[0], Mu), [
		e[2]
	]);
	eq(what, "has() while targets remain", ecs.relations.has(e[2], Mu), true);

	// ── the multi unlink with no target: every target of that source ────────
	// A second source names `e[0]` as well, so "each target of this source" must
	// leave that other source alone.
	ecs.relations.add(e[5], Mu, e[0]);
	ecs.relations.remove(e[2], Mu);
	eqList(
		what,
		"targetsOf() after the remove of every target",
		ecs.relations.targetsOf(e[2], Mu),
		[]
	);
	eq(what, "has() after the remove of every target", ecs.relations.has(e[2], Mu), false);
	eqList(what, "the other source survives", ecs.relations.sourcesOf(e[0], Mu), [e[5]]);
	eqList(
		what,
		"the reverse key of the other target is gone",
		ecs.relations.sourcesOf(e[4], Mu),
		[]
	);
	eqList(
		what,
		"pairsOf() holds the surviving pair alone",
		ecs.relations.pairsOf(Mu).map(([s, t]) => `${s}>${t}`),
		[`${e[5]}>${e[0]}`]
	);
	ecs.dispose();
	return CHECKS - at;
}

/**
 * A command ring that gets more commands than it has slots.
 *
 * The ring drops what doesn't fit, and the pushes past the last slot are the only ones
 * that may be missing. A development build fails the update that finds the loss, one
 * time. A production build says nothing, and the flag of the ring stays set.
 */
export function fullCommandRing(lib) {
	const what = "command ring";
	const at = CHECKS;
	const { HostCommandDispatcher, ringDespawnCodec } = lib.internal;
	const { commandRingOverflow, pushCommand } = lib.ring;
	const codec = ringDespawnCodec();
	const slots = 256;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const ring = new HostCommandDispatcher().onCommand(1, codec);
	lib.installHostCommands(ecs, { ring });
	ecs.startup();
	for (const pushes of [1, slots - 1, slots, slots + 1, slots + 44, slots]) {
		const ids = Array.from({ length: pushes }, () => ecs.spawn());
		const { view, header } = ecs.columnStore;
		const took = ids.filter((eid) =>
			pushCommand(view, header.commandRingOff, 1, codec.encode({ kind: "despawn", eid }))
		);
		const fits = Math.min(pushes, slots);
		eq(what, `the pushes that the ring took of ${pushes}`, took.length, fits);
		let err = null;
		try {
			ecs.update(1);
		} catch (e) {
			err = e;
		}
		const lost = pushes > slots;
		const wanted = lost && devBuild(lib) ? "CommandRingError" : undefined;
		eq(what, `the error of the update after ${pushes} pushes`, err?.name, wanted);
		const left = ids.filter((id) => ecs.isAlive(id));
		eqList(what, `the entities left after ${pushes} pushes`, left, ids.slice(fits));
		const after = ecs.columnStore;
		const flag = commandRingOverflow(after.view, after.header.commandRingOff);
		eq(what, `the flag after ${pushes} pushes`, flag, lost && !devBuild(lib));
		after.view.setUint32(after.header.commandRingOff + 12, 0, true);
		ecs.update(1);
		eqList(
			what,
			`the entities left one update later`,
			ids.filter((id) => ecs.isAlive(id)),
			left
		);
		for (const id of left) ecs.despawn(id);
	}
	ecs.dispose();
	return CHECKS - at;
}

/**
 * The links of an entity that died, after a new entity took its slot.
 *
 * The links are stored by slot, so a read that trusts the slot gives the links of the
 * new entity. A dead entity has none: a development build refuses the read, and a
 * production build gives nothing. The walks up start at the entity, so they give its
 * id alone. The slot is used again several times, and each old id is asked.
 */
export function deadSources(lib) {
	const what = "dead sources";
	const at = CHECKS;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const One = ecs.relations.register({ exclusive: true });
	const Many = ecs.relations.register({ multi: true });
	const [root, parent] = [ecs.spawn(), ecs.spawn()];
	ecs.relations.add(parent, One, root);
	const reads = {
		targetOf: (id) => [ecs.relations.targetOf(id, One)],
		"targetsOf one": (id) => ecs.relations.targetsOf(id, One),
		"targetsOf many": (id) => ecs.relations.targetsOf(id, Many),
		ancestorsOf: (id) => ecs.relations.ancestorsOf(id, One),
		rootOf: (id) => [ecs.relations.rootOf(id, One)]
	};
	const dead = [];
	for (let life = 0; life < 4; life++) {
		const id = ecs.spawn();
		ecs.relations.add(id, One, parent);
		ecs.relations.add(id, Many, root);
		ecs.relations.add(id, Many, parent);
		const live = {
			targetOf: [parent],
			"targetsOf one": [parent],
			"targetsOf many": [root, parent],
			ancestorsOf: [id, parent, root],
			rootOf: [root]
		};
		for (const name in reads) eqList(what, `${name} of life ${life}`, reads[name](id), live[name]);
		for (const old of dead) {
			eq(what, "the slot of a dead id", lib.getEntityIndex(old), lib.getEntityIndex(id));
			const none = { targetOf: [undefined], ancestorsOf: [old], rootOf: [old] };
			for (const name in reads) {
				const label = `${name} of a dead id in life ${life}`;
				if (devBuild(lib))
					throwsWith(lib, what, label, lib.ECS_ERROR.ENTITY_NOT_ALIVE, () => reads[name](old));
				else eqList(what, label, reads[name](old), none[name] ?? []);
			}
		}
		dead.push(id);
		ecs.despawn(id);
	}
	ecs.dispose();
	return CHECKS - at;
}

// ── 12. the cursors and the single-entity refs ──────────────────────────────
/**
 * `ecs.cursor`, `ecs.cursorRead`, `ctx.ref`, `ctx.refRead` and `tryGetField`.
 *
 * The simulation writes each column through `forEachColumns`, `setField` or
 * `updateField`. Therefore it never reaches this family of calls. `mutants.mjs`
 * found that gap: the first version of the `changed-tick-not-set-by-mut` mutant
 * removed the line for the change tick from `ctx.ref`. Its pattern matched, and the
 * mutant escaped, because no case ran that code.
 *
 * The promises in the documentation are exact:
 *   - a cursor `at()` finds the entity again. A field write through the cursor goes
 *     into the column, and `getField` then reads the same value
 *   - the mutable cursor and `ctx.ref` set the tick for the change. Therefore
 *     `changed()` reports the archetype after a write through them, and it becomes
 *     quiet after that
 *   - `tryGetField` gives `undefined` for a component that the entity does not hold.
 *     `getField` throws, or it reads a value with no meaning.
 */
export function cursorsAndRefs(lib) {
	const what = "cursors";
	const at = CHECKS;
	const { ECS, SCHEDULE } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
	const Other = ecs.registerComponent({ z: "i32" }, { name: "Other" });
	const ents = [];
	for (let i = 0; i < 5; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, Pos, { x: i, y: i * 2 });
		ents.push(e);
	}

	// ── the host cursor: one object, many entities ──────────────────────────
	const cur = ecs.cursor(Pos);
	for (let i = 0; i < ents.length; i++) {
		cur.at(ents[i]);
		eq(what, `the cursor reads x of entity ${i}`, cur.x, i);
		cur.x = i + 100;
	}
	for (let i = 0; i < ents.length; i++) {
		eq(what, `getField sees the cursor write ${i}`, ecs.getField(ents[i], Pos, "x"), i + 100);
	}
	// `at()` gives the cursor back, so a single-expression read is one expression.
	eq(what, "at() returns the cursor", ecs.cursorRead(Pos).at(ents[2]).x, 102);
	const rcur = ecs.cursorRead(Pos);
	for (let i = 0; i < ents.length; i++) {
		eq(what, `the read-only cursor reads y of ${i}`, rcur.at(ents[i]).y, i * 2);
	}

	// ── a cursor before its first `at()` ────────────────────────────────────
	// It stands on no entity, so a read and a write must throw. A sparse one in production reads
	// `undefined` and writes nothing. The entity in the first slot is where a cursor that starts
	// at row 0 would land.
	{
		const Sparse = ecs.registerComponent({ x: "i32" }, { name: "SparsePos", storage: "sparse" });
		ecs.addComponent(ents[0], Sparse, { x: 41 });
		for (const [name, def] of [
			["dense", Pos],
			["sparse", Sparse]
		]) {
			const early = [
				["a read of cursor()", () => ecs.cursor(def).x],
				["a read of cursorRead()", () => ecs.cursorRead(def).x],
				["a write of cursor()", () => (ecs.cursor(def).x = 7)]
			];
			for (const [call, run] of early) {
				let error = null;
				let got;
				try {
					got = run();
				} catch (err) {
					error = err;
				}
				counted();
				const silent = name === "sparse" && !devBuild(lib);
				if (silent ? got !== undefined && got !== 7 : error === null)
					bad(what, `${call} of a ${name} component before at() gave ${got}`);
			}
			const moved = ecs.cursor(def).at(ents[0]).x;
			eq(what, `the first ${name} value after those calls`, moved, name === "dense" ? 100 : 41);
		}
	}

	// ── `tryGetField`: the total sibling of `getField` ──────────────────────
	eq(what, "tryGetField on a component the entity holds", ecs.tryGetField(ents[0], Pos, "x"), 100);
	eq(
		what,
		"tryGetField on a component the entity lacks",
		ecs.tryGetField(ents[0], Other, "z"),
		undefined
	);

	// ── `ctx.ref` inside a system, and the change tick that it stamps ───────
	const qChanged = ecs.query(Pos).changed(Pos);
	let write = true;
	let changedArchetypes = 0;
	const writer = ecs.registerSystem({
		name: "ref-writer",
		reads: [],
		writes: [Pos],
		fn: (ctx) => {
			if (!write) return;
			// The mutable ref stamps the change tick. `refRead` does not, and the two
			// must agree about the value.
			const w = ctx.ref(Pos, ents[0]);
			const r = ctx.refRead(Pos, ents[1]);
			w.y = r.y + 7;
		}
	});
	const reader = ecs.registerSystem({
		name: "changed-reader",
		reads: [Pos],
		writes: [],
		fn: () => {
			changedArchetypes = 0;
			qChanged.forEachArchetype(() => changedArchetypes++);
		}
	});
	ecs.addSystems(SCHEDULE.UPDATE, writer);
	ecs.addSystems(SCHEDULE.POST_UPDATE, reader);
	ecs.startup();

	// Quiet first. This order is the assertion. `addComponent` above set the tick for
	// the change of the archetype. The reader did not run one time, so its baseline is
	// the start of the run. Therefore the first tick reports each archetype, and the
	// result does not depend on `ctx.ref`. A check on that tick passes against an ECS
	// that never sets the tick, and the `changed-tick-not-set-by-ref` mutant shows it.
	// Therefore the probe uses three ticks to make the baseline current, and it
	// requires a quiet layer, before it reads the result of one write through
	// `ctx.ref`.
	write = false;
	ecs.update(1);
	ecs.update(1);
	ecs.update(1);
	eq(what, "changed(Pos) before any write through a ref", changedArchetypes, 0);

	write = true;
	ecs.update(1);
	// entity 1 holds y = 2, so the write is 9. The value is the check that `refRead`
	// read the right row, and `ref` wrote the right one.
	eq(what, "the value that a write through ctx.ref left", ecs.getField(ents[0], Pos, "y"), 9);
	eq(what, "changed(Pos) after a write through ctx.ref", changedArchetypes, 1);
	// Two ticks with no write. A write stays visible to a system whose previous run
	// was at that tick, so the second quiet tick is the one that must report nothing.
	write = false;
	ecs.update(1);
	ecs.update(1);
	eq(what, "changed(Pos) on a tick with no write through a ref", changedArchetypes, 0);
	eq(what, "the value after the quiet ticks", ecs.getField(ents[0], Pos, "y"), 9);
	ecs.dispose();
	return CHECKS - at;
}

// ── 13. the immediate toggle from the host ──────────────────────────────────
/**
 * `ecs.disable` and `ecs.enable`, called from the host and not through the seam.
 *
 * `world.mjs` sends each toggle through `HostCommandQueue`. The documentation gives
 * the reason: an observer fires for a deferred toggle only, and an immediate call
 * from the host fires nothing. The complete quarantine layer of the oracle depends
 * on that sentence, and no test read it.
 *
 * This probe holds both halves. The immediate call must move the row: `isDisabled`
 * changes, a default query loses the row, and `includeDisabled()` keeps it. The
 * immediate call must also call no observer. The deferred path in the same world
 * must then call one. Therefore this file measures the difference, and it does not
 * assume it.
 */
export function immediateToggle(lib) {
	const what = "immediate-toggle";
	const at = CHECKS;
	const { ECS, installHostCommands } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const queue = installHostCommands(ecs, { name: "toggle-apply" });
	const Pos = ecs.registerComponent({ x: "i32" }, { name: "Pos" });
	let disables = 0;
	let enables = 0;
	ecs.observe(Pos, {
		name: "toggle-watch",
		access: { reads: [], writes: [] },
		onDisable: () => disables++,
		onEnable: () => enables++
	});
	const ents = [];
	for (let i = 0; i < 4; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, Pos, { x: i });
		ents.push(e);
	}
	ecs.startup();
	const qEnabled = ecs.query(Pos);
	const qAll = ecs.query(Pos).includeDisabled();
	const enabled = () => {
		const out = [];
		qEnabled.forEachEntity((e) => out.push(e));
		return out.sort((a, b) => a - b);
	};
	const all = () => {
		const out = [];
		qAll.forEachEntity((e) => out.push(e));
		return out.sort((a, b) => a - b);
	};
	eqList(what, "a default query before any toggle", enabled(), ents);

	// ── the immediate half ──────────────────────────────────────────────────
	ecs.disable(ents[1]);
	eq(what, "isDisabled after an immediate disable", ecs.isDisabled(ents[1]), true);
	eqList(what, "a default query hides the row", enabled(), [ents[0], ents[2], ents[3]]);
	eqList(what, "includeDisabled() keeps the row", all(), ents);
	eq(what, "the onDisable calls that an immediate disable made", disables, 0);
	ecs.enable(ents[1]);
	eq(what, "isDisabled after an immediate enable", ecs.isDisabled(ents[1]), false);
	eqList(what, "a default query after the immediate enable", enabled(), ents);
	eq(what, "the onEnable calls that an immediate enable made", enables, 0);

	// ── the deferred half, for the contrast ─────────────────────────────────
	queue.disable(ents[2]);
	ecs.update(1);
	eq(what, "isDisabled after a deferred disable", ecs.isDisabled(ents[2]), true);
	eq(what, "the onDisable calls that the seam made", disables, 1);
	queue.enable(ents[2]);
	ecs.update(1);
	eq(what, "the onEnable calls that the seam made", enables, 1);
	eqList(what, "a default query after the deferred round trip", enabled(), ents);
	ecs.dispose();
	return CHECKS - at;
}

/** The longest array that somebody makes with `new Array(length)` while `run` runs. */
function longestArray(run) {
	const real = globalThis.Array;
	let longest = 0;
	globalThis.Array = new Proxy(real, {
		construct(target, args, made) {
			if (args.length === 1 && args[0] > longest) longest = args[0];
			return Reflect.construct(target, args, made);
		}
	});
	try {
		run();
	} finally {
		globalThis.Array = real;
	}
	return longest;
}

// ── 14. the guard on a restore of the whole world ───────────────────────────
/**
 * A restore that must fail gives a named error, and it leaves the world unchanged.
 *
 * Layer 8 of the driver does a round trip that must succeed, so it reads the good
 * path only. A consumer that loads a save from an older build, or a file that became
 * damaged, reaches this path instead. `restore` promises to fail closed: it tests the
 * frame and the registration before it writes any live state.
 *
 * "It threw" is not the assertion here. After each refused call this probe reads
 * `stateHash` again, and the hash must not move. A restore that wrote a part of the
 * state and then threw would pass a check of the error alone.
 *
 * The probe also pins `ECS_SNAPSHOT_VERSION`. It reads the version word out of a
 * fresh capture and requires that word to be the exported constant. Therefore a
 * change to the frame format cannot pass this file while the constant stays the same.
 *
 * Each refusal also pins the shape of the error. `ECSRestoreError` is an
 * `ECSError` with the category `SNAPSHOT_RESTORE_FAILED`. Therefore
 * `isEcsError` answers true for it. A caller that branches on the category
 * reaches the refusal that a caller catching the class reaches. Refer to
 * `refusalShape`.
 */
export function worldRestoreGuard(lib) {
	const what = "world-restore";
	const at = CHECKS;
	const { ECS, ECSRestoreError, StoreRestoreError, ECS_SNAPSHOT_VERSION } = lib;
	// The frame of a world snapshot: magic, version, and the length of each of the
	// three sections. Refer to `resume.ts`.
	const MAGIC_OFF = 0;
	const VERSION_OFF = 4;
	const FRAME_HEADER = 20;
	const FRAME_HEAD = 32;

	const ecs = snapshotWorld(lib, { deterministic: true });
	const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
	const Mark = ecs.registerComponent({}, { name: "Mark" });
	const S = ecs.registerComponent({ v: "i32" }, { storage: "sparse", name: "S" });
	const ents = [];
	for (let i = 0; i < 6; i++) {
		const e = ecs.spawn();
		ecs.addComponent(e, Pos, { x: i, y: i * 10 });
		if (i % 2 === 0) ecs.addComponent(e, Mark);
		ecs.addComponent(e, S, { v: i * 100 });
		ents.push(e);
	}
	ecs.startup();
	ecs.update(1);

	const bytes = ecs.snapshots.capture();
	const hash0 = ecs.snapshots.stateHash();
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	eq(
		what,
		"the version word of a fresh capture",
		view.getUint32(VERSION_OFF, true),
		ECS_SNAPSHOT_VERSION
	);

	// The good path first. Without it every refusal below could pass while the bytes
	// themselves were bad, and the probe would show nothing.
	ecs.setField(ents[0], Pos, "x", 999);
	ecs.setField(ents[0], S, "v", 999);
	ecs.snapshots.restore(bytes);
	eq(what, "a dense field after a good restore", ecs.getField(ents[0], Pos, "x"), 0);
	eq(what, "a sparse field after a good restore", ecs.getField(ents[0], S, "v"), 0);
	eq(what, "the hash after a good restore", ecs.snapshots.stateHash(), hash0);

	/** Require a restore to refuse the bytes and to change nothing. */
	const refuses = (name, make) => {
		const before = ecs.snapshots.stateHash();
		const beforeField = ecs.getField(ents[1], Pos, "x");
		let err = null;
		try {
			ecs.snapshots.restore(make());
		} catch (e) {
			err = e;
		}
		counted();
		if (err === null) bad(what, `${name}: the restore did not throw`);
		refusalShape(lib, what, name, err, ECSRestoreError);
		eq(what, `${name}: the hash after the refused restore`, ecs.snapshots.stateHash(), before);
		eq(
			what,
			`${name}: a live field after the refused restore`,
			ecs.getField(ents[1], Pos, "x"),
			beforeField
		);
	};

	/** A copy of the good bytes, which the caller then damages. */
	const copy = () => Uint8Array.from(bytes);

	refuses("a wrong version", () => {
		const b = copy();
		new DataView(b.buffer).setUint32(VERSION_OFF, ECS_SNAPSHOT_VERSION + 1, true);
		return b;
	});
	refuses("a wrong magic", () => {
		const b = copy();
		new DataView(b.buffer).setUint32(MAGIC_OFF, 0xdeadbeef, true);
		return b;
	});
	refuses("a buffer that is shorter than the frame header", () => bytes.slice(0, FRAME_HEADER - 1));
	refuses("a frame with one byte removed", () => bytes.slice(0, bytes.byteLength - 1));
	refuses("a frame with one byte added", () => {
		const b = new Uint8Array(bytes.byteLength + 1);
		b.set(bytes);
		return b;
	});
	// Damage inside the dense section, and not in the frame. The dense half has an
	// error class of its own, `StoreRestoreError`. The guard of the ECS reads the same
	// bytes, and it runs first, because that is what keeps a refused restore
	// non-mutating. Therefore this entry gives one error class for each kind of
	// damage, and the assertion below pins that order.
	refuses("damage in the dense section", () => {
		const b = copy();
		new DataView(b.buffer).setUint32(FRAME_HEADER, 0, true);
		return b;
	});
	// A count that promises more entries than the bytes hold. The refusal must come before the
	// engine makes room for them.
	{
		const hostAt = FRAME_HEAD + view.getUint32(8, true) + view.getUint32(12, true);
		const freeAt = hostAt + 12;
		const archetypesAt = freeAt + 4 + 4 * view.getUint32(freeAt, true);
		for (const [name, offset] of [
			["free slots", freeAt],
			["archetypes", archetypesAt]
		]) {
			for (const count of [0xffffffff, 0x7fffffff, 1 << 20]) {
				const damaged = copy();
				new DataView(damaged.buffer).setUint32(offset, count, true);
				const label = `a save that promises ${count} ${name}`;
				const longest = longestArray(() => refuses(label, () => damaged));
				counted();
				if (longest > bytes.length) {
					bad(what, `${label}: the refusal came after an array of ${longest} items`);
				}
			}
		}
	}
	counted();
	if (StoreRestoreError === undefined) bad(what, `the entry does not export StoreRestoreError`);
	{
		let err = null;
		try {
			const b = copy();
			new DataView(b.buffer).setUint32(FRAME_HEADER, 0, true);
			ecs.snapshots.restore(b);
		} catch (e) {
			err = e;
		}
		counted();
		if (err instanceof StoreRestoreError) {
			bad(what, `damage in the dense section gave StoreRestoreError, want ECSRestoreError`);
		}
	}

	// A world with a different registration must refuse the bytes, and it must stay
	// usable. This is the case that a save from an older build gives.
	const other = snapshotWorld(lib, { deterministic: true });
	const OPos = other.registerComponent({ x: "i32", y: "i32", z: "i32" }, { name: "Pos" });
	const oe = other.spawn();
	other.addComponent(oe, OPos, { x: 1, y: 2, z: 3 });
	other.startup();
	other.update(1);
	const otherHash = other.snapshots.stateHash();
	let otherErr = null;
	try {
		other.snapshots.restore(bytes);
	} catch (e) {
		otherErr = e;
	}
	counted();
	if (otherErr === null)
		bad(what, `a restore into a world with a different registration did not throw`);
	refusalShape(lib, what, "a world with a different registration", otherErr, ECSRestoreError);
	eq(
		what,
		"the hash of the other world after the refused restore",
		other.snapshots.stateHash(),
		otherHash
	);
	eq(
		what,
		"a field of the other world after the refused restore",
		other.getField(oe, OPos, "z"),
		3
	);

	// The world must still tick after the refusals. A world that fails closed but
	// cannot continue has kept its bytes and lost its purpose.
	ecs.update(1);
	eq(what, "a dense field after the world ticked again", ecs.getField(ents[0], Pos, "x"), 0);
	ecs.snapshots.restore(bytes);
	eq(
		what,
		"the hash after a good restore that follows the refusals",
		ecs.snapshots.stateHash(),
		hash0
	);
	ecs.dispose();
	other.dispose();
	return CHECKS - at;
}

// ── 15. the immediate component writes of the host ──────────────────────────
/**
 * `addComponent`, `addComponents`, `removeComponent` and `removeComponents`, called
 * from the host and between the ticks.
 *
 * A structural observer runs for a deferred operation only. Therefore the simulation
 * makes each structural change through `ctx.commands` or through the write seam. The
 * sets that the observers maintain are the oracle of layer 4.
 *
 * An immediate call from the host fires nothing. So the simulation cannot use one:
 * the derived sets would go out of step by design. This probe measures that
 * difference, and it does not assume it. It has the same shape as the probe for the
 * immediate toggle.
 *
 * The plural forms make one archetype transition where the singular forms make
 * several. The result must be the same, so this probe does both and compares them.
 *
 * `fieldId` gives the index of a field inside the schema of its component. The order
 * of the declaration gives the expected value.
 */
export function immediateComponentWrites(lib) {
	const what = "immediate-components";
	const at = CHECKS;
	const { ECS, ECS_ERROR, bundle, SCHEDULE } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
	const Vel = ecs.registerComponent({ dx: "i32" }, { name: "Vel" });
	const Tag = ecs.registerComponent({}, { name: "Tag" });
	let adds = 0;
	let removes = 0;
	for (const def of [Pos, Vel, Tag]) {
		ecs.observe(def, {
			name: `watch-${def.id}`,
			access: { reads: [], writes: [] },
			onAdd: () => adds++,
			onRemove: () => removes++
		});
	}
	const single = ecs.spawn();
	const plural = ecs.spawn();
	ecs.startup();
	// There is no public "which archetype holds this entity", so the probe reads the
	// archetype through a query. That is the same route the driver uses.
	const qPos = ecs.query(Pos);
	const archOf = (e) => {
		let id = -1;
		qPos.forEachArchetype((arch) => {
			const ids = arch.entityIds;
			for (let i = 0; i < arch.entityCount; i++) if (ids[i] === e) id = arch.id;
		});
		return id;
	};

	// ── the immediate half ──────────────────────────────────────────────────
	// One at a time.
	ecs.addComponent(single, Pos, { x: 1, y: 2 });
	ecs.addComponent(single, Vel, { dx: 3 });
	ecs.addComponent(single, Tag);
	// The same three in one call, through the varargs form. `bundle` pairs a
	// definition with its values, and a tag goes in as a bare definition.
	ecs.addComponents(plural, bundle(Pos, { x: 1, y: 2 }), bundle(Vel, { dx: 3 }), Tag);
	eq(what, "the onAdd calls that the immediate adds made", adds, 0);

	for (const [name, e] of [
		["one at a time", single],
		["in one call", plural]
	]) {
		eq(what, `Pos.x after the adds ${name}`, ecs.getField(e, Pos, "x"), 1);
		eq(what, `Pos.y after the adds ${name}`, ecs.getField(e, Pos, "y"), 2);
		eq(what, `Vel.dx after the adds ${name}`, ecs.getField(e, Vel, "dx"), 3);
		eq(what, `Tag after the adds ${name}`, ecs.hasComponent(e, Tag), true);
	}
	// Both rows must now be in one archetype. The plural form makes one transition
	// and the singular form makes three, and the destination is the same.
	eq(what, "the two rows share an archetype", archOf(single), archOf(plural));
	counted();
	if (archOf(single) < 0) bad(what, `neither row is in an archetype that the query gives`);

	// Removal, by the same two routes.
	ecs.removeComponent(single, Vel);
	ecs.removeComponent(single, Tag);
	ecs.removeComponents(plural, Vel, Tag);
	eq(what, "the onRemove calls that the immediate removes made", removes, 0);
	for (const [name, e] of [
		["one at a time", single],
		["in one call", plural]
	]) {
		eq(what, `Vel after the removes ${name}`, ecs.hasComponent(e, Vel), false);
		eq(what, `Tag after the removes ${name}`, ecs.hasComponent(e, Tag), false);
		// The row moved between archetypes. The column that stayed must carry its
		// values across that move.
		eq(what, `Pos.x survives the removes ${name}`, ecs.getField(e, Pos, "x"), 1);
		eq(what, `Pos.y survives the removes ${name}`, ecs.getField(e, Pos, "y"), 2);
	}
	eq(what, "the two rows share an archetype after the removes", archOf(single), archOf(plural));

	// ── the deferred half, for the contrast ─────────────────────────────────
	// The same two operations inside a system. These must call the observers. Without
	// this half, an ECS whose observers never fire would pass the counts above.
	let step = 0;
	const sys = ecs.registerSystem({
		name: "immediate-contrast",
		reads: [],
		writes: [],
		transitions: [{ whenHas: [Pos], add: [Vel], remove: [Vel] }],
		fn: (ctx) => {
			if (step === 0) ctx.commands.add(single, Vel, { dx: 7 });
			if (step === 1) ctx.commands.remove(single, Vel);
		}
	});
	ecs.addSystems(SCHEDULE.UPDATE, sys);
	ecs.update(1);
	eq(what, "the onAdd calls that the deferred add made", adds, 1);
	eq(what, "Vel.dx after the deferred add", ecs.getField(single, Vel, "dx"), 7);
	step = 1;
	ecs.update(1);
	eq(what, "the onRemove calls that the deferred remove made", removes, 1);
	eq(what, "Vel after the deferred remove", ecs.hasComponent(single, Vel), false);

	// ── fieldId ─────────────────────────────────────────────────────────────
	// The index of the field inside the schema of its component. The order of the
	// declaration gives it.
	eq(what, "fieldId of the first field", ecs.fieldId(Pos, "x"), 0);
	eq(what, "fieldId of the second field", ecs.fieldId(Pos, "y"), 1);
	eq(what, "fieldId of the only field of another component", ecs.fieldId(Vel, "dx"), 0);
	throwsWith(lib, what, "fieldId of a name that is absent", ECS_ERROR.FIELD_NOT_REGISTERED, () =>
		ecs.fieldId(Pos, "nope")
	);
	ecs.dispose();
	return CHECKS - at;
}

// ── 16. the refusal of a value that is not a template ───────────────────────
/**
 * `spawn`, `spawnMany` and `template` refuse a value that is not a template.
 *
 * The types reject a component definition and a bundle at each of these call
 * sites. An untyped call site does not. Without the guard the value reaches the
 * store. The store reads a field that is `undefined`. It then fails with a
 * `TypeError` that names the store and not the caller.
 *
 * Therefore the message is the behaviour under test, and not the throw. Each
 * refusal here must name the value that arrived and the call to make instead.
 *
 * The guard is `if (DEV)`-gated at each call site, so the refusals run in a
 * development build alone. `devBuild` selects the arm. A production build still
 * runs the first half. A valid template spawns, and it gives the fields the
 * caller declared. Without that half, an ECS that refused every template would
 * pass the refusals below.
 */
export function templateRefusals(lib) {
	const what = "invalid-template";
	const at = CHECKS;
	const { ECS_ERROR, bundle } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const Pos = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "Pos" });
	const Vel = ecs.registerComponent({ dx: "i32" }, { name: "Vel" });

	// ── a valid template still spawns ───────────────────────────────────────
	const tpl = ecs.template(bundle(Pos, { x: 3, y: 4 }), bundle(Vel, { dx: 5 }));
	const one = ecs.spawn(tpl);
	eq(what, "Pos.x of a spawn from a template", ecs.getField(one, Pos, "x"), 3);
	eq(what, "Pos.y of a spawn from a template", ecs.getField(one, Pos, "y"), 4);
	eq(what, "Vel.dx of a spawn from a template", ecs.getField(one, Vel, "dx"), 5);
	const many = ecs.spawnMany(tpl, 3, { dx: 6 });
	eq(what, "the count of the rows that spawnMany made", many.length, 3);
	eq(what, "Vel.dx of the last row of spawnMany", ecs.getField(many[2], Vel, "dx"), 6);
	eq(what, "Pos.x of the last row of spawnMany", ecs.getField(many[2], Pos, "x"), 3);

	if (!devBuild(lib)) {
		ecs.dispose();
		return CHECKS - at;
	}

	// ── the refusals ────────────────────────────────────────────────────────
	// A component definition is callable, and a bundle is a plain object with
	// `values`. The message separates the two, because the remedy differs from
	// the one for a value of any other shape.
	const spawnBundleFix = "ecs.spawnBundle(...)";
	throwsNaming(
		lib,
		what,
		"spawn with a component definition",
		ECS_ERROR.INVALID_TEMPLATE,
		["spawn:", "a component definition", spawnBundleFix, "ecs.template("],
		() => ecs.spawn(Pos)
	);
	throwsNaming(
		lib,
		what,
		"spawn with a bundle",
		ECS_ERROR.INVALID_TEMPLATE,
		["spawn:", "a bundle", spawnBundleFix],
		() => ecs.spawn(bundle(Pos, { x: 1, y: 2 }))
	);
	throwsNaming(
		lib,
		what,
		"spawnMany with a component definition",
		ECS_ERROR.INVALID_TEMPLATE,
		["spawnMany:", "a component definition", spawnBundleFix],
		() => ecs.spawnMany(Vel, 4)
	);
	// The array is the shape that `template` took before the callable bundles.
	// It reaches the store and fails there, so the guard names the new spelling.
	throwsNaming(
		lib,
		what,
		"template with an array of entries",
		ECS_ERROR.INVALID_TEMPLATE,
		["template:", "got an array", "template(Pos({ x: 0 }), Vel)"],
		() => ecs.template([{ def: Pos, values: { x: 0 } }])
	);

	// The refusals changed nothing. A guard that threw after it took a slot
	// leaves a dead entity behind. The count of the live rows shows it.
	eq(what, "Pos.x of the first row after the refusals", ecs.getField(one, Pos, "x"), 3);
	eq(
		what,
		"the rows of the template archetype after the refusals",
		ecs.query(Pos, Vel).entityCount,
		4
	);
	ecs.dispose();
	return CHECKS - at;
}

// ── 17. the readers that a term-carrying query refuses ──────────────────────
/**
 * The dense-path refusals, and the readers that still answer.
 *
 * `archetypeCount`, `archetypes` and `excludeWords` answer from the unfiltered
 * dense archetype list. A `where` term narrows that list at the rebuild. Those
 * three would then answer wider than the query matches, so each one refuses a
 * term-carrying query with `QUERY_TERM_DENSE_PATH`. `forEachArchetype`, `some`,
 * `entityCount` and `forEachEntity` walk the list the rebuild produced. They
 * answer, and this probe gives each one an exact count.
 *
 * A sparse term is the other half, and the set of readers is different.
 * `andSparse` and `andRelation` leave the dense list alone. They filter each
 * entity instead. So `archetypeCount`, `entityCount`, `forEachArchetype`, `forEachColumns`
 * and `some` refuse with `SPARSE_QUERY_DENSE_PATH`. `forEachEntity` is the one
 * reader that honours the term. `archetypes` answers, because the dense list is
 * the right list for a sparse term.
 *
 * Both guards are `if (DEV)`-gated. A production build keeps the reader, and it
 * answers from the unfiltered dense list. The production arm below reads that,
 * so the difference between the builds is measured and not assumed.
 */
export function denseReaderRefusals(lib) {
	const what = "dense-path";
	const at = CHECKS;
	const { ECS_ERROR, or } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const Base = ecs.registerComponent({ v: "i32" }, { name: "Base" });
	const A = ecs.registerComponent({}, { name: "A" });
	const B = ecs.registerComponent({}, { name: "B" });
	const Sp = ecs.registerComponent({ k: "i32" }, { storage: "sparse", name: "Sp" });
	const R = ecs.relations.register({ exclusive: true, onDeleteTarget: "clear" });

	// Three archetypes over `Base`: {Base}, {Base, A} and {Base, B}.
	const group = (n, extra) => {
		const out = [];
		for (let i = 0; i < n; i++) {
			const e = ecs.spawn();
			ecs.addComponent(e, Base, { v: i });
			if (extra !== null) ecs.addComponent(e, extra);
			out.push(e);
		}
		return out;
	};
	const plain = group(4, null);
	const withA = group(3, A);
	const withB = group(2, B);
	// The sparse member and the relation source are two of the `Base` rows. So
	// the filtered set is smaller than the dense one. A reader that ignored the
	// term gives another number.
	ecs.addComponent(withA[0], Sp, { k: 1 });
	ecs.addComponent(withB[0], Sp, { k: 2 });
	ecs.relations.add(plain[0], R, plain[1]);

	const q = ecs.query(Base);
	const walk = (query) => {
		let n = 0;
		query.forEachEntity(() => n++);
		return n;
	};
	const archWalk = (query) => {
		let n = 0;
		query.forEachArchetype(() => n++);
		return n;
	};
	eq(what, "the entities of the base query", q.entityCount, 9);
	eq(what, "the archetypes of the base query", archWalk(q), 3);

	// ── the archetype term ──────────────────────────────────────────────────
	const qWhere = q.where(or(A, B));
	// These four honour the term in both builds, because the rebuild produced
	// the list that each of them walks.
	eq(what, "forEachEntity on a where query", walk(qWhere), 5);
	eq(what, "entityCount on a where query", qWhere.entityCount, 5);
	eq(what, "forEachArchetype on a where query", archWalk(qWhere), 2);
	let stopped = 0;
	counted();
	if (!qWhere.some(() => ++stopped > 0)) bad(what, `some on a where query found no archetype`);
	eq(what, "the archetypes that some visited before it stopped", stopped, 1);

	// ── the sparse term and the relation term ───────────────────────────────
	const qSparse = q.and(Sp);
	const qRel = q.andRelation(R);
	eq(what, "forEachEntity on an andSparse query", walk(qSparse), 2);
	eq(what, "forEachEntity on an andRelation query", walk(qRel), 1);

	if (!devBuild(lib)) {
		// The production arm. The guard is compiled out, so the reader keeps the
		// unfiltered dense answer. That is the documented behaviour. It is also
		// the reason the guard exists. The number below is wider than the term.
		eq(what, "entityCount on an andSparse query in a production build", qSparse.entityCount, 9);
		ecs.dispose();
		return CHECKS - at;
	}

	// A term-carrying query refuses the three readers that answer from the
	// unfiltered list. The message names the term, so the caller knows which one.
	const termName = `or(A, B)`;
	for (const [name, read] of [
		["archetypeCount", () => qWhere.archetypeCount],
		["archetypes", () => qWhere.archetypes],
		["excludeWords", () => qWhere.excludeWords]
	]) {
		throwsNaming(
			lib,
			what,
			`${name} on a where query`,
			ECS_ERROR.QUERY_TERM_DENSE_PATH,
			[`Query.${name}`, termName, "forEachArchetype"],
			read
		);
	}

	// The sparse guard covers a different set, and `archetypes` is not in it.
	for (const [label, query] of [
		["andSparse", qSparse],
		["andRelation", qRel]
	]) {
		for (const [name, read] of [
			["archetypeCount", () => query.archetypeCount],
			["entityCount", () => query.entityCount],
			["forEachArchetype", () => query.forEachArchetype(() => undefined)],
			["forEachColumns", () => query.forEachColumns(() => undefined)],
			["some", () => query.some(() => true)]
		]) {
			throwsNaming(
				lib,
				what,
				`${name} on an ${label} query`,
				ECS_ERROR.SPARSE_QUERY_DENSE_PATH,
				[`Query.${name}`, "forEachEntity"],
				read
			);
		}
		eq(what, `archetypes on an ${label} query answers`, query.archetypes.length >= 1, true);
	}
	ecs.dispose();
	return CHECKS - at;
}

// ── 18. the plugin host ─────────────────────────────────────────────────────
/**
 * A bare world, and a plugin written outside this package.
 *
 * Every other probe here builds a world with four plugins installed. None of
 * them reads what a world without one does. A bare world keeps a slot for each
 * plugin it never installed. A read of a member of that slot must name the
 * plugin and the import that supplies it. A `TypeError` about a property of
 * `undefined` names neither.
 *
 * The determinism surface is not a plugin. `snapshots.deterministic` and
 * `snapshots.stateHash` belong to the world. A bare deterministic world still
 * answers both, and this probe reads them, so the refusals stay narrow.
 *
 * The second half writes a plugin from the published seam alone. That seam is a
 * `name`, an `install` that takes the host, and a facade the world carries. It
 * then holds `ECS.create` to two of its refusals. A second plugin of one name is
 * `PLUGIN_ALREADY_INSTALLED`, in each build. A facade that names a member of
 * the world is `PLUGIN_SURFACE_COLLISION`, in a development build.
 */
function tallyPlugin(name) {
	return {
		name,
		install(host) {
			// The bare world, the change feed and the settle hook. Those three are
			// the whole seam that a plugin outside this package gets.
			const def = host.world.registerComponent({ n: "i32" }, { name: `${name}.N` });
			const seen = [];
			const runs = [];
			host.changes.configureObservation(name, def.id, {
				add: false,
				remove: false,
				disable: false,
				enable: false,
				set: true
			});
			host.onSettle((run) => {
				runs.push(run);
				const result = host.changes.drainSet(def.id, run);
				for (const id of result.scanned) seen.push(id);
				for (const id of result.listed) seen.push(id);
			});
			return { tally: { def, seen, runs } };
		}
	};
}

export function pluginHost(lib) {
	const what = "plugins";
	const at = CHECKS;
	const { ECS, ECS_ERROR } = lib;

	// ── the bare world ──────────────────────────────────────────────────────
	const bare = new ECS({ deterministic: true });
	const Pos = bare.registerComponent({ x: "i32" }, { name: "Pos" });
	const e = bare.spawn();
	bare.addComponent(e, Pos, { x: 1 });
	for (const [slot, api, read] of [
		["relations", "ecs.relations.count", () => bare.relations.count],
		["events", "ecs.events.register", () => bare.events.register],
		["workers", "ecs.workers.attach", () => bare.workers.attach],
		["observers", "ecs.observe", () => bare.observe(Pos, { name: "w", access: {} })],
		["snapshots", "ecs.snapshots.capture", () => bare.snapshots.capture()]
	]) {
		throwsNaming(
			lib,
			what,
			`a bare world at ${api}`,
			ECS_ERROR.PLUGIN_NOT_INSTALLED,
			[api, slot, `@oasys/oecs/${slot}`],
			read
		);
	}
	// The determinism surface belongs to the world, so a bare world answers it.
	eq(what, "deterministic on a bare world", bare.snapshots.deterministic, true);
	const hash0 = bare.snapshots.stateHash();
	eq(what, "stateHash is a number on a bare world", typeof hash0, "number");
	eq(what, "stateHash with no change between the reads", bare.snapshots.stateHash(), hash0);
	bare.setField(e, Pos, "x", 2);
	counted();
	if (bare.snapshots.stateHash() === hash0) {
		bad(what, `stateHash did not move after a write, so it reads no live state`);
	}
	bare.dispose();

	// ── a plugin from outside this package ──────────────────────────────────
	const world = ECS.create({ plugins: [tallyPlugin("tally")] });
	const tally = world.tally;
	const Note = tally.def;
	const n = world.spawn();
	world.addComponent(n, Note, { n: 1 });
	world.flush();
	world.startup();
	// The facade answers through the world. The plugin registered its component
	// on the bare world it was handed, and this world holds that component.
	eq(
		what,
		"the field of the component that the plugin registered",
		world.getField(n, Note, "n"),
		1
	);
	eq(what, "the settle hooks before the first update", tally.runs.length, 0);
	world.update(1);
	eq(what, "the settle hooks after one update", tally.runs.length, 1);
	// The feed reports a write, and it reports nothing on a tick with no write.
	tally.seen.length = 0;
	world.setField(n, Note, "n", 7);
	world.update(1);
	eqList(what, "the entities the feed reported after a write", tally.seen, [n]);
	tally.seen.length = 0;
	world.update(1);
	eqList(what, "the entities the feed reported on a quiet tick", tally.seen, []);
	eq(what, "the settle hooks after three updates", tally.runs.length, 3);
	counted();
	if (!(tally.runs[2] > tally.runs[1])) {
		bad(
			what,
			`the settle hook read ${tally.runs[2]} after ${tally.runs[1]}, and each settle is at a later change tick`
		);
	}
	world.dispose();

	// One name, two plugins. The second install would replace the first service,
	// and every handle the first minted would then address state nothing reads.
	throwsNaming(
		lib,
		what,
		"two plugins of one name",
		ECS_ERROR.PLUGIN_ALREADY_INSTALLED,
		["tally"],
		() => ECS.create({ plugins: [tallyPlugin("tally"), tallyPlugin("tally")] })
	);
	// A plugin whose dependency is not installed yet. The list is walked in
	// order, so a dependency has to come first.
	throwsNaming(
		lib,
		what,
		"a plugin whose requires is absent",
		ECS_ERROR.PLUGIN_NOT_INSTALLED,
		["relations"],
		() => ECS.create({ plugins: [{ ...tallyPlugin("needs"), requires: ["relations"] }] })
	);
	// The caller gets no world from a refused list, so nobody else can end what the
	// plugins hold. Each plugin takes one hold and gives it back in its dispose hook.
	for (let broken = 0; broken < 4; broken++) {
		const fault = new Error("no install");
		const held = [];
		const plugins = [0, 1, 2, 3].map((i) => ({
			name: `holder ${i}`,
			install(host) {
				host.onDispose(() => void held.splice(held.indexOf(i), 1));
				held.push(i);
				if (i === broken) throw fault;
				return {};
			}
		}));
		let err = null;
		try {
			ECS.create({ plugins });
		} catch (e) {
			err = e;
		}
		counted();
		if (err !== fault) bad(what, `install ${broken} threw ${err}, want its own error`);
		eqList(what, `the holds after install ${broken} threw`, held, []);
	}

	if (!devBuild(lib)) return CHECKS - at;
	// A facade that names a member of the world. `Object.assign` is silent about
	// it, and the world would lose the method. The reserved slots are the
	// exception, and `update` is not one of them.
	throwsNaming(
		lib,
		what,
		"a facade that names a world member",
		ECS_ERROR.PLUGIN_SURFACE_COLLISION,
		["collide", "update"],
		() =>
			ECS.create({
				plugins: [{ name: "collide", install: () => ({ update: () => undefined }) }]
			})
	);
	return CHECKS - at;
}

// ── 19. the open phase set ──────────────────────────────────────────────────
/**
 * `addPhase`, the order it gives, and its two faults.
 *
 * The seven built-in phases carry the same `after` edges a new phase gets. So a
 * phase added `before: [UPDATE]` lands after `PRE_UPDATE` and not ahead of it.
 * One system in each phase writes an order log, and this probe predicts the
 * complete list.
 *
 * The two faults are not dev guards, and `schedule.ts` gives the reason. A
 * handle from another world pushes systems into that world's list. A production
 * build that scheduled them into nothing is worse than a named fault on a setup
 * call. Therefore both arms run in each build.
 */
export function openPhases(lib) {
	const what = "phases";
	const at = CHECKS;
	const { ECS, SCHEDULE, ECS_ERROR } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const early = ecs.addPhase("early", { loop: "update", before: [SCHEDULE.UPDATE] });
	const late = ecs.addPhase("late", { loop: "update", after: [SCHEDULE.UPDATE] });
	eq(what, "the name of a phase from addPhase", early.name, "early");
	eq(what, "the loop of a phase from addPhase", early.loop, "update");
	eq(what, "two calls with one loop give two phases", early === late, false);

	const log = [];
	const mark = (label) =>
		ecs.registerSystem({
			name: `mark-${label}`,
			reads: [],
			writes: [],
			fn: () => log.push(label)
		});
	ecs.addSystems(SCHEDULE.PRE_UPDATE, mark("PRE_UPDATE"));
	ecs.addSystems(early, mark("early"));
	ecs.addSystems(SCHEDULE.UPDATE, mark("UPDATE"));
	ecs.addSystems(SCHEDULE.POST_UPDATE, mark("POST_UPDATE"));
	ecs.addSystems(late, mark("late"));
	ecs.startup();
	ecs.update(1);
	// `early` sits between PRE_UPDATE and UPDATE, because the built-in chain
	// keeps it behind PRE_UPDATE. `late` has one edge, from UPDATE, and
	// declaration order is the tiebreaker, so POST_UPDATE goes first.
	eqList(what, "the phases of one update, in order", log, [
		"PRE_UPDATE",
		"early",
		"UPDATE",
		"POST_UPDATE",
		"late"
	]);
	log.length = 0;
	ecs.update(1);
	eqList(what, "the phases of the second update", log, [
		"PRE_UPDATE",
		"early",
		"UPDATE",
		"POST_UPDATE",
		"late"
	]);

	// ── a handle from another world ─────────────────────────────────────────
	const other = snapshotWorld(lib, { deterministic: true });
	const foreign = other.addPhase("foreign", { loop: "update" });
	throwsNaming(
		lib,
		what,
		"addPhase with a handle from another world",
		ECS_ERROR.UNKNOWN_PHASE,
		["foreign", "another world"],
		() => ecs.addPhase("borrowed", { loop: "update", before: [foreign] })
	);
	throwsNaming(
		lib,
		what,
		"addSystems with a handle from another world",
		ECS_ERROR.UNKNOWN_PHASE,
		["foreign", "another world"],
		() => ecs.addSystems(foreign, mark("never"))
	);
	// A name that no built-in spells. A phase from `addPhase` is a handle, so a
	// string reaches the built-in table and nothing else.
	throwsNaming(
		lib,
		what,
		"addPhase ordered against a name that is not a built-in",
		ECS_ERROR.UNKNOWN_PHASE,
		["MID_UPDATE", "SCHEDULE"],
		() => ecs.addPhase("typo", { loop: "update", after: ["MID_UPDATE"] })
	);
	// The refused call changed no order. The schedule still runs the five phases
	// that the log above named.
	log.length = 0;
	ecs.update(1);
	eqList(what, "the phases after the refused calls", log, [
		"PRE_UPDATE",
		"early",
		"UPDATE",
		"POST_UPDATE",
		"late"
	]);
	other.dispose();
	ecs.dispose();

	// ── the cycle ───────────────────────────────────────────────────────────
	// A world of its own. The refusal leaves the phase declared and its loop
	// unordered, so nothing else may run in this world.
	const cyc = snapshotWorld(lib, { deterministic: true });
	const first = cyc.addPhase("first", { loop: "update" });
	throwsNaming(
		lib,
		what,
		"two phases that order each other",
		ECS_ERROR.CIRCULAR_PHASE_DEPENDENCY,
		["update", "second", "first"],
		() => cyc.addPhase("second", { loop: "update", before: [first], after: [first] })
	);
	cyc.dispose();
	return CHECKS - at;
}

// ── 20. the write seam at a phase the caller added ──────────────────────────
/**
 * `installHostCommands` draining at a phase from `addPhase`.
 *
 * The seam takes `[PRE_STARTUP, PRE_UPDATE]` by default, and `world.mjs` uses
 * that default. A plugin drains at the phase its own `addPhase` returned
 * instead, and nothing read that. The phase here sits between `UPDATE` and
 * `POST_UPDATE`. So one system reads the field before the drain, and one reads
 * it after, in the same tick.
 *
 * A `set_field` command applies during the drain. An add or a remove waits for
 * the flush of the phase. Therefore the value is the assertion, and the two
 * logs give the exact numbers of each tick.
 */
export function seamAtAddedPhase(lib) {
	const what = "seam-phase";
	const at = CHECKS;
	const { SCHEDULE, installHostCommands } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const drain = ecs.addPhase("drain", {
		loop: "update",
		after: [SCHEDULE.UPDATE],
		before: [SCHEDULE.POST_UPDATE]
	});
	const queue = installHostCommands(ecs, { schedules: [drain], name: "phase-seam" });
	const Pos = ecs.registerComponent({ x: "i32" }, { name: "Pos" });
	const e = ecs.spawn();
	ecs.addComponent(e, Pos, { x: 0 });
	const before = [];
	const after = [];
	const reader = (label, sink) =>
		ecs.registerSystem({
			name: `read-${label}`,
			reads: [Pos],
			writes: [],
			fn: (ctx) => sink.push(ctx.getField(e, Pos, "x"))
		});
	ecs.addSystems(SCHEDULE.UPDATE, reader("before", before));
	ecs.addSystems(SCHEDULE.POST_UPDATE, reader("after", after));
	ecs.startup();

	queue.setField(e, Pos, "x", 42);
	eq(what, "the pending count before the tick", queue.pendingCount, 1);
	ecs.update(1);
	eq(what, "the pending count after the drain", queue.pendingCount, 0);
	queue.setField(e, Pos, "x", 43);
	ecs.update(1);
	// The command was queued before the first tick, and the phase before the
	// drain still reads the old value. That is the half which says "and not
	// before": a seam that drained at PRE_UPDATE would give [42, 43] here.
	eqList(what, "the field a system in the phase before the drain read", before, [0, 42]);
	eqList(what, "the field a system in the phase after the drain read", after, [42, 43]);
	eq(what, "the field between the ticks", ecs.getField(e, Pos, "x"), 43);
	// A tick with nothing queued changes nothing.
	ecs.update(1);
	eqList(what, "the field before the drain on a quiet tick", before, [0, 42, 43]);
	eqList(what, "the field after the drain on a quiet tick", after, [42, 43, 43]);
	ecs.dispose();
	return CHECKS - at;
}

// ── 21. the shape of a where term ───────────────────────────────────────────
/**
 * `Query.where`, the free `and`, `or` and `not`, and a term a plugin builds.
 *
 * A dense term sets a bit in the component mask. An archetype term answers a
 * question the mask cannot ask, once per archetype at the rebuild. The probe
 * builds five archetypes with a known population. Therefore each expression
 * below has an exact count of the entities and of the archetypes.
 *
 * `and()` over nothing matches every archetype, and `or()` over nothing matches
 * none. Those are the two identities. A count of zero is a real answer here.
 * The population separates it from a query that matched nothing by mistake.
 *
 * It also pins the record. `terms.archetypeTerms` carries the term the caller
 * gave, by identity. `where` caches on that identity, so a repeated call gives
 * one query instance.
 */
export function whereTerms(lib) {
	const what = "where";
	const at = CHECKS;
	const { and, or, not } = lib;
	const ecs = snapshotWorld(lib, { deterministic: true });
	const Base = ecs.registerComponent({ v: "i32" }, { name: "Base" });
	const A = ecs.registerComponent({}, { name: "A" });
	const B = ecs.registerComponent({}, { name: "B" });
	const C = ecs.registerComponent({}, { name: "C" });

	// Five archetypes over `Base`, with a different count in each one. A wrong
	// set of archetypes therefore gives a wrong count of the entities as well.
	const group = (n, extras) => {
		for (let i = 0; i < n; i++) {
			const e = ecs.spawn();
			ecs.addComponent(e, Base, { v: i });
			for (const def of extras) ecs.addComponent(e, def);
		}
	};
	group(2, [A, B]);
	group(3, [A, C]);
	group(4, [A]);
	group(5, [B, C]);
	group(6, []);

	const q = ecs.query(Base);
	const walk = (query) => {
		let n = 0;
		query.forEachEntity(() => n++);
		return n;
	};
	const archWalk = (query) => {
		let n = 0;
		query.forEachArchetype(() => n++);
		return n;
	};
	eq(what, "the entities of the base query", q.entityCount, 20);
	eq(what, "the archetypes of the base query", archWalk(q), 5);

	// ── a term a plugin builds ──────────────────────────────────────────────
	// `matches` reads the component mask of an archetype, and nothing else.
	const holdsA = { name: "holdsA", matches: (mask) => mask.has(A.id) };
	const qa = q.where(holdsA);
	eq(what, "the count of the terms the record carries", qa.terms.archetypeTerms.length, 1);
	counted();
	if (qa.terms.archetypeTerms[0] !== holdsA) {
		bad(
			what,
			`the terms record holds ${qa.terms.archetypeTerms[0]?.name}, want the term the caller gave`
		);
	}
	eq(what, "the base query carries no term", q.terms.archetypeTerms.length, 0);
	eq(what, "the entities a plugin term matched", walk(qa), 9);
	eq(what, "entityCount honours a plugin term", qa.entityCount, 9);
	eq(what, "the archetypes a plugin term matched", archWalk(qa), 3);
	// `where` caches on the term and the parent, so a repeated call is one query.
	counted();
	if (q.where(holdsA) !== qa) bad(what, `a second where with one term gave a second query`);

	// ── the combinators ─────────────────────────────────────────────────────
	const expr = and(A, or(B, C));
	// The name nests, and a refusal quotes it, so the caller reads the shape.
	eq(what, "the name of a nested expression", expr.name, "and(A, or(B, C))");
	const qe = q.where(expr);
	eq(what, "the entities and(A, or(B, C)) matched", walk(qe), 5);
	eq(what, "the archetypes and(A, or(B, C)) matched", archWalk(qe), 2);
	const qn = q.where(not(A));
	eq(what, "the entities not(A) matched", walk(qn), 11);
	eq(what, "the archetypes not(A) matched", archWalk(qn), 2);
	const qo = q.where(or(B, C));
	eq(what, "the entities or(B, C) matched", walk(qo), 10);
	eq(what, "the archetypes or(B, C) matched", archWalk(qo), 3);
	// The two identities. `and()` narrows nothing, and `or()` keeps nothing.
	eq(what, "the entities and() matched", walk(q.where(and())), 20);
	eq(what, "the entities or() matched", walk(q.where(or())), 0);
	eq(what, "the archetypes or() matched", archWalk(q.where(or())), 0);

	// ── composition, in both orders ─────────────────────────────────────────
	// The derive threads the terms record forward. So the dense verb and the
	// term give one set, whichever one comes first.
	eq(what, "where then not", walk(qe.not(B)), 3);
	eq(what, "not then where", walk(q.not(B).where(expr)), 3);
	eq(what, "the archetypes of where then not", archWalk(qe.not(B)), 1);
	eq(what, "the archetypes of not then where", archWalk(q.not(B).where(expr)), 1);
	// Two terms on one query narrow together.
	eq(what, "two terms on one query", walk(qa.where(or(B, C))), 5);
	// No archetype holds a sparse component in its mask, so an expression can only be
	// wrong about one. A production build does not check.
	if (devBuild(lib)) {
		const Sparse = ecs.registerComponent({ v: "i32" }, { name: "Sparse", storage: "sparse" });
		for (const [name, build] of [
			["and(A, Sparse)", () => and(A, Sparse)],
			["or(Sparse)", () => or(Sparse)],
			["not(Sparse)", () => not(Sparse)],
			["not(or(A, Sparse))", () => not(or(A, Sparse))]
		])
			throwsNaming(
				lib,
				what,
				name,
				lib.ECS_ERROR.SPARSE_QUERY_DENSE_PATH,
				["sparse component"],
				build
			);
	}
	ecs.dispose();
	return CHECKS - at;
}

// ── the runner ──────────────────────────────────────────────────────────────
// ── 22. the storage seam and the access domains ─────────────────────────────
/**
 * A store a plugin owns, and the access domain that guards it.
 *
 * The net keeps two such stores (`aos.mjs`) and reaches the deferred destroy, the
 * digest and a restore that must succeed. It never destroys an entity at once,
 * never holds a store that folds nothing, never restores into a world that
 * registered other stores, and never reads a frame of the legacy version. Its one
 * system declares its domains correctly, so no refusal fires in it. This probe
 * reads each of those.
 *
 * The purge. Two stores, both purging, so the core must call every store and not
 * the first. The immediate despawn, the immediate cascade and the deferred
 * cascade each drop the records of every entity they take, and a recycled index
 * starts empty.
 *
 * The digest. A store with no `hash` folds nothing, and a store whose `hash` folds
 * no word still moves the digest. Two stores that fold one word between them give
 * two digests, by the position of each.
 *
 * The snapshot. A restore reads the records back, and each store restores after
 * the world, so its `restore` reads the restored entities. A store of another name,
 * a store that refuses its own bytes, a legacy frame where a store needs a
 * section and a store with no capture each refuse with an `ECSRestoreError`,
 * and the world stays as it was.
 *
 * The access domain. A development build refuses each undeclared access, and names
 * the system, the domain and the field. A production build compiles the check out,
 * so there each access goes through, and the probe reads that it did.
 */
function rawStorage(provider, name = provider.name) {
	return { name: `raw.${name}`, install: (host) => (host.registerStorage(provider), {}) };
}

export function pluginStorage(lib) {
	const what = "storage";
	const at = CHECKS;
	const { ECS, ECS_ERROR, ECSRestoreError, SCHEDULE, ECS_SNAPSHOT_VERSION } = lib;
	const dev = devBuild(lib);
	const storageWorld = () =>
		ECS.create({ deterministic: true, plugins: [lib.snapshots(), lib.relations(), aos(lib)()] });

	// ── the purge, on every path, for every store ───────────────────────────
	{
		const w = storageWorld();
		const one = w.aos.define("probe.One", ["v"]);
		const two = w.aos.define("probe.Two", ["v"]);
		const ChildOf = lib.registerChildOf(w);
		const es = [];
		for (let i = 0; i < 6; i++) es.push(w.spawn());
		for (let i = 0; i < 6; i++) {
			one.add(es[i], { v: i });
			two.add(es[i], { v: 10 + i });
		}
		w.relations.add(es[2], ChildOf, es[1]);
		w.relations.add(es[4], ChildOf, es[3]);

		w.despawn(es[0]);
		eq(what, "store One holds the record of an entity despawned at once", one.has(es[0]), false);
		eq(what, "store Two holds the record of an entity despawned at once", two.has(es[0]), false);
		eq(what, "records One's purge dropped after one immediate despawn", one.purgedRecords, 1);
		eq(what, "records Two's purge dropped after one immediate despawn", two.purgedRecords, 1);

		// The immediate cascade: the parent and its child.
		w.despawn(es[1]);
		eq(what, "the child the immediate cascade took, in store One", one.has(es[2]), false);
		eq(what, "the child the immediate cascade took, in store Two", two.has(es[2]), false);
		eq(what, "records One's purge dropped after the immediate cascade", one.purgedRecords, 3);

		// The deferred cascade, from a system.
		let cut = null;
		w.addSystems(
			SCHEDULE.UPDATE,
			w.registerSystem({
				name: "probe-cut",
				reads: [],
				writes: [],
				exclusive: true,
				fn: (ctx) => {
					if (cut !== null) ctx.commands.despawn(cut);
					cut = null;
				}
			})
		);
		w.startup();
		cut = es[3];
		w.update(1);
		eq(what, "the parent of the deferred cascade, alive", w.isAlive(es[3]), false);
		eq(what, "the child the deferred cascade took, in store One", one.has(es[4]), false);
		eq(what, "the child the deferred cascade took, in store Two", two.has(es[4]), false);
		eqList(what, "the members of store One after every path", one.members(), [es[5]]);
		eqList(what, "the members of store Two after every path", two.members(), [es[5]]);
		eq(what, "records Two's purge dropped in all", two.purgedRecords, 5);
		eq(what, "the value of the survivor in store Two", two.get(es[5], "v"), 15);

		// The free list is LIFO: the next spawn takes the last index freed.
		const fresh = w.spawn();
		eq(what, "a recycled index in store One", one.has(fresh), false);
		eq(what, "the size of store One after a spawn at a recycled index", one.size, 1);
		w.dispose();
	}

	// ── the digest ─────────────────────────────────────────────────────────
	{
		const bare = ECS.create({ deterministic: true, plugins: [lib.snapshots()] });
		const quiet = ECS.create({
			deterministic: true,
			plugins: [lib.snapshots(), rawStorage({ name: "probe.NoHash", purge() {} })]
		});
		const silent = ECS.create({
			deterministic: true,
			plugins: [lib.snapshots(), rawStorage({ name: "probe.Silent", hash() {} })]
		});
		const h = bare.snapshots.stateHash();
		eq(what, "the digest of a world whose store has no hash", quiet.snapshots.stateHash(), h);
		counted();
		if (silent.snapshots.stateHash() === h) {
			bad(what, "a store whose hash folds no word leaves the digest where a bare world has it");
		}
		const pair = (first, second) =>
			ECS.create({
				deterministic: true,
				plugins: [
					lib.snapshots(),
					rawStorage({ name: "probe.A", hash: (fold) => first.forEach(fold) }),
					rawStorage({ name: "probe.B", hash: (fold) => second.forEach(fold) })
				]
			}).snapshots.stateHash();
		counted();
		if (pair([5], []) === pair([], [5])) {
			bad(what, "two stores that fold one word between them give one digest, whichever folded it");
		}
		eq(what, "the digest of one store pair, read two times", pair([5], [7]), pair([5], [7]));
		for (const x of [bare, quiet, silent]) x.dispose();
	}

	// ── the snapshot ───────────────────────────────────────────────────────
	{
		const scene = (names) => {
			const w = storageWorld();
			const Tag = w.registerComponent({ v: "i32" }, { name: "Tag" });
			const stores = names.map((n) => w.aos.define(n, ["v"]));
			const es = [];
			for (let i = 0; i < 4; i++) es.push(w.spawnBundle(Tag({ v: i })));
			for (const st of stores) for (let i = 0; i < 3; i++) st.add(es[i], { v: 100 + i });
			w.startup();
			return { w, stores, es, Tag };
		};

		const { w, stores, es, Tag } = scene(["probe.Kin"]);
		const [kin] = stores;
		const h0 = w.snapshots.stateHash();
		const bytes = w.snapshots.capture();
		eq(
			what,
			"the version word of a fresh capture",
			new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true),
			ECS_SNAPSHOT_VERSION
		);
		kin.set(es[0], "v", -1);
		kin.remove(es[1]);
		kin.add(es[3], { v: 9 });
		w.despawn(es[2]);
		w.snapshots.restore(bytes);
		eq(what, "the digest after a restore", w.snapshots.stateHash(), h0);
		eqList(what, "the members after a restore", kin.members(), [es[0], es[1], es[2]]);
		eqList(
			what,
			"the values after a restore",
			[es[0], es[1], es[2]].map((e) => kin.get(e, "v")),
			[100, 101, 102]
		);

		// A store restores after the world, so its `restore` reads the restored
		// entities. The entity died after the capture, and the restore brings it
		// back before the store looks.
		{
			const seen = [];
			let world = null;
			let e = null;
			const probe = {
				name: "probe.Order",
				capture: () => new Uint8Array([1]),
				restore: () => seen.push(world.isAlive(e))
			};
			world = ECS.create({ deterministic: true, plugins: [lib.snapshots(), rawStorage(probe)] });
			e = world.spawn();
			const snap = world.snapshots.capture();
			world.despawn(e);
			world.snapshots.restore(snap);
			eqList(what, "what the store saw of its entity during the restore", seen, [true]);
			world.dispose();
		}

		// A save writes names as UTF-8. A byte order mark must stay, and a name with half of a
		// pair must still name the same store, component and system.
		for (const mark of ["\uFEFF", "\uD800", "\uDC00"]) {
			const seen = [];
			const probe = {
				name: `${mark}probe.Mark`,
				capture: () => new Uint8Array([7]),
				restore: (section) => seen.push(...section)
			};
			const world = ECS.create({
				deterministic: true,
				plugins: [lib.snapshots(), rawStorage(probe)]
			});
			const code = `U+${mark.charCodeAt(0).toString(16).toUpperCase()}`;
			let error = null;
			try {
				world.snapshots.restore(world.snapshots.capture());
			} catch (err) {
				error = err;
			}
			counted();
			if (error !== null) {
				bad(
					what,
					`a world refused its own save, whose store name starts with ${code}: ${error.message}`
				);
			}
			eqList(what, `the section of a store whose name starts with ${code}`, seen, [7]);
			world.dispose();
		}

		// Refusals, each before the world changes.
		const refuse = (name, dst, frame, needles) => {
			const hash = dst.w.snapshots.stateHash();
			const probeEntity = dst.es[3];
			const value = dst.w.getField(probeEntity, dst.Tag, "v");
			let err = null;
			try {
				dst.w.snapshots.restore(frame);
			} catch (e) {
				err = e;
			}
			counted();
			if (err === null) bad(what, `${name}: the restore did not refuse`);
			refusalShape(lib, what, name, err, ECSRestoreError);
			for (const needle of needles) {
				counted();
				if (!String(err.message).includes(needle)) {
					bad(what, `${name}: the message does not name "${needle}": ${err.message}`);
				}
			}
			eq(what, `${name}: the digest after the refusal`, dst.w.snapshots.stateHash(), hash);
			eq(
				what,
				`${name}: a live field after the refusal`,
				dst.w.getField(probeEntity, dst.Tag, "v"),
				value
			);
		};
		refuse("a store of another name", scene(["probe.Other"]), bytes, ["probe.Kin", "probe.Other"]);
		refuse("a second store", scene(["probe.Kin", "probe.Extra"]), bytes, ["probe.Extra"]);
		refuse("no store at all", scene([]), bytes, ["probe.Kin", "registered none"]);
		// The store refuses its own bytes: the width word of its section is damaged.
		{
			const damaged = bytes.slice();
			const view = new DataView(damaged.buffer);
			const storageLen = view.getUint32(20, true);
			const tail = view.getUint32(24, true) + eventsLength(view);
			const storageAt = damaged.length - tail - storageLen;
			const nameLen = view.getUint32(storageAt + 4, true);
			view.setInt32(storageAt + 4 + 4 + nameLen + 4, 99, true);
			const dst = scene(["probe.Kin"]);
			dst.stores[0].set(dst.es[0], "v", 555);
			refuse("a store that refuses its own section", dst, damaged, [
				"probe.Kin",
				"refused its section"
			]);
			eq(what, "the record after the store refused", dst.stores[0].get(dst.es[0], "v"), 555);
		}
		// A legacy frame: the five-word header, no storage section, no visit order and no events.
		{
			const plain = scene([]);
			const now = plain.w.snapshots.capture();
			const view = new DataView(now.buffer, now.byteOffset);
			const tailLen = view.getUint32(20, true) + view.getUint32(24, true) + eventsLength(view);
			// The host state of this scene in a version 1 frame has 44 bytes. The clocks came later.
			const clockLen = view.getUint32(16, true) - 44;
			const headLen = view.getUint32(4, true) >= 5 ? 32 : 28;
			const body = now.subarray(headLen, now.length - tailLen - clockLen);
			const v1 = new Uint8Array(20 + body.length);
			v1.set(now.subarray(0, 20));
			const head = new DataView(v1.buffer);
			head.setUint32(4, 1, true);
			head.setUint32(16, view.getUint32(16, true) - clockLen, true);
			v1.set(body, 20);
			const hash = plain.w.snapshots.stateHash();
			plain.w.spawnBundle(plain.Tag({ v: 50 }));
			counted();
			try {
				plain.w.snapshots.restore(v1);
			} catch (e) {
				bad(
					what,
					`a world with no store refused a version 1 frame, which it must read: ${e.message}`
				);
			}
			eq(what, "the digest after a restore of a legacy frame", plain.w.snapshots.stateHash(), hash);
			refuse("a legacy frame where a store needs a section", scene(["probe.Kin"]), v1, [
				"none",
				"probe.Kin"
			]);
		}
		// A store with no capture: its data would outlive the restore.
		{
			const keep = ECS.create({
				deterministic: true,
				plugins: [lib.snapshots(), rawStorage({ name: "probe.Keep", purge() {} })]
			});
			const snap = keep.snapshots.capture();
			const e = keep.spawn();
			const hash = keep.snapshots.stateHash();
			let err = null;
			try {
				keep.snapshots.restore(snap);
			} catch (x) {
				err = x;
			}
			counted();
			if (err === null) {
				bad(what, "a store with no capture: the restore did not refuse");
			} else {
				refusalShape(lib, what, "a store with no capture", err, ECSRestoreError);
				counted();
				if (!String(err.message).includes("probe.Keep")) {
					bad(what, `a store with no capture: the message does not name it: ${err.message}`);
				}
			}
			eq(what, "a store with no capture: the entity after the refusal", keep.isAlive(e), true);
			eq(
				what,
				"a store with no capture: the digest after the refusal",
				keep.snapshots.stateHash(),
				hash
			);
			keep.dispose();
		}
		w.dispose();
	}

	// ── registration refuses a malformed store ──────────────────────────────
	throwsNaming(
		lib,
		what,
		"a store with no name",
		ECS_ERROR.INVALID_STORAGE_PROVIDER,
		["name"],
		() => ECS.create({ plugins: [rawStorage({ name: "" }, "anon")] })
	);
	throwsNaming(
		lib,
		what,
		"a store with capture alone",
		ECS_ERROR.INVALID_STORAGE_PROVIDER,
		["probe.Half", "capture"],
		() =>
			ECS.create({
				plugins: [rawStorage({ name: "probe.Half", capture: () => new Uint8Array(0) })]
			})
	);
	throwsNaming(
		lib,
		what,
		"a store with restore alone",
		ECS_ERROR.INVALID_STORAGE_PROVIDER,
		["probe.Half", "restore"],
		() => ECS.create({ plugins: [rawStorage({ name: "probe.Half", restore() {} })] })
	);
	{
		const w = storageWorld();
		w.aos.define("probe.Twice", ["v"]);
		throwsNaming(
			lib,
			what,
			"a second store of one name",
			ECS_ERROR.INVALID_STORAGE_PROVIDER,
			["probe.Twice"],
			() => w.aos.define("probe.Twice", ["w"])
		);
		w.dispose();
	}

	// ── the access domain ──────────────────────────────────────────────────
	// Each case builds a world, runs one tick, and gives back the error or null.
	// A development build must refuse where `refuses` names an op. A production
	// build must let the op through, and `after` reads that it went through.
	const domainCase = (name, { declare = () => ({}), body, runIf, observe, refuses, after }) => {
		const w = ECS.create({ plugins: [aos(lib)(), lib.observers()] });
		const kin = w.aos.define("probe.Kin", ["v"]);
		const e = w.spawn();
		kin.add(e, { v: 1 });
		const d = declare(kin);
		let got = null;
		if (observe) {
			const Hit = w.registerComponent({ n: "i32" }, { name: "Hit" });
			w.observe(Hit, { onAdd: (x) => kin.add(x, { v: 5 }), access: d });
			w.addSystems(
				SCHEDULE.UPDATE,
				w.registerSystem({
					name: "probe-hitter",
					reads: [],
					writes: [],
					spawns: [[Hit]],
					fn: (ctx) => void ctx.commands.spawn(Hit({ n: 1 }))
				})
			);
		} else {
			const sys = w.registerSystem({
				name: "probe-sys",
				reads: [],
				writes: [],
				...(runIf ? {} : d),
				fn: () => {
					got = body(kin, e);
				}
			});
			const cond = runIf ? runIf(kin, e, d) : null;
			w.addSystems(SCHEDULE.UPDATE, cond === null ? sys : { system: sys, runIf: cond });
		}
		w.startup();
		let err = null;
		try {
			w.update(1);
		} catch (x) {
			err = x;
		}
		if (dev && refuses !== undefined) {
			const [who, op, field] = refuses;
			counted();
			if (err === null)
				bad(what, `${name}: the ${op} went through, and a development build refuses it`);
			eq(what, `${name}: the category`, err.category, ECS_ERROR.ACCESS_UNDECLARED);
			for (const needle of [`'${who}'`, `performed ${op} on access domain 'probe.Kin'`, field]) {
				counted();
				if (!String(err.message).includes(needle)) {
					bad(what, `${name}: the message does not name "${needle}": ${err.message}`);
				}
			}
		} else {
			counted();
			if (err !== null) bad(what, `${name}: threw ${err.message}`);
			after(kin, e, got);
		}
		w.dispose();
	};

	domainCase("a declared read", {
		declare: (k) => ({ domainReads: [k.domain] }),
		body: (k, e) => k.get(e, "v"),
		after: (k, e, got) => eq(what, "the value a declared reader read", got, 1)
	});
	domainCase("a read that the system never declared", {
		body: (k, e) => k.get(e, "v"),
		refuses: ["probe-sys", "read", "domainReads or domainWrites"],
		after: (k, e, got) =>
			eq(what, "the value an undeclared reader read, in a production build", got, 1)
	});
	domainCase("a write under a read declaration", {
		declare: (k) => ({ domainReads: [k.domain] }),
		body: (k, e) => k.set(e, "v", 2),
		refuses: ["probe-sys", "write", "domainWrites"],
		after: (k, e) =>
			eq(what, "the value after an undeclared write, in a production build", k.get(e, "v"), 2)
	});
	domainCase("a read under a write declaration", {
		declare: (k) => ({ domainWrites: [k.domain] }),
		body: (k, e) => (k.set(e, "v", k.get(e, "v") + 1), k.get(e, "v")),
		after: (k, e) => eq(what, "the value a writer read and wrote", k.get(e, "v"), 2)
	});
	domainCase("a second domain of one name", {
		declare: () => ({ domainWrites: [lib.accessDomain("probe.Kin")] }),
		body: (k, e) => k.get(e, "v"),
		refuses: ["probe-sys", "read", "domainReads"],
		after: (k, e, got) =>
			eq(what, "the value a twin-domain reader read, in a production build", got, 1)
	});
	domainCase("an exclusive system", {
		declare: () => ({ exclusive: true }),
		body: (k, e) => (k.set(e, "v", 7), k.get(e, "v")),
		after: (k, e) => eq(what, "the value an exclusive system wrote", k.get(e, "v"), 7)
	});
	domainCase("a run condition that declared its read", {
		declare: (k) => ({ domainReads: [k.domain] }),
		runIf: (k, e, d) => ({ name: "probe-gate", ...d, evaluate: () => k.get(e, "v") === 1 }),
		body: () => 1,
		after: (k, e, got) => eq(what, "the body the gate let through", got, 1)
	});
	domainCase("a run condition that did not declare its read", {
		runIf: (k, e) => ({ name: "probe-gate", evaluate: () => k.get(e, "v") === 1 }),
		body: () => 1,
		refuses: ["probe-gate", "read", "domainReads"],
		after: (k, e, got) =>
			eq(what, "the body an undeclared gate let through, in a production build", got, 1)
	});
	domainCase("a run condition that writes", {
		declare: (k) => ({ domainReads: [k.domain] }),
		runIf: (k, e, d) => ({
			name: "probe-gate",
			...d,
			evaluate: () => (k.set(e, "v", 3), true)
		}),
		body: () => 1,
		refuses: ["probe-gate", "write", "domainWrites"],
		after: (k, e) =>
			eq(what, "the value a writing gate left, in a production build", k.get(e, "v"), 3)
	});
	domainCase("a combinator over a gate that declared its read", {
		declare: (k) => ({ domainReads: [k.domain] }),
		runIf: (k, e, d) =>
			lib.runIfAll(
				{ name: "probe-always", evaluate: () => true },
				{ name: "probe-gate", ...d, evaluate: () => k.get(e, "v") === 1 }
			),
		body: () => 1,
		after: (k, e, got) => eq(what, "the body the combined gate let through", got, 1)
	});
	domainCase("an observer that declared its write", {
		declare: (k) => ({ domainWrites: [k.domain] }),
		observe: true,
		after: (k) => eq(what, "the records after the observer wrote", k.size, 2)
	});
	domainCase("an observer that did not declare its write", {
		declare: () => ({}),
		observe: true,
		refuses: ["observer(Hit)", "write", "domainWrites"],
		after: (k) =>
			eq(what, "the records after an undeclared observer wrote, in a production build", k.size, 2)
	});
	{
		// Outside every system the check does not apply, in each build.
		const w = ECS.create({ plugins: [aos(lib)()] });
		const kin = w.aos.define("probe.Kin", ["v"]);
		const e = w.spawn();
		kin.add(e, { v: 4 });
		kin.set(e, "v", kin.get(e, "v") + 1);
		eq(what, "a read and a write outside every system", kin.get(e, "v"), 5);
		w.dispose();
	}

	return CHECKS - at;
}

/**
 * Each probe: its name, its function, and a floor on the count of the assertions
 * that it must make.
 *
 * The floor is the third column. It does more than report. A probe gives the delta
 * of the shared `CHECKS` counter, so the number is the count of the comparisons that
 * ran. A probe that returns early, or that loses an assertion in a change, then
 * gives a smaller number and the floor fails. Without the floor, the number is a
 * report only.
 *
 * Each floor is the count that a production build makes. A development build makes
 * the same count or more. Five probes read a guard that a `DEV` build alone keeps.
 * Each of the five makes fewer comparisons in a production build. `frameTrace` reads its
 * trace sink. `templateRefusals` and `denseReaderRefusals` read a refusal that a
 * production build does not raise. `pluginHost` reads one refusal of its three.
 * `pluginStorage` reads the access-domain refusals, and in a production build reads
 * instead that each access went through. `devBuild` selects the arm.
 */
export const PROBES = [
	["traversal guards (cycle, maxDepth)", traversalGuards, 11],
	["built-in relations (ChildOf, IsA)", builtinRelations, 13],
	["the wildcard read (*, T)", wildcardRead, 4],
	["templates and the batch paths", templatesAndBatch, 145],
	["the vocabulary of the write seam", hostSeamVocabulary, 13],
	["the replay of a command log", commandReplay, 7],
	["the run conditions and the sets", runConditions, 9],
	["the lifecycle of a resource, and the events", resourceAndEventEdges, 10],
	["the guard on a sparse restore", sparseRestoreGuard, 3],
	["the frame trace", frameTrace, 1],
	["the explicit removal of a relation", relationRemoval, 18],
	["the links of a dead entity in a reused slot", deadSources, 56],
	["a command ring that is too full", fullCommandRing, 30],
	["the cursors and the single-entity refs", cursorsAndRefs, 31],
	["the immediate toggle from the host", immediateToggle, 12],
	["the guard on a restore of the whole world", worldRestoreGuard, 105],
	["the immediate component writes of the host", immediateComponentWrites, 29],
	["the refusal of a value that is not a template", templateRefusals, 6],
	["the dense-path refusals of a query", denseReaderRefusals, 10],
	["the plugin host, bare slots and a third-party plugin", pluginHost, 57],
	["the open phase set", openPhases, 27],
	["the write seam at a phase the caller added", seamAtAddedPhase, 7],
	["the shape of a where term", whereTerms, 24],
	["the storage seam and the access domains", pluginStorage, 129]
];

/** Run each probe. It gives back the count of the probes and the count of the
 * assertions that they made. It also requires each probe to reach its floor. */
export function runSurface(lib, { quiet = false } = {}) {
	let checks = 0;
	for (const [name, fn, floor] of PROBES) {
		const n = fn(lib);
		if (n < floor) {
			bad("runner", `the probe "${name}" made ${n} assertions, and its floor is ${floor}`);
		}
		checks += n;
		if (!quiet) console.log(`  ${name.padEnd(44)} ${String(n).padStart(4)} checks`);
	}
	return { probes: PROBES.length, checks };
}
