/** The worker entry behind a gate: it says that it waits, and loads the real entry on "go". */
const params = new URL(import.meta.url).searchParams;
const channel = new BroadcastChannel(params.get("channel"));
const go = new Promise((resolve) => {
	channel.onmessage = ({ data }) => data === "go" && resolve();
});
channel.postMessage("waiting");
await go;
channel.close();
await import(params.get("entry"));
