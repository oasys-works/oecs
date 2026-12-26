import { describe, expect, it } from "vitest";
import {
	ECS,
	HostCommandRecorder,
	SCHEDULE,
	deserializeCommandLog,
	installHostCommands,
	replayCommandLog,
	serializeCommandLog,
	spawnEntry,
	uninstallHostCommands
} from "../../../core/ecs";
import type { EntityID } from "../../../core/ecs";
import { observers } from "../../observers";
import { relations } from "../../relations";
import { snapshots } from "../../snapshots";
import { Editor } from "../editor";

const STEP = 1 / 60;

function setup(recorder?: HostCommandRecorder) {
	const ecs = ECS.create({ deterministic: true, plugins: [relations(), snapshots()] });
	const Cell = ecs.registerComponent({ id: "i32", x: "i32" });
	const Gem = ecs.registerComponent({ v: "i32" });
	const Note = ecs.registerComponent({ n: "i32" }, { storage: "sparse" });
	const Child = ecs.relations.register({ onDeleteTarget: "delete" });
	const Likes = ecs.relations.register({ multi: true });
	const Keeps = ecs.relations.register({ onDeleteTarget: "keep" });
	const KeepsMany = ecs.relations.register({ multi: true, onDeleteTarget: "keep" });
	const queue = installHostCommands(ecs, { recorder });
	const editor = new Editor(queue, (e, def, field) => ecs.tryGetField(e, def, field));
	const all = ecs.query(Cell).includeDisabled();
	const cells = (): EntityID[] => {
		const out: EntityID[] = [];
		all.forEachEntity((e) => out.push(e));
		return out;
	};
	const find = (id: number): EntityID => {
		const hit = cells().filter((e) => ecs.getField(e, Cell, "id") === id);
		expect(hit.length).toBe(1);
		return hit[0];
	};
	const tick = () => ecs.update(STEP);
	const undo = () => {
		expect(editor.undo()).toBe(true);
		tick();
	};
	const redo = () => {
		expect(editor.redo()).toBe(true);
		tick();
	};
	const make = (id: number, x = 0) => {
		editor.spawn([spawnEntry(Cell, { id, x })]);
		tick();
		return find(id);
	};
	return {
		ecs,
		Cell,
		Gem,
		Note,
		Child,
		Likes,
		Keeps,
		KeepsMany,
		queue,
		editor,
		cells,
		find,
		tick,
		undo,
		redo,
		make
	};
}

/** A started world with a system that throws while `setBad(true)` holds. */
function failing() {
	const w = setup();
	let bad = false;
	const fault = w.ecs.registerSystem({
		reads: [],
		writes: [],
		fn: () => {
			if (bad) throw new Error("injected");
		}
	});
	w.ecs.addSystems(SCHEDULE.UPDATE, fault);
	w.ecs.startup();
	return { ...w, setBad: (on: boolean) => void (bad = on) };
}

function started() {
	const w = setup();
	w.ecs.startup();
	return w;
}

describe("SAFE-63, undo of an edit that never applied", () => {
	it("control: undo of a spawn that applied removes that entity", () => {
		const { make, undo, cells } = started();
		const first = make(1);
		make(2);
		undo();
		expect(cells()).toEqual([first]);
	});

	it("a cleared spawn leaves the first entity alive", () => {
		const { ecs, Cell, queue, editor, make, undo, cells } = started();
		const first = make(1);
		editor.clear();
		editor.spawn([spawnEntry(Cell, { id: 2, x: 0 })]);
		queue.clear();
		undo();
		expect(ecs.isAlive(first)).toBe(true);
		expect(cells()).toEqual([first]);
	});

	// contract: EDITOR-1
	it("a cleared set and a cleared add change nothing", () => {
		const { ecs, Cell, Gem, queue, editor, make, undo } = started();
		const e = make(1, 5);
		ecs.addComponent(e, Gem, { v: 3 });
		editor.setField(e, Cell, "x", 9);
		editor.add(e, Gem, { v: 9 });
		queue.clear();
		ecs.setField(e, Cell, "x", 6);
		undo();
		undo();
		expect(ecs.getField(e, Cell, "x")).toBe(6);
		expect(ecs.tryGetField(e, Gem, "v")).toBe(3);
	});

	// contract: EDITOR-1
	it("a cleared undo leaves the edit in place, and its redo does not apply it twice", () => {
		const { queue, editor, make, redo, undo, cells } = started();
		const e = make(1);
		editor.undo();
		queue.clear();
		redo();
		expect(cells()).toEqual([e]);
		undo();
		expect(cells()).toEqual([]);
	});
});

describe("SAFE-64, undo of the edits of an entity that came back", () => {
	it("control: the edits before a despawn undo when the entity never left", () => {
		const { ecs, Cell, editor, make, tick, undo } = started();
		const e = make(1, 10);
		editor.setField(e, Cell, "x", 20);
		tick();
		undo();
		expect(ecs.getField(e, Cell, "x")).toBe(10);
	});

	// contract: EDITOR-2
	it("the steps before a despawn reach the entity that its undo makes", () => {
		const { ecs, Cell, Gem, editor, make, find, tick, undo, redo, cells } = started();
		const e = make(1, 10);
		editor.setField(e, Cell, "x", 20);
		editor.add(e, Gem, { v: 4 });
		tick();
		editor.despawn(e, [spawnEntry(Cell, { id: 1, x: 20 }), spawnEntry(Gem, { v: 4 })]);
		tick();
		undo();
		expect(ecs.getField(find(1), Gem, "v")).toBe(4);
		undo();
		expect(ecs.hasComponent(find(1), Gem)).toBe(false);
		undo();
		expect(ecs.getField(find(1), Cell, "x")).toBe(10);
		undo();
		expect(cells()).toEqual([]);
		for (let i = 0; i < 3; i++) redo();
		expect(ecs.getField(find(1), Cell, "x")).toBe(20);
		expect(ecs.getField(find(1), Gem, "v")).toBe(4);
		redo();
		expect(cells()).toEqual([]);
	});

	// contract: EDITOR-2
	it("the steps after a spawn reach the entity that its redo makes", () => {
		const { ecs, Cell, editor, make, find, tick, undo, redo } = started();
		const e = make(1, 10);
		editor.setField(e, Cell, "x", 20);
		tick();
		undo();
		undo();
		redo();
		redo();
		expect(find(1)).not.toBe(e);
		expect(ecs.getField(find(1), Cell, "x")).toBe(20);
	});

	// contract: EDITOR-2
	it("an edit made in onSpawned follows the entity too", () => {
		const { ecs, Cell, editor, find, tick, undo, redo } = started();
		let edited = false;
		editor.spawn([spawnEntry(Cell, { id: 1, x: 10 })], (e) => {
			if (edited) return;
			edited = true;
			editor.setField(e, Cell, "x", 20);
		});
		tick();
		tick();
		undo();
		undo();
		redo();
		redo();
		expect(ecs.getField(find(1), Cell, "x")).toBe(20);
	});

	it("a new edit of the entity that came back undoes", () => {
		const { ecs, Cell, editor, make, find, tick, undo } = started();
		const e = make(1, 10);
		editor.despawn(e, [spawnEntry(Cell, { id: 1, x: 10 })]);
		tick();
		undo();
		editor.setField(find(1), Cell, "x", 30);
		expect(editor.pendingField(find(1), Cell, "x")).toBe(30);
		tick();
		undo();
		expect(ecs.getField(find(1), Cell, "x")).toBe(10);
	});
});

describe("SAFE-65, steps that share a frame", () => {
	it("control: a set and a remove undo when each has its own frame", () => {
		const { ecs, Gem, editor, make, tick, undo } = started();
		const e = make(1);
		ecs.addComponent(e, Gem, { v: 1 });
		editor.setField(e, Gem, "v", 2);
		editor.remove(e, Gem, { v: 2 });
		tick();
		undo();
		undo();
		expect(ecs.getField(e, Gem, "v")).toBe(1);
	});

	it("a grouped set and remove undo in one frame", () => {
		const { ecs, Gem, editor, make, tick, undo } = started();
		const e = make(1);
		ecs.addComponent(e, Gem, { v: 1 });
		editor.transaction((tx) => tx.setField(e, Gem, "v", 2).remove(e, Gem, { v: 2 }));
		tick();
		expect(ecs.hasComponent(e, Gem)).toBe(false);
		undo();
		expect(ecs.getField(e, Gem, "v")).toBe(1);
		expect(() => tick()).not.toThrow();
	});

	// contract: COMMAND-10, EDITOR-1
	it("an add and a set in one frame keep the set value", () => {
		const { ecs, Gem, editor, make, tick, undo, redo } = started();
		const e = make(1);
		editor.transaction((tx) => tx.add(e, Gem, { v: 1 }).setField(e, Gem, "v", 2));
		tick();
		expect(ecs.tryGetField(e, Gem, "v")).toBe(2);
		undo();
		expect(ecs.hasComponent(e, Gem)).toBe(false);
		redo();
		expect(ecs.getField(e, Gem, "v")).toBe(2);
	});

	it("many undos and redos in one frame equal the same ones in many frames", () => {
		const { ecs, Cell, Gem, editor, make, find, tick } = started();
		const e = make(1, 10);
		ecs.addComponent(e, Gem, { v: 1 });
		editor.clear();
		editor.setField(e, Gem, "v", 2);
		editor.remove(e, Gem, { v: 2 });
		editor.add(e, Gem, { v: 3 });
		editor.disable(e);
		editor.despawn(e, [spawnEntry(Cell, { id: 1, x: 10 }), spawnEntry(Gem, { v: 3 })]);
		tick();
		while (editor.undo());
		tick();
		expect(ecs.getField(find(1), Gem, "v")).toBe(1);
		expect(ecs.isDisabled(find(1))).toBe(false);
		editor.redo();
		editor.redo();
		editor.redo();
		editor.redo();
		tick();
		expect(ecs.getField(find(1), Gem, "v")).toBe(3);
		expect(ecs.isDisabled(find(1))).toBe(true);
	});
});

describe("SAFE-66, undo gives the state before the edit", () => {
	it("control: disable, enable, add and set undo when each one changed the world", () => {
		const { ecs, Cell, Gem, editor, make, tick, undo } = started();
		const e = make(1, 10);
		editor.disable(e);
		tick();
		undo();
		expect(ecs.isDisabled(e)).toBe(false);
		editor.add(e, Gem, { v: 1 });
		tick();
		undo();
		expect(ecs.hasComponent(e, Gem)).toBe(false);
		editor.setField(e, Cell, "x", 11);
		tick();
		undo();
		expect(ecs.getField(e, Cell, "x")).toBe(10);
	});

	// contract: EDITOR-1
	it("disable of a disabled entity and enable of an enabled one undo to the same state", () => {
		const { ecs, editor, make, tick, undo } = started();
		const [on, off] = [make(1), make(2)];
		ecs.disable(off);
		editor.disable(off);
		editor.enable(on);
		tick();
		undo();
		undo();
		expect(ecs.isDisabled(off)).toBe(true);
		expect(ecs.isDisabled(on)).toBe(false);
	});

	// contract: EDITOR-1
	it("add over a component keeps it, with its old value", () => {
		const { ecs, Gem, Note, editor, make, tick, undo } = started();
		const e = make(1);
		ecs.addComponent(e, Gem, { v: 1 });
		ecs.addComponent(e, Note, { n: 2 });
		editor.transaction((tx) => tx.add(e, Gem, { v: 8 }).add(e, Note, { n: 9 }));
		tick();
		expect(ecs.getField(e, Gem, "v")).toBe(8);
		undo();
		expect(ecs.tryGetField(e, Gem, "v")).toBe(1);
		expect(ecs.tryGetField(e, Note, "n")).toBe(2);
	});

	// contract: COMMAND-4
	it("a spawn and an add keep the values from the call, also for a redo", () => {
		const { ecs, Cell, Gem, editor, find, tick, undo, redo } = started();
		const cell = { id: 1, x: 5 };
		const gem = { v: 6 };
		editor.spawn([spawnEntry(Cell, cell)]);
		cell.x = 50;
		tick();
		editor.add(find(1), Gem, gem);
		gem.v = 60;
		tick();
		expect(ecs.getField(find(1), Cell, "x")).toBe(5);
		expect(ecs.getField(find(1), Gem, "v")).toBe(6);
		undo();
		undo();
		redo();
		redo();
		expect(ecs.getField(find(1), Cell, "x")).toBe(5);
		expect(ecs.getField(find(1), Gem, "v")).toBe(6);
	});

	// contract: EDITOR-1
	it("remove of a missing component adds nothing", () => {
		const { ecs, Gem, editor, make, tick, undo } = started();
		const e = make(1);
		editor.remove(e, Gem, { v: 5 });
		tick();
		undo();
		expect(ecs.hasComponent(e, Gem)).toBe(false);
	});

	it("remove of the last component keeps the disabled state", () => {
		const { ecs, Cell, editor, make, tick, undo } = started();
		const e = make(1);
		ecs.disable(e);
		editor.remove(e, Cell, { id: 1, x: 0 });
		tick();
		undo();
		expect(ecs.isDisabled(e)).toBe(true);
	});

	// contract: EDITOR-3, EDITOR-4
	it("despawn brings back the disabled state, the parent and the links to it", () => {
		const { ecs, Cell, Child, Likes, Keeps, KeepsMany, editor, make, find, tick, undo } = started();
		const [parent, e, fan, other] = [make(1), make(2), make(3), make(4)];
		ecs.relations.add(e, Child, parent);
		ecs.relations.add(e, Likes, parent);
		ecs.relations.add(e, Likes, other);
		ecs.relations.add(fan, Likes, e);
		ecs.relations.add(fan, Likes, other);
		ecs.relations.add(fan, Keeps, e);
		ecs.relations.add(fan, KeepsMany, e);
		ecs.disable(e);
		editor.despawn(e, [spawnEntry(Cell, { id: 2, x: 0 })]);
		tick();
		undo();
		const back = find(2);
		expect(ecs.isDisabled(back)).toBe(true);
		expect(ecs.relations.targetOf(back, Child)).toBe(parent);
		expect(ecs.relations.targetsOf(back, Likes)).toEqual([parent, other]);
		expect(ecs.relations.targetsOf(fan, Likes)).toEqual([back, other].sort((a, b) => a - b));
		expect(ecs.relations.targetOf(fan, Keeps)).toBe(back);
		expect(ecs.relations.targetsOf(fan, KeepsMany)).toEqual([back]);
	});

	// contract: RELATION-20, EDITOR-3
	it("despawn brings back the children that died with it", () => {
		const { ecs, Cell, Gem, Note, Child, editor, make, find, tick, undo, redo, cells } = started();
		const [root, kid, grandkid] = [make(1), make(2, 7), make(3)];
		ecs.relations.add(kid, Child, root);
		ecs.relations.add(grandkid, Child, kid);
		ecs.addComponent(kid, Gem, { v: 5 });
		ecs.addComponent(grandkid, Note, { n: 6 });
		ecs.disable(grandkid);
		editor.setField(kid, Cell, "x", 8);
		editor.despawn(root, [spawnEntry(Cell, { id: 1, x: 0 })]);
		tick();
		expect(cells()).toEqual([]);
		undo();
		expect(cells().length).toBe(3);
		expect(ecs.relations.targetOf(find(2), Child)).toBe(find(1));
		expect(ecs.relations.targetOf(find(3), Child)).toBe(find(2));
		expect(ecs.getField(find(2), Gem, "v")).toBe(5);
		expect(ecs.getField(find(3), Note, "n")).toBe(6);
		expect(ecs.isDisabled(find(3))).toBe(true);
		undo();
		expect(ecs.getField(find(2), Cell, "x")).toBe(7);
		redo();
		redo();
		expect(cells()).toEqual([]);
	});

	// contract: EDITOR-4
	it("a link that something else changed in between stays", () => {
		const { ecs, Cell, Keeps, editor, make, tick, undo } = started();
		const [target, fan, other] = [make(1), make(2), make(3)];
		ecs.relations.add(fan, Keeps, target);
		editor.despawn(target, [spawnEntry(Cell, { id: 1, x: 0 })]);
		tick();
		ecs.relations.add(fan, Keeps, other);
		undo();
		expect(ecs.relations.targetOf(fan, Keeps)).toBe(other);
	});

	it.each([false, true])(
		"set gives the value from just before the edit, with pending read: %s",
		(readPending) => {
			const { ecs, Cell, editor, make, tick, undo } = started();
			const e = make(1, 10);
			editor.setField(e, Cell, "x", 25);
			tick();
			if (readPending) editor.pendingField(e, Cell, "x");
			ecs.setField(e, Cell, "x", 30);
			editor.setField(e, Cell, "x", 40);
			tick();
			undo();
			expect(ecs.getField(e, Cell, "x")).toBe(30);
		}
	);

	// contract: EDITOR-1
	it("a write between the edit and its frame is what undo gives", () => {
		const { ecs, Cell, Gem, editor, make, find, tick, undo } = started();
		const e = make(1, 10);
		ecs.addComponent(e, Gem, { v: 1 });
		editor.setField(e, Cell, "x", 25);
		editor.remove(e, Gem, { v: 1 });
		ecs.setField(e, Cell, "x", 12);
		ecs.setField(e, Gem, "v", 13);
		tick();
		undo();
		undo();
		expect(ecs.getField(find(1), Cell, "x")).toBe(12);
		expect(ecs.getField(find(1), Gem, "v")).toBe(13);
	});
});

describe("SAFE-67, pending ends when the edit lands", () => {
	const build = () => {
		const ecs = new ECS();
		const Num = ecs.registerComponent({ f: "f32", b: "u8", d: "f64" });
		const queue = installHostCommands(ecs);
		const seen = new Map<string, number | undefined>();
		let lag = false;
		const editor = new Editor(queue, (e, def, field) => {
			if (!lag) seen.set(field, ecs.tryGetField(e, def, field));
			return seen.get(field);
		});
		const e = ecs.spawnBundle(Num({ f: 0, b: 1, d: 0 }));
		ecs.startup();
		const tick = () => ecs.update(STEP);
		return { ecs, Num, editor, e, tick, setLag: (on: boolean) => (lag = on) };
	};

	it.each([
		["control: exact f64", "d", 0.1, 0.1],
		["rounded f32", "f", 0.1, Math.fround(0.1)],
		["wrapped u8", "b", 300, 44],
		["NaN in f64", "d", NaN, NaN]
	] as const)("%s", (_, field, value, stored) => {
		const { ecs, Num, editor, e, tick } = build();
		const before = ecs.getField(e, Num, field);
		editor.setField(e, Num, field, value);
		expect(editor.pendingField(e, Num, field)).toBe(value);
		tick();
		expect(ecs.getField(e, Num, field)).toBe(stored);
		expect(editor.pendingField(e, Num, field)).toBeUndefined();
		editor.undo();
		tick();
		expect(ecs.getField(e, Num, field)).toBe(before);
		expect(editor.pendingField(e, Num, field)).toBeUndefined();
		editor.redo();
		expect(editor.pendingField(e, Num, field)).toBe(value);
		tick();
		expect(editor.pendingField(e, Num, field)).toBeUndefined();
	});

	// contract: EDITOR-5
	it("stays until a read channel that lags shows the stored value", () => {
		const { Num, editor, e, tick, setLag } = build();
		editor.committedField(e, Num, "f");
		setLag(true);
		editor.setField(e, Num, "f", 0.1);
		tick();
		expect(editor.pendingField(e, Num, "f")).toBe(Math.fround(0.1));
		setLag(false);
		expect(editor.pendingField(e, Num, "f")).toBeUndefined();
	});

	// contract: EDITOR-5
	it.each([false, true])("ends when a system changes the field after the edit, lag: %s", (lag) => {
		const { ecs, Num, editor, e, tick, setLag } = build();
		const drift = ecs.registerSystem({
			reads: [],
			writes: [Num],
			fn: (ctx) => ctx.setField(e, Num, "d", 9)
		});
		ecs.addSystems(SCHEDULE.UPDATE, drift);
		editor.committedField(e, Num, "d");
		setLag(lag);
		editor.setField(e, Num, "d", 5);
		tick();
		setLag(false);
		expect(editor.pendingField(e, Num, "d")).toBeUndefined();
	});

	// contract: EDITOR-5
	it("ends when the slot goes away before the edit applies", () => {
		const { ecs, Num, editor, e } = build();
		editor.setField(e, Num, "d", 5);
		expect(editor.pendingField(e, Num, "d")).toBe(5);
		ecs.removeComponent(e, Num);
		expect(editor.pendingField(e, Num, "d")).toBeUndefined();
	});

	// contract: EDITOR-5
	it("an edit that lands leaves the pending value of a later one", () => {
		const { Num, editor, e, tick } = build();
		editor.spawn([spawnEntry(Num, { f: 0, b: 0, d: 0 })], () => {
			editor.setField(e, Num, "f", 0.2);
		});
		editor.setField(e, Num, "f", 0.1);
		tick();
		expect(editor.pendingField(e, Num, "f")).toBe(0.2);
		tick();
		expect(editor.pendingField(e, Num, "f")).toBeUndefined();
	});
});

describe("SAFE-67, pending ends when the queue drops the edit", () => {
	const typed = () => {
		const w = started();
		const e = w.make(1, 10);
		const pending = () => w.editor.pendingField(e, w.Cell, "x");
		return { ...w, e, pending };
	};

	it("control: an edit that still waits stays pending", () => {
		const { Cell, editor, e, pending } = typed();
		editor.setField(e, Cell, "x", 50);
		expect(pending()).toBe(50);
	});

	// contract: COMMAND-9, EDITOR-5
	it("queue.clear(), for an edit and for an undo", () => {
		const { Cell, queue, editor, e, tick, pending } = typed();
		editor.setField(e, Cell, "x", 50);
		expect(queue.clear()).toBe(1);
		expect(pending()).toBeUndefined();
		editor.setField(e, Cell, "x", 60);
		tick();
		editor.undo();
		expect(pending()).toBe(10);
		queue.clear();
		expect(pending()).toBeUndefined();
	});

	// contract: COMMAND-9
	it("queue.clear() from a callback in the drain", () => {
		const { ecs, Cell, queue, editor, e, tick, pending } = typed();
		editor.spawn([spawnEntry(Cell, { id: 2, x: 0 })], () => queue.clear());
		editor.setField(e, Cell, "x", 50);
		tick();
		expect(ecs.getField(e, Cell, "x")).toBe(10);
		expect(pending()).toBeUndefined();
	});

	// contract: COMMAND-9
	it("a load, and an uninstall", () => {
		const { ecs, Cell, queue, editor, e, pending } = typed();
		const save = ecs.snapshots.capture();
		editor.setField(e, Cell, "x", 50);
		ecs.snapshots.restore(save);
		expect(pending()).toBeUndefined();
		editor.setField(e, Cell, "x", 50);
		uninstallHostCommands(ecs, queue);
		expect(pending()).toBeUndefined();
	});

	// contract: COMMAND-9, COMMAND-12
	it("a rollback, for an edit made in the failed frame only", () => {
		const w = setup();
		let edit: (() => void) | undefined;
		const fault = w.ecs.registerSystem({
			reads: [],
			writes: [],
			fn: () => {
				if (edit === undefined) return;
				edit();
				throw new Error("injected");
			}
		});
		w.ecs.addSystems(SCHEDULE.UPDATE, fault);
		w.ecs.startup();
		const [a, b] = [w.make(1, 10), w.make(2, 10)];
		edit = () => w.editor.setField(b, w.Cell, "x", 50);
		expect(() => w.ecs.transact(STEP)).toThrow("injected");
		edit = undefined;
		expect(w.editor.pendingField(b, w.Cell, "x")).toBeUndefined();
		w.editor.setField(a, w.Cell, "x", 50);
		expect(w.editor.pendingField(a, w.Cell, "x")).toBe(50);
		w.tick();
		expect(w.ecs.getField(a, w.Cell, "x")).toBe(50);
		expect(w.ecs.getField(b, w.Cell, "x")).toBe(10);
	});
});

describe("SAFE-67, pending ends when the queue drops the edit of a system", () => {
	// contract: COMMAND-9
	it("queue.clear(), in a world with a recorder", () => {
		const w = setup(new HostCommandRecorder());
		let edit: (() => void) | undefined;
		const system = w.ecs.registerSystem({ reads: [], writes: [], fn: () => edit?.() });
		w.ecs.addSystems(SCHEDULE.UPDATE, system);
		w.ecs.startup();
		const e = w.make(1, 10);
		edit = () => w.editor.setField(e, w.Cell, "x", 50);
		w.tick();
		edit = undefined;
		expect(w.editor.pendingField(e, w.Cell, "x")).toBe(50);
		expect(w.queue.clear()).toBe(1);
		expect(w.editor.pendingField(e, w.Cell, "x")).toBeUndefined();
	});
});

describe("an edit that gets a flush first", () => {
	const observed = (onAdd: () => void) => {
		const ecs = ECS.create({ plugins: [observers()] });
		const Cell = ecs.registerComponent({ x: "i32" });
		const Gem = ecs.registerComponent({ v: "i32" });
		ecs.observe(Gem, { onAdd });
		const queue = installHostCommands(ecs);
		const editor = new Editor(queue, (e, def, field) => ecs.tryGetField(e, def, field));
		ecs.startup();
		const e = ecs.spawnBundle(Cell({ x: 1 }));
		queue.add(e, Gem, { v: 1 });
		editor.setField(e, Cell, "x", 2);
		const x = () => ecs.getField(e, Cell, "x");
		return { queue, x, tick: () => ecs.update(STEP) };
	};

	// contract: COMMAND-10
	it("an edit stays in the queue when the flush before it throws", () => {
		let bad = true;
		const { queue, x, tick } = observed(() => {
			if (bad) throw new Error("in the flush");
		});
		expect(tick).toThrow("in the flush");
		bad = false;
		expect([queue.pendingCount, x()]).toEqual([1, 1]);
		tick();
		expect([queue.pendingCount, x()]).toEqual([0, 2]);
	});

	// contract: COMMAND-8
	it("an observer that clears the queue drops the edit that waits for its flush", () => {
		const dropped: number[] = [];
		const { queue, x, tick } = observed(() => void dropped.push(queue.clear()));
		tick();
		tick();
		expect([dropped, x()]).toEqual([[1], 1]);
	});
});

describe("undo with the rest of the engine", () => {
	// contract: COMMAND-11
	it("a recorded session with undo replays to the same world", () => {
		const recorder = new HostCommandRecorder(7);
		const a = setup(recorder);
		const hashes: number[] = [];
		const step = () => {
			a.tick();
			hashes.push(a.ecs.snapshots.stateHash());
		};
		a.ecs.startup();
		const { Cell, Gem, editor } = a;
		for (const id of [1, 2]) editor.spawn([spawnEntry(Cell, { id, x: id })]);
		step();
		const e = a.find(1);
		editor.transaction((tx) => tx.add(e, Gem, { v: 1 }).setField(e, Gem, "v", 2).disable(e));
		step();
		editor.despawn(e, [spawnEntry(Cell, { id: 1, x: 1 }), spawnEntry(Gem, { v: 2 })]);
		step();
		while (editor.undo());
		step();
		while (editor.redo());
		step();
		editor.undo();
		step();
		const b = setup();
		const log = deserializeCommandLog(serializeCommandLog(recorder.log()));
		expect(replayCommandLog(b.ecs, b.queue, log).stateHashes).toEqual(hashes);
	});

	// contract: COMMAND-12
	it("a rolled back frame leaves the edit to apply again, and to undo", () => {
		const w = setup();
		let bad = false;
		const fault = w.ecs.registerSystem({
			reads: [],
			writes: [],
			fn: () => {
				if (bad) throw new Error("injected");
			}
		});
		w.ecs.addSystems(SCHEDULE.UPDATE, fault);
		w.ecs.startup();
		const e = w.make(1, 10);
		const failOnce = () => {
			bad = true;
			expect(() => w.ecs.transact(STEP)).toThrow("injected");
			bad = false;
		};
		w.editor.setField(e, w.Cell, "x", 20);
		failOnce();
		expect(w.ecs.getField(e, w.Cell, "x")).toBe(10);
		w.tick();
		expect(w.ecs.getField(e, w.Cell, "x")).toBe(20);
		w.editor.despawn(e, [spawnEntry(w.Cell, { id: 1, x: 20 })]);
		w.tick();
		w.editor.undo();
		failOnce();
		expect(w.cells()).toEqual([]);
		w.tick();
		expect(w.ecs.getField(w.find(1), w.Cell, "x")).toBe(20);
		w.undo();
		expect(w.ecs.getField(w.find(1), w.Cell, "x")).toBe(10);

		const [root, kid] = [w.find(1), w.make(2, 5)];
		w.ecs.relations.add(kid, w.Child, root);
		w.editor.setField(kid, w.Cell, "x", 6);
		w.tick();
		w.editor.despawn(root);
		w.editor.undo();
		failOnce();
		expect(w.cells()).toEqual([root, kid]);
		w.queue.clear();
		w.undo();
		expect(w.ecs.getField(kid, w.Cell, "x")).toBe(5);
	});

	// contract: COMMAND-12
	it("an edit of an entity that a rollback took away reaches no later entity", () => {
		const { ecs, Cell, queue, editor, tick, undo, redo, setBad } = failing();
		let gone: EntityID | undefined;
		editor.spawn([spawnEntry(Cell, { id: 1, x: 10 })], (e) => {
			gone = e;
			editor.setField(e, Cell, "x", 20);
		});
		setBad(true);
		expect(() => ecs.transact(STEP)).toThrow("injected");
		setBad(false);
		queue.clear();
		const later = ecs.spawnBundle(Cell({ id: 2, x: 3 }));
		expect(later).toBe(gone);
		tick();
		undo();
		redo();
		expect(ecs.getField(later, Cell, "x")).toBe(3);
	});

	it("a transaction shows its inverse once it has applied", () => {
		const { Cell, editor, make, tick } = started();
		const e = make(1, 10);
		const set = editor.setField(e, Cell, "x", 20);
		expect(set.inverse).toEqual([]);
		tick();
		expect(set.inverse).toEqual([{ kind: "set_field", eid: e, def: Cell, field: "x", value: 10 }]);
		const gone = editor.despawn(e);
		tick();
		expect(gone.forward).toEqual([{ kind: "despawn", eid: e }]);
		expect(gone.inverse.map((cmd) => cmd.kind)).toEqual(["spawn"]);
	});
});
