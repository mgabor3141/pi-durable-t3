// Dictation (T3's voice transcription endpoint): forward the microphone recording to a configured OpenAI-compatible
// audio transcription endpoint. T3 sends framed PCM (a JSON options header, then 16 kHz mono samples); we turn it into
// a WAV file and POST multipart form-data, returning the endpoint's text.
import { SPEECH_MAX_OPTIONS_BYTES, SpeechTranscriptionOptions, type EnvironmentSpeechModels, type EnvironmentSpeechStatus } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const PCM16_FLAG = 0x8000_0000;
const decodeOptions = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechTranscriptionOptions));
const textDecoder = new TextDecoder();

/** Split T3's framed PCM request: a four-byte JSON length (its top bit marks 16-bit PCM), UTF-8 options, then samples. */
export function decodeSpeechPcmRequestRaw(body: Uint8Array): { audio: Uint8Array; encoding: "float32" | "pcm16"; options: SpeechTranscriptionOptions } {
	if (body.byteLength < 4) throw new Error("Missing speech options.");
	const header = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
	const pcm16 = header >= PCM16_FLAG;
	const length = pcm16 ? header - PCM16_FLAG : header;
	if (length > SPEECH_MAX_OPTIONS_BYTES || 4 + length >= body.byteLength) throw new Error("Invalid speech options length.");
	const options = decodeOptions(textDecoder.decode(body.subarray(4, 4 + length)));
	const audio = body.subarray(4 + length);
	if (pcm16 && audio.byteLength % 2 !== 0) throw new Error("Invalid 16-bit PCM audio length.");
	return { audio, encoding: pcm16 ? "pcm16" : "float32", options };
}

import type { DictationConfig } from "../dictation-config.ts";
export type { DictationConfig };

/** The model id T3 sees for this host. */
export function dictationModelId(config: DictationConfig): string {
	return config.model?.trim() || "whisper-1";
}

/** T3's `/api/voice/status` answer: a ready endpoint, without local model downloads or streaming. */
export function dictationStatus(config: DictationConfig): EnvironmentSpeechStatus {
	const modelId = dictationModelId(config);
	return {
		supported: true,
		state: "ready",
		modelId,
		model: config.name?.trim() || modelId,
		size: 0,
		supportsStreaming: true,
		supportsStreamPcm16: true,
		supportsBufferedStreaming: false,
		supportsTranslation: false,
		supportsLanguageDetection: true,
		acceleration: "cpu",
		benchmarkTier: "cpu",
		modelUnloadTimeout: "never",
		gpuDevices: [],
	};
}

/** T3's `/api/voice/models` answer: the endpoint has no downloadable local models. */
export function dictationModels(_config: DictationConfig): EnvironmentSpeechModels {
	return { models: [] };
}

function float32ToPcm16(audio: Uint8Array): Uint8Array {
	if (audio.byteLength % 4 !== 0) throw new Error("Invalid Float32 PCM audio length.");
	const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
	const samples = audio.byteLength / 4;
	const out = new Uint8Array(samples * 2);
	const outView = new DataView(out.buffer);
	for (let index = 0; index < samples; index++) {
		const sample = Math.max(-1, Math.min(1, view.getFloat32(index * 4, true)));
		outView.setInt16(index * 2, Math.round(sample * 32767), true);
	}
	return out;
}

/** PCM16 bytes for audio in either format T3's speech requests carry. */
export function pcm16Of(audio: Uint8Array, encoding: "float32" | "pcm16"): Uint8Array {
	return encoding === "pcm16" ? audio : float32ToPcm16(audio);
}

function wavFile(audio: Uint8Array, encoding: "float32" | "pcm16"): Uint8Array {
	const pcm = pcm16Of(audio, encoding);
	if (pcm.byteLength % 2 !== 0) throw new Error("Invalid 16-bit PCM audio length.");
	const out = new Uint8Array(44 + pcm.byteLength);
	const view = new DataView(out.buffer);
	out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
	view.setUint32(4, 36 + pcm.byteLength, true);
	out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
	out.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt_
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, 16_000, true); // 16 kHz
	view.setUint32(28, 32_000, true); // byte rate
	view.setUint16(32, 2, true); // block align
	view.setUint16(34, 16, true); // bits per sample
	out.set([0x64, 0x61, 0x74, 0x61], 36); // data
	view.setUint32(40, pcm.byteLength, true);
	out.set(pcm, 44);
	return out;
}

function promptOf(options: SpeechTranscriptionOptions): string | undefined {
	const terms = [
		...options.speechCustomWords.flatMap(({ term, aliases }) => [term, ...aliases]),
		...(options.speechHints ?? []),
	]
		.map((term) => term.trim())
		.filter((term) => term !== "");
	const unique = [...new Set(terms)];
	return unique.length === 0 ? undefined : unique.join(", ").slice(0, 2_000);
}

/** Forward raw PCM (float32 bytes or 16-bit little-endian samples) to the configured endpoint. */
export async function transcribeAudio(
	config: DictationConfig,
	audio: Uint8Array,
	encoding: "float32" | "pcm16",
	options: SpeechTranscriptionOptions,
	timeoutMs = 120_000,
): Promise<string> {
	const form = new FormData();
	form.set("file", new Blob([wavFile(audio, encoding)], { type: "audio/wav" }), "audio.wav");
	form.set("model", dictationModelId(config));
	if (options.speechLanguage !== "auto") form.set("language", options.speechLanguage);
	const prompt = promptOf(options);
	if (prompt !== undefined) form.set("prompt", prompt);
	const headers: Record<string, string> = {};
	if (config.apiKey !== undefined && config.apiKey.trim() !== "") headers.authorization = `Bearer ${config.apiKey.trim()}`;
	const response = await fetch(config.endpoint, {
		method: "POST",
		headers,
		body: form,
		redirect: "error",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) {
		const detail = (await response.text().catch(() => "")).slice(0, 300);
		throw new Error(`dictation endpoint answered ${response.status}${detail === "" ? "" : `: ${detail}`}`);
	}
	const parsed: unknown = await response.json();
	const text = typeof parsed === "object" && parsed !== null ? (parsed as { text?: unknown }).text : undefined;
	if (typeof text !== "string") throw new Error("dictation endpoint returned no text");
	return text;
}

/** Forward one T3 framed PCM request to the configured endpoint; resolves with the transcription text. */
export async function transcribeDictation(config: DictationConfig, payload: Uint8Array, timeoutMs = 130_000): Promise<string> {
	const { audio, encoding, options } = decodeSpeechPcmRequestRaw(payload);
	return transcribeAudio(config, audio, encoding, options, timeoutMs);
}
