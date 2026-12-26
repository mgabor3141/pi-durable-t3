// `/mcp`: T3's orchestrator MCP server for this host's threads (T3's `McpHttpServer`: its orchestrator, project and thread toolkits).
// Streamable HTTP at T3's protocols (2025-06-18 with sessions, 2026-07-28 without), the toolkit T3 advertises
// (`mcp-toolkit.ts`, with T3's compacted input schemas), and handlers over `ThreadOps`. A tool this host does not do
// answers the contract's failure and is logged.
//
// A 2025-06-18 session is the transport's, kept in memory (Effect's `McpServer`, as in T3): after a restart its id is
// answered 404, and the MCP spec has the client begin a new one with `initialize`. The sign-in is not part of it: the
// bearer session is stored (`auth.ts`) and is what every request is admitted by, so a client that starts over needs no
// new sign-in.
//
// Who calls: an MCP client that signed in over OAuth (`mcp-oauth.ts`), with the bearer session `/mcp` alone accepts and
// the access the user approved; no other credential works here, and a request without one is told where to sign in
// (T3's `resource_metadata` challenge). Such a client has no calling thread: it reads, and writes as far as its access
// allows. An agent inside this host acts as its own thread through `T3Attachment.threadTools` instead.
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope, type AuthEnvironmentScope, type AuthMcpClientAccess, OrchestratorMcpFailure, ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import { McpProtocol, McpSchema, McpServer, type Tool, Toolkit } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { StoredToken } from "./auth.ts";
import type { Bridge } from "./bridge.ts";
import type { Logger } from "./logging.ts";
import { OrchestratorToolkit, ProjectToolkit, ThreadToolkit } from "./mcp-toolkit.ts";
import { advertisedJsonSchema } from "./t3-server.ts";
import type { Caller, ClientModes, ThreadOps } from "./thread-ops.ts";

/** The MCP client a request to `/mcp` authenticated as (provided per request by the auth middleware). */
class McpSession extends Context.Service<
	McpSession,
	{ readonly sessionId: string; readonly label?: string; readonly scopes: readonly string[]; readonly access: AuthMcpClientAccess; readonly narrowedTo: ClientModes | undefined; readonly webOrigin: string | undefined }
>()("pi-durable-t3/McpSession") {}

/** The protocols `/mcp` speaks: T3's, in T3's order. */
const PROTOCOLS = [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28] as const;

/**
 * T3's `isUndefinedNotification`: Effect answers 400 to a notification a sessionless protocol does not define, because
 * it requires `_meta` before it checks the method. The Go MCP SDK still sends `notifications/roots/list_changed` there
 * and closes its connection on that 400. Remove once Effect ignores undefined notifications.
 */
const isUndefinedNotification = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
	const method = request.headers["mcp-method"];
	const protocol = PROTOCOLS.find((candidate) => candidate.protocolVersion === request.headers["mcp-protocol-version"]);
	if (request.method !== "POST" || protocol?.runtime._tag !== "Stateless" || !method?.startsWith("notifications/") || protocol.clientRpcs.requests.has(method)) return false;
	const message = yield* Effect.orElseSucceed(request.json, () => undefined);
	return Predicate.isReadonlyObject(message) && message.jsonrpc === "2.0" && message.method === method && !Predicate.hasProperty(message, "id");
});

// T3's `T3-Mode-Limit: <runtimeMode>/<interactionMode>`: a client caps one request below the access it was approved
// with; T3's peer client sends it on every call it forwards, with the limits of the agent it calls for.
const decodeModeLimit = Schema.decodeUnknownOption(Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }));
const parseModeLimit = (value: string) => {
	const [runtimeMode, interactionMode, ...rest] = value.trim().split("/");
	return rest.length === 0 ? decodeModeLimit({ runtimeMode, interactionMode }) : Option.none();
};

/** The tools this host answers; every other tool of the toolkit is refused. */
const SUPPORTED = new Set([
	"t3_thread_list",
	"t3_thread_read",
	"t3_thread_search",
	"t3_thread_log",
	"t3_thread_send",
	"t3_thread_wait",
	"t3_thread_interrupt",
	"create_threads",
	"t3_thread_update",
	"schedule_task",
	"list_scheduled_tasks",
	"delete_scheduled_task",
	"t3_project_list",
	"t3_project_read",
	"t3_project_create",
	"t3_project_update",
	"t3_project_delete",
	"t3_thread_organize",
	"t3_pending_request",
	"t3_queue",
	"run_scheduled_task_now",
]);
/** The tools that write (T3's `writesThreads` / `actsAsCaller`): they need `orchestration:operate`. */
const WRITES = new Set(["t3_thread_send", "t3_thread_interrupt", "create_threads", "t3_thread_update", "schedule_task", "delete_scheduled_task", "t3_project_create", "t3_project_update", "t3_project_delete", "t3_thread_organize", "run_scheduled_task_now"]);

/** What `/mcp` serves: T3's orchestrator, project and thread toolkits, as T3 registers them (each as far as this host
 * goes, `mcp-toolkit.ts`). */
const ServedToolkit = Toolkit.merge(OrchestratorToolkit, ProjectToolkit, ThreadToolkit);

interface McpDeps {
	readonly bridge: Bridge;
	readonly ops: ThreadOps;
	readonly log: Logger;
	readonly version: string;
	/** The MCP client session the request's bearer carries (`AuthStore.verifyMcpClient`). */
	readonly resolveClient: (request: HttpServerRequest.HttpServerRequest) => StoredToken | undefined;
	/** The request's origin (where its links open, and where the challenge points). */
	readonly originOf: (request: HttpServerRequest.HttpServerRequest) => string;
	/** Whether Settings → Labs → Linked environments is on: a peer link is served only then. */
	readonly linksEnabled: () => boolean;
	/** This host's environment id: a call that names another goes nowhere (T3's `remoteTarget`). */
	readonly environmentId: string;
}

const cutText = (text: string, max: number) => {
	if (text.length <= max) return text;
	// Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
	const last = text.charCodeAt(max - 1);
	return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
};

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

/**
 * Rejects top-level arguments the advertised schema does not list, naming them. Nested objects stay lenient:
 * the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
	const { properties } = advertisedJsonSchema(tool);
	const accepted = new Set(Predicate.isObject(properties) ? Object.keys(properties) : []);
	const acceptedText = [...accepted].join(", ") || "none";
	return Schema.Record(Schema.String, Schema.Unknown).check(
		Schema.makeFilter((input) => {
			const unknown = Object.keys(input).filter((key) => !accepted.has(key));
			if (unknown.length === 0) return undefined;
			const named = unknown.slice(0, MAX_NAMED_ARGUMENTS).map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
			const more = unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
			return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
		}),
	);
};

/** T3's `decodeAsAdvertised`: decode with the advertised JSON codec, which permits null for optional fields that the raw
 * schema rejects, after refusing an argument the tool does not declare. */
const decodeAsAdvertised = <Tools extends Record<string, Tool.Any>>(toolkit: Toolkit.Toolkit<Tools>): Toolkit.Toolkit<Tools> =>
	Toolkit.make(...Object.values(toolkit.tools).map((tool) => tool.setParameters(advertisedArgumentsOnly(tool).pipe(Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)))))) as unknown as Toolkit.Toolkit<Tools>;

/** T3's `withAdvertisedSchemas`: each tool is listed with T3's compacted input schema. */
const withAdvertisedSchemas = <A, E, R>(toolkit: Toolkit.Toolkit<Record<string, Tool.Any>>, registration: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const server = yield* McpServer.McpServer;
		const tools: Record<string, Tool.Any> = toolkit.tools;
		const advertising = McpServer.McpServer.of({
			...server,
			addTool: (options) => {
				const tool = tools[options.tool.name];
				return server.addTool(tool === undefined ? options : { ...options, tool: new McpSchema.Tool({ ...options.tool, inputSchema: advertisedJsonSchema(tool) as never }) });
			},
		});
		return yield* registration.pipe(Effect.provideService(McpServer.McpServer, advertising));
	});

/** @internal */
export function makeMcpLayer(deps: McpDeps) {
	const { ops, log } = deps;

	/** A tool call: the scope its access needs, then the operation; a thrown `OrchestratorMcpFailure` is its failure. */
	const call =
		<I, A>(name: string, run: (caller: Caller, input: I) => A | Promise<A>) =>
		(input: I) =>
			Effect.gen(function* () {
				const session = yield* McpSession;
				// T3's `routed`: a call naming another environment would be forwarded there. This host has no peer forwarding,
				// so it is refused in T3's words: while Linked environments is off before any check, else after the caller's.
				const environmentId = (input as { readonly environmentId?: string | undefined }).environmentId;
				const elsewhere = environmentId !== undefined && environmentId !== deps.environmentId;
				if (elsewhere && !deps.linksEnabled()) {
					return yield* Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message: "Linked environments is off on this machine, so no tool can act on another machine. Leave out environmentId to work here." }));
				}
				const scope: AuthEnvironmentScope = WRITES.has(name) ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope;
				if (WRITES.has(name) && session.access === "read-only") {
					return yield* Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message: "This tool changes the environment, and this MCP client was approved for read-only access." }));
				}
				if (!session.scopes.includes(scope)) return yield* Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message: `This client lacks the ${scope} scope ${name} needs.` }));
				if (elsewhere) return yield* Effect.fail(new OrchestratorMcpFailure({ code: "orchestration_error", message: "This environment cannot reach linked environments." }));
				const caller: Caller = { client: { sessionId: session.sessionId, ...(session.label === undefined ? {} : { label: session.label }), access: session.access, ...(session.narrowedTo === undefined ? {} : { narrowedTo: session.narrowedTo }) }, ...(session.webOrigin === undefined ? {} : { webOrigin: session.webOrigin }) };
				return yield* Effect.tryPromise({
					try: async () => run(caller, input),
					catch: (error) => (error instanceof OrchestratorMcpFailure ? error : new OrchestratorMcpFailure({ code: "orchestration_error", message: (error as Error).message || String(error) })),
				});
			});

	const unsupported = (name: string) => () =>
		Effect.sync(() => log.info("unsupported MCP tool", { tool: name })).pipe(
			Effect.andThen(Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message: `${name} is not supported by pi-durable-t3.` }))),
		);

	const handlers: Record<string, unknown> = {};
	for (const name of Object.keys(ServedToolkit.tools)) if (!SUPPORTED.has(name)) handlers[name] = unsupported(name);
	Object.assign(handlers, {
		t3_thread_list: call("t3_thread_list", (caller, input) => ops.list(caller, input as never)),
		t3_thread_read: call("t3_thread_read", (caller, input) => ops.read(caller, input as never)),
		t3_thread_search: call("t3_thread_search", (caller, input) => ops.search(caller, input as never)),
		t3_thread_log: call("t3_thread_log", (caller, input) => ops.log(caller, input as never)),
		t3_thread_send: call("t3_thread_send", (caller, input) => ops.send(caller, input as never)),
		t3_thread_wait: call("t3_thread_wait", (caller, input) => ops.wait(caller, input as never)),
		t3_thread_interrupt: call("t3_thread_interrupt", (caller, input) => ops.interrupt(caller, input as never)),
		create_threads: call("create_threads", (caller, input) => ops.create(caller, input as never)),
		t3_thread_update: call("t3_thread_update", (caller, input) => ops.update(caller, input as never)),
		schedule_task: call("schedule_task", (caller, input) => ops.scheduleTask(caller, input as never)),
		list_scheduled_tasks: call("list_scheduled_tasks", (caller, input) => ops.listScheduledTasks(caller, input as never)),
		delete_scheduled_task: call("delete_scheduled_task", (caller, input) => ops.deleteScheduledTask(caller, input as never)),
		t3_project_list: call("t3_project_list", (caller, input) => ops.projectList(caller, input as never)),
		t3_project_read: call("t3_project_read", (caller, input) => ops.projectRead(caller, input as never)),
		t3_project_create: call("t3_project_create", (caller, input) => ops.projectCreate(caller, input as never)),
		t3_project_update: call("t3_project_update", (caller, input) => ops.projectUpdate(caller, input as never)),
		t3_project_delete: call("t3_project_delete", (caller, input) => ops.projectDelete(caller, input as never)),
		t3_thread_organize: call("t3_thread_organize", (caller, input) => ops.organize(caller, input as never)),
		t3_pending_request: call("t3_pending_request", (caller, input) => ops.pendingRequest(caller, input as never)),
		t3_queue: call("t3_queue", (caller, input) => ops.queue(caller, input as never)),
		run_scheduled_task_now: call("run_scheduled_task_now", (caller, input) => ops.runScheduledTaskNow(caller, input as never)),
	});
	const handlersLayer = ServedToolkit.toLayer(handlers as never);

	// A request without an MCP client credential is refused before the protocol sees it, and told where to sign in
	// (T3's `unauthorized`, with OAuth offered).
	const auth = HttpRouter.middleware<{ provides: McpSession }>()((httpEffect) =>
		Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest;
			// The transport lets no browser origin in; as T3, that is said before the credentials are looked at.
			if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
			const session = deps.resolveClient(request);
			if (session === undefined) {
				// T3's `presentedToken`: a non-empty bearer token (`parseBearerToken`), not any `Authorization` header.
				const presented = /^Bearer \s*\S/i.test(request.headers.authorization ?? "");
				const challenge = `Bearer resource_metadata="${deps.originOf(request)}/.well-known/oauth-protected-resource/mcp"${presented ? ', error="invalid_token"' : ""}`;
				return HttpServerResponse.jsonUnsafe(
					{ error: "invalid_mcp_credential", message: "A valid T3 Code MCP credential is required." },
					{ status: 401, headers: { "cache-control": "no-store", "www-authenticate": challenge } },
				);
			}
			// T3's `withModeLimit`: the request is held to the lower of its access and the modes it asks for; a malformed limit
			// is refused (T3's `invalidModeLimit`).
			const header = request.headers["t3-mode-limit"];
			const limit = header === undefined ? undefined : parseModeLimit(header);
			if (limit !== undefined && Option.isNone(limit)) {
				return HttpServerResponse.jsonUnsafe(
					{ error: "invalid_mode_limit", message: "T3-Mode-Limit must be <runtimeMode>/<interactionMode>, e.g. auto/default." },
					{ status: 400, headers: { "cache-control": "no-store" } },
				);
			}
			// A peer link whose setting was turned off since it signed in is refused, after its session was renewed, in T3's order.
			if (session.peerLink === true && !deps.linksEnabled()) {
				return HttpServerResponse.jsonUnsafe(
					{ error: "linked_environments_off", message: "Linked environments is off on this machine." },
					{ status: 403, headers: { "cache-control": "no-store" } },
				);
			}
			if (yield* isUndefinedNotification(request)) return HttpServerResponse.empty({ status: 202 });
			const access: AuthMcpClientAccess = session.access ?? (session.scopes.includes(AuthOrchestrationOperateScope) ? "approval-required" : "read-only");
			// A peer link's links open in its own environment; any other client's, in this host's web app.
			const webOrigin = session.peerLink === true ? undefined : deps.originOf(request);
			const answer = httpEffect.pipe(Effect.provideService(McpSession, { sessionId: session.id, ...(session.label === undefined ? {} : { label: session.label }), scopes: session.scopes, access, narrowedTo: limit === undefined ? undefined : Option.getOrUndefined(limit), webOrigin }));
			// A peer link is told how long its session now lasts (T3's `t3-link-expires-at`): each use extends it.
			if (session.peerLink !== true) return yield* answer;
			return yield* Effect.map(answer, (response) => HttpServerResponse.setHeader(response, "t3-link-expires-at", new Date(session.expiresAt).toISOString()));
		}),
	).layer;

	const transport = McpServer.layerHttp({ name: "T3 Code", version: deps.version, path: "/mcp", protocols: PROTOCOLS, allowSessionTermination: true }).pipe(Layer.provide(auth));
	const registration = Layer.effectDiscard(withAdvertisedSchemas(ServedToolkit as never, McpServer.registerToolkit(decodeAsAdvertised(ServedToolkit)))).pipe(Layer.provide(handlersLayer));
	return registration.pipe(Layer.provideMerge(transport));
}
