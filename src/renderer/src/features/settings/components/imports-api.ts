/**
 * The Settings import surface's only door to the backend.
 *
 * Everything here calls the typed desktop control plane; the renderer never
 * builds a URL, holds a bearer, or touches a foreign store. The wire is
 * snake_case because that is the core's durable manifest vocabulary, and the
 * mapping to the screen's camelCase view models happens once, here, so a
 * component cannot grow a second interpretation of the same payload.
 */

import { desktopResult } from "@shared/api/local-operator/desktop-api";
import { importPreviewTokenSchema } from "../../../../../shared/desktop-contract";

// IDs and labels come from discovery; the bridge validates the source token.
export type ImportSourceName = string;
export type ImportAvailability = "full" | "metadata_only" | "unsupported";
export type ImportSessionKind = "conversation" | "subagent";

// Matches IMPORT_SESSIONS_DEFAULT_LIMIT in desktop-contract.ts.
export const IMPORT_SESSIONS_PAGE_SIZE = 50;

export type ImportSessionsOptions = {
	includeSubagents?: boolean;
	limit?: number;
	cursor?: string;
	query?: string;
};

export type ImportSessionsPage = {
	sessions: ImportSession[];
	complete: boolean;
	hasMore: boolean;
	nextCursor: string | null;
	totalCount: number | null;
	paginated: boolean;
};

export type ImportSource = {
	source: ImportSourceName;
	label: string;
	root: string;
	detected: boolean;
	supportsSubagentExpansion?: boolean;
	// Presence-only discovery has not inspected any conversation bodies.
	sessionCount: number | null;
	availability: ImportAvailability | null;
	detail: string;
};

export type ImportSession = {
	source: ImportSourceName;
	sourceId: string;
	title: string;
	cwd: string;
	createdTs: number;
	updatedTs: number;
	messageCount: number | null;
	compactionCount: number;
	kind: ImportSessionKind;
	availability: ImportAvailability;
	parentSourceId: string | null;
};

export type ImportRequest = {
	sources: ImportSourceName[];
	sessionIds: Record<string, string[]>;
	includeSubagents?: boolean;
	includeMemory?: boolean;
	includeInstructions?: boolean;
};

// One admission only. Never fold the handle into selection identity, discovery,
// or the fields reused when requesting a fresh preview.
export type ImportStartRequest = ImportRequest & { previewToken?: string };

export type ImportWarning = {
	source: string;
	sessionId: string;
	code: string;
	message: string;
};

export type ImportPreview = {
	previewToken?: string;
	sessions?: Pick<
		ImportSession,
		"source" | "sourceId" | "kind" | "parentSourceId"
	>[];
	totalSessions: number;
	totalMessages: number;
	messageCountsEstimated: boolean;
	totalCompactions: number;
	totalMemoryRecords: number;
	projectedMemoryTokens: number;
	projectedGlobalTokens: number;
	warnings: ImportWarning[];
	instructionReviewPaths: string[];
};

export type ImportOutcome =
	| "imported"
	| "resumed"
	| "skipped_already_imported"
	| "metadata_only"
	| "failed"
	| "cancelled";

export type ImportSessionResult = {
	source: string;
	sourceId: string;
	targetSessionId: string;
	outcome: ImportOutcome;
	messages: number;
	compactions: number;
	redactions: number;
	skipped: number;
	warnings: string[];
};

export type ImportProgress = {
	jobId: string;
	state: "queued" | "running" | "done" | "failed" | "cancelled";
	phase: string;
	source: string;
	sessionId: string;
	completed: number;
	total: number;
	results: ImportSessionResult[];
	warnings: ImportWarning[];
	error: string;
	startedAt: number;
	updatedAt: number;
	result?: ImportResult;
};

export type ImportResult = {
	jobId: string;
	state: "done" | "cancelled" | "failed";
	sessions: ImportSessionResult[];
	messages: number;
	compactions: number;
	memoryImported: number;
	memorySkipped: number;
	memoryReviewPath: string;
	instructionReviewPath: string;
	memoryReviewPaths?: Record<ImportSourceName, string>;
	instructionReviewPaths?: Record<ImportSourceName, string>;
	redactions: number;
	warnings: ImportWarning[];
	error: string;
};

type RawSource = {
	source: ImportSourceName;
	label: string;
	root: string;
	detected: boolean;
	supports_subagent_expansion?: boolean;
	session_count: number | null;
	availability: ImportAvailability | null;
	detail: string;
};

type RawSession = {
	source: ImportSourceName;
	source_id: string;
	title: string | null;
	cwd: string | null;
	created_ts: number;
	updated_ts: number;
	message_count: number | null;
	compaction_count: number;
	kind: ImportSessionKind;
	availability: ImportAvailability;
	parent_source_id: string | null;
};

type RawWarning = {
	source: string;
	session_id: string;
	code: string;
	message: string;
};

type RawPreview = {
	preview_token?: unknown;
	sessions?: RawSession[];
	total_sessions: number;
	total_messages: number;
	message_counts_estimated: boolean;
	total_compactions: number;
	total_memory_records: number;
	projected_memory_tokens: number;
	projected_global_tokens: number;
	warnings: RawWarning[];
	instruction_review_paths: string[];
};

type RawSessionResult = {
	source: string;
	source_id: string;
	target_session_id: string;
	outcome: ImportOutcome;
	messages: number;
	compactions: number;
	redactions: number;
	skipped: number;
	warnings: string[];
};

type RawResult = {
	job_id: string;
	state: "done" | "cancelled" | "failed";
	sessions: RawSessionResult[];
	messages: number;
	compactions: number;
	memory_imported: number;
	memory_skipped: number;
	memory_review_path?: string;
	instruction_review_path?: string;
	memory_review_paths?: unknown;
	instruction_review_paths?: unknown;
	redactions: number;
	warnings: RawWarning[];
	error: string;
};

type RawJob = {
	job_id: string;
	state: ImportProgress["state"];
	phase: string;
	source: string;
	session_id: string;
	completed: number;
	total: number;
	results: RawSessionResult[];
	warnings: RawWarning[];
	error: string;
	started_at: number;
	updated_at: number;
	result?: RawResult;
};

const mapSession = (session: RawSession): ImportSession => ({
	source: session.source,
	sourceId: session.source_id,
	title: session.title ?? "",
	cwd: session.cwd ?? "",
	createdTs: session.created_ts,
	updatedTs: session.updated_ts,
	messageCount: session.message_count,
	compactionCount: session.compaction_count,
	kind: session.kind,
	availability: session.availability,
	parentSourceId: session.parent_source_id,
});

const mapWarning = (warning: RawWarning): ImportWarning => ({
	source: warning.source,
	sessionId: warning.session_id,
	code: warning.code,
	message: warning.message,
});

const mapSessionResult = (row: RawSessionResult): ImportSessionResult => ({
	source: row.source,
	sourceId: row.source_id,
	targetSessionId: row.target_session_id,
	outcome: row.outcome,
	messages: row.messages,
	compactions: row.compactions,
	redactions: row.redactions,
	skipped: row.skipped,
	warnings: row.warnings,
});

// Keep usable source entries even if another entry is malformed. Treat old or
// unusable maps as empty so Details can still show the legacy path.
const mapReviewPaths = (raw: unknown): Record<ImportSourceName, string> => {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	return Object.fromEntries(
		Object.entries(raw).filter(
			([source, path]) =>
				source.trim() && typeof path === "string" && path.trim(),
		),
	);
};

const mapResult = (raw: RawResult): ImportResult => ({
	jobId: raw.job_id,
	state: raw.state,
	sessions: raw.sessions.map(mapSessionResult),
	messages: raw.messages,
	compactions: raw.compactions,
	memoryImported: raw.memory_imported,
	memorySkipped: raw.memory_skipped,
	memoryReviewPath: raw.memory_review_path ?? "",
	instructionReviewPath: raw.instruction_review_path ?? "",
	memoryReviewPaths: mapReviewPaths(raw.memory_review_paths),
	instructionReviewPaths: mapReviewPaths(raw.instruction_review_paths),
	redactions: raw.redactions,
	warnings: raw.warnings.map(mapWarning),
	error: raw.error,
});

export async function fetchImportSources() {
	const result = await desktopResult<{
		sources: RawSource[];
		supports_source_scoped_batches?: boolean;
		supports_session_pagination?: boolean;
	}>({ op: "imports.sources" });
	return {
		// Old cores can route memory by bare ID across sources. Only an explicit
		// opt-in makes a multi-source request safe, even with memory enabled.
		supportsSourceScopedBatches: result.supports_source_scoped_batches === true,
		// Only opt into cursor pagination and server-side search when the serving
		// core explicitly advertises support; legacy cores keep bare GET semantics.
		supportsSessionPagination: result.supports_session_pagination === true,
		sources: result.sources.map(
			(source): ImportSource => ({
				source: source.source,
				label: source.label,
				root: source.root,
				detected: source.detected,
				...(source.supports_subagent_expansion === true
					? { supportsSubagentExpansion: true }
					: {}),
				sessionCount: source.session_count,
				availability: source.availability,
				detail: source.detail,
			}),
		),
	};
}

export async function fetchImportSessions(
	source: ImportSourceName,
	options?: boolean | ImportSessionsOptions,
): Promise<ImportSessionsPage> {
	const normalized: ImportSessionsOptions =
		typeof options === "boolean"
			? { includeSubagents: options }
			: (options ?? {});
	const trimmedQuery = normalized.query?.trim();
	const result = await desktopResult<{
		sessions: RawSession[];
		complete?: boolean;
		has_more?: boolean;
		next_cursor?: string | null;
		total_count?: number | null;
	}>({
		op: "imports.sessions",
		source,
		includeSubagents: normalized.includeSubagents ?? false,
		...(normalized.limit !== undefined ? { limit: normalized.limit } : {}),
		...(normalized.cursor ? { cursor: normalized.cursor } : {}),
		...(trimmedQuery ? { query: trimmedQuery } : {}),
	});
	const paginated = typeof result.has_more === "boolean";
	return {
		// Legacy cores have no partial-list marker. Only a complete list can prune.
		complete: result.complete ?? true,
		sessions: result.sessions.map(mapSession),
		hasMore: paginated ? result.has_more === true : false,
		nextCursor:
			paginated && typeof result.next_cursor === "string" && result.next_cursor
				? result.next_cursor
				: null,
		totalCount:
			typeof result.total_count === "number" &&
			Number.isFinite(result.total_count)
				? result.total_count
				: null,
		paginated,
	};
}

export async function checkImportSessions(
	source: ImportSourceName,
	sessionIds: string[],
	includeSubagents = false,
): Promise<{ sessions: ImportSession[]; complete: boolean }> {
	const result = await desktopResult<{
		sessions: RawSession[];
		complete?: boolean;
	}>({
		op: "imports.check",
		source,
		sessionIds,
		includeSubagents,
	});
	return {
		complete: result.complete ?? true,
		sessions: result.sessions.map(mapSession),
	};
}

// Discovery makes mixed review available, but the serving core could change
// before the write. Both requests carry the same fail-closed mixed-batch guard.
const desktopImportFields = (request: ImportRequest) => ({
	sources: request.sources,
	sessionIds: request.sessionIds,
	...(request.includeSubagents ? { includeSubagents: true } : {}),
	includeMemory: request.includeMemory ?? true,
	includeInstructions: request.includeInstructions ?? true,
	...(request.sources.length > 1
		? { requireSourceScopedBatches: true as const }
		: {}),
});

export async function previewImport(
	request: ImportRequest,
): Promise<ImportPreview> {
	const result = await desktopResult<RawPreview>({
		op: "imports.preview",
		...desktopImportFields(request),
	});
	const handle = request.includeSubagents
		? importPreviewTokenSchema.safeParse(result.preview_token)
		: null;
	return {
		...(handle?.success ? { previewToken: handle.data } : {}),
		...(result.sessions ? { sessions: result.sessions.map(mapSession) } : {}),
		totalSessions: result.total_sessions,
		totalMessages: result.total_messages,
		messageCountsEstimated: result.message_counts_estimated,
		totalCompactions: result.total_compactions,
		totalMemoryRecords: result.total_memory_records,
		projectedMemoryTokens: result.projected_memory_tokens,
		projectedGlobalTokens: result.projected_global_tokens,
		warnings: result.warnings.map(mapWarning),
		instructionReviewPaths: result.instruction_review_paths,
	};
}

export async function startImport(
	request: ImportStartRequest,
): Promise<string> {
	const result = await desktopResult<{ job_id: string }>({
		op: "imports.start",
		...desktopImportFields(request),
		...(request.includeSubagents ? { previewToken: request.previewToken } : {}),
	});
	return result.job_id;
}

export async function fetchImportJob(jobId: string): Promise<ImportProgress> {
	const raw = await desktopResult<RawJob>({
		op: "imports.status",
		jobId,
	});
	return {
		jobId: raw.job_id,
		state: raw.state,
		phase: raw.phase,
		source: raw.source,
		sessionId: raw.session_id,
		completed: raw.completed,
		total: raw.total,
		results: raw.results.map(mapSessionResult),
		warnings: raw.warnings.map(mapWarning),
		error: raw.error,
		startedAt: raw.started_at,
		updatedAt: raw.updated_at,
		result: raw.result ? mapResult(raw.result) : undefined,
	};
}

export async function cancelImport(jobId: string): Promise<void> {
	await desktopResult<unknown>({ op: "imports.cancel", jobId });
}
