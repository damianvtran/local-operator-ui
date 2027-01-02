import type { BrowserHandoff } from "./browser-handoff";
import type {
	SettingsIntent,
	SettingsIntentKind,
	TagRef,
} from "./desktop-contract";
// These are the canonical backend wire shapes, not legacy agent/job identities.
// Owner state revisions and HTTP semantic receipt cursors are independent. See
// docs/desktop-controls.md before implementing replay or notifications.
export type CanonicalSessionId = string;
/** Returned by session_catalogue version 2. The backend owns status precedence,
 * active/previous partition and order; clients must not infer them from read state.
 *
 * `code` stays a plain `string` rather than a union of the codes this build knows,
 * and that is the contract rather than a shortcut: the vocabulary belongs to the
 * backend, which reaches a client as soon as the runtime is upgraded and without
 * any change here, so a union would turn every runtime that learns a new state
 * (`delegating` is the newest) into a compile error in a renderer that was never
 * asked to care. A client's job with a code it does not recognise is to show it as
 * unknown rather than to normalise it into a state it does understand. */
export type SessionCatalogueStatus = { code: string; label: string };
export type SessionBinding = {
	agent: string | null;
	team: string | null;
	/**
	 * Whether the recorded team is IN FORCE on the device that owns the session
	 * (core damianvtran/local-operator#5040). Only a REMOTE row's binding
	 * (`locality: "remote"`) carries it, and only when `team` is set:
	 *
	 * - `false`: the team is recorded but detached on the owner device (its
	 *   definition was edited there and the running session dropped it), so the
	 *   session is running WITHOUT its team's brief;
	 * - `true`: the team is in force;
	 * - ABSENT: not reported (an older core or owner, or no team). Draw exactly
	 *   what a row drew before the field existed.
	 *
	 * Never `null` on the wire, and local rows never carry it. The sidebar reads
	 * only `=== false` (`remoteTeamDetachedClause` in `chat-remote.ts`), so an
	 * absent key and `true` are the same picture - which is what lets this
	 * build and the core change ship in either order.
	 */
	team_attached?: boolean;
};
/**
 * Why the core is holding a temporary chat open rather than counting its idle
 * window down (contract §2.2, a CLOSED enum the copy is keyed off). A code
 * this build does not know is drawn as "held" without a reason rather than
 * guessed at.
 */
export type TemporaryHoldCode =
	| "running"
	| "on_screen"
	| "open_ask"
	| "armed_wake"
	| "armed_monitor"
	| "unread_mail"
	| "operator_hold"
	| "unseen_result"
	| "unsaved_files"
	| "linked"
	| "cannot_verify";
/**
 * A temporary chat's state as the core computes it (`features.temporary_chats`,
 * wire §2.3, frozen). `null` on the row is the explicit "not temporary".
 */
export type SessionTemporaryInfo = {
	/** Epoch seconds. */
	marked_at: number;
	/** The idle window in force (15, 30, 120 or 1440). */
	idle_minutes: number;
	/** Epoch seconds, or `null` while a hold applies. */
	deletes_at: number | null;
	hold: TemporaryHoldCode | string | null;
};
/**
 * Who OPENED a conversation, when it was an agent rather than the operator.
 *
 * Present ONLY on a session an agent opened as an explicitly-requested parallel
 * workstream, and present in BOTH values' senses: the object being here at all is
 * the fact ("this is not one of your own chats"), which is why the sidebar draws
 * a marker from its presence rather than from any member. Absent/null on every
 * conversation the operator opened himself, on every ephemeral machine-started
 * session, and on every backend that predates the field - so a client that
 * ignores it renders exactly the list it rendered before.
 *
 * EVERY MEMBER IS INDEPENDENTLY NULLABLE, and that is the normal case rather than
 * a defect: a requester's identity is a fact the backend may hold none of. The
 * three name the requesting side from three angles - `agent` is its role/agent
 * identity, `label` its conversation name, `session` its session id - so a
 * renderer must read each one separately and never require another. `label` is
 * free text (a conversation name) and may be arbitrarily long, so a surface that
 * prints it has to bound and truncate it, the way it bounds an agent name.
 */
export type SessionOpenedBy = {
	agent: string | null;
	label: string | null;
	session: string | null;
};
export type SessionCatalogueRow = {
	id: CanonicalSessionId;
	name: string;
	mtime: number;
	/**
	 * When the conversation was BORN, in epoch SECONDS - the backend's
	 * `session_created_at`: the canonical `created_at.json` record, or the
	 * directory's birth time when that record is absent, and `0.0` when neither
	 * can be read.
	 *
	 * The second clock on this row, beside `mtime` (the activity clock the
	 * sidebar's bins read by default): the "Created" basis reads THIS one, and it
	 * is optional because a backend that predates the field simply does not send
	 * it - absent and a non-positive value are the same answer to the same
	 * question ("no birth time"), which is why the reader refuses `<= 0` rather
	 * than printing 1970 (`rowTimeMs` in `chat-list-sections.ts`).
	 */
	created_at?: number | null;
	preview: string;
	live_state: string;
	pending: string | null;
	/**
	 * How many QUEUED asks this conversation has open — the sidebar's
	 * outstanding-asks state.
	 *
	 * A SECOND state beside `pending`, never a widening of it: `pending` is the
	 * APPROVAL queue (the thing that is genuinely blocking), and the whole point of
	 * the split is that a session with asks outstanding may be happily WORKING.
	 * Folding the two would make the sidebar call a working session
	 * "waiting for you", which is the mislabel design §5 header forbids.
	 *
	 * ABSENT and `0` are the same answer (no badge), and absence is the ordinary
	 * case on a backend that does not publish queued asks at all — the affordance
	 * disappears at zero rather than drawing a zero badge.
	 */
	asks_open?: number | null;
	active: boolean;
	/**
	 * Whether this conversation is pinned, as the BACKEND's pin store holds it.
	 *
	 * ALWAYS PRESENT, both values, on EVERY row - the one field on this shape that
	 * may not be omitted. `replaceSessionRows` -> `mergeRow` in
	 * `canonical-sessions-store.ts` is `{...current, ...incoming}` under the rule
	 * "an absent key is not a claim", so a backend that omitted `pinned` on an
	 * unpinned row would leave a stale optimistic `true` immortal: the row would
	 * keep its glyph and its section membership after a successful unpin
	 * somewhere else. Sending both values is what makes a list read settle the
	 * field.
	 *
	 * The store behind it is shared with the terminal: it is the TUI's
	 * `sidebar-pins.json` in the backend's own config root
	 * (`local_operator/tui/sidebar_pins.py`), which is why `pinned` is the
	 * backend's answer rather than this client's - a pin made with `f10` in a
	 * terminal and a pin made here are the same pin.
	 */
	pinned: boolean;
	/** Durable assignments; absence supports backends predating session_tags. */
	tags?: TagRef[];
	/** Opaque assignment revision; older cores omit it. Compare only by equality. */
	tags_revision?: string;
	/** Explicit primary ID (a member of tags), or null for Untagged. */
	primary?: string | null;
	/**
	 * Whether this conversation is ARCHIVED, as the backend's own store holds it.
	 *
	 * ALWAYS PRESENT, both values, on EVERY row, for the reason the pin flag
	 * carries on its sibling: `replaceSessionRows` -> `mergeRow` in
	 * `canonical-sessions-store.ts` is `{...current, ...incoming}` under the rule
	 * "an absent key is not a claim", so a backend that omitted `archived` on a
	 * live row would leave this client's optimistic `true` immortal - the row would
	 * stay out of `Active chats` after an unarchive made somewhere else (the
	 * terminal, another window), with nothing on screen to press to fix it.
	 *
	 * The list route's own `include_archived` decides whether archived rows are in
	 * the ANSWER at all, and it defaults to `false` so a client that predates this
	 * field keeps the list it had. This app asks for them (`include_archived: true`,
	 * see `fetchSessions`): it partitions them out of every default list itself,
	 * which is what lets it both know the state of a conversation it has open and
	 * offer unarchive from the row that found it. A backend that answered the flag
	 * by omitting archived rows could do neither.
	 */
	archived: boolean;
	/**
	 * The TEMPORARY-chat state (`features.temporary_chats`), `null` meaning "not
	 * temporary". Always present on a capable core, like `archived` and for its
	 * reason (the merge's "absent key is not a claim" rule); optional here only
	 * because an older core never sends it, which reads as not temporary.
	 */
	temporary?: SessionTemporaryInfo | null;
	status: SessionCatalogueStatus;
	binding: SessionBinding;
	/**
	 * The agent that opened this conversation, when one did. See
	 * `SessionOpenedBy` for why its PRESENCE is the fact and why every member
	 * inside it may be null.
	 */
	opened_by?: SessionOpenedBy | null;
	/**
	 * The local agent this conversation is bound to, by ID, and that agent's
	 * picture digest (agent profile pictures contract, 2026-10-30).
	 *
	 * Carried ON THE ROW so the sidebar never fetches per row to learn whether a
	 * picture exists: `avatar_sha256` null or absent means "draw the glyph", and
	 * a value is the content address the renderer reads the bytes by. Both are
	 * optional because a backend that predates the field omits them, which keeps
	 * every row exactly as it rendered before.
	 */
	agent_id?: string | null;
	avatar_sha256?: string | null;
	attention?: CompletionAttention;
	/**
	 * The feed's stamp for `status`, when the backend served this row knows it.
	 *
	 * `status_revision` counts what the feed process published for THIS session
	 * and `status_epoch` names that process, so a `session_status` frame and this
	 * list row can be ordered against each other instead of the newer of the two
	 * being whichever arrived last. Both are omitted together on a backend that
	 * has no status channel (or has published nothing for this session yet), and
	 * absent means exactly that: no stamp, so the row cannot win an ordering
	 * argument it has no evidence for.
	 */
	status_revision?: number;
	status_epoch?: string;
	/**
	 * How many subagents this session owns that are RUNNING, and how many are
	 * waiting for capacity, as the record behind the row reports them.
	 *
	 * Declared here rather than only reached through the store's index signature
	 * so the two readings are typed where they are the same fact the row's
	 * `status` already carries: the backend folds them into `status.label` and
	 * the app draws no second copy of them, so this is honest typing of a wire
	 * key, not new plumbing.
	 *
	 * `null` means "this build does not report" - a runtime older than the
	 * fields, or one that cannot see them - and is deliberately NOT `0`: a
	 * session this client could not ask about must never be shown as one with
	 * no subagents, so every reader fails toward "unknown". Optional as well as
	 * nullable because the fields are absent on a backend that has never sent
	 * them, and absent and `null` are the same answer to the same question.
	 */
	subagents_running?: number | null;
	subagents_queued?: number | null;
	/**
	 * Whether the session still has work running beside or after its own turn
	 * (a subagent running or queued, a background job, an armed wait). Core
	 * derives it from the counts on this row, independent of `status.code` and
	 * not suppressed by a build drain; absent on a backend older than the
	 * field, which `hasBackgroundWork` reads as "fall back to the code".
	 */
	background_work?: boolean;
	/**
	 * -- THE MESH'S FLAT LOCALITY FIELDS, on every row of a listing that asked for
	 * them (`include_peers`, gated on `features.peers`).
	 *
	 * `locality` is the only field that answers which device holds this row, and the
	 * backend's own model says so: `peer` (the nested block) is `null` on every row
	 * this shape describes, "so a reader must take `peer: null` as 'this row carries
	 * no nested block' and never as 'this row is local'". `locality` is therefore
	 * always present with a value - `"local"` for a row on this device, `"remote"`
	 * for one another device holds - while the rest are `""`/`true` on a local row,
	 * present-with-a-value rather than omitted, which is the same "an absent key is
	 * not a claim" rule `pinned` states above: a row that MOVED home must be able to
	 * SETTLE its stale `remote` mark rather than keep it forever.
	 *
	 * OPTIONAL HERE AND REQUIRED ON THE WIRE, deliberately: they arrive only from a
	 * listing that asked for peers (and only from a backend new enough to know them),
	 * so a reader of this type must treat absence as "not asked / not answered" and
	 * never as "remote" or "unreachable". The Mesh tab is the one reader, and it
	 * normalises rather than casts (`features/mesh/mesh-types.ts`).
	 */
	locality?: "local" | "remote" | "cloud";
	/** Zoned server evidence only; older Cloud projections expose heartbeat mtime. */
	conversation_activity_at?: string | null;
	/** Cloud-only discriminator: present on Radient Cloud rows (`locality === "cloud"`). */
	host_kind?: string;
	/** Upstream cloud session id for `/v1/desktop/cloud-sessions/...` calls (canonical `session_id` is `cloud:<id>`). */
	cloud_session_id?: string;
	/** The device that holds it; `""` on a local row's own catalogue entry. */
	owner_device?: string;
	owner_device_name?: string;
	/** Whether the owning device answered the poll that produced this row. */
	reachable?: boolean;
	/** One sentence when `reachable` is false, in the backend's own words. */
	unreachable_reason?: string;
};

/*
 * `GET /v1/desktop/peers`'s LINK VERDICT, and the evidence behind it.
 *
 * WHY THIS LIVES IN THE SHARED CONTRACT rather than only beside the mesh
 * normaliser (`features/mesh/mesh-types.ts` reads it): these are additive wire
 * fields on a route every mesh surface consumes, and the distinction they carry
 * is a transport fact rather than a presentation choice. A refused TCP connection,
 * a timeout, and a TCP connection whose handshake closes with no reason are three
 * different observations, and they call for three different operator actions: the
 * first two mean the peer's relay is not listening or the address is unreachable
 * (fix the peer's process, or its address), while the third means the peer's
 * process answered and then refused THIS device (a membership/epoch problem).
 * Collapsing them into `reachable: false` and one sentence is what made the Mesh
 * tab tell all three stories with the same words.
 *
 * ABSENCE IS "NOT KNOWN", NEVER A DEFAULT. A backend older than these fields
 * omits them, and every reader must render the older single sentence instead of
 * inventing a verdict. `attempts` is the per-address evidence (one row per
 * endpoint actually dialled); `remote_relay` is the backend's DERIVED reading of
 * the peer's relay (`not_listening` when no endpoint connected AND at least one
 * refused TCP — the host answered and nothing listened; the property's own doc
 * carries the measured rule), not a probe this client performs; and `link_state`
 * is the aggregate verdict.
 */
export type PeerLinkState =
	| "reachable"
	| "relay_down"
	| "address_unreachable"
	| "handshake_refused"
	| "not_attempted"
	| "no_endpoint"
	| "not_a_member"
	/**
	 * CLIENT-ONLY, never sent by a conforming backend: the fallback a reader derives
	 * from the old `reachable` boolean when `link_state` is absent. It deliberately
	 * says only what the old wire could support, so no surface can present a refused
	 * connection or a closed handshake as an observed fact this client never saw.
	 */
	| "unreachable_legacy";

/** The peer relay's derived state, as the backend saw it on this read. */
export type PeerRelayState = "running" | "not_listening" | "unknown";

/** One address the relay dialled, and what that attempt observed. */
export type PeerAttempt = {
	endpoint: string;
	/** True only when the wire said the TCP connection was established. */
	connected: boolean;
	/**
	 * The backend's detail token: `ok`, `connect_failed:<Exception>`, `no_answer`,
	 * `bad_endpoint`, `not_attempted`. An unrecognised token is shown verbatim rather
	 * than guessed at.
	 */
	detail: string;
	latency_ms: number | null;
};

/** Optional link facts on a peer row; absent means the backend did not answer. */
export type PeerLinkFacts = {
	link_state?: PeerLinkState;
	/**
	 * The backend's derived reading of the peer's relay: not_listening when no endpoint connected AND at least one refused TCP (the host was up and nothing listened); unknown otherwise.
	 */
	remote_relay?: PeerRelayState;
	attempts?: PeerAttempt[];
};

/**
 * One hit from `sessions.search`, returned by the `session_search` capability
 * version 1.
 *
 * A hit rather than a `SessionCatalogueRow`: it carries the two facts only the
 * search can know. `rank` is the relevance tier the row matched in (0 name,
 * 1 id, 2 body, 3 soft — see the backend's `session.session_search`), and
 * `body_match` says the CONVERSATION is why the row surfaced, so the sidebar
 * can mark it instead of showing a highlighted row with no visible reason for
 * being there. `name`/`mtime` ride along so a hit for a session this client has
 * never listed can still be rendered and opened — which is the difference
 * between a search over the whole store and one silently capped at the
 * client's page.
 *
 * `forked` mirrors the catalogue's own field for clients that draw a fork mark.
 * The sidebar does NOT consume it — it renders the marker from `body_match` and
 * the row's binding — so it is carried because the wire is the backend's
 * (`SessionSearchRow` in `server/models/desktop_sessions.py`), and a client that
 * wanted it should not have to ask for a second route. The earlier version of
 * this comment listed it among the fields "we need to render a hit", which was
 * a claim the renderer contradicted (review round 2, R15).
 */
export type SessionSearchHit = {
	id: CanonicalSessionId;
	name: string;
	mtime: number;
	/** Optional on Cloud hits. Older servers' mtime tracks runner liveness. */
	created_at?: string | number | null;
	conversation_activity_at?: string | null;
	forked: boolean;
	rank: number;
	body_match: boolean;
	/**
	 * The row's pin STATE, and OPTIONAL on purpose - which is the exception on this
	 * shape rather than an oversight, because here the absence is the information.
	 *
	 * On a catalogue row `pinned` is always present (both values) so a list read
	 * settles the client's optimistic flag; a search hit is a different question -
	 * it is asked of the WHOLE store, so a pinned conversation the client's capped
	 * page cannot hold arrives as a hit with no local row to compare against. A
	 * backend that describes the pin state answers it here, and the synthesized row
	 * carries it, so the conversation lands in `Pinned chats` with a filled glyph
	 * (QA round 1, Q1). A backend that does NOT describe it leaves the field absent,
	 * and the row then offers no pin control at all: the row is rebuilt from the wire
	 * hit on every render, so a control there could not repair it, and an affordance
	 * that silently does nothing is worse than none (review round 1, m1).
	 */
	pinned?: boolean;
	/**
	 * Whether the hit is archived, ALWAYS present, both values.
	 *
	 * Unlike the pin's flag on this shape there is no "we did not ask" case to
	 * express: a search is asked WITH `include_archived` (default `false`), so an
	 * archived conversation is either absent from the answer or present with
	 * `archived: true` - and the client's synthesis of a row from a hit needs the
	 * value, because a conversation archived in the terminal is exactly the kind
	 * that is not on this client's catalogue page.
	 */
	archived: boolean;
};
/**
 * The search answer. `query` is ECHOED rather than assumed: keystrokes are
 * debounced and their requests can complete out of order, so the only thing
 * that says which question a set of hits answers is the response itself.
 */
export type SessionSearchResult = {
	sessions: SessionSearchHit[];
	query: string;
	limit: number;
};
export type HumanUnread = {
	sequence: number;
	completion_token: string;
	anchor_id: string;
	kind: "complete" | "error";
	at_ms: number;
};

export type CompletionAttention = {
	/** Missing on legacy owners. Null is authoritative: no direct reply to read. */
	human_unread?: HumanUnread | null;
	conversation_id: string;
	completion_token: string | null;
	anchor_id: string | null;
	kind: "complete" | "error" | "interrupted" | "closed" | "retired" | null;
	unseen: boolean;
	revision: [number, number];
	/** False for a live owner that has not negotiated completion receipts. */
	supported?: boolean;
};

/**
 * The verdict of a BULK acknowledgement (`attention.seen`), one bucket per
 * outcome.
 *
 * Three buckets rather than a count, because a bulk ack is not a promise that
 * everything asked for was read: the backend decides per item inside one
 * transaction, and a caller that only knew "cleared N" would have to claim the
 * rest cleared too (DESIGN.md § 2's no-silent-partial-success contract). So:
 *
 * - `read` — the receipt moved, carrying the conversation's own post-write state
 *   (the same shape the catalogue publishes as a row's `attention`);
 * - `superseded` — a real completion of that conversation, no longer the current
 *   one while the conversation is still unseen. Nothing was written, and the
 *   caller must NOT clear that row: the token it holds is stale and the state
 *   that supersedes it arrives by the feed;
 * - `unknown` — no such completion for that conversation (or no store row at
 *   all). Nothing was written.
 *
 * `superseded` and `unknown` carry BARE session ids rather than states, because
 * neither produced one: a refusal has no state to return, and inventing a
 * `CompletionAttention` for a row that was not written would be a second source
 * of truth about a mark that is still unread.
 */
export type CompletionAttentionAckReceipt = {
	read: CompletionAttention[];
	superseded: string[];
	unknown: string[];
};

/**
 * The backend's machine code for "your token is no longer the current one".
 *
 * The string is the BACKEND's, and the backend is its source of truth:
 * `SUPERSEDED_TOKEN_CODE` in `local_operator/session/attention.py`, documented
 * for clients in `docs/DESKTOP_API.md`. This copy exists because a renderer
 * cannot import Python, and a copy cannot be bound automatically across two
 * repositories -- each side's tests pin its own literal, so a change on one side
 * lands green on the other. What makes that a maintenance step rather than a
 * silent break is that this literal is asserted against the documented wire value
 * in `scripts/completion-view-ack.test.mjs`: a change here fails a test that
 * names the backend's value.
 *
 * THE RENDERER FORKS ON THIS CODE, and the fork is what makes a stale token
 * resolvable at all (agent review round 1, M1). `use-completion-view.ts` treats
 * this refusal as TERMINAL for the loop it interrupted, instead of spending the
 * shared ladder on it: the ladder exists to ride out a failure, while this is the
 * backend stating that the completion this attempt named is no longer the current
 * one - so a retry of the same token cannot succeed however many turns it gets,
 * and the state that supersedes it is the FEED's to deliver, not this call's. The
 * loop's next life takes its token from the merge of both channels (the stream and
 * the row the feed writes), which is the re-read; the anchor hit test is still the
 * definition of "shown", so a token is never acknowledged blind.
 */
export const SUPERSEDED_COMPLETION_TOKEN_CODE = "superseded_completion_token";

/**
 * The backend's machine code for "the store could not take the write because
 * another writer holds its lock": the ONE refusal of a read receipt whose remedy
 * is the attempt itself.
 *
 * The string is the BACKEND's (`STORE_BUSY` in
 * `local_operator/session/store_failures.py`, answered as
 * `503 {"code": "store_busy", "message": ...}` by `_store_refusal` in
 * `local_operator/server/routes/desktop_sessions.py`), copied here for the same
 * reason the superseded token above is: the renderer cannot import Python, and a
 * client that has to spell the backend's own string is a client that loses the
 * classification the day the backend renames it. `scripts/completion-view-ack.test.mjs`
 * pins both literals against the documented wire values.
 *
 * UNLIKE THAT ONE, THE RENDERER FORKS ON THIS CODE. `use-completion-view.ts`
 * retries a contention refusal on its own prompt, bounded budget while every
 * other failure takes the shared ladder (`runtime_busy` is the same shape one
 * op over, `RUNTIME_BUSY_CODE` in `desktop-contract.ts`). Why the fork exists:
 * contention clears by itself in the same second-scale window the send path
 * already absorbs (`BUSY_RESENDS`), and the operator's own log shows the cost of
 * not telling it apart - three refusals of `/seen`, ONE attempt each, minutes
 * apart, with the completion's mark still on the row (2026-09-23, the reported
 * defect). Treating it as a generic failure instead means either hammering a
 * store that cannot recover or giving up on one that can.
 *
 * WHERE IT ARRIVES, precisely, because the body is what a client can key on:
 * that route's refusal carries `code` and `message` and NO `retry_after_ms`
 * today (verified in `_store_refusal`, 2026-09-23), while the transport reads
 * `detail.retry_after_ms` into `DesktopControlError.retryAfterMs` where a
 * backend does send it. The receipt's busy budget therefore reads that field and
 * falls back to its own default, so a future backend can steer the wait without
 * a client change.
 */
export const STORE_BUSY_CODE = "store_busy";

/**
 * The backend's machine code for "the unread mark lives on another device":
 * the 409 both read-receipt routes answer when a conversation is owned by a
 * peer and the write could not be made there (`_remote_receipt` and
 * `_refuse_remote_write` in
 * `local_operator/server/routes/desktop_sessions.py`; the routing landed in
 * #1994, `a72c1f492`).
 *
 * Copied here for the same reason the codes above are: the renderer cannot
 * import Python, and the literal is pinned where the client forks on it
 * (`scripts/completion-view-ack.test.mjs`).
 *
 * THE CAUSE BESIDE IT, AND WHY THE CODE REMAINS THE FALLBACK. Every arm of that
 * route shares this code, and (the `fix/receipt-skew-wording` change beside
 * #1994) the route also names its arm in a `cause` field: `owner_build_behind`
 * for an owner whose build predates the receipt op - the version-skew arm an
 * operator meets during a rollout - `unreachable` for an owner that could not
 * be dialled, and `refused` for an owner that answered a refusal of its own.
 * A daemon that predates the field answers `code` alone, so a client reads the
 * cause when one is present and falls back to the code - never to the message,
 * which is prose this app composes its own sentences around.
 */
export const SESSION_IS_REMOTE_CODE = "session_is_remote";

/**
 * The `cause` token for the SKEW arm: the owner's build predates the receipt op
 * (`net_session_receipt`), and an update on that device is what settles the
 * mark. The one arm the quiet deferral is keyed on, because it is the one whose
 * truth is a rollout's own normal state; the other two name a state a reader
 * can act on and keep their own notices (see `isRemoteReceiptDeferral`,
 * `desktop-api.ts`).
 */
export const SESSION_IS_REMOTE_CAUSE_BUILD_BEHIND = "owner_build_behind";

/** Reject partial, coerced and stale clocks before either merging or declaring
 * a read. Publications and acknowledgements are independent high-water marks. */
function validRevision(revision: unknown): revision is [number, number] {
	return (
		Array.isArray(revision) &&
		revision.length === 2 &&
		Number.isSafeInteger(revision[0]) &&
		revision[0] >= 0 &&
		Number.isSafeInteger(revision[1]) &&
		revision[1] >= 0
	);
}

function precedes(
	revision: CompletionAttention["revision"],
	previous: CompletionAttention,
) {
	return (
		revision[0] < previous.revision[0] || revision[1] < previous.revision[1]
	);
}

/** A 2xx alone is not a read. An older retained reply can settle below an
 * unseen wake, but only at the requested sequence, never by regressing to
 * the head that happened to name that token before the wake was published. */
export function receiptSettled(
	state: unknown,
	sessionId: string,
	token: string,
	observed: CompletionAttention,
	latest?: CompletionAttention,
): boolean {
	if (!state || typeof state !== "object") return false;
	const attention = state as Partial<CompletionAttention>;
	const { revision } = attention;
	if (
		attention.conversation_id !== `session/${sessionId}` ||
		!validRevision(revision) ||
		!validRevision(observed.revision) ||
		precedes(revision, observed) ||
		(latest && precedes(revision, latest))
	)
		return false;
	const human = observed.human_unread;
	if (human && human.completion_token !== token) return false;
	const requested = human?.sequence ?? observed.revision[0];
	if (requested > observed.revision[0] || revision[1] !== requested)
		return false;
	if (requested < observed.revision[0]) {
		// A peer can withhold the ambient token; null is not omission.
		return (
			attention.human_unread === null &&
			attention.unseen === true &&
			attention.completion_token !== token &&
			(attention.completion_token === null ||
				(typeof attention.completion_token === "string" &&
					attention.completion_token.length > 0))
		);
	}
	return (
		revision[0] === requested &&
		attention.unseen === false &&
		attention.human_unread == null &&
		attention.completion_token === token
	);
}

export function mergeCompletionAttention(
	current: CompletionAttention | undefined,
	update: CompletionAttention | undefined,
	sessionId: string,
): CompletionAttention | undefined {
	let incoming = update;
	if (
		!incoming ||
		incoming.conversation_id !== `session/${sessionId}` ||
		!validRevision(incoming.revision)
	)
		return current;
	// These clocks survive owner/server epochs; an old snapshot or delayed ACK
	// can never make a newer completion, or an already-observed read, disappear.
	if (
		current?.conversation_id === incoming.conversation_id &&
		precedes(incoming.revision, current)
	)
		return current;
	// An older intermediary can publish a newer wake without knowing
	// about the retained reply. Only an acknowledgement covering that
	// sequence or an explicit human projection can displace the target.
	// Known-none, by contrast, describes only the same publication.
	if (
		current?.human_unread !== undefined &&
		incoming.human_unread === undefined &&
		current.conversation_id === incoming.conversation_id &&
		(current.revision[0] === incoming.revision[0] ||
			(current.human_unread &&
				current.human_unread.sequence > incoming.revision[1]))
	) {
		const previous = current.human_unread;
		incoming = {
			...incoming,
			human_unread:
				previous && previous.sequence > incoming.revision[1] ? previous : null,
		};
	}
	// `supported` is OPTIONAL and its ABSENCE is not a value.
	//
	// Two producers reach this merge with different attention payloads. A
	// session stream's attention comes from the live owner and carries
	// `supported` (false = "this owner has not negotiated completion receipts");
	// the catalogue's comes from `state_many`, which builds the state from the
	// durable store alone and therefore never sets it. Replacing wholesale —
	// which is what this merge is for, so a newer revision always wins — then
	// DELETED the flag, and `useCompletionView` requires
	// `attention.supported === true` before it will acknowledge a read. A
	// catalogue refetch arriving after a snapshot silently disabled the read
	// receipt for the conversation on screen, and nothing repainted the flag
	// until the next snapshot: a completion stayed unread no matter how long
	// the user looked at it.
	//
	// So an omitted flag INHERITS the last one we were actually told, and a
	// present one is the producer's own answer and always wins — including an
	// explicit `false`, which is the whole point of sending it.
	if (incoming.supported === undefined && current?.supported !== undefined) {
		return { ...incoming, supported: current.supported };
	}
	return incoming;
}

/**
 * One `ModelSpec` as the owner dumps it (`local_operator/harness/types.py`
 * `ModelSpec`, serialised at `local_operator/session/frontend_state.py`'s
 * `selected_model`/`effective_model`).
 *
 * Every field below `model_id` is OPTIONAL even though the Python model gives
 * most of them a default, because the wire is the contract and an older owner
 * predates them: `display_name`, `reasoning_efforts` and
 * `reasoning_default_effort` were added to the spec after this app shipped, so
 * a session running against an older backend delivers a dump without them. A
 * required field here would not make them appear; it would only make the
 * renderer read `undefined` off a value TypeScript promised was a string, and
 * the session strip's whole design is that a missing field degrades to an
 * honest unknown rather than throwing.
 */
export type CanonicalModel = {
	provider: string;
	model_id: string;
	/**
	 * The model's human name as metadata resolution found it ("Claude Opus 5").
	 * A RAW name, not a display decision, and `""` means resolution had none —
	 * which is why every reader falls back to `model_id` rather than treating
	 * this as authoritative.
	 */
	display_name?: string | null;
	/** The level selected right now. Null/absent means nothing is chosen. */
	reasoning_effort?: string | null;
	/**
	 * The ladder this model accepts, ASCENDING. EMPTY is the non-reasoning
	 * model, and it is what lets `/effort` say so instead of accepting a level
	 * the request would silently drop.
	 */
	reasoning_efforts?: string[] | null;
	/** What this model runs at when nothing is chosen; what `/effort auto` restores. */
	reasoning_default_effort?: string | null;
	/** Whether the model reasons at all, with or without a ladder. */
	reasoning?: boolean | null;
	/**
	 * Whether this route can serve the model on its FAST tier, and whether the
	 * session's fast dial is ON (`ModelSpec.supports_fast_mode` / `.fast_mode`,
	 * `local_operator/harness/types.py`; `/fast` flips the second).
	 *
	 * OPTIONAL like every field below `model_id`, and for the same reason: the
	 * pair landed after the spec dump this contract first described, so an older
	 * owner omits both. `supports_fast_mode !== true` therefore means "no tier to
	 * report", and every reader shows NOTHING for it rather than an OFF state it
	 * cannot vouch for — the one tri-state every surface takes from
	 * `fastModeState` (`session-status/session-model.ts`): the strip's badge and
	 * the `/fast` row's slot both read that helper, so they cannot disagree
	 * about a session's dial.
	 */
	supports_fast_mode?: boolean | null;
	fast_mode?: boolean | null;
	/** The active budget. `max_context_window` retains provider provenance. */
	context_window?: number | null;
	max_context_window?: number | null;
	[key: string]: unknown;
};
export type PendingDesktopGate = {
	request_id: string;
	kind: "approval" | "ask";
	title: string;
	detail: string;
	options: Array<{
		label: string;
		description?: string;
		[key: string]: unknown;
	}>;
	secret: boolean;
	question_index: number;
	question_total: number;
	/**
	 * Index of the option the model recommends, into `options` AS CARRIED.
	 *
	 * ADDITIVE and OPTIONAL: `PendingRequest` has sent it since the ask-picker
	 * contract landed, but a backend older than that omits the key entirely, so
	 * this must be read as "a number or nothing" rather than defaulted to 0 —
	 * defaulting would badge the first option on every ask a legacy backend
	 * sends, which is a recommendation the model never made.
	 *
	 * `AskQuestion._shape` has ALREADY rotated the recommended option to index
	 * 0 and set this to 0 to match, so it indexes the order as transmitted and
	 * not the model's authored order. A consumer that re-sorts `options` must
	 * therefore drop or recompute this value; this app renders the wire order,
	 * so it can use it directly.
	 */
	recommended?: number | null;
	/**
	 * Every recommended row of a multi-select ask, as `[0..k-1]`: present only
	 * when the model recommended TWO OR MORE options (the core hoists them to the
	 * top in the order it listed them, and `recommended` is then 0, the first of
	 * them). Absent or null on a single recommendation, on a single-select ask
	 * and on a backend older than the field.
	 *
	 * The rows to mark are this set when it has at least one usable entry
	 * (a non-negative integer below the option count; each bad entry is dropped,
	 * never clamped), otherwise `[recommended]`, validated the same way. Read it
	 * through `ask-recommended.tsx`'s `recommendedIndexes`; it marks rows only
	 * and pre-ticks nothing.
	 */
	recommended_all?: number[] | null;
	/**
	 * The `AskQuestion.persist` intent for a `secret: true` ask — whether the
	 * answer is meant to be saved to the credential store rather than used
	 * once.
	 *
	 * ADDITIVE and OPTIONAL for the same version-skew reason as `recommended`.
	 * Carried here so the type matches the wire; the secret answer path is the
	 * docked card's masked field (`trace/question-dock.tsx`'s `SecretAnswer`,
	 * posted through `ask-answer.ts`'s `answerGateSecret`), which does not
	 * branch on this yet.
	 */
	persist?: boolean;
	/**
	 * The session's EFFECTIVE approval mode, for the approval card's policy line.
	 *
	 * ADDITIVE and OPTIONAL: a backend older than the effective-policy contract
	 * omits it, and the card then draws no line rather than guessing from the
	 * pending request. The request can outlive a policy change, so the provenance
	 * describes the session's current policy (as stamped by the runtime), not a
	 * reading derived from this question.
	 *
	 * `""` is the core's NOT-STATED stamp (an ask card, an older runtime, or a
	 * publisher that could not read the policy); it is treated exactly like an
	 * absent field.
	 */
	approval_mode?: "ask" | "auto" | "";
	/**
	 * Where `approval_mode` came from: the machine default (`global`), this
	 * conversation's own recorded choice (`session`), or the run's `--yolo` pin
	 * (`pin`). Optional for the same version-skew reason as `approval_mode`; the
	 * card omits its line when either field is absent. `""` is not stated.
	 */
	approval_provenance?: "global" | "session" | "pin" | "";
	/**
	 * The machine default (`tool_approval_mode`) when it differs from an effective
	 * `session` override, so the card can name what the conversation overrides
	 * (`Approvals: Ask — session override; global Auto.`).
	 *
	 * ADDITIVE and OPTIONAL: a backend that publishes provenance without the
	 * default omits it, and the line then says `session override.` without
	 * inventing a comparison. It is never read as the effective mode. `""` is
	 * the core's not-stated stamp, like the two fields above.
	 */
	approval_global_mode?: "ask" | "auto" | "";
	/**
	 * Team Bridge taint, as the host stamps it (the core's `PendingRequest`).
	 * `bridge_latched`: the conversation holds a teammate agent's message, so no
	 * mode change from the desktop may answer or loosen this card - the backend
	 * refuses `approvals auto` here (`approval_reason: "bridge_latched"`) and the
	 * card must not offer a control that can only fail. `taint_raised`: the taint
	 * seam is what made this call ask. Both are host-set, never derived from the
	 * title.
	 *
	 * ADDITIVE and OPTIONAL for the same version-skew reason as the fields above:
	 * an older backend never sends them, and absent reads as false (today's
	 * unlatched card).
	 */
	bridge_latched?: boolean;
	taint_raised?: boolean;
	/**
	 * `"bridge"` when a session auto granted before the conversation latched has
	 * stopped covering calls, so this gate asks. Sent only in that case; absent
	 * otherwise. A card carrying it is latched for the purposes of this client
	 * even if `bridge_latched` were ever missing.
	 */
	approval_suspended?: "bridge";
	/**
	 * Inherently person-only gate (never auto-approved by session/global Auto
	 * mode); distinct from `bridge_latched`. Absent on older cores, where the
	 * client falls back to `LEGACY_PERSON_ONLY_GATES`.
	 */
	person_only?: boolean;
	/**
	 * Render `detail` as literal plain text (`whitespace-pre-wrap`) with no
	 * Markdown parsing, so identifiers and payloads cannot be reinterpreted.
	 * Absent on older cores, where the client falls back to
	 * `LEGACY_PLAIN_TEXT_GATES`.
	 */
	plain_text_detail?: boolean;
	/**
	 * Backend requires explicit detail review before approving this gate.
	 */
	detail_review_required?: boolean;
	/**
	 * Exact Team Bridge warning notice line when `bridge_latched` is true. The
	 * backend keeps this prefix inside `detail` for older clients; newer clients
	 * lift it out into its own warning slot so structured cards (such as profile
	 * proposals) still parse their body cleanly.
	 */
	bridge_notice?: string;
	/**
	 * Profile proposal ids bound to this gate (`pp_...`), for single and batch
	 * profile-proposal approval cards on cores that publish them.
	 *
	 * ADDITIVE and OPTIONAL: absent on older cores (and on gates not bound to a
	 * proposal), where clients fall back to `parseProfileProposalCard` on
	 * `detail` after lifting `bridge_notice`.
	 */
	profile_proposal_ids?: string[];
	/**
	 * The session's display name, for the notification banner only.
	 *
	 * ADDITIVE and OPTIONAL: absent on any backend older than the composed
	 * notification contract, and empty when the
	 * `session_names_in_notifications()` privacy flag is off. The backend owns
	 * that decision because it is the only side that can read the flag, so a
	 * surface rendering this must use the field as sent and must never resolve
	 * the name from a snapshot as a fallback — that would leak a name the user
	 * opted out of. Absent and empty are the same case here: no name.
	 */
	session_name?: string | null;
};
/**
 * One option of one queued ask's question, as `PendingAsk.question.options`
 * carries it.
 *
 * THE OPTION CARRIES NO RECOMMENDATION. The core's `AskOption`
 * (`local_operator/harness/types.py`) declares `label` and `description` with
 * `extra="forbid"`, and `asks/queue.py`'s `_question_shape` copies each option
 * verbatim, so an option object on this wire has exactly those two keys. The
 * recommendation is a POSITION and travels on the QUESTION, as an index into
 * this list (`PendingAskQuestion.recommended`) — the same shape the blocking
 * gate uses. This type used to declare a per-option `recommended?: boolean`
 * that nothing emitted, and a reader keyed on it drew no mark at all on every
 * install (agent review round 1, R1-1).
 */
export type PendingAskOption = {
	label: string;
	description?: string;
	[key: string]: unknown;
};
/**
 * One question of a queued ask.
 *
 * `id` is the answer KEY (`answers[qid]`), not a display ordinal: the answer
 * body is keyed by it, and it is also the credential key for a `secret`
 * question (`AskQuestion.id` *is* the key in the harness), which is why a
 * secret ask is refused when its key is already open in the session.
 *
 * `multi` is what makes an answer a list: a single-select question still
 * answers with a one-element list on the wire (`answers[qid] = [label]`), so a
 * renderer never has to branch on the shape of the value it sends back.
 */
export type PendingAskQuestion = {
	id: string;
	question: string;
	options?: PendingAskOption[];
	multi?: boolean;
	/**
	 * Index of the option the model recommends, into `options` AS CARRIED.
	 *
	 * The shape `PendingDesktopGate.recommended` already uses, and the only one
	 * the wire has: the core's `AskQuestion._shape` validates the index against
	 * the options (an out-of-range value is an error the model corrects, never a
	 * clamp), ROTATES the recommended option to index 0 and rewrites the field to
	 * `0` to match, and `asks/queue.py`'s `_question_shape` then writes it beside
	 * `options`. A consumer that re-sorts the list must therefore drop or
	 * recompute it; this app renders the wire order, so it can use it directly.
	 *
	 * ADDITIVE and OPTIONAL: a backend older than the field omits the key, so it
	 * must be read as "a number or nothing" and never defaulted to 0 — defaulting
	 * would badge the first option on every ask a legacy backend sends, which is a
	 * recommendation the model never made. Read it through the one validated
	 * helper (`ask-recommended.tsx`'s `recommendedIndex`), which badges nothing
	 * for an absent, null, non-integer or out-of-range value.
	 */
	recommended?: number | null;
	/**
	 * Every recommended row when a multi-select ask recommends two or more
	 * options: `[0..k-1]`, with `recommended` still the first of them (0). Absent
	 * or null for one recommendation, for a single-select ask and on a backend
	 * older than the field - there `recommended` alone marks exactly one row, so a
	 * consumer must keep reading it. The rows to mark are this set when it has at
	 * least one usable entry (a non-negative integer below the option count; each
	 * bad entry is dropped, never clamped), otherwise `[recommended]`, validated
	 * the same way by `ask-recommended.tsx`'s `recommendedIndexes`, which marks
	 * rows and never changes the draft's selection.
	 */
	recommended_all?: number[] | null;
	secret?: boolean;
	persist?: boolean;
	/**
	 * A one-line shell command the agent suggests the user run (core's
	 * `AskQuestion.command`): stripped, 1..500 characters, no Unicode Cc/Cf/Zl/Zp.
	 * ADDITIVE and OPTIONAL: absent on older backends and on bridge rows (core
	 * drops it there, so another team's agent cannot hand the operator a command).
	 * NEVER read directly: `askCommandOf` (`features/chat/ask-command.ts`)
	 * re-applies the core rule and answers `null` for a forged or malformed value,
	 * so no action is ever drawn for a row the core would have refused.
	 */
	command?: string;
	/**
	 * WHERE `command` is meant to run: `"agent"` (the device the agent works on,
	 * core's default, stamped whenever `command` is present) or `"user"` (the
	 * user's own computer - the one showing this UI). Any other value, or its
	 * absence beside a command, is read as UNKNOWN and fails closed: the card
	 * offers Insert only, never Run (`askCommandRunnable`).
	 */
	command_target?: "agent" | "user";
	[key: string]: unknown;
};
/**
 * One queued ask, as the frontend state, the mobile projection and the
 * aggregate index all publish it (design `docs/design/ask-nonblocking.md` §4).
 *
 * ## Why this exists beside `PendingDesktopGate`
 *
 * A gate is one blocking card and dies with the turn that is parked on it. A
 * queued ask OUTLIVES the runtime that asked it: `ask` returns a receipt
 * immediately, the agent keeps working, and the question waits in a durable log
 * for an answer that may arrive hours later, from another surface, or not at
 * all (which is a timeout, and answerable anyway — `late`). So the two shapes
 * are different questions: the gate says "the agent is stopped on you", and
 * this says "the agent asked and moved on".
 *
 * ## Status is derived, never stored
 *
 * `status` is the backend's fold of the ask log against the clock, and every
 * value is reachable: `open`, `answered`, `declined`, `timed_out`, `late`,
 * `dismissed`, `expired`. This client NEVER re-derives it from `expires_at` — a
 * countdown is a rendered reading of the clock (see the copy contract), but
 * which controls are live is the backend's answer, because only the backend
 * knows whether a late answer is still accepted.
 *
 * ## Presence of `asks`/`asks_open` IS the capability flag — and, since the
 * ask gate, EITHER field answers it
 *
 * The backend publishes `asks`/`asks_open` only while its non-blocking feature
 * flag is on, and omits the fields entirely otherwise — deliberately, so that
 * "the field is absent" means exactly "this backend does not do queued asks".
 * Its own addendum sharpens that for ROWS: `asks` is present only when this
 * frame carries at least one row; an empty list is published as ABSENCE, so a
 * client must never read an absent `asks` as "no asks" in the sense of
 * "render an empty list" — it means "this frame has nothing to say about
 * asks", and the only safe rows read is `frontend.asks ?? null` (see
 * `sessionAsks` in `ask-queue.ts`, which is the one place that rule is
 * applied).
 *
 * THE CAPABILITY read is the one the ask gate widened
 * (`transcript-reducer.ts`'s `queuedAskEngineLive`): a well-formed `asks`
 * list, OR the presence of `asks_open`. The pre-gate shapes publish the pair
 * only beside rows, so on an empty-but-live queue both are absent — the
 * residual the gate's design records for older cores; the core's coming fix
 * publishes `asks_open` — 0 included — whenever the queued engine is live,
 * which is what makes the first-ask case readable. Absence of BOTH still
 * means "cannot say" and never "the engine is off".
 *
 * The companion `asks_truncated` closes the one dishonest state the rule could
 * otherwise produce: a frame whose byte bound dropped rows would draw a prefix
 * beside a full count and call it complete.
 */
export type PendingAsk = {
	/**
	 * The ask's own id (`a-3f9c`). The key an answer is ADDRESSED by, and the one
	 * identity every surface agrees on: a late answer carries the same id as the
	 * original, which is what makes "answered late" attributable rather than a
	 * second ask.
	 */
	ask_id: string;
	/**
	 * The conversation this ask belongs to. Present on the AGGREGATE route's rows
	 * (a cross-session view has to name the conversation without opening it) and
	 * absent on a session's own frontend state, where the session is the context.
	 */
	session_id?: string | null;
	/** Optional identity hint for the exact local embedded tab, not a browser capability. */
	browser_handoff?: BrowserHandoff;
	/** SHA-256 identity only. Never expose the underlying Console handle on an Ask. */
	console_handoff?: string;
	/** Epoch milliseconds the ask was queued. */
	created_at?: number;
	/**
	 * Epoch milliseconds the deadline falls at. The COUNTDOWN is rendered from
	 * this on the client clock; the STATUS never is (the backend's fold owns it).
	 */
	expires_at?: number;
	timeout_s?: number;
	/**
	 * Derived, not authored: the backend marks an ask urgent when its window is
	 * short (`timeout <= 900`), which is what earns the card its warning ink.
	 */
	urgent?: boolean;
	/** The backend's folded state. See the type's own note on why this is read, never derived. */
	status: string;
	/** Epoch milliseconds the answer landed, when one did. */
	answered_at?: number | null;
	/**
	 * Whether the transcript rows THIS status requires have actually been written.
	 *
	 * STICKY: it never flips back to `false` once true, and it is `false` for
	 * `open` by construction. It is what separates "Answered — delivering" from a
	 * settled ask whose response the model never received, which is the difference
	 * between a receipt and a promise.
	 */
	delivered?: boolean;
	/**
	 * How many messages the USER sent in this conversation after this ask was
	 * queued, and the epoch-ms stamp of the latest one (SA-D7's manager override;
	 * harness PR #2833).
	 *
	 * The pair is the card's honesty about a stale ask: an ask can sit open across
	 * a conversation that has already moved past it, and a reader deciding whether
	 * it is still worth answering needs to know the conversation kept going.
	 *
	 * ADDITIVE AND OPTIONAL, and absent is "cannot say" rather than zero: an older
	 * runtime omits both keys, and a card that defaulted them to 0 would claim the
	 * user had said nothing since the ask when the truth is it never asked. Both
	 * keys travel together from the queue's projection (`(None, None)` when there
	 * is no admitted user message to count), so a count without a stamp is a shape
	 * this client does not render a line for.
	 */
	user_messages_since?: number | null;
	last_user_message_at?: number | null;
	/**
	 * WHEN a dismissed ask was put away, and WHY (harness PR-4c, SA-D8). Optional and
	 * absent on every wire this app could read before that release, INCLUDING the one
	 * #2833 ships: a dismissal written by an older build carries neither key, and the
	 * surfaces read absence as the contract's own "no reply was sent" rather than as a
	 * reason. `dismissed_reason` is the wire's own vocabulary (`moot` |
	 * `answered_in_chat`), narrowed at the reader (`askDismissReason`).
	 */
	dismissed_at?: number | null;
	dismissed_reason?: string | null;
	questions: PendingAskQuestion[];
	/**
	 * The answers, keyed by question id; each a LIST because a question may be
	 * multi-select. A SECRET answer holds `[<key>]` only — the value never leaves
	 * the session's memory store, so it can never ride this field and no renderer
	 * may expect to find it.
	 */
	answers?: Record<string, string[]> | null;
	/** Which surface settled it (`terminal`, `phone`, `desktop`). */
	answered_by?: { surface?: string; [key: string]: unknown } | null;
	/**
	 * Ids of questions whose answers are drafted but NOT yet settled, on the
	 * legacy single-question mirror's path (design §4, A2 addendum).
	 *
	 * A draft is not an answer: a runtime death returns the ask to open, and the
	 * index and aggregate routes never carry drafts. A renderer uses it only to
	 * advance a per-question card to the next unanswered question.
	 */
	draft_question_ids?: string[] | null;
	[key: string]: unknown;
};
/**
 * One composed notification, as the backend rendered it.
 *
 * The strings are authoritative: the backend owns wording parity across the
 * TUI, the detached-runtime fallback and this app, and it is the only place
 * that can read the `display.notification_session_name` privacy flag. A UI
 * that composed locally would either re-read that config over HTTP on every
 * toast or ship a banner the user opted out of — and an old signed binary
 * would keep leaking the name forever, because the opt-out is a backend
 * setting it has never heard of.
 *
 * The structured fields travel BESIDE the strings so a future surface can
 * re-render (localisation, a narrower budget) without this app re-deriving a
 * rule it cannot see. Missing fields degrade honestly rather than throwing:
 * `contract` versions the payload SHAPE, additive fields do not bump it, and
 * an unknown future `kind` must render as text rather than crash a toast.
 *
 * See docs/design/descriptive-notifications.md 4.1 and 8.1 — these names are
 * the wire contract, not a local convenience.
 */
/**
 * The notification kinds this app can deliver over the MACHINE-WIDE FEED.
 *
 * Completions only, and it is narrower than `DesktopNotification["kind"]` on
 * purpose: the feed publishes a completed or failed TURN, while a gate
 * (`ask`/`approval`) travels the per-session bridge where it belongs to a
 * conversation the user is already in. This is what the presence claim
 * advertises — the backend's `delivers(kind)` reads it, and a claim that
 * advertises nothing makes every completion someone else's to raise.
 *
 * `retired` joins `interrupted` in staying OUT of this set (agent review round
 * 2, NIT-1): both are CUT receipts rather than a completed or failed turn —
 * the per-session bridge raises the cut for the session the user is in, and
 * the feed's claim covers turns that finished, cleanly or not.
 */
export const FEED_NOTIFIABLE_KINDS = ["complete", "error"] as const;

export type DesktopNotification = {
	/** Payload shape version. 1 today; additive fields do not bump it. */
	contract: number;
	kind: "complete" | "error" | "interrupted" | "retired" | "ask" | "approval";
	title: string;
	/** Short state category ("Complete", "Needs attention"). */
	status: string;
	body: string;
	/** True when `body` is model-written text rather than a house constant. */
	body_is_snippet: boolean;
	/**
	 * True when `body` is the session's own recorded failure text rather than a
	 * house constant — a provider envelope such as
	 * `anthropic: 429 rate_limit_error - credit balance too low`.
	 *
	 * A separate flag from `body_is_snippet` because the two are never both
	 * true and a surface has to tell them apart: both carry untrusted,
	 * non-house text, but only the failure text is the reason the user has to
	 * act. The backend is the only side that can read it, so a surface that
	 * ignores it renders the state-naming status for a snippet and drops it for
	 * the one banner that demands action.
	 *
	 * OPTIONAL because it is additive: the backend added it after the first
	 * contract-1 payloads shipped and additive fields do not bump `contract`. A
	 * backend old enough to emit a failure summary without the flag degrades to
	 * the bare body, which is exactly what it rendered before the flag existed.
	 */
	body_is_failure?: boolean;
	/**
	 * How many completions this frame stands for, when it is a BURST DIGEST.
	 *
	 * The backend caps per-tick banners and publishes one frame for the
	 * remainder of a busy tick rather than one banner per session. Additive and
	 * optional like `body_is_failure`: absent on a single conversation's frame,
	 * and absent from a backend that predates the cap. A surface that ignored it
	 * would still render the frame, but would route its click to whichever
	 * overflow member `session_id` happens to name.
	 */
	burst_count?: number;
	/**
	 * The conversations a digest stands for, in the backend's own order.
	 *
	 * Present so a surface can say WHO finished (a count in a banner is only
	 * half of "what happened") without a second request. Never trusted as a
	 * routing target: a digest's click belongs on the catalogue, which is where
	 * all of them are listed.
	 */
	session_ids?: string[];
	/**
	 * The members a burst digest stands for, as claimable completions.
	 *
	 * THE CROSS-SURFACE CONTRACT (review round 2, R2-5; backend #1116's R8). A
	 * digest has no `completion_token` of its own — no single completion owns it —
	 * so a surface's claim step skips it, and `session_ids` alone is not enough to
	 * claim with: the backend's arbitration is per COMPLETION, not per session.
	 * Without these pairs nothing ever marked a digest's members delivered, and an
	 * individual frame for one of them could raise a second banner for a
	 * completion this digest had already announced.
	 *
	 * The backend does NOT preclaim them: a member is the receiving surface's to
	 * win, at the moment it is about to deliver, through the same
	 * `sessions.notified` call a single frame uses. Additive and optional like
	 * `burst_count`, so a backend that predates the fix degrades to the old
	 * behaviour (the digest still renders, its members are simply not arbitrated)
	 * rather than to an error.
	 */
	member_tokens?: { session_id: string; completion_token: string }[];
	/** False when the privacy flag is off or the session has no stored name. */
	title_is_session_name: boolean;
	/**
	 * Opaque; key the dedupe map on this and NOTHING else. In particular not on
	 * `session:epoch:seq`: `acquire()` mints a new bridge epoch and resets the
	 * sequence to 0, so the same completion re-delivered after a detached
	 * interval would get a different key and toast twice.
	 */
	dedupe_key: string;
	/** Durable completion identity; the argument to `sessions.notified`. */
	completion_token: string | null;
	session_name: string | null;
	/** `when_unfocused` for completions; `always` for a gate. */
	focus_policy: "when_unfocused" | "always";
};
/**
 * One ARMED wake schedule, as the canonical frontend publishes it.
 *
 * Declared rather than reached through the index signature for the reason
 * `last_usage` below states for itself: it is the field that decides whether a
 * reading renders at all. A wake chip is gated on there being at least one of
 * these, and the pane's Wakes section draws one row per entry — so an `as never`
 * cast at the call site would let a rename on the wire (`WakeState`,
 * `local_operator/session/frontend_state.py`) silently empty both surfaces with
 * nothing to catch it.
 *
 * `next_due_at` is epoch MILLISECONDS, and the unit is spelled out because it is
 * the trap: every other clock on this wire (`start_time`, `settled_at`) is epoch
 * SECONDS and the run model divides those by 1000 before comparing. A wake's due
 * instant is published in milliseconds and is used as milliseconds.
 *
 * `every_ms` is null for a one-shot schedule and `remaining` is null when the
 * recurrence is unbounded; both are optional because a schedule created before
 * either field existed simply does not carry it.
 *
 * `limit` and `fired_count` are the SCHEDULER's own fields riding through
 * `WakeState`'s `extra="allow"` (`WakeState.model_validate(schedule.model_dump())`,
 * `frontend_state.py::_wake_state` and `attached.py::_cold_wakes` — both paths
 * publish the schedule dump, so both carry them). They are declared here because
 * the renderer READS them: `remaining` is declared on `WakeState` and is never
 * populated by either path (measured against a live backend, a schedule created
 * with `--limit 3` publishes `limit: 3, fired_count: 0, remaining: null`), so the
 * cadence's bounded clause takes the backend's own `limit - fired_count` when
 * `remaining` is absent. Declaring them is what keeps that read checkable rather
 * than a field reached for through an index signature.
 */
export type CanonicalWakeState = {
	id: string;
	message: string;
	/** The next fire instant, epoch MILLISECONDS. */
	next_due_at: number;
	created_at?: number;
	/** The recurrence interval in milliseconds, or null for a single shot. */
	every_ms?: number | null;
	/** Deliveries left, or null when the schedule is not limit-bounded. */
	remaining?: number | null;
	/** Deliveries the schedule was created to make, or null when unbounded. */
	limit?: number | null;
	/** Deliveries already made. */
	fired_count?: number;
};

/**
 * One ARMED monitor, as the canonical frontend publishes it (`wake`'s
 * sibling, `local_operator/session/frontend_state.py::MonitorState`, built by
 * `_monitor_state` from the scheduler's own `index_rows()`).
 *
 * Declared rather than reached through the index signature for the reason
 * `CanonicalWakeState` states for itself: this is the field that decides
 * whether the composer's monitor chip and the pane's Monitors section render
 * at all, and a rename on the wire would silently empty both surfaces with
 * nothing to catch it.
 *
 * The row is the spec's identity JOINED with its health counters — the same
 * fields the derived index writes (the monitor design doc § 10.2), because
 * `index_rows()` is the one place those two are composed, so a status surface
 * and a cold reader cannot disagree about a monitor's shape. Health rides the
 * row rather than a second call because a disabled monitor must not be
 * invisible on any surface (§ 11.3).
 *
 * `next_due_at` and `last_check_at` are epoch MILLISECONDS, like a wake's due
 * instant and unlike every second-stamped clock on this wire — the unit is
 * spelled out on each field because getting it wrong is a factor of 1000 with
 * nothing on screen to say so. `next_due_at` is null for a monitor whose next
 * tick is not yet known (or that is disabled), and `last_check_at` is 0 until
 * the first check — both are real wire states, not errors.
 *
 * Every field below `name` is OPTIONAL even though the Python model defaults
 * it: the wire is the contract and an older producer omits what it does not
 * know (`extra="allow"` on the Python side, so a newer row still parses), so a
 * required field here would only make the renderer read `undefined` off a
 * value TypeScript promised was set.
 */
export type CanonicalMonitorState = {
	id: string;
	/** The short label, e.g. `loom-pr-1710`. */
	name: string;
	/** The session tool the check re-runs (informational on this wire). */
	tool?: string;
	/** The check interval in milliseconds (`spec.MIN_MONITOR_INTERVAL_MS` floor). */
	every_ms?: number | null;
	/** Stop time, epoch MILLISECONDS, or null/absent for a durable watch. */
	until_at?: number | null;
	/** What to watch for — the authored prose line the row shows. */
	description?: string;
	/** The next check instant, epoch MILLISECONDS, or null while unknown. */
	next_due_at?: number | null;
	/** When the last check ran, epoch MILLISECONDS; 0 before the first. */
	last_check_at?: number;
	/** Checks run so far. */
	checks?: number;
	/** Deltas delivered so far. */
	deliveries?: number;
	/** Failures in a row; non-zero is the row's `failing` health. */
	consecutive_failures?: number;
	/** Auto-disabled after the failure ladder trips; the row states it. */
	disabled?: boolean;
	/** Why it was disabled (the failure's last line), when there is one. */
	disabled_reason?: string;
};

/**
 * The epoch MILLISECONDS a wire stamp states, or `null` when it states none.
 *
 * ONE READER FOR ONE UNIT. The wire states two instants in epoch SECONDS — a
 * tool `_start` frame's `started_at_epoch` and the frontend state's
 * `activity_phase_started_at` — and they reach the UI through two modules that
 * are otherwise unrelated (the transcript reducer and the working-line model).
 * A `* 1000` in each is how the two would eventually disagree about the unit, so
 * the conversion lives here, beside the field declarations that say the unit in
 * the first place.
 *
 * `null` is a real answer rather than a missing value to be defaulted, for the
 * reason the reducer's own reader gives: `> 0` refuses a zeroed field (a producer
 * that has not stamped one, not an instant in 1970), and a non-numeric or
 * non-finite value states nothing. A caller with no stated instant must fall back
 * to its own clock rather than to epoch zero.
 */
export function epochMsFromSeconds(value: unknown): number | null {
	const seconds = Number(value);
	return Number.isFinite(seconds) && seconds > 0
		? Math.round(seconds * 1000)
		: null;
}

/**
 * The live judge state a judged goal carries, as `FrontendSessionState.goal_judge`
 * publishes it.
 *
 * A CLOSED VOCABULARY WITH AN OPEN READER. Every member of `state` is a word some
 * surface may render, and a reader must tolerate a member it does not know: the
 * writer is a newer backend than this build, and the alternative to tolerating it
 * is a surface that paints nothing (or, worse, crashes) on a state that is
 * perfectly real. `verdict` is typed the same way for the same reason.
 *
 * `run` is the count of consecutive auto-continuations admitted for the goal. It
 * is NOT a progress bar — the design record refuses printing it on the chip
 * because nothing on the row can act on it — but it is read by the pane and the
 * picker where a goal has room to say how far a judge has driven it.
 */
export type CanonicalGoalJudge = {
	state: string;
	run?: number;
	verdict?: string;
	reason?: string;
};

/**
 * One settled goal, as `FrontendSessionState.goal_history` publishes it.
 *
 * `status` is the WIRE's word and is printed as the wire spells it (the loop
 * chip's own rule for a status word), so the receipt and the pane cannot describe
 * one goal differently. `id` is stable and is what a future delete-by-id would
 * address; nothing consumes it yet — the pane's omission of a delete control is
 * deliberate, because no command deletes a history row.
 */
export type CanonicalGoalHistoryEntry = {
	id: string;
	text: string;
	status: string;
	created_at?: string;
	settled_at?: string;
	reason?: string;
};

/**
 * The runtime's `effective_identity` statement (see
 * `CanonicalFrontendState.effective_identity` for the semantics and the
 * older-host rule). Every key is optional here because `{}` is a legal value that
 * means "this host does not publish the field".
 */
export type CanonicalEffectiveIdentity = {
	speaker?: string;
	team?: string;
	role_of_speaker?: string;
};

/**
 * Whether the credential the session's model needs is still usable, as the
 * runtime states it beside `selected_model`.
 *
 * WHY THE SESSION HAS TO SAY IT rather than every surface deriving it: a
 * session's model is pinned in its journal and can outlive the credential that
 * once made it runnable — the operator's report is exactly that state, a
 * session left on `radient/auto` with no Radient sign-in on the machine, where
 * every frame still looks healthy. The runtime holds the one access predicate
 * (`usable_providers`), so it is the one place that can answer this honestly.
 *
 * `label` is the provider's human name when the runtime has one, for the
 * band's sentence; `provider` is the id, which is what a Connect action needs.
 * New hosts publish the effective-access vocabulary and keyless owner/history
 * beside the legacy state. Permission to borrow is weaker than actual access;
 * history cannot authorize a cached bearer. Readers must not infer credential
 * kind (subscription/API key) from a display label: that mode is not on this
 * status contract. Missing `effective_state` keeps the old reader behavior;
 * missing the whole field is silence, never a sign-in accusation.
 */
export type CanonicalEffectiveAccessState =
	| "local"
	| "pending"
	| "eligible_borrow_unverified"
	| "effective_borrow"
	| "expired"
	| "withdrawn"
	| "owner_unavailable"
	| "device_bound"
	| "absent";

export type CanonicalModelAccess = {
	state: "ok" | "signed_out" | "temporarily_unavailable";
	provider: string;
	label: string;
	/** Core #2342: permission alone is not native provider access. Missing on old hosts. */
	effective_state?: CanonicalEffectiveAccessState | (string & {}) | null;
	owner_device?: string;
	owner_label?: string;
	/** Epoch seconds; last-grant bounds are HISTORY, never cached-bearer permission. */
	observed_at?: number | null;
	last_grant_at?: number | null;
	last_grant_expires_at?: number | null;
};

/**
 * One aggregated row of the backend's `spend_channels` object (wire v1).
 *
 * The backend groups before publishing, so the rows are NOT a client-side
 * rollup: one row per inference identity (`label` = `provider/model`) plus one
 * per `(channel, provider, model, unit)` group. A renderer lists them; it never
 * re-sums them, because the one arithmetic site is the backend's `combine()`
 * and every surface reading a locally-summed figure is how surfaces came to
 * disagree in the first place.
 *
 * `amount_micro` is INTEGER micro-USD, and `null` means unknown — NEVER zero.
 * A call that could not be sized and a call that was free are different facts,
 * and only `row.knowledge` says which reading applies (`unknown` = nothing in
 * the group was sized; `partial` = some was).
 *
 * `channel` and `basis` stay plain `string`s rather than closed unions, for the
 * reason `SessionCatalogueStatus.code` gives above: the vocabulary belongs to
 * the backend, which grows it without this file changing, and a renderer's job
 * with a word it does not know is to show it rather than to fail to compile.
 * The backend now PUBLISHES that vocabulary beside the object (`vocabulary`
 * below); the maps in `session-cost.ts` survive only as the fallback for
 * objects cut before it shipped. The wire's `basis` spelling is underscored
 * (`subscription_api_equivalent`).
 */
export type CanonicalSpendChannelRow = {
	channel: string;
	provider: string;
	model: string;
	/** The inference identity bucket key, or "" on a channel row. */
	label: string;
	units: number;
	unit: string;
	/** Integer micro-USD. `null` = unknown, never a fabricated zero. */
	amount_micro: number | null;
	knowledge: "unknown" | "exact" | "partial" | "floor";
	/** Billing bases present in the group, e.g. `["billed", "not_tracked"]`. */
	basis: string[];
	price_versions: string[];
};

/** The subagent/forked-children contribution already inside the grand total. */
export type CanonicalSpendChildren = {
	/** Additive payment split; absence means the child basis was not recorded. */
	by_basis?: Record<string, number>;
	/** Integer micro-USD; always a stated number (0 = stated zero). */
	total_micro: number;
	knowledge: "unknown" | "exact" | "partial" | "floor";
};

/**
 * One entry of a published breakdown partition (`breakdown`, ADDITIVE on v1).
 *
 * The breakdown answers "what is the total made of" in TWO complete partitions
 * of the SAME `total_micro`: `by_agent` (parent vs subagents) and `by_source`
 * (inference, image, search, …). Each partition reconciles on its own — and a
 * reader MUST NOT add the two together, because every dollar appears once in
 * each; they are two views of one total, not two summands beside it.
 *
 * `amount_micro` is integer micro-USD and `null` means nothing was stated —
 * NEVER zero (same rule as the rows above); `unstated_records` is the COUNT of
 * the entry's records that contributed no stated amount, never a sum. `label`
 * is the backend's display word (print it verbatim); `id` is the machine word
 * (`parent` | `subagents`, or a contributed channel id). `bases` are the
 * distinct billing-basis spellings in the entry — keys into
 * `vocabulary.bases`, where the words and the marker/note come from.
 */
export type CanonicalSpendBreakdownEntry = {
	/** `parent` | `subagents` (by_agent); a channel id (by_source). */
	id: string;
	/** The backend's display word (`Parent agent`, `Inference`, …) — verbatim. */
	label: string;
	/** Integer micro-USD. `null` = nothing stated, never a fabricated zero. */
	amount_micro: number | null;
	knowledge: "unknown" | "exact" | "partial" | "floor";
	/** COUNT of the entry's records with no stated amount; never summed. */
	unstated_records: number;
	/** Distinct billing-basis spellings present, sorted. */
	bases: string[];
};

/**
 * The breakdown: two complete, reconcilable partitions of `total_micro`.
 *
 * Published order IS the render order (the backend orders `by_source`
 * canonically); a renderer sorts nothing. Absence of the whole section means
 * an old producer, not a zero — see `CanonicalSpendChannels`.
 */
export type CanonicalSpendBreakdown = {
	by_agent: CanonicalSpendBreakdownEntry[];
	by_source: CanonicalSpendBreakdownEntry[];
};

/**
 * One billing basis as the backend names it (`vocabulary.bases`).
 *
 * `source_class` is the honest class of the MONEY, not of a provider: a
 * plan-funded call's list price is `subscription` and must never read as cash
 * charged, while `billed`/`estimated` are `paygo`. It is an open `string` for
 * the same reason the channel words are: a future class (or a foreign
 * spelling's `unknown`) must render, not fail to compile.
 *
 * `marker` is the compact per-entry phrase (`API-equivalent · subscription`),
 * `label` the mid-sentence word, and `note` the ONE explanatory sentence to
 * render when (and only when) money under this basis is present. A spelling
 * the backend does not know echoes itself with `source_class: "unknown"` and
 * no note — the echo never claims a subscription.
 */
export type CanonicalSpendBasisMeta = {
	label: string;
	source_class: "subscription" | "paygo" | "unknown" | string;
	marker: string;
	/** Omitted (or null) when the basis has nothing to explain. */
	note?: string | null;
};

/**
 * The backend-published display vocabulary (ADDITIVE on v1).
 *
 * The words every surface prints for this object's channels and bases, so a
 * future channel or basis renders with ZERO renderer edits. It covers every id
 * in `rows`/`breakdown` and every basis spelling they carry; derived per
 * object, so it stays small. An object without it is an old producer, where
 * the shipped maps in `session-cost.ts` are the vocabulary that applied.
 */
export type CanonicalSpendVocabulary = {
	channels: Record<string, { label: string }>;
	bases: Record<string, CanonicalSpendBasisMeta>;
};

/**
 * The backend-published per-channel spend (`FrontendSessionState.spend_channels`).
 *
 * ONE object every surface renders (the frozen wire contract is
 * `docs/design/spend-channels.md` in the backend repo; this build types it from
 * the golden fixture `scripts/fixtures/spend-channels-v1.json`) so that the
 * composer strip, `/analytics` and every future surface cannot disagree about
 * what a session cost. Present only on a backend with the channel ledger
 * (`features.cost_channels >= 1`); absent on an old server, where the UI keeps
 * its legacy inference-only rendering unchanged.
 *
 * `total_micro` is the GRAND total — inference, channel records and children —
 * as integer micro-USD, and it is the figure surfaces show. Do NOT recompute it
 * from the parts: the backend's `combine()` is the one arithmetic site, and
 * re-adding locally is exactly the class of defect this object exists to
 * remove. `children.total_micro` is already a component of the total, not an
 * extra summand.
 *
 * `tracked: false` means the session's journal carries no channel `start`
 * marker (a pre-feature conversation): the total is inference-only and every
 * surface must SAY "channels not tracked" rather than imply $0 of channel
 * spend. `knowledge` uses the same four rungs as `cost_knowledge`; absence of
 * the whole object is NOT a zero — never paint $0 for it.
 *
 * `by_basis.not_tracked_micro` and `not_tracked_calls` are ADDITIVE on v1: an
 * older producer omits them and a reader treats absence as 0 (UI round 2 —
 * the strip used to SUM inference row amounts for the first of these, and the
 * backend now publishes it so no UI ever re-sums; see the key's own note).
 */
export type CanonicalSpendChannels = {
	/** Wire version. An unknown version must render its legacy view, not this. */
	version: number;
	tracked: boolean;
	/** Integer micro-USD, grand total (inference + channels + children). */
	total_micro: number;
	knowledge: "unknown" | "exact" | "partial" | "floor";
	/**
	 * Money per billing basis: the three money keys are micro-USD sums,
	 * `not_tracked_micro` is the micro-USD amount whose billing BASIS is not
	 * tracked yet (the session's own inference pre-PR-3 plus the children
	 * bundle — the backend publishes it so a UI never re-sums inference rows to
	 * find it), and `not_tracked_calls` is a COUNT of records with no trackable
	 * money basis. The three money buckets plus `not_tracked_micro` equal
	 * `total_micro`; subscription dollars stay in their own bucket and are
	 * never added into `billed` — a plan-funded call is not cash.
	 *
	 * `not_tracked_micro` is ADDITIVE: an older producer omits it and absence
	 * reads as 0 (the composition line then says the count without money).
	 */
	by_basis: {
		billed?: number;
		subscription_api_equivalent?: number;
		estimated?: number;
		not_tracked_micro?: number;
		not_tracked_calls?: number;
		[basis: string]: number | undefined;
	};
	/**
	 * Optional, mutually exclusive partition of total_micro. These are USD
	 * values of usage, not invoices or counts of credits debited. A v1 reader
	 * without this split knows only by_basis, never the user's credentials.
	 */
	by_funding?: Record<string, number>;
	/**
	 * Tree-wide non-inference subtotal already in total_micro. Missing on older
	 * producers or without tool use; a null amount means unpriced, not free.
	 */
	tools?: {
		amount_micro: number | null;
		knowledge: "unknown" | "exact" | "partial" | "floor";
	} | null;
	rows: CanonicalSpendChannelRow[];
	children: CanonicalSpendChildren;
	/**
	 * The two reconcilable partitions of `total_micro` (ADDITIVE on v1; see
	 * `CanonicalSpendBreakdown`). Absent on an old producer — a reader shows
	 * today's rows-only body rather than treating absence as an empty split.
	 */
	breakdown?: CanonicalSpendBreakdown;
	/**
	 * The display vocabulary for this object (ADDITIVE on v1; see
	 * `CanonicalSpendVocabulary`). Absent on an old producer.
	 */
	vocabulary?: CanonicalSpendVocabulary;
};

/** See `CanonicalFrontendState.effort_displacement`. Every key is untrusted wire text. */
export type CanonicalEffortDisplacement = {
	chosen?: string;
	effective?: string;
	selected?: string;
	serving?: string;
	note?: string;
};

/** Additive live notice: the running tool needs the operator to act. */
export type DesktopUserActionNotice = {
	type: "notice";
	kind: "info";
	attention: "user_action";
	tool_call_id: string;
	text: string;
	code?: string;
	params?: Record<string, unknown>;
};

export type CanonicalFrontendState = {
	attention?: CompletionAttention;
	state_version: number;
	session_id: CanonicalSessionId;
	epoch: string;
	sequence: number;
	cwd: string;
	conversation_title: string;
	conversation_title_user_set: boolean;
	conversation_title_forked: boolean;
	goal: string;
	/**
	 * `""` (no goal) | `"active"` | `"done"`. Optional, and the optionality is
	 * LOAD-BEARING rather than incidental: this field, `goal_judge`, `goal_history`
	 * and `goal_history_truncated` all ship in ONE backend change, so their presence
	 * on the snapshot is the only capability signal a released-vs-current backend
	 * gives a renderer. A typed non-optional field here would let a control be
	 * written that sends a new argument to a backend that would store it as the goal
	 * text (`goal --clear` did exactly that on a released build, measured in
	 * `docs/composer-status-tabs.md` §12.4). Read them through `goalCapability`
	 * below; never assume they are there.
	 */
	goal_status?: string;
	/** Opaque compare-and-set revision. Older owners cannot edit in place. */
	goal_edit_revision?: string | null;
	/** Only a live owner can compare this slot, including empty and finished states. */
	goal_control_revision?: string | null;
	goal_judge?: CanonicalGoalJudge | null;
	goal_history?: CanonicalGoalHistoryEntry[];
	goal_history_truncated?: boolean;
	active_agent: string;
	active_team: string;
	/**
	 * WHO is answering this session, as the runtime's one statement (local-operator
	 * issue #2014, core PR #2050): `{ speaker, team, role_of_speaker }`.
	 *
	 * Optional, and the optionality is LOAD-BEARING like `goal_status`'s above: it
	 * is the only capability signal a renderer gets for the runtime's STRICT rule
	 * ("a team owns the agent slot, so `/agent` is closed for every name"). A host
	 * that publishes the field sends ALL THREE keys:
	 *
	 * - a team attached: `{ speaker: <the manager, or the team name if the team
	 *   cannot name one>, team: <team>, role_of_speaker: "manager" }`;
	 * - no team: `{ speaker: <the /agent profile in force, or "">, team: "",
	 *   role_of_speaker: "" }`.
	 *
	 * ABSENT AND `{}` BOTH MEAN A HOST THAT PREDATES THE FIELD, which is not "nobody
	 * is speaking": a renderer that read an older host's silence as a statement
	 * would close the agent control on a runtime that still accepts a pick. Read it
	 * through `effectiveIdentityPublished` (chat-header-identity-model.ts), the one
	 * place that distinction is drawn. The keys are typed optional for the same
	 * reason - a frame is untrusted wire data, and a key that is not a string is
	 * treated as not published.
	 */
	effective_identity?: CanonicalEffectiveIdentity;
	selected_model: CanonicalModel | null;
	effective_model: CanonicalModel | null;
	/**
	 * The level the conversation CHOSE when it is NOT the level now serving.
	 * Published by the backend's `frontend_state.effort_displacement`.
	 *
	 * The effort chip reads `effective_model`, so it correctly names the level
	 * in force. But a fallback route (a chain entry pinning its own level, or a
	 * ladder that clamps the choice) then makes `Max` read `High` with nothing
	 * on screen saying why. The operator reported exactly that on a remote
	 * session (2026-10-21). This block is that "why": `{chosen, effective,
	 * selected, serving, note}`, where `note` is the backend's own sentence,
	 * shared with the TUI notice, so no client words the fact differently.
	 *
	 * Optional and `{}`-when-nothing: an older host omits it, and both mean
	 * "no displacement to report". Read it through `effortDisplacementNote`.
	 */
	effort_displacement?: CanonicalEffortDisplacement;
	/**
	 * Whether the model this session runs can still authenticate (see
	 * `CanonicalModelAccess`). Optional: an older host omits it, and absence
	 * must not be read as "signed out".
	 */
	model_access?: CanonicalModelAccess | null;
	streaming: boolean;
	loop?: import("./desktop-control-contract").DesktopLoopState | null;
	generation: number;
	/**
	 * The BLOCKING gate: an approval, or — from a backend whose queued-ask flag is
	 * off, and from a new backend's one-release legacy mirror — an ask.
	 *
	 * This stays exactly what it always was, and the queued-ask fields below are
	 * ADDITIVE beside it. The one rule a reader of both owes: once `asks` is
	 * present on a frame, a `pending_gate` whose `kind` is `"ask"` is the LEGACY
	 * MIRROR of an ask already in `asks[]`, and rendering both draws the same
	 * question twice (design §4, client rule N3). Approvals are unaffected and
	 * keep the single slot. `sessionAsks` in `ask-queue.ts` is the one place that
	 * rule is applied, so no surface has to remember it.
	 */
	pending_gate: PendingDesktopGate | null;
	/**
	 * FIFO queue of blocking gates (approvals, or legacy blocking asks when the
	 * queued-ask engine is off; excludes the queued-ask legacy mirror). Absent or
	 * `null` on older cores, where clients fall back to `pending_gate`.
	 */
	pending_gates?: PendingDesktopGate[] | null;
	/**
	 * Optional Layer-1-approved live location prompt (`location_prompt` session
	 * state delta). Optional so an older backend that never publishes it reads
	 * exactly as "no prompt"; pure-web `BrowserLocationListener` guards
	 * `target_surface === "web"` and non-expiry before acting.
	 */
	location_prompt?: {
		request_id?: string | null;
		nonce?: string | null;
		target_surface?: string | null;
		target_device_id?: string | null;
		expires_at?: number | string | null;
		expires_at_ms?: number | null;
		expires_in_s?: number | null;
		precision?: string | null;
		created_at_ms?: number | null;
		[key: string]: unknown;
	} | null;
	/**
	 * Total blocking gates pending in this session when `pending_gates` is
	 * published, including any dropped by a wire cap.
	 */
	pending_gates_total?: number | null;
	/**
	 * True only when a wire bound dropped blocking gates from `pending_gates`.
	 */
	pending_gates_truncated?: boolean | null;
	/**
	 * The session's queued asks, newest first with open ones ahead of settled
	 * ones, or absent when this backend does not publish them.
	 *
	 * ABSENT IS NOT EMPTY — see `PendingAsk`'s note: presence is the capability
	 * flag, and an empty list is published as absence. A renderer that treated
	 * absent as empty would draw an asks affordance against every old backend.
	 * Read it through `sessionAsks`.
	 */
	asks?: PendingAsk[] | null;
	/**
	 * How many of this session's asks are still OPEN — the count the badge and the
	 * sidebar row read. Absent in the same frames `asks` is.
	 *
	 * It is published BESIDE `asks` rather than derived from it on purpose: the
	 * list is capped on the wire (20 newest) and may be truncated, while the count
	 * stays the truth about the queue. A badge derived from a capped list would
	 * quietly under-report, which is the one thing a count badge may not do.
	 */
	asks_open?: number | null;
	/**
	 * True only when the wire bound dropped ask rows from THIS frame (design §4,
	 * A2 addendum). Absent means the list is complete.
	 *
	 * It exists so a truncated list can never be drawn beside a full count and
	 * called complete: the view says so instead.
	 */
	asks_truncated?: boolean | null;
	history_cursor: string | null;
	live_events: Array<Record<string, unknown>>;
	queued_steering: Array<Record<string, unknown>>;
	jobs: Array<Record<string, unknown>>;
	todos: Array<Record<string, unknown>>;
	/**
	 * The session's ARMED wake schedules. Absent or empty means no wakes, which
	 * is the ordinary state: the composer's wake chip and the run pane's Wakes
	 * section both render as ABSENCE at zero, so this list being empty is not a
	 * state either surface draws.
	 */
	wakes: CanonicalWakeState[];
	/**
	 * The session's ARMED monitors, `wakes`' sibling. Absent or empty means
	 * no monitors, which is the ordinary state: the composer's monitor chip
	 * and the run pane's Monitors section both render as ABSENCE at zero, so
	 * this list being empty is not a state either surface draws.
	 *
	 * A backend that predates the field omits it entirely — the same skew
	 * `wakes` carried when it landed — so readers take absent and empty alike
	 * (the run model reads it through the same `toWireList` seam).
	 */
	monitors: CanonicalMonitorState[];
	mcp_servers: Array<{
		name: string;
		status: string;
		error?: string | null;
		tool_count?: number | null;
	}>;
	model_catalogue: Array<Record<string, unknown>>;
	context_tokens: number | null;
	context_is_estimate: boolean | null;
	context_window: number | null;
	context_breakdown: Record<string, number> | null;
	cumulative_parent_cost: number | null;
	/**
	 * Per-child spend keyed by job id — the COMPATIBILITY ledger, used only
	 * when the owner reports no `subagent_cost_knowledge`. Mirrors
	 * `FrontendSessionState.child_costs`; `session-cost.ts` is the only place
	 * in this app that reads it, and it explains why the two ledgers are never
	 * summed together.
	 */
	child_costs?: Record<string, number> | null;
	subagent_cost: number | null;
	/**
	 * How well the OWNER ledger's `subagent_cost` is known. `null`/absent means
	 * the owner ledger is not in play at all, which is the switch that selects
	 * `child_costs` instead — see `FrontendSessionState.cumulative_cost`.
	 */
	subagent_cost_knowledge?: "unknown" | "exact" | "partial" | "floor" | null;
	cost_knowledge: "unknown" | "exact" | "partial" | "floor";
	/**
	 * The published per-channel spend, when the host has the channel ledger.
	 *
	 * ADDITIVE and optional: absent on an old backend (a reader then renders the
	 * legacy inference-only view) and `null`/absent whenever this host cannot
	 * publish the object (a reduced facade, an embedded host) — never a claim of
	 * zero. ABSENT AND `null` ARE ONE CASE and the reader treats them so (the
	 * attach frame omits rather than nulls; `spendChannelsUsable` refuses both
	 * identically). Gated at the render edge on `features.cost_channels >= 1`,
	 * because a backend that does not advertise the capability does not promise
	 * the field's semantics even if an object appears.
	 *
	 * Read ONLY through `session-cost.ts` (`sessionCost`'s channel branch and the
	 * breakdown helpers): that module owns the do-not-recompute rule, the
	 * tracked=false sentence, and the one formatting ladder the strip uses.
	 */
	spend_channels?: CanonicalSpendChannels | null;
	/**
	 * The most recent turn's token usage, when the owner reported one.
	 *
	 * Read by `session-cost.ts` to tell "this session has spent nothing" from
	 * "this session has run and nobody could price it" - the difference between
	 * showing no cost segment and showing the honest unknown-price spelling. It
	 * is declared here rather than reached through the index signature because
	 * it is the field that decides whether a reading renders at all, and an
	 * `as never` cast at the call site would let a rename on the wire pass
	 * type-checking silently (review round 1, R4).
	 */
	last_usage?: {
		input_tokens?: number | null;
		output_tokens?: number | null;
	} | null;
	/**
	 * Seconds the agent has spent WORKING in this conversation, banked.
	 *
	 * Mirrors `FrontendSessionState.active_duration_s`: it accrues between
	 * `agent_start` and `agent_end`, so it is neither wall-clock time since the
	 * session opened nor time the user spent reading. Declared rather than
	 * reached through the index signature for the same reason as `last_usage`
	 * above — `active_duration_s === 0` is exactly what decides whether the
	 * duration reading renders at all, and an `as never` cast at the call site
	 * would let a rename on the wire pass type-checking silently.
	 */
	active_duration_s?: number | null;
	/**
	 * When the turn currently in flight began, as an epoch in SECONDS, or
	 * `null` between turns.
	 *
	 * Mirrors `FrontendSessionState.activity_started_at`. The pair is what lets
	 * a reading tick without the stream repainting at 1 Hz: `active_duration_s`
	 * is the banked truth and this is the open edge to add to it. Null means
	 * there is no edge, so the banked figure is the whole answer and no timer
	 * should run.
	 */
	activity_started_at?: number | null;
	/**
	 * The phase the WORKING LINE is in, as the producer folded it from its own
	 * events, or `""` when there is no phase (between turns).
	 *
	 * Mirrors `FrontendSessionState.activity_phase`, which is declared `str` with
	 * an empty-string default and is only ever written from the fold's own phase
	 * names or from `""` at a turn end — so `null` is NOT part of this wire's
	 * shape and is not accepted here. (It was, briefly, while this field was being
	 * declared: a nullable type invites a caller to test for a value the producer
	 * cannot send, and the reader would then carry a branch nothing can reach.)
	 *
	 * Declared rather than reached through the index signature for the reason
	 * `last_usage` gives above: the reader matches this string against the phase
	 * it derived itself and uses the answer to decide whether a clock may run at
	 * all, so a rename on the wire has to be a type error here rather than a
	 * silently never-matching comparison that blanks every resumed clock.
	 */
	activity_phase?: string;
	/**
	 * When `activity_phase` began, as an epoch in SECONDS, or `null`.
	 *
	 * Mirrors `FrontendSessionState.activity_phase_started_at`. This is the
	 * whole of the resumed working line's clock: the phase's zero is the
	 * producer's, so a viewer that attaches mid-turn resumes the true age
	 * instead of counting from its own arrival. Seconds, not milliseconds — the
	 * conversion happens once, in `epochMsFromSeconds` above.
	 */
	activity_phase_started_at?: number | null;
	// Canonical runtime fields are additive; preserve unknown fields rather
	// than throwing away newer owner's accounting/roster data on reconnect.
	[key: string]: unknown;
};
/**
 * Whether this snapshot came from a backend that understands the goal lifecycle
 * arguments (`done`, `dismiss`, `history`).
 *
 * ONE PREDICATE, READ BY EVERY NEW CONTROL. The gate is not a nicety: a backend
 * that predates these fields does not have `--done`/`done` in its flag vocabulary,
 * so it treats the bare word as goal TEXT and stores the literal `done` as the
 * user's standing goal — silent data loss from one click, measured for the sibling
 * `--clear` footgun in `docs/composer-status-tabs.md` §12.4. The fields and the
 * flags ship in one backend change, so "is the field there" is exactly "does the
 * flag exist".
 *
 * `goal_status` is the field that decides it because it is the one every new
 * control depends on (the done paint, the `Dismiss` swap, the pane's rows) — and it
 * is checked with `in`/`typeof` rather than truthiness, because `""` and `false` are
 * legitimate VALUES of this capability and only absence means "old".
 *
 * A `null` frontend (a pane with no snapshot yet) is NOT capable: nothing new may
 * be sent before a snapshot has said the backend knows it.
 */
export const goalCapability = (
	frontend: CanonicalFrontendState | null | undefined,
): boolean => typeof frontend?.goal_status === "string";
/**
 * Whether this snapshot carries a goal AT ALL — set and in flight, or already
 * settled.
 *
 * THE ONE PRESENCE RULE the surfaces that speak about "a goal" share (design
 * review round 2, D2). The wire's `goal` is a REQUIRED string whose empty value
 * means no goal, and a whitespace-only goal is none — the rule the composer chip
 * already gates on (`frontend?.goal?.trim()` in `composer-status-row.tsx`) and
 * that the `/goal` picker's `Judge` row reuses for the same reason (`hasGoal`).
 * It is exported so the canvas pane's empty state can ask THIS question instead
 * of the one it was asking — *has anything SETTLED* — which told a user with a
 * goal in flight "No goal set — /goal <text> to set one." while the composer
 * chip two panes away displayed that goal, in one screen.
 *
 * DISTINCT FROM `goalCapability` ON PURPOSE: capability is "does this backend
 * publish the lifecycle at all", presence is "is there a goal on it". A new
 * backend with no goal is capable and carries none; a backend that predates the
 * fields is neither capable nor, on any surface here, able to have one.
 */
export const goalPresent = (
	frontend: Pick<CanonicalFrontendState, "goal"> | null | undefined,
): boolean => (frontend?.goal ?? "").trim().length > 0;
export type CanonicalFrontendSync = {
	state_version: number;
	epoch: string;
	sequence: number;
	snapshot: CanonicalFrontendState;
	live_cursor: string | null;
};
/**
 * One block of a canonical message's `content`, on either wire shape.
 *
 * The two shapes differ because the two producers dump differently. A LIVE
 * event is `model_dump()`ed whole, so it carries `type` and the full base64. A
 * DURABLE row is dumped with `exclude_defaults=True`, and `type` IS the pydantic
 * default on both content models, so the discriminant is ABSENT from every row
 * on disk; on top of that the transcript externalises any image over 1 KiB of
 * base64 into `<config>/attachments/<digest>.bin` and replaces `data` with
 * `attachment`.
 *
 * So a durable image is `{attachment, mime_type}` or (under the floor)
 * `{data}`, a durable text block is `{text}`, and nothing on the durable path
 * can be identified by `type`. Modelled here rather than cast at the reducer so
 * the next reader of this wire does not have to rediscover it.
 */
export type CanonicalContentBlock = {
	/** Absent on durable rows: the encoder drops pydantic defaults. A document
	 *  block is `type: "document"`; a legacy row that predates the discriminator
	 *  carries `filename` beside `mime_type` and an `attachment` digest instead
	 *  (contract v1 §5). */
	type?: "text" | "image" | "document" | "artifact";
	text?: string;
	/** Inline base64. Live events always; durable rows only under 1 KiB. */
	data?: string;
	/** Attachment-store digest. Durable rows over 1 KiB. On an ARTIFACT block
	 *  this is a declared field (the local copy), not an encoding detail. */
	attachment?: string;
	mime_type?: string;
	// --- document fields (DocumentContent, attachment contract v1 §2/§5) ---
	/** The file's display name. */
	filename?: string;
	/** The origin absolute path, display/provenance only. */
	path?: string;
	/** The attachment store's absolute path (the retained copy), when the row
	 *  carries one. The missing state copies THIS, never the dead origin path. */
	stored_path?: string;
	/** Byte size of the original file. */
	bytes?: number;
	/** How the turn reached the model; historical metadata only. */
	injection?: "native" | "extracted" | "reference";
	// --- output-artifact fields (AttachmentContent) ---
	/** "image" | "video" | "audio". REQUIRED on an artifact, so it is always
	 *  present on durable rows (the encoder drops only defaults). */
	kind?: string;
	/** MIME of the cached bytes; the artifact's mime_type equivalent. */
	content_type?: string;
	/** Provider URL (provenance / re-fetch fallback). */
	source_url?: string;
	size_bytes?: number;
	width?: number;
	height?: number;
	duration_s?: number;
	/** Short display handle. Never a filesystem path. */
	name?: string;
};
/**
 * One durable row as a page, a payload subset or a dependency subset carries
 * it. `ts_source` is the WIRE READER'S OWN statement about the ts beside it
 * (docs/DESKTOP_API.md): `entry` is the stored row's own time (the only true
 * one), `unstated` means no provable entry time exists for this row, `served`
 * is a legacy serve-stamp. An absent `ts_source` means a legacy daemon whose
 * `ts` keeps today's meaning.
 */
export type DesktopHistoryEntry = {
	id: string;
	ts: number;
	type: string;
	payload: Record<string, unknown>;
	journal_seq?: number;
	ts_source?: "entry" | "unstated" | "served";
	/**
	 * Sparse execution-invocation boundary marker emitted (`true`) on the first
	 * durable row of a new wake, scheduled task, peer, monitor, or job turn so
	 * the transcript separates prior silent/non-`no_reply` invocations from the
	 * new one without wall-clock heuristics. Absent on older cores.
	 */
	invocation_start?: boolean;
	/**
	 * Present ONLY on a row the core clipped to its read's budget (core
	 * `docs/DESKTOP_API.md`, "Clipped rows"). Unvalidated wire: read it through
	 * `parseClippedMarker` (`clipped-row-model.ts`), never directly.
	 */
	truncated?: unknown;
};
/**
 * The clipped-row marker as the core serves it. Both counts are UTF-8 bytes of
 * compact JSON; the core's wire-byte budgets are its own concern and nothing
 * here compares against them. `ref: null` = not fetchable from this device (a
 * peer's row clipped by its owner). `omitted` = a non-message row withheld to
 * its envelope rather than cut.
 */
export type DesktopClippedRow = {
	bytes_total: number;
	shown_bytes: number;
	ref: string | null;
	reason: "open_frame_cap" | "history_cap";
	omitted?: true;
};
/** One range of a clipped row (`GET .../history/rows/{ref}`). */
export type DesktopHistoryRowRange = {
	bytes_total: number;
	offset: number;
	/** The limit the route APPLIED (clamped at 1 MiB). */
	limit: number;
	length: number;
	eof: boolean;
	/** Standard base64 of bytes `[offset, offset + length)`. */
	data: string;
};
export type DesktopDisplayMode = "by-turn" | "by-response";
export type DesktopCondensedState = "indexed" | "streaming" | "unsupported";
/**
 * Picture/media reference carried on a server-projected `DesktopCollapsedSegment`
 * so `<TurnSummary condensedMedia={<FoldMedia .../>}>` renders thumbnails without
 * fetching the collapsed raw tool rows until the reader expands the bar.
 */
export type DesktopCollapsedSegmentMedia = {
	id: string;
	attachment?: string | null;
	mime_type: string;
	kind?: string | null;
	width?: number | null;
	height?: number | null;
	size_bytes?: number | null;
	duration_s?: number | null;
	name?: string | null;
	source_url?: string | null;
};
/**
 * Language-neutral tool/op histogram emitted by the backend's condensed
 * projection so the renderer computes localized `foldSummary` / `foldCountSegments`
 * copy client-side across all supported locales.
 */
export type DesktopCollapsedSegmentActionBucket = {
	name: string;
	op?: string | null;
	count: number;
};
/** Quiet-group summary facts carried on a collapsed quiet-group bar. */
export type DesktopCollapsedSegmentQuietGroup = {
	key: string;
	family: "peer" | "wake" | "monitor" | "job" | "mixed";
	count: number;
	first_ts: number | null;
	last_ts: number | null;
	senders: Array<{ label: string; count: number }>;
	actions: number;
	failed: number;
	open: boolean;
	reply_requested?: number | null;
	steered?: number | null;
};
/**
 * Server-projected placeholder for one contiguous collapsed span inside a
 * condensed `DesktopHistoryPage`. Carries the exact structural bits needed for
 * `walkTurns`, `cyclesOf`, `visibleRecords`, and `planRun` parity so first paint
 * matches full raw load with zero bar remounts when lazily expanded via
 * `sessions.historySpan`.
 */
export type DesktopCollapsedSegment = {
	id: string;
	run_key: string;
	segment_key: string;
	first_id: string;
	span_start_id: string;
	span_end_id: string;
	first_seq?: number | null;
	last_seq?: number | null;
	first_ts: number;
	last_ts: number;
	row_count: number;
	paintable_count: number;
	saw_work: boolean;
	is_step: boolean;
	closes_quietly?: boolean;
	quiet_close_id?: string | null;
	/** True when this collapsed span begins a distinct invocation (optional on older cores). */
	invocation_start?: boolean;
	after_answer?: boolean;
	completed?: boolean;
	has_narration_rows?: boolean;
	all_cross_session?: boolean;
	label_kind?: Record<string, string> | null;
	action_count: number;
	failed_count: number;
	worked_seconds?: number | null;
	partial?: boolean;
	complete?: boolean;
	cross_session_action_count?: number;
	cross_session_worked_seconds?: number | null;
	action_buckets?: DesktopCollapsedSegmentActionBucket[];
	/** Ordered, deduplicated model intent phrases for the collapsed span (optional on older cores). */
	intents?: string[];
	/** Sanitised display name for a single incoming peer/hub/bridge receipt (optional on older cores). */
	receipt_sender?: string | null;
	group?: DesktopCollapsedSegmentQuietGroup | null;
	internal?: {
		receipts: number;
		first_ts: number | null;
		live: boolean;
		unsettled: boolean;
	} | null;
	/**
	 * True when this collapsed span contains at least one `isInternalEpisodeOrigin`
	 * row (`peer_message`, `wake`, `monitor`, `job`, `subagent:`), even if
	 * `internal` is `null` (e.g. single-receipt turn with no prior settled answer
	 * or chained episode after `no_reply`). Absent on older cores.
	 */
	has_internal_origin?: boolean;
	/**
	 * True when walking this collapsed span's hidden rows leaves `receiptContext`
	 * active at the span's tail so an immediately following `internalEpisodeBoundary`
	 * (failed tool, material artifact) stays pinned inline. Absent on older cores.
	 */
	exits_receipt_context?: boolean;
	media?: DesktopCollapsedSegmentMedia[];
	media_count?: number;
	stamp_ts?: number | null;
	carries_turn_head?: boolean;
};
/**
 * Response envelope for `GET /v1/desktop/sessions/{id}/history/span`
 * (`sessions.historySpan`), returning bounded chunks of raw stripped entries for
 * one lazily-expanded `DesktopCollapsedSegment`.
 */
export type DesktopHistorySpanPage = {
	entries: DesktopHistoryEntry[];
	has_more_in_span: boolean;
	next_after_id: string | null;
	remaining_rows: number | null;
	journal_generation?: string;
	journal_order_state?: "ready" | "building" | "unavailable" | "unsupported";
	inline_ui?: unknown;
};
export type DesktopHistoryPage = {
	/** This session's fork instant in Unix seconds, absent for originals and older cores. */
	forked_at?: number;
	/** Optional inline-ui-v1 overlay; validate against each folded row's prose. */
	inline_ui?: unknown;
	/** Opaque equality domain; never publication seq or a sortable UUID. */
	journal_generation?: string;
	journal_order_state?: "ready" | "building" | "unavailable" | "unsupported";
	journal_ordinals?: Record<string, number>;
	journal_missing_ids?: string[];
	/*
	 * THE EXPLICIT RECONCILE CORRECTION: this answer deliberately carries no
	 * joinable facts (a witness mismatch, or a lookup under a fence that no
	 * longer holds) and a re-read is OWED. It is never an authority to install:
	 * the consumer records the debt and lets the one coalesced authoritative
	 * read settle it — see `receiveJournalOrder`'s reconcile branch.
	 */
	reconcile?: boolean;
	/*
	 * THE PAYLOAD PURPOSE'S PER-ID PARTITION (docs/DESKTOP_API.md, the purpose
	 * table; local_operator/server/models/desktop_sessions.py `HistoryPage`).
	 * Present only on a `source_read=payload` answer from a peer source, and
	 * each id lands in EXACTLY one of the four states — they are not
	 * interchangeable: `present` bodies rode `entries`; `missing` is proven
	 * absent under this generation; `unavailable` is present but unsafe or
	 * unprojectable; `remaining` is budget-deferred, not failure. Bodies for
	 * ids the request did not name (a tool call's companion conversation
	 * payload, a prune's media) ride `dependency_entries`, named here so no
	 * consumer mistakes them for requested rows.
	 */
	source_present_ids?: string[];
	source_missing_ids?: string[];
	source_unavailable_ids?: string[];
	source_remaining_ids?: string[];
	/**
	 * The owner's explicit smaller-batch retry: a follow-up request should carry
	 * THESE ids, never the identical full set again ("never a silent
	 * truncation").
	 */
	source_retry_ids?: string[];
	source_dependency_ids?: string[];
	dependency_entries?: DesktopHistoryEntry[];
	entries: DesktopHistoryEntry[];
	has_more: boolean;
	cursor_missing: boolean;
	/*
	 * THE OPEN FRAME (docs/DESKTOP_API.md, "The open frame"), present on a page
	 * read with `open_frame=1` from a backend that advertises the capability.
	 * ALL THREE ARE OPTIONAL, and absent is the only shape an older backend can
	 * answer: the renderer's rule is that `unsupported` and an absent `runs` are
	 * the same fact (draw today's page, keep its own condensation), so every
	 * reader of these fields starts from their absence. A page read WITHOUT the
	 * flag cannot carry them at all, which is why the flag is gated on the
	 * capability rather than sent always.
	 */
	runs_state?: DesktopOpenFrameRunsState;
	runs?: DesktopOpenFrameRun[];
	/*
	 * Whether the turn-aligned extension was REFUSED by the hard cap, so the
	 * page is the plain `limit`-row tail and the oldest run on it has no opening
	 * user row. Read as what it is: `false` means "no cap refused the
	 * extension", NOT "the page holds whole runs".
	 */
	head_cut?: boolean;
	/*
	 * CONDENSED HISTORY PROJECTION (`features.condensed_history >= 1`), present
	 * only when the caller opted in via `condensed=1`. Older cores omit all four
	 * fields and serve the legacy/open-frame page byte-for-byte.
	 * `next_before_id` names the exact earliest journal entry covered by this
	 * page (minimum of `entries[0].id` and `collapsed_segments[0].span_start_id`)
	 * so `loadOlder` never skips or duplicates rows when the oldest item is a
	 * collapsed segment.
	 */
	condensed?: boolean;
	condensed_state?: DesktopCondensedState;
	collapsed_segments?: DesktopCollapsedSegment[];
	next_before_id?: string | null;
};
/**
 * Where an open-frame page's per-run facts came from.
 *
 * `ready` is the only value that carries `runs`. `building` means no fresh
 * index was resident, so a refresh was started and THIS answer carries none -
 * the very next frame may. `unavailable` means no index could be built,
 * `unsupported` means the page's source cannot carry facts (a peer's
 * conversation; the owner serves that page). A renderer MUST treat
 * `unsupported` and an absent `runs` alike, and never WAIT on any of them:
 * facts refine a bar, they never gate a paint.
 */
export type DesktopOpenFrameRunsState =
	| "ready"
	| "building"
	| "unavailable"
	| "unsupported";
/**
 * One settled run's facts, as an open-frame page states them.
 *
 * `run_key` is THE JOIN: the backend states it in this renderer's own
 * vocabulary - the run's closing answer id, or its last row's id while it has
 * none - which is exactly `TurnRun.key` (`transcript-rows.ts`), so a fact is
 * matched to a plan run by that field and by nothing positional.
 *
 * THE COUNTS ARE FILLED ONLY FOR A SETTLED RUN. A live tail gets
 * `settled: false` and no counts, because a number taken mid-turn is a number
 * the client would have to correct - the after-paint change this whole contract
 * exists to remove. `complete: false` says the index dropped a row body inside
 * the run, so a count is a LOWER BOUND (the bar's `N+`).
 */
export type DesktopOpenFrameRun = {
	run_key: string;
	opening_user_id: string | null;
	closing_answer_id: string | null;
	settled: boolean;
	/** `complete` / `error` / `interrupted` / `open` / `null`: the rail's vocabulary. */
	outcome?: string | null;
	action_count?: number | null;
	failed_count?: number | null;
	worked_seconds?: number | null;
	started_ts?: number | null;
	ended_ts?: number | null;
	/** False: a count below is a lower bound, not the run's figure. */
	complete?: boolean;
	/**
	 * Tool rows in this run the renderer HIDES under `hide_cross_session` (a
	 * `send` call, a peer receipt), or null while the backend does not state the
	 * split.
	 *
	 * WHY THE SERVER OWES THIS SPLIT: `action_count` counts every tool row in the
	 * run, and a renderer with the setting on plans over `visibleRecords(records,
	 * true)`, which drops the cross-session rows before they reach it. Without the
	 * split, a bar that takes the fact states a count including rows it hides
	 * (measured on the reviewer's probe: `3 actions` where the visible span holds
	 * `2`). The subtrahend is the server's to state because only it counts rows the
	 * renderer never receives. A reader that has the setting on and no field here
	 * must NOT use the count - the fallback is the honest answer.
	 */
	cross_session_action_count?: number | null;
	/**
	 * The hidden rows' worked seconds, when the backend states them. A client
	 * keeps a fact's duration under `hide_cross_session` only when this is stated
	 * or `cross_session_action_count` is zero; otherwise the duration would include
	 * work the bar does not show.
	 */
	cross_session_worked_seconds?: number | null;
};
/**
 * One page of a SUBAGENT's transcript (`docs/run-sidebar.md` § 10.1).
 *
 * The parent's envelope plus one field, and the field is derived rather than
 * carried: the two ABSENCES are different facts and only the filesystem can tell
 * them apart. `pending` means the child's directory exists but
 * `transcript.jsonl` does not yet — the child has not reached its first append —
 * and it is re-probed; `gone` means the directory itself is missing, so the
 * absence is final. `ready` with an empty `entries` is a legal state of its own.
 *
 * A reader that conflated them would either say "gone" about a child that has
 * not written yet, or promise a transcript that will never appear.
 */
export type DesktopChildTranscriptPage = DesktopHistoryPage & {
	state: "ready" | "pending" | "gone";
};

/**
 * The ack a child message answers with (`docs/SUBAGENT_COMPOSER.md` § 3.3).
 *
 * `job_id` is the CANONICAL id after the call and it is load-bearing: a send
 * with `resume: true` relaunches a settled child under a NEW job id, and the
 * composer re-keys its page, draft and watch to it (`resumed_from` keeps the old
 * one as a back-reference). `outcome` names what the runtime did with the
 * message — `injected` into a running turn, `queued` on a child that has not
 * started, or `resumed`.
 */
export type DesktopChildInputAck = {
	detail?: string | null;
	job_id: string;
	outcome: "injected" | "queued" | "resumed";
	resumed_from?: string | null;
};

/**
 * One child's live readings for the reader's composer strip (§ 3.5).
 *
 * Read on demand rather than carried on every `JobState` row because the
 * effort rungs are per-model and the frame has a byte budget.
 *
 * `model` is the EFFECTIVE (serving) spec, fallback-aware: the model actually
 * answering the child, in the shape the parent's strip already reads
 * (`CanonicalModel`'s `provider`/`model_id`/`display_name`). `effort`,
 * `effort_choices` and `audio_capable` describe that effective spec too — the
 * strip names the level in force on the model that is answering. The runtime's
 * `label` remains the selector and `requested_label` the job's launch pin.
 *
 * `selected_model` is the child's SELECTED spec — what `/model` changes —
 * beside the effective one above. It is additive on the wire, so an older
 * backend omits it; for a settled child (no live child) it mirrors `model`.
 *
 * Every field is optional on the read side because the frame is wire data: a
 * missing or malformed field is "unknown", never a crash.
 */
export type DesktopChildStatus = {
	job_id?: string;
	status?: string;
	live?: boolean;
	paused?: boolean;
	resumable?: boolean;
	streaming?: boolean;
	queued_steers?: number;
	input_ready?: boolean;
	model?: {
		provider?: string | null;
		model_id?: string | null;
		label?: string | null;
		requested_label?: string | null;
		display_name?: string | null;
	} | null;
	/**
	 * The child's SELECTED spec (what `/model` changes), beside the effective
	 * `model` above. Absent on an older backend; mirrors `model` for a settled
	 * child.
	 */
	selected_model?: {
		provider?: string | null;
		model_id?: string | null;
		label?: string | null;
		display_name?: string | null;
	} | null;
	effort?: string | null;
	effort_choices?: string[] | null;
	audio_capable?: boolean;
	session_id?: string | null;
};
export type DesktopSnapshot = {
	frontend: CanonicalFrontendSync;
	history: DesktopHistoryPage;
	cold: boolean;
	/**
	 * WHICH cold (`no-runtime`, `owner-silent`, ...), and whether an
	 * authenticated dial is retained and still syncing. Both are additive on the
	 * backend (local-operator 93542f91, v0.56.6), so an older daemon sends
	 * neither and they are optional here. The renderer reads `cold_reason` for
	 * one thing only: its PRESENCE proves the frame came from a backend whose
	 * history page is the journal's tail (see `pageIsJournalTail` in
	 * `use-canonical-session`). No surface paints either token; the pane's
	 * existing states already say everything the user can act on.
	 */
	cold_reason?: string | null;
	attaching?: boolean;
};
type Receipt<T extends string, P> = {
	session_id: CanonicalSessionId;
	epoch: string;
	seq: number;
	type: T;
	payload: P;
};
export type DesktopSessionFrame =
	| Receipt<
			"open",
			{
				subscription_id: string;
				gap: boolean;
				watch_ttl_seconds: number;
				/**
				 * True when the subscriber opted into `delta_resume=1` with a valid
				 * `(epoch, after_seq)` cursor and the server satisfied the resume
				 * strictly from replay deltas without emitting a full `snapshot` frame.
				 * Additive: older backends omit this field and always send `snapshot`.
				 */
				delta_resumed?: boolean;
				/**
				 * Additive attach flag echoed on `open` when `delta_resumed` resumes a
				 * cold facade that is still binding to its live owner runtime.
				 */
				attaching?: boolean;
			}
	  >
	| Receipt<"snapshot", DesktopSnapshot>
	| Receipt<"attention", CompletionAttention>
	| Receipt<
			"frontend.update",
			{
				epoch: string;
				sequence: number;
				changes: Partial<CanonicalFrontendState>;
				/**
				 * THE COLD PAIR RIDES THIS FRAME TOO, and this renderer reads the boolean:
				 * the daemon merges the same three fields the snapshot carries onto every
				 * update it publishes, because the frame that tells a retained-dial cold
				 * viewer its owner came back is exactly this one - a rollover update with
				 * full changes and `cold: false` (see `_frontend` in `desktop_sessions.py`,
				 * and the daemon test `test_a_rollover_reaches_the_stream_after_a_late_sync`,
				 * which asserts `payload["cold"] is False` on it). The renderer reads it to
				 * re-arm the `/history` read on the warm transition (QA round 1, Q1).
				 * Optional because the field is ADDITIVE: a daemon that predates the cold
				 * contract publishes updates without it, and a reader that never sees the
				 * flip re-reads through `/history` as it always did.
				 */
				cold?: boolean;
				/**
				 * Additive sibling of `cold` from `_frontend`: true while a cold facade
				 * is still binding to its live owner runtime, false once attach settles
				 * (whether live or giving up cold).
				 */
				attaching?: boolean;
				/**
				 * The bridge could not deliver this frame's real delta, and sent a passive
				 * notice instead.
				 *
				 * WHY A FLAG RATHER THAN A NEW FRAME TYPE. The backend replaces any frame
				 * larger than its 1 MiB socket cap with this notice, and the cap is a
				 * transport fact about THIS frame rather than a new kind of state: an
				 * older renderer that ignores the field still folds `changes` exactly as
				 * before, so the frame stays additive and replay-compatible. A renderer
				 * that reads it must say the view may be stale instead of silently
				 * freezing - which is the measured defect this field is for (a long-lived
				 * session stopped updating with only a quiet trace line to show for it).
				 *
				 * ABSENT MEANS HEALTHY: only `true` is a notice, and a daemon that
				 * predates the field never sets it.
				 */
				degraded?: boolean;
				/**
				 * The bridge has STOPPED publishing this session's deltas, and a complete
				 * snapshot is the only thing that will resume them.
				 *
				 * Distinct from `degraded` because the reader's action differs: a degraded
				 * frame is one lost delta the next complete frame may repair, while a
				 * paused stream stays paused until the client asks for history again. Both
				 * raise the same banner - the honest claim is identical ("this may be
				 * stale"); the difference is whether waiting can fix it.
				 */
				paused?: boolean;
				/**
				 * The live roster's DELTA form, replacing `changes.jobs` on a tick.
				 *
				 * WHY THE ROSTER IS NOT IN `changes` ANY MORE. It is the largest bounded
				 * part of the frontend payload and the backend writes it on every tick;
				 * re-sending the whole list both costs the socket cap and is the frame
				 * class that used to be replaced by a passive notice. `changes.jobs`
				 * remains the full list on a snapshot, and when an update carries BOTH
				 * the full list wins (a producer that sends everything knows more than a
				 * delta does). Additive: a daemon that predates the field keeps sending
				 * `changes.jobs` and an older renderer ignores this one.
				 */
				job_deltas?: {
					upserted?: Array<Record<string, unknown>>;
					removed?: string[];
					order?: string[];
					roster_size?: number;
				};
				job_trajectory_appends: Record<string, never>;
				job_trajectory_replacements: never[];
			}
	  >
	/**
	 * The desktop-only REPLACEMENT of the painted projection (remediation contract
	 * § C), published synchronously by the bridge when an ACCEPTED move installs
	 * local facade state.
	 *
	 * Deliberately not an `event` (a typed canonical AgentEvent the transcript
	 * reducer paints) and deliberately not a `frontend.update`. A move changes the
	 * facade's cwd WITHOUT touching the owner's clock, so a delta would carry the
	 * owner's UNCHANGED epoch and sequence - and the shipped reducer rejects a
	 * same-sequence update as stale, which is the measured defect this frame exists
	 * to fix: a mounted viewer stayed on the old directory while the receipt said
	 * the move had landed (backend review R4).
	 *
	 * It is ordered by the BRIDGE's own outer `seq` instead, and it carries no
	 * `history` field: its job is replacing the frontend PAINT projection, not
	 * resetting the conversation, so it neither creates a history gap nor
	 * invalidates a history cursor. The `frontend` field is the whole bounded
	 * `FrontendSync` (not just its `snapshot`) so the consumer also gets the owner's
	 * true epoch and sequence, and it keeps the same shape as the bootstrap
	 * snapshot's field.
	 *
	 * Additive and replay-exempt for the same reason `notification` is: an older
	 * renderer negotiates no `frontend_replace` (see `acceptFrontendReplace`), the
	 * backend refuses to move while such a viewer is mounted, and a frame that
	 * somehow arrived anyway falls through every branch of an older frame loop and
	 * paints nothing.
	 */
	| Receipt<
			"frontend.replace",
			{
				frontend: CanonicalFrontendSync;
				cold: boolean;
				/** Additive attach flag matching `DesktopSnapshot.attaching`. */
				attaching?: boolean;
			}
	  >
	/**
	 * An `event` frame is normally a typed canonical AgentEvent the transcript
	 * reducer paints. ONE shape is not: a bridge notice carrying
	 * `action: "reload"`, which tells the viewer its delta stream could not be
	 * delivered and the conversation should be re-read from history. It is read
	 * by the same banner as the paused `frontend.update` flags (see
	 * `use-canonical-session.ts`), never by `applyEvent`.
	 */
	| Receipt<"event", { type: string; action?: string; [key: string]: unknown }>
	// Additive and replay-exempt: an older renderer falls through every branch
	// of the frame loop, advances its receipt cursor on `seq`, and paints
	// nothing. Deliberately NOT an `event`, which is a typed canonical
	// AgentEvent the transcript reducer paints, nor a `frontend.update`, which
	// is a field delta of persistent state — a notification is a one-shot edge.
	| Receipt<"notification", DesktopNotification>
	/**
	 * One live chunk of an off-record aside's answer (`/btw`).
	 *
	 * LIVE-ONLY AND REPLAY-EXEMPT, for the same shape of reason `notification` is:
	 * the backend publishes it with replay disabled, so a late subscriber never
	 * receives an earlier delta and there is nothing to gap on. An older renderer
	 * falls through every branch of its frame loop, advances its receipt cursor on
	 * `seq`, and paints nothing — and because the text is not durable, nothing is
	 * lost by that beyond a partial answer its own POST settles anyway.
	 *
	 * DELIBERATELY NOT AN `event` (a typed canonical AgentEvent the transcript
	 * reducer paints): an aside is off the record by construction, so a frame that
	 * could reach that reducer would be the one way the promise "nothing here joins
	 * the conversation" could be broken by accident. Nor is it a `frontend.update`,
	 * which is a field delta of persistent state — this is a chunk of a stream the
	 * renderer reads into its own store, keyed by `aside_id`.
	 *
	 * `aside_id` IS THE CLIENT-GENERATED `request_id` of the POST that asked the
	 * question (the route answers `aside_id: body.request_id`), which is what lets
	 * the panel subscribe BEFORE its own request resolves and still catch the first
	 * chunk. `delta` is a chunk, never the whole answer: the POST's returned text is
	 * what settles the exchange, so a chunk this renderer never saw costs it nothing
	 * (see `AsideStream`).
	 */
	| Receipt<"aside_delta", { aside_id: string; delta: string }>
	| Receipt<"admission.accepted", { request_id: string }>
	| Receipt<
			"admission.failed",
			{ request_id: string; code?: string; detail?: string }
	  >
	| { session_id: CanonicalSessionId; type: "heartbeat" | "gap" };

/** The `team_bridge_authorize` frame's payload, as the daemon publishes it
 * (local-operator #4099). The renderer parses it at the feed boundary
 * (`parseAuthorizeFrame`) rather than trusting this shape. */
export type TeamBridgeAuthorizeFramePayload = {
	authorize_id: string;
	client_ref: string | null;
	state: "prompting" | "signed" | "dismissed" | "refused";
	items: Array<{
		message_id: string;
		word: "approve" | "deny";
		sender: string | null;
		excerpt: string | null;
	}>;
};

/**
 * The machine-wide feed's frame family (`GET /v1/desktop/events`).
 *
 * It is a SECOND envelope rather than a reuse of `DesktopSessionFrame`, because
 * the two streams answer different questions and the differences are the ones a
 * careless alias would hide:
 *
 * - A feed frame is not scoped to one session. `session_id` is present only on
 *   the types that concern one conversation (`attention`, `notification`), and
 *   absent on `catalogue`, `authoring`, `heartbeat` and `gap` — so the session
 *   frame's `Receipt` (which requires it) cannot describe them.
 * - `open` carries no `gap` flag: there is no replay to gap on. A feed
 *   subscription takes a BASELINE and announces nothing that predates it,
 *   because the notification edge's whole value is timeliness. The feed's
 *   `gap` is therefore an overflow signal on a live connection, not a hole in
 *   a replay.
 * - `attention.payload` is the same `CompletionAttention` the session stream
 *   carries, and `notification.payload` is the SAME payload the bridge composes
 *   — verbatim, including `dedupe_key`. That is what lets main's notifier
 *   observe either source with one code path and one local dedupe map, so a
 *   completion that reaches the app twice produces one banner.
 *
 * `seq` is a receipt cursor exactly as the session stream's is: monotonic per
 * connection, and only meaningful for dedupe — never for deciding what is
 * newer paint state.
 */
/**
 * The body-less public projection of one durable answer intent, as the
 * `answer_intent` feed frame and `GET /v1/desktop/answer-intents` carry it
 * (the server's `utils/answer_intents.public_intent`: never the answer body --
 * it may hold secret values or image bytes). Only the fields the renderer
 * reads are required; the rest ride when the server sends them.
 */
export type AnswerIntentFramePayload = {
	id: string;
	seq: number;
	kind: string;
	state: string;
	/** The non-secret correlators the client joins a frame on (request_id / ask_id / request_ids / epoch). */
	target?: {
		request_id?: string;
		ask_id?: string;
		request_ids?: string[];
		epoch?: string;
	};
	attempts?: number;
	created_at?: string;
	updated_at?: string;
	error?: unknown;
	result?: unknown;
};

export type DesktopFeedFrame =
	| {
			epoch: string;
			seq: number;
			type: "open";
			payload: {
				subscription_id: string;
				/** The backend's own beat cadence, which sizes the silence watchdog. */
				heartbeat_seconds: number;
				/** Presence lease the heartbeat must beat inside. */
				lease_seconds: number;
				watch_ttl_seconds: number;
				catalogue_revision: number;
				/**
				 * The authoring catalogue's revision when this subscription took its
				 * baseline.
				 *
				 * A sibling of `catalogue_revision` rather than part of it: the two lists
				 * are published by different writers on different clocks, and a reader
				 * seeded from one of them must not be seeded from the other. Additive and
				 * required-on-this-version, exactly as `catalogue_revision` is - a backend
				 * that predates the `authoring` frame does not publish the frame either.
				 */
				authoring_revision: number;
				/** Existing receipt baseline; no delivery or content history. */
				attention?: Record<string, CompletionAttention>;
				/** Same derived status baseline used by session_status deltas.
				 * Absent on older cores: unknown status is never an unread mark. */
				attention_status?: Record<string, { code: string; revision: number }>;
				approvals_pending?: boolean | null;
				/**
				 * The one live phone-pairing approval id from the same read
				 * (`features.phone_pairing`), so a window that connects mid-request can
				 * raise the pairing card without waiting for a change frame. Null when
				 * none is live or the read failed; absent on older cores.
				 */
				approvals_pair_request?: string | null;
				/**
				 * The oldest open MESH pairing card's id (`inviter:<id>` / `joiner:<id>`,
				 * `features.mesh_pairing`), so the rail badge lights for a pairing on the
				 * first frame. Null when none is open; absent on older cores.
				 */
				approvals_pairing_id?: string | null;
				/** Null means the inbox store was unreadable, not verified empty. */
				notifications?: {
					revision: number;
					unread_count: number;
					/** Badge-silent `priority="low"` unread count; absent on older cores. */
					low_unread_count?: number;
					waiting_count: number;
					waiting_unread_count: number;
				} | null;
			};
	  }
	| {
			epoch: string;
			seq: number;
			type: "attention";
			session_id: CanonicalSessionId;
			payload: CompletionAttention;
	  }
	| {
			epoch: string;
			seq: number;
			type: "notification";
			session_id: CanonicalSessionId;
			payload: DesktopNotification;
	  }
	/**
	 * The backend's DERIVED status for one session, as it changes.
	 *
	 * The sidebar's row status is a backend-derived value with a precedence that
	 * lives in exactly one place over there, and the list was the only thing that
	 * could deliver it — so an answered gate or a completed turn could sit unseen
	 * for up to the safety poll. This frame is that same value pushed on the
	 * event, and `payload` deliberately carries the derived pair rather than its
	 * inputs (`live_state`, `unseen`, ...): the contract's own rule is that the
	 * backend owns status precedence and clients must not infer it, so shipping
	 * inputs would invite a second derivation in TypeScript while shipping the
	 * pair makes this a second CALLER of the one implementation.
	 *
	 * `revision` is monotone per session WITHIN the emitting `epoch`, which is
	 * what `status_revision`/`status_epoch` on a catalogue row are compared
	 * against; an epoch the client has not seen before resets those guards,
	 * because the counters they hold belonged to a process that is gone.
	 *
	 * A frame is a LEVEL, not a notification: it is idempotent, it never enters
	 * `DesktopNotifier` (main routes only `notification` frames there), and an
	 * older renderer ignores the type outright.
	 */
	| {
			epoch: string;
			seq: number;
			type: "session_status";
			session_id: CanonicalSessionId;
			/**
			 * The counts ride the frame beside the code (core: they are in the
			 * dedupe key, and a 1->0 transition is ONE frame), so the store can
			 * write code and counts in one update and a row never leaves Running
			 * a frame before its counts say the work ended. All optional: an
			 * older backend sends only the derived pair.
			 */
			payload: {
				code: string;
				label: string;
				revision: number;
			} & SessionStatusFrameCounts;
	  }
	| {
			epoch: string;
			seq: number;
			type: "catalogue";
			payload: { revision: number };
	  }
	/**
	 * The AUTHORING catalogue changed: a reusable profile or team was created,
	 * edited or deleted.
	 *
	 * Its own frame rather than a second meaning on `catalogue`, because the two
	 * carry different subjects and share nothing but the envelope. `catalogue` is
	 * the SESSIONS list, and the frame replaces the 5 s `sessions.list` poll that
	 * list runs. The authoring lists (`profiles.list`/`teams.list`) have NO poll to
	 * replace: `staleTime: 10_000` is a freshness window refetched on mount and on
	 * window focus, not a cadence. So this frame is the ONLY event-driven refresh
	 * those two lists will ever have, and without it a team an AGENT created on the
	 * backend - no click in this window, nothing to invalidate a cache - stays
	 * invisible until the operator switches tab or reloads, which is the reported
	 * defect. An agent authoring a profile is precisely the case the renderer
	 * cannot observe for itself.
	 *
	 * A LEVEL, not a notification, like `session_status`: it is idempotent, it
	 * carries a revision and no content (the renderer's consumers invalidate their
	 * own keys; a list the renderer does not hold is not dragged onto the wire),
	 * and it never enters `DesktopNotifier` - main routes only `notification`
	 * frames there. A duplicate delivery of the same revision is a no-op at the
	 * consumer, because what is compared is the revision rather than the arrival.
	 */
	| {
			epoch: string;
			seq: number;
			type: "authoring";
			payload: { revision: number };
	  }
	/**
	 * ONE SESSION's code request ledger moved: its index or fetch cache was
	 * rewritten.
	 *
	 * A LEVEL, not a notification, like `catalogue` and `authoring`: it carries a
	 * revision and no rows (a list the renderer does not hold is not dragged onto
	 * the wire), it is idempotent, and a duplicate delivery of the same revision is
	 * a no-op at the consumer. Unlike those two it NAMES its session, because the
	 * ledger is per conversation - the reader is the code-review pane or chip for
	 * exactly that session, and a frame without the id could not say whose list to
	 * re-read.
	 *
	 * AN OLDER RENDERER FALLS THROUGH EVERY BRANCH of its frame loop and paints
	 * nothing; the backend's own probe interval bounds how often one can arrive
	 * (the catalogue probe's 1 s cadence, not the 100 ms tick).
	 */
	| {
			epoch: string;
			seq: number;
			type: "code_requests";
			session_id: CanonicalSessionId;
			payload: { revision: number };
	  }
	/** Device-local requested approvals, expiry-folded by their existing store. */
	| {
			epoch: string;
			seq: number;
			type: "approvals";
			/**
			 * `pair_request`: the live `pair_phone` approval id, or null
			 * (`features.phone_pairing`). Published when EITHER level changes, so a
			 * pairing withdrawn or decided elsewhere arrives as a frame. Absent on
			 * older cores, which never file a pairing card.
			 */
			payload: {
				pending: boolean;
				pair_request?: string | null;
				/**
				 * The oldest open mesh pairing card's id, or null
				 * (`features.mesh_pairing`); core ORs open cards into `pending` too.
				 * Absent on older cores.
				 */
				pairing_id?: string | null;
			};
	  }
	/**
	 * THE NOTIFICATIONS REEL MOVED (notifications contract § 5.3): an item was
	 * raised, updated, read or dismissed, or an open ask appeared or settled.
	 *
	 * A LEVEL, not a notification, like `catalogue`: invalidation only, carrying
	 * the store's high-water mark as its revision plus the two counts the
	 * sidebar badge reads, so a renderer can repaint the badge before its
	 * refetch lands. Machine-wide (no `session_id`), at most once per backend
	 * tick. Sent only by a backend advertising `features.notifications`; an
	 * older renderer falls through every branch of its frame loop.
	 */
	| {
			epoch: string;
			seq: number;
			type: "notifications";
			payload: {
				revision: number;
				unread_count: number;
				/** Badge-silent `priority="low"` unread count; absent on older cores. */
				low_unread_count?: number;
				waiting_count: number;
				waiting_unread_count: number;
			};
	  }
	| {
			epoch: string;
			seq: number;
			type: "config";
			/*
			 * A `config.yml` change, projected for clients that mirror it (core PR
			 * #2213; DESKTOP_API's "polling cadence"). No `session_id`: the change is
			 * machine-wide, like `catalogue`.
			 *
			 * `changed_keys` names registry keys (sorted; they flatten to their dotted
			 * spellings), and `language` is the RESOLVED tag - exactly what
			 * `GET /v1/capabilities` answers, `auto` never - present on EVERY config
			 * frame, not only language moves. A consumer watching the language filters
			 * on `changed_keys.includes("language")`.
			 */
			payload: { changed_keys: string[]; language: string };
	  }
	/**
	 * The machine-wide voice slot moved (`docs/design/session-voice.md`, V3): a LEVEL
	 * like `catalogue`, published on every slot change, carrying the whole new value
	 * rather than a revision because the value is tiny and every window needs it to
	 * draw the toggle and the sidebar marker. No `session_id`: the slot is not one
	 * conversation's fact, it is which conversation holds it.
	 */
	| {
			epoch: string;
			seq: number;
			type: "voice";
			payload: {
				active: { session_id: string; enabled_at: number } | null;
			};
	  }
	| {
			epoch: string;
			seq: number;
			type: "agent.avatar.changed";
			/*
			 * A local agent's profile picture was written or cleared (agent profile
			 * pictures contract, frozen 2026-10-30). Published AFTER core commits the
			 * file and `agent.yml`, so a read on this frame sees the new state.
			 * `sha256: null` is a removal. Machine-wide like `catalogue`: no session.
			 *
			 * A write from the CLI happens in another process and publishes nothing
			 * here, so this frame is a fast path, not the authority: the agents and
			 * sessions reads that carry `avatar.sha256` are.
			 */
			payload: { agent_id: string; sha256: string | null };
	  }
	| { epoch: string; seq: number; type: "heartbeat"; payload: { ts: number } }
	/**
	 * A Team Bridge batch Touch ID prompt moved (local-operator #4099, security
	 * S-6). Machine-wide and live-only: the OS sheet cannot say what it is for and
	 * any local bearer holder can ask the daemon to raise it, so the daemon
	 * publishes what each prompt would sign - whoever started it - and the
	 * desktop shows it. `sender`/`excerpt` are resolved by the daemon from the
	 * local ask card, `null` for an item with no local ask; never a body.
	 */
	| {
			epoch: string;
			seq: number;
			type: "team_bridge_authorize";
			payload: TeamBridgeAuthorizeFramePayload;
	  }
	/**
	 * Live Team Bridge Crossing refresh hints (RFC §5.3, local-operator PR #5377):
	 * canonical daemon envelope (`type: "team_bridge_crossing"`) carrying an
	 * `events` list of Crossing event kinds and a monotonic `revision`, plus
	 * backwards-compatible flat event types (`crossing_request_changed` /
	 * `crossing_approval_changed`). Hints only — consumers invalidate unread,
	 * Approvals, and channel queries rather than trusting payload bodies.
	 */
	| {
			epoch: string;
			seq: number;
			type: "team_bridge_crossing";
			payload?: {
				events?: readonly string[];
				revision?: number;
			};
	  }
	| {
			epoch: string;
			seq: number;
			type: "crossing_request_changed" | "crossing_approval_changed";
			payload?: {
				request_id?: string;
				approval_id?: string;
				conversation_id?: string;
				tenant_id?: string;
				kind?: string;
			};
	  }
	/**
	 * ONE SESSION's settings-intent slot moved (`features.settings_intents`).
	 *
	 * Live-only, like `notification`: `GET /v1/desktop/settings-intents` is the
	 * baseline, re-read on every feed reconnect, so a frame missed during an
	 * outage costs nothing. `intent: null` means the slot was pruned. Applied by
	 * `settings-intents.ts`'s generation guard, so a frame that arrives once per
	 * mounted feed hook (several per window) is idempotent. An older renderer
	 * ignores the type outright.
	 */
	| {
			epoch: string;
			seq: number;
			type: "settings_intent";
			session_id: CanonicalSessionId;
			payload: { kind: SettingsIntentKind; intent: SettingsIntent | null };
	  }
	/**
	 * ONE SESSION's durable answer intent reached a terminal state.
	 *
	 * Live-only, like `settings_intent`: published by the server's background
	 * answer applier when an intent accepted with 202 is APPLIED or terminally
	 * FAILED (`{intent: {id, seq, kind, target, state, ...}}`, never the answer
	 * body). Its missed-frame baseline is `GET /v1/desktop/answer-intents`. The
	 * renderer reads it only to confirm the pick/answer timing receipt (the
	 * intent's `applied` state is the honest "confirmed" moment and its `id` is
	 * the receipt's join id); an older renderer ignores the type outright.
	 */
	| {
			epoch: string;
			seq: number;
			type: "answer_intent";
			session_id: CanonicalSessionId;
			payload: { intent: AnswerIntentFramePayload };
	  }
	| {
			epoch: string;
			seq: number;
			type: "gap";
			payload: { reason: string; subscription_id: string };
	  }
	/**
	 * The profile-proposal store changed in ANY process (proposal doorbell on
	 * `GET /v1/desktop/events`).
	 *
	 * A LEVEL, not a notification, like `catalogue` and `authoring`: machine-wide
	 * (no required `session_id`), invalidation only. Main already forwards every
	 * non-heartbeat, non-notification feed frame verbatim on `desktop-feed-frame`;
	 * renderers invalidate their proposal list/badge queries on it and ignore it
	 * in `DesktopNotifier`.
	 */
	| {
			epoch: string;
			seq: number;
			type: "profile_proposals";
			session_id?: string | null;
			payload?: { changed?: boolean };
	  };

/** The outer bridge cursor a desktop frame carries, as the client records it. */
export type DesktopStreamCursor = { epoch: string; seq: number };

/**
 * Whether a frame is newer than the receipt high-water mark already accepted
 * for this session view.
 *
 * The bridge assigns `seq` on ONE monotonically increasing receipt clock and
 * puts replay BEFORE the authoritative snapshot. A late frame at or behind the
 * mark is therefore already represented by the state the viewer accepted (or is
 * an out-of-order delivery); it must not become a second, older paint commit.
 * This is deliberately a RECEIPT check, not an owner `frontend.sequence` check:
 * the two clocks are independent, and comparing them would reject valid paint.
 *
 * `open` is the boundary exception: a new subscription may use a new epoch and
 * restart the sequence. The caller resets its high-water mark at that boundary;
 * no comparison is meaningful across epochs. Same-epoch frames, including a
 * replayed `history_delta(reset: true)`, are strict-greater-only.
 */
export function isNewerDesktopFrame(
	prior: DesktopStreamCursor | null | undefined,
	frame: DesktopStreamCursor,
	options: {
		/**
		 * Accept a frame at the SAME receipt position. Only an authoritative frame
		 * may ask for this, and the snapshot is the one that does.
		 *
		 * WHY IT IS NEEDED RATHER THAN TIDY. The bridge builds `open` from
		 * `cutoff = bridge.sequence` and then replays every retained frame with
		 * `after_seq < seq <= cutoff`, followed by the snapshot whose own `seq` is
		 * the sequence read while it was built — so a replay can END on `cutoff`
		 * and the snapshot then carries the very same number (`docs/DESKTOP_API.md`,
		 * "the snapshot's `seq` is the watermark"). Under a strict `>` the snapshot
		 * would be refused exactly when the replay had already reached the
		 * watermark, and the pane would sit on the replay's rows with no
		 * authoritative state - the "stuck at connecting" failure. Equal is not
		 * older: the snapshot IS the state at that position.
		 */
		allowEqual?: boolean;
	} = {},
): boolean {
	if (!prior) return true;
	if (prior.epoch !== frame.epoch) return true;
	return (
		frame.seq > prior.seq ||
		(options.allowEqual === true && frame.seq === prior.seq)
	);
}

/**
 * Whether a live `frontend.replace` may be applied over the painted projection.
 *
 * Four questions, and every one of them is a way a replacement must NOT land.
 * Exported as a pure predicate rather than left inline in `use-canonical-session`
 * because a predicate that exists only inside a React effect is a predicate no
 * test can falsify, and this one is the whole acceptance rule of a contract seam
 * (remediation contract § C, "Consumer").
 *
 *  - **Identity, on both halves of the wire.** The receipt names the session and
 *    so does the `FrontendSync.snapshot` inside it. A replacement is a full
 *    projection, so a payload belonging to another session would replace this
 *    session's entire paint - the one mutation a mismatched frame must never make.
 *  - **The cursor BEFORE this frame.** `priorCursor` is the outer bridge cursor
 *    as it stood before the generic receipt branch advanced it. Comparing against
 *    the value this very frame just wrote would reject every replacement, which is
 *    why the caller reads it first; comparing it is what makes the frame ordered
 *    against the deltas around it, since both ride one monotonically increasing
 *    bridge cursor.
 *  - **The outer epoch matches the active stream.** An epoch the current
 *    subscription never served is a frame from a stream that has been replaced,
 *    and its sequence says nothing about what this viewer has seen.
 *  - **Strictly newer.** Equal or lower is a duplicate or an out-of-order
 *    replay, and applying one would roll the paint back to an older projection.
 *
 * A replacement that arrives during the pre-snapshot replay needs no rule here:
 * the call site only consults this predicate once the bootstrap snapshot has been
 * applied, so a replayed frame stays subordinate to that snapshot, exactly as
 * every other replayed frame does.
 */
export function acceptFrontendReplace(
	priorCursor: DesktopStreamCursor | null | undefined,
	sessionId: string,
	frame: Extract<DesktopSessionFrame, { type: "frontend.replace" }>,
): boolean {
	if (frame.session_id !== sessionId) return false;
	if (frame.payload.frontend.snapshot.session_id !== sessionId) return false;
	if (!priorCursor) return false;
	return priorCursor.epoch === frame.epoch && frame.seq > priorCursor.seq;
}

export type DesktopAdmission = {
	status: "admitted";
	command_id: string;
	duplicate: boolean;
	detail: string;
	replayed?: boolean;
};
export type DesktopCommandReceipt = {
	command: string;
	result:
		| import("./desktop-control-contract").NativeDesktopAction
		| {
				kind: string;
				text: string;
				style: string;
				data: Record<string, unknown>;
				// Unlike direct messages, action receipts can outlive their bounded
				// admission wait or carry an explicit admission failure.
				admission?:
					| (Omit<DesktopAdmission, "command_id" | "status"> & {
							status: "admitted" | "pending" | "failed";
					  })
					| null;
		  };
	replayed?: boolean;
};

/**
 * What a working-directory change did, and where it left the session.
 *
 * Mirrors the backend's `MoveReceipt` (`POST
 * /v1/desktop/sessions/{id}/working-directory`). Both `cwd` and `label` are
 * carried because they are different facts: `cwd` is the VALUE to compare
 * against what the canonical `frontend` stream later reports (the chip holds
 * its optimistic value until the two agree - see `useSessionMove`), and `label`
 * is the backend's own home-aware spelling of it, printed rather than
 * reformatted here because only the process that owns the session knows how to
 * spell `~`. A client-side `~/` would print the CLIENT's home for a remote
 * backend, which is a different directory with the same name.
 *
 * `outcome` is the viewer's own vocabulary plus one route-level value:
 * `cold` and `rebound` are `set_working_directory`'s (`cold` = the field moved
 * and nothing was running, `rebound` = the runtime was retired and a successor
 * is owed), and `unchanged` is the already-there no-op.
 *
 * `will_wait` is a pre-call HINT (the TUI's own `move_will_wait`, sampled before
 * the move) and deliberately NOT load-bearing here: a caller learns it after
 * the move has already happened, so it cannot narrate anything with it. It is on
 * the wire so a receipt reader can tell "the session restarted" from "the field
 * moved under an engage that then failed".
 */
export type DesktopMoveReceipt = {
	cwd: string;
	label: string;
	outcome: "cold" | "rebound" | "unchanged";
	will_wait: boolean;
};

/**
 * What an interrupt did, and what it left behind.
 *
 * Mirrors the backend's `InterruptReceipt` (`POST
 * /v1/desktop/sessions/{id}/interrupt`). The route exists because the composer's
 * Stop control used to post `{command: "stop"}` to `sessions.command`, which is
 * a catalogue entry answered with a presentation form - HTTP 200, a
 * `native_action` asking the client to open the session-stop picker, and a turn
 * still streaming.
 *
 * Three facts are deliberately separate rather than folded into one sentence:
 *
 * - `status` is the route's own vocabulary and `"idle"` is a SUCCESS, not a
 *   failure. An interrupt on a session with no turn running - or on a COLD
 *   session, which is never engaged to answer this - changed nothing and says
 *   so. The UI renders nothing for it: telling a user their own press worked is
 *   the notification the transcript's `interrupted` exclusion already refuses.
 * - `children_running` and `background_jobs` are read by the runtime from its
 *   published roster AFTER the interrupt, so the client words its own notice
 *   from NUMBERS rather than by parsing `receipt`, which is prose the runtime
 *   owns and may rephrase. `children_running` counts subagents and team members
 *   the abort did NOT settle - the roster's remainder, read after the interrupt,
 *   which is what `_running_work_counts` filters for and what makes a non-zero
 *   count the thing worth telling the user about; `background_jobs` counts the
 *   session's detached
 *   `bash` jobs, which an interrupt deliberately does NOT touch (they are not
 *   this turn's work) and which therefore need the user to be told.
 * - `receipt` is the runtime's own sentence, carried verbatim and available for
 *   the cases the counts cannot express - it names, for instance, a child that
 *   refused to die. Nothing in the UI requires it to be phrased any particular
 *   way.
 */
export type DesktopInterruptReceipt = {
	status: "interrupted" | "idle";
	receipt: string;
	children_running: number;
	background_jobs: number;
	replayed: boolean;
};

/**
 * The background-work counts a `session_status` frame carries beside its code
 * (same names and meaning as the catalogue row's fields). `null` is "this
 * build does not report", never zero.
 */
export type SessionStatusFrameCounts = {
	subagents_running?: number | null;
	subagents_queued?: number | null;
	jobs_running?: number | null;
	waiting_on?: number | null;
	background_work?: boolean;
};
