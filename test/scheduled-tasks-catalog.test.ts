// A scheduled task keeps the model its new threads start on. When that model is taken out of the catalog (removed from
// the models file), T3 fails every run until someone edits the task, and an agent's task cannot be given another model
// through MCP. Here such a run starts on the project's default model and the log says so; without a default the
// catalog has, the run fails with the refusal, is logged, and makes no thread; at start, such a task is given the
// project's default for good when its provider still lists other models. The real dispatch over a bridge, with more
// faux providers standing for the models file's.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ScheduledTaskUpsertInput } from "@t3tools/contracts";
import { Bridge } from "../src/t3/bridge.ts";
import type { Logger } from "../src/t3/logging.ts";
import { ScheduledTasks, scheduledTaskDispatch } from "../src/t3/scheduled-tasks.ts";
import { bridgeConfig, makeThreads } from "./threads-harness.ts";

type Line = { readonly message: string; readonly fields?: Record<string, unknown> };

/** A bridge whose catalog has the faux model and `gateway/default`, and its scheduled tasks on a clock the test moves. */
async function host() {
	const f = await makeThreads({ projects: [{ id: "p" }, { id: "q" }] });
	// The fixture's collection, which takes providers and lets them go.
	const catalog = f.model.models as ReturnType<typeof createModels>;
	const gateway = fauxProvider({ provider: "gateway", models: [{ id: "default" }] });
	catalog.setProvider(gateway.provider);
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-sched-catalog-"));
	const warnings: Line[] = [];
	const log: Logger = { info: () => {}, warn: (message, fields) => void warnings.push({ message, ...(fields === undefined ? {} : { fields }) }) };
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry }), log, f.threads, f.model.models);
	bridge.start();
	await bridge.loaded();
	const clock = { now: new Date("2026-12-02T06:00:00.000Z") };
	const opened: ScheduledTasks[] = [];
	/** The scheduled tasks as a host start reads them. */
	const open = async () => {
		const tasks = new ScheduledTasks({ harness: f.harness, dispatch: scheduledTaskDispatch(bridge), log, now: () => new Date(clock.now) });
		opened.push(tasks);
		await tasks.load();
		return tasks;
	};
	const close = async () => {
		for (const tasks of opened) await tasks.stop();
		await bridge.close();
		await rm(scratch, { recursive: true, force: true });
	};
	const listed = `${f.model.modelRef.provider}/${f.model.modelRef.modelId}`;
	/** The scheduled tasks' own lines of the log. */
	const said = () => warnings.filter((line) => line.message.startsWith("scheduled task"));
	return { f, bridge, catalog, gateway, clock, open, close, listed, said, tasks: await open() };
}

const input = (overrides: Record<string, unknown> = {}): ScheduledTaskUpsertInput =>
	({
		title: "Morning digest",
		prompt: "Summarize the night",
		enabled: true,
		schedule: { type: "interval", everyMs: 60_000 },
		projectId: "p",
		threadId: null,
		workspaceStrategy: { type: "root" },
		modelSelection: { instanceId: "pi", model: "gateway/default" },
		runtimeMode: "full-access",
		interactionMode: "default",
		creationSource: "web",
		...overrides,
	}) as ScheduledTaskUpsertInput;

it("a run whose task names a model taken out of the catalog starts on the project's default model, and the log says so", { timeout: 30_000 }, async () => {
	const h = await host();
	try {
		// The environment's default model: the project has none of its own.
		h.bridge.config.settings.update({ defaultModelSelection: { instanceId: "pi", model: h.listed } } as never);
		const { task } = await h.tasks.upsert(input());
		// The models file loses the task's model while the host runs.
		h.catalog.deleteProvider("gateway");
		h.f.model.respond(fauxAssistantMessage("digest"));
		h.clock.now = new Date(h.clock.now.getTime() + 60_000);
		await h.tasks.tick();
		const ran = h.tasks.list().tasks.find((candidate) => candidate.id === task.id);
		expect(ran).toMatchObject({ lastRunStatus: "succeeded", lastRunError: null, runCount: 1 });
		expect(ran?.modelSelection.model, "a run leaves the task's own model as it is").toBe("gateway/default");
		const threads = await h.f.threads.list();
		expect(threads).toHaveLength(1);
		const threadId = threads[0]!.threadId;
		await h.bridge.waitFor(threadId, (projection) => (projection.runs.some((run) => run.status === "completed") ? true : undefined), 10_000);
		const { projection } = await h.bridge.projection(threadId);
		expect(projection.thread.modelSelection.model, "the thread started on the project's default").toBe(h.listed);
		expect(projection.runs.map((run) => run.modelSelection.model)).toEqual([h.listed]);
		expect(h.said()).toEqual([{ message: "scheduled task's model is not in the catalog: this run uses the project's default model", fields: { taskId: task.id, model: "gateway/default", fallback: h.listed } }]);
	} finally {
		await h.close();
	}
});

it("without a default the catalog has, the run fails with the refusal, says so in the log, and makes no thread", { timeout: 30_000 }, async () => {
	const h = await host();
	try {
		const { task } = await h.tasks.upsert(input());
		h.catalog.deleteProvider("gateway");
		h.clock.now = new Date(h.clock.now.getTime() + 60_000);
		await h.tasks.tick();
		expect(h.tasks.list().tasks.find((candidate) => candidate.id === task.id)).toMatchObject({ lastRunStatus: "failed", lastRunError: "Not in the catalog: gateway/default", runCount: 1 });
		// A default that is gone too is no default: a run by hand fails the same way.
		h.bridge.config.settings.update({ defaultModelSelection: { instanceId: "pi", model: "gateway/other" } } as never);
		const forced = await h.tasks.runNow({ id: task.id });
		expect(forced.threadId).toBeNull();
		expect(forced.task).toMatchObject({ lastRunStatus: "failed", lastRunError: "Not in the catalog: gateway/default", runCount: 2 });
		expect(await h.f.threads.list(), "neither run left a thread").toEqual([]);
		const failed = { message: "scheduled task run failed", fields: { taskId: task.id, threadId: null, error: "Not in the catalog: gateway/default" } };
		expect(h.said()).toEqual([failed, failed]);
	} finally {
		await h.close();
	}
});

it("at start, a task whose model its provider no longer lists is given the project's default model for good, and the log says so; a provider gone whole, a bound task and a project without a default leave theirs as they are", { timeout: 30_000 }, async () => {
	const h = await host();
	try {
		const fallback = { instanceId: "pi", model: h.listed, options: [{ id: "thinking", value: "low" }] };
		h.bridge.config.settings.update({ projectSettingsOverrides: { p: { defaultModelSelection: fallback } } } as never);
		h.catalog.setProvider(fauxProvider({ provider: "other", models: [{ id: "default" }] }).provider);
		const boundThread = await h.bridge.createThread({ projectId: "p" });
		const moved = (await h.tasks.upsert(input())).task;
		const providerGone = (await h.tasks.upsert(input({ title: "Other provider", modelSelection: { instanceId: "pi", model: "other/default" } }))).task;
		const bound = (await h.tasks.upsert(input({ title: "Bound", threadId: boundThread, threadMode: "continue" }))).task;
		const noDefault = (await h.tasks.upsert(input({ projectId: "q", title: "No default" }))).task;
		const listed = (await h.tasks.upsert(input({ title: "Listed", modelSelection: { instanceId: "pi", model: h.listed } }))).task;
		// While the host is off, the models file keeps its `gateway` with another model only, and loses `other` whole (as a
		// file that does not parse would); then it starts again.
		h.catalog.setProvider(fauxProvider({ provider: "gateway", models: [{ id: "flash" }] }).provider);
		h.catalog.deleteProvider("other");
		h.clock.now = new Date(h.clock.now.getTime() + 1_000);
		const restarted = await h.open();
		const byId = new Map(restarted.list().tasks.map((task) => [task.id, task]));
		expect(byId.get(moved.id)).toEqual({ ...moved, modelSelection: fallback, updatedAt: h.clock.now.toISOString() });
		expect(byId.get(providerGone.id), "a provider that lists no model may only not have loaded").toEqual(providerGone);
		expect(byId.get(bound.id), "a bound task's runs follow its thread's model").toEqual(bound);
		expect(byId.get(noDefault.id), "a project with no default model leaves the task as it is").toEqual(noDefault);
		expect(byId.get(listed.id)).toEqual(listed);
		const changed = { message: "scheduled task's model is not in the catalog: the task now has the project's default model", fields: { taskId: moved.id, model: "gateway/default", fallback: h.listed } };
		expect(h.said()).toEqual([changed]);
		// Stored so: the next start reads it and changes nothing.
		const again = await h.open();
		expect(again.list().tasks.find((task) => task.id === moved.id)?.modelSelection).toEqual(fallback);
		expect(h.said()).toEqual([changed]);
	} finally {
		await h.close();
	}
});

it("a launch refused for its selection leaves no thread behind, as T3 checks the selection before it creates the thread", { timeout: 30_000 }, async () => {
	const h = await host();
	try {
		const launch = (commandId: string, modelSelection: { model: string; options?: { id: string; value: string }[] }, threadId?: string) =>
			h.bridge.launchThread({ commandId, threadId, projectId: "p", modelSelection, initialMessage: { text: "hello" } });
		await expect(launch("l1", { model: "gateway/gone" })).rejects.toThrow("Not in the catalog: gateway/gone");
		await expect(launch("l2", { model: h.listed, options: [{ id: "thinking", value: "loud" }] })).rejects.toThrow("Unknown thinking level: loud");
		await expect(launch("l3", { model: h.listed, options: [{ id: "priority", value: "urgent" }] })).rejects.toThrow("Unknown priority: urgent");
		expect(await h.f.threads.list()).toEqual([]);
		// A replayed launch, whose thread exists, is not checked again, as T3 skips the check for a command it accepted.
		const threadId = randomUUID();
		h.gateway.setResponses([fauxAssistantMessage("hi")]);
		expect(await launch("l4", { model: "gateway/default" }, threadId)).toBe(threadId);
		await h.bridge.waitFor(threadId, (projection) => (projection.runs.some((run) => run.status === "completed") ? true : undefined), 10_000);
		h.catalog.deleteProvider("gateway");
		expect(await launch("l4", { model: "gateway/default" }, threadId)).toBe(threadId);
		expect((await h.f.threads.list()).map((thread) => thread.threadId)).toEqual([threadId]);
	} finally {
		await h.close();
	}
});
