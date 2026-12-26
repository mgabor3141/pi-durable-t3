// A small server-side preview browser for T3's preview panel. T3's own server runs a headless Chromium beside the
// environment; this host does the same through a CDP endpoint (Browserless, or any Chromium speaking the same
// protocol). The preview RPCs own the tab bookkeeping; the stream route (`preview-http.ts`) owns the socket.
//
// Nothing here is a page reader: `fetch_page` and the harness browser tools are separate. This exists so a user can
// see and drive a local dev server from T3's web or mobile client, without exposing the workspace network to the
// device.
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Dialog, type Page } from "playwright-core";
import {
	FILL_PREVIEW_VIEWPORT,
	PreviewInvalidUrlError,
	PreviewSessionLookupError,
	ThreadId,
	type PreviewAdjustInput,
	type PreviewCloseInput,
	type PreviewEvent,
	type PreviewListResult,
	type PreviewOpenInput,
	type PreviewReportStatusInput,
	type PreviewResizeInput,
	type PreviewSessionSnapshot,
	type PreviewViewportSetting,
} from "@t3tools/contracts";
import type { Logger } from "./logging.ts";
import type { PreviewBrowserConfig } from "./preview-config.ts";

const CONNECT_TIMEOUT_MS = 30_000;
const NAVIGATION_TIMEOUT_MS = 45_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

/**
 * Client hints to match a Chrome user agent: without them a Chromium build keeps advertising itself in
 * `navigator.userAgentData` even when the user agent string has been overridden.
 */
function clientHints(userAgent: string): { brands: { brand: string; version: string }[]; fullVersionList: { brand: string; version: string }[]; platform: string; platformVersion: string; architecture: string; model: string; mobile: boolean; bitness: string; wow64: boolean } | undefined {
	const match = /(?:Chrome|Chromium)\/(\d+)/u.exec(userAgent);
	if (match === null) return undefined;
	const major = match[1] ?? "0";
	const windows = userAgent.includes("Windows");
	const mac = userAgent.includes("Mac OS X");
	return {
		brands: [{ brand: "Chromium", version: major }, { brand: "Google Chrome", version: major }, { brand: "Not:A-Brand", version: "24" }],
		fullVersionList: [{ brand: "Chromium", version: `${major}.0.0.0` }, { brand: "Google Chrome", version: `${major}.0.0.0` }, { brand: "Not:A-Brand", version: "24.0.0.0" }],
		platform: windows ? "Windows" : mac ? "macOS" : "Linux",
		platformVersion: windows ? "19.0.0" : mac ? "15.0.0" : "6.8.0",
		architecture: "x86",
		model: "",
		mobile: false,
		bitness: "64",
		wow64: false,
	};
}
const MAX_TABS_PER_THREAD = 8;
const MAX_TABS_TOTAL = 32;
const DEFAULT_AGENT_TAB_IDLE_MS = 4 * 60 * 60_000;
const DEFAULT_USER_TAB_IDLE_MS = 24 * 60 * 60_000;
const TAB_SWEEP_MS = 60_000;
const BROWSER_IDLE_MS = 3 * 24 * 60 * 60_000;
const MAX_VIEWERS = 4;
const MAX_URL_LENGTH = 2_048;
const PAGE_OPEN_TIMEOUT_MS = 20_000;
const CDP_TIMEOUT_MS = 5_000;
const AGENT_OPEN_TIMEOUT_MS = 60_000;


export type PreviewViewerSink = {
	readonly frame: (data: Uint8Array) => void;
	readonly json: (value: unknown) => void;
	readonly close: (code: number, reason: string) => void;
};

interface PreviewViewer {
	readonly id: string;
	readonly canOperate: boolean;
	ack(): void;
	input(value: unknown): Promise<void>;
	close(code?: number, reason?: string): void;
}

/** A preview tab an agent can drive: the same Playwright page T3 streams to the user. */
type PreviewAgentSession = {
	readonly id: string;
	readonly page: Page;
	touch(): void;
	close(): Promise<void>;
};

type EventDraft =
	| { type: "opened" | "navigated" | "resized"; threadId: string; tabId: string; createdAt: string; snapshot: PreviewSessionSnapshot }
	| { type: "closed"; threadId: string; tabId: string; createdAt: string }
	| { type: "failed"; threadId: string; tabId: string; createdAt: string; url: string; title: string; code: number; description: string };

const now = () => new Date().toISOString();
const keyOf = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

/**
 * T3's `stopUnresponsiveScript` (ServerBrowserPage.ts).
 * A same-site navigation reuses the renderer, so it never commits while a page script holds it.
 * Call before starting the navigation: Chrome does not deliver a terminate once one is pending.
 */
const stopUnresponsiveScript = async (cdp: CDPSession, budgetMs = Infinity) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const answered = cdp.send("Runtime.evaluate", { expression: "0" }).then(
		() => true,
		() => true,
	);
	const expired = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), Math.min(budgetMs, UNRESPONSIVE_SCRIPT_PROBE_MS));
	});
	const responsive = await Promise.race([answered, expired]).finally(() => clearTimeout(timer));
	// Not awaited: a renderer blocked on something other than script may never acknowledge it.
	if (!responsive) void cdp.send("Runtime.terminateExecution").catch(() => undefined);
};

/** A step that did not answer in time: the browser may be unwell, where any other failure has a cause of its own. */
export class TimeoutError extends Error {}

const SELECT_MENU_OPTION_LIMIT = 10_000;
const SELECT_MENU_LABEL_LIMIT = 150;
const GUARD_SELECT_AT_POINT_SCRIPT = `(x, y, optionLimit) => {
  let element = document.elementFromPoint(x, y);
  while (element && element.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (element && element.tagName === "OPTION") element = element.closest("select");
  if (!element || element.tagName !== "SELECT" || element.multiple || element.size > 1 || element.matches(":disabled")) return null;
  if (getComputedStyle(element).appearance === "base-select" && getComputedStyle(element, "::picker(select)").appearance === "base-select") return null;
  if (element.options.length > optionLimit) return null;
  const state = { select: element, pressed: false, cancelled: false };
  let settled = false;
  const settle = (event) => {
    if (settled || !event.composedPath().includes(element)) return;
    settled = true;
    state.pressed = !event.defaultPrevented;
    Event.prototype.preventDefault.call(event);
    if (state.pressed) element.focus({ preventScroll: true });
  };
  const watch = (event) => {
    event.preventDefault = function () {
      if (this.composedPath().includes(element)) state.cancelled = true;
      return Event.prototype.preventDefault.call(this);
    };
    for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
      const stop = event[name];
      event[name] = function () {
        settle(this);
        return stop.call(this);
      };
    }
  };
  addEventListener("mousedown", watch, true);
  addEventListener("mousedown", settle);
  state.stop = () => {
    removeEventListener("mousedown", watch, true);
    removeEventListener("mousedown", settle);
  };
  return state;
}`;
const OFFER_SELECT_MENU_SCRIPT = `function (labelLimit, optionLimit) {
  const select = this.select;
  if (!this.pressed || this.cancelled || !select.isConnected || !select.ownerDocument.defaultView) return null;
  if (select.options.length > optionLimit) return null;
  const { left, top, width, height } = select.getBoundingClientRect();
  const view = select.ownerDocument.defaultView;
  const shown = (element) => !element.hidden && view.getComputedStyle(element).display !== "none";
  this.offered = Array.from(select.options).filter((option) => shown(option) && (option.parentElement.tagName !== "OPTGROUP" || shown(option.parentElement)));
  return {
    options: this.offered.map((option) => ({ label: option.label.slice(0, labelLimit).replace(/[\\uD800-\\uDBFF]$/u, ""), disabled: option.matches(":disabled") })),
    selectedIndex: this.offered.indexOf(select.options[select.selectedIndex]),
    x: left,
    y: top,
    width,
    height,
  };
}`;
const CHOOSE_SELECT_OPTION_SCRIPT = `function (index) {
  const { select, offered } = this;
  const option = offered && offered[index];
  if (!option || !option.isConnected || !select.ownerDocument.defaultView || option.closest("select") !== select) return;
  if (option.matches(":disabled") || select.matches(":disabled") || option.selected) return;
  option.selected = true;
  select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}`;
const CLIPBOARD_TEXT_LIMIT = 1024 * 1024;
const CLIPBOARD_WORLD = "t3-preview-clipboard";
const CLIPBOARD_SCRIPT = `(() => {
  let keying = false;
  const copies = [];
  addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.altKey || event.ctrlKey === event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key !== "c" && key !== "x") return;
    keying = true;
    copies.push({ at: Date.now(), text: "" });
    setTimeout(() => { keying = false; });
  }, true);
  const selection = () => {
    let field = document.activeElement;
    while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
    if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.selectionStart !== null)
      return field.value.slice(field.selectionStart, field.selectionEnd ?? field.selectionStart);
    return String(document.getSelection() ?? "");
  };
  const record = (text) => {
    const copy = copies.at(-1);
    if (copy) copy.text = String(text ?? "").slice(0, ${CLIPBOARD_TEXT_LIMIT});
  };
  const snapshot = (event) => { if (keying && event.isTrusted) record(selection()); };
  const replace = (event) => { if (keying && event.isTrusted && event.defaultPrevented) record(event.clipboardData?.getData("text/plain")); };
  for (const type of ["copy", "cut"]) {
    addEventListener(type, snapshot, true);
    addEventListener(type, replace);
  }
  globalThis.takeCopy = (since, until) => {
    while (copies.length > 0 && copies[0].at < since) copies.shift();
    return copies[0] && copies[0].at <= until ? copies.shift().text : "";
  };
})();`;

const UNRESPONSIVE_SCRIPT_PROBE_MS = 1_000;

/** T3's editing shortcuts (`ServerBrowser.ts`): Linux/headless Chromium needs commands for Ctrl/Cmd editing keys. */
function editingCommand(key: string, modifiers: number): { commands: [string] } | undefined {
	const modifier = modifiers & 0b0111;
	if (modifier !== 2 && modifier !== 4) return undefined;
	const lower = key.toLowerCase();
	const command =
		lower === "c" ? "copy" : lower === "x" ? "cut" : modifier !== 4 ? undefined : lower === "a" ? "selectAll" : lower === "z" ? (modifiers & 8 ? "redo" : "undo") : undefined;
	return command === undefined ? undefined : { commands: [command] };
}

/** A CDP/Playwright promise can wait forever when a target dies mid-command. Bound every step that crosses that line. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new TimeoutError(`${what} timed out after ${String(ms)} ms`)), ms);
		timer.unref();
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function endpoint(config: PreviewBrowserConfig): string {
	if (config.cdpUrl === undefined) throw new Error("The preview browser has neither a CDP endpoint nor a source.");
	const url = new URL(config.cdpUrl);
	if (config.token !== undefined && config.token !== "") url.searchParams.set("token", config.token);
	return url.toString();
}

function invalidUrl(raw: string, reason: "empty" | "parse" | "unsupported-protocol" | "unexpected", protocol?: string): PreviewInvalidUrlError {
	return new PreviewInvalidUrlError({
		inputLength: raw.length,
		reason,
		...(protocol === undefined ? {} : { protocol }),
		cause: new Error(`Invalid preview URL: ${reason}`),
	});
}

function normalizeUrl(raw: string): string {
	if (raw.trim() === "") throw invalidUrl(raw, "empty");
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw invalidUrl(raw, "parse");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw invalidUrl(raw, "unsupported-protocol", parsed.protocol);
	if (parsed.toString().length > MAX_URL_LENGTH) throw invalidUrl(raw, "unexpected");
	return parsed.toString();
}

function viewportSize(setting: PreviewViewportSetting | undefined): { width: number; height: number } | undefined {
	if (setting === undefined || setting._tag === "fill") return undefined;
	return { width: setting.width, height: setting.height };
}

/** The device toolbar's selected viewport: fill, freeform, or a preset (kept as freeform here). */
function viewportSetting(value: unknown): PreviewViewportSetting | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const setting = value as Record<string, unknown>;
	if (setting._tag === "fill") return FILL_PREVIEW_VIEWPORT;
	if ((setting._tag === "freeform" || setting._tag === "preset") && typeof setting.width === "number" && typeof setting.height === "number") {
		const width = Math.max(1, Math.round(setting.width));
		const height = Math.max(1, Math.round(setting.height));
		return { _tag: "freeform", width, height };
	}
	return undefined;
}

function controlMessage(tab: PreviewTab, viewer: PreviewViewerImpl): Record<string, unknown> {
	const dialog = tab.dialog;
	return {
		type: "control",
		canOperate: viewer.canOperate,
		controller: tab.controller === viewer.id ? "you" : tab.controller === null ? "unclaimed" : "another-viewer",
		generation: tab.controlGeneration,
		dialog: dialog === null ? null : {
			type: dialog.type(),
			message: dialog.message().slice(0, 4_000),
			defaultValue: dialog.defaultValue().slice(0, 4_000),
		},
	};
}

/** One preview tab, including its Chromium page and its attached stream viewers. */
class PreviewTab {
	readonly threadId: string;
	readonly tabId: string;
	readonly createdAt: number;
	readonly origin: "agent" | "user";
	usedAt: number;
	snapshot: PreviewSessionSnapshot;
	page: Page | undefined;
	context: BrowserContext | undefined;
	cdp: CDPSession | undefined;
	dialog: Dialog | null = null;
	controller: string | null = null;
	controlGeneration = 0;
	readonly viewers = new Set<PreviewViewerImpl>();
	readonly #owner: PreviewSessions;
	#closed = false;
	#screencastStarted = false;
	#frameWaiters = 0;
	#frameSessionId: number | undefined;
	#pageHooks = false;
	#opening: Promise<void> | undefined;
	#firstLoad: Promise<void> | undefined;
	#navigating = false;
	#requestedSize: { width: number; height: number } | undefined;
	#copyKeyedUntil = 0;
	#copyReads: Promise<void> = Promise.resolve();
	#pageSize: { width: number; height: number } | undefined;

	constructor(owner: PreviewSessions, snapshot: PreviewSessionSnapshot, origin: "agent" | "user") {
		this.#owner = owner;
		this.threadId = snapshot.threadId;
		this.tabId = snapshot.tabId;
		this.createdAt = Date.now();
		this.origin = origin;
		this.usedAt = this.createdAt;
		this.snapshot = snapshot;
	}

	get closed(): boolean {
		return this.#closed;
	}

	/** The page an agent drives. It is the same page T3's preview viewers see. */
	async agentPage(): Promise<Page> {
		await this.ensurePage();
		await this.#firstLoad;
		if (this.page === undefined) throw new Error("The preview page is closed.");
		return this.page;
	}

	touch(): void {
		this.usedAt = Date.now();
	}

	/**
	 * Keep the page work off the RPC path: a tab with no URL stays a snapshot until a viewer or a navigate needs it. One
	 * opening at a time, as T3's `ensureTab` keeps one per tab: a viewer that attaches while the agent's tab opens waits
	 * for that page instead of opening a second one. An opening that failed may be tried again.
	 */
	async ensurePage(): Promise<void> {
		if (this.#closed) throw new Error("The preview tab is closed.");
		this.#opening ??= this.#openPage().catch((error: unknown) => {
			this.#opening = undefined;
			throw error;
		});
		return this.#opening;
	}

	async #openPage(): Promise<void> {
		if (this.page !== undefined) return;
		const size = viewportSize(this.snapshot.viewport) ?? DEFAULT_VIEWPORT;
		this.context = await withTimeout(this.#owner.context(), PAGE_OPEN_TIMEOUT_MS, "preview context");
		if (this.#closed) throw new Error("The preview tab was closed while it was opening.");
		const opening = this.context.newPage();
		const page = await withTimeout(opening, PAGE_OPEN_TIMEOUT_MS, "preview page").catch((error: unknown) => {
			// A page that comes after its time is up belongs to no tab: nothing else would ever close it.
			void opening.then((late) => late.close()).catch(() => undefined);
			throw error;
		});
		// A host-owned browser registers the page before anything loads in it (and may prepare it); a page it refuses is
		// closed, and the tab gets none.
		await this.#owner.adoptPage(page);
		// A tab closed while its page opened has no one to close that page later (T3's `closedPendingTabs`).
		if (this.#closed) {
			await withTimeout(page.close(), CDP_TIMEOUT_MS, "preview page close").catch(() => undefined);
			throw new Error("The preview tab was closed while it was opening.");
		}
		this.page = page;
		this.page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
		this.page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
		this.cdp = await withTimeout(this.context.newCDPSession(this.page), PAGE_OPEN_TIMEOUT_MS, "preview CDP session");
		// Before the first navigation: a page must not see an automation user agent or a live webdriver flag.
		await this.#applyIdentity();
		await this.#installClipboardRecorder().catch((error: unknown) => this.#owner.logWarning("could not install the preview clipboard recorder", error));
		// Browserless opens pages at its own window size; a CDP override is what makes the screencast match the tab.
		await this.#setViewport(size.width, size.height);
		// A tab closed during those steps has let its page and CDP session go already (`close()`).
		if (this.#closed) throw new Error("The preview tab was closed while it was opening.");
		this.cdp.on("Page.screencastFrame", (event) => this.#onScreencastFrame(event));
		this.#wirePage();
		const loading = this.snapshot.navStatus;
		if (loading._tag === "Loading") {
			// The first load is not part of the opening (T3's `initialNavigation`): the agent waits for it, a viewer watches it.
			this.#firstLoad = withTimeout(this.#navigate(loading.url), NAVIGATION_TIMEOUT_MS + CDP_TIMEOUT_MS, "preview navigation");
			this.#firstLoad.catch(() => undefined);
		} else {
			await this.#applyViewport();
			this.#sendViewportAll();
		}
	}

	async #wirePage(): Promise<void> {
		const page = this.page;
		if (page === undefined || this.#pageHooks) return;
		this.#pageHooks = true;
		page.on("request", (request) => {
			if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
			const url = request.url();
			if (url === "" || url === "about:blank" || url.startsWith("chrome-error://")) return;
			this.#navigating = true;
			this.#owner.update(this, { navStatus: { _tag: "Loading", url, title: "" }, canGoBack: false, canGoForward: false });
		});
		page.on("requestfailed", (request) => {
			if (!request.isNavigationRequest() || request.frame() !== page.mainFrame() || this.#closed) return;
			const url = request.url();
			if (url === "" || url === "about:blank" || url.startsWith("chrome-error://")) return;
			this.#navigating = false;
			const failure = request.failure()?.errorText ?? "Navigation failed";
			if (failure.includes("ERR_ABORTED")) void this.#settle();
			else void this.#fail(url, failure);
		});
		page.on("load", () => {
			this.#navigating = false;
			void this.#settle();
		});
		page.on("framenavigated", (frame) => {
			if (frame !== page.mainFrame() || this.#closed) return;
			void this.#withdrawSelectMenus();
			// Same-document navigations (SPA routes) fire no load event; report their new URL as done.
			if (!this.#navigating) void this.#settle();
		});
		page.on("crash", () => this.#owner.pageCrashed(this));
		page.on("dialog", (dialog) => {
			this.dialog = dialog;
			this.controlGeneration += 1;
			this.#broadcastControl();
		});
		page.on("close", () => void this.#owner.closeTab(this));
	}

	async #installClipboardRecorder(): Promise<void> {
		const cdp = this.cdp;
		if (cdp === undefined) return;
		await withTimeout(cdp.send("Page.enable"), CDP_TIMEOUT_MS, "preview clipboard recorder");
		await withTimeout(
			cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: CLIPBOARD_SCRIPT, worldName: CLIPBOARD_WORLD, runImmediately: true }),
			CDP_TIMEOUT_MS,
			"preview clipboard recorder",
		);
	}

	async #takeCopiedText(since: number, until: number): Promise<string> {
		const cdp = this.cdp;
		if (cdp === undefined) return "";
		const tree = await cdp.send("Page.getFrameTree").catch(() => undefined);
		if (tree === undefined) return "";
		const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: tree.frameTree.frame.id, worldName: CLIPBOARD_WORLD });
		const { result } = await cdp.send("Runtime.evaluate", { contextId: executionContextId, expression: `globalThis.takeCopy?.(${since}, ${until})`, returnByValue: true });
		return typeof result.value === "string" ? result.value : "";
	}

	async #guardSelectPress(x: number, y: number): Promise<string | undefined> {
		const cdp = this.cdp;
		if (cdp === undefined) return undefined;
		const { result } = await cdp.send("Runtime.evaluate", { expression: `(${GUARD_SELECT_AT_POINT_SCRIPT})(${x}, ${y}, ${SELECT_MENU_OPTION_LIMIT})` });
		return result.objectId ?? undefined;
	}

	async #releaseObject(objectId: string): Promise<void> {
		await this.cdp?.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
	}

	async #offerSelectMenu(viewer: PreviewViewerImpl, objectId: string): Promise<void> {
		const cdp = this.cdp;
		if (cdp === undefined) return;
		const described = await cdp
			.send("Runtime.callFunctionOn", {
				objectId,
				functionDeclaration: OFFER_SELECT_MENU_SCRIPT,
				arguments: [{ value: SELECT_MENU_LABEL_LIMIT }, { value: SELECT_MENU_OPTION_LIMIT }],
				returnByValue: true,
			})
			.catch(() => undefined);
		const menu = described?.result.value as { options: { label: string; disabled: boolean }[]; selectedIndex: number; x: number; y: number; width: number; height: number } | null | undefined;
		if (menu === null || menu === undefined) return;
		const previous = viewer.selectMenu;
		viewer.selectMenu = { id: randomUUID(), objectId };
		if (previous !== null) await this.#releaseObject(previous.objectId);
		viewer.sendJson({ type: "selectMenu", id: viewer.selectMenu.id, ...menu });
	}

	async #withdrawSelectMenu(viewer: PreviewViewerImpl): Promise<void> {
		const offer = viewer.selectMenu;
		if (offer === null) return;
		viewer.selectMenu = null;
		viewer.sendJson({ type: "selectMenuClosed", id: offer.id });
		await this.#releaseObject(offer.objectId);
	}

	async #withdrawSelectMenus(): Promise<void> {
		await Promise.all([...this.viewers].map((viewer) => this.#withdrawSelectMenu(viewer)));
	}

	async #fail(url: string, description: string): Promise<void> {
		const page = this.page;
		if (page === undefined || this.#closed) return;
		const title = await withTimeout(page.title(), CDP_TIMEOUT_MS, "preview title").catch(() => "");
		if (this.#closed) return;
		this.#owner.fail(this, url, title, description);
	}

	async #settle(): Promise<void> {
		const page = this.page;
		if (page === undefined || this.#closed) return;
		try {
			const history = this.cdp === undefined ? undefined : await withTimeout(this.cdp.send("Page.getNavigationHistory"), CDP_TIMEOUT_MS, "preview history");
			const title = await withTimeout(page.title(), CDP_TIMEOUT_MS, "preview title").catch(() => "");
			const url = page.url();
			if (url === "" || url === "about:blank" || url.startsWith("chrome-error://")) return;
			this.#navigating = false;
			const index = history?.currentIndex ?? 0;
			const count = history?.entries.length ?? 0;
			this.#owner.update(this, {
				navStatus: { _tag: "Success", url, title },
				canGoBack: index > 0,
				canGoForward: index < count - 1,
			});
			this.touch();
		} catch {
			// A page that vanished between load and title collection has no status to report.
		}
	}

	async navigate(url: string): Promise<void> {
		await this.#navigate(url);
	}

	/** T3's `leaveBusyPage`: a pending dialog also leaves the probe unanswered, but its script is waiting, not stuck. */
	leaveBusyPage(cdp: CDPSession): Promise<void> {
		return this.dialog ? Promise.resolve() : stopUnresponsiveScript(cdp);
	}

	async #navigate(url: string): Promise<void> {
		this.touch();
		const page = this.page;
		if (page === undefined) return;
		this.#navigating = true;
		this.#owner.update(this, { navStatus: { _tag: "Loading", url, title: "" }, canGoBack: false, canGoForward: false });
		try {
			await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
		} catch (error) {
			this.#navigating = false;
			await this.#fail(url, (error as Error).message || String(error));
		}
	}

	/**
	 * Present the configured identity in this tab: the user agent (with client hints to match) and a document-start
	 * script. Both are per target through CDP, so they apply to the browser's own profile context too, where Playwright
	 * has no context-level user agent to set.
	 */
	async #applyIdentity(): Promise<void> {
		const cdp = this.cdp;
		if (cdp === undefined) return;
		const { userAgent, initScript } = this.#owner.identity;
		if (userAgent !== undefined) {
			await withTimeout(
				cdp.send("Emulation.setUserAgentOverride", {
					userAgent,
					acceptLanguage: "en-US,en;q=0.9",
					platform: userAgent.includes("Windows") ? "Win32" : userAgent.includes("Mac OS X") ? "MacIntel" : "Linux x86_64",
					...(clientHints(userAgent) === undefined ? {} : { userAgentMetadata: clientHints(userAgent) }),
				}),
				CDP_TIMEOUT_MS,
				"preview user agent",
			).catch((error: unknown) => this.#owner.logWarning("could not set the preview user agent", error));
		}
		if (initScript !== undefined) {
			// The script is installed only on a session with the Page domain on: without it the page never runs it.
			await withTimeout(cdp.send("Page.enable").then(() => cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript })), CDP_TIMEOUT_MS, "preview init script").catch(
				(error: unknown) => this.#owner.logWarning("could not install the preview init script", error),
			);
		}
	}

	async #setViewport(width: number, height: number): Promise<void> {
		this.#pageSize = { width, height };
		if (this.cdp === undefined) return;
		await withTimeout(this.cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }), CDP_TIMEOUT_MS, "preview viewport").catch(() => undefined);
	}

	async #applyViewport(): Promise<void> {
		const size = viewportSize(this.snapshot.viewport);
		if (this.page === undefined || size === undefined) return;
		await this.#setViewport(size.width, size.height);
	}

	async #startScreencast(): Promise<void> {
		const cdp = this.cdp;
		if (cdp === undefined || this.#screencastStarted || this.#closed) return;
		const viewer = [...this.viewers].find((candidate) => !candidate.paused);
		if (viewer === undefined) return;
		this.#screencastStarted = true;
		try {
			await withTimeout(cdp.send("Page.startScreencast", {
				format: "jpeg",
				quality: 70,
				maxWidth: Math.max(1, Math.round(viewer.maxWidth)),
				maxHeight: Math.max(1, Math.round(viewer.maxHeight)),
				everyNthFrame: 1,
			}), CDP_TIMEOUT_MS, "preview screencast start");
		} catch {
			this.#screencastStarted = false;
		}
	}

	async #sendStill(viewer: PreviewViewerImpl, force = false): Promise<void> {
		const cdp = this.cdp;
		if (cdp === undefined || this.#closed || viewer.closed || (!force && viewer.hasFrame())) return;
		try {
			const { data } = await withTimeout(cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 70 }), CDP_TIMEOUT_MS, "preview still");
			if (this.#closed || viewer.closed || (!force && viewer.hasFrame())) return;
			viewer.sendFrame(Buffer.from(data, "base64"));
		} catch {
			// The page may still be loading its first frame; the screencast will carry the next paint.
		}
	}

	async #restartScreencast(): Promise<void> {
		const cdp = this.cdp;
		if (cdp === undefined) return;
		if (this.#screencastStarted) {
			this.#screencastStarted = false;
			await withTimeout(cdp.send("Page.stopScreencast"), CDP_TIMEOUT_MS, "preview screencast stop").catch(() => undefined);
		}
		await this.#startScreencast();
	}

	async #stopScreencast(): Promise<void> {
		if (!this.#screencastStarted || this.cdp === undefined) {
			this.#screencastStarted = false;
			return;
		}
		this.#screencastStarted = false;
		this.#frameWaiters = 0;
		this.#frameSessionId = undefined;
		await withTimeout(this.cdp.send("Page.stopScreencast"), CDP_TIMEOUT_MS, "preview screencast stop").catch(() => undefined);
	}

	async attach(canOperate: boolean, maxWidth: number, maxHeight: number, sink: PreviewViewerSink, paused = false): Promise<PreviewViewer> {
		await this.ensurePage();
		if (this.#closed) throw new Error("The preview tab is closed.");
		if (this.viewers.size >= MAX_VIEWERS) throw new Error("This preview tab already has enough viewers.");
		const viewer = new PreviewViewerImpl(this, randomUUID(), canOperate, maxWidth, maxHeight, sink, paused);
		this.viewers.add(viewer);
		viewer.sendJson(controlMessage(this, viewer));
		this.#sendViewport(viewer);
		viewer.sendJson({ type: "frameCapSupported" });
		await this.#startScreencast();
		if (!viewer.paused && !viewer.hasFrame()) void this.#sendStill(viewer);
		return viewer;
	}

	removeViewer(viewer: PreviewViewerImpl): void {
		if (!this.viewers.delete(viewer)) return;
		void this.#withdrawSelectMenu(viewer);
		if (viewer.selectPress !== undefined) {
			const press = viewer.selectPress;
			viewer.selectPress = undefined;
			void this.#releaseObject(press);
		}
		if (this.controller === viewer.id) {
			this.controller = null;
			this.controlGeneration += 1;
		}
		if (viewer.busy) {
			viewer.busy = false;
			if (this.#frameWaiters > 0) this.#frameWaiters -= 1;
		}
		if (this.viewers.size === 0) {
			if (this.controller === null) this.touch();
			void this.#stopScreencast();
		}
		this.#broadcastControl();
	}

	#broadcastControl(): void {
		for (const viewer of this.viewers) viewer.sendJson(controlMessage(this, viewer));
	}

	#sendViewport(viewer: PreviewViewerImpl): void {
		const size = this.#pageSize ?? viewportSize(this.snapshot.viewport) ?? DEFAULT_VIEWPORT;
		viewer.sendJson({ type: "viewport", width: size.width, height: size.height });
	}

	#sendViewportAll(): void {
		for (const viewer of this.viewers) this.#sendViewport(viewer);
	}

	async takeControl(viewer: PreviewViewerImpl): Promise<void> {
		if (!viewer.canOperate) return;
		this.controller = viewer.id;
		this.controlGeneration += 1;
		this.#broadcastControl();
	}

	async releaseControl(viewer: PreviewViewerImpl): Promise<void> {
		if (this.controller !== viewer.id) return;
		this.controller = null;
		this.controlGeneration += 1;
		this.#broadcastControl();
	}

	async resolveDialog(viewer: PreviewViewerImpl, accept: boolean, promptText?: string): Promise<void> {
		if (this.controller !== viewer.id || this.dialog === null) return;
		const dialog = this.dialog;
		this.dialog = null;
		if (accept) await dialog.accept(promptText);
		else await dialog.dismiss();
		this.controlGeneration += 1;
		this.#broadcastControl();
	}

	async input(viewer: PreviewViewerImpl, raw: unknown): Promise<void> {
		if (typeof raw !== "object" || raw === null) return;
		const message = raw as Record<string, unknown>;
		const type = message.type;
		if (type === "pause" || type === "resume") {
			viewer.setPaused(type === "pause");
			if (type === "pause") {
				if (![...this.viewers].some((candidate) => !candidate.paused)) await this.#stopScreencast();
			} else {
				await this.#restartScreencast();
				void this.#sendStill(viewer, true);
			}
			return;
		}
		if (type === "frameCap") {
			const width = Number(message.maxWidth);
			const height = Number(message.maxHeight);
			if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
			viewer.setFrameCap(Math.min(7_680, Math.round(width)), Math.min(4_320, Math.round(height)));
			await this.#restartScreencast();
			void this.#sendStill(viewer, true);
			return;
		}
		if (!viewer.canOperate) return;
		this.touch();
		if (type === "takeControl") return this.takeControl(viewer);
		if (type === "releaseControl") return this.releaseControl(viewer);
		if (type === "dialog") {
			if (typeof message.accept !== "boolean") return;
			return this.resolveDialog(viewer, message.accept, typeof message.promptText === "string" ? message.promptText : undefined);
		}
		if (this.controller !== viewer.id) return;
		try {
			await this.#dispatch(viewer, message);
		} catch {
			this.#broadcastControl();
		}
	}

	async #dispatch(viewer: PreviewViewerImpl, message: Record<string, unknown>): Promise<void> {
		const page = this.page;
		const cdp = this.cdp;
		if (page === undefined || cdp === undefined) return;
		switch (message.type) {
			case "mouse": {
				if (message.action !== "move" && message.action !== "down" && message.action !== "up") return;
				const x = Number(message.x ?? 0);
				const y = Number(message.y ?? 0);
				const modifiers = Number(message.modifiers ?? 0);
				const left = message.button === "left";
				if (left && message.action === "down") {
					if (viewer.selectPress !== undefined) {
						await this.#releaseObject(viewer.selectPress);
						viewer.selectPress = undefined;
					}
					if (this.dialog === null) viewer.selectPress = await this.#guardSelectPress(x, y).catch(() => undefined);
				}
				const guarded = left && message.action === "down" ? viewer.selectPress : undefined;
				const button = message.button === "left" || message.button === "middle" || message.button === "right" ? message.button : "none";
				try {
					await cdp.send("Input.dispatchMouseEvent", {
						type: message.action === "move" ? "mouseMoved" : message.action === "down" ? "mousePressed" : "mouseReleased",
						x,
						y,
						button,
						buttons: Number(message.buttons ?? 0),
						clickCount: Number(message.clickCount ?? 0),
						modifiers,
					});
				} finally {
					if (guarded !== undefined) {
						await cdp.send("Runtime.callFunctionOn", { objectId: guarded, functionDeclaration: "function () { this.stop(); }" }).catch(() => undefined);
					}
				}
				if (left && message.action === "up" && viewer.selectPress !== undefined) {
					const press = viewer.selectPress;
					viewer.selectPress = undefined;
					await this.#offerSelectMenu(viewer, press);
					await this.#releaseObject(press);
				}
				return;
			}
			case "wheel":
				await this.#withdrawSelectMenu(viewer);
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mouseWheel",
					x: Number(message.x ?? 0),
					y: Number(message.y ?? 0),
					deltaX: Number(message.deltaX ?? 0),
					deltaY: Number(message.deltaY ?? 0),
					modifiers: Number(message.modifiers ?? 0),
				});
				return;
			case "key": {
				const key = String(message.key ?? "");
				const code = String(message.code ?? "");
				const text = typeof message.text === "string" ? message.text : undefined;
				const modifiers = Number(message.modifiers ?? 0);
				if (message.action === "up") {
					await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers });
					return;
				}
				const command = editingCommand(key, modifiers);
				const copying = command?.commands[0] === "copy" || command?.commands[0] === "cut";
				if (copying) while (Date.now() <= this.#copyKeyedUntil) await new Promise((resolve) => setTimeout(resolve, 1));
				const since = Date.now();
				const keyCode = typeof message.keyCode === "number" ? message.keyCode : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;
				await cdp.send("Input.dispatchKeyEvent", {
					type: text === undefined || text.length === 0 ? "rawKeyDown" : "keyDown",
					key,
					code,
					modifiers,
					...(text === undefined || text.length === 0 ? {} : { text, unmodifiedText: text }),
					...command,
					windowsVirtualKeyCode: keyCode,
				});
				if (!copying) return;
				const until = Date.now();
				this.#copyKeyedUntil = until;
				const read = this.#copyReads.then(async () => {
					const copied = await this.#takeCopiedText(since, until).catch(() => "");
					if (copied.length > 0) viewer.sendJson({ type: "clipboard", text: copied });
				});
				this.#copyReads = read;
				await read;
				return;
			}
			case "text":
				if (typeof message.text === "string") await cdp.send("Input.insertText", { text: message.text });
				return;
			// T3 stops a page script that never yields before each navigation (`leaveBusyPage`), so the page can be left.
			case "navigate":
				if (typeof message.url === "string") {
					await this.leaveBusyPage(cdp);
					await this.navigate(normalizeUrl(message.url));
				}
				return;
			case "history": {
				if (message.delta !== -1 && message.delta !== 1) return;
				if (message.delta === -1) {
					const history = await cdp.send("Page.getNavigationHistory").catch(() => undefined);
					const entries = history?.entries ?? [];
					const index = history?.currentIndex ?? 0;
					if (history === undefined || !(index > 1 || (index === 1 && entries[0]?.url !== "about:blank"))) return;
				}
				await this.leaveBusyPage(cdp);
				if (message.delta === -1) await page.goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
				else await page.goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
				return;
			}
			case "reload":
				await this.leaveBusyPage(cdp);
				if (message.ignoreCache === true) {
					await withTimeout(cdp.send("Page.reload", { ignoreCache: true }), CDP_TIMEOUT_MS, "preview reload");
					return;
				}
				await page.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
				return;
			case "stopLoading":
				await withTimeout(cdp.send("Page.stopLoading"), CDP_TIMEOUT_MS, "preview stop loading").catch(() => undefined);
				this.#navigating = false;
				await this.#settle();
				return;
			case "selectMenu": {
				const offer = viewer.selectMenu;
				if (offer === null || message.id !== offer.id || typeof message.index !== "number") return;
				viewer.selectMenu = null;
				await cdp
					.send("Runtime.callFunctionOn", {
						objectId: offer.objectId,
						functionDeclaration: CHOOSE_SELECT_OPTION_SCRIPT,
						arguments: [{ value: Number(message.index) }],
						userGesture: true,
					})
					.catch(() => undefined);
				await this.#releaseObject(offer.objectId);
				return;
			}
			case "probe": {
				const x = Number(message.x ?? 0);
				const y = Number(message.y ?? 0);
				const editable = await page.evaluate(([px, py]) => {
					const doc = (globalThis as { document?: { elementFromPoint(x: number, y: number): { closest(selector: string): unknown } | null } }).document;
					const element = doc?.elementFromPoint(px, py);
					return element !== null && element !== undefined && element.closest("input, textarea, [contenteditable=true]") !== null;
				}, [x, y] as const).catch(() => false);
				viewer.sendJson({ type: "probe", x, y, editable });
				return;
			}
			case "resize": {
				if (typeof message.width !== "number" || typeof message.height !== "number") return;
				const width = Math.min(3840, Math.max(100, Math.round(message.width)));
				const height = Math.min(2160, Math.max(100, Math.round(message.height)));
				this.#requestedSize = { width, height };
				// A fixed setting keeps its size; only `fill` follows the viewer's panel.
				if (this.snapshot.viewport?._tag !== "fill") return;
				if (this.#pageSize !== undefined && this.#pageSize.width === width && this.#pageSize.height === height) return;
				await this.#setViewport(width, height);
				this.#sendViewportAll();
				return;
			}
			case "viewport": {
				// T3's device toolbar sends the selected setting; fill follows the latest viewer resize.
				const setting = viewportSetting(message.setting);
				if (setting === undefined) return;
				if (setting._tag !== "fill") await this.#setViewport(setting.width, setting.height);
				else if (this.#requestedSize !== undefined) await this.#setViewport(this.#requestedSize.width, this.#requestedSize.height);
				this.#owner.update(this, { viewport: setting });
				this.#sendViewportAll();
				return;
			}
			default:
				return;
		}
	}

	#onScreencastFrame(event: { data: string; sessionId: number }): void {
		if (this.#closed) return;
		const viewers = [...this.viewers].filter((viewer) => !viewer.busy && !viewer.paused);
		if (viewers.length === 0) {
			void this.cdp?.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => undefined);
			return;
		}
		const data = Buffer.from(event.data, "base64");
		this.#frameSessionId = event.sessionId;
		this.#frameWaiters = viewers.length;
		for (const viewer of viewers) {
			viewer.busy = true;
			viewer.sendFrame(data);
		}
	}

	ackFrame(viewer: PreviewViewerImpl): void {
		if (this.#closed) return;
		if (this.#frameWaiters > 0) this.#frameWaiters -= 1;
		if (this.#frameWaiters === 0 && this.#frameSessionId !== undefined) {
			const sessionId = this.#frameSessionId;
			this.#frameSessionId = undefined;
			void this.cdp?.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
		}
		void viewer;
	}

	async applySetting(): Promise<void> {
		if (this.page === undefined) return;
		await this.#applyViewport();
		if (this.snapshot.colorScheme !== undefined && this.snapshot.colorScheme !== "system") {
			await this.page.emulateMedia({ colorScheme: this.snapshot.colorScheme }).catch(() => undefined);
		}
		this.#sendViewportAll();
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await this.#stopScreencast();
		for (const viewer of [...this.viewers]) viewer.close(4404, "tab closed");
		this.viewers.clear();
		if (this.dialog !== null) {
			await withTimeout(this.dialog.dismiss(), CDP_TIMEOUT_MS, "preview dialog dismiss").catch(() => undefined);
			this.dialog = null;
		}
		const page = this.page;
		this.context = undefined;
		this.page = undefined;
		this.cdp = undefined;
		if (page !== undefined) await withTimeout(page.close(), CDP_TIMEOUT_MS, "preview page close").catch(() => undefined);
	}
}

/** A viewer is one websocket. Frame acknowledgements pace Chromium's screencast; all other traffic is JSON. */
class PreviewViewerImpl implements PreviewViewer {
	readonly id: string;
	readonly canOperate: boolean;
	maxWidth: number;
	maxHeight: number;
	busy = false;
	paused: boolean;
	readonly #tab: PreviewTab;
	readonly #sink: PreviewViewerSink;
	#closed = false;
	#hasFrame = false;
	selectPress: string | undefined;
	selectMenu: { id: string; objectId: string } | null = null;

	constructor(tab: PreviewTab, id: string, canOperate: boolean, maxWidth: number, maxHeight: number, sink: PreviewViewerSink, paused = false) {
		this.#tab = tab;
		this.id = id;
		this.canOperate = canOperate;
		this.maxWidth = Math.min(7_680, Math.max(1, Math.round(maxWidth)));
		this.maxHeight = Math.min(4_320, Math.max(1, Math.round(maxHeight)));
		this.#sink = sink;
		this.paused = paused;
	}

	get closed(): boolean {
		return this.#closed;
	}

	hasFrame(): boolean {
		return this.#hasFrame;
	}

	setPaused(paused: boolean): void {
		this.paused = paused;
	}

	setFrameCap(width: number, height: number): void {
		this.maxWidth = Math.min(7_680, Math.max(1, width));
		this.maxHeight = Math.min(4_320, Math.max(1, height));
	}

	sendFrame(data: Uint8Array): void {
		if (this.#closed) return;
		this.#hasFrame = true;
		this.#sink.frame(data);
	}

	sendJson(value: unknown): void {
		if (!this.#closed) this.#sink.json(value);
	}

	ack(): void {
		if (this.busy) {
			this.busy = false;
			this.#tab.ackFrame(this);
		}
	}

	async input(value: unknown): Promise<void> {
		if (!this.#closed) await this.#tab.input(this, value);
	}

	close(code = 4404, reason = "tab closed"): void {
		if (this.#closed) return;
		this.#closed = true;
		this.busy = false;
		this.#tab.removeViewer(this);
		this.#sink.close(code, reason);
	}
}

/** The bridge's preview tabs and their event stream. One shared Browserless connection owns all of them. */
export class PreviewSessions {
	readonly serverEpoch = randomUUID();
	revision = 0;
	readonly #config: PreviewBrowserConfig;
	readonly #log: Logger;
	readonly #agentTabIdleMs: number;
	readonly #userTabIdleMs: number;
	readonly #tabs = new Map<string, PreviewTab>();
	readonly #listeners = new Set<(event: PreviewEvent) => void>();
	#browser: Browser | undefined;
	#browserOpening: Promise<Browser> | undefined;
	#context: BrowserContext | undefined;
	#contextOpening: Promise<BrowserContext> | undefined;
	#sweepTimer: NodeJS.Timeout | undefined;
	#browserIdleTimer: NodeJS.Timeout | undefined;
	#recovering = false;
	readonly #watched = new WeakSet<Browser>();

	constructor(config: PreviewBrowserConfig, log: Logger) {
		if (config.source === undefined && config.cdpUrl === undefined) throw new Error("The preview browser needs a CDP endpoint or a source.");
		const checkIdleMs = (name: string, value: number | undefined, fallback: number): number => {
			const ms = value ?? fallback;
			if (!Number.isFinite(ms) || ms <= 0) throw new Error(`${name} must be a positive number of milliseconds.`);
			return ms;
		};
		this.#agentTabIdleMs = checkIdleMs("agentTabIdleMs", config.agentTabIdleMs, DEFAULT_AGENT_TAB_IDLE_MS);
		this.#userTabIdleMs = checkIdleMs("userTabIdleMs", config.userTabIdleMs, DEFAULT_USER_TAB_IDLE_MS);
		this.#config = config;
		this.#log = log;
		this.#sweepTimer = setInterval(() => void this.sweepIdleTabs(), TAB_SWEEP_MS);
		this.#sweepTimer.unref();
	}

	/** The browser identity every tab presents: a user agent and a document-start script, when configured. */
	get identity(): { readonly userAgent?: string; readonly initScript?: string } {
		const { userAgent, initScript } = this.#config;
		return {
			...(userAgent === undefined ? {} : { userAgent }),
			...(initScript === undefined ? {} : { initScript }),
		};
	}

	/** A tab that could not apply the configured identity keeps loading, without it. */
	logWarning(message: string, error: unknown): void {
		this.#log.warn(message, { error: String(error) });
	}

	async browser(): Promise<Browser> {
		const source = this.#config.source;
		if (source !== undefined) {
			const browser = await withTimeout(source.browser(), CONNECT_TIMEOUT_MS, "preview browser");
			this.#watch(browser);
			return browser;
		}
		if (this.#browser !== undefined && this.#browser.isConnected()) return this.#browser;
		this.#browserOpening ??= chromium.connectOverCDP(endpoint(this.#config), { timeout: CONNECT_TIMEOUT_MS }).then((browser) => {
			if (this.#browser === undefined) this.#browser = browser;
			this.#watch(browser);
			return browser;
		}).finally(() => {
			this.#browserOpening = undefined;
		});
		return this.#browserOpening;
	}

	/** A browser that goes away takes every tab with it; the next open starts over. */
	#watch(browser: Browser): void {
		if (this.#watched.has(browser)) return;
		this.#watched.add(browser);
		browser.on("disconnected", () => {
			if (this.#browser === browser) this.#browser = undefined;
			this.#context = undefined;
			for (const tab of [...this.#tabs.values()]) void this.closeTab(tab, "browser disconnected");
		});
	}

	/** Hand a new page to the host that owns the browser, if one does. A page it cannot take is not used. */
	async adoptPage(page: Page): Promise<void> {
		const adopt = this.#config.source?.adoptPage;
		if (adopt === undefined) return;
		try {
			await withTimeout(adopt.call(this.#config.source, page), PAGE_OPEN_TIMEOUT_MS, "preview page adoption");
		} catch (error) {
			await withTimeout(page.close(), CDP_TIMEOUT_MS, "preview page close").catch(() => undefined);
			throw error;
		}
	}

	/**
	 * One context for all preview tabs: the browser's own (Playwright gives a browser reached over CDP its default context).
	 * Its cookies, localStorage and cache are the browser profile's: with a profile directory the deployment mounts
	 * (Browserless), they outlive the browser process; the bridge keeps no copy of its own.
	 */
	async context(): Promise<BrowserContext> {
		if (this.#context !== undefined && !this.#context.isClosed()) return this.#context;
		this.#contextOpening ??= this.#openContext().finally(() => {
			this.#contextOpening = undefined;
		});
		return this.#contextOpening;
	}

	async #openContext(): Promise<BrowserContext> {
		const source = this.#config.source;
		// A host-owned browser names its profile context itself (the same default context, as the host sees it).
		const [context] = source === undefined ? (await this.browser()).contexts() : [await withTimeout(source.context(), PAGE_OPEN_TIMEOUT_MS, "preview profile context")];
		if (context === undefined) throw new Error("The preview browser has no default context (is the endpoint a Chromium CDP endpoint?)");
		this.#context = context;
		context.on("close", () => {
			if (this.#context === context) this.#context = undefined;
		});
		return context;
	}

	#publish(draft: EventDraft): void {
		const event = { ...draft, revision: ++this.revision, serverEpoch: this.serverEpoch } as PreviewEvent;
		for (const listener of this.#listeners) listener(event);
	}

	subscribe(listener: (event: PreviewEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * Open a preview tab an agent can drive and reveal it. The tab is visible in T3; there is no hidden preview.
	 */
	async openAgentSession(threadId: string, url: string): Promise<PreviewAgentSession> {
		await this.sweepIdleTabs();
		const thread = ThreadId.make(threadId);
		const snapshot = this.openTab({ threadId: thread, url, reveal: true }, "agent");
		const tab = this.require(threadId, snapshot.tabId);
		try {
			const page = await withTimeout(tab.agentPage(), AGENT_OPEN_TIMEOUT_MS, "preview agent page");
			return {
				id: snapshot.tabId,
				page,
				touch: () => this.touch(tab),
				close: () => this.close({ threadId: thread, tabId: snapshot.tabId }),
			};
		} catch (error) {
			// A tab someone closed while it opened failed because of that close, not because the browser is unwell: restarting
			// it would close every other tab. A step that timed out says the browser hung, closed or not.
			const closedMeanwhile = tab.closed && !(error instanceof TimeoutError);
			await withTimeout(this.closeTab(tab, "agent open failed"), PAGE_OPEN_TIMEOUT_MS, "preview tab close").catch(() => undefined);
			if (!closedMeanwhile) void this.#discardBrowser("agent preview failed");
			throw error;
		}
	}

	/** A crashed Chromium target is not recoverable: drop the context and its tabs so the next open starts clean. */
	pageCrashed(tab: PreviewTab): void {
		this.#log.warn("preview page crashed", { tabId: tab.tabId });
		// A host-owned browser may be fine without that page: its tab goes, and the host decides about the rest.
		if (this.#config.source !== undefined) void this.closeTab(tab, "page crashed").catch(() => undefined);
		void this.#discardBrowser("page crashed");
	}

	async #discardBrowser(reason: string): Promise<void> {
		if (this.#recovering) return;
		// A host-owned browser is the host's to check and restart: one it restarts disconnects, and that closes every tab
		// (`#watch`); one it finds healthy keeps the other tabs and the host's own pages.
		const source = this.#config.source;
		if (source !== undefined) {
			this.#recovering = true;
			try {
				await withTimeout(source.restart?.(reason) ?? Promise.resolve(), PAGE_OPEN_TIMEOUT_MS, "preview browser restart").catch(() => undefined);
			} finally {
				this.#recovering = false;
			}
			return;
		}
		this.#recovering = true;
		this.#clearBrowserIdle();
		const browser = this.#browser;
		this.#context = undefined;
		this.#browser = undefined;
		try {
			await Promise.all([...this.#tabs.values()].map((tab) =>
				withTimeout(this.closeTab(tab, reason), PAGE_OPEN_TIMEOUT_MS, "preview tab close").catch(() => undefined),
			));
			if (browser !== undefined) await withTimeout(browser.close(), CDP_TIMEOUT_MS, "preview browser close").catch(() => undefined);
		} finally {
			this.#recovering = false;
			this.#maybeCloseBrowser();
		}
	}

	open(input: PreviewOpenInput): PreviewSessionSnapshot {
		return this.openTab(input, "user");
	}

	private openTab(input: PreviewOpenInput, origin: "agent" | "user"): PreviewSessionSnapshot {
		const threadTabs = [...this.#tabs.values()].filter((tab) => tab.threadId === input.threadId).length;
		if (threadTabs >= MAX_TABS_PER_THREAD) throw new Error(`Too many preview tabs for this thread (limit ${MAX_TABS_PER_THREAD}). Close one first.`);
		if (this.#tabs.size >= MAX_TABS_TOTAL) throw new Error(`Too many preview tabs overall (limit ${MAX_TABS_TOTAL}). Close one first.`);
		const url = input.url === undefined ? undefined : normalizeUrl(input.url);
		const updatedAt = now();
		const tabId = randomUUID().replace(/-/g, "");
		const snapshot: PreviewSessionSnapshot = {
			threadId: input.threadId,
			tabId,
			navStatus: url === undefined ? { _tag: "Idle" } : { _tag: "Loading", url, title: "" },
			canGoBack: false,
			canGoForward: false,
			viewport: input.viewport ?? FILL_PREVIEW_VIEWPORT,
			...(input.profileId === undefined ? {} : { profileId: input.profileId }),
			runtime: "server",
			...(input.reveal === undefined ? {} : { reveal: input.reveal }),
			updatedAt,
		};
		const tab = new PreviewTab(this, snapshot, origin);
		this.#tabs.set(keyOf(input.threadId, tabId), tab);
		this.#clearBrowserIdle();
		this.#publish({ type: "opened", threadId: input.threadId, tabId, createdAt: updatedAt, snapshot });
		return snapshot;
	}

	/** Record user/agent activity on a tab, so the idle sweep does not close a page in use. */
	touch(tab: PreviewTab): void {
		tab.touch();
	}

	/** Close expired tabs with no viewer. Agent tabs idle after `agentTabIdleMs` (default 4 hours); user tabs after
	 * `userTabIdleMs` (default 24 hours). */
	async sweepIdleTabs(): Promise<void> {
		const now = Date.now();
		const expired = [...this.#tabs.values()].filter((tab) =>
			tab.viewers.size === 0 && tab.usedAt <= now - (tab.origin === "agent" ? this.#agentTabIdleMs : this.#userTabIdleMs),
		);
		await Promise.all(expired.map((tab) => this.closeTab(tab, "idle")));
	}

	/** Close all tabs of one thread, for example when T3 deletes it. */
	async closeThread(threadId: string): Promise<void> {
		await this.close({ threadId: ThreadId.make(threadId) });
	}

	#clearBrowserIdle(): void {
		if (this.#browserIdleTimer !== undefined) clearTimeout(this.#browserIdleTimer);
		this.#browserIdleTimer = undefined;
	}

	#maybeCloseBrowser(): void {
		if (this.#tabs.size > 0 || this.#browserIdleTimer !== undefined) return;
		this.#browserIdleTimer = setTimeout(() => void this.#closeIdleBrowser(), BROWSER_IDLE_MS);
		this.#browserIdleTimer.unref();
	}

	async #closeIdleBrowser(): Promise<void> {
		this.#browserIdleTimer = undefined;
		if (this.#tabs.size > 0) return;
		this.#context = undefined;
		// A host-owned browser stays: the host decides when it is idle (it may serve other pages than the preview's).
		if (this.#config.source !== undefined) return;
		const browser = this.#browser;
		this.#browser = undefined;
		if (browser !== undefined) await withTimeout(browser.close(), CDP_TIMEOUT_MS, "preview browser close").catch(() => undefined);
		this.#log.info("preview browser idle-closed");
	}

	list(threadId: string): PreviewListResult {
		const sessions = [...this.#tabs.values()]
			.filter((tab) => tab.threadId === threadId)
			.map((tab) => tab.snapshot)
			.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
		return { sessions, serverEpoch: this.serverEpoch, revision: this.revision };
	}

	require(threadId: string, tabId: string): PreviewTab {
		const tab = this.#tabs.get(keyOf(threadId, tabId));
		if (tab === undefined) throw new PreviewSessionLookupError({ threadId, tabId });
		return tab;
	}

	update(tab: PreviewTab, patch: Partial<PreviewSessionSnapshot>): void {
		if (tab.closed) return;
		const updatedAt = now();
		tab.snapshot = { ...tab.snapshot, ...patch, updatedAt };
		this.#publish({ type: "navigated", threadId: tab.threadId, tabId: tab.tabId, createdAt: updatedAt, snapshot: tab.snapshot });
	}

	fail(tab: PreviewTab, url: string, title: string, description: string): void {
		if (tab.closed) return;
		const updatedAt = now();
		tab.snapshot = {
			...tab.snapshot,
			navStatus: { _tag: "LoadFailed", url, title, code: 0, description },
			canGoBack: false,
			canGoForward: false,
			updatedAt,
		};
		this.#publish({ type: "failed", threadId: tab.threadId, tabId: tab.tabId, createdAt: updatedAt, url, title, code: 0, description });
	}

	async resize(input: PreviewResizeInput): Promise<PreviewSessionSnapshot> {
		const tab = this.require(input.threadId, input.tabId);
		this.touch(tab);
		this.update(tab, { viewport: input.viewport });
		await tab.applySetting();
		return tab.snapshot;
	}

	async adjust(input: PreviewAdjustInput): Promise<PreviewSessionSnapshot> {
		const tab = this.require(input.threadId, input.tabId);
		this.touch(tab);
		this.update(tab, {
			...(input.colorScheme === undefined ? {} : { colorScheme: input.colorScheme }),
			...(input.zoomFactor === undefined ? {} : { zoomFactor: input.zoomFactor }),
		});
		if (tab.page !== undefined) {
			// T3's order: clear, then reload.
			if (input.clear === "cookies" && tab.context !== undefined) await withTimeout(tab.context.clearCookies(), CDP_TIMEOUT_MS, "preview clear cookies").catch(() => undefined);
			else if (input.clear === "cache" && tab.cdp !== undefined) await withTimeout(tab.cdp.send("Network.clearBrowserCache"), CDP_TIMEOUT_MS, "preview clear cache").catch(() => undefined);
			if (input.hardReload === true && tab.cdp !== undefined) {
				await tab.leaveBusyPage(tab.cdp);
				await withTimeout(tab.cdp.send("Page.reload", { ignoreCache: true }), CDP_TIMEOUT_MS, "preview reload").catch(() => undefined);
			}
		}
		await tab.applySetting();
		return tab.snapshot;
	}

	async reportStatus(input: PreviewReportStatusInput): Promise<void> {
		const tab = this.require(input.threadId, input.tabId);
		this.update(tab, { navStatus: input.navStatus, canGoBack: input.canGoBack, canGoForward: input.canGoForward });
	}

	async close(input: PreviewCloseInput): Promise<void> {
		const targets = input.tabId === undefined
			? [...this.#tabs.values()].filter((tab) => tab.threadId === input.threadId)
			: [...this.#tabs.values()].filter((tab) => tab.threadId === input.threadId && tab.tabId === input.tabId);
		await Promise.all(targets.map((tab) => this.closeTab(tab)));
	}

	async closeTab(tab: PreviewTab, reason = "closed"): Promise<void> {
		if (!this.#tabs.delete(keyOf(tab.threadId, tab.tabId))) return;
		await tab.close();
		this.#publish({ type: "closed", threadId: tab.threadId, tabId: tab.tabId, createdAt: now() });
		this.#log.info("preview tab closed", { tabId: tab.tabId, reason });
		this.#maybeCloseBrowser();
	}

	async attach(input: { threadId: string; tabId: string; canOperate: boolean; maxWidth: number; maxHeight: number; paused?: boolean }, sink: PreviewViewerSink): Promise<PreviewViewer> {
		const tab = this.require(input.threadId, input.tabId);
		return tab.attach(input.canOperate, input.maxWidth, input.maxHeight, sink, input.paused === true);
	}

	/** No profile store here: T3's client reports profiles, and this host keeps none. */
	reportProfiles(): void {}
	clearProfile(): void {
		void this.#clearProfile();
	}

	/** T3's "clear browser data": the profile's cookies, and its cache through an open tab (the cache is the browser's). */
	async #clearProfile(): Promise<void> {
		await this.#context?.clearCookies().catch(() => undefined);
		const tab = [...this.#tabs.values()].find((each) => each.cdp !== undefined);
		await tab?.cdp?.send("Network.clearBrowserCache").catch(() => undefined);
	}

	async closeAll(): Promise<void> {
		if (this.#sweepTimer !== undefined) clearInterval(this.#sweepTimer);
		this.#sweepTimer = undefined;
		this.#clearBrowserIdle();
		await Promise.all([...this.#tabs.values()].map((tab) => this.closeTab(tab)));
		this.#clearBrowserIdle();
		this.#context = undefined;
		// A host-owned browser and its profile context are the host's to close.
		if (this.#config.source !== undefined) return;
		const browser = this.#browser;
		this.#browser = undefined;
		await browser?.close().catch(() => undefined);
	}
}
