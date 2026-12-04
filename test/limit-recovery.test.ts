// A provider's limit: the request fails and says how long to wait ("Server requested 6514s retry delay (max: 60s). 429 …",
// pi-ai's words when it will not wait that long inside the request). The harness's own retries know nothing of that
// wait: 64 of them, five minutes apart, each certain to fail. So the run ends at the first such failure, the thread
// records when the limit resets, and a reset within five hours is waited for: the run is continued then, with no
// message written. T3 shows it as its usage limit ("Resumes 9:40 PM"); messages sent meanwhile wait their turn; and
// whoever waits for the thread (a parent, `thread_wait`) waits for the reset, and is not told it failed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ServerSettingsStore } from "../src/settings.ts";
import { Bridge } from "../src/t3/bridge.ts";
import type { MessageContext } from "../src/t3/message-context.ts";
import { ProviderLimits } from "../src/t3/provider-limits.ts";
import { dispatchCommand } from "../src/t3/dispatch.ts";
import { ThreadOps } from "../src/t3/thread-ops.ts";
import { isActiveIn, isBusy, report } from "../src/t3/reports.ts";
import { createNamed, gated, idle, makeThreads, bridgeConfig, quietLog } from "./threads-harness.ts";

type Item = { id: string; type: string; runId: string | null; text?: string; status: string; failure?: { class: string; resetAt?: string }; retry?: unknown };
type Run = { id: string; status: string; userMessageId: string; queueHeld?: boolean };
type Recovery = { runId: string; resetAt: string; autoResume: boolean; snooze: boolean } | null;

afterEach(() => void (ProviderLimits.resumeMarginMs = 30_000));
afterEach(() => vi.restoreAllMocks());
const limit = (seconds: number) =>
	fauxAssistantMessage("", { stopReason: "error", errorMessage: `Server requested ${seconds}s retry delay (max: 60s). 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."}}` });

async function setup(settings: { autoResumeLimitedThreads?: boolean } = {}, host: { extensions?: NonNullable<Parameters<typeof makeThreads>[0]>["extensions"]; messageContext?: MessageContext } = {}) {
	const f = await makeThreads({ projects: [{ id: "p" }], extensions: host.extensions ?? [] });
	await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-limit-"));
	onTestFinished(() => rm(scratch, { recursive: true, force: true }));
	const store = ServerSettingsStore.open(scratch);
	if (Object.keys(settings).length > 0) store.update(settings);
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry, settings: store }), quietLog, f.threads, f.model.models);
	if (host.messageContext !== undefined) f.tools.install(bridge.messageContexts.extension(host.messageContext));
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	let sent = 0;
	const send = async (text: string, mode: "start" | "steer" = "start") => {
		const n = ++sent;
		await bridge.sendMessage({ threadId: "t", commandId: `c${n}`, messageId: `m${n}`, text, mode });
	};
	const shown = async (wanted: readonly string[]) => {
		const projection = await bridge.waitFor("t", (candidate) => (JSON.stringify(candidate.runs.map((run) => run.status)) === JSON.stringify(wanted) && !("retry" in ((candidate.turnItems as unknown as Item[]).findLast((item) => item.type === "error") ?? {})) ? candidate : undefined), 15_000);
		if (projection === undefined) throw new Error(`the thread never showed ${wanted.join(", ")}: ${JSON.stringify((await bridge.projection("t")).projection.runs.map((run) => run.status))}`);
		return { projection, runs: projection.runs as unknown as Run[], items: projection.turnItems as unknown as Item[], recovery: (projection.thread as unknown as { limitRecovery: Recovery }).limitRecovery };
	};
	const update = (limitRecovery: object | null) => dispatchCommand(bridge, { type: "thread.metadata.update", commandId: `u${++sent}`, threadId: "t", limitRecovery } as never, { createdBy: "user", creationSource: "web" }, { info: () => {}, warn: () => {} });
	return { f, bridge, send, shown, update };
}

it("a limit that resets soon ends the run at once, and the run is continued when it has reset; messages sent meanwhile wait", { timeout: 60_000 }, async () => {
	// The reset is 61 seconds off; continue a second after the limit was reached instead of 30 seconds after the reset.
	ProviderLimits.resumeMarginMs = -60_000;
	const { f, bridge, send, shown } = await setup();
	const seen: string[] = [];
	const answer = (text: string) => (request: { messages: unknown }) => {
		seen.push(JSON.stringify(request.messages));
		return fauxAssistantMessage(text);
	};
	f.model.respond(limit(61), answer("the answer"), answer("to the one that waited"));
	const before = Date.now();
	await send("go");
	// One request, no retry: the run has failed, and the thread says when the limit resets and that it resumes then.
	const waiting = await shown(["failed"]);
	const error = waiting.items.find((item) => item.type === "error")!;
	expect(error).toMatchObject({ status: "failed", failure: { class: "usage_limit" } });
	expect(error.retry).toBeUndefined();
	expect(waiting.recovery).toEqual({ runId: waiting.runs[0]!.id, resetAt: error.failure!.resetAt, autoResume: true, snooze: false });
	// The sidebar's row says "limited" with the reset, not "failed".
	expect((await bridge.projection("t")).shell).toMatchObject({ status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: error.failure!.resetAt, limitRecovery: waiting.recovery });
	const reset = Date.parse(waiting.recovery!.resetAt);
	expect(reset - before).toBeGreaterThan(60_000);
	expect(reset - before).toBeLessThan(63_000);
	// To whoever waits for it, the thread is still working.
	expect(isBusy(waiting.projection)).toBe(true);
	expect(report(waiting.projection).verdict).toBe("active");

	// A message sent meanwhile starts nothing: it waits, as behind a run.
	await send("and then this");
	const queued = await shown(["failed", "queued"]);
	expect(seen).toEqual([]);
	expect(queued.runs[1]).toMatchObject({ userMessageId: "m2", status: "queued", queueHeld: true });
	// The thread's latest run is still the one the limit ended (T3's `latestUnheldRun`), so its banner stays.
	expect((await bridge.projection("t")).shell).toMatchObject({ status: "failed", latestRunId: waiting.runs[0]!.id });

	// The reset: the same run goes on with no message written, and the one that waited follows as its own turn.
	const done = await bridge.waitFor("t", (candidate) => (candidate.runs.length === 2 && candidate.runs.every((run) => run.status === "completed") ? candidate : undefined), 15_000);
	expect(done, "continued at the reset").toBeDefined();
	await idle(f.harness, (await f.threads.thread("t"))!.head);
	expect((done!.runs as unknown as Run[])[0]!.id).toBe(waiting.runs[0]!.id);
	expect(seen).toHaveLength(2);
	expect(seen[0]).not.toContain("and then this");
	expect(seen[1]).toContain("and then this");
	expect((done!.turnItems as unknown as Item[]).filter((item) => item.type === "assistant_message").map((item) => item.text)).toEqual(["the answer", "to the one that waited"]);
	expect((await f.threads.thread("t"))!.limitRecovery, "the recovery is over").toBeUndefined();
	expect((done!.thread as unknown as { limitRecovery: Recovery }).limitRecovery).toBeNull();
});

it("a limit that resets in more than five hours ends the run and is not waited for, unless T3's Resume at reset asks", { timeout: 60_000 }, async () => {
	const { f, bridge, send, shown, update } = await setup();
	f.model.respond(limit(6 * 3600), fauxAssistantMessage("another answer"));
	await send("go");
	const stopped = await shown(["failed"]);
	expect(stopped.recovery).toMatchObject({ runId: stopped.runs[0]!.id, autoResume: false });
	expect(isBusy(stopped.projection), "nobody waits for it").toBe(false);
	expect(report(stopped.projection).verdict).toBe("failed");
	const { runId, resetAt } = stopped.recovery!;

	// T3's "Resume at reset" and "Cancel auto-resume"; a limit that is not the thread's is refused in T3's words.
	await expect(update({ runId, resetAt: new Date(Date.parse(resetAt) + 1).toISOString(), autoResume: true })).rejects.toThrow("The provider limit changed before recovery could be configured.");
	await update({ runId, resetAt, autoResume: true });
	expect((await shown(["failed"])).recovery).toMatchObject({ autoResume: true });
	expect(isBusy((await bridge.projection("t")).projection)).toBe(true);
	await update({ runId, resetAt, autoResume: false });
	expect((await shown(["failed"])).recovery).toMatchObject({ autoResume: false });

	// Not waited for: a message starts its turn at once, and the limit is no longer the thread's last word.
	await send("try again");
	const after = await shown(["failed", "completed"]);
	expect(after.recovery).toBeNull();
	// The host ended that run itself, for the limit: it was not stopped, and the message does not say it was.
	const head = (await f.threads.thread("t"))!.head;
	const messages = (await (await f.harness.conversation(head as never, BACKGROUND_CONTEXT))!.context(BACKGROUND_CONTEXT)).messages;
	expect(messages.findLast((message) => message.role === "user")!.content).toBe("try again");
});

it("T3's setting \"Auto-resume limited threads\" waits for a reset however far it is", { timeout: 60_000 }, async () => {
	const { f, send, shown } = await setup({ autoResumeLimitedThreads: true });
	f.model.respond(limit(6 * 3600));
	await send("go");
	const waiting = await shown(["failed"]);
	expect(waiting.recovery).toMatchObject({ autoResume: true });
	expect(isBusy(waiting.projection)).toBe(true);
});

it("a thread waiting at a limit can be snoozed with its queue held; settling it ends the auto-resume (T3 0.1.11)", { timeout: 60_000 }, async () => {
	const { f, bridge, send, shown, update } = await setup();
	f.model.respond(limit(600));
	await send("go");
	const waiting = await shown(["failed"]);
	expect(waiting.recovery).toMatchObject({ autoResume: true });
	await send("queued behind the limit");
	await bridge.waitFor("t", (projection) => (projection.runs.some((run) => run.status === "queued") ? true : undefined), 10_000);
	// "Snooze until reset": the queued message cannot start before the reset anyway.
	const { runId, resetAt } = waiting.recovery!;
	await update({ runId, resetAt, snooze: true });
	expect(bridge.threadRecord("t")?.snoozedUntil).toBe(Date.parse(resetAt));
	await bridge.sidebar.unsnooze("t");
	// A settled thread refuses recovery, so its armed resume is turned off with the settle, and asking again is refused.
	await f.threads.settle("t");
	expect(bridge.threadRecord("t")?.limitRecovery).toMatchObject({ autoResume: false, snooze: false });
	await expect(update({ runId, resetAt, autoResume: true })).rejects.toThrow("The thread is settled. Un-settle it to resume at the reset.");
});

it("once the limited run is no longer the last that ran, a message someone queued blocks a snooze again", { timeout: 60_000 }, async () => {
	const { f, bridge, send, shown } = await setup();
	f.model.respond(limit(6 * 3600), fauxAssistantMessage("answered at once"));
	await send("go");
	const stopped = await shown(["failed"]);
	expect(stopped.recovery).toMatchObject({ autoResume: false });
	// Not waited for: the next message runs at once, and the limit no longer stands (its record stays on the thread).
	await send("try again");
	expect((await shown(["failed", "completed"])).recovery).toBeNull();
	expect(bridge.threadRecord("t")?.limitRecovery, "the record keeps it").toBeDefined();
	// A turn that works, a message queued behind it, then Stop: the queue holds someone's message, not the limit's.
	const held = gated("work");
	f.model.respond(held.step);
	await send("work");
	await bridge.waitFor("t", (projection) => (projection.runs.some((run) => run.status === "running") ? true : undefined), 10_000);
	await bridge.sendMessage({ threadId: "t", commandId: "cq", messageId: "mq", text: "queued", mode: "queue" });
	await bridge.interrupt("t");
	held.release();
	await bridge.waitFor("t", (projection) => (projection.runs.some((run) => run.status === "queued") && !projection.runs.some((run) => run.status === "running") ? true : undefined), 10_000);
	await expect(bridge.sidebar.snooze("t", new Date(Date.now() + 3_600_000).toISOString())).rejects.toThrow("Thread t has a queued run and cannot be snoozed.");
});

it("a thread continued when its limit has reset is not shown as failed and finished on the way: whoever waits for it is not told it failed", { timeout: 60_000 }, async () => {
	// The reset is 61 seconds off; continue a second after the limit was reached instead of 30 seconds after the reset.
	ProviderLimits.resumeMarginMs = -60_000;
	const { f, bridge, send, shown } = await setup();
	f.model.respond(limit(61), fauxAssistantMessage("the answer"));
	await send("go");
	const waiting = await shown(["failed"]);
	expect(isBusy(waiting.projection)).toBe(true);
	// What a parent's follower does (`settledReport`): the first state that is not a working one is what it reports.
	const settled = await bridge.waitFor("t", (candidate) => (isBusy(candidate) ? undefined : candidate), 15_000);
	expect(settled, "the thread settled").toBeDefined();
	expect(settled!.runs.map((run) => run.status), "the first state that is not a working one").toEqual(["completed"]);
	expect(report(settled!).verdict).toBe("completed");
	await idle(f.harness, (await f.threads.thread("t"))!.head);
});

it("a Stop while the thread waits for its limit calls the wait off: nothing goes on at the reset, and T3's Resume at reset asks for the wait again", { timeout: 60_000 }, async () => {
	// The reset is 61 seconds off; the run would be continued four seconds after the limit was reached.
	ProviderLimits.resumeMarginMs = -57_000;
	const { f, bridge, send, shown, update } = await setup();
	let asked = 0;
	const answer = (text: string) => () => {
		asked += 1;
		return fauxAssistantMessage(text);
	};
	f.model.respond(limit(61), answer("the answer"), answer("to the one that waited"));
	await send("go");
	const waiting = await shown(["failed"]);
	expect(waiting.recovery).toMatchObject({ autoResume: true });
	await send("queued behind the limit");
	await shown(["failed", "queued"]);
	const due = Date.parse(waiting.recovery!.resetAt) + ProviderLimits.resumeMarginMs;

	// A Stop of the thread, as every stop reaches it (`Bridge.interrupt`: an agent's `thread_cancel`, a person's Stop of
	// the thread that started it, T3's `thread.stop`). The thread keeps its limit and says when it resets (T3 then shows
	// "Resets …" with "Resume at reset"), but nobody waits for the reset any more.
	await bridge.interrupt("t");
	expect(Date.now(), "stopped before the run would have been continued").toBeLessThan(due);
	const stopped = await shown(["failed", "queued"]);
	expect(stopped.recovery).toEqual({ ...waiting.recovery!, autoResume: false });
	expect(isActiveIn(stopped.projection)(stopped.projection.runs[0]!), "the limited run is no longer work that is waited for").toBe(false);
	expect(bridge.threadRecord("t")?.limitRecovery).toMatchObject({ autoResume: false });

	// Past the time the run would have gone on: the model was not asked, and the message that waited still waits, held.
	await new Promise((resolve) => setTimeout(resolve, due - Date.now() + 700));
	expect(asked, "nothing went on at the reset").toBe(0);
	const still = await shown(["failed", "queued"]);
	expect(still.runs[1]).toMatchObject({ status: "queued", queueHeld: true });
	expect(still.recovery).toEqual({ ...waiting.recovery!, autoResume: false });

	// "Resume at reset" asks for the wait again; that time has passed here, so the run goes on at once and the message
	// that waited follows it.
	const { runId, resetAt } = still.recovery!;
	await update({ runId, resetAt, autoResume: true });
	const done = await bridge.waitFor("t", (candidate) => (candidate.runs.length === 2 && candidate.runs.every((run) => run.status === "completed") ? candidate : undefined), 15_000);
	expect(done, "continued when asked again").toBeDefined();
	expect(asked).toBe(2);
	await idle(f.harness, (await f.threads.thread("t"))!.head);
});

it("T3's t3_thread_interrupt with stop reaches a thread that waits for its limit, as its Stop button does; without stop it finds no run", { timeout: 60_000 }, async () => {
	const { f, bridge, send, shown } = await setup();
	f.model.respond(limit(3600));
	await send("go");
	const waiting = await shown(["failed"]);
	expect(waiting.recovery).toMatchObject({ autoResume: true });
	await send("queued behind the limit");
	await shown(["failed", "queued"]);
	const ops = new ThreadOps(bridge, "env-1", quietLog);
	const client = { client: { sessionId: "s1", access: "full-access" as const } };
	// T3 0.1.13's interrupt of the turn: there is none, and the wait goes on.
	expect(await ops.interrupt(client, { threadId: "t" as never })).toEqual({ threadId: "t", runId: null, status: "no_active_run" });
	expect(bridge.threadRecord("t")?.limitRecovery).toMatchObject({ autoResume: true });
	// `stop: true` is `thread.stop` (OrchestratorMcpService.ts `interruptThread`): it calls the wait off and holds the
	// queue (Orchestrator.ts `holdStoppedThread`), and interrupted no run.
	expect(await ops.interrupt(client, { threadId: "t" as never, stop: true, reason: "not today" })).toEqual({ threadId: "t", runId: null, status: "no_active_run" });
	const stopped = await shown(["failed", "queued"]);
	expect(stopped.recovery).toEqual({ ...waiting.recovery!, autoResume: false });
	expect(stopped.runs[1]).toMatchObject({ status: "queued", queueHeld: true });
	expect(bridge.threadRecord("t")?.limitRecovery).toMatchObject({ autoResume: false });
});

it("a Stop leaves a snooze until the reset as it is, as T3's does: the thread wakes then and is not continued", { timeout: 60_000 }, async () => {
	const { f, bridge, send, shown, update } = await setup();
	f.model.respond(limit(600));
	await send("go");
	const { runId, resetAt } = (await shown(["failed"])).recovery!;
	await update({ runId, resetAt, snooze: true });
	await bridge.interrupt("t");
	expect(bridge.threadRecord("t")?.limitRecovery).toMatchObject({ autoResume: false, snooze: true });
	expect(bridge.threadRecord("t")?.snoozedUntil).toBe(Date.parse(resetAt));
});

/** The reset's work (`Threads.resumeAfterLimit`), with `meanwhile` done after it has read the thread's record and before
 * its commit: what a Stop or T3's "Cancel auto-resume" does when it lands just as the limit resets. `late`: at the last
 * thing the work awaits before the commit that continues the run, instead of the first after its read. */
async function resetWith(f: Awaited<ReturnType<typeof setup>>["f"], meanwhile: () => Promise<unknown>, late = false) {
	if (late) {
		const watermark = f.threads.watermark.bind(f.threads);
		vi.spyOn(f.threads, "watermark").mockImplementationOnce(async (...args) => {
			await meanwhile();
			return watermark(...args);
		});
	} else {
		const conversation = f.harness.conversation.bind(f.harness);
		vi.spyOn(f.harness, "conversation").mockImplementationOnce(async (...args) => {
			await meanwhile();
			return conversation(...args);
		});
	}
	return f.threads.resumeAfterLimit("t");
}

it("a wait called off just as the limit resets stays called off: the run is not continued", { timeout: 60_000 }, async () => {
	const { f, bridge, send, shown, update } = await setup();
	let asked = 0;
	f.model.respond(limit(600), () => {
		asked += 1;
		return fauxAssistantMessage("nobody asked for this");
	});
	await send("go");
	const { runId, resetAt } = (await shown(["failed"])).recovery!;
	// Called off at the last moment: the commit that would continue the run is the one that has to notice.
	expect(await resetWith(f, () => update({ runId, resetAt, autoResume: false }), true)).toBe("nothing");
	expect(bridge.threadRecord("t")?.limitRecovery, "the limit stays on the thread, not waited for").toMatchObject({ runId, autoResume: false });
	await idle(f.harness, (await f.threads.thread("t"))!.head);
	expect(asked).toBe(0);
	expect((await shown(["failed"])).recovery).toMatchObject({ autoResume: false });
});

it("a wait called off just as the limit resets, on a thread that went on meanwhile, keeps its limit and starts nothing", { timeout: 60_000 }, async () => {
	const { f, bridge, send, shown, update } = await setup();
	f.model.respond(limit(600), fauxAssistantMessage("answered at once"));
	await send("go");
	const { runId, resetAt } = (await shown(["failed"])).recovery!;
	// A restart's message does not wait behind the limit: its turn runs now, and the record keeps the limit it stood at.
	await bridge.sendMessage({ threadId: "t", commandId: "cr", messageId: "mr", text: "instead", mode: "restart" });
	await shown(["failed", "completed"]);
	expect(bridge.threadRecord("t")?.limitRecovery).toMatchObject({ runId, autoResume: true });
	expect(await resetWith(f, () => update({ runId, resetAt, autoResume: false }))).toBe("nothing");
	expect(bridge.threadRecord("t")?.limitRecovery).toMatchObject({ runId, autoResume: false });
});

it("a note and a /reload written while the thread waits for its limit start no turn and end no wait: the run goes on at the reset, with both", { timeout: 60_000 }, async () => {
	// A section kept as first shown until the prompt is reloaded, and a context for each message, as claw has them
	// (its memories). The context of the message the limit cut short is still to be written: it is placed with the note.
	const source = { value: "one" };
	const fixed = defineExtension({ name: "fixed", sections: [section("fixed", (input) => input.shown.fixed ?? `value: ${source.value}`, { tag: false })] });
	const { f, bridge, send, shown } = await setup({}, { extensions: [fixed], messageContext: async () => ({ text: "<memories>\n- remembered\n</memories>", shownAs: { name: "memory_recall", input: { memories: 1 } } }) });
	const seen: string[] = [];
	f.model.respond(limit(600), (request: { messages: unknown }) => {
		seen.push(JSON.stringify(request.messages));
		return fauxAssistantMessage("the answer");
	});
	await send("go");
	const waiting = await shown(["failed"]);
	const head = (await f.threads.thread("t"))!.head;
	const kinds = async () => (await (await f.harness.conversation(head as never, BACKGROUND_CONTEXT))!.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)).items.map((entry) => entry.kind);
	const before = (await kinds()).length;
	await bridge.sendMessage({ threadId: "t", commandId: "cn", messageId: "mn", text: "by the way", mode: "queue", note: true });
	source.value = "two";
	await send("/reload");
	expect((await kinds()).slice(before).toSorted(), "what was written while it waited").toEqual(["app.message-context", "app.note", "app.reload", "pi.system"]);
	expect(seen).toEqual([]);

	// The reset, ten minutes off, as its timer would do it.
	expect(await f.threads.resumeAfterLimit("t")).toBe("continued");
	const done = await bridge.waitFor("t", (candidate) => (candidate.runs.every((run) => run.status === "completed") ? candidate : undefined), 15_000);
	expect(done, "the run went on").toBeDefined();
	expect(done!.runs.map((run) => run.id)).toEqual([waiting.runs[0]!.id]);
	expect(seen).toHaveLength(1);
	expect(seen[0]).toContain("by the way");
	expect(seen[0]).toContain("value: two");
	expect(seen[0]).toContain("remembered");
	expect((await f.threads.thread("t"))!.limitRecovery, "the recovery is over").toBeUndefined();
	await idle(f.harness, head);
});
