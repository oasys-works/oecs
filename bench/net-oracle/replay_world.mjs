/**
 * The world of the replay layer, for the recording and for the replay. It keeps its own notes:
 * what somebody queues and on which side, what each drain takes, and the state after each update.
 *
 * The simulation reads what it does from `plan`, by a number in the world. So a restore takes
 * the plan back too, and a second world does the same thing at the same place.
 */

export const DRAINS = {
	one: ["PRE_STARTUP", "PRE_UPDATE"],
	late: ["PRE_STARTUP", "PRE_UPDATE", "POST_UPDATE"],
	three: ["PRE_STARTUP", "PRE_UPDATE", "UPDATE", "POST_UPDATE"],
	last: ["PRE_STARTUP", "POST_UPDATE"],
	starts: ["PRE_STARTUP", "STARTUP", "POST_STARTUP", "PRE_UPDATE"]
};

/** Where the simulation queues a command or throws. */
export const SITES = {
	early: "a system before the first drain",
	fixed: "a fixed system",
	test: "a run condition",
	update: "a system",
	late: "a system after UPDATE",
	add: "an onAdd callback",
	set: "an onSet callback"
};

export const codeOf = (error) => error?.category ?? error?.code ?? error?.name;

export const DIVERGED = "REPLAY_DIVERGED";
export const BOOM = "the update throws";

export const text = (value) => (Object.is(value, -0) ? "-0" : `${value}`);
const row = (values) =>
	Object.keys(values)
		.sort()
		.map((name) => `${name}=${text(values[name])}`)
		.join(" ");

/** One command as a text, the same for a command that the oracle made and for one of a log. */
export function keyOf(c) {
	if (c.kind === "spawn") {
		return `spawn ${c.components.map(({ def, values }) => `${def.id}{${row(values)}}`).join(" ")}`;
	}
	const more = [c.def?.id, c.field, c.relation, c.target].filter((part) => part !== undefined);
	if ("value" in c) more.push(text(c.value));
	if (c.values !== undefined) more.push(`{${row(c.values)}}`);
	return [c.kind, c.eid, ...more].filter((part) => part !== undefined).join(" ");
}

export class ReplayWorld {
	constructor(lib, made, { recorder, effects = false } = {}) {
		Object.assign(this, { lib, made, runs: [], now: null, hashes: 0, mute: false });
		Object.assign(this, { pending: [], ring: [], drain: null, started: false });
		Object.assign(this, { mood: false, whim: 0, boom: null, startup: [], turn: 0 });
		const { deterministic } = made;
		const plugins = [lib.relations(), lib.events(), lib.snapshots()];
		if (!made.bare) plugins.push(lib.observers());
		if (made.solid) plugins.push(lib.solid());
		this.ecs = lib.ECS.create({
			memory: { maxBytes: 4 << 20 },
			deterministic,
			fixedTimestep: 0.02,
			onWarn: () => {},
			plugins
		});
		this.register();
		this.watchUpdates();
		this.build(recorder);
		if (effects && made.effects.length > 0) this.react();
	}

	register() {
		const { ecs, lib, made } = this;
		const number = made.deterministic ? "i32" : "f64";
		this.P = ecs.registerComponent({ x: "i32", y: number }, { name: "P" });
		this.Q = ecs.registerComponent({ v: number }, { name: "Q" });
		this.T = ecs.registerTag({ name: "T" });
		this.S = ecs.registerComponent({ v: number }, { name: "S", storage: "sparse" });
		this.Clock = ecs.registerComponent(
			{ n: "i32", f: "i32", e: "i32", r: "i32", c: "i32", q: "i32" },
			{ name: "Clock" }
		);
		this.one = ecs.relations.register({ onDeleteTarget: "clear" });
		this.many = ecs.relations.register({ exclusive: false, onDeleteTarget: "delete" });
		this.shapes = {
			P: (v) => ({ x: Math.trunc(v) || 0, y: v }),
			Q: (v) => ({ v }),
			T: () => ({}),
			S: (v) => ({ v })
		};
		this.Go = lib.signalKey("Go");
		ecs.events.registerSignal(this.Go);
		this.Wind = lib.resourceKey("Wind");
		ecs.resources.register(this.Wind, 0);
		const { stateHash } = ecs._store;
		ecs._store.stateHash = () => {
			if (!this.mute) this.hashes++;
			return stateHash.call(ecs._store);
		};
	}

	/** The startup and each update leave a note, also one that the replay starts. */
	watchUpdates() {
		const { ecs } = this;
		const update = ecs.update.bind(ecs);
		ecs.update = (dt) => {
			const run = { dt, drains: [], error: null, hash: null, dump: null };
			this.now = run;
			this.counted = false;
			let ran = true;
			this.turn++;
			try {
				update(dt);
			} catch (error) {
				run.error = error;
				ran = codeOf(error) !== "INVALID_DELTA_TIME";
				if (ran && codeOf(error) !== DIVERGED) this.settleDrain();
				throw error;
			} finally {
				this.now = null;
				if (ran) {
					this.runs.push(run);
					run.hash = this.hash();
					run.dump = this.dump();
				}
			}
		};
		const startup = ecs.startup.bind(ecs);
		ecs.startup = () => {
			startup();
			this.started = true;
			Object.assign(this, { startHash: this.hash(), startDump: this.dump() });
		};
		ecs.onRestore(() => (this.pending = []));
	}

	hash() {
		if (!this.made.deterministic) return null;
		this.mute = true;
		try {
			return this.ecs.snapshots.stateHash();
		} finally {
			this.mute = false;
		}
	}

	build(recorder) {
		const { ecs, lib, made, P, Q, Clock } = this;
		const S = lib.SCHEDULE;
		this.clock = ecs.spawn();
		ecs.addComponent(this.clock, Clock, { n: 0, f: 0, e: 0, r: 0, c: 0, q: 0 });
		const add = (phase, fn, runIf) => {
			const system = ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn });
			ecs.addSystems(
				S[phase],
				runIf === undefined ? system : { system, runIf: { name: "a test", evaluate: runIf } }
			);
		};
		const count = (ctx, field, by) =>
			ctx.setField(this.clock, Clock, field, ctx.getField(this.clock, Clock, field) + by);
		// The fixed steps run before PRE_UPDATE, so the first one of the two counts the update.
		const begin = (ctx) => {
			if (this.counted) return;
			this.counted = true;
			count(ctx, "n", 1);
			this.n = ctx.getField(this.clock, Clock, "n");
		};
		add("FIXED_UPDATE", begin);
		add("PRE_UPDATE", begin);
		add("PRE_UPDATE", () => this.at("early"));
		const phases = DRAINS[made.drains];
		for (const phase of phases) add(phase, () => this.beforeDrain());
		const ring = made.ring ? this.ringOf() : undefined;
		const schedules = phases.map((phase) => S[phase]);
		this.queue = lib.installHostCommands(ecs, { schedules, ring, recorder });
		for (const phase of phases) add(phase, () => this.afterDrain());

		add("STARTUP", (ctx) => {
			count(ctx, "r", ctx.getResource(this.Wind));
			for (const spec of made.starts) this.ask(spec, true);
		});
		add("FIXED_UPDATE", (ctx) => {
			count(ctx, "f", 1);
			this.at("fixed");
		});
		add(
			"UPDATE",
			() => {},
			() => {
				this.at("test");
				return true;
			}
		);
		add("UPDATE", (ctx) => {
			for (const id of this.ids(P)) {
				ctx.setField(id, P, "x", (ctx.getField(id, P, "x") * 2 + 1) % 1000);
			}
			changed.forEachArchetype(() => count(ctx, "q", 1));
			count(ctx, "e", ctx.readEvents(this.Go).length);
			count(ctx, "r", ctx.getResource(this.Wind));
			if (this.mood) this.ask({ kind: "spawn", with: ["P"], v: 77 }, true);
			this.at("update");
		});
		add("POST_UPDATE", () => {
			if (made.whims) this.ask({ kind: "set_field", on: "P", v: this.whim }, true);
			this.at("late");
		});
		// Nothing writes Q in each update, so these two see a restore, which reports each value.
		const changed = ecs.query(Q).changed(Q);
		const access = { exclusive: true };
		if (made.bare) return;
		ecs.observe(P, { access, onAdd: () => this.at("add") });
		ecs.observe(P, { access, granularity: "entity", onSet: () => this.at("set") });
		ecs.observe(Q, { access, granularity: "entity", onSet: (_id, ctx) => count(ctx, "c", 1) });
	}

	react() {
		const { ecs, lib, made } = this;
		const { createRoot, createEffect } = lib.reactive;
		createRoot(() => {
			const view = ecs.solid.singleton(this.Clock, this.clock, ["n"]);
			createEffect(() => {
				if (view.value.n === 0 || !this.started) return;
				for (const spec of made.effects[this.turn % made.effects.length]) {
					this.onEffect?.();
					this.ask(spec, false);
				}
			});
		});
	}

	// ── the simulation ──────────────────────────────────────────────────────
	at(site) {
		const { plan } = this.made;
		// A write of the host and the startup call the observers too.
		const inside = this.now !== null;
		const n = inside ? this.n : this.ecs.getField(this.clock, this.Clock, "n");
		const step = plan.length === 0 ? undefined : plan[(n + plan.length - 1) % plan.length][site];
		for (const spec of step?.queue ?? []) {
			this.onSim?.(site);
			this.ask(spec, true);
		}
		if (inside && (step?.throws || this.boom === site)) throw new Error(BOOM);
	}

	// ── the commands ────────────────────────────────────────────────────────
	ids(def) {
		const found = [];
		this.ecs.query(def).forEachEntity((id) => found.push(id));
		return found.sort((a, b) => a - b);
	}

	/** The entities that a command can name. */
	targets() {
		return this.everybody().filter((id) => id !== this.clock);
	}

	everybody() {
		const { _entityAllocator: all } = this.ecs._store;
		const found = [];
		for (let i = 0; i < all.highWater; i++) {
			if (all.generations[i] <= 0) continue;
			const id = this.lib.internal.createEntityId(i, all.generations[i]);
			if (this.ecs.isAlive(id)) found.push(id);
		}
		return found;
	}

	/** A command with the ids and the values of now. */
	resolve({ kind, who = 0, to = 0, on = "P", v = 0, with: parts = [] }, self) {
		const all = this.targets();
		if (kind === "spawn" || (all.length === 0 && self === undefined)) {
			const some = kind === "spawn" ? parts : ["P"];
			const components = some.map((name) => ({ def: this[name], values: this.shapes[name](v) }));
			return { kind: "spawn", components };
		}
		const eid = self ?? all[who % all.length];
		const def = this[on];
		switch (kind) {
			case "add_component":
				return { kind, eid, def, values: this.shapes[on](v) };
			case "remove_component":
				return { kind, eid, def };
			case "set_field": {
				const field = on === "P" ? "y" : "v";
				return {
					kind,
					eid,
					def: on === "T" ? this.P : def,
					field: on === "T" ? "y" : field,
					value: v
				};
			}
			case "add_relation":
			case "remove_relation":
				return {
					kind,
					eid,
					relation: this[on],
					target: all.length === 0 ? eid : all[to % all.length]
				};
			default:
				return { kind, eid };
		}
	}

	ask(spec, sim, self) {
		const c = this.resolve(spec, self);
		const item = { key: keyOf(c), sim };
		const { queue } = this;
		const codes = this.codes ?? [];
		if (c.kind === "spawn" && spec.next !== undefined) {
			const spawned = (id) => {
				this.onSpawned?.(sim);
				for (const more of spec.next) this.ask(more, sim, more.own ? id : undefined);
			};
			queue.spawn(c.components, spawned);
		} else if (spec.ring && codes.some(([kind, def]) => kind === c.kind && def === c.def)) {
			this.pushRing(c);
			this.ring.push(item);
			return;
		} else if (c.kind === "set_field") queue.setField(c.eid, c.def, c.field, c.value);
		else if (c.kind === "add_component") queue.add(c.eid, c.def, c.values);
		else if (c.kind === "despawn") queue.despawn(c.eid);
		else queue.push(c);
		this.pending.push(item);
	}

	codecs() {
		const { internal } = this.lib;
		const list = [];
		for (const [name, field] of [
			["P", "y"],
			["Q", "v"]
		]) {
			const def = this[name];
			list.push(["set_field", def, internal.ringSetFieldCodec(def, field)]);
			list.push(["remove_component", def, internal.ringRemoveComponentCodec(def)]);
		}
		list.push(["remove_component", this.T, internal.ringRemoveComponentCodec(this.T)]);
		list.push(["despawn", undefined, internal.ringDespawnCodec()]);
		list.push(["disable", undefined, internal.ringDisableCodec()]);
		list.push(["enable", undefined, internal.ringEnableCodec()]);
		return list;
	}

	ringOf() {
		const ring = new this.lib.internal.HostCommandDispatcher();
		this.codes = this.codecs();
		this.codes.forEach(([, , codec], i) => ring.onCommand(i + 1, codec));
		return ring;
	}

	pushRing(c) {
		const at = this.codes.findIndex(([kind, def]) => kind === c.kind && def === c.def);
		const { view, header } = this.ecs.columnStore;
		this.lib.ring.pushCommand(view, header.commandRingOff, at + 1, this.codes[at][2].encode(c));
	}

	beforeDrain() {
		this.drain = { queued: this.pending, items: [...this.pending, ...this.ring] };
		this.pending = [];
		this.ring = [];
		(this.now?.drains ?? this.startup).push(this.drain.items);
	}

	afterDrain() {
		this.drain = null;
	}

	/**
	 * After a drain that threw, the commands that it didn't apply wait for the next one. A replay
	 * pushes commands that this world has no note of, so there the recording says how many.
	 */
	settleDrain() {
		if (this.drain === null) return;
		const { queued, items } = this.drain;
		const left = this.queue.pendingCount - this.pending.length;
		const applied =
			this.appliedIn?.(this.runs.length, this.now.drains.length - 1) ?? queued.length - left;
		// An edit can put a flush in the log and wait itself.
		this.now.loose = queued.some(({ edit }) => edit);
		items.length = Math.min(items.length, applied);
		this.pending = [...queued.slice(applied), ...this.pending];
		this.drain = null;
	}

	// ── what no log holds ───────────────────────────────────────────────────
	direct(c) {
		const { ecs } = this;
		switch (c.kind) {
			case "spawn": {
				const id = ecs.spawn();
				for (const { def, values } of c.components) ecs.addComponent(id, def, values);
				return;
			}
			case "despawn":
				return void ecs.despawn(c.eid);
			case "add_component":
				return void ecs.addComponent(c.eid, c.def, c.values);
			case "remove_component":
				return void ecs.removeComponent(c.eid, c.def);
			case "set_field":
				if (ecs.tryGetField(c.eid, c.def, c.field) === undefined) return;
				return void ecs.setField(c.eid, c.def, c.field, c.value);
			case "disable":
				return void ecs.disable(c.eid);
			case "enable":
				return void ecs.enable(c.eid);
			case "add_relation":
				return void ecs.relations.add(c.eid, c.relation, c.target);
			default:
				return void ecs.relations.remove(c.eid, c.relation, c.target);
		}
	}

	restore(save) {
		this.ecs.snapshots.restore(save);
	}

	/** Do again what the host did before the update of `entry`. */
	redo(entry) {
		for (const { what, c, save } of entry.redo) {
			if (what === "direct") this.direct(c);
			else if (what === "emit") this.ecs.events.emit(this.Go);
			else this.restore(save);
		}
		this.setHost(entry);
	}

	/** The things of the host that the simulation reads. No save holds them. */
	setHost({ mood, whim, boom, wind }) {
		Object.assign(this, { mood, whim, boom });
		this.ecs.resources.set(this.Wind, wind);
	}

	start() {
		this.ecs.startup();
	}

	// ── the state ───────────────────────────────────────────────────────────
	dump() {
		const { ecs } = this;
		const lines = [];
		const defs = ["P", "Q", "T", "S", "Clock"];
		const names = {
			P: ["x", "y"],
			Q: ["v"],
			T: [],
			S: ["v"],
			Clock: ["n", "f", "e", "r", "c", "q"]
		};
		for (const id of this.everybody()) {
			const parts = [];
			for (const name of defs) {
				const def = this[name];
				if (!(name === "S" ? ecs.hasSparse(id, def) : ecs.hasComponent(id, def))) continue;
				const values = names[name].map((field) => text(ecs.tryGetField(id, def, field)));
				parts.push(`${name}(${values.join(",")})`);
			}
			for (const name of ["one", "many"]) {
				const links = ecs.relations.targetsOf(id, this[name]);
				if (links.length > 0) parts.push(`${name}->${[...links].sort((a, b) => a - b).join(",")}`);
			}
			if (ecs.isDisabled(id)) parts.push("disabled");
			lines.push(`${id}: ${parts.join(" ")}`);
		}
		lines.push(`free: ${ecs._store._entityAllocator.snapshotFreeIndices().join(",")}`);
		for (const name of ["P", "Q", "T"]) {
			const order = [];
			ecs.query(this[name]).forEachEntity((id) => order.push(id));
			lines.push(`the order of ${name}: ${order.join(",")}`);
		}
		return lines;
	}
}

/** The first line that is not the same in two states. */
export function firstOther(a, b) {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] !== b[i]) return `${a[i] ?? "nothing"}, and here ${b[i] ?? "nothing"}`;
	}
	return null;
}
