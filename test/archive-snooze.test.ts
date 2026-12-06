// T3's archive and snooze, kept on the thread as T3's server keeps them: an archived thread leaves the live sidebar for
// the archive, and refuses sidebar changes until unarchived; a snoozed thread hides until its time, a message someone
// sends wakes it (an automatic one does not), and the settlement sweep leaves it alone while it sleeps.
import { until } from "./wait.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "effect";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ServerSettingsStore } from "../src/settings.ts";
import { Bridge } from "../src/t3/bridge.ts";
import type { Logger } from "../src/t3/logging.ts";
import { createNamed, gated, makeThreads, bridgeConfig } from "./threads-harness.ts";

const log: Logger = { info: () => {}, warn: () => {} };
const iso = (value: DateTime.Utc | null | undefined): string | null => (value == null ? null : DateTime.formatIso(value));

afterEach(() => vi.restoreAllMocks());

async function fixture() {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const create = createNamed(f.threads, f.harness, f.model);
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-sidebar-"));
	const settings = ServerSettingsStore.open(scratch);
	const bridges: Bridge[] = [];
	const bridge = (): Bridge => {
		const made = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry, settings }), log, f.threads, f.model.models);
		bridges.push(made);
		return made;
	};
	onTestFinished(async () => {
		for (const made of bridges) await made.close();
		await rm(scratch, { recursive: true, force: true });
	});
	return { ...f, create, settings, bridge };
}

import { dispatchCommand } from "../src/t3/dispatch.ts";


const user = { createdBy: "user", creationSource: "web" } as const;
let commands = 0;
const dispatch = (bridge: Bridge, command: Record<string, unknown>) => dispatchCommand(bridge, { commandId: `cmd-${++commands}`, ...command } as never, user, log);
const day = 24 * 60 * 60 * 1000;

it("archive: out of the live sidebar and into the archive, refusing sidebar changes, until unarchived", { timeout: 30_000 }, async () => {
	const f = await fixture();
	await f.create({ threadId: "t", projectId: "p" });
	await f.create({ threadId: "other", projectId: "p" });
	const bridge = f.bridge();
	const pushed: any[] = [];
	bridge.onShell((item) => pushed.push(item));
	bridge.start();
	await bridge.loaded();
	bridge.shellSnapshot();

	await dispatch(bridge, { type: "thread.archive", threadId: "t" });
	expect(pushed.at(-1)).toMatchObject({ kind: "thread.removed", location: "active", threadId: "t" });
	expect((bridge.shellSnapshot() as any).threads.map((thread: any) => thread.id)).toEqual(["other"]);
	const archived = bridge.archivedShellSnapshot();
	expect(archived.threads.map((thread) => thread.id)).toEqual(["t"]);
	expect(archived.threads[0]!.archivedAt).not.toBeNull();
	expect(archived.projects.map((project) => project.id)).toContain("p");

	await expect(dispatch(bridge, { type: "thread.archive", threadId: "t" })).rejects.toThrow(/already archived/);
	for (const command of [{ type: "thread.pin" }, { type: "thread.settle" }, { type: "thread.snooze", snoozedUntil: new Date(Date.now() + day).toISOString() }, { type: "thread.active.reorder", orderKey: "m" }]) {
		await expect(dispatch(bridge, { ...command, threadId: "t" })).rejects.toThrow(/is archived/);
	}
	// A restart keeps it archived.
	const fresh = f.bridge();
	fresh.start();
	await fresh.loaded();
	expect(fresh.archivedShellSnapshot().threads.map((thread) => thread.id)).toEqual(["t"]);

	await dispatch(bridge, { type: "thread.unarchive", threadId: "t" });
	expect(pushed.at(-1)).toMatchObject({ kind: "thread.updated", location: "active", thread: { id: "t", archivedAt: null } });
	expect((bridge.shellSnapshot() as any).threads.map((thread: any) => thread.id).sort()).toEqual(["other", "t"]);
	expect(bridge.archivedShellSnapshot().threads).toEqual([]);
	await expect(dispatch(bridge, { type: "thread.unarchive", threadId: "t" })).rejects.toThrow(/not archived/);
});

it("snooze: until a future time; a message someone sends wakes it, an automatic one does not; pin and settle end it", { timeout: 30_000 }, async () => {
	const f = await fixture();
	await f.create({ threadId: "t", projectId: "p" });
	const bridge = f.bridge();
	bridge.start();
	await bridge.loaded();
	const wakeAt = new Date(Date.now() + day).toISOString();
	const snooze = () => dispatch(bridge, { type: "thread.snooze", threadId: "t", snoozedUntil: wakeAt });

	await expect(dispatch(bridge, { type: "thread.snooze", threadId: "t", snoozedUntil: new Date(Date.now() - 1000).toISOString() })).rejects.toThrow(/not in the future/);
	await snooze();
	let shell = bridge.threadShell("t");
	expect(iso(shell.snoozedUntil)).toBe(wakeAt);
	expect(shell.snoozedAt).not.toBeNull();

	// Unsnooze: awake, and stamped.
	await dispatch(bridge, { type: "thread.unsnooze", threadId: "t" });
	shell = bridge.threadShell("t");
	expect([shell.snoozedUntil, shell.snoozedAt]).toEqual([null, null]);
	expect((await bridge.projection("t")).projection.thread.lastSnoozeWakeAt).not.toBeNull();

	// A child's report (automatic) leaves it snoozed; a message someone sends wakes it.
	await snooze();
	f.model.respond(fauxAssistantMessage("noted"), fauxAssistantMessage("checked"), fauxAssistantMessage("hi"));
	await bridge.sendMessage({ threadId: "t", commandId: "c-report", messageId: "m-report", text: "A child finished.", mode: "queue", automatic: true });
	await until("the report's run", () => bridge.threadShell("t").status === "completed");
	expect(iso(bridge.threadShell("t").snoozedUntil)).toBe(wakeAt);
	await bridge.sendMessage({ threadId: "t", commandId: "c-note", messageId: "m-note", text: "fyi", mode: "queue", note: true });
	expect(iso(bridge.threadShell("t").snoozedUntil)).toBe(wakeAt);
	// Nor does a scheduled task's prompt (T3 0.1.13: an automatic wake), though it runs.
	await bridge.sendMessage({ threadId: "t", commandId: "c-task", messageId: "scheduled-task-message:task-1:1:scheduled", text: "check the build", mode: "queue", provenance: { createdBy: "user", creationSource: "server" } });
	await until("the task's run", () => bridge.threadShell("t").latestVisibleMessage?.text === "checked" && bridge.threadShell("t").status === "completed");
	expect(iso(bridge.threadShell("t").snoozedUntil)).toBe(wakeAt);
	await bridge.sendMessage({ threadId: "t", commandId: "c-user", messageId: "m-user", text: "hello", mode: "start" });
	expect(bridge.threadShell("t").snoozedUntil).toBeNull();
	await until("the reply", () => bridge.threadShell("t").status === "completed" && bridge.threadShell("t").latestVisibleMessage?.text === "hi");

	// Pinning wakes it; settling clears it.
	await snooze();
	await dispatch(bridge, { type: "thread.pin", threadId: "t" });
	expect(bridge.threadShell("t").snoozedUntil).toBeNull();
	await dispatch(bridge, { type: "thread.unpin", threadId: "t" });
	await snooze();
	await dispatch(bridge, { type: "thread.settle", threadId: "t" });
	expect([bridge.threadShell("t").settledOverride, bridge.threadShell("t").snoozedUntil]).toEqual(["settled", null]);
});

it("a thread with a message waiting in its queue cannot be snoozed", { timeout: 30_000 }, async () => {
	const f = await fixture();
	await f.create({ threadId: "t", projectId: "p" });
	const bridge = f.bridge();
	bridge.start();
	await bridge.loaded();
	const slow = gated("slow");
	f.model.respond(slow.step, fauxAssistantMessage("next"));
	await bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "one", mode: "start" });
	await until("running", () => bridge.threadShell("t").status === "running");
	await bridge.sendMessage({ threadId: "t", commandId: "c2", messageId: "m2", text: "two", mode: "queue" });
	await expect(dispatch(bridge, { type: "thread.snooze", threadId: "t", snoozedUntil: new Date(Date.now() + day).toISOString() })).rejects.toThrow(/queued run/);
	slow.release();
	await until("both ran", () => bridge.threadShell("t").latestVisibleMessage?.text === "next");
});

// T3 refuses a snooze only for queued runs a person made (Orchestrator.ts:5000-5033: `userRuns` leaves out the queued
// messages marked `notification` or `delegatedCompletion`): a child's report waiting behind the run does not hold it.
it("a thread whose only queued message is a child's report can be snoozed", { timeout: 30_000 }, async () => {
	const f = await fixture();
	await f.create({ threadId: "t", projectId: "p" });
	const bridge = f.bridge();
	bridge.start();
	await bridge.loaded();
	const slow = gated("slow");
	f.model.respond(slow.step, fauxAssistantMessage("read the report"));
	onTestFinished(() => slow.release());
	await bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "one", mode: "start" });
	await until("running", () => bridge.threadShell("t").status === "running");
	// As `orchestration.ts` `#send` queues a report it may not steer.
	await bridge.sendMessage({ threadId: "t", commandId: "notify-n-report", messageId: "n-report", text: '[Report from thread "Child" (child-1), completed]\n[AGENT]: done', mode: "queue", provenance: { createdBy: "agent", creationSource: "server", senderThreadId: "child-1" }, automatic: true });
	await until("the report is queued", async () => (await bridge.projection("t")).projection.runs.some((run) => run.status === "queued"));
	const wakeAt = new Date(Date.now() + day).toISOString();
	await dispatch(bridge, { type: "thread.snooze", threadId: "t", snoozedUntil: wakeAt });
	expect(iso(bridge.threadShell("t").snoozedUntil)).toBe(wakeAt);
	slow.release();
	await until("the report was read", () => bridge.threadShell("t").latestVisibleMessage?.text === "read the report");
});

// T3 0.1.14 (Orchestrator.ts `thread.snooze`: the automatic messages are those with `notification`, `delegatedCompletion`
// or `scheduledTaskId`): a scheduled task's prompt waiting in the queue does not hold a snooze, and "Snooze
// indefinitely" (the web app's `9999-12-31T23:59:59.000Z`) is a time in the future like any other.
it("a thread whose only queued message is a scheduled task's prompt can be snoozed, indefinitely too", { timeout: 30_000 }, async () => {
	const f = await fixture();
	await f.create({ threadId: "t", projectId: "p" });
	const bridge = f.bridge();
	bridge.start();
	await bridge.loaded();
	const slow = gated("slow");
	f.model.respond(slow.step, fauxAssistantMessage("checked"));
	onTestFinished(() => slow.release());
	await bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "one", mode: "start" });
	await until("running", () => bridge.threadShell("t").status === "running");
	await bridge.sendMessage({ threadId: "t", commandId: "c-task", messageId: "scheduled-task-message:task-1:1:scheduled", text: "check the build", mode: "queue", provenance: { createdBy: "user", creationSource: "server" } });
	await until("the prompt is queued", async () => (await bridge.projection("t")).projection.runs.some((run) => run.status === "queued"));
	const wakeAt = "9999-12-31T23:59:59.000Z";
	await dispatch(bridge, { type: "thread.snooze", threadId: "t", snoozedUntil: wakeAt });
	expect(iso(bridge.threadShell("t").snoozedUntil)).toBe(wakeAt);
	slow.release();
	await until("the prompt ran", () => bridge.threadShell("t").latestVisibleMessage?.text === "checked");
	expect(iso(bridge.threadShell("t").snoozedUntil)).toBe(wakeAt);
});

// T3 ends a snooze when a question of the thread is answered (Orchestrator.ts:11989-12001: a completed `user_input`
// request emits `thread.unsnoozed`); a snooze is allowed while a question waits (:4986-4997 refuses only an approval).
it("answering a question of a snoozed thread ends the snooze", { timeout: 30_000 }, async () => {
	const f = await fixture();
	await f.create({ threadId: "t", projectId: "p" });
	const bridge = f.bridge();
	f.tools.install(bridge.userInput.extension());
	bridge.start();
	await bridge.loaded();
	f.model.respond(fauxAssistantMessage([fauxToolCall("ask_user", { questions: [{ header: "Go on?", question: "Should I go on?" }] } as never, { id: "call-1" })], { stopReason: "toolUse" }), fauxAssistantMessage("Going on."));
	await bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "Do it.", mode: "start" });
	await until("the card waits", async () => (await bridge.projection("t")).projection.runtimeRequests.some((request) => request.status === "pending"));
	await dispatch(bridge, { type: "thread.snooze", threadId: "t", snoozedUntil: new Date(Date.now() + day).toISOString() });
	expect(bridge.threadShell("t").snoozedUntil).not.toBeNull();
	await dispatch(bridge, { type: "runtime-request.respond", threadId: "t", requestId: "uq-call-1", answers: { q1: "yes" } });
	expect([bridge.threadShell("t").snoozedUntil, bridge.threadShell("t").snoozedAt]).toEqual([null, null]);
	await until("the answer is read", () => bridge.threadShell("t").latestVisibleMessage?.text === "Going on.");
});

it("the settlement sweep leaves a snoozed thread alone, and counts its wake as activity", { timeout: 30_000 }, async () => {
	const f = await fixture();
	await f.create({ threadId: "t", projectId: "p" });
	const bridge = f.bridge();
	bridge.start();
	await bridge.loaded();
	const until = Date.now() + 10 * day;
	await dispatch(bridge, { type: "thread.snooze", threadId: "t", snoozedUntil: new Date(until).toISOString() });
	await bridge.sidebar.sweep(Date.now() + 5 * day);
	expect(bridge.threadShell("t").settledOverride).toBeNull();
	// The snooze ran out at `until`: quiet since then, so not yet settled six days later, settled eight days later
	// (T3's default is seven days).
	await bridge.sidebar.sweep(until + 6 * day);
	expect(bridge.threadShell("t").settledOverride).toBeNull();
	await bridge.sidebar.sweep(until + 8 * day);
	expect(bridge.threadShell("t").settledOverride).toBe("settled");
	expect(DateTime.toEpochMillis(bridge.threadShell("t").settledAt!)).toBe(until);
});
