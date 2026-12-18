#!/usr/bin/env node
/**
 * Targeted DOM + unit tests for Settings -> Computer (`ComputerSettingsSection`),
 * `ComputerShortcutGroup` permissions deep-link, and `computer:menu-action`
 * `"permissions"` routing under the blanket access + blocklist model.
 */

import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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
	HTMLInputElement: domWindow.HTMLInputElement,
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
const outDir = mkdtempSync(join(cacheBase, "lo-computer-settings-test-"));

after(() => {
	domWindow.close();
	for (const [key, descriptor] of savedGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
	rmSync(outDir, { recursive: true, force: true });
});

async function loadBundle() {
	const outFile = join(outDir, "computer-settings-bundle.mjs");
	const uiStub = join(outDir, "ui-stub.mjs");
	const useLocaleStub = join(outDir, "use-locale-stub.mjs");
	const lucideStub = join(outDir, "lucide-stub.mjs");
	writeFileSync(
		uiStub,
		[
			'import { createElement as h } from "react";',
			'export const Badge = ({ children, variant, ...rest }) => h("span", { "data-variant": variant, ...rest }, children);',
			'export const Button = ({ children, variant, size, type = "button", ...rest }) => h("button", { type, "data-variant": variant, "data-size": size, ...rest }, children);',
			'import {forwardRef} from "react"; export const Input = forwardRef((props,ref) => h("input", {...props,ref}));',
			'export const Table = (props) => h("table", props);',
			'export const Disclosure = ({summary,open,onOpenChange,children}) => h("div",null,h("button",{type:"button","data-test-disclosure":"",onClick:()=>onOpenChange(!open)},summary),open && children);',
			'export const Label = ({ children, ...rest }) => h("label", rest, children);',
			'export const Switch = ({ checked, onCheckedChange, ...rest }) => h("button", { type: "button", role: "switch", "aria-checked": Boolean(checked), onClick: () => onCheckedChange?.(!checked), ...rest });',
		].join("\n"),
	);
	writeFileSync(useLocaleStub, 'export const useI18nLocale = () => "en";\n');
	writeFileSync(
		lucideStub,
		[
			'import { createElement as h } from "react";',
			'const Icon = (props) => h("svg", { "aria-hidden": "true", ...props });',
			"export const Monitor = Icon;",
			"export const ShieldCheck = Icon;",
		].join("\n"),
	);

	await esbuild.build({
		stdin: {
			contents: [
				'export * from "./src/renderer/src/features/settings/components/computer-settings-section";',
				'export * from "./src/renderer/src/features/settings/components/computer-shortcut-group";',
				'export * from "./src/renderer/src/features/settings/settings-dialog-store";',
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
			"@shared/components/ui/disclosure": uiStub,
			"@shared/components/ui": uiStub,
			"@shared/i18n/use-locale": useLocaleStub,
			"@shared/i18n": join(REPO_ROOT, "src/i18n"),
			"@shared": join(REPO_ROOT, "src/renderer/src/shared"),
			"lucide-react": lucideStub,
		},
	});

	return await import(pathToFileURL(outFile).href);
}

const mod = await loadBundle();
await mod.setLocale("en");

function setInputValue(input, nextValue) {
	const descriptor = Object.getOwnPropertyDescriptor(
		domWindow.HTMLInputElement.prototype,
		"value",
	);
	descriptor.set.call(input, nextValue);
	input.dispatchEvent(new domWindow.Event("input", { bubbles: true }));
	input.dispatchEvent(new domWindow.Event("change", { bubbles: true }));
}

async function mountSection(apiOverrides = {}) {
	let blocked = [...(apiOverrides.initialBlocked ?? [])];
	const availableApps = apiOverrides.availableApps ?? [
		{ appId: "com.tinyspeck.slackmacgap", name: "Slack", running: true },
		{ appId: "com.apple.Safari", name: "Safari", running: false },
		{ appId: "com.apple.Terminal", name: "Terminal", running: false },
		{ appId: "com.1password.1password", name: "1Password", running: true },
		{
			appId: "com.apple.keychainaccess",
			name: "Keychain Access",
			running: false,
		},
		{
			appId: "com.apple.systempreferences",
			name: "System Settings",
			running: false,
		},
	];
	const addCalls = [];
	const removeCalls = [];

	const computerApi = {
		getStatus: async () => ({
			available: true,
			running: true,
			platform: "darwin",
			permissions: apiOverrides.permissions ?? {
				accessibility: "denied",
				screen_recording: "granted",
				microphone: "granted",
				input: "granted",
			},
		}),
		onStatus: () => () => {},
		approveAndGuide: async () => ({
			missingPermissions: [],
			permissions: {
				accessibility: "granted",
				screen_recording: "granted",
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
		getBlocklist: async () => {
			if (apiOverrides.getBlocklistError) {
				return {
					blockedApps: blocked,
					availableApps,
					hardDeniedApps: ["com.apple.systempreferences"],
					error: apiOverrides.getBlocklistError,
				};
			}
			return {
				blockedApps: [...blocked],
				availableApps,
				hardDeniedApps: ["com.apple.systempreferences"],
			};
		},
		addBlockedApp: async (appId) => {
			addCalls.push(appId);
			if (apiOverrides.addResult) {
				return apiOverrides.addResult;
			}
			const norm = appId.trim().toLowerCase();
			if (!blocked.includes(norm)) {
				blocked = [...blocked, norm].sort();
			}
			return { ok: true, blockedApps: [...blocked] };
		},
		removeBlockedApp: async (appId) => {
			removeCalls.push(appId);
			if (apiOverrides.removeResult) {
				return apiOverrides.removeResult;
			}
			const norm = appId.trim().toLowerCase();
			blocked = blocked.filter((id) => id !== norm);
			return { ok: true, blockedApps: [...blocked] };
		},
		...apiOverrides.computerApi,
	};

	domWindow.api = {
		computer: computerApi,
		windowChrome: { facts: () => ({ platform: "mac" }) },
	};

	const container = domWindow.document.createElement("div");
	domWindow.document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(h(mod.ComputerSettingsSection));
		await Promise.resolve();
		await Promise.resolve();
	});

	return {
		container,
		addCalls,
		removeCalls,
		unmount: async () => {
			await act(async () => {
				root.unmount();
			});
			container.remove();
		},
	};
}

test("ComputerSettingsSection: renders search annotations, OS permissions card, empty state, and Always protected callout", async () => {
	const view = await mountSection();
	try {
		const root = view.container.querySelector(
			'[data-search-section="computer"]',
		);
		assert.ok(root, "section root must carry data-search-section='computer'");
		assert.equal(root.getAttribute("data-search-section-label"), "Computer");

		assert.ok(
			view.container.querySelector('[data-search-row="computer.permissions"]'),
		);
		assert.ok(
			view.container.querySelector('[data-search-row="computer.blocklist"]'),
		);

		// OS permissions card is mounted and OS-only.
		const permCard = view.container.querySelector(
			"[data-computer-permission-card]",
		);
		assert.ok(permCard, "OS permission handoff card must render");
		assert.equal(
			view.container.querySelector("[data-computer-permission-scope]"),
			null,
		);

		assert.ok(
			view.container
				.querySelector("[data-computer-blocklist-empty]")
				.textContent.includes("blocked any apps"),
		);
		assert.equal(
			view.container.querySelector("[data-computer-blocklist-suggestion]"),
			null,
		);
		assert.equal(
			view.container.querySelector("[data-computer-permission-os-subtitle]"),
			null,
		);
		assert.ok(permCard.textContent.includes("Grant system permissions once"));
		// Always protected callout is present and lists protected categories.
		const protectedNote = view.container.querySelector(
			"[data-computer-blocklist-protected]",
		);
		assert.ok(protectedNote?.textContent.includes("Always protected"));
		assert.ok(protectedNote?.textContent.includes("1Password"));
		assert.ok(protectedNote?.textContent.includes("system settings"));
	} finally {
		await view.unmount();
	}
});

const repairStatus = {
	available: true,
	running: true,
	platform: "darwin",
	capabilities: ["permissions_guide", "accessibility_repair"],
	permissions: { accessibility: "denied", screen_recording: "denied" },
};

test("Computer Settings: recovery uses only the managed guide, keeps retry, and follows the live grant", async () => {
	const calls = [];
	let notify;
	const view = await mountSection({
		computerApi: {
			usesDeviceControlPane: true,
			getStatus: async () => repairStatus,
			onStatus: (listener) => {
				notify = listener;
				return () => {};
			},
			approveAndGuide: async (request) => {
				calls.push(request);
				if (calls.length === 1) throw new Error("Unavailable");
				return {
					missingPermissions: ["accessibility"],
					permissions: repairStatus.permissions,
					guideOpened: false,
					guidePermission: null,
					ready: false,
					errorCode: "guide_failed",
				};
			},
			openPermissionsGuide: async (request) => {
				calls.push(request);
				if (calls.length === 3) return undefined;
				return { permission: "accessibility", opened: true, state: "denied" };
			},
		},
	});
	try {
		const find = (name) =>
			view.container.querySelector(`[data-computer-permission-${name}]`);
		const hint = () => find("repair-hint")?.textContent;
		assert.deepEqual(calls, [], "a status check alone never opens a guide");
		assert.ok(
			find("badge").textContent.includes("Device Control and Data Access"),
		);
		assert.equal(
			hint(),
			"Already switched on? Select “Set up permissions”, then “Repair access…” in the guide.",
		);
		assert.equal(find("scope"), null);
		await act(async () => find("cta").click());
		assert.ok(find("error").textContent.includes("unavailable"));
		assert.equal(find("cta").disabled, false);
		await act(async () => find("cta").click());
		assert.ok(
			find("guide-unavailable").textContent.includes(
				"Device Control and Data Access",
			),
		);
		assert.ok(hint().includes("Reopen settings guide"));
		await act(async () => find("reopen").click());
		assert.ok(find("guide-unavailable"), "unconfirmed reopen is not success");
		await act(async () => find("reopen").click());
		assert.equal(find("guide-unavailable"), null);
		assert.ok(find("waiting"));
		assert.ok(hint().includes("Repair access…"));
		await act(async () =>
			notify({
				...repairStatus,
				permissions: { ...repairStatus.permissions, accessibility: "granted" },
			}),
		);
		assert.equal(
			find("badge").getAttribute("data-computer-permission-granted"),
			"true",
		);
		assert.ok(find("summary").textContent.includes("Granted"));
		for (const name of ["repair-hint", "cta", "reopen", "waiting", "error"]) {
			assert.equal(find(name), null, name);
		}
		assert.ok(find("screenshots"), "optional screenshots remain independent");
		assert.deepEqual(calls, [
			{ requiredPermissions: ["accessibility"] },
			{ requiredPermissions: ["accessibility"] },
			{ permission: "accessibility", open: true },
			{ permission: "accessibility", open: true },
		]);
	} finally {
		await view.unmount();
	}
});

test("Computer Settings: recovery requires an explicit denial from a running Mac helper with repair support", async () => {
	let notify;
	const view = await mountSection({
		computerApi: {
			getStatus: async () => null,
			onStatus: (listener) => {
				notify = listener;
				return () => {};
			},
		},
	});
	try {
		const hint = () =>
			view.container.querySelector("[data-computer-permission-repair-hint]");
		assert.equal(hint(), null);
		await act(async () => notify(repairStatus));
		assert.ok(hint(), "older macOS can also have a repair-capable helper");
		for (const overrides of [
			{ capabilities: ["permissions_guide"] },
			{ capabilities: undefined },
			{ platform: "linux" },
			{ platform: "win32" },
			{ running: false },
			{ permissions: null },
			...[
				"unknown",
				"not_determined",
				"restricted",
				"unsupported",
				"granted",
			].map((accessibility) => ({
				permissions: { accessibility, screen_recording: "denied" },
			})),
		]) {
			await act(async () => notify({ ...repairStatus, ...overrides }));
			assert.equal(hint(), null, JSON.stringify(overrides));
		}
	} finally {
		await view.unmount();
	}
});

test("ComputerSettingsSection: only exact or picked apps can be blocked, including keyboard focus and feedback", async () => {
	const view = await mountSection();
	const get = (selector) => view.container.querySelector(selector);
	const input = get("[data-computer-blocklist-input]");
	const type = async (value) => act(async () => setInputValue(input, value));
	const submit = async () =>
		act(async () => {
			input.form.dispatchEvent(
				new domWindow.Event("submit", { bubbles: true, cancelable: true }),
			);
		});
	try {
		assert.equal(input.getAttribute("aria-expanded"), "false");
		for (const text of [
			"my banking app",
			"sa",
			"unknown.app",
			"1Password",
			"Keychain Access",
			"System Settings",
		]) {
			await type(text);
			await submit();
			assert.deepEqual(view.addCalls, []);
			if (["1Password", "Keychain Access", "System Settings"].includes(text)) {
				assert.ok(
					get("[data-computer-blocklist-suggestion]").textContent.includes(
						"Always protected",
					),
				);
				assert.equal(get("[data-computer-blocklist-pick]"), null);
			}
		}
		await type("sl");
		assert.equal(input.getAttribute("aria-expanded"), "true");
		const pressEscape = () =>
			input.dispatchEvent(
				new domWindow.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
		await act(async () => {
			assert.equal(pressEscape(), false);
		});
		assert.equal(input.value, "");
		assert.equal(pressEscape(), true);
		await type("sl");
		assert.ok(
			get("[data-computer-blocklist-suggestion]").textContent.includes(
				"Running",
			),
		);
		await act(async () => get("[data-computer-blocklist-pick]").click());
		assert.equal(input.value, "");
		assert.equal(get("[data-computer-blocklist-count]").textContent, "1");
		assert.equal(
			get("[data-computer-blocklist-status]").textContent,
			"Slack blocked",
		);
		assert.equal(
			get("[data-computer-blocklist-item]").querySelector('[dir="ltr"]'),
			null,
		);
		await type("Slack");
		await submit();
		assert.ok(
			get("[data-computer-blocklist-suggestion]").textContent.includes(
				"Already blocked",
			),
		);
		assert.deepEqual(view.addCalls, ["com.tinyspeck.slackmacgap"]);
		const remove = get("[data-computer-blocklist-remove]");
		remove.focus();
		await act(async () => remove.click());
		assert.ok(
			domWindow.document.activeElement === input,
			"focus returns to search after unblock",
		);
		assert.equal(
			get("[data-computer-blocklist-status]").textContent,
			"Slack unblocked",
		);
		assert.equal(get("[data-computer-blocklist-custom]"), null);
		await act(async () => get("[data-test-disclosure]").click());
		const custom = get("[data-computer-blocklist-custom]");
		for (const id of [
			"my banking app",
			"sa",
			"com.foo\u200b.bar",
			"1password.exe",
			"org.custom.financeapp",
		]) {
			await act(async () => setInputValue(custom, id));
			await act(async () => {
				custom.form.dispatchEvent(
					new domWindow.Event("submit", { bubbles: true, cancelable: true }),
				);
			});
		}
		assert.deepEqual(view.addCalls, [
			"com.tinyspeck.slackmacgap",
			"org.custom.financeapp",
		]);
		assert.equal(get('bdi[dir="ltr"]').textContent, "org.custom.financeapp");
		assert.ok(
			get("[data-computer-blocklist-item]").textContent.includes(
				"App not found",
			),
		);
		assert.equal(
			mod.findAppByExactName(
				[
					{ name: "mail", appId: "a" },
					{ name: "Mail", appId: "b" },
				],
				"Mail",
			),
			undefined,
		);
	} finally {
		await view.unmount();
	}
});

test("ComputerSettingsSection: a display name with an invisible mark matches what is typed, and a forbidden id never reaches IPC", async () => {
	// WhatsApp's display name on macOS really does begin with U+200E. Compared
	// as is, typing `WhatsApp` matched nothing and the text was stored as an
	// app id that blocks no app.
	const WHATSAPP = "net.whatsapp.whatsapp";
	const view = await mountSection({
		availableApps: [
			{
				appId: "net.whatsapp.WhatsApp",
				name: "\u200eWhatsApp",
				running: false,
			},
			{ appId: "com.apple.Safari", name: "Safari", running: false },
		],
	});
	const input = view.container.querySelector("[data-computer-blocklist-input]");
	const form = view.container.querySelector("[data-computer-blocklist-form]");
	const submit = async (text) => {
		await act(async () => {
			setInputValue(input, text);
			await Promise.resolve();
		});
		await act(async () => {
			form.dispatchEvent(
				new domWindow.Event("submit", { bubbles: true, cancelable: true }),
			);
			await Promise.resolve();
		});
	};
	const remove = async (id) => {
		await act(async () => {
			view.container
				.querySelector(`[data-computer-blocklist-remove="${id}"]`)
				.click();
			await Promise.resolve();
		});
	};
	try {
		assert.ok(input && form);

		// Substring filter: part of the name finds the app.
		await act(async () => {
			setInputValue(input, "whats");
			await Promise.resolve();
		});
		assert.ok(
			view.container.querySelector(
				`[data-computer-blocklist-suggestion="${WHATSAPP}"]`,
			),
			"typing part of the name lists the app",
		);
		assert.equal(
			view.container.querySelector("[data-computer-blocklist-no-matches]"),
			null,
		);

		assert.equal(
			view.container
				.querySelector("[data-computer-blocklist-pick]")
				.getAttribute("aria-label"),
			"Block WhatsApp",
		);
		// Exact name, typed: Block resolves to the bundle id.
		await submit("WhatsApp");
		assert.deepEqual(view.addCalls, [WHATSAPP]);
		assert.equal(input.value, "");
		assert.ok(
			view.container.querySelector(
				`[data-computer-blocklist-item="${WHATSAPP}"]`,
			),
		);

		// Exact name, pasted with its mark: the same app, not an invalid id.
		await remove(WHATSAPP);
		await submit("\u200eWhatsApp");
		assert.deepEqual(view.addCalls, [WHATSAPP, WHATSAPP]);
		assert.equal(
			view.container.querySelector("[data-computer-blocklist-error]"),
			null,
		);

		// Free text that is not an app's name and breaks the id rule is refused
		// by the picker: no matching app and no IPC call.
		for (const forbidden of [
			"\u200eSignal",
			"com.foo\u200b.bar",
			"a".repeat(257),
		]) {
			await submit(forbidden);
			assert.equal(view.addCalls.length, 2, JSON.stringify(forbidden));
			assert.ok(
				view.container.querySelector("[data-computer-blocklist-no-matches]"),
			);
		}
	} finally {
		await view.unmount();
	}

	// The two helpers the form is built on, directly.
	const apps = [{ appId: "net.whatsapp.WhatsApp", name: "\u200eWhatsApp" }];
	assert.equal(
		mod.findAppByExactName(apps, " whatsapp ")?.appId,
		apps[0].appId,
	);
	assert.equal(mod.findAppByExactName(apps, "whats"), undefined);
	assert.equal(mod.findAppByExactName(apps, "\u200e"), undefined);
	assert.deepEqual(
		mod.filterAvailableBlocklistApps(apps, new Set(), "ATSAPP"),
		apps,
	);

	// The repair end of the same defect: a file that already holds such an
	// entry lists it under the "paused" notice, and Remove hands main the entry
	// exactly as stored, which is what main matches it by.
	const STORED = "\u200ewhatsapp";
	const repairView = await mountSection({
		initialBlocked: ["com.apple.safari", STORED],
		getBlocklistError: "policy_corrupt",
	});
	try {
		assert.ok(
			repairView.container
				.querySelector("[data-computer-blocklist-error]")
				?.textContent.includes("access is paused"),
		);
		const removeBtn = repairView.container.querySelector(
			`[data-computer-blocklist-remove="${STORED}"]`,
		);
		assert.ok(removeBtn, "the malformed entry has its own Remove button");
		assert.match(repairView.container.textContent, /Invalid entry/);
		assert.equal(
			repairView.container.querySelector(
				'[data-computer-blocklist-remove="com.apple.safari"]',
			).disabled,
			true,
		);
		assert.ok(
			!repairView.container.querySelector("[data-computer-permission-ready]"),
		);
		await act(async () => {
			removeBtn.click();
			await Promise.resolve();
		});
		assert.deepEqual(repairView.removeCalls, [STORED]);
		assert.equal(
			repairView.container.querySelector(
				`[data-computer-blocklist-item="${STORED}"]`,
			),
			null,
		);
		assert.equal(
			repairView.container.querySelector("[data-computer-blocklist-error]"),
			null,
			"a successful repair clears the notice",
		);
	} finally {
		await repairView.unmount();
	}
});

test("ComputerSettingsSection: failed load retries; policy failure persists without ready, empty or automatic reset", async () => {
	let reads = 0;
	const resets = [];
	const base = { blockedApps: [], availableApps: [], hardDeniedApps: [] };
	const view = await mountSection({
		permissions: { accessibility: "granted", screen_recording: "denied" },
		computerApi: {
			getBlocklist: async () => {
				reads++;
				if (reads === 1) throw new Error("unavailable");
				return reads === 2
					? { ...base, error: "policy_denied", resetRevision: "r1" }
					: base;
			},
			resetBlocklist: async (revision) => {
				resets.push(revision);
				return true;
			},
		},
	});
	const get = (selector) => view.container.querySelector(selector);
	try {
		assert.match(get('[role="alert"]').textContent, /Could not load/);
		assert.ok(!get("[data-computer-blocklist-empty]"));
		await act(async () => get("[data-computer-blocklist-retry]").click());
		assert.match(get('[role="alert"]').textContent, /access is paused/);
		assert.ok(!get("[data-computer-permission-ready]"));
		assert.ok(!get("[data-computer-blocklist-empty]"));
		assert.ok(!get("[data-computer-blocklist-input]"));
		await act(async () => get("[data-computer-blocklist-reset]").click());
		assert.deepEqual(resets, []);
		assert.ok(view.container.textContent.includes("backup"));
		await act(async () => get("[data-computer-blocklist-confirm]").click());
		assert.deepEqual(resets, ["r1"]);
		assert.ok(get("[data-computer-blocklist-empty]"));
		assert.ok(!get('[role="alert"]'));
		assert.ok(
			!view.container.textContent.includes("Grant system permissions once"),
		);
		assert.ok(
			view.container.textContent.includes("Screen Recording is optional"),
		);
		assert.ok(get("[data-computer-permission-screenshots]"));
		assert.ok(!get("[data-computer-permission-cta]"));
	} finally {
		await view.unmount();
	}
});

test("ComputerSettingsSection: surfaces corrupt policy and save errors via role=alert", async () => {
	const corruptView = await mountSection({
		getBlocklistError: "policy_corrupt",
	});
	try {
		const err = corruptView.container.querySelector(
			"[data-computer-blocklist-error]",
		);
		assert.equal(err?.getAttribute("role"), "alert");
		assert.ok(err?.textContent.includes("access is paused"));
	} finally {
		await corruptView.unmount();
	}

	const saveFailView = await mountSection({
		addResult: {
			ok: false,
			blockedApps: [],
			errorCode: "policy_write_failed",
		},
	});
	try {
		await act(async () =>
			setInputValue(
				saveFailView.container.querySelector("[data-computer-blocklist-input]"),
				"sa",
			),
		);
		const pickBtn = saveFailView.container.querySelector(
			'[data-computer-blocklist-pick="com.apple.safari"]',
		);
		assert.ok(pickBtn);
		await act(async () => {
			pickBtn.click();
			await Promise.resolve();
		});
		const err = saveFailView.container.querySelector(
			"[data-computer-blocklist-error]",
		);
		assert.ok(err?.textContent.includes("Could not update your blocked apps"));
	} finally {
		await saveFailView.unmount();
	}
});

test("ComputerShortcutGroup links to Settings -> Computer and app.tsx routes permissions menu action to panel 'computer'", async () => {
	const shortcutState = {
		enabled: false,
		value: "",
		display: "",
		status: "unavailable",
		deliveryVerified: false,
	};
	domWindow.api = {
		computer: {
			getStatus: async () => ({
				available: true,
				running: true,
				platform: "darwin",
				permissions: { accessibility: "granted" },
			}),
			// Every method `ComputerShortcutGroup` calls, by its preload name and
			// with the preload's `ComputerShortcutState` shape; the component's
			// mount effect calls the first three unconditionally.
			onStatusChanged: () => () => {},
			getShortcut: async () => shortcutState,
			onShortcutChanged: () => () => {},
			validateShortcut: async () => ({
				ok: true,
				status: "unavailable",
				normalized: "",
				display: "",
			}),
			saveShortcut: async () => shortcutState,
			testShortcut: async () => ({ delivered: false, state: shortcutState }),
		},
		windowChrome: { facts: () => ({ platform: "mac" }) },
	};
	mod.closeSettingsDialog();
	const container = domWindow.document.createElement("div");
	domWindow.document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(h(mod.ComputerShortcutGroup));
			await Promise.resolve();
		});
		// Must NOT embed the permission handoff card directly inside Shortcuts.
		assert.equal(
			container.querySelector("[data-computer-permission-card]"),
			null,
		);
		const link = container.querySelector(
			"[data-computer-shortcuts-permissions-link]",
		);
		assert.ok(link, "Shortcuts group must link to Settings -> Computer");
		assert.equal(link.textContent, "Open Computer settings");
		assert.ok(link.classList.contains("min-h-6"));
		assert.ok(link.classList.contains("underline"));
		await act(async () => {
			link.click();
			await Promise.resolve();
		});
		const dialogState = mod.useSettingsDialogStore.getState();
		assert.equal(dialogState.open, true);
		assert.equal(dialogState.panel, "computer");
	} finally {
		mod.closeSettingsDialog();
		await act(async () => {
			root.unmount();
		});
		container.remove();
	}

	// Verify app.tsx routes computer:menu-action "permissions" to Settings panel "computer".
	const appSource = readFileSync(
		join(REPO_ROOT, "src/renderer/src/app.tsx"),
		"utf8",
	);
	const menuIdx = appSource.indexOf("onMenuAction");
	assert.ok(menuIdx > 0, "app.tsx must wire onMenuAction");
	const menuSnippet = appSource.slice(menuIdx, menuIdx + 350);
	assert.ok(
		menuSnippet.includes('action === "permissions"') &&
			menuSnippet.includes('openSettings({ panel: "computer" })'),
		"computer:menu-action 'permissions' must route to openSettings({ panel: 'computer' })",
	);
});
