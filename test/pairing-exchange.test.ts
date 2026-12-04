// The pairing exchange (`POST /oauth/token`) refuses as T3 v0.1.13 refuses, over a real host: a request whose scopes
// the code does not grant leaves the code unspent, and a request that names no scope T3 knows is `invalid_scope`
// before the code is looked at. One host, port 4820.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthAccessReadScope } from "@t3tools/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { pair, postJson, waitListening } from "./ws-rpc.ts";
import { launch, pairCode, t3Dir, type Launched, seedProjects } from "./host-process-harness.ts";

const PORT = 4820;
const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-pairing-exchange-"));
let host: Launched;
let token: string;

beforeAll(async () => {
	const agentDir = join(scratch, "agent");
	await mkdir(agentDir, { recursive: true });
	const root = join(scratch, "root");
	await mkdir(join(root, "projects/alpha"), { recursive: true });
	await mkdir(t3Dir(root), { recursive: true });
	await writeFile(join(root, "config.toml"), `listen = "127.0.0.1:${PORT}"\n`, "utf8");
	await seedProjects(root, []);
	host = launch(root, PORT, {}, agentDir);
	if (!(await waitListening(PORT))) throw new Error(`host did not bind ${PORT}: ${host.out()}`);
	token = await pair(PORT, pairCode(root));
}, 60_000);

afterAll(async () => {
	host?.child.kill("SIGKILL");
	await host?.exited;
	await rm(scratch, { recursive: true, force: true });
});

/** The token exchange's fixed fields (`AuthTokenExchangeRequest`). */
const TOKEN_EXCHANGE = {
	grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
	subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
	requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
};

async function exchange(form: Record<string, string>) {
	const response = await fetch(`http://127.0.0.1:${PORT}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ ...TOKEN_EXCHANGE, ...form }).toString(),
		signal: AbortSignal.timeout(8000),
	});
	return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

async function mint(body: Record<string, unknown> = {}): Promise<string> {
	const minted = await postJson(PORT, "/api/auth/pairing-token", body, { authorization: `Bearer ${token}` });
	if (minted.status !== 200) throw new Error(`mint failed ${minted.status}: ${JSON.stringify(minted.body)}`);
	return String(minted.body["credential"]);
}

// T3 apps/server/src/auth/PairingGrantStore.ts:646: "Check scopes in the UPDATE so rejected requests cannot spend
// one-time links." (persistence/AuthPairingLinks.ts:258: the UPDATE consumes the link only when one requested scope is
// in its grant; `:705-709` then answers `BootstrapCredentialScopeNotGrantedError`).
it("a pairing exchange refused for its scope leaves the code unspent (T3 PairingGrantStore.ts:646)", async () => {
	const credential = await mint({ scopes: [AuthAccessReadScope] });
	const refused = await exchange({ subject_token: credential, scope: "orchestration:read" });
	expect(refused.status).toBe(400);
	expect(refused.body["reason"]).toBe("scope_not_granted");
	const again = await exchange({ subject_token: credential });
	expect(again.status).toBe(200);
	expect(again.body["scope"]).toBe(AuthAccessReadScope);
});

// T3 apps/server/src/auth/http.ts:386-392: `parseOAuthScope(args.payload.scope)?.filter(Schema.is(AuthGrantScope))`,
// and an empty result is `invalid_scope`, before the code is looked at. A name T3 does not know is dropped from a
// request that also names one it knows.
it("a scope name T3 does not know is invalid_scope, and the code is not spent (T3 auth/http.ts:389)", async () => {
	const credential = await mint();
	const refused = await exchange({ subject_token: credential, scope: "no-such-scope" });
	expect(refused.status).toBe(400);
	expect(refused.body["reason"]).toBe("invalid_scope");
	const narrowed = await exchange({ subject_token: credential, scope: `no-such-scope ${AuthAccessReadScope}` });
	expect(narrowed.status).toBe(200);
	expect(narrowed.body["scope"]).toBe(AuthAccessReadScope);
});
