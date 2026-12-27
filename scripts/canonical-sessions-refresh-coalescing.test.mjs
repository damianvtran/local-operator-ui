import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const DESKTOP_API_IMPORT_RE = /@shared\/api\/local-operator\/desktop-api/;
const ECHO_HOOK_IMPORT_RE = /@shared\/hooks\/use-canonical-session/;
const I18N_IMPORT_RE = /^@shared\/i18n$/;
const COMPOSER_STORE_IMPORT_RE = /^@shared\/store\/conversation-input-store$/;
const OPTIONAL_QUERY_CLIENT_RE = /^@shared\/hooks\/use-optional-query-client$/;

/*
 * HEAD CATALOGUE COALESCING DURING INVALIDATION BURSTS, driven through the
 * shipped store with only `desktopResult` faked.
 *
 * THE REGRESSION THIS PINS. On a multi-thousand-session store a `sessions.list`
 * scan takes seconds while `catalogue` SSE frames and status edges arrive about
 * once a second. The old coalescer marked the in-flight read `invalidated` on
 * EVERY refresh, threw away its completed answer and immediately started
 * another scan (`while (true)`), and dropped every caller's commit via
 * `generation !== refreshGeneration`. New and renamed chats therefore never
 * painted until a random quiet window.
 *
 * The contract pinned here:
 *   1. A completed head read COMMITS as soon as it lands, even under continuous
 *      invalidation, with at most ONE HTTP list request in flight and at most
 *      ONE timer-scheduled trailing read per burst window.
 *   2. `ensure` after first paint joins an equivalent in-flight read without
 *      invalidating it or forcing a trailing scan (and still refreshes head
 *      when idle, so the 30 s safety poll keeps working).
 *   3. Per-fact currency (`pinFacts`, `archiveFacts`, tombstones, status
 *      stamps) still protects presses made after a read started, and errors
 *      report as before without a tight retry loop or stuck `loading`.
 */

globalThis.localStorage = {
	store: new Map(),
	getItem(key) {
		return this.store.get(key) ?? null;
	},
	setItem(key, value) {
		this.store.set(key, value);
	},
	removeItem(key) {
		this.store.delete(key);
	},
};

const bundle = await build({
	stdin: {
		contents:
			'export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api"; export * from "./src/renderer/src/shared/store/canonical-sessions-store"; export { answeredArchiveRows, visibleRows } from "./src/renderer/src/features/chat/chat-archived";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	plugins: [
		{
			name: "head-coalescing-fixture",
			setup(builder) {
				builder.onResolve({ filter: DESKTOP_API_IMPORT_RE }, () => ({
					path: "transport",
					namespace: "fixture",
				}));
				builder.onResolve({ filter: ECHO_HOOK_IMPORT_RE }, () => ({
					path: "echo",
					namespace: "echo-fixture",
				}));
				builder.onResolve({ filter: COMPOSER_STORE_IMPORT_RE }, () => ({
					path: `${process.cwd()}/src/renderer/src/shared/store/conversation-input-store.ts`,
				}));
				builder.onResolve({ filter: I18N_IMPORT_RE }, () => ({
					path: `${process.cwd()}/src/i18n/index.ts`,
				}));
				builder.onResolve({ filter: OPTIONAL_QUERY_CLIENT_RE }, () => ({
					path: `${process.cwd()}/src/renderer/src/shared/hooks/use-optional-query-client.ts`,
				}));
				builder.onLoad({ filter: /.*/, namespace: "echo-fixture" }, () => ({
					contents:
						"export const echoPendingUser = () => {};\nexport const retractPendingUser = () => {};\nexport const retractLocalEcho = () => 'retracted';\nexport const peekLocalEcho = () => 'unseen';\nexport const paintPendingSend = () => undefined;\nexport const settlePendingSend = () => undefined;\nexport const hasPendingSend = () => false;\nexport const movePendingSendIdentity = () => undefined;\nexport const replacePendingSendText = () => undefined;\nexport const discardPendingSends = () => undefined;\nexport const pendingSendForView = () => null;\nexport const discardPendingEchoes = () => {};",
					loader: "js",
				}));
				builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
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

const {
	useCanonicalSessionsStore: store,
	DesktopControlError,
	__resetSessionCatalogueRefreshForTests,
	answeredArchiveRows,
	visibleRows,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/** Every `sessions.list` request issued, with its wall-clock start time. */
let listCalls = [];
/** Transport handler for `sessions.list`; other ops answer ok by default. */
let listHandler = async () => ({
	sessions: [],
	truncated: false,
	next_cursor: null,
});

globalThis.__canonicalRequest = async (request) => {
	if (request.op === "sessions.list") {
		listCalls.push({ request, at: Date.now() });
		return listHandler(request);
	}
	if (request.op === "sessions.pin")
		return { session_id: request.sessionId, pinned: request.pinned };
	if (request.op === "sessions.archive")
		return { session_id: request.sessionId, archived: request.archived };
	return {};
};

const wire = (id, over = {}) => ({ id, name: `Chat ${id}`, mtime: 1, ...over });
const ids = () =>
	store
		.getState()
		.sessions.map((row) => row.session_id)
		.sort();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, label) {
	let timer;
	const guard = new Promise((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`Timed out after ${ms}ms: ${label}`)),
			ms,
		);
	});
	return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

function resetState() {
	__resetSessionCatalogueRefreshForTests();
	listCalls = [];
	listHandler = async () => ({
		sessions: [],
		truncated: false,
		next_cursor: null,
	});
	store.setState({
		sessions: [],
		activeDraftKey: null,
		drafts: {},
		firstSends: {},
		catalogueError: null,
		catalogueTransportFailed: false,
		scopes: {},
		counts: null,
		head: {
			pageIds: [],
			tailIds: [],
			nextCursor: null,
			tailCursor: null,
			tailStarted: false,
			frontierMs: null,
			complete: false,
			loading: false,
			error: null,
			at: 0,
		},
		pinFacts: {},
		archiveFacts: {},
		placementFacts: {},
		forgotten: {},
		loading: false,
		truncated: false,
		error: null,
		errorUpdating: false,
		answerSeq: 0,
		cataloguePageable: false,
		catalogueActivityHead: false,
		temporaryChats: false,
	});
}

test("continuous invalidations never starve a completed head answer and stay bounded to one trailing read", async () => {
	resetState();
	try {
		store.setState({ cataloguePageable: true, catalogueActivityHead: true });
		let inFlight = 0;
		let maxInFlight = 0;
		let serial = 0;
		let lastResponseIds = [];
		const timers = new Set();
		// Each scan takes ~250 ms, while invalidations arrive every ~100 ms.
		listHandler = (request) =>
			new Promise((resolve) => {
				serial += 1;
				const n = serial;
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				const page =
					n === 1
						? [wire("new-chat"), wire("from-read-1")]
						: [wire("new-chat"), wire(`from-read-${n}`)];
				const handle = setTimeout(() => {
					timers.delete(handle);
					inFlight -= 1;
					// Every answer carries the created chat from #1 onward.
					lastResponseIds = page.map((row) => row.id);
					resolve({
						sessions: page,
						truncated: false,
						next_cursor: null,
					});
				}, 250);
				timers.add(handle);
				void request;
			});

		const all = [];
		// Initiator for read #1 resolves as soon as #1's own answer commits.
		const first = store.getState().fetchSessions(50, true, "ensure");
		all.push(first);

		// 15 refreshes landing DURING read #1's flight.
		for (let i = 0; i < 15; i += 1) {
			all.push(store.getState().fetchSessions(50, true, "refresh"));
			await sleep(9);
		}

		// THE STARVATION ASSERTION: #1's rows paint on #1's completion despite all
		// 15 invalidations that arrived while it ran.
		await withTimeout(first, 2_000, "read #1 commits under invalidations");
		assert.ok(
			store.getState().sessions.some((row) => row.session_id === "new-chat"),
			"the in-flight read's new chat commits even though refreshes kept arriving",
		);
		assert.ok(
			store.getState().sessions.some((row) => row.session_id === "from-read-1"),
			"read #1's own completed page is not discarded",
		);

		// 18 rounds over ~1.8 s: an edge every ~100 ms lands DURING EVERY 250 ms
		// read (at least two per flight, whatever the phase drift), so every read
		// finishes with trailing work scheduled on the non-re-armed timer.
		const stormStart = Date.now();
		for (let round = 0; round < 18; round += 1) {
			all.push(store.getState().fetchSessions(50, true, "refresh"));
			await sleep(100);
		}
		const stormMs = Date.now() - stormStart;
		const callsDuringStorm = listCalls.length;
		assert.equal(
			maxInFlight,
			1,
			"at most one HTTP list request is ever in flight",
		);
		assert.ok(
			callsDuringStorm <= 4,
			`expected <=4 HTTP reads during ${stormMs}ms continuous storm, got ${callsDuringStorm}; starts=${listCalls.map((c) => c.at - listCalls[0].at).join(",")} maxInFlight=${maxInFlight}`,
		);

		const afterStorm = Date.now();
		await withTimeout(
			Promise.all(all),
			6_000,
			"every caller promise resolves after invalidations stop",
		);
		const convergeMs = Date.now() - afterStorm;
		assert.ok(
			convergeMs <= 2_000,
			`store should converge within 2s of storm end, took ${convergeMs}ms`,
		);
		assert.equal(store.getState().loading, false, "loading cleared at settle");
		assert.equal(store.getState().head.loading, false, "head.loading clear");
		assert.deepEqual(
			ids(),
			lastResponseIds.slice().sort(),
			"final committed membership is the last response's rows",
		);

		for (const handle of timers) clearTimeout(handle);
	} finally {
		resetState();
	}
});

test("ensure after first paint joins the active read without invalidating or trailing, and still reads when idle", async () => {
	resetState();
	try {
		store.setState({ cataloguePageable: true, catalogueActivityHead: true });
		await store.getState().fetchSessions(50, true, "ensure");
		assert.ok(store.getState().head.at > 0, "head is already painted");
		const beforeCalls = listCalls.length;
		const beforeHeadAt = store.getState().head.at;

		const gate = Promise.withResolvers();
		listHandler = () => gate.promise;
		const { fetchSessions } = store.getState();
		const active = fetchSessions(50, true, "refresh");
		const joiners = [
			fetchSessions(50, true, "ensure"),
			fetchSessions(50, false, "ensure"),
			fetchSessions(undefined, false, "ensure"),
		];
		// Focus / safety-poll style ensure calls throughout the flight.
		for (let i = 0; i < 5; i += 1) {
			await sleep(20);
			joiners.push(fetchSessions(50, false, "ensure"));
		}
		assert.equal(
			listCalls.length,
			beforeCalls + 1,
			"ensure joiners open no second HTTP request",
		);

		gate.resolve({
			sessions: [wire("joined-head")],
			truncated: false,
			next_cursor: null,
		});
		await withTimeout(
			Promise.all([active, ...joiners]),
			2_000,
			"active read and ensure joiners resolve",
		);
		assert.deepEqual(ids(), ["joined-head"]);
		assert.equal(store.getState().loading, false);
		assert.equal(store.getState().head.loading, false);
		assert.equal(
			store.getState().head.at,
			beforeHeadAt + 1,
			"exactly one head answer commits and ensure joiners do not bump stamps",
		);

		// Long enough for a min-spacing timer to have fired if one were pending.
		await sleep(1_100);
		assert.equal(
			listCalls.length,
			beforeCalls + 1,
			"no trailing scan fires after an ensure-joined read completes",
		);

		// When idle, an ensure still starts ONE normal head read (30 s safety poll).
		listHandler = async () => ({
			sessions: [wire("poll-head")],
			truncated: false,
			next_cursor: null,
		});
		await store.getState().fetchSessions(50, false, "ensure");
		assert.equal(
			listCalls.length,
			beforeCalls + 2,
			"idle ensure refreshes head",
		);
		assert.deepEqual(ids(), ["poll-head"]);
	} finally {
		resetState();
	}
});

test("20 same-tick and 20 staggered refresh bursts coalesce to at most one active plus one trailing read", async () => {
	resetState();
	try {
		store.setState({ cataloguePageable: true });
		let serial = 0;
		listHandler = () =>
			new Promise((resolve) => {
				serial += 1;
				const n = serial;
				const handle = setTimeout(() => {
					resolve({
						sessions: [wire(`burst-${n}`)],
						truncated: false,
						next_cursor: null,
					});
				}, 140);
				void handle;
			});

		// A. 20 refresh calls in one synchronous tick, no read in flight.
		const sameTick = Array.from({ length: 20 }, () =>
			store.getState().fetchSessions(50, true, "refresh"),
		);
		assert.equal(
			listCalls.length,
			1,
			"same-tick burst starts exactly one read",
		);
		await withTimeout(
			Promise.all(sameTick),
			5_000,
			"20 same-tick callers resolve",
		);
		assert.ok(
			listCalls.length <= 2,
			`same-tick burst uses at most 2 HTTP reads, got ${listCalls.length}`,
		);
		assert.equal(store.getState().loading, false);
		assert.deepEqual(ids(), [`burst-${listCalls.length}`]);

		// B. 20 staggered refresh calls within ~50 ms while the first is in flight.
		resetState();
		store.setState({ cataloguePageable: true });
		serial = 0;
		listHandler = () =>
			new Promise((resolve) => {
				serial += 1;
				const n = serial;
				setTimeout(() => {
					resolve({
						sessions: [wire(`stagger-${n}`)],
						truncated: false,
						next_cursor: null,
					});
				}, 160);
			});
		const staggered = [];
		for (let i = 0; i < 20; i += 1) {
			staggered.push(store.getState().fetchSessions(50, false, "refresh"));
			if (i < 19) await sleep(2.5);
		}
		assert.equal(
			listCalls.length,
			1,
			"no second request opens while the first is still reading",
		);
		await withTimeout(
			Promise.all(staggered),
			5_000,
			"20 staggered callers resolve",
		);
		assert.ok(
			listCalls.length <= 2,
			`staggered burst uses at most 2 HTTP reads, got ${listCalls.length}`,
		);
		assert.equal(store.getState().loading, false);
		assert.equal(store.getState().head.loading, false);
		assert.deepEqual(ids(), [`stagger-${listCalls.length}`]);
	} finally {
		resetState();
	}
});

test("a pin and an archive made during an in-flight head read survive its stale answer and are settled by a later one", async () => {
	resetState();
	try {
		const SESSION = "pin-archive-target";
		listHandler = async () => ({
			sessions: [{ id: SESSION, name: "Kept", mtime: 1 }],
			truncated: false,
		});
		await store.getState().fetchSessions();
		assert.deepEqual(ids(), [SESSION]);

		const pageGate = Promise.withResolvers();
		listHandler = () => pageGate.promise;
		const reading = store.getState().fetchSessions();

		assert.equal(await store.getState().setSessionPin(SESSION, true), true);
		await store.getState().setSessionArchived(SESSION, true, "Kept");
		assert.equal(store.getState().pinFacts[SESSION]?.pinned, true);
		assert.equal(store.getState().archiveFacts[SESSION]?.archived, true);

		// The read STARTED BEFORE both presses: it carries pre-press values, and
		// its page still commits (membership and other rows are not discarded).
		pageGate.resolve({
			sessions: [
				{ id: SESSION, name: "Kept", mtime: 5, pinned: false, archived: false },
				{ id: "other-row", name: "Other", mtime: 5, pinned: false },
			],
			truncated: false,
		});
		await withTimeout(reading, 2_000, "stale list read still commits");

		assert.deepEqual(ids(), ["other-row", SESSION].sort());
		const committedRow = store
			.getState()
			.sessions.find((row) => row.session_id === SESSION);
		assert.equal(committedRow?.pinned, true, "row keeps newer pin value");
		assert.equal(
			store.getState().pinFacts[SESSION]?.pinned,
			true,
			"pin fact kept",
		);
		assert.equal(
			store.getState().archiveFacts[SESSION]?.archived,
			true,
			"archive fact not settled by an older request",
		);
		assert.equal(
			visibleRows(
				answeredArchiveRows(
					store.getState().sessions,
					store.getState().archiveFacts,
				),
				true,
			).some((row) => row.session_id === SESSION),
			false,
			"answered archive view keeps the archived chat out of every list",
		);

		// A head read STARTED AFTER the presses settles both facts normally.
		listHandler = async () => ({
			sessions: [
				{ id: SESSION, name: "Kept", mtime: 9, pinned: false, archived: false },
			],
			truncated: false,
		});
		await store.getState().fetchSessions();
		assert.equal(store.getState().pinFacts[SESSION], undefined);
		assert.equal(store.getState().archiveFacts[SESSION], undefined);
	} finally {
		resetState();
	}
});

const resetError = () =>
	new DesktopControlError(503, "reset", undefined, "transport.failed");

test("a first transport reset shares one confirmation, including newer scope and passive joiners", async () => {
	resetState();
	const { fetchSessions } = store.getState();
	const states = [];
	const off = store.subscribe((s) =>
		states.push([s.error, s.catalogueError, s.loading]),
	);
	try {
		const first = Promise.withResolvers();
		listHandler = () =>
			listCalls.length === 1
				? first.promise
				: Promise.resolve({ sessions: [wire("fresh")] });
		const initial = fetchSessions(50, true, "ensure");
		const joined = fetchSessions(50, false, "ensure");
		store.setState({ temporaryChats: true, catalogueActivityHead: true });
		const newer = fetchSessions(50, true, "refresh");
		first.reject(resetError());
		await Promise.all([initial, joined]);
		assert.deepEqual(ids(), ["fresh"]);
		await newer;
		assert.equal(listCalls.length, 2);
		assert.equal(listCalls[1].request.include_temporary, true);
		assert.equal(listCalls[1].request.sort, "activity");
		assert.equal(listCalls[1].request.with_counts, true);
		assert.ok(states.every(([pane, sidebar]) => !pane && !sidebar));
		assert.ok(states.slice(0, -1).every(([, , loading]) => loading));
	} finally {
		off();
		resetState();
	}
});

test("a cold catalogue reset retries without an invalidation or waiting for the safety poll", async () => {
	resetState();
	try {
		listHandler = async () => {
			if (listCalls.length === 1) throw resetError();
			return { sessions: [wire("usable")] };
		};
		await store.getState().fetchSessions(50, true, "ensure");
		assert.deepEqual(ids(), ["usable"]);
		assert.equal(listCalls.length, 2);
		assert.deepEqual(listCalls[0].request, listCalls[1].request);
		assert.equal(store.getState().catalogueError, null);
	} finally {
		resetState();
	}
});

test("a warm IPC miss recovers without flashing or dismissing an intervening pane error", async () => {
	resetState();
	const notices = [];
	const off = store.subscribe((state) => notices.push(state.catalogueError));
	try {
		const poll = () => store.getState().fetchSessions(50, false, "ensure");
		listHandler = async () => ({ sessions: [wire("old")] });
		await poll();
		listHandler = async () => {
			if (listCalls.length === 2) {
				store.setState({ error: "new pane error" });
				throw new DesktopControlError(null, "offline");
			}
			assert.deepEqual(ids(), ["old"]);
			return { sessions: [wire("new")] };
		};
		await poll();
		assert.ok(notices.every((notice) => notice === null));
		assert.equal(store.getState().error, "new pane error");
		assert.deepEqual(ids(), ["new"]);
		assert.equal(listCalls.length, 3);
	} finally {
		off();
		resetState();
	}
});

test("a sustained reset keeps usable rows and one stable sidebar remedy through polls until recovery", async () => {
	resetState();
	try {
		const poll = () => store.getState().fetchSessions(50, false, "ensure");
		listHandler = async () => ({ sessions: [wire("kept")] });
		await poll();
		listHandler = async () => {
			throw resetError();
		};
		await poll();
		const notice = store.getState().catalogueError;
		assert.ok(notice);
		assert.equal(store.getState().error, null, "no duplicate chat alert");
		assert.deepEqual(ids(), ["kept"]);
		assert.equal(listCalls.length, 3);
		const retry = poll();
		assert.equal(store.getState().catalogueError, notice);
		await retry;
		assert.equal(
			listCalls.length,
			4,
			"a confirmed failure needs no more confirmations",
		);
		assert.equal(store.getState().catalogueError, notice);
		listHandler = async () => ({ sessions: [wire("renewed")] });
		const manual = store.getState().fetchSessions(50);
		assert.equal(store.getState().catalogueError, notice);
		store.setState({ error: "unrelated pane failure" });
		await manual;
		assert.equal(store.getState().catalogueError, null);
		assert.equal(store.getState().error, "unrelated pane failure");
		assert.deepEqual(ids(), ["renewed"]);
	} finally {
		resetState();
	}
});

test("auth, full deadlines, update fences and stalled updates settle immediately", async () => {
	for (const [status, code, detail] of [
		[401],
		[403],
		[504, "deadline_exceeded"],
		[null, "deadline_exceeded"],
		[503, "transient.server-updating"],
		[503, "transport.failed", { updating: true }],
		[503, "transport.failed", { update_stalled: true }],
	]) {
		resetState();
		listHandler = async () => {
			throw new DesktopControlError(
				status,
				"rejected",
				undefined,
				code,
				undefined,
				detail,
			);
		};
		await store.getState().fetchSessions();
		assert.equal(listCalls.length, 1);
		assert.ok(store.getState().catalogueError);
	}
	resetState();
});

test("transport errors report without a tight retry loop, clear loading, and leave subsequent reads working", async () => {
	resetState();
	try {
		// A. Uninvalidated failure publishes the localized error and resolves.
		listHandler = async () => {
			throw new Error("daemon down");
		};
		await withTimeout(
			store.getState().fetchSessions(50, false, "refresh"),
			2_000,
			"failed read settles",
		);
		assert.equal(listCalls.length, 1);
		assert.equal(store.getState().loading, false);
		assert.equal(store.getState().head.loading, false);
		assert.ok(store.getState().catalogueError);
		assert.equal(store.getState().error, store.getState().catalogueError);

		// B. Failure while invalidations arrived schedules ONE bounded trailing
		// read, does not spin on `invalidated`, and recovers cleanly.
		const failGate = Promise.withResolvers();
		let phaseCalls = 0;
		listHandler = () => {
			phaseCalls += 1;
			if (phaseCalls === 1) return failGate.promise;
			return Promise.resolve({
				sessions: [wire("recovered")],
				truncated: false,
				next_cursor: null,
			});
		};
		const callers = [store.getState().fetchSessions(50, false, "refresh")];
		for (let i = 0; i < 8; i += 1)
			callers.push(store.getState().fetchSessions(50, false, "refresh"));
		assert.equal(
			phaseCalls,
			1,
			"invalidations during flight do not open HTTP #2 yet",
		);
		failGate.reject(new Error("in-flight list failure"));

		await withTimeout(
			Promise.all(callers),
			5_000,
			"errored read's callers all resolve via bounded trailing read",
		);
		assert.equal(phaseCalls, 2, "exactly one trailing read ran, no error loop");
		assert.equal(store.getState().loading, false);
		assert.equal(store.getState().head.loading, false);
		assert.equal(store.getState().error, null);
		assert.equal(store.getState().catalogueError, null);
		assert.deepEqual(ids(), ["recovered"]);

		await sleep(1_100);
		assert.equal(
			phaseCalls,
			2,
			"no background retry timer keeps firing after settle",
		);

		listHandler = async () => ({
			sessions: [wire("next-ok")],
			truncated: false,
			next_cursor: null,
		});
		await store.getState().fetchSessions();
		assert.deepEqual(ids(), ["next-ok"]);
		assert.equal(store.getState().error, null);
	} finally {
		resetState();
	}
});

test("trailing read preserves union/latest read shape (limit, withCounts, temporaryChats, activityHead)", async () => {
	resetState();
	try {
		store.setState({
			cataloguePageable: true,
			catalogueActivityHead: true,
			temporaryChats: false,
		});
		const gates = [];
		listHandler = () => {
			const gate = Promise.withResolvers();
			gates.push(gate);
			return gate.promise;
		};

		const { fetchSessions } = store.getState();
		const first = fetchSessions(31, false, "refresh");
		const compatibleEnsure = fetchSessions(31, false, "ensure");
		assert.equal(listCalls.length, 1);
		assert.equal(listCalls[0].request.limit, 31);
		assert.equal("with_counts" in listCalls[0].request, false);
		assert.equal("include_temporary" in listCalls[0].request, false);
		assert.equal(listCalls[0].request.sort, "activity");
		assert.equal(listCalls[0].request.include_archived, true);

		const wide = fetchSessions(79, true, "refresh");
		store.setState({ temporaryChats: true });
		const temporaryWide = fetchSessions(79, true, "refresh");

		gates[0].resolve({
			sessions: [wire("from-31")],
			truncated: false,
			next_cursor: null,
		});
		// The second gate is resolved as soon as the trailing read issues it.
		const trailingAnswered = (async () => {
			while (gates.length < 2) await sleep(20);
			gates[1].resolve({
				sessions: [wire("from-79")],
				truncated: false,
				next_cursor: null,
			});
		})();

		await withTimeout(
			Promise.all([
				first,
				compatibleEnsure,
				wide,
				temporaryWide,
				trailingAnswered,
			]),
			5_000,
			"all shape callers resolve",
		);
		assert.equal(listCalls.length, 2, "exactly one trailing HTTP read issued");
		const trailing = listCalls[1].request;
		assert.equal(trailing.limit, 79, "latest explicit limit applies");
		assert.equal(trailing.with_counts, true, "requested census is preserved");
		assert.equal(
			trailing.include_temporary,
			true,
			"latest temporary scope applies",
		);
		assert.equal(trailing.sort, "activity", "activity head order preserved");
		assert.deepEqual(ids(), ["from-79"]);
		assert.equal(store.getState().head.at, 2);
		assert.equal(store.getState().loading, false);
	} finally {
		resetState();
	}
});
