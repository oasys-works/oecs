/**
 * Runs a synchronous call that can go on without an end, and stops it.
 *
 * A bug that hangs must be a failure of its seed, and the seeds after it must still run. No
 * other thread is necessary: a script of `node:vm` with a time limit stops each function that
 * it calls, also one from outside its context.
 */
import vm from "node:vm";
import { Difference } from "./entities.mjs";

const box = vm.createContext({ run: null });
const script = new vm.Script("run()");
const HUNG = "ERR_SCRIPT_EXECUTION_TIMEOUT";

/** Give what `run` gives, or a difference when it is not over after `ms`. `where` names the
 * step that was running. */
export function ending(run, where, ms = 1000) {
	const before = box.run;
	box.run = run;
	try {
		return script.runInContext(box, { timeout: ms });
	} catch (error) {
		if (error?.code !== HUNG) throw error;
		throw new Difference("a call without an end", `${where()} did not end in ${ms} ms`);
	} finally {
		box.run = before;
	}
}
