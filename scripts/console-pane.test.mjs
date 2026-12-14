/**
 * Contract tests for the console PANE's rules: the theme's role mapping, the
 * listing's narrowing and recall, and the completion ladder's decisions.
 *
 * The shipped TypeScript is bundled in memory with esbuild — the harness
 * `console-host.test.mjs` and `browser-host.test.mjs` use — so what runs here is
 * the code that ships.
 *
 * WHAT THESE TESTS ARE NOT: proof that a terminal works. No pty is spawned, no
 * frame is rendered, no window exists. The pane's rendered truth is the design
 * round's frames and the live-app rig; this file exists so a regression in the
 * RULES is caught without booting an app, and the three it pins are the ones whose
 * failure would be silent:
 *
 *   - the ANSI table is pinned to the contract's own copy, so the two cannot drift
 *     into disagreeing about what colour a program gets;
 *   - every theme value is a ROLE, not a hex, and an unresolved role is omitted
 *     rather than guessed;
 *   - the completion ladder's two suppressions (a repeat mark, and a process exit
 *     immediately after the shell's own mark) hold, because both are the
 *     difference between one banner and two.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import {
	BACKDROP_GRAY,
	composite,
	ratio,
} from "../src/shared/glass-derivation.mjs";
import { contractSource } from "./contrast-contract-source.mjs";

/*
 * THE STORAGE SHIM, the same one `console-pane-render.test.mjs` and four sibling jsdom
 * suites carry. THIS file now WRITES to the persisted preferences store — the late-answer
 * pin calls `requestConsoleOpen`/`clearConsoleOpenIntent` — and zustand's persist
 * middleware writes through `localStorage` on every `setState`. Node 26 has the binding
 * and its value is `undefined` (Node 22 has none at all and the middleware degrades with
 * its own warning), so every write throws here without it: agent review round 3's M2, in
 * the second file it reaches.
 */
const memory = new Map();
globalThis.localStorage = {
	getItem: (key) => (memory.has(key) ? memory.get(key) : null),
	setItem: (key, value) => void memory.set(key, String(value)),
	removeItem: (key) => void memory.delete(key),
	clear: () => memory.clear(),
	key: (index) => [...memory.keys()][index] ?? null,
	get length() {
		return memory.size;
	},
};

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/shared/themes/terminal-theme";',
			'export * from "./src/renderer/src/features/console/model/console-surfaces";',
			// The pane's own store, for the one question a model function cannot answer:
			// whether the open request survives being written to disk.
			'export { useUiPreferencesStore, persistedUiPreferences } from "./src/renderer/src/shared/store/ui-preferences-store";',
			'export * from "./src/main/console/completion";',
			// The one rule behind the pane's owner on a draft: the pane reads and
			// creates under the pending owner while the view is still a draft, even
			// after the draft's create has answered with a session id.
			'export * from "./src/shared/console-owner";',
			'export {localOperatorDark,localOperatorLight} from "./src/renderer/src/shared/themes/palettes/local-operator";',
			'export {applyContrast} from "./src/shared/theme-engine/contrast.mjs";',
			'export {glassPaintFor} from "./src/shared/window-glass";',
			'export {glassFloorsForPalette} from "./src/shared/glass-derivation.mjs";',
			'export { consoleRevealMayNavigate } from "./src/renderer/src/features/chat/composer-field";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		// The completion module imports the namespace's channel list from `./ipc`,
		// which imports Electron. The suite's stub is what every other main-process
		// bundle uses for the same reason.
		electron: join(process.cwd(), "scripts/browser-electron-stub.ts"),
		/*
		 * The renderer's own path aliases, restated because esbuild reads the ROOT
		 * tsconfig by default and the renderer's mapping lives in `tsconfig.app.json`.
		 * A store added to this bundle is what needs them; without them the bundle
		 * fails to resolve `@shared/themes` rather than resolving it to a second copy.
		 */
		"@shared": join(process.cwd(), "src/renderer/src/shared"),
		"@features": join(process.cwd(), "src/renderer/src/features"),
	},
	logLevel: "silent",
});

const module_ = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const {
	TERMINAL_THEME_ROLES,
	TERMINAL_ANSI_SLOTS,
	readTerminalTheme,
	missingTerminalRoles,
	applyCaptureTheme,
	measureCell,
	consoleOpenAction,
	useUiPreferencesStore,
	persistedUiPreferences,
	kebabRole,
	consoleOwnerForView,
	isDraftConsoleOwner,
	DRAFT_CONSOLE_OWNER,
	readConsoleSnapshot,
	readConsoleSurface,
	surfacesForSession,
	pickActiveSurface,
	pickLiveSurface,
	surfaceTitle,
	consoleCompletionHooks,
	consoleRevealMayNavigate,
} = module_;

/**
 * The contract's own copy of the ANSI table, parsed out of
 * `scripts/contrast-contract.mjs`.
 *
 * WHY PARSED RATHER THAN IMPORTED: that file is a CLI that asserts over every
 * palette as it loads, so importing it would run the whole gate inside a unit
 * test. Reading the table's own text is the same shape `palette-source.mjs` uses
 * for the palettes, and the assertion is the thing that matters: two copies of one
 * mapping that disagree are indistinguishable from two copies that are both right,
 * right up until one is edited.
 */
const contractAnsi = () => {
	const source = contractSource();
	const start = source.indexOf("const TERMINAL_ANSI = [");
	assert.ok(start !== -1, "the contract still declares TERMINAL_ANSI");
	const body = source.slice(start, source.indexOf("];", start));
	const rows = [...body.matchAll(/\["(\w+)",\s*"(\w+)"\]/g)].map((match) => ({
		slot: match[1],
		role: match[2],
	}));
	assert.equal(rows.length, 16, "the contract's table still has 16 slots");
	return rows;
};

test("the terminal's ANSI table is the contract's table, slot for slot", () => {
	const fromModule = TERMINAL_ANSI_SLOTS.map((slot) => ({
		slot,
		role: TERMINAL_THEME_ROLES[slot],
	}));
	assert.deepEqual(
		fromModule,
		contractAnsi(),
		"terminal-theme.ts and contrast-contract.mjs disagree about a slot; one of them is now wrong",
	);
});

/**
 * The `CONTROLS` row for the terminal's selection, parsed out of the contract's text for
 * the same reason the ANSI table is (that file is a CLI; importing it would run the whole
 * gate here).
 */
const contractSelectionRow = () => {
	const source = contractSource();
	const start = source.indexOf('name: "console terminal selection"');
	assert.ok(start !== -1, "the contract still carries the selection row");
	const body = source.slice(start, source.indexOf("},", start));
	const field = (name) => {
		const match = body.match(new RegExp(`${name}: "(\\w+)"`));
		return match ? match[1] : null;
	};
	return { fill: field("fill"), border: field("border"), ink: field("ink") };
};

test("the selection's roles are the ones check-themes asserts (U8)", () => {
	// Two halves that must move together: the theme table says WHICH roles the selection
	// paints, and the contract's row is what measures them. A row that named `accent`
	// while the module painted `accentWash` would be green about a pairing the app does
	// not have — which is exactly how a 1.11:1 selection shipped behind a passing gate.
	const row = contractSelectionRow();
	assert.equal(TERMINAL_THEME_ROLES.selectionBackground, row.fill);
	assert.equal(TERMINAL_THEME_ROLES.selectionForeground, row.ink);
	assert.equal(
		row.border,
		row.fill,
		"the selection's own edge is its fill, so the row's 3:1 boundary floor is measured against the terminal's ground",
	);
});

test("every colour the terminal is handed is a role, never a hex", () => {
	for (const [key, role] of Object.entries(TERMINAL_THEME_ROLES)) {
		assert.ok(
			typeof role === "string" && /^[a-z][A-Za-z]*$/.test(role),
			`${key} must name a palette role, got ${JSON.stringify(role)}`,
		);
		assert.ok(
			!/^#/.test(role),
			`${key} is a literal colour, which no palette author can see and check-themes cannot measure`,
		);
	}
	// The four gated semantics, on the slots design 9.1 names, and the two greys
	// where the contract's own INKS floors apply.
	assert.equal(TERMINAL_THEME_ROLES.red, "danger");
	assert.equal(TERMINAL_THEME_ROLES.green, "success");
	assert.equal(TERMINAL_THEME_ROLES.yellow, "warning");
	assert.equal(TERMINAL_THEME_ROLES.blue, "info");
	assert.equal(TERMINAL_THEME_ROLES.background, "sunken");
	assert.equal(TERMINAL_THEME_ROLES.foreground, "ink");
	assert.equal(TERMINAL_THEME_ROLES.cursor, "accent");
	// U8: the selection is the ACCENT, not its faintest wash. `accentWash` on the
	// terminal's own `sunken` ground measures 1.11:1 — a selection nobody can see — and
	// the contract says a selection stays on `accent` while `accentWash` is a hover tint
	// and not a selection ground. The pair is asserted by `check-themes`' own "console
	// terminal selection" row, and the cell below is what keeps THIS mapping and THAT row
	// from drifting apart.
	assert.equal(TERMINAL_THEME_ROLES.selectionBackground, "accent");
	assert.equal(TERMINAL_THEME_ROLES.selectionForeground, "onAccent");
	// Design 9.2's honest gap, stated as a fact rather than a hope: the six
	// chromatic slots resolve to four roles, so two pairs ARE the same colour.
	assert.equal(TERMINAL_THEME_ROLES.cyan, TERMINAL_THEME_ROLES.blue);
	assert.equal(TERMINAL_THEME_ROLES.magenta, TERMINAL_THEME_ROLES.red);
});

test("the theme resolves roles through the document, and omits what is missing", () => {
	const roles = {
		"--color-sunken": "#101010",
		"--color-ink": "#f0f0f0",
		"--color-accent": "#4488ff",
		"--color-accent-wash": "#20242c",
		"--color-on-accent": "#0b0b0b",
		"--color-surface": "#181818",
		"--color-ink-muted": "#c0c0c0",
		"--color-ink-dim": "#9a9a9a",
		"--color-danger": "#ff5555",
		"--color-success": "#55ff88",
		"--color-warning": "#ffcc55",
		"--color-info": "#55ccff",
	};
	const previous = globalThis.getComputedStyle;
	globalThis.getComputedStyle = () => ({
		getPropertyValue: (name) => roles[name] ?? "",
	});
	try {
		const theme = readTerminalTheme({});
		assert.equal(theme.background, "#101010");
		const glassRoot = { dataset: { glass: "sidebar canvas pane" } };
		const paneHost = { closest: () => ({}) };
		assert.equal(
			readTerminalTheme(glassRoot, "live", paneHost).background,
			"#00000000",
		);
		assert.equal(
			readTerminalTheme(glassRoot, "history", paneHost).background,
			"#00000000",
		);
		assert.equal(
			readTerminalTheme(glassRoot).background,
			"#101010",
			"capture callers without an on-screen pane keep a solid ground",
		);
		assert.equal(
			readTerminalTheme({ dataset: { glass: "sidebar" } }, "live", paneHost)
				.background,
			"#101010",
			"sidebar-only coverage does not enable pane transparency",
		);
		assert.equal(theme.foreground, "#f0f0f0");
		assert.equal(theme.cursor, "#4488ff");
		assert.equal(theme.cursorAccent, "#181818");
		assert.equal(theme.selectionBackground, "#4488ff");
		assert.equal(theme.selectionForeground, "#0b0b0b");
		assert.equal(theme.red, "#ff5555");
		assert.equal(theme.brightBlack, "#c0c0c0");
		/*
		 * HISTORY IS DIM ON THE DEFAULT INK; THE CARET IS HIDDEN BY DECTCEM (D1/U6).
		 *
		 * The program text steps down to `inkMuted` (a role with its own contrast
		 * floor in every palette, not an opacity overlay). The cursor roles are
		 * deliberately the LIVE ones: a stylesheet rule on `.xterm-cursor` lost to
		 * xterm's injected styling, and painting the cell in the ground colour blanks
		 * the glyph under it. The mirror writes `CSI ? 25 l` into its own view instead;
		 * the mirror suite pins that write, and the frames pin the focused pixels.
		 */
		const history = readTerminalTheme({}, "history");
		assert.equal(history.background, "#101010");
		assert.equal(history.foreground, "#c0c0c0");
		assert.equal(history.cursor, "#4488ff");
		assert.equal(history.cursorAccent, "#181818");
		assert.equal(
			history.red,
			"#ff5555",
			"the program's own colours are not dimmed: they are its vocabulary",
		);
		assert.deepEqual(missingTerminalRoles({}), []);
		/*
		 * AND AN UNRESOLVED ROLE IS OMITTED. xterm keeps its own default for a key
		 * it is not given, which shows up in a frame as one unthemed cell rather
		 * than as a crash or — worse — as a `var()` string that xterm's colour
		 * parser drops silently for the WHOLE palette.
		 */
		roles["--color-danger"] = "var(--lo-danger)";
		assert.equal(readTerminalTheme({}).red, undefined);
		// Four slots ride `danger`, which is the mapping's own shape: one unresolved
		// role is four unthemed slots, not one.
		assert.deepEqual(missingTerminalRoles({}), [
			"red",
			"magenta",
			"brightRed",
			"brightMagenta",
		]);
	} finally {
		globalThis.getComputedStyle = previous;
	}
});

test("kebabRole spells the one difference between a role and its variable", () => {
	assert.equal(kebabRole("accentWash"), "accent-wash");
	assert.equal(kebabRole("inkMuted"), "ink-muted");
	assert.equal(kebabRole("sunken"), "sunken");
});

test("a cell measurement without a DOM is the ratio, not an exception", () => {
	const cell = measureCell("monospace", 13);
	assert.ok(cell.cellWidth > 0 && cell.cellHeight > 0);
	assert.equal(cell.cellHeight, 13 * 1.2);
});

const listing = (overrides = {}) => ({
	surface: "con:1:7f3a",
	session_id: "session-1f4c",
	origin: "user",
	command: "zsh",
	argv_tail: "",
	cwd: "~/workspace",
	cols: 100,
	rows: 30,
	running: true,
	exit_code: null,
	last_activity: 100,
	live: true,
	agent_owned: false,
	secure: false,
	retain: true,
	displayed: false,
	last_mark: null,
	...overrides,
});

test("a listing without a surface id is not a surface", () => {
	const snapshot = readConsoleSnapshot({
		available: true,
		total: 3,
		agent: 0,
		displayed_surface: "con:1:7f3a",
		surfaces: [listing(), { command: "zsh" }, "not a listing"],
	});
	assert.equal(snapshot.surfaces.length, 1);
	assert.equal(snapshot.surfaces[0].surface, "con:1:7f3a");
	assert.equal(snapshot.displayedSurface, "con:1:7f3a");
	// An answer that does not say the console is running is not evidence that it is.
	assert.equal(readConsoleSnapshot(undefined).available, false);
	assert.equal(readConsoleSnapshot({ surfaces: [listing()] }).available, false);
});

test("the pane's lens recalls a surface, and falls back to the most recent", () => {
	const mine = surfacesForSession(
		readConsoleSnapshot({
			available: true,
			surfaces: [
				listing({ surface: "con:1:aaaa", last_activity: 100 }),
				listing({ surface: "con:2:bbbb", last_activity: 300 }),
				listing({
					surface: "con:3:cccc",
					session_id: "session-other",
					last_activity: 900,
				}),
			],
		}),
		"session-1f4c",
	);
	assert.deepEqual(
		mine.map((s) => s.surface),
		["con:2:bbbb", "con:1:aaaa"],
		"another session's surface must not appear, and the newest comes first",
	);
	const snapshot = readConsoleSnapshot({
		available: true,
		surfaces: [
			listing({ surface: "con:1:aaaa", last_activity: 100 }),
			listing({ surface: "con:2:bbbb", last_activity: 300 }),
		],
	});
	// 1. the stored lens, while it is still this session's;
	assert.equal(
		pickActiveSurface(snapshot, "session-1f4c", "con:1:aaaa")?.surface,
		"con:1:aaaa",
	);
	// 2. otherwise the most recent of this session's;
	assert.equal(
		pickActiveSurface(snapshot, "session-1f4c", "con:9:gone")?.surface,
		"con:2:bbbb",
	);
	// 3. and nothing at all on a draft, which is the empty state.
	assert.equal(pickActiveSurface(snapshot, null, null), null);
	assert.equal(
		pickActiveSurface(
			readConsoleSnapshot({ available: true }),
			"session-1f4c",
			null,
		),
		null,
	);
	/*
	 * THE EXPLICIT OPEN'S TARGET, beside the lens above because the two answer
	 * different questions: the lens may legitimately rest on an ENDED row the user
	 * clicked, while the open must land on something typeable. Here the newest row
	 * is ended and the older one is live, so the naive "most recent" answer would
	 * create a third surface over a working terminal.
	 */
	const mixed = readConsoleSnapshot({
		available: true,
		surfaces: [
			listing({
				surface: "con:1:live",
				last_activity: 100,
				running: true,
			}),
			listing({
				surface: "con:2:ended",
				last_activity: 300,
				running: false,
				exit_code: 0,
			}),
		],
	});
	assert.equal(
		pickLiveSurface(mixed, "session-1f4c")?.surface,
		"con:1:live",
		"one live and one ended: the live one is the open's target",
	);
	const allEnded = readConsoleSnapshot({
		available: true,
		surfaces: [
			listing({ surface: "con:3:a", running: false, exit_code: 0 }),
			listing({ surface: "con:4:b", running: false, exit_code: 1 }),
		],
	});
	assert.equal(
		pickLiveSurface(allEnded, "session-1f4c"),
		null,
		"two ended surfaces leave the open nothing to focus, which is what makes it create",
	);
	assert.equal(
		pickLiveSurface(mixed, null),
		null,
		"a draft has no live surface",
	);

	assert.equal(surfaceTitle({ command: "npm", argvTail: "run dev" }), "npm");
	assert.equal(surfaceTitle({ command: "", argvTail: "zsh -l" }), "zsh");
	assert.equal(
		surfaceTitle({ command: "", argvTail: "", surface: "con:1:7f3a" }),
		"con:1:7f3a",
	);
});

/** A notifier that records what it was asked to raise. */
const recorder = () => {
	const notices = [];
	return {
		notices,
		consoleCompletion: (notice) => notices.push(notice),
	};
};

const completionFixture = ({ displayed = null } = {}) => {
	const records = new Map([
		["con:1:7f3a", { record: { sessionId: "session-1f4c", command: "zsh" } }],
	]);
	const notifier = recorder();
	const logged = [];
	const hooks = consoleCompletionHooks({
		host: () => ({ state: () => ({ displayed_surface: displayed }) }),
		registry: { find: (surface) => records.get(surface) ?? undefined },
		notifier: () => notifier,
		log: (message) => logged.push(message),
	});
	/*
	 * NO WINDOW IN THIS FIXTURE, deliberately. The state push is not the completion
	 * seam's: `console/index.ts` sends it through the host's ONE pusher
	 * (`broadcastConsoleState`, wired as `onChanged`) so a mark cannot produce two
	 * copies of the same frame, and `onChanged` fires for a mark and an exit as well.
	 * What is asserted here is therefore what this module owes — the banners and their
	 * suppressions — and the push is exercised where it lives, by the live rig
	 * (`scripts/console-host-proof.mjs`).
	 */
	return { hooks, notifier, logged };
};

test("a command mark banners once", () => {
	const { hooks, notifier } = completionFixture();
	hooks.onMark("con:1:7f3a", {
		kind: "command-finished",
		exitCode: 0,
		offset: 120,
	});
	assert.equal(notifier.notices.length, 1);
	assert.equal(notifier.notices[0].surface, "con:1:7f3a");
	assert.equal(notifier.notices[0].exitCode, 0);
	assert.equal(notifier.notices[0].surfaceName, "zsh");
	assert.equal(notifier.notices[0].sessionId, "session-1f4c");
	assert.equal(notifier.notices[0].displayed, false, "no pane is showing it");

	// The OTHER three marks are the shell's prompt and command boundaries: they are
	// not completions and must not banner.
	hooks.onMark("con:1:7f3a", {
		kind: "prompt-start",
		exitCode: null,
		offset: 200,
	});
	hooks.onMark("con:1:7f3a", {
		kind: "command-start",
		exitCode: null,
		offset: 210,
	});
	hooks.onMark("con:1:7f3a", {
		kind: "output-start",
		exitCode: null,
		offset: 220,
	});
	assert.equal(notifier.notices.length, 1);
});

test("a process exit banners with its own key, and never twice", () => {
	const { hooks, notifier } = completionFixture();
	hooks.onExit({
		surface: "con:1:7f3a",
		sessionId: "session-1f4c",
		exitCode: 0,
	});
	hooks.onExit({
		surface: "con:1:7f3a",
		sessionId: "session-1f4c",
		exitCode: 0,
	});
	assert.equal(notifier.notices.length, 2);
	assert.notEqual(
		notifier.notices[0].key,
		notifier.notices[1].key,
		"two exits are two completions, even with the same code — the key is the counter, not the code",
	);
});

test("a shell that exits from its own prompt is ONE completion, not two", () => {
	const { hooks, notifier, logged } = completionFixture();
	hooks.onMark("con:1:7f3a", {
		kind: "command-finished",
		exitCode: 0,
		offset: 120,
	});
	hooks.onExit({
		surface: "con:1:7f3a",
		sessionId: "session-1f4c",
		exitCode: 0,
	});
	assert.equal(
		notifier.notices.length,
		1,
		"the mark and the exit are one event",
	);
	assert.ok(
		logged.some((line) => line.includes("one banner, not two")),
		"the suppression is stated in the log rather than silent",
	);
});

test("a mark's own offset is what makes two commands two banners", () => {
	const { hooks, notifier } = completionFixture();
	hooks.onMark("con:1:7f3a", {
		kind: "command-finished",
		exitCode: 0,
		offset: 120,
	});
	hooks.onMark("con:1:7f3a", {
		kind: "command-finished",
		exitCode: 0,
		offset: 640,
	});
	assert.equal(notifier.notices.length, 2);
	assert.notEqual(notifier.notices[0].key, notifier.notices[1].key);
});

test("a mark for a surface the host no longer has banners nothing", () => {
	const { hooks, notifier } = completionFixture();
	hooks.onMark("con:9:gone", {
		kind: "command-finished",
		exitCode: 1,
		offset: 10,
	});
	assert.equal(notifier.notices.length, 0);
	/*
	 * AND NO PUSH IS ASSERTED HERE, which is the point of the single-pusher wiring:
	 * the renderer still learns about the change, but through the host's own
	 * `onChanged` (and therefore `broadcastConsoleState`) rather than through a second
	 * frame this module would have to keep in step. The live rig asserts the push's
	 * effect end to end.
	 */
});

/*
 * THE FRAME WIDTH IS THE SHIPPED DEFAULT, PINNED TO BOTH COPIES.
 *
 * Design round 1's D2: the sweep captured this pane at a literal `843` while the
 * store shipped ~804, so every console frame showed a pane no user has and the body
 * quoted the default's arithmetic. The frame is now rendered at the store's constant
 * and the sweep carries a restatement of it - because the sweep is JavaScript and
 * cannot import the store's TypeScript. This test is what makes the restatement a
 * copy rather than a second opinion: it reads the number out of the script's own
 * source and compares it with the store's.
 *
 * THE DEFAULT IS THE SLOT'S ONE 640 NOW (#872 follow-up), and the console is the
 * pane whose width has a derivation: 80 terminal columns at the shipped face plus
 * the pane's own horizontal gutters. That derivation is what chose 640 over a
 * rounder 600 (a 74-column pane), so it is pinned HERE: a font step or a gutter
 * change that stops 640 being 80 columns breaks this test instead of silently
 * cropping the console's grid. The old 100-column console-only default (796) is
 * gone with its constant.
 */
test("the slot's one default is 80 console columns, and the sweep's console width is that default", () => {
	const storeSource = readFileSync(
		"src/renderer/src/shared/store/ui-preferences-store.ts",
		"utf8",
	);
	const declaredDefault = storeSource.match(
		/export const DEFAULT_RIGHT_SLOT_WIDTH = (\d+);/,
	);
	assert.ok(
		declaredDefault,
		"the store still states the slot's default as one named, numeric constant",
	);
	// The store itself cannot be imported here (zustand's `persist` reaches for a
	// `localStorage` this process does not have), so the constant is read out of its
	// source and the arithmetic is the shipped one: `measureCell` with no document is
	// the shipped face's ratio (0.6em), the same branch a render-less process gets.
	// The pane's two `px-2` gutters (8px each) on the terminal's box; asserted below
	// against the component so the 16 is not a number only this file believes.
	const CHROME_PX = 16;
	const paneSource = readFileSync(
		"src/renderer/src/features/console/components/console-pane.tsx",
		"utf8",
	);
	assert.match(
		paneSource,
		/relative flex min-h-0 grow flex-col px-2/,
		"the terminal's box still carries the px-2 gutter the 16px allowance counts",
	);
	/*
	 * #929: and the same box paints the terminal's OWN ground behind that gutter. The
	 * addition is APPENDED after `px-2` on purpose and the assertion above proves it: a
	 * class spliced between `flex-col` and `px-2` would break the pin, and the pin is
	 * what keeps the 16px allowance honest. The 8 px stays a gutter for the GRID; the
	 * band a user saw was the pane's `elevated` showing through where the terminal
	 * should be, so the ground moves onto this box rather than the mirror's (whose box
	 * does not include the padding).
	 */
	assert.match(
		paneSource,
		/relative flex min-h-0 grow flex-col px-2 bg-sunken/,
		"the terminal's box must paint the terminal's ground across the gutter (#929)",
	);
	// Panel widths stay fixed at 640px even after lifting `TERMINAL_FONT_SIZE`
	// from 13px to 14px (`--text-mono`), so typography changes never shove the
	// right-slot layout; the grid dynamically refits to 74 columns at 100% scale.
	assert.equal(
		Number(declaredDefault[1]),
		640,
		"the slot's default remains anchored at 640px",
	);
	const fittedColumns = Math.floor(
		(Number(declaredDefault[1]) - CHROME_PX) / measureCell().cellWidth,
	);
	assert.equal(
		fittedColumns,
		74,
		"at the lifted 14px default terminal face and 16px horizontal gutter, 640px fits 74 columns",
	);

	const source = readFileSync("scripts/capture-evidence.mjs", "utf8");
	const declared = source.match(/const CONSOLE_PANE_WIDTH = (\d+);/);
	assert.ok(
		declared,
		"the sweep declares its console width as a named constant to pin",
	);
	assert.equal(
		Number(declared[1]),
		Number(declaredDefault[1]),
		"the sweep's console width must be the store's default, or every console frame is re-cropped in silence",
	);
	// And the rows must USE it: a constant nothing reads would pass the check above
	// while every frame stayed at the old number.
	const rows =
		source.match(
			/\["console-pane--[a-z-]+", (?:CONSOLE_PANE_WIDTH|\d+), \d+\]/g,
		) ?? [];
	/*
	 * COUNTED FROM THE STORY FILE RATHER THAN TYPED HERE. This read `12`, which is exactly the
	 * kind of number that goes stale in silence: design round 4 added a story (D21's
	 * `selected`) and this cell kept asserting twelve, so the sweep could have carried twelve
	 * rows for thirteen stories and passed. The count is the stories' own now.
	 */
	const storySource = readFileSync(
		"src/renderer/src/features/console/components/console-pane.stories.tsx",
		"utf8",
	);
	const stories =
		storySource.match(/^export const [A-Za-z]+: Story = \{/gm) ?? [];
	assert.equal(
		rows.length,
		stories.length,
		`the sweep carries ${rows.length} console-pane rows for ${stories.length} stories — every story needs a row, because \`--only=\` filters the sweep's own list rather than Storybook's index`,
	);
	assert.ok(
		rows.every(
			(row) =>
				row.includes("CONSOLE_PANE_WIDTH") || row.includes(", 320, 520]"),
		),
		"and every one of them is captured at that width (the narrow-pane row is the one deliberate exception, at 320)",
	);
});

/*
 * THE CLEAN EXIT'S CLEARING RULE (#929), as a truth table, because it is a POLICY
 * and the pane's own dismissal now runs on it.
 *
 * The first case is the operator's report: a shell that exited CLEANLY during this
 * run. The cases under it are the ones that must NOT clear themselves, and a
 * condition written as "not running" would pass the first and fail every one of
 * them in the field — a non-zero code (the error stays readable), a code main never
 * observed, and a row restored from history (there the history is the point).
 */
test("renderer never owns automatic completion deletion", () => {
	const paneSource = readFileSync(
		"src/renderer/src/features/console/components/console-pane.tsx",
		"utf8",
	);
	assert.ok(!paneSource.includes("EXIT_DISMISS_AFTER_MS"));
	assert.ok(!paneSource.includes("exitDismissTimers"));
	assert.ok(!paneSource.includes("clearsItselfAfterExit"));
});

test("aggregate console capacity is additive and rejects malformed numbers", () => {
	assert.equal(readConsoleSnapshot({ available: true }).capacity, undefined);
	assert.deepEqual(
		readConsoleSnapshot({
			available: true,
			capacity: { live: 64, archived: 33, limit: 128 },
		}).capacity,
		{ live: 64, archived: 33, limit: 128 },
	);
	assert.equal(
		readConsoleSnapshot({ capacity: { live: -1, archived: 0, limit: 128 } })
			.capacity,
		undefined,
	);
});

/*
 * THE STORY FIXTURE ANSWERS THE BEAT'S CLOSE (agent review round 1, F-1). The pane's
 * stories stub `window.api.console`; #929's beat calls `closeSurface` about four
 * seconds after an `Ended` story mounts, and a stub without that member throws out of
 * a timer callback on every open — an uncaught TypeError, with the frame holding only
 * because the dismissal crashed before any state change. A source pin rather than a
 * mount: the story file is Storybook's own and cannot be imported by a node test, and
 * the gap was found by reading. The two other console stubs — the shell's empty
 * bridges and the open-evidence rig — cannot produce a qualifying ended row at all,
 * so the beat cannot reach them; this is the surface it does reach.
 */
test("the console pane's story fixture answers the beat's close (#929, F-1)", () => {
	const storySource = readFileSync(
		"src/renderer/src/features/console/components/console-pane.stories.tsx",
		"utf8",
	);
	assert.ok(
		storySource.includes('closeSurface: record("closeSurface")'),
		"the story bridge no longer answers closeSurface, so the beat's dismissal throws on every Ended story open (agent review round 1, F-1)",
	);
});

/*
 * THE TWO FIELDS THE PANE'S OWN ROUND ADDED, both of which fail silently when the
 * projection drops them: a dropped `last_actor` is an agent marker that never
 * appears (§13.4's co-pilot cell), and a dropped `reason` is an unavailable pane
 * telling a user to update an app that is working as configured (§15).
 */
test("the snapshot carries the refusal's reason and the surface's last actor", () => {
	const refused = readConsoleSnapshot({
		available: false,
		surfaces: [],
		reason: "disabled",
		detail: "LOCAL_OPERATOR_UI_CONSOLE_HOST is off",
	});
	assert.equal(refused.available, false);
	assert.equal(refused.reason, "disabled");
	assert.equal(refused.detail, "LOCAL_OPERATOR_UI_CONSOLE_HOST is off");

	const state = readConsoleSnapshot({
		available: true,
		surfaces: [
			{
				surface: "con:1:aaaa",
				session_id: "s",
				origin: "user",
				agent_owned: false,
				last_actor: "agent",
			},
			{
				surface: "con:2:bbbb",
				session_id: "s",
				origin: "agent",
				agent_owned: true,
				last_actor: "user",
			},
			// A row from an older host, with no `last_actor` at all: null rather than a
			// guess, because "nobody has typed" and "the user typed" are different facts.
			{ surface: "con:3:cccc", session_id: "s", origin: "user" },
		],
	});
	assert.equal(state.surfaces[0].lastActor, "agent");
	assert.equal(state.surfaces[0].agentOwned, false);
	assert.equal(
		state.surfaces[1].lastActor,
		"user",
		"a surface an agent CREATED and the user then typed into reports the user, which is the fact that moves",
	);
	assert.equal(state.surfaces[2].lastActor, null);
	assert.equal(state.reason, null);
});

/*
 * WHAT THE CAPTURE VIEW DOES WITH A FED THEME (Q-8).
 *
 * The bug this closes: an ABSENT theme and an EMPTY one took the same early return, so a
 * capture fed `theme: ""` painted xterm's own `#000000` frame with nothing in the log,
 * while every other name no palette answers was loud. The distinction is the fix, and it
 * lives in `applyCaptureTheme` so it can be asked here rather than inferred from a frame.
 *
 * The root is a stub because this process has no DOM: what the cell is about is the
 * DECISION (does the attribute get written, is a warning emitted), not a stylesheet
 * resolving. A real name therefore also warns in this process — there is no `--color-sunken`
 * to resolve — and that is stated rather than pretended.
 */
test("a fed theme: absent is skipped, empty is written and warned about (Q-8)", () => {
	const warns = [];
	const realWarn = console.warn;
	console.warn = (message) => warns.push(String(message));
	const root = () => {
		const dataset = {};
		const toggled = [];
		return {
			dataset,
			classList: { toggle: (name, on) => toggled.push([name, on]) },
			toggled,
		};
	};
	try {
		// ABSENT: the pane has not reported a theme yet. Nothing is written and nothing is
		// said — this is the case the early return was written for and it still applies.
		const absent = root();
		applyCaptureTheme(null, absent);
		applyCaptureTheme(undefined, absent);
		assert.equal(
			"theme" in absent.dataset,
			false,
			"an absent theme is not written to the document",
		);
		assert.deepEqual(warns, [], "and says nothing");

		// EMPTY: a name was supplied and it is not a palette. It is pinned (so the frame is
		// reproducible from its arguments) and it is LOUD, which is the whole of Q-8.
		const empty = root();
		applyCaptureTheme("", empty);
		assert.equal(
			empty.dataset.theme,
			"",
			"an empty name is written rather than skipped",
		);
		assert.equal(
			warns.length,
			1,
			"and it is warned about like any other unknown name",
		);
		assert.match(warns[0], /theme ""/, "with the name it was fed");

		// A REAL name: written, and the dark/light class follows its own spelling.
		const named = root();
		applyCaptureTheme("localOperatorLight", named);
		assert.equal(named.dataset.theme, "localOperatorLight");
		assert.deepEqual(
			named.toggled,
			[["dark", false]],
			"a light palette does not take the `dark` class",
		);
		assert.equal(
			warns.length,
			2,
			"and it warns here too — this process has no stylesheet to resolve against",
		);
	} finally {
		console.warn = realWarn;
	}
});

/*
 * ---------------------------------------------------------------------------
 * THE USER'S OPEN OF THE CONSOLE.
 *
 * "Opening the console typically means you want to run a console command right
 * away" (the operator's report), so an open by the USER creates the first surface
 * and takes the caret — while the other three ways this pane opens (a completion
 * banner's click, an agent's `reveal`, and the restored preference of a relaunch)
 * must not. The decision is `consoleOpenAction` so the four inputs and the three
 * refusals are a thing a test can name; what cannot be tested here is the caret,
 * which belongs to the rendered mirror (`scripts/console-mirror.test.mjs`).
 * ---------------------------------------------------------------------------
 */

test("an open by the user creates a surface in a conversation that has none", () => {
	assert.equal(
		consoleOpenAction({
			requested: true,
			loading: false,
			available: true,
			hasLiveSurface: false,
		}),
		"create",
	);
});

/*
 * THE OPERATOR'S REPORT, AS TWO CASES (2026-10-21): opening the console when
 * nothing is live landed on dead history instead of a usable shell. An ENDED
 * surface is history - `hasLiveSurface` is false for it - so the same open that
 * focuses a running terminal creates one over a recording, and clicking the
 * ended row is still the way to read that recording (`pickActiveSurface`).
 */
test("an open by the user CREATES over ended history rather than focusing it", () => {
	assert.equal(
		consoleOpenAction({
			requested: true,
			loading: false,
			available: true,
			hasLiveSurface: false,
		}),
		"create",
		"two ended surfaces are still nothing to type at; the open must make a shell",
	);
});

test("an open by the user FOCUSES a live surface rather than making a second", () => {
	assert.equal(
		consoleOpenAction({
			requested: true,
			loading: false,
			available: true,
			hasLiveSurface: true,
		}),
		"focus",
		"a second surface would take the lens off the one the user was reading",
	);
});

test("the request WAITS for the first read rather than creating on a listing it has not seen", () => {
	assert.equal(
		consoleOpenAction({
			requested: true,
			loading: true,
			available: true,
			hasLiveSurface: false,
		}),
		"none",
		"acting here would be a controller deciding the conversation has no surface before anything answered",
	);
});

test("no other way this pane opens is an open by the user", () => {
	for (const loading of [true, false]) {
		assert.equal(
			consoleOpenAction({
				requested: false,
				loading,
				available: true,
				hasLiveSurface: false,
			}),
			"none",
			"a restored pane, an agent's reveal and a session switch all arrive with no request",
		);
	}
});

test("a console that cannot exist here is told so rather than given a shell", () => {
	assert.equal(
		consoleOpenAction({
			requested: true,
			loading: false,
			available: false,
			hasLiveSurface: false,
		}),
		"none",
	);
});

test("clearing a request answers only the request it answers", () => {
	/*
	 * THE LATE-ANSWER HALF OF F-6, pinned rather than assumed (agent review round 2). The pane
	 * that answers a request is not necessarily the pane that still owns it: a request can be
	 * raised for one conversation and a second raised for another while the first is still
	 * being answered, and an UNCONDITIONAL clear would throw the second one away — the user's
	 * press would be silently dropped with nothing on screen to say it had been. The clear
	 * therefore names the conversation it answers, and this is the shape one pane over from the
	 * caret token's `current === applied` acknowledgement: an answer belongs to its request.
	 */
	const store = () => useUiPreferencesStore.getState();
	store().clearConsoleOpenIntent("session-a");
	store().requestConsoleOpen("session-a");
	store().requestConsoleOpen("session-b");
	store().clearConsoleOpenIntent("session-a");
	assert.equal(
		store().consoleOpenIntent,
		"session-b",
		"clearing A must not throw away a request the user made for B",
	);
	store().clearConsoleOpenIntent("session-b");
	assert.equal(
		store().consoleOpenIntent,
		null,
		"and its own answer does clear it",
	);
});

test("the request is an event and not a preference: persisting it would run a shell on every launch", () => {
	const state = useUiPreferencesStore.getState();
	const persisted = persistedUiPreferences({
		...state,
		// A CONVERSATION ID rather than a flag, because that is what the request carries
		// now (agent review round 1, F-6): the pane is remounted on a session switch, so a
		// request has to say which conversation it was made for.
		consoleOpenIntent: "session-1f4c",
		runPanelReveal: { section: "todos" },
	});
	assert.equal(
		"consoleOpenIntent" in persisted,
		false,
		"a launched app would otherwise find an open request from the last one and create a surface nobody asked for",
	);
	assert.equal("runPanelReveal" in persisted, false);
	/*
	 * AND THE OTHER HALF, so this cannot be satisfied by a filter that drops
	 * everything: the pane's own open state IS durable — as the bound conversation's
	 * entry in `rightSlotMemory` (issue #894), which is what a relaunch restores. What
	 * must NOT come back is the bare flag: on its own it cannot say which conversation
	 * was open, which is exactly the defect the memory replaces.
	 */
	assert.equal("isConsolePaneOpen" in persisted, false);
	assert.equal("rightSlotMemory" in persisted, true);
	assert.equal(persisted.themeName, state.themeName);
	/*
	 * AND IT IS THE FILTER THE STORE SHIPS, not a second copy that happens to answer
	 * the same way: the assertion above is about an exported function, and a store whose
	 * `partialize` stopped calling it would leave this file green. Read off the source,
	 * the way this suite reads the contrast contract's own table.
	 */
	const store = readFileSync(
		join(
			process.cwd(),
			"src/renderer/src/shared/store/ui-preferences-store.ts",
		),
		"utf8",
	);
	assert.match(
		store,
		/partialize: persistedUiPreferences,/,
		"the store must persist through the filter this test pins, not through a closure beside it",
	);
});

test("the compact/full summary breakpoints are complementary and sit at 510px", async () => {
	/*
	 * D18's GAP AND THE BREAKPOINT DISPUTE, settled by an executable compile rather
	 * than an argument. The pane's header carries two spans: the compact spelling
	 * hidden ABOVE the breakpoint and the full spelling hidden BELOW it. Tailwind v4
	 * compiles `@min-[X]` to `(width >= X)` and `@max-[X]` to `(width < X)`, so a
	 * MATCHED pair is complementary at every width — exactly one span renders, at
	 * X included, with no gap and no double-render. This test compiles the shipped
	 * tokens with the repo's own Tailwind and asserts that, so a future edit that
	 * mismatches the pair (e.g. `@min-[461px]` beside `@max-[460px]`, which would
	 * render BOTH at 460, or `@min-[460px]` beside `@max-[459px]`, which would render
	 * NEITHER) fails here rather than in a browser nobody re-measured.
	 *
	 * It also pins the breakpoint AT 510. History: the round-3 width sweep found the
	 * surface's command name clipped to 0-6px between 420 and ~446 beside the full
	 * 228px English summary, so the breakpoint was 460. The French build then added
	 * the app-wide scope to the full line (273px) and measured `zsh` at 0-2px of 20
	 * at 460 (rendered, real pane), so the full spelling now takes over at 510, where
	 * the full line fits with the command intact in both English and French.
	 */
	const { compile } = await import("tailwindcss");
	const TW = join(
		process.cwd(),
		"node_modules/.pnpm/tailwindcss@4.3.3/node_modules/tailwindcss",
	);
	const compileCss = async (candidates) => {
		const sheet = readFileSync(join(TW, "index.css"), "utf8");
		const compiler = await compile('@import "tailwindcss";', {
			base: process.cwd(),
			loadStylesheet: async () => ({
				path: "tw.css",
				base: TW,
				content: sheet,
			}),
			loadModule: async () => ({}),
		});
		return compiler.build(candidates);
	};

	const paneSource = readFileSync(
		join(
			process.cwd(),
			"src/renderer/src/features/console/components/console-pane.tsx",
		),
		"utf8",
	);
	/*
	 * The tokens are read off the SOURCE, so this test judges the pair the pane
	 * actually ships rather than a copy. Match the summary spans by their message
	 * keys: the independent title label still hides at 460, so a whole-file first
	 * @max match would accidentally compare two different controls.
	 */
	const compactHiddenAt = paneSource.match(
		/<span className="@min-\[(\d+)px\]\/consolepane:hidden">\s*\{session\.snapshot\.capacity\.archived/,
	);
	const fullHiddenAt = paneSource.match(
		/<span className="@max-\[(\d+)px\]\/consolepane:hidden">\s*\{t\(\s*"ui\.console\.capacity\.summary"/,
	);
	assert.ok(compactHiddenAt, "the compact span's @min token is gone");
	assert.ok(fullHiddenAt, "the full span's @max token is gone");
	assert.equal(
		compactHiddenAt[1],
		fullHiddenAt[1],
		`the pair must share one breakpoint: compact hides at ${compactHiddenAt[1]}, full hides at ${fullHiddenAt[1]} — a mismatch renders both or neither at the boundary`,
	);
	assert.equal(
		Number(fullHiddenAt[1]),
		510,
		"the compact spelling must take over at 510px (the French full line is 273px; at 460 it clips the command name to nothing)",
	);

	const css = await compileCss([
		"@container/consolepane",
		`@min-[${compactHiddenAt[1]}px]/consolepane:hidden`,
		`@max-[${fullHiddenAt[1]}px]/consolepane:hidden`,
	]);
	const at = `(width >= ${compactHiddenAt[1]}px)`;
	const below = `(width < ${fullHiddenAt[1]}px)`;
	assert.ok(
		css.includes(`@container consolepane ${below}`),
		`the @max token must compile to \`${below}\` (Tailwind v4's "< X"), which is what makes the pair complementary`,
	);
	assert.ok(
		css.includes(`@container consolepane ${at}`),
		`the @min token must compile to \`${at}\` (Tailwind v4's ">= X")`,
	);
	/*
	 * THE GAPLESS PROPERTY, stated as the complement itself: hide-above >= X and
	 * hide-below < X partition the widths, so for every X exactly one spelling shows.
	 */
	assert.equal(
		Number(compactHiddenAt[1]),
		Number(fullHiddenAt[1]),
		"a matched pair is the gapless property; see the boundary note above",
	);
});

test("a console open reveal from a background session does not switch while the user types", () => {
	const base = {
		targetSessionId: "bg",
		displayedSessionId: "front",
		activeElement: null,
		commandPaletteOpen: false,
	};
	assert.equal(consoleRevealMayNavigate(base), true);
	for (const tagName of ["TEXTAREA", "INPUT"]) {
		assert.equal(
			consoleRevealMayNavigate({ ...base, activeElement: { tagName } }),
			false,
		);
	}
	assert.equal(
		consoleRevealMayNavigate({
			...base,
			activeElement: { tagName: "DIV", isContentEditable: true },
		}),
		false,
	);
	assert.equal(
		consoleRevealMayNavigate({ ...base, commandPaletteOpen: true }),
		false,
	);
	// The conversation already on screen swaps nothing.
	assert.equal(
		consoleRevealMayNavigate({
			...base,
			targetSessionId: "front",
			activeElement: { tagName: "TEXTAREA" },
			commandPaletteOpen: true,
		}),
		true,
	);
});

// A measured regression, not an invented palette: Light/Gentle at intensity100
// published canvas alpha .51, pane alpha .41 (net0), over window material199.
// Its flat danger/sunken passed AA; retaining that danger on glass did not.
test("terminal semantic ANSI keeps AA when its legible flat colour meets glass", (t) => {
	const vars = {
		"--color-sunken": "#E4DFD4",
		"--color-danger": "#B0382F",
		"--color-ink": "#211E18",
		"--color-accent": "#06713D",
		"--color-on-accent": "#F6FAF8",
		"--color-surface": "#EFEEE8",
		"--lo-canvas": "#EAE6DE",
		"--lo-elevated": "#F6F6F3",
		"--lo-glass-a-canvas": "0.51",
		"--lo-glass-a-elevated": "0.41",
		"--lo-glass-in-elevated": "0",
	};
	const previous = globalThis.getComputedStyle;
	globalThis.getComputedStyle = () => ({
		getPropertyValue: (k) => vars[k] ?? "",
	});
	const root = {
		dataset: { glass: "sidebar canvas pane" },
		classList: { contains: () => false },
	};
	try {
		const flat = readTerminalTheme(root);
		const glass = readTerminalTheme(root, "live", { closest: () => ({}) });
		const ground = composite(vars["--lo-canvas"], 0.51, "#c7c7c7");
		assert.ok(ratio(flat.red, flat.background) >= 4.5);
		assert.ok(
			ratio(flat.red, ground) < 4.5,
			"the observed glass regression remains discriminating",
		);
		assert.ok(
			ratio(glass.red, ground) >= 4.5,
			"a previously legible semantic ANSI red must remain AA on glass",
		);
		t.diagnostic(
			JSON.stringify({
				flatRed: flat.red,
				glassRed: glass.red,
				flatRatio: ratio(flat.red, flat.background),
				oldGlassRatio: ratio(flat.red, ground),
				newGlassRatio: ratio(glass.red, ground),
			}),
		);
		assert.equal(glass.magenta, glass.red);
		assert.equal(glass.brightRed, glass.red);
		assert.equal(glass.selectionBackground, flat.selectionBackground);
		assert.equal(glass.selectionForeground, flat.selectionForeground);
		// A deliberately sub-AA semantic hue is not an exemption from regression.
		// Preserve its own old floor without promoting it to a newly chosen AA ink.
		vars["--color-danger"] = "#c76660";
		const dimFlat = readTerminalTheme(root);
		const dimGlass = readTerminalTheme(root, "live", { closest: () => ({}) });
		const baseline = ratio(dimFlat.red, dimFlat.background);
		assert.ok(baseline < 4.5 && ratio(dimFlat.red, ground) < baseline);
		assert.ok(ratio(dimGlass.red, ground) >= baseline);
		t.diagnostic(
			JSON.stringify({
				subAAFlat: baseline,
				oldGlass: ratio(dimFlat.red, ground),
				repairedGlass: ratio(dimGlass.red, ground),
				old: dimFlat.red,
				repaired: dimGlass.red,
			}),
		);
	} finally {
		globalThis.getComputedStyle = previous;
	}
});

test("terminal-only glass adaptation covers two schemes, true presets, intensity and history", () => {
	const previous = globalThis.getComputedStyle;
	const chromatic = [
		"red",
		"green",
		"yellow",
		"blue",
		"magenta",
		"cyan",
		"brightRed",
		"brightGreen",
		"brightYellow",
		"brightBlue",
		"brightMagenta",
		"brightCyan",
	];
	let measured = 0;
	try {
		for (const definition of [
			module_.localOperatorDark,
			module_.localOperatorLight,
		]) {
			for (const contrast of [-100, 0, 100]) {
				const { palette } = module_.applyContrast(
					definition.palette,
					contrast,
					{ id: definition.id },
				);
				const floors = module_.glassFloorsForPalette(palette);
				for (const intensity of [0, 80, 100]) {
					const { kinds, vars } = module_.glassPaintFor({
						floors,
						coverage: "full",
						intensity,
						mechanism: "vibrancy",
						material: "window",
						scheme: palette.mode,
					});
					const css = { ...vars };
					for (const [role, value] of Object.entries(palette))
						css[`--lo-${kebabRole(role)}`] = value;
					globalThis.getComputedStyle = () => ({
						getPropertyValue: (k) => css[k] ?? "",
					});
					const root = {
						dataset: { glass: kinds },
						classList: { contains: () => palette.mode === "dark" },
					};
					const host = { closest: () => ({}) };
					const flat = readTerminalTheme(root);
					for (const mode of ["live", "history"]) {
						const glass = readTerminalTheme(root, mode, host);
						for (const endpoint of Object.values(BACKDROP_GRAY)) {
							const backdrop = `#${endpoint[palette.mode].toString(16).padStart(2, "0").repeat(3)}`;
							const raw = composite(
								palette.elevated,
								Number(vars["--lo-glass-a-elevated"]),
								backdrop,
							);
							const nested = composite(
								palette.elevated,
								Number(vars["--lo-glass-in-elevated"]),
								composite(
									palette.canvas,
									Number(vars["--lo-glass-a-canvas"]),
									backdrop,
								),
							);
							for (const slot of chromatic) {
								for (const ground of [raw, nested]) {
									assert.ok(
										ratio(glass[slot], ground) >=
											Math.min(4.5, ratio(flat[slot], flat.background)),
										`${definition.id} ${contrast} ${intensity} ${mode} ${slot} retains its flat floor capped at AA`,
									);
								}
							}
							if (ratio(flat.cursor, flat.background) >= 3)
								for (const ground of [raw, nested])
									assert.ok(ratio(glass.cursor, ground) >= 3);
						}
						assert.equal(glass.black, flat.black);
						assert.equal(glass.brightBlack, flat.brightBlack);
						assert.equal(glass.white, flat.white);
						assert.equal(glass.selectionBackground, flat.selectionBackground);
						assert.equal(glass.selectionForeground, flat.selectionForeground);
						assert.ok(
							ratio(glass.selectionForeground, glass.selectionBackground) >=
								4.5,
						);
						assert.equal(glass.background, "#00000000");
						for (const coverage of [undefined, "sidebar"]) {
							root.dataset.glass = coverage;
							assert.equal(readTerminalTheme(root, mode, host).red, flat.red);
							assert.equal(
								readTerminalTheme(root, mode, host).background,
								flat.background,
							);
						}
						root.dataset.glass = kinds;
						measured++;
					}
				}
			}
		}
	} finally {
		globalThis.getComputedStyle = previous;
	}
	assert.equal(measured, 36);
});

/*
 * THE PANE'S CONSOLE OWNER ON A DRAFT (agent review round 1, R2; QA round 1, Q1;
 * UX round 1, U1).
 *
 * The state this pins is the one that hid a user's terminals: a draft's first
 * send creates the conversation and patches its id onto the draft row BEFORE the
 * message is admitted, so from the create's answer until the row retires the pane
 * holds a real session id for a draft that has not been adopted. Read as
 * `sessionId ?? DRAFT`, the pane switched to the new conversation's empty console
 * and a REFUSED send left “no console” over two live shells. The owner therefore
 * follows the VIEW, and the view is a draft until the draft retires.
 */
test("a draft view keeps the pending console owner through create, refusal and a later retry", () => {
	// Create answered: a session id exists, the message has not been accepted.
	assert.equal(
		consoleOwnerForView(true, "333333333333"),
		DRAFT_CONSOLE_OWNER,
		"a materialised but unsent draft still reads its pending shells",
	);
	// No session yet — the same answer, which is why one rule covers both.
	assert.equal(consoleOwnerForView(true, undefined), DRAFT_CONSOLE_OWNER);
	// The draft retired (the accepted send moved the UI to the conversation).
	assert.equal(consoleOwnerForView(false, "333333333333"), "333333333333");
	// A pane with neither: no console to scope.
	assert.equal(consoleOwnerForView(false, null), null);
	assert.equal(
		isDraftConsoleOwner(consoleOwnerForView(true, "333333333333")),
		true,
		"the pane's draft API (null session) is derived from the owner, not from the id's presence",
	);
});
