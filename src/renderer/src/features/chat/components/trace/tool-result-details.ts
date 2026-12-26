import {
	sameComputerPermissionHandoffDetails,
	sanitizeComputerPermissionHandoffDetails,
} from "../../../../../../shared/computer-use";
import {
	profileDisclosure,
	profileQueuedReceipt,
	profileSavedRecord,
} from "../../../../../../shared/profile-consent";
import {
	fileTarget,
	isFileTool,
	preferProgressDetails,
} from "./tool-row-model";

/** `profile_save` names the approval operation, not the native tool. */
export const PROFILE_SAVE_TOOLS: ReadonlySet<string> = new Set([
	"agent",
	"team",
]);

/* A disclosure can carry two 100k-character images; this ceiling leaves room for
 * their UTF-8 representation without letting opaque legacy/action fields retain
 * arbitrary transcript payloads. It applies only to the added profile carrier:
 * the established progress carrier keeps its existing admission/equality rules. */
export const PROFILE_METADATA_MAX_BYTES = 1_048_576;

/** Preserve the producer's exact identity and facts, not a reconstructed receipt. */
export function profileWriteDetails(
	toolName: string,
	details: unknown,
): Record<string, unknown> | null {
	if (!PROFILE_SAVE_TOOLS.has(toolName)) return null;
	if (!details || typeof details !== "object" || Array.isArray(details))
		return null;
	try {
		const encoded = JSON.stringify(details);
		if (
			new TextEncoder().encode(encoded).byteLength > PROFILE_METADATA_MAX_BYTES
		)
			return null;
	} catch {
		// Non-JSON/cyclic values cannot have come from either native JSON carrier.
		return null;
	}
	if (
		!profileSavedRecord(details) &&
		!profileQueuedReceipt(details) &&
		!profileDisclosure(details)
	)
		return null;
	return details as Record<string, unknown>;
}

// A status read can be the only durable record of a restart. Both the
// direct poll (`job`) and a terminal reread (`job_id`, `state`) name the
// original job. Never retain arbitrary logs, signed URLs or provider payloads.
export const mediaJobId = (id: unknown): string | null =>
	typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id) ? id : null;

export const videoDigest = (
	record: Record<string, unknown>,
): string | undefined => {
	const valid = (value: unknown): value is string =>
		typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
	return valid(record.digest)
		? record.digest
		: Array.isArray(record.digests)
			? record.digests.find(valid)
			: undefined;
};

function videoStatusDetails(
	raw: Record<string, unknown>,
): Record<string, unknown> | null {
	if (raw.__fault || (raw.material !== undefined && raw.material !== "video"))
		return null;
	const direct = raw.state === undefined && raw.job_id === undefined;
	const job = mediaJobId(direct ? raw.job : raw.job_id);
	if (!job || (raw.job !== undefined && raw.job !== job)) return null;
	if (raw.state === "running") {
		const watcher = mediaJobId(raw.watcher_job_id);
		return {
			job_id: job,
			state: raw.state,
			...(watcher && watcher !== job ? { watcher_job_id: watcher } : {}),
		};
	}
	if (raw.state === "failed" || raw.state === "cancelled")
		return { job_id: job, state: raw.state };
	if (!direct && raw.state !== "completed") return null;
	if (
		typeof raw.content_type !== "string" ||
		!/^video\/[a-z0-9.+-]+$/i.test(raw.content_type)
	)
		return null;
	return {
		job_id: job,
		state: "completed",
		content_type: raw.content_type,
		digest: videoDigest(raw),
		duration_s: typeof raw.duration_s === "number" ? raw.duration_s : undefined,
		cost_usd: typeof raw.cost_usd === "number" ? raw.cost_usd : undefined,
		billing_basis:
			raw.billing_basis === "billed" || raw.billing_basis === "estimated"
				? raw.billing_basis
				: undefined,
	};
}

/* `places_card` v1 keys (`IMPLEMENTATION-ADDENDUM-P3` §8). Only these cross into
 * transcript `record.details` — never arbitrary upstream fields. */
const PLACES_DETAIL_KEYS = [
	"kind",
	"version",
	"action",
	"state",
	"status",
	"message",
	"target_label",
	"request_id",
	"location_origin",
	"origin_kind",
	"accuracy_note",
	"results",
	"routes",
	"modes_failed",
	"matrix",
	"warnings",
	"tts_safe",
	"voice_hint",
	"cost",
	"cost_usd",
	"attribution",
	"data_providers",
	"map_image",
	"card_stub",
	"place_ids",
	"elapsed_s",
] as const;

const PLACES_DETAILS_MAX_BYTES = 512 * 1024;

function isPlacesDetailsLike(
	value: Record<string, unknown> | null | undefined,
): boolean {
	if (!value) return false;
	return (
		value.kind === "places_card" ||
		Array.isArray(value.results) ||
		Array.isArray(value.routes) ||
		Array.isArray(value.place_ids) ||
		"location_progress" in value
	);
}

/**
 * `places` tool result + `AgentToolUpdate` partial carrier. Live partials put
 * `location_progress` on `partial.details` (`AgentToolUpdate.details`), while
 * settled results put `places_card` fields on `result.details`. Admit both into
 * one merged record: canonical `location_progress` AND `partial.location_progress`
 * are populated so existing readers of either find the same object.
 */
export function preferPlacesToolDetails(
	raw: Record<string, unknown>,
	previous: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
	const fromNested =
		raw.details &&
		typeof raw.details === "object" &&
		!Array.isArray(raw.details)
			? (raw.details as Record<string, unknown>)
			: null;
	const candidate =
		fromNested &&
		(fromNested.kind === "places_card" ||
			"results" in fromNested ||
			"location_progress" in fromNested ||
			"partial" in fromNested ||
			"state" in fromNested)
			? fromNested
			: raw;

	const nestedProgress =
		candidate.partial &&
		typeof candidate.partial === "object" &&
		!Array.isArray(candidate.partial) &&
		(candidate.partial as Record<string, unknown>).location_progress &&
		typeof (candidate.partial as Record<string, unknown>).location_progress ===
			"object"
			? ((candidate.partial as Record<string, unknown>)
					.location_progress as Record<string, unknown>)
			: null;
	const topProgress =
		candidate.location_progress &&
		typeof candidate.location_progress === "object" &&
		!Array.isArray(candidate.location_progress)
			? (candidate.location_progress as Record<string, unknown>)
			: null;
	const progress = topProgress ?? nestedProgress;

	const base = isPlacesDetailsLike(previous) ? previous : null;
	const next: Record<string, unknown> = base ? { ...base } : {};
	let touched = false;
	for (const key of PLACES_DETAIL_KEYS) {
		if (key in candidate) {
			next[key] = candidate[key];
			touched = true;
		}
	}
	if (progress && typeof progress.phase === "string") {
		next.location_progress = progress;
		next.partial = { location_progress: progress };
		touched = true;
	}
	if (!touched) return previous ?? null;
	try {
		if (
			new TextEncoder().encode(JSON.stringify(next)).byteLength >
			PLACES_DETAILS_MAX_BYTES
		) {
			return previous ?? null;
		}
	} catch {
		return previous ?? null;
	}
	if (previous && JSON.stringify(previous) === JSON.stringify(next)) {
		return previous;
	}
	return next;
}

/**
 * Live settle and cold history must admit the same bounded metadata. Keeping this
 * below the view-model layer avoids pulling card/i18n rendering into the reducer.
 * Absent, readonly, foreign-tool and oversized profile payloads still pass through
 * the existing progress selector, including its prior-value/reference semantics.
 */
export function preferToolResultDetails(
	toolName: string,
	details: unknown,
	previous: Record<string, unknown> | null | undefined,
	options?: { isError?: boolean },
): Record<string, unknown> | null {
	if (details && typeof details === "object" && !Array.isArray(details)) {
		const raw = details as Record<string, unknown>;
		if (toolName === "places") {
			return preferPlacesToolDetails(raw, previous);
		}
		// Bounded, allowlisted `computer` tool error handoff receipt (live +
		// cold history reload). Non-approvable refusals (`hard_denied_surface`,
		// generic errors, non-error calls, foreign tools, oversized payloads)
		// fail closed and never enter the transcript record.
		if (toolName === "computer" && options?.isError !== false) {
			const handoff = sanitizeComputerPermissionHandoffDetails(raw);
			if (handoff) {
				if (sameComputerPermissionHandoffDetails(handoff, previous)) {
					return previous ?? (handoff as unknown as Record<string, unknown>);
				}
				return handoff as unknown as Record<string, unknown>;
			}
		}
		// End-only events and child history can lack the original arguments.
		// Retain only the result's target, never the entire diff or invented args.
		if (isFileTool(toolName)) {
			const path = fileTarget(raw);
			if (path) return previous?.path === path ? previous : { path };
		}
		// A condensed page may keep the settlement but drop the assistant's
		// arguments. Only the target and reason identify a chat withdrawal;
		// never carry the answer payload or infer it from the displayed result.
		if (
			toolName === "ask_withdraw" &&
			typeof raw.ask_id === "string" &&
			raw.ask_id &&
			(raw.reason === "answered_in_chat" || raw.reason === "moot")
		)
			return previous?.ask_id === raw.ask_id && previous.reason === raw.reason
				? previous
				: { ask_id: raw.ask_id, reason: raw.reason };
		if (toolName === "video_status") {
			const status = videoStatusDetails(raw);
			if (
				status &&
				previous &&
				Object.keys(previous).length === Object.keys(status).length &&
				Object.keys(status).every((key) => status[key] === previous[key])
			)
				return previous;
			return status;
		}
		if (
			(toolName === "generate_image" || toolName === "generate_video") &&
			raw.__fault === "skipped"
		)
			return previous?.__fault === "skipped"
				? previous
				: { __fault: "skipped" };
	}
	return (
		profileWriteDetails(toolName, details) ??
		preferProgressDetails(details, previous)
	);
}
