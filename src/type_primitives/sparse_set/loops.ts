/**
 * The open loops of a `SparseSet` or a `SparseMap`.
 *
 * `OpenLoops` belongs to the set, and a delete writes a `Move` to it: row `last`
 * went to `row`, and `last` rows are left. The moves form a chain. Each loop has a
 * `RowLoop`, which reads the chain from the place where it started.
 */

interface Move {
	row: number;
	last: number;
	next: Move | null;
}

const newMove = (): Move => ({ row: 0, last: 0, next: null });

export class OpenLoops {
	private _count = 0;
	// contract: PRIMITIVE-5
	private _end = newMove();

	enter(): Move {
		this._count++;
		return this._end;
	}

	leave(): void {
		this._count--;
	}

	// contract: PRIMITIVE-4
	moved(row: number, last: number): void {
		if (this._count === 0) return;
		const move = this._end;
		move.row = row;
		move.last = last;
		this._end = move.next = newMove();
	}
}

const BUSY: Move = { row: 0, last: 0, next: newMove() };

export class RowLoop {
	ahead: Move = BUSY;
	row = 0;
	private _move: Move | null = null;
	private _late: Set<number> | null = null;
	private _ended = false;
	private readonly _loops: OpenLoops;

	constructor(loops: OpenLoops) {
		this._loops = loops;
	}

	// contract: PRIMITIVE-4
	turn(row: number, size: number): number {
		if (this._ended) return -1;
		this.row = row;
		if (this._move === null) this._move = this._loops.enter();
		else if (this._move.next !== null) this._follow(this._move);
		const late = this._late;
		if (late !== null && late.size > 0) {
			// contract: PRIMITIVE-6
			this.ahead = BUSY;
			for (const missed of late) {
				late.delete(missed);
				return missed;
			}
		}
		this.ahead = this._move;
		if (this.row < size) return this.row++;
		this.end();
		return -1;
	}

	end(): void {
		if (this._ended) return;
		this._ended = true;
		this.ahead = BUSY;
		if (this._move === null) return;
		this._move = null;
		this._loops.leave();
	}

	// contract: PRIMITIVE-4
	private _follow(move: Move): void {
		const late = (this._late ??= new Set());
		while (move.next !== null) {
			const { row, last } = move;
			const due = last >= this.row || late.has(last);
			late.delete(last);
			if (row !== last && row < this.row) {
				if (due) late.add(row);
				else late.delete(row);
			}
			if (last === 0) late.clear();
			if (last < this.row) this.row = last;
			move = move.next;
		}
		this._move = move;
	}
}
