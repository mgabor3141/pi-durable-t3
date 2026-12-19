// Automations: durable deterministic codemode/bash steps whose JSON result decides whether to wake a model thread.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished } from "vitest";
import { Bridge } from "../src/t3/bridge.ts";
import { bridgeConfig, makeThreads, quietLog } from "./threads-harness.ts";

type TestAutomation = {
	readonly name: string;
	readonly version?: number;
	readonly enabled?: boolean;
	readonly project?: string;
	readonly start?: string;
	readonly triggers?: readonly Record<string, unknown>[];
	readonly steps: readonly ({ readonly name: string; readonly tool: "codemode" | "bash"; readonly source?: string; readonly command?: string; readonly file?: string; readonly timeoutMs?: number; readonly retries?: number; readonly retryDelayMs?: number | string })[];
};

async function setup(timeoutMs = 5_000) {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const dir = await mkdtemp(join(tmpdir(), "pi-durable-t3-automations-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const workflowsDir = join(dir, "workflows");
	await mkdir(workflowsDir, { recursive: true });
	const scratch = join(dir, "state");
	await mkdir(scratch, { recursive: true });
	const bridge = new Bridge(
		bridgeConfig({ stateDir: scratch, registry: f.registry, workflowsDir, automationPollMs: 15 }),
		quietLog,
		f.threads,
		f.model.models,
	);
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	f.tools.install(bridge.automations.extension());
	f.harness.resume();
	const add = async (automation: TestAutomation, files: Record<string, string> = {}) => {
		const folder = join(workflowsDir, automation.name);
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, "automation.json"), JSON.stringify(automation, null, 2));
		for (const [name, content] of Object.entries(files)) await writeFile(join(folder, name), content);
	};
	const waitForRun = async (runId: string, done: (run: Awaited<ReturnType<Bridge["automations"]["show"]>>) => boolean) => {
		const deadline = Date.now() + timeoutMs;
		let last: unknown;
		while (Date.now() < deadline) {
			try {
				const run = await bridge.automations.show(runId);
				last = run;
				if (done(run)) return run;
			} catch (error) {
				last = error;
				// the run record lands in the same commit as the task; brief polling is fine in tests
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`run ${runId} did not settle within ${timeoutMs}ms: ${JSON.stringify(last)}`);
	};
	return { f, bridge, dir, workflowsDir, add, waitForRun };
}

it("runs deterministic codemode steps; only an explicit wake spends a model call, and the awaited answer feeds the next step", { timeout: 60_000 }, async () => {
	const { f, bridge, add, waitForRun } = await setup(10_000);
	await add(
		{
			name: "check",
			project: "p",
			steps: [
				{ name: "check", tool: "codemode", file: "check.js" },
				{
					name: "finish",
					tool: "codemode",
					source:
						"return { answer: model ? model.answer : null, modelStatus: model ? model.status : null, count: state.count, previousCount: previous && previous.state ? previous.state.count : null };",
				},
			],
		},
		{
			"check.js":
				"const n = input && typeof input.n === 'number' ? input.n : 0;\n" +
				"const count = state && typeof state.count === 'number' ? state.count : 0;\n" +
				"const next = { count: count + n };\n" +
				"if (n > 0) return { state: next, wake: { project: 'p', model: 'faux/faux-1', title: 'Auto check', prompt: 'Do work for ' + n, await: true }, next: 'finish' };\n" +
				"return { state: next, skip: 'nothing to wake' };",
		},
	);
	f.model.respond(fauxAssistantMessage("done from the model"));

	const run = await bridge.automations.run("check", { n: 1 });
	const finished = await waitForRun(run.runId, (candidate) => candidate.status === "completed");
	expect(finished.output).toMatchObject({ answer: "done from the model", modelStatus: "completed", count: 1, previousCount: 1 });
	expect(finished.steps.map((step) => (step as { name: string }).name)).toEqual(["check", "finish"]);
	expect(finished.threadId, "the wake thread is recorded").toEqual(expect.any(String));
	expect((await bridge.projection(finished.threadId!)).projection.messages.some((message) => message.role === "assistant" && message.text === "done from the model")).toBe(true);

	// A run whose result skips wakes nothing; the state it wrote is still durable.
	const skipped = await bridge.automations.run("check", { n: 0 });
	const skippedDone = await waitForRun(skipped.runId, (candidate) => candidate.status === "skipped");
	expect(skippedDone.output).toMatchObject({ state: { count: 1 }, skip: "nothing to wake" });
	expect(finished.taskId).not.toBe(skippedDone.taskId);
});

it("a bash step's JSON result can wait for a signal, and the next step sees the delivered value", { timeout: 60_000 }, async () => {
	const { bridge, add, waitForRun } = await setup(10_000);
	await add({
		name: "mail-check",
		steps: [
			{ name: "check", tool: "bash", command: "printf '%s\\n' '{\"wait\":{\"signal\":\"mail\"},\"next\":\"report\"}'" },
			{ name: "report", tool: "codemode", source: "return { got: wait.value, status: wait.status, previousHadSignal: previous.wait.signal };" },
		],
	});
	const run = await bridge.automations.run("mail-check");
	const waiting = await waitForRun(run.runId, (candidate) => candidate.status === "waiting" && candidate.waiting !== null);
	expect(waiting.waiting).toMatchObject({ type: "wait", name: "mail" });
	const delivered = await bridge.automations.signal(run.runId, "mail", { inbox: 3 });
	expect(delivered.status).toBe("delivered");
	const done = await waitForRun(run.runId, (candidate) => candidate.status === "completed");
	expect(done.output).toMatchObject({ got: { inbox: 3 }, status: "signal", previousHadSignal: "mail" });
});

it("a wait timeout wakes the run without a signal and passes the timeout outcome to the next step", { timeout: 60_000 }, async () => {
	const { bridge, add, waitForRun } = await setup(10_000);
	await add({
		name: "short-wait",
		steps: [
			{ name: "wait", tool: "codemode", source: "return { wait: { timeout: '80ms' }, next: 'after' };" },
			{ name: "after", tool: "codemode", source: "return { waitStatus: wait.status };" },
		],
	});
	const run = await bridge.automations.run("short-wait");
	const done = await waitForRun(run.runId, (candidate) => candidate.status === "completed");
	expect(done.output).toMatchObject({ waitStatus: "timed_out" });
});

it("a failed step retries after its delay, and the run records the failed attempt before succeeding", { timeout: 60_000 }, async () => {
	const { bridge, dir, add, waitForRun } = await setup(10_000);
	const marker = join(dir, "attempted");
	await add({
		name: "retried",
		steps: [
			{
				name: "flaky",
				tool: "bash",
				retries: 1,
				retryDelayMs: "20ms",
				command: `if [ ! -f ${marker} ]; then touch ${marker}; exit 1; fi; printf '%s\\n' '{\"skip\":\"second attempt\"}'`,
			},
		],
	});
	const run = await bridge.automations.run("retried");
	const done = await waitForRun(run.runId, (candidate) => candidate.status === "skipped");
	const steps = done.steps as { status: string; retrying?: boolean; name: string }[];
	expect(steps.map((step) => [step.name, step.status, step.retrying ?? false])).toEqual([["flaky", "failed", true], ["flaky", "completed", false]]);
});

it("cancelling a run aborts its durable task and leaves the run cancelled", { timeout: 60_000 }, async () => {
	const { bridge, add, waitForRun } = await setup(10_000);
	await add({
		name: "held",
		steps: [{ name: "wait", tool: "codemode", source: "return { wait: { signal: 'never', timeout: '1 day' }, next: 'after' };" }, { name: "after", tool: "codemode", source: "return { skip: 'should not run' };" }],
	});
	const run = await bridge.automations.run("held");
	await waitForRun(run.runId, (candidate) => candidate.status === "waiting" && candidate.waiting !== null);
	const cancelled = await bridge.automations.cancel(run.runId);
	expect(cancelled.status).toBe("aborted");
	expect((await bridge.automations.show(run.runId)).status).toBe("aborted");
});

it("schedule triggers start durable runs from the workflows folder; webhook hooks authenticate and deduplicate", { timeout: 60_000 }, async () => {
	const { bridge, add, waitForRun } = await setup(10_000);
	await add({
		name: "scheduled",
		triggers: [{ type: "every", every: "60ms" }],
		steps: [{ name: "check", tool: "codemode", source: "return { state: { triggerType: trigger.type, scheduledAt: trigger.payload.scheduledAt }, skip: 'scheduled tick ran' };" }],
	});
	const deadline = Date.now() + 5_000;
	let scheduled: Awaited<ReturnType<Bridge["automations"]["listRuns"]>>[number] | undefined;
	while (Date.now() < deadline && scheduled === undefined) {
		scheduled = (await bridge.automations.listRuns(50)).find((run) => run.automation === "scheduled");
		if (scheduled === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
	}
	expect(scheduled, "the interval trigger started one run").toBeDefined();
	await waitForRun(scheduled!.runId, (candidate) => candidate.status === "skipped");
	expect(((await bridge.automations.show(scheduled!.runId)).output as { state: { triggerType: string } }).state.triggerType).toBe("every");

	await add({
		name: "hooked",
		enabled: true,
		triggers: [{ type: "webhook", name: "incoming", secret: "s3cret" }],
		steps: [
			{ name: "echo", tool: "codemode", source: "return { state: { delivered: input.body, hook: input.path }, next: 'done' };" },
			{ name: "done", tool: "codemode", source: "return { skip: 'webhook handled', body: state.delivered };" },
		],
	});
	const [hook] = await bridge.automations.hooks("hooked");
	expect(hook).toBeDefined();
	const token = hook!.path.split("/").at(-1)!;
	const body = Buffer.from('{"hello":"world"}');
	const signature = (await import("node:crypto")).createHmac("sha256", "s3cret").update(body).digest("hex");
	const request = {
		automation: "hooked",
		hook: "incoming",
		token,
		method: "POST",
		path: "/api/automation-hooks/hooked/incoming",
		query: "",
		headers: { "x-hub-signature-256": `sha256=${signature}`, "x-github-delivery": "delivery-1" },
		body,
		bodyText: body.toString(),
	};
	const accepted = await bridge.automations.triggerWebhook(request);
	expect(accepted).toMatchObject({ _tag: "accepted", outcome: "accepted" });
	const duplicate = await bridge.automations.triggerWebhook(request);
	expect(duplicate).toMatchObject({ _tag: "accepted", outcome: "duplicate" });
	expect(await bridge.automations.triggerWebhook({ ...request, token: "wrong" })).toEqual({ _tag: "not_found" });
	expect(await bridge.automations.triggerWebhook({ ...request, headers: { "x-github-delivery": "delivery-2", "x-hub-signature-256": "sha256=0000" } })).toEqual({ _tag: "rejected_signature" });
	const runs = (await bridge.automations.listRuns(50)).filter((run) => run.automation === "hooked");
	expect(runs).toHaveLength(1);
	const done = await waitForRun(runs[0]!.runId, (candidate) => candidate.status === "skipped");
	expect(done.output).toMatchObject({ body: '{"hello":"world"}', skip: "webhook handled" });
});
