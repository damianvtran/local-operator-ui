import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * PHASE 2 TEAM BRIDGE ALERT & INTEGRATION VISUALS TEST SUITE.
 *
 * Pins:
 *  - Zod v3 fail-soft wire contract (`teamBridgeVisualSchema`, `alert_meta.visuals`);
 *  - 100% parity against all 20 shared golden vectors in `alert-visuals-vectors.json`;
 *  - `Visual:` mirror-line stripping in `team-bridge-alert-parser.ts`;
 *  - H3 bodyWithheld zero-leakage & S-28 bidi/HTML neutralization;
 *  - Rule-only B2 anti-duplication without breaking parser parity;
 *  - All 4 visual families (`timeseries`, `threshold` B1/B2, `bar`, `metrics`),
 *    off-scale threshold clamping, contradictory threshold guarding, resolved
 *    de-escalation, Zone 3.5 placement, Zone 4 overflow folding (visuals 2..3),
 *    RTL isolation invariants, and real JSDOM keyboard/tooltip + disclosure flows.
 */

const bundle = await build({
	stdin: {
		contents: `
export { TeamBridgeMessageList } from './src/renderer/src/features/team-bridge/team-bridge-message-list';
export { TeamBridgeAlertCard } from './src/renderer/src/features/team-bridge/team-bridge-alert-card';
export {
	TeamBridgeVisualList,
	TeamBridgeVisualView,
	BULLET_TRACK_STROKE,
	buildBoundedTicks,
	planThresholdOffScale,
	planTimeseriesTicks,
	safeLinearRange,
	sanitizeOrderedThresholds,
} from './src/renderer/src/features/team-bridge/team-bridge-visual';
export * from './src/renderer/src/features/team-bridge/team-bridge-alert-model';
export * from './src/renderer/src/features/team-bridge/team-bridge-alert-parser';
export * from './src/renderer/src/features/team-bridge/team-bridge-alert-visuals-extractor';
export {
	teamBridgeVisualSchema,
	teamBridgeAlertMetaSchema,
	teamBridgeMessageSchema,
} from './src/shared/team-bridge-contract';
export { setLocale } from './src/i18n';
export { renderToStaticMarkup } from 'react-dom/server';
export { createRoot } from 'react-dom/client';
export { act, createElement } from 'react';`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	define: { "import.meta.env": "{}" },
	packages: "external",
	jsx: "automatic",
	loader: { ".css": "empty" },
});

const tmpPath = `${process.cwd()}/.alert-visuals-test-${process.pid}.mjs`;
await writeFile(tmpPath, bundle.outputFiles[0].text);
let m;
try {
	m = await import(tmpPath);
} finally {
	await unlink(tmpPath);
}
m.setLocale("en");

const baseMeta = (extra = {}) => ({
	incident_key: "7a3c9f0e1d2b4c5a6e7f8091a2b3c4e1",
	app_id: "iap_1",
	app_name: "Datadog",
	source: "datadog",
	severity: "sev1",
	status: "firing",
	fire_count: 1,
	first_fired_at: "2026-12-13T15:25:00Z",
	last_fired_at: "2026-12-13T15:31:00Z",
	grouped_count: 1,
	labels: [{ key: "service", value: "core-svc" }],
	links: [],
	...extra,
});

const alertRow = (extra = {}, metaExtra = {}) => ({
	id: "bcmsg_vis_test",
	conversation_id: "bcv_alerts",
	seq: 1,
	sender: {
		account_id: "iap_1",
		kind: "integration",
		display_label: "Datadog",
	},
	body: "[SEV1] FIRING · Datadog\nCore latency alert\nTail latency rose above SLO.",
	origin: "integration",
	created_at: "2026-12-13T15:25:00Z",
	alert_meta: baseMeta(metaExtra),
	...extra,
});

const sampleTimeseries = () => ({
	kind: "timeseries",
	title: "HTTP p99 latency",
	unit: "s",
	window: "15m",
	timestamps: [
		"2026-12-13T15:27:00Z",
		"2026-12-13T15:28:00Z",
		"2026-12-13T15:29:00Z",
		"2026-12-13T15:30:00Z",
		"2026-12-13T15:31:00Z",
	],
	series: [{ label: "p99", values: [2.1, 3.4, null, 9.8, 12.4] }],
	thresholds: [
		{ level: "warning", value: 4, operator: ">" },
		{ level: "critical", value: 8, operator: ">" },
	],
	current_value: 12.4,
	breached_level: "critical",
});

const sampleBullet = () => ({
	kind: "threshold",
	title: "Container memory",
	metric: "container_memory_working_set_bytes",
	unit: "%",
	min: 0,
	max: 100,
	current_value: 94.2,
	breached_level: "critical",
	thresholds: [
		{ level: "warning", value: 80, operator: ">" },
		{ level: "critical", value: 90, operator: ">" },
	],
});

const sampleRuleOnly = () => ({
	kind: "threshold",
	title: "HTTP p99 latency",
	unit: "s",
	window: "15m",
	breached_level: "critical",
	thresholds: [{ level: "critical", value: 8, operator: ">" }],
});

const sampleBar = () => ({
	kind: "bar",
	title: "Disk usage by node",
	unit: "%",
	orientation: "horizontal",
	palette: "semantic",
	min: 0,
	max: 100,
	thresholds: [{ level: "critical", value: 85, operator: ">" }],
	items: [
		{ label: "node-1", value: 93.4 },
		{ label: "node-2", value: 88.1 },
		{ label: "node-3", value: 74.0 },
		{ label: "node-4", value: 61.5 },
		{ label: "node-5", value: 52.3 },
		{ label: "node-6", value: 44.1 },
		{ label: "node-7", value: 31.8 },
		{ label: "node-8", value: 22.0 },
	],
});

const sampleMetrics = () => ({
	kind: "metrics",
	title: "Ingest KPIs",
	window: "5m",
	stats: [
		{ label: "Error rate", value: 4.1, unit: "%", delta: 3.9, tone: "danger" },
		{
			label: "p99 latency",
			value: 12.4,
			unit: "s",
			delta: 4.4,
			tone: "warning",
		},
		{ label: "Pods", value: 6, unit: "count" },
	],
});

const renderCard = (row, props = {}) => {
	const parsed = m.teamBridgeMessageSchema.parse(row);
	const view = m.teamBridgeAlertCard(parsed);
	assert.ok(view, "expected alert card view");
	return m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeAlertCard, {
			card: view,
			locale: "en",
			...props,
		}),
	);
};

/* ---- 1. Zod v3 Fail-Soft Wire Contract ---------------------------------- */

test("teamBridgeVisualSchema accepts valid shapes for all 4 kinds and rejects cross-field violations", () => {
	for (const valid of [
		sampleTimeseries(),
		sampleBullet(),
		sampleRuleOnly(),
		sampleBar(),
		sampleMetrics(),
		{
			kind: "timeseries",
			title: "Labeled curve",
			labels: ["t-2", "t-1", "now"],
			series: [{ label: "err", values: [1, 2, 3] }],
		},
	]) {
		assert.equal(
			m.teamBridgeVisualSchema.safeParse(valid).success,
			true,
			`expected valid visual: ${valid.kind}`,
		);
	}

	const invalidCases = [
		["unknown future kind", { kind: "heatmap", title: "Future" }],
		[
			"timeseries with both timestamps and labels",
			{ ...sampleTimeseries(), labels: ["a", "b", "c", "d", "e"] },
		],
		[
			"timeseries with neither timestamps nor labels",
			{
				kind: "timeseries",
				title: "No axis",
				series: [{ label: "a", values: [1, 2] }],
			},
		],
		[
			"timeseries non-monotonic timestamps",
			{
				kind: "timeseries",
				title: "Backwards",
				timestamps: ["2026-12-13T15:31:00Z", "2026-12-13T15:29:00Z"],
				series: [{ label: "a", values: [1, 2] }],
			},
		],
		[
			"timeseries mismatched series length",
			{
				kind: "timeseries",
				title: "Bad len",
				labels: ["a", "b", "c"],
				series: [{ label: "a", values: [1, 2] }],
			},
		],
		[
			"timeseries fewer than 2 non-null points",
			{
				kind: "timeseries",
				title: "All nulls",
				labels: ["a", "b", "c"],
				series: [{ label: "a", values: [null, 2, null] }],
			},
		],
		["min >= max", { ...sampleBullet(), min: 100, max: 50 }],
		[
			"non-finite required threshold value",
			{
				...sampleBullet(),
				thresholds: [{ level: "critical", value: Number.POSITIVE_INFINITY }],
			},
		],
		[
			"unsafe integer magnitude on required bar item value",
			{
				...sampleBar(),
				items: [{ label: "overflow", value: Number.MAX_SAFE_INTEGER + 100 }],
			},
		],
		[
			"threshold empty thresholds",
			{ kind: "threshold", title: "Empty", thresholds: [] },
		],
		["bar empty items", { kind: "bar", title: "Empty", items: [] }],
		["metrics empty stats", { kind: "metrics", title: "Empty", stats: [] }],
		[
			"UTF-16 title cap exceeded",
			{ ...sampleRuleOnly(), title: "x".repeat(241) },
		],
		// Wave 1 M1: malformed optional fields must reject per-element instead of
		// silently corrupting via `.catch(undefined)`.
		[
			"non-finite optional current_value",
			{ ...sampleBullet(), current_value: Number.POSITIVE_INFINITY },
		],
		[
			"unsafe integer optional current_value",
			{ ...sampleBullet(), current_value: 1e20 },
		],
		[
			"NaN optional current_value",
			{ ...sampleTimeseries(), current_value: Number.NaN },
		],
		[
			"non-finite optional min",
			{ ...sampleBullet(), min: Number.NEGATIVE_INFINITY },
		],
		["non-finite optional max", { ...sampleBar(), max: Number.NaN }],
		[
			"invalid threshold operator",
			{
				...sampleRuleOnly(),
				thresholds: [{ level: "critical", value: 8, operator: "~" }],
			},
		],
		[
			"malformed thresholds array on timeseries",
			{
				...sampleTimeseries(),
				thresholds: [{ level: "critical", value: "not-a-number" }],
			},
		],
		[
			"non-finite optional stat delta",
			{
				...sampleMetrics(),
				stats: [{ label: "Err", value: 1, delta: Number.POSITIVE_INFINITY }],
			},
		],
	];
	for (const [label, candidate] of invalidCases) {
		assert.equal(
			m.teamBridgeVisualSchema.safeParse(candidate).success,
			false,
			`expected rejection for: ${label}`,
		);
	}

	// Malformed optional fields drop only the bad visual per-element on alert_meta.visuals.
	const perElementDrop = m.teamBridgeMessageSchema.parse(
		alertRow(
			{},
			{
				visuals: [
					{ ...sampleBullet(), current_value: Number.POSITIVE_INFINITY },
					{
						...sampleRuleOnly(),
						thresholds: [{ level: "critical", value: 8, operator: "~" }],
					},
					sampleTimeseries(),
				],
			},
		),
	);
	assert.equal(perElementDrop.alert_meta.visuals.length, 1);
	assert.equal(perElementDrop.alert_meta.visuals[0].kind, "timeseries");
});

test("alert_meta.visuals fails soft per element, slices to 4, and preserves alert card on unknown/malformed visuals", () => {
	const parsed = m.teamBridgeMessageSchema.parse(
		alertRow(
			{},
			{
				visuals: [
					sampleTimeseries(),
					{ kind: "future_sankey", title: "Forward-compat unknown kind" },
					sampleBullet(),
					{ kind: "timeseries", title: "Broken", labels: ["a"], series: [] },
					sampleBar(),
					sampleMetrics(),
					sampleRuleOnly(),
				],
			},
		),
	);
	assert.equal(parsed.alert_meta.visuals.length, 4);
	assert.deepEqual(
		parsed.alert_meta.visuals.map((v) => v.kind),
		["timeseries", "threshold", "bar", "metrics"],
	);

	// > 16 entries drops only `visuals`, leaving the message and alert card intact.
	const overflow = m.teamBridgeMessageSchema.parse(
		alertRow(
			{},
			{ visuals: Array.from({ length: 17 }, () => sampleRuleOnly()) },
		),
	);
	assert.equal(overflow.alert_meta.visuals, undefined);
	assert.equal(overflow.alert_meta.severity, "sev1");
});

/* ---- 2. Golden Vector Parity (20 / 20) ---------------------------------- */

test("extractFallbackAlertVisuals passes 100% of all 20 shared golden vectors in alert-visuals-vectors.json", () => {
	const fixturePath = new URL(
		"../src/renderer/src/features/team-bridge/alert-visuals-vectors.json",
		import.meta.url,
	);
	const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
	assert.equal(fixture.vectors.length, 20);

	for (const vec of fixture.vectors) {
		const visuals = m.extractFallbackAlertVisuals({
			source: vec.source,
			severity: vec.severity,
			status: vec.status,
			title: vec.title,
			summary: vec.summary,
		});
		const actual = visuals[0] ?? null;
		assert.deepEqual(actual, vec.expected, `vector ${vec.id}`);
		if (actual) {
			assert.equal(
				m.teamBridgeVisualSchema.safeParse(actual).success,
				true,
				`vector ${vec.id} must satisfy teamBridgeVisualSchema`,
			);
		}
	}
});

test("fallback extractor suppresses RenderRoot-escaped @\\u2060monitor_state and rejects cross-family units", () => {
	const escapedSynthetic = m.extractFallbackAlertVisuals({
		source: "datadog",
		severity: "sev3",
		status: "firing",
		title: "[P3] Monitor state",
		summary:
			"The **max of @\u2060monitor_state** in the last **5m** was more than **0**.",
	});
	assert.deepEqual(escapedSynthetic, []);

	const crossFamily = m.extractFallbackAlertVisuals({
		source: "alertmanager",
		severity: "sev2",
		status: "firing",
		title: "Bad units",
		summary: "HTTP latency is 450ms (threshold >50%)",
	});
	assert.deepEqual(crossFamily, []);

	const singleCw = m.extractFallbackAlertVisuals({
		source: "generic",
		severity: "sev2",
		status: "firing",
		title: "Single point alarm",
		summary:
			"Threshold Crossed: 1 out of the last 1 datapoint [92.5 (13/12/26 15:31:00)] was greater than the threshold (80.0).",
	});
	assert.equal(singleCw.length, 0); // "was" singular doesn't match "were"; test canonical plural "were":
	const singleCwWere = m.extractFallbackAlertVisuals({
		source: "generic",
		severity: "sev2",
		status: "firing",
		title: "Single point alarm",
		summary:
			"Threshold Crossed: 1 out of the last 1 datapoints [92.5 (13/12/26 15:31:00)] were greater than the threshold (80.0).",
	});
	assert.equal(singleCwWere.length, 1);
	assert.equal(singleCwWere[0].kind, "threshold");
	assert.equal(singleCwWere[0].current_value, 92.5);
});

/* ---- 3. Visual: Mirror-Line Stripping ----------------------------------- */

test("parseAlertRoot pops matching trailing Visual: mirror lines without tripping hasHiddenBody or stripping user prose", () => {
	const bodyWithMirrors = [
		"[SEV1] FIRING · Generic",
		"Core latency alert",
		"Tail latency spiked after deploy.",
		"Visual: HTTP p99 latency — latest 12.4 s (crit > 8 s)",
		"Visual: Ingest KPIs: Error rate 4.1%, p99 latency 12.4 s",
		"service=core-svc · env=prod-2",
		"Links: grafana.example.com",
	].join("\n");

	const parsed = m.parseAlertRoot(bodyWithMirrors, {
		source: "generic",
		labels: [
			{ key: "service", value: "core-svc" },
			{ key: "env", value: "prod-2" },
		],
		links: [
			{
				host: "grafana.example.com",
				url: "https://grafana.example.com/d/1",
			},
		],
		visuals: [sampleTimeseries(), sampleMetrics()],
	});
	assert.equal(parsed.conciseSummary, "Tail latency spiked after deploy.");
	assert.equal(parsed.fullSummary, "Tail latency spiked after deploy.");
	assert.equal(parsed.hasHiddenBody, false);

	// Unrelated user-written `Visual: ...` line must NOT be stripped.
	const bodyWithUnrelated = [
		"[SEV2] FIRING · Generic",
		"UI issue",
		"Visual: dashboard header misaligned on Safari",
	].join("\n");
	const parsedUnrelated = m.parseAlertRoot(bodyWithUnrelated, {
		source: "generic",
		visuals: [sampleTimeseries()],
	});
	assert.equal(
		parsedUnrelated.conciseSummary,
		"Visual: dashboard header misaligned on Safari",
	);
});

/* ---- 4. H3 Body-Withheld, S-28 Sanitization & B2 Anti-Duplication ------- */

test("H3 bodyWithheld strictly zeroes visuals and renders no Zone 3.5", () => {
	const row = m.teamBridgeMessageSchema.parse(
		alertRow(
			{ body: null },
			{ visuals: [sampleTimeseries(), sampleMetrics()] },
		),
	);
	const view = m.teamBridgeAlertCard(row);
	assert.equal(view.bodyWithheld, true);
	assert.deepEqual(view.visuals, []);

	const html = m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeMessageList, {
			messages: [row],
			labelFor: (s) => s.display_label,
			decorate: () => ({ withheldCopy: "Withheld for audit" }),
			arrivalsEnabled: false,
			locale: "en",
		}),
	);
	assert.doesNotMatch(html, /data-alert-zone="visuals"/);
	assert.doesNotMatch(html, /HTTP p99 latency/);
});

test("S-28 strips bidi overrides and never emits links/scripts from visual vendor text", () => {
	const hostile = alertRow(
		{},
		{
			visuals: [
				{
					kind: "metrics",
					title:
						"Hostile \u202e<script>alert(1)</script> [click](https://evil.example)",
					stats: [{ label: "err\u202e", value: 42 }],
				},
			],
		},
	);
	const html = renderCard(hostile);
	assert.equal(html.includes("\u202e"), false);
	assert.doesNotMatch(html, /<a\b/i);
	assert.doesNotMatch(html, /<script\b/i);
	assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("Rule-only B2 anti-duplication hides verbatim single-line repeat while keeping extra prose", () => {
	const duplicate = alertRow(
		{
			body: "[SEV2] FIRING · Alertmanager\nHigh latency\n[core][prod-2][P2] HTTP p99 latency >8s for 15m",
		},
		{
			source: "alertmanager",
			severity: "sev2",
			title: "High latency",
			summary: "[core][prod-2][P2] HTTP p99 latency >8s for 15m",
			visuals: [sampleRuleOnly()],
		},
	);
	const dupView = m.teamBridgeAlertCard(
		m.teamBridgeMessageSchema.parse(duplicate),
	);
	assert.equal(dupView.suppressRedundantSummary, true);
	const dupHtml = renderCard(duplicate);
	assert.doesNotMatch(dupHtml, /data-alert-summary=""/);
	assert.match(dupHtml, /data-threshold-mode="rule"/);

	// Extra prose stays visible in Zone 3.
	const withProse = alertRow(
		{},
		{
			source: "alertmanager",
			severity: "sev2",
			title: "High latency",
			summary:
				"HTTP p99 latency >8s for 15m. Action needed: check upstream pool.",
			visuals: [sampleRuleOnly()],
		},
	);
	const proseView = m.teamBridgeAlertCard(
		m.teamBridgeMessageSchema.parse(withProse),
	);
	assert.equal(proseView.suppressRedundantSummary, false);
	const proseHtml = renderCard(withProse);
	assert.match(proseHtml, /data-alert-summary=""/);
});

/* ---- 5. Renderer Geometry, Off-Scale, Resolved, Folding & RTL ----------- */

test("off-scale threshold protection clamps >3x outliers and drops contradictory threshold pairs", () => {
	const plan = m.planThresholdOffScale(
		[4, 12, 24, 44],
		[
			{ level: "warning", value: 25, operator: ">" },
			{ level: "critical", value: 250_000, operator: ">" },
		],
		undefined,
		undefined,
	);
	assert.equal(plan.inScale.length, 1);
	assert.equal(plan.inScale[0].level, "warning");
	assert.equal(plan.offScale.length, 1);
	assert.equal(plan.offScale[0].threshold.level, "critical");
	assert.equal(plan.offScale[0].direction, "up");

	// Wave 1 M2: contradictory warn/crit pairs drop BOTH warning and critical while
	// preserving info thresholds (matches extractor behavior).
	const cleanedUpper = m.sanitizeOrderedThresholds([
		{ level: "warning", value: 95, operator: ">" },
		{ level: "critical", value: 80, operator: ">" },
		{ level: "info", value: 50, operator: ">" },
	]);
	assert.deepEqual(
		cleanedUpper.map((th) => th.level),
		["info"],
	);
	const cleanedLower = m.sanitizeOrderedThresholds([
		{ level: "warning", value: 80, operator: "<" },
		{ level: "critical", value: 90, operator: "<" },
	]);
	assert.deepEqual(cleanedLower, []);
	const cleanedConflictingOps = m.sanitizeOrderedThresholds([
		{ level: "warning", value: 80, operator: ">" },
		{ level: "critical", value: 95, operator: "<" },
	]);
	assert.deepEqual(cleanedConflictingOps, []);

	// Contradictory threshold visual is dropped in alert model BEFORE summary suppression
	// and Zone 4 folding, and timeseries with bidi-only empty label is dropped too.
	const contradictoryCard = m.teamBridgeAlertCard(
		m.teamBridgeMessageSchema.parse(
			alertRow(
				{
					body: "[SEV2] FIRING · Alertmanager\nHigh latency\nHTTP p99 latency >8s for 15m",
				},
				{
					source: "alertmanager",
					severity: "sev2",
					title: "High latency",
					summary: "HTTP p99 latency >8s for 15m",
					visuals: [
						{
							kind: "threshold",
							title: "HTTP p99 latency",
							unit: "s",
							thresholds: [
								{ level: "warning", value: 12, operator: ">" },
								{ level: "critical", value: 8, operator: ">" },
							],
						},
						{
							kind: "timeseries",
							title: "Empty label ts",
							labels: ["t-1", "\u202e\u200f", "now"],
							series: [{ label: "p99", values: [1, 2, 3] }],
						},
						sampleMetrics(),
					],
				},
			),
		),
	);
	assert.equal(contradictoryCard.visuals.length, 1);
	assert.equal(contradictoryCard.visuals[0].kind, "metrics");
	assert.equal(contradictoryCard.suppressRedundantSummary, false);
});

test("Wave 1 M3/D4: explicit min/max off-scale, bounded 0..100 & non-negative timeseries ticks, and non-inverting ranges", () => {
	// Explicit bounds mark out-of-bound thresholds as off-scale up/down.
	const boundedOff = m.planThresholdOffScale(
		[60, 80],
		[
			{ level: "info", value: 20, operator: ">" },
			{ level: "warning", value: 75, operator: ">" },
			{ level: "critical", value: 120, operator: ">" },
		],
		50,
		100,
	);
	assert.deepEqual(
		boundedOff.inScale.map((th) => th.level),
		["warning"],
	);
	assert.deepEqual(
		boundedOff.offScale.map((o) => [o.threshold.level, o.direction]),
		[
			["info", "down"],
			["critical", "up"],
		],
	);

	// Timeseries [0, 100] emits clean 0/25/50/75/100 ticks (never -50..150).
	const pctTicks = m.planTimeseriesTicks([40, 85, 92], 160, 0, 100);
	assert.deepEqual(pctTicks.ticks, [0, 25, 50, 75, 100]);

	// General explicit [min, max] never pads outward past [min, max].
	const boundedTicks = m.planTimeseriesTicks([15, 42], 160, 10, 50);
	assert.equal(boundedTicks.min, 10);
	assert.equal(boundedTicks.max, 50);
	assert.ok(boundedTicks.ticks.every((v) => v >= 10 && v <= 50));

	// Open non-negative data floors downward padding at 0 (never negative ticks like -2%).
	const nonNegTicks = m.planTimeseriesTicks(
		[0.2, 1.8, 5.6],
		160,
		undefined,
		undefined,
	);
	assert.ok(
		nonNegTicks.min >= 0 && nonNegTicks.ticks.every((v) => v >= 0),
		`expected non-negative ticks, got: ${JSON.stringify(nonNegTicks.ticks)}`,
	);

	// Single-bound overrides and negative flat domains never invert (lo < hi strictly).
	for (const [label, pair] of [
		["explicitMin > dataMax", m.safeLinearRange(10, 20, 100, undefined, 0.1)],
		["explicitMax < dataMin", m.safeLinearRange(-10, 0, undefined, -50, 0.1)],
		["flat negative", m.safeLinearRange(-10, -10, undefined, undefined, 0.1)],
		["flat zero", m.safeLinearRange(0, 0, undefined, undefined, 0.1)],
	]) {
		assert.ok(
			pair[0] < pair[1],
			`expected non-inverted range for ${label}, got [${pair[0]}, ${pair[1]}]`,
		);
	}

	// BarVisual with negative data and no explicit min keeps negative threshold in-scale,
	// while explicit max pushes threshold > max to off-scale.
	const negBarHtml = renderCard(
		alertRow(
			{},
			{
				visuals: [
					{
						kind: "bar",
						title: "Clock skew",
						unit: "ms",
						items: [
							{ label: "node-a", value: -50 },
							{ label: "node-b", value: -20 },
						],
						thresholds: [{ level: "critical", value: -80, operator: "<" }],
					},
				],
			},
		),
	);
	assert.doesNotMatch(negBarHtml, /data-visual-off-scale/);
	assert.match(negBarHtml, /data-visual-threshold-line="critical"/);

	const clippedBarHtml = renderCard(
		alertRow(
			{},
			{
				visuals: [
					{
						...sampleBar(),
						min: 0,
						max: 100,
						thresholds: [{ level: "critical", value: 120, operator: ">" }],
					},
				],
			},
		),
	);
	assert.match(clippedBarHtml, /data-visual-off-scale="critical"/);
});

test("Wave 1 M4: Datadog ms/s conversion across eval/KV/two-stage, cross-family rejection, and UTF-16 surrogate denylist masking", () => {
	// Datadog KV branch converts ms current value against s threshold into canonical unit.
	const ddKvConvert = m.extractFallbackAlertVisuals({
		source: "datadog",
		severity: "sev1",
		status: "firing",
		title: "[P1] API latency",
		summary:
			"Current value: 1250ms\nAlert threshold: 1s\nWarning threshold: 500ms",
	});
	assert.equal(ddKvConvert.length, 1);
	assert.equal(ddKvConvert[0].kind, "threshold");
	assert.equal(ddKvConvert[0].unit, "s");
	assert.equal(ddKvConvert[0].current_value, 1.25);
	assert.deepEqual(
		ddKvConvert[0].thresholds.map((th) => [th.level, th.value]),
		[
			["warning", 0.5],
			["critical", 1],
		],
	);

	// Datadog two-stage converts ms warning to s critical threshold.
	const ddTwoStage = m.extractFallbackAlertVisuals({
		source: "datadog",
		severity: "sev2",
		status: "firing",
		title: "[P2] Queue wait",
		summary:
			"WARNING at more than 750 ms in 5m\nCRITICAL at more than 2 s in 5m",
	});
	assert.equal(ddTwoStage.length, 1);
	assert.equal(ddTwoStage[0].unit, "s");
	assert.deepEqual(
		ddTwoStage[0].thresholds.map((th) => [th.level, th.value]),
		[
			["warning", 0.75],
			["critical", 2],
		],
	);

	// Cross-family warning vs critical thresholds reject cleanly (never mix ms and %).
	const ddCrossFamily = m.extractFallbackAlertVisuals({
		source: "datadog",
		severity: "sev2",
		status: "firing",
		title: "[P2] Broken units",
		summary: "WARNING at more than 50 % in 5m\nCRITICAL at more than 2 s in 5m",
	});
	assert.deepEqual(ddCrossFamily, []);

	// Cross-family current value in KV branch is dropped (falls back to rule-only) instead of comparing raw ms vs %.
	const ddKvCrossCurrent = m.extractFallbackAlertVisuals({
		source: "datadog",
		severity: "sev1",
		status: "firing",
		title: "[P1] Error rate",
		summary: "Current value: 450ms\nAlert threshold: 5%",
	});
	assert.equal(ddKvCrossCurrent.length, 1);
	assert.equal(ddKvCrossCurrent[0].current_value, undefined);
	assert.equal(ddKvCrossCurrent[0].thresholds[0].value, 5);

	// Surrogate pair prefix in line-0 must NOT shift UTF-16 denylist mask indices onto real numbers.
	// With 5 surrogate pairs before `p99`, the old Array.from bug shifted the mask +5 chars right
	// onto `is 7`, breaking Pass 4a extraction completely.
	const surrogateMasked = m.extractFallbackAlertVisuals({
		source: "alertmanager",
		severity: "sev2",
		status: "firing",
		title: "High error rate",
		summary:
			"\uD83D\uDE80\uD83D\uDE80\uD83D\uDE80\uD83D\uDE80\uD83D\uDE80 error rate p99 is 7.2% (threshold >5%) over 5m",
	});
	assert.equal(surrogateMasked.length, 1);
	assert.equal(surrogateMasked[0].current_value, 7.2);
	assert.equal(surrogateMasked[0].thresholds[0].value, 5);
});

test("Wave 1 D1/D5/D7/D8/D10/M5/D6: float rounding, chart-1 gradient, bullet border order, bar knockout, single-stat grid, and Urdu RTL bidi isolation", () => {
	// D1: IEEE-754 float subtraction (94.2 - 90 and 5.6 - 5) renders clean "+4.2%" and "+0.6%".
	const bulletHtml = renderCard(alertRow({}, { visuals: [sampleBullet()] }));
	assert.match(bulletHtml, /\+4\.2% over 90%/);
	assert.doesNotMatch(bulletHtml, /4\.200000/);

	const pctTsHtml = renderCard(
		alertRow(
			{},
			{
				visuals: [
					{
						kind: "timeseries",
						title: "5xx rate",
						subtitle: "/v1/search-sync",
						unit: "%",
						labels: ["t-2", "t-1", "now"],
						series: [{ label: "5xx", values: [0.4, 2.1, 5.6] }],
						thresholds: [{ level: "critical", value: 5, operator: ">" }],
						current_value: 5.6,
						breached_level: "critical",
					},
				],
			},
		),
	);
	assert.match(pctTsHtml, /\+0\.6% over 5%/);
	assert.doesNotMatch(pctTsHtml, /0\.599999/);
	// D7: single-series area gradient uses var(--color-chart-1), never currentColor.
	assert.match(pctTsHtml, /stop-color="var\(--color-chart-1\)"/);
	assert.doesNotMatch(pctTsHtml, /stop-color="currentColor"/);
	// D6: slash-prefixed path subtitle isolates in <bdi dir="ltr">.
	assert.match(pctTsHtml, /<bdi dir="ltr"[^>]*>\/v1\/search-sync<\/bdi>/);
	// LTR output has zero LRI/PDI isolates.
	assert.equal(pctTsHtml.includes("\u2066"), false);

	// D8: bullet track outline paints AFTER clipped washes and ticks emit surface halo.
	const clipIdx = bulletHtml.indexOf('clip-path="url(#');
	const trackOutlineIdx = bulletHtml.indexOf('data-bullet-track=""');
	assert.ok(
		clipIdx > 0 && trackOutlineIdx > clipIdx,
		"bullet border-control outline must paint above clipped washes",
	);
	assert.match(
		bulletHtml,
		/data-bullet-track=""[^>]*fill="none"[^>]*stroke="var\(--color-control\)"/,
	);
	assert.match(bulletHtml, /data-bullet-threshold-halo="critical"/);

	// D5: bar chart threshold lines emit surface knockout underlay right beneath dashed stroke.
	const barHtml = renderCard(alertRow({}, { visuals: [sampleBar()] }));
	assert.match(
		barHtml,
		/data-visual-threshold-underlay="critical"[^>]*stroke="var\(--color-surface\)"/,
	);

	// D10 + m2: single-stat metrics strip uses grid-cols-1 and values carry max-w-full truncate.
	const oneStatHtml = renderCard(
		alertRow(
			{},
			{
				visuals: [
					{
						kind: "metrics",
						title: "Active incidents",
						stats: [{ label: "Open", value: 3, delta: 1 }],
					},
				],
			},
		),
	);
	assert.match(
		oneStatHtml,
		/data-visual-metrics-grid="" class="[^"]*\bgrid-cols-1\b/,
	);
	assert.doesNotMatch(
		oneStatHtml,
		/data-visual-metrics-grid="" class="[^"]*\bgrid-cols-2\b/,
	);
	assert.match(
		oneStatHtml,
		/w-fit max-w-full truncate font-semibold text-heading/,
	);

	// M5 + D6: Urdu RTL bidi isolation & tooltip/group direction checks.
	try {
		m.setLocale("ur");
		const urRow = alertRow(
			{},
			{
				visuals: [
					{
						...sampleTimeseries(),
						thresholds: [
							{ level: "warning", value: 4, operator: ">" },
							{ level: "critical", value: 250_000, operator: ">" },
						],
					},
					sampleBullet(),
					{
						...sampleRuleOnly(),
						metric: "aws.sqs.age_of_oldest_message",
					},
				],
			},
		);
		const urHtml = renderCard(urRow, { locale: "ur", defaultExpanded: true });
		// Signed margins and threshold operators carry LRI..PDI isolates in Urdu.
		assert.ok(
			urHtml.includes("\u2066") && urHtml.includes("\u2069"),
			"Urdu RTL tags/margins must isolate numeric/operator runs with LRI..PDI",
		);
		// Off-scale localized span must NOT carry an outer dir="ltr".
		assert.doesNotMatch(
			urHtml,
			/data-visual-off-scale="critical"[^>]*>(?:(?!<\/span>).)*?<span dir="ltr">/,
		);
		// Neither timeseries nor bullet [role="group"] carries dir="ltr" (tooltips mirror in RTL).
		assert.doesNotMatch(urHtml, /role="group"[^>]*dir="ltr"/);
		// Rule-only metric subtitle sits inside an RTL-aligned wrapper with inner <span dir="ltr">.
		assert.match(
			urHtml,
			/<div class="min-w-0 truncate font-mono[^"]*"><span dir="ltr">aws\.sqs\.age_of_oldest_message<\/span><\/div>/,
		);
	} finally {
		m.setLocale("en");
	}
});

test("all 4 visual families render with accessibility tables, no second disclosure button, resolved de-escalation, and Zone 4 folding", () => {
	// Timeseries with gaps + breach wash + off-scale note
	const tsHtml = renderCard(
		alertRow(
			{},
			{
				visuals: [
					{
						...sampleTimeseries(),
						thresholds: [
							{ level: "warning", value: 4, operator: ">" },
							{ level: "critical", value: 250_000, operator: ">" },
						],
					},
				],
			},
		),
	);
	assert.match(tsHtml, /data-alert-zone="visuals"/);
	assert.match(tsHtml, /data-visual-kind="timeseries"/);
	assert.match(tsHtml, /data-visual-terminal-beacon=""/);
	assert.match(tsHtml, /data-visual-off-scale="critical"/);
	assert.match(tsHtml, /250K s \(off scale\)/);
	assert.match(tsHtml, /<div id="[^"]+-tbl" hidden=""/);

	// Count-unit off-scale note omits "count" so it reads cleanly as "↑ Crit 250K (off scale)"
	const countOffScaleHtml = renderCard(
		alertRow(
			{},
			{
				visuals: [
					{
						kind: "timeseries",
						title: "Removals",
						unit: "count",
						labels: ["t-2", "t-1", "now"],
						series: [{ label: "Removals", values: [10, 22, 44] }],
						thresholds: [
							{ level: "warning", value: 25, operator: ">" },
							{ level: "critical", value: 250_000, operator: ">" },
						],
						current_value: 44,
						breached_level: "warning",
					},
				],
			},
		),
	);
	assert.match(countOffScaleHtml, /Crit 250K \(off scale\)/);
	// No visible second "Chart data" disclosure button inside Zone 3.5!
	assert.doesNotMatch(tsHtml, /data-lo-chart-data/);
	// Null gap splits series into 2 piecewise-linear path segments.
	assert.equal((tsHtml.match(/data-visual-series-path=""/g) ?? []).length, 2);

	// Bullet gauge B1 carries mandatory border-control track stroke
	const bulletHtml = renderCard(alertRow({}, { visuals: [sampleBullet()] }));
	assert.match(bulletHtml, /data-threshold-mode="gauge"/);
	assert.match(bulletHtml, /stroke="var\(--color-control\)"/);
	assert.match(bulletHtml, /data-bullet-pin=""/);

	// Bar chart folds > 6 rows with "Showing top 6 of 8" and keeps all 8 in hidden table
	const barHtml = renderCard(alertRow({}, { visuals: [sampleBar()] }));
	assert.match(barHtml, /data-visual-kind="bar"/);
	assert.match(barHtml, /Showing top 6 of 8/);
	assert.match(barHtml, /node-8/); // still present in hidden accessible table!

	// Resolved de-escalation drops firing danger colors on hero & rule chip
	const resolvedHtml = renderCard(
		alertRow(
			{},
			{
				status: "resolved",
				resolved_at: "2026-12-13T15:40:00Z",
				visuals: [sampleTimeseries(), sampleRuleOnly()],
			},
		),
	);
	assert.doesNotMatch(resolvedHtml, /data-visual-breach-wash/);
	assert.match(
		resolvedHtml,
		/data-visual-rule-chip="critical" class="[^"]*border-hairline bg-sunken text-ink/,
	);

	// Zone 3.5 mounts strictly before Zone 4 and above Zone 5 Claim Strip; visuals 2..3 fold into Zone 4
	const fourVisualsRow = alertRow(
		{},
		{
			visuals: [
				sampleTimeseries(),
				sampleMetrics(),
				sampleBar(),
				sampleBullet(),
			],
		},
	);
	const collapsedHtml = renderCard(fourVisualsRow);
	const zone35Idx = collapsedHtml.indexOf('data-alert-zone="visuals"');
	const zone4Idx = collapsedHtml.indexOf('data-alert-line="D"');
	const zone5Idx = collapsedHtml.indexOf("data-alert-claim-strip=");
	assert.ok(zone35Idx > 0 && zone4Idx > zone35Idx && zone5Idx > zone4Idx);
	assert.match(collapsedHtml, /Show 1 label &amp; 2 more visuals/);
	assert.doesNotMatch(collapsedHtml, /data-alert-folded-visuals/);

	const expandedHtml = renderCard(fourVisualsRow, { defaultExpanded: true });
	assert.match(expandedHtml, /data-alert-folded-visuals=""/);
	assert.match(expandedHtml, /Disk usage by node/);
	assert.match(expandedHtml, /Container memory/);

	// RTL safety: no element combines `dir="ltr"` and `ms-auto` in rendered markup!
	const rtlHtml = renderCard(fourVisualsRow, {
		locale: "ur",
		defaultExpanded: true,
	});
	const tagsWithBoth = rtlHtml.match(
		/<[^>]+(?:\bdir="ltr"[^>]+ms-auto|\bms-auto[^>]+dir="ltr")[^>]*>/g,
	);
	assert.equal(
		tagsWithBoth,
		null,
		"never combine dir=ltr and ms-auto on the same element",
	);
});

/* ---- 6. Interactive JSDOM Keyboard Scrub & Zone 4 Visual Folding -------- */

test("keyboard navigation scrubs timeseries marks and Zone 4 disclosure expands overflow visuals", async () => {
	const { JSDOM } = await import("jsdom");
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		url: "http://localhost/",
	});
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		HTMLElement: globalThis.HTMLElement,
		Node: globalThis.Node,
		getComputedStyle: globalThis.getComputedStyle,
		IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.HTMLElement = dom.window.HTMLElement;
	globalThis.Node = dom.window.Node;
	globalThis.getComputedStyle = dom.window.getComputedStyle;
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;

	const row = m.teamBridgeMessageSchema.parse(
		alertRow(
			{},
			{
				visuals: [sampleTimeseries(), sampleBullet(), sampleBar()],
			},
		),
	);
	const view = m.teamBridgeAlertCard(row);
	const mount = dom.window.document.getElementById("root");
	const root = m.createRoot(mount);

	try {
		await m.act(async () => {
			root.render(
				m.createElement(m.TeamBridgeAlertCard, { card: view, locale: "en" }),
			);
		});

		const chartRoot = mount.querySelector(
			'[data-visual-kind="timeseries"] [role="group"]',
		);
		assert.ok(chartRoot, "timeseries interactive root should mount");

		// ArrowRight activates mark 0, then End jumps to last point (12.4 s), Escape dismisses.
		await m.act(async () => {
			chartRoot.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "ArrowRight",
					bubbles: true,
				}),
			);
		});
		assert.ok(
			mount.querySelector("[data-visual-crosshair]"),
			"crosshair renders on active mark",
		);
		assert.ok(
			mount.querySelector("[data-lo-chart-tooltip]"),
			"ChartTooltip renders on active mark",
		);
		assert.equal(
			mount.querySelector("[data-lo-chart-tooltip]")?.closest('[dir="ltr"]'),
			null,
			"Timeseries ChartTooltip must live outside dir=ltr SVG wrapper",
		);

		await m.act(async () => {
			chartRoot.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "End",
					bubbles: true,
				}),
			);
		});
		const liveRegion = mount.querySelector(
			'[data-visual-kind="timeseries"] [aria-live="polite"]',
		);
		assert.ok(
			liveRegion?.textContent?.includes("12.4"),
			`live region should announce latest value 12.4, got: ${liveRegion?.textContent}`,
		);

		await m.act(async () => {
			chartRoot.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
				}),
			);
		});
		assert.equal(mount.querySelector("[data-visual-crosshair]"), null);

		// Wave 1 D3: Bullet gauge keyboard activation mounts BulletFloatingTooltip ABOVE track
		// (outside dir=ltr SVG wrapper, zero overlap with pin or spill onto Zone 4/5).
		const bulletRoot = mount.querySelector(
			'[data-threshold-mode="gauge"] [role="group"]',
		);
		assert.ok(bulletRoot, "bullet gauge interactive root should mount");
		await m.act(async () => {
			bulletRoot.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "ArrowRight",
					bubbles: true,
				}),
			);
		});
		const bulletTip = mount.querySelector("[data-bullet-tooltip-above]");
		assert.ok(
			bulletTip,
			"BulletFloatingTooltip mounts above track on active mark",
		);
		assert.ok(
			bulletTip.style.bottom && Number.parseFloat(bulletTip.style.bottom) > 0,
			`expected positive bottom offset above track, got: ${bulletTip.style.bottom}`,
		);
		assert.equal(
			bulletTip.closest('[dir="ltr"]'),
			null,
			"BulletFloatingTooltip must live outside dir=ltr SVG wrapper",
		);
		await m.act(async () => {
			bulletRoot.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
				}),
			);
		});
		assert.equal(mount.querySelector("[data-bullet-tooltip-above]"), null);

		// Clicking Zone 4 disclosure expands the 3rd visual inside the details well.
		const toggle = mount.querySelector("[data-alert-details-toggle]");
		assert.ok(toggle);
		assert.equal(mount.querySelector("[data-alert-folded-visuals]"), null);
		await m.act(async () => {
			toggle.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.ok(
			mount.querySelector("[data-alert-folded-visuals]"),
			"3rd visual should mount inside expanded details well",
		);
	} finally {
		await m.act(async () => {
			root.unmount();
		});
		dom.window.close();
		globalThis.window = prev.window;
		globalThis.document = prev.document;
		globalThis.HTMLElement = prev.HTMLElement;
		globalThis.Node = prev.Node;
		globalThis.getComputedStyle = prev.getComputedStyle;
		globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
	}
});
