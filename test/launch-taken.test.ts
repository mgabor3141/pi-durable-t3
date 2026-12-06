// T3 0.1.14's launch onto a thread id that exists. T3 makes the thread and its first message in one command, so a
// refused first message leaves no thread; here a launch makes its thread first, so a first message refused after that
// leaves an empty one, and the person's next send (T3's web app keeps the draft's thread id) goes to the same id. An
// empty thread is taken over, as T3 takes one over for `reuseExistingThread`; one that is not empty is taken
// (`threadIdTaken`), or with `reuseExistingThread` refused in T3's words.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Bridge, ThreadIdTakenError } from "../src/t3/bridge.ts";
import { makeThreads, bridgeConfig, quietLog } from "./threads-harness.ts";

async function boot() {
	const f = await makeThreads({ projects: [{ id: "p" }, { id: "q" }] });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-launch-taken-"));
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry }), quietLog, f.threads, f.model.models);
	bridge.start();
	await bridge.loaded();
	onTestFinished(async () => {
		await bridge.close();
		await rm(scratch, { recursive: true, force: true });
	});
	return { f, bridge };
}

const launch = (bridge: Bridge, input: { commandId: string; threadId?: string; projectId?: string; text?: string; attachments?: never[]; reuseExistingThread?: boolean }) =>
	bridge.launchThread({
		commandId: input.commandId,
		threadId: input.threadId,
		projectId: input.projectId ?? "p",
		title: "T",
		modelSelection: undefined,
		workspaceStrategy: { type: "root" },
		...(input.reuseExistingThread === undefined ? {} : { reuseExistingThread: input.reuseExistingThread }),
		...(input.text === undefined ? {} : { initialMessage: { messageId: `m-${input.commandId}`, text: input.text, ...(input.attachments === undefined ? {} : { attachments: input.attachments }) } }),
	});

const messageIds = async (bridge: Bridge, threadId: string) => (await bridge.projection(threadId)).projection.messages.map((message) => message.id);

it("a launch whose first message is refused leaves an empty thread, and the next send onto that id goes into it", { timeout: 30_000 }, async () => {
	const { f, bridge } = await boot();
	// This host keeps no attachments: the first message is refused after the thread was made.
	const upload = { type: "image", id: "upload", name: "x.png", mimeType: "image/png", sizeBytes: 1 } as never;
	await expect(launch(bridge, { commandId: "cmd-a", threadId: "t-a", text: "look", attachments: [upload] })).rejects.toThrow("This host takes no attachments.");
	expect(bridge.hasThread("t-a")).toBe(true);
	f.model.respond(fauxAssistantMessage("hello"));
	expect(await launch(bridge, { commandId: "cmd-b", threadId: "t-a", text: "hello" })).toBe("t-a");
	expect(await messageIds(bridge, "t-a")).toEqual(["m-cmd-b"]);
	// Now it is not empty: another launch onto it is taken.
	await expect(launch(bridge, { commandId: "cmd-c", threadId: "t-a", text: "more" })).rejects.toBeInstanceOf(ThreadIdTakenError);
	// An empty thread of another project is taken too.
	await f.threads.create({ threadId: "t-q", projectId: "q" });
	await expect(launch(bridge, { commandId: "cmd-d", threadId: "t-q" })).rejects.toBeInstanceOf(ThreadIdTakenError);
});

it("reuseExistingThread (T3 0.1.14): an empty active thread of the project is taken over; anything else is refused in T3's words", { timeout: 30_000 }, async () => {
	const { f, bridge } = await boot();
	await expect(launch(bridge, { commandId: "cmd-none", reuseExistingThread: true })).rejects.toThrow("Reusing an existing thread requires a thread id.");
	await expect(launch(bridge, { commandId: "cmd-missing", threadId: "t-missing", reuseExistingThread: true })).rejects.toThrow("Failed to launch thread");
	expect(bridge.hasThread("t-missing"), "nothing was made").toBe(false);
	const refusal = "Only an empty active thread in the target project can change workspace during launch.";
	await f.threads.create({ threadId: "t-q", projectId: "q" });
	await expect(launch(bridge, { commandId: "cmd-q", threadId: "t-q", reuseExistingThread: true })).rejects.toThrow(refusal);
	await f.threads.create({ threadId: "t-empty", projectId: "p" });
	f.model.respond(fauxAssistantMessage("hello"));
	expect(await launch(bridge, { commandId: "cmd-empty", threadId: "t-empty", text: "hello", reuseExistingThread: true })).toBe("t-empty");
	expect(await messageIds(bridge, "t-empty")).toEqual(["m-cmd-empty"]);
	await expect(launch(bridge, { commandId: "cmd-again", threadId: "t-empty", text: "more", reuseExistingThread: true })).rejects.toThrow(refusal);
	// Its own replay goes on.
	expect(await launch(bridge, { commandId: "cmd-empty", threadId: "t-empty", text: "hello", reuseExistingThread: true })).toBe("t-empty");
});
