/**
 * Pure intent-first header model for the unified condensed tool-group bar.
 *
 * Keeps every active/settled phrase decision, intent normalization, hover
 * tooltip, and copy/announcement string out of React so the rules are
 * deterministic, locale-aware through `t()`, and exhaustively unit-tested.
 *
 * Design rules:
 * - Active bars show the current in-flight tool's intent (or a single concise
 *   running/composing/queued phrase when intent is absent), transitioning to
 *   `"Thinking"` after a 400ms continuity grace during inter-tool gaps.
 * - Settled bars show one quiet dimmed line with no box, divider, or step-count
 *   clutter: 1 intent alone, 2 short intents joined by the locale unit
 *   separator, or the culminating intent for 3+ intents (with the full
 *   chronological intent list, step count, and duration in the hover tooltip).
 * - Legacy / no-intent fallback uses `Worked for <duration>` when head-loaded
 *   duration is known, else a clean 1-2 class prose sentence, else
 *   `Worked · <N> steps` (or `<N>+ steps` when head-cut) — never a multi-bucket
 *   tool-count laundry list.
 * - No failure tally on collapsed headers (operator ruling, 2026-09-29):
 *   individual failed rows stay one click away inside the expanded group.
 */

import { t } from "@shared/i18n";
import {
	foldMediaClause,
	foldUnitSeparator,
} from "../../canonical/trace-fold-model";
import { displayName, formatDuration, toolRowLabel } from "./tool-row-model";

const WHITESPACE_RUN = /\s+/g;
const TRAILING_PUNCTUATION = /[.…:]+$/;

/** Maximum combined length for joining 2 unique intents on one settled line. */
export const TWO_INTENTS_MAX_CHARS = 56;

/** Maximum unique intents shown in a hover tooltip before `+N more`. */
export const TOOLTIP_MAX_INTENTS = 6;

export type ActiveToolFacts = {
	toolName: string;
	intent: string | null;
	phase: "composing" | "queued" | "running";
	summary: string;
	op: string;
};

export type ToolGroupHeaderInput = {
	active: boolean;
	intents: readonly string[];
	activeTool?: ActiveToolFacts | null;
	inFlightComposingCount?: number;
	actionCount: number;
	partial?: boolean;
	durationS?: number | null;
	/** Clean 1-2 class sentence from `foldSummarySpec` when `prose === true`. */
	proseSummary?: string | null;
	label?: string | null;
	group?: { count: number; spanS: number | null } | null;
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

function buildStepsPhrase(actionCount: number, partial: boolean): string {
	return partial
		? t("ui.chat.canonical.tool_group.steps_partial", { count: actionCount })
		: t("ui.chat.canonical.tool_group.steps", { count: actionCount });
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
		if (stepsPhrase !== null && (input.actionCount > 1 || partial)) {
			metaParts.push(stepsPhrase);
		}
		if (input.durationS != null) {
			metaParts.push(formatDuration(input.durationS));
		}
		if (metaParts.length > 0) {
			lines.push(metaParts.join(sep));
		}
		const joined = lines.join("\n");
		return joined === primaryText ? null : joined;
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
		if (input.group.spanS != null) {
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
				parts.push(formatDuration(input.durationS));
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
		} else if (input.actionCount > 0) {
			text = t("ui.chat.canonical.tool_group.thinking");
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
	} else if (uniqueIntents.length === 1) {
		text = uniqueIntents[0];
		kind = "intent";
	} else if (
		uniqueIntents.length === 2 &&
		uniqueIntents[0].length + uniqueIntents[1].length <= TWO_INTENTS_MAX_CHARS
	) {
		text = `${uniqueIntents[0]}${sep}${uniqueIntents[1]}`;
		kind = "intent";
	} else if (uniqueIntents.length >= 2) {
		text = uniqueIntents[uniqueIntents.length - 1];
		kind = "intent";
	} else if (input.group != null) {
		const receipts = input.receiptCount ?? input.group.count;
		const lead = input.label ?? t("ui.chat.canonical.segment.group.mixed");
		const parts = [lead, partial ? `${receipts}+` : `${receipts}`];
		if (!partial && input.group.spanS != null) {
			parts.push(formatDuration(input.group.spanS));
		}
		text = parts.join(sep);
		kind = "receipt";
	} else if (input.actionCount === 0) {
		if (input.receiptSender) {
			text = t("ui.chat.canonical.tool_group.message_from", {
				name: input.receiptSender,
			});
			kind = "receipt";
		} else if (input.label) {
			text = input.label;
			kind = "receipt";
		} else if (input.durationS != null) {
			text = t("ui.chat.canonical.transcript.worked_for", {
				duration: formatDuration(input.durationS),
			});
			kind = "summary";
		} else if (mediaClause !== null) {
			text = mediaClause;
			kind = "summary";
		}
	} else if (input.durationS != null) {
		text = t("ui.chat.canonical.transcript.worked_for", {
			duration: formatDuration(input.durationS),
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
