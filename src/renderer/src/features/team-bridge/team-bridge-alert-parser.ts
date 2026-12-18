/**
 * Pure, zero-dependency parser & cleaner for Team Bridge alert cards.
 *
 * WHY A ZERO-DEP MODULE. Desktop (`local-operator-ui`) and Mobile
 * (`local-operator-mobile`) run the exact same deterministic extraction and
 * cleaning algorithm pinned against byte-identical golden vectors
 * (`alert-parser-vectors.json`). Keeping this file free of framework/DOM/Zod
 * imports ensures both runtimes and node tests execute identical logic.
 *
 * SECURITY INVARIANT (S-5, S-28, S-30, S-35). Vendor text never has markup,
 * link, image, or mention authority. All displayed vendor strings strip format
 * and control characters (`[\p{Cc}\p{Cf}]`, preserving `\u2060` in multiline
 * mention neutralization), and `parseAlertTextRuns` emits ONLY inert `text`,
 * `strong`, and `code` spans.
 */

export type AlertLabel = {
	key: string;
	value: string;
};

export type AlertLinkInput = {
	label?: string | null;
	host: string;
	url: string;
};

export type AlertWireContext = {
	service?: string;
	environment?: string;
	cluster?: string;
	region?: string;
	namespace?: string;
	resource?: string;
	resource_kind?: string;
	rule?: string;
	team?: string;
	feature?: string;
};

export type AlertContext = {
	service?: string;
	environment?: string;
	cluster?: string;
	region?: string;
	namespace?: string;
	resource?: string;
	resourceKind?: string;
	rule?: string;
	team?: string;
	feature?: string;
};

export type AlertTextRun =
	| { kind: "text"; text: string }
	| { kind: "strong"; text: string }
	| { kind: "code"; text: string };

export type AlertRootInputMeta = {
	source?: string;
	app_name?: string;
	severity?: string;
	status?: string;
	storm?: boolean;
	title?: string;
	summary?: string;
	context?: AlertWireContext;
	labels?: readonly (AlertLabel | null)[];
	links?: readonly (AlertLinkInput | null)[];
	visuals?: readonly ({ title?: string } | null)[];
};

export type CleanedAlertSummary = {
	conciseSummary: string;
	fullSummary: string;
	hasHiddenBody: boolean;
};

export type ParsedAlertRoot = {
	context: AlertContext;
	headline: string;
	ruleSubtitle: string | null;
	conciseSummary: string;
	fullSummary: string;
	hasHiddenBody: boolean;
	isProd: boolean;
	rawTitle: string;
	rawSummary: string;
};

/* ---- Sanitization & RenderRoot unescaping ------------------------------- */

const INLINE_CONTROL_RE = /[\p{Cc}\p{Cf}]/gu;
const INLINE_WS_RE = /[\r\n\t]+/g;
const MULTILINE_CONTROL_RE = /(?![\n\t\u2060])[\p{Cc}\p{Cf}]/gu;
const CRLF_RE = /\r\n?/g;
const HUB_ESCAPE_RE = /\\([\\`*_{}[\]()#+\-.!|~><])/g;
const WHITESPACE_RE = /\s/;
const ALL_WHITESPACE_RE = /\s+/g;
const NON_ALNUM_RE = /[^a-z0-9]/g;
const EXCESS_NEWLINES_RE = /\n{3,}/g;
const PARAGRAPH_SPLIT_RE = /\n{2,}/;
const LINK_HOST_SPLIT_RE = /,\s*/;

/** Strip control and bidi-override characters from single-line vendor strings. */
export function sanitizeAlertInline(value: string | undefined | null): string {
	if (!value) return "";
	return value.replace(INLINE_WS_RE, " ").replace(INLINE_CONTROL_RE, "").trim();
}

/**
 * Strip control and bidi-override characters from multi-line vendor text while
 * preserving `\n`, `\t`, and word-joiner (`\u2060`) used by `RenderRoot` to
 * neutralize `@` mentions.
 */
export function sanitizeAlertMultiline(
	value: string | undefined | null,
): string {
	if (!value) return "";
	return value.replace(CRLF_RE, "\n").replace(MULTILINE_CONTROL_RE, "");
}

/** Reverse single-pass `RenderRoot` / `RenderResolved` backslash escapes. */
export function unescapeHubMarkdown(value: string): string {
	return value.replace(HUB_ESCAPE_RE, "$1");
}

/* ---- Environment & context extraction (§3.1) ---------------------------- */

const PROD_ENV_RE = /^(?:prod(?:uction)?|prd)(?:[-_][a-z0-9-]+)?$/i;
const STRICT_ENV_RE =
	/^(?:prod(?:uction)?|prd|staging|stg|qa|dev(?:elopment)?|sandbox|preprod|uat|canary)(?:[-_][a-z0-9-]+)?$/i;
const ORTHOGONAL_ROLLOUT_RE = /^(?:canary|blue|green|preview)$/i;

const SIDECAR_CONTAINERS = new Set([
	"istio-proxy",
	"envoy",
	"linkerd-proxy",
	"otel-collector",
	"fluent-bit",
	"vector",
	"datadog-agent",
	"cloud-sql-proxy",
	"vault-agent",
	"permit-renewer",
	"main",
	"app",
	"server",
	"worker",
	"web",
	"proxy",
	"init",
]);

const POD_RS_SUFFIX_RE = /-[a-f0-9]{7,10}-[bcdfghjklmnpqrstvwxz2456789]{5}$/;
const POD_CRONJOB_SUFFIX_RE = /-\d{7,10}-[a-z0-9]{5}$/;
const POD_DS_SUFFIX_RE = /-[bcdfghjklmnpqrstvwxz2456789]{5}$/;
const POD_STS_SUFFIX_RE = /-\d{1,3}$/;

export function isProdEnvironment(env: string | undefined | null): boolean {
	const cleaned = sanitizeAlertInline(env);
	return cleaned.length > 0 && PROD_ENV_RE.test(cleaned);
}

function stripK8sPodSuffix(pod: string): string {
	for (const re of [
		POD_RS_SUFFIX_RE,
		POD_CRONJOB_SUFFIX_RE,
		POD_DS_SUFFIX_RE,
		POD_STS_SUFFIX_RE,
	]) {
		const stripped = pod.replace(re, "");
		if (stripped !== pod && stripped.length >= 2) {
			return stripped;
		}
	}
	return pod;
}

const RESOURCE_CANDIDATES: readonly {
	keys: readonly string[];
	kind: string;
}[] = [
	{ keys: ["kube_cronjob", "cronjob"], kind: "cronjob" },
	{
		keys: ["dimension_queuename", "queue", "queue_name", "sqs_queue"],
		kind: "queue",
	},
	{ keys: ["scraper", "scraper_name", "scraper_group"], kind: "scraper" },
	{ keys: ["pod", "pod_name", "kube_pod_name"], kind: "pod" },
	{
		keys: ["container", "container_name", "kube_container_name"],
		kind: "container",
	},
	{
		keys: [
			"deployment",
			"kube_deployment",
			"statefulset",
			"daemonset",
			"job_name",
			"kube_job",
		],
		kind: "workload",
	},
	{
		keys: ["dimension_dbinstanceidentifier", "db_instance", "database", "db"],
		kind: "db",
	},
	{ keys: ["host", "hostname", "node", "kube_node", "instance"], kind: "host" },
	{ keys: ["resource", "target"], kind: "" },
];

export function extractAlertContext(
	labels: readonly (AlertLabel | null)[] | undefined,
): AlertContext {
	if (!labels || labels.length === 0) return {};

	const map = new Map<string, string>();
	for (const row of labels) {
		if (!row) continue;
		const k = sanitizeAlertInline(row.key).toLowerCase();
		const v = sanitizeAlertInline(row.value);
		if (k && v && !map.has(k)) {
			map.set(k, v);
		}
	}
	if (map.size === 0) return {};

	const firstOf = (...keys: string[]): string | undefined => {
		for (const k of keys) {
			const v = map.get(k);
			if (v) return v;
		}
		return undefined;
	};

	const ctx: AlertContext = {};

	// 1. environment (with rollout refinement and strict guard on rollout/stage)
	const rollout = map.get("rollout");
	const explicitEnv = firstOf("environment", "env");
	if (explicitEnv) {
		if (
			rollout &&
			!ORTHOGONAL_ROLLOUT_RE.test(rollout) &&
			(rollout.toLowerCase().startsWith(`${explicitEnv.toLowerCase()}-`) ||
				rollout.toLowerCase().startsWith(`${explicitEnv.toLowerCase()}_`))
		) {
			ctx.environment = rollout;
		} else {
			ctx.environment = explicitEnv;
		}
	} else if (rollout && STRICT_ENV_RE.test(rollout)) {
		ctx.environment = rollout;
	} else {
		const fallbackEnv = firstOf(
			"deployment_environment",
			"deploy_env",
			"dd_env",
			"kube_env",
		);
		if (fallbackEnv) {
			ctx.environment = fallbackEnv;
		} else {
			const stage = map.get("stage");
			if (stage && STRICT_ENV_RE.test(stage)) {
				ctx.environment = stage;
			}
		}
	}

	// 2. service (with sidecar guard and K8s pod suffix stripping)
	const hasPodOrJob = Boolean(
		firstOf(
			"pod",
			"pod_name",
			"kube_pod_name",
			"kube_cronjob",
			"cronjob",
			"job_name",
			"job",
			"kube_job",
		),
	);
	let service = firstOf(
		"service",
		"service_name",
		"dd_service",
		"kube_service",
		"app",
		"app_name",
		"app_kubernetes_io_name",
		"kube_app_name",
		"kube_app",
		"component",
		"application",
		"workload",
		"deployment",
		"kube_deployment",
		"statefulset",
		"kube_stateful_set",
		"daemonset",
		"kube_daemon_set",
		"kube_ownerref_name",
	);
	if (!service) {
		const container = firstOf(
			"container",
			"container_name",
			"kube_container_name",
		);
		if (
			container &&
			(!hasPodOrJob || !SIDECAR_CONTAINERS.has(container.toLowerCase()))
		) {
			service = container;
		}
	}
	if (!service) {
		const pod = firstOf("pod", "pod_name", "kube_pod_name");
		if (pod) {
			service = stripK8sPodSuffix(pod);
		}
	}
	if (!service) {
		service = firstOf(
			"kube_cronjob",
			"cronjob",
			"job_name",
			"job",
			"kube_job",
			"feature",
			"domain",
		);
	}
	if (service) ctx.service = service;

	// 3. cluster, region, namespace
	const cluster = firstOf(
		"cluster",
		"kube_cluster_name",
		"kubernetes_cluster",
		"eks_cluster",
		"eks_eksctl_cluster_name",
		"k8s_cluster",
		"cluster_name",
	);
	if (cluster) ctx.cluster = cluster;

	const region = firstOf(
		"region",
		"aws_region",
		"cloud_region",
		"availability_zone",
		"az",
		"zone",
	);
	if (region) ctx.region = region;

	const namespace = firstOf(
		"namespace",
		"kube_namespace",
		"kubernetes_namespace",
		"k8s_namespace",
		"k8s_namespace_name",
		"exported_namespace",
	);
	if (namespace) ctx.namespace = namespace;

	// 4. resource (+ resourceKind): first value case-insensitively distinct from service
	const serviceLower = ctx.service?.toLowerCase();
	for (const candidate of RESOURCE_CANDIDATES) {
		const value = firstOf(...candidate.keys);
		if (!value) continue;
		if (serviceLower && value.toLowerCase() === serviceLower) continue;
		ctx.resource = value;
		if (candidate.kind) ctx.resourceKind = candidate.kind;
		break;
	}

	// 5. rule, team, feature
	const rule = firstOf(
		"alertname",
		"rule",
		"rule_name",
		"monitor_name",
		"alert_rule",
		"signal",
	);
	if (rule) ctx.rule = rule;

	const team = firstOf("team", "owner", "squad", "owning_team", "service_team");
	if (team) ctx.team = team;

	const feature = firstOf("feature", "domain", "product", "grafana_folder");
	if (feature && (!serviceLower || feature.toLowerCase() !== serviceLower)) {
		ctx.feature = feature;
	}

	return ctx;
}

function normalizeWireContext(
	wire: AlertWireContext | undefined,
): AlertContext | null {
	if (!wire) return null;
	const ctx: AlertContext = {};
	const assign = (
		key: keyof AlertContext,
		raw: string | undefined,
	): boolean => {
		const cleaned = sanitizeAlertInline(raw);
		if (!cleaned) return false;
		ctx[key] = cleaned;
		return true;
	};
	let count = 0;
	if (assign("service", wire.service)) count += 1;
	if (assign("environment", wire.environment)) count += 1;
	if (assign("cluster", wire.cluster)) count += 1;
	if (assign("region", wire.region)) count += 1;
	if (assign("namespace", wire.namespace)) count += 1;
	if (assign("resource", wire.resource)) count += 1;
	if (assign("resourceKind", wire.resource_kind)) count += 1;
	if (assign("rule", wire.rule)) count += 1;
	if (assign("team", wire.team)) count += 1;
	if (assign("feature", wire.feature)) count += 1;
	return count > 0 ? ctx : null;
}

/* ---- Title cleaning (§3.2) ---------------------------------------------- */

const LEADING_BRACKET_RE = /^\[([^\]\n]{1,160})\]\s*/;
const PRIORITY_BRACKET_RE =
	/^(?:P[1-5]|SEV-?[1-4]|S[1-4]|CRITICAL|HIGH|WARNING|INFO)$/i;
const TRANSITION_BRACKET_RE =
	/^(?:Triggered|Re-?Triggered|Renotify|Warn(?:ing)?|No Data|Recovered|Resolved|OK|Alert)$/i;
const TRANSITION_ON_BRACKET_RE =
	/^(?:Triggered|Re-?Triggered|Renotify|Warn(?:ing)?|Recovered|No Data)\s+on\s+\{.+\}$/i;
const SERVICE_SLUG_RE = /^[a-z0-9]+(?:[-_.][a-z0-9]+)+$/;
const GENERIC_SCOPE_BRACKETS = new Set([
	"infra",
	"k8s",
	"k8",
	"aws",
	"gcp",
	"azure",
]);
const MACHINE_IDENT_RE = /^[A-Za-z][A-Za-z0-9_:-]{2,}$/;
const GRAFANA_PAREN_TITLE_RE = /^\([^)]+\)$/;

const SCOPE_LABEL_KEYS = new Set([
	"env",
	"environment",
	"rollout",
	"service",
	"cluster",
	"namespace",
	"team",
	"feature",
	"infra",
]);

export type CleanedAlertTitle = {
	title: string;
	capturedService?: string;
	capturedEnvironment?: string;
};

export function cleanAlertTitle(
	rawTitle: string,
	context: AlertContext = {},
	labels?: readonly (AlertLabel | null)[],
): CleanedAlertTitle {
	let current = sanitizeAlertInline(rawTitle);
	if (!current) return { title: "" };

	const scopeValues = new Set<string>(GENERIC_SCOPE_BRACKETS);
	for (const value of [
		context.service,
		context.environment,
		context.cluster,
		context.namespace,
		context.region,
		context.team,
		context.feature,
		context.resource,
	]) {
		if (value) scopeValues.add(value.toLowerCase());
	}
	if (labels) {
		for (const row of labels) {
			if (!row) continue;
			const k = sanitizeAlertInline(row.key).toLowerCase();
			const v = sanitizeAlertInline(row.value).toLowerCase();
			if (k && v && SCOPE_LABEL_KEYS.has(k)) {
				scopeValues.add(v);
			}
		}
	}

	let capturedService: string | undefined;
	let capturedEnvironment: string | undefined;

	while (true) {
		const match = LEADING_BRACKET_RE.exec(current);
		if (!match) break;

		const token = match[1].trim();
		const remainder = current.slice(match[0].length);

		// Never strip if it would leave fewer than 3 non-whitespace characters.
		if (remainder.replace(ALL_WHITESPACE_RE, "").length < 3) break;

		if (
			PRIORITY_BRACKET_RE.test(token) ||
			TRANSITION_BRACKET_RE.test(token) ||
			TRANSITION_ON_BRACKET_RE.test(token)
		) {
			current = remainder;
			continue;
		}

		// Never strip multi-word human prefixes such as `[Database Migration]`.
		if (WHITESPACE_RE.test(token)) break;

		const tokenLower = token.toLowerCase();
		if (scopeValues.has(tokenLower)) {
			current = remainder;
			continue;
		}

		if (STRICT_ENV_RE.test(token)) {
			if (!context.environment && !capturedEnvironment) {
				capturedEnvironment = token;
			}
			scopeValues.add(tokenLower);
			current = remainder;
			continue;
		}

		// Single kebab/snake/dotted slug bracket like `[clm-svc][prod-2]` when
		// `context.service` is still absent.
		if (
			!context.service &&
			!capturedService &&
			SERVICE_SLUG_RE.test(token) &&
			LEADING_BRACKET_RE.test(remainder)
		) {
			capturedService = token;
			scopeValues.add(tokenLower);
			current = remainder;
			continue;
		}

		break;
	}

	return {
		title: current.trim(),
		capturedService,
		capturedEnvironment,
	};
}

/* ---- Summary & RenderRoot body cleaning (§3.3) -------------------------- */

const RENDER_ROOT_HEADER_RE =
	/^\[(?:SEV[1-4]|ALERT)\] (?:FIRING|RESOLVED) · (.+?)(?: · [1-9]\d* alerts)?$/;

const VENDOR_BY_SOURCE: Record<string, string> = {
	datadog: "datadog",
	alertmanager: "alertmanager",
	grafana: "grafana",
	incidentio: "incidentio",
	incident_io: "incidentio",
	"incident.io": "incidentio",
	generic: "generic",
};

const KNOWN_VENDORS = new Set([
	"datadog",
	"alertmanager",
	"grafana",
	"incidentio",
	"generic",
]);

function normalizeVendorToken(value: string): string {
	return value.toLowerCase().replace(NON_ALNUM_RE, "");
}

function headerMatchesVendor(
	headerVendor: string,
	meta: AlertRootInputMeta,
): boolean {
	const headerNorm = normalizeVendorToken(headerVendor);
	if (!headerNorm) return false;
	const source = sanitizeAlertInline(meta.source).toLowerCase();
	if (source) {
		const expected = VENDOR_BY_SOURCE[source] ?? normalizeVendorToken(source);
		if (headerNorm === expected) return true;
	}
	const appName = sanitizeAlertInline(meta.app_name);
	if (appName && normalizeVendorToken(appName) === headerNorm) return true;
	return !source && KNOWN_VENDORS.has(headerNorm);
}

const NOTIFY_HANDLE_LINE_RE =
	/^\s*@\u2060?(?:webhook|slack|pagerduty|opsgenie|msteams|teams|email|jira|servicenow|case|incident|team|handle)-[A-Za-z0-9._:/-]+\s*$/i;
const METRIC_GRAPH_STUB_RE = /^\s*\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\)\s*$/;
const DATADOG_DIVIDER_RE = /^\s*(?:-\s*-\s*-|---)\s*$/;
const DATADOG_FOOTER_LINK_RE =
	/\[\[(?:Monitor Status|Edit Monitor|Related Logs|Mute Monitor|Dashboard)\]\([^)\n]+\)\]/i;
const DATADOG_DOUBLE_LINK_RE = /\[\[([^\]\n]+)\]\(([^)\n]+)\)\]/g;
// Inert single-bracket markdown links whose target was neutralized by RenderRoot
// to a bare hostname or punycode domain (no scheme/path/query). Adversarial
// links with full URLs (e.g. `https://...`, `javascript:...`) do not match and
// stay literal plain text.
const DATADOG_SINGLE_HOST_LINK_RE =
	/(?<!!)\[([^\]\n]+)\]\(([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)\)/gi;
const ESCAPED_AT_RE = /\\@/g;
const TRAILING_ELLIPSIS_RE = /(?:\u2026|\.{3})\s*$/;
const LAST_TRIGGERED_RE = /^\s*The monitor was last triggered at .+\.\s*$/i;
const EVAL_QUERY_LINE_RE =
	/^(?:\*\*[a-zA-Z0-9_.-]+\*\*\s+over\s+\*\*|The\s+\*\*(?:max|min|avg|sum|count|value)\s+of\s+|No data was received for\s+|The monitor evaluated\s+)/i;
// Leading redundant status pictographs stripped via Unicode code points (no literal emoji in source).
const LEADING_STATUS_SYMBOL_RE =
	/^(?:[\u{1F534}\u{1F7E0}\u{1F7E1}\u{1F7E2}\u{1F6A8}]|\u26A0\uFE0F?)\s*/u;

function flattenInertVendorProse(text: string): string {
	return text
		.replace(DATADOG_DOUBLE_LINK_RE, "$1 ($2)")
		.replace(DATADOG_SINGLE_HOST_LINK_RE, "$1 ($2)")
		.replace(ESCAPED_AT_RE, "@");
}

function collapseBlankLines(lines: readonly string[]): string {
	return lines.join("\n").replace(EXCESS_NEWLINES_RE, "\n\n").trim();
}

export function cleanAlertSummary(rawSummary: string): CleanedAlertSummary {
	const sanitized = sanitizeAlertMultiline(rawSummary).trim();
	if (!sanitized) {
		return { conciseSummary: "", fullSummary: "", hasHiddenBody: false };
	}

	const rawLines = sanitized.split("\n");

	// Full sanitized body for expanded well: preserve paragraphs, drop dead image
	// stubs and dividers, flatten inert Datadog host links, and drop stray `\@`.
	const fullLines: string[] = [];
	for (const line of rawLines) {
		if (METRIC_GRAPH_STUB_RE.test(line)) continue;
		if (DATADOG_DIVIDER_RE.test(line)) continue;
		fullLines.push(flattenInertVendorProse(line));
	}
	const fullSummary = collapseBlankLines(fullLines).replace(
		LEADING_STATUS_SYMBOL_RE,
		"",
	);

	// Concise preview lines: strip Datadog routing/footer noise and split before
	// auto-generated evaluation/query lines when human prose precedes them.
	const filtered: string[] = [];
	let strippedNoise = false;
	for (const line of rawLines) {
		if (
			NOTIFY_HANDLE_LINE_RE.test(line) ||
			METRIC_GRAPH_STUB_RE.test(line) ||
			LAST_TRIGGERED_RE.test(line) ||
			DATADOG_DIVIDER_RE.test(line) ||
			DATADOG_FOOTER_LINK_RE.test(line)
		) {
			strippedNoise = true;
			continue;
		}
		filtered.push(line);
	}

	let trimmedAtEval = false;
	const evalIndex = filtered.findIndex((line) =>
		EVAL_QUERY_LINE_RE.test(line.trim()),
	);
	let conciseCandidates = filtered;
	if (evalIndex > 0) {
		const before = filtered.slice(0, evalIndex);
		if (before.some((line) => line.trim().length > 0)) {
			conciseCandidates = before;
			trimmedAtEval = true;
		}
	}

	// Split remaining lines into paragraphs and keep the first paragraph for the
	// default preview so multi-paragraph write-ups expand on demand.
	const paragraphs = collapseBlankLines(conciseCandidates)
		.split(PARAGRAPH_SPLIT_RE)
		.map((p) => p.trim())
		.filter((p) => p.length > 0);

	const trimmedParagraphs = paragraphs.length > 1;
	const firstParagraph = flattenInertVendorProse(
		(paragraphs[0] ?? "").replace(LEADING_STATUS_SYMBOL_RE, ""),
	).trim();

	const clampedLongParagraph =
		firstParagraph.length > 260 || firstParagraph.split("\n").length > 3;

	const hasHiddenBody =
		fullSummary.length > 0 &&
		(trimmedAtEval ||
			trimmedParagraphs ||
			clampedLongParagraph ||
			(strippedNoise && fullSummary !== firstParagraph));

	return {
		conciseSummary: firstParagraph,
		fullSummary,
		hasHiddenBody,
	};
}

function isMatchingLinksLine(
	line: string,
	links: readonly (AlertLinkInput | null)[] | undefined,
): boolean {
	if (!line.startsWith("Links: ")) return false;
	if (!links || links.length === 0) return false;
	const knownHosts = new Set<string>();
	for (const link of links) {
		if (!link) continue;
		const host = sanitizeAlertInline(link.host).toLowerCase();
		if (host) knownHosts.add(host);
	}
	if (knownHosts.size === 0) return false;
	const listed = unescapeHubMarkdown(line.slice("Links: ".length))
		.split(LINK_HOST_SPLIT_RE)
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
	return listed.length > 0 && listed.every((host) => knownHosts.has(host));
}

function isMatchingLabelsLine(
	line: string,
	labels: readonly (AlertLabel | null)[] | undefined,
): boolean {
	if (!labels || labels.length === 0) return false;
	const knownPairs = new Set<string>();
	for (const row of labels) {
		if (!row) continue;
		const k = sanitizeAlertInline(row.key);
		const v = sanitizeAlertInline(row.value);
		if (k) knownPairs.add(`${k}=${v}`);
	}
	if (knownPairs.size === 0) return false;
	const unescaped = unescapeHubMarkdown(line);
	const parts = unescaped.split(" · ");
	if (parts.length === 0) return false;
	for (const part of parts) {
		const eq = part.indexOf("=");
		if (eq <= 0) return false;
		if (!knownPairs.has(part)) return false;
	}
	return true;
}

const VISUAL_LINE_PREFIX = "Visual: ";
const VISUAL_TITLE_DELIMITERS = new Set([
	":",
	" ",
	"(",
	"\u2014",
	"\u2013",
	"-",
	"\u00b7",
	"|",
	",",
	";",
]);

function findMatchingVisualLineIndex(
	line: string,
	remainingTitles: readonly string[],
): number {
	if (!line.startsWith(VISUAL_LINE_PREFIX)) return -1;
	const content = unescapeHubMarkdown(line.slice(VISUAL_LINE_PREFIX.length))
		.trim()
		.toLowerCase();
	if (!content) return -1;
	for (let i = 0; i < remainingTitles.length; i += 1) {
		const title = remainingTitles[i];
		if (content === title) return i;
		if (content.startsWith(title)) {
			const nextChar = content[title.length];
			if (nextChar && VISUAL_TITLE_DELIMITERS.has(nextChar)) {
				return i;
			}
		}
	}
	return -1;
}

function stripRenderRootEnvelope(
	body: string,
	meta: AlertRootInputMeta,
): { titleLine: string; restBody: string; isRenderRoot: boolean } {
	const sanitized = sanitizeAlertMultiline(body);
	const lines = sanitized.split("\n");

	let isRenderRoot = false;
	if (lines.length > 0) {
		const match = RENDER_ROOT_HEADER_RE.exec(lines[0].trim());
		if (match && headerMatchesVendor(match[1], meta)) {
			lines.shift();
			isRenderRoot = true;
		}
	}

	// Trim trailing blank lines, then strip exact `Links:`, `key=val · ...`, and
	// server-emitted `Visual: <title>...` mirror lines (Unified Spec §3 item 4).
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
		lines.pop();
	}
	if (
		lines.length > 0 &&
		isMatchingLinksLine(lines[lines.length - 1].trim(), meta.links)
	) {
		lines.pop();
		while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
			lines.pop();
		}
	}
	if (
		lines.length > 0 &&
		isMatchingLabelsLine(lines[lines.length - 1].trim(), meta.labels)
	) {
		lines.pop();
		while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
			lines.pop();
		}
	}
	if (meta.visuals && meta.visuals.length > 0) {
		const remainingTitles = meta.visuals
			.map((visual) => sanitizeAlertInline(visual?.title).toLowerCase())
			.filter((title) => title.length > 0);
		let popped = 0;
		const maxPop = meta.visuals.length;
		while (lines.length > 0 && popped < maxPop && remainingTitles.length > 0) {
			const matchIdx = findMatchingVisualLineIndex(
				lines[lines.length - 1].trim(),
				remainingTitles,
			);
			if (matchIdx === -1) break;
			remainingTitles.splice(matchIdx, 1);
			lines.pop();
			popped += 1;
			while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
				lines.pop();
			}
		}
	}

	while (lines.length > 0 && lines[0].trim() === "") {
		lines.shift();
	}

	const decoded = isRenderRoot
		? lines.map((line) => unescapeHubMarkdown(line))
		: lines;

	if (decoded.length === 0) {
		return { titleLine: "", restBody: "", isRenderRoot };
	}

	const titleLine = decoded[0].trim();
	const restLines = decoded.slice(1);
	while (restLines.length > 0 && restLines[0].trim() === "") {
		restLines.shift();
	}
	return {
		titleLine,
		restBody: restLines.join("\n").trim(),
		isRenderRoot,
	};
}

const STORM_PREFIX = "[STORM] ";

/**
 * Parse an alert root (`alert_meta` + immutable `body`) into structured display
 * fields, preferring server-supplied `alert_meta.{title, summary, context}`
 * field-by-field and falling back deterministically to label + `RenderRoot`
 * parsing when absent.
 */
export function parseAlertRoot(
	body: string | null | undefined,
	meta: AlertRootInputMeta,
): ParsedAlertRoot {
	// Storm roots have no per-alert scope and lead with `[STORM] `.
	if (meta.storm === true) {
		const structuredTitle = sanitizeAlertInline(meta.title);
		const structuredSummary = sanitizeAlertMultiline(meta.summary).trim();
		let raw = sanitizeAlertMultiline(body).trim();
		if (raw.startsWith(STORM_PREFIX)) {
			raw = raw.slice(STORM_PREFIX.length).trim();
		}
		let fallbackHeadline = "";
		let fallbackRest = "";
		if (raw) {
			const nl = raw.indexOf("\n");
			if (nl !== -1) {
				fallbackHeadline = raw.slice(0, nl).trim();
				fallbackRest = raw.slice(nl + 1).trim();
			} else {
				const sentenceBreak = raw.indexOf(". ");
				if (sentenceBreak > 0) {
					fallbackHeadline = raw.slice(0, sentenceBreak).trim();
					fallbackRest = raw.slice(sentenceBreak + 2).trim();
				} else {
					fallbackHeadline = raw;
				}
			}
		}
		const headline = structuredTitle || fallbackHeadline;
		const summarySource = structuredSummary || fallbackRest;
		const cleaned = cleanAlertSummary(summarySource);
		return {
			context: {},
			headline,
			ruleSubtitle: null,
			conciseSummary: cleaned.conciseSummary,
			fullSummary: cleaned.fullSummary,
			hasHiddenBody: cleaned.hasHiddenBody,
			isProd: false,
			rawTitle: headline,
			rawSummary: summarySource,
		};
	}

	// 1. Context: prefer structured `meta.context` when present; else extract from labels.
	const structuredContext = normalizeWireContext(meta.context);
	const context: AlertContext = structuredContext
		? { ...structuredContext }
		: extractAlertContext(meta.labels);

	// 2. Unpack RenderRoot envelope from `body` (for fallback title/summary & expanded full view).
	const envelope = body
		? stripRenderRootEnvelope(body, meta)
		: { titleLine: "", restBody: "", isRenderRoot: false };

	// 3. Headline + machine-identifier promotion.
	const structuredTitle = sanitizeAlertInline(meta.title);
	const structuredSummary = sanitizeAlertMultiline(meta.summary).trim();

	let headline = "";
	let ruleSubtitle: string | null = null;
	let fallbackSummarySource = envelope.restBody;

	if (structuredTitle) {
		headline = structuredTitle;
		const sourceNorm = normalizeVendorToken(meta.source ?? "");
		const isPromotedSource =
			sourceNorm === "alertmanager" || sourceNorm === "grafana";
		const envelopeIsGrafanaStub =
			sourceNorm === "grafana" &&
			GRAFANA_PAREN_TITLE_RE.test(envelope.titleLine);
		const envelopeMatchesRuleOrStub =
			!envelope.titleLine ||
			envelope.titleLine.toLowerCase() ===
				(context.rule?.toLowerCase() ?? "") ||
			envelopeIsGrafanaStub;
		if (
			context.rule &&
			isPromotedSource &&
			headline.toLowerCase() !== context.rule.toLowerCase() &&
			envelopeMatchesRuleOrStub &&
			(MACHINE_IDENT_RE.test(context.rule) || envelopeIsGrafanaStub)
		) {
			ruleSubtitle = context.rule;
		}

		// When the server promoted line 1 of the body summary to `alert_meta.title`
		// while `RenderRoot` kept `body` immutable, strip that promoted leading line
		// from `fallbackSummarySource` so omitted `meta.summary` does not duplicate
		// the headline and remainder `meta.summary` does not falsely trip `hasHiddenBody`.
		if (fallbackSummarySource) {
			const summaryLines = fallbackSummarySource.split("\n");
			const firstLineNorm = sanitizeAlertInline(
				summaryLines[0].replace(LEADING_STATUS_SYMBOL_RE, ""),
			);
			const headlineNorm = headline
				.replace(LEADING_STATUS_SYMBOL_RE, "")
				.trim();
			if (
				firstLineNorm.length > 0 &&
				firstLineNorm.toLowerCase() === headlineNorm.toLowerCase()
			) {
				fallbackSummarySource = summaryLines.slice(1).join("\n").trim();
			}
		}
	} else {
		const cleaned = cleanAlertTitle(envelope.titleLine, context, meta.labels);
		if (!structuredContext) {
			if (!context.service && cleaned.capturedService) {
				context.service = cleaned.capturedService;
			}
			if (!context.environment && cleaned.capturedEnvironment) {
				context.environment = cleaned.capturedEnvironment;
			}
		}
		let candidateTitle = cleaned.title;

		// Grafana v1 parenthesized-only titles like `(blue)` fall back to rule name
		// and qualify for first-line human summary promotion just like machine IDs.
		const isGrafanaStub =
			GRAFANA_PAREN_TITLE_RE.test(candidateTitle) && Boolean(context.rule);
		if (isGrafanaStub && context.rule) {
			candidateTitle = context.rule;
		}

		// Alertmanager / Prometheus / Grafana machine identifier or stub promotion (§3.2.2).
		if (
			(isGrafanaStub || MACHINE_IDENT_RE.test(candidateTitle)) &&
			fallbackSummarySource
		) {
			const summaryLines = fallbackSummarySource.split("\n");
			const firstLine = summaryLines[0]
				.replace(LEADING_STATUS_SYMBOL_RE, "")
				.trim();
			if (firstLine.length >= 1 && firstLine.length <= 160) {
				headline = firstLine;
				if (firstLine.toLowerCase() !== candidateTitle.toLowerCase()) {
					ruleSubtitle = candidateTitle;
				}
				if (!context.rule) context.rule = candidateTitle;
				fallbackSummarySource = summaryLines.slice(1).join("\n").trim();
			} else {
				headline = candidateTitle;
			}
		} else {
			headline = candidateTitle;
		}
	}

	// 4. Summary: prefer structured `meta.summary` when present, falling back to body.
	let summaryResult: CleanedAlertSummary;
	if (structuredSummary) {
		summaryResult = cleanAlertSummary(structuredSummary);
		// If server truncated `meta.summary` while `body` holds additional paragraphs
		// or evaluation details for the same alert, keep full body available on expand.
		if (fallbackSummarySource) {
			const bodyResult = cleanAlertSummary(fallbackSummarySource);
			const rawNeedle = summaryResult.conciseSummary;
			const strippedNeedle = rawNeedle
				.replace(TRAILING_ELLIPSIS_RE, "")
				.trimEnd();
			const matchNeedle =
				strippedNeedle.length >= 24 && strippedNeedle.length < rawNeedle.length
					? strippedNeedle
					: rawNeedle;
			if (
				bodyResult.fullSummary.length > summaryResult.fullSummary.length &&
				matchNeedle.length > 0 &&
				bodyResult.fullSummary.includes(matchNeedle)
			) {
				summaryResult = {
					conciseSummary: summaryResult.conciseSummary,
					fullSummary: bodyResult.fullSummary,
					hasHiddenBody: true,
				};
			}
		}
	} else {
		summaryResult = cleanAlertSummary(fallbackSummarySource);
	}

	return {
		context,
		headline,
		ruleSubtitle,
		conciseSummary: summaryResult.conciseSummary,
		fullSummary: summaryResult.fullSummary,
		hasHiddenBody: summaryResult.hasHiddenBody,
		isProd: isProdEnvironment(context.environment),
		rawTitle: structuredTitle || envelope.titleLine,
		rawSummary:
			summaryResult.fullSummary || envelope.restBody || structuredSummary,
	};
}

/* ---- Resolution body parsing -------------------------------------------- */

export function parseAlertResolutionBody(rawAfterPrefix: string): {
	body: string;
	runs: AlertTextRun[];
} {
	const sanitized = sanitizeAlertMultiline(rawAfterPrefix);
	const unescaped = unescapeHubMarkdown(sanitized);
	const body = flattenInertVendorProse(unescaped);
	return { body, runs: parseAlertTextRuns(body) };
}

/* ---- Inert inline text runs (text / strong / code ONLY) ----------------- */

/**
 * Linear-time non-interactive inline parser emitting ONLY `text`, `strong`
 * (`**...**`), and `code` (`` `...` ``) runs. Links, images, HTML tags, and
 * mentions stay literal plain text.
 *
 * Monotonic lookahead cursors (`lineEnd`, `nextCode`, `nextStrong`) advance
 * forward at most once across the input, guaranteeing worst-case O(N) runtime
 * even on pathological inputs like 40k repeated `*` or `` ` `` characters.
 */
export function parseAlertTextRuns(text: string): AlertTextRun[] {
	if (!text) return [];
	const runs: AlertTextRun[] = [];
	const len = text.length;
	let i = 0;
	let bufStart = 0;
	let lineEnd = text.indexOf("\n");
	if (lineEnd === -1) lineEnd = len;
	// -2 = uninitialized, -1 = none remaining in `text`, >= 0 = next known offset.
	let nextCode = -2;
	let nextStrong = -2;

	const flushText = (end: number) => {
		if (end <= bufStart) return;
		const chunk = text.slice(bufStart, end);
		const prev = runs[runs.length - 1];
		if (prev && prev.kind === "text") {
			prev.text += chunk;
		} else {
			runs.push({ kind: "text", text: chunk });
		}
	};

	while (i < len) {
		if (i === lineEnd) {
			const nextNl = text.indexOf("\n", lineEnd + 1);
			lineEnd = nextNl === -1 ? len : nextNl;
			i += 1;
			continue;
		}

		const ch = text[i];

		// Inline code span: `...` on a single line.
		if (ch === "`") {
			if (nextCode !== -1 && nextCode < i + 1) {
				nextCode = text.indexOf("`", i + 1);
			}
			if (nextCode !== -1 && nextCode < lineEnd && nextCode > i + 1) {
				flushText(i);
				runs.push({ kind: "code", text: text.slice(i + 1, nextCode) });
				i = nextCode + 1;
				bufStart = i;
				continue;
			}
		}

		// Strong emphasis: **...** on a single line with non-empty interior.
		if (ch === "*" && text[i + 1] === "*") {
			if (nextStrong !== -1 && nextStrong < i + 2) {
				nextStrong = text.indexOf("**", i + 2);
			}
			if (nextStrong !== -1 && nextStrong < lineEnd && nextStrong > i + 2) {
				const inner = text.slice(i + 2, nextStrong);
				if (inner.trim().length > 0) {
					flushText(i);
					runs.push({ kind: "strong", text: inner });
					i = nextStrong + 2;
					bufStart = i;
					continue;
				}
			}
		}

		i += 1;
	}

	flushText(len);
	return runs;
}

/* ---- Label & link prioritization (§3.4) --------------------------------- */

const PRIORITY_LABEL_RANK = new Map<string, number>([
	["service", 0],
	["service_name", 0],
	["dd_service", 0],
	["kube_service", 0],
	["environment", 1],
	["env", 1],
	["rollout", 2],
	["cluster", 3],
	["kube_cluster_name", 3],
	["kubernetes_cluster", 3],
	["eks_cluster", 3],
	["k8s_cluster", 3],
	["cluster_name", 3],
	["region", 4],
	["aws_region", 4],
	["cloud_region", 4],
	["availability_zone", 4],
	["az", 4],
	["zone", 4],
	["namespace", 5],
	["kube_namespace", 5],
	["kubernetes_namespace", 5],
	["k8s_namespace", 5],
	["k8s_namespace_name", 5],
	["exported_namespace", 5],
	["kube_cronjob", 6],
	["cronjob", 6],
	["pod", 6],
	["pod_name", 6],
	["kube_pod_name", 6],
	["container", 6],
	["container_name", 6],
	["kube_container_name", 6],
	["dimension_queuename", 6],
	["queue", 6],
	["queue_name", 6],
	["sqs_queue", 6],
	["scraper_group", 6],
	["scraper", 6],
	["scraper_name", 6],
	["host", 6],
	["hostname", 6],
	["feature", 7],
	["domain", 7],
	["team", 8],
	["owner", 8],
	["squad", 8],
	["signal", 9],
	["alertname", 10],
	["rule", 10],
	["rule_name", 10],
	["monitor_name", 10],
	["alert_rule", 10],
]);

const DEMOTED_LABELS = new Set([
	"minerva_alert",
	"prometheus",
	"managed_by",
	"managed_key",
	"change",
	"incident",
	"incident_id",
	"severity",
	"priority",
	"infra",
]);

function labelSortTier(lowerKey: string): number {
	const rank = PRIORITY_LABEL_RANK.get(lowerKey);
	if (rank !== undefined) return rank;
	if (DEMOTED_LABELS.has(lowerKey)) return 100;
	return 50;
}

export function sortAlertLabels(
	labels: readonly (AlertLabel | null)[] | undefined,
): AlertLabel[] {
	if (!labels || labels.length === 0) return [];
	const cleaned: AlertLabel[] = [];
	for (const row of labels) {
		if (!row) continue;
		const key = sanitizeAlertInline(row.key);
		const value = sanitizeAlertInline(row.value);
		if (!key) continue;
		cleaned.push({ key, value });
	}
	return cleaned.sort((a, b) => {
		const ak = a.key.toLowerCase();
		const bk = b.key.toLowerCase();
		const tierDiff = labelSortTier(ak) - labelSortTier(bk);
		if (tierDiff !== 0) return tierDiff;
		if (ak !== bk) return ak < bk ? -1 : 1;
		const av = a.value.toLowerCase();
		const bv = b.value.toLowerCase();
		return av < bv ? -1 : av > bv ? 1 : 0;
	});
}

function linkSortRank(label: string | null | undefined): number {
	const norm = sanitizeAlertInline(label).toLowerCase();
	if (norm === "runbook" || norm.startsWith("runbook ")) return 0;
	if (norm === "dashboard" || norm.startsWith("dashboard ")) return 1;
	if (norm === "panel") return 2;
	if (
		norm === "" ||
		norm === "monitor" ||
		norm === "datadog" ||
		norm === "grafana" ||
		norm === "alertmanager" ||
		norm === "incident.io" ||
		norm === "incidentio" ||
		norm === "source" ||
		norm === "vendor"
	) {
		return 3;
	}
	if (norm === "silence") return 4;
	if (norm === "call") return 5;
	return 6;
}

export function sortAlertLinks<T extends { label?: string | null }>(
	links: readonly T[],
): T[] {
	return [...links].sort(
		(a, b) => linkSortRank(a.label) - linkSortRank(b.label),
	);
}
