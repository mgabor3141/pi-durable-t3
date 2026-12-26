// The preview manager's state machine, without a browser: T3's `preview.open` is bookkeeping; the page starts only
// when a viewer attaches. These cover URL normalization, the list/close shape, and the event stream that the client
// folds into its preview store.
import { describe, expect, it, vi } from "vitest";
import { PreviewSessionLookupError, PreviewInvalidUrlError, ThreadId } from "@t3tools/contracts";
import { nullLogger } from "../src/t3/logging.ts";
import { PreviewSessions, withTimeout } from "../src/t3/preview.ts";

const config = { cdpUrl: "ws://127.0.0.1:1/chromium" };
const thread = ThreadId.make("thread");

describe("preview sessions", () => {
	it("bounds a promise that a dead CDP target never settles", async () => {
		vi.useFakeTimers();
		try {
			const pending = withTimeout(new Promise<never>(() => undefined), 1_000, "preview step");
			const failed = expect(pending).rejects.toThrow("preview step timed out after 1000 ms");
			await vi.advanceTimersByTimeAsync(1_000);
			await failed;
		} finally {
			vi.useRealTimers();
		}
	});

	it("open records a loading snapshot, list returns it, close emits closed", async () => {
		const preview = new PreviewSessions(config, nullLogger);
		const events: string[] = [];
		preview.subscribe((event) => events.push(event.type));
		const snapshot = preview.open({ threadId: thread, url: "http://workspace:3000/", runtime: "server" });
		expect(snapshot.navStatus).toEqual({ _tag: "Loading", url: "http://workspace:3000/", title: "" });
		expect(snapshot.runtime).toBe("server");
		expect(preview.list(thread).sessions).toHaveLength(1);
		expect(preview.list(ThreadId.make("other")).sessions).toHaveLength(0);
		await preview.close({ threadId: thread });
		expect(preview.list(thread).sessions).toHaveLength(0);
		expect(events).toEqual(["opened", "closed"]);
		expect(events.length).toBe(2);
	});

	it("an inert open has no URL and no page", async () => {
		const preview = new PreviewSessions(config, nullLogger);
		const snapshot = preview.open({ threadId: thread });
		expect(snapshot.navStatus).toEqual({ _tag: "Idle" });
		expect(snapshot.runtime).toBe("server");
		await preview.closeAll();
	});

	it("refuses non-http URLs with the contract's typed error", () => {
		const preview = new PreviewSessions(config, nullLogger);
		expect(() => preview.open({ threadId: thread, url: "file:///etc/passwd" })).toThrow(PreviewInvalidUrlError);
	});

	it("caps tabs at eight per thread and thirty-two overall", async () => {
		const preview = new PreviewSessions(config, nullLogger);
		for (let index = 0; index < 8; index += 1) preview.open({ threadId: thread });
		expect(() => preview.open({ threadId: thread })).toThrow("Too many preview tabs for this thread");
		for (let index = 0; index < 24; index += 1) preview.open({ threadId: ThreadId.make(`thread-${String(index)}`) });
		expect(() => preview.open({ threadId: ThreadId.make("one-too-many") })).toThrow("Too many preview tabs overall");
		await preview.closeAll();
	});

	it("an unknown tab is the contract's lookup error", async () => {
		const preview = new PreviewSessions(config, nullLogger);
		await expect(preview.resize({ threadId: thread, tabId: "missing", viewport: { _tag: "fill" } })).rejects.toBeInstanceOf(PreviewSessionLookupError);
	});

	it("honors configured tab idle limits and rejects invalid values", async () => {
		expect(() => new PreviewSessions({ ...config, agentTabIdleMs: 0 }, nullLogger)).toThrow("agentTabIdleMs");
		expect(() => new PreviewSessions({ ...config, userTabIdleMs: -1 }, nullLogger)).toThrow("userTabIdleMs");
		const preview = new PreviewSessions({ ...config, userTabIdleMs: 20 }, nullLogger);
		try {
			preview.open({ threadId: thread, url: "http://workspace:3000/", runtime: "server" });
			await new Promise((resolve) => setTimeout(resolve, 50));
			await preview.sweepIdleTabs();
			expect(preview.list(thread).sessions).toHaveLength(0);
		} finally {
			await preview.closeAll();
		}
	});
});
