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
	/** The preview found the browser unusable (a crashed target, a dead context): start a new one. */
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
	 * A durable Playwright storageState file (cookies and origins' localStorage). Without a `source`, the preview browser
	 * keeps one context for all tabs, loads it at start and writes it back as the page changes. With a `source`, the
	 * profile is the browser's own and this file is its backup: written the same way, and its cookies are loaded only
	 * into a profile that has none (a new or lost profile volume). Absent: the session is ephemeral.
	 */
	readonly storageStatePath?: string;
}
