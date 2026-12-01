import assert from "node:assert/strict";
import Module from "node:module";
import { beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * RADIENT VAULT TEAM BRIDGE PILLS & COMPOSER SHARE PICKER (C4 Spec §5.2,
 * VAULT.md §10.1-10.2).
 *
 * Exercises the SHIPPED TypeScript modules (bundled with esbuild, matching
 * sibling team-bridge tests) over JSDOM and in-process transport stubs:
 *  - wire contracts (`teamBridgeVaultItemSchema`, `teamBridgeMessageSchema`,
 *    `desktopRequestSchema`, `desktopEndpoint`, closed response stripping);
 *  - `DesktopVaultApi` metadata-only client & `TeamBridgeApi.send` vault_items;
 *  - `VaultCredentialPill` (all 6 §10.2 states + unknown fallback + deep links
 *    + window-focus refresh + zero polling timers + zero plaintext leakage);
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
	vaultItemStatusSchema,
	desktopVaultListSchema,
	desktopVaultItemListSchema,
} from './src/shared/team-bridge-contract';
export {
	desktopRequestSchema,
	desktopEndpoint,
} from './src/shared/desktop-contract';
export { DesktopControlError } from './src/renderer/src/shared/api/local-operator/desktop-api';
export {
	DesktopVaultApi,
	RADIENT_VAULT_CONSOLE_URL,
	vaultItemConsoleUrl,
} from './src/renderer/src/shared/api/local-operator/vault-api';
export { TeamBridgeApi } from './src/renderer/src/shared/api/local-operator/team-bridge-api';
export {
	VaultCredentialPill,
	TeamBridgeVaultPills,
	TeamBridgeVaultSharePicker,
	TeamBridgeVaultStrip,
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
	write: false,
	external: ["@tanstack/react-query", "react", "react-dom"],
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

const PAID_TEAM_RE = /paid Team plan/i;
const TRIALS_EXCLUDED_RE = /trials excluded/i;
const LOCAL_SECRET_RE = /local secret tool/i;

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
});

test("desktopRequestSchema and desktopEndpoint wire the three metadata-only vault routes and empty-body vault_items send", () => {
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

test("VaultCredentialPill renders all 6 VAULT.md §10.2 states, external deep links, and strips secrets", async () => {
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
		const text = btn.textContent ?? "";
		assert.ok(text.includes("Prod Deploy Token"));
		assert.ok(text.includes("Token"));
		assert.ok(text.includes("Expires in 3 hours"));
		assert.equal(view.host.innerHTML.includes("DO_NOT_LEAK_PLAINTEXT"), false);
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
		const text = btn.textContent ?? "";
		assert.ok(text.includes("AWS Root Login"));
		assert.ok(text.includes("Login"));
		assert.ok(text.includes("Does not expire"));
		await view.unmount();
	}

	// 2. no_access -> opens Console item deep link (for VaultAccessRequestCard)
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
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [deepLink]);
		await view.unmount();
	}

	// 3. expired -> "<name> has expired", opens Console item deep link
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
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [deepLink]);
		await view.unmount();
	}

	// 4. frozen -> opens Console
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
		await act(async () => {
			btn.click();
		});
		assert.deepEqual(openedUrls, [deepLink]);
		await view.unmount();
	}

	// 5. not_found & unknown fallback -> non-interactive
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
		const div = view.host.querySelector("div[data-vault-pill='not_found']");
		assert.ok(div);
		assert.ok(
			(div.textContent ?? "").includes("This item is no longer available"),
		);
		assert.deepEqual(openedUrls, []);
		await view.unmount();
	}

	// 6. 403 conversation_vaults_disabled -> distinct non-interactive message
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
			"div[data-vault-pill='conversation_vaults_disabled']",
		);
		assert.ok(div);
		assert.ok(
			(div.textContent ?? "").includes(
				"Credential sharing in conversations isn't available yet",
			),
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
	const plainMsg = baseMessage({ id: "bcmsg_plain", seq: 2, body: "Hello" });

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
	await listView.unmount();

	// Thread pane (renders pill on both root and reply)
	const replyWithPill = baseMessage({
		id: "bcmsg_reply_pill",
		seq: 3,
		thread_root_id: "bcmsg_pill",
		body: "",
		vault_items: [{ kind: "vault_item", vault_id: VAULT_A, item_id: ITEM_2 }],
	});
	const threadView = await mount(
		React.createElement(m.TeamBridgeThreadPaneView, {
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
		}),
	);
	assert.equal(
		threadView.host.querySelectorAll("[data-vault-pill='available']").length,
		2,
	);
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

test("Vault share picker shows RFC-compliant paid-Team + local secret notice when signed out or ineligible", async () => {
	// Case 1: signed out (missing accountId/tenantId)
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
			"[data-vault-picker-notice='plan_required']",
		);
		assert.ok(notice);
		assert.match(notice.textContent ?? "", PAID_TEAM_RE);
		assert.match(notice.textContent ?? "", TRIALS_EXCLUDED_RE);
		assert.match(notice.textContent ?? "", LOCAL_SECRET_RE);
		await view.unmount();
	}

	// Case 2: backend returns 403 plan_required (e.g. trial or free org)
	{
		const view = await mount(
			React.createElement(m.TeamBridgeVaultSharePicker, {
				context: {
					tenantId: TENANT_ID,
					accountId: ACCOUNT_ID,
					listVaults: async () => {
						throw new m.DesktopControlError(
							403,
							"Plan required",
							undefined,
							"plan_required",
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

		const notice = document.body.querySelector(
			"[data-vault-picker-notice='plan_required']",
		);
		assert.ok(notice);
		assert.match(notice.textContent ?? "", PAID_TEAM_RE);
		assert.match(notice.textContent ?? "", LOCAL_SECRET_RE);
		await view.unmount();
	}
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
