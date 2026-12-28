// HTTP surface (discovery, pairing, tickets, snapshots, Connections), the `/ws` RPC endpoint, and — when a web app
// is configured — the static client with T3's SPA fallback.
import { randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { type Server } from "node:http";
import { arch, platform } from "node:os";
import { extname, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
	type ExecutionEnvironmentDescriptor,
	AuthOrchestrationOperateScope,
	authScopeRequiredResponse,
	EnvironmentAuthInvalidError,
	EnvironmentScopeRequiredError,
	EnvironmentId,
	type ServerConfig,
	PROVIDER_SEND_TURN_MAX_FILE_BYTES,
	ORCHESTRATION_PROTOCOL_HEADER,
	ORCHESTRATION_PROTOCOL_QUERY_PARAM,
	ORCHESTRATION_PROTOCOL_VERSION,
	SPEECH_STREAM_PATH,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Mime from "effect/http/Mime";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import { SOCKET_FRAME_PARTS_QUERY_PARAM, splitLargeSocketFrames } from "@t3tools/shared/socketFrameParts";
import { FILE_PREVIEW_SCROLL_SCRIPT, HTML_RENDER_ESCAPE_SCRIPT, HTML_RENDER_FULLSCREEN_PARAM } from "@t3tools/shared/htmlRender";
import { MCP_APP_MAX_HTML_BYTES } from "@t3tools/shared/mcpApp";
import { withSocketHeartbeat } from "@t3tools/t3-server/socketHeartbeat";
import { WsRpcGroup } from "@t3tools/contracts";
import { type AuthStore, offersDpop, PairingRateLimit } from "./auth.ts";
import { ATTACHMENT_UPLOAD_ROUTE_PREFIX, type Attachments } from "./attachments.ts";
import type { WorkspaceAssets } from "./workspace-assets.ts";
import type { Bridge } from "./bridge.ts";
import type { ModelCatalog } from "./models.ts";
import type { Logger } from "./logging.ts";
import { makeRpcLayer } from "./rpc.ts";
import { makeHttpApiLayer, requestOrigin } from "./http-api.ts";
import { makeMcpLayer } from "./mcp.ts";
import type { SecretRequests } from "./secret-requests.ts";
import { ThreadOps } from "./thread-ops.ts";
import type { WorkspaceFiles } from "./files.ts";
import type { ScheduledTasks } from "./scheduled-tasks.ts";
import { AUTOMATION_HOOK_ROUTE_PREFIX, type Automations } from "./automations.ts";
import { WEBHOOK_MAX_BODY_BYTES } from "./task-webhooks.ts";
import { CurrentAuthSession } from "./session-context.ts";
import type { UserNotifications } from "./user-notifications.ts";
import type { PreviewSessions } from "./preview.ts";
import type { TerminalSessions } from "./terminal.ts";
import type { DictationConfig } from "../dictation-config.ts";
import { runDictationSocket } from "./dictation-socket.ts";
import { makePreviewStreamHandler } from "./preview-http.ts";
import { McpOAuth } from "./mcp-oauth.ts";
import { messageOf } from "../host-errors.ts";
import { THREAD_NAV_PATH } from "./thread-navigator.ts";

/** The T3 release at our pin (`T3_TAG` in dev/t3-pin.sh). Never the client's version: T3's update banner then says
 * truthfully how far the pin is behind the app. */

/** T3's sandbox for an HTML asset (`http.ts`'s `HTML_CONTENT_SECURITY_POLICY`): an opaque origin, so a page cannot reach
 * cookies, storage or this host's API, while its scripts still run. No `allow-modals`: agent HTML can open unasked. */
const HTML_CONTENT_SECURITY_POLICY = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
/** T3's policy for an SVG asset: styles only, sandboxed. */
const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** T3's `XML_DOCUMENT_MIME_TYPE_PATTERN` (0.1.13): the types a browser renders as an XML document, SVG and XHTML among
 * them, in which it may also run scripts. */
const XML_DOCUMENT_MIME_TYPE = /(?:\/xml(?:$|-)|\+xml$)/i;

/**
 * The type and headers an asset is served with (T3's `assetResponseHeaders` for an inline asset). HTML is sandboxed as
 * T3 sandboxes it, and since 0.1.13 every XML document type as SVG is. In the app these load in sandboxed frames
 * anyway; the headers hold when an asset URL is opened in its own tab. Since 0.1.14 a page preview's files (`file-preview`)
 * are revalidated on each load: "The signed URL stays the same while the workspace file changes, so a reload must
 * revalidate."
 */
export function assetResponse(mimeType: string, renderIntent?: "file-preview"): { contentType: string; headers: Record<string, string> } {
	const type = mimeType.split(";", 1)[0]!.trim().toLowerCase();
	const headers: Record<string, string> = { "cache-control": renderIntent === "file-preview" ? "private, no-cache" : "private, max-age=3600", "x-content-type-options": "nosniff" };
	if (type === "text/html") {
		headers["content-security-policy"] = HTML_CONTENT_SECURITY_POLICY;
		return { contentType: "text/html; charset=utf-8", headers };
	}
	if (XML_DOCUMENT_MIME_TYPE.test(type)) headers["content-security-policy"] = SVG_CONTENT_SECURITY_POLICY;
	return { contentType: mimeType, headers };
}

/**
 * A download's headers: `content-disposition: attachment` makes the browser save the bytes under the file's own name
 * rather than trying to show them, which is what the file panel asks for when it cannot preview a file
 * (`media-file` with `disposition: "attachment"`). The plain `filename` is the ASCII fallback; `filename*` carries
 * the real name, escaped as RFC 5987 wants.
 */
export function contentDisposition(fileName: string): Record<string, string> {
	const ascii = fileName.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_");
	return { "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}` };
}

export const SERVER_VERSION = "0.1.18";

// biome-ignore lint/suspicious/noExplicitAny: wire values
type Any = any;

function makeDescriptor(bridge: Bridge, auth: AuthStore, preview: PreviewSessions | undefined, attachments: Attachments | undefined, dictation: DictationConfig | undefined): () => ExecutionEnvironmentDescriptor {
	const os = platform() === "darwin" ? "darwin" : platform() === "linux" ? "linux" : platform() === "win32" ? "windows" : "unknown";
	const cpu = arch() === "arm64" ? "arm64" : arch() === "x64" ? "x64" : "other";
	return (): ExecutionEnvironmentDescriptor => ({
			environmentId: EnvironmentId.make(auth.environmentId),
			label: bridge.config.label,
			platform: { os, arch: cpu, machine: "server" },
			serverVersion: SERVER_VERSION,
			orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
			capabilities: {
				repositoryIdentity: false,
				connectionProbe: true,
				serverResolvedCommandContext: true,
				// The web app offers "Regenerate title" only when this is true: only with the integrator's generator.
				threadTitleRegeneration: bridge.config.titleThread !== undefined,
				// T3's sidebar settlement: manual settle/un-settle is durable on the thread row.
				threadSettlement: true,
				// The thread menu's "Don't auto-settle" (`thread.auto-settle.set`), kept on the thread.
				threadAutoSettleOptOut: true,
				// T3's side chats: hidden `lineage.sideChat` forks, and "Bring back" (`thread.merge_back`).
				sideChats: true,
				// T3's one-time scheduled tasks (`{ type: "once", runAt }`).
				oneTimeSchedules: true,
				// A model picker that opens asks for newly released models (`server.refreshProviders`'s `modelCatalogOnly`).
				modelCatalogRefresh: true,
				// T3's scheduled task thread modes: a new thread each run, or one thread that continues. A fresh session
				// each run is refused on save (`scheduled-tasks.ts`).
				scheduledTaskThreadModes: true,
				// T3 0.1.17's scheduled task send mode: `queue` asks the thread's current run, `auto` steers a running turn
				// when there is one, else starts one.
				scheduledTaskSendMode: true,
				// T3's gate script: a timed run checks `/bin/sh -c` in the task's folder first; exit 0 starts it, else skips.
				scheduledTaskGateScripts: true,
				// T3's preview panel uses the server browser when this is true; the stream route is below.
				serverBrowser: preview !== undefined,
				// T3 0.1.18's Wrapped year (`server.getWrappedHistory`).
				wrappedHistory: true,
				// T3's shell cursor/snapshot flags (`shellThreadFamilies`): clients cache the shell and resume from its cursor,
				// and shells may omit idle subagents (`getThreadFamily` reads them).
				shellThreadFamilies: true,
				// T3 0.1.14: a client that shows a thread sends its theme (`subscribeHtmlPreviewTheme`) for `html_preview`.
				htmlPreviewTheme: true,
				// T3 0.1.14's machine load warnings, only from the integrator's reading of the environment (`host-pressure.ts`).
				...(bridge.hostPressure === undefined ? {} : { hostPressure: true }),
				// T3 0.1.14: "Move to project" and "Continue without project" in the thread menu (`threads.moveWorkspace`).
				threadWorkspaceMoves: true,
				// Attachments only where they can be kept (`attachT3`'s `attachmentsDir`).
				...(attachments === undefined ? {} : { attachmentUploads: true, fileAttachments: { maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES } }),
				// Dictation: T3 offers this environment as a transcription destination only when one is configured.
				...(dictation === undefined ? {} : { voiceTranscription: true, voicePcm16: true }),
			},
		});
}


/** The browser session cookie's name (T3's `SessionStore.cookieName`): the same-origin web app authenticates every
 * call — HTTP and the WS ticket — with it, since a page served from this origin sends cookies, not a bearer. */
const SESSION_COOKIE_NAME = "pi_durable_t3_session";

export const authDescriptor: ServerConfig["auth"] = {
	policy: "remote-reachable",
	bootstrapMethods: ["one-time-token"],
	sessionMethods: ["bearer-access-token", "browser-session-cookie"],
	sessionCookieName: SESSION_COOKIE_NAME,
};

/** A browser session cookie: `HttpOnly`, `Path=/`, `SameSite=Lax`, and the session's expiry — exactly the cookie
 * T3 sets (`Cookies.set` with `sessionCookieOptions`), so a re-pair replaces it in place. `Secure` when the request
 * came over HTTPS, which here means a proxy that terminates TLS and says so in `X-Forwarded-Proto` (T3 0.1.11); a
 * plain http listener on a LAN still needs the cookie without it. */
function sessionCookieHeader(token: string, expiresAtMs: number, secure: boolean): string {
	return `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Expires=${new Date(expiresAtMs).toUTCString()}${secure ? "; Secure" : ""}`;
}

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

// ── Static web app (T3's `layerStaticAndDevRoute`, faithful for a built client with no dev server): a built T3 web
// app served at `/`, with the SPA fallback to `index.html` for app routes. The API, `/ws`, `/.well-known`, `/oauth`,
// `/api` routes are registered more specifically, so the router's specificity makes them win — exactly
// how T3 layers its `GET *` static route behind the API. Caching, the `W/` ETag and `If-None-Match`/`If-Modified-Since` revalidation are replicated from `apps/server/src/http.ts`.

/** T3's `openStaticFile`: a real file → its stats; a directory or a miss → `undefined` (the caller falls back). */
function openStaticFile(filePath: string) {
	try {
		const info = statSync(filePath);
		return info.isFile() ? info : undefined;
	} catch {
		return undefined;
	}
}

/** What a browser is told by a host that serves no web app, at any page's address. */
const NO_WEB_APP = "This host serves no web app, so there is no page here. T3's desktop and phone apps connect to it.";

// The app can approve agents and start threads in one click, so no other site may frame it.
const SPA_FRAME_HEADERS = {
	"Content-Security-Policy": "frame-ancestors 'none'",
	"X-Frame-Options": "DENY",
};

function makeStaticHandler(staticDir: string) {
	const staticRoot = resolve(staticDir);
	const isWithinStaticRoot = (candidate: string) =>
		candidate === staticRoot ||
		candidate.startsWith(staticRoot.endsWith(sep) ? staticRoot : `${staticRoot}${sep}`);
	return (request: HttpServerRequest.HttpServerRequest): HttpServerResponse.HttpServerResponse => {
		const pathname = decodeURIComponent(new URL(request.url, "http://bridge").pathname);
		const staticRequestPath = pathname === "/" ? "/index.html" : pathname;
		const rawStaticRelativePath = staticRequestPath.replace(/^[/\\]+/, "");
		const hasRawLeadingParentSegment = rawStaticRelativePath.startsWith("..");
		const staticRelativePath = normalize(rawStaticRelativePath).replace(/^[/\\]+/, "");
		const hasPathTraversalSegment = staticRelativePath.startsWith("..");
		if (staticRelativePath.length === 0 || hasRawLeadingParentSegment || hasPathTraversalSegment || staticRelativePath.includes("\0") ) {
			return HttpServerResponse.text("Invalid static file path", { status: 400 });
		}

		let filePath = resolve(staticRoot, staticRelativePath);
		if (!isWithinStaticRoot(filePath))
			return HttpServerResponse.text("Invalid static file path", { status: 400 });

		// An extension-less path names a directory route ("/settings") → serve that directory's index.html.
		if (!extname(filePath)) {
			filePath = resolve(filePath, "index.html");
			if (!isWithinStaticRoot(filePath))
				return HttpServerResponse.text("Invalid static file path", { status: 400 });
		}

		// A miss falls back to the app shell (the SPA renders the route client-side); a missing shell is a plain 404.
		let info = openStaticFile(filePath);
		if (info === undefined) {
			filePath = resolve(staticRoot, "index.html");
			info = openStaticFile(filePath);
			if (info === undefined)
				return HttpServerResponse.text("Not Found", { status: 404 });
		}

		const mimeType = Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
		const isHtml = mimeType === "text/html";

		// T3's immutable-asset rule keys on the build's `.vite/manifest.json`, which T3's released client does not ship, so
		// T3 serves it all `no-cache` with validators; so does this host.
		const headers: Record<string, string> = { "cache-control": "no-cache", ...(isHtml ? SPA_FRAME_HEADERS : {}) };
		// Deployments can preserve HTML size and mtime while changing its bundle URLs, so HTML carries no validator.
		const modifiedAt = isHtml ? undefined : info.mtime;
		const etag = modifiedAt
			? `W/"${info.size.toString(16)}-${modifiedAt.getTime().toString(16)}"`
			: undefined;
		if (etag !== undefined && modifiedAt !== undefined) {
			headers.etag = etag;
			headers["last-modified"] = modifiedAt.toUTCString();
		}

		// `If-None-Match` (weak comparison) takes precedence over dates; only non-HTML (which carries a validator) revalidates.
		const ifNoneMatch = request.headers["if-none-match"];
		const ifModifiedSince = request.headers["if-modified-since"];
		const unchanged =
			ifNoneMatch !== undefined
				? ifNoneMatch.split(",").some((value) => {
						const candidate = value.trim();
						return (candidate === "*" || (etag !== undefined && candidate.replace(/^W\//i, "") === etag.slice(2)) );
					})
				: ifModifiedSince !== undefined &&
					modifiedAt !== undefined &&
					Date.parse(modifiedAt.toUTCString()) <= Date.parse(ifModifiedSince);
		if (!isHtml && unchanged) {
			return HttpServerResponse.empty({ status: 304, headers: { ...headers, vary: "Accept-Encoding" } });
		}

		const contentType = isHtml ? "text/html; charset=utf-8" : mimeType;
		return HttpServerResponse.stream(Stream.fromReadableStream({ evaluate: () => Readable.toWeb(createReadStream(filePath)), onError: (error) => error }), { headers, contentType, contentLength: info.size });
	};
}

export function makeServerLayer(deps: {
	bridge: Bridge;
	auth: AuthStore;
	catalog: ModelCatalog;
	log: Logger;
	httpServer: Server;
	attachments: Attachments | undefined;
	assets: WorkspaceAssets;
	scheduledTasks: ScheduledTasks;
	automations: Automations;
	files: WorkspaceFiles;
	preview: PreviewSessions | undefined;
	terminal: TerminalSessions;
	dictation?: DictationConfig;
	secretRequests: SecretRequests;
	userNotifications: UserNotifications | undefined;
}) {
	const { bridge, auth, log, httpServer, attachments, assets, preview, dictation, userNotifications } = deps;
	const descriptor = makeDescriptor(bridge, auth, preview, attachments, dictation);
	const rpcLayer = makeRpcLayer({ bridge, files: deps.files, catalog: deps.catalog, descriptor, authDescriptor, auth, log, attachments, assets, scheduledTasks: deps.scheduledTasks, preview, terminal: deps.terminal, secretRequests: deps.secretRequests, userNotifications });
	const pairingLimit = new PairingRateLimit();
	// The built web app, when configured. A host that serves none says so to a browser that asks for a page: its own
	// address, a pairing link opened by habit, or the page an MCP client's sign-in sends the user to approve it on
	// (`/connect-agent`, the web app's).
	const staticHandler = bridge.config.staticDir === undefined ? (_request: HttpServerRequest.HttpServerRequest) => HttpServerResponse.text(NO_WEB_APP, { status: 404 }) : makeStaticHandler(bridge.config.staticDir);

	// No `Host` check, like T3 (its server reads `request.headers.host` nowhere in a guard: the only `Host` use is the
	// cookie's same-origin rule below). Auth is the boundary: every route that is not public needs a credential, so a
	// page that rebinds a hostname onto this listener reaches only the public surface and the pairing rate limit.

	// A browser session cookie is a credential a page can ride, so — like T3 (`EnvironmentAuth.isBrowserOriginAllowed`) —
	// it authenticates ONLY a same-origin request: an absent `Origin` (a same-origin GET, a non-browser client), a
	// `Sec-Fetch-Site: same-origin`, or an `Origin` whose host is this request's host (directly or behind a proxy).
	const cookieOriginAllowed = (request: HttpServerRequest.HttpServerRequest): boolean => {
		const origin = request.headers.origin;
		if (origin === undefined) return true;
		if (request.headers["sec-fetch-site"] === "same-origin") return true;
		let originHost: string;
		try {
			originHost = new URL(origin).host.toLowerCase();
		} catch {
			return false;
		}
		if (originHost === "") return false;
		const firstHost = (value: string | undefined) =>
			value === undefined
				? undefined
				: value.split(",")[0]!.trim().toLowerCase();
		return (originHost === firstHost(request.headers.host) || originHost === firstHost(request.headers["x-forwarded-host"]) );
	};

	// A request's session: a bearer access token, else the browser session cookie (same-origin only). The web app
	// served from this origin sends the cookie on every call; a foreign client (the desktop app) sends the bearer. A
	// request that offers `Authorization: DPoP` has none, whatever else it carries: no session here is bound to a key.
	const resolveSession = (request: HttpServerRequest.HttpServerRequest) => {
		if (offersDpop(request.headers.authorization)) return undefined;
		const bearer = auth.verifyBearer(request.headers.authorization);
		if (bearer !== undefined) return bearer;
		const cookie = request.cookies[SESSION_COOKIE_NAME];
		if (cookie === undefined || !cookieOriginAllowed(request)) return undefined;
		return auth.verifySessionToken(cookie);
	};

	// A media request (WebSocket or `<img>`) authenticates like the `/ws` upgrade: a ticket, else the bearer/cookie
	// session. T3's preview stream uses a media ticket minted over authenticated HTTP, the same one for every socket.
	const resolveMediaSession = (request: HttpServerRequest.HttpServerRequest): ReturnType<typeof resolveSession> => {
		const url = new URL(request.url, "http://bridge");
		const ticketHash = auth.consumeTicket(url.searchParams.get("wsTicket"), "media");
		if (ticketHash !== undefined) {
			const session = auth.sessionOfTokenHash(ticketHash);
			return session;
		}
		return resolveSession(request);
	};

	// Linked environments are refused here by name (no links), and T3 0.1.16 moved the switch to a managed policy file
	// this host has none of: nothing is linked, so peer links are never enabled.
	const linksEnabled = () => false;
	const mcpOAuth = new McpOAuth(auth, { linksEnabled });

	const apiLayer = makeHttpApiLayer({
		scheduledTasks: deps.scheduledTasks,
		mcpOAuth,
		bridge,
		auth,
		log,
		descriptor,
		authDescriptor,
		pairingLimit,
		resolveSession,
		sessionCookie: sessionCookieHeader,
		sessionCookieName: SESSION_COOKIE_NAME,
		preview,
		...(dictation === undefined ? {} : { dictation }),
	});

	// T3's orchestrator MCP server over this host's threads (`mcp.ts`).
	const mcpLayer = makeMcpLayer({ bridge, ops: new ThreadOps(bridge, auth.environmentId, log, deps.scheduledTasks), log, version: SERVER_VERSION, resolveClient: (request) => auth.verifyMcpClient(request.headers.authorization), originOf: requestOrigin, linksEnabled, environmentId: auth.environmentId });

	// Automation webhooks: the token in the path is the credential; raw body so signatures can be checked over it.
	const automationHook = (request: HttpServerRequest.HttpServerRequest) =>
		Effect.gen(function* () {
			const route = yield* HttpRouter.params;
			const automation = route.automation ?? "";
			const hook = route.hook ?? "";
			const token = route.token ?? "";
			const contentLength = Number(request.headers["content-length"] ?? "0");
			if (!Number.isFinite(contentLength) || contentLength > WEBHOOK_MAX_BODY_BYTES) return HttpServerResponse.jsonUnsafe({ error: "body_too_large" }, { status: 413, headers: { "x-t3-hook-outcome": "body_too_large" } });
			const read = yield* request.arrayBuffer.pipe(
				Effect.map((buffer) => new Uint8Array(buffer)),
				Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(WEBHOOK_MAX_BODY_BYTES)),
				Effect.option,
			);
			const body = Option.isNone(read) ? undefined : read.value;
			if (body === undefined || body.byteLength > WEBHOOK_MAX_BODY_BYTES) return HttpServerResponse.jsonUnsafe({ error: "body_too_large" }, { status: 413, headers: { "x-t3-hook-outcome": "body_too_large" } });
			const headers: Record<string, string> = {};
			for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string" && name.toLowerCase() !== "cookie") headers[name.toLowerCase()] = value;
			const queryIndex = request.url.indexOf("?");
			const result = yield* Effect.promise(() =>
				deps.automations.triggerWebhook({
					automation,
					hook,
					token,
					method: request.method,
					path: `${AUTOMATION_HOOK_ROUTE_PREFIX}/${encodeURIComponent(automation)}/${encodeURIComponent(hook)}`,
					query: queryIndex === -1 ? "" : request.url.slice(queryIndex + 1),
					headers,
					body,
					bodyText: new TextDecoder().decode(body),
				}).catch((error: unknown) => {
					log.warn("automation webhook failed", { automation, hook, error: messageOf(error) });
					return { _tag: "error" as const };
				}),
			);
			switch (result._tag) {
				case "accepted":
					return HttpServerResponse.jsonUnsafe({ deliveryId: result.deliveryId }, { status: 202, headers: { "x-t3-hook-outcome": result.outcome } });
				case "not_found":
					return HttpServerResponse.jsonUnsafe({ error: "hook_not_found" }, { status: 404, headers: { "x-t3-hook-outcome": "not_found" } });
				case "disabled":
					return HttpServerResponse.jsonUnsafe({ error: "hook_disabled" }, { status: 409, headers: { "x-t3-hook-outcome": "disabled" } });
				case "rejected_signature":
					return HttpServerResponse.jsonUnsafe({ error: "invalid_signature" }, { status: 401, headers: { "x-t3-hook-outcome": "rejected_signature" } });
				case "error":
					return HttpServerResponse.jsonUnsafe({ error: "internal_error" }, { status: 500, headers: { "x-t3-hook-outcome": "error" } });
			}
		});

	const routes = Layer.mergeAll(
		// The web app sends its traces here (T3's `layerOtlpTracesProxyRoute`). This host exports no traces, which is T3's
		// answer with no OTLP endpoint configured: the caller must hold `orchestration:operate`, and the batch is dropped.
		HttpRouter.add(
			"POST",
			"/api/observability/v1/traces",
			Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest;
				const session = resolveSession(request);
				if (session === undefined) {
					const presented = request.headers.authorization !== undefined || request.cookies[SESSION_COOKIE_NAME] !== undefined;
					return yield* HttpServerResponse.schemaJson(EnvironmentAuthInvalidError)(
						new EnvironmentAuthInvalidError({ code: "auth_invalid", reason: presented ? "invalid_credential" : "missing_credential", ...(offersDpop(request.headers.authorization) ? { dpopFailureReason: "invalid_proof" } : {}), traceId: randomUUID() }),
						{ status: 401 },
					).pipe(Effect.orDie);
				}
				if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
					return yield* HttpServerResponse.schemaJson(EnvironmentScopeRequiredError)(
						new EnvironmentScopeRequiredError({ code: "insufficient_scope", ...authScopeRequiredResponse(AuthOrchestrationOperateScope), traceId: randomUUID() }),
						{ status: 403 },
					).pipe(Effect.orDie);
				}
				return HttpServerResponse.empty({ status: 204 });
			}),
		),
		// The asset route (T3's `layerAssetRoute`): serve a signed attachment URL's bytes. The signature in the URL is
		// the credential — no bearer — so a browser `<img>` (which sends no auth header) loads it. Resolve verifies
		// signature + expiry, and that the file exists; anything else is the 404 T3 answers for a missing asset.
		HttpRouter.add(
			"GET",
			"/api/assets/*",
			Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest;
				const path = new URL(request.url, "http://bridge").pathname;
				const suffix = path.slice("/api/assets/".length);
				const slash = suffix.indexOf("/");
				if (slash <= 0) return HttpServerResponse.text("Not Found", { status: 404 });
				const token = suffix.slice(0, slash);
				const filename = decodeURIComponent(suffix.slice(slash + 1));
				const attachment = attachments === undefined ? null : yield* Effect.promise(() => attachments.resolveAsset(token, filename).catch(() => null));
				const asset = attachment ?? (yield* Effect.promise(() => assets.resolve(token, filename).catch(() => null)));
				if (asset === null) return HttpServerResponse.text("Not Found", { status: 404 });
				const renderIntent = "renderIntent" in asset ? asset.renderIntent : undefined;
				const served = assetResponse(asset.mimeType, renderIntent);
				const download = "download" in asset && asset.download === true;
				const headers = download ? { ...served.headers, ...contentDisposition(asset.fileName) } : served.headers;
				const html = served.contentType === "text/html; charset=utf-8";
				// T3's page preview ends with the script that reports and restores its scroll position across the reload that
				// follows each workspace change; a page too large for T3 to buffer (`readMcpAppHtml`'s limit) is served as is.
				const scroll = renderIntent === "file-preview" && html && asset.bytes.byteLength <= MCP_APP_MAX_HTML_BYTES + 128 * 1024;
				// T3 0.1.14: otherwise an HTML asset opened fullscreen (`?t3-fullscreen`) gets the script that hands Escape back to
				// the app.
				const escape = !scroll && html && new URL(request.url, "http://bridge").searchParams.has(HTML_RENDER_FULLSCREEN_PARAM);
				const script = scroll ? FILE_PREVIEW_SCROLL_SCRIPT : escape ? HTML_RENDER_ESCAPE_SCRIPT : undefined;
				return HttpServerResponse.uint8Array(script === undefined ? asset.bytes : Buffer.concat([asset.bytes, Buffer.from(script)]), { contentType: served.contentType, headers });
			}),
		),
		// The upload route (T3's `AttachmentUpload`): the signed URL is the credential, and the POST body is the file's
		// exact bytes. The minted claims fix the id, mime type, and size, so this cannot write arbitrary content.
		HttpRouter.add(
			"POST",
			`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`,
			Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest;
				const path = new URL(request.url, "http://bridge").pathname;
				const token = path.slice(ATTACHMENT_UPLOAD_ROUTE_PREFIX.length + 1);
				if (attachments === undefined) return HttpServerResponse.text("Not Found", { status: 404 });
				// T3's order: the URL first, then a body no larger than the URL claims.
				const checked = attachments.uploadClaims(token);
				if (!checked.ok) return HttpServerResponse.text(checked.detail, { status: checked.status });
				const { claims } = checked;
				const contentLengthHeader = request.headers["content-length"];
				if (contentLengthHeader !== undefined && (!Number.isInteger(Number(contentLengthHeader)) || Number(contentLengthHeader) !== claims.sizeBytes)) {
					return HttpServerResponse.text("Content-Length must match the upload size.", { status: 400 });
				}
				// Keep the request stream in the route scope until the response is sent.
				const bodyPull = yield* Stream.toPull(request.stream);
				let receivedBytes = 0;
				const chunks = yield* Stream.fromPull(Effect.succeed(bodyPull)).pipe(
					Stream.takeWhile((chunk) => {
						receivedBytes += chunk.byteLength;
						return receivedBytes <= claims.sizeBytes;
					}),
					Stream.runCollect,
					Effect.orElseSucceed(() => []),
				);
				if (receivedBytes !== claims.sizeBytes) return HttpServerResponse.text(`Body was ${receivedBytes} bytes, expected ${claims.sizeBytes}.`, { status: 400 });
				const stored = attachments.storeUpload(token, Buffer.concat(chunks));
				return stored.ok ? HttpServerResponse.empty({ status: 204 }) : HttpServerResponse.text(stored.detail, { status: stored.status });
			}),
		),
		...(preview === undefined ? [] : [HttpRouter.add("GET", "/api/preview-stream/*", makePreviewStreamHandler({ auth, preview, resolveSession: resolveMediaSession, sessionCookieName: SESSION_COOKIE_NAME, log }))]),
		...(dictation === undefined ? [] : [HttpRouter.add("GET", SPEECH_STREAM_PATH, Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest;
			const url = new URL(request.url, "http://bridge");
			const tokenHash = auth.consumeTicket(url.searchParams.get("wsTicket"), "media") ?? resolveSession(request)?.hash;
			const session = tokenHash === undefined ? undefined : auth.sessionOfTokenHash(tokenHash);
			if (session === undefined || !session.scopes.includes(AuthOrchestrationOperateScope)) return HttpServerResponse.empty({ status: 401 });
			const socket = yield* request.upgrade;
			yield* runDictationSocket(socket, dictation).pipe(Effect.scoped, Effect.catch(() => Effect.void));
			return HttpServerResponse.empty();
		}))]),
		HttpRouter.add(
			"GET",
			"/ws",
			Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest;
				const url = new URL(request.url, "http://bridge");
				if (url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) !== String(ORCHESTRATION_PROTOCOL_VERSION)) {
					return json(
						{
							code: "orchestration_protocol_incompatible",
							message: `Update this client to one that supports orchestration protocol ${ORCHESTRATION_PROTOCOL_VERSION}.`,
							orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
						},
						426,
					);
				}
				// A session for the upgrade: a one-shot ticket (a bearer client that cannot set WS headers), else the
				// session credential (the same-origin web app upgrades directly, sending its cookie) — T3's
				// `authenticateWebSocketUpgrade`, which accepts a cookie as well as a bearer/ticket.
				const tokenHash = auth.consumeTicket(url.searchParams.get("wsTicket"), "rpc") ?? resolveSession(request)?.hash;
				if (tokenHash === undefined) {
					const presented = url.searchParams.has("wsTicket") || request.headers.authorization !== undefined || request.cookies[SESSION_COOKIE_NAME] !== undefined;
					return yield* HttpServerResponse.schemaJson(EnvironmentAuthInvalidError)(
						new EnvironmentAuthInvalidError({ code: "auth_invalid", reason: presented ? "invalid_credential" : "missing_credential", ...(offersDpop(request.headers.authorization) ? { dpopFailureReason: "invalid_proof" } : {}), traceId: randomUUID() }),
						{ status: 401 },
					).pipe(Effect.orDie);
				}
				const connectedAt = Date.now();
				// The socket's own name: what its client reports of itself is kept under it, and dropped with it.
				const connectionId = randomUUID();
				// The socket's session: the Connections list marks this client `current`, and the access stream filters by it.
				const session = auth.sessionOfTokenHash(tokenHash);
				const sessionId = session?.id ?? "";
				// The client fields make a disconnect attributable: mobile crashes and reconnects otherwise look identical.
				const client = {
					sessionId,
					...(session?.label === undefined ? {} : { label: session.label }),
					...(session?.deviceType === undefined ? {} : { deviceType: session.deviceType }),
					...(session?.os === undefined ? {} : { os: session.os }),
					...(session?.browser === undefined ? {} : { browser: session.browser }),
				};
				log.info("client connected", client);
				// `connected` is the live-socket count in the store: mark this one on acquire, drop it on release (the stream
				// pushes the connect/disconnect so the Connections list updates without a re-poll).
				const connection = yield* Effect.acquireUseRelease(
					Effect.sync(() => auth.markConnected(tokenHash)),
					() =>
						Effect.gen(function* () {
							const httpEffect = yield* Effect.gen(function* () {
								const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
								// `CurrentAuthSession` is provided OUTSIDE `Effect.provide(rpcLayer)`: the rpc layer's handlers
								// (the access stream) require it, so the layer must launch with it in context — not have it injected
								// downstream of where the layer is built.
								yield* RpcServer.make(WsRpcGroup, { disableTracing: true, disableFatalDefects: true } as Any).pipe(
									Effect.provideService(RpcServer.Protocol, protocol),
									Effect.provide(rpcLayer),
									Effect.provideService(CurrentAuthSession, { sessionId, scopes: session?.scopes ?? [], connectionId }),
									Effect.forkScoped,
								);
								return httpEffect;
							}).pipe(Effect.provide(RpcSerialization.layerJson));
							// A client whose bearer token stops being active — it expires, is revoked from the Connections list, or
							// has `auth.json` edited out — loses its live WebSocket: a token cannot buy a connection after it is gone.
							const revoked = Effect.gen(function* () {
								while (auth.isTokenActive(tokenHash)) yield* Effect.sleep("2 seconds");
								log.info("token no longer active; closing WebSocket");
							});
							// T3 0.1.9: a client asks (`?frameParts`) for large frames in parts small enough to arrive on a slow link
							// before its liveness timeout runs out; it joins them again. Since 0.1.12 every socket also sends a heartbeat
							// frame every 20 seconds (`withSocketHeartbeat`), as a reverse proxy closes one that is quiet for a minute.
							// The RPC server upgrades the request itself, so its socket is wrapped through the request it reads (T3's
							// `ws.ts`).
							const splitFrames = url.searchParams.has(SOCKET_FRAME_PARTS_QUERY_PARAM);
							const framed = httpEffect.pipe(
								Effect.provideService(
									HttpServerRequest.HttpServerRequest,
									Object.create(request, { upgrade: { value: Effect.map(request.upgrade, (socket) => withSocketHeartbeat(splitFrames ? splitLargeSocketFrames(socket) : socket)) } }) as HttpServerRequest.HttpServerRequest,
								),
							);
							return yield* Effect.raceFirst(framed, revoked.pipe(Effect.as(HttpServerResponse.empty({ status: 401 }))));
						}),
					() => Effect.sync(() => {
						auth.markDisconnected(tokenHash);
						userNotifications?.disconnected(connectionId);
						log.info("client disconnected", { ...client, durationMs: Date.now() - connectedAt });
						log.info("memory", bridge.memory());
					}),
				);
				return connection;
			}),
		),
		// What `/tree`'s page posts to, and the integrator's own routes (`HostRoute`): web-standard handlers, public,
		// checked by themselves.
		...[{ method: "POST" as const, path: THREAD_NAV_PATH, handle: (request: Request) => bridge.navigator.handle(request) }, ...(bridge.config.routes ?? [])].map((route) =>
			HttpRouter.add(
				route.method,
				route.path,
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest;
					const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);
					const response = yield* Effect.promise(() =>
						route.handle(web).catch((error: unknown) => {
							log.warn("host route failed", { path: route.path, error: messageOf(error) });
							return new Response("Internal error", { status: 500 });
						}),
					);
					return HttpServerResponse.fromWeb(response);
				}),
			),
		),
		// The built web app, added last: the router's specificity makes every route above win, so this `GET *` is reached
		// automation webhooks: /api/automation-hooks/<automation>/<hook>/<token>, raw body for signatures
		...(["POST", "PUT", "PATCH", "GET"] as const).map((method) => HttpRouter.add(method, `${AUTOMATION_HOOK_ROUTE_PREFIX}/:automation/:hook/:token`, (request: HttpServerRequest.HttpServerRequest) => automationHook(request))),
		// only for app routes and asset files.
		HttpRouter.add("GET", "*", Effect.map(HttpServerRequest.HttpServerRequest, (request) => staticHandler(request))),
	);

	const browserCors = HttpMiddleware.cors({
		allowedOrigins: bridge.config.corsOrigins,
		allowedMethods: ["GET", "POST", "OPTIONS"],
		allowedHeaders: ["authorization", "content-type", "dpop", "b3", "traceparent", ORCHESTRATION_PROTOCOL_HEADER],
		maxAge: 600,
	});
	// As T3's `layerBrowserApiCors`: `/mcp` refuses every browser origin itself (`mcp.ts`), preflights included, so the
	// CORS layer does not answer for it.
	const cors = HttpRouter.middleware(
		(httpEffect) => {
			const withCors = browserCors(httpEffect);
			return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => (request.url.split("?", 1)[0] === "/mcp" ? httpEffect : withCors));
		},
		{ global: true },
	);

	// As T3's server (`layerHttpCompression`, and `websocket: { perMessageDeflate: true }` in its `server.ts`): HTTP
	// answers are compressed when the client accepts it, and the socket's frames share one compression window, which is
	// what makes a stream of updates that each repeat most of the last one cheap to send.
	const compression = HttpRouter.middleware(HttpMiddleware.compression(), { global: true });

	return HttpRouter.serve(Layer.mergeAll(routes, apiLayer, mcpLayer, cors, compression) as Any, { disableLogger: true }).pipe(
		Layer.provide(NodeHttpServer.layer(() => httpServer, { host: bridge.config.host, port: bridge.config.port, websocket: { perMessageDeflate: true } })),
	);
}
