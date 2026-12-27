/**
 * A save that the engine of format version 5 wrote, at commit 17c9f13. The
 * world is `worldOfVersion5` after the updates `0.625` and `0`, with one event
 * before each. The bytes are deflated, because almost all of them are zero.
 */
import { inflateRawSync } from "node:zlib";
import { SCHEDULE, type SystemContext } from "../../../../index";
import type { RunCondition } from "../../run_condition";
import { oldWorld } from "./save_version_4";

const DEFLATED =
	"7dyxahRBGAfw/+zdFVbJA1xlnSKCpeAJFloIkgipA54gqATdF7BImzfwXWzS5xFSpT4hrY5Z3MXccv0F7veD2d1v5ttZ" +
	"dtjqg9mTo+PDWZLbXyVvkzxLMk0yT3Ke5Pj1myclSdPndOd2lTxN8v46ebmfvLvKZiUAAADAjph0h/3/cVcW+F1rVR4A" +
	"AAAAAAAAAAAAAAAAAACA7en2/Vf7/wEAAAAAAAAAAAAAAAAAAGDr7P8HAAAAAAAAAAAAAAAAAACAB8IPAAAAAGD3qAcA" +
	"AADAzluM4rKhZND0eU3fBpMk7ar0fSWzu/h2VTK1rAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
	"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/Wo+xlb4vPnyT5U2vt2i6u/0GSeZImSUlycfb4pqxlzBfd8fLH/Hu5lze0" +
	"If7n8EXp17QZ5dw39DVrYz+fZzRf2RBPRvMMfa8+tkP4ZTy+/j5ZDBe1190/TfKtXZ51/bMkH76efl6WfuDTabus/Qfy" +
	"Fw==";

export const SAVE_VERSION_5 = new Uint8Array(inflateRawSync(Buffer.from(DEFLATED, "base64")));
export const HASH_VERSION_5 = 1539226469;

/** The world of version 4, with the systems that read its event. */
export function worldOfVersion5() {
	const old = oldWorld();
	const { ecs, Hit } = old;
	const got: (string | number)[][] = [];
	const w = { ...old, got, now: 0 };
	const reader = (name: string, phase: SCHEDULE, runIf?: RunCondition) => {
		const system = ecs.registerSystem({
			name,
			exclusive: true,
			reads: [],
			writes: [],
			fn: (ctx: SystemContext) => void got.push([name, ...ctx.readEvents(Hit).n])
		});
		ecs.addSystems(phase, runIf === undefined ? system : { system, runIf });
	};
	reader("step", SCHEDULE.FIXED_UPDATE);
	reader("frame", SCHEDULE.UPDATE);
	reader("late", SCHEDULE.POST_UPDATE, { name: "gate", evaluate: () => w.now > 2 });
	return w;
}
