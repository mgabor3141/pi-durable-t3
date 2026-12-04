// What Settings → Sharing & access lists a device as: what the client said of itself, and what it did not say guessed
// from its user agent, as T3 v0.1.13 derives it (`apps/server/src/auth/utils.ts` `deriveAuthClientMetadata`, copied
// into `src/t3/client-metadata.ts`). T3's web app names a row by its label, else "<os> · <browser>"
// (`AuthorizedClientsSettings.tsx:535-538`). One host, port 4821.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sleep } from "./wait.ts";
import { connectWs, pair, postJson, waitListening, type WsRpc } from "./ws-rpc.ts";
import { launch, pairCode, t3Dir, type Launched, seedProjects } from "./host-process-harness.ts";
import { signInMcpClient } from "./mcp-oauth-client.ts";

const PORT = 4821;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-client-metadata-"));
let root: string;
let host: Launched;
let token: string;

beforeAll(async () => {
	const agentDir = join(scratch, "agent");
	await mkdir(agentDir, { recursive: true });
	root = join(scratch, "root");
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

const IPHONE_SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const MAC_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const MAC_ELECTRON = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) t3code/0.1.13 Chrome/138.0.0.0 Electron/37.0.0 Safari/537.36";
const LINUX_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** The token exchange's fixed fields (`AuthTokenExchangeRequest`). */
const TOKEN_EXCHANGE = {
	grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
	subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
	requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
};

async function exchange(form: Record<string, string>, userAgent: string): Promise<number> {
	const response = await fetch(`${ORIGIN}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": userAgent },
		body: new URLSearchParams({ ...TOKEN_EXCHANGE, ...form }).toString(),
		signal: AbortSignal.timeout(8000),
	});
	return response.status;
}

async function mint(): Promise<string> {
	const minted = await postJson(PORT, "/api/auth/pairing-token", {}, { authorization: `Bearer ${token}` });
	if (minted.status !== 200) throw new Error(`mint failed ${minted.status}: ${JSON.stringify(minted.body)}`);
	return String(minted.body["credential"]);
}

type AccessEvent = { type: string; payload: Record<string, unknown> };
/** The `client` of each session in the Connections list, as the web app reads it from the access snapshot. */
async function listedClients(): Promise<Record<string, unknown>[]> {
	const ws: WsRpc = await connectWs(PORT, token);
	try {
		const streamId = await ws.open("subscribeAuthAccess", {});
		const deadline = Date.now() + 8000;
		while (Date.now() < deadline) {
			const snapshot = ws.chunks(streamId).flatMap((frame) => (frame.values ?? []) as AccessEvent[]).find((event) => event.type === "snapshot");
			if (snapshot !== undefined) return (snapshot.payload["clientSessions"] as Record<string, unknown>[]).map((session) => session["client"] as Record<string, unknown>);
			await sleep(100);
		}
		throw new Error("no access snapshot");
	} finally {
		ws.close();
	}
}

// T3 apps/server/src/auth/http.ts:340: the browser-session handler passes `deriveAuthClientMetadata({ request })`, with
// no label, so the web app names the row "iOS · Safari".
it("a browser session is listed by what its user agent says (T3 auth/utils.ts deriveAuthClientMetadata)", async () => {
	const response = await fetch(`${ORIGIN}/api/auth/browser-session`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: ORIGIN, "user-agent": IPHONE_SAFARI },
		body: JSON.stringify({ credential: await mint() }),
		signal: AbortSignal.timeout(8000),
	});
	expect(response.status).toBe(200);
	const phone = (await listedClients()).find((client) => client["userAgent"] === IPHONE_SAFARI);
	expect(phone).toMatchObject({ deviceType: "mobile", os: "iOS", browser: "Safari" });
	expect(phone?.["label"]).toBeUndefined();
});

// T3 apps/server/src/auth/http.ts:426-437: the token exchange passes what the client presented, and what it did not
// present is guessed from the user agent; the browser always is.
it("a bearer pairing without client fields is listed by what its user agent says (T3 auth/utils.ts deriveAuthClientMetadata)", async () => {
	expect(await exchange({ subject_token: await mint() }, MAC_CHROME)).toBe(200);
	const mac = (await listedClients()).find((client) => client["userAgent"] === MAC_CHROME);
	expect(mac).toMatchObject({ deviceType: "desktop", os: "macOS", browser: "Chrome" });
});

// T3's desktop app pairs with `label: "T3 Code Desktop", deviceType: "desktop"` (apps/desktop/src/backend/
// DesktopLocalEnvironmentAuth.ts:113-116) and no `client_os`: its label and type are kept, its system and browser read.
it("a bearer pairing keeps the fields the client sent and guesses the rest from its user agent (T3 auth/utils.ts deriveAuthClientMetadata)", async () => {
	expect(await exchange({ subject_token: await mint(), client_label: "T3 Code Desktop", client_device_type: "tablet" }, MAC_ELECTRON)).toBe(200);
	const desktop = (await listedClients()).find((client) => client["userAgent"] === MAC_ELECTRON);
	expect(desktop).toMatchObject({ label: "T3 Code Desktop", deviceType: "tablet", os: "macOS", browser: "Electron" });
});

// T3 apps/server/src/auth/McpOAuth.ts:575 passes `deriveAuthClientMetadata({ request })` for the client, and
// EnvironmentAuth.ts:1720 keeps it as a bot under the name it registered.
it("an MCP client is listed as a bot with the system and browser its user agent says (T3 McpOAuth.ts:575)", async () => {
	await signInMcpClient(ORIGIN, { code: pairCode(root), access: "read-only", name: "metadata agent", userAgent: LINUX_AGENT });
	const agent = (await listedClients()).find((client) => client["label"] === "metadata agent");
	expect(agent).toMatchObject({ deviceType: "bot", userAgent: LINUX_AGENT, os: "Linux", browser: "Chrome" });
});
