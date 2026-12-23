// Pairing links, bearer tokens (client sessions) and WebSocket tickets. Codes and tokens are stored as SHA-256
// hashes in <dir>/auth.json (mode 0600); tickets and the live-connection counts live in memory. Codes are
// single-use; a host mints one with `mintPairingCode` (`../bridge.ts`), and a paired client mints, lists and
// revokes them over the Connections endpoints (`./http.ts`), which read and write this one store.
import { AuthStandardClientScopes, type AuthMcpClientAccess, mcpClientScopes } from "@t3tools/contracts";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../config.ts";
import { messageOf } from "../host-errors.ts";
import { writeJsonAtomic } from "./json-store.ts";

/** The subject T3 hides from the pairing-links list: the host's own startup credential. `mintPairingCode` mints a
 * link a *user* copies by hand, so it is a one-time token, and it shows — like `t3 auth pairing create`. */
const ADMINISTRATIVE_BOOTSTRAP_SUBJECT = "administrative-bootstrap";
const ONE_TIME_TOKEN_SUBJECT = "one-time-token";
/** T3's subject for a session an MCP client got over OAuth (`./mcp-oauth.ts`): accepted by `/mcp` only, and refused
 * everywhere else (T3's `rejectMcpClientAudience`). */
const MCP_CLIENT_SUBJECT = "mcp-client";
/** T3's `MCP_CLIENT_SESSION_TTL`. */
const MCP_CLIENT_SESSION_TTL_MS = 30 * 86_400_000;
/** T3's `PEER_LINK_RENEWAL_STEP`: a peer link's session moves back out to its full term when a call finds it this far
 * short, so a link in use never expires, and a busy one writes at most once a day. */
const PEER_LINK_RENEWAL_STEP_MS = 86_400_000;

type DeviceType = "desktop" | "mobile" | "tablet" | "bot" | "unknown";

/** What the exchange knows about the client asking (label, UA-derived device shape, socket address). */
export interface ClientMetadata {
	label?: string;
	ipAddress?: string;
	userAgent?: string;
	deviceType?: DeviceType;
	os?: string;
	browser?: string;
}

/**
 * Whether a request offers `Authorization: DPoP …` (T3's `parseDpopToken`). No session here is bound to a key, so T3's
 * refusal of a DPoP authorization for a session without one ("DPoP authorization requires a proof-bound access
 * token.", `dpopFailureReason: "invalid_proof"`) applies to every such request.
 */
export const offersDpop = (header: string | undefined): boolean => /^DPoP /i.test(header ?? "");

export interface StoredPairing {
	/** Stable id (the Connections list revokes by it). */
	id: string;
	hash: string;
	subject: string;
	scopes: string[];
	label?: string;
	createdAt: number;
	expiresAt: number;
}

export interface StoredToken {
	/** The session id the Clients list shows and revokes by. */
	id: string;
	hash: string;
	subject: string;
	scopes: string[];
	/** How the client presents this session: a bearer access token (the `/oauth/token` path), or the browser session
	 * cookie the same-origin web app sends (`./http.ts`). T3's `ServerAuthSessionMethod`. */
	method: "bearer-access-token" | "browser-session-cookie";
	label?: string;
	ipAddress?: string;
	userAgent?: string;
	deviceType: DeviceType;
	os?: string;
	browser?: string;
	createdAt: number;
	expiresAt: number;
	lastConnectedAt?: number;
	/** An MCP client's approved access (T3 derives it from the scopes and the `runtimeModeCeiling`). */
	access?: AuthMcpClientAccess;
	/** Registered as another T3 environment's peer link. */
	peerLink?: boolean;
}

/** Why an approval code was refused (T3's `ServerAuthMcpApprovalCodeError`). */
export type McpApprovalCodeRefusal = "unknown_or_used" | "not_a_pairing_code" | "insufficient_scope";

interface AuthFile {
	environmentId: string;
	pairings: StoredPairing[];
	tokens: StoredToken[];
	/** The HMAC key (base64url, 32 bytes) that signs attachment-upload and asset-access tokens. Generated with the
	 * file and persisted here, so a minted link survives a restart (one host per dir). */
	assetKey: string;
}

/** One change to the access state, as the `subscribeAuthAccess` stream projects it. The record rides along: a
 * consumer must not re-read the store and find the row already gone. */
export type AccessChange =
	| { type: "pairingLinkUpserted"; pairing: StoredPairing }
	| { type: "pairingLinkRemoved"; id: string }
	| { type: "clientUpserted"; session: StoredToken }
	| { type: "clientRemoved"; sessionId: string };

interface IssuedPairing {
	id: string;
	credential: string;
	subject: string;
	scopes: string[];
	label?: string;
	createdAt: number;
	expiresAt: number;
}

export interface IssuedSession {
	token: string;
	expiresIn: number;
	scopes: string[];
	session: StoredToken;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const newSecret = (bytes = 24) => randomBytes(bytes).toString("base64url");
const newAuthFile = (): AuthFile => ({ environmentId: `pi-${newSecret(9)}`, pairings: [], tokens: [], assetKey: newSecret(32) });
const standardScopes = () => [...AuthStandardClientScopes];

/** The fields each list's entries must carry; the others are optional. */
const REQUIRED_FIELDS = {
	pairings: ["id", "hash", "subject", "scopes", "createdAt", "expiresAt"],
	tokens: ["id", "hash", "subject", "scopes", "method", "deviceType", "createdAt", "expiresAt"],
} as const;

/** Parse auth.json strictly: a file of another shape is refused, naming the file and the field, and never filled in
 * (design.md, Migrations). Only presence and type are checked: the values are the store's own writing. */
function parseAuthFile(file: string, text: string): AuthFile {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		fail(file, messageOf(error));
	}
	const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
	if (!isRecord(data)) fail(file, "the file must contain a JSON object");
	for (const key of ["environmentId", "assetKey"]) if (typeof data[key] !== "string" || data[key] === "") fail(file, `${key} must be a non-empty string`);
	for (const [list, fields] of Object.entries(REQUIRED_FIELDS)) {
		const entries = data[list];
		if (!Array.isArray(entries)) fail(file, `${list} must be an array`);
		entries.forEach((entry: unknown, at) => {
			if (!isRecord(entry)) fail(file, `${list}[${at}] must be an object`);
			for (const field of fields) {
				const value = entry[field];
				const valid = field === "scopes" ? Array.isArray(value) : field.endsWith("At") ? typeof value === "number" : typeof value === "string";
				if (!valid) fail(file, `${list}[${at}].${field} is missing or of the wrong type`);
			}
		});
	}
	return data as unknown as AuthFile;
}

/** The route a WebSocket ticket was asked for (T3's `AuthWebSocketTicketUse`). */
export type TicketUse = "rpc" | "media";
const TICKET_TTL_MS = 60_000;
/** T3's ticket lifetime: a media ticket is used again for as long as it lasts. */
const MEDIA_TICKET_TTL_MS = 5 * 60_000;

export class AuthStore {
	readonly #file: string;
	readonly #ttlMs: number;
	readonly #tickets = new Map<string, { expiresAt: number; tokenHash: string; use: TicketUse | undefined }>();
	/** Live WebSocket connections per session id (a session may hold more than one). */
	readonly #connected = new Map<string, number>();
	readonly #listeners = new Set<(change: AccessChange) => void>();
	/** How many times "revoke all others" has run since this process started (T3 0.1.12's `otherSessionRevocationCount`):
	 * an MCP sign-in approved before one is refused its token. */
	#otherSessionRevocations = 0;

	constructor(dir: string, options: { tokenTtlSeconds: number }) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// A pre-existing directory keeps whatever mode it had; tighten it (the files inside are 0600 anyway).
		chmodSync(dir, 0o700);
		this.#file = join(dir, "auth.json");
		this.#ttlMs = options.tokenTtlSeconds * 1000;
		// A first run persists a store, so the environmentId is stable from the start; an existing store survives.
		this.#read();
	}

	// A missing store (a first run, or deleted after start) starts over, persisted at once so the environmentId does
	// not change on every read. Anything else that cannot be read is a ConfigError naming the file, and the file is left
	// alone: starting over would unpair every device and give T3 a new environment.
	#read(): AuthFile {
		let text: string;
		try {
			text = readFileSync(this.#file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const fresh = newAuthFile();
			this.#write(fresh);
			return fresh;
		}
		return parseAuthFile(this.#file, text);
	}

	#write(data: AuthFile): void {
		writeJsonAtomic(this.#file, data);
	}

	get environmentId(): string {
		return this.#read().environmentId;
	}

	/** Subscribe to access-state changes; returns the unsubscribe. The store is synchronous, and so are listeners. */
	onAccessChange(listener: (change: AccessChange) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(change: AccessChange): void {
		for (const listener of [...this.#listeners]) listener(change);
	}

	/** Mint a pairing link: a one-time code and the grant it carries. The code is returned once and stored hashed. */
	createPairingLink(input: { scopes: string[]; subject?: string; label?: string; ttlMs?: number }): IssuedPairing {
		const code = newSecret(12);
		const now = Date.now();
		const pairing: StoredPairing = {
			id: randomUUID(),
			hash: hash(code),
			subject: input.subject ?? ONE_TIME_TOKEN_SUBJECT,
			scopes: [...input.scopes],
			...(input.label === undefined ? {} : { label: input.label }),
			createdAt: now,
			expiresAt: now + (input.ttlMs ?? PAIRING_CODE_TTL_SECONDS * 1000),
		};
		const data = this.#read();
		this.#write({ ...data, pairings: [...data.pairings.filter((p) => p.expiresAt > now), pairing] });
		this.#emit({ type: "pairingLinkUpserted", pairing });
		return {
			id: pairing.id,
			credential: code,
			subject: pairing.subject,
			scopes: pairing.scopes,
			...(pairing.label === undefined ? {} : { label: pairing.label }),
			createdAt: pairing.createdAt,
			expiresAt: pairing.expiresAt,
		};
	}

	/** A one-time pairing code with the standard grant — the host's out-of-band `pair` path. */
	createPairingCode(): string {
		return this.createPairingLink({ scopes: standardScopes() }).credential;
	}

	/** The links a user can see and revoke: unexpired, host startup excluded, newest first (T3's list order). */
	listPairingLinks(): StoredPairing[] {
		const now = Date.now();
		return this.#read()
			.pairings.filter((pairing) => pairing.expiresAt > now && pairing.subject !== ADMINISTRATIVE_BOOTSTRAP_SUBJECT)
			.sort((left, right) => right.createdAt - left.createdAt);
	}

	/** Burn a minted link before it is spent. True when a link with this id existed. */
	revokePairingLink(id: string): boolean {
		const data = this.#read();
		const target = data.pairings.find((pairing) => pairing.id === id);
		if (target === undefined) return false;
		this.#write({ ...data, pairings: data.pairings.filter((pairing) => pairing.id !== id) });
		this.#emit({ type: "pairingLinkRemoved", id: target.id });
		return true;
	}

	/** Exchange a pairing code for a bearer token. Stored codes are single-use. A request none of whose scopes the
	 * code grants is refused before the code is spent, as T3 refuses it ("Check scopes in the UPDATE so rejected
	 * requests cannot spend one-time links.", `PairingGrantStore.ts`); the scopes granted are the ones in both. */
	exchange(
		code: string,
		presented: ClientMetadata,
		requestedScopes?: string[],
	): { session: IssuedSession } | { refused: "invalid-credential" } | { refused: "scope-not-granted" } {
		const now = Date.now();
		const codeHash = hash(code);
		const data = this.#read();
		const index = data.pairings.findIndex((pairing) => pairing.expiresAt > now && sameHash(pairing.hash, codeHash));
		if (index < 0) return { refused: "invalid-credential" }; // refused: the file is left exactly as it was, codes included
		const grant = data.pairings[index]!;
		if (requestedScopes !== undefined && !requestedScopes.some((scope) => grant.scopes.includes(scope))) return { refused: "scope-not-granted" };
		const scopes =
			requestedScopes === undefined
				? [...grant.scopes]
				: [...new Set(requestedScopes)].filter((scope) => grant.scopes.includes(scope));
		const token = newSecret(32);
		const session: StoredToken = {
			id: randomUUID(),
			hash: hash(token),
			subject: grant.subject,
			scopes,
			method: "bearer-access-token",
			// A labelled link labels the device it pairs: the link's name wins over the request's user-agent guess.
			...(grant.label !== undefined ? { label: grant.label } : presented.label === undefined ? {} : { label: presented.label }),
			...(presented.ipAddress === undefined ? {} : { ipAddress: presented.ipAddress }),
			...(presented.userAgent === undefined ? {} : { userAgent: presented.userAgent }),
			deviceType: presented.deviceType ?? "unknown",
			...(presented.os === undefined ? {} : { os: presented.os }),
			...(presented.browser === undefined ? {} : { browser: presented.browser }),
			createdAt: now,
			expiresAt: now + this.#ttlMs,
		};
		this.#write({
			...data,
			pairings: data.pairings.filter((_, at) => at !== index),
			tokens: [...data.tokens.filter((stored) => stored.expiresAt > now), session],
		});
		this.#emit({ type: "pairingLinkRemoved", id: grant.id });
		if (scopes.length === 0) return { refused: "scope-not-granted" };
		this.#emit({ type: "clientUpserted", session });
		return { session: { token, expiresIn: Math.floor(this.#ttlMs / 1000), scopes, session } };
	}

	/**
	 * Spend a pairing code to approve an MCP client at `access` (T3's `consumeMcpApprovalCode`). A code that lacks the
	 * scopes the access needs is refused and left unspent; the host's own startup credential is not a pairing code.
	 */
	consumeMcpApprovalCode(code: string, access: AuthMcpClientAccess): McpApprovalCodeRefusal | undefined {
		const now = Date.now();
		const codeHash = hash(code.trim());
		const data = this.#read();
		const grant = data.pairings.find((pairing) => pairing.expiresAt > now && sameHash(pairing.hash, codeHash));
		if (grant === undefined) return "unknown_or_used";
		if (!mcpClientScopes(access).every((scope) => grant.scopes.includes(scope))) return "insufficient_scope";
		this.#write({ ...data, pairings: data.pairings.filter((pairing) => pairing.id !== grant.id) });
		this.#emit({ type: "pairingLinkRemoved", id: grant.id });
		return grant.subject === ADMINISTRATIVE_BOOTSTRAP_SUBJECT ? "not_a_pairing_code" : undefined;
	}

	/** A bearer session for an MCP client that completed OAuth (T3's `issueMcpClientSession`). */
	issueMcpClientSession(input: { label: string; access: AuthMcpClientAccess; peerLink: boolean; client: ClientMetadata }): { token: string; session: StoredToken } {
		const now = Date.now();
		const token = newSecret(32);
		const session: StoredToken = {
			id: randomUUID(),
			hash: hash(token),
			subject: MCP_CLIENT_SUBJECT,
			scopes: [...mcpClientScopes(input.access)],
			method: "bearer-access-token",
			label: input.label,
			...(input.client.ipAddress === undefined ? {} : { ipAddress: input.client.ipAddress }),
			...(input.client.userAgent === undefined ? {} : { userAgent: input.client.userAgent }),
			deviceType: "bot",
			...(input.client.os === undefined ? {} : { os: input.client.os }),
			...(input.client.browser === undefined ? {} : { browser: input.client.browser }),
			createdAt: now,
			expiresAt: now + MCP_CLIENT_SESSION_TTL_MS,
			access: input.access,
			...(input.peerLink ? { peerLink: true } : {}),
		};
		const data = this.#read();
		this.#write({ ...data, tokens: [...data.tokens.filter((stored) => stored.expiresAt > now), session] });
		this.#emit({ type: "clientUpserted", session });
		return { token, session };
	}

	/** Every live client session, newest first; the boundary sorts by T3's priority and marks `current`. */
	listClientSessions(): StoredToken[] {
		const now = Date.now();
		return this.#read().tokens.filter((token) => token.expiresAt > now).sort((left, right) => right.createdAt - left.createdAt);
	}

	/** One live client session by the id its socket carries, if it is still active. */
	sessionById(sessionId: string): StoredToken | undefined {
		const now = Date.now();
		return this.#read().tokens.find((token) => token.id === sessionId && token.expiresAt > now);
	}

	/** Revoke one client session. Its live WebSocket closes on the bridge's next token check (`./http.ts`). */
	revokeClientSession(sessionId: string): boolean {
		const data = this.#read();
		if (!data.tokens.some((token) => token.id === sessionId)) return false;
		this.#write({ ...data, tokens: data.tokens.filter((token) => token.id !== sessionId) });
		this.#connected.delete(sessionId);
		this.#emit({ type: "clientRemoved", sessionId });
		return true;
	}

	/** T3 0.1.13's `revokeMcpClientToken` (RFC 7009): the holder of an MCP client's access token ends its session. Any
	 * other token, or one that is unknown, expired or revoked already, revokes nothing. */
	revokeMcpClientToken(token: string): boolean {
		const session = this.#findByToken(token);
		if (session?.subject !== MCP_CLIENT_SUBJECT || session.method !== "bearer-access-token") return false;
		return this.revokeClientSession(session.id);
	}

	get otherSessionRevocationCount(): number {
		return this.#otherSessionRevocations;
	}

	/** Revoke every session but this one, and every unspent pairing link; the count of sessions the response carries. */
	revokeOtherClientSessions(currentSessionId: string): number {
		this.#otherSessionRevocations += 1;
		const now = Date.now();
		const data = this.#read();
		const removed = data.tokens.filter((token) => token.id !== currentSessionId && token.expiresAt > now);
		// "Revoke all others" promises every other way in is gone, so unspent codes go too.
		const links = data.pairings;
		if (removed.length === 0 && links.length === 0) return 0;
		this.#write({ ...data, pairings: [], tokens: data.tokens.filter((token) => token.id === currentSessionId) });
		for (const link of links) this.#emit({ type: "pairingLinkRemoved", id: link.id });
		for (const token of removed) {
			this.#connected.delete(token.id);
			this.#emit({ type: "clientRemoved", sessionId: token.id });
		}
		return removed.length;
	}

	/** The session a live socket belongs to (its ticket carries only the token hash). */
	sessionOfTokenHash(tokenHash: string): StoredToken | undefined {
		const session = this.#sessionOfTokenHash(tokenHash);
		return session?.subject === MCP_CLIENT_SUBJECT ? undefined : session;
	}

	#sessionOfTokenHash(tokenHash: string): StoredToken | undefined {
		return this.#read().tokens.find((token) => token.expiresAt > Date.now() && sameHash(token.hash, tokenHash));
	}

	/** A live socket opened for this token: count it, and record the first connection's moment. */
	markConnected(tokenHash: string): void {
		const session = this.sessionOfTokenHash(tokenHash);
		if (session === undefined) return;
		const wasConnected = this.#connected.has(session.id);
		this.#connected.set(session.id, (this.#connected.get(session.id) ?? 0) + 1);
		if (wasConnected) return;
		const data = this.#read();
		const stored = data.tokens.find((token) => token.id === session.id);
		if (stored === undefined) return;
		stored.lastConnectedAt = Date.now();
		this.#write(data);
		this.#emit({ type: "clientUpserted", session: stored });
	}

	markDisconnected(tokenHash: string): void {
		const session = this.sessionOfTokenHash(tokenHash);
		if (session === undefined) return;
		const count = (this.#connected.get(session.id) ?? 1) - 1;
		if (count > 0) {
			this.#connected.set(session.id, count);
			return;
		}
		this.#connected.delete(session.id);
		this.#emit({ type: "clientUpserted", session });
	}

	isConnected(sessionId: string): boolean {
		return this.#connected.has(sessionId);
	}

	/** The session a bearer header carries. An MCP client's session is refused: it is accepted by `/mcp` only. */
	verifyBearer(header: string | undefined): StoredToken | undefined {
		const session = this.#bearer(header);
		return session?.subject === MCP_CLIENT_SUBJECT ? undefined : session;
	}

	/** The MCP client session a bearer header carries, for `/mcp`; any other session is refused there (T3's
	 * `authenticateMcpClient`). */
	verifyMcpClient(header: string | undefined): StoredToken | undefined {
		const session = this.#bearer(header);
		if (session?.subject !== MCP_CLIENT_SUBJECT || session.method !== "bearer-access-token") return undefined;
		return session.peerLink === true ? this.#renewPeerLink(session) : session;
	}

	/** T3's `renewPeerLinkSession`: a peer link's session, its expiry moved out to a full term when this use finds it a
	 * step short. One revoked in between is refused, as T3 refuses it. */
	#renewPeerLink(session: StoredToken): StoredToken | undefined {
		const renewed = Date.now() + MCP_CLIENT_SESSION_TTL_MS;
		if (renewed - session.expiresAt < PEER_LINK_RENEWAL_STEP_MS) return session;
		const data = this.#read();
		const stored = data.tokens.find((token) => token.id === session.id);
		if (stored === undefined) return undefined;
		stored.expiresAt = renewed;
		this.#write(data);
		this.#emit({ type: "clientUpserted", session: stored });
		return stored;
	}

	#bearer(header: string | undefined): StoredToken | undefined {
		const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
		if (!match) return undefined;
		return this.#findByToken(match[1]!.trim());
	}

	/** The session a browser session cookie carries, given the raw cookie value (its token, hashed against the store).
	 * The same-origin web app authenticates every call with this cookie, not a bearer. */
	verifySessionToken(token: string): StoredToken | undefined {
		const session = this.#findByToken(token);
		return session?.subject === MCP_CLIENT_SUBJECT ? undefined : session;
	}

	#findByToken(token: string): StoredToken | undefined {
		const tokenHash = hash(token);
		return this.#read().tokens.find((t) => t.expiresAt > Date.now() && sameHash(t.hash, tokenHash));
	}

	/** Exchange a pairing credential for a BROWSER session: the same one-time exchange as `exchange`, but the session
	 * is a `browser-session-cookie` (the value the same-origin web app's cookie carries). Mirrors T3's
	 * `createBrowserSession`: the grant is consumed, and a previous browser session (the caller's own cookie) is
	 * replaced so a re-pair in one browser leaves one live session, not a pile. */
	createBrowserSession(code: string, presented: ClientMetadata, previousSessionId?: string): { session: IssuedSession } | { refused: "invalid-credential" } {
		const now = Date.now();
		const codeHash = hash(code);
		const data = this.#read();
		const index = data.pairings.findIndex((pairing) => pairing.expiresAt > now && sameHash(pairing.hash, codeHash));
		if (index < 0) return { refused: "invalid-credential" };
		const grant = data.pairings[index]!;
		const token = newSecret(32);
		const session: StoredToken = {
			id: randomUUID(),
			hash: hash(token),
			subject: grant.subject,
			scopes: [...grant.scopes],
			method: "browser-session-cookie",
			...(grant.label !== undefined ? { label: grant.label } : presented.label === undefined ? {} : { label: presented.label }),
			...(presented.ipAddress === undefined ? {} : { ipAddress: presented.ipAddress }),
			...(presented.userAgent === undefined ? {} : { userAgent: presented.userAgent }),
			deviceType: presented.deviceType ?? "unknown",
			...(presented.os === undefined ? {} : { os: presented.os }),
			...(presented.browser === undefined ? {} : { browser: presented.browser }),
			createdAt: now,
			expiresAt: now + this.#ttlMs,
		};
		const kept = previousSessionId === undefined ? data.tokens : data.tokens.filter((t) => t.id !== previousSessionId);
		this.#write({
			...data,
			pairings: data.pairings.filter((_, at) => at !== index),
			tokens: [...kept.filter((stored) => stored.expiresAt > now), session],
		});
		this.#emit({ type: "pairingLinkRemoved", id: grant.id });
		if (previousSessionId !== undefined) this.#emit({ type: "clientRemoved", sessionId: previousSessionId });
		this.#emit({ type: "clientUpserted", session });
		return { session: { token, expiresIn: Math.floor(this.#ttlMs / 1000), scopes: session.scopes, session } };
	}

	/**
	 * A WebSocket ticket for the bearer token with this hash. A `media` ticket (T3's `/api/auth/websocket-ticket/media`)
	 * serves the media routes until it expires, as T3's does: its client mints one and opens every preview stream
	 * with it, each tab and each reconnect. Any other ticket opens one socket.
	 */
	issueTicket(tokenHash: string, use?: TicketUse): { ticket: string; expiresAt: number } {
		const ticket = newSecret(24);
		const now = Date.now();
		// A client can ask for tickets it never uses: those that have expired go here, not only when one is used.
		for (const [key, value] of this.#tickets) if (value.expiresAt <= now) this.#tickets.delete(key);
		const expiresAt = now + (use === "media" ? MEDIA_TICKET_TTL_MS : TICKET_TTL_MS);
		this.#tickets.set(ticket, { expiresAt, tokenHash, use });
		return { ticket, expiresAt };
	}

	/**
	 * Use a ticket on a route (the RPC socket, or a media route); returns the hash of the token it was issued for, or
	 * undefined. A ticket named for the other route is refused, as T3 refuses one; one named for neither serves both.
	 */
	consumeTicket(ticket: string | null, route: TicketUse): string | undefined {
		if (ticket === null) return undefined;
		const now = Date.now();
		for (const [key, value] of this.#tickets) if (value.expiresAt <= now) this.#tickets.delete(key);
		const entry = this.#tickets.get(ticket);
		if (entry === undefined) return undefined;
		if (entry.use !== undefined && entry.use !== route) return undefined;
		if (entry.use !== "media") this.#tickets.delete(ticket);
		return this.isTokenActive(entry.tokenHash) ? entry.tokenHash : undefined;
	}

	/** Whether the token with this hash is still stored and unexpired (revocation removes it). */
	isTokenActive(tokenHash: string): boolean {
		return this.#read().tokens.some((t) => t.expiresAt > Date.now() && sameHash(t.hash, tokenHash));
	}

	/** Sign a token payload with the store's asset key (HMAC-SHA256, base64url) — the `<payload>.<signature>`
	 * format T3 mints for attachment-upload and asset-access URLs (`auth/utils.ts` at the pin). */
	signPayload(payload: string): string {
		return createHmac("sha256", Buffer.from(this.#read().assetKey, "base64url")).update(payload).digest("base64url");
	}

	/** Verify a token's signature, in constant time, against its canonical encoding: a signature that differs only
	 * in base64url padding bits is refused, not decoded to the same bytes. */
	verifySignature(payload: string, signature: string): boolean {
		const expected = Buffer.from(this.signPayload(payload));
		const given = Buffer.from(signature);
		return given.length === expected.length && timingSafeEqual(given, expected);
	}
}

/** How long a minted pairing code stays exchangeable: long enough to copy by hand, short enough to be spent. */
const PAIRING_CODE_TTL_SECONDS = 15 * 60;

/** Wrong pairing codes per client address: at most 10 a minute, then a wrong code is answered 429 until the window
 * passes. A right code is never refused (`http-api.ts`). */
const ATTEMPT_LIMIT = 10;
const WINDOW_MS = 60_000;

export class PairingRateLimit {
	readonly #failures = new Map<string, number[]>();
	#sweptAt = 0;
	blocked(address: string): boolean {
		const now = Date.now();
		// An address with no failure left in the window is forgotten, so the map holds only the addresses that failed in
		// the last window or two, however many send wrong codes. The others are swept at most once a window.
		if (now - this.#sweptAt >= WINDOW_MS) {
			for (const [key, failures] of this.#failures) if (failures.at(-1)! <= now - WINDOW_MS) this.#failures.delete(key);
			this.#sweptAt = now;
		}
		const recent = (this.#failures.get(address) ?? []).filter((at) => at > now - WINDOW_MS);
		if (recent.length === 0) this.#failures.delete(address);
		else this.#failures.set(address, recent);
		return recent.length >= ATTEMPT_LIMIT;
	}
	fail(address: string): void {
		this.#failures.set(address, [...(this.#failures.get(address) ?? []), Date.now()]);
	}
	/** How many addresses are remembered. */
	get size(): number {
		return this.#failures.size;
	}
}
