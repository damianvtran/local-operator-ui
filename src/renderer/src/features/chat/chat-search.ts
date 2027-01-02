import type { CanonicalSessionRow } from "@shared/store/canonical-sessions-store";
import { SESSION_SEARCH_MAX_CHARS } from "../../../../shared/desktop-contract";
import type { SessionSearchHit } from "../../../../shared/desktop-session-contract";
/**
 * What a chat-search result does to the sidebar's list: who is admitted, in
 * what order, and why.
 *
 * The search itself is the backend's (`sessions.search`), deliberately: it is
 * the same mechanic the CLI's `/resume` picker and the phone run, over an index
 * of the conversations' own text, and a renderer that re-implemented "what
 * matches" could only match on what it happens to hold — which is exactly the
 * sidebar's old behaviour: a title filter that could not find a conversation by
 * anything SAID in it.
 *
 * So this module is the JOIN, and nothing else: it decides which of the rows on
 * screen survive a query, where the ones the backend found belong in a list
 * grouped by agent and team, and which need a marker saying the CONVERSATION is
 * why they surfaced. Pure and synchronous, so it is cheap to run on every paint
 * and can be tested without a browser.
 */
import { cloudSessionTimes, isCloudSessionRow } from "../../shared/cloud-types";

/**
 * Relevance tiers, mirroring `local_operator.session.session_search`'s
 * `RANK_*` constants. Duplicated as numbers on purpose rather than fetched:
 * they are a wire contract between two languages, and a test asserts the
 * ordering this file relies on instead of trusting the copy.
 */
export const SESSION_RANK_NAME = 0;
export const SESSION_RANK_ID = 1;
export const SESSION_RANK_BODY = 2;
export const SESSION_RANK_SOFT = 3;

/**
 * The tier a row matched in when the MATCH IS LOCAL: its title, or the agent or
 * team it is bound to.
 *
 * Tier 0 — the same tier as a name hit — because it is the same kind of signal.
 * An agent or team name is a sentence the user wrote and a label already on
 * screen, and the sidebar has always searched it ("Search chats and agents"):
 * typing `architect` is how a user finds that agent's chats, and demoting it
 * below a body match would bury the rows the query names in favour of rows that
 * merely mention it.
 */
export const SESSION_RANK_LABEL = SESSION_RANK_NAME;

export type ChatSearchOutcome = {
	/** Rows admitted by the query, best first; every row unchanged when it is empty. */
	rows: CanonicalSessionRow[];
	/** Best local/wire tier per admitted id. Empty for browse, which has no query. */
	ranks: Map<string, number>;
	/**
	 * Ids on screen because the CONVERSATION matched rather than the visible
	 * name or label. Drives the row marker — without it a highlighted row with
	 * nothing in common with the query reads as a bug in the filter.
	 */
	conversationMatches: Set<string>;
	/**
	 * Ids that came from the backend's answer with no row of their own — a hit
	 * outside this client's catalogue page, rendered from the wire. They carry no
	 * status, so a surface that describes them has to say what it knows rather
	 * than fall back to a resting state it never observed.
	 */
	synthesized: Set<string>;
};

/**
 * A row's own searchable text, the same fields the pre-search filter used,
 * plus the team's readable name when the caller can resolve one (round 1,
 * R1-3c): a row DRAWN as `· Release Engineering` has to be findable by the
 * words now on screen, not only by the slug the row no longer shows.
 */
function labelHaystack(
	row: CanonicalSessionRow,
	teamLabelFor?: (slug: string) => string,
): string {
	const team = row.binding?.team ?? "";
	return `${row.title ?? ""} ${row.binding?.agent ?? ""} ${team} ${
		team && teamLabelFor ? teamLabelFor(team) : ""
	}`.toLocaleLowerCase();
}

/**
 * Prepare once per query, not per row. Keep literal labels (including agents
 * and teams), but also admit whole title words in any order and a regular
 * plural like `icons` for `Icon settings` before the conversation scan lands.
 * No loose letters, dropping punctuation, or stemming arbitrary prefixes:
 * `icons` must not find `silicon` or `iconography`. Typos and topic inference
 * belong to the backend, which can actually see the conversation.
 */
const TITLE_WORDS = /[\p{L}\p{N}]+/gu;
const PLAIN_WORDS = /^[\p{L}\p{N}]+(?:\s+[\p{L}\p{N}]+)*$/u;
// A local guess outranks real conversation hits. Require a word-like stem
// (at least four letters with a vowel), not `ios` → `io`, `news` → `new` or
// `https` → `http`. Leave ambiguous endings like class/status/analysis intact.
const REGULAR_PLURAL = /^(?=.*[aeiou])(?!.*(?:ss|us|is)$)([a-z]{4,})s$/;
const titleRoot = (word: string) => REGULAR_PLURAL.exec(word)?.[1] ?? word;

function labelMatcher(query: string, teamLabelFor?: (slug: string) => string) {
	const needle = query.trim().toLocaleLowerCase();
	const words = PLAIN_WORDS.test(needle)
		? (needle.match(TITLE_WORDS) ?? [])
		: [];
	const roots = words.map(titleRoot);
	const checkWords = words.length > 1 || roots[0] !== words[0];
	return (row: CanonicalSessionRow) => {
		if (!needle) return false;
		if (labelHaystack(row, teamLabelFor).includes(needle)) return true;
		if (!checkWords || !row.title) return false;
		const title = row.title
			.toLocaleLowerCase()
			.match(TITLE_WORDS)
			?.map(titleRoot);
		return Boolean(title && roots.every((root) => title.includes(root)));
	};
}

export function matchesLabel(
	row: CanonicalSessionRow,
	query: string,
	teamLabelFor?: (slug: string) => string,
): boolean {
	return labelMatcher(query, teamLabelFor)(row);
}

/**
 * What this search knows about archiving, as two inputs to the join.
 *
 * Two rather than one because they answer different questions. `include` is the
 * user's control in the search block (`Include archived`) and says whether an
 * archived conversation may be drawn at all; `facts` is what THIS CLIENT knows
 * about ids whose state an answer in hand may predate - a press made a moment ago
 * writes the backend and then reads back an answer requested before it, so the
 * hit's own `archived` can be the value the user just changed.
 *
 * The facts are a plain map rather than the store's stamped records because this
 * module is pure: ordering a fact against an answer is the store's business
 * (`applySearchAnswer`), and a row only needs what to draw.
 */
export type ArchiveView = {
	include: boolean;
	facts: Record<string, boolean>;
	/**
	 * The ids THIS WINDOW has deleted and not yet had settled by a catalogue page
	 * (`forgotten` in the store). Optional, and absent means none: a caller that
	 * holds no tombstones - a surface with no store behind it, or one of this
	 * module's own tests - is not claiming anything about deletions.
	 *
	 * A SET rather than the store's stamped record, for the same reason `facts` is a
	 * plain map: ordering a tombstone against an answer is the store's business, and
	 * the join only needs to know which ids may not be drawn - from a row OR from a
	 * hit. The hit half is the one that needs saying out loud: a search answer is
	 * cached per query for 30 s, so an answer already in hand can keep naming a
	 * conversation the user has deleted in the meantime, and rebuilding a row from
	 * it is exactly how a permanently deleted conversation comes back.
	 */
	forgotten?: ReadonlySet<string>;
};

/** The archive facts a caller with none in hand passes. */
export const NO_ARCHIVE_VIEW: ArchiveView = {
	include: false,
	facts: {},
	forgotten: new Set<string>(),
};

/**
 * No deletions to filter, for the callers that hold no store: a module-level
 * constant rather than a fresh `Set` per call, so the no-tombstone path does no
 * allocation at all.
 */
const NO_FORGOTTEN: ReadonlySet<string> = new Set<string>();

/**
 * The rows a query admits, best first, with the conversation-matched ids.
 *
 * `hits` is the backend's answer for THIS query — the caller must not pass the
 * previous query's hits (see `useChatSearch`), and `null` means "no backend
 * answer", which degrades to the local label search rather than to an empty
 * list: a search field that silently stops finding chats is worse than one that
 * finds fewer.
 *
 * `archive` decides what a HIT may contribute, and it is the one place the
 * client's own archive state overrides the wire's. The rows handed in are the
 * caller's business (`visibleRows` in `chat-archived` is what keeps archived
 * conversations out of the at-rest lists and out of the local match while the
 * control is off), because a row's state is already on screen and a hit's is
 * not.
 *
 * Visible labels come first, newest first on a tie. For the rest, the
 * answer's order carries finer evidence than the coarse wire tiers: only
 * the backend can tell a sustained discussion from a passing mention.
 * An empty query keeps the original order.
 */
export function searchChats(
	rows: CanonicalSessionRow[],
	query: string,
	hits: SessionSearchHit[] | null,
	/*
	 * The pin state THIS CLIENT holds for conversations it may not list, keyed by
	 * session id (the store's `pinFacts`). It is an argument rather than a lookup
	 * because this module is pure, and it is consulted only where the row would
	 * otherwise be rebuilt from a wire answer that can be older than the last
	 * press: a hit's own `pinned` is what the search last saw, and after a press
	 * the client knows better (QA round 2, Qr2-1).
	 */
	pinFacts: Record<string, boolean> = {},
	archive: ArchiveView = NO_ARCHIVE_VIEW,
	/*
	 * THE CLIENT'S OWN KNOWLEDGE OF WHAT A HIT IS BOUND TO (round 1, Q2).
	 *
	 * WHY A SEARCH HIT NEEDS THIS AT ALL. The wire's search answer carries an id, a
	 * name, an `mtime`, its rank and its archive state - and no binding, because the
	 * scan is over raw session directories rather than over the decorated catalogue.
	 * So a hit this client does not list is rebuilt here as a row with no binding,
	 * and the row draws WITHOUT the caption a held row carries: the same search hit
	 * looked like two different things depending on whether the client happened to
	 * hold it, which under a fifty-row head page is now the ordinary case rather
	 * than the rare one.
	 *
	 * The binding this client CAN know is the one a LOADED scope names: an expanded
	 * group's id list says which binding owns that conversation, because the client
	 * asked the daemon for exactly that scope. When no loaded scope holds the id the
	 * lookup answers nothing and the row stays captionless - the honest state, since
	 * the wire did not say and neither does the client.
	 */
	bindingOf?: (id: string) => CanonicalSessionRow["binding"],
	/**
	 * The team's readable name for the LOCAL label arm (round 1, R1-3c): the
	 * join's own haystack matched the binding's SLUG only, so a row drawn as
	 * `· Release Engineering` was found by `release-crew` but not by the words
	 * a reader sees — the same fix the sidebar/roster filters already carry.
	 * A resolver rather than a map because the module is pure and the caller
	 * owns the lookup; absent means slug-only, exactly today's behaviour.
	 */
	teamLabelFor?: (slug: string) => string,
): ChatSearchOutcome {
	const needle = query.trim();
	/*
	 * THE TOMBSTONE APPLIES TO EVERY ARM, the empty query included: it is not a
	 * filter the user can switch off, it is what this window knows it deleted. Both
	 * the rows and the hits are filtered once, here, so a forgotten conversation
	 * cannot be drawn by the local half or rebuilt from a cached answer by the wire
	 * half.
	 */
	const forgotten = archive.forgotten ?? NO_FORGOTTEN;
	const liveRows =
		forgotten.size === 0
			? rows
			: rows.filter((row) => !forgotten.has(row.session_id));
	const liveHits =
		hits === null || forgotten.size === 0
			? hits
			: hits.filter((hit) => !forgotten.has(hit.id));
	const ranks = new Map<string, number>();
	if (!needle) {
		return {
			rows: liveRows,
			ranks,
			conversationMatches: new Set(),
			synthesized: new Set(),
		};
	}
	/**
	 * A conversation's archive state as this client knows it: its own fact first,
	 * the wire's second, and `false` when neither speaks - an answer that does not
	 * describe a conversation is not evidence that it is archived.
	 */
	const archivedOf = (id: string, fromWire: boolean | undefined): boolean =>
		archive.facts[id] ?? fromWire === true;
	const byId = new Map(
		(liveHits ?? []).map((hit, index) => [hit.id, { hit, index }]),
	);
	const conversationMatches = new Set<string>();
	const admitted: { row: CanonicalSessionRow; order: number }[] = [];
	const matches = labelMatcher(needle, teamLabelFor);
	for (const row of liveRows) {
		const entry = byId.get(row.session_id);
		const labelMatch = matches(row);
		if (!entry && !labelMatch) continue;
		// The marker explains a row the query cannot be seen to match. A row whose
		// OWN label contains the query is already explained by what is on screen,
		// so it is not marked -- the same rule the backend applies before it sets
		// `body_match` (it sets it only when the visible name did not match), and
		// the same rule the CLI picker applies. Without it a name match reads
		// "· in conversation" under a title that visibly contains the query.
		if (entry?.hit.body_match && !labelMatch)
			conversationMatches.add(row.session_id);
		const rank = !entry || labelMatch ? SESSION_RANK_LABEL : entry.hit.rank;
		ranks.set(row.session_id, rank);
		admitted.push({
			row,
			order: entry && rank !== SESSION_RANK_NAME ? entry.index : -1,
		});
	}
	/*
	 * Hits for sessions this client does not list.
	 *
	 * The backend scans the WHOLE store, uncapped and on purpose: a session past
	 * a cap is not merely off-screen, it is unfindable and indistinguishable from
	 * one that was deleted. The catalogue page this sidebar renders is capped
	 * (500 rows, and it reports `truncated` past that), so iterating the local
	 * rows alone would re-impose exactly the cap the search exists to escape: a
	 * conversation that matches would be found by the backend, dropped here, and
	 * reported as "no matches" -- a search that lies in the direction the user
	 * cannot detect.
	 *
	 * Hence the wire carries `name` and `mtime`, and hence this branch:
	 * a hit with no local row is rendered as a minimal row of its own. It has no
	 * binding, so it lands in the flat section rather than under an agent, and
	 * opening it works because the id is a real session id. Rank and marker
	 * follow the same rules as every other admitted row.
	 */
	const synthesized = new Set<string>();
	for (const { hit, index } of byId.values()) {
		if (ranks.has(hit.id)) continue;
		/*
		 * AN ARCHIVED HIT IS DROPPED WHILE THE CONTROL IS OFF, whatever the answer
		 * in hand says. Two different states are covered by this one line, and both
		 * are reachable:
		 *
		 *   - the answer was asked for WITH `include_archived` and the user has since
		 *     turned the control off. The two answers to one query echo the same
		 *     `query`, so `hitsAnswerQuery` cannot tell them apart and the previous
		 *     answer is served while the new one is in flight (`keepPreviousData`) -
		 *     without this the rows the control just hid would sit there for the
		 *     length of a request and then vanish, which reads as a filter that
		 *     sometimes does not work (the stale-row case `chat-search.test.mjs`
		 *     pins);
		 *   - the user archived this very conversation a moment ago. The write is
		 *     optimistic and this row is rebuilt from the cached hit on every
		 *     render, so the row would stay on screen claiming to be live - and it is
		 *     the fact, not the hit, that knows otherwise.
		 */
		const archived = archivedOf(hit.id, hit.archived);
		if (archived && !archive.include) continue;
		synthesized.add(hit.id);
		/*
		 * The client's own fact first, the hit's own second, and NOTHING when
		 * neither exists.
		 *
		 * The order is the fix for Qr2-1: a search hit is a row this panel rebuilds
		 * from the cached answer on every render, so a press on it writes the
		 * backend and then reads back the state the search last saw - the control
		 * cannot invert what it cannot see, and the row never follows its own press.
		 * A fact this window wrote and the backend confirmed outranks the answer,
		 * which may predate it.
		 *
		 * The absent case is unchanged and load-bearing: `pinned: undefined` would be
		 * a claim this client cannot make, and the sidebar reads the absence as
		 * "unknown" and withholds the control rather than mounting one that cannot
		 * repair the row it is drawn on (QA round 1, Q1; review round 1, m1).
		 */
		const clientPinned = pinFacts[hit.id];
		/*
		 * THE BINDING, WHEN THE CLIENT CAN NAME IT (round 1, Q2): a hit whose binding
		 * a loaded scope names carries the same caption a held row does, and one no
		 * scope names carries none. Absence is a state rather than a placeholder -
		 * the row draws without a caption rather than with a wrong one.
		 */
		const binding = bindingOf?.(hit.id);
		const cloud = isCloudSessionRow(hit) ? cloudSessionTimes(hit) : null;
		const row: CanonicalSessionRow = {
			session_id: hit.id,
			title: hit.name,
			...(cloud
				? {
						locality: "cloud",
						created_at: cloud.createdAt,
						updated_at: cloud.updatedAt,
						cloud_activity_fallback: cloud.activityFallback,
					}
				: { updated_at: hit.mtime }),
			...(binding === undefined ? {} : { binding }),
			...(() => {
				const known = clientPinned ?? hit.pinned;
				return typeof known === "boolean" ? { pinned: known } : {};
			})(),
			/*
			 * The state the row should DRAW, which is the client's when it has one:
			 * a row synthesized from a hit carries the marker and offers the control
			 * that inverts it, and both read this field.
			 */
			archived,
		};
		if (hit.body_match) conversationMatches.add(hit.id);
		ranks.set(hit.id, hit.rank);
		admitted.push({ row, order: hit.rank === SESSION_RANK_NAME ? -1 : index });
	}
	return {
		rows: admitted
			.sort(
				(a, b) =>
					a.order - b.order ||
					(b.row.updated_at ?? 0) - (a.row.updated_at ?? 0),
			)
			.map(({ row }) => row),
		ranks,
		conversationMatches,
		synthesized,
	};
}

/**
 * Which trailing statement a row shows — at most one, decided by importance.
 *
 * Why a rule rather than a flex negotiation. Three layouts were measured on this
 * row and each failed in the opposite direction from the last: one truncating
 * span let the ellipsis land inside a qualifier and render an orphan `·` (design
 * round 2, D10); every slot atomic and `shrink-0` made the TITLE take the squeeze
 * and starve it to 38px of 179 (round 4, D18); a floor on the title then made the
 * arithmetic worse than the row could pay, so a qualifier was clipped to a bare
 * `·` and the row overflowed at 240px (round 5, D19). The common cause is that
 * CSS was being asked to arbitrate between two claims whose relative importance
 * it cannot know.
 *
 * So the number of claims is capped here, in the priority order a reader would
 * pick: the search mark (why the row is onscreen at all), else the row's own
 * state (`· Not sent yet` — a chat that never carried a message), else the TEAM
 * an agent-opened workstream serves (`· <team>`), else the binding. The two
 * fixed statements are literals and stay `shrink-0` — they cannot grow, so they
 * cannot starve anything. The team and the binding are both names the user
 * wrote, drawn from the same `binding` (`team` first, then `agent`), so they
 * wear the same bounded, truncating treatment as each other. Whatever is not
 * drawn stays reachable through the row's flyout, the nested list, and the chat
 * itself.
 *
 * WHY AN AGENT-OPENED ROW DRAWS ITS TEAM, and why the constant `· agent-opened`
 * is gone (operator ask, 2026-09-25; it replaces the marker PR #448 added). The
 * marker answered "is this one of your own chats?" and was paid for out of the
 * half of the row the reader acts on: on a team-bound workstream the binding IS
 * the team, so the old precedence drew the generic marker OVER the team — the
 * yield review round 1 (m1) already named as a real loss — and the row could not
 * say WHICH team the workstream serves. The slot now names the workstream's team
 * (`· <team>`), the same string, in the same bounded treatment, that the binding
 * slot draws for every other row bound to that team; and a workstream with no
 * team draws NOTHING here, because the claim the row still holds — who opened
 * it, from which conversation — is an attribution for the two channels built to
 * carry it (the row's flyout and its screen-reader sentence) rather than a claim
 * this slot spends the title's width on.
 *
 * WHAT THE PIXELS TRADE, named rather than implied: on a team-less workstream
 * the visible slot is silent, so "this is not one of your own chats" — the whole
 * of the 2026-09-18 incident — is no longer stated in that row's pixels. It is
 * stated, exactly as a marked or unstarted row already stated it, in the flyout
 * (`openedByNote`) and in the row's `sr-only` sentence; what moved is the
 * generic form, not the fact. And the decision is on the TEAM, not on the
 * binding string: a rule reading `bindingName` could not tell "bound to a team"
 * from "bound to an agent", and would print the agent's name on the one shape
 * the operator asked to keep quiet.
 *
 * The two claims ABOVE it keep their precedence unchanged, and deliberately: a
 * row that is on screen because the search matched its CONVERSATION, or one that
 * has never carried a message, was measured into place first, and nothing here
 * moves either.
 */
export type RowTrailingStatement =
	| "conversation"
	| "not_sent"
	| "team"
	| "binding"
	| "none";

export function rowTrailingStatement(input: {
	marked: boolean;
	unstarted: boolean;
	nested: boolean;
	binding: string;
	/**
	 * The TEAM this row's binding names, when it names one — `row.binding.team`
	 * alone, NOT the `binding` string beside it. An agent-opened row bound to an
	 * agent and no team must draw nothing, and `binding` cannot decide that: it
	 * falls through to the agent.
	 */
	team: string;
	/**
	 * Whether an agent opened this conversation — the presence of the wire row's
	 * `opened_by` (`SessionOpenedBy` in `desktop-session-contract.ts`), which is
	 * the fact even when every member inside it is null.
	 *
	 * A boolean rather than the object: what this rule decides is whether the row
	 * takes the agent-opened path at all, whose slot claim is the TEAM (or
	 * nothing), and which needs no member. Which agent it names, and how, is the
	 * row component's business and does not change the precedence.
	 */
	agentOpened: boolean;
}): RowTrailingStatement {
	if (input.marked) return "conversation";
	if (input.unstarted) return "not_sent";
	/*
	 * An agent-opened row: the team it serves, or NOTHING. Provenance is the
	 * ROW'S OWN, so unlike the binding below the decision is not withheld from
	 * nested rows — a nested row inherits its IDENTITY from the parent it is
	 * filed under and does not inherit who opened it — and the team it would draw
	 * is its own binding's, drawn wherever the row appears. `nested` therefore
	 * does not enter this branch at all.
	 */
	if (input.agentOpened) return input.team ? "team" : "none";
	// A nested row inherits the identity from its parent, so it has nothing to
	// say here even when it is bound.
	if (!input.nested && input.binding) return "binding";
	return "none";
}

/**
 * Whether the list LOST rows to a stale answer — the state the sidebar's
 * in-flight line exists to explain.
 *
 * Round 1 of this review reported the symptom (the list visibly drops the
 * conversation matches it was showing, with no explanation, while the answer for
 * the new box is in flight). The first attempt at explaining it was gated on the
 * list being EMPTY, which is the one state where nothing has visibly changed, so
 * it spoke when nothing was wrong and stayed silent in the case it was written
 * for (review round 3, R17, reproduced on a seeded store: two rows with one
 * marked, then one row with none).
 *
 * As a rule it is "the list shows fewer rows than the answer in hand would",
 * which is exactly the collapse: an answer for a query the box has moved past is
 * still in `search.data` (`keepPreviousData` serves it), the local fallback is
 * showing instead, and when the fallback shows LESS than that answer would have,
 * the difference is what the user just watched disappear.
 */
export function lostRowsToStaleAnswer(
	previousCount: number,
	currentCount: number,
): boolean {
	return previousCount > currentCount;
}

/**
 * Whether a backend answer is the answer to the question in the box.
 *
 * Answers arrive out of order (each keystroke is its own request, and a slow one
 * can land after a fast later one), so the RESPONSE's echoed query is the only
 * thing that says which question it answers. Filtering a list by the wrong
 * query's hits is a search that lies about what it found, which is the failure
 * class the echoed field exists to prevent.
 *
 * EXACT, and nothing looser. Round 1 of this review found that an
 * exact-only rule makes the list collapse to name matches while a new answer is
 * in flight, and this function briefly accepted a PREFIX of the box — the same
 * search over the word still being typed. Round 2 showed why that is worse: a
 * short prefix is not a smaller question but a LARGER one. What is cached for
 * `a` is every session containing the letter, which is a strict superset of the
 * answer to `architect`; shown under `architect` it puts rows in the list that
 * the box's own search would not return, every one of them marked `· in
 * conversation`, and `keepPreviousData` re-serves that same stale answer for as
 * long as the new one is in flight, so the marked falsehood persists rather
 * than flashing. A stale answer is only shown as an ANSWER when it is the
 * answer; the transient is named in the panel instead (see the sidebar's
 * `awaiting` state), which is what the round-1 finding was actually about.
 */
export function hitsAnswerQuery(
	result: { query: string; sessions: SessionSearchHit[] } | undefined,
	query: string,
): result is { query: string; sessions: SessionSearchHit[] } {
	const asked = query.trim();
	if (!result || !asked) return false;
	return result.query === asked;
}

/**
 * Whether a query is one the search op cannot carry.
 *
 * The contract bounds `q` at `SESSION_SEARCH_MAX_CHARS`, and a request past it
 * is refused before the socket — but the refusal a surface can SEE is the
 * transport's generic 422, which names neither the field nor the length, so the
 * only branch that renders it is the "conversation search is unavailable"
 * notice, whose Retry re-sends the same characters and is refused identically
 * forever (QA round 1, Q1). The surface therefore has to decide this itself,
 * before it asks, and say what is actually wrong.
 *
 * Measured on the TRIMMED string, because a trimmed string is what is sent and
 * what the schema validates: a rule counting the untrimmed one would refuse a
 * query the request would have carried. Deliberately NOT a `maxLength` on the
 * input, which would be the same lie in the other direction — silently dropping
 * the tail of a pasted query searches for something the user did not type, and
 * says nothing about having done it.
 *
 * It must be applied to the string that would be SENT, never to the box: the
 * two are the same string only once the debounce has landed, and reading the
 * box is what let an over-limit `q` reach the wire (review round 7, R37).
 * `effectiveSearchQuery` is what resolves the two, and `useChatSearch` is the
 * only caller — it is the only place that knows what goes out.
 */
export function searchQueryExceedsLimit(
	query: string,
	limit: number = SESSION_SEARCH_MAX_CHARS,
): boolean {
	return query.trim().length > limit;
}

/**
 * The string the sidebar acts on: what it asks the store about, what keys the
 * cache, and the only string its own gate consults.
 *
 * The box and the debounced box disagree for up to `CHAT_SEARCH_DEBOUNCE_MS`,
 * and that window is where an over-limit query reached the wire. The gate read
 * the box while the request carried the debounced value, so deleting one
 * character from a 257-character query to make the box read 256 opened the gate
 * while the request still carried the 257 the gate existed to stop — a local
 * 422 rendered as "conversation search is unavailable" with a Retry that cannot
 * succeed, since the same characters are refused identically every time (review
 * round 7, R37).
 *
 * So the disagreement is RESOLVED rather than tolerated: a debounced value the
 * box has already left BEHIND, because the box is inside the limit again, is
 * abandoned at once instead of for the rest of the debounce. Two things follow,
 * and both are the point of the rule. Whatever is asked for is exactly what the
 * gate approved, so no request can carry an over-limit `q`. And a user who has
 * just shortened their query stops being told about a limit they no longer
 * exceed — the notice goes when the box does, not one debounce later.
 *
 * The box wins ONLY in that direction. While the box is still over the limit the
 * debounced value stands, so typing past the bound keeps coalescing into one
 * request per debounce rather than one per keystroke; the debounce, not this
 * rule, remains what keeps a fast typist from queueing a scan per character.
 */
export function effectiveSearchQuery(
	boxQuery: string,
	settledQuery: string,
	limit: number = SESSION_SEARCH_MAX_CHARS,
): string {
	const box = boxQuery.trim();
	const settled = settledQuery.trim();
	if (!searchQueryExceedsLimit(settled, limit)) return settled;
	return searchQueryExceedsLimit(box, limit) ? settled : box;
}

/**
 * Whether the answer in hand may be missing rows it could not carry.
 *
 * The answer does not report truncation — it holds `limit`, `query` and
 * `sessions`, where the sibling LIST route returns a `truncated` flag — so a
 * client cannot tell a complete answer from a clipped one directly. What it can
 * see is that the answer came back holding exactly as many hits as it asked
 * for, which is the only observable a full page leaves; and the truthful
 * reading of that observable is "at least this many", which holds whether or
 * not there were more. Hence `>=` and not `>`: a store with exactly `limit`
 * matches is reported as a floor, which it also is, and the panel never asserts
 * a total it cannot see (QA round 1, Q3).
 */
export function searchAnswerIsClipped(
	hitCount: number,
	limit: number | undefined,
): boolean {
	return typeof limit === "number" && limit > 0 && hitCount >= limit;
}

/**
 * What a section's count badge ANNOUNCES, which is not what it draws.
 *
 * Three states make three different claims, and the badge's own style cannot
 * tell them apart (D5): no query means "what you have", a query means "what
 * matched", and an answer clipped at the limit means "this much at least". So
 * the number is spoken, exactly once, in every state — and the word that
 * distinguishes them is the only part the query changes.
 *
 * Two defects this shape exists to prevent, both found by the design stream on
 * the same three lines:
 *
 * - D23: the digits are drawn for a sighted reader and hidden from the
 *   accessibility tree (the caller puts them behind `aria-hidden`), so the count
 *   must NOT also be spoken as glyphs. `100+` plus the words "or more" gave a
 *   screen reader "or more" twice.
 * - D25: the sentence was rendered only when a query was present, which left the
 *   default state of the primary navigation announcing `All chats` where the
 *   panel draws `All chats 6` — the totals missing from the accessible name
 *   precisely where nothing else carries them.
 *
 * Pure and total so `scripts/chat-search.test.mjs` can hold every state, which
 * is the only way an accessibility string stays fixed: the pixels cannot show a
 * regression here, and a green screenshot cannot either.
 */
export function chatCountAnnouncement(
	count: number,
	query: boolean,
	clipped: boolean,
): string {
	// `clipped` wins over `query`: a clipped answer can only come from a query,
	// and "at least" is a strictly stronger claim than "matching".
	if (clipped) return ` At least ${count} matching`;
	return query ? ` ${count} matching` : ` ${count}`;
}
