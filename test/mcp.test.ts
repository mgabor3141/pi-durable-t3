// `/mcp` over HTTP, as an MCP client speaks it: sign in over OAuth (`mcp-oauth-client.ts`), initialize, list T3's
// orchestrator tools (T3's names, minus the link tools a host without links hides), call the thread tools as a client
// outside any thread, within the access the user approved, and get the contract's failure for a tool this host does
// not do. Only an MCP client's credential opens it, and that credential opens nothing else.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestratorMcpThreadListResult, OrchestratorMcpThreadReadResult } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { afterAll, expect, it } from "vitest";
import { connectWs, exitValue, pair, waitListening } from "./ws-rpc.ts";
import { launch, type Launched, pairCode, seedProjects, t3Dir } from "./host-process-harness.ts";
import { threadToolsExtension } from "../src/t3/thread-tools.ts";
import { SERVER_VERSION } from "../src/t3/http.ts";
import { REDIRECT_URI, signInMcpClient } from "./mcp-oauth-client.ts";

const PORT = 4963;
const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-mcp-"));
const launched: Launched[] = [];
afterAll(async () => {
	for (const host of launched) host.child.kill("SIGKILL");
	await Promise.allSettled(launched.map((host) => host.exited));
	const { rm } = await import("node:fs/promises");
	await rm(scratch, { recursive: true, force: true });
});

/** One JSON-RPC exchange; the answer may come as JSON or as one SSE event. */
async function rpc(token: string | undefined, session: string | undefined, body: unknown, port = PORT, headers: Record<string, string> = {}): Promise<{ status: number; session: string | undefined; message: Record<string, unknown> | undefined; headers: Headers }> {
	const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2025-06-18",
			...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
			...(session === undefined ? {} : { "mcp-session-id": session }),
			...headers,
		},
		body: JSON.stringify(body),
	});
	const text = await response.text();
	const data = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
	return { status: response.status, session: response.headers.get("mcp-session-id") ?? session, message: data ? (JSON.parse(data) as Record<string, unknown>) : undefined, headers: response.headers };
}

it("serves T3's orchestrator tools to a signed-in MCP client, within its access", async () => {
	const root = join(scratch, "host");
	const projectId = "c0ffee00-4444-4444-8444-444444444444";
	await mkdir(join(root, "projects", "m"), { recursive: true });
	await mkdir(t3Dir(root), { recursive: true });
	await writeFile(join(root, "config.toml"), `listen = "127.0.0.1:${PORT}"\n`, "utf8");
	await seedProjects(root, [{ id: projectId, title: "M", path: join(root, "projects", "m") }]);
	const host = launch(root, PORT, {}, join(scratch, "agent"));
	launched.push(host);
	expect(await waitListening(PORT), `the host booted: ${host.out()}`).toBe(true);
	const token = await pair(PORT, pairCode(root));
	const ws = await connectWs(PORT, token);
	const providers = exitValue(await ws.call("server.refreshProviders", {}), "providers") as { providers: { instanceId: string; models: { slug: string }[] }[] };
	const model = providers.providers.find((entry) => entry.models.length > 0)!;
	for (const threadId of ["mcp-a", "mcp-b"]) {
		exitValue(
			await ws.call("orchestration.dispatchCommand", { type: "thread.create", commandId: `c-${threadId}`, threadId, projectId, title: threadId, modelSelection: { instanceId: model.instanceId, model: model.models[0]!.slug }, runtimeMode: "full-access", interactionMode: "default", branch: null, worktreePath: null, createdBy: "user", creationSource: "web" }),
			"create",
		);
	}
	ws.close();

	const origin = `http://127.0.0.1:${PORT}`;
	// Without an MCP client's credential: 401, pointing at where to sign in. A paired client's token is not one.
	for (const credential of [undefined, token]) {
		const refused = await fetch(`${origin}/mcp`, { method: "POST", headers: credential === undefined ? {} : { authorization: `Bearer ${credential}` } });
		expect(refused.status).toBe(401);
		expect(refused.headers.get("www-authenticate")).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
	}
	// As T3 (McpHttpServer.ts, `presentedToken`), the challenge says `invalid_token` only when a bearer token was presented.
	for (const [authorization, invalid] of [[`Bearer ${token}`, true], ["Basic Zm9vOmJhcg==", false], [`DPoP ${token}`, false]] as const) {
		const refused = await fetch(`${origin}/mcp`, { method: "POST", headers: { authorization } });
		expect(refused.status).toBe(401);
		expect(refused.headers.get("www-authenticate"), authorization).toBe(`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"${invalid ? ', error="invalid_token"' : ""}`);
	}
	const full = await signInMcpClient(origin, { code: pairCode(root), access: "full-access" });
	expect(full.scope).toContain("orchestration:operate");
	// The client's token is for `/mcp` alone (T3's audience check).
	expect(await (await fetch(`${origin}/api/auth/session`, { headers: { authorization: `Bearer ${full.token}` } })).json()).toMatchObject({ authenticated: false });
	const reader = await signInMcpClient(origin, { code: pairCode(root), access: "read-only", name: "reader" });
	expect(reader.scope).toBe("orchestration:read");
	const approver = await signInMcpClient(origin, { code: pairCode(root), access: "approval-required", name: "approver" });
	{
		const token = full.token;

	const init = await rpc(token, undefined, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
	expect(init.status).toBe(200);
	expect((init.message?.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");
	// T3's server name (McpHttpServer.ts `layerMcpTransport`), at the T3 release this host follows.
	expect((init.message?.result as { serverInfo: unknown }).serverInfo).toEqual({ name: "T3 Code", version: SERVER_VERSION });
	const session = init.session;
	await rpc(token, session, { jsonrpc: "2.0", method: "notifications/initialized" });

	const listed = await rpc(token, session, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
	const names = ((listed.message?.result as { tools: { name: string }[] }).tools ?? []).map((tool) => tool.name).sort();
	// T3 0.1.11 hides the tools for an agent inside a thread (delegation, secrets, create_threads, background waits) from a
	// client outside one.
	expect(names).toEqual(
		["delete_scheduled_task", "list_scheduled_tasks", "schedule_task", "t3_thread_interrupt", "t3_thread_list", "t3_thread_read", "t3_thread_log", "t3_thread_search", "t3_thread_send", "t3_thread_update", "t3_thread_wait", "t3_workflow_stop", "t3_project_list", "t3_project_read", "t3_project_create", "t3_project_update", "t3_project_delete", "t3_thread_organize", "t3_pending_request", "t3_queue", "run_scheduled_task_now"].sort(),
	);

	// An agent's own T3 tools give a script the value /mcp gives as structuredContent, with the output schema /mcp lists.
	const listedTools = (listed.message?.result as { tools: { name: string; outputSchema?: unknown }[] }).tools;
	const agentTools = (threadToolsExtension({} as never, {} as never, { ops: {} as never }) as unknown as { tools: { name: string; structuredOutputSchema?: unknown }[] }).tools.filter((tool) => !tool.name.startsWith("thread_"));
	expect(agentTools).toHaveLength(13);
	const unlisted: string[] = [];
	for (const tool of agentTools) {
		const served = listedTools.find((each) => each.name === tool.name)!.outputSchema;
		if (served === undefined) unlisted.push(tool.name);
		expect(tool.structuredOutputSchema, tool.name).toEqual(served ?? { anyOf: expect.any(Array) });
	}
	// MCP lists an output schema only where its root is an object: T3's results that are a union go without.
	expect(unlisted).toEqual(["t3_thread_organize", "t3_pending_request", "t3_queue"]);

	const call = async (id: number, name: string, args: unknown, meta?: unknown) =>
		(await rpc(token, session, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) } })).message?.result as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: { text: string }[] };

	const list = await call(3, "t3_thread_list", { projectId });
	expect(list.isError).toBe(false);
	Schema.decodeUnknownSync(Schema.toCodecJson(OrchestratorMcpThreadListResult))(list.structuredContent);
	expect(list.structuredContent).toMatchObject({ projectId, total: 2 });
	expect((list.structuredContent as { threads: { link: string }[] }).threads[0]!.link, "links open in this host's web app").toMatch(new RegExp(`^${origin}/`));

	const read = await call(4, "t3_thread_read", { threadId: "mcp-b" });
	expect(read.isError).toBe(false);
	Schema.decodeUnknownSync(Schema.toCodecJson(OrchestratorMcpThreadReadResult))(read.structuredContent);

	// Outside a thread, a project must be named: the contract's failure, as a tool error (encoded as its text, as
	// Effect's MCP server renders a returned failure for T3 too).
	const noProject = await call(5, "t3_thread_list", {});
	expect(noProject.isError).toBe(true);
	expect(JSON.parse(noProject.content![0]!.text)).toMatchObject({ _tag: "OrchestratorMcpFailure", code: "target_required" });

	// A hidden tool is not called either.
	const delegated = await rpc(token, session, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "delegate_task", arguments: { task: "x" } } });
	expect(delegated.message?.error).toMatchObject({ message: "Tool 'delegate_task' not found" });

	// A full-access client may write to any thread.
	const renamed = await call(8, "t3_thread_update", { threadId: "mcp-b", action: "rename", title: "Renamed by a client" });
	expect(renamed.isError).toBe(false);
	expect(renamed.structuredContent).toMatchObject({ threadId: "mcp-b", title: "Renamed by a client" });

	// T3's `advertisedArgumentsOnly`: an argument the tool does not declare is refused by name, and the call does not run.
	const undeclared = await rpc(token, session, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "t3_thread_update", arguments: { threadId: "mcp-b", action: "rename", title: "Not renamed", timeout: 5_000 } } });
	expect(JSON.stringify(undeclared.message)).toContain('Unknown argument \\"timeout\\". Accepted arguments: ');
	expect(JSON.stringify((await call(10, "t3_thread_read", { threadId: "mcp-b" })).structuredContent)).not.toContain("Not renamed");

	// `t3_thread_search` and `t3_thread_log`: this host's own search and log, what an agent has as `thread_search` and
	// `thread_log`, in T3's thread-search shape (with this host's `kind`, `entry` and `hits` beside T3's fields).
	const sent = await call(11, "t3_thread_send", { threadId: "mcp-a", message: "Tell me about walrus", clientRequestId: "search-1" });
	expect(sent.isError).toBe(false);
	expect((await call(12, "t3_thread_wait", { threadId: "mcp-a", timeoutMs: 10_000 })).isError).toBe(false);
	const search = await call(13, "t3_thread_search", { query: "walrus" });
	expect(search.isError, JSON.stringify(search)).toBe(false);
	type Found = { threadId: string; projectId: string; title: string; link?: string; source: string; kind?: string; snippet?: string; messageCreatedAt?: string | null; entry?: number; hits?: number };
	const found = search.structuredContent as { currentThreadId: string | null; matches: Found[]; more: boolean };
	expect(found.currentThreadId).toBeNull();
	const hits = found.matches.filter((match) => match.threadId === "mcp-a");
	// Only the message that says "walrus" matched: one hit in the thread, T3's `source` is its role (`user`), this
	// host's `kind` says an agent's message (`prompt`).
	expect(hits).toEqual([expect.objectContaining({ threadId: "mcp-a", projectId, title: "mcp-a", source: "user", kind: "prompt", snippet: "Tell me about walrus", entry: expect.any(Number), hits: 1, messageCreatedAt: expect.any(String) })]);
	expect(hits[0]!.link, "links open in this host's web app").toMatch(new RegExp(`^${origin}/`));
	// A hit's `entry` is where `t3_thread_log` opens: the entries around it, cut at `maxChars`, with `cut` saying how much.
	const log = await call(14, "t3_thread_log", { threadId: "mcp-a", at: hits[0]!.entry, before: 1, after: 1 });
	expect(log.isError, JSON.stringify(log)).toBe(false);
	expect(log.structuredContent).toMatchObject({
		threadId: "mcp-a",
		title: "mcp-a",
		entries: [expect.objectContaining({ kind: "prompt", text: "Tell me about walrus" }), expect.objectContaining({ kind: "assistant", text: "OK — this is the offline reply model." })],
		earlier: false,
		later: false,
	});
	const cut = await call(15, "t3_thread_log", { threadId: "mcp-a", at: hits[0]!.entry, before: 0, after: 0, maxChars: 5 });
	expect(cut.structuredContent).toMatchObject({ entries: [expect.objectContaining({ kind: "prompt", text: "Tell ", cut: 15 })] });
	// A thread that is not here is the contract's `thread_not_found`; a link naming another environment points at that
	// environment's MCP namespace instead.
	const missingLog = await call(16, "t3_thread_log", { threadId: "nope" });
	expect(missingLog.isError).toBe(true);
	expect(JSON.parse(missingLog.content![0]!.text)).toMatchObject({ _tag: "OrchestratorMcpFailure", code: "thread_not_found", message: "Thread nope was not found." });
	const crossLog = await call(17, "t3_thread_log", { threadId: "t3-thread://v2/env-2/a" });
	expect(JSON.parse(crossLog.content![0]!.text)).toMatchObject({ code: "thread_not_found", message: expect.stringMatching(/names environment `env-2`, not this host .* MCP namespace/) });
	const missingSearch = await call(18, "t3_thread_search", { query: "walrus", threadId: "nope" });
	expect(JSON.parse(missingSearch.content![0]!.text)).toMatchObject({ code: "thread_not_found", message: "Thread nope was not found." });
	const badSearch = await call(19, "t3_thread_search", { query: "walrus", after: "last week" });
	expect(JSON.parse(badSearch.content![0]!.text)).toMatchObject({ code: "invalid_request", message: "Not a date: last week." });
	}

	// The access the user approved bounds what each client may do.
	const failureOf = async (credential: string, name: string, args: unknown) => {
		const init = await rpc(credential, undefined, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
		await rpc(credential, init.session, { jsonrpc: "2.0", method: "notifications/initialized" });
		const result = (await rpc(credential, init.session, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })).message?.result as { isError?: boolean; content?: { text: string }[] };
		return result.isError === true ? (JSON.parse(result.content![0]!.text) as { code: string; message: string }) : undefined;
	};
	expect(await failureOf(reader.token, "t3_thread_read", { threadId: "mcp-a" }), "a reader reads").toBeUndefined();
	// Searching and reading a log are reads: a read-only client may do both.
	expect(await failureOf(reader.token, "t3_thread_search", { query: "walrus" }), "a reader searches").toBeUndefined();
	expect(await failureOf(reader.token, "t3_thread_log", { threadId: "mcp-a" }), "a reader reads a log").toBeUndefined();
	expect(await failureOf(reader.token, "t3_thread_send", { threadId: "mcp-a", message: "x" })).toMatchObject({ code: "capability_denied", message: expect.stringContaining("read-only") });
	// Scheduled tasks: a reader lists; only a writer schedules, and outside a thread it names a project, whose default
	// model it runs on (none here, so T3's refusal).
	expect(await failureOf(reader.token, "list_scheduled_tasks", {}), "a reader lists tasks").toBeUndefined();
	// Projects (T3's project toolkit): a reader lists and reads; only a writer changes one.
	expect(await failureOf(reader.token, "t3_project_list", {}), "a reader lists projects").toBeUndefined();
	expect(await failureOf(reader.token, "t3_project_update", { projectId, title: "x" })).toMatchObject({ code: "capability_denied" });
	expect(await failureOf(full.token, "t3_project_update", { projectId, title: "Renamed over MCP" }), "a writer renames").toBeUndefined();
	expect(await failureOf(full.token, "t3_project_read", { projectId: "nope" })).toMatchObject({ code: "invalid_request", message: "The project was not found." });
	// Organizing threads and their queues (T3's thread toolkit): a reader reads a queue, only a writer changes anything.
	expect(await failureOf(reader.token, "t3_queue", { threadId: "mcp-a", action: "list" }), "a reader lists a queue").toBeUndefined();
	expect(await failureOf(reader.token, "t3_thread_organize", { threadId: "mcp-a", action: "pin" })).toMatchObject({ code: "capability_denied" });
	// A thread's questions: a reader lists them, only a writer answers one.
	expect(await failureOf(reader.token, "t3_pending_request", { threadId: "mcp-a", action: "list" }), "a reader lists questions").toBeUndefined();
	expect(await failureOf(reader.token, "t3_pending_request", { threadId: "mcp-a", action: "respond", requestId: "uq-none", answers: { q1: "x" } })).toMatchObject({ code: "capability_denied" });
	expect(await failureOf(full.token, "t3_pending_request", { threadId: "mcp-a", action: "respond", requestId: "uq-none", answers: { q1: "x" } })).toMatchObject({ code: "invalid_request", message: "The pending user-input request was not found." });
	expect(await failureOf(full.token, "t3_thread_organize", { action: "pin" }), "outside a thread, a thread must be named").toMatchObject({ code: "target_required" });
	expect(await failureOf(full.token, "t3_thread_organize", { threadId: "mcp-a", action: "pin" }), "a writer pins").toBeUndefined();
	expect(await failureOf(full.token, "run_scheduled_task_now", { taskId: "nope" })).toMatchObject({ code: "invalid_request", message: "The scheduled task was not found." });
	expect(await failureOf(reader.token, "schedule_task", { prompt: "x", schedule: { type: "interval", everyMs: 3_600_000 } })).toMatchObject({ code: "capability_denied" });
	expect(await failureOf(full.token, "schedule_task", { prompt: "x", schedule: { type: "interval", everyMs: 3_600_000 } })).toMatchObject({ code: "target_required" });
	expect(await failureOf(full.token, "schedule_task", { projectId, prompt: "x", schedule: { type: "interval", everyMs: 3_600_000 } })).toMatchObject({
		code: "invalid_request",
		message: `Project ${projectId} has no default model, so this caller cannot pick one for it.`,
	});
	expect(await failureOf(approver.token, "t3_thread_update", { threadId: "mcp-a", action: "rename", title: "x" })).toMatchObject({
		code: "runtime_mode_escalation_denied",
		message: expect.stringContaining('Thread "mcp-a" runs in full-access/default, above this caller\'s approval-required/default limit.'),
	});
	// T3's `writesEnvironment`: changing projects and running a scheduled task need a full-access client.
	const environmentDenied = { code: "capability_denied", message: "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client." };
	expect(await failureOf(approver.token, "t3_project_create", { title: "x", workspaceRoot: join(root, "projects", "made"), createWorkspaceRootIfMissing: true })).toEqual(expect.objectContaining(environmentDenied));
	expect(await failureOf(approver.token, "t3_project_update", { projectId, title: "x" })).toEqual(expect.objectContaining(environmentDenied));
	expect(await failureOf(approver.token, "t3_project_delete", { projectId, force: true })).toEqual(expect.objectContaining(environmentDenied));
	expect(await failureOf(approver.token, "run_scheduled_task_now", { taskId: "nope" })).toEqual(expect.objectContaining(environmentDenied));
}, 60_000);

it("speaks T3's two protocols, and a restart costs a client its session, never its sign-in", async () => {
	const port = 4957;
	const root = join(scratch, "restart-host");
	const projectId = "c0ffee00-5555-4555-8555-555555555555";
	await mkdir(join(root, "projects", "m"), { recursive: true });
	await mkdir(t3Dir(root), { recursive: true });
	await writeFile(join(root, "config.toml"), `listen = "127.0.0.1:${port}"\n`, "utf8");
	await seedProjects(root, [{ id: projectId, title: "M", path: join(root, "projects", "m") }]);
	const start = async () => {
		const host = launch(root, port, {}, join(scratch, "agent"));
		launched.push(host);
		expect(await waitListening(port), `the host booted: ${host.out()}`).toBe(true);
		return host;
	};
	const host = await start();
	const origin = `http://127.0.0.1:${port}`;
	const { token, clientId } = await signInMcpClient(origin, { code: pairCode(root), access: "full-access" });
	const initialize = (protocolVersion: string) => ({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } } });
	const toolNames = (message: Record<string, unknown> | undefined) => (message?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
	/** A request of the 2026-07-28 protocol: no session, and each says who asks (`_meta`) and what for (the headers). */
	const sessionless = async (body: { id?: number; method: string; params?: { name?: string; arguments?: unknown } }, meta = true) => {
		const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" } };
		const response = await fetch(`${origin}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				authorization: `Bearer ${token}`,
				"mcp-method": body.method,
				"mcp-protocol-version": "2026-07-28",
				...(body.params?.name === undefined ? {} : { "mcp-name": body.params.name }),
			},
			body: JSON.stringify({ jsonrpc: "2.0", ...body, ...(meta ? { params: { ...body.params, _meta } } : {}) }),
		});
		const text = await response.text();
		const data = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
		return { status: response.status, session: response.headers.get("mcp-session-id"), message: data ? (JSON.parse(data) as Record<string, unknown>) : undefined };
	};

	// 2025-06-18: `initialize` begins a session, which this process alone knows. A client that offers a version this
	// server does not speak (pi-mcp's 2025-11-25) gets that one.
	const begun = await rpc(token, undefined, initialize("2025-11-25"), port);
	expect((begun.message?.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");
	expect(begun.session).toEqual(expect.any(String));
	expect((await rpc(token, begun.session, { jsonrpc: "2.0", method: "notifications/initialized" }, port)).status).toBe(202);
	expect(toolNames((await rpc(token, begun.session, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, port)).message)).toContain("t3_thread_list");
	// The MCP spec's two answers, which a client tells apart: no session id is its mistake, an unknown one is a session to begin again.
	expect((await rpc(token, undefined, { jsonrpc: "2.0", id: 3, method: "ping" }, port)).status).toBe(400);
	expect((await rpc(token, "0b9a4e6c-1d2f-4a3b-8c5d-6e7f8a9b0c1d", { jsonrpc: "2.0", id: 3, method: "ping" }, port)).status).toBe(404);

	// 2026-07-28 (T3 0.1.11): no session at all.
	const discovered = await sessionless({ id: 1, method: "server/discover" });
	expect(discovered.status).toBe(200);
	expect((discovered.message?.result as { supportedVersions: string[] }).supportedVersions.toSorted()).toEqual(["2025-06-18", "2026-07-28"]);
	expect(discovered.session).toBeNull();
	expect(toolNames((await sessionless({ id: 2, method: "tools/list" })).message)).toContain("t3_thread_list");
	const called = await sessionless({ id: 3, method: "tools/call", params: { name: "t3_project_list", arguments: {} } });
	expect(called.message?.result).toMatchObject({ isError: false, structuredContent: { projects: [expect.objectContaining({ id: projectId })] } });
	// T3's answer to a notification the protocol does not define, which the Go MCP SDK sends without `_meta`.
	expect((await sessionless({ method: "notifications/roots/list_changed" }, false)).status).toBe(202);
	expect((await sessionless({ id: 4, method: "notifications/roots/list_changed" }, false)).status, "a request is not acknowledged: it is answered").toBe(400);

	// No browser origin is let in (T3 0.1.11): refused before the credentials are looked at, a preflight too.
	const withOrigin = async (method: string, headers: Record<string, string>) => (await fetch(`${origin}/mcp`, { method, headers: { origin: "https://untrusted.invalid", ...headers } })).status;
	expect(await withOrigin("POST", {})).toBe(403);
	expect(await withOrigin("POST", { authorization: `Bearer ${token}` })).toBe(403);
	expect(await withOrigin("OPTIONS", { "access-control-request-method": "POST" })).toBe(403);
	// The web app's routes keep their CORS answer.
	const preflight = await fetch(`${origin}/api/auth/session`, { method: "OPTIONS", headers: { origin: "t3code://app", "access-control-request-method": "GET" } });
	expect([preflight.status, preflight.headers.get("access-control-allow-origin")]).toEqual([204, "t3code://app"]);

	// The host restarts. The session is gone with the process, and its id is answered 404...
	host.child.kill("SIGTERM");
	await host.exited;
	await start();
	const gone = await fetch(`${origin}/mcp`, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "mcp-protocol-version": "2025-06-18", "mcp-session-id": begun.session! },
		body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
	});
	expect([gone.status, await gone.text()]).toEqual([404, ""]);
	// ...and the client begins another with the sign-in it has, which is stored.
	const again = await rpc(token, undefined, initialize("2025-06-18"), port);
	expect(again.status).toBe(200);
	expect(again.session).not.toBe(begun.session);
	expect(toolNames((await rpc(token, again.session, { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }, port)).message)).toContain("t3_thread_list");
	// A sessionless client has nothing to begin again.
	expect(toolNames((await sessionless({ id: 6, method: "tools/list" })).message)).toContain("t3_thread_list");
	// Nor is the client's registration forgotten: its id is the registration, signed with the store's key.
	const registered = await fetch(`${origin}/oauth/mcp/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "test agent", redirect_uris: [REDIRECT_URI] }) });
	expect(((await registered.json()) as { client_id: string }).client_id).toBe(clientId);
	const authorize = await fetch(`${origin}/oauth/mcp/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: "c".repeat(43), code_challenge_method: "S256" })}`, { redirect: "manual" });
	expect(authorize.headers.get("location")).toMatch(/^\/connect-agent\?/);
}, 60_000);

it("holds a request to the lower of its client's access and the T3-Mode-Limit it asks for, and refuses a malformed one (T3's McpHttpServer)", async () => {
	const port = 4830;
	const root = join(scratch, "mode-limit-host");
	const projectId = "c0ffee00-5555-4555-8555-555555555555";
	await mkdir(join(root, "projects", "m"), { recursive: true });
	await mkdir(t3Dir(root), { recursive: true });
	await writeFile(join(root, "config.toml"), `listen = "127.0.0.1:${port}"\n`, "utf8");
	await seedProjects(root, [{ id: projectId, title: "M", path: join(root, "projects", "m") }]);
	const host = launch(root, port, {}, join(scratch, "agent"));
	launched.push(host);
	expect(await waitListening(port), `the host booted: ${host.out()}`).toBe(true);
	const ws = await connectWs(port, await pair(port, pairCode(root)));
	const providers = exitValue(await ws.call("server.refreshProviders", {}), "providers") as { providers: { instanceId: string; models: { slug: string }[] }[] };
	const model = providers.providers.find((entry) => entry.models.length > 0)!;
	exitValue(
		await ws.call("orchestration.dispatchCommand", { type: "thread.create", commandId: "c-lim", threadId: "lim-a", projectId, title: "lim-a", modelSelection: { instanceId: model.instanceId, model: model.models[0]!.slug }, runtimeMode: "full-access", interactionMode: "default", branch: null, worktreePath: null, createdBy: "user", creationSource: "web" }),
		"create",
	);
	ws.close();
	const origin = `http://127.0.0.1:${port}`;
	const full = await signInMcpClient(origin, { code: pairCode(root), access: "full-access" });
	const approver = await signInMcpClient(origin, { code: pairCode(root), access: "approval-required", name: "approver" });
	const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
	const begin = async (token: string) => {
		const session = (await rpc(token, undefined, initialize, port)).session;
		await rpc(token, session, { jsonrpc: "2.0", method: "notifications/initialized" }, port);
		return session;
	};
	const fullSession = await begin(full.token);
	const approverSession = await begin(approver.token);
	let id = 10;
	const failureOf = async (token: string, session: string | undefined, limit: string | undefined, name: string, args: unknown) => {
		const answer = await rpc(token, session, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }, port, limit === undefined ? {} : { "t3-mode-limit": limit });
		const result = answer.message?.result as { isError?: boolean; content?: { text: string }[] } | undefined;
		expect(result, JSON.stringify(answer.message)).toBeDefined();
		return result!.isError === true ? (JSON.parse(result!.content![0]!.text) as { code: string; message: string }) : undefined;
	};
	const environmentDenied = { code: "capability_denied", message: "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client." };
	// Narrowed below full access: the thread (full-access/default) is above the limit, and projects need full access.
	expect(await failureOf(full.token, fullSession, "approval-required/default", "t3_thread_update", { threadId: "lim-a", action: "rename", title: "narrowed" })).toMatchObject({
		code: "runtime_mode_escalation_denied",
		message: expect.stringContaining('Thread "lim-a" runs in full-access/default, above this caller\'s approval-required/default limit.'),
	});
	expect(await failureOf(full.token, fullSession, "approval-required/default", "t3_project_update", { projectId, title: "narrowed" })).toEqual(expect.objectContaining(environmentDenied));
	// Narrowed to plan: T3 holds the interaction mode too.
	expect(await failureOf(full.token, fullSession, "full-access/plan", "t3_thread_update", { threadId: "lim-a", action: "rename", title: "planned" })).toMatchObject({
		code: "interaction_mode_escalation_denied",
		message: expect.stringContaining('Thread "lim-a" runs in full-access/default, above this caller\'s full-access/plan limit.'),
	});
	expect(await failureOf(full.token, fullSession, " full-access/plan ", "t3_project_update", { projectId, title: "planned" })).toEqual(expect.objectContaining(environmentDenied));
	// A narrowed request still reads.
	expect(await failureOf(full.token, fullSession, "approval-required/plan", "t3_thread_read", { threadId: "lim-a" })).toBeUndefined();
	// The limit only narrows: the same client at its own level writes, and a client below full access gains nothing by asking for more.
	expect(await failureOf(full.token, fullSession, "full-access/default", "t3_thread_update", { threadId: "lim-a", action: "rename", title: "at full access" })).toBeUndefined();
	expect(await failureOf(approver.token, approverSession, "full-access/default", "t3_project_update", { projectId, title: "asked for more" })).toEqual(expect.objectContaining(environmentDenied));
	// A malformed limit is refused before the call, in T3's words.
	for (const limit of ["bogus", "auto", "auto/default/x", "everything/default", "auto/everything", ""]) {
		const refused = await fetch(`${origin}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${full.token}`, "mcp-session-id": fullSession!, "t3-mode-limit": limit },
			body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "t3_thread_update", arguments: { threadId: "lim-a", action: "rename", title: "malformed" } } }),
		});
		expect(refused.status, limit).toBe(400);
		expect(refused.headers.get("cache-control")).toBe("no-store");
		expect(await refused.json()).toEqual({ error: "invalid_mode_limit", message: "T3-Mode-Limit must be <runtimeMode>/<interactionMode>, e.g. auto/default." });
	}
	const read = await rpc(full.token, fullSession, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "t3_thread_read", arguments: { threadId: "lim-a" } } }, port);
	expect(JSON.stringify(read.message)).not.toContain("malformed");
}, 60_000);

it("refuses a call that names another environment, in T3's words, instead of acting here (T3's McpToolAccess `routed`)", async () => {
	const port = 4831;
	const root = join(scratch, "environment-host");
	const projectId = "c0ffee00-6666-4666-8666-666666666666";
	await mkdir(join(root, "projects", "m"), { recursive: true });
	await mkdir(t3Dir(root), { recursive: true });
	await writeFile(join(root, "config.toml"), `listen = "127.0.0.1:${port}"\n`, "utf8");
	await seedProjects(root, [{ id: projectId, title: "M", path: join(root, "projects", "m") }]);
	const host = launch(root, port, {}, join(scratch, "agent"));
	launched.push(host);
	expect(await waitListening(port), `the host booted: ${host.out()}`).toBe(true);
	const origin = `http://127.0.0.1:${port}`;
	const here = ((await (await fetch(`${origin}/.well-known/t3/environment`)).json()) as { environmentId: string }).environmentId;
	expect(here).toBeTruthy();
	const full = await signInMcpClient(origin, { code: pairCode(root), access: "full-access" });
	const reader = await signInMcpClient(origin, { code: pairCode(root), access: "read-only", name: "reader" });
	let id = 1;
	const begin = async (token: string) => {
		const session = (await rpc(token, undefined, { jsonrpc: "2.0", id: id++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, port)).session;
		await rpc(token, session, { jsonrpc: "2.0", method: "notifications/initialized" }, port);
		return session;
	};
	const sessions = new Map([[full.token, await begin(full.token)], [reader.token, await begin(reader.token)]]);
	const call = async (token: string, name: string, args: unknown) => {
		const answer = await rpc(token, sessions.get(token), { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }, port);
		const result = answer.message?.result as { isError?: boolean; content?: { text: string }[]; structuredContent?: Record<string, unknown> } | undefined;
		expect(result, JSON.stringify(answer.message)).toBeDefined();
		return result!.isError === true ? (JSON.parse(result!.content![0]!.text) as { code: string; message: string }) : { ok: result!.structuredContent };
	};
	const linksOff = { code: "capability_denied", message: "Linked environments is off on this machine, so no tool can act on another machine. Leave out environmentId to work here." };
	// Linked environments off (the default): another environment's id is refused before anything else, and nothing changes here.
	expect(await call(full.token, "t3_project_update", { environmentId: "another-environment", projectId, title: "renamed elsewhere" })).toEqual(expect.objectContaining(linksOff));
	expect(await call(full.token, "t3_project_list", { environmentId: "another-environment" })).toEqual(expect.objectContaining(linksOff));
	expect(await call(full.token, "t3_thread_search", { environmentId: "another-environment", query: "walrus" })).toEqual(expect.objectContaining(linksOff));
	expect(await call(full.token, "t3_thread_log", { environmentId: "another-environment", threadId: "mcp-a" })).toEqual(expect.objectContaining(linksOff));
	expect(await call(reader.token, "t3_project_update", { environmentId: "another-environment", projectId, title: "renamed elsewhere" })).toEqual(expect.objectContaining(linksOff));
	expect(JSON.stringify(await call(full.token, "t3_project_read", { projectId }))).not.toContain("renamed elsewhere");
	// This environment's own id is served here, as no id is.
	expect(await call(full.token, "t3_project_update", { environmentId: here, projectId, title: "renamed here" })).toMatchObject({ ok: { title: "renamed here" } });
	expect(await call(full.token, "t3_thread_search", { environmentId: here, query: "walrus" })).toMatchObject({ ok: { currentThreadId: null, matches: [], more: false } });
}, 60_000);
