import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * A DRAFT PANE'S SLASH IDENTITY (issue #780), pinned at the two seams the live
 * bug crossed and at the wire that refused it.
 *
 * WHAT WENT WRONG, and why the fixtures could not see it: typing `/team` or
 * `/agent` on a new chat fired `commands.entities` with the pane's synthetic
 * `draft:<uuid>` key. The op schema (`desktop-contract.ts` `sessionIdPattern`)
 * refuses that key, so the query errored and the popup drew "The list could not
 * be loaded. Try again." until a first send created a session — while every
 * fixture-staged rig passed, because a story bridge answers whatever op it is
 * handed and no schema runs there. The same class was fixed once for `/mcp`
 * alone (`mcp-catalog.ts` `mcpTransportSession`, PR #726), whose comment
 * records the live 422.
 *
 * THE ARMS THAT CAN BE RED, and why they are the honest ones:
 *
 *  1. The WIRE arm (always true, the negative control): the raw draft key is
 *     exactly what `commands.entities`' schema refuses, and a canonical id is
 *     what it accepts. A test that cannot fail is not evidence; this arm proves
 *     the refusal half is real on the tree being tested.
 *  2. The REGISTRY arm: the two rows a draft pane must answer through the
 *     sessionless roster reads are DECLARED as such (`draftIdentity` on the
 *     destination table, the same per-row opt-in pattern `sessionless` uses).
 *     On the broken tree this fails — the field does not exist — and it is the
 *     cheap, focused form of the report's feature half.
 *  3. The GATE arm: the composer no longer keys its entity session on
 *     `sessionStatus` (which a DRAFT pane supplies from the preview) but routes
 *     the conversation key through the wire's own pattern. On the broken tree
 *     this fails, naming the exact line the report cites.
 *  4. The YIELD arm (design round 1, D3): below the roster the empty-state
 *     splash is a surface this branch's popup would newly cover, and clearing
 *     it by a height cap is arithmetically impossible (the popup's fixed bottom
 *     leaves 77.9px, less than its label and footer), so the shipped
 *     arrangement is a YIELD — the splash is not drawn while the argument list
 *     is open. A source fact, pinned here because the frame that shows it needs
 *     a rig.
 *  5. The GUARD arm (review round 3, F1): the draft roster's `emptyCopy` must
 *     be gated on the roster being empty, because `argumentEmptyCopy` reads it
 *     AHEAD of its matcher arm — set unconditionally, it answers a query that
 *     merely matched nothing with a false claim about the workspace. Pinned as
 *     resolver behaviour (the real function, both states) plus the arm's own
 *     guard in the source.
 *
 * These run against the SHIPPED modules (`picker-registry.tsx`,
 * `desktop-contract.ts`) and the shipped SOURCE (message-input.tsx), the same
 * pattern `draft-selection.test.mjs` uses for call-site facts no fixture can
 * see. The draft identity's store half (`restageDraft`) is pinned beside them;
 * the live path is exercised by the desktop suite and the review rounds.
 */

const COMPOSER =
	"src/renderer/src/shared/components/composer/message-input.tsx";
const SLASH_COMMANDS =
	"src/renderer/src/features/chat/components/slash-commands.tsx";
const DISPATCH = "src/renderer/src/features/chat/components/slash-dispatch.ts";

/* Hoisted for the linter (`useTopLevelRegex`), like the assertions they feed. */
const SLASH_SESSION_STATUS_GATE = /slashSessionId\s*=\s*sessionStatus\s*\?/;
const SLASH_SESSION_PATTERN_GATE =
	/const slashSessionId = entitySessionId\(conversationId\)/;
const DRAFT_STAGE_DISPATCHER_GATE =
	/row\.kind === "argument" &&\s*!paneHasSession &&\s*Boolean\(onSlashCommand\)/;
const SPLASH_YIELDS_TO_PICKER =
	/showEmptyChatPrompt && !\(slash\.open && slash\.phase === "argument"\)/;
const SPLASH_CLASS_READS_YIELD =
	/showSplash\s*\?\s*"flex w-full shrink-0 flex-col items-center gap-6 py-4"\s*:\s*"hidden"/;
const DRAFT_ROSTER_EMPTY_COPY_GUARD =
	/emptyCopy:\s*rows\.length === 0\s*\?\s*draftRosterSource/;
/* The one predicate's call sites (agent review round 1, F5). */
const DRAFT_ROUTE_CALL = /draftSelectionRoute\(\s*([^)]*)\)/g;
const DRAFT_ROUTE_CAPABILITIES_ARG = /capabilities\.data/;
const DRAFT_PRESENTER_FORWARD =
	/\.\.\.\(carriedDraft \? \{ draft: carriedDraft \} : \{\}\)/;

/*
 * Set up browser globals before bundling the stores (which read localStorage
 * at creation) or mounting the real composer for the submit case.
 */
const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const { window } = dom;
const realSetTimeout = globalThis.setTimeout;

for (const [key, value] of Object.entries({
	window,
	document: window.document,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	navigator: {
		platform: "MacIntel",
		userAgent: window.navigator.userAgent,
	},
	HTMLElement: window.HTMLElement,
	HTMLTextAreaElement: window.HTMLTextAreaElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLButtonElement: window.HTMLButtonElement,
	Element: window.Element,
	Node: window.Node,
	Event: window.Event,
	KeyboardEvent: window.KeyboardEvent,
	InputEvent: window.InputEvent,
	MouseEvent: window.MouseEvent,
	ClipboardEvent: window.ClipboardEvent,
	CustomEvent: window.CustomEvent,
	FocusEvent: window.FocusEvent,
	getComputedStyle: window.getComputedStyle.bind(window),
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: window.MutationObserver,
	requestAnimationFrame: (callback) => realSetTimeout(() => callback(0), 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
})) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
Object.defineProperty(window.document, "visibilityState", { value: "hidden" });
Object.defineProperty(window.document, "hidden", { value: true });
const noMediaMatch = {
	matches: false,
	addListener() {},
	removeListener() {},
	addEventListener() {},
	removeEventListener() {},
};
window.matchMedia = () => noMediaMatch;
window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async (channel) =>
			channel === "get-platform-info" ? { platform: "darwin" } : undefined,
	},
};

const worktree = process.cwd();
const bundle = await build({
	stdin: {
		contents: [
			'export { desktopRequestSchema } from "./src/shared/desktop-contract";',
			'export { DESTINATIONS, destinationNeedsSession, draftSelectionRoute, draftStageForSource } from "./src/renderer/src/features/chat/pickers/picker-registry";',
			'export { argumentEmptyCopy, entitySessionId } from "./src/renderer/src/features/chat/components/slash-contract";',
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";',
			'export { MessageInput } from "./src/renderer/src/shared/components/composer/message-input";',
			'export { useSlashDispatch } from "./src/renderer/src/features/chat/components/slash-dispatch";',
			'export { untargetedDraftRows } from "./src/renderer/src/features/chat/draft-rows";',
			'export { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
			'export { MemoryRouter } from "react-router-dom";',
		].join("\n"),
		resolveDir: worktree,
		loader: "tsx",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	jsx: "automatic",
	alias: {
		"@shared": `${worktree}/src/renderer/src/shared`,
		"@features": `${worktree}/src/renderer/src/features`,
		"@assets": `${worktree}/src/renderer/src/assets`,
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	write: false,
});
/*
 * The bundle goes to a FILE rather than a data: URL, because it keeps react
 * external and a data: URL has no node_modules beside it to resolve them from
 * (measured: ERR_INVALID_URL on `react`). Written beside this file so module
 * resolution walks up the same tree the real suite does, and removed as soon as
 * it is imported.
 */
const bundlePath = new URL(
	`./_draft-slash-identity-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let desktopRequestSchema;
let DESTINATIONS;
let destinationNeedsSession;
let draftSelectionRoute;
let draftStageForSource;
let argumentEmptyCopy;
let entitySessionId;
let useCanonicalSessionsStore;
let useConversationInputStore;
let MessageInput;
let useSlashDispatch;
let untargetedDraftRows;
let QueryClient;
let QueryClientProvider;
let MemoryRouter;
try {
	({
		desktopRequestSchema,
		DESTINATIONS,
		destinationNeedsSession,
		draftSelectionRoute,
		draftStageForSource,
		argumentEmptyCopy,
		entitySessionId,
		useCanonicalSessionsStore,
		useConversationInputStore,
		MessageInput,
		useSlashDispatch,
		untargetedDraftRows,
		QueryClient,
		QueryClientProvider,
		MemoryRouter,
	} = await import(bundlePath.href));
} finally {
	await unlink(bundlePath);
}

const parses = (payload) => desktopRequestSchema.safeParse(payload).success;

test("a draft key is exactly what commands.entities' schema refuses (the wire class)", () => {
	// The negative control: the raw pair the broken tree sent. Both the draft
	// key and a non-hex key fail; a canonical 12-hex id passes.
	assert.equal(
		parses({
			op: "commands.entities",
			sessionId: "draft:1234",
			command: "team",
		}),
		false,
	);
	assert.equal(
		parses({
			op: "commands.entities",
			sessionId: "abcdef123456",
			command: "team",
		}),
		true,
	);
});

test("the team and agent rows are declared draft-answerable in the registry", () => {
	/*
	 * The feature half's cheap form: on a pane with no conversation these two
	 * destinations are answered through the sessionless roster reads and a pick
	 * STAGES the draft's identity. The declaration is the per-row opt-in, and no
	 * other picker row may carry it (a widening would let `/skills` or `/mcp`
	 * claim a draft route they do not have).
	 */
	assert.equal(DESTINATIONS["session.team"].draftIdentity, "team");
	assert.equal(DESTINATIONS["session.agent"].draftIdentity, "agent");
	for (const [destination, entry] of Object.entries(DESTINATIONS)) {
		if (entry.kind !== "picker") continue;
		if (destination === "session.team" || destination === "session.agent")
			continue;
		assert.equal(
			entry.draftIdentity,
			undefined,
			`${destination} must not declare a draft identity`,
		);
	}
	/*
	 * AND THE PREDICATE ITSELF IS UNCHANGED (deliberately, issue #780): these
	 * two destinations still address a conversation in the ordinary sense — the
	 * refusal copy, the palette's "does this need a chat" route question and the
	 * footer's pane clause all read it — while the draft route is the ROW's
	 * own `draftIdentity`, read by the dispatcher before that refusal and by the
	 * composer's pick. Flipping this predicate is what would silently change the
	 * palette's navigation.
	 */
	assert.equal(destinationNeedsSession("session.team"), true);
	assert.equal(destinationNeedsSession("session.agent"), true);
	/*
	 * The composer's own walk from an inline source to the stage it performs,
	 * derived from the same table — and nothing for the lists that are only
	 * honoured on a session.
	 */
	assert.equal(draftStageForSource("team"), "team");
	assert.equal(draftStageForSource("agent"), "agent");
	assert.equal(draftStageForSource("model"), undefined);
	assert.equal(draftStageForSource("mcp"), undefined);
	assert.equal(draftStageForSource(undefined), undefined);
});

test("the fast row's pick is carried by a draft's own selection (issue #1265)", () => {
	/*
	 * The ROW's opt-in, and the dispatcher's rule read off it. A dial is a property
	 * of the model a conversation is born on, so on a pane with no session the pick
	 * cannot travel the command path; it travels the pane's selection. `/fast` is
	 * the first row to declare that, and the typed command is its only door (the
	 * model and effort dialogs have chips; this one has none), which is why the same
	 * shared `useDraftPick` resolver the two chips reach is the one it reaches.
	 *
	 * ITS VALUE IS THE CAPABILITY ITS PICK NEEDS (agent review round 1, F1), not a
	 * bare `true`: the draft model is `extra="forbid"` on the core, so a backend
	 * that can select a draft's model (`draft_selection`) but does not carry the
	 * dial (`draft_fast`) would refuse the WHOLE body the moment `/fast` opened on
	 * it. The row names the key; the route asks it.
	 */
	assert.equal(DESTINATIONS["session.fast"].draftSelection, "draft_fast");
	for (const [destination, entry] of Object.entries(DESTINATIONS)) {
		if (entry.kind !== "picker" || destination === "session.fast") continue;
		assert.equal(
			entry.draftSelection,
			undefined,
			`${destination} must not claim a draft selection route`,
		);
	}
	/*
	 * THE PREDICATE IS UNCHANGED, as `draftIdentity`'s rows keep it: `/fast` still
	 * addresses a conversation in the ordinary sense, which is what the palette's
	 * "does this need a chat" routing and the composer's pane clause read. Only the
	 * ROW says a draft may carry the pick.
	 */
	assert.equal(destinationNeedsSession("session.fast"), true);
	const draft = { target: { cwd: "/tmp/example" }, select: () => undefined };
	/* The two capability documents the route is asked with: a core that carries
	 * the birth field, and the one that shipped `draft_selection` without it. */
	const CAPABLE = {
		desktop_available: true,
		features: { draft_selection: 1, draft_fast: 1 },
	};
	const NO_FAST = {
		desktop_available: true,
		features: { draft_selection: 1 },
	};
	/*
	 * FOUR conditions, and each one is a way the route must answer "no":
	 */
	assert.equal(draftSelectionRoute("session.fast", "", draft, CAPABLE), draft);
	/*
	 * The fourth: the capability the row NAMES (agent review round 1, F1). A core
	 * that advertises `draft_selection` but not `draft_fast` cannot carry the field
	 * its pick writes, so the ordinary refusal is the answer - not a dialog whose
	 * premium acknowledgement can only end in a 422 for the whole create body.
	 */
	assert.equal(
		draftSelectionRoute("session.fast", "", draft, NO_FAST),
		undefined,
		"`draft_selection` without `draft_fast` must not open the draft's fast route",
	);
	assert.equal(
		draftSelectionRoute("session.fast", "", draft, undefined),
		undefined,
		"no capability answer (an unpaired backend) is not an advertisement",
	);
	for (const args of ["on", "off", " on "]) {
		assert.equal(
			draftSelectionRoute("session.fast", args, draft, CAPABLE),
			undefined,
			`\`/fast ${args}\` is the owner's argument form, not the draft's pick`,
		);
	}
	assert.equal(
		draftSelectionRoute("session.fast", "", undefined, CAPABLE),
		undefined,
		"no draft context (no preview answered, or no capability) means the ordinary refusal",
	);
	for (const destination of [
		"session.model",
		"session.effort",
		"session.team",
		"session.agent",
		"help",
		"theme",
		"info",
		"usage",
		undefined,
	]) {
		assert.equal(
			draftSelectionRoute(destination, "", draft, CAPABLE),
			undefined,
			`${destination} must not be handed the pane's selection`,
		);
	}
});

test("the dispatcher asks the one route predicate at both of its call sites (agent review round 1, F5)", () => {
	/*
	 * ONE PREDICATE, TWO CALLERS - the claim the PR body makes and that nothing
	 * used to guard (agent review round 1, F5). Inline the conditions back into the
	 * gate and the suite stayed green, so the shared function's whole reason (a row
	 * cannot be exempted from the refusal without being presented with the context
	 * it was exempted for) had no regression guard.
	 *
	 * Counted rather than named, because the failure this pins is a second COPY of
	 * the rule: a third call site would itself be a change this test should see, and
	 * one it can accept deliberately by raising the number here.
	 */
	const source = readFileSync(DISPATCH, "utf8");
	const calls = [...source.matchAll(DRAFT_ROUTE_CALL)];
	assert.equal(
		calls.length,
		2,
		`expected exactly the gate and the presenter to ask draftSelectionRoute, found ${calls.length}`,
	);
	for (const call of calls) {
		assert.match(
			call[1],
			DRAFT_ROUTE_CAPABILITIES_ARG,
			"both call sites must ask with the backend's own capability document",
		);
	}
	/*
	 * The PRESENTER half: the gate can exempt a row only if the dialog it mounts is
	 * handed the pane's selection, and this is the line that does it.
	 */
	assert.match(
		source,
		DRAFT_PRESENTER_FORWARD,
		"the presenter must forward the draft the gate passed",
	);
});

test("the composer's entity session is gated on the wire's own pattern, not sessionStatus", () => {
	const source = readFileSync(COMPOSER, "utf8");
	/*
	 * The exact expression the report cites (:2826). A draft pane supplies
	 * `sessionStatus` from the preview, so keying on it hands the entity query
	 * the pane's synthetic `draft:<uuid>` — the key the schema refuses.
	 */
	assert.doesNotMatch(
		source,
		SLASH_SESSION_STATUS_GATE,
		"slashSessionId must not key on sessionStatus (a draft pane supplies it from the preview)",
	);
	assert.match(
		source,
		SLASH_SESSION_PATTERN_GATE,
		"slashSessionId routes the conversation key through the wire's own session pattern",
	);
});

test("the draft-stage pick requires a wired dispatcher, so the config box stays inert", () => {
	const source = readFileSync(COMPOSER, "utf8");
	/*
	 * The config box (`agents/config-run/config-composer.tsx`, which mounts this
	 * composer with no `onSlashCommand` — its own comment: the command write
	 * paths stay closed) also has no session, so `!paneHasSession` alone let a
	 * team-row pick there restage a CHAT draft from a page that writes nothing
	 * (review round 1, M1). Those rows are `runs: false`, so `shouldRun` can
	 * never pass for them and this branch — which must sit before it — carries
	 * the dispatcher term itself; pinned here so a refactor cannot drop it
	 * silently.
	 */
	assert.match(
		source,
		DRAFT_STAGE_DISPATCHER_GATE,
		"the draft-stage pick must require an onSlashCommand-backed host",
	);
});

test("the splash the roster would cover yields while the argument picker is open", () => {
	const source = readFileSync(COMPOSER, "utf8");
	/*
	 * Design round 1, D3: the roster reaches up into the empty-state splash, and
	 * clearing the band by a height cap is arithmetically impossible (the popup's
	 * fixed bottom leaves 77.9px there — less than its label and footer), so the
	 * shipped arrangement is a YIELD: the splash's drawn-state reads the slash
	 * state's ARGUMENT phase. Pinned as a source fact like the arm above,
	 * because the frame that shows it needs a rig; the conditional's two terms
	 * are the whole arrangement, and the command phase is deliberately not in
	 * them (a pre-existing overlay this fix does not touch).
	 */
	assert.match(
		source,
		SPLASH_YIELDS_TO_PICKER,
		"the splash's drawn-state must yield while the slash argument list is open",
	);
	assert.match(
		source,
		SPLASH_CLASS_READS_YIELD,
		"the splash group's class must read the yielding flag, not the raw prompt flag",
	);
});

test("a no-match draft roster query keeps the matcher sentence (the F1 guard)", () => {
	/*
	 * Review round 3, F1: `argumentEmptyCopy` (the REAL resolver) reads
	 * `emptyCopy` ahead of its matcher arm — asserted first below, because that
	 * precedence is exactly why the arm must guard the copy. The two states are
	 * then the arm's two possible outputs: the guarded copy when the WHOLE
	 * roster has no rows, and `undefined` when a query merely filtered every
	 * row out (`argumentRows` returns the unfiltered roster; the filter runs
	 * later in `argumentMatches`) — with the resolver printing the matcher
	 * sentence for the latter and never claiming the workspace is empty.
	 *
	 * THE SOURCE PIN IS ANCHORED to the draft arm (`? draftRosterSource`)
	 * because the `/mcp` arm carries the identical `emptyCopy: rows.length === 0`
	 * prefix — an unanchored regex stayed green on the very regression it names
	 * (review round 4, R4-1: the guard was proven able to fail by textually
	 * reverting the arm, see the round's remediation note).
	 */
	assert.equal(
		argumentEmptyCopy({
			needsSession: false,
			error: null,
			loading: false,
			rows: [{ value: "lopdev" }],
			emptyCopy: "No teams are registered.",
		}),
		"No teams are registered.",
		"`emptyCopy` outranks the matcher arm — which is why the arm must guard it",
	);
	assert.equal(
		argumentEmptyCopy({
			needsSession: false,
			error: null,
			loading: false,
			rows: [],
			emptyCopy: "No teams are registered.",
		}),
		"No teams are registered.",
		"an empty roster keeps D2's sentence",
	);
	assert.equal(
		argumentEmptyCopy({
			needsSession: false,
			error: null,
			loading: false,
			rows: [{ value: "lopdev" }],
			emptyCopy: undefined,
		}),
		"No matches. Enter runs the command.",
		"a query matching nothing against a non-empty roster keeps the matcher sentence",
	);
	assert.match(
		readFileSync(SLASH_COMMANDS, "utf8"),
		DRAFT_ROSTER_EMPTY_COPY_GUARD,
		"the draft arm's emptyCopy must be conditional on the whole roster being empty",
	);
});

test("the gate drops a draft key and keeps a canonical id (what may key the entity lists)", () => {
	assert.equal(entitySessionId("abcdef123456"), "abcdef123456");
	assert.equal(entitySessionId("draft:1234"), undefined);
	assert.equal(entitySessionId("draft:team:engineering"), undefined);
	assert.equal(entitySessionId("mini-view:unseated"), undefined);
	assert.equal(entitySessionId("send:abcdef123456"), undefined);
	// Case-sensitive, like the wire: the schema's own test.
	assert.equal(entitySessionId("ABCDEF123456"), undefined);
	assert.equal(entitySessionId(undefined), undefined);
	assert.equal(entitySessionId(""), undefined);
});

test("restage applies the picked target and replaces the command on the same row", () => {
	const input = () => useConversationInputStore.getState();
	const canonical = () => useCanonicalSessionsStore.getState();
	const from = canonical().stageDraft(undefined, true);
	input().setComposerText(from, "/team engineering please fix the flaky test");
	const key = canonical().restageDraft(
		{ kind: "team", name: "engineering" },
		"please fix the flaky test",
	);
	assert.equal(key, from);
	assert.equal(canonical().activeDraftKey, key);
	assert.deepEqual(canonical().drafts[key]?.target, {
		kind: "team",
		name: "engineering",
	});
	assert.equal(input().getCurrentInput(key), "please fix the flaky test");
});

test("a bare restage carries the box as it stands", () => {
	const from = useCanonicalSessionsStore.getState().stageDraft(undefined, true);
	useConversationInputStore.getState().setComposerText(from, "hello");
	const key = useCanonicalSessionsStore
		.getState()
		.restageDraft({ kind: "agent", name: "scout" });
	assert.equal(key, from);
	assert.equal(
		useConversationInputStore.getState().getCurrentInput(key),
		"hello",
	);
});

test("submitting /team keeps its tails and reopens an attachment-only draft without sending", async (t) => {
	const React = await import("react");
	const { act } = React;
	const { createRoot } = await import("react-dom/client");
	const commands = [
		{
			name: "team",
			aliases: [],
			description: "Choose a team",
			category: "chat",
			destination: "session.team",
			consumes_prompt: true,
			argument_shape: "any",
			arguments: ["name", "request"],
		},
	];
	const capabilities = {
		desktop_available: true,
		features: { commands: 1, team_catalogue: 1 },
	};
	const teams = [
		{ id: "qa", name: "qa-team", label: "QA" },
		{ id: "ops", name: "ops", label: "Ops" },
	];
	const requests = [];
	window.api = {
		desktop: {
			request: async ({ op }) => {
				requests.push(op);
				const result =
					op === "commands.list"
						? { commands }
						: op === "capabilities"
							? capabilities
							: op === "teams.list"
								? { teams }
								: {};
				return { status: 200, body: { result } };
			},
		},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const root = createRoot(window.document.getElementById("root"));
	t.after(async () => {
		await act(() => root.unmount());
		client.clear();
		window.api = undefined;
		window.close();
	});
	client.setQueryData(["desktop", "capabilities"], capabilities);
	client.setQueryData(["desktop", "commands", "en"], commands);
	client.setQueryData(["desktop", "teams"], teams);
	const canonical = () => useCanonicalSessionsStore.getState();
	const input = () => useConversationInputStore.getState();
	const unrelated = canonical().stageDraft(undefined, true);
	input().setComposerText(unrelated, "independent draft");
	const unrelatedDraft = canonical().drafts[unrelated];
	const unrelatedInput = input().inputByConversation[unrelated];
	const origin = canonical().stageDraft(
		{ kind: "team", name: "qa-team" },
		true,
	);
	const file = { id: "fixture-file", path: "/fixture/notes.txt" };
	const model = {
		provider: "fixture-provider",
		model_id: "fixture-model",
		reasoning_effort: "high",
	};
	input().addAttachment(origin, file);
	canonical().setDraftModel(origin, model);
	const outcomes = [];
	const sends = [];
	function Composer() {
		const key = useCanonicalSessionsStore((state) => state.activeDraftKey);
		const { dispatchFromControl } = useSlashDispatch({
			paneIdentity: key,
			sessionId: undefined,
			canonical: { status: "unavailable", frontend: null },
			addMessage: () => {},
			rebind: () => {},
		});
		return React.createElement(MessageInput, {
			key,
			conversationId: key,
			cwd: "/fixture",
			isLoading: false,
			messages: [],
			onSendMessage: async (text) => {
				sends.push(text);
				return true;
			},
			onSlashCommand: async (invocation) => {
				const outcome = await dispatchFromControl(invocation);
				outcomes.push(outcome);
				return outcome;
			},
		});
	}
	await act(async () =>
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(
					MemoryRouter,
					{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
					React.createElement(Composer),
				),
			),
		),
	);
	const field = window.document.querySelector('textarea[aria-label="Message"]');
	const { set } = Object.getOwnPropertyDescriptor(
		window.HTMLTextAreaElement.prototype,
		"value",
	);
	for (const [name, tail] of [
		["qa-team", "Keep the same-team tail"],
		["ops", "Keep the changed-team tail"],
		["qa-team", ""],
	]) {
		const command = ["/team", name, tail].filter(Boolean).join(" ");
		await act(() => {
			set.call(field, command);
			field.setSelectionRange(command.length, command.length);
			field.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		assert.equal(field.value, command);
		await act(() =>
			field
				.closest("form")
				.dispatchEvent(
					new window.Event("submit", { bubbles: true, cancelable: true }),
				),
		);
		assert.equal(canonical().activeDraftKey, origin);
		assert.deepEqual(canonical().drafts[origin].target, { kind: "team", name });
		assert.equal(field.value, tail);
		assert.equal(input().getCurrentInput(origin), tail);
	}

	// The team row still opens its own draft. The independent draft needs its
	// own normal sidebar entry when the command leaves a file but no text.
	let dedicated;
	await act(() => {
		dedicated = canonical().stageDraft({ kind: "team", name: "qa-team" });
	});
	assert.notEqual(dedicated, origin);
	assert.equal(canonical().activeDraftKey, dedicated);
	assert.deepEqual(
		input().inputByConversation[dedicated]?.attachments ?? [],
		[],
	);
	const listed = untargetedDraftRows(
		canonical().drafts,
		input().inputByConversation,
	).find((row) => row.key === origin);
	assert.ok(listed, "the original file-only draft needs a reopen row");
	assert.equal(listed.label, "Draft: New chat");
	await act(() => canonical().openDraft(listed.key));
	assert.equal(canonical().activeDraftKey, origin);
	assert.equal(input().getCurrentInput(origin), "");
	assert.deepEqual(input().inputByConversation[origin].attachments, [file]);
	assert.deepEqual(canonical().drafts[origin].model, model);
	assert.strictEqual(canonical().drafts[unrelated], unrelatedDraft);
	assert.strictEqual(input().inputByConversation[unrelated], unrelatedInput);
	assert.deepEqual(outcomes, [
		"draft-applied",
		"draft-applied",
		"draft-applied",
	]);
	assert.deepEqual(sends, []);
	assert.ok(!requests.includes("sessions.create"));
});
