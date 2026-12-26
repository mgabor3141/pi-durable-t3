import type { Browser, BrowserContext, Page } from "playwright-core";

/**
 * A browser connection the host owns and shares with the preview. The host keeps one connection to its browser (for
 * Browserless with a mounted profile, a second client would be refused or would launch a second Chromium on the same
 * profile), so the preview borrows that one instead of connecting itself. The preview never closes the browser or the
 * context it is given; it closes only the pages it opened.
 */
export interface PreviewBrowserSource {
	/** The connected browser, connecting on demand. */
	browser(): Promise<Browser>;
	/** The context preview tabs open in: the browser's own profile context. */
	context(): Promise<BrowserContext>;
	/** Called for each page the preview opens, before its first navigation: the owner registers it, and may prepare it. */
	adoptPage?(page: Page): Promise<void>;
	/**
	 * The preview suspects the browser is unusable (a crashed target, an agent page that would not open): the owner
	 * checks it and starts a new one if it is. A browser that goes away closes every preview tab.
	 */
	restart?(reason: string): Promise<void>;
}

/**
 * The browser for T3's server preview panel: a CDP endpoint the preview connects to itself (a plain Chromium ignores
 * the token; Browserless needs it), or a `source` the host owns. One of `cdpUrl` and `source` is required.
 */
export interface PreviewBrowserConfig {
	readonly cdpUrl?: string;
	readonly token?: string;
	/** The host's own connection. With it, `cdpUrl` and `token` are not used. */
	readonly source?: PreviewBrowserSource;
	/**
	 * The user agent every tab presents, when set. Without it Chromium in a container announces a bare
	 * `Chrome/<version>` (or `HeadlessChrome` in headless mode), which some sites read as automation.
	 */
	readonly userAgent?: string;
	/**
	 * A document-start script, run in every frame before the page's own scripts. Used to remove the automation
	 * flags a CDP-driven browser exposes (`navigator.webdriver`, a software WebGL renderer, and so on).
	 */
	readonly initScript?: string;
	/**
	 * How long an agent-opened tab stays open with no viewer attached, in milliseconds. Default 4 hours.
	 * Viewed tabs are never closed by the idle sweep; activity touches the tab and resets its clock.
	 */
	readonly agentTabIdleMs?: number;
	/**
	 * How long a user-opened tab stays open with no viewer attached, in milliseconds. Default 24 hours.
	 * Viewed tabs are never closed by the idle sweep; activity touches the tab and resets its clock.
	 */
	readonly userTabIdleMs?: number;
}
