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
			"src/core/ecs/__tests__/integration/nested_disabled_walks.test.ts",
			"src/core/ecs/__tests__/integration/query_filter_and_identity.test.ts",
			"src/plugins/editor/__tests__/undo_restores.test.ts",
			"src/plugins/snapshots/__tests__/restore_live_world.test.ts",
			"src/plugins/workers/__tests__/parallel_query_terms.test.ts"
		],
		testTimeout: 60000,
		alias
	}
});

export default defineConfig({ test: { projects: [project("dev", true), project("prod", false)] } });
