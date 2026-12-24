// T3's live speech transcription socket (`GET /ws/voice`): accept a stream command, acknowledge PCM chunks, then
// transcribe the accumulated recording through the configured OpenAI-compatible endpoint on `finish`.
import {
	SPEECH_STREAM_MAX_CHUNK_BYTES,
	SpeechStreamCommand,
	type SpeechAudioEncoding,
	type SpeechStreamEvent,
	type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import { transcribeAudio, type DictationConfig } from "./dictation.ts";

const decodeCommand = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechStreamCommand));
const MAX_AUDIO_BYTES = 1024 * 1024 * 1024;

type StreamState = {
	readonly encoding: SpeechAudioEncoding;
	readonly options: SpeechTranscriptionOptions;
	readonly chunks: Uint8Array[];
	size: number;
	revision: number;
};

/** One socket owns one stream. Audio is accumulated in arrival order; finish sends the transcription. */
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
						state = { encoding: command.audioEncoding, options: command.options, chunks: [], size: 0, revision: 0 };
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
					const text = yield* Effect.tryPromise({
						try: () => transcribeAudio(config, audio, current.encoding, current.options),
						catch: (error) => error,
					});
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
				state.revision += 1;
				yield* send({ type: "update", revision: state.revision, text: null });
			}).pipe(
				Effect.catch((cause) =>
					Effect.sync(() => console.error("live transcription operation failed", cause)).pipe(
						Effect.andThen(fail("Live transcription failed. Please try recording again.")),
					),
				),
			);

		yield* Effect.forever(reader.pull.pipe(Effect.flatMap((frames) => Effect.forEach(frames, receive, { discard: true }))));
	});
}
