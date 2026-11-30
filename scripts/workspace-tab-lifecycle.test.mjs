import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/#/chat",
});
for (const [key, value] of Object.entries({
	window: dom.window,
	document: dom.window.document,
	localStorage: dom.window.localStorage,
	IS_REACT_ACT_ENVIRONMENT: true,
})) {
	Object.defineProperty(globalThis, key, { value, configurable: true });
}
after(() => dom.window.close());
const require = createRequire(import.meta.url);
const { createElement, act, startTransition } = require("react");
const { createRoot } = require("react-dom/client");

// Use the same store actions and navigation rule as the renderer. Only the
// transport and the route's React subscription are replaced by fixture inputs.
const bundle = await build({
	stdin: {
		contents: `
			export {useWorkspaceTabs} from './src/renderer/src/features/chat/components/use-workspace-tabs';
			export {openConversation} from './src/renderer/src/features/chat/open-conversation';
			export {dictatedSends, resetDictatedSendsForTests} from './src/renderer/src/features/chat/dictated-send';
			export {useCanonicalSessionsStore} from './src/renderer/src/shared/store/canonical-sessions-store';
			export {useConversationInputStore} from './src/renderer/src/shared/store/conversation-input-store';
			export {useUiPreferencesStore} from './src/renderer/src/shared/store/ui-preferences-store';
			export {WORKSPACE_INACTIVE_MS} from './src/renderer/src/features/chat/workspace-tab-cleanup';
			export {desktopEndpoint, desktopRequestSchema} from './src/shared/desktop-contract';
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	packages: "external",
	jsx: "automatic",
	tsconfig: "tsconfig.app.json",
	define: { "import.meta.env": "{}" },
	loader: { ".css": "empty", ".svg": "text", ".png": "dataurl" },
	write: false,
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
	require,
	module,
	module.exports,
);
const {
	useWorkspaceTabs,
	openConversation,
	dictatedSends,
	resetDictatedSendsForTests,
	useCanonicalSessionsStore: canonical,
	useConversationInputStore: composer,
	useUiPreferencesStore: preferences,
	WORKSPACE_INACTIVE_MS,
	desktopEndpoint,
	desktopRequestSchema,
} = module.exports;
const A = "000000aaaaaa";
const B = "000000bbbbbb";
const C = "000000cccccc";
const navigate = (path) => {
	// replaceState also makes the URL visible inside the same action and emits no
	// browser event on its own, like a same-document router write.
	dom.window.history.replaceState({}, "", `#${path}`);
};
let current;
/*
 * `realDraft` swaps the no-op draft start for the page's own (`stage(undefined,
 * true)` in chat-page.tsx: stage a fresh draft, then route to /chat), for the
 * tests that assert the no-survivor fallback lands on a real draft.
 */
const pageStartDraft = () => {
	canonical.getState().stageDraft(undefined, true);
	navigate("/chat");
};
function Fixture({ feedAvailable, realDraft }) {
	current = useWorkspaceTabs(
		navigate,
		realDraft ? pageStartDraft : () => {},
		feedAvailable,
	);
	return createElement(
		"output",
		{},
		current.tabs.map((tab) => tab.target.id).join(","),
	);
}
const ids = () => current.tabs.map((tab) => tab.target.id);
const find = (id) => current.tabs.find((tab) => tab.target.id === id);
const tabSnapshot = () => {
	const key = preferences.persist.getOptions().name;
	const saved = JSON.parse(dom.window.localStorage.getItem(key)).state
		.workspaceTabs;
	assert.deepEqual(saved, preferences.getState().workspaceTabs);
	return {
		rendered: dom.window.document
			.querySelector("output")
			.textContent.split(","),
		saved: saved.map(({ id }) => id),
	};
};

async function mount(
	t,
	{
		feedAvailable = false,
		ids: open = [A, B],
		rows = [],
		drafts = {},
		input = {},
		pins = [],
		realDraft = false,
	} = {},
) {
	canonical.setState({
		sessions: rows,
		forgotten: {},
		drafts,
		statusUnavailable: [],
	});
	canonical.getState().setActiveSession(A);
	composer.setState({ inputByConversation: input });
	preferences.setState({
		workspaceTabs: open.map((id) => ({ id, pinned: pins.includes(id) })),
		workspaceAutoClose: false,
	});
	navigate(`/chat/${A}`);
	const root = createRoot(dom.window.document.getElementById("root"));
	t.after(() => act(() => root.unmount()));
	await act(() =>
		root.render(createElement(Fixture, { feedAvailable, realDraft })),
	);
}

test("active close waits for its own candidate's positive snapshot", async (t) => {
	await mount(t);
	await act(() => current.close(find(A)));
	assert.equal(dom.window.location.hash, `#/chat/${B}`);
	assert.equal(canonical.getState().validatingSessionId, B);
	assert.deepEqual(ids(), [A, B]);
	await act(() => canonical.getState().confirmSessionLive(A));
	assert.deepEqual(ids(), [A, B]);
	await act(() => canonical.getState().confirmSessionLive(B));
	assert.deepEqual(ids(), [B]);
});

test("a same-target native selection cancels the close, even before it writes the URL", async (t) => {
	await mount(t);
	await act(() => current.close(find(A)));
	await act(() => canonical.getState().setActiveSession(B));
	assert.equal(canonical.getState().validatingSessionId, null);
	assert.deepEqual(ids(), [A, B]);
	await act(() => canonical.getState().confirmSessionLive(B));
	assert.deepEqual(ids(), [A, B]);
});

test("late confirmation after a replacement switch, a route departure, or a 404 does not close the outgoing tab", async (t) => {
	await mount(t, { ids: [A, B, C] });
	await act(() => current.close(find(A)));
	await act(() => openConversation(navigate, C));
	await act(() => openConversation(navigate, B));
	await act(() => canonical.getState().confirmSessionLive(B));
	assert.deepEqual(ids(), [A, B, C]);

	await act(() => openConversation(navigate, A));
	await act(() => current.close(find(A)));
	await act(() => {
		navigate("/settings");
		dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
		navigate(`/chat/${B}`);
		canonical.getState().confirmSessionLive(B);
	});
	assert.deepEqual(ids(), [A, B, C]);

	await act(() => openConversation(navigate, A));
	await act(() => current.close(find(A)));
	await act(() => canonical.getState().confirmSessionMissing(B));
	assert.ok(canonical.getState().forgotten[B] !== undefined);
	assert.ok(find(A));
});

/*
 * A BULK CLOSE THAT INCLUDES THE ACTIVE TAB (review round 1, R1). The strip's
 * guard reads `closeMany`'s source; this drives it. The non-active tabs in the
 * set leave at once; the active one goes through the ordinary close, handed to a
 * neighbour among the SURVIVORS (never a tab closing in the same gesture), and
 * when nothing survives the workspace starts a fresh draft instead.
 */
test("closeMany hands an active tab in the set to a surviving neighbour", async (t) => {
	await mount(t, { ids: [A, B, C] });
	await act(() => current.closeMany([find(A).key, find(B).key]));
	// B (the active tab's own neighbour) is closing too, so the handoff skips it.
	assert.equal(dom.window.location.hash, `#/chat/${C}`);
	assert.deepEqual(ids(), [A, C]);
	await act(() => canonical.getState().confirmSessionLive(C));
	assert.deepEqual(ids(), [C]);
});

test("closeMany over every tab, active included, lands on a new draft", async (t) => {
	await mount(t, { ids: [A, B, C], realDraft: true });
	await act(() => current.closeMany(current.tabs.map((tab) => tab.key)));
	assert.equal(dom.window.location.hash, "#/chat");
	assert.deepEqual(
		current.tabs.map((tab) => tab.target.kind),
		["draft"],
	);
});

test("empty New chat tabs leave on top-tab, sidebar, and repeated New chat navigation", async (t) => {
	await mount(t);
	await act(pageStartDraft);
	const first = canonical.getState().activeDraftKey;
	const firstRow = canonical.getState().drafts[first];
	const undo = canonical.getState().draftsUndo;
	assert.deepEqual(ids(), [A, B, first]);

	await act(() => current.select(find(B)));
	assert.equal(canonical.getState().validatingSessionId, B);
	assert.deepEqual(ids(), [A, B]);
	assert.equal(canonical.getState().drafts[first], firstRow);
	assert.equal(canonical.getState().draftsUndo, undo);

	await act(pageStartDraft);
	const second = canonical.getState().activeDraftKey;
	await act(() => openConversation(navigate, A, "sidebar"));
	assert.equal(find(second), undefined);

	await act(pageStartDraft);
	const third = canonical.getState().activeDraftKey;
	await act(pageStartDraft);
	const fourth = canonical.getState().activeDraftKey;
	assert.equal(dom.window.location.hash, "#/chat");
	assert.notEqual(fourth, third);
	assert.deepEqual(ids(), [A, B, fourth]);
});

test("departed draft tabs retain same-gesture composer writes, chips, and send recovery", async (t) => {
	await mount(t);
	for (const write of [
		(id) => composer.getState().setCurrentInput(id, "keep these words"),
		(id) => composer.getState().setCurrentInput(id, " \n"),
		(id) =>
			composer
				.getState()
				.addAttachment(id, { id: "file", path: "/synthetic/file" }),
		(id) => composer.getState().addReply(id, { id: "quote", text: "quoted" }),
		(id) => canonical.getState().updateDraft(id, { warmId: "synthetic-warm" }),
		(id) => canonical.getState().updateDraft(id, { pending: true }),
		(id) =>
			canonical.getState().updateDraft(id, { error: "synthetic refusal" }),
	]) {
		await act(pageStartDraft);
		const id = canonical.getState().activeDraftKey;
		await act(async () => {
			write(id);
			await openConversation(navigate, A, "sidebar");
		});
		assert.ok(find(id));
		await act(() => current.select(find(id)));
		assert.equal(canonical.getState().activeDraftKey, id);
		assert.equal(dom.window.location.hash, "#/chat");
	}
});

test("a transcribing draft tab stays reachable for away delivery to its origin", async (t) => {
	await mount(t);
	t.after(resetDictatedSendsForTests);
	await act(pageStartDraft);
	const origin = canonical.getState().activeDraftKey;
	const intent = dictatedSends.begin(origin, {
		draftAtPress: "",
		owner: "fixture-composer",
	});
	assert.ok(intent);
	dictatedSends.markTranscribing(intent);
	assert.equal(dictatedSends.intentForOrigin(origin)?.stage, "transcribing");
	assert.equal(composer.getState().getCurrentInput(origin), "");
	await act(() => current.select(find(B)));
	assert.equal(dom.window.location.hash, `#/chat/${B}`);
	const retainedDuringTranscription = ids();

	// Refused away delivery keeps the exact transcript instead of posting it.
	const transcript = "keep these dictated words in their own draft";
	let attempted;
	dictatedSends.register(origin, async (text, options) => {
		attempted = { text, ...options };
		return "unavailable";
	});
	await act(() => dictatedSends.deliverAway(intent, transcript, "dictated"));
	assert.deepEqual(attempted, {
		text: transcript,
		originId: origin,
		inputMode: "dictated",
	});
	assert.equal(dictatedSends.has(origin), false);
	assert.equal(composer.getState().getCurrentInput(origin), transcript);
	assert.equal(composer.getState().getCurrentInput(B), "");
	assert.deepEqual(retainedDuringTranscription, [A, B, origin]);
	await act(() => current.select(find(origin)));
	assert.equal(canonical.getState().activeDraftKey, origin);
});

test("a composer that has not finished hydrating is not proof of an empty draft", async (t) => {
	await mount(t);
	await act(pageStartDraft);
	const id = canonical.getState().activeDraftKey;
	const { storage } = composer.persist.getOptions();
	const read = Promise.withResolvers();
	composer.persist.setOptions({
		storage: { ...storage, getItem: () => read.promise },
	});
	const hydration = composer.persist.rehydrate();
	try {
		assert.equal(composer.persist.hasHydrated(), false);
		await act(() => current.select(find(B)));
		assert.ok(find(id));
	} finally {
		read.resolve({
			state: { inputByConversation: { [id]: { currentInput: "restored" } } },
		});
		await hydration;
		composer.persist.setOptions({ storage });
	}
	assert.equal(composer.getState().getCurrentInput(id), "restored");
	assert.ok(find(id));
});

// Match the cold HTTP evidence at Core 9ab8d79dae: complete at baseline
// revision zero, no catalogue status stamps, and a null live jobs count.
const cold = {
	locality: "local",
	status: { code: "complete" },
	active: false,
	background_work: false,
	waiting_on: 0,
	jobs_running: null,
	pending: null,
};
const epoch = "42d4fbfe827e788f";
const armRevision =
	"218cad26a12c3cb947823b0c2f0708687c61485e9de20cad94a2935167b5b066";
const leaseRevision =
	"5f701f84bb191f7883a26fc5714fad2abd25172c08f7af668d5d9217871757ff";
const receipt = (revision = armRevision) => ({ version: 1, epoch, revision });
const wireRow = (id, workspace_rest = receipt()) => ({
	...cold,
	id,
	name: "fixture",
	mtime: 100,
	workspace_rest,
});
const result = (sessions) => ({ status: 200, body: { result: { sessions } } });
const rowsFor = (sessionIds) =>
	sessionIds.map((session_id) => ({ ...cold, session_id }));
const D = "000000dddddd";
const E = "000000eeeeee";
const F = "000000ffffff";
const G = "000000111111";
const pending = {
	pendingText: "unadopted text",
	currentInput: "",
	attachments: [],
	replies: [],
};

function installTransport(
	t,
	{
		answer = (requested) => result(requested.map((id) => wireRow(id))),
		startEpoch = epoch,
	} = {},
) {
	const listeners = new Set();
	const states = new Set();
	const calls = [];
	const errors = [];
	let initialWatch = 0;
	dom.window.api = {
		desktop: {
			request: (request) => {
				// The native bridge validates this schema and uses this endpoint
				// mapper. Exercise both, then substitute only the HTTP reply.
				try {
					const { path, method, body } = desktopEndpoint(
						desktopRequestSchema.parse(request),
					);
					const url = new URL(path, "http://127.0.0.1:9");
					assert.equal(method, "GET");
					assert.equal(body, undefined);
					assert.equal(url.pathname, "/v1/desktop/sessions");
					const requested = url.searchParams.getAll("workspace_rest_id");
					assert.deepEqual(
						[...url.searchParams],
						[
							["limit", "500"],
							...requested.map((id) => ["workspace_rest_id", id]),
						],
					);
					calls.push(requested);
					return answer(requested, calls.length);
				} catch (error) {
					errors.push(error);
					throw error;
				}
			},
			feed: {
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				watchState: (listener, includeWorkspaceEpoch) => {
					states.add(listener);
					initialWatch++;
					listener({
						connected: true,
						workspaceEpoch: includeWorkspaceEpoch ? startEpoch : undefined,
					});
					return () => states.delete(listener);
				},
			},
		},
	};
	t.after(() => {
		dom.window.api = undefined;
		assert.deepEqual(errors, []);
	});
	const frame = (value) => {
		for (const f of listeners) f({ epoch, ...value });
	};
	return {
		calls,
		watches: () => initialWatch,
		subscriptions: () => listeners.size + states.size,
		disconnect: () => {
			for (const f of states) f({ connected: false });
		},
		connect: (workspaceEpoch) => {
			for (const f of states) f({ connected: true, workspaceEpoch });
		},
		open: () =>
			frame({
				type: "open",
				seq: 1,
				payload: {
					attention_status: {
						[`session/${B}`]: { revision: 0, code: "complete" },
					},
				},
			}),
		gap: () => frame({ type: "gap", seq: 2 }),
		status: (code) =>
			frame({
				type: "session_status",
				seq: 2,
				session_id: B,
				payload: { code, revision: 1 },
			}),
	};
}
function withClock(t) {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	return (ms) =>
		act(() => {
			now += ms;
			t.mock.timers.tick(ms);
		});
}

const enable = () =>
	act(() => preferences.getState().setWorkspaceAutoClose(true));

test("workspace IDs use the existing page limit without changing ordinary catalogue bytes", () => {
	const request = { op: "sessions.list", limit: 500 };
	assert.equal(
		desktopEndpoint(desktopRequestSchema.parse(request)).path,
		"/v1/desktop/sessions?limit=500",
	);
	const valid = Array.from({ length: 500 }, (_, index) =>
		index.toString(16).padStart(12, "0"),
	);
	const safe = (workspace_rest_id) =>
		desktopRequestSchema.safeParse({ ...request, workspace_rest_id }).success;
	assert.equal(safe(valid), true);
	assert.equal(safe([...valid, B]), false);
	assert.equal(safe(["not-a-session"]), false);
});

test("cold proof arms without new frames; one fresh batch drops only untouched local tabs at 30 min", async (t) => {
	const H = "000000222222";
	const I = "000000333333";
	const J = "000000444444";
	const K = "000000555555";
	const L = "000000666666";
	const M = "000000777777";
	const open = [A, B, C, D, E, F, G, H, I, J, K, L, M];
	const rows = rowsFor(open).filter((row) => row.session_id !== I);
	Object.assign(
		rows.find((row) => row.session_id === H),
		{ background_work: true },
	);
	Object.assign(
		rows.find((row) => row.session_id === J),
		{ locality: "remote" },
	);
	const feed = installTransport(t);
	await mount(t, {
		feedAvailable: true,
		ids: open,
		rows,
		pins: [K],
		input: { [C]: pending, [`send:${D}`]: pending },
		drafts: {
			[E]: { key: E },
			[`send:${F}`]: { key: `send:${F}` },
			staged: { key: "staged", sessionId: G },
		},
	});
	const tick = withClock(t);
	await tick(WORKSPACE_INACTIVE_MS);
	assert.equal(feed.watches(), 0);
	assert.equal(feed.subscriptions(), 0);
	assert.deepEqual(feed.calls, []);
	assert.deepEqual(tabSnapshot(), { rendered: open, saved: open });
	await enable();
	assert.equal(feed.watches(), 1);
	assert.deepEqual(feed.calls, [[L, M, B]]);
	await act(() => current.move(find(G).key, find(C).key));
	const reordered = ids();
	assert.notDeepEqual(reordered, open);
	await tick(WORKSPACE_INACTIVE_MS - 1);
	assert.deepEqual(feed.calls, [[L, M, B]]);
	assert.deepEqual(ids(), reordered);
	await tick(1);
	assert.deepEqual(feed.calls, [
		[L, M, B],
		[L, M, B],
	]);
	const kept = reordered.filter((id) => ![B, L, M].includes(id));
	assert.deepEqual(tabSnapshot(), { rendered: kept, saved: kept });
	assert.ok(find(K).pinned);
	assert.equal(
		canonical.getState().sessions,
		rows,
		"probe and drop do not edit catalogue rows",
	);
	assert.equal(canonical.getState().activeSessionId, A);
});

test("old Core stays inert even with a ready-looking headline and an unstamped cold row", async (t) => {
	const feed = installTransport(t, {
		answer: () =>
			result([
				{
					...cold,
					id: B,
					status_revision: 0,
					status_epoch: epoch,
					jobs_running: 0,
					asks_open: 0,
				},
			]),
	});
	await mount(t, { feedAvailable: true, rows: rowsFor([A, B]) });
	const tick = withClock(t);
	await enable();
	await tick(WORKSPACE_INACTIVE_MS * 2);
	assert.deepEqual(ids(), [A, B]);
	assert.deepEqual(feed.calls, [[B]], "omission is not an automatic retry");
});

test("a changed cold revision at expiry starts a new full interval before repeated proof can drop", async (t) => {
	const feed = installTransport(t, {
		answer: (_requested, count) =>
			result([wireRow(B, receipt(count === 1 ? armRevision : leaseRevision))]),
	});
	await mount(t, { feedAvailable: true, rows: rowsFor([A, B]) });
	const tick = withClock(t);
	await enable();
	await tick(WORKSPACE_INACTIVE_MS);
	assert.deepEqual(ids(), [A, B]);
	assert.deepEqual(feed.calls, [[B], [B]]);
	await tick(WORKSPACE_INACTIVE_MS - 1);
	assert.deepEqual(ids(), [A, B]);
	assert.deepEqual(feed.calls, [[B], [B]]);
	await tick(1);
	assert.deepEqual(ids(), [A]);
	assert.deepEqual(feed.calls, [[B], [B], [B]]);
});

for (const [kind, latest] of Object.entries({
	"old/unknown receipt": () => result([{ ...cold, id: B }]),
	"wire failure": () => ({ status: 422, body: { detail: "unknown field" } }),
	"IPC failure": () => Promise.reject(new Error("fixture transport failed")),
	"wrong epoch": () => result([wireRow(B, { ...receipt(), epoch: "old" })]),
	"new version": () => result([wireRow(B, { ...receipt(), version: 2 })]),
	"malformed receipt": () =>
		result([wireRow(B, { ...receipt(), revision: 0 })]),
	"off-page candidate": () => ({
		status: 200,
		body: { result: { next_cursor: "more", sessions: [wireRow(A)] } },
	}),
})) {
	test(`fresh ${kind} keeps the tab and does not poll`, async (t) => {
		const feed = installTransport(t, {
			answer: (_requested, count) =>
				count === 1 ? result([wireRow(B)]) : latest(),
		});
		await mount(t, { feedAvailable: true, rows: rowsFor([A, B]) });
		const tick = withClock(t);
		await enable();
		await tick(WORKSPACE_INACTIVE_MS);
		await act(() => canonical.setState({ sessions: rowsFor([A, B]) }));
		await tick(WORKSPACE_INACTIVE_MS * 2);
		assert.deepEqual(ids(), [A, B]);
		assert.deepEqual(feed.calls, [[B], [B]]);
	});
}

for (const [kind, interrupt] of Object.entries({
	"same-epoch new open": (feed) => act(() => feed.open()),
	"gap and same-process reattach": (feed) =>
		act(() => {
			feed.gap();
			feed.disconnect();
			feed.connect(epoch);
			feed.open();
		}),
	"session activity": (feed) => act(() => feed.status("working")),
	"pin then unpin": async () => {
		await act(() => current.pin(find(B).key));
		await act(() => current.pin(find(B).key));
	},
	"transient queued input": () =>
		act(() => {
			composer.setState({ inputByConversation: { [`send:${B}`]: pending } });
			composer.setState({ inputByConversation: {} });
		}),
	"local validation": () =>
		act(() => {
			canonical.setState({ validatingSessionId: B });
			canonical.setState({ validatingSessionId: null });
		}),
})) {
	test(`${kind} discards an in-flight expiry even if the safe-looking set comes back`, async (t) => {
		const delayed = Promise.withResolvers();
		const feed = installTransport(t, {
			answer: (_requested, count) =>
				count === 2 ? delayed.promise : result([wireRow(B)]),
		});
		await mount(t, { feedAvailable: true, rows: rowsFor([A, B]) });
		const tick = withClock(t);
		await enable();
		await tick(WORKSPACE_INACTIVE_MS);
		assert.deepEqual(feed.calls, [[B], [B]]);
		await interrupt(feed);
		assert.deepEqual(feed.calls, [[B], [B]], "only one batch may be pending");
		await act(() => delayed.resolve(result([wireRow(B)])));
		assert.deepEqual(ids(), [A, B]);
		assert.deepEqual(feed.calls, [[B], [B], [B]]);
		await tick(WORKSPACE_INACTIVE_MS);
		assert.deepEqual(ids(), [A]);
		assert.deepEqual(feed.calls, [[B], [B], [B], [B]]);
	});
}

function resolveAtExpiryDecision(delayed) {
	const boundary = Promise.withResolvers();
	const row = wireRow(B);
	const proof = row.workspace_rest;
	Object.defineProperty(row, "workspace_rest", {
		get() {
			// Signal from the real receipt reader. The awaiting test resumes after
			// the expiry continuation, before act drains any merely queued render.
			boundary.resolve();
			return proof;
		},
	});
	delayed.resolve(result([row]));
	return boundary.promise;
}

for (const [kind, interrupt] of Object.entries({
	"unsent input": () =>
		composer.setState({ inputByConversation: { [`send:${B}`]: pending } }),
	"feed gap": (feed) => feed.gap(),
	"opt-out": () => preferences.getState().setWorkspaceAutoClose(false),
})) {
	for (const when of ["before", "after"]) {
		test(`${kind} ${when} the expiry decision respects its commit boundary`, async (t) => {
			const delayed = Promise.withResolvers();
			const feed = installTransport(t, {
				answer: (_requested, count) =>
					count === 2 ? delayed.promise : result([wireRow(B)]),
			});
			await mount(t, { feedAvailable: true, rows: rowsFor([A, B]) });
			t.after(() => assert.equal(feed.subscriptions(), 0));
			const tick = withClock(t);
			await enable();
			await tick(WORKSPACE_INACTIVE_MS);
			assert.deepEqual(feed.calls, [[B], [B]]);
			// Drain unrelated React work before testing the eager updater path.
			await act(() => current.focusHandled());
			await act(() => current.focusHandled());
			const open = { rendered: [A, B], saved: [A, B] };
			assert.deepEqual(tabSnapshot(), open);
			let atOverride;
			await act(async () => {
				if (when === "after") await resolveAtExpiryDecision(delayed);
				atOverride = tabSnapshot();
				interrupt(feed);
				if (when === "before") delayed.resolve(result([wireRow(B)]));
			});
			assert.deepEqual(
				tabSnapshot(),
				atOverride,
				"a veto must not be followed by a stale render or preference write",
			);
			assert.deepEqual(
				atOverride,
				when === "before" ? open : { rendered: [A], saved: [A] },
			);
			assert.deepEqual(feed.calls, [[B], [B]]);
			assert.equal(canonical.getState().activeSessionId, A);
			assert.equal(dom.window.location.hash, `#/chat/${A}`);
			assert.equal(current.focusRequested, false);
		});
	}
}

test("a deferred sibling reorder replays without resurrecting an expired tab", async (t) => {
	const delayed = Promise.withResolvers();
	const feed = installTransport(t, {
		answer: (_requested, count) =>
			count === 2 ? delayed.promise : result([wireRow(B)]),
	});
	await mount(t, {
		feedAvailable: true,
		ids: [A, B, C],
		rows: rowsFor([A, B]),
	});
	const tick = withClock(t);
	await enable();
	await tick(WORKSPACE_INACTIVE_MS);
	await act(async () => {
		// An older, lower-priority tab action can be replayed after the sync
		// removal, as with reordering from a continuous drag event.
		startTransition(() => current.move(find(C).key, find(A).key));
		await resolveAtExpiryDecision(delayed);
		assert.deepEqual(tabSnapshot(), { rendered: [A, C], saved: [A, C] });
	});
	assert.deepEqual(tabSnapshot(), { rendered: [C, A], saved: [C, A] });
	assert.deepEqual(feed.calls, [[B], [B]]);
	assert.equal(current.focusRequested, false);
});

test("only open can establish an epoch after a gap or disconnect, not an old watch snapshot", async (t) => {
	const feed = installTransport(t, { startEpoch: null });
	await mount(t, { feedAvailable: true, rows: rowsFor([A, B]) });
	const tick = withClock(t);
	await enable();
	await tick(WORKSPACE_INACTIVE_MS);
	assert.deepEqual(feed.calls, [], "a connected socket alone is not an epoch");
	await act(() => feed.open());
	await tick(WORKSPACE_INACTIVE_MS - 1);
	await act(() => {
		feed.gap();
		feed.connect(epoch);
	});
	await tick(1);
	assert.deepEqual(ids(), [A, B]);
	assert.deepEqual(feed.calls, [[B]], "gap alone invalidates the open");
	await act(() => feed.open());
	await tick(WORKSPACE_INACTIVE_MS - 1);
	await act(() => {
		feed.disconnect();
		feed.connect();
	});
	await tick(1);
	assert.deepEqual(ids(), [A, B]);
	assert.deepEqual(
		feed.calls,
		[[B], [B]],
		"disconnect alone invalidates the open",
	);
});

test("turning off the opt-in discards a pending close", async (t) => {
	const delayed = Promise.withResolvers();
	const feed = installTransport(t, {
		answer: (_requested, count) =>
			count === 2 ? delayed.promise : result([wireRow(B)]),
	});
	await mount(t, { feedAvailable: true, rows: rowsFor([A, B]) });
	const tick = withClock(t);
	await enable();
	await tick(WORKSPACE_INACTIVE_MS);
	await act(() => preferences.getState().setWorkspaceAutoClose(false));
	await act(() => delayed.resolve(result([wireRow(B)])));
	assert.deepEqual(ids(), [A, B]);
	assert.deepEqual(feed.calls, [[B], [B]]);
});
