// T3's live speech transcription socket (`GET /ws/voice`): accept a stream command, forward PCM chunks live to a
// configured OpenAI-realtime-compatible transcription endpoint for partial text, and fall back to the batch endpoint
// when streaming is unavailable or fails.
import {
	SPEECH_STREAM_MAX_CHUNK_BYTES,
	SpeechStreamCommand,
	type SpeechAudioEncoding,
	type SpeechStreamEvent,
	type SpeechStreamText,
	type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import { pcm16Of, transcribeAudio, type DictationConfig } from "./dictation.ts";

const decodeCommand = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechStreamCommand));
const MAX_AUDIO_BYTES = 1024 * 1024 * 1024;
const REALTIME_TIMEOUT_MS = 120_000;

/** Derive the OpenAI-realtime transcription socket URL from a configured `/v1/audio/transcriptions` endpoint. */
export function realtimeStreamUrl(endpoint: string): string | undefined {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return undefined;
	}
	const path = url.pathname.replace(/\/+$/u, "");
	const suffix = "/v1/audio/transcriptions";
	if (!path.endsWith(suffix)) return undefined;
	url.pathname = `${path.slice(0, -suffix.length)}/v1/realtime`;
	url.search = "";
	url.searchParams.set("intent", "transcription");
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

type UpstreamState = {
	readonly socket: WebSocket;
	readonly pending: string[];
	opened: boolean;
	failed: boolean;
	latest: SpeechStreamText;
	finish?: { resolve(text: string | null): void };
	finishTimer?: NodeJS.Timeout;
};

class RealtimeTranscription {
	readonly #url: string;
	readonly #language: string;
	readonly #model: string;
	#state: UpstreamState | undefined;

	constructor(url: string, language: string, model: string) {
		this.#url = url;
		this.#language = language;
		this.#model = model;
		try {
			this.#connect();
		} catch {
			this.#state = undefined;
		}
	}

	get available(): boolean {
		return this.#state !== undefined && !this.#state.failed;
	}

	get text(): SpeechStreamText {
		return this.#state?.latest ?? { committed: "", tentative: "" };
	}

	#connect(): void {
		const socket = new WebSocket(this.#url);
		const pending: string[] = [];
		const latest: SpeechStreamText = { committed: "", tentative: "" };
		const state: UpstreamState = { socket, pending, opened: false, failed: false, latest };
		this.#state = state;
		socket.addEventListener("open", () => {
			state.opened = true;
			this.#send(state, {
				type: "session.update",
				session: {
					type: "transcription",
					audio: {
						input: {
							format: { type: "audio/pcm", rate: 16_000 },
							transcription: { model: this.#model, language: this.#language },
						},
					},
				},
			});
			for (const audio of pending.splice(0)) this.#send(state, { type: "input_audio_buffer.append", audio });
		});
		socket.addEventListener("message", (event) => this.#message(state, event.data));
		socket.addEventListener("error", () => this.#fail(state));
		socket.addEventListener("close", () => {
			if (!state.finish) this.#fail(state);
			else {
				state.failed = true;
				clearTimeout(state.finishTimer);
				state.finish?.resolve(null);
				state.finish = undefined;
			}
		});
	}

	#send(state: UpstreamState, value: unknown): void {
		try {
			state.socket.send(JSON.stringify(value));
		} catch {
			this.#fail(state);
		}
	}

	#fail(state: UpstreamState): void {
		if (state.failed) return;
		state.failed = true;
		clearTimeout(state.finishTimer);
		state.finish?.resolve(null);
		state.finish = undefined;
		try {
			state.socket.close();
		} catch {
			// A socket that already failed has nothing to close.
		}
	}

	#message(state: UpstreamState, data: unknown): void {
		if (state.failed || typeof data !== "string") return;
		let value: unknown;
		try {
			value = JSON.parse(data);
		} catch {
			return;
		}
		if (typeof value !== "object" || value === null) return;
		const event = value as Record<string, unknown>;
		switch (event.type) {
			case "conversation.item.input_audio_transcription.delta": {
				const committed = typeof event.committed === "string" ? event.committed : state.latest.committed;
				const tentative = typeof event.tentative === "string" ? event.tentative : "";
				state.latest = { committed, tentative };
				break;
			}
			case "conversation.item.input_audio_transcription.completed": {
				const text = typeof event.transcript === "string" ? event.transcript : state.latest.committed;
				clearTimeout(state.finishTimer);
				state.finish?.resolve(text);
				state.finish = undefined;
				break;
			}
			case "error":
				this.#fail(state);
				break;
		}
	}

	append(audio: Uint8Array): void {
		const state = this.#state;
		if (state === undefined || state.failed) return;
		const value = { type: "input_audio_buffer.append", audio: Buffer.from(audio).toString("base64") };
		if (state.opened) this.#send(state, value);
		else state.pending.push(value.audio);
	}

	/** Commit the recording and resolve with the final transcript; null means streaming failed. */
	async finish(): Promise<string | null> {
		const state = this.#state;
		if (state === undefined || state.failed || !state.opened) return null;
		return await new Promise<string | null>((resolve) => {
			const timer = setTimeout(() => {
				state.finish = undefined;
				resolve(null);
			}, REALTIME_TIMEOUT_MS);
			state.finishTimer = timer;
			state.finish = {
				resolve: (text) => {
					clearTimeout(timer);
					resolve(text);
				},
			};
			this.#send(state, { type: "input_audio_buffer.commit" });
		});
	}

	close(): void {
		const state = this.#state;
		if (state === undefined) return;
		state.failed = true;
		clearTimeout(state.finishTimer);
		state.finish = undefined;
		try {
			state.socket.close();
		} catch {
			// Already closed.
		}
	}
}

type StreamState = {
	readonly encoding: SpeechAudioEncoding;
	readonly options: SpeechTranscriptionOptions;
	readonly partialText: boolean;
	readonly chunks: Uint8Array[];
	size: number;
	revision: number;
	readonly realtime?: RealtimeTranscription;
};

/** One socket owns one stream. Audio is forwarded live for partial text; finish sends the final transcript. */
export function runDictationSocket(socket: Socket.Socket, config: DictationConfig): Effect.Effect<void, Socket.SocketError, Scope.Scope> {
	return Effect.gen(function* () {
		const writer = yield* socket.writer;
		const reader = yield* socket.reader;
		const send = (event: SpeechStreamEvent) => writer.write(JSON.stringify(event));
		let state: StreamState | undefined;
		let ended = false;

		const fail = (message: string) =>
			Effect.gen(function* () {
				if (ended) return;
				ended = true;
				yield* send({ type: "error", message });
				yield* writer.write(new Socket.CloseEvent(1008, "Speech stream ended"));
			});

		const receive = (data: string | Uint8Array) =>
			Effect.gen(function* () {
				if (ended) return;
				if (typeof data === "string") {
					const command = decodeCommand(data);
					if (command.type === "start") {
						if (state !== undefined) return yield* fail("Speech stream already started.");
						const url = realtimeStreamUrl(config.endpoint);
						const realtime = url === undefined ? undefined : new RealtimeTranscription(url, command.options.speechLanguage, config.model?.trim() || "whisper-1");
						state = { encoding: command.audioEncoding, options: command.options, partialText: command.partialText, chunks: [], size: 0, revision: 0, ...(realtime === undefined ? {} : { realtime }) };
						yield* send({ type: "ready" });
						return;
					}
					if (state === undefined) return yield* fail("Start speech transcription before finishing.");
					const current = state;
					state = undefined;
					const audio = new Uint8Array(current.size);
					let offset = 0;
					for (const chunk of current.chunks) {
						audio.set(chunk, offset);
						offset += chunk.byteLength;
					}
					const realtime = current.realtime;
					let text: string | null = realtime?.available === true ? yield* Effect.promise(() => realtime.finish()) : null;
					realtime?.close();
					if (text === null) {
						text = yield* Effect.tryPromise({
							try: () => transcribeAudio(config, audio, current.encoding, current.options),
							catch: (error) => error,
						});
					}
					ended = true;
					yield* send({ type: "finished", text });
					yield* writer.write(new Socket.CloseEvent(1000));
					return;
				}
				if (data.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES) return yield* fail("Speech audio chunk is too large.");
				if (state === undefined) return yield* fail("Start speech transcription before sending audio.");
				if (state.size + data.byteLength > MAX_AUDIO_BYTES) return yield* fail("Speech recording is too large.");
				state.chunks.push(data.slice());
				state.size += data.byteLength;
				state.realtime?.append(pcm16Of(data, state.encoding));
				state.revision += 1;
				const current = state.realtime?.available === true ? state.realtime.text : undefined;
				const partial = state.partialText && current !== undefined && (current.committed !== "" || current.tentative !== "") ? current : null;
				yield* send({ type: "update", revision: state.revision, text: partial });
			}).pipe(
				Effect.catch((cause) =>
					Effect.sync(() => console.error("live transcription operation failed", cause)).pipe(
						Effect.andThen(fail("Live transcription failed. Please try recording again.")),
					),
				),
			);

		yield* Effect.forever(reader.pull.pipe(Effect.flatMap((frames) => Effect.forEach(frames, receive, { discard: true })))).pipe(
			Effect.ensuring(Effect.sync(() => state?.realtime?.close())),
		);
	});
}
