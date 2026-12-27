/**
 * One world that reads a change at every grain: `changed()`, an archetype
 * `onSet`, the row ticks and an entity `onSet`, for a dense and a sparse
 * component. `frame` runs one update and returns what each reader saw.
 *
 * With `scan`, a chunk loop asks for a scan in each frame, so the drain walks
 * the tick plane and not the dirty list. Both must see the same.
 */
import { ECS, SCHEDULE, installHostCommands, type EntityID, type SystemContext } from "../../index";
import { observers } from "../../../../plugins/observers";
import { snapshots } from "../../../../plugins/snapshots";
import { openAccess } from "../test_helpers";

export interface Seen {
	changed: EntityID[];
	archetypeSet: EntityID[];
	rows: EntityID[];
	entitySet: EntityID[];
	otherSet: EntityID[];
	sparseRows: EntityID[];
	sparseSet: EntityID[];
	added: EntityID[];
}

export const NOTHING: Seen = {
	changed: [],
	archetypeSet: [],
	rows: [],
	entitySet: [],
	otherSet: [],
	sparseRows: [],
	sparseSet: [],
	added: []
};

export function changeGrains(scan = false) {
	const ecs = ECS.create({
		deterministic: true,
		memory: { entities: 1024 },
		plugins: [observers(), snapshots()]
	});
	const P = ecs.registerComponent({ x: "i32", y: "i32" }, { name: "P" });
	const Q = ecs.registerComponent({ v: "i32" }, { name: "Q" });
	const S = ecs.registerComponent({ s: "i32", t: "i32" }, { name: "S", storage: "sparse" });
	const Decoy = ecs.registerTag();
	const access = openAccess([P, Q, S]);
	const queue = installHostCommands(ecs);

	let seen: Seen = structuredClone(NOTHING);
	let known: EntityID[] = [];
	let body: ((ctx: SystemContext) => void) | undefined;
	const decoy = ecs.spawnBundle(P({ x: 0, y: 0 }), Decoy);
	const add = (to: EntityID[], id: EntityID) => {
		if (id !== decoy) to.push(id);
	};

	ecs.observe(P, {
		granularity: "archetype",
		access,
		onSet: (arch) => {
			for (let i = 0; i < arch.entityCount; i++) add(seen.archetypeSet, arch.entityIds[i]);
		}
	});
	ecs.observe(P, { granularity: "entity", access, onSet: (id) => add(seen.entitySet, id) });
	ecs.observe(Q, { granularity: "entity", access, onSet: (id) => add(seen.otherSet, id) });
	ecs.observe(S, { granularity: "entity", access, onSet: (id) => add(seen.sparseSet, id) });
	ecs.observe(P, { access, onAdd: (id) => add(seen.added, id) });

	const script = ecs.registerSystem({ ...access, name: "script", fn: (ctx) => body?.(ctx) });
	const decoys = ecs.query(P, Decoy);
	const scanner = ecs.registerSystem({
		reads: [],
		writes: [P],
		name: "scanner",
		fn: () => {
			if (scan) decoys.forEachColumns((cols) => void cols.ticksMut(P));
		}
	});
	ecs.addSystems(SCHEDULE.UPDATE, script, scanner);

	const moved = ecs.query(P).not(Decoy).changed(P);
	const reader = ecs.registerSystem({
		reads: [P, S],
		writes: [],
		name: "reader",
		fn: (ctx) => {
			moved.forEachArchetype((arch) => {
				for (let i = 0; i < arch.entityCount; i++) seen.changed.push(arch.entityIds[i]);
			});
			moved.forEachColumns((cols, count) => {
				const ticks = cols.ticksRead(P);
				for (let i = 0; i < count; i++)
					if (ticks[i] > cols.since) seen.rows.push(cols.arch.entityIds[i]);
			});
			for (const id of known)
				if (ctx.isAlive(id) && !ctx.isDisabled(id) && ctx.sparseChanged(S, id))
					seen.sparseRows.push(id);
		}
	});
	ecs.addSystems(SCHEDULE.POST_UPDATE, reader);

	const take = (): Seen => {
		const out = seen;
		seen = structuredClone(NOTHING);
		for (const list of Object.values(out) as EntityID[][]) list.sort((a, b) => a - b);
		return out;
	};
	const frame = (fn?: (ctx: SystemContext) => void): Seen => {
		body = fn;
		try {
			ecs.update(0);
		} finally {
			body = undefined;
		}
		return take();
	};
	/** Run `fn` and its flush in a frame that throws, and undo the frame. */
	const undone = (fn: (ctx: SystemContext) => void): void => {
		body = (ctx) => {
			fn(ctx);
			ctx.flush();
			throw new Error("undo");
		};
		try {
			ecs.transact(0);
		} catch (error) {
			if ((error as Error).message !== "undo") throw error;
		} finally {
			body = undefined;
		}
		take();
	};
	/** Start the world and let every reader see what the setup made. */
	const settle = (...ids: EntityID[]): void => {
		known = ids;
		ecs.startup();
		frame();
		frame();
	};
	return { ecs, P, Q, S, Decoy, queue, frame, take, undone, settle };
}
