/***
 * The events section of a world save: the waiting events, the place of each reader
 * and the state of a pause. `snapshot_service.ts` puts it into the frame, and
 * `../events/event_registry.ts` gives and takes the content.
 *
 * Little-endian, with u32 counts and places, f64 values and utf-8 names that have
 * their length in front:
 *   [ranks][flags][lastStep][floor][pausedAfter]
 *   [n] n x channel: [name][n] n x [field] 3 x rows [hostRead][hostStart]
 *         rows: [count][n] n x ([rank][start]) then a column per field
 *   [n] n x system: position
 *   [n] n x observer: position
 *         position: [key][rank][n] n x ([channel][n] n x ([after][upTo]))
 * A frame before version 6 has positions of [key][rank].
 ***/

import { ECSRestoreError } from "../../core/ecs/utils/error";
import type {
	SavedEventChannel,
	SavedEventPosition,
	SavedEventRows,
	SavedEvents,
	SavedUnread
} from "../../core/ecs/event";

const NONE = 0xffffffff;
const WHOLE = 1;
const PAUSED = 2;
const U32 = 4;
const F64 = 8;
const ROWS_PER_CHANNEL = 3;

const encoder = new TextEncoder();
// contract: EVENT-21, RESTORE-2
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function serializeSavedEvents(saved: SavedEvents): Uint8Array {
	const parts: Uint8Array[] = [];
	const put = (...values: number[]): void => {
		const part = new Uint8Array(values.length * U32);
		const view = new DataView(part.buffer);
		values.forEach((value, i) => view.setUint32(i * U32, value, true));
		parts.push(part);
	};
	const text = (value: string): void => {
		const bytes = encoder.encode(value);
		put(bytes.length);
		parts.push(bytes);
	};
	const rows = ({ count, ticks, starts, columns }: SavedEventRows): void => {
		put(count, ticks.length);
		ticks.forEach((tick, m) => put(tick, starts[m]));
		for (const column of columns) {
			const part = new Uint8Array(count * F64);
			const view = new DataView(part.buffer);
			for (let i = 0; i < count; i++) view.setFloat64(i * F64, column[i], true);
			parts.push(part);
		}
	};
	const positions = (list: readonly SavedEventPosition[]): void => {
		put(list.length);
		for (const { key, rank, unread } of list) {
			text(key);
			put(rank ?? NONE, unread.length);
			for (const { channel, spans } of unread) put(channel, spans.length / 2, ...spans);
		}
	};

	put(
		saved.ranks,
		(saved.whole ? WHOLE : 0) | (saved.pausedAfter === null ? 0 : PAUSED),
		saved.lastStep,
		saved.floor,
		saved.pausedAfter ?? 0
	);
	put(saved.channels.length);
	for (const channel of saved.channels) {
		text(channel.name);
		put(channel.fields.length);
		channel.fields.forEach(text);
		channel.rows.forEach(rows);
		put(channel.hostRead ?? NONE, channel.hostStart ?? NONE);
	}
	positions(saved.systems);
	positions(saved.observers);

	const out = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

// contract: RESTORE-1, RESTORE-2
export function parseSavedEvents(bytes: Uint8Array, hasUnread = true): SavedEvents {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let at = 0;
	const check = (ok: boolean, what: string): void => {
		if (!ok) throw new ECSRestoreError(`events section: ${what}`);
	};
	const need = (n: number, what: string): void =>
		check(at + n <= bytes.byteLength, `truncated, ${what} needs ${n} bytes at ${at}`);
	const get = (what: string): number => {
		need(U32, what);
		at += U32;
		return view.getUint32(at - U32, true);
	};
	const text = (what: string): string => {
		const length = get(`the length of ${what}`);
		need(length, what);
		at += length;
		try {
			return decoder.decode(bytes.subarray(at - length, at));
		} catch {
			throw new ECSRestoreError(`events section: ${what} is not valid UTF-8`);
		}
	};
	const list = <T>(what: string, size: number, read: (i: number) => T): T[] => {
		const n = get(`the count of ${what}`);
		need(n * size, what);
		return Array.from({ length: n }, (_, i) => read(i));
	};
	const place = (what: string, end: number): number => {
		const value = get(what);
		check(value <= end, `${what} is ${value}, above ${end}`);
		return value;
	};
	const optional = (what: string, end: number): number | null => {
		const value = get(what);
		if (value === NONE) return null;
		check(value <= end, `${what} is ${value}, above ${end}`);
		return value;
	};

	const ranks = get("the count of ranks");
	const flags = place("the flags", WHOLE | PAUSED);
	const lastStep = place("the last step", ranks);
	const floor = place("the step before the last", lastStep);
	const pause = place("the pause", ranks);
	const paused = (flags & PAUSED) !== 0;
	check(paused || pause === 0, "a pause that is not there has a place");

	const used = new Set<number>();
	const channel = (): SavedEventChannel => {
		const name = text("the name of a channel");
		const fields = list("the fields", U32, () => text("the name of a field"));
		let newest = 0;
		const rows = Array.from({ length: ROWS_PER_CHANNEL }, (): SavedEventRows => {
			const count = get("the count of events");
			const marks = list("the ticks", 2 * U32, () => {
				const tick = place("the tick of an event", ranks);
				return [tick, get("the start of a tick")];
			});
			let last = 0;
			marks.forEach(([tick, start], m) => {
				const later = m === 0 ? tick > 0 && tick >= newest && start === 0 : tick > newest;
				check(later && start < count && (m === 0 || start > last), "the ticks are out of order");
				newest = tick;
				last = start;
				used.add(tick);
			});
			check(marks.length > 0 || count === 0, "an event has no tick");
			const columns = fields.map(() => {
				need(count * F64, "a column");
				const column = Array.from({ length: count }, (_, i) => view.getFloat64(at + i * F64, true));
				at += count * F64;
				return column;
			});
			return {
				count,
				columns,
				ticks: marks.map(([tick]) => tick),
				starts: marks.map(([, start]) => start)
			};
		});
		const held = rows[1].count + rows[2].count;
		const hostRead = optional("the place of the host", held);
		const hostStart = optional("the stretch of the host", held);
		return { name, fields, rows, hostRead, hostStart };
	};
	const unread = (what: string, rank: number): SavedUnread[] => {
		let below = channels.length;
		return list(`the unread events of ${what}`, 2 * U32, (i) => {
			const channel = place(`a channel of ${what}`, channels.length - 1);
			check(i === 0 || channel > below, `the channels of ${what} are out of order`);
			below = channel;
			let newest = 0;
			const spans = list(`the spans of ${what}`, 2 * U32, () => {
				const after = place(`a span of ${what}`, rank);
				const upTo = place(`a span of ${what}`, rank);
				check(newest <= after && after < upTo, `the spans of ${what} are out of order`);
				newest = upTo;
				return [after, upTo];
			}).flat();
			check(spans.length > 0, `a channel of ${what} has no span`);
			return { channel, spans };
		});
	};
	const position = (what: string) => (): SavedEventPosition => {
		const key = text(`the name of ${what}`);
		const rank = optional(`the position of ${what}`, ranks);
		return { key, rank, unread: hasUnread ? unread(what, rank ?? 0) : [] };
	};

	const channels = list("the channels", U32, channel);
	const systems = list("the systems", (hasUnread ? 3 : 2) * U32, position("a system"));
	const observers = list("the observers", (hasUnread ? 3 : 2) * U32, position("an observer"));
	check(used.size === ranks, `${ranks} ranks, and the events use ${used.size}`);
	check(at === bytes.byteLength, `${bytes.byteLength - at} bytes after its last field`);
	return {
		ranks,
		whole: (flags & WHOLE) !== 0,
		lastStep,
		floor,
		pausedAfter: paused ? pause : null,
		channels,
		systems,
		observers
	};
}
