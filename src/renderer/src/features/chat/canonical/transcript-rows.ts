/**
 * The transcript's vertical rhythm: which records become rows, and how much
 * air sits above each one.
 *
 * Split out of `canonical-transcript.tsx` for the same reason `tool-row-model`
 * is split out of `tool-row.tsx` — these are pure rules with a right answer, so
 * they are asserted directly (`scripts/tool-row.test.mjs`) rather than eyeballed
 * in a frame. The frames prove the pitch is uniform TODAY; these rules are what
 * keep it uniform.
 */

import { displayName } from "../components/trace/tool-row-model";
import type { TranscriptRecord } from "./transcript-reducer";
import {
	cyclesOf,
	electAnswer,
	isQuietTurnCall,
	isQuietTurnClose,
	isTerminalMarker,
} from "./turn-segments";

/**
 * A notice's body split into the line its row paints and the rest of it, if any.
 *
 * The two are returned together because the row and its disclosure must
 * PARTITION the text. `rest` is null exactly when the opening line is the whole
 * notice, and that is the case the row paints as a static line rather than as a
 * trigger that discloses a byte-identical copy of itself (round 2's
 * D7/Q5/R11/U14: a 404-character single-line notice painted all of itself and
 * then repeated it behind the chevron, so the affordance promised material it
 * did not add).
 *
 * It lives here rather than in the view for the reason this module exists: it is
 * a rule with a right answer, asserted directly (`scripts/tool-row.test.mjs`)
 * instead of eyeballed in a frame.
 */
export const splitFirstLine = (
	text: string,
): { headline: string; rest: string | null } => {
	const lines = text.split("\n");
	const at = lines.findIndex((line) => line.trim().length > 0);
	if (at < 0) return { headline: text.trim(), rest: null };
	const rest = lines
		.slice(at + 1)
		.join("\n")
		.trim();
	return { headline: lines[at].trim(), rest: rest || null };
};

export type Row = {
	record: TranscriptRecord;
	/** Inside the measured user row, never an extra message or jump target. */
	forkPoint?: boolean;
	/** Vertical tier before this row. */
	gap: "turn" | "item" | "trace" | "first";
	/**
	 * Is this row the answer its turn was working towards? See
	 * `closingAnswerIds` for what qualifies and why the caption is gated on it
	 * rather than on `!record.streaming` alone.
	 */
	closesTurn: boolean;
	/**
	 * Whether this assistant row is prominent prose within its turn (either the
	 * turn's latest visible agent prose or prose directly introducing an Ask
	 * decision point; see `prominentProseIds`). Optional so hand-built test and
	 * story row literals remain valid.
	 */
	prominentProse?: boolean;
};

/**
 * Whether an assistant record carries actual visible prose (or an inline UI
 * widget) that the reader can see.
 *
 * Distinct from `paintsSomething`: an empty tool-only assistant record or a
 * whitespace-only streaming delta (`"\n"`, `"   "`) paints nothing readable yet
 * and must never prematurely supersede and dim the earlier paragraph the reader
 * is still looking at.
 */
export function hasVisibleProse(record: TranscriptRecord): boolean {
	if (record.kind !== "assistant") return false;
	return Boolean(record.text.trim() || record.inlineUi);
}

const isAskMarker = (record: TranscriptRecord): boolean =>
	(record.kind === "tool" && record.toolName === "ask") ||
	record.kind === "ask_response" ||
	record.kind === "ask_timeout" ||
	(record.kind === "user" && Boolean(record.askReply));

function collectProminentProseIds(
	records: readonly TranscriptRecord[],
	spans: readonly TurnSpan[],
): Set<string> {
	const prominent = new Set<string>();
	for (const span of spans) {
		let lastProseId: string | null = null;
		for (let i = span.openingIndex; i <= span.endIndex; i += 1) {
			const record = records[i];
			if (hasVisibleProse(record)) {
				lastProseId = record.id;
			}
			if (isAskMarker(record) && lastProseId !== null) {
				prominent.add(lastProseId);
			}
		}
		if (lastProseId !== null) {
			prominent.add(lastProseId);
		}
	}
	return prominent;
}

/**
 * Assistant records within each turn span that must keep full reading contrast
 * (`text-ink`) instead of stepping down as superseded commentary:
 *
 * - the turn's latest visible agent prose (staying bright across trailing tool
 *   calls, activity bars, `TodoProgress`, `collapsed_segment`, steers, or an
 *   interrupted turn without a closing answer, stepping down only once newer
 *   visible agent prose arrives);
 * - any agent prose directly introducing an Ask / user decision point (`tool`
 *   with `toolName === "ask"`, `ask_response`, `ask_timeout`, or a promoted
 *   `user` row with `askReply`), even after the user answers and later prose
 *   lands in the same turn.
 *
 * Uses `walkTurns` so turn boundaries agree structurally with `closingAnswerIds`
 * and `runsOf`.
 */
export function prominentProseIds(
	records: TranscriptRecord[],
): ReadonlySet<string> {
	return collectProminentProseIds(
		records,
		walkTurns(records, (record) => record),
	);
}

/**
 * The one row per turn that carries the answer caption.
 *
 * The caption used to be gated on `!record.streaming` alone, which is a fact
 * about a RECORD and not about a turn — so a turn that narrates between calls
 * ("Checking the ledger first.", a call, "Four were late.", a call, "Writing
 * the summary.") painted one clock per paragraph, four identical stamps in a
 * single turn, the worst shape being two clocks 56px apart with one sentence
 * between them (round 1's D1/Q-2, measured on the frames). The operator's
 * wording is narrower than that and is the rule here: "just the final
 * responses, not the in-progress tool intent/response".
 *
 * So the caption belongs to the row the reader is being HANDED, and there are
 * two conditions for it, both about the turn rather than the record:
 *
 * 1. the row is the turn's LAST row that paints anything the turn itself did — a
 *    turn that ends on a ledger row has not handed the reader its answer yet, and
 *    a turn ending on prose that is still streaming has not either, so neither is
 *    captioned. A STATEMENT row at the end is not the turn's work at all, so the
 *    answer before it still closes the turn and keeps its caption
 *    (`isStatementRow`, design round 2's D2-1);
 * 2. that row is a settled assistant record with text in it, which is
 *    `paintsSomething` plus the liveness bit — an unfinished answer closes a turn
 *    without being an answer.
 *
 * A turn is the records between two user records. The user turn itself is never
 * a candidate: its bubble carries the caption on the other rail.
 *
 * It lives here rather than in the view for the reason this module exists — it
 * is a rule with a right answer, asserted directly
 * (`scripts/turn-timestamp.test.mjs`) instead of eyeballed in a frame.
 */
export function closingAnswerIds(
	records: TranscriptRecord[],
): ReadonlySet<string> {
	const closing = new Set<string>();
	for (const span of walkTurns(records, (record) => record)) {
		if (span.closingAnswerId !== null) closing.add(span.closingAnswerId);
	}
	return closing;
}

/**
 * One turn's span over an item list, in THAT list's own indices.
 *
 * The unit `closingAnswerIds` has always used, expressed once so the caption
 * rule, the foot line and the turn collapse cannot disagree about what a turn
 * is. A turn opens at a user row and runs until the next user row, EXCEPT that
 * a user row which arrives while the turn is still open is a STEER and belongs
 * to the open turn (see `runsOf` for the rule and its reason).
 */
type TurnSpan = {
	openingIndex: number;
	endIndex: number;
	/** The opening user item's index, or null for a run whose head is cut off. */
	openingUserIndex: number | null;
	/**
	 * Why the run ended, for diagnostics and tests: `answer`/`quiet`/`marker`
	 * name the closure the NEXT user row saw (`quiet` is a settled `no_reply`
	 * close, which ends the turn without handing anything over), `end` is the
	 * list running out.
	 */
	boundary: "answer" | "quiet" | "marker" | "end";
	/** The settled assistant that closes this run, when its tail is one. */
	closingAnswerId: string | null;
	/**
	 * The run's LAST settled quiet close (`no_reply`), when it has one: the
	 * closure anchor that is not an answer - the collapsible gate carries it
	 * (`turn-collapse-model.ts`) while `closingAnswerId` stays null, so no
	 * caption, stamp or foot claims a message the reader was never handed.
	 */
	quietCloseId: string | null;
};

/**
 * The partition itself, shared by `closingAnswerIds` and `runsOf`.
 *
 * A user item opens a new run iff the open run is CLOSED, and the closure test
 * has THREE arms, all stated from the record list alone: the last
 * paint-non-statement record is a settled assistant (the run handed its answer
 * over); a TERMINAL marker has been seen since the run opened (`isTerminalMarker`
 * — the shared boundary vocabulary, NOT a local copy of it); or nothing has run
 * yet. Otherwise the user item is a steer and stays inside the run — steering is
 * NOT marked on the durable wire (the harness persists a steer as an ordinary user
 * message and the live `SteeringDeliveredEvent` is consumed by the stream, not
 * the transcript), so the partition can only be structural, and these facts are
 * the ones the record list actually states.
 *
 * WHY THE BOUNDARY VOCABULARY AND NOT A LOCAL COPY (the operator's own report,
 * 2026-09-30). This test used to read `isCompletionMarker` — `notice &&
 * complete === true` — while the pin list, the classifier and the rows' own paint
 * all read `boundaryKindOf`. The two agreed by copy, and they diverged at the
 * error-level `custom` a `session_incident` is: a terminal marker the rest of the
 * transcript honours, and one this test ignored. So `[session_incident][user]`
 * left `closed()` false, the reader's own FIRST message was absorbed as a steer,
 * and the bar over it was labelled "Steered" while the message sat inside the
 * hidden span. That is the last surviving copy of the four-way list the segments
 * module says it ended, and this is that copy fixed.
 *
 * WHY "NOTHING HAS RUN YET", which the vocabulary arm alone cannot cover. A
 * conversation can OPEN with a visible harness notice, such as `session_mcp_recovery`,
 * that is neither a `user` row nor a boundary (an info-level `custom` is not terminal). The first of them opened
 * the run with `openingUserIndex: null`, so EVERY fresh conversation's first user
 * message steered into a head-cut run that held nothing. A steer is a message to
 * an agent that is WORKING; a run that opens off a non-user row and holds no work
 * of its own — no tool row, no assistant row — is not a turn in flight, it is an
 * empty preamble, so a following user message OPENS its own run. The test needs
 * both halves: it fires only while the run opens off a non-user row AND nothing
 * in it has painted work, so a `[user][user]` pair keeps today's steer semantics
 * (a turn the reader opened is in flight even before its first call).
 *
 * `recordOf` lets the same walk serve records and `Row`s: `Row`s only wrap a
 * subset of records, and each caller needs spans in its own index space.
 */
function walkTurns<T>(
	items: T[],
	recordOf: (item: T) => TranscriptRecord,
): TurnSpan[] {
	const spans: TurnSpan[] = [];
	let open: TurnSpan | null = null;
	/** The last record in the open run that paints and is not a statement. */
	let last: TranscriptRecord | null = null;
	/** A terminal marker (the shared boundary vocabulary) since the run opened. */
	let sawTerminal = false;
	/** A settled quiet close (see `isQuietTurnClose`) since the run opened. */
	let sawQuietClose = false;
	/** Has the open run done any WORK of its own (a tool or assistant row)? */
	let sawWork = false;

	const closed = (): boolean =>
		sawTerminal || sawQuietClose || settledTail() || nothingHasRunYet();
	/**
	 * Whether the open run's tail is a settled answer - the closure test, now
	 * reading the handover fact as well as the row's kind.
	 *
	 * A LEAD-IN IS NOT A HANDOVER. An assistant row that CARRIES TOOL CALLS is
	 * narration ("Reading the ledger first.") followed by the call it announces:
	 * its calls are still owed, so a user row arriving before those calls report
	 * is a STEER into this turn, not the opener of the next one. Closing here
	 * flushed the run on the lead-in, which made the steer a new turn, withdrew
	 * liveness from every row before it and condensed them behind a bar - and the
	 * bar went away again a pass later when the call's tool row landed and the
	 * tail stopped reading as an answer. That is the operator's reported steer
	 * alternation (2026-10-21: "condensing the messages before it and expanding
	 * them").
	 *
	 * The rule is the transcript's own handover fact, not a second one:
	 * `turn-segments.ts::isFinalResponse` states it from the same field
	 * (`callsTools`, set from the journal payload and from `message_end`),
	 * together with the paint test (`text.length > 0`). This closure deliberately
	 * reads the SAME TWO FACTS MINUS THE PAINT TEST - a settled assistant that
	 * says nothing is still a close, because the run is over whether or not it
	 * had prose to hand over (agent review round 1, F3). It is `!== true` rather
	 * than `=== false` so a record written before the field existed keeps the old
	 * behaviour.
	 *
	 * THE RESIDUE (agent review round 1, F2). An assistant row that DECLARES calls
	 * which never land - a turn that died without its tool rows and without a
	 * terminal marker - makes the next user message a steer into that dead run
	 * rather than the next turn's opener, because from the rows alone it is
	 * indistinguishable from the steer this rule exists for. A marker settles the
	 * question (any terminal marker still closes the run), so the merge only bites
	 * when the death is invisible; the cost is a bar over two turns' work, never
	 * lost data.
	 */
	const settledTail = (): boolean =>
		last !== null &&
		last.kind === "assistant" &&
		!last.streaming &&
		last.callsTools !== true;
	/**
	 * An EMPTY PREAMBLE: a run that opens off a non-user row (head-cut) and has
	 * done no work of its own. Nothing can be steered into it - see the module
	 * comment - so a user row after one OPENS rather than steers.
	 *
	 * TWO HALVES, both load-bearing. `openingUserIndex === null` is what keeps
	 * `[user][user]` a steer: a turn the reader opened is in flight even before
	 * its first call. `sawWork` counts a `tool` row OR an `assistant` row - the
	 * assistant arm includes a streaming and an empty one, because typing while
	 * the agent is writing its first paragraph, or while its first call is being
	 * set up, is the classic steer and nothing has been CALLED yet either way.
	 */
	const nothingHasRunYet = (): boolean =>
		open !== null && open.openingUserIndex === null && !sawWork;
	/*
	 * THE RUN'S ANSWER IS ELECTED, NOT "THE LAST SETTLED ASSISTANT" (issue #665).
	 *
	 * The old rule handed the turn's closing to whatever assistant row came last,
	 * so a short reply to a peer note written after the session was disposed took
	 * the answer's place and the bar swallowed the real one. `electAnswer` (the
	 * turn-segments module) picks the last RESPONSE cycle's close instead, and is
	 * null under the same gate the old rule had - a run that ends on a tool row or
	 * a streaming answer has not handed anything over.
	 *
	 * The RUN BOUNDARY (`closed()`, the user-row test) now reads the SAME terminal
	 * vocabulary this election does (`isTerminalMarker`), plus the empty-preamble
	 * clause — see the module comment on `walkTurns`. The reasoning above is about
	 * WHICH row of a run is its answer, not about which rows END a run; only the
	 * latter changed here, and the gate stays exactly as it was.
	 */
	const closing = (
		from: number,
		to: number,
	): { answerId: string | null; quietCloseId: string | null } => {
		const records: TranscriptRecord[] = [];
		for (let i = from; i <= to; i += 1) records.push(recordOf(items[i]));
		const cycles = cyclesOf(records, paintsSomething);
		const answer = electAnswer(records, cycles, {
			paints: paintsSomething,
			isStatement: isStatementRow,
		});
		/*
		 * The quiet close is read off the SAME cycle chain the election reads: a
		 * cycle whose close is a settled quiet call. Last one wins - the run's
		 * LATEST quiet close is the closure a later span's bar states.
		 */
		let quietCloseId: string | null = null;
		for (const cycle of cycles) {
			const close = records[cycle.closeIndex];
			if (isQuietTurnClose(close)) quietCloseId = close.id;
			else if (close.kind === "collapsed_segment" && close.closesQuietly) {
				quietCloseId = close.quietCloseId ?? close.id;
			}
		}
		return {
			answerId: answer === null ? null : records[answer.closeIndex].id,
			quietCloseId,
		};
	};
	const flush = (boundary: TurnSpan["boundary"], endIndex: number) => {
		if (open === null) return;
		open.endIndex = endIndex;
		open.boundary = boundary;
		const closingIds = closing(open.openingIndex, endIndex);
		open.closingAnswerId = closingIds.answerId;
		open.quietCloseId = closingIds.quietCloseId;
		spans.push(open);
		open = null;
	};
	/*
	 * BOTH openings go through here, so the three facts the closure test reads are
	 * reset identically however a run starts (review round 1, R8). The head-cut
	 * branch used to reset none of them while the user-row branch reset all three:
	 * equivalent TODAY, because `open` is nulled only inside `flush` and `flush`
	 * runs at a user row immediately before `open` is reassigned, so the head-cut
	 * branch can only fire at index 0 where all three are already at their initial
	 * values - and a silent trap the day that reachability moves.
	 */
	const openRun = (
		index: number,
		openingUserIndex: number | null,
	): TurnSpan => {
		last = null;
		sawTerminal = false;
		sawQuietClose = false;
		sawWork = false;
		return {
			openingIndex: index,
			endIndex: index,
			openingUserIndex,
			boundary: "end",
			closingAnswerId: null,
			quietCloseId: null,
		};
	};

	items.forEach((item, index) => {
		const record = recordOf(item);
		if (record.kind === "user") {
			if (open === null || closed()) {
				/*
				 * The closure the NEXT user item saw is this run's boundary: a settled
				 * answer first, because that is the row the caption and the collapse
				 * hand the reader; a completion marker only when there is no answer.
				 */
				if (open !== null) {
					flush(
						settledTail() ? "answer" : sawQuietClose ? "quiet" : "marker",
						index - 1,
					);
				}
				open = openRun(index, index);
			}
			/*
			 * Either way the user item itself is never the run's "last content": a
			 * message the reader typed is not work the turn did, which is also why
			 * `closingAnswerIds` excluded user records before this partition existed.
			 */
			return;
		}
		if (open === null) {
			/*
			 * A run whose head is CUT OFF: the visible slice (or the first fetched
			 * page, in `closingAnswerIds`' record-space) starts mid-turn, so there is
			 * no opening user row to key or anchor it. `openingUserIndex: null` is
			 * how `runsOf` reports it and how the collapse refuses to build a bar
			 * over a turn it cannot show the whole of.
			 */
			open = openRun(index, null);
		}
		if (paintsSomething(record) && !isStatementRow(record)) last = record;
		if (isTerminalMarker(record)) sawTerminal = true;
		if (
			isQuietTurnClose(record) ||
			(record.kind === "collapsed_segment" && record.closesQuietly)
		) {
			sawQuietClose = true;
		}
		if (
			record.kind === "tool" ||
			record.kind === "assistant" ||
			(record.kind === "collapsed_segment" && record.sawWork)
		) {
			sawWork = true;
		}
		open.endIndex = index;
	});
	flush("end", items.length - 1);
	return spans;
}

/**
 * One run of the visible transcript: the unit the turn collapse plans over.
 *
 * Distinct from a fold run (`foldRuns`), which is a stretch of consecutive
 * tool rows INSIDE a turn: this is the turn itself, and a bar over it is the
 * collapsed view of the rows between its opening user message and the answer
 * it worked towards.
 */
export type TurnRun = {
	/**
	 * Stable identity ACROSS THE HEAD ARRIVING LATER: the closing answer's
	 * record id when the run has one (the row the bar and the caption already
	 * speak through), else the run's LAST row's id.
	 *
	 * WHY NOT THE OPENING USER ROW (the pre-fix identity): a run whose head the
	 * fetched rows cut off keys off whatever it does have — that used to be its
	 * first row — so the day a page landed the head, the key changed and every
	 * consumer keyed by it (the reader's expansion on the bar, the bar's own
	 * React key) silently started over. Rows only ever arrive ABOVE a run's
	 * head, so its tail is the stable half and the two candidates above are the
	 * same row in both the head-cut and the head-loaded list.
	 */
	key: string;
	/**
	 * Whether the run's opening user row is in this list. False means the
	 * window's leading edge or the fetched set has walked past it: the span is
	 * PARTIAL. The collapse decides what that costs — a run with its closing
	 * answer on hand still condenses from the loaded span (end-loaded
	 * eligibility, `turn-collapse-model.ts`), stating no duration it cannot
	 * honestly compute.
	 */
	opensWithUserRow: boolean;
	/** Index of the run's first row in the list handed to `runsOf`. */
	openingIndex: number;
	/** Index of the run's last row in that list. */
	endIndex: number;
	boundary: TurnSpan["boundary"];
	/** The settled assistant row that closes this run, when it has one. */
	closingAnswerId: string | null;
	/**
	 * The run's last settled quiet close (`no_reply`), when it has one: the
	 * closure anchor that is NOT an answer. The collapsible gate reads it
	 * (having its closing anchor in the run is what lets a quiet run condense),
	 * while `closingAnswerId` stays null so no caption or stamp claims a
	 * message the reader was never handed.
	 */
	quietCloseId: string | null;
};

/**
 * The rows partitioned into turns, in order, in the ROW index space.
 *
 * This is `walkTurns` over the row list: the same partition `closingAnswerIds`
 * uses, with the indices the render pipeline needs (the collapse model's spans,
 * the foot line's reset points, the `key` a bar is remembered by).
 */
export function runsOf(rows: Row[]): TurnRun[] {
	return walkTurns(rows, (row) => row.record).map((span) => ({
		key:
			span.closingAnswerId ??
			span.quietCloseId ??
			rows[span.endIndex]?.record.id ??
			"",
		opensWithUserRow: span.openingUserIndex !== null,
		openingIndex: span.openingIndex,
		endIndex: span.endIndex,
		boundary: span.boundary,
		closingAnswerId: span.closingAnswerId,
		quietCloseId: span.quietCloseId,
	}));
}

/**
 * The rows that OPEN an agent turn, by record id: where the agent's picture is
 * drawn.
 *
 * WHY THIS EXISTS AT ALL, given D11 deleted the avatar. D11's cost was a 40px
 * gutter under EVERY agent row so that one absolutely positioned 28px glyph
 * could sit in it, repeated once per record, and the fact it marked - "the agent
 * is speaking" - was already said by the register (a user turn is a filled
 * block, an agent turn is prose on no ground). The operator has since asked for
 * the agent's own PICTURE in the transcript, and that fact is NOT in the
 * register: which agent a turn belongs to is new information, so the mark comes
 * back under D11's constraints rather than against them -
 *
 *   - drawn ONCE per turn, at its head, never once per record;
 *   - a row of its own ABOVE the turn's first line, so no row's text measure
 *     changes (a mark that sits beside the first line would narrow every line
 *     of that row, which is the gutter D11 measured and removed);
 *   - no glyph when there is no picture: the register still carries "speaking",
 *     and a placeholder per turn is the repetition D11 deleted.
 *
 * WHAT A HEAD IS, stated from the same partition `runsOf` uses. A turn opens at
 * a user row, and the agent's first row after it is the head. Two consequences
 * are deliberate:
 *
 *   - a STEER inside an open turn is not a new turn, so the agent's answer to
 *     it carries no second mark (the 32px `turn` gap still marks the boundary;
 *     the mark is identity, not rhythm);
 *   - a run whose opening user row is above the loaded page is marked only when
 *     it starts at row index 0 of the list it was given - which, on a paged
 *     history, is the first LOADED row and not necessarily the transcript's
 *     first (review round 1, R-6: the old wording claimed the latter). The
 *     consequence is stated rather than fixed: when an older page prepends, the
 *     mark moves from one leading run to the newer one. That is the cheaper of
 *     the two wrong answers - the alternative, anchoring on the window's own
 *     edge, is a mark that walks up with every page - and the strict rule
 *     (`opensWithUserRow` only) would drop the mark from the welcome turn, the
 *     one case where index 0 really is the conversation's start.
 *
 * Rows that PAINT NOTHING are skipped (a quiet `no_reply` call is in the row
 * list and is dropped at paint), so the picture never lands on an invisible row
 * and leaves a gap under itself.
 *
 * AND THE ROW MUST BE THE AGENT'S OWN VOICE (review round 1, R-1). `assistant`
 * rows are what the agent said, and a `tool` row is what it did; everything else
 * in the row list is a STATEMENT about the conversation — a notice, a custom
 * row, a peer delivery, a wake, a compaction — which can sit inside a turn while
 * the agent is not the one speaking. Electing one of those put the picture over
 * a harness statement or, in the first repro, over the reader's own message: the
 * skip loop could walk past `span.endIndex` and land on the NEXT span's opening
 * row. Both halves of that are the one rule — the head is the first row of THIS
 * turn that is the agent itself — so both are fixed here: the loop stops at the
 * span's end, and only an assistant row or a non-quiet tool row may be elected.
 */
/**
 * Whether a SLOT draws the turn's mark.
 *
 * THE HEAD IS A ROW; THE MARK IS DRAWN AT A SLOT (review round 2, R2-1). A row
 * list is not what the transcript paints: a collapsed bar hides a whole
 * segment, a fold hides a run, and either can begin at a statement row (a
 * notice, a peer delivery, a wake) with the elected head - the first row THAT
 * TURN which is the agent's own voice - a later tool row inside it. Asking
 * `heads.has(slot's first row)` therefore lost the mark for those turns while
 * the head set was right. Containment is the rule: a slot draws the mark when
 * ANY row it renders is the head, and the slot's first line is where it is
 * drawn.
 *
 * ONE FUNCTION FOR BOTH READERS - the render pass and the DOM window's height
 * estimate - so the signature cannot claim a mark the rows do not draw.
 */
export function slotCarriesTurnHead(
	rows: readonly Row[],
	heads: ReadonlySet<string>,
): boolean {
	return rows.some((row) => heads.has(row.record.id));
}

export function agentTurnHeads(rows: Row[]): Set<string> {
	const heads = new Set<string>();
	const renders = (row: Row | undefined) =>
		row !== undefined &&
		(row.record.kind === "assistant" ||
			(row.record.kind === "tool" && !isQuietTurnCall(row.record)) ||
			(row.record.kind === "collapsed_segment" && row.record.carriesTurnHead));

	for (const span of runsOf(rows)) {
		const anchored =
			rows[span.openingIndex]?.record.kind === "user" ||
			span.openingIndex === 0;
		if (!anchored) continue;
		let index = span.openingIndex;
		while (index <= span.endIndex && !renders(rows[index])) index += 1;
		// Nothing in this span is the agent speaking (a turn that is only a quiet
		// close, or a run of statements): there is no head, and the row at `index`
		// belongs to the next span.
		if (index > span.endIndex) continue;
		const head = rows[index];
		if (head === undefined) continue;
		heads.add(head.record.id);
	}
	return heads;
}

/**
 * Is this row a STATEMENT rather than a row of the turn's own work?
 *
 * These are the rows that report something ABOUT the conversation — a session
 * incident, a model switch, a peer message's receipt, a wake delivery — and the
 * closing answer is found past them rather than through them (design round 2,
 * D2-1). The distinction matters because of the three ways a turn can end:
 *
 * - on a LEDGER row the agent is still working, and stripping the caption is
 *   right: the answer it will end on has not been written yet;
 * - on a STREAMING answer the answer has not settled, and stripping it is right
 *   for the same reason;
 * - on a STATEMENT the answer HAS been handed over, and the statement is not a
 *   reason to take its time away — worse, the time becomes unrecoverable, because
 *   a notice and a receipt paint no `<time>` of their own and have no disclosure
 *   to open. Measured on the frames: `[user][answer][notice]` painted nothing at
 *   all on screen.
 *
 * `tool` is deliberately NOT in this set, for the first reason above. `compaction` IS: a compaction
 * receipt renders exactly like a notice - receipt line, no `<time>`, no disclosure to open - so
 * `[user][answer][compaction]` had the same unrecoverable loss (design round 3, D3-1, measured by the
 * designer: 0 captions before, 1 after, at left 102, with the four controls unchanged).
 */
export function isStatementRow(record: TranscriptRecord): boolean {
	return (
		record.kind === "notice" ||
		record.kind === "compaction" ||
		record.kind === "custom" ||
		record.kind === "peer" ||
		record.kind === "wake" ||
		/*
		 * The supplement block ("Highlights", turn-supplements memo §2.11): it is
		 * placed AFTER the answer it belongs to and reports what the turn
		 * PRODUCED, so it is a statement like the rows above — the answer before
		 * it still closes the turn and keeps its caption, and the fold keeps the
		 * block visible outside the condensed span (the memo's "outside the
		 * fold" requirement; it must NOT become a `boundaryKindOf` pin, and is
		 * not listed there).
		 */
		record.kind === "supplement"
	);
}

/**
 * Does this record paint anything the reader can see?
 *
 * For an assistant record the answer is its TEXT, and nothing else. An empty
 * one paints nothing whether it is finished or still streaming. Both halves of
 * that are deliberate: the streaming case is the "Writing" row discussed below,
 * and the SETTLED case — a finished assistant record that never carried prose,
 * because its tool rows were the whole turn — is the invisible-row trap
 * immediately below. One predicate covers both because they are the same fact:
 * a record with nothing in it.
 *
 * THE INVISIBLE-ROW TRAP, because this is exactly the kind of thing that gets
 * reintroduced. The reducer deliberately KEEPS an assistant record that carried
 * only tool calls: it has no prose to show — its tool rows carry the turn — but
 * it still owns its backend id so a live echo of the same turn coalesces onto
 * it instead of duplicating it (see the reducer's durable branch, "An assistant
 * row that only carried tool calls has no prose to show… It still occupies its
 * id"). Deleting it there is not an option.
 *
 * So it must exist in the RECORD list and must never reach the ROW list. When
 * it did, it cost the transcript twice over: it minted a wrapper carrying a top
 * margin for a box of zero height, AND — because the gap tier is decided from
 * the PREVIOUS record — it broke the trace-adjacency chain, so the next tool
 * row fell back to the wider `item` tier. Measured on the shipped build: two
 * adjacent tool rows 48px apart where a tight pair was 28px, at exactly the
 * points where the model happened to emit a prose-free tool turn. That is the
 * "extra space randomly inserted which doesn't look very uniform" in the
 * operator's report — the gap had no visible cause because its cause was
 * invisible.
 *
 * ## Why `streaming` is NOT a reason to paint
 *
 * It used to be. A streaming record with no text yet is the gap between
 * `message_start` and the first token, and the transcript minted a row for it
 * that read "Writing" — which put a second liveness element directly above the
 * working line, where that line was already saying `thinking`. Two elements for
 * one fact, and the redundant one sat in the ANSWER's register rather than on
 * the ledger, so it read as the turn having started when nothing had been
 * written.
 *
 * The TUI has one aggregate liveness element and no per-record equivalent
 * (`WorkingBlock`, `tui/widgets/transcript.py`), and the working line here is
 * the port of it: its `thinking` → `composing N calls` → `waiting to run N
 * calls` → `running` → `responding` ladder already covers every state this row
 * could have described, including composing tool calls, which paint as
 * `composing · N B` on their own tool rows, a call whose dictation has finished
 * and which nothing has started (`queued · N B`), and a call the harness will
 * never run (`never sent · N composed`) — by the harness's own verdict, or
 * because the turn ended while the call was still being dictated or waiting to
 * run, which the TUI settles with the same record. So liveness has ONE channel,
 * and a record with nothing in it paints nothing.
 *
 * ### The safety net that went with it, and why it is not needed
 *
 * The old `|| record.streaming` branch also covered a DESYNC: if a record said
 * it was streaming while the working line was suppressed, the "Writing" row was
 * the only thing left moving. The two are not derived from the same thing by
 * accident — the working line's visibility keys on the SESSION-level
 * `frontend.streaming` flag (`chat-page.tsx` reads
 * `canonical.frontend?.streaming` into `busy`, which arrives here as `waiting`
 * via `chat-content.tsx`), not on
 * any record in the list, so it is live for the whole provider call regardless
 * of what the record list currently holds — and `agent_end` settles the record
 * and that flag together. What USED to be offered as the second half of that
 * argument no longer holds, and is restated here rather than left standing
 * (code review round 1, R1-4): the claim was that `dropLiveRecords` cleared live
 * records on every gap, so nothing could leave one true and the other false.
 * A gap now KEEPS its streaming rows and marks them uncertain
 * (`markLiveRecordsTruncated`), so "a row says it is streaming while the
 * session-level flag says it is not" IS reachable by the normal event path: the
 * gap drops `frontend` to `null` — which is what the pane's reconnecting state
 * reads — while the row it was writing stays on screen, and it is the intended
 * state rather than a desync (the row keeps the text this viewer received; the
 * pane stops claiming a session state it cannot prove). The row is therefore NOT
 * painted from a per-record liveness rule: it is a real row with real text, and
 * the working line is suppressed independently of it. If a future change derives
 * `waiting` from the record list instead, this net has to come back with it.
 *
 * ### The 46.4px step at the first token, accepted deliberately
 *
 * Removing the row unmasked a real motion: before the first token the working
 * line is alone in the column, and at the first token the avatar and the first
 * line of prose appear ABOVE it, so the working line drops from top 96.4 to
 * 142.8 at 1024 — 46.4px in one frame (design review round 1, D5, measured
 * across the two consecutive states). This is accepted, not overlooked.
 *
 * It is legible rather than glitchy: what pushes the status line down is the
 * answer the reader is waiting for, and a status line yielding to content is an
 * event with a cause on screen. The alternative — showing the avatar before the
 * first token so the gutter is already occupied — removes only the horizontal
 * half of the step, adds an avatar that then has to move again when the prose
 * row mounts under it, and the version that removes the step entirely is the
 * avatar taking a real flex slot, which is the row restructure
 * `message-container.tsx` documents as deliberately deferred with a measured
 * collision. Paying that for 46.4px is the wrong trade; if the step is ever
 * reported, fix it there rather than by reinstating a row.
 *
 * Adjacency and spacing are therefore computed over what the reader can SEE,
 * never over what the record list contains. `AssistantRow` returns `null` on
 * this same predicate rather than on a copy of the condition, because two
 * copies of it are how the row comes back.
 */
export function paintsSomething(record: TranscriptRecord): boolean {
	if (record.kind !== "assistant") return true;
	return Boolean(record.text || record.inlineUi);
}

/**
 * Rows that share the machine-voice ledger tier, and so sit tight against each
 * other. Prose and user turns are a different register and take real air.
 */
export function isTraceLike(record: TranscriptRecord): boolean {
	return (
		record.kind === "tool" ||
		record.kind === "notice" ||
		record.kind === "compaction" ||
		record.kind === "custom" ||
		// A peer message and a wake delivery are receipts on the same ledger as
		// the calls around them (the TUI draws both as ledger rows —
		// `PeerMessageBlock` and `WakeBlock` in `tui/widgets/transcript.py`), so
		// they take the ledger's gap tier rather than prose's air. A note that
		// arrived mid-run belongs to the run.
		record.kind === "peer" ||
		record.kind === "wake" ||
		record.kind === "collapsed_segment"
	);
}

/**
 * The name this record paints in the ledger's shared name column, or `""` for a
 * record that has no ledger row at all.
 *
 * The column is sized to the longest name ON SCREEN, so a `peer` or `wake` row
 * that kept its name out of that set would break the column for every row around
 * it. Its own name is its kind — the record carries no `toolName`, because these
 * are not tool calls and a field that only ever repeats the kind would be a
 * second way of saying one thing.
 */
export function ledgerName(record: TranscriptRecord): string {
	if (record.kind === "tool") return displayName(record.toolName);
	if (record.kind === "peer" || record.kind === "wake") {
		return displayName(record.kind);
	}
	return "";
}

/**
 * What a build derived, kept so the NEXT build of nearly the same record list
 * can rebuild only the one span that changed (see `rebuildRowsFromSpan`).
 *
 * The spans are `walkTurns`' partition of `records`: contiguous ranges whose
 * closure state RESETS at every span opening, so a span's election and
 * prominence facts are a pure function of the records inside its own range.
 * That is the invariant the incremental rebuild rests on.
 */
type RowBuildFacts = {
	/** The records array these facts describe (the `records` argument). */
	records: readonly TranscriptRecord[];
	/** The rows the build produced; also the WeakMap key that carries them. */
	rows: readonly Row[];
	spans: TurnSpan[];
	/** Record index of the row that took `forkPoint`, or -1 when none did. */
	forkIndex: number;
	forkedAt: number | undefined;
	/** Per span: how many rows precede its first record. */
	rowStart: number[];
	/** Per span: the `previous` record in force at its first record. */
	previousAtStart: (TranscriptRecord | null)[];
};

const rowBuildFacts = new WeakMap<readonly Row[], RowBuildFacts>();

/**
 * Hand the build facts of `previousRows` to a successor array produced WITHOUT
 * a rebuild — `projectTranscriptRows`' streaming fast path, which replaces only
 * the tail record (a streaming assistant carrying visible text on BOTH sides;
 * `projectTranscriptRows` documents why neither the span partition nor any
 * election can move under that precondition) and shallow-copies the row list.
 * Without the carry the next structural change would miss the cache and rebuild
 * every row — the O(N) work the cache exists to skip.
 */
export function carryRowBuildFacts(
	previousRows: readonly Row[],
	nextRows: readonly Row[],
	nextRecords: readonly TranscriptRecord[],
): void {
	const facts = rowBuildFacts.get(previousRows);
	if (!facts || facts.records.length !== nextRecords.length) return;
	rowBuildFacts.set(nextRows, {
		...facts,
		rows: nextRows,
		records: nextRecords,
	});
}

/**
 * The row for one record — its gap tier, closure, prominence and fork mark —
 * from the running state of the walk loop. Shared by the full build and the
 * span-suffix rebuild so the two cannot drift.
 */
function deriveRow(
	record: TranscriptRecord,
	previous: TranscriptRecord | null,
	closesTurn: boolean,
	prominentProse: boolean,
	pendingFork: number | undefined,
	reusable: Map<string, Row>,
): { row: Row; forkPoint: boolean } {
	const traceLike = isTraceLike(record);
	const previousTrace = previous !== null && isTraceLike(previous);
	let gap: Row["gap"] = "item";
	if (!previous) gap = "first";
	else if (record.kind === "user" || previous.kind === "user") gap = "turn";
	else if (traceLike && previousTrace) gap = "trace";
	/*
	 * A caption INSIDE a row makes the gap above that row the thing the eye
	 * measures first, and design round 1 raised it to a `mark` tier for exactly
	 * that reason: 8px above the row against the caption's own 4px to its chunk
	 * left the line reading as a note on the paragraph above it, so the marked
	 * row took the ramp's 12px between-components step instead.
	 *
	 * THAT TIER IS GONE, because it no longer differs from anything. §D1 sets
	 * every gap inside a turn to 12px, so `item` IS 12px now - the same value,
	 * for the same reason, decided once. A distinct tier whose two entries are
	 * the same class string is a second name for one decision, and it is the kind
	 * of second name that later drifts: the assertion that used to police the
	 * raise ("mark >= item * 1.5") is unreachable at these values.
	 */
	// Elect on the full journal before windowing. An optimistic send belongs
	// to this session even if the local clock trails the owner's clock.
	const forkPoint =
		pendingFork !== undefined &&
		record.kind === "user" &&
		!record.askReply &&
		(record.local === true ||
			record.provisional === true ||
			(record.journalTs ?? record.ts / 1000) >= pendingFork);
	const prior = reusable.get(record.id);
	const row =
		prior &&
		prior.record === record &&
		prior.gap === gap &&
		prior.closesTurn === closesTurn &&
		Boolean(prior.forkPoint) === forkPoint &&
		Boolean(prior.prominentProse) === prominentProse
			? prior
			: {
					record,
					gap,
					closesTurn,
					prominentProse,
					...(forkPoint ? { forkPoint } : {}),
				};
	return { row, forkPoint };
}

/**
 * Row wrappers are reused across builds when the record AND its layout facts
 * (avatar, gap) are unchanged. The reducer already hands back the same record
 * object for untouched rows; without this pass every commit would still mint
 * a fresh wrapper per row and defeat the memo on `TranscriptRow`, which is
 * exactly what the render counter showed (rows x commits, not 1 per delta).
 *
 * And on top of object reuse, the WALK itself is incremental: when the rows
 * were built from a previous `records` array that shares a pointer-identical
 * prefix with this one (the streaming tail, a live tool row, a settled row —
 * every per-event change that is not a page merge), only the span that holds
 * the first differing record is re-walked and the rows before it are reused
 * as-is (`rebuildRowsFromSpan`). Otherwise this is the full build it always
 * was.
 */
export function buildRows(
	records: TranscriptRecord[],
	previousRows: Row[],
	forkedAt?: number,
): Row[] {
	const cached =
		previousRows.length > 0 && records.length > 0
			? rowBuildFacts.get(previousRows)
			: undefined;
	if (
		cached !== undefined &&
		cached.rows === previousRows &&
		cached.spans.length > 0 &&
		cached.forkedAt === forkedAt
	) {
		const rebuilt = rebuildRowsFromSpan(records, previousRows, cached);
		if (rebuilt !== null) return rebuilt;
	}
	const reusable = new Map(previousRows.map((row) => [row.record.id, row]));
	const rows: Row[] = [];
	const spans = walkTurns(records, (record) => record);
	const closingAnswers = new Set<string>();
	for (const span of spans) {
		if (span.closingAnswerId !== null) closingAnswers.add(span.closingAnswerId);
	}
	const prominentProseSet = collectProminentProseIds(records, spans);
	// The last record that PAINTED, not the last record. An invisible record
	// never becomes `previous`, so it can neither contribute a margin of its own
	// nor downgrade the gap tier of the row after it.
	let previous: TranscriptRecord | null = null;
	let pendingFork = forkedAt;
	let forkIndex = -1;
	const rowStart: number[] = new Array(spans.length).fill(0);
	const previousAtStart: (TranscriptRecord | null)[] = new Array(
		spans.length,
	).fill(null);
	let spanCursor = 0;
	for (let index = 0; index < records.length; index += 1) {
		if (spanCursor < spans.length && spans[spanCursor].openingIndex === index) {
			rowStart[spanCursor] = rows.length;
			previousAtStart[spanCursor] = previous;
			spanCursor += 1;
		}
		const record = records[index];
		if (!paintsSomething(record)) continue;
		const derived = deriveRow(
			record,
			previous,
			closingAnswers.has(record.id),
			prominentProseSet.has(record.id),
			pendingFork,
			reusable,
		);
		if (derived.forkPoint) {
			pendingFork = undefined;
			forkIndex = index;
		}
		rows.push(derived.row);
		/*
		 * A quiet call NEVER becomes `previous`: the row paints nothing
		 * (`TranscriptRow` drops it), so the row after it must take its gap from
		 * the last row the reader can actually SEE - exactly the invisible-row
		 * trap the assistant arm above documents (a minted wrapper for an
		 * invisible row broke the trace-adjacency chain and spaced two adjacent
		 * tool rows 48px apart).
		 */
		if (!isQuietTurnCall(record)) previous = record;
	}
	rowBuildFacts.set(rows, {
		records,
		rows,
		spans,
		forkIndex,
		forkedAt,
		rowStart,
		previousAtStart,
	});
	return rows;
}

/**
 * Rebuild only from the span OPEN at the first record that differs from the
 * previous build (the span holding `firstDiff - 1`; the last span when the
 * tail was appended to or removed from), reusing every row before its start and
 * every unchanged row object after it.
 *
 * WHAT IT RELIES ON, stated where the invariant lives:
 *  - `walkTurns` opens a span with ALL closure state reset, and a span's
 *    closing election / prominence facts read only that span's own records, so
 *    a change inside span k cannot move anything in spans < k;
 *  - the changed span itself (and the spans after it, which are re-walked over
 *    the suffix) are recomputed from its opening with the same `walkTurns`,
 *    `deriveRow` and reusable-row rules as the full build — the rows produced
 *    are the rows the full build produces for the same input.
 *
 * Returns null when the cache cannot apply (caller falls back to the full build).
 */
function rebuildRowsFromSpan(
	records: TranscriptRecord[],
	previousRows: Row[],
	cached: RowBuildFacts,
): Row[] | null {
	const previousRecords = cached.records;
	const shared = Math.min(previousRecords.length, records.length);
	let firstDiff = 0;
	while (
		firstDiff < shared &&
		previousRecords[firstDiff] === records[firstDiff]
	) {
		firstDiff += 1;
	}
	/*
	 * Rebuild from the span that is OPEN after processing `firstDiff - 1`: the
	 * walk state there is identical to the previous build's, and that span may
	 * extend, shrink or flush differently from `firstDiff` on. Looking up the
	 * span CONTAINING `firstDiff` instead would miss the case that span k opens
	 * AT `firstDiff` (a removed opening user row lets span k-1 run on through
	 * what used to be span k) — a differential check caught exactly that.
	 * `firstDiff === 0` rebuilds from the head; a pure append resolves to the
	 * last span (its openingIndex, not the appended index).
	 */
	let spanIndex: number;
	if (firstDiff === 0) {
		spanIndex = 0;
	} else {
		const probe = firstDiff - 1;
		let lo = 0;
		let hi = cached.spans.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (cached.spans[mid].openingIndex <= probe) lo = mid;
			else hi = mid - 1;
		}
		spanIndex = lo;
	}
	const startIndex = cached.spans[spanIndex].openingIndex;
	const rowStartAtSpan = cached.rowStart[spanIndex];
	const relativeSpans = walkTurns(
		records.slice(startIndex),
		(record) => record,
	);
	if (relativeSpans.length === 0) return null;
	const suffixSpans: TurnSpan[] = relativeSpans.map((span) => ({
		...span,
		openingIndex: span.openingIndex + startIndex,
		endIndex: span.endIndex + startIndex,
		openingUserIndex:
			span.openingUserIndex === null
				? null
				: span.openingUserIndex + startIndex,
	}));
	const closingAnswers = new Set<string>();
	for (const span of suffixSpans) {
		if (span.closingAnswerId !== null) closingAnswers.add(span.closingAnswerId);
	}
	const prominentProseSet = collectProminentProseIds(records, suffixSpans);
	const rows: Row[] = previousRows.slice(0, rowStartAtSpan);
	const reusable = new Map<string, Row>();
	for (let i = rowStartAtSpan; i < previousRows.length; i += 1) {
		reusable.set(previousRows[i].record.id, previousRows[i]);
	}
	const forkConsumed = cached.forkIndex !== -1 && cached.forkIndex < startIndex;
	let forkIndex = forkConsumed ? cached.forkIndex : -1;
	let pendingFork = forkConsumed ? undefined : cached.forkedAt;
	let previous = cached.previousAtStart[spanIndex];
	const rowStart = cached.rowStart.slice(0, spanIndex);
	const previousAtStart = cached.previousAtStart.slice(0, spanIndex);
	let spanCursor = 0;
	for (let index = startIndex; index < records.length; index += 1) {
		if (
			spanCursor < suffixSpans.length &&
			suffixSpans[spanCursor].openingIndex === index
		) {
			rowStart.push(rows.length);
			previousAtStart.push(previous);
			spanCursor += 1;
		}
		const record = records[index];
		if (!paintsSomething(record)) continue;
		const derived = deriveRow(
			record,
			previous,
			closingAnswers.has(record.id),
			prominentProseSet.has(record.id),
			pendingFork,
			reusable,
		);
		if (derived.forkPoint) {
			pendingFork = undefined;
			forkIndex = index;
		}
		rows.push(derived.row);
		if (!isQuietTurnCall(record)) previous = record;
	}
	rowBuildFacts.set(rows, {
		records,
		rows,
		spans: cached.spans.slice(0, spanIndex).concat(suffixSpans),
		forkIndex,
		forkedAt: cached.forkedAt,
		rowStart,
		previousAtStart,
	});
	return rows;
}

/**
 * The vertical ladder, `[comfortable, small view]`.
 *
 * Five tiers, and the DISTANCE BETWEEN TIERS is the information: a reader tells
 * "still the same run" from "a new turn started" by the size of the gap alone,
 * because nothing else on the surface marks a boundary (§ 2: remove a border
 * before you tighten the spacing — there are no borders left here to remove).
 *
 * - `trace` is a 2px HAIRLINE. Adjacent ledger rows read as one block the eye
 *   runs down rather than as a list of separated items — the operator's "much
 *   too wide" and the TUI reference's ~20.4px per line — but they are not
 *   fused: at zero the run was one unbroken column in which a reader looking
 *   for where one call ended and the next began had only the text to go on.
 *   Two pixels is the smallest step that reinstates that boundary, and it is
 *   deliberately NOT four: the designer rendered the same run at both, and at
 *   4px the rows float as separate items again, which is the spacing this
 *   whole tier was tightened away from. So a run of N rows measures
 *   `N × 20px + (N-1) × 2px` — the tool row's dense trigger is 20px — and
 *   uniformity is still structural rather than lucky, because every adjacent
 *   like pair gets the same tier and therefore the same distance.
 * - `item` separates the two REGISTERS (prose and ledger) inside one agent
 *   turn. Small, but four times the hairline: proportional prose sitting flush
 *   on a monospace row reads as one wrapped paragraph.
 * - `turn` is deliberately left wide. Tightening a run is only correct if the
 *   turn boundary survives it, and the contrast is what carries the hierarchy —
 *   24px against 2px inside a run in the comfortable view, where it used to be
 *   24px against 4px. In the SMALL view that contrast is 16px against the same
 *   2px (`turn` is `mt-4` there), which is a smaller ratio but still an order of
 *   magnitude, and it is the narrower column's own doing rather than this tier's.
 * - `mark` attaches a truncated row's own caption TO that row rather than to the
 *   paragraph above it (design round 1, D1). Without it the caption's only
 *   separation from the row above was the 8px `item` gap while its own margin to
 *   the chunk is 4px — a 2:1 ratio between two values that both sit inside a
 *   component's tier, so neither side read as a boundary and the line parsed as a
 *   note on the paragraph above it, which is a COMPLETE answer under it. It takes
 *   the ramp's between-components step, 12px, against the caption's 4px: 3:1, and
 *   a boundary larger than anything inside a paragraph (the prose's own line
 *   pitch is 24px, so the ratio is what has to carry it, not the absolute value).
 *   It is the FIRST tier pinned across both views — 12px is the smallest honest
 *   value and the small view's own `item` is 6px, so shrinking it would put the
 *   caption back below its own floor.
 *
 * The hairline does NOT shrink in the small view, unlike every other tier — it
 * is the only TIER whose two values are equal in the table below (`first` also
 * carries two identical entries, but its pair is empty: it is the absence of a
 * margin, not a width held across both views). The tiers above
 * shrink because they are made of several pixels to spend; 2px is already the
 * floor at which a gap is still a gap, and 1px on a hairline reads as an
 * antialiasing artifact rather than as a boundary. Note that this is therefore
 * not photographable: with one value in both views no frame can distinguish
 * them, and the property is pinned by the test over `GAP.trace`'s two indices
 * instead (`scripts/tool-row.test.mjs`).
 */
export const GAP: Record<Row["gap"], [string, string]> = {
	first: ["", ""],
	// 32px - §B1's largest tier, and §D1's stated turn boundary. It no longer
	// shrinks in the small view: this tier is what carries the hierarchy, and the
	// 1024 view is not the narrow column the old 16px was compensating for.
	turn: ["mt-8", "mt-8"],
	// 12px - §D1's "inside a turn everything sits on 12px", which is both the step
	// between the two registers (prose and ledger) and between a turn's own blocks.
	item: ["mt-3", "mt-3"],
	// 2px on the 4px ramp, the same step `TraceGroup` composes its lines with.
	trace: ["mt-0.5", "mt-0.5"],
};
