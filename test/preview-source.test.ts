// The preview on a browser the host owns (`preview.source`): it opens its tabs in the context it is given, hands each
// page to the host before the first navigation, and never closes the host's browser or context. The browser part runs
// in the Chrome that `CHROMIUM` names (CI passes the runner's; Playwright's chrome-headless-shell works too) and is
// skipped without one.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nullLogger } from "../src/t3/logging.ts";
import type { PreviewBrowserSource } from "../src/t3/preview-config.ts";
import { PreviewSessions } from "../src/t3/preview.ts";

const CHROMIUM = process.env["CHROMIUM"];

describe("preview configuration", () => {
	it("needs a CDP endpoint or a source", () => {
		expect(() => new PreviewSessions({}, nullLogger)).toThrow("needs a CDP endpoint or a source");
	});

	it("an inert tab on a source touches no browser until a page is needed", async () => {
		let asked = 0;
		const source: PreviewBrowserSource = {
			browser: async () => {
				asked += 1;
				throw new Error("not used");
			},
			context: async () => {
				asked += 1;
				throw new Error("not used");
			},
		};
		const preview = new PreviewSessions({ source }, nullLogger);
		preview.open({ threadId: "thread" as never, url: "http://workspace:3000/" });
		await preview.closeAll();
		expect(asked).toBe(0);
	});
});

/** A Chromium with a DevTools endpoint, as Browserless gives one: the host connects over CDP. */
async function launchChromium(executable: string): Promise<{ wsUrl: string; child: ChildProcess; dir: string }> {
	const dir = await mkdtemp(join(tmpdir(), "preview-source-"));
	const child = spawn(executable, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
	const wsUrl = await new Promise<string>((resolve, reject) => {
		let seen = "";
		const timer = setTimeout(() => reject(new Error(`no DevTools endpoint: ${seen}`)), 20_000);
		child.stderr!.on("data", (chunk: Buffer) => {
			seen += chunk.toString();
			const match = /DevTools listening on (ws:\/\/\S+)/u.exec(seen);
			if (match !== null) {
				clearTimeout(timer);
				resolve(match[1]!);
			}
		});
		child.once("exit", (code) => reject(new Error(`chromium exited (${String(code)}): ${seen}`)));
	});
	return { wsUrl, child, dir };
}

describe.skipIf(CHROMIUM === undefined)("preview on a host-owned browser", () => {
	let launched: Awaited<ReturnType<typeof launchChromium>>;
	let browser: Browser;
	let profile: BrowserContext;
	let server: Server;
	let origin: string;

	// A runner's Chrome takes its time to start, and to open its first tab.
	beforeAll(async () => {
		launched = await launchChromium(CHROMIUM!);
		browser = await chromium.connectOverCDP(launched.wsUrl);
		profile = browser.contexts()[0]!;
		server = createServer((_request, response) => {
			response.setHeader("content-type", "text/html");
			response.end("<title>Hello</title><p>hello</p>");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
	}, 60_000);

	afterAll(async () => {
		await browser?.close().catch(() => undefined);
		server?.close();
		if (launched === undefined) return;
		// Chrome writes its profile as it exits: remove the directory once it has.
		const child = launched.child;
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill();
			await exited;
		}
		await rm(launched.dir, { recursive: true, force: true, maxRetries: 5 });
	});

	it("opens tabs in the given context, hands each page over first, and leaves the browser to its owner", { timeout: 60_000 }, async () => {
		const adopted: Page[] = [];
		const restarts: string[] = [];
		const source: PreviewBrowserSource = {
			browser: async () => browser,
			context: async () => profile,
			adoptPage: async (page) => {
				// Handed over before the first navigation.
				expect(page.url()).toBe("about:blank");
				adopted.push(page);
			},
			restart: async (reason) => {
				restarts.push(reason);
			},
		};
		const preview = new PreviewSessions({ source }, nullLogger);
		const session = await preview.openAgentSession("thread", `${origin}/`);
		expect(adopted).toEqual([session.page]);
		expect(session.page.context()).toBe(profile);
		expect(await session.page.title()).toBe("Hello");

		await session.close();
		expect(session.page.isClosed()).toBe(true);
		await preview.closeAll();
		expect(browser.isConnected()).toBe(true);
		expect(browser.contexts()).toContain(profile);
		expect(profile.pages().length).toBeGreaterThan(0);
		expect(restarts).toEqual([]);
	});

	it("a page the owner refuses is closed, the open fails, and the owner is asked to check its browser", { timeout: 60_000 }, async () => {
		const before = profile.pages().length;
		const restarts: string[] = [];
		const source: PreviewBrowserSource = {
			browser: async () => browser,
			context: async () => profile,
			adoptPage: async () => {
				throw new Error("refused");
			},
			restart: async (reason) => {
				restarts.push(reason);
			},
		};
		const preview = new PreviewSessions({ source }, nullLogger);
		await expect(preview.openAgentSession("thread", `${origin}/`)).rejects.toThrow("refused");
		expect(profile.pages().length).toBe(before);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(restarts).toEqual(["agent preview failed"]);
		await preview.closeAll();
		expect(browser.isConnected()).toBe(true);
	});
});
