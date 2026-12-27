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
 * `node:test` mock timers (no multi-second sleeps). Pixels and computed CSS are
 * verified separately in the headless Electron QA pass; the stylesheet block at
 * the bottom asserts the structural contract that Sonner toasts and
 * `FloatingAlert` share ONE finish rule and drop its gradient in forced colors.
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

const BORDERS_RE =
	/(?<![\w-])border(?:-[a-z0-9-]+)?(?![\w-])(?!-collapse|-spacing)/;
const WASH_BG_RE = /\bbg-[a-z]+-wash\b/;
const BACKEND_SUCCESS_RE = /Server update completed successfully/;
const SHARED_FINISH_SELECTOR_RE =
	/\[data-sonner-toast\][\s\S]*\[data-lo-toast-receipt\]|\[data-lo-toast-receipt\][\s\S]*\[data-sonner-toast\]/;
const SHARED_FINISH_BODY_RE =
	/background-color:\s*var\(--lo-elevated\)[\s\S]*linear-gradient\(/;
const FORCED_BORDER_PROP_RE = /(?<![\w-])border(?:-[a-z0-9-]+)?\s*:/;
const FORCED_MEDIA_BLOCKS_RE =
	/@media\s*\(\s*forced-colors:\s*active\s*\)\s*\{(?:[^{}]|\{[^{}]*\})*\}/g;
const FORCED_RECEIPT_RESET_RE =
	/\[data-lo-toast-receipt\][^{}]*\{[^{}]*background-image:\s*none/;
const CHECK_BUTTON_LABEL_RE = /Check for updates/i;
const GRADIENT_COUNT_RE = /linear-gradient\(/g;
const COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const RULE_RE = /([^{}]+)\{([^{}]*)\}/g;
const FORCED_BLOCK_STRIP_RE =
	/@media\s*\(\s*forced-colors:\s*active\s*\)\s*\{((?:[^{}]*\{[^{}]*\})*[^{}]*)\}/g;

function assertReceiptClasses(card) {
	assert.ok(card, "expected a rendered FloatingAlert card");
	assert.equal(card.getAttribute("data-lo-floating"), "");
	assert.ok(
		!BORDERS_RE.test(card.className),
		`floating receipt must carry no border utility, saw: ${card.className}`,
	);
	assert.ok(
		!WASH_BG_RE.test(card.className),
		`floating receipt must not carry a callout wash fill, saw: ${card.className}`,
	);
	assert.ok(
		card.className.includes("shadow-overlay"),
		"floating receipt keeps the single overlay shadow",
	);
	assert.ok(
		card.className.includes("text-ink"),
		"floating receipt body text is ink",
	);
}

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
		const closeBtn = success.container.querySelector("button");
		assert.ok(closeBtn, "close button rendered");
		assert.ok(
			!BORDERS_RE.test(closeBtn.className),
			"close button carries no border class",
		);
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

for (const sessionsOnOldBuild of [0, 3]) {
	test(`backendUpdateCompleted (sessionsOnOldBuild=${sessionsOnOldBuild}) auto-dismisses at the canonical success duration`, async (t) => {
		await withFakeTimers(t, async ({ track }) => {
			const duration = 5000;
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

			for (let sec = 1; sec <= 4; sec++) {
				await advance(t, 1000);
				await handle.rerender(h(UpdateNotification, { autoCheck: false }));
			}
			await advance(t, duration - 1 - 4000);
			assert.equal(
				cards(handle.container).length,
				1,
				"completion toast still open just before canonical expiry",
			);
			await advance(t, 1);
			assert.equal(
				cards(handle.container).length,
				0,
				"completion toast auto-dismisses at canonical success duration",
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

test("stylesheets give Sonner toasts and FloatingAlert ONE shared finish rule and drop sheen in forced colors", () => {
	const css = readFileSync(
		join(ROOT, "src/renderer/src/styles/index.css"),
		"utf8",
	).replace(COMMENT_RE, "");

	const blocks = [...css.matchAll(RULE_RE)].map((m) => ({
		selector: m[1].trim(),
		body: m[2],
	}));
	const sharedFinish = blocks.filter(
		(b) =>
			SHARED_FINISH_SELECTOR_RE.test(b.selector) &&
			b.selector.includes("[data-sonner-toaster]"),
	);
	assert.ok(
		sharedFinish.length >= 1,
		"Sonner toasts and [data-lo-toast-receipt] must appear in one shared finish selector list so their ground/sheen cannot drift",
	);
	assert.ok(
		sharedFinish.some(
			(b) =>
				SHARED_FINISH_BODY_RE.test(b.body) &&
				(b.body.match(GRADIENT_COUNT_RE) ?? []).length >= 2 &&
				b.body.includes("background-size:"),
		),
		"the shared rule paints --lo-elevated ground with the specular ridge and wash gradients",
	);

	const outsideForced = css.replace(FORCED_BLOCK_STRIP_RE, "");
	for (const match of outsideForced.matchAll(RULE_RE)) {
		if (match[1].includes("[data-lo-toast-receipt]")) {
			assert.ok(
				!FORCED_BORDER_PROP_RE.test(match[2]),
				`outside forced-colors no rule on [data-lo-toast-receipt] may set border: ${match[1].trim()}`,
			);
		}
	}

	const forcedText = (css.match(FORCED_MEDIA_BLOCKS_RE) ?? []).join("\n");
	assert.match(
		forcedText,
		FORCED_RECEIPT_RESET_RE,
		"forced-colors drops the gradient sheen on [data-lo-toast-receipt]",
	);
});
