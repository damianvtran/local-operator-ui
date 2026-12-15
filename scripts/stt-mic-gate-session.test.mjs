import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act } from "react";

/*
 * THE SPEECH GATES READ THE RADIENT SESSION FIRST, THE LEGACY KEY SECOND
 * (issue #674).
 *
 * The report: a user signed in to Radient Cloud through the settings page gets
 * a permanently disabled mic whose tooltip says "Sign in to Radient in the
 * settings page to enable audio recording" — the state they just left. The
 * gate read `useRadientCredentialProbe()`'s file question alone
 * (`RADIENT_API_KEY` in the legacy `/v1/credentials` list), and a sign-in lands
 * in the backend's auth store instead, which is the store the backend's own
 * speech and transcription routes resolve first (`resolve_radient_credential`).
 *
 * WHAT THIS FILE IS, exactly:
 *
 *   1. THE SHIPPED PROBE, MOUNTED. The real `useRadientCredentialProbe` runs
 *      against a real `QueryClient`, a real DOM and the shipped transport, and
 *      publishes its reading on every render, so the matrix below asserts the
 *      values the five surfaces actually receive rather than a restatement of
 *      the hook. The bridge's envelopes are the backend's own shapes, copied
 *      from `desktop_radient.py`/the settings-account-gate rig.
 *   2. THE SPEAK-ALOUD SURFACES, MOUNTED. `MessageControls` and the answer
 *      action row (UX round 2's U6 - the case that found it) are rendered with
 *      the same bridge, and each speech control's disabled state and reason are
 *      read from the DOM — the exact thing the report says stays off for a
 *      signed-in user.
 *   3. THE COPY TABLE, CALLED. `@shared/lib/speech-gate` is imported and its
 *      classifier and sentences are CALLED across the whole state matrix, so
 *      the strings the five surfaces render are asserted as values rather than
 *      as regexes over three inline ladders (design round 1, D1/D2/D5).
 *   4. SOURCE PINS for every speech surface — the two a jsdom mount cannot
 *      reach honestly (a selection toolbar needs a real Range; the canvas
 *      editor needs the canvas context), the composer (its own DOM cases live
 *      in `credential-composer.test.mjs`, beside its harness) and the answer
 *      action row (UX round 2, U6): each enable flag derives from the SHARED
 *      capability and every disabled sentence comes from the shared table.
 *
 * WHAT THIS IS NOT: proof of layout, of the composer's mic in a browser, or of
 * a real Radient round trip. jsdom has no layout engine; the strings and the
 * disabled bits are what it can see, and those are what the report is about.
 */

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			import { createRoot } from "react-dom/client";
			import { QueryClientProvider } from "@tanstack/react-query";
			import { useRadientCredentialProbe } from "./src/renderer/src/shared/hooks/use-credentials";
			import { radientUserKeys, useRadientUserQuery } from "./src/renderer/src/shared/hooks/use-radient-user-query";
			import { MessageControls } from "./src/renderer/src/features/chat/components/message-item/message-controls";
			import { AnswerActionRow } from "./src/renderer/src/features/chat/canonical/message-actions-row";
			import { SpeechGateScope } from "./src/renderer/src/shared/components/common/speak-control";
			import { radientSpeechBlock, speechUnavailableReason } from "./src/renderer/src/shared/lib/speech-gate";
			import { serverHealthQueryKey } from "./src/renderer/src/shared/hooks/use-connectivity-status";

			/*
			 * The probe, publishing BOTH readings it combines: the capability the
			 * surfaces enable on, and the account-read class the session tier is
			 * derived from — the second is what lets a case wait for the read to
			 * have ANSWERED rather than for a moment in time.
			 */
			export const Probe = () => {
				const probe = useRadientCredentialProbe();
				const account = useRadientUserQuery();
				globalThis.__speechProbe = {
					hasRadientApiKey: probe.hasRadientApiKey,
					hasRadientSession: probe.hasRadientSession,
					isUnavailable: probe.isUnavailable,
					canUseRadientSpeech: probe.canUseRadientSpeech,
					speechBlock: probe.speechBlock,
					accountRead: account.accountRead,
				};
				/*
				 * THE FIRST PUBLISH, kept aside before any wait can miss it: the
				 * cold-mount window design round 2's D6 is about is one render wide,
				 * and a case that waits for the settled state reads past it. Cleared
				 * by the case that wants it.
				 */
				globalThis.__speechProbeFirst ??= globalThis.__speechProbe;
				return null;
			};

			export const mountProbe = (container, client) => {
				const root = createRoot(container);
				root.render(
					createElement(
						QueryClientProvider,
						{ client },
						createElement(Probe),
					),
				);
				return root;
			};

			export const mountControls = (container, client) => {
				const root = createRoot(container);
				root.render(
					createElement(
						QueryClientProvider,
						{ client },
						/*
						 * THE PROBE RIDES BESIDE THE CONTROL, on the same client: the
						 * publishing component is how a case waits for the file query to
						 * have SETTLED (answered or failed) before reading the tooltip —
						 * reading the control a tick early shows the loading state's
						 * sentence, which is neither of the two states under test.
						 */
						createElement(Probe),
						createElement(MessageControls, {
							isUser: false,
							content: "The turn this strip belongs to.",
							messageId: "m-speech-gate",
							agentId: "a-speech-gate",
						}),
					),
				);
				return root;
			};

			export const mountActionsRow = (container, client) => {
				const root = createRoot(container);
				root.render(
					createElement(
						QueryClientProvider,
						{ client },
						/*
						 * THE PROBE RIDES BESIDE THE ROW, for the same reason it rides
						 * beside the strip: a case waits for the reads to have SETTLED
						 * before reading the tooltip — and for the enabled bit to arrive.
						 */
						createElement(Probe),
						createElement(AnswerActionRow, {
							bodyText: "The answer this row belongs to.",
							agentId: "a-speech-gate",
							speechId: "m-answer-actions",
						}),
					),
				);
				return root;
			};

			/*
			 * N answer rows, either inside ONE \`SpeechGateScope\` (how the transcript
			 * pane mounts them) or bare (each row runs its own probe - the shape
			 * before the hoist, kept as the counter's negative control). No probe
			 * publisher rides beside them: it would add its own observers to the
			 * count this mount exists to take.
			 */
			export const mountRows = (container, client, count, scoped) => {
				const root = createRoot(container);
				const rows = Array.from({ length: count }, (_, at) =>
					createElement(AnswerActionRow, {
						key: at,
						bodyText: "The answer row " + at + ".",
						agentId: "a-speech-gate",
						speechId: "m-scoped-" + at,
					}),
				);
				root.render(
					createElement(
						QueryClientProvider,
						{ client },
						scoped ? createElement(SpeechGateScope, null, rows) : rows,
					),
				);
				return root;
			};

			export { QueryClient } from "@tanstack/react-query";
			export { radientUserKeys };
			export { radientSpeechBlock, speechUnavailableReason, serverHealthQueryKey };
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	// The renderer's aliases are tsconfig paths, not node resolutions.
	alias: {
		"@assets": "./src/renderer/src/assets",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	// React, React Query and ReactDOM stay external so the bundle shares ONE copy
	// with this file's own imports; a bundled second copy would give the page a
	// different query client and a second renderer.
	external: [
		"react",
		"react-dom",
		"react-dom/server",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	loader: {
		".css": "empty",
		".png": "empty",
		".svg": "empty",
		".jpg": "empty",
		".webp": "empty",
		".woff": "empty",
		".woff2": "empty",
	},
	// `import.meta.env` is the bundler's; without a value `load-config.ts` calls
	// `Object.entries(undefined)` while the graph evaluates.
	define: { "import.meta.env": "globalThis.__RIG_ENV__" },
	jsx: "automatic",
	write: false,
});

const bundlePath = new URL(
	`./_stt-mic-gate-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);

/*
 * The DOM, before the graph is evaluated: the stores persist through
 * `localStorage` at module scope, so a missing document is an import-time
 * throw rather than a render-time one.
 */
const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.localStorage = window.localStorage;
globalThis.sessionStorage = window.sessionStorage;
/*
 * `navigator` through `defineProperty`: Node's own is a getter-only property,
 * so an assignment silently fails in CommonJS and throws here in ESM
 * (measured). jsdom's copy reports `onLine: true`, which is the browser state
 * the connectivity gate is written against.
 */
Object.defineProperty(globalThis, "navigator", {
	configurable: true,
	value: window.navigator,
});

/*
 * THE DOM EVENT CLASSES, from the window the document came from.
 *
 * Node has its own `Event`/`CustomEvent` globals, and bundle code that writes
 * `new CustomEvent(...)` resolves THEM — a Node-realm event dispatched on a
 * jsdom node is refused (`parameter 1 is not of type 'Event'`, measured when
 * Radix's tooltip opens and dispatches its `TOOLTIP_OPEN` announcement). The
 * composer rigs carry the same override for the same reason.
 */
for (const key of [
	"Event",
	"CustomEvent",
	"KeyboardEvent",
	"MouseEvent",
	"FocusEvent",
	"InputEvent",
	"ClipboardEvent",
	// The popper's own feature tests read the DOM classes off the GLOBAL too
	// ("Element is not defined" was the measured failure without these).
	"Node",
	"Element",
	"HTMLElement",
	"HTMLTextAreaElement",
	"HTMLInputElement",
	"HTMLButtonElement",
]) {
	if (window[key]) {
		Object.defineProperty(globalThis, key, {
			configurable: true,
			value: window[key],
		});
	}
}

/*
 * What Radix's popper reads while it positions an overlay, and jsdom has
 * neither: the real `getComputedStyle` (radix reads it off the GLOBAL, not off
 * the window) and a `ResizeObserver` whose methods are inert (the composer rigs
 * carry the same pair for the same reason).
 */
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

/*
 * The health endpoint the connectivity gate reads before it will enable any
 * backend query. A server that never answers disables every gated query — the
 * state this rig produced by NOT stubbing this at first: the file probe sat
 * `pending/idle` forever, which the capability reports as `isUnavailable`
 * (offline), so no matrix case could see a key at all.
 */
globalThis.fetch = async (url) => {
	if (String(url).includes("/health")) {
		return {
			ok: true,
			status: 200,
			json: async () => ({
				status: 200,
				message: "OK",
				result: { version: "rig" },
			}),
		};
	}
	throw new Error(`stt-mic-gate rig: unexpected fetch to ${url}`);
};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.__RIG_ENV__ = {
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

/*
 * A hidden document: React Query's interval hooks (the connectivity probes, the
 * capabilities watch) pause only when the document is not visible, and a jsdom
 * document reports itself visible with no focus — visible, the file's timers
 * run forever and the process never exits. Counted and cleared anyway, because
 * "paused" is a promise jsdom makes about a value this rig could accidentally
 * change.
 */
Object.defineProperty(window.document, "visibilityState", {
	configurable: true,
	value: "hidden",
});
Object.defineProperty(window.document, "hidden", {
	configurable: true,
	value: true,
});

const liveTimers = [];
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const tracked =
	(real) =>
	(...args) => {
		const id = real(...args);
		liveTimers.push(id);
		return id;
	};
globalThis.setTimeout = tracked(realSetTimeout);
globalThis.setInterval = tracked(realSetInterval);
window.setTimeout = tracked(realSetTimeout);
window.setInterval = tracked(realSetInterval);

/** `matchMedia`, which jsdom does not implement; one stable object per query. */
const mediaQueries = new Map();
window.matchMedia = (query) => {
	const key = String(query);
	if (!mediaQueries.has(key)) {
		mediaQueries.set(key, {
			matches: false,
			media: key,
			onchange: null,
			addListener: () => {},
			removeListener: () => {},
			addEventListener: () => {},
			removeEventListener: () => {},
			dispatchEvent: () => false,
		});
	}
	return mediaQueries.get(key);
};

/*
 * The health read the credentials query's connectivity gate depends on. The
 * gate DISABLES credential queries when the server is offline, and this rig
 * wants the enabled path: a probe that never ran would read as unavailable
 * for the wrong reason and the whole matrix would be vacuous.
 *
 * `healthFails` is the offline switch: a case taking the server down mid-run
 * flips it and invalidates the health query, which is exactly the reading the
 * offline sentence and the connectivity banner follow.
 */
let healthFails = false;
globalThis.fetch = async (url) => {
	if (String(url).includes("/health")) {
		if (healthFails) throw new Error("rig: the server is down");
		return {
			ok: true,
			status: 200,
			json: async () => ({ status: 200, result: { version: "rig" } }),
		};
	}
	return { ok: false, status: 404, json: async () => ({}) };
};

/*
 * The bridge, before the graph is evaluated (the renderer must take the
 * desktop-control path, which is the code that ships).
 */
const SIGNED_IN_ACCOUNT = {
	status: 200,
	body: {
		result: {
			data: {
				msg: "ok",
				result: {
					account: {
						id: "acct_stt_mic_gate",
						tenant_id: "ten_stt_mic_gate",
						email: "mic-gate@example.test",
						name: "Mic Gate",
						role: "owner",
						status: "active",
						created_at: "2026-01-02T03:04:05Z",
						updated_at: "2026-01-02T03:04:05Z",
					},
					identity: {
						email: "mic-gate@example.test",
						provider: "google",
						provider_id: "google-mic-gate",
					},
				},
			},
		},
	},
};

/*
 * The account read's answers, in the backend's own shapes: the success envelope
 * is the `{msg, result}` chain `radientProxy` unwraps, and the signed-out
 * answer is the daemon's own 409 sentence (the class that sets "signed-out",
 * measured at `desktop_radient.py`). "refused" carries the typed code, so it is
 * the credential-refusal class rather than the signed-out one.
 */
const ACCOUNT_ANSWERS = {
	"signed-in": SIGNED_IN_ACCOUNT,
	"signed-out": {
		status: 409,
		body: { detail: "Sign in to Radient to access your account" },
	},
	refused: {
		status: 401,
		body: {
			detail: {
				code: "radient_credential_refused",
				message: "Radient could not complete this operation",
				details: {},
			},
		},
	},
	"upstream-failed": {
		status: 502,
		body: {
			detail: {
				code: "radient_upstream_failed",
				message: "Radient could not be reached",
				details: {},
			},
		},
	},
	"unknown-401": {
		status: 401,
		body: { detail: { message: "unauthorized", details: {} } },
	},
};

/**
 * The per-case bridge state. `null` keys mean "leave the fixture's own answer".
 * `credentialsCalls` counts the file-list reads, which is the instrument for
 * the refetch-on-auth-change case; `radientCalls` counts the account reads,
 * the instrument for the focus-recovery case; `holdAccount` makes the account
 * read never answer, which is the state the tooltip used to mislabel.
 */
const bridge = {
	account: "signed-out",
	keys: [],
	credentialsFail: false,
	credentialsCalls: 0,
	radientCalls: 0,
	holdAccount: false,
	/*
	 * The capabilities read's own switches (design round 2, D6).
	 * `holdCapabilities` never answers the negotiation — the cold-mount window
	 * held stable, in which the account read is disabled and nothing has asked.
	 * `capabilitiesFail` answers it with a failure: the check that could not be
	 * made.
	 */
	holdCapabilities: false,
	capabilitiesFail: false,
	/*
	 * Whether this rig's backend advertises the `radient` capability. False is
	 * an OLDER BACKEND: `useRadientUserQuery`'s feature gate then DISABLES the
	 * account read, so it never answers and `accountRead` lands on "signed-out"
	 * with no answer behind it — the state QA round 1 caught rendering the
	 * sign-in sentence (Q1).
	 */
	backendRadient: true,
};

globalThis.window.api = {
	desktop: {
		request: async (request) => {
			if (request?.op === "capabilities") {
				if (bridge.holdCapabilities) {
					/* A negotiation that never answers: the cold-mount window, held. */
					return new Promise(() => {});
				}
				if (bridge.capabilitiesFail) {
					return {
						status: 503,
						body: { detail: "rig: the capabilities read did not answer" },
					};
				}
				return {
					status: 200,
					body: {
						result: {
							desktop_available: true,
							features: {
								...(bridge.backendRadient ? { radient: 1 } : {}),
								auth: 1,
								commands: 1,
								session_credential: 1,
							},
						},
					},
				};
			}
			if (request?.op === "credentials.list") {
				bridge.credentialsCalls += 1;
				if (bridge.credentialsFail) {
					return {
						status: 503,
						body: { detail: "rig: the server did not answer" },
					};
				}
				return { status: 200, body: { result: { keys: [...bridge.keys] } } };
			}
			if (request?.op === "radient.request") {
				bridge.radientCalls += 1;
				if (bridge.holdAccount) {
					/* A read that never answers: the `checking` state, held stable. */
					return new Promise(() => {});
				}
				return ACCOUNT_ANSWERS[bridge.account];
			}
			return { status: 503, body: { detail: "not part of this test" } };
		},
	},
};

const {
	QueryClient,
	mountActionsRow,
	mountControls,
	mountProbe,
	mountRows,
	radientUserKeys,
	radientSpeechBlock,
	speechUnavailableReason,
	serverHealthQueryKey,
} = await import(bundlePath.href);
await unlink(bundlePath);

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Flush React and the bridge until `predicate` holds, or fail naming it. */
async function until(predicate, what, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		await act(async () => {
			await new Promise((resolve) => realSetTimeout(resolve, 10));
		});
		const value = predicate();
		if (value) return value;
		if (Date.now() > deadline) {
			throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
		}
	}
}

const roots = [];
const clients = [];
function clientForRig() {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				retry: false,
				gcTime: Number.POSITIVE_INFINITY,
				refetchOnWindowFocus: false,
			},
			mutations: { gcTime: Number.POSITIVE_INFINITY },
		},
	});
	clients.push(client);
	return client;
}

function containerForRig() {
	const container = window.document.createElement("div");
	window.document.body.appendChild(container);
	return container;
}

/** Mount the probe rig with `state`, returning the container. */
async function mountProbeRig(state) {
	/*
	 * EVERY FIELD IS ASSIGNED, defaults filled. A case that omits one must not
	 * inherit the previous case's override: the first cut of this rig used
	 * `Object.assign`, and `credentialsFail` stayed true from the dead-probe case
	 * into the refused-sign-in case, which then failed for a state it never set.
	 */
	bridge.account = state.account;
	bridge.keys = state.keys ?? [];
	bridge.credentialsFail = state.credentialsFail ?? false;
	bridge.credentialsCalls = 0;
	bridge.radientCalls = 0;
	bridge.holdAccount = state.holdAccount ?? false;
	bridge.holdCapabilities = state.holdCapabilities ?? false;
	bridge.capabilitiesFail = state.capabilitiesFail ?? false;
	bridge.backendRadient = state.backendRadient ?? true;
	healthFails = state.healthFails ?? false;
	const client = clientForRig();
	const container = containerForRig();
	let root;
	await act(async () => {
		root = mountProbe(container, client);
	});
	roots.push(root);
	return { client, container };
}

/** Mount the MessageControls rig with `state`, returning the container. */
async function mountControlsRig(state) {
	bridge.account = state.account;
	bridge.keys = state.keys ?? [];
	bridge.credentialsFail = state.credentialsFail ?? false;
	bridge.credentialsCalls = 0;
	bridge.radientCalls = 0;
	bridge.holdAccount = state.holdAccount ?? false;
	bridge.holdCapabilities = state.holdCapabilities ?? false;
	bridge.capabilitiesFail = state.capabilitiesFail ?? false;
	bridge.backendRadient = state.backendRadient ?? true;
	healthFails = state.healthFails ?? false;
	const client = clientForRig();
	const container = containerForRig();
	let root;
	await act(async () => {
		root = mountControls(container, client);
	});
	roots.push(root);
	return { client, container };
}

/** Mount the answer action row's rig with `state`, returning the container. */
async function mountRowRig(state) {
	bridge.account = state.account;
	bridge.keys = state.keys ?? [];
	bridge.credentialsFail = state.credentialsFail ?? false;
	bridge.credentialsCalls = 0;
	bridge.radientCalls = 0;
	bridge.holdAccount = state.holdAccount ?? false;
	bridge.holdCapabilities = state.holdCapabilities ?? false;
	bridge.capabilitiesFail = state.capabilitiesFail ?? false;
	bridge.backendRadient = state.backendRadient ?? true;
	healthFails = state.healthFails ?? false;
	const client = clientForRig();
	const container = containerForRig();
	let root;
	await act(async () => {
		root = mountActionsRow(container, client);
	});
	roots.push(root);
	return { client, container };
}

/*
 * THE TOOLBAR'S SPEECH CONTROL, as the DOM carries it: the disabled bit and the
 * tooltip the reader gets. The tooltip is read by focusing the trigger's span —
 * the path a keyboard user takes — and polling for the panel, bounded so a
 * change that stops it opening fails here instead of hanging.
 */
function speechButton(container) {
	return container.querySelector('button[aria-label="Speak aloud"]');
}

/*
 * THE ANSWER ACTION ROW'S SPEECH CONTROL, read the same way from its own DOM:
 * the row and the strip share the button anatomy, so the row's control is
 * named through its toolbar — a case that mounted both could not read the
 * strip's button here by accident.
 */
function answerRowSpeakButton(container) {
	return container.querySelector(
		'[data-lo-answer-actions] button[aria-label="Speak aloud"]',
	);
}

let lastTooltipTrigger = null;
/**
 * Open a tooltip and return the sentence it shows, MATCHED BY NAME.
 *
 * WHY THE EXPECTED TEXT IS MATCHED, not merely `pop()`ped: the primitive keeps
 * a previously opened tooltip's panel mounted while the next one opens, so
 * "the last [role=tooltip]" can be the PREVIOUS case's sentence (measured: the
 * offline case read the previous case's sign-in sentence byte-for-byte). The
 * poll therefore returns the panel whose text is the expected sentence, and
 * fails naming every text it did see when none matches.
 *
 * THE DISPATCH HAPPENS ONCE AND THE POLL IS PLAIN. Re-dispatching inside an
 * `act` every attempt — the first shape — made these reads hostage to fleet
 * load: on 2026-09-29 (load average 95+) a single act-wrapped dispatch
 * measured over three minutes, because every attempt paid a full React flush
 * and the loop could outlast any bound. The panel opens once and stays while
 * the focus does, so one dispatch plus quiet real-time polling is both cheaper
 * and steadier; a re-dispatch every 30 attempts is the only retry there is.
 */
async function openTooltip(trigger, expected) {
	if (lastTooltipTrigger && lastTooltipTrigger !== trigger) {
		const previous = lastTooltipTrigger;
		previous.dispatchEvent(
			new window.FocusEvent("focusout", { bubbles: true }),
		);
	}
	lastTooltipTrigger = trigger;
	const seen = new Set();
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (attempt % 30 === 0) {
			trigger.dispatchEvent(
				new window.FocusEvent("focusin", { bubbles: true, cancelable: true }),
			);
		}
		// eslint-disable-next-line no-await-in-loop
		await new Promise((resolve) => realSetTimeout(resolve, 100));
		for (const panel of window.document.querySelectorAll('[role="tooltip"]')) {
			const text = (panel.textContent ?? "").trim();
			seen.add(text);
			if (text === expected) return text;
		}
	}
	throw new Error(
		`no tooltip read "${expected}"; sentences seen: ${JSON.stringify([...seen])}`,
	);
}

test("an OAuth session alone satisfies the speech capability, with no key listed", async () => {
	await mountProbeRig({ account: "signed-in", keys: [] });
	const probe = await until(
		() => globalThis.__speechProbe,
		"the probe to publish a reading",
	);
	await until(
		() => globalThis.__speechProbe.accountRead === "ready",
		"the account read to answer",
	);
	assert.equal(
		globalThis.__speechProbe.hasRadientSession,
		true,
		"the signed-in account read is the session tier",
	);
	assert.equal(
		globalThis.__speechProbe.hasRadientApiKey,
		false,
		"and the file lists no key at all — the session alone is the difference",
	);
	assert.equal(
		globalThis.__speechProbe.canUseRadientSpeech,
		true,
		"a signed-in user's speech capability is ON (issue #674)",
	);
	assert.equal(
		globalThis.__speechProbe.isUnavailable,
		false,
		"nothing is offline about this state",
	);
	assert.ok(probe, "the probe reading is the mounted hook's own");
});

test("a legacy key alone still satisfies the capability when no session is stored", async () => {
	await mountProbeRig({ account: "signed-out", keys: ["RADIENT_API_KEY"] });
	/*
	 * THE CONDITION IS THE FILE READ ITSELF, not a sibling query's answer: the
	 * account read can settle a tick before the file list lands, and reading the
	 * probe in between is reading a render that was never the state under test
	 * (measured while writing this file).
	 */
	await until(
		() => globalThis.__speechProbe?.hasRadientApiKey === true,
		"the file probe to answer with the key listed",
	);
	assert.equal(globalThis.__speechProbe.hasRadientSession, false);
	assert.equal(globalThis.__speechProbe.hasRadientApiKey, true);
	assert.equal(
		globalThis.__speechProbe.canUseRadientSpeech,
		true,
		"the key-only install is unchanged: the file tier still enables speech",
	);
});

test("neither a session nor a key is the disabled state, and its reason is the sign-in one", async () => {
	await mountProbeRig({ account: "signed-out", keys: [] });
	// The file probe ANSWERED (an empty list is an answer, not a failure): wait
	// for that settlement — and for the block itself, because the capabilities
	// read's own pending window renders `checking` ahead of this state (design
	// round 2, D6).
	await until(
		() =>
			globalThis.__speechProbe?.isUnavailable === false &&
			globalThis.__speechProbe?.speechBlock === "sign-in",
		"the file probe to settle with an answer and the block to read the sign-in class",
	);
	assert.equal(
		globalThis.__speechProbe.canUseRadientSpeech,
		false,
		"no session and no key means speech stays off",
	);
	assert.equal(
		globalThis.__speechProbe.speechBlock,
		"sign-in",
		"and the block is the account read's answer: this machine is signed out, and signing in is its remedy",
	);
});

test("a dead file probe keeps speech off, and the block still follows the account read", async () => {
	await mountProbeRig({
		account: "signed-out",
		keys: [],
		credentialsFail: true,
	});
	await until(
		() =>
			globalThis.__speechProbe?.isUnavailable === true &&
			globalThis.__speechProbe?.speechBlock === "sign-in",
		"the file probe to fail and the block to read the account's answered class",
	);
	assert.equal(
		globalThis.__speechProbe.canUseRadientSpeech,
		false,
		"a probe that could not ask cannot enable the control",
	);
	assert.equal(
		globalThis.__speechProbe.speechBlock,
		"sign-in",
		"the copy's block is the ACCOUNT read's answer; the file probe's own trouble does not erase it (design round 1, D1)",
	);
});

test("a refused sign-in does not enable speech: the remedy is the sign-in copy", async () => {
	await mountProbeRig({ account: "refused", keys: [] });
	await until(
		() => globalThis.__speechProbe?.accountRead === "refused",
		"the account read to answer refused",
	);
	assert.equal(globalThis.__speechProbe.hasRadientSession, false);
	assert.equal(
		globalThis.__speechProbe.canUseRadientSpeech,
		false,
		"a refused credential is not a live session",
	);
	assert.equal(
		globalThis.__speechProbe.speechBlock,
		"sign-in",
		"a refused credential's remedy is a new sign-in, and the copy says so (design round 1, D1)",
	);
});

test("signing in flips the capability without a remount, and re-asks the file list", async () => {
	const { client } = await mountProbeRig({ account: "signed-out", keys: [] });
	await until(
		() => globalThis.__speechProbe?.accountRead === "signed-out",
		"the account read to answer signed-out",
	);
	assert.equal(globalThis.__speechProbe.canUseRadientSpeech, false);
	const readsBefore = bridge.credentialsCalls;

	/*
	 * THE SIGN-IN FUNNEL'S OWN EVENT: every surface that completes a Radient
	 * sign-in invalidates the account read (`provider-detail.tsx`'s
	 * `commissionAccountRead`, reached by the grid, the connect dialog, onboarding
	 * and the account section), so the flip below is driven the way the app drives
	 * it rather than by writing the cache.
	 */
	bridge.account = "signed-in";
	await act(async () => {
		await client.invalidateQueries({ queryKey: radientUserKeys.all });
	});
	await until(
		() => globalThis.__speechProbe?.canUseRadientSpeech === true,
		"the capability to flip on the re-read",
	);
	assert.equal(
		globalThis.__speechProbe.hasRadientSession,
		true,
		"a signed-in user's mic enables without a reload",
	);
	assert.equal(
		bridge.credentialsCalls,
		readsBefore + 1,
		"and the file probe re-asked once behind the auth change (the refresh-on-auth-change contract)",
	);
});

test("the speak-aloud control is enabled for a signed-in user with no key listed", async () => {
	const { container } = await mountControlsRig({
		account: "signed-in",
		keys: [],
	});
	const button = await until(
		() => speechButton(container),
		"the speech control to render",
	);
	await until(
		() => !speechButton(container).hasAttribute("disabled"),
		"the control to become enabled",
	);
	assert.equal(button.hasAttribute("disabled"), false);
});

test("and the sign-in sentence is owed only to a machine that is not signed in", async () => {
	const { container } = await mountControlsRig({
		account: "signed-out",
		keys: [],
	});
	await until(
		() =>
			globalThis.__speechProbe?.accountRead === "signed-out" &&
			globalThis.__speechProbe?.speechBlock === "sign-in",
		"the reads to settle signed-out with the file probe answered",
	);
	assert.equal(
		speechButton(container).hasAttribute("disabled"),
		true,
		"no session and no key leaves the control off",
	);
	/*
	 * The reason is read from the tooltip the disabled control actually shows:
	 * the span wrapper is the trigger precisely because a disabled button
	 * swallows its own pointer events, so the reader must still be told why.
	 * The call itself is the assertion — a machine with no sign-in is the state
	 * this sentence is FOR, and the helper fails naming what it saw otherwise.
	 */
	await openTooltip(
		speechButton(container).parentElement,
		"Sign in to Radient in Settings to enable speaking aloud",
	);
});

test("before anything has answered, the reason is the check itself (UX round 1, U2)", async () => {
	/*
	 * A READ THAT NEVER ANSWERS holds the state a reader saw at mount. The old
	 * ladder rendered the offline sentence here — a sentence about a failed
	 * check, shown before any check had failed.
	 *
	 * WHY THE TOOLTIP IS NOT OPENED IN THIS CASE: the transport's own deadline
	 * (about twenty seconds for a control op) eventually rejects the held read
	 * and the block becomes `could-not-check`, while a jsdom tooltip can take
	 * longer than that to open under fleet load (measured: over twenty-five
	 * seconds). The sentence itself is pinned by the copy-table case, and the
	 * block-to-tooltip wiring by this control's sibling cases; what this case
	 * pins is U2's claim — the reason at first paint, which must be the check
	 * and never the offline sentence.
	 */
	const { container } = await mountControlsRig({
		account: "signed-out",
		keys: [],
		holdAccount: true,
	});
	/*
	 * The wait targets `checking` rather than "whatever the first published
	 * block is": there used to be one render between mount and the read going
	 * in flight where the query had not fetched yet and the block read the
	 * account's SILENCE as its answer (measured: that first publish was
	 * `sign-in`, and a case that took it failed for a state it was never
	 * testing). Design round 2's D6 made that window read `checking` — it is
	 * the capabilities read's own pending window now — and the held read keeps
	 * `checking` stable once it starts.
	 */
	const block = await until(
		() =>
			globalThis.__speechProbe?.speechBlock === "checking" ? "checking" : null,
		"the account read to be in flight",
	);
	assert.equal(block, "checking", "the first reason is the check itself");
	assert.notEqual(
		globalThis.__speechProbe.speechBlock,
		"offline",
		"and it is NOT the offline sentence, which names a failure that has not happened yet (U2)",
	);
	assert.equal(
		speechButton(container).hasAttribute("disabled"),
		true,
		"nothing has answered, so the control is off",
	);
});

test("a refused credential earns the sign-in sentence", async () => {
	const { container } = await mountControlsRig({
		account: "refused",
		keys: [],
	});
	await until(
		() =>
			globalThis.__speechProbe?.accountRead === "refused" &&
			globalThis.__speechProbe?.speechBlock === "sign-in",
		"the refused read to settle",
	);
	assert.equal(speechButton(container).hasAttribute("disabled"), true);
	await openTooltip(
		speechButton(container).parentElement,
		"Sign in to Radient in Settings to enable speaking aloud",
	);
});

test("an outage is told as a failed check, never as a sign-in (design round 1, D1)", async () => {
	const { container } = await mountControlsRig({
		account: "upstream-failed",
		keys: [],
	});
	await until(
		() => globalThis.__speechProbe?.accountRead === "unavailable",
		"the account read to fail with the upstream code",
	);
	assert.equal(
		globalThis.__speechProbe.speechBlock,
		"could-not-check",
		"an unreachable Radient is not a signed-out reader: signing in cannot fix an outage",
	);
	assert.equal(speechButton(container).hasAttribute("disabled"), true);
	await openTooltip(
		speechButton(container).parentElement,
		"Your Radient sign-in could not be checked, so speaking aloud is unavailable for now",
	);
});

test("a backend with no Radient feature reads as an unfixable check, never a sign-in (QA round 1, Q1)", async () => {
	const { container } = await mountControlsRig({
		account: "signed-out",
		keys: [],
		backendRadient: false,
	});
	await until(
		() => globalThis.__speechProbe?.speechBlock === "could-not-check",
		"the older backend's silence to classify as an unfixable check",
	);
	/*
	 * THE READ'S OWN CLASS IS INCIDENTAL HERE, and deliberately not asserted:
	 * the feature gate disables the query, so nothing fetches, and what the
	 * class reports is whatever the module's recorded-failure store last held —
	 * `signed-out` on a fresh process, a previous case's recorded class inside a
	 * full-suite run (measured: `unavailable`). Either way the block is the same
	 * `could-not-check`, which is the Q1 claim: the arm is reachable in
	 * integration, not only in unit assertions.
	 */
	assert.notEqual(
		globalThis.__speechProbe.speechBlock,
		"sign-in",
		"a backend with no Radient feature never ANSWERED the read; its silence must not become the sign-in sentence (Q1)",
	);
	assert.equal(
		speechButton(container).hasAttribute("disabled"),
		true,
		"nothing on this backend can serve the request, so the control stays off",
	);
	await openTooltip(
		speechButton(container).parentElement,
		"Your Radient sign-in could not be checked, so speaking aloud is unavailable for now",
	);
});

test("a pending feature negotiation reads as the check itself, never a sign-in (design round 2, D6)", async () => {
	/*
	 * THE COLD-MOUNT WINDOW, HELD STABLE. The account read is DISABLED until
	 * the capabilities read answers, so on a cold mount nothing has asked — and
	 * the block used to read that silence as an account answer: `sign-in` for a
	 * signed-in reader, one render wide (D6's evidence). With the negotiation
	 * held it never answers, so the window is the whole state.
	 */
	globalThis.__speechProbe = undefined;
	globalThis.__speechProbeFirst = undefined;
	const { container } = await mountControlsRig({
		account: "signed-in",
		keys: [],
		holdCapabilities: true,
	});
	/*
	 * THE FIRST PUBLISH, not the settled state: the window D6 is about is one
	 * render wide and a wait reads past it, and the held negotiation keeps it
	 * the only render there is.
	 */
	const first = await until(
		() => globalThis.__speechProbeFirst,
		"the probe's first published reading",
	);
	assert.notEqual(
		first.speechBlock,
		"sign-in",
		"the first publish of a cold mount must not be a sign-in sentence: nothing has answered yet (D6)",
	);
	assert.equal(
		first.speechBlock,
		"checking",
		"the first reason is the check itself",
	);
	const block = await until(
		() =>
			globalThis.__speechProbe?.speechBlock === "checking" ? "checking" : null,
		"the held negotiation to keep reading as the check",
	);
	assert.equal(block, "checking");
	assert.equal(
		speechButton(container).hasAttribute("disabled"),
		true,
		"nothing has answered, so the control is off",
	);
});

test("a failed feature negotiation reads as a check that could not be made (design round 2, D6)", async () => {
	/*
	 * The negotiation ERRORS (`retry: false`; it re-asks on the renegotiation
	 * cadence): the account read was never enabled, so its silence is not an
	 * account answer — the sign-in remedy belongs to an ANSWERED read (D1/D6),
	 * and this window is the check that could not be made.
	 */
	const { container } = await mountControlsRig({
		account: "signed-in",
		keys: [],
		capabilitiesFail: true,
	});
	await until(
		() =>
			globalThis.__speechProbe?.speechBlock === "could-not-check" ? true : null,
		"the failed negotiation to classify as a check that could not be made",
	);
	assert.notEqual(
		globalThis.__speechProbe.speechBlock,
		"sign-in",
		"a negotiation that failed never ANSWERED the account read; its silence must not become the sign-in sentence (D6)",
	);
	assert.equal(
		speechButton(container).hasAttribute("disabled"),
		true,
		"nothing on this machine can answer, so the control stays off",
	);
	await openTooltip(
		speechButton(container).parentElement,
		"Your Radient sign-in could not be checked, so speaking aloud is unavailable for now",
	);
});

test("the offline sentence follows the server, not the file probe (design round 1, D3)", async () => {
	const { container, client } = await mountControlsRig({
		account: "signed-out",
		keys: [],
	});
	await until(
		() => globalThis.__speechProbe?.speechBlock === "sign-in",
		"the reads to settle on the sign-in state",
	);
	/*
	 * Take the server down the way the app learns it: the health read answers
	 * offline, and the connectivity gate's reading is what the sentence states.
	 * A dead FILE probe is not the offline state — that is D1's whole point.
	 */
	healthFails = true;
	await act(async () => {
		await client.invalidateQueries({ queryKey: serverHealthQueryKey });
	});
	await until(
		() => globalThis.__speechProbe?.speechBlock === "offline",
		"the connectivity reading to go offline",
	);
	assert.equal(speechButton(container).hasAttribute("disabled"), true);
	await openTooltip(
		speechButton(container).parentElement,
		"Speaking aloud is unavailable while Local Operator is offline",
	);
});

/*
 * THE ANSWER ACTION ROW (UX round 2, U6), the FIFTH surface: it landed from
 * #695 after the four were converted and shipped on the file-only gate, so a
 * signed-in user met the #674 state again on a control that sits under every
 * settled answer. The cases below read the row the way the strip's cases above
 * read theirs — the enabled bit for the session-only sign-in, and the two
 * sentences the row used to carry inline, now owed to the shared table — and
 * the row's file is in SOURCES below so the copy cannot drift back.
 */
test("the answer action row's speak control is enabled for a signed-in user with no key listed (UX round 2, U6)", async () => {
	const { container } = await mountRowRig({
		account: "signed-in",
		keys: [],
	});
	const button = await until(
		() => answerRowSpeakButton(container),
		"the row's speech control to render",
	);
	await until(
		() => !answerRowSpeakButton(container).hasAttribute("disabled"),
		"the row's control to become enabled",
	);
	assert.equal(button.hasAttribute("disabled"), false);
});

test("the row's sign-in sentence is the shared one, owed only to a machine that is not signed in (UX round 2, U6)", async () => {
	const { container } = await mountRowRig({
		account: "signed-out",
		keys: [],
	});
	await until(
		() =>
			globalThis.__speechProbe?.accountRead === "signed-out" &&
			globalThis.__speechProbe?.speechBlock === "sign-in",
		"the reads to settle signed-out with the file probe answered",
	);
	assert.equal(
		answerRowSpeakButton(container).hasAttribute("disabled"),
		true,
		"no session and no key leaves the row's control off",
	);
	await openTooltip(
		answerRowSpeakButton(container).parentElement,
		"Sign in to Radient in Settings to enable speaking aloud",
	);
});

test("the row's offline sentence follows the server, not a sentence of its own (UX round 2, U6)", async () => {
	const { container, client } = await mountRowRig({
		account: "signed-out",
		keys: [],
	});
	await until(
		() => globalThis.__speechProbe?.speechBlock === "sign-in",
		"the reads to settle on the sign-in state",
	);
	healthFails = true;
	await act(async () => {
		await client.invalidateQueries({ queryKey: serverHealthQueryKey });
	});
	await until(
		() => globalThis.__speechProbe?.speechBlock === "offline",
		"the connectivity reading to go offline",
	);
	assert.equal(answerRowSpeakButton(container).hasAttribute("disabled"), true);
	await openTooltip(
		answerRowSpeakButton(container).parentElement,
		"Speaking aloud is unavailable while Local Operator is offline",
	);
});

/*
 * ONE CREDENTIAL OBSERVER SET PER SCOPE, NOT PER ROW (renderer profile §4 L2-b).
 *
 * Every answer row carries a Speak control, and the control used to run the
 * credential probe itself: four shared reads, each a TanStack \`QueryObserver\`
 * per caller, so a 61-row transcript mounted 61 observer sets in its mount task.
 * The pane now wraps its rows in \`SpeechGateScope\`, which runs the probe once.
 *
 * WHAT IS COUNTED is the query cache's own observer tally
 * (\`query.getObserversCount()\` summed over every query on the client) after the
 * reads settle - the number react-query itself keeps, not a spy of ours. The
 * claim is "independent of N", so the scoped count is taken at N = 1 and N = 24
 * and must be EQUAL; the bare mount at N = 24 is the negative control, proving
 * the counter sees per-row observers when they exist (a counter that read 0
 * everywhere would pass the equality alone).
 */
const observerCount = (client) =>
	client
		.getQueryCache()
		.getAll()
		.reduce((sum, query) => sum + query.getObserversCount(), 0);

async function mountRowsRig(state, count, scoped) {
	bridge.account = state.account;
	bridge.keys = state.keys ?? [];
	bridge.credentialsFail = false;
	bridge.credentialsCalls = 0;
	bridge.radientCalls = 0;
	bridge.holdAccount = false;
	bridge.holdCapabilities = false;
	bridge.capabilitiesFail = false;
	bridge.backendRadient = true;
	healthFails = false;
	const client = clientForRig();
	const container = containerForRig();
	let root;
	await act(async () => {
		root = mountRows(container, client, count, scoped);
	});
	roots.push(root);
	return { client, container };
}

const rowSpeakButtons = (container) => [
	...container.querySelectorAll(
		'[data-lo-answer-actions] button[aria-label="Speak aloud"]',
	),
];

test("N answer rows under one scope mount ONE credential observer set, independent of N", async (t) => {
	const settle = async (container, count) => {
		await until(
			() =>
				rowSpeakButtons(container).length === count &&
				rowSpeakButtons(container).every((b) => !b.hasAttribute("disabled")),
			`${count} enabled speak controls`,
		);
	};
	const one = await mountRowsRig({ account: "signed-in" }, 1, true);
	await settle(one.container, 1);
	const scopedOne = observerCount(one.client);

	const many = await mountRowsRig({ account: "signed-in" }, 24, true);
	await settle(many.container, 24);
	const scopedMany = observerCount(many.client);

	const bare = await mountRowsRig({ account: "signed-in" }, 24, false);
	await settle(bare.container, 24);
	const bareMany = observerCount(bare.client);

	t.diagnostic(
		`query observers: scoped N=1 -> ${scopedOne}, scoped N=24 -> ${scopedMany}, unscoped N=24 -> ${bareMany}`,
	);
	assert.ok(
		scopedOne > 0,
		`the scope's probe observes its reads (${scopedOne})`,
	);
	assert.equal(
		scopedMany,
		scopedOne,
		`24 scoped rows hold exactly the observers 1 scoped row holds (${scopedMany} vs ${scopedOne})`,
	);
	assert.ok(
		bareMany >= 24 * scopedOne,
		`negative control: 24 unscoped rows hold one set EACH (${bareMany} >= 24 x ${scopedOne})`,
	);
});

test("a credential change still reaches every scoped row, gate and reason", async () => {
	const { client, container } = await mountRowsRig(
		{ account: "signed-out" },
		6,
		true,
	);
	await until(
		() =>
			rowSpeakButtons(container).length === 6 &&
			rowSpeakButtons(container).every((b) => b.hasAttribute("disabled")),
		"six disabled controls while signed out",
	);
	/*
	 * The REASON is the gate's, read through the scope: the last row's tooltip
	 * carries the sign-in sentence, the one the per-row probe used to give it.
	 */
	await openTooltip(
		rowSpeakButtons(container)[5].parentElement,
		"Sign in to Radient in Settings to enable speaking aloud",
	);

	// The sign-in funnel's own event (see the flip case above): the account read is invalidated.
	bridge.account = "signed-in";
	await act(async () => {
		await client.invalidateQueries({ queryKey: radientUserKeys.all });
	});
	await until(
		() => rowSpeakButtons(container).every((b) => !b.hasAttribute("disabled")),
		"every scoped row's control to enable on the one probe's re-read",
	);

	// And back: the server going away re-states every row's reason as the offline one.
	healthFails = true;
	await act(async () => {
		await client.invalidateQueries({ queryKey: serverHealthQueryKey });
	});
	await until(
		() => rowSpeakButtons(container).every((b) => b.hasAttribute("disabled")),
		"every scoped row's control to disable when the server goes offline",
	);
	await openTooltip(
		rowSpeakButtons(container)[0].parentElement,
		"Speaking aloud is unavailable while Local Operator is offline",
	);
	healthFails = false;
});

test("a recovered Radient read re-asks and the control recovers (UX round 1, U1)", async () => {
	const { container } = await mountControlsRig({
		account: "upstream-failed",
		keys: [],
	});
	await until(
		() => globalThis.__speechProbe?.speechBlock === "could-not-check",
		"the outage to settle",
	);
	assert.equal(speechButton(container).hasAttribute("disabled"), true);

	/*
	 * Radient comes back. The app's recovery is the focus re-ask on the account
	 * read (`refetchOnWindowFocus`, and an errored read is stale), driven here
	 * through the real focus manager — the window becoming visible — rather
	 * than by writing the cache, because "does anything re-ask?" is the claim
	 * UX round 1 found unproven in simulation.
	 */
	bridge.account = "signed-in";
	const accountReadsBefore = bridge.radientCalls;
	const fileReadsBefore = bridge.credentialsCalls;
	Object.defineProperty(window.document, "visibilityState", {
		configurable: true,
		value: "visible",
	});
	try {
		await act(async () => {
			window.dispatchEvent(new window.Event("visibilitychange"));
		});
		await until(
			() => bridge.radientCalls > accountReadsBefore,
			"the focus re-ask of the account read",
		);
		await until(
			() => globalThis.__speechProbe?.canUseRadientSpeech === true,
			"the capability to recover",
		);
		await until(
			() => bridge.credentialsCalls > fileReadsBefore,
			"the file list to be re-asked once the session flipped",
		);
		/*
		 * The DOM is waited on, not asserted in the same tick: the probe's
		 * published reading and the control's own commit are two flushes apart
		 * under load (measured — the capability read true while the button still
		 * carried its disabled attribute).
		 */
		await until(
			() => !speechButton(container).hasAttribute("disabled"),
			"the control's own DOM to re-render enabled",
		);
		assert.equal(speechButton(container).hasAttribute("disabled"), false);
		await openTooltip(speechButton(container).parentElement, "Speak aloud");
	} finally {
		/* Back to the hidden document every other case assumes. */
		Object.defineProperty(window.document, "visibilityState", {
			configurable: true,
			value: "hidden",
		});
	}
});

/*
 * THE COPY TABLE, CALLED (design round 1, D1/D2/D5; UX round 1, U1/U2). The
 * module is bundled from `src/` and CALLED: the classification for every
 * account class the reading can produce, and the exact sentence each control
 * gets for each block. This is what replaces three inline ladders pinned by a
 * regex; the DOM cases above prove the surfaces WIRE to it.
 */
test("the shared copy table classifies every state and names every sentence", () => {
	assert.equal(
		radientSpeechBlock({
			serverOnline: false,
			accountRead: "ready",
			accountUnavailable: false,
			capabilitiesState: "answered",
		}),
		"offline",
		"a down server is stated first, whoever the reader is",
	);
	assert.equal(
		radientSpeechBlock({
			serverOnline: false,
			accountRead: "checking",
			accountUnavailable: false,
			capabilitiesState: "answered",
		}),
		"offline",
		"and it outranks an in-flight read, which cannot answer while the server holds it back",
	);
	assert.equal(
		radientSpeechBlock({
			serverOnline: true,
			accountRead: "checking",
			accountUnavailable: false,
			capabilitiesState: "answered",
		}),
		"checking",
		"an in-flight read is the check itself, never the offline sentence (U2)",
	);
	assert.equal(
		radientSpeechBlock({
			serverOnline: true,
			accountRead: "checking",
			accountUnavailable: true,
			capabilitiesState: "answered",
		}),
		"could-not-check",
		"kept as a totality case: on the older backend the class settles on `signed-out`, not `checking` (QA round 1), but either way the silence is not something to wait out",
	);
	/*
	 * THE OLDER BACKEND'S REAL SHAPE (QA round 1, Q1). The feature gate DISABLES
	 * the read, so React Query reports no data and no error and the class lands
	 * on "signed-out" with no answer behind it — which the first cut read as a
	 * sign-in. The unavailable reading is consulted ahead of the answer classes
	 * for exactly this arm, and this is the assertion that keeps it reachable.
	 */
	assert.equal(
		radientSpeechBlock({
			serverOnline: true,
			accountRead: "signed-out",
			accountUnavailable: true,
			capabilitiesState: "answered",
		}),
		"could-not-check",
		"a backend with no Radient feature never ANSWERED the read; its silence must not become the sign-in sentence (Q1)",
	);
	assert.equal(
		radientSpeechBlock({
			serverOnline: true,
			accountRead: "refused",
			accountUnavailable: true,
			capabilitiesState: "answered",
		}),
		"could-not-check",
		"and the unavailable reading outranks the answer classes: a backend that cannot serve Radient has no answer to give",
	);
	/*
	 * THE NEGOTIATION'S OWN SILENCE (design round 2, D6). Until the capabilities
	 * read answers, the account read is DISABLED — nothing has asked — and on a
	 * fresh process the class lands on `signed-out` with no answer behind it;
	 * `pending` is that cold-mount window, `error` is the negotiation itself
	 * failing. Neither may classify as an account answer.
	 */
	assert.equal(
		radientSpeechBlock({
			serverOnline: true,
			accountRead: "signed-out",
			accountUnavailable: false,
			capabilitiesState: "pending",
		}),
		"checking",
		"before the negotiation answers nothing has asked: the silence reads as the check itself, never a sign-in (D6)",
	);
	assert.equal(
		radientSpeechBlock({
			serverOnline: true,
			accountRead: "signed-out",
			accountUnavailable: false,
			capabilitiesState: "error",
		}),
		"could-not-check",
		"a negotiation that failed is a check that could not be made, not an account answer (D6)",
	);
	for (const answer of ["unavailable", "unknown"]) {
		assert.equal(
			radientSpeechBlock({
				serverOnline: true,
				accountRead: answer,
				accountUnavailable: false,
				capabilitiesState: "answered",
			}),
			"could-not-check",
			`${answer} is a failed check, not an account problem (D1: signing in cannot fix an outage)`,
		);
	}
	for (const answer of ["signed-out", "refused"]) {
		assert.equal(
			radientSpeechBlock({
				serverOnline: true,
				accountRead: answer,
				accountUnavailable: false,
				capabilitiesState: "answered",
			}),
			"sign-in",
			`${answer} is one of the two states the sign-in sentence is for`,
		);
	}
	assert.equal(
		radientSpeechBlock({
			serverOnline: true,
			accountRead: "ready",
			accountUnavailable: false,
			capabilitiesState: "answered",
		}),
		"could-not-check",
		"the enabled state's block is never rendered (a surface renders it only on the disabled arm); the ladder stays total",
	);

	assert.equal(
		speechUnavailableReason("recording", "checking"),
		"Checking your Radient sign-in…",
	);
	assert.equal(
		speechUnavailableReason("recording", "sign-in"),
		"Sign in to Radient in Settings to enable recording",
	);
	assert.equal(
		speechUnavailableReason("recording", "could-not-check"),
		"Your Radient sign-in could not be checked, so recording is unavailable for now",
	);
	assert.equal(
		speechUnavailableReason("recording", "offline"),
		"Recording is unavailable while Local Operator is offline",
	);
	assert.equal(
		speechUnavailableReason("speaking-aloud", "checking"),
		"Checking your Radient sign-in…",
	);
	assert.equal(
		speechUnavailableReason("speaking-aloud", "sign-in"),
		"Sign in to Radient in Settings to enable speaking aloud",
	);
	assert.equal(
		speechUnavailableReason("speaking-aloud", "could-not-check"),
		"Your Radient sign-in could not be checked, so speaking aloud is unavailable for now",
	);
	assert.equal(
		speechUnavailableReason("speaking-aloud", "offline"),
		"Speaking aloud is unavailable while Local Operator is offline",
	);
});

/*
 * THE SOURCE PINS. The surfaces a jsdom mount cannot reach honestly (a
 * selection toolbar needs a real Range; the canvas editor needs the canvas
 * context), plus the guards that no surface drifts back to the file-only gate
 * or to a copy ladder of its own: each enable flag must derive from the shared
 * capability, each disabled sentence from the shared table (design round 1,
 * D5), and each control must answer to its one name - recording / speaking
 * aloud (D2).
 *
 * THE SPEAK-AUDIO SURFACES READ THE CAPABILITY THROUGH THE SHARED CONTROL
 * (`speak-control.tsx`, the speak-aloud round): they no longer inline the
 * probe or the copy call at all, so pinning `canUseRadientSpeech` in THEIR
 * sources would pin the old duplication back - the pin follows the delegation
 * (`reads: "shared-control"`), and the shared control itself carries the
 * capability/table assertions that used to live on the call sites. The answer
 * action row joins the set by UX round 2's U6: it reached `main` after the
 * conversion and shipped outside every guard, which is what the pins are for -
 * on this branch it, too, delegates to the shared control.
 */
const SOURCES = {
	/*
	 * The composer's own file moved in #572's lift, and the probe it takes is the
	 * HOST's read (`recordingProbe`) — the pin follows the file (and
	 * `shared-composer.test.mjs` pins the chat that feeds it).
	 */
	"the composer mic": {
		path: "src/renderer/src/shared/components/composer/message-input.tsx",
		reads: "capability",
	},
	"the speak-aloud control": {
		path: "src/renderer/src/features/chat/components/message-item/message-controls.tsx",
		reads: "shared-control",
	},
	"the selection toolbar": {
		path: "src/renderer/src/shared/components/common/text-selection-controls.tsx",
		reads: "shared-control",
	},
	"the ask answer mic": {
		path: "src/renderer/src/features/chat/components/asks/ask-dictation.tsx",
		reads: "capability",
	},
	"the canvas editor mic": {
		path: "src/renderer/src/features/chat/components/canvas/inline-edit.tsx",
		reads: "capability",
	},
	"the shared speak control": {
		path: "src/renderer/src/shared/components/common/speak-control.tsx",
		reads: "capability",
	},
	/*
	 * The answer action row, added by UX round 2's U6: it landed from #695
	 * after the four were converted and shipped outside every guard, which is
	 * what the pins are for. On this branch it delegates to the shared control
	 * like the selection toolbar, so it pins as `shared-control`; the
	 * capability/table assertions sit on the control itself.
	 */
	"the answer action row": {
		path: "src/renderer/src/features/chat/canonical/message-actions-row.tsx",
		reads: "shared-control",
	},
};

/*
 * One top-level literal per pattern: `scripts/` is inside the script-lint gate
 * (`scripts/check-scripts-lint.mjs` runs biome over the files a change touches),
 * and biome's `useTopLevelRegex` refuses a literal it cannot see once.
 */
const CAPABILITY_FLAG = /canUseRadientSpeech/;
const FILE_ONLY_GATE =
	/= hasRadientApiKey && !isUnavailable|isRadientApiKeyConfigured && !isLoadingCredentials/;
const SHARED_COPY_CALL = /speechUnavailableReason\(/;
const SHARED_SPEAK_CONTROL = /@shared\/components\/common\/speak-control/;
const INLINED_SENTENCE =
	/unavailable while Local Operator is offline|in (?:the settings page|Settings) to enable/;
const DEPRECATED_CONTROL_NAMES = /Voice input|audio recording|text to speech/i;

test("every speech surface derives its gate from the shared capability", async () => {
	for (const [name, { path, reads }] of Object.entries(SOURCES)) {
		const source = await readFile(path, "utf8");
		if (reads === "shared-control") {
			assert.match(
				source,
				SHARED_SPEAK_CONTROL,
				`${name} must render through the shared speak control`,
			);
		} else {
			assert.match(
				source,
				CAPABILITY_FLAG,
				`${name} must read the shared session-first capability`,
			);
		}
		assert.doesNotMatch(
			source,
			FILE_ONLY_GATE,
			`${name} must not keep a file-only gate of its own`,
		);
	}
});

test("every speech surface states its reason from the one shared copy table", async () => {
	for (const [name, { path, reads }] of Object.entries(SOURCES)) {
		const source = await readFile(path, "utf8");
		if (reads === "capability") {
			assert.match(
				source,
				SHARED_COPY_CALL,
				`${name} must read its disabled sentence from @shared/lib/speech-gate (design round 1, D5)`,
			);
		}
		assert.doesNotMatch(
			source,
			INLINED_SENTENCE,
			`${name} must not carry a sentence of its own beside the shared table`,
		);
		assert.doesNotMatch(
			source,
			DEPRECATED_CONTROL_NAMES,
			`${name} must call its control by its one name — recording / speaking aloud (design round 1, D2)`,
		);
	}
});

test("teardown", async () => {
	for (const root of roots) {
		await act(async () => {
			root?.unmount();
		});
	}
	for (const client of clients) {
		client.clear();
	}
	for (const id of liveTimers) {
		clearTimeout(id);
		clearInterval(id);
	}
	dom.window.close();
});
