// THIRD_PARTY_LICENSES names every npm package `dist/bridge.js` bundles, with its license text (build/bundled-licenses.sh),
// and the build fails for a bundled package that ships no license file.
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const script = new URL("../build/bundled-licenses.sh", import.meta.url).pathname;
let root: string | undefined;

afterEach(async () => {
	if (root !== undefined) await rm(root, { recursive: true, force: true });
	root = undefined;
});

/** A checkout-shaped directory: the script in `build/`, packages in pnpm's layout, and a bundle naming `regions`. */
async function fixture(packages: { dir: string; name: string; version: string; license?: [string, string] }[], regions: string[]) {
	root = await mkdtemp(join(tmpdir(), "pi-durable-t3-licenses-"));
	await mkdir(join(root, "build"));
	await copyFile(script, join(root, "build", "bundled-licenses.sh"));
	for (const pkg of packages) {
		const dir = join(root, "node_modules", ".pnpm", pkg.dir, "node_modules", pkg.name);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "package.json"), JSON.stringify({ name: pkg.name, version: pkg.version }));
		if (pkg.license !== undefined) await writeFile(join(dir, pkg.license[0]), pkg.license[1]);
	}
	await writeFile(join(root, "bundle.js"), `${regions.map((region) => `//#region ${region}\nexport {};\n//#endregion`).join("\n")}\n`);
	const run = spawnSync("bash", [join(root, "build", "bundled-licenses.sh"), join(root, "bundle.js")], { encoding: "utf8" });
	return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

it("lists each bundled package once, scoped ones too, with its version and license text; T3's own code is not npm's", async () => {
	const run = await fixture(
		[
			{ dir: "unified@11.0.5", name: "unified", version: "11.0.5", license: ["license", "(The MIT License)\n\nCopyright (c) 2015 Titus Wormer"] },
			{ dir: "@types+x@1.0.0_peer@2.0.0", name: "@types/x", version: "1.0.0", license: ["LICENSE", "MIT License\n\nCopyright (c) Microsoft"] },
		],
		[
			"../node_modules/.pnpm/unified@11.0.5/node_modules/unified/lib/index.js",
			"../node_modules/.pnpm/unified@11.0.5/node_modules/unified/index.js",
			"../node_modules/.pnpm/@types+x@1.0.0_peer@2.0.0/node_modules/@types/x/index.js",
			"../vendor/contracts/src/rpc.ts",
			"../src/bridge.ts",
		],
	);
	expect(run.stderr).toBe("");
	expect(run.status).toBe(0);
	expect(run.stdout).toBe(
		"It also bundles these npm packages, each under its own license:\n" +
			"\n--- @types/x 1.0.0 ---\n\nMIT License\n\nCopyright (c) Microsoft\n" +
			"\n--- unified 11.0.5 ---\n\n(The MIT License)\n\nCopyright (c) 2015 Titus Wormer\n",
	);
});

it("says nothing when no npm package is bundled", async () => {
	const run = await fixture([], ["../src/bridge.ts"]);
	expect(run.status).toBe(0);
	expect(run.stdout).toBe("");
});

it("fails for a bundled package without a license file, and for a module outside pnpm's layout", async () => {
	const missing = await fixture([{ dir: "bail@2.0.2", name: "bail", version: "2.0.2" }], ["../node_modules/.pnpm/bail@2.0.2/node_modules/bail/index.js"]);
	expect(missing.status).toBe(1);
	expect(missing.stderr).toContain("bundles bail, which has no license file");
	await rm(root!, { recursive: true, force: true });
	const stray = await fixture([], ["../node_modules/bail/index.js"]);
	expect(stray.status).toBe(1);
	expect(stray.stderr).toContain("bundles a module outside pnpm's layout: //#region ../node_modules/bail/index.js");
});
