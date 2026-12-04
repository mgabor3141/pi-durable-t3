// WebSocket tickets (`AuthStore.issueTicket` / `consumeTicket`). T3's client mints one media ticket and opens every
// preview stream with it (each Browser panel tab, each reconnect) until it expires; a one-shot media ticket let the
// desktop app (a bearer client) open one stream and refused the rest: "Browser connection was refused".
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStandardClientScopes } from "@t3tools/contracts";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { AuthStore } from "../src/t3/auth.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-t3-ticket-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.useRealTimers());

function paired(): { auth: AuthStore; hash: string } {
	const auth = new AuthStore(mkdtempSync(join(dir, "store-")), { tokenTtlSeconds: 3600 });
	const result = auth.exchange(auth.createPairingLink({ scopes: [...AuthStandardClientScopes] }).credential, {});
	if ("refused" in result) throw new Error(`exchange refused: ${result.refused}`);
	return { auth, hash: result.session.session.hash };
}

describe("WebSocket tickets", () => {
	it("a media ticket opens every media socket until it expires, as T3's does", () => {
		vi.useFakeTimers({ now: Date.parse("2026-12-01T12:00:00Z"), toFake: ["Date"] });
		const { auth, hash } = paired();
		const { ticket, expiresAt } = auth.issueTicket(hash, "media");
		expect(expiresAt - Date.now()).toBe(5 * 60_000);
		for (let socket = 0; socket < 3; socket += 1) expect(auth.consumeTicket(ticket, "media")).toBe(hash);
		// Not the RPC socket's: T3 refuses a ticket on the other route.
		expect(auth.consumeTicket(ticket, "rpc")).toBeUndefined();
		vi.setSystemTime(expiresAt);
		expect(auth.consumeTicket(ticket, "media")).toBeUndefined();
	});

	it("any other ticket opens one socket", () => {
		const { auth, hash } = paired();
		const rpc = auth.issueTicket(hash, "rpc").ticket;
		expect(auth.consumeTicket(rpc, "media")).toBeUndefined();
		expect(auth.consumeTicket(rpc, "rpc")).toBe(hash);
		expect(auth.consumeTicket(rpc, "rpc")).toBeUndefined();
		// The bare path's ticket (clients before ticket audiences) serves either route, once.
		const bare = auth.issueTicket(hash).ticket;
		expect(auth.consumeTicket(bare, "media")).toBe(hash);
		expect(auth.consumeTicket(bare, "media")).toBeUndefined();
		expect(auth.consumeTicket(auth.issueTicket(hash).ticket, "rpc")).toBe(hash);
	});

	it("a ticket that is never used is dropped when it has expired and the next one is issued", () => {
		vi.useFakeTimers({ now: Date.parse("2026-12-01T12:00:00Z"), toFake: ["Date"] });
		const { auth, hash } = paired();
		const unused = auth.issueTicket(hash, "rpc");
		vi.setSystemTime(unused.expiresAt);
		// The store's map is private: what it drops shows as a `Map.delete` of the ticket.
		const dropped = vi.spyOn(Map.prototype, "delete");
		try {
			auth.issueTicket(hash, "rpc");
			expect(dropped).toHaveBeenCalledWith(unused.ticket);
		} finally {
			dropped.mockRestore();
		}
	});

	it("a revoked session's media ticket opens nothing more", () => {
		const { auth, hash } = paired();
		const { ticket } = auth.issueTicket(hash, "media");
		expect(auth.consumeTicket(ticket, "media")).toBe(hash);
		const session = auth.sessionOfTokenHash(hash);
		expect(session).toBeDefined();
		auth.revokeClientSession(session!.id);
		expect(auth.consumeTicket(ticket, "media")).toBeUndefined();
		expect(auth.consumeTicket(null, "media")).toBeUndefined();
		expect(auth.consumeTicket("no-such-ticket", "rpc")).toBeUndefined();
	});
});
