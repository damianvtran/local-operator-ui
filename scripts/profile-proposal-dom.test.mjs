import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
const require = createRequire(import.meta.url);
// Install DOM before react-dom chooses its input-event implementation. All
// bridge calls below are synthetic; no actual profile or session is touched.
const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
for (const key of [
	"window",
	"document",
	"navigator",
	"HTMLElement",
	"HTMLInputElement",
	"HTMLTextAreaElement",
	"Element",
	"Node",
	"MutationObserver",
	"Event",
	"MouseEvent",
	"KeyboardEvent",
]) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: dom.window[key],
	});
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
const React = require("react");
const { createRoot } = require("react-dom/client");
const { QueryClient, QueryClientProvider } = require("@tanstack/react-query");
const { MemoryRouter } = require("react-router-dom");
const bundle = await build({
	stdin: {
		contents:
			'export {ProposalReviewGuard} from "./src/renderer/src/features/agents/components/proposal-review-guard"; export {useProfileProposals} from "./src/renderer/src/shared/api/local-operator/profile-proposal-hooks"; export {pendingProposals} from "./src/renderer/src/shared/api/local-operator/profile-proposals"; export {UnifiedDiff} from "./src/renderer/src/shared/components/common/unified-diff"; export {ProfileProposalPanel} from "./src/renderer/src/features/agents/components/profile-proposal-panel"; export {PendingApprovalsSummary, PendingProposalMark} from "./src/renderer/src/features/agents/components/pending-approvals"; export {ProposedNewPane, useIsProposedNew} from "./src/renderer/src/features/agents/components/proposed-new-profiles"; export {useSkillsLibrary, useSkillDetail} from "./src/renderer/src/features/agents/hooks/use-skills-library";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	write: false,
	format: "cjs",
	platform: "node",
	jsx: "automatic",
	packages: "external",
	tsconfig: "tsconfig.app.json",
	define: { "import.meta.env": "{}" },
	loader: { ".css": "empty" },
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@renderer": "./src/renderer/src",
	},
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
	require,
	module,
	module.exports,
);
const {
	ProposalReviewGuard,
	useProfileProposals,
	pendingProposals,
	UnifiedDiff,
	ProfileProposalPanel,
	PendingApprovalsSummary,
	PendingProposalMark,
	ProposedNewPane,
	useIsProposedNew,
	useSkillsLibrary,
	useSkillDetail,
} = module.exports;
const h = React.createElement;
const { act } = React;
const root = createRoot(document.getElementById("root"));
let client;
after(async () => {
	await act(async () => root.unmount());
	client?.clear();
	dom.window.close();
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
/** Re-render the mounted tree with new props: same instance, no remount. */
async function rerender(Component, props) {
	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(MemoryRouter, {}, h(Component, props)),
			),
		);
		await flush();
	});
}
async function mount(Component, props) {
	await act(async () => root.render(null));
	client?.clear();
	client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, retryDelay: 0, gcTime: 0 },
			mutations: { retry: false, gcTime: 0 },
		},
	});
	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(MemoryRouter, {}, h(Component, props)),
			),
		);
		await flush();
	});
	for (let i = 0; i < 6; i++) await act(flush);
}
async function click(node) {
	assert.ok(node, `control exists: ${document.body.textContent}`);
	await act(async () => {
		node.click();
		await flush();
	});
	await act(flush);
}
const button = (text) =>
	[...document.querySelectorAll("button")].find((n) => n.textContent === text);
const id = "pp_0123456789abcdef";
function bridge({
	state = "pending",
	conflict = false,
	error = false,
	acceptError = false,
	operation = "update",
	kind = "team",
	name = "lopdev",
} = {}) {
	let proposal = {
		id,
		kind,
		name,
		operation,
		fields: ["instructions"],
		state,
		stale: state === "stale",
		origin: { trust: "agent", session_id: "synthetic", trigger: "wake_prompt" },
		changes: [
			{
				field: "instructions",
				label: "Instructions",
				before_text: "Be short and direct.",
				after_text: "Be concise and direct.",
				format: "text",
			},
		],
	};
	const calls = [];
	window.api = {
		desktop: {
			request: async (ask) => {
				calls.push(ask);
				if (error)
					return {
						status: 400,
						body: { detail: { code: "store_busy", message: "Store busy" } },
					};
				let result;
				if (ask.op === "profileProposals.list")
					result = {
						proposals:
							proposal.state === "accepted" || proposal.state === "rejected"
								? []
								: [proposal],
						counts: { team: { lopdev: 1 }, agent: {} },
					};
				else if (ask.op === "profileProposals.get") result = proposal;
				else if (ask.op === "profileProposals.accept") {
					if (acceptError)
						return {
							status: 503,
							body: { detail: { code: "store_busy", message: "Store busy" } },
						};
					if (conflict)
						return {
							status: 409,
							body: {
								detail: {
									code: "profile_proposal_stale",
									message: "Changed; nothing applied.",
								},
							},
						};
					proposal = { ...proposal, state: "accepted" };
					result = { proposal, profile: {}, backup_id: "backup" };
				} else if (ask.op === "profileProposals.reject") {
					proposal = { ...proposal, state: "rejected" };
					result = { proposal };
				} else throw new Error(`Unexpected op ${ask.op}`);
				return { status: 200, body: { result } };
			},
		},
	};
	return calls;
}
const props = { kind: "team", name: "lopdev", enabled: true };
test("diff: word marks, counts, expand context and next/previous keyboard focus", async () => {
	const before = Array.from(
		{ length: 30 },
		(_, i) => `Line ${i}: be short and direct.`,
	);
	const after = [...before];
	after[5] = "Line 5: be concise and direct.";
	after[24] = "Line 24: be clear and direct.";
	await mount(UnifiedDiff, {
		before: before.join("\n"),
		after: after.join("\n"),
	});
	assert.equal(document.querySelectorAll("[data-diff-word]").length, 4);
	assert.match(
		document.querySelector("[data-diff-stats]").textContent,
		/\+2.*−2/,
	);
	const gap = document.querySelector("[data-diff-gap]");
	await click(gap);
	assert.equal(gap.isConnected, false);
	await click(document.querySelector('[aria-label="Next change"]'));
	assert.equal(document.activeElement.dataset.diffChange, "0");
	await act(async () =>
		document.activeElement.dispatchEvent(
			new KeyboardEvent("keydown", { key: "n", bubbles: true }),
		),
	);
	assert.equal(document.activeElement.dataset.diffChange, "1");
	await act(async () =>
		document.activeElement.dispatchEvent(
			new KeyboardEvent("keydown", { key: "p", bubbles: true }),
		),
	);
	assert.equal(document.activeElement.dataset.diffChange, "0");
});
test("diff: no-change, add-only and delete-only render honestly", async () => {
	await mount(UnifiedDiff, { before: "same", after: "same" });
	assert.match(document.body.textContent, /No changes/);
	await mount(UnifiedDiff, { before: "", after: "New" });
	assert.equal(document.querySelectorAll('[data-diff-line="add"]').length, 1);
	await mount(UnifiedDiff, { before: "Old", after: "" });
	assert.equal(document.querySelectorAll('[data-diff-line="del"]').length, 1);
});
test("panel: Accept and Reject settle visibly after pending list removes the card", async () => {
	let calls = bridge();
	await mount(ProfileProposalPanel, props);
	await click(button("Accept"));
	assert.match(
		document.body.textContent,
		/Applied the proposed change to lopdev/,
	);
	assert.equal(
		calls.filter((c) => c.op === "profileProposals.accept").length,
		1,
	);
	calls = bridge();
	await mount(ProfileProposalPanel, { ...props, key: "reject" });
	await click(button("Reject"));
	assert.match(document.body.textContent, /Rejected the proposed change/);
	assert.equal(
		calls.filter((c) => c.op === "profileProposals.reject").length,
		1,
	);
});
test("panel: Edit & accept updates live diff and sends only edited after field", async () => {
	const calls = bridge();
	await mount(ProfileProposalPanel, { ...props, key: "edit" });
	await click(button("Edit & accept"));
	const input = document.querySelector("textarea");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		).set.call(input, "Be concise, clear and direct.");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	assert.match(
		document.querySelector('[data-testid="unified-diff"]').textContent,
		/clear/,
	);
	await click(button("Accept edited change"));
	assert.deepEqual(
		calls.find((c) => c.op === "profileProposals.accept").after,
		{ instructions: "Be concise, clear and direct." },
	);
});
const CANCELLED = /CANCELLED TEXT/;
/** Type into the first edit textarea through React's tracked value setter. */
async function typeDraft(text) {
	const input = document.querySelector("textarea");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		).set.call(input, text);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	return input;
}
async function pressEscape(input, { isComposing = false } = {}) {
	const event = new window.KeyboardEvent("keydown", {
		key: "Escape",
		bubbles: true,
		cancelable: true,
		isComposing,
	});
	await act(async () => {
		input.dispatchEvent(event);
		await flush();
	});
	return event;
}
test("panel: Cancel editing discards the draft; re-edit and Accept use the proposal text (Q-1)", async () => {
	const calls = bridge();
	await mount(ProfileProposalPanel, { ...props, key: "cancel" });
	await click(button("Edit & accept"));
	await typeDraft("CANCELLED TEXT");
	await click(button("Cancel editing"));
	assert.ok(!document.querySelector("textarea"), "edit mode closed");
	// Compare identity, never the nodes: a failing assert would util.inspect
	// the whole jsdom graph and trip the memory guard.
	assert.ok(
		document.activeElement === button("Edit & accept"),
		`focus on Edit & accept, got ${document.activeElement?.textContent}`,
	);
	await click(button("Edit & accept"));
	assert.equal(
		document.querySelector("textarea").value,
		"Be concise and direct.",
	);
	await click(button("Cancel editing"));
	await click(button("Accept"));
	const sent = calls.find((c) => c.op === "profileProposals.accept");
	assert.ok(sent, "accept was called");
	assert.equal(sent.after, undefined);
	assert.doesNotMatch(JSON.stringify(calls), CANCELLED);
});
test("panel: re-edit after cancel then Accept sends the proposal's own text, not the cancelled draft (Q-1)", async () => {
	const calls = bridge();
	await mount(ProfileProposalPanel, { ...props, key: "cancel-reedit" });
	await click(button("Edit & accept"));
	await typeDraft("CANCELLED TEXT");
	await click(button("Cancel editing"));
	await click(button("Edit & accept"));
	await click(button("Accept edited change"));
	// An unedited draft carries no override (editedAfterBody), so core applies
	// the proposal's own text; the cancelled draft must be nowhere in the call.
	const sent = calls.find((c) => c.op === "profileProposals.accept");
	assert.ok(sent, "accept was called");
	assert.equal(sent.after, undefined);
	assert.doesNotMatch(JSON.stringify(calls), CANCELLED);
});
test("panel: Escape in the draft cancels editing, discards it and refocuses Edit & accept (Q-2, U14)", async () => {
	const calls = bridge();
	await mount(ProfileProposalPanel, { ...props, key: "escape" });
	let outer = 0;
	const onOuter = () => outer++;
	document.addEventListener("keydown", onOuter);
	try {
		await click(button("Edit & accept"));
		const input = await typeDraft("CANCELLED TEXT");
		const event = await pressEscape(input);
		assert.equal(event.defaultPrevented, true);
		assert.equal(outer, 0, "Escape must not reach an enclosing surface");
		assert.ok(!document.querySelector("textarea"), "edit mode closed");
		// Compare identity, never the nodes: a failing assert would util.inspect
		// the whole jsdom graph and trip the memory guard.
		assert.ok(
			document.activeElement === button("Edit & accept"),
			`focus on Edit & accept, got ${document.activeElement?.textContent}`,
		);
		await click(button("Edit & accept"));
		assert.equal(
			document.querySelector("textarea").value,
			"Be concise and direct.",
		);
		assert.equal(
			calls.filter((c) => c.op === "profileProposals.accept").length,
			0,
		);
	} finally {
		document.removeEventListener("keydown", onOuter);
	}
});
test("panel: Escape during IME composition does not cancel editing (Q-2)", async () => {
	bridge();
	await mount(ProfileProposalPanel, { ...props, key: "escape-ime" });
	await click(button("Edit & accept"));
	const input = await typeDraft("下書き");
	const event = await pressEscape(input, { isComposing: true });
	assert.equal(event.defaultPrevented, false);
	assert.equal(document.querySelector("textarea")?.value, "下書き");
	assert.ok(button("Cancel editing"), "still editing");
});
test("panel: stale and 409 block Accept, keep Reject and originating conversation", async () => {
	bridge({ state: "stale" });
	await mount(ProfileProposalPanel, { ...props, key: "stale" });
	assert.equal(button("Accept").disabled, true);
	assert.equal(button("Reject").disabled, false);
	assert.match(
		document.querySelector("a").textContent,
		/originating conversation/,
	);
	const calls = bridge({ conflict: true });
	await mount(ProfileProposalPanel, { ...props, key: "409" });
	await click(button("Accept"));
	assert.equal(button("Accept").disabled, true);
	assert.match(document.body.textContent, /fresh proposal/);
	assert.equal(
		calls.filter((c) => c.op === "profileProposals.accept").length,
		1,
	);
	await click(button("Reject"));
	assert.match(document.body.textContent, /Rejected/);
});
test("panel: errors have retry, disabled capability issues no calls, wrong-record links cannot mutate", async () => {
	bridge({ error: true });
	await mount(ProfileProposalPanel, { ...props, key: "error" });
	assert.ok(button("Try again"), document.body.textContent);
	let calls = bridge();
	await mount(ProfileProposalPanel, { ...props, key: "off", enabled: false });
	assert.equal(calls.length, 0);
	assert.equal(
		document.querySelector('[data-testid="profile-proposal-panel"]'),
		null,
	);
	calls = bridge();
	await mount(ProfileProposalPanel, {
		...props,
		key: "wrong",
		name: "another",
		proposalId: id,
	});
	assert.equal(button("Accept"), undefined);
	assert.equal(
		calls.some((c) => c.op.endsWith("accept")),
		false,
	);
});

test("panel: fields line uses labels; a create proposal is titled as a new profile (U4/D1, F4)", async () => {
	bridge({ operation: "create" });
	await mount(ProfileProposalPanel, { ...props, key: "create" });
	assert.match(document.body.textContent, /Changes: Instructions/);
	assert.doesNotMatch(document.body.textContent, /ui\.agents\.proposals/);
	assert.match(document.body.textContent, /Proposed new profile: lopdev/);
	assert.ok(button("Accept"));
});
test("panel: a failed non-stale decision offers the Refresh it tells the person to use (U8)", async () => {
	const calls = bridge({ acceptError: true });
	await mount(ProfileProposalPanel, { ...props, key: "accept-error" });
	assert.equal(button("Refresh status"), undefined);
	await click(button("Accept"));
	assert.ok(
		document.querySelector('[role="alert"]'),
		document.body.textContent,
	);
	const gets = () =>
		calls.filter((c) => c.op === "profileProposals.get").length;
	const before = gets();
	await click(button("Refresh status"));
	assert.ok(gets() > before, "Refresh re-reads the proposal");
	assert.equal(button("Refresh status"), undefined);
});
test("diff: expanded context folds again (D2) and editing keeps folds and position (U7)", async () => {
	const before = Array.from({ length: 30 }, (_, i) => `Line ${i}: be short.`);
	const after = [...before];
	after[5] = "Line 5: be brief.";
	after[24] = "Line 24: be clear.";
	const base = { before: before.join("\n"), resetKey: "pp:instructions" };
	await mount(UnifiedDiff, { ...base, after: after.join("\n") });
	await click(document.querySelector("[data-diff-gap]"));
	const hide = document.querySelector("[data-diff-gap-hide]");
	assert.match(hide.textContent, /Hide \d+ unchanged lines/);
	await click(document.querySelector('[aria-label="Next change"]'));
	assert.equal(document.activeElement.dataset.diffChange, "0");
	// A keystroke in the editor: same identity, different `after`.
	after[24] = "Line 24: be clearer.";
	await rerender(UnifiedDiff, { ...base, after: after.join("\n") });
	assert.ok(
		document.querySelector("[data-diff-gap-hide]"),
		"fold survives typing",
	);
	assert.match(document.body.textContent, /Change 1 of 2/);
	await click(document.querySelector("[data-diff-gap-hide]"));
	assert.ok(document.querySelector("[data-diff-gap]"), "context folded again");
	// A new identity starts over.
	await rerender(UnifiedDiff, {
		...base,
		resetKey: "pp:other",
		after: after.join("\n"),
	});
	assert.doesNotMatch(document.body.textContent, /Change 1 of 2/);
});

/*
 * The Agents page's "Waiting for your approval" summary and row mark (operator
 * report 2026-11-21: the nav badge said 1 and the page showed nothing to do).
 */
const waitingProposal = (over = {}) => ({
	id: "pp_t1",
	kind: "team",
	name: "minervadev",
	label: null,
	operation: "update",
	fields: ["instructions"],
	state: "pending",
	stale: false,
	origin: { trust: "agent" },
	...over,
});
test("summary: hidden with nothing waiting; names kind, record, fields and Review per proposal", async () => {
	await mount(PendingApprovalsSummary, { proposals: [], onReview: () => {} });
	assert.equal(
		document.querySelector('[data-testid="pending-approvals"]'),
		null,
	);
	const reviewed = [];
	await mount(PendingApprovalsSummary, {
		proposals: [waitingProposal()],
		onReview: (p) => reviewed.push(p.id),
	});
	const section = document.querySelector('[data-testid="pending-approvals"]');
	assert.ok(section, "a waiting team proposal is visible");
	assert.ok(bulkButton(), "a lone eligible proposal offers Approve all");
	assert.equal(bulkButton().textContent, "Approve all (1)");
	assert.ok(denyButton(), "a lone proposal offers Deny all");
	assert.equal(denyButton().textContent, "Deny all (1)");
	const text = section.textContent;
	assert.match(text, /Waiting for your approval/);
	assert.match(text, /1 change waiting for your approval/);
	assert.match(text, /minervadev/);
	assert.match(text, /Team\s*·\s*Proposed change/);
	assert.match(text, /Changes: instructions/);
	const review = section.querySelector(
		'[aria-label="Review the proposed change to team minervadev"]',
	);
	await click(review);
	assert.deepEqual(reviewed, ["pp_t1"]);
});
test("summary: stale and create rows say so; beyond three rows it collapses behind Show all", async () => {
	const proposals = [
		waitingProposal({
			id: "a",
			kind: "agent",
			name: "scout",
			operation: "create",
		}),
		waitingProposal({ id: "b", state: "stale", stale: true }),
		waitingProposal({
			id: "c",
			kind: "skill",
			name: "research",
			label: "Research",
		}),
		waitingProposal({ id: "d", kind: "agent", name: "writer" }),
		waitingProposal({ id: "e", kind: "team", name: "content" }),
	];
	await mount(PendingApprovalsSummary, { proposals, onReview: () => {} });
	const rows = () =>
		[...document.querySelectorAll('[data-testid^="pending-approval-"]')].filter(
			(n) => n.tagName === "LI",
		);
	assert.equal(rows().length, 3, "collapsed to three rows");
	assert.match(rows()[0].textContent, /Agent\s*·\s*Proposed new/);
	assert.ok(rows()[1].querySelector('[data-testid="pending-approval-stale"]'));
	assert.match(rows()[1].textContent, /Out of date/);
	assert.match(rows()[2].textContent, /Research/, "core's label is printed");
	assert.match(
		document.querySelector('[data-testid="pending-approvals"] h2').textContent,
		/5 changes waiting for your approval/,
	);
	const more = button("Show all 5");
	assert.equal(more.getAttribute("aria-expanded"), "false");
	await click(more);
	assert.equal(rows().length, 5);
	await click(button("Show fewer"));
	assert.equal(rows().length, 3);
});
test("summary D4: localized bulk footer wraps whole buttons inside card bounds (both groups wrap, inner never shrink-0)", async () => {
	await mount(PendingApprovalsSummary, {
		proposals: [
			waitingProposal({ id: "w1", name: "alpha" }),
			waitingProposal({ id: "w2", name: "beta" }),
		],
		batchSupported: true,
		onReview: () => {},
	});
	const footer = document.querySelector('[data-testid="pending-bulk-actions"]');
	assert.ok(footer);
	const inner = footer.firstElementChild;
	assert.ok(inner);
	const tokens = (el) => new Set(el.className.split(/\s+/));
	assert.ok(tokens(footer).has("flex-wrap"), "outer footer allows wrapping");
	assert.ok(tokens(footer).has("justify-end"), "outer footer right-aligns");
	assert.ok(!tokens(footer).has("ms-auto"), "no ms-auto stagger");
	assert.ok(tokens(inner).has("flex-wrap"), "inner group allows wrapping");
	assert.ok(tokens(inner).has("justify-end"), "inner group right-aligns");
	assert.ok(
		!tokens(inner).has("shrink-0"),
		"inner group never forces past left edge",
	);
	assert.ok(tokens(inner).has("max-w-full"));
	assert.ok(tokens(inner).has("gap-x-2"));
	assert.ok(tokens(inner).has("gap-y-1"));
	assert.ok(
		tokens(bulkButton()).has("whitespace-nowrap"),
		"Approve label never splits",
	);
	assert.ok(
		tokens(denyButton()).has("whitespace-nowrap"),
		"Deny label never splits",
	);
});

const bulkButton = () =>
	document.querySelector('[data-testid="pending-accept-all"]');
const denyButton = () =>
	document.querySelector('[data-testid="pending-deny-all"]');
const lastReceipt = () => require("sonner").toast.getHistory().at(-1);
const batchRows = () => [
	waitingProposal({ id, name: props.name }),
	waitingProposal({ id: "agent", kind: "agent", name: "writer" }),
	waitingProposal({ id: "team", name: "support" }),
	waitingProposal({
		id: "skill",
		kind: "skill",
		name: "research",
		operation: "create",
	}),
];

// Real query observers and decision hooks, sharing the page's two panes. Only
// the desktop bridge is synthetic; the list shrinks on a real invalidation.
function BatchPage({
	draftOpen,
	skills = true,
	panel = false,
	batchSupported = false,
}) {
	const list = useProfileProposals(true);
	const library = useSkillsLibrary(skills);
	return h(
		ProposalReviewGuard,
		{},
		h(PendingApprovalsSummary, {
			proposals: pendingProposals(list.data),
			reviewable: (p) => p.kind !== "skill" || skills,
			batchSupported,
			draftOpen,
			onReview: () => {},
		}),
		panel && h(ProfileProposalPanel, props),
		h("output", {}, library.data?.skills.map((s) => s.name).join(",")),
	);
}

const LIST_KEY = ["desktop", "profile-proposals", "list"];

function batchBridge(rows, beforeAccept, options = {}) {
	const requests = [];
	const records = rows.map((p) => ({
		...p,
		changes: [
			{ field: "instructions", after_text: "Original", format: "text" },
		],
	}));
	const ok = (result) => ({ status: 200, body: { result } });
	let listCalls = 0;
	const listPayload = () => {
		const awaiting = records.filter(
			(p) => p.state === "pending" || p.state === "stale",
		);
		const agent = {};
		const team = {};
		for (const p of awaiting) {
			if (p.kind === "agent") agent[p.name] = (agent[p.name] ?? 0) + 1;
			else if (p.kind === "team") team[p.name] = (team[p.name] ?? 0) + 1;
		}
		return { proposals: awaiting, counts: { agent, team } };
	};
	window.api = {
		desktop: {
			request: async (ask) => {
				requests.push(ask);
				if (ask.op === "profileProposals.list") {
					listCalls += 1;
					const hold = await options.onListRequest?.(listCalls);
					if (hold) return hold;
					return ok(listPayload());
				}
				if (ask.op === "skills.list")
					return ok({
						data: {
							skills: records
								.filter((p) => p.kind === "skill" && p.state === "accepted")
								.map(({ name }) => ({
									name,
									source: "local",
									installed: true,
								})),
						},
					});
				if (ask.op === "profileProposals.batchDecide") {
					const override = await options.beforeBatch?.(ask.decisions);
					if (override) return override;
					const results = [];
					let accepted = 0;
					let rejected = 0;
					let failed = 0;
					for (const d of ask.decisions) {
						const i = records.findIndex((p) => p.id === d.proposalId);
						const failure =
							i >= 0
								? options.batchFailure?.(records[i], d.action)
								: { code: "not_found", message: "Missing", status: 404 };
						if (failure || i < 0) {
							failed += 1;
							results.push({
								proposal_id: d.proposalId,
								ok: false,
								action: d.action,
								state: i >= 0 ? records[i].state : "pending",
								error: failure ?? {
									code: "not_found",
									message: "Missing",
									status: 404,
								},
							});
							continue;
						}
						const nextState = d.action === "accept" ? "accepted" : "rejected";
						records[i] = { ...records[i], state: nextState };
						if (d.action === "accept") accepted += 1;
						else rejected += 1;
						results.push({
							proposal_id: d.proposalId,
							ok: true,
							action: d.action,
							state: nextState,
						});
					}
					return ok({ results, accepted, rejected, failed });
				}
				const index = records.findIndex((p) => p.id === ask.proposalId);
				if (ask.op === "profileProposals.get") return ok(records[index]);
				if (
					(ask.op !== "profileProposals.accept" &&
						ask.op !== "profileProposals.reject") ||
					index < 0
				)
					throw new Error(`Unexpected request ${ask.op}`);
				if (ask.op === "profileProposals.reject") {
					const override = await options.beforeReject?.(records[index]);
					if (override) return override;
					records[index] = { ...records[index], state: "rejected" };
					return ok({ proposal: records[index] });
				}
				const override = await beforeAccept?.(records[index]);
				if (override) return override;
				records[index] = { ...records[index], state: "accepted" };
				return ok({ proposal: records[index] });
			},
		},
	};
	return (op) => requests.filter((ask) => ask.op === op);
}

test("Approve all (batch): ONE batchDecide op, one UUID, one refresh and a receipt after removal", async () => {
	const rows = batchRows();
	const calls = batchBridge(rows);
	await mount(BatchPage, { batchSupported: true });
	const list = document.querySelector('[data-testid="pending-approvals-list"]');
	assert.equal(list.children.length, 3);
	assert.equal(list.contains(bulkButton()), false);
	assert.equal(bulkButton().textContent, "Approve all (4)");
	await click(bulkButton());
	const batches = calls("profileProposals.batchDecide");
	assert.equal(
		batches.length,
		1,
		"exactly one batch IPC op for four proposals",
	);
	assert.equal(calls("profileProposals.accept").length, 0);
	const batch = batches[0];
	assert.match(
		batch.requestId,
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
	);
	assert.deepEqual(
		batch.decisions,
		rows.map((p) => ({ proposalId: p.id, action: "accept" })),
	);
	assert.deepEqual(Object.keys(batch).sort(), ["decisions", "op", "requestId"]);
	assert.equal(
		calls("profileProposals.list").length,
		2,
		"one settle refetch, not N",
	);
	assert.equal(calls("skills.list").length, 2);
	assert.equal(
		document.querySelector('[data-testid="pending-approvals"]'),
		null,
	);
	assert.equal(document.querySelector("output").textContent, "research");
	assert.equal(lastReceipt().title, "Accepted 4 changes.");
});

test("Approve all / Deny all eligibility: untrusted included, stale only in Deny, unsupported/partial truth", async () => {
	const calls = batchBridge(
		[
			...batchRows(),
			waitingProposal({ id: "stale-state", state: "stale" }),
			waitingProposal({ id: "stale-flag", stale: true }),
			waitingProposal({ id: "relayed", origin: { trust: "untrusted" } }),
			waitingProposal({ id: "old", state: "superseded" }),
		],
		undefined,
		{
			batchFailure: (p, action) =>
				p.id === "agent" && action === "accept"
					? { code: "profile_proposal_stale", message: "Changed", status: 409 }
					: undefined,
		},
	);
	await mount(BatchPage, { skills: false, batchSupported: true });
	// Approve-eligible: id, agent, team, relayed (untrusted). Stale & unreviewable skill excluded.
	assert.equal(bulkButton().textContent, "Approve all (4)");
	// Deny-eligible: those four plus stale-state & stale-flag (skill unreviewable).
	assert.equal(denyButton().textContent, "Deny all (6)");
	const showAll = document.querySelector(
		'[data-testid="pending-approvals"] button[aria-expanded]',
	);
	assert.ok(showAll, "Show all collapse control present");
	assert.match(showAll.textContent, /^Show all \d+$/);

	await click(bulkButton());
	const batches = calls("profileProposals.batchDecide");
	assert.equal(batches.length, 1);
	assert.deepEqual(
		batches[0].decisions.map((d) => d.proposalId),
		[id, "agent", "team", "relayed"],
		"batch carries untrusted relayed and excludes stale/unreviewable/terminal",
	);
	assert.equal(calls("profileProposals.accept").length, 0);
	assert.equal(
		calls("profileProposals.list").length,
		2,
		"refetched truth once on settle",
	);
	assert.equal(lastReceipt().type, "warning");
	assert.ok(lastReceipt().title.startsWith("Confirmed 3 of 4 changes."));
	// The item core refused (`agent`) reappeared on refetch; decided ones did not.
	const cached = client.getQueryData(LIST_KEY);
	const remainingIds = cached.proposals.map((p) => p.id);
	assert.ok(
		remainingIds.includes("agent"),
		"refused item restored from server truth",
	);
	assert.ok(
		!remainingIds.includes("relayed"),
		"untrusted item approved and removed",
	);
	assert.ok(
		remainingIds.includes("stale-state") && remainingIds.includes("stale-flag"),
	);
});

test("Deny all (batch): ONE batchDecide reject call includes stale + untrusted, Denied receipt", async () => {
	const rows = [
		waitingProposal({
			id: "u1",
			origin: { trust: "untrusted" },
			name: "alpha",
		}),
		waitingProposal({
			id: "u2",
			origin: { trust: "untrusted" },
			name: "beta",
			kind: "agent",
		}),
		waitingProposal({ id: "s1", state: "pending", stale: true }),
		waitingProposal({ id: "s2", state: "stale", stale: true }),
	];
	const calls = batchBridge(rows);
	await mount(BatchPage, { batchSupported: true });
	assert.equal(
		bulkButton().textContent,
		"Approve all (2)",
		"u1 and u2 are non-stale",
	);
	// u1 and u2 plus the two stale rows can all be rejected.
	assert.equal(denyButton().textContent, "Deny all (4)");
	await click(denyButton());
	const batches = calls("profileProposals.batchDecide");
	assert.equal(batches.length, 1, "ONE batch op for all four rejections");
	assert.equal(calls("profileProposals.reject").length, 0);
	assert.deepEqual(
		batches[0].decisions,
		rows.map((p) => ({ proposalId: p.id, action: "reject" })),
	);
	assert.equal(calls("profileProposals.list").length, 2);
	assert.equal(
		document.querySelector('[data-testid="pending-approvals"]'),
		null,
	);
	assert.equal(lastReceipt().title, "Denied 4 changes.", "full-deny toast");
});

test("Deny all: stale-only queue hides Approve and partial failure warns and refetches truth", async () => {
	const staleRows = [
		waitingProposal({ id: "s1", state: "pending", stale: true }),
		waitingProposal({ id: "s2", state: "stale", stale: true }),
	];
	const staleCalls = batchBridge(staleRows);
	await mount(BatchPage, { batchSupported: true });
	assert.equal(
		bulkButton(),
		null,
		"stale-only queue has no approve-eligible items",
	);
	assert.equal(denyButton().textContent, "Deny all (2)");
	await click(denyButton());
	assert.equal(staleCalls("profileProposals.batchDecide").length, 1);
	assert.equal(lastReceipt().title, "Denied 2 changes.");

	// Partial deny: one rejected, one refused -> warning toast and refused row restored.
	const rows = [
		waitingProposal({ id: "u1", origin: { trust: "untrusted" } }),
		waitingProposal({ id: "s1", state: "pending", stale: true }),
		waitingProposal({ id: "s2", state: "stale", stale: true }),
	];
	const calls = batchBridge(rows, undefined, {
		batchFailure: (p) =>
			p.id === "s1"
				? {
						code: "profile_proposal_not_pending",
						message: "Already settled",
						status: 409,
					}
				: undefined,
	});
	await mount(BatchPage, { batchSupported: true });
	assert.equal(bulkButton().textContent, "Approve all (1)");
	assert.equal(denyButton().textContent, "Deny all (3)");
	await click(denyButton());
	assert.equal(calls("profileProposals.batchDecide").length, 1);
	assert.equal(lastReceipt().type, "warning");
	assert.ok(lastReceipt().title.startsWith("Denied 2 of 3 changes."));
	assert.deepEqual(
		client.getQueryData(LIST_KEY).proposals.map((p) => p.id),
		["s1"],
		"refused stale row reappeared from server refetch, decided ones stayed gone",
	);
});

test("Approve all optimistic cache: proposals and counts drop to 0 before refetch resolves", async () => {
	const names = [
		"minervaplatformdev",
		"Minerva Development Team",
		"Pergamon Platform",
		"lopdev",
		"research-team",
	];
	const rows = names.map((name, i) =>
		waitingProposal({
			id: `pp_${String(i + 1).padStart(16, "0")}`,
			name,
			label: name,
			origin: { trust: "untrusted" },
			created_at: 1000 + i,
		}),
	);
	const gate = Promise.withResolvers();
	const calls = batchBridge(rows, undefined, {
		onListRequest: (n) => (n === 2 ? gate.promise : undefined),
	});
	await mount(BatchPage, { batchSupported: true });
	assert.equal(calls("profileProposals.list").length, 1);
	assert.equal(bulkButton().textContent, "Approve all (5)");
	assert.equal(
		bulkButton().title.includes("untrusted"),
		true,
		"untrusted tooltip",
	);
	try {
		await act(async () => {
			bulkButton().click();
			for (let i = 0; i < 10; i++) await flush();
		});
		assert.equal(calls("profileProposals.batchDecide").length, 1);
		assert.equal(
			calls("profileProposals.list").length,
			2,
			"one settle refetch started and held in flight",
		);
		const cached = client.getQueryData(LIST_KEY);
		assert.deepEqual(
			cached.proposals,
			[],
			"optimistic cache dropped all 5 before refetch",
		);
		assert.deepEqual(cached.counts.team, {}, "counts map dropped too");
		assert.ok(
			document.querySelector('[data-testid="pending-approvals"]') === null,
			"summary unmounted immediately while refetch is still pending",
		);
	} finally {
		await act(async () => {
			gate.resolve({
				status: 200,
				body: { result: { proposals: [], counts: {} } },
			});
			await flush();
		});
	}
	for (let i = 0; i < 4; i++) await act(flush);
	assert.equal(lastReceipt().title, "Accepted 5 changes.");
});

test("Fallback without profile_proposal_batch: per-item accept/reject loop includes untrusted", async () => {
	const rows = [
		waitingProposal({ id: "u1", origin: { trust: "untrusted" }, name: "one" }),
		waitingProposal({ id: "u2", origin: { trust: "untrusted" }, name: "two" }),
		waitingProposal({ id: "a1", origin: { trust: "agent" }, name: "three" }),
	];
	const calls = batchBridge(rows);
	await mount(BatchPage, { batchSupported: false });
	assert.equal(bulkButton().textContent, "Approve all (3)");
	await click(bulkButton());
	assert.equal(calls("profileProposals.batchDecide").length, 0);
	assert.deepEqual(
		calls("profileProposals.accept").map((ask) => ask.proposalId),
		["u1", "u2", "a1"],
		"fallback accept loop includes untrusted proposals",
	);
	assert.equal(lastReceipt().title, "Accepted 3 changes.");

	// Fresh fallback mount for Deny all: stale + untrusted included via reject.
	const denyRows = [
		waitingProposal({ id: "d1", origin: { trust: "untrusted" }, name: "one" }),
		waitingProposal({ id: "d2", state: "stale", stale: true, name: "two" }),
	];
	const dCalls = batchBridge(denyRows);
	await mount(BatchPage, { batchSupported: false });
	await click(denyButton());
	assert.equal(dCalls("profileProposals.batchDecide").length, 0);
	assert.deepEqual(
		dCalls("profileProposals.reject").map((ask) => ask.proposalId),
		["d1", "d2"],
	);
	assert.equal(lastReceipt().title, "Denied 2 changes.");
});

test("Feed invalidation: profile_proposals frame refetches list, ignores other frames, ref-counts one subscription", async () => {
	const listeners = new Set();
	let subscribeCalls = 0;
	let unsubscribeCalls = 0;
	window.api = {
		desktop: {
			request: async (ask) => {
				if (ask.op === "profileProposals.list")
					return {
						status: 200,
						body: {
							result: { proposals: [], counts: { agent: {}, team: {} } },
						},
					};
				if (ask.op === "skills.list")
					return { status: 200, body: { result: { data: { skills: [] } } } };
				throw new Error(`Unexpected request ${ask.op}`);
			},
			feed: {
				subscribe: (cb) => {
					subscribeCalls += 1;
					listeners.add(cb);
					return () => {
						unsubscribeCalls += 1;
						listeners.delete(cb);
					};
				},
			},
		},
	};
	// Count reads by wrapping request once (test-local recorder).
	let reads = 0;
	const innerRequest = window.api.desktop.request;
	window.api.desktop.request = async (ask) => {
		if (ask.op === "profileProposals.list") reads += 1;
		return innerRequest(ask);
	};

	function FeedConsumer({ tag }) {
		const q = useProfileProposals(true);
		return h(
			"div",
			{ "data-testid": `feed-${tag}` },
			q.data ? `count:${pendingProposals(q.data).length}` : "loading",
		);
	}
	function TwoFeeds({ showSecond = true }) {
		return h(
			React.Fragment,
			null,
			h(FeedConsumer, { tag: "a" }),
			showSecond ? h(FeedConsumer, { tag: "b" }) : null,
		);
	}
	await mount(TwoFeeds, {});
	assert.equal(subscribeCalls, 1, "N hook consumers share ONE feed listener");
	const initialReads = reads;
	assert.ok(initialReads >= 1);

	await act(async () => {
		for (const cb of [...listeners])
			cb({
				type: "notifications",
				epoch: "e",
				seq: 1,
				payload: { revision: 1 },
			});
		await flush();
	});
	for (let i = 0; i < 3; i++) await act(flush);
	assert.equal(
		reads,
		initialReads,
		"non-proposal frame does not refetch proposals",
	);

	await act(async () => {
		for (const cb of [...listeners])
			cb({
				type: "profile_proposals",
				epoch: "e",
				seq: 2,
				payload: { changed: true },
			});
		await flush();
	});
	for (let i = 0; i < 4; i++) await act(flush);
	assert.ok(
		reads > initialReads,
		"profile_proposals frame refetched active list",
	);

	await rerender(TwoFeeds, { showSecond: false });
	assert.equal(
		unsubscribeCalls,
		0,
		"still one mounted consumer, stays subscribed",
	);
	await act(async () => root.render(null));
	assert.equal(unsubscribeCalls, 1, "last consumer unmount unsubscribes feed");
	assert.equal(listeners.size, 0);
});

test("Approve all: protects both drafts, blocks double presses and single decisions, and never adds late arrivals", async () => {
	const held = Promise.withResolvers();
	const rows = batchRows();
	const calls = batchBridge(rows, () => held.promise);
	await mount(BatchPage, {
		draftOpen: true,
		panel: true,
		batchSupported: false,
	});
	assert.ok(bulkButton().disabled);
	assert.ok(denyButton().disabled);
	await rerender(BatchPage, {
		draftOpen: false,
		panel: true,
		batchSupported: false,
	});
	await click(button("Edit & accept"));
	await typeDraft("Keep this draft");
	assert.ok(bulkButton().disabled);
	await click(bulkButton());
	assert.equal(document.querySelector("textarea").value, "Keep this draft");
	assert.equal(calls("profileProposals.accept").length, 0);
	await click(button("Cancel editing"));
	try {
		await act(async () => {
			bulkButton().click();
			bulkButton().click();
			button("Reject").click();
			await flush();
		});
		// Optimistic removal may unmount the emptied summary; if still mounted,
		// both bulk and single controls stay disabled.
		assert.ok(!bulkButton() || bulkButton().disabled);
		assert.ok(!denyButton() || denyButton().disabled);
		for (const text of ["Accept", "Reject", "Edit & accept"]) {
			const control = button(text);
			if (control) assert.ok(control.disabled);
		}
		assert.equal(calls("profileProposals.accept").length, 1);
		assert.equal(calls("profileProposals.reject").length, 0);
		await act(async () => {
			client.setQueryData(["desktop", "profile-proposals", "list"], {
				proposals: [
					...rows.map((p) => (p.id === "team" ? { ...p, stale: true } : p)),
					waitingProposal({ id: "arrival" }),
				],
				counts: {},
			});
			await flush();
		});
		assert.ok(
			document.querySelector(
				'[data-testid="pending-approvals"] button[aria-expanded]',
			),
		);
	} finally {
		await act(async () => {
			held.resolve();
			await flush();
		});
	}
	assert.deepEqual(
		calls("profileProposals.accept").map((ask) => ask.proposalId),
		rows.map((p) => p.id),
		"exact click-time snapshot decided in order; mid-flight arrival never added",
	);
});

test("Approve all: cannot race a single decision; lone remaining eligible still shows Approve all (1)", async () => {
	const held = Promise.withResolvers();
	const calls = batchBridge(batchRows().slice(0, 2), () => held.promise);
	await mount(BatchPage, { panel: true, batchSupported: true });
	try {
		await act(async () => {
			button("Accept").click();
			bulkButton().click();
			await flush();
		});
		assert.ok(bulkButton().disabled);
		assert.ok(denyButton().disabled);
		assert.equal(calls("profileProposals.accept").length, 1);
		assert.equal(calls("profileProposals.batchDecide").length, 0);
	} finally {
		await act(async () => {
			held.resolve();
			await flush();
		});
	}
	for (let i = 0; i < 4; i++) await act(flush);
	assert.equal(calls("profileProposals.accept").length, 1);
	assert.ok(
		bulkButton(),
		"lone remaining eligible item still shows Approve all",
	);
	assert.equal(bulkButton().textContent, "Approve all (1)");
	assert.equal(denyButton().textContent, "Deny all (1)");
});

test("row mark: draws the accent count with words for a screen reader, nothing at zero", async () => {
	await mount(PendingProposalMark, { count: 0, kind: "team" });
	assert.equal(
		document.querySelector('[data-testid="roster-row-pending"]'),
		null,
	);
	await mount(PendingProposalMark, { count: 2, kind: "team" });
	const mark = document.querySelector('[data-testid="roster-row-pending"]');
	assert.ok(mark.querySelector("[data-attention-badge]"));
	assert.equal(
		mark.querySelector("[data-attention-badge]").getAttribute("aria-hidden"),
		"true",
	);
	assert.match(mark.textContent, /2 changes waiting for your approval/);
});

/* PR #2026 round 1 remediation. */
test("summary: Review names kind and operation; the open proposal is current; stale leads the fields line (D4/U4, D6, D3)", async () => {
	await mount(PendingApprovalsSummary, {
		proposals: [
			waitingProposal({
				id: "a",
				kind: "agent",
				name: "press",
				operation: "create",
			}),
			waitingProposal({ id: "b", kind: "team", name: "helpdesk" }),
			waitingProposal({
				id: "c",
				kind: "agent",
				name: "helpdesk",
				state: "stale",
				stale: true,
			}),
		],
		currentProposalId: "b",
		onReview: () => {},
	});
	const labels = [
		...document.querySelectorAll('[data-testid="pending-approvals"] button'),
	]
		.map((n) => n.getAttribute("aria-label"))
		.filter(Boolean);
	assert.deepEqual(labels, [
		"Review the proposed new agent press",
		"Review the proposed change to team helpdesk",
		"Review the proposed change to agent helpdesk",
	]);
	const row = (rid) =>
		document.querySelector(`[data-testid="pending-approval-${rid}"]`);
	assert.equal(row("b").getAttribute("aria-current"), "true");
	assert.match(row("b").className, /bg-row-selected/);
	assert.equal(row("a").getAttribute("aria-current"), null);
	// The badge no longer ends the "Agent · Proposed change" line (it wrapped
	// there); it leads the fields line, which truncates beside it.
	const stale = row("c").querySelector(
		'[data-testid="pending-approval-stale"]',
	);
	assert.equal(stale.parentElement.tagName, "DIV");
	assert.match(
		stale.parentElement.textContent,
		/Out of date\s*Changes: instructions/,
	);
	assert.doesNotMatch(
		row("c").querySelector("p.flex-wrap").textContent,
		/Out of date/,
	);
});
test("summary: bounded, the list scrolls inside it (D1/U3)", async () => {
	await mount(PendingApprovalsSummary, {
		proposals: [waitingProposal()],
		onReview: () => {},
	});
	const section = document.querySelector('[data-testid="pending-approvals"]');
	assert.match(section.className, /max-h-\[36%\]/);
	assert.match(section.className, /min-h-0/);
	const list = document.querySelector('[data-testid="pending-approvals-list"]');
	assert.match(list.className, /overflow-y-auto/);
	assert.match(list.className, /min-h-0/);
});

test("summary D1/D2: 1-row bulk footer + persistent untrusted note with aria-describedby only when untrusted in Approve", async () => {
	const untrusted = [
		waitingProposal({
			id: "u1",
			origin: { trust: "untrusted" },
			name: "alpha",
		}),
		waitingProposal({
			id: "u2",
			origin: { trust: "untrusted" },
			name: "beta",
			kind: "agent",
		}),
		waitingProposal({
			id: "u3",
			state: "stale",
			stale: true,
			origin: { trust: "untrusted" },
			name: "stale-u",
		}),
	];
	await mount(PendingApprovalsSummary, {
		proposals: [
			...untrusted,
			waitingProposal({ id: "t1", origin: { trust: "agent" }, name: "gamma" }),
		],
		batchSupported: true,
		onReview: () => {},
	});
	const footer = document.querySelector('[data-testid="pending-bulk-actions"]');
	assert.ok(footer, "bulk footer container rendered");
	assert.match(footer.className, /flex-wrap/);
	assert.match(bulkButton().className, /whitespace-nowrap/);
	assert.match(denyButton().className, /whitespace-nowrap/);
	const note = document.querySelector('[data-testid="pending-untrusted-note"]');
	assert.ok(note, "persistent untrusted note visible");
	assert.equal(note.textContent, "Includes untrusted-origin changes");
	assert.ok(note.id.length > 0);
	assert.equal(
		bulkButton().getAttribute("aria-describedby"),
		note.id,
		"Approve all describes untrusted note",
	);
	assert.equal(denyButton().getAttribute("aria-describedby"), null);
	// Approve count excludes stale untrusted (u3), Deny includes all four.
	assert.equal(bulkButton().textContent, "Approve all (3)");
	assert.equal(denyButton().textContent, "Deny all (4)");
	const showAll = document.querySelector(
		'[data-testid="pending-approvals"] button[aria-expanded]',
	);
	assert.ok(showAll, "Show all control still rendered for overflow");
	assert.equal(
		footer.contains(showAll),
		false,
		"Show all sits outside bulk footer so footer stays one row",
	);

	// All-trusted queue: no note, no aria-describedby.
	await rerender(PendingApprovalsSummary, {
		proposals: [
			waitingProposal({ id: "a1", origin: { trust: "agent" }, name: "one" }),
			waitingProposal({ id: "a2", origin: { trust: "local" }, name: "two" }),
		],
		batchSupported: true,
		onReview: () => {},
	});
	assert.ok(
		document.querySelector('[data-testid="pending-untrusted-note"]') === null,
		"no untrusted note on all-trusted queue",
	);
	assert.equal(bulkButton().getAttribute("aria-describedby"), null);

	// Untrusted ONLY on stale rows (not in Approve eligibility): note must NOT render.
	await rerender(PendingApprovalsSummary, {
		proposals: [
			waitingProposal({
				id: "su1",
				state: "stale",
				stale: true,
				origin: { trust: "untrusted" },
				name: "stale-only",
			}),
			waitingProposal({ id: "t2", origin: { trust: "agent" }, name: "fresh" }),
		],
		batchSupported: true,
		onReview: () => {},
	});
	assert.ok(
		document.querySelector('[data-testid="pending-untrusted-note"]') === null,
		"stale-only untrusted is not approved in bulk so no note",
	);
	assert.equal(bulkButton().getAttribute("aria-describedby"), null);
	assert.equal(
		denyButton().textContent,
		"Deny all (2)",
		"Deny all still includes stale untrusted",
	);
});
test("summary: a proposal the page cannot open says so instead of a dead Review (R5/U2/D2)", async () => {
	const reviewed = [];
	await mount(PendingApprovalsSummary, {
		proposals: [
			waitingProposal({ id: "s", kind: "skill", name: "research-brief" }),
			waitingProposal({ id: "t" }),
		],
		reviewable: (p) => p.kind !== "skill",
		onReview: (p) => reviewed.push(p.id),
	});
	const skillRow = document.querySelector('[data-testid="pending-approval-s"]');
	assert.equal(
		skillRow.querySelector("button"),
		null,
		"no Review that goes nowhere",
	);
	assert.match(
		skillRow.querySelector('[data-testid="pending-approval-unreviewable"]')
			.textContent,
		/Update Local Operator to review skill changes here/,
	);
	// Still counted: the total matches the nav badge, which counts every kind.
	assert.match(
		document.querySelector('[data-testid="pending-approvals"] h2').textContent,
		/2 changes waiting for your approval/,
	);
	await click(
		document.querySelector('[data-testid="pending-approval-t"] button'),
	);
	assert.deepEqual(reviewed, ["t"]);
});
test("panel reveal: a row click scrolls without stealing focus; Review focuses, and again on a repeat (U5, R3)", async () => {
	const scrolled = [];
	const proto = dom.window.HTMLElement.prototype;
	const original = proto.scrollIntoView;
	proto.scrollIntoView = function () {
		scrolled.push(this.getAttribute("data-proposal-id"));
	};
	try {
		bridge();
		const outside = document.createElement("button");
		document.body.append(outside);
		outside.focus();
		await mount(ProfileProposalPanel, {
			...props,
			proposalId: id,
			reveal: { id, request: 1, focus: false },
		});
		assert.deepEqual(scrolled, [id], "the card is brought into view");
		assert.equal(
			document.activeElement,
			outside,
			"focus stays where the click left it",
		);
		await rerender(ProfileProposalPanel, {
			...props,
			proposalId: id,
			reveal: { id, request: 2, focus: true },
		});
		const heading = document.querySelector(`[data-proposal-id="${id}"] h3`);
		assert.equal(
			document.activeElement,
			heading,
			"Review moves focus to the card",
		);
		// Same proposal, same URL: only the nonce changes. Before the fix this
		// re-render changed nothing and the click was a silent no-op.
		outside.focus();
		await rerender(ProfileProposalPanel, {
			...props,
			proposalId: id,
			reveal: { id, request: 3, focus: true },
		});
		assert.equal(document.activeElement, heading);
		assert.equal(scrolled.length, 3);
		outside.remove();
	} finally {
		proto.scrollIntoView = original;
	}
});
// Mirror the page's root transition with the real hooks and panel, not a
// pre-seeded success cache: detail starts refused, mutation changes the store,
// and only invalidation/refetch can make the created skill visible.
function SkillCreateLanding({ observed }) {
	const name = "research-brief";
	const library = useSkillsLibrary(true);
	const detail = useSkillDetail(name, true);
	const names = library.data?.skills.map((row) => row.name);
	const proposed = useIsProposedNew(
		"skill",
		name,
		names,
		true,
		id,
		Boolean(detail.data?.skill_detail),
	);
	const exists = names?.includes(name);
	const state = proposed
		? "proposal"
		: exists && detail.data?.skill_detail
			? "created"
			: detail.isError
				? "missing"
				: "loading";
	observed.push(state);
	return h(
		"div",
		{},
		h("nav", { "data-testid": "skill-roster" }, names?.join(",")),
		proposed
			? h(ProposedNewPane, { kind: "skill", name, proposalId: id })
			: state === "created"
				? h(
						"article",
						{ "data-testid": "created-skill" },
						detail.data.detail,
						h(ProfileProposalPanel, {
							kind: "skill",
							name,
							enabled: true,
							proposalId: id,
						}),
					)
				: h("output", {}, state),
	);
}

for (const [action, initialDetailInFlight, finding] of [
	["Accept", false, "R7"],
	["Reject", false, "R7"],
	["Accept", true, "R8"],
]) {
	const initialDetail = initialDetailInFlight ? "in flight" : "refused";
	test(`skill create: ${action} settles with initial detail ${initialDetail} (${finding})`, async () => {
		const calls = bridge({
			kind: "skill",
			name: "research-brief",
			operation: "create",
		});
		const request = window.api.desktop.request;
		let created = false;
		let releaseDetail;
		const detailReady = new Promise((resolve) => {
			releaseDetail = resolve;
		});
		let releaseInitialDetail;
		const initialDetailReady = new Promise((resolve) => {
			releaseInitialDetail = resolve;
		});
		const skillReads = [];
		window.api.desktop.request = async (ask) => {
			if (ask.op !== "skills.list") {
				const answer = await request(ask);
				if (ask.op === "profileProposals.accept") created = true;
				return answer;
			}
			skillReads.push({ name: ask.name, created });
			if (created && ask.name) await detailReady;
			if (ask.name && !created) {
				// The server already saw the missing skill; only delivery of its
				// answer is delayed. Accept must not turn this read into a 200.
				if (initialDetailInFlight) await initialDetailReady;
				return {
					status: 404,
					body: {
						detail: { code: "skill_not_found", message: "Missing skill" },
					},
				};
			}
			const row = { name: "research-brief", source: "local", installed: true };
			return {
				status: 200,
				body: {
					result: {
						data: {
							skills: created ? [row] : [],
							...(ask.name
								? { detail: "Created skill body", skill_detail: row }
								: {}),
						},
					},
				},
			};
		};
		const observed = [];
		await mount(SkillCreateLanding, { observed });
		const skillDetailKey = ["desktop", "skills", "library", "research-brief"];
		const initial = client.getQueryState(skillDetailKey);
		if (initialDetailInFlight) {
			assert.equal(initial.status, "pending");
			assert.equal(initial.fetchStatus, "fetching");
			assert.equal(initial.data, undefined);
			assert.ok(skillReads.some((read) => !read.created && read.name));
		} else {
			assert.ok(initial.error, "precondition: detail cached a genuine 404");
		}
		assert.ok(document.querySelector('[data-testid="proposed-new-pane"]'));
		observed.length = 0;
		await click(button(action));
		for (let i = 0; i < 6; i++) await act(flush);
		if (action === "Accept") {
			assert.match(
				document.querySelector('[data-testid="skill-roster"]').textContent,
				/research-brief/,
			);
			assert.ok(
				document.querySelector('[data-testid="proposed-new-pane"]'),
				"fast roster/slow detail keeps the acknowledgement visible",
			);
			assert.match(document.body.textContent, /Applied the proposed change/);
		}
		// Deliver the stale pre-Accept 404 only after the roster and decision
		// have settled; the newly requested detail is still held back.
		if (initialDetailInFlight) {
			await act(async () => {
				releaseInitialDetail();
				await flush();
			});
			assert.equal(
				client.getQueryState(skillDetailKey).fetchStatus,
				"fetching",
				`fresh detail must still be in flight after the old 404: ${JSON.stringify(skillReads)}`,
			);
		}
		await act(async () => {
			releaseDetail();
			await flush();
		});
		for (let i = 0; i < 6; i++) await act(flush);
		assert.equal(
			calls.filter(
				(ask) => ask.op === `profileProposals.${action.toLowerCase()}`,
			).length,
			1,
		);
		assert.deepEqual(
			client.getQueryData(["desktop", "profile-proposals", "list"]).proposals,
			[],
		);
		assert.ok(
			!observed.includes("missing"),
			`no missing-skill flash: ${observed}`,
		);
		if (action === "Accept") {
			assert.match(
				document.querySelector('[data-testid="skill-roster"]').textContent,
				/research-brief/,
			);
			assert.match(
				document.querySelector('[data-testid="created-skill"]').textContent,
				/Created skill body/,
			);
			assert.ok(
				skillReads.some((read) => read.created && !read.name),
				"roster refetched after creation",
			);
			assert.ok(
				skillReads.some((read) => read.created && read.name),
				"named detail refetched after creation",
			);
			assert.match(document.body.textContent, /Applied the proposed change/);
			assert.ok(
				document
					.querySelector('[data-testid="created-skill"]')
					.contains(document.activeElement),
				"focus lands in the created skill's routed decision panel",
			);
		} else {
			assert.ok(
				document.querySelector('[data-testid="proposed-new-pane"]'),
				"rejection retains its acknowledgement root",
			);
			assert.match(document.body.textContent, /Rejected the proposed change/);
			assert.equal(document.activeElement.tagName, "OUTPUT");
			assert.match(
				document.activeElement.textContent,
				/Rejected the proposed change/,
			);
			assert.equal(
				document.querySelector('[data-testid="skill-roster"]').textContent,
				"",
			);
		}
	});
}

test("skill create: the proposed-new pane offers Accept/Reject for a skill (R2/U1)", async () => {
	bridge({ kind: "skill", name: "research-brief", operation: "create" });
	await mount(ProposedNewPane, {
		kind: "skill",
		name: "research-brief",
		proposalId: id,
	});
	const pane = document.querySelector('[data-testid="proposed-new-pane"]');
	assert.ok(pane, "the review pane renders for a skill");
	assert.match(pane.querySelector("h2").textContent, /research-brief/);
	assert.ok(
		pane.querySelector(`[data-proposal-id="${id}"]`),
		"the proposal card is shown",
	);
	assert.ok(button("Accept"), "Accept is offered");
	assert.ok(button("Reject"), "Reject is offered");
});
