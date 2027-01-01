import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";

const PRIMARY_CAUSE_CLASS_SEPARATOR = /\s+/;
const LONG_CAUSE_PREFIX = /^could not persist update recovery:/;

/**
 * Contract checks for the lifetime of the update affirmation (QA round 1, Q1).
 *
 * The defect: `CheckForUpdatesButton` rendered the whole-check sentence from
 * its verdict's `affirmation` and never took it back. A check that positively
 * proved both channels current left "The application and server are up to date"
 * on screen for its six seconds, so the NEXT check - which found a server
 * release to offer - put that offer panel and the green sentence up together.
 * That is the reported contradiction, one check later, and an independent QA
 * pass reproduced it in a real browser two ways: a second manual check, and a
 * background `{silent:true}` server check whose offer event arrived with no
 * button pressed at all.
 *
 * These cases drive the SHIPPED component through the SHIPPED seams - the
 * `window.api.updater` bridge and the verdict the button's own invoke resolves -
 * so what is asserted is the component's own decision, not a re-implementation
 * of it. The three claims, in the order they were broken:
 *
 *   1. a new check retires the previous affirmation before it resolves;
 *   2. a check that did not earn the sentence does not leave the last one up;
 *   3. an offer event from ANY channel retires it, manual or background;
 *
 * plus the two edges the fix introduces: an older check resolving after a newer
 * one has started may not repaint its verdict, and an offer must not dismiss a
 * message that is NOT an affirmation (an error toast is not a currency claim).
 *
 * A third edge was added by review round 3 (R9), on QA round 2's O1: an offer
 * raised WHILE a check is in flight. The offer listeners retire the sentence, but
 * by then it is already retired, so the offer left no trace and that check's
 * affirming verdict painted over the panel it had raised. The guard is per check
 * window (`offerSinceCheckStartRef`), so a window with no offer still earns the
 * sentence - both halves are asserted below.
 *
 * A SECOND SUBJECT was added to this file with the operator's report of
 * 2026-09-15: the server-update panel that hung on "Updating server" for ever.
 * Same harness, same boundary - `UpdateNotification` is mounted against the
 * shipped `window.api.updater` bridge, an offer is emitted, "Update server" is
 * pressed through its own `onClick`, and the assertions are about which copy and
 * which toast the panel hands back. What that section adds over the button's own
 * cases is the exit from the in-flight state: the `backend-update-error` event,
 * and the invoke resolving `false` with no event at all, which is the shape the
 * hang came from and the one a `catch` alone cannot see.
 *
 * HOW THIS HARNESS STANDS IN FOR A DOM, and why that is the honest shape here:
 * this repo has no jsdom and no react-test-renderer and adding one changes the
 * lockfile, so React is a cell-per-hook stand-in (the same approach as
 * `reconnect-page-gap.test.mjs` and `attachment-url.test.mjs`) and
 * `createElement`/`jsx` build a plain tree of `{ type, props }`. Nothing
 * downstream of the button executes, which is exactly the boundary under test:
 * the props the button HANDS the alert are what decides whether the sentence is
 * on screen. What this cannot show is pixels - that is the rendered evidence's
 * job, and the QA round's browser pass is the independent check of it.
 */

/* --------------------------------------------------------------- react stand-in */

/**
 * A cell-per-hook React.
 *
 * One cell per hook call in order, a setter that re-renders, dep-gated effects,
 * and refs that survive renders. It does NOT model React's scheduler, batching
 * or commit timing, and nothing here asserts on a frame: every assertion is
 * about the element tree the component returns after a stated sequence.
 */
function makeRuntime() {
	const cells = [];
	let cursor = 0;
	let effects = [];
	const runtime = { render: () => null };
	const rerender = () => {
		cursor = 0;
		effects = [];
		const out = runtime.render();
		const flushed = effects;
		effects = [];
		// A setter may be called during a render pass (an effect below), so each
		// pass flushes the effects IT queued rather than a shared list.
		for (const fn of flushed) fn?.();
		return out;
	};
	runtime.rerender = rerender;
	/**
	 * Begin a fresh component. The store object itself is created ONCE, at module
	 * scope, because the icon and primitive packages reach for its identity half
	 * while they are being loaded (see `forwardRef` below) - before any test runs.
	 * What a mount resets is the per-render state: cells, effects, the unmounted
	 * flag.
	 */
	runtime.reset = () => {
		// Run mounted effect cleanups before dropping hook cells so pending
		// 12s slow-wait timers in UpdateNotification are cleared between tests
		// and on suite exit instead of keeping the Node event loop open.
		runtime.unmounted = true;
		for (const cell of cells) {
			if (typeof cell?.cleanup === "function") {
				try {
					cell.cleanup();
				} catch {
					// Teardown must not mask a test result.
				}
			}
		}
		cells.length = 0;
		cursor = 0;
		effects = [];
		runtime.unmounted = false;
	};
	const slot = () => {
		const index = cursor++;
		if (!cells[index]) cells[index] = {};
		return cells[index];
	};
	const unchanged = (was, next) =>
		was !== undefined &&
		next !== undefined &&
		was.length === next.length &&
		was.every((value, index) => Object.is(value, next[index]));
	const store = {
		useState: (init) => {
			const cell = slot();
			if (!("state" in cell))
				cell.state = typeof init === "function" ? init() : init;
			return [
				cell.state,
				(value) => {
					const next = typeof value === "function" ? value(cell.state) : value;
					if (Object.is(next, cell.state)) return;
					cell.state = next;
					if (!runtime.unmounted) rerender();
				},
			];
		},
		useRef: (init) => {
			const cell = slot();
			if (!("ref" in cell)) cell.ref = { current: init };
			return cell.ref;
		},
		useCallback: (fn, deps) => {
			const cell = slot();
			if (!cell.fn || !unchanged(cell.deps, deps)) {
				cell.fn = fn;
				cell.deps = deps;
			}
			return cell.fn;
		},
		useMemo: (fn, deps) => {
			const cell = slot();
			if (!("value" in cell) || !unchanged(cell.deps, deps)) {
				cell.value = fn();
				cell.deps = deps;
			}
			return cell.value;
		},
		useEffect: (fn, deps) => {
			const cell = slot();
			if (unchanged(cell.deps, deps)) return;
			cell.cleanup?.();
			cell.deps = deps;
			effects.push(() => {
				cell.cleanup = fn();
			});
		},
		useLayoutEffect: (fn, deps) => {
			const cell = slot();
			if (unchanged(cell.deps, deps)) return;
			cell.cleanup?.();
			cell.deps = deps;
			effects.push(() => {
				cell.cleanup = fn();
			});
		},
		useInsertionEffect: () => {},
		useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
		useDebugValue: () => {},
		/*
		 * The identity-shaped half of React, which the icon and primitive packages
		 * call at MODULE SCOPE. None of it can decide what the section renders, so
		 * each is the smallest faithful stand-in: `forwardRef` returns the render
		 * function unchanged (its ref is a prop the button never passes), `memo` is
		 * the identity, and a context hands back its default value.
		 */
		forwardRef: (render) => render,
		memo: (component) => component,
		createContext: (value) => ({
			Provider: null,
			Consumer: null,
			_currentValue: value,
		}),
		useContext: (context) => context?._currentValue,
		createRef: () => ({ current: null }),
		cloneElement: (element, props) => ({
			...element,
			props: { ...element.props, ...props },
		}),
		isValidElement: (value) =>
			Boolean(value && typeof value === "object" && "type" in value),
		Children: { map: (children, fn) => [children].flat().map(fn) },
		useId: () => "affirmation-test-id",
		useImperativeHandle: () => {},
		startTransition: (fn) => fn(),
		useDeferredValue: (value) => value,
		useTransition: () => [false, (fn) => fn()],
	};
	runtime.store = store;
	return runtime;
}

/*
 * One store, created before the bundle is imported.
 *
 * `globalThis.__affirmationReact` has to exist by the time a module in the
 * bundle calls a React function at LOAD time - `lucide-react` builds its icons
 * with `forwardRef` at module scope, and the renderer's store module is created
 * the same way. A store that only existed once a test mounted the component
 * would be undefined for both.
 */
const standIn = makeRuntime();
globalThis.__affirmationReact = standIn.store;

// The element builder, kept in the fixture rather than in the test body so a
// tree assertion cannot be satisfied by a hand-made object.
const reactStandIn = `const R = () => globalThis.__affirmationReact;
export const useState = (...a) => R().useState(...a);
export const useEffect = (...a) => R().useEffect(...a);
export const useLayoutEffect = (...a) => R().useLayoutEffect(...a);
export const useInsertionEffect = (...a) => R().useInsertionEffect(...a);
export const useRef = (...a) => R().useRef(...a);
export const useCallback = (...a) => R().useCallback(...a);
export const useMemo = (...a) => R().useMemo(...a);
export const useSyncExternalStore = (...a) => R().useSyncExternalStore(...a);
export const useDebugValue = (...a) => R().useDebugValue(...a);
export const forwardRef = (...a) => R().forwardRef(...a);
export const memo = (...a) => R().memo(...a);
export const createContext = (...a) => R().createContext(...a);
export const useContext = (...a) => R().useContext(...a);
export const createRef = (...a) => R().createRef(...a);
export const cloneElement = (...a) => R().cloneElement(...a);
export const isValidElement = (...a) => R().isValidElement(...a);
export const Children = { map: (children, fn) => [children].flat().map(fn) };
export const useId = () => "affirmation-test-id";
export const useImperativeHandle = () => {};
export const startTransition = (fn) => fn();
export const useDeferredValue = (value) => value;
export const useTransition = () => [false, (fn) => fn()];
export const Fragment = Symbol.for("react.fragment");
/*
 * Real React exports its own version, and a package that reads it at MODULE
 * SCOPE cannot be bundled without it: html-react-parser compares it against
 * 16 to decide how it maps custom attributes, and a read of .split on
 * undefined threw before any case ran. The value is the React the app itself
 * installs.
 */
export const version = "18.3.1";
/*
 * A real element shape, because the props the component hands its alert ARE
 * the assertion: dropping them would make every case below vacuous.
 */
export const createElement = (type, props, ...children) => ({
	type,
	props: {
		...(props ?? {}),
		/*
		 * The classic form passes children as arguments and the automatic runtime
		 * passes them inside props. Only the FIRST form may overwrite
		 * props.children; writing undefined over it would erase exactly the
		 * message these cases read.
		 */
		...(children.length > 0
			? { children: children.length > 1 ? children : children[0] }
			: {}),
	},
});
/*
 * THE THIRD ARGUMENT OF THE AUTOMATIC RUNTIME IS THE KEY, NOT A CHILD (issue
 * #1762). jsx(type, props, key) and createElement(type, props, ...children) are
 * different contracts, and aliasing the second as the first made every keyed
 * element render its KEY as its only child: a sentence that wrapped a token in
 * <bdi key={part.at}> read "0" instead of the token's text, and the cases below
 * called a correct panel blank. The key is recorded on the element the way React
 * records it, and children stay wherever the runtime put them.
 */
const automatic = (type, props, key) => {
	const element = createElement(type, props);
	if (key !== undefined) element.key = key;
	return element;
};
export const jsx = automatic;
export const jsxs = automatic;
export const jsxDEV = automatic;
export default { useState, useEffect, useLayoutEffect, useInsertionEffect, useRef, useCallback, useMemo, useSyncExternalStore, useDebugValue, createElement, Fragment, version, jsx, jsxs, jsxDEV, forwardRef, memo, createContext, useContext, createRef, cloneElement, isValidElement, Children, useId, useImperativeHandle, startTransition, useDeferredValue, useTransition };`;

const jsxRuntimeStandIn = `export { createElement, jsx, jsxs, jsxDEV, Fragment } from "react";`;

const reactDomStandIn = `export const createPortal = (node) => node;
export const flushSync = (fn) => fn();
export const render = () => {};
export default { createPortal, flushSync, render };`;

const bundle = await build({
	stdin: {
		contents: `
			export { CheckForUpdatesButton } from "./src/renderer/src/shared/components/common/check-for-updates-button";
			export { FloatingAlert } from "./src/renderer/src/shared/components/common/floating-alert";
			/*
			 * The same primitive symbol the fixture barrel hands the component, so the
			 * control is found in the tree by identity rather than by a string this
			 * file could get wrong.
			 */
			export { Button } from "@shared/components/ui";
			/*
			* The server-update panel is the other half of this file's subject and now
			* its own sibling cases' mount: the panel the operator's "Updating server"
			* hang lived in.
			*/
			export { UpdateNotification } from "./src/renderer/src/shared/components/common/update-notification";
			/*
			 * THE PRODUCER'S OWN COMPOSER, so the panel case drives the sentence the app
			 * would send rather than a paraphrase a fixture could drift from. The module
			 * imports nothing at runtime (its failure vocabulary is a type-only import),
			 * so this joins the bundle without dragging the main process in.
			 */
			export { serverUpdateFailureSentence } from "./src/main/server-update-copy";
			/*
			 * The failure panel's own container, so the sentence UNDER TEST is read from
			 * the panel rather than from whatever else on screen happens to say it -
			 * which surface holds it is the whole attribution question (R2-1, QA Q2).
			 */
			export { CommandBlock, InstallerOutput, UpdateContainer } from "./src/renderer/src/shared/components/common/update-notification";
			/*
			 * The alert that carries an update-path failure's sentence. Exported so the
			 * harness can EXPAND it (below) rather than treat it as an opaque element:
			 * the message a user reads is rendered by this component, and the wrapper is
			 * deliberate - it is where the sentence and the machine's own words are kept
			 * in one place, so the app and the story cannot drift.
			 */
			export { UpdateErrorAlert } from "./src/renderer/src/shared/components/common/update-error-alert";
			export { PanelDetails } from "./src/renderer/src/shared/components/common/panel-details";
			/*
			 * The notice store, exported from THIS bundle rather than imported on the
			 * side: the harness drives the same module instance the component reads, or
			 * it would be opening a detail in a second copy of the store and the card
			 * would still render nothing.
			 */
			export { useUpdateNoticeStore } from "@shared/store/update-notice-store";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	/*
	 * The app's own JSX mode (`tsconfig.app.json`): esbuild would otherwise
	 * compile the classic `React.createElement` form and need a global `React`
	 * that a real renderer no longer imports either.
	 */
	jsx: "automatic",
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty" },
	plugins: [
		{
			name: "update-affirmation-fixture",
			setup(builder) {
				const stub = (namespace, contents) => {
					builder.onResolve({ filter: new RegExp(`^${namespace}$`) }, () => ({
						path: namespace,
						namespace: "affirmation-fixture",
					}));
					builder.onLoad(
						{ filter: /.*/, namespace: "affirmation-fixture" },
						() => ({
							contents,
							loader: "js",
							resolveDir: process.cwd(),
						}),
					);
				};
				// The dev-mode predicate reads `import.meta.env.DEV`, which is
				// undefined outside Vite; these cases are about the PRODUCTION
				// button, which is the only one that checks at all.
				builder.onResolve({ filter: /env-utils$/ }, () => ({
					path: "env-utils",
					namespace: "affirmation-env",
				}));
				builder.onLoad({ filter: /.*/, namespace: "affirmation-env" }, () => ({
					contents: "export const isDevelopmentMode = () => false;",
					loader: "js",
				}));
				/*
				 * The primitive barrel only. `Button` is what the control is made of and
				 * `Alert` is what the message is made of, and nothing about Q1 is decided
				 * inside either - the lifetime lived in the section component. Aliasing
				 * the barrel keeps this bundle to the files under test instead of pulling
				 * every Radix package in the app through it, with the element type still
				 * identity-comparable (`Button` is one symbol the fixture and the test
				 * share), which is what `press` finds the control by.
				 */
				builder.onResolve({ filter: /^@shared\/components\/ui$/ }, () => ({
					path: "ui",
					namespace: "affirmation-ui",
				}));
				builder.onLoad({ filter: /.*/, namespace: "affirmation-ui" }, () => ({
					contents: `export const Button = "Button";
						export const Alert = "Alert";
						export const Progress = "Progress";`,
					loader: "js",
				}));
				/*
				 * The deferred-updates store, narrowed to the two things this component
				 * asks of it. zustand's hook binding needs a real React renderer to
				 * subscribe through, and deferral is a sibling concern: what Q1 turns
				 * on is the alert's lifetime, and `clearDeferredUpdate` is the only
				 * member the section reads. Substituted rather than approximated, so a
				 * case here can never pass because the STORE did something.
				 */
				builder.onResolve({ filter: /deferred-updates-store$/ }, () => ({
					path: "deferred-updates-store",
					namespace: "affirmation-store",
				}));
				builder.onLoad(
					{ filter: /.*/, namespace: "affirmation-store" },
					() => ({
						contents: `export const UpdateType = { UI: "ui", BACKEND: "backend" };
export const useDeferredUpdatesStore = () => ({
	clearDeferredUpdate: () => {},
	/*
	 * The notification panel asks whether an offer is already deferred before it
	 * raises one, and defers on its own "Update later". Stubbed to the affirmative
	 * and to a no-op so a case here can never pass because the STORE decided.
	 */
	shouldShowUpdate: () => true,
	deferUpdate: () => {},
});`,
						loader: "js",
					}),
				);
				stub("react", reactStandIn);
				stub("react/jsx-runtime", jsxRuntimeStandIn);
				stub("react-dom", reactDomStandIn);
				stub("react-dom/client", reactDomStandIn);
				/*
				 * The disclosure's tooltip pulls the `radix-ui` aggregate, whose password
				 * fields import `flushSync` from react-dom. This harness has no DOM, so the
				 * whole primitive is substituted with pass-through elements: the case under
				 * test is the disclosure's collapsed state, not Radix's positioning.
				 */
				builder.onResolve({ filter: /^radix-ui$/ }, () => ({
					path: "radix",
					namespace: "affirmation-radix",
				}));
				builder.onLoad(
					{ filter: /.*/, namespace: "affirmation-radix" },
					() => ({
						contents: `const passthrough = ({ children }) => children;
const empty = () => null;
export const Tooltip = {
	Provider: passthrough,
	Root: passthrough,
	Trigger: passthrough,
	Portal: passthrough,
	Content: passthrough,
	Arrow: empty,
};`,
						loader: "js",
					}),
				);
			},
		},
	],
});

/*
 * Written to a real file rather than imported from a `data:` URL, for two
 * reasons the sibling suites already hit: a `data:` URL has no base for a
 * relative resolution, and a failure inside the bundle then reports as an
 * unreadable wall of base64 instead of the line that threw. Unlinked straight
 * after import, as `usage-container.test.mjs` does.
 */
const bundlePath = new URL("./_update-affirmation.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);

/* ------------------------------------------------------------------- the bridge */

/**
 * The `window.api.updater` the component sees.
 *
 * Every subscription is recorded so a case can deliver exactly the event a real
 * main process would send; `checkForAllUpdates` is resolved by hand so the
 * mid-flight states (a check started but not answered) are exact rather than
 * timing-dependent.
 */
/**
 * Opens the release detail for a surface, bound to the shipped store once the
 * bundle has been imported. Declared here because `updater.emit` (below) needs it
 * and the bundle's top-level await has not run yet at this point.
 */
let openNoticeDetail = () => {};

const updater = {
	handlers: new Map(),
	checks: [],
	/**
	 * Server-update attempts the panel started, each with its own resolver.
	 *
	 * `update-backend` is where the reported hang lived: it RESOLVES on failure, so
	 * a case has to be able to settle that promise by hand and see what the panel
	 * does with the answer it actually gets.
	 */
	backendUpdates: [],
	updateBackend(targetVersion) {
		return new Promise((resolve) => {
			updater.backendUpdates.push({ targetVersion, resolve });
		});
	},
	checkForAllUpdates(options) {
		return new Promise((resolve) => {
			updater.checks.push({ options, resolve });
		});
	},
	checkForBackendUpdates: async () => null,
	checkForUpdates(options) {
		return new Promise((resolve) => {
			updater.checks.push({ options, resolve });
		});
	},
	getLastInstallAttempt: async () => null,
	quitAndInstall: async () => false,
	installCombinedUpdate: async () => ({ status: "offer_changed" }),
	quitForUpdateInstall: async () => {},
	moveToApplications: async () => {},
	downloadUpdate: async () => [],
	on(event) {
		return (handler) => {
			updater.handlers.set(event, [
				...(updater.handlers.get(event) ?? []),
				handler,
			]);
			return () => {
				updater.handlers.set(
					event,
					(updater.handlers.get(event) ?? []).filter((h) => h !== handler),
				);
			};
		};
	},
	emit(event, payload) {
		/*
		 * AN OFFER IN THIS FILE STANDS FOR A CHECK THE READER ASKED FOR (issue #672).
		 *
		 * The app's own periodic news is a quiet band at the bottom of the window
		 * now, and the release CARD renders only while the detail is open - which an
		 * explicit check from Settings, or a press on the band, is what opens. Every
		 * case below is about the panels: which copy they hand back, which control
		 * they offer, what a press does. So the channel that carries an offer opens
		 * the detail first, and the cases keep asserting the surface they are about.
		 *
		 * The unsolicited presentation - the band, the segment gate, the deferral -
		 * is `scripts/update-indicator-segments.test.mjs`'s subject, driven on the
		 * shipped component in a real DOM. Nothing here is silent about that split:
		 * a card that no longer appears on its own is the behaviour this change
		 * ships, and these cases would be asserting the defect if they kept
		 * expecting it.
		 */
		if (event === "update-available") openNoticeDetail("ui");
		if (event === "backend-update-available") openNoticeDetail("backend");
		for (const handler of [...(updater.handlers.get(event) ?? [])])
			handler(payload);
	},
};

updater.onUpdateError = updater.on("update-error");
updater.onUpdateDevMode = updater.on("update-dev-mode");
updater.onBeforeQuitForUpdate = updater.on("before-quit-for-update");
updater.onBackendUpdateDevMode = updater.on("backend-update-dev-mode");
updater.onUpdateAvailable = updater.on("update-available");
updater.onUpdateNotAvailable = updater.on("update-not-available");
updater.onUpdateNpxAvailable = updater.on("update-npx-available");
updater.onUpdateDownloaded = updater.on("update-downloaded");
updater.onUpdateProgress = updater.on("update-progress");
updater.onBackendUpdateAvailable = updater.on("backend-update-available");
updater.onBackendUpdateNotAvailable = updater.on(
	"backend-update-not-available",
);
updater.onBackendUpdateCompleted = updater.on("backend-update-completed");
/*
 * Which phase a running update is in, announced as it changes: the in-flight panel
 * is one unchanging rectangle for a ~47 s install and a ~15 s restart without it
 * (UX U4).
 */
updater.onBackendUpdateProgress = updater.on("backend-update-progress");
/*
 * The channel the main process has always sent a failed server update on, and
 * which nothing subscribed to until the reported hang - so a case that does not
 * wire it would be modelling a renderer that cannot be fixed.
 */
updater.onBackendUpdateError = updater.on("backend-update-error");
updater.onBackendUpdateManualRequired = updater.on(
	"backend-update-manual-required",
);
updater.onUpdateInstallFailed = updater.on("update-install-failed");
updater.onUpdateInstallBlocked = updater.on("update-install-blocked");
updater.onUpdateInstallInFlight = updater.on("update-install-in-flight");
/*
 * The two halves of the pre-quit wait and its outcome (UX U4, U5): which step the
 * install the user just started is on, and the one line the launch after a
 * successful install owes them. Both are ordinary subscriptions, so a case that
 * wants to drive them emits on their channels like any other.
 */
updater.onUpdateInstallProgress = updater.on("update-install-progress");
updater.onUpdateInstallSucceeded = updater.on("update-install-succeeded");

globalThis.window = {
	api: {
		updater,
		/*
		 * The version the panel prints beside an offer. A renderer always has this
		 * bridge, and the notification panel reads it on mount.
		 */
		systemInfo: { getAppVersion: async () => "0.25.2" },
		openExternal: async () => {},
	},
};

/*
 * Imported AFTER the bridge exists, because the store module this component
 * imports is created at module scope: it must find the `window` a renderer has
 * rather than the bare global a test process starts with.
 */
const {
	CheckForUpdatesButton,
	FloatingAlert,
	UpdateErrorAlert,
	PanelDetails,
	Button,
	CommandBlock,
	InstallerOutput,
	UpdateContainer,
	UpdateNotification,
	serverUpdateFailureSentence,
	useUpdateNoticeStore,
} = await import(bundlePath.href);
await unlink(bundlePath);

/*
 * Bound here rather than at the declaration, because the store only exists once
 * the bundle has been imported - see the note beside `openNoticeDetail`.
 */
openNoticeDetail = (type) => {
	useUpdateNoticeStore.getState().openDetail(type);
};

/*
 * Real timers are left alone. The component schedules one 2s reset of its
 * manual-check flag, which nothing here asserts on, and stubbing `setTimeout`
 * globally would also stub node:test's own timeouts - a harness that can hang
 * its runner to save two seconds is a bad trade.
 */
const realSetTimeout = globalThis.setTimeout;

/* ------------------------------------------------------------------- helpers */

const CURRENT = {
	app: "current",
	server: "current",
	affirmation: "The application and server are up to date",
};

const SERVER_OFFER = { app: "current", server: "available", affirmation: null };
const INCONCLUSIVE = {
	app: "current",
	server: "unavailable",
	affirmation: null,
};

/**
 * Mount the shipped button and return a handle that renders on demand.
 *
 * `rerender` re-runs the component with the SAME cells, so state written by a
 * setter is visible to the next read - which is how a case observes what the
 * user would be looking at after a sequence.
 */
function mount({ appVersion, slowWaitHintMs } = {}) {
	standIn.reset();
	/*
	 * A fresh bridge per mount. A case that leaves a check unanswered (the
	 * supersession case does) would otherwise hand its promise to the NEXT case's
	 * `answer`, which would then resolve into a component that is no longer
	 * mounted - a harness artefact that would read as a product failure.
	 */
	updater.checks.length = 0;
	/*
	 * `appVersion` is the card's LIVE reading, handed down by `AppUpdatesSection` in
	 * the app (design D1). A case leaves it out to stand for a card that has not
	 * read the version yet.
	 */
	standIn.render = () => CheckForUpdatesButton({ appVersion, slowWaitHintMs });
	const handle = {
		runtime: standIn,
		tree: null,
		render() {
			handle.tree = standIn.rerender();
			return handle.tree;
		},
	};
	handle.render();
	return handle;
}

/**
 * Every node in the rendered tree, depth first.
 *
 * The stand-in React runtime builds ELEMENTS rather than rendering them, so a
 * component element is a node whose `type` is a function - which is what lets
 * `visible` find `FloatingAlert` by identity. `UpdateErrorAlert` is expanded
 * instead of returned, because it is a wrapper by design and the alert a user
 * reads is the one INSIDE it: without this, a wrapper that renders the message
 * would read as no message at all.
 */
function walk(node, out = []) {
	if (Array.isArray(node)) {
		for (const child of node) walk(child, out);
		return out;
	}
	if (!node || typeof node !== "object") return out;
	if (node.type === UpdateErrorAlert) {
		walk(node.type(node.props ?? {}), out);
		return out;
	}
	/*
	 * `PanelDetails` is expanded for the same reason: since review round 1 (D4)
	 * the machine's words are rendered through the SAME labelled, copyable line
	 * the by-hand and install panels use, and a case that treated the wrapper as
	 * opaque would read a failure's detail as an empty string.
	 */
	if (node.type === PanelDetails) {
		walk(node.type(node.props ?? {}), out);
		return out;
	}
	out.push(node);
	if (node.props) walk(node.props.children, out);
	return out;
}

/**
 * The LINES a message renders, one entry per child element.
 *
 * The failure alert renders two of them - a sentence and the machine's own
 * words under it - so a case about the copy has to be able to say which line it
 * means. Everything that only cares what the message says joins them instead.
 */
function linesOf(value) {
	if (value == null) return [];
	if (Array.isArray(value)) return value.flatMap(linesOf);
	if (typeof value === "string") return [value];
	if (typeof value === "object" && value.props) {
		/*
		 * The machine line carries its words as a PROP rather than as children -
		 * `PanelDetails` is the labelled, copyable line the panels already use
		 * (review round 1, D4) - so a case about which line says what reads it from
		 * there.
		 */
		if (value.type === PanelDetails) return [String(value.props.detail ?? "")];
		return [textOf(value.props.children)];
	}
	return [];
}

/**
 * Every string under a subtree, concatenated - what a message actually says.
 *
 * The failure alert renders two lines (a sentence and the machine's own words),
 * so a message is a subtree rather than one string child.
 *
 * WHY THE JOIN IS `""` AND NOT `" "` (issue #1762). A DOM concatenates sibling
 * text nodes with NOTHING between them: `<p>its <bdi>.lop-source</bdi> still</p>`
 * says "its .lop-source still", not "its  .lop-source  still". Joining with a
 * space put a separator between siblings that no reader ever sees, so the harness
 * reported a double space the moment a sentence gained an inline element - the
 * isolate this fix adds around a backticked token - and passed only for
 * sentences that happened to be one text node.
 */
function textOf(value) {
	if (typeof value === "string" || typeof value === "number") {
		return String(value);
	}
	if (Array.isArray(value)) {
		return value.map(textOf).filter(Boolean).join("");
	}
	if (value && typeof value === "object" && value.props) {
		return textOf(value.props.children);
	}
	return "";
}

/**
 * What the user can see of the button's own messages right now.
 *
 * Both alerts are read by their own `open` prop, because a closed alert renders
 * nothing whatever its message says - the distinction the defect turned on.
 */
function visible(handle) {
	const nodes = walk(handle.tree);
	const shown = nodes.filter(
		(node) => node.type === FloatingAlert && node.props?.open === true,
	);
	return shown.map((node) => {
		const lines = linesOf(node.props.children);
		return {
			variant: node.props.variant ?? "info",
			lines,
			text: lines.join(" "),
		};
	});
}

/** The affirmation currently on screen, or null. */
function affirmationOnScreen(handle) {
	const success = visible(handle).filter(
		(alert) => alert.variant === "success",
	);
	return success.length > 0
		? success.map((alert) => alert.text).join(" | ")
		: null;
}

/** Resolve the pending check the button started, and let its `await` land. */
async function answer(handle, verdict) {
	const pending = updater.checks.shift();
	assert.ok(pending, "the button must have started a check to answer");
	pending.resolve(verdict);
	// Two turns: the component's `await` continuation, then its re-render.
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	handle.render();
}

test("Q1: the sentence can be earned again after being taken back", async () => {
	const handle = mount();
	press(handle);
	await answer(handle, CURRENT);
	assert.equal(affirmationOnScreen(handle), CURRENT.affirmation);
	updater.emit("backend-update-available", {
		currentVersion: "0.54.43",
		latestVersion: "0.54.44",
	});
	handle.render();
	assert.equal(affirmationOnScreen(handle), null);
	// The user updates, checks again, and both channels are current: the
	// invalidation must not be a one-way latch.
	press(handle);
	await answer(handle, CURRENT);
	assert.equal(affirmationOnScreen(handle), CURRENT.affirmation);
});

test("Q1: unmounting mid-check cannot paint into a gone tree", async () => {
	const handle = mount();
	press(handle);
	handle.runtime.unmounted = true;
	const pending = updater.checks.shift();
	pending.resolve(CURRENT);
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	// The assertion is that this does not throw and that the tree is untouched;
	// React's own warning for a late `setState` is not observable here.
	assert.doesNotThrow(() => handle.render());
});

/**
 * R9 (QA round 2's O1): an offer raised WHILE a check is in flight.
 *
 * Here the two mechanisms disagree in TIME rather than in order. The manual check
 * retires the claim the moment it starts, so the offer that arrives mid-flight
 * calls `dismissAffirmation()` against an already-retired claim - a no-op - and
 * the offer is remembered nowhere. The verdict that follows then finds an
 * affirmation to paint and puts the sentence over the panel that offer raised,
 * which is the reported contradiction in miniature. QA measured the
 * service-level window at 1171 ms (`/tmp/pr172-qa2/race.mjs`) and it needs a
 * release published between the two checks' registry reads, which is narrow but
 * reachable: `checkForAllUpdates` takes no lock and the periodic `{silent:true}`
 * check overlaps the manual one by design.
 *
 * The second case is the same sequence with nothing raised in the window, and it
 * passes before the fix too: it is here so the guard cannot be satisfied by
 * refusing to paint the sentence at all.
 */
test("R9: an offer raised during a check keeps that check's verdict from affirming", async () => {
	const handle = mount();
	press(handle);
	handle.render();
	assert.equal(
		affirmationOnScreen(handle),
		null,
		"a started check claims nothing yet",
	);

	// The background path's own event, delivered while the manual check is in
	// flight and with no button involved at all.
	updater.emit("backend-update-available", {
		...SERVER_UPDATE_OFFER,
		manual: false,
	});
	handle.render();

	// The manual check now proves both channels current - the verdict QA's race
	// produced inside the offer's window.
	await answer(handle, CURRENT);
	assert.equal(
		affirmationOnScreen(handle),
		null,
		"the verdict must not paint over an offer raised during its check",
	);
});

test("R9: an offer before the check does not rob a later check of the sentence", async () => {
	const handle = mount();
	// The guard is the check's own window, not a latch on the session: an offer
	// that is already on screen when the next check starts does not stop that
	// check from earning the sentence (an earlier offer standing beside a
	// legitimately affirmed verdict is the separately recorded stale-panel case).
	updater.emit("backend-update-available", {
		...SERVER_UPDATE_OFFER,
		manual: false,
	});
	press(handle);
	await answer(handle, CURRENT);
	assert.equal(affirmationOnScreen(handle), CURRENT.affirmation);
});

/*
 * ------------------------------------------------- a failed server update
 *
 * The operator's report (2026-09-15): "Update server" in Settings put the panel
 * on "Updating server" and left it there forever. The server came back on the
 * old version, and the only thing that explains why - `backend-update-error`,
 * which every failing branch of `UpdateService.updateBackend` sends - reached no
 * listener, because the preload bridge never exposed it. The invoke RESOLVES
 * false rather than rejecting, and `updateBackend` cleared `checking` only in
 * its `catch`, so the panel had neither an event nor a rejection to leave on.
 *
 * These cases drive the SHIPPED panel through the SHIPPED bridge and assert what
 * the user is looking at: the in-flight panel is gone, and the reason is on the
 * standing failure panel that replaced it - the surface design round 1 asked for
 * (D1) and UX round 1 reached independently (U1), together with the two
 * properties those rounds turned on: a later offer supersedes the failure, and a
 * check's own failure is not read as an update's. What they cannot show is pixels
 * - that is the rendered evidence's job (`docs/evidence/common-updatenotification`),
 * and QA's browser pass is the independent check of it.
 */

/**
 * Mount the shipped notification panel, with its start-up check switched off.
 *
 * `autoCheck: false` is deliberate: the panel's mount-time check would put
 * "Checking for updates" up through a promise no case here holds, it re-runs with
 * the listener effect, and it re-issues the check behind every assertion - so the
 * states under test here are the ones an EVENT raises: the offer the main process
 * sends, a refusal, a failure. The parameter exists so a case that needs the check
 * in flight can ask for it, and the check-channel case prefers a check the user's
 * own control started for that same reason.
 */
function mountNotification({ autoCheck = false, slowWaitHintMs } = {}) {
	standIn.reset();
	updater.checks.length = 0;
	updater.backendUpdates.length = 0;
	/*
	 * A previous mount's subscriptions are dropped, so an event delivered below
	 * cannot be handled twice - by the panel under test and by an earlier case's.
	 */
	updater.handlers.clear();
	standIn.render = () => UpdateNotification({ autoCheck, slowWaitHintMs });
	const handle = {
		runtime: standIn,
		tree: null,
		render() {
			handle.tree = standIn.rerender();
			return handle.tree;
		},
	};
	handle.render();
	return handle;
}

/**
 * Whether the panel is carrying this exact line of copy.
 *
 * Read as a DOM reads it (issue #1762): the sentence is no longer always one
 * string child. Since the bidi fix it can hold a token inside an inline isolate
 * (`<bdi dir="ltr">`), so "this line" has to mean the subtree's text, which is
 * what a reader sees - still an EXACT match, never a substring.
 */
function showsText(handle, text) {
	return walk(handle.tree).some(
		(node) => textOf(node.props?.children) === text,
	);
}

/**
 * Every string of copy in the rendered tree, at any depth.
 *
 * `showsText` matches a line EXACTLY, which is right for copy the component owns
 * outright. It cannot express "no sentence here says Settings" or "this clause is
 * part of a longer paragraph", which is what the R3-2 assertions need.
 */
function allCopy(handle) {
	/*
	 * TEXT per node rather than "children that are a string" (issue #1762): a
	 * sentence with an inline isolate is children of mixed kinds, and a helper that
	 * skipped it would make every "the panel does not say X" case below pass by
	 * reading nothing.
	 */
	return walk(handle.tree)
		.map((node) => textOf(node.props?.children))
		.filter((value) => value !== "");
}

/**
 * Every string anywhere in the tree, joined - including the strings a paragraph
 * holds as an ARRAY of children rather than as one child.
 *
 * `allCopy` reads only children that are a string outright, which is right for the
 * copy a component owns as one line; the retained-record sentence is interleaved
 * ("The last update to version {x} ..."), so its words arrive as an array and a
 * case about them needs this flattened form.
 */
function allText(handle) {
	const strings = [];
	const visit = (value) => {
		if (typeof value === "string") {
			strings.push(value);
			return;
		}
		if (Array.isArray(value)) {
			for (const child of value) visit(child);
			return;
		}
		if (value && typeof value === "object" && value.props) {
			visit(value.props.children);
		}
	};
	visit(handle.tree);
	return strings.join(" ");
}

/** Every danger toast on screen right now, by the props the panel hands it. */
function dangerToasts(handle) {
	return visible(handle).filter((alert) => alert.variant === "danger");
}

/** Every success toast on screen right now (the completion sentence's carrier). */
function successToasts(handle) {
	return visible(handle).filter((alert) => alert.variant === "success");
}

/**
 * Every button in the rendered tree, in document order.
 *
 * The skew panel's footer order is a finding in its own right (design D4), and
 * order is a property no per-control lookup can express: `control()` finds one
 * button wherever it is.
 */
function buttons(handle) {
	return walk(handle.tree).filter((node) => node.type === Button);
}

/**
 * The sentence the FAILURE PANEL is carrying, or null when none is up.
 *
 * Read from inside the failed container rather than from the tree at large,
 * because the same sentence can also be a toast's - and which of the two holds
 * it is the whole of the attribution question (review R2-1, QA Q2).
 */
function failurePanelReason(handle) {
	const failed = walk(handle.tree).find(
		(node) => node.type === UpdateContainer && node.props?.tone === "failed",
	);
	if (!failed) return null;
	/*
	 * The sentence paragraph is the first `<p>` in the container, and its words may
	 * sit inside an inline isolate rather than directly as a string child (issue
	 * #1762), so the paragraph is found by having text at all - not by the shape of
	 * its children.
	 */
	const paragraph = walk(failed.props.children).find(
		(node) => node.type === "p" && textOf(node.props?.children) !== "",
	);
	return paragraph ? textOf(paragraph.props.children) : null;
}

/**
 * Step metadata precedes the cause. Read the failed panel's direct text-body
 * paragraph, not its first paragraph or text inside the record disclosure.
 */
function primaryFailureCauseNode(handle) {
	const failed = walk(handle.tree).find(
		(node) => node.type === UpdateContainer && node.props?.tone === "failed",
	);
	if (!failed) return null;
	return (
		[failed.props.children]
			.flat(Number.POSITIVE_INFINITY)
			.find(
				(node) =>
					node?.type === "p" &&
					(node.props?.className ?? "")
						.split(PRIMARY_CAUSE_CLASS_SEPARATOR)
						.includes("text-body"),
			) ?? null
	);
}

function primaryFailureCause(handle) {
	const paragraph = primaryFailureCauseNode(handle);
	return paragraph ? textOf(paragraph.props.children) : null;
}

/**
 * Every string of copy inside the panel's `failed` container, joined.
 *
 * Wider than `failurePanelReason` on purpose: the round-3 findings pinned here are
 * about what a failed panel does NOT say (the server panel names no durable
 * record) as much as what it does, and "this sentence appears nowhere in this
 * panel" is only checkable against all of it.
 */
function failedPanelCopy(handle) {
	const failed = walk(handle.tree).find(
		(node) => node.type === UpdateContainer && node.props?.tone === "failed",
	);
	if (!failed) return null;
	// Text per node, for the same reason `allCopy` reads it that way (issue #1762).
	return walk(failed.props.children)
		.map((node) => textOf(node.props?.children))
		.filter((value) => value !== "")
		.join(" ");
}

/** The toast the pinned box is showing right now, if any. */
function pinnedToast(handle) {
	return walk(handle.tree).find(
		(node) => node.type === FloatingAlert && node.props?.open === true,
	);
}

/** The panel's control for a given label, found in the tree it rendered. */
function control(handle, label) {
	const found = walk(handle.tree).find(
		(node) => node.type === Button && node.props?.children === label,
	);
	assert.ok(found, `the panel must render a "${label}" control`);
	return found;
}

/*
 * A report as the main process writes it: the sentence, and the PHASE that
 * produced it. The phase is what the renderer reads to decide the surface - an
 * attempt's reason belongs on the failure panel, a check's on the toast - so
 * these helpers name the producer rather than leaning on whether an attempt
 * happens to be running (review R2-1, QA Q2).
 */
const updateReport = (message) => ({ message, phase: "update" });
const checkReport = (message) => ({ message, phase: "check" });

/** The server offer the main process sends before it will run pip. */
const SERVER_UPDATE_OFFER = {
	currentVersion: "0.55.9",
	latestVersion: "0.55.10",
	updateCommand: "",
	canManageUpdate: true,
};

/** Press "Update server" and leave the panel in flight. */
function startServerUpdate(handle) {
	updater.emit("backend-update-available", SERVER_UPDATE_OFFER);
	handle.render();
	control(handle, "Update server").props.onClick();
	handle.render();
}

/** Settle the in-flight attempt the way the main process would. */
/**
 * Answer the check a component started, and let its continuation paint.
 *
 * The same two-turn settle `settleServerUpdate` uses, for the app-channel invoke
 * the failure card's own retry goes through: an `Error` outcome rejects it, a value
 * resolves it.
 */
async function settleCheck(handle, outcome) {
	const pending = updater.checks.shift();
	assert.ok(pending, "a check must be in flight to settle");
	pending.resolve(outcome instanceof Error ? Promise.reject(outcome) : outcome);
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	handle.render();
}

async function settleServerUpdate(handle, outcome) {
	const pending = updater.backendUpdates.shift();
	assert.ok(pending, "the panel must have started a server update to settle");
	if (outcome instanceof Error) pending.resolve(Promise.reject(outcome));
	else pending.resolve(outcome);
	// Two turns: the component's `await` continuation, then its re-render.
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	handle.render();
}

test("the server-update press carries the offered version and shows the in-flight panel", () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	assert.equal(updater.backendUpdates.length, 1);
	// The version travels with the request: the main process pins the pip
	// requirement to it, so a stale index cannot satisfy the request with the
	// version already installed.
	assert.equal(updater.backendUpdates[0].targetVersion, "0.55.10");
	assert.ok(
		showsText(handle, "Updating server"),
		"the press must put the in-flight panel up",
	);
});

test("backend-update-error takes the in-flight panel down and says why", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	assert.ok(showsText(handle, "Updating server"));

	// pip exited 0 having installed nothing, which is the operator's own log line.
	const reason =
		"The server update ran but the installed version did not change (still 0.55.9), so it is reported as failed.";
	updater.emit("backend-update-error", updateReport(reason));
	handle.render();

	assert.equal(
		showsText(handle, "Updating server"),
		false,
		"a reported failure must not leave the panel waiting",
	);
	/*
	 * The failure is a STANDING panel, not a toast (design D1, UX U1): measured
	 * against the toast, the same event ended in a 6-second message in the opposite
	 * corner whose only control was Dismiss, 625px below the panel slot, with the
	 * offer it replaced suppressed for the rest of the session.
	 */
	assert.ok(
		showsText(handle, "The server update didn't finish"),
		JSON.stringify(visible(handle)),
	);
	assert.ok(
		showsText(handle, reason),
		"the panel must carry main's own reason",
	);
	assert.equal(
		dangerToasts(handle).length,
		0,
		"one failure is one message, and it is the panel's",
	);
	// Both actions the finding asked for: an attempt the user can restart, and a
	// dismissal that defers the release.
	control(handle, "Try again");
	control(handle, "Update later");
});

/**
 * THE INCIDENT THE STRUCTURED CAUSE EXISTS FOR (2026-10-24).
 *
 * The updater exited 1 with `fresh PyPI latest is 0.88.4, not 0.89.0` on line 7 of
 * its stderr, behind two startup advisories long enough to consume
 * `installDiagnosisLines`' 800-character budget. The panel therefore showed the
 * advisories and no cause. These cases drive the shipped panel with the producer's
 * composed sentence for those facts and assert the cause is what the reader sees.
 */
const INCIDENT_STARTUP_OUTPUT = [
	"2026-10-24 16:42:26,743 - WARNING - /Users/operator/.local-operator/config.yml lost 1 setting(s) since the last launch: subagents.models.hi",
	"2026-10-24 16:42:27,154 - WARNING - the LOADED page of the project store carries 2 rows named 'minerva-assigned-mr-release-20261013'",
].join("\n");
const STRUCTURED_FAILURE = {
	step: "publish",
	kind: "publication",
	exitCode: 1,
	error: "fresh PyPI latest is 0.88.4, not 0.89.0; retry lop update",
	target: "0.89.0",
	installVersion: "0.88.4",
	runningVersion: "0.88.4",
	restartable: false,
	appOwnedEnvironment: false,
	command: "lop update",
};

/** The legacy sentence every structured payload still carries, unused by its arm. */
const legacySentence = () =>
	serverUpdateFailureSentence({
		rebuildRoute: false,
		ran: true,
		exitCode: 1,
		groupSurvived: false,
		diagnosis: INCIDENT_STARTUP_OUTPUT,
		target: "0.89.0",
		after: "0.88.4",
		before: "0.88.4",
		updateCommand: "lop update",
	});

test("a structured failure is a cause line and a remedy, with the machine record collapsed", () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: INCIDENT_STARTUP_OUTPUT,
		failure: STRUCTURED_FAILURE,
	});
	handle.render();

	assert.equal(showsText(handle, "Updating server"), false);
	assert.ok(
		showsText(handle, "The server update didn't finish"),
		JSON.stringify(visible(handle)),
	);
	// D1/U4: the plain-language cause is its own primary-ink line, not a clause
	// 16 words into a paragraph, and it is composed from the translated keys.
	assert.ok(showsText(handle, "Publish step"));
	assert.ok(showsText(handle, "Version 0.89.0 is not on PyPI yet."));
	assert.ok(
		showsText(
			handle,
			"The release is still publishing; try again in a few minutes.",
		),
	);
	assert.ok(showsText(handle, "Nothing was restarted."));
	/*
	 * U6/D3: no command, exit status or second retry instruction in the primary
	 * block. The updater's verbatim line lives in the raw record.
	 */
	const copy = allText(handle);
	assert.doesNotMatch(copy, /lop update/);
	assert.doesNotMatch(copy, /exited 1/);
	assert.doesNotMatch(copy, /retry lop update/);
	// The raw block survives as the fallback record, handed the stream head.
	const outputBlock = walk(handle.tree).find(
		(node) => node.type === InstallerOutput,
	);
	assert.ok(outputBlock, "the raw output must keep its own block");
	assert.match(outputBlock.props.output, /config\.yml lost 1 setting\(s\)/);
	control(handle, "Try again");
	control(handle, "Update later");
	assert.equal(dangerToasts(handle).length, 0);
});

test("the serve arm offers a restart, not a repeat install (U1)", () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: {
			step: "services",
			kind: "serve",
			exitCode: 1,
			error: "the server did not move onto 0.89.0",
			target: "0.89.0",
			installVersion: "0.89.0",
			runningVersion: "0.88.4",
			restartable: true,
			appOwnedEnvironment: true,
			command: null,
		},
	});
	handle.render();

	assert.ok(
		showsText(handle, "The server is still on the old version"),
		"the heading must not say the update did not install (F3)",
	);
	assert.ok(
		showsText(
			handle,
			"The install finished, but the server is still running 0.88.4.",
		),
	);
	assert.ok(
		showsText(handle, "The app started this server, so it can restart it now."),
	);
	assert.equal(
		showsText(handle, "Nothing was restarted."),
		false,
		"the install landed, so the consequence is false (F1)",
	);
	assert.equal(showsText(handle, "Try again"), false);
	control(handle, "Restart the server").props.onClick();
	handle.render();
	// The restart press re-enters the app's own managed update path at the version
	// already on disk, which is how the skew panel performs the same restart.
	assert.equal(updater.backendUpdates.length, 2);
	assert.equal(updater.backendUpdates[1].targetVersion, "0.89.0");
});

test("a serve failure the app may not restart names the owning account instead", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: {
			step: "services",
			kind: "serve",
			exitCode: 1,
			error: "the server did not move onto 0.89.0",
			target: "0.89.0",
			installVersion: "0.89.0",
			runningVersion: "0.88.4",
			restartable: false,
			appOwnedEnvironment: false,
			command: null,
		},
	});
	handle.render();
	assert.ok(
		showsText(
			handle,
			"This server was not started by the app, so restart it from the account that owns this install.",
		),
	);
	assert.equal(showsText(handle, "Restart the server"), false);
	assert.equal(
		showsText(handle, "Try again"),
		false,
		"a repeat install is not the remedy this arm names",
	);
	control(handle, "Update later");
});

test("a serve failure with no running reading does not borrow the new version (R2-F2)", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: {
			step: "services",
			kind: "serve",
			exitCode: 1,
			error: "the server did not move onto 0.89.0",
			target: "0.89.0",
			installVersion: "0.89.0",
			runningVersion: null,
			restartable: false,
			appOwnedEnvironment: false,
			command: null,
		},
	});
	handle.render();
	assert.ok(
		showsText(
			handle,
			"The install finished, but the server did not move onto it.",
		),
	);
	assert.equal(
		showsText(handle, "still running 0.89.0"),
		false,
		"the version that landed is not the version that is running",
	);
});

test("the stopped-group safety clause rides the structured failure (R2-F3)", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: INCIDENT_STARTUP_OUTPUT,
		failure: {
			...STRUCTURED_FAILURE,
			groupSurvived: true,
		},
	});
	handle.render();
	assert.ok(
		showsText(
			handle,
			"The updater was stopped; something it started may still be replacing the install.",
		),
	);
});

test("the unknown arm shows the cause it was given and still points at the record", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	/*
	 * `installerOutput` and `error` are DELIBERATELY THE SAME SENTENCE here: the record
	 * carries it whichever branch renders, so a whole-tree match would pass even while
	 * the panel printed the old caption. The assertions below separate the two carriers.
	 */
	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: "unexpected state",
		failure: {
			step: "install",
			kind: "unknown",
			exitCode: 1,
			error: "unexpected state",
			target: "0.89.0",
			installVersion: "0.88.4",
			runningVersion: "0.88.4",
			restartable: false,
			appOwnedEnvironment: false,
			command: null,
		},
	});
	handle.render();
	/*
	 * THE PRIMARY LINE IS THE CAUSE (this case previously asserted the opposite).
	 *
	 * U3 dropped the cause because the remedy sentence began "The updater did not name a
	 * cause." - true only for a block with no sentence, which the contract makes
	 * impossible for `unknown`. `showsText` matches a NODE'S OWN TEXT exactly, so the
	 * raw record (which carries the same string as a prop) cannot satisfy it: only a line
	 * the panel prints can.
	 */
	assert.ok(
		showsText(handle, "unexpected state"),
		"the panel must print the cause the updater named",
	);
	assert.doesNotMatch(
		failedPanelCopy(handle) ?? "",
		/did not name a cause/,
		"the false caption must not survive beside a real cause",
	);
	// The next step stays reachable...
	control(handle, "Try again");
	// ...and so does the machine record, which is the only surface that owns the raw text.
	const record = walk(handle.tree).find(
		(node) => node.type === InstallerOutput,
	);
	assert.ok(record, "the collapsed record must still be reachable");
	assert.match(
		String(record.props.output ?? ""),
		/unexpected state/,
		"the record still carries the installer's own sentence",
	);
});

test("the refused arm gives a terminal route and no unconditional retry (U2)", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: "lop-update: REFUSING to release a stale ref",
		failure: {
			step: "check",
			kind: "refused",
			exitCode: 1,
			error: "lop-update: REFUSING to release a stale ref",
			target: "0.89.0",
			installVersion: "0.88.4",
			runningVersion: "0.88.4",
			restartable: false,
			appOwnedEnvironment: true,
			command: "lop-update",
		},
	});
	handle.render();
	assert.ok(
		showsText(
			handle,
			"Bring this machine's checkout up to date, then try again.",
		),
	);
	assert.equal(
		showsText(handle, "Try again"),
		false,
		"the panel must not invite the refusal again",
	);
	const commandBlock = walk(handle.tree).find(
		(node) => node.type === CommandBlock,
	);
	assert.ok(commandBlock, "the terminal escape hatch must be reachable");
	assert.equal(commandBlock.props.command, "lop-update");
	control(handle, "Update later");
});

test("the consequence is suppressed where the install did land (F1)", () => {
	for (const step of ["services", "report"]) {
		const handle = mountNotification();
		startServerUpdate(handle);
		updater.emit("backend-update-error", {
			message: legacySentence(),
			phase: "update",
			installerOutput: null,
			failure: {
				step,
				kind: "unknown",
				exitCode: 1,
				error: "unexpected state",
				target: "0.89.0",
				installVersion: "0.89.0",
				runningVersion: "0.88.4",
				restartable: false,
				appOwnedEnvironment: false,
				command: null,
			},
		});
		handle.render();
		assert.equal(
			showsText(handle, "Nothing was restarted."),
			false,
			`${step}: the install landed, so the consequence is false`,
		);
	}
});

test("an older payload without a failure block keeps today's copy and does not crash", () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	const legacy = serverUpdateFailureSentence({
		rebuildRoute: false,
		ran: true,
		exitCode: 1,
		groupSurvived: false,
		diagnosis: INCIDENT_STARTUP_OUTPUT,
		target: "0.89.0",
		after: "0.88.4",
		before: "0.88.4",
		updateCommand: "lop update",
	});
	// No `failure` field at all: the shape every build that predates the contract
	// sends.
	updater.emit("backend-update-error", {
		message: legacy,
		phase: "update",
		installerOutput: INCIDENT_STARTUP_OUTPUT,
	});
	handle.render();

	assert.ok(
		showsText(handle, legacy),
		`the older sentence must render unchanged: ${legacy}`,
	);
	assert.equal(
		showsText(handle, "It stopped at"),
		false,
		"an older backend must not gain a cause clause it cannot back with data",
	);
	assert.equal(dangerToasts(handle).length, 0);
	control(handle, "Try again");
});

test("a resolved false with no event still leaves the panel and says something", async () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	// The shape the renderer has to survive: no event at all, just the resolved
	// value - `update-backend` reports every failure this way.
	await settleServerUpdate(handle, false);

	assert.equal(
		showsText(handle, "Updating server"),
		false,
		"the invoke settling is an outcome, not a reason to keep waiting",
	);
	// The backstop names the release it was updating to, which is the fact the
	// reader can check - and it does NOT send them to a log this app cannot open
	// (design D3).
	assert.ok(
		showsText(handle, "The server update to 0.55.10 did not complete."),
		JSON.stringify(visible(handle)),
	);
	assert.equal(dangerToasts(handle).length, 0);
});

/**
 * The failure is not sticky, and the offer takes the slot back.
 *
 * UX U1: after one failed update the offer was suppressed for the rest of the
 * session - a later check found the release, stored it, and painted nothing,
 * because only this component's own calls ever cleared the error state. The
 * designer's round measured the same end state independently (D1).
 */
test("a later offer supersedes the failure and repaints the offer panel", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	updater.emit(
		"backend-update-error",
		updateReport("The server update failed to install."),
	);
	handle.render();
	assert.ok(showsText(handle, "The server update didn't finish"));

	// The 5-minute check finds the release again.
	updater.emit("backend-update-available", {
		...SERVER_UPDATE_OFFER,
		latestVersion: "0.55.11",
	});
	handle.render();

	assert.equal(
		showsText(handle, "The server update didn't finish"),
		false,
		"a fresh offer is newer news than the failure it supersedes",
	);
	assert.ok(showsText(handle, "Server update available"));
	control(handle, "Update server");
});

/**
 * `Try again` re-runs the attempt, which also clears the notice.
 *
 * Nothing about a failed update may be permanently sticky: the panel's own action
 * has to return the surface to the in-flight state it started in, or the notice
 * would sit there with a button that appears to do nothing.
 */
test("Try again starts a second attempt and clears the failure", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	updater.emit(
		"backend-update-error",
		updateReport("The server update failed to install."),
	);
	handle.render();

	control(handle, "Try again").props.onClick();
	handle.render();

	assert.equal(showsText(handle, "The server update didn't finish"), false);
	assert.ok(showsText(handle, "Updating server"));
	assert.equal(
		updater.backendUpdates.length,
		2,
		"a second attempt was started",
	);
	assert.equal(
		updater.backendUpdates[1].targetVersion,
		"0.55.10",
		"the retry asks for the same release",
	);
});

/**
 * The check's own failure is not the update's (review R1-2).
 *
 * `backend-update-error` carries two different things: the failing branches of
 * `UpdateService.updateBackend`, and three branches of `checkForBackendUpdates`
 * ("Unable to determine backend version.") that fire on a check the user pressed.
 * Reading the second as an update outcome ended "Checking for updates" early and
 * marked an idle attempt terminal; the message still has to reach the user, so it
 * takes the toast.
 *
 * The check in flight here is one the user's own button started (the refusal panel's
 * own `Check for updates`), not the panel's mount check: the mount check re-runs
 * with the effect and would restart the check behind every assertion, which is a
 * property of this harness's stand-in React rather than of the component.
 */
test("a check-time failure does not end the check or claim an attempt", () => {
	const handle = mountNotification();
	// A refusal the user has to act on renders the panel whose own control starts
	// the check - reachable with `autoCheck` off, unlike the mount-time check.
	updater.emit("update-install-blocked", {
		code: "installed-bundle-not-sealed",
		version: "0.19.5",
		message: "The downloaded update did not pass its integrity check.",
		remedy: { text: "Download a fresh copy." },
	});
	handle.render();
	control(handle, "Check for updates").props.onClick();
	handle.render();
	assert.ok(showsText(handle, "Checking for updates"));

	updater.emit(
		"backend-update-error",
		checkReport("Unable to determine backend version."),
	);
	handle.render();

	assert.ok(
		showsText(handle, "Checking for updates"),
		"a check's failure is not an update outcome",
	);
	assert.equal(showsText(handle, "The server update didn't finish"), false);
	const toasts = dangerToasts(handle);
	assert.equal(toasts.length, 1, JSON.stringify(visible(handle)));
	assert.match(toasts[0].text, /Unable to determine backend version/);
});

/**
 * A keyed update-service sentence reaches the toast AS the sentence, in a
 * language the English-tuned classifier cannot read (PR #1760, design round 1,
 * D1). The zh-CN refusal below has no space-separated words, so
 * `isAuthoredSentence` called it machine output and the toast headlined "the
 * update check could not finish" over a refusal that was no check. The producer
 * now says the message is its own (`authored`), and the toast carries that flag
 * from the report to `updateErrorCopy`. The unmarked twin is the negative
 * control: the same text without the mark is still demoted, so this case fails
 * if the wiring (not just the copy function, which
 * `update-authored-copy.test.mjs` covers) is dropped.
 */
test("a producer-marked sentence is the toast's sentence even when the classifier cannot read the language", () => {
	const zh = "服务器更新已在运行。请等待其完成后再开始新的更新。";
	const incomplete = /could not finish/i;

	const marked = mountNotification();
	updater.emit("backend-update-error", {
		...checkReport(zh),
		authored: "message",
	});
	marked.render();
	const [toast] = dangerToasts(marked);
	assert.ok(toast, JSON.stringify(visible(marked)));
	assert.ok(toast.text.includes(zh), toast.text);
	assert.equal(incomplete.test(toast.text), false, toast.text);

	const unmarked = mountNotification();
	updater.emit("backend-update-error", checkReport(zh));
	unmarked.render();
	const [demoted] = dangerToasts(unmarked);
	assert.ok(demoted, JSON.stringify(visible(unmarked)));
	assert.match(demoted.text, incomplete, "control: unmarked is demoted");
});

/**
 * THE OPERATOR'S STALL, at the surface they watched: the checking frame must
 * clear when the check is ANSWERED, and the answer the deadline produces is a
 * failure - so it clears into the sentence the copy already has, not into
 * silence and not into the machine's raw string.
 *
 * The main-process half (a feed that never answers is abandoned at its
 * deadline) is `update-robustness.test.mjs`; this is what the shipped panel
 * does with the rejection it produces. The rejection IS the shape: a check the
 * user asked for rethrows, and the component's catch is the only path that
 * reports it.
 */
test("the checking frame clears when the deadline rejects the check", async () => {
	const handle = mountNotification();
	// The refusal panel's own control starts the check the user asked for -
	// the half of the operator's rule that reports a failure.
	updater.emit("update-install-blocked", {
		code: "installed-bundle-not-sealed",
		version: "0.19.5",
		message: "The downloaded update did not pass its integrity check.",
		remedy: { text: "Download a fresh copy." },
	});
	handle.render();
	control(handle, "Check for updates").props.onClick();
	handle.render();
	assert.ok(
		showsText(handle, "Checking for updates"),
		"the frame is up while the check is unanswered",
	);

	await settleCheck(
		handle,
		new Error(
			"net::ERR_TIMED_OUT - the update feed did not answer within 30s, so the attempt was abandoned",
		),
	);

	assert.equal(
		showsText(handle, "Checking for updates"),
		false,
		"the bounded failure clears the frame",
	);
	const toasts = dangerToasts(handle);
	assert.equal(toasts.length, 1, JSON.stringify(visible(handle)));
	assert.match(
		toasts[0].text,
		/could not reach the update server/i,
		"the sentence this family already has",
	);
	assert.match(toasts[0].text, /net::ERR_TIMED_OUT/);
	assert.equal(
		toasts[0].text.includes("was abandoned"),
		false,
		"the machine's own code is the subordinate line, not the message",
	);
});

/**
 * THE BOUNDED WAIT SAYS SO (UX U1, remediation round 1).
 *
 * Three surfaces watch the same class of wait - the check ladder, which can
 * run ~94 s, and the download stage's ~90 s no-progress bound - and each
 * rendered as one still image until the moment it ended, which is how a
 * bounded wait still read as a hung app. The line appears only once the wait
 * has outlasted the delay, and it is copy: no control is added and none of the
 * no-dismiss / no-cancel decisions move. The delay is narrowed through the
 * same override the components take, because the shipped twelve seconds are
 * exactly what a test must not sit through.
 */
test("the settings button says a long check is still running", async () => {
	const handle = mount({ slowWaitHintMs: 20 });
	press(handle);
	handle.render();
	assert.equal(
		allText(handle).includes("Still checking"),
		false,
		"a fresh check shows no line yet",
	);
	await new Promise((resolve) => realSetTimeout(resolve, 60));
	handle.render();
	assert.match(
		allText(handle),
		/Still checking/,
		"the line arrives once the wait outlasts the delay",
	);
	await settleCheck(handle, new Error("net::ERR_TIMED_OUT"));
	assert.equal(
		allText(handle).includes("Still checking"),
		false,
		"the line leaves with the wait",
	);
});

test("the checking card says a long check is still running", async () => {
	const handle = mountNotification({ slowWaitHintMs: 20 });
	// The refusal panel's own control starts the check, the route the sibling
	// case takes; `autoCheck` would re-run the mount effect on every render this
	// harness makes, re-arming the frame after the settle.
	updater.emit("update-install-blocked", {
		code: "installed-bundle-not-sealed",
		version: "0.19.5",
		message: "The downloaded update did not pass its integrity check.",
		remedy: { text: "Download a fresh copy." },
	});
	handle.render();
	control(handle, "Check for updates").props.onClick();
	handle.render();
	assert.ok(
		showsText(handle, "Checking for updates"),
		"the frame is up while the check is unanswered",
	);
	assert.equal(
		allText(handle).includes("Still checking"),
		false,
		"a fresh check shows no line yet",
	);
	await new Promise((resolve) => realSetTimeout(resolve, 60));
	handle.render();
	assert.match(
		allText(handle),
		/Still checking/,
		"the line arrives once the wait outlasts the delay",
	);
	await settleCheck(
		handle,
		new Error(
			"net::ERR_TIMED_OUT - the update feed did not answer within 30s, so the attempt was abandoned",
		),
	);
	assert.equal(
		showsText(handle, "Checking for updates"),
		false,
		"the bounded failure clears the frame",
	);
	assert.equal(
		allText(handle).includes("Still checking"),
		false,
		"the line leaves with the frame",
	);
});

test("the download panel says a stalled download is still running", async () => {
	const handle = mountNotification({ slowWaitHintMs: 20 });
	updater.emit("update-available", { version: "9.9.9" });
	handle.render();
	assert.ok(showsText(handle, "Update available"), "the offer is up");
	const held = new Promise(() => {});
	const original = updater.downloadUpdate;
	updater.downloadUpdate = () => held;
	try {
		control(handle, "Download update").props.onClick();
		handle.render();
		assert.equal(
			allText(handle).includes("Still downloading"),
			false,
			"a fresh download shows no line yet",
		);
		await new Promise((resolve) => realSetTimeout(resolve, 60));
		handle.render();
		assert.match(
			allText(handle),
			/Still downloading/,
			"the line arrives once the wait outlasts the delay",
		);
	} finally {
		updater.downloadUpdate = original;
	}
});

/**
 * A check's failure cannot become the attempt's reason (review R2-1, QA Q2).
 *
 * A server update takes minutes and the sibling surfaces stay live, so a check
 * the user pressed elsewhere can fail inside one. Both reports arrive on the same
 * channel, and until the phase travelled with them the panel decided by asking
 * whether an attempt was in flight - which is true of the check as well - so the
 * check's "Unable to determine backend version." stood as the update's failure
 * while the update's own reason went to the toast. QA measured that this did not
 * self-correct: the wrong sentence stood until a later offer replaced the panel.
 */
test("a check's failure during an attempt cannot own the failure panel", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	assert.ok(showsText(handle, "Updating server"));

	const checkFailure = "Unable to determine backend version.";
	updater.emit("backend-update-error", checkReport(checkFailure));
	handle.render();

	// The attempt is untouched, and the check's sentence is where a check's
	// failure has always gone.
	assert.ok(
		showsText(handle, "Updating server"),
		"a check's failure must not end the attempt",
	);
	assert.equal(
		failurePanelReason(handle),
		null,
		"a check's sentence must not stand as the update's failure",
	);
	const toasts = dangerToasts(handle);
	assert.equal(toasts.length, 1, JSON.stringify(visible(handle)));
	assert.match(toasts[0].text, /Unable to determine backend version/);

	// The attempt's own reason arrives, and THAT is what the panel carries.
	const attemptReason = "The server update ran but installed nothing.";
	updater.emit("backend-update-error", updateReport(attemptReason));
	handle.render();

	assert.equal(
		failurePanelReason(handle),
		attemptReason,
		"the panel must carry the attempt's own sentence",
	);
	assert.notEqual(failurePanelReason(handle), checkFailure);
});

/*
 * ------------------------------------------- the copy the panels claim (R3-2)
 *
 * Round 3 removed the server failure panel's "This is also recorded in Settings,
 * under Application updates." and added the in-flight panel's "The update can't be
 * interrupted." Neither was asserted anywhere - `grep` found only the two literals
 * - and `pnpm check-evidence` is DEFERRED on this machine (the sweep lease is
 * peer-held), so the re-captured frames are derived rather than sweep-certified
 * and are the only record of what the copy said. The same mis-copy could arrive
 * again with a green suite. These two cases pin the copy in code instead.
 */

test("the server failure panel names no record, while the install panel still does", () => {
	/*
	 * Both halves, because the defect was a sentence COPIED between the two panels:
	 * "recorded in Settings" is true on the install failure - `writePendingInstallMarker`
	 * writes it in the `quit-and-install` handler and the marker-recovery path, and
	 * `get-last-install-attempt` reads it back - and false on the server failure, where
	 * `updateBackend` writes nothing and the Settings card has no other failure source
	 * (UX U5). Asserting only the absence would let the sentence vanish from both.
	 */
	const install = mountNotification();
	updater.emit("update-install-failed", {
		targetVersion: "0.25.9",
		message: "The last update to version 0.25.9 didn't finish.",
		remedy: { text: "Download a fresh copy of the application." },
		attempts: 1,
	});
	install.render();
	assert.match(
		String(failedPanelCopy(install)),
		/This is also recorded in Settings, under Application updates\./,
	);

	const server = mountNotification();
	startServerUpdate(server);
	updater.emit(
		"backend-update-error",
		updateReport(
			"The server update to 0.55.10 did not take effect: the server is still on 0.55.9.",
		),
	);
	server.render();
	const copy = failedPanelCopy(server);
	assert.ok(copy, "the server failure panel must be up");
	assert.match(copy, /The server update didn't finish/);
	assert.doesNotMatch(copy, /Settings/);
});

test("the in-flight panel says the update cannot be interrupted", () => {
	/*
	 * The copy half of UX U2, and it is the whole of that half: there is no cancel
	 * control, so this sentence is what keeps a mis-press from reading as a dead end.
	 */
	const handle = mountNotification();
	startServerUpdate(handle);
	assert.ok(
		allCopy(handle).some((text) =>
			text.includes("The update can't be interrupted"),
		),
		JSON.stringify(allCopy(handle)),
	);

	/*
	 * And it is the UPDATE's clause, not a property of any wait panel: the check's
	 * own in-flight state must not carry it (QA R3-F10b).
	 */
	const checking = mountNotification({ autoCheck: true });
	checking.render();
	assert.ok(
		allCopy(checking).some((text) => text.includes("Checking for updates")),
		JSON.stringify(allCopy(checking)),
	);
	assert.equal(
		allCopy(checking).some((text) => text.includes("can't be interrupted")),
		false,
	);
});

test("a message with no panel to sit beside still renders the toast", () => {
	/*
	 * The regression this file's fix first introduced: with the toast folded into the
	 * panel branches, a message that belongs to NO panel state - a failed check, a
	 * rejected download - had no branch left to render it, and the component fell
	 * through to nothing at all. The toast is the only surface for those, so the
	 * fall-through carries it (and this case fails without that call).
	 *
	 * No attempt is in flight and nothing is on offer here, which is the state a
	 * failed background check leaves the panel in.
	 */
	const handle = mountNotification();
	updater.emit(
		"backend-update-error",
		checkReport("Unable to determine backend version."),
	);
	handle.render();

	const toasts = dangerToasts(handle);
	assert.equal(toasts.length, 1, JSON.stringify(visible(handle)));
	assert.match(toasts[0].text, /Unable to determine backend version/);
	assert.equal(showsText(handle, "The server update didn't finish"), false);
});

/**
 * One message in the pinned box, and the error is the half that takes it (UX U6).
 *
 * The offer panel carries its own `FloatingAlert`, and a failed check carries
 * another. Both are pinned to `right-4 bottom-4 z-50`, so the pair was one painted
 * over the other and which of them a reader saw came down to DOM order. The
 * precedence is now stated: while an error is set the box holds the error and the
 * branch's own notice is not rendered beside it (the notice repeats what the panel
 * already says), and closing the error clears it, so the box is free for the next
 * message rather than being held by one the reader has already dismissed.
 *
 * UX read the collision from the classes and the DOM and had no browser to see it
 * with, so this case is the driven one: it mounts the shipped panel and counts
 * what is pinned in that corner.
 */
/**
 * The skew notice speaks only when there IS a skew.
 *
 * The rig's own false alarm, caught end to end: the check that follows an
 * install which is already current carries `runningVersion` equal to `version`,
 * and the panel headed that machine "The server is on an older build than the
 * install" while both readings were 0.56.2 - and its remedy line said restart a
 * server that was already up to date. A notice built on two equal readings is not
 * a smaller version of the truth, it is a different statement.
 */
test("readings that agree raise no skew notice, and readings that differ do", () => {
	const handle = mountNotification();
	updater.emit("backend-update-not-available", {
		version: "0.56.2",
		runningVersion: "0.56.2",
		restartable: true,
	});
	handle.render();
	assert.equal(
		allCopy(handle).some((text) => /older build than the install/.test(text)),
		false,
		JSON.stringify(allCopy(handle)),
	);

	// The mirror, so the guard cannot pass by never rendering the notice at all.
	updater.emit("backend-update-not-available", {
		version: "0.56.2",
		runningVersion: "0.56.0",
		restartable: true,
		appOwnedEnvironment: true,
	});
	handle.render();
	const copy = allCopy(handle);
	assert.ok(
		copy.some((text) => /older build than the install/.test(text)),
		JSON.stringify(copy),
	);
	assert.ok(
		copy.some((text) => /install is up to date \(0\.56\.2\)/.test(text)),
		JSON.stringify(copy),
	);
	assert.ok(
		copy.some((text) => /is still running 0\.56\.0/.test(text)),
		JSON.stringify(copy),
	);
	/*
	 * AND IT OFFERS THE ACTION RATHER THAN ONLY DESCRIBING IT (UX U2, which is what
	 * this assertion used to be about). It pinned "Restart Local Operator and the
	 * server comes back on the new build" - a true fact with nothing to press, so the
	 * panel's only control was `Understood` and a reader who wanted the new build had
	 * to work out for themselves that quitting the app was the step. The sentence now
	 * names the action and the control performs it, on the arm where the app owns the
	 * daemon it is talking about.
	 */
	assert.ok(
		copy.some((text) => /can restart it onto the new build now/.test(text)),
		JSON.stringify(copy),
	);
	/*
	 * WHAT THE PRESS COSTS, BEFORE THE PRESS (design D3). This panel used to be the
	 * one commit control in the component with no cost line above it: the price - the
	 * server going down, and the wait for the turns already running to finish - was
	 * stated only in the in-flight panel, one batch later, when it could no longer be
	 * withdrawn. The sentence is asserted as the same one the restart phase uses, so
	 * the two cannot drift apart.
	 *
	 * AND THE COST IS NO LONGER DROPPED WORK (2026-09-18), AND NO LONGER A WAIT
	 * (2026-09-29): the sentence prices the outage, and it promises that nothing in
	 * flight is cut off - the harness truth for a daemon bounce, whose runtimes are
	 * detached and converge onto the new build at their own next idle. The restart
	 * legs used to drain the fleet first and say so; the operator's directive
	 * removed those waits, so a reader who "restores" the old wait clause here
	 * would be pricing a wait this press no longer pays.
	 */
	assert.ok(
		copy.some(
			(text) =>
				/offline while it comes back \(usually a few seconds, up to half a minute\)/.test(
					text,
				) && /Running sessions aren't interrupted/.test(text),
		),
		`the cost of the press must be stated before it: ${JSON.stringify(copy)}`,
	);
	assert.equal(
		copy.some((text) => /drops anything that is in flight/.test(text)),
		false,
		`no surface may price this press in dropped work: ${JSON.stringify(copy)}`,
	);
	/*
	 * DISMISS FIRST, COMMIT LAST (design D4), which is this component's own rule and
	 * the order of every sibling footer in the release. The row used to be the
	 * inverse, and the cost was not cosmetic: `Understood` writes the reading into
	 * `dismissedSkewRef`, so a habit-trained press on the rightmost button buried the
	 * only surface that states the skew for that pair. Asserted as ORDER, because
	 * that is the whole of the finding - both controls were always present.
	 */
	assert.deepEqual(
		buttons(handle).map((button) => button.props.children),
		["Understood", "Restart the server"],
		"the committing control is last, as it is in every other footer here",
	);

	control(handle, "Restart the server").props.onClick();
	assert.equal(
		updater.backendUpdates.length,
		1,
		"the press must reach the main process's own update attempt",
	);
	assert.equal(
		updater.backendUpdates[0].targetVersion,
		"0.56.2",
		"and it must carry the INSTALL's own version rather than an offer's: this panel has no offer behind it to read a target from, and the restart has to land on what is published",
	);
	updater.backendUpdates[0].resolve(true);
	handle.render();

	/*
	 * THE OTHER ARM SAYS SO PLAINLY INSTEAD. When the daemon serving this app is one
	 * the app did not start, there is no action to give - and the copy may not imply
	 * one, because an app that restarted somebody's server is the same class of
	 * overreach as an app that installs into somebody's tree.
	 */
	const foreign = mountNotification();
	updater.emit("backend-update-not-available", {
		version: "0.56.2",
		runningVersion: "0.56.0",
		restartable: false,
		appOwnedEnvironment: true,
	});
	foreign.render();
	const foreignCopy = allCopy(foreign).join(" ");
	assert.match(
		foreignCopy,
		/does not restart a server it did not start/,
		foreignCopy,
	);
	assert.ok(
		!foreignCopy.includes("Restart the server"),
		`the panel must not offer a restart it may not perform: ${foreignCopy}`,
	);
});

/**
 * AND THE OFFLINE CHECK MAY NOT CALL THE INSTALL CURRENT (QA round 3, Q3-1).
 *
 * The pair this notice is built from is measured locally, so an offline machine can
 * still be told its daemon trails the install - that is the half the main process now
 * sends from the network-unavailable path. This is the other half, and it is the reason
 * the payload carries `releaseRead`: nothing on that pass compared the install against
 * a published release, so "This machine's install is up to date" would be a claim the
 * check never made, shown beside an app channel that has just said it could not reach
 * the release at all. The notice states the two readings it did take, and the reader's
 * next step.
 */
test("an offline check states the readings without calling the install current", () => {
	const handle = mountNotification();
	updater.emit("backend-update-not-available", {
		version: "0.56.11",
		runningVersion: "0.56.2",
		restartable: false,
		releaseRead: false,
	});
	handle.render();
	const copy = allCopy(handle);
	assert.ok(
		copy.some((text) => /older build than the install/.test(text)),
		JSON.stringify(copy),
	);
	assert.ok(
		copy.some((text) => /is still running 0\.56\.2/.test(text)),
		JSON.stringify(copy),
	);
	/*
	 * The reading it DID take is still named - the sentence is about the same two
	 * versions, minus the clause the check cannot support.
	 */
	assert.ok(
		copy.some((text) => /This machine's install is 0\.56\.11,/.test(text)),
		JSON.stringify(copy),
	);
	assert.equal(
		copy.some((text) => /up to date/.test(text)),
		false,
		`an unread release was called current: ${JSON.stringify(copy)}`,
	);
	// And the arm that names the reader's own step for a daemon this app cannot move.
	assert.ok(
		copy.some((text) => /stop it and start Local Operator again/.test(text)),
		JSON.stringify(copy),
	);
});

/**
 * AND ONLY WHEN THE SERVER IS THE OLDER SIDE (review round 2, T1's back half).
 *
 * The producer sends the serving PROCESS's own reading now rather than
 * `/health`'s, so this funnel can be handed a pair whose daemon is AHEAD of the
 * install - a build newer than what is on disk (a downgrade, or a leftover record
 * from a newer build). The producer's own decision leaves that state alone
 * (`backend-version-drift.ts`: `running-ahead` - "restarting there would replace a
 * newer serving process with an older install"), and every sentence under this
 * heading is about a server BEHIND the install. Inequality alone is not a skew, so
 * the falsity the equal-pair guard removes would otherwise come back one-sided:
 * the panel would head a machine running 0.56.3 with "The server is on an older
 * build than the install (0.56.2)".
 */
test("a daemon ahead of the install raises no skew notice", () => {
	const handle = mountNotification();
	updater.emit("backend-update-not-available", {
		version: "0.56.2",
		runningVersion: "0.56.3",
		restartable: true,
	});
	handle.render();
	const copy = allCopy(handle);
	assert.equal(
		copy.some((text) => /older build than the install/.test(text)),
		false,
		JSON.stringify(copy),
	);
	assert.equal(
		copy.some((text) => /is still running 0\.56\.3/.test(text)),
		false,
		JSON.stringify(copy),
	);
});

/**
 * D5: the daemon the app started is not the install the app owns.
 *
 * `restartable` answers "did the app start the daemon serving this app?", and the
 * answer is yes in GLOBAL_INSTALL mode too - the app spawns a daemon whose install
 * is a uv tool or pipx one. So a panel gated on that reading alone offered "Restart
 * the server" on a machine where the press behind it is `update-backend` on a
 * GLOBAL_INSTALL: the install's own updater (an install, not a restart) or, on a
 * legacy layout, the by-hand panel. That is the "action that cannot act as labelled"
 * class this line of work exists to remove, so the control takes the second reading
 * and the sentence stops claiming an environment it never measured.
 *
 * Both panels below are given the same two numbers and differ in ONE field.
 */
test("the restart control needs the app's own environment as well as its own daemon", () => {
	const owned = mountNotification();
	updater.emit("backend-update-not-available", {
		version: "0.56.2",
		runningVersion: "0.56.0",
		restartable: true,
		appOwnedEnvironment: true,
	});
	owned.render();
	const ownedCopy = allCopy(owned).join(" ");
	assert.ok(
		ownedCopy.includes("Restart the server"),
		`the app-owned arm must offer the action: ${ownedCopy}`,
	);
	/*
	 * The sentence claims only the environment the app has: with the same daemon
	 * ownership and NO app-owned environment, the old copy asserted "Local Operator's
	 * own environment is already updated" about an environment that may not exist on
	 * that machine at all.
	 */
	assert.ok(
		!ownedCopy.includes("Local Operator's own environment is already updated"),
		ownedCopy,
	);

	const global = mountNotification();
	updater.emit("backend-update-not-available", {
		version: "0.56.2",
		runningVersion: "0.56.0",
		restartable: true,
		appOwnedEnvironment: false,
	});
	global.render();
	const globalCopy = allCopy(global).join(" ");
	assert.ok(
		!globalCopy.includes("Restart the server"),
		`a global install's press is not the restart the label names: ${globalCopy}`,
	);
	assert.ok(
		!globalCopy.includes("Local Operator's own environment is already updated"),
		globalCopy,
	);
	assert.ok(
		!globalCopy.includes("This app started that server, so it can restart it"),
		`and it may not claim the app restarts that environment: ${globalCopy}`,
	);
	assert.ok(
		/Restart Local Operator and the server comes back on the new build/.test(
			globalCopy,
		),
		`and the arm names what actually moves it, in main's own words: ${globalCopy}`,
	);
	// The control is absent, not hidden behind a disabled state: this tree has one
	// button here and it is the dismissal.
	assert.deepEqual(
		buttons(global).map((button) => button.props.children),
		["Understood"],
	);
});

/**
 * U1: a restart that does not bring the server back is never a success.
 *
 * The state the app-owned arm reports when `backend.restart()` fails or the health
 * probe after it never answers (`update-service.ts`), and the one outcome the whole
 * line of work exists to stop the app claiming: the install moved, the server is
 * not running, and the surface said "Server update completed successfully" - because
 * the renderer's own funnel declined for want of a reading (correctly, by its rule)
 * and the completion listener then fell through to its toast.
 *
 * The missing reading IS the news here, and it is the app's own action that produced
 * it, so the panel states what it knows and offers the one step left.
 */
test("a restart that leaves the server down is a failure surface, not a success toast", () => {
	const handle = mountNotification();
	updater.emit("backend-update-completed", {
		installVersion: "0.56.12",
		runningVersion: null,
		restarted: false,
		restartable: true,
		appOwnedEnvironment: true,
		serverDidNotComeBack: true,
	});
	handle.render();

	const copy = allCopy(handle).join(" ");
	assert.ok(
		/^The server did not come back after the restart/.test(copy) ||
			copy.includes("The server did not come back after the restart"),
		`the heading must state the outcome: ${copy}`,
	);
	assert.ok(
		/the server serving this app did not answer after it was restarted/.test(
			copy,
		),
		`and the sentence must say what was observed: ${copy}`,
	);
	assert.equal(
		showsText(handle, "Server update completed successfully"),
		false,
		"the success toast is a claim about the server, and this server is not running",
	);
	assert.equal(
		successToasts(handle).length,
		0,
		JSON.stringify(visible(handle)),
	);
	// The step that can still fix it, and its cost, on the panel rather than in a
	// sentence about a restart that already failed.
	control(handle, "Restart the server");
	control(handle, "Understood");
	assert.deepEqual(
		buttons(handle).map((button) => button.props.children),
		["Understood", "Restart the server"],
	);
});

/**
 * R7: the renderer's guard against repainting a FULFILLED state as the dead-server
 * one, and the input that actually exercises it.
 *
 * `serverDidNotComeBack` is the producer's own statement, and the renderer reads it
 * only when the running reading is MISSING (`!readableVersion(completion.runningVersion)`).
 * Review round 2 found that the guard had no discriminating case: dropping it left
 * all 40 cases green, including the positive control above, because that control's
 * readings are EQUAL and the funnel declines on equality regardless of `kind` (the
 * funnel's rule, not this guard).
 *
 * The input that discriminates is the field set with a readable reading that
 * DIFFERS - the shape that reaches the ordinary skew arm:
 *
 *   with the guard    -> `kind: "landed"`, heading "The server is on an older build
 *                        than the install", paragraph 1 naming both readings.
 *   without it        -> `kind: "restart-failed"`, heading "The server did not come
 *                        back after the restart" over a server that JUST ANSWERED
 *                        0.56.8 - the app claiming a dead server it has read.
 *
 * That pair is what makes the case load-bearing: it is asserted red by removing the
 * `&& !readableVersion(...)` half and green with it, and the assertions below are
 * written so the WITHOUT case fails on the first of them.
 */
test("a completion that says the server did not come back may not overrule a reading it did", () => {
	const handle = mountNotification();
	updater.emit("backend-update-completed", {
		installVersion: "0.56.12",
		// Readable AND different: the daemon answered, on the old build. This is the
		// only shape in which the two kind-choices are distinguishable.
		runningVersion: "0.56.8",
		restarted: false,
		restartable: true,
		appOwnedEnvironment: true,
		serverDidNotComeBack: true,
	});
	handle.render();

	const copy = allCopy(handle).join(" ");
	assert.equal(
		showsText(handle, "The server did not come back after the restart"),
		false,
		`the daemon answered 0.56.8, so the dead-server heading is a claim the app may not make: ${copy}`,
	);
	assert.ok(
		copy.includes("The server is on an older build than the install"),
		`it is the ordinary skew, and it must say so: ${copy}`,
	);
	assert.ok(
		/still running 0\.56\.8/.test(copy),
		`with the reading it did take: ${copy}`,
	);
	assert.equal(
		showsText(handle, "Server update completed successfully"),
		false,
		`and not a success either - the readings differ: ${copy}`,
	);
});

/**
 * D1: one panel may not hold two opposite claims about who started the daemon.
 *
 * The failed-restart arm for a daemon that is still ANSWERING. The panel said
 * "the server serving this app was started outside Local Operator, so it was left
 * running on 0.56.8" one paragraph above "This app started that server" - and the
 * first sentence was simply false on the arm this PR's own button leads into,
 * because `restartable: true` is true by construction there.
 *
 * The fix is the two readings the app actually has, and the assertions below are
 * the pair: the sentences that must be there, and the one that must not.
 */
test("a failed restart names the readings, not a daemon started somewhere else", () => {
	const handle = mountNotification();
	updater.emit("backend-update-completed", {
		installVersion: "0.56.12",
		runningVersion: "0.56.8",
		restarted: false,
		restartable: true,
		appOwnedEnvironment: true,
	});
	handle.render();

	const copy = allCopy(handle).join(" ");
	assert.ok(
		/The install is now at 0\.56\.12, but the server serving this app is still running 0\.56\.8/.test(
			copy,
		),
		`both readings, on the arm the app's own restart produces: ${copy}`,
	);
	assert.ok(
		!copy.includes("started outside Local Operator"),
		`the app started that daemon, so the panel may not say otherwise: ${copy}`,
	);
	// And the mirror, so the clause was MOVED rather than deleted: an adopted daemon
	// is the arm it was written for, and it still carries it.
	const adopted = mountNotification();
	updater.emit("backend-update-completed", {
		installVersion: "0.56.12",
		runningVersion: "0.56.8",
		restarted: false,
		restartable: false,
		appOwnedEnvironment: false,
	});
	adopted.render();
	const adoptedCopy = allCopy(adopted).join(" ");
	assert.ok(
		/started outside Local Operator/.test(adoptedCopy),
		`the adopted daemon is the arm that sentence is true for: ${adoptedCopy}`,
	);
});

/**
 * The positive control for U1: a completion whose readings agree is NOT a failure.
 *
 * The app ran the restart, the daemon answered, and it answered the build that was
 * just published - so there is no skew, no server down, and nothing to report but
 * the success the press earned. Without this case the restarted-failed arm could be
 * widened until every completion raised a panel.
 */
test("a restart that came back on the new build is still the success toast", () => {
	const handle = mountNotification();
	updater.emit("backend-update-completed", {
		installVersion: "0.56.12",
		runningVersion: "0.56.12",
		restarted: false,
		restartable: true,
		appOwnedEnvironment: true,
	});
	handle.render();

	assert.equal(
		showsText(handle, "The server did not come back after the restart"),
		false,
		JSON.stringify(visible(handle)),
	);
	assert.ok(
		successToasts(handle).length > 0 ||
			showsText(handle, "Server update completed successfully"),
		JSON.stringify(visible(handle)),
	);
});

/**
 * U9: the offer states the cost THIS machine pays, not the one the layout implies.
 *
 * The managed arm's sentence comes from the plan, and the plan is an install
 * classification: it cannot know whether the daemon serving this app is one the
 * app started. On a machine where discovery adopted a server the offer therefore
 * promised a cost that cannot be incurred there, denied four minutes later by the
 * app's own completion notice. The event now carries `restartable`, and this case
 * pins both directions off the SAME payload: only the ownership reading differs.
 *
 * WHAT THE PLAN'S OWN SENTENCE PROMISES CHANGED WITH THE FLEET GATE, and again
 * with the operator's directive: it used to promise a dropped turn ("...so a turn
 * that is in flight is dropped while the server comes back"), then priced a wait
 * once the gate existed, and the 2026-09-29 directive removed the restart-leg
 * waits - so no surface may describe one as dropping work in flight OR as waiting
 * on it. The sentence below is the plan's own, kept verbatim because that is the
 * whole subject of this case.
 */
test("the offer names the restart cost only where the app may restart the server", () => {
	// The plan's own managed sentence, verbatim from `resolveGlobalInstallPlan`.
	const PLAN_MANAGED_SENTENCE =
		"The app installs the new build beside the one in use and leaves the server you are using on the build it loaded, so nothing in flight is cut off. The server moves onto the new build when it is next idle.";
	const PLAN_MANAGED_CLAUSE = /installs the new build beside the one in use/;

	const owned = mountNotification();
	updater.emit("backend-update-available", {
		...SERVER_UPDATE_OFFER,
		remedy: PLAN_MANAGED_SENTENCE,
		restartable: true,
	});
	owned.render();
	const ownedCopy = allCopy(owned).join(" ");
	assert.match(ownedCopy, PLAN_MANAGED_CLAUSE, ownedCopy);
	/*
	 * AND NO SURFACE HERE MAY PROMISE A DROPPED TURN. This is the assertion the
	 * operator's own priority turns into a test: the string existed, it was true of
	 * the behaviour, and the behaviour is what changed.
	 */
	assert.equal(
		/a turn that is in flight is dropped/.test(ownedCopy),
		false,
		`no offer copy may describe a dropped turn: ${ownedCopy}`,
	);

	const adopted = mountNotification();
	updater.emit("backend-update-available", {
		...SERVER_UPDATE_OFFER,
		remedy: PLAN_MANAGED_SENTENCE,
		restartable: false,
	});
	adopted.render();
	const adoptedCopy = allCopy(adopted).join(" ");
	assert.match(
		adoptedCopy,
		/keeps running the old build until it restarts/,
		adoptedCopy,
	);
	assert.match(adoptedCopy, /Running sessions aren't interrupted/, adoptedCopy);
	/*
	 * The plan's own sentence is not what an adopted machine is told: the two
	 * describe opposite things about the server the reader is using, and the whole
	 * point of the reading is that the panel picks the true one.
	 */
	assert.equal(
		PLAN_MANAGED_CLAUSE.test(adoptedCopy),
		false,
		`an adopted daemon's offer must not carry the app-owned sentence: ${adoptedCopy}`,
	);

	// An older main process sends no ownership reading at all. The app-owned
	// sentence is the one this offer was written for, so that is the fallback.
	const unstated = mountNotification();
	updater.emit("backend-update-available", {
		...SERVER_UPDATE_OFFER,
		remedy: PLAN_MANAGED_SENTENCE,
	});
	unstated.render();
	assert.match(allCopy(unstated).join(" "), PLAN_MANAGED_CLAUSE);
});

const EXTERNAL_SKEW_HEADING =
	"The server is on an older build than the install";
const EXTERNAL_PROMOTION = {
	installVersion: "0.113.9",
	runningVersion: "0.113.8",
	installScope: "/fixture/current/bin/local-operator",
	restarted: false,
	restartable: false,
	appOwnedEnvironment: false,
	observationId: 2,
};
const CHECK_AFTER_PROMOTION = {
	version: EXTERNAL_PROMOTION.installVersion,
	runningVersion: EXTERNAL_PROMOTION.installVersion,
	installScope: EXTERNAL_PROMOTION.installScope,
	observationId: 3,
	bootVersionVerified: true,
};
const BACKEND_SUCCESS = "Server update completed successfully";

test("a newer warning and its equality belong to the same attached install", () => {
	for (const source of [
		"same-version completion",
		"lower-version fresh check",
		"lower while converging",
	]) {
		const handle = mountNotification();
		const emit = (name, payload) => {
			updater.emit(name, payload);
			handle.render();
		};
		const warns = () => showsText(handle, EXTERNAL_SKEW_HEADING);
		const installB = "/different/install/bin/local-operator";
		const sameVersion = source === "same-version completion";
		const versionB = sameVersion ? "0.113.9" : "0.113.8";
		emit("backend-update-completed", {
			...EXTERNAL_PROMOTION,
			converging: !sameVersion,
		});
		if (source === "lower-version fresh check") {
			emit("backend-update-not-available", {
				...CHECK_AFTER_PROMOTION,
				observationOnly: true,
			});
			assert.equal(warns(), false);
		}
		if (sameVersion) {
			emit("backend-update-completed", {
				...EXTERNAL_PROMOTION,
				installScope: installB,
				observationId: 4,
			});
		} else {
			emit("backend-update-not-available", {
				version: versionB,
				runningVersion: "0.113.7",
				installScope: installB,
				observationId: 4,
				restartable: false,
				releaseRead: false,
			});
		}
		assert.ok(warns(), source);
		assert.equal(useUpdateNoticeStore.getState().inflight.backend, false);
		emit("backend-update-not-available", {
			...CHECK_AFTER_PROMOTION,
			observationId: 5,
			observationOnly: !sameVersion,
		});
		assert.ok(warns(), "A's equality may not retire B's warning");
		emit("backend-update-not-available", {
			...CHECK_AFTER_PROMOTION,
			observationId: 6,
			runningVersion: "0.113.8",
			bootVersionVerified: false,
			observationOnly: true,
			convergenceEnded: true,
		});
		assert.ok(
			allCopy(handle)
				.join(" ")
				.includes(sameVersion ? "0.113.8" : "0.113.7"),
			"A's deadline may not replace B",
		);
		emit("backend-update-not-available", {
			...CHECK_AFTER_PROMOTION,
			version: versionB,
			runningVersion: versionB,
			installScope: installB,
			observationId: 7,
			observationOnly: true,
		});
		assert.equal(
			warns(),
			false,
			"B's verified equality retires its own warning",
		);
	}
});

test("unscoped unattended measured skew still warns after scoped equality", () => {
	const handle = mountNotification();
	updater.emit("backend-update-completed", EXTERNAL_PROMOTION);
	handle.render();
	updater.emit("backend-update-not-available", CHECK_AFTER_PROMOTION);
	handle.render();
	const unattended = {
		installVersion: "0.113.9",
		runningVersion: "0.113.8",
		restarted: false,
		restartable: false,
		unattended: true,
	};
	updater.emit("backend-update-completed", unattended);
	handle.render();
	assert.ok(showsText(handle, EXTERNAL_SKEW_HEADING));
	assert.equal(showsText(handle, BACKEND_SUCCESS), false);
	updater.emit("backend-update-not-available", {
		...CHECK_AFTER_PROMOTION,
		observationId: 4,
	});
	handle.render();
	assert.ok(
		showsText(handle, EXTERNAL_SKEW_HEADING),
		"scoped equality cannot identify an unscoped warning",
	);
	control(handle, "Understood").props.onClick();
	handle.render();
	updater.emit("backend-update-completed", unattended);
	handle.render();
	assert.equal(
		showsText(handle, EXTERNAL_SKEW_HEADING),
		false,
		"acknowledged reading stays dismissed",
	);
	assert.equal(
		showsText(handle, BACKEND_SUCCESS),
		false,
		"a dismissed mismatch is still not success",
	);
});

test("only pressed convergence with verified equality affirms success", async () => {
	// As on screen, measure the open success alert, not a flattened subtree:
	// an unmeasured session count adds a second line to the same toast.
	const successAlerts = (handle) =>
		visible(handle).filter(({ variant }) => variant === "success");
	for (const [pressed, verified] of [
		[true, true],
		[false, true],
		[true, false],
	]) {
		const handle = mountNotification();
		if (pressed) startServerUpdate(handle);
		// Main sends completion before the update invoke returns. The press
		// earns a toast only when a later observation verifies that completion.
		assert.equal(updater.backendUpdates.length, pressed ? 1 : 0);
		updater.emit("backend-update-completed", {
			...EXTERNAL_PROMOTION,
			converging: true,
		});
		handle.render();
		if (pressed) await settleServerUpdate(handle, true);
		assert.deepEqual(successAlerts(handle), []);
		assert.equal(useUpdateNoticeStore.getState().inflight.backend, true);
		updater.emit("backend-update-not-available", {
			...CHECK_AFTER_PROMOTION,
			observationOnly: true,
			runningVersion: verified ? CHECK_AFTER_PROMOTION.version : null,
			bootVersionVerified: verified,
			convergenceEnded: !verified,
		});
		handle.render();
		assert.equal(useUpdateNoticeStore.getState().inflight.backend, false);
		assert.equal(showsText(handle, EXTERNAL_SKEW_HEADING), false);
		assert.deepEqual(
			successAlerts(handle).map(({ lines }) => lines[0]),
			pressed && verified ? [BACKEND_SUCCESS] : [],
		);
	}
});

test("a later equal server reading retires a stale external-install warning", () => {
	const handle = mountNotification();
	const emit = (name, data) => {
		updater.emit(name, data);
		handle.render();
	};
	const warns = () => showsText(handle, EXTERNAL_SKEW_HEADING);
	emit("backend-update-completed", EXTERNAL_PROMOTION);
	assert.ok(warns());
	emit("backend-update-not-available", {
		...CHECK_AFTER_PROMOTION,
		bootVersionVerified: false,
	});
	assert.ok(
		warns(),
		"equality from /health alone proves nothing about the booted process",
	);
	emit("backend-update-not-available", {
		...CHECK_AFTER_PROMOTION,
		observationId: 4,
		installScope: "/another/install",
	});
	assert.ok(
		warns(),
		"an unrelated install with the same version cannot clear the notice",
	);
	emit("backend-update-not-available", {
		...CHECK_AFTER_PROMOTION,
		observationId: 5,
	});
	assert.equal(warns(), false);
	emit("backend-update-completed", EXTERNAL_PROMOTION);
	emit("backend-update-not-available", {
		...CHECK_AFTER_PROMOTION,
		runningVersion: "0.113.8",
		observationId: 4,
	});
	assert.equal(
		warns(),
		false,
		"an older completion or check cannot re-pin a settled notice",
	);
	emit("backend-update-completed", {
		...EXTERNAL_PROMOTION,
		installVersion: "0.113.10",
		observationId: 6,
	});
	assert.ok(warns());
	emit("backend-update-not-available", {
		...CHECK_AFTER_PROMOTION,
		observationId: 7,
	});
	assert.ok(
		warns(),
		"even a later equal observation cannot clear a newer version's notice",
	);
});

test("proven convergence is nonblocking, with a warning only for measured sustained skew", () => {
	for (const outcome of ["equal", "sustained", "unreadable"]) {
		const handle = mountNotification();
		updater.emit("backend-update-completed", {
			...EXTERNAL_PROMOTION,
			converging: true,
		});
		handle.render();
		assert.equal(showsText(handle, EXTERNAL_SKEW_HEADING), false);
		assert.equal(
			showsText(handle, "Updating server"),
			false,
			"no blocking panel",
		);
		assert.equal(useUpdateNoticeStore.getState().inflight.backend, true);
		updater.emit("backend-update-not-available", {
			...CHECK_AFTER_PROMOTION,
			runningVersion: "0.113.8",
			bootVersionVerified: false,
		});
		handle.render();
		assert.equal(
			showsText(handle, EXTERNAL_SKEW_HEADING),
			false,
			"intermediate check must not warn",
		);
		updater.emit("backend-update-not-available", {
			...CHECK_AFTER_PROMOTION,
			observationId: 4,
			observationOnly: true,
			convergenceEnded: true,
			bootVersionVerified: outcome === "equal",
			runningVersion:
				outcome === "equal"
					? "0.113.9"
					: outcome === "sustained"
						? "0.113.8"
						: null,
		});
		handle.render();
		assert.equal(useUpdateNoticeStore.getState().inflight.backend, false);
		assert.equal(
			showsText(handle, EXTERNAL_SKEW_HEADING),
			outcome === "sustained",
		);
		if (outcome === "sustained") control(handle, "Understood");
	}
});

test("only a newer matching deadline can finish convergence at a rolled-back version", async () => {
	for (const runningVersion of [null, "0.113.7"]) {
		const handle = mountNotification();
		startServerUpdate(handle);
		updater.emit("backend-update-completed", {
			...EXTERNAL_PROMOTION,
			converging: true,
			observationId: 1,
		});
		handle.render();
		await settleServerUpdate(handle, true);
		const inFlight = () => useUpdateNoticeStore.getState().inflight.backend;
		const deadline = {
			...CHECK_AFTER_PROMOTION,
			version: "0.113.8",
			runningVersion,
			observationId: 2,
			bootVersionVerified: false,
			observationOnly: true,
			convergenceEnded: true,
		};
		const notify = (payload) => {
			updater.emit("backend-update-not-available", payload);
			handle.render();
		};
		assert.equal(inFlight(), true);
		notify({ ...deadline, observationId: 0 });
		assert.equal(inFlight(), true, "an older deadline cannot end progress");
		notify({ ...deadline, installScope: "/another/install" });
		assert.equal(inFlight(), true, "another install cannot end this promotion");
		notify({ ...deadline, convergenceEnded: false });
		assert.equal(inFlight(), true, "a lower ordinary reading is not terminal");
		assert.equal(showsText(handle, EXTERNAL_SKEW_HEADING), false);
		notify(deadline);
		assert.equal(inFlight(), false, "the owning deadline ends the promotion");
		assert.equal(showsText(handle, BACKEND_SUCCESS), false);
		assert.equal(
			showsText(handle, EXTERNAL_SKEW_HEADING),
			runningVersion !== null,
			"only measured skew against the rolled-back install warns",
		);
	}
});

test("owned rollover convergence timeout forwards restartable=true so the panel never mislabels it as an external server", () => {
	const handle = mountNotification();
	updater.emit("backend-update-completed", {
		...EXTERNAL_PROMOTION,
		converging: true,
		restartable: true,
		appOwnedEnvironment: false,
		observationId: 1,
	});
	handle.render();
	assert.equal(useUpdateNoticeStore.getState().inflight.backend, true);

	updater.emit("backend-update-not-available", {
		...CHECK_AFTER_PROMOTION,
		observationId: 2,
		observationOnly: true,
		convergenceEnded: true,
		bootVersionVerified: false,
		runningVersion: "0.113.8",
		restartable: true,
		appOwnedEnvironment: false,
	});
	handle.render();
	assert.equal(useUpdateNoticeStore.getState().inflight.backend, false);
	const copy = allCopy(handle).join(" ");
	assert.match(copy, /Restart Local Operator/);
	assert.doesNotMatch(copy, /started outside Local Operator/);
});

/**
 * R2-3: silence on SUCCESS is the one outcome this panel must not produce.
 *
 * The completion path routed every `restarted: false` arrival through the skew
 * funnel and returned past its toast - and the funnel declines when the running
 * reading is missing. So a successful install over an adopted daemon whose
 * `/health` read failed rendered nothing at all: no toast, no notice, no error,
 * and a panel that simply went idle. The funnel now reports whether it spoke.
 */
test("a completed install the notice declines still answers the press", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	updater.emit("backend-update-completed", {
		installVersion: "0.56.2",
		// Adopted, and the read failed: the funnel has nothing to compare, so it
		// declines - correctly, because it cannot claim the server is behind.
		runningVersion: null,
		restarted: false,
		restartable: true,
	});
	handle.render();

	const shown = visible(handle);
	assert.equal(
		shown.length,
		1,
		`the press must be answered: ${JSON.stringify(shown)} ${JSON.stringify(allCopy(handle))}`,
	);
	assert.equal(shown[0].variant, "success");
	assert.match(shown[0].text, /Server update completed successfully/);
	// ... and it still must not claim the server moved.
	assert.equal(
		allCopy(handle).some((text) => /older build than the install/.test(text)),
		false,
		JSON.stringify(allCopy(handle)),
	);
});

/**
 * THE COUNT'S FOUR ARMS, from the producer's own field (design §2a/§2d,
 * 2026-09-29; consult-verbatim 2026-09-30).
 *
 * N>=2, N=1, N=0 and unreadable are four arms of ONE string builder, and the
 * consult's ruling is that the shipped sentences stay verbatim - ONE TERM
 * ("session"), the idle-switch promise, and a measured zero that draws NOTHING
 * (a measured silence is not the same sentence as an unmeasured one, and the
 * numberless arm may never stand in for it). The producer's own `moved` reading
 * rides the same event and is what the panel now keys its skew decision from:
 * a completion that PROVED the move is a success even when a newer install landed
 * beside it mid-press (that is the next check's offer, not this panel's).
 */
test("the completion's count arms and moved reading are one sentence builder", () => {
	const completion = (payload) => {
		const handle = mountNotification();
		startServerUpdate(handle);
		updater.emit("backend-update-completed", {
			installVersion: "0.56.2",
			runningVersion: "0.56.2",
			restarted: true,
			...payload,
		});
		handle.render();
		const shown = visible(handle);
		assert.equal(
			shown.length,
			1,
			`the completion must paint exactly one notice: ${JSON.stringify(shown)}`,
		);
		return shown[0].text;
	};

	const behind = completion({ sessionsOnOldBuild: 3 });
	assert.match(behind, /Server update completed successfully/, behind);
	assert.match(
		behind,
		/3 sessions are still running the old build; they will move onto the new build when they next stop or go idle\./,
		behind,
	);

	const one = completion({ sessionsOnOldBuild: 1 });
	assert.match(
		one,
		/1 session is still running the old build; it will move onto the new build when it next stops or goes idle\./,
		one,
	);

	/*
	 * A MEASURED ZERO DRAWS NOTHING. The heading alone is the right report for
	 * "everything is on the new build": it is a claim about a fleet measured
	 * moments after a restart, and the arm has nothing for the reader to wait for.
	 */
	const zero = completion({ sessionsOnOldBuild: 0 });
	assert.equal(
		zero,
		"Server update completed successfully",
		"a measured zero is silence, not a sentence",
	);

	const unreadable = completion({ sessionsOnOldBuild: null });
	assert.match(
		unreadable,
		/Sessions that are still running the old build will move onto the new build when they next stop or go idle\./,
		unreadable,
	);

	/*
	 * THE PRODUCER'S PROOF BEATS ITS OWN READINGS' DISAGREEMENT (2026-09-30): a
	 * `moved: true` completion is the reload that landed, and a pair that differs
	 * because a NEWER release landed mid-press is the next check's offer - the
	 * panel must not answer a press that achieved its target with a skew notice.
	 */
	const movedAhead = completion({
		installVersion: "0.56.3",
		moved: true,
		restarted: false,
	});
	assert.match(movedAhead, /Server update completed successfully/, movedAhead);
	assert.equal(
		/older build than the install/.test(movedAhead),
		false,
		`a proven move is never a skew: ${movedAhead}`,
	);
});

/**
 * R2-5: the phase lives in the same cleanup as the flags that put the panel up.
 *
 * `updateBackend`'s `finally` clears `checking`/`updatingBackend` unconditionally
 * and deliberately not per-branch - and the phase added this round was reset only
 * by the two listeners that carry one, so an attempt answered through the
 * by-hand surface left `"installing"` set and the NEXT attempt's panel opened on
 * the previous attempt's sentence.
 */
/**
 * U13, re-scoped by the rollover lane (2026-09-30): the in-flight panel is
 * restart-neutral, on both arms.
 *
 * The offer learned to stop promising a restart it cannot perform (U9) by asking
 * `serverRestartsWithInstall`. The rollover's fast path then made even the OFFER's
 * restart clause obsolete - the install lands beside the running build and the
 * serve reloads in place, cutting nothing, with the restart demoted to a
 * fallback only the completion can report - so the installing arm no longer
 * carries any restart promise on either arm. This case files both arms of the
 * same payload, before and after the press, and pins the neutrality the copy
 * consult specified.
 */
test("the in-flight install panel is restart-neutral on both arms", () => {
	const press = (restartable) => {
		const handle = mountNotification();
		updater.emit("backend-update-available", {
			...SERVER_UPDATE_OFFER,
			restartable,
		});
		handle.render();
		control(handle, "Update server").props.onClick();
		handle.render();
		return handle;
	};

	// Before any phase event: the panel's ambient sentence must not promise it
	// either - it is the one a pip update shows for its whole run.
	const ownedAmbient = press(true);
	const ownedAmbientCopy = allCopy(ownedAmbient).join(" ");
	assert.match(
		ownedAmbientCopy,
		/will temporarily go offline while it restarts/,
		ownedAmbientCopy,
	);

	const adoptedAmbient = press(false);
	const adoptedAmbientCopy = allCopy(adoptedAmbient).join(" ");
	assert.equal(
		/will temporarily go offline/.test(adoptedAmbientCopy),
		false,
		`an adopted server is not taken offline: ${adoptedAmbientCopy}`,
	);

	/*
	 * And the install phase itself, which is where the reviewer found it - and
	 * which is now RESTART-NEUTRAL ON BOTH ARMS (copy consult, 2026-09-30). The
	 * old sentence ("... and it restarts once the install lands") keyed off
	 * `serverRestartsWithInstall`; the rollover's fast path is an in-place reload
	 * that cuts nothing and the restart is a FALLBACK only the completion can
	 * report, so no arm of this panel may announce either outcome in advance. The
	 * ownership reading still decides the OFFER's sentence and the ambient
	 * fallback below; it no longer reaches this arm, and these assertions pin
	 * that rather than the promise they used to.
	 */
	const owned = press(true);
	updater.emit("backend-update-progress", { phase: "installing" });
	owned.render();
	const ownedCopy = allCopy(owned).join(" ");
	assert.match(ownedCopy, /Rolling the server onto/, ownedCopy);
	assert.match(
		ownedCopy,
		/Running sessions aren't interrupted\. Rolling the server onto/,
		ownedCopy,
	);
	assert.equal(
		/restarts once the install lands/.test(ownedCopy),
		false,
		`no arm announces a restart in advance: ${ownedCopy}`,
	);

	const adopted = press(false);
	updater.emit("backend-update-progress", { phase: "installing" });
	adopted.render();
	const adoptedCopy = allCopy(adopted).join(" ");
	assert.equal(
		/restarts once the install lands/.test(adoptedCopy),
		false,
		`the panel must not re-promise the restart: ${adoptedCopy}`,
	);
	// The rest of the sentence still stands, on the adopted arm too.
	assert.match(adoptedCopy, /Rolling the server onto/, adoptedCopy);
	assert.match(
		adoptedCopy,
		/can't be stopped once it has started/,
		adoptedCopy,
	);
	assert.equal(
		/will temporarily go offline/.test(adoptedCopy),
		false,
		`an adopted server is not announced offline: ${adoptedCopy}`,
	);
	/*
	 * AND THE TWO ARMS AGREE, which is the new invariant this case exists for:
	 * the installing sentence no longer varies by ownership, so the drift between
	 * what the offer promised and what the panel kept can no longer open here.
	 */
	assert.equal(
		ownedCopy,
		adoptedCopy,
		"the installing sentence is one sentence on both arms",
	);
});

/**
 * U14: the unattended notice speaks only when the readings differ.
 *
 * Its new `unattended && restartable` arm fired exactly when the app OWNED the
 * server it had just started from the landed install - so the headline asserted a
 * skew that did not exist and the advice told the reader to restart the app that
 * was painting the panel, with Settings reading the new version one second later.
 * The producer reads the serving daemon now, so the panel is silent unless there is
 * something to say - and the attempt is still accounted for.
 */
test("an unattended completion speaks only when the readings actually differ", () => {
	const completion = (runningVersion) => ({
		installVersion: "0.56.2",
		runningVersion,
		restarted: false,
		unattended: true,
		restartable: true,
	});

	// The ordinary path: the app came back and started its daemon from the landed
	// install. Both readings agree, so there is no skew to report - and the attempt
	// is not left silent either.
	const agreeing = mountNotification();
	startServerUpdate(agreeing);
	updater.emit("backend-update-completed", completion("0.56.2"));
	agreeing.render();
	const agreeingCopy = allCopy(agreeing).join(" ");
	assert.equal(
		/older build than the install/.test(agreeingCopy),
		false,
		`no skew exists here: ${agreeingCopy}`,
	);
	assert.equal(
		/once more/.test(agreeingCopy),
		false,
		`no restart is owed here: ${agreeingCopy}`,
	);
	assert.equal(
		visible(agreeing).length,
		1,
		`the attempt must still be accounted for: ${JSON.stringify(visible(agreeing))}`,
	);
	assert.match(
		visible(agreeing)[0].text,
		/Server update completed successfully/,
	);

	// The state the notice is for: the abandoned attempt landed and the daemon
	// serving this launch is genuinely still on the old build.
	const skew = mountNotification();
	startServerUpdate(skew);
	updater.emit("backend-update-completed", {
		...completion("0.56.0"),
		restartable: false,
	});
	skew.render();
	const skewCopy = allCopy(skew).join(" ");
	assert.match(skewCopy, /older build than the install/, skewCopy);
	assert.match(skewCopy, /finished while Local Operator was closed/, skewCopy);
	assert.match(skewCopy, /still reports 0\.56\.0/, skewCopy);
	/*
	 * THE FACT AND THE ROUTE, because the finding was that the panel carried only
	 * the first (review round 1, UX U2). The sentence used to read "It moves onto the
	 * new build when it restarts - Local Operator does not restart a server it did
	 * not start": a trigger named and then taken away by its own second clause, on a
	 * state the reader's two available actions both reproduced. What it says now
	 * names the process and who can move it, so both halves are asserted - a copy
	 * change could silently drop the route and leave the fact alone again.
	 */
	assert.match(
		skewCopy,
		/does not restart a server it did not start/,
		skewCopy,
	);
	assert.match(skewCopy, /stop it and start Local Operator again/, skewCopy);
});

test("a phase from an attempt answered elsewhere cannot leak into the next", async () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	updater.emit("backend-update-progress", { phase: "installing" });
	handle.render();
	assert.ok(
		allCopy(handle).some((text) => /Rolling the server onto/.test(text)),
		JSON.stringify(allCopy(handle)),
	);

	/*
	 * The attempt ends WITHOUT a completion and WITHOUT an error report - the shape
	 * main answers over the by-hand surface, and the one the phase was never cleared
	 * on: the two listeners that carry a phase are the completed event and an
	 * update-phase error report, so the flags came down in `updateBackend`'s
	 * `finally` and the phase stayed set.
	 */
	await settleServerUpdate(handle, true);

	// The next attempt opens on the generic sentence, not the last one's.
	startServerUpdate(handle);
	handle.render();
	const copy = allCopy(handle).join(" ");
	assert.equal(
		/Rolling the server onto/.test(copy),
		false,
		`the new attempt must not open on the old attempt's phase: ${copy}`,
	);
	assert.match(copy, /Please wait while the server is being updated/, copy);
});

test("the pinned box holds one message, and the error takes it", () => {
	const handle = mountNotification();
	updater.emit("backend-update-available", SERVER_UPDATE_OFFER);
	handle.render();
	/*
	 * D6: this offer raises NO notice of its own. The panel already reads "Server
	 * version X is available", so the toast in the opposite corner was the same
	 * news twice in two spellings ("v0.55.10" against "0.55.10") - and it only ever
	 * appeared for the arm that manages the update, which is the arm whose panel the
	 * reader is looking at. The box therefore starts empty on this path.
	 */
	assert.equal(
		visible(handle).length,
		0,
		`the offer must not raise a notice of its own: ${JSON.stringify(visible(handle))}`,
	);
	assert.ok(showsText(handle, "Server update available"));

	// UX U6's own repro: a check the user pressed fails while the offer stands.
	updater.emit(
		"backend-update-error",
		checkReport(
			"Error checking for updates: getaddrinfo ENOTFOUND api.github.com",
		),
	);
	handle.render();

	const shown = visible(handle);
	assert.equal(
		shown.length,
		1,
		`the box holds one message: ${JSON.stringify(shown)}`,
	);
	assert.equal(shown[0].variant, "danger");
	/*
	 * The message is the app's own sentence about what happened and what to do,
	 * with the machine's words subordinate under it. It used to BE the machine's
	 * words: this report's real payload is a Node errno form, and the box read
	 * `Error checking for updates: getaddrinfo ENOTFOUND api.github.com` or, for
	 * the app channel, nothing but `net::ERR_INTERNET_DISCONNECTED` - the alert
	 * the operator saw over their chat screen on a machine that was online.
	 */
	const [sentence, ...rest] = shown[0].lines;
	assert.match(sentence, /could not reach the update server/i);
	assert.match(sentence, /connection/i);
	assert.equal(sentence.includes("getaddrinfo"), false, sentence);
	assert.equal(sentence.includes("ENOTFOUND"), false, sentence);
	/*
	 * And the machine's own words are still there, beneath it and on their own
	 * line, because the code is the part a bug report needs: `ENOTFOUND` is the
	 * finding, and the sentence is the account of what it means.
	 */
	assert.deepEqual(rest, ["getaddrinfo ENOTFOUND api.github.com"]);
	// The offer is a panel, not a toast: the box yielding its duplicate leaves the
	// offer itself on screen behind the message.
	assert.ok(showsText(handle, "Server update available"));

	// The error wins while it is UP, not for ever: closing it empties the box.
	pinnedToast(handle).props.onClose();
	handle.render();
	assert.equal(visible(handle).length, 0, "closing must free the box");

	// And the next offer raises nothing either, so the box STAYS empty while the
	// panel moves: there is no notice left on this branch to repaint.
	updater.emit("backend-update-available", {
		...SERVER_UPDATE_OFFER,
		latestVersion: "0.55.11",
	});
	handle.render();
	assert.equal(visible(handle).length, 0, JSON.stringify(visible(handle)));
	/*
	 * The panel is the carrier, and it is the thing that moved - matched by
	 * CONTAINMENT, because the sentence is now built from two readings in one `<p>`
	 * rather than being a lone text child (`showsText` matches exactly).
	 */
	assert.ok(
		allCopy(handle).some((text) =>
			/Server version 0\.55\.11 is available/.test(text),
		),
		`the panel is the carrier: ${JSON.stringify(allCopy(handle))}`,
	);
});

/**
 * The defer controls are closers too, and they have to clear the error (R3-1).
 *
 * The UX U6 case above drives the toast's own dismissal. The other two ways out
 * of the box are the panels' "Update later" controls, which closed it with a bare
 * `setSnackbarOpen(false)` - so the error stayed SET behind a closed box, and
 * `FloatingAlert` had already cancelled its auto-hide timer, so nothing would ever
 * clear it. The next message to raise the box then repainted the superseded error
 * in its place. The completion notice is the sharp end of that: it is the one
 * branch whose toast is its only carrier, so the stale error replaces the news
 * rather than joining it. This case is the reviewer's own repro, driven through
 * the shipped offer panel's control instead of the alert's `onClose`.
 */
test("the offer's defer control closes the box, so a stale error cannot repaint", () => {
	const handle = mountNotification();
	updater.emit("backend-update-available", SERVER_UPDATE_OFFER);
	handle.render();

	// A check the user pressed fails while the offer stands: the error takes the box.
	updater.emit(
		"backend-update-error",
		checkReport("Unable to determine backend version."),
	);
	handle.render();
	assert.equal(visible(handle)[0].variant, "danger");

	control(handle, "Update later").props.onClick();
	handle.render();
	assert.equal(visible(handle).length, 0, "deferring must close the box");

	updater.emit("backend-update-completed", undefined);
	handle.render();
	const shown = visible(handle);
	assert.equal(shown.length, 1, JSON.stringify(shown));
	assert.equal(shown[0].variant, "success");
	assert.match(shown[0].text, /Server update completed successfully/);
});

/**
 * The same invariant on the OTHER defer control (review R3-1).
 *
 * The UI offer's "Update later" has its own handler, so it had its own bare
 * `setSnackbarOpen(false)` and its own way to leave the error set. The next offer
 * is what surfaces it: with the error still set the box shows the superseded
 * failure message and the offer's own notice never renders.
 */
test("the UI offer's defer control closes the box too", () => {
	const handle = mountNotification();
	updater.emit("update-available", { version: "0.25.9" });
	handle.render();

	updater.emit("update-error", "Error checking for updates: boom");
	handle.render();
	assert.equal(visible(handle)[0].variant, "danger");

	control(handle, "Update later").props.onClick();
	handle.render();
	assert.equal(visible(handle).length, 0, "deferring must close the box");

	updater.emit("update-available", { version: "0.25.10" });
	handle.render();
	/*
	 * AND THE NEXT OFFER PAINTS NOTHING HERE, by design (review U3, superseding
	 * this case's original toast assertion). The card the app drew for its own
	 * periodic news is gone - an unsolicited release is the quiet band now - so the
	 * offer's redundant `A new update is available: v0.25.10` notice would have been
	 * the one box left saying what the band says, raised as the answer to a press
	 * the user had not made yet. What this case still protects is R3-1's own
	 * invariant, that deferring did not leave the box armed with the old error: the
	 * slot must be EMPTY, not showing the failure it was told to close.
	 *
	 * The offer itself is not lost - it is recorded on the store and pressed from the
	 * band, which `update-indicator-segments.test.mjs` drives ("a deferred version is
	 * not raised at all", and the re-armed band).
	 */
	assert.equal(
		visible(handle).length,
		0,
		"an unsolicited re-offer raises no box, and certainly not the closed failure",
	);
});

test("the by-hand panel replaces the in-flight one without a second message", async () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	/*
	 * A server the app does not own: the main process answers with the by-hand
	 * panel instead of running pip, and the `false` behind it is the SAME outcome -
	 * so the toast must not be raised as well.
	 */
	updater.emit("backend-update-manual-required", {
		message:
			"The server is installed outside the app, so use the tool you installed it with.",
		command: "uv tool upgrade local-operator",
		latestVersion: "0.55.10",
		currentVersion: "0.55.9",
		sourceBuild: false,
	});
	handle.render();
	assert.ok(showsText(handle, "The server needs updating by hand"));

	await settleServerUpdate(handle, false);
	assert.equal(
		dangerToasts(handle).length,
		0,
		"one failure is one message, and the panel already carries it",
	);
	assert.equal(showsText(handle, "The server update didn't finish"), false);
});

test("a rejected invoke leaves the in-flight panel too", async () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	await settleServerUpdate(handle, new Error("channel closed"));

	assert.equal(showsText(handle, "Updating server"), false);
	assert.ok(
		showsText(handle, "The server update could not be started: channel closed"),
		JSON.stringify(visible(handle)),
	);
	assert.equal(dangerToasts(handle).length, 0);
});

/**
 * The alert a check the user ASKED FOR fails with, held and given an owner for
 * the retry its copy names (design round 1, D2/D3; UX U1/U3).
 *
 * Two defects in one surface, and a still could not show either: the alert had
 * `autoHideDuration={6000}` - written for the one-line machine string it used to
 * carry - and `closeSnackbar` clears the `error` with the box, so a failure the
 * user had asked for was gone with no trace; and its sentence says "then try
 * again" while the only control on it was the X.
 */
test("a failure the user asked for is held, and its retry is a button", () => {
	const handle = mountNotification();
	updater.emit("update-error", "net::ERR_CONNECTION_REFUSED");
	handle.render();

	const alert = pinnedToast(handle);
	assert.ok(alert, JSON.stringify(visible(handle)));
	assert.equal(
		alert.props.autoHideDuration,
		undefined,
		"nothing may take this off the screen on a timer",
	);
	assert.equal(alert.props.variant, "danger");

	const [sentence] = linesOf(alert.props.children);
	assert.match(sentence, /could not reach the update server/i);
	assert.equal(sentence.includes("net::ERR"), false, sentence);

	// The retry the sentence names, as a control rather than a promise.
	const retry = alert.props.action;
	assert.ok(retry, "the alert must offer the action its copy asks for");
	assert.equal(retry.props.children, "Try again");
	const before = updater.checks.length;
	retry.props.onClick();
	assert.equal(updater.checks.length, before + 1, "it runs a check");
	assert.equal(
		updater.checks.at(-1).options?.manual,
		true,
		"and it is a check the user asked for, so its failure would be reported",
	);

	// The machine's own words are still there, subordinate and labelled.
	assert.deepEqual(linesOf(alert.props.children).slice(1), [
		"net::ERR_CONNECTION_REFUSED",
	]);
});

/**
 * The other half of the operator's rule (QA round 1, Q1): the check the app runs
 * for itself reports nothing when it fails. The mount effect's check sends no
 * `manual`, so neither its rejection nor an error event may paint.
 */
test("the app's own start-up check reports nothing when it fails", async () => {
	const handle = mountNotification({ autoCheck: true });
	const pending = updater.checks.shift();
	assert.ok(pending, "the mount must have started the app's own check");
	assert.equal(
		pending.options,
		undefined,
		"and it is not one the user asked for",
	);

	pending.resolve(
		Promise.reject(
			new Error(
				"Error invoking remote method 'check-for-updates': Error: net::ERR_INTERNET_DISCONNECTED",
			),
		),
	);
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	handle.render();

	assert.deepEqual(
		visible(handle),
		[],
		"a start-up check's failure is logged, never painted",
	);
});

/**
 * UX round 2, U7: the card the reader pressed `Try again` on must stay put while
 * that retry runs. It used to unmount for the app's own 1 s + 3 s ladder - the
 * component clears `error` before it awaits - so for four seconds nothing on
 * screen said a check was running, and with a working feed the card vanished and
 * never returned: "it is working" and "it is fixed" started identically.
 */
test("the failure card stays up while its own retry runs, and a success ends it", async () => {
	const handle = mountNotification();
	updater.emit("update-error", "net::ERR_CONNECTION_REFUSED");
	handle.render();

	const before = pinnedToast(handle);
	assert.ok(before, JSON.stringify(visible(handle)));
	const retry = before.props.action;
	assert.equal(retry.props.children, "Try again");

	retry.props.onClick();
	handle.render();

	/*
	 * STILL THERE, and saying what it is doing: the button the reader pressed is the
	 * one that carries the in-progress state (`retrying={checking}`), which could not
	 * be reached before because the card was gone by the time the check started.
	 */
	const during = pinnedToast(handle);
	assert.ok(during, "the card may not vanish under the reader's finger");
	assert.equal(
		during.props.action.props.children,
		"Checking...",
		"and the pressed control says so",
	);
	assert.equal(during.props.action.props.disabled, true);

	// The check the retry started, answered: a success is what ends the card.
	await settleCheck(handle, { isUpdateAvailable: false });

	assert.equal(
		pinnedToast(handle),
		undefined,
		"a retry that worked ends the failure it was answering",
	);
});

/**
 * QA round 3, Q-1/Q-2: ONE failure paints ONE box.
 *
 * Two components painted this event - the app-level `UpdateNotification` and, inside
 * the Settings tree, `CheckForUpdatesButton`. QA measured them two runs of two: the
 * same 400x192 rect at the same z-index, both `role="alert"`, each with its own
 * `Copy details` and `Try again`, each clearing only itself - so after a retry
 * SUCCEEDED one box cleared while the other stayed on screen still saying the app
 * could not reach the update server. The app-level alert owns the box now: it is
 * mounted wherever the button is, it holds until dismissed, it carries the retry, and
 * a successful check clears it. The Settings surface paints none of its own - only
 * its panels about the server and the bundle, which are a different subject.
 *
 * The first half of this case fails on the head before it: that tree paints a danger
 * alert for exactly this failure.
 */
test("one failure paints one box, and it is the app-level alert that owns it", async () => {
	const settings = mount();
	press(settings);
	settings.render();
	updater.emit("update-error", "net::ERR_CONNECTION_REFUSED");
	await settleCheck(settings, new Error("net::ERR_CONNECTION_REFUSED"));
	assert.deepEqual(
		dangerToasts(settings),
		[],
		"the Settings surface must not paint a second box for the failure the app-level alert owns",
	);

	const app = mountNotification();
	updater.emit("update-error", "net::ERR_CONNECTION_REFUSED");
	app.render();
	assert.equal(
		dangerToasts(app).length,
		1,
		"the failure is painted exactly once",
	);
	assert.ok(
		pinnedToast(app).props.action,
		"and the box that owns it is the one carrying the retry",
	);
});

/**
 * Press the section's own control, through its own `onClick`.
 *
 * The control is found in the rendered tree rather than called by name, so the
 * handler under test is the one the shipped section wires up. Two notes on
 * fidelity: a real DOM would refuse the click while `disabled` and this harness
 * does not (the double-press case below is the reachable version of that race,
 * where both clicks land in one tick before React commits `checking`), and the
 * handler returns a promise nobody awaits - the component's own async flow, not
 * a test-controlled one.
 */
function press(handle) {
	const control = walk(handle.tree).find(
		(node) => node.type === Button && typeof node.props?.onClick === "function",
	);
	assert.ok(control, "the section must render its check control");
	control.props.onClick();
}

/* --------------------------------------------------------------------- cases */

test("a check that proved both channels current shows the sentence", async () => {
	const handle = mount();
	assert.equal(
		affirmationOnScreen(handle),
		null,
		"nothing is claimed before a check",
	);
	press(handle);
	handle.render();
	await answer(handle, CURRENT);
	assert.equal(affirmationOnScreen(handle), CURRENT.affirmation);
});

test("Q1: the next check retires the sentence before it resolves", async () => {
	const handle = mount();
	press(handle);
	await answer(handle, CURRENT);
	assert.equal(affirmationOnScreen(handle), CURRENT.affirmation);

	// The second press, WITH the check still unanswered: the claim is already
	// gone, because until the check answers there is nothing proving it.
	press(handle);
	handle.render();
	assert.equal(
		affirmationOnScreen(handle),
		null,
		"a started check must retire the previous verdict's claim",
	);

	// And the offer that check produces does not bring it back: this is the
	// reported pair - offer panel plus "you are up to date" - one check later.
	await answer(handle, SERVER_OFFER);
	assert.equal(affirmationOnScreen(handle), null);
	assert.deepEqual(
		visible(handle),
		[],
		"a null affirmation shows no button message",
	);
});

test("Q1: a background offer retires the sentence with no press at all", async () => {
	const handle = mount();
	press(handle);
	await answer(handle, CURRENT);
	assert.equal(affirmationOnScreen(handle), CURRENT.affirmation);

	// A real `{silent:true}` check emits its events even though the periodic
	// caller never applies its verdict to this button (QA's second repro).
	updater.emit("backend-update-available", {
		...SERVER_UPDATE_OFFER,
		manual: false,
	});
	handle.render();
	assert.equal(
		affirmationOnScreen(handle),
		null,
		"an offer makes the whole-installation sentence false, whoever raised it",
	);
});

test("Q1: every offer channel retires the sentence, not just the server's", async () => {
	for (const [event, payload] of [
		["update-available", { version: "0.22.4" }],
		[
			"update-npx-available",
			{ currentVersion: "0.22.3", latestVersion: "0.22.4" },
		],
		/*
		 * The producer's own shape, not a two-field stand-in: `UpdateNotification`'s
		 * offer handler reads `updateCommand`, and a payload without it is a fixture the
		 * app never sends (the unguarded read that then throws is recorded in the
		 * handoff, not changed here).
		 */
		["backend-update-available", { ...SERVER_UPDATE_OFFER }],
	]) {
		const handle = mount();
		press(handle);
		await answer(handle, CURRENT);
		assert.equal(affirmationOnScreen(handle), CURRENT.affirmation, event);
		updater.emit(event, payload);
		handle.render();
		assert.equal(affirmationOnScreen(handle), null, `${event} must retire it`);
	}
});

test("Q1: an inconclusive or offered verdict leaves no sentence behind", async () => {
	for (const verdict of [
		SERVER_OFFER,
		INCONCLUSIVE,
		{ app: "available", server: "current", affirmation: null },
	]) {
		const handle = mount();
		press(handle);
		await answer(handle, CURRENT);
		assert.equal(affirmationOnScreen(handle), CURRENT.affirmation);
		press(handle);
		handle.render();
		await answer(handle, verdict);
		assert.equal(
			affirmationOnScreen(handle),
			null,
			`${JSON.stringify(verdict)} must not leave the earlier sentence up`,
		);
	}
});

test("Q1: an older check resolving late cannot repaint its verdict", async () => {
	const handle = mount();

	// Check A starts, then check B starts before A answers (a press can also be
	// followed by the periodic check's own resolve, and `checking` only guards
	// the button, not the ordering of resolves).
	press(handle);
	press(handle);
	handle.render();

	// A - the OLDER one - answers with the affirmation, after B has begun. It
	// must not paint: B owns the screen and has not spoken yet.
	const older = updater.checks[0];
	const newer = updater.checks[1];
	older.resolve(CURRENT);
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	handle.render();
	assert.equal(
		affirmationOnScreen(handle),
		null,
		"the superseded check's affirmation arrived after a newer check started",
	);

	// B answers with the same verdict, and now the sentence is legitimate.
	newer.resolve(CURRENT);
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	handle.render();
	assert.equal(affirmationOnScreen(handle), CURRENT.affirmation);
});

test("Q1: an offer does not dismiss a message that is not the affirmation", async () => {
	/*
	 * MOUNTED ON THE COMPONENT THAT OWNS THE BOX (QA round 3, Q-1). This case used the
	 * Settings button's own error toast as its "message that is not the affirmation";
	 * that toast is gone, because one failure paints one box and the app-level alert is
	 * it - so the property is asserted where the box now lives.
	 */
	const handle = mountNotification();
	updater.emit("update-error", "Error checking for updates: boom");
	handle.render();
	assert.deepEqual(
		visible(handle).map((alert) => alert.variant),
		["danger"],
	);
	/*
	 * The producer's own shape, not a two-field stand-in: this component's offer
	 * handler reads `updateCommand`, and a payload without it is a fixture the app
	 * never sends (see the note in the handoff about that field being unguarded).
	 */
	updater.emit("backend-update-available", SERVER_UPDATE_OFFER);
	handle.render();
	assert.deepEqual(
		visible(handle).map((alert) => alert.variant),
		["danger"],
		"an unrelated offer must not close an error toast",
	);
});

/*
 * THE UNCLASSIFIED FAILURE MUST NOT BURY THE CAUSE IT WAS HANDED (red regression).
 *
 * Why this is here: `update.report.v1` hands the panel a machine block whose `error`
 * is one sentence in the updater's own words. When the backend cannot name a kind
 * this build maps (the observed one: "could not persist update recovery: update
 * recovery records are at capacity; inspect pending operations", `detail` empty),
 * the contract's parser keeps that sentence - `failureFromPayload` refuses a block
 * whose `error` is empty, so an `unknown` kind always arrives carrying a real cause.
 * The panel then rendered only the remedy sentence, whose opening clause is "The
 * updater did not name a cause.", so the one fact the user needed was replaced by a
 * statement that was not true.
 *
 * What this pins, and what it deliberately does not:
 * - the panel carries the updater's sentence (its head, bounded - see the oversized
 *   case), and does NOT claim no cause was named beside it;
 * - a known kind keeps rendering its TRANSLATED cause, never the raw sentence: the
 *   fix must not leak updater English under a translated heading;
 * - a report with no machine block keeps the legacy surface, and an empty `error`
 *   has no cause to show - neither may render "undefined" into the panel.
 *
 * This is not pixel evidence: it asserts the element tree the component returns,
 * which is the boundary the sibling cases in this file already use. Rendered frames
 * are the design/QA round's job.
 */
const CAPACITY_ERROR =
	"could not persist update recovery: update recovery records are at capacity; inspect pending operations";

/** The block the backend emitted for the capacity failure, `detail` empty as sent. */
const UNKNOWN_CAPACITY_FAILURE = {
	step: "environment",
	kind: "unknown",
	id: undefined,
	exitCode: 1,
	error: CAPACITY_ERROR,
	detail: "",
	target: "0.106.1",
	installVersion: "0.106.0",
	runningVersion: "0.106.0",
	restartable: false,
	appOwnedEnvironment: false,
	command: null,
};

test("an unclassified failure shows the cause the updater named", () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: UNKNOWN_CAPACITY_FAILURE,
	});
	handle.render();

	const panel = failedPanelCopy(handle);
	assert.ok(panel, "the failure panel must be up");
	assert.match(
		allText(handle),
		/update recovery records are at capacity/,
		"the updater named this cause, so the panel has to carry it",
	);
	assert.doesNotMatch(
		panel,
		/did not name a cause/,
		"the panel cannot both show a cause and say none was named",
	);
	// The next step survives the fix, and nothing here may read as success.
	control(handle, "Try again");
	assert.equal(successToasts(handle).length, 0);
});

test("a long first-line cause is bounded at 240 characters in its primary paragraph", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	const marker = "SECRET-MARKER-9f3a";
	const long = `could not persist update recovery: ${"y".repeat(1200)} ${marker} token=abc123\nSECOND-LINE-MARKER`;

	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: { ...UNKNOWN_CAPACITY_FAILURE, error: long },
	});
	handle.render();

	const primary = primaryFailureCause(handle);
	assert.equal(
		primary,
		`${long.slice(0, 239)}\u2026`,
		"the primary paragraph itself is bounded, not merely the dump's second line",
	);
	assert.equal(primary.length, 240);
	assert.ok(primary.endsWith("\u2026"));
	const text = allText(handle);
	assert.match(text, /could not persist update recovery/);
	assert.ok(
		!text.includes("SECOND-LINE-MARKER"),
		"dump lines still stay out of the cause paragraph",
	);
	assert.ok(
		!text.includes(marker),
		"a cause bound must stop before the tail of a 1.3 kB sentence",
	);
	assert.ok(
		!text.includes("token=abc123"),
		"the tail must not reach the panel",
	);
	assert.ok(
		!/undefined|null/.test(text),
		"a bounded cause never prints a placeholder",
	);
});

test("a known kind still shows its translated cause, never the updater's sentence", () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: STRUCTURED_FAILURE,
	});
	handle.render();

	const panel = failedPanelCopy(handle);
	assert.ok(panel);
	assert.match(panel, /Version 0\.89\.0 is not on PyPI yet\./);
	assert.doesNotMatch(
		panel,
		/fresh PyPI latest is 0\.88\.4/,
		"the raw sentence is the unknown arm's material, not the translated arm's",
	);
});

test("a report with no machine block keeps the legacy surface", () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	updater.emit(
		"backend-update-error",
		updateReport("the updater stopped before it reported"),
	);
	handle.render();

	assert.ok(
		failurePanelReason(handle),
		"the pre-contract surface must still carry a sentence",
	);
	assert.doesNotMatch(allText(handle), /undefined|\[object Object\]/);
});

test("an unclassified block whose error is empty has no cause to show and invents none", () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: { ...UNKNOWN_CAPACITY_FAILURE, error: "" },
	});
	handle.render();

	const panel = failedPanelCopy(handle);
	assert.ok(panel, "the panel is still up for a nameless block");
	assert.doesNotMatch(allText(handle), /undefined|\[object Object\]/);
	assert.doesNotMatch(panel, /at capacity/);
});
test("a first-line credential is masked on every shape an install emits, head kept", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	/*
	 * ONE LINE, AND SHORT ON PURPOSE: under the 240-character cause bound, so no secret
	 * below can be "absent" merely because the sentence was truncated before it. The
	 * discrimination is the mask table or nothing.
	 */
	const error =
		"could not persist update recovery: access_token=ghp_abc123456789 " +
		'{"refresh_token":"rt_9f3a2b"} client_secret=cs_5b1c9d token = 7d8e9f ' +
		"Authorization: Basic dTpw via https://operator:hunter2@internal.example/update";
	assert.ok(
		error.length < 240,
		`precondition: the fixture must fit the bound, was ${error.length}`,
	);

	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: { ...UNKNOWN_CAPACITY_FAILURE, error },
	});
	handle.render();

	const text = allText(handle);
	// The useful head survives - otherwise this is redaction by deletion.
	assert.match(text, /could not persist update recovery/);
	for (const secret of [
		"ghp_abc123456789",
		"rt_9f3a2b",
		"cs_5b1c9d",
		"7d8e9f",
		"dTpw",
		"hunter2",
	]) {
		assert.ok(
			!text.includes(secret),
			`the panel must not print ${secret} - a cause line is screenshot material`,
		);
	}
	// The contract's own marker: enough to match your own, too few to reconstruct.
	assert.match(text, /\u2026/);
	// ...and the KEY stays readable, so the reader knows which credential was refused.
	assert.match(text, /access_token=/);
	assert.match(text, /refresh_token/);
});

for (const [label, value, expected] of [
	["JSON whitespace", '{"password":"s first second"}', '{"password":"\u2026"}'],
	[
		"quoted punctuation",
		"password=\"first; second, 'third'\"",
		'password="\u2026"',
	],
	[
		"escaped double quote",
		'{"password":"first \\"second\\" third"}',
		'{"password":"\u2026"}',
	],
	[
		"escaped single quote",
		"password='first \\'second\\' third'",
		"password='\u2026'",
	],
	[
		"escaped backslash",
		'{"password":' + '"alpha\\\\beta"}',
		'{"password":"\u2026"}',
	],
	["single-quoted key", "{'api_key':'first second'}", "{'api_key':'\u2026'}"],
	[
		"adjacent named values",
		'{"password":"alpha bravo","client_secret":"charlie delta"}; retry later',
		'{"password":"\u2026","client_secret":"\u2026"}; retry later',
	],
	["unterminated value", 'password="first second', 'password="\u2026'],
	["trailing escape", 'password="first second\\', 'password="\u2026'],
]) {
	test(`a named credential masks its complete ${label} value`, () => {
		const handle = mountNotification();
		startServerUpdate(handle);
		const error = `credential refused: ${value}`;
		assert.ok(
			error.length < 240,
			"masking, not the display bound, must hide this value",
		);
		updater.emit("backend-update-error", {
			message: legacySentence(),
			phase: "update",
			installerOutput: null,
			failure: { ...UNKNOWN_CAPACITY_FAILURE, error },
		});
		handle.render();
		assert.equal(
			primaryFailureCause(handle),
			`credential refused: ${expected}`,
		);
		control(handle, "Try again");
		assert.equal(successToasts(handle).length, 0);
	});
}

/*
 * D3/Q3: a 240-character unbroken cause rendered on one line and was clipped at the
 * card edge. Pixels are the visual round's evidence; this pins the class that lets
 * the cause paragraph itself break inside a token.
 */
test("an unbroken cause paragraph may wrap inside the token", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: { ...UNKNOWN_CAPACITY_FAILURE, error: "z".repeat(1200) },
	});
	handle.render();
	const paragraph = primaryFailureCauseNode(handle);
	assert.ok(paragraph, "the unknown arm renders its cause paragraph");
	assert.equal(textOf(paragraph.props.children).length, 240);
	assert.ok(
		paragraph.props.className
			.split(PRIMARY_CAUSE_CLASS_SEPARATOR)
			.includes("[overflow-wrap:anywhere]"),
		"an unbroken cause must be allowed to break inside the token",
	);
});

test("a named value crossing the display bound is masked before shortening", () => {
	const handle = mountNotification();
	startServerUpdate(handle);
	const head = `credential refused: ${"x".repeat(190)} `;
	const error = `${head}password="${"p".repeat(400)}"`;
	assert.ok(head.length + 'password="'.length < 239);
	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: { ...UNKNOWN_CAPACITY_FAILURE, error },
	});
	handle.render();
	assert.equal(primaryFailureCause(handle), `${head}password="\u2026"`);
});

// No machine-speed SLA: these adversarial shapes exercise candidate boundaries.
// The carrier's bounded worker probe records durations separately. The previous
// suffix-restarting expressions exceeded its 1500 ms ceiling at 64/256 KiB.
for (const [label, tail] of [
	["unbroken non-key", "x".repeat(256 * 1024)],
	["hyphenated non-scheme", "a-".repeat(128 * 1024)],
	["scheme without userinfo", `${"a-".repeat(128 * 1024)}://host/update`],
	["header without value", `Basic${" ".repeat(256 * 1024)}`],
]) {
	test(`a long ${label} still preserves the useful cause and controls`, () => {
		const handle = mountNotification();
		startServerUpdate(handle);
		const error = `could not persist update recovery: ${tail}; inspect pending operations`;
		updater.emit("backend-update-error", {
			message: legacySentence(),
			phase: "update",
			installerOutput: null,
			failure: { ...UNKNOWN_CAPACITY_FAILURE, error },
		});
		handle.render();
		const primary = primaryFailureCause(handle);
		assert.match(primary, LONG_CAUSE_PREFIX);
		assert.ok(primary.length <= 240);
		control(handle, "Try again");
		assert.equal(successToasts(handle).length, 0);
	});
}

test("a malformed machine block invents no cause and prints no placeholder", () => {
	const handle = mountNotification();
	startServerUpdate(handle);

	updater.emit("backend-update-error", {
		message: legacySentence(),
		phase: "update",
		installerOutput: null,
		failure: { step: null, kind: 42, exitCode: "nope", error: null },
	});
	handle.render();

	const panel = failedPanelCopy(handle);
	assert.ok(panel, "a malformed block still leaves a panel standing");
	assert.doesNotMatch(allText(handle), /undefined|\[object Object\]|NaN/);
	assert.doesNotMatch(panel, /at capacity/);
});

test("the retained-record banner names the version that is running, not the one the record captured", async () => {
	/*
	 * DESIGN D1. The record is kept while its target is still ahead, so a machine
	 * can gain a version by a route other than that install and the record's own
	 * `runningVersion` - the version captured when the failure was WRITTEN - stops
	 * being what runs. Printed as the running version it contradicted the card's own
	 * "Application version" row two rows above it, which is the class of untrue
	 * statement this change exists to remove: the operator's own delivered case with
	 * the numbers swapped.
	 *
	 * The captured version is deliberately distinctive (0.20.9) and the target is
	 * ahead of both readings, so a case that printed the record's field and a case
	 * that printed the live one cannot look alike.
	 */
	/*
	 * The record arrives through an async bridge call that lands in a state setter,
	 * so the promise has to resolve and the component re-render before the sentence
	 * exists at all - a case that read the tree straight after mount would assert
	 * about an empty box.
	 */
	const settleRecord = async (handle) => {
		await new Promise((resolve) => realSetTimeout(resolve, 0));
		handle.render();
	};
	const original = updater.getLastInstallAttempt;
	updater.getLastInstallAttempt = async () => ({
		targetVersion: "0.30.0",
		runningVersion: "0.20.9",
		startedAt: "2026-09-18T13:37:09.507Z",
		detectedAt: "2026-09-18T14:12:16.975Z",
		detail:
			"Install started. Squirrel cancels an install when an instance runs.",
		attempts: 2,
	});
	try {
		// The card has read the live version.
		const live = mount({ appVersion: "0.29.5" });
		await settleRecord(live);
		const sentence = allText(live);
		assert.match(
			sentence,
			/Version 0\.29\.5 is running\./,
			"the sentence prints the version the card is running now",
		);
		assert.ok(
			!sentence.includes("0.20.9"),
			"the version captured when the record was written is not what is running",
		);
		assert.match(
			sentence,
			/The last update to version\s+0\.30\.0\s+didn't finish/,
			"the target is still the record's own, and the attempts count survives",
		);
		assert.match(sentence, /\(2 attempts\)/);

		/*
		 * And with no live reading yet, the sentence claims NOTHING about what runs:
		 * a version it cannot vouch for is worse than no version, which is the same
		 * direction the record's own retirement takes.
		 */
		const unread = mount();
		await settleRecord(unread);
		const unreadText = allText(unread);
		assert.match(
			unreadText,
			/The last update to version\s+0\.30\.0\s+didn't finish/,
		);
		assert.ok(
			!unreadText.includes("is running"),
			"an unread live version prints no claim rather than a stale one",
		);
		assert.ok(!unreadText.includes("0.20.9"));
	} finally {
		updater.getLastInstallAttempt = original;
	}
});

after(() => {
	standIn.reset();
});
