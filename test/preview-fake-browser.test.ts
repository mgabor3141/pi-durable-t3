// The preview's tab against a browser that only records what it is asked (a host-owned `source`), so what a tab sends
// can be checked without a Chromium. Two of these show bugs that are not fixed yet; they are `it.fails` until they are.
import { describe, expect, it } from "vitest";
import { nullLogger } from "../src/t3/logging.ts";
import type { PreviewBrowserSource } from "../src/t3/preview-config.ts";
import { PreviewSessions } from "../src/t3/preview.ts";

/** A browser that answers every call a tab makes and records the ones that matter here. */
function fakeBrowser() {
	const calls: string[] = [];
	const cdp = {
		send: async (method: string, params?: Record<string, unknown>) => {
			calls.push(params?.["ignoreCache"] === true ? `cdp ${method} ignoreCache` : `cdp ${method}`);
			return method === "Page.getNavigationHistory" ? { currentIndex: 0, entries: [] } : {};
		},
		on: () => undefined,
	};
	const newPage = async () => {
		calls.push("newPage");
		// A page takes a moment to open, as a real one does.
		await new Promise((resolve) => setTimeout(resolve, 10));
		const page = {
			setDefaultTimeout: () => undefined,
			setDefaultNavigationTimeout: () => undefined,
			on: () => undefined,
			goto: async () => {
				calls.push("goto");
				return null;
			},
			reload: async () => {
				calls.push("page.reload");
				return null;
			},
			title: async () => "",
			url: () => "http://workspace:3000/",
			close: async () => undefined,
			emulateMedia: async () => undefined,
		};
		return page;
	};
	const context = { newPage, newCDPSession: async () => cdp, on: () => undefined, isClosed: () => false, clearCookies: async () => undefined };
	const source: PreviewBrowserSource = { browser: async () => ({}) as never, context: async () => context as never };
	return { calls, source };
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

	// Bug: T3's "Hard reload" (`preview.adjust` with `hardReload`) reloads bypassing the cache (`Page.reload` with
	// `ignoreCache: true`, ServerBrowser.ts); this host does a plain `page.reload`, so a hard reload serves cached files.
	it.fails("a hard reload bypasses the cache, as T3's does", async () => {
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

	// Bug: the stream's `reload` with `ignoreCache: true` (the web app's reload that skips the cache) is a plain reload
	// here: `preview.ts` spreads `message.ignoreCache === true ? {} : {}`, which is nothing either way.
	it.fails("a viewer's reload with ignoreCache bypasses the cache, as T3's does", async () => {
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

	// Bug: `PreviewTab.ensurePage` is not guarded against a second call while the first is opening the page. A viewer
	// that attaches while the agent's tab opens (the client attaches as soon as it sees the revealed tab) opens a second
	// page: the first is left open in the browser, and the second gets no page hooks (`#pageHooks` is already set).
	it.fails("a viewer that attaches while the agent's tab opens shares its page", async () => {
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
});
