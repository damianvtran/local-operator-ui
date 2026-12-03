/**
 * Sign-in callbacks never reach the browser's persisted records.
 *
 * WHAT THESE PIN: a URL such as `https://app.example.test/callback?code=…`
 * (or `#access_token=…`) is NOT written to the suggestion history
 * (`browser-history.json`) or the tab-restore file (`session.json`), is never
 * offered as a suggestion - neither with its secret nor as a masked pseudo-URL
 * - and a title that is or contains one is masked. Ordinary query parameters
 * stay byte-identical, old files are migrated in place inside version 1, and
 * the live tab's own stack is never modified.
 *
 * Every value is synthetic (`SYNTH…`), every file lives in a temp directory,
 * and nothing launches. The detector's own parity rows with the core runtime
 * (#4795) are in `browser-callback-url.test.mjs`; this file imports only the
 * stores, so it runs (and fails) against a tree that has no detector at all.
 */

import assert from "node:assert/strict";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	stdin: {
		contents: [
			'export { createBrowserHistoryStore, HISTORY_STORE_VERSION } from "./src/main/browser/history-store";',
			'export { collectAddressHistory } from "./src/main/browser/address-history";',
			'export * from "./src/main/browser/session-store";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	logLevel: "silent",
	external: ["electron"],
});
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	createBrowserHistoryStore,
	HISTORY_STORE_VERSION,
	collectAddressHistory,
	captureTabs,
	readSession,
	BrowserSessionStore,
	SESSION_FILENAME,
} = mod;
// Absent on a tree without the migration; the rows that need it say so.
const scrubSessionFileCallbacks = mod.scrubSessionFileCallbacks;

const NOW = Date.UTC(2026, 11, 3, 12);
const SCHEME = /^https:\/\//;
const MARK = `[${"red"}acted]`;

// Synthetic secrets. Every assertion that "no secret bytes" checks all of them.
const CODE = "SYNTHcodeQ7x9Lm2Vb8Np4Rt6Wz";
const STATE = "SYNTHstate5f3a9c1e";
const ID_TOKEN = "SYNTHidtok.eyJzdWIiOiJ4In0.sigSYNTH";
const SAML = "SYNTHsamlPHNhbWxwOlJlc3BvbnNlPg";
const ACCESS = "SYNTHaccessTokenZZ99yy88";
const SECRETS = [CODE, STATE, ID_TOKEN, SAML, ACCESS];

const CALLBACKS = {
	codeState: `https://app.example.test/callback?code=${CODE}&state=${STATE}`,
	// A plain path: callback-shaped by the opaque `state` beside the long code.
	codePlainPath: `https://app.example.test/home?code=${CODE}&state=${STATE}`,
	idToken: `https://app.example.test/landing?id_token=${ID_TOKEN}`,
	saml: `https://sp.example.test/acs?SAMLResponse=${SAML}&RelayState=%2Fdash`,
	fragment: `https://app.example.test/callback#access_token=${ACCESS}&state=${STATE}`,
};

// Ordinary links: must survive byte-identical.
const ORDINARY = [
	"https://shop.example.test/search?q=shoes&page=2",
	"https://forum.example.test/thread?id=42",
	"https://blog.example.test/post?ref=newsletter&utm_source=mail",
	"https://shop.example.test/checkout?code=US&state=CA",
	"https://tracker.example.test/issues?state=closed",
	"https://shop.example.test/promo?code=SUMMERSALE2026PROMO&state=CA",
];

function tempRoot(t, prefix = "lo-callback-persist-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function assertNoSecrets(text, label) {
	for (const secret of SECRETS) {
		assert.ok(!text.includes(secret), `${label}: holds secret ${secret}`);
	}
}

function historyAt(root) {
	const file = join(root, "browser-history.json");
	return { file, store: createBrowserHistoryStore(file, { now: () => NOW }) };
}

// ---------------------------------------------------------------- history

test("history: a callback visit (query or fragment) is not recorded, and its URL title never lands", (t) => {
	const root = tempRoot(t);
	const { file, store } = historyAt(root);
	for (const url of Object.values(CALLBACKS)) {
		// The host's real flow: `record(url, "")` on commit, then the title. An
		// untitled page's title IS its URL (scheme-less, fragment included).
		store.record(url, "", NOW);
		store.updateTitle(url, url);
		store.updateTitle(url, url.replace(SCHEME, ""));
	}
	store.flush();
	store.record("https://example.test/", "Home", NOW);
	store.flush();
	assert.equal(store.size(), 1, "only the ordinary page is stored");
	const disk = readFileSync(file, "utf8");
	assertNoSecrets(disk, "browser-history.json");
	assert.ok(!disk.includes("/callback"), "no callback row at all");
	assert.ok(!disk.includes("/acs"), "no SAML ACS row");
});

test("history: suggestions never return a secret or a masked pseudo-URL", (t) => {
	const root = tempRoot(t);
	const { store } = historyAt(root);
	for (const url of Object.values(CALLBACKS)) store.record(url, url, NOW);
	store.record("https://app.example.test/dashboard", "Dashboard", NOW);
	for (const query of [
		"",
		"app",
		"app.example.test",
		"app.example.test/cal",
		"sp.",
	]) {
		const rows = store.suggest(query, 50);
		const text = JSON.stringify(rows);
		assertNoSecrets(text, `suggest(${JSON.stringify(query)})`);
		assert.ok(!text.includes(MARK), "never a masked pseudo-URL");
		assert.ok(!text.includes("callback"), "never the stripped callback either");
	}
	assert.deepEqual(
		store.suggest("app.example.test", 5).map((row) => row.url),
		["https://app.example.test/dashboard"],
	);
});

test("history: a title CONTAINING a callback URL is masked; the page and ordinary titles are kept", (t) => {
	const root = tempRoot(t);
	const { file, store } = historyAt(root);
	const page = "https://docs.example.test/guide?section=auth";
	store.record(page, "", NOW);
	store.updateTitle(page, `Debug: saw ${CALLBACKS.codeState} then retried`);
	store.record("https://docs.example.test/plain", "Plain title?x=1 & y=2", NOW);
	store.flush();
	const doc = JSON.parse(readFileSync(file, "utf8"));
	const row = doc.entries.find((entry) => entry.url === page);
	assert.equal(
		row.title,
		`Debug: saw https://app.example.test/callback?code=${MARK}&state=${MARK} then retried`,
	);
	assert.equal(
		doc.entries.find((entry) => entry.url.endsWith("/plain")).title,
		"Plain title?x=1 & y=2",
	);
	assertNoSecrets(readFileSync(file, "utf8"), "browser-history.json");
});

test("history: ordinary query parameters are stored and suggested byte-identical", (t) => {
	const root = tempRoot(t);
	const { file, store } = historyAt(root);
	for (const url of ORDINARY) store.record(url, url, NOW);
	store.flush();
	const doc = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual(
		doc.entries.map((entry) => entry.url).sort(),
		[...ORDINARY].sort(),
	);
	for (const entry of doc.entries) assert.equal(entry.title, entry.url);
	const suggested = store
		.suggest("", 50)
		.map((row) => row.url)
		.sort();
	assert.deepEqual(suggested, [...ORDINARY].sort());
});

test("history migration: an old v1 file loses its callback rows and masks titles; the rest is kept as it was", (t) => {
	const root = tempRoot(t);
	const file = join(root, "browser-history.json");
	const ordinary = {
		url: "https://shop.example.test/search?q=shoes&page=2",
		title: "Shoes",
		host: "shop.example.test",
		visitCount: 7,
		lastVisitedAt: NOW - 1000,
	};
	const titled = {
		url: "https://docs.example.test/guide",
		title: `app.example.test/callback?code=${CODE}&state=${STATE}`,
		host: "docs.example.test",
		visitCount: 2,
		lastVisitedAt: NOW - 2000,
	};
	const old = {
		version: 1,
		entries: [
			ordinary,
			{
				url: CALLBACKS.codeState,
				title: CALLBACKS.codeState,
				host: "app.example.test",
				visitCount: 1,
				lastVisitedAt: NOW - 500,
			},
			{
				url: `https://sp.example.test/acs?SAMLResponse=${SAML}`,
				title: "",
				host: "sp.example.test",
				visitCount: 1,
				lastVisitedAt: NOW - 400,
			},
			titled,
		],
	};
	writeFileSync(file, JSON.stringify(old, null, 2));
	const store = createBrowserHistoryStore(file, { now: () => NOW });
	assert.equal(store.size(), 2, "both callback rows dropped, nothing else");
	// Rewritten on load, not at the next visit.
	const disk = readFileSync(file, "utf8");
	assertNoSecrets(disk, "migrated browser-history.json");
	const doc = JSON.parse(disk);
	assert.equal(doc.version, HISTORY_STORE_VERSION);
	assert.equal(doc.version, 1, "the migration stays inside version 1");
	assert.deepEqual(doc.entries[0], ordinary, "ordinary row byte-identical");
	assert.deepEqual(doc.entries[1], {
		...titled,
		title: `app.example.test/callback?code=${MARK}&state=${MARK}`,
	});
});

test("history migration: a clean file is not rewritten", (t) => {
	const root = tempRoot(t);
	const file = join(root, "browser-history.json");
	const body = `${JSON.stringify(
		{
			version: 1,
			entries: ORDINARY.map((url, index) => ({
				url,
				title: url,
				host: new URL(url).host,
				visitCount: 1,
				lastVisitedAt: NOW - index,
			})),
		},
		null,
		2,
	)}\n`;
	writeFileSync(file, body);
	const before = statSync(file).mtimeMs;
	const store = createBrowserHistoryStore(file, { now: () => NOW });
	assert.equal(store.size(), ORDINARY.length);
	assert.equal(readFileSync(file, "utf8"), body);
	assert.equal(statSync(file).mtimeMs, before);
});

// ------------------------------------------------- live-tab suggestions

function fakeTab(tabId, entries, activeIndex) {
	return {
		tabId,
		view: {
			webContents: {
				isDestroyed: () => false,
				navigationHistory: {
					getAllEntries: () => entries,
					getActiveIndex: () => activeIndex,
					length: () => entries.length,
				},
			},
		},
	};
}

test("address suggestions from a live stack skip a callback and mask a title that holds one", () => {
	const stack = [
		{ url: "https://app.example.test/login", title: "Sign in" },
		{ url: CALLBACKS.codeState, title: CALLBACKS.codeState },
		{
			url: "https://app.example.test/dashboard",
			title: `Back from ${CALLBACKS.idToken}`,
		},
		{ url: ORDINARY[0], title: "Shoes" },
	];
	// The address-history seam reads a tab's live stack entry by entry.
	const tab = {
		tabId: 1,
		sessionId: null,
		webContents: {
			isDestroyed: () => false,
			navigationHistory: {
				length: () => stack.length,
				getActiveIndex: () => 3,
				getEntryAtIndex: (index) => stack[index],
			},
		},
	};
	const snapshot = structuredClone(stack);
	const { entries } = collectAddressHistory([tab], 1);
	assert.deepEqual(stack, snapshot, "the live stack is not touched");
	const text = JSON.stringify(entries);
	assertNoSecrets(text, "address suggestions");
	assert.deepEqual(
		entries.map((entry) => entry.url),
		[
			"https://app.example.test/login",
			"https://app.example.test/dashboard",
			ORDINARY[0],
		],
	);
	assert.equal(
		entries[1].title,
		`Back from https://app.example.test/landing?id_token=${MARK}`,
	);
	assert.equal(entries[2].title, "Shoes");
});

// ------------------------------------------------------- session restore

/** A Chromium-like page state: length-prefixed UTF-16LE strings, base64. */
function pageState(...strings) {
	const parts = [];
	for (const value of strings) {
		const body = Buffer.from(value, "utf16le");
		const length = Buffer.alloc(4);
		length.writeUInt32LE(value.length);
		parts.push(length, body, Buffer.alloc((4 - (body.length % 4)) % 4));
	}
	return Buffer.concat(parts).toString("base64");
}

function record(tabId, entries, activeIndex, extra = {}) {
	return {
		...fakeTab(tabId, entries, activeIndex),
		owner: "user",
		handedFrom: null,
		restoreRow: null,
		...extra,
	};
}

test("session capture drops callback entries, masks titles, drops a tainted page state - and leaves the live stack alone", () => {
	const dashboardState = pageState(
		"https://app.example.test/dashboard",
		CALLBACKS.codeState, // the referrer Chromium serialises
	);
	const cleanState = pageState(ORDINARY[0], "https://shop.example.test/");
	const live = [
		{
			url: "https://app.example.test/login",
			title: "Sign in",
			pageState: cleanState,
		},
		{ url: CALLBACKS.codeState, title: CALLBACKS.codeState },
		{ url: CALLBACKS.fragment, title: "" },
		{
			url: "https://app.example.test/dashboard",
			title: `app.example.test/callback?code=${CODE}&state=${STATE}`,
			pageState: dashboardState,
		},
	];
	const snapshot = structuredClone(live);
	const rows = captureTabs([record(1, live, 3)], 1, new Set());
	assert.deepEqual(
		live,
		snapshot,
		"the live navigation entries are not touched",
	);
	assert.equal(rows.length, 1);
	assert.deepEqual(rows[0], {
		owner: "user",
		active: true,
		entries: [
			{
				url: "https://app.example.test/login",
				title: "Sign in",
				pageState: cleanState,
			},
			{
				url: "https://app.example.test/dashboard",
				title: `app.example.test/callback?code=${MARK}&state=${MARK}`,
			},
		],
		activeIndex: 1,
	});
	assertNoSecrets(JSON.stringify(rows), "captured row");
});

test("session capture: an active callback maps the index to its neighbour; a callback-only tab writes no row", () => {
	const rows = captureTabs(
		[
			record(
				1,
				[
					{ url: ORDINARY[1], title: "Thread" },
					{ url: CALLBACKS.saml, title: "" },
				],
				1,
			),
			record(2, [{ url: CALLBACKS.idToken, title: CALLBACKS.idToken }], 0),
		],
		1,
		new Set(),
	);
	assert.equal(rows.length, 1, "the callback-only tab has nothing to restore");
	assert.deepEqual(rows[0].entries, [{ url: ORDINARY[1], title: "Thread" }]);
	assert.equal(rows[0].activeIndex, 0);
});

test("session capture: an ordinary stack is written exactly as before", () => {
	const state = pageState(ORDINARY[2]);
	const live = ORDINARY.map((url, index) => ({
		url,
		title: `t${index}`,
		...(index === 2 ? { pageState: state } : {}),
	}));
	const rows = captureTabs([record(4, live, 2)], 4, new Set());
	assert.deepEqual(rows, [
		{ owner: "user", active: true, entries: live, activeIndex: 2 },
	]);
});

test("session store: the flushed file holds no callback bytes", (t) => {
	const dir = tempRoot(t, "lo-callback-session-");
	const store = new BrowserSessionStore({ dir, debounceMs: 0 });
	store.record(
		captureTabs(
			[
				record(
					1,
					[
						{ url: ORDINARY[0], title: "Shoes" },
						...Object.values(CALLBACKS).map((url) => ({ url, title: url })),
					],
					5,
				),
			],
			1,
			new Set(),
		),
	);
	store.flush();
	const disk = readFileSync(join(dir, SESSION_FILENAME), "utf8");
	assertNoSecrets(disk, "session.json");
	assert.deepEqual(JSON.parse(disk).tabs[0].entries, [
		{ url: ORDINARY[0], title: "Shoes" },
	]);
});

function oldSessionFile() {
	return {
		version: 1,
		tabs: [
			{
				owner: "user",
				active: false,
				entries: [
					{ url: "https://app.example.test/login", title: "Sign in" },
					{ url: CALLBACKS.codeState, title: CALLBACKS.codeState },
					{
						url: "https://app.example.test/dashboard",
						title: CALLBACKS.fragment,
						pageState: pageState(
							"https://app.example.test/dashboard",
							CALLBACKS.codeState,
						),
					},
				],
				activeIndex: 1,
			},
			{
				owner: "user",
				active: true,
				entries: [
					{
						url: ORDINARY[0],
						title: "Shoes",
						pageState: pageState(ORDINARY[0]),
					},
				],
				activeIndex: 0,
			},
			{
				owner: "agent",
				active: false,
				lastLoadFailed: true,
				entries: [{ url: ORDINARY[1], title: "Thread" }],
				activeIndex: 0,
			},
			{
				owner: "user",
				active: false,
				entries: [{ url: CALLBACKS.idToken, title: "" }],
				activeIndex: 0,
			},
		],
	};
}

test("session restore: an old file's callback entries are never restored", (t) => {
	const dir = tempRoot(t, "lo-callback-session-");
	const path = join(dir, SESSION_FILENAME);
	writeFileSync(path, JSON.stringify(oldSessionFile()));
	const restored = readSession(path);
	assertNoSecrets(JSON.stringify(restored), "restored rows");
	assert.deepEqual(
		restored.map((tab) => tab.entries.map((entry) => entry.url)),
		[
			["https://app.example.test/login", "https://app.example.test/dashboard"],
			[ORDINARY[0]],
		],
	);
	assert.equal(
		restored[0].activeIndex,
		1,
		"a dropped active callback lands on its neighbour",
	);
	assert.equal(
		restored[1].entries[0].pageState,
		oldSessionFile().tabs[1].entries[0].pageState,
	);
});

test("session migration: an old file is rewritten without callbacks; every other row is kept as read", (t) => {
	assert.equal(
		typeof scrubSessionFileCallbacks,
		"function",
		"the migration exists",
	);
	const dir = tempRoot(t, "lo-callback-session-");
	const path = join(dir, SESSION_FILENAME);
	const old = oldSessionFile();
	writeFileSync(path, JSON.stringify(old));
	const messages = [];
	assert.equal(
		scrubSessionFileCallbacks(path, (line) => messages.push(line)),
		true,
	);
	const disk = readFileSync(path, "utf8");
	assertNoSecrets(disk, "migrated session.json");
	assertNoSecrets(messages.join("\n"), "migration log");
	const doc = JSON.parse(disk);
	assert.equal(doc.version, 1);
	assert.equal(doc.tabs.length, 3, "the callback-only row is removed");
	assert.deepEqual(doc.tabs[0], {
		owner: "user",
		active: false,
		entries: [
			{ url: "https://app.example.test/login", title: "Sign in" },
			{
				url: "https://app.example.test/dashboard",
				title: `https://app.example.test/callback#access_token=${MARK}&state=${MARK}`,
			},
		],
		activeIndex: 1,
	});
	assert.deepEqual(
		doc.tabs[1],
		old.tabs[1],
		"ordinary row (with page state) kept as read",
	);
	assert.deepEqual(doc.tabs[2], old.tabs[2], "failed agent row kept as read");
	// Idempotent, and a clean file is not rewritten.
	const body = readFileSync(path, "utf8");
	assert.equal(scrubSessionFileCallbacks(path), false);
	assert.equal(readFileSync(path, "utf8"), body);
});

test("session migration: a missing, foreign-version or corrupt file is left alone and never throws", (t) => {
	assert.equal(
		typeof scrubSessionFileCallbacks,
		"function",
		"the migration exists",
	);
	const dir = tempRoot(t, "lo-callback-session-");
	const path = join(dir, SESSION_FILENAME);
	assert.equal(scrubSessionFileCallbacks(path), false);
	const future = JSON.stringify({ version: 2, tabs: oldSessionFile().tabs });
	writeFileSync(path, future);
	assert.equal(scrubSessionFileCallbacks(path), false);
	assert.equal(
		readFileSync(path, "utf8"),
		future,
		"a version this build does not write is not touched",
	);
	writeFileSync(path, "{not json");
	assert.equal(scrubSessionFileCallbacks(path), false);
});
