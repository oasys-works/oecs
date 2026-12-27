/**
 * The random passes of systems that a worker pool or a backend could run. Each reader must get
 * the same with and without one: every enabled row of each archetype that the query matches, for
 * each component in `writes`. For a system with a `backendHandle` it is each archetype that has
 * the component, with the disabled rows. `crews.mjs` runs the same world with a pool.
 */
import { differ } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, plainFamily, times, upTo } from "./layer.mjs";

const SALT = 0x3ad7e511;
const [ONE_COLUMN, TWO_COLUMNS] = ["./kernels.mjs", "./late_kernels.mjs"].map(
	(name) => new URL(name, import.meta.url).href
);

export const PASS = {
	alone: "a parallel system with no pool",
	bare: "a parallel system in a world without workers()",
	few: "a parallel system with too few rows",
	handle: "a system with a backendHandle and no backend",
	backend: "a system with a backend",
	quiet: "a pass that wrote nothing",
	shut: "an update in which the system did not run",
	second: "a component in writes that the body does not touch",
	apart: "rows that the query leaves out",
	off: "a disabled row",
	inner: "a row that an observer wrote inside the pass"
};

export class PassWorld {
	constructor(lib, made, stats) {
		Object.assign(this, { lib, stats, ...made });
		this.rows = [];
		this.told = { P: new Set(), W: new Set() };
		this.bodies = 0;
		this.open = false;
		this.wrote = null;
		this.spawns = [];
		this.build();
	}

	build() {
		const { lib } = this;
		const { SCHEDULE } = lib;
		const ecs = lib.ECS.create({
			memory: { maxBytes: 16 << 20, backing: this.pool ? "shared" : "heap", columnCapacity: 4 },
			onWarn: () => {},
			plugins: [...(this.bare ? [] : [lib.workers()]), lib.observers(), lib.solid()]
		});
		this.ecs = ecs;
		const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
		const W = ecs.registerComponent({ v: "i32" }, { name: "W" });
		const [Q, K] = ["Q", "K"].map((name) => ecs.registerTag({ name }));
		this.defs = { P, W, Q, K };
		for (const def of [P, W]) ecs.trackRows(def);
		this.all = ecs.query(P);
		this.whole = this.all.includeDisabled();
		this.hub = ecs.spawn();
		for (const row of this.start) this.spawn(row);
		// A view hears of a spawn through the commands, and not of one by the host.
		const comes = ecs.registerSystem({
			name: "comes",
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx) => {
				for (const row of this.spawns.splice(0)) this.spawn(row, ctx.commands);
			}
		});
		ecs.addSystems(SCHEDULE.PRE_UPDATE, comes);
		const access = { exclusive: true };
		for (const name of ["P", "W"]) {
			ecs.observe(this.defs[name], {
				granularity: "entity",
				access,
				onSet: (e) => this.told[name].add(e)
			});
		}
		this.groups = new Set();
		ecs.observe(P, { access, onSet: (arch) => this.groups.add(this.groupOf(arch.entityIds[0])) });
		ecs.observe(K, {
			access,
			onAdd: (_e, ctx) => {
				const row = this.living()[0];
				if (row === undefined) return;
				row.x++;
				ctx.setField(row.e, P, "x", ctx.getField(row.e, P, "x") + 1);
				this.wrote = { row, tick: this.ticks().get(row.e) };
			}
		});
		if (!this.late) this.addPass();
		const look = ecs.registerSystem({
			name: "look",
			exclusive: true,
			reads: [],
			writes: [],
			fn: () => this.look()
		});
		ecs.addSystems(SCHEDULE.POST_UPDATE, look);
		this.views = ["entity", "archetype"].map((granularity) => ({
			granularity,
			view: ecs.solid.component(P, (row) => ({ x: row.field("x") }), { granularity })
		}));
	}

	addPass() {
		const { lib, ecs, defs, how } = this;
		const { P, W, Q } = defs;
		const writes = this.second ? [P, W] : [P];
		const config = { name: "pass", reads: [P], writes };
		if (this.inner) config.spawns = [[defs.K]];
		config.fn = (ctx, dt) => {
			this.bodies++;
			if (this.quiet) return;
			this.query.forEachColumns((cols, count) => {
				const { x } = cols.mut(P);
				for (let i = 0; i < count; i++) x[i] += dt;
			});
			if (!this.inner) return;
			ctx.commands.add(this.hub, defs.K);
			ctx.flush();
		};
		// A parallel system names a column of each component that it writes.
		this.wide = this.second && how === "parallel";
		const base = this.wide ? ecs.query(P, W) : this.all;
		this.query = this.apart ? base.not(Q) : base;
		if (how === "parallel") {
			config.parallel = {
				kernel: this.wide
					? { js: TWO_COLUMNS, export: "addOne" }
					: { js: ONE_COLUMN, export: "ageStepI32" },
				columns: this.wide
					? [
							[P, "x"],
							[W, "v"]
						]
					: [[P, "x"]],
				minRows: this.few ? 1 << 20 : 0,
				query: this.query
			};
		} else config.backendHandle = 1;
		if (how === "backend") {
			ecs.attachBackend({
				setLayout() {},
				run: (_handle, dt) => {
					if (this.quiet) return;
					this.all.forEachArchetype((arch) => {
						const x = arch.getColumnRead(P, "x");
						for (let i = 0; i < arch.entityCount; i++) x[i] += dt;
					});
				}
			});
		}
		const runIf = { name: "open", evaluate: () => this.open };
		ecs.addSystems(lib.SCHEDULE.UPDATE, { system: ecs.registerSystem(config), runIf });
	}

	spawn({ w, q, off = false }, commands = null) {
		const { ecs, defs } = this;
		const { P, W, Q } = defs;
		const items = [P({ x: 0 }), ...(w ? [W({ v: 0 })] : []), ...(q ? [Q] : [])];
		const e = commands === null ? ecs.spawnBundle(...items) : commands.spawn(...items);
		if (off) (commands ?? ecs).disable(e);
		this.rows.push({ e, x: 0, w, q, off });
	}

	living() {
		return this.rows.filter(({ off }) => !off);
	}

	groupOf(e) {
		const { w, q } = this.rows.find((row) => row.e === e);
		return `${w ? "W" : ""}${q ? "Q" : ""}`;
	}

	ticks(query = this.all) {
		const { P } = this.defs;
		const found = new Map();
		query.forEachColumns((cols, count) => {
			const ticks = cols.ticksRead(P);
			for (let i = 0; i < count; i++) found.set(cols.arch.entityIds[i], ticks[i]);
			this.since = cols.since;
		});
		return found;
	}

	look() {
		const ticks = this.ticks();
		this.seen = [...ticks].filter(([, tick]) => tick > this.since).map(([e]) => e);
		// The first look at a disabled row finds its birth or its disable.
		this.dark = [];
		this.known = [];
		for (const [e, tick] of this.ticks(this.whole)) {
			const row = this.rows.find((one) => one.e === e);
			if (row?.off !== true) continue;
			if (row.dark !== undefined && row.dark !== tick) this.dark.push(e);
			if (row.dark !== undefined) this.known.push(row);
			row.dark = tick;
		}
		this.changed = new Set();
		this.all.changed(this.defs.P).forEachArchetype((arch) => {
			this.changed.add(this.groupOf(arch.entityIds[0]));
		});
		if (this.wrote === null) return;
		this.stats.saw(PASS.inner);
		const { row, tick } = this.wrote;
		if (ticks.get(row.e) < tick)
			differ("a tick that a pass lowered", `it is ${ticks.get(row.e)}, and it was ${tick}`);
	}

	/** One update, and what each reader must have. */
	frame({ open, writes, spawns, off }, workers = false) {
		const { ecs, defs, stats } = this;
		stats.ops++;
		this.spawns = [...spawns];
		if (off !== null && this.rows.length > 0) {
			const row = this.rows[off % this.rows.length];
			if (!row.off) ecs.disable(row.e);
			row.off = true;
			// A disable moves rows, and no rule says whether that is a change of the archetype.
			this.moved = true;
		}
		const wrote = new Set();
		for (const at of writes) {
			const row = this.living()[at % Math.max(1, this.living().length)];
			if (row === undefined) continue;
			ecs.setField(row.e, defs.P, "x", (row.x += 10));
			wrote.add(row);
		}
		for (const set of [this.told.P, this.told.W, this.groups]) set.clear();
		Object.assign(this, { open, bodies: 0, wrote: null });
		if (ecs.hasComponent(this.hub, defs.K)) ecs.removeComponent(this.hub, defs.K);
		ecs.update(1);
		const parallel = this.how === "parallel";
		const mine = this.living().filter(({ q, w }) => !(this.apart && q) && (w || !this.wide));
		const moves = !this.quiet || workers;
		if (open && moves) for (const row of mine) row.x++;
		this.note(open, workers);
		const passed = !open ? [] : parallel ? mine : this.living();
		const must = {
			P: new Set([...passed, ...wrote]),
			W: new Set(this.second ? passed.filter(({ w }) => w) : [])
		};
		const run = open ? this.runName(workers) : "an update without the pass";
		for (const name of ["P", "W"])
			this.same(`onSet of ${name} after ${run}`, this.told[name], must[name]);
		this.same(`the row ticks after ${run}`, new Set(this.seen), must.P);
		this.same(
			`the ticks of disabled rows after ${run}`,
			new Set(this.dark),
			new Set(open && !parallel ? this.known : [])
		);
		const groups = new Set([...must.P].map(({ e }) => this.groupOf(e)));
		for (const [reader, got] of [
			["onSet with archetype grain", this.groups],
			["changed()", this.changed]
		]) {
			const lost = [...groups].filter((group) => !got.has(group));
			stats.checks++;
			if (lost.length > 0) differ(`${reader} after ${run}`, `it missed the archetype P${lost[0]}`);
		}
		for (const row of this.living()) {
			const x = ecs.getField(row.e, defs.P, "x");
			if (x !== row.x) differ(`a value after ${run}`, `it is ${x}, want ${row.x}`);
			for (const { granularity, view } of this.views) {
				const shown = view.cell(row.e)()?.x;
				if (shown !== x)
					differ(
						`a view with ${granularity} grain after ${run}`,
						`it shows ${shown} for row ${this.rows.indexOf(row)}, want ${x}`
					);
			}
		}
	}

	runName(workers) {
		return (
			{ handle: "a pass with no backend", backend: "a pass of a backend" }[this.how] ??
			(workers ? "a pass on the workers" : "a pass with no pool")
		);
	}

	note(open, workers) {
		const { stats } = this;
		if (!open) stats.saw(PASS.shut);
		else if (this.how === "handle") stats.saw(PASS.handle);
		else if (this.how === "backend") stats.saw(PASS.backend);
		else if (!workers) stats.saw(this.bare ? PASS.bare : this.few ? PASS.few : PASS.alone);
		if (!open) return;
		if (this.quiet) stats.saw(PASS.quiet);
		if (this.second) stats.saw(PASS.second);
		if (this.apart && this.rows.some(({ q }) => q)) stats.saw(PASS.apart);
		if (this.rows.some(({ off }) => off)) stats.saw(PASS.off);
	}

	same(reader, got, want) {
		this.stats.checks++;
		const index = (e) => this.rows.findIndex((row) => row.e === e);
		const lost = [...want].filter(({ e }) => !got.has(e));
		if (lost.length > 0) differ(reader, `it missed row ${this.rows.indexOf(lost[0])}`);
		const ids = new Set([...want].map(({ e }) => e));
		const odd = [...got].find((e) => !ids.has(e));
		if (odd !== undefined) differ(`${reader}, with nothing written`, `it gave row ${index(odd)}`);
	}
}

const randomRow = (rand) => ({
	w: chance(rand, 0.5),
	q: chance(rand, 0.4),
	off: chance(rand, 0.2)
});

export const makePass = (hows) => (rand) => {
	const how = pick(rand, hows);
	const quiet = chance(rand, 0.3);
	return {
		how,
		quiet,
		few: chance(rand, 0.3),
		bare: how === "parallel" && chance(rand, 0.2),
		second: chance(rand, 0.5),
		apart: how === "parallel" && chance(rand, 0.4),
		inner: how === "handle" && !quiet && chance(rand, 0.3),
		start: times(1 + upTo(rand, 8), () => randomRow(rand)),
		frames: times(2 + upTo(rand, 4), () => ({
			open: chance(rand, 0.75),
			writes: times(upTo(rand, 3), () => upTo(rand, 8)),
			spawns: chance(rand, 0.3) ? [randomRow(rand)] : [],
			off: chance(rand, 0.2) ? upTo(rand, 8) : null
		}))
	};
};

/** The first update takes the births, so the readers start with no news. */
export const CALM = { open: false, writes: [], spawns: [], off: null };

const family = (hows, needs) =>
	plainFamily({
		salt: SALT,
		seeds: 100,
		make: makePass(hows),
		play: (lib, made, stats) => {
			const world = new PassWorld(lib, made, stats);
			world.ecs.startup();
			world.ecs.update(1);
			for (const frame of made.frames) world.frame(frame);
		},
		needs
	});

const { alone, bare, few, handle, backend, apart, inner, ...both } = PASS;
export const PASS_FAMILIES = {
	passes: family(["parallel"], [alone, bare, few, apart, ...Object.values(both)]),
	handles: family(["handle", "handle", "backend"], [handle, backend, inner, ...Object.values(both)])
};
