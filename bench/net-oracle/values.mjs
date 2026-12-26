/**
 * The random calls with an edge in their values. The layer holds these rules:
 *
 *   - `updateField` gives back what the column stored, on `ecs` and on `ctx`, dense and sparse,
 *   - a removal of a relation whose target is `undefined` throws and removes nothing. A removal
 *     that leaves the target out removes every link,
 *   - an `installHostCommands` that throws leaves the world as it was,
 *   - `uninstallHostCommands` with another world gives `false`, and the queue still works,
 *   - each region of the memory starts at a multiple of 8 bytes, and a save with regions from
 *     before loads.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, plainFamily, times, upTo } from "./layer.mjs";
import { OLD_SAVE, oldWorld, regionsOf } from "./saves.mjs";
import { errorOf } from "./watchers.mjs";

const SALT = 0x44d1c02b;
const memory = { maxBytes: 4 << 20 };

// ── updateField ─────────────────────────────────────────────────────────────
const TYPES = {
	i8: Int8Array,
	u8: Uint8Array,
	i16: Int16Array,
	u16: Uint16Array,
	i32: Int32Array,
	u32: Uint32Array,
	f32: Float32Array,
	f64: Float64Array
};
const STORED = {
	cut: "a value that the column cannot hold",
	fine: "a value that the column holds",
	host: "an update by the host",
	system: "an update in a system",
	sparse: "an update of a sparse component",
	dense: "an update of a dense component"
};

function playStored(lib, { type, sparse, inside, start, steps }, stats) {
	const ecs = new lib.ECS({ memory });
	const options = { name: "V", ...(sparse && { storage: "sparse" }) };
	const V = ecs.registerComponent({ v: type }, options);
	const e = ecs.spawn();
	ecs.addComponent(e, V, { v: start });
	const cell = new TYPES[type](1);
	cell[0] = start;
	const step = (on, by) => {
		const next = cell[0] + by;
		cell[0] = next;
		const got = on.updateField(e, V, "v", (v) => v + by);
		stats.ops++;
		stats.checks++;
		stats.saw(Object.is(cell[0], next) ? STORED.fine : STORED.cut);
		if (!Object.is(got, cell[0]))
			differ(
				"what updateField gives back",
				`${type} ${sparse ? "sparse" : "dense"} ${inside ? "ctx" : "ecs"}: it gave ${got}, and the column holds ${cell[0]}`
			);
		if (on.getField(e, V, "v") !== cell[0]) differ("a stored value", `want ${cell[0]} in ${type}`);
	};
	stats.saw(sparse ? STORED.sparse : STORED.dense);
	stats.saw(inside ? STORED.system : STORED.host);
	if (!inside) return steps.forEach((by) => step(ecs, by));
	const fn = (ctx) => steps.forEach((by) => step(ctx, by));
	const system = ecs.registerSystem({ name: "up", reads: [V], writes: [V], fn });
	ecs.addSystems(lib.SCHEDULE.UPDATE, system);
	ecs.startup();
	ecs.update(1);
}

// ── a removal of a relation ─────────────────────────────────────────────────
const LINKS = {
	undef: "a removal whose target is undefined",
	all: "a removal that names no target",
	one: "a removal that names its target",
	absent: "a removal of a link that is not there",
	inside: "a removal in a system"
};

function playLinks(lib, { exclusive, ops, count }, stats) {
	const ecs = lib.ECS.create({ memory, onWarn: () => {}, plugins: [lib.relations()] });
	const R = ecs.relations.register({ ...(!exclusive && { multi: true }), onDeleteTarget: "clear" });
	const all = times(count, () => ecs.spawn());
	const links = all.map(() => new Set());
	let inside = null;
	const system = ecs.registerSystem({
		name: "unlink",
		exclusive: true,
		reads: [],
		writes: [],
		fn: (ctx) => inside?.(ctx)
	});
	ecs.addSystems(lib.SCHEDULE.UPDATE, system);
	ecs.startup();
	for (const { op, from, to, how } of ops) {
		stats.ops++;
		const [src, tgt] = [from % count, to % count];
		const mine = links[src];
		if (op === "add") {
			if (src === tgt) continue;
			ecs.relations.add(all[src], R, all[tgt]);
			if (exclusive) mine.clear();
			mine.add(tgt);
			continue;
		}
		const args = { undef: [undefined], all: [], one: [all[tgt]] }[op];
		let error;
		if (how === "ctx") {
			stats.saw(LINKS.inside);
			inside = (ctx) => (error = errorOf(() => ctx.removeRelation(all[src], R, ...args)));
			ecs.update(1);
			inside = null;
		} else error = errorOf(() => ecs.relations.remove(all[src], R, ...args));
		stats.checks++;
		stats.saw(op === "one" && !mine.has(tgt) ? LINKS.absent : LINKS[op]);
		if (op === "undef") {
			if (error === null)
				differ(
					"a removal whose target is undefined",
					`it threw nothing for ${how}, with ${mine.size} links`
				);
		} else if (error !== null) differ("a removal of a relation", `it threw ${error}`);
		else if (op === "all") mine.clear();
		else mine.delete(tgt);
		all.forEach((e, i) => {
			const got = [...ecs.relations.targetsOf(e, R)].map((id) => all.indexOf(id)).sort();
			const want = [...links[i]].sort();
			if (got.join() !== want.join())
				differ("the links of an entity", `${i} has [${got}] after ${op}, want [${want}]`);
		});
	}
}

// ── the host queue and its world ────────────────────────────────────────────
const SEAM = {
	later: "an install that throws after a phase that was fine",
	recorder: "an install with a recorder that throws",
	other: "an uninstall with another world",
	dead: "an uninstall with another world after the end of its own",
	beside: "a queue that works beside one that was refused"
};

function playSeams(lib, { good, bad, before, recorder, uninstalls }, stats) {
	const ecs = new lib.ECS({ memory });
	const other = new lib.ECS({ memory });
	const V = ecs.registerComponent({ v: "f64" }, { name: "V" });
	const e = ecs.spawn();
	ecs.addComponent(e, V, { v: 0 });
	const nowhere = other.addPhase("nowhere", { loop: "update" });
	const phases = good.map((name) => lib.SCHEDULE[name]);
	const first = before ? lib.installHostCommands(ecs) : null;
	const { size } = ecs["_store"].watches;
	const watches = ecs["_store"].watches.length ?? size;
	const count = ecs.systemCount;
	const listeners = weights(ecs);
	if (bad) {
		stats.saw(good.length > 0 ? SEAM.later : SEAM.recorder);
		const options = { schedules: [...phases, nowhere] };
		if (recorder) {
			options.recorder = new lib.HostCommandRecorder();
			stats.saw(SEAM.recorder);
		}
		const error = errorOf(() => lib.installHostCommands(ecs, options));
		stats.checks++;
		stats.ops++;
		if (error === null) differ("an install at a phase of another world", "it threw nothing");
		const left = [
			["systems", ecs.systemCount - count],
			["watches", ecs["_store"].watches.length - watches],
			["hooks", weights(ecs) - listeners]
		].filter(([, n]) => n !== 0);
		if (left.length > 0)
			differ("what an install that throws leaves", left.map(([what, n]) => `${n} ${what}`).join());
	}
	const queue = first ?? lib.installHostCommands(ecs);
	if (bad) stats.saw(SEAM.beside);
	ecs.startup();
	let value = 0;
	const works = () => {
		queue.setField(e, V, "v", ++value);
		ecs.update(1);
		stats.checks++;
		if (ecs.getField(e, V, "v") !== value)
			differ("a queue whose uninstall was refused", `a command was lost, want ${value}`);
	};
	works();
	for (const { dead, waits } of uninstalls) {
		stats.ops++;
		if (waits) queue.setField(e, V, "v", ++value);
		stats.saw(dead ? SEAM.dead : SEAM.other);
		const foreign = new lib.ECS({ memory });
		if (dead) foreign.dispose();
		const got = lib.uninstallHostCommands(foreign, queue);
		if (got !== false) differ("an uninstall with another world", `it gave ${got}`);
		if (waits) {
			ecs.update(1);
			if (ecs.getField(e, V, "v") !== value)
				differ("a queue whose uninstall was refused", `a waiting command was lost`);
		}
		works();
	}
	if (lib.uninstallHostCommands(ecs, queue) !== true)
		differ("an uninstall", "it did not give true for its own world");
	queue.setField(e, V, "v", -1);
	ecs.update(1);
	if (ecs.getField(e, V, "v") !== value) differ("an uninstall", "the queue still drains");
	if (bad || uninstalls.length > 0) ecs.dispose();
}

/** The hooks that a world keeps for rollbacks and loads. */
const weights = (ecs) => {
	const store = ecs["_store"];
	let count = 0;
	for (const holder of [ecs, store]) {
		for (const key of Reflect.ownKeys(holder)) {
			if (!/transact|restore/i.test(String(key))) continue;
			const { value } = Object.getOwnPropertyDescriptor(holder, key);
			if (Array.isArray(value)) count += value.length;
			else if (value instanceof Set) count += value.size;
		}
	}
	return count;
};

// ── the regions of the memory ───────────────────────────────────────────────
const REGION = {
	odd: "a region with an odd size before another one",
	grown: "regions after the columns grew",
	save: "a save with regions that was loaded",
	old: "a save with regions from before"
};

function playRegions(lib, { sizes, growth, old }, stats) {
	stats.ops++;
	if (old) {
		stats.saw(REGION.old);
		const { ecs, B, F, rows } = oldWorld(lib);
		ecs.startup();
		for (const e of rows) ecs.setField(e, B, "b", 7);
		ecs.snapshots.restore(OLD_SAVE.bytes());
		rows.forEach((e, i) => {
			stats.checks++;
			const got = ["a", "b", "c"].map((name) => ecs.getField(e, B, name));
			const want = [i, 300 + i, i === 0 ? 0 : -i];
			if (got.join() !== want.join())
				differ("a save with regions from before", `row ${i} is [${got}], want [${want}]`);
			const v = ecs.tryGetField(e, F, "v");
			if (v !== (i % 2 === 0 ? 9 - i : undefined))
				differ("a save with regions from before", `row ${i} has the F ${v}`);
		});
		return;
	}
	const regions = regionsOf(sizes);
	const ids = regions.map(({ id }) => id);
	const ecs = lib.ECS.create({
		deterministic: true,
		memory: { maxBytes: 4 << 20, columnCapacity: 1 },
		regions,
		plugins: [lib.snapshots()]
	});
	const check = (when) => {
		ecs.regionHandles(...ids).forEach(({ buffer, offset, bytes }, i) => {
			stats.checks++;
			if (offset % 8 !== 0)
				differ("where a region starts", `region ${i} starts at ${offset} ${when}`);
			if (bytes !== sizes[i]) differ("the size of a region", `it is ${bytes}, want ${sizes[i]}`);
			if (new Uint8Array(buffer, offset, bytes).some((byte) => byte !== i + 1))
				differ("the bytes of a region", `region ${i} lost its bytes ${when}`);
		});
	};
	if (sizes.slice(0, -1).some((n) => n % 8 !== 0)) stats.saw(REGION.odd);
	check("at first");
	const V = ecs.registerComponent({ v: "u8" }, { name: "V" });
	const e = ecs.spawn();
	ecs.addComponent(e, V, { v: 3 });
	for (let i = 0; i < growth; i++) ecs.addComponent(ecs.spawn(), V, { v: i });
	if (growth > 0) stats.saw(REGION.grown);
	check("after the growth");
	const bytes = ecs.snapshots.capture();
	ecs.setField(e, V, "v", 9);
	ecs.snapshots.restore(bytes);
	stats.saw(REGION.save);
	check("after a load");
	if (ecs.getField(e, V, "v") !== 3) differ("a save with regions", "a value did not come back");
}

const family = (seeds, make, play, saw, more = {}) =>
	plainFamily({ salt: SALT, seeds, make, play, needs: Object.values(saw), ...more });

export const VALUE_FAMILIES = {
	stored: family(
		120,
		(rand, seed) => ({
			type: Object.keys(TYPES)[seed % 8],
			sparse: chance(rand, 0.5),
			inside: chance(rand, 0.5),
			start: upTo(rand, 100),
			steps: times(1 + upTo(rand, 4), () => pick(rand, [1, 0.5, 0.1, 200, -300, 70000, 2 ** 31]))
		}),
		playStored,
		STORED
	),
	links: family(
		80,
		(rand) => ({
			exclusive: chance(rand, 0.3),
			count: 3 + upTo(rand, 3),
			ops: times(6 + upTo(rand, 8), () => ({
				op: pick(rand, ["add", "add", "add", "undef", "all", "one"]),
				from: upTo(rand, 6),
				to: upTo(rand, 6),
				how: pick(rand, ["ecs", "ecs", "ctx"])
			}))
		}),
		playLinks,
		LINKS
	),
	seams: family(
		60,
		(rand) => ({
			good: pick(rand, [[], ["PRE_UPDATE"], ["PRE_STARTUP", "PRE_UPDATE"], ["UPDATE"]]),
			bad: chance(rand, 0.5),
			before: chance(rand, 0.4),
			recorder: chance(rand, 0.4),
			uninstalls: []
		}),
		playSeams,
		{ later: SEAM.later, recorder: SEAM.recorder, beside: SEAM.beside }
	),
	foreign: family(
		40,
		(rand) => ({
			good: [],
			bad: false,
			before: chance(rand, 0.5),
			recorder: false,
			uninstalls: times(1 + upTo(rand, 3), () => ({
				dead: chance(rand, 0.4),
				waits: chance(rand, 0.6)
			}))
		}),
		playSeams,
		{ other: SEAM.other, dead: SEAM.dead }
	),
	regions: family(
		40,
		(rand) => ({
			sizes: times(1 + upTo(rand, 4), () => 1 + upTo(rand, 40)),
			growth: pick(rand, [0, 40, 400]),
			old: chance(rand, 0.15)
		}),
		playRegions,
		REGION
	)
};
