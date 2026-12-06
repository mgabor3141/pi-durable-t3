// The file calls (`src/t3/files.ts`), replicated from T3's workspace services: containment, the roots a call may name,
// paths taken as written, read limits (1 MiB; a NUL byte or invalid UTF-8 = binary), atomic writes that keep the
// file's mode and byte-order mark, and the search limits.
import { chmod, link, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { EntriesError, FileError, READ_FILE_MAX_BYTES, WorkspaceFiles } from "../src/t3/files.ts";
import { tempRoot } from "./temp-root.ts";

const opened: WorkspaceFiles[] = [];
afterEach(async () => {
	await Promise.all(opened.splice(0).map((files) => files.close()));
});

/** A workspace root with a few files, a second tree outside it, and a files service that knows only the root. */
async function fixture(extraRoots: string[] = []) {
	const base = await tempRoot();
	const root = join(base, "project");
	const outside = join(base, "outside");
	await mkdir(join(root, "src"), { recursive: true });
	await mkdir(outside, { recursive: true });
	await writeFile(join(root, "README.md"), "hello\n");
	await writeFile(join(root, "src", "app.ts"), "export const answer = 42;\n");
	await writeFile(join(outside, "secret.txt"), "top secret\n");
	const files = new WorkspaceFiles({ env: new NodeExecutionEnv({ cwd: "/" }), roots: () => [root, ...extraRoots] });
	opened.push(files);
	return { base, root, outside, files };
}

const failure = async (run: Promise<unknown>) => {
	const error = await run.then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	expect(error, "the call should have been refused").toBeDefined();
	return error as FileError | EntriesError;
};

describe("roots", () => {
	it("reads, lists and searches any existing directory, but writes only in a known root", async () => {
		const { base, outside, files } = await fixture();
		expect((await files.readFile({ cwd: outside, relativePath: "secret.txt" })).contents).toBe("top secret\n");
		expect((await files.list({ cwd: outside, directoryPath: "" })).entries).toEqual([{ path: "secret.txt", kind: "file" }]);
		expect((await files.searchEntries({ cwd: outside, query: "secret", limit: 5 })).entries).toEqual([{ path: "secret.txt", kind: "file" }]);
		expect((await files.searchContents({ cwd: outside, query: "secret", limit: 5, caseSensitive: false, wholeWord: false, useRegex: false })).matches).toHaveLength(1);
		for (const cwd of [outside, base, "/etc", join(base, "nope")]) {
			expect(((await failure(files.writeFile({ cwd, relativePath: "x.txt", contents: "x" }))) as FileError).failure).toBe("workspace_path_outside_root");
		}
		expect(((await failure(files.list({ cwd: join(base, "nope"), directoryPath: "" }))) as EntriesError).failure).toBe("workspace_root_not_found");
	});

	it("reads through a real-path alias or a subfolder, but only the registered root may write", async () => {
		const { base, root, files } = await fixture();
		const alias = join(base, "alias");
		await symlink(root, alias);
		expect((await files.readFile({ cwd: alias, relativePath: "README.md" })).contents).toBe("hello\n");
		const subfolder = join(root, "src");
		expect((await files.readFile({ cwd: subfolder, relativePath: "app.ts" })).contents).toContain("answer");
		expect(((await failure(files.writeFile({ cwd: subfolder, relativePath: "x.txt", contents: "x" }))) as FileError).failure).toBe("workspace_path_outside_root");
	});

	it("accepts a thread's folder of its own as a root", async () => {
		const { root, files: _ } = await fixture();
		const thread = join(root, "threads", "t1");
		await mkdir(thread, { recursive: true });
		await writeFile(join(thread, "note.txt"), "mine");
		const files = new WorkspaceFiles({ env: new NodeExecutionEnv({ cwd: "/" }), roots: () => [root, thread] });
		opened.push(files);
		expect((await files.readFile({ cwd: thread, relativePath: "note.txt" })).contents).toBe("mine");
	});

	it("a root that stopped being a directory is a typed entries failure", async () => {
		const { root, files } = await fixture();
		const asFile = join(root, "README.md");
		const filesOnFile = new WorkspaceFiles({ env: new NodeExecutionEnv({ cwd: "/" }), roots: () => [asFile] });
		opened.push(filesOnFile);
		expect(((await failure(filesOnFile.list({ cwd: asFile, directoryPath: "" }))) as EntriesError).failure).toBe("workspace_root_not_directory");
		void files;
	});
});

describe("containment", () => {
	it("confines relative reads to the cwd, while absolute reads use the environment", async () => {
		const { root, outside, files } = await fixture();
		for (const relativePath of ["../outside/secret.txt", "src/../../outside/secret.txt", "..", "."]) {
			expect(((await failure(files.readFile({ cwd: root, relativePath }))) as FileError).failure, `read ${relativePath}`).toBe("workspace_path_outside_root");
		}
		expect((await files.readFile({ cwd: root, relativePath: join(outside, "secret.txt") })).contents).toBe("top secret\n");
		for (const relativePath of ["../outside/secret.txt", "src/../../outside/secret.txt", join(outside, "secret.txt"), "..", "."]) {
			expect(((await failure(files.writeFile({ cwd: root, relativePath, contents: "x" }))) as FileError).failure, `write ${relativePath}`).toBe("workspace_path_outside_root");
		}
		await expect(readFile(join(outside, "secret.txt"), "utf8")).resolves.toBe("top secret\n");
	});

	// T3's `resolveReadTarget` (WorkspaceFileSystem.ts:263-266) reads a `~/` path from the server's home, in place, as an
	// absolute one; the web app sends one when a reply links `~/…`. Here the home is the environment's.
	it("reads a `~/` path from the environment's home, not from a `~` folder in the cwd", async () => {
		const { base, root } = await fixture();
		const home = join(base, "home");
		await mkdir(join(home, ".claude"), { recursive: true });
		await mkdir(join(root, "~", ".claude"), { recursive: true });
		await writeFile(join(home, ".claude", "CLAUDE.md"), "# Notes\n");
		await writeFile(join(root, "~", ".claude", "CLAUDE.md"), "Workspace decoy\n");
		const files = new WorkspaceFiles({ env: new NodeExecutionEnv({ cwd: "/", shellEnv: { HOME: home } }), roots: () => [root] });
		opened.push(files);
		expect(await files.readFile({ cwd: root, relativePath: "~/.claude/CLAUDE.md" })).toEqual({ relativePath: "~/.claude/CLAUDE.md", contents: "# Notes\n", byteLength: 8, truncated: false });
	});

	// T3 0.1.14 (WorkspaceFileSystem.ts `resolveReadTarget`): "`filesystem:read` covers the whole OS account, so a
	// workspace-relative path may follow a link out of the root"; such a read is `readOnly`, and writes still refuse it.
	it("reads a relative symlink that leads out of the cwd read-only, and refuses to write through it, for a file and for a directory", async () => {
		const { root, outside, files } = await fixture();
		await symlink(join(outside, "secret.txt"), join(root, "leak.txt"));
		await symlink(outside, join(root, "leakdir"));
		for (const relativePath of ["leak.txt", "leakdir/secret.txt"]) {
			expect(await files.readFile({ cwd: root, relativePath })).toEqual({ relativePath, contents: "top secret\n", byteLength: 11, truncated: false, readOnly: true });
			expect(((await failure(files.writeFile({ cwd: root, relativePath, contents: "pwn" }))) as FileError).failure).toBe("resolved_path_outside_root");
		}
		expect(await files.readFile({ cwd: root, relativePath: "README.md" }), "a file inside is not read-only").not.toHaveProperty("readOnly");
		expect((await files.readFile({ cwd: root, relativePath: join(outside, "secret.txt") })).contents).toBe("top secret\n");
		// A write through a symlinked directory must not create anything outside either.
		expect(((await failure(files.writeFile({ cwd: root, relativePath: "leakdir/new/deep.txt", contents: "pwn" }))) as FileError).failure).toBe("resolved_path_outside_root");
		expect(await readdir(outside)).toEqual(["secret.txt"]);
		await expect(readFile(join(outside, "secret.txt"), "utf8")).resolves.toBe("top secret\n");
	});

	it("allows a symlink that stays inside the root, and a write through it lands on the target", async () => {
		const { root, files } = await fixture();
		await symlink(join(root, "src", "app.ts"), join(root, "link.ts"));
		await symlink(join(root, "src"), join(root, "srclink"));
		expect((await files.readFile({ cwd: root, relativePath: "link.ts" })).contents).toContain("answer");
		expect((await files.readFile({ cwd: root, relativePath: "srclink/app.ts" })).contents).toContain("answer");
		await files.writeFile({ cwd: root, relativePath: "link.ts", contents: "changed\n" });
		expect((await stat(join(root, "link.ts"))).isFile()).toBe(true);
		expect((await readFile(join(root, "src", "app.ts"), "utf8"))).toBe("changed\n");
		expect((await import("node:fs/promises")).lstat(join(root, "link.ts")).then((s) => s.isSymbolicLink())).resolves.toBe(true);
	});

	it("never writes into a git folder", async () => {
		const { root, files } = await fixture();
		await mkdir(join(root, ".git"), { recursive: true });
		expect(((await failure(files.writeFile({ cwd: root, relativePath: ".git/config", contents: "[core]" }))) as FileError).failure).toBe("resolved_path_outside_root");
		// The named path hides the target: a link into .git must be refused after canonicalization too.
		await mkdir(join(root, ".git", "hooks"), { recursive: true });
		await symlink(join(root, ".git", "hooks"), join(root, "hooks"));
		expect(((await failure(files.writeFile({ cwd: root, relativePath: "hooks/pre-commit", contents: "#!/bin/sh" }))) as FileError).failure).toBe("resolved_path_outside_root");
	});

	// T3's `isInGitFolder` (WorkspaceFileSystem.ts:235-251) walks up from the target: a folder git takes for a repository
	// (HEAD with commondir, or with objects and refs) is refused whatever its name, as a bare repository's config and hooks
	// can run. The walk stops at a linked worktree's `.git` file, since a worktree can sit inside a bare repository.
	it("never writes into a bare repository's folder, whatever its name, but does in a worktree inside one", async () => {
		const { root, files } = await fixture();
		const bare = join(root, "mirror.git");
		await mkdir(join(bare, "objects"), { recursive: true });
		await mkdir(join(bare, "refs"), { recursive: true });
		await mkdir(join(bare, "hooks"), { recursive: true });
		await writeFile(join(bare, "HEAD"), "ref: refs/heads/main\n");
		for (const relativePath of ["mirror.git/hooks/post-update", "mirror.git/config"]) {
			expect(((await failure(files.writeFile({ cwd: root, relativePath, contents: "#!/bin/sh\necho hi\n" }))) as FileError).failure, relativePath).toBe("resolved_path_outside_root");
		}
		await expect(readFile(join(bare, "hooks", "post-update"), "utf8")).rejects.toThrow();
		await mkdir(join(bare, "checkout"));
		await writeFile(join(bare, "checkout", ".git"), `gitdir: ${join(bare, "worktrees", "checkout")}\n`);
		const worktree = new WorkspaceFiles({ env: new NodeExecutionEnv({ cwd: "/" }), roots: () => [join(bare, "checkout")] });
		opened.push(worktree);
		await worktree.writeFile({ cwd: join(bare, "checkout"), relativePath: "src/main.ts", contents: "x\n" });
		await expect(readFile(join(bare, "checkout", "src", "main.ts"), "utf8")).resolves.toBe("x\n");
	});
});

describe("readFile", () => {
	it("answers T3's shape: the text, its byte length, not truncated, no `exists`", async () => {
		const { root, files } = await fixture();
		expect(await files.readFile({ cwd: root, relativePath: "src/app.ts" })).toEqual({ relativePath: "src/app.ts", contents: "export const answer = 42;\n", byteLength: 26, truncated: false });
	});

	it("reads the first MiB of a larger file and says it was truncated", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "big.txt"), "a".repeat(READ_FILE_MAX_BYTES + 10));
		const result = await files.readFile({ cwd: root, relativePath: "big.txt" });
		expect(result.truncated).toBe(true);
		expect(result.byteLength).toBe(READ_FILE_MAX_BYTES + 10);
		expect(result.contents.length).toBe(READ_FILE_MAX_BYTES);
		await writeFile(join(root, "exact.txt"), "b".repeat(READ_FILE_MAX_BYTES));
		expect((await files.readFile({ cwd: root, relativePath: "exact.txt" })).truncated).toBe(false);
	});

	it("refuses a file with a NUL byte in what it read as binary — and only in what it read", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
		expect(((await failure(files.readFile({ cwd: root, relativePath: "image.bin" }))) as FileError).failure).toBe("binary_file");
		// A NUL beyond the first MiB is never looked at, as in T3.
		await writeFile(join(root, "late.txt"), Buffer.concat([Buffer.alloc(READ_FILE_MAX_BYTES, "a"), Buffer.from([0])]));
		expect((await files.readFile({ cwd: root, relativePath: "late.txt" })).truncated).toBe(true);
	});

	it("refuses a directory as not a file, and a missing file unless allowMissing", async () => {
		const { root, files } = await fixture();
		expect(((await failure(files.readFile({ cwd: root, relativePath: "src" }))) as FileError).failure).toBe("path_not_file");
		const missing = (await failure(files.readFile({ cwd: root, relativePath: "nope.txt" }))) as FileError;
		expect(missing.failure).toBe("operation_failed");
		expect(missing.context.operation).toBe("realpath-target");
		expect(await files.readFile({ cwd: root, relativePath: "nope.txt", allowMissing: true })).toEqual({ relativePath: "nope.txt", contents: "", byteLength: 0, truncated: false, exists: false });
		expect(await files.readFile({ cwd: root, relativePath: "no/such/dir/x.txt", allowMissing: true })).toMatchObject({ exists: false });
	});

	it("answers a missing project folder as a missing file when allowMissing, as T3 does", async () => {
		const { base, files } = await fixture();
		const gone = join(base, "gone");
		expect(await files.readFile({ cwd: gone, relativePath: "a.txt", allowMissing: true })).toEqual({ relativePath: "a.txt", contents: "", byteLength: 0, truncated: false, exists: false });
		// Without allowMissing it is still the root's failure; and a path out of the folder is refused before either.
		expect((await failure(files.readFile({ cwd: gone, relativePath: "a.txt" }))) as FileError).toMatchObject({ failure: "operation_failed", context: { operation: "realpath-workspace-root" } });
		expect(((await failure(files.readFile({ cwd: gone, relativePath: "../x.txt", allowMissing: true }))) as FileError).failure).toBe("workspace_path_outside_root");
	});

	it("reads text as strict UTF-8: invalid bytes are binary, a character the 1 MiB cut splits is not", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
		expect(((await failure(files.readFile({ cwd: root, relativePath: "latin1.txt" }))) as FileError).failure).toBe("binary_file");
		// "é" is two bytes; the read stops between them.
		await writeFile(join(root, "split.txt"), Buffer.concat([Buffer.alloc(READ_FILE_MAX_BYTES - 1, "a"), Buffer.from("é tail", "utf8")]));
		const split = await files.readFile({ cwd: root, relativePath: "split.txt" });
		expect(split.truncated).toBe(true);
		expect(split.contents).toBe("a".repeat(READ_FILE_MAX_BYTES - 1));
	});
});

describe("paths as written", () => {
	it("keeps whitespace at the ends of a path: ' a.txt' is not 'a.txt'", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "a.txt"), "plain\n");
		await writeFile(join(root, " a.txt "), "spaced\n");
		expect((await files.readFile({ cwd: root, relativePath: " a.txt " })).contents).toBe("spaced\n");
		expect(await files.writeFile({ cwd: root, relativePath: " b.txt", contents: "new\n" })).toEqual({ relativePath: " b.txt" });
		expect(await readFile(join(root, " b.txt"), "utf8")).toBe("new\n");
		await expect(stat(join(root, "b.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		await files.writeFile({ cwd: root, relativePath: " a.txt ", contents: "changed\n" });
		expect(await readFile(join(root, "a.txt"), "utf8")).toBe("plain\n");
	});
});

describe("writeFile", () => {
	it("writes, creating parent directories, and answers the relative path", async () => {
		const { root, files } = await fixture();
		expect(await files.writeFile({ cwd: root, relativePath: "a/b/c.txt", contents: "deep\n" })).toEqual({ relativePath: "a/b/c.txt" });
		expect(await readFile(join(root, "a/b/c.txt"), "utf8")).toBe("deep\n");
		await files.writeFile({ cwd: root, relativePath: "README.md", contents: "rewritten\n" });
		expect(await readFile(join(root, "README.md"), "utf8")).toBe("rewritten\n");
	});

	it("keeps the mode of the file it replaces, and leaves no temp file behind", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "run.sh"), "#!/bin/sh\n");
		await chmod(join(root, "run.sh"), 0o750);
		await files.writeFile({ cwd: root, relativePath: "run.sh", contents: "#!/bin/sh\necho hi\n" });
		expect((await stat(join(root, "run.sh"))).mode & 0o7777).toBe(0o750);
		expect(await readFile(join(root, "run.sh"), "utf8")).toBe("#!/bin/sh\necho hi\n");
		expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it.skipIf(process.getuid?.() === 0)("refuses a read-only file, as T3's in-place write does, and leaves it untouched", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "locked.txt"), "keep\n");
		await chmod(join(root, "locked.txt"), 0o444);
		await expect(files.writeFile({ cwd: root, relativePath: "locked.txt", contents: "changed\n" })).rejects.toMatchObject({ failure: "operation_failed", context: { operation: "write-file" } });
		expect(await readFile(join(root, "locked.txt"), "utf8")).toBe("keep\n");
		expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("writes the complete content through the environment", async () => {
		const { root, files } = await fixture();
		await files.writeFile({ cwd: root, relativePath: "README.md", contents: "x".repeat(100_000) });
		expect(await readFile(join(root, "README.md"), "utf8")).toHaveLength(100_000);
	});

	it("a failed write leaves the old file intact and no temp file", async () => {
		const { root, files } = await fixture();
		// The target is a non-empty directory: the rename cannot replace it.
		await mkdir(join(root, "dir"));
		await writeFile(join(root, "dir", "keep.txt"), "keep");
		const error = (await failure(files.writeFile({ cwd: root, relativePath: "dir", contents: "x" }))) as FileError;
		expect(error.failure).toBe("operation_failed");
		expect(error.context.operation).toBe("write-file");
		expect(await readdir(root)).not.toContainEqual(expect.stringMatching(/\.tmp$/));
		expect(await readFile(join(root, "dir", "keep.txt"), "utf8")).toBe("keep");
	});

	it("keeps a file's byte-order mark on save, which a read decodes away", async () => {
		const { root, files } = await fixture();
		const bom = Buffer.from([0xef, 0xbb, 0xbf]);
		await writeFile(join(root, "bom.txt"), Buffer.concat([bom, Buffer.from("first\n")]));
		expect((await files.readFile({ cwd: root, relativePath: "bom.txt" })).contents).toBe("first\n");
		await files.writeFile({ cwd: root, relativePath: "bom.txt", contents: "second\n" });
		expect(await readFile(join(root, "bom.txt"))).toEqual(Buffer.concat([bom, Buffer.from("second\n")]));
		// Contents that bring their own mark are not given a second, and a file without one, or a new file, gets none.
		await files.writeFile({ cwd: root, relativePath: "bom.txt", contents: "\uFEFFthird\n" });
		expect(await readFile(join(root, "bom.txt"))).toEqual(Buffer.concat([bom, Buffer.from("third\n")]));
		await files.writeFile({ cwd: root, relativePath: "README.md", contents: "plain\n" });
		await files.writeFile({ cwd: root, relativePath: "new.txt", contents: "plain\n" });
		for (const name of ["README.md", "new.txt"]) expect(await readFile(join(root, name), "utf8")).toBe("plain\n");
	});

	it("writes through a hard link, as the environment writes", async () => {
		const { root, files } = await fixture();
		await link(join(root, "README.md"), join(root, "hard.md"));
		await files.writeFile({ cwd: root, relativePath: "README.md", contents: "new\n" });
		expect(await readFile(join(root, "hard.md"), "utf8")).toBe("new\n");
	});
});

describe("listEntries", () => {
	it("lists one directory, files and folders, as workspace-relative paths", async () => {
		const { root, files } = await fixture();
		const result = await files.list({ cwd: root, directoryPath: "" });
		expect(result.truncated).toBe(false);
		expect(result.entries.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
			{ path: "README.md", kind: "file" },
			{ path: "src", kind: "directory" },
		]);
		expect((await files.list({ cwd: root, directoryPath: "src" })).entries).toEqual([{ path: "src/app.ts", kind: "file" }]);
	});

	it("marks git-ignored entries when the root is a git repo, and hides .git itself", async () => {
		const { root, files } = await fixture();
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-q"], { cwd: root });
		await writeFile(join(root, ".gitignore"), "ignored.log\n");
		await writeFile(join(root, "ignored.log"), "x");
		const entries = (await files.list({ cwd: root, directoryPath: "" })).entries;
		expect(entries.find((entry) => entry.path === "ignored.log")).toEqual({ path: "ignored.log", kind: "file", ignored: true });
		expect(entries.find((entry) => entry.path === "README.md")).toEqual({ path: "README.md", kind: "file" });
		expect(entries.some((entry) => entry.path === ".git")).toBe(false);
		expect(((await failure(files.list({ cwd: root, directoryPath: ".git" }))) as EntriesError).failure).toBe("directory_list_failed");
		// A name that starts with ":" is a name, not pathspec magic, and does not cost its neighbours their marks (T3 0.1.12).
		await writeFile(join(root, ".gitignore"), "*.log\n");
		await writeFile(join(root, ":!odd"), "x");
		await writeFile(join(root, ":x.log"), "x");
		const odd = (await files.list({ cwd: root, directoryPath: "" })).entries;
		expect(odd.filter((entry) => entry.ignored === true).map((entry) => entry.path).toSorted()).toEqual([":x.log", "ignored.log"]);
		expect(odd.find((entry) => entry.path === ":!odd")).toEqual({ path: ":!odd", kind: "file" });
	});

	// T3 runs `git check-ignore` in the listed folder without looking for `.git` there (WorkspaceEntries.ts:546-557), so
	// git finds a repository above it and its rules apply; outside any repository git's exit code says so.
	it("marks git-ignored entries in a project that is a folder inside a repository", async () => {
		const { base, root, files } = await fixture();
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-q"], { cwd: base });
		await writeFile(join(base, ".gitignore"), "*.log\n");
		await writeFile(join(root, "build.log"), "x\n");
		const entries = (await files.list({ cwd: root, directoryPath: "" })).entries;
		expect(entries.find((entry) => entry.path === "build.log")).toEqual({ path: "build.log", kind: "file", ignored: true });
		expect(entries.find((entry) => entry.path === "README.md")).toEqual({ path: "README.md", kind: "file" });
	});

	// T3 0.1.14 (WorkspaceEntries.ts `list`): "check-ignore reads each path as a glob pathspec when it looks for tracked
	// files, so `[id]/page.tsx` counts as tracked when `i/page.tsx` is. status takes literal pathspecs."
	it("marks an ignored entry whose name holds glob characters, by git status, in a folder inside a repository", async () => {
		const { base, root, files } = await fixture();
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-q"], { cwd: base });
		await writeFile(join(base, ".gitignore"), "*.log\nbuild*/\n");
		for (const folder of ["i", "[id]", "build[1]"]) await mkdir(join(root, folder));
		for (const file of ["i/x.log", "[id]/x.log", "build[1]/out.txt"]) await writeFile(join(root, file), "x\n");
		execFileSync("git", ["add", "-f", "project/i/x.log"], { cwd: base });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "i"], { cwd: base });
		expect((await files.list({ cwd: root, directoryPath: "[id]" })).entries).toEqual([{ path: "[id]/x.log", kind: "file", ignored: true }]);
		const top = (await files.list({ cwd: root, directoryPath: "" })).entries;
		expect(top.filter((entry) => entry.ignored === true).map((entry) => entry.path)).toEqual(["build[1]"]);
	});

	it("marks an ignored entry whose name is not ASCII", async () => {
		const { root, files } = await fixture();
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-q"], { cwd: root });
		await writeFile(join(root, ".gitignore"), "*.log\n");
		await writeFile(join(root, "árvíztűrő.log"), "x\n");
		const entries = (await files.list({ cwd: root, directoryPath: "" })).entries;
		expect(entries.find((entry) => entry.path === "árvíztűrő.log")).toEqual({ path: "árvíztűrő.log", kind: "file", ignored: true });
		expect(entries.find((entry) => entry.path === "README.md")).toEqual({ path: "README.md", kind: "file" });
	});

	// T3 0.1.14's `isListable` (WorkspaceEntries.ts): a link out of the root is listed, unless it leads into a `.git`.
	it("lists a symlink under its target's kind, inside the root or out of it, but not one to a folder it is inside or into a .git", async () => {
		const { root, outside, files } = await fixture();
		await mkdir(join(outside, "repo", ".git"), { recursive: true });
		await symlink(join(root, "README.md"), join(root, "readme-link"));
		await symlink(join(root, "src"), join(root, "src-link"));
		await symlink(outside, join(root, "outside-link"));
		await symlink(join(outside, "repo", ".git"), join(root, "outside-git-link"));
		await symlink(root, join(root, "src", "root-link"));
		await symlink(join(root, "src"), join(root, "src", "self-link"));
		const top = (await files.list({ cwd: root, directoryPath: "" })).entries.toSorted((a, b) => (a.path < b.path ? -1 : 1));
		expect(top).toEqual([
			{ path: "README.md", kind: "file" },
			{ path: "outside-link", kind: "directory" },
			{ path: "readme-link", kind: "file" },
			{ path: "src", kind: "directory" },
			{ path: "src-link", kind: "directory" },
		]);
		expect((await files.list({ cwd: root, directoryPath: "src" })).entries).toEqual([{ path: "src/app.ts", kind: "file" }]);
	});

	it("refuses a directory outside the root, but lists one through a symlink out of it unless it is in a .git", async () => {
		const { root, outside, files } = await fixture();
		await mkdir(join(outside, "repo", ".git"), { recursive: true });
		await symlink(outside, join(root, "leakdir"));
		await symlink(join(outside, "repo"), join(root, "repolink"));
		await symlink(join(outside, "repo", ".git"), join(root, "gitlink"));
		expect((await files.list({ cwd: root, directoryPath: "leakdir" })).entries.toSorted((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
			{ path: "leakdir/repo", kind: "directory" },
			{ path: "leakdir/secret.txt", kind: "file" },
		]);
		for (const directoryPath of ["..", "../outside", "missing", "gitlink", "repolink/.git"]) {
			expect(((await failure(files.list({ cwd: root, directoryPath }))) as EntriesError).failure, directoryPath).toBe("directory_list_failed");
		}
	});

	// T3 lists the folder it checked (`readdir(directory)`, `directory` the real path), so a link repointed between the
	// check and the read cannot make it list a folder it refused, such as a `.git`.
	it("lists the real folder it checked, not where the link points by the time it reads", async () => {
		const { root, outside } = await fixture();
		await mkdir(join(outside, "repo", ".git"), { recursive: true });
		await writeFile(join(outside, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
		await symlink(outside, join(root, "swap"));
		const { rm } = await import("node:fs/promises");
		const env = new NodeExecutionEnv({ cwd: "/" });
		const canonicalPath = env.canonicalPath.bind(env);
		let swapped = false;
		// Repoint the link into a `.git` right after it was checked.
		env.canonicalPath = (async (path: string, context: never) => {
			const result = await canonicalPath(path, context);
			if (!swapped && path === join(root, "swap")) {
				swapped = true;
				await rm(join(root, "swap"));
				await symlink(join(outside, "repo", ".git"), join(root, "swap"));
			}
			return result;
		}) as typeof env.canonicalPath;
		const files = new WorkspaceFiles({ env, roots: () => [root] });
		opened.push(files);
		const listed = (await files.list({ cwd: root, directoryPath: "swap" })).entries.map((entry) => entry.path).toSorted();
		expect(swapped).toBe(true);
		expect(listed).toEqual(["swap/repo", "swap/secret.txt"]);
	});

	it("without a directoryPath, lists the whole indexed tree with its ancestor folders", async () => {
		const { root, files } = await fixture();
		const result = await files.list({ cwd: root });
		expect(result.entries.map((entry) => entry.path)).toEqual(expect.arrayContaining(["README.md", "src", "src/app.ts"]));
	});
});

describe("search", () => {
	it("finds files and folders by path, narrowing by kind, with T3's limit and truncated flag", async () => {
		const { root, files } = await fixture();
		for (let i = 0; i < 6; i++) await writeFile(join(root, `widget-${i}.txt`), "w");
		const one = await files.searchEntries({ cwd: root, query: "widget", limit: 3, kind: "file" });
		expect(one.entries).toHaveLength(3);
		expect(one.truncated).toBe(true);
		const all = await files.searchEntries({ cwd: root, query: "widget", limit: 20, kind: "file" });
		expect(all.entries).toHaveLength(6);
		expect(all.truncated).toBe(false);
		expect((await files.searchEntries({ cwd: root, query: "app", limit: 5, kind: "file" })).entries[0]).toEqual({ path: "src/app.ts", kind: "file" });
		expect((await files.searchEntries({ cwd: root, query: "src", limit: 5, kind: "directory" })).entries).toEqual([{ path: "src", kind: "directory" }]);
	});

	// T3 0.1.14's `PATH_QUERY_PREFIX_PATTERN` (searchRanking.ts): "A dot is only a prefix as "./" or "../"; ".github"
	// and ".env" name dotfiles."
	it("a leading dot names a dotfile; `./` and `../` are prefixes (T3 0.1.14)", async () => {
		const { root, files } = await fixture();
		await mkdir(join(root, ".github"));
		await writeFile(join(root, ".github", "ci.yml"), "on: push");
		await writeFile(join(root, "src", "github.ts"), "x");
		const found = async (query: string) => (await files.searchEntries({ cwd: root, query, limit: 10, kind: "file" })).entries.map((entry) => entry.path);
		expect(await found(".github")).toEqual([".github/ci.yml"]);
		expect(await found("./src/app.ts")).toEqual(["src/app.ts"]);
		expect(await found("@../src/github")).toEqual(["src/github.ts"]);
	});

	it("imageOnly keeps only the image extensions", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "logo.png"), "png");
		await writeFile(join(root, "logo.txt"), "txt");
		expect((await files.searchEntries({ cwd: root, query: "logo", limit: 10, imageOnly: true })).entries).toEqual([{ path: "logo.png", kind: "file" }]);
	});

	it("respects .gitignore in a git repo: an ignored file is not offered", async () => {
		const { root, files } = await fixture();
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-q"], { cwd: root });
		await writeFile(join(root, ".gitignore"), "ignored-file.txt\n");
		await writeFile(join(root, "ignored-file.txt"), "x");
		await writeFile(join(root, "kept-file.txt"), "x");
		const found = (await files.searchEntries({ cwd: root, query: "file.txt", limit: 10, kind: "file" })).entries.map((entry) => entry.path);
		expect(found).toContain("kept-file.txt");
		expect(found).not.toContain("ignored-file.txt");
	});

	it("the nearest .ignore includes or excludes a path ahead of git's rules, in path and content search", async () => {
		const { root, files } = await fixture();
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-q"], { cwd: root });
		await writeFile(join(root, ".gitignore"), "*.log\nbuild/\n");
		await writeFile(join(root, ".ignore"), "!keep.log\n!build/\nsecret/\n*.tmp\n");
		await mkdir(join(root, "build"), { recursive: true });
		await mkdir(join(root, "secret"), { recursive: true });
		await mkdir(join(root, "sub"), { recursive: true });
		for (const name of ["keep.log", "drop.log", "build/out.txt", "secret/plan.txt", "sub/keep.tmp", "sub/drop.tmp", "top.tmp"]) await writeFile(join(root, name), "needle\n");
		await writeFile(join(root, "sub", ".ignore"), "!keep.tmp\n");
		const found = async (kind?: "file" | "directory") => (await files.searchEntries({ cwd: root, query: "", limit: 100, ...(kind === undefined ? {} : { kind }) })).entries.map((entry) => entry.path).toSorted();
		const visible = ["build/out.txt", "keep.log", "sub/keep.tmp"];
		expect(await found("file")).toEqual([".gitignore", ".ignore", "README.md", "src/app.ts", "sub/.ignore", ...visible].toSorted());
		expect(await found("directory")).toEqual(["build", "src", "sub"]);
		const contents = await files.searchContents({ cwd: root, query: "needle", limit: 50, caseSensitive: false, wholeWord: false, useRegex: false });
		expect(contents.matches.map((match) => match.path).toSorted()).toEqual(visible);
		// The whole-tree listing marks the same paths ignored.
		const listed = (await files.list({ cwd: root })).entries;
		expect(listed.filter((entry) => entry.ignored === true).map((entry) => entry.path).toSorted()).toEqual(["drop.log", "secret", "secret/plan.txt", "sub/drop.tmp", "top.tmp"]);
	});

	it("a .ignore counts without git too", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, ".ignore"), "src/\n");
		expect((await files.searchEntries({ cwd: root, query: "app", limit: 10 })).entries).toEqual([]);
		expect((await files.searchContents({ cwd: root, query: "answer", limit: 10, caseSensitive: false, wholeWord: false, useRegex: false })).matches).toEqual([]);
	});

	it("lists a symlink that points inside the project under its target's kind, without following it", async () => {
		const { root, outside, files } = await fixture();
		await mkdir(join(root, ".git"), { recursive: true });
		await writeFile(join(root, ".git", "config"), "[core]\n");
		await symlink(join(root, "src", "app.ts"), join(root, "app-link.ts"));
		await symlink(join(root, "src"), join(root, "src-link"));
		await symlink(outside, join(root, "outside-link"));
		await symlink(join(outside, "secret.txt"), join(root, "secret-link.txt"));
		await symlink(join(root, ".git", "config"), join(root, "git-link"));
		await symlink(join(root, "nowhere"), join(root, "dangling-link"));
		const all = (await files.searchEntries({ cwd: root, query: "link", limit: 20 })).entries.toSorted((a, b) => a.path.localeCompare(b.path));
		expect(all).toEqual([
			{ path: "app-link.ts", kind: "file" },
			{ path: "src-link", kind: "directory" },
		]);
		expect((await files.searchEntries({ cwd: root, query: "link", limit: 20, kind: "directory" })).entries).toEqual([{ path: "src-link", kind: "directory" }]);
		expect((await files.list({ cwd: root })).entries.map((entry) => entry.path)).not.toContain("src-link/app.ts");
		// Content search reads the target once, where it is, not again through a link.
		const contents = await files.searchContents({ cwd: root, query: "answer", limit: 10, caseSensitive: false, wholeWord: false, useRegex: false });
		expect(contents.matches.map((match) => match.path)).toEqual(["src/app.ts"]);
	});

	it("resolves only the links search keeps: none inside an ignored folder (each is a round trip on a remote environment)", async () => {
		const { root } = await fixture();
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-q"], { cwd: root });
		await writeFile(join(root, ".gitignore"), "node_modules/\n");
		await mkdir(join(root, "node_modules", ".pnpm"), { recursive: true });
		for (let i = 0; i < 20; i++) await symlink(join(root, "src"), join(root, "node_modules", `pkg-${i}`));
		await symlink(join(root, "src", "app.ts"), join(root, "app-link.ts"));
		const resolved: string[] = [];
		const env = new NodeExecutionEnv({ cwd: "/" });
		const counting = new Proxy(env, {
			get: (target, key) => {
				const value = Reflect.get(target, key, target) as unknown;
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (key === "canonicalPath" || key === "fileInfo") resolved.push(String(args[0]));
					return (value as (...rest: unknown[]) => unknown).apply(target, args);
				};
			},
		});
		const files = new WorkspaceFiles({ env: counting, roots: () => [root] });
		opened.push(files);
		expect((await files.searchEntries({ cwd: root, query: "link", limit: 10 })).entries).toEqual([{ path: "app-link.ts", kind: "file" }]);
		expect(resolved.filter((path) => path.includes("node_modules"))).toEqual([]);
		expect(resolved.filter((path) => path.includes("app-link.ts"))).toHaveLength(1);
	});

	it("links do not count toward the 25k-entry cap", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, ".ignore"), "node_modules/\n");
		await mkdir(join(root, "node_modules"), { recursive: true });
		for (let i = 0; i < 25_000; i += 1000) await Promise.all(Array.from({ length: 1000 }, (_, j) => symlink(join(root, "src"), join(root, "node_modules", `pkg-${i + j}`))));
		expect((await files.list({ cwd: root })).truncated).toBe(false);
	});

	it("a project inside a repository gets the repository's ignore rules", async () => {
		const { base, root, files } = await fixture();
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-q"], { cwd: base });
		await writeFile(join(base, ".gitignore"), "*.log\n");
		await writeFile(join(root, "debug.log"), "x");
		await writeFile(join(root, "notes.txt"), "x");
		const found = (await files.searchEntries({ cwd: root, query: "", limit: 50, kind: "file" })).entries.map((entry) => entry.path);
		expect(found).toContain("notes.txt");
		expect(found).not.toContain("debug.log");
	});

	it("searches contents: ranges, whole word, case, regex, and the limit with its truncated flag", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "notes.txt"), "Alpha beta\nalphabet soup\nALPHA again\n");
		const base = { cwd: root, limit: 50, caseSensitive: false, wholeWord: false, useRegex: false };
		const plain = await files.searchContents({ ...base, query: "alpha" });
		expect(plain.matches.map((match) => [match.path, match.lineNumber])).toEqual(expect.arrayContaining([["notes.txt", 1], ["notes.txt", 2], ["notes.txt", 3]]));
		expect(plain.matches.find((match) => match.lineNumber === 1)?.matchRanges).toEqual([{ start: 0, end: 5 }]);
		expect(plain.truncated).toBe(false);
		const whole = await files.searchContents({ ...base, query: "alpha", wholeWord: true });
		expect(whole.matches.map((match) => match.lineNumber).toSorted()).toEqual([1, 3]);
		const cased = await files.searchContents({ ...base, query: "ALPHA", caseSensitive: true });
		expect(cased.matches.map((match) => match.lineNumber)).toEqual([3]);
		const regex = await files.searchContents({ ...base, query: "^alpha\\w+", useRegex: true });
		expect(regex.matches.map((match) => match.lineNumber)).toEqual([2]);
		// The grep cursor advances by file (T3's comment), so truncation shows when more files remain.
		const many = await fixture();
		for (const name of ["m1.txt", "m2.txt", "m3.txt"]) await writeFile(join(many.root, name), "alpha\n".repeat(3));
		const limited = await many.files.searchContents({ ...base, cwd: many.root, query: "alpha", limit: 1 });
		expect(limited.matches).toHaveLength(1);
		expect(limited.truncated).toBe(true);
	});

	// T3 0.1.14 (WorkspaceSearchIndex.ts `searchContents`): at most 100 matching lines a file, and a file past them makes
	// the result `truncated`; the other files are still searched. `truncated` is more than the limit, not the limit.
	it("takes at most 100 matching lines a file and says the result is cut, and exactly the limit is not cut (T3 0.1.14)", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "a-many.txt"), "needle\n".repeat(150));
		await writeFile(join(root, "b-one.txt"), "needle\n");
		const base = { cwd: root, caseSensitive: false, wholeWord: false, useRegex: false, query: "needle" };
		const result = await files.searchContents({ ...base, limit: 500 });
		expect(result.matches.filter((match) => match.path === "a-many.txt")).toHaveLength(100);
		expect(result.matches.filter((match) => match.path === "b-one.txt")).toHaveLength(1);
		expect(result.truncated).toBe(true);
		await writeFile(join(root, "a-many.txt"), "needle\n");
		expect(await files.searchContents({ ...base, limit: 2 })).toMatchObject({ truncated: false });
		expect((await files.searchContents({ ...base, limit: 1 })).truncated).toBe(true);
	});

	// T3 (WorkspaceSearchIndex.ts `searchContentsWithGit`): a line's `\r` is not shown, the line is cut at 512 characters,
	// since 0.1.14 not inside a surrogate pair, and a match that does not fit keeps the line without its range.
	it("shows a line without its CR, cut at 512 characters but not inside an emoji, a match past the cut without its range", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "crlf.txt"), "a needle here\r\nnext\r\n");
		await writeFile(join(root, "long.txt"), `${"x".repeat(511)}😀 needle\n`);
		const result = await files.searchContents({ cwd: root, query: "needle", limit: 10, caseSensitive: false, wholeWord: true, useRegex: false });
		expect(result.matches.find((match) => match.path === "crlf.txt")).toMatchObject({ lineContent: "a needle here", matchRanges: [{ start: 2, end: 8 }] });
		expect(result.matches.find((match) => match.path === "long.txt")).toMatchObject({ lineContent: "x".repeat(511), matchRanges: [] });
	});

	it("an invalid regex falls back and says why", async () => {
		const { root, files } = await fixture();
		await writeFile(join(root, "r.txt"), "a(b\n");
		const result = await files.searchContents({ cwd: root, query: "a(", limit: 5, caseSensitive: true, wholeWord: false, useRegex: true });
		expect(result.regexFallbackError).toEqual(expect.any(String));
		expect(result.matches.length).toBeGreaterThan(0);
	});

	it("sees a file written through writeFile (the index is refreshed)", async () => {
		const { root, files } = await fixture();
		expect((await files.searchEntries({ cwd: root, query: "fresh", limit: 5, kind: "file" })).entries).toEqual([]);
		await files.writeFile({ cwd: root, relativePath: "fresh-file.txt", contents: "findable-needle" });
		expect((await files.searchEntries({ cwd: root, query: "fresh", limit: 5, kind: "file" })).entries).toEqual([{ path: "fresh-file.txt", kind: "file" }]);
		expect((await files.searchContents({ cwd: root, query: "findable-needle", limit: 5, caseSensitive: false, wholeWord: false, useRegex: false })).matches).toHaveLength(1);
	});
});
