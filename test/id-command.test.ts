// `/id`: the thread's id, shown only in an ephemeral answer row whose title and output are the id alone. No entry is
// written, the model never sees it, and T3's command row replaces its sent message as for the other host commands.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished } from "vitest";
import { Bridge } from "../src/t3/bridge.ts";
import { bridgeConfig, conversation, createNamed, idle, makeThreads, quietLog } from "./threads-harness.ts";

it("/id prints the thread id as the sole output of an ephemeral tool row", { timeout: 30_000 }, async () => {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "inference-management", projectId: "p" });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-id-"));
	onTestFinished(() => rm(scratch, { recursive: true, force: true }));
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry }), quietLog, f.threads, f.model.models);
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	f.model.respond(fauxAssistantMessage("ready"));
	await bridge.sendMessage({ threadId: thread.threadId, commandId: "c-hello", messageId: "m-hello", text: "hello", mode: "start" });
	await idle(f.harness, thread.head);
	const before = await (await conversation(f.harness, thread.head)).context(BACKGROUND_CONTEXT);

	await bridge.sendMessage({ threadId: thread.threadId, commandId: "c-id", messageId: "m-id", text: "/id", mode: "start" });
	const projection = await bridge.waitFor(
		"inference-management",
		(candidate) => (candidate.turnItems.some((item) => item.id === "ti-shown-am-id") ? candidate : undefined),
		10_000,
	);
	if (projection === undefined) throw new Error("/id was never shown");
	type Row = { readonly id: string; readonly type: string; readonly title?: string; readonly toolName?: string; readonly output?: string; readonly input?: unknown; readonly runId?: string | null; readonly text?: string };
	const rows = projection.turnItems as unknown as readonly Row[];
	const answer = rows.find((item) => item.id === "ti-shown-am-id")!;
	expect(answer).toMatchObject({ type: "dynamic_tool", toolName: "system_message", title: "inference-management", output: "inference-management", input: { command: "/id" } });
	expect(answer.output).toBe("inference-management");
	expect(answer.title).toBe("inference-management");
	const command = rows.find((item) => item.id === "ti-shown-um-id")!;
	expect(command).toMatchObject({ type: "user_message", text: "/id" });
	const context = await (await conversation(f.harness, thread.head)).context(BACKGROUND_CONTEXT);
	expect(JSON.stringify(context.messages)).not.toContain("/id");
	expect(context.entries.length).toBe(before.entries.length);
});
