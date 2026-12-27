/** The random frames: what an update owes to its readers, its observers, its hooks and its host. */
import { ENDING_FAMILIES } from "./endings.mjs";
import { FLUSH_FAMILIES } from "./flushes.mjs";
import { describeLayer, runLayer } from "./layer.mjs";
import { PASS_FAMILIES } from "./passes.mjs";
import { SCHEDULE_FAMILIES } from "./schedules.mjs";
import { VALUE_FAMILIES } from "./values.mjs";
import { WALK_FAMILIES } from "./walks.mjs";
import { WATCHER_FAMILIES } from "./watchers.mjs";

export const FRAME_FAMILIES = {
	...FLUSH_FAMILIES,
	...ENDING_FAMILIES,
	...WATCHER_FAMILIES,
	...WALK_FAMILIES,
	...SCHEDULE_FAMILIES,
	...VALUE_FAMILIES,
	...PASS_FAMILIES
};

const LAYER = {
	flag: "frames",
	title: (family) => `the ${family} of frames`,
	families: FRAME_FAMILIES
};

/** Run the families, each to its first difference. The options are those of `runLayer`. */
export const frameArms = (lib, options) => runLayer(LAYER, lib, options);
export const describeFrameFailure = (failure, options) => describeLayer(LAYER, failure, options);
