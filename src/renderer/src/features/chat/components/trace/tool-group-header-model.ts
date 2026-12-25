/**
 * Pure header model for the unified condensed tool-group bar.
 *
 * Keeps every active/settled phrase decision, intent normalization, hover
 * tooltip, and copy/announcement string out of React so the rules are
 * deterministic, locale-aware through `t()`, and exhaustively unit-tested.
 *
 * Design rules:
 * - Active bars show the current in-flight tool's intent (or a single concise
 *   running/composing/queued phrase when intent is absent), transitioning to
 *   `"Thinking"` after a 400ms continuity grace during inter-tool gaps.
 * - Settled tool bars inside a STILL-ACTIVE turn (`active: false, turnActive: true`
 *   — e.g., an earlier tool span separated from the live tail by a pinned failed
 *   call or mid-turn note) render dimmed without shimmer or live elapsed time,
 *   and may keep their latest intent while the turn is still running (falling
 *   back to the past-tense summary when no intent was recorded).
 * - Settled tool bars in a COMPLETED turn (`active: false, turnActive: false`)
 *   NEVER display present-participle `-ing` intents on the collapsed row
 *   (readers mistake `"Checking Anthropic IPO reporting >"` for still-running
 *   work). Instead, they always use a clear past-tense summary:
 *   - `Worked for <duration>` when complete worked duration is known (`>= 1s`
 *     or clamped to `1s` so `"Worked for 0s"` never appears),
 *   - else a clean past-tense 1-2 class prose sentence (`Explored 4 files`),
 *   - else `Worked · <N> steps` (or `<N>+ steps` when head-cut).
 *   The full chronological list of normalized intents, step count, and
 *   duration stay in the hover tooltip and inside the expanded flat rows.
 * - Receipt-only settled bars keep their noun-phrase labels (`Message from
 *   <name>`, `Peer messages · 3`, `Wake`, `Job result`).
 * - No failure tally on collapsed headers (operator ruling, 2026-09-29):
 *   individual failed rows stay one click away inside the expanded group.
 */

import { currentLocale, formatTime, t } from "@shared/i18n";
import {
	foldMediaClause,
	foldUnitSeparator,
} from "../../canonical/trace-fold-model";
import type {
	QuietGroupFamily,
	SegmentLabelKind,
} from "../../canonical/turn-segments";
import { displayName, formatDuration, toolRowLabel } from "./tool-row-model";

const WHITESPACE_RUN = /\s+/g;
const TRAILING_PUNCTUATION = /[.…:]+$/;

/** Maximum unique intents shown in a hover tooltip before `+N more`. */
export const TOOLTIP_MAX_INTENTS = 6;

/**
 * Formats worked seconds for `"Worked for <duration>"`: rounds cleanly (so
 * IEEE 754 sums like `10 * 0.4 = 3.9999999999999996` read `"4s"`) and clamps
 * sub-second values up to `1s` so `"Worked for 0s"` never appears.
 */
function formatWorkedDuration(durationS: number): string {
	return formatDuration(Math.max(1, Math.round(durationS)));
}

/**
 * The site a `browser` call drives, parsed from its tool args. URL-less
 * actions (`click`, `snapshot`, ...) carry neither field; the favicon selector
 * then falls back to the session's held tab.
 */
export type BrowsingTargetFacts = {
	/** Target URL from `browser` tool args (`open`/`goto`), omitted for other tools. */
	browsingUrl?: string | null;
	/** Target numeric tab ID from `browser` tool args when explicitly numeric. */
	browsingTabId?: number | null;
};

/**
 * Target facts for `web_search` / `web_fetch` header favicons. Unlike browser
 * favicons (ordinal-recency anchored), hold and fade-away are duration-based in
 * the header icon controller (`site-favicon-hold.ts`), driven by
 * `webActivityAtMs` and `webActive`.
 */
export type WebFaviconTargetFacts = {
	/** Candidate target URLs in priority order (max ~8); never derived from titles. */
	webTargetUrls: readonly string[];
	/** Timestamp (ms epoch) of the most recent web tool row's activity. */
	webActivityAtMs: number | null;
};

export type ActiveToolFacts = {
	toolName: string;
	intent: string | null;
	phase: "composing" | "queued" | "running";
	summary: string;
	op: string;
	/** Populated only for web query tools; absent on all other tools. */
	webTargetUrls?: readonly string[];
} & BrowsingTargetFacts;

export type ToolGroupHeaderInput = {
	active: boolean;
	/**
	 * True while the enclosing turn/task is still in flight (even if this
	 * specific earlier segment has already settled behind a pinned row or
	 * mid-turn note). Earlier segments inside an active turn keep their dimmed
	 * latest intent; once the turn completes (`false`), every tool group
	 * switches cleanly to past tense (`Worked for <duration>`, etc.).
	 */
	turnActive?: boolean;
	intents: readonly string[];
	/** The latest actual intent, independently of the tooltip's first-seen list. */
	latestIntent?: string | null;
	/** The producer's live phase, when an active bar holds receipts but no tools. */
	activePhaseLabel?: string;
	activeTool?: ActiveToolFacts | null;
	inFlightComposingCount?: number;
	actionCount: number;
	partial?: boolean;
	durationS?: number | null;
	/** Clean 1-2 class sentence from `foldSummarySpec` when `prose === true`. */
	proseSummary?: string | null;
	label?: string | null;
	/** Structural segment label kind (`"wake"`, `"peer"`, `"job"`, `"group"`, ...). */
	labelKind?: SegmentLabelKind["kind"] | null;
	group?: {
		count: number;
		spanS: number | null;
		family?: QuietGroupFamily;
		firstTs?: number | null;
		lastTs?: number | null;
	} | null;
	/** Honest earliest epoch-ms timestamp in the span when head-loaded. */
	firstTs?: number | null;
	/** Honest latest end epoch-ms timestamp in the span when head-loaded. */
	lastTs?: number | null;
	receiptCount?: number | null;
	/** Sanitised display name for a single incoming peer/hub message receipt. */
	receiptSender?: string | null;
	mediaCount?: number;
};

export type ToolGroupHeaderKind =
	| "intent"
	| "active-tool"
	| "thinking-gap"
	| "summary"
	| "receipt";

export type ToolGroupHeaderResult = {
	/** Primary single-line header text rendered inside `IntentShimmer`. */
	text: string;
	/** Semantic kind; `"thinking-gap"` arms `IntentShimmer`'s 400ms grace. */
	kind: ToolGroupHeaderKind;
	/** Multi-line native tooltip (`title`), or null when nothing extra to add. */
	tooltip: string | null;
	/** Secondary media count cue (e.g. `"2 images"`) when media exists, or null. */
	mediaClause: string | null;
	/** Concise string for context-menu Copy and screen-reader announcements. */
	copyText: string;
};

/**
 * Normalizes a model intent phrase without altering tense or breaking locales:
 * collapses internal whitespace, trims, and strips trailing `.`, `…`, or `:`.
 */
export function normalizeIntent(raw: string | null | undefined): string | null {
	if (typeof raw !== "string") return null;
	const collapsed = raw.replace(WHITESPACE_RUN, " ").trim();
	if (!collapsed) return null;
	const stripped = collapsed.replace(TRAILING_PUNCTUATION, "").trim();
	return stripped.length > 0 ? stripped : null;
}

/**
 * Chronologically ordered, case-insensitively deduplicated normalized intents.
 */
export function dedupeIntents(
	rawIntents: readonly (string | null | undefined)[],
): string[] {
	const seen = new Set<string>();
	const unique: string[] = [];
	for (const raw of rawIntents) {
		const normalized = normalizeIntent(raw);
		if (!normalized) continue;
		const folded = normalized.toLowerCase();
		if (seen.has(folded)) continue;
		seen.add(folded);
		unique.push(normalized);
	}
	return unique;
}

export function latestToolIntent(
	intents: readonly (string | null | undefined)[],
): string | null {
	for (let i = intents.length - 1; i >= 0; i -= 1) {
		const intent = normalizeIntent(intents[i]);
		if (intent !== null) return intent;
	}
	return null;
}

function buildStepsPhrase(actionCount: number, partial: boolean): string {
	return partial
		? t("ui.chat.canonical.tool_group.steps_partial", { count: actionCount })
		: t("ui.chat.canonical.tool_group.steps", { count: actionCount });
}

function isSameLocalCalendarDay(a: Date, b: Date): boolean {
	return (
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate()
	);
}

/**
 * Compact localized time or time range for wake bar tooltips: single time when
 * both timestamps fall in the same local minute, compact same-day range when on
 * the same calendar day, or month+day+time range when spanning midnight.
 */
function formatWakeTimeWindow(
	firstTs: number | null | undefined,
	lastTs: number | null | undefined,
): string | null {
	const hasFirst =
		typeof firstTs === "number" && Number.isFinite(firstTs) && firstTs > 0;
	const hasLast =
		typeof lastTs === "number" && Number.isFinite(lastTs) && lastTs > 0;
	if (!hasFirst && !hasLast) return null;
	const startMs = hasFirst ? firstTs : (lastTs as number);
	const endMs = hasLast ? Math.max(startMs, lastTs) : startMs;
	const start = new Date(startMs);
	const end = new Date(endMs);
	if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
		return null;
	}
	const locale = currentLocale();
	const sameDay = isSameLocalCalendarDay(start, end);
	if (
		sameDay &&
		start.getHours() === end.getHours() &&
		start.getMinutes() === end.getMinutes()
	) {
		return formatTime(start, { hour: "numeric", minute: "2-digit" }, locale);
	}
	const options: Intl.DateTimeFormatOptions = sameDay
		? { hour: "numeric", minute: "2-digit" }
		: { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
	return new Intl.DateTimeFormat(locale, options).formatRange(start, end);
}

function buildWakeMetadataParts(
	input: ToolGroupHeaderInput,
	stepsPhrase: string | null,
	partial: boolean,
): string[] {
	const isWakeGroup = input.group?.family === "wake";
	const metaParts: string[] = [];
	if (partial) {
		if (isWakeGroup && input.group != null) {
			const receipts = input.receiptCount ?? input.group.count;
			metaParts.push(
				t("ui.chat.canonical.turn_summary.wakes_at_least", { count: receipts }),
			);
		} else if (stepsPhrase !== null) {
			metaParts.push(stepsPhrase);
		}
		return metaParts;
	}
	const timeWindow = formatWakeTimeWindow(
		input.firstTs ?? input.group?.firstTs,
		input.lastTs ?? input.group?.lastTs,
	);
	if (timeWindow !== null) metaParts.push(timeWindow);
	if (isWakeGroup && input.group != null) {
		const receipts = input.receiptCount ?? input.group.count;
		metaParts.push(t("ui.chat.canonical.fold.count.wake", { count: receipts }));
	}
	if (stepsPhrase !== null) metaParts.push(stepsPhrase);
	if (input.durationS != null) {
		metaParts.push(
			t("ui.chat.canonical.tool_group.worked_clause", {
				duration: formatWorkedDuration(input.durationS),
			}),
		);
	}
	return metaParts;
}

function buildTooltip(
	input: ToolGroupHeaderInput,
	uniqueIntents: readonly string[],
	primaryText: string,
	sep: string,
): string | null {
	const partial = input.partial === true;
	const stepsPhrase =
		input.actionCount > 0 ? buildStepsPhrase(input.actionCount, partial) : null;
	const isWakeGroup = input.group?.family === "wake";
	const isSingleWake = input.group == null && input.labelKind === "wake";
	const isWake = isWakeGroup || isSingleWake;

	if (uniqueIntents.length > 0) {
		const lines = uniqueIntents.slice(0, TOOLTIP_MAX_INTENTS);
		if (uniqueIntents.length > TOOLTIP_MAX_INTENTS) {
			lines.push(
				t("ui.chat.canonical.tool_group.more_intents", {
					count: uniqueIntents.length - TOOLTIP_MAX_INTENTS,
				}),
			);
		}
		const metaParts: string[] = [];
		if (isWake) {
			metaParts.push(...buildWakeMetadataParts(input, stepsPhrase, partial));
		} else if (input.group != null) {
			const receipts = input.receiptCount ?? input.group.count;
			if (partial) {
				metaParts.push(
					t("ui.chat.canonical.turn_summary.messages_at_least", {
						count: receipts,
					}),
				);
			} else {
				const lead = input.label ?? t("ui.chat.canonical.segment.group.mixed");
				metaParts.push(`${lead}${sep}${receipts}`);
				if (input.group.spanS != null && input.group.spanS >= 1) {
					metaParts.push(formatDuration(input.group.spanS));
				}
			}
			if (stepsPhrase !== null && (input.actionCount > 1 || partial)) {
				metaParts.push(stepsPhrase);
			}
			if (!partial && input.durationS != null) {
				metaParts.push(formatWorkedDuration(input.durationS));
			}
		} else {
			if (stepsPhrase !== null && (input.actionCount > 1 || partial)) {
				metaParts.push(stepsPhrase);
			}
			if (!partial && input.durationS != null) {
				metaParts.push(formatWorkedDuration(input.durationS));
			}
		}
		if (metaParts.length > 0) {
			lines.push(metaParts.join(sep));
		}
		const joined = lines.join("\n");
		return joined === primaryText ? null : joined;
	}

	if (isWake) {
		if (partial) {
			if (isWakeGroup && input.group != null) {
				return t("ui.chat.canonical.turn_summary.wakes_at_least", {
					count: input.receiptCount ?? input.group.count,
				});
			}
			if (input.actionCount > 0) {
				return t("ui.chat.canonical.turn_summary.actions_at_least", {
					count: input.actionCount,
				});
			}
			return null;
		}
		const metaParts = buildWakeMetadataParts(input, stepsPhrase, false);
		const joined = metaParts.join(sep);
		return joined && joined !== primaryText ? joined : null;
	}

	if (input.group != null) {
		const receipts = input.receiptCount ?? input.group.count;
		if (partial) {
			return t("ui.chat.canonical.turn_summary.messages_at_least", {
				count: receipts,
			});
		}
		const lead = input.label ?? t("ui.chat.canonical.segment.group.mixed");
		const parts = [lead, `${receipts}`];
		if (input.group.spanS != null && input.group.spanS >= 1) {
			parts.push(formatDuration(input.group.spanS));
		}
		const joined = parts.join(sep);
		return joined === primaryText ? null : joined;
	}

	if (input.actionCount > 0) {
		const parts: string[] = [];
		if (partial) {
			parts.push(
				t("ui.chat.canonical.turn_summary.actions_at_least", {
					count: input.actionCount,
				}),
			);
		} else {
			if (input.proseSummary) {
				parts.push(input.proseSummary);
			} else if (stepsPhrase !== null) {
				parts.push(stepsPhrase);
			}
			if (input.durationS != null) {
				parts.push(formatWorkedDuration(input.durationS));
			}
		}
		const joined = parts.join(sep);
		return joined && joined !== primaryText ? joined : null;
	}

	return null;
}

/**
 * Computes the visible line, semantic kind, hover tooltip, media cue, and
 * copy/announcement text for one unified tool-group bar.
 */
export function buildToolGroupHeader(
	input: ToolGroupHeaderInput,
): ToolGroupHeaderResult {
	const sep = foldUnitSeparator();
	const partial = input.partial === true;
	const uniqueIntents = dedupeIntents(input.intents);
	// Respect explicit `null` (e.g. a close live wake thinking before its first
	// tool, where `intents` retains the prior lumped wake's intents for the hover
	// tooltip) while still falling back to `intents` when `latestIntent` is
	// omitted (`undefined`).
	const latestIntent =
		input.latestIntent !== undefined
			? normalizeIntent(input.latestIntent)
			: latestToolIntent(input.intents);
	const mediaClause = foldMediaClause(input.mediaCount ?? 0);

	let text = "";
	let kind: ToolGroupHeaderKind = "summary";

	if (input.active) {
		const activeTool = input.activeTool ?? null;
		if (activeTool !== null) {
			const activeIntent = normalizeIntent(activeTool.intent);
			if (activeIntent !== null) {
				text = activeIntent;
				kind = "intent";
			} else if (activeTool.toolName.trim().toLowerCase() === "wait") {
				// `wait` carries raw job UUIDs and timeout clauses (`· 25m`) in its
				// argument summary; when an older core or composing/queued frame lacks
				// an explicit intent, always render the clean localized "Waiting for
				// jobs" verb rather than raw UUIDs, "Preparing action", or "Thinking".
				text = toolRowLabel("wait", "", null, true, "").verb;
				kind = "active-tool";
			} else if (activeTool.phase === "running") {
				const rowLabel = toolRowLabel(
					activeTool.toolName,
					activeTool.summary,
					null,
					true,
					activeTool.op,
				);
				const target = rowLabel.object || displayName(activeTool.toolName);
				text = [rowLabel.verb, target].filter(Boolean).join(" ");
				kind = "active-tool";
			} else if (activeTool.phase === "composing") {
				text = t("ui.chat.canonical.tool_group.composing", {
					count: Math.max(1, input.inFlightComposingCount ?? 1),
				});
				kind = "active-tool";
			} else {
				text = t("ui.chat.canonical.tool_group.queued");
				kind = "active-tool";
			}
		} else if (latestIntent !== null) {
			text = latestIntent;
			kind = "intent";
		} else if (input.actionCount > 0) {
			text = t("ui.chat.canonical.tool_group.thinking");
			kind = "thinking-gap";
		} else if (input.activePhaseLabel) {
			text = input.activePhaseLabel;
			kind = "thinking-gap";
		} else {
			if (input.receiptSender && input.group == null) {
				text = t("ui.chat.canonical.tool_group.message_from", {
					name: input.receiptSender,
				});
			} else {
				text = input.label ?? t("ui.chat.canonical.tool_group.thinking");
			}
			kind = "receipt";
		}
	} else if (
		input.turnActive === true &&
		input.actionCount > 0 &&
		input.group == null &&
		latestIntent !== null
	) {
		text = latestIntent;
		kind = "intent";
	} else if (input.group != null) {
		const receipts = input.receiptCount ?? input.group.count;
		if (input.group.family === "wake") {
			if (partial) {
				text = t("ui.chat.canonical.tool_group.wakes_partial", {
					count: receipts,
				});
			} else if (input.actionCount > 0 && input.durationS != null) {
				text = `${t("ui.chat.canonical.fold.count.wake", { count: receipts })}${sep}${t(
					"ui.chat.canonical.tool_group.worked_clause",
					{ duration: formatWorkedDuration(input.durationS) },
				)}`;
			} else if (input.actionCount > 0) {
				text = `${t("ui.chat.canonical.fold.count.wake", { count: receipts })}${sep}${buildStepsPhrase(
					input.actionCount,
					false,
				)}`;
			} else {
				text = t("ui.chat.canonical.fold.count.wake", { count: receipts });
			}
			kind = "receipt";
		} else {
			const lead = input.label ?? t("ui.chat.canonical.segment.group.mixed");
			const parts = [lead, partial ? `${receipts}+` : `${receipts}`];
			if (!partial && input.group.spanS != null && input.group.spanS >= 1) {
				parts.push(formatDuration(input.group.spanS));
			}
			text = parts.join(sep);
			kind = "receipt";
		}
	} else if (input.labelKind === "wake" && input.actionCount > 0) {
		const wakeLead = t("ui.chat.canonical.segment.label.wake");
		if (!partial && input.durationS != null) {
			text = `${wakeLead}${sep}${t(
				"ui.chat.canonical.tool_group.worked_clause",
				{
					duration: formatWorkedDuration(input.durationS),
				},
			)}`;
		} else {
			text = `${wakeLead}${sep}${buildStepsPhrase(input.actionCount, partial)}`;
		}
		kind = "summary";
	} else if (input.actionCount === 0) {
		if (input.receiptSender) {
			text = t("ui.chat.canonical.tool_group.message_from", {
				name: input.receiptSender,
			});
			kind = "receipt";
		} else if (input.label) {
			text = input.label;
			kind = "receipt";
		} else if (!partial && input.durationS != null) {
			text = t("ui.chat.canonical.transcript.worked_for", {
				duration: formatWorkedDuration(input.durationS),
			});
			kind = "summary";
		} else if (mediaClause !== null) {
			text = mediaClause;
			kind = "summary";
		}
	} else if (!partial && input.durationS != null) {
		text = t("ui.chat.canonical.transcript.worked_for", {
			duration: formatWorkedDuration(input.durationS),
		});
		kind = "summary";
	} else if (!partial && input.proseSummary) {
		text = input.proseSummary;
		kind = "summary";
	} else {
		text = `${t("ui.chat.canonical.transcript.worked")}${sep}${buildStepsPhrase(
			input.actionCount,
			partial,
		)}`;
		kind = "summary";
	}

	const tooltip = buildTooltip(input, uniqueIntents, text, sep);
	const copyText =
		text && mediaClause && text !== mediaClause
			? `${text}${sep}${mediaClause}`
			: text;

	return {
		text,
		kind,
		tooltip,
		mediaClause,
		copyText,
	};
}
