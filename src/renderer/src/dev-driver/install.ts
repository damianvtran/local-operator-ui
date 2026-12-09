/**
 * The renderer dev driver: the verbs a scene is written in.
 *
 * This module is the app's own code — real stores, the real router, real DOM
 * controls — reached by a test driver through `window.__loDevDriver`, which the
 * preload exposes only in an armed launch (`src/main/dev-driver.ts` owns that
 * decision; `docs/agent-driver.md` is the contract). When the bridge is absent,
 * which is every normal launch, this function returns immediately and the module
 * is a no-op: it is imported unconditionally by `main.tsx` because a conditional
 * import is a second place that would have to know whether the run is armed.
 *
 * Why verbs and not a generic "eval some JavaScript in the page": a generic hook
 * would be an unreviewable second way to do everything, and its blast radius
 * would grow with every PR — the review question "what can this reach" would
 * have no answer. Each verb below is instead one named, reviewable path, and its
 * job is to be what a reviewer would click:
 *
 * - `hello` / `state` — read what is on screen right now (route, theme, viewport,
 *   session count). Nothing is driven; this is the "where am I" call.
 * - `navigate` / `setTheme` / `press` — drive it, through the same inputs the app
 *   itself uses (the hash router's URL, the store action the settings picker
 *   calls, a DOM event on a real control).
 * - `capture` / `facts` are the preload's, not this module's: pixels come from
 *   `webContents.capturePage()` in main, which is the app photographing itself.
 *
 * What a verb must NOT become: a way to approve something on the operator's
 * behalf. Approvals are answered by the operator, and a harness that could
 * answer a gate would make every "it works" captured through it worthless.
 */

import { publishStagedProjection } from "@features/browser/model/browser-projection-store";
import { clampSidebarWidth } from "@features/chat/chat-sidebar-layout";
import { finderThumbnailStats } from "@features/chat/components/canvas/finder-thumbnails";
import { canvasDocumentForPath } from "@features/chat/utils/canvas-document";
import { getFileTypeFromPath } from "@features/chat/utils/file-types";
import { READ_ENCODING, viewerFor } from "@features/chat/utils/viewer-routing";
import { sendVoiceTake } from "@features/voice/qwen-voice-controller";
import { useVoiceStore, voicePhaseOf } from "@features/voice/voice-store";
import { queryClient } from "@shared/api/query-client";
import { apiConfig } from "@shared/config";
import {
	panelIdentityFor,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	FILES_CANVAS_TAB,
	resolveActiveRightCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import { useOnboardingStore } from "@shared/store/onboarding-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { Query } from "@tanstack/react-query";
import type { QwenVoiceStatus } from "../../../shared/desktop-contract";
import {
	armModelAuthorityObserver,
	readModelAuthorityObserver,
} from "./model-authority-observer";
import { soundDriverVerbs } from "./sounds";

/** One animation frame, so a capture sees the paint the action caused. */
function nextFrame(): Promise<void> {
	return new Promise((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
}

/** Consecutive quiet frames that count as settled; three span roughly 50ms. */
const SETTLED_FRAMES = 3;

/**
 * How long the settle is given before a frame is declared not-evidence.
 *
 * WHY A FRAME-COUNT WAIT NEEDS A TIME BOUND AT ALL: the loop below waits for
 * `SETTLED_FRAMES` consecutive frames with no running transition, which is a count
 * of FRAMES and not a duration — so how long it takes is set by this machine's
 * frame interval rather than by the app. On an idle box that interval is ~16ms and
 * the wait costs the transition it follows (`--duration-fast: 120ms` here) plus
 * those three frames; measured on this machine at load average 109, five
 * `--scene states` runs settled in 150-167ms. The tail can be longer, and the
 * failure it would cause is the expensive kind: a settle that gives up FAILS the
 * scene (`renderer-driver.mjs` refuses the frame on `settleTimedOut`), so a slow
 * moment on a loaded machine would be reported as a product defect.
 *
 * So the bound is deliberately LOOSE — ~20x the settle measured above and 25x the
 * app's own longest transition — and its only cost is that an animation which
 * genuinely never ends is declared after three seconds instead of one. Widened
 * from 1000ms for exactly that reason: this figure is a headroom decision, not a
 * measurement of the app. What the bound must NOT do is stay silent about what it
 * caught, which is what `describeRunningTransition` below is for.
 */
const SETTLE_TIMEOUT_MS = 3000;

/** A running `CSSTransition` and nothing else — see the note on the loop below. */
function isRunningTransition(animation: Animation): animation is CSSTransition {
	return (
		animation instanceof CSSTransition && animation.playState === "running"
	);
}

/**
 * Say WHICH element did not settle and what it looked like when we gave up.
 *
 * WHY THIS EXISTS: the bound above used to report only that it had expired, which
 * leaves a reader unable to tell a product defect (something animating forever)
 * from a machine that was simply busy, and unable to find the element at all. The
 * transition's own property and the target's computed value for it are what make
 * the next step possible — they are the same two facts a person would read off the
 * frame, except they are available even when the animation moved between the
 * capture and the complaint.
 *
 * Property names come from the animation registry, so the value is only read for a
 * plain property name; anything else (a shorthand CSSOM cannot resolve, or a target
 * that has left the document) is reported as unreadable rather than guessed at.
 */
function describeRunningTransition(animation: CSSTransition): string {
	const effect = animation.effect;
	const target = effect instanceof KeyframeEffect ? effect.target : null;
	const property = animation.transitionProperty;
	const readable = /^[a-z-]+$/.test(property);
	const value =
		readable && target instanceof Element
			? getComputedStyle(target).getPropertyValue(property).trim() || "(empty)"
			: "(unreadable)";
	return `${property || "(unnamed property)"} on ${describeElement(target) ?? "an element no longer in the document"} = ${value}`;
}

/**
 * Wait for the app's own CSS transitions to finish, and say how long that took.
 *
 * Why two animation frames are not enough for the verbs that change colour. A
 * theme change is not a repaint: the rail and the sidebar rows carry
 * `transition-colors duration-fast` (`--duration-fast: 120ms`), so a frame taken
 * one `nextFrame()` later is a frame OF that transition. Measured, two
 * `--scene states` runs on the same build: `chat-dark.png` came out byte-identical
 * both times (nothing transitions when the theme is set to the one already
 * active) while `chat-light.png` was 80963 B one run and 80225 B the next, with
 * the whole difference inside the rail's active item and its centre pixel still
 * holding the old palette's colour. A committed evidence frame has to be a state
 * the app settles into, not a blend no user sees and no later run can reproduce.
 *
 * Why ONE clean frame was still not enough (`SETTLED_FRAMES` above), and this is
 * also measured rather than defensive: the theme action makes React re-render the
 * rail and the sidebar, so some of their transitions start a frame or two after
 * the ones the class change began, and a single clean check can land in the gap
 * between the two. Two `--scene states` runs on Electron 44.3.0 differed in
 * `chat-light.png` — and only there — by the rail's active pill (srgb(122,133,124))
 * and the banner's `Retry` (srgb(132,129,123)), each about 46% of the way from the
 * dark values (srgb(26,40,30) / srgb(29,26,21)) to the settled light ones
 * (srgb(233,241,233) / srgb(250,248,242)): one shared transition, caught
 * half-way, in a run whose settle reported `timedOut: false` after 175ms.
 *
 * Only `CSSTransition` counts. The app animates other things (pulses, spinners,
 * layout), and waiting on those would mean a scene whose timing is decided by an
 * animation that never ends — which is why the loop also gives up after
 * `SETTLE_TIMEOUT_MS` and reports it rather than spinning. A caller that gets
 * `timedOut: true` knows the frame may be mid-flight AND which transitions were
 * still running (each with the target and that property's computed value at that
 * moment, `describeRunningTransition`); the driver FAILS the scene on that answer
 * and prints them, rather than noting it beside the frame.
 */
async function settleCssTransitions(
	timeoutMs = SETTLE_TIMEOUT_MS,
): Promise<{ waitedMs: number; timedOut: boolean; pending: string[] }> {
	const started = performance.now();
	let quiet = 0;
	for (;;) {
		await nextFrame();
		const waitedMs = Math.round(performance.now() - started);
		const running = document.getAnimations().filter(isRunningTransition);
		quiet = running.length === 0 ? quiet + 1 : 0;
		if (quiet >= SETTLED_FRAMES) {
			return { waitedMs, timedOut: false, pending: [] };
		}
		if (waitedMs > timeoutMs) {
			return {
				waitedMs,
				timedOut: true,
				pending: running.map(describeRunningTransition),
			};
		}
	}
}

/*
 * Top-level so the literal is compiled once: a regex inside a function is rebuilt
 * on every call, and lint's `useTopLevelRegex` exists for exactly this shape.
 */
const LEADING_HASH = /^#/;

function currentRoute(): string {
	const hash = window.location.hash.replace(LEADING_HASH, "");
	return hash === "" ? "/" : hash;
}

function describeElement(element: Element | null): string | null {
	if (!element) return null;
	const name = element.getAttribute("aria-label") ?? element.textContent ?? "";
	return `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""} "${name.trim().slice(0, 60)}"`;
}

/**
 * Drive a real control by dispatching the event sequence a pointer produces.
 *
 * The point is to reach the app's own handlers, the way running a scene needs to
 * (open a panel, switch a tab), NOT to prove a control is clickable: these are
 * synthetic DOM events from inside the page, so they bypass the browser's hit
 * testing and its input pipeline. `scripts/click-proof.mjs` exists for the other
 * question and dispatches through CDP for exactly that reason. The hit test is
 * still reported here (and `pressed` says whether the element's own box really
 * receives the point) because a scene that silently pressed something invisible
 * would produce frames that do not mean what the scene claims.
 */
function pressAt(element: Element): {
	hitTest: boolean;
	hit: string | null;
	stack: (string | null)[];
	disabled: boolean | null;
	rect: { x: number; y: number; width: number; height: number };
} {
	const rect = element.getBoundingClientRect();
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;
	const hit = document.elementFromPoint(x, y);
	const hitTest = hit !== null && (hit === element || element.contains(hit));
	/*
	 * WHAT THE REPORT MUST CARRY WHEN A HIT TEST FAILS, learned from a scene that
	 * failed only on someone else's machine. `elementFromPoint` alone cannot
	 * distinguish "nothing is there" from "the element is there and is not taking
	 * the pointer right now", and the second is a real state this app has: a
	 * `disabled` control is `pointer-events: none` in this design system, so the
	 * topmost element at its centre is its PARENT, while a synthetic
	 * `dispatchEvent` still reaches it and the press works. The scene reported
	 * only `hit: div ""`, which is why two rounds of readers could not tell a
	 * broken control from a broken instrument. So the stack and the disabled flag
	 * come back with the verdict.
	 */
	const stack = document
		.elementsFromPoint(x, y)
		.slice(0, 4)
		.map((node) => describeElement(node));
	const eventInit: MouseEventInit = {
		bubbles: true,
		cancelable: true,
		composed: true,
		button: 0,
		buttons: 1,
		clientX: x,
		clientY: y,
		view: window,
	};
	element.dispatchEvent(
		new PointerEvent("pointerdown", {
			...eventInit,
			pointerId: 1,
			isPrimary: true,
		}),
	);
	element.dispatchEvent(new MouseEvent("mousedown", eventInit));
	element.dispatchEvent(
		new PointerEvent("pointerup", {
			...eventInit,
			buttons: 0,
			pointerId: 1,
			isPrimary: true,
		}),
	);
	element.dispatchEvent(
		new MouseEvent("mouseup", { ...eventInit, buttons: 0 }),
	);
	element.dispatchEvent(new MouseEvent("click", { ...eventInit, buttons: 0 }));
	return {
		hitTest,
		hit: describeElement(hit),
		stack,
		/*
		 * Read AFTER the dispatch, deliberately: the point of the field is what the
		 * control looks like to the NEXT press, and a control whose disabled window is
		 * ~11ms (this row's, for the length of a forced check) is reported in the state
		 * that made the hit test fail rather than the one it has by the time a human
		 * would look. Safe on React 18.3.1, where the synthetic dispatch is not
		 * synchronously re-entering the state machine from inside this function.
		 */
		disabled: element instanceof HTMLButtonElement ? element.disabled : null,
		rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
	};
}

function requireString(payload: unknown, what: string): string {
	if (typeof payload !== "string" || payload === "") {
		throw new Error(`${what} must be a non-empty string`);
	}
	return payload;
}

async function waitForRoute(path: string, timeoutMs = 10_000): Promise<string> {
	const started = Date.now();
	while (currentRoute() !== path) {
		if (Date.now() - started > timeoutMs) {
			throw new Error(`route did not become ${path} (it is ${currentRoute()})`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	await nextFrame();
	return currentRoute();
}

/** The key the arming call fetches through the patched path to validate itself. */
const QUERY_FETCH_PROBE_KEY = ["dev-driver", "query-fetch-probe"];

type QueryFetchRecord = {
	at: number;
	key: string;
	stack: string;
};

/**
 * Where the fetch trap's records live while it is armed; null means not armed.
 * Module scope because the trap has to outlive the scene's own navigation.
 */
let queryFetchLog: QueryFetchRecord[] | null = null;

/**
 * Patch the one place a query's fetch BEGINS, so a scene can name the caller.
 *
 * WHY THIS IS A PATCH IN HERE AND NOT A WRAPPER OVER THE BRIDGE. The scene it
 * serves (`--scene settings-gate`) first tried to count account reads by wrapping
 * `window.api.desktop.request` from the page. `window.api` is a `contextBridge`
 * object, and a `contextBridge` object IGNORES property assignment silently: the
 * wrapper never ran, the scene still logged "armed true", and the count it
 * printed - "0 reads from 0 caller(s)" - was indistinguishable from a run in
 * which nothing happened. That trap is measured three times in
 * `scripts/renderer-driver.mjs` (which is why the probe counter lives in MAIN
 * instead). A verb in this table is the app's OWN module running inside the page,
 * so a patch installed here cannot be ignored.
 *
 * WHY THE PROTOTYPE AND NOT A CACHE SUBSCRIPTION. React Query notifies through
 * `notifyManager`, whose callbacks run from a scheduled microtask - so a
 * subscriber sees React Query's notification path, never the code that asked for
 * the read. The caller is only visible at the synchronous moment `fetch()` is
 * called: an observer subscribing (a mount, a route change), an
 * `invalidateQueries` from an event listener, or the retryer's own timer. Every
 * query shares this prototype, including the ones created after arming.
 *
 * VALIDATED BEFORE IT IS BELIEVED. An instrument that cannot record an event it
 * CAUSED is indistinguishable from one that was ignored, which is exactly the
 * false negative that produced the "0 from 0 caller(s)" line. Arming therefore
 * fetches a key of its own through the patched path and reports itself armed only
 * when that fetch lands in the log (`validated: false` is a broken instrument,
 * not a quiet run).
 */
function armQueryFetchLog(): QueryFetchRecord[] {
	if (queryFetchLog) return queryFetchLog;
	const log: QueryFetchRecord[] = [];
	const originalFetch = Query.prototype.fetch;
	Query.prototype.fetch = function patchedFetch(
		this: Query,
		...args: unknown[]
	) {
		log.push({
			at: Date.now(),
			key: JSON.stringify(this.queryKey),
			// Frame 0 is this wrapper; the caller is what follows it.
			stack: (new Error().stack ?? "").split("\n").slice(2).join(" | "),
		});
		return (
			originalFetch as unknown as (
				this: Query,
				...callArgs: unknown[]
			) => unknown
		).apply(this, args);
	} as unknown as typeof Query.prototype.fetch;
	queryFetchLog = log;
	return log;
}

/**
 * The fetch call sites the app has used, deduplicated by their own stack.
 *
 * The probe's own key is excluded and counted separately: it is the instrument's
 * noise, and a histogram that put it beside the app's reads would overstate them.
 */
function readQueryFetchLog(keyFilter: string | undefined) {
	const log = queryFetchLog ?? [];
	const probeKey = JSON.stringify(QUERY_FETCH_PROBE_KEY);
	const entries = log.filter(
		(entry) =>
			entry.key !== probeKey &&
			(keyFilter === undefined || entry.key.includes(keyFilter)),
	);
	const byStack = new Map<
		string,
		{ key: string; count: number; firstAt: number; lastAt: number }
	>();
	for (const entry of entries) {
		const seen = byStack.get(entry.stack) ?? {
			key: entry.key,
			count: 0,
			firstAt: entry.at,
			lastAt: entry.at,
		};
		seen.count += 1;
		seen.lastAt = entry.at;
		byStack.set(entry.stack, seen);
	}
	return {
		armed: queryFetchLog !== null,
		total: entries.length,
		probeRecords: log.filter((entry) => entry.key === probeKey).length,
		callers: [...byStack.entries()]
			.map(([stack, seen]) => ({ stack, ...seen }))
			.sort((a, b) => a.firstAt - b.firstAt),
	};
}

export function installDevDriver(): string[] {
	const bridge = window.__loDevDriver;
	if (!bridge?.armed) return [];

	return bridge.install({
		...soundDriverVerbs,
		/** Metadata-only causal witness; available ONLY behind this armed door. */
		modelAuthority: async (request) => {
			if (
				request &&
				typeof request === "object" &&
				"start" in request &&
				request.start === true
			)
				armModelAuthorityObserver();
			const observed = readModelAuthorityObserver();
			if (!observed.armed || observed.fault)
				throw new Error("model authority observer unavailable");
			// The witness already proves consumer completion. Now let its real
			// state updates/paint settle; frames alone were never that proof.
			await nextFrame();
			const settled = await settleCssTransitions();
			if (settled.timedOut)
				throw new Error("model authority DOM did not settle");
			return readModelAuthorityObserver();
		},
		/** Where the driver is, right now, in the app's own terms. */
		hello: () => ({
			armed: true,
			outDir: bridge.outDir,
			title: document.title,
			route: currentRoute(),
			href: window.location.href,
			theme: useUiPreferencesStore.getState().themeName,
			viewport: {
				width: window.innerWidth,
				height: window.innerHeight,
				devicePixelRatio: window.devicePixelRatio,
			},
			visibilityState: document.visibilityState,
			hasFocus: document.hasFocus(),
			// The renderer's own baked API base: the harness asserts nothing is
			// listening there, because a driver run that reached a live backend
			// could put real data in a frame that is about to be pasted into a PR.
			apiBaseUrl: apiConfig.baseUrl,
			userAgent: navigator.userAgent,
		}),

		/** Read-only resource counters for the Files render-window evidence. */
		filesFacts: () => finderThumbnailStats(),
		/** The state the verbs write into, so a scene can report what it changed. */
		state: () => {
			const preferences = useUiPreferencesStore.getState();
			const sessions = useCanonicalSessionsStore.getState();
			const boundKey =
				typeof preferences.rightSlotKey === "string"
					? preferences.rightSlotKey
					: null;
			const activeCanvasTab = boundKey
				? resolveActiveRightCanvasTab(
						useCanvasStore.getState().conversations[boundKey],
					)
				: null;
			return {
				route: currentRoute(),
				theme: preferences.themeName,
				commandPaletteOpen: preferences.isCommandPaletteOpen,
				canvasOpen: preferences.isRightCanvasOpen,
				activeCanvasTabKind: activeCanvasTab?.kind ?? null,
				overviewCardOpen: preferences.overviewCardOpen,
				browserPaneOpen:
					preferences.isRightCanvasOpen && activeCanvasTab?.kind === "browser",
				rightSlotWidth: preferences.rightSlotWidth,
				/*
				 * WHICH CONVERSATION THE SLOT IS BOUND TO, AND WHAT IT REMEMBERS
				 * (issue #894). The four flags above are that conversation's projection, so a
				 * scene that needs to tell "this conversation has a panel" from "this
				 * conversation has an entry" reads the memory: `rightSlotKey` is the bound
				 * identity (null for a bound route with no conversation, and the field is
				 * absent-to-null when nothing binds the store at all), and
				 * `rightSlotMemory` is the `[key, pane]` pairs newest last, so an entry count
				 * and a per-conversation pane are both readable without inferring them from
				 * the frame.
				 */
				rightSlotKey: preferences.rightSlotKey ?? null,
				rightSlotMemory: preferences.rightSlotMemory.map(([key, pane]) => [
					key,
					pane,
				]),
				activeSessionId: sessions.activeSessionId,
				/*
				 * WHERE THE ROW LIVES, for the scenes that come back to a conversation
				 * (UX round 2, U5): the active draft's key, and - per draft key - only
				 * presence booleans, never the text. A return that derives
				 * `send:<sessionId>` while the row sits under `draft:<uuid>` is invisible
				 * in the DOM (the pane simply renders nothing) and has to be readable
				 * here.
				 */
				activeDraftKey: sessions.activeDraftKey,
				drafts: Object.fromEntries(
					Object.entries(sessions.drafts).map(([key, draft]) => [
						key,
						{
							sessionId: draft.sessionId ?? null,
							error: draft.error !== undefined,
							undelivered: draft.undelivered !== undefined,
							submitted: draft.submittedText !== undefined,
							admissionAttempted: draft.admissionAttempted === true,
							/*
							 * THE SELECTION THE FIRST TURN WILL BE BORN ON, as the pane holds it
							 * (issue #1265). The booleans beside it say a draft has a row; this
							 * says what `sessions.create` will carry, which is the only way a
							 * scene can require that a picker's own sentence and the pane's
							 * record agree — the silent-drop class where a dialog claims a
							 * dial the first turn never gets. The wire fields only, never the
							 * draft's text: that is the user's.
							 */
							model: draft.model ?? null,
						},
					]),
				),
				sessionCount: sessions.sessions.length,
				/*
				 * AND THE PINNED EXTRAS BESIDE IT (QA round 1, Q1). The daemon appends
				 * pinned rows that fall off the page below the page's own rows, so the store's
				 * array can legitimately outgrow the head page by exactly that many - a scene
				 * guard on `sessionCount <= 50` false-fails the moment a pinned row falls off
				 * the page (measured: 50 page rows + 1 off-page pin = 51, the guard's own
				 * message calling a correct read a legacy one). Reported here so the scene can
				 * subtract them and stay exact on any store.
				 */
				cataloguePinnedCount: sessions.sessions.filter(
					(row) => row.pinned === true,
				).length,
				/*
				 * THE ORDER AND SIZE THE CATALOGUE IS READ IN, reported rather than
				 * inferred (the plain-newchat scene's own rule): a scene that photographs a
				 * fresh conversation inside the sidebar after its runtime drained has to be
				 * able to say WHICH page the store holds and WHICH order produced it -
				 * "62 rows rendered" and "the head page carried the row" are different
				 * claims, and only the second one is about the activity head. Both are the
				 * store's own published flags: `cataloguePageable` sizes an unnamed read
				 * (`cataloguePageDefault`) and `catalogueActivityHead` decides whether the
				 * reads ask for `sort=activity`, so a scene can PROVE the fixed path was
				 * live rather than infer it from a row that happens to render.
				 */
				cataloguePageable: sessions.cataloguePageable,
				catalogueActivityHead: sessions.catalogueActivityHead,
				/*
				 * THE PAGED CATALOGUE'S OWN FACTS, reported rather than inferred.
				 *
				 * A scene that photographs a group's page has to be able to say WHAT the
				 * store holds for that group - how many ids its scope carries, whether a
				 * page is in flight, and where its cursor points - because "the panel drew
				 * 25 rows" and "the group's page reached the store" are different claims
				 * and only the second one is about the feature. Additive and optional:
				 * every field is present on a daemon that predates paging, as an empty map
				 * and nulls.
				 */
				scopes: Object.fromEntries(
					Object.entries(sessions.scopes).map(([key, scope]) => [
						key,
						{
							ids: scope.ids.length,
							nextCursor: scope.nextCursor,
							loading: scope.loading,
							error: scope.error,
						},
					]),
				),
				countsTotal: sessions.counts?.total ?? null,
				/*
				 * THE ARCHIVE MESSAGES' OWN FACTS, because a scene cannot read an in-place toast update
				 * off the DOM (agent review round 2, R2-2).
				 *
				 * Both messages are drawn under ONE id, so the message that replaces another is an
				 * UPDATE of the mounted element: the pixels, the text and the element itself are
				 * identical whether the answer re-asserted the message or the previous one simply
				 * stayed up. A check that says "the retry re-asserted the refusal" therefore needs a
				 * fact only the new answer can move, and these are the two the store holds:
				 * `archiveAttempts` is its write counter - each `setSessionArchived` takes the next
				 * stamp, which is what makes a second press distinguishable from the first - and
				 * `archiveFailure` is the refusal it is currently carrying.
				 *
				 * Read as a pair with the DOM: the attempt must have ADVANCED across the press and
				 * the refusal must name the conversation the scene pressed, while the painted toast
				 * is what proves the surface drew it (and where it landed). Neither half is
				 * sufficient alone and the driver's checks say so.
				 */
				archiveAttempts: sessions.answerSeq,
				archiveFailure: sessions.archiveFailure
					? {
							sessionId: sessions.archiveFailure.sessionId,
							archived: sessions.archiveFailure.archived,
						}
					: null,
				/*
				 * The wizard's own dialog carries this attribute
				 * (`features/onboarding/components/onboarding-dialog.tsx`). Not
				 * `role="dialog"`: every modal in the app renders that, so the probe would
				 * report whichever dialog is open as the first-run wizard - which is how a
				 * scene that means to assert the wizard owns the window could pass with the
				 * palette open instead.
				 */
				onboardingVisible: Boolean(
					document.querySelector("[data-onboarding-modal]"),
				),
			};
		},

		/**
		 * Every query the app is holding, as the screen's own gate reads it.
		 *
		 * WHY THIS IS A VERB AND NOT A SCREEN. A full-page spinner is the state a
		 * settings page reaches when a query it does not need has not settled, and
		 * the app cannot show that from the outside: two queries hold this route (the
		 * config it renders and the Radient account it only reads a boolean from),
		 * the spinner is the same pixels either way, and the two are indistinguishable
		 * in a frame. So the numbers a scene needs are the cache's own - `isLoading`
		 * in the query hook's terms is `pending` AND `fetching`, which is why both
		 * fields travel.
		 *
		 * Keys and the error's own sentence, never data: this is a reading of the
		 * SHAPE of the cache, and the profile, the conversation list and the account
		 * payload have no business in a harness log. `error` is carried as its
		 * message because the screen's own copy is derived from it - backend prose,
		 * not payload, and the one field a reader of this log needs to tell one
		 * failure from another.
		 */
		queries: () =>
			queryClient
				.getQueryCache()
				.getAll()
				.map((query) => ({
					key: JSON.stringify(query.queryKey),
					status: query.state.status,
					fetchStatus: query.state.fetchStatus,
					/*
					 * The two fields above, ANDed exactly as `useQuery` ANDs them into
					 * `isLoading`. The reader of this log should not have to rebuild React
					 * Query's own rule from its parts, and a scene asserting on the parts
					 * would keep passing if that rule changed.
					 */
					isLoading:
						query.state.status === "pending" &&
						query.state.fetchStatus === "fetching",
					error:
						query.state.error instanceof Error
							? query.state.error.message
							: null,
					hasData: query.state.data !== undefined,
					updatedAt: query.state.dataUpdatedAt,
					failureCount: query.state.fetchFailureCount,
					observers: query.getObserversCount(),
				})),

		/**
		 * Arm the fetch trap, or read back who has been starting fetches.
		 *
		 * Two operations on one verb because they are two moments of one reading:
		 * a scene arms before it navigates (the reads it cares about begin at the
		 * route's mount) and reads the log when it is done. See
		 * `armQueryFetchLog` for why the trap is here rather than over the bridge,
		 * and why arming validates itself.
		 */
		queryFetches: async (payload) => {
			const args = (payload ?? {}) as { arm?: boolean; key?: string };
			if (!args.arm) return readQueryFetchLog(args.key);

			const log = armQueryFetchLog();
			const probeKey = JSON.stringify(QUERY_FETCH_PROBE_KEY);
			const before = log.length;
			/*
			 * A real fetch through the patched path, on a key of the instrument's
			 * own. `staleTime: 0` so a second arming in one run still fetches, and
			 * `retry: false` so a failure cannot be mistaken for a missing record.
			 */
			await queryClient.fetchQuery({
				queryKey: QUERY_FETCH_PROBE_KEY,
				queryFn: () => null,
				retry: false,
				staleTime: 0,
			});
			return {
				armed: true,
				validated: log.slice(before).some((entry) => entry.key === probeKey),
			};
		},

		/** Navigate the way the URL does — `HashRouter` reads this hash. */
		navigate: async (payload) => {
			const path = requireString(payload, "navigate path");
			if (!path.startsWith("/")) {
				throw new Error(`navigate path must start with "/" (got "${path}")`);
			}
			window.location.hash = `#${path}`;
			return { route: await waitForRoute(path) };
		},

		/**
		 * The settings picker's own action, so a theme change is the change a user makes.
		 *
		 * Settles the colour transition it starts before answering (see
		 * `settleCssTransitions`), because every caller of this verb is about to
		 * capture a frame and a frame of a 120ms transition is not the palette it
		 * changed to.
		 */
		setTheme: async (payload) => {
			const name = requireString(payload, "theme name");
			useUiPreferencesStore.getState().setTheme(name as never);
			await nextFrame();
			const applied = document.documentElement.getAttribute("data-theme");
			const settled = await settleCssTransitions();
			return {
				theme: useUiPreferencesStore.getState().themeName,
				dataTheme: applied,
				settledAfterMs: settled.waitedMs,
				settleTimedOut: settled.timedOut,
				/*
				 * The transitions still running when the bound expired, named — the
				 * driver prints these beside its FAIL so a timed-out settle says which
				 * element did not settle and what it looked like rather than only that
				 * something did not. Empty on every settled answer.
				 */
				settlePending: settled.pending,
			};
		},

		/**
		 * Set the chat sidebar's width, the way the divider does.
		 *
		 * WHY A VERB RATHER THAN A RESIZED WINDOW. The panel's width is the USER's
		 * preference, not a function of the window: `ChatLayout` clamps
		 * `chatSidebarWidth` at 240/360 and every per-row control sheds against a
		 * container query on the PANEL. So the narrow band cannot be reached by
		 * making the window small - the panel would keep the width the user chose -
		 * and the one honest way to photograph it is to write the same preference
		 * the divider writes.
		 *
		 * The value is clamped here as well as at the render boundary, so a scene
		 * asking for 200 is told what it actually got rather than photographing a
		 * panel that is not the width its frame claims.
		 */
		setSidebarWidth: async (payload) => {
			const asked = Number((payload as { width?: unknown } | undefined)?.width);
			if (!Number.isFinite(asked)) {
				throw new Error("sidebar width must be a number");
			}
			/*
			 * THE APP'S OWN RANGE, not a copy of it (220..320, `chat-sidebar-layout.ts`). This
			 * verb carried 240..360 from before the clamp moved, so a scene that asked for the
			 * floor's 220 was told `clamped: true` and photographed a 240 panel - and 320, which is
			 * the real maximum, was the only upper width the scenes could ever ask for anyway. A
			 * second spelling of the clamp here is how the two drifted; the store applies this
			 * same one, so the answer below reports the width actually painted.
			 */
			const width = clampSidebarWidth(asked);
			useUiPreferencesStore.getState().setChatSidebarWidth(width);
			await nextFrame();
			return {
				width: useUiPreferencesStore.getState().chatSidebarWidth,
				clamped: width !== asked,
			};
		},

		/**
		 * Read one element's painted box, WITHOUT touching it.
		 *
		 * WHY A SCENE NEEDS THIS AND `press` CANNOT SERVE. A hover is browser state: it
		 * is set by the pointer being over an element, not by an event that element is
		 * handed, so a `group-hover` reveal cannot be produced by dispatching anything
		 * - and the pointer a scene moves has to be the REAL one, through the driver's
		 * own input pipeline (CDP `Input.dispatchMouseEvent`), which lives on the other
		 * side of this bridge. What the driver cannot work out for itself is where the
		 * element IS: the app's layout is its own, and the driver has no evaluation
		 * channel by design (see the module note).
		 *
		 * So this verb answers the one question that leaves: the box, in CSS pixels,
		 * with the same hit test `press` reports, and it deliberately does not click,
		 * focus or scroll anything. A verb that moved the pointer itself would be a
		 * second way to hover, and the point of the split is that the pointer stays the
		 * driver's.
		 */
		measure: async (payload) => {
			const request =
				typeof payload === "string"
					? { selector: payload }
					: (payload as { selector: unknown; timeoutMs?: unknown });
			const selector = requireString(request?.selector, "measure selector");
			const timeoutMs =
				typeof request?.timeoutMs === "number" ? request.timeoutMs : 10_000;
			const started = Date.now();
			let element: Element | null = null;
			while (element === null) {
				element = document.querySelector(selector);
				if (element !== null) break;
				if (Date.now() - started > timeoutMs) {
					throw new Error(
						`nothing matches ${selector} after ${timeoutMs}ms of waiting`,
					);
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			const rect = element.getBoundingClientRect();
			const centre = {
				x: Math.round(rect.left + rect.width / 2),
				y: Math.round(rect.top + rect.height / 2),
			};
			const hit = document.elementFromPoint(centre.x, centre.y);
			return {
				selector,
				target: describeElement(element),
				centre,
				rect: {
					x: Math.round(rect.x),
					y: Math.round(rect.y),
					width: Math.round(rect.width),
					height: Math.round(rect.height),
				},
				hitTest: hit !== null && (hit === element || element.contains(hit)),
				/*
				 * WHETHER THE ELEMENT HAS THE KEYBOARD, which is a question scenes have to
				 * be able to ask and no other verb can answer: the focus fixes of UX round 1
				 * (U3: a refusal must leave the SAFE action holding it, U5/U9: a control that
				 * unmounts must hand it to its successor) are only claims until something
				 * reads `document.activeElement`. Additive, so a scene that does not ask is
				 * unaffected.
				 */
				focused: element === document.activeElement,
				inViewport:
					rect.top >= 0 &&
					rect.left >= 0 &&
					rect.bottom <= window.innerHeight &&
					rect.right <= window.innerWidth,
			};
		},

		/**
		 * Press a control, waiting for it to exist.
		 *
		 * The wait is part of the verb rather than something a scene does before
		 * calling it: routes here are lazy-loaded (`React.lazy` + `Suspense`), so
		 * "the screen is on the route" and "the control is in the DOM" are
		 * different moments, and a scene that raced them would report a missing
		 * control for a screen that simply had not painted yet.
		 *
		 * Errors when nothing matches, so a scene cannot pass by pressing nothing;
		 * the hit test travels back with the result.
		 */
		press: async (payload) => {
			const request =
				typeof payload === "string"
					? { selector: payload }
					: (payload as { selector: unknown; timeoutMs?: unknown });
			const selector = requireString(request?.selector, "press selector");
			const timeoutMs =
				typeof request?.timeoutMs === "number" ? request.timeoutMs : 10_000;
			const started = Date.now();
			let element: Element | null = null;
			while (element === null) {
				element = document.querySelector(selector);
				if (element !== null) break;
				if (Date.now() - started > timeoutMs) {
					throw new Error(
						`nothing matches ${selector} after ${timeoutMs}ms of waiting`,
					);
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			const result = pressAt(element);
			await nextFrame();
			return { selector, target: describeElement(element), ...result };
		},

		/**
		 * Wait for a selector to appear (or, with `gone: true`, to disappear) - the
		 * readiness half of `press`, without the click.
		 *
		 * WHY (S2, mac proof capture). The S1 step runner has no CDP, so "the
		 * conversation painted" or "the wizard is gone" can only be learned from
		 * inside the page. A frame is taken only after the `waitFor` before it
		 * resolved, so a capture cannot photograph a loader under a scene's name.
		 * Settles CSS transitions before answering for `setTheme`'s reason.
		 */
		waitFor: async (payload) => {
			const request =
				typeof payload === "string"
					? { selector: payload }
					: (payload as {
							selector: unknown;
							gone?: unknown;
							timeoutMs?: unknown;
						});
			const selector = requireString(request?.selector, "waitFor selector");
			const gone = request?.gone === true;
			const timeoutMs =
				typeof request?.timeoutMs === "number" ? request.timeoutMs : 10_000;
			const started = Date.now();
			for (;;) {
				const present = document.querySelector(selector) !== null;
				if (present !== gone) break;
				if (Date.now() - started > timeoutMs) {
					throw new Error(
						gone
							? `${selector} is still present after ${timeoutMs}ms`
							: `nothing matches ${selector} after ${timeoutMs}ms of waiting`,
					);
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			await nextFrame();
			const settled = await settleCssTransitions();
			return {
				selector,
				gone,
				waitedMs: Date.now() - started,
				settleTimedOut: settled.timedOut,
			};
		},

		/**
		 * Open (or close) the canvas on the ACTIVE conversation, on one of its own
		 * views - exactly the store writes the canvas door makes
		 * (`panel-rail-actions.ts`: `setViewMode` BEFORE `setCanvasOpen`, so the
		 * first frame is the requested view).
		 *
		 * WHY (S2, mac proof capture). The header row that does this is two presses
		 * through a locale-dependent menu, which is brittle for a stepped run. Unlike
		 * `openCanvasDocument` this stages NO draft: it is about the conversation
		 * `--open-session` opened, so with no active conversation it refuses rather
		 * than photographing a canvas that belongs to nothing.
		 */
		openCanvas: async (payload) => {
			const request = (payload ?? {}) as { view?: unknown; open?: unknown };
			const open = request.open !== false;
			const view = request.view ?? "files";
			if (open && view !== "files" && view !== "documents") {
				throw new Error(
					`openCanvas view must be "files" or "documents" (got ${JSON.stringify(view)})`,
				);
			}
			const sessions = useCanonicalSessionsStore.getState();
			const conversationId = panelIdentityFor(
				sessions.activeDraftKey,
				sessions.activeSessionId,
			);
			// Closing needs no conversation (the default view may have none);
			// opening does, because the view mode is stored per conversation.
			if (open && !conversationId) {
				throw new Error("openCanvas needs an active conversation");
			}
			if (open && conversationId) {
				if (view === "files") {
					useCanvasStore
						.getState()
						.openCanvasTab(conversationId, FILES_CANVAS_TAB);
				} else {
					const conversation =
						useCanvasStore.getState().conversations[conversationId];
					const existingDoc = conversation?.tabs.find(
						(tab) => tab.kind === "document",
					);
					if (existingDoc) {
						useCanvasStore
							.getState()
							.activateCanvasTab(conversationId, existingDoc.id);
					}
					useUiPreferencesStore.getState().setRightCanvasOpen(true);
				}
			} else {
				useUiPreferencesStore.getState().setRightCanvasOpen(false);
			}
			await nextFrame();
			const settled = await settleCssTransitions();
			return {
				conversationId,
				open: useUiPreferencesStore.getState().isRightCanvasOpen,
				view: open ? view : null,
				settleTimedOut: settled.timedOut,
			};
		},

		/**
		 * Do what the first-run wizard's own "Skip for now" does
		 * (`onboarding-modal.tsx` `finish` -> `completeModalOnboarding`), whether or
		 * not the wizard has opened yet: it opens only once the provider census
		 * answers, which can be after this step runs, and a completed store is what
		 * `decideFirstTimeUser` reads to keep it closed (the same state the CDP rigs'
		 * pre-paint seed writes).
		 *
		 * WHY. The CDP rigs seed `onboarding-storage` in localStorage before the
		 * first paint; the S1 runner has no such channel, and an isolated daemon has
		 * no provider, so the wizard would cover every frame. The button has no
		 * stable selector (its label is localised), so the store action is the honest
		 * equivalent of the press. It completes SETUP, not an approval: no provider,
		 * credential or consent is touched. It does not navigate (`finish` does): the
		 * route belongs to the scene.
		 */
		skipOnboarding: async () => {
			const wasVisible = Boolean(
				document.querySelector("[data-onboarding-modal]"),
			);
			useOnboardingStore.getState().completeModalOnboarding();
			await nextFrame();
			return {
				wasVisible,
				complete: useOnboardingStore.getState().isModalComplete,
			};
		},

		/**
		 * Put a local file in the canvas, on the pane this app is showing.
		 *
		 * WHY THIS VERB HAS TO EXIST. Every other verb drives something the app puts
		 * on screen by itself, and the canvas's documents view has no such path in a
		 * driver run: its tiles come from a conversation's TRANSCRIPT (which needs a
		 * reachable backend and a session whose messages mention a path), one of the
		 * two controls that open a file directly is an OS dialog (`⌘O`), and the
		 * other - the create-file dialog - renders only under an agent id the pane
		 * takes from a session. So the gesture this stands in for is the one a
		 * reviewer actually makes: a click on a Files-grid tile. It is built out of
		 * the same pieces that handler uses - `probeFiles` for the mtime and the
		 * size, the `READ_ENCODING`/`viewerFor` table for whether this viewer reads
		 * its own bytes, `readFile` for the text kinds, `canvasDocumentForPath` for
		 * the document - and it is deliberately NOT a second copy of the click
		 * handler's branching: what a scene needs from it is a document with the
		 * right facts on it, not the toasts and the OS fallbacks that belong to a
		 * human's click.
		 *
		 * The draft is staged through the store action the New chat row calls, and
		 * that IS a substitution rather than a press: the row's own gesture takes the
		 * `session_catalogue` capability gate, which cannot open in a run with no
		 * backend - and without a pane identity there is no conversation for the
		 * document to belong to, so a canvas with nothing open is all a scene could
		 * photograph.
		 *
		 * It answers with what it opened, so a scene asserts the document the panel
		 * was handed rather than assuming it.
		 */
		openCanvasDocument: async (payload) => {
			const request = payload as {
				path?: unknown;
				title?: unknown;
				mention?: unknown;
			} | null;
			const path = requireString(request?.path, "canvas document path");
			const title =
				typeof request?.title === "string" ? request.title : undefined;
			const [probe] = await window.api.probeFiles([path]);
			if (!probe || !probe.exists || !probe.isFile) {
				throw new Error(`no file at ${probe?.resolved ?? path}`);
			}
			/*
			 * THE RESOLVED SPELLING, which is this app's document identity
			 * (`canvas-document.ts`: the store dedupes by `id` alone). A payload path can
			 * arrive `~`-spelled, and the transcript's own press keys its document the
			 * same way (`open-in-canvas.ts`), so the driver must not be the one route
			 * that puts a second copy of one file in the store (review round 2: the
			 * identity rule is end-to-end or it is not a rule).
			 */
			const resolved = probe.resolved ?? path;
			const document = canvasDocumentForPath(resolved, {
				title,
				type: getFileTypeFromPath(resolved),
				availability: "present",
				sizeBytes: probe.sizeBytes ?? undefined,
				lastAgentModified: probe.mtimeMs ?? undefined,
				readMtimeMs: probe.mtimeMs ?? undefined,
			});
			const encoding =
				READ_ENCODING[viewerFor(resolved, document.type) ?? "code"];
			if (encoding === "utf-8" || encoding === "base64") {
				const result = await window.api.readFile(document.path, encoding);
				if (!result.success) {
					throw new Error(`could not read ${document.path}`);
				}
				document.content = result.data;
			}
			const sessions = useCanonicalSessionsStore.getState();
			const conversationId =
				panelIdentityFor(sessions.activeDraftKey, sessions.activeSessionId) ??
				sessions.stageDraft();
			useUiPreferencesStore.getState().setRightCanvasOpen(true);
			useCanvasStore.getState().addFileAndSelect(conversationId, document);
			/*
			 * `mention` additionally writes the Files grid's OWN source
			 * (`mentionedFiles`), which in a real run only the transcript scan fills
			 * (`use-mentioned-files.ts` -> `addMentionedFilesBatch`). A scene that has to
			 * photograph a grid ROW - the row's thumbnail, its receipt for a file that
			 * moved - therefore writes where the scan writes: the scan's own action, the
			 * same resolved path as its key. It is a substitution and it is named as one,
			 * because the real way to get a row is to mention the path in a message,
			 * which a run with no backend cannot stage.
			 */
			if (request?.mention === true) {
				useCanvasStore.getState().addMentionedFile(conversationId, document);
			}
			await nextFrame();
			return {
				conversationId,
				documentId: document.id,
				readMtimeMs: document.readMtimeMs ?? null,
				contentLength: document.content.length,
				encoding,
			};
		},

		/**
		 * Stage `count` live consent requests in the browser projection.
		 *
		 * WHY THIS VERB EXISTS, and why it stages the PROJECTION rather than a badge:
		 * main's access queue caps at 16 (`ACCESS_QUEUE_CAP`, `src/main/browser/
		 * vendor/driver/access-queue.ts`), and every counted badge host — the rail's
		 * Browser row, the chat header's globe, the URL bar, the approvals dock —
		 * derives its number from this snapshot's pending set, so a THREE-DIGIT count
		 * is unreachable by any real request and a design pass cannot be served by
		 * raising more of them. The snapshot written here is the shape main pushes,
		 * published through the store's own path (`publishStagedProjection`), so the
		 * count arithmetic, the badge and its accessible name are all the shipped
		 * code — the synthetic half is the INPUT, and the evidence that uses this
		 * verb discloses it rather than letting the frame read as a live state.
		 *
		 * WHAT IT MAY NEVER BECOME: a way to answer a gate. It stages pending
		 * REQUESTS (things waiting for the operator), not approvals — nothing here
		 * grants, withdraws or decides a consent, which is the line this module's
		 * header draws for every verb in this table.
		 */
		stageLiveConsents: async (payload) => {
			const request = payload as { count?: unknown } | null;
			const count = request?.count;
			if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
				throw new Error(
					`stageLiveConsents count must be a non-negative integer (got ${JSON.stringify(count)})`,
				);
			}
			const now = Date.now();
			publishStagedProjection({
				tabs: [],
				activeTabId: null,
				url: "",
				title: "",
				loading: false,
				canGoBack: false,
				canGoForward: false,
				/*
				 * Ten minutes of life, the host's own admission window, so
				 * `liveApprovalCount` counts every one of them at any moment the scene
				 * captures: an `expiresAt` in the past would render zero.
				 */
				pendingConsent: Array.from({ length: count }, (_, index) => ({
					entryId: `dev-driver-probe-${index + 1}`,
					origin: `https://dev-driver-probe-${index + 1}.example.com`,
					authority: `dev-driver-probe-${index + 1}.example.com`,
					broad: null,
					expiresAt: now + 10 * 60_000,
					requesterSessionId: null,
				})),
				approvals: [],
				navFailure: null,
			});
			await nextFrame();
			return { count };
		},

		/**
		 * One spoken take, as TEXT - what the Qwen rig hands over after Parakeet,
		 * for a run with no microphone. It goes through `sendVoiceTake`, the SAME
		 * path a rig take takes (echo guard, `/voice/utterance`, the V14 binding),
		 * so the turn it starts is answered by the real speak trigger.
		 *
		 * IT NEVER ANSWERS A GATE, and cannot: the only request it makes is
		 * `voice.utterance`, whose route admits words as a prompt or a steer and
		 * refuses them at a pending card (409 `approval_pending`, V13). The card
		 * stays on screen for the operator.
		 *
		 * Answers `{ok: false, code: "voice_not_enabled"}` when no session holds
		 * the slot rather than picking one: a scene turns voice on first, through
		 * the toggle, as a person would.
		 */
		/**
		 * STAGE THE VOICE HEADER'S INPUTS for a frame, with no models loaded:
		 * main's rig status, this window's exchange, and the card hint, written
		 * into the renderer's voice store exactly as the controller writes them.
		 * The slot is NOT staged - a scene turns voice on through the toggle and
		 * the real route - so the header renders for a session that really holds
		 * it. Evidence that uses this verb discloses the staged rig status.
		 *
		 * WHAT IT MAY NEVER BECOME: a way to answer a gate or to make the rig
		 * speak. It writes display state only, in this window, and main's next
		 * real `voice.qwen.status` replaces the staged rig.
		 */
		stageVoice: async (payload) => {
			const request = (payload ?? {}) as {
				rig?: unknown;
				exchange?: unknown;
				cardPending?: unknown;
				subagentsRunning?: unknown;
			};
			const voice = useVoiceStore.getState();
			const sessionId = voice.active?.session_id ?? null;
			if (request.rig !== undefined) {
				const rig = request.rig as QwenVoiceStatus | null;
				if (
					!rig ||
					!["stopped", "starting", "ready", "error"].includes(rig.rig)
				)
					throw new Error(
						`stageVoice rig must be a voice.qwen.status (got ${JSON.stringify(request.rig)})`,
					);
				voice.setRig(rig);
			}
			if (request.exchange !== undefined) {
				const exchange = request.exchange;
				if (exchange === null) voice.setExchange(null, null);
				else if (exchange === "working")
					voice.setExchange("working", sessionId);
				else if (exchange === "not_sent")
					voice.setExchange("error", sessionId, "not_sent");
				else
					throw new Error(
						`stageVoice exchange must be working, not_sent or null (got ${JSON.stringify(exchange)})`,
					);
			}
			if (request.cardPending !== undefined) {
				if (!sessionId)
					throw new Error("stageVoice cardPending needs the slot held");
				voice.setCardPending(sessionId, request.cardPending === true);
			}
			/*
			 * The slot row's running-subagent count, so a frame can show the voice
			 * mark beside the subagent mark on one sidebar row (design round 1, D8).
			 * The mock provider cannot run a subagent, so this is the one input
			 * that is staged on the row itself; the next real list read replaces it.
			 */
			if (request.subagentsRunning !== undefined) {
				const count = request.subagentsRunning;
				if (!sessionId)
					throw new Error("stageVoice subagentsRunning needs the slot held");
				if (typeof count !== "number" || !Number.isInteger(count) || count < 0)
					throw new Error(
						`stageVoice subagentsRunning must be a non-negative integer (got ${JSON.stringify(count)})`,
					);
				const sessions = useCanonicalSessionsStore.getState();
				const row = sessions.sessions.find(
					(candidate) => candidate.session_id === sessionId,
				);
				if (!row)
					throw new Error(`stageVoice: no sidebar row for ${sessionId}`);
				sessions.upsertSession({ ...row, subagents_running: count });
			}
			await nextFrame();
			return {
				sessionId,
				phase: voicePhaseOf(useVoiceStore.getState(), sessionId ?? undefined),
			};
		},

		voiceTake: async (payload) => {
			const text = requireString(
				typeof payload === "string"
					? payload
					: (payload as { text?: unknown } | null)?.text,
				"voiceTake text",
			);
			const outcome = await sendVoiceTake(text);
			await nextFrame();
			return outcome;
		},
	});
}
