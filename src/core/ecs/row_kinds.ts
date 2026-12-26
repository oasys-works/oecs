/***
 * Row kinds. The reads and writes of one element of a column, for each type of
 * column, and the view that a row moves through.
 *
 * `archetype.ts`, `sparse_store.ts` and `ref.ts` use it.
 ***/

import type { AnyTypedArray } from "../../type_primitives";
import { TYPE_TAG } from "../store/descriptor";

const F64 = TYPE_TAG.f64;
const F32 = TYPE_TAG.f32;
const I32 = TYPE_TAG.i32;
const U32 = TYPE_TAG.u32;
const I16 = TYPE_TAG.i16;
const U16 = TYPE_TAG.u16;
const I8 = TYPE_TAG.i8;
const U8 = TYPE_TAG.u8;

// contract: ROW-8
export function widthView(kind: number, buf: AnyTypedArray): AnyTypedArray {
	switch (kind) {
		case I8:
			return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
		case I16:
			return new Uint16Array(buf.buffer, buf.byteOffset, buf.length);
		case I32:
		case F32:
			return new Uint32Array(buf.buffer, buf.byteOffset, buf.length);
		default:
			return buf;
	}
}

const F32_SCRATCH = new Float32Array(1);
const F32_BITS = new Uint32Array(F32_SCRATCH.buffer);

// contract: ROW-8
export function toWidthBits(kind: number, v: number): number {
	switch (kind) {
		case F64:
			return v;
		case F32:
			F32_SCRATCH[0] = v;
			return F32_BITS[0];
		case I32:
		case U32:
			return v >>> 0;
		case I16:
		case U16:
			return v & 0xffff;
		default:
			return v & 0xff;
	}
}

export function readElemOf(buf: AnyTypedArray, row: number): number {
	switch (buf.constructor) {
		case Float64Array:
			return (buf as Float64Array)[row];
		case Float32Array:
			return (buf as Float32Array)[row];
		case Int32Array:
			return (buf as Int32Array)[row];
		case Uint32Array:
			return (buf as Uint32Array)[row];
		case Int16Array:
			return (buf as Int16Array)[row];
		case Uint16Array:
			return (buf as Uint16Array)[row];
		case Int8Array:
			return (buf as Int8Array)[row];
		default:
			return (buf as Uint8Array)[row];
	}
}

// contract: COMP-7
export function writeElemOf(buf: AnyTypedArray, row: number, v: number): void {
	switch (buf.constructor) {
		case Float64Array:
			(buf as Float64Array)[row] = v;
			return;
		case Float32Array:
			(buf as Float32Array)[row] = v;
			return;
		case Int32Array:
			(buf as Int32Array)[row] = v;
			return;
		case Uint32Array:
			(buf as Uint32Array)[row] = v;
			return;
		case Int16Array:
			(buf as Int16Array)[row] = v;
			return;
		case Uint16Array:
			(buf as Uint16Array)[row] = v;
			return;
		case Int8Array:
			(buf as Int8Array)[row] = v;
			return;
		default:
			(buf as Uint8Array)[row] = v;
			return;
	}
}

// contract: COMP-7
export function writeElem(kind: number, buf: AnyTypedArray, row: number, v: number): void {
	switch (kind) {
		case F64:
			(buf as Float64Array)[row] = v;
			return;
		case F32:
			(buf as Float32Array)[row] = v;
			return;
		case I32:
			(buf as Int32Array)[row] = v;
			return;
		case U32:
			(buf as Uint32Array)[row] = v;
			return;
		case I16:
			(buf as Int16Array)[row] = v;
			return;
		case U16:
			(buf as Uint16Array)[row] = v;
			return;
		case I8:
			(buf as Int8Array)[row] = v;
			return;
		case U8:
			(buf as Uint8Array)[row] = v;
			return;
	}
}
