/**
 * Floating toast receipts: borderless shared finish and reliable auto-dismiss.
 *
 * Operator report behind this file:
 *  1. The update success toast was a callout `<Alert>` reused inside
 *     `FloatingAlert`, so it painted `border` + `border-*-border` + `bg-*-wash`
 *     while carrying `data-lo-floating` and `shadow-overlay` - both a visual
 *     mismatch with the app's borderless Sonner toasts and a hole in the
 *     floating-surface guard (`floating-surface-no-border.test.mjs`).
 *  2. `FloatingAlert`'s timer effect listed `onClose` in its dependencies.
 *     Callers pass inline closures (`() => setInstallSucceeded(null)` etc.), so
 *     unrelated updater/store re-renders cancelled and restarted the countdown
 *     forever. Success durations also varied between 6 s and 8 s.
 *
 * What runs here: the SHIPPED components mounted through real React `createRoot`
 * in jsdom, driven through the shipped `window.api.updater` bridge with
 * `node:test` mock timers (no multi-second sleeps). Covered here: `onClose`
 * identity churn immunity, one-line 5 s vs fleet-line 8 s windows, completion
 * expiry while masked by an error or an earlier return branch (no resurrection),
 * manual-close timer cancellation, identical-payload fresh windows, and DOM
 * contracts for the card and corner close puck. Stylesheet rules are loaded into
 * jsdom's real CSSOM (`CSSStyleSheet` / `CSSStyleRule` / `CSSMediaRule`) and checked
 * with CSSOM `style` properties and `Element.matches` on mounted DOM - never raw
 * source-text regexes. Pixels and computed styles are verified separately in the
 * hidden Electron QA pass.
 *
 * Run via:
 *     node scripts/run-desktop-tests.mjs scripts/floating-toast-receipt.test.mjs
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/* ------------------------------------------------------------ jsdom globals */

const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
const FORCE_FROM_JSDOM = [
	"Event",
	"CustomEvent",
	"UIEvent",
	"MouseEvent",
	"PointerEvent",
	"KeyboardEvent",
	"FocusEvent",
	"InputEvent",
	"CompositionEvent",
	"HTMLElement",
	"Element",
	"Node",
	"DocumentFragment",
	"Range",
	"Selection",
	"DOMRect",
	"DOMRectReadOnly",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
];
for (const key of Object.getOwnPropertyNames(DOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis && !FORCE_FROM_JSDOM.includes(key)) continue;
	try {
		globalThis[key] = DOM.window[key];
	} catch {
		// jsdom's own accessors refuse to be read out of scope.
	}
}
globalThis.window = DOM.window;
globalThis.document = DOM.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const matchMediaStub = (query) => ({
	matches: false,
	media: query,
	onchange: null,
	addListener: () => {},
	removeListener: () => {},
	addEventListener: () => {},
	removeEventListener: () => {},
	dispatchEvent: () => false,
});
globalThis.matchMedia = matchMediaStub;
DOM.window.matchMedia = matchMediaStub;

const queuedFrames = [];
globalThis.requestAnimationFrame = (callback) => {
	queuedFrames.push(callback);
	return queuedFrames.length;
};
globalThis.cancelAnimationFrame = () => {};
const frame = () => {
	for (const callback of queuedFrames.splice(0)) callback(0);
};

const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
	value: {
		getItem: (key) => storage.get(key) ?? null,
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: (key) => storage.delete(key),
		clear: () => storage.clear(),
		key: (index) => [...storage.keys()][index] ?? null,
		get length() {
			return storage.size;
		},
	},
	configurable: true,
	writable: true,
});
DOM.window.localStorage.clear();

/* ------------------------------------------------------------ bundle (i18n preload ready) */

const ROOT = process.cwd();
const CACHE = join(ROOT, "node_modules/.cache/floating-toast-receipt");
const bundle = await build({
	stdin: {
		contents: `
			export * as floatingAlertModule from "./src/renderer/src/shared/components/common/floating-alert";
			export { Alert } from "./src/renderer/src/shared/components/ui/alert";
			export { UpdateNotification } from "./src/renderer/src/shared/components/common/update-notification";
			export { CheckForUpdatesButton } from "./src/renderer/src/shared/components/common/check-for-updates-button";
			export { UpdateErrorAlert } from "./src/renderer/src/shared/components/common/update-error-alert";
			export { useDeferredUpdatesStore, UpdateType } from "./src/renderer/src/shared/store/deferred-updates-store";
			export { useUpdateNoticeStore } from "./src/renderer/src/shared/store/update-notice-store";
			export { cn } from "./src/renderer/src/shared/lib/utils";
		`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["react", "react-dom", "react/jsx-runtime"],
	define: { "import.meta.env.DEV": "false" },
	packages: "external",
	jsx: "automatic",
	loader: { ".css": "empty" },
	alias: {
		"@shared": resolve("src/renderer/src/shared"),
		"@features": resolve("src/renderer/src/features"),
		"@renderer": resolve("src/renderer/src"),
	},
	write: false,
});
mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, `bundle-${process.pid}.mjs`);
writeFileSync(bundlePath, bundle.outputFiles[0].text);

const {
	Alert,
	CheckForUpdatesButton,
	cn,
	floatingAlertModule,
	UpdateErrorAlert,
	UpdateNotification,
	UpdateType,
	useDeferredUpdatesStore,
	useUpdateNoticeStore,
} = await import(`file://${bundlePath}`);

const ReactNS = await import("react");
const React = ReactNS.default ?? ReactNS;
const { act } = React;
const h = React.createElement;
const { createRoot } = await import("react-dom/client");
const { FloatingAlert } = floatingAlertModule;
const SUCCESS_TOAST_DURATION_MS = floatingAlertModule.SUCCESS_TOAST_DURATION_MS;
const BACKEND_COMPLETION_DETAIL_DURATION_MS =
	floatingAlertModule.BACKEND_COMPLETION_DETAIL_DURATION_MS;

/* ------------------------------------------------------------ bridge */

const listeners = new Map();
const checkScripts = { current: null };

const installBridge = () => {
	listeners.clear();
	const register = (channel) => (callback) => {
		const set = listeners.get(channel) ?? new Set();
		set.add(callback);
		listeners.set(channel, set);
		return () => set.delete(callback);
	};
	const noopAsync = async () => null;
	const api = {
		openExternal: async () => undefined,
		showItemInFolder: () => undefined,
		systemInfo: { getAppVersion: async () => "0.83.2" },
		updater: new Proxy(
			{
				getLastInstallAttempt: noopAsync,
				checkForBackendUpdates: noopAsync,
				checkForUpdates: async () => ({
					updateInfo: {},
					cancellationToken: null,
				}),
				checkForAllUpdates: async () =>
					checkScripts.current ?? {
						app: "current",
						server: "current",
						affirmation: null,
					},
				downloadUpdate: async () => [],
				updateBackend: async () => true,
				quitAndInstall: async () => true,
				quitForUpdateInstall: async () => true,
				installCombinedUpdate: async () => ({ status: "offer_changed" }),
				moveToApplications: async () => ({ ok: true }),
			},
			{
				get(target, prop) {
					if (typeof prop !== "string") return target[prop];
					if (prop in target) return target[prop];
					if (prop.startsWith("on")) {
						const channel = prop
							.slice(2)
							.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
							.toLowerCase();
						const fn = register(channel);
						target[prop] = fn;
						return fn;
					}
					return noopAsync;
				},
			},
		),
	};
	DOM.window.api = api;
	globalThis.window.api = api;
};
installBridge();

/* ------------------------------------------------------------ helpers */

const mountedRoots = new Set();

after(() => {
	rmSync(bundlePath, { force: true });
	DOM.window.close();
});

async function mountTree(element) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	mountedRoots.add(root);
	await act(async () => {
		root.render(element);
		frame();
	});
	return {
		container,
		root,
		rerender: async (next) => {
			await act(async () => {
				root.render(next);
				frame();
			});
		},
		unmount: async () => {
			if (!mountedRoots.has(root)) return;
			mountedRoots.delete(root);
			await act(async () => {
				root.unmount();
			});
			container.remove();
		},
	};
}

/** Mount under mock timers with guaranteed root/timer/DOM teardown. */
async function withFakeTimers(t, body) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const handles = [];
	const track = (handle) => {
		handles.push(handle);
		return handle;
	};
	try {
		await body({ track });
	} finally {
		for (const handle of handles.reverse()) await handle.unmount();
		for (const root of [...mountedRoots]) {
			await act(async () => {
				root.unmount();
			});
		}
		mountedRoots.clear();
		t.mock.timers.reset();
		useUpdateNoticeStore.getState().resetNotices();
		useDeferredUpdatesStore.getState().clearDeferredUpdate(UpdateType.UI);
		useDeferredUpdatesStore.getState().clearDeferredUpdate(UpdateType.BACKEND);
		checkScripts.current = null;
		storage.clear();
		document.body.innerHTML = "";
		installBridge();
	}
}

const advance = async (t, ms) => {
	await act(async () => {
		t.mock.timers.tick(ms);
		frame();
	});
};

const emitUpdater = async (channel, payload) => {
	await act(async () => {
		for (const callback of [...(listeners.get(channel) ?? [])])
			callback(payload);
	});
};

/* FloatingAlert's toast card (inside its fixed bottom-inline-end wrapper), excluding sibling UpdateContainer panels which also float. */
const cards = (container = document) =>
	[...container.querySelectorAll("[data-lo-floating]")].filter((el) =>
		el.parentElement?.className?.toString().includes("end-4 bottom-4"),
	);

const receiptCards = (container = document) => [
	...container.querySelectorAll("[data-lo-toast-receipt]"),
];

const BACKEND_SUCCESS_RE = /Server update completed successfully/;
const CHECK_BUTTON_LABEL_RE = /Check for updates/i;
const CLASS_SPLIT_RE = /\s+/;
const STRIP_BANG_RE = /^!/;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const isWhitespaceCode = (code) =>
	code === 32 || code === 9 || code === 10 || code === 13;

/* Close puck is a direct sibling of the card inside the fixed wrapper. */
const closeButtonOf = (card) =>
	card?.parentElement?.querySelector(":scope > button[data-lo-toast-close]") ??
	null;

const classTokens = (el) =>
	new Set(
		String(el.className)
			.split(CLASS_SPLIT_RE)
			.filter(Boolean)
			.map((token) => token.replace(STRIP_BANG_RE, "")),
	);

const isBorderUtility = (token) =>
	token === "border" || token.startsWith("border-");
const isWashUtility = (token) =>
	token.startsWith("bg-") && token.endsWith("-wash");
const isPaddingUtility = (token) =>
	["p-", "px-", "py-", "ps-", "pe-"].some((prefix) => token.startsWith(prefix));

function assertReceiptClasses(card) {
	assert.ok(card, "expected a rendered FloatingAlert card");
	assert.equal(card.getAttribute("data-lo-floating"), "");
	const tokens = classTokens(card);
	for (const token of tokens) {
		assert.ok(
			!isBorderUtility(token),
			`floating receipt must carry no border utility, saw ${token} in ${card.className}`,
		);
		assert.ok(
			!isWashUtility(token),
			`floating receipt must not carry a callout wash fill, saw ${token}`,
		);
	}
	const paddingTokens = [...tokens].filter(isPaddingUtility).sort();
	assert.deepEqual(
		paddingTokens,
		["px-4", "py-3"],
		`card must resolve cn() to Sonner's 12px 16px padding with no p-3/pe-10 collision, saw: ${card.className}`,
	);
	for (const required of [
		"relative",
		"flex",
		"w-full",
		"gap-3",
		"rounded-md",
		"text-body-sm",
		"text-ink",
		"shadow-overlay",
	]) {
		assert.ok(tokens.has(required), `card keeps ${required}`);
	}

	// Corner-straddle close puck contract: plain button outside the card.
	const closeBtn = closeButtonOf(card);
	assert.ok(
		closeBtn,
		"close puck button[data-lo-toast-close] is a direct child of the card's fixed wrapper",
	);
	assert.equal(closeBtn.tagName, "BUTTON");
	assert.equal(closeBtn.getAttribute("type"), "button");
	assert.ok(
		(closeBtn.getAttribute("aria-label") ?? "").length > 0,
		"close puck keeps an accessible dismiss label",
	);
	assert.equal(
		closeBtn.getAttribute("data-lo-floating"),
		null,
		"close puck must NOT wear data-lo-floating (that marker owns the card's 1px forced-colors border)",
	);
	assert.equal(
		classTokens(closeBtn).size,
		0,
		"close puck takes geometry and finish from its shared CSS rule, not utility overrides",
	);
	const icon = closeBtn.querySelector("svg");
	assert.ok(icon && icon.getAttribute("aria-hidden") === "true");
	assert.equal(card.querySelector("button[data-lo-toast-close]"), null);
}

/* Split a CSS selector list on top-level commas only (commas inside `:is(...)`,
 * `:not(...)`, `:where(...)` stay intact). */
function splitSelectorList(selectorText) {
	const out = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < selectorText.length; i++) {
		const ch = selectorText[i];
		if (ch === "(" || ch === "[") depth++;
		else if (ch === ")" || ch === "]") depth--;
		else if (ch === "," && depth === 0) {
			out.push(selectorText.slice(start, i).trim());
			start = i + 1;
		}
	}
	const last = selectorText.slice(start).trim();
	if (last) out.push(last);
	return out;
}

const selectorMatchesElement = (selectorText, element) =>
	splitSelectorList(selectorText).some((branch) => {
		try {
			return element.matches(branch);
		} catch {
			return false;
		}
	});

/* Collect rule blocks `{ header, body, text }` at brace depth 1 of a CSS slice,
 * using a character brace counter (never a regex on declarations). */
function ruleBlocksAtTopLevel(css) {
	const blocks = [];
	let i = 0;
	while (i < css.length) {
		while (i < css.length && isWhitespaceCode(css.charCodeAt(i))) i++;
		if (i >= css.length) break;
		const open = css.indexOf("{", i);
		const semi = css.indexOf(";", i);
		if (open === -1 || (semi !== -1 && semi < open)) {
			i = semi === -1 ? css.length : semi + 1;
			continue;
		}
		const header = css.slice(i, open).trim();
		let depth = 1;
		let j = open + 1;
		while (j < css.length && depth > 0) {
			if (css[j] === "{") depth++;
			else if (css[j] === "}") depth--;
			j++;
		}
		blocks.push({
			header,
			body: css.slice(open + 1, j - 1),
			text: css.slice(i, j),
		});
		i = j;
	}
	return blocks;
}

/* Load the shipped stylesheet's toast rules into real jsdom CSSOM (`<style>`
 * sheets) and return live `CSSStyleRule` lists: non-forced rules and the inner
 * rules of a real `CSSMediaRule` for `forced-colors: active`. */
function loadToastStylesheetCssom() {
	const source = readFileSync(
		join(ROOT, "src/renderer/src/styles/index.css"),
		"utf8",
	).replace(CSS_COMMENT_RE, "");
	const isToastSelector = (selector) =>
		selector.includes("data-lo-toast") ||
		selector.includes("data-sonner-toast") ||
		selector.includes("data-lo-floating");

	const baseTexts = [];
	const forcedInnerTexts = [];
	for (const block of ruleBlocksAtTopLevel(source)) {
		if (block.header.startsWith("@media")) {
			if (!block.header.includes("forced-colors")) continue;
			for (const inner of ruleBlocksAtTopLevel(block.body)) {
				if (!inner.header.startsWith("@") && isToastSelector(inner.header)) {
					forcedInnerTexts.push(inner.text);
				}
			}
			continue;
		}
		if (block.header.startsWith("@")) continue;
		if (isToastSelector(block.header)) baseTexts.push(block.text);
	}

	const makeStyle = (textContent) => {
		const el = document.createElement("style");
		el.textContent = textContent;
		document.head.appendChild(el);
		assert.ok(el.sheet, "stylesheet loaded into CSSOM");
		return el;
	};
	const baseStyle = makeStyle(baseTexts.join("\n"));
	const forcedStyle = makeStyle(
		`@media (forced-colors: active) {\n${forcedInnerTexts.join("\n")}\n}`,
	);
	const forcedMedia = [...forcedStyle.sheet.cssRules].find(
		(rule) =>
			typeof rule.conditionText === "string" &&
			rule.conditionText.includes("forced-colors"),
	);
	assert.ok(
		forcedMedia && forcedMedia.cssRules.length > 0,
		"forced-colors CSSMediaRule loaded",
	);

	return {
		cleanup() {
			baseStyle.remove();
			forcedStyle.remove();
		},
		baseRules: [...baseStyle.sheet.cssRules].filter(
			(rule) => typeof rule.selectorText === "string",
		),
		forcedRules: [...forcedMedia.cssRules].filter(
			(rule) => typeof rule.selectorText === "string",
		),
	};
}

const styleProps = (rule) => {
	const props = [];
	for (let i = 0; i < rule.style.length; i++) props.push(rule.style[i]);
	return props;
};
const sameCssRuleMatchesBoth = (rule, a, b) =>
	selectorMatchesElement(rule.selectorText, a) &&
	selectorMatchesElement(rule.selectorText, b);

/* ------------------------------------------------------------- tests */

test("FloatingAlert countdown ignores onClose identity churn and fires the latest onClose once at autoHideDuration", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		const calls = [];
		// Explicit 5 s duration with variant="info" so this case runs unchanged
		// against pre-fix and post-fix code and isolates the timer-reset defect.
		const DURATION = 5000;
		const view = (tag) =>
			h(
				FloatingAlert,
				{
					open: true,
					autoHideDuration: DURATION,
					onClose: () => calls.push(tag),
					variant: "info",
				},
				"Stable message",
			);
		const handle = track(await mountTree(view("first")));

		// Fresh inline onClose closure every second for four seconds.
		for (let sec = 1; sec <= 4; sec++) {
			await advance(t, 1000);
			await handle.rerender(view(`rerender-${sec}`));
		}
		await advance(t, 999);
		assert.equal(
			calls.length,
			0,
			`unrelated re-renders restarted the countdown: nothing fired at 4999 ms (calls=${JSON.stringify(calls)})`,
		);

		await advance(t, 1);
		assert.deepEqual(
			calls,
			["rerender-4"],
			"timer must fire once at 5000 ms and call the LATEST onClose closure",
		);

		// Further churn after firing must not fire a second time.
		await handle.rerender(view("late"));
		await advance(t, 20000);
		assert.equal(calls.length, 1, "timer fires at most once per opening");
	});
});

test("FloatingAlert timer resets on new message or open transition and clears on unmount", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		let calls = 0;
		const view = (open, text) =>
			h(
				FloatingAlert,
				{
					open,
					variant: "info",
					autoHideDuration: 5000,
					onClose: () => {
						calls++;
					},
				},
				text,
			);
		const handle = track(await mountTree(view(true, "One")));

		// A replaced notice gets a full fresh reading window.
		await advance(t, 3000);
		await handle.rerender(view(true, "Two"));
		await advance(t, 3000);
		assert.equal(calls, 0, "replaced message has not held for 5 s yet");
		await advance(t, 2000);
		assert.equal(calls, 1, "replaced message dismisses 5 s after replacement");

		// close -> open restarts cleanly.
		await handle.rerender(view(false, "Two"));
		await advance(t, 2000);
		await handle.rerender(view(true, "Three"));
		await advance(t, 5000);
		assert.equal(calls, 2, "reopening starts a fresh countdown");

		// Unmount mid-countdown cancels the pending timer.
		await handle.rerender(view(false, "Three"));
		await handle.rerender(view(true, "Four"));
		await advance(t, 1000);
		await handle.unmount();
		await advance(t, 20000);
		assert.equal(calls, 2, "unmount mid-countdown cancels the timer");
	});
});

test("FloatingAlert defaults only success to SUCCESS_TOAST_DURATION_MS; other variants without duration stay", async (t) => {
	assert.equal(SUCCESS_TOAST_DURATION_MS, 5000);

	await withFakeTimers(t, async ({ track }) => {
		let successCloses = 0;
		const successHandle = track(
			await mountTree(
				h(
					FloatingAlert,
					{
						open: true,
						variant: "success",
						onClose: () => {
							successCloses++;
						},
					},
					"Updated",
				),
			),
		);
		await advance(t, SUCCESS_TOAST_DURATION_MS - 1);
		assert.equal(successCloses, 0, "success default has not fired early");
		await advance(t, 1);
		assert.equal(
			successCloses,
			1,
			"omitted autoHideDuration on success defaults to SUCCESS_TOAST_DURATION_MS",
		);
		await successHandle.unmount();

		// Explicit duration still overrides the success default.
		let customCloses = 0;
		const customHandle = track(
			await mountTree(
				h(
					FloatingAlert,
					{
						open: true,
						variant: "success",
						autoHideDuration: 1200,
						onClose: () => {
							customCloses++;
						},
					},
					"Custom",
				),
			),
		);
		await advance(t, 1200);
		assert.equal(
			customCloses,
			1,
			"explicit autoHideDuration overrides default",
		);
		await customHandle.unmount();

		for (const variant of ["info", "warning", "danger"]) {
			let closes = 0;
			const handle = track(
				await mountTree(
					h(
						FloatingAlert,
						{
							open: true,
							variant,
							onClose: () => {
								closes++;
							},
						},
						"Persistent message",
					),
				),
			);
			await advance(t, 120000);
			assert.equal(
				closes,
				0,
				`${variant} without autoHideDuration stays until dismissed`,
			);
			assert.equal(cards(handle.container).length, 1);
			await handle.unmount();
		}
	});
});

test("dismiss button closes immediately and cancels its timer; live roles stay semantic", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		let closes = 0;
		const StatefulHost = () => {
			const [open, setOpen] = React.useState(true);
			return h(
				FloatingAlert,
				{
					open,
					variant: "success",
					onClose: () => {
						closes++;
						setOpen(false);
					},
				},
				"Done",
			);
		};
		const success = track(await mountTree(h(StatefulHost)));
		const successCard = cards(success.container)[0];
		assert.ok(successCard, "success card rendered");
		assert.equal(successCard.getAttribute("role"), "status");
		if (successCard.hasAttribute("data-lo-toast-receipt")) {
			assert.equal(
				receiptCards(success.container)[0],
				successCard,
				"receipt marker sits on the card that wears the shadow",
			);
		}
		assertReceiptClasses(successCard);
		const closeBtn = closeButtonOf(successCard);
		assert.ok(closeBtn, "close puck rendered");
		await act(async () => {
			closeBtn.dispatchEvent(
				new DOM.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(closes, 1, "click on close calls onClose immediately");
		assert.equal(cards(success.container).length, 0, "card removed on close");
		await advance(t, SUCCESS_TOAST_DURATION_MS);
		assert.equal(closes, 1, "cancelled timer never fires after manual close");
		await success.unmount();

		const danger = track(
			await mountTree(
				h(
					FloatingAlert,
					{ open: true, variant: "danger", onClose: () => {} },
					"Failed",
				),
			),
		);
		assert.equal(cards(danger.container)[0].getAttribute("role"), "alert");
	});
});

test("UpdateErrorAlert danger failures never auto-dismiss even with churn and inline onClose", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		let closes = 0;
		const view = () =>
			h(UpdateErrorAlert, {
				open: true,
				message: "net::ERR_CONNECTION_REFUSED",
				onClose: () => {
					closes++;
				},
				onRetry: () => {},
			});
		const handle = track(await mountTree(view()));
		for (let i = 0; i < 4; i++) {
			await advance(t, 30000);
			await handle.rerender(view());
		}
		assert.equal(closes, 0, "failure alert is never auto-dismissed");
		assert.equal(cards(handle.container).length, 1);
		assert.equal(cards(handle.container)[0].getAttribute("role"), "alert");
	});
});

test("installSucceeded auto-dismisses at canonical success duration despite parent re-renders", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		const duration = 5000;
		const handle = track(
			await mountTree(h(UpdateNotification, { autoCheck: false })),
		);
		await emitUpdater("update-install-succeeded", { version: "0.83.3" });
		const shown = cards(handle.container);
		assert.equal(
			shown.length,
			1,
			`expected install toast, DOM: ${handle.container.textContent}`,
		);
		assert.ok(
			shown[0].textContent.includes("Local Operator updated to v0.83.3."),
		);

		// Re-render UpdateNotification itself every second (fresh inline onClose).
		for (let sec = 1; sec < 5; sec++) {
			await advance(t, 1000);
			await handle.rerender(h(UpdateNotification, { autoCheck: false }));
		}
		await advance(t, duration - 1 - 4000);
		assert.equal(
			cards(handle.container).length,
			1,
			"install success toast must stay until the canonical duration",
		);

		await advance(t, 1);
		assert.equal(
			cards(handle.container).length,
			0,
			"install success toast auto-dismisses at canonical duration without click",
		);
	});
});

test("update_downloaded_and_ready_to_install auto-dismisses at canonical success duration", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		const duration = 5000;
		const handle = track(
			await mountTree(h(UpdateNotification, { autoCheck: false })),
		);
		await emitUpdater("update-downloaded", {
			version: "0.84.0",
			releaseNotes: "notes",
		});
		assert.equal(
			cards(handle.container).length,
			1,
			`downloaded toast shown, DOM: ${handle.container.textContent} | cards=${cards(handle.container).length}`,
		);

		for (let sec = 1; sec <= 4; sec++) {
			await advance(t, 1000);
			await handle.rerender(h(UpdateNotification, { autoCheck: false }));
		}
		await advance(t, duration - 1 - 4000);
		assert.equal(
			cards(handle.container).length,
			1,
			"downloaded toast still open just before canonical expiry",
		);
		await advance(t, 1);
		assert.equal(
			cards(handle.container).length,
			0,
			"downloaded toast auto-dismisses at canonical duration",
		);
	});
});

for (const [sessionsOnOldBuild, expectedMs, twoPart] of [
	[0, 5000, false],
	[3, 8000, true],
	[null, 8000, true],
]) {
	test(`backendUpdateCompleted (sessionsOnOldBuild=${sessionsOnOldBuild}) auto-dismisses at ${expectedMs} ms from arrival`, async (t) => {
		await withFakeTimers(t, async ({ track }) => {
			const handle = track(
				await mountTree(h(UpdateNotification, { autoCheck: false })),
			);
			await emitUpdater("backend-update-completed", {
				restarted: true,
				installVersion: "0.83.3",
				runningVersion: "0.83.3",
				sessionsOnOldBuild,
			});
			const shown = cards(handle.container);
			assert.equal(
				shown.length,
				1,
				`expected backend completion toast, DOM: ${handle.container.textContent}`,
			);
			assert.match(shown[0].textContent, BACKEND_SUCCESS_RE);
			if (twoPart) {
				assert.ok(
					shown[0].textContent.length > 40,
					"two-part arm carries its fleet sentence",
				);
			}

			// Inline-parent churn via re-render every second for four seconds.
			for (let sec = 1; sec <= 4; sec++) {
				await advance(t, 1000);
				await handle.rerender(h(UpdateNotification, { autoCheck: false }));
			}
			if (twoPart) {
				// Must still be up just past 5 s (one-line lifetime).
				await advance(t, 1001);
				assert.equal(
					cards(handle.container).length,
					1,
					"fleet-line arm still present at 5001 ms",
				);
				await advance(t, 8000 - 1 - 5001);
				assert.equal(
					cards(handle.container).length,
					1,
					"fleet-line arm still present at 7999 ms",
				);
			} else {
				await advance(t, 5000 - 1 - 4000);
				assert.equal(
					cards(handle.container).length,
					1,
					"one-line arm still present at 4999 ms",
				);
			}
			await advance(t, 1);
			assert.equal(
				cards(handle.container).length,
				0,
				`auto-dismisses at ${expectedMs} ms`,
			);
		});
	});
}

test("CheckForUpdatesButton success affirmation auto-dismisses at canonical duration; UpdateNotification failure stays", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		const duration = 5000;
		const AFFIRM = "The application and server are up to date";
		checkScripts.current = {
			app: "current",
			server: "current",
			affirmation: AFFIRM,
		};
		const handle = track(await mountTree(h(CheckForUpdatesButton)));
		const button = [...handle.container.querySelectorAll("button")].find((b) =>
			CHECK_BUTTON_LABEL_RE.test(b.textContent ?? ""),
		);
		assert.ok(button, "check button found");
		await act(async () => {
			button.dispatchEvent(
				new DOM.window.MouseEvent("click", { bubbles: true }),
			);
			await Promise.resolve();
			await Promise.resolve();
		});
		const shown = cards(handle.container);
		assert.equal(
			shown.length,
			1,
			`expected affirmation toast, DOM: ${handle.container.textContent}`,
		);
		assert.ok(shown[0].textContent.includes(AFFIRM));

		// Repeated parent re-renders before expiry must not stretch its lifetime.
		for (let sec = 1; sec <= 4; sec++) {
			await advance(t, 1000);
			await handle.rerender(h(CheckForUpdatesButton));
		}
		await advance(t, duration - 1 - 4000);
		assert.equal(cards(handle.container).length, 1);
		await advance(t, 1);
		assert.equal(
			cards(handle.container).length,
			0,
			"CheckForUpdatesButton success toast auto-dismisses at canonical duration",
		);

		// Failure alerts never auto-dismiss.
		const fail = track(
			await mountTree(h(UpdateNotification, { autoCheck: false })),
		);
		await emitUpdater("update-error", "net::ERR_CONNECTION_REFUSED");
		await advance(t, 120000);
		const dangerCards = cards(fail.container);
		assert.equal(dangerCards.length, 1, "failure alert stays up");
		assert.equal(dangerCards[0].getAttribute("role"), "alert");
	});
});

test("FloatingAlert renders borderless receipt across variants while in-flow Alert keeps bordered wash", async () => {
	const cnResolved = cn(
		"relative flex w-full gap-3 rounded-md px-4 py-3 text-body-sm text-ink shadow-overlay",
		"[&_[data-alert-mark]]:text-success",
	);
	assert.deepEqual(
		cnResolved.split(CLASS_SPLIT_RE).filter(isPaddingUtility).sort(),
		["px-4", "py-3"],
		"cn() keeps px-4 and py-3 orthogonal",
	);
	assert.equal(
		SUCCESS_TOAST_DURATION_MS,
		5000,
		"canonical one-line success lifetime is 5000 ms",
	);
	assert.equal(
		BACKEND_COMPLETION_DETAIL_DURATION_MS,
		8000,
		"fleet-line completion lifetime is 8000 ms",
	);

	const markClasses = {
		success: "text-success",
		info: "text-info",
		warning: "text-warning",
		danger: "text-danger",
	};
	for (const [variant, markClass] of Object.entries(markClasses)) {
		const handle = await mountTree(
			h(
				"div",
				null,
				h(
					FloatingAlert,
					{
						open: true,
						variant,
						onClose: () => {},
						action: h("button", { type: "button" }, "Retry now"),
					},
					`Message body for ${variant}`,
				),
				h(Alert, { variant }, "In-flow callout"),
			),
		);
		try {
			const floating = cards(handle.container)[0];
			assertReceiptClasses(floating);
			assert.equal(
				floating.getAttribute("data-lo-toast-receipt"),
				"",
				"card carries the shared receipt finish marker",
			);
			assert.ok(
				floating.className.includes(markClass) &&
					floating.querySelector("[data-alert-mark] svg"),
				`${variant} keeps its semantic icon mark and tone (${markClass})`,
			);
			assert.ok(
				floating.textContent.includes(`Message body for ${variant}`) &&
					floating.textContent.indexOf(`Message body for ${variant}`) <
						floating.textContent.indexOf("Retry now"),
				"action button is laid out after the message",
			);

			// In-flow <Alert> sibling is untouched: bordered wash callout.
			const inFlow = [...handle.container.querySelectorAll("div")].find(
				(el) =>
					el.getAttribute("data-lo-floating") === null &&
					el.className.includes(`border-${variant}-border`),
			);
			assert.ok(inFlow, "in-flow Alert still wears its variant border role");
			assert.ok(
				inFlow.className.includes("border"),
				"in-flow Alert keeps border",
			);
			assert.ok(
				inFlow.className.includes(`bg-${variant}-wash`),
				"in-flow Alert keeps its wash ground",
			);
		} finally {
			await handle.unmount();
		}
	}
});

test("loaded CSSOM rules give FloatingAlert and Sonner one card finish, one close puck, and forced-colors resets", async () => {
	const handle = await mountTree(
		h(
			"div",
			null,
			h(
				"section",
				{ "data-sonner-toaster": "", dir: "ltr" },
				h(
					"li",
					{ "data-sonner-toast": "", "data-styled": "true" },
					h("button", { type: "button", "data-close-button": "" }),
					h("div", { "data-content": "" }, "Checking for updates..."),
				),
			),
			h(
				FloatingAlert,
				{ open: true, variant: "success", onClose: () => {} },
				"Local Operator updated to v0.83.3.",
			),
		),
	);
	const cssom = loadToastStylesheetCssom();
	try {
		const sonnerLi = handle.container.querySelector("[data-sonner-toast]");
		const sonnerClose = handle.container.querySelector("[data-close-button]");
		const card = handle.container.querySelector("[data-lo-toast-receipt]");
		const closeBtn = closeButtonOf(card);
		assert.ok(sonnerLi && sonnerClose && card && closeBtn);

		// 1. ONE card finish rule shared by Sonner toasts and FloatingAlert.
		const finishRule = cssom.baseRules.find(
			(rule) =>
				sameCssRuleMatchesBoth(rule, sonnerLi, card) &&
				rule.style.getPropertyValue("background-color").trim() ===
					"var(--lo-elevated)" &&
				rule.style
					.getPropertyValue("background-image")
					.includes("linear-gradient"),
		);
		assert.ok(
			finishRule,
			"a single CSSStyleRule paints --lo-elevated and the gradient sheen on both Sonner toasts and [data-lo-toast-receipt]",
		);

		// 2. No non-forced rule matching the card may set any border property.
		for (const rule of cssom.baseRules) {
			if (!selectorMatchesElement(rule.selectorText, card)) continue;
			for (const prop of styleProps(rule)) {
				assert.ok(
					!prop.startsWith("border"),
					`non-forced rule matching card sets ${prop}: ${rule.selectorText}`,
				);
			}
		}

		// 3. ONE close-puck geometry/finish rule shared by Sonner and FloatingAlert.
		const closeRule = cssom.baseRules.find(
			(rule) =>
				sameCssRuleMatchesBoth(rule, sonnerClose, closeBtn) &&
				rule.style.getPropertyValue("width") === "20px" &&
				rule.style.getPropertyValue("height") === "20px" &&
				rule.style.getPropertyValue("border-radius") === "50%" &&
				rule.style.getPropertyValue("position") === "absolute" &&
				["0", "0px"].includes(rule.style.getPropertyValue("top")) &&
				rule.style.getPropertyValue("border").trim() === "0" &&
				rule.style.getPropertyValue("background-color").trim() ===
					"var(--lo-elevated)" &&
				rule.style.getPropertyValue("background-image").trim() === "none",
		);
		assert.ok(
			closeRule,
			"a single CSSStyleRule gives Sonner close and [data-lo-toast-close] the 20px borderless solid elevated puck",
		);
		assert.ok(
			splitSelectorList(closeRule.selectorText).some((s) =>
				s.includes("data-lo-toast-close"),
			) &&
				splitSelectorList(closeRule.selectorText).some((s) =>
					s.includes("data-close-button"),
				),
			"shared close rule names BOTH [data-lo-toast-close] and [data-close-button] selectors",
		);

		// 4. No sheen gradient on either close puck (rest or hover rules loaded).
		for (const rule of cssom.baseRules) {
			if (
				selectorMatchesElement(rule.selectorText, sonnerClose) ||
				selectorMatchesElement(rule.selectorText, closeBtn)
			) {
				assert.ok(
					!rule.style
						.getPropertyValue("background-image")
						.includes("linear-gradient"),
					`close puck rule must not paint a sheen gradient: ${rule.selectorText}`,
				);
			}
		}

		// 5. :focus-visible outline rule for [data-lo-toast-close].
		const focusRulesForClose = cssom.baseRules.filter(
			(rule) =>
				selectorMatchesElement(rule.selectorText, closeBtn) ||
				splitSelectorList(rule.selectorText).some((sel) =>
					sel.includes("[data-lo-toast-close]:focus-visible"),
				),
		);
		assert.ok(
			focusRulesForClose.some((rule) => {
				const outline = rule.style.getPropertyValue("outline").trim();
				return (
					outline.includes("2px") &&
					outline.includes("var(--color-accent)") &&
					rule.style.getPropertyValue("outline-offset").trim() === "2px"
				);
			}),
			"[data-lo-toast-close]:focus-visible gets the 2px accent outline at 2px offset",
		);
		assert.ok(
			focusRulesForClose.some(
				(rule) => rule.style.getPropertyValue("box-shadow").trim() === "none",
			),
			"[data-lo-toast-close]:focus-visible drops the grey focus shadow",
		);

		// 6. Forced-colors: card drops sheen and keeps its 1px CanvasText border
		//    (via [data-lo-floating]); close puck drops sheen and gets CanvasText
		//    outline matching Sonner's close puck.
		const forcedOnCard = cssom.forcedRules.filter((rule) =>
			selectorMatchesElement(rule.selectorText, card),
		);
		assert.ok(
			forcedOnCard.some(
				(rule) =>
					rule.style.getPropertyValue("background-image").trim() === "none",
			),
			"forced-colors drops card gradient",
		);
		assert.ok(
			forcedOnCard.some((rule) =>
				(rule.style.getPropertyValue("border") || "")
					.toLowerCase()
					.includes("canvastext"),
			),
			"forced-colors gives [data-lo-floating] card the CanvasText border",
		);
		for (const rule of forcedOnCard) {
			assert.ok(
				!splitSelectorList(rule.selectorText).some(
					(s) =>
						s.trim() === "[data-lo-toast-receipt]" &&
						(rule.style.getPropertyValue("border") ||
							rule.style.getPropertyValue("outline")),
				),
				"receipt marker itself adds no extra border or outline in forced-colors",
			);
		}
		const forcedCloseBoth = cssom.forcedRules.find((rule) =>
			sameCssRuleMatchesBoth(rule, sonnerClose, closeBtn),
		);
		assert.ok(
			forcedCloseBoth,
			"ONE forced-colors rule matches BOTH Sonner close and [data-lo-toast-close]",
		);
		assert.equal(
			forcedCloseBoth.style.getPropertyValue("background-image").trim(),
			"none",
		);
		assert.ok(
			forcedCloseBoth.style
				.getPropertyValue("outline")
				.toLowerCase()
				.includes("canvastext") ||
				forcedCloseBoth.style
					.getPropertyValue("border")
					.toLowerCase()
					.includes("canvastext"),
			"close puck forced-colors rule paints a 1px CanvasText edge",
		);
	} finally {
		cssom.cleanup();
		await handle.unmount();
	}
});

const backendCompletionPayload = (sessionsOnOldBuild) => ({
	restarted: true,
	installVersion: "0.83.3",
	runningVersion: "0.83.3",
	sessionsOnOldBuild,
});

const completionToasts = (container) =>
	cards(container).filter((el) =>
		el.textContent.includes("Server update completed successfully"),
	);

const clickClosePuck = async (card) => {
	const btn = closeButtonOf(card);
	assert.ok(btn, "close puck present for click");
	await act(async () => {
		btn.dispatchEvent(new DOM.window.MouseEvent("click", { bubbles: true }));
	});
};

for (const [sessionsOnOldBuild, windowMs] of [
	[0, 5000],
	[2, 8000],
]) {
	test(`M2: masked backend completion (sessionsOnOldBuild=${sessionsOnOldBuild}) expires at ${windowMs} ms from arrival and never resurrects after error close`, async (t) => {
		await withFakeTimers(t, async ({ track }) => {
			const handle = track(
				await mountTree(h(UpdateNotification, { autoCheck: false })),
			);
			await emitUpdater(
				"backend-update-completed",
				backendCompletionPayload(sessionsOnOldBuild),
			);
			assert.equal(
				completionToasts(handle.container).length,
				1,
				"completion shown first",
			);

			// Raise error at +1 s so `error !== null` masks `notice`.
			await advance(t, 1000);
			await emitUpdater("update-error", "net::ERR_INTERNET_DISCONNECTED");
			const errorCards = cards(handle.container).filter(
				(el) => el.getAttribute("role") === "alert",
			);
			assert.equal(
				errorCards.length,
				1,
				"positive control: error alert is up and masking",
			);
			assert.equal(
				completionToasts(handle.container).length,
				0,
				"masked while error is up",
			);

			// Advance well past the completion's window from arrival (+1s + windowMs + 1s).
			await advance(t, windowMs + 1000);
			assert.equal(
				completionToasts(handle.container).length,
				0,
				"still masked after window",
			);

			// Dismiss the error after the window - stale success must NOT resurrect.
			await clickClosePuck(errorCards[0]);
			assert.equal(cards(handle.container).length, 0, "error closed cleanly");
			await advance(t, 30000);
			await handle.rerender(h(UpdateNotification, { autoCheck: false }));
			assert.equal(
				completionToasts(handle.container).length,
				0,
				"completion never resurrects after window",
			);
		});
	});
}

test("M2 control: error dismissed BEFORE completion window ends shows remaining time of the original deadline, not a fresh window", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		const handle = track(
			await mountTree(h(UpdateNotification, { autoCheck: false })),
		);
		// One-line (5 s from arrival) completion.
		await emitUpdater("backend-update-completed", backendCompletionPayload(0));
		await advance(t, 1000);
		await emitUpdater("update-error", "net::ERR_INTERNET_DISCONNECTED");
		assert.equal(completionToasts(handle.container).length, 0, "masked at 1 s");
		const errorCard = cards(handle.container).find(
			(el) => el.getAttribute("role") === "alert",
		);
		await advance(t, 1000); // t=2 s after arrival (< 5 s window)
		await clickClosePuck(errorCard);
		assert.equal(
			completionToasts(handle.container).length,
			1,
			"completion re-shown when unmasked at 2 s",
		);
		// Remaining window is 3 s (until t=5 s from arrival), not a fresh 5 s.
		await advance(t, 2999); // t=4999 ms from arrival
		assert.equal(
			completionToasts(handle.container).length,
			1,
			"still present at 4999 ms from arrival",
		);
		await advance(t, 1); // t=5000 ms from arrival
		assert.equal(
			completionToasts(handle.container).length,
			0,
			"expires at original arrival + 5 s deadline",
		);
	});
});

test("M2: completion masked by an earlier return branch (update-available detail open) still expires and never reappears", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		const handle = track(
			await mountTree(h(UpdateNotification, { autoCheck: false })),
		);
		await emitUpdater("backend-update-completed", backendCompletionPayload(0));
		assert.equal(
			completionToasts(handle.container).length,
			1,
			"completion visible initially",
		);

		// Trigger the `updateAvailable && !updateDownloaded && updateInfo && detailOpen[UI]` branch.
		await emitUpdater("update-available", {
			version: "0.84.0",
			releaseNotes: "notes",
		});
		await act(async () => {
			useUpdateNoticeStore.getState().openDetail(UpdateType.UI);
		});
		assert.ok(
			handle.container.textContent.includes("0.84.0"),
			`positive control: release detail branch is actually rendered, DOM: ${handle.container.textContent}`,
		);
		assert.equal(
			completionToasts(handle.container).length,
			0,
			"completion toast is unmounted/masked by the earlier branch",
		);

		// Pass the 5 s arrival window while masked, then close the detail branch.
		await advance(t, 6000);
		await act(async () => {
			useUpdateNoticeStore.getState().closeDetail(UpdateType.UI);
		});
		await advance(t, 1000);
		assert.equal(
			completionToasts(handle.container).length,
			0,
			"expired completion never reappears when the earlier branch closes",
		);
	});
});

test("M2: manual close cancels the state timer so it cannot fire late or kill a subsequent completion", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		const handle = track(
			await mountTree(h(UpdateNotification, { autoCheck: false })),
		);
		// Round 1: close at +2 s, wait past the original 5 s fire time, deliver new one.
		await emitUpdater("backend-update-completed", backendCompletionPayload(0));
		assert.equal(completionToasts(handle.container).length, 1);
		await advance(t, 2000);
		await clickClosePuck(completionToasts(handle.container)[0]);
		assert.equal(
			completionToasts(handle.container).length,
			0,
			"closed manually at 2 s",
		);

		await advance(t, 4000); // t=6000 ms (> first timer's original 5000 ms fire time)
		await emitUpdater("backend-update-completed", backendCompletionPayload(0));
		assert.equal(
			completionToasts(handle.container).length,
			1,
			"second completion shown",
		);
		await advance(t, 4999);
		assert.equal(
			completionToasts(handle.container).length,
			1,
			"second completion survives to its 4999 ms",
		);
		await advance(t, 1);
		assert.equal(
			completionToasts(handle.container).length,
			0,
			"second completion closes at its own 5000 ms",
		);

		// Round 2: close A at +2 s, deliver B BEFORE A's original 5 s fire time.
		await emitUpdater("backend-update-completed", backendCompletionPayload(0));
		await advance(t, 2000);
		await clickClosePuck(completionToasts(handle.container)[0]);
		await advance(t, 500);
		// t=2500 ms after A; B now starts. A's uncancelled timer would fire at t=5000 (+2500 into B).
		await emitUpdater("backend-update-completed", backendCompletionPayload(0));
		await advance(t, 3000); // t=5500 from A (past A's fire time), +3000 into B
		assert.equal(
			completionToasts(handle.container).length,
			1,
			"an orphan timer from the manually closed A must NOT kill B at A's old deadline",
		);
		await advance(t, 1999); // +4999 into B
		assert.equal(completionToasts(handle.container).length, 1);
		await advance(t, 1); // +5000 into B
		assert.equal(
			completionToasts(handle.container).length,
			0,
			"B closes at its own full 5 s window",
		);
	});
});

test("Repeated identical backend completion payloads each get a full fresh reading window", async (t) => {
	await withFakeTimers(t, async ({ track }) => {
		const handle = track(
			await mountTree(h(UpdateNotification, { autoCheck: false })),
		);
		const payload = backendCompletionPayload(0);
		await emitUpdater("backend-update-completed", payload);
		assert.equal(completionToasts(handle.container).length, 1);

		await advance(t, 3000);
		// Second identical payload (same version, same count) arrives while A is still open.
		await emitUpdater("backend-update-completed", { ...payload });
		await advance(t, 3000); // t=6000 from A (past A's 5 s timer), +3000 after B
		assert.equal(
			completionToasts(handle.container).length,
			1,
			"identical replacement completion must restart its window past A's old fire time",
		);
		await advance(t, 1999); // +4999 after B
		assert.equal(completionToasts(handle.container).length, 1);
		await advance(t, 1); // +5000 after B
		assert.equal(
			completionToasts(handle.container).length,
			0,
			"B expires 5 s after its own arrival",
		);
	});
});
