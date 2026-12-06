// The threads layer's half of a move to another project (T3's `thread.workspace.move`): the thread's project and its
// head's `cwd` change in one commit. A fork starts with the agent its parent had at the fork entry, so without more an
// undo, a redo, a step back in the tree or a fork made after a move would run in the folder the thread left; T3 keeps
// the thread's workspace through all of them, and so does this host.
import { expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { UserEntry } from "@earendil-works/pi-durable";
import { conversation, createNamed, firstUserEntry, idle, makeThreads } from "./threads-harness.ts";

const ctx = BACKGROUND_CONTEXT;

it("an undo, a redo, a step back in the tree and a fork made after a move keep the folder the thread is in", { timeout: 60_000 }, async () => {
	const f = await makeThreads({ projects: [{ id: "alpha" }, { id: "beta" }] });
	const { threads, harness, model } = f;
	const beta = f.projects[1]!.cwd;
	const cwdOf = async (conversationId: number) => (await (await conversation(harness, conversationId)).agent(ctx)).cwd;
	const t = await createNamed(threads, harness, model)({ threadId: "t", projectId: "alpha" });
	const turn = async (text: string) => {
		const head = (await threads.thread("t"))!.head;
		model.respond(fauxAssistantMessage(`answer to ${text}`));
		await threads.submit({ threadId: "t", conversationId: head, requestId: text, message: text }, undefined);
		await idle(harness, head);
	};
	await turn("one");
	const firstEntry = await firstUserEntry(harness, t.head);
	await turn("two");
	const entries = (await (await conversation(harness, t.head)).context(ctx)).entries;
	const second = entries.findLast((entry) => entry.kind === UserEntry.kind)!.id as number;

	await threads.moveWorkspace({ threadId: "t", projectId: "beta", cwd: beta, expectedProjectId: "alpha" });
	expect((await threads.thread("t"))!.projectId).toBe("beta");
	expect(await cwdOf(t.head)).toBe(beta);

	// An undo forks before the move's time: the fork still works in the folder the thread moved to.
	const undone = await threads.rewind({ threadId: "t", expectedHead: t.head, entryId: second, requestId: "undo" });
	expect(await cwdOf(undone)).toBe(beta);
	// A redo goes back to the conversation the undo left: moved after the undo, the thread keeps its new folder there too.
	await threads.moveWorkspace({ threadId: "t", projectId: "alpha", cwd: f.projects[0]!.cwd, expectedProjectId: "beta" });
	const redone = await threads.redo({ threadId: "t", expectedHead: undone });
	expect(await cwdOf(redone)).toBe(f.projects[0]!.cwd);
	await threads.moveWorkspace({ threadId: "t", projectId: "beta", cwd: beta, expectedProjectId: "alpha" });

	// A step back in the tree (`/tree`) to the first turn, and a fork of it: both in the thread's folder and project.
	const stepped = await threads.moveTo({ threadId: "t", expectedHead: redone, conversation: t.head, entryId: firstEntry, requestId: "tree" });
	expect(await cwdOf(stepped)).toBe(beta);
	const fork = await threads.fork({ sourceThreadId: "t", targetThreadId: "f", entryId: firstEntry, conversation: t.head });
	expect(fork.projectId).toBe("beta");
	expect(await cwdOf(fork.head)).toBe(beta);

	// The commit refuses a thread that is no longer where the caller saw it.
	await expect(threads.moveWorkspace({ threadId: "t", projectId: "alpha", cwd: f.projects[0]!.cwd, expectedProjectId: "alpha" })).rejects.toThrow("The thread's workspace changed. Try again.");
	await expect(threads.moveWorkspace({ threadId: "t", projectId: "gone", cwd: beta, expectedProjectId: "beta" })).rejects.toThrow("The destination project is unavailable.");
});
