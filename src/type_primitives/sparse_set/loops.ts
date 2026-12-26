/** What a delete leaves for the open loops: row `last` moved into `row`, and `last` rows were left. */
interface Move {
	row: number;
	last: number;
	next: Move | null;
}

const newMove = (): Move => ({ row: 0, last: 0, next: null });

export class OpenLoops {
	private _count = 0;
	// Only the end of the chain, so an iterator that nobody finishes frees its moves.
	private _end = newMove();

	enter(): Move {
		this._count++;
		return this._end;
	}

	leave(): void {
		this._count--;
	}

	moved(row: number, last: number): void {
		if (this._count === 0) return;
		const move = this._end;
		move.row = row;
		move.last = last;
		this._end = move.next = newMove();
	}
}

/** Stands in for the move of a loop that can't just take the next row. */
const BUSY: Move = { row: 0, last: 0, next: newMove() };

/** A loop counts its row up by itself, in a register, until `ahead.next` or the end needs `turn`. */
export class RowLoop {
	ahead: Move = BUSY;
	row = 0;
	private _move: Move | null = null;
	/** The rows below `row` that a delete filled with an item that is still due. */
	private _late: Set<number> | null = null;
	private _ended = false;
	private readonly _loops: OpenLoops;

	constructor(loops: OpenLoops) {
		this._loops = loops;
	}

	turn(row: number, size: number): number {
		if (this._ended) return -1;
		this.row = row;
		// Opened here, so an iterator that nobody starts costs the deletes nothing.
		if (this._move === null) this._move = this._loops.enter();
		else if (this._move.next !== null) this._follow(this._move);
		const late = this._late;
		if (late !== null && late.size > 0) {
			// The move that was read would keep every later one in memory.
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
