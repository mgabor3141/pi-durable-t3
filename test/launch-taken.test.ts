// T3 0.1.14's launch onto a thread id that exists. T3 makes the thread and its first message in one command, so a
// refused first message leaves no thread; here a launch makes its thread first, so a first message refused after that
// leaves an empty one, and the person's next send (T3's web app keeps the draft's thread id) goes to the same id. Such a
// thread (a person's, with no parent, fork or pending context) is taken over, as T3 takes any empty thread over for
// `reuseExistingThread`; one that is not empty, or not a person's, is taken (`threadIdTaken`), or with
// `reuseExistingThread` refused as T3 refuses it ("Failed to launch thread", its reason as the cause). Of two launches
// at once onto one thread, the second is refused, as T3's claim (`expectedEmpty`) refuses it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Bridge, ThreadIdTakenError } from "../src/t3/bridge.ts";
import type { Provenance, ThreadLineage } from "../src/thread-records.ts";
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

const messageIds = async (bridge: Bridge, threadId: string) => (await bridge.projection(threadId)).projection.messages.filter((message) => message.role === "user").map((message) => message.id);

/** A launch's refusal as T3 words it on the wire: its message, and its reason as the cause. */
const refusedAs = async (launched: Promise<string>, cause: string | undefined) => {
	const error = await launched.then(
		() => undefined,
		(reason: unknown) => reason as Error,
	);
	expect(error?.message).toBe("Failed to launch thread");
	expect(error?.cause).toBe(cause);
};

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

it("without reuseExistingThread only a person's own empty thread is taken over: not an agent's, a child, a fork or a side chat", { timeout: 30_000 }, async () => {
	const { f, bridge } = await boot();
	const agent: Provenance = { createdBy: "agent", creationSource: "server" };
	const child: ThreadLineage = { parentThreadId: "t-parent", relationshipToParent: "subagent", rootThreadId: "t-parent" };
	await f.threads.create({ threadId: "t-agent", projectId: "p", provenance: agent });
	await f.threads.create({ threadId: "t-child", projectId: "p", lineage: child });
	await f.threads.create({ threadId: "t-fork", projectId: "p", forkedFrom: { type: "node", nodeId: "n" } });
	await f.threads.create({ threadId: "t-side", projectId: "p" });
	await f.threads.updateRecord("t-side", (record) => void (record.pendingContext = { type: "side_chat" } as never));
	for (const threadId of ["t-agent", "t-child", "t-fork", "t-side"]) {
		await expect(launch(bridge, { commandId: `cmd-${threadId}`, threadId, text: "mine" }), threadId).rejects.toBeInstanceOf(ThreadIdTakenError);
		expect(await messageIds(bridge, threadId), threadId).toEqual([]);
	}
	// reuseExistingThread takes any empty active thread of the project, as T3's does.
	f.model.respond(fauxAssistantMessage("hello"));
	expect(await launch(bridge, { commandId: "cmd-reuse-agent", threadId: "t-agent", text: "mine", reuseExistingThread: true })).toBe("t-agent");
});

it("of two launches at once onto one thread, one places its message and the other is refused; the same launch twice is one", { timeout: 30_000 }, async () => {
	const { f, bridge } = await boot();
	f.model.respond(fauxAssistantMessage("one"));
	f.model.respond(fauxAssistantMessage("two"));
	// Onto a new id: one makes the thread, the other finds it.
	const fresh = await Promise.allSettled([launch(bridge, { commandId: "cmd-n1", threadId: "t-new", text: "one" }), launch(bridge, { commandId: "cmd-n2", threadId: "t-new", text: "two" })]);
	expect(fresh.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
	expect(fresh.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))[0]).toBeInstanceOf(ThreadIdTakenError);
	expect(await messageIds(bridge, "t-new")).toHaveLength(1);
	// The same launch sent again while it runs (T3's web app resends after a lost connection) joins it and answers the
	// thread: it is not a second launch.
	f.model.respond(fauxAssistantMessage("once"));
	const resent = await Promise.allSettled([launch(bridge, { commandId: "cmd-r", threadId: "t-resent", text: "once" }), launch(bridge, { commandId: "cmd-r", threadId: "t-resent", text: "once" })]);
	expect(resent).toEqual([
		{ status: "fulfilled", value: "t-resent" },
		{ status: "fulfilled", value: "t-resent" },
	]);
	expect(await messageIds(bridge, "t-resent")).toEqual(["m-cmd-r"]);
	// Onto an empty thread, as a take-over and with reuseExistingThread.
	for (const reuse of [false, true]) {
		const threadId = `t-empty-${reuse}`;
		await f.threads.create({ threadId, projectId: "p" });
		f.model.respond(fauxAssistantMessage("one"));
		f.model.respond(fauxAssistantMessage("two"));
		const both = await Promise.allSettled([launch(bridge, { commandId: `cmd-${threadId}-1`, threadId, text: "one", reuseExistingThread: reuse }), launch(bridge, { commandId: `cmd-${threadId}-2`, threadId, text: "two", reuseExistingThread: reuse })]);
		expect(both.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
		const refused = both.flatMap((result) => (result.status === "rejected" ? [result.reason as Error] : []))[0]!;
		if (reuse) await refusedAs(Promise.reject(refused), `Thread ${threadId} is no longer empty.`);
		else expect(refused).toBeInstanceOf(ThreadIdTakenError);
		expect(await messageIds(bridge, threadId)).toHaveLength(1);
	}
});

it("reuseExistingThread (T3 0.1.14): an empty active thread of the project is taken over; anything else is refused in T3's words", { timeout: 30_000 }, async () => {
	const { f, bridge } = await boot();
	await refusedAs(launch(bridge, { commandId: "cmd-none", reuseExistingThread: true }), "Reusing an existing thread requires a thread id.");
	await refusedAs(launch(bridge, { commandId: "cmd-missing", threadId: "t-missing", reuseExistingThread: true }), undefined);
	expect(bridge.hasThread("t-missing"), "nothing was made").toBe(false);
	const refusal = "Only an empty active thread in the target project can change workspace during launch.";
	await f.threads.create({ threadId: "t-q", projectId: "q" });
	await refusedAs(launch(bridge, { commandId: "cmd-q", threadId: "t-q", reuseExistingThread: true }), refusal);
	await f.threads.create({ threadId: "t-empty", projectId: "p" });
	f.model.respond(fauxAssistantMessage("hello"));
	expect(await launch(bridge, { commandId: "cmd-empty", threadId: "t-empty", text: "hello", reuseExistingThread: true })).toBe("t-empty");
	expect(await messageIds(bridge, "t-empty")).toEqual(["m-cmd-empty"]);
	await refusedAs(launch(bridge, { commandId: "cmd-again", threadId: "t-empty", text: "more", reuseExistingThread: true }), refusal);
	// Its own replay goes on.
	expect(await launch(bridge, { commandId: "cmd-empty", threadId: "t-empty", text: "hello", reuseExistingThread: true })).toBe("t-empty");
});
