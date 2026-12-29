/**
 * The New chat header's agent/team chip (operator request, 2026-11-11: "make it
 * so that new chat also allows for the selection of agent/team").
 *
 * Three layers, each pinned through the code the app runs:
 *
 *  - the pure rules (`chat-header-draft-target-model.ts`): when the chip shows,
 *    what it lists, what a pick does;
 *  - the store: a pick restages the draft (default included) carrying the
 *    composer's text, and the first send's `sessions.create` carries the staged
 *    target - or none for the default agent;
 *  - the mounted chip (`chat-header-draft-target.tsx`): its label names the
 *    staged target, its menu lists the rosters, and choosing a row restages the
 *    real store.
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/chat",
});
const globalise = (name, value) => {
	try {
		globalThis[name] = value;
	} catch {
		Object.defineProperty(globalThis, name, { value, configurable: true });
	}
};
for (const name of [
	"window",
	"document",
	"navigator",
	"localStorage",
	"HTMLElement",
	"HTMLInputElement",
	"HTMLButtonElement",
	"Element",
	"Node",
	"NodeFilter",
	"KeyboardEvent",
	"MouseEvent",
	"Event",
	"CustomEvent",
	"FocusEvent",
	"getComputedStyle",
	"MutationObserver",
]) {
	globalise(name, name === "window" ? DOM.window : DOM.window[name]);
}
globalise("PointerEvent", DOM.window.PointerEvent ?? DOM.window.MouseEvent);
globalise("IS_REACT_ACT_ENVIRONMENT", true);
globalise("requestAnimationFrame", (callback) => setTimeout(callback, 0));
globalise("cancelAnimationFrame", (handle) => clearTimeout(handle));
globalise("matchMedia", (query) => ({
	matches: false,
	media: String(query),
	onchange: null,
	addEventListener: () => {},
	removeEventListener: () => {},
	addListener: () => {},
	removeListener: () => {},
	dispatchEvent: () => false,
}));
globalise(
	"ResizeObserver",
	class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
);
DOM.window.Element.prototype.scrollTo = () => {};
DOM.window.Element.prototype.scrollIntoView = () => {};
DOM.window.Element.prototype.hasPointerCapture = () => false;
DOM.window.Element.prototype.releasePointerCapture = () => {};
after(() => {
	DOM.window.close();
});

const ROOT = process.cwd();
const CACHE = join(ROOT, "node_modules/.cache/draft-target-chip");
const ANY_MODULE = /.*/;
const BARE_DRAFT_KEY = /^draft:[0-9a-f-]{36}$/;
const TEAM_LABEL = /Local Operator Dev/;
const SEAM_NAMES =
	/^(@shared\/api\/local-operator\/desktop-api|@shared\/themes)$/;

const requests = [];
let switchReceipt;
globalThis.__desktopResult = async (request) => {
	requests.push(request);
	if (request.op === "sessions.create")
		return {
			session_id: "abcdefabcdef",
			binding: { agent: null, team: null },
		};
	if (request.op === "sessions.command") return switchReceipt;
	if (request.op === "profiles.list") return { profiles: PROFILES };
	if (request.op === "teams.list") return { teams: TEAMS };
	return {};
};

const stubs = {
	"@shared/api/local-operator/desktop-api": `
		export * from "${resolve("src/renderer/src/shared/api/local-operator/desktop-api.ts")}";
		export const desktopResult = (request) => globalThis.__desktopResult(request);
	`,
	"@shared/themes": `
		export const DEFAULT_THEME = "localOperatorDark";
		export const isThemeName = (id) => id === "localOperatorDark";
		export const themes = {};
	`,
};

const bundle = await build({
	stdin: {
		contents: `
			export * from "./src/renderer/src/features/chat/components/chat-header-draft-target-model";
			export { ChatHeaderDraftTarget, ChatSplashTarget } from "./src/renderer/src/features/chat/components/chat-header-draft-target";
			export { ChatHeader } from "./src/renderer/src/features/chat/components/chat-header";
			export { ChatDeviceSlot } from "./src/renderer/src/features/chat/device/chat-device-slot";
			export { ChatHeaderIdentity } from "./src/renderer/src/features/chat/components/chat-header-identity";
			export { FILES_CANVAS_TAB, useCanvasStore } from "./src/renderer/src/shared/store/canvas-store";
			export { useMessageInput } from "./src/renderer/src/shared/hooks/use-message-input";
			export { untargetedDraftRows } from "./src/renderer/src/features/chat/draft-rows";
			export { DesktopNavigationRouter } from "./src/renderer/src/shared/components/navigation/desktop-navigation-router";
			export { useCanonicalSessionsStore, admitChatDraft } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
		`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	jsx: "automatic",
	// The header's graph reads `import.meta.env` at module load (the app
	// config); Node has none, so it is the empty object Vite would give a key
	// it does not define.
	define: { "import.meta.env": "{}" },
	loader: { ".css": "empty" },
	alias: {
		"@shared": resolve("src/renderer/src/shared"),
		"@features": resolve("src/renderer/src/features"),
		"@renderer": resolve("src/renderer/src"),
		"@mui/material/styles": "@mui/material/node/styles/index.js",
	},
	plugins: [
		{
			name: "draft-target-seams",
			setup(builder) {
				builder.onResolve({ filter: SEAM_NAMES }, (args) => ({
					path: args.path,
					namespace: "draft-target-seam",
				}));
				builder.onLoad(
					{ filter: ANY_MODULE, namespace: "draft-target-seam" },
					(args) => ({
						contents: stubs[args.path],
						loader: "js",
						resolveDir: ROOT,
					}),
				);
			},
		},
	],
	write: false,
});
mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, `draft-target-${process.pid}.mjs`);
writeFileSync(bundlePath, bundle.outputFiles[0].text);

const {
	ChatDeviceSlot,
	ChatHeader,
	ChatHeaderDraftTarget,
	ChatHeaderIdentity,
	ChatSplashTarget,
	DesktopNavigationRouter,
	FILES_CANVAS_TAB,
	QueryClient,
	QueryClientProvider,
	admitChatDraft,
	draftTargetChipClass,
	draftTargetChipShown,
	draftTargetFilterRows,
	draftTargetGlyphClass,
	draftTargetIsCurrent,
	draftTargetLabel,
	draftTargetPick,
	draftTargetQuickPickClass,
	draftTargetRecentAgents,
	draftTargetRecentTeams,
	draftTargetRoster,
	draftTargetSearchShown,
	draftTargetShowRecentsBand,
	useCanvasStore,
	useCanonicalSessionsStore,
	useConversationInputStore,
	useMessageInput,
	useUiPreferencesStore,
	untargetedDraftRows,
} = await import(pathToFileURL(bundlePath).href);
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");

const PROFILES = [
	{ name: "scout", kind: "role", source: "custom", description: "" },
	{ name: "reviewer", kind: "role", source: "installed", description: "" },
	{ name: "packaged", kind: "role", source: "builtin", description: "" },
];
const TEAMS = [
	{ id: "t1", name: "lopdev", label: "Local Operator Dev", manager: "manager" },
	{ id: "t2", name: "ops", manager: "lead" },
];
const CAPABILITIES = {
	desktop_available: true,
	features: { profile_catalogue: 1, team_catalogue: 1 },
};

const store = () => useCanonicalSessionsStore.getState();
const input = () => useConversationInputStore.getState();

function reset() {
	requests.length = 0;
	useCanonicalSessionsStore.setState({
		sessions: [],
		cwd: "/tmp",
		activeSessionId: null,
		activeDraftKey: null,
		drafts: {},
		validatingSessionId: null,
		error: null,
	});
	useConversationInputStore.setState({ inputByConversation: {} });
	useUiPreferencesStore.setState({
		profileRecents: { agent: [], team: [] },
		overviewCardOpen: true,
		overviewCardMinimized: false,
		isRightCanvasOpen: false,
	});
}

const SEND = {
	text: "Review this",
	attachments: [],
	images: [],
	mode: "prompt",
	cwd: "/tmp",
};

// ------------------------------------------------------------------ rules

test("the chip shows on a new chat only", () => {
	assert.equal(draftTargetChipShown({ draftKey: "draft:1" }), true);
	assert.equal(
		draftTargetChipShown({ sessionId: "abcdefabcdef", draftKey: null }),
		false,
		"a live session keeps its identity switchers instead",
	);
	assert.equal(
		draftTargetChipShown({
			draftKey: "draft:agent:scout",
			draftSessionId: "abcdefabcdef",
		}),
		false,
		"a draft whose create already answered is a conversation",
	);
	assert.equal(draftTargetChipShown({}), false, "no draft, no chip");
});

test("the roster drops packaged-not-installed agents and labels teams", () => {
	const roster = draftTargetRoster({ profiles: PROFILES, teams: TEAMS });
	assert.deepEqual(
		roster.agents.map((row) => row.name),
		["scout", "reviewer"],
	);
	assert.deepEqual(roster.teams, [
		{ kind: "team", name: "lopdev", label: "Local Operator Dev" },
		{ kind: "team", name: "ops", label: "ops" },
	]);
	assert.deepEqual(draftTargetRoster({}), { agents: [], teams: [] });
});

test("the label names the staged target, null for the default", () => {
	const lookup = (name) => (name === "lopdev" ? "Local Operator Dev" : name);
	assert.equal(draftTargetLabel(undefined, lookup), null);
	assert.equal(
		draftTargetLabel({ kind: "agent", name: "scout" }, lookup),
		"scout",
	);
	assert.equal(
		draftTargetLabel({ kind: "team", name: "lopdev" }, lookup),
		"Local Operator Dev",
	);
});

test("re-picking the staged row is a no-op; anything else restages", () => {
	const scout = { kind: "agent", name: "scout" };
	assert.equal(draftTargetIsCurrent(undefined, null), true);
	assert.equal(draftTargetIsCurrent(scout, scout), true);
	assert.equal(
		draftTargetIsCurrent(scout, { kind: "team", name: "scout" }),
		false,
	);
	assert.equal(
		draftTargetPick(undefined, null),
		null,
		"default twice mints nothing",
	);
	assert.equal(draftTargetPick(scout, scout), null);
	assert.deepEqual(draftTargetPick(undefined, scout), { target: scout });
	assert.deepEqual(draftTargetPick(scout, null), { target: undefined });
});

// ------------------------------------------------------------------ store + send

test("an agent pick carries the typed text and the send creates an agent-bound session", async () => {
	reset();
	const from = store().stageDraft(undefined, true);
	assert.match(from, BARE_DRAFT_KEY);
	input().setComposerText(from, "half a thought");
	const key = store().restageDraft({ kind: "agent", name: "scout" });
	assert.equal(key, from);
	assert.equal(input().getCurrentInput(key), "half a thought", "text survives");
	await admitChatDraft(key, SEND);
	const create = requests.find((request) => request.op === "sessions.create");
	assert.deepEqual(create?.target, { kind: "agent", name: "scout" });
});

test("a team pick sends a team-bound create", async () => {
	reset();
	store().stageDraft(undefined, true);
	const key = store().restageDraft({ kind: "team", name: "lopdev" });
	await admitChatDraft(key, SEND);
	const create = requests.find((request) => request.op === "sessions.create");
	assert.deepEqual(create?.target, { kind: "team", name: "lopdev" });
});

test("choosing the default clears the target, keeps the text, and the create names none", async () => {
	reset();
	const from = store().stageDraft({ kind: "team", name: "lopdev" });
	input().setComposerText(from, "keep me");
	const key = store().restageDraft(undefined);
	assert.equal(
		key,
		from,
		"clearing the recipient does not clear the draft key",
	);
	assert.equal(store().activeDraftKey, key);
	assert.equal(store().drafts[key]?.target, undefined);
	assert.equal(input().getCurrentInput(key), "keep me");
	await admitChatDraft(key, SEND);
	const create = requests.find((request) => request.op === "sessions.create");
	assert.ok(create, "the send created a session");
	assert.equal("target" in create, false, "a default create carries no target");
});

const BUILD_BOX = "d_1234567890abcdef";
const TEAM = { kind: "team", name: "lopdev" };
const OPS = { kind: "team", name: "ops" };
const DRAFT_MODEL = {
	provider: "fixture-provider",
	model_id: "fixture-model",
	reasoning_effort: "high",
	fast_mode: true,
};
const DRAFT_FILE = { id: "draft-file", path: "/tmp/notes.txt" };
const DRAFT_REPLY = { id: "draft-reply", text: "an earlier message", index: 1 };

function setDraftChoicesAndChips(key) {
	store().setDraftModel(key, DRAFT_MODEL);
	store().setDraftPeer(key, "fixture-peer");
	store().setDraftTemporary(key, true);
	input().addAttachment(key, DRAFT_FILE);
	input().addReply(key, DRAFT_REPLY);
}

function composeDraft(key, text) {
	setDraftChoicesAndChips(key);
	input().setCurrentInput(key, text, 5);
}

function assertDraftPayload(key, text) {
	const row = input().inputByConversation[key];
	assert.equal(row?.currentInput, text);
	assert.deepEqual(row?.attachments, [DRAFT_FILE]);
	assert.deepEqual(row?.replies, [DRAFT_REPLY]);
	assert.equal(row?.unredactedChars, 5);
	assert.deepEqual(store().drafts[key]?.model, DRAFT_MODEL);
	assert.equal(store().drafts[key]?.peer, "fixture-peer");
	assert.equal(store().drafts[key]?.temporary, true);
}

test("retargeting keeps the draft and send identity but rotates target-bound request ids", () => {
	reset();
	store().setCwd("/fixture/cwd");
	const from = store().stageDraft();
	composeDraft(from, "a draft worth keeping");
	store().updateDraft(from, { warmId: "old-warm", draftRequestId: "old-mint" });
	const source = store().drafts[from];
	const composer = input().inputByConversation[from];
	const key = store().restageDraft(TEAM);
	assert.equal(key, from);
	assert.strictEqual(input().inputByConversation[key], composer);
	assert.equal(store().cwd, "/fixture/cwd");
	assertDraftPayload(key, "a draft worth keeping");
	const restaged = store().drafts[key];
	assert.equal(restaged.warmId, undefined);
	assert.notEqual(restaged.draftRequestId, source.draftRequestId);
	assert.notEqual(restaged.createRequestId, source.createRequestId);
	// Admission identifies the unsent message, not the body used to create its chat.
	assert.equal(restaged.admissionRequestId, source.admissionRequestId);

	const defaultKey = store().restageDraft(undefined);
	assert.equal(defaultKey, from);
	assert.equal(store().drafts[defaultKey].target, undefined);
	assertDraftPayload(defaultKey, "a draft worth keeping");
});

test("retargeting a composed draft leaves an occupied or pending team draft untouched", () => {
	for (const occupy of [
		(key) => input().setCurrentInput(key, "another draft's work"),
		(key) =>
			input().addAttachment(key, { id: "other", path: "/tmp/other.txt" }),
		(key) => store().setDraftModel(key, DRAFT_MODEL),
		(key) => store().updateDraft(key, { pending: true }),
		(key) => store().updateDraft(key, { sessionId: "abcdefabcdef" }),
	]) {
		reset();
		const existing = store().stageDraft(TEAM);
		occupy(existing);
		const existingDraft = store().drafts[existing];
		const existingInput = input().inputByConversation[existing];
		const from = store().stageDraft();
		composeDraft(from, "active work");
		assert.equal(store().restageDraft(TEAM), from);
		assert.deepEqual(store().drafts[from].target, TEAM);
		assertDraftPayload(from, "active work");
		assert.strictEqual(store().drafts[existing], existingDraft);
		assert.strictEqual(input().inputByConversation[existing], existingInput);
		assert.deepEqual(
			untargetedDraftRows(store().drafts, input().inputByConversation).map(
				(row) => row.key,
			),
			[from],
			"a UUID draft stays independently listed; the target entry opens its own draft",
		);
	}
});

test("a sidebar team press never reopens a slot addressed elsewhere", () => {
	reset();
	const primary = store().stageDraft(TEAM);
	input().setCurrentInput(primary, "first prompt");
	assert.equal(store().restageDraft(OPS), primary);

	const alternate = store().stageDraft(TEAM);
	assert.notEqual(alternate, primary);
	assert.deepEqual(store().drafts[alternate].target, TEAM);
	assert.deepEqual(store().drafts[primary].target, OPS);
	input().setCurrentInput(alternate, "second prompt");
	assert.equal(store().stageDraft(TEAM), alternate);

	// If the legacy key returns to its original recipient, both drafts still
	// exist but only the primary is reopened from the team's row.
	store().openDraft(primary);
	assert.equal(store().restageDraft(TEAM), primary);
	assert.equal(store().stageDraft(TEAM), primary);
	assert.deepEqual(
		untargetedDraftRows(store().drafts, input().inputByConversation).map(
			(row) => row.key,
		),
		[alternate],
	);
	assert.equal(input().getCurrentInput(primary), "first prompt");
	store().discardDraft(primary);
	assert.equal(
		store().stageDraft(TEAM),
		alternate,
		"the fallback remains reopenable after clearing the primary slot",
	);
	assert.equal(input().getCurrentInput(alternate), "second prompt");
});

test("retargeting refuses drafts with a send claim or volatile-only text", () => {
	for (const override of [
		(key) => store().updateDraft(key, { pending: true }),
		(key) => store().updateDraft(key, { sessionId: "abcdefabcdef" }),
		(key) => store().updateDraft(key, { earlyAdmitted: true }),
		(key) => store().updateDraft(key, { admissionAttempted: true }),
		(key) =>
			useConversationInputStore.setState((state) => ({
				inputByConversation: {
					...state.inputByConversation,
					[key]: {
						...state.inputByConversation[key],
						volatilePendingText: true,
					},
				},
			})),
	]) {
		reset();
		const key = store().stageDraft(TEAM);
		input().setComposerText(key, "original text");
		override(key);
		const before = store().drafts[key];
		assert.equal(store().restageDraft(OPS, "replacement"), null);
		assert.equal(store().restageDraft(TEAM, ""), null);
		assert.strictEqual(store().drafts[key], before);
		assert.equal(input().getCurrentInput(key), "original text");
	}
});

test("an untouched draft can still open a team's existing unsent draft", () => {
	reset();
	const existing = store().stageDraft(TEAM);
	composeDraft(existing, "saved work");
	store().stageDraft();
	assert.equal(store().restageDraft(TEAM), existing);
	assertDraftPayload(existing, "saved work");

	const withChoice = store().stageDraft();
	store().setDraftModel(withChoice, DRAFT_MODEL);
	assert.equal(
		store().restageDraft(TEAM),
		withChoice,
		"an empty box can still have choices",
	);
	assert.deepEqual(store().drafts[withChoice].model, DRAFT_MODEL);
	assertDraftPayload(existing, "saved work");
});

test("a same-target slash pick consumes an explicit empty tail without minting", () => {
	reset();
	const key = store().stageDraft(TEAM);
	input().setCurrentInput(key, "/team lopdev");
	const revision = input().inputByConversation[key].textRevision ?? 0;
	const draft = store().drafts[key];
	assert.equal(store().restageDraft(TEAM, ""), key);
	assert.strictEqual(store().drafts[key], draft);
	assert.equal(input().getCurrentInput(key), "");
	assert.ok(input().inputByConversation[key].textRevision > revision);
	const fresh = store().stageDraft(TEAM, true);
	assert.equal(store().restageDraft(TEAM), fresh);
});

// ------------------------------------------------------------------ mounted chip

async function mount(target, extra = {}, Control = ChatHeaderDraftTarget) {
	document.body.innerHTML = "";
	const client = new QueryClient({
		// `gcTime: Infinity` schedules no collection timer, so the test process
		// exits when its tests do instead of idling out react-query's 5 min gc.
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	// The rosters as the sidebar's own reads leave them in the shared cache:
	// the chip's `useProfiles`/`useTeams` answer from these keys.
	client.setQueryData(["desktop", "profiles"], PROFILES);
	client.setQueryData(["desktop", "teams"], TEAMS);
	if (Control === ChatHeaderIdentity) {
		for (const kind of ["team", "agent"]) {
			client.setQueryData(["desktop", "entities", extra.sessionId, kind, ""], {
				entities: [{ name: "ops", value: "ops", delegate: true }],
			});
		}
	}
	if (Control === ChatDeviceSlot) {
		const peer = {
			device_id: BUILD_BOX,
			name: "build-box",
			role: "drive",
			capabilities: ["move"],
			reachable: true,
			active: true,
		};
		client.setQueryData(["desktop", "capabilities"], {
			desktop_available: true,
			features: { peers: 1, session_transfer: 1 },
		});
		client.setQueryData(["desktop", "mesh", "peers"], { peers: [peer] });
		client.setQueryData(["desktop", "mesh", "networks"], {
			networks: [{ name: "test", network_id: "n_1", members: [peer] }],
		});
	}
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const render = (props) =>
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(Control, {
					capabilities: CAPABILITIES,
					...props,
				}),
			),
		);
	await act(async () => render({ target, ...extra }));
	await act(async () => new Promise((done) => setTimeout(done, 0)));
	return {
		chip: () => document.querySelector("[data-draft-target-chip]"),
		render: async (props) => {
			await act(async () => render(props));
			await act(async () => new Promise((done) => setTimeout(done, 0)));
		},
		unmount: async () => act(async () => root.unmount()),
	};
}

async function openMenu(chip) {
	await act(async () => {
		chip.focus();
		chip.dispatchEvent(
			new DOM.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
		);
	});
	await act(async () => new Promise((done) => setTimeout(done, 10)));
	return document.querySelector("[data-draft-target-menu]");
}

/*
 * Every mount tears down in `finally` (agent review round 1, NIT-1): a failed
 * assertion left the root mounted and the file ended SIGKILLed ~19 s later
 * instead of reporting which assertion broke.
 */
async function withMount(target, extra, body, Control) {
	const view = await mount(target, extra, Control);
	try {
		await body(view);
	} finally {
		await view.unmount();
	}
}

async function waitForRow(menu, id) {
	// The rosters load on the first open (lazy, like the project picker), so
	// the rows land a few ticks after the menu does.
	for (
		let tick = 0;
		tick < 50 && !menu.querySelector(`[data-draft-target-row="${id}"]`);
		tick += 1
	)
		await act(async () => new Promise((done) => setTimeout(done, 5)));
}

const rowIds = (menu) =>
	[...menu.querySelectorAll("[data-draft-target-row]")].map((row) =>
		row.getAttribute("data-draft-target-row"),
	);

const OPACITY = /(^|\s)([\w-]+:)*opacity-/;
const HOVER_GROUND = /(^|\s)hover:bg-/;
const MENU_HEIGHT_BOUND =
	/max-h-\[min\(26rem,var\(--radix-dropdown-menu-content-available-height\)\)\]/;
const INK_DISABLED = /\btext-ink-disabled\b/;
const HOVER_ROW = /hover:bg-row-hover/;
const OPEN_ELEVATED = /data-\[state=open\]:bg-elevated/;
const AGENTS_HEADING = /Agents/;
const RECENT_TEAMS_HEADING = /Recent teams/;
const ROW_SELECTED = /\bbg-row-selected\b/;

test("the chip reads the default, opens the rosters, and a pick restages the store", async () => {
	reset();
	store().stageDraft(undefined, true);
	await withMount(undefined, {}, async (view) => {
		const chip = view.chip();
		assert.ok(chip, "the chip renders");
		assert.equal(chip.textContent.replace("\u200b", ""), "Default agent");
		assert.equal(
			chip.getAttribute("aria-label"),
			"Start this chat with Default agent. Choose an agent or team",
		);
		const menu = await openMenu(chip);
		assert.ok(menu, "Enter on the trigger opens the menu");
		await waitForRow(menu, "agent:reviewer");
		/*
		 * Default, then Teams, then Agents (UX round 1, U-2): with a real roster
		 * of agents, teams listed last sat below the menu's fold - and finding
		 * teams from New chat is the operator's request.
		 */
		assert.deepEqual(rowIds(menu), [
			"default",
			"team:lopdev",
			"team:ops",
			"agent:scout",
			"agent:reviewer",
		]);
		assert.ok(
			menu
				.querySelector('[data-draft-target-row="default"]')
				.hasAttribute("data-draft-target-current"),
			"the default row is marked current",
		);
		assert.match(menu.textContent, TEAM_LABEL, "teams by label");
		assert.equal(
			menu
				.querySelector('[data-draft-target-row="team:lopdev"]')
				.getAttribute("title"),
			"Local Operator Dev",
			"a truncated row keeps its full name one hover away (design D-2)",
		);
		/*
		 * The list is bounded by the room Radix found, not a fixed height alone
		 * (U-2): a short window scrolls inside the menu.
		 */
		assert.match(menu.className, MENU_HEIGHT_BOUND);
		await act(async () => {
			menu.querySelector('[data-draft-target-row="team:lopdev"]').click();
		});
		assert.deepEqual(store().drafts[store().activeDraftKey]?.target, {
			kind: "team",
			name: "lopdev",
		});
		assert.deepEqual(useUiPreferencesStore.getState().profileRecents.team, [
			"lopdev",
		]);
		await view.render({ target: { kind: "team", name: "lopdev" } });
		assert.equal(
			view.chip().textContent.replace("\u200b", ""),
			"Local Operator Dev",
			"a staged team reads by its label (the sidebar's 'New chat with <team>' arrives the same way)",
		);
	});
});

for (const [choice, expected] of [
	["team:ops", OPS],
	["agent:scout", { kind: "agent", name: "scout" }],
	["default", undefined],
	["peer", BUILD_BOX],
	["local", undefined],
]) {
	test(`${choice} selection returns focus before the next keystroke and Radix leaves it there`, async () => {
		reset();
		const device = choice === "peer" || choice === "local";
		const initial = choice === "default" ? TEAM : undefined;
		const draftKey = store().stageDraft(initial, true);
		if (choice === "local") store().setDraftPeer(draftKey, BUILD_BOX);
		const field = document.createElement("textarea");
		await withMount(
			initial,
			{ draftKey, surface: "splash", onComposerFocus: () => field.focus() },
			async (view) => {
				document.body.appendChild(field);
				const trigger = device
					? document.querySelector("[data-device-chip]")
					: view.chip();
				assert.ok(trigger);
				await openMenu(trigger);
				const row = device
					? document.querySelector('[data-device-row="candidate"]')
					: document.querySelector(`[data-draft-target-row="${choice}"]`);
				assert.ok(row);
				await act(async () => {
					row.focus();
					if (choice === "agent:scout") {
						row.dispatchEvent(
							new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
						);
					} else row.click();
					assert.ok(
						document.activeElement === field,
						"focus moves in the selection handler",
					);
				});
				const draft = store().drafts[draftKey];
				assert.deepEqual(device ? draft.peer : draft.target, expected);
				const expectedFocus =
					choice === "local" ? document.createElement("input") : field;
				if (expectedFocus !== field) {
					document.body.appendChild(expectedFocus);
					expectedFocus.focus();
				}
				await act(async () => new Promise((done) => setTimeout(done, 0)));
				assert.ok(
					document.activeElement === expectedFocus,
					"close autofocus must not undo the handoff or a newer focus",
				);
			},
			device ? ChatDeviceSlot : ChatHeaderDraftTarget,
		);
	});
}

test("a dismissed or refused target pick leaves the composer alone", async () => {
	reset();
	const key = store().stageDraft();
	let focused = false;
	await withMount(
		undefined,
		{
			onComposerFocus: () => {
				focused = true;
			},
		},
		async (view) => {
			const chip = view.chip();
			await openMenu(chip);
			await act(async () => {
				document.activeElement.dispatchEvent(
					new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
				);
			});
			await act(async () => new Promise((done) => setTimeout(done, 0)));
			assert.ok(document.activeElement === chip);
			const menu = await openMenu(chip);
			store().updateDraft(key, { admissionAttempted: true });
			await act(async () =>
				menu.querySelector('[data-draft-target-row="team:ops"]').click(),
			);
			assert.equal(store().drafts[key].target, undefined);
			assert.equal(focused, false);
		},
	);
});

test("only confirmed live switches still owning focus return to the composer", async () => {
	for (const [kind, outcome, moved] of [
		["team", "notice", false],
		["agent", "notice", false],
		["team", "block", false],
		["agent", "notice", true],
	]) {
		reset();
		const { promise, resolve } = Promise.withResolvers();
		switchReceipt = promise;
		const field = document.createElement("textarea");
		const other = document.createElement("input");
		await withMount(
			undefined,
			{ sessionId: "abcdefabcdef", onComposerFocus: () => field.focus() },
			async () => {
				document.body.append(field, other);
				const trigger = document.querySelector(
					`[data-header-identity="${kind}"]`,
				);
				await act(async () => trigger.click());
				const row = document.querySelector('[role="option"]');
				assert.ok(row, "identity menu offers a switch");
				await act(async () => {
					row.dispatchEvent(
						new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
					);
				});
				assert.ok(
					requests.some(
						(r) => r.op === "sessions.command" && r.command === kind,
					),
				);
				assert.ok(
					document.activeElement !== field,
					"a pending command is not a switch",
				);
				if (moved) other.focus();
				await act(async () =>
					resolve({ result: { kind: outcome, text: "fixture" } }),
				);
				await act(async () => new Promise((done) => setTimeout(done, 0)));
				assert.ok(
					document.activeElement ===
						(moved ? other : outcome === "notice" ? field : trigger),
					`${kind} ${outcome} moved=${moved}: ${document.activeElement.tagName}`,
				);
			},
			ChatHeaderIdentity,
		);
	}
});

test("a busy chip does not open, and steps colour rather than opacity", async () => {
	reset();
	store().stageDraft(undefined, true);
	await withMount(undefined, { busy: true }, async (view) => {
		const chip = view.chip();
		assert.equal(chip.getAttribute("aria-disabled"), "true");
		/*
		 * Design round 1, D-1: "Disabled changes colour, never opacity". Every
		 * painted part of the busy chip takes `ink-disabled`, and no hover ground
		 * answers a pointer the chip will refuse.
		 */
		const classes = [chip, ...chip.querySelectorAll("svg")].map(
			(node) => node.getAttribute("class") ?? "",
		);
		for (const cls of classes) {
			assert.doesNotMatch(cls, OPACITY, `no opacity on a busy part: ${cls}`);
			assert.doesNotMatch(cls, HOVER_GROUND, `no hover ground: ${cls}`);
		}
		assert.match(classes[0], INK_DISABLED, "the label");
		assert.equal(classes.length, 3, "the glyph and the chevron");
		for (const cls of classes.slice(1)) assert.match(cls, INK_DISABLED);
		const menu = await openMenu(chip);
		assert.equal(menu, null);
	});
	/* A negative control: the pins fire on the class list this replaced. */
	assert.match("cursor-default opacity-60 hover:bg-transparent", OPACITY);
	assert.match("cursor-default opacity-60 hover:bg-transparent", HOVER_GROUND);
	/* And the idle chip keeps its grounds: open is the live chips' `elevated` (D-3). */
	assert.match(draftTargetChipClass(false), HOVER_ROW);
	assert.match(draftTargetChipClass(false), OPEN_ELEVATED);
	assert.doesNotMatch(draftTargetChipClass(false), OPACITY);
	assert.equal(draftTargetGlyphClass(false), "size-3.5 shrink-0 text-ink-dim");
});

test("a backend with only the team catalogue offers teams and no agents", async () => {
	reset();
	store().stageDraft(undefined, true);
	await withMount(
		undefined,
		{
			capabilities: {
				desktop_available: true,
				features: { team_catalogue: 1 },
			},
		},
		async (view) => {
			assert.ok(view.chip(), "one catalogue is enough for the chip");
			const menu = await openMenu(view.chip());
			assert.ok(menu);
			await waitForRow(menu, "team:ops");
			assert.deepEqual(rowIds(menu), ["default", "team:lopdev", "team:ops"]);
			assert.doesNotMatch(
				menu.textContent,
				AGENTS_HEADING,
				"no Agents section",
			);
		},
	);
});

test("a backend with neither catalogue renders no chip", async () => {
	reset();
	await withMount(
		undefined,
		{ capabilities: { desktop_available: true, features: {} } },
		async (view) => {
			assert.equal(view.chip(), null);
		},
	);
});

// --------------------------------------------------------- recents & splash

test("draftTargetRecentTeams/Agents prioritize profileRecents, back-fill from live sessions by mtime, and intersect live roster", () => {
	const roster = draftTargetRoster({
		profiles: [
			{ name: "a1", kind: "role", source: "custom", description: "" },
			{ name: "a2", kind: "role", source: "installed", description: "" },
			{ name: "a3", kind: "role", source: "custom", description: "" },
		],
		teams: [
			{ id: "t1", name: "lopdev", label: "Local Operator Dev", manager: "m" },
			{ id: "t2", name: "ops", label: "Ops", manager: "m" },
			{ id: "t3", name: "design", label: "Design", manager: "m" },
			{ id: "t4", name: "qa", label: "QA", manager: "m" },
			{ id: "t5", name: "infra", label: "Infra", manager: "m" },
		],
	});
	const sessions = [
		{ binding: { team: "qa", agent: null }, mtime: 500, archived: false },
		{ binding: { team: "infra", agent: null }, mtime: 900, archived: true },
		{ binding: { team: "ops", agent: null }, mtime: 800, archived: false },
		{ binding: { team: "design", agent: null }, mtime: 300, archived: false },
		{ binding: { team: "infra", agent: null }, mtime: 200, archived: false },
		{
			binding: { team: "deleted-team", agent: null },
			mtime: 999,
			archived: false,
		},
		{ binding: { team: null, agent: "a3" }, mtime: 700, archived: false },
		{ binding: { team: null, agent: "a2" }, mtime: 600, archived: true },
	];
	const recentTeams = draftTargetRecentTeams({
		profileRecents: ["lopdev", "deleted-recent"],
		sessions,
		rosterTeams: roster.teams,
	});
	// Priority 1: lopdev (live); Priority 2: ops (800), qa (500), design (300); capped at 4.
	assert.deepEqual(
		recentTeams.map((row) => row.name),
		["lopdev", "ops", "qa", "design"],
	);
	assert.equal(
		draftTargetShowRecentsBand(recentTeams.length, roster.teams.length),
		true,
	);
	assert.equal(draftTargetShowRecentsBand(0, roster.teams.length), false);
	assert.equal(
		draftTargetShowRecentsBand(roster.teams.length, roster.teams.length),
		false,
	);
	assert.equal(draftTargetSearchShown(roster), false);
	assert.equal(
		draftTargetSearchShown({
			teams: roster.teams,
			agents: [...roster.agents, { kind: "agent", name: "a4", label: "a4" }],
		}),
		true,
	);
	assert.deepEqual(
		draftTargetFilterRows(roster.teams, "dev").map((row) => row.name),
		["lopdev"],
	);

	const recentAgents = draftTargetRecentAgents({
		profileRecents: ["a1"],
		sessions,
		rosterAgents: roster.agents,
	});
	assert.deepEqual(
		recentAgents.map((row) => row.name),
		["a1", "a3"],
	);
});

test("ChatHeaderDraftTarget renders Recent teams band only when partial recents exist and suppresses when all are recent", async () => {
	reset();
	store().stageDraft(undefined, true);
	useUiPreferencesStore.setState({
		profileRecents: { agent: [], team: ["lopdev"] },
	});
	await withMount(undefined, {}, async (view) => {
		const menu = await openMenu(view.chip());
		assert.ok(menu);
		await waitForRow(menu, "team:ops");
		assert.match(menu.textContent, RECENT_TEAMS_HEADING);
		const recentRows = [
			...menu.querySelectorAll('[data-draft-target-band="recent"]'),
		].map((row) => row.getAttribute("data-draft-target-row"));
		assert.deepEqual(recentRows, ["team:lopdev"]);
	});

	// When every live team is already recent, suppress the duplicate Recents band.
	useUiPreferencesStore.setState({
		profileRecents: { agent: [], team: ["lopdev", "ops"] },
	});
	await withMount(undefined, {}, async (view) => {
		const menu = await openMenu(view.chip());
		assert.ok(menu);
		await waitForRow(menu, "team:ops");
		assert.doesNotMatch(menu.textContent, RECENT_TEAMS_HEADING);
	});
});

test("ChatHeaderDraftTarget shows search input when combined roster exceeds 8 rows and hides Recents while filtering", async () => {
	reset();
	store().stageDraft(undefined, true);
	useUiPreferencesStore.setState({
		profileRecents: { agent: [], team: ["team-1"] },
	});
	const manyTeams = Array.from({ length: 7 }, (_, i) => ({
		id: `t-${i + 1}`,
		name: `team-${i + 1}`,
		label: `Team ${i + 1}`,
		manager: "lead",
	}));
	const manyProfiles = [
		{ name: "alpha", kind: "role", source: "custom", description: "" },
		{ name: "beta", kind: "role", source: "custom", description: "" },
	];
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	client.setQueryData(["desktop", "teams"], manyTeams);
	client.setQueryData(["desktop", "profiles"], manyProfiles);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(ChatHeaderDraftTarget, {
						capabilities: CAPABILITIES,
					}),
				),
			);
		});
		const chip = container.querySelector("[data-draft-target-chip]");
		const menu = await openMenu(chip);
		assert.ok(menu);
		const search = menu.querySelector("[data-draft-target-search]");
		assert.ok(search, "search input renders when combined roster > 8");
		assert.match(menu.textContent, RECENT_TEAMS_HEADING);

		// Filtering hides Recents band and keeps only matching rows.
		await act(async () => {
			search.focus();
			const setter = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			).set;
			setter.call(search, "beta");
			search.dispatchEvent(new Event("input", { bubbles: true }));
		});
		assert.doesNotMatch(menu.textContent, RECENT_TEAMS_HEADING);
		assert.deepEqual(rowIds(menu), ["agent:beta"]);
		assert.ok(document.activeElement === search);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

const { HashRouter, MemoryRouter, useNavigate } = await import(
	"react-router-dom"
);

test("recent-team retargeting preserves older Back entries and independent sidebar opens", async () => {
	reset();
	window.history.replaceState(null, "", "#/chat");
	const savedOps = store().stageDraft(OPS);
	input().setCurrentInput(savedOps, "the Ops team's saved draft");
	const other = store().stageDraft(undefined, true);
	input().setCurrentInput(other, "independent work");
	const sourceKey = store().stageDraft(TEAM);
	useUiPreferencesStore.setState({
		profileRecents: { agent: [], team: ["lopdev", "ops"] },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	client.setQueryData(["desktop", "profiles"], PROFILES);
	client.setQueryData(["desktop", "teams"], TEAMS);
	const root = createRoot(container);
	let navigate;
	function ComposerField({ draftKey }) {
		const composer = useMessageInput({
			conversationId: draftKey,
			draftUnredacted: () => 5,
		});
		return React.createElement("textarea", {
			ref: composer.textareaRef,
			value: composer.inputValue,
			onChange: (event) => composer.setInputValue(event.target.value),
		});
	}
	function ActiveDraftSplash() {
		navigate = useNavigate();
		const draftKey = useCanonicalSessionsStore((state) => state.activeDraftKey);
		const draft = useCanonicalSessionsStore((state) => state.drafts[draftKey]);
		if (!draft) return null;
		return React.createElement(
			React.Fragment,
			{ key: draftKey },
			React.createElement(ChatSplashTarget, {
				target: draft.target,
				capabilities: CAPABILITIES,
				busy: Boolean(draft.pending),
				onComposerFocus: () => field()?.focus({ preventScroll: true }),
				deviceSlot: React.createElement("button", {
					"data-splash-device": "",
				}),
			}),
			React.createElement(ComposerField, { draftKey }),
		);
	}
	const quickOps = () =>
		container.querySelector('[data-splash-recent-team="ops"]');
	const field = () => container.querySelector("textarea");
	const open = (select) =>
		act(async () => {
			select();
			navigate("/chat");
		});
	const go = (delta) =>
		act(async () => {
			const pop = once(window, "popstate", {
				signal: AbortSignal.timeout(500),
			});
			navigate(delta);
			await pop;
		});
	const assertSource = () => {
		assert.equal(store().activeDraftKey, sourceKey);
		assert.deepEqual(store().drafts[sourceKey].target, OPS);
		assertDraftPayload(sourceKey, "Draft prompt");
		assert.equal(field()?.value, "Draft prompt");
	};
	try {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(
						HashRouter,
						{
							future: { v7_startTransition: true, v7_relativeSplatPath: true },
						},
						React.createElement(
							DesktopNavigationRouter,
							null,
							React.createElement(ActiveDraftSplash),
						),
					),
				),
			);
		});
		assert.ok(container.querySelector("[data-splash-device]"));
		assert.equal(quickOps()?.getAttribute("aria-pressed"), "false");
		await act(async () => {
			setDraftChoicesAndChips(sourceKey);
			const { set } = Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			);
			set.call(field(), "Draft prompt");
			field().dispatchEvent(new Event("input", { bubbles: true }));
		});
		assertDraftPayload(sourceKey, "Draft prompt");
		assert.ok(quickOps(), "the quick pick stays available after typing");

		// A → B → A, using the sidebar's select-then-route order on each visit.
		await open(() => store().openDraft(other));
		assert.equal(field()?.value, "independent work");
		await open(() => assert.equal(store().stageDraft(TEAM), sourceKey));
		const composer = field();
		composer.focus();
		composer.setSelectionRange(2, 6);
		quickOps().focus();
		await act(async () => quickOps().click());
		assert.ok(
			document.activeElement === composer,
			"a quick team pick returns typing to this draft",
		);
		assert.deepEqual([composer.selectionStart, composer.selectionEnd], [2, 6]);
		assertSource();
		assert.strictEqual(
			field(),
			composer,
			"retargeting does not remount the box",
		);
		assert.equal(quickOps()?.getAttribute("aria-pressed"), "true");

		// Updating only the newest history entry cannot satisfy the second Back.
		await go(-1);
		assert.equal(store().activeDraftKey, other);
		assert.equal(field()?.value, "independent work");
		await go(-1);
		assertSource();
		await go(1);
		assert.equal(store().activeDraftKey, other);
		await go(1);
		assertSource();

		// Exercise both sidebar actions: the entity row and the independent Drafts row.
		await open(() => store().stageDraft(OPS));
		assert.equal(store().activeDraftKey, savedOps);
		assert.equal(field()?.value, "the Ops team's saved draft");
		const rows = untargetedDraftRows(
			store().drafts,
			input().inputByConversation,
		);
		const listed = rows.find((row) => row.key === sourceKey);
		assert.equal(listed?.text, "Draft prompt");
		assert.ok(!rows.some((row) => row.key === savedOps));
		await open(() => store().openDraft(listed.key));
		assertSource();

		quickOps().focus();
		await act(async () => quickOps().click());
		assert.ok(
			document.activeElement === field(),
			"toggling the team off returns focus too",
		);
		assert.equal(store().activeDraftKey, sourceKey);
		assert.equal(store().drafts[sourceKey].target, undefined);
		assert.equal(quickOps()?.getAttribute("aria-pressed"), "false");
		assertDraftPayload(sourceKey, "Draft prompt");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

// ------------------------------------------------ minimal top-bar ChatHeader

const { renderToStaticMarkup } = await import("react-dom/server");

function renderMinimalHeader(props = {}) {
	const markup = renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			{ initialEntries: ["/chat"] },
			React.createElement(ChatHeader, {
				agentName: "Minimal Chrome Redesign",
				description: "/srv/work/local-operator-ui",
				deviceSlot: React.createElement("button", { "data-device-chip": "" }),
				draftTargetSlot: React.createElement("button", {
					"data-draft-target-chip": "team",
				}),
				...props,
			}),
		),
	);
	const host = document.createElement("div");
	host.innerHTML = markup;
	return host;
}

test("minimal top-bar ChatHeader keeps only avatar + single-line title + 3 right controls and strips legacy chips/subtitle", () => {
	reset();
	const host = renderMinimalHeader({
		renameSlotReserved: true,
		onOpenOptions: () => undefined,
		onToggleCanvas: () => undefined,
	});
	const bar = host.querySelector("[data-workspace-header]");
	assert.ok(bar, "ChatHeader wears data-workspace-header");
	assert.ok(
		bar.hasAttribute("data-titlebar-drag"),
		"top bar background is a window drag surface",
	);
	const title = host.querySelector("[data-header-title]");
	assert.ok(title, "single-line title is rendered");
	assert.equal(title.textContent, "Minimal Chrome Redesign");
	assert.equal(
		host.querySelector("[data-header-path]"),
		null,
		"path/subtitle line is removed from the top bar",
	);
	assert.equal(
		host.querySelector("[data-device-chip]"),
		null,
		"device chip is removed from the top bar",
	);
	assert.equal(
		host.querySelector("[data-draft-target-chip]"),
		null,
		"draft target chip moved to the center splash, not the top bar",
	);
	const overview = host.querySelector("[data-overview-toggle]");
	assert.ok(overview, "Overview toggle button renders in top-right cluster");
	assert.equal(overview.getAttribute("aria-pressed"), "true");
	assert.match(overview.className, ROW_SELECTED);
	assert.equal(
		overview.querySelector("[data-overview-attention-dot]"),
		null,
		"no attention dot while Overview is visible and unminimized",
	);
	const canvasTrigger = host.querySelector("[data-workspace-canvas-trigger]");
	assert.ok(canvasTrigger, "Workspace canvas launcher renders");
	assert.equal(
		canvasTrigger.getAttribute("data-workspace-canvas-trigger"),
		"closed",
	);
});

test("Overview toggle lights danger/info attention dot only when Overview is hidden or minimized and toggles store state on click", async () => {
	reset();
	useUiPreferencesStore.setState({
		overviewCardOpen: false,
		overviewCardMinimized: false,
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	const root = createRoot(container);
	const renderHeader = async (props) => {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(
						MemoryRouter,
						{ initialEntries: ["/chat"] },
						React.createElement(ChatHeader, {
							agentName: "Minimal Chrome Redesign",
							onToggleCanvas: () => undefined,
							...props,
						}),
					),
				),
			);
		});
	};
	try {
		await renderHeader({ openAsksCount: 1 });
		const infoDot = container.querySelector("[data-overview-attention-dot]");
		assert.equal(infoDot?.getAttribute("data-overview-attention-dot"), "info");

		await renderHeader({
			openAsksCount: 1,
			mcpServers: [
				{
					name: "linear",
					status: "auth_required",
					problem: true,
					toolCount: null,
					qualifier: null,
					error: null,
				},
			],
		});
		const dangerDot = container.querySelector("[data-overview-attention-dot]");
		assert.equal(
			dangerDot?.getAttribute("data-overview-attention-dot"),
			"danger",
			"danger takes precedence over info when an MCP problem exists",
		);

		// Clicking the Overview toggle opens Overview and clears the dot.
		await act(async () => {
			container.querySelector("[data-overview-toggle]").click();
		});
		assert.equal(useUiPreferencesStore.getState().overviewCardOpen, true);
		assert.equal(
			container.querySelector("[data-overview-attention-dot]"),
			null,
			"dot clears once Overview is expanded",
		);

		// While yielded to a wide Right Canvas, the top-right Overview button stays
		// unselected with its attention dot and routes clicks to ephemeral peek.
		let peekToggles = 0;
		await renderHeader({
			openAsksCount: 1,
			overviewYielded: true,
			overviewOverlayPeek: false,
			onToggleOverviewPeek: () => {
				peekToggles += 1;
			},
		});
		const yieldedToggle = container.querySelector("[data-overview-toggle]");
		assert.equal(yieldedToggle.getAttribute("aria-pressed"), "false");
		assert.equal(
			container
				.querySelector("[data-overview-attention-dot]")
				?.getAttribute("data-overview-attention-dot"),
			"info",
		);
		await act(async () => {
			yieldedToggle.click();
		});
		assert.equal(peekToggles, 1);
		assert.equal(useUiPreferencesStore.getState().overviewCardOpen, true);
		assert.equal(useUiPreferencesStore.getState().overviewCardMinimized, false);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

test("WorkspaceCanvasTrigger opens launcher menu at 0 tabs and 1-click directly reopens saved tabs when closed", async () => {
	reset();
	const convId = "canvas-reopen-conv";
	useCanvasStore.setState({ conversations: {} });
	useUiPreferencesStore.setState({
		isRightCanvasOpen: false,
		rightSlotRoute: { mounted: true, session: true },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	const root = createRoot(container);
	const renderHeader = async () => {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(
						MemoryRouter,
						{ initialEntries: ["/chat"] },
						React.createElement(ChatHeader, {
							agentName: "Canvas Toggle Test",
							canvasConversationId: convId,
							sessionId: convId,
						}),
					),
				),
			);
		});
	};
	try {
		// 0 saved tabs -> launcher dropdown trigger.
		await renderHeader();
		const launcherBtn = container.querySelector(
			"[data-workspace-canvas-trigger]",
		);
		assert.equal(
			launcherBtn.getAttribute("data-workspace-canvas-trigger"),
			"closed",
		);
		assert.equal(
			launcherBtn.getAttribute("data-workspace-canvas-action"),
			"launcher",
		);

		// Seed a saved tab while canvas is closed -> 1-click direct reopen button.
		await act(async () => {
			useCanvasStore.getState().openCanvasTab(convId, FILES_CANVAS_TAB);
			useUiPreferencesStore.getState().setRightCanvasOpen(false);
		});
		await renderHeader();
		const reopenBtn = container.querySelector(
			"[data-workspace-canvas-trigger]",
		);
		assert.equal(
			reopenBtn.getAttribute("data-workspace-canvas-trigger"),
			"closed",
		);
		assert.equal(
			reopenBtn.getAttribute("data-workspace-canvas-action"),
			"reopen",
		);
		await act(async () => {
			reopenBtn.click();
		});
		assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, true);
		const closeBtn = container.querySelector("[data-workspace-canvas-trigger]");
		assert.equal(
			closeBtn.getAttribute("data-workspace-canvas-trigger"),
			"open",
		);
		await act(async () => {
			closeBtn.click();
		});
		assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, false);
		assert.equal(
			useCanvasStore.getState().conversations[convId]?.tabs.length,
			1,
			"closing preserves saved canvas tabs for next 1-click reopen",
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

test("ChatHeader split mode mounts dockedCanvasHeaderSlot aligned to dockedCanvasWidth and hides duplicate canvas launcher", async () => {
	reset();
	const convId = "sess-split-header";
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(
						MemoryRouter,
						{ initialEntries: ["/chat"] },
						React.createElement(ChatHeader, {
							agentName: "Split Header Session",
							canvasConversationId: convId,
							sessionId: convId,
							dockedCanvasWidth: 460,
							dockedCanvasHeaderSlot: React.createElement(
								"div",
								{ "data-test-docked-tabs": "true" },
								"Files",
							),
						}),
					),
				),
			);
		});
		const header = container.querySelector("[data-workspace-header]");
		assert.ok(header);
		assert.equal(header.hasAttribute("data-workspace-header-split"), true);
		assert.equal(
			header.style.getPropertyValue("--workspace-canvas-header-w"),
			"460px",
		);
		assert.ok(header.querySelector("[data-workspace-header-chat]"));
		const canvasSlot = header.querySelector(
			"[data-workspace-header-canvas-tabs]",
		);
		assert.ok(canvasSlot);
		assert.ok(canvasSlot.querySelector('[data-test-docked-tabs="true"]'));
		assert.equal(
			header.querySelector("[data-workspace-canvas-trigger]"),
			null,
			"docked split header delegates canvas close to the docked tab strip",
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

test("subtle new-chat splash triggers use ghost rest chrome and drop repeated quick-pick icons", async () => {
	reset();
	assert.ok(draftTargetChipClass(false).includes("bg-transparent"));
	assert.ok(!draftTargetChipClass(false).includes("bg-surface"));
	assert.ok(
		draftTargetChipClass(false, true).includes(
			"bg-row-selected font-medium text-ink",
		),
	);
	assert.ok(draftTargetQuickPickClass(false, false).includes("bg-transparent"));
	assert.ok(draftTargetQuickPickClass(false, false).includes("text-ink-dim"));
	assert.ok(!draftTargetQuickPickClass(false, false).includes("bg-surface"));
	assert.ok(
		draftTargetQuickPickClass(true, false).includes(
			"bg-row-selected font-medium text-ink",
		),
	);

	useUiPreferencesStore.getState().rememberProfile("team", "lopdev");
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	client.setQueryData(["desktop", "profiles"], PROFILES);
	client.setQueryData(["desktop", "teams"], TEAMS);
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(ChatSplashTarget, {
						target: undefined,
						capabilities: CAPABILITIES,
						deviceSlot: React.createElement(
							"button",
							{ type: "button", "data-test-device-btn": "" },
							"This device",
						),
					}),
				),
			);
		});
		const quickBtn = container.querySelector(
			'[data-splash-recent-team="lopdev"]',
		);
		assert.ok(quickBtn);
		assert.equal(
			quickBtn.querySelector("svg"),
			null,
			"recent team quick-pick drops repeated Users glyph for a sleek inline rhythm",
		);
		const deviceWrapper = container.querySelector("[data-splash-device-slot]");
		assert.ok(deviceWrapper);
		assert.ok(
			deviceWrapper.className.includes("has-[button]:inline-flex"),
			"separator dot hides automatically when single-device slot renders null",
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

test("ChatDeviceSlot defers peers.list and networks.list while session_catalogue v2 initial head is pending", async () => {
	reset();
	useCanonicalSessionsStore.setState({
		head: { ...useCanonicalSessionsStore.getState().head, at: 0 },
		catalogueError: null,
	});
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
		},
	});
	client.setQueryData(["desktop", "capabilities"], {
		desktop_available: true,
		features: { peers: 1, session_catalogue: 2 },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(ChatDeviceSlot, { draftKey: "draft:1" }),
				),
			);
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 15));
		});
		assert.equal(
			requests.filter(
				(req) => req.op === "peers.list" || req.op === "networks.list",
			).length,
			0,
			"ChatDeviceSlot must not fire peers.list or networks.list while initial catalogue is pending",
		);

		// Once initial catalogue head settles, both mesh reads release.
		await act(async () => {
			useCanonicalSessionsStore.setState({
				head: { ...useCanonicalSessionsStore.getState().head, at: 1 },
			});
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		const meshOps = requests
			.filter((req) => req.op === "peers.list" || req.op === "networks.list")
			.map((req) => req.op);
		assert.ok(meshOps.includes("peers.list"), "peers.list fires after settle");
		assert.ok(
			meshOps.includes("networks.list"),
			"networks.list fires after settle",
		);

		// Older backend without session_catalogue v2 does not wait even at head.at === 0.
		await act(async () => root.render(null));
		requests.length = 0;
		client.clear();
		client.setQueryData(["desktop", "capabilities"], {
			desktop_available: true,
			features: { peers: 1 },
		});
		useCanonicalSessionsStore.setState({
			head: { ...useCanonicalSessionsStore.getState().head, at: 0 },
			catalogueError: null,
		});
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(ChatDeviceSlot, { draftKey: "draft:1" }),
				),
			);
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		const legacyOps = requests
			.filter((req) => req.op === "peers.list" || req.op === "networks.list")
			.map((req) => req.op);
		assert.ok(legacyOps.includes("peers.list"));
		assert.ok(legacyOps.includes("networks.list"));
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
