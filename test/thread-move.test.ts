// T3 0.1.14's "Move to project" and "Continue without project" (`threads.moveWorkspace`, advertised as
// `threadWorkspaceMoves`), as its `ThreadWorkspaceService.moveWorkspace` answers them: the thread changes project, its
// next turn runs in the new folder, its scheduled tasks follow it, and what T3 refuses is refused with T3's words.
// Here a thread's folder is its conversation's `cwd`, so a move also writes that (threads-move.test.ts).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { attachT3, mintPairingCode } from "../src/bridge.ts";
import type { Bridge } from "../src/t3/bridge.ts";
import { ThreadWorkspaceService } from "../src/t3/thread-workspace.ts";
import { connectWs, exitError, exitValue, pair, waitListening, type Frame } from "./ws-rpc.ts";
import { conversation, gated, makeThreads } from "./threads-harness.ts";
import { sleep } from "./wait.ts";

const PORT = 5750;
const ctx = BACKGROUND_CONTEXT;

type ShellItem = { kind: string; thread?: { id?: string; projectId?: string; worktreePath?: string | null } };
type Projection = { thread: { projectId: string; worktreePath: string | null }; runs: { status: string }[] };

it("moves a thread to another project and to No project over the wire, with its next turn, its tasks and T3's refusals", { timeout: 90_000 }, async () => {
	// The agent's `cwd` section, kept as the thread shows it once shown, as claw's fixed prompt keeps it: what the next
	// turn is told.
	const cwdSection = defineExtension({ name: "cwd-section", sections: [section("cwd", (input) => input.shown.cwd ?? `<cwd>\n${input.env?.cwd}\n</cwd>`, { tag: false })] });
	const f = await makeThreads({ projects: [{ id: "alpha" }, { id: "beta" }], coding: true, extensions: [cwdSection] });
	const alpha = f.projects[0]!.cwd;
	const beta = f.projects[1]!.cwd;
	const stateDir = join(f.root, "t3-state");
	const scratchRoot = join(f.root, "scratch");
	const t3 = await attachT3(f.harness, {
		models: f.model.models,
		stateDir,
		env: new NodeExecutionEnv({ cwd: f.root }),
		scratchDir: scratchRoot,
		listen: { host: "127.0.0.1", port: PORT },
	});
	onTestFinished(() => t3.close());
	f.harness.resume();
	expect(await waitListening(PORT)).toBe(true);
	const ws = await connectWs(PORT, await pair(PORT, mintPairingCode(stateDir).code));
	onTestFinished(() => ws.close());

	// Advertised: T3's web app offers "Move to project" only on an environment whose descriptor says so.
	const config = exitValue(await ws.call("server.getConfig", {}), "server.getConfig") as { environment: { capabilities: Record<string, unknown> } };
	expect(config.environment.capabilities.threadWorkspaceMoves).toBe(true);

	const providers = exitValue(await ws.call("server.refreshProviders", {}), "providers") as { providers: { instanceId: string; models: { slug: string }[] }[] };
	const provider = providers.providers.find((candidate) => candidate.models.length > 0)!;
	const modelSelection = { instanceId: provider.instanceId, model: provider.models[0]!.slug, options: [] };
	let commands = 0;
	const launch = async (threadId: string) =>
		exitValue(await ws.call("orchestration.launchThread", { commandId: `launch-${threadId}`, threadId, projectId: "alpha", title: `Thread ${threadId}`, modelSelection, runtimeMode: "full-access", interactionMode: "default", workspaceStrategy: { type: "root" } }), "launch");
	const send = async (threadId: string, text: string) =>
		exitValue(
			await ws.call("orchestration.dispatchCommand", { commandId: `cmd-${++commands}`, type: "message.dispatch", createdBy: "user", creationSource: "web", threadId, messageId: `msg-${commands}`, text, attachments: [], modelSelection, dispatchMode: { type: "start_immediately" } }),
			`send ${text}`,
		);
	const projection = async (threadId: string) => exitValue(await ws.call("orchestration.getThreadProjection", { threadId }), "projection") as Projection;
	const settled = async (threadId: string) => {
		for (let i = 0; i < 400; i++) {
			const runs = (await projection(threadId)).runs;
			if (runs.length > 0 && runs.every((run) => ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(run.status))) return;
			await sleep(25);
		}
		throw new Error(`thread ${threadId} never settled`);
	};
	const move = (threadId: string, target: unknown) => ws.call("threads.moveWorkspace", { threadId, target });
	const refusal = async (frame: Promise<Frame>, what: string) => {
		const error = exitError(await frame, what);
		expect(error._tag, what).toBe("OrchestrationDispatchCommandError");
		return error.message;
	};
	const shell = await ws.open("orchestration.subscribeShell", { requestCompletionMarker: true });
	const shellShows = async (threadId: string, test: (thread: NonNullable<ShellItem["thread"]>) => boolean) => {
		for (let i = 0; i < 200; i++) {
			const items = ws.chunks(shell).flatMap((frame) => (frame.values ?? []) as ShellItem[]);
			if (items.some((item) => item.kind === "thread.updated" && item.thread?.id === threadId && test(item.thread))) return;
			await sleep(25);
		}
		throw new Error(`the shell never showed the move of ${threadId}`);
	};
	// The head never changes here (no undo), so the fixture's own threads layer, which read it at its first call, names it.
	const headCwd = async (threadId: string) => (await (await conversation(f.harness, (await f.threads.thread(threadId))!.head)).agent(ctx)).cwd;

	await launch("t1");
	f.model.respond(fauxAssistantMessage("first answer"));
	await send("t1", "first");
	await settled("t1");

	// A task bound to the thread moves with it (T3's `moveThreadTasks`); one of the project that is not bound stays.
	const bound = exitValue(await ws.call("scheduledTasks.upsert", { enabled: false, title: "bound", prompt: "hello", projectId: "alpha", threadId: "t1", workspaceStrategy: { type: "root" }, modelSelection, runtimeMode: "full-access", interactionMode: "default", creationSource: "web", schedule: { type: "interval", everyMs: 3_600_000 } }), "bound task") as { task: { id: string } };
	const loose = exitValue(await ws.call("scheduledTasks.upsert", { enabled: false, title: "loose", prompt: "hello", projectId: "alpha", threadId: null, workspaceStrategy: { type: "root" }, modelSelection, runtimeMode: "full-access", interactionMode: "default", creationSource: "web", schedule: { type: "interval", everyMs: 3_600_000 } }), "loose task") as { task: { id: string } };
	const tasksStream = await ws.open("scheduledTasks.subscribe", {});
	const tasks = () => (ws.chunks(tasksStream).flatMap((frame) => (frame.values ?? []) as { tasks: { id: string; projectId: string }[] }[]).at(-1)?.tasks ?? []);

	// 1. To another project: the answer is T3's (`projectId`, and the folder the thread now works in), the shell and the
	//    thread show it, the conversation's cwd is the project's root, and the next turn runs there.
	expect(exitValue(await move("t1", { type: "project", projectId: "beta" }), "move to beta")).toEqual({ projectId: "beta", cwd: beta });
	await shellShows("t1", (thread) => thread.projectId === "beta" && thread.worktreePath === null);
	expect((await projection("t1")).thread).toMatchObject({ projectId: "beta", worktreePath: null });
	expect(await headCwd("t1")).toBe(beta);
	const boundTo = async (projectId: string) => {
		for (let i = 0; i < 200 && tasks().find((entry) => entry.id === bound.task.id)?.projectId !== projectId; i++) await sleep(25);
		return tasks().find((entry) => entry.id === bound.task.id)?.projectId;
	};
	expect(await boundTo("beta"), "the bound task follows its thread").toBe("beta");
	expect(tasks().find((entry) => entry.id === loose.task.id)?.projectId, "a task not bound to it stays").toBe("alpha");
	// The move removed the prompt the thread showed (as `/reload` does), so the request renders it afresh after the
	// message, as a system entry: the request ends with it.
	let told = "";
	f.model.respond(
		(context) => {
			told = JSON.stringify(context.messages.at(-1));
			return fauxAssistantMessage([fauxToolCall("bash", { command: "echo where > marker.txt" })], { stopReason: "toolUse" });
		},
		fauxAssistantMessage("done"),
	);
	await send("t1", "where");
	await settled("t1");
	expect(existsSync(join(beta, "marker.txt")), "the next turn's command ran in the new project's folder").toBe(true);
	expect(JSON.parse(told), "the next request is told the new folder").toMatchObject({ role: "system", sections: { cwd: `<cwd>\n${beta}\n</cwd>` } });
	expect(existsSync(join(alpha, "marker.txt"))).toBe(false);

	// 2. To No project: a folder of its own is claimed under the Scratch root, named from the thread's title (T3's
	//    `folderForThread` with the title), and the thread is reported with it.
	const scratched = exitValue(await move("t1", { type: "scratch" }), "move to No project") as { projectId: string; cwd: string };
	expect(scratched.projectId).not.toBe("beta");
	expect(scratched.cwd.startsWith(`${scratchRoot}/`), scratched.cwd).toBe(true);
	expect(scratched.cwd.slice(scratchRoot.length + 1)).toMatch(/^\d{4}-\d{2}-\d{2}-thread-t1-/);
	expect(existsSync(scratched.cwd)).toBe(true);
	await shellShows("t1", (thread) => thread.projectId === scratched.projectId);
	for (let i = 0; i < 200 && (await projection("t1")).thread.worktreePath !== scratched.cwd; i++) await sleep(25);
	expect((await projection("t1")).thread).toMatchObject({ projectId: scratched.projectId, worktreePath: scratched.cwd });
	expect(await headCwd("t1")).toBe(scratched.cwd);
	expect(await boundTo(scratched.projectId)).toBe(scratched.projectId);
	// Again: a thread already in No project keeps the folder it has (T3 reuses an existing one).
	expect(exitValue(await move("t1", { type: "scratch" }), "move to No project again")).toEqual(scratched);

	// 3. Back to a project: the project's root again.
	expect(exitValue(await move("t1", { type: "project", projectId: "alpha" }), "move back")).toEqual({ projectId: "alpha", cwd: alpha });
	await shellShows("t1", (thread) => thread.projectId === "alpha" && thread.worktreePath === null);
	expect(await headCwd("t1")).toBe(alpha);
	expect(await boundTo("alpha")).toBe("alpha");

	// 4. T3's refusals, in its words.
	expect(await refusal(move("nope", { type: "project", projectId: "beta" }), "unknown thread")).toBe("Thread is unavailable.");
	expect(await refusal(move("t1", { type: "project", projectId: "gone" }), "unknown project")).toBe("The destination project is unavailable.");
	expect(await refusal(move("t1", { type: "directory", path: beta }), "a folder of its own")).toBe("Moving a thread to a folder of its own is not supported by pi-durable-t3: a thread works in its project's folder or in No project.");
	expect(await refusal(move("t1", { type: "project-directory", path: beta }), "a new project folder")).toBe("Moving a thread to a folder of its own is not supported by pi-durable-t3: a thread works in its project's folder or in No project.");

	// A thread at work stays where it is.
	await launch("t2");
	const gate = gated("slow answer");
	f.model.respond(gate.step);
	await send("t2", "slow");
	for (let i = 0; i < 200 && !(await projection("t2")).runs.some((run) => run.status === "running"); i++) await sleep(25);
	expect(await refusal(move("t2", { type: "project", projectId: "beta" }), "running")).toBe("Finish or stop the thread's current work before moving it.");
	gate.release();
	await settled("t2");
	expect((await projection("t2")).thread.projectId, "refused moves changed nothing").toBe("alpha");

	// An archived thread cannot move (T3: unavailable).
	exitValue(await ws.call("orchestration.dispatchCommand", { commandId: `cmd-${++commands}`, type: "thread.archive", threadId: "t2" }), "archive");
	expect(await refusal(move("t2", { type: "project", projectId: "beta" }), "archived")).toBe("Thread is unavailable.");
});

it("a subagent's thread cannot change workspace, as in T3", async () => {
	// A child the agent started is a thread of its own here, made only by a run's tool call; the service's check is on
	// the lineage its projection reports.
	const bridge = {
		hasThread: () => true,
		projection: async () => ({ projection: { thread: { archivedAt: null, lineage: { relationshipToParent: "subagent" } }, runs: [], runtimeRequests: [] } }),
	} as unknown as Bridge;
	const service = new ThreadWorkspaceService(bridge, { moveThreadTasks: async () => {} });
	await expect(service.moveWorkspace({ threadId: "kid", target: { type: "project", projectId: "beta" } })).rejects.toThrow("This thread cannot change workspace.");
});
