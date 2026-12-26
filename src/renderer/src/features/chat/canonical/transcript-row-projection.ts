import { type SentAsk, withAskReplies } from "./inline-asks";
import type { TranscriptRecord } from "./transcript-reducer";
import {
	type Row,
	type TurnRun,
	buildRows,
	carryRowBuildFacts,
} from "./transcript-rows";
import { windowTopRun } from "./turn-collapse-model";

export type TranscriptRows = {
	records: TranscriptRecord[];
	/** Acceptance can reclassify a receipt without a single journal change. */
	sent?: SentAsk;
	forkedAt?: number;
	/** Reader-only rows; raw identity above still proves a streaming prefix. */
	shown: TranscriptRecord[];
	rows: Row[];
	/**
	 * `shown.some(row => row.kind === "ask_response")`, carried across the
	 * streaming fast path (whose assistant tail cannot be one) so the pane's
	 * `askLayout` memo does not rescan the whole window on every token.
	 */
	hasAskResponse: boolean;
	/** Shared only by projections that differ in the streaming tail alone. */
	turnPartition: { top?: { size: number; run: TurnRun | null } };
};

/**
 * A painted, still-streaming assistant at the very end cannot close a cycle,
 * change an earlier answer's election, or move a gap — PROVIDED it already
 * carried visible (non-whitespace) prose on the previous tick. Requiring
 * `.trim()` on both `tail.text` and `prior.record.text` ensures that when a
 * streaming row transitions from whitespace-only (`"\n"`, `"   "`) to its first
 * visible character, the fast path yields to `buildRows` so `prominentProse`
 * flips cleanly from the previous message to the new one on that exact frame;
 * on every subsequent token once visible text exists, `prominentProse` cannot
 * move and the O(1) patch stays sound. Prove the entire prefix by immutable
 * record identity, INCLUDING records that paint no row: a late correction there
 * can change the turn boundary. This leaves one cheap array comparison and a
 * shallow row copy instead of rebuilding the id map and electing every turn in
 * loaded history on each token.
 */
export function projectTranscriptRows(
	records: TranscriptRecord[],
	previous: TranscriptRows | null,
	sent?: SentAsk,
	forkedAt?: number,
): TranscriptRows {
	const tail = records.at(-1);
	const prior = previous?.rows.at(-1);
	if (
		previous &&
		previous.sent === sent &&
		previous.forkedAt === forkedAt &&
		previous.records.length === records.length &&
		tail?.kind === "assistant" &&
		tail.streaming &&
		tail.text.trim() &&
		prior?.record.kind === "assistant" &&
		prior.record === previous.records.at(-1) &&
		prior.record.streaming &&
		prior.record.text.trim() &&
		prior.record.id === tail.id
	) {
		let i = 0;
		while (i < records.length - 1 && records[i] === previous.records[i]) i++;
		if (i === records.length - 1) {
			const rows = previous.rows.slice();
			if (prior.record !== tail)
				rows[rows.length - 1] = { ...prior, record: tail };
			// No need to classify a single older Ask on a streaming tick.
			let shown = records;
			if (previous.shown !== previous.records) {
				shown = previous.shown.slice();
				shown[shown.length - 1] = tail;
			}
			// The fast path's precondition (streaming assistant with visible text on
			// both sides, identical prefix) is exactly the case where no span or
			// election fact can move, so the build facts carry to the new row array
			// and the next structural change rebuilds only the changed span.
			carryRowBuildFacts(previous.rows, rows, shown);
			return {
				records,
				sent,
				forkedAt,
				shown,
				rows,
				hasAskResponse: previous.hasAskResponse,
				turnPartition: previous.turnPartition,
			};
		}
	}
	const shown = withAskReplies(records, sent);
	return {
		records,
		sent,
		forkedAt,
		shown,
		rows: buildRows(shown, previous?.rows ?? [], forkedAt),
		hasAskResponse: shown.some((row) => row.kind === "ask_response"),
		turnPartition: {},
	};
}

/**
 * The pane queries the run under its raw window edge after resolving its
 * mounted anchor. Cache only the indices and ids, never the old prose. A
 * widen/restore can move that edge on the same token, and an interrupted
 * render may resume with a different partition, so both keys matter.
 */
export function topRunOf(
	{ rows, turnPartition }: TranscriptRows,
	size: number,
): TurnRun | null {
	if (turnPartition.top?.size !== size) {
		turnPartition.top = { size, run: windowTopRun(rows, size) };
	}
	return turnPartition.top.run;
}
