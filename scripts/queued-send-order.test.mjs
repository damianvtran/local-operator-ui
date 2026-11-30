import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * A SEND MADE WHILE THE OWNER WAS BUSY renders in DELIVERY order, at its
 * delivery time, once the owner has recorded it.
 *
 * THE REPORT (operator, 2026-11-30, session `727c04e9a051`): "Now give me a
 * status report…" was pressed at 14:48 while the session was busy, spooled by
 * the backend (`_queue_or_refuse`), and recorded by the owner at 14:51:28
 * (journal line 11500, id = the request id, no `input_mode`). The transcript is
 * correctly ordered, but the pane painted the row BELOW the user's later
 * message "Can you tell me why this was not in Prague?…" (15:00:52, line
 * 11547), labelled with the PRESS time (9:48 AM EST) rather than the delivery.
 *
 * WHY: the press mints a provisional echo (`appendPendingUser`) that holds the
 * tail block until a merge CARRIES its own durable row. For a spooled send the
 * owner states that row minutes later, under rows the pane already holds, and
 * no read the pane otherwise makes is guaranteed to reach it — so a tail read
 * placed the later rows (the 15:00:52 message among them) above the still-held
 * echo, which kept its press-time stamp.
 *
 * THE FIX THESE PIN: `unsettledEchoIds` names the request ids whose row is still
 * the pane's own echo (held, or discharged by `releasedEchoes` but still
 * press-stamped) and the pane asks
 * the owner about each one directly (`sessions.history` anchored with
 * `aroundId`) at every round ending; the anchored page carries the owner's
 * record and `applyHistoryPage` ends the hold by carriage — the row takes the
 * owner's slot AND the owner's instant. Invariant: a user row's order and
 * timestamp come from the owner's record for that request id; the local echo
 * lives only until that record is observed.
 *
 * The instants are the session's own journal stamps; the rows are synthetic
 * stand-ins with those stamps (no operator text is copied here).
 */

const SETTLE_CALL_RE =
	/if \(view\.turnsCompleted === 0\) return;\s*void settleHeldEchoes\(\);\s*\}, \[view\.turnsCompleted, settleHeldEchoes\]\);/;
const AROUND_READ_RE =
	/const held = unsettledEchoIds\(viewRef\.current\.transcript\)[\s\S]{0,1200}?op: "sessions\.history",[\s\S]{0,200}?aroundId,/;
const NAMES_ID_RE =
	/if \(!page\.entries\.some\(\(entry\) => entry\.id === aroundId\)\) continue;/;

const bundle = await build({
	stdin: {
		contents:
			'export { EMPTY_TRANSCRIPT, applyEvent, applyHistoryPage, appendPendingUser, unsettledEchoIds } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@shared/i18n": "./src/i18n",
	},
	write: false,
});
const reducer = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	EMPTY_TRANSCRIPT,
	applyEvent,
	applyHistoryPage,
	appendPendingUser,
	unsettledEchoIds,
} = reducer;

/** 2026-11-30 at the given UTC wall time, in milliseconds. */
const at = (h, m, s, ms = 0) => Date.UTC(2026, 10, 30, h, m, s, ms);

const SEND_ID = "e8ec1a08-af12-4b8a-b0fd-91fbce9478ea";
const LATER_ID = "a1b2c3d4-0000-4000-8000-000000001500";
const PRESS = at(14, 48, 0);
const DELIVERED = at(14, 51, 28, 473);

const userEntry = (id, ms, text) => ({
	id,
	ts: ms / 1000,
	type: "message",
	payload: {
		kind: "message",
		role: "user",
		content: [{ type: "text", text }],
	},
});
const assistantEntry = (id, ms, text) => ({
	id,
	ts: ms / 1000,
	type: "message",
	payload: {
		kind: "message",
		role: "assistant",
		content: [{ type: "text", text }],
	},
});
const pageOf = (entries, extra = {}) => ({
	entries,
	has_more: true,
	cursor_missing: false,
	...extra,
});

/** The pane before the press: the exchange that ended at 14:41:12. */
const PRE_SEND = [
	userEntry("u-1440", at(14, 40, 0), "an earlier question"),
	assistantEntry("a-1441", at(14, 41, 12), "the earlier answer"),
];
/** The owner's journal from the send onward, as the owner recorded it. */
const SEND_ROW = userEntry(SEND_ID, DELIVERED, "status report, please");
const REPLY = assistantEntry("a-1452", at(14, 52, 24), "the status report");
const NEXT_TURN = [
	userEntry("u-1459", at(14, 59, 17), "a reply-to"),
	assistantEntry("a-1500", at(15, 0, 9), "its answer"),
	userEntry(LATER_ID, at(15, 0, 52), "why was this not in Prague?"),
];

/**
 * The reported state: the pre-send page, the press while busy, and then a
 * TAIL read that places the later rows without reaching the spooled send's
 * own row (the reply turn's rows lie between them).
 */
const reported = () => {
	let state = applyHistoryPage(EMPTY_TRANSCRIPT, pageOf(PRE_SEND));
	state = appendPendingUser(state, SEND_ID, "status report, please", [], PRESS);
	state = applyHistoryPage(state, pageOf([REPLY, ...NEXT_TURN]), {
		keepPaging: true,
	});
	return state;
};

/** The page an `aroundId` read for the send answers with. */
const anchoredPage = () =>
	pageOf([...PRE_SEND.slice(1), SEND_ROW, REPLY, NEXT_TURN[0]], {
		has_newer: true,
	});

const users = (state) =>
	state.records.filter((r) => r.kind === "user").map((r) => r.id);

test("the reported state: the held echo sits under the later message with its press-time stamp", () => {
	const state = reported();
	const echo = state.records.find((r) => r.id === SEND_ID);
	assert.equal(echo.provisional, true, "the send is still held");
	assert.equal(echo.ts, PRESS, "and labelled with the press, not delivery");
	assert.deepEqual(
		users(state),
		["u-1440", "u-1459", LATER_ID, SEND_ID],
		"the defect's order: the 14:51 send renders after the 15:00 message",
	);
});

test("unsettledEchoIds names exactly the sends whose row is still the pane's echo", () => {
	assert.deepEqual(unsettledEchoIds(reported()), [SEND_ID]);
	assert.deepEqual(
		unsettledEchoIds(applyHistoryPage(EMPTY_TRANSCRIPT, pageOf(PRE_SEND))),
		[],
		"a pane with no held send asks the owner nothing",
	);
});

test("the owner's record, read by id, puts the send in delivery order with the delivery time", () => {
	let state = reported();
	// What the pane's round-ending settle does: one anchored read per held id.
	for (const id of unsettledEchoIds(state)) {
		assert.equal(id, SEND_ID);
		state = applyHistoryPage(state, anchoredPage(), { keepPaging: true });
	}
	const send = state.records.find((r) => r.id === SEND_ID);
	assert.equal(send.ts, DELIVERED, "the label is the owner's 14:51:28");
	assert.equal(send.provisional, undefined, "the hold ended by carriage");
	assert.equal(send.local, undefined, "and the record is the owner's");
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u-1440", "a-1441", SEND_ID, "a-1452", "u-1459", "a-1500", LATER_ID],
		"pre-send, the status report, its reply, then the later turn",
	);
	assert.deepEqual(unsettledEchoIds(state), [], "nothing is left to ask about");
});

test("the same holds when the reply turn streamed live under the echo", () => {
	let state = applyHistoryPage(EMPTY_TRANSCRIPT, pageOf(PRE_SEND));
	state = appendPendingUser(state, SEND_ID, "status report, please", [], PRESS);
	// The reply streams in while the send is still held: admitted after it.
	state = applyEvent(
		state,
		{
			type: "message_start",
			message: { role: "assistant", content: [], id: REPLY.id },
		},
		at(14, 52, 24),
	);
	state = applyEvent(
		state,
		{
			type: "message_end",
			message: { ...REPLY.payload, id: REPLY.id },
		},
		at(14, 52, 24),
	);
	state = applyHistoryPage(state, pageOf(NEXT_TURN), { keepPaging: true });
	// That page DISCHARGES the hold (`releasedEchoes`): the order is right, but
	// the row still carries the press time, and only the owner's record fixes it.
	const discharged = state.records.find((r) => r.id === SEND_ID);
	assert.equal(discharged.provisional, undefined, "released from the block");
	assert.equal(discharged.ts, PRESS, "yet still labelled with the press");
	assert.deepEqual(
		unsettledEchoIds(state),
		[SEND_ID],
		"so it is still asked about",
	);
	for (const _id of unsettledEchoIds(state))
		state = applyHistoryPage(state, anchoredPage(), { keepPaging: true });
	assert.deepEqual(users(state), ["u-1440", SEND_ID, "u-1459", LATER_ID]);
	assert.equal(state.records.find((r) => r.id === SEND_ID).ts, DELIVERED);
});

test("an anchored read made while the send still waits changes nothing", () => {
	const before = reported();
	// The owner has not recorded it yet: the anchor is missing, no entries.
	const after = applyHistoryPage(
		before,
		{ entries: [], has_more: false, cursor_missing: true },
		{ keepPaging: true },
	);
	assert.deepEqual(users(after), users(before));
	assert.equal(after.records.find((r) => r.id === SEND_ID).provisional, true);
	assert.deepEqual(
		unsettledEchoIds(after),
		[SEND_ID],
		"the next ending asks again",
	);
});

test("the pane asks the owner about each held id at every round ending (source pin)", () => {
	const hook = readFileSync(
		new URL(
			"../src/renderer/src/shared/hooks/use-canonical-session.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(hook, SETTLE_CALL_RE, "the settle runs on each round ending");
	assert.match(hook, AROUND_READ_RE, "it reads a page anchored on the id");
	assert.match(
		hook,
		NAMES_ID_RE,
		"and merges only a page that names the id it asked about",
	);
});
