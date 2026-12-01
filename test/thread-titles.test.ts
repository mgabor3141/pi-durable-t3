// Thread titles (T3's Orchestrator `titleSeed` / `thread.metadata.update` / `thread.title.regeneration.complete` and
// ThreadTitleRegenerationService), driven on a real in-process `Bridge` over the chord objects with a scripted
// `titleThread` hook: the seed on the first message only, the hook's request, renames (cancelling an in-flight
// request), regenerate with and without the hook, "New thread" ignored, a restart, and launch titles.
import { sleep } from "./wait.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { Threads } from "../src/threads.ts";
import { Bridge } from "../src/t3/bridge.ts";
import type { TitleThread, TitleThreadRequest } from "../src/t3/config.ts";
import type { Logger } from "../src/t3/logging.ts";
import { scheduledTaskDispatch } from "../src/t3/scheduled-tasks.ts";
import { USER_ENTRY_KINDS } from "../src/t3/runs.ts";
import { failureMessage } from "../src/t3/thread-titles.ts";
import { conversation, makeThreads, restart, type ThreadsFixture, bridgeConfig } from "./threads-harness.ts";

const ctx = BACKGROUND_CONTEXT;
const warnings: string[] = [];
const log: Logger = { info: () => {}, warn: (message) => void warnings.push(message) };

async function until(what: string, test: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!(await test())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
}

/** A hook whose calls the test answers by hand. */
function manualHook() {
	const calls: { request: TitleThreadRequest; resolve: (title: string | undefined) => void; reject: (error: Error) => void }[] = [];
	const hook: TitleThread = (request) =>
		new Promise((resolve, reject) => {
			calls.push({ request, resolve, reject });
		});
	return { hook, calls };
}

async function start(fixture: ThreadsFixture, threads: Threads, titleThread?: TitleThread): Promise<{ bridge: Bridge }> {
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-titles-"));
	const bridge = new Bridge(
		bridgeConfig({ stateDir: scratch, registry: fixture.registry, ...(titleThread === undefined ? {} : { titleThread }) }),
		log,
		threads,
		fixture.model.models,
	);
	bridge.start();
	await bridge.loaded().catch(() => {});
	onTestFinished(async () => {
		await bridge.close();
		await rm(scratch, { recursive: true, force: true });
	});
	return { bridge };
}

const MODEL = { model: "faux/faux-1" };
const shell = (bridge: Bridge, threadId: string) =>
	bridge.shellSnapshot().threads.find((t) => (t.id as string) === threadId) as unknown as { title: string; titleRegeneration: unknown; lastTitleRegeneration: { status: string; message?: string; requestId: string } | null };
const send = (bridge: Bridge, threadId: string, n: number, titleSeed?: string) =>
	bridge.sendMessage({ threadId, commandId: `c${n}`, messageId: `m${n}`, text: `hello ${n}`, mode: "queue", ...(titleSeed === undefined ? {} : { titleSeed }) });

async function newThread(bridge: Bridge, threadId = "t1"): Promise<string> {
	await bridge.createThread({ threadId, projectId: "p" });
	await bridge.applySelection(threadId, MODEL);
	return threadId;
}

it("seeds the title on the first message only, asks the hook at the first user entry, and applies its answer", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	fixture.model.respond(...Array.from({ length: 4 }, () => fauxAssistantMessage("pong")));
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);
	const threadId = await newThread(bridge);
	expect(shell(bridge, threadId).title).toBe("New thread");

	await send(bridge, threadId, 1, "Seed title");
	expect(shell(bridge, threadId).title).toBe("Seed title");
	expect(shell(bridge, threadId).titleRegeneration).toMatchObject({ requestId: "c1" });
	await until("the hook call", () => calls.length === 1);
	const request = calls[0]!.request;
	expect(request).toMatchObject({ threadId, reason: "first-message", projectTitle: "p" });
	expect(request.previousTitle).toBeUndefined();
	expect(request.after, "not a side chat: the whole context counts").toBeUndefined();
	const head = (await fixture.threads.thread(threadId))!.head;
	expect(request.conversationId).toBe(head);
	const entries = (await (await conversation(fixture.harness, head)).context(ctx)).entries;
	const firstUser = entries.find((entry) => USER_ENTRY_KINDS.has(entry.kind))!;
	expect(request.at).toBe(firstUser.id);

	calls[0]!.resolve("  Generated title ");
	await until("the generated title", () => shell(bridge, threadId).title === "Generated title");
	expect(shell(bridge, threadId).titleRegeneration).toBeNull();
	expect(shell(bridge, threadId).lastTitleRegeneration, "a first title reports no outcome, as in T3").toBeNull();
	expect((await fixture.threads.thread(threadId))!.title).toBe("Generated title");

	// A later message's seed changes nothing and asks nothing.
	await until("the first reply", async () => (await bridge.projection(threadId)).projection.messages.length >= 2);
	await send(bridge, threadId, 2, "Another seed");
	await sleep(200);
	expect(shell(bridge, threadId).title).toBe("Generated title");
	expect(calls).toHaveLength(1);
}, 30_000);

it("a rename is durable and cancels an in-flight generation (abort fires, the late result is ignored)", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	fixture.model.respond(fauxAssistantMessage("pong"));
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);
	const threadId = await newThread(bridge);
	await send(bridge, threadId, 1, "Seed");
	await until("the hook call", () => calls.length === 1);
	const { signal } = calls[0]!.request;
	expect(signal.aborted).toBe(false);

	await bridge.updateThreadMetadata({ commandId: "r1", threadId, title: "  My name " });
	expect(signal.aborted).toBe(true);
	expect(shell(bridge, threadId)).toMatchObject({ title: "My name", titleRegeneration: null });
	calls[0]!.resolve("Too late");
	await sleep(100);
	expect(shell(bridge, threadId).title).toBe("My name");
	expect((await fixture.threads.thread(threadId))!.title).toBe("My name");
	await expect(bridge.updateThreadMetadata({ commandId: "r2", threadId, title: "  " })).rejects.toThrow(/empty/);
	await expect(bridge.updateThreadMetadata({ commandId: "r3", threadId, linkedPullRequest: { number: 1 } })).rejects.toThrow(/pull requests/);
	await expect(bridge.updateThreadMetadata({ commandId: "r4", threadId, branch: "main" })).rejects.toThrow(/not supported/);
}, 30_000);

it("regenerate asks with the latest entry and the previous title; 'New thread', the same title, and a failure change nothing", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	fixture.model.respond(fauxAssistantMessage("pong"));
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);
	const threadId = await newThread(bridge);
	await send(bridge, threadId, 1, "Seed");
	await until("the hook call", () => calls.length === 1);
	calls[0]!.resolve("New thread");
	await until("the request completes", () => shell(bridge, threadId).titleRegeneration === null);
	expect(shell(bridge, threadId).title).toBe("Seed");
	await until("the reply", async () => (await bridge.projection(threadId)).projection.messages.length >= 2);

	await bridge.updateThreadMetadata({ commandId: "g1", threadId, regenerateTitle: true });
	expect(shell(bridge, threadId).titleRegeneration).toMatchObject({ requestId: "g1" });
	await until("the regenerate call", () => calls.length === 2);
	const head = (await fixture.threads.thread(threadId))!.head;
	const entries = (await (await conversation(fixture.harness, head)).context(ctx)).entries;
	expect(calls[1]!.request).toMatchObject({ reason: "regenerate", previousTitle: "Seed", at: entries.at(-1)!.id, conversationId: head });
	calls[1]!.resolve("Seed");
	await until("the same title completes", () => shell(bridge, threadId).titleRegeneration === null);
	expect(shell(bridge, threadId).title).toBe("Seed");
	// T3 0.1.11's `lastTitleRegeneration`, which the web app reports as "Title kept".
	expect(shell(bridge, threadId).lastTitleRegeneration).toMatchObject({ status: "unchanged", requestId: "g1" });
	expect(shell(bridge, threadId).lastTitleRegeneration?.message).toBeUndefined();

	await bridge.updateThreadMetadata({ commandId: "g2", threadId, regenerateTitle: true });
	await until("the second regenerate call", () => calls.length === 3);
	calls[2]!.reject(new Error(`Request failed\n\n  ${"overloaded ".repeat(40)}  \n`));
	await until("the failure completes", () => shell(bridge, threadId).titleRegeneration === null);
	expect(shell(bridge, threadId).title).toBe("Seed");
	expect(warnings).toContain("Thread title generation failed");
	// The web app's "Failed to regenerate thread title" names why: the error's last line, at most 300 characters.
	const failed = shell(bridge, threadId).lastTitleRegeneration!;
	expect(failed).toMatchObject({ status: "failed", requestId: "g2" });
	expect(failed.message).toBe(`${"overloaded ".repeat(40).trim().slice(0, 299)}…`);
	expect((await bridge.projection(threadId)).projection.thread.lastTitleRegeneration).toMatchObject({ status: "failed", requestId: "g2" });

	// A newer request supersedes an older one; `regenerateTitle: false` clears it.
	await bridge.updateThreadMetadata({ commandId: "g3", threadId, regenerateTitle: true });
	await until("the g3 call", () => calls.length === 4);
	await bridge.updateThreadMetadata({ commandId: "g4", threadId, regenerateTitle: true });
	await until("the g4 call", () => calls.length === 5);
	expect(calls[3]!.request.signal.aborted).toBe(true);
	calls[3]!.resolve("Stale");
	calls[4]!.resolve("Fresh title");
	await until("the fresh title", () => shell(bridge, threadId).title === "Fresh title");
	expect(shell(bridge, threadId).lastTitleRegeneration).toMatchObject({ status: "renamed", requestId: "g4" });
	await bridge.updateThreadMetadata({ commandId: "g5", threadId, regenerateTitle: true });
	await until("the call", () => calls.length === 6);
	await bridge.updateThreadMetadata({ commandId: "g6", threadId, regenerateTitle: false });
	expect(calls[5]!.request.signal.aborted).toBe(true);
	expect(shell(bridge, threadId).titleRegeneration).toBeNull();
}, 30_000);

it("without a hook: the seed and renames work, regenerate is refused, nothing is pending", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	fixture.model.respond(fauxAssistantMessage("pong"));
	const { bridge } = await start(fixture, fixture.threads);
	const threadId = await newThread(bridge);
	await send(bridge, threadId, 1, "Seed only");
	expect(shell(bridge, threadId)).toMatchObject({ title: "Seed only", titleRegeneration: null });
	await expect(bridge.updateThreadMetadata({ commandId: "g1", threadId, regenerateTitle: true })).rejects.toThrow(/no title generator/);
	await bridge.renameThread(threadId, "Renamed");
	expect(shell(bridge, threadId).title).toBe("Renamed");
}, 30_000);

it("a restart keeps the title and shows no generation in progress", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	fixture.model.respond(fauxAssistantMessage("pong"));
	const { hook, calls } = manualHook();
	const first = await start(fixture, fixture.threads, hook);
	const threadId = await newThread(first.bridge);
	await send(first.bridge, threadId, 1, "Before restart");
	await until("the hook call", () => calls.length === 1);
	expect(shell(first.bridge, threadId).titleRegeneration).not.toBeNull();
	await first.bridge.close();

	const reopened = await restart(fixture);
	onTestFinished(async () => void (await reopened.harness.close(ctx).catch(() => {})));
	const second = await start(fixture, reopened.threads, hook);
	await until("the directory", () => second.bridge.hasThread(threadId));
	expect(shell(second.bridge, threadId)).toMatchObject({ title: "Before restart", titleRegeneration: null });
}, 30_000);

it("a launch stores its title; generateTitle seeds a generation; a scheduled task's launch keeps its title", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	fixture.model.respond(...Array.from({ length: 4 }, () => fauxAssistantMessage("pong")));
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);

	const plain = await bridge.launchThread({ commandId: "l1", threadId: "launched", projectId: "p", title: "Launch title", modelSelection: MODEL });
	expect(shell(bridge, plain)).toMatchObject({ title: "Launch title", titleRegeneration: null });

	const seeded = await bridge.launchThread({
		commandId: "l2", threadId: "seeded", projectId: "p", title: "Draft title", generateTitle: true, modelSelection: MODEL,
		initialMessage: { messageId: "lm2", text: "do the thing" },
	});
	expect(shell(bridge, seeded)).toMatchObject({ title: "Draft title", titleRegeneration: { requestId: "l2" } });
	await until("the hook call", () => calls.length === 1);
	expect(calls[0]!.request).toMatchObject({ threadId: "seeded", reason: "first-message" });
	calls[0]!.resolve("Thing doing");
	await until("the generated title", () => shell(bridge, seeded).title === "Thing doing");

	await scheduledTaskDispatch(bridge).launch({ commandId: "s1", messageId: "sm1", projectId: "p", title: "Nightly report", text: "report", modelSelection: MODEL as never, provenance: { createdBy: "user", creationSource: "web" } });
	const scheduled = bridge.shellSnapshot().threads.find((t) => (t as unknown as { title: string }).title === "Nightly report");
	expect(scheduled).toBeDefined();
	await sleep(100);
	expect(calls).toHaveLength(1);
}, 30_000);

it("close aborts a pending generation", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	fixture.model.respond(fauxAssistantMessage("pong"));
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);
	const threadId = await newThread(bridge);
	await send(bridge, threadId, 1, "Seed");
	await until("the hook call", () => calls.length === 1);
	await bridge.close();
	expect(calls[0]!.request.signal.aborted).toBe(true);
}, 30_000);

it("a first message that fails leaves no seed title (T3 stores both in one command)", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);
	const threadId = await newThread(bridge);
	fixture.threads.submit = async () => {
		throw new Error("refused");
	};
	await expect(send(bridge, threadId, 1, "Seed")).rejects.toThrow();
	await until("the title restored", () => shell(bridge, threadId).title === "New thread");
	expect(shell(bridge, threadId).titleRegeneration).toBeNull();
	expect((await fixture.threads.thread(threadId))!.title).toBe("");
	expect(calls).toHaveLength(0);
}, 30_000);

it("hands the title hook T3's text-generation model (when it names one of this host's) and its title instructions", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	fixture.model.respond(...Array.from({ length: 4 }, () => fauxAssistantMessage("pong")));
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);
	// T3's stored default is its own (a Codex model): nothing here, so the thread's model is used.
	expect(bridge.textGenerationModel()).toBeUndefined();
	bridge.config.settings.update({ textGenerationModelSelection: { instanceId: "pi", model: "faux/nope" } } as never);
	expect(bridge.textGenerationModel(), "a model this host lacks").toBeUndefined();
	bridge.config.settings.update({ textGenerationModelSelection: { instanceId: "pi", model: "faux/faux-1", options: [{ id: "thinking", value: "low" }] } } as never);
	bridge.config.settings.update({ threadTitleInstructions: "  Use sentence case.  " } as never);
	expect(bridge.textGenerationModel()).toEqual({ provider: "faux", modelId: "faux-1", thinkingLevel: "low" });

	// The picker's hidden models, for an integrator that lists models to its agent: this host's provider only.
	expect([...bridge.hiddenModels()]).toEqual([]);
	bridge.config.settings.update({ setModelsHidden: [{ provider: "pi", model: "faux/faux-2", hidden: true }, { provider: "codex", model: "gpt-x", hidden: true }] } as never);
	expect([...bridge.hiddenModels()]).toEqual(["faux/faux-2"]);
	bridge.config.settings.update({ setModelsHidden: [{ provider: "pi", model: "faux/faux-2", hidden: false }] } as never);
	expect([...bridge.hiddenModels()]).toEqual([]);

	const threadId = await newThread(bridge);
	await send(bridge, threadId, 1, "Seed");
	await until("the hook call", () => calls.length === 1);
	expect(calls[0]!.request.model).toEqual({ provider: "faux", modelId: "faux-1", thinkingLevel: "low" });
	expect(calls[0]!.request.guidance, "T3's title guidance, trimmed").toBe("Use sentence case.");
	calls[0]!.resolve(undefined);
}, 30_000);

it("a title chosen before the first message is kept; a placeholder, a side chat's and a fork's are not (T3 0.1.11)", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	fixture.model.respond(...Array.from({ length: 8 }, () => fauxAssistantMessage("pong")));
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);

	// Named on create (an agent's launch that tracks an issue): the first message's seed does not replace it.
	await bridge.createThread({ threadId: "named", projectId: "p", title: "Issue 42: login" });
	await bridge.applySelection("named", MODEL);
	await send(bridge, "named", 1, "work on this");
	expect(shell(bridge, "named")).toMatchObject({ title: "Issue 42: login", titleRegeneration: null });
	// An agent's placeholder is replaced.
	await bridge.createThread({ threadId: "placeholder", projectId: "p", title: "Main thread 2" });
	await bridge.applySelection("placeholder", MODEL);
	await send(bridge, "placeholder", 2, "Fix the docs");
	expect(shell(bridge, "placeholder").title).toBe("Fix the docs");
	await until("the placeholder's hook call", () => calls.length === 1);
	calls[0]!.resolve(undefined);

	// A side chat's title is replaced by its first message, unless it was renamed first.
	await until("the placeholder's reply", async () => (await bridge.projection("placeholder")).projection.messages.length >= 2);
	await bridge.forkThread({ sourceThreadId: "placeholder", targetThreadId: "side", title: "Side chat", sideChat: true });
	await bridge.forkThread({ sourceThreadId: "placeholder", targetThreadId: "side-renamed", title: "Side chat", sideChat: true });
	await bridge.renameThread("side-renamed", "My side question");
	expect(bridge.threadRecord("side-renamed")!.titleRenamed).toBe(true);
	await send(bridge, "side-renamed", 3, "what about the tests");
	expect(shell(bridge, "side-renamed")).toMatchObject({ title: "My side question", titleRegeneration: null });
	await send(bridge, "side", 4, "what about the build");
	expect(shell(bridge, "side").title).toBe("what about the build");
	await until("the side chat's hook call", () => calls.length === 2);
	// A side chat is titled from its own messages: the hook is told where the main thread's history ends.
	expect(calls[1]!.request).toMatchObject({ threadId: "side", after: bridge.threadRecord("side")!.forkEntryId, projectTitle: "p" });
	calls[1]!.resolve(undefined);

	// A generated title clears the rename.
	await until("the side chat's reply", async () => (await bridge.projection("side-renamed")).projection.messages.length >= 2);
	await bridge.updateThreadMetadata({ commandId: "g1", threadId: "side-renamed", regenerateTitle: true });
	await until("the regenerate call", () => calls.length === 3);
	calls[2]!.resolve("Testing questions");
	await until("the generated title", () => shell(bridge, "side-renamed").title === "Testing questions");
	expect(bridge.threadRecord("side-renamed")!.titleRenamed).toBeUndefined();
}, 30_000);

it("regenerating a thread with nothing the model was told fails without asking the hook (a `/reload` alone)", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);
	const threadId = await newThread(bridge);
	await bridge.sendMessage({ threadId, commandId: "c1", messageId: "m1", text: "/reload", mode: "start" });
	await bridge.updateThreadMetadata({ commandId: "g1", threadId, regenerateTitle: true });
	await until("the outcome", () => shell(bridge, threadId).lastTitleRegeneration !== null);
	expect(shell(bridge, threadId).lastTitleRegeneration).toMatchObject({ status: "failed", message: "This thread has no messages to title yet." });
	expect(calls).toHaveLength(0);
}, 30_000);

it("regenerating a thread with no messages of its own fails, saying so", async () => {
	const fixture = await makeThreads({ projects: [{ id: "p" }] });
	const { hook, calls } = manualHook();
	const { bridge } = await start(fixture, fixture.threads, hook);
	const threadId = await newThread(bridge);
	await bridge.updateThreadMetadata({ commandId: "g1", threadId, regenerateTitle: true });
	await until("the outcome", () => shell(bridge, threadId).lastTitleRegeneration !== null);
	expect(shell(bridge, threadId)).toMatchObject({ title: "New thread", titleRegeneration: null, lastTitleRegeneration: { status: "failed", message: "This thread has no messages to title yet.", requestId: "g1" } });
	expect(calls).toHaveLength(0);
}, 30_000);

it("a failure's message is not cut inside a surrogate pair (T3 0.1.12)", () => {
	expect(failureMessage(new Error(`${"x".repeat(298)}😀 and more`))).toBe(`${"x".repeat(298)}…`);
	expect(failureMessage(new Error(`${"x".repeat(297)}😀 and more`))).toBe(`${"x".repeat(297)}😀…`);
	expect(failureMessage(new Error("short"))).toBe("short");
});
