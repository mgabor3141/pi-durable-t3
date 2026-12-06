// T3's inline HTML: html_render keeps a page as an attachment and shows it in the caller's thread as T3's html_render
// tool item (which T3's timeline renders inline), html_preview renders it in the host's browser first. The page rules are
// T3's. The browser tests run in the Chrome that `CHROMIUM` names (CI passes the runner's) and are skipped without one.
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { renderToolOutputType } from "@earendil-works/pi-codemode/declarations";
import { chromium, type Browser } from "playwright-core";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import type { Threads } from "../src/threads.ts";
import { attachT3, mintPairingCode } from "../src/bridge.ts";
import { AuthStore } from "../src/t3/auth.ts";
import { Attachments } from "../src/t3/attachments.ts";
import { Bridge } from "../src/t3/bridge.ts";
import { assetResponse } from "../src/t3/http.ts";
import { HtmlPageError, inlineLocalImages, measureHtml, pageSource, preparePublish, PreviewThemes, previewHtml, rejectViewportHeight } from "../src/t3/html-render.ts";
import { htmlToolsExtension } from "../src/t3/html-tools.ts";
import type { Logger } from "../src/t3/logging.ts";
import { createNamed, idle, makeThreads, bridgeConfig } from "./threads-harness.ts";
import { connectWs, getJson, pair, waitListening } from "./ws-rpc.ts";

const log: Logger = { info: () => {}, warn: () => {} };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const env = new NodeExecutionEnv({ cwd: "/" });

async function scratch(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-durable-t3-html-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("T3's page rules", () => {
	it("refuses viewport-height units in styles, not in text or inlined data", () => {
		expect(() => rejectViewportHeight("<style>.a { height: 100vh }</style>")).toThrow(/viewport height unit \(100vh\)/);
		expect(() => rejectViewportHeight('<div style="min-height: 50dvh">x</div>')).toThrow(HtmlPageError);
		expect(() => rejectViewportHeight("<p>100vh is a unit</p><style>.a { height: 10px }</style>")).not.toThrow();
		expect(() => rejectViewportHeight("<!-- 100vh --><style>.a{}</style>")).not.toThrow();
		// T3 0.1.13: vb and vmax follow the frame height too, a negative size counts, a class name does not.
		expect(() => rejectViewportHeight("<style>.a { block-size: 40vb }</style>")).toThrow(/viewport height unit \(40vb\)/);
		expect(() => rejectViewportHeight("<style>.a { width: 100vmax }</style>")).toThrow(/\(100vmax\)/);
		expect(() => rejectViewportHeight("<style>.a { margin-top: -50vh }</style>")).toThrow(/\(-50vh\)/);
		expect(() => rejectViewportHeight("<style>.h-100vmax { width: 100vmin }</style>")).not.toThrow();
	});

	it("refuses viewport-height units as T3 0.1.14 does: signed and scientific sizes, scripts, custom elements; not CSS strings or comments", () => {
		// T3 0.1.14's own cases (HtmlRender.test.ts, "rejects viewport height units").
		for (const page of [
			"<style-guide style='height:100vh'><p>hi</p></style-guide>",
			"<script>box.innerHTML = \"<div style='height:100vh'></div>\";</script>",
			'<script type="text/plain" style="display:block;height:100vh">example</script>',
			`<div title=it's style="height:100vh">hi</div>`,
			'<div data-x=foo="bar style="height:100vh">hi</div>',
			"<main style='min-height:+100vh'></main>",
			"<main style='min-height:1e2vh'></main>",
			"<style>main{min-height:1e+2vh}</style>",
			'<style>p::after{content:"\\\\"}main{height:100vh}</style>',
			"<style>/* don't */main{height:100vh}/* it's */</style>",
			"<style>main{background:url(https://example.com/*);height:100vh}</style>",
			"<style>.x\\'y{height:100vh;--label:'ok'}</style>",
			`<main style="--a:&quot;'&quot;;height:100vh;--b:&quot;'&quot;">x</main>`,
			`<script>document.write("<style>" + 'main{height:100vh}' + "</style>");</script>`,
		]) {
			expect(() => rejectViewportHeight(page), page).toThrow(HtmlPageError);
		}
		expect(() => rejectViewportHeight("<main style='min-height:+100vh'></main>")).toThrow(/\(\+100vh\)/);
		for (const page of [
			'<style>.h-100vmax,.min-h-100vb,.h\\+100vh{height:200px}</style><main class="h-100vmax">hi</main>',
			"<!doctype html><html><body><style-guide><p>Avoid 100vh here.</p></style-guide></body></html>",
			"<style-guide title=\"Example style='height:100vh'\">ok</style-guide>",
			"<script>const markup = '<!-- <div style=\"height:100vh\"></div> -->';</script>",
			`<style>p::after{content:"\\"100vh\\""}</style><p>Unit: </p>`,
		]) {
			expect(() => rejectViewportHeight(page), page).not.toThrow();
		}
	});

	it("inlines local images by absolute path, checking their bytes, and names the ones it could not read", async () => {
		const dir = await scratch();
		await writeFile(join(dir, "dot.png"), PNG);
		await writeFile(join(dir, "fake.png"), "not an image, maybe a secret");
		const page = `<img src="${dir}/dot.png"><div style="background: url(${dir}/dot.png)"></div><img src="${dir}/fake.png"><img src="${dir}/gone.png"><img src="https://example.com/x.png">`;
		const inlined = await inlineLocalImages(env, page, BACKGROUND_CONTEXT);
		const dataUri = `data:image/png;base64,${PNG.toString("base64")}`;
		expect(inlined.html).toBe(`<img src="${dataUri}"><div style="background: url(${dataUri})"></div><img src="${dir}/fake.png"><img src="${dir}/gone.png"><img src="https://example.com/x.png">`);
		expect(inlined.missing).toEqual([`${dir}/fake.png`, `${dir}/gone.png`]);
		// T3 0.1.13: a path in a comment is left as it is; one in a script or an attribute that holds "<!--" is not in one.
		const commented = `<!-- <img src="${dir}/dot.png"> --><script>const s = "<!--"; const p = "${dir}/dot.png";</script><img alt="<!--" src="${dir}/dot.png">`;
		expect((await inlineLocalImages(env, commented, BACKGROUND_CONTEXT)).html).toBe(`<!-- <img src="${dir}/dot.png"> --><script>const s = "<!--"; const p = "${dataUri}";</script><img alt="<!--" src="${dataUri}">`);
	});

	it("finds local images as T3 0.1.14 does: an SVG with its #fragment, a percent-encoded path, not a path in text between tags", async () => {
		const dir = await scratch();
		await writeFile(join(dir, "shot.png"), PNG);
		await writeFile(join(dir, "100%25.png"), PNG);
		await writeFile(join(dir, "logo.svg"), "<svg/>");
		const pngUri = `data:image/png;base64,${PNG.toString("base64")}`;
		const svgUri = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
		const quotedInText = `<p>Saved as "${dir}/shot.png"; delete '/t3-missing/old.png' first.</p>`;
		const page = [
			`<img src="${dir}/logo.svg#svgView(viewBox(0,0,64,64))"><div style="background:url(${dir}/logo.svg#mark)"></div>`,
			`<img src="${dir}/sh%6Ft.png"><script>const shots = ['${dir}/100%25.png'];</script>${quotedInText}`,
			`<img src="${dir}/missing.svg#svgView(viewBox(0,0,64,64))"><img src="/%2Fattacker/share/shot.png">`,
		].join("");
		const inlined = await inlineLocalImages(env, page, BACKGROUND_CONTEXT);
		expect(inlined.html).toBe(
			[
				`<img src="${svgUri}#svgView(viewBox(0,0,64,64))"><div style="background:url(${svgUri}#mark)"></div>`,
				`<img src="${pngUri}"><script>const shots = ['${pngUri}'];</script>${quotedInText}`,
				`<img src="${dir}/missing.svg#svgView(viewBox(0,0,64,64))"><img src="/%2Fattacker/share/shot.png">`,
			].join(""),
		);
		// The literal path is tried first; a decoded path that names another host's share is never tried.
		expect(inlined.missing).toEqual([`${dir}/missing.svg`, "/%2Fattacker/share/shot.png"]);
	});

	it("reads an attribute's image path with its character references decoded, as T3 0.1.14 does, and raw text as written", async () => {
		const dir = await scratch();
		const marked = Buffer.concat([PNG, Buffer.from([1])]);
		await writeFile(join(dir, "shot.png"), PNG);
		await writeFile(join(dir, "a&b.png"), marked);
		await writeFile(join(dir, "a&copy.png"), PNG);
		await writeFile(join(dir, "a&amp;b.png"), PNG);
		const pngUri = `data:image/png;base64,${PNG.toString("base64")}`;
		const markedUri = `data:image/png;base64,${marked.toString("base64")}`;
		// T3 0.1.14's own cases (HtmlRender.test.ts, "inlines local images by absolute path…"), and a reference that
		// decodes to a network path, which is no image of this host's at all.
		const page = [
			`<img src="${dir}/sh&#111;t.png"><img src="${dir}/a&amp;b.png"><div style="background:url(${dir}/a&amp;b.png)"></div>`,
			`<img alt="literal ampersand" src="${dir}/a&amp;copy.png">`,
			`<style>.shot{background:url(${dir}/a&amp;b.png)}</style><script>const shots = ['${dir}/a&amp;b.png'];</script>`,
			`<img src="/&#47;host/share/x.png">`,
		].join("");
		const inlined = await inlineLocalImages(env, page, BACKGROUND_CONTEXT);
		expect(inlined.html).toBe(
			[
				`<img src="${pngUri}"><img src="${markedUri}"><div style="background:url(${markedUri})"></div>`,
				`<img alt="literal ampersand" src="${pngUri}">`,
				`<style>.shot{background:url(${pngUri})}</style><script>const shots = ['${pngUri}'];</script>`,
				`<img src="/&#47;host/share/x.png">`,
			].join(""),
		);
		expect(inlined.missing).toEqual([]);
	});

	it("publishes without a browser: T3's bootstrap injected, title and height clamped, no heights; a missing image is refused", async () => {
		const page = await preparePublish(env, { html: "<!doctype html><html><head><title>x</title></head><body><p>Hi</p></body></html>", title: "  Chart  ", height: 99_999 }, undefined, BACKGROUND_CONTEXT);
		expect(page.title).toBe("Chart");
		expect(page.height).toBe(2000);
		expect(page.heights).toBeUndefined();
		expect(page.html.indexOf("<script")).toBeGreaterThan(page.html.indexOf("<head>"));
		expect(page.html.indexOf("<script")).toBeLessThan(page.html.indexOf("</head>"));
		expect(page.html).toContain("<p>Hi</p>");
		await expect(preparePublish(env, { html: '<img src="/nope/missing.png">', title: "x", height: 100 }, undefined, BACKGROUND_CONTEXT)).rejects.toThrow(/could not be read: \/nope\/missing.png/);
	});
});

it("html_render keeps the page and shows it in the thread as T3's html_render item, above the reply, after a restart too", { timeout: 60_000 }, async () => {
	const dir = await scratch();
	const home = join(dir, "attachments");
	const holder: { threads?: Threads; bridge?: Bridge } = {};
	const attachments = new Attachments({ stateDir: join(dir, "state"), signer: new AuthStore(join(dir, "state"), { tokenTtlSeconds: 60 }), env, dir: home, context: BACKGROUND_CONTEXT });
	const extension = htmlToolsExtension({
		get threads() {
			return holder.threads!;
		},
		threadIdOf: (conversationId) => holder.bridge!.threadIdForConversation(conversationId),
		attachments,
		env,
		context: BACKGROUND_CONTEXT,
		previewThemes: new PreviewThemes(),
	});
	const f = await makeThreads({ projects: [{ id: "p" }], extensions: [extension] });
	holder.threads = f.threads;
	const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
	const bridge = (): Bridge => {
		const made = new Bridge(bridgeConfig({ stateDir: dir, registry: f.registry }), log, f.threads, f.model.models, attachments);
		onTestFinished(() => made.close());
		return made;
	};
	holder.bridge = bridge();
	holder.bridge.start();
	await holder.bridge.loaded();

	const page = '<!doctype html><html><head></head><body><svg width="100" height="40"><rect width="100" height="40" fill="var(--chart-1)"/></svg></body></html>';
	f.model.respond(
		fauxAssistantMessage([fauxToolCall("html_render", { html: page, title: "Sales", height: 120 }, { id: "call-1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("Q3 leads."),
	);
	await holder.bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "Chart it.", mode: "start" });
	await idle(f.harness, thread.head);

	const shown = async (made: Bridge) => {
		const items = (await made.projection("t")).projection.turnItems as unknown as { type: string; toolName?: string; output?: unknown; status: string; text?: string }[];
		const renders = items.filter((item) => item.type === "dynamic_tool" && item.toolName === "html_render" && htmlRenderFromToolItem(item as never) !== undefined);
		return { items, renders };
	};
	const { items, renders } = await shown(holder.bridge);
	// The model's own call is one item; the published page is the one T3 renders inline.
	expect(renders).toHaveLength(1);
	const reference = htmlRenderFromToolItem(renders[0] as never)!;
	expect(reference).toMatchObject({ title: "Sales", height: 120 });
	expect(reference.attachmentId).toMatch(/^t-[0-9a-f-]{36}-html$/);
	const reply = items.findIndex((item) => item.type === "assistant_message" && item.text === "Q3 leads.");
	expect(items.indexOf(renders[0]!)).toBeLessThan(reply);
	// Kept where attachments are, with T3's bootstrap; served as sandboxed HTML.
	const stored = await readFile(join(home, `${reference.attachmentId}.html`), "utf8");
	expect(stored).toContain('<rect width="100"');
	expect(stored).toContain("<script");
	const url = await attachments.mintAssetUrl({ attachmentId: reference.attachmentId, fileName: "Sales.html", mimeType: "text/html" });
	const [token, name] = url!.relativeUrl.split("/").slice(3);
	const asset = await attachments.resolveAsset(token!, decodeURIComponent(name!));
	expect(asset?.mimeType).toBe("text/html");
	expect(assetResponse(asset!.mimeType).headers["content-security-policy"]).toContain("sandbox allow-scripts");

	// A restart reads it from the conversation.
	const fresh = bridge();
	fresh.start();
	await fresh.loaded();
	expect((await shown(fresh)).renders.map((item) => htmlRenderFromToolItem(item as never))).toEqual([reference]);
});

it("a script's html_render (the way an agent that acts through codemode calls it) shows the page once, above the reply", { timeout: 60_000 }, async () => {
	const dir = await scratch();
	const holder: { threads?: Threads; bridge?: Bridge } = {};
	const attachments = new Attachments({ stateDir: join(dir, "state"), signer: new AuthStore(join(dir, "state"), { tokenTtlSeconds: 60 }), env, dir: join(dir, "attachments"), context: BACKGROUND_CONTEXT });
	const html = htmlToolsExtension(
		{
			get threads() {
				return holder.threads!;
			},
			threadIdOf: (conversationId) => holder.bridge!.threadIdForConversation(conversationId),
			attachments,
			env,
			context: BACKGROUND_CONTEXT,
			previewThemes: new PreviewThemes(),
		},
		{ callers: ["tools"] },
	);
	const codemode = createCodemodeExtension({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 }) }) as never;
	const f = await makeThreads({ projects: [{ id: "p" }], extensions: [codemode, html] });
	holder.threads = f.threads;
	const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
	holder.bridge = new Bridge(bridgeConfig({ stateDir: dir, registry: f.registry }), log, f.threads, f.model.models, attachments);
	onTestFinished(() => holder.bridge!.close());
	holder.bridge.start();
	await holder.bridge.loaded();

	// The value, as an object: the reference the model reads as JSON, and the line for the agent.
	const code = 'const r = await tools.html_render({ html: "<p>chart</p>", title: "Chart", height: 200 }); return [typeof r, r.htmlRender.title, r.htmlRender.height, r.message].join(" | ");';
	f.model.respond(fauxAssistantMessage([fauxToolCall("codemode", { code }, { id: "call-1" })], { stopReason: "toolUse" }), fauxAssistantMessage("Done."));
	await holder.bridge.sendMessage({ threadId: "t", commandId: "c1", messageId: "m1", text: "Chart it.", mode: "start" });
	await idle(f.harness, thread.head);

	const items = (await holder.bridge.projection("t")).projection.turnItems as unknown as { type: string; toolName?: string; output?: unknown; text?: string }[];
	const script = items.find((item) => item.type === "dynamic_tool" && item.toolName === "js");
	expect(String(script?.output)).toContain("object | Chart | 200 | Shown to the reader above your reply.");
	const renders = items.filter((item) => item.type === "dynamic_tool" && htmlRenderFromToolItem(item as never) !== undefined);
	expect(renders.map((item) => htmlRenderFromToolItem(item as never)?.title)).toEqual(["Chart"]);
	const reply = items.findIndex((item) => item.type === "assistant_message" && item.text === "Done.");
	expect(items.indexOf(renders[0]!)).toBeLessThan(reply);
	expect(items.indexOf(renders[0]!)).toBeGreaterThan(items.indexOf(script!));
});

it("html_render outside a T3 thread, and a page T3 refuses, answer the agent with why", async () => {
	const dir = await scratch();
	const attachments = new Attachments({ stateDir: join(dir, "state"), signer: new AuthStore(join(dir, "state"), { tokenTtlSeconds: 60 }), env, dir: join(dir, "a"), context: BACKGROUND_CONTEXT });
	let thread: string | undefined;
	const extension = htmlToolsExtension({ threads: undefined as never, threadIdOf: async () => thread, attachments, env, context: BACKGROUND_CONTEXT, previewThemes: new PreviewThemes() });
	const render = (extension as unknown as { tools: { name: string; execute: (args: unknown, api: unknown) => Promise<{ output: { text: string }[]; isError?: boolean }> }[] }).tools.find((tool) => tool.name === "html_render")!;
	const api = { conversationId: 1, taskId: "1", callId: "c" };
	expect(await render.execute({ html: "<p>x</p>", title: "x", height: 100 }, api)).toMatchObject({ isError: true, output: [{ text: expect.stringMatching(/not one/) }] });
	thread = "t";
	expect(await render.execute({ html: "<style>.a{height:100vh}</style>", title: "x", height: 100 }, api)).toMatchObject({ isError: true, output: [{ text: expect.stringMatching(/viewport height/) }] });
	// Without a browser there is no html_preview.
	expect((extension as unknown as { tools: { name: string }[] }).tools.map((tool) => tool.name)).toEqual(["html_render"]);
});

it("html_render's declaration, which describeTool shows a script, says what its value holds: measured heights are numbers", () => {
	const extension = htmlToolsExtension({ threads: undefined as never, threadIdOf: async () => undefined, attachments: undefined as never, env, context: BACKGROUND_CONTEXT, previewThemes: new PreviewThemes() });
	const render = (extension as unknown as { tools: { name: string; structuredOutputSchema: object }[] }).tools.find((tool) => tool.name === "html_render")!;
	const declared = renderToolOutputType(render.structuredOutputSchema as never);
	expect(declared).toContain("heights?: Array<Array<number>>;");
	expect(declared).not.toContain("never");
});

it("a page is given inline or as an .html file in the environment, exactly one of the two (T3 0.1.9)", async () => {
	const dir = await scratch();
	const page = "<!doctype html><html><body><p>from a file</p></body></html>";
	await writeFile(join(dir, "chart.html"), page);
	await writeFile(join(dir, "notes.txt"), page);
	await writeFile(join(dir, "secret.html"), "API_KEY=abc");
	await symlink(join(dir, "notes.txt"), join(dir, "link.html"));
	const source = (input: { html?: string; path?: string }) => pageSource(env, input, BACKGROUND_CONTEXT);
	expect(await source({ html: "<p>inline</p>" })).toBe("<p>inline</p>");
	expect(await source({ path: join(dir, "chart.html") })).toBe(page);
	await expect(source({})).rejects.toThrow("Pass exactly one of html or path.");
	await expect(source({ html: "<p>x</p>", path: join(dir, "chart.html") })).rejects.toThrow("Pass exactly one of html or path.");
	const unreadable = /is not a readable HTML document/;
	await expect(source({ path: "chart.html" }), "a relative path").rejects.toThrow(unreadable);
	await expect(source({ path: join(dir, "missing.html") })).rejects.toThrow(unreadable);
	await expect(source({ path: join(dir, "notes.txt") }), "not an .html file").rejects.toThrow(unreadable);
	await expect(source({ path: join(dir, "link.html") }), "a link named .html to another file").rejects.toThrow(unreadable);
	await expect(source({ path: join(dir, "secret.html") }), "an .html file that is not a page").rejects.toThrow(unreadable);
	await expect(source({ path: dir }), "a folder").rejects.toThrow(unreadable);
});

// playwright-core has no browser of its own. A Chrome that is named but does not start fails the file, not skips it.
const chrome = process.env["CHROMIUM"];
const browser: Browser | undefined = chrome === undefined ? undefined : await chromium.launch({ headless: true, executablePath: chrome, args: ["--no-sandbox", "--disable-dev-shm-usage"] });

afterAll(() => browser?.close());

describe.skipIf(browser === undefined)("in a browser", () => {
	it("previews a page: a PNG at the width asked, its content height, its console, and the images it could not inline", { timeout: 60_000 }, async () => {
		const page = '<!doctype html><html><body style="margin:0"><div style="height:300px">tall</div><script>console.log("hello", 1); console.error("bad")</script><img src="/nope/x.png"></body></html>';
		const preview = await previewHtml(env, browser!, { html: page, width: 390, appearance: "light" }, BACKGROUND_CONTEXT);
		expect(preview.width).toBe(390);
		expect(preview.contentHeight).toBeGreaterThanOrEqual(300);
		expect(preview.capturedHeight).toBe(preview.contentHeight);
		expect(preview.screenshot).toMatchObject({ mimeType: "image/png", width: 390, height: preview.capturedHeight });
		expect(Buffer.from(preview.screenshot.data, "base64").subarray(1, 4).toString()).toBe("PNG");
		expect(preview.consoleMessages).toEqual(expect.arrayContaining([{ level: "log", text: "hello 1" }, { level: "error", text: "bad" }]));
		expect(preview.missingImages).toEqual(["/nope/x.png"]);
		await expect(previewHtml(env, browser!, { html: "<style>.a{height:100vh}</style>" }, BACKGROUND_CONTEXT)).rejects.toThrow(HtmlPageError);

		// Measuring: T3's nine widths. Forty 100×50 boxes wrap into more rows when narrower (boxes, not text, so no font
		// is needed).
		const boxes = `<!doctype html><html><body style="margin:0"><div style="display:flex;flex-wrap:wrap">${'<div style="width:100px;height:50px"></div>'.repeat(40)}</div></body></html>`;
		const heights = await measureHtml(browser!, boxes);
		expect(heights).toEqual([320, 375, 430, 520, 640, 728, 860, 1000, 1144].map((width) => [width, Math.ceil(40 / Math.floor(width / 100)) * 50]));
	});
});

// T3 0.1.14: a client that shows a thread sends its theme, and html_preview follows it while the client stays.
const THEME_PORT = 4931;
const viewerTheme = { appearance: "light" as const, colors: { "--background": "#123456" } };

it("advertises htmlPreviewTheme and keeps a viewer's theme while its subscription stays open", async () => {
	const themes = new PreviewThemes();
	const stopFirst = themes.watch("t", viewerTheme);
	const stopSecond = themes.watch("t", { appearance: "dark", colors: {} });
	expect(themes.previewTheme("t")).toEqual({ appearance: "dark", colors: {} });
	stopSecond();
	expect(themes.previewTheme("t"), "the previous viewer's palette").toEqual(viewerTheme);
	stopFirst();
	expect(themes.previewTheme("t")).toBeUndefined();

	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	const t3 = await attachT3(f.harness, { models: f.model.models, stateDir, env: new NodeExecutionEnv({ cwd: f.root }), listen: { host: "127.0.0.1", port: THEME_PORT } });
	try {
		expect(await waitListening(THEME_PORT)).toBe(true);
		const descriptor = await getJson(THEME_PORT, "/.well-known/t3/environment");
		expect((descriptor.body["capabilities"] as Record<string, unknown>)["htmlPreviewTheme"]).toBe(true);
		const ws = await connectWs(THEME_PORT, await pair(THEME_PORT, mintPairingCode(stateDir).code));
		try {
			const id = await ws.open("subscribeHtmlPreviewTheme", { threadId: "t", theme: viewerTheme });
			await expect.poll(() => JSON.stringify(ws.chunks(id))).toContain("true");
			expect(ws.frames().some((frame) => frame._tag === "Exit"), "the stream stays open").toBe(false);
		} finally {
			ws.close();
		}
	} finally {
		await t3.close();
	}
}, 60_000);

describe.skipIf(browser === undefined)("html_preview in the viewer's theme", () => {
	it("renders in the theme of the client that shows the thread, its colors over T3's, and dark again once it leaves", { timeout: 60_000 }, async () => {
		const f = await makeThreads({ projects: [{ id: "p" }] });
		const thread = await createNamed(f.threads, f.harness, f.model)({ threadId: "t", projectId: "p" });
		const stateDir = join(f.root, "t3-state");
		const t3 = await attachT3(f.harness, {
			models: f.model.models,
			stateDir,
			attachmentsDir: join(f.root, "attachments"),
			env: new NodeExecutionEnv({ cwd: f.root }),
			listen: { host: "127.0.0.1", port: THEME_PORT + 1 },
			preview: { source: { browser: async () => browser!, context: async () => browser!.newContext() } },
		});
		try {
			expect(await waitListening(THEME_PORT + 1)).toBe(true);
			const tools = (t3.htmlTools() as unknown as { tools: { name: string; execute: (args: unknown, api: unknown) => Promise<{ structuredOutput?: { consoleMessages: { text: string }[] } }> }[] }).tools;
			const preview = tools.find((tool) => tool.name === "html_preview")!;
			const page = '<!doctype html><html><body><script>addEventListener("load", () => console.log(matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark", getComputedStyle(document.documentElement).getPropertyValue("--background").trim()))</script></body></html>';
			const shown = async (args: Record<string, unknown> = {}) => (await preview.execute({ html: page, ...args }, { conversationId: thread.head, taskId: "1", callId: "c" })).structuredOutput?.consoleMessages.map((message) => message.text);
			const dark = await shown();
			expect(dark?.[0]).toMatch(/^dark #/);
			const ws = await connectWs(THEME_PORT + 1, await pair(THEME_PORT + 1, mintPairingCode(stateDir).code));
			try {
				const id = await ws.open("subscribeHtmlPreviewTheme", { threadId: "t", theme: viewerTheme });
				await expect.poll(() => ws.chunks(id).length).toBeGreaterThan(0);
				expect(await shown()).toEqual(["light #123456"]);
				// `appearance` overrides the viewer's mode, and then T3's own palette is used.
				expect(await shown({ appearance: "dark" })).toEqual(dark);
			} finally {
				ws.close();
			}
			await expect.poll(async () => (await shown())?.[0], { timeout: 10_000 }).toBe(dark?.[0]);
		} finally {
			await t3.close();
		}
	});
});
