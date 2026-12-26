// T3's own server code (vendor/t3-server, from the pin by `pnpm setup:t3`), re-exported for the bridge.
export { buildBoundedThreadStreamSnapshot, boundedSnapshotResponseFields, decideThreadResume, THREAD_RESUME_MAX_REPLAY_EVENTS } from "@t3tools/t3-server/ThreadStream";
export {
	buildBoundedThreadProjection,
	decodeThreadHistoryCursor,
	deferWorkHistoryRows,
	InvalidThreadHistoryCursorError,
	isConversationHistoryItem,
	isThreadHistoryHumanUserMessage,
	isThreadHistoryUserTurn,
	projectedRowEncodedBytes,
	missingInterruptRequests,
	olderHistoryPagePolicy,
	selectDeferredWorkPage,
	selectHistoryPageFromCursor,
	selectRecentTimelineWindow,
	THREAD_HISTORY_MAX_RAW_TURNS,
	THREAD_HISTORY_PAGE_POLICY,
	THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
	THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
} from "@t3tools/t3-server/threadHistoryPaging";
export {
	compactHistoryPageForWire,
	compactThreadStreamItemForWire,
	makeLiveBodyDeduper,
	projectDomainEventForWire,
	projectThreadProjectionForWire,
	projectTurnItemForDetail,
	projectTurnItemForWire,
} from "@t3tools/t3-server/WireProjection";
export { applyOrchestrationV2ProjectionEvent } from "@t3tools/t3-server/orchestrationV2Projection";
export { dedupeHistoryPageBodies, dedupeSnapshotBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
export { withLiveTextDeltas } from "@t3tools/t3-server/ThreadStream";
export * as RpcAuthorization from "@t3tools/t3-server/RpcAuthorization";
export { advertisedJsonSchema } from "@t3tools/t3-server/advertisedJsonSchema";
export { type IgnoreFile, parseIgnoreFile } from "@t3tools/t3-server/IgnorePatterns";
export { renderErrorPage as renderMcpOAuthErrorPage } from "@t3tools/t3-server/mcpOAuthHtml";
