/**
 * Deterministic client-side fallback visual extractor for historical Team Bridge
 * alert cards that predate server-side `alert_meta.visuals`.
 *
 * PARITY CONTRACT. Mirrors `agent-server` Phase 2 P3 (CloudWatch `NewStateReason`,
 * Datadog eval/change/delta/KV/two-stage) and P4 (strictly-guarded line-0 summary
 * Passes 4a -> 4b -> 4c -> 4d with pre-scan denylist) and is pinned 100% against
 * the byte-identical shared golden fixture `alert-visuals-vectors.json`.
 *
 * ANTI-HALLUCINATION GUARANTEES:
 *  - Never scans paragraph 2+ runbook prose in Pass 4.
 *  - Never guesses units from metric names alone; Pass 4d requires an explicit
 *    canonical unit.
 *  - Never fabricates curves or scalars when only a threshold rule is present.
 *  - Suppresses synthetic Datadog `@monitor_state` binary log-monitor clauses.
 */

import type {
	TeamBridgeVisual,
	TeamBridgeVisualThreshold,
} from "../../../../shared/team-bridge-contract";
import {
	sanitizeAlertInline,
	sanitizeAlertMultiline,
} from "./team-bridge-alert-parser";

export type FallbackAlertVisualInput = {
	source?: string | null;
	severity?: string | null;
	status?: string | null;
	title?: string | null;
	summary?: string | null;
};

type VisualOperator = NonNullable<TeamBridgeVisualThreshold["operator"]>;
type BreachedLevel = "ok" | "warning" | "critical";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const LEADING_STATUS_RE =
	/^(?:[\u{1F534}\u{1F7E0}\u{1F7E1}\u{1F7E2}\u{1F6A8}]|\u26A0\uFE0F?)\s*/u;
const LEADING_BRACKET_RE = /^\[([^\]\n]{1,160})\]\s*/;
const PRIORITY_OR_TRANSITION_RE =
	/^(?:P[1-5]|SEV-?[1-4]|S[1-4]|CRITICAL|HIGH|WARNING|INFO|Triggered|Re-?Triggered|Renotify|Warn(?:ing)?|No Data|Recovered|Resolved|OK|Alert)(?:\s+on\s+\{.+\})?$/i;
const SINGLE_TOKEN_BRACKET_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const WARN_TITLE_RE =
	/(?:^|\[)\s*warn(?:ing)?(?:\s+on\s+\{[^}]*\})?\s*(?:\]|$)/i;
const TRAILING_NOTE_PAREN_RE = /\s*\([^)\n><=]{1,48}\)\s*$/;
const CONTAINER_PREFIX_RE =
	/^(?:(?:Platform\s+)?(?:Container|Pod)\s+[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?(?:\s+\([^)\n]+\))?)\s+/i;

const UNIT_ALIASES = new Map<string, string>([
	["ms", "ms"],
	["msec", "ms"],
	["msecs", "ms"],
	["millisecond", "ms"],
	["milliseconds", "ms"],
	["s", "s"],
	["sec", "s"],
	["secs", "s"],
	["second", "s"],
	["seconds", "s"],
	["m", "m"],
	["min", "m"],
	["mins", "m"],
	["minute", "m"],
	["minutes", "m"],
	["h", "h"],
	["hr", "h"],
	["hrs", "h"],
	["hour", "h"],
	["hours", "h"],
	["d", "d"],
	["day", "d"],
	["days", "d"],
	["%", "%"],
	["pct", "%"],
	["percent", "%"],
	["ratio", "ratio"],
	["b", "B"],
	["byte", "B"],
	["bytes", "B"],
	["kb", "KB"],
	["mb", "MB"],
	["gb", "GB"],
	["tb", "TB"],
	["kib", "KiB"],
	["mib", "MiB"],
	["gib", "GiB"],
	["req/s", "req/s"],
	["rps", "req/s"],
	["requests/s", "req/s"],
	["err/s", "err/s"],
	["errors/s", "err/s"],
	["ops/s", "ops/s"],
	["count", "count"],
	["removal", "count"],
	["removals", "count"],
	["call", "count"],
	["calls", "count"],
	["event", "count"],
	["events", "count"],
	["error", "count"],
	["errors", "count"],
	["row", "count"],
	["rows", "count"],
	["message", "count"],
	["messages", "count"],
	["item", "count"],
	["items", "count"],
	["job", "count"],
	["jobs", "count"],
	["failure", "count"],
	["failures", "count"],
]);

const DURATION_TO_SECONDS = new Map<string, number>([
	["ms", 0.001],
	["s", 1],
	["m", 60],
	["h", 3600],
	["d", 86400],
]);

const DEC_BYTES = new Map<string, number>([
	["B", 1],
	["KB", 1e3],
	["MB", 1e6],
	["GB", 1e9],
	["TB", 1e12],
]);

const BIN_BYTES = new Map<string, number>([
	["B", 1],
	["KiB", 1_024],
	["MiB", 1_048_576],
	["GiB", 1_073_741_824],
]);

const WINDOW_UNIT_SHORT: Record<string, string> = {
	s: "s",
	sec: "s",
	secs: "s",
	second: "s",
	seconds: "s",
	m: "m",
	min: "m",
	mins: "m",
	minute: "m",
	minutes: "m",
	h: "h",
	hr: "h",
	hrs: "h",
	hour: "h",
	hours: "h",
	d: "d",
	day: "d",
	days: "d",
	w: "w",
	wk: "w",
	wks: "w",
	week: "w",
	weeks: "w",
};

function parseFinite(raw: string | undefined): number | null {
	if (!raw) return null;
	const cleaned = raw.replace(/,/g, "").trim();
	if (!cleaned) return null;
	const n = Number(cleaned);
	if (!Number.isFinite(n) || Math.abs(n) > MAX_SAFE) return null;
	return Object.is(n, -0) ? 0 : n;
}

function normalizeUnit(raw: string | undefined): string | null {
	if (!raw) return "";
	const trimmed = raw.trim();
	if (!trimmed) return "";
	return UNIT_ALIASES.get(trimmed.toLowerCase()) ?? null;
}

function normalizeWindow(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return undefined;
	const m =
		/^(one|an?|\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w)$/.exec(
			trimmed,
		);
	if (!m) return undefined;
	const qty = m[1] === "one" || m[1] === "a" || m[1] === "an" ? "1" : m[1];
	const short = WINDOW_UNIT_SHORT[m[2]];
	return short ? `${qty}${short}` : undefined;
}

function convertValueToUnit(
	value: number,
	fromUnit: string,
	toUnit: string,
): number | null {
	if (fromUnit === toUnit) return value;
	if (!fromUnit || !toUnit) return null;
	const durFrom = DURATION_TO_SECONDS.get(fromUnit);
	const durTo = DURATION_TO_SECONDS.get(toUnit);
	if (durFrom !== undefined && durTo !== undefined) {
		return (value * durFrom) / durTo;
	}
	const binFrom = BIN_BYTES.get(fromUnit);
	const binTo = BIN_BYTES.get(toUnit);
	if (binFrom !== undefined && binTo !== undefined) {
		return (value * binFrom) / binTo;
	}
	const decFrom = DEC_BYTES.get(fromUnit);
	const decTo = DEC_BYTES.get(toUnit);
	if (decFrom !== undefined && decTo !== undefined) {
		return (value * decFrom) / decTo;
	}
	return null;
}

function stripLeadingBrackets(raw: string): string {
	let current = sanitizeAlertInline(raw).replace(LEADING_STATUS_RE, "").trim();
	while (true) {
		const m = LEADING_BRACKET_RE.exec(current);
		if (!m) break;
		const token = m[1].trim();
		const rest = current.slice(m[0].length).trim();
		if (rest.replace(/\s+/g, "").length < 3) break;
		if (
			PRIORITY_OR_TRANSITION_RE.test(token) ||
			SINGLE_TOKEN_BRACKET_RE.test(token)
		) {
			current = rest;
			continue;
		}
		break;
	}
	return current.trim();
}

function cleanMetricTitle(raw: string): string {
	let text = raw.replace(CONTAINER_PREFIX_RE, "").trim();
	text = text.replace(/\s+(?:is|at|was|were)\s*$/i, "").trim();
	text = text.replace(/[:\-–—]+\s*$/, "").trim();
	return text;
}

function isBreached(
	value: number,
	threshold: TeamBridgeVisualThreshold,
): boolean {
	const op = threshold.operator ?? ">";
	switch (op) {
		case ">":
			return value > threshold.value;
		case ">=":
			return value >= threshold.value;
		case "<":
			return value < threshold.value;
		case "<=":
			return value <= threshold.value;
		case "==":
			return value === threshold.value;
		case "!=":
			return value !== threshold.value;
	}
}

const isUpperOp = (op: VisualOperator | undefined): boolean =>
	op === undefined || op === ">" || op === ">=";
const isLowerOp = (op: VisualOperator | undefined): boolean =>
	op === "<" || op === "<=";

/**
 * Shared pair-dropping threshold consistency guard (Unified Spec §2.2, Wave 1 M2).
 *
 * When both `warning` and `critical` thresholds exist, drops BOTH if their
 * operators conflict (upper vs lower) or their values invert (`warn >= crit`
 * for `>`/`>=`/omitted, `warn <= crit` for `<`/`<=`), preserving any `info`
 * threshold.
 */
export function sanitizeOrderedThresholds(
	thresholds: readonly TeamBridgeVisualThreshold[] | undefined,
): TeamBridgeVisualThreshold[] {
	if (!thresholds || thresholds.length === 0) return [];
	const warn = thresholds.find((th) => th.level === "warning");
	const crit = thresholds.find((th) => th.level === "critical");
	if (warn && crit) {
		const warnUpper = isUpperOp(warn.operator);
		const warnLower = isLowerOp(warn.operator);
		const critUpper = isUpperOp(crit.operator);
		const critLower = isLowerOp(crit.operator);
		const conflictingDir = (warnUpper && critLower) || (warnLower && critUpper);
		const invertedUpper = warnUpper && critUpper && warn.value >= crit.value;
		const invertedLower = warnLower && critLower && warn.value <= crit.value;
		if (conflictingDir || invertedUpper || invertedLower) {
			return thresholds.filter(
				(th) => th.level !== "warning" && th.level !== "critical",
			);
		}
	}
	return [...thresholds];
}

function validateThresholdDirection(
	thresholds: TeamBridgeVisualThreshold[],
): TeamBridgeVisualThreshold[] {
	return sanitizeOrderedThresholds(thresholds);
}

function resolveBreachedLevel(
	currentValue: number | undefined,
	thresholds: TeamBridgeVisualThreshold[],
	input: FallbackAlertVisualInput,
): BreachedLevel {
	if (currentValue !== undefined) {
		const crit = thresholds.find((th) => th.level === "critical");
		if (crit && isBreached(currentValue, crit)) return "critical";
		const warn = thresholds.find((th) => th.level === "warning");
		if (warn && isBreached(currentValue, warn)) return "warning";
		return "ok";
	}
	const hasWarn = thresholds.some((th) => th.level === "warning");
	const hasCrit = thresholds.some((th) => th.level === "critical");
	if (hasWarn && !hasCrit) return "warning";
	const rawTitle = sanitizeAlertInline(input.title);
	const sev = sanitizeAlertInline(input.severity).toLowerCase();
	if (hasWarn && (WARN_TITLE_RE.test(rawTitle) || sev === "sev3")) {
		return "warning";
	}
	return "critical";
}

function buildThresholdVisual(params: {
	title: string;
	metric?: string;
	unit?: string;
	window?: string;
	currentValue?: number;
	breachedLevel: BreachedLevel;
	thresholds: TeamBridgeVisualThreshold[];
}): TeamBridgeVisual | null {
	const thresholds = validateThresholdDirection(params.thresholds);
	if (thresholds.length === 0) return null;
	const title = sanitizeAlertInline(params.title).slice(0, 120);
	if (!title) return null;

	const out: Extract<TeamBridgeVisual, { kind: "threshold" }> = {
		kind: "threshold",
		title,
		thresholds,
	};
	if (params.metric)
		out.metric = sanitizeAlertInline(params.metric).slice(0, 96);
	if (params.unit) out.unit = params.unit;
	if (params.window) out.window = params.window;
	if (params.unit === "%") {
		out.min = 0;
		out.max = 100;
	}
	if (params.currentValue !== undefined) {
		out.current_value = params.currentValue;
	}
	out.breached_level = params.breachedLevel;
	return out;
}

/* ---- P3a: CloudWatch NewStateReason ------------------------------------- */

const CLOUDWATCH_REASON_RE =
	/Threshold Crossed:\s*(\d+)\s+(?:out\s+of\s+the\s+last\s+(\d+)\s+)?datapoints?\s+\[([^\]]+)\]\s+were\s+(greater\s+than\s+or\s+equal\s+to|greater\s+than|less\s+than\s+or\s+equal\s+to|less\s+than)\s+the\s+threshold\s+\((-?\d+(?:\.\d+)?)\)/i;
const CLOUDWATCH_POINT_RE =
	/(-?\d+(?:\.\d+)?)\s*\((\d{2})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\)/g;

function mapCloudWatchOperator(phrase: string): VisualOperator {
	const norm = phrase.toLowerCase().replace(/\s+/g, " ").trim();
	switch (norm) {
		case "greater than or equal to":
			return ">=";
		case "greater than":
			return ">";
		case "less than or equal to":
			return "<=";
		default:
			return "<";
	}
}

function extractCloudWatchVisual(
	summary: string,
	input: FallbackAlertVisualInput,
): TeamBridgeVisual | null {
	const match = CLOUDWATCH_REASON_RE.exec(summary);
	if (!match) return null;

	const mCount = Number.parseInt(match[1], 10);
	const nCount = match[2] ? Number.parseInt(match[2], 10) : undefined;
	const inner = match[3];
	const operator = mapCloudWatchOperator(match[4]);
	const threshValue = parseFinite(match[5]);
	if (threshValue === null) return null;

	const points: { ms: number; iso: string; value: number }[] = [];
	CLOUDWATCH_POINT_RE.lastIndex = 0;
	let pt = CLOUDWATCH_POINT_RE.exec(inner);
	while (pt !== null) {
		const value = parseFinite(pt[1]);
		const dd = Number.parseInt(pt[2], 10);
		const mm = Number.parseInt(pt[3], 10);
		const yy = Number.parseInt(pt[4], 10);
		const hh = Number.parseInt(pt[5], 10);
		const mi = Number.parseInt(pt[6], 10);
		const ss = Number.parseInt(pt[7], 10);
		if (
			value !== null &&
			mm >= 1 &&
			mm <= 12 &&
			dd >= 1 &&
			dd <= 31 &&
			hh <= 23 &&
			mi <= 59 &&
			ss <= 59
		) {
			const year = 2000 + yy;
			const ms = Date.UTC(year, mm - 1, dd, hh, mi, ss);
			const check = new Date(ms);
			if (
				check.getUTCFullYear() === year &&
				check.getUTCMonth() === mm - 1 &&
				check.getUTCDate() === dd
			) {
				const iso = `${year}-${pt[3]}-${pt[2]}T${pt[5]}:${pt[6]}:${pt[7]}Z`; // i18n: ignore RFC3339 UTC timestamp
				points.push({ ms, iso, value });
			}
		}
		pt = CLOUDWATCH_POINT_RE.exec(inner);
	}
	if (points.length === 0) return null;

	points.sort((a, b) => a.ms - b.ms);
	const title = stripLeadingBrackets(input.title ?? "") || "CloudWatch metric"; // i18n: ignore wire-parity fallback visual title
	const threshold: TeamBridgeVisualThreshold = {
		level: "critical",
		value: threshValue,
		operator,
	};
	const lastVal = points[points.length - 1].value;
	const breachedLevel = resolveBreachedLevel(lastVal, [threshold], input);

	if (points.length === 1) {
		return buildThresholdVisual({
			title,
			currentValue: lastVal,
			breachedLevel,
			thresholds: [threshold],
		});
	}

	const sparse =
		(nCount !== undefined && mCount < nCount) || inner.includes("...");
	const out: Extract<TeamBridgeVisual, { kind: "timeseries" }> = {
		kind: "timeseries",
		title: title.slice(0, 120),
		timestamps: points.map((p) => p.iso),
		series: [{ label: title.slice(0, 48), values: points.map((p) => p.value) }],
		thresholds: [threshold],
		current_value: lastVal,
		breached_level: breachedLevel,
	};
	if (sparse) out.sparse = true;
	return out;
}

/* ---- P3b: Datadog Boilerplate Extractors -------------------------------- */

const DATADOG_SYNTHETIC_MONITOR_STATE_RE =
	/(?:\*\*[^*\n]*@\u2060?monitor_state\b|\bmax\s+of\s+@\u2060?monitor_state\b)/i;
const DATADOG_EVAL_LINE_RE =
	/\*\*([a-zA-Z0-9_.:-]+)\*\*\s+over\s+\*\*[^*\n]+\*\*\s+was\s+\*\*(>=|<=|>|<)\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([%a-zA-Z/]*)\*\*\s+(?:at\s+all\s+times\s+|on\s+average\s+|at\s+least\s+once\s+)?during\s+the\s+\*\*last\s+(\d+[smhdw])\*\*/i;
const DATADOG_CHANGE_LINE_RE =
	/The\s+change\s+in\s+\*\*([a-zA-Z0-9_.:-]+)\*\*[^\n]*?for\s+a\s+\*\*(\d+[smhdw])\*\*\s+(?:avg|max|min|sum)\s+was\s+\*\*(>=|<=|>|<)\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([%a-zA-Z/]*)\*\*\s+compared\s+to\s+\*\*(\d+[smhdw])\s+ago\*\*/i;
const DATADOG_CURRENT_LINE_RE =
	/^\s*[-*]?\s*(?:Current\s+metric\s+(?:value|delta)|Current\s+value):\s*`?(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([%a-zA-Z/]*)`?\s*$/i;
const DATADOG_KV_CRIT_RE =
	/^\s*[-*]?\s*(?:Alert|Critical)\s+threshold:\s*`?(?:(>=|<=|>|<)\s*)?(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([%a-zA-Z/]*)`?\s*$/i;
const DATADOG_KV_WARN_RE =
	/^\s*[-*]?\s*Warn(?:ing)?\s+threshold:\s*`?(?:(>=|<=|>|<)\s*)?(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([%a-zA-Z/]*)`?\s*$/i;
const DATADOG_TWO_STAGE_RE =
	/^\s*[-*]?\s*(WARNING|WARN|CRITICAL|CRIT)\s+at\s+(more\s+than|greater\s+than\s+or\s+equal\s+to|greater\s+than|at\s+least|less\s+than\s+or\s+equal\s+to|less\s+than|at\s+most|>=|<=|>|<)\s+(-?\d+(?:,\d{3})*(?:\.\d+)?)(?:\s+([%a-zA-Z/]+))?(?:\s+(?:in|for|over|during)\s+((?:one|an?|\d+)\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w)))?/i;

function mapVerbalOperator(raw: string): VisualOperator {
	const norm = raw.toLowerCase().replace(/\s+/g, " ").trim();
	switch (norm) {
		case ">=":
		case "greater than or equal to":
		case "at least":
			return ">=";
		case ">":
		case "more than":
		case "greater than":
			return ">";
		case "<=":
		case "less than or equal to":
		case "at most":
			return "<=";
		default:
			return "<";
	}
}

function extractDatadogVisual(
	summary: string,
	input: FallbackAlertVisualInput,
): { matched: boolean; visual: TeamBridgeVisual | null } {
	if (DATADOG_SYNTHETIC_MONITOR_STATE_RE.test(summary)) {
		return { matched: true, visual: null };
	}

	const lines = summary.split("\n");
	let currentValue: number | undefined;
	let currentUnit = "";
	let kvCrit: { value: number; op: VisualOperator; unit: string } | undefined;
	let kvWarn: { value: number; op: VisualOperator; unit: string } | undefined;

	for (const line of lines) {
		const cur = DATADOG_CURRENT_LINE_RE.exec(line);
		if (cur && currentValue === undefined) {
			const val = parseFinite(cur[1]);
			const u = normalizeUnit(cur[2]);
			if (val !== null && u !== null) {
				currentValue = val;
				currentUnit = u;
			}
			continue;
		}
		const crit = DATADOG_KV_CRIT_RE.exec(line);
		if (crit && !kvCrit) {
			const val = parseFinite(crit[2]);
			const u = normalizeUnit(crit[3]);
			if (val !== null && u !== null) {
				kvCrit = {
					value: val,
					op: (crit[1] as VisualOperator | undefined) ?? ">",
					unit: u,
				};
			}
			continue;
		}
		const warn = DATADOG_KV_WARN_RE.exec(line);
		if (warn && !kvWarn) {
			const val = parseFinite(warn[2]);
			const u = normalizeUnit(warn[3]);
			if (val !== null && u !== null) {
				kvWarn = {
					value: val,
					op: (warn[1] as VisualOperator | undefined) ?? ">",
					unit: u,
				};
			}
		}
	}

	// 1. Datadog metric evaluation line
	const evalMatch = DATADOG_EVAL_LINE_RE.exec(summary);
	if (evalMatch) {
		const metric = evalMatch[1];
		const operator = evalMatch[2] as VisualOperator;
		const threshVal = parseFinite(evalMatch[3]);
		const unit = normalizeUnit(evalMatch[4]);
		const window = normalizeWindow(evalMatch[5]);
		if (threshVal !== null && unit !== null) {
			const finalUnit = unit || currentUnit || kvWarn?.unit || undefined;
			let cur = currentValue;
			if (
				cur !== undefined &&
				currentUnit &&
				finalUnit &&
				currentUnit !== finalUnit
			) {
				cur = convertValueToUnit(cur, currentUnit, finalUnit) ?? undefined;
			}
			const thresholds: TeamBridgeVisualThreshold[] = [];
			if (kvWarn) {
				if (kvWarn.unit && finalUnit && kvWarn.unit !== finalUnit) {
					const convertedWarn = convertValueToUnit(
						kvWarn.value,
						kvWarn.unit,
						finalUnit,
					);
					if (convertedWarn !== null) {
						thresholds.push({
							level: "warning",
							value: convertedWarn,
							operator: kvWarn.op,
						});
					}
				} else {
					thresholds.push({
						level: "warning",
						value: kvWarn.value,
						operator: kvWarn.op,
					});
				}
			}
			thresholds.push({ level: "critical", value: threshVal, operator });
			return {
				matched: true,
				visual: buildThresholdVisual({
					title: metric,
					metric,
					unit: finalUnit,
					window,
					currentValue: cur,
					breachedLevel: resolveBreachedLevel(cur, thresholds, input),
					thresholds,
				}),
			};
		}
	}

	// 2. Datadog change monitor line
	const changeMatch = DATADOG_CHANGE_LINE_RE.exec(summary);
	if (changeMatch) {
		const metric = changeMatch[1];
		const window = normalizeWindow(changeMatch[2]);
		const operator = changeMatch[3] as VisualOperator;
		const threshVal = parseFinite(changeMatch[4]);
		const unit = normalizeUnit(changeMatch[5]);
		if (threshVal !== null && unit !== null) {
			const finalUnit = unit || currentUnit || undefined;
			let cur = currentValue;
			if (
				cur !== undefined &&
				currentUnit &&
				finalUnit &&
				currentUnit !== finalUnit
			) {
				cur = convertValueToUnit(cur, currentUnit, finalUnit) ?? undefined;
			}
			const thresholds: TeamBridgeVisualThreshold[] = [
				{ level: "critical", value: threshVal, operator },
			];
			return {
				matched: true,
				visual: buildThresholdVisual({
					title: metric,
					metric,
					unit: finalUnit,
					window,
					currentValue: cur,
					breachedLevel: resolveBreachedLevel(cur, thresholds, input),
					thresholds,
				}),
			};
		}
	}

	// 3. Datadog line-anchored two-stage trigger lines (strip `: commentary` first!)
	let stageWarn: { th: TeamBridgeVisualThreshold; unit: string } | undefined;
	let stageCrit: { th: TeamBridgeVisualThreshold; unit: string } | undefined;
	let stageWindow: string | undefined;

	for (const line of lines) {
		const colonIdx = line.indexOf(":");
		const clause = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
		const m = DATADOG_TWO_STAGE_RE.exec(clause);
		if (!m) continue;
		const level = m[1].toUpperCase().startsWith("WARN")
			? "warning"
			: "critical";
		const operator = mapVerbalOperator(m[2]);
		const value = parseFinite(m[3]);
		if (value === null) continue;

		// Ensure unit token didn't accidentally capture `in|for|over|during`.
		let rawUnit: string | undefined = m[4];
		let rawWin: string | undefined = m[5];
		if (rawUnit && /^(?:in|for|over|during)$/i.test(rawUnit) && !rawWin) {
			const afterVal = clause.slice(clause.indexOf(m[3]) + m[3].length);
			const winFallback =
				/\b(?:in|for|over|during)\s+((?:one|an?|\d+)\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w))/i.exec(
					afterVal,
				);
			rawUnit = undefined;
			rawWin = winFallback?.[1];
		}

		const unit = normalizeUnit(rawUnit);
		if (rawUnit && unit === null) continue;
		const win = normalizeWindow(rawWin);
		if (win && !stageWindow) stageWindow = win;

		const entry = {
			th: { level, value, operator } as TeamBridgeVisualThreshold,
			unit: unit ?? "",
		};
		if (level === "warning" && !stageWarn) stageWarn = entry;
		if (level === "critical" && !stageCrit) stageCrit = entry;
	}

	if (stageWarn || stageCrit) {
		const targetUnit =
			stageCrit?.unit || stageWarn?.unit || currentUnit || undefined;
		let warnTh = stageWarn?.th;
		const critTh = stageCrit?.th;
		if (
			stageWarn &&
			stageCrit &&
			stageWarn.unit &&
			stageCrit.unit &&
			stageWarn.unit !== stageCrit.unit
		) {
			const convertedWarn = convertValueToUnit(
				stageWarn.th.value,
				stageWarn.unit,
				stageCrit.unit,
			);
			if (convertedWarn === null) {
				return { matched: true, visual: null };
			}
			warnTh = { ...stageWarn.th, value: convertedWarn };
		}
		let cur = currentValue;
		if (
			cur !== undefined &&
			currentUnit &&
			targetUnit &&
			currentUnit !== targetUnit
		) {
			cur = convertValueToUnit(cur, currentUnit, targetUnit) ?? undefined;
		}
		const thresholds: TeamBridgeVisualThreshold[] = [];
		if (warnTh) thresholds.push(warnTh);
		if (critTh) thresholds.push(critTh);
		const title = stripLeadingBrackets(input.title ?? "");
		return {
			matched: true,
			visual: buildThresholdVisual({
				title,
				unit: targetUnit,
				window: stageWindow,
				currentValue: cur,
				breachedLevel: resolveBreachedLevel(cur, thresholds, input),
				thresholds,
			}),
		};
	}

	// 4. Datadog Key-Value threshold lines (`Current value:` + `Alert threshold:`)
	if (kvCrit || kvWarn) {
		const targetUnit = kvCrit?.unit || kvWarn?.unit || currentUnit || undefined;
		let warnVal = kvWarn?.value;
		if (
			kvWarn &&
			kvCrit &&
			kvWarn.unit &&
			kvCrit.unit &&
			kvWarn.unit !== kvCrit.unit
		) {
			const convertedWarn = convertValueToUnit(
				kvWarn.value,
				kvWarn.unit,
				kvCrit.unit,
			);
			if (convertedWarn === null) {
				return { matched: true, visual: null };
			}
			warnVal = convertedWarn;
		}
		let cur = currentValue;
		if (
			cur !== undefined &&
			currentUnit &&
			targetUnit &&
			currentUnit !== targetUnit
		) {
			cur = convertValueToUnit(cur, currentUnit, targetUnit) ?? undefined;
		}
		const thresholds: TeamBridgeVisualThreshold[] = [];
		if (kvWarn && warnVal !== undefined) {
			thresholds.push({
				level: "warning",
				value: warnVal,
				operator: kvWarn.op,
			});
		}
		if (kvCrit) {
			thresholds.push({
				level: "critical",
				value: kvCrit.value,
				operator: kvCrit.op,
			});
		}
		const title = stripLeadingBrackets(input.title ?? "");
		return {
			matched: true,
			visual: buildThresholdVisual({
				title,
				unit: targetUnit,
				currentValue: cur,
				breachedLevel: resolveBreachedLevel(cur, thresholds, input),
				thresholds,
			}),
		};
	}

	return { matched: false, visual: null };
}

/* ---- P4: Strictly-Guarded Line-0 Summary Extractor ---------------------- */

// Pre-scan denylist patterns masked to spaces of identical length before clause
// regex matching so identifiers, versions, dates, HTTP status codes, pod hashes,
// and issue keys can never be parsed as thresholds while preserving original text
// offsets for clean metric title extraction.
const DENYLIST_PATTERNS: readonly RegExp[] = [
	/\b[0-9a-f]{32,}\b/gi, // 32+ hex IDs
	/\b\d{4}-\d{2}-\d{2}\b/g, // ISO dates
	/\b(?:ENG|INC|JIRA|OPS|SEC|SR|PR|MR)-\d+\b/gi, // Ticket / incident IDs
	/\b(?:Tier|SOC|ISO)\s+\d+\b/gi, // Tier 1, SOC 2
	/\b(?:prod|staging|stg|dev|qa|canary|prd|us|eu|ap|ca|sa|me|af)-(?:[a-z]+-)?\d+\b/gi, // prod-2, us-east-1
	/\/v\d+(?:\/[A-Za-z0-9_.-]+)*/gi, // URL paths like /v1/search-sync, /v2/checkout
	/\bp(?:50|75|90|95|99(?:\.9)?)\b/gi, // Latency percentiles
	/\bHTTP\s+[1-5]\d{2}\b|\b[1-5]\d{2}\s+(?:rate|error|errors|status|responses?)\b/gi, // HTTP status codes
	/-[a-f0-9]{7,10}-[a-z0-9]{5}\b/gi, // K8s ReplicaSet / pod hashes
	/\b[a-z][a-z0-9-]*-\d+\b/gi, // StatefulSet ordinals like loki-0, internal-postgres-1
	/\b\d{6,}\b/g, // 6+ digit bare IDs
];

function maskDenylistTokens(line: string): string {
	// Split on UTF-16 code units (not code points) so `RegExp.exec` indices
	// stay 1:1 with `line.slice(...)` even after astral surrogate pairs.
	const chars = line.split("");
	for (const pattern of DENYLIST_PATTERNS) {
		pattern.lastIndex = 0;
		let m = pattern.exec(line);
		while (m !== null) {
			for (let i = m.index; i < m.index + m[0].length; i += 1) {
				chars[i] = "_";
			}
			m = pattern.exec(line);
		}
	}
	return chars.join("");
}

const PASS_4A_RE =
	/^(.+?)\s+(?:is|at|=|:)\s+(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([%a-zA-Z/]+)\s*\(\s*(?:(?:alert|critical|warning|warn)\s+)?(?:threshold|limit)?\s*(>=|<=|>|<)\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([%a-zA-Z/]+)\s*\)(?:\s+(?:for|in|over|during)\s+(\d+\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w)))?\s*$/i;

const PASS_4B_RE =
	/^(.+?)\s+(exceeded|exceeds|breached|reached|crossed|dropped\s+below|fell\s+below)\s+(-?\d+(?:,\d{3})*(?:\.\d+)?)(?:\s+([%a-zA-Z/]+))?(?:\s+of\s+limit)?(?:\s+(?:in|for|over|during)\s+(\d+\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w)))?\s*$/i;

const PASS_4C_NOT_SUCCEEDED_RE =
	/(?:failed\s+or\s+)?(?:has\s+)?not\s+succeeded\s+(?:for|in)\s+(?:(>=|>)\s*)?(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i;

const PASS_4C_ABSENT_RE =
	/^(.+?)\s+(?:is\s+)?(?:absent|missing|stale|no\s+data)\s+(?:for|in)\s+(?:(>=|>)\s*)?(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i;

const PASS_4D_RE =
	/^(.+?)\s+(>=|<=|>|<)\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([%a-zA-Z/]+)(?:\s+of\s+limit)?(?:\s+(?:for|in|over|during)\s+(\d+\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w)))?\s*$/i;

function extractLine0Visual(
	summary: string,
	input: FallbackAlertVisualInput,
): TeamBridgeVisual | null {
	const firstSummaryLine = summary
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	const rawLine0 = firstSummaryLine || sanitizeAlertInline(input.title);
	if (!rawLine0) return null;

	// Strip leading `[bracket]` tags and trailing descriptive parentheticals like `(Traefik log)`.
	let line0 = stripLeadingBrackets(rawLine0);
	line0 = line0.replace(TRAILING_NOTE_PAREN_RE, "").trim();
	if (!line0) return null;

	const masked = maskDenylistTokens(line0);

	// Pass 4a: Explicit Current + Threshold Pair
	const m4a = PASS_4A_RE.exec(masked);
	if (m4a) {
		const curVal = parseFinite(m4a[2]);
		const curUnit = normalizeUnit(m4a[3]);
		const op = m4a[4] as VisualOperator;
		const thVal = parseFinite(m4a[5]);
		const thUnit = normalizeUnit(m4a[6]);
		const window = normalizeWindow(m4a[7]);
		if (curVal !== null && thVal !== null && curUnit && thUnit) {
			const convertedCur = convertValueToUnit(curVal, curUnit, thUnit);
			if (convertedCur !== null) {
				const rawTitle = line0.slice(0, m4a[1].length);
				const title = cleanMetricTitle(rawTitle);
				const thresholds: TeamBridgeVisualThreshold[] = [
					{ level: "critical", value: thVal, operator: op },
				];
				return buildThresholdVisual({
					title,
					unit: thUnit,
					window,
					currentValue: convertedCur,
					breachedLevel: resolveBreachedLevel(convertedCur, thresholds, input),
					thresholds,
				});
			}
		}
	}

	// Pass 4b: Explicit Breach Verb Clause (MUST run before 4d!)
	const m4b = PASS_4B_RE.exec(masked);
	if (m4b) {
		const verb = m4b[2].toLowerCase().replace(/\s+/g, " ");
		const val = parseFinite(m4b[3]);
		let rawUnit: string | undefined = m4b[4];
		let rawWin: string | undefined = m4b[5];

		// Guard: if `m4b[4]` matched a preposition (`in`/`for`/`over`/`during`), re-parse window.
		if (rawUnit && /^(?:in|for|over|during)$/i.test(rawUnit) && !rawWin) {
			const tail = masked.slice(m4b[1].length);
			const winMatch =
				/\b(?:in|for|over|during)\s+(\d+\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w))\s*$/i.exec(
					tail,
				);
			rawUnit = undefined;
			rawWin = winMatch?.[1];
		}

		const normalizedUnit = rawUnit ? normalizeUnit(rawUnit) : "count";
		if (val !== null && normalizedUnit) {
			const op: VisualOperator =
				verb === "dropped below" || verb === "fell below"
					? "<"
					: verb === "reached"
						? ">="
						: ">";
			const rawTitle = line0.slice(0, m4b[1].length);
			const title = cleanMetricTitle(rawTitle);
			const window = normalizeWindow(rawWin);
			const thresholds: TeamBridgeVisualThreshold[] = [
				{ level: "critical", value: val, operator: op },
			];
			return buildThresholdVisual({
				title,
				unit: normalizedUnit,
				window,
				breachedLevel: resolveBreachedLevel(undefined, thresholds, input),
				thresholds,
			});
		}
	}

	// Pass 4c: Absence / Staleness Duration Clause
	const m4cNot = PASS_4C_NOT_SUCCEEDED_RE.exec(masked);
	if (m4cNot) {
		const op: VisualOperator =
			(m4cNot[1] as VisualOperator | undefined) ?? ">=";
		const val = parseFinite(m4cNot[2]);
		const unit = normalizeUnit(m4cNot[3]);
		if (val !== null && unit) {
			const thresholds: TeamBridgeVisualThreshold[] = [
				{ level: "critical", value: val, operator: op },
			];
			return buildThresholdVisual({
				title: "Time since last success", // i18n: ignore wire-parity fallback visual title pinned by alert-visuals-vectors.json
				unit,
				breachedLevel: resolveBreachedLevel(undefined, thresholds, input),
				thresholds,
			});
		}
	}

	const m4cAbs = PASS_4C_ABSENT_RE.exec(masked);
	if (m4cAbs) {
		const op: VisualOperator =
			(m4cAbs[2] as VisualOperator | undefined) ?? ">=";
		const val = parseFinite(m4cAbs[3]);
		const unit = normalizeUnit(m4cAbs[4]);
		if (val !== null && unit) {
			const subject = cleanMetricTitle(line0.slice(0, m4cAbs[1].length));
			const title = /absence$/i.test(subject) ? subject : `${subject} absence`; // i18n: ignore wire-parity fallback visual title pinned by alert-visuals-vectors.json
			const thresholds: TeamBridgeVisualThreshold[] = [
				{ level: "critical", value: val, operator: op },
			];
			return buildThresholdVisual({
				title,
				unit,
				breachedLevel: resolveBreachedLevel(undefined, thresholds, input),
				thresholds,
			});
		}
	}

	// Pass 4d: Direct Comparison Operator Clause (REQUIRES explicit canonical unit!)
	const m4d = PASS_4D_RE.exec(masked);
	if (m4d) {
		const op = m4d[2] as VisualOperator;
		const val = parseFinite(m4d[3]);
		const unit = normalizeUnit(m4d[4]);
		const window = normalizeWindow(m4d[5]);
		if (val !== null && unit) {
			const rawTitle = line0.slice(0, m4d[1].length);
			const title = cleanMetricTitle(rawTitle);
			const thresholds: TeamBridgeVisualThreshold[] = [
				{ level: "critical", value: val, operator: op },
			];
			return buildThresholdVisual({
				title,
				unit,
				window,
				breachedLevel: resolveBreachedLevel(undefined, thresholds, input),
				thresholds,
			});
		}
	}

	return null;
}

/**
 * Deterministic fallback visual extractor for historical alerts lacking
 * server-supplied `alert_meta.visuals`. Returns `[]` whenever no verified
 * numeric/threshold pattern matches.
 */
export function extractFallbackAlertVisuals(
	input: FallbackAlertVisualInput,
): TeamBridgeVisual[] {
	const summary = sanitizeAlertMultiline(input.summary).trim();

	// P3a: CloudWatch NewStateReason (inside Generic or Alertmanager summaries)
	if (summary) {
		const cw = extractCloudWatchVisual(summary, input);
		if (cw) return [cw];
	}

	// P3b: Datadog boilerplate (eval line, change monitor, delta, KV, two-stage)
	if (summary) {
		const dd = extractDatadogVisual(summary, input);
		if (dd.matched) {
			return dd.visual ? [dd.visual] : [];
		}
	}

	// P4: Strictly-guarded Line-0 summary extractor
	const line0 = extractLine0Visual(summary, input);
	return line0 ? [line0] : [];
}

/**
 * Rule-only B2 anti-duplication guard (Unified Spec §5.1).
 *
 * Returns `true` when Zone 3's concise preview is a single-line statement that
 * merely repeats the rule-only `threshold` visual's metric, threshold condition,
 * and optional window — letting Zone 3 carry the clean headline while Zone 3.5
 * renders the structured metric + chip + window without verbatim repetition.
 * Always returns `false` when `conciseSummary` carries extra sentences or lines.
 */
export function isRuleOnlySummaryRedundant(
	conciseSummary: string,
	visual: TeamBridgeVisual,
): boolean {
	if (visual.kind !== "threshold" || visual.current_value !== undefined) {
		return false;
	}
	const trimmed = conciseSummary.trim();
	if (!trimmed || trimmed.includes("\n")) return false;
	// Extra human sentences (e.g. "Action needed: ...") must never be hidden.
	if (/[.!?]\s+\S/.test(trimmed)) return false;

	const extracted = extractLine0Visual(trimmed, { title: visual.title });
	if (
		!extracted ||
		extracted.kind !== "threshold" ||
		extracted.current_value !== undefined
	) {
		return false;
	}
	const a = extracted.thresholds[0];
	const b = visual.thresholds[0];
	if (!a || !b) return false;
	return (
		extracted.title.toLowerCase() === visual.title.toLowerCase() &&
		a.value === b.value &&
		(a.operator ?? ">") === (b.operator ?? ">") &&
		(extracted.unit ?? "") === (visual.unit ?? "") &&
		(extracted.window ?? "") === (visual.window ?? "")
	);
}
