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
 * Real account authority, Team Bridge queries, provider session and polling.
 * Only the desktop preload is faked; analytics are disconnected.
 * jsdom has no layout; nothing here claims geometry (the Storybook frames do).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, test } from "node:test";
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
after(() => dom.window.close());
const require = createRequire(import.meta.url);

const EXTERNAL = /^(react|react-dom|@tanstack\/react-query)(\/.*)?$/;
const ANY_PATH = /.*/;
const OFFER_SENTENCE =
	/Sign in once more to send and receive credentials with your team on this computer\./;
// Guard stays an explicit opt-in: this band must never name it.
const GUARD_WORD = /guard/i;
const NOT_CLEARED_SENTENCE = /still not set up on this computer/;
const PRODUCT_EVENTS = /\/product-events$/;
const bundled = await build({
	stdin: {
		contents: `
			export {QueryClient, QueryClientProvider} from "@tanstack/react-query";
			export {useTeamBridgeStatus} from "./src/renderer/src/features/team-bridge/use-team-bridge";
			export {useTeamBridgeAccount} from "./src/renderer/src/features/team-bridge/team-bridge-owner";
			export {useRadientLoginVerdict} from "./src/renderer/src/shared/hooks/use-radient-session-issue";
			export {commissionAccountRead} from "./src/renderer/src/shared/hooks/use-radient-user-query";
			export {ProviderDetail} from "./src/renderer/src/features/providers/provider-detail";
			export {agentMessagesModel} from "./src/renderer/src/features/agent-messages/use-agent-messages";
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
	define: { "import.meta.env": "{}" },
	loader: { ".css": "empty" },
	alias: {
		"@shared": resolve("src/renderer/src/shared"),
		"@features": resolve("src/renderer/src/features"),
	},
	plugins: [
		{
			name: "isolated-dependencies",
			setup(builder) {
				builder.onResolve({ filter: PRODUCT_EVENTS }, () => ({
					path: "product-events",
					namespace: "stub",
				}));
				builder.onLoad({ filter: ANY_PATH, namespace: "stub" }, () => ({
					contents: "export const trackProductEvent = () => {};",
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
	useTeamBridgeStatus,
	useTeamBridgeAccount,
	useRadientLoginVerdict,
	commissionAccountRead,
	ProviderDetail,
	agentMessagesModel,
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
	const attempt = { attemptedHere: true, checking: false };
	assert.deepEqual(
		transferSigninView({
			required: false,
			flow: flowState("active", { operation: op("a", "waiting") }),
			...attempt,
		}),
		{ kind: "hidden" },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: INITIAL_SIGN_IN_STATE,
			attemptedHere: false,
			checking: false,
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
			attemptedHere: false,
			checking: false,
		}),
		{ kind: "signing_in", openFailed: true },
	);
	// A settled state this banner did not start is not its to explain.
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", { operation: op("old", "succeeded") }),
			attemptedHere: false,
			checking: false,
		}),
		{ kind: "idle", failure: null, notCleared: false },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", { operation: op("a", "succeeded") }),
			attemptedHere: true,
			checking: true,
		}),
		{ kind: "finishing" },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", { operation: op("a", "succeeded") }),
			...attempt,
		}),
		{ kind: "idle", failure: null, notCleared: true },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", {
				operation: op("a", "expired", { message: "Sign-in expired." }),
			}),
			...attempt,
		}),
		{ kind: "idle", failure: "Sign-in expired.", notCleared: false },
	);
	assert.deepEqual(
		transferSigninView({
			required: true,
			flow: flowState("settled", { error: "A sign-in is already active." }),
			...attempt,
		}),
		{
			kind: "idle",
			failure: "A sign-in is already active.",
			notCleared: false,
		},
	);
});

/* --------------------------------------------------------------- component */

const radientProvider = JSON.parse(
	readFileSync("scripts/fixtures/auth-providers-first-run.json", "utf8"),
).providers.find((row) => row.id === "radient");

// Hold the first real poll, account resolution and status reply independently.
// The assertions can see each transition without waiting on a polling interval.
function fakeDesktop(answers, openFailed) {
	const calls = {
		start: [],
		open: [],
		cancel: [],
		owners: [],
		accounts: 0,
		verdicts: 0,
		settings: 0,
	};
	const auth = Promise.withResolvers();
	const account = Promise.withResolvers();
	const status = Promise.withResolvers();
	let owner = "account-a";
	const ok = (result) => ({ status: 200, body: { result } });
	window.api = {
		desktop: {
			async request(request) {
				switch (request.op) {
					case "capabilities":
						return ok({
							desktop_available: true,
							features: {
								radient: 1,
								team_bridge: 9,
								agent_messages: 9,
								tunnel: 1,
								auth: 1,
							},
						});
					case "radient.request":
						if (++calls.accounts === 2) owner = await account.promise;
						return ok({
							data: {
								msg: "ok",
								result: { account: { id: owner, name: "Member" } },
							},
						});
					case "accounts.list":
						calls.verdicts++;
						return ok({ accounts: [], radient_login: { state: "ok" } });
					case "team_bridge.status": {
						const index = calls.owners.length;
						calls.owners.push(owner);
						if (index === 1) await status.promise;
						return ok({
							...answers[Math.min(index, answers.length - 1)],
							account_id: owner,
						});
					}
					case "agent_messages.status":
						calls.settings++;
						return ok(answers[0]);
					case "auth.start":
						calls.start.push(request.provider);
						return ok(op("op-1", "waiting"));
					case "auth.status":
						return ok(await auth.promise);
					case "auth.cancel":
						calls.cancel.push(request.id);
						return ok({});
					default:
						throw new Error(`Unexpected desktop request: ${request.op}`);
				}
			},
			async openAuthorization(id, reopen) {
				calls.open.push([id, reopen]);
				if (openFailed && !reopen) throw new Error("Browser unavailable");
			},
		},
	};
	return {
		calls,
		account,
		status,
		finish: (state, extra) => auth.resolve(op("op-1", state, extra)),
	};
}

const settle = () => act(() => new Promise((done) => setTimeout(done, 5)));
async function until(predicate, what) {
	for (let i = 0; i < 150; i++) {
		if (predicate()) return;
		await settle();
	}
	assert.fail(`Missing ${what}`);
}

async function mount(t, { answers, openFailed = false }) {
	resetSignInSessions();
	resetSignInRegistry();
	const transport = fakeDesktop(answers, openFailed);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { gcTime: 0 } },
	});
	// Mirror the page: not just the band but its whole parent remounts on
	// authority changes. No fixed account key or stubbed account read.
	const OwnedPage = () => {
		const status = useTeamBridgeStatus();
		return React.createElement(TeamBridgeTransferSigninBanner, {
			status: status.data,
		});
	};
	const Host = () => {
		const authority = useTeamBridgeAccount();
		useRadientLoginVerdict();
		return React.createElement(OwnedPage, { key: authority.token });
	};
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		resetSignInSessions();
		// Release the transport's real IPC deadlines even if an assertion failed.
		transport.finish("cancelled");
		transport.account.resolve("account-a");
		transport.status.resolve();
		agentMessagesModel.setAccount(null);
		window.api = undefined;
	});
	const render = (settings) =>
		act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(Host),
					settings &&
						React.createElement(ProviderDetail, { provider: radientProvider }),
				),
			);
		});
	await render(false);
	await until(
		() => client.getQueryData(teamBridgeKeys.statusFor("account-a")),
		"initial status",
	);
	await settle();
	return {
		container,
		client,
		transport,
		settings: () => render(true),
		reads: () => transport.calls.owners.length,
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

async function finishAndRecheck(page, accountId = "account-a") {
	const { calls, account, status } = page.transport;
	await act(async () => page.transport.finish("succeeded"));
	assert.equal(calls.accounts, 2, "a new account read was commissioned");
	assert.equal(
		page.band(),
		null,
		"no old account's CTA during a pending transition",
	);
	assert.equal(page.reads(), 1, "no read under unresolved authority");
	await act(async () => account.resolve(accountId));
	await until(() => page.reads() === 2, "immediate status re-read");
	if (accountId === "account-a") {
		await until(
			() => page.band()?.dataset.teamBridgeTransferSignin === "finishing",
			"finishing on the remounted page",
		);
		assertProgress(page);
		await act(async () => page.action("sign_in").click());
		assert.deepEqual(
			calls.start,
			["radient"],
			"no second sign-in while finishing",
		);
	} else {
		assert.equal(
			page.band(),
			null,
			"no old account's receipt under a new owner",
		);
	}
	await act(async () => status.resolve());
	await settle();
	assert.deepEqual(calls.owners, ["account-a", accountId]);
}

function assertProgress(page) {
	const button = page.action("sign_in");
	assert.equal(button.getAttribute("aria-disabled"), "true");
	assert.ok(button.classList.contains("aria-disabled:text-ink-muted"));
	assert.ok(button.classList.contains("aria-disabled:bg-sunken"));
	assert.ok(!button.classList.contains("bg-accent"));
	assert.ok(
		page
			.band()
			.querySelector("[data-alert-mark]")
			.parentElement.classList.contains("items-start"),
	);
}

test("banner: Sign in starts the radient sign-in, then the status re-read hides the band", async (t) => {
	const page = await mount(t, {
		answers: [
			statusWith({ state: "signin_required" }),
			statusWith({ state: "ready" }),
		],
	});
	assert.equal(page.reads(), 1);
	agentMessagesModel.setAccount("account-a");
	await agentMessagesModel.check("surface_open", true);
	const primary = page.action("sign_in");
	primary.focus();
	await act(async () => {
		primary.click();
		primary.click();
	});
	assert.equal(document.activeElement, primary);
	await page.settle();
	assert.deepEqual(page.transport.calls.start, ["radient"]);
	assert.deepEqual(page.transport.calls.open, [["op-1", false]]);
	assert.equal(
		page.band().getAttribute("data-team-bridge-transfer-signin"),
		"signing_in",
	);
	assertProgress(page);
	assert.ok(
		page.action("cancel"),
		"cancel offered while the browser step runs",
	);
	assert.equal(page.detail(), "Finish signing in in your browser.");
	// A second press while running starts nothing.
	await act(async () => page.action("sign_in").click());
	assert.deepEqual(page.transport.calls.start, ["radient"]);

	await finishAndRecheck(page);
	assert.equal(page.band(), null, "band gone once the runtime says ready");
	assert.equal(page.transport.calls.verdicts, 2, "verdict re-read");
	await agentMessagesModel.check("surface_open");
	assert.equal(
		page.transport.calls.settings,
		2,
		"the Settings cache was invalidated",
	);
});

test("banner: an identical no-key status still completes the attempt", async (t) => {
	const page = await mount(t, {
		answers: [statusWith({ state: "signin_required" })],
	});
	await act(async () => page.action("sign_in").click());
	await finishAndRecheck(page);
	assert.match(page.detail(), NOT_CLEARED_SENTENCE);
	assert.equal(page.action("sign_in").getAttribute("aria-disabled"), null);
	// The same operation must not supply a receipt after another write.
	await act(async () => commissionAccountRead(page.client));
	await until(() => page.reads() === 3 && page.action("sign_in"), "next epoch");
	assert.equal(page.detail(), "");
});

test("banner: Settings taking over a running flow preserves the banner's receipt", async (t) => {
	const page = await mount(t, {
		answers: [statusWith({ state: "signin_required" })],
	});
	await act(async () => page.action("sign_in").click());
	await page.settings();
	await finishAndRecheck(page);
	assert.match(page.detail(), NOT_CLEARED_SENTENCE);
});

test("banner: a different account does not inherit the attempt", async (t) => {
	const page = await mount(t, {
		answers: [statusWith({ state: "signin_required" })],
	});
	await act(async () => page.action("sign_in").click());
	await finishAndRecheck(page, "account-b");
	await until(() => page.action("sign_in"), "new owner's offer");
	assert.equal(page.detail(), "");
	assert.equal(page.action("sign_in").getAttribute("aria-disabled"), null);
});

for (const state of ["ready", "signin_required"]) {
	test(`banner: Settings attaches last and completes sign-in (${state})`, async (t) => {
		const page = await mount(t, {
			answers: [
				statusWith({ state: "signin_required" }),
				statusWith({ state }),
			],
		});
		await page.settings();
		const start = [...page.container.querySelectorAll("button")].find(
			(button) => button.textContent.includes("Continue in browser"),
		);
		assert.ok(start, "real Radient provider action");
		await act(async () => start.click());
		assertProgress(page);
		await finishAndRecheck(page);
		if (state === "ready") assert.equal(page.band(), null);
		else {
			assert.equal(page.detail(), "", "no receipt for a Settings attempt");
			assert.equal(page.action("sign_in").getAttribute("aria-disabled"), null);
		}
	});
}

test("banner: browser failure promotes reopen without restarting the flow", async (t) => {
	const page = await mount(t, {
		answers: [statusWith({ state: "signin_required" })],
		openFailed: true,
	});
	await act(async () => page.action("sign_in").click());
	assertProgress(page);
	assert.ok(page.action("reopen").classList.contains("bg-accent"));
	assert.equal(page.band().querySelectorAll("button.bg-accent").length, 1);
	assert.ok(page.action("cancel"));
	await act(async () => page.action("reopen").click());
	assert.equal(page.action("reopen"), null);
	assert.deepEqual(page.transport.calls.open, [
		["op-1", false],
		["op-1", true],
	]);
	assert.deepEqual(page.transport.calls.start, ["radient"]);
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
	await act(async () => page.transport.finish("succeeded"));
	assert.equal(page.reads(), 1, "late success after cancellation is inert");
	assert.equal(page.transport.calls.accounts, 1);
	assert.equal(
		page.band().getAttribute("data-team-bridge-transfer-signin"),
		"idle",
	);
	assert.equal(page.detail(), "");
});
