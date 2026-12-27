import { arenaSpan } from "./arena.mjs";

export let sink;

const N = 1000;

/** Each case does `ops` operations for each `run()`. `bytes` is the heap budget for
 * one operation, and `copied` is the budget of bytes that a builtin copies. */
export function hot(lib) {
	const { ECS, SCHEDULE, eventKey } = lib;
	const cases = [];
	const add = (name, setup, budget = {}) =>
		cases.push({ name, setup, bytes: 0, copied: 0, ...budget });

	const base = () => {
		const ecs = new ECS({ memory: { entities: 8 * N, columnCapacity: 8 * N } });
		const Pos = ecs.registerComponent({ x: "f64", y: "f64" });
		const Vel = ecs.registerComponent({ vx: "f64", vy: "f64" });
		const Tag = ecs.registerTag();
		const body = ecs.template(Pos({ x: 1, y: 1 }), Vel({ vx: 1, vy: 1 }));
		const ids = ecs.spawnMany(body, N);
		ecs.addComponent(ids[0], Tag).removeComponent(ids[0], Tag);
		return { ecs, Pos, Vel, Tag, body, ids };
	};
	const each = (ids, op) => ({
		ops: ids.length,
		run: () => {
			for (let i = 0; i < ids.length; i++) op(ids[i], i);
		}
	});
	const loop = (ops, op) => ({
		ops,
		run: () => {
			for (let i = 0; i < ops; i++) op(i);
		}
	});

	add("query/forEachColumns", () => {
		const { ecs, Pos, Vel } = base();
		const q = ecs.query(Pos, Vel);
		const cb = (cols, count) => {
			const { x } = cols.mut(Pos);
			const { vx } = cols.read(Vel);
			for (let i = 0; i < count; i++) x[i] += vx[i];
		};
		return loop(N, () => q.forEachColumns(cb));
	});
	add("query/forEachArchetype", () => {
		const { ecs, Pos } = base();
		const q = ecs.query(Pos);
		const cb = (arch) => {
			sink = arch.getColumnRead(Pos, "x");
		};
		return loop(N, () => q.forEachArchetype(cb));
	});
	add("query/forEachEntity", () => {
		const { ecs, Pos } = base();
		const q = ecs.query(Pos);
		const cb = (e) => {
			sink = e;
		};
		return loop(100, () => q.forEachEntity(cb));
	});
	add("query/forEachIds", () => {
		const { ecs, Pos } = base();
		const q = ecs.query(Pos);
		const cb = (ids, count) => {
			sink = ids[count - 1];
		};
		return loop(N, () => q.forEachIds(cb));
	});
	add("query/changed", () => {
		const { ecs, Pos } = base();
		const q = ecs.query(Pos).changed(Pos);
		const cb = (_, count) => {
			sink = count;
		};
		return loop(N, () => q.forEachColumns(cb));
	});
	add("query/nested_disabled", () => {
		const { ecs, Pos, Vel, ids } = base();
		ecs.disable(ids[0]);
		const inner = ecs.query(Vel);
		const onInner = (arch) => {
			sink = arch.entityCount;
		};
		const onOuter = (arch) => {
			inner.forEachArchetype(onInner);
			sink = arch.entityCount;
		};
		const outer = ecs.query(Pos).includeDisabled();
		return loop(N, () => outer.forEachArchetype(onOuter));
	});
	add("query/disabled_columns", () => {
		const { ecs, Pos, ids } = base();
		ecs.disable(ids[0]);
		const q = ecs.query(Pos).includeDisabled();
		const cb = (cols, count) => {
			cols.mut(Pos).x[0] = count;
			sink = cols.arch.entityCount;
		};
		return loop(N, () => q.forEachColumns(cb));
	});
	add("query/resolve_cached", () => {
		const { ecs, Pos, Vel } = base();
		return loop(N, () => {
			sink = ecs.query(Pos, Vel);
		});
	});
	add("query/compose_not", () => {
		const { ecs, Pos, Tag } = base();
		const q = ecs.query(Pos);
		return loop(N, () => {
			sink = q.not(Tag);
		});
	});

	add("query/compose_each_frame", () => {
		const { ecs, Pos, Vel, Tag } = base();
		const Mark = ecs.registerTag({ storage: "sparse" });
		const term = lib.or(Vel, Tag);
		const q = ecs.query(Pos);
		return loop(N, () => {
			sink = q.where(term).and(Mark).optional(Vel).includeDisabled().changed(Pos);
		});
	});
	for (const walk of ["forEachEntity", "forEachIds"]) {
		add(`query/sparse_few_rows_${walk}`, () => {
			const { ecs, Pos, Vel, ids } = base();
			const Boss = ecs.registerTag();
			const Mark = ecs.registerTag({ storage: "sparse" });
			ids.forEach((e, i) => {
				if (i % 8 === 0) ecs.addComponent(e, Boss);
				ecs.addComponent(e, Mark);
			});
			const q = ecs.query(Pos, Vel, Boss, Mark);
			const cb = (e) => {
				sink = e;
			};
			return loop(100, () => q[walk](cb));
		});
		add(`query/sparse_where_${walk}`, () => {
			const { ecs, Pos, Vel, Tag, ids } = base();
			const Mark = ecs.registerTag({ storage: "sparse" });
			ids.forEach((e, i) => {
				if (i % 2 === 0) ecs.addComponent(e, Tag);
				ecs.addComponent(e, Mark);
			});
			const q = ecs.query(Pos, Mark).where(lib.and(Vel, lib.not(Tag)));
			const cb = (e) => {
				sink = e;
			};
			return loop(100, () => q[walk](cb));
		});
		add(`query/sparse_by_slot_${walk}`, () => {
			const { q } = bySlot();
			const cb = (e) => {
				sink = e;
			};
			return loop(100, () => q[walk](cb));
		});
	}
	const bySlot = () => {
		const { ecs, Pos, Tag, ids } = base();
		const [A, B, Never] = [0, 1, 2].map(() => ecs.registerTag({ storage: "sparse" }));
		for (const e of ids) ecs.addComponent(e, A).addComponent(e, B);
		ecs.addComponent(ids[N / 2], Tag);
		return { ecs, Pos, Tag, A, ids, q: ecs.query(Pos).and(A, B).not(Never) };
	};
	add("query/firstEntity_by_slot", () => {
		const { q } = bySlot();
		return loop(N, () => {
			sink = q.firstEntity();
		});
	});
	add("query/singleEntity", () => {
		const { q, Tag } = bySlot();
		const one = q.and(Tag);
		return loop(N, () => {
			sink = one.singleEntity();
		});
	});
	add("query/lone_archetype_empties", () => {
		const { ecs, Pos, Vel, Tag, ids } = base();
		const queries = [ecs.query(Pos), ecs.query(Vel), ecs.query(Pos, Vel), ecs.query(Tag)];
		for (const q of queries) q.firstEntity();
		return each(ids, (e) => {
			ecs.addComponent(e, Tag);
			ecs.removeComponent(e, Tag);
		});
	});
	add("sparse/add_remove_with_slot_bits", () => {
		const { ecs, A, ids, q } = bySlot();
		q.firstEntity();
		return each(ids, (e) => {
			ecs.removeComponent(e, A);
			ecs.addComponent(e, A);
		});
	});

	add("access/getField", () => {
		const { ecs, Pos, ids } = base();
		let s = 0;
		return each(ids, (e) => {
			s = (s + ecs.getField(e, Pos, "x")) | 0;
		});
	});
	add("access/setField", () => {
		const { ecs, Pos, ids } = base();
		return each(ids, (e, i) => ecs.setField(e, Pos, "x", i));
	});
	add("access/cursor", () => {
		const { ecs, Pos, ids } = base();
		const pos = ecs.cursor(Pos);
		return each(ids, (e, i) => {
			pos.at(e);
			pos.x = i;
		});
	});
	add(
		"access/refRead",
		() => {
			const { ecs, Pos, ids } = base();
			return each(ids, (e) => {
				sink = ecs.refRead(Pos, e);
			});
		},
		{ bytes: 56, accepted: "one accessor for each call, use a cursor in a loop" }
	);
	add("access/hasComponent", () => {
		const { ecs, Pos, ids } = base();
		return each(ids, (e) => {
			sink = ecs.hasComponent(e, Pos);
		});
	});

	add("struct/spawn_despawn", () => {
		const { ecs, body } = base();
		return loop(N, () => ecs.despawn(ecs.spawn(body)));
	});
	add("struct/add_remove_tag", () => {
		const { ecs, Tag, ids } = base();
		return each(ids, (e) => ecs.addComponent(e, Tag).removeComponent(e, Tag));
	});
	add("struct/add_remove_valued", () => {
		const { ecs, Pos, ids } = base();
		const Hp = ecs.registerComponent({ hp: "f64" });
		const values = { hp: 1 };
		return each(ids, (e) => ecs.addComponent(e, Hp, values).removeComponent(e, Hp));
	});
	const copying = () => {
		const { ecs, Pos, Vel, body, ids } = base();
		const Prev = ecs.registerComponent({ x: "f64", y: "f64" });
		return { ecs, Pos, Vel, Prev, body, ids, from: ecs.cursor(Pos) };
	};
	add("struct/add_from_cursor", () => {
		const { ecs, Prev, ids, from } = copying();
		return each(ids, (e) => {
			ecs.addComponent(e, Prev, from.at(e));
			ecs.removeComponent(e, Prev);
		});
	});
	add(
		"struct/add_two",
		() => {
			const { ecs, Prev, ids } = copying();
			const Hp = ecs.registerComponent({ hp: "f64" });
			const items = [Prev({ x: 1, y: 2 }), Hp({ hp: 1 })];
			return each(ids, (e) => {
				ecs.addComponents(e, items[0], items[1]);
				ecs.removeComponents(e, Prev, Hp);
			});
		},
		{ bytes: 340, accepted: "the entry list of each addComponents and removeComponents call" }
	);
	add("struct/overwrite", () => {
		const { ecs, Pos, ids } = copying();
		const values = { x: 1, y: 2 };
		return each(ids, (e) => ecs.addComponent(e, Pos, values));
	});
	add("struct/toggle_no_component", () => {
		const { ecs } = base();
		const bare = Array.from({ length: N }, () => ecs.spawn());
		return each(bare, (e) => ecs.disable(e).enable(e));
	});
	add("struct/spawn_override", () => {
		const { ecs, body } = copying();
		const overrides = { x: 3 };
		return loop(N, () => ecs.despawn(ecs.spawn(body, overrides)));
	});
	add("struct/spawnBundle", () => {
		const { ecs, Pos, Vel } = copying();
		const items = [Pos({ x: 1, y: 2 }), Vel({ vx: 3, vy: 4 })];
		return loop(N, () => ecs.despawn(ecs.spawnBundle(items[0], items[1])));
	});
	add("frame/deferred_add_from_cursor", () => {
		const { ecs, Prev, ids, from } = copying();
		const fn = (ctx) => {
			for (let i = 0; i < N; i++) {
				const e = ids[i];
				from.at(e);
				ctx.commands.add(e, copy);
				ctx.commands.remove(e, Prev);
			}
		};
		const copy = Prev(from);
		ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem({ exclusive: true, fn }));
		ecs.startup();
		return { ops: 5 * N, run: () => loop(5, () => ecs.update(0.016)).run() };
	});
	add(
		"struct/spawnMany",
		() => {
			const { ecs, body } = base();
			return {
				ops: N,
				run: () => {
					const made = ecs.spawnMany(body, N);
					for (let i = 0; i < N; i++) ecs.despawn(made[i]);
				}
			};
		},
		{ bytes: 8, copied: 4, accepted: "the ids go to the caller and to the rows" }
	);

	add("frame/update_10systems", () => {
		const { ecs, Pos, Vel } = base();
		const q = ecs.query(Pos, Vel);
		for (let k = 0; k < 10; k++) {
			const cb = (cols, count) => {
				const { x } = cols.mut(Pos);
				const { vx } = cols.read(Vel);
				for (let i = 0; i < count; i++) x[i] += vx[i];
			};
			const fn = () => q.forEachColumns(cb);
			ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem({ reads: [Vel], writes: [Pos], fn }));
		}
		ecs.startup();
		return loop(50, () => ecs.update(0.016));
	});
	const observed = (storage) => {
		const ecs = ECS.create({
			memory: { entities: 8 * N, columnCapacity: 8 * N },
			plugins: [lib.observers()]
		});
		const Pos = ecs.registerComponent({ x: "f64", y: "f64" }, { storage });
		const ids = Array.from({ length: N }, () => ecs.spawnBundle(Pos({ x: 1, y: 1 })));
		const onSet = (e) => {
			sink = e;
		};
		ecs.observe(Pos, { granularity: "entity", access: { reads: [Pos] }, onSet });
		ecs.startup();
		return { ecs, Pos, ids, values: { x: 2, y: 2 } };
	};
	const REPORTED = { bytes: 32, accepted: "the drain grows its lists again in each frame" };
	const RETURNED = { bytes: 104, accepted: "the same, and a list of the entities that lost it" };
	for (const storage of ["dense", "sparse"]) {
		add(
			`change/overwrite_observed_${storage}`,
			() => {
				const { ecs, Pos, ids, values } = observed(storage);
				return {
					ops: N,
					run: () => {
						for (let i = 0; i < N; i++) ecs.addComponent(ids[i], Pos, values);
						ecs.update(0);
					}
				};
			},
			REPORTED
		);
		add(
			`change/toggle_observed_${storage}`,
			() => {
				const { ecs, ids } = observed(storage);
				return {
					ops: N,
					run: () => {
						for (let i = 0; i < N; i++) ecs.disable(ids[i]).enable(ids[i]);
						ecs.update(0);
					}
				};
			},
			REPORTED
		);
		add(
			`change/return_observed_${storage}`,
			() => {
				const { ecs, Pos, ids, values } = observed(storage);
				return {
					ops: N,
					run: () => {
						for (let i = 0; i < N; i++) {
							ecs.setField(ids[i], Pos, "x", i);
							ecs.removeComponent(ids[i], Pos).addComponent(ids[i], Pos, values);
						}
						ecs.update(0);
					}
				};
			},
			RETURNED
		);
	}
	add("change/gated_sets", () => {
		const { ecs, Pos, ids } = base();
		const moved = ecs.query(Pos).changed(Pos);
		let n = 0;
		const count = () => void n++;
		const evaluate = () => {
			n = 0;
			moved.forEachArchetype(count);
			return n > 0;
		};
		const fn = () => {
			sink = n;
		};
		for (let i = 0; i < 10; i++) {
			const set = lib.systemSet(`gated${i}`);
			ecs.configureSet(set, { runIf: { name: "moved", reads: [Pos], evaluate } });
			const system = ecs.registerSystem({ name: `s${i}`, reads: [Pos], writes: [], fn });
			ecs.addSystems(SCHEDULE.UPDATE, { system, set });
		}
		ecs.startup();
		return loop(100, (i) => {
			if (i & 1) ecs.setField(ids[0], Pos, "x", i);
			ecs.update(0);
		});
	});
	add("frame/deferred_spawn_despawn", () => {
		const { ecs, Pos } = base();
		const item = Pos({ x: 1, y: 1 });
		const pending = new Array(100).fill(0);
		let spawn = true;
		const fn = (ctx) => {
			for (let i = 0; i < 100; i++) {
				if (spawn) pending[i] = ctx.commands.spawn(item);
				else ctx.commands.despawn(pending[i]);
			}
			spawn = !spawn;
		};
		ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem({ writes: [Pos], fn }));
		ecs.startup();
		const run = () => {
			for (let i = 0; i < 10; i++) {
				ecs.update(0.016);
				ecs.update(0.016);
			}
		};
		return { ops: 1000, run };
	});

	add("frame/deferred_replace", () => {
		const { ecs, Pos, ids } = base();
		const item = Pos({ x: 1, y: 1 });
		const fn = (ctx) => {
			for (let i = 0; i < N; i++) {
				ctx.commands.remove(ids[i], Pos);
				ctx.commands.add(ids[i], item);
			}
		};
		ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem({ writes: [Pos], fn }));
		ecs.startup();
		return { ops: 5 * N, run: () => loop(5, () => ecs.update(0.016)).run() };
	});

	add("frame/deferred_add_and_remove_runs", () => {
		const { ecs, ids } = base();
		const parts = ["A", "B", "C", "D"].map((name) => ecs.registerComponent({ v: "f64" }, { name }));
		const items = parts.map((part, v) => part({ v }));
		const fn = (ctx) => {
			for (let i = 0; i < N; i++) {
				for (let k = 0; k < 4; k++) ctx.commands.add(ids[i], items[k]);
				for (let k = 0; k < 4; k++) ctx.commands.remove(ids[i], parts[k]);
			}
		};
		ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem({ writes: parts, fn }));
		ecs.startup();
		return { ops: 5 * N, run: () => loop(5, () => ecs.update(0.016)).run() };
	});

	const plugged = () => {
		const plugins = [lib.snapshots(), lib.events(), lib.relations(), lib.observers()];
		const ecs = ECS.create({
			deterministic: true,
			memory: { entities: 8 * N, columnCapacity: 8 * N },
			plugins
		});
		const Pos = ecs.registerComponent({ x: "i32", y: "i32" });
		const ids = ecs.spawnMany(ecs.template(Pos({ x: 1, y: 1 })), N);
		return { ecs, Pos, ids };
	};
	add("sparse/cursor", () => {
		const { ecs, ids } = base();
		const Spark = ecs.registerComponent({ v: "f64" }, { storage: "sparse" });
		for (const e of ids) ecs.addComponent(e, Spark, { v: 1 });
		const spark = ecs.cursor(Spark);
		return each(ids, (e, i) => {
			spark.at(e);
			spark.v = i;
		});
	});
	add("sparse/overwrite", () => {
		const { ecs, ids } = base();
		const Hp = ecs.registerComponent({ now: "f64", max: "f64" }, { storage: "sparse" });
		const values = { now: 1, max: 2 };
		return each(ids, (e) => ecs.addComponent(e, Hp, values));
	});
	add("sparse/add_remove", () => {
		const { ecs, ids } = base();
		const Mark = ecs.registerTag({ storage: "sparse" });
		return each(ids, (e) => {
			ecs.addComponent(e, Mark);
			ecs.removeComponent(e, Mark);
		});
	});
	add("sparse/spawn_despawn", () => {
		const { ecs, Pos } = base();
		const Hp = ecs.registerComponent({ now: "f64", max: "f64" }, { storage: "sparse" });
		const body = ecs.template(Pos({ x: 1 }), Hp({ now: 1, max: 2 }));
		return loop(N, () => ecs.despawn(ecs.spawn(body)));
	});
	add("frame/deferred_sparse", () => {
		const { ecs, ids } = base();
		const Hp = ecs.registerComponent({ now: "i32" }, { storage: "sparse" });
		const item = Hp({ now: 1 });
		const fn = (ctx) => {
			for (let i = 0; i < N; i++) {
				ctx.commands.add(ids[i], item);
				ctx.commands.remove(ids[i], Hp);
			}
		};
		const sys = ecs.registerSystem({ reads: [], writes: [Hp], removes: [Hp], fn });
		ecs.addSystems(SCHEDULE.UPDATE, sys);
		ecs.startup();
		return { ops: 5 * N, run: () => loop(5, () => ecs.update(0.016)).run() };
	});
	add("rel/despawn_not_a_target", () => {
		const { ecs, Pos, ids } = plugged();
		const Aims = ecs.relations.register({ onDeleteTarget: "clear" });
		ecs.relations.add(ids[0], Aims, ids[1]);
		const one = Pos({ x: 1, y: 1 });
		return loop(N, () => ecs.despawn(ecs.spawnBundle(one)));
	});
	add("rel/targetOf", () => {
		const { ecs, ids } = plugged();
		const ChildOf = ecs.relations.register();
		for (let i = 1; i < N; i++) ecs.relations.add(ids[i], ChildOf, ids[i >> 1]);
		return each(ids, (e) => {
			sink = ecs.relations.targetOf(e, ChildOf);
		});
	});
	add(
		"rel/sourcesOf",
		() => {
			const { ecs, ids } = plugged();
			const ChildOf = ecs.relations.register();
			for (let i = 1; i < N; i++) ecs.relations.add(ids[i], ChildOf, ids[i >> 1]);
			return each(ids, (e) => {
				sink = ecs.relations.sourcesOf(e, ChildOf);
			});
		},
		{ bytes: 126, accepted: "a sorted array for each call, use forEachSource in a loop" }
	);
	add("rel/forEachSource", () => {
		const { ecs, ids } = plugged();
		const ChildOf = ecs.relations.register();
		for (let i = 1; i < N; i++) ecs.relations.add(ids[i], ChildOf, ids[i >> 1]);
		const cb = (src) => {
			sink = src;
		};
		return each(ids, (e) => ecs.relations.forEachSource(e, ChildOf, cb));
	});
	const hierarchy = (name, change) =>
		add(name, () => {
			const { ecs, Pos, ids } = plugged();
			const ChildOf = ecs.relations.register();
			for (let i = 1; i < N; i++) ecs.relations.add(ids[i], ChildOf, ids[(i - 1) >> 2]);
			const q = ecs.query(Pos).hierarchy(ChildOf);
			const cb = (e) => {
				sink = e;
			};
			const walk = (i) => {
				change(ecs, ids, ChildOf, i);
				ecs.update(0.016);
				q.forEachEntity(cb);
			};
			ecs.startup();
			return { ops: 5 * N, run: () => loop(5, walk).run() };
		});
	hierarchy("rel/hierarchy", () => {});
	hierarchy("rel/hierarchy_link_changed", (ecs, ids, ChildOf, i) =>
		ecs.relations.add(ids[N - 1], ChildOf, ids[i])
	);
	add("event/emit", () => {
		const { ecs } = plugged();
		const Hit = eventKey("Hit");
		ecs.events.register(Hit, ["amount"]);
		ecs.startup();
		const values = { amount: 3 };
		const run = () => {
			for (let i = 0; i < N; i++) ecs.events.emit(Hit, values);
			ecs.update(0.016);
		};
		return { ops: N, run };
	});
	/** A world whose systems emit and read, and `ops` emits and reads in a run. */
	const readers = (name, fill, { dt = 0.016, updates = 24 } = {}) =>
		add(name, () => {
			const { ecs, Pos } = plugged();
			const Hit = eventKey("Hit");
			ecs.events.register(Hit, ["amount"]);
			const values = { amount: 3 };
			let ops = 0;
			let update = 0;
			const on = (phase, fn, open) => {
				const system = ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn });
				const runIf = { name: "gate", evaluate: () => open === undefined || open(update) };
				ecs.addSystems(phase, { system, runIf });
			};
			const emit = (ctx) => {
				for (let i = 0; i < 50; i++) ctx.emit(Hit, values);
				ops += 50;
			};
			const read = (ctx) => {
				const hits = ctx.readEvents(Hit);
				for (let i = 0; i < hits.length; i++) sink = hits.amount[i];
				ops++;
			};
			fill({ ecs, Pos, on, emit, read });
			ecs.startup();
			const run = () => {
				for (let i = 0; i < updates; i++) {
					update++;
					ecs.update(dt);
				}
			};
			run();
			ops = 0;
			run();
			return { ops, run };
		});
	readers("event/read", ({ on, emit, read }) => {
		on(SCHEDULE.PRE_UPDATE, emit);
		on(SCHEDULE.UPDATE, read);
	});
	readers("event/read_between_emitters", ({ on, emit, read }) => {
		for (const fn of [read, emit, read, emit, read]) on(SCHEDULE.UPDATE, fn);
	});
	readers("event/read_gated", ({ on, emit, read }) => {
		on(SCHEDULE.PRE_UPDATE, emit);
		on(SCHEDULE.UPDATE, read, (update) => update % 2 === 0);
		on(SCHEDULE.UPDATE, read, (update) => update % 3 === 0);
	});
	readers(
		"event/read_in_a_late_step",
		({ on, emit, read }) => {
			on(SCHEDULE.FIXED_UPDATE, read);
			on(SCHEDULE.UPDATE, emit);
		},
		{ dt: 1 / 480 }
	);
	add(
		"snap/stateHash",
		() => {
			const { ecs, Pos, ids } = plugged();
			return loop(10, (i) => {
				ecs.setField(ids[i], Pos, "x", i);
				sink = ecs.snapshots.stateHash();
			});
		},
		{ bytes: 230, accepted: "one view for each dense column that changed" }
	);
	add("snap/stateHash_kept", () => {
		const { ecs } = plugged();
		ecs.startup();
		ecs.update(0.016);
		return loop(10, () => {
			sink = ecs.snapshots.stateHash();
		});
	});
	add(
		"snap/transact_one_changed",
		() => {
			const { ecs, Pos, ids } = plugged();
			const ChildOf = ecs.relations.register();
			for (let i = 1; i < N; i++) ecs.relations.add(ids[i], ChildOf, ids[(i - 1) >> 2]);
			ecs.startup();
			return loop(10, (i) => {
				ecs.setField(ids[i], Pos, "x", i);
				ecs.transact(0.016);
			});
		},
		{
			bytes: 6600,
			copied: 20500,
			accepted: "the consumer regions, the one column, and the records of the queues and plugins"
		}
	);
	add(
		"snap/capture",
		() => {
			const { ecs } = plugged();
			ecs.startup();
			return loop(10, () => {
				sink = ecs.snapshots.capture();
			});
		},
		{
			bytes: 17000,
			copied: 33000,
			accepted: "the save, and the sections that go into it"
		}
	);
	const hosted = (name, recorded, budget) =>
		add(
			name,
			() => {
				const { ecs, Pos, ids } = plugged();
				const recorder = recorded ? new lib.HostCommandRecorder() : undefined;
				const queue = lib.installHostCommands(ecs, { recorder });
				ecs.startup();
				return loop(N, () => {
					queue.setField(ids[0], Pos, "x", 5);
					ecs.update(0.016);
				});
			},
			budget
		);
	hosted("host/frame", false, {
		bytes: 216,
		accepted: "the command, and an array that each drain empties"
	});
	hosted("host/recorded_frame", true, {
		bytes: 750,
		accepted: "the log keeps an entry for each update, and takes a hash"
	});
	const digest = (name, bytes, fill) =>
		add(
			name,
			() => {
				const { ecs, ids } = plugged();
				const change = fill(ecs, ids);
				return loop(10, (i) => {
					change(i);
					sink = ecs.snapshots.stateHash();
				});
			},
			{ bytes, accepted: "a few views for each store and the change, and none for each member" }
		);
	digest("snap/stateHash_1000_sparse", 450, (ecs, ids) => {
		const Mark = ecs.registerComponent({ v: "i32", w: "u32" }, { storage: "sparse" });
		for (const e of ids) ecs.addComponent(e, Mark, { v: 1, w: 4e9 });
		return (i) => ecs.setField(ids[i], Mark, "v", i);
	});
	digest("snap/stateHash_1000_six_types", 520, (ecs, ids) => {
		const All = ecs.registerComponent(
			{
				c: "i32",
				d: "u32",
				e: "i16",
				f: "u16",
				g: "i8",
				h: "u8"
			},
			{ storage: "sparse" }
		);
		const row = { c: -2e9, d: 4e9, e: -3e4, f: 6e4, g: -100, h: 200 };
		for (const e of ids) ecs.addComponent(e, All, row);
		return (i) => ecs.setField(ids[i], All, "c", i);
	});
	digest("snap/stateHash_1000_exclusive", 600, (ecs, ids) => {
		const Parent = ecs.relations.register();
		for (const e of ids) ecs.relations.add(e, Parent, ids[0]);
		let flip = 0;
		return () => ecs.relations.add(ids[5], Parent, ids[++flip & 1]);
	});
	digest("snap/stateHash_1000_multi", 1000, (ecs, ids) => {
		const Likes = ecs.relations.register({ multi: true });
		for (const e of ids) ecs.relations.add(e, Likes, ids[0]);
		return () => {
			ecs.relations.add(ids[5], Likes, ids[1]);
			ecs.relations.remove(ids[5], Likes, ids[1]);
		};
	});
	return cases;
}

/** Each case does work that ends where it began. Live memory must not grow. */
export function leaks(lib) {
	const { ECS, SCHEDULE, eventKey } = lib;
	const cases = [];
	const add = (name, setup, accepted) => cases.push({ name, setup, accepted });

	const world = () => {
		const plugins = [lib.snapshots(), lib.events(), lib.relations(), lib.observers()];
		const ecs = ECS.create({ deterministic: true, memory: { entities: 4096 }, plugins });
		const Pos = ecs.registerComponent({ x: "i32", y: "i32" });
		const Tag = ecs.registerTag();
		const body = ecs.template(Pos({ x: 1, y: 1 }));
		return { ecs, Pos, Tag, body, arena: () => arenaSpan(ecs) };
	};
	const batch = (ecs, body, n = 20) => Array.from({ length: n }, () => ecs.spawn(body));
	const drop = (ecs, ids) => ids.forEach((e) => ecs.despawn(e));

	add("leak/spawn_despawn", () => {
		const { ecs, body, arena } = world();
		return { arena, cycle: () => drop(ecs, batch(ecs, body)) };
	});
	/** Each cycle takes 20 slots through the use after `generation`, so the spawns need
	 * other slots, and the entity index must grow. */
	const usedUp = (generation) => () => {
		const ecs = ECS.create({ memory: { entities: 1, maxBytes: 64 * 1024 * 1024 } });
		const Pos = ecs.registerComponent({ x: "i32", y: "i32" });
		const body = ecs.template(Pos({ x: 1, y: 1 }));
		const wear = (ids) => {
			const { buffer, storeBase, header } = ecs.columnStore;
			const generations = new Int32Array(buffer, storeBase + header.entityIndexOff + 16);
			for (const e of ids) generations[lib.getEntityIndex(e)] = ~generation;
		};
		const cycle = () => {
			const ids = batch(ecs, body);
			drop(ecs, ids);
			wear(ids);
			drop(ecs, batch(ecs, body));
		};
		return { arena: () => arenaSpan(ecs), cycle };
	};
	add(
		"leak/worn_slots",
		usedUp(1023),
		"the index doubles, and a worn slot waits until ids can name no other"
	);
	add(
		"leak/retired_slots",
		usedUp(2046),
		"the index doubles, and a retired slot keeps its row in it"
	);
	add("leak/add_remove", () => {
		const { ecs, body, Tag, arena } = world();
		const ids = batch(ecs, body);
		const cycle = () => ids.forEach((e) => ecs.addComponent(e, Tag).removeComponent(e, Tag));
		return { arena, cycle };
	});
	add("leak/sparse_despawn", () => {
		const { ecs, body, arena } = world();
		const Spark = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
		const cycle = () => {
			const ids = batch(ecs, body);
			for (const e of ids) ecs.addComponent(e, Spark, { v: 1 });
			drop(ecs, ids);
		};
		return { arena, cycle };
	});
	add("leak/sparse_template", () => {
		const { ecs, arena } = world();
		const Spark = ecs.registerComponent({ v: "i32" }, { storage: "sparse" });
		const body = ecs.template(Spark({ v: 1 }));
		return { arena, cycle: () => drop(ecs, batch(ecs, body)) };
	});
	add("leak/deferred_frame", () => {
		const { ecs, Pos, arena } = world();
		let ids = [];
		const fn = (ctx) => {
			for (const e of ids) ctx.commands.despawn(e);
			ids = Array.from({ length: 20 }, () => ctx.commands.spawn(Pos({ x: 1, y: 1 })));
		};
		ecs.addSystems(SCHEDULE.UPDATE, ecs.registerSystem({ writes: [Pos], fn }));
		ecs.startup();
		return { arena, cycle: () => ecs.update(0.016) };
	});
	add("leak/system_add_remove", () => {
		const { ecs, Pos, arena } = world();
		const cycle = () => {
			const s = ecs.registerSystem({ reads: [Pos], fn: () => {} });
			ecs.addSystems(SCHEDULE.UPDATE, s);
			ecs.removeSystem(s);
		};
		return { arena, cycle };
	});
	add("leak/query_same_terms", () => {
		const { ecs, Pos, Tag, arena } = world();
		const cycle = () => {
			sink = ecs.query(Pos).not(Tag).includeDisabled();
		};
		return { arena, cycle };
	});
	add("leak/query_bounded_hierarchy", () => {
		const { ecs, Pos, Tag, arena } = world();
		const R = ecs.relations.register();
		const cycle = () => {
			sink = ecs.query(Pos).hierarchy(R, 2).not(Tag);
		};
		return { arena, cycle };
	});
	add("leak/hierarchy_fresh_query", () => {
		const { ecs, Pos, Tag, body, arena } = world();
		const R = ecs.relations.register();
		batch(ecs, body);
		const held = ecs.query(Pos).hierarchy(R);
		const cycle = () => {
			let at = 0;
			ecs
				.query(Pos)
				.where(lib.or(Pos, Tag))
				.hierarchy(R)
				.forEachEntity((e) => (at = e));
			held.forEachEntity((e) => (at = e));
			sink = at;
		};
		return { arena, cycles: 100, cycle };
	});
	add("leak/query_fresh_where", () => {
		const { ecs, Pos, Tag, arena } = world();
		const held = lib.or(Pos, Tag);
		const cycle = () => {
			sink = ecs.query(Pos).where(lib.not(Tag)).where(held).not(Tag).changed(Pos);
		};
		return { arena, cycle };
	});
	add("leak/query_changed", () => {
		const { ecs, Pos, arena } = world();
		const cycle = () => {
			sink = ecs.query(Pos).changed(Pos);
		};
		return { arena, cycle };
	});
	add("leak/template_same_set", () => {
		const { ecs, Pos, Tag, arena } = world();
		const cycle = () => {
			sink = ecs.template(Pos({ x: 1, y: 2 }), Tag);
		};
		return { arena, cycle };
	});
	add("leak/cursor_and_ref", () => {
		const { ecs, Pos, body, arena } = world();
		const e = ecs.spawn(body);
		const cycle = () => {
			sink = ecs.cursor(Pos).at(e);
			sink = ecs.refRead(Pos, e);
		};
		return { arena, cycle };
	});
	add("leak/relation_link_unlink", () => {
		const { ecs, body, arena } = world();
		const R = ecs.relations.register();
		const [a, b] = batch(ecs, body, 2);
		const cycle = () => ecs.relations.add(a, R, b).remove(a, R);
		return { arena, cycle };
	});
	for (const onDeleteTarget of ["keep", "clear", "delete"]) {
		add(`leak/relation_target_dies_${onDeleteTarget}`, () => {
			const { ecs, body, arena } = world();
			const R = ecs.relations.register({ onDeleteTarget });
			const cycle = () => {
				const [src, tgt] = batch(ecs, body, 2);
				ecs.relations.add(src, R, tgt);
				ecs.despawn(tgt);
				if (ecs.isAlive(src)) ecs.despawn(src);
			};
			return { arena, cycle };
		});
	}
	for (const compact of [false, true]) {
		add(
			`leak/multi_dead_targets${compact ? "_compact" : ""}`,
			() => {
				const { ecs, body, arena } = world();
				const R = ecs.relations.register({ multi: true });
				const src = ecs.spawn(body);
				const cycle = () => {
					const tgt = ecs.spawn(body);
					ecs.relations.add(src, R, tgt);
					ecs.despawn(tgt);
					if (compact) ecs.relations.compact();
				};
				return { arena, cycles: 50, cycle };
			},
			compact ? "keep holds the dead handle" : "call relations.compact()"
		);
	}
	add("leak/relation_live_source", () => {
		const { ecs, body, arena } = world();
		const R = ecs.relations.register();
		const src = ecs.spawn(body);
		const cycle = () => {
			const tgt = ecs.spawn(body);
			ecs.relations.add(src, R, tgt);
			ecs.despawn(tgt);
		};
		return { arena, cycle };
	});
	add("leak/observer_dispose", () => {
		const { ecs, Pos, arena } = world();
		return { arena, cycle: () => ecs.observe(Pos, { onAdd: () => {} }).dispose() };
	});
	add("leak/hook_unsubscribe", () => {
		const { ecs, arena } = world();
		const cycle = () => {
			ecs.onTransact(() => () => {})();
			ecs.subscribeLayout({ setLayout() {} })();
		};
		return { arena, cycle };
	});
	add("leak/event_frame", () => {
		const { ecs, arena } = world();
		const Hit = eventKey("Hit");
		ecs.events.register(Hit, ["amount"]);
		ecs.startup();
		const cycle = () => {
			for (let i = 0; i < 50; i++) ecs.events.emit(Hit, { amount: i });
			ecs.update(0.016);
		};
		return { arena, cycle };
	});
	add("leak/events_in_own_flush", () => {
		const { ecs, Tag, arena } = world();
		const Hit = eventKey("Hit");
		ecs.events.register(Hit, ["amount"]);
		ecs.observe(Tag, {
			access: { exclusive: true },
			onAdd: (_, ctx) => ctx.emit(Hit, { amount: 1 })
		});
		const each = (ctx) => {
			const e = ctx.commands.spawn(Tag);
			ctx.flush();
			ctx.emit(Hit, { amount: 2 });
			ctx.commands.despawn(e);
			if (ctx.ecsTick % 2 === 0) sink = ctx.readEvents(Hit).length;
		};
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: each })
		);
		ecs.startup();
		return { arena, cycle: () => ecs.update(0.016) };
	});
	add("leak/capture_restore", () => {
		const { ecs, body, arena } = world();
		batch(ecs, body);
		return { arena, cycles: 100, cycle: () => ecs.snapshots.restore(ecs.snapshots.capture()) };
	});
	add("leak/recorded_restore", () => {
		const { ecs, body, arena } = world();
		batch(ecs, body);
		lib.installHostCommands(ecs, { recorder: new lib.HostCommandRecorder() });
		ecs.startup();
		const cycle = () => {
			const save = ecs.snapshots.capture();
			ecs.update(0.016);
			ecs.snapshots.restore(save);
		};
		return { arena, cycles: 100, cycle };
	});
	add("leak/transact", () => {
		const { ecs, body, arena } = world();
		batch(ecs, body);
		ecs.startup();
		return { arena, cycles: 100, cycle: () => ecs.transact(0.016) };
	});
	add("leak/transact_links", () => {
		const { ecs, body, arena } = world();
		const R = ecs.relations.register();
		const M = ecs.relations.register({ multi: true });
		const ids = Array.from({ length: 200 }, () => ecs.spawn(body));
		for (const e of ids) ecs.relations.add(e, R, ids[0]).add(e, M, ids[0]);
		let flip = 0;
		const change = (ctx) => {
			flip ^= 1;
			for (let i = 100; i < 200; i++) {
				ctx.addRelation(ids[i], R, ids[flip]);
				ctx.addRelation(ids[i], M, ids[1]);
				ctx.removeRelation(ids[i], M, ids[1]);
			}
		};
		ecs.addSystems(
			SCHEDULE.UPDATE,
			ecs.registerSystem({ exclusive: true, reads: [], writes: [], fn: change })
		);
		ecs.startup();
		return { arena, cycles: 100, cycle: () => ecs.transact(0.016) };
	});
	add("leak/undo_redo", () => {
		const { ecs, Pos, body, arena } = world();
		const R = ecs.relations.register({ onDeleteTarget: "delete" });
		const editor = new lib.Editor(lib.installHostCommands(ecs), (e, def, f) =>
			ecs.tryGetField(e, def, f)
		);
		const [e, kid] = [ecs.spawn(body), ecs.spawn(body)];
		ecs.relations.add(kid, R, e);
		ecs.startup();
		editor.setField(e, Pos, "x", 2);
		editor.despawn(e);
		const cycle = () => {
			ecs.update(0.016);
			editor.undo();
			editor.undo();
			ecs.update(0.016);
			editor.redo();
			editor.redo();
		};
		return { arena, cycle };
	});
	add("leak/world_dispose", () => {
		const cycle = () => {
			const { ecs, body } = world();
			batch(ecs, body);
			ecs.dispose();
		};
		return { cycles: 100, cycle };
	});
	return cases;
}
