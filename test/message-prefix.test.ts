// A paired client's identity reaches the integrator: `messagePrefix` gets the client at send time, and a `HostCommand`
// gets the client that typed its slash command, over the real `/ws` wire.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { expect, it, onTestFinished } from "vitest";
import { attachT3, mintPairingCode } from "../src/bridge.ts";
import { Bridge } from "../src/t3/bridge.ts";
import type { MessageOrigin } from "../src/t3/message-origin.ts";
import type { HostCommandClient } from "../src/t3/host-command.ts";
import { connectWs, exitValue, pair, waitListening } from "./ws-rpc.ts";
import { bridgeConfig, createNamed, makeThreads, quietLog } from "./threads-harness.ts";
import { sleep } from "./wait.ts";

const PORT = 5791;

export type ProjectionForTest = { runs: { status: string }[]; messages: { role: string; text: string }[] };

it("passes the paired client to messagePrefix and HostCommand.run", { timeout: 90_000 }, async () => {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	const prefixCalls: { provenance: string; client: HostCommandClient | undefined; at: number }[] = [];
	const commandClients: (HostCommandClient | undefined)[] = [];
	const requests: unknown[] = [];
	f.model.respond((request) => {
		requests.push(request.messages);
		return fauxAssistantMessage("answered");
	});
	const t3 = await attachT3(f.harness, {
		models: f.model.models,
		stateDir,
		env: new NodeExecutionEnv({ cwd: f.root }),
		listen: { host: "127.0.0.1", port: PORT },
		commands: [
			{
				name: "who",
				description: "who sent this command",
				async run({ client }) {
					commandClients.push(client);
					return "recorded";
				},
			},
		],
		messagePrefix({ provenance, client, at }) {
			prefixCalls.push({ provenance: provenance.createdBy, client, at });
			return provenance.createdBy === "user" && client !== undefined
				? `<sender kind="person" id="${client.sessionId}" name="Test" at="${new Date(at).toISOString()}"/>`
				: undefined;
		},
	});
	onTestFinished(() => t3.close());
	f.harness.resume();
	expect(await waitListening(PORT)).toBe(true);
	const token = await pair(PORT, mintPairingCode(stateDir).code);
	const ws = await connectWs(PORT, token);
	onTestFinished(() => ws.close());
	const auth = JSON.parse(readFileSync(join(stateDir, "auth.json"), "utf8")) as { tokens: { id: string }[] };
	const clientId = auth.tokens[0]!.id;

	const providers = exitValue(await ws.call("server.refreshProviders", {}), "providers") as { providers: { instanceId: string; models: { slug: string }[] }[] };
	const provider = providers.providers.find((candidate) => candidate.models.length > 0)!;
	const modelSelection = { instanceId: provider.instanceId, model: provider.models[0]!.slug, options: [] };
	await ws.call("orchestration.launchThread", {
		commandId: "launch-t",
		threadId: "t",
		projectId: "p",
		title: "Thread",
		modelSelection,
		runtimeMode: "full-access",
		interactionMode: "default",
		workspaceStrategy: { type: "root" },
	});

	let n = 0;
	const dispatch = async (text: string) =>
		ws.call("orchestration.dispatchCommand", {
			commandId: `cmd-${++n}`,
			type: "message.dispatch",
			createdBy: "user",
			creationSource: "web",
			threadId: "t",
			messageId: `msg-${n}`,
			text,
			attachments: [],
			modelSelection,
			dispatchMode: { type: "start_immediately" },
		});

	// A typed slash command reaches the host command with the client's auth session id.
	exitValue(await dispatch("/who"), "who");
	expect(commandClients).toEqual([{ sessionId: clientId }]);

	// A typed message calls messagePrefix at send time, and the model gets the block first while T3 shows only the text.
	exitValue(await dispatch("hello"), "hello");
	const deadline = Date.now() + 10_000;
	let projection: ProjectionForTest | undefined;
	for (;;) {
		projection = exitValue(await ws.call("orchestration.getThreadProjection", { threadId: "t" }), "projection") as ProjectionForTest;
		if (projection.runs.length > 0 && projection.runs.every((run) => run.status !== "running" && run.status !== "queued")) break;
		if (Date.now() > deadline) throw new Error("the thread never settled");
		await sleep(25);
	}
	expect(prefixCalls.map((call) => call.client)).toEqual([{ sessionId: clientId }]);
	expect(requests.length).toBeGreaterThan(0);
	const firstUser = (requests[0] as { role: string; content: unknown }[]).find((message) => message.role === "user")!;
	expect(Array.isArray(firstUser.content) ? firstUser.content[0] : firstUser.content).toMatchObject({
		type: "text",
		text: `<sender kind="person" id="${clientId}" name="Test" at="${new Date(prefixCalls[0]!.at).toISOString()}"/>`,
		hidden: true,
	});
	expect(projection!.messages.find((message) => message.role === "user" && message.text === "hello")).toBeDefined();
});

it("calls messagePrefix for automatic and non-person messages with their origin", { timeout: 60_000 }, async () => {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const create = createNamed(f.threads, f.harness, f.model);
	await create({ threadId: "parent", projectId: "p", title: "Parent" });
	await create({ threadId: "child", projectId: "p", title: "Child thread" });
	const scratch = join(f.root, "t3-state");
	const calls: { origin: MessageOrigin | undefined; automatic: boolean; client: unknown }[] = [];
	const bridge = new Bridge(
		bridgeConfig({
			stateDir: scratch,
			registry: f.registry,
			messagePrefix({ origin, automatic, client }) {
				calls.push({ origin, automatic, client });
				return origin === undefined
					? undefined
					: `<sender kind="${origin.kind}" id="${origin.id}"${origin.name === undefined ? "" : ` name="${origin.name}"`} at="2026-01-01T00:00:00Z"/>`;
			},
		}),
		quietLog,
		f.threads,
		f.model.models,
	);
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	f.model.respond(fauxAssistantMessage("from a child"), fauxAssistantMessage("from automation"));
	// A child's automatic report: the bridge derives the thread origin from provenance.senderThreadId.
	await bridge.sendMessage({
		threadId: "parent",
		commandId: "child-report",
		messageId: "n-report",
		text: "child report",
		mode: "queue",
		provenance: { createdBy: "agent", creationSource: "server", senderThreadId: "child" },
		automatic: true,
	});
	expect(calls[0]).toEqual({
		origin: { kind: "agent", key: "thread:child", id: "child", name: "Child thread" },
		automatic: true,
		client: undefined,
	});
	// An automation wake: its explicit origin reaches the prefix even though it is automatic.
	await bridge.sendMessage({
		threadId: "parent",
		commandId: "automation-wake",
		messageId: "automation-message",
		text: "nightly prompt",
		mode: "queue",
		provenance: { createdBy: "agent", creationSource: "server" },
		origin: { kind: "automation", key: "automation:nightly-check", id: "nightly-check", name: "Nightly check" },
		automatic: true,
	});
	expect(calls[1]).toEqual({
		origin: { kind: "automation", key: "automation:nightly-check", id: "nightly-check", name: "Nightly check" },
		automatic: true,
		client: undefined,
	});
});
