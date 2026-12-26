/**
 * The handle of one field in an inspector. It reads through a function of the caller,
 * or through the reader of the `Editor`, and writes through the `Editor`.
 */
import type { ComponentDef, ComponentSchema, EntityID } from "../../core/ecs";
import type { Editor } from "./editor";

/**
 * A two-way handle on one `(entity, component, field)` slot. `value` reads the
 * live channel, tracked when read inside a tracking scope. `set` enqueues an
 * undoable `setField` command via the editor.
 */
export interface FieldHandle {
	/**
	 * The field's current value through the live read channel, `undefined`
	 * until the channel has it (e.g. before the spawn's first commit). Read inside
	 * a tracking scope to subscribe to the channel. The value reflects the last
	 * committed tick, so a fresh `set` shows up on the next tick.
	 */
	readonly value: number | undefined;
	/** Enqueue an undoable `setField` for this slot. Applied at the next tick. */
	set(value: number): void;
	/**
	 * The editor's pending (not-yet-committed) value for this slot, or `undefined`
	 * if none, an untracked read of the editor shadow, for an optimistic echo
	 * between the `set` and its commit. Self-resolves to `undefined` once the read
	 * channel catches up, so it does not outlive the edit. It does not subscribe,
	 * so it is no substitute for `value` inside a tracking scope. `value` is the
	 * source of truth.
	 */
	readonly pending: number | undefined;
}

/**
 * Build a {@link FieldHandle} for one `(entityId, def, field)` slot. `read` is the
 * tracked read of the live channel for this field, for example
 * `() => view.cell(entityId)()?.x`. `set` routes through `editor.setField`, so the
 * edit is queued, batched, and undoable.
 *
 * `read` is optional: omitted, the handle reads through the editor's own
 * committed-channel reader (`editor.committedField`). That default is correct
 * but untracked, so pass the channel thunk when the handle's `value` must
 * subscribe inside a tracking scope.
 */
export function fieldHandle<S extends ComponentSchema>(
	editor: Editor,
	entityId: EntityID,
	def: ComponentDef<S>,
	field: string & keyof S,
	read?: () => number | undefined
): FieldHandle {
	return {
		get value(): number | undefined {
			return read !== undefined
				? read()
				: editor.committedField(entityId, def as ComponentDef, field);
		},
		set(value: number): void {
			editor.setField(entityId, def, field, value);
		},
		get pending(): number | undefined {
			return editor.pendingField(entityId, def, field);
		}
	};
}
