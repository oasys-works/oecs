/***
 * Brand. A type that marks a primitive with a name, so that two kinds of number
 * are two types.
 *
 * The entity, component, event and other ids of the engine use it.
 ***/

declare const brand: unique symbol;

export type Brand<T, BrandName extends string> = T & {
	readonly [brand]: BrandName;
};
