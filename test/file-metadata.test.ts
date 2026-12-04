// T3's `filesystem.getMetadata` (the web app's file chips in a reply), read through the environment: a file's kind and
// size, the type its first bytes name when it has no extension, a directory, and null for what is missing or relative.
// Entries follow the request's order; `~/` is the environment's own home.
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { expect, it, onTestFinished } from "vitest";
import { filesystemMetadata } from "../src/t3/browse.ts";

it("answers a reply's paths: files with size and sniffed type, directories, null for the rest, in request order", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-durable-t3-meta-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "folder"));
	await writeFile(join(dir, "notes.md"), "# hi\n");
	await writeFile(join(dir, "script"), "#!/usr/bin/env python3\nprint(1)\n");
	await writeFile(join(dir, "blob"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
	// An empty ZIP archive: its end record alone (T3 0.1.13).
	await writeFile(join(dir, "empty-archive"), Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]));
	const env = new NodeExecutionEnv({ cwd: dir });
	const paths = [join(dir, "notes.md"), join(dir, "script"), join(dir, "blob"), join(dir, "empty-archive"), join(dir, "folder"), join(dir, "gone.txt"), "relative.md", join(dir, "notes.md")];
	expect(await filesystemMetadata(env, paths, BACKGROUND_CONTEXT)).toEqual([
		{ kind: "file", byteLength: 5 },
		{ kind: "file", byteLength: 32, mimeType: "text/x-python" },
		{ kind: "file", byteLength: 10, mimeType: "image/png" },
		{ kind: "file", byteLength: 22, mimeType: "application/zip" },
		{ kind: "directory" },
		null,
		null,
		{ kind: "file", byteLength: 5 },
	]);
	// ~/ is the environment's home (its shell's $HOME).
	expect(await filesystemMetadata(env, ["~"], BACKGROUND_CONTEXT)).toEqual([homedir() === "" ? null : { kind: "directory" }]);
});

// T3 asks `fileSystem.stat` (WorkspaceFileSystem.ts:181), which follows a symbolic link: a chip for a link shows what it
// points to, and a dangling one is missing.
it("answers a symbolic link as what it points to, as T3's stat does", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-durable-t3-meta-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "folder"));
	await writeFile(join(dir, "notes.md"), "# hi\n");
	await symlink(join(dir, "notes.md"), join(dir, "link.md"));
	await symlink(join(dir, "folder"), join(dir, "link-folder"));
	await symlink(join(dir, "gone.md"), join(dir, "dangling.md"));
	const env = new NodeExecutionEnv({ cwd: dir });
	expect(await filesystemMetadata(env, [join(dir, "link.md"), join(dir, "link-folder"), join(dir, "dangling.md")], BACKGROUND_CONTEXT)).toEqual([{ kind: "file", byteLength: 5 }, { kind: "directory" }, null]);
});
