// Prompt processing (`T3Attachment.promptProcessing`): only an upstream prompt-progress percentage (llama.cpp
// `prompt_progress` stream chunks) shows a quiet `dynamic_tool` row ("Reading 200K tokens... 15%") in the active run.
// Starting a request or waiting without progress shows nothing; the row updates with each report and disappears once
// reading finishes, output arrives, or the request ends. Progress is kept in memory by the host.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { GenerationTask, ProviderDoc } from "@earendil-works/pi-durable";
import { expect, it, onTestFinished, vi } from "vitest";
import { Bridge } from "../src/t3/bridge.ts";
import { promptProgressOf, promptProgressOutput, promptProgressPercent, promptProgressTitle, promptProgressVisible } from "../src/t3/provider-progress.ts";
import { bridgeConfig, createNamed, gated, makeThreads, quietLog } from "./threads-harness.ts";

type ProgressStep = { readonly delay: number; readonly value: { readonly total: number; readonly cache: number; readonly processed: number; readonly time_ms: number } };
type HookHandlers = {
	beforeProviderRequest: (
		request: { model: unknown; payload: unknown },
		api: { conversationId: number; snapshot: (token: unknown, conversationId: number, context: unknown) => Promise<unknown> },
		context: unknown,
	) => Promise<{ payload: unknown } | undefined>;
};

async function setup() {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-processing-"));
	onTestFinished(() => rm(scratch, { recursive: true, force: true }));
	let progressSteps: ProgressStep[] = [];
	const raw = f.model.models as unknown as {
		streamSimple: (model: unknown, context: unknown, options?: { onProviderStreamEvent?: (event: unknown, model: unknown) => void }) => unknown;
	};
	const original = raw.streamSimple.bind(raw);
	raw.streamSimple = (model, context, options) => {
		for (const step of progressSteps) {
			const timer = setTimeout(() => {
				void options?.onProviderStreamEvent?.({ prompt_progress: step.value }, model);
			}, step.delay);
			timer.unref();
		}
		return original(model, context, options);
	};
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry }), quietLog, f.threads, f.model.models);
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	const extension = bridge.promptProcessing.extension();
	f.tools.install(extension);
	// The faux provider does not build a provider request body, so the generation hook is called here as pi-ai calls
	// `onPayload` before sending; the terminal `afterResponse` hook is pi-durable's own and fires on the answer.
	const handlers = extension.hooks!.find((installed) => installed.task === GenerationTask.definition.name)!.handlers as unknown as HookHandlers;
	const api = {
		conversationId: thread.head,
		snapshot: async (_token: unknown, _conversationId: number, _context: unknown) => f.harness.snapshot(ProviderDoc, thread.head as never, BACKGROUND_CONTEXT),
	};
	const startRequest = (request: { model: unknown; payload: unknown } = { model: {}, payload: {} }) =>
		handlers.beforeProviderRequest(request, api, BACKGROUND_CONTEXT);
	return { f, bridge, thread, startRequest, setProgress: (steps: ProgressStep[]) => { progressSteps = steps; } };
}

type Item = { id: string; type: string; title?: string; output?: string; toolName?: string; runId: string | null; status?: string; text?: string; ordinal: number };

it("shows nothing while a request waits without upstream progress, even long after the old threshold, and shows Reading progress only once it arrives", { timeout: 60_000 }, async () => {
	const { f, bridge, startRequest, setProgress } = await setup();
	setProgress([]);
	const heldQuiet = gated("quiet done");
	f.model.respond(heldQuiet.step);
	await bridge.sendMessage({ threadId: "t", commandId: "c0", messageId: "m0", text: "go quietly", mode: "start" });
	const quietRunning = (await bridge.waitFor("t", (projection) => (projection.runs.some((run) => run.status === "running") ? projection : undefined), 10_000))!;
	await startRequest();
	await new Promise((resolve) => setTimeout(resolve, 300));
	expect((quietRunning.turnItems as unknown as Item[]).some((item) => item.toolName === "prompt_processing")).toBe(false);
	const quietAfterWait = (await bridge.projection("t")).projection;
	expect((quietAfterWait.turnItems as unknown as Item[]).some((item) => item.toolName === "prompt_processing")).toBe(false);
	heldQuiet.release();
	await bridge.waitFor("t", (projection) => (projection.runs.every((run) => run.status === "completed") ? projection : undefined), 15_000);

	setProgress([
		{ delay: 80, value: { total: 200_000, cache: 0, processed: 0, time_ms: 0 } },
		{ delay: 180, value: { total: 200_000, cache: 0, processed: 30_000, time_ms: 1_200 } },
		// After the 5 s delay from the first nonzero report, so the row appears at 15% before this update.
		{ delay: 6_000, value: { total: 200_000, cache: 0, processed: 90_000, time_ms: 3_600 } },
	]);
	const held = gated("done");
	f.model.respond(held.step);
	await bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "go", mode: "start" });
	const running = (await bridge.waitFor("t", (projection) => (projection.runs.some((run) => run.status === "running") ? projection : undefined), 10_000))!;
	await startRequest();
	// Before the first progress event, after the initial 0%, and during the 5 s delay after the first nonzero report, no row.
	await new Promise((resolve) => setTimeout(resolve, 3_000));
	expect((await bridge.projection("t")).projection.turnItems as unknown as Item[]).not.toContainEqual(expect.objectContaining({ toolName: "prompt_processing" }));

	const fifteen = (await bridge.waitFor("t", (projection) => (projection.turnItems.find((item) => item.type === "dynamic_tool" && item.toolName === "prompt_processing" && item.title === "Reading 200K tokens... 15%") ? projection : undefined), 8_000))!;
	const firstRow = (fifteen.turnItems as unknown as Item[]).find((item) => item.toolName === "prompt_processing")!;
	expect(firstRow).toMatchObject({ title: "Reading 200K tokens... 15%", status: "completed" });
	expect(firstRow.output).toBe("30K of 200K tokens read · 1.2s");
	expect(firstRow.runId, "in the run whose provider request reads the prompt").toBe(running.runs.find((run) => run.status === "running")!.id);
	expect(fifteen.messages.some((message) => message.role === "assistant" && message.text === "done"), "not the model's answer").toBe(false);

	const fortyFive = (await bridge.waitFor("t", (projection) => (projection.turnItems.find((item) => item.type === "dynamic_tool" && item.toolName === "prompt_processing" && item.title === "Reading 200K tokens... 45%") ? projection : undefined), 5_000))!;
	const updatedRow = (fortyFive.turnItems as unknown as Item[]).find((item) => item.toolName === "prompt_processing")!;
	expect(updatedRow.id).toBe(firstRow.id);
	expect(updatedRow.output).toBe("90K of 200K tokens read · 3.6s");

	held.release();
	const done = (await bridge.waitFor("t", (projection) => (projection.messages.some((message) => message.role === "assistant" && message.text === "done") && projection.runs.every((run) => run.status === "completed") ? projection : undefined), 15_000))!;
	expect((done.turnItems as unknown as Item[]).some((item) => item.toolName === "prompt_processing"), "gone once output arrived").toBe(false);
});

it("keeps the reading row above pending steering and queued messages", { timeout: 60_000 }, async () => {
	const { f, bridge, startRequest, setProgress } = await setup();
	setProgress([{ delay: 20, value: { total: 200_000, cache: 0, processed: 30_000, time_ms: 1_000 } }]);
	const held = gated("done");
	f.model.respond(held.step);
	await bridge.sendMessage({ threadId: "t", commandId: "c0", messageId: "m0", text: "go", mode: "start" });
	await bridge.waitFor("t", (projection) => (projection.runs.some((run) => run.status === "running") ? projection : undefined), 10_000);
	await startRequest();
	await bridge.waitFor("t", (projection) => (projection.turnItems.some((item) => item.type === "dynamic_tool" && item.toolName === "prompt_processing") ? projection : undefined), 10_000);

	await bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "steer now", mode: "steer" });
	await bridge.sendMessage({ threadId: "t", commandId: "c2", messageId: "m2", text: "queue now", mode: "queue" });
	const after = (await bridge.waitFor("t", (projection) => {
		const items = projection.turnItems as unknown as Item[];
		const steer = items.find((item) => item.type === "user_message" && item.text === "steer now");
		const queued = projection.runs.find((run) => projection.messages.find((message) => message.id === run.userMessageId)?.text === "queue now");
		return steer !== undefined && queued !== undefined ? projection : undefined;
	}, 10_000))!;
	const items = after.turnItems as unknown as (Item & { ordinal: number })[];
	const reading = items.find((item) => item.toolName === "prompt_processing")!;
	const steer = items.find((item) => item.type === "user_message" && item.text === "steer now")!;
	expect(reading, "still shown while the request waits").toBeDefined();
	expect(reading.ordinal).toBeLessThan(steer.ordinal);
	expect(items.indexOf(reading)).toBeLessThan(items.indexOf(steer));
	const queued = after.runs.find((run) => after.messages.find((message) => message.id === run.userMessageId)?.text === "queue now")!;
	expect(queued.status).toBe("queued");
	await bridge.interrupt("t");
	held.release();
});

it("reads llama.cpp prompt_progress totals and timed percentages (cache-adjusted) and formats the progress row", () => {
	const progress = promptProgressOf({ prompt_progress: { total: 200_000, cache: 10_000, processed: 38_500, time_ms: 1_234 } });
	expect(progress?.percent).toBeCloseTo(0.15, 5);
	expect(promptProgressTitle(progress!)).toBe("Reading 200K tokens... 15%");
	expect(promptProgressOutput(progress!)).toBe("39K of 200K tokens read (10K cached) · 1.2s");
	expect(promptProgressOf({ prompt_progress: { total: 200_000, processed: 200_000, cache: 0 } })?.percent).toBe(1);
	expect(promptProgressTitle(promptProgressOf({ prompt_progress: { total: 200_000, processed: 200_000, cache: 0 } })!)).toBe("Reading 200K tokens... 99%");
	const zero = promptProgressOf({ prompt_progress: { total: 200_000, processed: 0, cache: 0 } })!;
	expect(promptProgressPercent(zero)).toBe(0);
	expect(promptProgressVisible(zero)).toBe(false);
	expect(promptProgressVisible(promptProgressOf({ prompt_progress: { total: 200_000, processed: 200_000, cache: 0 } })!)).toBe(false);
});

it("adds llama.cpp's return_progress field only for a host proven through /props, and never for ordinary providers", { timeout: 60_000 }, async () => {
	const { bridge, startRequest } = await setup();
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = String(input);
		if (url === "http://llama.test/v1/props" || url === "http://llama.test/props") return new Response(JSON.stringify({ default_generation_settings: {} }), { status: 200 });
		return new Response("no", { status: 404 });
	});
	try {
		const model = { api: "openai-completions", provider: "llama-test", id: "local", baseUrl: "http://llama.test/v1" };
		const replaced = await startRequest({ model, payload: { stream: true, model: "local" } });
		expect(replaced).toEqual({ payload: { stream: true, model: "local", return_progress: true } });

		const nonLlama = { api: "openai-completions", provider: "other-test", id: "remote", baseUrl: "http://ordinary.test/v1" };
		const notReplaced = await startRequest({ model: nonLlama, payload: { stream: true } });
		expect(notReplaced).toBeUndefined();
	} finally {
		fetchSpy.mockRestore();
		await bridge.close();
	}
});
