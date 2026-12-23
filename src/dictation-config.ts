// The public configuration for T3 dictation: an OpenAI-compatible audio transcription endpoint to forward to.
export interface DictationConfig {
	/** Absolute http(s) URL of an OpenAI-compatible `POST /v1/audio/transcriptions` endpoint. */
	readonly endpoint: string;
	/** Sent as `Authorization: Bearer <key>` when given. */
	readonly apiKey?: string;
	/** The multipart `model` field; default `whisper-1`. */
	readonly model?: string;
	/** The model name T3 shows; default the model id. */
	readonly name?: string;
}
