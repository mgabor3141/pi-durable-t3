// The threads layer's half of a move to another project (T3's `thread.workspace.move`): the thread's project and its
// head's `cwd` change in one commit. A fork starts with the agent its parent had at the fork entry, so without more an
// undo, a redo, a step back in the tree or a fork made after a move would run in the folder the thread left; T3 keeps
// the thread's workspace through all of them, and so does this host. A host that keeps its prompt fixed (claw) is told
// the new folder too: the move removes the prompt the thread shows, as T3 drops the thread's provider session.
import { expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { defineExtension, section, UserEntry } from "@earendil-works/pi-durable";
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

/** A `cwd` section kept as the thread shows it, as claw's fixed prompt keeps every section: rendered only when the
 * thread shows none (a new thread, `/reload`, a compaction). */
const fixedCwd = defineExtension({ name: "fixed-cwd", sections: [section("cwd", (input) => input.shown.cwd ?? `<cwd>\n${input.env?.cwd}\n</cwd>`, { tag: false })] });

it("a thread whose prompt is kept fixed is told its new folder after a move, and after an undo, a redo, a step back or a fork past it", { timeout: 60_000 }, async () => {
	const f = await makeThreads({ projects: [{ id: "alpha" }, { id: "beta" }], coding: true, extensions: [fixedCwd] });
	const { threads, harness, model } = f;
	const [alpha, beta] = [f.projects[0]!.cwd, f.projects[1]!.cwd];
	let told: string | undefined;
	const turn = async (threadId: string, text: string) => {
		const head = (await threads.thread(threadId))!.head;
		model.respond((context) => {
			// The `cwd` the request's prompt says: the newest system message that sets it.
			told = (context.messages.findLast((message) => (message as { sections?: Record<string, string | null> }).sections?.cwd != null) as { sections: { cwd: string } } | undefined)?.sections.cwd;
			return fauxAssistantMessage(`answer to ${text}`);
		});
		await threads.submit({ threadId, conversationId: head, requestId: `${threadId}-${text}`, message: text }, undefined);
		await idle(harness, head);
	};
	const t = await createNamed(threads, harness, model)({ threadId: "t", projectId: "alpha" });
	await turn("t", "one");
	expect(told).toBe(`<cwd>\n${alpha}\n</cwd>`);
	await turn("t", "two");
	const entries = (await (await conversation(harness, t.head)).context(ctx)).entries;
	const second = entries.findLast((entry) => entry.kind === UserEntry.kind)!.id as number;
	// The end of the first turn: its prompt is written after its message, so a fork here shows it.
	const endOfOne = entries.findLast((entry) => entry.id < second)!.id as number;

	await threads.moveWorkspace({ threadId: "t", projectId: "beta", cwd: beta, expectedProjectId: "alpha" });
	await turn("t", "three");
	expect(told, "the move's next request").toBe(`<cwd>\n${beta}\n</cwd>`);

	// An undo to before the move: the fork showed the old prompt, and is told the new folder.
	// A redo after a move made after an undo: the conversation the undo left is told the folder too. The prompt removal
	// the undo wrote is not the thread going on, so the undo can still be taken back.
	const undone = await threads.rewind({ threadId: "t", expectedHead: t.head, entryId: second, requestId: "undo" });
	await idle(harness, undone);
	await threads.moveWorkspace({ threadId: "t", projectId: "alpha", cwd: alpha, expectedProjectId: "beta" });
	await idle(harness, undone);
	const newest = (await (await conversation(harness, undone)).entries({ order: "descending" }, 1, undefined, ctx)).items[0];
	expect(newest?.kind, "the undo removed the prompt it showed (the move then had none to remove)").toBe("pi.system");
	expect(await threads.redo({ threadId: "t", expectedHead: undone })).toBe(t.head);
	await turn("t", "after redo");
	expect(told, "after the redo").toBe(`<cwd>\n${alpha}\n</cwd>`);
	await threads.moveWorkspace({ threadId: "t", projectId: "beta", cwd: beta, expectedProjectId: "alpha" });
	await threads.rewind({ threadId: "t", expectedHead: t.head, entryId: second, requestId: "undo-2" });
	await turn("t", "after undo");
	expect(told, "after the undo").toBe(`<cwd>\n${beta}\n</cwd>`);
	// A step back in the tree to the end of the first turn, and a fork of it.
	await threads.moveTo({ threadId: "t", expectedHead: (await threads.thread("t"))!.head, conversation: undone, entryId: endOfOne, requestId: "tree" });
	await turn("t", "after the step back");
	expect(told, "after the step back").toBe(`<cwd>\n${beta}\n</cwd>`);
	await threads.fork({ sourceThreadId: "t", targetThreadId: "f", entryId: endOfOne, conversation: t.head });
	await turn("f", "in the fork");
	expect(told, "in the fork").toBe(`<cwd>\n${beta}\n</cwd>`);
});

it("search names a moved thread's project as it is now, as T3's search reads the thread's row", { timeout: 60_000 }, async () => {
	const f = await makeThreads({ projects: [{ id: "alpha" }, { id: "beta" }] });
	const { threads, harness, model } = f;
	const t = await createNamed(threads, harness, model)({ threadId: "t", projectId: "alpha" });
	model.respond(fauxAssistantMessage("answer"));
	await threads.submit({ threadId: "t", conversationId: t.head, requestId: "one", message: "zebra needle" }, undefined);
	await idle(harness, t.head);
	expect((await threads.search("zebra", 10)).map((match) => match.projectId)).toEqual(["alpha"]);
	await threads.moveWorkspace({ threadId: "t", projectId: "beta", cwd: f.projects[1]!.cwd, expectedProjectId: "alpha" });
	expect((await threads.search("zebra", 10)).map((match) => match.projectId)).toEqual(["beta"]);
	expect((await threads.search("zebra", 10, false, ["beta"])).map((match) => match.projectId)).toEqual(["beta"]);
});

it("the move's commit refuses an archived thread, as T3's decider does", async () => {
	const f = await makeThreads({ projects: [{ id: "alpha" }, { id: "beta" }] });
	await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "alpha" });
	await f.threads.updateRecord("t", (record) => {
		record.archivedAt = Date.now();
	});
	await expect(f.threads.moveWorkspace({ threadId: "t", projectId: "beta", cwd: f.projects[1]!.cwd, expectedProjectId: "alpha" })).rejects.toThrow("Only active threads outside a subagent session can change workspace.");
});

it("the prompt removal of an undo, a redo, a step back and a fork past a move is in the commit that changes the head", { timeout: 60_000 }, async () => {
	const f = await makeThreads({ projects: [{ id: "alpha" }, { id: "beta" }], coding: true, extensions: [fixedCwd] });
	const { threads, harness, model } = f;
	const [alpha, beta] = [f.projects[0]!.cwd, f.projects[1]!.cwd];
	let told: string | undefined;
	const turn = async (threadId: string, text: string) => {
		const head = (await threads.thread(threadId))!.head;
		model.respond((context) => {
			told = (context.messages.findLast((message) => (message as { sections?: Record<string, string | null> }).sections?.cwd != null) as { sections: { cwd: string } } | undefined)?.sections.cwd;
			return fauxAssistantMessage(`answer to ${text}`);
		});
		await threads.submit({ threadId, conversationId: head, requestId: `${threadId}-${text}`, message: text }, undefined);
		await idle(harness, head);
	};
	// The host stops right after each of these commits: nothing written after one (a `submit`) is stored.
	let stopped = false;
	const conversationOf = harness.conversation.bind(harness);
	harness.conversation = async (id, context) => {
		const found = await conversationOf(id, context);
		if (found === undefined || !stopped) return found;
		return new Proxy(found, {
			get: (target, name) => {
				if (name === "submit") return () => Promise.reject(new Error("the host stopped"));
				const value: unknown = Reflect.get(target, name, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	};
	const stopping = async (step: () => Promise<unknown>) => {
		stopped = true;
		await step().catch(() => undefined);
		stopped = false;
	};
	const t = await createNamed(threads, harness, model)({ threadId: "t", projectId: "alpha" });
	await turn("t", "one");
	await turn("t", "two");
	const entries = (await (await conversation(harness, t.head)).context(ctx)).entries;
	const second = entries.findLast((entry) => entry.kind === UserEntry.kind)!.id as number;
	const endOfOne = entries.findLast((entry) => entry.id < second)!.id as number;
	await threads.moveWorkspace({ threadId: "t", projectId: "beta", cwd: beta, expectedProjectId: "alpha" });
	await turn("t", "three");
	expect(told).toBe(`<cwd>\n${beta}\n</cwd>`);

	// A redo after a move made after an undo: the head it goes back to shows the prompt of before.
	const undone = await threads.rewind({ threadId: "t", expectedHead: t.head, entryId: second, requestId: "undo" });
	await threads.moveWorkspace({ threadId: "t", projectId: "alpha", cwd: alpha, expectedProjectId: "beta" });
	await stopping(() => threads.redo({ threadId: "t", expectedHead: undone }));
	expect((await threads.thread("t"))!.head).toBe(t.head);
	await turn("t", "after redo");
	expect(told, "after the redo").toBe(`<cwd>\n${alpha}\n</cwd>`);
	await threads.moveWorkspace({ threadId: "t", projectId: "beta", cwd: beta, expectedProjectId: "alpha" });

	await stopping(() => threads.rewind({ threadId: "t", expectedHead: t.head, entryId: second, requestId: "undo-2" }));
	await turn("t", "after undo");
	expect(told, "after the undo").toBe(`<cwd>\n${beta}\n</cwd>`);
	const before = (await threads.thread("t"))!.head;
	await stopping(() => threads.moveTo({ threadId: "t", expectedHead: before, conversation: undone, entryId: endOfOne, requestId: "tree" }));
	await turn("t", "after the step back");
	expect(told, "after the step back").toBe(`<cwd>\n${beta}\n</cwd>`);
	await stopping(() => threads.fork({ sourceThreadId: "t", targetThreadId: "f", entryId: endOfOne, conversation: t.head }));
	await turn("f", "in the fork");
	expect(told, "in the fork").toBe(`<cwd>\n${beta}\n</cwd>`);
});
