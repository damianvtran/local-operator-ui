#!/usr/bin/env node
/**
 * Desktop `403 org_mfa_enrollment_required` / `org_mfa_reauth_required` surface
 * handling across Radient account reads, quota resend, Remote Compute, Team
 * Bridge, and Guard settings.
 */

import assert from "node:assert/strict";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const liveTimers = [];
const liveIntervals = [];
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
globalThis.setTimeout = (...args) => {
	const id = realSetTimeout(...args);
	liveTimers.push(id);
	return id;
};
globalThis.setInterval = (...args) => {
	const id = realSetInterval(...args);
	liveIntervals.push(id);
	return id;
};

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	pretendToBeVisual: true,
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
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

globalThis.__ORG_MFA_RIG_ENV__ = {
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

let desktopHandler = async () => ({ status: 404, body: { detail: "unwired" } });
globalThis.window.api = {
	openExternal: () => {},
	desktop: {
		request: async (request) => desktopHandler(request),
		openAuthorization: async () => ({ status: 200, body: { ok: true } }),
		feed: {
			subscribe: () => () => {},
			watchState: () => () => {},
		},
	},
};

after(() => {
	for (const id of liveTimers) clearTimeout(id);
	for (const id of liveIntervals) clearInterval(id);
	dom.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});

const bundle = await build({
	stdin: {
		contents: `
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export { MemoryRouter } from "react-router-dom";
			export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
			export { classifyRadientAccountFailure, commissionAccountRead } from "./src/renderer/src/shared/hooks/use-radient-user-query";
			export { radientPricesKeys } from "./src/renderer/src/shared/hooks/use-radient-prices-query";
			export { radientSessionIssueKey } from "./src/renderer/src/shared/hooks/use-radient-session-issue";
			export { classifyResendFailure } from "./src/renderer/src/features/chat/quota-notice/quota-notice";
			export { remoteRemedy } from "./src/renderer/src/features/remote-compute/remote-compute-model";
			export {
				directoryFailureKind,
				teamBridgeEligibility,
			} from "./src/renderer/src/features/team-bridge/team-bridge-model";
			export {
				PeopleFailure,
				TeamBridgeEligibilityPanel,
			} from "./src/renderer/src/features/team-bridge/team-bridge-page";
			export { teamBridgeGateAction } from "./src/renderer/src/features/team-bridge-trial/team-bridge-trial-model";
			export { GuardSettingsSection } from "./src/renderer/src/features/guard/guard-settings-section";
			export { GuardSettingsView } from "./src/renderer/src/features/guard/guard-settings-view";
			export { guardKeys } from "./src/renderer/src/features/guard/guard-hooks";
			export { RadientAccountSection } from "./src/renderer/src/features/settings/components/radient-account-section";
			export { useSettingsDialogStore } from "./src/renderer/src/features/settings/settings-dialog-store";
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
	define: { "import.meta.env": "globalThis.__ORG_MFA_RIG_ENV__" },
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
		"@renderer": `${process.cwd()}/src/renderer/src`,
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
	GuardSettingsSection,
	GuardSettingsView,
	MemoryRouter,
	PeopleFailure,
	QueryClient,
	QueryClientProvider,
	RadientAccountSection,
	TeamBridgeEligibilityPanel,
	classifyRadientAccountFailure,
	classifyResendFailure,
	commissionAccountRead,
	desktopKeys,
	directoryFailureKind,
	isNonTunnelCalloutRelevant,
	isOrgMfaRefusalCode,
	parseRadientOrgMfaReason,
	radientPricesKeys,
	remoteRemedy,
	sanitizeVerdictOrgName,
	teamBridgeEligibility,
	teamBridgeGateAction,
	useSettingsDialogStore,
} = bundled;

const { createRoot } = await import("react-dom/client");
const h = React.createElement;
const ACME_MFA_GUIDANCE = /Acme Corp requires two-step verification/;
const CANCELLED_IN_BROWSER =
	/Sign-in was canceled in your browser\. Start again when you are ready\./;
const START_FAILED_COPY = /Authentication service temporarily unavailable/;
const RADIENT_PASS_PITCH = /free credits|sign up/i;
const BREAK_WORDS = /\bbreak-words\b/;
const OVERFLOW_WRAP_ANYWHERE = /\[overflow-wrap:anywhere\]/;
const MIN_W_0 = /\bmin-w-0\b/;
const BODY_SM = /\btext-body-sm\b/;
const INK_MUTED = /\btext-ink-muted\b/;

async function waitFor(predicate, description, timeoutMs = 2_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await act(async () => {
			await new Promise((resolve) => realSetTimeout(resolve, 10));
		});
	}
	assert.fail(`timed out waiting for ${description}`);
}

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

test("shared org-MFA helpers parse reasons, refusal codes, and sanitize ANSI/combining org_name payloads", () => {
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
	// MAJOR-4: strip ANSI CSI / OSC / 2-byte ESC payloads before character stripping,
	// and re-check visibility after capping to 80 code points.
	assert.equal(
		sanitizeVerdictOrgName("\u001b[31mAcme Corp\u001b[0m"),
		"Acme Corp",
	);
	assert.equal(sanitizeVerdictOrgName("\u001b[31m\u001b[0m"), null);
	assert.equal(
		sanitizeVerdictOrgName(
			"\u001b]8;;https://evil.example\u0007Acme\u001b]8;;\u0007",
		),
		"Acme",
	);
	assert.equal(
		sanitizeVerdictOrgName(
			"\u001b]8;;https://evil.example\u001b\\Acme Corp\u001b]8;;\u001b\\",
		),
		"Acme Corp",
	);
	assert.equal(sanitizeVerdictOrgName("\u001b]8;;https://evil.example"), null);
	assert.equal(sanitizeVerdictOrgName("\u009b31mAcme\u009b0m"), "Acme");
	assert.equal(
		sanitizeVerdictOrgName(`${"\u0301".repeat(80)}A`),
		null,
		"mark-only prefix truncated to 80 code points must collapse to null",
	);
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
	assert.equal(
		directoryFailureKind({ status: 403, code: "bridge_not_available" }),
		"plan",
	);
	assert.equal(
		directoryFailureKind({ status: 403, code: "forbidden" }),
		"refused",
	);
});

test("TeamBridgeEligibilityPanel and PeopleFailure route org-MFA sign-in to Providers -> Radient without dead-end or invalid type=button", async () => {
	const container = dom.window.document.createElement("div");
	dom.window.document.body.appendChild(container);
	let root;
	try {
		useSettingsDialogStore.setState({ open: false, request: null });
		await act(async () => {
			root = createRoot(container);
			root.render(
				h(
					MemoryRouter,
					null,
					h(
						"div",
						null,
						h(
							"section",
							{ id: "mfa-gate" },
							h(TeamBridgeEligibilityPanel, {
								reason: "mfa_required",
								detail:
									"Acme Corp requires two-step verification to access this organization.",
								errorCode: "org_mfa_enrollment_required",
							}),
						),
						h(
							"section",
							{ id: "signed-out-gate" },
							h(TeamBridgeEligibilityPanel, {
								reason: "signed_out",
							}),
						),
						h(
							"section",
							{ id: "people-mfa" },
							h(PeopleFailure, {
								error: new DesktopControlError(
									403,
									"Acme Corp requires two-step verification to load your directory.",
									undefined,
									"org_mfa_enrollment_required",
								),
							}),
						),
					),
				),
			);
		});

		const mfaGateLink = container.querySelector(
			'#mfa-gate a[data-team-bridge-gate-action="sign-in"]',
		);
		assert.ok(mfaGateLink, "mfa_required gate must render a sign-in link");
		assert.equal(
			mfaGateLink.getAttribute("href"),
			"/settings?section=providers&provider=radient",
			"hybrid signed-in users must route to Providers -> Radient where Continue in browser lives",
		);
		const mfaGateReason = container.querySelector("#mfa-gate p");
		assert.ok(mfaGateReason, "mfa_required explanation paragraph must render");
		assert.match(mfaGateReason.className, BODY_SM);
		assert.match(mfaGateReason.className, INK_MUTED);
		assert.match(mfaGateReason.className, BREAK_WORDS);
		assert.match(mfaGateReason.className, OVERFLOW_WRAP_ANYWHERE);

		const signedOutLink = container.querySelector(
			'#signed-out-gate a[data-team-bridge-gate-action="sign-in"]',
		);
		assert.equal(
			signedOutLink?.getAttribute("href"),
			"/settings?section=radient",
			"signed_out gate keeps the Radient account section route",
		);

		const peopleLink = container.querySelector("#people-mfa a");
		assert.ok(peopleLink, "PeopleFailure mfa_required must render a link");
		assert.equal(
			peopleLink.getAttribute("href"),
			"/settings?section=providers&provider=radient",
		);
		assert.equal(
			peopleLink.getAttribute("type"),
			null,
			"anchor rendered via Button asChild must not carry invalid type=button",
		);

		// Clicking the mfa_required CTA opens Settings directly on the Providers panel for Radient.
		await act(async () => {
			mfaGateLink.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		const dialogState = useSettingsDialogStore.getState();
		assert.equal(dialogState.open, true);
		assert.equal(dialogState.panel, "models");
		assert.equal(dialogState.request?.provider, "radient");
	} finally {
		if (root) {
			await act(async () => {
				root.unmount();
			});
		}
		container.remove();
	}
});

test("RadientAccountSection shows org-MFA refusal alone without Radient Pass free-credits sales pitch (D6)", async () => {
	const container = dom.window.document.createElement("div");
	dom.window.document.body.appendChild(container);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, retryDelay: 0 } },
	});
	const guidance =
		"Acme Corp requires two-step verification to access this organization. Sign in to Radient to set up an authenticator app.";
	queryClient.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { auth: 1, radient: 1 },
	});
	queryClient.setQueryData(radientPricesKeys.prices(), null);
	desktopHandler = async (request) => {
		if (request.op === "capabilities") {
			return {
				status: 200,
				body: {
					result: {
						desktop_available: true,
						features: { auth: 1, radient: 1 },
					},
				},
			};
		}
		if (request.op === "radient.request") {
			return {
				status: 403,
				body: {
					detail: {
						code: "org_mfa_enrollment_required",
						message: guidance,
					},
				},
			};
		}
		return { status: 404, body: { detail: `unhandled ${request.op}` } };
	};

	let root;
	try {
		await act(async () => {
			root = createRoot(container);
			root.render(
				h(
					QueryClientProvider,
					{ client: queryClient },
					h(RadientAccountSection),
				),
			);
		});
		await waitFor(
			() => ACME_MFA_GUIDANCE.test(container.textContent ?? ""),
			"org-MFA refusal message to render in RadientAccountSection",
		);
		const text = container.textContent ?? "";
		assert.match(text, ACME_MFA_GUIDANCE);
		assert.doesNotMatch(
			text,
			RADIENT_PASS_PITCH,
			"org-MFA refusal must not append the Radient Pass sign-up / free-credits pitch",
		);
	} finally {
		if (root) {
			await act(async () => {
				root.unmount();
			});
		}
		container.remove();
		queryClient.clear();
	}
});

test("GuardSettingsView renders 403 org-MFA guidance with safe wrapping (D3) and Sign in action", async () => {
	const container = dom.window.document.createElement("div");
	dom.window.document.body.appendChild(container);
	let signInClicks = 0;
	const guidance =
		"Acme Corp requires two-step verification to access this organization. Choose Sign in to Radient to set up an authenticator app and restore access.";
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
		const wrapper = alert.querySelector("div > div");
		assert.match(wrapper?.className ?? "", MIN_W_0);
		const msgSpan = alert.querySelector("span:not([data-alert-mark])");
		assert.match(msgSpan?.className ?? "", BREAK_WORDS);
		assert.match(msgSpan?.className ?? "", OVERFLOW_WRAP_ANYWHERE);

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
		container.remove();
	}
});

test("GuardSettingsSection keeps RemoteSignIn mounted during deferred auth.start, avoids post-unmount poll leaks, and keeps retryable guidance on cancel/failure (MAJOR-1 / D2)", async () => {
	const guidance =
		"Acme Corp requires two-step verification to change Guard sharing. Sign in to Radient and try again.";
	const readyStatus = {
		mode: "orgs",
		badge: "",
		can_answer: true,
		this_computer: "macbook",
		backup_days: 30,
		orgs: [
			{
				tenant: "tenant-acme",
				org: "Acme Corp",
				role: "member",
				state: "paused",
				reason: "scope_revoked",
				since: null,
				answered_via: "",
				scopes_shared: [],
				prompt: null,
				can_revoke: false,
				can_share_again: true,
			},
		],
		insights: [],
	};

	const requests = [];
	let startAction = null;
	let pollReply = null;
	let verdictState = "ok";
	let verdictGate;
	const signedIn = (id) => {
		const account = { id, tenant_id: "tenant-acme", name: "Acme Member" };
		return { status: 200, body: { result: { data: { result: { account } } } } };
	};
	let accountRead = () => signedIn("member-one");

	desktopHandler = async (request) => {
		requests.push(request);
		switch (request.op) {
			case "capabilities":
				return {
					status: 200,
					body: {
						result: {
							desktop_available: true,
							features: { auth: 1, guard: 1, radient: 1 },
						},
					},
				};
			case "radient.request":
				assert.equal(request.control.operation, "account");
				return accountRead();
			case "guard.status":
				return { status: 200, body: { result: readyStatus } };
			case "approvals.list":
				return { status: 200, body: { result: { approvals: [] } } };
			case "guard.shareAgain":
				return {
					status: 403,
					body: {
						detail: {
							code: "org_mfa_enrollment_required",
							message: guidance,
						},
					},
				};
			case "accounts.list":
				if (verdictGate) await verdictGate.promise;
				return {
					status: 200,
					body: {
						result: {
							accounts: [],
							radient_login: {
								credential_id: 1,
								state: verdictState,
							},
							tunnel_remedy: null,
						},
					},
				};
			case "auth.start":
				return startAction(request);
			case "auth.status":
				return pollReply(request);
			case "auth.cancel":
				return { status: 200, body: { result: { cancelled: true } } };
			default:
				return { status: 404, body: { detail: `unexpected ${request.op}` } };
		}
	};

	const mountGuardSection = async () => {
		const container = dom.window.document.createElement("div");
		dom.window.document.body.appendChild(container);
		const queryClient = new QueryClient({
			defaultOptions: {
				queries: { retry: false },
				mutations: { retry: false },
			},
		});
		queryClient.setQueryData(desktopKeys.capabilities, {
			desktop_available: true,
			features: { auth: 1, guard: 1, radient: 1 },
		});
		let root;
		await act(async () => {
			root = createRoot(container);
			root.render(
				h(
					QueryClientProvider,
					{ client: queryClient },
					h(GuardSettingsSection),
				),
			);
		});
		await waitFor(
			() => container.querySelector('[data-testid="guard-share-again"]'),
			"Guard Share again button to mount",
		);
		const trigger403 = async () => {
			const shareBtn = container.querySelector(
				'[data-testid="guard-share-again"]',
			);
			await act(async () => {
				shareBtn.dispatchEvent(
					new dom.window.MouseEvent("click", { bubbles: true }),
				);
			});
			await waitFor(
				() => container.querySelector('[data-testid="guard-write-failed"]'),
				"Guard 403 org-MFA alert to render",
			);
		};
		const buttonByText = (label) =>
			[...container.querySelectorAll("button")].find(
				(btn) => btn.textContent?.trim() === label,
			);
		const unmount = async () => {
			if (root) {
				await act(async () => {
					root.unmount();
				});
				root = null;
			}
			container.remove();
			queryClient.clear();
		};
		const refreshAccount = async (id) => {
			const gate = deferred();
			accountRead = () => gate.promise;
			let refresh;
			await act(async () => {
				refresh = commissionAccountRead(queryClient);
			});
			assert.equal(
				container.textContent,
				"",
				"hide all Guard content while pending",
			);
			await act(async () => {
				gate.resolve(signedIn(id));
				await refresh;
			});
			await waitFor(
				() => container.querySelector('[data-testid="guard-share-again"]'),
				"Guard status for the settled account",
			);
		};
		return { container, trigger403, buttonByText, refreshAccount, unmount };
	};

	// Scenario 1: Deferred auth.start stays mounted with spinner + Cancel; browser cancel keeps retryable alert.
	const run1 = await mountGuardSection();
	try {
		await run1.trigger403();
		const startGate = deferred();
		startAction = () => startGate.promise;
		pollReply = () => ({
			status: 200,
			body: {
				result: {
					id: "guard-op-1",
					state: "cancelled",
					message:
						"Sign-in was canceled in your browser. Start again when you are ready.",
				},
			},
		});

		await act(async () => {
			run1
				.buttonByText("Sign in to Radient")
				.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await waitFor(
			() => run1.container.querySelector('[data-testid="guard-signing-in"]'),
			"in-flight signing-in row with spinner and Cancel",
		);
		// Must NOT have settled synchronously or wiped the guidance alert.
		assert.ok(
			run1.container.querySelector('[data-testid="guard-write-failed"]'),
			"org-MFA alert must stay mounted while auth.start is deferred",
		);
		assert.ok(
			run1.buttonByText("Cancel"),
			"Cancel control must render while sign-in is in flight",
		);
		assert.equal(
			requests.filter((r) => r.op === "auth.status").length,
			0,
			"poll must not begin before auth.start resolves",
		);

		// Resolve auth.start -> poll reports browser cancel -> alert stays retryable with neutral cancel feedback.
		await act(async () => {
			startGate.resolve({
				status: 200,
				body: {
					result: { id: "guard-op-1", state: "waiting", message: "Waiting" },
				},
			});
		});
		await waitFor(
			() =>
				run1.container.querySelector('[data-testid="guard-sign-in-feedback"]'),
			"browser cancel feedback to appear",
		);
		assert.equal(
			run1.container.querySelector('[data-testid="guard-signing-in"]'),
			null,
		);
		assert.match(
			run1.container.querySelector('[data-testid="guard-sign-in-feedback"]')
				?.textContent ?? "",
			CANCELLED_IN_BROWSER,
		);
		assert.ok(
			run1.buttonByText("Sign in to Radient"),
			"Sign in to Radient must stay retryable after browser cancel",
		);

		// Scenario 2: auth.start failure keeps retryable guidance and displays the failure message.
		startAction = async () => ({
			status: 503,
			body: {
				detail: "Authentication service temporarily unavailable.",
			},
		});
		await act(async () => {
			run1
				.buttonByText("Sign in to Radient")
				.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await waitFor(
			() =>
				START_FAILED_COPY.test(
					run1.container.querySelector('[data-testid="guard-sign-in-feedback"]')
						?.textContent ?? "",
				),
			"auth.start failure feedback to render",
		);
		assert.ok(
			run1.container.querySelector('[data-testid="guard-write-failed"]'),
			"org-MFA alert must stay visible when auth.start fails",
		);
		assert.ok(
			run1.buttonByText("Sign in to Radient"),
			"Sign in to Radient must stay retryable after auth.start fails",
		);

		// A temporary authority gap must preserve retry for this member, but
		// another member of the same tenant must not inherit their failure.
		await run1.refreshAccount("member-one");
		assert.ok(run1.buttonByText("Sign in to Radient"));
		assert.match(run1.container.textContent, START_FAILED_COPY);
		for (const id of ["member-two", "member-one"]) {
			await run1.refreshAccount(id);
			assert.ok(
				!run1.container.querySelector('[data-testid="guard-write-failed"]'),
				"an account switch must discard the previous member's alert",
			);
			assert.ok(!run1.buttonByText("Sign in to Radient"));
			assert.doesNotMatch(run1.container.textContent, START_FAILED_COPY);
		}
		await run1.trigger403();

		// Scenario 3: Pressing local Cancel during deferred auth.start restores Sign in, cancels the late op, and never polls.
		const cancelDeferred = deferred();
		const pollsBeforeCancel = requests.filter(
			(r) => r.op === "auth.status",
		).length;
		startAction = () => cancelDeferred.promise;
		await act(async () => {
			run1
				.buttonByText("Sign in to Radient")
				.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await waitFor(
			() => run1.container.querySelector('[data-testid="guard-signing-in"]'),
			"signing-in state before local Cancel",
		);
		await act(async () => {
			run1
				.buttonByText("Cancel")
				.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await waitFor(
			() =>
				run1.container.querySelector('[data-testid="guard-signing-in"]') ===
				null,
			"signing-in row to close on local Cancel",
		);
		assert.ok(
			run1.buttonByText("Sign in to Radient"),
			"Sign in to Radient must stay retryable after local Cancel",
		);
		cancelDeferred.resolve({
			status: 200,
			body: {
				result: { id: "guard-op-cancelled", state: "waiting", message: "Wait" },
			},
		});
		await waitFor(
			() =>
				requests.some(
					(r) => r.op === "auth.cancel" && r.id === "guard-op-cancelled",
				),
			"late auth.start after local Cancel to cancel the backend op",
		);
		assert.equal(
			requests.filter((r) => r.op === "auth.status").length,
			pollsBeforeCancel,
			"cancelled deferred auth.start must never start polling",
		);

		// Scenario 4: Auth success commissions a fresh account read. The identity
		// is unknown until that read answers, even when the same member returns.
		const accountGate = deferred();
		accountRead = () => accountGate.promise;
		const startsBefore = requests.filter((r) => r.op === "auth.start").length;
		verdictState = "ok";
		startAction = async () => ({
			status: 200,
			body: {
				result: { id: "guard-op-2", state: "waiting", message: "Waiting" },
			},
		});
		pollReply = async () => {
			// Hold the verdict independently so the account settles first.
			verdictGate = deferred();
			return {
				status: 200,
				body: {
					result: {
						id: "guard-op-2",
						state: "succeeded",
						message: "Signed in.",
					},
				},
			};
		};
		await act(async () => {
			run1
				.buttonByText("Sign in to Radient")
				.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await waitFor(
			() => verdictGate && !run1.container.textContent,
			"Guard content to hide during the commissioned account read",
		);
		await act(async () => accountGate.resolve(signedIn("member-one")));
		await waitFor(
			() => run1.container.querySelector('[data-testid="guard-signing-in"]'),
			"original sign-in to continue while waiting for the verdict",
		);
		assert.equal(
			requests.filter((r) => r.op === "auth.start").length,
			startsBefore + 1,
			"restoring account authority must not start a second sign-in",
		);
		await act(async () => verdictGate.resolve());
		await waitFor(
			() =>
				run1.container.querySelector('[data-testid="guard-share-again"]') &&
				run1.container.querySelector('[data-testid="guard-write-failed"]') ===
					null,
			"org-MFA alert to clear after successful healed sign-in",
		);
	} finally {
		await run1.unmount();
	}

	// Scenario 5: Unmounting while auth.start is deferred must NEVER start pollAuthOperation after unmount.
	const run2 = await mountGuardSection();
	try {
		await run2.trigger403();
		const pollsBefore = requests.filter((r) => r.op === "auth.status").length;
		const deferredStart = deferred();
		startAction = () => deferredStart.promise;

		await act(async () => {
			run2
				.buttonByText("Sign in to Radient")
				.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
		});
		await waitFor(
			() => run2.container.querySelector('[data-testid="guard-signing-in"]'),
			"signing-in state before unmount",
		);

		// Unmount while auth.start is still unresolved.
		await run2.unmount();

		// Now resolve auth.start late and give microtasks/timers a window to fire if leaked.
		deferredStart.resolve({
			status: 200,
			body: {
				result: { id: "guard-op-unmounted", state: "waiting", message: "Wait" },
			},
		});
		await new Promise((resolve) => realSetTimeout(resolve, 40));
		assert.equal(
			requests.filter((r) => r.op === "auth.status").length,
			pollsBefore,
			"late auth.start resolution after unmount must never start pollAuthOperation",
		);
		assert.equal(
			requests.filter((r) => r.op === "auth.start").length,
			5,
			"exactly one auth.start per Sign in press across all five scenarios",
		);
	} finally {
		await run2.unmount();
	}
});
