// The preview's tab against a browser that only records what it is asked (a host-owned `source`), so what a tab sends
// can be checked without a Chromium.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { AuthDiagnosticsReadScope, AuthStandardClientScopes, EnvironmentScopeRequiredError, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { AuthStore } from "../src/t3/auth.ts";
import { nullLogger } from "../src/t3/logging.ts";
import type { PreviewBrowserSource } from "../src/t3/preview-config.ts";
import { makePreviewStreamHandler } from "../src/t3/preview-http.ts";
import { PreviewSessions } from "../src/t3/preview.ts";

/** A browser that answers every call a tab makes and records the ones that matter here. `loaded`: a page's `goto`
 * answers only once it has (a page that is still loading). `held`: a `newPage`, `clearCookies` or a CDP method answers only
 * once its promise has. */
function fakeBrowser(loaded?: Promise<void>, held: { newPage?: Promise<void>; clearCookies?: Promise<void>; cdp?: Record<string, Promise<void>> } = {}) {
	const calls: string[] = [];
	const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
	let currentUrl = "http://workspace:3000/";
	let firstHistoryUrl = "http://workspace:3000/start";
	let lastPage: unknown;
	const cdp = {
		send: async (method: string, params?: Record<string, unknown>) => {
			calls.push(params?.["ignoreCache"] === true ? `cdp ${method} ignoreCache` : `cdp ${method}`);
			await held.cdp?.[method];
			if (method === "Page.getNavigationHistory") return { currentIndex: 1, entries: [{ url: firstHistoryUrl }, { url: currentUrl }] };
			if (method === "Page.captureScreenshot") return { data: "AA==" };
			return {};
		},
		on: () => undefined,
	};
	const newPage = async () => {
		calls.push("newPage");
		await held.newPage;
		// A page takes a moment to open, as a real one does.
		await new Promise((resolve) => setTimeout(resolve, 10));
		const page = {
			setDefaultTimeout: () => undefined,
			setDefaultNavigationTimeout: () => undefined,
			on: (event: string, handler: (...args: unknown[]) => void) => {
				listeners.set(event, [...(listeners.get(event) ?? []), handler]);
			},
			mainFrame: () => page,
			goto: async () => {
				calls.push("goto");
				await loaded;
				return null;
			},
			reload: async () => {
				calls.push("page.reload");
				return null;
			},
			goBack: async () => {
				calls.push("goBack");
				return null;
			},
			title: async () => "",
			url: () => currentUrl,
			close: async () => {
				calls.push("page.close");
			},
			emulateMedia: async () => undefined,
		};
		lastPage = page;
		return page;
	};
	const context = { newPage, newCDPSession: async () => cdp, on: () => undefined, isClosed: () => false, clearCookies: async () => {
		calls.push("clearCookies");
		await held.clearCookies;
	} };
	const source: PreviewBrowserSource = { browser: async () => ({}) as never, context: async () => context as never };
	const emitPage = (event: string, ...args: unknown[]) => {
		for (const handler of listeners.get(event) ?? []) handler(...args);
	};
	return { calls, source, emitPage, setUrl: (url: string) => { currentUrl = url; }, setFirstHistoryUrl: (url: string) => { firstHistoryUrl = url; }, page: () => lastPage };
}

const sink = { frame: () => undefined, json: () => undefined, close: () => undefined };

describe("a preview tab on a recording browser", () => {
	it("opens one page for an agent's tab, and a plain reload reloads it", async () => {
		const { calls, source } = fakeBrowser();
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			expect(calls.filter((call) => call === "newPage")).toHaveLength(1);
			const viewer = await preview.attach({ threadId: "thread", tabId: session.id, canOperate: true, maxWidth: 800, maxHeight: 600 }, sink);
			await viewer.input({ type: "takeControl" });
			await viewer.input({ type: "reload" });
			expect(calls).toContain("page.reload");
		} finally {
			await preview.closeAll();
		}
	});

	it("honors a configured agentTabIdleMs and keeps a viewed tab open", async () => {
		const { source } = fakeBrowser();
		const preview = new PreviewSessions({ source, agentTabIdleMs: 25 }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			const viewer = await preview.attach({ threadId: "thread", tabId: session.id, canOperate: true, maxWidth: 800, maxHeight: 600 }, sink);
			await new Promise((resolve) => setTimeout(resolve, 60));
			await preview.sweepIdleTabs();
			expect(preview.list(ThreadId.make("thread")).sessions).toHaveLength(1);
			viewer.close();
			await new Promise((resolve) => setTimeout(resolve, 60));
			await preview.sweepIdleTabs();
			expect(preview.list(ThreadId.make("thread")).sessions).toHaveLength(0);
		} finally {
			await preview.closeAll();
		}
	});

	// T3's "Hard reload" (`preview.adjust` with `hardReload`) reloads bypassing the cache (`Page.reload` with
	// `ignoreCache: true`, ServerBrowser.ts); a plain `page.reload` would serve cached files.
	it("a hard reload bypasses the cache, as T3's does", async () => {
		const { calls, source } = fakeBrowser();
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			await preview.adjust({ threadId: "thread", tabId: session.id, hardReload: true } as never);
			expect(calls).toContain("cdp Page.reload ignoreCache");
		} finally {
			await preview.closeAll();
		}
	});

	// T3 clears, then reloads (ServerBrowser.ts, the tab's `resized` setting): the reload loads without what was cleared.
	it("a hard reload with a clear clears first, as T3's does", async () => {
		const { calls, source } = fakeBrowser();
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			for (const [clear, cleared] of [["cache", "cdp Network.clearBrowserCache"], ["cookies", "clearCookies"]] as const) {
				calls.length = 0;
				await preview.adjust({ threadId: "thread", tabId: session.id, hardReload: true, clear } as never);
				expect(calls.filter((call) => call === cleared || call === "cdp Page.reload ignoreCache")).toEqual([cleared, "cdp Page.reload ignoreCache"]);
			}
		} finally {
			await preview.closeAll();
		}
	});

	// The stream's `reload` with `ignoreCache: true` (the web app's reload that skips the cache) sends `Page.reload` with
	// `ignoreCache: true`, as T3's does (ServerBrowser.ts); `preview.ts` once spread `{}` either way.
	it("a viewer's reload with ignoreCache bypasses the cache, as T3's does", async () => {
		const { calls, source } = fakeBrowser();
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			const viewer = await preview.attach({ threadId: "thread", tabId: session.id, canOperate: true, maxWidth: 800, maxHeight: 600 }, sink);
			await viewer.input({ type: "takeControl" });
			await viewer.input({ type: "reload", ignoreCache: true });
			expect(calls).toContain("cdp Page.reload ignoreCache");
		} finally {
			await preview.closeAll();
		}
	});

	// T3's `leaveBusyPage` (ServerBrowser.ts, ServerBrowserPage.ts `stopUnresponsiveScript`): a page whose script never
	// yields does not answer a probe within a second, and its script is terminated before the page is reloaded or left;
	// else the navigation would wait on the script for good.
	it("a page script that never yields is stopped before a reload, a navigation or a step back, as T3's is", async () => {
		const { calls, source } = fakeBrowser(undefined, { cdp: { "Runtime.evaluate": new Promise<void>(() => {}) } });
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			const viewer = await preview.attach({ threadId: "thread", tabId: session.id, canOperate: true, maxWidth: 800, maxHeight: 600 }, sink);
			await viewer.input({ type: "takeControl" });
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const steps = [
				[() => viewer.input({ type: "reload" }), "page.reload"],
				[() => viewer.input({ type: "reload", ignoreCache: true }), "cdp Page.reload ignoreCache"],
				[() => viewer.input({ type: "navigate", url: "http://workspace:3000/next" }), "goto"],
				[() => viewer.input({ type: "history", delta: -1 }), "goBack"],
				[() => preview.adjust({ threadId: "thread", tabId: session.id, hardReload: true } as never), "cdp Page.reload ignoreCache"],
			] as const;
			for (const [step, call] of steps) {
				calls.length = 0;
				const done = step();
				await vi.advanceTimersByTimeAsync(1_000);
				await done;
				expect(calls.filter((made) => made === "cdp Runtime.evaluate" || made === "cdp Runtime.terminateExecution" || made === call), call).toEqual(["cdp Runtime.evaluate", "cdp Runtime.terminateExecution", call]);
			}
		} finally {
			vi.useRealTimers();
			await preview.closeAll();
		}
	});

	// Every step that crosses to the browser is bounded (preview.ts): a browser that stops answering a reload sent over
	// CDP must not leave `preview.adjust`, or a viewer's input, unanswered for good.
	it("a reload sent over CDP that the browser never answers gives up after the CDP time limit", async () => {
		const { source } = fakeBrowser(undefined, { cdp: { "Page.reload": new Promise<void>(() => {}) } });
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			const viewer = await preview.attach({ threadId: "thread", tabId: session.id, canOperate: true, maxWidth: 800, maxHeight: 600 }, sink);
			await viewer.input({ type: "takeControl" });
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const settled: string[] = [];
			void preview.adjust({ threadId: "thread", tabId: session.id, hardReload: true } as never).then(() => settled.push("adjust"));
			// A viewer's input that fails is answered with the control state, not an error (`PreviewTab.input`).
			void viewer.input({ type: "reload", ignoreCache: true }).then(() => settled.push("input"));
			await vi.advanceTimersByTimeAsync(5_001);
			expect(settled.sort()).toEqual(["adjust", "input"]);
		} finally {
			vi.useRealTimers();
			await preview.closeAll();
		}
	});

	// The same for T3's "Clear cookies" and "Clear cache": a browser that stops answering must not leave the request (and
	// the panel's error toast) waiting for good.
	it("a clear the browser never answers gives up after the CDP time limit", async () => {
		const never = new Promise<void>(() => {});
		const { source } = fakeBrowser(undefined, { clearCookies: never, cdp: { "Network.clearBrowserCache": never } });
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const settled: string[] = [];
			for (const clear of ["cookies", "cache"] as const) void preview.adjust({ threadId: "thread", tabId: session.id, clear } as never).then(() => settled.push(clear));
			await vi.advanceTimersByTimeAsync(5_001);
			expect(settled.sort()).toEqual(["cache", "cookies"]);
		} finally {
			vi.useRealTimers();
			await preview.closeAll();
		}
	});

	// A viewer that attaches while the agent's tab opens (the client attaches as soon as it sees the revealed tab) waits
	// for the page being opened. A second page would be left open in the browser, the first with the tab's hooks.
	it("a viewer that attaches while the agent's tab opens shares its page", async () => {
		const { calls, source } = fakeBrowser();
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			let attached: Promise<unknown> | undefined;
			preview.subscribe((event) => {
				if (event.type === "opened") attached = preview.attach({ threadId: "thread", tabId: event.tabId, canOperate: false, maxWidth: 800, maxHeight: 600 }, sink);
			});
			await preview.openAgentSession("thread", "http://workspace:3000/");
			await attached;
			expect(calls.filter((call) => call === "newPage")).toHaveLength(1);
		} finally {
			await preview.closeAll();
		}
	});

	// A person watches an agent's page load: a viewer is attached and sent the tab's state while the first load is still
	// under way, as in T3, whose `createTab` starts the first navigation and does not wait for it. The agent's own open
	// waits for the load.
	it("a viewer attaches while the agent's page is still loading; the agent's open waits for the load", async () => {
		let finish = () => {};
		const { calls, source } = fakeBrowser(new Promise<void>((resolve) => (finish = resolve)));
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			let tabId = "";
			preview.subscribe((event) => {
				if (event.type === "opened") tabId = event.tabId;
			});
			let opened = false;
			const agent = preview.openAgentSession("thread", "http://workspace:3000/").then((session) => ((opened = true), session));
			while (!calls.includes("goto")) await new Promise((resolve) => setTimeout(resolve, 5));
			const got: unknown[] = [];
			await preview.attach({ threadId: "thread", tabId, canOperate: false, maxWidth: 800, maxHeight: 600 }, { ...sink, json: (message: unknown) => void got.push(message) });
			expect(got.length, "the viewer was sent the tab's state").toBeGreaterThan(0);
			expect(calls).toContain("cdp Page.startScreencast");
			expect(opened, "the agent still waits for the load").toBe(false);
			finish();
			await agent;
			expect(calls.filter((call) => call === "newPage")).toHaveLength(1);
		} finally {
			finish();
			await preview.closeAll();
		}
	});

	// A tab closed while its page opens (newPage takes 10ms here) closes that page, as T3's `closedPendingTabs` does,
	// instead of leaving it open in the browser.
	it("a tab closed while its page opens leaves no page open", async () => {
		const { calls, source } = fakeBrowser();
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			let closing: Promise<void> | undefined;
			preview.subscribe((event) => {
				if (event.type === "opened") setTimeout(() => (closing = preview.close({ threadId: ThreadId.make(event.threadId), tabId: event.tabId })), 5);
			});
			const opened = await preview.openAgentSession("thread", "http://workspace:3000/").catch((error: Error) => error);
			await closing;
			expect(calls.filter((call) => call === "newPage")).toHaveLength(1);
			expect(calls).toContain("page.close");
			expect(opened).toBeInstanceOf(Error);
			expect((opened as Error).message).toBe("The preview tab was closed while it was opening.");
		} finally {
			await preview.closeAll();
		}
	});

	// A person who closes the agent's tab while it loads ends that open, and only that: the browser is not unwell, so it
	// is not restarted (a restart closes every other thread's tabs). T3 fails such a tab's opening and nothing else.
	it("a tab closed while the agent's page loads does not restart the browser", async () => {
		let fail = (_error: Error) => {};
		const { calls, source } = fakeBrowser(new Promise<void>((_resolve, reject) => (fail = reject)));
		const preview = new PreviewSessions({ source: { ...source, restart: async (reason) => void calls.push(`restart ${reason}`) } }, nullLogger);
		try {
			let tabId = "";
			preview.subscribe((event) => {
				if (event.type === "opened") tabId = event.tabId;
			});
			const opened = preview.openAgentSession("thread", "http://workspace:3000/").catch((error: Error) => error);
			while (!calls.includes("goto")) await new Promise((resolve) => setTimeout(resolve, 5));
			await preview.close({ threadId: ThreadId.make("thread"), tabId });
			// Chromium fails the navigation of a page that closed.
			fail(new Error("page.goto: Target page, context or browser has been closed"));
			expect(await opened).toBeInstanceOf(Error);
			expect(calls.filter((call) => call.startsWith("restart"))).toEqual([]);
		} finally {
			fail(new Error("done"));
			await preview.closeAll();
		}
	});

	// A person who closes a tab stuck because the browser hangs does not make the hang the person's: the open fails by
	// its own time limit, and the browser is restarted as for any open that timed out.
	it("a tab closed while a hung browser opens its page still restarts the browser", async () => {
		const { calls, source } = fakeBrowser(undefined, { newPage: new Promise<void>(() => {}) });
		const preview = new PreviewSessions({ source: { ...source, restart: async (reason) => void calls.push(`restart ${reason}`) } }, nullLogger);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let tabId = "";
			preview.subscribe((event) => {
				if (event.type === "opened") tabId = event.tabId;
			});
			const opened = preview.openAgentSession("thread", "http://workspace:3000/").catch((error: Error) => error);
			await vi.advanceTimersByTimeAsync(10);
			expect(calls).toContain("newPage");
			await preview.close({ threadId: ThreadId.make("thread"), tabId });
			await vi.advanceTimersByTimeAsync(20_001);
			expect(((await opened) as Error).message).toBe("preview page timed out after 20000 ms");
			expect(calls.filter((call) => call.startsWith("restart"))).toEqual(["restart agent preview failed"]);
		} finally {
			vi.useRealTimers();
			await preview.closeAll();
		}
	});

	// T3 answers a new viewer with a still when an idle page does not repaint for the screencast, and tells it that
	// in-place frame caps are supported, so changing the panel size does not reconnect (and drop control).
	it("starts a viewer with a still frame and advertises frameCapSupport", async () => {
		const { calls, source } = fakeBrowser();
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			const frames: Uint8Array[] = [];
			const json: unknown[] = [];
			await preview.attach({ threadId: "thread", tabId: session.id, canOperate: true, maxWidth: 800, maxHeight: 600 }, { ...sink, frame: (data) => void frames.push(data), json: (value) => void json.push(value) });
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(calls).toContain("cdp Page.captureScreenshot");
			expect(frames).toHaveLength(1);
			expect(json).toContainEqual({ type: "frameCapSupported" });
			const viewer = await preview.attach({ threadId: "thread", tabId: session.id, canOperate: true, maxWidth: 800, maxHeight: 600 }, sink);
			await viewer.input({ type: "pause" });
			await viewer.input({ type: "resume" });
			expect(calls.filter((call) => call === "cdp Page.startScreencast")).toHaveLength(2);
		} finally {
			await preview.closeAll();
		}
	});

	// T3's `resize` input only changes the page viewport while the session setting is `fill`; it must not turn the
	// toolbar's fill setting into a fixed viewport. Back also never returns to the tab's initial about:blank.
	it("keeps fill viewport on viewer resize and refuses Back to about:blank", async () => {
		const { calls, source } = fakeBrowser();
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			const session = await preview.openAgentSession("thread", "http://workspace:3000/");
			const viewer = await preview.attach({ threadId: "thread", tabId: session.id, canOperate: true, maxWidth: 800, maxHeight: 600 }, sink);
			await viewer.input({ type: "takeControl" });
			await viewer.input({ type: "resize", width: 900, height: 700 });
			expect(calls).toContain("cdp Emulation.setDeviceMetricsOverride");
			expect(preview.list("thread").sessions[0]?.viewport).toEqual({ _tag: "fill" });
			// A tab whose history starts at about:blank has nowhere to go Back.
			const browser = fakeBrowser();
			browser.setFirstHistoryUrl("about:blank");
			const atBlank = new PreviewSessions({ source: browser.source }, nullLogger);
			try {
				const blank = await atBlank.openAgentSession("thread", "http://workspace:3000/");
				const blankViewer = await atBlank.attach({ threadId: "thread", tabId: blank.id, canOperate: true, maxWidth: 800, maxHeight: 600 }, sink);
				await blankViewer.input({ type: "takeControl" });
				await blankViewer.input({ type: "history", delta: -1 });
				expect(browser.calls).not.toContain("goBack");
			} finally {
				await atBlank.closeAll();
			}
		} finally {
			await preview.closeAll();
		}
	});

	// T3's `reportLoaded` on `framenavigated` for same-document routes: an SPA navigation fires no load event, and
	// must settle back to Success instead of leaving the panel's loading bar up for good.
	it("reports a same-document navigation as done", async () => {
		const { source, emitPage, setUrl, page } = fakeBrowser();
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			await preview.openAgentSession("thread", "http://workspace:3000/");
			emitPage("load");
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(preview.list("thread").sessions[0]?.navStatus).toMatchObject({ _tag: "Success", url: "http://workspace:3000/" });
			setUrl("http://workspace:3000/route");
			emitPage("framenavigated", page());
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(preview.list("thread").sessions[0]?.navStatus).toMatchObject({ _tag: "Success", url: "http://workspace:3000/route" });
		} finally {
			await preview.closeAll();
		}
	});

	// A tab closed while its page is set up (user agent, viewport) fails the open with the same words as a tab closed
	// before its page came, not with a TypeError from the CDP session `close()` let go: an agent reads that error.
	it("a tab closed while its page is being set up fails the open with the closed tab's words", async () => {
		let release = () => {};
		const { calls, source } = fakeBrowser(undefined, { cdp: { "Emulation.setDeviceMetricsOverride": new Promise<void>((resolve) => (release = resolve)) } });
		const preview = new PreviewSessions({ source }, nullLogger);
		try {
			let tabId = "";
			preview.subscribe((event) => {
				if (event.type === "opened") tabId = event.tabId;
			});
			const opened = preview.openAgentSession("thread", "http://workspace:3000/").catch((error: Error) => error);
			while (!calls.includes("cdp Emulation.setDeviceMetricsOverride")) await new Promise((resolve) => setTimeout(resolve, 5));
			await preview.close({ threadId: ThreadId.make("thread"), tabId });
			release();
			expect(((await opened) as Error).message).toBe("The preview tab was closed while it was opening.");
			expect(calls).toContain("page.close");
		} finally {
			release();
			await preview.closeAll();
		}
	});

	// The bridge gives a new page 20 s (T3 waits without a limit). A page that comes after that belongs to no tab and
	// would stay open in the browser for good: it is closed when it comes.
	it("a page that opens after its time is up is closed", async () => {
		let release = () => {};
		const { calls, source } = fakeBrowser(undefined, { newPage: new Promise<void>((resolve) => (release = resolve)) });
		const preview = new PreviewSessions({ source }, nullLogger);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const snapshot = preview.open({ threadId: ThreadId.make("thread"), url: "http://workspace:3000/" } as never);
			const attached = preview.attach({ threadId: "thread", tabId: snapshot.tabId, canOperate: false, maxWidth: 800, maxHeight: 600 }, sink).catch((error: Error) => error);
			await vi.advanceTimersByTimeAsync(20_001);
			expect(((await attached) as Error).message).toBe("preview page timed out after 20000 ms");
			release();
			await vi.advanceTimersByTimeAsync(20);
			expect(calls).toContain("page.close");
		} finally {
			vi.useRealTimers();
			release();
			await preview.closeAll();
		}
	});
});

/** The preview stream's route alone, in process, on port 4840, over the recording browser and a paired client. */
async function streamServer(scopes: readonly string[] = AuthStandardClientScopes) {
	const { source } = fakeBrowser();
	const preview = new PreviewSessions({ source }, nullLogger);
	const dir = mkdtempSync(join(tmpdir(), "pi-t3-preview-stream-"));
	const auth = new AuthStore(dir, { tokenTtlSeconds: 3600 });
	const exchanged = auth.exchange(auth.createPairingLink({ scopes: [...scopes] }).credential, {});
	if ("refused" in exchanged) throw new Error(`exchange refused: ${exchanged.refused}`);
	const hash = exchanged.session.session.hash;
	const httpServer = createServer();
	const listening = new Promise((resolve) => httpServer.once("listening", resolve));
	const route = HttpRouter.add("GET", "/api/preview-stream/*", makePreviewStreamHandler({ auth, preview, resolveSession: () => undefined, sessionCookieName: "pi_durable_t3_session", log: nullLogger }));
	const server = Effect.runFork(Layer.launch(HttpRouter.serve(route, { disableLogger: true }).pipe(Layer.provide(NodeHttpServer.layer(() => httpServer, { host: "127.0.0.1", port: 4840 })))) as Effect.Effect<never>);
	await listening;
	const close = async () => {
		await Effect.runPromise(Fiber.interrupt(server));
		await preview.closeAll();
		rmSync(dir, { recursive: true, force: true });
	};
	return { auth, hash, preview, close };
}

/** An upgrade request the server answers without upgrading: its status and JSON body. */
function refusedUpgrade(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const request = httpRequest({ host: "127.0.0.1", port: 4840, path, headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
		request.on("response", (response) => {
			let text = "";
			response.on("data", (chunk) => (text += chunk));
			response.on("end", () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> }));
		});
		request.on("upgrade", () => reject(new Error("the server upgraded")));
		request.on("error", reject);
		request.end();
	});
}

describe("the preview stream on a recording browser", () => {
	// T3 ends a preview stream with its session (`sessions.awaitInvalidation`, ServerBrowserStream.ts), as the bridge's
	// `/ws` ends a socket whose token is no longer active: a device revoked from the Connections list stops seeing (and
	// driving) the server browser.
	it("a revoked device's preview stream ends, as its /ws socket does", async () => {
		const { auth, hash, preview, close } = await streamServer();
		let socket: WebSocket | undefined;
		try {
			const tab = await preview.openAgentSession("thread", "http://workspace:3000/");
			const { ticket } = auth.issueTicket(hash, "media");
			socket = new WebSocket(`ws://127.0.0.1:4840/api/preview-stream/ws?threadId=thread&tabId=${tab.id}&wsTicket=${encodeURIComponent(ticket)}`);
			const closed = new Promise((resolve) => socket!.once("close", resolve));
			// The tab's control state is the first thing an attached viewer is sent.
			await new Promise((resolve, reject) => {
				socket!.once("message", resolve);
				socket!.once("error", reject);
			});
			// The watch looks every two seconds: a stream whose device is not revoked stays open through a look.
			const kept = await Promise.race([closed.then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("still open"), 2_500))]);
			expect(kept).toBe("still open");
			auth.revokeClientSession(auth.sessionOfTokenHash(hash)!.id);
			const ended = await Promise.race([closed.then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("still open"), 6_000))]);
			expect(ended).toBe("closed");
		} finally {
			socket?.terminate();
			await close();
		}
	}, 15_000);

	// T3's media route refuses through `authenticateMediaRequest` (auth/http.ts): `EnvironmentAuthInvalidError` with the
	// credential's reason and a trace id, as the bridge's `/ws` answers.
	it("a stream without a valid credential is refused with T3's 401", async () => {
		const { close } = await streamServer();
		try {
			const missing = await refusedUpgrade("/api/preview-stream/ws?threadId=thread&tabId=tab");
			expect(missing.status).toBe(401);
			expect(missing.body).toEqual({ _tag: "EnvironmentAuthInvalidError", code: "auth_invalid", reason: "missing_credential", traceId: expect.any(String) });
			const invalid = await refusedUpgrade("/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=no-such-ticket");
			expect(invalid.status).toBe(401);
			expect(invalid.body).toEqual({ _tag: "EnvironmentAuthInvalidError", code: "auth_invalid", reason: "invalid_credential", traceId: expect.any(String) });
		} finally {
			await close();
		}
	});

	// The same `authenticateMediaRequest` refuses a session without orchestration:read with T3's
	// `EnvironmentScopeRequiredError` (`failEnvironmentScopeRequired`), which carries a trace id and no message.
	it("a stream for a session without orchestration:read is refused with T3's 403", async () => {
		const { auth, hash, close } = await streamServer([AuthDiagnosticsReadScope]);
		try {
			const { ticket } = auth.issueTicket(hash, "media");
			const refused = await refusedUpgrade(`/api/preview-stream/ws?threadId=thread&tabId=tab&wsTicket=${encodeURIComponent(ticket)}`);
			expect(refused.status).toBe(403);
			expect(refused.body).toEqual({ _tag: "EnvironmentScopeRequiredError", code: "insufficient_scope", requiredScope: "orchestration:read", requiredPermission: "orchestration:read", traceId: expect.any(String) });
			expect(() => Schema.decodeUnknownSync(EnvironmentScopeRequiredError)(refused.body)).not.toThrow();
		} finally {
			await close();
		}
	});
});
