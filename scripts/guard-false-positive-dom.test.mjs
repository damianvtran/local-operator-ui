import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { after, afterEach, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act } from "react";

/**
 * Agent-reported mistaken blocks (`work_false_positive_v1`): desktop contract,
 * fail-closed parser, feature gate and the section's consent behaviour, driven
 * through the real components, hooks and contract against a scripted host.
 *
 * Pinned here: the four ops and their exact routes and body fields; no client SEND
 * op exists; malformed host answers parse to null; an absent feature hides the
 * control; the checkbox is never preselected and ticking it sends nothing; accept
 * posts the freshly fetched offer's id and digest unchanged and a new offer is
 * fetched on every open; `unavailable` draws a disabled row with no reason; the
 * wording the member reads is truthful when the purpose may be sending.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		// jsdom accessors that cannot be read out of context.
	}
}
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globalThis.PointerEvent ??= dom.window.MouseEvent;
const { createRoot } = await import("react-dom/client");
after(() => {
	dom.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});
globalThis.__RIG_ENV__ = {
	VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:1",
	VITE_RADIENT_SERVER_BASE_URL: "https://api.example.invalid/v1",
	VITE_RADIENT_CLIENT_ID: "rig",
	VITE_GOOGLE_CLIENT_ID: "rig.apps.googleusercontent.com",
	VITE_MICROSOFT_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
	VITE_MICROSOFT_TENANT_ID: "common",
	VITE_PUBLIC_POSTHOG_KEY: "",
	VITE_PUBLIC_POSTHOG_HOST: "https://us.i.posthog.com",
	VITE_LOG_LEVEL: "info",
};

let sent = [];
let script = {};
globalThis.window.api = {
	desktop: {
		request: async (request) => {
			sent.push(request);
			const reply = script[request.op];
			if (!reply) return { status: 404, body: { detail: "Not found" } };
			return typeof reply === "function" ? reply(request) : reply;
		},
		feed: { subscribe: () => () => {}, watchState: () => () => {} },
	},
};

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export { desktopEndpoint, desktopRequestSchema } from "./src/shared/desktop-contract";
			export { guardWorkFalsePositive, guardWorkFalsePositiveMaySend, guardWorkFalsePositiveOffer, guardWorkScope } from "./src/shared/guard-work-scope";
			export { GuardWorkFalsePositiveSection, GuardOrgWorkFalsePositive } from "./src/renderer/src/features/guard/guard-work-false-positive-section";
			export { GuardWorkSessionsCard } from "./src/renderer/src/features/guard/guard-work-sessions-card";
			export { createElement };
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
		"@mui/material/styles": "@mui/material/node/styles/index.js",
	},
	external: [
		"react",
		"react-dom",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	packages: "external",
	loader: {
		".css": "empty",
		".png": "empty",
		".svg": "empty",
		".webp": "empty",
	},
	define: { "import.meta.env": "globalThis.__RIG_ENV__" },
	jsx: "automatic",
	minifyWhitespace: true,
	write: false,
});
const bundlePath = new URL(
	`./_guard-false-positive-dom-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	QueryClient,
	QueryClientProvider,
	desktopEndpoint,
	desktopRequestSchema,
	guardWorkFalsePositive,
	guardWorkFalsePositiveMaySend,
	guardWorkFalsePositiveOffer,
	guardWorkScope,
	GuardWorkFalsePositiveSection,
	GuardOrgWorkFalsePositive,
	GuardWorkSessionsCard,
	createElement,
} = await import(bundlePath.href);
await unlink(bundlePath);

const ok = (result) => ({ status: 200, body: { result } });
const caps = (features) =>
	ok({
		desktop_contract: 1,
		desktop_available: true,
		desktop_auth: "bearer",
		features,
	});
const WITH_FEATURE = { approvals: 1, guard: 1, guard_work_false_positive: 1 };
const WITHOUT_FEATURE = { approvals: 1, guard: 1 };
// The host's disclosure shape (core `work_friction_wire.py`): LABEL, newline, TERMS.
const DISCLOSURE =
	"Let agents report mistaken blocks\nOn this computer, agents can report mistaken Guard blocks to Acme Robotics for your selected work teams.";

function fp(over = {}) {
	return {
		tenant_id: "ten_acme",
		state: "off",
		paused: false,
		offer_id: null,
		disclosure_digest: null,
		disclosure: null,
		receipt_id: null,
		delivery: null,
		...over,
	};
}
let offerCount = 0;
// The host's own grammars: 32 hex offer id, "sha256:" + 64 hex digest.
const offerId = (n) => String(n).padStart(32, "a");
const digest = (n) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
function freshOffer() {
	offerCount += 1;
	return fp({
		offer_id: offerId(offerCount),
		disclosure_digest: digest(offerCount),
		disclosure: DISCLOSURE,
	});
}

let container;
let root;
let client;
beforeEach(() => {
	sent = [];
	script = {};
	offerCount = 0;
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
			mutations: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
});
afterEach(async () => {
	await act(async () => {
		root.unmount();
	});
	client.clear();
	container.remove();
});

const q = (selector) => document.querySelector(selector);
const wall = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function render(node) {
	await act(async () => {
		root.render(createElement(QueryClientProvider, { client }, node));
	});
}
async function until(predicate, label, timeoutMs = 1500) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const value = predicate();
		if (value) return value;
		await act(async () => {
			await wall(15);
		});
	}
	throw new Error(`timed out waiting for ${label}`);
}
async function click(el) {
	assert.ok(el, "click target must exist");
	await act(async () => {
		el.click();
	});
}
const mount = (props = {}) =>
	render(
		createElement(GuardOrgWorkFalsePositive, {
			tenantId: "ten_acme",
			orgName: "Acme Robotics",
			...props,
		}),
	);
const ops = () => sent.map((r) => r.op).filter((op) => op !== "capabilities");

/* ----------------------------------------------- contract and routes */

test("four ops map to the owner's exact routes and body fields; strict schemas", () => {
	const cases = [
		[
			{ op: "guard.workFalsePositive.get", tenantId: "ten_acme" },
			{
				path: "/v1/desktop/guard/work-false-positive?tenant_id=ten_acme",
				method: "GET",
			},
		],
		[
			{ op: "guard.workFalsePositive.offer", tenantId: "ten_acme" },
			{
				path: "/v1/desktop/guard/work-false-positive/offer",
				method: "POST",
				body: { tenant_id: "ten_acme" },
			},
		],
		[
			{
				op: "guard.workFalsePositive.accept",
				tenantId: "ten_acme",
				offerId: offerId(1),
				disclosureDigest: digest(2),
			},
			{
				path: "/v1/desktop/guard/work-false-positive/accept",
				method: "POST",
				body: {
					tenant_id: "ten_acme",
					offer_id: offerId(1),
					disclosure_digest: digest(2),
				},
			},
		],
		[
			{ op: "guard.workFalsePositive.withdraw", tenantId: "ten_acme" },
			{
				path: "/v1/desktop/guard/work-false-positive/withdraw",
				method: "POST",
				body: { tenant_id: "ten_acme" },
			},
		],
	];
	for (const [request, expected] of cases) {
		const parsed = desktopRequestSchema.parse(request);
		assert.deepEqual(desktopEndpoint(parsed), expected, request.op);
	}
	const bad = [
		{ op: "guard.workFalsePositive.get" },
		{ op: "guard.workFalsePositive.get", tenantId: "a/b" },
		{ op: "guard.workFalsePositive.offer", tenantId: "ten_acme", extra: 1 },
		{ op: "guard.workFalsePositive.accept", tenantId: "ten_acme" },
		{
			op: "guard.workFalsePositive.accept",
			tenantId: "ten_acme",
			offerId: "has space",
			disclosureDigest: digest(2),
		},
		{
			op: "guard.workFalsePositive.accept",
			tenantId: "ten_acme",
			offerId: offerId(1),
			disclosureDigest: "sha256:abc",
		},
		{
			op: "guard.workFalsePositive.withdraw",
			tenantId: "ten_acme",
			offerId: "x",
		},
	];
	for (const request of bad) {
		assert.equal(
			desktopRequestSchema.safeParse(request).success,
			false,
			JSON.stringify(request),
		);
	}
});

test("no client send op or endpoint exists for agent reports", () => {
	for (const op of [
		"guard.workFalsePositive.send",
		"guard.workFalsePositive.report",
		"guard.workFalsePositive.submit",
		"guard.workFalsePositive.consume",
	]) {
		assert.equal(
			desktopRequestSchema.safeParse({ op, tenantId: "ten_acme" }).success,
			false,
			op,
		);
	}
});

/* ------------------------------------------------------------ parser */

test("parser accepts the contract shape and fails closed to null", () => {
	const good = guardWorkFalsePositive(
		fp({
			state: "active",
			receipt_id: "rcpt_1",
			delivery: { status: "submitted", day: "2026-12-15", receipt_id: "rep_1" },
		}),
	);
	assert.equal(good.state, "active");
	assert.equal(good.delivery.receipt_id, "rep_1");
	assert.equal(guardWorkFalsePositiveMaySend(good), true);
	assert.equal(
		guardWorkFalsePositiveMaySend(guardWorkFalsePositive(fp())),
		false,
	);
	for (const malformed of [
		null,
		"x",
		{},
		fp({ state: "enabled" }),
		{ ...fp(), paused: undefined },
		{ ...fp(), tenant_id: "" },
		fp({ delivery: { status: "teleported", day: "2026-12-15" } }),
		fp({ delivery: { status: "submitted" } }),
		fp({ disclosure: "bidi \u202e override" }),
		fp({ disclosure: "control \u0007 char" }),
		fp({ disclosure: "x".repeat(4001) }),
	]) {
		assert.equal(
			guardWorkFalsePositive(malformed),
			null,
			JSON.stringify(malformed),
		);
	}
	// A usable offer needs all three host values and the `off` state.
	assert.ok(guardWorkFalsePositiveOffer(guardWorkFalsePositive(freshOffer())));
	assert.equal(
		guardWorkFalsePositiveOffer(guardWorkFalsePositive(fp({ offer_id: "o" }))),
		null,
	);
	assert.equal(
		guardWorkFalsePositiveOffer(
			guardWorkFalsePositive({ ...freshOffer(), state: "active" }),
		),
		null,
	);
});

/* ---------------------------------------------------- gate and consent */

test("absent feature hides the whole control and sends nothing", async () => {
	script = { capabilities: caps(WITHOUT_FEATURE) };
	await mount();
	await act(async () => {
		await wall(60);
	});
	assert.equal(q('[data-testid="guard-fp-section"]'), null);
	assert.deepEqual(ops(), []);
});

test("checkbox starts unchecked; ticking sends nothing; accept echoes the fresh offer unchanged", async () => {
	let current = fp();
	script = {
		capabilities: caps(WITH_FEATURE),
		"guard.workFalsePositive.get": () => ok(current),
		"guard.workFalsePositive.offer": () => ok(freshOffer()),
		"guard.workFalsePositive.accept": () => {
			current = fp({ state: "active", receipt_id: "rcpt_9" });
			return ok(current);
		},
	};
	await mount();
	const box = await until(() => {
		const el = q('[data-testid="guard-fp-checkbox"]');
		return el && !el.disabled ? el : null;
	}, "offer loaded");
	assert.equal(box.getAttribute("aria-checked"), "false");
	assert.equal(q('[data-testid="guard-fp-confirm"]').disabled, true);
	assert.equal(
		q('[data-testid="guard-fp-disclosure"]').textContent,
		DISCLOSURE,
	);
	assert.equal(
		q('[data-testid="guard-fp-disclosure"]').getAttribute("lang"),
		"en",
	);
	assert.match(
		q('[data-testid="guard-fp-body"]').textContent,
		/can't recall reports already sent or in transit/,
	);
	assert.match(
		q('[data-testid="guard-fp-context"]').textContent,
		/Acme Robotics · On this computer/,
	);

	await click(box);
	assert.equal(
		q('[data-testid="guard-fp-checkbox"]').getAttribute("aria-checked"),
		"true",
	);
	assert.equal(
		ops().includes("guard.workFalsePositive.accept"),
		false,
		"ticking is not the grant",
	);
	await click(q('[data-testid="guard-fp-confirm"]'));
	await until(() => q('[data-fp-state="active"]'), "active");
	const accept = sent.find((r) => r.op === "guard.workFalsePositive.accept");
	assert.deepEqual(
		{ ...accept },
		{
			op: "guard.workFalsePositive.accept",
			tenantId: "ten_acme",
			offerId: offerId(1),
			disclosureDigest: digest(1),
		},
	);
	assert.equal(
		ops().filter((o) => o === "guard.workFalsePositive.offer").length,
		1,
	);
	assert.match(q('[data-testid="guard-fp-receipt"]').textContent, /rcpt_9/);
	assert.ok(q('[data-testid="guard-fp-withdraw"]'));
	assert.match(
		q('[data-testid="guard-fp-limits"]').textContent,
		/before you finish the session/,
	);
});

test("every open fetches a fresh offer; a failed accept refetches and re-arms unchecked", async () => {
	script = {
		capabilities: caps(WITH_FEATURE),
		"guard.workFalsePositive.get": () => ok(fp()),
		"guard.workFalsePositive.offer": () => ok(freshOffer()),
		"guard.workFalsePositive.accept": () => ({
			status: 409,
			body: { detail: "stale" },
		}),
	};
	await mount();
	await until(
		() =>
			q('[data-testid="guard-fp-checkbox"]') &&
			!q('[data-testid="guard-fp-checkbox"]').disabled,
		"first offer",
	);
	await act(async () => {
		root.unmount();
	});
	root = createRoot(container);
	await mount();
	await until(
		() =>
			q('[data-testid="guard-fp-checkbox"]') &&
			!q('[data-testid="guard-fp-checkbox"]').disabled,
		"second offer",
	);
	assert.equal(
		ops().filter((o) => o === "guard.workFalsePositive.offer").length,
		2,
	);

	await click(q('[data-testid="guard-fp-checkbox"]'));
	await click(q('[data-testid="guard-fp-confirm"]'));
	await until(
		() => q('[data-testid="guard-fp-accept-failed"]'),
		"failure alert",
	);
	await until(
		() =>
			ops().filter((o) => o === "guard.workFalsePositive.offer").length === 3,
		"refetched offer",
	);
	await until(
		() =>
			q('[data-testid="guard-fp-checkbox"]') &&
			!q('[data-testid="guard-fp-checkbox"]').disabled,
		"third offer",
	);
	assert.equal(
		q('[data-testid="guard-fp-checkbox"]').getAttribute("aria-checked"),
		"false",
	);
	assert.equal(q('[data-fp-state="active"]'), null);
});

test("unavailable draws a disabled row with no reason and never fetches an offer", async () => {
	script = {
		capabilities: caps(WITH_FEATURE),
		"guard.workFalsePositive.get": () => ok(fp({ state: "unavailable" })),
	};
	await mount();
	await until(() => q('[data-fp-state="unavailable"]'), "unavailable row");
	assert.equal(q('[data-testid="guard-fp-checkbox"]').disabled, true);
	assert.equal(
		q('[data-testid="guard-fp-status"]').textContent,
		"Agent reports: Not available",
	);
	assert.equal(q('[data-testid="guard-fp-confirm"]'), null);
	assert.equal(ops().includes("guard.workFalsePositive.offer"), false);
});

test("withdraw is a separate control and reports the host's answer", async () => {
	let current = fp({ state: "active", receipt_id: "rcpt_1" });
	script = {
		capabilities: caps(WITH_FEATURE),
		"guard.workFalsePositive.get": () => ok(current),
		"guard.workFalsePositive.withdraw": () => {
			current = fp({ state: "withdrawal_pending", receipt_id: "rcpt_1" });
			return ok(current);
		},
	};
	await mount();
	await click(
		await until(() => q('[data-testid="guard-fp-withdraw"]'), "withdraw"),
	);
	await until(() => q('[data-fp-state="withdrawal_pending"]'), "pending");
	assert.ok(q('[data-testid="guard-fp-withdraw"]'));
	assert.match(
		q('[data-testid="guard-fp-live-region"]').textContent,
		/Radient hasn't confirmed yet/,
	);
	assert.deepEqual(
		{ ...sent.find((r) => r.op === "guard.workFalsePositive.withdraw") },
		{ op: "guard.workFalsePositive.withdraw", tenantId: "ten_acme" },
	);
});

test("an unreadable host answer claims nothing and offers a re-read", async () => {
	script = {
		capabilities: caps(WITH_FEATURE),
		"guard.workFalsePositive.get": ok({ state: "active" }),
	};
	await mount();
	await until(() => q('[data-fp-state="unreadable"]'), "unreadable");
	assert.doesNotMatch(
		q('[data-testid="guard-fp-section"]').textContent,
		/On for this computer/,
	);
	assert.ok(q('[data-testid="guard-fp-retry-read"]'));
	assert.equal(q('[data-testid="guard-fp-checkbox"]'), null);
});

test("paused and every delivery status render with the right announcement role", async () => {
	const roles = {
		submitted: "status",
		already_submitted: "status",
		pending: "status",
		quota: "status",
		refused: "status",
		expired: "status",
		delivery_unknown: "alert",
		failed: "alert",
	};
	for (const [status, role] of Object.entries(roles)) {
		await render(
			createElement(GuardWorkFalsePositiveSection, {
				orgName: "Acme Robotics",
				falsePositive: guardWorkFalsePositive(
					fp({
						state: "active",
						paused: status === "pending",
						receipt_id: "rcpt_1",
						delivery: {
							status,
							day: "2026-12-15",
							receipt_id: status === "submitted" ? "rep_7" : null,
						},
					}),
				),
				onAccept: () => {},
				onWithdraw: () => {},
				onRetryOffer: () => {},
				onRetryRead: () => {},
			}),
		);
		const el = q('[data-testid="guard-fp-delivery"]');
		assert.equal(el.getAttribute("role"), role, status);
		assert.equal(el.getAttribute("data-delivery-status"), status);
		assert.match(el.textContent, /2026-12-15/);
		assert.equal(
			Boolean(q('[data-testid="guard-fp-paused"]')),
			status === "pending",
		);
	}
});

/* ------------------------------------------------------ truthful copy */

test("the card never excludes prior sends, and distinguishes conditional and active limits", async () => {
	const scope = guardWorkScope({
		tenant_id: "ten_acme",
		available: true,
		paused: false,
		selected_team_ids: ["tm_platform"],
		teams: [
			{
				id: "tm_platform",
				name: "Platform",
				source: "org",
				assigned_tenant_id: "ten_acme",
				needs_reselect: false,
			},
		],
		local_checker_status: "local_llm",
	});
	const props = {
		orgName: "Acme Robotics",
		scope,
		onSaveTeams: () => true,
		onPause: () => {},
		onResume: () => {},
		onSendReport: () => true,
	};
	await render(createElement(GuardWorkSessionsCard, props));
	const disclosure = q('[data-testid="guard-work-disclosure"]').textContent;
	assert.ok(
		disclosure.includes("Making a session private stops further sharing."),
	);
	assert.equal(q('[data-testid="guard-work-pause-fp-limits"]'), null);
	for (const mode of ["conditional", "active"]) {
		await render(
			createElement(GuardWorkSessionsCard, {
				...props,
				falsePositiveLimits: mode,
			}),
		);
		const limit = q('[data-testid="guard-work-pause-fp-limits"]').textContent;
		assert.equal(
			limit.startsWith("If you allow agent reports"),
			mode === "conditional",
		);
		assert.ok(limit.includes("before you finish the session"));
		assert.ok(limit.includes("can't be recalled"));
	}
});

test("English catalogue has every new key with context and no 'never shared' claim", async () => {
	const en = JSON.parse(
		await readFile("src/i18n/catalogues/en/ui.guard.json", "utf8"),
	);
	const ctx = JSON.parse(
		await readFile("src/i18n/catalogues/en/ui.guard.context.json", "utf8"),
	);
	const fpKeys = Object.keys(en).filter((k) => k.startsWith("ui.guard.fp_"));
	assert.ok(fpKeys.length >= 25);
	for (const key of [...fpKeys, "ui.guard.work_disclosure"]) {
		assert.ok(ctx[key], `context for ${key}`);
	}
	assert.equal(
		en["ui.guard.session_private_status"],
		"Private session · No further sharing from this session",
	);
	assert.equal(
		en["ui.guard.session_readonly_not_shared"],
		"Read-only · No further sharing from this session",
	);
	assert.equal(en["ui.guard.fp_title"], "Let agents report mistaken blocks");
});

/* ------------------------------------------------ granting / off receipts / pause */

const STATE_ROUTES = (get, extra = {}) => ({
	capabilities: caps(WITH_FEATURE),
	"guard.workFalsePositive.get": get,
	...extra,
});

test("granting claims neither on nor off, offers explicit recovery and never auto-offers", async () => {
	let offers = 0;
	script = STATE_ROUTES(() => ok(fp({ state: "granting" })), {
		"guard.workFalsePositive.offer": () => {
			offers += 1;
			return ok(fp({ state: "active", receipt_id: "rcpt_ok" }));
		},
	});
	await mount();
	await until(() => q('[data-fp-state="granting"]'), "granting");
	const text = q('[data-testid="guard-fp-section"]').textContent;
	assert.match(text, /couldn't confirm your choice/);
	assert.doesNotMatch(text, /Agent reports: (On|Off)/);
	assert.equal(q('[data-testid="guard-fp-checkbox"]'), null);
	assert.equal(offers, 0, "no automatic /offer while granting");
	assert.match(
		q("[data-fp-limits]").textContent,
		/^If you allow agent reports/,
	);
	// Explicit recovery renders the refreshed state the host returned.
	await click(q('[data-testid="guard-fp-retry-offer"]'));
	await until(() => q('[data-fp-state="active"]'), "refreshed active");
	assert.equal(offers, 1);
});

test("off after withdrawal keeps its receipt, last delivery and limits visible", async () => {
	script = STATE_ROUTES(
		() =>
			ok(
				fp({
					receipt_id: "rcpt_old",
					delivery: {
						status: "submitted",
						day: "2026-12-14",
						receipt_id: "rep_3",
					},
				}),
			),
		{ "guard.workFalsePositive.offer": () => ok(freshOffer()) },
	);
	await mount();
	await until(() => q('[data-fp-state="off"]'), "off");
	assert.match(q('[data-testid="guard-fp-receipt"]').textContent, /rcpt_old/);
	assert.match(
		q('[data-testid="guard-fp-report-receipt"]').textContent,
		/rep_3/,
	);
	assert.ok(q('[data-fp-limits="conditional"]'));
});

test("paused makes no offer call; an offer that answers unavailable keeps off and does not retry", async () => {
	let offers = 0;
	script = STATE_ROUTES(() => ok(fp({ paused: true })), {
		"guard.workFalsePositive.offer": () => {
			offers += 1;
			return ok(fp({ state: "unavailable" }));
		},
	});
	await mount();
	await until(() => q('[data-fp-state="off"]'), "paused off");
	await act(async () => {
		await new Promise((r) => setTimeout(r, 60));
	});
	assert.equal(offers, 0);
	assert.ok(q('[data-testid="guard-fp-paused"]'));
	await act(async () => {
		root.unmount();
	});
	root = createRoot(container);
	script["guard.workFalsePositive.get"] = () => ok(fp());
	await mount();
	await until(
		() => q('[data-testid="guard-fp-offer-unavailable"]'),
		"offer unavailable",
	);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 60));
	});
	assert.equal(offers, 1, "no retry loop");
	assert.match(q('[data-testid="guard-fp-status"]').textContent, /Off/);
	assert.equal(q('[data-testid="guard-fp-retry-offer"]'), null);
});

test("a pending withdrawal keeps an explicit withdraw retry", async () => {
	script = STATE_ROUTES(
		() => ok(fp({ state: "withdrawal_pending", receipt_id: "rcpt_1" })),
		{
			"guard.workFalsePositive.withdraw": () => ok(fp({ state: "off" })),
		},
	);
	await mount();
	await until(() => q('[data-fp-state="withdrawal_pending"]'), "pending");
	await click(q('[data-testid="guard-fp-withdraw"]'));
	await until(
		() => ops().includes("guard.workFalsePositive.withdraw"),
		"withdraw sent",
	);
});

const choiceBox = () => q('[data-testid="guard-fp-checkbox"]');
const readyBox = () => choiceBox() && !choiceBox().disabled && choiceBox();
const refreshChoice = () =>
	act(async () => {
		await client.invalidateQueries({
			queryKey: ["desktop", "guard", "work-false-positive"],
		});
	});

test("unresolved accept consumes the tick; recovery is explicit, unchecked and independently withdrawable", async () => {
	let state = "off";
	script = STATE_ROUTES(() => ok(fp({ state })), {
		"guard.workFalsePositive.offer": () => ok({ ...freshOffer(), state }),
		"guard.workFalsePositive.accept": () => {
			state = "granting";
			return ok(fp({ state }));
		},
		"guard.workFalsePositive.withdraw": () => {
			state = "withdrawal_pending";
			return ok(fp({ state }));
		},
	});
	await mount();
	await click(await until(readyBox, "initial offer"));
	await click(q('[data-testid="guard-fp-confirm"]'));
	await click(
		await until(() => {
			const retry = q('[data-testid="guard-fp-retry-offer"]');
			return retry && !retry.disabled && retry;
		}, "explicit recovery"),
	);
	const box = await until(readyBox, "recovery offer");
	assert.equal(offerCount, 2);
	assert.equal(box.getAttribute("aria-checked"), "false");
	assert.equal(q('[data-testid="guard-fp-confirm"]').disabled, true);
	assert.equal(document.body.textContent.includes("Agent reports: Off"), false);
	await click(q('[data-testid="guard-fp-withdraw"]'));
	await until(() => q('[data-fp-state="withdrawal_pending"]'), "withdrawal");
});

test("pause, authority loss and read errors discard the gesture; a repeated offer cannot be accepted", async () => {
	let reply = ok(fp());
	const first = freshOffer();
	script = STATE_ROUTES(() => reply, {
		"guard.workFalsePositive.offer": () => ok(first),
	});
	await mount();
	await click(await until(readyBox, "first choice"));
	reply = ok(fp({ paused: true }));
	await refreshChoice();
	await until(() => choiceBox()?.disabled, "paused");
	assert.equal(choiceBox().getAttribute("aria-checked"), "false");
	reply = ok(fp());
	await refreshChoice();
	await until(
		() => q('[data-testid="guard-fp-offer-failed"]'),
		"reused offer rejected",
	);
	script["guard.workFalsePositive.offer"] = () => ok(freshOffer());
	await click(q('[data-testid="guard-fp-retry-offer"]'));
	await click(await until(readyBox, "new choice"));
	await mount({ canAnswer: false });
	assert.equal(choiceBox().disabled, true);
	await mount();
	assert.equal(
		(await until(readyBox, "restored choice")).getAttribute("aria-checked"),
		"false",
	);
	reply = { status: 500, body: { detail: "unreadable" } };
	await refreshChoice();
	await until(() => q('[data-fp-state="unreadable"]'), "failed GET");
	assert.equal(choiceBox(), null);
	assert.equal(ops().includes("guard.workFalsePositive.accept"), false);
});

test("account changes and wrong-tenant replies cannot expose prior receipts", async () => {
	let reply = ok(fp({ state: "active", receipt_id: "old_receipt" }));
	script = STATE_ROUTES(() => reply);
	await mount({ accountId: "member_one" });
	await until(() => q('[data-testid="guard-fp-receipt"]'), "prior receipt");
	reply = ok(
		fp({
			tenant_id: "other_org",
			state: "active",
			receipt_id: "foreign_receipt",
		}),
	);
	await mount({ accountId: "member_two" });
	await until(() => q('[data-fp-state="unreadable"]'), "mismatched reply");
	assert.equal(q('[data-testid="guard-fp-receipt"]'), null);
});
