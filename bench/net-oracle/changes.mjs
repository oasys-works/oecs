/**
 * The change layer. It runs random worlds with many writers and many readers of changes,
 * and compares each answer with `change_model.mjs`.
 *
 * Each kind of call that a finding breaks has a switch, and each family turns on few of
 * them. So a red family names its own fault.
 */
import { rng } from "./spec.mjs";
import { Divergence } from "./driver.mjs";
import {
	Author,
	COLUMNS,
	DENSE,
	NAMES,
	PHASES,
	VALUED,
	pick,
	randomQuery
} from "./change_model.mjs";
import { World } from "./change_world.mjs";
import { INDEX_MOVED } from "./moving.mjs";

const HOOKS = ["onAdd", "onRemove", "onDisable", "onEnable"];

/** `rules` turns on kinds of calls, and `readers` turns on kinds of readers. */
export const CHANGE_FAMILIES = {
	systems: {
		seeds: 250,
		needs: ["a second fixed step", "a frame that throws", "a rollback", "a load"],
		aside: 0.2,
		fail: 0.15
	},
	toggles: {
		seeds: 250,
		rules: { toggles: true },
		readers: { observers: true },
		needs: ["an enable", "an enable of an enabled entity", "a write to a disabled entity"]
	},
	overwrites: {
		seeds: 250,
		rules: { overwrites: true },
		readers: { observers: true },
		needs: ["an overwrite"]
	},
	marks: { seeds: 250, rules: { marks: true }, readers: { observers: true }, needs: [] },
	"sparse-marks": {
		seeds: 150,
		rules: { sparseMarks: true },
		readers: { observers: true },
		needs: []
	},
	returns: {
		seeds: 250,
		rules: { returns: true },
		readers: { observers: true },
		needs: ["a removal and an add", "an entity report"]
	},
	conditions: {
		seeds: 250,
		readers: { gates: true },
		aside: 0.1,
		fail: 0.15,
		needs: ["a gate that opened", "a gate that closed", "a frame that throws"]
	},
	sets: {
		seeds: 250,
		readers: { sets: true },
		aside: 0.1,
		fail: 0.15,
		needs: [
			"members with a clock of their own",
			"a gate that opened",
			"a gate that closed",
			"a frame that throws"
		]
	},
	observers: {
		seeds: 250,
		readers: { observers: true },
		aside: 0.15,
		fail: 0.15,
		needs: ["a structural call", "an archetype report", "an entity report", "a rollback", "a load"]
	},
	cascades: {
		seeds: 250,
		rules: { cascade: true },
		readers: { observers: true },
		needs: ["a write in an observer"]
	},
	"entity-cascades": {
		seeds: 250,
		rules: { cascade: true, drains: true },
		readers: { observers: true },
		needs: ["a write in an observer"]
	},
	callbacks: {
		seeds: 250,
		rules: { cascade: true },
		readers: { observers: true, callbacks: true },
		fail: 0.1,
		needs: ["a structural call", "a write in an observer"]
	},
	crowds: {
		seeds: 40,
		rules: { crowd: true },
		readers: { observers: true },
		needs: ["a long list of entities"]
	},
	host: {
		seeds: 250,
		readers: { host: true },
		aside: 0.15,
		fail: 0.15,
		needs: ["a look by the host", "a frame that throws", "a rollback", "a load"]
	},
	backend: {
		seeds: 150,
		readers: { observers: true },
		passes: "backend",
		needs: ["a backend pass"]
	},
	// a caller that changes the `writes` of a pass after the call.
	lists: {
		seeds: 60,
		readers: { observers: true },
		passes: "backend",
		renames: true,
		needs: ["a backend pass", "a list that the caller changed"]
	},
	"pool-lists": {
		seeds: 3,
		readers: { observers: true },
		passes: "worker",
		renames: true,
		needs: ["a worker pass", "a list that the caller changed"]
	},
	workers: { seeds: 5, readers: { observers: true }, passes: "worker", needs: ["a worker pass"] },
	solid: {
		seeds: 250,
		rules: { solid: true, disables: true },
		readers: { solid: true, observers: true },
		aside: 0.1,
		fail: 0.1,
		needs: ["a rollback", "a load", "a disabled entity"]
	},
	effects: {
		seeds: 250,
		rules: { solid: true, cascade: true },
		readers: { solid: true, observers: true, effects: true },
		needs: ["a write in an effect", "a write in an observer"]
	},
	// The first writes after an observer or a view is made, with no update between.
	early: { seeds: 250, early: true, readers: { observers: true }, needs: ["an entity report"] },
	"early-views": {
		seeds: 250,
		early: true,
		rules: { solid: true },
		readers: { solid: true, observers: true },
		needs: []
	},
	mixed: {
		seeds: 250,
		rules: {
			toggles: true,
			overwrites: true,
			marks: true,
			sparseMarks: true,
			returns: true,
			cascade: true
		},
		readers: { observers: true, callbacks: true, gates: true, sets: true, host: true },
		aside: 0.1,
		fail: 0.1,
		needs: ["an enable", "an overwrite", "a removal and an add"]
	},
	loops: {
		seeds: 250,
		rules: { loops: true },
		readers: { observers: true, callbacks: true },
		needs: ["a flush in a loop"]
	},
	// The store moves as a whole while a flush, an observer or a frame holds a view of it.
	moved: {
		seeds: 250,
		moving: true,
		rules: { returns: true, cascade: true },
		readers: { observers: true, callbacks: true },
		aside: 0.1,
		fail: 0.1,
		needs: [
			"a store that moved in a frame",
			"a store that moved in an immediate call",
			INDEX_MOVED,
			"a structural call",
			"an entity report",
			"a load"
		]
	},
	"moved-workers": {
		seeds: 5,
		moving: true,
		readers: { observers: true },
		passes: "worker",
		needs: ["a store that moved in a frame", INDEX_MOVED, "a worker pass"]
	}
};

const FRAMES = 12;

export function changeCase(family, seed) {
	const { rules = {}, readers = {}, passes = null, renames = false } = CHANGE_FAMILIES[family];
	const { aside = 0, fail = 0, early = false, moving = false } = CHANGE_FAMILIES[family];
	const salt = Math.imul(Object.keys(CHANGE_FAMILIES).indexOf(family) + 1, 0x85ebca6b);
	const rand = rng((Math.imul(seed, 0x9e3779b1) ^ salt) >>> 0);
	const author = new Author(rand, rules);
	const frames = Array.from(
		{ length: rules.crowd || passes === "worker" ? 6 : FRAMES },
		(_, i) => i
	);
	const upTo = (n) => 1 + Math.floor(rand() * n);
	const several = (n, make) => Array.from({ length: n }, (_, i) => make(i));
	const solid = readers.solid === true;

	const views = solid
		? several(upTo(3), () => ({
				name: pick(rand, COLUMNS),
				grain: pick(rand, ["entity", "archetype"]),
				ops: {}
			}))
		: [];
	const observers = readers.observers
		? several(upTo(4), () => {
				const grain = pick(rand, ["entity", "entity", "archetype", "archetype", null]);
				const name = pick(rand, grain === "entity" ? VALUED : grain === null ? DENSE : COLUMNS);
				const some = name !== "S" && (grain === null || rand() < 0.2);
				const hooks = some ? HOOKS.filter(() => rand() < 0.6) : [];
				if (grain === null && hooks.length === 0) hooks.push("onAdd");
				return { name, grain, hooks, looks: [], ops: {}, lookFirst: rand() < 0.5 };
			})
		: [];
	const tracked = VALUED.filter(
		(n) =>
			rand() < 0.6 ||
			[...views, ...observers].some((r) => r.name === n && r.grain === "entity") ||
			(n === "S" && rules.sparseMarks)
	);
	const queries = several(4, () => randomQuery(rand));
	const looksIn = (where, most) => author.looks(queries, tracked, where, most);
	const some = (names) => names.filter(() => rand() < 0.4);
	for (const o of observers) {
		// The declared access orders the observers, so a random one gives both orders.
		Object.assign(o, { reads: some(NAMES), writes: some(NAMES) });
		if (readers.callbacks) o.looks = looksIn("observer", 2);
		if (rules.cascade && rand() < 0.7) o.ops = author.ops("observer", 2, frames, 0.4);
	}
	// A write in an `onSet` callback can come before the drain of an entity reader. One family
	// has that, because it breaks the reader on its own.
	const drained = [...views, ...observers].filter((r) => r.grain === "entity").map((r) => r.name);
	const free = COLUMNS.filter((n) => !drained.includes(n));
	for (const o of rules.drains ? [] : observers) {
		if (o.grain === null) continue;
		for (const f of Object.keys(o.ops)) {
			o.ops[f] = o.ops[f].filter((op) => !["set", "mut"].includes(op.op) || free.length > 0);
			for (const op of o.ops[f]) if (drained.includes(op.name)) op.name = pick(rand, free);
		}
	}
	const solidFirst = rand() < 0.5;
	if (readers.effects) {
		// The same early write, when the views run first and share no drain with the observer.
		const early = (n) =>
			solidFirst &&
			observers.some((o) => o.name === n && o.grain === "entity") &&
			!views.some((v) => v.name === n && v.grain === "entity");
		const names = VALUED.filter((n) => !early(n));
		for (const view of names.length > 0 ? views : []) {
			for (const f of frames) {
				if (rand() < 0.4) view.ops[f] = [{ ...author.plainSet(), name: pick(rand, names) }];
			}
		}
	}
	const gate = (where) => ({ look: looksIn(where, 1)[0], wants: rand() < 0.8 ? "some" : "none" });
	const sets = readers.sets
		? several(upTo(2), () => ({
				gate: gate("condition"),
				every: pick(rand, [1, 1, 2, 3]),
				changedFirst: rand() < 0.5
			}))
		: [];
	const systems = several(3 + upTo(4), () => {
		const phase = pick(rand, PHASES);
		const plain = {
			phase,
			kind: "js",
			writes: [],
			gate: null,
			sets: [],
			skips: [],
			looks: [],
			ops: {}
		};
		if (rand() < 0.25) return { ...plain, kind: "empty" };
		const role = pick(rand, ["writer", "reader", "both", "both"]);
		const system = {
			...plain,
			order:
				role === "both"
					? pick(rand, [
							["look", "write"],
							["write", "look"]
						])
					: [role === "writer" ? "write" : "look"]
		};
		if (role !== "writer") system.looks = looksIn("system", 3);
		if (role !== "reader") system.ops = author.ops("system", 3, frames, 0.6);
		// A flush in a system that looks brings writes that the docs say nothing about.
		if (role === "writer") {
			for (const list of Object.values(system.ops))
				if (rand() < 0.25) list.splice(upTo(list.length), 0, { op: "flush" });
			if (rules.loops) {
				for (const list of Object.values(system.ops))
					if (rand() < 0.6) list.unshift({ ...author.mut(), flushFor: author.any() });
			}
		}
		if (rand() < 0.4) system.skips = frames.filter(() => rand() < 0.4);
		if (readers.gates && rand() < 0.6) system.gate = gate("condition");
		if (sets.length > 0 && rand() < 0.7) {
			system.sets = sets.map((_, i) => i).filter(() => rand() < 0.7);
		}
		return system;
	});
	if (passes !== null) {
		for (let n = upTo(2); n > 0; n--) {
			systems.splice(upTo(systems.length), 0, {
				phase: pick(rand, PHASES),
				kind: passes,
				// A worker needs the columns of all that it writes, and a backend tells nobody.
				writes: passes === "backend" && rand() < 0.3 ? ["A", "B"] : [pick(rand, COLUMNS)],
				gate: null,
				sets: [],
				skips: frames.filter(() => rand() < 0.3),
				renames
			});
		}
	}
	const spawns = several(rules.crowd ? 4 : upTo(5), () => ({
		op: "spawn",
		keys: several(rules.crowd ? 60 : upTo(4), () => author.key()),
		names: author.names(),
		how: "many"
	}));
	// The readers exist by now, so they must also hear of what the host writes here.
	const start = [...spawns, ...(early && !solid ? (author.ops("host", 3, [0], 0.9)[0] ?? []) : [])];

	const sites = [];
	systems.forEach((s, i) => {
		if (s.kind === "js") sites.push({ site: "system", i });
		if (s.gate !== null && s.gate !== undefined) sites.push({ site: "condition", i });
	});
	observers.forEach((o, i) => {
		if (o.hooks.length > 0) sites.push({ site: "callback", i });
		if (o.grain !== null) sites.push({ site: "onSet", i });
	});
	const rhythm = upTo(3);
	const share = 0.6;
	const fill = () => (rand() < 0.5 ? { fill: Math.floor(rand() ** 2 * 900) } : {});
	return {
		world: {
			...(moving ? { moving, worn: rand() < 0.6 } : {}),
			tracked,
			queries,
			systems,
			sets,
			observers,
			views,
			start,
			capacity: pick(rand, [2, 4, 16]),
			shared: passes === "worker" || rand() < 0.2,
			pool: passes === "worker",
			solidFirst,
			lateViews: early && solid,
			returns: rules.returns === true
		},
		frames: frames.map((id) => ({
			id,
			...(moving ? fill() : {}),
			dt: pick(rand, [1, 1, 1, 2, 3]),
			ops: author.ops("host", 3, [id], share)[id] ?? [],
			aside: rand() < aside ? pick(rand, ["save", "load"]) : null,
			before: readers.host && rand() < 0.3 ? looksIn("host", 2) : [],
			after: readers.host && id % rhythm === 0 ? looksIn("host", 2) : [],
			fail: sites.length > 0 && rand() < fail ? { ...pick(rand, sites), late: rand() < 0.5 } : null,
			transact: fail > 0 && rand() < 0.4
		}))
	};
}

// ── one case ────────────────────────────────────────────────────────────────
const newStats = () => ({ cases: 0, looks: 0, ops: 0, met: {} });

/** Gives each kind of difference of the case. */
export async function runChangeCase(lib, made, stats, options = {}) {
	const found = await findChanges(lib, made, stats, options);
	if (!made.world.systems.some((s) => s.renames)) return found;
	const named = [...found.values()].map((one) => {
		const kind = `the caller changed a writes list after registerSystem, and then ${one.kind}`;
		return [kind, { ...one, kind }];
	});
	return new Map(named);
}

async function findChanges(lib, made, stats, options) {
	let world = null;
	try {
		world = new World(lib, made.world, stats, options);
		await world.attach();
		for (const frame of made.frames) world.run(frame);
	} catch (error) {
		const from = error.stack?.split("\n").find((line) => line.trim().startsWith("at ")) ?? "";
		const kind = `threw ${error.category ?? error.name}`;
		const message = `${error.message}, ${from.trim()}`;
		const found = world?.found ?? new Map();
		found.set(kind, { kind, message, count: 1 });
		return found;
	} finally {
		await world?.close();
	}
	return world.found;
}

// ── a smaller case with the same difference ─────────────────────────────────
/** Each change that makes a copy of the case smaller. A number names a system, a set or an
 * observer, so nothing that has a number goes away; it turns idle. */
function* cuts({ world, frames }) {
	for (let size = frames.length; size >= 1; size = Math.floor(size / 2)) {
		for (let at = 0; at < frames.length; at += size) yield () => frames.splice(at, size);
	}
	const lists = [world.start, ...frames.flatMap((f) => [f.ops, f.before, f.after])];
	for (const s of world.systems) {
		if (s.renames) yield () => (s.renames = false);
		if (s.kind !== "empty")
			yield () => Object.assign(s, { kind: "empty", gate: null, sets: [], looks: [], ops: {} });
		if (s.gate) yield () => (s.gate = null);
		if (s.sets.length > 0) yield () => s.sets.pop();
		if (s.skips.length > 0) yield () => (s.skips = []);
	}
	for (const o of [...world.systems, ...world.observers, ...world.views]) {
		if (o.ops !== undefined && Object.keys(o.ops).length > 0) yield () => (o.ops = {});
		if (o.looks?.length > 0) lists.push(o.looks);
		if (o.hooks?.length > 0) lists.push(o.hooks);
		lists.push(...Object.values(o.ops ?? {}));
	}
	for (const f of frames) {
		if (f.fail !== null) yield () => (f.fail = null);
		if (f.aside !== null) yield () => (f.aside = null);
		if (f.transact) yield () => (f.transact = false);
		if (f.dt !== 1) yield () => (f.dt = 1);
	}
	if (world.systems.at(-1)?.kind === "empty") yield () => world.systems.pop();
	if (world.observers.length > 0) yield () => world.observers.pop();
	if (world.observers.length > 0) yield () => world.observers.shift();
	if (world.views.length > 0) yield () => world.views.pop();
	if (world.views.length > 0) yield () => world.views.shift();
	for (const list of lists) for (let i = 0; i < list.length; i++) yield () => list.splice(i, 1);
	for (const op of [...world.start, ...frames.flatMap((f) => f.ops)]) {
		if (op.keys?.length > 1) yield () => op.keys.pop();
		for (let i = 0; op.names?.length > 1 && i < op.names.length; i++)
			yield () => op.names.splice(i, 1);
	}
	if (world.shared && !world.pool) yield () => (world.shared = false);
}

async function shrink(lib, made, first, options) {
	let best = made;
	let error = first;
	const end = performance.now() + (options.shrinkMs ?? 3000);
	for (let progress = true; progress;) {
		progress = false;
		for (let i = 0; performance.now() < end;) {
			const copy = structuredClone(best);
			const cut = [...cuts(copy)][i];
			if (cut === undefined) break;
			cut();
			const again = (await runChangeCase(lib, copy, newStats(), options)).get(error.kind);
			if (again !== undefined) {
				best = copy;
				error = again;
				progress = true;
			} else i++;
		}
	}
	return { made: best, error };
}

const text = (value) => JSON.stringify(value).replaceAll('"', "");

function print({ world, frames }) {
	const { systems, sets, observers, views, start, queries, ...rest } = world;
	const lines = [text(rest)];
	queries.forEach((q, i) => lines.push(`query ${i}: ${text(q)}`));
	sets.forEach((s, i) => lines.push(`set ${i}: ${text(s)}`));
	systems.forEach((s, i) =>
		lines.push(`system ${i}: ${s.kind === "empty" ? `empty, in ${s.phase}` : text(s)}`)
	);
	observers.forEach((o, i) => lines.push(`observer ${i}: ${text(o)}`));
	views.forEach((v, i) => lines.push(`view ${i}: ${text(v)}`));
	for (const op of start) lines.push(`the host, before the first frame: ${text(op)}`);
	for (const f of frames) lines.push(`frame ${f.id}: ${text(f)}`);
	return lines;
}

// ── the arms ────────────────────────────────────────────────────────────────
/**
 * Run the families. Each kind of difference is one failure, with the first seed that shows
 * it. `seed` runs one seed alone, and `quick` makes no smaller case. The Solid families need
 * `lib.solid`, and the pool needs `workerUrl`.
 */
export async function changeArms(lib, options = {}) {
	const { families = Object.keys(CHANGE_FAMILIES), seed = null, scale = 1, soak = false } = options;
	const { quick = false, onFamily = () => {} } = options;
	const failures = [];
	let cases = 0;
	for (const family of families) {
		const { seeds, needs, readers } = CHANGE_FAMILIES[family];
		if (readers?.solid && lib.solid === undefined) {
			throw new Divergence(`the ${family} changes [ecs]: the library has no Solid plugin`);
		}
		const count = Math.ceil(seeds * (soak ? 20 : scale));
		const list = seed === null ? Array.from({ length: count }, (_, i) => i + 1) : [seed];
		const stats = newStats();
		const start = performance.now();
		const kinds = new Map();
		for (const s of list) {
			const made = changeCase(family, s);
			const found = await runChangeCase(lib, structuredClone(made), stats, options);
			stats.cases++;
			for (const [kind, error] of found) {
				const old = kinds.get(kind);
				if (old !== undefined) old.cases++;
				else kinds.set(kind, { family, seed: s, soak, error, made, small: null, cases: 1 });
			}
		}
		for (const failure of quick ? [] : kinds.values()) {
			const small = await shrink(lib, failure.made, failure.error, options);
			Object.assign(failure, { small: print(small.made), smallError: small.error });
		}
		cases += stats.cases;
		const unmet = needs.filter((name) => stats.met[name] === undefined);
		if (kinds.size === 0 && seed === null && scale >= 1 && unmet.length > 0) {
			throw new Divergence(`the ${family} changes [ecs]: no case had ${unmet.join(", ")}`);
		}
		onFamily(family, stats, [...kinds.values()], performance.now() - start);
		failures.push(...kinds.values());
	}
	return { cases, failures };
}

export function describeChangeFailure({ family, seed, error, small, smallError }, { prod } = {}) {
	const lines = [`${family} changes, seed ${seed} [ecs]: ${error.kind}: ${error.message}`];
	if (small !== null) {
		lines.push(`  a smaller case: ${smallError.message}`, ...small.map((line) => `    ${line}`));
	}
	const flags = `--changes --family=${family} --seed=${seed}${prod ? " --prod" : ""}`;
	lines.push(`  repeat it: node bench/net-oracle/run.mjs ${flags}`);
	return lines.join("\n");
}
