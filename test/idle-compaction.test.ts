// T3's idle compaction, "Before the cache expires": a thread left alone with a large context is compacted shortly
// before the provider drops its prompt cache, while the summary can still read the conversation from it. The provider
// says which lifetime a request's cache got, the model how long that is, and the bridge sends `/compact` as T3 does.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { ServerSettingsStore } from "../src/settings.ts";
import { Bridge } from "../src/t3/bridge.ts";
import { IDLE_COMPACTION_LEAD_MS, IDLE_COMPACTION_MIN_TOKENS, IdleCompaction } from "../src/t3/idle-compaction.ts";
import { ThreadOps } from "../src/t3/thread-ops.ts";
import { conversation, createNamed, idle, makeThreads, bridgeConfig } from "./threads-harness.ts";

afterEach(() => void (IdleCompaction.limits = { minTokens: IDLE_COMPACTION_MIN_TOKENS, leadMs: IDLE_COMPACTION_LEAD_MS }));

type Message = { id: string; text: string; role: string; createdBy: string; creationSource: string; idleCompaction?: string };
type Usage = { usedTokens: number; promptCacheTtlMs?: number; promptCacheExpiresAt?: string; updatedAt: string };

// Long enough that a compaction has something to cut (it keeps the last 20k tokens).
const long = "x".repeat(120_000);
// A compaction's reply. It is queued with the second turn's answer, so a compaction that starts at any time after that
// turn succeeds and is counted: one that finds no reply fails without writing a compaction, and is not retried.
const summary = "## Goal\nsummarized";

async function setup(settings: object) {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	// The model says how long its provider keeps a cache entry (pi-ai's `Model.promptCache`), as Anthropic's do.
	(f.model.faux.models[0] as { promptCache?: object }).promptCache = { short: 300, long: 3600 };
	const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-idle-"));
	onTestFinished(() => rm(scratch, { recursive: true, force: true }));
	const store = ServerSettingsStore.open(scratch);
	if (Object.keys(settings).length > 0) store.update(settings);
	const logged: string[] = [];
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry, settings: store }), { info: (message: string, fields?: unknown) => void logged.push(`${message} ${JSON.stringify(fields ?? {})}`), warn: (message: string, fields?: unknown) => void logged.push(`WARN ${message} ${JSON.stringify(fields ?? {})}`), error: () => {}, debug: () => {} } as never, f.threads, f.model.models);
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	let sent = 0;
	const turn = async (text: string, answer: string, ...later: string[]) => {
		const n = ++sent;
		f.model.append(...[answer, ...later].map((reply) => fauxAssistantMessage(reply)));
		await bridge.sendMessage({ threadId: "t", commandId: `c${n}`, messageId: `m${n}`, text, mode: "start" });
		await idle(f.harness, thread.head);
	};
	const compactions = async () => (await (await conversation(f.harness, thread.head)).entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)).items.filter((entry) => entry.kind === "pi.compaction").length;
	return { f, bridge, thread, turn, compactions, logged, store };
}

it("compacts an idle thread shortly before its prompt cache expires, once, and says it did", { timeout: 60_000 }, async () => {
	// The cache lives 300 seconds from the request: start a second after it instead of two minutes before the end.
	IdleCompaction.limits = { minTokens: 1000, leadMs: 299_000 };
	const { f, bridge, thread, turn, compactions, logged } = await setup({ idleCompaction: "beforeCacheExpires" });
	await turn("one", "first" + long);
	await turn("two", "second" + long, summary);
	// T3 is told when the cache of the run's last request expires: five minutes after it, the lifetime it was written with.
	const usage = (await bridge.projection("t")).projection.providerTurns.at(-1)!.tokenUsage as unknown as Usage;
	expect(usage.promptCacheTtlMs).toBe(300_000);
	const expires = Date.parse(usage.promptCacheExpiresAt!);
	expect(expires).toBeGreaterThan(Date.now() + 290_000);
	expect(expires).toBeLessThan(Date.now() + 300_000);

	await expect.poll(compactions, { timeout: 20_000 }).toBe(1);
	await idle(f.harness, thread.head);
	const messages = (await bridge.projection("t")).projection.messages as unknown as Message[];
	// The `/compact` is the host's own, marked as T3 marks its own.
	expect(messages.find((message) => message.text === "/compact")).toMatchObject({ role: "user", createdBy: "agent", creationSource: "server", idleCompaction: "beforeCacheExpires" });
	// A thread read names it the system's (T3 0.1.12), not the agent's the message names.
	const read = await new ThreadOps(bridge, "env-1", { info: () => {}, warn: () => {} }).read({ client: { sessionId: "s", access: "full-access" } }, { threadId: ThreadId.make("t"), limit: 50 });
	expect(read.items.find((item) => item.text === "/compact")).toMatchObject({ createdBy: "system", creationSource: "server" });
	expect(read.items.find((item) => item.text === "one")).toMatchObject({ createdBy: "user" });
	expect(logged.some((line) => line.startsWith("compacting an idle thread before its prompt cache expires"))).toBe(true);
	// The context meter follows: the newest report is an estimate of what is left, not the size from before.
	const after = (await bridge.projection("t")).projection.providerTurns.at(-1)!.tokenUsage as unknown as Usage & { usedTokens: number; updatedAt: string };
	expect(after.usedTokens).toBeGreaterThan(0);
	expect(after.usedTokens).toBeLessThan((usage as unknown as { usedTokens: number }).usedTokens);
	expect(Date.parse(after.updatedAt)).toBeGreaterThanOrEqual(Date.parse((usage as unknown as { updatedAt: string }).updatedAt));
	// A compaction is not compacted: one idle spell, one compaction. The log counts every start, even one that would fail.
	await sleep(2500);
	expect(await compactions()).toBe(1);
	expect(logged.filter((line) => line.startsWith("compacting an idle thread")).length).toBe(1);
	expect(logged.filter((line) => line.startsWith("WARN"))).toEqual([]);
});

it("leaves a thread alone under T3's other settings, under the floor, and when the thread went on", { timeout: 60_000 }, async () => {
	IdleCompaction.limits = { minTokens: 1000, leadMs: 299_000 };
	// T3's default is "When you return", which its web app does for Claude threads only: nothing happens here.
	const off = await setup({});
	await off.turn("one", "first" + long);
	await off.turn("two", "second" + long, summary);
	await sleep(2500);
	expect(await off.compactions()).toBe(0);

	// Under the floor (T3's 200,000 tokens) a cold re-read is cheap.
	IdleCompaction.limits = { minTokens: 10_000_000, leadMs: 299_000 };
	const small = await setup({ idleCompaction: "beforeCacheExpires" });
	await small.turn("one", "first" + long);
	await small.turn("two", "second" + long, summary);
	await sleep(2500);
	expect(await small.compactions()).toBe(0);

	// A thread that is used again is not idle: the timer of the earlier run is replaced by the later run's.
	IdleCompaction.limits = { minTokens: 1000, leadMs: 297_500 };
	const busy = await setup({ idleCompaction: "beforeCacheExpires" });
	await busy.turn("one", "first" + long);
	await sleep(1200);
	await busy.turn("two", "second" + long, summary);
	await sleep(1500);
	expect(await busy.compactions(), "2.5 seconds after the first run, 1.5 after the second").toBe(0);
	await expect.poll(busy.compactions, { timeout: 20_000 }).toBe(1);
});

it("compacts a snoozed thread too, which stays snoozed", { timeout: 60_000 }, async () => {
	// A snoozed thread is compacted too (T3 leaves it alone): it is put aside to be taken up again, and its context
	// would otherwise be read again whole by the first message after the snooze. It stays snoozed.
	IdleCompaction.limits = { minTokens: 1000, leadMs: 298_500 };
	const snoozed = await setup({ idleCompaction: "beforeCacheExpires" });
	await snoozed.turn("one", "first" + long);
	await snoozed.turn("two", "second" + long, summary);
	const until = new Date(Date.now() + 3_600_000).toISOString();
	await snoozed.bridge.sidebar.snooze("t", until);
	await expect.poll(snoozed.compactions, { timeout: 20_000 }).toBe(1);
	expect(String((await snoozed.bridge.projection("t")).shell.snoozedUntil)).toBe(String(DateTime.makeUnsafe(until)));
});

it("compacts a thread whose child threads still work: a child's report comes as a message of its own (T3 0.1.12)", { timeout: 60_000 }, async () => {
	IdleCompaction.limits = { minTokens: 1000, leadMs: 298_500 };
	const parent = await setup({ idleCompaction: "beforeCacheExpires" });
	await parent.f.threads.create({ threadId: "child", projectId: "p", lineage: { parentThreadId: "t", relationshipToParent: "subagent", rootThreadId: "t" }, spawn: { parentRunId: "r", prompt: "work" } });
	await parent.turn("one", "first" + long);
	await parent.turn("two", "second" + long, summary);
	expect(parent.bridge.threadRecord("child")?.spawn?.outcome, "the child still works").toBeUndefined();
	await expect.poll(parent.compactions, { timeout: 20_000 }).toBe(1);
});

it("turning the setting on covers a thread that is idle already, as a start of the bridge does", { timeout: 60_000 }, async () => {
	IdleCompaction.limits = { minTokens: 1000, leadMs: 299_000 };
	const { turn, compactions, store } = await setup({});
	await turn("one", "first" + long);
	await turn("two", "second" + long, summary);
	await sleep(1500);
	expect(await compactions()).toBe(0);
	// The same look the bridge takes when it starts: the threads whose latest run completed within the cache's lifetime.
	store.update({ idleCompaction: "beforeCacheExpires" });
	await expect.poll(compactions, { timeout: 20_000 }).toBe(1);
});

it("an idle compaction stays out of the thread's shell: the user's last turn stays its latest run, also in the summary (T3's isSilentRunForShell)", { timeout: 60_000 }, async () => {
	IdleCompaction.limits = { minTokens: 1000, leadMs: 299_000 };
	const { f, bridge, thread, turn, compactions } = await setup({ idleCompaction: "beforeCacheExpires" });
	await turn("one", "first" + long);
	await turn("two", "second" + long, summary);
	const before = bridge.threadShell("t");
	expect(before.status).toBe("completed");
	// Every shell T3's clients are sent meanwhile: none shows the compaction running or as the latest run, so T3 does
	// not announce "Thread completed" for it.
	const shells: OrchestrationV2ThreadShell[] = [];
	const stop = bridge.onShell((item) => {
		if (item.kind === "thread.updated" && item.thread.id === "t") shells.push(item.thread);
	});
	onTestFinished(stop);
	await expect.poll(compactions, { timeout: 20_000 }).toBe(1);
	await idle(f.harness, thread.head);
	const compaction = await bridge.waitFor("t", (projection) => projection.runs.find((run) => projection.messages.some((message) => message.id === run.userMessageId && message.text === "/compact" && run.status === "completed")), 10_000);
	expect(compaction).toBeDefined();
	const shown = (shell: OrchestrationV2ThreadShell) => JSON.parse(JSON.stringify({ latestRunId: shell.latestRunId, latestRunRequestedAt: shell.latestRunRequestedAt, latestRunCompletedAt: shell.latestRunCompletedAt, status: shell.status, activeRunId: shell.activeRunId, activityRunStatus: shell.activityRunStatus, latestUserMessageAt: shell.latestUserMessageAt, latestVisibleMessage: shell.latestVisibleMessage }));
	expect(shown(bridge.threadShell("t"))).toEqual(shown(before));
	for (const shell of shells) expect(shown(shell)).toEqual(shown(before));
	// The summary keeps that run too, for the thread once it is not open.
	await expect.poll(() => bridge.threadRecord("t")?.summary?.latestRun?.id).toBe(before.latestRunId);
	// T3 0.1.14: a thread read reports the shell's status and runs, as its list row does, so the compaction is not its
	// latest run there either.
	const ops = new ThreadOps(bridge, "env-1", { info: () => {}, warn: () => {} });
	const caller = { client: { sessionId: "s", access: "full-access" as const } };
	const read = (await ops.read(caller, { threadId: ThreadId.make("t") })).thread;
	const row = ops.list(caller, { projectId: "p" as never }).threads.find((thread) => thread.threadId === "t")!;
	expect([read.status, read.latestRunId, read.activeRunId]).toEqual(["completed", before.latestRunId, null]);
	expect([row.status, row.latestRunId]).toEqual([read.status, read.latestRunId]);
});
