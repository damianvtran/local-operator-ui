/**
 * THE CONVERSATION-OPEN TRACE: one line per switch, readable from the shipped app.
 *
 * WHY THIS EXISTS. The operator reported 5-10 s to open a conversation from the
 * sidebar and asked for < 500 ms. The timing that existed could not answer that:
 * its only start mark (`lop:open:requested`) is written by the NATIVE entrance
 * (`app.tsx`, a notification/dock click), never by a sidebar open, and its end
 * mark is a layout effect - a DOM commit, not a paint and not "the composer
 * sends". Both live in `performance` entries, which a shipped build exposes to
 * nobody: DevTools are dev-only. So this module records the stages of every open
 * with a per-switch token and writes ONE compact line when the switch ends.
 *
 * WHERE THE LINE LANDS. `console.warn`, deliberately: the main process forwards
 * renderer warnings and errors - and only those - to the app's durable log
 * (`src/main/index.ts`, `console-message` -> `LogFileType.BACKEND`), which on
 * macOS is `~/Library/Application Support/Local Operator/logs/backend-service.log`
 * with a `[renderer] ` prefix. That is the established renderer-to-file channel;
 * `console.info` is dropped there by design, and a new IPC op for a diagnostic
 * line would be a second channel to maintain. The cost is that the line is
 * written at warn level - it is a developer log line, prefixed `[open-trace]`
 * so a reader can grep it, and stays English (not user copy, so not i18n).
 *
 * WHAT EACH STAGE MEANS (milliseconds from the trace's start, `-` = not reached):
 *   - `store`    the store has committed the target as the active conversation.
 *                `start`..`store` is the click handler plus every synchronous
 *                store subscriber the write wakes (the persisted write, the
 *                sidebar's own derived selectors), i.e. the part of the click
 *                that runs before React is asked to render at all.
 *   - `taskEnd`  the click's OWN TASK has ended: a message posted from the
 *                click handler (`begin`) ran. `store`..`taskEnd` is the click
 *                handler, the store write, React's render + commit and every
 *                layout effect that commit ran - including any layout they
 *                FORCED by reading geometry (`getComputedStyle`,
 *                `getBoundingClientRect`).
 *   - `freeTask` the first task the main thread ran once the frame that
 *                followed the click was done with its style, layout and paint
 *                (`afterNextPaint`: a rAF callback, then a posted message).
 *                `taskEnd`..`freeTask` is that frame's rendering work plus
 *                whatever task got there before the message (React's
 *                passive-effect flush, a departing pane's cleanup).
 *   - `routed`   the transcript pane committed with the target session id.
 *                `store`..`routed` is React's render and commit for the switch:
 *                unmounting the transcript being left and mounting the one
 *                opened. This is the stretch that grows with the conversation
 *                you are leaving, and on the operator's data it is where the
 *                seconds went.
 *                SINCE THE DEFERRED TRANSCRIPT MOUNT (architect job
 *                2c7355d0a83d): a traced switch's click commit paints only the
 *                lightweight placeholder frame (``deferred-transcript-mount.ts``),
 *                so the real transcript pane mounts in ONE commit when the first
 *                snapshot folds, or at the ~80 ms deadline for a cold switch.
 *                `routed` and `content` are keyed on the view's
 *                `frontend.session_id`, so they stamp on the commit that carries
 *                the target id: the snapshot fold (which is also when the pane
 *                mounts, on the warm path) or the snapshot that follows a
 *                deadline mount. On the deadline path they do NOT stamp at the
 *                deadline - until the snapshot supplies the id neither has a
 *                session to note. The `paint*` fields are keyed on the trace's
 *                own target, so on the deadline path they stamp at the pane's
 *                first commit (the deadline) and otherwise at the snapshot's
 *                mount commit. When the snapshot is already in hand at mount (a
 *                prewarmed snapshot seed) there is no placeholder and the
 *                transcript - and these stages - commit in the first frame.
 *   - `request`  the target's stream subscription asked the transport for it - the
 *                `events` request the daemon's access log shows. `start`..`request`
 *                is therefore the whole stretch the renderer owns before any
 *                network is involved, and `request`..`snapshot` is the backend's
 *                own service time (measured 190-400 ms on a healthy daemon). The
 *                split exists because those two were being read as one number: an
 *                operator's correlation of the access log with this line showed a
 *                **5.8 s** gap between the click and the request on the slow
 *                switches and 0.25 s on the fast ones, with the daemon answering
 *                in 248 ms either way - so the variance is ours, and without this
 *                stage the line could not say which side of the transport it fell.
 *                `routed`..`request` is the scheduler alone plus the effect's own
 *                preamble: a passive effect cannot run until React commits, and it
 *                is then flushed in a task of its own - so this segment is where a
 *                main thread busy with the outgoing view shows up as silence.
 *                TWO WRITERS, ONE NUMBER. The click stamps this stage where it asks
 *                the desktop plane for the stream (`prewarmSessionStream`), and the
 *                pane stamps it again when it had to open its OWN connection because
 *                that prewarm was refused - a refused prewarm is a request that did
 *                not leave at the click, and this line must not claim it did (agent
 *                review round 1, MAJOR 1: every refusal reported `request=0`). The
 *                click's stamp is a FALLBACK (see `note`): the pane's own ask
 *                replaces it, and the click's stands only when no pane stamp comes,
 *                which is the adopted case - there the request really did leave with
 *                the click.
 *   - `snapshot` the session stream's first `snapshot` frame for the target was
 *                received and parsed (before it is folded into state). Counted
 *                only from a stream connection opened under THIS trace (see
 *                `note`'s token), so on A->B->A a late snapshot from the first
 *                A's still-draining connection cannot stamp the second A.
 *                ON A SEEDED MOUNT the frame is parsed during the mount's own
 *                render (the prewarm parsed it off the window thread as it
 *                landed - `snapshot-preparse.ts` - or the seed read parses it
 *                inline), so the stage is stamped at the seed read, in the same
 *                commit as `routed`; the covered replay's later note is a no-op.
 *                It used to stamp at that replay delivery, one passive-effect
 *                flush after the click commit - ~70 ms late for work already
 *                done.
 *   - `content`  the first React commit that put a transcript row on the DOM
 *                (the same layout effect as the older `lop:open:first-row`).
 *   - `painted`  the first task AFTER the rendering update that follows
 *                `content`: a rAF callback, then a `MessageChannel` post from
 *                inside it (`afterNextPaint`). A rAF callback alone runs at the
 *                START of the rendering update - before that frame's style
 *                recalc, layout and paint - so it would leave out exactly the
 *                cost that grows with transcript size. The posted message runs
 *                once those steps (and the paint/commit to the compositor) have
 *                finished. It is still a PROXY: it does not see GPU raster or
 *                the display's vsync, so it can under-read the pixels reaching
 *                the screen by up to one frame (~16 ms), and it can over-read
 *                by however long other queued tasks run before the message.
 *   - `sendable` the store has the target active - `activeSessionId` is the
 *                target AND no draft is staged over it (`activeDraftKey` unset;
 *                `stageDraft` leaves `activeSessionId` untouched) - with its
 *                validation window closed (`validatingSessionId` released),
 *                i.e. a send would not be refused for "still checking this
 *                conversation".
 *   - `settled`  the later of `painted` and `sendable`: the switch is done.
 *
 * THE PAINT FIELDS (appended to the line; they are not stages): whether the pane
 * painted from the cache at the click, which no stage above can answer. Every
 * stage before `content` is keyed on `frontend?.session_id`, which is null until
 * the snapshot - and a cached paint is exactly the case where rows are on screen
 * while `frontend` is still null, so a seeded paint used to leave no mark at all
 * and `content` read as the snapshot's own time. These fields are keyed on the
 * trace's OWN target instead: the id the click named, which is also the paint
 * cache's key, so they appear whatever `frontend` says.
 *
 *   - `paint`    `cache` when the pane's first commit was seeded from the paint
 *                cache, `none` when nothing was cached (a cold open), `empty`
 *                when an entry existed here but was dropped (trimmed to nothing,
 *                or evicted), `-` when no pane stamped this trace at all. It is a
 *                claim about the ENTRY, not about the screen: it stands even when
 *                no row was visible at that commit, which reads `paintFills=-`.
 *   - `paintAt`  the pane's first commit under this trace, ms from the click -
 *                for a hit, the commit the seeded rows first painted in, which is
 *                the stage timing a cached paint otherwise has none of.
 *   - `paintRows`, `paintBytes`  the seeded rows and their UTF-8 bytes, as
 *                `paint-cache.ts` measures them; zero for none/empty. These
 *                describe the CACHE ENTRY that seeded the mount, not the rows
 *                the first frame laid out.
 *   - `paintMounted`  rows the pane's FIRST commit actually put on screen (the
 *                `visible` rows it committed), so a budgeted first paint
 *                (`SWITCH_FIRST_PAINT_ROWS`) reads differently from the seeded
 *                window it was cut from: the seeded window is a count in the
 *                cache, the mounted rows are what the first frame lays out.
 *   - `paintReason`  `no-entry` | `empty-after-trim` | `evicted` on a miss, `-`
 *                on a hit. `evicted` is reported where the cache can tell it;
 *                a note past its short bound reads `no-entry`.
 *   - `paintFills`  whether the painted content column reached the scroller's
 *                inner box (its `clientHeight` less its own padding) at that
 *                commit, so a hit that still under-fills the pane is
 *                distinguishable from one that fills it (`-` when there was no
 *                seeded paint to measure). Measured on the content column rather
 *                than on `scrollHeight`: a scroller's `scrollHeight` is never
 *                below its `clientHeight`, so that comparison cannot fail and
 *                would call every pane full.
 *
 * Counts, bytes and milliseconds only, like the stages: no row id, no text.
 *
 * THE REPLAY FIELDS (appended like the paint ones) answer whether the prewarmed
 * snapshot a pane's mount was seeded from was applied before or after the
 * pane's first content commit:
 *
 *   - `seed`    `1` when this open's pane mounted from a prewarmed snapshot seed
 *               (`readPrewarmSnapshotSeed`), `0` when its connect had no seed,
 *               `-` when no connect stamped the trace.
 *   - `seedReason` the ONE label naming why a `seed=0` connect had no seed
 *               (`no-record`, `adopted`, `ended`, `delta-resume`, `no-snapshot`,
 *               `buffer-prefix`, `bad-frame`, `negotiation`, `cursor`, `parse`,
 *               `no-frontend`, `no-history`, `cursor-missing`, `page-empty`),
 *               `-` when seeded or when no seed read ran. Closed vocabulary,
 *               printed only as a sanitized token.
 *   - `replay`  when the prewarmed replay's covered snapshot was delivered, ms
 *               from the click (`-` when no covered replay arrived).
 *   - `flush`   when the pending batch carrying that covered snapshot was
 *               flushed, ms from the click. `replay`..`flush` is the wait the
 *               rAF flush added; a same-task flush leaves the two equal.
 *
 * WHAT IS NOT ON THIS LINE, deliberately. The renderer-side split of `snapshot`
 * already exists as its own line, `[snapshot-receipt]`
 * (`shared/snapshot-receipt.ts`): the main process's record/fold/emit times, the
 * IPC bridge approximations and the parse span, printed when the snapshot frame
 * is parsed. It carries the same `openToken` as this line's `t`, so a reader joins
 * the two on that token; copying those fields here would make one measurement
 * drift in two places.
 *
 * OUTCOMES. `settled`; `superseded` (a newer open began before this one settled -
 * its stages so far are recorded, and the line names the token that replaced it,
 * so an A->B burst never reports A's time as B's latency); `missing` (the stream
 * reported the session gone); `left` (the view moved off the target without a
 * new open - New chat, a staged draft, a rollback); `timeout` (not settled within `OPEN_TRACE_TIMEOUT_MS`,
 * e.g. an empty conversation, which has no row to paint).
 *
 * WHAT IT DOES NOT DO. It changes nothing about the open: every hook is an
 * observer that records a timestamp and returns. It records no conversation
 * content and no titles - only the token, the session id (shape-checked, never
 * free text), the entrance label from a fixed set, numbers and the outcome. A
 * re-click of the row already on screen starts no trace: the store treats it as
 * a no-op (`openSession`), so there is no load to time.
 */

export type OpenEntrance = "sidebar" | "open" | "native";
export type OpenStage =
	| "store"
	| "taskEnd"
	| "freeTask"
	| "routed"
	| "request"
	| "snapshot"
	| "content"
	| "painted"
	| "sendable";
export type OpenOutcome =
	| "settled"
	| "superseded"
	| "missing"
	| "refused"
	| "left"
	| "timeout";

/**
 * The bounded end-of-trace summary handed to `onEnd` listeners: the trace's
 * numeric stamps, converted to epoch milliseconds so a receiver can join them
 * to the main process's `[snapshot-receipt]` stamps (which use the same epoch
 * bridge) without knowing this module's monotonic clock. Absent stages are
 * omitted; `settledMs` exists only for a trace that actually settled.
 */
export interface OpenTraceEnd {
	token: number;
	outcome: OpenOutcome;
	clickMs?: number;
	routedMs?: number;
	snapshotMs?: number;
	paintedMs?: number;
	sendableMs?: number;
	settledMs?: number;
}

/** Where a pane's first committed rows came from. See the header's paint fields. */
export type PaintSource = "cache" | "none" | "empty";
/**
 * Why a pane had no seeded paint. `evicted` and `empty-after-trim` are the two
 * the cache can still name when the click arrives; `no-entry` is the remaining
 * case - this window never painted the conversation, or the cache's short miss
 * note has aged out.
 */
export type PaintMiss = "no-entry" | "empty-after-trim" | "evicted";

/**
 * One writer's contribution to the `paint*` fields.
 *
 * TWO WRITERS, DIFFERENT MOMENTS: the pane's seed is known at its first commit
 * (the rows, their bytes and whether anything was cached), while `fills` can only
 * be measured from the committed layout in that same commit. They are separate
 * stamps so that either order works - a child's layout effect runs before its
 * parent's - and neither erases the other.
 */
export type PaintStamp =
	| {
			kind: "seed";
			source: PaintSource;
			/** Seeded rows; zero for `none`/`empty`. */
			rows: number;
			/** UTF-8 bytes of those rows, as `paint-cache.ts` measured them. */
			bytes: number;
			/** Rows the pane's first commit mounted on screen (its visible rows). */
			mounted?: number;
			reason?: PaintMiss;
	  }
	| { kind: "fills"; fills: boolean };

/**
 * One of the replay marks (see the header's replay fields): the mount's seed
 * fact, and the delivery and flush instants of a covered prewarmed replay.
 * `delivered` and `flushed` stamp their own moment; `seed` records whether the
 * connect had a prewarmed snapshot seed at all.
 */
export type ReplayStamp =
	| { kind: "seed"; seeded: boolean; refusal?: string }
	| { kind: "delivered" }
	| { kind: "flushed" };

/** Stage order as printed; `settled` is derived and appended. */
export const OPEN_STAGES: readonly OpenStage[] = [
	"store",
	"taskEnd",
	"freeTask",
	"routed",
	"request",
	"snapshot",
	"content",
	"painted",
	"sendable",
];

/**
 * Long enough that a genuinely slow open (the report's 5-10 s, and the 25-32 s
 * reads measured earlier) is still reported as its real number rather than a
 * timeout; short enough that a trace whose stage never arrives cannot sit open
 * and absorb a later switch's marks.
 */
export const OPEN_TRACE_TIMEOUT_MS = 60_000;

export const OPEN_TRACE_PREFIX = "[open-trace]";

/**
 * Session ids are opaque tokens (hex / uuid-ish). Anything else is printed as
 * `?` so a caller handing in the wrong string can never leak text into the log.
 */
const SESSION_ID_SHAPE = /^[A-Za-z0-9_-]{1,80}$/;
/** A refusal label is printed only in this shape (closed vocabulary upstream). */
const SEED_REASON_SHAPE = /^[a-z][a-z-]{1,31}$/;

/** The `seedReason=` field: the refusal label on a `seed=0` connect, else `-`. */
function seedReasonLabel(replay: Trace["replay"]): string {
	if (!replay || replay.seed === undefined || replay.seed) return "-";
	const reason = replay.refusal;
	return typeof reason === "string" && SEED_REASON_SHAPE.test(reason)
		? reason
		: "-";
}
const ENTRANCES: readonly OpenEntrance[] = ["sidebar", "open", "native"];

export interface OpenTraceDeps {
	now(): number;
	nextFrame(callback: () => void): void;
	/**
	 * Posts a task: `callback` runs in the first task AFTER the one it is
	 * posted from (a `MessageChannel` message, not a timer - a timer is clamped
	 * and a microtask stays in the same task).
	 */
	nextTask(callback: () => void): void;
	log(line: string): void;
	setTimer(callback: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
}

interface Trace {
	token: number;
	sessionId: string;
	entrance: OpenEntrance;
	start: number;
	/** Click-time epoch bridge; unlike stage deltas it is approximate across processes. */
	clickEpochMs?: number;
	stages: Partial<Record<OpenStage, number>>;
	/**
	 * The `paint*` fields (see the header). Held apart from `stages` because the
	 * value that matters is the seed's kind and its counts, not a bare
	 * timestamp; `at` is the one timing and is printed as `paintAt`.
	 *
	 * First write wins PER FIELD: the seed and `fills` come from different writers
	 * in the same commit, so neither may overwrite the other.
	 */
	paint?: {
		at?: number;
		source?: PaintSource;
		rows?: number;
		bytes?: number;
		mounted?: number;
		reason?: PaintMiss;
		fills?: boolean;
	};
	/**
	 * Stages whose stamp is a FALLBACK: a value recorded by a writer that knows
	 * the stage happened but not that it is the one to report. Folded into
	 * `stages` at `finish` only when nothing better stamped the stage - see
	 * `note`. Kept apart rather than flagged in place so a real stamp always
	 * wins, whatever order the two arrive in.
	 */
	fallbacks: Partial<Record<OpenStage, number>>;
	/**
	 * The replay fields (see the header): `seed` is the mount's prewarm-seed fact,
	 * `delivered` and `flushed` the covered replay's delivery and flush instants.
	 * First write wins per field, like `paint`.
	 */
	replay?: {
		seed?: boolean;
		/** One-label refusal reason when `seed` is false (see `seedReason=`). */
		refusal?: string;
		delivered?: number;
		flushed?: number;
	};
	timer: unknown;
	frameRequested: boolean;
	endListeners: Array<(end: OpenTraceEnd) => void>;
}

export interface OpenTracer {
	/** Starts a trace; ends (as `superseded`) any trace still open. Returns its token. */
	begin(sessionId: string, entrance: OpenEntrance): number;
	/**
	 * Records a stage for `sessionId` if it is the open trace's target; first
	 * write wins. With `token`, also only if that trace is still the open one:
	 * an observer that captured `currentToken()` when it started (the stream
	 * connection) cannot stamp a later trace for the same session.
	 *
	 * With `options.fallback`, the stamp is recorded ASIDE as the stage's value
	 * only if nothing better arrives: the last writer still wins, but a fallback
	 * never displaces a real stamp, and a real stamp always replaces a fallback.
	 * That is the `request` stage's shape - the click says where the ask left
	 * from, and the pane corrects it if the connection it asked for was refused.
	 */
	note(
		sessionId: string | null | undefined,
		stage: OpenStage,
		token?: number | null,
		options?: { fallback?: boolean },
	): void;
	/** Ends the open trace for `sessionId` with a terminal non-settled outcome. */
	fail(
		sessionId: string | null | undefined,
		outcome: "missing" | "refused" | "left",
	): void;
	/**
	 * Records one of the `paint*` fields for the open trace whose target is
	 * `sessionId`: the seed the pane's first commit came from, then whether that
	 * paint filled the scroller. Keyed on the trace's own target - the click's
	 * id, as `begin` was given it - because this is the one part of the line that
	 * must report while `frontend` is still null.
	 *
	 * First write wins per field, and the seed's write is what stamps `paintAt`,
	 * so the two writers (the session hook's seed, the pane's measured height) can
	 * arrive in either order without one erasing the other. With `token`, also only
	 * if that trace is still the open one, like `note`.
	 */
	notePaint(
		sessionId: string | null | undefined,
		token: number | null | undefined,
		stamp: PaintStamp,
	): void;
	/**
	 * Records one of the replay marks (see the header's replay fields) for the
	 * open trace whose target is `sessionId`, first write wins per field. With
	 * `token`, also only if that trace is still the open one, like `note`.
	 */
	noteReplay(
		sessionId: string | null | undefined,
		token: number | null | undefined,
		stamp: ReplayStamp,
	): void;
	/** The open trace's target, for observers that must not do work otherwise. */
	activeSessionId(): string | null;
	/** The open trace's token, so an observer can tell its own trace from a newer one. */
	currentToken(): number | null;
	/**
	 * Runs `listener` once when trace `token` ends, whatever the outcome; at
	 * once if it already has. Lets the `sendable` watcher drop its store
	 * subscription the moment its trace is done instead of on the next write.
	 */
	onEnd(token: number, listener: (end: OpenTraceEnd | null) => void): void;
}

export function formatOpenTraceLine(
	trace: Pick<
		Trace,
		| "token"
		| "sessionId"
		| "entrance"
		| "start"
		| "stages"
		| "clickEpochMs"
		| "paint"
		| "replay"
	>,
	outcome: OpenOutcome,
	supersededBy?: number,
): string {
	const id = SESSION_ID_SHAPE.test(trace.sessionId) ? trace.sessionId : "?";
	const entrance = ENTRANCES.includes(trace.entrance) ? trace.entrance : "open";
	const ms = (at: number | undefined) =>
		at === undefined ? "-" : String(Math.max(0, Math.round(at - trace.start)));
	const count = (value: number | undefined) =>
		value === undefined ? "-" : String(Math.max(0, Math.round(value)));
	const { painted, sendable } = trace.stages;
	const settled =
		painted !== undefined && sendable !== undefined
			? Math.max(painted, sendable)
			: undefined;
	const paint = trace.paint;
	const replay = trace.replay;
	const parts = [
		OPEN_TRACE_PREFIX,
		`t=${trace.token}`,
		`clickEpochMs=${trace.clickEpochMs ?? "-"}`, // i18n: ignore developer trace field; epoch timestamp correlates renderer and relay diagnostics
		`session=${id}`,
		`via=${entrance}`,
		`outcome=${outcome}`,
		...OPEN_STAGES.map((stage) => `${stage}=${ms(trace.stages[stage])}`),
		`settled=${ms(settled)}`,
		/*
		 * The paint fields are APPENDED rather than folded into the stage list, so a
		 * reader of an older line (and the grammar the tests pin) keeps working: a
		 * stage prints a bare number, and `paint` prints a kind.
		 * `paintFills` is answered only for a seeded paint - a cold pane's first rows
		 * come from the snapshot, so "did the seed fill the pane" has no answer there.
		 */
		`paint=${paint?.source ?? "-"}`, // i18n: ignore developer trace field; paint source kind in the open-trace log line, never rendered as copy
		`paintAt=${ms(paint?.at)}`, // i18n: ignore developer trace field; paint stage offset in the open-trace log line, never rendered as copy
		`paintRows=${count(paint?.rows)}`, // i18n: ignore developer trace field; seeded row count in the open-trace log line, never rendered as copy
		`paintMounted=${count(paint?.mounted)}`, // i18n: ignore developer trace field; rows mounted by the first commit in the open-trace log line, never rendered as copy
		`paintBytes=${count(paint?.bytes)}`, // i18n: ignore developer trace field; seeded byte count in the open-trace log line, never rendered as copy
		`paintReason=${paint?.source === "cache" ? "-" : (paint?.reason ?? "-")}`, // i18n: ignore developer trace field; cache-miss kind in the open-trace log line, never rendered as copy
		`paintFills=${
			paint?.source === "cache" && paint.fills !== undefined
				? paint.fills
					? "1"
					: "0"
				: "-"
		}`, // i18n: ignore developer trace field; fill bit in the open-trace log line, never rendered as copy
		/*
		 * The replay fields (see the header): whether the mount was seeded from the
		 * prewarmed snapshot, when its covered replay arrived, and when the batch
		 * carrying it flushed. `replay`..`flush` is the rAF wait, zero when the
		 * covered snapshot is applied in the delivery task.
		 */
		`seed=${replay?.seed === undefined ? "-" : replay.seed ? "1" : "0"}`, // i18n: ignore developer trace field; prewarm seed bit in the open-trace log line, never rendered as copy
		`seedReason=${seedReasonLabel(replay)}`, // i18n: ignore developer trace field; one-label prewarm seed refusal reason in the open-trace log line, never rendered as copy
		`replay=${ms(replay?.delivered)}`, // i18n: ignore developer trace field; covered replay delivery offset in the open-trace log line, never rendered as copy
		`flush=${ms(replay?.flushed)}`, // i18n: ignore developer trace field; covered replay flush offset in the open-trace log line, never rendered as copy
	];
	if (supersededBy !== undefined) parts.push(`by=t${supersededBy}`);
	return parts.join(" ");
}

export function createOpenTracer(deps: OpenTraceDeps): OpenTracer {
	let seq = 0;
	let current: Trace | null = null;

	const finish = (outcome: OpenOutcome, supersededBy?: number) => {
		const trace = current;
		if (!trace) return;
		current = null;
		deps.clearTimer(trace.timer);
		// A stage nothing better stamped reports the fallback, so a line written
		// before the pane could correct it still carries the ask's own time.
		for (const stage of Object.keys(trace.fallbacks) as OpenStage[]) {
			if (trace.stages[stage] === undefined)
				trace.stages[stage] = trace.fallbacks[stage];
		}
		deps.log(formatOpenTraceLine(trace, outcome, supersededBy));
		const epochOf = (at: number | undefined) =>
			at === undefined || trace.clickEpochMs === undefined
				? undefined
				: trace.clickEpochMs + (at - trace.start);
		const { painted, sendable } = trace.stages;
		const end: OpenTraceEnd = {
			token: trace.token,
			outcome,
			clickMs: trace.clickEpochMs,
			routedMs: epochOf(trace.stages.routed),
			snapshotMs: epochOf(trace.stages.snapshot),
			paintedMs: epochOf(painted),
			sendableMs: epochOf(sendable),
			settledMs: epochOf(
				painted !== undefined && sendable !== undefined
					? Math.max(painted, sendable)
					: undefined,
			),
		};
		for (const listener of trace.endListeners.splice(0)) listener(end);
	};

	const record = (trace: Trace, stage: OpenStage) => {
		if (trace.stages[stage] !== undefined) return;
		trace.stages[stage] = deps.now();
		if (
			trace.stages.painted !== undefined &&
			trace.stages.sendable !== undefined
		)
			finish("settled");
	};

	return {
		begin(sessionId, entrance) {
			seq += 1;
			const token = seq;
			if (current) finish("superseded", token);
			const trace: Trace = {
				token,
				sessionId,
				entrance,
				start: deps.now(),
				clickEpochMs: performance.timeOrigin + performance.now(),
				stages: {},
				fallbacks: {},
				timer: undefined,
				frameRequested: false,
				endListeners: [],
			};
			trace.timer = deps.setTimer(() => {
				if (current === trace) finish("timeout");
			}, OPEN_TRACE_TIMEOUT_MS);
			current = trace;
			/*
			 * THE TASK-BOUNDARY PAIR (see the header): what happened inside the
			 * click's own task, and what happened before the main thread was free
			 * to run a task again after the frame that followed. Both are
			 * scheduled HERE, inside the click handler, so "after the current
			 * task" is defined by the click itself. Token-checked like the
			 * `content` frame so a superseded trace's late tasks stamp nothing.
			 */
			deps.nextTask(() => {
				if (current === trace) record(trace, "taskEnd");
			});
			deps.nextFrame(() => {
				if (current === trace) record(trace, "freeTask");
			});
			return token;
		},
		note(sessionId, stage, token, options) {
			const trace = current;
			if (!trace || !sessionId || trace.sessionId !== sessionId) return;
			if (token !== undefined && token !== trace.token) return;
			if (options?.fallback === true) {
				// Held aside, never written into `stages`: a fallback is a claim about
				// what happened that a better-informed writer may still contradict.
				if (
					trace.stages[stage] === undefined &&
					trace.fallbacks[stage] === undefined
				)
					trace.fallbacks[stage] = deps.now();
				return;
			}
			if (stage === "content" && !trace.frameRequested) {
				trace.frameRequested = true;
				record(trace, "content");
				// The token check, not the session id: an A->B->A burst must not
				// let the first A's frame stamp the second A's trace.
				deps.nextFrame(() => {
					if (current === trace) record(trace, "painted");
				});
				return;
			}
			// `painted` is only ever derived from `content`'s frame above.
			if (stage === "painted" || stage === "content") return;
			record(trace, stage);
		},
		fail(sessionId, outcome) {
			if (!current || !sessionId || current.sessionId !== sessionId) return;
			finish(outcome);
		},
		notePaint(sessionId, token, stamp) {
			const trace = current;
			if (!trace || !sessionId || trace.sessionId !== sessionId) return;
			if (token !== undefined && token !== null && token !== trace.token)
				return;
			// Created once: the seed and `fills` share this record, and a later caller
			// adds a field rather than replacing the object the first one wrote into.
			if (trace.paint === undefined) trace.paint = {};
			const paint = trace.paint;
			if (stamp.kind === "fills") {
				// The pane's measurement of ITS OWN first commit. A later commit is a
				// different paint, so the first reading is the one this field is about.
				if (paint.fills === undefined) paint.fills = stamp.fills;
				return;
			}
			// The seed's own write is what stamps the stage: this is the commit the
			// pane first had rows to paint, seeded or not.
			if (paint.at === undefined) paint.at = deps.now();
			if (paint.source !== undefined) return;
			paint.source = stamp.source;
			paint.rows = stamp.rows;
			paint.bytes = stamp.bytes;
			if (stamp.mounted !== undefined) paint.mounted = stamp.mounted;
			paint.reason =
				stamp.source === "cache"
					? undefined
					: (stamp.reason ??
						(stamp.source === "empty" ? "empty-after-trim" : "no-entry"));
		},
		noteReplay(sessionId, token, stamp) {
			const trace = current;
			if (!trace || !sessionId || trace.sessionId !== sessionId) return;
			if (token !== undefined && token !== null && token !== trace.token)
				return;
			if (trace.replay === undefined) trace.replay = {};
			const replay = trace.replay;
			if (stamp.kind === "seed") {
				if (replay.seed === undefined) {
					replay.seed = stamp.seeded;
					if (!stamp.seeded && stamp.refusal !== undefined)
						replay.refusal = stamp.refusal;
				}
				return;
			}
			if (stamp.kind === "delivered") {
				if (replay.delivered === undefined) replay.delivered = deps.now();
				return;
			}
			if (replay.flushed === undefined) replay.flushed = deps.now();
		},
		activeSessionId() {
			return current?.sessionId ?? null;
		},
		currentToken() {
			return current?.token ?? null;
		},
		onEnd(token, listener) {
			if (current?.token === token) current.endListeners.push(listener);
			else listener(null);
		},
	};
}

/*
 * THE PANE'S FIRST COMMIT, as a function rather than an effect body (agent review
 * round 1, R1-1/R1-2). The once-per-mount rule and the fill measurement were
 * pinned by a source regex, which cannot tell a pane that mounted BEFORE the
 * click from one that mounted FOR it; both decide what a pane is allowed to say,
 * so both live here and are unit-tested.
 *
 * WHAT A PANE MAY SAY. Exactly what its own first commit was, once, for the trace
 * that was open at that moment. Any other answer reports some other pane's boxes
 * under this trace's id.
 */

/** The entry `paint-cache.ts`'s `readPaint` returns, structurally. */
export interface PanePaintEntry {
	transcript: { records: readonly unknown[] };
	bytes: number;
}

/** The pane's committed boxes at its first commit. */
export interface PanePaintBoxes {
	/** `contentRef`'s rect height: the painted content column. */
	contentHeight: number;
	/** The scroller's `clientHeight`, which INCLUDES its own padding. */
	scrollerClientHeight: number;
	paddingTop: number;
	paddingBottom: number;
}

export interface PanePaintDeps {
	/** The open trace's target, or null when no trace is open. */
	activeSessionId(): string | null;
	/** The open trace's token, or null. */
	currentToken(): number | null;
	notePaint(
		sessionId: string | null | undefined,
		token: number | null | undefined,
		stamp: PaintStamp,
	): void;
	/** `paint-cache.ts`'s `readPaint`: the entry this mount seeded from. */
	readPaint(sessionId: string): PanePaintEntry | null;
	/** `paint-cache.ts`'s `paintMissReason`: why an id has no entry, if known. */
	missReason(sessionId: string): PaintMiss | null;
	/** Rows this pane has on screen at its first commit; zero means nothing was painted to measure. Reported as `paintMounted` and the gate for the fill measure. */
	visibleRows: number;
	/**
	 * Runs `measure` in the frame after this commit (the pane passes a rAF
	 * callback) - never in the commit's own layout effect. Reading
	 * `getComputedStyle`/`getBoundingClientRect` there would force a synchronous
	 * style recalc and layout of the DOM the commit just wrote, inside the
	 * click's own task; the frame after pays for that layout anyway.
	 */
	afterFrame(measure: () => void): void;
	/** The committed boxes, or null when the refs are not attached. */
	boxes(): PanePaintBoxes | null;
}

/** One pane's latch, kept for its whole mount. See `tracePanePaint`. */
export interface PanePaintTrace {
	spent: boolean;
}

export function createPanePaintTrace(): PanePaintTrace {
	return { spent: false };
}

/**
 * Records what this mount's first commit was, once per mount.
 *
 * WHY THE LATCH IS SPENT EVEN WITH NO TRACE OPEN (agent review round 1, R1-1).
 * The pane being left is still mounted between the click (`begin(B)`) and React
 * swapping B's keyed pane in, and it re-runs this on every row-count change. If a
 * null target left the latch unspent, that pane's next commit - A streaming while
 * the reader clicks away is the usual case - would read `target = B` and stamp
 * B's `paint`, `paintAt` and `paintFills` measured on A's own boxes. First write
 * wins per field, so B's real pane would then be ignored for the rest of the
 * trace. A pane that latched while nothing was open can never speak for an open
 * that starts later.
 *
 * ORDER. The seed is stamped before the fill is measured, and the seed's write is
 * what timestamps the stage, so a commit with no rows reports where it seeded
 * from (`paint=cache` for an entry that existed) with no `paintFills` reading:
 * "an entry was seeded, but nothing was on screen to measure".
 */
export function tracePanePaint(
	trace: PanePaintTrace,
	deps: PanePaintDeps,
): void {
	if (trace.spent) return;
	trace.spent = true;
	const target = deps.activeSessionId();
	// No trace, no open to report on (a restored window mounts with none).
	if (target === null) return;
	/*
	 * The token is read on the run that stamps, so the fields and the trace they
	 * belong to are always the same commit's.
	 */
	const token = deps.currentToken();
	const cached = deps.readPaint(target);
	if (!cached) {
		const miss = deps.missReason(target);
		deps.notePaint(target, token, {
			kind: "seed",
			// A note means an entry existed here and was dropped (trimmed to nothing,
			// or evicted); no note means nothing was ever cached under this id.
			source: miss === null ? "none" : "empty",
			rows: 0,
			bytes: 0,
			mounted: deps.visibleRows,
			reason: miss ?? "no-entry",
		});
		return;
	}
	deps.notePaint(target, token, {
		kind: "seed",
		source: "cache",
		rows: cached.transcript.records.length,
		bytes: cached.bytes,
		mounted: deps.visibleRows,
	});
	// No rows on screen (filtered out, or a hold): there is no painted height to
	// compare, and a zero-row commit would report every pane as under-filled.
	if (deps.visibleRows === 0) return;
	/*
	 * THE FILL IS MEASURED ON THE NEXT FRAME, NEVER IN THIS COMMIT (architect job
	 * 2c7355d0a83d). `boxes()` reads `getComputedStyle` and
	 * `getBoundingClientRect` on the DOM this commit just wrote, which forces a
	 * full style recalc + layout of the fresh DOM INSIDE the click's own task -
	 * measured 87-141 ms of main-thread busy time after the click, before the
	 * browser could paint the conversation the reader clicked. The same fields,
	 * the same comparison, read a frame later with the layout that frame does
	 * anyway.
	 */
	deps.afterFrame(() => {
		const boxes = deps.boxes();
		if (boxes === null) return;
		/*
		 * The scroller's INNER box, not `clientHeight`: `clientHeight` includes the
		 * container's own padding (`p-4`), so a conversation that exactly fills the
		 * visible area would read as 32px short of it. Padding comes from the computed
		 * style rather than a constant because the collapsed pane is `p-0`. Guarded
		 * because a diagnostic must never be able to break a mount.
		 */
		const padding = boxes.paddingTop + boxes.paddingBottom;
		const inner = Number.isFinite(padding)
			? boxes.scrollerClientHeight - padding
			: boxes.scrollerClientHeight;
		deps.notePaint(target, token, {
			kind: "fills",
			fills: boxes.contentHeight >= inner,
		});
	});
}

/*
 * The app's one tracer. Guarded for non-DOM hosts (node tests import modules
 * that import this one) so that loading the module never throws.
 */
const hasDom = typeof window !== "undefined";

/**
 * Calls `callback` in the first task after the next rendering update (see the
 * `painted` stage above for why one rAF is not enough). The scheduling
 * primitives are parameters so the ordering is testable without a browser.
 * `MessageChannel` rather than `setTimeout(0)`: a posted message is not
 * subject to timer clamping, so it lands as soon as the frame's work is done.
 */
export function afterNextPaint(
	callback: () => void,
	requestFrame: (cb: () => void) => void,
	postTask: (cb: () => void) => void,
): void {
	requestFrame(() => postTask(callback));
}

const postMessageTask = (callback: () => void) => {
	const channel = new MessageChannel();
	channel.port1.onmessage = () => {
		channel.port1.close();
		callback();
	};
	channel.port2.postMessage(null);
};

export const openTrace: OpenTracer = createOpenTracer({
	now: () => performance.now(),
	nextFrame: (callback) => {
		if (
			hasDom &&
			typeof requestAnimationFrame === "function" &&
			typeof MessageChannel === "function"
		)
			afterNextPaint(
				callback,
				(cb) => requestAnimationFrame(() => cb()),
				postMessageTask,
			);
		else setTimeout(callback, 0);
	},
	nextTask: (callback) => {
		if (hasDom && typeof MessageChannel === "function")
			postMessageTask(callback);
		else setTimeout(callback, 0);
	},
	log: (line) => console.warn(line),
	setTimer: (callback, ms) => setTimeout(callback, ms),
	clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
});

/**
 * The `sendable` stage, observed from the store rather than written into it.
 *
 * Takes the store's three fields rather than importing the store, so this module
 * stays free of the store's dependency graph (it is imported by the stream hook
 * and the transcript, both hot paths). Called by `openConversation` and the
 * native entrance after `begin`, with the store's own `subscribe`.
 */
export function watchSendable(
	tracer: OpenTracer,
	token: number,
	read: () => {
		activeSessionId: string | null;
		activeDraftKey: string | null;
		validatingSessionId: string | null;
	},
	subscribe: (listener: () => void) => () => void,
): void {
	// Whether this switch's commit has been observed. `begin` runs BEFORE the
	// store write (so the click is the start), and until that write lands the
	// store is legitimately on the conversation being left.
	let sawTarget = false;
	const check = () => {
		const target = tracer.activeSessionId();
		// The trace this watcher belongs to ended (settled, superseded, timed
		// out); a later trace installs its own watcher. `onEnd` has already
		// unsubscribed, this only covers a notification already in flight.
		if (target === null || tracer.currentToken() !== token) return;
		const state = read();
		// A staged draft keeps `activeSessionId` (the store's `stageDraft` only
		// sets `activeDraftKey`), so the id alone would read "New chat over A"
		// as being on A: before this switch's commit that stamped a false
		// `sendable=0`, and a draft staged mid-load never ended the trace.
		if (state.activeSessionId !== target || state.activeDraftKey) {
			// The view moved off the target with no new open (a new open would
			// already have superseded this trace): New chat, a staged draft, the
			// store's own rollback.
			if (sawTarget) tracer.fail(target, "left");
			return;
		}
		sawTarget = true;
		// The store's own write for this switch, observed from outside it: this
		// listener runs synchronously inside `set`, so the stage is the commit.
		tracer.note(target, "store");
		// `openSession` commits the target and opens its window in ONE write, so
		// the first observation of the target already sees the window and this
		// waits for it to close. The native entrance's `setActiveSession` opens
		// no window, so it is sendable on commit - which is what the store says.
		if (state.validatingSessionId !== target) tracer.note(target, "sendable");
	};
	const unsubscribe = subscribe(check);
	tracer.onEnd(token, unsubscribe);
	check();
}
