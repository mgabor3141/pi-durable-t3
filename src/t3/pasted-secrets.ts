// T3 0.1.17's composer-pasted secrets (`secrets.storePasted`): each key is written to an owner-only file under
// `<dir>/<32 hex>`, whose path the composer puts in the message so the agent reads it inside commands, not in chat.
import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

/** Write `value` to a new file in `dir` (created if missing), mode 0600; answers the absolute path in `env`. */
export async function savePastedSecret(env: ExecutionEnv, dir: string, value: string, context: Context): Promise<string> {
	const made = await env.createDir(dir, { recursive: true }, context);
	if (!made.ok) throw new Error(`could not create ${dir}: ${made.error.message}`);
	const file = `${dir.replace(/\/+$/u, "")}/${randomUUID().replace(/-/gu, "")}`;
	const written = await env.writeFile(file, value, context);
	if (!written.ok) throw new Error(`could not write ${file}: ${written.error.message}`);
	// Owner-only, as T3 writes it: `ExecutionEnv` has no mode argument, so chmod through the environment's shell.
	const chmod = await env.exec(["chmod", "600", file], undefined, context);
	if (!chmod.ok) throw new Error(`could not secure ${file}: ${chmod.error.message}`);
	if (chmod.value.exitCode !== 0) throw new Error(`could not secure ${file}: chmod exited with code ${chmod.value.exitCode}`);
	return file;
}
