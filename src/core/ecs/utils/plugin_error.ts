/***
 * The errors for a plugin that a world lacks, or got twice. The store and the
 * plugins throw them.
 *
 * `error.ts` next to it has the class and the categories.
 ***/

import { ECSError, ECS_ERROR } from "./error";

// contract: PACKAGE-3
export function pluginMissingError(plugin: string, api: string): ECSError {
	return new ECSError(
		ECS_ERROR.PLUGIN_NOT_INSTALLED,
		`${api} needs the ${plugin} plugin, which this world did not install. ` +
			`Pass it at construction: ECS.create({ plugins: [${plugin}()] }), ` +
			`imported from @oasys/oecs/${plugin}`,
		{ plugin }
	);
}

// contract: PACKAGE-3
export function pluginInstalledTwiceError(plugin: string): ECSError {
	return new ECSError(
		ECS_ERROR.PLUGIN_ALREADY_INSTALLED,
		`${plugin} is already installed on this world. ` + `Pass each plugin once to ECS.create`,
		{ plugin }
	);
}
