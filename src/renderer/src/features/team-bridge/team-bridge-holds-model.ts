/**
 * Team Bridge held messages: the pure rules behind the "Held messages" section
 * of Approvals and its share of the nav badge.
 *
 * WHY THIS EXISTS. Since local-operator B4b (operator decision a-3f46) this
 * machine's screener can HOLD a teammate's conversation message for its owner
 * instead of delivering it to their agent, and core serves the list plus a
 * signed Deliver / Discard at `/v1/desktop/team-bridge/holds`. The desktop app
 * had no client for it, so held messages accumulated where nobody could see
 * them (the operator found twelve, the oldest about 18 days old). This module
 * holds the decisions the UI makes on top of that wire, kept free of React so
 * `scripts/team-bridge-holds.test.mjs` runs them from the shipped source.
 *
 * THE CONSTRAINTS IT ENCODES:
 * - The hold list is METADATA ONLY (ids, times, a coarse `kind`, a closed
 *   `hold_code`, `releasable` / `can_deliver` / `can_discard`). Who sent it and
 *   what it says come from the owner-audit read the person can already open, so
 *   this surface never shows more of a held message than owner-audit does.
 * - Deliver is offered ONLY when `can_deliver` is true and Discard only when
 *   `can_discard` is true. The daemon is the authority on both (window, class
 *   setting, trusted screener); the renderer never infers a button.
 * - Codes are an open set on this side: core adds codes (`screening_failed`,
 *   #4212) and may add more, so an unknown code or kind reads as a generic
 *   reason rather than failing the row. `unscreened` is optional for the same
 *   reason: absent means "not flagged".
 * - Refusals map to fixed copy keyed by the route's closed codes, never the
 *   daemon's sentence; an unknown code gets the generic line.
 * - No OS biometric prompt is raised from here (decision a-856f). The daemon's
 *   operator key signs the record; whatever presence policy that key carries
 *   is the daemon's, not this window's.
 */
import { t } from "../../../../i18n/messages";

export type HoldDecisionView = {
	word: string | null;
	decided_at: string | null;
	outcome: string;
	key_id: string | null;
};

export type HoldItem = {
	message_id: string;
	conversation_id: string;
	seq: number | null;
	held_at: string | null;
	kind: string;
	hold_code: string;
	releasable: boolean;
	can_deliver: boolean;
	can_discard: boolean;
	deliver_until: string | null;
	decision: HoldDecisionView | null;
	/** local-operator #4212: nothing could screen this message. Optional. */
	unscreened?: boolean;
	/**
	 * local-operator #4358: core's own "the person owes this an answer". When
	 * present it bounds the badge and nav count; a settled inbox may exclude
	 * an unusable proof for the same revision. Absent means an older core.
	 */
	actionable?: boolean;
	/**
	 * local-operator #4358: binds this ONE local hold record for a Discard when
	 * the body cannot be shown. Discard only, never Deliver. Null or absent
	 * means no receipt Discard is offered.
	 */
	discard_receipt?: string | null;
	/**
	 * local-operator held-batch: core's frozen snapshot token binding exact
	 * authorization fields for batch signing. Never a credential by itself; core
	 * re-checks it before signing. Absent/null on older cores or unbound rows.
	 */
	decision_token?: string | null;
	/**
	 * local-operator #4546: the thread root when the held message is a REPLY.
	 * Optional metadata only: the owner-audit join resolves the message by its
	 * own id (`TeamBridgeOwnerAuditApi.message`), so it finds thread replies
	 * even when core omits `thread_root_id`.
	 */
	thread_root_id?: string | null;
	/**
	 * Human message edit: this hold is a REVISION of an edited message. Its
	 * `message_id` is the revision's own id, `edit_of` the original's, and
	 * `revision` the revision number. Core screened the edited body like a new
	 * message; the row says "Edited" so the owner knows what they are
	 * releasing. Null or absent means an original message or an older core.
	 */
	edit_of?: string | null;
	revision?: number | null;
	/** Renderer-only fingerprint; never supplied by the holds API. */
	localHideRevision?: string;
};

export type HoldsPage = {
	enabled: boolean;
	key_protection: string | null;
	items: HoldItem[];
	/** Signed receipts from newer core; older daemons only report item decisions. */
	history?: HoldItem[];
};

export type HoldWord = "deliver" | "discard";

/**
 * What a decide binds on the wire: the hash of the body on screen, or (Discard
 * only on the wire contract) a `discard_receipt`. Exactly one, as the route
 * requires; this UI only constructs body-hash proofs from loaded messages.
 */
export type HoldProof = { body_sha256: string } | { hold_receipt: string };

export type HoldReceipt = {
	message_id: string | null;
	state: string;
	decided_at: string | null;
	outcome?: string;
	key_id?: string | null;
};

/**
 * One frozen hold decision in a batch release (`POST …/holds/batch`). Core's
 * `decision_token` binds the exact displayed hold revision, while the proof
 * binds the shown body hash (or, for Discard only, its local receipt). The
 * contract schema enforces 64-hex proofs and `hold_receipt` on Discard only.
 */
export type HoldBatchItem = {
	message_id: string;
	conversation_id: string;
	decision_token: string;
	body_sha256?: string;
	hold_receipt?: string;
};

export type HoldBatchResponse = {
	batch_id: string;
	receipts: HoldReceipt[];
};

// -- why it was held ----------------------------------------------------------

/**
 * One plain reason per family of hold codes. The families follow core's own
 * grouping (`desktop_team_bridge_holds._kind`, `hold_release.REVIEW_HOLD_CODES`,
 * the infra codes in `screening.HOLD_CODES`) so the person reads what the
 * screener actually did, not the machine word.
 */
export type HoldReason =
	| "new_work"
	| "review"
	| "unclear"
	| "not_screened"
	| "no_screener"
	| "records"
	| "unreadable"
	| "waiting"
	| "action"
	| "unscreened"
	| "other";

const REASON_BY_CODE: Readonly<Record<string, HoldReason>> = {
	// Hold-release class: the screener says the message asks for new work.
	work_scope_hold: "new_work",
	// The screener held it for the owner (cached model answer, review class).
	model_hold: "review",
	// The screener answered, but not with a usable verdict.
	model_refused: "unclear",
	reply_truncated: "unclear",
	parse_failed: "unclear",
	empty_reply: "unclear",
	bounce_without_category: "unclear",
	batch_unresolved: "unclear",
	// `screening_failed` is intentionally NOT mapped to a Discard-only reason:
	// core now offers re-screening Deliver on in-window rows (`can_deliver`), so
	// its reason comes from `unscreened` below and never claims Discard-only.
	// Nothing could screen right now; the connector retries on its own.
	screening_model_unavailable: "no_screener",
	runner_unavailable: "no_screener",
	provider_error: "no_screener",
	breaker_open: "no_screener",
	budget_exhausted: "no_screener",
	retry_later: "no_screener",
	// This machine's own records disagree or could not be trusted.
	write_once_conflict: "records",
	schema_damaged: "records",
	proof_corrupt: "records",
	policy_stale: "records",
	owner_mismatch: "records",
	owner_changed: "records",
	template_mismatch: "records",
	model_identity_unknown: "records",
	model_identity_mismatch: "records",
	// The message itself could not be checked as sent.
	body_hash_mismatch: "unreadable",
	envelope_unbound: "unreadable",
	envelope_malformed: "unreadable",
	invalid_content: "unreadable",
	invalid_content_type: "unreadable",
	size_exceeded: "unreadable",
	// Waits core documents as ones only the owner can clear (screening.py
	// "only they can fix"); its coarse `kind` says `waiting`, which would read
	// "will move on automatically" (review m2).
	sign_in_required: "action",
	consent_required: "action",
	owner_ineligible: "action",
	screener_required: "action",
	open_chief_of_staff: "action",
};

export function holdReason(
	item: Pick<HoldItem, "hold_code" | "kind" | "unscreened" | "can_deliver">,
): HoldReason {
	/* `screening_failed` copy follows `can_deliver` (which core owns): while
	   core keeps it Discard-only (`can_deliver: false`) the unscreened label's
	   "before you deliver it" instruction would contradict a lone Discard
	   button and an expired row's "Too old to deliver", so it keeps the
	   Discard-only `not_screened` sentence. Once core lets Deliver re-screen
	   it (`can_deliver: true`), it is an ordinary unscreened Deliver row. */
	if (item.hold_code === "screening_failed" && item.can_deliver !== true)
		return "not_screened";
	/* `unscreened` (#4212): no model read it, so a family reason such as
	   "Screening held it for you to review" would contradict the Unscreened
	   badge (copy C1). */
	if (item.unscreened === true) return "unscreened";
	const byCode = REASON_BY_CODE[item.hold_code];
	if (byCode) return byCode;
	// An unlisted code falls back on the daemon's coarse kind, then generic.
	if (item.kind === "owner_decision") return "review";
	if (item.kind === "screening") return "unclear";
	if (item.kind === "waiting") return "waiting";
	return "other";
}

export function holdReasonLabel(reason: HoldReason): string {
	switch (reason) {
		case "new_work":
			return t("ui.teamBridge.holds.reason.new_work");
		case "review":
			return t("ui.teamBridge.holds.reason.review");
		case "unclear":
			return t("ui.teamBridge.holds.reason.unclear");
		case "no_screener":
			return t("ui.teamBridge.holds.reason.no_screener");
		case "records":
			return t("ui.teamBridge.holds.reason.records");
		case "unreadable":
			return t("ui.teamBridge.holds.reason.unreadable");
		case "waiting":
			return t("ui.teamBridge.holds.reason.waiting");
		case "action":
			return t("ui.teamBridge.holds.reason.action");
		case "unscreened":
			return t("ui.teamBridge.holds.reason.unscreened");
		case "not_screened":
			return t("ui.teamBridge.holds.reason.not_screened");
		default:
			return t("ui.teamBridge.holds.reason.other");
	}
}

// -- what a row allows ----------------------------------------------------------

/**
 * The state a row is in, which decides its buttons and its one status line.
 * - `decided`: a Deliver/Discard is already recorded; no buttons.
 * - `open`: releasable; `deliver` / `discard` say which buttons exist.
 * - `deliver_expired`: releasable but past the Deliver window; Discard only.
 * - `not_releasable`: nothing to decide here (it clears or retries on its own,
 *   or this machine cannot release this kind).
 */
export type HoldAffordance =
	| { state: "decided"; word: HoldWord | null; outcome: string }
	| {
			state: "open" | "deliver_expired";
			deliver: boolean;
			discard: boolean;
	  }
	| { state: "not_releasable" };

/**
 * Core calls a completed Discard `rejected`; an operational `refused` is
 * not an owner rejection. Only an outcome consistent with the recorded word
 * can be presented as applied; unknowns must not read as success.
 */
export function holdDecisionStatus(
	word: HoldWord | null,
	outcome: string,
): "applied" | "pending" | "local" | "not_applied" {
	if (word && outcome === "pending") return "pending";
	if (word === "discard" && outcome === "discarded_local_unconfirmed")
		return "local";
	if (
		(word === "deliver" && outcome === "admitted") ||
		(word === "discard" && outcome === "rejected")
	)
		return "applied";
	return "not_applied";
}

/** The POST state is the recorded word, not confirmation it reached the hub. */
export function holdFromReceipt(
	item: HoldItem,
	word: HoldWord,
	receipt: HoldReceipt,
): HoldItem | null {
	if (
		receipt.message_id !== item.message_id ||
		!receipt.decided_at ||
		receipt.state !== (word === "deliver" ? "released" : "discarded")
	)
		return null;
	return {
		...item,
		actionable: false,
		releasable: false,
		can_deliver: false,
		can_discard: false,
		discard_receipt: null,
		decision: {
			word,
			decided_at: receipt.decided_at,
			outcome: receipt.outcome ?? "pending",
			key_id: receipt.key_id ?? null,
		},
	};
}

export function holdAffordance(
	item: HoldItem,
	now: number = Date.now(),
): HoldAffordance {
	if (item.decision) {
		const word = item.decision.word;
		return {
			state: "decided",
			word: word === "deliver" || word === "discard" ? word : null,
			outcome: item.decision.outcome,
		};
	}
	const deliver = item.can_deliver === true;
	const discard = item.can_discard === true;
	if (!deliver && !discard) return { state: "not_releasable" };
	/* Core is the sole authority on which words a row offers (`can_deliver` /
	   `can_discard`); no `hold_code` overrides Deliver here. "Too old to deliver"
	   applies only when the window is PAST and core still marks it releasable
	   with `can_deliver: false` (expired rows are Discard-only). */
	const until = item.deliver_until
		? Date.parse(item.deliver_until)
		: Number.NaN;
	if (!deliver && item.releasable && Number.isFinite(until) && until <= now) {
		return { state: "deliver_expired", deliver: false, discard };
	}
	return { state: "open", deliver, discard };
}

/**
 * The list's authority on whether the person owes this hold an answer. The
 * badges have only metadata; the inbox additionally knows if the required
 * proof can actually be shown or bound.
 *
 * WHY CORE DECIDES IT (local-operator #4358, operator report 2026-11-20). The
 * renderer used to re-derive this from `can_deliver` / `can_discard`, and
 * counted an expired hold whose body could no longer load: the badge said 1
 * while the row offered nothing. Core now serves `actionable` (undecided, has a
 * conversation, and Deliver or Discard open), so when it is present it wins
 * outright: a recorded decision (pending, applied or refused) is `false` there
 * and never counts again, and a valid new hold is `true` beside it.
 *
 * LEGACY FALLBACK (older core, no `actionable`): the previous rule, kept as
 * is so an older daemon's badge does not change under it. It can still
 * over-count a row whose body cannot load; that is the bug #4358 fixes at the
 * source, not one this side can resolve.
 */
export function isActionableHold(
	item: HoldItem,
	now: number = Date.now(),
): boolean {
	// A recorded attempt belongs in History even if a stale list flag says otherwise.
	if (item.decision) return false;
	if (typeof item.actionable === "boolean") return item.actionable;
	// No conversation id: the owner-audit join cannot find the message, so
	// it can never be decided here and must not hold the badge on (QA Q1).
	if (!item.conversation_id) return false;
	const a = holdAffordance(item, now);
	return a.state === "open" || a.state === "deliver_expired";
}

/**
 * Holds the person can act on now (`isActionableHold`). This is the number
 * added to the Approvals badge; a hold that only waits on the machine, or one
 * already decided, is listed but never counted.
 */
export function actionableHoldCount(
	page: Pick<HoldsPage, "items"> | null | undefined,
	now: number = Date.now(),
): number {
	if (!page) return 0;
	return page.items.filter((item) => isActionableHold(item, now)).length;
}

// -- refusals -----------------------------------------------------------------

/** The route's closed refusal codes (`desktop_team_bridge._HOLD_REFUSALS`). */
export function holdRefusalLabel(
	code: string | null | undefined,
	receipt = false,
): string {
	switch (code) {
		case "hold_release_off":
			return t("ui.teamBridge.holds.refusal.release_off");
		case "hold_not_releasable":
			return t("ui.teamBridge.holds.refusal.not_releasable");
		case "snapshot_stale":
			return receipt
				? t("ui.teamBridge.holdsBatch.stale_receipt")
				: t("ui.teamBridge.holds.refusal.stale");
		case "already_decided":
			return t("ui.teamBridge.holds.refusal.already_decided");
		case "deliver_expired":
			return t("ui.teamBridge.holds.refusal.deliver_expired");
		case "release_signing_unavailable":
			return t("ui.teamBridge.holds.refusal.signing_unavailable");
		/* The sender edited this message after it was held: the original can no
		   longer be released, and the edited version waits as its own hold. */
		case "hold_superseded":
			return t("ui.teamBridge.messageEdit.holds.superseded");
		default:
			return t("ui.teamBridge.holds.refusal.generic");
	}
}

// -- the body hash the decide binds ---------------------------------------------

const SHA256_HEX = /^[0-9a-f]{64}$/;

type HoldContent = {
	body?: string | null;
	attachments?: readonly unknown[] | null;
	attachment_count?: number | null;
	files?: readonly unknown[] | null;
	file_count?: number | null;
};

/** A count-only audit receipt is still shown by the attachment disclosure. */
export function holdAttachmentCounts(message: HoldContent | null) {
	return {
		images: Math.max(
			message?.attachments?.length ?? 0,
			message?.attachment_count ?? 0,
		),
		files: Math.max(message?.files?.length ?? 0, message?.file_count ?? 0),
	};
}

function hasLocalHoldContent(detail: JoinedDetail<HoldContent>): boolean {
	if (detail.state !== "ready") return false;
	const { images, files } = holdAttachmentCounts(detail.message);
	return Boolean(detail.message.body?.length || images + files > 0);
}

function hasValidReceipt(
	item: Pick<HoldItem, "discard_receipt">,
): item is { discard_receipt: string } {
	return (
		typeof item.discard_receipt === "string" &&
		SHA256_HEX.test(item.discard_receipt)
	);
}

/**
 * Which fingerprint a local hide is keyed by, or null when no hide may match.
 *
 * - `receipt`: an expired receipt row (`deliver_expired` with a valid receipt).
 *   Keyed by the receipt, so a re-screen (new receipt) brings the row back.
 * - `metadata`: every other undecided row. Whether a hide may match right now
 *   is decided by `canHideHoldLocally` from loaded content (and binding proof),
 *   never suppressed by `discard_receipt` alone; fingerprinting by id, code and
 *   hold time means a later body/revision change stops matching cleanly.
 */
function localHideKind(
	item: HoldItem,
	now?: number,
): "receipt" | "metadata" | null {
	if (item.decision) return null;
	const a = holdAffordance(item, now);
	if (a.state === "deliver_expired" && hasValidReceipt(item)) return "receipt";
	return "metadata";
}

function canMatchLocalHide(item: HoldItem, now?: number): boolean {
	return localHideKind(item, now) !== null;
}

export function canHideHoldLocally(
	item: HoldItem,
	detail: JoinedDetail<HoldContent>,
	now?: number,
): boolean {
	const kind = localHideKind(item, now);
	if (kind === null || detail.state === "loading") return false;
	if (hasLocalHoldContent(detail)) return false;
	/* A metadata row whose withheld body still carries a hash has a real,
	   body-bound Discard; it is not stuck, so it is not hidden instead. */
	if (
		kind === "metadata" &&
		detail.state === "ready" &&
		(detail.binding.state === "shown" || detail.binding.state === "withheld")
	)
		return false;
	return true;
}

/** Store a separate fingerprint, never the receipt used by a disposition. */
export async function addLocalHoldRevisions(
	accountId: string,
	page: HoldsPage,
): Promise<HoldsPage> {
	const items = await Promise.all(
		page.items.map(async (item) => {
			const kind = accountId ? localHideKind(item) : null;
			if (!kind) return item;
			try {
				const digest = await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(
						JSON.stringify(
							kind === "receipt"
								? [
										"team-bridge-local-hold-hide-v1",
										accountId,
										item.message_id,
										item.discard_receipt,
									]
								: /* Distinct tag: a metadata fingerprint can never
									   collide with a receipt one. */
									[
										"team-bridge-local-hold-hide-meta-v1",
										accountId,
										item.message_id,
										item.conversation_id,
										item.hold_code,
										item.held_at,
									],
						),
					),
				);
				const localHideRevision = Array.from(new Uint8Array(digest), (byte) =>
					byte.toString(16).padStart(2, "0"),
				).join("");
				return { ...item, localHideRevision };
			} catch {
				// A local presentation feature must not make the server's queue unreadable.
				return item;
			}
		}),
	);
	return { ...page, items };
}

// In-memory eligibility only. Include old-core audit coordinates and the exact
// receipt so an exclusion cannot obscure a replaced hold on a later list poll.
export function holdInboxRevision(item: HoldItem): string {
	return JSON.stringify([
		item.message_id,
		item.conversation_id,
		item.seq,
		item.thread_root_id ?? null,
		item.held_at,
		item.kind,
		item.hold_code,
		item.discard_receipt ?? null,
		item.releasable,
		item.can_deliver,
		item.can_discard,
		item.deliver_until,
	]);
}

/** Same local-hide projection for the queue and both badges. */
export function isHoldHiddenLocally(
	item: HoldItem,
	revisions: ReadonlySet<string>,
): boolean {
	return Boolean(
		item.localHideRevision &&
			canMatchLocalHide(item) &&
			revisions.has(item.localHideRevision),
	);
}

function reconcileHoldItems(
	items: readonly HoldItem[],
	recorded: readonly HoldItem[],
	persisted: readonly HoldItem[],
): Map<string, HoldItem> {
	const byId = new Map(items.map((item) => [item.message_id, item]));
	// A POST receipt wins over an undecided list row until the next poll.
	// A decision in a subsequent list (including a refusal) is authoritative.
	for (const item of recorded) {
		if (item.decision && !byId.get(item.message_id)?.decision)
			byId.set(item.message_id, item);
	}
	for (const item of persisted) {
		if (item.decision) byId.set(item.message_id, item);
	}
	return byId;
}

export type HeldLookupScope = "waiting" | "history";

/**
 * The minimal set of holds whose owner-audit detail the given scope renders
 * (or checks for local-hide recovery), never everything on the hold list:
 * - `waiting` (default): undecided `isActionableHold` rows from `items` plus
 *   locally hidden rows whose recovery check reads content. NEVER decided
 *   `archived`/`decision` History rows — core's `_hold_history` can return
 *   100 archived rows on cold Approvals mount, and looking them up while
 *   Waiting is shown spent 100–200 GETs against the hub's shared 120/min
 *   `conversation-reads` budget (review round 1, M1).
 * - `history`: decided rows rendered in History plus locally hidden rows.
 *   Mounted only while History is actually rendered (`HeldHistorySection`).
 * Non-actionable undecided infrastructure holds (`breaker_open`,
 * `provider_error`, `actionable: false`, no `decision`) are excluded in every
 * scope.
 */
export function heldLookupCandidates(
	items: readonly HoldItem[],
	revisions: ReadonlySet<string>,
	recorded: readonly HoldItem[] = [],
	persisted: readonly HoldItem[] = [],
	now?: number,
	scope: HeldLookupScope = "waiting",
): HoldItem[] {
	const out: HoldItem[] = [];
	for (const item of reconcileHoldItems(items, recorded, persisted).values()) {
		if (!item.conversation_id) continue;
		const include =
			scope === "history"
				? Boolean(item.decision) || isHoldHiddenLocally(item, revisions)
				: (!item.decision && isActionableHold(item, now)) ||
					isHoldHiddenLocally(item, revisions);
		if (include) out.push(item);
	}
	return out;
}

/**
 * Whether a `ready` detail carries a body verified against the served hash
 * (`shown`, or `withheld` which still has a real hash-bound Discard). `mismatch`
 * and body-less `none` are `ready` reads but arm NO Deliver/Discard proof —
 * showing them in Waiting produces a card with zero buttons and no information.
 */
export function hasVerifiedHoldBinding(
	detail: JoinedDetail<HoldContent>,
): boolean {
	return (
		detail.state === "ready" &&
		(detail.binding.state === "shown" || detail.binding.state === "withheld")
	);
}

/**
 * Ready-only Waiting and decision-only History.
 *
 * WHY READY-ONLY (operator instruction 2026-12-26: "ideally we only see
 * approvals when they're ready and have actual information associated with
 * them otherwise they should just be filtered out"). A row enters `waiting`
 * ONLY when `isActionableHold` and its detail `hasVerifiedHoldBinding` (sender
 * and a hash-bound body loaded). Rows still `loading` or `unavailable` or with
 * an unusable `mismatch`/`none` binding are omitted from `waiting` (never
 * shown as "Unknown sender" receipt-only cards or zero-button cards), and
 * non-actionable undecided machine/infrastructure holds are omitted from
 * Decision history (which holds real `decision` rows plus `hidden` local
 * recovery items). Presentation-only: drive detail queries from
 * `heldLookupCandidates`, not from this projection.
 */
export function projectHeldMessages(
	items: readonly HoldItem[],
	revisions: ReadonlySet<string>,
	detail: (item: HoldItem) => JoinedDetail<HoldContent>,
	recorded: readonly HoldItem[] = [],
	persisted: readonly HoldItem[] = [],
	now?: number,
) {
	const waiting: HoldItem[] = [];
	const history: HoldItem[] = [];
	const hidden: HoldItem[] = [];
	const recovered: string[] = [];
	for (const item of reconcileHoldItems(items, recorded, persisted).values()) {
		const found = detail(item);
		if (item.localHideRevision && isHoldHiddenLocally(item, revisions)) {
			if (!hasLocalHoldContent(found)) {
				hidden.push(item);
				continue;
			}
			recovered.push(item.localHideRevision);
		}
		if (isActionableHold(item, now)) {
			if (hasVerifiedHoldBinding(found)) waiting.push(item);
			continue;
		}
		if (item.decision) history.push(item);
	}
	return { waiting, history, hidden, recovered };
}

/** Use immutable list/receipt clocks, not the order in which audit joins load. */
export function sortHoldInbox(
	items: readonly HoldItem[],
	tab: "waiting" | "history",
) {
	const time = (item: HoldItem) =>
		Date.parse(
			(tab === "history"
				? (item.decision?.decided_at ?? item.held_at)
				: item.held_at) ?? "",
		);
	return [...items].sort((a, b) => {
		const left = time(a);
		const right = time(b);
		if (Number.isFinite(left) && Number.isFinite(right) && left !== right)
			return tab === "history" ? right - left : left - right;
		if (Number.isFinite(left) !== Number.isFinite(right))
			return Number.isFinite(left) ? -1 : 1;
		return a.message_id < b.message_id
			? -1
			: a.message_id > b.message_id
				? 1
				: 0;
	});
}

/**
 * What the decide may bind, from the body the person was SHOWN. The daemon
 * compares `body_sha256` with the bytes its screener read and refuses
 * `snapshot_stale` on any difference (S-11), so the hash is the record of what
 * the owner consented to.
 *
 * - `shown`: the body is on screen; hashed here as UTF-8, as core's
 *   `_body_sha256_bytes` does. Deliver and Discard may bind it.
 * - `withheld`: the audit withheld the body (`body: null`). Nobody saw it, so
 *   Deliver is NEVER armed (security S-2); Discard, the safe direction, may
 *   bind the served hash.
 * - `mismatch`: the served hash disagrees with the shown text, so the view
 *   cannot be trusted and nothing is armed (QA Q2 gives it a reason line).
 * - `none`: no usable hash at all.
 */
export type BodyBinding =
	| { state: "shown"; hash: string }
	| { state: "withheld"; hash: string }
	| { state: "mismatch" }
	| { state: "none" };

export async function bindShownBody(
	body: string | null | undefined,
	bodyHash: string | null | undefined,
): Promise<BodyBinding> {
	const served = typeof bodyHash === "string" && SHA256_HEX.test(bodyHash);
	if (typeof body !== "string")
		return served
			? { state: "withheld", hash: bodyHash as string }
			: { state: "none" };
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(body),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	if (typeof bodyHash === "string" && bodyHash !== "" && bodyHash !== hex)
		return { state: "mismatch" };
	return { state: "shown", hash: hex };
}

/*
 * HIDDEN CHARACTERS (security S-6). Unicode tag characters (U+E0000-E007F),
 * bidi controls and other format / default-ignorable code points take no
 * visible space, but a model reads them: the "ASCII smuggling" carrier. The
 * hash covers them, so a body that LOOKS like one benign line can bind a
 * payload nobody saw, and no expand step can reveal it. Core already treats
 * the class as hostile: `hold_release.strict_release_reason` refuses any
 * `unicodedata.category == "Cf"` character. This mirrors that set (`\p{Cf}`)
 * plus `\p{Default_Ignorable_Code_Point}`, which adds the invisible non-Cf
 * fillers (e.g. U+034F, U+115F, U+3164).
 *
 * The one exception is what ordinary emoji need: U+200D ZERO WIDTH JOINER
 * between two pictographs (family, profession sequences) and the variation
 * selectors U+FE0E/U+FE0F after a character. Everything else, tag runs
 * included, makes the body Discard-only.
 */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const VARIATION_SELECTOR = /^[\uFE0E\uFE0F]$/u;
const EMOJI_MODIFIER = /^\p{Emoji_Modifier}$/u;

export function hasHiddenCharacters(body: string | null | undefined): boolean {
	if (typeof body !== "string" || !INVISIBLE.test(body)) return false;
	const chars = Array.from(body);
	for (let index = 0; index < chars.length; index += 1) {
		const char = chars[index];
		if (!INVISIBLE.test(char)) continue;
		/* S-9: a selector is presentation only directly after a visible base,
		   and one per base. A run of them (or one after a format character)
		   renders at zero width and can carry a covert bit channel, so it
		   counts as hidden. */
		if (VARIATION_SELECTOR.test(char)) {
			const previous = index > 0 ? chars[index - 1] : undefined;
			if (previous !== undefined && !INVISIBLE.test(previous)) continue;
			return true;
		}
		if (char === "\u200D") {
			// Walk back over selectors and skin-tone modifiers to the base.
			let back = index - 1;
			while (
				back >= 0 &&
				(VARIATION_SELECTOR.test(chars[back]) ||
					EMOJI_MODIFIER.test(chars[back]))
			)
				back -= 1;
			const next = chars[index + 1];
			if (
				back >= 0 &&
				PICTOGRAPH.test(chars[back]) &&
				next !== undefined &&
				PICTOGRAPH.test(next)
			)
				continue;
		}
		return true;
	}
	return false;
}

/**
 * Which buttons may be pressed now: the daemon's affordance, narrowed by what
 * the person has actually seen. Deliver needs a `shown` body seen in full
 * with nothing hidden in it (S-6); Discard needs any bindable hash.
 */
export function armedWords(
	affordance: HoldAffordance,
	binding: BodyBinding,
	seenInFull: boolean,
	hidden = false,
): { deliver: boolean; discard: boolean } {
	if (affordance.state !== "open" && affordance.state !== "deliver_expired")
		return { deliver: false, discard: false };
	return {
		deliver:
			affordance.deliver && binding.state === "shown" && seenInFull && !hidden,
		discard:
			affordance.discard &&
			(binding.state === "shown" || binding.state === "withheld"),
	};
}

/**
 * The order the owner works the list in (UX U5). Core lists oldest first, so
 * expired rows would bury the ones still deliverable: deliverable rows come
 * first, soonest deadline first, then Discard-only rows, then rows with
 * nothing to decide, then decided ones.
 *
 * Inside a group: oldest `held_at` first, the message id breaking ties. The
 * order reads only list metadata, never the body or its loading state, so a
 * body arriving, a refresh or an expansion never moves a row under the
 * person's pointer; and it does not depend on the order the daemon happened
 * to serve (#4358 added the same id tie-break on its side).
 */
export function sortHolds(
	items: readonly HoldItem[],
	now: number = Date.now(),
): HoldItem[] {
	const rank = (item: HoldItem) => {
		const a = holdAffordance(item, now);
		if (a.state === "open" && a.deliver) return 0;
		if (a.state === "open" || a.state === "deliver_expired") return 1;
		if (a.state === "not_releasable") return 2;
		return 3;
	};
	const deadline = (item: HoldItem) => {
		const value = item.deliver_until
			? Date.parse(item.deliver_until)
			: Number.NaN;
		return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
	};
	const heldAt = (item: HoldItem) => {
		const value = item.held_at ? Date.parse(item.held_at) : Number.NaN;
		// An unknown hold time sorts last in its group, not first.
		return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
	};
	const byHeld = (a: HoldItem, b: HoldItem) => {
		const left = heldAt(a);
		const right = heldAt(b);
		if (left !== right) return left < right ? -1 : 1;
		if (a.message_id === b.message_id) return 0;
		return a.message_id < b.message_id ? -1 : 1;
	};
	return [...items].sort(
		(a, b) =>
			rank(a) - rank(b) ||
			(rank(a) === 0 ? deadline(a) - deadline(b) : 0) ||
			byHeld(a, b),
	);
}

// -- decide proofs (loaded body hashes only) ------------------------------------

/**
 * Body/allowed-action checks shared by the inbox row and the actual click.
 * Only body-bound proofs arm buttons here: approvals are listed only once the
 * owner-audit body/binding is `ready`, so neither single-row buttons nor batch
 * Discard ever send an unread `hold_receipt` for an unseen message. Deliver
 * still requires a `shown` body (`armedWords` also enforces no hidden
 * characters at the row level via `hidden`).
 */
export function holdRowProofs(
	item: HoldItem,
	detail: JoinedDetail<HoldContent>,
	now?: number,
) {
	const affordance = holdAffordance(item, now);
	const binding = detail.state === "ready" ? detail.binding : null;
	const hidden =
		detail.state === "ready" && hasHiddenCharacters(detail.message.body);
	const actionable = isActionableHold(item, now);
	const body =
		actionable && binding
			? armedWords(affordance, binding, true, hidden)
			: null;
	return {
		affordance,
		binding,
		hidden,
		armed: {
			deliver: body?.deliver ?? false,
			discard: body?.discard ?? false,
		},
	};
}

/** The body-hash proof a press may send, or null when that word is not armed. */
export function holdDecideProof(
	word: HoldWord,
	input: {
		armed: { deliver: boolean; discard: boolean };
		binding: BodyBinding | null;
	},
): HoldProof | null {
	const hash =
		input.binding &&
		(input.binding.state === "shown" || input.binding.state === "withheld")
			? input.binding.hash
			: null;
	if (word === "deliver")
		return input.armed.deliver && input.binding?.state === "shown" && hash
			? { body_sha256: hash }
			: null;
	if (!input.armed.discard || !hash) return null;
	return { body_sha256: hash };
}

/** A human confirms this closed set, never the live list. Copies are essential:
 * a refresh or a new arrival must not replace the record/proof consent covered.
 * The entry carries only a proof the single-row gates arm for its word:
 * Discard accepts a body-hash (or unread receipt) proof; Deliver accepts ONLY a
 * hash bound to the shown body with nothing hidden in it.
 */
export type HoldSnapshotEntry = { item: HoldItem; proof: HoldProof };
/** Former discard-only name; kept so existing callers and tests compile. */
export type DiscardSnapshotEntry = HoldSnapshotEntry;

/** Core's `decision_token` shape; a row without one cannot join a batch chunk. */
const DECISION_TOKEN = /^decision-v1:[0-9a-f]{64}$/;

export function hasValidDecisionToken(
	item: Pick<HoldItem, "decision_token">,
): boolean {
	return (
		typeof item.decision_token === "string" &&
		DECISION_TOKEN.test(item.decision_token)
	);
}

/** Minimal detail view the snapshot gates read; `message` is only consulted
 * for Deliver's hidden-character check (the same rule `holdRowProofs` uses). */
type SnapshotDetail = {
	state: "loading" | "unavailable" | "ready";
	binding?: BodyBinding;
	message?: { body?: string | null } | null;
};

/**
 * Freeze the currently eligible holds for one bulk word. Reuses the exact
 * single-row gates so a bulk action can never arm a row its row button does
 * not:
 * - Deliver requires `can_deliver`, a `shown` body binding, no hidden
 *   characters, and only a `body_sha256` proof (never `hold_receipt`). When
 *   `requireDecisionToken` is set (batch-capable core) tokenless rows are
 *   excluded too — they would fail an atomic chunk.
 * - Discard keeps the shipped body-hash/unread-receipt rules unchanged.
 */
export function captureHoldSnapshot(
	word: HoldWord,
	items: readonly HoldItem[],
	detail: (item: HoldItem) => SnapshotDetail,
	now?: number,
	{ requireDecisionToken = false }: { requireDecisionToken?: boolean } = {},
): HoldSnapshotEntry[] {
	return sortHolds(items, now).flatMap((item) => {
		if (!isActionableHold(item, now)) return [];
		if (requireDecisionToken && !hasValidDecisionToken(item)) return [];
		const found = detail(item);
		if (found.state !== "ready" || !found.binding) return [];
		const binding = found.binding;
		const affordance = holdAffordance(item, now);
		if (word === "discard") {
			const discard = armedWords(affordance, binding, false).discard;
			const proof = holdDecideProof("discard", {
				armed: { deliver: false, discard },
				binding,
			});
			return proof ? [{ item: { ...item }, proof: { ...proof } }] : [];
		}
		const hidden = hasHiddenCharacters(found.message?.body);
		const armed = armedWords(affordance, binding, true, hidden);
		const proof = holdDecideProof("deliver", { armed, binding });
		return proof ? [{ item: { ...item }, proof: { ...proof } }] : [];
	});
}

/** Frozen Discard selection (the shipped Dismiss all snapshot). */
export function captureDiscardSnapshot(
	items: readonly HoldItem[],
	detail: (item: HoldItem) => SnapshotDetail,
	now?: number,
): HoldSnapshotEntry[] {
	return captureHoldSnapshot("discard", items, detail, now);
}

/** Frozen Deliver selection (Approve all): deliverable NOW, body-hash bound. */
export function captureApproveSnapshot(
	items: readonly HoldItem[],
	detail: (item: HoldItem) => SnapshotDetail,
	now?: number,
	options: { requireDecisionToken?: boolean } = {},
): HoldSnapshotEntry[] {
	return captureHoldSnapshot("deliver", items, detail, now, options);
}

const MESSAGE_ID_PREFIX = /^(?:bcmsg|bmsg)_/;

/**
 * A short, stable reference for a row whose sender and text cannot load: the
 * only identity such a row has, so the confirm step can name WHICH message.
 *
 * The FIRST 8 characters of the bare id (copy C4): `lop team-bridge holds`
 * prints the full id start-first and people name a message by its start
 * ("5ac4b3e8…"), so the reference must match what they see elsewhere.
 * Display only: the decide still binds the full id and the receipt.
 */
export function holdReference(messageId: string): string {
	const bare = messageId.replace(MESSAGE_ID_PREFIX, "");
	return bare.length > 8 ? bare.slice(0, 8) : bare;
}

/**
 * The join's answer for one hold, kept pure so the "never spins forever" rule
 * is testable (QA Q1): a hold with no conversation id has no lookup to wait
 * for, so it is `unavailable` at once, never `loading`.
 */
export type JoinedDetail<M> =
	| { state: "loading" }
	| { state: "unavailable" }
	| { state: "ready"; message: M; tenantId: string; binding: BodyBinding };

export function resolveHoldDetail<M extends { id: string }>(
	item: Pick<HoldItem, "message_id" | "conversation_id">,
	input: {
		auditSupported: boolean;
		lookup?: {
			pending: boolean;
			found?: { message: M; tenantId: string } | null;
		};
		binding?: { pending: boolean; value?: BodyBinding };
	},
): JoinedDetail<M> {
	if (!input.auditSupported || !item.conversation_id)
		return { state: "unavailable" };
	if (!input.lookup || input.lookup.pending) return { state: "loading" };
	const found = input.lookup.found;
	if (!found || found.message.id !== item.message_id)
		return { state: "unavailable" };
	if (!input.binding || input.binding.pending || !input.binding.value)
		return { state: "loading" };
	return {
		state: "ready",
		message: found.message,
		tenantId: found.tenantId,
		binding: input.binding.value,
	};
}
