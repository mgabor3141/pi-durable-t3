// A stream that opens with a snapshot and then sends changes must not lose a change made while the snapshot is on its
// way. Effect's RPC server writes a chunk and pulls the next only after the client's Ack (`RpcServer` `streamEffect`:
// `latch.closeUnsafe(); return Effect.andThen(write, latch.await)`), so a stream that starts to listen only after its
// snapshot was sent is deaf for one round trip. T3 listens first: the shell follows the snapshot from its sequence
// (`ws.ts` `subscribeOrchestrationV2Shell`, `completionThenLive(loaded.snapshot.snapshotSequence)`), and the config
// stream subscribes to its changes before it loads the config (`ws.ts` `subscribeServerConfig`: "Buffer changes
// through discovery and the initial snapshot's send."). Each test holds the snapshot's Ack while a change is made.
import { join } from "node:path";
import WebSocket from "ws";
import { expect, it, onTestFinished } from "vitest";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { attachT3, mintPairingCode } from "../src/bridge.ts";
import { connectWs, exitValue, pair, waitListening, wsTicket, type WsRpc } from "./ws-rpc.ts";
import { makeThreads } from "./threads-harness.ts";
import { sleep } from "./wait.ts";

type Item = { kind?: string; type?: string; thread?: { id: string }; payload?: { settings?: { promptSuggestionsEnabled?: boolean } }; config?: { settings?: { promptSuggestionsEnabled?: boolean } } };

/** A host of its own on `port`, with one project, a paired socket that acks as the web app does, and its token. */
async function host(port: number): Promise<{ ws: WsRpc; token: string }> {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	const t3 = await attachT3(f.harness, { models: f.model.models, stateDir, env: new NodeExecutionEnv({ cwd: f.root }), listen: { host: "127.0.0.1", port } });
	let ws: WsRpc | undefined;
	onTestFinished(async () => {
		ws?.close();
		await t3.close();
	});
	expect(await waitListening(port)).toBe(true);
	const token = await pair(port, mintPairingCode(stateDir).code);
	ws = await connectWs(port, token);
	return { ws, token };
}

/** A socket that acks a stream's chunks only when told to, as a client on a slow link acks them late. */
async function slowAckingSocket(port: number, token: string): Promise<{ items: (requestId: string) => Item[]; open: (tag: string, payload: unknown) => string; ackAll: () => void }> {
	const ticket = await wsTicket(port, token);
	const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`, { perMessageDeflate: true });
	onTestFinished(() => socket.close());
	const frames: { _tag: string; requestId?: string; values?: Item[] }[] = [];
	const unacked: string[] = [];
	socket.on("message", (data) => {
		const frame = JSON.parse(data.toString()) as { _tag: string; requestId?: string; values?: Item[] };
		frames.push(frame);
		if (frame._tag === "Chunk") unacked.push(frame.requestId!);
	});
	await new Promise<void>((resolve, reject) => {
		socket.once("open", () => resolve());
		socket.once("error", reject);
	});
	let next = 0;
	return {
		items: (requestId) => frames.filter((frame) => frame._tag === "Chunk" && frame.requestId === requestId).flatMap((frame) => frame.values ?? []),
		open: (tag, payload) => {
			const id = String(++next);
			socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
			return id;
		},
		ackAll: () => {
			for (const requestId of unacked.splice(0)) socket.send(JSON.stringify({ _tag: "Ack", requestId }));
		},
	};
}

/** Ack until `seen` holds, for up to a second. */
async function ackUntil(client: { ackAll: () => void }, seen: () => boolean): Promise<void> {
	for (let i = 0; i < 50 && !seen(); i++) {
		client.ackAll();
		await sleep(20);
	}
}

it("a shell change made before the client acked the shell snapshot still reaches it", async () => {
	const { ws, token } = await host(4800);
	const shell = await ws.open("orchestration.subscribeShell", {});
	for (let i = 0; i < 100 && ws.chunks(shell).length === 0; i++) await sleep(20);
	const projectId = (ws.chunks(shell)[0]!.values![0] as { snapshot: { projects: { id: string }[] } }).snapshot.projects[0]!.id;
	const providers = exitValue(await ws.call("server.refreshProviders", {}), "server.refreshProviders") as { providers: { instanceId: string; models: { slug: string }[] }[] };
	const provider = providers.providers.find((entry) => entry.models.length > 0)!;

	const client = await slowAckingSocket(4800, token);
	const id = client.open("orchestration.subscribeShell", {});
	for (let i = 0; i < 100 && client.items(id).length === 0; i++) await sleep(20);
	expect(client.items(id)[0]?.kind).toBe("snapshot");
	// While the snapshot's chunk waits for its Ack, a thread is made over the other socket.
	exitValue(
		await ws.call("orchestration.dispatchCommand", {
			type: "thread.create",
			commandId: "create-gap",
			threadId: "gap-thread",
			projectId,
			title: "Made during the round trip",
			modelSelection: { instanceId: provider.instanceId, model: provider.models[0]!.slug },
			runtimeMode: "full-access",
			interactionMode: "default",
			branch: null,
			worktreePath: null,
			createdBy: "user",
			creationSource: "web",
		}),
		"thread.create",
	);
	const made = () => client.items(id).some((item) => item.kind === "thread.updated" && item.thread?.id === "gap-thread");
	const shown = () => ws.chunks(shell).some((frame) => ((frame.values ?? []) as Item[]).some((item) => item.kind === "thread.updated" && item.thread?.id === "gap-thread"));
	for (let i = 0; i < 100 && !shown(); i++) await sleep(20);
	expect(shown(), "the socket that acks sees the new thread").toBe(true);
	await ackUntil(client, made);
	expect(made(), `shell items: ${JSON.stringify(client.items(id).map((item) => item.kind))}`).toBe(true);
}, 30_000);

it("a settings change made before the client acked the config snapshot still reaches it", async () => {
	const { ws, token } = await host(4801);
	const client = await slowAckingSocket(4801, token);
	const id = client.open("subscribeServerConfig", {});
	for (let i = 0; i < 100 && client.items(id).length === 0; i++) await sleep(20);
	expect(client.items(id)[0]?.type).toBe("snapshot");
	expect(client.items(id)[0]?.config?.settings?.promptSuggestionsEnabled).toBe(false);
	// While the snapshot's chunk waits for its Ack, another client changes a setting.
	exitValue(await ws.call("server.updateSettings", { patch: { promptSuggestionsEnabled: true } }), "server.updateSettings");
	const updated = () => client.items(id).some((item) => item.type === "settingsUpdated" && item.payload?.settings?.promptSuggestionsEnabled === true);
	await ackUntil(client, updated);
	expect(updated(), `config items: ${JSON.stringify(client.items(id).map((item) => item.type))}`).toBe(true);
}, 30_000);
