// T3 0.1.17's composer-pasted secrets (`pasted-secrets.ts`): a key lands in an owner-only file whose path names the
// `secrets/files/<32 hex>` shape T3's composer recognizes, so the agent reads it inside commands and not in chat.
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, it } from "vitest";
import { savePastedSecret } from "../src/t3/pasted-secrets.ts";

const dirs: string[] = [];
afterEach(async () => void (await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))));

describe("savePastedSecret", () => {
	it("writes the value to a new owner-only file under secrets/files/<32 hex>", async () => {
		const root = await mkdtemp(join(tmpdir(), "pdt-pasted-"));
		dirs.push(root);
		const env = new NodeExecutionEnv({ cwd: root });
		const dir = join(root, "secrets", "files");
		const file = await savePastedSecret(env, dir, "sk-test-value", ctx);
		expect(file).toMatch(/\/secrets\/files\/[0-9a-f]{32}$/u);
		expect(file.startsWith(dir)).toBe(true);
		expect(await env.readTextFile(file, ctx)).toEqual({ ok: true, value: "sk-test-value" });
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		const second = await savePastedSecret(env, dir, "another-value", ctx);
		expect(second).not.toBe(file);
	});
});
