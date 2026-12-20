#!/usr/bin/env node
/**
 * Desktop `403 org_mfa_enrollment_required` / `org_mfa_reauth_required` surface
 * handling across Radient account reads, quota resend, Remote Compute, Team
 * Bridge, and Guard settings.
 */

import assert from "node:assert/strict";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const bundle = await build({
	stdin: {
		contents: `
			export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export { classifyRadientAccountFailure } from "./src/renderer/src/shared/hooks/use-radient-user-query";
			export { classifyResendFailure } from "./src/renderer/src/features/chat/quota-notice/quota-notice";
			export { remoteRemedy } from "./src/renderer/src/features/remote-compute/remote-compute-model";
			export {
				directoryFailureKind,
				teamBridgeEligibility,
			} from "./src/renderer/src/features/team-bridge/team-bridge-model";
			export { teamBridgeGateAction } from "./src/renderer/src/features/team-bridge-trial/team-bridge-trial-model";
			export { GuardSettingsView } from "./src/renderer/src/features/guard/guard-settings-view";
			export {
				isNonTunnelCalloutRelevant,
				isOrgMfaRefusalCode,
				parseRadientOrgMfaReason,
				sanitizeVerdictOrgName,
			} from "./src/shared/radient-org-mfa";
		`,
		loader: "ts",
		resolveDir: process.cwd(),
	},
	tsconfig: "tsconfig.web.json",
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react-dom/server",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	jsx: "automatic",
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
		".ttf": "empty",
		".woff": "empty",
		".woff2": "empty",
		".eot": "empty",
	},
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@assets": `${process.cwd()}/src/renderer/src/assets`,
	},
	write: false,
});

const bundleDir = join(
	process.cwd(),
	"node_modules/.cache/radient-org-mfa-surfaces",
);
await mkdir(bundleDir, { recursive: true });
const bundlePath = join(bundleDir, `org-mfa-surfaces-${process.pid}.mjs`);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let bundled;
try {
	bundled = await import(pathToFileURL(bundlePath).href);
} finally {
	await unlink(bundlePath).catch(() => {});
}

const {
	DesktopControlError,
	GuardSettingsView,
	classifyRadientAccountFailure,
	classifyResendFailure,
	directoryFailureKind,
	isNonTunnelCalloutRelevant,
	isOrgMfaRefusalCode,
	parseRadientOrgMfaReason,
	remoteRemedy,
	sanitizeVerdictOrgName,
	teamBridgeEligibility,
	teamBridgeGateAction,
} = bundled;

const { createRoot } = await import("react-dom/client");
const h = React.createElement;
const ACME_MFA_GUIDANCE = /Acme Corp requires two-step verification/;

test("shared org-MFA helpers parse reasons, refusal codes, and sanitize org_name", () => {
	assert.equal(
		parseRadientOrgMfaReason("mfa_enrollment_required"),
		"mfa_enrollment_required",
	);
	assert.equal(
		parseRadientOrgMfaReason("mfa_reauth_required"),
		"mfa_reauth_required",
	);
	assert.equal(parseRadientOrgMfaReason("session_policy"), null);
	assert.equal(parseRadientOrgMfaReason(null), null);
	assert.equal(parseRadientOrgMfaReason("unknown_future_code"), null);

	assert.equal(isOrgMfaRefusalCode("org_mfa_enrollment_required"), true);
	assert.equal(isOrgMfaRefusalCode("org_mfa_reauth_required"), true);
	assert.equal(isOrgMfaRefusalCode("bridge_not_available"), false);

	assert.equal(sanitizeVerdictOrgName("  Acme\tCorp\n"), "Acme Corp");
	assert.equal(sanitizeVerdictOrgName("\u202E\u2066\u0000\uE000"), null);
	assert.equal(sanitizeVerdictOrgName("x".repeat(120)), "x".repeat(80));
	assert.equal(
		isNonTunnelCalloutRelevant({ sendErrorCode: "org_mfa_reauth_required" }),
		true,
	);
});

test("Radient account read and quota resend classify 403 org_mfa_* codes truthfully", () => {
	for (const code of [
		"org_mfa_enrollment_required",
		"org_mfa_reauth_required",
	]) {
		const error = new DesktopControlError(
			403,
			"Acme Corp requires two-step verification to access this organization. Choose Sign in to Radient to set up an authenticator app and restore access.",
			undefined,
			code,
		);
		assert.equal(classifyRadientAccountFailure(error), "refused", code);
		assert.deepEqual(classifyResendFailure(error), { kind: "degraded" }, code);
		assert.equal(remoteRemedy(code), "sign-in", code);
	}
});

test("Team Bridge eligibility, gate action, and directory failure handle 403 org_mfa_* codes", () => {
	for (const code of [
		"org_mfa_enrollment_required",
		"org_mfa_reauth_required",
	]) {
		assert.equal(
			teamBridgeEligibility({
				state: "unavailable",
				surface_state: null,
				update_required: false,
				error: { code },
			}),
			"mfa_required",
			code,
		);
		assert.equal(teamBridgeGateAction("mfa_required", false), "sign_in");
		assert.equal(teamBridgeGateAction("mfa_required", true), "sign_in");
		assert.equal(directoryFailureKind({ status: 403, code }), "mfa_required");
	}
	// Ordinary 403 refusals remain classified as refused / plan.
	assert.equal(
		directoryFailureKind({ status: 403, code: "bridge_not_available" }),
		"plan",
	);
	assert.equal(
		directoryFailureKind({ status: 403, code: "forbidden" }),
		"refused",
	);
});

test("GuardSettingsView renders 403 org-MFA desktop guidance and Sign in to Radient action", async () => {
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		pretendToBeVisual: true,
		url: "http://localhost/",
	});
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.HTMLElement = dom.window.HTMLElement;
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;

	let signInClicks = 0;
	const guidance =
		"Acme Corp requires two-step verification to access this organization. Choose Sign in to Radient to set up an authenticator app and restore access.";
	const container = dom.window.document.getElementById("root");
	let root;
	try {
		await act(async () => {
			root = createRoot(container);
			root.render(
				h(GuardSettingsView, {
					load: "ready",
					status: {
						mode: "ready",
						can_answer: true,
						this_computer: "macbook",
						orgs: [
							{
								tenant: "tenant-acme",
								org: "Acme Corp",
								state: "sharing",
								scopes_shared: ["decisions"],
								can_revoke: true,
								can_share_again: false,
							},
						],
					},
					role: "member",
					nonTeamCard: null,
					nonTeamLoading: false,
					busyTenant: null,
					failedTenant: "tenant-acme",
					failedMessage: guidance,
					failedNeedsSignIn: true,
					onSignIn: () => {
						signInClicks += 1;
					},
					revoked: null,
					onRevoke: () => {},
					onShareAgain: () => {},
				}),
			);
		});

		const alert = container.querySelector('[data-testid="guard-write-failed"]');
		assert.ok(alert, "guard failure alert must render");
		assert.match(alert.textContent ?? "", ACME_MFA_GUIDANCE);
		const signInBtn = [...alert.querySelectorAll("button")].find(
			(btn) => btn.textContent?.trim() === "Sign in to Radient",
		);
		assert.ok(
			signInBtn,
			"Sign in to Radient action must render on org-MFA refusal",
		);
		await act(async () => {
			signInBtn.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(signInClicks, 1);
	} finally {
		if (root) {
			await act(async () => {
				root.unmount();
			});
		}
		dom.window.close();
	}
});
