import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { build } from "esbuild";
const ANY_MODULE_RE = /.*/;

/*
 * The regex literals this file uses, at TOP LEVEL: the repository's lint contract for
 * `scripts/` treats an inline literal as a per-call allocation, and this gate reads the
 * whole file rather than only the diff, so a hoist is the fix that keeps it green.
 */
const DESKTOP_API_IMPORT_RE = /@shared\/api\/local-operator\/desktop-api/;
const ECHO_HOOK_IMPORT_RE = /@shared\/hooks\/use-canonical-session/;
const ARCHIVED_RE = /archived/;
const BODY_FOCUS_RE = /document\.body\.focus\(\)/;
const HEAD_KEEP_OPEN_RE =
	/keepIds:\s*\[\s*\.\.\.\(state\.activeSessionId === null/;
const COLLAPSE_FILTER_RE =
	/!owned\.has\(row\.session_id\)[\s\S]{0,200}?fromHeadPage\.has\(row\.session_id\)[\s\S]{0,200}?row\.session_id === active/;
const WITHHELD_CLAMP_RE =
	/view\.forbidden\s*\?\s*"line-clamp-4 text-meta text-ink-dim"\s*:\s*"line-clamp-2 text-meta text-ink-dim"/;
const BADGE_SR_ONLY_RE =
	/\{badge > 0 && \(\s*<span className="sr-only">\{groupBadgeLabel\(badge\)\}<\/span>/;
const DISCLOSURE_LABEL_RE =
	/DISCLOSURE_LABELS|ui\.chat\.sidebar\.entity\.expand_chats/;
const MORE_IN_ARIA_RE =
	/aria-label=\{t\("ui\.chat\.sidebar\.entity\.more_in", \{\s*label: foot\.aria,\s*name: displayName,\s*\}\)\}/;

/*
 * THE PAGED CATALOGUE, driven through the shipped store and the shipped
 * decisions.
 *
 * WHAT THIS SUITE IS FOR, in one line: the operator's "no chats are showing up"
 * was two mechanisms (a whole-catalogue read refired on every catalogue frame,
 * and an empty sentence chosen by a count of the rows in hand), and both are
 * reachable again from a one-line change. So the assertions here are about
 * MEMBERSHIP (which rows an answer may replace), about the WIRE (what a request
 * carries, and what it must not carry against a daemon that cannot page), and
 * about the SENTENCES (the invariant that a group the census says holds chats can
 * never read "No chats yet").
 *
 * The transport is a fake backend that routes on `op` and on the paging
 * parameters, because the thing under test IS the request's shape: a fixture that
 * ignored the parameters could not tell a scoped read from an unscoped one, which
 * is the whole compatibility claim.
 */
const values = new Map();
globalThis.localStorage = {
	getItem: (key) => values.get(key) ?? null,
	setItem: (key, value) => values.set(key, value),
	removeItem: (key) => values.delete(key),
};

/** Every request the store issued, in order. */
const calls = [];
/** The fake backend's answer for the next request; a function of the request. */
let answer = async () => ({ sessions: [], truncated: false });
globalThis.__canonicalRequest = async (request) => {
	calls.push(request);
	return answer(request);
};
globalThis.__canonicalEcho = () => {};

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/shared/store/canonical-sessions-store"; export {desktopRequestSchema, desktopEndpoint} from "./src/shared/desktop-contract"; export {desktopFeatureEnabled,desktopKeys} from "./src/renderer/src/shared/api/local-operator/desktop-hooks"; export {onCatalogueNegotiated} from "./src/renderer/src/features/chat/sidebar-catalogue-boot"; export {t} from "./src/i18n"; export {cataloguePlaceholder} from "./src/renderer/src/features/chat/sidebar-catalogue-gate"; export {scopePageChanges, groupChatsView, groupBadgeCount, groupBadgeLabel, scopeCensusTotal, catalogueTailView, catalogueTotalSentence, tailArrivalAnnouncement, tailExtendDue} from "./src/renderer/src/features/chat/sidebar-scope-paging";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	plugins: [
		{
			name: "paged-catalogue-fixture",
			setup(builder) {
				builder.onResolve({ filter: DESKTOP_API_IMPORT_RE }, () => ({
					path: "transport",
					namespace: "fixture",
				}));
				builder.onResolve({ filter: ECHO_HOOK_IMPORT_RE }, () => ({
					path: "echo",
					namespace: "echo-fixture",
				}));
				/*
				 * THE COMPOSER'S OWN STORE, RESOLVED TO THE REAL FILE. The shipped
				 * `canonical-sessions-store` imports it for the one return path a failed send
				 * takes, so a harness that bundles the store must resolve this the way
				 * `scripts/canonical-chat.test.mjs` does - to the same absolute file the
				 * bundle's export names, because a stubbed copy would be a second store and
				 * would prove nothing. Without it this harness cannot build at all
				 * (`Could not resolve`), which is how this suite went red on a branch whose
				 * own src is fine.
				 */
				builder.onResolve(
					{ filter: /^@shared\/store\/conversation-input-store$/ },
					() => ({
						path: `${process.cwd()}/src/renderer/src/shared/store/conversation-input-store.ts`,
					}),
				);
				/*
				 * The composer's optional-client seam, resolved to the REAL module for the
				 * same reason as the store above: `desktop-hooks` (bundled here for
				 * `desktopFeatureEnabled`) now imports it, and a harness that cannot
				 * resolve it cannot build at all. The real file is also the honest
				 * resolution for this suite's shape - it reads a plain document with no
				 * provider, exactly the condition the module exists for.
				 */
				/*
				 * THE I18N CORE, resolved to its REAL file and to the CORE rather than the
				 * renderer door: the paging model paints catalogue copy now, and the door
				 * pulls `desktop-hooks` (a query client this node harness has no use for),
				 * while `t` is the framework-free module's own export. The rendering suites
				 * that paint through React keep using the door.
				 */
				builder.onResolve({ filter: /^@shared\/i18n$/ }, () => ({
					path: `${process.cwd()}/src/i18n/index.ts`,
				}));
				builder.onResolve(
					{ filter: /^@shared\/hooks\/use-optional-query-client$/ },
					() => ({
						path: `${process.cwd()}/src/renderer/src/shared/hooks/use-optional-query-client.ts`,
					}),
				);
				builder.onLoad(
					{ filter: ANY_MODULE_RE, namespace: "echo-fixture" },
					() => ({
						contents:
							"export const echoPendingUser = () => {};\nexport const retractPendingUser = () => {};\nexport const retractLocalEcho = () => 'retracted';\nexport const peekLocalEcho = () => 'unseen';\nexport const paintPendingSend = () => undefined;\nexport const settlePendingSend = () => undefined;\nexport const hasPendingSend = () => false;\nexport const movePendingSendIdentity = () => undefined;\nexport const replacePendingSendText = () => undefined;\nexport const discardPendingSends = () => undefined;\nexport const pendingSendForView = () => null;\nexport const discardPendingEchoes = () => {};",
						loader: "js",
					}),
				);
				builder.onLoad({ filter: ANY_MODULE_RE, namespace: "fixture" }, () => ({
					contents: `export {DesktopControlError, UserFacingError, userFacingMessage} from ${JSON.stringify(
						`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
					)}
export const desktopResult = request => globalThis.__canonicalRequest(request);`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
			},
		},
	],
});
const module = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	useCanonicalSessionsStore: store,
	CATALOGUE_HEAD_PAGE,
	CATALOGUE_GROUP_PAGE,
	LEGACY_CATALOGUE_PAGE,
	catalogueScopeKey,
	catalogueCountsFrom,
	headHeldRows,
	headAnswerRows,
	scopeAnswerRows,
	replaceSessionRows,
	desktopRequestSchema,
	desktopEndpoint,
	t,
	cataloguePlaceholder,
	scopePageChanges,
	groupChatsView,
	groupBadgeCount,
	groupBadgeLabel,
	scopeCensusTotal,
	catalogueTailView,
	catalogueTotalSentence,
	tailArrivalAnnouncement,
	tailExtendDue,
} = module;

const EMPTY_HEAD = {
	pageIds: [],
	tailIds: [],
	nextCursor: null,
	complete: false,
	loading: false,
	error: null,
	at: 0,
};

function reset() {
	calls.length = 0;
	answer = async () => ({ sessions: [], truncated: false });
	store.setState({
		sessions: [],
		activeDraftKey: null,
		drafts: {},
		catalogueError: null,
		scopes: {},
		counts: null,
		head: { ...EMPTY_HEAD },
		pinFacts: {},
		archiveFacts: {},
		forgotten: {},
		loading: false,
		truncated: false,
		error: null,
		answerSeq: 0,
		cataloguePageable: false,
		catalogueActivityHead: false,
		temporaryChats: false,
	});
}

/** A wire row, as `sessions.list` would send it. */
const wire = (id, over = {}) => ({ id, name: `Chat ${id}`, mtime: 1, ...over });

/** A catalogue row, as this store holds it. */
const row = (id, over = {}) => ({
	session_id: id,
	title: `Chat ${id}`,
	updated_at: 1,
	...over,
});

const ids = () => store.getState().sessions.map((item) => item.session_id);
const scopeOf = (kind, name) =>
	store.getState().scopes[catalogueScopeKey(kind, name)];

/*
 * ---------------------------------------------------------------------------
 * THE WIRE: what a paged request carries, and what the withdrawn one cannot.
 * ---------------------------------------------------------------------------
 */

test("a paired negotiation starts the counted head before pane effects, once per boot", async (t) => {
	reset();
	const client = new QueryClient();
	t.after(() => client.clear());
	const queryKey = module.desktopKeys.capabilities;
	const caps = Promise.withResolvers();
	const head = Promise.withResolvers();
	answer = () => head.promise;
	const negotiated = client.fetchQuery({
		queryKey,
		queryFn: () => caps.promise,
	});
	let starts = 0;
	const stop = module.onCatalogueNegotiated(client, () => starts++);
	t.after(stop);
	assert.equal(calls.length, 0);
	caps.resolve({
		desktop_available: true,
		features: {
			session_catalogue: 2,
			session_catalogue_page: 1,
			session_catalogue_sort: 1,
			temporary_chats: 1,
		},
	});
	const answerCaps = await negotiated;
	assert.equal(starts, 1);
	assert.deepEqual(calls, [
		{
			op: "sessions.list",
			limit: 50,
			include_archived: true,
			include_temporary: true,
			sort: "activity",
			with_counts: true,
		},
	]);
	const pane = store.getState().fetchSessions(undefined, false, "ensure");
	head.resolve({ sessions: [wire("recent")] });
	await pane;
	client.setQueryData(queryKey, answerCaps);
	assert.equal(
		module.onCatalogueNegotiated(client, () => starts++),
		undefined,
	);
	assert.equal(starts, 1);
	assert.equal(calls.length, 1);
	assert.deepEqual(ids(), ["recent"]);
});

test("negotiation never speculates on a withdrawn, obsolete or unmounted gate", async (t) => {
	reset();
	for (const [available, version, detached] of [
		[false, 2, false],
		[true, 1, false],
		[true, 2, true],
	]) {
		const client = new QueryClient();
		t.after(() => client.clear());
		const caps = Promise.withResolvers();
		const negotiated = client.fetchQuery({
			queryKey: module.desktopKeys.capabilities,
			queryFn: () => caps.promise,
		});
		const stop = module.onCatalogueNegotiated(client, () =>
			assert.fail("closed gate"),
		);
		if (detached) stop();
		caps.resolve({
			desktop_available: available,
			features: { session_catalogue: version },
		});
		await negotiated;
		stop();
	}
	assert.deepEqual(calls, []);
});

test("cold-start readers share the original counted head and its request stamp", async () => {
	reset();
	store.setState({
		cataloguePageable: true,
		catalogueActivityHead: true,
		temporaryChats: true,
	});
	const first = Promise.withResolvers();
	answer = () => first.promise;
	const { fetchSessions } = store.getState();
	const mount = fetchSessions(CATALOGUE_HEAD_PAGE, true, "ensure");
	const reopen = fetchSessions(undefined, false, "ensure");
	const remount = fetchSessions(CATALOGUE_HEAD_PAGE, true, "ensure");
	const counts = { total: 75, active: 1, unbound: 1, scopes: [] };
	first.resolve({
		sessions: [wire("first")],
		counts,
		truncated: true,
		next_cursor: "next",
	});
	await Promise.all([mount, reopen, remount]);
	assert.deepEqual(ids(), ["first"]);
	assert.deepEqual(calls, [
		{
			op: "sessions.list",
			limit: CATALOGUE_HEAD_PAGE,
			include_archived: true,
			include_temporary: true,
			sort: "activity",
			with_counts: true,
		},
	]);
	assert.equal(store.getState().head.at, 1);
	assert.equal(store.getState().head.nextCursor, "next");
	assert.deepEqual(store.getState().counts, counts);
});

test("New Chat keeps a failed first page retryable until a real list read starts", async () => {
	reset();
	const { fetchSessions, stageDraft } = store.getState();
	const placeholder = () => {
		const { catalogueError, head, sessions } = store.getState();
		return cataloguePlaceholder({
			negotiating: false,
			ready: true,
			failed: Boolean(catalogueError),
			headAt: head.at,
			hasRows: sessions.length > 0,
			searching: false,
		});
	};
	assert.equal(placeholder(), "loading");
	answer = async () => {
		throw new Error("list unavailable");
	};
	await fetchSessions(CATALOGUE_HEAD_PAGE, true, "ensure");
	const failure = store.getState().error;
	assert.ok(failure);
	assert.equal(placeholder(), null);

	stageDraft(undefined, true);
	assert.equal(calls.length, 1);
	assert.equal(store.getState().loading, false);
	assert.equal(store.getState().error, null);
	assert.equal(store.getState().head.error, null);
	assert.equal(store.getState().catalogueError, failure);
	assert.equal(placeholder(), null);

	const page = Promise.withResolvers();
	answer = () => page.promise;
	const retry = fetchSessions(CATALOGUE_HEAD_PAGE, true);
	assert.equal(calls.length, 2);
	assert.equal(store.getState().loading, true);
	assert.equal(store.getState().catalogueError, null);
	assert.equal(placeholder(), "loading");
	page.resolve({ sessions: [wire("recovered")] });
	await retry;
	assert.deepEqual(ids(), ["recovered"]);
	assert.equal(store.getState().loading, false);
	assert.equal(store.getState().catalogueError, null);
	assert.equal(placeholder(), null);
});

test("a real change while the head is loading invalidates the answer but retains its census request", async () => {
	reset();
	store.setState({ cataloguePageable: true });
	const first = Promise.withResolvers();
	answer = () => first.promise;
	const { fetchSessions } = store.getState();
	const mount = fetchSessions(CATALOGUE_HEAD_PAGE, true, "ensure");
	const refresh = fetchSessions();
	const join = fetchSessions(CATALOGUE_HEAD_PAGE, true, "ensure");
	answer = async () => ({ sessions: [wire("fresh")] });
	first.resolve({ sessions: [wire("stale")] });
	await Promise.all([mount, refresh, join]);
	assert.deepEqual(ids(), ["fresh"]);
	assert.deepEqual(
		calls.map((read) => read.with_counts),
		[true, true],
	);
	assert.equal(store.getState().head.at, 2);
});

test("a different scope, sort, census or page size cannot use the first response", async () => {
	for (const change of [
		{ temporaryChats: true },
		{ catalogueActivityHead: true },
		{ withCounts: true },
		{ limit: LEGACY_CATALOGUE_PAGE },
	]) {
		reset();
		const { fetchSessions } = store.getState();
		const initial = fetchSessions(CATALOGUE_HEAD_PAGE, false, "ensure");
		const {
			limit = CATALOGUE_HEAD_PAGE,
			withCounts = false,
			...flags
		} = change;
		store.setState(flags);
		const next = fetchSessions(limit, withCounts, "ensure");
		await Promise.all([initial, next]);
		assert.equal(calls.length, 2);
		assert.notDeepEqual(calls[0], calls[1]);
		assert.equal(store.getState().head.at, 2);
	}
});

test("restored groups wait for the first answer or error, while a manual expansion reads immediately", async () => {
	reset();
	const expanded = {
		"team:op:dev": true,
		"agent:helper": true,
		"team:design": true,
		previous: true,
	};
	const openedHere = new Set();
	const plan = () => {
		const { scopes, head, catalogueError } = store.getState();
		return scopePageChanges({
			expanded,
			scopes,
			headAt: head.at,
			headError: catalogueError,
			openedHere,
		});
	};
	const first = Promise.withResolvers();
	answer = () => first.promise;
	const initial = store
		.getState()
		.fetchSessions(CATALOGUE_HEAD_PAGE, true, "ensure");
	assert.deepEqual(plan(), []);
	openedHere.add("team:op:dev");
	assert.deepEqual(plan(), [{ kind: "team", name: "op:dev", open: true }]);
	answer = async () => ({ sessions: [wire("manual")] });
	await store.getState().fetchScopePage("team", "op:dev");
	assert.deepEqual(plan(), []);
	expanded["team:op:dev"] = false;
	assert.deepEqual(plan(), [{ kind: "team", name: "op:dev", open: false }]);
	store.getState().clearScope("team", "op:dev");
	first.resolve({ sessions: [] });
	await initial;
	const restored = [
		{ kind: "agent", name: "helper", open: true },
		{ kind: "team", name: "design", open: true },
	];
	assert.deepEqual(plan(), restored);
	reset();
	answer = async () => {
		throw new Error("list unavailable");
	};
	await Promise.all([
		store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true, "ensure"),
		store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true, "ensure"),
	]);
	assert.equal(calls.length, 1);
	assert.ok(store.getState().error);
	assert.deepEqual(plan(), restored);
});

test("the paging parameters are optional on the request, and unknown ones are refused", () => {
	const plain = desktopRequestSchema.safeParse({
		op: "sessions.list",
		limit: 500,
		include_archived: true,
	});
	assert.equal(plain.success, true, "today's request still parses");
	const scoped = desktopRequestSchema.safeParse({
		op: "sessions.list",
		limit: 25,
		scope_kind: "team",
		scope_name: "lopdev",
		cursor: "abc",
		with_counts: true,
	});
	assert.equal(scoped.success, true);
	for (const bad of [
		{ op: "sessions.list", scope_kind: "org", scope_name: "x" },
		{ op: "sessions.list", scope_name: "x".repeat(65) },
		{ op: "sessions.list", cursor: "x".repeat(257) },
	]) {
		assert.equal(
			desktopRequestSchema.safeParse(bad).success,
			false,
			`${JSON.stringify(bad)} is refused by name rather than at the route`,
		);
	}
});

test("a request that names none of the paging parameters serialises to today's bytes", () => {
	assert.equal(
		desktopEndpoint({
			op: "sessions.list",
			limit: LEGACY_CATALOGUE_PAGE,
			include_archived: true,
		}).path,
		"/v1/desktop/sessions?limit=500&include_archived=true",
	);
	assert.equal(
		desktopEndpoint({ op: "sessions.list" }).path,
		"/v1/desktop/sessions?limit=100",
		"the two parameters this request has always carried are first and unconditional",
	);
});

test("a scoped request names its scope and omits the flags it did not ask for", () => {
	const { path } = desktopEndpoint({
		op: "sessions.list",
		limit: 25,
		scope_kind: "team",
		scope_name: "op dev",
		cursor: "cur+1",
	});
	const url = new URL(`http://x${path}`);
	assert.equal(url.searchParams.get("scope_kind"), "team");
	assert.equal(url.searchParams.get("scope_name"), "op dev");
	assert.equal(url.searchParams.get("cursor"), "cur+1");
	assert.equal(
		url.searchParams.get("include_archived"),
		null,
		"a scope read does not ask for the archived set",
	);
	assert.equal(url.searchParams.get("with_counts"), null);
});

/*
 * ---------------------------------------------------------------------------
 * THE HEAD ANSWER: it paints, it replaces only what it owns, and it settles.
 * ---------------------------------------------------------------------------
 */

test("the head answer paints its rows immediately, and a tail never replaces them", async () => {
	reset();
	answer = async (request) =>
		request.cursor === undefined
			? {
					sessions: [wire("a"), wire("b")],
					truncated: true,
					next_cursor: "page2",
					counts: { total: 3, active: 1, unbound: 0, scopes: [] },
				}
			: { sessions: [wire("c")], truncated: false, next_cursor: null };

	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	assert.deepEqual(
		ids(),
		["a", "b"],
		"the first page is on screen before any tail",
	);
	assert.equal(store.getState().counts.total, 3);
	assert.equal(store.getState().head.nextCursor, "page2");

	await store.getState().fetchCatalogueTail();
	assert.deepEqual(ids(), ["a", "b", "c"], "the tail appends");
	assert.equal(
		store.getState().head.tailCursor,
		null,
		"the frontier moves where the extension's own answer says",
	);
	assert.equal(
		store.getState().head.nextCursor,
		"page2",
		"and page one's own continuation is not rewritten by the extension (QA round 2, Q2)",
	);
	assert.equal(store.getState().head.complete, true);
	assert.equal(calls[1].limit, CATALOGUE_HEAD_PAGE);
	assert.equal(calls[1].cursor, "page2");
});

test("a page-one answer cannot rewind the tail's place, so a press after a poll still grows (QA round 2, Q2)", async () => {
	reset();
	/*
	 * THE QA REPRO, AT THE SEAM IT WAS MEASURED AT: press, poll, press. Page one
	 * carries its own continuation; the extension consumes one page and moves the
	 * frontier to `p3`; the poll then re-reads page one and carries ITS
	 * continuation (`p2`) again. The press that follows must continue from the
	 * EXTENSION's place - request `p3` and grow - where the pre-fix build
	 * re-requested `p2`, deduped to nothing, and the list stalled at human pace.
	 */
	answer = async (request) =>
		request.cursor === undefined
			? { sessions: [wire("a"), wire("b")], truncated: true, next_cursor: "p2" }
			: request.cursor === "p2"
				? {
						sessions: [wire("c"), wire("d")],
						truncated: true,
						next_cursor: "p3",
					}
				: { sessions: [wire("e")], truncated: false, next_cursor: null };
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	await store.getState().fetchCatalogueTail();
	assert.deepEqual(ids(), ["a", "b", "c", "d"]);

	// The poll lands: page one is re-read and carries its own continuation again.
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	assert.equal(
		store.getState().head.tailCursor,
		"p3",
		"the poll's page-one cursor does not move the extension's frontier",
	);

	// The press that follows continues from the extension's own place.
	await store.getState().fetchCatalogueTail();
	assert.deepEqual(
		ids(),
		["a", "b", "c", "d", "e"],
		"the press after a poll grows the list rather than re-requesting the page it already held",
	);
	assert.equal(
		calls.at(-1).cursor,
		"p3",
		"the request continues from the frontier",
	);
});

test("a head refresh keeps the rows an extension fetched, and still drops the ones it denies", async () => {
	reset();
	answer = async (request) =>
		request.cursor === undefined
			? { sessions: [wire("a"), wire("b")], truncated: true, next_cursor: "p2" }
			: {
					sessions: [wire("c"), wire("d")],
					truncated: false,
					next_cursor: null,
				};
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	await store.getState().fetchCatalogueTail();
	assert.deepEqual(ids(), ["a", "b", "c", "d"]);

	// The 30 s poll re-reads the head. `b` has gone; `c`/`d` were fetched by rank
	// and the top-two answer says nothing about them. The answer still has a
	// cursor, so it is not a claim that the catalogue is complete.
	answer = async () => ({
		sessions: [wire("a")],
		truncated: true,
		next_cursor: "p2",
	});
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	assert.deepEqual(
		ids().sort(),
		["a", "c", "d"],
		"the answer settles the top of the catalogue and leaves the tail alone",
	);
	assert.deepEqual(
		store.getState().head.tailIds.slice().sort(),
		["c", "d"],
		"the tail it did not carry is still the tail",
	);
});

test("an answer that says it is the whole catalogue discards the tail it denies", async () => {
	reset();
	answer = async (request) =>
		request.cursor === undefined
			? { sessions: [wire("a"), wire("b")], truncated: true, next_cursor: "p2" }
			: { sessions: [wire("c")], truncated: false, next_cursor: null };
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	await store.getState().fetchCatalogueTail();
	assert.deepEqual(ids(), ["a", "b", "c"]);
	// A `complete` answer (no cursor, nothing truncated) IS the catalogue, so the
	// rows an extension had fetched are either in it or gone.
	answer = async () => ({
		sessions: [wire("a")],
		truncated: false,
		next_cursor: null,
	});
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	assert.deepEqual(
		ids(),
		["a"],
		"the tail is not held against a complete answer",
	);
	assert.deepEqual(store.getState().head.tailIds, []);
});

test("an answer that says it is the whole catalogue replaces membership outright", async () => {
	reset();
	store.setState({ sessions: [row("stale")] });
	answer = async () => ({
		sessions: [wire("a")],
		truncated: false,
		next_cursor: null,
	});
	await store.getState().fetchSessions(LEGACY_CATALOGUE_PAGE, false);
	assert.deepEqual(
		ids(),
		["a"],
		"with no cursor there is no tail, so this is the pre-paging rule exactly",
	);
});

test("headHeldRows is the guard that keeps a scope answer from deleting the list", () => {
	const sessions = [row("head"), row("team-row")];
	const owned = headHeldRows(sessions, new Set(["team-row"]));
	assert.deepEqual(
		owned.map((item) => item.session_id),
		["head"],
		"a scope's rows belong to the scope, and a head answer must not speak for them",
	);
	assert.equal(
		headHeldRows(sessions, new Set()).length,
		2,
		"with nothing expanded there is nothing to hold back",
	);
});

test("a scope answer appends and a head answer replaces only its own rows", async () => {
	reset();
	answer = async (request) =>
		request.scope_kind === "team"
			? { sessions: [wire("t1")], truncated: false, next_cursor: null }
			: { sessions: [wire("h1")], truncated: false, next_cursor: null };
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	await store.getState().fetchScopePage("team", "lopdev");

	const rows = store.getState().sessions;
	assert.deepEqual(
		ids(),
		["h1", "t1"],
		"the scope's row is in the one row store, after the head's",
	);
	assert.deepEqual(scopeOf("team", "lopdev").ids, ["t1"]);

	// A head refresh that carries neither row must not delete the scope's row.
	// (`h1` is denied by the answer; `t1` is not the answer's to deny.)
	answer = async () => ({
		sessions: [wire("h2")],
		truncated: false,
		next_cursor: null,
	});
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	assert.deepEqual(
		ids().sort(),
		["h2", "t1"],
		"the expanded group's row survives the poll",
	);
	assert.equal(rows.length, 2);
});

test("the pure merge keeps a scope's rows out of a head answer's rewrite", () => {
	const merged = headAnswerRows({
		sessions: [row("head"), row("scoped")],
		scopeIds: new Set(["scoped"]),
		tailIds: [],
		page: [row("fresh")],
		merge: replaceSessionRows,
	});
	assert.deepEqual(
		merged.rows.map((item) => item.session_id),
		["fresh", "scoped"],
		"the head answer rewrites its own membership and keeps the scope's row",
	);
	// The same call with nothing scoped is the PRE-PAGING rule exactly, which is
	// what the withdrawn path relies on.
	const replaced = headAnswerRows({
		sessions: [row("head"), row("stale")],
		scopeIds: new Set(),
		tailIds: [],
		page: [row("fresh")],
		merge: replaceSessionRows,
	});
	assert.deepEqual(
		replaced.rows.map((item) => item.session_id),
		["fresh"],
		"with no scope and no tail, every row the page omits is gone",
	);
});

test("scopeAnswerRows unions, keeps the server's order, and collapses a re-sent id", () => {
	const first = scopeAnswerRows({
		sessions: [row("head")],
		previousIds: [],
		page: [row("b"), row("a")],
		merge: (current, incoming) => ({ ...current, ...incoming }),
	});
	assert.deepEqual(first.ids, ["b", "a"], "the order is the server's");
	assert.deepEqual(
		first.rows.map((item) => item.session_id),
		["head", "b", "a"],
		"rows the store did not hold are appended; nothing outside the scope is touched",
	);
	const second = scopeAnswerRows({
		sessions: first.rows,
		previousIds: first.ids,
		page: [row("b"), row("c")],
		merge: (current, incoming) => ({ ...current, ...incoming }),
	});
	assert.deepEqual(
		second.ids,
		["b", "a", "c"],
		"a re-sent row collapses rather than moving",
	);
	assert.deepEqual(
		second.rows.map((item) => item.session_id),
		["head", "b", "a", "c"],
	);
});

test("a scope's page is asked for its own rows, with archived rows left out", async () => {
	reset();
	answer = async () => ({
		sessions: [wire("t1")],
		truncated: true,
		next_cursor: "next",
	});
	await store.getState().fetchScopePage("team", "lopdev");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].scope_kind, "team");
	assert.equal(calls[0].scope_name, "lopdev");
	assert.equal(calls[0].limit, CATALOGUE_GROUP_PAGE);
	assert.equal(
		calls[0].include_archived,
		false,
		"only a head answer may settle archive facts, so a scope does not ask",
	);
	assert.equal(
		calls[0].cursor,
		undefined,
		"the first page sends no cursor at all rather than an empty one",
	);

	// Show more: the next page, from the scope's own cursor.
	await store
		.getState()
		.fetchScopePage("team", "lopdev", scopeOf("team", "lopdev").nextCursor);
	assert.equal(calls[1].cursor, "next");
	assert.deepEqual(scopeOf("team", "lopdev").ids, ["t1"]);
});

test("an unusable cursor is answered as the scope's first page, not appended to it", async () => {
	reset();
	answer = async (request) =>
		request.cursor === undefined
			? { sessions: [wire("b"), wire("a")], truncated: true, next_cursor: "c1" }
			: {
					sessions: [wire("b"), wire("a")],
					truncated: true,
					next_cursor: "c1",
					cursor_missing: true,
				};
	await store.getState().fetchScopePage("team", "lopdev");
	await store.getState().fetchScopePage("team", "lopdev", "c1");
	assert.deepEqual(
		scopeOf("team", "lopdev").ids,
		["b", "a"],
		"a cursor the daemon could not use is a RE-READ of the first page, not an extension of it",
	);
	assert.equal(scopeOf("team", "lopdev").nextCursor, "c1");
});

test("a group's page is a single flight, and a superseded one is dropped", async () => {
	reset();
	const pending = [];
	answer = () =>
		new Promise((resolve) => {
			pending.push(resolve);
		});
	const first = store.getState().fetchScopePage("team", "lopdev");
	assert.equal(calls.length, 1);
	// A double press on the disclosure cannot issue a second read.
	void store.getState().fetchScopePage("team", "lopdev");
	assert.equal(
		calls.length,
		1,
		"a group's read is single-flight while one is in the air",
	);
	pending[0]({ sessions: [wire("t1")], truncated: false, next_cursor: null });
	await first;
	assert.deepEqual(scopeOf("team", "lopdev").ids, ["t1"]);

	// A collapse clears the page, so the next expansion reads the scope's top.
	store.getState().clearScope("team", "lopdev");
	assert.equal(scopeOf("team", "lopdev"), undefined);
	assert.deepEqual(
		ids(),
		[],
		"a collapse takes the group's own rows out of the store (round 1, U5): the row was fetched for this scope, is not on the head page, and the reader has closed the group it belonged to",
	);
});

test("a failed group read keeps its rows and reports its own failure", async () => {
	reset();
	answer = async (request) => {
		if (request.cursor !== undefined) throw new Error("boom");
		return { sessions: [wire("t1")], truncated: true, next_cursor: "c1" };
	};
	await store.getState().fetchScopePage("team", "lopdev");
	await store.getState().fetchScopePage("team", "lopdev", "c1");
	const scope = scopeOf("team", "lopdev");
	assert.deepEqual(scope.ids, ["t1"], "the page that arrived is not retracted");
	assert.equal(scope.loading, false);
	assert.ok(scope.error, "the failure is stated beside the rows");
	assert.equal(
		store.getState().error,
		null,
		"a group's failure is not the store's failure: it must not raise the sidebar's alert",
	);
});

test("a head answer carries the census and does not overwrite it when it is silent", async () => {
	reset();
	answer = async (request) => ({
		sessions: [wire("a")],
		truncated: false,
		next_cursor: null,
		...(request.with_counts
			? {
					counts: {
						total: 757,
						active: 38,
						unbound: 0,
						scopes: [{ kind: "team", name: "lopdev", total: 434, active: 2 }],
					},
				}
			: {}),
	});
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	assert.equal(store.getState().counts.total, 757);
	assert.equal(
		scopeCensusTotal(store.getState().counts, "team", "lopdev"),
		434,
	);
	assert.equal(
		scopeCensusTotal(store.getState().counts, "team", "other"),
		null,
		"an unknown scope falls back to the rows the client holds",
	);

	await store.getState().fetchSessions(LEGACY_CATALOGUE_PAGE, false);
	assert.equal(
		store.getState().counts.total,
		757,
		"a page that did not ask for a census does not deny the one it has",
	);
	assert.equal(calls[1].with_counts, undefined);
});

test("a census that half-parses is refused rather than painted", () => {
	assert.equal(catalogueCountsFrom(null), null);
	assert.equal(catalogueCountsFrom({ total: 1 }), null);
	assert.equal(
		catalogueCountsFrom({
			total: 1,
			active: 0,
			unbound: 0,
			scopes: [{ kind: "org", name: "x", total: 1, active: 0 }],
		}).scopes.length,
		0,
		"a census for an axis this client cannot draw is dropped, not stored",
	);
	assert.equal(
		catalogueCountsFrom({
			total: Number.NaN,
			active: 0,
			unbound: 0,
			scopes: [],
		}),
		null,
		"a non-number is not a count",
	);
});

/*
 * ---------------------------------------------------------------------------
 * THE WITHDRAWN PATH: a daemon that cannot page gets today's request, once.
 * ---------------------------------------------------------------------------
 */

test("without the capability the panel asks for the whole catalogue and no paging parameter", async () => {
	reset();
	answer = async () => ({
		sessions: [wire("a"), wire("b"), wire("c")],
		truncated: false,
	});
	// Exactly what the sidebar's refresh does when `session_catalogue_page` is
	// absent - the page size and the census flag are the SAME decision.
	await store.getState().fetchSessions(LEGACY_CATALOGUE_PAGE, false);
	assert.equal(calls.length, 1, "one read, not one per page");
	assert.equal(calls[0].limit, LEGACY_CATALOGUE_PAGE);
	for (const key of ["scope_kind", "scope_name", "cursor", "with_counts"]) {
		assert.equal(
			calls[0][key],
			undefined,
			`a daemon without the capability never sees \`${key}\``,
		);
	}
	assert.equal(
		desktopEndpoint(calls[0]).path,
		"/v1/desktop/sessions?limit=500&include_archived=true",
		"byte-identical to the request this app has always sent",
	);
	assert.equal(
		store.getState().head.nextCursor,
		null,
		"a daemon that cannot page returns no cursor, so no tail affordance exists",
	);
	assert.equal(
		store.getState().head.complete,
		true,
		"an untruncated answer with no cursor IS the whole catalogue",
	);
});

test("a truncated answer with no cursor is not a catalogue that has been paged through", async () => {
	reset();
	// A daemon that cannot page can still truncate: 500 rows of 757, with no
	// cursor, because it has none to give. Reading that as `complete` would let a
	// surface promise "that is everything" about a page it only knows the size of.
	answer = async () => ({ sessions: [wire("a")], truncated: true });
	await store.getState().fetchSessions(LEGACY_CATALOGUE_PAGE, false);
	assert.equal(store.getState().head.complete, false);
	assert.equal(store.getState().head.nextCursor, null);
});

test("the capability is what decides the page size, and it fails closed", async () => {
	const { desktopFeatureEnabled } = module;
	const paired = { desktop_available: true };
	assert.equal(
		desktopFeatureEnabled(
			{ ...paired, features: { session_catalogue_page: 1 } },
			"session_catalogue_page",
		),
		true,
	);
	assert.equal(
		desktopFeatureEnabled(
			{ ...paired, features: { session_catalogue: 3 } },
			"session_catalogue_page",
		),
		false,
		"a catalogue answer without the new key is a daemon that cannot page",
	);
	// The key is its own negotiation: an absent entry is a daemon that cannot page,
	// not a default that happens to be on.
	assert.equal(
		desktopFeatureEnabled(paired, "session_catalogue_page"),
		false,
		"an absent key is false, not a default",
	);
	assert.equal(desktopFeatureEnabled(null, "session_catalogue_page"), false);
});

test("the head page is larger than the active population, per the design's decision", () => {
	assert.ok(
		CATALOGUE_HEAD_PAGE >= 40,
		"`Active chats` is drawn from the rows held, so a full head page must outrun it",
	);
	assert.ok(CATALOGUE_GROUP_PAGE < CATALOGUE_HEAD_PAGE);
});

/*
 * ---------------------------------------------------------------------------
 * THE SENTENCES: the invariant the operator's screenshot is a counterexample to.
 * ---------------------------------------------------------------------------
 */

test("a group the census says holds chats never reads as empty", () => {
	// A group with no scope state yet: the fetch is on its way, so this is a WAIT.
	const loading = groupChatsView({
		pageable: true,
		scope: undefined,
		held: 0,
		total: 434,
	});
	assert.equal(loading.state, "loading");
	assert.equal(loading.forbidden, true);
	assert.notEqual(
		loading.sentence,
		"No chats yet",
		"a page that has not arrived is not a group with no chats",
	);

	/*
	 * A SETTLED page whose census still says the group holds chats, which is round
	 * 1's U3 and the state the operator's own screenshot came from. It used to be
	 * answered as "Loading chats…" whatever `scope.loading` said, so a group whose
	 * chats are all archived waited for ever. It is neither a wait nor an emptiness:
	 * it is `settled`, and the sentence names why and offers the way forward.
	 */
	const emptyPage = groupChatsView({
		pageable: true,
		scope: { ids: [], nextCursor: null, loading: false, error: null, at: 1 },
		held: 0,
		total: 434,
	});
	assert.equal(emptyPage.state, "settled");
	assert.equal(emptyPage.forbidden, true);
	assert.notEqual(emptyPage.sentence, "No chats yet");
	assert.notEqual(emptyPage.sentence, "Loading chats…");

	// The group really is empty: the census agrees.
	const empty = groupChatsView({
		pageable: true,
		scope: { ids: [], nextCursor: null, loading: false, error: null, at: 1 },
		held: 0,
		total: 0,
	});
	assert.equal(empty.state, "empty");
	assert.equal(empty.sentence, "No chats yet");
	assert.equal(empty.forbidden, false);
});

/*
 * A FAILED READ OUTRANKS THE CENSUS'S "NOT CAUGHT UP" GUESS, and the order is the
 * rule rather than the shape of the code: this was found by the evidence rig
 * (`sidebar-lazy-chats`, `--scoped-case error`) rendering "Loading chats…" for a
 * group whose read had permanently failed - a sentence a reader waits on rather
 * than acts on, with no Retry anywhere on the row.
 */
test("a group whose read failed says so, even while the census says it holds chats", () => {
	const view = groupChatsView({
		pageable: true,
		scope: {
			ids: [],
			nextCursor: null,
			loading: false,
			error: "The stub was asked to refuse scoped reads.",
			at: 1,
		},
		held: 0,
		total: 70,
	});
	assert.equal(view.state, "error");
	assert.equal(view.sentence, "The stub was asked to refuse scoped reads.");
	assert.equal(
		view.retry,
		true,
		"a failure the reader can act on offers the act",
	);
});

test("an expanded group with rows offers its tail only when the daemon said so", () => {
	const partial = groupChatsView({
		pageable: true,
		scope: { ids: ["a"], nextCursor: "c1", loading: false, error: null, at: 1 },
		held: 1,
		total: 434,
	});
	assert.equal(partial.state, "rows");
	assert.equal(partial.more, true);
	const exhausted = groupChatsView({
		pageable: true,
		scope: { ids: ["a"], nextCursor: null, loading: false, error: null, at: 1 },
		held: 1,
		total: 1,
	});
	assert.equal(
		exhausted.more,
		false,
		"the cursor is the only thing that can say a page has a next row",
	);

	const failed = groupChatsView({
		pageable: true,
		scope: { ids: ["a"], nextCursor: "c1", loading: false, error: "no", at: 1 },
		held: 1,
		total: 434,
	});
	assert.equal(
		failed.state,
		"rows",
		"a failed extension does not withdraw the rows",
	);
	assert.equal(failed.retry, true);
	assert.equal(failed.sentence, "no");
});

test("a withdrawn capability renders a group exactly as today", () => {
	const empty = groupChatsView({
		pageable: false,
		scope: undefined,
		held: 0,
		total: null,
	});
	assert.deepEqual(empty, {
		state: "empty",
		sentence: "No chats yet",
		retry: false,
		more: false,
		addCount: 0,
		forbidden: false,
	});
	const held = groupChatsView({
		pageable: false,
		scope: undefined,
		held: 3,
		total: null,
	});
	assert.equal(held.state, "rows");
	assert.equal(held.sentence, null);
	assert.equal(
		held.forbidden,
		false,
		"the invariant is a property of the census, which this backend cannot send",
	);
});

test("a group's badge is the census, and the held rows when a search is in force", () => {
	assert.equal(
		groupBadgeCount({ pageable: true, total: 434, held: 25, searching: false }),
		434,
		"lopdev shows 434, not the 283 a 500-row page happened to carry",
	);
	assert.equal(
		groupBadgeCount({ pageable: true, total: 434, held: 4, searching: true }),
		4,
		"under a query the group draws the matches, so the number must count them",
	);
	assert.equal(
		groupBadgeCount({
			pageable: true,
			total: null,
			held: 25,
			searching: false,
		}),
		25,
		"no census is today's badge",
	);
	assert.equal(
		groupBadgeCount({
			pageable: false,
			total: 434,
			held: 25,
			searching: false,
		}),
		25,
		"a daemon that cannot count is never asked to",
	);
});

/*
 * ---------------------------------------------------------------------------
 * THE TAIL: when the flat list may extend itself.
 * ---------------------------------------------------------------------------
 */

test("the tail extends within one screen of the bottom and nowhere else", () => {
	const base = {
		pageable: true,
		nextCursor: "c1",
		loading: false,
		error: null,
		scrollTop: 0,
		clientHeight: 400,
		scrollHeight: 2000,
	};
	assert.equal(tailExtendDue(base), false, "near the top, nothing is fetched");
	assert.equal(
		tailExtendDue({ ...base, scrollTop: 1200 }),
		true,
		"within a screen of the bottom",
	);
	assert.equal(
		tailExtendDue({ ...base, scrollTop: 1200, loading: true }),
		false,
		"single flight",
	);
	assert.equal(
		tailExtendDue({ ...base, scrollTop: 1200, nextCursor: null }),
		false,
		"the end of the catalogue is not an extension",
	);
	assert.equal(
		tailExtendDue({ ...base, scrollTop: 1200, error: "no" }),
		false,
		"a failure is not retried by a scroll",
	);
	assert.equal(
		tailExtendDue({ ...base, pageable: false }),
		false,
		"a daemon that cannot page has no tail",
	);
});

test("a region that cannot scroll is filled rather than left one page deep", () => {
	assert.equal(
		tailExtendDue({
			pageable: true,
			nextCursor: "c1",
			loading: false,
			error: null,
			scrollTop: 0,
			clientHeight: 900,
			scrollHeight: 300,
		}),
		true,
		"no scroll event can ever arrive, so waiting for one would strand the rows",
	);
});

test("the tail draws a wait and a failure, and no steady-state press", () => {
	assert.deepEqual(
		catalogueTailView({
			pageable: true,
			nextCursor: "c1",
			loading: false,
			error: null,
		}),
		{ kind: "none" },
		"the extension is driven by scroll position, not by a button",
	);
	assert.deepEqual(
		catalogueTailView({
			pageable: true,
			nextCursor: "c1",
			loading: true,
			error: null,
		}),
		{ kind: "loading" },
	);
	assert.deepEqual(
		catalogueTailView({
			pageable: true,
			nextCursor: "c1",
			loading: false,
			error: "Could not load more chats.",
		}),
		{ kind: "error", sentence: "Could not load more chats.", retry: true },
	);
	assert.deepEqual(
		catalogueTailView({
			pageable: false,
			nextCursor: null,
			loading: false,
			error: null,
		}),
		{ kind: "none" },
		"the withdrawn path keeps today's `Showing up to 500 chats` sentence",
	);
});

test("the page sizes are the design's numbers, pinned by value and not by use (R6)", () => {
	/*
	 * WHY THIS CASE EXISTS, and it is the round-1 finding R6: every other case in
	 * this file ties a REQUEST to one of these constants, so all of them keep
	 * passing if the constant itself moves (the assertions are self-referential).
	 * These are the numbers the frozen design fixed, each with the reason it is
	 * that number, so a change to the page-size arm fails HERE and has to argue
	 * with the design rather than with a request-fixture.
	 */
	assert.equal(
		CATALOGUE_HEAD_PAGE,
		50,
		"the head page the design sized: large enough to outrun the active population, small enough to paint fast",
	);
	assert.equal(
		CATALOGUE_GROUP_PAGE,
		25,
		"an expanded group's page: one screen of rows at the entity register",
	);
	assert.equal(
		LEGACY_CATALOGUE_PAGE,
		500,
		"the withdrawn path's page is the daemon's own cap, not a choice this client may move",
	);
	/*
	 * The URL that number produces is pinned by the withdrawn-path case above, and
	 * deliberately from a REAL request the store issued rather than from one built
	 * here: the compatibility promise is byte-identity, and a hand-built request
	 * proves only that this test can spell the parameters it passed.
	 */
});

/*
 * ---------------------------------------------------------------------------
 * THE FACTS: only the head answer may settle them.
 * ---------------------------------------------------------------------------
 */

test("a scope answer settles neither the pin nor the archive facts", async () => {
	reset();
	// A pin this window made, and an archive it made, both stamped after nothing
	// has been read.
	store.setState({
		answerSeq: 4,
		pinFacts: { p1: { pinned: true, at: 5, title: "Pinned" } },
		archiveFacts: { a1: { archived: true, at: 5, answered: true } },
	});
	answer = async () => ({
		sessions: [wire("t1")],
		truncated: false,
		next_cursor: null,
	});
	await store.getState().fetchScopePage("team", "lopdev");
	assert.ok(
		store.getState().pinFacts.p1,
		"a scope answer speaks about its scope, so it cannot erase a pin made elsewhere",
	);
	assert.ok(
		store.getState().archiveFacts.a1,
		"and it cannot settle the archived set, which only the head page speaks for",
	);
});

test("a head answer newer than a pin settles it, exactly as before", async () => {
	reset();
	// `fetchSessions` takes `answerSeq + 1`, so a fact stamped BELOW the request
	// that reads it is the one a page supersedes. The other half of the rule - a
	// fact written after the request survives it - is `canonical-chat.test.mjs`'s.
	store.setState({
		answerSeq: 3,
		pinFacts: { p1: { pinned: true, at: 2, title: "Pinned" } },
	});
	answer = async () => ({
		sessions: [wire("a")],
		truncated: false,
		next_cursor: null,
	});
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	assert.equal(
		store.getState().pinFacts.p1,
		undefined,
		"the head page speaks for the pinned set as a whole",
	);
});

test("a tombstone survives a scope answer that does not carry its id", async () => {
	reset();
	store.setState({ forgotten: { gone: { at: 1, title: "Gone" } } });
	answer = async () => ({
		sessions: [wire("gone"), wire("t1")],
		truncated: false,
		next_cursor: null,
	});
	await store.getState().fetchScopePage("team", "lopdev");
	assert.equal(
		ids().includes("gone"),
		false,
		"a page that carries a permanently deleted id does not bring it back",
	);
	assert.ok(
		store.getState().forgotten.gone,
		"absence is not a claim, so the tombstone stays",
	);
});

/*
 * ---------------------------------------------------------------------------
 * THE ARCHIVED SET IS THE HEAD ANSWER'S, and a group's page leaves it out.
 * ---------------------------------------------------------------------------
 */

test("a scope request leaves the archived set out, and the head request asks for it", async () => {
	reset();
	answer = async () => ({ sessions: [], truncated: false });
	await store.getState().fetchSessions(CATALOGUE_HEAD_PAGE, true);
	await store.getState().fetchScopePage("team", "lopdev");
	assert.equal(
		calls[0].include_archived,
		true,
		"the head page speaks for the archived set as a whole, so it has to ask for it",
	);
	assert.equal(
		calls[1].include_archived,
		false,
		"a scope page's archived rows would be bytes the group rendering throws away, and they must not reach a fact-settling read",
	);
});

/*
 * THE EXTENSION AGAINST A CONCURRENT HEAD POLL.
 *
 * A live app polls the head every 30 s AND on every `catalogue` feed frame, so an
 * extension is very likely to have a head answer land between its request and its
 * answer. This pins that the extension still lands: the trace below is the shape
 * the evidence rig produced (`sidebar-lazy-chats`, `--scoped-case paged`) when the
 * tail press grew the store by nothing.
 */
test("a head answer landing mid-extension does not discard the extension", async () => {
	reset();
	const parked = [];
	answer = (request) =>
		new Promise((resolve) => parked.push({ request, resolve }));
	const settle = () => new Promise((done) => setTimeout(done, 0));

	const first = store.getState().fetchScopePage("team", "lopdev", null);
	await settle();
	for (const entry of parked) {
		if (entry.request.scope_kind !== "team") continue;
		entry.resolve({
			sessions: [wire("t1")],
			truncated: true,
			next_cursor: "off:1",
			cursor_missing: false,
		});
	}
	await first;
	assert.deepEqual(scopeOf("team", "lopdev").ids, ["t1"]);

	const extension = store.getState().fetchScopePage("team", "lopdev", "off:1");
	await settle();
	const head = store.getState().fetchSessions(50, true);
	await settle();
	for (const entry of parked) {
		if (entry.request.scope_kind !== undefined) continue;
		if (entry.request.limit !== 50) continue;
		entry.resolve({
			sessions: [wire("h1")],
			truncated: true,
			next_cursor: "off:1",
			counts: { total: 9, active: 0, unbound: 8, scopes: [] },
		});
	}
	await head;
	for (const entry of parked) {
		if (entry.request.cursor !== "off:1") continue;
		entry.resolve({
			sessions: [wire("t2"), wire("t3")],
			truncated: false,
			next_cursor: null,
			cursor_missing: false,
		});
	}
	await extension;
	assert.deepEqual(
		scopeOf("team", "lopdev").ids.slice().sort(),
		["t1", "t2", "t3"],
		"the extension's rows are the scope's, whatever landed in between",
	);
	assert.deepEqual(
		ids().slice().sort(),
		["h1", "t1", "t2", "t3"],
		"and they are in the one row store beside the head answer's",
	);
});

/*
 * ---------------------------------------------------------------------------
 * ROUND 1: the findings, each with the case that would have caught it.
 * ---------------------------------------------------------------------------
 */

test("a head-page row a scope also holds is merged against the row the client holds (R1)", () => {
	/*
	 * THE RACE THE MERGE BASE BROKE, reproduced as the reviewer did. A newer
	 * `session_status` frame lands on a row that is ALSO in an expanded group, then
	 * an older page reading arrives for it. `heldStatusOver` is the only thing that
	 * refuses the older pair, and it compares the incoming row against the CURRENT
	 * one - so it can only work when the merge base carries that row. The base used
	 * to be `headHeld`, which excludes every id a loaded scope holds: exactly this
	 * row was merged against `undefined`, and the older reading won.
	 */
	const held = {
		...row("s1"),
		status: "working",
		status_revision: 7,
		status_epoch: "e1",
	};
	const olderPageRow = {
		...row("s1"),
		status: "idle",
		status_revision: 3,
		status_epoch: "e1",
	};
	const held_read = headAnswerRows({
		sessions: [held],
		scopeIds: new Set(["s1"]),
		tailIds: [],
		page: [olderPageRow],
		merge: replaceSessionRows,
	});
	assert.equal(
		held_read.rows[0].status,
		"working",
		"the newer frame survives an older page reading for a row a scope also holds",
	);
	assert.equal(
		held_read.rows.filter((r) => r.session_id === "s1").length,
		1,
		"and the row is in membership once, not twice",
	);
});

test("a head page that stops above the open conversation keeps its row (R3)", () => {
	// The open conversation is at rank 51: not on the page, not in any group. Under
	// the unscoped read this replaces it could not happen; under a 50-row head page
	// it is a poll away from taking the row out from under the reader.
	const open = row("open");
	const arrived = headAnswerRows({
		sessions: [open, row("old")],
		scopeIds: new Set(),
		tailIds: [],
		keepIds: ["open"],
		page: [row("p1"), row("p2")],
		merge: replaceSessionRows,
	});
	assert.deepEqual(
		arrived.rows.map((r) => r.session_id),
		["p1", "p2", "open"],
		"the open conversation stays in membership while the page's own rows replace the rest",
	);
	// Without the keep list the same answer drops it - which is the defect, so the
	// case fails if `keepIds` stops being passed.
	const dropped = headAnswerRows({
		sessions: [open, row("old")],
		scopeIds: new Set(),
		tailIds: [],
		page: [row("p1"), row("p2")],
		merge: replaceSessionRows,
	});
	assert.equal(
		dropped.rows.some((r) => r.session_id === "open"),
		false,
	);
});

test("collapsing a group drops its own rows and keeps the head page's (U5)", () => {
	reset();
	store.setState({
		sessions: [row("head1"), row("shared"), row("g1"), row("g2")],
		head: { ...EMPTY_HEAD, pageIds: ["head1", "shared"] },
		scopes: {
			[catalogueScopeKey("team", "lopdev")]: {
				ids: ["shared", "g1", "g2"],
				nextCursor: null,
				loading: false,
				error: null,
				at: 1,
			},
		},
	});
	store.getState().clearScope("team", "lopdev");
	assert.deepEqual(
		ids(),
		["head1", "shared"],
		"the group's own rows go, the row the head page also carries stays",
	);
	assert.equal(
		scopeOf("team", "lopdev"),
		undefined,
		"and the scope itself is gone",
	);
});

test("the paged path states what is on screen of what was counted (R2, U1, D2)", () => {
	assert.equal(
		catalogueTotalSentence({ pageable: true, shown: 75, total: 120 }),
		"Showing 75 of 120 chats",
		"the design's own sentence, and the pair the operator's confusion turned on",
	);
	assert.equal(
		catalogueTotalSentence({ pageable: true, shown: 75, total: null }),
		null,
		"a total nobody counted is not a claim this panel may make",
	);
	assert.equal(
		catalogueTotalSentence({ pageable: false, shown: 500, total: 757 }),
		null,
		"the withdrawn path draws its own truncation sentence instead",
	);
});

test("a settled group with no rows is never described as loading (U3)", () => {
	/*
	 * THE OPERATOR'S OWN STATE, from the other side: a group whose chats are all
	 * archived, or whose census outruns what this scope may draw. It used to sit
	 * under a 70 badge reading "Loading chats…" FOR EVER - `scope.loading` false, no
	 * daemon fault, the sentence and the state disagreeing about the same fact.
	 */
	const settled = groupChatsView({
		pageable: true,
		scope: { ids: [], nextCursor: null, loading: false, error: null, at: 1 },
		held: 0,
		total: 70,
	});
	assert.equal(settled.state, "settled");
	assert.equal(settled.forbidden, true);
	assert.match(
		settled.sentence,
		ARCHIVED_RE,
		"the sentence names why and offers the way forward",
	);
	assert.notEqual(
		settled.state,
		"loading",
		"a settled scope may not claim a wait that is not happening",
	);
	// And the converse, so the two can never swap: a page actually in flight IS a
	// wait, whatever the census says.
	const waiting = groupChatsView({
		pageable: true,
		scope: { ids: [], nextCursor: null, loading: true, error: null, at: 0 },
		held: 0,
		total: 70,
	});
	assert.equal(waiting.state, "loading");
});

test("Show more states the rows the press will ADD, exactly (D7)", () => {
	const partial = groupChatsView({
		pageable: true,
		scope: {
			ids: ["a"],
			nextCursor: "off:25",
			loading: false,
			error: null,
			at: 1,
		},
		held: 25,
		total: 70,
	});
	assert.equal(
		partial.addCount,
		25,
		"a full page still to come: the label and the fetch both say 25",
	);
	const last = groupChatsView({
		pageable: true,
		scope: {
			ids: ["a"],
			nextCursor: "off:65",
			loading: false,
			error: null,
			at: 1,
		},
		held: 65,
		total: 70,
	});
	assert.equal(
		last.addCount,
		5,
		"the last press asks for the remainder, not for a page",
	);
	// Without a census the page size is the only honest number, and a tail that the
	// daemon says does not exist offers nothing at all.
	const uncounted = groupChatsView({
		pageable: true,
		scope: {
			ids: ["a"],
			nextCursor: "off:25",
			loading: false,
			error: null,
			at: 1,
		},
		held: 25,
		total: null,
	});
	assert.equal(uncounted.addCount, CATALOGUE_GROUP_PAGE);
	const exhausted = groupChatsView({
		pageable: true,
		scope: { ids: ["a"], nextCursor: null, loading: false, error: null, at: 1 },
		held: 70,
		total: 70,
	});
	assert.equal(exhausted.more, false);
	assert.equal(exhausted.addCount, 0);
});

test("the badge says what it counts, and the tail says when it lands (D1, D5, U7)", () => {
	assert.equal(
		groupBadgeLabel(70),
		"70 chats in this group",
		"the census is the group's TOTAL, and the label reads as a sentence about it",
	);
	assert.equal(
		tailArrivalAnnouncement(0),
		null,
		"nothing arrived, nothing said",
	);
	assert.equal(tailArrivalAnnouncement(1), "1 more chat arrived.");
	assert.equal(tailArrivalAnnouncement(25), "25 more chats arrived.");
});

/*
 * ---------------------------------------------------------------------------
 * THE COMPONENT AND THE STORE, pinned by source: the round-1 changes that are
 * decisions in JSX or in an effect, and so cannot be reached by a value assertion.
 * ---------------------------------------------------------------------------
 */

const SIDEBAR_SRC = readFileSync(
	"src/renderer/src/features/chat/components/chat-sidebar.tsx",
	"utf8",
);
const STORE_SRC = readFileSync(
	"src/renderer/src/shared/store/canonical-sessions-store.ts",
	"utf8",
);
const FEED_HOOK_SRC = readFileSync(
	"src/renderer/src/shared/hooks/use-desktop-feed.ts",
	"utf8",
);

test("the Show-more control names its group, joins the arrow-key idiom, and is focus-safe (U2, U6)", () => {
	/*
	 * THE LABEL NOW CARRIES THREE FACTS RATHER THAN TWO (operator, 2026-09-27):
	 * what the press does, how far into the group the reader is (`foot.aria`, whose
	 * own position clause is what makes the count and the disclosure agree), and
	 * WHICH group - `in ${displayName}`, the clause that stops a group of one team
	 * being announced as another's. The clause reads the same name the group's row
	 * DRAWS (a team's label when it has one, its slug otherwise - `displayName` in
	 * the entity renderer), so a reader who cannot see the row still hears the
	 * group they are in. The assertion moved with the copy; the intent it states is
	 * the same three clauses it stated before.
	 */
	assert.match(
		SIDEBAR_SRC,
		MORE_IN_ARIA_RE,
		"the press must say what it does, where in the group the reader is, AND which group it belongs to",
	);
	/*
	 * The label is a catalogue message now (`{label} in {name}`), so the source pin
	 * above proves WHICH two facts feed it and this proves what the reader hears: the
	 * English resolves to the same sentence the template literal built, with the
	 * group's name last. A catalogue edit that dropped the `{name}` clause would pass
	 * the pin and fail here.
	 */
	assert.equal(
		t("ui.chat.sidebar.entity.more_in", {
			label: "Show 25 more of 80",
			name: "Team Ops",
		}),
		"Show 25 more of 80 in Team Ops",
	);
	assert.ok(
		SIDEBAR_SRC.includes(
			"data-scope-more={key}\n\t\t\t\t\t\t\t\t\tdata-chat-row",
		),
		"the control joins the region's `[data-chat-row]` traversal, so the press is one ArrowDown from the group's last row rather than eighty Tab stops from the search box",
	);
	// The focus hand-off after the press: the first newly added row, then the group's
	// own control, and `document.body` never.
	assert.ok(
		SIDEBAR_SRC.includes("tailFocusRef"),
		"the press records where the reader was, so the answer can put them there",
	);
	assert.ok(
		SIDEBAR_SRC.includes("data-entity-key={key}"),
		"the group's disclosure carries its catalogue key, so the hand-back can find it",
	);
	assert.ok(
		SIDEBAR_SRC.includes(
			'`[data-disclosure][data-entity-key="${CSS.escape(pending.key)}"]`',
		),
		"the group is found by that key, so localized copy never enters the selector (review round 1, M4)",
	);
	assert.ok(
		!SIDEBAR_SRC.includes("[data-disclosure][aria-label="),
		"the disclosure's accessible name drifted back into being a lookup key",
	);
	assert.ok(
		SIDEBAR_SRC.includes("target?.focus()"),
		"and the answer moves focus somewhere deterministic",
	);
	assert.ok(
		SIDEBAR_SRC.includes(
			'row?.querySelector<HTMLElement>("[data-chat-row]") ??',
		),
		"the first NEWLY ADDED row is the target, not the group's first row",
	);
	assert.ok(
		!BODY_FOCUS_RE.test(SIDEBAR_SRC),
		"focus is never sent to `<body>`",
	);
});

test("the truncation sentence is the withdrawn path's alone, gated on the capability (U4, Q1)", () => {
	assert.ok(
		SIDEBAR_SRC.includes("truncated && !pageable &&"),
		"the sentence's own two clauses are both true exactly when the daemon cannot page; `!groupPaging` was also true under a query on a paging backend",
	);
	assert.ok(
		SIDEBAR_SRC.includes("totalSentence !== null &&"),
		"and the paged path draws the census total instead of the 500-row cap",
	);
});

test("the open conversation is kept in membership, and a collapse drops a group's own rows (R3, U5)", () => {
	assert.match(
		STORE_SRC,
		HEAD_KEEP_OPEN_RE,
		"the head answer is told which row it may not drop",
	);
	assert.ok(
		STORE_SRC.includes("...placementHeldIds(state.placementFacts),"),
		"and which rows a placement fact holds: the peer-created row no plain page can carry",
	);
	assert.match(
		STORE_SRC,
		COLLAPSE_FILTER_RE,
		"a collapse removes the scope's own rows, keeps the row the head page also carries, AND keeps the conversation the reader has open (round 2, R2-1)",
	);
});

test("the refusal holds its shape, and the badge announces its meaning (D4, D1, D5)", () => {
	assert.ok(
		SIDEBAR_SRC.includes("line-clamp-2 py-1 ps-7 text-meta text-ink-dim"),
		"the refusal's sentence is clamped, so a long transport string cannot move the control",
	);
	assert.match(
		SIDEBAR_SRC,
		BADGE_SR_ONLY_RE,
		"the census reaches a screen reader on the group's own row, where no button's `aria-label` replaces it",
	);
});

test("the first paint claims no disconnection, and a hit's binding is looked up (Q3, Q2)", () => {
	assert.ok(
		FEED_HOOK_SRC.includes("reported: available && reported"),
		"the transport publishes whether it has spoken at all",
	);
	assert.ok(
		SIDEBAR_SRC.includes("feed.available && feed.reported && !feed.connected"),
		"so the banner waits for an answer instead of flashing on the first frame",
	);
	assert.ok(
		SIDEBAR_SRC.includes("bindingOfHit"),
		"a search hit the client does not hold can still carry the binding a loaded group names",
	);
	assert.ok(
		SIDEBAR_SRC.includes("tailArrivalAnnouncement"),
		"and the flat list's tail says when it lands",
	);
});

/*
 * ---------------------------------------------------------------------------
 * ROUND 2: the convergence findings, each with the case that would have caught it.
 * ---------------------------------------------------------------------------
 */

test("collapsing a group keeps the conversation the reader has OPEN (R2-1)", () => {
	/*
	 * THE DOOR THE U5 FIX OPENED. `clearScope` removes a group's own rows unless the
	 * head page also carries them - and it consulted neither the active session nor the
	 * keep list, so: expand a group, open a chat inside it that sits past the head page,
	 * collapse the group, and the row the transcript pane is drawing is gone. It does not
	 * heal either, because the live-title upsert is presence-guarded and the head page is
	 * above that row's rank.
	 */
	reset();
	store.setState({
		sessions: [row("head1"), row("open"), row("g2")],
		activeSessionId: "open",
		head: { ...EMPTY_HEAD, pageIds: ["head1"] },
		scopes: {
			[catalogueScopeKey("team", "lopdev")]: {
				ids: ["open", "g2"],
				nextCursor: null,
				loading: false,
				error: null,
				at: 1,
			},
		},
	});
	store.getState().clearScope("team", "lopdev");
	assert.deepEqual(
		ids(),
		["head1", "open"],
		"the group's rows go, the head page's row stays, and the OPEN conversation stays with them",
	);
});

test("the panel's total counts what is DRAWN, and never claims more than the store holds (R2-2)", () => {
	assert.equal(
		catalogueTotalSentence({ pageable: true, shown: 49, total: 755 }),
		"Showing 49 of 755 chats",
		"the numerator is the drawn count - the same one the `All chats` badge shows",
	);
	assert.equal(
		catalogueTotalSentence({ pageable: true, shown: 51, total: 755 }),
		"Showing 51 of 755 chats",
		"a drawn count below the census is a claim the panel may make",
	);
	assert.equal(
		catalogueTotalSentence({ pageable: true, shown: 757, total: 757 }),
		"Showing 757 of 757 chats",
	);
	assert.equal(
		catalogueTotalSentence({ pageable: true, shown: 758, total: 757 }),
		null,
		"a fraction over one is impossible: reachable when archived rows are drawn against a census that does not count them, and suppressed rather than clamped - a clamp would state a number the panel is not drawing",
	);
	assert.equal(
		catalogueTotalSentence({
			pageable: true,
			shown: 1,
			total: 757,
			searching: true,
		}),
		"Showing 1 match of 757 chats",
		"with a query active the words say which number is which (U10), and the singular reads as a match rather than as a chat (round 3, U13)",
	);
	assert.equal(
		catalogueTotalSentence({
			pageable: true,
			shown: 3,
			total: 757,
			searching: true,
		}),
		"Showing 3 matches of 757 chats",
	);
	assert.equal(
		catalogueTotalSentence({
			pageable: true,
			shown: 100,
			total: 757,
			searching: true,
			clipped: true,
		}),
		"Showing 100+ matches of 757 chats",
		"and a CLIPPED answer's number is a floor, in the badge's own `100+` idiom - never an exact count this file knows to be a floor (round 3, R3-1)",
	);
	assert.equal(
		catalogueTotalSentence({ pageable: false, shown: 500, total: 757 }),
		null,
		"still the withdrawn path's own sentence, unchanged",
	);
});

test("a stale census never labels the press `Show 1 more` (R2-3)", () => {
	/*
	 * `remaining <= 0` is reachable: the census and the scope's answer are taken at
	 * different moments, so a census that says nothing remains can sit beside a cursor
	 * the daemon still offers. The honest label for an unknown remainder is the page the
	 * press will ask for; `Math.max(1, ...)` floored it at one instead.
	 */
	const stale = groupChatsView({
		pageable: true,
		scope: {
			ids: ["a"],
			nextCursor: "off:25",
			loading: false,
			error: null,
			at: 1,
		},
		held: 70,
		total: 70,
	});
	assert.equal(
		stale.more,
		true,
		"the cursor is what decides there is more to fetch",
	);
	assert.equal(stale.addCount, CATALOGUE_GROUP_PAGE, "not 1");
	const remainder = groupChatsView({
		pageable: true,
		scope: {
			ids: ["a"],
			nextCursor: "off:65",
			loading: false,
			error: null,
			at: 1,
		},
		held: 65,
		total: 70,
	});
	assert.equal(remainder.addCount, 5, "and a KNOWN remainder is still exact");
});

test("the round-2 code paths are pinned in source", () => {
	// The focus effect resolves the group in the ENTITY region and falls back to the
	// group's own disclosure; `<body>` is not a destination anywhere in the effect.
	assert.ok(
		SIDEBAR_SRC.includes("[entityPanelRef.current, listPanelRef.current]"),
		"the press's recovery looks in the region the group is drawn in (U2 = F1)",
	);
	assert.ok(
		SIDEBAR_SRC.includes("groupDisclosure ??"),
		"and its fallback is the group's own control, which exists at exhaustion",
	);
	assert.ok(
		DISCLOSURE_LABEL_RE.test(SIDEBAR_SRC),
		"the disclosure's name stays the catalogue's - it is copy the reader hears, never a lookup key (review round 1, M4)",
	);
	// All THREE refusal sites wear the one treatment: clamped sentence, Retry on its own
	// line. Counted rather than eyeballed, because round 1 fixed one of them and the
	// committed frame photographed another.
	const clamped = SIDEBAR_SRC.match(/line-clamp-2/g) ?? [];
	assert.ok(
		clamped.length >= 3,
		`the clamped sentence appears ${clamped.length} time(s); the group's first-page refusal, its extension refusal and the flat list's tail refusal all wear it (D10 = U9)`,
	);
	// The withheld ("chats may be archived") sentence alone gets four lines: it needs 3 in
	// es/ru and 4 in fr at the default sidebar width (design round 1, D2), and it is
	// catalogue copy, not an unbounded daemon string, so it cannot move the control.
	assert.match(
		SIDEBAR_SRC,
		WITHHELD_CLAMP_RE,
		"the withheld state is clamped to four lines and every other state keeps two",
	);
	const ownLine = SIDEBAR_SRC.match(/<p className="pt-1">\s*<button/g) ?? [];
	assert.ok(
		ownLine.length >= 2,
		`the Retry sits in its own paragraph at ${ownLine.length} site(s) - the group's and the tail's (D10 = U9)`,
	);
	// The live region survives the swap (R2-5)
	assert.ok(
		SIDEBAR_SRC.includes('? "py-1 ps-7"\n\t\t\t\t\t\t\t\t\t: "sr-only"'),
		"the group's sentence region is mounted in every state, so loading -> settled is announced",
	);
	// The total sentence reads the drawn count (R2-2)
	assert.ok(
		SIDEBAR_SRC.includes("shown: matching.length"),
		"and the panel passes the DRAWN count, not the rows held",
	);
});

test("an unnamed size means the HEAD page on a paging daemon, and today's read without one (Q-1)", async () => {
	/*
	 * THE CALLER THAT STARTED THIS. `chat-page.tsx` refreshes the catalogue when the open
	 * conversation's streaming/attention/binding marker moves, and it names no size - so
	 * before this the default took `LEGACY_CATALOGUE_PAGE` on EVERY daemon, and opening a
	 * conversation fired an unscoped `limit=500&include_archived=true` read (2.1-4.5 s on
	 * the operator's store) that also replaced the scoped membership with 500 rows.
	 *
	 * Both halves are asserted, because the fix has to keep the compatibility promise: on a
	 * daemon that advertises `session_catalogue_page` the unnamed size is the head page, and
	 * on one that does not it is byte-for-byte the read this app has always made.
	 */
	store.setState({ cataloguePageable: true });
	calls.length = 0;
	await store.getState().fetchSessions();
	assert.equal(
		calls[0]?.limit,
		CATALOGUE_HEAD_PAGE,
		`the first request asked for ${calls[0]?.limit}; an unnamed size must not be the legacy whole-catalogue read on a daemon that can page`,
	);
	assert.notEqual(calls[0]?.limit, LEGACY_CATALOGUE_PAGE);

	store.setState({ cataloguePageable: false });
	calls.length = 0;
	await store.getState().fetchSessions();
	assert.equal(
		calls[0]?.limit,
		LEGACY_CATALOGUE_PAGE,
		"a daemon without the capability still gets exactly one unscoped limit=500 read",
	);

	/*
	 * AND A CALLER THAT MEANS THE SET KEEPS GETTING IT (round 4, R4-1). Three callers ask
	 * for the whole catalogue by name - the palette's browse, the MCP roster and the browser
	 * hand-over dialog, whose picker has no search - and that has to hold ON A PAGING DAEMON,
	 * which is the case the unnamed default no longer covers.
	 */
	store.setState({ cataloguePageable: true });
	calls.length = 0;
	await store.getState().fetchSessions(LEGACY_CATALOGUE_PAGE);
	assert.equal(
		calls[0]?.limit,
		LEGACY_CATALOGUE_PAGE,
		"a NAMED legacy read is still 500 on a daemon that advertises paging",
	);

	/*
	 * THE FAIL-CLOSED DIRECTION, asserted as the DEFAULT rather than as a set value: a store
	 * that no surface has spoken to yet is exactly the store this app has always had, so an
	 * unnamed read in that state must be the legacy one.
	 */
	store.setState({ cataloguePageable: false });
	assert.equal(store.getState().cataloguePageable, false);
	calls.length = 0;
	await store.getState().fetchSessions();
	assert.equal(
		calls[0]?.limit,
		LEGACY_CATALOGUE_PAGE,
		"and an unmounted sidebar's store fails closed to today's read rather than to the head page",
	);
});

test("the three callers that mean the SET name it, and the refused tail stays refused (round 4)", () => {
	/*
	 * R4-1: the unnamed default is the head page on a daemon that advertises paging, so a
	 * caller whose question is about the whole catalogue has to SAY so. The dialog is the one
	 * that was left behind, and its picker has no search - a narrowed list there is not a
	 * smaller view of the same question, it is a list half the conversations cannot be found in.
	 */
	const dialog = readFileSync(
		"src/renderer/src/features/browser/components/browser-hand-over-dialog.tsx",
		"utf8",
	);
	assert.match(
		dialog,
		/fetchSessions\(LEGACY_CATALOGUE_PAGE\)/,
		"the browser hand-over dialog asks for the set by name",
	);
	for (const [, file, call] of [
		[
			"palette",
			"src/renderer/src/features/command-palette/use-palette-sources.ts",
		],
		[
			"mcp",
			/*
			 * THE REDESIGN MOVED THIS CALLER, so the assertion follows the CALL rather
			 * than the file it used to sit in (this branch's Integrations redesign took
			 * the roster borrow out of the section and put it in its hook). The section
			 * has not contained `fetchSessions` since that rewrite, which is why naming
			 * it here failed on the fold; what the rule is about - a caller whose
			 * question is about the whole catalogue naming the set - is unchanged, and
			 * the call it is asserted on is the same one, one layer down.
			 */
			"src/renderer/src/features/settings/components/integrations/use-integrations.ts",
		],
	]) {
		const source = readFileSync(file, "utf8");
		assert.match(
			source,
			/fetchSessions\(LEGACY_CATALOGUE_PAGE\)/,
			`${call} asks for the set by name`,
		);
	}
	/*
	 * U14: a refused tail is sticky (a head answer must not clear it and quietly re-ask), the
	 * refusal is held against the cursor it belongs to, and the pending press outlives the
	 * states that are not its outcome.
	 */
	assert.ok(
		SIDEBAR_SRC.includes("tailRefusedCursorRef") &&
			SIDEBAR_SRC.includes(
				"catalogueHead.tailCursor === tailRefusedCursorRef.current",
			),
		"a cursor the tail refused is not re-asked until the reader asks again (U14)",
	);
	assert.ok(
		SIDEBAR_SRC.includes("setTailRefusal(null)"),
		"and only the reader's own press clears it",
	);
	assert.ok(
		SIDEBAR_SRC.includes("catalogueHead.tailCursor !== press.cursor"),
		"the pending press is settled by its OUTCOME (the cursor moved, or the refusal returned), not by a tick",
	);
});
