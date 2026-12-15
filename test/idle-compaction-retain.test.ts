// What an idle compaction keeps (`threads.ts`): a quarter of what the thread used, capped by the window's share claw's
// harness keeps (16%) and floored at 20K tokens, so a thread far below the threshold still has something to summarize.
// Blocking compactions, near the threshold, keep the harness's share: the cap binds and nothing is asked for.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished } from "vitest";
import { Bridge } from "../src/t3/bridge.ts";
import { idleKeepRecentTokens, RETAIN_FLOOR } from "../src/threads.ts";
import { bridgeConfig, conversation, createNamed, makeThreads, quietLog } from "./threads-harness.ts";

const WINDOW = 1_040_384; // the local model's window, as the catalog has it

it("keeps a quarter of what the thread used, under the window's share and above the floor", () => {
	// The thread that started this: 238K used on a 1M window kept the whole 16% (166K) and summarized only 64K.
	expect(idleKeepRecentTokens(WINDOW, 238_000)).toBe(59_500);
	expect(idleKeepRecentTokens(WINDOW, 500_000)).toBe(125_000);
	// At the blocking threshold a quarter of the context is more than the window's share: nothing to ask for.
	expect(idleKeepRecentTokens(WINDOW, 832_000), "the harness's share is smaller").toBeUndefined();
	// A small thread keeps the floor, so a compaction never leaves less than pi's own 20K.
	expect(idleKeepRecentTokens(WINDOW, 60_000)).toBe(RETAIN_FLOOR);
	expect(idleKeepRecentTokens(200_000, 30_000), "a small window keeps its floor").toBe(RETAIN_FLOOR);
	// Nothing read yet, or no window known: no opinion.
	expect(idleKeepRecentTokens(WINDOW, 0)).toBeUndefined();
	expect(idleKeepRecentTokens(0, 30_000)).toBeUndefined();
});

it("an idle compaction asks the conversation for the smaller cut, then hands the harness's policy back", { timeout: 60_000 }, async () => {
	const f = await makeThreads({ projects: [{ id: "p" }], contextWindow: WINDOW });
	const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-idle-retain-"));
	onTestFinished(() => rm(scratch, { recursive: true, force: true }));
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry }), quietLog, f.threads, f.model.models);
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	f.model.respond(fauxAssistantMessage("hello back"));
	await bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "hello", mode: "start" });
	await bridge.waitFor("t", (projection) => (projection.runs.every((run) => run.status !== "running") ? true : undefined), 15_000);

	// The idle path, as the scheduler starts it: a small thread asks for the floor rather than the window's share.
	await f.threads.compact("t", undefined, undefined, true);
	const asked = f.infos.find((line) => line.message.startsWith("an idle compaction keeps a quarter"));
	expect(asked?.fields, "it kept the floor, under the window's share").toMatchObject({ window: WINDOW, kept: RETAIN_FLOOR });
	// And the conversation is back on the harness's own policy, not stuck on this compaction's number (cleared once the
	// task ends, in the background).
	const conv = await conversation(f.harness, thread.head);
	let compaction = (await conv.agent(BACKGROUND_CONTEXT)).compaction;
	for (let tries = 0; compaction !== undefined && tries < 400; tries++) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		compaction = (await conv.agent(BACKGROUND_CONTEXT)).compaction;
	}
	expect(compaction).toBeUndefined();
});
