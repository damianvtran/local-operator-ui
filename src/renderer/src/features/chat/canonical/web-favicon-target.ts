/**
 * Pure extraction of favicon target URLs for `web_search` / `web_fetch` tools.
 *
 * Evidence for the tool-name set: `tool-row-model.ts` lines 1322-1324 and
 * 1547-1558 define the canonical core web tools as `web_search`, `web_fetch`,
 * and `web_read`. We deliberately do NOT match generic fold-category aliases
 * from `trace-fold-model.ts` (`search`, `fetch`, `search_the_web`) or bare
 * `read` / `bash`: a local `read` of `spill://...` or a `bash` command running
 * `curl https://...` must never be mistaken for web activity that resets the
 * favicon cooldown.
 */

import { originOfHttpUrl } from "../../../../../shared/site-favicon";

export const WEB_QUERY_TOOL_NAMES: readonly string[] = [
	"web_search",
	"web_fetch",
	"web_read",
];

const WEB_QUERY_TOOL_SET = new Set(WEB_QUERY_TOOL_NAMES);

/** Max candidate URLs emitted per tool row / search output. */
export const WEB_TARGET_URLS_MAX = 8;

/** Only match `https?://...` tokens up to whitespace or common delimiters. */
const OUTPUT_URL_RE = /https?:\/\/[^\s)\]>"'`<]+/gi;

/** Bound output scanning so multi-megabyte tool outputs never stall facts. */
const SEARCH_OUTPUT_SCAN_CHARS = 16_000;

/** Explicit `site:domain.tld` search operator (no ports, paths, or userinfo). */
const SITE_OPERATOR_RE =
	/(?:^|\s)site:([a-z0-9](?:[a-z0-9-]*\.)+[a-z]{2,})(?=\s|$)/gi;

export function isWebQueryToolName(name: unknown): boolean {
	return (
		typeof name === "string" &&
		WEB_QUERY_TOOL_SET.has(name.trim().toLowerCase())
	);
}

function pushHttpUrl(list: string[], seen: Set<string>, raw: unknown): void {
	if (list.length >= WEB_TARGET_URLS_MAX || typeof raw !== "string") return;
	const trimmed = raw.trim();
	const origin = originOfHttpUrl(trimmed);
	if (origin === null || seen.has(origin)) return;
	seen.add(origin);
	list.push(trimmed);
}

/** Candidate target URLs from tool args (never from non-web tools). */
export function webTargetUrlsFromArgs(
	toolName: string,
	args: unknown,
): string[] {
	if (!isWebQueryToolName(toolName)) return [];
	if (typeof args !== "object" || args === null) return [];
	const record = args as Record<string, unknown>;
	const out: string[] = [];
	const seen = new Set<string>();

	if (
		toolName.trim().toLowerCase() === "web_fetch" ||
		toolName.trim().toLowerCase() === "web_read"
	) {
		pushHttpUrl(out, seen, record.url);
		if (Array.isArray(record.urls)) {
			for (const entry of record.urls) pushHttpUrl(out, seen, entry);
		}
		return out;
	}

	// `web_search`: only explicit `site:example.com` operators identify a site
	// before results arrive. Free-text query words are NOT domain guesses.
	if (typeof record.query === "string" && record.query.length > 0) {
		const query = record.query.slice(0, 4_096);
		for (const match of query.matchAll(SITE_OPERATOR_RE)) {
			const domain = match[1]?.toLowerCase();
			if (!domain) continue;
			pushHttpUrl(out, seen, `https://${domain}/`);
			if (out.length >= WEB_TARGET_URLS_MAX) break;
		}
	}
	return out;
}

/**
 * Extract top result origins from a completed `web_search` output block
 * (format: `Provider: ...\n\nSources:\n1. Title\n   https://...`). Only call
 * for `web_search` rows with `phase === "done"` and `!isError`.
 */
export function webTargetUrlsFromSearchOutput(
	output: string | null | undefined,
): string[] {
	if (typeof output !== "string" || output.length === 0) return [];
	const slice = output.slice(0, SEARCH_OUTPUT_SCAN_CHARS);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const match of slice.matchAll(OUTPUT_URL_RE)) {
		// Trailing prose punctuation is not part of a URL token on its own line.
		const cleaned = (match[0] ?? "").replace(/[.,;:!?]+$/g, "");
		pushHttpUrl(out, seen, cleaned);
		if (out.length >= WEB_TARGET_URLS_MAX) break;
	}
	return out;
}

/**
 * Latest timestamp anchor (ms epoch) for a web tool row. For finished rows
 * `endedAt` (or `ts` when `endedAt` is null on durable history) marks the most
 * recent activity; for running rows `ts`/`startedAt` plus `webActive` in the
 * hold controller keeps the cooldown refreshed for the call's whole lifetime.
 */
export function webActivityMsFromRecord(record: {
	ts?: number | null;
	startedAt?: number | null;
	endedAt?: number | null;
}): number | null {
	let best: number | null = null;
	for (const value of [record.endedAt, record.ts, record.startedAt]) {
		if (typeof value === "number" && Number.isFinite(value) && value > 0) {
			best = best === null ? value : Math.max(best, value);
		}
	}
	return best;
}
