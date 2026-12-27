# Stored entity ids

**Status:** built, not released.

An id that the engine kept for you can belong to a dead entity, and using it in production changes whatever took its slot. This design makes TypeScript refuse such an id until you check it, and removes the need for the check where the engine can promise the entity is alive.

```ts
const target = ctx.targetOf(turret, Aims);
ctx.setField(target, Hp, "v", 0);        // compile error: the target can be dead

if (target !== undefined && ctx.isAlive(target)) {
  ctx.setField(target, Hp, "v", 0);      // fine
}
```

## The two types

`EntityID` means "usable now". `StoredEntity` means "was usable once".

```ts
type StoredEntity = number & { readonly [storedEntity]: true };
type EntityID = StoredEntity & Brand<number, "entity_id">;
```

- Every `EntityID` is also a `StoredEntity`, so storing, comparing and using an id as a map key need no conversion.
- A `StoredEntity` is not an `EntityID`, so `getField`, `setField`, `ref` and `add` refuse it.
- Both are plain numbers at run time. The types add no code and no memory.

## The check

`isAlive` becomes a type guard, so there is no new function to learn.

```ts
isAlive(id: EntityID): boolean;
isAlive(id: StoredEntity): id is EntityID;
```

- Code that already calls `isAlive` first, as `BEST_PRACTICES.md` asks, compiles unchanged.
- You check once, where the id enters your code, and not at each use.

## Where stored ids come from

| Source | Type you get | Why |
|---|---|---|
| Query loops, `spawn`, `firstEntity`, `singleEntity` | `EntityID` | The entity is alive when you get it |
| Relation targets with `"clear"` or `"delete"` | `EntityID` | The link goes when the target dies |
| Relation targets with `"keep"` | `StoredEntity` | The link outlives the target |
| Entity fields of an event | `StoredEntity` | A flush can run between the emit and the read |
| `onRemove` observers | `StoredEntity` | A despawn in a system calls them after the entity died |
| UI commands | accept `StoredEntity` | The engine already drops a command for a dead entity |

- Relation targets are what `targetOf`, `targetsOf`, `ancestorsOf`, `rootOf` and `pairsOf` return. The sources they return are always alive.
- Event types stay as they are. A field declared as `EntityID` is emitted as `EntityID` and read as `StoredEntity`.
- `relations.remove` and `sourcesOf` accept a `StoredEntity` target, because cleaning up after a dead target is a normal thing to do.

## Relations that need no check

We recommend changing the default of `onDeleteTarget` from `"keep"` to `"clear"`. Most code then never sees a dead target, so it needs no check and no `if`.

```ts
const Aims = ecs.relations.register();   // "clear" by default
const target = ctx.targetOf(turret, Aims);
if (target !== undefined) ctx.setField(target, Hp, "v", 0);   // always safe
```

We ran random spawns, despawns and links on a production build, and read the targets after each step and inside observers:

| Policy | Targets read | Dead |
|---|---|---|
| `"keep"` | 2,697,246 | 721,801 |
| `"clear"` | 1,977,906 | 0 |
| `"delete"` | 847,302 | 0 |

The price is paid when an entity dies, and not when a target is read. These are times per despawn inside a system, on a production build:

| Entity that dies | `"keep"` | `"clear"` before | `"clear"` now |
|---|---|---|---|
| Is not a target | 18 ns | 38 ns | 19 ns |
| Is the target of 1 source | about 21 ns | 130 ns | 79 ns |
| Is the target of 10 sources | about 21 ns | 572 ns | 150 ns |

- **How an ordinary despawn stays cheap:** the engine keeps one byte for each entity index, and sets it when a `"clear"` or `"delete"` relation links to the entity. A despawn reads that byte and skips the cleanup when it is 0. The number of relations doesn't change the cost of that read.
- **A byte can stay set after an unlink.** The next despawn of that slot then looks for sources, finds none, and resets the byte.
- **How a target is cleaned faster:** the engine drops the whole set of sources at once, and doesn't unlink the sources one at a time.
- `"clear"` also ends the memory growth that `relations.compact()` exists to clean up.
- `"keep"` stays available for code that wants to know about a dead target, such as "avenge my killer".

## What breaks

- **The new default:** 10 of our own tests assumed `"keep"` without naming it. Each one now has `onDeleteTarget: "keep"`.
- **The types:** 4 of our own test files stopped compiling. Each one used a kept target or an `onRemove` id as a live entity.
- **Your game code:** each place that uses an event's entity or a kept target without a check stops compiling. Those are the places that can change the wrong entity today.
- **Saves:** the format doesn't change. A save made under `"keep"` can hold links to dead entities. A restore into a `"clear"` or `"delete"` relation drops those links and keeps the sources.
- **A handle typed as `RelationDef<"exclusive">`:** it no longer says which policy it has, so its targets read as `StoredEntity`. Let TypeScript infer the type of the handle, or write `RelationDef<"exclusive", EntityID>`.

## What this doesn't catch

- **An `EntityID` kept in your own variable.** TypeScript can't tell when it goes stale. Declare such a variable as `StoredEntity`, and the compiler asks for the check. Dev builds still throw if you don't.
- **An id stored in a component field.** Fields are plain numbers, so you choose the type when you read one back. Cast to `StoredEntity`, not `EntityID`.
- **An id used after `ctx.flush()`.** A check is good until the next flush or immediate despawn.

## Decisions

1. The default is `"clear"`.
2. Events give `StoredEntity`.
3. The name is `StoredEntity`.
4. The default and the types ship together.

## Order of work

1. Write the type assertions and the dead-target tests, and see them fail.
2. Make the cleanup faster, then change the default to `"clear"`, and handle old saves.
3. Add the two types and the `isAlive` guard.
4. Change relations, events, observers and UI commands to the table above.
