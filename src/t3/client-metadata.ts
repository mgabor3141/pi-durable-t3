// What a session records about the client that asked for it, as T3 v0.1.13 derives it: T3's `inferDeviceType`,
// `inferBrowser`, `inferOs` and `deriveAuthClientMetadata` from `apps/server/src/auth/utils.ts`, in T3's shape so the
// next T3 update can be compared with it. One difference: the address is the caller's (`clientAddressOf` in
// `./http-api.ts`, this host's `resolveClientIpAddress`), passed in rather than read from the request here.
import type { AuthClientMetadata, AuthClientMetadataDeviceType, AuthClientPresentationMetadata } from "@t3tools/contracts";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

function normalizeNonEmptyString(value: string | null | undefined): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function inferDeviceType(userAgent: string | undefined): AuthClientMetadataDeviceType {
	if (!userAgent) {
		return "unknown";
	}

	const normalized = userAgent.toLowerCase();
	if (/bot|crawler|spider|slurp|curl|wget/.test(normalized)) {
		return "bot";
	}
	if (/ipad|tablet/.test(normalized)) {
		return "tablet";
	}
	if (/iphone|android.+mobile|mobile/.test(normalized)) {
		return "mobile";
	}
	return "desktop";
}

function inferBrowser(userAgent: string | undefined): string | undefined {
	if (!userAgent) {
		return undefined;
	}
	const normalized = userAgent.toLowerCase();
	if (/edg(?:e|a|ios)?\//.test(normalized)) return "Edge";
	if (/opr\/|opios\//.test(normalized)) return "Opera";
	if (/firefox\/|fxios\//.test(normalized)) return "Firefox";
	if (/electron\//.test(normalized)) return "Electron";
	if (/chrome\//.test(normalized) || /crios\//.test(normalized)) return "Chrome";
	if (/safari\//.test(normalized) && !/chrome\//.test(normalized)) return "Safari";
	return undefined;
}

function inferOs(userAgent: string | undefined): string | undefined {
	if (!userAgent) {
		return undefined;
	}
	const normalized = userAgent.toLowerCase();
	if (/iphone|ipad|ipod/.test(normalized)) return "iOS";
	if (/android/.test(normalized)) return "Android";
	if (/mac os x|macintosh/.test(normalized)) return "macOS";
	if (/windows nt/.test(normalized)) return "Windows";
	if (/linux/.test(normalized)) return "Linux";
	return undefined;
}

export function deriveAuthClientMetadata(input: {
	readonly request: HttpServerRequest.HttpServerRequest;
	readonly ipAddress: string | undefined;
	readonly presented?: AuthClientPresentationMetadata;
}): AuthClientMetadata {
	const userAgent = normalizeNonEmptyString(input.request.headers["user-agent"]);
	const ipAddress = input.ipAddress;
	const os = input.presented?.os ?? inferOs(userAgent);
	const browser = inferBrowser(userAgent);
	return {
		...(input.presented?.label ? { label: input.presented.label } : {}),
		...(ipAddress ? { ipAddress } : {}),
		...(userAgent ? { userAgent } : {}),
		deviceType: input.presented?.deviceType ?? inferDeviceType(userAgent),
		...(os ? { os } : {}),
		...(browser ? { browser } : {}),
	};
}
