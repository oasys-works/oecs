import { defineConfig } from "vitest/config";
import fs from "fs";
import path from "path";

const root = path.resolve(__dirname, "../..");
const alias = Object.fromEntries(
	fs
		.readdirSync(path.join(root, "src"), { withFileTypes: true })
		.filter((dirent) => dirent.isDirectory())
		.map((dirent) => [dirent.name, path.join(root, "src", dirent.name)])
);

const project = (name: string, dev: boolean) => ({
	define: { __DEV__: dev },
	test: {
		name,
		root,
		environment: "node" as const,
		include: [
			"bench/api-audit/*.test.ts",
			"src/core/ecs/__tests__/integration/after_error.test.ts",
			"src/core/ecs/__tests__/integration/entity_id_values.test.ts",
			"src/core/ecs/__tests__/integration/config_objects.test.ts",
			"src/core/ecs/__tests__/integration/caller_lists.test.ts",
			"src/core/ecs/__tests__/integration/removed_system.test.ts",
			"src/core/ecs/__tests__/integration/removal_takes_effect.test.ts",
			"src/core/ecs/__tests__/integration/enable_is_a_change.test.ts",
			"src/core/ecs/__tests__/integration/overwrite_is_a_change.test.ts",
			"src/core/ecs/__tests__/integration/backend_writes_are_changes.test.ts",
			"src/core/ecs/__tests__/integration/mark_changed_grains.test.ts",
			"src/core/ecs/__tests__/integration/entity_set_modes.test.ts",
			"src/core/ecs/__tests__/integration/field_calls_check_the_id.test.ts",
			"src/core/ecs/__tests__/integration/disabled_without_components.test.ts",
			"src/core/ecs/__tests__/integration/nested_disabled_walks.test.ts",
			"src/core/ecs/__tests__/integration/query_filter_and_identity.test.ts",
			"src/core/ecs/__tests__/integration/memory_limit.test.ts",
			"src/core/ecs/__tests__/integration/memory_grown_outside.test.ts",
			"src/core/ecs/__tests__/integration/wasm_memory_low_bytes.test.ts",
			"src/core/ecs/__tests__/integration/slot_retirement.test.ts",
			"src/core/ecs/__tests__/integration/refused_archetype.test.ts",
			"src/core/ecs/__tests__/integration/refused_call_steps.test.ts",
			"src/core/ecs/__tests__/integration/flush_moves_store.test.ts",
			"src/core/ecs/__tests__/integration/free_slot_ids.test.ts",
			"src/core/ecs/__tests__/integration/host_queue_copies_values.test.ts",
			"src/core/ecs/__tests__/integration/values_read_before_move.test.ts",
			"src/core/ecs/__tests__/integration/values_getter_changes_world.test.ts",
			"src/core/ecs/__tests__/integration/values_from_another_component.test.ts",
			"src/core/ecs/__tests__/integration/run_condition_clock.test.ts",
			"src/core/ecs/__tests__/integration/host_changed.test.ts",
			"src/core/ecs/__tests__/integration/replay_matches_or_throws.test.ts",
			"src/core/ecs/__tests__/integration/state_hash_ids.test.ts",
			"src/core/ecs/__tests__/integration/state_hash_mixing.test.ts",
			"src/core/ecs/__tests__/integration/stepper_frames_and_steps.test.ts",
			"src/plugins/observers/__tests__/observer_clock.test.ts",
			"src/plugins/events/__tests__/event_field_names.test.ts",
			"src/plugins/events/__tests__/event_values.test.ts",
			"src/plugins/events/__tests__/event_rule.test.ts",
			"src/plugins/events/__tests__/event_saves.test.ts",
			"src/plugins/events/__tests__/event_warning.test.ts",
			"src/plugins/observers/__tests__/dispose_in_a_round.test.ts",
			"src/plugins/observers/__tests__/observe_throws.test.ts",
			"src/plugins/observers/__tests__/observer_config_objects.test.ts",
			"src/plugins/solid/__tests__/archetype_view_writes.test.ts",
			"src/plugins/editor/__tests__/undo_restores.test.ts",
			"src/plugins/snapshots/__tests__/restore_live_world.test.ts",
			"src/plugins/solid/__tests__/change_grains.test.ts",
			"src/plugins/solid/__tests__/set_drain_modes.test.ts",
			"src/plugins/solid/__tests__/tag_views.test.ts",
			"src/plugins/solid/__tests__/view_owner.test.ts",
			"src/plugins/solid/__tests__/view_owner_memory.test.ts",
			"src/type_primitives/bitset/__tests__/bitset_edges.test.ts",
			"src/type_primitives/sparse_set/__tests__/sparse_loops.test.ts",
			"src/type_primitives/topological_sort/__tests__/topological_sort_edges.test.ts",
			"src/type_primitives/typed_arrays/__tests__/typed_array_edges.test.ts",
			"src/plugins/workers/__tests__/parallel_query_terms.test.ts",
			"src/plugins/workers/__tests__/parallel_attach_races.test.ts",
			"src/plugins/workers/__tests__/parallel_late_worker.test.ts",
			"src/plugins/workers/__tests__/parallel_process_exit.test.ts",
			"src/plugins/workers/__tests__/parallel_removed_system.test.ts",
			"src/plugins/workers/__tests__/parallel_caller_lists.test.ts"
		],
		testTimeout: 60000,
		alias
	}
});

export default defineConfig({ test: { projects: [project("dev", true), project("prod", false)] } });
