/***
 * The seam that a recorder follows a world through. `Store.watches` holds the
 * watches, and a world without a recorder has none.
 *
 * Cold path, except for the two calls of each update.
 ***/

/** Follows the updates and the saves of a world. */
export interface WorldWatch {
	startupEnded(): void;
	updateBegan(tick: number, dt: number): void;
	updateEnded(ok: boolean): void;
	captured(save: Uint8Array): void;
	/** Runs before the hooks of `onRestore`. */
	restored(save: Uint8Array): void;
}
