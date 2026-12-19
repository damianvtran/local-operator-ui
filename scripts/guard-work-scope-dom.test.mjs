import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, afterEach, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * RADIENT GUARD C4 WORK-ONLY SHARING ON THE DESKTOP:
 * real components, hooks, schemas and desktop contract against a real
 * `QueryClient`, with only `window.api.desktop` scripted.
 *
 * Covers:
 *  - all 9 C4 desktop ops (`desktopRequestSchema`, `desktopEndpoint`, long
 *    deadline for `guard.sessions.finish`, closed report enum, path safety);
 *  - pure model helpers (`guardWorkScope`, `guardSessionScope`,
 *    `partitionWorkScopeTeams`, `selectedWorkTeams`, `eligibleWorkOrgs`,
 *    `isWorkScopeUnsupportedError`, `isGuardSessionReadOnly`);
 *  - graceful 404 degradation against older `local-operator` hosts and zero
 *    extra calls for non-Team accounts;
 *  - Settings → Work sessions card (empty, selected, 4-group Team Picker,
 *    other-org disablement, focus return, single live region, Pause -> Pausing
 *    -> Paused / Retry -> Resume, deliberate Send a report during Work Pause
 *    vs blocked when Guard is stopped);
 *  - In-session work scope controls (plain New Chat + live header Start work submenu,
 *    temporary hiding, active eligible bar, Keep private confirm + irreversible
 *    hint, single-click Finish without pop-up + double-click latch + checking /
 *    queued / read-only "Usage data shared with <Org>" / "Not shared" +
 *    Continue in new session).
 */

const bootstrapDOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
for (const key of Object.getOwnPropertyNames(bootstrapDOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = bootstrapDOM.window[key];
	} catch {
		// jsdom accessors that cannot be read out of context.
	}
}
globalThis.window = bootstrapDOM.window;
globalThis.document = bootstrapDOM.window.document;
globalThis.localStorage = bootstrapDOM.window.localStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.CustomEvent = bootstrapDOM.window.CustomEvent;
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globalThis.PointerEvent ??= bootstrapDOM.window.MouseEvent;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
after(() => {
	bootstrapDOM.window.close();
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

const ASSIGNED_ELSEWHERE_RE =
	/Assigned to another organization\. Remove it there before moving it here\./;
const SUMMARY_SELECTED_RE =
	/Work sessions: 2 teams selected · Platform, Applied ML/;
const PAUSED_ANNOUNCED_RE = /Work session sharing paused/;
const START_WORK_ACME_RE = /Start work for Acme Robotics/;
const UNSHARED_RE = /Unshared session/;
const WORKING_RE = /Working/;
const KEEP_PRIVATE_HINT_RE =
	/Applies to this session; you can't undo it\. Pending activity is discarded\./;
const KEEP_PRIVATE_POST_FINISH_HINT_RE =
	/Applies to this session; you can't undo it\. Pending activity is discarded, though a send already in progress may finish\./;
const WORK_UNAVAILABLE_CHECKER_RE =
	/Work sessions: Not sharing · Local check unavailable on this device/;
const WORK_UNAVAILABLE_GENERIC_RE =
	/Work sessions: Not sharing · Unavailable on this host/;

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
		feed: {
			subscribe: () => () => {},
			watchState: () => () => {},
		},
	},
};

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export { desktopEndpoint, desktopRequestSchema, desktopRequestDeadlineMs } from "./src/shared/desktop-contract";
			export {
				guardWorkScope,
				guardWorkToggleAck,
				guardReportReceipt,
				guardSessionScope,
				isWorkScopeUnsupportedError,
				isWorkScopeUnavailable,
				isTeamAssignedToOtherOrg,
				canSelectWorkTeam,
				partitionWorkScopeTeams,
				selectedWorkTeams,
				eligibleWorkOrgs,
				canSendGuardReport,
				isGuardSessionReadOnly,
				isGuardSessionInProgress,
			} from "./src/shared/guard-work-scope";
			export { setLocale } from "./src/i18n/locale";
			export { GuardWorkSessionsCard, GuardOrgWorkSessions } from "./src/renderer/src/features/guard/guard-work-sessions-card";
			export { ChatHeader } from "./src/renderer/src/features/chat/components/chat-header";
			export { GuardSessionWorkBar, guardSessionBarMode, useGuardSessionWorkControl } from "./src/renderer/src/features/guard/guard-session-work-bar";
			export { guardKeys, useGuardWorkScope, useGuardSessionScope } from "./src/renderer/src/features/guard/guard-hooks";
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
	// Keep the combined ChatHeader + 8-locale i18n test bundle below Node 22's
	// 16 MiB single-ESM-file V8 memory cliff (without altering identifiers or
	// assertions).
	minifyWhitespace: true,
	write: false,
});

const bundlePath = new URL(
	`./_guard-work-scope-dom-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	QueryClient,
	QueryClientProvider,
	desktopEndpoint,
	desktopRequestSchema,
	desktopRequestDeadlineMs,
	guardWorkScope,
	guardWorkToggleAck,
	guardReportReceipt,
	guardSessionScope,
	isWorkScopeUnsupportedError,
	isWorkScopeUnavailable,
	isTeamAssignedToOtherOrg,
	canSelectWorkTeam,
	partitionWorkScopeTeams,
	selectedWorkTeams,
	eligibleWorkOrgs,
	canSendGuardReport,
	isGuardSessionReadOnly,
	isGuardSessionInProgress,
	setLocale,
	GuardWorkSessionsCard,
	GuardOrgWorkSessions,
	ChatHeader,
	GuardSessionWorkBar,
	guardSessionBarMode,
	useGuardSessionWorkControl,
	guardKeys,
	createElement,
} = await import(bundlePath.href);
await unlink(bundlePath);

const noop = () => {};
const noopTrue = () => true;
const ok = (result) => ({ status: 200, body: { result } });
const err = (status, detail = "error") => ({ status, body: { detail } });
const caps = (features) =>
	ok({
		desktop_contract: 1,
		desktop_available: true,
		desktop_auth: "bearer",
		features,
	});
const GUARD_PLANE = { approvals: 1, guard: 1 };

function sampleOrg(over = {}) {
	return {
		tenant: "ten_acme",
		org: "Acme Robotics",
		role: "member",
		state: "sharing",
		reason: "",
		since: null,
		answered_via: "",
		scopes_shared: ["decisions", "task_time", "reports"],
		prompt: null,
		can_revoke: true,
		can_share_again: false,
		...over,
	};
}

function sampleScope(over = {}) {
	return {
		tenant_id: "ten_acme",
		available: true,
		unavailable_reason: null,
		paused: false,
		policy_gen: 3,
		selected_team_ids: ["tm_platform", "local_applied"],
		teams: [
			{
				id: "tm_platform",
				name: "Platform",
				source: "org",
				assigned_tenant_id: "ten_acme",
				needs_reselect: false,
			},
			{
				id: "tm_security",
				name: "Security",
				source: "org",
				assigned_tenant_id: "ten_acme",
				needs_reselect: false,
			},
			{
				id: "local_applied",
				name: "Applied ML",
				source: "local",
				assigned_tenant_id: "ten_acme",
				needs_reselect: false,
			},
			{
				id: "local_legacy",
				name: "Legacy Ops",
				source: "local",
				assigned_tenant_id: "ten_acme",
				needs_reselect: true,
			},
			{
				id: "local_personal",
				name: "Weekend Experiments",
				source: "local",
				assigned_tenant_id: null,
				needs_reselect: false,
			},
			{
				id: "local_birch",
				name: "Birch Consulting",
				source: "local",
				assigned_tenant_id: "ten_birch",
				needs_reselect: false,
			},
		],
		local_checker_status: "local_llm",
		...over,
	};
}

function sampleSession(over = {}) {
	return {
		session_id: "a1b2c3d4e5f6",
		bound: true,
		tenant_id: "ten_acme",
		org_name: "Acme Robotics",
		team_id: "tm_platform",
		team_name: "Platform",
		private: false,
		temporary: false,
		sealed: false,
		share_state: "eligible",
		...over,
	};
}

let container;
let root;
let client;

beforeEach(() => {
	sent = [];
	script = {};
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

async function render(node) {
	await act(async () => {
		root.render(createElement(QueryClientProvider, { client }, node));
	});
}

const q = (selector) => document.querySelector(selector);
const qa = (selector) => [...document.querySelectorAll(selector)];
const text = () => document.body.textContent ?? "";
const wall = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/* ------------------------------------------- 1. Contract & wire mapping */

test("all 9 C4 work-scope desktop ops match frozen backend routes and enforce closed schemas", () => {
	const cases = [
		[
			{ op: "guard.workScope.get", tenantId: "ten_acme" },
			{
				path: "/v1/desktop/guard/work-scope?tenant_id=ten_acme",
				method: "GET",
			},
		],
		[
			{
				op: "guard.workScope.save",
				tenantId: "ten_acme",
				teamIds: ["tm_platform", "local_applied"],
			},
			{
				path: "/v1/desktop/guard/work-scope",
				method: "PUT",
				body: {
					tenant_id: "ten_acme",
					team_ids: ["tm_platform", "local_applied"],
				},
			},
		],
		[
			{ op: "guard.workScope.pause", tenantId: "ten_acme" },
			{
				path: "/v1/desktop/guard/work-scope/pause",
				method: "POST",
				body: { tenant_id: "ten_acme" },
			},
		],
		[
			{ op: "guard.workScope.resume", tenantId: "ten_acme" },
			{
				path: "/v1/desktop/guard/work-scope/resume",
				method: "POST",
				body: { tenant_id: "ten_acme" },
			},
		],
		[
			{
				op: "guard.reports.send",
				tenantId: "ten_acme",
				kind: "credential_exposure",
			},
			{
				path: "/v1/desktop/guard/reports/send",
				method: "POST",
				body: { tenant_id: "ten_acme", kind: "credential_exposure" },
			},
		],
		[
			{ op: "guard.sessions.get", sessionId: "a1b2c3d4e5f6" },
			{ path: "/v1/desktop/guard/sessions/a1b2c3d4e5f6", method: "GET" },
		],
		[
			{
				op: "guard.sessions.bind",
				sessionId: "a1b2c3d4e5f6",
				tenantId: "ten_acme",
				teamId: "tm_platform",
			},
			{
				path: "/v1/desktop/guard/sessions/a1b2c3d4e5f6/bind",
				method: "POST",
				body: { tenant_id: "ten_acme", team_id: "tm_platform" },
			},
		],
		[
			{ op: "guard.sessions.private", sessionId: "a1b2c3d4e5f6" },
			{
				path: "/v1/desktop/guard/sessions/a1b2c3d4e5f6/private",
				method: "POST",
			},
		],
		[
			{ op: "guard.sessions.finish", sessionId: "a1b2c3d4e5f6" },
			{
				path: "/v1/desktop/guard/sessions/a1b2c3d4e5f6/finish",
				method: "POST",
			},
		],
	];

	for (const [request, expected] of cases) {
		const parsed = desktopRequestSchema.parse(request);
		const endpoint = desktopEndpoint(parsed);
		assert.equal(endpoint.path, expected.path);
		assert.equal(endpoint.method, expected.method);
		assert.deepEqual(endpoint.body, expected.body);
	}

	// Finish gets the long budget (90s) because it runs a local check.
	assert.equal(
		desktopRequestDeadlineMs({
			op: "guard.sessions.finish",
			sessionId: "a1b2c3d4e5f6",
		}),
		90_000,
	);

	// Reject path traversal, unknown report kinds, and any session prefill on reports.
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "guard.workScope.get",
			tenantId: "../escape",
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "guard.sessions.bind",
			sessionId: "a1b2c3d4e5f6",
			tenantId: "ten_acme",
			teamId: "../escape",
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "guard.reports.send",
			tenantId: "ten_acme",
			kind: "custom_free_text",
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "guard.reports.send",
			tenantId: "ten_acme",
			kind: "other",
			session_id: "a1b2c3d4e5f6",
		}).success,
		false,
	);
});

/* ------------------------------------------- 2. Pure model & parsers */

test("work-scope parser sanitises untrusted names, partitions into 4 groups, and blocks other-org local teams", () => {
	const parsed = guardWorkScope(
		sampleScope({
			teams: [
				{
					id: "tm_1",
					name: "Plat\u202Eform\u200B",
					source: "org",
					assigned_tenant_id: "ten_acme",
					needs_reselect: false,
				},
				{
					id: "loc_here",
					name: "Local Here",
					source: "local",
					assigned_tenant_id: "ten_acme",
					needs_reselect: false,
				},
				{
					id: "loc_reselect",
					name: "Needs Check",
					source: "local",
					assigned_tenant_id: "ten_acme",
					needs_reselect: true,
				},
				{
					id: "loc_unassigned",
					name: "Unassigned Local",
					source: "local",
					assigned_tenant_id: null,
					needs_reselect: false,
				},
				{
					id: "loc_other",
					name: "Other Org Team",
					source: "local",
					assigned_tenant_id: "ten_other",
					needs_reselect: false,
				},
			],
			selected_team_ids: ["tm_1", "loc_reselect", "loc_other"],
		}),
	);
	assert.ok(parsed);
	assert.equal(parsed.teams[0].name, "Platform");

	const groups = partitionWorkScopeTeams(parsed);
	assert.deepEqual(
		groups.orgTeams.map((t) => t.id),
		["tm_1"],
	);
	assert.deepEqual(
		groups.localConfirmed.map((t) => t.id),
		["loc_here"],
	);
	assert.deepEqual(
		groups.needsReselect.map((t) => t.id),
		["loc_reselect"],
	);
	assert.deepEqual(
		groups.localUnassigned.map((t) => t.id),
		["loc_unassigned", "loc_other"],
	);

	assert.equal(isTeamAssignedToOtherOrg(parsed.teams[4], "ten_acme"), true);
	assert.equal(canSelectWorkTeam(parsed.teams[4], "ten_acme"), false);
	assert.equal(canSelectWorkTeam(parsed.teams[3], "ten_acme"), true);

	// Selected teams eligible for work binding exclude needs_reselect and other-org teams.
	assert.deepEqual(
		selectedWorkTeams(parsed).map((t) => t.id),
		["tm_1"],
	);

	// Eligible orgs filter out paused, unavailable, empty-selection, and non-sharing orgs.
	const map = new Map([
		["ten_acme", parsed],
		[
			"ten_paused",
			guardWorkScope(sampleScope({ tenant_id: "ten_paused", paused: true })),
		],
		[
			"ten_unavail",
			guardWorkScope(
				sampleScope({ tenant_id: "ten_unavail", available: false }),
			),
		],
	]);
	const eligible = eligibleWorkOrgs(
		[
			sampleOrg({ tenant: "ten_acme", state: "sharing" }),
			sampleOrg({ tenant: "ten_paused", state: "sharing" }),
			sampleOrg({ tenant: "ten_unavail", state: "sharing" }),
			sampleOrg({ tenant: "ten_stopped", state: "paused" }),
		],
		map,
	);
	assert.deepEqual(
		eligible.map((o) => o.tenantId),
		["ten_acme"],
	);

	assert.equal(canSendGuardReport(sampleOrg({ state: "sharing" })), true);
	assert.equal(
		canSendGuardReport(sampleOrg({ state: "sharing_pending" })),
		true,
	);
	assert.equal(canSendGuardReport(sampleOrg({ state: "paused" })), false);
	assert.equal(canSendGuardReport(sampleOrg({ state: "not_sharing" })), false);

	assert.equal(isWorkScopeUnsupportedError({ status: 404 }), true);
	assert.equal(isWorkScopeUnsupportedError({ status: 405 }), true);
	assert.equal(isWorkScopeUnsupportedError({ status: 501 }), true);
	assert.equal(isWorkScopeUnsupportedError({ status: 500 }), false);
	assert.equal(isWorkScopeUnsupportedError(null), false);

	assert.deepEqual(guardWorkToggleAck({ paused: true }), {
		scope: null,
		paused: true,
	});
	assert.ok(
		guardReportReceipt({
			receipt_id: "rcpt_1",
			action_id: "act_1",
			committed_at: "2026-12-01T12:00:00Z",
		}),
	);

	const shared = guardSessionScope(
		sampleSession({ sealed: true, share_state: "shared" }),
	);
	assert.equal(isGuardSessionReadOnly(shared), true);
	assert.equal(isGuardSessionInProgress(shared), false);
	const checking = guardSessionScope(
		sampleSession({ sealed: true, share_state: "checking" }),
	);
	assert.equal(isGuardSessionReadOnly(checking), true);
	assert.equal(isGuardSessionInProgress(checking), true);
});

/* --------------------------------- 3. Graceful 404 & non-Team degradation */

test("older backend returning 404 hides Settings work-sessions and in-session controls cleanly without errors", async () => {
	script = {
		capabilities: caps(GUARD_PLANE),
		"guard.status": ok({
			mode: "orgs",
			badge: "sharing",
			orgs: [sampleOrg()],
			insights: [],
			backup_days: 31,
			this_computer: "Mac",
			can_answer: true,
			team_url: "https://console.radienthq.com/dashboard/team",
		}),
		"guard.workScope.get": err(404, "Not Found"),
		"guard.sessions.get": err(404, "Not Found"),
	};

	let controlResult = null;
	const Probe = () => {
		controlResult = useGuardSessionWorkControl({
			sessionId: "a1b2c3d4e5f6",
			isFreshSession: true,
			isTemporary: false,
			onContinueInNewSession: noop,
		});
		return createElement(
			"div",
			null,
			createElement(GuardOrgWorkSessions, { org: sampleOrg() }),
			controlResult.bar,
		);
	};

	await render(createElement(Probe));
	await until(
		() => sent.some((r) => r.op === "guard.workScope.get"),
		"workScope 404 probe",
	);
	await wall(40);
	assert.equal(q('[data-testid="guard-work-sessions-card"]'), null);
	assert.equal(q('[data-testid="guard-session-work-bar"]'), null);
	assert.equal(q('[role="alert"]'), null);
	assert.equal(controlResult.readOnly, false);
});

test("non-Team account makes zero work-scope or session-scope calls in chat", async () => {
	script = {
		capabilities: caps(GUARD_PLANE),
		"guard.status": ok({
			mode: "non_team",
			badge: "",
			orgs: [],
			insights: [],
			backup_days: null,
			this_computer: "Mac",
			can_answer: true,
			team_url: "https://console.radienthq.com/dashboard/team",
		}),
	};

	const Probe = () => {
		const ctrl = useGuardSessionWorkControl({
			sessionId: "a1b2c3d4e5f6",
			isFreshSession: true,
			isTemporary: false,
			onContinueInNewSession: noop,
		});
		return createElement("div", null, ctrl.bar);
	};

	await render(createElement(Probe));
	await until(() => sent.some((r) => r.op === "guard.status"), "guard.status");
	await wall(40);
	assert.equal(
		sent.some(
			(r) =>
				r.op.startsWith("guard.workScope.") ||
				r.op.startsWith("guard.sessions."),
		),
		false,
	);
});

/* ------------------------------ 4. Settings → Work sessions card & modals */

test("Work sessions card renders empty and selected states, disclosure copy, 4 picker groups, and returns focus", async () => {
	const savedCalls = [];
	const scope = guardWorkScope(sampleScope({ selected_team_ids: [] }));
	await render(
		createElement(GuardWorkSessionsCard, {
			orgName: "Acme Robotics",
			scope,
			onSaveTeams: (ids) => {
				savedCalls.push(ids);
				return true;
			},
			onPause: noop,
			onResume: noop,
			onSendReport: noopTrue,
		}),
	);

	assert.equal(
		q('[data-testid="guard-work-summary"]').textContent,
		"Work sessions: Not sharing · No teams selected",
	);
	assert.equal(
		q('[data-testid="guard-work-teams-trigger"]').textContent,
		"Choose teams",
	);
	assert.equal(
		q('[data-testid="guard-work-disclosure"]').textContent,
		"Work session activity is shared only after a session is finished and checked on this device, except for any mistaken-block reports you've allowed agents to send. Making a session private stops further sharing. The local check excludes personal, mixed, and uncertain sessions, but can miss context.",
	);

	// Open Team Picker -> verify all 4 grouped sections & disabled other-org local team.
	const trigger = q('[data-testid="guard-work-teams-trigger"]');
	await click(trigger);
	await until(
		() => q('[data-testid="guard-work-team-picker-dialog"]'),
		"team picker dialog",
	);
	assert.ok(q('[data-testid="guard-work-group-org"]'));
	assert.ok(q('[data-testid="guard-work-group-local-confirmed"]'));
	assert.ok(q('[data-testid="guard-work-group-needs-reselect"]'));
	assert.ok(q('[data-testid="guard-work-group-local-unassigned"]'));

	const otherOrgCheckbox = q(
		'[data-testid="guard-work-team-checkbox-local_birch"]',
	);
	assert.equal(otherOrgCheckbox.disabled, true);
	assert.match(
		q('[data-testid="guard-work-team-assigned-elsewhere-local_birch"]')
			.textContent,
		ASSIGNED_ELSEWHERE_RE,
	);

	// Select Platform and Applied ML, then save -> dialog closes & focus returns to trigger.
	await click(q('[data-testid="guard-work-team-checkbox-tm_platform"]'));
	await click(q('[data-testid="guard-work-team-checkbox-local_applied"]'));
	await click(q('[data-testid="guard-work-picker-save"]'));
	await until(
		() => !q('[data-testid="guard-work-team-picker-dialog"]'),
		"picker closed",
	);
	assert.deepEqual(savedCalls, [["tm_platform", "local_applied"]]);
	// Radix restores focus on a timer after the dialog leaves the DOM. Check
	// identity without asking Node to diff React's entire Fiber tree on failure.
	await until(
		() => document.activeElement === trigger,
		"focus to return to the team picker trigger",
	);
});

test("live GuardOrgWorkSessions handles Pause -> Pausing -> Retry -> Paused -> Resume and Send a report during Work Pause", async () => {
	let pauseDeferred = null;
	let failNextPause = true;
	let currentScope = sampleScope();

	script = {
		capabilities: caps(GUARD_PLANE),
		"guard.workScope.get": () => ok(currentScope),
		"guard.workScope.pause": () => {
			if (failNextPause) {
				failNextPause = false;
				return err(503, "host offline");
			}
			return new Promise((resolve) => {
				pauseDeferred = () => {
					currentScope = { ...currentScope, paused: true };
					resolve(ok(currentScope));
				};
			});
		},
		"guard.workScope.resume": () => {
			currentScope = { ...currentScope, paused: false };
			return ok(currentScope);
		},
		"guard.reports.send": () =>
			ok({
				receipt_id: "rcpt_42",
				action_id: "act_42",
				committed_at: "2026-12-01T12:00:00Z",
			}),
	};

	await render(createElement(GuardOrgWorkSessions, { org: sampleOrg() }));
	await until(
		() => q('[data-testid="guard-work-sessions-card"]'),
		"live work sessions card",
	);
	assert.match(
		q('[data-testid="guard-work-summary"]').textContent,
		SUMMARY_SELECTED_RE,
	);
	assert.equal(
		q('[data-testid="guard-work-pause-status"]').textContent,
		"Sharing eligible work from this installation",
	);

	// 1st pause attempt fails -> Retry state (never claims paused).
	await click(q('[data-testid="guard-work-pause-btn"]'));
	await until(
		() => q('[data-testid="guard-work-pause-retry-btn"]'),
		"pause retry button",
	);
	assert.equal(
		q('[data-testid="guard-work-pause-status"]').textContent,
		"Couldn't confirm pause · Check host connection",
	);

	// Retry enters disabled "Pausing…" state while in flight, then settles to "Paused".
	await click(q('[data-testid="guard-work-pause-retry-btn"]'));
	await until(
		() =>
			q('[data-testid="guard-work-pause-status"]')?.getAttribute(
				"data-pause-state",
			) === "pausing",
		"pausing in flight",
	);
	assert.equal(
		q('[data-testid="guard-work-pause-status"]').textContent,
		"Pausing… · Confirming that the host has stopped new sends",
	);
	assert.equal(q('[data-testid="guard-work-pause-btn"]').disabled, true);

	await act(async () => {
		pauseDeferred();
	});
	await until(
		() => q('[data-testid="guard-work-resume-btn"]'),
		"resume button after pause",
	);
	assert.equal(
		q('[data-testid="guard-work-pause-status"]').textContent,
		"Paused · Pending activity discarded",
	);
	assert.match(
		q('[data-testid="guard-work-live-region"]').textContent,
		PAUSED_ANNOUNCED_RE,
	);

	// Deliberate Send a report STILL works during Work Pause!
	const reportTrigger = q('[data-testid="guard-report-trigger"]');
	assert.equal(reportTrigger.disabled, false);
	await click(reportTrigger);
	await until(() => q('[data-testid="guard-report-dialog"]'), "report dialog");
	// Submit is disabled until a closed kind is explicitly chosen (zero prefills).
	assert.equal(q('[data-testid="guard-report-submit"]').disabled, true);
	await click(q('[data-testid="guard-report-kind-credential_exposure"]'));
	assert.equal(q('[data-testid="guard-report-submit"]').disabled, false);
	await click(q('[data-testid="guard-report-submit"]'));
	await until(() => !q('[data-testid="guard-report-dialog"]'), "report sent");

	const reportReq = sent.find((r) => r.op === "guard.reports.send");
	assert.deepEqual(reportReq, {
		op: "guard.reports.send",
		tenantId: "ten_acme",
		kind: "credential_exposure",
	});
	assert.equal(
		q('[data-testid="guard-report-sent"]').textContent,
		"Report sent to Acme Robotics.",
	);

	// Resume sharing returns to active state.
	await click(q('[data-testid="guard-work-resume-btn"]'));
	await until(
		() =>
			q('[data-testid="guard-work-pause-status"]')?.getAttribute(
				"data-pause-state",
			) === "active",
		"resumed active state",
	);
	assert.equal(
		q('[data-testid="guard-work-pause-status"]').textContent,
		"Sharing eligible work from this installation",
	);
});

test("Send a report is blocked when Guard sharing is Stopped", async () => {
	const scope = guardWorkScope(sampleScope());
	await render(
		createElement(GuardWorkSessionsCard, {
			orgName: "Acme Robotics",
			scope,
			guardStopped: true,
			onSaveTeams: noop,
			onPause: noop,
			onResume: noop,
			onSendReport: noopTrue,
		}),
	);
	assert.equal(q('[data-testid="guard-report-trigger"]').disabled, true);
	assert.ok(q('[data-testid="guard-report-blocked"]'));
});

/* -------------------------------- 5. In-session work scope controls */

test("unbound sessions and temporary sessions have no inline work bar", () => {
	assert.equal(guardSessionBarMode(null, false, false), "hidden");
	assert.equal(
		guardSessionBarMode(
			guardSessionScope(
				sampleSession({ bound: false, share_state: "unshared" }),
			),
			false,
			false,
		),
		"hidden",
	);
	assert.equal(
		guardSessionBarMode(
			guardSessionScope(sampleSession({ temporary: true })),
			false,
			false,
		),
		"hidden",
	);
});

test("Keep private asks with irreversible hint (Cancel focused) and marks session private", async () => {
	let sessionState = sampleSession();
	script = {
		capabilities: caps(GUARD_PLANE),
		"guard.status": ok({
			mode: "orgs",
			badge: "sharing",
			orgs: [sampleOrg()],
			insights: [],
			backup_days: 31,
			this_computer: "Mac",
			can_answer: true,
			team_url: "https://console.radienthq.com/dashboard/team",
		}),
		"guard.sessions.get": () => ok(sessionState),
		"guard.sessions.private": () => {
			sessionState = {
				...sessionState,
				private: true,
				share_state: "private",
			};
			return ok(sessionState);
		},
	};

	let control = null;
	const Probe = () => {
		control = useGuardSessionWorkControl({
			sessionId: "a1b2c3d4e5f6",
			isFreshSession: false,
			isTemporary: false,
			onContinueInNewSession: noop,
		});
		return createElement("div", null, control.bar);
	};

	await render(createElement(Probe));
	await until(
		() => q('[data-testid="guard-session-keep-private"]'),
		"active work session bar",
	);
	assert.equal(
		q('[data-testid="guard-session-status"]').textContent,
		"Eligible to share after Finish",
	);
	assert.equal(control.readOnly, false);

	await click(q('[data-testid="guard-session-keep-private"]'));
	await until(
		() => q('[data-testid="guard-session-keep-private-dialog"]'),
		"keep private dialog",
	);
	assert.match(text(), KEEP_PRIVATE_HINT_RE);
	const cancel = q('[data-testid="guard-session-keep-private-cancel"]');
	assert.ok(
		cancel && document.activeElement === cancel,
		"Keep private must initially focus Cancel",
	);

	await click(q('[data-testid="guard-session-keep-private-confirm"]'));
	await until(
		() =>
			q('[data-testid="guard-session-work-bar"]')?.getAttribute(
				"data-work-mode",
			) === "private",
		"private state",
	);
	assert.equal(
		q('[data-testid="guard-session-status"]').textContent,
		"Private session · No further sharing from this session",
	);
	assert.equal(control.readOnly, false);
	assert.equal(sent.filter((r) => r.op === "guard.sessions.private").length, 1);
});

test("Finish acts once without confirmation pop-up, transitions through checking -> queued -> Usage data shared, and Continue opens fresh session", async () => {
	let finishResolve = null;
	let sessionState = sampleSession();
	let continued = 0;

	script = {
		capabilities: caps(GUARD_PLANE),
		"guard.status": ok({
			mode: "orgs",
			badge: "sharing",
			orgs: [sampleOrg()],
			insights: [],
			backup_days: 31,
			this_computer: "Mac",
			can_answer: true,
			team_url: "https://console.radienthq.com/dashboard/team",
		}),
		"guard.sessions.get": () => ok(sessionState),
		"guard.sessions.finish": () =>
			new Promise((resolve) => {
				finishResolve = (next) => {
					sessionState = next;
					resolve(ok(sessionState));
				};
			}),
	};

	let control = null;
	const Probe = () => {
		control = useGuardSessionWorkControl({
			sessionId: "a1b2c3d4e5f6",
			isFreshSession: false,
			isTemporary: false,
			onContinueInNewSession: () => {
				continued += 1;
			},
		});
		return createElement("div", null, control.bar);
	};

	await render(createElement(Probe));
	const finishBtn = await until(
		() => q('[data-testid="guard-session-finish"]'),
		"finish button",
	);

	// Double-click Finish: zero confirmation dialog, exactly ONE finish request!
	await act(async () => {
		finishBtn.click();
		finishBtn.click();
	});
	assert.equal(qa('[role="dialog"]').length, 0);
	assert.equal(sent.filter((r) => r.op === "guard.sessions.finish").length, 1);
	assert.equal(
		q('[data-testid="guard-session-status"]').textContent,
		"Checking on this device",
	);
	assert.equal(control.readOnly, true);

	// Transition to shared ("Usage data shared with Acme Robotics").
	await act(async () => {
		finishResolve({
			...sessionState,
			sealed: true,
			share_state: "shared",
		});
	});
	await until(
		() =>
			q('[data-testid="guard-session-work-bar"]')?.getAttribute(
				"data-work-mode",
			) === "readonly_shared",
		"readonly_shared banner",
	);
	assert.equal(
		q('[data-testid="guard-session-status"]').textContent,
		"Read-only · Usage data shared with Acme Robotics",
	);
	assert.equal(control.readOnly, true);

	await click(q('[data-testid="guard-session-continue-new"]'));
	assert.equal(continued, 1);
});

test("reopened read-only Not shared and Queued banners render exact copy with Continue in new session", async () => {
	await render(
		createElement(GuardSessionWorkBar, {
			session: guardSessionScope(
				sampleSession({ sealed: true, share_state: "not_shared" }),
			),
			onMarkPrivate: noop,
			onFinish: noop,
			onContinueInNewSession: noop,
		}),
	);
	assert.equal(
		q('[data-testid="guard-session-status"]').textContent,
		"Read-only · No further sharing from this session",
	);
	assert.ok(q('[data-testid="guard-session-continue-new"]'));

	await render(
		createElement(GuardSessionWorkBar, {
			session: guardSessionScope(
				sampleSession({ sealed: true, share_state: "queued" }),
			),
			onMarkPrivate: noop,
			onFinish: noop,
			onContinueInNewSession: noop,
		}),
	);
	assert.equal(
		q('[data-testid="guard-session-status"]').textContent,
		"Read-only · Checked; waiting to send",
	);
	assert.ok(q('[data-testid="guard-session-continue-new"]'));
});

const START_WORK = '[data-testid="guard-session-start-work-trigger"]';
const TEAM = '[data-testid="guard-session-bind-ten_acme-tm_platform"]';
const ACTIONS = "[data-conversation-actions]";
const BAR = '[data-testid="guard-session-work-bar"]';
const BIND_FAILED = '[data-testid="guard-session-bind-failed"]';

function answerableTeamHost({ canAnswer = true, scope = sampleScope() } = {}) {
	return {
		capabilities: caps(GUARD_PLANE),
		"guard.status": ok({
			mode: "orgs",
			badge: "sharing",
			orgs: [sampleOrg()],
			insights: [],
			backup_days: 31,
			this_computer: "Mac",
			can_answer: canAnswer,
			team_url: "https://console.radienthq.com/dashboard/team",
		}),
		"guard.workScope.get": ok(scope),
	};
}

/** Mount the shipped controller and the real overflow, not a replacement menu. */
async function renderWorkHeader(over = {}) {
	function WorkHeader() {
		const work = useGuardSessionWorkControl({
			isFreshSession: true,
			isTemporary: false,
			onContinueInNewSession: noop,
			...over,
		});
		return createElement(
			MemoryRouter,
			{
				initialEntries: ["/chat"],
				future: { v7_startTransition: true, v7_relativeSplatPath: true },
			},
			createElement(ChatHeader, {
				agentName: "New chat",
				onOpenOptions: noop,
				sessionId: over.sessionId,
				startWorkMenu: work.startWorkMenu,
			}),
			work.bar,
		);
	}
	await render(createElement(WorkHeader));
}

async function press(el, key) {
	assert.ok(el, `${key} target must exist`);
	await act(async () => {
		el.focus();
		el.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key,
				bubbles: true,
				cancelable: true,
			}),
		);
	});
}

async function openStartWork() {
	await press(q(ACTIONS), "Enter");
	const start = await until(
		() => q(START_WORK),
		"Start work in conversation actions",
	);
	assert.equal(start.getAttribute("aria-label"), null);
	assert.match(start.textContent, START_WORK_ACME_RE);
	await press(start, "ArrowRight");
	return until(() => q(TEAM), "selected work team");
}

test("New Chat has no Guard banner; only selecting a team in existing overflow creates, binds and opens work", async () => {
	const opened = [];
	let creates = 0;
	let finishBind;
	let loadScope;
	script = {
		...answerableTeamHost(),
		"guard.workScope.get": () =>
			new Promise((resolve) => {
				loadScope = () => resolve(ok(sampleScope()));
			}),
		"guard.sessions.bind": (req) =>
			new Promise((resolve) => {
				finishBind = () =>
					resolve(
						ok(
							sampleSession({
								session_id: req.sessionId,
								tenant_id: req.tenantId,
								team_id: req.teamId,
							}),
						),
					);
			}),
	};
	await renderWorkHeader({
		onCreateWorkSession: async () => {
			creates += 1;
			return "f0e1d2c3b4a5";
		},
		onOpenWorkSession: (id) => opened.push(id),
	});
	await until(() => loadScope, "eligible work scope requested");
	const restingMarkup = container.innerHTML;
	await act(async () => loadScope());
	await until(
		() => client.getQueryData(guardKeys.workScope("ten_acme")),
		"eligible scope loaded",
	);
	assert.equal(
		q(BAR),
		null,
		"eligibility must never mount an inline Guard bar",
	);
	assert.equal(
		container.innerHTML,
		restingMarkup,
		"Guard eligibility does not change resting layout",
	);
	assert.equal(q(START_WORK), null);
	assert.doesNotMatch(text(), UNSHARED_RE);
	const item = await openStartWork();
	assert.equal(
		q(BAR),
		null,
		"eligibility has settled without mounting an inline bar",
	);
	assert.equal(
		q('[data-testid="guard-session-bind-ten_acme-tm_security"]'),
		null,
	);
	assert.equal(creates, 0);
	assert.ok(!sent.some((r) => r.op === "guard.sessions.bind"));
	await act(async () => {
		item.click();
		item.click();
	});
	await until(() => finishBind, "bind request held pending");
	assert.equal(q(TEAM).getAttribute("aria-disabled"), "true");
	assert.match(
		q('[data-testid="guard-session-team-menu"] output').textContent,
		WORKING_RE,
	);
	assert.equal(creates, 1);
	assert.deepEqual(opened, []);
	assert.equal(q(BAR), null);
	await act(async () => finishBind());
	await until(() => opened.length === 1, "opened newly bound session");
	await until(
		() => q(ACTIONS)?.getAttribute("aria-expanded") === "false",
		"overflow closes on success",
	);
	assert.deepEqual(opened, ["f0e1d2c3b4a5"]);
	assert.deepEqual(
		sent.filter((r) => r.op === "guard.sessions.bind"),
		[
			{
				op: "guard.sessions.bind",
				sessionId: "f0e1d2c3b4a5",
				tenantId: "ten_acme",
				teamId: "tm_platform",
			},
		],
	);
});

test("a rejected bind stays in the submenu; retry updates the existing session without navigating", async () => {
	const opened = [];
	let bound = false;
	script = {
		...answerableTeamHost(),
		"guard.sessions.get": () =>
			ok(
				bound
					? sampleSession()
					: sampleSession({ bound: false, share_state: "unshared" }),
			),
		"guard.sessions.bind": err(403),
	};
	await renderWorkHeader({
		sessionId: "a1b2c3d4e5f6",
		onOpenWorkSession: (id) => opened.push(id),
	});
	const item = await openStartWork();
	await click(item);
	const alert = await until(
		() => q(BIND_FAILED),
		"bind rejection in the team menu",
	);
	assert.equal(alert.getAttribute("role"), "alert");
	assert.ok(alert.closest('[data-testid="guard-session-team-menu"]'));
	assert.equal(
		q(TEAM).getAttribute("aria-disabled"),
		null,
		"retry remains available",
	);
	assert.equal(q(BAR), null);
	assert.deepEqual(opened, []);
	await press(q(TEAM), "Escape");
	await until(
		() => q(ACTIONS)?.getAttribute("aria-expanded") === "false",
		"overflow dismisses",
	);
	assert.equal(q(BIND_FAILED), null);
	assert.equal(q(BAR), null);

	script["guard.sessions.bind"] = () => {
		bound = true;
		return ok(sampleSession());
	};
	await click(await openStartWork());
	await until(
		() => q(BAR)?.getAttribute("data-work-mode") === "active_eligible",
		"existing session becomes bound",
	);
	await until(
		() => q(ACTIONS)?.getAttribute("aria-expanded") === "false",
		"overflow closes on success",
	);
	await until(
		() => document.activeElement === q(ACTIONS),
		"overflow trigger regains focus after close",
	);
	assert.equal(q(BIND_FAILED), null);
	assert.deepEqual(opened, []);
});

for (const [label, fixture, props, statusMode] of [
	["temporary draft", answerableTeamHost(), { isTemporary: true }],
	["no authority", answerableTeamHost({ canAnswer: false }), {}],
	[
		"no selected teams",
		answerableTeamHost({ scope: sampleScope({ selected_team_ids: [] }) }),
		{},
	],
	[
		"temporary scope",
		{
			...answerableTeamHost(),
			"guard.sessions.get": ok(
				sampleSession({
					bound: false,
					temporary: true,
					share_state: "unshared",
				}),
			),
		},
		{ sessionId: "a1b2c3d4e5f6" },
	],
	[
		"explicitly private scope",
		{
			...answerableTeamHost(),
			"guard.sessions.get": ok(
				sampleSession({ private: true, share_state: "private" }),
			),
		},
		{ sessionId: "a1b2c3d4e5f6" },
		"private",
	],
]) {
	test(`Start work is unavailable for ${label}`, async () => {
		script = fixture;
		await renderWorkHeader(props);
		const key = props.sessionId
			? guardKeys.sessionScope(props.sessionId)
			: label === "no selected teams"
				? guardKeys.workScope("ten_acme")
				: guardKeys.status;
		await until(() => client.getQueryData(key), "Guard state loaded");
		if (statusMode) await until(() => q(BAR), "existing private status bar");
		await press(q(ACTIONS), "Enter");
		assert.equal(q(START_WORK), null);
		assert.equal(q(BAR)?.getAttribute("data-work-mode"), statusMode);
		assert.ok(!sent.some((r) => r.op === "guard.sessions.bind"));
	});
}

/* ------------------------------ 6. Wave 1 remediation regressions */

test("parser accepts FastAPI unavailable_reason: null, empty report committed_at, and rejects moved org-source teams", () => {
	const parsed = guardWorkScope(
		sampleScope({
			available: true,
			unavailable_reason: null,
			teams: [
				{
					id: "tm_here",
					name: "Here",
					source: "org",
					assigned_tenant_id: "ten_acme",
					needs_reselect: false,
				},
				{
					id: "tm_moved_org",
					name: "Moved Org Team",
					source: "org",
					assigned_tenant_id: "ten_other",
					needs_reselect: false,
				},
				{
					id: "tm_reselect",
					name: "Stale Team",
					source: "local",
					assigned_tenant_id: "ten_acme",
					needs_reselect: true,
				},
			],
			selected_team_ids: ["tm_here", "tm_moved_org", "tm_reselect", "tm_gone"],
		}),
	);
	assert.ok(parsed);
	assert.equal(parsed.unavailable_reason, null);
	assert.equal(isWorkScopeUnavailable(parsed), false);
	assert.equal(canSelectWorkTeam(parsed.teams[0], "ten_acme"), true);
	// Org-source team assigned to another org and needs_reselect team are both non-selectable.
	assert.equal(isTeamAssignedToOtherOrg(parsed.teams[1], "ten_acme"), true);
	assert.equal(canSelectWorkTeam(parsed.teams[1], "ten_acme"), false);
	assert.equal(canSelectWorkTeam(parsed.teams[2], "ten_acme"), false);
	assert.deepEqual(
		selectedWorkTeams(parsed).map((team) => team.id),
		["tm_here"],
	);

	// Empty committed_at string from backend default must parse cleanly.
	const receipt = guardReportReceipt({
		receipt_id: "rcpt_empty_ts",
		action_id: "act_empty_ts",
		committed_at: "",
	});
	assert.ok(receipt);
	assert.equal(receipt.committed_at, "");
});

test("Team Picker disables needs_reselect, omits stale IDs from Save, preserves unsaved edits across refetches, and satisfies D4/D7/D11", async () => {
	const savedCalls = [];
	const initialScope = guardWorkScope(
		sampleScope({
			selected_team_ids: ["tm_platform", "local_legacy", "deleted_team"],
		}),
	);
	const renderCard = (scope) =>
		render(
			createElement(GuardWorkSessionsCard, {
				orgName: "Acme Robotics",
				scope,
				onSaveTeams: (ids) => {
					savedCalls.push(ids);
					return true;
				},
				onPause: noop,
				onResume: noop,
				onSendReport: noopTrue,
			}),
		);

	await renderCard(initialScope);
	await click(q('[data-testid="guard-work-teams-trigger"]'));
	const dialog = await until(
		() => q('[data-testid="guard-work-team-picker-dialog"]'),
		"team picker open",
	);

	// D4/D7/D11: viewport-clamped modal, h3 headings (no h4 skip), tabIndex=0 body, comfortable 32px checkboxes.
	assert.ok(dialog.className.includes("max-h-[calc(100dvh-2rem)]"));
	assert.equal(dialog.querySelectorAll("h4").length, 0);
	assert.ok(dialog.querySelectorAll("h3").length >= 4);
	assert.equal(
		q('[data-testid="guard-work-picker-body"]').getAttribute("tabindex"),
		"0",
	);
	const platformBox = q('[data-testid="guard-work-team-checkbox-tm_platform"]');
	assert.ok(platformBox.className.includes("size-8"));

	// D3 / MAJOR #2: needs_reselect team is disabled & unchecked even though its ID was in selected_team_ids.
	const legacyBox = q('[data-testid="guard-work-team-checkbox-local_legacy"]');
	assert.equal(legacyBox.disabled, true);
	assert.equal(legacyBox.getAttribute("data-state"), "unchecked");

	// Toggle Security ON, then simulate a background scope refetch -> unsaved edit must persist!
	const securityBox = q('[data-testid="guard-work-team-checkbox-tm_security"]');
	await click(securityBox);
	assert.equal(securityBox.getAttribute("data-state"), "checked");

	await renderCard(
		guardWorkScope(
			sampleScope({
				policy_gen: 4,
				selected_team_ids: ["tm_platform", "local_legacy", "deleted_team"],
			}),
		),
	);
	assert.equal(
		q('[data-testid="guard-work-team-checkbox-tm_security"]').getAttribute(
			"data-state",
		),
		"checked",
	);

	// Save submits ONLY valid selectable IDs (never local_legacy or deleted_team).
	await click(q('[data-testid="guard-work-picker-save"]'));
	await until(
		() => !q('[data-testid="guard-work-team-picker-dialog"]'),
		"picker saved",
	);
	assert.deepEqual(savedCalls, [["tm_platform", "tm_security"]]);
});

test("Pause and Resume fail closed on unconfirmed HTTP 200 replies ({ paused: null })", async () => {
	let currentScope = sampleScope({ paused: false });
	script = {
		capabilities: caps(GUARD_PLANE),
		"guard.workScope.get": () => ok(currentScope),
		"guard.workScope.pause": () => ok({}),
		"guard.workScope.resume": () => ok({}),
	};

	await render(createElement(GuardOrgWorkSessions, { org: sampleOrg() }));
	await until(
		() => q('[data-testid="guard-work-pause-btn"]'),
		"active pause button",
	);

	// Pause receives HTTP 200 {} -> must enter retry, NEVER announce paused!
	await click(q('[data-testid="guard-work-pause-btn"]'));
	await until(
		() => q('[data-testid="guard-work-pause-retry-btn"]'),
		"fail-closed pause retry button",
	);
	assert.equal(
		q('[data-testid="guard-work-pause-status"]').getAttribute(
			"data-pause-state",
		),
		"retry",
	);
	assert.doesNotMatch(
		q('[data-testid="guard-work-live-region"]').textContent,
		PAUSED_ANNOUNCED_RE,
	);

	// Now start paused and receive HTTP 200 {} on Resume -> must show resumeFailed alert, NEVER announce resumed!
	currentScope = sampleScope({ paused: true });
	await act(async () => {
		await client.invalidateQueries();
	});
	// Re-mount cleanly in paused state so pausePhase resets to idle.
	await render(
		createElement(GuardOrgWorkSessions, {
			key: "paused-run",
			org: sampleOrg(),
		}),
	);
	await until(
		() => q('[data-testid="guard-work-resume-btn"]'),
		"resume button",
	);
	await click(q('[data-testid="guard-work-resume-btn"]'));
	await until(
		() => q('[data-testid="guard-work-resume-failed"]'),
		"fail-closed resume alert",
	);
	// D9: error alert owns inline announcement and is not duplicated in polite live region.
	assert.equal(q('[data-testid="guard-work-live-region"]').textContent, "");
});

test("D1 & D5: hides active sharing row when 0 teams selected or Guard stopped, and renders C4 unavailable state on 200 OK", async () => {
	// D1: 0 teams selected and not paused -> no active sharing claim or Pause button.
	await render(
		createElement(GuardWorkSessionsCard, {
			orgName: "Acme Robotics",
			scope: guardWorkScope(sampleScope({ selected_team_ids: [] })),
			onSaveTeams: noopTrue,
			onPause: noop,
			onResume: noop,
			onSendReport: noopTrue,
		}),
	);
	assert.equal(q('[data-testid="guard-work-pause-status"]'), null);
	assert.equal(q('[data-testid="guard-work-pause-btn"]'), null);

	// D1: guardStopped suppresses active sharing row and disables Edit & Send a report.
	await render(
		createElement(GuardWorkSessionsCard, {
			orgName: "Acme Robotics",
			scope: guardWorkScope(sampleScope()),
			guardStopped: true,
			onSaveTeams: noopTrue,
			onPause: noop,
			onResume: noop,
			onSendReport: noopTrue,
		}),
	);
	assert.equal(q('[data-testid="guard-work-pause-status"]'), null);
	assert.equal(q('[data-testid="guard-work-teams-trigger"]').disabled, true);
	assert.equal(q('[data-testid="guard-report-trigger"]').disabled, true);

	// D5: live 200 OK with local_checker_status: "unavailable" renders unavailable card (not null!).
	script = {
		capabilities: caps(GUARD_PLANE),
		"guard.workScope.get": () =>
			ok(
				sampleScope({
					available: false,
					unavailable_reason: "local_checker_unavailable",
					local_checker_status: "unavailable",
				}),
			),
	};
	await render(createElement(GuardOrgWorkSessions, { org: sampleOrg() }));
	await until(
		() => q('[data-testid="guard-work-sessions-card"]'),
		"unavailable card rendered",
	);
	assert.match(
		q('[data-testid="guard-work-summary"]').textContent,
		WORK_UNAVAILABLE_CHECKER_RE,
	);
	assert.equal(q('[data-testid="guard-work-teams-trigger"]').disabled, true);
	assert.equal(q('[data-testid="guard-work-pause-status"]'), null);

	// D5 generic host unavailability (available: false, checker deterministic).
	await render(
		createElement(GuardWorkSessionsCard, {
			orgName: "Acme Robotics",
			scope: guardWorkScope(
				sampleScope({
					available: false,
					unavailable_reason: "org_disabled",
					local_checker_status: "deterministic",
				}),
			),
			onSaveTeams: noopTrue,
			onPause: noop,
			onResume: noop,
			onSendReport: noopTrue,
		}),
	);
	assert.match(
		q('[data-testid="guard-work-summary"]').textContent,
		WORK_UNAVAILABLE_GENERIC_RE,
	);
});

test("D2: checking and queued expose Keep private with post-Finish handoff hint", async () => {
	// D2: Checking state exposes Keep private (even while finishing=true) with post-Finish handoff hint.
	let markedPrivate = 0;
	await render(
		createElement(GuardSessionWorkBar, {
			session: guardSessionScope(
				sampleSession({ sealed: true, share_state: "checking" }),
			),
			finishing: true,
			onMarkPrivate: () => {
				markedPrivate += 1;
			},
			onFinish: noop,
			onContinueInNewSession: noop,
		}),
	);
	const checkingPrivateBtn = q('[data-testid="guard-session-keep-private"]');
	assert.ok(checkingPrivateBtn);
	assert.equal(checkingPrivateBtn.disabled, false);
	await click(checkingPrivateBtn);
	await until(
		() => q('[data-testid="guard-session-keep-private-dialog"]'),
		"post-finish keep private dialog",
	);
	assert.match(text(), KEEP_PRIVATE_POST_FINISH_HINT_RE);
	await click(q('[data-testid="guard-session-keep-private-confirm"]'));
	assert.equal(markedPrivate, 1);

	// D2: Queued state ALSO exposes Keep private alongside Continue in new session.
	await render(
		createElement(GuardSessionWorkBar, {
			session: guardSessionScope(
				sampleSession({ sealed: true, share_state: "queued" }),
			),
			onMarkPrivate: () => {
				markedPrivate += 1;
			},
			onFinish: noop,
			onContinueInNewSession: noop,
		}),
	);
	assert.ok(q('[data-testid="guard-session-keep-private"]'));
	assert.ok(q('[data-testid="guard-session-continue-new"]'));

	// Marked private AFTER Finish (sealed: true, private: true) transitions to private + keeps Continue in new session.
	assert.equal(
		guardSessionBarMode(
			guardSessionScope(
				sampleSession({ sealed: true, private: true, share_state: "private" }),
			),
			false,
			false,
		),
		"private",
	);
	await render(
		createElement(GuardSessionWorkBar, {
			session: guardSessionScope(
				sampleSession({ sealed: true, private: true, share_state: "private" }),
			),
			onMarkPrivate: noop,
			onFinish: noop,
			onContinueInNewSession: noop,
		}),
	);
	assert.equal(
		q('[data-testid="guard-session-work-bar"]').getAttribute("data-work-mode"),
		"private",
	);
	assert.ok(q('[data-testid="guard-session-continue-new"]'));
});

test("can_answer: false disables authority-increasing mutations while keeping safe-direction Pause and Keep private enabled", async () => {
	// Settings card with canAnswer=false: Pause remains enabled; Edit, Resume, and Send a report are disabled.
	await render(
		createElement(GuardWorkSessionsCard, {
			orgName: "Acme Robotics",
			scope: guardWorkScope(sampleScope({ paused: false })),
			canAnswer: false,
			onSaveTeams: noopTrue,
			onPause: noop,
			onResume: noop,
			onSendReport: noopTrue,
		}),
	);
	assert.equal(q('[data-testid="guard-work-teams-trigger"]').disabled, true);
	assert.equal(q('[data-testid="guard-report-trigger"]').disabled, true);
	assert.equal(q('[data-testid="guard-work-pause-btn"]').disabled, false);

	await render(
		createElement(GuardWorkSessionsCard, {
			orgName: "Acme Robotics",
			scope: guardWorkScope(sampleScope({ paused: true })),
			canAnswer: false,
			onSaveTeams: noopTrue,
			onPause: noop,
			onResume: noop,
			onSendReport: noopTrue,
		}),
	);
	assert.equal(q('[data-testid="guard-work-resume-btn"]').disabled, true);

	// Active session bar with canAnswer=false: Keep private remains enabled, Finish is disabled.
	await render(
		createElement(GuardSessionWorkBar, {
			session: guardSessionScope(sampleSession()),
			canAnswer: false,
			onMarkPrivate: noop,
			onFinish: noop,
			onContinueInNewSession: noop,
		}),
	);
	assert.equal(q('[data-testid="guard-session-keep-private"]').disabled, false);
	assert.equal(q('[data-testid="guard-session-finish"]').disabled, true);

	// Fresh session under agent-started host (can_answer: false) withholds Start work bar cleanly.
	script = {
		capabilities: caps(GUARD_PLANE),
		"guard.status": ok({
			mode: "orgs",
			badge: "sharing",
			orgs: [sampleOrg()],
			insights: [],
			backup_days: 31,
			this_computer: "Mac",
			can_answer: false,
			team_url: "https://console.radienthq.com/dashboard/team",
		}),
		"guard.workScope.get": () => ok(sampleScope()),
	};
	const Probe = () => {
		const ctrl = useGuardSessionWorkControl({
			sessionId: undefined,
			isFreshSession: true,
			isTemporary: false,
			onContinueInNewSession: noop,
		});
		return createElement("div", null, ctrl.bar);
	};
	await render(createElement(Probe));
	await until(() => sent.some((r) => r.op === "guard.status"), "guard.status");
	await wall(40);
	assert.equal(q('[data-testid="guard-session-work-bar"]'), null);
});

test("SummaryWithTeamNames uses locale-aware listSeparator in Urdu and Simplified Chinese", async () => {
	try {
		await act(async () => {
			setLocale("ur");
		});
		await render(
			createElement(GuardWorkSessionsCard, {
				orgName: "Acme Robotics",
				scope: guardWorkScope(sampleScope()),
				onSaveTeams: noopTrue,
				onPause: noop,
				onResume: noop,
				onSendReport: noopTrue,
			}),
		);
		const urSummary = q('[data-testid="guard-work-summary"]').textContent;
		assert.ok(
			urSummary.includes("Platform، Applied ML"),
			`expected Urdu comma separator in "${urSummary}"`,
		);

		await act(async () => {
			setLocale("zh-CN");
		});
		await render(
			createElement(GuardWorkSessionsCard, {
				orgName: "Acme Robotics",
				scope: guardWorkScope(sampleScope()),
				onSaveTeams: noopTrue,
				onPause: noop,
				onResume: noop,
				onSendReport: noopTrue,
			}),
		);
		const zhSummary = q('[data-testid="guard-work-summary"]').textContent;
		assert.ok(
			zhSummary.includes("Platform、Applied ML"),
			`expected Chinese enumeration comma in "${zhSummary}"`,
		);
	} finally {
		await act(async () => {
			setLocale("en");
		});
	}
});
