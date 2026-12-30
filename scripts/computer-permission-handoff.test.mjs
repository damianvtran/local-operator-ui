#!/usr/bin/env node
/**
 * Targeted regression tests for Electron/Renderer Computer Permission Handoff
 * (blanket access model — OS permissions only, zero per-app approvals):
 * - D1: Bounded typed `permission_handoff` preserved across BOTH live
 *   `applyEvent` (tool_execution_start -> tool_execution_end) AND cold
 *   `applyHistoryPage` for `permission_denied` (`os_permission_missing`)
 *   receipts, while rejecting legacy `policy_denied` / `app_approval_required`,
 *   hard-denied surfaces, generic errors, foreign tools, non-errors, invalid
 *   reasons, and oversized payloads.
 * - D2: OS-only card rendering (heading, optional task/action context, blanket
 *   access OS setup copy, permission badges, Ready state, zero per-app approval
 *   copy/scope/CTA) and narrow-viewport wrapping (`min-w-0`,
 *   `[overflow-wrap:anywhere]`).
 * - D3: Card state machine transitions — error clearing on retry and Ready,
 *   honoring `guideOpened: false` (guide-unavailable panel + working Re-open),
 *   platform/permission drag gating, and explicit 403/5xx/offline error copy.
 * - D6: Re-open button `min-h-6` (>= 24 px) and polite `aria-live="polite"`
 *   waiting -> ready announcements.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window: domWindow } = dom;

const savedGlobals = new Map();
const shims = {
	window: domWindow,
	document: domWindow.document,
	HTMLElement: domWindow.HTMLElement,
	Node: domWindow.Node,
	Element: domWindow.Element,
	MouseEvent: domWindow.MouseEvent,
	Event: domWindow.Event,
	CustomEvent: domWindow.CustomEvent,
	navigator: domWindow.navigator,
	IS_REACT_ACT_ENVIRONMENT: true,
};
for (const [key, value] of Object.entries(shims)) {
	savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}

const { createRoot } = await import("react-dom/client");
const { act } = await import("react");

const cacheBase = join(REPO_ROOT, "node_modules", ".cache");
mkdirSync(cacheBase, { recursive: true });
const outDir = mkdtempSync(join(cacheBase, "lo-computer-handoff-test-"));

after(() => {
	domWindow.close();
	for (const [key, descriptor] of savedGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
	rmSync(outDir, { recursive: true, force: true });
});

async function loadBundle() {
	const outFile = join(outDir, "handoff-bundle.mjs");
	const uiStub = join(outDir, "ui-stub.mjs");
	const useLocaleStub = join(outDir, "use-locale-stub.mjs");
	writeFileSync(
		uiStub,
		[
			'import { createElement as h } from "react";',
			'export const Badge = ({ children, variant, ...rest }) => h("span", { "data-variant": variant, ...rest }, children);',
			'export const Button = ({ children, variant, size, ...rest }) => h("button", { type: "button", "data-variant": variant, "data-size": size, ...rest }, children);',
		].join("\n"),
	);
	writeFileSync(useLocaleStub, 'export const useI18nLocale = () => "en";\n');

	await esbuild.build({
		stdin: {
			contents: [
				'export * from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
				'export * from "./src/renderer/src/features/chat/components/trace/tool-result-details";',
				'export * from "./src/renderer/src/features/computer/components/computer-permission-handoff-card";',
				'export * from "./src/shared/computer-use";',
				'export { setLocale, t } from "@shared/i18n";',
			].join("\n"),
			resolveDir: REPO_ROOT,
			loader: "ts",
		},
		outfile: outFile,
		bundle: true,
		format: "esm",
		platform: "node",
		jsx: "automatic",
		packages: "external",
		alias: {
			"@shared/components/ui": uiStub,
			"@shared/i18n/use-locale": useLocaleStub,
			"@shared/i18n": join(REPO_ROOT, "src/i18n"),
			"@shared": join(REPO_ROOT, "src/renderer/src/shared"),
		},
	});

	return await import(pathToFileURL(outFile).href);
}

const mod = await loadBundle();
await mod.setLocale("en");

// Core `local_operator/computer_use/tool.py::_error_result` OS-permission handoff shape.
const CORE_PERMISSION_DENIED_DETAILS = {
	ok: false,
	code: "permission_denied",
	message: "Accessibility permission required",
	details: { permission: "accessibility" },
	permission_handoff: {
		kind: "computer_permission_required",
		reason: "os_permission_missing",
		missing_permissions: ["accessibility"],
		app_id: "com.apple.TextEdit",
		session_id: "sess-handoff-1",
		guide_route: "/v1/desktop/computer/permissions/guide",
		wizard_command: "lop permissions wizard",
		can_resume_after_grant: true,
	},
};

// Legacy per-app approval payload MUST be rejected under the blanket access model.
const LEGACY_POLICY_DENIED_APP_APPROVAL_DETAILS = {
	ok: false,
	code: "policy_denied",
	message: "App com.apple.TextEdit requires operator approval.",
	details: { app_id: "com.apple.TextEdit", requires_approval: true },
	permission_handoff: {
		kind: "computer_permission_required",
		reason: "app_approval_required",
		missing_permissions: [],
		app_id: "com.apple.TextEdit",
		session_id: "sess-handoff-1",
		can_resume_after_grant: true,
	},
};

function makeDurableToolPage(toolName, callId, details, isError = true) {
	return {
		entries: [
			{
				id: `a-${callId}`,
				ts: 100,
				type: "message",
				payload: {
					role: "assistant",
					content: [],
					tool_calls: [
						{
							id: callId,
							name: toolName,
							arguments: { op: "observe", app_id: "com.apple.TextEdit" },
						},
					],
				},
			},
			{
				id: `t-${callId}`,
				ts: 101,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: callId,
					tool_name: toolName,
					is_error: isError,
					content: [{ type: "text", text: "Error" }],
					provider_payload: {
						duration_s: 0.12,
						details,
					},
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	};
}

function reduceLiveToolEnd(toolName, callId, details, isError = true) {
	let state = mod.EMPTY_TRANSCRIPT;
	state = mod.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: callId,
			tool_name: toolName,
			args: { op: "observe", app_id: "com.apple.TextEdit" },
		},
		100,
	);
	state = mod.applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: callId,
			tool_name: toolName,
			is_error: isError,
			duration_s: 0.12,
			result: {
				is_error: isError,
				content: [{ type: "text", text: "Error" }],
				details,
			},
		},
		101,
	);
	return state;
}

test("D1: preserves bounded OS-permission handoff across live applyEvent and cold applyHistoryPage and rejects legacy per-app approval", () => {
	// 1. Live permission_denied (os_permission_missing)
	const liveOs = reduceLiveToolEnd(
		"computer",
		"c-live-os",
		CORE_PERMISSION_DENIED_DETAILS,
		true,
	);
	const liveOsRow = liveOs.records.find((r) => r.id === "tool:c-live-os");
	assert.equal(liveOsRow?.kind, "tool");
	assert.equal(liveOsRow?.isError, true);
	assert.deepEqual(Object.keys(liveOsRow?.details ?? {}), [
		"permission_handoff",
	]);
	const liveOsParsed = mod.extractComputerPermissionHandoff(liveOsRow?.details);
	assert.equal(liveOsParsed?.reason, "os_permission_missing");
	assert.equal(liveOsParsed?.appId, "com.apple.TextEdit");
	assert.equal(liveOsParsed?.sessionId, "sess-handoff-1");
	assert.deepEqual(liveOsParsed?.missingPermissions, ["accessibility"]);
	// Arbitrary outer wire fields must NOT be retained in record.details.
	assert.equal("wizard_command" in liveOsRow.details.permission_handoff, false);
	assert.equal("message" in liveOsRow.details, false);

	// 2. Cold history permission_denied (os_permission_missing)
	const coldOs = mod.applyHistoryPage(
		mod.EMPTY_TRANSCRIPT,
		makeDurableToolPage(
			"computer",
			"c-cold-os",
			CORE_PERMISSION_DENIED_DETAILS,
			true,
		),
	);
	const coldOsRow = coldOs.records.find((r) => r.id === "tool:c-cold-os");
	assert.equal(coldOsRow?.isError, true);
	const coldOsParsed = mod.extractComputerPermissionHandoff(coldOsRow?.details);
	assert.equal(coldOsParsed?.reason, "os_permission_missing");
	assert.equal(coldOsParsed?.appId, "com.apple.TextEdit");
	assert.deepEqual(coldOsParsed?.missingPermissions, ["accessibility"]);

	// 3. Legacy per-app approval (policy_denied / app_approval_required) MUST be dropped on both live and cold paths.
	const livePol = reduceLiveToolEnd(
		"computer",
		"c-live-pol",
		LEGACY_POLICY_DENIED_APP_APPROVAL_DETAILS,
		true,
	);
	const livePolRow = livePol.records.find((r) => r.id === "tool:c-live-pol");
	assert.equal(livePolRow?.details ?? null, null);
	assert.equal(mod.extractComputerPermissionHandoff(livePolRow?.details), null);

	const coldPol = mod.applyHistoryPage(
		mod.EMPTY_TRANSCRIPT,
		makeDurableToolPage(
			"computer",
			"c-cold-pol",
			LEGACY_POLICY_DENIED_APP_APPROVAL_DETAILS,
			true,
		),
	);
	const coldPolRow = coldPol.records.find((r) => r.id === "tool:c-cold-pol");
	assert.equal(coldPolRow?.details ?? null, null);
	assert.equal(mod.extractComputerPermissionHandoff(coldPolRow?.details), null);

	// Reconciling durable history over live row preserves details BY REFERENCE (identity gate).
	const reconciled = mod.applyHistoryPage(
		liveOs,
		makeDurableToolPage(
			"computer",
			"c-live-os",
			CORE_PERMISSION_DENIED_DETAILS,
			true,
		),
	);
	const reconciledRow = reconciled.records.find(
		(r) => r.id === "tool:c-live-os",
	);
	assert.equal(
		reconciledRow?.details,
		liveOsRow?.details,
		"replaying equal permission_handoff must preserve previous details by reference",
	);

	// Budget-stripped replay frame (details: {}) keeps existing permission_handoff.
	const stripped = mod.applyHistoryPage(
		liveOs,
		makeDurableToolPage("computer", "c-live-os", {}, true),
	);
	assert.equal(
		stripped.records.find((r) => r.id === "tool:c-live-os")?.details,
		liveOsRow?.details,
	);
});

test("D1 negative: excludes hard_denied_surface, non-approvable refusals, generic errors, foreign tools, non-errors, invalid reasons, and oversized payloads", () => {
	const negativeCases = [
		{
			name: "hard_denied_surface without handoff",
			toolName: "computer",
			isError: true,
			details: {
				ok: false,
				code: "hard_denied_surface",
				message: "com.apple.systempreferences is hard-denied.",
				details: {
					app_id: "com.apple.systempreferences",
					requires_approval: false,
				},
			},
		},
		{
			name: "hard_denied_surface even with spoofed permission_handoff",
			toolName: "computer",
			isError: true,
			details: {
				ok: false,
				code: "hard_denied_surface",
				message: "Blocked",
				permission_handoff: {
					kind: "computer_permission_required",
					reason: "app_approval_required",
					missing_permissions: [],
					app_id: "com.apple.systempreferences",
				},
			},
		},
		{
			name: "policy_denied with requires_approval: false",
			toolName: "computer",
			isError: true,
			details: {
				ok: false,
				code: "policy_denied",
				details: { app_id: "com.apple.Notes", requires_approval: false },
				permission_handoff: {
					kind: "computer_permission_required",
					reason: "app_approval_required",
					missing_permissions: [],
					app_id: "com.apple.Notes",
				},
			},
		},
		{
			name: "generic computer error",
			toolName: "computer",
			isError: true,
			details: {
				ok: false,
				code: "host_unavailable",
				message: "Companion offline",
			},
		},
		{
			name: "foreign tool carrying permission_handoff",
			toolName: "bash",
			isError: true,
			details: CORE_PERMISSION_DENIED_DETAILS,
		},
		{
			name: "non-error computer result carrying permission_handoff",
			toolName: "computer",
			isError: false,
			details: CORE_PERMISSION_DENIED_DETAILS,
		},
		{
			name: "ok: true computer details carrying permission_handoff",
			toolName: "computer",
			isError: true,
			details: {
				...CORE_PERMISSION_DENIED_DETAILS,
				ok: true,
			},
		},
		{
			name: "invalid reason value",
			toolName: "computer",
			isError: true,
			details: {
				ok: false,
				permission_handoff: {
					kind: "computer_permission_required",
					reason: "arbitrary_reason",
					missing_permissions: ["accessibility"],
					app_id: "com.apple.Notes",
				},
			},
		},
		{
			name: "oversized handoff payload (> 4 KiB)",
			toolName: "computer",
			isError: true,
			details: {
				ok: false,
				code: "permission_denied",
				permission_handoff: {
					kind: "computer_permission_required",
					reason: "os_permission_missing",
					missing_permissions: ["accessibility"],
					app_id: "com.apple.Notes",
					bloat: "x".repeat(5_000),
				},
			},
		},
		{
			name: "oversized app_id (> 256 chars)",
			toolName: "computer",
			isError: true,
			details: {
				ok: false,
				code: "policy_denied",
				permission_handoff: {
					kind: "computer_permission_required",
					reason: "app_approval_required",
					missing_permissions: [],
					app_id: `com.example.${"a".repeat(300)}`,
				},
			},
		},
		{
			name: "os_permission_missing with empty missing_permissions and required_permissions",
			toolName: "computer",
			isError: true,
			details: {
				ok: false,
				code: "permission_denied",
				permission_handoff: {
					kind: "computer_permission_required",
					reason: "os_permission_missing",
					missing_permissions: [],
					required_permissions: [],
				},
			},
		},
	];

	for (let i = 0; i < negativeCases.length; i += 1) {
		const c = negativeCases[i];
		const liveState = reduceLiveToolEnd(
			c.toolName,
			`neg-live-${i}`,
			c.details,
			c.isError,
		);
		const liveRow = liveState.records.find(
			(r) => r.id === `tool:neg-live-${i}`,
		);
		assert.equal(
			liveRow?.details ?? null,
			null,
			`live path MUST drop negative case: ${c.name}`,
		);
		assert.equal(
			mod.extractComputerPermissionHandoff(liveRow?.details),
			null,
			`live extractor MUST return null for: ${c.name}`,
		);

		const coldState = mod.applyHistoryPage(
			mod.EMPTY_TRANSCRIPT,
			makeDurableToolPage(c.toolName, `neg-cold-${i}`, c.details, c.isError),
		);
		const coldRow = coldState.records.find(
			(r) => r.id === `tool:neg-cold-${i}`,
		);
		assert.equal(
			coldRow?.details ?? null,
			null,
			`cold history path MUST drop negative case: ${c.name}`,
		);
		assert.equal(
			mod.extractComputerPermissionHandoff(coldRow?.details),
			null,
			`cold extractor MUST return null for: ${c.name}`,
		);
	}
});

async function mountCard(props, apiOverrides = {}) {
	const statusListeners = new Set();
	const computerApi = {
		getStatus: async () => ({
			available: true,
			running: true,
			platform: "darwin",
			permissions: {
				accessibility: "granted",
				screen_recording: "granted",
				microphone: "granted",
				input: "granted",
			},
		}),
		onStatus: (cb) => {
			statusListeners.add(cb);
			return () => statusListeners.delete(cb);
		},
		approveAndGuide: async () => ({
			missingPermissions: [],
			permissions: {
				accessibility: "granted",
				screen_recording: "granted",
				microphone: "granted",
				input: "granted",
			},
			guideOpened: false,
			guidePermission: null,
			ready: true,
		}),
		openPermissionsGuide: async () => ({
			permission: "accessibility",
			state: "denied",
			opened: true,
			restart_required: false,
			instructions: "",
		}),
		...apiOverrides,
	};
	domWindow.api = {
		computer: computerApi,
		windowChrome: { facts: () => ({ platform: "mac" }) },
	};

	const container = domWindow.document.createElement("div");
	domWindow.document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(h(mod.ComputerPermissionHandoffCard, props));
		await Promise.resolve();
	});

	return {
		container,
		emitStatus: async (status) => {
			await act(async () => {
				for (const cb of statusListeners) cb(status);
				await Promise.resolve();
			});
		},
		unmount: async () => {
			await act(async () => {
				root.unmount();
			});
			container.remove();
		},
	};
}

test("The handoff names the local privacy pane but keeps the wire permission and repair in Settings", async () => {
	const modern = "Device Control and Data Access";
	for (const [platform, version, expected] of [
		["darwin", "26.6.1", "Accessibility"],
		["darwin", "27.0", modern],
		["darwin", "28.1.2", modern],
		["darwin", undefined, "Accessibility"],
		["win32", "27.0", "Accessibility"],
		["linux", "27.0", "Accessibility"],
	]) {
		const requests = [];
		const view = await mountCard(
			{ platform, requiredPermissions: ["accessibility"] },
			{
				usesDeviceControlPane: mod.usesDeviceControlPane(platform, version),
				getStatus: async () => ({
					available: true,
					running: true,
					platform,
					capabilities: ["accessibility_repair"],
					permissions: { accessibility: "denied" },
				}),
				approveAndGuide: async (request) => {
					requests.push(request);
					return {
						missingPermissions: ["accessibility"],
						permissions: { accessibility: "denied" },
						guideOpened: true,
						guidePermission: "accessibility",
						ready: false,
					};
				},
			},
		);
		try {
			const card = view.container;
			const badge = card.querySelector(
				'[data-computer-permission-badge="accessibility"]',
			);
			assert.ok(badge.textContent.includes(expected), `${platform} ${version}`);
			assert.ok(!card.textContent.includes("Repair access"));
			await act(async () =>
				card.querySelector("[data-computer-permission-cta]").click(),
			);
			assert.deepEqual(requests, [{ requiredPermissions: ["accessibility"] }]);
			assert.ok(
				card
					.querySelector("[data-computer-permission-waiting]")
					.textContent.includes(expected),
			);
			assert.ok(!card.textContent.includes("Repair access"));
		} finally {
			await view.unmount();
		}
	}
});

test("D2 & D5: renders OS-permissions-only setup card with zero per-app approval UI, wraps long context labels, and shows Ready when granted", async () => {
	const longTask =
		"observe_and_interact_with_very_long_unbroken_workflow_identifier_v2";

	// Missing OS permissions: renders OS-only heading, context label, blanket access subtitle, and Set up permissions CTA.
	const needsSetupView = await mountCard(
		{
			taskLabel: longTask,
			requiredPermissions: ["accessibility", "screen_recording"],
			initialMissingPermissions: ["accessibility"],
		},
		{
			getStatus: async () => ({
				available: true,
				running: true,
				platform: "darwin",
				permissions: {
					accessibility: "denied",
					screen_recording: "granted",
					microphone: "granted",
					input: "granted",
				},
			}),
		},
	);
	try {
		const heading = needsSetupView.container.querySelector(
			"[data-computer-permission-heading]",
		);
		assert.ok(heading, "heading must render");
		assert.equal(heading.textContent, "Local Operator Computer permissions");
		assert.ok(
			heading.className.includes("min-w-0") &&
				heading.className.includes("[overflow-wrap:anywhere]"),
			"D5: heading must carry min-w-0 + [overflow-wrap:anywhere]",
		);
		const contextEl = needsSetupView.container.querySelector(
			"[data-computer-permission-context]",
		);
		assert.equal(contextEl?.textContent, longTask);
		assert.ok(
			contextEl?.className.includes("min-w-0") &&
				contextEl?.className.includes("[overflow-wrap:anywhere]"),
			"D5: context label must wrap cleanly in narrow panes",
		);

		// Zero per-app approval UI anywhere in the card.
		assert.equal(
			needsSetupView.container.querySelector(
				"[data-computer-permission-scope]",
			),
			null,
			"blanket access model must render no per-app scope disclosure",
		);
		assert.equal(
			needsSetupView.container.querySelector(
				"[data-computer-permission-app-id]",
			),
			null,
			"blanket access model must render no per-app bundle ID row",
		);

		const subtitle = needsSetupView.container.querySelector(
			"[data-computer-permission-os-subtitle]",
		);
		assert.ok(subtitle?.textContent.includes("Blocked and protected apps"));
		assert.ok(subtitle?.textContent.includes("permissions once"));
		assert.ok(
			needsSetupView.container
				.querySelector("[data-computer-permission-summary] .sr-only")
				.textContent.includes("Status:"),
		);

		const cta = needsSetupView.container.querySelector(
			"[data-computer-permission-cta]",
		);
		assert.equal(cta?.textContent, "Set up permissions");

		const accBadge = needsSetupView.container.querySelector(
			'[data-computer-permission-badge="accessibility"]',
		);
		const srBadge = needsSetupView.container.querySelector(
			'[data-computer-permission-badge="screen_recording"]',
		);
		assert.equal(
			accBadge?.getAttribute("data-computer-permission-granted"),
			"false",
		);
		assert.equal(
			srBadge?.getAttribute("data-computer-permission-granted"),
			"true",
		);
	} finally {
		await needsSetupView.unmount();
	}

	// All required OS permissions already granted -> Ready state with no setup CTA or subtitle.
	const readyView = await mountCard({
		requiredPermissions: ["accessibility", "screen_recording"],
		initialMissingPermissions: [],
	});
	try {
		assert.equal(
			readyView.container
				.querySelector("[data-computer-permission-card]")
				?.getAttribute("data-computer-permission-state"),
			"ready",
		);
		assert.equal(
			readyView.container.querySelector(
				"[data-computer-permission-os-subtitle]",
			),
			null,
		);
		assert.equal(
			readyView.container.querySelector("[data-computer-permission-cta]"),
			null,
		);
		assert.ok(
			readyView.container
				.querySelector("[data-computer-permission-ready]")
				?.textContent.includes("has the permissions it needs"),
		);
	} finally {
		await readyView.unmount();
	}
});

test("D3 & D6: handles guideOpened=false, clears stale errors on retry & Ready, gates macOS drag copy by platform/permission, enforces >=24px reopen hit height, and announces Ready via aria-live", async () => {
	let approveCalls = 0;
	let reopenCalls = 0;
	let reopenShouldFail = true;
	let approveMode = "outage";

	const view = await mountCard(
		{
			requiredPermissions: ["accessibility"],
			initialMissingPermissions: ["accessibility"],
		},
		{
			getStatus: async () => ({
				available: true,
				running: true,
				platform: "darwin",
				permissions: {
					accessibility: "denied",
					screen_recording: "granted",
					microphone: "granted",
					input: "granted",
				},
			}),
			approveAndGuide: async () => {
				approveCalls += 1;
				if (approveMode === "outage") {
					return {
						missingPermissions: ["accessibility"],
						permissions: { accessibility: "denied" },
						guideOpened: false,
						guidePermission: null,
						ready: false,
						status: 500,
						errorCode: "http_500",
						errorMessage: "Internal server error",
					};
				}
				return {
					missingPermissions: ["accessibility"],
					permissions: { accessibility: "denied" },
					guideOpened: false,
					guidePermission: null,
					ready: false,
					errorCode: null,
					errorMessage: null,
				};
			},
			openPermissionsGuide: async () => {
				reopenCalls += 1;
				if (reopenShouldFail) {
					throw new Error("companion busy");
				}
				return {
					permission: "accessibility",
					state: "denied",
					opened: true,
					restart_required: false,
					instructions: "",
				};
			},
		},
	);

	try {
		// Live status region exists upfront as semantic <output> with aria-live="polite" (D6).
		const liveRegion = view.container.querySelector(
			"[data-computer-permission-live-status]",
		);
		assert.equal(liveRegion?.tagName, "OUTPUT");
		assert.equal(liveRegion?.getAttribute("aria-live"), "polite");

		// 1. Click CTA during backend 500 -> explicit retryable error, stays in needs-setup.
		const cta1 = view.container.querySelector("[data-computer-permission-cta]");
		await act(async () => {
			cta1.click();
			await Promise.resolve();
		});
		assert.equal(approveCalls, 1);
		const err1 = view.container.querySelector(
			"[data-computer-permission-error]",
		);
		assert.ok(
			err1?.textContent.includes("unavailable"),
			"500 outage must surface explicit retryable error copy",
		);

		// 2. Retry succeeds with approved: true + missingPermissions + guideOpened: false ->
		//    stale error clears, NEVER instructs user to drag, shows guide-unavailable + Re-open button (>=24px)!
		approveMode = "approved-guide-failed";
		const cta2 = view.container.querySelector("[data-computer-permission-cta]");
		await act(async () => {
			cta2.click();
			await Promise.resolve();
		});
		assert.equal(approveCalls, 2);
		assert.equal(
			view.container.querySelector("[data-computer-permission-error]"),
			null,
			"stale error MUST clear immediately on retry",
		);
		const waitingBox = view.container.querySelector(
			"[data-computer-permission-waiting]",
		);
		assert.ok(waitingBox, "guide-unavailable waiting box must appear");
		assert.equal(
			waitingBox.hasAttribute("data-computer-permission-guide-unavailable"),
			true,
		);
		assert.equal(
			waitingBox.textContent.includes("Drag Local Operator Computer"),
			false,
			"MUST NOT prescribe dragging when guideOpened is false",
		);
		assert.ok(
			waitingBox.textContent.includes("Could not open the guide"),
			"must explain that settings guide did not open",
		);
		const reopenBtn = view.container.querySelector(
			"[data-computer-permission-reopen]",
		);
		assert.ok(reopenBtn, "Re-open Settings Guide button must render");
		assert.ok(
			reopenBtn.className.includes("min-h-6"),
			"D6: Re-open button must have min-h-6 (>= 24 px hit height)",
		);

		// 3. Click Re-open while failing -> red guide error appears.
		await act(async () => {
			reopenBtn.click();
			await Promise.resolve();
		});
		assert.equal(reopenCalls, 1);
		assert.equal(
			view.container.querySelector("[data-computer-permission-error]"),
			null,
		);
		assert.equal(
			view.container.textContent.split("Could not open the guide").length,
			2,
		);
		assert.ok(!waitingBox.textContent.includes("below"));

		// 3b. Click Re-open when succeeding -> stale error clears and switches to drag guide on macOS!
		reopenShouldFail = false;
		await act(async () => {
			reopenBtn.click();
			await Promise.resolve();
		});
		assert.equal(reopenCalls, 2);
		assert.equal(
			view.container.querySelector("[data-computer-permission-error]"),
			null,
			"successful Re-open retry must clear stale guide error",
		);
		assert.ok(
			view.container
				.querySelector("[data-computer-permission-waiting]")
				?.textContent.includes("Drag Local Operator Computer"),
			"macOS accessibility waiting state must show drag guidance once guide opens",
		);

		// 3c. Trigger a failing Re-open again so a red error is visible right before Ready arrives.
		reopenShouldFail = true;
		await act(async () => {
			reopenBtn.click();
			await Promise.resolve();
		});
		assert.equal(reopenCalls, 3);
		assert.ok(
			view.container.querySelector(
				"[data-computer-permission-guide-unavailable]",
			),
		);
		assert.equal(
			view.container.querySelector("[data-computer-permission-error]"),
			null,
		);

		// 4. Deliver live granted status while error is showing -> flips cleanly to Ready
		//    and clears error immediately (green Ready and red error NEVER coexist!).
		await view.emitStatus({
			available: true,
			running: true,
			platform: "darwin",
			permissions: {
				accessibility: "granted",
				screen_recording: "granted",
				microphone: "granted",
				input: "granted",
			},
		});
		assert.equal(
			view.container.querySelector("[data-computer-permission-error]"),
			null,
			"D3: red error banner MUST NEVER coexist with green Ready",
		);
		const readyEl = view.container.querySelector(
			"[data-computer-permission-ready]",
		);
		assert.ok(readyEl?.textContent.includes("has the permissions it needs"));
		assert.ok(
			liveRegion?.contains(readyEl),
			"D6: Ready message must render inside the persistent aria-live='polite' region",
		);
	} finally {
		await view.unmount();
	}

	// 5. Verify platform & permission drag gating (D3):
	//    - macOS + microphone -> non-drag settings copy
	//    - linux + accessibility -> non-drag settings copy
	//    - macOS + accessibility -> drag copy
	assert.equal(
		mod.supportsDragToSettingsGuide("darwin", "accessibility"),
		true,
	);
	assert.equal(
		mod.supportsDragToSettingsGuide("darwin", "screen_recording"),
		true,
	);
	assert.equal(mod.supportsDragToSettingsGuide("darwin", "input"), true);
	assert.equal(mod.supportsDragToSettingsGuide("darwin", "microphone"), false);
	assert.equal(
		mod.supportsDragToSettingsGuide("linux", "accessibility"),
		false,
	);
	assert.equal(
		mod.supportsDragToSettingsGuide("win32", "accessibility"),
		false,
	);

	const micView = await mountCard(
		{
			appId: "com.apple.TextEdit",
			platform: "darwin",
			requiredPermissions: ["microphone"],
			initialMissingPermissions: ["microphone"],
		},
		{
			getStatus: async () => ({
				available: true,
				running: true,
				platform: "darwin",
				permissions: { microphone: "denied" },
			}),
			approveAndGuide: async () => ({
				approved: true,
				appId: "com.apple.TextEdit",
				missingPermissions: ["microphone"],
				permissions: { microphone: "denied" },
				guideOpened: true,
				guidePermission: "microphone",
				ready: false,
			}),
		},
	);
	try {
		await act(async () => {
			micView.container.querySelector("[data-computer-permission-cta]").click();
			await Promise.resolve();
		});
		const waitingText =
			micView.container.querySelector("[data-computer-permission-waiting]")
				?.textContent ?? "";
		assert.equal(
			waitingText.includes("Drag Local Operator Computer"),
			false,
			"microphone on macOS must use non-drag system settings copy",
		);
		assert.ok(waitingText.includes("Enable Microphone"));
	} finally {
		await micView.unmount();
	}

	const linuxView = await mountCard(
		{
			appId: "org.gnome.TextEditor",
			platform: "linux",
			requiredPermissions: ["accessibility"],
			initialMissingPermissions: ["accessibility"],
		},
		{
			getStatus: async () => ({
				available: true,
				running: true,
				platform: "linux",
				permissions: { accessibility: "denied" },
			}),
			approveAndGuide: async () => ({
				approved: true,
				appId: "org.gnome.TextEditor",
				missingPermissions: ["accessibility"],
				permissions: { accessibility: "denied" },
				guideOpened: true,
				guidePermission: "accessibility",
				ready: false,
			}),
		},
	);
	try {
		await act(async () => {
			linuxView.container
				.querySelector("[data-computer-permission-cta]")
				.click();
			await Promise.resolve();
		});
		const waitingText =
			linuxView.container.querySelector("[data-computer-permission-waiting]")
				?.textContent ?? "";
		assert.equal(
			waitingText.includes("Drag Local Operator Computer"),
			false,
			"Linux must NOT prescribe macOS Drag-to-Settings",
		);
		assert.ok(waitingText.includes("Enable Accessibility"));
	} finally {
		await linuxView.unmount();
	}
});

test("device_control is a first-class permission and governs accessibility on macOS 27.3+", () => {
	assert.equal(mod.requiresDeviceControlGrant("darwin", "27.3"), true);
	assert.equal(mod.requiresDeviceControlGrant("darwin", "27.3.1"), true);
	assert.equal(mod.requiresDeviceControlGrant("darwin", "27.4"), true);
	assert.equal(mod.requiresDeviceControlGrant("darwin", "28.0"), true);
	assert.equal(mod.requiresDeviceControlGrant("darwin", "27.2"), false);
	assert.equal(mod.requiresDeviceControlGrant("darwin", "27.0"), false);
	assert.equal(mod.requiresDeviceControlGrant("darwin", "26.6.1"), false);
	assert.equal(mod.requiresDeviceControlGrant("darwin", undefined), false);
	assert.equal(mod.requiresDeviceControlGrant("win32", "27.3"), false);
	assert.equal(mod.requiresDeviceControlGrant("linux", "27.3"), false);

	// The new permission is a valid receipt permission, card badge and drag guide target.
	assert.deepEqual(mod.normalizeRequiredPermissions(["device_control"]), [
		"device_control",
	]);
	assert.equal(
		mod.supportsDragToSettingsGuide("darwin", "device_control"),
		true,
	);
	assert.equal(
		mod.localizedPermissionName("device_control"),
		"Device Control and Data Access",
	);
	assert.deepEqual(
		mod.normalizeRequiredPermissions(["device_control", "bogus"]),
		["device_control"],
	);

	// Snapshot carries device_control; on 27.3+ accessibility resolves through it.
	const snapshot = {
		accessibility: "granted",
		screen_recording: "granted",
		microphone: "granted",
		input: "granted",
		device_control: "denied",
	};
	assert.equal(
		mod.resolvePermissionState("accessibility", snapshot, {
			deviceControlRequired: true,
		}),
		"denied",
	);
	assert.equal(
		mod.permissionSatisfied("accessibility", snapshot, {
			deviceControlRequired: true,
		}),
		false,
	);
	assert.equal(mod.permissionSatisfied("accessibility", snapshot), true);
	assert.equal(
		mod.permissionSatisfied("accessibility", snapshot, {
			deviceControlRequired: false,
		}),
		true,
	);
	assert.deepEqual(
		mod.computeMissingPermissions(["accessibility"], snapshot, {
			deviceControlRequired: true,
		}),
		["accessibility"],
	);
	assert.deepEqual(
		mod.computeMissingPermissions(["accessibility"], snapshot),
		[],
	);
	assert.deepEqual(
		mod.computeMissingPermissions(["accessibility"], snapshot, {
			deviceControlRequired: true,
			...{},
		}).length,
		1,
	);
	assert.deepEqual(
		mod.computeMissingPermissions(
			["accessibility"],
			{ ...snapshot, device_control: "granted" },
			{ deviceControlRequired: true },
		),
		[],
	);
	// A companion that predates device_control keeps the plain Accessibility result.
	assert.equal(
		mod.permissionSatisfied(
			"accessibility",
			{ accessibility: "granted" },
			{ deviceControlRequired: true },
		),
		true,
	);
	assert.equal(
		mod.permissionSatisfied(
			"device_control",
			{ accessibility: "granted" },
			{ deviceControlRequired: true },
		),
		false,
	);
});

test("The card waits for device_control on macOS 27.3+ instead of reading ready on accessibility alone", async () => {
	const permissions = {
		accessibility: "granted",
		screen_recording: "granted",
		microphone: "granted",
		input: "granted",
		device_control: "denied",
	};
	const blocked = await mountCard(
		{ platform: "darwin", requiredPermissions: ["accessibility"] },
		{
			requiresDeviceControlGrant: true,
			getStatus: async () => ({
				available: true,
				running: true,
				platform: "darwin",
				permissions,
			}),
		},
	);
	try {
		assert.equal(
			blocked.container
				.querySelector("[data-computer-permission-card]")
				.getAttribute("data-computer-permission-state"),
			"needs-setup",
		);
		assert.equal(
			blocked.container
				.querySelector('[data-computer-permission-badge="accessibility"]')
				.getAttribute("data-computer-permission-granted"),
			"false",
		);
	} finally {
		await blocked.unmount();
	}

	const granted = await mountCard(
		{ platform: "darwin", requiredPermissions: ["accessibility"] },
		{
			requiresDeviceControlGrant: true,
			getStatus: async () => ({
				available: true,
				running: true,
				platform: "darwin",
				permissions: { ...permissions, device_control: "granted" },
			}),
		},
	);
	try {
		assert.equal(
			granted.container
				.querySelector("[data-computer-permission-card]")
				.getAttribute("data-computer-permission-state"),
			"ready",
		);
	} finally {
		await granted.unmount();
	}

	// Older companion (no device_control in the snapshot) keeps reading accessibility alone.
	const legacy = await mountCard(
		{ platform: "darwin", requiredPermissions: ["accessibility"] },
		{
			requiresDeviceControlGrant: true,
			getStatus: async () => ({
				available: true,
				running: true,
				platform: "darwin",
				permissions: {
					accessibility: "granted",
					screen_recording: "granted",
					microphone: "granted",
					input: "granted",
				},
			}),
		},
	);
	try {
		assert.equal(
			legacy.container
				.querySelector("[data-computer-permission-card]")
				.getAttribute("data-computer-permission-state"),
			"ready",
		);
	} finally {
		await legacy.unmount();
	}
});
