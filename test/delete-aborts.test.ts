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
import { createNamed, makeThreads } from "./threads-harness.ts";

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
		await expect(threads.submit({ threadId: "t", conversationId: t.head, requestId: "late", message: "go" }, undefined)).rejects.toMatchObject({ code: "unknown_thread" });
		expect((await harness.snapshot(LiveDoc, t.head as ConversationId, ctx))?.run).toBeUndefined();
	}, 30_000);
});
