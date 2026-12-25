/** Splits the column buffer into what holds rows, what waits for rows, and what
 * a grown column left behind. `query` must match every archetype. */
export function auditArena(ecs, query, fixedBytes) {
	const store = ecs.columnStore;
	const rowsOf = new Map(query.archetypes.map((a) => [Number(a.id), a.entityCount]));
	let used = 0;
	let reserved = 0;
	for (const [id, arch] of store.archetypes) {
		for (const col of arch.columnsInOrder) {
			used += (rowsOf.get(id) ?? 0) * col.stride;
			reserved += arch.rowCapacity * col.stride;
		}
	}
	const span = store.header.capacity;
	return {
		used,
		spare: reserved - used,
		holes: span - fixedBytes - reserved,
		fixed: fixedBytes,
		span
	};
}

export const arenaSpan = (ecs) => ecs.columnStore.header.capacity;

export function arenaScenarios({ ECS }) {
	const world = (memory, entities, archetypes) => {
		const ecs = new ECS(memory === undefined ? undefined : { memory });
		const fixed = arenaSpan(ecs);
		const Pos = ecs.registerComponent({ x: "f64", y: "f64" });
		const Vel = ecs.registerComponent({ vx: "f64", vy: "f64" });
		const tags = Array.from({ length: Math.log2(archetypes) }, () => ecs.registerTag());
		const templates = Array.from({ length: archetypes }, (_, mask) =>
			ecs.template(
				Pos({ x: 0, y: 0 }),
				Vel({ vx: 0, vy: 0 }),
				...tags.filter((_, b) => mask & (1 << b))
			)
		);
		for (let i = 0; i < entities; i++) ecs.spawn(templates[i % archetypes]);
		return auditArena(ecs, ecs.query(Pos).includeDisabled(), fixed);
	};
	return [
		{ name: "50k rows, 1 archetype, no options", audit: () => world(undefined, 50_000, 1) },
		{
			name: "50k rows, 1 archetype, entities",
			audit: () => world({ entities: 50_000 }, 50_000, 1)
		},
		{
			name: "50k rows, 1 archetype, columnCapacity",
			audit: () => world({ entities: 50_000, columnCapacity: 50_000 }, 50_000, 1)
		},
		{
			name: "50k rows, 64 archetypes, entities",
			audit: () => world({ entities: 50_000, archetypes: 64 }, 50_000, 64)
		},
		{ name: "1k rows, 1 archetype, no options", audit: () => world(undefined, 1_000, 1) }
	];
}
