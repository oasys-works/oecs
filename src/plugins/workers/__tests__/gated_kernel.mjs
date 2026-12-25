/** A kernel module that says that it loads, and finishes loading on "go". */
const channel = new BroadcastChannel(new URL(import.meta.url).searchParams.get("channel"));
const go = new Promise((resolve) => {
	channel.onmessage = ({ data }) => data === "go" && resolve();
});
channel.postMessage("waiting");
await go;
channel.close();

export function addOne(x, begin, end) {
	for (let i = begin; i < end; i++) x[i] += 1;
}
