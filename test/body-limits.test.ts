// How much of a request's body the host reads, on the routes anyone can reach: an API route reads at most T3's 1 MiB
// (`http.ts`, `layerApiBodyLimit`), the upload route checks its signed URL before it reads and reads no more than the URL
// claims (T3's `layerAttachmentUploadRoute`), and `/tree`'s page posts at most its own small limit. Each request here
// sends more than its route takes and never ends its body: a host that reads it all waits for the end forever.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launch, type Launched, pairCode, t3Dir } from "./host-process-harness.ts";
import { connectWs, exitValue, pair, waitListening } from "./ws-rpc.ts";

const PORT = 4770;
const MIB = 1024 * 1024;

let root: string;
let host: Launched | undefined;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-durable-t3-body-"));
	await mkdir(join(root, "agent"), { recursive: true });
	await mkdir(t3Dir(root), { recursive: true });
	await writeFile(join(root, "config.toml"), `listen = "127.0.0.1:${PORT}"\n`, "utf8");
	host = launch(root, PORT, {}, join(root, "agent"));
	if (!(await waitListening(PORT))) throw new Error(`host did not bind ${PORT}: ${host.out().slice(-2000)}`);
}, 30_000);

afterAll(async () => {
	host?.child.kill("SIGKILL");
	await host?.exited;
	await rm(root, { recursive: true, force: true });
}, 30_000);

/** POST `bytes` and keep the body open: the answer, "reset" when the host drops the connection, or "waiting" when it
 * has done neither after three seconds. */
function postOpen(path: string, bytes: number, headers: Record<string, string> = {}): Promise<{ status: number; text: string } | "reset" | "waiting"> {
	return new Promise((resolve) => {
		const req = request({ host: "127.0.0.1", port: PORT, path, method: "POST", headers: { "content-type": "application/json", ...headers } });
		const timer = setTimeout(() => {
			resolve("waiting");
			req.destroy();
		}, 3_000);
		req.on("response", (response) => {
			let text = "";
			response.on("data", (chunk: Buffer) => (text += chunk.toString()));
			response.on("end", () => {
				clearTimeout(timer);
				resolve({ status: response.statusCode ?? 0, text });
				req.destroy();
			});
		});
		req.on("error", () => {
			clearTimeout(timer);
			resolve("reset");
		});
		req.write(Buffer.alloc(bytes, " "));
	});
}

it("an API route stops reading a body past 1 MiB", async () => {
	expect(await postOpen("/oauth/mcp/register", 2 * MIB)).not.toBe("waiting");
});

it("the upload route checks its URL before the body, and reads no more than the URL claims", async () => {
	expect(await postOpen("/api/attachments/upload/not-a-token", 64 * 1024)).toEqual({ status: 400, text: "Invalid upload URL." });
	const ws = await connectWs(PORT, await pair(PORT, pairCode(root)));
	try {
		const mint = async () => (exitValue(await ws.call("attachments.createUploadUrl", { type: "file", name: "a.txt", mimeType: "text/plain", sizeBytes: 100 }), "mint upload") as { relativeUrl: string }).relativeUrl;
		// T3's words for a declared size that is not the claimed one.
		expect(await postOpen(await mint(), 2 * MIB, { "content-length": String(2 * MIB) })).toEqual({ status: 400, text: "Content-Length must match the upload size." });
		const chunked = await postOpen(await mint(), 2 * MIB);
		expect(chunked).toMatchObject({ status: 400, text: expect.stringMatching(/^Body was \d+ bytes, expected 100\.$/) });
		const received = Number(/Body was (\d+)/.exec((chunked as { text: string }).text)?.[1]);
		expect(received).toBeGreaterThan(100);
		expect(received).toBeLessThan(MIB);
		// An upload is as large as its URL claims, not as an API body may be: a 3 MiB file is stored.
		const large = (exitValue(await ws.call("attachments.createUploadUrl", { type: "file", name: "big.bin", mimeType: "application/octet-stream", sizeBytes: 3 * MIB }), "mint upload") as { relativeUrl: string }).relativeUrl;
		const stored = await fetch(`http://127.0.0.1:${PORT}${large}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: Buffer.alloc(3 * MIB, "a") });
		expect(stored.status, await stored.text()).toBe(204);
	} finally {
		ws.close();
	}
});

it("/tree's page posts no more than its limit", async () => {
	// Past the limit the host stops reading and drops the request, as an API route does past its own.
	expect(await postOpen("/api/thread-nav", 64 * 1024)).not.toBe("waiting");
});
