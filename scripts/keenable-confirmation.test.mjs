/*
 * Turning Keenable web search on from Settings asks first, and only an explicit
 * Confirm completes the write.
 *
 * The backend refuses a settings edit or reset that would FIRST activate Keenable
 * with a 409 carrying the notice, an opaque confirmation token for exactly that
 * operation, value and state, and the confirm card's own localized copy. These
 * cases pin the Desktop half, in three layers that each fail on a different
 * regression:
 *
 *  1. the wire: the token is accepted by the request schema and reaches the
 *     backend as `keenable_confirmation` on PATCH and on reset, and a plain
 *     request is byte-for-byte what it was;
 *  2. the decision (`writeWithKeenableConfirmation`): Cancel sends nothing,
 *     Confirm resends the SAME request with the token, a stale answer asks again
 *     instead of saving, and an unrelated failure is not swallowed;
 *  3. the shipped Settings page: the card renders the backend's words, and the
 *     page's own Save and Use default drive layers 1 and 2 end to end.
 *
 * Layer 3 renders the shipped component against a fake bridge (the same esbuild
 * and jsdom harness `backend-settings-collapse.test.mjs` uses). The backend's
 * own binding of the token to the operation, the value and the state is tested in
 * the backend repository; here the fake bridge only answers 409 when no token is
 * attached, which is the contract this client relies on.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const bootstrapDOM = new JSDOM("<!doctype html><html><body></body></html>", {
	pretendToBeVisual: true,
});
// Radix references jsdom's element constructors as bare globals.
for (const key of Object.getOwnPropertyNames(bootstrapDOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = bootstrapDOM.window[key];
	} catch {
		// A few jsdom accessors refuse to be read out of context.
	}
}
// Node owns a global `CustomEvent`/`Event`, which jsdom's `dispatchEvent` rejects;
// Radix's dismissable layer dispatches with the bare names.
globalThis.CustomEvent = bootstrapDOM.window.CustomEvent;
globalThis.Event = bootstrapDOM.window.Event;
globalThis.window = bootstrapDOM.window;
globalThis.document = bootstrapDOM.window.document;
const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.CSS = { escape: (value) => String(value) };
bootstrapDOM.window.Element.prototype.scrollIntoView = () => {};
// Radix's dialog measures with these; jsdom has no layout engine.
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrapDOM.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
	globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

/** What the page sent through the bridge, and what the fake backend answers. */
const bridge = { sent: [], respond: async () => ({ status: 200, body: {} }) };
globalThis.window.api = {
	desktop: {
		request: async (request) => {
			bridge.sent.push(request);
			return bridge.respond(request);
		},
	},
};

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
			export { backendSettingsKeys, BackendSettingsSection } from "./src/renderer/src/features/settings/components/backend-settings-section";
			export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export {
				KEENABLE_CONFIRMATION_CODE,
				keenableConfirmationFromError,
				withKeenableConfirmation,
				writeWithKeenableConfirmation,
			} from "./src/renderer/src/features/settings/keenable-confirmation";
			export { desktopEndpoint, desktopRequestSchema } from "./src/shared/desktop-contract";
			export { createElement };
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	// React stays external so the bundle shares ONE copy with `act`.
	external: [
		"react",
		"react-dom",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	packages: "external",
	loader: { ".css": "empty" },
	jsx: "automatic",
	write: false,
});
const bundlePath = new URL(
	"./_keenable-confirmation.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));

const {
	QueryClient,
	QueryClientProvider,
	createElement,
	backendSettingsKeys,
	desktopKeys,
	BackendSettingsSection,
	DesktopControlError,
	KEENABLE_CONFIRMATION_CODE,
	keenableConfirmationFromError,
	withKeenableConfirmation,
	writeWithKeenableConfirmation,
	desktopEndpoint,
	desktopRequestSchema,
} = await import(bundlePath.href);

const TEST_TIMEOUT_MS = 30_000;
const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const FRESH = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

const dialogCopy = {
	title: "Turn on Keenable web search?",
	confirm_label: "Turn on",
	cancel_label: "Keep it off",
	cancelled: "Cancelled. No settings were changed.",
};

/** The 409 the backend sends, as the bridge delivers it. */
const gate = (token = TOKEN, extra = {}) => ({
	status: 409,
	body: {
		detail: {
			code: KEENABLE_CONFIRMATION_CODE,
			params: {},
			text: "THE FULL NOTICE\nsecond line",
			confirmation: token,
			stale: false,
			dialog: dialogCopy,
			...extra,
		},
	},
});

const controlError = (status, detail) =>
	new DesktopControlError(
		status,
		"refused",
		undefined,
		detail?.code,
		undefined,
		detail,
	);

const gateError = (token = TOKEN, extra = {}) =>
	controlError(409, gate(token, extra).body.detail);

/* ---------------------------------------------------------------- the wire */

test("the token is optional, bounded, and goes out as keenable_confirmation", () => {
	const edit = {
		op: "settings.edit",
		key: "web_search.providers",
		value: ["keenable"],
	};
	const reset = { op: "settings.reset", key: "web_search.providers" };

	// Unconfirmed: exactly the request this client always sent.
	assert.deepEqual(desktopEndpoint(reset), {
		path: "/v1/settings/web_search.providers/reset",
		method: "POST",
	});
	assert.equal(
		JSON.stringify(desktopEndpoint(edit).body),
		JSON.stringify({ value: ["keenable"] }),
		"no token key on an ordinary edit",
	);

	const confirmedEdit = withKeenableConfirmation(edit, TOKEN);
	const confirmedReset = withKeenableConfirmation(reset, TOKEN);
	assert.ok(desktopRequestSchema.safeParse(confirmedEdit).success);
	assert.ok(desktopRequestSchema.safeParse(confirmedReset).success);
	assert.deepEqual(
		JSON.parse(JSON.stringify(desktopEndpoint(confirmedEdit).body)),
		{
			value: ["keenable"],
			keenable_confirmation: TOKEN,
		},
	);
	assert.deepEqual(desktopEndpoint(confirmedReset).body, {
		keenable_confirmation: TOKEN,
	});

	for (const bad of ["", "short", `${TOKEN} `, "a".repeat(257), 7]) {
		assert.equal(
			desktopRequestSchema.safeParse({ ...edit, keenableConfirmation: bad })
				.success,
			false,
			`${JSON.stringify(bad)} is not a token`,
		);
	}
	// The token belongs to settings writes only; no other op grows a field.
	assert.deepEqual(withKeenableConfirmation({ op: "settings.list" }, TOKEN), {
		op: "settings.list",
	});
});

/* ------------------------------------------------------ reading the refusal */

test("only a complete Keenable 409 is a prompt", () => {
	const prompt = keenableConfirmationFromError(gateError());
	assert.deepEqual(prompt, {
		notice: "THE FULL NOTICE\nsecond line",
		confirmation: TOKEN,
		stale: false,
		title: dialogCopy.title,
		confirmLabel: dialogCopy.confirm_label,
		cancelLabel: dialogCopy.cancel_label,
		cancelled: dialogCopy.cancelled,
	});
	assert.equal(
		keenableConfirmationFromError(gateError(TOKEN, { stale: true })).stale,
		true,
	);

	const complete = gate().body.detail;
	const without = (key) => {
		const copy = { ...complete };
		delete copy[key];
		return copy;
	};
	for (const broken of [
		without("text"),
		without("confirmation"),
		without("dialog"),
		{ ...complete, text: "  " },
		{ ...complete, dialog: { ...dialogCopy, cancelled: "" } },
		{ ...complete, dialog: { ...dialogCopy, confirm_label: undefined } },
		{ ...complete, dialog: [] },
	]) {
		assert.equal(
			keenableConfirmationFromError(controlError(409, broken)),
			null,
			"a card that cannot show what is being agreed to is not a prompt",
		);
	}
	assert.equal(
		keenableConfirmationFromError(controlError(422, complete)),
		null,
	);
	assert.equal(
		keenableConfirmationFromError(
			controlError(409, { ...complete, code: "other" }),
		),
		null,
	);
	assert.equal(keenableConfirmationFromError(new Error("boom")), null);
	assert.equal(keenableConfirmationFromError(undefined), null);
});

/* ------------------------------------------------------------ the decision */

const script = (...answers) => {
	const sent = [];
	return {
		sent,
		send: async (request) => {
			sent.push(request);
			const next = answers.shift();
			if (next instanceof Error) throw next;
		},
	};
};

const EDIT = {
	op: "settings.edit",
	key: "web_search.providers",
	value: ["keenable"],
};
const RESET = { op: "settings.reset", key: "web_search.providers" };

for (const [name, request] of [
	["edit", EDIT],
	["reset", RESET],
]) {
	test(`${name}: Cancel sends nothing further and reports the backend's line`, async () => {
		const wire = script(gateError());
		const asked = [];
		const result = await writeWithKeenableConfirmation(
			request,
			async (prompt) => {
				asked.push(prompt);
				return false;
			},
			wire.send,
		);
		assert.deepEqual(result, {
			outcome: "cancelled",
			message: dialogCopy.cancelled,
		});
		assert.equal(asked.length, 1);
		assert.deepEqual(
			wire.sent,
			[request],
			"only the original, unconfirmed request",
		);
	});

	test(`${name}: Confirm resends the SAME request with the token`, async () => {
		const wire = script(gateError(), undefined);
		const result = await writeWithKeenableConfirmation(
			request,
			async () => true,
			wire.send,
		);
		assert.deepEqual(result, { outcome: "saved" });
		assert.deepEqual(wire.sent, [
			request,
			{ ...request, keenableConfirmation: TOKEN },
		]);
	});

	test(`${name}: a stale confirmation asks again, and the new answer is what counts`, async () => {
		const wire = script(
			gateError(),
			gateError(FRESH, { stale: true }),
			undefined,
		);
		const seen = [];
		const result = await writeWithKeenableConfirmation(
			request,
			async (prompt) => {
				seen.push([prompt.confirmation, prompt.stale]);
				return true;
			},
			wire.send,
		);
		assert.deepEqual(result, { outcome: "saved" });
		assert.deepEqual(seen, [
			[TOKEN, false],
			[FRESH, true],
		]);
		assert.deepEqual(
			wire.sent.map((sent) => sent.keenableConfirmation),
			[undefined, TOKEN, FRESH],
			"each resend carries the token of the notice just shown, never an older one",
		);
	});

	test(`${name}: declining the second (stale) notice sends nothing more`, async () => {
		const wire = script(gateError(), gateError(FRESH, { stale: true }));
		let calls = 0;
		const result = await writeWithKeenableConfirmation(
			request,
			async () => {
				calls += 1;
				return calls === 1;
			},
			wire.send,
		);
		assert.equal(result.outcome, "cancelled");
		assert.equal(wire.sent.length, 2);
	});
}

test("a request that needs no confirmation is sent once and never asks", async () => {
	const wire = script(undefined);
	const result = await writeWithKeenableConfirmation(
		EDIT,
		async () => assert.fail("must not ask"),
		wire.send,
	);
	assert.deepEqual(result, { outcome: "saved" });
	assert.deepEqual(wire.sent, [EDIT]);
});

test("any other failure is rethrown unchanged and never asks", async () => {
	const failure = controlError(422, { code: "invalid_value", text: "bad" });
	const wire = script(failure);
	await assert.rejects(
		writeWithKeenableConfirmation(
			EDIT,
			async () => assert.fail("must not ask"),
			wire.send,
		),
		(thrown) => thrown === failure,
	);
	assert.equal(wire.sent.length, 1);
});

test("a gate that never settles is surfaced, not looped forever", async () => {
	const wire = script(...Array.from({ length: 12 }, () => gateError()));
	await assert.rejects(
		writeWithKeenableConfirmation(EDIT, async () => true, wire.send),
		(thrown) => keenableConfirmationFromError(thrown) !== null,
	);
	assert.ok(wire.sent.length < 12, "bounded");
});

/* --------------------------------------------------- the shipped Settings page */

const payload = JSON.parse(
	readFileSync(
		"scripts/fixtures/backend-settings-registry-configured.json",
		"utf8",
	),
);

const mount = async (t) => {
	const mounted = {};
	t.after(async () => {
		await act(async () => {
			try {
				mounted.root?.unmount();
			} finally {
				mounted.client?.clear();
			}
		});
		mounted.container?.remove();
	});
	bridge.sent = [];
	mounted.client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
			gcTime: 0,
		},
	});
	mounted.client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { settings: 1 },
	});
	mounted.client.setQueryData(backendSettingsKeys.all, payload);
	mounted.container = document.createElement("div");
	document.body.append(mounted.container);
	mounted.root = createRoot(mounted.container);
	await act(async () => {
		mounted.root.render(
			createElement(
				QueryClientProvider,
				{ client: mounted.client },
				createElement(BackendSettingsSection, {}),
			),
		);
	});
	return mounted;
};

const click = async (el) => {
	assert.ok(el, "the control this step presses must be rendered");
	await act(async () => {
		el.dispatchEvent(
			new bootstrapDOM.window.MouseEvent("click", { bubbles: true }),
		);
	});
};

const flush = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});

const buttonIn = (root, name) =>
	[...root.querySelectorAll("button")].find(
		(el) => el.textContent.trim() === name,
	);

const row = (key) => document.querySelector(`[data-setting-key="${key}"]`);
const card = () => document.querySelector("[data-keenable-confirm]");

/** Show the advanced tier so the web_search rows exist. */
const reveal = async () => {
	await click(buttonIn(document, "Show advanced"));
	for (let i = 0; i < 20 && !row("web_search.providers"); i += 1) await flush();
	assert.ok(row("web_search.providers"), "the providers row is rendered");
};

/** A backend that gates until a token is attached, then accepts. */
const gatedBackend =
	(acceptedToken = TOKEN) =>
	async (request) => {
		if (request.op === "settings.list")
			return { status: 200, body: { result: payload } };
		if (request.op !== "settings.reset" && request.op !== "settings.edit")
			return { status: 200, body: { result: {} } };
		if (request.keenableConfirmation === undefined) return gate();
		if (request.keenableConfirmation !== acceptedToken)
			return gate(FRESH, { stale: true });
		return { status: 200, body: { result: {} } };
	};

const writes = () =>
	bridge.sent.filter(
		(r) => r.op === "settings.reset" || r.op === "settings.edit",
	);

test(
	"Use default: the card shows the backend's words; Keep it off sends nothing",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		await mount(t);
		bridge.respond = gatedBackend();
		await reveal();
		const providers = row("web_search.providers");
		await click(
			[...providers.querySelectorAll("button")].find((b) =>
				b.getAttribute("aria-label")?.includes("Providers"),
			),
		);
		await flush();

		assert.ok(card(), "the confirmation card is open");
		assert.equal(
			card().querySelector("[data-keenable-notice]").textContent,
			"THE FULL NOTICE\nsecond line",
		);
		assert.match(card().textContent, new RegExp(dialogCopy.title));
		assert.deepEqual(
			writes().map((r) => [r.op, r.keenableConfirmation]),
			[["settings.reset", undefined]],
			"the first send is the plain reset, and it is all that has been sent",
		);

		await click(buttonIn(card(), dialogCopy.cancel_label));
		await flush();
		assert.equal(card(), null, "the card closed");
		assert.equal(writes().length, 1, "Cancel sent nothing");
		assert.match(
			row("web_search.providers").textContent,
			new RegExp(dialogCopy.cancelled),
			"the backend's cancel line is shown on the row",
		);
		assert.equal(
			row("web_search.providers").querySelector('[role="alert"]'),
			null,
			"a cancel is not reported as a failure",
		);
	},
);

test(
	"Use default: Turn on resends the same reset with the token",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		await mount(t);
		bridge.respond = gatedBackend();
		await reveal();
		await click(
			[...row("web_search.providers").querySelectorAll("button")].find((b) =>
				b.getAttribute("aria-label")?.includes("Providers"),
			),
		);
		await flush();
		await click(buttonIn(card(), dialogCopy.confirm_label));
		await flush();
		assert.equal(card(), null);
		assert.deepEqual(
			writes().map((r) => [r.op, r.key, r.keenableConfirmation]),
			[
				["settings.reset", "web_search.providers", undefined],
				["settings.reset", "web_search.providers", TOKEN],
			],
		);
		assert.equal(
			row("web_search.providers").textContent.includes(dialogCopy.cancelled),
			false,
		);
	},
);

test(
	"Save: a stale answer brings the card back, Escape declines it, nothing more is sent",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		await mount(t);
		// Anything the page sends with a token is "stale" for this backend.
		bridge.respond = gatedBackend("never-matches-0000000000");
		await reveal();
		const timeout = row("web_search.timeout_seconds");
		const input = timeout.querySelector("input");
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				bootstrapDOM.window.HTMLInputElement.prototype,
				"value",
			).set;
			setter.call(input, "31");
			input.dispatchEvent(
				new bootstrapDOM.window.Event("input", { bubbles: true }),
			);
		});
		await click(buttonIn(timeout, "Save"));
		await flush();
		assert.ok(card(), "first notice");
		await click(buttonIn(card(), dialogCopy.confirm_label));
		await flush();
		assert.ok(card(), "the stale 409 asks again instead of saving");
		assert.deepEqual(
			writes().map((r) => [r.op, r.value, r.keenableConfirmation]),
			[
				["settings.edit", 31, undefined],
				["settings.edit", 31, TOKEN],
			],
			"the resend is the same edit with the token",
		);

		await act(async () => {
			card().dispatchEvent(
				new bootstrapDOM.window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
				}),
			);
		});
		await flush();
		assert.equal(card(), null, "Escape closed the card");
		assert.equal(writes().length, 2, "declining sent nothing");
		assert.match(
			row("web_search.timeout_seconds").textContent,
			new RegExp(dialogCopy.cancelled),
		);
		assert.equal(
			row("web_search.timeout_seconds").querySelector("input").value,
			"31",
			"the draft is kept so the edit can be retried",
		);
	},
);
