// The asset route's headers (T3's `assetResponseHeaders` for an inline asset): HTML runs sandboxed with an opaque origin,
// so a page the agent wrote cannot use the session cookie on this host's API when its URL is opened in a tab of its own;
// SVG and other XML types run no scripts at all.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { FILE_PREVIEW_SCROLL_SCRIPT, HTML_RENDER_ESCAPE_SCRIPT, HTML_RENDER_FULLSCREEN_PARAM } from "@t3tools/shared/htmlRender";
import { MCP_APP_MAX_HTML_BYTES } from "@t3tools/shared/mcpApp";
import { expect, it } from "vitest";
import { attachT3 } from "../src/bridge.ts";
import { Attachments } from "../src/t3/attachments.ts";
import { AuthStore } from "../src/t3/auth.ts";
import { assetResponse, contentDisposition } from "../src/t3/http.ts";
import { WorkspaceAssets } from "../src/t3/workspace-assets.ts";
import { makeThreads } from "./threads-harness.ts";
import { waitListening } from "./ws-rpc.ts";

const PORT = 4930;

it("sandboxes HTML as T3 does, and serves it as UTF-8", () => {
	expect(assetResponse("text/html")).toEqual({
		contentType: "text/html; charset=utf-8",
		headers: {
			"cache-control": "private, max-age=3600",
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-downloads",
		},
	});
	expect(assetResponse("TEXT/HTML; charset=latin1").headers["content-security-policy"]).toContain("sandbox");
});

it("gives SVG, and since T3 0.1.13 every XML document type, T3's style-only policy", () => {
	for (const type of ["image/svg+xml", "application/xhtml+xml", "text/xml", "application/xml-dtd"]) {
		expect(assetResponse(type).headers["content-security-policy"], type).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
	}
});

it("leaves images, media and PDFs as they are", () => {
	for (const type of ["image/png", "video/mp4", "application/pdf", "text/css"]) {
		expect(assetResponse(type)).toEqual({ contentType: type, headers: { "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" } });
	}
});

it("serves a page preview's files to be revalidated and its page with T3's scroll script, and an inline page opened fullscreen with T3's Escape script (T3 0.1.14)", async () => {
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const root = f.projects[0]!.cwd;
	await writeFile(join(root, "index.html"), "<h1>hi</h1>");
	await writeFile(join(root, "style.css"), "h1 { color: red }");
	const env = new NodeExecutionEnv({ cwd: f.root });
	const stateDir = join(f.root, "t3-state");
	const attachmentsDir = join(f.root, "attachments");
	const t3 = await attachT3(f.harness, { models: f.model.models, stateDir, attachmentsDir, env, listen: { host: "127.0.0.1", port: PORT } });
	try {
		expect(await waitListening(PORT)).toBe(true);
		// Signed with the host's own key, which lives in its state folder.
		const signer = new AuthStore(stateDir, { tokenTtlSeconds: 60 });
		const attachments = new Attachments({ stateDir, signer, env, dir: attachmentsDir, context: BACKGROUND_CONTEXT });
		const attachmentId = "t-00000000-0000-4000-8000-000000000000-html";
		await attachments.writeGenerated(attachmentId, Buffer.from("<p>page</p>"));
		const page = (await attachments.mintAssetUrl({ attachmentId, fileName: "Page.html", mimeType: "text/html" }))!.relativeUrl;
		const inline = await fetch(`http://127.0.0.1:${PORT}${page}`);
		expect(inline.headers.get("cache-control")).toBe("private, max-age=3600");
		expect(await inline.text()).toBe("<p>page</p>");
		const fullscreen = await fetch(`http://127.0.0.1:${PORT}${page}?${HTML_RENDER_FULLSCREEN_PARAM}`);
		expect(await fullscreen.text()).toBe(`<p>page</p>${HTML_RENDER_ESCAPE_SCRIPT}`);

		const assets = new WorkspaceAssets({ env, roots: () => [root], signer, threadFolder: async () => undefined });
		const token = (await assets.issue({ _tag: "workspace-file", threadId: "t", path: join(root, "index.html") } as never)).relativeUrl.split("/")[3]!;
		for (const name of ["index.html", "style.css"]) {
			const served = await fetch(`http://127.0.0.1:${PORT}/api/assets/${token}/${name}?${HTML_RENDER_FULLSCREEN_PARAM}`);
			expect(served.headers.get("cache-control"), name).toBe("private, no-cache");
		}
		// A page preview ends with T3's scroll script instead, and the files it loads are as they are.
		expect(await (await fetch(`http://127.0.0.1:${PORT}/api/assets/${token}/index.html?${HTML_RENDER_FULLSCREEN_PARAM}`)).text()).toBe(`<h1>hi</h1>${FILE_PREVIEW_SCROLL_SCRIPT}`);
		expect(await (await fetch(`http://127.0.0.1:${PORT}/api/assets/${token}/index.html`)).text()).toBe(`<h1>hi</h1>${FILE_PREVIEW_SCROLL_SCRIPT}`);
		expect(await (await fetch(`http://127.0.0.1:${PORT}/api/assets/${token}/style.css`)).text()).toBe("h1 { color: red }");
		// One too large for T3 to buffer is served as it is.
		const large = `<p>${"x".repeat(MCP_APP_MAX_HTML_BYTES + 128 * 1024)}</p>`;
		await writeFile(join(root, "large.html"), large);
		const largeToken = (await assets.issue({ _tag: "workspace-file", threadId: "t", path: join(root, "large.html") } as never)).relativeUrl.split("/")[3]!;
		expect((await (await fetch(`http://127.0.0.1:${PORT}/api/assets/${largeToken}/large.html`)).text()).length).toBe(large.length);
	} finally {
		await t3.close();
	}
}, 60_000);

it("saves a download under the file's own name, with an ASCII fallback", () => {
	expect(contentDisposition('a"\\b.docx')).toEqual({ "content-disposition": 'attachment; filename="a__b.docx"; filename*=UTF-8\'\'a%22%5Cb.docx' });
	expect(contentDisposition("jelentés.docx")["content-disposition"]).toBe('attachment; filename="jelent_s.docx"; filename*=UTF-8\'\'jelent%C3%A9s.docx');
});
