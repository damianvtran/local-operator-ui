/**
 * `/session` Model speed: the pure decisions, query wiring and wire URL.
 *
 *     node --test scripts/session-model-speed.test.mjs
 *
 * Bundles the SHIPPED TypeScript modules (`analytics-model`,
 * `session-report-model`, `formatters`, `panel-queries`, `desktop-api`,
 * `desktop-contract`) rather than replicas, and drives `queryFn` through the
 * real `desktopResult` -> `desktopRequest` -> `window.api.desktop.request`
 * bridge with a stubbed preload whose request validator and HTTP mapper are
 * the production `desktopRequestSchema` and `desktopEndpoint`.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = join(ROOT, "node_modules/.cache/session-model-speed");
const PANELS = "src/renderer/src/features/chat/pickers/panels";

const bundle = await build({
	stdin: {
		contents: [
			`export { modelRows as modelRateRows, modelCoverage, TOK_PER_SECOND_LABEL, WALL_TOK_PER_SECOND_LABEL } from "./${PANELS}/analytics-model";`,
			`export { modelSpeedMeta, modelSpeedDefinition, modelSpeedCoverageLegend } from "./${PANELS}/session-report-model";`,
			`export { UNKNOWN, formatCount, formatTokens, formatTokensPerSecond, tokensPerSecond } from "./${PANELS}/formatters";`,
			`export { sessionModelRatesQueryOptions, sessionReportQueryOptions } from "./${PANELS}/panel-queries";`,
			`export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api";`,
			`export { desktopEndpoint, desktopRequestSchema, desktopRequestDeadlineDetail, desktopRequestDeadlineMs, DESKTOP_DEADLINE_EXCEEDED_CODE } from "./src/shared/desktop-contract";`,
			`export * as i18n from "./src/i18n/locale";`,
		].join("\n"),
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	loader: { ".css": "empty" },
	alias: {
		"@shared": resolve(ROOT, "src/renderer/src/shared"),
		"@renderer": resolve(ROOT, "src/renderer/src"),
		"@features": resolve(ROOT, "src/renderer/src/features"),
	},
	write: false,
});

mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, "session-model-speed.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const mod = await import(pathToFileURL(bundlePath).href);

const {
	UNKNOWN,
	TOK_PER_SECOND_LABEL,
	WALL_TOK_PER_SECOND_LABEL,
	desktopEndpoint,
	desktopRequestDeadlineDetail,
	desktopRequestDeadlineMs,
	desktopRequestSchema,
	formatCount,
	formatTokens,
	formatTokensPerSecond,
	i18n,
	modelCoverage,
	modelRateRows,
	modelSpeedCoverageLegend,
	modelSpeedDefinition,
	modelSpeedMeta,
	sessionModelRatesQueryOptions,
	sessionReportQueryOptions,
	DESKTOP_DEADLINE_EXCEEDED_CODE,
	DesktopControlError,
} = mod;

const SESSION_ID = "a1b2c3d4e5f6";

before(() => {
	i18n.setLocale("en");
});
after(() => {
	i18n.applyCapabilities(null);
});

/** One ledger row builder; unspecified rate triples default to measured values. */
const ledgerRow = (over = {}) => ({
	provider: "anthropic",
	model_id: "claude-sonnet-4-5",
	calls: 10,
	output_tokens: 20_000,
	decode_us: 200_000_000,
	decode_tokens: 16_000,
	decode_calls: 10,
	wall_us: 300_000_000,
	wall_tokens: 20_000,
	wall_calls: 10,
	...over,
});

const reportWith = (descendantIds) => ({
	session_id: SESSION_ID,
	descendant_ids: descendantIds,
});

test("decode and wall rates read their own triples, never output_tokens / decode_us", () => {
	// Trap: if decode used output_tokens (20,000) instead of decode_tokens
	// (16,000) over decode_us (200s), it would print 100 tok/s instead of 80.
	const [row] = modelRateRows([
		ledgerRow({
			calls: 10,
			output_tokens: 20_000,
			decode_tokens: 16_000,
			decode_us: 200_000_000,
			decode_calls: 10,
			wall_tokens: 20_000,
			wall_us: 400_000_000,
			wall_calls: 9,
		}),
	]);
	assert.equal(row.decodeRate, 80);
	assert.equal(row.wallRate, 50);
	assert.equal(formatTokensPerSecond(row.decodeRate), "80 tok/s");
	assert.equal(formatTokensPerSecond(row.wallRate), "50 tok/s");
	assert.equal(row.outputTokens, 20_000);
	assert.equal(formatTokens(row.outputTokens), "20k");
	assert.equal(formatCount(row.calls), "10");
	assert.equal(TOK_PER_SECOND_LABEL(), "tok/s (decode)");
	assert.equal(WALL_TOK_PER_SECOND_LABEL(), "tok/s (wall)");
});

test("decode_calls === 0 reads — and never 0 tok/s; measured slow rates survive", () => {
	const rows = modelRateRows([
		ledgerRow({
			provider: "anthropic",
			model_id: "no-window",
			calls: 4,
			decode_tokens: 0,
			decode_us: 0,
			decode_calls: 0,
			wall_tokens: 8_000,
			wall_us: 200_000_000,
			wall_calls: 4,
		}),
		ledgerRow({
			provider: "openai",
			model_id: "slow",
			decode_tokens: 4,
			decode_us: 10_000_000,
			decode_calls: 1,
		}),
		ledgerRow({
			provider: "google",
			model_id: "very-slow",
			decode_tokens: 1,
			decode_us: 30_000_000,
			decode_calls: 1,
		}),
	]);
	const byModel = new Map(rows.map((row) => [row.modelId, row]));
	const unmeasured = byModel.get("no-window");
	assert.equal(unmeasured.decodeRate, null);
	assert.equal(formatTokensPerSecond(unmeasured.decodeRate), UNKNOWN);
	assert.notEqual(formatTokensPerSecond(unmeasured.decodeRate), "0.0 tok/s");
	// Wall is still real on a row with no generation window.
	assert.equal(formatTokensPerSecond(unmeasured.wallRate), "40 tok/s");
	assert.equal(
		formatTokensPerSecond(byModel.get("slow").decodeRate),
		"0.4 tok/s",
	);
	assert.equal(
		formatTokensPerSecond(byModel.get("very-slow").decodeRate),
		"<0.1 tok/s",
	);
});

test("rows rank by output tokens descending with a deterministic label tie-break", () => {
	const input = [
		ledgerRow({ provider: "openai", model_id: "b", output_tokens: 5_000 }),
		ledgerRow({ provider: "google", model_id: "top", output_tokens: 12_000 }),
		ledgerRow({ provider: "anthropic", model_id: "z", output_tokens: 5_000 }),
		ledgerRow({ provider: "anthropic", model_id: "a", output_tokens: 5_000 }),
	];
	const expected = ["google/top", "anthropic/a", "anthropic/z", "openai/b"];
	assert.deepEqual(
		modelRateRows(input).map((row) => row.label),
		expected,
	);
	// Permuting the input must not change the order.
	const reversed = [...input].reverse();
	assert.deepEqual(
		modelRateRows(reversed).map((row) => row.label),
		expected,
	);

	// Missing halves stay honest (`—` per half, never a bare `/`).
	assert.deepEqual(
		modelRateRows([
			ledgerRow({ provider: "", model_id: "", output_tokens: 3 }),
			ledgerRow({ provider: "", model_id: "m-only", output_tokens: 2 }),
			ledgerRow({ provider: "p-only", model_id: "", output_tokens: 1 }),
		]).map((row) => row.label),
		["—", "—/m-only", "p-only/—"],
	);
});

test("modelCoverage sums decode calls across rows for the legend", () => {
	const rows = [
		ledgerRow({ calls: 30, decode_calls: 20, wall_calls: 29 }),
		ledgerRow({ calls: 15, decode_calls: 0, wall_calls: 15 }),
	];
	const coverage = modelCoverage(rows);
	assert.deepEqual(coverage.decode, { calls: 45, covered: 20 });
	assert.deepEqual(coverage.wall, { calls: 45, covered: 44 });
});

test("coverage legend is silent on full coverage, explicit on partial or zero", () => {
	const full = { calls: 45, covered: 45 };
	const none = { calls: 0, covered: 0 };
	assert.equal(modelSpeedCoverageLegend(full, full), null);
	assert.equal(modelSpeedCoverageLegend(none, none), null);
	assert.equal(
		modelSpeedCoverageLegend(none, { calls: 12, covered: 7 }),
		"Wall rate over 7 of 12 calls.",
	);

	const partial = modelSpeedCoverageLegend(
		{ calls: 1234, covered: 1000 },
		{ calls: 1234, covered: 1234 },
	);
	assert.equal(
		partial,
		"Generation rate measured for 1,000 of 1,234 calls in this session; — means no measured generation window.",
	);
	assert.equal(
		modelSpeedCoverageLegend(
			{ calls: 45, covered: 20 },
			{ calls: 45, covered: 45 },
		),
		"Generation rate measured for 20 of 45 calls in this session; — means no measured generation window.",
	);

	const zero = modelSpeedCoverageLegend(
		{ calls: 45, covered: 0 },
		{ calls: 45, covered: 45 },
	);
	assert.equal(
		zero,
		"No call in this session has a measured generation window yet, so the decode rate reads — rather than 0 tok/s.",
	);
	assert.ok(zero.includes(UNKNOWN));

	// Full decode + partial wall: wall subset denominator must be stated too.
	const wallOnly = modelSpeedCoverageLegend(
		{ calls: 10, covered: 10 },
		{ calls: 10, covered: 7 },
	);
	assert.equal(wallOnly, "Wall rate over 7 of 10 calls.");
	assert.ok(wallOnly.includes("7") && wallOnly.includes("10"));

	// Partial decode + partial wall: BOTH clauses in one legend string.
	const both = modelSpeedCoverageLegend(
		{ calls: 45, covered: 20 },
		{ calls: 45, covered: 30 },
	);
	assert.ok(both.includes("Generation rate measured for 20 of 45 calls"));
	assert.ok(both.includes("Wall rate over 30 of 45 calls."));
	assert.equal(
		both,
		"Generation rate measured for 20 of 45 calls in this session; — means no measured generation window. Wall rate over 30 of 45 calls.",
	);

	// The definition line is separate from coverage so full coverage still
	// explains BOTH columns at a glance.
	const definition = modelSpeedDefinition();
	assert.ok(definition.length > 40);
	for (const word of [
		"Decode",
		"generation",
		"first",
		"wall",
		"first token",
		"queueing",
		"retries",
	]) {
		assert.ok(definition.includes(word), `definition missing "${word}"`);
	}
});

test("section meta scopes to this session's own calls, not subagents", () => {
	assert.equal(
		modelSpeedMeta(reportWith([])),
		"This session · read from the usage ledger",
	);
	assert.equal(
		modelSpeedMeta(reportWith(["b2c3d4e5f6a1", "c3d4e5f6a1b2"])),
		"This session only, excluding subagents · read from the usage ledger",
	);
});

test("sessionModelRatesQueryOptions pins key, freshness and retry policy", () => {
	const options = sessionModelRatesQueryOptions(SESSION_ID);
	assert.deepEqual(options.queryKey, [
		"desktop",
		"session-model-rates",
		SESSION_ID,
	]);
	assert.notDeepEqual(
		options.queryKey,
		sessionReportQueryOptions(SESSION_ID).queryKey,
	);
	assert.notDeepEqual(
		options.queryKey,
		sessionModelRatesQueryOptions("b2c3d4e5f6a1").queryKey,
	);
	assert.equal(options.staleTime, 0);
	assert.equal(options.refetchOnWindowFocus, false);
	assert.equal(options.placeholderData, undefined);

	const expired = new DesktopControlError(
		504,
		desktopRequestDeadlineDetail(
			"analytics.models",
			desktopRequestDeadlineMs("analytics.models"),
		).message,
		undefined,
		DESKTOP_DEADLINE_EXCEEDED_CODE,
	);
	assert.equal(typeof options.retry, "function");
	assert.equal(options.retry(0, expired), false);
	assert.equal(
		options.retry(0, new DesktopControlError(503, "backend starting")),
		true,
	);
	assert.equal(
		options.retry(1, new DesktopControlError(503, "backend starting")),
		false,
	);
});

test("queryFn calls analytics.models with sessionId and NO days over the real bridge", async () => {
	const seen = [];
	const previousWindow = globalThis.window;
	globalThis.window = {
		api: {
			desktop: {
				request: async (request) => {
					// Main's IPC handler validates against the closed contract schema
					// before mapping the request to an HTTP endpoint.
					const parsed = desktopRequestSchema.safeParse(request);
					assert.equal(
						parsed.success,
						true,
						JSON.stringify(parsed.success ? null : parsed.error.issues),
					);
					const endpoint = desktopEndpoint(parsed.data);
					seen.push({ request: parsed.data, endpoint });
					return {
						status: 200,
						body: {
							result: {
								data: {
									rows: [
										ledgerRow({
											decode_calls: 0,
											decode_tokens: 0,
											decode_us: 0,
										}),
									],
									scope: "ledger",
									since_ms: null,
									until_ms: null,
								},
							},
						},
					};
				},
			},
		},
	};
	try {
		const options = sessionModelRatesQueryOptions(SESSION_ID);
		const result = await options.queryFn();
		assert.equal(seen.length, 1);
		assert.deepEqual(seen[0].request, {
			op: "analytics.models",
			sessionId: SESSION_ID,
		});
		assert.equal("days" in seen[0].request, false);
		assert.equal("sinceMs" in seen[0].request, false);
		assert.equal("untilMs" in seen[0].request, false);
		assert.equal(seen[0].endpoint.method, "GET");
		assert.equal(
			seen[0].endpoint.path,
			`/v1/desktop/analytics/models?session_id=${SESSION_ID}`,
		);
		assert.equal(result.data.scope, "ledger");
		assert.equal(result.data.rows.length, 1);
		// End-to-end through the bundled row model: unmeasured decode renders —.
		const [row] = modelRateRows(result.data.rows);
		assert.equal(formatTokensPerSecond(row.decodeRate), UNKNOWN);
	} finally {
		if (previousWindow === undefined)
			Reflect.deleteProperty(globalThis, "window");
		else globalThis.window = previousWindow;
	}
});

test("desktopEndpoint pins both windowed and session-only analytics.models URLs", () => {
	// Session-only read: indexed session_id = ? with NO days/since/until cutoff.
	const sessionOnly = desktopEndpoint({
		op: "analytics.models",
		sessionId: SESSION_ID,
	});
	assert.deepEqual(sessionOnly, {
		path: `/v1/desktop/analytics/models?session_id=${SESSION_ID}`,
		method: "GET",
	});
	const sessionQuery = new URL(sessionOnly.path, "http://localhost")
		.searchParams;
	assert.equal(sessionQuery.get("session_id"), SESSION_ID);
	assert.equal(sessionQuery.has("days"), false);
	assert.equal(sessionQuery.has("since_ms"), false);
	assert.equal(sessionQuery.has("until_ms"), false);

	// Unscoped, no-window read: no trailing `?` at all.
	assert.deepEqual(desktopEndpoint({ op: "analytics.models" }), {
		path: "/v1/desktop/analytics/models",
		method: "GET",
	});

	// Explicit window (`/analytics` callers): exact params and order preserved,
	// matching `analytics.get`'s query string byte for byte.
	const windowed = desktopEndpoint({
		op: "analytics.models",
		days: 7,
		sessionId: SESSION_ID,
		sinceMs: 1_700_000_000_000,
		untilMs: 1_700_604_800_000,
	});
	assert.equal(
		windowed.path,
		`/v1/desktop/analytics/models?days=7&session_id=${SESSION_ID}&since_ms=1700000000000&until_ms=1700604800000`,
	);
	const analyticsGet = desktopEndpoint({
		op: "analytics.get",
		days: 7,
		sessionId: SESSION_ID,
		sinceMs: 1_700_000_000_000,
		untilMs: 1_700_604_800_000,
	});
	assert.equal(
		new URL(windowed.path, "http://localhost").search,
		new URL(analyticsGet.path, "http://localhost").search,
	);
});
