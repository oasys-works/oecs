/**
 * A save that the engine of format version 4 wrote, at commit 976e9ae. The
 * world is `oldWorld`, and one event waited at the capture. The bytes are
 * deflated, because almost all of them are zero.
 */
import { inflateRawSync } from "node:zlib";
import { ECS, eventKey } from "../../../../index";
import { events } from "../../../../plugins/events";
import { observers } from "../../../../plugins/observers";
import { relations } from "../../../../plugins/relations";
import { snapshots } from "../../../../plugins/snapshots";

const DEFLATED =
	"7dsxSgNBFAbgf3ZjYWUOkMraIoKlRQQbC0GM4AU8gEUu4AW8gcex9whW1hHS6uriBmMItgns98Gb2TczzMIrB97t" +
	"9XQ8SLJ4L7lKcpqkzUdJpheXxyVJ1e2382yenCS5e03Oh8nNSzYrAQAAAHqibofhb166+GiaRnUAAAAAAAAAAAAA" +
	"AAAAAABgO5b9/43+fwAAAAAAAAAAAAAAAAAAANgq/f8AAAAAAAAAAAAAAAAAAACwI4oSAAAAQO94DwAAAIDem6zl" +
	"ZcOTQdWdq7pYqpPM5qVbK9n7zhfzkoGyAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
	"AAAAAAAAAAAAAAAAAAAAAAAAAAAA7KyD7G/1/59N09Q9rv9RklGSKklJ8nh/+Fa67x+jSTs+P40elmtlJfJnHp+1" +
	"c71yX9XFqtX1srZX/XP/Fw==";

export const SAVE_VERSION_4 = new Uint8Array(inflateRawSync(Buffer.from(DEFLATED, "base64")));
export const HASH_VERSION_4 = 3003805772;

/** A world with the same components, relation and event, and no entity. */
export function oldWorld() {
	const warnings: string[] = [];
	const ecs = ECS.create({
		fixedTimestep: 0.25,
		deterministic: true,
		memory: { entities: 32, maxBytes: 4 << 20 },
		plugins: [relations(), events(), observers(), snapshots()],
		onWarn: (message) => void warnings.push(message)
	});
	const Pos = ecs.registerComponent({ x: "i16", y: "i32" }, { name: "Pos" });
	const Mark = ecs.registerComponent({ n: "i32" }, { name: "Mark", storage: "sparse" });
	const Likes = ecs.relations.register({ multi: true });
	const Hit = eventKey<{ n: number }>("Hit");
	ecs.events.register(Hit, ["n"]);
	return { ecs, warnings, Pos, Mark, Likes, Hit };
}
