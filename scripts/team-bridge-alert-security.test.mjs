import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * SECURITY FINDINGS ON THE ALERT CARD (`alert_meta.security`). What this pins:
 *  - the wire: a bad leaf costs that leaf, an unknown `schema` costs the block,
 *    and neither ever costs the alert;
 *  - the model: claimed totals are never recomputed, order is actionable then
 *    worst, unsafe links never become links, withheld bodies leak nothing;
 *  - the render: what is folded, what each button is called, and that the
 *    mirrored body copy is not drawn a second time.
 */
const bundle = await build({
	stdin: {
		contents: `
export { TeamBridgeAlertCard } from './src/renderer/src/features/team-bridge/team-bridge-alert-card';
export { TeamBridgeMessageList } from './src/renderer/src/features/team-bridge/team-bridge-message-list';
export { teamBridgeAlertCard } from './src/renderer/src/features/team-bridge/team-bridge-alert-model';
export { teamBridgeMessageSchema } from './src/shared/team-bridge-contract';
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
const path = `${process.cwd()}/.alert-security-test-${process.pid}.mjs`;
await writeFile(path, bundle.outputFiles[0].text);
let m;
try {
	m = await import(path);
} finally {
	await unlink(path);
}
m.setLocale("en");

const BLOCK = "team_bridge.security_alert/v1";
const rollup = () => ({
	schema: BLOCK,
	category: "vulnerability",
	actionable: true,
	counts: {
		findings: 28,
		actionable: 2,
		informational: 26,
		targets: 19,
		unlisted: 7,
	},
	severity_counts: {
		critical: 1,
		high: 9,
		medium: 14,
		low: 4,
		info: 0,
		unknown: 0,
	},
	groups: [
		{
			name: "acme/reports",
			kind: "repo",
			severity: "critical",
			actionable: false,
			finding_count: 5,
			reason: "Detected only",
			findings: [{ id: "CVE-2026-90011", severity: "critical" }],
		},
		{
			name: "acme/auth",
			kind: "repo",
			severity: "high",
			actionable: true,
			finding_count: 6,
			reason: "Minor upgrade needed",
			findings: [
				{ id: "CVE-2026-90006", severity: "low", actionable: false },
				{ id: "CVE-2026-90005", severity: "low" },
				{ id: "CVE-2026-90004", severity: "medium" },
				{ id: "CVE-2026-90003", severity: "medium" },
				{ id: "CVE-2026-90002", severity: "high", actionable: true },
			],
		},
		{
			name: "acme/payments",
			kind: "repo",
			severity: "critical",
			actionable: true,
			finding_count: 1,
			url: "https://git.example.com/acme/payments",
			findings: [
				{
					id: "CVE-2026-90001",
					title: "Header parsing override",
					severity: "critical",
					actionable: true,
					url: "https://advisories.example.com/CVE-2026-90001",
				},
			],
		},
	],
	raw: { pipeline: "nightly", outcome: { stage: "intake" } },
});

/* The hub appends the block's text copy to the body, one `Security: ` line per
   line of block text (`agent-server` integrationhooks/render.go withSecurity). */
const MIRROR = [
	"Security: Findings as reported by the source: vulnerability · 2 actionable · 28 findings",
	"Security: By severity: critical 1 · high 9 · medium 14 · low 4",
	"Security: Group acme/payments (repo) · critical severity · MIRRORED",
].join("\n");

const wire = (security, meta = {}, message = {}) => ({
	id: "bcmsg_1",
	conversation_id: "bcv_1",
	seq: 1,
	sender: {
		account_id: "iap_1",
		kind: "integration",
		display_label: "Vector",
	},
	origin: "integration",
	created_at: "2026-12-22T14:02:00Z",
	body: `[SEV2] FIRING · Vector\nCVE rollup\nTwo need work.\n${MIRROR}`,
	alert_meta: {
		incident_key: "k1",
		source: "generic",
		app_name: "Vector",
		severity: "sev2",
		status: "firing",
		title: "CVE rollup",
		summary: "Two need work.",
		...(security === undefined ? {} : { security }),
		...meta,
	},
	...message,
});
const parse = (...args) => m.teamBridgeMessageSchema.parse(wire(...args));
const card = (...args) => m.teamBridgeAlertCard(parse(...args));
const security = (...args) => card(...args).security;
const html = (view, locale = "en") =>
	m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeAlertCard, { card: view, locale }),
	);

test("a rollup keeps the source's totals and puts actionable, then worst, first", () => {
	const view = security(rollup());
	assert.deepEqual(view.counts, rollup().counts);
	assert.deepEqual(
		view.severities.map(({ severity, count }) => `${severity}:${count}`),
		["critical:1", "high:9", "medium:14", "low:4"],
	);
	assert.equal(view.kind, "repo");
	assert.deepEqual(
		view.targets.map((target) => target.name),
		["acme/payments", "acme/auth"],
	);
	assert.deepEqual(
		view.informationalTargets.map((target) => target.name),
		["acme/reports"],
	);
	const auth = view.targets[1];
	assert.deepEqual(
		auth.findings.map((finding) => finding.id),
		["CVE-2026-90002", "CVE-2026-90004", "CVE-2026-90003", "CVE-2026-90005"],
	);
	assert.deepEqual(
		auth.informationalFindings.map((finding) => finding.id),
		["CVE-2026-90006"],
	);
	assert.equal(auth.findingCount, 6);
});

test("an alert without the block is untouched, and its body still renders", () => {
	const view = card(undefined);
	assert.equal(view.security, null);
	assert.match(view.fullSummary, /MIRRORED/);
	assert.doesNotMatch(html(view), /data-alert-zone="security"/);
});

test("an unknown schema or a non-object block costs the block, never the alert", () => {
	for (const block of [
		{ ...rollup(), schema: "team_bridge.security_alert/v2" },
		{ ...rollup(), schema: undefined },
		"nope",
		7,
		null,
		[],
	]) {
		const view = card(block);
		assert.equal(view.security, null);
		assert.equal(view.headline, "CVE rollup");
		assert.match(view.fullSummary, /MIRRORED/);
	}
});

test("each malformed leaf costs only itself", () => {
	const good = security(rollup());
	const same = (block, keys) => {
		const view = security(block);
		assert.ok(view);
		for (const key of keys) assert.deepEqual(view[key], good[key], key);
		return view;
	};
	const rest = ["severities", "targets", "informationalTargets", "raw"];
	for (const bad of ["28", -1, 1.5, 1_000_001, null, Number.NaN]) {
		const block = rollup();
		block.counts.findings = bad;
		const view = same(block, rest);
		assert.equal(view.counts.findings, null);
		assert.equal(view.counts.targets, 19);
	}
	assert.equal(
		same({ ...rollup(), counts: "many" }, rest).counts.findings,
		null,
	);
	const severities = rollup();
	severities.severity_counts.high = "nine";
	assert.deepEqual(
		same(severities, ["counts", "targets"]).severities.map((s) => s.severity),
		["critical", "medium", "low"],
	);
	assert.deepEqual(
		same({ ...rollup(), severity_counts: [] }, ["counts", "targets"])
			.severities,
		[],
	);
	assert.deepEqual(
		same({ ...rollup(), groups: "all" }, ["counts", "severities", "raw"])
			.targets,
		[],
	);

	const groups = rollup();
	groups.groups = [
		"not a group",
		null,
		{},
		{
			name: 5,
			kind: 5,
			severity: 5,
			actionable: "yes",
			finding_count: "3",
			reason: {},
			url: 5,
			findings: [
				"x",
				null,
				{},
				{ id: 5, title: "Only a title", severity: "high", url: 5 },
				{ id: "RULE-1", title: 5, actionable: 1 },
			],
		},
	];
	const [only, ...others] = security(groups).targets;
	assert.equal(others.length, 0);
	assert.equal(only.name, null);
	assert.equal(only.actionable, null);
	assert.equal(only.findingCount, null);
	assert.equal(only.reason, null);
	assert.equal(only.link, null);
	assert.equal(only.severity, "high");
	assert.deepEqual(
		only.findings.map(({ id, title }) => [id, title]),
		[
			["Only a title", null],
			["RULE-1", null],
		],
	);
	assert.match(html(card(groups)), /Unnamed target/);
});

test("a block with nothing readable gives the body back instead of an empty section", () => {
	for (const block of [
		{ schema: BLOCK },
		{ schema: BLOCK, counts: { findings: 0 }, groups: [], raw: {} },
	]) {
		const view = card(block);
		assert.equal(view.security, null);
		assert.match(view.fullSummary, /MIRRORED/);
	}
});

test("unknown enum values degrade to other and unknown", () => {
	const block = rollup();
	block.category = "supply_chain";
	block.groups = [
		{
			name: "edge-7",
			kind: "satellite",
			severity: "apocalyptic",
			findings: [{ id: "X-1", severity: "apocalyptic" }],
		},
	];
	const parsed = parse(block).alert_meta.security;
	assert.equal(parsed.category, "other");
	const view = security(block);
	assert.equal(view.kind, "other");
	assert.equal(view.targets[0].severity, "unknown");
	const markup = html(card(block));
	assert.match(markup, /Affected targets/);
	assert.match(markup, /Unknown severity/);
	assert.doesNotMatch(markup, /apocalyptic|satellite/);
});

test("conflicting counts are shown as claimed, not reconciled with the list", () => {
	const block = rollup();
	block.counts = { findings: 3, targets: 1, actionable: 9 };
	block.groups[2].finding_count = 40;
	const view = card(block);
	assert.deepEqual(
		[
			view.security.counts.findings,
			view.security.counts.targets,
			view.security.counts.actionable,
			view.security.counts.unlisted,
		],
		[3, 1, 9, null],
	);
	const markup = html(view);
	assert.match(markup, /3 findings/);
	assert.match(markup, /1 affected repository/);
	assert.match(markup, /40 findings/);
	assert.doesNotMatch(markup, /not listed/);
});

test("a contradicting group cannot fold or soften an actionable or worse finding", () => {
	const block = rollup();
	block.groups = [
		{
			name: "acme/a",
			severity: "low",
			actionable: false,
			findings: [{ id: "A-1", severity: "critical", actionable: true }],
		},
	];
	const view = security(block);
	assert.equal(view.informationalTargets.length, 0);
	assert.equal(view.targets[0].actionable, true);
	assert.equal(view.targets[0].severity, "critical");
});

test("a block marked not actionable folds groups that do not say otherwise", () => {
	const block = rollup();
	block.actionable = false;
	block.groups = [
		{ name: "acme/a", severity: "low" },
		{ name: "acme/b", severity: "low", actionable: true },
	];
	const view = security(block);
	assert.deepEqual(
		view.targets.map((target) => target.name),
		["acme/b"],
	);
	assert.deepEqual(
		view.informationalTargets.map((target) => target.name),
		["acme/a"],
	);
});

test("only https URLs without credentials become links, and the host is visible", () => {
	const urls = {
		"javascript:alert(1)": null,
		"data:text/html,x": null,
		"http://plain.example.com/a": null,
		"https://user:pw@evil.example.com/a": null,
		"//evil.example.com/a": null,
		"not a url": null,
		[`https://long.example.com/${"a".repeat(600)}`]: null,
		"https://ok.example.com/a?b=1": "ok.example.com",
		/* The printed authority keeps a non-default port the href reaches. */
		"https://ok.example.com:8443/a?b=1": "ok.example.com:8443",
		"https://ok.example.com:443/a": "ok.example.com",
		/* A lookalike prints as punycode, not as the name it imitates. */
		"https://\u0430pple.example.com/": "xn--pple-43d.example.com",
	};
	for (const [url, host] of Object.entries(urls)) {
		const block = rollup();
		block.groups = [
			{
				name: "acme/a",
				url,
				findings: [{ id: "A-1", severity: "high", url }],
			},
		];
		const [target] = security(block).targets;
		assert.equal(target.link?.host ?? null, host, url);
		assert.equal(target.findings[0].link?.host ?? null, host, url);
		const markup = html(card(block));
		const anchors = markup.match(/<a\b[^>]*>/g) ?? [];
		assert.equal(anchors.length, host ? 2 : 0, url);
		for (const anchor of anchors) {
			assert.match(anchor, /rel="noreferrer noopener"/);
			assert.match(anchor, /href="https:/);
		}
		if (host) assert.ok(markup.includes(`>${host}</span>`));
	}
});

test("hostile text stays inert: no markup, image, link, mention or bidi override", () => {
	const hostile =
		"<img src=x onerror=alert(1)> ![p](https://evil.example/p) [c](https://evil.example/c) **b** @channel \u202Egnp\u0007";
	const block = rollup();
	block.groups = [
		{
			name: hostile,
			reason: hostile,
			findings: [{ id: hostile, title: `t ${hostile}`, severity: "high" }],
		},
	];
	block.raw = { [hostile]: hostile, tag: "\u{E0001}\u2028\u0085" };
	const view = card(block);
	const markup = html(view);
	assert.doesNotMatch(markup, /<img\b|<a\b|<strong\b|onerror="/i);
	assert.doesNotMatch(markup, /(?!\n)[\p{Cc}\p{Cf}]/u);
	assert.match(markup, /&lt;img src=x onerror=alert\(1\)&gt;/);
	/* Raw shows what was sent: invisible characters as escapes, still valid JSON. */
	assert.doesNotMatch(view.security.raw, /[\p{Cf}\p{Zl}\p{Zp}]/u);
	assert.match(view.security.raw, /\\u202egnp/);
	assert.deepEqual(JSON.parse(view.security.raw), block.raw);
});

test("oversize raw metadata costs raw only; scalars and arrays are accepted", () => {
	const block = rollup();
	block.raw = { blob: "x".repeat(40_000) };
	assert.equal(security(block).raw, null);
	assert.equal(security(block).targets.length, 2);
	assert.equal(security({ ...rollup(), raw: ["a"] }).raw, '[\n  "a"\n]');
	assert.equal(security({ ...rollup(), raw: null }).raw, null);
});

test("the mirrored tail is not drawn when the block is, and body prose stays on the card", () => {
	const view = card(rollup());
	const markup = html(view);
	assert.equal(view.headline, "CVE rollup");
	assert.equal(view.conciseSummary, "Two need work.");
	assert.equal(view.hasHiddenBody, false);
	assert.doesNotMatch(markup, /MIRRORED/);
	/* No `alert_meta.summary`: the body's own prose still shows, never the mirror. */
	const bare = card(rollup(), { summary: undefined });
	assert.equal(bare.conciseSummary, "Two need work.");
	assert.match(html(bare), /Two need work\./);
	assert.doesNotMatch(html(bare), /MIRRORED/);
	/* No `alert_meta.title`: the body's own title line still names it. */
	assert.equal(card(rollup(), { title: undefined }).headline, "CVE rollup");
});

test("a hub-shaped clipped summary keeps the body's longer summary when the block is present (M1)", () => {
	const fullSummary =
		"Production screening worker backlog grew past 4,200 pending jobs across eu-west-1 and us-east-1 after the upstream vendor rate limit tightened; retry workers are draining slowly and require manual concurrency scaling in backend-services. "
			.repeat(6)
			.trim();
	assert.ok(fullSummary.length > 500 && fullSummary.length <= 2000);
	const clipped = `${fullSummary.slice(0, 500)}…`;
	const body = `[SEV2] FIRING · Vector\nCVE rollup\n${fullSummary}\n${MIRROR}`;
	const withBlock = card(rollup(), { summary: clipped }, { body });
	assert.equal(withBlock.hasHiddenBody, true);
	assert.equal(withBlock.conciseSummary, clipped);
	assert.equal(withBlock.fullSummary, fullSummary);
	assert.equal(withBlock.fullSummary.endsWith("backend-services."), true);
	assert.doesNotMatch(withBlock.fullSummary, /Security: /);
	const withoutBlock = card(undefined, { summary: clipped }, { body });
	assert.ok(withoutBlock.fullSummary.startsWith(fullSummary));
	assert.match(withoutBlock.fullSummary, /MIRRORED/);
});

test("every claimed count renders its digits in every shipped locale", () => {
	const locales = [
		"en",
		"fr",
		"es",
		"zh-CN",
		"ru",
		"vi",
		"ur",
		"hi",
		"ar",
		"ko",
		"pt",
		"uk",
	];
	const counts = [28, 19, 2, 26, 7];
	try {
		for (const locale of locales) {
			m.setLocale(locale);
			const markup = html(card(rollup()), locale);
			const text = markup.replace(/<[^>]*>/g, " ");
			for (const count of counts) {
				assert.match(
					text,
					new RegExp(`(?<!\\d)${count}(?!\\d)`),
					`${locale}: count ${count}`,
				);
			}
			/* The informational fold's own count (ur/hi lost its `#` in round 1). */
			const fold = markup.match(
				/data-security-fold="informational-targets"[^>]*>([\s\S]*?)<\/button>/,
			);
			assert.ok(fold, `${locale}: informational fold rendered`);
			assert.match(
				fold[1].replace(/<[^>]*>/g, " "),
				/\d/,
				`${locale}: informational fold count`,
			);
		}
	} finally {
		m.setLocale("en");
	}
});

test("an out-of-contract raw costs raw only, never the render", () => {
	const block = rollup();
	let deep = { leaf: true };
	for (let i = 0; i < 2_000; i += 1) deep = { next: deep };
	block.raw = deep;
	const nested = security(block);
	assert.equal(nested.raw, null);
	assert.equal(nested.targets.length, 2);
	assert.doesNotThrow(() => html(card(block)));
	block.raw = { list: Array.from({ length: 10_000 }, (_, i) => i) };
	assert.equal(security(block).raw, null);
	block.raw = { blob: "x".repeat(40_000) };
	assert.equal(security(block).raw, null);
});

test("a reply is never a card: a block sent with a reply stays readable mirror prose", () => {
	const reply = parse(
		undefined,
		{},
		{
			id: "bcmsg_2",
			seq: 2,
			thread_root_id: "bcmsg_1",
			alert_meta: undefined,
			body: `Re-notified (fired 2 times): CVE rollup\n${MIRROR}`,
		},
	);
	assert.equal(m.teamBridgeAlertCard(reply), null);
	const row = m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeMessageList, {
			messages: [parse(rollup()), reply],
			labelFor: (sender) => sender.display_label,
			arrivalsEnabled: false,
			locale: "en",
		}),
	);
	assert.match(row, /Re-notified \(fired 2 times\)/);
	assert.match(row, /Security: Findings as reported by the source/);
});

test("a withheld message shows nothing from the block", () => {
	const view = card(rollup(), {}, { body: null });
	assert.equal(view.bodyWithheld, true);
	assert.equal(view.security, null);
	const row = m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeMessageList, {
			messages: [parse(rollup(), {}, { body: null })],
			labelFor: (sender) => sender.display_label,
			arrivalsEnabled: false,
		}),
	);
	assert.match(row, /data-alert-card/);
	assert.doesNotMatch(row, /acme|CVE-2026|28 findings|raw metadata/i);
});

test("a resolved alert keeps the breakdown without an active reading", () => {
	const markup = html(
		card(rollup(), {
			status: "resolved",
			resolved_at: "2026-12-22T15:00:00Z",
		}),
	);
	const zone = markup.slice(markup.indexOf('data-alert-zone="security"'));
	assert.match(zone, /Reported before this alert was resolved/);
	assert.match(zone, /28 findings/);
	assert.match(zone, /acme\/payments/);
	assert.doesNotMatch(zone, /bg-(danger|warning|info)-wash/);
	assert.doesNotMatch(zone, />Actionable</);
	assert.match(html(card(rollup())), />Actionable</);
});

/* ---- Disclosures, in a DOM ---------------------------------------------- */

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const GLOBALS = ["window", "document", "HTMLElement", "Element", "Node"];
const saved = new Map();
before(() => {
	for (const key of GLOBALS) {
		saved.set(key, globalThis[key]);
		globalThis[key] = key === "window" ? dom.window : dom.window[key];
	}
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});
after(() => {
	for (const [key, value] of saved) globalThis[key] = value;
	globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
	dom.window.close();
});

async function mounted(view, run) {
	const mount = dom.window.document.createElement("div");
	dom.window.document.body.append(mount);
	const root = m.createRoot(mount);
	await m.act(async () => {
		root.render(
			m.createElement(m.TeamBridgeAlertCard, { card: view, locale: "en" }),
		);
	});
	const press = (button) =>
		m.act(async () => {
			button.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
	const fold = (hook) => mount.querySelector(`[data-security-fold="${hook}"]`);
	try {
		await run({ mount, press, fold });
	} finally {
		await m.act(async () => root.unmount());
		mount.remove();
	}
}

const body = (button) =>
	dom.window.document.getElementById(button.getAttribute("aria-controls"));

test("20 targets with 50 findings show five targets and three findings each, then the rest on request", async () => {
	const block = rollup();
	block.groups = Array.from({ length: 20 }, (_, group) => ({
		name: `acme/svc-${group}`,
		kind: "service",
		severity: "high",
		actionable: true,
		findings: Array.from({ length: group < 10 ? 4 : 1 }, (_, n) => ({
			id: `CVE-2026-${91000 + group * 10 + n}`,
			severity: "high",
		})),
	}));
	await mounted(card(block), async ({ mount, press, fold }) => {
		const rows = () => mount.querySelectorAll("[data-security-target]").length;
		const ids = () => mount.querySelectorAll("[data-security-finding]").length;
		assert.equal(rows(), 5);
		assert.equal(ids(), 15);

		const more = fold("targets");
		assert.equal(more.tagName, "BUTTON");
		assert.equal(more.textContent, "Show 15 more services");
		assert.equal(more.getAttribute("aria-expanded"), "false");
		assert.equal(more.hasAttribute("aria-controls"), false);
		await press(more);
		assert.equal(more.getAttribute("aria-expanded"), "true");
		assert.equal(more.textContent, "Show fewer");
		assert.ok(body(more).contains(mount.querySelectorAll("li")[0]) === false);
		assert.equal(rows(), 20);

		const findings = fold("findings");
		assert.equal(findings.textContent, "Show 1 more finding");
		assert.equal(
			findings.getAttribute("aria-label"),
			"Show 1 more finding, acme/svc-0",
		);
		for (const button of mount.querySelectorAll(
			'[data-security-fold="findings"]',
		))
			await press(button);
		assert.equal(ids(), 50);

		await press(more);
		assert.equal(rows(), 5);
	});
});

test("informational items start folded, and a folded critical is named on the trigger", async () => {
	await mounted(card(rollup()), async ({ mount, press, fold }) => {
		assert.doesNotMatch(mount.textContent, /acme\/reports|CVE-2026-90006/);
		const targets = fold("informational-targets");
		assert.equal(
			targets.textContent,
			"Show 1 informational repositoryCritical",
		);
		await press(targets);
		assert.equal(targets.textContent, "Hide informational items");
		assert.match(body(targets).textContent, /acme\/reports/);

		const findings = fold("informational-findings");
		assert.equal(
			findings.getAttribute("aria-label"),
			"Show 1 informational finding, acme/auth",
		);
		await press(findings);
		assert.match(body(findings).textContent, /CVE-2026-90006/);
	});
});

test("raw metadata is closed by default and opens as a named, focusable scroller", async () => {
	await mounted(card(rollup()), async ({ mount, press, fold }) => {
		assert.equal(mount.querySelector("[data-security-raw]"), null);
		assert.doesNotMatch(mount.textContent, /nightly/);
		const raw = fold("raw");
		assert.equal(raw.textContent, "Show raw metadata");
		await press(raw);
		assert.equal(raw.textContent, "Hide raw metadata");
		const region = mount.querySelector("[data-security-raw]");
		assert.equal(region.tagName, "SECTION");
		assert.equal(region.getAttribute("tabindex"), "0");
		assert.equal(region.getAttribute("aria-label"), "Raw alert metadata");
		assert.deepEqual(JSON.parse(region.textContent), rollup().raw);
		await press(raw);
		assert.equal(mount.querySelector("[data-security-raw]"), null);
	});
});

test("severity is always a word, and the lists carry names", async () => {
	await mounted(card(rollup()), ({ mount }) => {
		const badges = mount.querySelector("[data-security-severities]");
		assert.equal(badges.getAttribute("aria-label"), "Findings by severity");
		assert.deepEqual(
			[...badges.children].map((item) => item.textContent),
			["Critical 1", "High 9", "Medium 14", "Low 4"],
		);
		const heading = mount.querySelector(
			`[id="${mount
				.querySelector("[data-security-target]")
				.parentElement.getAttribute("aria-labelledby")}"]`,
		);
		assert.equal(heading.textContent, "Affected repositories");
		assert.equal(
			mount.querySelector("[data-security-counts]").textContent,
			"28 findings · 19 affected repositories · 2 actionable · 26 informational · 7 more not listed",
		);
	});
});
