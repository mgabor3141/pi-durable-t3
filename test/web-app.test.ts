// Which web app the host serves is the integrator's choice: the one in the package, a build of its own, or none. And a
// web app served elsewhere may call the host only from an origin the integrator listed.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { attachT3, DESKTOP_APP_ORIGIN } from "../src/bridge.ts";
import { waitListening } from "./ws-rpc.ts";
import { makeThreads } from "./threads-harness.ts";

const PORT = 4915;

async function host(port: number, options: { webApp?: string | false; corsOrigins?: readonly string[] }) {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const warned: string[] = [];
	const t3 = await attachT3(f.harness, {
		models: f.model.models,
		stateDir: join(f.root, "t3-state"),
		env: new NodeExecutionEnv({ cwd: f.root }),
		listen: { host: "127.0.0.1", port },
		log: { info: () => {}, warn: (message) => void warned.push(message) },
		...options,
	});
	expect(await waitListening(port)).toBe(true);
	return { f, t3, warned, base: `http://127.0.0.1:${port}` };
}

it("serves the web app in the directory it is given, with T3's fallback to the app's page", async () => {
	const dir = join((await makeThreads({ projects: [] })).root, "own-build");
	mkdirSync(join(dir, "assets"), { recursive: true });
	writeFileSync(join(dir, "index.html"), "<p>a build of my own</p>");
	writeFileSync(join(dir, "assets", "app.js"), "export {};");
	const { t3, base } = await host(PORT, { webApp: dir });
	try {
		expect(await (await fetch(`${base}/`)).text()).toBe("<p>a build of my own</p>");
		expect(await (await fetch(`${base}/assets/app.js`)).text()).toBe("export {};");
		expect(await (await fetch(`${base}/pair`)).text(), "an app route is the app's page").toBe("<p>a build of my own</p>");
		expect((await fetch(`${base}/.well-known/t3/environment`)).headers.get("content-type"), "the API still wins").toContain("application/json");
	} finally {
		await t3.close();
	}
}, 60_000);

it("serves no web app when told so: a browser is told why there is no page, nothing is logged of a missing one, and T3's clients are answered", async () => {
	const { t3, base, warned } = await host(PORT + 1, { webApp: false });
	try {
		// The host's own address, a pairing link, and the page an MCP client's sign-in sends the user to.
		for (const path of ["/", "/pair", "/connect-agent?client_id=x", "/assets/app.js"]) {
			const page = await fetch(`${base}${path}`);
			expect([path, page.status, await page.text()]).toEqual([path, 404, "This host serves no web app, so there is no page here. T3's desktop and phone apps connect to it."]);
		}
		const descriptor = await fetch(`${base}/.well-known/t3/environment`);
		expect([descriptor.status, ((await descriptor.json()) as { label: string }).label]).toEqual([200, "pi"]);
		expect(warned.filter((message) => message.includes("web app"))).toEqual([]);
	} finally {
		await t3.close();
	}
}, 60_000);

it("refuses a directory that holds no web app, before it opens anything", async () => {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	await expect(
		attachT3(f.harness, { models: f.model.models, stateDir, env: new NodeExecutionEnv({ cwd: f.root }), listen: { host: "127.0.0.1", port: PORT + 2 }, webApp: join(f.root, "no-such-build") }),
	).rejects.toThrow(`webApp is not a built web app's directory (it has no index.html): ${join(f.root, "no-such-build")}`);
	expect(existsSync(stateDir), "the state dir was not made").toBe(false);
	expect(await waitListening(PORT + 2, 300), "nothing listens").toBe(false);
});

it("lets a web app served elsewhere call when its origin is listed beside the desktop app's, and no other", async () => {
	expect(DESKTOP_APP_ORIGIN).toBe("t3code://app");
	const { t3, base } = await host(PORT + 3, { webApp: false, corsOrigins: [DESKTOP_APP_ORIGIN, "https://app.example"] });
	// What a browser asks before a page's call with a bearer token, and what it must hear to let the call through.
	const preflight = async (origin: string) =>
		(await fetch(`${base}/api/auth/websocket-ticket`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } })).headers.get("access-control-allow-origin");
	try {
		expect(await preflight("https://app.example")).toBe("https://app.example");
		expect(await preflight(DESKTOP_APP_ORIGIN)).toBe(DESKTOP_APP_ORIGIN);
		expect(await preflight("https://other.example"), "an origin that is not listed is not named").not.toBe("https://other.example");
		// The calls a page makes to pair: the descriptor, then the code's exchange (here a wrong code: refused, readably).
		expect((await fetch(`${base}/.well-known/t3/environment`, { headers: { origin: "https://app.example" } })).headers.get("access-control-allow-origin")).toBe("https://app.example");
		const exchange = await fetch(`${base}/oauth/token`, {
			method: "POST",
			headers: { origin: "https://app.example", "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: "wrong", subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap", requested_token_type: "urn:ietf:params:oauth:token-type:access_token" }),
		});
		expect([exchange.status, exchange.headers.get("access-control-allow-origin")]).toEqual([401, "https://app.example"]);
	} finally {
		await t3.close();
	}
}, 60_000);
