import { createHmac } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { describe, expect, it } from "vitest";
import { Bridge } from "../src/t3/bridge.ts";
import { WorkspaceAssets } from "../src/t3/workspace-assets.ts";
import { tempRoot } from "./temp-root.ts";
import { bridgeConfig, makeThreads, quietLog } from "./threads-harness.ts";

const signer = {
	signPayload: (payload: string) => createHmac("sha256", "key").update(payload).digest("base64url"),
	verifySignature: (payload: string, signature: string) => signer.signPayload(payload) === signature,
};

async function fixture() {
	const root = await tempRoot();
	await mkdir(join(root, "docs"));
	await writeFile(join(root, "docs", "index.html"), "<link rel=stylesheet href=style.css><h1>hi</h1>");
	await writeFile(join(root, "docs", "style.css"), "h1 { color: red }");
	await writeFile(join(root, "photo.png"), "not really a png");
	await writeFile(join(root, "secret.txt"), "no preview");
	const env = new NodeExecutionEnv({ cwd: root });
	const assets = new WorkspaceAssets({ env, roots: () => [root], signer, threadFolder: async () => undefined });
	return { root, assets };
}

const workspaceFile = (path: string) => ({ _tag: "workspace-file", threadId: "thread-1", path }) as never;

describe("WorkspaceAssets", () => {
	it("serves HTML and its relative assets under one signed URL", async () => {
		const { root, assets } = await fixture();
		const issued = await assets.issue(workspaceFile(join(root, "docs", "index.html")));
		const token = issued.relativeUrl.split("/")[3]!;
		expect(await assets.resolve(token, "index.html")).toMatchObject({ mimeType: "text/html" });
		expect(await assets.resolve(token, "style.css")).toMatchObject({ mimeType: "text/css" });
		expect(await assets.resolve(token, "../secret.txt")).toBeNull();
	});

	it("mints a download for a file it cannot preview (T3's `disposition: \"attachment\"`)", async () => {
		const { root, assets } = await fixture();
		await writeFile(join(root, "report.docx"), "PK not really a docx");
		const path = join(root, "report.docx");
		const issued = await assets.issue({ _tag: "media-file", threadId: "thread-1", path, disposition: "attachment" } as never);
		const token = issued.relativeUrl.split("/")[3]!;
		expect(await assets.resolve(token, "report.docx")).toMatchObject({ mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", fileName: "report.docx", download: true });
		// A type the table has no name for is saved as bytes.
		await writeFile(join(root, "data.blob"), "opaque");
		const blob = await assets.issue({ _tag: "media-file", threadId: "thread-1", path: join(root, "data.blob"), disposition: "attachment" } as never);
		expect(await assets.resolve(blob.relativeUrl.split("/")[3]!, "data.blob")).toMatchObject({ mimeType: "application/octet-stream", download: true });
		// A type the browser names still downloads as an attachment.
		await writeFile(join(root, "clip.mp4"), "not really a video");
		const mp4 = await assets.issue({ _tag: "media-file", threadId: "thread-1", path: join(root, "clip.mp4"), disposition: "attachment" } as never);
		expect(await assets.resolve(mp4.relativeUrl.split("/")[3]!, "clip.mp4")).toMatchObject({ mimeType: "video/mp4", download: true });
		// Without the disposition it is a preview, and a .docx has none: T3's own refusal.
		await expect(assets.issue({ _tag: "media-file", threadId: "thread-1", path } as never)).rejects.toMatchObject({ _tag: "AssetPreviewTypeValidationError" });
	});

	it("serves an image by its exact name", async () => {
		const { root, assets } = await fixture();
		const issued = await assets.issue(workspaceFile(join(root, "photo.png")));
		const token = issued.relativeUrl.split("/")[3]!;
		expect(await assets.resolve(token, "photo.png")).toMatchObject({ mimeType: "image/png" });
		expect(await assets.resolve(token, "other.png")).toBeNull();
	});

	it("serves the audio and video an HTML page loads beside it (T3 0.1.11)", async () => {
		const { root, assets } = await fixture();
		await writeFile(join(root, "docs", "clip.mp4"), "not really a video");
		await writeFile(join(root, "docs", "theme.ogg"), "not really audio");
		const token = (await assets.issue(workspaceFile(join(root, "docs", "index.html")))).relativeUrl.split("/")[3]!;
		expect(await assets.resolve(token, "clip.mp4")).toMatchObject({ mimeType: "video/mp4" });
		expect(await assets.resolve(token, "theme.ogg")).toMatchObject({ mimeType: "audio/ogg" });
	});

	it("checks what a link points at, not only the name asked for (T3 0.1.11, 0.1.13)", async () => {
		const { root, assets } = await fixture();
		await writeFile(join(root, ".env"), "TOKEN=secret");
		await mkdir(join(root, ".hidden"));
		await writeFile(join(root, ".hidden", "style.css"), "h1 {}");
		await writeFile(join(root, "movie.mov"), "not really a video");
		await writeFile(join(root, "notes.css"), "h1 {}");
		// A page's dependency that leads to a hidden file, or to a type a page does not load, is refused, and since T3
		// 0.1.13 so is one that leads out of the page's folder, to a fair file too; one that stays in it is served.
		await symlink(join(root, ".env"), join(root, "docs", "env.css"));
		await symlink(join(root, ".hidden", "style.css"), join(root, "docs", "hidden.css"));
		await symlink(join(root, "movie.mov"), join(root, "docs", "clip.mp4"));
		await symlink(join(root, "notes.css"), join(root, "docs", "notes.css"));
		const token = (await assets.issue(workspaceFile(join(root, "docs", "index.html")))).relativeUrl.split("/")[3]!;
		expect(await assets.resolve(token, "env.css")).toBeNull();
		expect(await assets.resolve(token, "hidden.css")).toBeNull();
		expect(await assets.resolve(token, "clip.mp4")).toBeNull();
		expect(await assets.resolve(token, "notes.css")).toBeNull();
		await mkdir(join(root, "docs", "css"));
		await writeFile(join(root, "docs", "css", "main.css"), "h1 {}");
		await symlink(join(root, "docs", "css", "main.css"), join(root, "docs", "main.css"));
		expect(await assets.resolve(token, "main.css")).toMatchObject({ mimeType: "text/css" });
		expect(await assets.resolve(token, "index.html")).toMatchObject({ mimeType: "text/html" });
		// A preview is minted only when the name asked for and the file it points at are both previewable.
		await symlink(join(root, "photo.png"), join(root, "photo.txt"));
		await expect(assets.issue(workspaceFile(join(root, "photo.txt")))).rejects.toMatchObject({ _tag: "AssetPreviewTypeValidationError" });
		// An image repointed at a file that is not one after its URL was issued is no longer served.
		const image = (await assets.issue(workspaceFile(join(root, "photo.png")))).relativeUrl.split("/")[3]!;
		expect(await assets.resolve(image, "photo.png")).toMatchObject({ mimeType: "image/png" });
		await rm(join(root, "photo.png"));
		await symlink(join(root, "notes.css"), join(root, "photo.png"));
		expect(await assets.resolve(image, "photo.png")).toBeNull();
	});

	// T3 0.1.14 (AssetAccess.ts `finalizeWorkspaceFileAsset`): "A link out of the root gets the single-file grant an
	// absolute path would": the file alone, with an absolute media file's type check.
	it("gives a link out of the root the single-file grant of an absolute path (T3 0.1.14)", async () => {
		const { root, assets } = await fixture();
		const outside = await tempRoot();
		await writeFile(join(outside, "shot.png"), "outside image");
		await writeFile(join(outside, "page.html"), "<link rel=stylesheet href=style.css>");
		await writeFile(join(outside, "style.css"), "h1 {}");
		await writeFile(join(outside, "notes.txt"), "no preview");
		await symlink(join(outside, "shot.png"), join(root, "shot.png"));
		await symlink(join(outside, "page.html"), join(root, "page.html"));
		await symlink(join(outside, "notes.txt"), join(root, "notes.png"));
		for (const path of ["shot.png", join(root, "shot.png")]) {
			const issued = await assets.issue(workspaceFile(path));
			expect(issued.relativeUrl.endsWith("/shot.png")).toBe(true);
			const served = await assets.resolve(issued.relativeUrl.split("/")[3]!, "shot.png");
			expect(Buffer.from(served!.bytes).toString()).toBe("outside image");
		}
		const page = (await assets.issue(workspaceFile("page.html"))).relativeUrl.split("/")[3]!;
		expect(await assets.resolve(page, "page.html")).toMatchObject({ mimeType: "text/html" });
		expect(await assets.resolve(page, "style.css"), "the file alone").toBeNull();
		await expect(assets.issue(workspaceFile("notes.png"))).rejects.toMatchObject({ _tag: "AssetPreviewTypeValidationError" });
	});

	// T3 expands `~/` in a `media-file` path to the home (AssetAccess.ts:636-639), here the environment's.
	it("reads a `~/` media-file path from the environment's home", async () => {
		const base = await tempRoot();
		const home = join(base, "home");
		const project = join(base, "project");
		await mkdir(home, { recursive: true });
		await mkdir(join(project, "~"), { recursive: true });
		await writeFile(join(home, "shot.png"), "home image");
		await writeFile(join(project, "~", "shot.png"), "workspace decoy");
		const assets = new WorkspaceAssets({ env: new NodeExecutionEnv({ cwd: base, shellEnv: { HOME: home } }), roots: () => [project], signer, threadFolder: async () => undefined });
		const issued = await assets.issue({ _tag: "media-file", threadId: "thread-1", path: "~/shot.png" } as never);
		const served = await assets.resolve(issued.relativeUrl.split("/")[3]!, "shot.png");
		expect(Buffer.from(served!.bytes).toString()).toBe("home image");
	});

	// T3 resolves a relative `media-file` path (an image a reply embeds: mediaSource.ts:104-109) in the folder of the thread
	// the request names, `thread.worktreePath ?? project.workspaceRoot` (ws.ts:3281-3300, AssetAccess.ts:640-652).
	it("resolves a relative media-file path in the asking thread's folder", async () => {
		const fixture = await makeThreads({ projects: [{ id: "p" }] });
		const bridge = new Bridge(bridgeConfig({ stateDir: fixture.root, registry: fixture.registry, scratchDir: join(fixture.root, "scratch") }), quietLog, fixture.threads, fixture.model.models);
		bridge.start();
		try {
			const { projectId } = await bridge.ensureScratch();
			const first = await bridge.createThread({ projectId, launchText: "first chart" });
			const second = await bridge.createThread({ projectId, launchText: "second chart" });
			const plain = await bridge.createThread({ projectId: "p" });
			const folderOf = async (threadId: string) => (await bridge.projection(threadId)).projection.thread.worktreePath!;
			await writeFile(join(fixture.projects[0]!.cwd, "chart.png"), "project p's chart");
			await writeFile(join(await folderOf(first), "chart.png"), "first thread's chart");
			await writeFile(join(await folderOf(second), "chart.png"), "second thread's chart");
			// As the host builds it (facet.ts).
			const assets = new WorkspaceAssets({ env: new NodeExecutionEnv({ cwd: "/" }), roots: () => bridge.workspaceRoots(), signer, threadFolder: (threadId) => bridge.threadFolder(threadId) });
			const shown = async (threadId: string) => {
				const issued = await assets.issue({ _tag: "media-file", threadId, path: "chart.png", hostOnly: true } as never);
				return Buffer.from((await assets.resolve(issued.relativeUrl.split("/")[3]!, "chart.png"))!.bytes).toString();
			};
			expect(await shown(second)).toBe("second thread's chart");
			expect(await shown(first)).toBe("first thread's chart");
			expect(await shown(plain)).toBe("project p's chart");
			await expect(assets.issue({ _tag: "media-file", threadId: "no-such-thread", path: "chart.png" } as never)).rejects.toMatchObject({ _tag: "AssetWorkspaceContextResolutionError" });
		} finally {
			await bridge.close();
		}
	});

	it("refuses a text file: the file panel reads that through projects.readFile", async () => {
		const { root, assets } = await fixture();
		await expect(assets.issue(workspaceFile(join(root, "secret.txt")))).rejects.toMatchObject({ _tag: "AssetPreviewTypeValidationError" });
	});
});
