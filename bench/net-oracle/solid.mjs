/**
 * Loads the Solid plugin for the oracle.
 *
 * In Node, `solid-js` resolves to its server build, and that build runs no effect. So this
 * file names the browser files of the package. The engine bundle has no Solid export, so
 * the plugin gets a bundle of its own. It shares nothing with the engine but types.
 */
import { createRequire } from "node:module";
import path from "node:path";
import url from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../..");

export function solidAlias() {
	const home = path.dirname(require.resolve("solid-js/package.json"));
	return [
		{ find: /^solid-js\/store$/, replacement: path.join(home, "store/dist/store.js") },
		{ find: /^solid-js$/, replacement: path.join(home, "dist/solid.js") }
	];
}

const ENTRY = "oracle-solid-entry";

export async function buildSolid(outfile, { dev = false, from = root } = {}) {
	const { build } = await import("vite");
	const plugin = JSON.stringify(path.join(from, "src/plugins/solid/index.ts"));
	const code = `export { solid } from ${plugin};
export { createEffect, createRoot } from "solid-js";
`;
	await build({
		configFile: false,
		logLevel: "error",
		root: from,
		define: { __DEV__: String(dev) },
		resolve: { alias: solidAlias() },
		plugins: [
			{
				name: "oracle-solid",
				// Vite makes a path of the entry before it asks.
				resolveId: (id) => (path.basename(id) === ENTRY ? `\0${ENTRY}` : null),
				load: (id) => (id === `\0${ENTRY}` ? code : null)
			}
		],
		build: {
			target: "node22",
			minify: false,
			emptyOutDir: false,
			copyPublicDir: false,
			outDir: path.dirname(outfile),
			lib: { entry: ENTRY, formats: ["es"], fileName: () => path.basename(outfile) }
		}
	});
	return outfile;
}

/** The exports of the engine with those of the plugin. */
export const withSolid = (lib, { solid, createEffect, createRoot }) => ({
	...lib,
	solid,
	reactive: { createEffect, createRoot }
});
