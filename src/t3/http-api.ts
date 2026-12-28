// T3's HTTP API (`EnvironmentHttpApi` in the contracts), implemented group by group the way T3's server does
// (apps/server/src/{http,auth/http,orchestration-v2/http,project/http}.ts). The contract decodes every request and
// encodes every answer and every error, so a route here cannot drift from the HttpApi client the web app calls it with.
// An endpoint this host does not serve answers 404, as an unregistered route would, and is logged.
import { randomUUID } from "node:crypto";
import { isIP, isIPv4 } from "node:net";
import {
	AuthAccessTokenType,
	AuthAccessWriteScope,
	AuthGrantScope,
	AuthMcpApprovalError,
	type AuthMcpAuthorizationRequest,
	AuthMcpClientAccess,
	AuthMcpClientRegistration,
	AuthMcpRegistrationError,
	AuthMcpTokenError,
	mcpClientScopes,
	AuthOrchestrationOperateScope,
	AuthOrchestrationReadScope,
	AuthPreviewOperateScope,
	AuthSessionId,
	AuthStandardClientScopes,
	authScopeRequiredResponse,
	authScopeResponse,
	type AuthEnvironmentScope,
	EnvironmentAuthenticatedAuth,
	EnvironmentVoiceBodyLimit,
	EnvironmentAuthenticatedPrincipal,
	type DpopFailureReason,
	EnvironmentAuthInvalidError,
	EnvironmentHttpApi,
	EnvironmentId,
	EnvironmentInternalError,
	type EnvironmentInternalErrorReason,
	EnvironmentOperationForbiddenError,
	EnvironmentRequestInvalidError,
	type EnvironmentRequestInvalidReason,
	EnvironmentResourceNotFoundError,
	EnvironmentScopeRequiredError,
	type ExecutionEnvironmentDescriptor,
	PROVIDER_SEND_TURN_MAX_FILE_BYTES,
	PullRequestUnavailableError,
	requiredScopesForProjectMutation,
	type ServerConfig,
	ThreadId,
} from "@t3tools/contracts";
import { parseOAuthScope } from "@t3tools/shared/oauthScope";
import {
	type AuthorizationParams,
	authorizationServerMetadata,
	type McpOAuth,
	type McpOAuthClient,
	McpOAuthRedirectError,
	type McpRegistrationRefusal,
	McpTokenRefusal,
	protectedResourceMetadata,
	redirectForError,
	urlsFor,
} from "./mcp-oauth.ts";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import { httpShellSnapshot } from "./shell-stream.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpEffect from "effect/http/HttpEffect";
import * as ByteSize from "effect/ByteSize";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type { ScheduledTasks } from "./scheduled-tasks.ts";
import { WEBHOOK_MAX_BODY_BYTES, WEBHOOK_ROUTE_PREFIX } from "./task-webhooks.ts";
import type { DictationConfig } from "../dictation-config.ts";
import { decodeSpeechPcmRequestRaw, dictationModels, dictationStatus, transcribeDictation } from "./dictation.ts";
import type { PreviewSessions } from "./preview.ts";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { ProjectConflict, ProjectIdConflict } from "../registry.ts";
import { type AuthStore, offersDpop, type PairingRateLimit, type StoredToken, type TicketUse } from "./auth.ts";
import { type Bridge, CommandError } from "./bridge.ts";
import { deriveAuthClientMetadata } from "./client-metadata.ts";
import type { Logger } from "./logging.ts";
import { InvalidThreadHistoryCursorError, compactHistoryPageForWire, decodeThreadHistoryCursor, projectThreadProjectionForWire, projectedRowEncodedBytes, renderMcpOAuthErrorPage, dedupeHistoryPageBodies } from "./t3-server.ts";
import { boundedSnapshot, historyPage } from "./thread-stream.ts";
import { messageOf } from "../host-errors.ts";

interface HttpApiDeps {
	readonly bridge: Bridge;
	readonly auth: AuthStore;
	readonly log: Logger;
	readonly descriptor: () => ExecutionEnvironmentDescriptor;
	readonly authDescriptor: ServerConfig["auth"];
	readonly pairingLimit: PairingRateLimit;
	/** The request's session: a bearer token, else the same-origin browser session cookie. */
	readonly resolveSession: (request: HttpServerRequest.HttpServerRequest) => StoredToken | undefined;
	/** The browser session cookie for a session token. */
	readonly sessionCookie: (token: string, expiresAtMs: number, secure: boolean) => string;
	readonly sessionCookieName: string;
	readonly mcpOAuth: McpOAuth;
	readonly scheduledTasks: ScheduledTasks;
	/** T3 0.1.17's `/api/preview/open` (terminal browser links); undefined when this host has no preview. */
	readonly preview?: PreviewSessions;
	/** T3's dictation destination; undefined when the host is not offered as one. */
	readonly dictation?: DictationConfig;
}

/** The web app's page that asks the user to approve an MCP client. */
const APPROVAL_PAGE_PATH = "/connect-agent";
/** T3's headers for the sign-in error page. */
const OAUTH_PAGE_HEADERS = {
	"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
	"x-frame-options": "DENY",
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
};

/** The request's origin, as T3's `requestUrls` reads it (`HttpServerRequest.toURL`). */
export const requestOrigin = (request: HttpServerRequest.HttpServerRequest): string =>
	Option.match(HttpServerRequest.toURL(request), { onNone: () => "http://localhost", onSome: (url) => url.origin });

// T3 stamps its errors with the request's trace id; this host has no tracing, so each error gets a fresh id to quote.
const traceId = () => randomUUID();
const authInvalid = (reason: "missing_credential" | "invalid_credential", dpopFailureReason?: DpopFailureReason) =>
	Effect.fail(new EnvironmentAuthInvalidError({ code: "auth_invalid", reason, ...(dpopFailureReason === undefined ? {} : { dpopFailureReason }), traceId: traceId() }));
const invalidRequest = (reason: EnvironmentRequestInvalidReason) => Effect.fail(new EnvironmentRequestInvalidError({ code: "invalid_request", reason, traceId: traceId() }));
const scopeRequired = (scope: AuthEnvironmentScope) => Effect.fail(new EnvironmentScopeRequiredError({ code: "insufficient_scope", ...authScopeRequiredResponse(scope), traceId: traceId() }));
const notFound = () => Effect.fail(new EnvironmentResourceNotFoundError({ code: "not_found", reason: "thread_not_found", traceId: traceId() }));

/** T3's credential response headers: an answer that carries a credential is never cached. */
const noStore = HttpEffect.appendPreResponseHandler((_request, response) => Effect.succeed(HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" })));

/** T3's `decodeClientRegistration`: the registration body, read as JSON and decoded by the contract's schema. */
const decodeClientRegistration = Schema.decodeUnknownEffect(Schema.fromJsonString(AuthMcpClientRegistration));

/** T3's `normalizeIpAddress`: trimmed, empty as absent, an IPv4-mapped IPv6 address as its IPv4 form. */
const normalizeIpAddress = (value: string | undefined): string | undefined => {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	return trimmed.startsWith("::ffff:") ? trimmed.slice("::ffff:".length) : trimmed;
};

/** The scope check every authenticated handler starts with (T3's `requireEnvironmentScope`). */
const requireScope = (scope: AuthEnvironmentScope) =>
	Effect.flatMap(EnvironmentAuthenticatedPrincipal, (principal) => (principal.scopes.has(scope) ? Effect.succeed(principal) : scopeRequired(scope)));

/** @internal */
export function makeHttpApiLayer(deps: HttpApiDeps) {
	const { bridge, auth, log } = deps;

	const internal = (reason: EnvironmentInternalErrorReason, cause: unknown): Effect.Effect<never, EnvironmentInternalError> =>
		Effect.sync(() => log.warn("environment api operation failed", { reason, error: messageOf(cause) })).pipe(
			Effect.andThen(Effect.fail(new EnvironmentInternalError({ code: "internal_error", reason, traceId: traceId() }))),
		);

	/** An endpoint this host does not serve: the 404 an unregistered route would answer, and a log line saying which. */
	const unsupported = (endpoint: string) =>
		Effect.sync(() => {
			log.info("unsupported HTTP endpoint", { endpoint });
			return HttpServerResponse.text("Not Found", { status: 404 });
		});

	// T3's `layerAuthenticatedAuth`: the session or the contract's 401, and the principal for the handler.
	const authenticatedAuth = Layer.succeed(EnvironmentAuthenticatedAuth, (httpEffect) =>
		Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest;
			const token = deps.resolveSession(request);
			if (token === undefined) {
				const presented = request.headers.authorization !== undefined || request.cookies[deps.sessionCookieName] !== undefined;
				return yield* authInvalid(presented ? "invalid_credential" : "missing_credential", offersDpop(request.headers.authorization) ? "invalid_proof" : undefined);
			}
			return yield* httpEffect.pipe(
				Effect.provideService(EnvironmentAuthenticatedPrincipal, {
					sessionId: AuthSessionId.make(token.id),
					subject: token.subject,
					method: token.method,
					scopes: new Set(token.scopes as AuthEnvironmentScope[]),
					expiresAt: DateTime.makeUnsafe(token.expiresAt),
				}),
			);
		}),
	);

	/** The socket's address keys the pairing limiter, never a header (design.md). */
	const addressOf = (request: HttpServerRequest.HttpServerRequest) => Option.getOrElse(request.remoteAddress, () => "unknown");
	/** A wrong pairing code from an address: counted, or past the limit answered with a plain 429 (T3 has no limiter; the
	 * contract has no answer for it). Only a wrong code: one that is right pairs however many wrong ones came from its
	 * address, which behind a proxy is every caller's. Counted here, where the route is decided, so that every spelling
	 * of the path the router serves (a trailing slash, another case) is counted. */
	const wrongPairingCode = (address: string): HttpServerResponse.HttpServerResponse | undefined => {
		if (deps.pairingLimit.blocked(address)) {
			log.warn("pairing rate limited", { address });
			return HttpServerResponse.text("Too many pairing attempts; wait a minute.", { status: 429 });
		}
		deps.pairingLimit.fail(address);
		return undefined;
	};
	/** The address a session records for the device list (T3's `resolveClientIpAddress`): the socket's, or behind a proxy
	 * on loopback (Tailscale Serve) the last `X-Forwarded-For` entry, the one that proxy appended. Shown, never a key. */
	const clientAddressOf = (request: HttpServerRequest.HttpServerRequest): string | undefined => {
		const peer = normalizeIpAddress(Option.getOrUndefined(request.remoteAddress));
		if (peer === undefined || !((isIPv4(peer) && peer.startsWith("127.")) || peer === "::1")) return peer;
		const forwarded = normalizeIpAddress(request.headers["x-forwarded-for"]?.split(",").at(-1));
		return forwarded !== undefined && isIP(forwarded) !== 0 ? forwarded : peer;
	};

	const metadata = HttpApiBuilder.group(EnvironmentHttpApi, "metadata", (handlers) => handlers.handle("descriptor", () => Effect.sync(deps.descriptor)));

	const authGroup = HttpApiBuilder.group(EnvironmentHttpApi, "auth", (handlers) =>
		handlers
			.handle("session", () =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest;
					const token = deps.resolveSession(request);
					if (token === undefined) return { authenticated: false, auth: deps.authDescriptor, permissions: [] };
					return {
						authenticated: true,
						auth: deps.authDescriptor,
						...authScopeResponse(token.scopes as AuthEnvironmentScope[]),
						sessionMethod: token.method,
						expiresAt: DateTime.makeUnsafe(token.expiresAt),
					};
				}),
			)
			.handle("browserSession", ({ payload }) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest;
					const address = addressOf(request);
					// A re-pair in one browser replaces the session it is calling with (its own cookie), not a new row.
					const cookie = request.cookies[deps.sessionCookieName];
					const previous = cookie === undefined ? undefined : auth.verifySessionToken(cookie);
					const exchanged = auth.createBrowserSession(payload.credential, deriveAuthClientMetadata({ request, ipAddress: clientAddressOf(request) }), previous?.id);
					if (!("session" in exchanged)) {
						const limited = wrongPairingCode(address);
						if (limited !== undefined) return limited;
						log.warn("pairing rejected", { address, refused: exchanged.refused });
						return yield* authInvalid("invalid_credential");
					}
					const issued = exchanged.session;
					log.info("browser session paired", { label: issued.session.label ?? issued.session.deviceType });
					yield* HttpEffect.appendPreResponseHandler((_request, response) =>
						Effect.succeed(HttpServerResponse.setHeader(response, "set-cookie", deps.sessionCookie(issued.token, issued.session.expiresAt, requestOrigin(request).startsWith("https:")))),
					);
					yield* noStore;
					return {
						authenticated: true as const,
						...authScopeResponse(issued.scopes as AuthEnvironmentScope[]),
						sessionMethod: "browser-session-cookie" as const,
						expiresAt: DateTime.makeUnsafe(issued.session.expiresAt),
					};
				}),
			)
			.handle("token", ({ payload }) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest;
					const address = addressOf(request);
					const requested = payload.scope === undefined ? undefined : (parseOAuthScope(payload.scope)?.filter(Schema.is(AuthGrantScope)) ?? null);
					if (requested === null || requested?.length === 0) return yield* invalidRequest("invalid_scope");
					const presented = deriveAuthClientMetadata({
						request,
						ipAddress: clientAddressOf(request),
						presented: {
							...(payload.client_label ? { label: payload.client_label } : {}),
							...(payload.client_device_type ? { deviceType: payload.client_device_type } : {}),
							...(payload.client_os ? { os: payload.client_os } : {}),
						},
					});
					const exchanged = auth.exchange(payload.subject_token, presented, requested === undefined ? undefined : [...requested]);
					if (!("session" in exchanged)) {
						// A code refused for its scopes is a right code: not counted.
						if (exchanged.refused === "invalid-credential") {
							const limited = wrongPairingCode(address);
							if (limited !== undefined) return limited;
						}
						log.warn("pairing rejected", { address, refused: exchanged.refused });
						return yield* exchanged.refused === "scope-not-granted" ? invalidRequest("scope_not_granted") : authInvalid("invalid_credential");
					}
					const issued = exchanged.session;
					log.info("client paired", { label: issued.session.label ?? issued.session.deviceType });
					yield* noStore;
					return { access_token: issued.token, issued_token_type: AuthAccessTokenType, token_type: "Bearer" as const, expires_in: issued.expiresIn, scope: issued.scopes.join(" ") };
				}),
			)
			// The bare path is what clients before ticket audiences call: its one-shot ticket serves either route. `/:use`
			// names the route; a media ticket serves every media socket until it expires (`AuthStore.issueTicket`).
			.handle("webSocketTicket", () => issueTicket(undefined))
			.handle("webSocketTicketFor", ({ params }) => issueTicket(params.use))
			.handle("pairingCredential", ({ payload }) =>
				Effect.gen(function* () {
					const principal = yield* requireScope(AuthAccessWriteScope);
					// T3 0.1.9's app approval codes (`AUTO-…`): a code that approves one agent sign-in at one level. This host
					// mints none (the descriptor does not advertise `mcpApprovalCodes`, so T3 does not ask), and a plain pairing
					// code in its place would pair a whole client: refused, with the contract's nearest reason.
					if (payload.access !== undefined) {
						log.warn("refused a pairing code bound to an agent sign-in: `access` is not supported", { access: payload.access });
						return yield* invalidRequest("invalid_scope");
					}
					const delegated = payload.scopes ?? AuthStandardClientScopes;
					if (delegated.length === 0 || new Set<string>(delegated).size !== delegated.length) return yield* invalidRequest("invalid_scope");
					for (const scope of delegated) if (!principal.scopes.has(scope)) return yield* scopeRequired(scope);
					const issued = auth.createPairingLink({ scopes: [...delegated], ...(payload.label === undefined ? {} : { label: payload.label }) });
					return { id: issued.id, credential: issued.credential, ...(payload.label === undefined ? {} : { label: payload.label }), expiresAt: DateTime.makeUnsafe(issued.expiresAt) };
				}),
			)
			.handle("revokePairingLink", ({ payload }) => Effect.map(requireScope(AuthAccessWriteScope), () => ({ revoked: auth.revokePairingLink(payload.id) })))
			.handle("revokeClient", ({ payload }) =>
				Effect.gen(function* () {
					const principal = yield* requireScope(AuthAccessWriteScope);
					// A client cannot revoke the session it is calling with: the UI hides that row, and T3 refuses it.
					if (payload.sessionId === principal.sessionId) {
						return yield* Effect.fail(new EnvironmentOperationForbiddenError({ code: "operation_forbidden", reason: "current_session_revoke_not_allowed", traceId: traceId() }));
					}
					return { revoked: auth.revokeClientSession(payload.sessionId) };
				}),
			)
			.handle("revokeOtherClients", () => Effect.map(requireScope(AuthAccessWriteScope), (principal) => ({ revokedCount: auth.revokeOtherClientSessions(principal.sessionId) })))
			// T3 0.1.10's approval of T3 Connect devices. No device reaches this host through T3 Connect, so the access
			// snapshot names none and T3 shows nothing to approve or revoke.
			.handleRaw("approveConnectDevice", () => unsupported("auth.approveConnectDevice"))
			.handleRaw("revokeConnectDevice", () => unsupported("auth.revokeConnectDevice")),
	);

	const issueTicket = (use: TicketUse | undefined) => Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		const token = deps.resolveSession(request);
		if (token === undefined) return yield* internal("websocket_ticket_issuance_failed", new Error("the authenticated session went away"));
		const { ticket, expiresAt } = auth.issueTicket(token.hash, use);
		yield* noStore;
		return { ticket: Redacted.make(ticket), expiresAt: DateTime.makeUnsafe(expiresAt) };
	});

	// The thread routes bring the thread's stream up to date and answer at its sequence, so a subscription that resumes
	// after it is replayed exactly what it missed. An unknown thread is the contract's not-found.
	const streamOf = (threadId: ThreadId, reason: EnvironmentInternalErrorReason) =>
		Effect.gen(function* () {
			yield* requireScope(AuthOrchestrationReadScope);
			if (!bridge.hasThread(threadId)) return yield* notFound();
			return yield* Effect.tryPromise(() => bridge.streamSnapshot(threadId)).pipe(Effect.catch((error): Effect.Effect<never, EnvironmentInternalError | EnvironmentResourceNotFoundError> => (bridge.hasThread(threadId) ? internal(reason, error) : notFound())));
		});

	const orchestration = HttpApiBuilder.group(EnvironmentHttpApi, "orchestration", (handlers) =>
		handlers
			// T3's shell snapshot/resume route: a cursor that the socket can replay gets `{ resumable: true }` so the
			// client keeps its cached rows; otherwise the current snapshot (trimmed/compact when asked). `omitOlderSettled`
			// is not advertised, so this host sends the whole snapshot for it.
			.handle("shellSnapshot", ({ query }) =>
				Effect.gen(function* () {
					yield* requireScope(AuthOrchestrationReadScope);
					const resumeFrom = query.resumeFrom === undefined ? Number.NaN : Number(query.resumeFrom);
					if (Number.isSafeInteger(resumeFrom) && resumeFrom >= 0) {
						const plan = bridge.shellResume(resumeFrom, query.eventLogId);
						if (plan.kind !== "snapshot") return { resumable: true as const };
					}
					const snapshot = bridge.shellSnapshot({ omitIdleSubagents: query.omitIdleSubagents === "1" });
					return httpShellSnapshot(snapshot, { compactShell: query.compactShell === "1", compactIds: query.compactIds === "1" });
				}),
			)
			.handle("threadSnapshot", ({ params }) =>
				Effect.map(streamOf(params.threadId, "orchestration_thread_snapshot_failed"), (stream) => ({ snapshotSequence: stream.sequence, projection: projectThreadProjectionForWire(stream.projection) })),
			)
			.handle("threadTranscript", ({ params }) =>
				Effect.gen(function* () {
					const stream = yield* streamOf(params.threadId, "orchestration_thread_snapshot_failed");
					const projection = stream.projection;
					const transcript = { threadId: projection.thread.id, title: projection.thread.title, updatedAt: projection.updatedAt, items: projection.visibleTurnItems };
					// T3's bound: the transcript is attached to a prompt as a file, so it may not exceed a file attachment.
					let sizeBytes = Buffer.byteLength(threadTranscriptHeader(EnvironmentId.make(auth.environmentId), transcript), "utf8");
					for (const row of transcript.items) {
						if (sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) break;
						sizeBytes += projectedRowEncodedBytes(row) + 1;
					}
					if (sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) return yield* invalidRequest("thread_transcript_too_large");
					return transcript;
				}),
			)
			.handle("threadBoundedSnapshot", ({ params, query }) =>
				Effect.map(streamOf(params.threadId, "orchestration_thread_bounded_snapshot_failed"), (stream) =>
					boundedSnapshot(stream.sequence, stream.projection, {
						deferWork: query.deferWork === "1",
						compactTurnItems: query.compactTurnItems === "1",
						dedupeBodies: query.dedupeBodies === "1",
						compactIds: query.compactIds === "1",
						compactItemBodies: query.compactItemBodies === "1",
					}),
				),
			)
			.handle("threadHistoryPage", ({ params, query }) =>
				Effect.gen(function* () {
					yield* requireScope(AuthOrchestrationReadScope);
					const cursor = yield* Effect.try(() => decodeThreadHistoryCursor(query.cursor)).pipe(Effect.option);
					if (Option.isNone(cursor)) return yield* invalidRequest("invalid_history_cursor");
					const stream = yield* streamOf(params.threadId, "orchestration_thread_history_failed");
					const page = yield* Effect.try({
						try: () => historyPage({ projection: stream.projection, snapshotSequence: stream.sequence, cursor: query.cursor, throughEntryId: query.throughEntryId, view: query.view, deferWork: query.deferWork === "1" }),
						catch: (error) => error,
					}).pipe(Effect.catch((error): Effect.Effect<never, EnvironmentRequestInvalidError | EnvironmentInternalError> => (error instanceof InvalidThreadHistoryCursorError ? invalidRequest("invalid_history_cursor") : internal("orchestration_thread_history_failed", error))));
					const compacted = query.compactItemBodies === "1" ? compactHistoryPageForWire(page) : page;
					const deduped = query.dedupeBodies === "1" ? dedupeHistoryPageBodies(compacted) : compacted;
					return query.compactIds === "1" ? { ...deduped, idTable: true as const } : deduped;
				}),
			),
	);

	const projects = HttpApiBuilder.group(EnvironmentHttpApi, "projects", (handlers) =>
		handlers
			.handle("snapshot", () => Effect.map(requireScope(AuthOrchestrationReadScope), () => ({ projects: bridge.projectRecords(), updatedAt: new Date().toISOString() })))
			.handle("mutate", ({ payload }) =>
				Effect.gen(function* () {
					for (const scope of requiredScopesForProjectMutation(payload)) yield* requireScope(scope);
					return yield* Effect.tryPromise({ try: () => bridge.mutateProject(payload), catch: (error) => error as Error }).pipe(
						// T3 answers a missing, conflicting or non-empty project as an invalid command, anything else as internal.
						Effect.catch((error): Effect.Effect<never, EnvironmentRequestInvalidError | EnvironmentInternalError> => (isRefusal(error) ? invalidRequest("invalid_command") : internal("project_mutation_failed", error))),
					);
				}),
			),
	);

	// Pull requests need a source-control provider this host does not have: the contract's own refusal.
	const pullRequests = HttpApiBuilder.group(EnvironmentHttpApi, "pullRequests", (handlers) =>
		handlers.handle("diff", () => Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" }))),
	);

	// MCP OAuth (T3's `mcpOAuthHttp` over `./mcp-oauth.ts`): the metadata, registration, the authorize redirect into the
	// web app's `/connect-agent` page, the page's approval and decision calls, and the code exchange.
	const oauth = deps.mcpOAuth;
	const urls = Effect.map(HttpServerRequest.HttpServerRequest, (request) => urlsFor(requestOrigin(request)));
	const reveal = ({ state, ...request }: AuthMcpAuthorizationRequest): AuthorizationParams => ({
		...request,
		...(state === undefined ? {} : { state: Redacted.value(state) }),
	});
	/** An unverified client or redirect is reported, never redirected; any other problem goes back through the
	 * (verified) redirect URI. */
	const forwardedAuthorization = (request: AuthMcpAuthorizationRequest) =>
		Effect.gen(function* () {
			const { issuer, resource } = yield* urls;
			try {
				return oauth.validateAuthorization({ issuer, resource }, reveal(request));
			} catch (error) {
				if (error instanceof McpOAuthRedirectError) return { redirectTo: redirectForError(error, issuer) };
				return yield* Effect.fail(new AuthMcpApprovalError({ message: (error as Error).message }));
			}
		});
	const mcpOAuth = HttpApiBuilder.group(EnvironmentHttpApi, "mcpOAuth", (handlers) =>
		handlers
			.handle("protectedResource", () => Effect.map(urls, protectedResourceMetadata))
			.handle("mcpProtectedResource", () => Effect.map(urls, protectedResourceMetadata))
			.handle("authorizationServer", () => Effect.map(urls, authorizationServerMetadata))
			// Decoded here rather than by the HttpApi, so malformed metadata gets RFC 7591's error, not an empty 400 (T3 0.1.11).
			.handleRaw("register", ({ request }) =>
				Effect.gen(function* () {
					const payload = yield* request.text.pipe(
						Effect.orDie,
						Effect.flatMap(decodeClientRegistration),
						Effect.mapError((cause) => new AuthMcpRegistrationError({ error: "invalid_client_metadata", error_description: `Invalid client metadata: ${cause.message}` })),
					);
					let client: McpOAuthClient;
					try {
						client = oauth.register(payload);
					} catch (error) {
						const refusal = error as McpRegistrationRefusal;
						return yield* Effect.fail(new AuthMcpRegistrationError({ error: refusal.error, error_description: refusal.description }));
					}
					yield* noStore;
					log.info("MCP client registered", { client: client.name, peerLink: client.peerLink });
					return {
						client_id: client.clientId,
						client_name: client.name,
						redirect_uris: client.redirectUris,
						grant_types: ["authorization_code" as const],
						response_types: ["code" as const],
						token_endpoint_auth_method: "none" as const,
					};
				}),
			)
			.handleRaw("authorize", ({ request }) =>
				Effect.gen(function* () {
					const { issuer, resource } = yield* urls;
					const url = new URL(request.url, issuer);
					const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
					try {
						oauth.validateAuthorization({ issuer, resource }, Object.fromEntries(url.searchParams) as AuthorizationParams);
						return HttpServerResponse.redirect(`${APPROVAL_PAGE_PATH}${url.search}`, { headers });
					} catch (error) {
						if (error instanceof McpOAuthRedirectError) return HttpServerResponse.redirect(redirectForError(error, issuer), { headers });
						return HttpServerResponse.text(renderMcpOAuthErrorPage((error as Error).message), { status: 400, contentType: "text/html; charset=utf-8", headers: OAUTH_PAGE_HEADERS });
					}
				}),
			)
			.handle("approval", ({ payload, request }) =>
				Effect.gen(function* () {
					const resolved = yield* forwardedAuthorization(payload);
					if ("redirectTo" in resolved) return resolved;
					const { issuer } = yield* urls;
					const session = oauth.approvingSession(deps.resolveSession(request), resolved);
					yield* noStore;
					return {
						clientName: resolved.client.name,
						redirectHost: new URL(resolved.redirectUri).host,
						environmentHost: new URL(issuer).host,
						...(session === undefined
							? {}
							: {
									csrfToken: session.csrfToken,
									oneClickAccess: AuthMcpClientAccess.literals.filter((access) => mcpClientScopes(access).every((scope) => session.scopes.includes(scope))),
								}),
					};
				}),
			)
			.handle("decision", ({ payload, request }) =>
				Effect.gen(function* () {
					const resolved = yield* forwardedAuthorization(payload.authorization);
					if ("redirectTo" in resolved) return resolved;
					yield* noStore;
					const { decision } = payload;
					if (decision._tag === "deny") {
						log.info("MCP client sign-in denied", { client: resolved.client.name });
						return { redirectTo: oauth.deny(resolved) };
					}
					try {
						const redirectTo = oauth.approve({ session: deps.resolveSession(request), authorization: resolved, decision });
						log.info("MCP client sign-in approved", { client: resolved.client.name, access: decision.access, method: decision._tag });
						return { redirectTo };
					} catch (error) {
						return yield* Effect.fail(new AuthMcpApprovalError({ message: (error as Error).message }));
					}
				}),
			)
			.handle("token", ({ payload, request }) =>
				Effect.gen(function* () {
					yield* noStore;
					const { code, code_verifier: verifier, ...token } = payload;
					try {
						const { session: _session, ...result } = oauth.exchangeCode({
							urls: yield* urls,
							client: deriveAuthClientMetadata({ request, ipAddress: clientAddressOf(request) }),
							token: {
								...token,
								...(code === undefined ? {} : { code: Redacted.value(code) }),
								...(verifier === undefined ? {} : { code_verifier: Redacted.value(verifier) }),
							},
						});
						return result;
					} catch (error) {
						if (!(error instanceof McpTokenRefusal)) throw error;
						return yield* Effect.fail(new AuthMcpTokenError({ error: error.error, error_description: error.description }));
					}
				}),
			)
			// T3 0.1.13's revocation (RFC 7009): a client signing out ends its session. An unknown or already revoked token
			// gets the same 200 as one revoked (RFC 7009 2.2).
			.handle("revoke", ({ payload }) =>
				Effect.gen(function* () {
					yield* noStore;
					if (payload.token === undefined) return;
					if (auth.revokeMcpClientToken(Redacted.value(payload.token))) log.info("MCP client signed out");
				}),
			),
	);
	// T3 Connect is not served by this host.
	const connect = HttpApiBuilder.group(EnvironmentHttpApi, "connect", (handlers) =>
		handlers
			.handleRaw("linkProof", () => unsupported("connect.linkProof"))
			.handleRaw("relayConfig", () => unsupported("connect.relayConfig"))
			.handleRaw("linkState", () => unsupported("connect.linkState"))
			.handleRaw("checkReachability", () => unsupported("connect.checkReachability"))
			.handleRaw("unlink", () => unsupported("connect.unlink"))
			.handleRaw("preferences", () => unsupported("connect.preferences"))
			.handleRaw("health", () => unsupported("connect.health"))
			.handleRaw("liveActivityPreference", () => unsupported("connect.liveActivityPreference"))
			.handleRaw("t3MintCredential", () => unsupported("connect.t3MintCredential")),
	);
	// Voice input (T3 0.1.9): only transcription is supported, forwarding to a configured OpenAI-compatible endpoint.
	// The descriptor advertises `voiceTranscription`/`voicePcm16` only when `dictation` is configured; cloud speech,
	// local model management, streaming and transcript post-processing answer 404.
	const voice = HttpApiBuilder.group(EnvironmentHttpApi, "voice", (handlers) =>
		handlers
			.handleRaw("cloudKeys", () => unsupported("voice.cloudKeys"))
			.handleRaw("setCloudKey", () => unsupported("voice.setCloudKey"))
			.handleRaw("cloudModels", () => unsupported("voice.cloudModels"))
			.handleRaw("transcribeCloud", () => unsupported("voice.transcribeCloud"))
			.handle("status", () =>
				Effect.gen(function* () {
					yield* requireScope(AuthOrchestrationOperateScope);
					return deps.dictation === undefined
						? { supported: false as const, reason: "Dictation is not configured on this host." }
						: dictationStatus(deps.dictation);
				}),
			)
			.handleRaw("prepareModel", () => unsupported("voice.prepareModel"))
			.handleRaw("unloadModel", () => unsupported("voice.unloadModel"))
			.handle("models", () =>
				Effect.gen(function* () {
					yield* requireScope(AuthOrchestrationOperateScope);
					return deps.dictation === undefined ? { models: [] } : dictationModels(deps.dictation);
				}),
			)
			.handleRaw("downloadModel", () => unsupported("voice.downloadModel"))
			.handleRaw("selectModel", () => unsupported("voice.selectModel"))
			.handleRaw("cancelModelDownload", () => unsupported("voice.cancelModelDownload"))
			.handleRaw("removeModel", () => unsupported("voice.removeModel"))
			.handleRaw("linkModels", () => unsupported("voice.linkModels"))
			.handleRaw("updateAcceleration", () => unsupported("voice.updateAcceleration"))
			.handleRaw("updateModelUnloadTimeout", () => unsupported("voice.updateModelUnloadTimeout"))
			.handle("transcribe", ({ payload }) =>
				Effect.gen(function* () {
					yield* requireScope(AuthOrchestrationOperateScope);
					const config = deps.dictation;
					if (config === undefined) return yield* invalidRequest("speech_unavailable");
					try {
						// Validate before calling upstream, so malformed audio is T3's invalid_audio rather than a bad request there.
						decodeSpeechPcmRequestRaw(payload);
					} catch {
						return yield* invalidRequest("invalid_audio");
					}
					const text = yield* Effect.tryPromise({
						try: () => transcribeDictation(config, payload),
						catch: (error) => error,
					}).pipe(Effect.catch((error) => internal("internal_error", error)));
					return { text };
				}),
			)
			.handleRaw("postProcess", () => unsupported("voice.postProcess"))
			.handleRaw("synthesisModels", () => unsupported("voice.synthesisModels"))
			.handleRaw("startSynthesis", () => unsupported("voice.startSynthesis"))
			.handleRaw("synthesisTimings", () => unsupported("voice.synthesisTimings"))
			.handleRaw("speakMath", () => unsupported("voice.speakMath"))
			.handleRaw("prepareSynthesisModel", () => unsupported("voice.prepareSynthesisModel"))
			.handleRaw("downloadSynthesisModel", () => unsupported("voice.downloadSynthesisModel"))
			.handleRaw("cancelSynthesisModel", () => unsupported("voice.cancelSynthesisModel"))
			.handleRaw("linkSynthesisModels", () => unsupported("voice.linkSynthesisModels"))
			.handleRaw("removeSynthesisModel", () => unsupported("voice.removeSynthesisModel"))
			.handleRaw("startOpenRouterSignIn", () => unsupported("voice.startOpenRouterSignIn"))
			.handleRaw("finishOpenRouterSignIn", () => unsupported("voice.finishOpenRouterSignIn"))
			.handleRaw("openRouterSignInStatus", () => unsupported("voice.openRouterSignInStatus"))
			.handleRaw("openRouterCallback", () => unsupported("voice.openRouterCallback")),
	);
	// T3's webhook route (`scheduledTasks/webhookRoute.ts`): a scheduled task's URL. Raw, so a signature is checked
	// over the exact bytes; the token in the URL is the credential, so no session is asked for. The outcome header is
	// T3's (its relay records it).
	const hookAnswer = (status: number, body: Record<string, string>, outcome: string, headers?: Record<string, string>) =>
		HttpServerResponse.jsonUnsafe(body, { status, headers: { ...headers, "x-t3-hook-outcome": outcome } });
	const webhook = ({ params, request }: { readonly params: { readonly hookId: string; readonly token: string }; readonly request: HttpServerRequest.HttpServerRequest }) =>
		Effect.gen(function* () {
			// The router answers HEAD with the GET route; link checkers probe with HEAD.
			if (request.method === "HEAD") return hookAnswer(405, { error: "method_not_allowed" }, "method_not_allowed", { allow: "GET, POST, PUT, PATCH" });
			const contentLength = Number(request.headers["content-length"] ?? "0");
			if (!Number.isFinite(contentLength) || contentLength > WEBHOOK_MAX_BODY_BYTES) return hookAnswer(413, { error: "body_too_large" }, "body_too_large");
			// Chunked requests carry no content-length, so the reader itself is capped.
			const read = yield* request.arrayBuffer.pipe(
				Effect.map((buffer) => new Uint8Array(buffer)),
				Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(WEBHOOK_MAX_BODY_BYTES)),
				Effect.option,
			);
			if (Option.isNone(read) || read.value.byteLength > WEBHOOK_MAX_BODY_BYTES) return hookAnswer(413, { error: "body_too_large" }, "body_too_large");
			const body = read.value;
			const headers: Record<string, string> = {};
			// T3 0.1.12: a webhook sender uses no cookies, so the request a task reads carries none (the browser's session).
			for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string" && name.toLowerCase() !== "cookie") headers[name.toLowerCase()] = value;
			const queryIndex = request.url.indexOf("?");
			const result = yield* Effect.promise(() =>
				deps.scheduledTasks
					.triggerWebhook({
						hookId: params.hookId,
						token: params.token,
						method: request.method,
						path: `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(params.hookId)}`,
						query: queryIndex === -1 ? "" : request.url.slice(queryIndex + 1),
						headers,
						body,
						bodyText: new TextDecoder().decode(body),
					})
					.catch((error: unknown) => {
						log.warn("webhook delivery failed", { hookId: params.hookId, error: messageOf(error) });
						return { _tag: "error" as const };
					}),
			);
			switch (result._tag) {
				case "accepted":
					return hookAnswer(202, { deliveryId: result.deliveryId }, result.outcome);
				case "not_found":
					return hookAnswer(404, { error: "hook_not_found" }, "not_found");
				case "rejected_signature":
					return hookAnswer(401, { error: "invalid_signature" }, "rejected_signature");
				case "disabled":
					return hookAnswer(409, { error: "hook_disabled" }, "disabled");
				case "rate_limited":
					return hookAnswer(429, { error: result.outcome }, result.outcome);
				case "error":
					return hookAnswer(500, { error: "internal_error" }, "error");
			}
		});
	const webhooks = HttpApiBuilder.group(EnvironmentHttpApi, "webhooks", (handlers) =>
		handlers.handleRaw("webhookPost", webhook).handleRaw("webhookPut", webhook).handleRaw("webhookPatch", webhook).handleRaw("webhookGet", webhook),
	);

	// T3 0.1.12's pairing of a linking environment's client over its peer link. This host advertises no
	// `linkClientPairing`, so no linking environment asks.
	const peerLink = HttpApiBuilder.group(EnvironmentHttpApi, "peerLink", (handlers) => handlers.handleRaw("clientPairing", () => unsupported("peerLink.clientPairing")));

	// T3 0.1.17's terminal browser links: open an http(s) URL in a server-owned tab of the thread's Browser, as a user
	// opening it would. This host's preview is optional; without it T3 offers no terminal and no Browser panel.
	const previewGroup = HttpApiBuilder.group(EnvironmentHttpApi, "preview", (handlers) =>
		handlers.handle("open", ({ payload }) =>
			Effect.gen(function* () {
				yield* requireScope(AuthPreviewOperateScope);
				if (deps.preview === undefined) return yield* internal("preview_open_failed", new Error("Preview is not configured on this host."));
				try {
					deps.preview.open({ threadId: payload.threadId, url: payload.url, runtime: "server", reveal: true });
				} catch (error) {
					return yield* internal("preview_open_failed", error);
				}
				return { target: "app" as const };
			}),
		),
	);

	return HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
		Layer.provide([metadata, authGroup, orchestration, projects, pullRequests, mcpOAuth, voice, connect, webhooks, peerLink, previewGroup]),
		// T3 caps audio uploads at 1 GiB. The voice middleware raises the body limit for the transcription routes.
		Layer.provide(
			Layer.succeed(EnvironmentVoiceBodyLimit, (httpEffect) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest;
					const length = Number(request.headers["content-length"] ?? "0");
					if (Number.isFinite(length) && length > MAX_VOICE_BODY_BYTES) return yield* invalidRequest("invalid_audio");
					return yield* httpEffect.pipe(Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_VOICE_BODY_BYTES)));
				}),
			),
		),
		Layer.provide(authenticatedAuth),
		Layer.provide(layerApiBodyLimit),
	);
}

// The default body limit for API routes. Routes that take more set their own limit.
export const API_MAX_BODY_BYTES = 1024 * 1024;
const MAX_VOICE_BODY_BYTES = 1024 * 1024 * 1024;
const layerApiBodyLimit = HttpRouter.middleware(Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES))).layer;

/** A refusal of the mutation itself (T3's `ProjectNotFoundError`, `ProjectConflictError`, `ProjectNotEmptyError`). */
function isRefusal(error: Error): boolean {
	return error instanceof CommandError || error.name === ProjectConflict.name || error.name === ProjectIdConflict.name;
}
