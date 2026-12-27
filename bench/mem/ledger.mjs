const TYPED = [
	"Int8Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"Int16Array",
	"Uint16Array",
	"Int32Array",
	"Uint32Array",
	"Float32Array",
	"Float64Array"
];

const rows = new Map();
let on = false;

function note(verb, how, bytes) {
	if (!on) return;
	on = false;
	const prepare = Error.prepareStackTrace;
	Error.prepareStackTrace = (_, frames) => frames;
	const holder = {};
	Error.captureStackTrace(holder, note);
	const frames = holder.stack;
	Error.prepareStackTrace = prepare;
	let at = null;
	for (const f of frames) {
		const file = f.getFileName();
		if (!file?.startsWith("file:") || file === import.meta.url) continue;
		at = { url: file, line: f.getLineNumber() - 1, column: f.getColumnNumber() - 1 };
		break;
	}
	const key = `${verb}|${how}|${at?.url}|${at?.line}|${at?.column}`;
	let row = rows.get(key);
	if (row === undefined) rows.set(key, (row = { verb, how, at, calls: 0, bytes: 0 }));
	row.calls++;
	row.bytes += bytes;
	on = true;
}

function wrap(proto, name, record, { runsCallback = false } = {}) {
	const original = proto[name];
	Object.defineProperty(proto, name, {
		configurable: true,
		writable: true,
		value: function (...args) {
			if (!on) return original.apply(this, args);
			on = runsCallback;
			let result;
			try {
				result = original.apply(this, args);
			} finally {
				on = true;
			}
			record(this, args, result);
			return result;
		}
	});
}

/** Replaces each builtin that copies bytes or opens a view. Call it before the
 * library loads, because a module can hold a builtin in a constant. */
export function installLedger() {
	const typedProto = Object.getPrototypeOf(Uint8Array.prototype);
	wrap(typedProto, "set", (self, [src]) =>
		note("copy", "TypedArray.set", src.length * self.BYTES_PER_ELEMENT)
	);
	wrap(typedProto, "slice", (_, __, r) => note("copy", "TypedArray.slice", r.byteLength));
	wrap(typedProto, "copyWithin", (self, [target, start = 0, end = self.length]) =>
		note(
			"copy",
			"TypedArray.copyWithin",
			Math.max(0, Math.min(end - start, self.length - target)) * self.BYTES_PER_ELEMENT
		)
	);
	wrap(typedProto, "subarray", () => note("view", "TypedArray.subarray", 0));
	wrap(ArrayBuffer.prototype, "slice", (_, __, r) =>
		note("copy", "ArrayBuffer.slice", r.byteLength)
	);
	for (const name of ["slice", "concat", "map", "filter"]) {
		wrap(Array.prototype, name, (_, __, r) => note("copy", `Array.${name}`, r.length * 8), {
			runsCallback: true
		});
	}
	wrap(Array, "from", (_, __, r) => note("copy", "Array.from", r.length * 8), {
		runsCallback: true
	});
	wrap(Object, "assign", (_, [, ...from]) =>
		note("copy", "Object.assign", from.reduce((n, o) => n + Object.keys(o ?? {}).length, 0) * 8)
	);

	const construct = (name, describe) => {
		const Original = globalThis[name];
		const Wrapped = new Proxy(Original, {
			construct(target, args, newTarget) {
				const made = Reflect.construct(target, args, newTarget === Wrapped ? target : newTarget);
				if (on) describe(args, made);
				return made;
			}
		});
		Original.prototype.constructor = Wrapped;
		globalThis[name] = Wrapped;
	};
	for (const name of TYPED) {
		construct(name, ([from], made) => {
			if (typeof from !== "object" || from === null)
				note("alloc", `new ${name}(n)`, made.byteLength);
			else if (from instanceof ArrayBuffer || from instanceof SharedArrayBuffer)
				note("view", `new ${name}(buffer)`, 0);
			else note("copy", `new ${name}(array)`, made.byteLength);
		});
	}
	for (const name of ["ArrayBuffer", "SharedArrayBuffer"]) {
		construct(name, (_, made) => note("alloc", `new ${name}`, made.byteLength));
	}
}

export function record(run) {
	rows.clear();
	on = true;
	try {
		run();
	} finally {
		on = false;
	}
	return [...rows.values()];
}
