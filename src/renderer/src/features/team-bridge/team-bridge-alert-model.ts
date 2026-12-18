/**
 * The ALERT CARD's read model (Team Integrations RFC §6.1, §10 item 4; design
 * D1/D2; copy finding C2 deferred from agent-server #463).
 *
 * WHY A PURE MODULE. The card is a projection of server-owned `alert_meta`
 * (`TeamBridgeAlertMeta`) whose every field is optional and open-vocabulary, so
 * the decisions - which severity, which status, what the claim strip says, which
 * links are safe to draw - are made here, where a node test can drive each arm
 * without a renderer. The component only paints what this returns.
 *
 * NOTHING HERE TRUSTS VENDOR TEXT WITH AUTHORITY (S-28, S-30, S-35). Labels and
 * link labels are written by whoever can influence a monitor, so they render as
 * plain text, and a link is drawn only when its URL is `https:` AND its parsed
 * hostname equals the host the hub verified - the visible host is the one the
 * click goes to.
 */

import type {
	TeamBridgeAlertMeta,
	TeamBridgeMessage,
	TeamBridgeVisual,
} from "../../../../shared/team-bridge-contract";
import {
	type AlertContext,
	type AlertTextRun,
	parseAlertResolutionBody,
	parseAlertRoot,
	parseAlertTextRuns,
	sanitizeAlertInline,
	sortAlertLabels,
	sortAlertLinks,
} from "./team-bridge-alert-parser";
import {
	extractFallbackAlertVisuals,
	isRuleOnlySummaryRedundant,
	sanitizeOrderedThresholds,
} from "./team-bridge-alert-visuals-extractor";

/** The hub's normalised vocabulary (agent-server `integrationhooks/normalize.go`). */
export const TEAM_BRIDGE_ALERT_SEVERITIES = [
	"sev1",
	"sev2",
	"sev3",
	"sev4",
] as const;
export type TeamBridgeAlertSeverity =
	| (typeof TEAM_BRIDGE_ALERT_SEVERITIES)[number]
	| "unknown";
export type TeamBridgeAlertStatus = "firing" | "mitigated" | "resolved";

/**
 * The 3px rail's ink (D2). Resolved overrides severity: a recovered sev1 must
 * stop reading as an emergency at a glance, while its SEV badge keeps the
 * history. Unknown severity is `inkDim`, never a guessed hue.
 */
export type TeamBridgeAlertTone =
	| "danger"
	| "warning"
	| "info"
	| "dim"
	| "success";

export type TeamBridgeAlertClaimView =
	/* Older hubs omit the block; that does not mean nobody holds the alert. */
	| { kind: "unreported" }
	| { kind: "unclaimed" }
	| {
			kind: "claimed" | "waiting" | "escalated";
			holder: string | null;
			owner: string | null;
			updatedAt: string | null;
			leaseExpiresAt: string | null;
	  };

export type TeamBridgeAlertLink = {
	label: string | null;
	host: string;
	url: string;
};

export type TeamBridgeAlertCardView = {
	severity: TeamBridgeAlertSeverity;
	status: TeamBridgeAlertStatus | "unknown";
	tone: TeamBridgeAlertTone;
	fireCount: number;
	lastFiredAt: string | null;
	/**
	 * When the hub saw the recovery, for a resolved card only (design D1): on-call
	 * must tell a recovery from a minute ago from one this morning without opening
	 * the thread. Null on any other status, so a stale `resolved_at` left on a
	 * re-fired root can never claim a recovery the badge does not.
	 */
	resolvedAt: string | null;
	isTest: boolean;
	/**
	 * A group card: one claimable root for a burst (`storm`, PR 2d). Null for
	 * every non-storm root, whatever its `grouped_count` says (review R1).
	 */
	group: { total: number; resolved: number } | null;
	/**
	 * Non-storm vendor batch count (`storm !== true && grouped_count > 1`), e.g.
	 * Alertmanager grouping 2 alerts under one firing root. Null for single
	 * alerts and storm roots.
	 */
	batchCount: number | null;
	context: AlertContext;
	headline: string;
	ruleSubtitle: string | null;
	conciseSummary: string;
	conciseSummaryRuns: AlertTextRun[];
	fullSummary: string;
	fullSummaryRuns: AlertTextRun[];
	hasHiddenBody: boolean;
	isProd: boolean;
	bodyWithheld: boolean;
	labels: { key: string; value: string }[];
	links: TeamBridgeAlertLink[];
	visuals: TeamBridgeVisual[];
	/**
	 * True when Zone 3's single-line preview merely duplicates a single rule-only
	 * B2 threshold visual (Unified Spec §5.1). Kept separate from `conciseSummary`
	 * so parser parity tests continue reading the untouched summary string.
	 */
	suppressRedundantSummary: boolean;
	fingerprint: string | null;
	claim: TeamBridgeAlertClaimView;
};

const SEVERITY_SET = new Set<string>(TEAM_BRIDGE_ALERT_SEVERITIES);

export function alertSeverity(
	value: string | undefined,
): TeamBridgeAlertSeverity {
	const v = value?.trim().toLowerCase() ?? "";
	return SEVERITY_SET.has(v) ? (v as TeamBridgeAlertSeverity) : "unknown";
}

/*
 * `mitigated` is forward-compatibility only: the hub's vocabulary today is
 * `firing`/`resolved` (agent-server `integrationhooks/normalize.go`), so no
 * served payload reaches that arm yet (review R4).
 */
export function alertStatus(
	value: string | undefined,
): TeamBridgeAlertStatus | "unknown" {
	const v = value?.trim().toLowerCase();
	return v === "firing" || v === "mitigated" || v === "resolved"
		? v
		: "unknown";
}

export function alertTone(
	severity: TeamBridgeAlertSeverity,
	status: TeamBridgeAlertStatus | "unknown",
): TeamBridgeAlertTone {
	if (status === "resolved") return "success";
	switch (severity) {
		case "sev1":
			return "danger";
		case "sev2":
			return "warning";
		case "sev3":
			return "info";
		default:
			return "dim";
	}
}

/**
 * A link the card may draw, or null. `https:` only, credentials refused, and the
 * URL's own hostname must equal the hub-verified `host` (case-insensitive) - so
 * "Open on app.datadoghq.com" can never open somewhere else.
 */
export function safeAlertLink(link: {
	label?: string;
	host: string;
	url: string;
}): TeamBridgeAlertLink | null {
	let parsed: URL;
	try {
		parsed = new URL(link.url);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:") return null;
	if (parsed.username || parsed.password) return null;
	const host = link.host.trim().toLowerCase();
	if (!host || parsed.hostname.toLowerCase() !== host) return null;
	const label = sanitizeAlertInline(link.label);
	return { label: label ? label : null, host, url: parsed.toString() };
}

function claimView(meta: TeamBridgeAlertMeta): TeamBridgeAlertClaimView {
	const summary = meta.claim_summary;
	if (!summary) return { kind: "unreported" };
	if (summary.state === "released" || summary.state === "expired")
		return { kind: "unclaimed" };
	if (summary.state !== "held") return { kind: "unreported" };

	const text = (value: string | undefined) =>
		sanitizeAlertInline(value) || null;
	return {
		kind: summary.waiting_approval === true ? "waiting" : "claimed",
		holder: text(summary.holder_name),
		owner: text(summary.owner_name),
		updatedAt: text(summary.updated_at),
		// The hub owns claim state; the lease timestamp isn't a client clock gate.
		leaseExpiresAt: summary.lease_expires_at ?? null,
	};
}

function sanitizeVisualString(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const cleaned = sanitizeAlertInline(value);
	return cleaned ? cleaned : undefined;
}

/**
 * Strip control and bidi-override characters from every displayable vendor
 * string inside a wire-supplied visual (S-28 defense in depth).
 */
function sanitizeAlertVisual(
	visual: TeamBridgeVisual,
): TeamBridgeVisual | null {
	const title = sanitizeAlertInline(visual.title);
	if (!title) return null;
	const subtitle = sanitizeVisualString(visual.subtitle);
	const unit = sanitizeVisualString(visual.unit);
	const window = sanitizeVisualString(visual.window);
	const metric = sanitizeVisualString(visual.metric);

	const sanitizeThresholds = (
		thresholds:
			| Extract<TeamBridgeVisual, { kind: "threshold" }>["thresholds"]
			| undefined,
	) => {
		if (!thresholds) return undefined;
		const cleaned = sanitizeOrderedThresholds(
			thresholds.map((th) => ({
				...th,
				label: sanitizeVisualString(th.label),
			})),
		);
		return cleaned.length > 0 ? cleaned : undefined;
	};

	switch (visual.kind) {
		case "timeseries": {
			const labels = visual.labels?.map((label) => sanitizeAlertInline(label));
			if (labels?.some((label) => label.length === 0)) return null;
			return {
				...visual,
				title,
				subtitle,
				unit,
				window,
				metric,
				labels,
				series: visual.series.map((s) => ({
					...s,
					label: sanitizeAlertInline(s.label),
				})),
				thresholds: sanitizeThresholds(visual.thresholds),
			};
		}
		case "threshold": {
			const thresholds = sanitizeThresholds(visual.thresholds);
			if (!thresholds || thresholds.length === 0) return null;
			return {
				...visual,
				title,
				subtitle,
				unit,
				window,
				metric,
				thresholds,
			};
		}
		case "bar":
			return {
				...visual,
				title,
				subtitle,
				unit,
				window,
				metric,
				items: visual.items
					.map((item) => ({
						...item,
						label: sanitizeAlertInline(item.label),
					}))
					.filter((item) => item.label.length > 0),
				thresholds: sanitizeThresholds(visual.thresholds),
			};
		case "metrics":
			return {
				...visual,
				title,
				subtitle,
				unit,
				window,
				metric,
				stats: visual.stats
					.map((stat) => ({
						...stat,
						label: sanitizeAlertInline(stat.label),
						unit: sanitizeVisualString(stat.unit),
						delta_label: sanitizeVisualString(stat.delta_label),
					}))
					.filter((stat) => stat.label.length > 0),
			};
	}
}

function resolveAlertVisuals(
	meta: TeamBridgeAlertMeta,
	parsed: ReturnType<typeof parseAlertRoot> | null,
	bodyWithheld: boolean,
): TeamBridgeVisual[] {
	// H3 strict invariant: withheld roots leak zero structured or extracted visuals.
	if (bodyWithheld) return [];
	if (meta.visuals && meta.visuals.length > 0) {
		const cleaned: TeamBridgeVisual[] = [];
		for (const item of meta.visuals) {
			const sanitized = sanitizeAlertVisual(item);
			if (!sanitized) continue;
			if (sanitized.kind === "bar" && sanitized.items.length === 0) continue;
			if (sanitized.kind === "metrics" && sanitized.stats.length === 0)
				continue;
			cleaned.push(sanitized);
		}
		return cleaned.slice(0, 4);
	}
	if (meta.storm === true || !parsed) return [];
	return extractFallbackAlertVisuals({
		source: meta.source,
		severity: meta.severity,
		status: meta.status,
		title: parsed.rawTitle || parsed.headline,
		summary: parsed.rawSummary,
	});
}

/**
 * The authoritative alert summary is only on an integration-origin ROOT with
 * `alert_meta`. A reply never supplies this view, even in an alert thread.
 */
export function teamBridgeAlertCard(
	message: Pick<
		TeamBridgeMessage,
		"origin" | "alert_meta" | "thread_root_id" | "body"
	>,
): TeamBridgeAlertCardView | null {
	const meta = message.alert_meta;
	if (!meta || message.origin !== "integration" || message.thread_root_id)
		return null;
	const severity = alertSeverity(meta.severity);
	const status = alertStatus(meta.status);
	/*
	 * GROUP ONLY ON `storm === true` (review R1). The hub clamps `grouped_count`
	 * to >= 1 and writes it on EVERY root (agent-server `normalize.go`,
	 * `hookWriter.meta`, no omitempty), and only storm groups ever increment
	 * `group_resolved_count`. So `grouped_count: 1` is the ordinary single-alert
	 * shape; reading it as a group printed "1 alert, 0 resolved" and hid "Fired 4
	 * times" on every real card. Non-storm roots with `grouped_count > 1` (e.g.
	 * Alertmanager grouped notifications) surface via `batchCount` instead.
	 */
	const total = Math.max(meta.grouped_count ?? 0, 0);
	const group =
		meta.storm === true
			? {
					total,
					/* Clamped: a count above the total is a hub race, never "5 of 4". */
					resolved: Math.min(meta.group_resolved_count ?? 0, total),
				}
			: null;
	const batchCount = meta.storm !== true && total > 1 ? total : null;
	const key = sanitizeAlertInline(meta.incident_key);
	const bodyWithheld = message.body === null;

	const seenUrls = new Set<string>();
	const safeLinks: TeamBridgeAlertLink[] = [];
	for (const row of meta.links ?? []) {
		if (!row) continue;
		const verified = safeAlertLink(row);
		if (!verified || seenUrls.has(verified.url)) continue;
		seenUrls.add(verified.url);
		safeLinks.push(verified);
	}

	const parsed = bodyWithheld ? null : parseAlertRoot(message.body, meta);
	const visuals = resolveAlertVisuals(meta, parsed, bodyWithheld);
	const suppressRedundantSummary = Boolean(
		!bodyWithheld &&
			parsed &&
			!parsed.hasHiddenBody &&
			visuals.length === 1 &&
			isRuleOnlySummaryRedundant(parsed.conciseSummary, visuals[0]),
	);

	return {
		severity,
		status,
		tone: alertTone(severity, status),
		fireCount: Math.max(meta.fire_count ?? 1, 1),
		lastFiredAt: meta.last_fired_at ?? meta.first_fired_at ?? null,
		resolvedAt: status === "resolved" ? (meta.resolved_at ?? null) : null,
		isTest: meta.is_test === true,
		group,
		batchCount,
		context: parsed?.context ?? {},
		headline: parsed?.headline ?? "",
		ruleSubtitle: parsed?.ruleSubtitle ?? null,
		conciseSummary: parsed?.conciseSummary ?? "",
		conciseSummaryRuns: parsed ? parseAlertTextRuns(parsed.conciseSummary) : [],
		fullSummary: parsed?.fullSummary ?? "",
		fullSummaryRuns: parsed ? parseAlertTextRuns(parsed.fullSummary) : [],
		hasHiddenBody: parsed?.hasHiddenBody ?? false,
		isProd: parsed?.isProd ?? false,
		bodyWithheld,
		labels: bodyWithheld ? [] : sortAlertLabels(meta.labels),
		links: bodyWithheld ? [] : sortAlertLinks(safeLinks),
		visuals,
		suppressRedundantSummary,
		fingerprint: key ? key : null,
		claim: claimView(meta),
	};
}

export type TeamBridgeAlertResolutionView = {
	variant: "resolution";
	postedAt: string;
	body: string;
	runs: AlertTextRun[];
};

const RESOLUTION_PREFIX = "[RESOLVED] ";

/**
 * Legacy hook recovery replies have no wire discriminator (`RenderResolved`
 * in agent-server integrationhooks/render.go). Require the open thread's
 * actual alert root and matching integration sender before styling its marker.
 * The same app could post matching text itself: this is presentation only,
 * never authoritative incident status, severity or available actions.
 */
export function teamBridgeAlertResolution(
	message: TeamBridgeMessage,
	root: TeamBridgeMessage | null | undefined,
): TeamBridgeAlertResolutionView | null {
	if (
		!root ||
		root.body === null ||
		root.thread_root_id ||
		root.origin !== "integration" ||
		root.sender.kind !== "integration" ||
		// All hook alert roots carry an incident key. The fail-soft contract
		// can also parse an empty `alert_meta` object; that is not evidence.
		!root.alert_meta?.incident_key?.trim() ||
		message.id === root.id ||
		message.thread_root_id !== root.id ||
		message.conversation_id !== root.conversation_id ||
		message.origin !== "integration" ||
		message.sender.kind !== "integration" ||
		message.sender.account_id !== root.sender.account_id ||
		!message.body?.startsWith(RESOLUTION_PREFIX)
	) {
		return null;
	}
	const parsed = parseAlertResolutionBody(
		message.body.slice(RESOLUTION_PREFIX.length),
	);
	return parsed.body.trim()
		? {
				variant: "resolution",
				postedAt: message.created_at,
				body: parsed.body,
				runs: parsed.runs,
			}
		: null;
}

/** `7a3c9f…e1d2`: enough to match a vendor's id by eye, short enough for line D. */
export function shortFingerprint(value: string): string {
	return value.length <= 12 ? value : `${value.slice(0, 6)}…${value.slice(-4)}`;
}
