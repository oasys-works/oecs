/**
 * Random histories that the net never makes: a load into a later world, a frame that
 * throws outside `transact`, and an undo of a chain of edits.
 *
 * The net replays one correct program, so its checks see only the states that program
 * reaches. Each arm here takes its expected value from a second run or from the start
 * of the same run. So a bug that both runs share stays hidden here.
 */
import { rng } from "./spec.mjs";
import { fail } from "./driver.mjs";

const STEP = 1 / 64;
const seedOf = (seed, tick) =>
	(Math.imul(seed, 0x9e3779b1) ^ Math.imul(tick + 1, 0x85ebca6b)) >>> 0;
const pick = (rand, list) => list[Math.floor(rand() * list.length)];

function same(where, name, got, want) {
	const g = JSON.stringify(got);
	const w = JSON.stringify(want);
	if (g !== w) fail(`${where} [ecs]`, `${name}: got ${g.slice(0, 400)}, want ${w.slice(0, 400)}`);
}

function baseWorld(lib, memory) {
	const ecs = lib.ECS.create({
		deterministic: true,
		fixedTimestep: STEP,
		memory: { entities: 16384, columnCapacity: 16, maxBytes: 16 << 20, ...memory },
		plugins: [lib.relations(), lib.observers(), lib.events(), lib.snapshots()]
	});
	return {
		ecs,
		P: ecs.registerComponent({ id: "i32", x: "i32" }, { name: "P" }),
		Q: ecs.registerComponent({ q: "i32" }, { name: "Q" }),
		T: ecs.registerComponent({}, { name: "T" }),
		J: ecs.registerComponent({ j: "i32" }, { name: "J" }),
		S: ecs.registerComponent({ s: "i32" }, { name: "S", storage: "sparse" }),
		One: ecs.relations.register(),
		Many: ecs.relations.register({ multi: true })
	};
}

function listOf(query) {
	const out = [];
	query.forEachEntity((e) => out.push(e));
	return out;
}

// ── a load into a later world ───────────────────────────────────────────────
function rewindWorld(lib, seed, memory) {
	const w = baseWorld(lib, memory);
	const { ecs, P, Q, T, S, One, Many } = w;
	const queue = lib.installHostCommands(ecs);
	const all = ecs.query(P).includeDisabled();
	const changed = ecs.query(P).changed(P);
	w.queue = queue;
	w.seed = seed;
	w.tick = 0;
	w.changed = [];
	w.onSet = [];
	w.onSetArchetypes = 0;
	ecs.observe(P, {
		granularity: "entity",
		onSet: (e) => w.onSet.push(e),
		access: { reads: [P] }
	});
	ecs.observe(P, {
		granularity: "archetype",
		onSet: () => w.onSetArchetypes++,
		access: { reads: [P] }
	});
	const system = (phase, fn) =>
		ecs.addSystems(phase, ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn }));
	system(lib.SCHEDULE.PRE_UPDATE, () => {
		changed.forEachColumns((cols, count) => {
			const ticks = cols.ticksRead(P);
			const ids = cols.read(P).id;
			for (let i = 0; i < count; i++) if (ticks[i] > cols.since) w.changed.push(ids[i]);
		});
	});
	system(lib.SCHEDULE.UPDATE, (ctx) => {
		const rand = rng(seedOf(w.seed, w.tick));
		const live = listOf(all);
		// The value depends on the order of each loop, so an order that a load lost
		// becomes state and spreads.
		let place = 1;
		const mix = (e) => {
			place++;
			if (rand() < 0.5) ecs.setField(e, P, "x", (ecs.getField(e, P, "x") * 31 + place) % 65521);
		};
		listOf(ecs.query(P, S)).forEach(mix);
		listOf(ecs.query(P).andRelation(One)).forEach(mix);
		if (live.length > 0) {
			const hub = pick(rand, live);
			const sources = [];
			ecs.relations.forEachSource(hub, Many, (e) => sources.push(e));
			ecs.relations.forEachSource(hub, One, (e) => sources.push(e));
			sources.forEach(mix);
		}
		const dead = new Set();
		for (let i = 0; i < 6; i++) {
			const e = live.length > 0 ? pick(rand, live) : null;
			const roll = rand();
			if (e === null || roll < 0.3) {
				ctx.commands.spawn(P({ id: Math.floor(rand() * 1e6), x: i }));
			} else if (dead.has(e)) {
				continue;
			} else if (roll < 0.42) {
				dead.add(e);
				ctx.commands.despawn(e);
			} else if (roll < 0.56) {
				if (ecs.hasComponent(e, Q)) ctx.commands.remove(e, Q);
				else ctx.commands.add(e, Q, { q: i });
			} else if (roll < 0.64) {
				if (ecs.hasComponent(e, T)) ctx.commands.remove(e, T);
				else ctx.commands.add(e, T);
			} else if (roll < 0.7) {
				if (ecs.isDisabled(e)) ctx.commands.enable(e);
				else ctx.commands.disable(e);
			}
		}
	});
	w.step = () => {
		w.changed = [];
		w.onSet = [];
		w.onSetArchetypes = 0;
		const rand = rng(seedOf(w.seed ^ 0x51ed270b, w.tick));
		const live = listOf(all);
		for (let i = 0; i < 4 && live.length > 0; i++) {
			const e = pick(rand, live);
			const target = pick(rand, live);
			const roll = rand();
			if (roll < 0.35) {
				if (ecs.hasSparse(e, S)) ecs.removeComponent(e, S);
				else ecs.addComponent(e, S, { s: i });
			} else if (roll < 0.6) ecs.relations.add(e, One, target);
			else if (roll < 0.85) ecs.relations.add(e, Many, target);
			else ecs.relations.remove(e, One);
		}
		if (live.length > 0) queue.setField(pick(rand, live), P, "x", w.tick);
		ecs.update(STEP);
		w.tick++;
	};
	w.state = () => {
		const rows = listOf(all);
		return {
			hash: ecs.snapshots.stateHash(),
			rows: rows.map((e) => [e, ecs.getField(e, P, "id"), ecs.getField(e, P, "x")]),
			disabled: rows.filter((e) => ecs.isDisabled(e)),
			sparse: listOf(ecs.query(P, S)),
			one: listOf(ecs.query(P).andRelation(One)),
			sources: rows.map((e) => {
				const out = [];
				ecs.relations.forEachSource(e, One, (s) => out.push(s));
				ecs.relations.forEachSource(e, Many, (s) => out.push(-s));
				return out;
			}),
			onSet: w.onSet,
			onSetArchetypes: w.onSetArchetypes
		};
	};
	w.ids = () =>
		listOf(ecs.query(P))
			.map((e) => ecs.getField(e, P, "id"))
			.sort((a, b) => a - b);
	ecs.startup();
	return w;
}

/**
 * Save at one tick, run on, and load that save into three worlds: the same world, later
 * and larger, a new world, and a world with another past. Each then runs the ticks after
 * the save again, and each tick must equal the first run, with the order of each loop.
 */
export function rewindHistory(lib, seed, { ticks = 40, saveAt = 20, grow = 1500, memory } = {}) {
	const where = `rewind, seed ${seed}`;
	const first = rewindWorld(lib, seed, memory);
	const trace = [];
	let save = null;
	let loaded = null;
	for (let t = 0; t < ticks; t++) {
		if (t === saveAt) {
			save = first.ecs.snapshots.capture();
			loaded = first.state();
			loaded.onSet = [];
			loaded.onSetArchetypes = 0;
			loaded.ids = first.ids();
		}
		first.step();
		trace.push({ state: first.state(), changed: first.changed.slice().sort((a, b) => a - b) });
	}
	const stats = { ticks: 0, grownRows: 0, archetypes: 0, joinedOutOfOrder: 0 };
	const sorted = loaded.sparse.slice().sort((a, b) => (a & 0xfffff) - (b & 0xfffff));
	if (JSON.stringify(sorted) !== JSON.stringify(loaded.sparse)) stats.joinedOutOfOrder++;

	const disturb = (w) => {
		const { ecs, P, J, S } = w;
		const before = ecs.archetypeCount;
		for (let i = 0; i < grow; i++) {
			const e = ecs.spawnBundle(P({ id: -1, x: i }), J({ j: i }));
			if (i % 7 === 0) ecs.addComponent(e, S, { s: i });
		}
		stats.grownRows += grow;
		stats.archetypes += ecs.archetypeCount - before;
		for (const e of listOf(ecs.query(P)).slice(0, 40)) w.queue.despawn(e);
	};
	const other = rewindWorld(lib, seed ^ 0x2f, memory);
	for (let t = 0; t < 9; t++) other.step();
	disturb(first);
	disturb(other);
	for (const [name, w] of [
		["the same world, later", first],
		["a new world", rewindWorld(lib, seed, memory)],
		["a world with another past", other]
	]) {
		w.ecs.snapshots.restore(save);
		w.seed = seed;
		w.tick = saveAt;
		w.onSet = [];
		w.onSetArchetypes = 0;
		const got = w.state();
		for (const key of Object.keys(got)) {
			same(where, `${key} after the load into ${name}`, got[key], loaded[key]);
		}
		for (let t = saveAt; t < ticks; t++) {
			w.step();
			const at = `${where} tick ${t} after the load into ${name}`;
			const state = w.state();
			for (const key of Object.keys(state)) same(at, key, state[key], trace[t].state[key]);
			const changed = w.changed.slice().sort((a, b) => a - b);
			// The first tick after a load reports each loaded row one time.
			same(at, "changed()", changed, t === saveAt ? loaded.ids : trace[t].changed);
			stats.ticks++;
		}
	}
	return stats;
}

// ── a frame that throws ─────────────────────────────────────────────────────
export const FRAME_FAULTS = ["fixed", "pre", "update", "post", "observer", "host"];
const PHASES = ["fixed", "pre", "update", "post"];

function frameWorld(lib) {
	const w = baseWorld(lib);
	const { ecs, P, Q } = w;
	const queue = lib.installHostCommands(ecs);
	const Note = lib.eventKey("Note");
	ecs.events.register(Note, ["n"]);
	const byId = new Map();
	const error = new Error("injected fault");
	Object.assign(w, { queue, error, plan: null, ran: [], notes: [], has: new Set(), calls: 0 });
	w.log = [];
	ecs.observe(Q, {
		onAdd: (e) => {
			if (w.has.has(e)) w.log.push(`onAdd ran again for ${e}`);
			w.has.add(e);
			if (w.plan?.fault === "observer" && w.calls++ === w.plan.at) throw error;
		},
		onRemove: (e) => {
			if (!w.has.delete(e)) w.log.push(`onRemove ran with no onAdd for ${e}`);
		},
		access: { reads: [Q] }
	});
	const system = (phase, fn) =>
		ecs.addSystems(phase, ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn }));
	const { FIXED_UPDATE, PRE_UPDATE, UPDATE, POST_UPDATE } = lib.SCHEDULE;
	[FIXED_UPDATE, PRE_UPDATE, UPDATE, POST_UPDATE].forEach((phase, i) => {
		const name = PHASES[i];
		system(phase, (ctx) => {
			const { plan } = w;
			if (plan.stopBefore !== null && i >= plan.stopBefore) return;
			w.ran.push(name);
			w.index();
			for (const { id, x } of plan.phases[name].writes) {
				if (byId.has(id)) ecs.setField(byId.get(id), P, "x", x);
			}
			if (plan.dropCommands === name) return;
			for (const op of plan.phases[name].commands) {
				const e = byId.get(op.id);
				if (op.kind === "spawn") {
					const made = ctx.commands.spawn(P({ id: op.id, x: 0 }));
					if (op.q) ctx.commands.add(made, Q, { q: op.id });
				} else if (e === undefined) continue;
				else if (op.kind === "despawn") ctx.commands.despawn(e);
				else if (op.kind === "toggle") {
					if (ecs.isDisabled(e)) ctx.commands.enable(e);
					else ctx.commands.disable(e);
				} else if (ecs.hasComponent(e, Q)) ctx.commands.remove(e, Q);
				else ctx.commands.add(e, Q, { q: op.id });
			}
			ctx.emit(Note, { n: plan.tick });
			if (plan.fault === name) throw error;
		});
	});
	system(POST_UPDATE, (ctx) => {
		if (w.plan.stopBefore !== null) return;
		w.notes = [...ctx.readEvents(Note).n];
	});
	w.index = () => {
		byId.clear();
		for (const e of listOf(ecs.query(P).includeDisabled())) byId.set(ecs.getField(e, P, "id"), e);
		return byId;
	};
	w.state = () =>
		[...w.index()]
			.sort((a, b) => a[0] - b[0])
			.map(([id, e]) => [
				id,
				ecs.getField(e, P, "x"),
				ecs.hasComponent(e, Q) ? ecs.getField(e, Q, "q") : null,
				ecs.isDisabled(e),
				w.has.has(e)
			]);
	ecs.startup();
	return w;
}

/**
 * Two worlds get one plan. In the first, some frames throw. The second never throws, and
 * its plan leaves out what the failed frame must drop: the commands of the phase that
 * threw, and the phases behind it. The two must be equal after each frame.
 *
 * The worlds are compared through `P.id`, because a dropped spawn uses an entity id.
 */
export function frameHistory(lib, seed, { ticks = 60 } = {}) {
	const faulty = frameWorld(lib);
	const control = frameWorld(lib);
	const rand = rng(seedOf(seed, 0));
	const faults = new Map();
	let nextId = 1;
	let late = [];
	let fixedRuns = 0;
	for (let tick = 0; tick < ticks; tick++) {
		const where = `frame, seed ${seed} tick ${tick}`;
		let fault = rand() < 0.4 ? pick(rand, FRAME_FAULTS) : null;
		const ids = [...control.index().keys()];
		const phases = {};
		for (const name of PHASES) {
			const commands = [];
			const used = new Set();
			for (let i = 0; i < 4; i++) {
				const roll = rand();
				const id = ids.length > 0 ? pick(rand, ids) : 0;
				if (roll < 0.4 || ids.length === 0) {
					commands.push({ kind: "spawn", id: nextId++, q: rand() < 0.5 });
				} else if (!used.has(id)) {
					used.add(id);
					// A callback that throws also drops the destroys and the toggles of its
					// flush, and the control cannot say that, so such a tick has none.
					const wide = fault !== "observer";
					const kind = wide && roll < 0.5 ? "despawn" : wide && roll < 0.65 ? "toggle" : "flip";
					commands.push({ kind, id });
				}
			}
			const writes = ids.length === 0 ? [] : [{ id: pick(rand, ids), x: tick }];
			phases[name] = { commands, writes };
		}
		const at = Math.floor(rand() * 3);
		const host = [0, 1, 2, 3].map(() => nextId++);
		const push = (w, id, onSpawned) =>
			w.queue.spawn(
				[lib.spawnEntry(w.P, { id, x: -1 }), lib.spawnEntry(w.Q, { q: id })],
				onSpawned
			);
		host.forEach((id, i) => {
			push(faulty, id, () => {
				if (fault === "host" && i === at) throw faulty.error;
			});
		});
		const plan = { tick, phases, fault, at, stopBefore: null, dropCommands: null };
		for (const w of [faulty, control]) {
			w.ran = [];
			w.notes = [];
			w.calls = 0;
		}
		faulty.plan = plan;
		let thrown = null;
		try {
			faulty.ecs.update(STEP);
		} catch (err) {
			thrown = err;
		}
		if (thrown !== null && thrown !== faulty.error) throw thrown;
		// An observer fault with too few calls does not fire.
		if (fault === "observer" && thrown === null) fault = null;
		if ((thrown === null) !== (fault === null)) {
			fail(
				`${where} [ecs]`,
				`the frame ${thrown === null ? "did not throw" : "threw"} at ${fault}`
			);
		}
		const mirror = { ...plan, fault: null };
		if (fault !== null) mirror.stopBefore = faulty.ran.length;
		if (PHASES.includes(fault)) mirror.dropCommands = fault;
		// The queue drains at the head of PRE_UPDATE. So a throw in the fixed loop leaves
		// it full, and a throw in PRE_UPDATE drops what it drained, as commands of that phase.
		const queued = [...late, ...host];
		const reached = fault === "host" || faulty.ran.length > 1;
		const taken = !reached ? 0 : fault === "host" ? late.length + at + 1 : queued.length;
		late = queued.slice(taken);
		if (fault !== "pre") queued.slice(0, taken).forEach((id) => push(control, id));
		control.plan = mirror;
		control.ecs.update(STEP);
		fixedRuns++;
		if (fault !== null) faults.set(fault, (faults.get(fault) ?? 0) + 1);
		same(where, `the world after a fault at ${fault}`, faulty.state(), control.state());
		same(where, "the phases that ran", faulty.ran, control.ran);
		same(where, "the calls of the observers", faulty.log, []);
		same(where, "the queued host commands", faulty.queue.pendingCount, late.length);
		same(where, "the entity count", faulty.ecs.entityCount, control.ecs.entityCount);
		if (fault === null) {
			const want = PHASES.map(() => tick);
			// A frame that threw leaves no events, so the last good run was one good frame ago.
			same(where, "the events since the last run of the reader", faulty.notes, want);
		}
	}
	return { faults, ticks: fixedRuns };
}

// ── an undo of a chain of edits ─────────────────────────────────────────────
/** The edits of each history. `plain` holds what works today, and each other entry
 * reaches one open finding of `docs/API_AUDIT.md`. */
export const UNDO_CASES = {
	plain: {},
	"SAFE-63": { cleared: true },
	"SAFE-64": { despawn: true },
	"SAFE-65": { stacked: true },
	"SAFE-66": { redundant: true },
	all: { despawn: true, stacked: true, redundant: true }
};

function undoWorld(lib, recorder) {
	const w = baseWorld(lib);
	const { ecs, P, Q, T, S, One, Many } = w;
	w.Child = ecs.relations.register({ onDeleteTarget: "delete" });
	w.queue = lib.installHostCommands(ecs, { recorder });
	const made = [];
	for (let id = 0; id < 8; id++) {
		const e = ecs.spawnBundle(P({ id, x: id * 10 }));
		if (id % 2 === 0) ecs.addComponent(e, Q, { q: id });
		if (id % 3 === 0) ecs.addComponent(e, S, { s: id });
		if (id % 4 === 1) ecs.addComponent(e, T);
		if (id % 4 === 0) ecs.disable(e);
		if (id > 0) ecs.relations.add(e, One, made[id - 1]);
		if (id > 1) ecs.relations.add(e, Many, made[0]).add(e, Many, made[id - 1]);
		if (id === 3 || id === 5) ecs.relations.add(e, w.Child, made[id - 2]);
		made.push(e);
	}
	return w;
}

/** Make random edits, undo them all, and redo them all. The world must equal its start,
 * and then its end, read through `P.id` because an undone despawn makes a new entity. A
 * replay of the recorded session must give the same hash for each frame. */
export function undoHistory(lib, seed, { edits = 12, ...allow } = {}) {
	const where = `undo ${Object.keys(allow).join("+") || "plain"}, seed ${seed}`;
	const recorder = new lib.HostCommandRecorder();
	const { ecs, P, Q, T, S, One, Many, Child, queue } = undoWorld(lib, recorder);
	const editor = new lib.Editor(queue, (e, def, field) => ecs.tryGetField(e, def, field));
	const rand = rng(seedOf(seed, 1));
	const rows = () => listOf(ecs.query(P).includeDisabled());
	const idOf = (e) => ecs.getField(e, P, "id");
	const names = (e, def) =>
		ecs.relations
			.targetsOf(e, def)
			.map(idOf)
			.sort((a, b) => a - b);
	const state = () =>
		rows()
			.map((e) => [
				idOf(e),
				ecs.getField(e, P, "x"),
				ecs.tryGetField(e, Q, "q") ?? null,
				ecs.tryGetField(e, S, "s") ?? null,
				ecs.hasComponent(e, T),
				ecs.isDisabled(e),
				...[One, Many, Child].map((def) => names(e, def))
			])
			.sort((a, b) => a[0] - b[0]);
	const hashes = [];
	const settle = () => {
		ecs.update(STEP);
		hashes.push(ecs.snapshots.stateHash());
	};
	const met = { disabledDespawn: 0, linkedDespawn: 0, cascade: 0, respawnEdited: 0 };
	const back = new Set();
	ecs.startup();
	settle();
	const start = state();
	let nextId = 100;
	if (allow.cleared) {
		editor.spawn([lib.spawnEntry(P, { id: nextId++, x: 0 })]);
		const e = rows()[0];
		editor.setField(e, P, "x", 7);
		queue.clear();
		const waiting = editor.pendingField(e, P, "x") ?? null;
		same(where, "pendingField after the queue was cleared", waiting, null);
	}
	for (let i = 0; i < edits; i++) {
		const e = pick(rand, rows());
		const roll = e === undefined ? 0 : rand();
		if (e !== undefined && roll >= 0.2 && back.has(idOf(e))) met.respawnEdited++;
		if (roll < 0.2) {
			back.add(nextId);
			editor.spawn([lib.spawnEntry(P, { id: nextId++, x: i })]);
		} else if (allow.despawn && roll < 0.4) {
			if (ecs.isDisabled(e)) met.disabledDespawn++;
			if (ecs.relations.sourcesOf(e, Child).length > 0) met.cascade++;
			if (names(e, One).length > 0 || ecs.relations.sourcesOf(e, One).length > 0)
				met.linkedDespawn++;
			editor.despawn(e);
		} else if (roll < 0.55) editor.setField(e, P, "x", 1000.5 + i);
		else if (roll < 0.75) {
			const [def, field] = rand() < 0.5 ? [Q, "q"] : [S, "s"];
			const held = ecs.tryGetField(e, def, field) !== undefined;
			if (allow.stacked && held) {
				const pair = (tx) => {
					tx.setField(e, def, field, 2000 + i);
					tx.remove(e, def);
				};
				if (rand() < 0.5) editor.transaction(pair);
				else pair(editor);
			} else if (allow.redundant || !held) editor.add(e, def, { [field]: 3000 + i });
			else editor.remove(e, def);
		} else if (allow.redundant ? rand() < 0.5 : !ecs.isDisabled(e)) editor.disable(e);
		else editor.enable(e);
		settle();
		for (const r of rows())
			same(where, "pendingField after the frame", editor.pendingField(r, P, "x") ?? null, null);
	}
	const end = state();
	const steps = editor.depths().undo;
	while (editor.undo()) if (!allow.stacked) settle();
	settle();
	same(where, "the world after each edit is undone", state(), start);
	if (!allow.cleared) {
		while (editor.redo()) if (!allow.stacked) settle();
		settle();
		same(where, "the world after each edit is redone", state(), end);
		while (editor.undo()) if (!allow.stacked) settle();
		settle();
		same(where, "the world after the second undo", state(), start);
	}
	const twin = undoWorld(lib);
	const log = lib.deserializeCommandLog(lib.serializeCommandLog(recorder.log()));
	const replayed = lib.replayCommandLog(twin.ecs, twin.queue, log).stateHashes;
	same(where, "the hash of each frame of a replay", replayed, hashes);
	return { steps, met };
}

// ── a rolled back frame, and the hash after it ──────────────────────────────
/** One world fails a `transact` that makes a new archetype, and its twin does not. Both
 * then make another archetype, and their hashes must stay equal. */
export function rollbackHashHistory(lib, seed) {
	const twin = () => {
		const w = baseWorld(lib);
		w.bad = false;
		w.e = w.ecs.spawnBundle(w.P({ id: seed, x: 0 }));
		const fn = (ctx) => {
			if (!w.bad) return;
			ctx.commands.add(w.e, w.Q, { q: seed });
			ctx.flush();
			throw new Error("injected fault");
		};
		w.ecs.addSystems(
			lib.SCHEDULE.UPDATE,
			w.ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn })
		);
		w.ecs.startup();
		return w;
	};
	const [clean, failed] = [twin(), twin()];
	failed.bad = true;
	try {
		failed.ecs.transact(STEP);
	} catch {
		failed.bad = false;
	}
	const hashes = () => [failed, clean].map((w) => w.ecs.snapshots.stateHash());
	const where = `rollback hash, seed ${seed}`;
	const [a, b] = hashes();
	same(where, "stateHash after the rollback", a, b);
	const orders = [failed, clean].map((w) => {
		w.ecs.addComponent(w.e, w.J, { j: seed });
		w.ecs.addComponent(w.ecs.spawnBundle(w.P({ id: 0, x: 0 })), w.Q, { q: 0 });
		return listOf(w.ecs.query(w.P));
	});
	same(where, "the loop order after the next new archetypes", orders[0], orders[1]);
	const [c, d] = hashes();
	same(where, "stateHash after the next new archetypes", c, d);
}

// ── the arms ────────────────────────────────────────────────────────────────
export function historyArms(lib, { seeds = 24 } = {}) {
	const rewind = { ticks: 0, grownRows: 0, archetypes: 0, joinedOutOfOrder: 0 };
	const faults = new Map();
	let undone = 0;
	const met = {};
	for (let seed = 1; seed <= seeds; seed++) {
		const memory = seed % 2 === 0 ? { backing: "shared" } : undefined;
		const r = rewindHistory(lib, seed, { memory });
		for (const key of Object.keys(rewind)) rewind[key] += r[key];
		for (const [k, n] of frameHistory(lib, seed).faults) faults.set(k, (faults.get(k) ?? 0) + n);
		rollbackHashHistory(lib, seed);
		for (const allow of Object.values(UNDO_CASES)) {
			const u = undoHistory(lib, seed, allow);
			undone += u.steps;
			for (const [k, n] of Object.entries(u.met)) met[k] = (met[k] ?? 0) + n;
		}
	}
	const where = "the histories non-vacuity";
	const missing = FRAME_FAULTS.filter((f) => !faults.has(f));
	if (missing.length > 0) fail(where, `no frame threw at: ${missing.join(", ")}`);
	if (rewind.archetypes === 0) fail(where, `no world had a new archetype before its load`);
	if (rewind.joinedOutOfOrder === 0) fail(where, `each sparse store was in the order of the ids`);
	const unmet = Object.keys(met).filter((k) => met[k] === 0);
	if (unmet.length > 0) fail(where, `no undo had: ${unmet.join(", ")}`);
	return { seeds, rewind, faults, undone, met };
}
