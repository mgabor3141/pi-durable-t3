// Deleting a thread must stop its running turn. Before the fix, `remove` only spliced the pointer: the model turn kept
// running (spending, touching files), and any later promote of the now-headless conversation re-added the "deleted"
// thread as a fresh one (S3). Here a thread's turn is in flight, the thread is deleted, and we assert the run is no
// longer owed and a late promote — the only automatic adoption left — does not bring the thread back: the tombstone
// outranks it (design.md, Invariants).
import { sleep } from "./wait.ts";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { createNamed, gated, idle, makeThreads } from "./threads-harness.ts";

const ctx = BACKGROUND_CONTEXT;

describe("delete aborts the running turn (S3)", () => {
	it("deleting a thread mid-run aborts it and a late promote does not resurrect the thread", async () => {
		// A turn that streams for ~100 s: unmistakably live when we delete.
		const { threads, harness, model } = await makeThreads({ projects: [{ id: "p" }], responses: [fauxAssistantMessage("token ".repeat(4000))], tokensPerSecond: 40 });
		const create = createNamed(threads, harness, model);
		const t = await create({ threadId: "t", projectId: "p" });
		await threads.submit({ threadId: "t", conversationId: t.head, requestId: "r1", message: "go" }, undefined);

		const isLive = async (): Promise<boolean> => (await harness.snapshot(LiveDoc, t.head as ConversationId, ctx))?.run !== undefined;
		const liveBy = Date.now() + 10_000;
		while (!(await isLive())) {
			if (Date.now() > liveBy) throw new Error("the run never became live");
			await sleep(50);
		}

		await threads.remove("t"); // must abort the head before dropping the pointer

		// The run is no longer owed (abort interrupted it and waited for idle)…
		expect(await isLive()).toBe(false);
		// …and a promote naming the deleted head is skipped by the tombstone: no thread — old or new — points at it.
		await threads.promote("t", t.head);
		expect((await threads.list()).some((thread) => thread.head === t.head)).toBe(false);
	}, 30_000);

	// T3 dispatches a message under its thread's lock, so a delete and a message never interleave. Here a message is
	// checked against the thread when it arrives (`Bridge.acquire`) and admitted later: one admitted after the removal
	// had committed and stopped the head started a run on the deleted thread, which nothing showed and nothing stopped.
	it("a message admitted after its thread was deleted is refused and starts no run", async () => {
		const { threads, harness, model } = await makeThreads({ projects: [{ id: "p" }], responses: [fauxAssistantMessage("never")] });
		const t = await createNamed(threads, harness, model)({ threadId: "t", projectId: "p" });
		await threads.remove("t");
		const late = await threads.submit({ threadId: "t", conversationId: t.head, requestId: "late", message: "go" }, undefined).then(() => "admitted", (error: { code?: string }) => error.code);
		// A run on a faux model ends at once: what shows it was let in is its request, which pi-durable keeps.
		expect(await harness.commit((tx) => tx.submissionByRequest(t.head as ConversationId, "late"), ctx), "nothing admitted").toBeUndefined();
		expect(late).toBe("unknown_thread");
	}, 30_000);

	// The same race on every other way a message gets in. Each is checked against its thread before it admits (in the
	// bridge, or reading the queue's target) and awaits before its commit: the removal lands in that wait, staged here
	// in the read watermark each takes before committing. A note and a queued command take none; they come after it.
	it("a restart, a queued message, Send now, /continue, a queued command and a note are refused once the thread is deleted", async () => {
		const { threads, harness, model } = await makeThreads({ projects: [{ id: "p" }], responses: ["a", "b", "c", "d", "e", "f"].map((text) => fauxAssistantMessage(text)) });
		const create = createNamed(threads, harness, model);
		const heads: Record<string, number> = {};
		for (const id of ["restart", "queued", "send-now", "continue", "command", "note"]) heads[id] = (await create({ threadId: id, projectId: "p" })).head;
		const message = (threadId: string, requestId: string) => ({ threadId, conversationId: heads[threadId]!, requestId, message: "go", messageId: requestId });
		// Waiting for a provider's limit: queued, with no run. `/continue` needs a conversation that ends with a question.
		await threads.submit(message("send-now", "first"), "followUp", true);
		await threads.submit({ ...message("continue", "asked"), note: true }, undefined);
		const watermark = threads.watermark.bind(threads);
		const deletedMeanwhile = (threadId: string) => {
			threads.watermark = async (id) => {
				threads.watermark = watermark;
				await watermark(id);
				await threads.remove(threadId);
			};
		};
		const outcome = (attempt: () => Promise<unknown>) => attempt().then(() => "admitted", (error: { code?: string }) => error.code ?? String(error));
		const outcomes: Record<string, string> = {};
		deletedMeanwhile("restart");
		outcomes.restart = await outcome(() => threads.queue.submitFirst(message("restart", "r")));
		deletedMeanwhile("queued");
		outcomes.queued = await outcome(() => threads.submit(message("queued", "q"), "followUp", true));
		deletedMeanwhile("send-now");
		outcomes["send-now"] = await outcome(() => threads.queue.startQueued("send-now", undefined, "s"));
		deletedMeanwhile("continue");
		outcomes.continue = await outcome(() => threads.continue({ threadId: "continue", conversationId: heads.continue!, requestId: "c" }));
		await threads.remove("command");
		outcomes.command = await outcome(() => threads.queueBehindRun({ threadId: "command", conversationId: heads.command!, requestId: "k", message: "/compact", messageId: "k" }));
		await threads.remove("note");
		outcomes.note = await outcome(() => threads.submit({ ...message("note", "n"), note: true }, undefined));
		// A run on a faux model ends at once: what shows a message was let in is its request, which pi-durable keeps. A
		// queued command finds no run on a deleted thread to queue behind, so it was never admitted, refused or not.
		const requests = { restart: "r", queued: "q", "send-now": "s", continue: "c", command: "k", note: "n" };
		const admitted: Record<string, boolean> = {};
		for (const [id, requestId] of Object.entries(requests)) admitted[id] = (await harness.commit((tx) => tx.submissionByRequest(heads[id] as ConversationId, requestId), ctx)) !== undefined;
		expect(admitted).toEqual({ restart: false, queued: false, "send-now": false, continue: false, command: false, note: false });
		expect(outcomes).toEqual({ restart: "unknown_thread", queued: "unknown_thread", "send-now": "unknown_thread", continue: "unknown_thread", command: "unknown_thread", note: "unknown_thread" });
	}, 30_000);

	// `/compact` checks its thread (`#headOf`) and reads the live document before it writes its entry and starts the
	// summary: a removal that lands in that read left a summary running on the deleted thread.
	it("a /compact whose thread is deleted before its entry is written is refused and starts no summary", async () => {
		const { threads, harness, model } = await makeThreads({ projects: [{ id: "p" }] });
		const t = await createNamed(threads, harness, model)({ threadId: "t", projectId: "p" });
		for (const [index, text] of ["one", "two"].entries()) {
			model.respond(fauxAssistantMessage(text + "x".repeat(120_000)));
			await threads.submit({ threadId: "t", conversationId: t.head, requestId: `p${index}`, message: text }, undefined);
			await idle(harness, t.head);
		}
		const summary = gated("summary");
		model.respond(summary.step);
		const snapshot = harness.snapshot.bind(harness);
		harness.snapshot = (async (...args: Parameters<typeof snapshot>) => {
			harness.snapshot = snapshot;
			const read = await snapshot(...args);
			await threads.remove("t");
			return read;
		}) as typeof snapshot;
		const compacted = await threads.compact("t", undefined, "compact-1").then(() => "admitted", (error: { code?: string }) => error.code);
		const compactions = (await harness.snapshot(LiveDoc, t.head as ConversationId, ctx))?.compactions ?? [];
		summary.release();
		await idle(harness, t.head);
		expect(compactions, "no summary started").toEqual([]);
		expect(compacted).toBe("unknown_thread");
	}, 30_000);
});
