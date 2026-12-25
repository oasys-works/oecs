/**
 * A config object whose members are more than own properties. A caller can give an instance of a
 * class, and each member must count the same in each of these places.
 */
export const PLACES = ["own", "own getter", "method", "getter", "base", "base getter"];
const TEXT = {
	own: "an own property",
	"own getter": "an own getter",
	method: "a member of its class",
	getter: "a getter of its class",
	base: "a member of its base class",
	"base getter": "a getter of its base class"
};

export const isAway = (places, member) => (places?.[member] ?? "own") !== "own";

/** What a failure says of a member that is not a plain one, or an empty text. */
export const placeText = (places, member) =>
	isAway(places, member) ? `whose ${member} is ${TEXT[places[member]]}` : "";

/** Make the object. A getter that runs with another `this` calls `onOtherThis`. */
export function placedObject(places, members, onOtherThis) {
	const base = {};
	const proto = Object.create(base);
	const object = Object.create(proto);
	for (const [member, value] of Object.entries(members)) {
		const place = places?.[member] ?? "own";
		const target = place.startsWith("own") ? object : place.startsWith("base") ? base : proto;
		const get = function () {
			if (this !== object) onOtherThis(member);
			return value;
		};
		const facts = place.endsWith("getter") ? { get } : { value, writable: true };
		const shared = { enumerable: target === object, configurable: true };
		Object.defineProperty(target, member, { ...shared, ...facts });
	}
	return object;
}
