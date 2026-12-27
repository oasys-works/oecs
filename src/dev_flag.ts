/**
 * The dev flag. Each check of a development build reads it.
 *
 * `vite.config.ts` gives `__DEV__` its value, once for each of the two builds that
 * `scripts/build.mjs` makes.
 */

// contract: PACKAGE-1
declare const __DEV__: boolean;

// contract: DEV-1, DEV-3
export const DEV: boolean = typeof __DEV__ !== "undefined" ? __DEV__ : false;
