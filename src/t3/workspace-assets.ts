// T3's workspace asset URLs: `assets.createUrl` for a file the file panel or a markdown preview wants to show, and the
// `/api/assets/*` route that serves it. T3 mints an HMAC-signed URL for a workspace file (or an absolute media file),
// and its iframe/`<img>` loads that URL without a bearer. This host keeps that shape, but every read goes through the
// caller's ExecutionEnv: the environment is the boundary, exactly as it is for `projects.readFile`.
//
// A tool row's image (`tool-output-image`: the thread, the row and the image's index) is served from the transcript,
// where the tool result holds it, through `toolImage`; its claims name the image, not a file.
//
// HTML/PDF assets carry their containing folder in the claims, so relative `<link>`, `<script>`, font and image URLs
// resolve under the same signed token. Images are exact-file claims. Only the extensions T3 previews are served; a
// text file goes through `projects.readFile` instead.
//
// A download is not a preview: the file panel saves a file it cannot show (a .docx, an archive) through the same URL,
// minted from a `media-file` whose `disposition: "attachment"` (T3 0.1.14). That claim carries `download`, the route
// answers `content-disposition: attachment`, and an extension the browser has no type for is served as bytes.
import { AssetPreviewTypeValidationError, AssetWorkspaceAssetInspectionError, AssetWorkspaceAssetNotFoundError, AssetWorkspaceContextNotFoundError, AssetWorkspaceContextResolutionError, AssetWorkspacePathValidationError, type AssetCreateUrlResult, type AssetResource } from "@t3tools/contracts";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ASSET_ROUTE_PREFIX, type Signer } from "./attachments.ts";
import { expandEnvHome } from "./browse.ts";

/** T3's asset URL lifetime (`ASSET_TOKEN_TTL_MS`). The client re-mints before this expires. */
const ASSET_TOKEN_TTL_MS = 60 * 60 * 1000;
/** A preview is a document, not a file-transfer protocol; this bounds one read well above a normal page or image. */
const MAX_ASSET_BYTES = 64 * 1024 * 1024;

const WORKSPACE_IMAGE_EXTENSIONS = new Set([".avif", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".svg", ".webp"]);
const WORKSPACE_BROWSER_EXTENSIONS = new Set([".htm", ".html", ".pdf"]);
/** What an HTML preview may load beside it (T3's `PREVIEW_ASSET_EXTENSIONS`): since 0.1.11 its audio and video too. */
const SUBASSET_EXTENSIONS = new Set([
	...WORKSPACE_IMAGE_EXTENSIONS,
	...WORKSPACE_BROWSER_EXTENSIONS,
	".m4v", ".mp4", ".ogv", ".webm", ".aac", ".flac", ".m4a", ".mp3", ".oga", ".ogg", ".opus", ".wav",
	".css", ".js", ".mjs", ".otf", ".ttf", ".woff", ".woff2",
]);
const MEDIA_EXTENSIONS = new Set([...WORKSPACE_IMAGE_EXTENSIONS, ...WORKSPACE_BROWSER_EXTENSIONS, ".mp3", ".wav", ".ogg", ".oga", ".flac", ".aac", ".m4a", ".opus", ".aiff", ".mp4", ".webm", ".mov", ".m4v", ".ogv"]);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
	".avif": "image/avif", ".gif": "image/gif", ".ico": "image/x-icon", ".jpeg": "image/jpeg", ".jpg": "image/jpeg",
	".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp", ".htm": "text/html", ".html": "text/html",
	".pdf": "application/pdf", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
	".otf": "font/otf", ".ttf": "font/ttf", ".woff": "font/woff", ".woff2": "font/woff2",
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".flac": "audio/flac",
	".aac": "audio/aac", ".m4a": "audio/mp4", ".opus": "audio/ogg", ".aiff": "audio/aiff",
	".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/x-m4v", ".ogv": "video/ogg",
};

const extensionOf = (path: string): string => {
	const name = basename(path).toLowerCase();
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot);
};
const mimeTypeOf = (path: string): string | null => MIME_BY_EXTENSION[extensionOf(path)] ?? null;
/** A file a preview URL may be minted for: an image, an HTML page or a PDF. */
const isEntryPath = (path: string): boolean => WORKSPACE_IMAGE_EXTENSIONS.has(extensionOf(path)) || WORKSPACE_BROWSER_EXTENSIONS.has(extensionOf(path));
/** T3's `isPreviewDependencyPath`: no hidden segment (nor `.` or `..`), and a type an HTML preview may load. */
const isDependencyPath = (path: string): boolean =>
	path.length > 0 && !path.includes("\0") && !path.split(/[\\/]/).some((segment) => segment === "" || segment.startsWith(".")) && SUBASSET_EXTENSIONS.has(extensionOf(path));

type Claims =
	// `entryFileName` (T3 0.1.13): the page that was opened; absent on a URL minted before it.
	| { readonly version: 1; readonly kind: "workspace-file"; readonly workspaceRoot: string; readonly baseRelativePath: string; readonly entryFileName?: string; readonly expiresAt: number }
	| { readonly version: 1; readonly kind: "workspace-file-exact"; readonly workspaceRoot: string; readonly relativePath: string; readonly expiresAt: number }
	| { readonly version: 1; readonly kind: "media-file-exact"; readonly filePath: string; readonly expiresAt: number; /** Minted to save the file, not to show it (T3's `disposition: "attachment"`). */ readonly download?: true }
	| { readonly version: 1; readonly kind: "tool-output-image"; readonly threadId: string; readonly itemId: string; readonly index: number; readonly expiresAt: number };

/** The image a tool row shows at `index`, base64 as the model was given it; null when there is none. */
type ToolImageLookup = (threadId: string, itemId: string, index: number) => Promise<{ readonly data: string; readonly mimeType: string } | null>;

const decodeClaims = (payload: string): Claims | null => {
	try {
		const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<Claims>;
		if (value.version !== 1 || typeof value.expiresAt !== "number") return null;
		if (value.kind === "workspace-file" && typeof value.workspaceRoot === "string" && typeof value.baseRelativePath === "string") return value as Claims;
		if (value.kind === "workspace-file-exact" && typeof value.workspaceRoot === "string" && typeof value.relativePath === "string") return value as Claims;
		if (value.kind === "media-file-exact" && typeof value.filePath === "string") return value as Claims;
		if (value.kind === "tool-output-image" && typeof value.threadId === "string" && typeof value.itemId === "string" && Number.isSafeInteger(value.index)) return value as Claims;
		return null;
	} catch {
		return null;
	}
};

const inside = (root: string, path: string): boolean => {
	const rel = relative(root, path);
	return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};

const decodeRelativePath = (value: string): string | null => {
	try {
		return decodeURIComponent(value);
	} catch {
		return null;
	}
};

/** One resolved file: the canonical path and the workspace root that contains it. */
type WorkspaceTarget = { readonly root: string; readonly relativePath: string; readonly absolutePath: string };

export class WorkspaceAssets {
	readonly #env: ExecutionEnv;
	readonly #context: Context;
	readonly #roots: () => readonly string[];
	readonly #signer: Signer;
	readonly #toolImage: ToolImageLookup;
	readonly #threadFolder: (threadId: string) => Promise<string | undefined>;

	/** `threadFolder`: the folder T3 resolves a thread's relative media paths in, `thread.worktreePath ??
	 * project.workspaceRoot`; `undefined` for a thread that does not exist. */
	constructor(options: { readonly env: ExecutionEnv; readonly context?: Context; readonly roots: () => readonly string[]; readonly signer: Signer; readonly toolImage?: ToolImageLookup; readonly threadFolder: (threadId: string) => Promise<string | undefined> }) {
		this.#env = options.env;
		this.#context = options.context ?? BACKGROUND_CONTEXT;
		this.#roots = options.roots;
		this.#signer = options.signer;
		this.#toolImage = options.toolImage ?? (async () => null);
		this.#threadFolder = options.threadFolder;
	}

	async #canonical(path: string): Promise<string | null> {
		const result = await this.#env.canonicalPath(path, this.#context);
		return result.ok ? result.value : null;
	}

	async #insideRoot(candidate: string, root: string): Promise<WorkspaceTarget | null> {
		const [realRoot, realFile] = await Promise.all([this.#canonical(root), this.#canonical(candidate)]);
		if (realRoot === null || realFile === null || !inside(realRoot, realFile)) return null;
		return { root: realRoot, relativePath: relative(realRoot, realFile).replaceAll("\\", "/"), absolutePath: realFile };
	}

	async #isKnownRoot(root: string): Promise<boolean> {
		const real = await this.#canonical(root);
		if (real === null) return false;
		for (const candidate of this.#roots()) if ((await this.#canonical(candidate)) === real) return true;
		return false;
	}

	/** Resolve a workspace path: absolute paths are matched to a known root; a relative one is joined to `rootHint`. */
	async #workspaceTarget(path: string, rootHint?: string): Promise<WorkspaceTarget | null> {
		if (rootHint !== undefined && !(await this.#isKnownRoot(rootHint))) return null;
		const roots = rootHint === undefined ? this.#roots() : [rootHint];
		for (const root of roots) {
			const candidate = isAbsolute(path) ? path : join(root, path);
			const target = await this.#insideRoot(candidate, root);
			if (target !== null) return target;
		}
		return null;
	}

	async #targetFile(target: WorkspaceTarget, resource: AssetResource): Promise<FileInfoLike> {
		const info = await this.#env.fileInfo(target.absolutePath, this.#context);
		if (!info.ok || info.value.kind !== "file") throw new AssetWorkspaceAssetNotFoundError({ resource, checkedPath: target.absolutePath });
		if (info.value.size > MAX_ASSET_BYTES) throw new AssetWorkspaceAssetInspectionError({ resource, cause: new Error("File is too large to preview.") });
		return info.value;
	}

	/** `assets.createUrl` for a file resource or a tool row's image. Throws the contract's typed asset errors on refusal. */
	async issue(resource: AssetResource): Promise<AssetCreateUrlResult> {
		const expiresAt = Date.now() + ASSET_TOKEN_TTL_MS;
		let claims: Claims;
		let fileName: string;
		if (resource._tag === "workspace-file" || resource._tag === "draft-workspace-file") {
			const rootHint = resource._tag === "draft-workspace-file" ? resource.cwd : undefined;
			const target = await this.#workspaceTarget(resource.path, rootHint);
			if (target === null) return this.#issueLinkedOutOfRoot(resource, rootHint, expiresAt);
			// The name asked for, and the file it points at (a link's target, which the answer's type follows), are both
			// previewable, as T3 checks them.
			if (!isEntryPath(resource.path) || !isEntryPath(target.relativePath)) throw new AssetPreviewTypeValidationError({ resource });
			const image = WORKSPACE_IMAGE_EXTENSIONS.has(extensionOf(target.relativePath));
			await this.#targetFile(target, resource);
			fileName = basename(target.relativePath);
			claims = image
				? { version: 1, kind: "workspace-file-exact", workspaceRoot: target.root, relativePath: target.relativePath, expiresAt }
				: { version: 1, kind: "workspace-file", workspaceRoot: target.root, baseRelativePath: dirname(target.relativePath) || ".", entryFileName: basename(target.relativePath), expiresAt };
		} else if (resource._tag === "media-file") {
			const targetPath = await this.#mediaTarget(resource);
			await this.#targetFile({ root: "", relativePath: "", absolutePath: targetPath.absolutePath }, resource);
			// A download is not a preview: the file panel offers to save a file it cannot show (a .docx, an archive, a
			// binary), and that URL is minted as an attachment. Only a preview must be a type a browser renders.
			const download = resource.disposition === "attachment";
			if (!download && (mimeTypeOf(targetPath.absolutePath) === null || !MEDIA_EXTENSIONS.has(extensionOf(targetPath.absolutePath)))) throw new AssetPreviewTypeValidationError({ resource });
			fileName = basename(targetPath.absolutePath);
			claims = { version: 1, kind: "media-file-exact", filePath: targetPath.absolutePath, expiresAt, ...(download ? { download: true as const } : {}) };
		} else if (resource._tag === "tool-output-image") {
			const image = await this.#toolImage(resource.threadId, resource.itemId, resource.index);
			if (image === null) throw new AssetWorkspaceAssetNotFoundError({ resource });
			// T3's name for it (`AssetAccess`): the image's place in the row and its type.
			fileName = `image-${resource.index + 1}.${image.mimeType.slice("image/".length)}`;
			claims = { version: 1, kind: "tool-output-image", threadId: resource.threadId, itemId: resource.itemId, index: resource.index, expiresAt };
		} else {
			throw new AssetPreviewTypeValidationError({ resource });
		}
		return this.#url(claims, fileName);
	}

	#url(claims: Claims, fileName: string): AssetCreateUrlResult {
		const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
		const token = `${payload}.${this.#signer.signPayload(payload)}`;
		return { relativeUrl: `${ASSET_ROUTE_PREFIX}/${token}/${encodeURIComponent(fileName)}`, expiresAt: claims.expiresAt };
	}

	/** T3 0.1.14's `finalizeWorkspaceFileAsset`: "A link out of the root gets the single-file grant an absolute path
	 * would" (`finalizeAbsoluteMediaFileAsset`): a path inside the root, as written, whose real file is outside it. */
	async #issueLinkedOutOfRoot(resource: Extract<AssetResource, { _tag: "workspace-file" | "draft-workspace-file" }>, rootHint: string | undefined, expiresAt: number): Promise<AssetCreateUrlResult> {
		const roots = rootHint === undefined ? this.#roots() : (await this.#isKnownRoot(rootHint)) ? [rootHint] : [];
		for (const root of roots) {
			const candidate = isAbsolute(resource.path) ? resource.path : join(root, resource.path);
			if (!inside(resolve(root), resolve(candidate))) continue;
			const linked = await this.#canonical(candidate);
			if (linked === null) continue;
			if (!isEntryPath(resource.path) || mimeTypeOf(linked) === null || !MEDIA_EXTENSIONS.has(extensionOf(linked))) throw new AssetPreviewTypeValidationError({ resource });
			await this.#targetFile({ root: "", relativePath: "", absolutePath: linked }, resource);
			return this.#url({ version: 1, kind: "media-file-exact", filePath: linked, expiresAt }, basename(linked));
		}
		throw new AssetWorkspacePathValidationError({ resource, cause: new Error("Workspace file path must be relative to the project root.") });
	}

	async #mediaTarget(resource: Extract<AssetResource, { _tag: "media-file" }>): Promise<{ absolutePath: string }> {
		// T3 expands `~/` to the home first (`issueAssetUrl`); here the environment's.
		const path = await expandEnvHome(this.#env, resource.path, this.#context);
		if (path === undefined) throw new AssetWorkspaceAssetNotFoundError({ resource, checkedPath: resource.path });
		let requested = path;
		// A relative path (an image a reply embeds) is in the asking thread's folder, as T3 resolves it there. Like an
		// absolute one it is not confined to that folder, as in T3.
		if (!isAbsolute(requested)) {
			// T3's two refusals (`ws.ts`, `assets.createUrl`): the thread could not be read, or its project is gone.
			const folder = await this.#threadFolder(resource.threadId).catch((cause: unknown) => {
				throw new AssetWorkspaceContextResolutionError({ resource, cause });
			});
			if (folder === undefined) throw new AssetWorkspaceContextNotFoundError({ resource });
			requested = resolve(folder, requested);
		}
		const canonical = await this.#canonical(requested);
		if (canonical !== null) return { absolutePath: canonical };
		throw new AssetWorkspaceAssetNotFoundError({ resource, checkedPath: requested });
	}

	/** Resolve a signed asset URL to bytes. Null on any failure: the HTTP route answers 404. */
	async resolve(token: string, relativePath: string): Promise<{ readonly bytes: Uint8Array; readonly mimeType: string; readonly fileName: string; readonly renderIntent?: "file-preview"; readonly download?: true } | null> {
		const dot = token.indexOf(".");
		if (dot <= 0) return null;
		const payload = token.slice(0, dot);
		const signature = token.slice(dot + 1);
		if (!this.#signer.verifySignature(payload, signature)) return null;
		const claims = decodeClaims(payload);
		if (claims === null || claims.expiresAt <= Date.now()) return null;
		if (claims.kind === "tool-output-image") {
			const image = await this.#toolImage(claims.threadId, claims.itemId, claims.index);
			return image === null ? null : { bytes: Buffer.from(image.data, "base64"), mimeType: image.mimeType, fileName: `image-${claims.index + 1}.${image.mimeType.slice("image/".length)}` };
		}
		const decoded = decodeRelativePath(relativePath);
		if (decoded === null || decoded.length === 0) return null;
		const path = await this.#resolveClaimPath(claims, decoded);
		if (path === null) return null;
		const info = await this.#env.fileInfo(path, this.#context);
		if (!info.ok || info.value.kind !== "file" || info.value.size > MAX_ASSET_BYTES) return null;
		const read = await this.#env.readBinaryFile(path, this.#context);
		if (!read.ok || read.value.byteLength > MAX_ASSET_BYTES) return null;
		const download = claims.kind === "media-file-exact" && claims.download === true;
		// An attachment of a type the browser has no name for is saved as bytes, which is what a download is.
		const mimeType = mimeTypeOf(path) ?? (download ? "application/octet-stream" : null);
		if (mimeType === null) return null;
		// T3 0.1.14 marks what a page preview serves (`renderIntent: "file-preview"`): the asset route has it revalidated.
		return { bytes: read.value, mimeType, fileName: basename(path), ...(claims.kind === "workspace-file" ? { renderIntent: "file-preview" as const } : {}), ...(download ? { download: true as const } : {}) };
	}

	async #resolveClaimPath(claims: Exclude<Claims, { kind: "tool-output-image" }>, requested: string): Promise<string | null> {
		if (claims.kind === "media-file-exact") {
			if (requested !== basename(claims.filePath)) return null;
			const canonical = await this.#canonical(claims.filePath);
			return canonical === claims.filePath ? canonical : null;
		}
		if (claims.kind === "workspace-file-exact") {
			if (requested !== basename(claims.relativePath)) return null;
			const root = await this.#canonical(claims.workspaceRoot);
			if (root === null) return null;
			const file = await this.#canonical(join(root, claims.relativePath));
			// Checked again here: a link can be repointed after its URL was issued.
			return file !== null && inside(root, file) && isEntryPath(file) ? file : null;
		}
		if (!isDependencyPath(requested)) return null;
		const root = await this.#canonical(claims.workspaceRoot);
		if (root === null) return null;
		const relativePath = claims.baseRelativePath === "." ? requested : `${claims.baseRelativePath}/${requested}`;
		const file = await this.#canonical(join(root, relativePath));
		if (file === null || !inside(root, file)) return null;
		// What a link points at must pass the same test (T3 0.1.11), so `style.css -> ../.env` is refused: its path below
		// the page's folder. Since 0.1.13 only the opened page itself may lead out of that folder (checked below the root
		// then); the files it loads may not. The page's own folder may be hidden.
		const base = await this.#canonical(join(root, claims.baseRelativePath));
		const belowBase = base === null ? ".." : relative(base, file);
		const outsideBase = belowBase.startsWith("..") || isAbsolute(belowBase);
		if (outsideBase && requested !== claims.entryFileName) return null;
		return isDependencyPath(outsideBase ? relative(root, file) : belowBase) ? file : null;
	}
}

type FileInfoLike = { readonly kind: "file" | "directory" | "symlink" | "other"; readonly size: number };
