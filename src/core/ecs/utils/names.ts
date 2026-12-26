/***
 * Names, how a save writes the names of events, systems and plugin stores.
 ***/

// contract: EVENT-21
export const wellFormed = (name: string): string => name.replace(/\p{Surrogate}/gu, "\uFFFD");
