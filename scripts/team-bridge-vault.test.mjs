import assert from "node:assert/strict";
import Module from "node:module";
import { beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { fastTestBundlePlugins } from "./test-bundle-plugins.mjs";

/*
 * RADIENT VAULT TEAM BRIDGE PILLS & COMPOSER SHARE PICKER (C4 Spec §5.2,
 * VAULT.md §10.1-10.2).
 *
 * Exercises the SHIPPED TypeScript modules (bundled with esbuild, matching
 * sibling team-bridge tests) over JSDOM and in-process transport stubs:
 *  - wire contracts (`teamBridgeVaultItemSchema`, `teamBridgeMessageSchema`,
 *    `desktopRequestSchema`, `desktopEndpoint`, closed response stripping);
 *  - `DesktopVaultApi` metadata-only client & `TeamBridgeApi.send` vault_items;
 *  - `VaultCredentialPill` (all 7 states — 6 §10.2 states plus `paused` —
 *    + unknown fallback + deep links + window-focus refresh + zero polling
 *    timers + zero plaintext leakage);
 *  - `TeamBridgeMessageList` & `TeamBridgeThreadPaneView` rendering;
 *  - `TeamBridgeComposer` & `TeamBridgeThreadPaneView` Vault share picker,
 *    ineligible/signed-out notice, removable chips, and empty-body send.
 */

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
dom.window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async () => ({}),
	},
};
for (const name of [
	"HTMLElement",
	"Element",
	"Node",
	"NodeFilter",
	"MutationObserver",
	"DocumentFragment",
	"CustomEvent",
	"Event",
	"HTMLInputElement",
	"HTMLButtonElement",
	"HTMLTextAreaElement",
	"MouseEvent",
	"PointerEvent",
	"KeyboardEvent",
	"FocusEvent",
	"FileReader",
]) {
	if (dom.window[name]) globalThis[name] = dom.window[name];
}
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
dom.window.HTMLCanvasElement.prototype.getContext = () => null;
globalThis.getComputedStyle = dom.window.getComputedStyle;
globalThis.requestAnimationFrame = (callback) =>
	setTimeout(() => callback(0), 0);
globalThis.cancelAnimationFrame = clearTimeout;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");

const bundle = await build({
	stdin: {
		contents: `
export {
	VAULT_ID_RE,
	VAULT_ITEM_ID_RE,
	teamBridgeVaultItemSchema,
	teamBridgeVaultItemRefSchema,
	teamBridgeMessageSchema,
	vaultPaymentCardSchema,
	vaultFreezeCardResultSchema,
	vaultItemStatusSchema,
	desktopVaultSummarySchema,
	desktopVaultOrgStatusSchema,
	desktopVaultStatusSchema,
	desktopVaultListSchema,
	desktopVaultItemSummarySchema,
	desktopVaultItemListSchema,
} from './src/shared/team-bridge-contract';
export {
	desktopRequestSchema,
	desktopEndpoint,
	desktopRequestDeadlineDetail,
} from './src/shared/desktop-contract';
export { DesktopControlError } from './src/renderer/src/shared/api/local-operator/desktop-api';
export {
	DesktopVaultApi,
	RADIENT_VAULT_CONSOLE_URL,
	RADIENT_VAULT_CARDS_CONSOLE_URL,
	vaultConsoleUrl,
	vaultItemConsoleUrl,
	vaultCardConsoleUrl,
} from './src/renderer/src/shared/api/local-operator/vault-api';
export { TeamBridgeApi } from './src/renderer/src/shared/api/local-operator/team-bridge-api';
export {
	VaultCredentialPill,
	TeamBridgeVaultPills,
	TeamBridgeVaultSharePicker,
	TeamBridgeVaultStrip,
	useTeamBridgeVaultItems,
	classifyVaultOrgStatus,
	classifyVaultPickerError,
	cleanOptionalVaultName,
	formatMinorCurrency,
	formatPaymentCardBrand,
	formatPaymentCardDisplayName,
	formatPaymentCardMaskedLast4,
	formatPaymentCardSpend,
	formatVaultItemDisplayName,
	formatVaultShortItemId,
	resolveVaultPillStatus,
	resolveVaultPillError,
	formatVaultExpiry,
} from './src/renderer/src/features/team-bridge/vault';
export { TeamBridgeMessageList } from './src/renderer/src/features/team-bridge/team-bridge-message-list';
export { TeamBridgeComposer } from './src/renderer/src/features/team-bridge/team-bridge-composer';
export { TeamBridgeThreadPaneView } from './src/renderer/src/features/team-bridge/team-bridge-thread-pane';
export { setLocale } from './src/i18n';
`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "cjs",
	packages: "external",
	plugins: fastTestBundlePlugins(),
	write: false,
	define: { "import.meta.env": "__viteEnv" },
	banner: { js: "const __viteEnv = {};" },
	tsconfig: "tsconfig.app.json",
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
});

const compiledPath = `${process.cwd()}/scripts/team-bridge-vault-runtime.cjs`;
const compiled = new Module(compiledPath);
compiled.filename = compiledPath;
compiled.paths = Module._nodeModulePaths(process.cwd());
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const m = compiled.exports;
m.setLocale("en");

const VAULT_A = "vlt_0123456789abcdef01234567";
const VAULT_B = "vlt_fedcba9876543210fedcba98";
const ITEM_1 = "vit_0123456789abcdef01234567";
const ITEM_2 = "vit_abcdef0123456789abcdef01";
const TENANT_ID = "00000000-0000-4000-8000-000000000001";
const ACCOUNT_ID = "acc_alice_1";
const CONV_ID = "bcv_0123456789abcdef01234567";
const FIXED_NOW = Date.parse("2026-12-01T12:00:00Z");

const TEAM_PLAN_RE = /requires a Team plan/i;
const FREE_TRIALS_RE = /including free trials/i;
const OLD_PAID_TEAM_RE = /paid Team plan/i;
const OLD_TRIALS_EXCLUDED_RE = /trials excluded/i;
const LOCAL_SECRET_RE = /local secret tool/i;
const SIGN_IN_RE = /Sign in to Radient/i;
const SELECT_ORG_RE = /Select an organization/i;
const DISABLED_ORG_RE = /isn't enabled for this organization/i;
const PAUSED_PILL_RE = /Team trial has ended/i;
const FROZEN_NOTICE_RE = /vaults are frozen/i;
const EMPTY_VAULTS_RE = /No shared vaults available yet\./i;
const MANUAL_VAULT_RE = /manual vault/i;
const REQUEST_ACCESS_HINT_RE = /Open in Console to request access/i;
const OLD_VAULT_OWNER_ACCESS_RE = /Ask a vault owner/i;
const ADDED_BADGE_RE = /\bAdded\b/;
const STAGED_BADGE_RE = /\bStaged\b/;

const baseMessage = (extra = {}) => ({
	id: "bcmsg_1",
	conversation_id: CONV_ID,
	seq: 1,
	sender: {
		account_id: ACCOUNT_ID,
		kind: "human",
		display_label: "Alice",
	},
	body: "",
	origin: "human",
	created_at: "2026-12-01T11:55:00Z",
	...extra,
});

async function flushMicrotasks(turns = 6) {
	for (let i = 0; i < turns; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

async function mount(element) {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(element);
	});
	await flushMicrotasks();
	return {
		host,
		rerender: async (next) => {
			await act(async () => {
				root.render(next);
			});
			await flushMicrotasks();
		},
		unmount: async () => {
			await act(async () => {
				root.unmount();
			});
			host.remove();
		},
	};
}

let desktopCalls = [];
let openedUrls = [];

beforeEach(() => {
	m.setLocale("en");
	desktopCalls = [];
	openedUrls = [];
	document.body.innerHTML = "";
	dom.window.api = {
		openExternal: async (url) => {
			openedUrls.push(url);
		},
		desktop: {
			request: async (req) => {
				desktopCalls.push(req);
				if (req.op === "capabilities") {
					return {
						status: 200,
						body: {
							result: {
								desktop_contract: 1,
								desktop_available: true,
								desktop_auth: "bearer",
								features: { team_bridge_conversation_owner_guard: 1 },
							},
						},
					};
				}
				return { status: 200, body: { result: {} } };
			},
		},
	};
});

/* ----------------------------------------------------------- CONTRACTS */

test("teamBridgeVaultItemSchema validates strict vlt_/vit_ envelope and rejects malformed ids", () => {
	const ok = m.teamBridgeVaultItemSchema.parse({
		kind: "vault_item",
		vault_id: VAULT_A,
		item_id: ITEM_1,
	});
	assert.deepEqual(ok, {
		kind: "vault_item",
		vault_id: VAULT_A,
		item_id: ITEM_1,
	});

	for (const bad of [
		{ kind: "other", vault_id: VAULT_A, item_id: ITEM_1 },
		{ kind: "vault_item", vault_id: "vlt_short", item_id: ITEM_1 },
		{ kind: "vault_item", vault_id: VAULT_A.toUpperCase(), item_id: ITEM_1 },
		{
			kind: "vault_item",
			vault_id: VAULT_A,
			item_id: "vit_zzzzzzzzzzzzzzzzzzzzzzzz",
		},
		{ kind: "vault_item", vault_id: `${VAULT_A}/../x`, item_id: ITEM_1 },
	]) {
		assert.equal(m.teamBridgeVaultItemSchema.safeParse(bad).success, false);
	}
});

test("teamBridgeMessageSchema parses vault_items and catches malformed values without dropping the message", () => {
	const valid = m.teamBridgeMessageSchema.parse(
		baseMessage({
			vault_items: [{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_1 }],
		}),
	);
	assert.equal(valid.vault_items?.length, 1);
	assert.equal(valid.vault_items?.[0]?.item_id, ITEM_1);

	const malformed = m.teamBridgeMessageSchema.parse(
		baseMessage({
			body: "Keep me",
			vault_items: [{ kind: "vault_item", vault_id: "bad", item_id: "bad" }],
		}),
	);
	assert.equal(malformed.body, "Keep me");
	assert.equal(malformed.vault_items, undefined);

	const tooMany = Array.from({ length: 11 }, (_, idx) => ({
		kind: "vault_item",
		vault_id: VAULT_A,
		item_id: `vit_${String(idx).padStart(24, "0")}`,
	}));
	const capped = m.teamBridgeMessageSchema.parse(
		baseMessage({ body: "Still intact", vault_items: tooMany }),
	);
	assert.equal(capped.body, "Still intact");
	assert.equal(capped.vault_items, undefined);

	// Inbound duplicate (vault_id, item_id) pairs are rejected symmetrically with
	// outbound send validation, catching to undefined without dropping the message.
	const duplicateInbound = m.teamBridgeMessageSchema.parse(
		baseMessage({
			body: "Keep body despite dupes",
			vault_items: [
				{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_1 },
				{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_1 },
			],
		}),
	);
	assert.equal(duplicateInbound.body, "Keep body despite dupes");
	assert.equal(duplicateInbound.vault_items, undefined);
});

test("desktopRequestSchema and desktopEndpoint wire the four metadata-only vault routes and empty-body vault_items send", () => {
	const orgStatusReq = m.desktopRequestSchema.parse({
		op: "vault.status",
		tenant_id: TENANT_ID,
	});
	assert.deepEqual(m.desktopEndpoint(orgStatusReq), {
		path: `/v1/desktop/vault/status?tenant_id=${encodeURIComponent(TENANT_ID)}`,
		method: "GET",
	});

	const statusReq = m.desktopRequestSchema.parse({
		op: "vault.item.status",
		vault_id: VAULT_A,
		item_id: ITEM_1,
	});
	assert.deepEqual(m.desktopEndpoint(statusReq), {
		path: `/v1/desktop/vault/items/${VAULT_A}/${ITEM_1}/status`,
		method: "GET",
	});

	const vaultsReq = m.desktopRequestSchema.parse({
		op: "vault.vaults.list",
		tenant_id: TENANT_ID,
	});
	assert.deepEqual(m.desktopEndpoint(vaultsReq), {
		path: `/v1/desktop/vault/vaults?tenant_id=${encodeURIComponent(TENANT_ID)}`,
		method: "GET",
	});

	const itemsReq = m.desktopRequestSchema.parse({
		op: "vault.vault.items",
		vault_id: VAULT_A,
	});
	assert.deepEqual(m.desktopEndpoint(itemsReq), {
		path: `/v1/desktop/vault/vaults/${VAULT_A}/items`,
		method: "GET",
	});

	// Empty body IS valid when vault_items is present
	const sendReq = m.desktopRequestSchema.parse({
		op: "team_bridge.messages.send",
		conversation_id: CONV_ID,
		tenant_id: TENANT_ID,
		expected_account_id: ACCOUNT_ID,
		client_ref: "ref_vault_1",
		body: "",
		vault_items: [{ vault_id: VAULT_A, item_id: ITEM_1 }],
	});
	const sendEndpoint = m.desktopEndpoint(sendReq);
	assert.equal(sendEndpoint.method, "POST");
	assert.deepEqual(sendEndpoint.body.vault_items, [
		{ vault_id: VAULT_A, item_id: ITEM_1 },
	]);

	// Non-vault send omits vault_items (byte-identical for older hubs)
	const plainReq = m.desktopRequestSchema.parse({
		op: "team_bridge.messages.send",
		conversation_id: CONV_ID,
		tenant_id: TENANT_ID,
		expected_account_id: ACCOUNT_ID,
		client_ref: "ref_plain_1",
		body: "Hello",
	});
	assert.equal("vault_items" in m.desktopEndpoint(plainReq).body, false);

	// Duplicate vault_items rejected
	const dup = m.desktopRequestSchema.safeParse({
		op: "team_bridge.messages.send",
		conversation_id: CONV_ID,
		tenant_id: TENANT_ID,
		expected_account_id: ACCOUNT_ID,
		client_ref: "ref_vault_dup",
		body: "",
		vault_items: [
			{ vault_id: VAULT_A, item_id: ITEM_1 },
			{ vault_id: VAULT_A, item_id: ITEM_1 },
		],
	});
	assert.equal(dup.success, false);

	// Empty body with NO vault_items/files/attachments still rejected
	const empty = m.desktopRequestSchema.safeParse({
		op: "team_bridge.messages.send",
		conversation_id: CONV_ID,
		tenant_id: TENANT_ID,
		expected_account_id: ACCOUNT_ID,
		client_ref: "ref_empty",
		body: "   ",
	});
	assert.equal(empty.success, false);
});

test("DesktopVaultApi strips unexpected secret fields and TeamBridgeApi.send forwards vault_items", async () => {
	dom.window.api.desktop.request = async (req) => {
		desktopCalls.push(req);
		if (req.op === "vault.status") {
			return {
				status: 200,
				body: {
					result: {
						api_version: "radient-vault-api-v1",
						organizations: [
							{
								tenant_id: TENANT_ID,
								my_role: "owner",
								eligible: true,
								tenant_state: "enabled",
								secret_leak: "STRIP_ME",
							},
						],
						value: "STRIP_TOP_LEVEL",
					},
				},
			};
		}
		if (req.op === "vault.item.status") {
			return {
				status: 200,
				body: {
					result: {
						state: "available",
						name: "Staging API key",
						kind: "api_key",
						expires_at: null,
						value: "SECRET_SHOULD_BE_STRIPPED",
						username: "USERNAME_SHOULD_BE_STRIPPED",
					},
				},
			};
		}
		if (req.op === "capabilities") {
			return {
				status: 200,
				body: {
					result: {
						desktop_contract: 1,
						desktop_available: true,
						desktop_auth: "bearer",
						features: { team_bridge_conversation_owner_guard: 1 },
					},
				},
			};
		}
		return { status: 200, body: { result: { id: "bcmsg_sent" } } };
	};

	const orgStatus = await m.DesktopVaultApi.status(TENANT_ID);
	assert.equal(orgStatus.organizations?.[0]?.tenant_state, "enabled");
	assert.equal("value" in orgStatus, false);
	assert.equal("secret_leak" in (orgStatus.organizations?.[0] ?? {}), false);

	const status = await m.DesktopVaultApi.itemStatus(VAULT_A, ITEM_1);
	assert.equal(status.state, "available");
	assert.equal(status.name, "Staging API key");
	assert.equal("value" in status, false);
	assert.equal("username" in status, false);

	await m.TeamBridgeApi.send(CONV_ID, {
		clientRef: "ref_send_1",
		body: "",
		expectedAccountId: ACCOUNT_ID,
		tenantId: TENANT_ID,
		vaultItems: [{ vault_id: VAULT_A, item_id: ITEM_1 }],
	});
	const sendCall = desktopCalls.find(
		(call) => call.op === "team_bridge.messages.send",
	);
	assert.ok(sendCall);
	assert.deepEqual(sendCall.vault_items, [
		{ vault_id: VAULT_A, item_id: ITEM_1 },
	]);
});

/* -------------------------------------------------- VAULT CREDENTIAL PILL */

const paint = () =>
	act(async () => {
		await new Promise(requestAnimationFrame);
	});

async function focusDetails(button, beforePaint) {
	act(() => button.focus());
	beforePaint?.();
	await paint();
	const description = document.getElementById(
		button.getAttribute("aria-describedby"),
	);
	assert.equal(description?.getAttribute("role"), "tooltip");
	return description.textContent;
}

test("Tab onto an offscreen Vault pill keeps its details through focus scroll only", async (t) => {
	const name = "Staging deploy token for the continuous integration runner";
	const view = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_1,
			now: () => FIXED_NOW,
			fetchStatus: async () => ({
				state: "available",
				name,
				kind: "token",
				expires_at: "2026-12-01T15:00:00Z",
			}),
		}),
	);
	t.after(view.unmount);
	const button = view.host.querySelector("button");
	// JSDOM has no layout or Tab default action. Replay Chromium's order:
	// focus, then the scroll of the ancestor revealing the button, then paint.
	const scroll = () =>
		act(() => {
			view.host.dispatchEvent(new Event("scroll"));
		});
	const details = await focusDetails(button, scroll);
	assert.equal(document.activeElement, button);
	assert.ok(details.includes(name));
	assert.ok(details.includes("Token · Expires in 3 hours"));
	scroll();
	await paint();
	assert.equal(button.hasAttribute("aria-describedby"), false);
	assert.equal(document.querySelector('[role="tooltip"]'), null);

	// A dismissal before the frame must not let a deferred open escape.
	for (const dismiss of [
		() => button.blur(),
		() =>
			button.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			),
		() => button.click(),
	]) {
		act(() => {
			button.blur();
			button.focus();
			dismiss();
		});
		await paint();
		assert.equal(document.querySelector('[role="tooltip"]'), null);
	}
});

test("VaultCredentialPill renders all 7 states (6 VAULT.md §10.2 states plus paused), external deep links, and strips secrets", async () => {
	const deepLink = `https://console.radienthq.com/dashboard/vaults/${VAULT_A}/items/${ITEM_1}`;

	// 1a. available (expiring)
	{
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				now: () => FIXED_NOW,
				fetchStatus: async () =>
					m.vaultItemStatusSchema.parse({
						state: "available",
						name: "Prod Deploy Token",
						kind: "token",
						expires_at: "2026-12-01T15:00:00Z",
						value: "DO_NOT_LEAK_PLAINTEXT",
					}),
			}),
		);
		const btn = view.host.querySelector("button[data-vault-pill='available']");
		assert.ok(btn, "available pill should render as clickable button");
		assert.equal(
			btn.getAttribute("aria-label"),
			"Prod Deploy Token — Open in Console to reveal",
			"the accessible name includes the full label and Console action",
		);
		assert.ok(
			btn.className.includes("hover:bg-surface"),
			"sunken pill hovers to bg-surface across all themes",
		);
		assert.equal(btn.className.includes("hover:bg-row-hover"), false);
		assert.equal(btn.textContent, "Prod Deploy Token");
		assert.equal(btn.hasAttribute("title"), false);
		const text = await focusDetails(btn);
		assert.ok(text.includes("Prod Deploy Token"));
		assert.ok(text.includes("Token"));
		assert.ok(text.includes("Expires in 3 hours"));
		assert.equal(
			document.body.innerHTML.includes("DO_NOT_LEAK_PLAINTEXT"),
			false,
		);
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [deepLink]);
		await view.unmount();
	}

	// 1b. available (does not expire)
	{
		openedUrls = [];
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				now: () => FIXED_NOW,
				fetchStatus: async () => ({
					state: "available",
					name: "AWS Root Login",
					kind: "login",
					expires_at: null,
				}),
			}),
		);
		const btn = view.host.querySelector("button[data-vault-pill='available']");
		assert.ok(btn);
		assert.equal(btn.textContent, "AWS Root Login");
		const text = await focusDetails(btn);
		assert.ok(text.includes("AWS Root Login"));
		assert.ok(text.includes("Login"));
		assert.ok(text.includes("Does not expire"));
		await view.unmount();
	}

	// 2. no_access -> clickable hint invites reader to open Console to request access
	{
		openedUrls = [];
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				fetchStatus: async () => ({ state: "no_access" }),
			}),
		);
		const btn = view.host.querySelector("button[data-vault-pill='no_access']");
		assert.ok(btn, "no_access pill should be clickable");
		assert.ok(
			(btn.textContent ?? "").includes("You don't have access to this item"),
		);
		const details = await focusDetails(btn);
		assert.match(details, REQUEST_ACCESS_HINT_RE);
		assert.doesNotMatch(details, OLD_VAULT_OWNER_ACCESS_RE);
		for (const span of btn.querySelectorAll("bdi")) {
			assert.equal(
				span.className.includes("truncate"),
				false,
				"no_access status sentences must wrap, never truncate",
			);
		}
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [deepLink]);
		await view.unmount();
	}

	// 3. expired -> "<name> has expired", opens Console item deep link, wraps without truncating
	{
		openedUrls = [];
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				fetchStatus: async () => ({
					state: "expired",
					name: "Staging DB password",
				}),
			}),
		);
		const btn = view.host.querySelector("button[data-vault-pill='expired']");
		assert.ok(btn, "expired pill should open Console deep link");
		assert.ok(
			(btn.textContent ?? "").includes("Staging DB password has expired"),
		);
		assert.equal(
			btn.querySelector("bdi").className.includes("truncate"),
			false,
		);
		assert.ok(btn.querySelector("bdi").className.includes("whitespace-normal"));
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [deepLink]);
		await view.unmount();
	}

	// 4a. paused (trial ended via 403 team_trial_ended or status.state === "paused")
	//     stays interactive and deep-links to Console instead of dead not_found
	for (const fetchStatus of [
		async () => {
			throw new m.DesktopControlError(
				403,
				"Team trial ended",
				undefined,
				"team_trial_ended",
			);
		},
		async () => ({ state: "paused" }),
	]) {
		openedUrls = [];
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				fetchStatus,
			}),
		);
		const btn = view.host.querySelector("button[data-vault-pill='paused']");
		assert.ok(btn, "trial-paused pill should stay interactive");
		assert.match(btn.textContent ?? "", PAUSED_PILL_RE);
		assert.equal(await focusDetails(btn), "Open in Console");
		for (const span of btn.querySelectorAll("bdi")) {
			assert.equal(span.className.includes("truncate"), false);
		}
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [m.RADIENT_VAULT_CONSOLE_URL]);
		await view.unmount();
	}

	// Direct model checks for resolveVaultPillError / resolveVaultPillStatus on trial-paused
	assert.deepEqual(
		m.resolveVaultPillError(
			VAULT_A,
			ITEM_1,
			new m.DesktopControlError(
				403,
				"Team trial ended",
				undefined,
				"team_trial_ended",
			),
		),
		{ state: "paused", interactive: true, href: m.RADIENT_VAULT_CONSOLE_URL },
	);
	assert.deepEqual(
		m.resolveVaultPillStatus(VAULT_A, ITEM_1, { state: "paused" }),
		{ state: "paused", interactive: true, href: m.RADIENT_VAULT_CONSOLE_URL },
	);

	// 4b. frozen -> opens Console, wraps without truncating
	{
		openedUrls = [];
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				fetchStatus: async () => ({ state: "frozen" }),
			}),
		);
		const btn = view.host.querySelector("button[data-vault-pill='frozen']");
		assert.ok(btn, "frozen pill should be clickable");
		assert.ok(
			(btn.textContent ?? "").includes("Your organization's vaults are frozen"),
		);
		for (const span of btn.querySelectorAll("bdi")) {
			assert.equal(span.className.includes("truncate"), false);
		}
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [deepLink]);
		await view.unmount();
	}

	// 5. not_found & unknown fallback -> non-interactive, wraps without truncating
	for (const state of ["not_found", "some_unrecognized_future_state"]) {
		openedUrls = [];
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				fetchStatus: async () => ({ state }),
			}),
		);
		assert.equal(view.host.querySelector("button"), null);
		const div = view.host.querySelector("output[data-vault-pill='not_found']");
		assert.ok(div);
		assert.ok(
			(div.textContent ?? "").includes("This item is no longer available"),
		);
		assert.equal(
			div.querySelector("span").className.includes("truncate"),
			false,
		);
		assert.deepEqual(openedUrls, []);
		await view.unmount();
	}

	// 6. 403 conversation_vaults_disabled -> distinct non-interactive message, wraps
	{
		openedUrls = [];
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				fetchStatus: async () => {
					throw new m.DesktopControlError(
						403,
						"Conversation vaults disabled",
						undefined,
						"conversation_vaults_disabled",
					);
				},
			}),
		);
		assert.equal(view.host.querySelector("button"), null);
		const div = view.host.querySelector(
			"output[data-vault-pill='conversation_vaults_disabled']",
		);
		assert.ok(div);
		assert.ok(
			(div.textContent ?? "").includes(
				"Credential sharing in conversations isn't available yet",
			),
		);
		assert.equal(
			div.querySelector("span").className.includes("truncate"),
			false,
		);
		await view.unmount();
	}

	// 7. TeamBridgeVaultPills defensively deduplicates duplicate (vault_id, item_id) props
	{
		const view = await mount(
			React.createElement(m.TeamBridgeVaultPills, {
				items: [
					{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_1 },
					{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_1 },
					{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_2 },
				],
				fetchStatus: async (_v, itemId) => ({
					state: "available",
					name: itemId === ITEM_1 ? "First Key" : "Second Key",
					kind: "api_key",
					expires_at: null,
				}),
			}),
		);
		assert.equal(
			view.host.querySelectorAll("[data-vault-pill='available']").length,
			2,
			"duplicate vault_items must render only once",
		);
		await view.unmount();
	}
});

test("VaultCredentialPill fetches on render and window focus with ZERO polling timers", async () => {
	const originalSetInterval = globalThis.setInterval;
	let intervalCalls = 0;
	globalThis.setInterval = (...args) => {
		intervalCalls += 1;
		return originalSetInterval(...args);
	};

	let callCount = 0;
	try {
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				fetchStatus: async () => {
					callCount += 1;
					return callCount === 1
						? { state: "available", name: "Deploy Key", kind: "api_key" }
						: { state: "no_access" };
				},
			}),
		);
		assert.equal(intervalCalls, 0, "must never schedule a polling interval");
		assert.equal(callCount, 1);
		assert.ok(view.host.querySelector("[data-vault-pill='available']"));

		// Window focus triggers fresh status read (revocation reflected immediately)
		await act(async () => {
			window.dispatchEvent(new window.Event("focus"));
		});
		await flushMicrotasks();
		assert.equal(callCount, 2);
		assert.equal(intervalCalls, 0);
		assert.ok(view.host.querySelector("[data-vault-pill='no_access']"));

		await view.unmount();
	} finally {
		globalThis.setInterval = originalSetInterval;
	}
});

test("Vault details expire on disclosure and never survive a viewer change or late reply", async () => {
	let clock = FIXED_NOW;
	const now = () => clock;
	const reads = [];
	const fetchStatus = () => new Promise((resolve) => reads.push(resolve));
	const render = (accountId) =>
		React.createElement(m.VaultCredentialPill, {
			accountId,
			vaultId: VAULT_A,
			itemId: ITEM_1,
			now,
			fetchStatus,
		});
	const view = await mount(render(ACCOUNT_ID));
	const available = {
		state: "available",
		name: "Staging key",
		kind: "api_key",
		expires_at: "2026-12-01T12:01:00Z",
	};
	await act(async () => reads[0](available));
	clock += 60_000;
	const first = view.host.querySelector("button");
	assert.equal(await focusDetails(first), "Open in Console");
	assert.equal(first.dataset.vaultPill, "expired");
	assert.equal(first.textContent, "Staging key has expired");
	assert.equal(reads.length, 1, "disclosure reads only the local clock");
	await act(async () => {
		window.dispatchEvent(new Event("focus"));
	});
	await act(async () => reads[1]({ ...available, expires_at: null }));
	assert.ok(
		document.querySelector('[role="tooltip"]').textContent.includes("API key"),
	);
	await act(async () => {
		window.dispatchEvent(new Event("focus"));
	});
	await view.rerender(render("acc_second"));
	assert.ok(view.host.querySelector('[data-vault-pill="loading"]'));
	assert.equal(document.querySelector('[role="tooltip"]'), null);
	assert.equal(document.body.innerHTML.includes(available.name), false);
	await act(async () =>
		reads[3]({ state: "no_access", name: "Private label", kind: "api_key" }),
	);
	await act(async () => reads[2](available));
	assert.match(
		await focusDetails(view.host.querySelector("button")),
		REQUEST_ACCESS_HINT_RE,
	);
	for (const value of ["Private label", available.name, "API key"]) {
		assert.equal(document.body.innerHTML.includes(value), false);
	}
	assert.equal(reads.length, 4);
	await view.unmount();
});

/* ---------------------------------- MESSAGE LIST & THREAD PANE RENDERING */

test("TeamBridgeMessageList and TeamBridgeThreadPaneView render VaultCredentialPill when vault_items present", async () => {
	dom.window.api.desktop.request = async (req) => {
		desktopCalls.push(req);
		if (req.op === "vault.item.status") {
			return {
				status: 200,
				body: {
					result: {
						state: "available",
						name: "Shared Redis Token",
						kind: "token",
						expires_at: null,
					},
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const msgWithPill = baseMessage({
		id: "bcmsg_pill",
		body: "",
		vault_items: [{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_1 }],
	});
	const plainMsg = baseMessage({
		id: "bcmsg_plain",
		seq: 2,
		body: `vault_item ${VAULT_A} ${ITEM_2} https://untrusted.invalid/vaults/${VAULT_A}/items/${ITEM_2}`,
	});

	// Timeline list
	const listView = await mount(
		React.createElement(m.TeamBridgeMessageList, {
			messages: [msgWithPill, plainMsg],
			labelFor: () => "Alice",
			accountId: ACCOUNT_ID,
			tenantId: TENANT_ID,
		}),
	);
	assert.equal(
		listView.host.querySelectorAll("[data-vault-pill='available']").length,
		1,
	);
	assert.ok((listView.host.textContent ?? "").includes("Shared Redis Token"));
	// Plain message carries no vault pills wrapper
	const plainLi = listView.host.querySelector(
		"li[data-message-id='bcmsg_plain']",
	);
	assert.ok(plainLi);
	assert.equal(plainLi.querySelector("[data-vault-pills]"), null);
	const reads = () =>
		desktopCalls.filter((req) => req.op === "vault.item.status");
	assert.deepEqual(
		reads().map((req) => req.item_id),
		[ITEM_1],
	);
	const renderList = (override) =>
		React.createElement(m.TeamBridgeMessageList, {
			messages: [msgWithPill, plainMsg],
			labelFor: () => "Alice",
			accountId: ACCOUNT_ID,
			tenantId: TENANT_ID,
			...override,
		});
	await listView.rerender(renderList({ tenantId: "another-team" }));
	assert.equal(
		reads().length,
		2,
		"changing teams reauthorizes an otherwise identical ref",
	);
	for (const target of [
		{ external: true },
		{ tenantId: undefined },
		{ accountId: undefined },
	]) {
		await listView.rerender(renderList(target));
		assert.equal(listView.host.querySelector("[data-vault-pills]"), null);
		assert.equal(
			reads().length,
			2,
			"external or unscoped rows cannot look up metadata",
		);
	}
	await listView.unmount();

	// Thread pane (renders pill on both root and reply)
	const replyWithPill = baseMessage({
		id: "bcmsg_reply_pill",
		seq: 3,
		thread_root_id: "bcmsg_pill",
		body: "",
		vault_items: [{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_2 }],
	});
	const renderThread = (external) =>
		React.createElement(m.TeamBridgeThreadPaneView, {
			external,
			root: msgWithPill,
			replies: [replyWithPill],
			state: "ready",
			labelFor: () => "Alice",
			onClose: () => {},
			onRetry: () => {},
			onSend: async () => {},
			tenantId: TENANT_ID,
			conversationId: CONV_ID,
			accountId: ACCOUNT_ID,
		});
	const threadView = await mount(renderThread(false));
	assert.equal(
		threadView.host.querySelectorAll("[data-vault-pill='available']").length,
		2,
	);
	assert.equal(reads().length, 4);
	await threadView.rerender(renderThread(true));
	assert.equal(threadView.host.querySelector("[data-vault-pills]"), null);
	assert.equal(reads().length, 4);
	await threadView.unmount();
});

/* ------------------------------------------- COMPOSER PICKER & EMPTY SEND */

test("TeamBridgeComposer Vault share picker stages removable chips and allows empty-body send", async () => {
	const sent = [];
	const vaultContext = {
		tenantId: TENANT_ID,
		accountId: ACCOUNT_ID,
		listVaults: async () => ({
			vaults: [
				{
					id: VAULT_A,
					scope: "manual",
					name: "Production",
					tenant_id: TENANT_ID,
					state: "active",
					item_count: 2,
				},
				{
					id: VAULT_B,
					scope: "conversation",
					name: "Hidden conv vault",
					tenant_id: TENANT_ID,
					state: "active",
					item_count: 1,
				},
			],
		}),
		listItems: async () => ({
			items: [
				{
					id: ITEM_1,
					vault_id: VAULT_A,
					name: "Stripe Live Key",
					kind: "api_key",
					expires_at: null,
					availability: "available",
				},
				{
					id: ITEM_2,
					vault_id: VAULT_A,
					name: "Old Expired Key",
					kind: "token",
					expires_at: "2020-01-01T00:00:00Z",
					availability: "expired",
				},
			],
		}),
		openExternal: (url) => {
			openedUrls.push(url);
		},
	};

	const view = await mount(
		React.createElement(m.TeamBridgeComposer, {
			conversationId: `vault-picker-test-${Date.now()}`,
			placeholder: "Message #general",
			vaultContext,
			onSendMessage: async (content, attachments, _files, vaultItems) => {
				sent.push({ content, attachments, vaultItems });
				return true;
			},
		}),
	);

	const sendButton = () => view.host.querySelector("button[aria-label='Send']");
	assert.equal(sendButton().disabled, true, "empty composer disables Send");

	// Open "Share from Vault" popover
	const trigger = view.host.querySelector("button[data-vault-share-trigger]");
	assert.ok(trigger);
	await act(async () => {
		trigger.click();
	});
	await flushMicrotasks();

	// Lists manual vaults only (filters out conversation scope) + Add in Console link
	const vaultBtn = document.body.querySelector(
		`button[data-vault-picker-vault='${VAULT_A}']`,
	);
	assert.ok(vaultBtn, "manual vault should be listed");
	assert.equal(
		document.body.querySelector(`button[data-vault-picker-vault='${VAULT_B}']`),
		null,
		"conversation vault must not appear in manual vault picker",
	);

	const addConsoleBtn = document.body.querySelector(
		"button[data-vault-picker-add-console]",
	);
	assert.ok(addConsoleBtn);
	await act(async () => {
		addConsoleBtn.click();
	});
	assert.deepEqual(openedUrls, [m.RADIENT_VAULT_CONSOLE_URL]);

	// Drill into vault items
	await act(async () => {
		vaultBtn.click();
	});
	await flushMicrotasks();

	// With a vault selected, "Add new item in Console" deep-links into that vault
	const addInSelectedVaultBtn = document.body.querySelector(
		"button[data-vault-picker-add-console]",
	);
	assert.ok(addInSelectedVaultBtn);
	await act(async () => {
		addInSelectedVaultBtn.click();
	});
	assert.deepEqual(openedUrls, [
		m.RADIENT_VAULT_CONSOLE_URL,
		`${m.RADIENT_VAULT_CONSOLE_URL}/${VAULT_A}`,
	]);

	const expiredItemBtn = document.body.querySelector(
		`button[data-vault-picker-item='${ITEM_2}']`,
	);
	assert.ok(expiredItemBtn);
	assert.equal(expiredItemBtn.disabled, true, "expired item must be disabled");

	const activeItemBtn = document.body.querySelector(
		`button[data-vault-picker-item='${ITEM_1}']`,
	);
	assert.ok(activeItemBtn);
	assert.equal(activeItemBtn.disabled, false);

	// Select active item -> stages removable chip and enables Send with empty text body
	await act(async () => {
		activeItemBtn.click();
	});
	await flushMicrotasks();

	const chip = view.host.querySelector(`[data-vault-staged-chip='${ITEM_1}']`);
	assert.ok(chip, "staged chip should appear above composer");
	assert.ok((chip.textContent ?? "").includes("Stripe Live Key"));
	assert.equal(
		sendButton().disabled,
		false,
		"staging a vault item must enable Send with empty text body",
	);

	// Send empty-body message with staged vault_items
	await act(async () => {
		sendButton().click();
	});
	await flushMicrotasks();

	assert.equal(sent.length, 1);
	assert.equal(sent[0].content, "");
	assert.deepEqual(sent[0].vaultItems, [
		{ vault_id: VAULT_A, item_id: ITEM_1 },
	]);
	assert.equal(
		view.host.querySelector("[data-vault-staged-strip]"),
		null,
		"accepted send clears staged vault chips",
	);

	// Stage again and verify removing chip re-disables Send
	await act(async () => {
		trigger.click();
	});
	await flushMicrotasks();
	await act(async () => {
		document.body
			.querySelector(`button[data-vault-picker-vault='${VAULT_A}']`)
			.click();
	});
	await flushMicrotasks();
	await act(async () => {
		document.body
			.querySelector(`button[data-vault-picker-item='${ITEM_1}']`)
			.click();
	});
	await flushMicrotasks();
	assert.equal(sendButton().disabled, false);

	const removeBtn = view.host.querySelector(
		"button[aria-label='Remove vault item']",
	);
	assert.ok(removeBtn);
	await act(async () => {
		removeBtn.click();
	});
	await flushMicrotasks();
	assert.equal(view.host.querySelector("[data-vault-staged-strip]"), null);
	assert.equal(sendButton().disabled, true);

	await view.unmount();
});

test("Vault share picker renders distinct honest notices for signed-out, missing-workspace, plan-ineligible, disabled, frozen-owner, and active-empty orgs", async () => {
	// Case 1: signed out (!accountId) -> distinct signed_out notice (never claims paid Team plan)
	{
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();

		const notice = document.body.querySelector(
			"[data-vault-picker-notice='signed_out']",
		);
		assert.ok(notice);
		assert.equal(notice.getAttribute("role"), "alert");
		assert.match(notice.textContent ?? "", SIGN_IN_RE);
		assert.match(notice.textContent ?? "", LOCAL_SECRET_RE);
		assert.doesNotMatch(notice.textContent ?? "", TEAM_PLAN_RE);
		assert.doesNotMatch(notice.textContent ?? "", OLD_PAID_TEAM_RE);
		assert.equal(
			document.body.querySelector("[data-vault-picker-add-console]"),
			null,
		);
		await view.unmount();
	}

	// Case 2: signed in under "All organizations" (!tenantId) -> distinct no_workspace notice
	{
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					accountId: ACCOUNT_ID,
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();

		const notice = document.body.querySelector(
			"[data-vault-picker-notice='no_workspace']",
		);
		assert.ok(notice);
		assert.match(notice.textContent ?? "", SELECT_ORG_RE);
		assert.doesNotMatch(notice.textContent ?? "", TEAM_PLAN_RE);
		assert.doesNotMatch(notice.textContent ?? "", OLD_PAID_TEAM_RE);
		await view.unmount();
	}

	// Case 3: /status reports free/trial ineligible org even if /vaults would return 200 []
	{
		let vaultsListed = false;
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					getStatus: async () => ({
						api_version: "radient-vault-api-v1",
						organizations: [
							{
								tenant_id: TENANT_ID,
								my_role: "owner",
								eligible: false,
								tenant_state: "not_available",
								conversation_scope: "plan_required",
							},
						],
					}),
					listVaults: async () => {
						vaultsListed = true;
						return { vaults: [] };
					},
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();

		const notice = document.body.querySelector(
			"[data-vault-picker-notice='plan_required']",
		);
		assert.ok(notice);
		assert.equal(vaultsListed, false);
		assert.match(notice.textContent ?? "", TEAM_PLAN_RE);
		assert.match(notice.textContent ?? "", FREE_TRIALS_RE);
		assert.doesNotMatch(notice.textContent ?? "", OLD_PAID_TEAM_RE);
		assert.doesNotMatch(notice.textContent ?? "", OLD_TRIALS_EXCLUDED_RE);
		assert.match(notice.textContent ?? "", LOCAL_SECRET_RE);
		// Notice CTA inside floating Popover uses borderless tonal variant, never outline
		const cta = notice.querySelector("button");
		assert.ok(cta);
		assert.ok(cta.className.includes("bg-sunken"));
		assert.equal(cta.className.includes("border-control"), false);
		await view.unmount();
	}

	// Case 3b: /status reports paused (trial ended) even with conversation_scope disabled_not_available_yet
	// -> routes to plan_required (with Console CTA), never misclassified as disabled
	{
		assert.equal(
			m.classifyVaultOrgStatus(
				{
					organizations: [
						{
							tenant_id: TENANT_ID,
							eligible: false,
							tenant_state: "paused",
							conversation_scope: "disabled_not_available_yet",
						},
					],
				},
				TENANT_ID,
			),
			"plan_required",
		);
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					getStatus: async () => ({
						organizations: [
							{
								tenant_id: TENANT_ID,
								my_role: "owner",
								eligible: false,
								tenant_state: "paused",
								conversation_scope: "disabled_not_available_yet",
							},
						],
					}),
					listVaults: async () => ({ vaults: [] }),
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();

		const notice = document.body.querySelector(
			"[data-vault-picker-notice='plan_required']",
		);
		assert.ok(notice, "paused org should render plan_required notice");
		assert.match(notice.textContent ?? "", TEAM_PLAN_RE);
		assert.match(notice.textContent ?? "", FREE_TRIALS_RE);
		await view.unmount();
	}

	// Case 4: frozen org owner via /status (even when /vaults returns 200 { vaults: [] })
	{
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					getStatus: async () => ({
						organizations: [
							{
								tenant_id: TENANT_ID,
								my_role: "owner",
								eligible: false,
								tenant_state: "frozen",
							},
						],
					}),
					listVaults: async () => ({ vaults: [] }),
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();

		const notice = document.body.querySelector(
			"[data-vault-picker-notice='frozen']",
		);
		assert.ok(notice, "frozen org owner must see frozen notice");
		assert.match(notice.textContent ?? "", FROZEN_NOTICE_RE);
		assert.doesNotMatch(document.body.textContent ?? "", EMPTY_VAULTS_RE);
		assert.equal(
			document.body.querySelector("[data-vault-picker-add-console]"),
			null,
		);
		await view.unmount();
	}

	// Case 5: frozen org owner fallback when /status 404s on an older daemon and /vaults returns 200 frozen vaults
	{
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					getStatus: async () => {
						throw new m.DesktopControlError(404, "Not found");
					},
					listVaults: async () => ({
						vaults: [
							{
								id: VAULT_A,
								scope: "manual",
								name: "Production",
								tenant_id: TENANT_ID,
								state: "frozen",
								item_count: 3,
								my_role: "owner",
							},
						],
					}),
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();

		const notice = document.body.querySelector(
			"[data-vault-picker-notice='frozen']",
		);
		assert.ok(
			notice,
			"frozen org owner with 404 /status must still see frozen notice",
		);
		assert.doesNotMatch(document.body.textContent ?? "", EMPTY_VAULTS_RE);
		assert.equal(
			document.body.querySelector("[data-vault-picker-add-console]"),
			null,
		);
		await view.unmount();
	}

	// Case 6: Vault disabled (vault_disabled / vault_not_available) -> distinct disabled notice
	{
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					getStatus: async () => ({
						organizations: [
							{
								tenant_id: TENANT_ID,
								my_role: "member",
								eligible: false,
								tenant_state: "disabled",
							},
						],
					}),
					listVaults: async () => ({ vaults: [] }),
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();

		const notice = document.body.querySelector(
			"[data-vault-picker-notice='disabled']",
		);
		assert.ok(notice);
		assert.match(notice.textContent ?? "", DISABLED_ORG_RE);
		assert.doesNotMatch(notice.textContent ?? "", TEAM_PLAN_RE);
		assert.doesNotMatch(notice.textContent ?? "", OLD_PAID_TEAM_RE);
		await view.unmount();
	}

	// Case 7: Active eligible org with 0 manual vaults (even if conversation_scope is disabled_not_available_yet)
	// renders true empty_vaults state + "Add new item in Console" footer
	{
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					getStatus: async () => ({
						organizations: [
							{
								tenant_id: TENANT_ID,
								my_role: "owner",
								eligible: true,
								tenant_state: "enabled",
								conversation_scope: "disabled_not_available_yet",
							},
						],
					}),
					listVaults: async () => ({ vaults: [] }),
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();

		assert.match(document.body.textContent ?? "", EMPTY_VAULTS_RE);
		assert.doesNotMatch(
			document.body.textContent ?? "",
			MANUAL_VAULT_RE,
			"empty vaults copy must not leak internal 'manual vault' jargon",
		);
		const emptyAddBtn = document.body.querySelector(
			"[data-vault-picker-add-console]",
		);
		assert.ok(
			emptyAddBtn,
			"active eligible org empty state shows Add new item in Console footer",
		);
		openedUrls = [];
		await act(async () => {
			emptyAddBtn.click();
		});
		assert.deepEqual(
			openedUrls,
			[m.RADIENT_VAULT_CONSOLE_URL],
			"empty vaults footer opens top-level Console vaults index",
		);
		await view.unmount();
	}

	// Case 8: Footer gated when selectedVault !== null and listItems fails with vault_frozen
	{
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					listVaults: async () => ({
						vaults: [
							{
								id: VAULT_A,
								scope: "manual",
								name: "Production",
								tenant_id: TENANT_ID,
								state: "active",
								item_count: 1,
							},
						],
					}),
					listItems: async () => {
						throw new m.DesktopControlError(
							403,
							"Frozen",
							undefined,
							"vault_frozen",
						);
					},
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-vault='${VAULT_A}']`)
				.click();
		});
		await flushMicrotasks();

		assert.ok(
			document.body.querySelector("[data-vault-picker-notice='frozen']"),
		);
		assert.equal(
			document.body.querySelector("[data-vault-picker-add-console]"),
			null,
			"footer must not render beneath an items-step error notice",
		);
		await view.unmount();
	}
});

test("Vault share picker manages keyboard focus across step transitions, avoids focus-ring clipping, and aligns disabled hierarchy", async () => {
	const view = await mount(
		React.createElement(m.TeamBridgeVaultSharePicker, {
			context: {
				tenantId: TENANT_ID,
				accountId: ACCOUNT_ID,
				listVaults: async () => ({
					vaults: [
						{
							id: VAULT_A,
							scope: "manual",
							name: "Production",
							tenant_id: TENANT_ID,
							state: "active",
							item_count: 3,
						},
					],
				}),
				listItems: async () => ({
					items: [
						{
							id: ITEM_1,
							vault_id: VAULT_A,
							name: "Already Staged Key",
							kind: "api_key",
							expires_at: null,
							availability: "available",
						},
						{
							id: ITEM_2,
							vault_id: VAULT_A,
							name: "Expired Key",
							kind: "token",
							expires_at: "2020-01-01T00:00:00Z",
							availability: "expired",
						},
					],
				}),
			},
			isStaged: (vaultId, itemId) => vaultId === VAULT_A && itemId === ITEM_1,
			onSelectItem: () => {},
		}),
	);

	await act(async () => {
		view.host.querySelector("button[data-vault-share-trigger]").click();
	});
	await flushMicrotasks();

	const popover = document.body.querySelector("[data-vault-share-popover]");
	assert.ok(popover);
	assert.ok(popover.getAttribute("aria-labelledby"));

	const vaultList = popover.querySelector("ul");
	assert.ok(vaultList.className.includes("p-1"));
	assert.ok(vaultList.className.includes("-m-1"));

	const vaultBtn = popover.querySelector(
		`button[data-vault-picker-vault='${VAULT_A}']`,
	);
	assert.ok(vaultBtn);
	assert.ok(vaultBtn.className.includes("hover:bg-sunken"));
	assert.equal(vaultBtn.className.includes("hover:bg-row-hover"), false);
	assert.ok(vaultBtn.className.includes("focus-visible:-outline-offset-2!"));

	// Enter vault step -> focus moves deterministically to Back button inside popover (never BODY)
	await act(async () => {
		vaultBtn.focus();
		vaultBtn.click();
	});
	await flushMicrotasks();

	const backBtn = popover.querySelector("button[data-vault-picker-back]");
	assert.ok(backBtn);
	assert.equal(
		document.activeElement,
		backBtn,
		"entering items step must focus Back button inside popover",
	);
	assert.ok(popover.contains(document.activeElement));

	// Disabled hierarchy check: staged row stays readable (ink-muted / ink-dim)
	// and shows the plain "Added" status badge (never git "Staged" jargon);
	// expired row aligns title, subtitle, and icon onto text-ink-disabled.
	const stagedBtn = popover.querySelector(
		`button[data-vault-picker-item='${ITEM_1}']`,
	);
	assert.ok(stagedBtn);
	assert.equal(stagedBtn.disabled, true);
	assert.ok(stagedBtn.className.includes("text-ink-muted"));
	assert.equal(stagedBtn.className.includes("text-ink-disabled"), false);
	const stagedMeta = stagedBtn.querySelector("span > span");
	assert.ok(stagedMeta.className.includes("text-ink-dim"));
	const stagedBadge = stagedBtn.lastElementChild;
	assert.ok(stagedBadge);
	assert.match(stagedBadge.textContent ?? "", ADDED_BADGE_RE);
	assert.doesNotMatch(stagedBadge.textContent ?? "", STAGED_BADGE_RE);

	const expiredBtn = popover.querySelector(
		`button[data-vault-picker-item='${ITEM_2}']`,
	);
	assert.ok(expiredBtn);
	assert.equal(expiredBtn.disabled, true);
	assert.ok(expiredBtn.className.includes("text-ink-disabled"));
	const expiredMeta = expiredBtn.querySelector("span > span");
	assert.ok(expiredMeta.className.includes("text-ink-disabled"));
	const expiredIcon = expiredBtn.querySelector("svg");
	assert.ok(
		(expiredIcon.getAttribute("class") ?? "").includes("text-ink-disabled"),
	);

	// Return to vaults -> focus restores to originating vault button (never BODY)
	await act(async () => {
		backBtn.click();
	});
	await flushMicrotasks();

	const restoredVaultBtn = popover.querySelector(
		`button[data-vault-picker-vault='${VAULT_A}']`,
	);
	assert.ok(restoredVaultBtn);
	assert.equal(
		document.activeElement,
		restoredVaultBtn,
		"returning to vaults must restore focus to originating vault button",
	);

	await view.unmount();
});

test("vaultConsoleUrl validates vlt_ grammar and Vault share picker deep-links Add new item in Console to the selected vault", async () => {
	// 1. Direct unit tests for vaultConsoleUrl
	assert.equal(
		m.vaultConsoleUrl(VAULT_A),
		`${m.RADIENT_VAULT_CONSOLE_URL}/${VAULT_A}`,
	);
	for (const fallback of [
		undefined,
		null,
		"",
		"vlt_short",
		VAULT_A.toUpperCase(),
		ITEM_1,
		`${VAULT_A}/../other`,
		`${VAULT_A}?evil=1`,
		`${VAULT_A}#frag`,
		"https://evil.example/x",
	]) {
		assert.equal(
			m.vaultConsoleUrl(fallback),
			m.RADIENT_VAULT_CONSOLE_URL,
			`unexpected deep link for ${String(fallback)}`,
		);
	}

	// 2. Selected empty vault deep-links to /dashboard/vaults/{vaultId}, and
	//    returning via Back restores /dashboard/vaults.
	{
		openedUrls = [];
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					listVaults: async () => ({
						vaults: [
							{
								id: VAULT_A,
								scope: "manual",
								name: "Empty Prod Vault",
								tenant_id: TENANT_ID,
								state: "active",
								item_count: 0,
							},
						],
					}),
					listItems: async () => ({ items: [] }),
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();

		// Vault list step -> top-level index
		await act(async () => {
			document.body
				.querySelector("button[data-vault-picker-add-console]")
				.click();
		});
		assert.deepEqual(openedUrls, [m.RADIENT_VAULT_CONSOLE_URL]);

		// Enter empty vault -> deep-links to selected vault
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-vault='${VAULT_A}']`)
				.click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector("button[data-vault-picker-add-console]")
				.click();
		});
		assert.deepEqual(openedUrls, [
			m.RADIENT_VAULT_CONSOLE_URL,
			`${m.RADIENT_VAULT_CONSOLE_URL}/${VAULT_A}`,
		]);

		// Back to vault list -> returns to top-level index
		await act(async () => {
			document.body.querySelector("button[data-vault-picker-back]").click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector("button[data-vault-picker-add-console]")
				.click();
		});
		assert.deepEqual(openedUrls, [
			m.RADIENT_VAULT_CONSOLE_URL,
			`${m.RADIENT_VAULT_CONSOLE_URL}/${VAULT_A}`,
			m.RADIENT_VAULT_CONSOLE_URL,
		]);
		await view.unmount();
	}

	// 3. Defense in depth: if an unvalidated caller injects a malformed vault id,
	//    Add new item in Console fails closed to the top-level vaults index.
	{
		openedUrls = [];
		const badVaultId = "vlt_bad/../escape";
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					listVaults: async () => ({
						vaults: [
							{
								id: badVaultId,
								scope: "manual",
								name: "Tampered Vault",
								tenant_id: TENANT_ID,
								state: "active",
								item_count: 0,
							},
						],
					}),
					listItems: async () => ({ items: [] }),
					openExternal: (url) => openedUrls.push(url),
				},
				isStaged: () => false,
				onSelectItem: () => {},
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-vault='${badVaultId}']`)
				.click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector("button[data-vault-picker-add-console]")
				.click();
		});
		assert.deepEqual(openedUrls, [m.RADIENT_VAULT_CONSOLE_URL]);
		await view.unmount();
	}
});

test("Stale removeKeys across conversation switch (and A -> B -> A) cannot wipe the new conversation's staged vault chip", async () => {
	let resolveConvASend;
	const vaultContext = {
		tenantId: TENANT_ID,
		accountId: ACCOUNT_ID,
		listVaults: async () => ({
			vaults: [
				{
					id: VAULT_A,
					scope: "manual",
					name: "Production",
					tenant_id: TENANT_ID,
					state: "active",
					item_count: 1,
				},
			],
		}),
		listItems: async () => ({
			items: [
				{
					id: ITEM_1,
					vault_id: VAULT_A,
					name: "Shared Deploy Token",
					kind: "token",
					expires_at: null,
					availability: "available",
				},
			],
		}),
	};

	const renderComposer = (convId, onSendMessage) =>
		React.createElement(m.TeamBridgeComposer, {
			conversationId: convId,
			placeholder: "Message",
			vaultContext,
			onSendMessage,
		});

	const view = await mount(
		renderComposer(
			"conv-A",
			() =>
				new Promise((resolve) => {
					resolveConvASend = resolve;
				}),
		),
	);

	const stageItem = async () => {
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-vault='${VAULT_A}']`)
				.click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-item='${ITEM_1}']`)
				.click();
		});
		await flushMicrotasks();
	};

	// 1. Stage ITEM_1 in conv-A and start an in-flight send
	await stageItem();
	assert.ok(view.host.querySelector(`[data-vault-staged-chip='${ITEM_1}']`));
	await act(async () => {
		view.host.querySelector("button[aria-label='Send']").click();
	});
	await flushMicrotasks();
	assert.equal(typeof resolveConvASend, "function");

	// 2. Switch to conv-B while conv-A's send is still in flight, and stage the SAME item in conv-B
	await view.rerender(renderComposer("conv-B", async () => true));
	assert.equal(view.host.querySelector("[data-vault-staged-strip]"), null);
	await stageItem();
	assert.ok(
		view.host.querySelector(`[data-vault-staged-chip='${ITEM_1}']`),
		"conv-B has its own staged chip",
	);

	// 3. Settle conv-A's in-flight send -> MUST NOT remove conv-B's staged chip
	await act(async () => {
		resolveConvASend(true);
	});
	await flushMicrotasks();
	assert.ok(
		view.host.querySelector(`[data-vault-staged-chip='${ITEM_1}']`),
		"conv-A's settled send must not wipe conv-B's staged vault chip",
	);

	// 4. Switch back A -> B -> A and verify stale conv-A mutators from first visit cannot touch second visit
	let latestHook = null;
	function HookHarness({ convId }) {
		latestHook = m.useTeamBridgeVaultItems({
			scopeKey: convId,
			accountId: ACCOUNT_ID,
			tenantId: TENANT_ID,
			conversationId: convId,
		});
		return null;
	}
	const hookView = await mount(
		React.createElement(HookHarness, { convId: "conv-A" }),
	);
	await act(async () => {
		latestHook.add({ vault_id: VAULT_A, item_id: ITEM_1, name: "Key" });
	});
	const staleConvAReceipt = latestHook.captureSend();
	const staleConvARemoveKeys = latestHook.removeKeys;
	const staleConvAClear = latestHook.clear;

	await hookView.rerender(
		React.createElement(HookHarness, { convId: "conv-B" }),
	);
	await hookView.rerender(
		React.createElement(HookHarness, { convId: "conv-A" }),
	);
	await act(async () => {
		latestHook.add({ vault_id: VAULT_A, item_id: ITEM_1, name: "Key" });
	});
	assert.equal(latestHook.count, 1);

	await act(async () => {
		staleConvAReceipt.retire();
		staleConvARemoveKeys([`${VAULT_A}:${ITEM_1}`]);
		staleConvAClear();
	});
	assert.equal(
		latestHook.count,
		1,
		"stale mutators from earlier visit to conv-A must be no-ops after A -> B -> A switch",
	);

	await hookView.unmount();
	await view.unmount();
});

test("TeamBridgeComposer keeps explicit no_schedule hint visible with staged vault item and TeamBridgeVaultStrip bounds 10 items with inspectable names", async () => {
	// 1. Explicit hint stays visible and accessible even when hasContent === true
	const hintText = "Messages with vault credentials cannot be scheduled yet.";
	const view = await mount(
		React.createElement(m.TeamBridgeComposer, {
			conversationId: `vault-hint-test-${Date.now()}`,
			placeholder: "Message #general",
			hint: hintText,
			vaultContext: {
				tenantId: TENANT_ID,
				accountId: ACCOUNT_ID,
				listVaults: async () => ({
					vaults: [
						{
							id: VAULT_A,
							scope: "manual",
							name: "Ops",
							tenant_id: TENANT_ID,
							state: "active",
							item_count: 1,
						},
					],
				}),
				listItems: async () => ({
					items: [
						{
							id: ITEM_1,
							vault_id: VAULT_A,
							name: "Deploy Token",
							kind: "token",
							expires_at: null,
							availability: "available",
						},
					],
				}),
			},
			onSendMessage: async () => true,
		}),
	);

	await act(async () => {
		view.host.querySelector("button[data-vault-share-trigger]").click();
	});
	await flushMicrotasks();
	await act(async () => {
		document.body
			.querySelector(`button[data-vault-picker-vault='${VAULT_A}']`)
			.click();
	});
	await flushMicrotasks();
	await act(async () => {
		document.body
			.querySelector(`button[data-vault-picker-item='${ITEM_1}']`)
			.click();
	});
	await flushMicrotasks();

	const hintEl = view.host.querySelector("[data-composer-hint]");
	assert.ok(hintEl);
	assert.equal(hintEl.textContent, hintText);
	assert.equal(hintEl.getAttribute("aria-hidden"), "false");
	assert.ok(hintEl.className.includes("opacity-100"));
	assert.equal(hintEl.className.includes("opacity-0"), false);
	assert.equal(hintEl.getAttribute("title"), hintText);
	await view.unmount();

	// 2. TeamBridgeVaultStrip bounds height for 10 items and exposes title + <details> disclosure
	const tenItems = Array.from({ length: 10 }, (_, idx) => {
		const itemId = `vit_${String(idx).padStart(24, "0")}`;
		return {
			key: `${VAULT_A}:${itemId}`,
			vault_id: VAULT_A,
			item_id: itemId,
			name: `Staging Postgres credential replica-${idx + 1}`,
			kind: "login",
		};
	});
	const stripView = await mount(
		React.createElement(m.TeamBridgeVaultStrip, {
			items: tenItems,
			onRemove: () => {},
		}),
	);
	const list = stripView.host.querySelector("ul[data-vault-staged-strip]");
	assert.ok(list);
	assert.ok(list.className.includes("max-h-36"));
	assert.ok(list.className.includes("overflow-y-auto"));
	const chips = stripView.host.querySelectorAll("[data-vault-staged-chip]");
	assert.equal(chips.length, 10);
	for (let i = 0; i < chips.length; i += 1) {
		const chip = chips[i];
		const expectedName = `Staging Postgres credential replica-${i + 1}`;
		const bdi = chip.querySelector("details > summary > bdi");
		assert.ok(bdi, "each staged chip uses native <details> disclosure");
		assert.equal(bdi.getAttribute("title"), expectedName);
	}
	await stripView.unmount();
});

test("TeamBridgeComposer retains staged vault chips when send is refused and TeamBridgeThreadPaneView supports empty-body vault reply", async () => {
	// Refused send keeps the staged vault chip so the reader can retry.
	{
		const view = await mount(
			React.createElement(m.TeamBridgeComposer, {
				conversationId: `vault-refused-test-${Date.now()}`,
				placeholder: "Message #general",
				vaultContext: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					listVaults: async () => ({
						vaults: [
							{
								id: VAULT_A,
								scope: "manual",
								name: "Ops",
								tenant_id: TENANT_ID,
								state: "active",
								item_count: 1,
							},
						],
					}),
					listItems: async () => ({
						items: [
							{
								id: ITEM_1,
								vault_id: VAULT_A,
								name: "Deploy Token",
								kind: "token",
								expires_at: null,
								availability: "available",
							},
						],
					}),
				},
				onSendMessage: async () => false,
			}),
		);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-vault='${VAULT_A}']`)
				.click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-item='${ITEM_1}']`)
				.click();
		});
		await flushMicrotasks();
		await act(async () => {
			view.host.querySelector("button[aria-label='Send']").click();
		});
		await flushMicrotasks();
		assert.ok(
			view.host.querySelector(`[data-vault-staged-chip='${ITEM_1}']`),
			"refused send must preserve staged vault chip",
		);
		await view.unmount();
	}

	// Thread reply composer stages via desktop vault routes and sends with empty body.
	{
		const threadSends = [];
		dom.window.api.desktop.request = async (req) => {
			desktopCalls.push(req);
			if (req.op === "vault.vaults.list") {
				return {
					status: 200,
					body: {
						result: {
							vaults: [
								{
									id: VAULT_A,
									scope: "manual",
									name: "Production",
									tenant_id: TENANT_ID,
									state: "active",
									item_count: 1,
								},
							],
						},
					},
				};
			}
			if (req.op === "vault.vault.items") {
				return {
					status: 200,
					body: {
						result: {
							items: [
								{
									id: ITEM_1,
									vault_id: VAULT_A,
									name: "Thread Secret",
									kind: "api_key",
									expires_at: null,
									availability: "available",
								},
							],
						},
					},
				};
			}
			return { status: 200, body: { result: {} } };
		};

		const view = await mount(
			React.createElement(m.TeamBridgeThreadPaneView, {
				root: baseMessage({ id: "bcmsg_root_1", body: "Need key?" }),
				replies: [],
				state: "ready",
				labelFor: () => "Alice",
				onClose: () => {},
				onRetry: () => {},
				onSend: async (body, clientRef, attachmentIds, files, vaultItems) => {
					threadSends.push({
						body,
						clientRef,
						attachmentIds,
						files,
						vaultItems,
					});
				},
				tenantId: TENANT_ID,
				conversationId: CONV_ID,
				accountId: ACCOUNT_ID,
			}),
		);

		const sendBtn = () => view.host.querySelector("button[aria-label='Send']");
		assert.equal(sendBtn().disabled, true);
		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-vault='${VAULT_A}']`)
				.click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-item='${ITEM_1}']`)
				.click();
		});
		await flushMicrotasks();
		assert.equal(sendBtn().disabled, false);

		await act(async () => {
			sendBtn().click();
		});
		await flushMicrotasks();

		assert.equal(threadSends.length, 1);
		assert.equal(threadSends[0].body, "");
		assert.deepEqual(threadSends[0].vaultItems, [
			{ vault_id: VAULT_A, item_id: ITEM_1 },
		]);
		assert.equal(view.host.querySelector("[data-vault-staged-strip]"), null);
		await view.unmount();
	}
});

test("switching rooms closes the picker; external timelines and replies drop staged refs before sending", async () => {
	const owner = { accountId: ACCOUNT_ID, tenantId: TENANT_ID };
	const vault = {
		id: VAULT_A,
		tenant_id: TENANT_ID,
		scope: "manual",
		name: "Ops",
		state: "active",
		item_count: 1,
	};
	const item = {
		id: ITEM_1,
		vault_id: VAULT_A,
		name: "Internal credential",
		kind: "token",
		expires_at: null,
		availability: "available",
	};
	dom.window.api.desktop.request = async (request) => {
		desktopCalls.push(request);
		const result =
			request.op === "vault.vaults.list"
				? { vaults: [vault] }
				: request.op === "vault.vault.items"
					? { items: [item] }
					: {};
		return { status: 200, body: { result } };
	};
	for (const thread of [false, true]) {
		const sends = [];
		const send = async (...args) => {
			sends.push(args);
			return true;
		};
		const render = (conversationId, external = false) =>
			thread
				? React.createElement(m.TeamBridgeThreadPaneView, {
						...owner,
						conversationId,
						external,
						root: baseMessage({
							conversation_id: conversationId,
							body: "Root",
						}),
						replies: [],
						state: "ready",
						labelFor: () => "Alice",
						onClose: () => {},
						onRetry: () => {},
						onSend: send,
					})
				: React.createElement(m.TeamBridgeComposer, {
						conversationId,
						placeholder: "Message",
						fileContext: { ...owner, conversationId },
						vaultContext: external ? undefined : owner,
						onSendMessage: send,
					});
		const view = await mount(render("room_a"));
		const click = async (selector) => {
			await act(async () => {
				document.querySelector(selector).click();
			});
			await flushMicrotasks();
		};
		const trigger = "button[data-vault-share-trigger]";
		const selectVault = `button[data-vault-picker-vault='${VAULT_A}']`;
		await click(trigger);
		assert.ok(document.querySelector(selectVault));
		await view.rerender(render("room_b"));
		assert.equal(document.querySelector(selectVault), null);
		await click(trigger);
		await click(selectVault);
		await click(`button[data-vault-picker-item='${ITEM_1}']`);
		assert.ok(view.host.querySelector("[data-vault-staged-chip]"));
		// Same account, Team and room: eligibility alone must retire the old refs.
		await view.rerender(render("room_b", true));
		assert.equal(view.host.querySelector(trigger), null);
		assert.equal(view.host.querySelector("[data-vault-staged-chip]"), null);
		const field = view.host.querySelector("textarea");
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			).set.call(field, "Plain message");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await click("button[aria-label='Send']");
		assert.equal(sends.length, 1);
		assert.equal(sends[0][0], "Plain message");
		assert.equal(sends[0][thread ? 4 : 3], undefined);
		await view.rerender(render("room_b"));
		assert.ok(view.host.querySelector(trigger));
		assert.equal(view.host.querySelector("[data-vault-staged-chip]"), null);
		await view.unmount();
	}
});

/* ---------------- AGENT DELEGATE V2.1 UNNAMED / SEALED-NAME FALLBACKS */

test("Vault schemas and DesktopVaultApi accept null, omitted, and empty names for agent-shared items while stripping unexpected fields", async () => {
	const ITEM_3 = "vit_111111111111111111119999";

	// 1. vaultItemStatusSchema accepts null, omitted, empty, and whitespace names
	for (const rawName of [null, undefined, "", "   "]) {
		const input = {
			state: "available",
			kind: "api_key",
			origin: "agent",
			expires_at: null,
			value: "SECRET_MUST_BE_STRIPPED",
			username: "USER_MUST_BE_STRIPPED",
			...(rawName !== undefined ? { name: rawName } : {}),
		};
		const parsed = m.vaultItemStatusSchema.parse(input);
		assert.equal(parsed.state, "available");
		assert.equal(parsed.name, rawName);
		assert.equal("origin" in parsed, false);
		assert.equal("value" in parsed, false);
		assert.equal("username" in parsed, false);
	}

	// 2. desktopVaultItemSummarySchema & desktopVaultItemListSchema accept null,
	//    omitted, and blank names (plus nullable/omitted kind) without failing
	const listParsed = m.desktopVaultItemListSchema.parse({
		items: [
			{
				id: ITEM_1,
				vault_id: VAULT_A,
				name: null,
				kind: "login",
				origin: "agent",
				expires_at: null,
				value: "STRIP_SECRET",
			},
			{
				id: ITEM_2,
				vault_id: VAULT_A,
				kind: "api_key",
				origin: "agent",
			},
			{
				id: ITEM_3,
				vault_id: VAULT_A,
				name: "",
				kind: null,
				availability: "available",
			},
		],
	});
	assert.equal(listParsed.items.length, 3);
	assert.equal(listParsed.items[0].name, null);
	assert.equal("origin" in listParsed.items[0], false);
	assert.equal("value" in listParsed.items[0], false);
	assert.equal(listParsed.items[1].name, undefined);
	assert.equal(listParsed.items[2].name, "");
	assert.equal(listParsed.items[2].kind, null);

	// 3. desktopVaultSummarySchema and desktopVaultOrgStatusSchema accept null/omitted/empty names
	for (const rawName of [null, undefined, ""]) {
		const vaultSummary = m.desktopVaultSummarySchema.parse({
			id: VAULT_A,
			scope: "manual",
			tenant_id: TENANT_ID,
			state: "active",
			...(rawName !== undefined ? { name: rawName } : {}),
		});
		assert.equal(vaultSummary.name, rawName);

		const orgStatus = m.desktopVaultOrgStatusSchema.parse({
			tenant_id: TENANT_ID,
			tenant_state: "enabled",
			...(rawName !== undefined ? { name: rawName } : {}),
		});
		assert.equal(orgStatus.name, rawName);
	}

	// 4. DesktopVaultApi.itemStatus & listItems pass real closed-schema parsing
	dom.window.api.desktop.request = async (req) => {
		desktopCalls.push(req);
		if (req.op === "vault.item.status") {
			return {
				status: 200,
				body: {
					result: {
						state: "available",
						name: null,
						kind: "token",
						origin: "agent",
						expires_at: null,
						value: "DO_NOT_LEAK",
					},
				},
			};
		}
		if (req.op === "vault.vault.items") {
			return {
				status: 200,
				body: {
					result: {
						items: [
							{
								id: ITEM_1,
								vault_id: VAULT_A,
								name: null,
								kind: "login",
								origin: "agent",
								expires_at: null,
								value: "DO_NOT_LEAK",
							},
							{
								id: ITEM_2,
								vault_id: VAULT_A,
								kind: "token",
								origin: "agent",
								expires_at: null,
							},
							{
								id: ITEM_3,
								vault_id: VAULT_A,
								name: "",
								kind: "api_key",
								expires_at: null,
							},
						],
					},
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const status = await m.DesktopVaultApi.itemStatus(VAULT_A, ITEM_1);
	assert.equal(status.state, "available");
	assert.equal(status.name, null);
	assert.equal("origin" in status, false);
	assert.equal("value" in status, false);

	const listed = await m.DesktopVaultApi.listItems(VAULT_A);
	assert.equal(listed.items.length, 3);
	assert.equal(listed.items[0].name, null);
	assert.equal(listed.items[1].name, undefined);
	assert.equal(listed.items[2].name, "");
	assert.equal("value" in listed.items[0], false);
	assert.equal("origin" in listed.items[0], false);
});

test("vault-pill-model normalizes null, undefined, empty, and whitespace names and disambiguates unnamed IDs safely", () => {
	assert.equal(m.cleanOptionalVaultName(null), null);
	assert.equal(m.cleanOptionalVaultName(undefined), null);
	assert.equal(m.cleanOptionalVaultName(""), null);
	assert.equal(m.cleanOptionalVaultName("   \t\n "), null);
	assert.equal(m.cleanOptionalVaultName("  Staging Key  "), "Staging Key");

	assert.equal(m.formatVaultShortItemId(ITEM_1), "vit_…4567");
	assert.equal(m.formatVaultShortItemId(ITEM_2), "vit_…ef01");
	for (const bad of [
		null,
		undefined,
		"",
		"vit_short",
		ITEM_1.toUpperCase(),
		`${ITEM_1}/../x`,
		VAULT_A,
	]) {
		assert.equal(m.formatVaultShortItemId(bad), null);
	}

	// Single unnamed item -> localized fallback with no ID suffix
	for (const rawName of [null, undefined, "", "   "]) {
		assert.equal(
			m.formatVaultItemDisplayName({
				name: rawName,
				itemId: ITEM_1,
				disambiguateUnnamed: false,
			}),
			"Vault credential",
		);
	}

	// Multiple unnamed items -> fallback + short non-secret ID suffix
	for (const rawName of [null, undefined, "", "   "]) {
		assert.equal(
			m.formatVaultItemDisplayName({
				name: rawName,
				itemId: ITEM_1,
				disambiguateUnnamed: true,
			}),
			"Vault credential · vit_…4567",
		);
	}

	// Malformed ID never leaks into fallback display name
	assert.equal(
		m.formatVaultItemDisplayName({
			name: null,
			itemId: "vit_malformed/../escape",
			disambiguateUnnamed: true,
		}),
		"Vault credential",
	);

	// Named items never receive an ID suffix even when disambiguateUnnamed is true
	assert.equal(
		m.formatVaultItemDisplayName({
			name: "  Prod DB Login  ",
			itemId: ITEM_1,
			disambiguateUnnamed: true,
		}),
		"Prod DB Login",
	);

	// resolveVaultPillStatus normalizes null/undefined/empty/whitespace names to null
	for (const rawName of [null, undefined, "", "   "]) {
		const avail = m.resolveVaultPillStatus(
			VAULT_A,
			ITEM_1,
			{
				state: "available",
				kind: "login",
				expires_at: null,
				...(rawName !== undefined ? { name: rawName } : {}),
			},
			FIXED_NOW,
		);
		assert.equal(avail.state, "available");
		assert.equal(avail.name, null);
		assert.equal(avail.kind, "login");

		const expired = m.resolveVaultPillStatus(
			VAULT_A,
			ITEM_1,
			{
				state: "expired",
				...(rawName !== undefined ? { name: rawName } : {}),
			},
			FIXED_NOW,
		);
		assert.equal(expired.state, "expired");
		assert.equal(expired.name, null);

		const clockExpired = m.resolveVaultPillStatus(
			VAULT_A,
			ITEM_1,
			{
				state: "available",
				expires_at: "2020-01-01T00:00:00Z",
				...(rawName !== undefined ? { name: rawName } : {}),
			},
			FIXED_NOW,
		);
		assert.equal(clockExpired.state, "expired");
		assert.equal(clockExpired.name, null);
	}
});

test("VaultCredentialPill and TeamBridgeVaultPills render clean fallbacks and disambiguate multiple unnamed items", async () => {
	const deepLink1 = `https://console.radienthq.com/dashboard/vaults/${VAULT_A}/items/${ITEM_1}`;
	dom.window.localStorage.clear();

	// 1. Standalone available pill with name: null, undefined, and ""
	for (const rawName of [null, undefined, ""]) {
		openedUrls = [];
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				now: () => FIXED_NOW,
				fetchStatus: async () =>
					m.vaultItemStatusSchema.parse({
						state: "available",
						kind: "login",
						origin: "agent",
						expires_at: null,
						...(rawName !== undefined ? { name: rawName } : {}),
					}),
			}),
		);
		const btn = view.host.querySelector("button[data-vault-pill='available']");
		assert.ok(btn);
		assert.equal(
			btn.getAttribute("aria-label"),
			"Vault credential — Open in Console to reveal",
		);
		const bdi = btn.querySelector("bdi");
		assert.equal(bdi?.textContent, "Vault credential");
		const details = await focusDetails(btn);
		assert.ok(details.includes("Login"));
		assert.ok(details.includes("Does not expire"));
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [deepLink1]);
		await view.unmount();
	}

	// 2. Standalone expired pill with name: null, undefined, and ""
	for (const rawName of [null, undefined, ""]) {
		openedUrls = [];
		const view = await mount(
			React.createElement(m.VaultCredentialPill, {
				vaultId: VAULT_A,
				itemId: ITEM_1,
				fetchStatus: async () =>
					m.vaultItemStatusSchema.parse({
						state: "expired",
						...(rawName !== undefined ? { name: rawName } : {}),
					}),
			}),
		);
		const btn = view.host.querySelector("button[data-vault-pill='expired']");
		assert.ok(btn);
		assert.equal(
			btn.querySelector("bdi")?.textContent,
			"This item has expired",
		);
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [deepLink1]);
		await view.unmount();
	}

	// 3. Multiple pills in one message disambiguate unnamed items while leaving named siblings intact
	{
		const ITEM_3 = "vit_111111111111111111119999";
		const view = await mount(
			React.createElement(m.TeamBridgeVaultPills, {
				items: [
					{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_1 },
					{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_2 },
					{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_3 },
				],
				fetchStatus: async (_v, itemId) => {
					if (itemId === ITEM_1) {
						return {
							state: "available",
							name: null,
							kind: "api_key",
							expires_at: null,
						};
					}
					if (itemId === ITEM_2) {
						return {
							state: "available",
							name: "",
							kind: "api_key",
							expires_at: null,
						};
					}
					return {
						state: "available",
						name: "Named Prod Key",
						kind: "api_key",
						expires_at: null,
					};
				},
			}),
		);
		const pill1 = view.host.querySelector(
			`button[data-vault-item-id='${ITEM_1}']`,
		);
		const pill2 = view.host.querySelector(
			`button[data-vault-item-id='${ITEM_2}']`,
		);
		const pill3 = view.host.querySelector(
			`button[data-vault-item-id='${ITEM_3}']`,
		);
		assert.equal(
			pill1?.querySelector("bdi")?.textContent,
			"Vault credential · vit_…4567",
		);
		assert.equal(
			pill1?.getAttribute("aria-label"),
			"Vault credential · vit_…4567 — Open in Console to reveal",
		);
		assert.equal(
			pill2?.querySelector("bdi")?.textContent,
			"Vault credential · vit_…ef01",
		);
		assert.equal(
			pill2?.getAttribute("aria-label"),
			"Vault credential · vit_…ef01 — Open in Console to reveal",
		);
		assert.equal(pill3?.querySelector("bdi")?.textContent, "Named Prod Key");
		await view.unmount();
	}

	assert.equal(
		dom.window.localStorage.length,
		0,
		"unnamed vault pills must never persist metadata to localStorage",
	);
});

test("Vault share picker, useTeamBridgeVaultItems, and TeamBridgeVaultStrip handle null, undefined, and empty item names cleanly", async () => {
	const ITEM_3 = "vit_111111111111111111119999";
	const ITEM_4 = "vit_22222222222222222222aaaa";
	dom.window.localStorage.clear();

	// 1. Single unnamed item in a vault (parsed through real DesktopVaultApi.listItems)
	//    renders clean fallback without ID suffix and sends `{vault_id, item_id}` cleanly.
	{
		const sent = [];
		dom.window.api.desktop.request = async (req) => {
			desktopCalls.push(req);
			if (req.op === "vault.status") {
				return {
					status: 200,
					body: {
						result: {
							organizations: [
								{
									tenant_id: TENANT_ID,
									name: null,
									eligible: true,
									tenant_state: "enabled",
								},
							],
						},
					},
				};
			}
			if (req.op === "vault.vaults.list") {
				return {
					status: 200,
					body: {
						result: {
							vaults: [
								{
									id: VAULT_A,
									scope: "manual",
									name: "Agent Shared Vault",
									tenant_id: TENANT_ID,
									state: "active",
									item_count: 1,
								},
							],
						},
					},
				};
			}
			if (req.op === "vault.vault.items") {
				return {
					status: 200,
					body: {
						result: {
							items: [
								{
									id: ITEM_1,
									vault_id: VAULT_A,
									name: null,
									kind: "login",
									origin: "agent",
									expires_at: null,
									availability: "available",
								},
							],
						},
					},
				};
			}
			return { status: 200, body: { result: {} } };
		};

		const view = await mount(
			React.createElement(m.TeamBridgeComposer, {
				conversationId: `vault-unnamed-single-${Date.now()}`,
				placeholder: "Message #general",
				vaultContext: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
				},
				onSendMessage: async (content, _attachments, _files, vaultItems) => {
					sent.push({ content, vaultItems });
					return true;
				},
			}),
		);

		await act(async () => {
			view.host.querySelector("button[data-vault-share-trigger]").click();
		});
		await flushMicrotasks();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-vault='${VAULT_A}']`)
				.click();
		});
		await flushMicrotasks();

		const itemBtn = document.body.querySelector(
			`button[data-vault-picker-item='${ITEM_1}']`,
		);
		assert.ok(itemBtn);
		assert.equal(itemBtn.querySelector("bdi")?.textContent, "Vault credential");
		assert.equal(
			itemBtn.querySelector("bdi")?.getAttribute("title"),
			"Vault credential",
		);
		assert.ok((itemBtn.textContent ?? "").includes("Login"));

		await act(async () => {
			itemBtn.click();
		});
		await flushMicrotasks();

		const chip = view.host.querySelector(
			`[data-vault-staged-chip='${ITEM_1}']`,
		);
		assert.ok(chip);
		assert.equal(
			chip.querySelector("details > summary > bdi")?.textContent,
			"Vault credential",
		);
		assert.ok((chip.textContent ?? "").includes("Login"));

		await act(async () => {
			view.host.querySelector("button[aria-label='Send']").click();
		});
		await flushMicrotasks();
		assert.equal(sent.length, 1);
		assert.deepEqual(sent[0].vaultItems, [
			{ vault_id: VAULT_A, item_id: ITEM_1 },
		]);
		await view.unmount();
	}

	// 2. Multiple unnamed items (name: null, undefined, "") alongside a named item
	//    disambiguate with `vit_…<last4>` in BOTH picker rows and staged chips.
	{
		const view = await mount(
			React.createElement(m.TeamBridgeComposer, {
				conversationId: `vault-unnamed-multi-${Date.now()}`,
				placeholder: "Message #general",
				vaultContext: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					listVaults: async () => ({
						vaults: [
							{
								id: VAULT_A,
								scope: "manual",
								name: "Team Vault",
								tenant_id: TENANT_ID,
								state: "active",
								item_count: 4,
							},
						],
					}),
					listItems: async () =>
						m.desktopVaultItemListSchema.parse({
							items: [
								{
									id: ITEM_1,
									vault_id: VAULT_A,
									name: null,
									kind: "login",
									origin: "agent",
									expires_at: null,
								},
								{
									id: ITEM_2,
									vault_id: VAULT_A,
									kind: "api_key",
									origin: "agent",
									expires_at: null,
								},
								{
									id: ITEM_3,
									vault_id: VAULT_A,
									name: "",
									kind: "token",
									expires_at: null,
								},
								{
									id: ITEM_4,
									vault_id: VAULT_A,
									name: "Human Named Key",
									kind: "api_key",
									expires_at: null,
								},
							],
						}),
				},
				onSendMessage: async () => true,
			}),
		);

		const openVaultItems = async () => {
			await act(async () => {
				view.host.querySelector("button[data-vault-share-trigger]").click();
			});
			await flushMicrotasks();
			await act(async () => {
				document.body
					.querySelector(`button[data-vault-picker-vault='${VAULT_A}']`)
					.click();
			});
			await flushMicrotasks();
		};

		await openVaultItems();
		const row1 = document.body.querySelector(
			`button[data-vault-picker-item='${ITEM_1}']`,
		);
		const row2 = document.body.querySelector(
			`button[data-vault-picker-item='${ITEM_2}']`,
		);
		const row3 = document.body.querySelector(
			`button[data-vault-picker-item='${ITEM_3}']`,
		);
		const row4 = document.body.querySelector(
			`button[data-vault-picker-item='${ITEM_4}']`,
		);
		assert.equal(
			row1?.querySelector("bdi")?.textContent,
			"Vault credential · vit_…4567",
		);
		assert.equal(
			row2?.querySelector("bdi")?.textContent,
			"Vault credential · vit_…ef01",
		);
		assert.equal(
			row3?.querySelector("bdi")?.textContent,
			"Vault credential · vit_…9999",
		);
		assert.equal(row4?.querySelector("bdi")?.textContent, "Human Named Key");

		// Stage first unnamed item (ITEM_1) -> single staged unnamed chip shows clean fallback
		await act(async () => {
			row1.click();
		});
		await flushMicrotasks();
		assert.equal(
			view.host.querySelector(
				`[data-vault-staged-chip='${ITEM_1}'] details > summary > bdi`,
			)?.textContent,
			"Vault credential",
		);

		// Stage second unnamed item (ITEM_2) -> both staged unnamed chips disambiguate with vit_…<last4>
		await openVaultItems();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-item='${ITEM_2}']`)
				.click();
		});
		await flushMicrotasks();

		assert.equal(
			view.host.querySelector(
				`[data-vault-staged-chip='${ITEM_1}'] details > summary > bdi`,
			)?.textContent,
			"Vault credential · vit_…4567",
		);
		assert.equal(
			view.host.querySelector(
				`[data-vault-staged-chip='${ITEM_2}'] details > summary > bdi`,
			)?.textContent,
			"Vault credential · vit_…ef01",
		);

		// Stage named item (ITEM_4) -> named chip stays clean with no ID suffix
		await openVaultItems();
		await act(async () => {
			document.body
				.querySelector(`button[data-vault-picker-item='${ITEM_4}']`)
				.click();
		});
		await flushMicrotasks();
		assert.equal(
			view.host.querySelector(
				`[data-vault-staged-chip='${ITEM_4}'] details > summary > bdi`,
			)?.textContent,
			"Human Named Key",
		);

		// Remove one unnamed chip -> remaining unnamed chip returns to clean fallback
		const removeFirst = view.host.querySelector(
			`[data-vault-staged-chip='${ITEM_1}'] button[aria-label='Remove vault item']`,
		);
		assert.ok(removeFirst);
		await act(async () => {
			removeFirst.click();
		});
		await flushMicrotasks();
		assert.equal(
			view.host.querySelector(
				`[data-vault-staged-chip='${ITEM_2}'] details > summary > bdi`,
			)?.textContent,
			"Vault credential",
		);

		// Composer draft persistence must never serialize staged vault IDs or names
		for (let i = 0; i < dom.window.localStorage.length; i += 1) {
			const storageKey = dom.window.localStorage.key(i);
			const raw = storageKey ? dom.window.localStorage.getItem(storageKey) : "";
			for (const forbidden of [
				VAULT_A,
				ITEM_1,
				ITEM_2,
				ITEM_3,
				ITEM_4,
				"Human Named Key",
			]) {
				assert.equal(
					(raw ?? "").includes(forbidden),
					false,
					`localStorage entry ${storageKey} must not persist vault metadata (${forbidden})`,
				);
			}
		}

		await view.unmount();
	}

	// 3. Direct TeamBridgeVaultStrip & useTeamBridgeVaultItems coverage for null, undefined, ""
	dom.window.localStorage.clear();
	{
		let hook = null;
		function Harness() {
			hook = m.useTeamBridgeVaultItems({
				scopeKey: "unnamed-hook-test",
				accountId: ACCOUNT_ID,
				tenantId: TENANT_ID,
				conversationId: CONV_ID,
			});
			return React.createElement(m.TeamBridgeVaultStrip, {
				items: hook.items,
				onRemove: hook.remove,
			});
		}
		const view = await mount(React.createElement(Harness));
		await act(async () => {
			hook.add({
				vault_id: VAULT_A,
				item_id: ITEM_1,
				name: null,
				kind: "login",
			});
			hook.add({ vault_id: VAULT_A, item_id: ITEM_2, kind: "api_key" });
			hook.add({ vault_id: VAULT_A, item_id: ITEM_3, name: "", kind: "token" });
			hook.add({
				vault_id: VAULT_A,
				item_id: ITEM_4,
				name: "   ",
				kind: "note",
			});
		});
		assert.equal(hook.count, 4);
		for (const staged of hook.items) {
			assert.equal(
				staged.name,
				undefined,
				"null/undefined/blank staged names normalize to undefined",
			);
		}
		assert.equal(
			view.host.querySelector(
				`[data-vault-staged-chip='${ITEM_1}'] details > summary > bdi`,
			)?.textContent,
			"Vault credential · vit_…4567",
		);
		assert.equal(
			view.host.querySelector(
				`[data-vault-staged-chip='${ITEM_2}'] details > summary > bdi`,
			)?.textContent,
			"Vault credential · vit_…ef01",
		);
		assert.equal(
			view.host.querySelector(
				`[data-vault-staged-chip='${ITEM_3}'] details > summary > bdi`,
			)?.textContent,
			"Vault credential · vit_…9999",
		);
		assert.equal(
			view.host.querySelector(
				`[data-vault-staged-chip='${ITEM_4}'] details > summary > bdi`,
			)?.textContent,
			"Vault credential · vit_…aaaa",
		);
		await view.unmount();
	}

	assert.equal(
		dom.window.localStorage.length,
		0,
		"useTeamBridgeVaultItems and TeamBridgeVaultStrip must never persist to localStorage",
	);
});

/* ------------------------------------------- PAYMENT CARDS (RFC v2 PHASE 1) */

const CARD_LAST4_4242_RE = /4242/;
const CARD_MASKED_4242_RE = /•••• 4242/;
const CARD_MASKED_8888_RE = /•••• 8888/;
const VIRTUAL_CARD_RE = /Virtual card/;
const CARD_FROZEN_RE = /Card frozen/;
const CANCELED_CARDS_RE = /Canceled cards can't be shared/;
const CLOUD_CARD_RE = /Cloud Card/;

const SAMPLE_CARD_METADATA = {
	brand: "visa",
	last4: "4242",
	exp_month: 12,
	exp_year: 2028,
	currency: "usd",
	card_status: "active",
	single_use: false,
	spending_limit_minor: 50000,
	spending_interval: "monthly",
	spending_remaining_minor: 34200,
	allowed_sites_label: "vercel.com, aws.amazon.com",
};

test("vaultItemStatusSchema enforces the closed 11-field payment_card allowlist and strips Stripe IDs/PAN/CVC", () => {
	const parsed = m.vaultItemStatusSchema.parse({
		state: "available",
		name: "Cloud Infra Card",
		kind: "payment_card",
		scope: "manual",
		expires_at: null,
		payment_card: {
			...SAMPLE_CARD_METADATA,
			stripe_issuing_card_id: "ic_1Qsecret12345678",
			card_id: "ic_1Qsecret12345678",
			stripe_connect_account_id: "acct_1Qsecret12345678",
			stripe_cardholder_id: "ich_1Qsecret12345678",
			number: "4111111111114242",
			cvc: "999",
			billing_address: { line1: "123 Secret St" },
			ephemeral_key_secret: "ek_live_secret",
		},
	});
	assert.deepEqual(Object.keys(parsed.payment_card).sort(), [
		"allowed_sites_label",
		"brand",
		"card_status",
		"currency",
		"exp_month",
		"exp_year",
		"last4",
		"single_use",
		"spending_interval",
		"spending_limit_minor",
		"spending_remaining_minor",
	]);
	assert.equal("stripe_issuing_card_id" in parsed.payment_card, false);
	assert.equal("card_id" in parsed.payment_card, false);
	assert.equal("number" in parsed.payment_card, false);
	assert.equal("cvc" in parsed.payment_card, false);

	// Reject malformed last4 / month / currency
	assert.equal(
		m.vaultPaymentCardSchema.safeParse({
			...SAMPLE_CARD_METADATA,
			last4: "42ab",
		}).success,
		false,
	);
	assert.equal(
		m.vaultPaymentCardSchema.safeParse({
			...SAMPLE_CARD_METADATA,
			exp_month: 13,
		}).success,
		false,
	);
	assert.equal(
		m.vaultPaymentCardSchema.safeParse({
			...SAMPLE_CARD_METADATA,
			currency: "us",
		}).success,
		false,
	);

	// Desktop freeze-card contract wiring (POST mutation, outside READ_ONLY_OPS)
	const freezeReq = m.desktopRequestSchema.parse({
		op: "vault.item.freeze_card",
		vault_id: VAULT_A,
		item_id: ITEM_1,
	});
	assert.deepEqual(m.desktopEndpoint(freezeReq), {
		path: `/v1/desktop/vault/items/${VAULT_A}/${ITEM_1}/freeze-card`,
		method: "POST",
	});
	const freezeDeadline = m.desktopRequestDeadlineDetail(
		"vault.item.freeze_card",
		20000,
	);
	const statusDeadline = m.desktopRequestDeadlineDetail(
		"vault.item.status",
		20000,
	);
	assert.notEqual(
		freezeDeadline.message,
		statusDeadline.message,
		"vault.item.freeze_card must stay outside READ_ONLY_OPS and keep the cautious write-timeout sentence",
	);

	// MAJOR-5: vaultFreezeCardResultSchema accepts state: null emitted by local-operator#4990
	const nullStateFreeze = m.vaultFreezeCardResultSchema.safeParse({
		card_status: "frozen",
		state: null,
		frozen_at: "2026-12-09T01:00:00Z",
		stripe_issuing_card_id: "ic_must_strip",
	});
	assert.equal(nullStateFreeze.success, true);
	assert.equal(nullStateFreeze.data.state, null);
	assert.equal("stripe_issuing_card_id" in nullStateFreeze.data, false);
});

test("resolveVaultPillStatus separates Card frozen/canceled from Vault frozen and keeps no_access undisclosed", () => {
	const cardUrl = `https://console.radienthq.com/dashboard/vault-cards/${VAULT_A}/${ITEM_1}`;
	const itemUrl = `https://console.radienthq.com/dashboard/vaults/${VAULT_A}/items/${ITEM_1}`;

	const active = m.resolveVaultPillStatus(
		VAULT_A,
		ITEM_1,
		{
			state: "available",
			name: "Cloud Infra Card",
			kind: "payment_card",
			payment_card: SAMPLE_CARD_METADATA,
		},
		FIXED_NOW,
	);
	assert.equal(active.state, "card_active");
	assert.equal(active.href, cardUrl);

	const cardFrozen = m.resolveVaultPillStatus(
		VAULT_A,
		ITEM_1,
		{
			state: "available",
			name: "Cloud Infra Card",
			kind: "payment_card",
			payment_card: { ...SAMPLE_CARD_METADATA, card_status: "frozen" },
		},
		FIXED_NOW,
	);
	assert.equal(cardFrozen.state, "card_frozen");
	assert.equal(cardFrozen.href, cardUrl);
	assert.equal(cardFrozen.name, "Cloud Infra Card");
	assert.equal(cardFrozen.card.last4, "4242");

	const cardCanceled = m.resolveVaultPillStatus(
		VAULT_A,
		ITEM_1,
		{
			state: "available",
			name: "Cloud Infra Card",
			kind: "payment_card",
			payment_card: { ...SAMPLE_CARD_METADATA, card_status: "canceled" },
		},
		FIXED_NOW,
	);
	assert.equal(cardCanceled.state, "card_canceled");
	assert.equal(cardCanceled.href, cardUrl);

	// Vault frozen (`frozen` AND `vault_frozen`) MUST stay non-disclosing and link to /dashboard/vaults/...
	for (const frozenState of ["frozen", "vault_frozen"]) {
		const vaultFrozen = m.resolveVaultPillStatus(
			VAULT_A,
			ITEM_1,
			{
				state: frozenState,
				kind: "payment_card",
				payment_card: SAMPLE_CARD_METADATA,
			},
			FIXED_NOW,
		);
		assert.equal(vaultFrozen.state, "frozen");
		assert.equal(vaultFrozen.href, itemUrl);
	}

	// no_access MUST stay non-disclosing and link to /dashboard/vaults/...
	const noAccess = m.resolveVaultPillStatus(
		VAULT_A,
		ITEM_1,
		{
			state: "no_access",
			kind: "payment_card",
			payment_card: SAMPLE_CARD_METADATA,
		},
		FIXED_NOW,
	);
	assert.equal(noAccess.state, "no_access");
	assert.equal(noAccess.href, itemUrl);
});

test("formatPaymentCardSpend emits explicit ISO currency for monthly, single-use, and per-transaction cards", () => {
	const monthly = m.formatPaymentCardSpend(SAMPLE_CARD_METADATA, "en-US");
	assert.deepEqual(monthly, {
		text: "$342.00\u00a0USD left of $500.00/mo",
		isEstimatedRemaining: true,
	});

	const singleUse = m.formatPaymentCardSpend(
		{
			...SAMPLE_CARD_METADATA,
			single_use: true,
			spending_limit_minor: 4900,
			spending_remaining_minor: null,
		},
		"en-US",
	);
	assert.deepEqual(singleUse, {
		text: "Single-use · Up to $49.00\u00a0USD",
		isEstimatedRemaining: false,
	});

	const perTx = m.formatPaymentCardSpend(
		{
			...SAMPLE_CARD_METADATA,
			spending_interval: "per_authorization",
			spending_limit_minor: 10000,
			spending_remaining_minor: null,
		},
		"en-US",
	);
	assert.deepEqual(perTx, {
		text: "Up to $100.00\u00a0USD per transaction",
		isEstimatedRemaining: false,
	});

	const cadWeekly = m.formatPaymentCardSpend(
		{
			...SAMPLE_CARD_METADATA,
			currency: "cad",
			spending_interval: "weekly",
			spending_limit_minor: 10000,
			spending_remaining_minor: 5000,
		},
		"en-US",
	);
	assert.equal(cadWeekly.text.includes("CAD"), true);
	assert.equal(cadWeekly.isEstimatedRemaining, true);
});

test("VaultCredentialPill payment_card renders semantic role=group with sibling buttons, 2-tap inline Freeze confirm, auto-reset/Escape/blur, busy state, and failure recovery", async () => {
	const cardUrl = `https://console.radienthq.com/dashboard/vault-cards/${VAULT_A}/${ITEM_1}`;
	let resolveFreeze = null;
	let rejectFreeze = null;
	let freezeCalls = 0;

	const fetchStatus = async () => ({
		state: "available",
		name: "Production Cloud Infrastructure Billing Card With A Very Long Name",
		kind: "payment_card",
		payment_card: SAMPLE_CARD_METADATA,
	});
	const freezeCard = () => {
		freezeCalls += 1;
		return new Promise((resolve, reject) => {
			resolveFreeze = resolve;
			rejectFreeze = reject;
		});
	};

	const view = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_1,
			fetchStatus,
			freezeCard,
			freezeConfirmTimeoutMs: 40,
			openExternal: (url) => openedUrls.push(url),
			now: () => FIXED_NOW,
		}),
	);

	// 1. Semantic role="group", ZERO nested <button> elements
	const group = view.host.querySelector(
		"[role='group'][data-vault-pill='card_active']",
	);
	assert.ok(group, "active payment card pill must render as role=group");
	assert.equal(group.getAttribute("aria-label"), "Virtual card ending in 4242");
	assert.equal(
		group.querySelectorAll("button button").length,
		0,
		"must NEVER nest <button> inside <button>",
	);

	// 2. Preserves •••• 4242 (`shrink-0 font-mono`) and explicit ISO spend readout
	const last4El = group.querySelector("[data-vault-card-last4='4242']");
	assert.ok(last4El);
	assert.equal(last4El.textContent, "•••• 4242");
	assert.equal(last4El.className.includes("shrink-0"), true);
	assert.equal(last4El.className.includes("font-mono"), true);
	const spendEl = group.querySelector("[data-vault-card-spend]");
	assert.equal(spendEl?.textContent, "$342.00\u00a0USD left of $500.00/mo");
	assert.equal(
		spendEl?.getAttribute("title"),
		"Estimated remaining balance. Authoritative spend limits are enforced on every transaction.",
	);
	const sitesEl = group.querySelector("[data-vault-card-sites]");
	assert.ok(sitesEl);
	assert.equal(
		sitesEl.getAttribute("dir"),
		null,
		"outer sites wrapper must inherit dir so ps-5 indents from the RTL start edge",
	);
	const sitesBdi = sitesEl.querySelector("bdi[dir='ltr']");
	assert.equal(sitesBdi?.textContent, "vercel.com, aws.amazon.com");

	// 3. Safe Tab order: Open in Console first, Freeze card second, last4-scoped aria-labels
	const buttons = Array.from(group.querySelectorAll("button"));
	assert.equal(buttons.length, 2);
	assert.equal(
		buttons[0].getAttribute("aria-label"),
		"Open virtual card ending in 4242 in Console",
	);
	assert.equal(
		buttons[1].getAttribute("aria-label"),
		"Freeze virtual card ending in 4242",
	);
	await act(async () => {
		buttons[0].click();
	});
	assert.deepEqual(openedUrls, [cardUrl]);

	// 4. Tap 1 -> inline Confirm freeze + Keep active, Escape resets without calling freezeCard
	await act(async () => {
		buttons[1].click();
	});
	assert.equal(freezeCalls, 0);
	const confirmGroup = group.querySelector(
		"[data-vault-card-freeze-confirm-group]",
	);
	assert.ok(confirmGroup, "Tap 1 must swap inline to confirm group");
	const confirmButtons = Array.from(confirmGroup.querySelectorAll("button"));
	assert.equal(confirmButtons.length, 2);
	assert.equal(
		confirmButtons[0].hasAttribute("data-vault-card-freeze-cancel"),
		true,
		"D1: Keep active must sit first in DOM order so forward Tab reaches Confirm freeze",
	);
	assert.equal(
		confirmButtons[1].hasAttribute("data-vault-card-freeze-confirm"),
		true,
		"D1: Confirm freeze must sit second in DOM order after Keep active",
	);
	assert.equal(
		document.activeElement,
		confirmButtons[0],
		"Tap 1 must focus safe Keep active",
	);
	const liveEl = group.querySelector("[data-vault-card-live]");
	assert.equal(liveEl?.getAttribute("aria-live"), "polite");
	assert.match(liveEl?.textContent ?? "", CARD_LAST4_4242_RE);

	await act(async () => {
		confirmGroup.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	});
	assert.ok(
		group.querySelector("[data-vault-card-freeze='idle']"),
		"Escape must reset inline freeze confirm back to idle",
	);
	assert.equal(freezeCalls, 0);

	// 5. Auto-reset after timeout
	await act(async () => {
		group.querySelector("[data-vault-card-freeze='idle']").click();
	});
	assert.ok(group.querySelector("[data-vault-card-freeze-confirm]"));
	await act(async () => {
		await new Promise((r) => setTimeout(r, 70));
	});
	await flushMicrotasks();
	assert.ok(
		group.querySelector("[data-vault-card-freeze='idle']"),
		"inline freeze confirm must auto-reset after timeout",
	);
	assert.equal(freezeCalls, 0);

	// 6. Blur outside confirm group resets back to idle
	await act(async () => {
		group.querySelector("[data-vault-card-freeze='idle']").click();
	});
	const confirmGroup2 = group.querySelector(
		"[data-vault-card-freeze-confirm-group]",
	);
	const cancelBtn = group.querySelector("[data-vault-card-freeze-cancel]");
	await act(async () => {
		cancelBtn.dispatchEvent(
			new FocusEvent("focusout", { bubbles: true, relatedTarget: null }),
		);
	});
	assert.ok(confirmGroup2);
	assert.ok(
		group.querySelector("[data-vault-card-freeze='idle']"),
		"blur outside confirm group must reset back to idle",
	);

	// 7. Tap 2 -> Freezing… busy state -> inline error recovery on failure
	await act(async () => {
		group.querySelector("[data-vault-card-freeze='idle']").click();
	});
	await act(async () => {
		group.querySelector("[data-vault-card-freeze-confirm]").click();
	});
	assert.equal(freezeCalls, 1);
	const busyBtn = group.querySelector("[data-vault-card-freeze='freezing']");
	assert.ok(
		busyBtn,
		"must show Freezing… busy state while request is in flight",
	);
	assert.equal(busyBtn.getAttribute("aria-busy"), "true");
	assert.equal(busyBtn.disabled, true);
	assert.equal(busyBtn.textContent, "Freezing…");

	await act(async () => {
		rejectFreeze(new Error("transient network error"));
	});
	await flushMicrotasks();
	assert.equal(
		group.querySelector("[data-vault-card-live]")?.textContent,
		"Could not freeze card. Try again or open in Console.",
	);
	assert.ok(
		group.querySelector("[data-vault-card-freeze='idle']"),
		"failure recovery keeps Freeze card retryable inline",
	);

	// 8. Retry Tap 1 + Tap 2 succeeds -> transitions cleanly to Card frozen
	await act(async () => {
		group.querySelector("[data-vault-card-freeze='idle']").click();
	});
	await act(async () => {
		group.querySelector("[data-vault-card-freeze-confirm]").click();
	});
	assert.equal(freezeCalls, 2);
	await act(async () => {
		resolveFreeze({ card_status: "frozen" });
	});
	await flushMicrotasks();

	const frozenGroup = view.host.querySelector(
		"[role='group'][data-vault-pill='card_frozen']",
	);
	assert.ok(frozenGroup, "freeze success must transition pill to card_frozen");
	assert.equal(
		frozenGroup.querySelector("[data-vault-card-badge]")?.textContent,
		"Card frozen",
	);
	assert.equal(
		frozenGroup.querySelector("[data-vault-card-last4='4242']")?.textContent,
		"•••• 4242",
	);
	assert.equal(
		frozenGroup.querySelector("[data-vault-card-freeze]"),
		null,
		"frozen card must not render Freeze button",
	);
	assert.equal(
		frozenGroup.querySelector("[data-vault-card-live]")?.textContent,
		"Virtual card ending in 4242 is now frozen.",
	);

	await view.unmount();
});

test("VaultCredentialPill renders Card canceled (View history) and keeps no_access undisclosed", async () => {
	const cardUrl = `https://console.radienthq.com/dashboard/vault-cards/${VAULT_A}/${ITEM_1}`;
	const itemUrl = `https://console.radienthq.com/dashboard/vaults/${VAULT_A}/items/${ITEM_2}`;

	const canceledView = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_1,
			fetchStatus: async () => ({
				state: "available",
				name: "Retired Travel Card",
				kind: "payment_card",
				payment_card: { ...SAMPLE_CARD_METADATA, card_status: "canceled" },
			}),
			openExternal: (url) => openedUrls.push(url),
			now: () => FIXED_NOW,
		}),
	);
	const canceledGroup = canceledView.host.querySelector(
		"[role='group'][data-vault-pill='card_canceled']",
	);
	assert.ok(canceledGroup);
	assert.equal(
		canceledGroup.querySelector("[data-vault-card-badge]")?.textContent,
		"Card canceled",
	);
	assert.equal(
		canceledGroup.querySelector("[data-vault-card-last4='4242']")?.textContent,
		"•••• 4242",
	);
	const historyBtn = canceledGroup.querySelector("[data-vault-card-open]");
	assert.equal(historyBtn?.textContent, "View history");
	assert.equal(
		historyBtn?.getAttribute("aria-label"),
		"View history for virtual card ending in 4242 in Console",
	);
	await act(async () => {
		historyBtn.click();
	});
	assert.deepEqual(openedUrls, [cardUrl]);
	await canceledView.unmount();

	// no_access keeps card kind undisclosed and routes to /dashboard/vaults/{v}/items/{i}
	openedUrls = [];
	const noAccessView = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_2,
			fetchStatus: async () => ({
				state: "no_access",
				kind: "payment_card",
				payment_card: SAMPLE_CARD_METADATA,
			}),
			openExternal: (url) => openedUrls.push(url),
			now: () => FIXED_NOW,
		}),
	);
	const noAccessBtn = noAccessView.host.querySelector(
		"[data-vault-pill='no_access']",
	);
	assert.ok(noAccessBtn);
	assert.equal(noAccessBtn.textContent.includes("4242"), false);
	assert.equal(noAccessBtn.textContent.includes("Virtual card"), false);
	await act(async () => {
		noAccessBtn.click();
	});
	assert.deepEqual(openedUrls, [itemUrl]);
	await noAccessView.unmount();
});

test("TeamBridgeVaultSharePicker and TeamBridgeVaultStrip render Virtual card parity and disable canceled cards with explanation", async () => {
	const ITEM_CANCELED = "vit_333333333333333333333333";
	const ITEM_FROZEN = "vit_444444444444444444444444";
	let hook = null;

	function Harness() {
		hook = m.useTeamBridgeVaultItems({
			scopeKey: "card-picker-test",
			accountId: ACCOUNT_ID,
			tenantId: TENANT_ID,
			conversationId: CONV_ID,
		});
		return React.createElement(
			"div",
			null,
			React.createElement(m.TeamBridgeVaultStrip, {
				items: hook.items,
				onRemove: hook.remove,
			}),
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					listVaults: async () => ({
						vaults: [
							{
								id: VAULT_A,
								scope: "manual",
								name: "Finance",
								tenant_id: TENANT_ID,
								state: "active",
								item_count: 3,
							},
						],
					}),
					listItems: async () => ({
						items: [
							{
								id: ITEM_1,
								vault_id: VAULT_A,
								name: "Cloud Card",
								kind: "payment_card",
								availability: "available",
								payment_card: SAMPLE_CARD_METADATA,
							},
							{
								id: ITEM_FROZEN,
								vault_id: VAULT_A,
								name: "Ops Card",
								kind: "payment_card",
								availability: "available",
								payment_card: {
									...SAMPLE_CARD_METADATA,
									last4: "8888",
									card_status: "frozen",
								},
							},
							{
								id: ITEM_CANCELED,
								vault_id: VAULT_A,
								name: "Old Travel Card",
								kind: "payment_card",
								availability: "available",
								payment_card: {
									...SAMPLE_CARD_METADATA,
									last4: "1111",
									card_status: "canceled",
								},
							},
						],
					}),
				},
				isStaged: hook.has,
				onSelectItem: (item) => hook.add(item),
			}),
		);
	}

	const view = await mount(React.createElement(Harness));
	const trigger = view.host.querySelector("[data-vault-share-trigger]");
	await act(async () => {
		trigger.click();
	});
	await flushMicrotasks();

	const vaultBtn = document.body.querySelector(
		`[data-vault-picker-vault='${VAULT_A}']`,
	);
	assert.ok(vaultBtn);
	await act(async () => {
		vaultBtn.click();
	});
	await flushMicrotasks();

	const activeRow = document.body.querySelector(
		`[data-vault-picker-item='${ITEM_1}']`,
	);
	const frozenRow = document.body.querySelector(
		`[data-vault-picker-item='${ITEM_FROZEN}']`,
	);
	const canceledRow = document.body.querySelector(
		`[data-vault-picker-item='${ITEM_CANCELED}']`,
	);
	assert.ok(activeRow && frozenRow && canceledRow);

	assert.equal(activeRow.disabled, false);
	assert.match(activeRow.textContent ?? "", VIRTUAL_CARD_RE);
	assert.match(activeRow.textContent ?? "", CARD_MASKED_4242_RE);

	assert.equal(frozenRow.disabled, false);
	assert.match(frozenRow.textContent ?? "", CARD_FROZEN_RE);
	assert.match(frozenRow.textContent ?? "", CARD_MASKED_8888_RE);

	assert.equal(canceledRow.disabled, true);
	assert.match(canceledRow.textContent ?? "", CANCELED_CARDS_RE);

	// Select active virtual card -> staged chip renders Cloud Card · •••• 4242 + Virtual card
	await act(async () => {
		activeRow.click();
	});
	await flushMicrotasks();

	const chip = view.host.querySelector(`[data-vault-staged-chip='${ITEM_1}']`);
	assert.ok(chip, "selected virtual card must appear in TeamBridgeVaultStrip");
	assert.equal(
		chip.querySelector("[data-vault-staged-last4='4242']")?.textContent,
		"•••• 4242",
	);
	assert.equal(
		chip.querySelector("[data-vault-staged-sep]")?.textContent,
		"·",
		"D3: middot separator must sit outside the dir=ltr span for RTL order",
	);
	assert.match(chip.textContent ?? "", CLOUD_CARD_RE);
	assert.match(chip.textContent ?? "", VIRTUAL_CARD_RE);
	// Wire refs stay strictly {vault_id, item_id}
	assert.deepEqual(hook.toWireRefs(), [{ vault_id: VAULT_A, item_id: ITEM_1 }]);

	await view.unmount();
});

test("VaultCredentialPill freeze concurrency: blocks double-click, fences pre-freeze loadStatus, handles drag-out pointerup, and clears stale error on focus refresh", async () => {
	// 1. Double-click guard (MAJOR-1) + pre-freeze loadStatus fence (MAJOR-1)
	let statusCalls = 0;
	let resolveSlowStatus = null;
	let freezeCalls = 0;
	let resolveFreeze = null;

	const fetchStatus = () => {
		statusCalls += 1;
		if (statusCalls === 1) {
			return Promise.resolve({
				state: "available",
				name: "Cloud Card",
				kind: "payment_card",
				payment_card: SAMPLE_CARD_METADATA,
			});
		}
		// Focus refresh started before freeze commits; resolves AFTER freeze succeeds.
		return new Promise((resolve) => {
			resolveSlowStatus = resolve;
		});
	};
	const freezeCard = () => {
		freezeCalls += 1;
		return new Promise((resolve) => {
			resolveFreeze = resolve;
		});
	};

	const view = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_1,
			fetchStatus,
			freezeCard,
			openExternal: (url) => openedUrls.push(url),
			now: () => FIXED_NOW,
		}),
	);

	// Trigger a slow window focus refresh BEFORE freezing
	await act(async () => {
		window.dispatchEvent(new Event("focus"));
	});
	assert.equal(statusCalls, 2);

	// Tap 1 -> confirming; press inside confirm group and release outside (MAJOR-4)
	await act(async () => {
		view.host.querySelector("[data-vault-card-freeze='idle']").click();
	});
	const confirmGroup = view.host.querySelector(
		"[data-vault-card-freeze-confirm-group]",
	);
	await act(async () => {
		confirmGroup.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		// Simulate cursor dragging outside and releasing on window
		window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
	});
	// Blur after drag-out release MUST dismiss confirming state cleanly
	await act(async () => {
		view.host
			.querySelector("[data-vault-card-freeze-cancel]")
			.dispatchEvent(
				new FocusEvent("focusout", { bubbles: true, relatedTarget: null }),
			);
	});
	assert.ok(
		view.host.querySelector("[data-vault-card-freeze='idle']"),
		"MAJOR-4: window mouseup after drag-out must release pointerInConfirmRef so blur dismisses confirm",
	);

	// Re-open confirm and double-click Confirm freeze synchronously (MAJOR-1)
	await act(async () => {
		view.host.querySelector("[data-vault-card-freeze='idle']").click();
	});
	const confirmBtn = view.host.querySelector(
		"[data-vault-card-freeze-confirm]",
	);
	await act(async () => {
		confirmBtn.click();
		confirmBtn.click();
	});
	assert.equal(
		freezeCalls,
		1,
		"MAJOR-1: synchronous double-click must only issue one freezeCard request",
	);

	// Freeze resolves cleanly -> card_frozen
	await act(async () => {
		resolveFreeze({ card_status: "frozen", state: null });
	});
	await flushMicrotasks();
	assert.ok(
		view.host.querySelector("[data-vault-pill='card_frozen']"),
		"freeze success transitions pill to card_frozen",
	);

	// Pre-freeze focus loadStatus resolves stale active AFTER freeze -> MUST NOT clobber!
	await act(async () => {
		resolveSlowStatus({
			state: "available",
			name: "Cloud Card",
			kind: "payment_card",
			payment_card: SAMPLE_CARD_METADATA,
		});
	});
	await flushMicrotasks();
	assert.ok(
		view.host.querySelector("[data-vault-pill='card_frozen']"),
		"MAJOR-1: stale pre-freeze loadStatus must not overwrite card_frozen back to card_active",
	);
	await view.unmount();

	// 2. MAJOR-3 / D2: loadStatus moving away from card_active clears visible red freeze error
	let nextStatus = {
		state: "available",
		name: "Cloud Card",
		kind: "payment_card",
		payment_card: SAMPLE_CARD_METADATA,
	};
	const staleErrView = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_1,
			fetchStatus: async () => nextStatus,
			freezeCard: async () => {
				throw new Error("temporary failure");
			},
			now: () => FIXED_NOW,
		}),
	);
	await act(async () => {
		staleErrView.host.querySelector("[data-vault-card-freeze='idle']").click();
	});
	await act(async () => {
		staleErrView.host.querySelector("[data-vault-card-freeze-confirm]").click();
	});
	await flushMicrotasks();
	assert.equal(
		staleErrView.host
			.querySelector("[data-vault-card-live]")
			?.className.includes("text-danger"),
		true,
	);
	// User freezes card in Console and returns -> focus refresh updates to card_frozen
	nextStatus = {
		state: "available",
		name: "Cloud Card",
		kind: "payment_card",
		payment_card: { ...SAMPLE_CARD_METADATA, card_status: "frozen" },
	};
	await act(async () => {
		window.dispatchEvent(new Event("focus"));
	});
	await flushMicrotasks();
	assert.ok(staleErrView.host.querySelector("[data-vault-pill='card_frozen']"));
	const clearedLive = staleErrView.host.querySelector("[data-vault-card-live]");
	assert.equal(clearedLive?.textContent, "");
	assert.equal(clearedLive?.className.includes("text-danger"), false);
	await staleErrView.unmount();
});

test("VaultCredentialPill freeze terminal/non-disclosing transitions: 403 vault_frozen, vault_no_access, 200 canceled, and 409 card_canceled", async () => {
	// 1. 403 vault_frozen -> transitions to non-disclosing Vault frozen (no 4242)
	const vaultFrozenView = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_1,
			fetchStatus: async () => ({
				state: "available",
				name: "Cloud Card",
				kind: "payment_card",
				payment_card: SAMPLE_CARD_METADATA,
			}),
			freezeCard: async () => {
				throw { status: 403, code: "vault_frozen" };
			},
			now: () => FIXED_NOW,
		}),
	);
	await act(async () => {
		vaultFrozenView.host
			.querySelector("[data-vault-card-freeze='idle']")
			.click();
	});
	await act(async () => {
		vaultFrozenView.host
			.querySelector("[data-vault-card-freeze-confirm]")
			.click();
	});
	await flushMicrotasks();
	const vfPill = vaultFrozenView.host.querySelector(
		"[data-vault-pill='frozen']",
	);
	assert.ok(
		vfPill,
		"MAJOR-2: 403 vault_frozen must transition to Vault frozen",
	);
	assert.equal(vfPill.textContent.includes("4242"), false);
	await vaultFrozenView.unmount();

	// 2. 403 vault_no_access -> transitions to non-disclosing no_access (no 4242)
	const noAccessView = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_1,
			fetchStatus: async () => ({
				state: "available",
				name: "Cloud Card",
				kind: "payment_card",
				payment_card: SAMPLE_CARD_METADATA,
			}),
			freezeCard: async () => {
				throw { status: 403, code: "vault_no_access" };
			},
			now: () => FIXED_NOW,
		}),
	);
	await act(async () => {
		noAccessView.host.querySelector("[data-vault-card-freeze='idle']").click();
	});
	await act(async () => {
		noAccessView.host.querySelector("[data-vault-card-freeze-confirm]").click();
	});
	await flushMicrotasks();
	const naPill = noAccessView.host.querySelector(
		"[data-vault-pill='no_access']",
	);
	assert.ok(
		naPill,
		"MAJOR-2: 403 vault_no_access must transition to no_access",
	);
	assert.equal(naPill.textContent.includes("4242"), false);
	await noAccessView.unmount();

	// 3. 200 OK returning card_status: "canceled" -> card_canceled + clears Freezing…
	const okCanceledView = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_1,
			fetchStatus: async () => ({
				state: "available",
				name: "Cloud Card",
				kind: "payment_card",
				payment_card: SAMPLE_CARD_METADATA,
			}),
			freezeCard: async () => ({ card_status: "canceled" }),
			now: () => FIXED_NOW,
		}),
	);
	await act(async () => {
		okCanceledView.host
			.querySelector("[data-vault-card-freeze='idle']")
			.click();
	});
	await act(async () => {
		okCanceledView.host
			.querySelector("[data-vault-card-freeze-confirm]")
			.click();
	});
	await flushMicrotasks();
	assert.ok(
		okCanceledView.host.querySelector("[data-vault-pill='card_canceled']"),
		"MAJOR-2: 200 OK with card_status=canceled must transition to card_canceled",
	);
	assert.equal(
		okCanceledView.host.querySelector("[data-vault-card-live]")?.textContent,
		"",
		"MAJOR-2: card_canceled must clear Freezing… announcement",
	);
	await okCanceledView.unmount();

	// 4. 409 card_canceled -> card_canceled + clears Freezing…
	const errCanceledView = await mount(
		React.createElement(m.VaultCredentialPill, {
			vaultId: VAULT_A,
			itemId: ITEM_1,
			fetchStatus: async () => ({
				state: "available",
				name: "Cloud Card",
				kind: "payment_card",
				payment_card: SAMPLE_CARD_METADATA,
			}),
			freezeCard: async () => {
				throw { status: 409, code: "card_canceled" };
			},
			now: () => FIXED_NOW,
		}),
	);
	await act(async () => {
		errCanceledView.host
			.querySelector("[data-vault-card-freeze='idle']")
			.click();
	});
	await act(async () => {
		errCanceledView.host
			.querySelector("[data-vault-card-freeze-confirm]")
			.click();
	});
	await flushMicrotasks();
	assert.ok(
		errCanceledView.host.querySelector("[data-vault-pill='card_canceled']"),
	);
	assert.equal(
		errCanceledView.host.querySelector("[data-vault-card-live]")?.textContent,
		"",
		"MAJOR-2: 409 card_canceled must clear Freezing… live announcement",
	);
	await errCanceledView.unmount();
});
