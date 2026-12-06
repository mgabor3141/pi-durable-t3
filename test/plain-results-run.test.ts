// Plain results in a running thread (`T3Attachment.plainResults`), with pi-durable's own `bash`: what the model is given
// for a command that fails, prints nothing, takes too long or prints too much; who a call says stopped it, which is
// all the model is told of a stop; and what T3's command row shows of it all (the exit code in its own field, the
// machine a command ran on).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, type Extension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { expect, it, onTestFinished } from "vitest";
import { abortable } from "../src/t3/abortable.ts";
import { Bridge } from "../src/t3/bridge.ts";
import { dispatchCommand } from "../src/t3/dispatch.ts";
import { object } from "../src/t3/schema.ts";
import { bridgeConfig, conversation, createNamed, idle, makeThreads, quietLog } from "./threads-harness.ts";

type Item = { type: string; status: string; input?: unknown; output?: string; exitCode?: number; outputIndicatesFailure?: boolean; message?: string; toolName?: string };
type Stored = { readonly text: string; readonly isError: boolean; readonly details: unknown };

async function setup(options: { readonly extensions?: readonly Extension[]; readonly tokensPerSecond?: number } = {}) {
	const f = await makeThreads({ projects: [{ id: "p" }], coding: true, sequential: true, extensions: options.extensions ?? [], ...(options.tokensPerSecond === undefined ? {} : { tokensPerSecond: options.tokensPerSecond }) });
	const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
	const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-plain-"));
	onTestFinished(() => rm(scratch, { recursive: true, force: true }));
	const bridge = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry }), quietLog, f.threads, f.model.models);
	bridge.start();
	onTestFinished(() => bridge.close());
	await bridge.loaded();
	// Last, as an integrator installs it: after every extension that changes a result.
	f.tools.install(bridge.plainResults(f.tools));
	let sent = 0;
	const send = async (text: string, mode: "start" | "queue" | "restart" | "steer" = "start") => {
		const n = ++sent;
		await bridge.sendMessage({ threadId: "t", commandId: `c${n}`, messageId: `m${n}`, text, mode });
	};
	// The thread's head as it is now: an undo moves it.
	const head = async () => (await f.threads.thread("t"))!.head;
	const messages = async (): Promise<readonly Message[]> => (await (await conversation(f.harness, await head())).context(BACKGROUND_CONTEXT)).messages;
	/** The tool results as the model is given them: each one's text, its items joined by a mark. */
	const results = async (): Promise<Stored[]> =>
		(await messages()).flatMap((message) =>
			message.role === "toolResult" ? [{ text: message.content.map((block) => (block.type === "text" ? block.text : `<${block.type}>`)).join("⸻"), isError: message.isError === true, details: message.details }] : [],
		);
	/** The user's messages as the model is given them: each one's blocks. */
	const said = async () => (await messages()).flatMap((message) => (message.role === "user" ? [typeof message.content === "string" ? [message.content] : message.content.map((block) => (block.type === "text" ? block.text : `<${block.type}>`))] : []));
	const items = async () => (await bridge.projection("t")).projection.turnItems as unknown as Item[];
	const statuses = async (wanted: readonly string[]) => {
		const found = await bridge.waitFor("t", (projection) => (JSON.stringify(projection.runs.map((run) => run.status)) === JSON.stringify(wanted) ? true : undefined), 15_000);
		if (found !== true) throw new Error(`the thread never showed ${wanted.join(", ")}: ${JSON.stringify((await bridge.projection("t")).projection.runs.map((run) => run.status))}`);
	};
	/** Until the command's row shows `text` in its output while it runs. */
	const printed = async (text: string) => {
		const found = await bridge.waitFor("t", (projection) => ((projection.turnItems as unknown as Item[]).some((item) => item.status === "running" && String(item.output ?? "").includes(text)) ? true : undefined), 15_000);
		if (found !== true) throw new Error(`no running row printed ${text}`);
	};
	/** The host restarted: another bridge over the same threads, which remembers nothing of the first. */
	const reopened = async () => {
		await bridge.close();
		const next = new Bridge(bridgeConfig({ stateDir: scratch, registry: f.registry }), quietLog, f.threads, f.model.models);
		next.start();
		onTestFinished(() => next.close());
		await next.loaded();
		f.tools.install(next.plainResults(f.tools));
		return next;
	};
	return { f, thread, bridge, send, results, said, items, statuses, printed, reopened, settled: async () => idle(f.harness, await head()) };
}

const calls = (...list: [id: string, name: string, args: Record<string, string | number>][]) => fauxAssistantMessage(list.map(([id, name, args]) => fauxToolCall(name, args, { id })), { stopReason: "toolUse" });

it("a command's result reads as pi coding agent writes it, and T3 shows the exit code and the machine itself", { timeout: 90_000 }, async () => {
	// A tool that gives a long text whole, as an integrator's `read` may: the hook cuts it at the tool's bound.
	const dump = defineTool({ name: "dump", description: "a long text", parameters: object({}), execute: async () => ({ output: [{ type: "text" as const, text: `${Array.from({ length: 5000 }, (_, index) => `line ${index + 1}`).join("\n")}\n` }] }) });
	const { f, send, results, items, settled } = await setup({ extensions: [defineExtension({ name: "dump", tools: [dump] })] });
	await writeFile(join(f.projects[0]!.cwd, "big.txt"), `${Array.from({ length: 5000 }, (_, index) => `line ${index + 1}`).join("\n")}\n`);
	f.model.respond(
		calls(
			["ok", "bash", { command: "echo hello" }],
			["silent", "bash", { command: "true" }],
			["fails", "bash", { command: "echo before; echo problem >&2; exit 3" }],
			["slow", "bash", { command: "echo started; sleep 5; echo done", timeout: 1 }],
			["long", "bash", { command: "seq 1 60000", machine: "bespin" }],
			["wrong", "bash", {}],
			["whole", "dump", {}],
			["file", "read", { path: "big.txt" }],
		),
		fauxAssistantMessage("done"),
	);
	await send("go");
	await settled();
	const stored = await results();
	// A text its tool gave whole keeps its start, as pi-durable would keep it, with what there was.
	expect(stored[6]!.text.startsWith("line 1\nline 2\n")).toBe(true);
	expect(stored[6]!.text.endsWith("\nline 1998\n\n[Showing the first 1998 of 5000 lines.]")).toBe(true);
	// pi-durable's own `read` cut the file itself and said so: that result is its own, block and all.
	expect(stored[7]!.text).toMatch(/\nline 2000⸻<harness>\n\[info\] Showing lines 1-2000 of \d+\. Use offset=2001 to continue\.\n<\/harness>$/u);
	stored.splice(6, 2);
	expect(stored.map((result) => result.text).join("\n")).not.toContain("<harness>");
	expect(stored[0]).toMatchObject({ text: "hello\n", isError: false });
	expect(stored[1]).toMatchObject({ text: "(no output)", isError: false });
	expect(stored[2]).toMatchObject({ text: "before\nproblem\n\nCommand exited with code 3", isError: true, details: { plainResultNotes: [{ code: "exit_code" }] } });
	expect(stored[3]).toMatchObject({ text: "started\n\nCommand timed out after 1 seconds", isError: true });
	// The last lines of a long output, with where the rest is: on the machine the command named.
	expect(stored[4]!.text).toMatch(/\n59999\n60000\n\n\[Showing the last \d+ lines\. Full output on bespin: \S+pi-output-\S+\.log\]$/u);
	expect(stored[4]!.text.split("\n").length, "within pi-durable's bound of 2000 lines").toBeLessThanOrEqual(2000);
	expect(stored[5]).toMatchObject({ text: 'Validation failed for tool "bash":\n  - command: missing\n\nReceived arguments:\n{}', isError: true });

	const rows = (await items()).filter((item) => item.type === "command_execution");
	expect(rows.map((row) => [row.input, row.status, row.exitCode, row.outputIndicatesFailure])).toEqual([
		["echo hello", "completed", 0, undefined],
		["true", "completed", 0, undefined],
		["echo before; echo problem >&2; exit 3", "failed", 3, undefined],
		["echo started; sleep 5; echo done", "failed", undefined, true],
		["# on bespin\nseq 1 60000", "completed", 0, undefined],
	]);
	// T3 writes "exit 3" under the output itself: the line that says it is not there twice.
	expect(rows[2]!.output).toBe("before\nproblem");
	expect(rows[1]!.output).toBe("(no output)");
	expect(rows[3]!.output).toBe("started\n\nCommand timed out after 1 seconds");
});

it("a call a Stop cut off says the user stopped it; the next message is a new turn, and the model gets it as it was sent", { timeout: 90_000 }, async () => {
	const { f, bridge, send, results, said, items, statuses, printed, settled } = await setup();
	f.model.respond(calls(["first", "bash", { command: "echo started; sleep 30; echo done" }], ["second", "bash", { command: "echo never" }]), fauxAssistantMessage("I see"));
	await send("go");
	await printed("started");
	// T3's Stop button: a client's command.
	await dispatchCommand(bridge, { type: "run.interrupt", commandId: "stop-1", threadId: "t" } as never, { createdBy: "user", creationSource: "web" }, quietLog);
	await statuses(["interrupted"]);
	const stored = await results();
	expect(stored[0]).toMatchObject({ text: "started\n\nCommand interrupted by the user; it may have partially run", isError: true, details: { plainResultNotes: [{ code: "aborted" }] } });
	// The call that had not started gets its result from the run, not from a tool's task: pi-durable's own words.
	expect(stored[1]!.text).toBe("<harness>\n[error] Tool bash was aborted\n</harness>");
	expect((await items()).filter((item) => item.type === "command_execution").map((item) => item.status)).toEqual(["interrupted", "interrupted"]);

	// As T3 sends a message by default: a steer, which starts a turn when nothing runs.
	await send("what happened?", "steer");
	await settled();
	// A new run, not a steer of the stopped one: the bridge still finds the call the Stop cut off.
	await statuses(["interrupted", "completed"]);
	expect((await said()).at(-1), "nothing is said of the stop but what the calls it cut off say").toEqual(["what happened?"]);
	const projection = (await bridge.projection("t")).projection;
	expect(projection.messages.filter((message) => message.role === "user").map((message) => message.text)).toEqual(["go", "what happened?"]);
});

it("another agent's stop says so, with its reason, in the call it cut off; the next message is as it was sent", { timeout: 90_000 }, async () => {
	const slow = defineTool({ name: "slow", description: "works for a while", parameters: object({}), execute: () => new Promise<{ output: { type: "text"; text: string }[] }>((resolve) => setTimeout(() => resolve({ output: [{ type: "text", text: "finished" }] }), 3_000)) });
	const { f, bridge, send, results, said, statuses, settled } = await setup({ extensions: [defineExtension({ name: "slow", tools: [slow] })] });
	f.model.respond(calls(["one", "slow", {}]), fauxAssistantMessage("ok"));
	await send("go");
	await bridge.waitFor("t", (projection) => ((projection.turnItems as unknown as Item[]).some((item) => item.toolName === "slow" && item.status === "running") ? true : undefined), 10_000);
	// As an agent's tools stop a thread (`t3_thread_interrupt`, `thread_cancel`), with the reason it gave (the banner:
	// stop.test.ts).
	await bridge.interrupt("t", { by: "agent", reason: "the plan changed" });
	await statuses(["interrupted"]);
	expect((await results())[0]!.text).toBe("Interrupted by another agent (the plan changed); it may have partially run");
	await send("go on");
	await settled();
	expect((await said()).at(-1)).toEqual(["go on"]);
});

it("a message that restarts the run says who stopped it in the call it cuts off, and reaches the model as it was sent", { timeout: 90_000 }, async () => {
	const { f, bridge, send, results, said, statuses, printed, settled } = await setup();
	f.model.respond(calls(["first", "bash", { command: "echo started; sleep 30" }]), fauxAssistantMessage("doing that instead"));
	await send("go");
	await printed("started");
	await send("no, do this instead", "restart");
	await settled();
	await statuses(["interrupted", "completed"]);
	expect((await results())[0]!.text).toBe("started\n\nCommand interrupted by the user; it may have partially run");
	expect((await said()).at(-1)).toEqual(["no, do this instead"]);

	// An agent's message that restarts the run: its call says so of the agent, and the model gets T3's line of who sent it.
	f.model.respond(calls(["second", "bash", { command: "echo started; sleep 30" }]), fauxAssistantMessage("as the agent asked"));
	await send("go again");
	await printed("started");
	await bridge.sendMessage({ threadId: "t", commandId: "agent-1", messageId: "agent-1", text: "stop, the plan changed", mode: "restart", provenance: { createdBy: "agent", creationSource: "mcp" } });
	await settled();
	expect((await results()).at(-1)!.text).toBe("started\n\nCommand interrupted by another agent; it may have partially run");
	expect((await said()).at(-1)).toEqual(["stop, the plan changed", "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]"]);
});

it("a message that restarts a run which had answered leaves that run completed: it was kept from nothing", { timeout: 90_000 }, async () => {
	// A run that has answered is still busy while its `afterRun` hooks run (the bridge's own queued commands have one; a
	// queued `/compact` holds a run there for as long as it takes); a restart's message sent then ends that run.
	let entered!: () => void;
	const finishing = new Promise<void>((resolve) => (entered = resolve));
	let release!: () => void;
	const released = new Promise<void>((resolve) => (release = resolve));
	let held = false;
	const slowEnd = defineExtension({
		name: "slow-end",
		hooks: [
			hook(GenerationTask, {
				afterRun: async () => {
					if (held) return undefined;
					held = true;
					entered();
					await Promise.race([released, new Promise((resolve) => setTimeout(resolve, 5_000))]);
					return undefined;
				},
			}),
		],
	});
	const { f, send, said, statuses, settled } = await setup({ extensions: [slowEnd] });
	f.model.respond(fauxAssistantMessage("the whole answer"), fauxAssistantMessage("on to the next"));
	await send("go");
	await finishing;
	await send("next thing", "restart");
	release();
	await settled();
	await statuses(["completed", "completed"]);
	expect(await said()).toEqual([["go"], ["next thing"]]);
});

it("a Stop while the model writes leaves nothing of its unfinished answer in the context; a Resume and the next message say nothing of it", { timeout: 90_000 }, async () => {
	const { f, bridge, send, said, statuses, settled } = await setup({ tokensPerSecond: 8 });
	const seen: string[] = [];
	const answer = (text: string) => (request: { messages: readonly unknown[] }) => {
		seen.push(JSON.stringify(request.messages));
		return fauxAssistantMessage(text);
	};
	f.model.respond(fauxAssistantMessage("First I will look at the logs, then at the unit file, and after that I will restart the service and see that it came up."), answer("ok"));
	await send("go");
	await bridge.waitFor("t", (projection) => (projection.runs.some((run) => run.status === "running") && (projection.turnItems as unknown as { type: string; text?: string }[]).some((item) => item.type === "assistant_message" && (item.text ?? "").length > 5) ? true : undefined), 15_000);
	await bridge.interrupt("t");
	await statuses(["interrupted"]);

	// Resume: the stopped turn goes on, and nothing says it was stopped, then or with the message after it.
	await send("/continue");
	await settled();
	await statuses(["completed"]);
	expect(seen).toHaveLength(1);
	expect(seen[0]).not.toContain("First I will look at the logs");
	f.model.respond(fauxAssistantMessage("you are welcome"));
	await send("thanks");
	await settled();
	expect((await said()).at(-1)).toEqual(["thanks"]);

	// Stopped again while it writes, then a message: it is all the model gets.
	f.model.respond(fauxAssistantMessage("Second, a long answer that will not be finished because it is stopped before its end comes."), answer("I was stopped"));
	await send("again");
	await bridge.waitFor("t", (projection) => (projection.runs.at(-1)?.status === "running" && (projection.turnItems as unknown as { type: string; text?: string }[]).filter((item) => item.type === "assistant_message").length >= 3 ? true : undefined), 15_000);
	await bridge.interrupt("t");
	await statuses(["completed", "completed", "interrupted"]);
	await send("what happened?");
	await settled();
	expect((await said()).at(-1)).toEqual(["what happened?"]);
	// What the model is sent: its unfinished answer is not there.
	expect(seen[1]).not.toContain("Second, a long answer");
	expect(seen[1]).not.toContain("stopped your previous turn");
});

it("a stopped command that had printed more than is shown says so, and counts only what it shows", { timeout: 90_000 }, async () => {
	const { f, bridge, send, results, statuses, printed } = await setup();
	f.model.respond(calls(["loud", "bash", { command: "seq 1 100000; echo started; sleep 30" }]));
	await send("go");
	await printed("started");
	await bridge.interrupt("t");
	await statuses(["interrupted"]);
	const stored = (await results())[0]!.text;
	expect(stored).toMatch(/\n100000\nstarted\n\n\[Showing the last \d+ lines; earlier output is not shown\.\]\n\nCommand interrupted by the user; it may have partially run$/u);
	expect(stored).not.toMatch(/ of \d+ lines/u);
	expect(stored).not.toContain("<harness>");
	const count = Number(/Showing the last (\d+) lines/u.exec(stored)![1]);
	expect(stored.split("\n\n[Showing")[0]!.split("\n")).toHaveLength(count);

	// Dropped by its bytes, with room left for the lines: nothing more is cut, and it is still said (the call's own
	// record of what it dropped is all that tells).
	f.model.respond(calls(["wide", "bash", { command: "for i in $(seq 1 200); do printf '%0500d\\n' $i; done; echo started; sleep 30" }]));
	await send("again");
	await printed("started");
	await bridge.interrupt("t");
	await statuses(["interrupted", "interrupted"]);
	const wide = (await results()).at(-1)!.text;
	expect(wide).toMatch(/0200\nstarted\n\n\[Showing the last \d+ lines; earlier output is not shown\.\]\n\nCommand interrupted by the user; it may have partially run$/u);
	expect(wide.startsWith(`${"0".repeat(497)}001\n`), "its first lines went").toBe(false);
});

it("a call stopped by nobody this host knows of says only that it was interrupted, whoever stopped an earlier run", { timeout: 90_000 }, async () => {
	const { f, thread, bridge, send, results, statuses, printed, settled } = await setup();
	f.model.respond(calls(["first", "bash", { command: "echo started; sleep 30" }]));
	await send("go");
	await printed("started");
	await bridge.interrupt("t", { by: "agent", reason: "the plan changed" });
	await statuses(["interrupted"]);
	f.model.respond(fauxAssistantMessage("ok"), calls(["second", "bash", { command: "echo started; sleep 30" }]));
	await send("next");
	await settled();
	// Another run has been since: who stopped the first is not who stopped the next.
	await send("again");
	await printed("started");
	// Stopped past the bridge, as pi-durable ends a conversation's work for reasons of its own.
	await (await conversation(f.harness, thread.head)).abort(BACKGROUND_CONTEXT);
	await statuses(["interrupted", "completed", "interrupted"]);
	expect((await results()).at(-1)!.text).toBe("started\n\nCommand interrupted; it may have partially run");
});

it("a script a Stop cut off says so, with the calls it had made", { timeout: 90_000 }, async () => {
	const echo = defineTool({ name: "echo", description: "answers", parameters: object({}), execute: async () => ({ output: [{ type: "text" as const, text: "echoed" }] }) });
	const slow = abortable(defineTool({ name: "slow", description: "works for a while", parameters: object({}), execute: () => new Promise<{ output: { type: "text"; text: string }[] }>((resolve) => setTimeout(() => resolve({ output: [{ type: "text", text: "finished" }] }), 30_000)) }));
	const codemode = createCodemodeExtension({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 }) }) as never;
	const { f, bridge, send, results, statuses } = await setup({ extensions: [codemode, defineExtension({ name: "tools", tools: [echo, slow] })] });
	f.model.respond(calls(["script", "codemode", { code: "console.log('before');\nawait tools.echo({});\nawait tools.slow({});" }]), fauxAssistantMessage("ok"));
	await send("go");
	// The script is at its second call.
	for (let waited = 0; ; waited += 50) {
		const live = (await f.harness.snapshot((await import("@earendil-works/pi-durable")).LiveDoc, (await f.threads.thread("t"))!.head as never, BACKGROUND_CONTEXT)) as { nestedTools?: { name: string }[] } | undefined;
		if ((live?.nestedTools ?? []).some((slot) => slot.name === "slow")) break;
		if (waited > 15_000) throw new Error("the script never reached its second call");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	await bridge.interrupt("t");
	await statuses(["interrupted"]);
	expect((await results())[0]!.text).toBe("Script interrupted by the user; it may have partially run. Tool calls made before that (they are not undone): echo (ok), slow (cancelled)");
});

it("a script whose call had its output cut says so after its result, in pi-durable 1.8.0's note (`nested_output_truncated`)", { timeout: 90_000 }, async () => {
	const lines = Array.from({ length: 3000 }, (_, index) => `line ${index + 1}`).join("\n");
	const big = defineTool({ name: "big", description: "prints a lot", parameters: object({}), execute: async () => ({ output: [{ type: "text" as const, text: lines }] }) });
	const codemode = createCodemodeExtension({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 }) }) as never;
	const { f, send, results, settled } = await setup({ extensions: [codemode, defineExtension({ name: "tools", tools: [big] })] });
	f.model.respond(calls(["script", "codemode", { code: "const out = await tools.big({});\nreturn `got ${out.split('\\n').length} lines`;" }]), fauxAssistantMessage("ok"));
	await send("go");
	await settled();
	const [result] = await results();
	// The script's own value, then the note as a line of its own, where pi-durable would write a `<harness>` block.
	expect(result!.text).toMatch(/^Script completed\nWall time [\d.]+ seconds?\nOutput:\n⸻got 2001 lines\n\n\[tools\.big: Output truncated to its beginning: 1000 lines, 9999 bytes dropped\]$/u);
	expect(result!.details).toMatchObject({ plainResultNotes: [{ severity: "warn", code: "nested_output_truncated", message: "tools.big: Output truncated to its beginning: 1000 lines, 9999 bytes dropped" }] });
});
