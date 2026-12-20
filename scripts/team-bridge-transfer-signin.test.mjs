/**
 * The Team Bridge credential-transfer sign-in banner.
 *
 * A computer gets its transfer key only from a fresh Radient browser sign-in,
 * so a member who signed in before transfers went live has none; the runtime
 * says so on the status read (`transfer.state === "signin_required"`) and this
 * banner offers that one sign-in.
 *
 * What is pinned, and why each claim is an absence as much as a presence:
 * - the contract: an absent, unknown or malformed `transfer` block is ABSENT,
 *   never a failed status read (that read gates every Team Bridge surface);
 * - the banner draws ONLY for `signin_required`; absent, `ready` and
 *   `unavailable` draw nothing, and so does a non-ready status;
 * - the button starts the `radient` sign-in through the shared session;
 * - a successful sign-in re-reads the status, and the band goes away on the
 *   runtime's word; a re-read that still says `signin_required` says so;
 * - no dismiss control, and no Guard copy in any state.
 *
 * Real components over a fake sign-in transport and a real React Query cache.
 * jsdom has no layout; nothing here claims geometry (the Storybook frames do).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		/* jsdom context-bound accessors */
	}
}
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const require = createRequire(import.meta.url);

const EXTERNAL = /^(react|react-dom|@tanstack\/react-query)(\/.*)?$/;
const ANY_PATH = /.*/;
const OFFER_SENTENCE =
	/Sign in once more to send and receive credentials with your team on this computer\./;
// Guard stays an explicit opt-in: this band must never name it.
const GUARD_WORD = /guard/i;
const NOT_CLEARED_SENTENCE = /still not set up on this computer/;
/*
 * The app-shell modules the banner calls after a sign-in are replaced by
 * recorders: what is under test is THAT the banner asks for those re-reads, not
 * the account/verdict machinery they drive (pinned by their own suites).
 */
const STUBS = {
	"use-agent-messages":
		"export const agentMessagesModel = { invalidateStatus: () => { window.__calls.push('agent-messages-status'); } };",
	"use-radient-session-issue":
		"export const rereadVerdictAfterSignIn = async () => { window.__calls.push('verdict'); };",
	"use-radient-user-query":
		"export const commissionAccountRead = async () => { window.__calls.push('account'); };",
	"product-events": "export const trackProductEvent = () => {};",
	"desktop-hooks":
		'export const desktopKeys = { providers: ["desktop","auth","providers"], catalogue: ["desktop","catalogue"] };',
};
const bundled = await build({
	stdin: {
		contents: `
			export {QueryClient, QueryClientProvider, useQuery} from "@tanstack/react-query";
			export {TeamBridgeTransferSigninBanner} from "./src/renderer/src/features/team-bridge/vault/transfer-signin-banner";
			export {transferSigninView} from "./src/renderer/src/features/team-bridge/vault/transfer-signin-model";
			export {resetSignInSessions} from "./src/renderer/src/features/providers/sign-in-sessions";
			export {resetSignInRegistry, INITIAL_SIGN_IN_STATE} from "./src/renderer/src/features/providers/sign-in-flow";
			export {teamBridgeKeys} from "./src/renderer/src/features/team-bridge/team-bridge-keys";
			export {agentMessagesStatusSchema, agentMessagesTransferSigninRequired} from "./src/shared/agent-messages-contract";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	jsx: "automatic",
	mainFields: ["module", "main"],
	alias: {
		"@shared": resolve("src/renderer/src/shared"),
		"@features": resolve("src/renderer/src/features"),
	},
	plugins: [
		{
			name: "isolated-dependencies",
			setup(builder) {
				const names = Object.keys(STUBS).join("|");
				builder.onResolve({ filter: new RegExp(`/(${names})$`) }, (args) => ({
					path: args.path.split("/").pop(),
					namespace: "stub",
				}));
				builder.onLoad({ filter: ANY_PATH, namespace: "stub" }, (args) => ({
					contents: STUBS[args.path],
					loader: "js",
				}));
				builder.onResolve({ filter: EXTERNAL }, (args) => ({
					path: pathToFileURL(require.resolve(args.path)).href,
					external: true,
				}));
			},
		},
	],
});
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(`${bundled.outputFiles[0].text}\n//# sourceURL=team-bridge-transfer-signin-fixture.mjs`).toString("base64")}`
);
const {
	QueryClient,
	QueryClientProvider,
	useQuery,
	TeamBridgeTransferSigninBanner,
	transferSigninView,
	resetSignInSessions,
	resetSignInRegistry,
	INITIAL_SIGN_IN_STATE,
	teamBridgeKeys,
	agentMessagesStatusSchema,
	agentMessagesTransferSigninRequired,
} = mod;

const baseStatus = JSON.parse(
	readFileSync("scripts/fixtures/agent-messages-status.json", "utf8"),
);
const statusWith = (transfer, extra = {}) =>
	agentMessagesStatusSchema.parse({
		...structuredClone(baseStatus),
		...extra,
		...(transfer === undefined ? {} : { transfer }),
	});

/* ---------------------------------------------------------------- contract */

test("contract: transfer parses its three states and degrades anything else to absent", () => {
	assert.equal(statusWith(undefined).transfer, undefined);
	for (const state of ["ready", "signin_required", "unavailable"]) {
		assert.equal(statusWith({ state }).transfer?.state, state);
	}
	// Unknown states, wrong types and junk never fail the status read.
	for (const junk of [{ state: "enrolled" }, { state: 3 }, "ready", null, {}]) {
		const parsed = statusWith(junk);
		assert.equal(parsed.transfer, undefined, JSON.stringify(junk));
		assert.equal(parsed.state, "ready");
	}
});

test("contract: only an explicit signin_required on a ready status asks for the sign-in", () => {
	assert.equal(
		agentMessagesTransferSigninRequired(
			statusWith({ state: "signin_required" }),
		),
		true,
	);
	for (const transfer of [
		undefined,
		{ state: "ready" },
		{ state: "unavailable" },
		{ state: "bogus" },
	]) {
		assert.equal(
			agentMessagesTransferSigninRequired(statusWith(transfer)),
			false,
			JSON.stringify(transfer),
		);
	}
	assert.equal(
		agentMessagesTransferSigninRequired(
			statusWith({ state: "signin_required" }, { state: "signed_out" }),
		),
		false,
	);
	assert.equal(agentMessagesTransferSigninRequired(undefined), false);
	assert.equal(agentMessagesTransferSigninRequired(null), false);
});

/* ------------------------------------------------------------------- model */

const op = (id, state, extra = {}) => ({
	id,
	provider: "radient",
	state,
	message: "",
	auth_url: "https://example.invalid/authorize",
	instructions: null,
	input_required: false,
	prompt_id: null,
	expires_in: 300,
	...extra,
});
const flowState = (phase, extra = {}) => ({
	...INITIAL_SIGN_IN_STATE,
	phase,
	...extra,
});

test("model: every reading of the flow", () => {
	const attempt = { checkedOperation: null };
	assert.deepEqual(
		transferSigninView({
			required: false,
			flow: flowState("active", { operation: op("a", "waiting") }),
			attempt,
		}),
		{ kind: "hidden" },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: INITIAL_SIGN_IN_STATE,
			attempt: null,
		}),
		{ kind: "idle", failure: null, notCleared: false },
	);
	// A running Radient flow from ANY surface reads as signing in.
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("active", {
				operation: op("a", "waiting"),
				openFailed: true,
			}),
			attempt: null,
		}),
		{ kind: "signing_in", openFailed: true },
	);
	// A settled state this banner did not start is not its to explain.
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", { operation: op("old", "succeeded") }),
			attempt: null,
		}),
		{ kind: "idle", failure: null, notCleared: false },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", { operation: op("a", "succeeded") }),
			attempt: { checkedOperation: null },
		}),
		{ kind: "finishing" },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", { operation: op("a", "succeeded") }),
			attempt: { checkedOperation: "a" },
		}),
		{ kind: "idle", failure: null, notCleared: true },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", {
				operation: op("a", "expired", { message: "Sign-in expired." }),
			}),
			attempt,
		}),
		{ kind: "idle", failure: "Sign-in expired.", notCleared: false },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", { error: "A sign-in is already active." }),
			attempt,
		}),
		{
			kind: "idle",
			failure: "A sign-in is already active.",
			notCleared: false,
		},
	);
});

/* --------------------------------------------------------------- component */

/** A scripted sign-in transport: the test decides when the browser finishes. */
function fakeTransport() {
	const calls = { start: [], open: [], cancel: [] };
	let push = null;
	return {
		calls,
		deps: () => ({
			start: async (provider) => {
				calls.start.push(provider);
				return op("op-1", "waiting");
			},
			read: async (id) => op(id, "waiting"),
			cancel: async (id) => {
				calls.cancel.push(id);
			},
			open: async (id, reopen) => {
				calls.open.push([id, reopen]);
			},
			poll: (_id, onUpdate) => {
				push = onUpdate;
				return () => {
					push = null;
				};
			},
		}),
		finish: (state, extra) => push?.(op("op-1", state, extra)),
	};
}

/*
 * React Query delivers results through its notify scheduler, a `setTimeout(0)`,
 * so a microtask-only `act` returns before the status lands. One short
 * macrotask inside `act` flushes the fetch, the notify and the effects after.
 */
const settle = () => act(() => new Promise((done) => setTimeout(done, 5)));

async function mount(t, { answers }) {
	resetSignInSessions();
	resetSignInRegistry();
	window.__calls = [];
	const transport = fakeTransport();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let reads = 0;
	const Host = () => {
		const status = useQuery({
			queryKey: teamBridgeKeys.statusFor("account-a"),
			queryFn: async () => answers[Math.min(reads++, answers.length - 1)],
		});
		return React.createElement(TeamBridgeTransferSigninBanner, {
			status: status.data,
			deps: transport.deps,
		});
	};
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		resetSignInSessions();
	});
	await act(async () =>
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(Host),
			),
		),
	);
	await settle();
	return {
		container,
		transport,
		reads: () => reads,
		band: () => container.querySelector("[data-team-bridge-transfer-signin]"),
		action: (name) =>
			container.querySelector(
				`[data-team-bridge-transfer-signin-action="${name}"]`,
			),
		detail: () =>
			container.querySelector("[data-team-bridge-transfer-signin-detail]")
				?.textContent ?? "",
		settle,
	};
}

for (const [label, transfer] of [
	["absent (older runtime)", undefined],
	["ready", { state: "ready" }],
	["unavailable", { state: "unavailable" }],
	["unknown state", { state: "bogus" }],
]) {
	test(`banner: ${label} renders nothing`, async (t) => {
		const page = await mount(t, { answers: [statusWith(transfer)] });
		assert.equal(page.band(), null);
		assert.equal(page.container.textContent, "");
		assert.deepEqual(page.transport.calls.start, []);
	});
}

test("banner: signin_required draws the band with Sign in and no dismiss or Guard", async (t) => {
	const page = await mount(t, {
		answers: [statusWith({ state: "signin_required" })],
	});
	const band = page.band();
	assert.ok(band, "band drawn");
	assert.equal(band.getAttribute("data-team-bridge-transfer-signin"), "idle");
	assert.match(band.textContent, OFFER_SENTENCE);
	const buttons = [...band.querySelectorAll("button")];
	assert.deepEqual(
		buttons.map((b) =>
			b.getAttribute("data-team-bridge-transfer-signin-action"),
		),
		["sign_in"],
	);
	assert.equal(page.action("sign_in").textContent.includes("Sign in"), true);
	assert.equal(band.querySelector("[aria-label*='ismiss' i]"), null);
	assert.doesNotMatch(band.textContent, GUARD_WORD);
	assert.equal(
		band.querySelector("section")?.getAttribute("aria-label"),
		"Credential transfers",
	);
});

test("banner: Sign in starts the radient sign-in, then the status re-read hides the band", async (t) => {
	const page = await mount(t, {
		answers: [
			statusWith({ state: "signin_required" }),
			statusWith({ state: "ready" }),
		],
	});
	assert.equal(page.reads(), 1);
	await act(async () => page.action("sign_in").click());
	await page.settle();
	assert.deepEqual(page.transport.calls.start, ["radient"]);
	assert.deepEqual(page.transport.calls.open, [["op-1", false]]);
	assert.equal(
		page.band().getAttribute("data-team-bridge-transfer-signin"),
		"signing_in",
	);
	assert.equal(page.action("sign_in").getAttribute("aria-disabled"), "true");
	assert.ok(
		page.action("cancel"),
		"cancel offered while the browser step runs",
	);
	assert.equal(page.detail(), "Finish signing in in your browser.");
	// A second press while running starts nothing.
	await act(async () => page.action("sign_in").click());
	assert.deepEqual(page.transport.calls.start, ["radient"]);

	await act(async () => page.transport.finish("succeeded"));
	await page.settle();
	await page.settle();
	assert.equal(page.reads(), 2, "status re-read after the sign-in");
	assert.equal(page.band(), null, "band gone once the runtime says ready");
	for (const call of ["account", "verdict", "agent-messages-status"]) {
		assert.ok(window.__calls.includes(call), `${call} refreshed`);
	}
});

test("banner: a sign-in after which the runtime still has no key says so", async (t) => {
	const page = await mount(t, {
		answers: [statusWith({ state: "signin_required" })],
	});
	await act(async () => page.action("sign_in").click());
	await page.settle();
	await act(async () => page.transport.finish("succeeded"));
	await page.settle();
	await page.settle();
	assert.equal(page.reads(), 2);
	assert.equal(
		page.band().getAttribute("data-team-bridge-transfer-signin"),
		"idle",
	);
	assert.match(page.detail(), NOT_CLEARED_SENTENCE);
	assert.equal(page.action("sign_in").getAttribute("aria-disabled"), null);
});

test("banner: a failed sign-in shows the backend's sentence and offers Sign in again", async (t) => {
	const page = await mount(t, {
		answers: [statusWith({ state: "signin_required" })],
	});
	await act(async () => page.action("sign_in").click());
	await page.settle();
	await act(async () =>
		page.transport.finish("failed", { message: "Sign-in failed: denied." }),
	);
	await page.settle();
	assert.equal(page.reads(), 1, "a failure re-reads nothing");
	assert.equal(page.detail(), "Sign-in failed: denied.");
	assert.equal(page.action("sign_in").getAttribute("aria-disabled"), null);
});

test("banner: Cancel ends the running sign-in and returns to the offer", async (t) => {
	const page = await mount(t, {
		answers: [statusWith({ state: "signin_required" })],
	});
	await act(async () => page.action("sign_in").click());
	await page.settle();
	await act(async () => page.action("cancel").click());
	await page.settle();
	assert.deepEqual(page.transport.calls.cancel, ["op-1"]);
	assert.equal(
		page.band().getAttribute("data-team-bridge-transfer-signin"),
		"idle",
	);
	assert.equal(page.detail(), "");
});
