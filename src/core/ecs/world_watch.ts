/***
 * World watch. The interface through which a recorder follows the updates, the
 * saves and the restores of a world. `Store.watches` holds the watches.
 ***/

export interface WorldWatch {
	startupEnded(): void;
	updateBegan(tick: number, dt: number): void;
	updateEnded(ok: boolean): void;
	captured(save: Uint8Array): void;
	restored(save: Uint8Array): void;
	restoredSparse(): void;
}
