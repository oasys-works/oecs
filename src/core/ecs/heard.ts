/***
 * What others did in the flushes of one run of a reader.
 *
 * A system or an observer that calls `ctx.flush()` runs observers inside its own
 * run, and lands the commands that waited before it. One change tick can't say that
 * the reader saw its own writes and not theirs. So the first such flush closes the
 * tick of the reader, and its next run starts there. Events carry the ticks of `spans`, which tell the two apart.
 *
 * `Store.heard` is `null` while a reader runs that had no such flush, and that is
 * the one read that a run pays for.
 ***/

export interface Heard {
	readonly tick: number;
	readonly spans: number[];
	readonly reads: Map<number, number>;
	readonly copied: Map<number, number>;
}

export interface ReaderPosition {
	readonly lastRunTick: number;
}

export const NO_READER: Heard = {
	tick: 0,
	spans: [],
	reads: new Map(),
	copied: new Map()
};
