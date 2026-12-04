// Scheduled tasks on the wire, against the real host: `subscribe` answers a snapshot then a fresh list per change,
// `runNow` of a thread-less task launches a thread whose first user message carries `scheduledTaskId` (what T3's
// timeline renders as an automation), a second task bound to that thread queues its prompt there, and webhook triggers
// and the webhook-only calls are refused with the contract's `ScheduledTaskError`, decodable as such.
import { sleep } from "./wait.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Schema } from "effect";
import { ScheduledTaskError, ScheduledTaskListResult } from "@t3tools/contracts";
import { connectWs, exitError, exitValue, pair, postJson, waitListening } from "./ws-rpc.ts";
import { launch, type Launched, pairCode, t3Dir, seedProjects } from "./host-process-harness.ts";

const PORT = 4986;
let root: string;
let host: Launched | undefined;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-durable-t3-sched-ws-"));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "projects", "alpha");
	await mkdir(projectDir, { recursive: true });
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(root, "config.toml"), `listen = "127.0.0.1:${PORT}"\n`, "utf8");
	await mkdir(t3Dir(root), { recursive: true });
	await seedProjects(root, [{ id: "p-alpha", title: "alpha", path: projectDir }]);
	host = launch(root, PORT, {}, agentDir);
}, 30_000);

afterAll(async () => {
	host?.child.kill("SIGKILL");
	await host?.exited;
	await rm(root, { recursive: true, force: true });
}, 30_000);

type Task = { id: string; threadId: string | null; lastRunStatus: string; runCount: number; lastRunAt: string | null };

it("subscribe, runNow (launch, then queue on the thread), and a webhook task over the RPCs", async () => {
	expect(await waitListening(PORT), host?.out().slice(-2000)).toBe(true);
	const ws = await connectWs(PORT, await pair(PORT, pairCode(root)));
	try {
		const providers = exitValue(await ws.call("server.refreshProviders", {}), "server.refreshProviders") as { providers: { instanceId: string; models: { slug: string }[] }[] };
		const provider = providers.providers.find((p) => p.models.length > 0)!;
		const modelSelection = { instanceId: provider.instanceId, model: provider.models[0]!.slug };
		const base = { enabled: true, projectId: "p-alpha", workspaceStrategy: { type: "root" }, modelSelection, runtimeMode: "full-access", interactionMode: "default", creationSource: "web" };

		const stream = await ws.open("scheduledTasks.subscribe", {});
		const snapshots = () => ws.chunks(stream).flatMap((frame) => (frame as { values: unknown[] }).values) as { tasks: Task[] }[];
		const until = async (what: string, test: () => boolean) => {
			for (let i = 0; i < 200 && !test(); i++) await sleep(25);
			expect(test(), what).toBe(true);
		};
		await until("the snapshot", () => snapshots().length >= 1);
		expect(snapshots()[0]).toEqual({ tasks: [], timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });

		const created = exitValue(await ws.call("scheduledTasks.upsert", { ...base, title: "Launcher", prompt: "scheduled hello", schedule: { type: "interval", everyMs: 3_600_000 }, threadId: null }), "upsert") as { task: Task };
		await until("a fresh list after the save", () => snapshots().some((s) => s.tasks.some((t) => t.id === created.task.id)));
		Schema.decodeUnknownSync(Schema.toCodecJson(ScheduledTaskListResult))(snapshots().at(-1));

		const ran = exitValue(await ws.call("scheduledTasks.runNow", { id: created.task.id }, 30_000), "runNow") as { task: Task };
		expect(ran.task).toMatchObject({ lastRunStatus: "succeeded", runCount: 1 });
		// The launched thread: the only one in the shell snapshot.
		const shell = await ws.open("orchestration.subscribeShell", { requestCompletionMarker: true });
		let threadId = "";
		await until("the launched thread in the shell", () => {
			const snapshot = ws.chunks(shell).flatMap((frame) => (frame as { values?: { kind?: string; snapshot?: { threads?: { id: string }[] } }[] }).values ?? []).find((v) => v.kind === "snapshot");
			threadId = snapshot?.snapshot?.threads?.[0]?.id ?? "";
			return threadId !== "";
		});
		const projection = exitValue(await ws.call("orchestration.getThreadProjection", { threadId }), "getThreadProjection") as { messages: { role: string; text: string; scheduledTaskId?: string }[] };
		const first = projection.messages.find((message) => message.role === "user");
		expect(first).toMatchObject({ text: "scheduled hello", scheduledTaskId: created.task.id });

		// A second task bound to the launched thread queues its prompt there.
		const bound = exitValue(await ws.call("scheduledTasks.upsert", { ...base, title: "Follow-up", prompt: "scheduled again", schedule: { type: "fixed_time", timeOfDay: "09:00" }, threadId }), "upsert bound") as { task: Task };
		expect((exitValue(await ws.call("scheduledTasks.runNow", { id: bound.task.id }, 30_000), "runNow bound") as { task: Task }).task.lastRunStatus).toBe("succeeded");
		for (let i = 0; i < 200; i++) {
			const view = exitValue(await ws.call("orchestration.getThreadProjection", { threadId }), "projection") as { messages: { role: string; text: string; scheduledTaskId?: string }[] };
			if (view.messages.some((m) => m.text === "scheduled again")) {
				expect(view.messages.find((m) => m.text === "scheduled again")?.scheduledTaskId).toBe(bound.task.id);
				break;
			}
			if (i === 199) throw new Error(`the queued prompt never landed: ${JSON.stringify(view.messages).slice(0, 600)}`);
			await sleep(50);
		}

		// Webhooks (task-webhooks.test.ts has the rest): a webhook task is saved with its URL's path; a task that is not
		// one has no token to rotate, refused with the contract's typed error.
		const hook = exitValue(await ws.call("scheduledTasks.upsert", { ...base, title: "Hook", prompt: "p", schedule: { type: "webhook", signature: null }, threadId: null }), "upsert webhook") as { task: { id: string; webhook: { path: string; url: string | null; hasSecret: boolean } } };
		expect(hook.task.webhook).toMatchObject({ path: expect.stringMatching(/^\/api\/hooks\/[^/]+\/[\w-]{40,}$/), hasSecret: false });
		expect(exitValue(await ws.call("scheduledTasks.listWebhookDeliveries", { id: hook.task.id }), "deliveries")).toEqual({ deliveries: [] });
		const decode = Schema.decodeUnknownSync(Schema.toCodecJson(ScheduledTaskError));
		expect(decode(exitError(await ws.call("scheduledTasks.rotateWebhookToken", { id: created.task.id }), "rotate")).message).toBe("Only webhook tasks have a URL token.");
		exitValue(await ws.call("scheduledTasks.delete", { id: hook.task.id }), "delete webhook");

		// Deleting a thread deletes the tasks bound to it (T3's `scheduled-tasks.cleanup` effect); an unbound task stays.
		exitValue(await ws.call("orchestration.dispatchCommand", { type: "thread.delete", commandId: "del-bound-thread", threadId }), "thread.delete");
		await until("the bound task goes with its thread", () => !snapshots().at(-1)!.tasks.some((t) => t.id === bound.task.id));
		expect(snapshots().at(-1)!.tasks.some((t) => t.id === created.task.id)).toBe(true);

		exitValue(await ws.call("scheduledTasks.delete", { id: created.task.id }), "delete");
		await until("the delete reaches subscribers", () => !snapshots().at(-1)!.tasks.some((t) => t.id === created.task.id));
	} finally {
		ws.close();
	}
}, 90_000);

// T3's `withVisibleWebhookUrls` (ws.ts): a webhook URL starts agent runs, so a session without `orchestration:operate`
// reads the tasks without it; the owner's session still sees it.
it("a session without orchestration:operate is sent the tasks without their webhook URL", async () => {
	expect(await waitListening(PORT), host?.out().slice(-2000)).toBe(true);
	const full = await pair(PORT, pairCode(root));
	const ws = await connectWs(PORT, full);
	const minted = await postJson(PORT, "/api/auth/pairing-token", { scopes: ["orchestration:read"] }, { authorization: `Bearer ${full}` });
	const reader = await connectWs(PORT, await pair(PORT, String(minted.body["credential"])));
	try {
		const providers = exitValue(await ws.call("server.refreshProviders", {}), "server.refreshProviders") as { providers: { instanceId: string; models: { slug: string }[] }[] };
		const provider = providers.providers.find((p) => p.models.length > 0)!;
		const modelSelection = { instanceId: provider.instanceId, model: provider.models[0]!.slug };
		const hook = exitValue(
			await ws.call("scheduledTasks.upsert", { enabled: true, projectId: "p-alpha", workspaceStrategy: { type: "root" }, modelSelection, runtimeMode: "full-access", interactionMode: "default", creationSource: "web", title: "Hook", prompt: "p", schedule: { type: "webhook", signature: null }, threadId: null }),
			"upsert webhook",
		) as { task: { id: string } };
		const listed = async (client: typeof ws) => {
			const stream = await client.open("scheduledTasks.subscribe", {});
			const lists = () => client.chunks(stream).flatMap((frame) => (frame as { values?: unknown[] }).values ?? []) as { tasks: { id: string; webhook?: unknown }[] }[];
			for (let i = 0; i < 200 && lists().length === 0; i++) await sleep(25);
			return lists()[0]?.tasks.find((task) => task.id === hook.task.id);
		};
		expect((await listed(ws))?.webhook).toMatchObject({ path: expect.stringMatching(/^\/api\/hooks\//) });
		const read = await listed(reader);
		expect(read).toBeDefined();
		expect(read?.webhook).toBeUndefined();
		exitValue(await ws.call("scheduledTasks.delete", { id: hook.task.id }), "delete webhook");
	} finally {
		reader.close();
		ws.close();
	}
}, 60_000);
