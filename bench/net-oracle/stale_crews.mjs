/**
 * The pools of the stale layer. The pool layer runs them, one case at a time. The rules:
 *
 *   - each enabled row is in one part of one worker, however long its neighbours take, also with
 *     one row, with fewer rows than workers, and with many archetypes of a few rows. Nothing says
 *     which worker takes a row, and one can get none,
 *   - a pass moves the state hash. A world that is hashed after each step, one that is hashed at
 *     its end, and one that ran the body of the system have one hash.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, partsOf, plainFamily, times, upTo } from "./layer.mjs";
import { Crew } from "./threads.mjs";
import { kernelModule } from "./wasm_kernel.mjs";

const KERNELS = new URL("./stale_kernels.mjs", import.meta.url).href;
const STOP = new Error("the frame threw on purpose");
const JOIN_MS = 10_000;
const TAGS = 7;
const PLACES = {
	js: { backing: "shared", maxBytes: 16 << 20 },
	// Room for the stacks of three workers below the store.
	wasm: { backing: { wasm: { initialPages: 8, maximumPages: 256 } }, storeBase: 4 * 65536 }
};

const SAW = {
	one: "a pass over one row",
	few: "a pass over fewer rows than workers",
	many: "a pass over many archetypes",
	heavy: "a row that takes as long as all others",
	off: "a pass beside disabled rows",
	wasm: "a pass of a wasm kernel"
};
const KEPT = {
	pass: "a pass on the workers",
	throw: "a pass in a frame that threw",
	load: "a pass that a load took back",
	wasm: "a wasm pass between two hashes",
	js: "a js pass between two hashes"
};

let compiled = null;

class Counted {
	constructor(lib, { code, rows }) {
		this.lib = lib;
		const ecs = lib.ECS.create({
			deterministic: true,
			memory: PLACES[code],
			plugins: [lib.relations(), lib.snapshots(), lib.workers()]
		});
		this.ecs = ecs;
		this.Hits = ecs.registerComponent({ n: "i32" }, { name: "Hits" });
		this.Cost = ecs.registerComponent({ n: "i32" }, { name: "Cost" });
		this.tags = times(TAGS, (i) => ecs.registerComponent({}, { name: `T${i}` }));
		this.live = [];
		this.bodies = 0;
		this.passes = false;
		this.throws = false;
		const { Hits, Cost } = this;
		const query = ecs.query(Hits, Cost);
		const kernel =
			code === "js"
				? { js: KERNELS, export: "count" }
				: { wasm: (compiled ??= kernelModule()), export: "addOne" };
		const columns = [
			[Hits, "n"],
			[Cost, "n"]
		];
		const system = ecs.registerSystem({
			name: "count",
			reads: [Cost],
			writes: [Hits],
			parallel: { kernel, columns, minRows: 0, query },
			fn: () => {
				this.bodies++;
				query.forEachColumns((cols, count) => {
					const { n } = cols.mut(Hits);
					for (let i = 0; i < count; i++) n[i]++;
				});
			}
		});
		const runIf = [{ reads: [], evaluate: () => this.passes }];
		ecs.addSystems(lib.SCHEDULE.UPDATE, { system, runIf });
		const fail = ecs.registerSystem({
			exclusive: true,
			reads: [],
			writes: [],
			fn: () => {
				if (this.throws) throw STOP;
			}
		});
		ecs.addSystems(lib.SCHEDULE.POST_UPDATE, fail);
		ecs.startup();
		for (const row of rows) this.spawn(row);
	}

	async attach(count, workerUrl) {
		this.pool = await this.ecs.workers.attach({ count, workerUrl, joinTimeoutMs: JOIN_MS });
	}

	spawn({ kind, cost, off }) {
		const { ecs, Hits, Cost, tags } = this;
		const held = tags.filter((_, i) => (kind >> i) & 1);
		const id = ecs.spawnBundle(Hits({ n: 0 }), Cost({ n: cost }), ...held);
		if (off) ecs.disable(id);
		this.live.push({ id, kind, off, hits: 0 });
	}

	run(op) {
		const { ecs, live } = this;
		const e = live[op.at % live.length];
		if (op.op === "spawn") return this.spawn(op.row);
		if (e === undefined) return;
		switch (op.op) {
			case "despawn":
				live.splice(op.at % live.length, 1);
				return void ecs.despawn(e.id);
			case "toggle":
				e.off = !e.off;
				return void (e.off ? ecs.disable(e.id) : ecs.enable(e.id));
			case "set":
				e.hits = op.value;
				return ecs.setField(e.id, this.Hits, "n", op.value);
		}
	}

	/** Run the system one time. `call` is the frame around it. */
	pass(call = () => this.ecs.update(1)) {
		this.passes = true;
		try {
			call();
		} finally {
			this.passes = false;
		}
		for (const e of this.live) if (!e.off) e.hits++;
	}

	/** A pass that the world forgets. */
	undo(how) {
		const { ecs } = this;
		const before = structuredClone(this.live);
		if (how === "throw") {
			this.throws = true;
			try {
				this.pass(() => ecs.transact(1));
			} catch (err) {
				if (err !== STOP) throw err;
			}
			this.throws = false;
		} else {
			const bytes = ecs.snapshots.capture();
			this.pass();
			ecs.snapshots.restore(bytes);
		}
		this.live = before;
	}

	check(where) {
		const { ecs, Hits, live } = this;
		for (const { id, hits, off } of live) {
			const got = ecs.getField(id, Hits, "n");
			if (got === hits) continue;
			const what = off ? "the disabled entity" : "the entity";
			differ(
				"the rows of a pass",
				`${where}: ${what} ${id} was counted ${got} times, want ${hits}`
			);
		}
	}
}

/** Run `play` with a crew, and leave no thread behind. */
const crewed = (play) => async (lib, made, stats, workerUrl) => {
	const crew = new Crew();
	const worlds = [];
	const open = async (spec, count) => {
		const world = new Counted(lib, spec);
		worlds.push(world);
		if (count > 0) await world.attach(count, workerUrl);
		return world;
	};
	try {
		await crew.run(() => play(made, stats, open));
	} finally {
		for (const { pool, ecs } of worlds) {
			await pool?.detach();
			ecs.dispose();
		}
		await crew.end();
		stats.threads += crew.threads.length;
	}
};
const met = (stats, name) => (stats.met[name] = (stats.met[name] ?? 0) + 1);

// ── rows that take unequal time ─────────────────────────────────────────────
async function playUneven({ spec, count, frames }, stats, open) {
	const w = await open(spec, count);
	for (const [i, ops] of frames.entries()) {
		for (const op of ops) w.run(op);
		const on = w.live.filter(({ off }) => !off);
		w.pass();
		w.check(`pass ${i + 1} of ${count} workers`);
		stats.checks++;
		stats.ops++;
		if (w.bodies > 0) differ("where a pass runs", "the system ran its body beside a pool");
		if (on.length === 1) met(stats, SAW.one);
		if (on.length > 0 && on.length < count) met(stats, SAW.few);
		if (new Set(on.map(({ kind }) => kind)).size > 40) met(stats, SAW.many);
		if (on.length < w.live.length) met(stats, SAW.off);
		if (spec.rows.some(({ cost }) => cost > 10_000)) met(stats, SAW.heavy);
		if (spec.code === "wasm") met(stats, SAW.wasm);
	}
}

const COSTS = {
	even: () => 20,
	one: (rand, i, n) => (i === n >> 1 ? 200_000 : 0),
	front: (rand, i, n) => (i < n / 8 ? 4000 : 0),
	back: (rand, i, n) => (i > (n * 7) / 8 ? 4000 : 0),
	random: (rand) => (chance(rand, 0.1) ? upTo(rand, 20_000) : 0)
};

const rowOf = (rand, kinds) => ({
	kind: upTo(rand, kinds),
	cost: 0,
	off: chance(rand, 0.1)
});

const anOp = (rand, kinds) => {
	const at = upTo(rand, 1000);
	const op = pick(rand, ["spawn", "despawn", "toggle", "set"]);
	return op === "spawn" ? { op, row: rowOf(rand, kinds) } : { op, at, value: upTo(rand, 99) };
};

function makeUneven(rand, seed) {
	const kinds = pick(rand, [1, 3, 128]);
	const n = pick(rand, [1, 2, 3, 7, 64, 200, 1500]);
	const cost = COSTS[pick(rand, Object.keys(COSTS))];
	const rows = times(n, (i) => ({ ...rowOf(rand, kinds), cost: cost(rand, i, n) }));
	return {
		spec: { code: seed % 3 === 0 ? "wasm" : "js", rows },
		count: 1 + upTo(rand, 3),
		frames: times(6, () => times(upTo(rand, 4), () => anOp(rand, kinds)))
	};
}

// ── passes between hashes ───────────────────────────────────────────────────
async function playHashes({ spec, count, script }, stats, open) {
	const loud = await open(spec, count);
	const mute = await open(spec, 1);
	const plain = await open(spec, 0);
	const hash = ({ ecs }) => ecs.snapshots.stateHash();
	let last = hash(loud);
	for (const step of script) {
		stats.ops++;
		stats.checks++;
		if (step.op === "undo") {
			for (const w of [loud, mute]) w.undo(step.how);
			if (hash(loud) !== last)
				differ("the hash after a pass", `${hash(loud)} after a ${step.how}, and it was ${last}`);
			met(stats, KEPT[step.how]);
		} else if (step.op === "pass") {
			for (const w of [loud, mute, plain]) w.pass();
			const now = hash(loud);
			if (now === last && loud.live.some(({ off }) => !off))
				differ("a hash that missed a pass", `stateHash() stayed at ${now} over a pass`);
			met(stats, KEPT.pass);
			met(stats, KEPT[spec.code]);
		} else for (const w of [loud, mute, plain]) w.run(step);
		last = hash(loud);
	}
	for (const [name, w] of Object.entries({ loud, mute, plain })) w.check(`the ${name} world`);
	const [a, b, c] = [loud, mute, plain].map(hash);
	if (a !== b || a !== c)
		differ(
			"the hash of passes",
			`${a} with a hash in each step, ${b} with one at the end, ${c} without a pool`
		);
	if (loud.bodies + mute.bodies > 0)
		differ("where a pass runs", "the system ran its body beside a pool");
}

function makeKept(rand, seed) {
	const kinds = pick(rand, [1, 6]);
	const rows = times(1 + upTo(rand, 12), () => rowOf(rand, kinds));
	const script = times(3 + upTo(rand, 12), () => {
		const roll = rand();
		if (roll < 0.4) return { op: "pass" };
		if (roll < 0.6) return { op: "undo", how: pick(rand, ["throw", "load"]) };
		return anOp(rand, kinds);
	});
	return { spec: { code: seed % 2 === 0 ? "wasm" : "js", rows }, count: 1 + upTo(rand, 2), script };
}

const crews = ({ play, ...family }) => ({
	...plainFamily({ salt: 0x5be0cd19, play: crewed(play), ...family }),
	plain: true,
	abreast: 1,
	*cutsOf({ spec, frames = [], script = [] }) {
		for (const list of [frames, script, ...frames, spec.rows]) yield* partsOf(list);
	}
});

export const STALE_CREWS = {
	uneven: crews({ seeds: 60, make: makeUneven, play: playUneven, needs: Object.values(SAW) }),
	"kept-hashes": crews({ seeds: 40, make: makeKept, play: playHashes, needs: Object.values(KEPT) })
};
