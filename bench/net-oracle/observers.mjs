/**
 * The random observers. A world makes and disposes observers between frames and from inside
 * their own callbacks, and a model says which calls each one gets. The layer holds these rules:
 *
 *   - after `dispose()` returns, no callback of that observer runs again, also not for the other
 *     entities or archetypes of the round that runs now,
 *   - no other observer gets a call more or a call less because of it,
 *   - an observer that a callback makes hears nothing of the running round. It starts with the
 *     next one, which can be a later round of the same flush,
 *   - `yieldExisting` gives the new observer one `onAdd` for each enabled holder, inside `observe`,
 *   - the observers run in the order of their access, then of their component, then of their age.
 *     One observer gets its entities by slot, and `onRemove` comes before `onAdd`,
 *   - a callback that throws takes no call of that round away from any observer. Then the flush
 *     ends, the commands that wait are dropped, and the caller gets the first error,
 *   - an `observe()` that throws leaves no observer behind,
 *   - a config and its `access` can be any object, and each callback gets the config as `this`.
 *
 * The change layer holds what counts as a change. This layer uses few ways to change a field,
 * and it looks at who hears of it and when.
 */
import { Difference } from "./entities.mjs";
import { describeLayer, partsOf, runLayer } from "./layer.mjs";
import { isAway, placeText, placedObject } from "./placed.mjs";
import { DENSE, HOOKS, Model, VALUED, callText, historyOf } from "./observer_model.mjs";

const SLOT = (1 << 20) - 1;
const kindOf = (hook, { on, grain }) =>
	hook === "onSet" ? `onSet with ${on === "S" ? "sparse" : grain} grain` : hook;
const SELF = "a dispose of itself, with calls to come, in";
const SIBLING = "a dispose of another observer, with calls to come, in";
const NEWBORN = "a new observer of what the round is about, in";
const SEEDED = "a new observer with yieldExisting inside a callback";
const CASCADE = "a command of a callback that the next round lands";
const SAME = "a round with several observers of one component";
const AGE = "an order that the access decides";
const OFF = "a call for an entity that is disabled";

const AWAY = "a callback that is not an own property, in";
const LIST = "an access that is not an own property, in";
const NARROW = "a read that no access declares";
const THROWN = "a throw with calls to come, in";
const TWICE = "a round with several throws";
const LATER = "a frame after one that threw";
const CAUGHT = "a flush() whose error the system catches";
const RETRY = "a startup() that comes again after one that threw";
const GONE = "a throw after a dispose in the same call";
const MADE = "a throw after a new observer in the same call";
const LOUD = "an error of observe() that the callback around it lets out";
const stranger = (kind) => `a refused observe() of a ${kind} component of another world`;
const broken = (where) => `an observe() that threw ${where}`;

/** An error that a history asks for. */
class Planned extends Error {}

class ObserverWorld {
	constructor(lib, { specs, script }, stats) {
		Object.assign(this, { lib, specs, script, stats, wrong: null, settled: true });
		this.model = new Model();
		this.ids = [];
		this.at = new Map();
		this.handles = new Map();
		this.configs = new Map();
		this.strangers = [];
		this.seeding = [];
		this.frames = 0;
		/** The first error of the callbacks of this frame. */
		this.fault = null;
		const ecs = lib.ECS.create({
			memory: { maxBytes: 4 << 20 },
			onWarn: () => {},
			plugins: [lib.observers()]
		});
		this.ecs = ecs;
		this.def = {};
		for (const name of DENSE) {
			this.def[name] = ecs.registerComponent(name === "T" ? {} : { x: "i32" }, { name });
		}
		this.def.S = ecs.registerComponent({ x: "i32" }, { name: "S", storage: "sparse" });
		if (specs.some(({ places }) => places !== null)) this.furnish();
		const system = (phase, run) => {
			const config = { exclusive: true, reads: [], writes: [], fn: run };
			ecs.addSystems(lib.SCHEDULE[phase], ecs.registerSystem(config));
		};
		// Each phase before this one ended with a flush.
		system("UPDATE", (ctx) => {
			this.finishFlush();
			this.act(this.now.inside, ctx);
		});
		system("POST_UPDATE", (ctx) => {
			if (this.fault !== null) {
				this.fail("a frame that went on", "POST_UPDATE ran after a callback threw in UPDATE");
			}
			this.finishFlush();
			this.act(this.now.late, ctx);
		});
	}

	/** What the access of an observer names, beside the components of the model. */
	furnish() {
		const component = (name) => this.ecs.registerComponent({ x: "i32" }, { name });
		const [U, V, W] = ["U", "V", "W"].map(component);
		const e = this.ecs.spawnBundle(U({ x: 5 }), V({ x: 6 }), W({ x: 7 }));
		this.stuff = { U, V, W, e, n: 0 };
	}

	fail(kind, message) {
		this.wrong ??= new Difference(kind, `in frame ${this.frames}, ${message}`);
	}

	name(key) {
		const { on, grain } = this.specs[key];
		return `observer ${key} on ${on}${grain === null ? "" : ` with ${grain} grain`}`;
	}

	/** The members that decide the turn of an observer, if they are no plain ones. */
	orderFacts(key) {
		const { places, grain } = this.specs[key];
		const members = ["access", "reads", "writes", ...(grain === null ? [] : ["granularity"])];
		const facts = members.map((member) => placeText(places, member)).filter((t) => t !== "");
		return facts.length === 0 ? "" : `, ${facts.join(" and ")},`;
	}

	// ── what the caller does ────────────────────────────────────────────────
	bundle(names, x) {
		return names.map((name) => (name === "T" ? this.def.T : this.def[name]({ x })));
	}

	keep(id, names) {
		this.at.set(id, this.ids.length);
		this.ids.push(id);
		return this.model.spawn(names, id & SLOT).at;
	}

	spawn({ names }) {
		const id = this.ecs.spawnBundle(
			...this.bundle(
				names.filter((n) => n !== "S"),
				1
			)
		);
		if (names.includes("S")) this.ecs.addComponent(id, this.def.S({ x: 1 }));
		this.keep(id, names);
	}

	/** An entity that a command makes. It lives at once, and its components come at the flush. */
	born({ names }, ctx) {
		const at = this.keep(ctx.commands.spawn(...this.bundle(names, 1)), []);
		for (const name of names) this.model.waiting.push({ op: "add", at, name });
	}

	write({ at, name }, ctx) {
		const e = this.model.entities[at];
		if (e === undefined || !e.alive || !e.held.has(name)) return;
		(ctx ?? this.ecs).setField(this.ids[at], this.def[name], "x", ++this.model.clock);
		this.model.write(at, name);
	}

	command({ op, what = op, at, name }, ctx) {
		if (!this.model.fits({ op: what, at, name })) return;
		const id = this.ids[at];
		const { commands } = ctx;
		if (what === "add") commands.add(id, ...this.bundle([name], 2));
		else if (what === "drop") commands.remove(id, this.def[name]);
		else if (what === "kill") commands.despawn(id);
		else if (what === "off") commands.disable(id);
		else commands.enable(id);
		this.model.waiting.push({ op: what, at, name });
		if (this.calling !== undefined) this.stats.saw(CASCADE);
	}

	/** A call on the host lands at once, and no structural observer hears of it. */
	host({ what, at, name }) {
		const { ecs, model } = this;
		if (!model.fits({ op: what, at, name })) return;
		const id = this.ids[at];
		const held = model.entities[at].held.has(name);
		if (what === "add" && held) return;
		if (what === "add") ecs.addComponent(id, ...this.bundle([name], 3));
		else if (what === "drop") ecs.removeComponent(id, this.def[name]);
		else if (what === "kill") ecs.despawn(id);
		else if (what === "off") ecs.disable(id);
		else ecs.enable(id);
		model.land({ op: what, at, name });
	}

	/** The config of an observer. With `places` it is an instance of a class, and its access too. */
	configOf(key) {
		const world = this;
		const { on, hooks, grain, reads, writes, seeds, places, uses } = this.specs[key];
		const list = (names) => names.map((name) => this.def[name]);
		const access = { reads: list(reads), writes: list(writes) };
		if (uses.includes("reads")) access.reads.push(this.stuff.U);
		if (uses.includes("writes")) access.writes.push(this.stuff.V);
		if (places === null || uses.includes("exclusive")) access.exclusive = true;
		const otherThis = (member) => {
			const text = `the getter ${member} of ${this.name(key)} ran with another this`;
			this.fail("the this of a getter", text);
		};
		const members = { name: `o${key}`, access: placedObject(places, access, otherThis) };
		for (const hook of hooks) {
			members[hook] = function (id, ctx) {
				world.heard(key, hook, world.at.get(id), ctx, this);
			};
		}
		if (grain !== null) members.granularity = grain;
		if (grain === "entity") {
			members.onSet = function (id, ctx) {
				world.heard(key, "onSet", world.at.get(id), ctx, this);
			};
		} else if (grain === "archetype") {
			members.onSet = function (arch, ctx) {
				// The last flush says in which archetype an entity is.
				world.settle();
				const spot = world.model.groupOf(world.at.get(arch.entityIds[0]));
				world.heard(key, "onSet", spot, ctx, this);
			};
		}
		if (seeds) members.yieldExisting = true;
		return { def: this.def[on], config: placedObject(places, members, otherThis) };
	}

	observe({ key, loud = false }, ctx) {
		if (this.model.observers.has(key)) return;
		const spec = this.specs[key];
		const { model, stats } = this;
		const { def, config } = this.configOf(key);
		this.configs.set(key, config);
		const o = model.observe(key, spec);
		if (this.calling !== undefined) {
			if (this.concerns(o)) stats.saw(`${NEWBORN} ${this.calling.kind}`);
			if (spec.seeds) stats.saw(SEEDED);
		}
		const seeds = spec.seeds ? model.holders(spec.on).map(({ at }) => at) : [];
		const seeding = { key, seeds, error: null };
		this.seeding.push(seeding);
		let error = null;
		try {
			this.handles.set(key, this.ecs.observe(def, config));
		} catch (err) {
			error = err;
		}
		this.seeding.pop();
		if (this.wrong !== null) return;
		if (error !== null && !(error instanceof Planned)) throw error;
		if (error !== seeding.error) {
			const text = `the observe() of ${this.name(key)} did not throw the first error of its callbacks`;
			this.fail("the error of observe()", text);
		} else if (error !== null) {
			Object.assign(o, { alive: false, broken: true });
			const where =
				this.calling !== undefined ? "in a callback" : ctx ? "in a system" : "on the host";
			stats.saw(broken(where));
			if (!loud || this.calling === undefined) return;
			stats.saw(LOUD);
			throw error;
		} else if (seeds.length > 0) {
			const text = `${this.name(key)} got no onAdd for e${seeds[0]} from yieldExisting`;
			this.fail("yieldExisting", text);
		}
	}

	/** Observe a component of another world, which this world does not have yet. The call is refused.
	 * Then this world registers a component with the same id, and only its own observer may hear. */
	stranger({ kind }) {
		const { lib, ecs } = this;
		const options = kind === "sparse" ? { storage: "sparse" } : {};
		const make = (world, name) => world.registerComponent({ x: "i32" }, { name, ...options });
		const have = { dense: DENSE.length + (this.stuff === undefined ? 0 : 3), sparse: 1 }[kind];
		const other = lib.ECS.create({ memory: { maxBytes: 4 << 20 }, onWarn: () => {} });
		const nth = this.strangers.filter((s) => s.kind === kind).length;
		let foreign;
		for (let i = 0; i <= have + nth; i++) foreign = make(other, `F${i}`);
		const what = `the refused observer of a ${kind} component of another world`;
		const onSet = () => this.fail("a call that no handle can stop", `${what} got onSet`);
		let code = null;
		try {
			ecs.observe(foreign, { granularity: "entity", onSet });
		} catch (err) {
			code = err.category ?? String(err);
		}
		other.dispose();
		if (code !== "COMPONENT_NOT_REGISTERED") {
			this.fail("a refused observe()", `${what} got ${code ?? "a handle"}`);
			return;
		}
		const def = make(ecs, `${kind}${nth}`);
		const mine = { kind, calls: 0, told: false };
		this.strangers.push(mine);
		ecs.observe(def, { granularity: "entity", onSet: () => void mine.calls++ });
		const id = ecs.spawn();
		ecs.addComponent(id, def({ x: 1 }));
		ecs.setField(id, def, "x", 2);
		this.stats.saw(stranger(kind));
	}

	checkStrangers() {
		for (const mine of this.strangers) {
			const want = mine.told ? 0 : 1;
			if (mine.calls !== want) {
				const text = `the observer of a ${mine.kind} component got ${mine.calls} calls for one write`;
				this.fail("the observer after a refused one", `${text}, want ${want}`);
			}
			Object.assign(mine, { calls: 0, told: true });
		}
	}

	raise() {
		throw new Planned("a callback threw");
	}

	/** Each access that the config declares works, and in development nothing else does. */
	use(key, ctx, kind) {
		const { places, uses } = this.specs[key];
		const { stats } = this;
		const { U, V, W, e } = this.stuff;
		const n = ++this.stuff.n;
		const calls = {
			reads: () => ctx.getField(e, U, "x") === 5,
			writes: () => {
				ctx.setField(e, V, "x", n);
				return ctx.getField(e, V, "x") === n;
			},
			exclusive: () => ctx.getField(e, W, "x") === 7
		};
		const codeOf = (call) => {
			try {
				return call() ? null : "a wrong value";
			} catch (err) {
				if (err.category === undefined) throw err;
				return err.category;
			}
		};
		for (const use of uses) {
			if (isAway(places, use)) stats.saw(`${LIST} ${use}`);
			const code = codeOf(calls[use]);
			if (code === null) continue;
			const text = placeText(places, use) || `whose ${use} is an own property`;
			const what = `the access of ${this.name(key)}, ${text}, declares it, and ${kind} got ${code}`;
			this.fail(`the access ${use}`, what);
		}
		if (!stats.dev || uses.includes("exclusive")) return;
		stats.saw(NARROW);
		if (codeOf(calls.exclusive) === null) {
			this.fail("an undeclared read", `${kind} of ${this.name(key)} read what it does not declare`);
		}
	}

	/** Whether the running round is about something that this observer listens to. */
	concerns(o) {
		const { round } = this.model;
		if (round === null) return false;
		if (round.kind === "set") return o.grain !== null && round.news.has(o.on);
		return round.heard.some(([hook, names]) => o.hooks.includes(hook) && names.includes(o.on));
	}

	dispose({ key, by }) {
		const handle = this.handles.get(key);
		if (handle === undefined) return;
		const o = this.model.observers.get(key);
		const turn = this.model.round?.turns.find((t) => t.o === o);
		if (o.alive && this.calling !== undefined && turn?.must.length > 0) {
			const who = this.calling.key === key ? SELF : SIBLING;
			this.stats.saw(`${who} ${this.calling.kind}`);
		}
		handle[by === "symbol" ? Symbol.dispose : "dispose"]();
		this.model.dispose(key);
	}

	act(ops, ctx) {
		for (const op of ops) {
			this[op.op](op, ctx);
			this.stats.ops++;
			this.calling?.done.push(op.op);
		}
	}

	// ── what the engine calls ───────────────────────────────────────────────
	heard(key, hook, spot, ctx, self) {
		const o = this.model.observers.get(key);
		const kind = kindOf(hook, o);
		const what = `${this.name(key)} got ${callText(hook, spot)}`;
		o.calls++;
		const last = this.seeding.at(-1);
		const seeding = last?.key === key ? last : null;
		if (seeding !== null) {
			const want = seeding.seeds.shift();
			if (hook !== "onAdd" || spot !== want) {
				this.fail(
					"yieldExisting",
					`${what} from yieldExisting, want ${want === undefined ? "nothing more" : `e${want}`}`
				);
			}
		} else if (o.broken) {
			this.fail("a call that no handle can stop", `${what}, and its observe() threw`);
		} else if (!o.alive) this.fail("a call after dispose()", `${what} after its dispose()`);
		else this.expect(o, hook, spot, what);
		if (this.wrong === null && o.places !== null) this.checkConfig(key, hook, kind, self, ctx);
		if (this.wrong !== null) return;
		const outer = this.calling;
		this.calling = { key, kind, done: [] };
		try {
			for (const { call, ops } of o.acts) if (call === o.calls) this.act(ops, ctx);
		} catch (err) {
			if (err instanceof Planned) this.noteThrow(err, seeding, o, kind);
			throw err;
		} finally {
			this.calling = outer;
		}
	}

	checkConfig(key, hook, kind, self, ctx) {
		const { places } = this.specs[key];
		if (isAway(places, hook)) this.stats.saw(`${AWAY} ${kind}`);
		if (self !== this.configs.get(key)) {
			const got = self === undefined ? "undefined" : "another object";
			const text = placeText(places, hook);
			const who = `${hook} of ${this.name(key)}${text === "" ? "" : `, ${text},`}`;
			this.fail(`the this of ${kind}`, `${who} ran with ${got} as this, want its config`);
			return;
		}
		for (const member of ["access", "granularity", "yieldExisting"]) {
			const has =
				member === "access" ||
				(member === "granularity" ? hook === "onSet" : this.specs[key].seeds);
			if (has && isAway(places, member)) this.stats.saw(`${LIST} ${member}`);
		}
		this.use(key, ctx, kind);
	}

	noteThrow(error, seeding, o, kind) {
		const { stats, model } = this;
		if (seeding !== null) {
			seeding.error ??= error;
			return;
		}
		if (this.fault !== null) stats.saw(TWICE);
		this.fault ??= error;
		if (model.round?.turns.some(({ o, must }) => o.alive && must.length > 0)) {
			stats.saw(`${THROWN} ${kind}`);
		}
		if (this.calling.done.includes("dispose")) stats.saw(GONE);
		if (this.calling.done.includes("observe")) stats.saw(MADE);
	}

	/** Find the round that this call belongs to. */
	expect(o, hook, spot, what) {
		const { model } = this;
		let own = false;
		for (;;) {
			const round = model.round ?? this.openRound(hook);
			if (round === null) {
				if (own) this.fail("a new observer in its own round", `${what} in the round that made it`);
				else this.fail("a call that nothing caused", `${what}, and nothing caused it`);
				return;
			}
			const i = round.turns.findIndex((turn) => turn.o === o);
			if (i >= round.at && this.takes(round.turns[i], hook, spot, what)) {
				const late = round.turns.slice(round.at, i).find((t) => t.o.alive && t.must.length > 0);
				if (late !== undefined) {
					const { hook, spot } = late.must[0];
					const text = `${what}, and ${this.name(late.o.key)}${this.orderFacts(late.o.key)} still waits for ${callText(hook, spot)}`;
					this.fail("the order of the observers", text);
				}
				round.at = i;
				round.turns[i].had = true;
				return;
			}
			own ||= o.round === round;
			const open = round.turns.some((turn) => turn.o.alive && turn.must.length > 0);
			if (own && (open || round.kind === "set" || this.fault !== null)) {
				this.fail("a new observer in its own round", `${what} in the round that made it`);
				return;
			}
			const told = i >= 0 && round.turns[i].told?.has(`${hook} ${spot}`);
			if (told && open) {
				this.fail("a second call", `${what} two times in one round`);
				return;
			}
			this.closeRound();
			if (this.wrong !== null) return;
		}
	}

	/** Whether the turn has this call. It notes a call that comes too early. */
	takes(turn, hook, spot, what) {
		const at = turn.must.findIndex((call) => call.hook === hook && call.spot === spot);
		const told = (turn.told ??= new Set());
		if (at < 0 && (hook !== "onSet" || !turn.may.has(spot) || told.has(`${hook} ${spot}`))) {
			return false;
		}
		if (at > 0 && !turn.loose) {
			const { hook, spot } = turn.must[0];
			this.fail(
				"the order of the calls",
				`${what}, and it still waits for ${callText(hook, spot)}`
			);
		}
		if (at >= 0) turn.must.splice(at, 1);
		told.add(`${hook} ${spot}`);
		if (hook === "onDisable") this.stats.saw(OFF);
		return true;
	}

	openRound(hook) {
		const { model } = this;
		if (this.fault !== null) {
			this.fail(
				"a round after a throw",
				"the flush went on after the round in which a callback threw"
			);
			return null;
		}
		if (hook !== "onSet") {
			const round = model.flushRound();
			if (round !== null) this.noteRound(round);
			return round;
		}
		this.settle();
		return model.round;
	}

	/** The first `onSet` of an update says that the phases are over. */
	settle() {
		if (this.settled) return;
		this.finishFlush();
		this.settled = true;
		if (this.wrong === null) this.noteRound(this.model.setRound());
	}

	noteRound(round) {
		const due = round.turns.filter(({ must }) => must.length > 0).map(({ o }) => o);
		const plain = (o) => DENSE.indexOf(o.on);
		if (new Set(due.map(({ on }) => on)).size < due.length) this.stats.saw(SAME);
		if (due.some((o, i) => i > 0 && o.on !== "S" && plain(o) < plain(due[i - 1])))
			this.stats.saw(AGE);
		return round;
	}

	closeRound() {
		const { model } = this;
		const turn = model.round?.turns.find((t) => t.o.alive && t.must.length > 0);
		if (turn !== undefined) {
			const { hook, spot } = turn.must[0];
			this.fail("a missed call", `${this.name(turn.o.key)} got no ${callText(hook, spot)}`);
		}
		model.close();
	}

	/** Close each round of the flush, also the ones that nobody has a call for. */
	finishFlush() {
		let round;
		do {
			this.closeRound();
			round = this.wrong === null ? this.model.flushRound() : null;
			if (round !== null) this.noteRound(round);
		} while (round !== null);
	}

	// ── a frame ─────────────────────────────────────────────────────────────
	/** Run a call that dispatches. It ends with the first error of its callbacks, and the round of
	 * that error ends first. Gives whether the call ended with no error. */
	guarded(name, run) {
		const { model } = this;
		let error = null;
		try {
			run();
		} catch (err) {
			error = err;
		}
		if (this.wrong !== null) return false;
		if (error !== null && !(error instanceof Planned)) throw error;
		const { fault } = this;
		if (error !== fault) {
			const got = error === null ? "nothing" : "another error";
			const text = `${name}() threw ${got}, want the first error of its callbacks`;
			this.fail("the error of a frame", text);
			return false;
		}
		if (fault === null) return true;
		// The commands that still wait are dropped.
		this.closeRound();
		model.waiting = [];
		this.fault = null;
		return false;
	}

	/** A system that lands its commands itself, and catches the error. */
	flush(op, ctx) {
		const landed = this.guarded("flush", () => ctx.flush());
		if (this.wrong !== null) return;
		if (landed) this.finishFlush();
		else this.stats.saw(CAUGHT);
	}

	frame(op) {
		const { ecs } = this;
		this.frames++;
		if (this.frames === 1) {
			while (!this.guarded("startup", () => ecs.startup())) {
				if (this.wrong !== null) return;
				this.threw = true;
				this.stats.saw(RETRY);
			}
		}
		if (this.threw) this.stats.saw(LATER);
		this.now = op;
		this.settled = false;
		this.threw = !this.guarded("update", () => ecs.update(1));
		if (this.threw) {
			this.settled = true;
			return;
		}
		this.settle();
		this.closeRound();
		this.checkStrangers();
	}

	play() {
		for (const op of this.script) {
			this.act([op]);
			this.stats.checks++;
			if (this.wrong !== null) throw this.wrong;
		}
		this.ecs.dispose();
	}
}

// ── the families ────────────────────────────────────────────────────────────
const actsIn = (kinds) =>
	kinds.flatMap((kind) => [`${SELF} ${kind}`, `${SIBLING} ${kind}`, `${NEWBORN} ${kind}`]);
const DENSE_KINDS = ["onSet with entity grain", "onSet with archetype grain"];
const SPARSE_KINDS = ["onSet with sparse grain"];
const historyWith = (rules) => (seed) => historyOf(seed, rules);

const DISPOSE = { disposes: true, makes: true };
const ALL = {
	hooks: true,
	grains: true,
	dense: true,
	sparse: true,
	moves: true,
	writes: true
};
const KINDS = [...HOOKS, ...DENSE_KINDS, ...SPARSE_KINDS];
const throwsIn = (kinds) => kinds.map((kind) => `${THROWN} ${kind}`);
const LISTS = ["access", "granularity", "yieldExisting", "reads", "writes", "exclusive"];
const OBJECTS = [...KINDS.map((kind) => `${AWAY} ${kind}`), ...LISTS.map((m) => `${LIST} ${m}`)];
const BROKEN = ["in a callback", "in a system", "on the host"].map(broken);
BROKEN.push(...["dense", "sparse"].map(stranger));

export const OBSERVER_FAMILIES = {
	// observers that come and go between frames alone.
	calm: { seeds: 250, needs: [SAME, AGE, OFF], make: historyWith({ ...ALL, seeds: true }) },
	// callbacks of a flush that dispose and observe.
	flush: {
		seeds: 500,
		needs: [SAME, AGE, OFF, SEEDED, CASCADE, ...actsIn(HOOKS)],
		make: historyWith({ hooks: true, dense: true, moves: true, seeds: true, ...DISPOSE })
	},
	// the same in `onSet`, at both grains.
	dense: {
		seeds: 400,
		needs: [SAME, AGE, ...actsIn(DENSE_KINDS)],
		make: historyWith({ grains: true, dense: true, writes: true, ...DISPOSE })
	},
	sparse: {
		seeds: 250,
		needs: [SAME, ...actsIn(SPARSE_KINDS)],
		make: historyWith({ sparse: true, writes: true, ...DISPOSE })
	},
	// configs that are instances of a class, and access objects that are.
	objects: {
		seeds: 250,
		needs: OBJECTS,
		devNeeds: [NARROW],
		make: historyWith({ ...ALL, seeds: true, objects: 1 })
	},
	// callbacks that throw in a round.
	throws: {
		seeds: 300,
		needs: [TWICE, LATER, CAUGHT, ...throwsIn(KINDS)],
		make: historyWith({ ...ALL, throws: true })
	},
	// callbacks that throw inside observe().
	broken: {
		seeds: 250,
		needs: [LOUD, LATER, ...BROKEN],
		make: historyWith({
			hooks: true,
			dense: true,
			moves: true,
			seeds: true,
			makes: true,
			throws: true
		})
	},
	mixed: {
		seeds: 1000,
		needs: [SAME, AGE, OFF, SEEDED, CASCADE, TWICE, LATER, CAUGHT, RETRY, LOUD, GONE, MADE].concat(
			actsIn(KINDS),
			throwsIn(KINDS),
			BROKEN
		),
		make: historyWith({ ...ALL, seeds: true, throws: true, objects: 0.3, ...DISPOSE })
	}
};

// ── a smaller case with the same difference, and how it reads ───────────────
function* cutsOf({ specs, script }) {
	yield* partsOf(script);
	for (const { inside, late } of script) {
		if (inside !== undefined) yield* partsOf(inside);
		if (late !== undefined) yield* partsOf(late);
	}
	for (const spec of specs) {
		yield* partsOf(spec.acts);
		for (const { ops } of spec.acts) yield* partsOf(ops, 1);
		yield* partsOf(spec.hooks, spec.grain === null ? 1 : 0);
		yield* partsOf(spec.reads);
		yield* partsOf(spec.writes);
		if (spec.seeds) yield () => (spec.seeds = false);
		if (spec.uses.length > 0) yield* partsOf(spec.uses);
		for (const [member, place] of Object.entries(spec.places ?? {})) {
			if (place !== "own") yield () => (spec.places[member] = "own");
		}
	}
	for (const { op, names = [] } of script) if (op === "spawn") yield* partsOf(names, 1);
}

function showOp(op, specs) {
	const { at, name, names, key } = op;
	const texts = {
		add: `add ${name} to e${at}`,
		drop: `remove ${name} from e${at}`,
		kill: `despawn e${at}`,
		off: `disable e${at}`,
		on: `enable e${at}`
	};
	switch (op.op) {
		case "spawn":
			return `spawn an entity with ${names.join(", ") || "nothing"}`;
		case "born":
			return `spawn an entity with ${names.join(", ") || "nothing"} by a command`;
		case "write":
			return `write ${name} of e${at}`;
		case "command":
			return texts[op.what];
		case "host":
			return `${texts[op.what]}, with the immediate call`;
		case "dispose":
			return `dispose observer ${key}`;
		case "observe":
			return showObserver(key, specs);
		case "flush":
			return "flush, and catch what it throws";
		case "stranger":
			return `observe a ${op.kind} component of another world, and then register one with its id`;
		case "raise":
			return "throw";
		default: {
			const list = (ops) => ops.map((o) => showOp(o, specs)).join("; ") || "nothing";
			const late = op.late.length > 0 ? `. In POST_UPDATE: ${list(op.late)}` : "";
			return `an update. In UPDATE: ${list(op.inside)}${late}`;
		}
	}
}

function showObserver(key, specs) {
	const { on, hooks, grain, reads, writes, seeds, acts, places, uses } = specs[key];
	const has = [...hooks, ...(grain === null ? [] : [`onSet with ${grain} grain`])];
	const more = [
		reads.length > 0 ? `reads ${reads.join(", ")}` : "",
		writes.length > 0 ? `writes ${writes.join(", ")}` : "",
		seeds ? "yieldExisting" : "",
		uses.length > 0 ? `an access with ${uses.join(", ")}` : ""
	].filter((text) => text !== "");
	const members = [...hooks, ...uses, "access", "reads", "writes"];
	if (grain !== null) members.push("onSet", "granularity");
	if (seeds) members.push("yieldExisting");
	const away = members.filter((member) => isAway(places, member));
	const placed = [...new Set(away)].map((member) => `\n      ${member}: ${places[member]}`);
	const lines = acts.map(({ call, ops }) => {
		const texts = ops.map((op) =>
			op.op === "observe"
				? `make observer ${op.key}, see below${op.loud ? ", and let its error out" : ""}`
				: showOp(op, specs)
		);
		return `\n      in its call ${call}: ${texts.join("; ")}`;
	});
	return `observer ${key} on ${on}: ${[...has, ...more].join(", ")}${placed.join("")}${lines.join("")}`;
}

function show({ specs, script }) {
	const made = new Set(script.filter(({ op }) => op === "observe").map(({ key }) => key));
	const lines = script.map((op) => showOp(op, specs));
	const inner = new Set();
	const visit = (key) => {
		for (const { ops } of specs[key].acts) {
			for (const op of ops) {
				if (op.op !== "observe" || made.has(op.key) || inner.has(op.key)) continue;
				inner.add(op.key);
				visit(op.key);
			}
		}
	};
	for (const key of made) visit(key);
	return [...lines, ...[...inner].map((key) => `(${showObserver(key, specs)})`)];
}

const LAYER = {
	flag: "observers",
	title: (family) => `the ${family} observers`,
	families: OBSERVER_FAMILIES,
	attempt: (lib, made, stats) => new ObserverWorld(lib, made, stats).play(),
	cutsOf,
	show
};

export const observerArms = (lib, options) => runLayer(LAYER, lib, options);
export const describeObserverFailure = (failure, options) => describeLayer(LAYER, failure, options);
