// T3's thread tools on this host (`thread-ops.ts`), as `/mcp` calls them: for an MCP client outside any thread. Every
// answer encodes with the contract's result schema, and the behaviour is T3's: a project or thread must be named, a retry
// is answered with the same ids, and `create_threads` is refused (it acts as the calling thread).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	OrchestratorMcpFailure,
	OrchestratorMcpThreadInterruptResult,
	OrchestratorMcpThreadListResult,
	OrchestratorMcpThreadReadResult,
	OrchestratorMcpThreadSendResult,
	OrchestratorMcpThreadWaitResult,
	ThreadId,
	ThreadMetadataMcpUpdateResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it, onTestFinished } from "vitest";
import { Bridge } from "../src/t3/bridge.ts";
import type { Logger } from "../src/t3/logging.ts";
import { ScheduledTasks, scheduledTaskDispatch } from "../src/t3/scheduled-tasks.ts";
import { ThreadOps } from "../src/t3/thread-ops.ts";
import { withoutWebhookSigningSecret } from "../src/t3/thread-log.ts";
import { dispatchCommand, QUEUED_MODEL_UNSUPPORTED } from "../src/t3/dispatch.ts";
import { createNamed, gated, makeThreads, bridgeConfig } from "./threads-harness.ts";
import { until } from "./wait.ts";

const log: Logger = { info: () => {}, warn: () => {} };
// biome-ignore lint/suspicious/noExplicitAny: a schema of any shape
const encodes = (schema: any, value: unknown) => Schema.encodeUnknownSync(schema)(value);
const tid = (value: string) => ThreadId.make(value);

async function setup(options: { tokensPerSecond?: number; scratchDir?: string } = {}) {
	const f = await makeThreads({ projects: [{ id: "p" }, { id: "q" }], ...(options.tokensPerSecond === undefined ? {} : { tokensPerSecond: options.tokensPerSecond }) });
	const create = createNamed(f.threads, f.harness, f.model);
	await create({ threadId: "a", projectId: "p", title: "Caller" });
	await create({ threadId: "b", projectId: "p", title: "Worker" });
	await create({ threadId: "c", projectId: "q", title: "Elsewhere" });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-ops-"));
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry, ...(options.scratchDir === undefined ? {} : { scratchDir: options.scratchDir }) }), log, f.threads, f.model.models);
	bridge.start();
	await bridge.loaded();
	onTestFinished(async () => {
		await bridge.close();
		await rm(scratch, { recursive: true, force: true });
	});
	return { f, bridge, ops: new ThreadOps(bridge, "env-1", log) };
}

const failureOf = async (run: () => unknown) => {
	try {
		await run();
	} catch (error) {
		if (error instanceof OrchestratorMcpFailure) return error.code;
		throw error;
	}
	throw new Error("expected a failure");
};

const client = { client: { sessionId: "s1", access: "full-access" as const } };

it("lists a named project, refuses without one, and reads a thread a client wrote to", { timeout: 60_000 }, async () => {
	const { f, ops } = await setup();
	const caller = client;
	const listed = ops.list(caller, { projectId: "p" as never });
	encodes(OrchestratorMcpThreadListResult, listed);
	expect(listed.projectId).toBe("p");
	expect(listed.currentThreadId).toBeNull();
	expect(listed.threads.map((thread) => thread.threadId).sort()).toEqual(["a", "b"]);
	// T3's own link format (`formatThreadLink`), so an agent can name the thread verbatim.
	expect(listed.threads[0]?.link).toBe(`<t3-thread://v2/env-1/${listed.threads[0]?.threadId}>`);
	expect(ops.list({}, { allProjects: true }).total).toBe(3);
	expect(await failureOf(() => ops.list({}, {}))).toBe("target_required");

	f.model.respond(fauxAssistantMessage("hello from b"));
	const sent = await ops.send(caller, { threadId: tid("b"), message: "hi b", clientRequestId: "req-1" });
	encodes(OrchestratorMcpThreadSendResult, sent);
	expect(sent.delivery).toBe("started");
	const waited = await ops.wait(caller, { threadId: tid("b") });
	encodes(OrchestratorMcpThreadWaitResult, waited);
	expect(waited).toMatchObject({ runId: sent.runId, status: "completed", timedOut: false });

	const read = await ops.read(caller, { threadId: tid("b") });
	encodes(OrchestratorMcpThreadReadResult, read);
	expect(read.items.map((item) => [item.type, item.text])).toEqual([
		["user_message", "hi b"],
		["assistant_message", "hello from b"],
	]);
	expect(read.items[0]).toMatchObject({ createdBy: "agent", creationSource: "mcp", messageId: sent.messageId });
	expect(read.items[0]).not.toHaveProperty("senderThreadId");
	expect(read.thread).toMatchObject({ threadId: "b", status: "completed", runCount: 1 });

	// A long item is cut, and continues from its offset.
	const short = await ops.read(caller, { threadId: tid("b"), maxCharsPerItem: 5 });
	expect(short.items[1]).toMatchObject({ text: "hello", textTruncated: true, nextTextOffset: 5 });
	const rest = await ops.read(caller, { threadId: tid("b"), itemId: short.items[1]!.itemId, textOffset: 5, maxCharsPerItem: 50 });
	expect(rest.items).toHaveLength(1);
	expect(rest.items[0]?.text).toBe(" from b");

	// A retry of the same request is the same message, sent once.
	const again = await ops.send(caller, { threadId: tid("b"), message: "hi b", clientRequestId: "req-1" });
	expect(again.messageId).toBe(sent.messageId);
	expect((await ops.read(caller, { threadId: tid("b") })).items.filter((item) => item.type === "user_message")).toHaveLength(1);

	expect(await failureOf(() => ops.read(caller, { threadId: tid("nope") }))).toBe("thread_not_found");

	// Rename: the thread must be named, outside a thread.
	const renamed = await ops.update(caller, { threadId: tid("b"), action: "rename", title: "Worker renamed" });
	encodes(ThreadMetadataMcpUpdateResult, renamed);
	expect(renamed.title).toBe("Worker renamed");
	expect(await failureOf(() => ops.update(caller, { action: "rename", title: "Me" }))).toBe("target_required");
});

// T3's `sendToThread` names the calling thread as the sender, and `withMessageSenderNote` tells the model who sent a
// message (the thread's agent, or T3's tools for a client outside a thread); T3 shows the message as it was sent.
it("tells the model who sent a message: the calling thread's agent, or T3's tools for a client", { timeout: 60_000 }, async () => {
	const { f, ops } = await setup();
	const read: unknown[] = [];
	const step = async (context: { messages: readonly { content: unknown }[] }) => {
		read.push(context.messages.at(-1)!.content);
		return fauxAssistantMessage("ok");
	};
	f.model.respond(step);
	const fromThread = await ops.send({ threadId: "a" }, { threadId: tid("b"), message: "hi from a" });
	await ops.wait(client, { threadId: tid("b"), timeoutMs: 10_000 });
	expect(read[0]).toEqual([
		{ type: "text", text: "hi from a" },
		{ type: "text", text: '[T3 Code: the agent in T3 thread "a" sent this message, not the user.]', hidden: true },
	]);
	const item = (await ops.read(client, { threadId: tid("b") })).items.find((candidate) => candidate.messageId === fromThread.messageId);
	expect(item).toMatchObject({ text: "hi from a", createdBy: "agent", creationSource: "mcp", senderThreadId: "a" });

	f.model.respond(step);
	await ops.send(client, { threadId: tid("b"), message: "hi from outside" });
	await ops.wait(client, { threadId: tid("b"), timeoutMs: 10_000 });
	expect(read[1]).toEqual([
		{ type: "text", text: "hi from outside" },
		{ type: "text", text: "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]", hidden: true },
	]);
});

it("waits with a timeout, interrupts a running turn, and refuses to steer an idle one", { timeout: 60_000 }, async () => {
	const { f, ops } = await setup({ tokensPerSecond: 20 });
	const caller = client;
	expect(await failureOf(() => ops.send(caller, { threadId: tid("b"), message: "x", mode: "steer" }))).toBe("thread_not_sendable");
	// T3 0.1.11 says how to start a turn instead.
	await expect(ops.send(caller, { threadId: tid("b"), message: "x", mode: "restart" })).rejects.toThrow(
		'Thread b has no running turn that can be restarted. Send with mode: "auto" or "queue" to start a new turn there.',
	);
	f.model.respond(fauxAssistantMessage("slow ".repeat(200)));
	const sent = await ops.send(caller, { threadId: tid("b"), message: "long task" });
	const early = await ops.wait(caller, { threadId: tid("b"), timeoutMs: 200 });
	expect(early).toMatchObject({ runId: sent.runId, timedOut: true });
	const interrupted = await ops.interrupt(caller, { threadId: tid("b"), reason: "the plan changed" });
	encodes(OrchestratorMcpThreadInterruptResult, interrupted);
	expect(interrupted).toMatchObject({ runId: sent.runId, status: "interrupt_requested" });
	const ended = await ops.wait(caller, { threadId: tid("b"), timeoutMs: 10_000 });
	expect(ended).toMatchObject({ timedOut: false, status: "interrupted" });
	expect(await ops.interrupt(caller, { threadId: tid("b") })).toMatchObject({ status: "no_active_run", runId: null });

	// The stopped agent's next message is as it was sent, with T3's line of who sent it: nothing is said of the stop.
	const read: unknown[] = [];
	f.model.respond(async (context: { messages: readonly { content: unknown }[] }) => {
		read.push(context.messages.at(-1)!.content);
		return fauxAssistantMessage("ok");
	});
	await ops.send(caller, { threadId: tid("b"), message: "go on" });
	await ops.wait(caller, { threadId: tid("b"), timeoutMs: 10_000 });
	expect(read[0]).toEqual([
		{ type: "text", text: "go on" },
		{ type: "text", text: "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]", hidden: true },
	]);
});

// T3 0.1.11: a retried send is answered from its receipt, so a steer whose turn has ended since is not refused; and an
// agent's `auto` send queues instead of steering while another agent message waits in the queue.
it("answers a retried steer whose turn has ended, and queues an auto send behind an agent's queued message", { timeout: 60_000 }, async () => {
	const { f, ops, bridge } = await setup();
	const caller = client;
	const first = gated("first answer");
	f.model.respond(first.step, fauxAssistantMessage("to the steers and the queued message"), fauxAssistantMessage("to the other agent"), fauxAssistantMessage("to the queued one"), fauxAssistantMessage("to the auto one"));
	const started = await ops.send(caller, { threadId: tid("b"), message: "long task" });
	const steered = await ops.send(caller, { threadId: tid("b"), message: "and this", mode: "steer", clientRequestId: "k1" });
	expect(steered).toMatchObject({ runId: started.runId, delivery: "steered" });
	// A steer sent after a person's queued message takes it along, so it is promoted; an agent's own queued message
	// makes its auto send queue.
	await bridge.sendMessage({ threadId: "b", commandId: "person-1", messageId: "person-1", text: "a person's", mode: "queue" });
	await bridge.sendMessage({ threadId: "b", commandId: "agent-1", messageId: "agent-1", text: "another agent's", mode: "queue", provenance: { createdBy: "agent", creationSource: "mcp", senderThreadId: "a" } });
	expect(await ops.send(caller, { threadId: tid("b"), message: "steer on", clientRequestId: "k2" })).toMatchObject({ runId: started.runId, delivery: "steered" });
	const queued = await ops.send(caller, { threadId: tid("b"), message: "after this", mode: "queue", clientRequestId: "k3" });
	expect(queued).toMatchObject({ delivery: "queued" });
	const auto = await ops.send(caller, { threadId: tid("b"), message: "then this", clientRequestId: "k4" });
	expect(auto, "behind the agent's queued message, not into the turn").toMatchObject({ delivery: "queued" });
	expect(auto.runId).not.toBe(started.runId);
	first.release();
	const ended = await bridge.waitFor("b", (projection) => (projection.runs.length === 4 && projection.runs.every((run) => run.status === "completed") ? projection : undefined), 10_000);
	expect(ended?.runs.map((run) => String(run.userMessageId))).toEqual([started.messageId, "agent-1", queued.messageId, auto.messageId]);

	expect(await ops.send(caller, { threadId: tid("b"), message: "and this", mode: "steer", clientRequestId: "k1" }), "the retry, after its turn ended").toMatchObject({ messageId: steered.messageId, runId: started.runId });
	expect(await failureOf(() => ops.send(caller, { threadId: tid("b"), message: "and this", mode: "steer", clientRequestId: "k5" })), "a new steer").toBe("thread_not_sendable");
	const messages = (await bridge.projection("b")).projection.messages.filter((message) => message.text === "and this");
	expect(messages, "sent once").toHaveLength(1);
});

it("interrupting a queued run cancels it, as Remove does (T3 0.1.12); a send that asks for structured output is refused", { timeout: 60_000 }, async () => {
	const { f, ops, bridge } = await setup();
	const first = gated("first");
	f.model.respond(first.step, fauxAssistantMessage("second"));
	const started = await ops.send(client, { threadId: tid("b"), message: "long" });
	const queued = await ops.send(client, { threadId: tid("b"), message: "later", mode: "queue" });
	expect(queued).toMatchObject({ delivery: "queued" });
	const interrupted = await ops.interrupt(client, { threadId: tid("b"), runId: queued.runId });
	encodes(OrchestratorMcpThreadInterruptResult, interrupted);
	expect(interrupted).toMatchObject({ runId: queued.runId, status: "interrupt_requested" });
	const { projection } = await bridge.projection("b");
	expect(projection.runs.some((run) => run.id === queued.runId && run.status === "queued"), "no longer queued").toBe(false);
	expect(projection.runs.find((run) => run.id === started.runId)?.status, "the running turn goes on").toBe("running");
	await expect(ops.send(client, { threadId: tid("b"), message: "a result", outputSchema: { type: "object" } })).rejects.toThrow("outputSchema is not supported by pi-durable-t3");
	first.release();
	expect(await ops.wait(client, { threadId: tid("b"), timeoutMs: 10_000 })).toMatchObject({ runId: started.runId, status: "completed" });
});

it("a thread's agent that settles its thread mid-turn leaves it active when a steer is read after it asked (T3 0.1.12)", { timeout: 60_000 }, async () => {
	const { f, ops, bridge } = await setup();
	const self = { threadId: "b" };
	// Without a steer: settled when the turn completes.
	const plain = gated("done");
	f.model.respond(plain.step);
	await ops.send(client, { threadId: tid("b"), message: "work" });
	expect(await ops.organize(self, { action: "settle" })).toEqual({ settlesWhenTurnEnds: true });
	plain.release();
	await until("the settle", () => bridge.threadRecord("b")!.settledOverride === "settled");
	// With one read after the request: left active.
	const steered = gated("done");
	f.model.respond(steered.step, fauxAssistantMessage("and the steer"));
	await ops.send(client, { threadId: tid("b"), message: "more work" });
	await until("the run", () => bridge.threadShell("b").status === "running");
	expect(await ops.organize(self, { action: "settle" })).toEqual({ settlesWhenTurnEnds: true });
	await ops.send(client, { threadId: tid("b"), message: "one more thing", mode: "steer" });
	steered.release();
	expect(await ops.wait(client, { threadId: tid("b"), timeoutMs: 10_000 })).toMatchObject({ status: "completed" });
	await new Promise((resolve) => setTimeout(resolve, 500));
	expect(bridge.threadRecord("b")!.settledOverride).not.toBe("settled");
});

// T3 0.1.14 (ThreadManagementService.ts `settleAfterRun`): "An explicit unsettle after the request cancels it, even on an
// active thread."
it("a thread's agent that settles its thread mid-turn leaves it active when a person unsettles it meanwhile (T3 0.1.14)", { timeout: 60_000 }, async () => {
	const { f, ops, bridge } = await setup();
	const working = gated("done");
	f.model.respond(working.step);
	await ops.send(client, { threadId: tid("b"), message: "work" });
	await until("the run", () => bridge.threadShell("b").status === "running");
	expect(await ops.organize({ threadId: "b" }, { action: "settle" })).toEqual({ settlesWhenTurnEnds: true });
	await dispatchCommand(bridge, { type: "thread.unsettle", commandId: "keep-active", threadId: "b" } as never, { createdBy: "user", creationSource: "web" }, log);
	working.release();
	expect(await ops.wait(client, { threadId: tid("b"), timeoutMs: 10_000 })).toMatchObject({ status: "completed" });
	await new Promise((resolve) => setTimeout(resolve, 500));
	expect(bridge.threadRecord("b")!.settledOverride).toBe("active");
});

it("a queued message follows the thread's model: an edit with the thread's selection works, another model or level is refused and changes nothing (T3 0.1.12)", { timeout: 60_000 }, async () => {
	const { f, ops, bridge } = await setup();
	const first = gated("first");
	f.model.respond(first.step, fauxAssistantMessage("second"));
	await ops.send(client, { threadId: tid("b"), message: "long" });
	const queued = await ops.send(client, { threadId: tid("b"), message: "later", mode: "queue" });
	const { projection } = await bridge.projection("b");
	// Marked as following the thread's selection, so T3's edit composer sends a model only when the user picks one.
	expect(projection.messages.find((message) => message.id === queued.messageId)).toMatchObject({ followsThreadSelection: true });
	const current = projection.thread.modelSelection;
	const edit = (text: string, modelSelection?: unknown) =>
		dispatchCommand(bridge, { type: "queued-run.edit", commandId: `edit-${text}`, threadId: "b", runId: queued.runId, text, attachments: [], ...(modelSelection === undefined ? {} : { modelSelection }) } as never, { createdBy: "user", creationSource: "web" }, log);
	for (const other of [{ ...current, model: "elsewhere/other" }, { ...current, options: [{ id: "thinking", value: "high" }] }]) {
		await expect(edit("refused", other)).rejects.toThrow(QUEUED_MODEL_UNSUPPORTED);
	}
	const refused = (await bridge.projection("b")).projection;
	expect(refused.messages.find((message) => message.id === queued.messageId)?.text).toBe("later");
	expect(refused.thread.modelSelection).toEqual(current);
	await edit("edited", { ...current, options: [...(current.options ?? [])].reverse() });
	await edit("edited again");
	const after = (await bridge.projection("b")).projection;
	expect(after.messages.find((message) => message.id === queued.messageId)?.text).toBe("edited again");
	expect(after.thread.modelSelection).toEqual(current);
	first.release();
});

/** A thread at work with a child's report queued behind its run, as `orchestration.ts` `#send` queues one it may not
 * steer (a `settled_only` report, one sent during a `/compact`): the same arguments. */
async function queuedReport() {
	const set = await setup();
	const slow = gated("working");
	set.f.model.respond(slow.step, fauxAssistantMessage("read the report"));
	onTestFinished(() => slow.release());
	await set.ops.send(client, { threadId: tid("a"), message: "Start the work." });
	await until("running", () => set.bridge.threadShell("a").status === "running");
	await set.bridge.sendMessage({
		threadId: "a",
		commandId: "notify-n-report",
		messageId: "n-report",
		text: '[Report from thread "Worker" (b), completed]\n[AGENT]: done',
		mode: "queue",
		provenance: { createdBy: "agent", creationSource: "server", senderThreadId: "b" },
		automatic: true,
	});
	await until("the report is queued", async () => (await set.bridge.projection("a")).projection.runs.some((candidate) => candidate.status === "queued"));
	const { projection } = await set.bridge.projection("a");
	const run = projection.runs.find((candidate) => candidate.status === "queued")!;
	const command = (value: Record<string, unknown>) => dispatchCommand(set.bridge, { commandId: `c-${value["type"]}`, threadId: "a", ...value } as never, { createdBy: "user", creationSource: "web" }, log);
	return { ...set, projection, run, command, slow };
}

// T3's client lists as the user's queue (Edit, Send now, Remove) only the queued runs whose message is not an automatic
// delivery (`threadWorkflows.ts:165-181`, `getUserQueuedThreadRuns`: a message with `delegatedCompletion` or
// `notification` is left out); T3 marks a delegated task's question so (`DelegatedTaskQuestionReactor.ts:52-56`).
it("a child's report queued in its parent is T3's automatic delivery: not a message the user queued", { timeout: 60_000 }, async () => {
	const { projection, run } = await queuedReport();
	expect(run.userMessageId).toBe("n-report");
	// T3's `getUserQueuedThreadRuns`, as it is.
	const automatic = new Set(projection.messages.filter((message) => message.delegatedCompletion !== undefined || message.notification !== undefined).map((message) => message.id));
	expect(projection.runs.filter((candidate) => candidate.status === "queued" && !automatic.has(candidate.userMessageId))).toEqual([]);
	expect(projection.messages.find((message) => message.id === "n-report")?.notification).toEqual({ source: { kind: "delegated_task", taskIds: [], childThreadId: "b" }, outcome: "completed", summary: 'Delegated task "Worker" finished' });
});

// T3's server refuses to edit an automatic delivery or send it as a steer (Orchestrator.ts:12183-12192, :12631-12640).
it("a child's queued report cannot be edited or promoted to a steer, in T3's words", { timeout: 60_000 }, async () => {
	const { bridge, run, command } = await queuedReport();
	await expect(command({ type: "queued-run.edit", runId: run.id, text: "edited", attachments: [] })).rejects.toThrow("Automatic completion deliveries cannot be edited.");
	await expect(command({ type: "queued-message.promote-to-steer", queuedRunId: run.id, targetRunId: bridge.threadShell("a").activeRunId })).rejects.toThrow("Automatic completion deliveries cannot be promoted to Steer.");
	// The queue takes a run by its bare number too (`t3_queue` hands such an id on as it gets it): refused the same.
	const bare = (run.id as string).slice(1);
	await expect(command({ type: "queued-run.edit", commandId: "c-edit-bare", runId: bare, text: "edited", attachments: [] })).rejects.toThrow("Automatic completion deliveries cannot be edited.");
	await expect(command({ type: "queued-message.promote-to-steer", commandId: "c-promote-bare", queuedRunId: bare, targetRunId: bridge.threadShell("a").activeRunId })).rejects.toThrow("Automatic completion deliveries cannot be promoted to Steer.");
	const after = (await bridge.projection("a")).projection;
	expect(after.runs.find((candidate) => candidate.id === run.id)?.status).toBe("queued");
	expect(after.messages.find((message) => message.id === "n-report")?.text).toContain("[AGENT]: done");
});

// T3 refuses `queued-run.start` that names a message with either mark (Orchestrator.ts:16378-16393); its apps show no
// "Send now" for one. Resume, which names no message, starts the first that is held, a report included.
it("a child's report held after a Stop cannot be sent now by name, in T3's words; Resume starts it", { timeout: 60_000 }, async () => {
	const { bridge, run, command, slow, ops } = await queuedReport();
	await bridge.interrupt("a");
	slow.release();
	await until("the stopped run has ended", async () => (await bridge.projection("a")).projection.runs.every((candidate) => candidate.status !== "running"));
	expect((await bridge.projection("a")).projection.runs.find((candidate) => candidate.id === run.id)).toMatchObject({ status: "queued", queueHeld: true });
	// T3 0.1.14: a thread read reports the shell's status and runs, as its list row does: a held message is not the
	// latest run, and nothing is active.
	const read = (await ops.read(client, { threadId: tid("a") })).thread;
	const row = ops.list(client, { projectId: "p" as never }).threads.find((thread) => thread.threadId === "a")!;
	expect([read.status, read.activeRunId]).toEqual(["interrupted", null]);
	expect(read.latestRunId).not.toBe(run.id);
	expect([row.status, row.latestRunId]).toEqual([read.status, read.latestRunId]);
	await expect(command({ type: "queued-run.start", runId: run.id })).rejects.toThrow("A queued user message can only be sent now while the thread is stopped.");
	expect((await bridge.projection("a")).projection.runs.find((candidate) => candidate.id === run.id)?.status, "still held").toBe("queued");
	await command({ type: "queue.resume" });
	await until("the report's turn ran", async () => (await bridge.projection("a")).projection.messages.some((message) => message.text === "read the report"));
});

it("a retried restart answers restarted while its own run still runs", { timeout: 60_000 }, async () => {
	const { f, ops } = await setup();
	const first = gated("first");
	const second = gated("second");
	f.model.respond(first.step, second.step);
	await ops.send(client, { threadId: tid("b"), message: "long" });
	const restarted = await ops.send(client, { threadId: tid("b"), message: "instead", mode: "restart", clientRequestId: "r1" });
	expect(restarted).toMatchObject({ delivery: "restarted", status: "running" });
	const retry = await ops.send(client, { threadId: tid("b"), message: "instead", mode: "restart", clientRequestId: "r1" });
	expect(retry).toMatchObject({ delivery: "restarted", runId: restarted.runId, messageId: restarted.messageId });
	first.release();
	second.release();
});

it("refuses create_threads: it acts as the calling thread, and a client has none", async () => {
	const { ops } = await setup();
	expect(await failureOf(() => ops.create(client, { threads: [{ prompt: "x" }] }))).toBe("thread_credential_required");
});

it("pages a thread as T3 0.1.12 reads it: newest first for a client too, back with beforePosition, forward with afterPosition, cut to fit the result", { timeout: 60_000 }, async () => {
	const { f, ops } = await setup();
	for (const n of [1, 2, 3]) {
		f.model.respond(fauxAssistantMessage(`reply ${n}`));
		await ops.send(client, { threadId: tid("b"), message: `message ${n}` });
		await ops.wait(client, { threadId: tid("b") });
	}
	const texts = (read: { items: readonly { text: string | null }[] }) => read.items.map((item) => item.text);
	// A cursorless read is the newest page, a client's too (T3 0.1.12), and says where to page back from.
	const newest = await ops.read(client, { threadId: tid("b"), limit: 2 });
	encodes(OrchestratorMcpThreadReadResult, newest);
	expect(texts(newest)).toEqual(["message 3", "reply 3"]);
	expect(newest).toMatchObject({ hasMore: false, earlierPosition: newest.items[0]!.position });
	// From the start with `afterPosition: -1`; `earlierPosition` is null at the start.
	const first = await ops.read(client, { threadId: tid("b"), afterPosition: -1, limit: 2 });
	expect(texts(first)).toEqual(["message 1", "reply 1"]);
	expect(first).toMatchObject({ hasMore: true, earlierPosition: null });
	// Back from the end: the newest page before the position, in order, and where to page back from.
	const end = await ops.read(client, { threadId: tid("b"), beforePosition: 100, limit: 2 });
	expect(texts(end)).toEqual(["message 3", "reply 3"]);
	expect(end.earlierPosition).toBe(end.items[0]!.position);
	const older = await ops.read(client, { threadId: tid("b"), beforePosition: end.earlierPosition!, limit: 2 });
	expect(texts(older)).toEqual(["message 2", "reply 2"]);
	const oldest = await ops.read(client, { threadId: tid("b"), beforePosition: older.earlierPosition!, limit: 2 });
	expect(texts(oldest)).toEqual(["message 1", "reply 1"]);
	expect(oldest.earlierPosition).toBeNull();
	// On from `nextPosition`.
	const next = await ops.read(client, { threadId: tid("b"), afterPosition: first.nextPosition!, limit: 2 });
	expect(texts(next)).toEqual(["message 2", "reply 2"]);
	expect(next.earlierPosition).toBe(next.items[0]!.position);
	// T3's defaults: ten items, 500 characters each.
	f.model.respond(fauxAssistantMessage("x".repeat(2_000)));
	await ops.send(client, { threadId: tid("b"), message: "long" });
	await ops.wait(client, { threadId: tid("b") });
	const longRead = await ops.read(client, { threadId: tid("b"), beforePosition: 100, limit: 1 });
	encodes(OrchestratorMcpThreadReadResult, longRead);
	const long = longRead.items[0]!;
	expect(long).toMatchObject({ textTruncated: true, nextTextOffset: 500 });
	expect(long.text).toHaveLength(500);
	// T3 0.1.14: a read that cuts an item says how to read the rest; one that cuts none says nothing.
	expect(longRead.note).toBe("Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset=nextTextOffset`.");
	expect(newest.note).toBeUndefined();
	f.model.respond(fauxAssistantMessage("y".repeat(40_000)));
	await ops.send(client, { threadId: tid("b"), message: "longer" });
	await ops.wait(client, { threadId: tid("b") });
	f.model.respond(fauxAssistantMessage("z".repeat(40_000)));
	await ops.send(client, { threadId: tid("b"), message: "longest" });
	await ops.wait(client, { threadId: tid("b") });
	// Two items of 20,000 characters do not fit in 30,000 bytes: the newest is kept, the older waits for the next page.
	const cut = await ops.read(client, { threadId: tid("b"), beforePosition: 100, limit: 3, maxCharsPerItem: 20_000 });
	expect(Buffer.byteLength(JSON.stringify(cut))).toBeLessThanOrEqual(30_000);
	expect(texts(cut).map((text) => text?.slice(0, 7))).toEqual(["longest", "z".repeat(7)]);
	expect(cut.items.at(-1)).toMatchObject({ textTruncated: true, nextTextOffset: 20_000 });
	expect(cut.earlierPosition).toBe(cut.items[0]!.position);
	// One item over the budget on its own is cut to fit.
	const alone = await ops.read(client, { threadId: tid("b"), beforePosition: 100, limit: 1, maxCharsPerItem: 50_000 });
	expect(Buffer.byteLength(JSON.stringify(alone))).toBeLessThanOrEqual(30_000);
	expect(alone.items[0]).toMatchObject({ textTruncated: true });
	expect(alone.items[0]!.text!.length).toBeGreaterThan(10_000);
});

it("a page asked to start inside a surrogate pair starts at its first half (T3 0.1.14's textPageStart)", { timeout: 60_000 }, async () => {
	const { f, ops } = await setup();
	f.model.respond(fauxAssistantMessage("ok"));
	await ops.send(client, { threadId: tid("b"), message: "x😀y" });
	await ops.wait(client, { threadId: tid("b") });
	const sent = (await ops.read(client, { threadId: tid("b") })).items.find((item) => item.text === "x😀y")!;
	const page = (await ops.read(client, { threadId: tid("b"), itemId: sent.itemId, textOffset: 2 })).items[0]!;
	expect(page.text).toBe("😀y");
});

it("withholds a webhook URL's token and a webhook's signing secret from a read (T3 0.1.12)", { timeout: 60_000 }, async () => {
	const { f, ops } = await setup();
	f.model.respond(fauxAssistantMessage("Done: https://host.example/api/hooks/task-1/AbC_123-xyz is the URL."));
	await ops.send(client, { threadId: tid("b"), message: "the hook is /api/hooks/task-1/secretToken9" });
	await ops.wait(client, { threadId: tid("b") });
	const read = await ops.read(client, { threadId: tid("b") });
	expect(read.items.map((item) => item.text)).toEqual(["the hook is /api/hooks/task-1/[withheld]", "Done: https://host.example/api/hooks/task-1/[withheld] is the URL."]);
	// A tool call's signing secret, in the activity a read shows.
	f.model.respond(fauxAssistantMessage([fauxToolCall("schedule_task", { title: "Hook", schedule: { type: "webhook", signature: { header: "x-sig", secret: "s3cretSigning" } } }, { id: "call-hook" })], { stopReason: "toolUse" }), fauxAssistantMessage("scheduled"));
	await ops.send(client, { threadId: tid("b"), message: "schedule it" });
	await ops.wait(client, { threadId: tid("b") });
	const activity = await ops.read(client, { threadId: tid("b"), view: "activity", limit: 50, maxCharsPerItem: 5_000 });
	const call = activity.items.find((item) => item.type === "dynamic_tool" && item.text?.includes("schedule_task"));
	expect(call?.text).toContain('"secret": "[withheld]"');
	expect(JSON.stringify(activity)).not.toContain("s3cretSigning");
	expect(withoutWebhookSigningSecret({ title: "t", schedule: { type: "webhook", signature: { secret: "s3cret", header: "x-sig" } } })).toEqual({ title: "t", schedule: { type: "webhook", signature: { secret: "[withheld]", header: "x-sig" } } });
	expect(withoutWebhookSigningSecret({ schedule: { type: "interval" } })).toEqual({ schedule: { type: "interval" } });
});

it("t3_thread_list's titleContains compares NFC-normalised titles (T3 0.1.14)", { timeout: 60_000 }, async () => {
	const { ops } = await setup();
	await ops.update(client, { threadId: tid("b"), action: "rename", title: "Caf\u00e9 notes" } as never);
	await ops.update(client, { threadId: tid("c"), action: "rename", title: "Re\u0301sume\u0301" } as never);
	const titled = (titleContains: string) => ops.list(client, { allProjects: true, titleContains }).threads.map((thread) => thread.threadId);
	expect(titled("cafe\u0301")).toEqual(["b"]);
	expect(titled("r\u00e9sum\u00e9")).toEqual(["c"]);
});

it("t3_project_create takes a null default model and empty lists as nothing set; a list with an entry is refused by name (T3 0.1.14)", { timeout: 60_000 }, async () => {
	const { f, ops } = await setup();
	const nothing = { defaultModelSelection: null, scripts: [], trackedFolders: [] };
	const made = await ops.projectCreate(client, { title: "Made", workspaceRoot: join(f.root, "made"), createWorkspaceRootIfMissing: true, ...nothing });
	expect(made).toMatchObject({ title: "Made", workspaceRoot: join(f.root, "made") });
	await expect(ops.projectCreate(client, { title: "From a title", ...nothing })).rejects.toThrow("A project here needs a workspaceRoot: this host makes no git repositories.");
	await expect(ops.projectCreate(client, { title: "Scripted", workspaceRoot: join(f.root, "scripted"), createWorkspaceRootIfMissing: true, scripts: [{ id: "s" }] })).rejects.toThrow("t3_project_create: scripts is not supported by pi-durable-t3; a project here has only a title and a folder.");
});

it("names a project that does not exist", async () => {
	const { ops } = await setup();
	await expect(Promise.resolve().then(() => ops.list(client, { projectId: "nope" as never }))).rejects.toThrow("Project nope was not found.");
});

it("refuses to delete the built-in scratch project, as T3 0.1.11 does over MCP", async () => {
	const home = await mkdtemp(join(tmpdir(), "pi-durable-t3-ops-scratch-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const { bridge, ops } = await setup({ scratchDir: join(home, "scratch") });
	const { projectId } = await bridge.ensureScratch();
	await expect(ops.projectDelete(client, { projectId, force: true })).rejects.toThrow('"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.');
	expect(bridge.isScratchProject(projectId), "still there").toBe(true);
	expect(await failureOf(() => ops.projectDelete(client, { projectId }))).toBe("invalid_request");
});

it("reports a project's default model from the settings' override for it, and schedules a client's task on it (T3 0.1.11)", async () => {
	const { f, bridge } = await setup();
	const tasks = new ScheduledTasks({ harness: f.harness, dispatch: scheduledTaskDispatch(bridge), log });
	await tasks.load();
	const ops = new ThreadOps(bridge, "env-1", log, tasks);
	const schedule = { type: "interval", everyMs: 3_600_000 } as never;
	const selection = { instanceId: "pi", model: "faux/override" };
	// Nothing saved: no project reports a default, and a client outside a thread cannot pick a model for a task.
	expect(ops.projectRead(client, { projectId: "p" }).defaultModelSelection).toBeNull();
	await expect(ops.scheduleTask(client, { projectId: "p", prompt: "x", schedule } as never)).rejects.toThrow("Project p has no default model, so this caller cannot pick one for it.");
	// The environment's default model is new threads' everywhere, so a task is scheduled on it; no project reports it as its own.
	bridge.config.settings.update({ defaultModelSelection: { instanceId: "pi", model: "faux/everywhere" } } as never);
	expect(ops.projectRead(client, { projectId: "p" }).defaultModelSelection).toBeNull();
	await ops.scheduleTask(client, { projectId: "q", prompt: "on the environment's", schedule } as never);
	// A project's own override is what the project tools report, and what its tasks run on.
	bridge.config.settings.update({ projectSettingsOverrides: { p: { defaultModelSelection: selection } } } as never);
	expect(ops.projectRead(client, { projectId: "p" }).defaultModelSelection).toMatchObject(selection);
	expect(ops.projectList(client, {}).projects.map((project) => project.defaultModelSelection?.model ?? null)).toEqual(["faux/override", null]);
	expect((await ops.projectUpdate(client, { projectId: "p", title: "Renamed" })).defaultModelSelection).toMatchObject(selection);
	await ops.scheduleTask(client, { projectId: "p", prompt: "on the project's", schedule } as never);
	expect(tasks.list().tasks.map((task) => [task.prompt, task.modelSelection.model]).sort()).toEqual([
		["on the environment's", "faux/everywhere"],
		["on the project's", "faux/override"],
	]);
});

it("a title an agent gives keeps its first line that is not blank: schedule_task's, and a rename (T3 0.1.14)", { timeout: 60_000 }, async () => {
	const { f, bridge } = await setup();
	const tasks = new ScheduledTasks({ harness: f.harness, dispatch: scheduledTaskDispatch(bridge), log });
	await tasks.load();
	const ops = new ThreadOps(bridge, "env-1", log, tasks);
	bridge.config.settings.update({ defaultModelSelection: { instanceId: "pi", model: "faux/everywhere" } } as never);
	const schedule = { type: "interval", everyMs: 3_600_000 } as never;
	const given = await ops.scheduleTask(client, { projectId: "p", title: "\n  Nightly check  \nmore", prompt: "x", schedule } as never);
	expect(given.title).toBe("Nightly check");
	expect((await ops.scheduleTask(client, { scheduledTaskId: given.scheduledTaskId, title: "Renamed\r\nsecond" } as never)).title).toBe("Renamed");
	expect((await ops.scheduleTask(client, { projectId: "p", title: " \n ", prompt: "Derived", schedule } as never)).title).toBe("Derived");
	// A title from the prompt: its first line, cut between grapheme clusters (T3 0.1.14's `promptTitle`).
	expect((await ops.scheduleTask(client, { projectId: "p", prompt: "Check the logs\u2028then report", schedule } as never)).title).toBe("Check the logs");
	expect((await ops.scheduleTask(client, { projectId: "p", prompt: `${"a".repeat(78)}🇺🇸 rest`, schedule } as never)).title).toBe("a".repeat(78));
	await ops.update(client, { threadId: tid("b"), action: "rename", title: "First line\u2028second" } as never);
	expect(bridge.threadShell("b").title).toBe("First line");
});

it("lists and reads a thread's pin and snooze as they are; an agent's pin lands at the top of Pinned (T3 0.1.11)", { timeout: 60_000 }, async () => {
	const { bridge, ops } = await setup();
	const listed = () => ops.list(client, { allProjects: true }).threads;
	const row = (threadId: string) => listed().find((thread) => thread.threadId === threadId)!;
	expect(row("a")).toMatchObject({ pinned: false, snoozed: false, snoozedUntil: null, blockedOnThreadWait: false, pendingBackgroundTasks: [] });

	// Each pin gets T3's order key, before every pin there is, as a client's pin does.
	await ops.organize(client, { threadId: "a", action: "pin" });
	await ops.organize(client, { threadId: "b", action: "pin" });
	const keyOf = (threadId: string) => bridge.threadRecord(threadId)!.pinOrderKey;
	expect(keyOf("a")).toEqual(expect.any(String));
	expect(keyOf("b")! < keyOf("a")!, "the newer pin sorts first").toBe(true);
	expect(row("a").pinned).toBe(true);

	const until = new Date(Date.now() + 3_600_000).toISOString();
	await ops.organize(client, { threadId: "c", action: "snooze", snoozedUntil: until });
	const result = ops.list(client, { allProjects: true });
	encodes(OrchestratorMcpThreadListResult, result);
	expect(result.threads.find((thread) => thread.threadId === "c")).toMatchObject({ snoozed: true, snoozedUntil: until, pinned: false });
	expect(ops.list(client, { allProjects: true, snoozed: true }).threads.map((thread) => thread.threadId)).toEqual(["c"]);
	expect(ops.list(client, { allProjects: true, snoozed: false }).threads.map((thread) => thread.threadId).sort()).toEqual(["a", "b"]);
	const read = await ops.read(client, { threadId: tid("c") });
	encodes(OrchestratorMcpThreadReadResult, read);
	expect(read.thread).toMatchObject({ snoozed: true, snoozedUntil: until, pinned: false, blockedOnThreadWait: false, pendingBackgroundTasks: [], lastTitleRegeneration: null });
	expect((await ops.read(client, { threadId: tid("a") })).thread).toMatchObject({ pinned: true, snoozed: false });
});

it("answers a thread link passed as a thread id with the id to pass (T3 0.1.11)", async () => {
	const { ops } = await setup();
	const link = ops.list(client, { projectId: "p" as never }).threads.find((thread) => thread.threadId === "a")!.link!;
	await expect(ops.read(client, { threadId: tid(link) })).rejects.toThrow(`\`${link}\` is a thread link, not a thread id. Pass \`a\` instead.`);
	// The web app's link this host gives a client that signed in from a browser, too.
	await expect(ops.organize({ ...client, webOrigin: "https://claw.example" }, { threadId: "https://claw.example/env-1/b", action: "pin" })).rejects.toThrow("Pass `b` instead.");
	// A link to a thread that is not here is not found; a link that names another environment (T3's or the web app's)
	// points at that environment's MCP namespace instead of this host's thread tools.
	const elsewhere = (linkId: string, other: string) => `\`${linkId}\` names environment \`${other}\`, not this host (\`env-1\`): its threads are not local here. Read them through that environment's MCP namespace — its own MCP server, whose tools take \`environmentId: "${other}"\`, e.g. \`t3_thread_read\` — not through this host's local thread tools.`;
	await expect(ops.read(client, { threadId: tid("t3-thread://v2/env-2/a") })).rejects.toThrow(elsewhere("t3-thread://v2/env-2/a", "env-2"));
	await expect(ops.read({ ...client, webOrigin: "https://claw.example" }, { threadId: tid("https://claw.example/env-2/b") })).rejects.toThrow(elsewhere("https://claw.example/env-2/b", "env-2"));
	await expect(ops.read(client, { threadId: tid("https://claw.example/env-1/gone") })).rejects.toThrow("Thread https://claw.example/env-1/gone was not found.");
	await expect(ops.read(client, { threadId: tid("nope") })).rejects.toThrow("Thread nope was not found.");
});

it("t3_thread_search searches this host's threads as the agent's thread_search does, in T3's contract shape", { timeout: 60_000 }, async () => {
	const { f, ops } = await setup();
	f.model.respond(fauxAssistantMessage("the walrus sleeps"));
	const sent = await ops.send(client, { threadId: tid("b"), message: "Tell me about walrus" });
	await ops.wait(client, { threadId: tid("b"), timeoutMs: 10_000 });
	const found = await ops.search(client, { query: "walrus" });
	expect(found.currentThreadId).toBeNull();
	expect(found.more).toBe(false);
	const byThread = (threadId: string) => found.matches.filter((match) => match.threadId === threadId);
	expect(found.matches.map((match) => match.threadId)).toEqual(["b", "b"]);
	// Both the client's prompt (an agent's message: this host's `prompt` kind, T3's `user` source) and the answer
	// matched: T3's `source` is the message's role, this host's `kind` names the prompt and the answer apart; each hit
	// names its entry for `t3_thread_log`.
	expect(byThread("b")).toEqual([
		expect.objectContaining({ threadId: "b", projectId: "p", title: "Worker", source: "user", kind: "prompt", snippet: "Tell me about walrus", hits: 2, entry: expect.any(Number), messageCreatedAt: expect.any(String) }),
		expect.objectContaining({ source: "assistant", kind: "assistant", snippet: "the walrus sleeps", hits: 2, entry: expect.any(Number), messageCreatedAt: expect.any(String) }),
	]);
	// The link is what `t3_thread_list` gives a client.
	const listed = ops.list(client, { projectId: "p" as never }).threads.find((thread) => thread.threadId === "b")!;
	expect(byThread("b")[0]!.link).toBe(listed.link);
	// `projectId` searches that project alone; `threadId` one thread's rows, paged by `offset` and `limit`, `more` saying
	// some are left.
	expect((await ops.search(client, { query: "walrus", projectId: "q" })).matches).toEqual([]);
	expect((await ops.search(client, { query: "walrus", projectId: "p" })).matches).toHaveLength(2);
	const one = await ops.search(client, { query: "walrus", threadId: "b", limit: 1 });
	expect(one).toMatchObject({ matches: [expect.objectContaining({ threadId: "b" })], more: true });
	const rest = await ops.search(client, { query: "walrus", threadId: "b", limit: 1, offset: 1 });
	expect(rest).toMatchObject({ matches: [expect.objectContaining({ threadId: "b" })], more: false });
	expect([one.matches[0]!.entry, rest.matches[0]!.entry].toSorted()).toEqual(byThread("b").map((match) => match.entry).toSorted());

	// Refusals: an argument the search refuses is `invalid_request`; a thread that is not here is `thread_not_found`, and a
	// link naming another environment points at that environment's MCP namespace.
	await expect(ops.search(client, { query: "walrus", after: "last week" })).rejects.toThrow("Not a date: last week.");
	await expect(ops.search(client, { query: "" })).rejects.toThrow("The query has no words to search.");
	await expect(ops.search(client, { query: "walrus", threadId: "nope" })).rejects.toThrow("Thread nope was not found.");
	await expect(ops.search(client, { query: "walrus", threadId: "t3-thread://v2/env-2/a" })).rejects.toThrow("names environment `env-2`, not this host (`env-1`)");
	expect(await failureOf(() => ops.search(client, { query: "walrus", after: "last week" }))).toBe("invalid_request");
	expect(await failureOf(() => ops.search(client, { query: "walrus", threadId: "nope" }))).toBe("thread_not_found");

	// `t3_thread_log` opens at a hit's entry: the prompt and the answer, with the entries around them, and `maxChars` cuts.
	const hit = byThread("b")[0]!;
	const around = await ops.log(client, { threadId: "b", at: hit.entry as number, before: 1, after: 1 });
	expect(around).toMatchObject({ threadId: "b", title: "Worker", earlier: false, later: false });
	const entries = around.entries as { entry: number; kind: string; text: string; at: string | null; tool?: string }[];
	expect(entries.map((entry) => [entry.kind, entry.text])).toEqual([
		["prompt", "Tell me about walrus"],
		["assistant", "the walrus sleeps"],
	]);
	expect(entries.map((entry) => entry.entry)).toEqual([hit.entry, entries[1]!.entry]);
	// The newest entries by default; one entry alone, cut at `maxChars`, with how much was cut, and what is left after it.
	const newest = await ops.log(client, { threadId: "b" });
	const newestEntries = newest.entries as { entry: number; kind: string; text: string }[];
	expect(newestEntries.at(-1)).toMatchObject({ kind: "assistant", text: "the walrus sleeps" });
	const cut = await ops.log(client, { threadId: "b", at: newestEntries[0]!.entry, before: 0, after: 0, maxChars: 5 });
	expect(cut.entries[0]).toMatchObject({ text: "Tell ", cut: 15 });
	expect(cut).toMatchObject({ earlier: false, later: true });
	// The entry `t3_thread_search` names is where the log opens; a thread link is answered as the other tools answer it.
	const opened = await ops.log(client, { threadId: "b", at: newestEntries.at(-1)!.entry, before: 0, after: 0 });
	expect((opened.entries as { kind: string }[])[0]!.kind).toBe("assistant");
	await expect(ops.log(client, { threadId: "t3-thread://v2/env-1/b" })).rejects.toThrow("`t3-thread://v2/env-1/b` is a thread link, not a thread id. Pass `b` instead.");
	await expect(ops.log(client, { threadId: "nope" })).rejects.toThrow("Thread nope was not found.");
	await expect(ops.log(client, { threadId: "t3-thread://v2/env-2/a" })).rejects.toThrow("names environment `env-2`, not this host (`env-1`)");
	expect(await failureOf(() => ops.log(client, { threadId: "nope" }))).toBe("thread_not_found");
	expect(sent.threadId).toBe("b");
});
