import { createHmac } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { describe, expect, it } from "vitest";
import { WorkspaceAssets } from "../src/t3/workspace-assets.ts";
import { tempRoot } from "./temp-root.ts";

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
	const assets = new WorkspaceAssets({ env, roots: () => [root], signer });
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

	// T3 expands `~/` in a `media-file` path to the home (AssetAccess.ts:636-639), here the environment's.
	it("reads a `~/` media-file path from the environment's home", async () => {
		const base = await tempRoot();
		const home = join(base, "home");
		const project = join(base, "project");
		await mkdir(home, { recursive: true });
		await mkdir(join(project, "~"), { recursive: true });
		await writeFile(join(home, "shot.png"), "home image");
		await writeFile(join(project, "~", "shot.png"), "workspace decoy");
		const assets = new WorkspaceAssets({ env: new NodeExecutionEnv({ cwd: base, shellEnv: { HOME: home } }), roots: () => [project], signer });
		const issued = await assets.issue({ _tag: "media-file", threadId: "thread-1", path: "~/shot.png" } as never);
		const served = await assets.resolve(issued.relativeUrl.split("/")[3]!, "shot.png");
		expect(Buffer.from(served!.bytes).toString()).toBe("home image");
	});

	it("refuses a text file: the file panel reads that through projects.readFile", async () => {
		const { root, assets } = await fixture();
		await expect(assets.issue(workspaceFile(join(root, "secret.txt")))).rejects.toMatchObject({ _tag: "AssetPreviewTypeValidationError" });
	});
});
