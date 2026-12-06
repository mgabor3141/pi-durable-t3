// The pairing rate limiter counts and refuses wrong codes only, in the two exchange handlers (sec-bridge finding 4).
//
// It sat in a global middleware that compared the request's path with the two pairing routes and refused the address
// before the code was looked at. Two consequences, both probed below against a real child host:
//
//   - ten wrong codes from an address shut out a right code from it for a minute. Behind a proxy (claw's published port,
//     its tailnet proxy) every caller has one address, so one client's typos kept every other device from pairing.
//   - the router serves `/oauth/token/` and `/OAUTH/TOKEN` as the token route, and the middleware's exact comparison
//     did not see them: a caller who added a slash was never limited.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { waitListening } from "./ws-rpc.ts";
import { launch, pairCode, t3Dir, type Launched, seedProjects } from "./host-process-harness.ts";

const scratch = await mkdtemp(join(tmpdir(), "pi-durable-t3-pairing-limit-"));
const agentDir = join(scratch, "agent");
await mkdir(agentDir, { recursive: true });
const launched: Launched[] = [];
afterAll(async () => {
	for (const host of launched) host.child.kill("SIGKILL");
	await Promise.allSettled(launched.map((host) => host.exited));
	await rm(scratch, { recursive: true, force: true });
});

async function start(name: string, port: number) {
	const root = join(scratch, name);
	await mkdir(t3Dir(root), { recursive: true });
	await writeFile(join(root, "config.toml"), `listen = "127.0.0.1:${port}"\n`, "utf8");
	await seedProjects(root, []);
	const host = launch(root, port, {}, agentDir);
	launched.push(host);
	if (!(await waitListening(port))) throw new Error(`host did not bind ${port}: ${host.out()}`);
	return { root, host };
}

const exchange = (port: number, path: string, code: string) =>
	fetch(`http://127.0.0.1:${port}${path}`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
			subject_token: code,
			subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
			requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
		}).toString(),
		signal: AbortSignal.timeout(8000),
	});

const browserSession = (port: number, path: string, credential: string) =>
	fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential }), signal: AbortSignal.timeout(8000) });

it("ten wrong codes from an address do not shut out a right code from it, and a wrong one is still refused", async () => {
	const port = 5780;
	const { host, root } = await start("right-code", port);
	try {
		const statuses: number[] = [];
		for (let attempt = 0; attempt < 10; attempt++) statuses.push((await exchange(port, "/oauth/token", `guessed-code-${attempt}`)).status);
		expect(statuses, "the first ten wrong codes are answered as wrong").toEqual(Array(10).fill(401));
		const wrong = await exchange(port, "/oauth/token", "guessed-code-10");
		expect(wrong.status, "the eleventh wrong code is rate limited").toBe(429);
		expect(await wrong.text()).toBe("Too many pairing attempts; wait a minute.");
		expect((await browserSession(port, "/api/auth/browser-session", "guessed-code-11")).status, "the browser exchange shares the address's count").toBe(429);

		expect((await exchange(port, "/oauth/token", pairCode(root))).status, "a right code pairs a device").toBe(200);
		expect((await browserSession(port, "/api/auth/browser-session", pairCode(root))).status, "a right code pairs a browser").toBe(200);
	} finally {
		host.child.kill("SIGKILL");
		await host.exited;
	}
}, 90_000);

it("the limiter counts every spelling of a pairing route that the router serves", async () => {
	const port = 5781;
	const { host } = await start("spellings", port);
	try {
		const tokenPaths = ["/oauth/token/", "/OAUTH/TOKEN"];
		const browserPaths = ["/api/auth/browser-session/", "/API/AUTH/BROWSER-SESSION"];
		const statuses: number[] = [];
		for (let attempt = 0; attempt < 12; attempt++) {
			const response = attempt % 2 === 0 ? await exchange(port, tokenPaths[attempt % 4 === 0 ? 0 : 1]!, `guessed-${attempt}`) : await browserSession(port, browserPaths[attempt % 4 === 1 ? 0 : 1]!, `guessed-${attempt}`);
			statuses.push(response.status);
		}
		expect(statuses, "each spelling reaches the exchange, and the eleventh wrong code is rate limited").toEqual([...Array(10).fill(401), 429, 429]);
	} finally {
		host.child.kill("SIGKILL");
		await host.exited;
	}
}, 90_000);
