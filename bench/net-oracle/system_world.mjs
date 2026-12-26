/**
 * The world of the random systems: the engine and `system_model.mjs` side by side. Each call
 * that the engine makes goes to the model at once, and the model says whether it was due.
 *
 * The world keeps the first difference and goes on to the end of the call, because the engine
 * catches some errors itself.
 */
import { Difference, differ } from "./entities.mjs";
import { isAway, placeText, placedObject } from "./placed.mjs";
import { MOST_STEPS, STEP, Timetable, nameOf } from "./system_model.mjs";

const CYCLE = "CIRCULAR_SYSTEM_DEPENDENCY";
const UNKNOWN = "SYSTEM_NOT_REGISTERED";
const NEEDS_ONE = ["removes", "despawns", "transitions"];
export const SAW = {
	constraint: "a constraint that changed the order",
	set: "a constraint of a set",
	early: "a constraint with a system that came later",
	cycle: "a cycle",
	twoSteps: "an update with several fixed steps",
	noStep: "an update with no fixed step",
	extra: "a system in a phase of its own",
	closed: "a condition that held a system back",
	reopened: "a system that a condition stopped and started again",
	stopped: "a removal of a system that a condition had stopped",
	beat: "a condition that counts the updates",
	dropped: "a constraint with a system that nobody scheduled",
	gone: "a constraint with a system that was removed",
	reborn: "a config that was registered again after its system went",
	runIfList: "a runIf list that the caller changed later",
	setList: "a set list that the caller changed later",
	sideList: "an ordering that the caller changed later",
	configList: "the lists of a set that the caller changed later",
	backend: "a system whose backendHandle is not an own property",
	parallel: "a config with a parallel that is refused",
	member: "a system whose fn is not an own property",
	hook: "a hook that is not an own property",
	list: "an access list that is not an own property",
	refused: "a read that no list declares",
	self: "a system that removed itself",
	behind: "a running system that removed one before it",
	ahead: "a running system that removed one of another phase",
	due: "a running system that removed one that its phase still had to run",
	asked: "a condition that removed a system",
	end: "a dispose of the world while its phase still had systems to run",
	came: "a system that a running system added to a later phase",
	joined: "a system that came while its phase ran",
	added: "an onAdded that removed a system",
	greeted: "an onAdded after startup()",
	held: "an onAdded of a system that a condition holds back",
	missed: "a system that went before its onAdded",
	again: "an onRemoved that removed its own system",
	other: "an onRemoved that removed another system",
	ended: "a world that ended with hooks to run",
	brokenDispose: "a dispose hook that threw when the world ended",
	brokenRemoved: "an onRemoved that threw when the world ended",
	brokenCloser: "a hook of a plugin that threw when the world ended",
	several: "several hooks that threw in one dispose()",
	after: "a hook that ran after one that threw",
	brokenInside: "a hook that threw in a dispose() from inside a phase",
	loose: "a phase that ended with the error of its dispose()",
	brokenRemoval: "an onRemoved that threw in removeSystem"
};

export class SystemWorld {
	constructor(lib, { world, script }, stats) {
		Object.assign(this, { lib, stats, script, spec: world });
		this.table = new Timetable(world);
		this.wrong = null;
		this.stage = null;
		this.frames = 0;
		this.warnings = [];
		this.faults = [];
		this.ending = null;
		this.loose = null;
		this.told = new Set();
		this.handles = new Map();
		this.configs = new Map();
		this.counts = new Map();
		this.victims = new Map();
		this.ecs = lib.ECS.create({
			memory: { maxBytes: 4 << 20 },
			fixedTimestep: STEP,
			maxFixedSteps: MOST_STEPS,
			onWarn: (message) => void this.warnings.push(message),
			plugins: world.uses ? [lib.relations(), lib.workers()] : world.closers.map(this.closer, this)
		});
		this.never = { name: "never", evaluate: () => false };
		if (world.lists) {
			this.shut = lib.systemSet("shut");
			this.ecs.configureSet(this.shut, { runIf: this.never });
		}
		if (world.uses) {
			const run = (holder, dt) => this.ran(holder.key, null, dt, undefined);
			this.ecs.attachBackend({ setLayout() {}, run });
		}
		this.phases = { ...lib.SCHEDULE };
		for (const { name, loop, before, after } of world.phases) {
			const [b, a] = [before, after].map((names) => names.map((n) => this.phases[n]));
			this.phases[name] = this.ecs.addPhase(name, { loop, before: b, after: a });
		}
		this.sets = Array.from({ length: world.sets }, (_, i) => lib.systemSet(`set${i}`));
		this.mode = lib.resourceKey("mode");
		this.ecs.resources.register(this.mode, 0);
		if (world.uses) this.furnish();
	}

	/** A plugin with a hook for the end of the world. */
	closer(throws, i) {
		const name = `plugin${i}`;
		const install = (host) => {
			host.onDispose(() => {
				this.ending?.push(name);
				if (throws) this.raise(name);
			});
			return {};
		};
		return { name, install };
	}

	raise(who) {
		const error = new Error(`${who} threw`);
		this.faults.push(error);
		throw error;
	}

	/** What the caller of `call` gets: the error of a hook, or the code of the engine. `first` is
	 * the first error of a hook in there. */
	outcome(call) {
		const from = this.faults.length;
		let error = null;
		try {
			call();
		} catch (err) {
			error = err;
		}
		const first = this.faults[from] ?? null;
		if (error !== null && error.category === undefined && !this.faults.includes(error)) throw error;
		const what = error === null ? "nothing" : (error.category ?? `"${error.message}"`);
		return { error, first, what };
	}

	/** What the access lists name. */
	furnish() {
		const { ecs, lib } = this;
		const component = (name) => ecs.registerComponent({ x: "i32" }, { name });
		const [P, Q, R] = ["P", "Q", "R"].map(component);
		const [seen, set] = ["seen", "set"].map((name) => lib.resourceKey(name));
		ecs.resources.register(seen, 7);
		ecs.resources.register(set, 0);
		const relation = () => ecs.relations.register({ exclusive: true, onDeleteTarget: "clear" });
		const [Near, Far] = [relation(), relation()];
		const e = ecs.spawnBundle(P({ x: 5 }), Q({ x: 6 }), R({ x: 8 }));
		const t = ecs.spawn();
		ecs.relations.add(e, Near, t);
		this.stuff = { P, Q, R, seen, set, Near, Far, e, t, n: 0 };
	}

	fail(kind, message) {
		this.wrong ??= new Difference(kind, message);
	}

	/** The error code of a call, or null. */
	codeOf(call) {
		try {
			call();
			return null;
		} catch (err) {
			if (err.category === undefined) throw err;
			return err.category;
		}
	}

	who(key, member = "fn") {
		const system = this.table.systems.get(key);
		const body = member === "fn" && system?.how === "backend" ? "backendHandle" : member;
		const text = placeText(system?.places, body);
		const later = system?.later ? "whose lists the caller changed after addSystems" : "";
		const facts = [text, later].filter((fact) => fact !== "").join(" and ");
		return facts === "" ? nameOf(key) : `${nameOf(key)}, ${facts},`;
	}

	where() {
		return this.stage === "update" ? `update ${this.frames}` : (this.stage ?? "no frame");
	}

	// ── a config ────────────────────────────────────────────────────────────
	listOf(use) {
		const { P, Q, seen, set, Near, Far } = this.stuff ?? {};
		const lists = {
			reads: [P],
			writes: [Q],
			spawns: [[P]],
			removes: [P],
			transitions: [{ whenHas: [P], add: [Q] }],
			resourceReads: [seen],
			resourceWrites: [set],
			relationReads: [Near],
			relationWrites: [Far]
		};
		return lists[use] ?? true;
	}

	/** The config of a system. `holder` says whose object it is, and a config that is registered
	 * again gets a new owner. */
	build({ key, places, uses, hooks, how, wrong }) {
		const world = this;
		const holder = { key };
		const members = { name: nameOf(key) };
		for (const use of new Set(["reads", "writes", ...uses])) {
			members[use] = uses.includes(use) ? this.listOf(use) : [];
		}
		if (how === "backend") members.backendHandle = holder;
		else {
			members.fn = function (ctx, dt) {
				world.ran(holder.key, ctx, dt, this);
			};
		}
		for (const hook of hooks) {
			members[hook] = function (ctx) {
				world.hook(holder.key, hook, this, ctx);
			};
		}
		if (wrong) members.parallel = {};
		const config = placedObject(places, members, (member) => {
			const text = `the getter ${member} of ${nameOf(holder.key)} ran with another this`;
			this.fail("the this of a getter", text);
		});
		return { config, holder, name: nameOf(key) };
	}

	/** A `parallel` with no query is refused, wherever the config holds it. */
	refuse(op) {
		const code = this.codeOf(() => this.ecs.registerSystem(this.build(op).config));
		this.stats.saw(SAW.parallel);
		if (code === "PARALLEL_ACCESS") return;
		const text = placeText(op.places, "parallel") || "whose parallel is an own property";
		this.fail(
			"parallel",
			`a config ${text} has a parallel with no query, and it ${code ?? "worked"}`
		);
	}

	register(op) {
		const { key, how } = op;
		const { ecs, table, stats } = this;
		if (this.handles.has(key)) return;
		const old = table.systems.get(op.from);
		if (op.wrong) this.refuse(op);
		// Two living systems never share one object, so a call always has one owner.
		const again = old?.held === false && this.configs.get(op.from)?.holder.key === op.from;
		const { places, hooks, uses } = again ? old : op;
		const facts = { how: again ? old.how : how, places, hooks, uses, acts: again ? {} : op.acts };
		facts.breaks = (op.breaks ?? []).filter((hook) => hooks.includes(hook));
		table.register(key, facts);
		this.counts.set(key, { onAdded: 0, onRemoved: 0, dispose: 0 });
		const fn = (ctx, dt) => this.ran(key, ctx, dt, undefined);
		let handle;
		if (how === "function") handle = ecs.registerSystem(fn);
		else if (how === "builder") {
			handle = ecs.registerSystem(
				(q, ctx, dt) => fn(ctx, dt),
				(qb) => qb.and()
			);
		} else {
			const made = again ? this.configs.get(op.from) : this.build({ ...op, wrong: false });
			made.holder.key = key;
			this.configs.set(key, made);
			if (again) stats.saw(SAW.reborn);
			const code = this.codeOf(() => (handle = ecs.registerSystem(made.config)));
			if (code !== null) {
				const member = how === "backend" ? "backendHandle" : "fn";
				const text = `registerSystem refused ${this.who(key, member)} with ${code}`;
				this.fail("a config that is refused", text);
				return;
			}
		}
		this.handles.set(key, handle);
		const away = (member) => isAway(places, member);
		if (how === "backend" && away("backendHandle")) stats.saw(SAW.backend);
		if (away("fn")) stats.saw(SAW.member);
		if (hooks.some(away)) stats.saw(SAW.hook);
		if (uses.some(away)) stats.saw(SAW.list);
	}

	// ── the schedule ────────────────────────────────────────────────────────
	/** Only a system that is registered can be a target. */
	targets(list) {
		return list.filter((t) => typeof t !== "number" || this.handles.has(t));
	}

	handlesOf(list) {
		return list.map((t) => (typeof t === "number" ? this.handles.get(t) : this.sets[t.set]));
	}

	condition(gate) {
		const { lib } = this;
		if (gate.kind === "resource") return lib.runIfResourceEq(this.mode, gate.value);
		if (gate.kind === "every") return lib.runEveryNTicks(gate.n, gate.offset);
		if (gate.kind === "flag") {
			return { name: `flag${gate.flag}`, evaluate: () => this.table.flags[gate.flag] };
		}
		if (gate.kind === "remover") return this.remover(gate);
		const of = gate.of.map((g) => this.condition(g));
		if (gate.kind === "not") return lib.runIfNot(of[0]);
		return gate.kind === "all" ? lib.runIfAll(...of) : lib.runIfAny(...of);
	}

	/** A condition that removes a system the first time that it is read, and says yes. */
	remover({ key }) {
		let done = false;
		const evaluate = () => {
			if (done) return true;
			done = true;
			this.asking = true;
			this.perform({ op: "remove", key });
			this.asking = false;
			return true;
		};
		return { name: `removes ${nameOf(key)}`, evaluate };
	}

	/** Whether a set has a constraint with a system that is in it. The world throws a cycle for
	 * that, and the docs do not say what it means. */
	names(set, key) {
		const { before, after } = this.table.sets[set];
		return before.includes(key) || after.includes(key);
	}

	/** Change the lists that a call got. It must change nothing in the world. */
	spoil(how, lists, saw) {
		for (const [list, more] of lists) {
			if (list === undefined) continue;
			if (how === "more") list.push(more);
			else list.length = 0;
			this.stats.saw(saw);
		}
	}

	spoilEntry(item, how) {
		const { ordering = {}, runIf, set } = item;
		this.spoil(how, [[runIf, this.never]], SAW.runIfList);
		this.spoil(how, [[set, this.shut]], SAW.setList);
		this.spoil("less", [[ordering.before], [ordering.after]], SAW.sideList);
	}

	entry({ key, as, before, after, sets, gates, later }) {
		const handle = this.handles.get(key);
		if (later !== undefined) {
			return {
				system: handle,
				ordering: { before: this.handlesOf(before), after: this.handlesOf(after) },
				runIf: gates.map((gate) => this.condition(gate)),
				set: sets.map((i) => this.sets[i])
			};
		}
		if (before.length + after.length + sets.length + gates.length === 0 && as === "handle") {
			return handle;
		}
		const item = { system: handle };
		if (before.length + after.length > 0) {
			item.ordering = { before: this.handlesOf(before), after: this.handlesOf(after) };
		}
		// One condition and one set can go in with no array.
		const alone = (list) => (list.length === 1 ? list[0] : list);
		if (gates.length > 0) item.runIf = alone(gates.map((gate) => this.condition(gate)));
		if (sets.length > 0) item.set = alone(sets.map((i) => this.sets[i]));
		return item;
	}

	add({ phase, entries }) {
		const { table, stats } = this;
		// Whether the phase that is about to start takes the system is open.
		if (table.greeting(phase) && table.runs.some((run) => run.phase === phase)) return;
		const fine = entries.filter(({ key }) => {
			const system = table.systems.get(key);
			return this.handles.has(key) && system.held && system.phase === null;
		});
		if (fine.length === 0) return;
		for (const entry of fine) {
			entry.sets = entry.sets.filter((set) => !this.names(set, entry.key));
			for (const side of ["before", "after"]) entry[side] = this.targets(entry[side]);
			for (const t of [...entry.before, ...entry.after]) {
				const other = table.systems.get(t);
				if (other?.phase === null) stats.saw(other.held ? SAW.early : SAW.gone);
			}
		}
		const what = `addSystems(${phase}, ${fine.map(({ key }) => nameOf(key)).join(", ")})`;
		const items = fine.map((entry) => this.entry(entry));
		const code = this.codeOf(() => this.ecs.addSystems(this.phases[phase], ...items));
		if (code !== null) this.fail("addSystems", `${what} threw ${code}, want no error`);
		fine.forEach(({ later }, i) => {
			if (later !== undefined) this.spoilEntry(items[i], later);
		});
		if (table.run?.phase === phase) stats.saw(SAW.joined);
		else if (table.runs.some((run) => run.phase === phase)) stats.saw(SAW.came);
		for (const entry of fine) {
			table.place(entry.key, phase, entry);
			Object.assign(table.systems.get(entry.key), { from: this.frames + 1, later: entry.later });
		}
		if (table.loopOf[phase] !== undefined && phase.startsWith("extra")) stats.saw(SAW.extra);
	}

	set({ set, before, after, gates, later }) {
		const outside = (t) => !this.table.systems.get(t)?.sets.includes(set);
		const [b, a] = [before, after].map((list) => this.targets(list).filter(outside));
		const config = {};
		if (b.length > 0) config.before = this.handlesOf(b);
		if (a.length > 0) config.after = this.handlesOf(a);
		if (gates.length > 0) config.runIf = gates.map((gate) => this.condition(gate));
		this.ecs.configureSet(this.sets[set], config);
		if (later !== undefined) {
			const lists = [[config.runIf, this.never]];
			this.spoil(later, lists, SAW.configList);
			this.spoil("less", [[config.before], [config.after]], SAW.configList);
		}
		const model = this.table.sets[set];
		model.before.push(...b);
		model.after.push(...a);
		model.gates.push(...gates);
	}

	remove({ key, again = false }) {
		const { table } = this;
		const system = table.systems.get(key);
		if (system === undefined || !this.handles.has(key) || (!system.held && !again)) return;
		if (table.isDue(key) && this.spec.later !== true) return;
		if (this.started && table.waits(key)) this.stats.saw(SAW.missed);
		this.noteRemoval(key, system, again);
		if (!again) table.remove(key);
		system.goneBy = this.asking ? "a condition removed it" : "removeSystem";
		const call = () => this.ecs.removeSystem(this.handles.get(key));
		const { error, first, what } = this.outcome(call);
		if (first !== null) this.checkRemoval(key, error === first, what, call);
		const code = first === null ? (error?.category ?? null) : null;
		// The hook of a system that goes can name the system again. Both answers are fine.
		if (code !== null && !(again && code === UNKNOWN)) {
			this.fail("removeSystem", `removeSystem(${nameOf(key)}) threw ${code}, want no error`);
		}
		const { onRemoved } = this.counts.get(key);
		if (system.hooks.includes("onRemoved") && onRemoved !== 1) {
			const text = `onRemoved of ${this.who(key, "onRemoved")} ran ${onRemoved} times in removeSystem, want 1`;
			this.fail("onRemoved", text);
		}
	}

	/** A system whose `onRemoved` throws is gone, and the caller gets the error. */
	checkRemoval(key, right, what, call) {
		this.stats.saw(SAW.brokenRemoval);
		const name = `removeSystem(${nameOf(key)})`;
		if (!right) this.fail("removeSystem", `onRemoved threw, and ${name} threw ${what}`);
		const code = this.codeOf(call);
		const want = this.stats.dev ? UNKNOWN : null;
		if (code === want) return;
		const text = `a second ${name}, after the first one threw, threw ${code}, want ${want}`;
		this.fail("removeSystem", text);
	}

	noteRemoval(key, system, again) {
		const { table, stats } = this;
		if (system.stopped) stats.saw(SAW.stopped);
		if (this.asking) {
			stats.saw(SAW.asked);
			return;
		}
		if (again) stats.saw(SAW.again);
		else if (this.hooking) stats.saw(this.hooking === "onAdded" ? SAW.added : SAW.other);
		else if (this.stage === null) return;
		else if (key === this.running) stats.saw(SAW.self);
		else if (table.isDue(key)) stats.saw(SAW.due);
		else if (table.run?.phase === system.phase) stats.saw(SAW.behind);
		else if (system.phase !== null) stats.saw(SAW.ahead);
	}

	/** The caller disposes the world from inside a system. `loose` lets the error out of it. */
	end({ loose = false }) {
		const { table, stats } = this;
		if (this.running === undefined || this.over) return;
		const held = [...table.systems.values()].filter((s) => s.held);
		if (held.some(({ key }) => key !== this.running && table.isDue(key))) stats.saw(SAW.end);
		const error = this.dispose(held);
		for (const system of held) {
			table.remove(system.key);
			system.goneBy = "ecs.dispose()";
		}
		this.over = true;
		if (error === null) return;
		stats.saw(SAW.brokenInside);
		if (!loose) return;
		stats.saw(SAW.loose);
		this.loose = error;
		throw error;
	}

	flag({ flag, open }) {
		this.table.flags[flag] = open;
	}

	resource({ value }) {
		this.ecs.resources.set(this.mode, value);
		this.table.resource = value;
	}

	// ── what the engine calls ───────────────────────────────────────────────
	checkThis(key, member, self) {
		// A family with plain configs leaves this to the ones that are about configs.
		if (!this.spec.uses || self === this.configs.get(key).config) return;
		const text = `${member} of ${this.who(key, member)} ran with ${showThis(self)} as this, want its config`;
		this.fail(`the this of ${member}`, text);
	}

	hook(key, hook, self, ctx) {
		const count = ++this.counts.get(key)[hook];
		const system = this.table.systems.get(key);
		const who = `${hook} of ${this.who(key, hook)}`;
		this.ending?.push(`${hook} of ${nameOf(key)}`);
		if (count > 1) this.fail(`${hook} that ran again`, `${who} ran ${count} times, want 1`);
		this.checkThis(key, hook, self);
		if (hook === "onAdded") {
			const moment = "the moment of onAdded";
			if (!system.held) this.fail(moment, `${who} ran after removeSystem`);
			else if (!this.table.greet(key)) {
				const text = "neither at the head of startup() nor right before its phase";
				this.fail(moment, `${who} ran in ${this.where()}, ${text}`);
			}
			if (this.stage === "update") {
				this.stats.saw(SAW.greeted);
				if (this.table.closed(system) !== undefined) this.stats.saw(SAW.held);
			}
			if (ctx === undefined) this.fail("the context of onAdded", `${who} got no context`);
		}
		const outer = this.hooking;
		this.hooking = hook;
		if (count === 1) for (const op of system.acts[hook] ?? []) this.perform(op);
		this.hooking = outer;
		if (system.breaks.includes(hook)) this.raise(`${hook} of ${nameOf(key)}`);
	}

	ran(key, ctx, dt, self) {
		const { table, stats } = this;
		const system = table.systems.get(key);
		const who = this.who(key);
		if (system.how === "config") this.checkThis(key, "fn", self);
		if (system.phase !== null && table.waits(key)) {
			this.fail("onAdded", `${who} ran in ${this.where()} before its onAdded`);
			return;
		}
		if (table.joins(key)) {
			table.arrange();
			table.late.delete(key);
			system.runs++;
		} else {
			const due = table.next();
			if (due?.greet) {
				this.fail("onAdded", `${who} ran before onAdded of ${this.who(due.key, "onAdded")}`);
				return;
			}
			if (due === null || due.key !== key) {
				this.fail(...this.explain(key, due));
				return;
			}
			this.noteOrder(system);
			table.took(key);
			const { phase, dt: want } = table.run;
			if (dt !== want) this.fail("the delta time", `${who} got dt ${dt} in ${phase}, want ${want}`);
		}
		if (system.stopped) stats.saw(SAW.reopened);
		system.stopped = false;
		if (system.uses.length > 0 && ctx !== null) this.use(system, ctx);
		const outer = this.running;
		this.running = key;
		for (const op of system.acts[system.runs] ?? []) this.perform(op);
		this.running = outer;
		if (system.gates.some((g) => g.kind === "every" && g.n > 1)) stats.saw(SAW.beat);
	}

	/** Why the engine must not have run `key` now. */
	explain(key, due) {
		const { run, stuck, systems } = this.table;
		const system = systems.get(key);
		const who = `${system.later ? this.who(key) : nameOf(key)} ran`;
		const at = `in ${this.where()}`;
		if (stuck !== null) return ["a cycle", `${who} ${at}, and ${stuck.phase} has a cycle`];
		if (!system.held) return ["a removed system", `${who} ${at} after ${system.goneBy}`];
		if (system.phase === null)
			return ["an unscheduled system", `${who} ${at}, and nobody added it`];
		const want = due === null ? "nothing more" : `${this.who(due.key)} in ${run.phase}`;
		if (run === null || system.phase !== run.phase) {
			return ["the phases", `${who} ${at} as a system of ${system.phase}, want ${want}`];
		}
		if (run.ran.includes(key)) {
			return ["a second run", `${who} two times in one ${run.phase} ${at}, want ${want}`];
		}
		const closed = this.table.closed(system);
		if (closed !== undefined) {
			return ["a run condition", `${who} ${at}, and its condition ${showGate(closed)} says no`];
		}
		// A system that its condition holds back now breaks no constraint.
		const waits = (a) => run.order.includes(a) && this.table.closed(systems.get(a)) === undefined;
		const first = run.pairs.find(([a, b]) => b === key && waits(a));
		if (first !== undefined) {
			return ["a constraint", `${who} before ${nameOf(first[0])} in ${run.phase}, and ${first[2]}`];
		}
		return ["the order", `${who} in ${run.phase}, want ${want}, which comes first`];
	}

	noteOrder({ at }) {
		const { table, stats } = this;
		const { pairs, order } = table.run;
		if (!order.some((k) => table.systems.get(k).at < at)) return;
		stats.saw(SAW.constraint);
		if (pairs.some(([, , why]) => why.startsWith("set"))) stats.saw(SAW.set);
	}

	// ── the access lists ────────────────────────────────────────────────────
	/** One call for each list. It must work, and a call that no list allows must not. */
	use({ key, uses }, ctx) {
		const { P, Q, R, seen, set, Near, Far, e, t } = this.stuff;
		const n = ++this.stuff.n;
		const victims = this.victims.get(key) ?? [];
		const calls = {
			reads: () => ctx.getField(e, P, "x") === 5,
			writes: () => {
				ctx.setField(e, Q, "x", n);
				return ctx.getField(e, Q, "x") === n;
			},
			spawns: () => ctx.isAlive(ctx.commands.spawn(P({ x: n }))),
			removes: (v) => ctx.commands.remove(v, P) !== undefined,
			despawns: (v) => ctx.commands.despawn(v) !== undefined,
			transitions: (v) => ctx.commands.add(v, Q({ x: n })) !== undefined,
			resourceReads: () => ctx.getResource(seen) === 7,
			resourceWrites: () => {
				ctx.setResource(set, n);
				return ctx.getResource(set) === n;
			},
			relationReads: () => ctx.targetOf(e, Near) === t,
			relationWrites: () => {
				ctx.addRelation(e, Far, t);
				return ctx.targetOf(e, Far) === t;
			},
			exclusive: () => ctx.getField(e, R, "x") === 8
		};
		for (const use of uses) {
			const victim = NEEDS_ONE.includes(use) ? victims.pop() : undefined;
			if (NEEDS_ONE.includes(use) && victim === undefined) continue;
			let answer = null;
			const code = this.codeOf(() => (answer = calls[use](victim)));
			if (answer === true) continue;
			const got = code === null ? "gave a wrong value" : `threw ${code}`;
			const text = `the config of ${this.who(key, use)} declares it, and a call that needs it ${got}`;
			this.fail(`the list ${use}`, text);
		}
		if (!this.stats.dev || uses.includes("exclusive")) return;
		this.stats.saw(SAW.refused);
		if (this.codeOf(() => ctx.getField(e, R, "x")) === null) {
			this.fail("an undeclared read", `${nameOf(key)} read a component that it does not declare`);
		}
	}

	/** Entities that the systems with a list for them can change or destroy. */
	arm() {
		if (this.stuff === undefined) return;
		const { P } = this.stuff;
		for (const { key, held, uses } of this.table.systems.values()) {
			const n = held ? uses.filter((use) => NEEDS_ONE.includes(use)).length : 0;
			const list = Array.from({ length: n }, (_, x) => this.ecs.spawnBundle(P({ x })));
			this.victims.set(key, list);
		}
	}

	// ── a frame ─────────────────────────────────────────────────────────────
	/** Whether the call ran everything that was due, and ended with no error. */
	drive(call) {
		const { table, stats } = this;
		const { error } = this.outcome(call);
		if (this.wrong !== null) return false;
		if (error !== this.loose && this.loose !== null) {
			const text = `a system threw the error of ecs.dispose(), and ${this.where()} did not`;
			this.fail("the end of a frame", text);
		}
		if (this.loose !== null) return false;
		const code = error?.category ?? null;
		const due = table.next();
		if (due?.greet) {
			const text = `${this.who(due.key, "onAdded")} did not run in ${this.where()}`;
			this.fail("onAdded", `onAdded of ${text}, and its phase did`);
			return false;
		}
		if (due !== null) {
			const what = code === null ? "" : `, and the call threw ${code}`;
			const text = `${this.who(due.key)} did not run in ${table.run.phase} of ${this.where()}${what}`;
			this.fail("a system that did not run", text);
			return false;
		}
		const want = table.stuck === null ? null : CYCLE;
		if (want !== null) stats.saw(SAW.cycle);
		if (code !== want) {
			const got = code === null ? "worked" : `threw ${code}`;
			this.fail("the end of a frame", `${this.where()} ${got}, want ${want ?? "no error"}`);
		}
		return want === null;
	}

	startup() {
		if (this.started) return;
		const { table } = this;
		this.stage = "startup";
		table.beginStartup();
		this.drive(() => this.ecs.startup());
		this.stage = null;
		table.begin([]);
		this.started = true;
	}

	frame({ dt }) {
		const { table, stats, ecs } = this;
		this.startup();
		if (this.wrong !== null || this.over) return;
		this.arm();
		this.frames++;
		this.stage = "update";
		const fixed = [...table.systems.values()].some((s) => table.loopOf[s.phase] === "fixed");
		table.beginUpdate(dt);
		const steps = table.runs.filter(({ phase }) => phase === "FIXED_UPDATE").length;
		if (fixed && steps > 1) stats.saw(SAW.twoSteps);
		if (fixed && steps === 0) stats.saw(SAW.noStep);
		for (const s of table.systems.values()) {
			if (s.phase === null || table.closed(s) === undefined) continue;
			stats.saw(SAW.closed);
			if (s.runs > 0) s.stopped = true;
		}
		const done = this.drive(() => ecs.update(dt));
		const { stuck } = table;
		this.stage = null;
		table.begin([]);
		if (this.wrong !== null || this.loose !== null) return;
		const alpha = table.owed / STEP;
		if (ecs.fixedAlpha !== alpha) {
			this.fail("fixedAlpha", `fixedAlpha is ${ecs.fixedAlpha} after dt ${dt}, want ${alpha}`);
		}
		if (done) {
			table.tick++;
			this.checkWarnings();
		} else for (const key of stuck.keys.slice(1)) this.remove({ key });
	}

	/** Development names each constraint with a system that nobody added. Production is quiet. */
	checkWarnings() {
		const { table, stats } = this;
		const plain = (s) => s.how === "config" && this.configs.get(s.key).name === nameOf(s.key);
		for (const message of this.warnings.splice(0)) {
			if (!stats.dev) this.fail("a warning", `production warned: ${message}`);
			this.told.add((message.match(/\bs\d+\b/g) ?? []).slice(0, 2).join(" "));
		}
		if (!stats.dev) return;
		for (const s of table.systems.values()) {
			if (table.loopOf[s.phase] !== "update" || s.from > this.frames || !plain(s)) continue;
			for (const { before, after } of [s, ...s.sets.map((i) => table.sets[i])]) {
				for (const t of [...before, ...after]) {
					const other = table.systems.get(t);
					if (other === undefined || other === s || !other.held || !plain(other)) continue;
					if (other.phase !== null) continue;
					stats.saw(SAW.dropped);
					if (this.told.has(`${nameOf(s.key)} ${nameOf(t)}`)) continue;
					const text = `${nameOf(s.key)} has a constraint with ${nameOf(t)}, which nobody added, and no warning names it`;
					this.fail("the warning of a constraint", text);
				}
			}
		}
	}

	perform(op) {
		if (this.wrong !== null || this.over) return;
		this[op.op](op);
		this.stats.ops++;
	}

	look() {
		if (this.wrong !== null) throw this.wrong;
		this.stats.checks++;
		const count = [...this.table.systems.values()].filter(({ held }) => held).length;
		if (this.ecs.systemCount !== count) {
			differ("systemCount", `systemCount is ${this.ecs.systemCount}, want ${count}`);
		}
	}

	/** End the world, and give the error that the caller got. */
	dispose(held) {
		const { ecs, stats } = this;
		const plugins = this.over ? [] : this.spec.closers.map((_, i) => `plugin${i}`);
		const hooksOf = ({ key, hooks }) =>
			["dispose", "onRemoved"]
				.filter((hook) => hooks.includes(hook))
				.map((hook) => `${hook} of ${nameOf(key)}`);
		const want = [...plugins, ...held.flatMap(hooksOf)];
		const from = this.faults.length;
		this.ending = [];
		const { error, first, what } = this.outcome(() => ecs.dispose());
		const ran = this.ending;
		const names = this.faults.slice(from).map(({ message }) => message);
		if (this.spec.closers.length > 0) {
			if (String(ran) !== String(want)) {
				const after = first === null ? "" : `, after ${names.join(" and ")}`;
				const text = `ecs.dispose() ran [${ran.join(", ")}]${after}, want [${want.join(", ")}]`;
				this.fail("the hooks of a dispose()", text);
			}
			if (error !== first) {
				const text = `${names.join(" and ") || "nothing threw"}, and ecs.dispose() threw ${what}`;
				this.fail("the error of a dispose()", text);
			}
			this.checkOver();
		}
		for (const name of names) {
			if (name.startsWith("dispose")) stats.saw(SAW.brokenDispose);
			else stats.saw(name.startsWith("onRemoved") ? SAW.brokenRemoved : SAW.brokenCloser);
		}
		if (names.length > 1) stats.saw(SAW.several);
		if (first !== null && !first.message.startsWith(ran.at(-1))) stats.saw(SAW.after);
		for (const { key, hooks, held: still } of held) {
			for (const hook of ["dispose", "onRemoved"]) {
				const count = this.counts.get(key)[hook];
				if (!still || !hooks.includes(hook) || count === 1) continue;
				const text = `${hook} of ${this.who(key, hook)} ran ${count} times in ecs.dispose(), want 1`;
				this.fail(hook, text);
			}
		}
		return error;
	}

	/** A second `dispose()` does nothing, and no system runs any more. */
	checkOver() {
		const { ecs, stats } = this;
		this.ending = [];
		const { what } = this.outcome(() => ecs.dispose());
		if (what !== "nothing" || this.ending.length > 0) {
			const text = `a second ecs.dispose() ran [${this.ending.join(", ")}] and threw ${what}`;
			this.fail("a second dispose()", text);
		}
		this.ending = null;
		if (this.running !== undefined) return;
		const code = this.codeOf(() => ecs.update(STEP));
		if (stats.dev && code !== "WORLD_DISPOSED") {
			const text = `an update after ecs.dispose() ${code === null ? "worked" : `threw ${code}`}`;
			this.fail("a disposed world", `${text}, want WORLD_DISPOSED`);
		}
	}

	close() {
		const held = [...this.table.systems.values()].filter((s) => s.held);
		if (held.some(({ hooks }) => hooks.length > 0)) this.stats.saw(SAW.ended);
		this.stage = "dispose()";
		this.dispose(held);
		for (const [key, { name }] of this.configs) {
			const got = this.handles.get(key).name;
			if (got === name) continue;
			const text = `the handle of ${this.who(key, "name")} has the name ${got}, want ${name}`;
			this.fail("the name of a system", text);
		}
		if (this.wrong !== null) throw this.wrong;
	}

	play() {
		for (const op of this.script) {
			this.perform(op);
			this.look();
		}
		this.close();
	}
}

function showThis(self) {
	if (self === undefined || self === null) return String(self);
	return typeof self === "object" ? "another object" : typeof self;
}

export function showGate({ kind, flag, value, n, offset, of, key }) {
	if (kind === "remover") return `a condition that removes ${nameOf(key)}`;
	if (kind === "flag") return `flag ${flag}`;
	if (kind === "resource") return `mode === ${value}`;
	if (kind === "every") return `every ${n} from ${offset}`;
	return `${kind}(${of.map(showGate).join(", ")})`;
}
