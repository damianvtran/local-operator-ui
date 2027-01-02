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
import { takePreparsedSnapshotFrame } from "../api/local-operator/snapshot-preparse";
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
 * WHAT IT DELIBERATELY REFUSES - every refusal returns a labelled reason,
 * leaving today's replay path byte-for-byte intact:
 *  - a page that is not usable/proving (`cursor_missing`, empty): the snapshot
 *    arm keeps the cached rows and owes a `/history` reconcile, and a seeded
 *    view with `hydrated: false` would repeat that decision outside the flush;
 *  - a snapshot without a frontend/history payload to fold.
 *
 * COLD AND ATTACHING SNAPSHOTS ARE SEEDED (perf/switch-click-cost). They used
 * to be refused because their carried readings/metadata are rules about a PRIOR
 * painted frontend - but the flush arm itself applies them to a first connection
 * with no prior frontend (only the paint seed's `cachedFrontend` as the metadata
 * witness, and the paint's busy claim kept while `cold && attaching`), so the
 * seed mirrors that arm exactly: `ownerAuthority` is withdrawn for a cold or
 * attaching snapshot, the metadata carry reads the paint seed's cached frontend,
 * `attaching` is published only for `cold && attaching` (as the fold does), and
 * `cachedFrontend`/`paintBusy` behave as they do there. The live trace showed
 * these were the snapshots a prewarmed switch was refusing to seed from while
 * the replay then folded them one commit later.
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
	/** Whether `frontend` carries readings kept from a prior frontend (flush parity). */
	contextCarried: boolean;
	/** The paint's busy claim kept while `cold && attaching`, as the fold keeps it. */
	paintBusy: boolean;
	/** The paint seed's cached frontend, retained only while `cold && attaching`. */
	cachedFrontend: CanonicalFrontendState | null;
	ownerEpoch: string;
	verifiedSessionId: string | null;
	subagentPulses: Record<string, number>;
	/** The projection the page was delivered for (`paintProjectionRef`). */
	deliveredProjection: HistoryProjection | null;
	openFrame: OpenFrameFacts | null;
};

/**
 * The one-label refusal reasons the open trace prints as `seedReason=` when a
 * mount has no prewarmed snapshot seed. Closed vocabulary: peek reasons come
 * from `stream-prewarm-seam`, the rest are decided here or at the read site.
 */
export type PrewarmSeedRefusal =
	| "no-record"
	| "adopted"
	| "ended"
	| "delta-resume"
	| "no-snapshot"
	| "buffer-prefix"
	| "bad-frame"
	| "negotiation"
	| "cursor"
	| "parse"
	| "no-frontend"
	| "no-history"
	| "cursor-missing"
	| "page-empty";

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
	if (cached !== null && cached.raw === raw && cached.frame !== null) {
		return cached.frame.session_id === sessionId ? cached.frame : null;
	}
	/*
	 * A snapshot the prewarm path already parsed off the window thread
	 * (`snapshot-preparse.ts`) is the replay's frame for this exact string: the
	 * value is the worker's own `JSON.parse` result, so the replay's handler
	 * sees the same object it would have parsed inline. Same session guard the
	 * cached branch applies; a miss falls through to the inline `JSON.parse`.
	 */
	const preparsed = takePreparsedSnapshotFrame(raw);
	if (preparsed === null) return null;
	const frame = preparsed.frame;
	if (frame === null || typeof frame !== "object") return null;
	const candidate = frame as SnapshotFrame;
	return candidate.session_id === sessionId ? candidate : null;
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
	/*
	 * THE PRE-PARSED FRAME FIRST: a snapshot that landed in the renderer while
	 * the prewarm waited was parsed off the window thread as it arrived
	 * (`snapshot-preparse.ts`). Validating that value is the same check the
	 * inline parse applies to its own result, minus the `JSON.parse` the click
	 * task used to pay; with no cached parse (no Worker, small frame, not yet
	 * arrived) the inline path runs byte-for-byte as before.
	 */
	const preparsed = takePreparsedSnapshotFrame(data);
	const frame =
		preparsed === null
			? parseSnapshotFrame(sessionId, data)
			: validateSnapshotFrame(sessionId, preparsed.frame);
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
	return validateSnapshotFrame(sessionId, parsed);
}

function validateSnapshotFrame(
	sessionId: string,
	parsed: unknown,
): SnapshotFrame | null {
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
	// The flush arm folds a snapshot whose frontend omits the id (an older
	// projection over the scoped stream) with `identityVerified: false`; the
	// seed mirrors that tolerance and publishes `verifiedSessionId: null` for it.
	if (innerId !== undefined && innerId !== sessionId) return null;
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
 * THE CHEAP, PRE-FOLD SEED CHECKS: a snapshot frame whose payload cannot seed a
 * pane whatever the transcript holds.
 *
 * ONE RULE, TWO READERS. `tryBuildPrewarmedSnapshotSeed` returns the label so
 * the open trace can print why a mount had no seed; the click's
 * `deliveredPrewarmedSnapshotProof` asks whether the seed will be built at all
 * (see that function for why the composer's unlock is tied to it). A second
 * spelling of these checks would be a way for the proof to vouch for a frame
 * the seed then refuses.
 */
export function snapshotSeedRefusal(
	frame: SnapshotFrame,
):
	| "parse"
	| "no-frontend"
	| "no-history"
	| "cursor-missing"
	| "page-empty"
	| null {
	const snapshot = frame.payload;
	if (!snapshot || typeof snapshot !== "object") return "parse";
	const snapshotFrontend = snapshot.frontend?.snapshot;
	if (!snapshotFrontend || typeof snapshotFrontend !== "object")
		return "no-frontend";
	const history = snapshot.history;
	if (!history || typeof history !== "object") return "no-history";
	if (history.cursor_missing) return "cursor-missing";
	const pageProvesHistory =
		history.entries.length > 0 || (history.collapsed_segments?.length ?? 0) > 0;
	if (!pageProvesHistory) return "page-empty";
	return null;
}

/**
 * WHETHER A DELIVERED PREWARM SNAPSHOT CAN STAND AS PROOF THAT THIS SESSION IS
 * LIVE, and the session it names when it can (`null` otherwise).
 *
 * WHY THE VALIDATION WINDOW MAY BE SKIPPED ON THIS PROOF (the click path passes
 * it to `openSession`). The window exists to keep the composer shut until the
 * conversation is confirmed to exist; a prewarm record's buffered snapshot is
 * that confirmation, already in the renderer before the click. But the composer
 * unblocks in the same render that mounts the pane, so the confirmation has to
 * be the one the pane will PAINT from: the frame must parse and name this exact
 * session (identity and shape, `parsePrewarmedSnapshotFrame`), and the seed's
 * own pre-fold checks must accept it (`snapshotSeedRefusal`) - frontend,
 * history, an un-missing cursor, a page that proves rows. A frame the seed
 * would refuse is left to the replay fold, and the window stays open exactly as
 * it does today.
 *
 * THE PARSE IS CACHED. `parsePrewarmedSnapshotFrame` records its result in
 * `lastSnapshotParse`, so the pane's mount seed read (same `data` string, same
 * click task) reuses this parse and pays no second `JSON.parse`.
 */
export function deliveredPrewarmedSnapshotProof(
	sessionId: string,
	data: string,
): string | null {
	const frame = parsePrewarmedSnapshotFrame(sessionId, data);
	if (frame === null) return null;
	return snapshotSeedRefusal(frame) === null ? sessionId : null;
}

/**
 * Build the snapshot-applied seed for a prewarmed frame, or `null` when the
 * frame is not seedable (see the refusal list on `PrewarmedSnapshotSeed`).
 *
 * `projection` is what the pane's own subscription asks for; `baseTranscript`
 * is the paint-seeded transcript the snapshot arm would have merged over
 * (`paintSeed`'s transcript, i.e. the cached paint's rows or the empty one).
 */
export function tryBuildPrewarmedSnapshotSeed(input: {
	sessionId: string;
	frame: SnapshotFrame;
	projection: HistoryProjection;
	baseTranscript: TranscriptState;
	/** The pane's own `peerJournalSource` negotiation for this subscription. */
	peerSource: boolean;
	/** The paint seed's cached frontend (the cold/attaching metadata carry witness). */
	cachedFrontend?: CanonicalFrontendState | null;
	/** The paint seed's busy claim (`paintSeed`'s `busy`), kept while `cold && attaching`. */
	paintBusy?: boolean;
	now?: number;
}): { seed: PrewarmedSnapshotSeed } | { refusal: PrewarmSeedRefusal } {
	const { sessionId, frame, projection } = input;
	const preFoldRefusal = snapshotSeedRefusal(frame);
	if (preFoldRefusal !== null) return { refusal: preFoldRefusal };
	const snapshot = frame.payload;
	const snapshotFrontend = snapshot.frontend?.snapshot;
	const history = snapshot.history;
	const pageProvesHistory =
		history.entries.length > 0 || (history.collapsed_segments?.length ?? 0) > 0;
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
	const cold = snapshot.cold === true;
	// The flush publishes `attaching` only for `cold && attaching` (the durable
	// cold facade that still has a dial in flight), never for a bare flag.
	const coldAttaching = cold && snapshot.attaching === true;
	// The snapshot fold, in the order the flush applies it: the durable page over
	// the painted rows (authoritative, the frame's own cursor as read witness),
	// then the live seed at that cursor. `ownerAuthority` mirrors the arm: a
	// cold/attaching snapshot is the DURABLE reading and never the live owner.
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
				!cold &&
				snapshot.attaching !== true &&
				Boolean(snapshot.frontend.epoch) &&
				snapshot.frontend.epoch === snapshotFrontend.epoch,
		},
	);
	// The fold's carrying rules, with the prior frontend a fresh mount has: none
	// for the occupancy reading (`subordinateOccupancy` yields nothing without
	// one, so `contextCarried` is false), the paint seed's cached frontend for
	// the cold metadata carry (the third argument the fold reads).
	const carriedReading = subordinateOccupancy(
		null,
		snapshotFrontend,
		cold || snapshot.attaching === true,
	);
	const carriedMetadata = subordinateColdMetadata(
		input.cachedFrontend ?? null,
		snapshotFrontend,
		coldAttaching,
	);
	const frontend: CanonicalFrontendState = {
		...snapshotFrontend,
		...carriedReading,
		...carriedMetadata,
		attention: mergeCompletionAttention(
			undefined,
			snapshotFrontend.attention,
			sessionId,
		),
	};
	return {
		seed: {
			cursor,
			transcript,
			frontend,
			history,
			pageProvesHistory,
			hydrated: true,
			cold,
			attaching: coldAttaching,
			contextCarried: Object.keys(carriedReading).length > 0,
			paintBusy:
				coldAttaching && snapshotFrontend.streaming !== true
					? input.paintBusy === true
					: false,
			cachedFrontend: coldAttaching ? (input.cachedFrontend ?? null) : null,
			ownerEpoch: snapshot.frontend.epoch,
			// Identity proof, as the flush's `source.identityVerified` computes it:
			// both the frame's and the frontend's own id must name this session.
			verifiedSessionId:
				frame.session_id === sessionId &&
				snapshotFrontend.session_id === sessionId
					? sessionId
					: null,
			subagentPulses: seedSubagentPulses(snapshotFrontend.live_events),
			deliveredProjection: deliveredHistoryProjection(history, projection),
			openFrame: openFrameFacts(history),
		},
	};
}

/**
 * Build the snapshot-applied seed for a prewarmed frame, or `null` when the
 * frame is not seedable. Kept as the terse form for callers that only need the
 * seed; `tryBuildPrewarmedSnapshotSeed` carries the refusal label the open
 * trace prints.
 */
export function buildPrewarmedSnapshotSeed(
	input: Parameters<typeof tryBuildPrewarmedSnapshotSeed>[0],
): PrewarmedSnapshotSeed | null {
	const built = tryBuildPrewarmedSnapshotSeed(input);
	return "seed" in built ? built.seed : null;
}

/**
 * Readings a cold/attaching snapshot must not walk back - the same
 * `subordinateOccupancy` / `subordinateColdMetadata` pair the flush's snapshot
 * arm applies (moved here so the seed fold and the flush read ONE rule).
 */
export function subordinateOccupancy(
	painted: CanonicalFrontendState | null | undefined,
	incoming: CanonicalFrontendState,
	subordinate: boolean,
): Partial<CanonicalFrontendState> {
	if (!subordinate || !painted) return {};
	const before = painted.context_tokens;
	if (typeof before !== "number" || !Number.isFinite(before) || before <= 0)
		return {};
	const after = incoming.context_tokens;
	if (typeof after === "number" && Number.isFinite(after) && after >= before)
		return {};
	return {
		context_tokens: before,
		context_is_estimate:
			painted.context_is_estimate ?? incoming.context_is_estimate,
		context_window: painted.context_window ?? incoming.context_window,
		// NULL, not the incoming receipt: a number carried beside a receipt from
		// another reading would state the pair two ways. The field is nullable
		// for exactly this "we have the count, not its receipt" case.
		last_usage: painted.last_usage ?? null,
	};
}

/** Header and composer metadata fields a cold/attaching snapshot may emit as blank `""`. */
const COLD_ATTACHING_STRING_FIELDS = [
	"cwd",
	"conversation_title",
	"active_agent",
	"active_team",
	"goal",
] as const;

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

export function subordinateColdMetadata(
	prior: CanonicalFrontendState | null | undefined,
	incoming: CanonicalFrontendState,
	subordinate: boolean,
): Partial<CanonicalFrontendState> {
	if (!subordinate || !prior) return {};
	const carried: Partial<CanonicalFrontendState> = {};
	for (const key of COLD_ATTACHING_STRING_FIELDS) {
		if (nonEmptyString(incoming[key]) !== null) continue;
		const prev = nonEmptyString(prior[key]);
		if (prev !== null) carried[key] = prev;
	}
	if (nonEmptyString(incoming.approval_mode) === null) {
		const prevMode = nonEmptyString(prior.approval_mode);
		if (prevMode !== null) {
			carried.approval_mode = prevMode;
			if (nonEmptyString(incoming.approval_provenance) === null) {
				const prevProv = nonEmptyString(prior.approval_provenance);
				if (prevProv !== null) carried.approval_provenance = prevProv;
			}
			if (nonEmptyString(incoming.approval_global_mode) === null) {
				const prevGlobal = nonEmptyString(prior.approval_global_mode);
				if (prevGlobal !== null) carried.approval_global_mode = prevGlobal;
			}
		}
	}
	return carried;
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
