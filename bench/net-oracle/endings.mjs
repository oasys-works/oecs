/**
 * The random ends of an update. An `onSet` observer writes, queues commands and ends entities,
 * and structural observers do the same in the flush that follows. The layer holds these rules:
 *
 *   - what an `onSet` observer queues lands in the same update, and structural observers run
 *     for it. No command waits after an update, so `capture()` works right after it,
 *   - an error of that last flush reaches the caller, and the next update runs,
 *   - an `onSet` observer that throws takes the commands of `onSet` with it,
 *   - what the last flush changes is news for `onSet` in the next update,
 *   - a Solid view shows the final value of the update at each grain, in each order of the
 *     plugins. It takes nothing from the observers, and an update that changes nothing
 *     publishes nothing,
 *   - a view that is made in a frame that `ecs.transact` puts back follows the world.
 *
 * The model needs no order inside an update, because everything that the update queued has
 * landed at its end.
 */
import { Difference } from "./entities.mjs";
import { pick } from "./entity_model.mjs";
import { chance, plainFamily, times, upTo } from "./layer.mjs";

const SALT = 0x51c3e8f1;
const ROWS = 4;
const KEYS = ["k0", "k1"];

const SAW = {
	lands: "a command of onSet that nothing flushed",
	ends: "an entity that onSet ends",
	births: "an entity that onSet makes",
	chain: "an observer that writes in the last flush",
	again: "a change of the last flush that the next update reports",
	capture: "a save right after an update",
	throws: "a last flush that throws",
	breaks: "an onSet observer that throws after a command of onSet",
	first: "views that come before the observers",
	last: "views that come after the observers",
	late: "a write in onSet with a view on it",
	calm: "an update that changes nothing, with a view",
	back: "a view from a frame that was put back",
	backs: "a frame that was put back"
};

class PutBack extends Error {}
class Planned extends Error {}

const KINDS = {
	entity: ["component", "entity"],
	archetype: ["component", "archetype"],
	fields: ["fields", "entity"],
	single: ["singleton", "entity"]
};

class EndWorld {
	constructor(lib, made, stats) {
		Object.assign(this, { lib, stats, ...made });
		Object.assign(this, { rows: [], update: 0, value: 0, held: new Set(), fault: null });
		Object.assign(this, { views: [], news: new Map(), told: new Map(), calls: 0, moved: false });
	}

	fail(kind, text) {
		this.fault ??= new Difference(kind, `${kind}, in update ${this.update}: ${text}`);
	}

	build() {
		const { lib, solidFirst } = this;
		const { SCHEDULE } = lib;
		const mark = {
			name: "mark",
			install: (host) => {
				host.onSettle(() => this.settle());
				return {};
			}
		};
		const both = [lib.observers()];
		if (this.kinds.length > 0) both.splice(solidFirst ? 0 : 1, 0, lib.solid());
		const ecs = lib.ECS.create({
			deterministic: true,
			memory: { maxBytes: 4 << 20 },
			onWarn: () => {},
			plugins: [mark, lib.snapshots(), ...both]
		});
		this.ecs = ecs;
		const P = ecs.registerComponent({ x: "i32" }, { name: "P" });
		this.defs = {
			P,
			Q: ecs.registerTag({ name: "Q" }),
			M: ecs.registerTag({ name: "M" }),
			K: ecs.registerTag({ name: "K" })
		};
		for (let i = 0; i < ROWS; i++) {
			const e = ecs.spawn();
			ecs.addComponent(e, P, { x: 0 });
			if (i >= 2) ecs.addComponent(e, this.defs.Q);
			this.rows.push({ e, x: 0, alive: true, off: false });
		}
		this.ids = KEYS.map(() => {
			const e = ecs.spawn();
			ecs.addComponent(e, this.defs.M);
			return e;
		});
		const access = { exclusive: true };
		this.watch.forEach(({ grain, ops }, at) =>
			ecs.observe(P, {
				name: `watch${at}`,
				granularity: grain,
				access,
				onSet: (what, ctx) => {
					if (grain === "entity") this.told.get(at).add(what);
					if (this.ran.has(at)) return;
					this.ran.add(at);
					this.run(ops, ctx, "onSet");
					if (this.frame?.breaks) throw new Planned("an onSet observer throws");
				}
			})
		);
		const key = (_e, ctx) => {
			this.fires++;
			if (this.settled) this.stats.saw(SAW.chain);
			if (this.settled && this.frame?.throws) throw new Planned("the last flush throws");
			this.run(this.keys, ctx, "key");
		};
		ecs.observe(this.defs.K, { name: "key", onAdd: key, onRemove: key, access });
		const system = (phase, name, fn) =>
			ecs.addSystems(
				phase,
				ecs.registerSystem({ name, reads: [], writes: [], exclusive: true, fn })
			);
		system(SCHEDULE.UPDATE, "work", (ctx) => {
			this.run(this.frame?.ops ?? [], ctx, "system");
			if (!this.frame?.makes) return;
			ctx.flush();
			this.makeViews();
		});
		system(SCHEDULE.POST_UPDATE, "end", () => {
			if (this.frame?.fails === "phase") throw new PutBack("a frame that the case ends");
		});
		if (!this.late) this.makeViews();
	}

	makeViews() {
		const { P } = this.defs;
		const { solid } = this.ecs;
		for (const kind of this.kinds) {
			const [verb, granularity] = KINDS[kind];
			const view =
				verb === "singleton"
					? solid.singleton(P, this.rows[0].e, ["x"])
					: verb === "fields"
						? solid.fields(P, ["x"], { granularity })
						: solid.component(
								P,
								(row) => {
									this.calls++;
									return { x: row.field("x") };
								},
								{ granularity }
							);
			this.views.push({ kind, view });
		}
	}

	settle() {
		this.settled = true;
		this.due = this.news;
		this.news = new Map();
	}

	/** Do the steps in the engine and in the model. */
	run(ops, ctx, by) {
		const { ecs, rows, defs, stats } = this;
		for (const op of ops) {
			const row = rows[op.row % rows.length];
			const lives = row !== undefined && ecs.isAlive(row.e) && ecs.hasComponent(row.e, defs.P);
			if (op.op !== "spawn" && op.op !== "poke" && op.op !== "flush" && !lives) continue;
			if (by === "onSet" && op.op !== "write") this.queued = op.op !== "flush";
			this.moved = true;
			if (op.op === "flush") this.waits.length = 0;
			switch (op.op) {
				case "write":
					row.x = ++this.value;
					ctx.setField(row.e, defs.P, "x", row.x);
					if (by !== "onSet") this.news.set(row, by === "key" && this.settled);
					else if (this.kinds.length > 0) stats.saw(SAW.late);
					break;
				case "kill":
					ctx.commands.despawn(row.e);
					row.alive = false;
					if (by === "onSet") this.waits.push([op.op, () => !ecs.isAlive(row.e)]);
					if (by === "onSet") stats.saw(SAW.ends);
					break;
				case "off":
				case "on":
					ctx.commands[op.op === "off" ? "disable" : "enable"](row.e);
					row.off = op.op === "off";
					row.toggled = this.update;
					break;
				case "spawn": {
					const x = ++this.value;
					const e = ctx.commands.spawn(defs.P({ x }));
					rows.push({ e, x, alive: true, off: false });
					if (by === "onSet") stats.saw(SAW.births);
					if (by === "onSet") this.waits.push([op.op, () => ecs.isAlive(e)]);
					break;
				}
				case "poke": {
					const e = this.ids[op.key];
					const had = ecs.hasComponent(e, defs.K);
					if (by === "onSet") this.waits.push([op.op, () => ecs.hasComponent(e, defs.K) !== had]);
					if (this.held.delete(op.key)) ctx.commands.remove(e, defs.K);
					else {
						this.held.add(op.key);
						ctx.commands.add(e, defs.K);
					}
					break;
				}
				case "flush":
					ctx.flush();
					break;
				default:
					throw new Error(`no step ${op.op}`);
			}
		}
	}

	play() {
		this.fires = 0;
		this.waits = [];
		this.ran = new Set();
		this.told = new Map(this.watch.map((_, at) => [at, new Set()]));
		this.build();
		this.ecs.startup();
		for (const frame of this.frames) {
			if (!this.turn(frame)) return;
			if (this.fault !== null) throw this.fault;
		}
	}

	turn(frame) {
		const { ecs, stats } = this;
		this.update++;
		stats.ops++;
		Object.assign(this, { frame, settled: false, moved: false, queued: false, ran: new Set() });
		this.waits = [];
		this.told = new Map(this.watch.map((_, at) => [at, new Set()]));
		this.due = new Map();
		const { calls } = this;
		const cells = this.cells();
		if (frame.fails) return this.backs();
		let error = null;
		try {
			ecs.update(1);
		} catch (err) {
			error = err;
		}
		if (error !== null) return this.thrown(error);
		if (frame.breaks && this.ran.size > 0) this.fail("an error that is lost", "onSet threw it");
		if (this.queued) stats.saw(SAW.lands);
		if (frame.capture) this.capture();
		this.rowsLand();
		this.reports();
		this.shows();
		if (!this.moved && !this.undone && this.views.length > 0) {
			stats.saw(SAW.calm);
			if (this.calls !== calls || this.cells().some((one, i) => one !== cells[i]))
				this.fail("a publish of an update that changed nothing", "a view ran or gave a new value");
		}
		this.undone = false;
		return true;
	}

	/** The last flush threw. Nothing waits, and the world runs on. */
	thrown(error) {
		if (!(error instanceof Planned)) throw error;
		this.stats.saw(this.frame.breaks ? SAW.breaks : SAW.throws);
		const landed = this.frame.breaks ? this.waits.find(([, test]) => test()) : undefined;
		if (landed !== undefined)
			this.fail("a command of an onSet that threw", `its ${landed[0]} landed`);
		this.capture();
		this.frame = { ops: [] };
		this.ran = new Set(this.watch.keys());
		this.ecs.update(1);
		if (this.fault !== null) throw this.fault;
		return false;
	}

	/** A frame that `transact` puts back takes the model back with it. */
	backs() {
		const { ecs, stats, views } = this;
		const { length } = views;
		const rows = this.rows.map((row) => ({ ...row }));
		const marks = [...this.news].map(([row, mark]) => [this.rows.indexOf(row), mark]);
		const held = new Set(this.held);
		let error = null;
		try {
			ecs.transact(1);
		} catch (err) {
			error = err;
		}
		if (!(error instanceof PutBack)) throw error ?? new Error("transact() lost the error");
		stats.saw(SAW.backs);
		// No rule says whether the next update publishes what the view shows already.
		this.undone = true;
		if (views.length > length) stats.saw(SAW.back);
		Object.assign(this, { rows, held });
		this.news = new Map(marks.map(([at, mark]) => [rows[at], mark]));
		this.shows();
		return true;
	}

	capture() {
		this.stats.saw(SAW.capture);
		this.stats.checks++;
		try {
			this.ecs.snapshots.capture();
		} catch (error) {
			this.fail("a save after an update", `capture() threw ${error.category ?? error}`);
		}
	}

	living() {
		return this.rows.filter(({ alive }) => alive);
	}

	rowsLand() {
		const { ecs, defs, stats } = this;
		const kind = "a command that did not land";
		this.rows.forEach(({ e, x, alive, off }, at) => {
			stats.checks++;
			if (ecs.isAlive(e) !== alive) this.fail(kind, `row ${at} is ${alive ? "dead" : "alive"}`);
			if (!alive || !ecs.isAlive(e)) return;
			if (!ecs.hasComponent(e, defs.P)) this.fail(kind, `row ${at} has no P`);
			else if (ecs.isDisabled(e) !== off) this.fail(kind, `row ${at} is ${off ? "on" : "off"}`);
			else if (ecs.getField(e, defs.P, "x") !== x) this.fail("a value", `row ${at} is not ${x}`);
		});
	}

	reports() {
		for (const [at, { grain }] of this.watch.entries()) {
			if (grain !== "entity") continue;
			const told = this.told.get(at);
			for (const [row, chained] of this.due) {
				if (!row.alive || row.off || row.toggled === this.update) continue;
				this.stats.checks++;
				if (chained) this.stats.saw(SAW.again);
				if (told.has(row.e)) continue;
				const kind = chained
					? "a change of the last flush that onSet missed"
					: "a change that onSet missed";
				this.fail(kind, `watch${at} did not get row ${this.rows.indexOf(row)}`);
			}
		}
	}

	cells() {
		return this.views.flatMap(({ kind, view }) =>
			kind === "single" ? [view.value.x] : this.living().map(({ e }) => view.cell(e)())
		);
	}

	shows() {
		if (this.views.length === 0) return;
		this.stats.saw(this.solidFirst ? SAW.first : SAW.last);
		const shown = this.living().filter(({ off }) => !off);
		for (const { kind, view } of this.views) {
			this.stats.checks++;
			const what = `a view of the ${kind} kind`;
			if (kind === "single") {
				const [row] = this.rows;
				const want = row.alive && !row.off ? row.x : 0;
				if (view.value.x !== want)
					this.fail(`an old value in ${what}`, `it shows ${view.value.x}, want ${want}`);
				continue;
			}
			const keys = [...view.keys()].sort((a, b) => a - b).join();
			const want = shown.map(({ e }) => e).sort((a, b) => a - b);
			if (keys !== want.join())
				this.fail(`the keys of ${what}`, `they are [${keys}], want [${want.join()}]`);
			for (const { e, x } of shown) {
				const got = view.cell(e)()?.x;
				if (got !== x) this.fail(`an old value in ${what}`, `it shows ${got}, want ${x}`);
			}
		}
	}
}

const row = (rand) => upTo(rand, 6);
const STEPS = {
	write: (rand) => ({ op: "write", row: row(rand) }),
	poke: (rand) => ({ op: "poke", key: upTo(rand, KEYS.length) }),
	kill: (rand) => ({ op: "kill", row: row(rand) }),
	spawn: () => ({ op: "spawn" }),
	off: (rand) => ({ op: "off", row: row(rand) }),
	on: (rand) => ({ op: "on", row: row(rand) }),
	flush: () => ({ op: "flush" })
};
const WORK = ["write", "write", "poke", "kill", "spawn", "off", "on"];
const steps = (rand, n, names) => times(n, () => STEPS[pick(rand, names)](rand));

function make({ views = false, backs = false, watched = Object.keys(STEPS) }) {
	return (rand) => {
		const some = Object.keys(KINDS).filter(() => chance(rand, 0.5));
		const kinds = !views ? [] : some.length > 0 ? some : ["entity"];
		const count = 3 + upTo(rand, 4);
		return {
			solidFirst: chance(rand, 0.5),
			late: backs,
			kinds,
			watch: times(backs ? 0 : 1 + upTo(rand, 2), () => ({
				grain: chance(rand, 0.7) ? "entity" : "archetype",
				ops: steps(rand, 1 + upTo(rand, 2), watched)
			})),
			keys: steps(rand, 1 + upTo(rand, 2), ["write", "write", "spawn", "kill"]),
			frames: times(count, (i) => ({
				ops: chance(rand, 0.25) ? [] : steps(rand, 1 + upTo(rand, 3), WORK),
				capture: chance(rand, 0.5),
				makes: backs && i === 0,
				fails: (backs && i === 0) || chance(rand, 0.1) ? "phase" : null,
				throws: !views && i === count - 1 && chance(rand, 0.4),
				breaks: !views && i === count - 1 && chance(rand, 0.3)
			}))
		};
	};
}

const family = (options, needs) =>
	plainFamily({
		salt: SALT,
		seeds: 150,
		make: make(options),
		play: (lib, made, stats) => new EndWorld(lib, made, stats).play(),
		needs
	});
const COMMON = [SAW.lands, SAW.ends, SAW.births, SAW.chain, SAW.again, SAW.capture, SAW.backs];

export const ENDING_FAMILIES = {
	endings: family({}, [...COMMON, SAW.throws, SAW.breaks]),
	finals: family({ views: true, watched: ["write"] }, [SAW.first, SAW.last, SAW.late, SAW.calm]),
	"final-flushes": family({ views: true }, [...COMMON, SAW.first, SAW.last, SAW.late]),
	"undone-views": family({ views: true, backs: true }, [SAW.back, SAW.first, SAW.last])
};
