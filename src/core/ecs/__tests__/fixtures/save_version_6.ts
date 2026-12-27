/**
 * A save that the engine of format version 6 wrote, at commit de40721. The world
 * is `worldOfVersion5` after a load of `SAVE_VERSION_5` and two updates of
 * `0.125`, with one event before the second. The save holds the room that no row
 * uses. The bytes are deflated, because almost all of them are zero.
 */
import { inflateRawSync } from "node:zlib";

const DEFLATED =
	"7dyxbtQwGAfwv5Mrgok+wE3MDO3GxiExlAEJ0QHWDle1UltVcENXXgCJB+BdWNh5BCbmY+sCbkMTuJ6O+Srd7yc5zmd/diIr" +
	"kyXnzev9nXtJLn+WvEryPMkoyTjJpyT7L17uliRNn9PVF/PkSZKj78nedvL2W/6vBAAAANgQbXfZ/hd32wK/aq22BwAAAAAA" +
	"AAAAAAAAAAAAAGB9unP/1fl/AAAAAAAAAAAAAAAAAAAAWDvn/wEAAAAAAAAAAAAAAAAAAOCO8AMAAAAA2Dz2AwAAAGDjTZbi" +
	"smLLoOnzmr4M2iQX89K3lWxdx5fzkpFlBQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
	"AAAAAAAAAAAAAAAAAAAAuLMe5OFan98m+V1r3dT1f5xknKRJUpJ8PH/0o9zKGE+669fP4w9lIW8oQ3xj51nbr2mzlLNoaOvK" +
	"6G/rl6c39fxPvThvWRGXFXN2z907ng3dZ1nKvz3m/mS4q722f5/3s+n50LeV5PDdwel0GNwlnBzMpnXho7kC";

export const SAVE_VERSION_6 = new Uint8Array(inflateRawSync(Buffer.from(DEFLATED, "base64")));
