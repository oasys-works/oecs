/** Compile-time assertions, checked by `tsc --noEmit`. Nothing here runs. */
import { ECS } from "../ecs";
import { eventKey } from "../event";
import type { EntityID, StoredEntity } from "../entity";
import type { OnDeleteTarget, RelationDef } from "../relation";
import type { SystemContext } from "../system_context";
import type { HostCommandQueue } from "../host_commands";
import { events } from "../../../plugins/events";
import { observers } from "../../../plugins/observers";
import { registerChildOf, registerIsA, relations } from "../../../plugins/relations";

type Same<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <A, B>(ok: Same<A, B>): void => void ok;

declare const ctx: SystemContext;
declare const live: EntityID;
declare const stored: StoredEntity;
declare const policy: OnDeleteTarget;
declare const ui: HostCommandQueue;

// contract: RELATION-21, ENTITY-18
export function storedEntityTypes(): void {
	const w = ECS.create({ plugins: [relations(), events(), observers()] });
	const Hp = w.registerComponent({ v: "i32" });

	const kept: StoredEntity = live;
	// @ts-expect-error a stored id can be dead
	const usable: EntityID = stored;
	// @ts-expect-error a plain number is not an entity
	const plain: StoredEntity = 5;
	void [kept, usable, plain];

	// @ts-expect-error check it first
	ctx.setField(stored, Hp, "v", 0);
	// @ts-expect-error check it first
	w.getField(stored, Hp, "v");
	// @ts-expect-error check it first
	ctx.commands.despawn(stored);
	if (ctx.isAlive(stored)) ctx.setField(stored, Hp, "v", 0);
	if (w.isAlive(stored)) w.getField(stored, Hp, "v");
	if (!w.isAlive(live)) w.isAlive(live);

	const Clear = w.relations.register();
	const Delete = w.relations.register({ onDeleteTarget: "delete" });
	const Keep = w.relations.register({ onDeleteTarget: "keep" });
	const KeepMany = w.relations.register({ multi: true, onDeleteTarget: "keep" });
	const Many = w.relations.register({ multi: true });
	const Unknown = w.relations.register({ onDeleteTarget: policy });
	const Erased: RelationDef<"exclusive"> = Clear;

	const clear = ctx.targetOf(live, Clear);
	same<typeof clear, EntityID | undefined>(true);
	const deleted = w.relations.targetOf(live, Delete);
	same<typeof deleted, EntityID | undefined>(true);
	const keep = ctx.targetOf(live, Keep);
	same<typeof keep, StoredEntity | undefined>(true);
	const keepMany = w.relations.targetsOf(live, KeepMany);
	same<typeof keepMany, StoredEntity[]>(true);
	const many = ctx.targetsOf(live, Many);
	same<typeof many, EntityID[]>(true);
	const unknown = w.relations.targetOf(live, Unknown);
	same<typeof unknown, StoredEntity | undefined>(true);
	const erased = ctx.targetOf(live, Erased);
	same<typeof erased, StoredEntity | undefined>(true);
	const chain = w.relations.ancestorsOf(live, Keep);
	same<typeof chain, StoredEntity[]>(true);
	const root = w.relations.rootOf(live, Clear);
	same<typeof root, EntityID>(true);
	const pairs = w.relations.pairsOf(KeepMany);
	same<typeof pairs, readonly (readonly [EntityID, StoredEntity])[]>(true);
	const parent = w.relations.targetOf(live, registerChildOf(w));
	same<typeof parent, EntityID | undefined>(true);
	const model = w.relations.targetOf(live, registerIsA(w, { onDeleteTarget: "keep" }));
	same<typeof model, StoredEntity | undefined>(true);

	w.relations.remove(live, Keep, stored);
	ctx.removeRelation(live, Keep, stored);
	ctx.sourcesOf(stored, Keep);
	w.relations.sourcesOf(stored, Keep);
	w.query(Hp).hierarchy(Clear);
	// @ts-expect-error a link needs a live target
	w.relations.add(live, Keep, stored);

	const Hit = eventKey<{ target: EntityID; damage: number }>("Hit");
	ctx.emit(Hit, { target: live, damage: 1 });
	// @ts-expect-error an emit names a live entity
	ctx.emit(Hit, { target: stored, damage: 1 });
	const hits = ctx.readEvents(Hit);
	const target = hits.target[0];
	same<typeof target, StoredEntity>(true);
	const damage = hits.damage[0];
	same<typeof damage, number>(true);
	const outside = w.events.read(Hit).target[0];
	same<typeof outside, StoredEntity>(true);

	w.observe(Hp, {
		onAdd: (e) => same<typeof e, EntityID>(true),
		onRemove: (e) => same<typeof e, StoredEntity>(true)
	});

	ui.setField(stored, Hp, "v", 0).despawn(stored).disable(stored).enable(stored).remove(stored, Hp);
}
