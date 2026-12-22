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

import {
	TEAM_BRIDGE_SECURITY_SEVERITIES,
	type TeamBridgeAlertMeta,
	type TeamBridgeMessage,
	type TeamBridgeSecurityBlock,
	type TeamBridgeSecurityGroup,
	type TeamBridgeSecurityKind,
	type TeamBridgeSecuritySeverity,
	type TeamBridgeVisual,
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

export type TeamBridgeAlertFindingView = {
	/** The advisory/rule/issue id, else the title: what the reader looks up. */
	id: string;
	title: string | null;
	severity: TeamBridgeSecuritySeverity | null;
	link: TeamBridgeAlertLink | null;
};

export type TeamBridgeAlertTargetView = {
	/** Null when the source sent no usable name; the row still renders. */
	name: string | null;
	link: TeamBridgeAlertLink | null;
	severity: TeamBridgeSecuritySeverity | null;
	actionable: boolean | null;
	findingCount: number | null;
	reason: string | null;
	findings: TeamBridgeAlertFindingView[];
	/** Marked not actionable by the source: folded, never dropped. */
	informationalFindings: TeamBridgeAlertFindingView[];
};

/** `alert_meta.security` as the card draws it. Null fields are not drawn. */
export type TeamBridgeAlertSecurityView = {
	counts: {
		findings: number | null;
		targets: number | null;
		actionable: number | null;
		informational: number | null;
		unlisted: number | null;
	};
	severities: { severity: TeamBridgeSecuritySeverity; count: number }[];
	/** What the listed targets are, or `other` when they differ. */
	kind: TeamBridgeSecurityKind;
	targets: TeamBridgeAlertTargetView[];
	informationalTargets: TeamBridgeAlertTargetView[];
	raw: string | null;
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
	/** Scanner findings; null without a readable block or on a withheld body. */
	security: TeamBridgeAlertSecurityView | null;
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

/* ---- Security findings (`alert_meta.security`) -------------------------- */

/** Critical first; unrated last, since an unknown is not evidence of urgency. */
const severityRank = (severity: TeamBridgeSecuritySeverity | null): number =>
	TEAM_BRIDGE_SECURITY_SEVERITIES.indexOf(severity ?? "unknown");

/** Actionable, then unstated, then informational. */
const actionableRank = (actionable: boolean | null): number =>
	actionable === null ? 1 : actionable ? 0 : 2;

/** A claimed total worth printing: absent and zero both draw nothing. */
const claimed = (count: number | undefined): number | null => count || null;

/**
 * Same gate as every other card link. The block carries no hub-verified host, so
 * the authority shown is the URL's own: what the reader sees is where the click
 * goes, including a non-default port (`hostname` drops it).
 */
function securityLink(url: string | undefined): TeamBridgeAlertLink | null {
	if (!url) return null;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	const link = safeAlertLink({ host: parsed.hostname, url });
	return link ? { ...link, host: parsed.host.toLowerCase() } : null;
}

function securityTarget(
	group: TeamBridgeSecurityGroup,
	blockActionable: boolean | undefined,
): TeamBridgeAlertTargetView | null {
	/* "Not actionable" covers everything under it that does not say otherwise.
	   "Actionable" does not: it only promises that something in there is. A
	   finding marked actionable outranks a contradicting group, so contradictory
	   metadata can never fold work out of sight. */
	const actionable = group.findings?.some((finding) => finding.actionable)
		? true
		: (group.actionable ?? (blockActionable === false ? false : null));
	const findings: TeamBridgeAlertFindingView[] = [];
	const informationalFindings: TeamBridgeAlertFindingView[] = [];
	const ranked = (group.findings ?? []).map((finding) => ({
		finding,
		actionable: finding.actionable ?? (actionable === false ? false : null),
	}));
	ranked.sort(
		(a, b) =>
			actionableRank(a.actionable) - actionableRank(b.actionable) ||
			severityRank(a.finding.severity ?? null) -
				severityRank(b.finding.severity ?? null),
	);
	for (const { finding, actionable: findingActionable } of ranked) {
		const id = sanitizeAlertInline(finding.id);
		const title = sanitizeAlertInline(finding.title);
		if (!id && !title) continue;
		(findingActionable === false && actionable !== false
			? informationalFindings
			: findings
		).push({
			id: id || title,
			title: id && title ? title : null,
			severity: finding.severity ?? null,
			link: securityLink(finding.url),
		});
	}
	const name = sanitizeAlertInline(group.name) || null;
	const reason = sanitizeAlertInline(group.reason) || null;
	const findingCount = claimed(group.finding_count);
	/* The row reads as "highest severity", so a listed finding may raise it: a
	   target must never look milder than a finding printed beneath it. */
	const severity =
		[group.severity, ...ranked.map((row) => row.finding.severity)]
			.filter((value) => value !== undefined)
			.sort((a, b) => severityRank(a) - severityRank(b))[0] ?? null;
	if (
		!name &&
		!reason &&
		!severity &&
		findingCount === null &&
		findings.length + informationalFindings.length === 0
	)
		return null;
	return {
		name,
		link: securityLink(group.url),
		severity,
		actionable,
		findingCount,
		reason,
		findings,
		informationalFindings,
	};
}

/** Pretty JSON is at most a few times the hub's 4 KiB canonical cap. */
const RAW_METADATA_MAX_CHARS = 32_768;
/**
 * Checked BEFORE stringifying: an out-of-contract `raw` can be nested deeply
 * enough to overflow the stack in `JSON.stringify`, or wide enough to allocate
 * far past the character cap, so the throw must cost only `raw`, never the render.
 */
const RAW_METADATA_MAX_DEPTH = 64;
const RAW_METADATA_MAX_NODES = 4_096;
const RAW_INVISIBLE_RE = /(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function rawWithinBounds(raw: unknown): boolean {
	const stack: { value: unknown; depth: number }[] = [{ value: raw, depth: 0 }];
	let nodes = 0;
	while (stack.length > 0) {
		const next = stack.pop();
		if (!next) break;
		nodes += 1;
		if (nodes > RAW_METADATA_MAX_NODES) return false;
		if (next.depth > RAW_METADATA_MAX_DEPTH) return false;
		const { value } = next;
		if (typeof value === "string") {
			if (value.length > RAW_METADATA_MAX_CHARS) return false;
			continue;
		}
		if (value === null || typeof value !== "object") continue;
		if (Array.isArray(value)) {
			for (const item of value)
				stack.push({ value: item, depth: next.depth + 1 });
			continue;
		}
		for (const [key, item] of Object.entries(value)) {
			if (key.length > RAW_METADATA_MAX_CHARS) return false;
			stack.push({ value: item, depth: next.depth + 1 });
		}
	}
	return true;
}

/**
 * The scanner's own metadata as inert text. Invisible and direction-changing
 * characters print as their JSON escapes instead of being stripped: this is the
 * view a reader opens to see exactly what was sent.
 */
function securityRaw(raw: unknown): string | null {
	if (raw === undefined || raw === null) return null;
	if (!rawWithinBounds(raw)) return null;
	if (typeof raw === "object" && Object.keys(raw).length === 0) return null;
	let text: string | undefined;
	try {
		text = JSON.stringify(raw, null, 2);
	} catch {
		return null;
	}
	if (!text || text.length > RAW_METADATA_MAX_CHARS) return null;
	return text.replace(RAW_INVISIBLE_RE, (char) =>
		Array.from(
			{ length: char.length },
			(_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`,
		).join(""),
	);
}

function securityView(
	block: TeamBridgeSecurityBlock | undefined,
): TeamBridgeAlertSecurityView | null {
	if (!block) return null;
	const { counts, severity_counts: severityCounts } = block;
	const targets = (block.groups ?? [])
		.map((group) => securityTarget(group, block.actionable))
		.filter((target) => target !== null)
		.sort(
			(a, b) =>
				actionableRank(a.actionable) - actionableRank(b.actionable) ||
				severityRank(a.severity) - severityRank(b.severity) ||
				(b.findingCount ?? 0) - (a.findingCount ?? 0),
		);
	const kinds = new Set((block.groups ?? []).map((group) => group.kind));
	const view: TeamBridgeAlertSecurityView = {
		counts: {
			findings: claimed(counts?.findings),
			targets: claimed(counts?.targets),
			actionable: claimed(counts?.actionable),
			informational: claimed(counts?.informational),
			unlisted: claimed(counts?.unlisted),
		},
		severities: TEAM_BRIDGE_SECURITY_SEVERITIES.flatMap((severity) => {
			const count = claimed(severityCounts?.[severity]);
			return count === null ? [] : [{ severity, count }];
		}),
		kind: (kinds.size === 1 && [...kinds][0]) || "other",
		targets: targets.filter((target) => target.actionable !== false),
		informationalTargets: targets.filter(
			(target) => target.actionable === false,
		),
		raw: securityRaw(block.raw),
	};
	/* A block whose every leaf was unreadable must not cost the reader the body
	   it would have replaced. */
	const empty =
		targets.length === 0 &&
		view.severities.length === 0 &&
		view.raw === null &&
		Object.values(view.counts).every((count) => count === null);
	return empty ? null : view;
}

/**
 * The hub appends the block's text copy to the root body (`withSecurity` in
 * `agent-server` `integrationhooks/render.go`), one `Security: ` line per line
 * of block text, so the screener reads what a person reads. It also escapes a
 * sender's own `Security:` colon (`breakSecurityPrefix`), so only a trailing
 * run of such lines is the mirror. The card draws the structured block, so it
 * drops that run and keeps every prose line before it — the body can carry more
 * of the summary than the 500-rune `alert_meta.summary` copy.
 */
const SECURITY_MIRROR_PREFIX = "Security: ";

function stripSecurityMirror(body: string | null): string | null {
	if (body === null) return null;
	const lines = body.split("\n");
	let end = lines.length;
	while (end > 0) {
		const line = lines[end - 1];
		if (line.startsWith(SECURITY_MIRROR_PREFIX)) {
			end -= 1;
			continue;
		}
		/* A blank line between the prose and the mirror belongs to the mirror. */
		if (end < lines.length && line.trim() === "") {
			end -= 1;
			continue;
		}
		break;
	}
	return end === lines.length ? body : lines.slice(0, end).join("\n");
}

/**
 * The authoritative alert summary is only on an integration-origin ROOT with
 * `alert_meta`. A reply never supplies this view, even in an alert thread: the
 * hub sends replies with no `alert_meta` (`hookWriter.appendWake` passes nil),
 * so a security block attached to a re-notification or resolution has no
 * structured block to draw and reaches the reader as the hub's own readable
 * `Security: ` mirror lines in the reply body.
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

	const security = bodyWithheld ? null : securityView(meta.security);
	const parsed = bodyWithheld
		? null
		: parseAlertRoot(
				security ? stripSecurityMirror(message.body) : message.body,
				meta,
			);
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
		security,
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
