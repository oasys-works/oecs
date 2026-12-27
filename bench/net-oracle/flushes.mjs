/**
 * The random readers that flush. A system, an observer or a startup system calls `ctx.flush()`
 * in the middle of its run, and observers write and send events in that flush. The layer holds
 * these rules for each way to look for a change, and for events:
 *
 *   - what an observer changed in the own flush of a reader is news in the next run of the
 *     reader, and so is a command of somebody else that waited and that this flush landed,
 *   - the same holds for an observer that the reader registers with `yieldExisting`, because it
 *     runs inside the run of the reader,
 *   - what the reader wrote after such a flush may come back once. What it wrote before the
 *     flush, or in a run whose flush did only its own work, never comes back,
 *   - an event arrives once, in this run or in the next one, and never its own event that it
 *     sent after its last read,
 *   - this also holds in a fixed step, in `startup()`, in `onSet`, and after a frame that
 *     `ecs.transact` put back.
 *
 * The model keeps each write with its writer and its moment, so it needs no clock of the engine.
 */
import { Difference } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, plainFamily, times, upTo } from "./layer.mjs";

const SALT = 0x3f1a9d27;
const ROWS = ["p0", "p1", "q0", "q1"];
const GROUPS = { p0: "P", p1: "P", q0: "PQ", q1: "PQ" };
const KEYS = ["K", "L"];
const CHANNELS = ["E", "F"];

export const SAW = {
	heard: "a change that an observer made in the flush of a reader",
	own: "an own write before a flush",
	later: "an own write after a flush",
	quiet: "a flush in which no observer ran",
	foreign: "a flush that landed the command of another system",
	alone: "a flush that landed an own command and nothing else",
	cascade: "a flush that made an observer queue more",
	twice: "two flushes in one run",
	yields: "an observer that runs because the reader registers it",
	nested: "a flush inside such an observer",
	split: "an event that comes after the last read",
	inside: "an event that comes before a read",
	mine: "an own event after the last read",
	back: "a frame that was put back",
	fixed: "a reader in a fixed step",
	startup: "a reader in startup()",
	settle: "a reader in onSet",
	empty: "a run after which nothing is news"
};

class PutBack extends Error {}

/** What one reader must hear, may hear and never hears. */
class News {
	constructor() {
		Object.assign(this, { now: 0, writes: [], events: [], last: null, run: null });
	}

	tick() {
		return ++this.now;
	}

	begin() {
		const { last } = this;
		this.run = { from: this.tick(), flush: null, read: {}, last };
	}

	end() {
		const { run } = this;
		const end = this.tick();
		const news = this.events
			.filter(({ t, mine }) => t > run.from && !mine)
			.filter(({ t, ch }) => t > (run.read[ch] ?? 0));
		this.last = { end, since: run.flush ?? end, news };
		this.run = null;
	}

	write(form, what, mine = this.run !== null && !this.others) {
		this.writes.push({ t: this.tick(), form, what, mine });
	}

	send(ch, n) {
		this.events.push({ t: this.tick(), ch, n, mine: this.run !== null && !this.others });
	}

	/** What `form` tells the reader now: the names it must give, and those it may give. */
	look(form, name = (what) => what) {
		const { run, last, writes } = this;
		const since = run.last?.since ?? 0;
		const must = new Set();
		const may = new Set();
		for (const { t, what, mine, form: of } of writes) {
			if (of !== form || t <= since) continue;
			(mine ? may : must).add(name(what));
		}
		for (const one of must) may.add(one);
		return { must, may, first: last === null };
	}

	hear(ch) {
		const { run } = this;
		const since = run.last?.end ?? 0;
		const got = this.events.filter((one) => one.ch === ch && one.t > since);
		const kept = (run.last?.news ?? []).filter((one) => one.ch === ch);
		run.read[ch] = this.tick();
		return [...kept, ...got].map(({ n }) => n);
	}
}

const FORMS = {
	groups: "changed() after an own flush",
	rows: "the row ticks after an own flush",
	members: "sparseChanged after an own flush",
	gate: "changed() in a runIf after an own flush",
	sets: "onSet after an own flush",
	events: "an event of an own flush"
};

class FlushWorld {
	constructor(lib, made, stats) {
		Object.assign(this, { lib, stats, ...made, update: 0, sent: 0, fault: null, round: 0 });
		this.news = new News();
		/** The writes that wait as commands. */
		this.queued = [];
	}

	build() {
		const { lib, place } = this;
		const { SCHEDULE } = lib;
		const plugins = [lib.events(), lib.observers(), lib.snapshots()];
		const ecs = lib.ECS.create({
			fixedTimestep: 1,
			memory: { maxBytes: 4 << 20 },
			onWarn: () => {},
			plugins
		});
		this.ecs = ecs;
		const P = ecs.registerComponent({ x: "f64" }, { name: "P" });
		const S = ecs.registerComponent({ v: "f64" }, { name: "S", storage: "sparse" });
		const tag = (name) => ecs.registerTag({ name });
		this.defs = { P, S, Q: tag("Q"), M: tag("M"), K: tag("K"), L: tag("L"), Y: tag("Y") };
		this.keys = {};
		for (const ch of CHANNELS) {
			this.keys[ch] = lib.eventKey(ch);
			ecs.events.register(this.keys[ch], ["n"]);
		}
		ecs.trackRows(P);
		ecs.trackRows(S);
		this.ids = new Map();
		const spawn = (name, ...defs) => {
			const e = ecs.spawn();
			for (const [def, values] of defs) ecs.addComponent(e, def, values);
			this.ids.set(name, e);
		};
		for (const row of ROWS) {
			const more = GROUPS[row] === "PQ" ? [[this.defs.Q]] : [];
			spawn(row, [P, { x: 0 }], [S, { v: 0 }], ...more);
			// The row grain hears of writes, and a new row is none.
			ecs.setField(this.ids.get(row), P, "x", 1);
			ecs.setField(this.ids.get(row), S, "v", 1);
			this.news.write("row", row);
			this.news.write("member", row);
		}
		for (const key of KEYS) spawn(key, [this.defs.M]);
		spawn("yields", [this.defs.Y]);
		this.held = new Set();
		for (const key of KEYS) {
			const heard = () => this.outside(() => this.script(this.observers[key], true));
			ecs.observe(this.defs[key], {
				name: `on${key}`,
				onAdd: heard,
				onRemove: heard,
				access: { exclusive: true }
			});
		}
		this.changed = ecs.query(P).changed(P);
		this.all = ecs.query(P);
		const reader = (ctx) => this.reads(ctx);
		const system = (phase, name, fn, runIf) => {
			const made = ecs.registerSystem({ name, reads: [], writes: [], exclusive: true, fn });
			ecs.addSystems(phase, runIf === undefined ? made : { system: made, runIf });
		};
		const gate = {
			name: "gate",
			reads: [P],
			evaluate: () => {
				if (this.form === "gate") this.gated = this.groups();
				return true;
			}
		};
		const { STARTUP, FIXED_UPDATE, PRE_UPDATE, UPDATE, POST_UPDATE } = SCHEDULE;
		const [first, own, then, last] = {
			startup: [STARTUP, STARTUP, STARTUP, STARTUP],
			fixed: [PRE_UPDATE, FIXED_UPDATE, UPDATE, POST_UPDATE]
		}[place] ?? [PRE_UPDATE, UPDATE, UPDATE, POST_UPDATE];
		system(first, "before", (ctx) => this.other(ctx, "before"));
		if (place !== "settle") {
			system(own, "beside", (ctx) => this.other(ctx, "beside"));
			system(own, "reader", reader, gate);
		}
		system(then, "after", (ctx) => {
			if (then !== own) this.land();
			this.other(ctx, "after");
		});
		system(last, "end", () => {
			if (last !== own) this.land();
			if (this.steps?.fails) throw new PutBack("a frame that the case ends");
		});
		if (place === "settle") {
			ecs.observe(P, {
				name: "reader",
				granularity: this.form === "sets" ? "archetype" : "entity",
				access: { exclusive: true },
				onSet: (what, ctx) => this.settles(what, ctx)
			});
		}
	}

	/** Run `work` as somebody who is not the reader. */
	outside(work) {
		const { news } = this;
		const before = news.others;
		news.others = true;
		this.round++;
		try {
			work();
		} finally {
			news.others = before;
		}
	}

	other(ctx, where) {
		this.ctx = ctx;
		this.outside(() => this.script(this.steps?.[where] ?? []));
	}

	script(ops) {
		for (const op of ops) this.step(op);
	}

	/** A flush applies the commands that wait. */
	land() {
		for (const { form, row, mine } of this.queued.splice(0)) this.news.write(form, row, mine);
	}

	step(op) {
		const { ctx, defs, ids, news, stats } = this;
		switch (op.op) {
			case "write": {
				ctx.setField(ids.get(op.row), defs.P, "x", ++this.sent);
				news.write("row", op.row);
				if (this.inRun()) stats.saw(news.run.flush === null ? SAW.own : SAW.later);
				return;
			}
			case "put":
				ctx.setField(ids.get(op.row), defs.S, "v", ++this.sent);
				news.write("member", op.row);
				return;
			case "queue": {
				const field = op.to === "P" ? { x: ++this.sent } : { v: ++this.sent };
				ctx.commands.add(ids.get(op.row), defs[op.to], field);
				const mine = this.inRun();
				this.queued.push({ form: op.to === "P" ? "row" : "member", row: op.row, mine });
				return;
			}
			case "send": {
				const n = ++this.sent;
				ctx.emit(this.keys[op.ch], { n });
				news.send(op.ch, n);
				return;
			}
			case "poke": {
				const e = ids.get(op.key);
				if (this.held.delete(op.key)) ctx.commands.remove(e, defs[op.key]);
				else {
					this.held.add(op.key);
					ctx.commands.add(e, defs[op.key]);
				}
				if (this.round > 0 && news.others && news.run !== null) stats.saw(SAW.cascade);
				return;
			}
			case "flush": {
				const { run } = news;
				const at = news.tick();
				const { round } = this;
				const foreign = this.queued.some(({ mine }) => !mine);
				if (this.queued.length > 0) stats.saw(foreign ? SAW.foreign : SAW.alone);
				this.land();
				ctx.flush();
				if (this.round === round && !foreign) stats.saw(SAW.quiet);
				else if (run.flush === null) run.flush = at;
				else stats.saw(SAW.twice);
				return;
			}
			case "yield": {
				const { run } = news;
				if (run === null || news.others) return;
				run.flush ??= news.tick();
				const { round } = this;
				this.outside(() =>
					this.ecs.observe(defs.Y, {
						yieldExisting: true,
						access: { exclusive: true },
						onAdd: () => this.script(this.yielded)
					})
				);
				stats.saw(SAW.yields);
				if (this.round > round + 1) stats.saw(SAW.nested);
				return;
			}
			case "look":
				this.look();
				return;
			default:
				throw new Error(`no step ${op.op}`);
		}
	}

	inRun() {
		return this.news.run !== null && !this.news.others;
	}

	groups() {
		const found = [];
		this.changed.forEachArchetype((arch) => found.push(this.groupOf(arch)));
		return found;
	}

	groupOf(arch) {
		return GROUPS[this.rowNames([arch.entityIds[0]])[0]];
	}

	rowNames(list) {
		return list.map((e) => ROWS.find((row) => this.ids.get(row) === e));
	}

	look() {
		const { form, ctx, defs, news, stats } = this;
		if (form === "groups")
			this.check(
				this.groups(),
				news.look("row", (row) => GROUPS[row])
			);
		if (form === "rows") {
			const found = [];
			this.all.forEachColumns((cols, count) => {
				const ticks = cols.ticksRead(defs.P);
				const ids = cols.arch.entityIds;
				for (let i = 0; i < count; i++) if (ticks[i] > cols.since) found.push(ids[i]);
			});
			this.check(this.rowNames(found), news.look("row"));
		}
		if (form === "members") {
			const found = ROWS.filter((row) => ctx.sparseChanged(defs.S, this.ids.get(row)));
			this.check(found, news.look("member"));
		}
		if (form !== "events") return;
		for (const ch of CHANNELS) {
			const kept = news.run.last?.news.some((one) => one.ch === ch) === true;
			const want = news.hear(ch);
			const reader = ctx.readEvents(this.keys[ch]);
			const got = Array.from({ length: reader.length }, (_, i) => reader.n[i]);
			stats.checks++;
			if (kept) stats.saw(SAW.split);
			const text = `${this.where()}, ${ch} gave [${got}], want [${want}]`;
			const extra = got.find((n) => !want.includes(n));
			const mine = this.news.events.find((one) => one.n === extra)?.mine === true;
			if (want.some((n) => !got.includes(n))) this.fail(FORMS.events, `is lost: ${text}`);
			else if (extra !== undefined)
				this.fail(mine ? "an own event after the last read" : "an event that comes again", text);
			else if (got.length !== want.length) this.fail("an event that comes again", text);
		}
	}

	where() {
		return `in update ${this.update}`;
	}

	fail(kind, text) {
		this.fault ??= new Difference(kind, `${kind}, ${text}`);
	}

	check(found, { must, may }) {
		const kind = FORMS[this.form];
		this.stats.checks++;
		const news = this.news.run?.last;
		if (news !== undefined && news !== null && must.size === 0) this.stats.saw(SAW.empty);
		for (const one of must)
			if (!found.includes(one)) this.fail(kind, `missed ${one} ${this.where()}`);
		for (const one of found)
			if (!may.has(one)) this.fail(`${kind}, an own write`, `gave ${one} ${this.where()}`);
	}

	reads(ctx) {
		const { news, stats, form } = this;
		this.ctx = ctx;
		news.begin();
		if (form === "gate")
			this.check(
				this.gated,
				news.look("row", (row) => GROUPS[row])
			);
		const { round } = this;
		this.script(this.reader);
		this.close(round);
		stats.saw(SAW[this.place]);
	}

	close(round) {
		const { news, stats, form } = this;
		const { run } = news;
		news.end();
		const { last } = news;
		if (this.round > round && run.flush !== null) {
			const of = form === "members" ? "member" : "row";
			if (news.writes.some(({ t, form: is, mine }) => t > run.flush && !mine && is === of))
				stats.saw(SAW.heard);
		}
		if (form !== "events") return;
		const during = news.events.filter(({ t }) => t > run.from);
		if (during.some(({ mine, ch, t }) => mine && t > (run.read[ch] ?? 0))) stats.saw(SAW.mine);
		if (during.some(({ mine, ch, t }) => !mine && t < (run.read[ch] ?? 0))) stats.saw(SAW.inside);
		if (last.news.length > 0) stats.saw(SAW.heard);
	}

	/** One dispatch of `onSet` is one run. The first callback runs the steps of the reader. */
	settles(what, ctx) {
		const { news } = this;
		this.ctx = ctx;
		if (news.run === null) {
			news.begin();
			this.found = [];
			this.settled = { ...news.look("row", (row) => GROUPS[row]), round: this.round };
			this.stats.saw(SAW.settle);
			this.script(this.reader);
		}
		if (this.form === "sets") this.found.push(this.groupOf(what));
	}

	after() {
		const { news, settled } = this;
		if (settled === undefined || news.run === null) return;
		if (this.form === "sets") {
			const { may } = news.look("row", (row) => GROUPS[row]);
			this.check(this.found, { must: settled.must, may });
		}
		this.close(settled.round);
		this.settled = undefined;
	}

	frame(steps) {
		const { ecs, news, stats } = this;
		this.update++;
		this.steps = steps;
		const saved = structuredClone({ ...news });
		if (!steps.fails) {
			ecs.update(1);
			this.after();
		} else {
			let error = null;
			try {
				ecs.transact(1);
			} catch (err) {
				error = err;
			}
			if (!(error instanceof PutBack)) throw error ?? new Error("transact() lost the error");
			stats.saw(SAW.back);
			const { now } = news;
			Object.assign(news, saved, { now });
			this.settled = undefined;
			this.holds();
		}
		stats.ops++;
		if (this.fault !== null) throw this.fault;
	}

	/** What a frame that ended early had queued is gone. */
	holds() {
		const { ecs, ids, defs } = this;
		this.queued = [];
		this.held = new Set(KEYS.filter((key) => ecs.hasComponent(ids.get(key), defs[key])));
	}

	/** `startup()` runs again after a throw, and so do the systems of the phase that threw. */
	starts() {
		for (const [i, steps] of this.frames.entries()) {
			this.update++;
			this.steps = { ...steps, fails: i < this.frames.length - 1 };
			try {
				this.ecs.startup();
			} catch (error) {
				if (!(error instanceof PutBack)) throw error;
				this.holds();
			}
			if (this.fault !== null) throw this.fault;
		}
	}

	play() {
		this.build();
		if (this.place === "startup") {
			this.starts();
			return;
		}
		this.steps = {};
		this.ecs.startup();
		for (const steps of this.frames) this.frame(steps);
	}
}

const WRITES = { groups: "write", rows: "write", members: "put", gate: "write", sets: "write" };
const queue = (rand, form) => ({
	op: "queue",
	to: form === "members" ? "S" : "P",
	row: pick(rand, ROWS)
});

function script(rand, n, form, key = null) {
	return times(n, () => {
		if (key !== null && chance(rand, 0.25)) return { op: "poke", key };
		if (form === "events") return { op: "send", ch: pick(rand, CHANNELS) };
		return { op: WRITES[form], row: pick(rand, ROWS) };
	});
}

function make(form, places) {
	return (rand, seed) => {
		const place = places[seed % places.length];
		const flush = () => [
			...(chance(rand, 0.85) ? [{ op: "poke", key: pick(rand, KEYS) }] : []),
			{ op: "flush" }
		];
		const look = () => (chance(rand, 0.5) ? [{ op: "look" }] : []);
		const some = (n) => script(rand, upTo(rand, n), form);
		const waits = (part) =>
			form === "events" || place === "settle" || !chance(rand, part) ? [] : [queue(rand, form)];
		return {
			form,
			place,
			observers: { K: script(rand, 1 + upTo(rand, 2), form, "L"), L: script(rand, 1, form) },
			yielded: [...some(2), ...waits(0.4), ...(chance(rand, 0.4) ? [...flush(), ...some(2)] : [])],
			reader: [
				{ op: "look" },
				...some(2),
				...waits(0.25),
				...(chance(rand, 0.3) ? [{ op: "yield" }, ...look()] : []),
				...flush(),
				...look(),
				...some(2),
				...(chance(rand, 0.3) ? flush() : []),
				...look()
			],
			frames: times(3 + upTo(rand, 4), () => ({
				before: some(2),
				beside: waits(0.4),
				after: some(2),
				fails: chance(rand, 0.2)
			}))
		};
	};
}

const PLACES = ["update", "fixed", "startup"];
const family = (form, places, needs) =>
	plainFamily({
		salt: SALT,
		seeds: 80,
		make: make(form, places),
		play: (lib, made, stats) => new FlushWorld(lib, made, stats).play(),
		needs
	});
const COMMON = [
	SAW.heard,
	SAW.quiet,
	SAW.foreign,
	SAW.alone,
	SAW.cascade,
	SAW.twice,
	SAW.yields,
	SAW.nested,
	SAW.back,
	SAW.fixed,
	SAW.startup,
	SAW.empty
];

export const FLUSH_FAMILIES = {
	"flush-groups": family("groups", PLACES, [...COMMON, SAW.own, SAW.later]),
	"flush-rows": family("rows", PLACES, [...COMMON, SAW.own, SAW.later]),
	"flush-members": family("members", PLACES, COMMON),
	"flush-gates": family("gate", PLACES, [...COMMON, SAW.own, SAW.later]),
	"flush-sets": family(
		"sets",
		["settle"],
		[SAW.heard, SAW.quiet, SAW.yields, SAW.nested, SAW.back, SAW.settle]
	),
	"flush-events": family(
		"events",
		["update", "fixed"],
		[SAW.heard, SAW.split, SAW.inside, SAW.mine, SAW.yields, SAW.nested, SAW.back, SAW.fixed]
	)
};
