/**
 * The entry of the data structures, `@oasys/oecs/primitives`: a bit set, a sparse
 * set and map, growable typed arrays, a binary heap and a topological sort.
 *
 * It takes them from `type_primitives`.
 *
 * @module
 */

// contract: PACKAGE-4
export { BitSet } from "./type_primitives/bitset/bitset";
export { SparseSet } from "./type_primitives/sparse_set/sparse_set";
export { SparseMap } from "./type_primitives/sparse_map/sparse_map";
export {
	GrowableTypedArray,
	GrowableFloat32Array,
	GrowableFloat64Array,
	GrowableInt8Array,
	GrowableInt16Array,
	GrowableInt32Array,
	GrowableUint8Array,
	GrowableUint16Array,
	GrowableUint32Array,
	type TypedArrayTag,
	type AnyTypedArray
} from "./type_primitives/typed_arrays/typed_arrays";
export { BinaryHeap, type CompareFn } from "./type_primitives/binary_heap/binary_heap";
export { topologicalSort } from "./type_primitives/topological_sort/topological_sort";
