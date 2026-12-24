// Dictation: T3's voice transcription endpoint forwards T3's framed PCM request to a configured OpenAI-compatible
// transcription endpoint and returns its text; the host is selectable in T3 only when configured.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer } from "ws";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { expect, it, onTestFinished } from "vitest";
import { attachT3, mintPairingCode } from "../src/bridge.ts";
import { decodeSpeechPcmRequestRaw, dictationStatus, transcribeDictation, type DictationConfig } from "../src/t3/dictation.ts";
import { makeThreads } from "./threads-harness.ts";
import { pair, waitListening } from "./ws-rpc.ts";

/** A T3 framed speech request, as `encodeSpeechPcmRequest` builds it. */
function speechRequest(audio: Uint8Array, options: Record<string, unknown>, pcm16: boolean): Uint8Array {
	const metadata = new TextEncoder().encode(JSON.stringify(options));
	const body = new Uint8Array(4 + metadata.byteLength + audio.byteLength);
	new DataView(body.buffer).setUint32(0, metadata.byteLength + (pcm16 ? 0x8000_0000 : 0), true);
	body.set(metadata, 4);
	body.set(audio, 4 + metadata.byteLength);
	return body;
}

const options = {
	speechLanguage: "en",
	speechTranslateToEnglish: false,
	speechCustomWords: [{ term: "claw", aliases: ["Clawd"] }],
	speechHints: ["project name"],
	speechRemoveFillerWords: true,
	speechSilenceFiltering: true,
};

async function upstream(answer: (request: IncomingMessage, body: Buffer, response: ServerResponse) => void) {
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => void chunks.push(chunk));
		request.on("end", () => void answer(request, Buffer.concat(chunks), response));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	if (typeof address !== "object" || address === null) throw new Error("upstream did not bind");
	return `http://127.0.0.1:${address.port}/v1/audio/transcriptions`;
}

/** A fake OpenAI-realtime transcription endpoint: session.update, append (base64 PCM16) and commit. */
async function realtimeUpstream() {
	const server = createServer();
	const wss = new WebSocketServer({ server });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(async () => {
		for (const client of wss.clients) client.terminate();
		await new Promise<void>((resolve) => wss.close(() => resolve()));
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	if (typeof address !== "object" || address === null) throw new Error("realtime upstream did not bind");
	const audio: Buffer[] = [];
	wss.on("connection", (socket) => {
		socket.on("message", (raw) => {
			const message = JSON.parse(raw.toString()) as Record<string, unknown>;
			if (message.type === "session.update") {
				socket.send(JSON.stringify({ type: "session.updated", session: { type: "transcription" } }));
			} else if (message.type === "input_audio_buffer.append" && typeof message.audio === "string") {
				audio.push(Buffer.from(message.audio, "base64"));
				socket.send(JSON.stringify({
					type: "conversation.item.input_audio_transcription.delta",
					item_id: "item_0",
					content_index: 0,
					delta: "hel",
					committed: "hello",
					tentative: " wor",
				}));
			} else if (message.type === "input_audio_buffer.commit") {
				socket.send(JSON.stringify({
					type: "conversation.item.input_audio_transcription.completed",
					item_id: "item_0",
					content_index: 0,
					transcript: "hello world",
				}));
			}
		});
	});
	const address2 = server.address() as { port: number };
	return {
		endpoint: `http://127.0.0.1:${address2.port}/v1/audio/transcriptions`,
		audio,
	};
}

function formField(body: Buffer, name: string): string | undefined {
	const text = body.toString("latin1");
	const match = new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r\\n]+)`, "u").exec(text);
	return match?.[1];
}

it("builds T3's ready status and forwards PCM16 as multipart WAV, model, language, prompt and bearer auth", async () => {
	let seen: { url?: string; headers?: IncomingMessage["headers"]; body?: Buffer } = {};
	const endpoint = await upstream((request, body, response) => {
		seen = { ...(request.url === undefined ? {} : { url: request.url }), headers: request.headers, body };
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ text: "hello from the endpoint" }));
	});
	const config: DictationConfig = { endpoint, apiKey: "test-key", model: "whisper-large-v3", name: "Local Whisper" };
	expect(dictationStatus(config)).toMatchObject({
		supported: true,
		state: "ready",
		modelId: "whisper-large-v3",
		model: "Local Whisper",
		supportsStreaming: true,
		supportsStreamPcm16: true,
		supportsBufferedStreaming: false,
		supportsTranslation: false,
		supportsLanguageDetection: true,
		acceleration: "cpu",
		benchmarkTier: "cpu",
		modelUnloadTimeout: "never",
		gpuDevices: [],
	});
	const pcm = new Uint8Array([0x00, 0x00, 0x00, 0x40]); // 2 PCM16 samples
	const payload = speechRequest(pcm, options, true);
	expect(decodeSpeechPcmRequestRaw(payload).audio).toEqual(pcm);
	expect(await transcribeDictation(config, payload)).toBe("hello from the endpoint");
	expect(seen.url).toBe("/v1/audio/transcriptions");
	expect(seen.headers?.authorization).toBe("Bearer test-key");
	expect(seen.headers?.["content-type"]).toContain("multipart/form-data");
	expect(seen.body?.toString("latin1")).toContain('filename="audio.wav"');
	expect(formField(seen.body!, "model")).toBe("whisper-large-v3");
	expect(formField(seen.body!, "language")).toBe("en");
	expect(formField(seen.body!, "prompt")).toContain("claw");
	expect(formField(seen.body!, "prompt")).toContain("Clawd");
	expect(formField(seen.body!, "prompt")).toContain("project name");
	expect(seen.body?.includes(Buffer.from("RIFF"))).toBe(true);
	expect(seen.body?.includes(Buffer.from("WAVE"))).toBe(true);
});

it("widens Float32 PCM to a 16-bit WAV and rejects a failed upstream answer", async () => {
	let wavSize = 0;
	const endpoint = await upstream((_request, body, response) => {
		const data = Buffer.from(body.toString("latin1"), "latin1");
		const at = data.indexOf(Buffer.from("RIFF"));
		const view = new DataView(data.buffer, data.byteOffset + at, 44);
		wavSize = view.getUint32(40, true);
		response.statusCode = 500;
		response.end("upstream exploded");
	});
	const floats = new Float32Array([0, 0.5, -0.5]);
	const payload = speechRequest(new Uint8Array(floats.buffer), options, false);
	const config: DictationConfig = { endpoint };
	await expect(transcribeDictation(config, payload)).rejects.toThrow("dictation endpoint answered 500");
	expect(wavSize).toBe(floats.length * 2);
});

it("forwards live PCM chunks to the realtime endpoint, exposes partial text, and finishes with the final transcript", { timeout: 60_000 }, async () => {
	const PORT = 4986;
	const upstream = await realtimeUpstream();
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	const t3 = await attachT3(f.harness, {
		models: f.model.models,
		stateDir,
		env: new NodeExecutionEnv({ cwd: f.root }),
		listen: { host: "127.0.0.1", port: PORT },
		dictation: { endpoint: upstream.endpoint, model: "nemotron-3.5-asr-streaming-0.6b" },
	});
	try {
		expect(await waitListening(PORT)).toBe(true);
		const token = await pair(PORT, mintPairingCode(stateDir).code);
		const ticket = (await (await fetch(`http://127.0.0.1:${PORT}/api/auth/websocket-ticket/media`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).json()) as { ticket: string };
		const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws/voice?wsTicket=${encodeURIComponent(ticket.ticket)}`);
		const events: Record<string, unknown>[] = [];
		const waiters: ((event: Record<string, unknown>) => void)[] = [];
		socket.addEventListener("message", (event) => {
			const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
			const waiter = waiters.shift();
			if (waiter !== undefined) waiter(parsed);
			else events.push(parsed);
		});
		const next = () => new Promise<Record<string, unknown>>((resolve, reject) => {
			if (events.length > 0) resolve(events.shift()!);
			else waiters.push(resolve);
			setTimeout(() => reject(new Error("voice event timed out")), 5_000);
		});
		await new Promise<void>((resolve, reject) => {
			socket.addEventListener("open", () => resolve());
			socket.addEventListener("error", () => reject(new Error("voice socket did not open")));
		});
		socket.send(JSON.stringify({ type: "start", options, audioEncoding: "pcm16", partialText: true }));
		expect(await next()).toEqual({ type: "ready" });
		socket.send(new Uint8Array([0, 0, 10, 0]));
		expect(await next()).toMatchObject({ type: "update", revision: 1, text: null });
		await new Promise((resolve) => setTimeout(resolve, 50));
		socket.send(new Uint8Array([0, 0, 20, 0]));
		expect(await next()).toMatchObject({ type: "update", revision: 2, text: { committed: "hello", tentative: " wor" } });
		socket.send(JSON.stringify({ type: "finish" }));
		expect(await next()).toMatchObject({ type: "finished", text: "hello world" });
		expect(Buffer.concat(upstream.audio).byteLength).toBe(8);
		socket.close();
	} finally {
		await t3.close();
	}
});

it("respects partialText:false on the voice socket, acknowledging chunks with null text", { timeout: 60_000 }, async () => {
	const PORT = 4987;
	const upstream = await realtimeUpstream();
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	const t3 = await attachT3(f.harness, {
		models: f.model.models,
		stateDir,
		env: new NodeExecutionEnv({ cwd: f.root }),
		listen: { host: "127.0.0.1", port: PORT },
		dictation: { endpoint: upstream.endpoint },
	});
	try {
		expect(await waitListening(PORT)).toBe(true);
		const token = await pair(PORT, mintPairingCode(stateDir).code);
		const ticket = (await (await fetch(`http://127.0.0.1:${PORT}/api/auth/websocket-ticket/media`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).json()) as { ticket: string };
		const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws/voice?wsTicket=${encodeURIComponent(ticket.ticket)}`);
		const events: Record<string, unknown>[] = [];
		socket.addEventListener("message", (event) => events.push(JSON.parse(String(event.data)) as Record<string, unknown>));
		await new Promise<void>((resolve, reject) => {
			socket.addEventListener("open", () => resolve());
			socket.addEventListener("error", () => reject(new Error("voice socket did not open")));
		});
		socket.send(JSON.stringify({ type: "start", options, audioEncoding: "pcm16", partialText: false }));
		socket.send(new Uint8Array([0, 0, 10, 0]));
		await new Promise((resolve) => setTimeout(resolve, 50));
		socket.send(new Uint8Array([0, 0, 20, 0]));
		await new Promise((resolve) => setTimeout(resolve, 50));
		socket.send(JSON.stringify({ type: "finish" }));
		for (let i = 0; i < 100 && !events.some((event) => event.type === "finished"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(events.map((event) => event.type)).toEqual(["ready", "update", "update", "finished"]);
		expect(events[1]).toMatchObject({ revision: 1, text: null });
		expect(events[2]).toMatchObject({ revision: 2, text: null });
		expect(events[3]).toMatchObject({ text: "hello world" });
		socket.close();
	} finally {
		await t3.close();
	}
});

it("T3 can choose the host as a dictation destination and transcribe through its HTTP API", { timeout: 60_000 }, async () => {
	const PORT = 4985;
	const endpoint = await upstream((_request, _body, response) => {
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ text: "hi from claw" }));
	});
	const f = await makeThreads({ projects: [{ id: "p" }] });
	const stateDir = join(f.root, "t3-state");
	const dictation: DictationConfig = { endpoint, model: "whisper-1" };
	const t3 = await attachT3(f.harness, {
		models: f.model.models,
		stateDir,
		env: new NodeExecutionEnv({ cwd: f.root }),
		listen: { host: "127.0.0.1", port: PORT },
		dictation,
	});
	try {
		expect(await waitListening(PORT)).toBe(true);
		const descriptor = (await (await fetch(`http://127.0.0.1:${PORT}/.well-known/t3/environment`)).json()) as { capabilities: { voiceTranscription?: boolean; voicePcm16?: boolean } };
		expect(descriptor.capabilities.voiceTranscription).toBe(true);
		expect(descriptor.capabilities.voicePcm16).toBe(true);
		const token = await pair(PORT, mintPairingCode(stateDir).code);
		const headers = { authorization: `Bearer ${token}` };
		const status = await fetch(`http://127.0.0.1:${PORT}/api/voice/status`, { headers });
		expect(status.status).toBe(200);
		expect(await status.json()).toMatchObject({ supported: true, state: "ready", modelId: "whisper-1" });
		const models = await fetch(`http://127.0.0.1:${PORT}/api/voice/models`, { headers });
		expect(models.status).toBe(200);
		expect(await models.json()).toEqual({ models: [] });
		const payload = speechRequest(new Uint8Array([0, 0, 0, 0]), options, true);
		const transcribed = await fetch(`http://127.0.0.1:${PORT}/api/voice/transcribe`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/octet-stream" },
			body: payload,
		});
		expect(transcribed.status).toBe(200);
		expect(await transcribed.json()).toEqual({ text: "hi from claw" });

		// T3's live speech socket: media ticket, start options, PCM16 chunks, update acks, finish -> finished text.
		const ticketResponse = await fetch(`http://127.0.0.1:${PORT}/api/auth/websocket-ticket/media`, { method: "POST", headers });
		expect(ticketResponse.status).toBe(200);
		const { ticket } = (await ticketResponse.json()) as { ticket: string };
		const events: Record<string, unknown>[] = [];
		const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws/voice?wsTicket=${encodeURIComponent(ticket)}`);
		const finished = new Promise<void>((resolve, reject) => {
			socket.addEventListener("message", (event) => {
				const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
				events.push(parsed);
				if (parsed.type === "finished" || parsed.type === "error") resolve();
			});
			socket.addEventListener("error", () => reject(new Error("voice socket failed")));
			socket.addEventListener("close", () => resolve());
		});
		await new Promise<void>((resolve, reject) => {
			socket.addEventListener("open", () => resolve());
			socket.addEventListener("error", () => reject(new Error("voice socket did not open")));
		});
		socket.send(JSON.stringify({ type: "start", options, audioEncoding: "pcm16", partialText: true }));
		socket.send(new Uint8Array([0, 0, 0, 64]));
		socket.send(new Uint8Array([0, 0, 0, 64]));
		socket.send(JSON.stringify({ type: "finish" }));
		await finished;
		expect(events.map((event) => event.type)).toEqual(["ready", "update", "update", "finished"]);
		expect(events[1]).toMatchObject({ revision: 1, text: null });
		expect(events[2]).toMatchObject({ revision: 2, text: null });
		expect(events[3]).toMatchObject({ text: "hi from claw" });
		socket.close();
	} finally {
		await t3.close();
	}
});
