/***
 * The errors of a refused restore.
 *
 * `core/store/snapshot.ts` throws the one for the dense store. `sparse_store.ts` in
 * `core/ecs` and the snapshots plugin throw the one for the sparse stores.
 ***/

/** Thrown when the dense half of a snapshot is malformed: too short for the
 * header, the wrong magic, an incompatible ABI version, or a layout region
 * that runs past the buffer. */
// contract: PACKAGE-2
export class StoreRestoreError extends Error {
	constructor(message: string) {
		super(message);
		// contract: ERROR-1
		this.name = "StoreRestoreError";
	}
}

/** Thrown when the sparse half of a snapshot does not match the live world:
 * truncated bytes, a different store count, or a field schema that differs
 * from the one the bytes were written against. */
// contract: PACKAGE-2
export class SparseRestoreError extends Error {
	constructor(message: string) {
		super(message);
		// contract: ERROR-1
		this.name = "SparseRestoreError";
	}
}
