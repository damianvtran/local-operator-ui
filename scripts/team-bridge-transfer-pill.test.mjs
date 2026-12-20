import assert from "node:assert/strict";
import Module from "node:module";
import { beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * CREDENTIAL TRANSFER BUBBLES (Transfer Inbox v1) in the Team Bridge message
 * list.
 *
 * A transfer is an EMPTY-body agent DM carrying `transfer: {v, id,
 * receipt_digest}`; it used to render as an empty bubble. Exercises the
 * SHIPPED modules (bundled with esbuild like the sibling vault suite) over
 * JSDOM:
 *  - the wire contract (`transfer` parsed, stripped, caught when malformed);
 *  - `transfer-pill-model` (which rows qualify, direction, counterpart);
 *  - `TeamBridgeMessageList` drawing the pill: sent/received/neutral labels,
 *    From/To/state details, a focusable non-button readout with no link and
 *    no id or digest anywhere in the markup, the external-channel refusal and
 *    the null-body (withheld) case left untouched.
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
export { teamBridgeMessageSchema, teamBridgeTransferRefSchema } from './src/shared/team-bridge-contract';
export {
	TeamBridgeTransferPill,
	isTeamBridgeTransfer,
	teamBridgeTransferCounterpart,
	teamBridgeTransferDirection,
} from './src/renderer/src/features/team-bridge/vault';
export { TeamBridgeMessageList } from './src/renderer/src/features/team-bridge/team-bridge-message-list';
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

const compiledPath = `${process.cwd()}/scripts/team-bridge-transfer-runtime.cjs`;
const compiled = new Module(compiledPath);
compiled.filename = compiledPath;
compiled.paths = Module._nodeModulePaths(process.cwd());
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const m = compiled.exports;
m.setLocale("en");

/* Synthetic ids only. */
const TENANT_ID = "00000000-0000-4000-8000-000000000001";
const OLA = "acc_ola_synthetic_1";
const BEN = "acc_ben_synthetic_2";
const CONV_ID = "bcv_0123456789abcdef01234567";
const TRANSFER_ID = "vix_0123456789abcdef0123456789abcdef";
const DIGEST = "ab".repeat(32);
const TRANSFER = { v: 1, id: TRANSFER_ID, receipt_digest: DIGEST };

const transferMessage = (extra = {}) => ({
	id: "bcmsg_transfer",
	conversation_id: CONV_ID,
	seq: 3,
	sender: { account_id: OLA, kind: "agent", display_label: "Ola" },
	body: "",
	origin: "agent",
	created_at: "2026-12-01T11:55:00Z",
	transfer: TRANSFER,
	...extra,
});

const labels = {
	[`${OLA}:agent`]: "Aida (Ola Fagbemi)",
	[`${BEN}:agent`]: "Santa Claus (Ben Tran)",
	[`${BEN}:human`]: "Ben Tran",
};
const labelFor = (sender) =>
	labels[`${sender.account_id}:${sender.kind}`] ?? null;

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
		unmount: async () => {
			await act(async () => {
				root.unmount();
			});
			host.remove();
		},
	};
}

const list = (props) =>
	React.createElement(m.TeamBridgeMessageList, {
		labelFor,
		tenantId: TENANT_ID,
		...props,
	});

beforeEach(() => {
	m.setLocale("en");
	document.body.innerHTML = "";
	dom.window.api = {
		openExternal: async () => {
			throw new Error("a transfer pill must never open anything");
		},
		desktop: {
			request: async () => ({ status: 200, body: { result: {} } }),
		},
	};
});

/** No id or digest may reach the DOM, visible or not. */
function assertNoIdentifiers(host) {
	const html = host.innerHTML;
	assert.ok(!html.includes(TRANSFER_ID), "transfer id leaked into markup");
	assert.ok(!html.includes(DIGEST), "receipt digest leaked into markup");
	assert.ok(!/vix_/.test(html), "a vix_ reference leaked into markup");
}

test("teamBridgeMessageSchema parses `transfer`, strips extra keys, and catches a malformed marker without dropping the message", () => {
	const parsed = m.teamBridgeMessageSchema.parse(
		transferMessage({ transfer: { ...TRANSFER, secret: "never-kept" } }),
	);
	assert.deepEqual(parsed.transfer, TRANSFER);
	assert.equal("secret" in parsed.transfer, false);

	for (const bad of [
		"vix_x",
		{ v: 0, id: TRANSFER_ID },
		{ v: 1 },
		{ v: 1, id: "" },
		null,
	]) {
		const message = m.teamBridgeMessageSchema.parse(
			transferMessage({ transfer: bad }),
		);
		assert.equal(message.transfer, undefined, JSON.stringify(bad));
		assert.equal(message.id, "bcmsg_transfer");
	}
	// A future protocol revision is still a transfer for display purposes.
	assert.equal(
		m.teamBridgeMessageSchema.parse(
			transferMessage({ transfer: { v: 2, id: "vix_future" } }),
		).transfer.v,
		2,
	);
	// An ordinary message is unchanged: no key appears.
	const { transfer: _omitted, ...plain } = transferMessage();
	assert.equal("transfer" in m.teamBridgeMessageSchema.parse(plain), false);
});

test("transfer-pill-model: only a blank body qualifies; direction follows the viewer; the counterpart is named only when unambiguous", () => {
	assert.equal(m.isTeamBridgeTransfer(transferMessage()), true);
	assert.equal(m.isTeamBridgeTransfer(transferMessage({ body: "  \n" })), true);
	assert.equal(m.isTeamBridgeTransfer(transferMessage({ body: null })), false);
	assert.equal(m.isTeamBridgeTransfer(transferMessage({ body: "hi" })), false);
	assert.equal(
		m.isTeamBridgeTransfer(transferMessage({ transfer: undefined })),
		false,
	);

	assert.equal(m.teamBridgeTransferDirection(OLA, OLA), "sent");
	assert.equal(m.teamBridgeTransferDirection(OLA, BEN), "received");
	assert.equal(m.teamBridgeTransferDirection(OLA, undefined), "unknown");
	assert.equal(m.teamBridgeTransferDirection(OLA, ""), "unknown");

	const member = (account_id, kind, state = "active") => ({
		account_id,
		kind,
		display_label: kind === "agent" ? "Agent" : "Person",
		role: "member",
		state,
	});
	const sender = { account_id: OLA };
	// Members win; an agent row beats its owner's person row on one account.
	assert.deepEqual(
		m.teamBridgeTransferCounterpart(
			sender,
			[member(OLA, "agent"), member(BEN, "human"), member(BEN, "agent")],
			[],
		),
		member(BEN, "agent"),
	);
	// Departed members do not count.
	assert.equal(
		m.teamBridgeTransferCounterpart(
			sender,
			[member(OLA, "agent"), member(BEN, "agent", "left")],
			[],
		),
		null,
	);
	// Two other accounts is not a two-party DM: name nobody.
	assert.equal(
		m.teamBridgeTransferCounterpart(
			sender,
			[member(BEN, "agent"), member("acc_third", "agent")],
			[],
		),
		null,
	);
	// No members: the loaded timeline answers, the sender's own rows ignored.
	const fromBen = {
		sender: { account_id: BEN, kind: "agent", display_label: "Ben" },
	};
	const fromOla = {
		sender: { account_id: OLA, kind: "agent", display_label: "Ola" },
	};
	assert.deepEqual(
		m.teamBridgeTransferCounterpart(sender, undefined, [fromOla, fromBen]),
		fromBen.sender,
	);
	assert.equal(
		m.teamBridgeTransferCounterpart(sender, undefined, [fromOla]),
		null,
	);
});

test("TeamBridgeMessageList draws a 'Credential sent' pill for the sender's owner instead of an empty bubble", async () => {
	const participants = [
		{
			account_id: OLA,
			kind: "agent",
			display_label: "Ola",
			role: "owner",
			state: "active",
		},
		{
			account_id: BEN,
			kind: "agent",
			display_label: "Ben",
			role: "member",
			state: "active",
		},
	];
	const view = await mount(
		list({ messages: [transferMessage()], accountId: OLA, participants }),
	);
	const row = view.host.querySelector("li[data-message-id='bcmsg_transfer']");
	assert.ok(row, "the transfer row renders");
	// The empty prose block is gone: no markdown body under the row.
	assert.equal(row.querySelector(".team-bridge-message-body"), null);
	const pill = row.querySelector("[data-transfer-pill]");
	assert.ok(pill, "a pill replaces the empty bubble");
	assert.equal(pill.getAttribute("data-transfer-pill"), "sent");
	assert.ok(pill.textContent.startsWith("Credential sent"));
	// Not a control: no button, no link, nothing to click into a value.
	assert.equal(pill.tagName, "SPAN");
	assert.equal(row.querySelector("[data-transfer-pills] a"), null);
	assert.equal(row.querySelector("[data-transfer-pills] button"), null);
	// Keyboard-reachable, and its details are spoken without the tooltip.
	assert.equal(pill.getAttribute("tabindex"), "0");
	const spoken = pill.querySelector(".sr-only").textContent;
	assert.match(spoken, /From Aida \(Ola Fagbemi\)/);
	assert.match(spoken, /To Santa Claus \(Ben Tran\)/);
	assert.match(spoken, /Delivered securely — contents never shown/);
	assert.match(spoken, /2026/);
	// The lock glyph is decorative.
	assert.equal(pill.querySelector("svg").getAttribute("aria-hidden"), "true");
	assertNoIdentifiers(view.host);
	await view.unmount();
});

test("the recipient's view reads 'Credential received'; the To line comes from the timeline when no members are passed", async () => {
	const reply = {
		...transferMessage(),
		id: "bcmsg_reply",
		seq: 4,
		transfer: undefined,
		body: "Thanks, saved.",
		sender: { account_id: BEN, kind: "agent", display_label: "Ben" },
	};
	const view = await mount(
		list({ messages: [transferMessage(), reply], accountId: BEN }),
	);
	const pill = view.host.querySelector("[data-transfer-pill]");
	assert.equal(pill.getAttribute("data-transfer-pill"), "received");
	assert.ok(pill.textContent.startsWith("Credential received"));
	assert.match(pill.textContent, /To Santa Claus \(Ben Tran\)/);
	// Exactly one pill: the ordinary reply is untouched.
	assert.equal(view.host.querySelectorAll("[data-transfer-pill]").length, 1);
	assert.ok(view.host.textContent.includes("Thanks, saved."));
	assertNoIdentifiers(view.host);
	await view.unmount();
});

test("an unnameable recipient omits the To line; a viewer-less caller gets the neutral label", async () => {
	const view = await mount(list({ messages: [transferMessage()] }));
	const pill = view.host.querySelector("[data-transfer-pill]");
	assert.equal(pill.getAttribute("data-transfer-pill"), "unknown");
	assert.ok(pill.textContent.startsWith("Credential shared"));
	assert.ok(!/\bTo\b/.test(pill.textContent), pill.textContent);
	assert.match(pill.textContent, /From Aida/);
	await view.unmount();
});

test("external channels never claim a delivery, and a null (withheld) body keeps its withheld line", async () => {
	const external = await mount(
		list({ messages: [transferMessage()], accountId: OLA, external: true }),
	);
	assert.equal(external.host.querySelector("[data-transfer-pill]"), null);
	assert.ok(
		external.host.textContent.includes("This item is no longer available"),
	);
	assertNoIdentifiers(external.host);
	await external.unmount();

	const withheld = await mount(
		list({ messages: [transferMessage({ body: null })], accountId: BEN }),
	);
	assert.equal(withheld.host.querySelector("[data-transfer-pill]"), null);
	assert.ok(withheld.host.querySelector("p.italic"), "withheld copy stays");
	await withheld.unmount();

	// A text body beside a marker renders as text, exactly as before.
	const prose = await mount(
		list({ messages: [transferMessage({ body: "hello" })], accountId: BEN }),
	);
	assert.equal(prose.host.querySelector("[data-transfer-pill]"), null);
	assert.ok(prose.host.textContent.includes("hello"));
	await prose.unmount();
});

test("an owner-audit style decoration does not paint the withheld copy over a transfer", async () => {
	const view = await mount(
		list({
			messages: [transferMessage()],
			decorate: () => ({ withheldCopy: "AUDIT-WITHHELD-SENTINEL" }),
		}),
	);
	assert.ok(!view.host.textContent.includes("AUDIT-WITHHELD-SENTINEL"));
	assert.ok(view.host.querySelector("[data-transfer-pill]"));
	await view.unmount();
});

/*
 * BIDI (i18n audit MAJOR / design review D1, round 1). A per-line `dir="auto"`
 * resolved Urdu's name-first From/To lines from the Latin name, laying them
 * out LTR against the RTL panel. The lines must inherit the locale direction
 * and only the interpolated names may carry their own (`<bdi dir="auto">`).
 */
async function openTooltip(props) {
	const view = await mount(
		React.createElement(m.TeamBridgeTransferPill, {
			direction: "received",
			senderLabel: "Aida (Ola Fagbemi)",
			recipientLabel: "Santa Claus (Ben Tran)",
			createdAt: "2026-12-01T11:55:00Z",
			...props,
		}),
	);
	const pill = view.host.querySelector("[data-transfer-pill]");
	await act(async () => {
		pill.focus();
	});
	await flushMicrotasks();
	return { view, pill };
}

/** Any bidi isolate control (LRI, RLI, FSI, PDI). */
const ISOLATE_CONTROLS = /[\u2066-\u2069]/g;
const SPOKEN_LITERAL_NAMES = /From \{recipient\} <b>x<\/b> · To \{sender\}/;

const lineOf = (id) => document.querySelector(`[data-transfer-line='${id}']`);

/** The nearest ancestor-or-self carrying a `dir` attribute, and its value. */
function resolvedDirSource(element) {
	const source = element.closest("[dir]");
	return source
		? { tag: source.tagName, dir: source.getAttribute("dir") }
		: null;
}

test("ur tooltip: lines inherit the RTL locale direction; only the names are isolated", async () => {
	m.setLocale("ur");
	document.documentElement.setAttribute("dir", "rtl");
	let view;
	try {
		const opened = await openTooltip();
		view = opened.view;
		const from = lineOf("from");
		const to = lineOf("to");
		assert.ok(from && to, "the tooltip opens on focus with From and To lines");
		// No line decides its own direction any more.
		assert.equal(
			document.querySelectorAll("[data-transfer-line][dir]").length,
			0,
		);
		for (const line of document.querySelectorAll("[data-transfer-line]")) {
			// Every line resolves from <html dir="rtl">, not from its own text.
			assert.deepEqual(resolvedDirSource(line), { tag: "HTML", dir: "rtl" });
		}
		// The names, and only the names, are isolated with their own direction.
		const fromName = from.querySelectorAll("bdi");
		assert.equal(fromName.length, 1);
		assert.equal(fromName[0].getAttribute("dir"), "auto");
		assert.equal(fromName[0].textContent, "Aida (Ola Fagbemi)");
		assert.equal(
			to.querySelector("bdi[dir='auto']").textContent,
			"Santa Claus (Ben Tran)",
		);
		// The catalogue's Urdu phrase stays outside the isolate, after the name
		// in logical order, exactly as `{sender} کی طرف سے` authors it - and
		// translate()'s FSI/PDI pair around the token is not left around the
		// <bdi> (it is that isolation).
		assert.equal(from.textContent, "Aida (Ola Fagbemi) کی طرف سے");
		assert.equal(from.firstChild.tagName, "BDI");
		assert.equal(to.textContent, "Santa Claus (Ben Tran) کے لیے");
		assert.equal(
			(from.textContent + to.textContent).match(ISOLATE_CONTROLS),
			null,
		);
		// The time and state lines carry no isolate (nothing interpolated).
		assert.equal(lineOf("state").querySelector("bdi"), null);
		// The spoken copy is still the ordinary translated sentence.
		const spoken = opened.pill
			.querySelector(".sr-only")
			.textContent.replace(ISOLATE_CONTROLS, "");
		assert.ok(spoken.includes("Aida (Ola Fagbemi) کی طرف سے"), spoken);
		assert.ok(spoken.includes("Santa Claus (Ben Tran) کے لیے"), spoken);
	} finally {
		await view?.unmount();
		document.documentElement.removeAttribute("dir");
		m.setLocale("en");
	}
});

test("en tooltip: names isolated after the template's words; a name that looks like a field stays literal", async () => {
	const { view, pill } = await openTooltip({
		senderLabel: "{recipient} <b>x</b>",
		recipientLabel: "{sender}",
	});
	const from = lineOf("from");
	const to = lineOf("to");
	assert.equal(
		document.querySelectorAll("[data-transfer-line][dir]").length,
		0,
	);
	assert.equal(from.textContent, "From {recipient} <b>x</b>");
	assert.equal(
		from.querySelector("bdi[dir='auto']").textContent,
		"{recipient} <b>x</b>",
	);
	assert.equal(from.querySelector("b"), null, "a name is text, never markup");
	assert.equal(to.textContent, "To {sender}");
	assert.equal(to.querySelectorAll("bdi").length, 1);
	assert.match(
		pill.querySelector(".sr-only").textContent,
		SPOKEN_LITERAL_NAMES,
	);
	await view.unmount();
});
