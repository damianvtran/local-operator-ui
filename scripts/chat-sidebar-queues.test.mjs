/**
 * The sidebar's QUEUE MODEL (`chat-sidebar-queues.ts`): which of the four queues
 * - Needs you, Pinned, Running, History - a conversation belongs to, and in what
 * order each queue draws, under every Group by the View options menu offers.
 *
 * WHAT IS PINNED HERE. The model is a COMPOSITION of rules that already exist
 * (`pageOrder`, `partitionNeedsYou`, `pinnedRows`/`orderPinnedRows`, `isRunningRow`,
 * `groupRows`, `groupChatsByTag`, `sectionRows`), so these cases do not re-derive
 * those rules; they pin the three things only the composition can get wrong:
 *
 *   - the queues are DISJOINT and together hold every row exactly once;
 *   - regrouping never scrambles: two rows that share a group keep the order the
 *     One-list view gives them, and Needs you / Running read the same under every
 *     Group by;
 *   - under Group by Tag / Agent the Pinned queue is split into the SAME groups
 *     History uses (the user's tag-registry order, the residual group last),
 *     keeping the manual pin order inside each group.
 *
 * The model is pure, so it is bundled and called directly (the recipe of
 * `chat-sidebar-view.test.mjs`); nothing here renders.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

// `sectionRows` cuts Today / Yesterday / This week at LOCAL midnights; UTC makes the
// fixture's instants mean the same buckets on every machine.
process.env.TZ = "UTC";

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

const ROOT = process.cwd();
const bundle = await build({
	stdin: {
		contents: [
			'export { buildQueueModel } from "./src/renderer/src/features/chat/chat-sidebar-queues";',
			'export { pageOrder } from "./src/renderer/src/features/chat/chat-sidebar-view";',
		].join("\n"),
		resolveDir: ROOT,
		loader: "ts",
	},
	alias: {
		"@features": `${ROOT}/src/renderer/src/features`,
		"@shared": `${ROOT}/src/renderer/src/shared`,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const { buildQueueModel, pageOrder } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/* --------------------------------------------------------------- the fixture */

const NOW = Date.UTC(2026, 11, 18, 17, 0, 0);
const MIN = 60;
const HOUR = 3600;
const DAY = 24 * HOUR;
const ago = (seconds) => NOW / 1000 - seconds;
const MODES = ["section", "tag", "agent", "flat"];
const BASIS = "active";

/** The user's tag registry, deliberately NOT in id or alphabetical order. */
const TAGS = [
	{ id: "t-ship", name: "Ship", order: 1, conversations: 0 },
	{ id: "t-fix", name: "Fix", order: 0, conversations: 0 },
	{ id: "t-idea", name: "Idea", order: 2, conversations: 0 },
];
const tagOf = (id) => ({
	tags: [{ id, name: TAGS.find((tag) => tag.id === id).name }],
	primary: id,
});
const APPROVAL = { code: "approval", label: "Approval needed" };
const BUSY = { code: "busy", label: "Working" };

/**
 * `agent`/`tag` are written inline; `at` is the activity clock (seconds ago).
 * Ids are readable on purpose: a failure message names the row.
 */
const row = (id, over = {}) => ({
	session_id: id,
	title: id,
	updated_at: ago(over.at ?? HOUR),
	created_at: ago((over.at ?? HOUR) + DAY),
	...over,
});

const fixture = () => [
	// needs you: a gate, a queued ask, and a pinned row that is also gated.
	row("gate", { status: APPROVAL, at: 5 * MIN, binding: { agent: "alpha" } }),
	row("ask", { asks_open: 1, at: 50 * MIN, binding: { agent: "beta" } }),
	row("pin-gate", {
		pinned: true,
		status: APPROVAL,
		at: 20 * MIN,
		...tagOf("t-fix"),
		binding: { agent: "alpha" },
	}),
	// running: one pinned (stays Pinned), two not.
	row("pin-run", {
		pinned: true,
		status: BUSY,
		at: 2 * MIN,
		created_at: ago(3 * HOUR),
		...tagOf("t-ship"),
		binding: { agent: "beta" },
	}),
	row("run-a", {
		status: BUSY,
		at: 1 * MIN,
		created_at: ago(4 * HOUR),
		binding: { agent: "alpha" },
	}),
	row("run-b", {
		status: BUSY,
		at: 3 * MIN,
		created_at: ago(2 * HOUR),
		...tagOf("t-fix"),
		binding: { agent: "gamma" },
	}),
	// pinned, spread over tags, agents and untagged.
	row("pin-1", {
		pinned: true,
		at: 2 * HOUR,
		...tagOf("t-idea"),
		binding: { agent: "alpha" },
	}),
	row("pin-2", {
		pinned: true,
		at: 3 * HOUR,
		...tagOf("t-fix"),
		binding: { agent: "beta" },
	}),
	row("pin-3", { pinned: true, at: 4 * HOUR }),
	row("pin-4", {
		pinned: true,
		at: 5 * HOUR,
		...tagOf("t-fix"),
		binding: { agent: "alpha" },
	}),
	// history: today, yesterday, this week, older; tagged and not.
	row("h-today-1", {
		at: 30 * MIN,
		...tagOf("t-ship"),
		binding: { agent: "alpha" },
	}),
	row("h-today-2", {
		at: 90 * MIN,
		...tagOf("t-fix"),
		binding: { agent: "beta" },
	}),
	row("h-today-3", { at: 100 * MIN }),
	row("h-yesterday", {
		at: 30 * HOUR,
		...tagOf("t-idea"),
		binding: { agent: "gamma" },
	}),
	row("h-week", { at: 4 * DAY, ...tagOf("t-ship"), binding: { team: "ops" } }),
	row("h-older-1", {
		at: 40 * DAY,
		...tagOf("t-fix"),
		binding: { agent: "alpha" },
	}),
	row("h-older-2", { at: 50 * DAY }),
];

/** Manual pin order, deliberately unlike the recency order and covering most pins. */
const PINS = ["pin-4", "pin-run", "pin-1", "pin-3", "stale-id"];

const model = (rows, groupBy, over = {}) =>
	buildQueueModel(rows, {
		groupBy,
		basis: BASIS,
		pins: PINS,
		tagGroups: TAGS,
		now: NOW,
		...over,
	});
const ids = (rows) => rows.map((entry) => entry.session_id);
const historyRows = (m) => m.history.flatMap((group) => group.rows);
const pinnedIds = (m) => ids(m.pinned.rows);
const all = (m) => [
	...ids(m.needsYou),
	...pinnedIds(m),
	...ids(m.running),
	...ids(historyRows(m)),
];

/* --------------------------------------------------------------------- tests */

test("the queues are disjoint and together hold every row exactly once, under every Group by", () => {
	const rows = fixture();
	for (const mode of MODES) {
		const placed = all(model(rows, mode));
		assert.equal(
			new Set(placed).size,
			placed.length,
			`${mode}: a row is in two queues`,
		);
		assert.deepEqual(
			[...placed].sort(),
			ids(rows).sort(),
			`${mode}: a row is lost`,
		);
	}
});

test("a pinned running row is Pinned, a pinned gated row is Needs you, and only the unpinned running rows are Running", () => {
	for (const mode of MODES) {
		const m = model(fixture(), mode);
		assert.deepEqual(
			[...ids(m.needsYou)].sort(),
			["ask", "gate", "pin-gate"],
			mode,
		);
		assert.ok(
			pinnedIds(m).includes("pin-run"),
			`${mode}: pinned+running left Pinned`,
		);
		assert.deepEqual([...ids(m.running)].sort(), ["run-a", "run-b"], mode);
	}
});

test("History holds no queue row: pins, gated and running rows are all absent from it", () => {
	for (const mode of MODES) {
		const m = model(fixture(), mode);
		const history = new Set(ids(historyRows(m)));
		for (const queued of [
			...ids(m.needsYou),
			...pinnedIds(m),
			...ids(m.running),
		]) {
			assert.ok(!history.has(queued), `${mode}: ${queued} is in History`);
		}
		assert.deepEqual(
			[...history].sort(),
			[
				"h-older-1",
				"h-older-2",
				"h-today-1",
				"h-today-2",
				"h-today-3",
				"h-week",
				"h-yesterday",
			],
			mode,
		);
	}
});

test("Pinned is flat under Group by Time and One list, in the manual pin order", () => {
	for (const mode of ["section", "flat"]) {
		const m = model(fixture(), mode);
		assert.equal(m.pinned.groups, null, mode);
		// `stale-id` names no row and is dropped; `pin-2` has no stored rank and
		// follows the ranked ones in catalogue order.
		assert.deepEqual(
			pinnedIds(m),
			["pin-4", "pin-run", "pin-1", "pin-3", "pin-2"],
			mode,
		);
	}
});

test("without a stored pin order Pinned follows the catalogue arrangement", () => {
	const m = model(fixture(), "flat", { pins: [] });
	const arranged = ids(pageOrder(fixture(), "recent", BASIS, false, true));
	assert.deepEqual(
		pinnedIds(m),
		arranged.filter((id) => pinnedIds(m).includes(id)),
	);
});

test("under Group by Tag, Pinned splits into the user's tag order with Untagged last, keeping pin order inside each group", () => {
	const m = model(fixture(), "tag");
	assert.ok(m.pinned.groups, "tag mode draws Pinned in groups");
	// Registry order is Fix (0), Ship (1), Idea (2): not the order the ids sort in.
	assert.deepEqual(
		m.pinned.groups.map((group) => group.key),
		["t-fix", "t-ship", "t-idea", "untagged"],
	);
	assert.deepEqual(
		m.pinned.groups.map((group) => ids(group.rows)),
		[["pin-4", "pin-2"], ["pin-run"], ["pin-1"], ["pin-3"]],
	);
	// The flat view of the same queue is the groups concatenated, nothing dropped.
	assert.deepEqual(
		pinnedIds(m).sort(),
		m.pinned.groups.flatMap((group) => ids(group.rows)).sort(),
	);
	// History uses the same group keys in the same relative order.
	assert.deepEqual(
		m.history.map((group) => group.key),
		["t-fix", "t-ship", "t-idea", "untagged"],
	);
});

test("under Group by Tag a group only Pinned occupies is still drawn, and an empty one is not", () => {
	const rows = fixture().filter((entry) => entry.session_id !== "h-yesterday");
	const m = model(rows, "tag");
	// t-idea now holds only `pin-1`: it exists in Pinned and has no History rows.
	assert.ok(m.pinned.groups.some((group) => group.key === "t-idea"));
	assert.ok(!m.history.some((group) => group.key === "t-idea"));
	for (const group of [...m.pinned.groups, ...m.history]) {
		assert.ok(group.rows.length > 0, `${group.key} is empty`);
	}
});

test("under Group by Agent, Pinned splits into the History groups with the residual last, keeping pin order inside each", () => {
	const m = model(fixture(), "agent");
	assert.ok(m.pinned.groups);
	const keys = m.pinned.groups.map((group) => group.key);
	assert.equal(keys.at(-1), "ungrouped");
	assert.deepEqual(
		m.pinned.groups.map((group) => ids(group.rows)),
		keys.map(
			(key) =>
				({
					alpha: ["pin-4", "pin-1"],
					beta: ["pin-run", "pin-2"],
					ungrouped: ["pin-3"],
				})[key],
		),
	);
	// The two queues name the groups they share in one order.
	const shared = m.history
		.map((group) => group.key)
		.filter((key) => keys.includes(key));
	assert.deepEqual(
		shared,
		keys.filter((key) => shared.includes(key)),
	);
	assert.equal(m.history.at(-1).key, "ungrouped");
});

test("Group by Time draws History in Today, Yesterday, This week, Older, each in recency order", () => {
	const m = model(fixture(), "section");
	assert.deepEqual(
		m.history.map((group) => [group.key, ids(group.rows)]),
		[
			["today", ["h-today-1", "h-today-2", "h-today-3"]],
			["yesterday", ["h-yesterday"]],
			["week", ["h-week"]],
			["older", ["h-older-1", "h-older-2"]],
		],
	);
});

test("Group by One list is a single History group in recency order", () => {
	const m = model(fixture(), "flat");
	assert.equal(m.history.length, 1);
	assert.deepEqual(ids(m.history[0].rows), [
		"h-today-1",
		"h-today-2",
		"h-today-3",
		"h-yesterday",
		"h-week",
		"h-older-1",
		"h-older-2",
	]);
});

test("regrouping does not scramble: rows that share a group keep their One-list order, and Needs you and Running read the same under every Group by", () => {
	const rows = fixture();
	const flat = model(rows, "flat");
	const oneList = ids(historyRows(flat));
	for (const mode of MODES) {
		const m = model(rows, mode);
		assert.deepEqual(
			ids(m.needsYou),
			ids(flat.needsYou),
			`${mode}: Needs you moved`,
		);
		assert.deepEqual(
			ids(m.running),
			ids(flat.running),
			`${mode}: Running moved`,
		);
		for (const group of m.history) {
			const inGroup = ids(group.rows);
			assert.deepEqual(
				inGroup,
				oneList.filter((id) => inGroup.includes(id)),
				`${mode}/${group.key}: History order differs from the One list`,
			);
		}
	}
});

test("History's One-list order is the shared recency key, not a second sort", () => {
	const rows = fixture();
	const arranged = ids(pageOrder(rows, "recent", BASIS, false, true));
	const m = model(rows, "flat");
	assert.deepEqual(
		ids(m.history[0].rows),
		arranged.filter((id) => ids(m.history[0].rows).includes(id)),
	);
	// Needs you rows lead the arrangement the model reads, and lead the queue.
	assert.deepEqual(ids(m.needsYou), arranged.slice(0, 3));
	assert.deepEqual(ids(m.needsYou), ["gate", "pin-gate", "ask"]);
});

test("Running does not reorder when a running chat streams, and moves only on a new user message", () => {
	const rows = fixture();
	const before = ids(model(rows, "flat").running);
	// A response landing bumps the transcript's activity clock.
	const streamed = rows.map((entry) =>
		entry.session_id === "run-a" ? { ...entry, updated_at: ago(1) } : entry,
	);
	assert.deepEqual(ids(model(streamed, "flat").running), before);
	// The reader sending a message is the one event that moves it.
	const sent = rows.map((entry) =>
		entry.session_id === "run-a" ? { ...entry, last_user_at: ago(1) } : entry,
	);
	const after = ids(model(sent, "flat").running);
	assert.equal(after[0], "run-a");
	assert.notDeepEqual(after, before);
});

test("an input with nothing queued is History only, and an empty input is an empty model", () => {
	const quiet = fixture().filter((entry) => entry.session_id.startsWith("h-"));
	const m = model(quiet, "tag");
	assert.deepEqual(ids(m.needsYou), []);
	assert.deepEqual(pinnedIds(m), []);
	assert.deepEqual(ids(m.running), []);
	assert.ok(m.history.length > 0);
	const empty = model([], "tag");
	assert.deepEqual(all(empty), []);
	assert.deepEqual(empty.history, []);
});

test("Group by Tag with no registry yet draws one Untagged group rather than dropping rows", () => {
	const m = model(fixture(), "tag", { tagGroups: [] });
	assert.deepEqual([...all(m)].sort(), ids(fixture()).sort());
	assert.deepEqual(
		m.history.map((group) => group.key),
		["untagged"],
	);
	// The empty-registry label is the one `groupChatsByTag` gives the same bucket.
	const withRegistry = model(fixture(), "tag").history.find(
		(group) => group.key === "untagged",
	);
	assert.ok(withRegistry, "the fixture has untagged rows");
	assert.equal(m.history[0].label, withRegistry.label);
});

test("the model reads its input and changes none of it", () => {
	const rows = fixture();
	const snapshot = JSON.stringify(rows);
	const order = ids(rows);
	for (const mode of MODES) model(rows, mode);
	assert.equal(JSON.stringify(rows), snapshot);
	assert.deepEqual(ids(rows), order);
});

test("pinsEnabled false draws no Pinned queue: pinned rows fall to their ordinary queue, none lost", () => {
	const rows = fixture();
	for (const mode of MODES) {
		const on = model(rows, mode);
		const off = model(rows, mode, { pinsEnabled: false });
		assert.ok(pinnedIds(on).length > 0, "the fixture must carry pins");
		assert.deepEqual(off.pinned.rows, []);
		assert.deepEqual([...all(off)].sort(), ids(rows).sort(), mode);
		// A pinned row that needs the reader stays in Needs you either way.
		assert.deepEqual(ids(off.needsYou), ids(on.needsYou), mode);
		// Pinned-but-running rows now count as Running, the rest as History.
		for (const id of pinnedIds(on)) {
			if (ids(on.needsYou).includes(id)) continue;
			assert.ok(
				ids(off.running).includes(id) || ids(historyRows(off)).includes(id),
				`${mode}: ${id} vanished`,
			);
		}
	}
	// Under Group by Tag the split Pinned groups are empty too.
	assert.deepEqual(
		model(rows, "tag", { pinsEnabled: false }).pinned.groups,
		[],
	);
});

test("needsYouEnabled false draws no Needs you queue: those rows fall to Pinned / Running / History, none lost", () => {
	const rows = fixture();
	for (const mode of MODES) {
		const on = model(rows, mode);
		const off = model(rows, mode, { needsYouEnabled: false });
		assert.ok(on.needsYou.length > 0, "the fixture must carry gated rows");
		assert.deepEqual(off.needsYou, []);
		assert.deepEqual([...all(off)].sort(), ids(rows).sort(), mode);
		for (const id of ids(on.needsYou)) {
			assert.ok(
				[
					...pinnedIds(off),
					...ids(off.running),
					...ids(historyRows(off)),
				].includes(id),
				`${mode}: ${id} vanished`,
			);
		}
	}
});

test("both flags default to true: omitting them equals passing true", () => {
	const rows = fixture();
	for (const mode of MODES) {
		assert.deepEqual(
			model(rows, mode),
			model(rows, mode, { pinsEnabled: true, needsYouEnabled: true }),
		);
	}
});

test("negative control: dropping the pin from a pinned row moves it from Pinned into History", () => {
	const rows = fixture().map((entry) =>
		entry.session_id === "pin-3" ? { ...entry, pinned: false } : entry,
	);
	const m = model(rows, "flat");
	assert.ok(!pinnedIds(m).includes("pin-3"));
	assert.ok(ids(historyRows(m)).includes("pin-3"));
});
