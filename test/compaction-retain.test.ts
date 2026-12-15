// What a compaction keeps (`threads.ts`): a quarter of what the thread used, capped by the harness's share of the window
// (claw keeps 16%: 166K on a 1M window) and floored at 20K tokens. One rule for every compaction, idle or a typed
// `/compact`: a thread far below the threshold would otherwise keep the window's share and have nothing to summarize.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished } from "vitest";
import { Bridge } from "../src/t3/bridge.ts";
import { keepRecentTokens, RETAIN_FLOOR } from "../src/threads.ts";
import { bridgeConfig, conversation, createNamed, makeThreads, quietLog } from "./threads-harness.ts";

const WINDOW = 1_040_384; // the local model's window, as the catalog has it

it("keeps a quarter of what the thread used, under the window's share and above the floor", () => {
	// The thread that started this: 238K used on a 1M window kept the whole 16% (166K) and summarized only 64K.
	expect(keepRecentTokens(WINDOW, 238_000)).toBe(59_500);
	expect(keepRecentTokens(WINDOW, 500_000)).toBe(125_000);
	// At the blocking threshold a quarter of the context is more than the window's share: nothing to ask for.
	expect(keepRecentTokens(WINDOW, 832_000), "the harness's share is smaller").toBeUndefined();
	// A small thread keeps the floor, so a compaction never leaves less than pi's own 20K.
	expect(keepRecentTokens(WINDOW, 60_000)).toBe(RETAIN_FLOOR);
	expect(keepRecentTokens(200_000, 30_000), "a small window keeps its floor").toBe(RETAIN_FLOOR);
	// Nothing read yet, or no window known: no opinion.
	expect(keepRecentTokens(WINDOW, 0)).toBeUndefined();
	expect(keepRecentTokens(0, 30_000)).toBeUndefined();
});

it("a typed compaction keeps the smaller cut, and hands the harness's policy back", { timeout: 60_000 }, async () => {
	const f = await makeThreads({ projects: [{ id: "p" }], contextWindow: WINDOW });
	const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-retain-"));
	onTestFinished(() => rm(scratch, { recursive: true, force: true }));
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry }), quietLog, f.threads, f.model.models);
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	f.model.respond(fauxAssistantMessage("hello back"));
	await bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "hello", mode: "start" });
	await bridge.waitFor("t", (projection) => (projection.runs.every((run) => run.status !== "running") ? true : undefined), 15_000);

	// A typed `/compact`, as a client sends it: the same cut as the idle one, and no idle marker on its entry.
	await f.threads.compact("t", undefined, "typed");
	const entry = (await (await conversation(f.harness, thread.head)).entries({ order: "descending" }, 1, undefined, BACKGROUND_CONTEXT)).items[0];
	expect(entry?.kind).toBe("app.compact");
	expect((entry as { data: { idleCompaction?: string } }).data.idleCompaction).toBeUndefined();
	expect(f.infos.some((line) => line.message.startsWith("a compaction keeps a quarter"))).toBe(true);

	// The conversation is handed back to the harness's policy once the task ends, not left on this compaction's number.
	const conv = await conversation(f.harness, thread.head);
	let compaction = (await conv.agent(BACKGROUND_CONTEXT)).compaction;
	for (let tries = 0; compaction !== undefined && tries < 400; tries++) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		compaction = (await conv.agent(BACKGROUND_CONTEXT)).compaction;
	}
	expect(compaction).toBeUndefined();
});
