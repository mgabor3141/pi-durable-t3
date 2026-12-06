// T3's `ThreadWorkspaceService.moveWorkspace` (apps/server/src/project/ThreadWorkspaceService.ts, 0.1.14): "Move to
// project" and "Continue without project" in the thread menu, `threads.moveWorkspace` on the wire. Its checks, its
// refusals' words and its order are T3's; the move itself is the threads layer's (`Threads.moveWorkspace`, T3's
// `thread.workspace.move` command), and the scheduled tasks follow as T3's `moveThreadTasks` moves them.
//
// Differences from T3, all deliberate (docs/capabilities.md, "Thread moves"):
// - A thread's folder is its project's root, or in No project a folder of its own, so the `directory` and
//   `project-directory` targets (a folder the user picks, offered only to repair a missing one) are refused by name.
// - No checkpoint is captured here, so there is no "still saving a checkpoint" blocker; no handoffs, so no handoff states.
// - A thread's folder is its conversation's `cwd`: the move writes it, and the thread's next turn runs there.
import type { ProjectId, ThreadId } from "@t3tools/contracts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { claimScratchThreadFolder } from "../scratch.ts";
import type { Bridge } from "./bridge.ts";
import type { ScheduledTasks } from "./scheduled-tasks.ts";

/** T3's `ThreadWorkspaceError`: its `reason` is the message the dialog shows. */
export class ThreadWorkspaceError extends Error {}

/** What the dialog sends (T3's `ThreadWorkspaceDestination`). */
export type ThreadWorkspaceDestination =
	| { readonly type: "project"; readonly projectId: string }
	| { readonly type: "scratch" }
	| { readonly type: "directory"; readonly path: string }
	| { readonly type: "project-directory"; readonly path: string };

const FOLDER_TARGETS_UNSUPPORTED = "Moving a thread to a folder of its own is not supported by pi-durable-t3: a thread works in its project's folder or in No project.";

/** T3's `threadHasUnfinishedWork` (Orchestrator.ts): unfinished runs (including queued) or open requests block moving a
 * thread to another project. */
export function threadHasUnfinishedWork(records: {
	readonly runs: ReadonlyArray<{ readonly status: string }>;
	readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
}): boolean {
	return (
		records.runs.some(
			(run) => run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled" && run.status !== "interrupted" && run.status !== "rolled_back",
		) || records.runtimeRequests.some((request) => request.status === "pending")
	);
}

export class ThreadWorkspaceService {
	readonly #bridge: Bridge;
	readonly #scheduledTasks: Pick<ScheduledTasks, "moveThreadTasks">;
	/** T3's `KeyedLock`: one move per thread at a time. */
	readonly #moves = new Map<string, Promise<unknown>>();

	constructor(bridge: Bridge, scheduledTasks: Pick<ScheduledTasks, "moveThreadTasks">) {
		this.#bridge = bridge;
		this.#scheduledTasks = scheduledTasks;
	}

	moveWorkspace(input: { readonly threadId: string; readonly target: ThreadWorkspaceDestination }): Promise<{ readonly projectId: ProjectId; readonly cwd: string }> {
		const previous = this.#moves.get(input.threadId) ?? Promise.resolve();
		const move = previous.catch(() => undefined).then(() => this.#move(input));
		const settled = move.catch(() => undefined);
		this.#moves.set(input.threadId, settled);
		void settled.then(() => {
			if (this.#moves.get(input.threadId) === settled) this.#moves.delete(input.threadId);
		});
		return move;
	}

	async #move({ threadId, target }: { readonly threadId: string; readonly target: ThreadWorkspaceDestination }): Promise<{ readonly projectId: ProjectId; readonly cwd: string }> {
		const bridge = this.#bridge;
		const fail = (reason: string) => new ThreadWorkspaceError(reason);
		if (!bridge.hasThread(threadId)) throw fail("Thread is unavailable.");
		const records = (await bridge.projection(threadId)).projection;
		const thread = records.thread;
		if (thread.archivedAt !== null) throw fail("Thread is unavailable.");
		if (thread.lineage.relationshipToParent === "subagent") throw fail("This thread cannot change workspace.");
		if (threadHasUnfinishedWork(records)) throw fail("Finish or stop the thread's current work before moving it.");
		if (target.type === "directory" || target.type === "project-directory") throw fail(FOLDER_TARGETS_UNSUPPORTED);
		let projectId: string;
		if (target.type === "scratch") {
			try {
				projectId = (await bridge.ensureScratch()).projectId;
			} catch {
				throw fail("Could not open No project.");
			}
		} else projectId = target.projectId;
		const project = bridge.config.registry.list().find((candidate) => candidate.id === projectId);
		if (project === undefined) throw fail("The destination project is unavailable.");
		const env = bridge.config.env;
		const context = bridge.config.context ?? BACKGROUND_CONTEXT;
		const isDirectory = async (folder: string) => {
			const found = await env.canonicalPath(folder, context);
			const info = found.ok ? await env.fileInfo(found.value, context) : found;
			return info.ok && info.value.kind === "directory";
		};
		// T3's `folderForThread` for a thread that comes to No project; one already there keeps the folder it has.
		let worktreePath: string | null = null;
		if (bridge.isScratchProject(projectId)) {
			if (thread.projectId === projectId && thread.worktreePath !== null && (await isDirectory(thread.worktreePath))) worktreePath = thread.worktreePath;
			else {
				try {
					worktreePath = await claimScratchThreadFolder(project.cwd, threadId, thread.title, env, context);
				} catch {
					throw fail("Could not create a No project folder.");
				}
			}
		}
		const cwd = worktreePath ?? project.cwd;
		// T3's decider checks the folder the thread is to work in.
		if (!(await isDirectory(cwd))) throw fail(`The destination directory is unavailable: ${cwd}`);
		await bridge.moveThreadWorkspace({ threadId, projectId, cwd, expectedProjectId: thread.projectId });
		try {
			await this.#scheduledTasks.moveThreadTasks({ threadIds: [threadId as ThreadId], projectId: projectId as ProjectId });
		} catch {
			throw fail("The thread moved, but its scheduled tasks could not be updated. Retry the move.");
		}
		return { projectId: projectId as ProjectId, cwd };
	}
}
