import {
	isEphemeralNestedToolRecord,
	journalOrderRead,
} from "@features/chat/canonical/journal-order";
import {
	type OpenFrameFacts,
	entryRecordKey,
	openFrameCoversHeld,
	openFrameFacts,
} from "@features/chat/canonical/open-frame";
import {
	EMPTY_TRANSCRIPT,
	type TranscriptState,
	applyHistoryPage,
	applyLiveSeed,
	isDurableOwnerRow,
} from "@features/chat/canonical/transcript-reducer";
import {
	type HistoryProjection,
	deliveredHistoryProjection,
} from "@shared/store/paint-cache";
import { mergeCompletionAttention } from "../../../../shared/desktop-session-contract";
import type {
	CanonicalFrontendState,
	DesktopHistoryPage,
	DesktopSessionFrame,
	DesktopStreamCursor,
} from "../../../../shared/desktop-session-contract";
import { seedSubagentPulses } from "./subagent-pulse";

/**
 * A snapshot ALREADY APPLIED, built from the frame a held stream prewarm
 * buffered before the pane mounted.
 *
 * WHY THIS EXISTS. A conversation switch mounted the pane from the paint cache
 * (200 rows, no frontend) and then paid a SECOND full commit when the prewarmed
 * stream's snapshot frame was replayed one microtask + rAF later: commit one
 * paints the seed, the flush folds the snapshot and `routed`/`content` fire on
 * commit two (the open trace measures that second paint as the switch's tail -
 * `~/Library/Logs/local-operator/desktop-interactions.log`, `painted_ms`).
 * When the prewarmed record already holds its snapshot frame, that state is
 * known at mount, so the hook's INITIAL state can be the snapshot's state and
 * the first commit is the one the trace sees.
 *
 * WHAT IT REPRODUCES, EXACTLY. The fold mirrors the snapshot arm of the hook's
 * flush (`use-canonical-session.ts`, `frame.type === "snapshot"`): the durable
 * page is applied over the paint-seeded transcript (`applyHistoryPage` with the
 * snapshot frame's own cursor as the read witness), then the live seed is folded
 * at that cursor (`applyLiveSeed`), and the view fields the snapshot arm
 * publishes are returned beside them. The covered-snapshot arm of the flush
 * keeps the bookkeeping that is not view state (label gaps, walk triggers,
 * diff bindings, page-born ids), so nothing that is not view state is lost.
 *
 * WHAT IT DELIBERATELY REFUSES - every refusal returns `null`, leaving today's
 * replay path byte-for-byte intact:
 *  - a cold or attaching snapshot: their carried readings/metadata are rules
 *    about a PRIOR painted frontend, which this mount does not have;
 *  - a page that is not usable/proving (`cursor_missing`, empty): the snapshot
 *    arm keeps the cached rows and owes a `/history` reconcile, and a seeded
 *    view with `hydrated: false` would repeat that decision outside the flush;
 *  - an unverified identity (frame/payload session ids disagreeing with the
 *    pane's): the snapshot arm would publish `verifiedSessionId: null` and the
 *    pane keeps waiting for its own answer.
 */
export type PrewarmedSnapshotSeed = {
	/** The snapshot frame's own receipt cursor: the state this seed already covers. */
	cursor: DesktopStreamCursor;
	transcript: TranscriptState;
	frontend: CanonicalFrontendState;
	history: DesktopHistoryPage;
	pageProvesHistory: boolean;
	hydrated: boolean;
	cold: boolean;
	attaching: boolean;
	ownerEpoch: string;
	verifiedSessionId: string | null;
	subagentPulses: Record<string, number>;
	/** The projection the page was delivered for (`paintProjectionRef`). */
	deliveredProjection: HistoryProjection | null;
	openFrame: OpenFrameFacts | null;
};

type SnapshotFrame = Extract<DesktopSessionFrame, { type: "snapshot" }>;

/**
 * Parse `data` as a snapshot frame for `sessionId`, or `null`.
 *
 * Identity is checked here, once: the frame's `session_id` AND the frontend
 * snapshot's inner id must both name the pane's session - the same pair the
 * hook's parse step calls `identityVerified`.
 */
/**
 * The last snapshot parse, keyed by the exact `data` string. The mount's peek
 * parses the buffered snapshot (`parsePrewarmedSnapshotFrame`) and the replay's
 * `onEvent` receives the SAME string object a microtask later; this lets the
 * flush reuse the parsed frame instead of paying a second JSON.parse over a
 * ~200 KB payload (agent review round 1, minor).
 */
let lastSnapshotParse: { raw: string; frame: SnapshotFrame | null } | null =
	null;

/** The frame `parsePrewarmedSnapshotFrame` already produced for this exact string. */
export function reusedPrewarmedSnapshotFrame(
	sessionId: string,
	raw: string,
): SnapshotFrame | null {
	const cached = lastSnapshotParse;
	if (cached === null || cached.raw !== raw || cached.frame === null)
		return null;
	return cached.frame.session_id === sessionId ? cached.frame : null;
}

export function parsePrewarmedSnapshotFrame(
	sessionId: string,
	data: string,
): SnapshotFrame | null {
	const cached = lastSnapshotParse;
	if (cached !== null && cached.raw === data) {
		const frame = cached.frame;
		return frame !== null && frame.session_id === sessionId ? frame : null;
	}
	const frame = parseSnapshotFrame(sessionId, data);
	lastSnapshotParse = { raw: data, frame };
	return frame;
}

function parseSnapshotFrame(
	sessionId: string,
	data: string,
): SnapshotFrame | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;
	const frame = parsed as Partial<SnapshotFrame>;
	if (frame.type !== "snapshot") return null;
	if (frame.session_id !== sessionId) return null;
	if (typeof frame.epoch !== "string" || frame.epoch.length === 0) return null;
	if (typeof frame.seq !== "number" || !Number.isSafeInteger(frame.seq))
		return null;
	const payload = frame.payload as
		| { frontend?: { snapshot?: { session_id?: unknown } }; history?: unknown }
		| undefined;
	if (!payload || typeof payload !== "object") return null;
	const innerId = payload.frontend?.snapshot?.session_id;
	if (innerId !== sessionId) return null;
	if (typeof frame.payload?.history?.cursor_missing !== "boolean") return null;
	return frame as SnapshotFrame;
}

/**
 * Whether a snapshot's page is, BY CONTRACT, the journal's durable tail - so a
 * `/history` read on the same open would fetch the same rows a second time.
 *
 * Shared by the flush's snapshot arm (`pageIsPaintedTail` in
 * `use-canonical-session.ts`) and the seed fold (below), one rule read at both
 * places (agent review round 1, MAJOR 2).
 *
 * NOT covered, deliberately, and each still reads: an EMPTY page (the contract's
 * "reconcile through `/history`" signal - today every cold facade, whose state
 * has no `history_cursor`), `cursor_missing`, and the label-gap retry, which is
 * decided separately (`missingLabels`) and does not go through this test.
 */
export function pageIsJournalTail(snapshot: SnapshotFrame["payload"]): boolean {
	return (
		/*
		 * PRESENCE, not string-ness (agent review round 1, F2). The backend merges
		 * `_cold_fields()` into every snapshot, and for a LIVE owner that is
		 * `cold_reason: null` - which is exactly the case whose page is non-empty
		 * and therefore the only one that paid the duplicate. Testing
		 * `typeof === "string"` rejected it. An older backend sends no key at all,
		 * so the key's presence still discriminates versions.
		 */
		"cold_reason" in snapshot &&
		!snapshot.history.cursor_missing &&
		(snapshot.history.entries.length > 0 ||
			// A cold run can spend the entire window on one collapsed span. It
			// still owns the journal tail: read BEFORE it, not a second, differently
			// sized suffix of the same work while the index is building.
			(snapshot.history.condensed === true &&
				(snapshot.history.condensed_state === "streaming" ||
					snapshot.history.condensed_state === "indexed") &&
				!snapshot.history.reconcile &&
				(snapshot.history.collapsed_segments?.length ?? 0) > 0))
	);
}

/** The held rows `pageIsPaintedTail` reads: ids and journal instants. */
export type SnapshotHeldIds = {
	ids: ReadonlySet<string>;
	instants: ReadonlyMap<string, number | null>;
};

/**
 * The held rows a seeded fold may merge over, computed the way the hook's
 * `getHeld` does on the mount's base transcript: durable owner rows that are
 * neither replay-born nor page-born (at mount neither set has anything) and
 * not ephemeral nested tool rows. Instants are null: no base row is page-born.
 */
export function seedHeldFromTranscript(
	transcript: TranscriptState,
): SnapshotHeldIds {
	const ids = new Set<string>();
	const instants = new Map<string, number | null>();
	for (const record of transcript.records) {
		if (
			isDurableOwnerRow(record) &&
			!isEphemeralNestedToolRecord(record, transcript.journalCallOwners)
		) {
			ids.add(record.id);
			instants.set(record.id, null);
		}
	}
	return { ids, instants };
}

/**
 * Whether a snapshot page connects to the held rows, and whether it is a BRIDGE
 * tail - the hook's `pageIsPaintedTail` predicate, extracted so the seed fold
 * and the flush's snapshot arm read ONE rule. `bridgeTail` is true for the
 * disjoint journal-tail page the flush would park in `bridgePage`.
 */
export function snapshotPageIsPaintedTail(
	payload: SnapshotFrame["payload"],
	held: SnapshotHeldIds,
): { paintedTail: boolean; bridgeTail: boolean } {
	const { ids: heldIds, instants: heldInstants } = held;
	const history = payload.history;
	const entries = history.entries;
	const segments = history.collapsed_segments ?? [];
	const isCondensed =
		history.condensed === true && history.condensed_state !== "unsupported";
	const newest = entries.at(-1);
	if (!newest && !(isCondensed && segments.length > 0))
		return { paintedTail: false, bridgeTail: false };
	if (pageIsJournalTail(payload)) {
		if (heldIds.size === 0) return { paintedTail: true, bridgeTail: false };
		const carried = new Set<string>();
		for (const entry of entries) carried.add(entryRecordKey(entry));
		for (const seg of segments) carried.add(seg.id);
		if (
			entries.some((entry) => heldIds.has(entryRecordKey(entry))) ||
			segments.some((seg) => heldIds.has(seg.id))
		)
			return { paintedTail: true, bridgeTail: false };
		// The generation can still be building. Timestamp proximity is not
		// continuity, and a later order install cannot prove overlap.
		if (
			history.has_more &&
			!history.reconcile &&
			(history.journal_generation ||
				(history.journal_order_state &&
					history.journal_order_state !== "unsupported"))
		)
			return { paintedTail: false, bridgeTail: true };
		// A segment-only page with no shared id must still repair a held seam.
		// Timestamp proximity alone cannot connect two sparse cuts.
		return {
			paintedTail:
				!!newest && openFrameCoversHeld(history, heldInstants, carried),
			bridgeTail: false,
		};
	}
	if (!newest) {
		const newestSeg = segments.at(-1);
		return {
			paintedTail: newestSeg !== undefined && heldIds.has(newestSeg.id),
			bridgeTail: false,
		};
	}
	if (newest.id === payload.frontend.snapshot.history_cursor)
		return { paintedTail: false, bridgeTail: false };
	return {
		paintedTail: heldIds.has(entryRecordKey(newest)),
		bridgeTail: false,
	};
}

/**
 * Build the snapshot-applied seed for a prewarmed frame, or `null` when the
 * frame is not seedable (see the refusal list on `PrewarmedSnapshotSeed`).
 *
 * `projection` is what the pane's own subscription asks for; `baseTranscript`
 * is the paint-seeded transcript the snapshot arm would have merged over
 * (`paintSeed`'s transcript, i.e. the cached paint's rows or the empty one).
 */
export function buildPrewarmedSnapshotSeed(input: {
	sessionId: string;
	frame: SnapshotFrame;
	projection: HistoryProjection;
	baseTranscript: TranscriptState;
	/** The pane's own `peerJournalSource` negotiation for this subscription. */
	peerSource: boolean;
	now?: number;
}): PrewarmedSnapshotSeed | null {
	const { sessionId, frame, projection } = input;
	const snapshot = frame.payload;
	if (!snapshot || typeof snapshot !== "object") return null;
	if (snapshot.cold === true || snapshot.attaching === true) return null;
	const snapshotFrontend = snapshot.frontend?.snapshot;
	if (!snapshotFrontend || typeof snapshotFrontend !== "object") return null;
	const history = snapshot.history;
	if (!history || typeof history !== "object") return null;
	if (history.cursor_missing) return null;
	const pageProvesHistory =
		history.entries.length > 0 || (history.collapsed_segments?.length ?? 0) > 0;
	if (!pageProvesHistory) return null;
	const cursor: DesktopStreamCursor = { epoch: frame.epoch, seq: frame.seq };
	const base = input.baseTranscript ?? EMPTY_TRANSCRIPT;
	// The snapshot arm's page flags, mirrored (agent review round 1, MAJOR 2): the
	// page is bridged when the flush's own `pageIsPaintedTail` would park it in
	// `bridgePage` (disjoint journal tail over held rows), and the peer lane is
	// the pane's declared negotiation (`streamDeclaredNow()` at flush time is the
	// adopted subscription's `peerDeclared`, the same value `wanted.peerJournalSource`
	// carried into the prewarm).
	const pageClaim = snapshotPageIsPaintedTail(
		snapshot,
		seedHeldFromTranscript(base),
	);
	// The snapshot fold, in the order the flush applies it: the durable page over
	// the painted rows (authoritative, the frame's own cursor as read witness),
	// then the live seed at that cursor.
	let transcript = applyHistoryPage(base, history, {
		expandingSpans: new Map(),
		authoritative: true,
		orderRead: journalOrderRead(base),
		bridgeTail: pageClaim.bridgeTail,
		peerSource: input.peerSource,
		readWitness: cursor,
	});
	transcript = applyLiveSeed(
		transcript,
		snapshotFrontend,
		input.now ?? Date.now(),
		cursor,
		{
			ownerAuthority:
				Boolean(snapshot.frontend.epoch) &&
				snapshot.frontend.epoch === snapshotFrontend.epoch,
		},
	);
	const frontend: CanonicalFrontendState = {
		...snapshotFrontend,
		attention: mergeCompletionAttention(
			undefined,
			snapshotFrontend.attention,
			sessionId,
		),
	};
	return {
		cursor,
		transcript,
		frontend,
		history,
		pageProvesHistory,
		hydrated: true,
		cold: false,
		attaching: false,
		ownerEpoch: snapshot.frontend.epoch,
		verifiedSessionId: sessionId,
		subagentPulses: seedSubagentPulses(snapshotFrontend.live_events),
		deliveredProjection: deliveredHistoryProjection(history, projection),
		openFrame: openFrameFacts(history),
	};
}

/**
 * Whether an arriving snapshot frame is the one the mount seed already applied.
 *
 * ONLY for the connection that ADOPTED the prewarmed stream (`adoptedCursor` is
 * set from the prewarm decision, never from the seed alone): a later connection
 * that had to open its own stream has no relation to the seed's cursor and must
 * fold its snapshot normally. Same epoch, at or below the seed's sequence: the
 * seed IS the state at that watermark (`seq <=` because a snapshot is the state
 * AT its seq, and the existing frame guard already refuses `<` unless equal is
 * allowed - this closes the equal case the guard admits).
 */
export function prewarmedSnapshotCovered(
	adoptedCursor: DesktopStreamCursor | null,
	frame: { epoch: string; seq: number },
): boolean {
	return (
		adoptedCursor !== null &&
		frame.epoch === adoptedCursor.epoch &&
		Number.isSafeInteger(frame.seq) &&
		frame.seq <= adoptedCursor.seq
	);
}
