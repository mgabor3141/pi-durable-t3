// Prompt processing (`T3Attachment.promptProcessing`): a provider request that has not returned its first output after
// ten seconds shows a quiet `dynamic_tool` row ("Prompt processing…") in the active run; it disappears once output
// arrives or the request ends. The start is kept in memory by the host, from pi-durable's generation hooks.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GenerationTask } from "@earendil-works/pi-durable";
import { expect, it, onTestFinished } from "vitest";
import { Bridge } from "../src/t3/bridge.ts";
import { bridgeConfig, createNamed, gated, makeThreads, quietLog } from "./threads-harness.ts";

async function setup() {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-processing-"));
	onTestFinished(() => rm(scratch, { recursive: true, force: true }));
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry, promptProcessingAfterMs: 200 }), quietLog, f.threads, f.model.models);
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	const extension = bridge.promptProcessing.extension();
	f.tools.install(extension);
	// The faux provider does not build a request body, so the hook that records the start is called here as pi-ai calls
	// it before a provider request is sent; the terminal `afterResponse` hook is pi-durable's own and fires on the answer.
	const hooks = extension.hooks!.find((installed) => installed.task === GenerationTask.definition.name)!.handlers as {
		beforeProviderRequest: (request: { model: unknown; payload: unknown }, api: { conversationId: number }) => undefined;
	};
	return { f, bridge, thread, hooks };
}

type Item = { id: string; type: string; title?: string; toolName?: string; runId: string | null; status?: string };

it("shows a quiet prompt-processing row only after the threshold while waiting for the model's first output, and removes it when the answer arrives", { timeout: 60_000 }, async () => {
	const { f, bridge, thread, hooks } = await setup();
	const held = gated("done");
	f.model.respond(held.step);
	await bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "go", mode: "start" });
	const running = (await bridge.waitFor("t", (projection) => (projection.runs.some((run) => run.status === "running") ? projection : undefined), 10_000))!;
	// The provider request is sent: pi's generation hook records the start.
	hooks.beforeProviderRequest({ model: {}, payload: {} }, { conversationId: thread.head });
	// Before the threshold nothing is shown.
	expect((running.turnItems as unknown as Item[]).some((item) => item.toolName === "prompt_processing")).toBe(false);
	// Past the threshold, while no output has arrived, the row appears in the active run.
	const waiting = (await bridge.waitFor("t", (projection) => (projection.turnItems.find((item) => item.type === "dynamic_tool" && item.toolName === "prompt_processing") ? projection : undefined), 10_000))!;
	const row = (waiting.turnItems as unknown as Item[]).find((item) => item.type === "dynamic_tool" && item.toolName === "prompt_processing")!;
	expect(row).toMatchObject({ title: "Prompt processing…", status: "completed" });
	expect(row.runId, "in the run whose provider request waits").toBe(running.runs.find((run) => run.status === "running")!.id);
	expect(waiting.messages.some((message) => message.role === "assistant"), "not a model message").toBe(false);

	held.release();
	const done = (await bridge.waitFor("t", (projection) => (projection.messages.some((message) => message.role === "assistant" && message.text === "done") && projection.runs.every((run) => run.status === "completed") ? projection : undefined), 15_000))!;
	expect((done.turnItems as unknown as Item[]).some((item) => item.toolName === "prompt_processing"), "gone once output arrived").toBe(false);
});
