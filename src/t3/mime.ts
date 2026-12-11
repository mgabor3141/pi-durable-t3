// One media-type table for the two places that serve a file by its extension: the asset route (`workspace-assets.ts`,
// previews and downloads) and a sent attachment (`attachments.ts`). T3's own extension map, plus the documents and
// archives a file panel downloads, so a saved .docx is named as one rather than as anonymous bytes.
import { basename } from "node:path";

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
	// Images
	".avif": "image/avif", ".gif": "image/gif", ".ico": "image/x-icon", ".jpeg": "image/jpeg", ".jpg": "image/jpeg",
	".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp",
	// Documents a browser opens itself
	".htm": "text/html", ".html": "text/html", ".pdf": "application/pdf", ".xhtml": "application/xhtml+xml",
	// Text
	".css": "text/css", ".csv": "text/csv", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
	".md": "text/markdown", ".txt": "text/plain",
	// Fonts
	".otf": "font/otf", ".ttf": "font/ttf", ".woff": "font/woff", ".woff2": "font/woff2",
	// Audio
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".flac": "audio/flac",
	".aac": "audio/aac", ".m4a": "audio/mp4", ".opus": "audio/ogg", ".aiff": "audio/aiff",
	// Video
	".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/x-m4v", ".ogv": "video/ogg",
	// Office documents and archives, which only ever download
	".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".odt": "application/vnd.oasis.opendocument.text", ".ods": "application/vnd.oasis.opendocument.spreadsheet",
	".odp": "application/vnd.oasis.opendocument.presentation", ".rtf": "application/rtf", ".epub": "application/epub+zip",
	".zip": "application/zip", ".gz": "application/gzip", ".tar": "application/x-tar", ".7z": "application/x-7z-compressed",
};

/** The extension of a path, lowercase and with its dot (`".docx"`); empty when it has none (`".env"` has none). */
export const extensionOf = (path: string): string => {
	const name = basename(path).toLowerCase();
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot);
};

/** The type this host serves a file as, by its extension alone; null when it has none it knows. */
export const mimeTypeOf = (path: string): string | null => MIME_BY_EXTENSION[extensionOf(path)] ?? null;

/** The type a download of this file is served as: its own, or anonymous bytes. */
export const mediaTypeFromPath = (path: string): string => mimeTypeOf(path) ?? "application/octet-stream";
