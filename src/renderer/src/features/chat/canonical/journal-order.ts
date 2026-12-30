import type { DesktopHistoryPage } from "../../../../../shared/desktop-session-contract";
import type { TranscriptRecord, TranscriptState } from "./transcript-reducer";

/** Raw entry identity and position; canonical tool/supplement ids can differ. */
export type JournalPosition = {
	sourceEntryId?: string;
	journalSeq?: number;
	journalGeneration?: string;
	/**
	 * The row this one ARRIVED behind, stamped once (`stampArrival`) and carried
	 * across record rebuilds. A provisional slot resolved transitively to the
	 * first placed row - not a fabricated own entry coordinate, not a timestamp.
	 */
	sourceAdmissionAnchor?: string;
	/** Stable predecessor at admission when the paint anchor is a reusable slot. */
	sourceAdmissionProofFallback?: string;
	/**
	 * The row this one was LOADED IN FRONT OF: set by a continuation page
	 * (`applyHistoryPage`'s `pagedBefore`) on the rows it adds, naming the row that
	 * was at the top of the transcript when the page merged.
	 *
	 * WHY A SECOND ANCHOR. `sourceAdmissionAnchor` can only say "after": it is the
	 * live arrival fact, and a live row does arrive after what is on screen. A
	 * `before_id` page is the opposite fact - every row in it is older than every
	 * row the reader holds, because `before_id` is exclusive and is the reader's own
	 * cursor - and when the owner's index is still building (a long journal that
	 * keeps growing, `desktop_sessions.py::_journal_page`) that page carries no
	 * `journal_seq`. Stamped as an arrival, it ranked BEHIND the newest placed row
	 * and painted yesterday below this afternoon until the correction landed (the
	 * 2026-10-26 report, `scripts/reconnect-page-gap.test.mjs`). It only places a
	 * row that has no coordinate yet.
	 *
	 * THE INVARIANT THAT MAKES "AN OWN COORDINATE ALWAYS WINS" TRUE: a row that
	 * carries `sourcePrecedes` carries NO `sourceAdmissionAnchor` - it was
	 * loaded, not admitted, so `stampArrival` never stamps one and strips any it
	 * finds. The arrival anchor is what `gapSafeCoordinates` walks before it lets a
	 * row use its coordinate. A continuation row stamped as "arrived behind the
	 * tail" was a false fact. After a domain rotation the old tail rows were
	 * re-stamped behind the continuation rows, which closed a loop (y0 -> t5 ->
	 * t4 -> y3 -> ... -> y0). Every row on a loop then stayed coordinate-less for
	 * good, even once each carried a current `journal_seq` (review round 1
	 * R1-M1). Keep both anchors from ever living on one row.
	 */
	sourcePrecedes?: string;
	/** An interior page established this merge slot before order facts were available. */
	sourceBridge?: true;
};
export type SourceCoordinate = { entryId: string; seq: number };
/** A dispatch witness, not another source revision or an ordering of domains. */
export type JournalOrderRead = {
	revision: number;
	demand: TranscriptState["orderDemand"];
};
export const journalOrderRead = (state: TranscriptState): JournalOrderRead => ({
	revision: currentOrderRevision(state),
	demand: state.orderDemand,
});
export const isJournalOrdinal = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const ordinal = isJournalOrdinal;

// Coordinates are comparable only within a generation. Across a rewrite the
// old stamp witnesses membership in the held journal, never a numeric rank.
// A disjoint snapshot and the pages inserted before it supply the same
// membership evidence while the journal is still building its first index.
const heldPosition = (
	record: TranscriptRecord,
	generation: string | undefined,
) =>
	(record.journalGeneration !== undefined &&
		record.journalGeneration !== generation &&
		ordinal(record.journalSeq)) ||
	(record.sourceBridge === true && !ordinal(record.journalSeq));

const LIVE_ONLY_ID = /^(?:local|notice|retry|subagent|compaction):/;
/** Renderer-minted projections with no owner position under this identity. */
export const isLiveOnlyId = (id: string): boolean => LIVE_ONLY_ID.test(id);

const EPHEMERAL_NESTED_TOOL_CALL_RE = /^(.+):([0-9a-f]{32})$/;
/**
 * Extract the outer call id from a live nested `eval` sub-call id
 * (`<outer_call_id>:<32-lowercase-hex>`, emitted by `harness/loop.py`).
 * Returns `null` for ordinary tool call ids (including `compose:N`).
 */
export const outerToolCallId = (toolCallId: string): string | null => {
	const match = EPHEMERAL_NESTED_TOOL_CALL_RE.exec(toolCallId);
	return match && match[1].length > 0 ? match[1] : null;
};

/**
 * Whether `record` is an ephemeral live nested `eval` sub-call that has no
 * durable row in `transcript.jsonl`.
 *
 * Ordinary `tool()` calls executed inside `eval` stream live
 * `tool_execution_start`/`end` events under `<outer_call_id>:<32-hex>` and are
 * never persisted as journal entries, so they never receive `sourceEntryId` or
 * `journalSeq`. Durable nested `write`/`edit` diff bindings
 * (`tool_call_diff_binding_v1`) DO persist and carry `sourceEntryId`,
 * `journalSeq`, `captureOnly`, `diffFull`, or `diff`, so they are excluded.
 */
export const isEphemeralNestedToolRecord = (
	record: TranscriptRecord,
	callOwners?: ReadonlyMap<string, string>,
): boolean =>
	record.kind === "tool" &&
	outerToolCallId(record.toolCallId) !== null &&
	record.sourceEntryId === undefined &&
	!ordinal(record.journalSeq) &&
	record.captureOnly !== true &&
	record.diffFull == null &&
	record.diff == null &&
	!callOwners?.has(record.toolCallId);

/**
 * Whether `record` is a live nested `eval` sub-call that has no durable journal
 * coordinate yet — either an ordinary ephemeral sub-call OR a live nested
 * `write`/`edit` before its `tool_call_diff_binding_v1` history entry binds
 * `sourceEntryId`. Arrival chains skip these so they never block downstream
 * durable rows from using their real `journal_seq`.
 */
export const isUnboundNestedToolRecord = (
	record: TranscriptRecord,
	callOwners?: ReadonlyMap<string, string>,
): boolean =>
	record.kind === "tool" &&
	outerToolCallId(record.toolCallId) !== null &&
	record.sourceEntryId === undefined &&
	!ordinal(record.journalSeq) &&
	!callOwners?.has(record.toolCallId);

/**
 * Whether `record` is a live-only projection with no durable journal position
 * of its own (`isLiveOnlyId` or an ephemeral nested `eval` tool call).
 */
export const isLiveOnlyRecord = (
	record: TranscriptRecord,
	callOwners?: ReadonlyMap<string, string>,
): boolean =>
	isLiveOnlyId(record.id) || isEphemeralNestedToolRecord(record, callOwners);

/**
 * Busy work can still enter before the echo after the press. Read its final
 * predecessor when it registers or first gets a position, not on each live
 * insertion: streaming the old turn must not keep replacing the user row.
 * A still-held sibling can drain in either order, so is never a proof gap.
 */
export function sendPredecessor(
	state: TranscriptState,
	before = state.records.length,
) {
	if (!state.journalMode) return undefined;
	for (let index = before - 1; index >= 0; index--) {
		const row = state.records[index];
		if (
			(row.kind === "user" && row.provisional) ||
			isLiveOnlyId(row.id) ||
			isReusableComposeId(row.id) ||
			isUnboundNestedToolRecord(row, state.journalCallOwners)
		)
			continue;
		return row.id;
	}
	return undefined;
}

/** Compose slots repeat across steps; only a promoted call id names the call. */
export const isReusableComposeId = (id: string): boolean =>
	id.startsWith("tool:compose:");

/**
 * The domain is equality-only. Only an authoritative snapshot/reconcile may
 * install a different domain; all outstanding reads then lose their revision.
 * Missing fields (old backend/building index) do not erase proven coordinates.
 */
export function receiveJournalOrder(
	initialState: TranscriptState,
	page: Pick<
		DesktopHistoryPage,
		| "journal_generation"
		| "journal_order_state"
		| "journal_ordinals"
		| "reconcile"
	>,
	rows: Array<Record<string, unknown>>,
	authoritative: boolean,
	read?: JournalOrderRead,
	options: { peer?: boolean } = {},
): TranscriptState {
	let state = initialState;
	const generation = page.journal_generation;
	/*
	 * THE EXPLICIT RECONCILE CORRECTION (docs/DESKTOP_API.md, the purpose table):
	 * an answer that carries `reconcile` deliberately carries no joinable facts,
	 * and the contract is one-directional — "the generation rides the answer so
	 * the client knows a re-read is owed, not as an authority to install". So
	 * this branch records the debt and RETURNS, before the mismatch and install
	 * blocks any answer could reach: an `unavailable` + `reconcile` + generation
	 * answer (a lookup under a rebuilt source) must never move this transcript's
	 * domain, and the one coalesced authoritative read the repair loop owes is
	 * what settles it (a claimed domain becomes the wanted generation; a bare
	 * correction stays the generic demand). The repeat guard keeps an identical
	 * correction from minting a new demand object: demand IDENTITY is the repair
	 * loop's wake currency ("a distinct ready fact, including a generic
	 * correction, earns a fresh sweep") and a byte-identical repeat is not a new
	 * fact. `journalMode` activates because the source CAN carry facts — it just
	 * did not join this answer — which is the same reading of building/unavailable
	 * states the no-generation branch below applies.
	 */
	if (page.reconcile === true) {
		const wanted =
			typeof generation === "string" && generation.length > 0
				? generation
				: undefined;
		if (state.orderNeedsReconcile && state.orderWantedGeneration === wanted)
			return state.journalMode ? state : { ...state, journalMode: true };
		return {
			...state,
			journalMode: true,
			orderNeedsReconcile: true,
			orderWantedGeneration: wanted,
			orderDemand: wanted !== undefined ? { generation: wanted } : {},
		};
	}
	if (typeof generation !== "string" || generation.length === 0) {
		return page.journal_order_state &&
			page.journal_order_state !== "unsupported" &&
			!state.journalMode
			? { ...state, journalMode: true }
			: state;
	}
	// A fresh authority resolves the demand present when it was dispatched,
	// even if that demand named an obsolete domain. A different ready wake
	// arriving DURING the read owns a different object and stays owed. Domain
	// strings remain opaque equality tokens; no lexical freshness is inferred.
	if (
		authoritative &&
		page.journal_order_state === "ready" &&
		read &&
		state.orderNeedsReconcile &&
		state.orderDemand === read.demand
	)
		state = {
			...state,
			orderNeedsReconcile: false,
			orderWantedGeneration: undefined,
			orderDemand: undefined,
		};
	if (generation !== state.journalGeneration && !authoritative) {
		return state.orderNeedsReconcile &&
			state.orderWantedGeneration === generation
			? state
			: {
					...state,
					orderNeedsReconcile: true,
					orderWantedGeneration: generation,
					orderDemand: { generation },
				};
	}
	let next = state.journalMode ? state : { ...state, journalMode: true };
	if (generation !== state.journalGeneration) {
		next = {
			...state,
			journalMode: true,
			journalGeneration: generation,
			orderRevision: (state.orderRevision ?? 0) + 1,
			journalPositions: new Map(),
			// Only the dispatch witness above can settle debt. A generation match
			// does not say whether a generic or same-domain wake raced this read.
			orderNeedsReconcile: state.orderNeedsReconcile,
			orderWantedGeneration: state.orderWantedGeneration,
			orderDemand: state.orderDemand,
		};
		/*
		 * PEER: EVERY LOADED BODY WAS READ UNDER THE DOMAIN BEING REPLACED.
		 *
		 * A generation is equality-only, and a rewrite/full-rebuild/cache loss
		 * remints it: the rows on screen were projected from the old journal, so
		 * under the new domain their text is suspect until a same-generation body
		 * read re-admits them one by one (docs/DESKTOP_API.md: "stale-domain
		 * loaded bodies remain payload-owed"; the rotate case of the assessment's
		 * proof matrix: "old bodies remain owed; only fresh g1 bodies +
		 * coordinates atomically release them"). The debt is stamped on RAW ids,
		 * not on records, so it never relabels anything it owes. A proven absence
		 * under the old domain dies with that domain too - the new one has not
		 * spoken yet.
		 */
		if (options.peer === true) {
			const revision = (state.orderRevision ?? 0) + 1;
			const owed = new Map<string, number>();
			for (const record of state.records) {
				// Condensed placeholders are server projections, not raw durable bodies
				// fetchable by `payload` lookup under a synthetic `seg-span:` key.
				const id =
					record.kind === "collapsed_segment"
						? null
						: (record.sourceEntryId ??
							(record.kind === "tool" || record.kind === "supplement"
								? null
								: record.id));
				if (typeof id === "string" && id.length > 0 && id.length <= 128)
					owed.set(id, revision);
			}
			next = {
				...next,
				...(owed.size > 0 ? { journalBodyOwed: owed } : {}),
				journalSourceVoid: undefined,
			};
		}
	}
	let positions = next.journalPositions ?? new Map<string, SourceCoordinate>();
	const previousPositions = positions;
	const put = (key: string, entryId: string, seq: unknown) => {
		if (!ordinal(seq)) return;
		const previous = positions.get(key);
		// Supplement versions normalize to one anchor key. A late descriptor for
		// an older version cannot regress that block's own entry coordinate.
		if (previous && previous.seq >= seq) return;
		if (positions === previousPositions) positions = new Map(positions);
		positions.set(key, { entryId, seq });
	};
	for (const [id, seq] of Object.entries(page.journal_ordinals ?? {}))
		put(id, id, seq);
	for (const row of rows) {
		if (typeof row.id !== "string") continue;
		put(row.id, row.id, row.journal_seq);
		if (row.role === "tool" && typeof row.tool_call_id === "string")
			put(`tool:${row.tool_call_id}`, row.id, row.journal_seq);
		if (typeof row.anchor === "string")
			put(`supplement:${row.anchor}`, row.id, row.journal_seq);
	}
	if (positions !== previousPositions)
		next = { ...next, journalPositions: positions };
	return next;
}

/**
 * Track causal ownership from the actual message payload, never its clock.
 *
 * Records, per call id, the assistant row that owns it AND the call's index in
 * that row's `tool_calls`. The index is the sibling order the journal commits
 * (results are persisted in slot order, `harness/loop.py::_execute_batch`
 * extends `results` by slot, not by completion), so an unplaced call row can be
 * ranked where its committed twin will land even when parallel calls START or
 * END in another order - which is what makes the live order equal the committed
 * one without a per-block sequence on the wire.
 */
export function rememberJournalCalls(
	state: TranscriptState,
	message: Record<string, unknown>,
): TranscriptState {
	if (
		!state.journalMode ||
		typeof message.id !== "string" ||
		!Array.isArray(message.tool_calls)
	)
		return state;
	let owners = state.journalCallOwners ?? new Map<string, string>();
	let slots = state.journalCallSlots ?? new Map<string, number>();
	const ownersBefore = owners;
	const slotsBefore = slots;
	(message.tool_calls as Array<Record<string, unknown>>).forEach(
		(call, slot) => {
			if (!call || typeof call.id !== "string") return;
			if (owners.get(call.id) !== message.id) {
				if (owners === ownersBefore) owners = new Map(owners);
				owners.set(call.id, message.id as string);
			}
			if (slots.get(call.id) !== slot) {
				if (slots === slotsBefore) slots = new Map(slots);
				slots.set(call.id, slot);
			}
		},
	);
	return owners === ownersBefore && slots === slotsBefore
		? state
		: { ...state, journalCallOwners: owners, journalCallSlots: slots };
}

/**
 * Stamp every UNPLACED row with the row it ARRIVED behind, once, and keep it.
 *
 * WHY THIS IS A FACT OF ARRIVAL AND NOT A LOOKUP. A live row has no
 * `journal_seq` until the runtime's `journal_order_ready` wake names it, and
 * that wake trails the frame that painted the row by an unbounded number of
 * frames (`serving.py::emit_order` runs after a durable-index refresh). Until
 * it lands, the only thing that can place the row is where it joined the
 * transcript. The earlier rule stamped "the nearest PLACED predecessor at the
 * moment of derivation" and let any record rebuild (`message_end`,
 * `tool_execution_*`, `tool_call_compose` all build fresh records) drop the
 * stamp, so it was re-derived against whatever the placement state had become.
 * Two sibling unplaced rows - an assistant row and its own call - then pointed
 * at different placed rows, ranked apart, and swapped: the operator's "text hops
 * below its own tool call". Placement moves as wakes land; arrival does not.
 *
 * So the anchor is the IMMEDIATE predecessor at admission (placed or not),
 * stamped once; `upsert` carries it across rebuilds. Placement is then resolved
 * transitively by `arrivalPlacement`, so an unplaced row still ranks exactly
 * where the row it followed ranks, however the wakes interleave. No timestamp
 * is read: a placed row ranks by `journal_seq`, an unplaced one by the chain.
 *
 * A pending echo ends an arrival chain until the source places it, so replies
 * stay in the provisional block. A local send can already carry its own
 * predecessor witness for `gapSafeCoordinates` to use after acknowledgment;
 * that witness does not rank the echo or its replies while it is provisional.
 *
 * SELF-HEALING: an anchor whose row left the list (a retired compose
 * placeholder, a removed ask row) names nothing, so the row is re-stamped
 * behind whatever precedes it now rather than falling into the unplaced suffix.
 *
 * Returns whether any record was replaced; `records` is edited in place (the
 * caller owns a copy).
 */
function stampArrival(
	records: TranscriptRecord[],
	placed: (record: TranscriptRecord) => boolean,
	state: TranscriptState,
	peerPosition?: (record: TranscriptRecord) => number | undefined,
): boolean {
	const local = !state.journalPeerSource;
	const ids = new Set(records.map((record) => record.id));
	let changed = false;
	let previous: TranscriptRecord | undefined;
	let priorSeq: number | undefined;
	// A partial read can lend a later press's visual rank to its neighbour.
	// Once the block gets its real positions, its live reply belongs behind
	// the last *source* user, not necessarily the last painted one. Repair
	// the witness itself so subsequent deltas and descendants agree.
	const sends = state.echoCandidates?.length
		? new Set(state.echoCandidates)
		: undefined;
	let latest: TranscriptRecord | undefined;
	let latestSeq = -1;
	let tailSeq: number | undefined;
	let predecessor: string | undefined;
	for (let i = 0; i < records.length; i++) {
		let record = records[i];
		if (record.kind === "user" && sends?.has(record.id)) {
			tailSeq = peerPosition
				? peerPosition(record)
				: placed(record)
					? record.journalSeq
					: undefined;
			if (tailSeq !== undefined) {
				// A fact can arrive before registration or body. Resolve the
				// busy boundary once per run, without admitting any peer body.
				const prior = state.records[state.index.get(record.id) ?? -1];
				if (
					prior?.kind === "user" &&
					prior.busyEcho &&
					record.sourcePrecedes === undefined
				) {
					predecessor ??= sendPredecessor(state, state.index.get(record.id));
					if (
						predecessor !== undefined &&
						predecessor !== record.sourceAdmissionAnchor
					) {
						record = { ...record, sourceAdmissionAnchor: predecessor };
						records[i] = record;
						changed = true;
					}
				}
				if (tailSeq > latestSeq) {
					latest = record;
					latestSeq = tailSeq;
				}
			}
		} else if (latest) {
			if (
				tailSeq !== undefined &&
				latestSeq > tailSeq &&
				previous &&
				(record.kind === "assistant" || record.kind === "tool") &&
				!placed(record) &&
				record.sourceAdmissionAnchor === previous.id
			) {
				record = stampBehind(
					record,
					latest,
					local,
					sends,
					state.journalCallOwners,
				);
				records[i] = record;
				changed = true;
			}
			latest = undefined;
			latestSeq = -1;
			predecessor = undefined;
		}
		if (record.kind === "user" && record.provisional === true) {
			// Busy continuations enter before their pending sends in `upsert`.
			// A row actually admitted after an echo must follow it, including
			// replies after message_start while a previous tool is still live.
			previous = record;
			continue;
		}
		// A LOADED row is not an arrival (`JournalPosition.sourcePrecedes`): it
		// never takes an arrival anchor, and one it already carries is dropped, so
		// state written before this rule (a paint cache) heals on its next rank.
		// A rewrite invalidates coordinates, not arrival order. The held
		// page is not a burst of live arrivals. Likewise a filtered recovery
		// can arrive behind a live gap even though the journal proves it
		// belongs *before* the last placed row, not to that gap's right.
		const seq = local && placed(record) ? record.journalSeq : undefined;
		const inverted =
			seq !== undefined && priorSeq !== undefined && seq < priorSeq;
		if (seq !== undefined) priorSeq = seq;
		if (
			record.sourcePrecedes !== undefined ||
			inverted ||
			(local && heldPosition(record, state.journalGeneration))
		) {
			if (record.sourceAdmissionAnchor !== undefined) {
				const {
					sourceAdmissionAnchor: _arrival,
					sourceAdmissionProofFallback: _proof,
					...loaded
				} = record;
				records[i] = loaded;
				changed = true;
			}
			previous = records[i];
			continue;
		}
		if (
			!placed(record) &&
			previous &&
			(record.sourceAdmissionAnchor === undefined ||
				!ids.has(record.sourceAdmissionAnchor))
		) {
			records[i] = stampBehind(
				record,
				previous,
				local,
				sends,
				state.journalCallOwners,
			);
			changed = true;
		}
		// Unbound live nested `eval` sub-calls have no journal coordinate yet (and
		// ordinary ones never receive one). Keep `previous` on the last non-nested
		// row in the local lane so later arrivals never chain onto a transient row.
		if (
			!(local && isUnboundNestedToolRecord(records[i], state.journalCallOwners))
		) {
			previous = records[i];
		}
	}
	return changed;
}

function proofPredecessor(record: TranscriptRecord): string | undefined {
	const anchor = record.sourceAdmissionAnchor;
	return anchor !== undefined && isReusableComposeId(anchor)
		? record.sourceAdmissionProofFallback
		: anchor;
}

function stampBehind(
	record: TranscriptRecord,
	previous: TranscriptRecord,
	local: boolean,
	echoes?: ReadonlySet<string>,
	callOwners?: ReadonlyMap<string, string>,
): TranscriptRecord {
	// The slot still anchors provisional paint. For durable proof, remember the
	// stable row that preceded *this* slot rather than following a later call
	// that happens to reuse its index. This preserves any real gap behind it.
	const fallback =
		local && isReusableComposeId(previous.id)
			? proofPredecessor(previous)
			: undefined;
	/*
	 * STAMPED BESIDE AN ECHO (operator report 2026-12-30, form 2; review round 1
	 * B1/D1): the row's side relative to the send echo is a guess (arrival order)
	 * until its own journal coordinate lands, so the view holds it out of paint
	 * (`heldArrivalIds`). Three shapes are beside an echo: stamped behind a
	 * still-provisional echo; stamped behind an echo that was already PLACED (its
	 * `provisional` is cleared by placement, the id stays in `echoCandidates` -
	 * the answer that arrives after the echo was placed is the reviewer's D1);
	 * and stamped behind a row that is itself beside the echo (a second row of
	 * the previous turn: review round 1 B1). Unbound live nested tool calls never
	 * receive a coordinate, so they are never marked nor held (review round 1
	 * L4; the same exclusion `stampArrival` uses for `previous`).
	 */
	const besideEcho =
		previous.arrivalBesideEcho === true ||
		(previous.kind === "user" &&
			(previous.provisional === true || (echoes?.has(previous.id) ?? false)));
	return {
		...record,
		sourceAdmissionAnchor: previous.id,
		...(besideEcho && !isUnboundNestedToolRecord(record, callOwners)
			? { arrivalBesideEcho: true }
			: {}),
		...(fallback !== undefined ||
		record.sourceAdmissionProofFallback !== undefined
			? { sourceAdmissionProofFallback: fallback }
			: {}),
	};
}

/**
 * The `journal_seq` an unplaced row ranks behind: follow its arrival chain
 * (`stampArrival`) to the first PLACED row. Undefined when the chain ends at a
 * pending echo, at a row that left the list, or loops - the row then keeps the
 * unplaced suffix, in admission order.
 *
 * `memo` is shared across one ranking pass: a run of N unplaced rows resolves
 * in O(N) rather than walking N chains.
 */
function arrivalPlacement(
	record: TranscriptRecord,
	byId: ReadonlyMap<string, TranscriptRecord>,
	terminal: (record: TranscriptRecord) => boolean,
	seqOf: (record: TranscriptRecord | undefined) => number | undefined,
	memo: Map<string, number | undefined>,
): number | undefined {
	const path: string[] = [];
	const seen = new Set<string>();
	let at: TranscriptRecord | undefined = record;
	let answer: number | undefined;
	while (at !== undefined) {
		if (memo.has(at.id)) {
			answer = memo.get(at.id);
			break;
		}
		// `terminal` is the lane's own definition of "placed": the local lane
		// stops at any row with a coordinate, the peer lane only at an admitted
		// body (a fact-placed row without its body is not yet evidence about
		// what followed it, so the walk passes through it).
		if (terminal(at)) {
			answer = seqOf(at);
			break;
		}
		if (at.kind === "user" && at.provisional === true) break;
		if (seen.has(at.id)) break;
		seen.add(at.id);
		path.push(at.id);
		at = at.sourceAdmissionAnchor
			? byId.get(at.sourceAdmissionAnchor)
			: undefined;
	}
	for (const id of path) memo.set(id, answer);
	return answer;
}

/**
 * The rank tuple's class for a loaded row ranked BEHIND a placed row of its own
 * page (`LoadedOrder.page`). It must sort after that row's own (0), owned (1)
 * and arrival (2) classes, and a row loaded `depth` hops in front of it takes
 * `BEHIND_PAGE_MATE - depth`, which has to stay above 2 for any chain length a
 * transcript can hold. That holds only because the value is `MAX_SAFE_INTEGER`:
 * no realistic chain depth reaches the owned/arrival classes, and a small
 * constant here would let a deep chain sort into them.
 */
const BEHIND_PAGE_MATE = Number.MAX_SAFE_INTEGER;

/**
 * What the continuation rules (`JournalPosition.sourcePrecedes`) need, built
 * ONLY when some row was loaded by an older page (review round 2 R2-m2). A cold
 * open plus live rows carries no `sourcePrecedes`, and building this on every
 * commit cost a 3,000-row open with 300 live commits about 28% of its wall
 * time: an O(N) `seqOf` pass for `floor` (each call allocates in
 * `gapSafeCoordinates`) and an N-entry `position` map, per commit.
 */
type LoadedOrder = {
	/** `precedesPlacement`'s floor: the oldest placed row no continuation loaded. */
	floor: number | undefined;
	/** Merge position, for `precedesSuffixSlot`. */
	position: ReadonlyMap<string, number>;
	/**
	 * Unplaced loaded rows that a PLACED row of their own page can place, as the
	 * rank tuple's `seq` and class (see `pageMatePlacement`).
	 */
	page: ReadonlyMap<string, { seq: number; slot: number }>;
};

let loadedOrderPasses = 0;
/**
 * Test seam (review round 2 R2-m2): how many times a ranker built its
 * `LoadedOrder`. It pins the cold path's zero extra work as a count, not as a
 * wall-clock assertion that would flake.
 */
export function __loadedOrderPasses(): number {
	return loadedOrderPasses;
}

/**
 * Place an unplaced loaded row by the placed rows of ITS OWN PAGE (the rows
 * that share its `sourcePrecedes`, in merge position), before any chain or
 * floor rule (review round 2 R2-m1). Behind the nearest placed page-mate
 * before it, else in front of the nearest one after it.
 *
 * WHY. A correction can place only some of a page's rows: the owner sends user
 * rows first, 128 per event (`transcript_index.py::
 * journal_order_correction_batches`), or one row is missing from the index.
 * The chain rule ranked such a row in front of the row the PAGE was loaded
 * before, i.e. behind every placed row of its own page (`y0 y2 y3 y1 t4`; two
 * stacked pages after the users-first event: every assistant below its users).
 * The arrival anchor no longer holds it in place (a loaded row never takes one,
 * see `JournalPosition.sourcePrecedes`). This reads only merge position and
 * `seqOf`, never an anchor, so no walk and no loop can come of it, and the
 * same records give the same order on every commit: once ranked behind its
 * page-mate, the row stays at that position.
 */
function pageMatePlacement(
	records: readonly TranscriptRecord[],
	seqOf: (record: TranscriptRecord | undefined) => number | undefined,
): Map<string, { seq: number; slot: number }> {
	const page = new Map<string, { seq: number; slot: number }>();
	const before = new Map<string, number>();
	const after = new Map<string, number>();
	for (const record of records) {
		if (record.sourcePrecedes === undefined) continue;
		const seq = seqOf(record);
		if (seq !== undefined) before.set(record.sourcePrecedes, seq);
		else {
			const mate = before.get(record.sourcePrecedes);
			if (mate !== undefined)
				page.set(record.id, { seq: mate, slot: BEHIND_PAGE_MATE });
		}
	}
	for (let i = records.length - 1; i >= 0; i--) {
		const record = records[i];
		if (record.sourcePrecedes === undefined) continue;
		const seq = seqOf(record);
		if (seq !== undefined) after.set(record.sourcePrecedes, seq);
		else if (!page.has(record.id)) {
			const mate = after.get(record.sourcePrecedes);
			if (mate !== undefined) page.set(record.id, { seq: mate, slot: -1 });
		}
	}
	return page;
}

function loadedOrder(
	records: readonly TranscriptRecord[],
	seqOf: (record: TranscriptRecord | undefined) => number | undefined,
): LoadedOrder {
	loadedOrderPasses += 1;
	return {
		floor: precedesFloor(records, seqOf),
		position: new Map(records.map((record, index) => [record.id, index])),
		page: pageMatePlacement(records, seqOf),
	};
}

/**
 * Where a continuation-page row ranks, as the rank tuple's `seq` and class
 * (`slot`). First by its own page's placed rows (`pageMatePlacement`). Else IN
 * FRONT OF the row its `sourcePrecedes` chain reaches first that is placed,
 * directly or by its own page-mates (a page loaded in front of an earlier
 * continuation's rows points at them), `depth` hops away from it - a page
 * loaded further back has the longer chain and sorts first.
 *
 * WHEN THE CHAIN REACHES NO PLACED ROW (it ends at an unplaced row, leaves the
 * list or loops), the row ranks in front of `floor`: the oldest placed row
 * that was NOT itself loaded by a continuation. That target is still correct,
 * because a continuation is older than every row the reader held when it
 * merged. Two shapes reach it. An open page that was itself `building` (review
 * R1-m1 / QA Q3) leaves the anchor row with no coordinate. A domain rotation
 * leaves the old tail rows with the old domain's coordinates, so they count as
 * unplaced. The arrival rules cannot stand in here, because a loaded row has no
 * arrival anchor (see `JournalPosition.sourcePrecedes`). Continuation rows are
 * excluded from `floor` so that a deeper page placed in the new domain cannot
 * pull a shallower, still-unplaced one above it. Undefined only when no such
 * row is placed at all; `precedesSuffixSlot` then orders it inside the
 * unplaced suffix.
 */
function precedesPlacement(
	record: TranscriptRecord,
	byId: ReadonlyMap<string, TranscriptRecord>,
	seqOf: (record: TranscriptRecord | undefined) => number | undefined,
	loaded: LoadedOrder | undefined,
): { seq: number; slot: number } | undefined {
	if (loaded === undefined || record.sourcePrecedes === undefined)
		return undefined;
	const own = loaded.page.get(record.id);
	if (own !== undefined) return own;
	const seen = new Set<string>();
	let depth = 1;
	let at = byId.get(record.sourcePrecedes);
	while (at !== undefined && !seen.has(at.id)) {
		seen.add(at.id);
		const seq = seqOf(at);
		if (seq !== undefined) return { seq, slot: -depth };
		const mate = loaded.page.get(at.id);
		if (mate !== undefined) return { seq: mate.seq, slot: mate.slot - depth };
		depth += 1;
		at = at.sourcePrecedes ? byId.get(at.sourcePrecedes) : undefined;
	}
	return loaded.floor === undefined
		? undefined
		: { seq: loaded.floor, slot: -depth };
}

/**
 * Where a loaded row sits in the UNPLACED SUFFIX when nothing is placed at all.
 * This is the shape where the open page was itself `building` (review R1-m1 /
 * QA Q3). The row is keyed to the suffix slot of the row its `sourcePrecedes`
 * chain ends at (the first row on it that no continuation loaded), `depth`
 * hops in front of it, so the page still paints above what the reader held.
 * Undefined when the chain leaves the list or loops: the row keeps its own
 * merge position, which is the behaviour before this field existed.
 */
function precedesSuffixSlot(
	record: TranscriptRecord,
	byId: ReadonlyMap<string, TranscriptRecord>,
	loaded: LoadedOrder | undefined,
): { slot: number; depth: number } | undefined {
	if (loaded === undefined || record.sourcePrecedes === undefined)
		return undefined;
	const { position } = loaded;
	const seen = new Set<string>();
	let depth = 1;
	let at = byId.get(record.sourcePrecedes);
	while (at !== undefined && !seen.has(at.id)) {
		if (at.sourcePrecedes === undefined) {
			const slot = position.get(at.id);
			return slot === undefined ? undefined : { slot, depth };
		}
		seen.add(at.id);
		depth += 1;
		at = byId.get(at.sourcePrecedes);
	}
	return undefined;
}

/** `precedesPlacement`'s `floor`: the oldest placed row no continuation loaded. */
function precedesFloor(
	records: readonly TranscriptRecord[],
	seqOf: (record: TranscriptRecord | undefined) => number | undefined,
): number | undefined {
	let floor: number | undefined;
	for (const record of records) {
		if (record.sourcePrecedes !== undefined) continue;
		const seq = seqOf(record);
		if (seq !== undefined && (floor === undefined || seq < floor)) floor = seq;
	}
	return floor;
}

/**
 * Delay USING a coordinate when an earlier live arrival still has none.
 *
 * Owner commit wakes follow append order, but that is not a transport contract:
 * a cold desktop history read also emits corrections, in page / requested-id
 * order, in 128-row chunks. A real history route with reverse order_ids emitted
 * seqs 203..77 before 76..0. Those wakes can interleave with owner wakes after
 * reconnect. Using a later text's coordinate immediately moves it above an
 * earlier tool whose coordinate is still unknown, then back when that wake lands
 * (QA round 2 N1). Keep the coordinate as a fact, but rank the live arrival by
 * its chain until all earlier arrivals in that chain are placed. Durable rows
 * loaded without an arrival anchor keep their authoritative order immediately.
 * Neither lane can ever get an ordinal for a renderer-only notice. Follow
 * its predecessor so real gaps still block. Peer tools (including compose
 * slots) keep their stricter raw-chain and body admission rules.
 */
function gapSafeCoordinates(
	byId: ReadonlyMap<string, TranscriptRecord>,
	raw: (record: TranscriptRecord | undefined) => number | undefined,
	{
		local = false,
		generation,
		callOwners,
	}: {
		local?: boolean;
		generation?: string;
		callOwners?: ReadonlyMap<string, string>;
	} = {},
): (record: TranscriptRecord | undefined) => number | undefined {
	const ready = new Map<string, boolean>();
	return (record) => {
		if (!record) return undefined;
		const own = raw(record);
		if (own === undefined) return undefined;
		const path: string[] = [];
		const seen = new Set<string>();
		let at: TranscriptRecord | undefined = record;
		let complete = true;
		while (at) {
			if (local && heldPosition(at, generation)) break;
			if (ready.has(at.id)) {
				complete = ready.get(at.id) === true;
				break;
			}
			if (seen.has(at.id)) {
				// In the local lane, every node already in `seen` passed the
				// coordinate / live-only check below when it was visited, so a closed
				// cycle of placed rows has no unresolved gap and must not fail closed.
				// The peer lane keeps its strict fail-closed raw arrival-chain contract.
				complete = local;
				break;
			}
			if (
				raw(at) === undefined &&
				!isLiveOnlyId(at.id) &&
				!(
					local &&
					(isEphemeralNestedToolRecord(at, callOwners) ||
						isUnboundNestedToolRecord(at, callOwners))
				)
			) {
				complete = false;
				break;
			}
			seen.add(at.id);
			path.push(at.id);
			const predecessor: string | undefined = local
				? proofPredecessor(at)
				: at.sourceAdmissionAnchor;
			at = predecessor === undefined ? undefined : byId.get(predecessor);
		}
		for (const id of path) ready.set(id, complete);
		return complete ? own : undefined;
	};
}

/**
 * Resolve the causal owner `journal_seq` for a tool record, including live
 * nested `eval` sub-calls (`<outer_call_id>:<32-hex>`).
 *
 * When a tool has no direct owner in `journalCallOwners` / `argsByCall`, check
 * its outer `eval` call's owner so live sub-calls rank beside their outer
 * `eval`. If no placed assistant owner is present (e.g. an empty tool-call-only
 * shell) and this record has no durable coordinate of its own, fall back to the
 * placed outer tool record `tool:<outer>` so the nested call still stays next
 * to its `eval` without displacing a durable `diff_binding_v1` behind `eval`.
 */
function toolOwnerSeq(
	record: Extract<TranscriptRecord, { kind: "tool" }>,
	state: TranscriptState,
	byId: ReadonlyMap<string, TranscriptRecord>,
	seqOf: (record: TranscriptRecord | undefined) => number | undefined,
	own: number | undefined,
): number | undefined {
	const directAnchor =
		state.journalCallOwners?.get(record.toolCallId) ??
		state.argsByCall.get(record.toolCallId)?.anchorId;
	if (typeof directAnchor === "string") {
		return seqOf(byId.get(directAnchor));
	}
	const outer = outerToolCallId(record.toolCallId);
	if (outer === null) return undefined;
	const outerOwner =
		state.journalCallOwners?.get(outer) ??
		state.argsByCall.get(outer)?.anchorId;
	const outerOwnerSeq =
		typeof outerOwner === "string" ? seqOf(byId.get(outerOwner)) : undefined;
	if (outerOwnerSeq !== undefined) return outerOwnerSeq;
	return own === undefined ? seqOf(byId.get(`tool:${outer}`)) : undefined;
}

/**
 * Put the unplaced parallel calls of ONE assistant row in their committed slot
 * order, in the positions those calls already occupy.
 *
 * WHY A POST-PASS AND NOT A RANK TERM. Parallel calls START and END in
 * completion order, but the journal persists their results in slot order
 * (`harness/loop.py::_execute_batch` extends `results` by slot), so until their
 * wakes land the live order has to be corrected to what will be committed. The
 * first version added the slot as a rank-tuple element ahead of `index`; a
 * tuple compares EVERY row on it, and a row with no slot (text) then sorted
 * ahead of a sibling call with slot >= 1 - the next text painted between two
 * parallel calls and hopped below them when the wake landed (review R1-M1, QA
 * Q2). The slot is only meaningful between two calls of the same owner, so it
 * is applied only there: the calls swap among THEMSELVES, every other row keeps
 * the slot the arrival chain gave it, and nothing about a call's place relative
 * to text can change.
 *
 * Coordinate arrival can be out of order too (cold read corrections). All
 * known sibling slots take part: their committed slot order is valid whether
 * either result's coordinate has arrived, and remains valid when both have.
 */
function siblingSlotOrder(
	state: TranscriptState,
	ordered: TranscriptRecord[],
): TranscriptRecord[] {
	const owners = state.journalCallOwners;
	const slots = state.journalCallSlots;
	if (!owners || !slots) return ordered;
	const groups = new Map<string, number[]>();
	ordered.forEach((record, at) => {
		if (record.kind !== "tool") return;
		const owner = owners.get(record.toolCallId);
		if (owner === undefined || !slots.has(record.toolCallId)) return;
		const seats = groups.get(owner);
		if (seats) seats.push(at);
		else groups.set(owner, [at]);
	});
	let result = ordered;
	for (const seats of groups.values()) {
		if (seats.length < 2) continue;
		const bySlot = seats
			.map((at) => ordered[at])
			.sort(
				(a, b) =>
					(slots.get((a as { toolCallId: string }).toolCallId) ?? 0) -
					(slots.get((b as { toolCallId: string }).toolCallId) ?? 0),
			);
		if (bySlot.every((record, i) => record === ordered[seats[i]])) continue;
		if (result === ordered) result = ordered.slice();
		seats.forEach((at, i) => {
			result[at] = bySlot[i];
		});
	}
	return result;
}

type TailOrderMeta = {
	generation: string | undefined;
	positions: TranscriptState["journalPositions"];
	callOwners: TranscriptState["journalCallOwners"];
	callSlots: TranscriptState["journalCallSlots"];
	argsByCall: TranscriptState["argsByCall"];
	lastArrivalPrevId: string | undefined;
	lastArrivalPrevSeq: number | undefined;
	maxRankGroup: number;
	maxRankPlacement: number;
	maxRankSlot: number;
	hasDanglingAnchor: boolean;
};

/**
 * Per-array ordering metadata for the local (non-peer) lane so a single live
 * tail append stays O(1) instead of re-sorting the entire transcript.
 */
const tailOrderMeta = new WeakMap<readonly TranscriptRecord[], TailOrderMeta>();

/**
 * How many times the FULL local-lane ranker ran (observability for the tests
 * pinning the tail append fast path; read by no product code). Exported the
 * way `dbgCollapsePlanCalls` is.
 */
export const dbgJournalOrderFullRanks = { count: 0 };

/** Carry verified ordering metadata across an O(1) in-place update in `upsert`. */
export function preserveJournalOrderMeta(
	previous: readonly TranscriptRecord[],
	next: readonly TranscriptRecord[],
): void {
	const meta = tailOrderMeta.get(previous);
	if (meta) tailOrderMeta.set(next, meta);
}

function resolveLocalFact(
	record: TranscriptRecord,
	generation: string | undefined,
	positions: TranscriptState["journalPositions"],
): TranscriptRecord {
	if (record.kind === "collapsed_segment") {
		// Condensed placeholders carry a synthetic `seg-span:<spanStartId>` id;
		// resolve their journal ordinal via their real `spanStartId` entry and
		// never overwrite `sourceEntryId` (Find/Jump treats `sourceEntryId` as a
		// hydrated raw row, which would suppress span auto-expansion).
		const a = positions?.get(record.spanStartId);
		const b = positions?.get(record.id);
		let fact: SourceCoordinate | undefined =
			a && b ? (a.seq >= b.seq ? a : b) : (a ?? b);
		if (
			record.journalGeneration === generation &&
			ordinal(record.journalSeq) &&
			(!fact || record.journalSeq > fact.seq)
		) {
			fact = { entryId: record.spanStartId, seq: record.journalSeq };
		}
		if (!fact || !generation) return record;
		if (
			record.journalSeq === fact.seq &&
			record.journalGeneration === generation &&
			record.firstSeq !== undefined
		) {
			return record;
		}
		return {
			...record,
			journalSeq: fact.seq,
			journalGeneration: generation,
			...(record.firstSeq === undefined ? { firstSeq: fact.seq } : {}),
		};
	}
	const a = positions?.get(record.sourceEntryId ?? record.id);
	const b = positions?.get(record.id);
	let fact: SourceCoordinate | undefined =
		a && b ? (a.seq >= b.seq ? a : b) : (a ?? b);
	if (
		record.journalGeneration === generation &&
		ordinal(record.journalSeq) &&
		(!fact || record.journalSeq > fact.seq)
	) {
		fact = {
			entryId: record.sourceEntryId ?? record.id,
			seq: record.journalSeq,
		};
	}
	if (!fact || !generation) return record;
	const delivered =
		record.kind === "user" &&
		(record.provisional === true || record.local === true);
	if (
		!delivered &&
		record.sourceEntryId === fact.entryId &&
		record.journalSeq === fact.seq &&
		record.journalGeneration === generation
	) {
		return record;
	}
	let next: TranscriptRecord = {
		...record,
		sourceEntryId: fact.entryId,
		journalSeq: fact.seq,
		journalGeneration: generation,
	};
	if (next.kind === "user") {
		// Index truth is stronger than an RPC failure/streamed settle. Keep the
		// user's message protected, but no longer retract it as a local echo.
		const {
			provisional: _held,
			busyEcho: _busy,
			local: _echo,
			...durable
		} = next;
		next = durable;
		// The source lane never seals rows using a clock cutoff.
	}
	return next;
}

type ProjectedArgsMap = Map<string, Record<string, unknown>> & {
	agreesOnProjection?: (
		other: Map<string, Record<string, unknown>>,
		project: (value: Record<string, unknown> | undefined) => unknown,
	) => boolean;
};

/**
 * The ranker reads `argsByCall` for exactly ONE fact — a call's `anchorId`
 * (`toolOwnerSeq`, and the dangling-anchor witness). A live tool start learns
 * arguments for a call that had no entry at all; the map identity changes
 * (persistent buckets, one shared lineage) while every anchor fact is the
 * same. Requiring identity here sent every live tool append — and the first
 * append after any history page whose order state pinned a pre-merge map — to
 * the O(N log N) full ranker. `agreesOnProjection` compares only the changed
 * buckets, so an additive learn stays O(1); a genuine anchor change still
 * fails the check and re-ranks.
 */
function sameArgsAnchorFacts(
	previous: Map<string, Record<string, unknown>>,
	next: Map<string, Record<string, unknown>>,
): boolean {
	if (previous === next) return true;
	const agrees = (previous as ProjectedArgsMap).agreesOnProjection;
	return (
		typeof agrees === "function" &&
		agrees.call(previous, next, (value) => value?.anchorId)
	);
}

function tryTailAppendFastPath(
	state: TranscriptState,
	input: TranscriptRecord[],
	tailAppended: boolean,
): TranscriptRecord[] | null {
	const prevLen = state.records.length;
	if (!tailAppended || prevLen === 0 || input.length !== prevLen + 1)
		return null;
	const meta = tailOrderMeta.get(state.records);
	if (!meta || meta.hasDanglingAnchor) return null;
	if (
		meta.generation !== state.journalGeneration ||
		meta.positions !== state.journalPositions ||
		meta.callOwners !== state.journalCallOwners ||
		meta.callSlots !== state.journalCallSlots ||
		!sameArgsAnchorFacts(meta.argsByCall, state.argsByCall)
	) {
		return null;
	}
	const tail = input[prevLen];
	if (state.index.has(tail.id) || tail.sourcePrecedes !== undefined)
		return null;
	if (tail.kind === "supplement") return null;
	if (tail.kind === "tool") {
		// Bail out for any owned or nested `eval` sub-call (including an orphan
		// nested call arriving before `tool:<outer>`) so the full ranker computes
		// `hasDanglingAnchor` and outer-anchor placement identically.
		if (
			state.journalCallOwners?.has(tail.toolCallId) ||
			state.argsByCall.get(tail.toolCallId)?.anchorId !== undefined ||
			outerToolCallId(tail.toolCallId) !== null
		) {
			return null;
		}
	}
	const generation = state.journalGeneration;
	let nextTail = resolveLocalFact(tail, generation, state.journalPositions);
	const placed =
		nextTail.journalGeneration === generation && ordinal(nextTail.journalSeq);

	let maxRankGroup: number;
	let maxRankPlacement: number;
	let maxRankSlot: number;
	let lastArrivalPrevId: string | undefined;
	let lastArrivalPrevSeq: number | undefined;

	if (!placed && nextTail.kind === "user" && nextTail.provisional === true) {
		// Unplaced provisional echo sits in the suffix at `index = prevLen`.
		maxRankGroup = 1;
		maxRankPlacement = prevLen;
		maxRankSlot = 0;
		lastArrivalPrevId = nextTail.id;
		lastArrivalPrevSeq = undefined;
	} else if (!placed) {
		if (
			nextTail.sourceAdmissionAnchor === undefined ||
			!state.index.has(nextTail.sourceAdmissionAnchor)
		) {
			if (meta.lastArrivalPrevId !== undefined) {
				const previous =
					state.records[state.index.get(meta.lastArrivalPrevId) ?? -1];
				if (!previous) return null;
				nextTail = stampBehind(
					nextTail,
					previous,
					true,
					state.echoCandidates?.length
						? new Set(state.echoCandidates)
						: undefined,
					state.journalCallOwners,
				);
			}
		} else if (nextTail.sourceAdmissionAnchor !== meta.lastArrivalPrevId) {
			// Explicit anchor onto an earlier row may place this row before the tail.
			return null;
		}
		const admitted = meta.lastArrivalPrevSeq;
		if (admitted === undefined) {
			maxRankGroup = 1;
			maxRankPlacement = prevLen;
			maxRankSlot = 0;
		} else {
			if (
				meta.maxRankGroup !== 0 ||
				admitted < meta.maxRankPlacement ||
				(admitted === meta.maxRankPlacement && meta.maxRankSlot > 2)
			) {
				return null;
			}
			maxRankGroup = 0;
			maxRankPlacement = admitted;
			maxRankSlot = 2;
		}
		lastArrivalPrevId = nextTail.id;
		lastArrivalPrevSeq = admitted;
	} else {
		// Placed tail row with no arrival chain strictly beyond the prior max seq.
		if (nextTail.sourceAdmissionAnchor !== undefined) return null;
		const seq = nextTail.journalSeq as number;
		if (meta.maxRankGroup !== 0 || seq <= meta.maxRankPlacement) return null;
		maxRankGroup = 0;
		maxRankPlacement = seq;
		maxRankSlot = 0;
		lastArrivalPrevId = nextTail.id;
		lastArrivalPrevSeq = seq;
	}

	// `tailAppended` callers (`upsert`) pass a freshly allocated `[...prev, tail]`.
	input[prevLen] = nextTail;
	tailOrderMeta.set(input, {
		generation: meta.generation,
		positions: meta.positions,
		callOwners: meta.callOwners,
		callSlots: meta.callSlots,
		lastArrivalPrevId,
		lastArrivalPrevSeq,
		maxRankGroup,
		maxRankPlacement,
		maxRankSlot,
		hasDanglingAnchor: false,
		// The fast path's own output belongs to THIS state's map (the learned
		// arguments of the row just appended), so the next append compares
		// against the current map rather than a stale witness.
		argsByCall: state.argsByCall,
	});
	return input;
}

/**
 * A page or position can confirm the second press before the first. Keep
 * the still-unplaced press and its direct, unplaced replies immediately
 * before that confirmed neighbour. Borrow only the visual rank; the last
 * tuple field (input index) preserves order within the block. No proof or
 * body depends on a sibling: it might fail, or drain in the opposite order.
 *
 * Collect in the existing forward rank pass, only for multiple sends. A
 * known coordinate, an owned tool or an unrelated arrival breaks the run.
 */
function alignEchoRanks(
	state: TranscriptState,
	byId: ReadonlyMap<string, TranscriptRecord>,
	rank: (record: TranscriptRecord, index: number) => number[],
) {
	// Candidates compact at the next press, not at every frame. Do no
	// per-row work after a burst has completely settled.
	if (
		!state.echoCandidates ||
		state.echoCandidates.length < 2 ||
		!state.echoCandidates.some((id) => {
			const row = byId.get(id);
			return row?.kind === "user" && row.provisional;
		})
	)
		return rank;
	const sends = new Set(state.echoCandidates);
	const pending: number[][] = [];
	let previous: string | undefined;
	return (record: TranscriptRecord, index: number) => {
		const tuple = rank(record, index);
		if (record.kind === "user" && sends.has(record.id)) {
			if (tuple[0] === 0) {
				for (const earlier of pending) {
					for (let i = 0; i < tuple.length - 1; i++) earlier[i] = tuple[i];
				}
				pending.length = 0;
			} else if (record.provisional) pending.push(tuple);
			else pending.length = 0;
		} else if (pending.length) {
			if (
				(record.kind === "assistant" || record.kind === "tool") &&
				tuple[0] === 1 &&
				record.sourceAdmissionAnchor === previous
			)
				pending.push(tuple);
			else pending.length = 0;
		}
		previous = record.id;
		return tuple;
	};
}

/**
 * One transitive tuple policy, never an ordinal/time pairwise hybrid. Confirmed
 * rows use same-domain source positions; causal children use their verified
 * owner position plus their OWN ordinal. Unknown rows keep admission order in
 * an explicit suffix until proof arrives. No clock is consulted in this lane.
 * An ordinal is not fabricated for an unknown child: its anchor only places
 * its block; journalSeq still remains absent until that child is durable.
 */
export function journalOrderedRecords(
	state: TranscriptState,
	input: TranscriptRecord[],
	tailAppended = false,
): TranscriptRecord[] {
	if (!state.journalMode) return input;
	if (state.journalPeerSource === true)
		return journalOrderedPeerRecords(state, input);
	const fast = tryTailAppendFastPath(state, input, tailAppended);
	if (fast !== null) return fast;
	dbgJournalOrderFullRanks.count += 1;
	const generation = state.journalGeneration;
	const positions = state.journalPositions;
	let changed = false;
	// Read in the pass this lane already makes, so the cold path (no older
	// page loaded) pays no extra scan for it (`LoadedOrder`, R2-m2).
	let anyLoaded = false;
	let hasHeld = false;
	const records = input.map((record) => {
		if (record.sourcePrecedes !== undefined) anyLoaded = true;
		const next = resolveLocalFact(record, generation, positions);
		if (heldPosition(next, generation)) hasHeld = true;
		if (next !== record) changed = true;
		return next;
	});
	// An unplaced row keeps the slot its ARRIVAL gave it; see `stampArrival`.
	const isPlaced = (record: TranscriptRecord) =>
		record.journalGeneration === generation && ordinal(record.journalSeq);
	if (stampArrival(records, isPlaced, state)) changed = true;
	const chain = new Map<string, number | undefined>();
	const byId = new Map(records.map((record) => [record.id, record]));
	const seqOf = gapSafeCoordinates(
		byId,
		(record) =>
			record !== undefined &&
			record.journalGeneration === generation &&
			ordinal(record.journalSeq)
				? record.journalSeq
				: undefined,
		{ local: true, generation, callOwners: state.journalCallOwners },
	);
	const rankPlaced = (record: TranscriptRecord) => seqOf(record) !== undefined;
	const loaded = anyLoaded ? loadedOrder(records, seqOf) : undefined;
	const rank = (record: TranscriptRecord, index: number): number[] => {
		const own = seqOf(record);
		if (
			record.kind === "user" &&
			record.provisional === true &&
			own === undefined
		)
			// Preserve arrival order (`index`) among unplaced rows so an optimistic
			// user send never leaps ahead of earlier unplaced live rows or prior
			// replies while waiting for its `journal_seq`.
			return [1, index, 0, 0, index];
		const owner =
			record.kind === "supplement"
				? typeof record.anchor === "string"
					? seqOf(byId.get(record.anchor))
					: undefined
				: record.kind === "tool"
					? toolOwnerSeq(record, state, byId, seqOf, own)
					: undefined;
		// A negative class (-depth) sorts the row in front of the row it was loaded
		// before (class 0 at the same seq) and of that row's calls/arrivals (1, 2),
		// and an earlier page in front of a later one; `BEHIND_PAGE_MATE` sorts it
		// after a placed page-mate and everything that row owns. Within one page,
		// page order holds by `index`, because the merge adds a page's new rows in
		// page order.
		const precedes =
			owner === undefined && own === undefined
				? precedesPlacement(record, byId, seqOf, loaded)
				: undefined;
		const admitted =
			own === undefined && precedes === undefined
				? arrivalPlacement(record, byId, rankPlaced, seqOf, chain)
				: undefined;
		const placement = owner ?? own ?? precedes?.seq ?? admitted;
		if (placement === undefined) {
			// The unplaced suffix keeps merge order (`index`), except that a loaded
			// row goes in front of the row it was loaded before (`precedesSuffixSlot`).
			const suffix = precedesSuffixSlot(record, byId, loaded);
			return [1, suffix?.slot ?? index, suffix ? -suffix.depth : 0, 0, index];
		}
		return [
			0,
			placement,
			owner !== undefined
				? 1
				: own !== undefined
					? 0
					: precedes !== undefined
						? precedes.slot
						: 2,
			own ?? Number.MAX_SAFE_INTEGER,
			index,
		];
	};
	const alignedRank = alignEchoRanks(state, byId, rank);
	const ranked = records.map((record, index) => {
		const tuple = alignedRank(record, index);
		let settledRecord = record;
		// Once a non-provisional row's own coordinate is proven (prefix chain
		// complete in this generation), retire its live admission witness so a
		// later rotation, front-trim, or transient row cannot re-poison its chain
		// and drop a placed older message into the unplaced suffix.
		if (
			!(record.kind === "user" && record.provisional === true) &&
			(record.sourceAdmissionAnchor !== undefined ||
				record.sourceAdmissionProofFallback !== undefined) &&
			seqOf(record) !== undefined
		) {
			const {
				sourceAdmissionAnchor: _arrival,
				sourceAdmissionProofFallback: _proof,
				...settled
			} = record;
			settledRecord = settled;
			changed = true;
		}
		return {
			record: settledRecord,
			index,
			rank: tuple,
		};
	});
	if (hasHeld) {
		// The prior journal order is the merge order. Keep an unresolved
		// block immediately before its next placed neighbour until its own
		// facts arrive, preserving ties by input index. Without a neighbour
		// the unplaced suffix already preserves that order. A continuation
		// appended by this merge belongs *before* the held cut, not after it.
		let next: number | undefined;
		for (let i = ranked.length - 1; i >= 0; i--) {
			const item = ranked[i];
			if (
				item.record.sourcePrecedes !== undefined &&
				!state.index.has(item.record.id)
			)
				continue;
			if (heldPosition(item.record, generation)) {
				if (next !== undefined) item.rank = [0, next, -1, 0, i];
			} else if (item.rank[0] === 0) next = item.rank[1];
		}
	}
	ranked.sort((a, b) => {
		for (let i = 0; i < a.rank.length; i++) {
			const difference = a.rank[i] - b.rank[i];
			if (difference) return difference;
		}
		return 0;
	});
	const result =
		!changed && ranked.every((row, index) => row.index === index)
			? siblingSlotOrder(state, input)
			: siblingSlotOrder(
					state,
					ranked.map((row) => row.record),
				);
	if (!anyLoaded && result.length > 0 && ranked.length > 0) {
		let lastArrivalPrev: TranscriptRecord | undefined;
		let hasDanglingAnchor = false;
		for (let i = 0; i < result.length; i += 1) {
			const record = result[i];
			if (
				record.sourceAdmissionAnchor !== undefined &&
				!byId.has(record.sourceAdmissionAnchor)
			) {
				hasDanglingAnchor = true;
			}
			if (
				record.kind === "supplement" &&
				typeof record.anchor === "string" &&
				!byId.has(record.anchor)
			) {
				hasDanglingAnchor = true;
			} else if (record.kind === "tool") {
				const ownerAnchor =
					state.journalCallOwners?.get(record.toolCallId) ??
					state.argsByCall.get(record.toolCallId)?.anchorId;
				if (typeof ownerAnchor === "string") {
					if (!byId.has(ownerAnchor)) hasDanglingAnchor = true;
				} else {
					const outer = outerToolCallId(record.toolCallId);
					if (outer !== null) {
						const outerOwner =
							state.journalCallOwners?.get(outer) ??
							state.argsByCall.get(outer)?.anchorId;
						if (
							(typeof outerOwner === "string" && !byId.has(outerOwner)) ||
							(outerOwner === undefined && !byId.has(`tool:${outer}`))
						) {
							hasDanglingAnchor = true;
						}
					}
				}
			}
			if (!isUnboundNestedToolRecord(record, state.journalCallOwners)) {
				lastArrivalPrev = record;
			}
		}
		const maxRank = ranked[ranked.length - 1].rank;
		tailOrderMeta.set(result, {
			generation,
			positions,
			callOwners: state.journalCallOwners,
			callSlots: state.journalCallSlots,
			argsByCall: state.argsByCall,
			lastArrivalPrevId: lastArrivalPrev?.id,
			lastArrivalPrevSeq: lastArrivalPrev
				? arrivalPlacement(lastArrivalPrev, byId, rankPlaced, seqOf, chain)
				: undefined,
			maxRankGroup: maxRank[0],
			maxRankPlacement: maxRank[1],
			maxRankSlot: maxRank[2],
			hasDanglingAnchor,
		});
	}
	return result;
}

/**
 * The peer-mode ranker: source FACTS rank; admitted BODIES own.
 *
 * THE ONE RULE THIS EXISTS FOR: a coordinate is not a body. In this lane the
 * metadata producers - the facts-only lookup, the authority bootstrap, a ready
 * wake's descriptors - prove where a row sits in the current domain and
 * NOTHING about the loaded text, and the complete contract forbids exactly
 * what the single ranker above would do with them: "Lookup coordinates do not
 * reattest a loaded old body or release a provisional/local user"
 * (docs/DESKTOP_API.md complete-contract section). Copying a fact onto a
 * record's `journalGeneration`/`journalSeq` IS the reattestation - it made a
 * stale body look admitted (the RED authority reading: `OLD BODY` stamped
 * `g1`/seq 4 while the page's fresh body was never adopted), released a held
 * echo on coordinates alone (the RED lookup reading), and stamped a delta's
 * unverified text with an old coordinate. Here the record's own coordinate
 * fields are written ONLY by the commits that carry its body (a page's rows,
 * the declared delta family, the payload subset), so in this lane
 * `record.journalGeneration === the current generation` means exactly "this
 * body was admitted under this domain" - and facts take a separate placement
 * channel that never touches the record. Ranking OUTPUT is deliberately
 * identical to the legacy ranker for the same inputs; only the record
 * mutation and the hold release are gone.
 */
function journalOrderedPeerRecords(
	state: TranscriptState,
	input: TranscriptRecord[],
): TranscriptRecord[] {
	const generation = state.journalGeneration;
	const positions = state.journalPositions;
	/*
	 * Placement: the same fact selection as the legacy ranker (positions for
	 * both the raw and the record key, an admitted own coordinate winning when
	 * newer), with no generation gate on positions - the map is cleared by
	 * every install, so its entries are current-domain by construction, and a
	 * fact is precisely what a not-yet-admitted row must still be ranked by.
	 */
	const placement = new Map<string, SourceCoordinate>();
	// Read in the pass this lane already makes (`LoadedOrder`, R2-m2).
	let anyLoaded = false;
	for (const record of input) {
		if (record.sourcePrecedes !== undefined) anyLoaded = true;
		const lookupKey =
			record.kind === "collapsed_segment"
				? record.spanStartId
				: (record.sourceEntryId ?? record.id);
		const candidates = [positions?.get(lookupKey), positions?.get(record.id)];
		let fact = candidates
			.filter((value): value is SourceCoordinate => value !== undefined)
			.sort((a, b) => b.seq - a.seq)[0];
		if (
			record.journalGeneration === generation &&
			ordinal(record.journalSeq) &&
			(!fact || record.journalSeq > fact.seq)
		)
			fact = {
				entryId: lookupKey,
				seq: record.journalSeq,
			};
		if (fact) placement.set(record.id, fact);
	}
	/*
	 * THE FACT-MAP'S REVERSE INDEX, AND WHY IT IS NOT THE FORWARD ONE.
	 *
	 * `placement` is keyed by RECORD id, which for a supplement is the synthetic
	 * `supplement:<anchor>` — so looking an ANCHOR's own record up by the anchor
	 * id finds nothing, and a fact-placed supplement would fall to the unplaced
	 * suffix even though its anchor is on screen. The legacy ranker reads the
	 * committed `journalPositions` for exactly this and kept the behaviour; this
	 * lane must too, or "facts rank" would quietly stop for supplements and
	 * reviews that sit beside a still-pending body.
	 */
	const factFor = (
		record: TranscriptRecord | undefined,
	): SourceCoordinate | undefined =>
		record === undefined
			? undefined
			: (placement.get(record.id) ??
				positions?.get(
					record.kind === "collapsed_segment"
						? record.spanStartId
						: (record.sourceEntryId ?? record.id),
				) ??
				positions?.get(record.id));
	let changed = false;
	const records = input.slice();
	// Stamping skips only rows that carry an admitted body's coordinate; a row
	// placed by a FACT alone is stamped too (harmless: its own coordinate wins).
	const admittedBody = (record: TranscriptRecord) =>
		record.journalGeneration === generation && ordinal(record.journalSeq);
	if (
		stampArrival(records, admittedBody, state, (record) => factFor(record)?.seq)
	)
		changed = true;
	const chain = new Map<string, number | undefined>();
	const byId = new Map(records.map((record) => [record.id, record]));
	/*
	 * Facts rank without reattesting bodies, but a lone later fact must not cut
	 * an arrival chain ahead of an earlier unresolved row. The local lane already
	 * gates coordinate USE on that gap; peer facts need the SAME gate (R3-M1).
	 * With no compose frames and non-slot-order tool starts, a single result fact
	 * otherwise dragged the following answer between its siblings, twice when
	 * the same correction was replayed. Nothing is removed from `placement` or
	 * journalPositions and no body provenance/hold is changed by this gate.
	 */
	const seqOf = gapSafeCoordinates(byId, (record) => factFor(record)?.seq);
	const hasCoordinate = (record: TranscriptRecord) =>
		seqOf(record) !== undefined;
	const loaded = anyLoaded ? loadedOrder(records, seqOf) : undefined;
	const rank = (record: TranscriptRecord, index: number): number[] => {
		const own = seqOf(record);
		if (
			record.kind === "user" &&
			record.provisional === true &&
			own === undefined
		)
			// Preserve arrival order (`index`) among unplaced rows so an optimistic
			// user send never leaps ahead of earlier unplaced live rows or prior
			// replies while waiting for its `journal_seq`.
			return [1, index, 0, 0, index];
		const owner =
			record.kind === "supplement"
				? typeof record.anchor === "string"
					? seqOf(byId.get(record.anchor))
					: undefined
				: record.kind === "tool"
					? toolOwnerSeq(record, state, byId, seqOf, own)
					: undefined;
		// The same continuation rule as the local ranker (`precedesPlacement`).
		const precedes =
			owner === undefined && own === undefined
				? precedesPlacement(record, byId, seqOf, loaded)
				: undefined;
		const admitted =
			own === undefined && precedes === undefined
				? arrivalPlacement(record, byId, hasCoordinate, seqOf, chain)
				: undefined;
		const placementSeq = owner ?? own ?? precedes?.seq ?? admitted;
		if (placementSeq === undefined) {
			const suffix = precedesSuffixSlot(record, byId, loaded);
			return [1, suffix?.slot ?? index, suffix ? -suffix.depth : 0, 0, index];
		}
		return [
			0,
			placementSeq,
			owner !== undefined
				? 1
				: own !== undefined
					? 0
					: precedes !== undefined
						? precedes.slot
						: 2,
			own ?? Number.MAX_SAFE_INTEGER,
			index,
		];
	};
	const alignedRank = alignEchoRanks(state, byId, rank);
	const ranked = records.map((record, index) => ({
		record,
		index,
		rank: alignedRank(record, index),
	}));
	ranked.sort((a, b) => {
		for (let i = 0; i < a.rank.length; i++) {
			const difference = a.rank[i] - b.rank[i];
			if (difference) return difference;
		}
		return 0;
	});
	if (!changed && ranked.every((row, index) => row.index === index))
		return siblingSlotOrder(state, input);
	return siblingSlotOrder(
		state,
		ranked.map((row) => row.record),
	);
}

/**
 * Raw IDs only: the index cannot resolve a virtual `tool:...` record key.
 *
 * ONE PASS, and memoized per state object (states are immutable). This runs on
 * every transcript commit through the hook's repair effect — every streamed
 * token replaces the state object — and it used to be two `filter` passes plus
 * a `map` plus a `Set` over the whole held window each time (measured 0.18 ms
 * at 6,000 rows, twice per token). The result is the same list in the same
 * order; callers must not mutate it.
 */
export function journalLookupIds(state: TranscriptState): string[] {
	const cached = lookupIdsByState.get(state);
	if (cached !== undefined) return cached;
	const generation = state.journalGeneration;
	const rawLookupId = (record: TranscriptRecord): string | null =>
		// A raw ID may contain ':' (even 'tool:'). Condensed placeholders synthesize
		// `seg-span:<spanStartId>`, so resolve them via their real `spanStartId`
		// journal entry; durable sourceEntryId wins for all other records.
		record.kind === "collapsed_segment"
			? record.spanStartId
			: (record.sourceEntryId ??
				(record.kind === "tool" || record.kind === "supplement"
					? null
					: record.id));
	const pending: (string | null)[] = [];
	const unresolved: (string | null)[] = [];
	// On a warm return the indexed tail may retire a suffix before the order
	// lookup runs. Keep the preceding cut's real exclusive boundary in that
	// same lookup, even if the row that used to start there is now gone.
	const segmentBefore: string[] = [];
	const positions = state.journalPositions;
	for (const record of state.records) {
		if (record.kind === "user" && record.provisional === true) {
			pending.push(rawLookupId(record));
		}
		if (
			record.journalGeneration !== generation ||
			!ordinal(record.journalSeq)
		) {
			unresolved.push(rawLookupId(record));
			if (
				generation &&
				!state.journalPeerSource &&
				record.kind === "collapsed_segment" &&
				!record.journalGeneration &&
				record.lastSeq === undefined &&
				record.spanBeforeId &&
				!positions?.has(record.spanBeforeId)
			)
				segmentBefore.push(record.spanBeforeId);
		}
	}
	// Pending first, then unresolved: the original `[...pending, ...unresolved]`
	// order, which callers' `.slice(0, 512)` reads.
	const requested: (string | null)[] = [
		...pending,
		...unresolved,
		/*
		 * THE UNION, BEFORE ANY GUARD SEES IT (docs/DESKTOP_API.md: "Raw-ID lookup
		 * demand unions canonical, quarantined and loaded-body-owed IDs BEFORE the
		 * no-debt/no-generation guard"). A row can be fully PLACED and still owe a
		 * body - a family-less recovery delta replaced its text with unattested
		 * content - and that row is in neither `unresolved` set above, so without
		 * this union the debt would be invisible to every sweep and the fresh text
		 * would never be verified against the owner. Only ids some record still
		 * carries are asked about; an id whose record is gone (a cleared view) has
		 * nothing to admit and is not a lookup question.
		 */
		...journalBodyOwedIds(state),
		...segmentBefore,
	];
	if (!positions?.has(state.oldestId ?? "")) requested.push(state.oldestId);
	/*
	 * AND A PROVEN ABSENCE IS NOT RE-ASKED (review round 1, M1). The union's
	 * whole point is to ask about ids that could still resolve; an id a payload
	 * answer already settled as missing (`journalSourceVoid`) has had its answer,
	 * and asking again - in the lookup or through the body owed-set it would
	 * otherwise rejoin - is the token retry loop the contract forbids
	 * ("proven-absent... never re-asked without a new causal fact"). A new fact is
	 * what clears the void: a fresh admitted body, or a rotation (which drops the
	 * whole void set).
	 *
	 * THE FILTER RUNS **AFTER** THE OLDEST-ID PUSH, DELIBERATELY (this round's
	 * M1): it used to run before it, so a proven-missing CURSOR id went straight
	 * back into the union on every flight, kept the sweep on the lookup stage
	 * (which then never reached the body stage), and starved the payload read that
	 * rotation-stamped body debt needs. One filter, after every source of id, is
	 * the invariant the comment states.
	 */
	const voided = state.journalSourceVoid?.size ? state.journalSourceVoid : null;
	const ids = new Set<string>();
	for (const value of requested) {
		if (
			typeof value !== "string" ||
			value.length === 0 ||
			value.length > 128 ||
			voided?.has(value)
		)
			continue;
		ids.add(value);
	}
	const result = [...ids];
	lookupIdsByState.set(state, result);
	return result;
}

/** Per-state memo for `journalLookupIds`; states are immutable, so it is safe. */
const lookupIdsByState = new WeakMap<TranscriptState, string[]>();

/**
 * The raw ids this view still carries whose loaded body is NOT admitted under
 * the current source domain: the payload fallback's request set.
 *
 * VALUE = the order revision the debt was stamped at. Absent for a local-lane
 * conversation (nothing is ever owed there: facts admit, byte-for-byte legacy)
 * and for ids a proven-absent answer has already settled (`journalSourceVoid`
 * - retrying them would be the token retry loop the contract forbids; a new
 * domain or a fresh admitted body is a new causal fact and clears the void).
 */
export function journalBodyOwedIds(state: TranscriptState): string[] {
	if (state.journalPeerSource !== true || !state.journalBodyOwed) return [];
	const carried = new Set<string>();
	for (const record of state.records) {
		const id =
			record.kind === "collapsed_segment"
				? null
				: (record.sourceEntryId ??
					(record.kind === "tool" || record.kind === "supplement"
						? null
						: record.id));
		if (typeof id === "string" && id.length > 0 && id.length <= 128)
			carried.add(id);
	}
	const ids: string[] = [];
	for (const id of state.journalBodyOwed.keys()) {
		if (id.length < 1 || id.length > 128) continue;
		if (!carried.has(id)) continue;
		if (state.journalSourceVoid?.has(id)) continue;
		ids.push(id);
	}
	return ids;
}

/*
 * The union ids that still need source FACTS (a same-domain coordinate): the
 * metadata lookup's request set. Ids that already have a fact but still owe a
 * body are deliberately NOT here - their next read is the payload subset, not
 * another coordinate sweep ("lookup response bytes" are the cost this whole
 * lane exists to stop paying twice).
 *
 * IT ALSO EXCLUDES IDS THIS FLIGHT ALREADY ASKED (review round 1, M1): the
 * repair loop seals each dispatched kind per flight, and a caller that ignores
 * that seal (the hook's sweep asks this of the transcript alone) would keep
 * choosing `lookup` for an id already asked and answered this flight - so the
 * loop, seeing nothing NEW to ask under that kind, would end the flight and
 * the body debt stamped by rotation would never reach the payload stage. With
 * the seal honoured here, a sealed fact id drops out and the sweep falls
 * through to `payload`. `attempted` is per-flight state the caller owns; an
 * empty/absent set is the first iteration of a flight, where nothing is sealed.
 */
export function journalFactsNeeded(
	state: TranscriptState,
	attempted?: ReadonlySet<string>,
): string[] {
	const positions = state.journalPositions;
	return journalLookupIds(state).filter(
		(id) => !positions?.has(id) && !attempted?.has(id),
	);
}

export const currentOrderRevision = (state: TranscriptState): number =>
	state.orderRevision ?? 0;

/**
 * THE AMBIGUOUS ARRIVAL HOLD (operator report 2026-12-30, form 2: "text from
 * farther up the conversation is inserted for one frame, then goes back").
 *
 * WHAT IS AMBIGUOUS. A provisional user echo is a send this pane painted; the
 * owner has not yet given the row a journal coordinate (`journalSeq`). A live
 * answer/tool row arriving while such an echo is on screen has TWO possible
 * sides and arrival order cannot tell them apart:
 *
 *  - ordering A: the previous turn's row was journaled BEFORE the new message
 *    (it starts streaming while the send is being admitted), so its coordinate
 *    is below the echo's and it belongs ABOVE the echo;
 *  - ordering B: the send was journaled at admission, before the runtime
 *    produced an answer row, so the echo's coordinate is below the answer's and
 *    the answer belongs BELOW the echo.
 *
 * `stampArrival` guesses "after the echo" (ordering B). In ordering A that
 * guess paints the older answer BELOW the new prompt until its own coordinate
 * (or the durable page carrying it) lands and hoists it above - the transient
 * the operator reported. Guessing the other way (the busy-echo insert-before)
 * flips ordering B instead. Both are one defect: a side is PAINTED before it is
 * PROVEN.
 *
 * THE RULE. `stampBehind` marks every live arrival whose arrival anchor is an
 * echo (`arrivalBesideEcho`), carried across live rebuilds exactly like the
 * arrival anchor itself. "An echo" is any of: a still-provisional echo, an echo
 * that was already PLACED (its `provisional` hold ends at placement, the id
 * stays in `echoCandidates` - review round 1 D1), or a row that is itself
 * beside an echo (a second row of the previous turn - review round 1 B1: the
 * mark propagates down the arrival chain). Such a row - while it has no own
 * coordinate in this generation and is not a loaded page row - is HELD: it
 * stays in `records` (ranking, lookups and every invariant are unchanged) and
 * the transcript view leaves it out of paint until the row's OWN coordinate
 * lands or a page proves it. The echo's own placement is not proof: the
 * ambiguity is a fact about the ARRIVAL, not about the echo's current state.
 * When proof lands the row paints once, in the position the journal states.
 * The view bounds the hold (`HELD_ARRIVAL_MAX_MS`, deadline fixed at the id's
 * first sighting - review round 1 L2) so a row can be delayed, never hidden.
 * Unbound live nested tool calls never receive a coordinate and are never
 * marked nor held (review round 1 L4); the peer lane keeps its own arrival
 * rules (review round 1 L3).
 *
 * The view owns the paint because held rows must not reach slot extents, row
 * counts or the arrival ledger: the filter sits at `canonical-transcript.tsx`'s
 * visible-records seam (before slots are built), and held ids are seeded into
 * the arrival ledger so a release never replays the arrival rise. The legacy
 * (non-journal) lane keeps its own arrival order: it has no coordinate to wait
 * for, so this returns an empty set there.
 */
export function heldArrivalIds(
	records: readonly TranscriptRecord[],
	state: Pick<
		TranscriptState,
		| "journalMode"
		| "journalPeerSource"
		| "journalGeneration"
		| "journalCallOwners"
	>,
): ReadonlySet<string> {
	const held = new Set<string>();
	// The legacy lane has no coordinate to wait for; the peer lane keeps its own
	// arrival rules (review round 1 L3: one predicate, read by the view and by
	// the tests, so neither can mask the other).
	if (state.journalMode !== true || state.journalPeerSource === true)
		return held;
	const generation = state.journalGeneration;
	for (const record of records) {
		if (record.kind !== "assistant" && record.kind !== "tool") continue;
		if (record.arrivalBesideEcho !== true) continue;
		// Unbound live nested tool calls never receive a coordinate (L4).
		if (isUnboundNestedToolRecord(record, state.journalCallOwners)) continue;
		// Loaded page rows carry their own order; an own coordinate is the proof.
		if (record.sourcePrecedes !== undefined) continue;
		if (record.journalGeneration === generation && ordinal(record.journalSeq))
			continue;
		held.add(record.id);
	}
	return held;
}

/**
 * Per-id deadline bookkeeping for the view's ambiguous arrival hold (review
 * round 1 L2). The id's FIRST sighting fixes its deadline; later frames that
 * re-observe the same still-held id (every streaming delta rebuilds `records`
 * and so the held set) must not push it out. The view schedules one timer for
 * the earliest deadline and releases every due id, so a stream that never
 * states a coordinate can delay a row for the bound and no longer.
 */
export function heldArrivalDeadline(
	deadlines: Map<string, number>,
	id: string,
	now: number,
	maxMs: number,
): number {
	const known = deadlines.get(id);
	if (known !== undefined) return known;
	const deadline = now + maxMs;
	deadlines.set(id, deadline);
	return deadline;
}

/** The ids whose hold deadline has passed at `now`. */
export function heldArrivalDue(
	deadlines: ReadonlyMap<string, number>,
	now: number,
): string[] {
	const due: string[] = [];
	for (const [id, deadline] of deadlines) if (deadline <= now) due.push(id);
	return due;
}
