import { Spinner } from "@shared/components/common/spinner";
import { Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	ChevronDown,
	Clock,
	Cpu,
	Info,
	SlidersHorizontal,
	Zap,
} from "lucide-react";
import {
	type FC,
	type ReactNode,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type {
	CanonicalFrontendState,
	CanonicalModel,
} from "../../../../../shared/desktop-session-contract";
import type { SlashCommandInvocation } from "../components/slash-submit";
import type {
	DraftPickerDestination,
	DraftResolution,
} from "../draft-selection";
import { ContextWheel } from "./context-wheel";
import type { ContextReading } from "./session-context";
import { contextReading, contextTooltipLines } from "./session-context";
import {
	type SessionCost,
	type SessionCostInput,
	type SpendChannelsReading,
	channelBreakdown,
	childBasisLine,
	costTooltip,
	sessionCost,
} from "./session-cost";
import {
	type DurationReading,
	durationReading,
	formatDuration,
} from "./session-duration";
import {
	READING_GAP,
	type ReadingDirection,
	durationFits as gapFitsDuration,
	inlineGap,
} from "./session-duration-fit";
import {
	bandReadings,
	effortDisplacementNote,
	effortDisplay,
	effortState,
	fastModeState,
	modelAccessIsInformational,
	modelAccessPresentation,
	modelAccessReading,
	modelIdentity,
	reconcileEffort,
} from "./session-model";

/**
 * The session status strip: model, reasoning effort, context and spend.
 *
 * ## Why this exists
 *
 * The terminal's status band has carried these four readings since it shipped,
 * and the desktop app carried none of them — so a user who learned to check
 * "how full is the window, what has this cost" at a glance had to open
 * `/context` and do arithmetic to get the same answer here. The readings are
 * the same facts from the same canonical stream; only the instrument differs.
 *
 * ## Where the numbers come from
 *
 * Nowhere in this file. Every value is computed by one of three sibling
 * modules — `session-cost.ts`, `session-context.ts`, `session-model.ts` —
 * each a documented port of a specific Python symbol, each asserted by
 * `scripts/session-status.test.mjs`. This component chooses layout, roles and
 * wording and owns no arithmetic, which is what keeps a second accumulation
 * from appearing the next time a surface wants a total.
 *
 * ## Why the clicks go through slash dispatch
 *
 * Each control dispatches `/model`, `/effort` or `/context` — the SAME command
 * the user could type, in the shape the dispatcher takes (a name and its args).
 * The picker
 * is then reached by the one path that already exists (composer -> dispatch ->
 * owner command -> `native_action` -> `picker-registry`), so the chip cannot
 * drift from the command: there is no second way to open a picker, and a
 * change to how `/model` presents is automatically a change to what this chip
 * does. A chip that mounted `ModelPicker` directly would have been a shorter
 * path and a second one.
 *
 * ## No local state
 *
 * Every reading is derived from the canonical frontend snapshot on each
 * render, and a click changes nothing here: the owner applies the command and
 * the next projection repaint shows the truth. This matches the pickers, and
 * it is why a failed `/model` cannot leave the strip claiming a model the
 * session is not running.
 *
 * ## Layout
 *
 * The readings sit INSIDE the composer's button row, between the working-directory
 * chip and the microphone — in the row's own free space, immediately left of the
 * controls whose session they describe. That row already carries attach, the
 * directory chip, the microphone and send, and this cluster is its smallest
 * element: `h-6 text-meta`, 12px glyphs against 32px (28px under 550px) buttons,
 * so they read as facts one step below the controls rather than as four more
 * buttons.
 *
 * The cluster is INLINE at every width, inside the composer's ONE control row
 * (design round 2, D21: "one control row, 32px, always one line, at every
 * width"). It never wraps and never paints under the controls: the model name
 * truncates to its floor, and the VALUE readings step out of the row on a
 * measured ladder when the column cannot hold them - duration first, then
 * effort, then cost, context last, which is the terminal band's own
 * `_DROP_LADDER` order. Issue #918 is the narrow half of that ladder; the
 * thresholds and the frames that derive them are in
 * `docs/evidence/composer-readings-shed/`.
 *
 * The ladder is a container query on `@container/chatcol`, not a viewport
 * breakpoint, because what narrows is the column; effort, cost and context are
 * also stated on the STATE as well as the width, because a third control box
 * costs the row 36px and no container query can see a sibling appear (issue
 * #788). The duration reading is NOT on this ladder: it is measured against the
 * row's own free gap (see its comment).
 *
 * Nothing else yields, and nothing is compacted: a truncated value reading
 * (`≥$0.0…`, `52.5%/40…`) would be a false or unverifiable claim (§ 8), so a
 * value reading is either whole or absent. Only the model name truncates,
 * because it is the one item with unbounded length and the one whose full
 * value the tooltip already carries — and it is floored, so a truncated name
 * still names something.
 */

export type SessionStatusStripProps = {
	/** The dock keeps pickers in the editor and measurements on the shelf. */
	composerPickerHost?: HTMLDivElement | null;
	/**
	 * The canonical snapshot. `null` while the stream is connecting, which
	 * renders nothing — an empty strip is honest about a session that has not
	 * reported yet, where a strip full of dashes would be four claims.
	 */
	frontend: CanonicalFrontendState | null | undefined;
	/**
	 * Run a slash command exactly as typing it would. Absent on a surface with
	 * no dispatcher (an older backend with commands disabled), which renders
	 * every reading as a plain label rather than a control that cannot succeed.
	 *
	 * The argument is a `SlashCommandInvocation`, not a line: the dispatcher no
	 * longer parses text (see `slash-dispatch.ts`).
	 */
	onCommand?: (
		invocation: SlashCommandInvocation,
		anchor?: HTMLElement,
	) => void;
	/**
	 * The effort rungs `/effort` will accept, or `undefined` while unknown.
	 *
	 * Passed in rather than queried here so this component stays a pure
	 * projection of state it is handed — the same reason it holds no optimistic
	 * local state. See `reconcileEffort` for why the picker's list wins over the
	 * stream's on adjustability, and why pending is not the same as empty.
	 */
	effortEntities?: readonly unknown[];
	/**
	 * A model the user just chose, not yet confirmed by the owner.
	 *
	 * Passed in, not read off `frontend`: the paint is the session handle's, and
	 * this component must not be the thing that decides what "confirmed" means
	 * (the handle drops the paint when an authoritative frame names the model).
	 * While it is set the model reading is drawn as PENDING — dim, with the
	 * spinner the dialog shows for the same state, because a colour step plus a
	 * hover-only tooltip is a cue the user has to have been taught (UX U3).
	 */
	pendingModel?: CanonicalModel | null;
	/**
	 * An effort level the user just chose that a durable settings intent is
	 * still applying (`features.settings_intents`), or null. The effort reading
	 * names it at once and is drawn pending, like `pendingModel`. Never set
	 * without the capability.
	 */
	pendingEffort?: string | null;
	/*
	 * The pending model is a durable intent the server has QUEUED for the
	 * session's next step (`queued_next_step`), not one it is applying now
	 * (design D2 / UX U5). The reading then takes the waiting register - a
	 * static clock and the chip's own "applies at the next step" sentence -
	 * so the band and the chip line never state two different things.
	 */
	pendingModelQueued?: boolean;
	/**
	 * Whether this is a NEW conversation's draft — a pane with no session yet.
	 *
	 * TOLD, never inferred. `onCommand === undefined` already means a backend
	 * whose command surface is off, and the two states need different sentences
	 * for different reasons; one missing prop cannot carry two meanings (R22).
	 *
	 * A draft renders the identity the FIRST turn will use — from the same
	 * backend resolution a session gets (`sessions.preview`) — as three inert
	 * readings: model, effort where the spec carries a ladder, and an empty
	 * context ring. No spend: nothing has been sent, and both `$0.00` and `$—`
	 * would be claims (R19).
	 */
	draft?: boolean;
	/**
	 * Where a draft's resolution IS, while it has no reading of its own.
	 *
	 * Two states the pane used to render as a third: `pending` while
	 * `sessions.preview` is in flight and `failed` once it has errored, neither of
	 * which is "the backend resolved a spec that names no model". Handed in by the
	 * pane from its own query, so the strip never infers a resolution state from
	 * an absent value — the same rule `draft` itself is told under (UX U3).
	 *
	 * `failed` carries the retry, because the query is `retry: false`: nothing else
	 * on the pane will ever ask again, and a resolution that failed silently stayed
	 * failed until the user left and re-entered the pane.
	 */
	draftResolution?: DraftResolution;
	/**
	 * Open the picker for a reading on a DRAFT pane, whose pick becomes the first
	 * turn's model or effort instead of a session's.
	 *
	 * A separate prop from `onCommand`, and only two destinations ever arrive
	 * here, because a draft is not a session with a dispatcher: `/model` and
	 * `/effort` are owner commands that need a session to address, and the context
	 * breakdown has no pre-session answer at all. Handing this callback to the
	 * whole cluster would make the context reading offer a breakdown of a window
	 * that has not been measured (R19/R21).
	 *
	 * Present only when the backend advertises the draft-selection capability AND
	 * has its command surface on; absent, every reading keeps the inert form and
	 * the fact-plus-reason copy it has today (R20). Never both this and a
	 * `frontend` that came off the canonical stream: a draft pane has no session.
	 */
	onOpenDraftPicker?: (
		destination: DraftPickerDestination,
		anchor?: HTMLElement,
	) => void;
	/**
	 * These readings are the last ones the session reported, held across a
	 * transient stream gap; see `CanonicalSessionView["heldFrontend"]`.
	 *
	 * TOLD, never inferred, and for the reason `draft` is told: a strip handed the
	 * held snapshot and a strip handed a live one receive the same `frontend`
	 * shape, and which one it is is a fact only the handle holds. Inferring it
	 * here — from a `status` this component never receives, or from a null
	 * `frontend` — would be this component deciding what "held" means.
	 *
	 * IT MARKS, IT DOES NOT HIDE. Every reading still renders, because the whole
	 * point of holding them is that the reader keeps the model, the effort, the
	 * context window and the spend they were last told instead of watching four
	 * blanks come and go. What this buys is that none of them is presented as
	 * current: each carries `LAST_READING_NOTE` in its accessible sentence and in
	 * its tooltip, and the cluster is marked in the DOM so a frame or a probe can
	 * ask the question without reading the copy.
	 */
	held?: boolean;
	/**
	 * The CONTEXT reading alone was carried from before a cold/attaching
	 * snapshot, while the rest of the cluster is live.
	 *
	 * WHY THIS IS NOT `held`. `held` is the whole cluster's transport hold: it
	 * means `frontend` is null and every reading came off the last snapshot. A
	 * cold/attaching snapshot is different — the snapshot HAS landed, so the
	 * model, the timer and the cost are live again, while its occupancy is the
	 * durable journal's (the length at an earlier message). The number is
	 * therefore real but not current, and the context sentence must not call it
	 * "Measured now". Scoped to one reading on purpose: marking the cluster would
	 * be false about the other four (design round 1, D1).
	 */
	contextHeld?: boolean;
	/**
	 * These readings are not merely absent - they were PAINTED and then dropped,
	 * because the stream spent its retry budget while holding them (task-17, U4).
	 *
	 * Told, never inferred, for the reason `held` is told: "no `frontend`" is
	 * true both here and for a pane that never received a page, and only the
	 * first is a state where a reader has just watched four values disappear.
	 * The pane owns the distinction (it remembers which sessions have painted
	 * readings); all this flag asks is whether to leave ONE sentence where the
	 * strip was - `READINGS_DROPPED_NOTE` - instead of rendering nothing.
	 */
	readingsDropped?: boolean;
	/**
	 * Whether the composer's controls group is drawing a THIRD box beside the
	 * two fixed slots while this strip renders: true only while a dictation is
	 * recording, when `[Insert][Cancel][Send recording]` is 104px (92px in the
	 * small view) instead of the 68px (60px) `[mic][Send | Stop]` pair.
	 *
	 * TOLD, never inferred, for the reason `held` and `readingsDropped` are told
	 * rather than derived here: the group's composition is the row's fact, and a
	 * strip that guessed it from its own props would be a second authority for
	 * what the row draws.
	 *
	 * WHY IT EXISTS (issue #788). The three width ladders (effort, cost, context)
	 * are container queries, and a container query can see the column narrow but
	 * not a SIBLING grow. Their 750 / 705 / 640 thresholds were derived against the
	 * 68px pair; a running turn no longer grows the group (Stop stands in Send's
	 * own slot), so only a live recording needs the 780 / 740 / 675 arms. Because
	 * the composer box is capped at `--lo-chat-measure` the row does not grow with
	 * the column, so no wider band exists that would fit.
	 *
	 * THE DURATION IS NOT ONE OF ITS READERS. Its fit is measured against the
	 * row's real free gap (`data-lo-composer-controls`), so this flag is the
	 * three value ladders' input and only theirs.
	 */
	controlsThirdBox?: boolean;
	/*
	 * THE ROW'S OTHER HALF, BY CONTRACT. The duration reading's visibility is
	 * measured against the composer's controls group, which is the strip's own
	 * sibling inside one row. A surface that renders this strip inside a row is
	 * contracted to put `data-lo-composer-controls` on that group; without the
	 * marker the measurement stands down and the reading stays VISIBLE (never
	 * hidden on a missing anchor), so a forgotten marker degrades to the reading
	 * being drawn rather than to the defect this change removed.
	 */
	/**
	 * Whether the backend advertises `features.cost_channels` — the gate for the
	 * published per-channel spend (the cost-channels project's wire object).
	 *
	 * TOLD, never queried here, and told for the reason `held` and `draft` are:
	 * this component calls no query hooks — it renders in stories AND in the
	 * Node `renderToStaticMarkup` harness (`composer-readings.test.mjs`), which
	 * has no query client — so the capability is the pane's fact, read once by
	 * the pane from `useDesktopCapabilities` and passed down.
	 *
	 * False/absent keeps TODAY's rendering exactly: the legacy inference-only
	 * port in `session-cost.ts`. When true AND the snapshot carries a usable
	 * `spend_channels` object, the spend reading shows the backend's PUBLISHED
	 * grand total (never a locally re-summed one) and its tooltip carries the
	 * by-channel breakdown; `session-cost.ts` owns both rules, including the
	 * fallback to legacy for a malformed or future-version object.
	 */
	costChannels?: boolean;
	/**
	 * This frontend MEASURES NO CONTEXT, so the context reading is withheld.
	 *
	 * The child composer shapes `child_status` as a `CanonicalFrontendState`
	 * (`childStatusFrontend`), and that payload carries no `context_tokens` or
	 * `context_window` by design (§ 3.5): rendered, the ring sat at `no-reading`
	 * for ever and its click dispatched `/context`, which has no child route — a
	 * 35 px band for one inert control (design round 1, D2). Told, never
	 * inferred from null tokens: a parent session's frame is null too before its
	 * first reading, and THAT ring is a promise the next frame keeps.
	 *
	 * In the composer dock, a strip whose band would otherwise be empty (no
	 * access note, spend or duration) marks itself `data-lo-session-strip-bandless`
	 * so the shelf can collapse (`index.css`); the model/effort pickers are
	 * portaled into the control row either way.
	 */
	withholdContext?: boolean;
	/** A host with a context reading but no scoped breakdown command. */
	contextReadOnly?: boolean;
	/** Job elapsed time, including a known zero. Undefined keeps session active time. */
	jobDuration?: DurationReading | null;
	className?: string;
};

/**
 * One reading's box, shared by the button and the label forms so they differ
 * only where they are meant to.
 *
 * `h-6` and `text-meta`: this is metadata about the session, one step below
 * the composer's own controls, and § 4 reserves `meta` for exactly that. It is
 * deliberately smaller than the 28px control floor the icon ramp assumes,
 * which is why the glyphs here are 12px.
 *
 * No border and no fill at rest. § 5: "when a panel feels busy, the fix is
 * almost always removing a border or a background". Four bounded chips above
 * the composer's own bounded box is three boxes too many, so these read as
 * text until you reach for one.
 */
const READING_BOX =
	"inline-flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-meta";

/**
 * The readings' control box, and the interactive form of it.
 *
 * Two paragraphs were stacked here and are merged because they are one argument:
 * the box's own rules, and the fact that a second chip species now shares it.
 * Read as two, a reader could take the first as still standing alone and the
 * second as an amendment to it (agent review, round 1, N1).
 *
 * Hover is a colour step and nothing else - no lift, no scale (§ 5).
 * `cursor-pointer` follows the working-directory chip's rule: a control that
 * opens a menu takes the pointer, an inert row does not. No border and no fill at
 * rest (§ 5.1): four bounded chips above the composer's own bounded box is three
 * boxes too many, so these read as text until you reach for one.
 *
 * EXPORTED because `docs/composer-status-tabs.md` § 5.1 fixes the composer's plan
 * count as "the readings' own control", and a restated class string is how two
 * chips over one box drift into two hover grounds and two focus offsets. The name
 * stays the readings' because that is where the box was authored; what is shared
 * is the box, not the readings.
 */
export const READING_BUTTON = cn(
	READING_BOX,
	"cursor-pointer text-ink-muted transition-colors duration-fast ease-out-quart",
	/*
	 * The hover is a NEUTRAL ink wash - a brightening on dark, a darkening on light -
	 * the vocabulary of the composer's own utility buttons (`COMPOSER_UTILITY_BUTTON`
	 * in `message-input.tsx`), not the accent wash. Every chip of this species sits
	 * on the composer (the Model/Effort/Approvals triggers in its rail, the
	 * status-row chips above it), and a tinted hover on the neutral writing well
	 * read as "coloured" beside the `+` button's neutral one on Tokyo Night
	 * (operator, 2026-11-27). Ink steps in the mode's own direction on every
	 * palette, so no per-theme value is needed. 6% rather than the `+` button's
	 * 8%: unlike that icon, this label lifts to `ink` on the wash, and 8% put
	 * ayuDark's `ink` at 6.83:1, under its 7:1 floor; `contrast-contract.mjs`
	 * ("THE COMPOSER CHIPS' NEUTRAL HOVER") reads this class back and holds it.
	 */
	"hover:bg-ink/6 hover:text-ink",
	// Focus is the base layer's `:focus-visible` outline. Offset pulled in to
	// 1px like the app's other dense controls, since a 2px ring at 2px offset
	// on a 24px control bleeds into its neighbours.
	"focus-visible:outline-offset-1!",
);

/**
 * The inert form, for a reading with nothing to open.
 *
 * EXPORTED beside `READING_BUTTON` and for the same reason: it is the one box a
 * chip on the composer's status row wears when the chip states a fact rather
 * than opening something, and a restated class string is how the loop chip below
 * would drift into a second readout ink and a second cursor rule
 * (`docs/composer-status-tabs.md` § 6.1). The name stays the readings' because
 * that is where the box was authored; what is shared is the box.
 */
export const READING_LABEL = cn(READING_BOX, "cursor-default text-ink-dim");

/**
 * A snapshot that has measured nothing, for a pane that has no snapshot yet.
 *
 * `sessionCost` reads only these five fields, and this is what its own "nothing
 * has been spent" answer is made of - the same one a resolved draft gets from
 * the preview's zeros, so a pending or failed pane's spend segment is absent
 * for the same reason rather than by a second rule.
 */
/*
 * THE SHED LADDER'S RUNGS, one per (third control box, borrowed-access note)
 * state. Each value is a fit point measured on the fullest fixture plus the
 * smallest 5px step that clears it
 * (`docs/evidence/composer-readings-shed/README.md` §4; the access columns are
 * §8). Two in-flow items change what the row must hold, and no container query
 * can see either appear, so the state has to name them:
 *  - the third (recording) control box costs 36px (issue #788);
 *  - the borrowed-access `i` readout (PR #1871) costs 26px: its 22px box plus
 *    the cluster's 4px gap. It never sheds itself — it is the one reading that
 *    says whose credentials this session spends — so the value readings give way
 *    26px sooner instead, exactly as they do for the Stop box.
 * The class strings are literal so Tailwind's scanner emits every one.
 */
type RungState = "two" | "three" | "twoAccess" | "threeAccess";
const rungState = (thirdBox: boolean, access: boolean): RungState =>
	thirdBox ? (access ? "threeAccess" : "three") : access ? "twoAccess" : "two";
const SHED_RUNGS: Record<
	"effort" | "cost" | "context",
	Record<RungState, string>
> = {
	effort: {
		two: "@max-[750px]/chatcol:hidden",
		three: "@max-[780px]/chatcol:hidden",
		twoAccess: "@max-[775px]/chatcol:hidden",
		threeAccess: "@max-[810px]/chatcol:hidden",
	},
	cost: {
		two: "@max-[705px]/chatcol:hidden",
		three: "@max-[740px]/chatcol:hidden",
		twoAccess: "@max-[730px]/chatcol:hidden",
		threeAccess: "@max-[765px]/chatcol:hidden",
	},
	context: {
		two: "@max-[640px]/chatcol:hidden",
		three: "@max-[675px]/chatcol:hidden",
		twoAccess: "@max-[660px]/chatcol:hidden",
		threeAccess: "@max-[695px]/chatcol:hidden",
	},
};

const NO_SPEND: SessionCostInput = {
	cumulative_parent_cost: null,
	child_costs: null,
	subagent_cost: null,
	subagent_cost_knowledge: null,
	cost_knowledge: "unknown",
};

/** The duration reading ticks at 1Hz because it shows whole seconds. */
const CLOCK_MS = 1000;

/**
 * Seconds of active time, banked plus the turn currently in flight, re-read
 * once a second while a turn is running.
 *
 * The shape is `tool-row.tsx`'s `useRunningElapsed`, for its reasons: seeded
 * SYNCHRONOUSLY so a session attached mid-turn shows true elapsed rather than
 * restarting at `0s`, and the interval exists only while something is actually
 * running, so an idle composer holds zero timers.
 *
 * Why the cell owns a clock at all, when this component holds no other local
 * state: the canonical stream does not repaint at 1 Hz — that is why the app
 * has a row clock in the first place — so a stream-only reading would FREEZE
 * during a quiet tool call, which is a lie about a running session. What is
 * local here is the clock, not the reading: `banked` only ever comes from the
 * snapshot and the open edge is re-derived from the canonical epoch on every
 * tick, so attaching mid-turn cannot double-count and nothing is optimistically
 * written.
 */
function readFormattedDuration(
	banked: number,
	startedAt: number | null,
): string {
	const seconds =
		startedAt === null
			? banked
			: banked + Math.max(0, (Date.now() - startedAt) / 1000);
	return formatDuration(seconds);
}

/**
 * Isolated 1 Hz active-time cell storing the formatted string so ticks only
 * re-render this leaf (and bail out when the formatted label is unchanged)
 * instead of re-rendering the entire 1,200-line `SessionStatusStrip`.
 */
const LiveDurationText: FC<{
	banked: number;
	startedAt: number | null;
	isJobDuration: boolean;
	held: boolean;
	onTextChange?: () => void;
}> = memo(({ banked, startedAt, isJobDuration, held, onTextChange }) => {
	const locale = useI18nLocale();
	const [liveDurationText, setLiveDurationText] = useState(() =>
		readFormattedDuration(banked, startedAt),
	);
	useEffect(() => {
		// Re-format active clocks immediately when the active locale changes.
		void locale;
		if (startedAt === null) {
			return;
		}
		const tick = () => {
			const next = readFormattedDuration(banked, startedAt);
			setLiveDurationText((prev) => (prev === next ? prev : next));
		};
		tick();
		const timer = window.setInterval(tick, CLOCK_MS);
		return () => window.clearInterval(timer);
	}, [banked, startedAt, locale]);
	// Idle sessions format directly in render so locale switches repaint with
	// zero frame lag instead of waiting on an effect pass.
	const durationText =
		startedAt === null ? formatDuration(banked) : liveDurationText;

	// Re-check duration fit before paint when the formatted label changes width.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `durationText` is the trigger so width changes re-measure before paint.
	useLayoutEffect(() => {
		onTextChange?.();
	}, [durationText, onTextChange]);

	return (
		<Reading
			label={
				isJobDuration
					? durationText
					: t("ui.chat.session_status.active_time_aria", {
							duration: durationText,
							explanation: t("ui.chat.session_status.duration_explanation"),
						})
			}
			tooltip={
				<TooltipLines
					lines={
						isJobDuration
							? [durationText]
							: [durationText, durationExplanation()]
					}
				/>
			}
			// Inert, like the spend beside it and like the band's own: it
			// opens nothing, and this is the reading the band ranks least
			// actionable. A readout rather than a disabled button for the
			// same reason the cost is one - there is no picker for it to be
			// unavailable FOR.
			readout
			held={held}
		>
			{/*
			 * `tabular-nums`: the digits change once a second, and a
			 * proportional `1` would shift the reading's width under the
			 * reader as the number ticks.
			 */}
			<span className="font-mono text-mono-sm tabular-nums">
				{durationText}
			</span>
		</Reading>
	);
});

/**
 * What a reading says when it is drawn from the HELD snapshot rather than from
 * a live stream.
 *
 * WHY IT IS NOT THE WORD "RECONNECTING". The transcript already paints that word
 * for this whole state, and a second copy of it here would be the same claim
 * twice — the strip's job is the other half: saying WHICH readings those are,
 * i.e. that this value is the last one the session reported and nothing has
 * refreshed it since. The reconnect itself stays the pane's statement, which is
 * what R2 requires.
 *
 * AND WHERE THAT STATEMENT IS, exactly, is why this component needs a mark of
 * its own rather than leaning on it. The transcript's line sits immediately above
 * the composer for a conversation SHORTER than its viewport, and is scrolled out
 * of sight for a longer one: design round 1 measured it 4,808px above the reading
 * position and hit-tested it in 0 of 713 held samples. The earlier revision of
 * this comment said "four lines above the composer", which is the short case
 * stated as the general one — the case the operator is least likely to be
 * mid-work in.
 *
 * THE SMALLEST MARK THAT READS CORRECTLY, and the reason it is a clause rather
 * than a badge: the cluster is four readings inside the composer's button row,
 * and any visible badge would cost geometry in a row that already has a
 * measured 750px wrap rule and a 56px floor for the model name (design round
 * 1.5, D9). A clause carried in each reading's accessible sentence and its
 * tooltip costs no layout at all, reaches both a screen reader and a pointer,
 * and lives in the same place as every other qualification this component
 * makes about a value (see `modelReason`, `costTooltip`, `contextTooltipLines`).
 */
export const LAST_READING_NOTE = () =>
	t("ui.chat.session_status.last_reading_note");

/**
 * The sentence that stands where the readings were, when the stream spent its
 * retry budget and the held readings were dropped (task-17, U4).
 *
 * WHY IT EXISTS: the terminal arms clear `heldFrontend` on purpose (`the one
 * thing still claiming to describe a live stream`), but the strip then vanished
 * with no word of its own - the failure notice speaks for the STREAM, and the
 * reader who was watching `20.3%/1M` and `$0.515` saw them go with nothing
 * saying the READINGS had been let go. It is a sentence in this module rather
 * than in the pane for the same reason `LAST_READING_NOTE` is: the register
 * belongs to the readings, whichever state they are in.
 *
 * "Dropped" rather than "gone" or "unavailable": it states what the app did
 * (it stopped holding them), not what the numbers became - nothing measured
 * them again, so anything stronger would be a claim nobody observed (R21).
 */
/** The working-time readout's tooltip line; see `session-duration.ts` for why it lives here. */
const durationExplanation = (): string =>
	t("ui.chat.session_spend.duration_explanation");

export const readingsDroppedNote = (): string =>
	t("ui.chat.session_readout.strip.readings_dropped");

/**
 * The fast badge's sentence, carried by the model chip's ONE tooltip.
 *
 * WHY IT IS NOT A TOOLTIP OF THE BOLT'S OWN (operator request, 2026-09-29:
 * "Tooltip content 'Fast mode on'"): the badge lives INSIDE the chip's button,
 * and a second Radix tooltip trigger nested in a first is a second interactive
 * affordance inside the button — the defect `org-origin-badge.tsx` already
 * records for this class. It is also measurably wrong here: Radix opens a
 * trigger on `pointermove`, which BUBBLES, so hovering the bolt would open the
 * chip's panel AND the bolt's, two panels for one pointer. The sentence
 * therefore rides the chip's existing panel as its own line whenever the badge
 * shows, and the chip's aria-label carries a lowercased clause of the same
 * fact — one trigger, one panel, both registers truthful. Exported so the
 * rendered-markup test can pin the exact string (`composer-readings.test.mjs`).
 */
export const fastModeOnNote = (): string =>
	t("ui.chat.session_readout.strip.fast_mode_on");

/**
 * How wide the channel variant's tooltip is allowed to be.
 *
 * The primitive's 256 px measure wrapped every breakdown row onto two lines
 * with its amount orphaned behind a dangling dash (measured: 34.8 px per row;
 * design round 1, D3). 24 rem leaves the longest fixture name
 * (`Inference · anthropic/claude-sonnet-5-5`) and its amount on ONE line with
 * room for the unbroken API-equivalent qualifier (payment-basis D1); every other
 * tooltip in the app keeps the primitive's own measure.
 */
const CHANNEL_TOOLTIP_WIDTH = "max-w-[24rem]";
const API_EQUIVALENT_UNIT =
	/(\(API-equivalent(?:, not charged)?\)|API-equivalent)/gi;

/** Keep the honesty qualifier intact at native tooltip widths, without shrinking type. */
function basisTooltipText(text: string | null): ReactNode {
	return text?.split(API_EQUIVALENT_UNIT).map((part, index) =>
		index % 2 === 1 ? (
			<span key={`${index}:${part}`} className="whitespace-nowrap">
				{part}
			</span>
		) : (
			part
		),
	);
}

/**
 * The channel variant of the spend tooltip: the published breakdown, then the
 * per-record rows.
 *
 * WHY ITS OWN BODY rather than `TooltipLines`: the flat-line form mushed four
 * registers — machine figure, prose, the by-basis composition and the rows —
 * into one run of muted 12 px lines, and every row wrapped. Here the figure
 * stays the mono machine voice, the prose explains, and each row is a grid: the
 * name left, its money right-aligned mono so a column of money can be scanned,
 * the basis word dropping to a dim second line where it reads as a qualifier
 * rather than as part of the name (design round 1, D3/D10).
 *
 * The order is the design's (§7.1): figure, sentence, the COMPACT by-agent
 * block (parent vs subagents — the two-view crossing the old body could not
 * show), a hairline rule, the by-source rows with each entry's own basis
 * markers, the explanatory note lines, the composition summary, and the
 * per-record rows last, unchanged. The rule is the visible carrier of "two
 * views, never added together" (design round 1, D1); see its own comment.
 * The two blocks are two views of ONE total, never added
 * together, and the entries are listed in the backend's published order —
 * this body sorts nothing.
 *
 * An object without a breakdown renders EXACTLY the body this component had
 * before the section existed: every new block is empty for it, and its plan
 * gloss (which the vocabulary's note replaces on the new path) still renders
 * in its old place under the sentence. That byte-identical legacy path is the
 * fallback matrix's first row — old producers keep their rendering until they
 * are upgraded, in either direction.
 *
 * The by-agent block is deliberately the compact one: label and money, no
 * marker line, because its two entries are a summary of the split (the same
 * money carries its markers on the source rows, where the categories live).
 * The design round may ask for markers here; the data already carries them.
 */
const ChannelTooltipBody: FC<{
	cost: SessionCost;
	reading: SpendChannelsReading;
}> = ({ cost, reading }) => {
	const breakdown = channelBreakdown(reading);
	return (
		<span className="flex flex-col gap-1">
			<span className="font-mono text-mono-sm text-ink">{cost.text}</span>
			<span className="text-ink-muted">{costTooltip(cost)}</span>
			{!breakdown.byAgent.some((entry) => entry.channel === "subagents") &&
				childBasisLine(reading) && (
					<span className="text-ink-muted">
						{basisTooltipText(childBasisLine(reading))}
					</span>
				)}
			{breakdown.planClause && (
				<span className="text-ink-muted">
					{basisTooltipText(breakdown.planClause)}
				</span>
			)}
			{/*
			 * The agent split (parent vs subagents): one line per entry, no
			 * marker line — see the compact-block note above.
			 */}
			{breakdown.byAgent.length > 0 && (
				<span className="mt-1 flex flex-col gap-1">
					{breakdown.byAgent.map((entry, index) => (
						<span
							key={`${index}:${entry.channel}`}
							className="flex items-baseline justify-between gap-3"
						>
							<span className="min-w-0">{entry.name}</span>
							<span className="shrink-0 font-mono text-mono-sm">
								{basisTooltipText(
									entry.channel === "subagents"
										? (childBasisLine(reading)?.replace(/^Subagents /, "") ??
												entry.amount)
										: entry.amount,
								)}
							</span>
						</span>
					))}
				</span>
			)}
			{/*
			 * The two partitions are two VIEWS of one total, never summands — and
			 * both reconcile to the head figure on their own, so a reader who adds
			 * every row gets twice the total. §4.7's "do not add them together"
			 * needs an on-screen carrier (design round 1, D1): this hairline is
			 * it, decorative rather than a control boundary (branding § hairline
			 * vs border-control) and hidden from the accessibility tree, where the
			 * two lists' own entries carry the meaning instead. The flex gap plus
			 * the rule's own margin gives it air on both sides; the boundary reads
			 * ~20 px against the 13 px entry rhythm. Rendered only when both lists
			 * are present — a rule between a list and nothing is furniture.
			 */}
			{breakdown.byAgent.length > 0 && breakdown.bySource.length > 0 && (
				<span aria-hidden="true" className="mt-1 border-t border-hairline" />
			)}
			{/*
			 * The by-source entries: the published rows' own grid, each with its
			 * entry-level basis markers on the dim second line — the per-entry
			 * basis honesty this section exists for.
			 */}
			{breakdown.bySource.length > 0 && (
				<span className="mt-1 flex flex-col gap-1.5">
					{breakdown.bySource.map((entry, index) => (
						<span key={`${index}:${entry.channel}`} className="flex flex-col">
							<span className="flex items-baseline justify-between gap-3">
								<span className="min-w-0">{entry.name}</span>
								<span className="shrink-0 font-mono text-mono-sm">
									{entry.amount}
								</span>
							</span>
							{entry.markers && (
								<span className="text-ink-dim text-meta-sm">
									{basisTooltipText(entry.markers)}
								</span>
							)}
						</span>
					))}
				</span>
			)}
			{/*
			 * The explanatory notes: core's own sentence(s), rendered when (and
			 * only when) money under a noted basis is present. A paygo-only
			 * session renders none — the pass an API-key user must get.
			 */}
			{breakdown.notes.map((note, index) => (
				<span key={`${index}:${note}`} className="text-ink-muted">
					{note}
				</span>
			))}
			{/*
			 * The composition gets its own step (design round 1, D2): at the flex
			 * gap alone the note above and this line read as one 5-line muted
			 * paragraph, and the subscription caveat read as the composition's
			 * opening clause rather than its own statement.
			 */}
			{breakdown.summary && (
				<span className="mt-1 text-ink-muted">
					{basisTooltipText(breakdown.summary)}
				</span>
			)}
			{/*
			 * The rows are their own group, spaced off the prose above so the
			 * three registers read as three (D3). The key carries the index
			 * because two published rows may share a name (the same model on
			 * two units, say) — the object has no client-side id.
			 */}
			{breakdown.rows.length > 0 && (
				<span className="mt-1 flex flex-col gap-1.5">
					{breakdown.rows.map((row, index) => (
						<span key={`${index}:${row.name}`} className="flex flex-col">
							<span className="flex items-baseline justify-between gap-3">
								<span className="min-w-0">{row.name}</span>
								<span className="shrink-0 font-mono text-mono-sm">
									{row.amount}
								</span>
							</span>
							{row.basis && (
								<span className="text-ink-dim text-meta-sm">{row.basis}</span>
							)}
						</span>
					))}
				</span>
			)}
		</span>
	);
};

/**
 * One reading, as a button when it can be opened and a label when it cannot.
 *
 * The two forms are one component so a reading that loses its picker (a model
 * with no effort ladder, a backend with commands off) changes affordance
 * without changing place, weight or spacing.
 */
const Reading: FC<{
	tooltip: ReactNode;
	label: string;
	onOpen?: (origin?: HTMLElement) => void;
	picker?: "model" | "effort";
	/**
	 * A reading that has no action in ANY state, on any backend, in any session.
	 *
	 * The label form is still a `button` with `aria-disabled`, because a control
	 * that cannot be used right now is exactly that - it takes the pointer and it
	 * takes focus, and its tooltip explains why it cannot open. The spend reading
	 * is not that: it has no picker to lose, so calling it an unavailable button
	 * invents an action that never exists and a screen reader relays the spend
	 * figure as "button, dimmed" (UX round 1, U5). A focusable `span` says the
	 * same thing without the false affordance, and keeps the tooltip reachable
	 * from the keyboard, which is the property `aria-disabled` exists to protect
	 * here (§ 6).
	 */
	readout?: boolean;
	/**
	 * This reading is drawn from the held snapshot; see
	 * `SessionStatusStripProps["held"]`.
	 *
	 * PER READING rather than once for the cluster, even though every reading in
	 * a held strip is held: the two readings that come off `sessions.preview` on
	 * a DRAFT (the unresolved model, and the resolution itself) are NOT read from
	 * the canonical stream and would be mislabelled by a rule stated for the
	 * cluster. Five of the seven readings are the session's, and each says so.
	 */
	held?: boolean;
	children: ReactNode;
	className?: string;
	/**
	 * Applied to the TOOLTIP PANEL rather than to the trigger.
	 *
	 * The primitive caps every panel at `max-w-64`; the channel breakdown needs
	 * a wider measure so its rows do not wrap (see `CHANNEL_TOOLTIP_WIDTH`).
	 * Passed through rather than forked because the primitive already owns the
	 * panel's chrome and `cn` (tailwind-merge) resolves the width override.
	 */
	tooltipClassName?: string;
}> = ({
	tooltip,
	label,
	onOpen,
	picker,
	readout = false,
	held = false,
	children,
	className,
	tooltipClassName,
}) => {
	/*
	 * The mark, in both registers this component speaks: the accessible name,
	 * which is the whole reading for a screen reader, and the tooltip body, which
	 * is where a pointer reader gets it. `aria-label` alone would leave the
	 * qualification behind a hover for everyone else, and a tooltip alone would
	 * leave a screen reader hearing a value with no provenance.
	 */
	/*
	 * THE ACCESSIBLE NAME IS THE READING'S OWN, held or not (design round 1, D4).
	 * The provenance clause used to be appended here, which put the same sentence
	 * in four accessible names and made a picked-but-unconfirmed reading announce
	 * two qualifications in one breath (UX round 1, U2). The CLUSTER states it
	 * once now -- see the group name in the strip below -- and the tooltip keeps
	 * the clause per reading, so a pointer reader and a screen reader are both
	 * told, each once.
	 */
	const spoken = label;
	const body = held ? (
		// Nested rather than flattened into `TooltipLines`: the call sites own
		// their own lines (some set `mono`, some build theirs from a model), and a
		// component that rewrote them would be a second authority for copy it does
		// not have. The extra column level is the tooltip's own `gap-0.5`.
		<span className="flex flex-col gap-0.5">
			{tooltip}
			<span className="text-ink-muted">{LAST_READING_NOTE()}</span>
		</span>
	) : (
		tooltip
	);
	const PickerIcon = picker === "model" ? Cpu : SlidersHorizontal;
	return onOpen ? (
		<Tooltip
			content={body}
			className={cn(tooltipClassName, picker && "composer-dock-tooltip")}
		>
			<button
				type="button"
				onClick={(event) => onOpen(picker ? event.currentTarget : undefined)}
				aria-label={spoken}
				aria-haspopup={picker ? "dialog" : undefined}
				data-composer-picker={picker}
				className={cn(READING_BUTTON, className)}
			>
				{picker && (
					<PickerIcon
						aria-hidden="true"
						className="size-3.5 shrink-0 text-ink-dim @max-[620px]/chatcol:hidden"
					/>
				)}
				{children}
				{picker && (
					<ChevronDown
						aria-hidden="true"
						className="size-3 shrink-0 text-ink-dim"
					/>
				)}
			</button>
		</Tooltip>
	) : readout ? (
		<Tooltip content={body} className={tooltipClassName}>
			<span
				/* The tab stop is deliberate: it keeps the tooltip reachable from the
				   keyboard (see the prop's own note). The rule's remedy - dropping it -
				   is what this reading had before: a `button` announced as an
				   unavailable action. */
				/* biome-ignore lint/a11y/noNoninteractiveTabindex: a focusable readout is the honest form for a reading that can never open */
				tabIndex={0}
				aria-label={spoken}
				className={cn(READING_LABEL, className)}
			>
				{children}
			</span>
		</Tooltip>
	) : (
		<Tooltip content={body} className={tooltipClassName}>
			{/*
			 * A real `button` with `aria-disabled`, following the read-only
			 * working-directory chip rather than inventing a second idiom for the
			 * same situation (see `directory-indicator.tsx`'s read-only branch).
			 *
			 * `aria-disabled` rather than `disabled`: the element stays focusable,
			 * so a keyboard user can still reach the tooltip — which matters more
			 * here than on most controls, because the tooltip carries the WHOLE
			 * reading and the visible text is an abbreviation of it. The real
			 * attribute would take it out of the tab order and strand the
			 * explanation behind a pointer.
			 *
			 * No hover step, unlike the interactive form above: a dead control that
			 * lights up under the pointer advertises an interaction it does not
			 * have.
			 */}
			<button
				type="button"
				aria-disabled="true"
				aria-label={spoken}
				className={cn(READING_LABEL, className)}
			>
				{children}
			</button>
		</Tooltip>
	);
};

/** A tooltip body of several lines: the first at reading weight, rest as meta. */
/**
 * A tooltip's lines: the machine value on top, prose under it.
 *
 * `mono` is explicit per call rather than inferred from position. Round 1
 * monospaced the first line of every multi-line tooltip, which is right for
 * `3.4%/400k` and `>=$2.10` and wrong for the no-reading tooltip, whose first
 * line is the English word "Context" used as a heading - rendered in Geist Mono
 * it broke the branding contract's "monospace is machine voice, never prose"
 * and made the empty state look like a different component from the populated
 * one (round 1, D2). Position is not a reliable proxy for voice, so the caller
 * says which it is.
 */
const TooltipLines: FC<{ lines: string[]; mono?: boolean }> = ({
	lines,
	mono = true,
}) => (
	<span className="flex flex-col gap-0.5">
		{lines.map((line, index) => (
			<span
				key={line}
				className={cn(
					index === 0 ? "text-ink" : "text-ink-muted",
					// The leading line is the machine value where there is one; the
					// explanations under it are prose and stay proportional.
					mono && index === 0 && lines.length > 1 && "font-mono text-mono-sm",
				)}
			>
				{line}
			</span>
		))}
	</span>
);

/**
 * The tooltip's closing line, which has to agree with the number above it.
 *
 * The chip reports what has been MEASURED so far; the breakdown it opens
 * estimates the NEXT request, so the two legitimately differ (3.1% against
 * 4.0% in the reported case) and naming both is worth a line (round 1, U7).
 *
 * But round 1 appended that line unconditionally, which made the two states
 * that have measured nothing contradict themselves in three lines: the
 * no-reading tooltip said "No reading yet" and then "Measured now", and the
 * estimate tooltip labelled its number an estimate and then called it a
 * measurement (round 2, D8). The distinction between measured and estimated is
 * the one this strip is built on - `context_spelling` refuses the
 * invented-window lie in words - so the closing line follows the reading
 * rather than overriding it.
 */
function contextBreakdownLine(
	status: ContextReading["status"],
	openable: boolean,
	held = false,
): string {
	// Nothing to open says so FIRST: the three lines below all name a control, and
	// naming one that cannot open is the D3 defect in the context reading.
	if (!openable) return COMMANDS_OFF();
	/*
	 * WHILE HELD THE LINE MAY NOT SAY "NOW" (design round 1, D3). The strip's own
	 * mark already says these are the readings from before the reconnect, and
	 * "Measured now" in the same utterance contradicts it - the panel would be
	 * asserting the value is current and stale at once. Only the clause that
	 * would be FALSE is dropped; the rest of the sentence, and every live
	 * string, are byte-identical.
	 *
	 * Both held forms carry a terminal stop, which the live forms do not: new
	 * copy gets the stop, and the live copy stays untouched rather than being
	 * re-punctuated under cover of this change.
	 */
	if (held) {
		if (status === "measured" || status === "estimate")
			return t("ui.chat.session_status.context_click_breakdown_held");
		return t("ui.chat.session_status.context_click_breakdown_held_plain");
	}
	if (status === "measured")
		return t("ui.chat.session_status.context_measured_now");
	if (status === "estimate")
		return t("ui.chat.session_status.context_estimated_now");
	// Nothing has been counted, so there is no "now" to contrast with.
	return t("ui.chat.session_status.context_click_breakdown");
}

/**
 * What an inert reading says when the pane IS a live session but the backend
 * has no command surface.
 *
 * `onCommand === undefined` on a session means exactly this: there is no
 * dispatcher to send `/model`, `/effort` or `/context` through, so every
 * reading renders as a label. `backend-error.ts` names the same state for the
 * banner ("slash commands … are off"), and this sentence is deliberately about
 * the ability, not about the reason, because the reason is the server's.
 */
const COMMANDS_OFF = () => t("ui.chat.session_status.commands_off");

/**
 * The model reading's closing line — the tooltip's second line and the tail of
 * its `aria-label` — chosen from what the reading can DO, never from its value.
 *
 * D3: the line was the constant "Click to choose a different model", so a chip
 * with nothing to click still advertised a control. There are three ways to have
 * nothing to click and they need different sentences: a draft on a backend that
 * cannot select for it, where the model WILL be used and simply cannot be chosen
 * yet; a draft whose chip CAN open, where the sentence is the control's plus the
 * draft's scope; and a backend with commands off. `openable` is the affordance,
 * never the value.
 *
 * UX U2 added the draft's own scope to the OPENABLE sentence rather than to the
 * inert one: before it, the scope was stated in exactly one place - the dialog's
 * subtitle - so a chip stopped saying what it would change the instant it could
 * be clicked, and "did I just change a global default?" was answerable only by
 * remembering a dialog. Design round 4 (D10) then corrected WHAT that clause
 * says: the pick rides `sessions.create` and the backend pins the session to it,
 * so the scope is the conversation this pane becomes, not one message of it -
 * the copy may only assert a scope the system implements.
 */
function modelReason(draft: boolean, openable: boolean): string {
	if (openable)
		return draft
			? t("ui.chat.session_status.model_click_choose_draft")
			: t("ui.chat.session_status.model_click_choose");
	if (draft)
		/*
		 * The inert branch, corrected to the scope the system implements (review
		 * round 5, D17).
		 *
		 * This is the one sentence on the chip that survived design round 4's D10
		 * rewrite, and it was the residue of the frame D10 removed: with the
		 * control unavailable, the reader is told the model is a fact about the
		 * first message, while the SAME chip's openable sentence says the pick
		 * rides `sessions.create` and the back end pins the conversation to it.
		 * One chip stating two scopes depending on whether it can be clicked is
		 * the inconsistency, not the wording. It is also true as written - the
		 * first message does use the model - which is why only the subject of the
		 * sentence moves.
		 */
		return t("ui.chat.session_status.model_draft_inert");
	return COMMANDS_OFF();
}

/**
 * The effort reading's trailing sentence, or `null` when the reading is whole
 * without one.
 *
 * `null` is the model whose SPEC says it has no ladder: there the level IS the
 * reading, and a closing sentence would imply an action that does not exist.
 *
 * That test comes FIRST, before the draft's, because "Set once the conversation
 * starts" is itself a claim about a choice: on a spec with an empty (or
 * unreported) ladder the first turn will not be able to set one either, so the
 * sentence would be the D3 lie in a draft's clothes.
 *
 * Once the chip CAN open, the sentence is the control's ("Change it.") whatever
 * the pane is — the control's nature is what the copy describes, and an openable
 * chip on a draft changes exactly the same fact the session's does, one step
 * earlier in the conversation. On a draft it carries the scope clause for the
 * reason `modelReason` gives, and that reason is the CONVERSATION, not the first
 * message: the pick rides `sessions.create` and the back end pins the session to
 * it. This comment said "the FIRST MESSAGE only" one line above the sentence
 * that says the opposite (review round 5, N1; the same stale claim design round
 * 4 corrected in `modelReason`'s copy of it).
 */
function effortReason(
	draft: boolean,
	adjustable: boolean,
	openable: boolean,
): string | null {
	if (!adjustable) return null;
	if (openable)
		return draft
			? t("ui.chat.session_status.effort_change_draft")
			: t("ui.chat.session_status.effort_change");
	if (draft) return draftEffortLine();
	return COMMANDS_OFF();
}

/**
 * The draft's context reading, in both of its forms.
 *
 * One sentence, spelled twice because the two places read differently: the
 * tooltip leads with the word "Context" as a proportional heading (`mono =
 * false`, § 4) over a sentence, and the `aria-label` is one utterance. A draft
 * has no machine value to lead with, so the heading is a word.
 *
 * The sentence names the fact and the reason (R21). "No reading yet" would be
 * TRUE of a draft too and is deliberately NOT used: that is the resumed
 * session whose transcript carries no receipts, a state that fills in on its
 * own, where a draft's fills in because the user sends the first message.
 */
/* FUNCTIONS, not constants: a module-level `t()` freezes the locale the process
 * started in, and these three strings are read every time a draft's reading is
 * drawn. The tooltip's first line is the word "Context" as a heading, which is
 * why it is prose and not a reading. */
const draftContextTooltip = (): [string, string] => [
	t("ui.chat.session_status.context_heading"),
	t("ui.chat.session_status.nothing_measured_yet"),
];
// The same fact as one utterance, which is why it starts lower-case after the colon.
const draftContextLabel = () =>
	t("ui.chat.session_status.context_nothing_measured_tooltip");

/**
 * The effort reading's sentence on a draft: the ladder is real, the choice is
 * not available yet.
 */
const draftEffortLine = () => t("ui.chat.session_status.conversation_starting");

/**
 * Snapshot presence is a component boundary, not a branch around hooks.
 * A conversation opens with no frontend reading, receives one from the stream,
 * and may lose it on reconnect. Returning before the duration/measurement hooks
 * in the SAME fiber made that normal absent → present transition throw React
 * #310 and replace the composer with its error boundary. Mount the readings
 * child only while this surface has something to render: it always executes
 * the same hooks, and losing the reading unmounts its active-time interval and
 * ResizeObserver rather than leaving a clock running for an absent snapshot.
 * The boundary adds no DOM and changes none of the duration inputs/readings.
 */
export const SessionStatusStrip: FC<SessionStatusStripProps> = memo((props) => {
	const {
		frontend,
		draft = false,
		draftResolution,
		readingsDropped = false,
		composerPickerHost,
		className,
	} = props;
	useI18nLocale();
	/*
	 * A draft with no snapshot is a pane whose resolution has not answered yet,
	 * which is a STATE rather than nothing to say (UX U3): it renders the pending
	 * treatment, or the failure with its retry. Every other pane still renders
	 * nothing without a snapshot, which is honest about a session that has not
	 * reported.
	 */
	if (!frontend && !(draft && draftResolution)) {
		/*
		 * THE READINGS THAT WERE DROPPED STILL SAY SO (task-17, U4). Every other
		 * empty pane stays silent - a session that has not reported yet has
		 * nothing to explain - but a pane whose readings were dropped at a spent
		 * budget was showing values a moment ago, and their disappearance is a
		 * fact this slot can state in the strip's own register. The `!draft`
		 * guard is structural rather than a second condition: a draft has no
		 * stream, so it can never have dropped one.
		 */
		if (readingsDropped && !draft) {
			return (
				<p
					data-lo-readings-dropped={true}
					/* biome-ignore lint/a11y/useSemanticElements: `role="status"` is the polite announcement this sentence wants, and `<output>` - the element the rule suggests - is a form-result element with its own implied semantics; this is neither a form result nor a control. The file's group role carries the same suppression for the same reason. */
					role="status"
					className={cn(
						"min-w-0 text-meta text-ink-dim",
						composerPickerHost === undefined ? "order-2 -mx-1.5" : "ms-auto",
						className,
					)}
				>
					{readingsDroppedNote()}
				</p>
			);
		}
		return null;
	}

	return <SessionStatusReadings {...props} />;
});

const SessionStatusReadings: FC<SessionStatusStripProps> = ({
	composerPickerHost,
	frontend,
	onCommand,
	effortEntities,
	pendingModel = null,
	pendingEffort = null,
	pendingModelQueued = false,
	draft = false,
	held = false,
	contextHeld = false,
	onOpenDraftPicker,
	draftResolution,
	controlsThirdBox = false,
	costChannels = false,
	withholdContext = false,
	contextReadOnly = false,
	jobDuration,
	className,
}) => {
	const locale = useI18nLocale();

	/*
	 * The dispatcher a reading may use, or `undefined` when nothing here opens.
	 *
	 * A draft has no session for a command to address — `slash-dispatch.ts`
	 * refuses every picker destination without one — and a backend with the
	 * command surface off supplies none at all. Both render as labels; the copy
	 * says which of the two it is, because the remedies differ.
	 *
	 * A draft pane's opener is a DIFFERENT one, and deliberately not a dispatcher:
	 * it addresses no session, it opens the same two pickers for a pane that has
	 * none, and only the two readings with a pre-session answer get it. The
	 * context breakdown is not one of them — nothing has been measured, so there
	 * is nothing to break down (R19/R21) — which is why this is a destination-taking
	 * callback rather than a dispatcher handed to the whole cluster.
	 */
	const sessionDispatch = draft ? undefined : onCommand;
	const draftOpen = draft ? onOpenDraftPicker : undefined;

	// The EFFECTIVE spec is what is answering; see `session-model.ts` for why
	// this differs from the pickers, which read the selected one on purpose.
	// `selected_model` is the fallback for an owner that reports no effective
	// spec (nothing has run yet), which is the state a fresh session is in.
	//
	// The user's own unconfirmed paint OUTRANKS both: a pick that pays a cold
	// runtime bind takes 1.1-4.2 s, and the one thing the user asked is whether
	// their choice registered. The paint is not a claim that it landed — the
	// reading is drawn as pending and reverts the moment the owner's frame names
	// a model of its own (latency U1).
	const pending = pendingModel !== null;
	const queued = pending && pendingModelQueued;
	// The chip line's own name for the model (the catalogue label the intent
	// paint carries), so the band and the chip read the same sentence.
	const queuedName = pendingModel?.display_name || pendingModel?.model_id || "";
	/*
	 * The identity reading and the effort reading come from different specs on
	 * purpose — see `bandReadings` for why the paint must not outrank the effort
	 * chip (reviewer round 1, major 1: `effortState` answers `null` for a row's
	 * spec, so the chip vanished for the whole 1.1-4.2 s pending window).
	 */
	const readings = bandReadings(frontend, pendingModel, pendingEffort);
	const model = readings.identity;
	const identity = modelIdentity(model);
	/*
	 * THE FAST BADGE'S ONE CONDITION, read off the SAME spec the label prints
	 * (`readings.identity` above), so the bolt can never contradict the name it
	 * sits beside — the badge qualifies the model the chip is naming, including
	 * the pending paint's window, where the pick's spec reports no tier and the
	 * badge correctly hides until the owner's frame lands. The tri-state comes
	 * from `fastModeState` so this chip and the `/fast` row's slot share ONE
	 * rule — the chip passes the spec it names (this one, pending window
	 * included), the row the spec in force; outside an unconfirmed switch those
	 * are the same fields (operator report, 2026-09-29).
	 */
	const fastOn = fastModeState(model) === "on";
	const effort = reconcileEffort(effortState(readings.effort), effortEntities);
	/*
	 * WHY THE CHIP'S LEVEL IS NOT THE ONE THE USER PICKED, when that is the case
	 * (operator report, 2026-10-21: `Max` read `High` after a send, with nothing
	 * saying why). The chip keeps naming the level IN FORCE, which is its job.
	 * This adds the reason beside it: the backend's own displacement sentence,
	 * on the tooltip and in the accessible name, plus a mark on the chip so the
	 * difference is visible without hovering. Never on a draft: a draft has no
	 * serving model to be displaced from.
	 */
	const effortNote = draft ? null : effortDisplacementNote(frontend);
	/*
	 * THE MODEL-ACCESS NOTE: an informational access reading (healthy borrowed
	 * access, or access the runtime is resolving on its own) used to be a
	 * standing card above the composer; it asks nothing of the user, so it rides
	 * here as an `i` beside the model and effort it qualifies, with the same
	 * title/description/history in the tooltip (`modelAccessIsInformational`
	 * records which states, and why the action-needing ones keep the card).
	 *
	 * Read off `frontend` with no serving locality: locality only decides the
	 * `absent` state's Connect action, and `absent` is never informational. Never
	 * on a draft, for the composer band's reason: a draft's frame is a preview of
	 * a session that does not exist yet (`composerModelAccessReading`).
	 */
	const accessReading = draft ? null : modelAccessReading(frontend);
	const accessNote = modelAccessIsInformational(accessReading)
		? modelAccessPresentation(
				accessReading as NonNullable<typeof accessReading>,
			)
		: null;
	/*
	 * The four readings that come off the snapshot, asked for a pane that has no
	 * snapshot yet. A blank `SessionCostInput` answers the same "no spend" the
	 * preview's own zeros answer, and `contextReading` of absent tokens is its
	 * `no-reading` status — so a pending or failed draft shows the empty context
	 * ring it already showed once resolved, rather than a number nobody measured.
	 */
	const reading = contextReading({
		context_tokens: frontend?.context_tokens,
		context_window: frontend?.context_window,
		context_is_estimate: frontend?.context_is_estimate,
	});
	const cost = sessionCost(frontend ?? NO_SPEND, frontend?.last_usage, {
		costChannels,
	});
	/*
	 * Active time: banked seconds plus the open turn, or `null` for a session
	 * that has done nothing. A draft needs no branch here — its
	 * `active_duration_s` is 0 and its `activity_started_at` null, which is the
	 * same input a freshly opened session gives, and both render no reading
	 * rather than a `0s` that claims a turn completed in under a second (D21).
	 */
	const duration =
		jobDuration === undefined
			? durationReading(
					frontend?.active_duration_s,
					frontend?.activity_started_at,
				)
			: jobDuration;
	/*
	 * THE DURATION'S FIT IS MEASURED FROM THE ROW, not declared from a width or a
	 * state.
	 *
	 * The rule this replaces had two halves, and each failed in the opposite
	 * direction. The state half - `hidden` while `controlsThirdBox` - hid a live
	 * number at EVERY width: the operator's report. The width half - a
	 * `@max-[860px]/chatcol` breakpoint - cannot express what actually decides
	 * the fit: the gap between the readings and the controls. That gap depends on
	 * the readings' own text, on whether the third (Stop) box is drawn, and on
	 * `--lo-chat-measure`, the composer box's cap. The cap is the reason a
	 * breakpoint cannot be right even in principle: the operator's own report is
	 * at a dragged 918px box, so a 1024px column draws a 778px row at the shipped
	 * 810px cap and an 886px row at theirs. A container query cannot see the drag
	 * (the column does not move) and no breakpoint can see the readings' text.
	 *
	 * So this reading is always mounted when there is a duration to show, laid out
	 * but OUT OF FLOW: absolutely positioned 4px past the last reading (the
	 * existing `gap-x-1`, not a new concession), and `invisible` - visibility,
	 * never display - when it does not fit. Out of flow in both states, so showing
	 * it cannot reflow the row, cannot shrink the model, and cannot feed its own
	 * measurement. That is the anti-oscillation property: the row's layout is
	 * identical whether this reading is drawn or not, so a successful measurement
	 * cannot turn into a failed one by drawing.
	 *
	 * `G` is the free gap between the controls and the LAST VISIBLE non-duration
	 * reading, in the row's INLINE direction: `controls.left - last.right` in LTR,
	 * `last.left - controls.right` in RTL. `D` is this reading's own box width. It
	 * fits when `G >= D + 4`. All three come from `getBoundingClientRect` at full
	 * precision, from the same DOM the reader sees, and the arithmetic itself lives
	 * in `session-duration-fit.ts` so both directions are unit-tested.
	 *
	 * WHY EVERY RENDER AND A RESIZE OBSERVER. The value ticks at 1Hz and its text
	 * can change width (a digit, a unit); a reading can be shed by the ladder below
	 * as the column narrows; the third control box can appear; and the measure can
	 * be dragged while the column stays put. The layout effect measures every
	 * render before paint, so a tick never paints at a stale fit; the observer
	 * catches the changes no render in this component sees (a sibling's box, a
	 * font, the dragged cap), and font readiness is asked once because a late face
	 * changes every text width at once.
	 *
	 * The state is `false` until the first measurement, so the one frame that could
	 * be wrong is the first - and it is measured before it paints.
	 */
	const stripRef = useRef<HTMLDivElement>(null);
	const [durationFits, setDurationFits] = useState(false);
	// One status instance owns both placements and the running clock. Only the
	// selection controls go through the local portal; DOM Tab order follows
	// the dock (shelf, draft, attach, pickers, mic/Send), not React ancestry.
	const isComposerDock = composerPickerHost !== undefined;
	const placePicker = (key: string, reading: ReactNode) =>
		isComposerDock
			? composerPickerHost && createPortal(reading, composerPickerHost, key)
			: reading;
	const measureDurationFit = useCallback(() => {
		const strip = stripRef.current;
		if (!strip) return;
		/*
		 * The reading is found by its own hook, not by position: it is the last
		 * child in DOM order today, but the whole point of the measurement is that
		 * the row's contents move.
		 */
		const element = strip.querySelector<HTMLElement>("[data-lo-duration]");
		if (!element) return;
		/*
		 * The controls group, by the composer's own marker rather than by a
		 * button's translated label: the group is the row's inline-end anchor, and
		 * its width is what the third box changes.
		 */
		const controls = strip.parentElement?.querySelector<HTMLElement>(
			"[data-lo-composer-controls]",
		);
		/*
		 * A MISSING CONTROLS GROUP MEANS "NOT MEASURABLE", NOT "NO ROOM" (QA round
		 * 1, Q1-2). A parent that renders this strip is contracted to mark the
		 * group, but a surface that forgets must not silently erase a live number
		 * at every width - which is the failure this whole change removes. So the
		 * reading defaults to VISIBLE and the measurement stands down, rather than
		 * hiding on an absent anchor.
		 */
		if (!controls) {
			setDurationFits(true);
			return;
		}
		/*
		 * THE DIRECTION IS THE STRIP'S, NOT THE APP'S ASSUMPTION. `ur` is a shipped
		 * locale, and `dir="rtl"` mirrors the row: the "last" reading is the
		 * LEFTMOST one and the free gap ends at the controls' RIGHT edge. A
		 * physical rule hid this reading at every width in that locale while the
		 * LTR frames passed, which is why the arithmetic lives in
		 * `session-duration-fit.ts` and is tested in both directions.
		 */
		const direction: ReadingDirection =
			getComputedStyle(strip).direction === "rtl" ? "rtl" : "ltr";
		let lastEdge: number | null = null;
		for (const child of strip.children) {
			if (child === element) continue;
			/* A shed reading is `display: none`; a hidden one is not the reading
			   this reading follows, so neither can anchor the gap. */
			if (getComputedStyle(child).visibility === "hidden") continue;
			const box = child.getBoundingClientRect();
			if (box.width <= 0.5 || box.height <= 0.5) continue;
			/*
			 * The edge nearest the controls: the reading's right in LTR, its left in
			 * RTL. Tracked as the inline-end extreme, so the anchor below and this
			 * loop agree about which reading is "last".
			 */
			const edge = direction === "rtl" ? box.left : box.right;
			lastEdge =
				lastEdge === null
					? edge
					: direction === "rtl"
						? Math.min(lastEdge, edge)
						: Math.max(lastEdge, edge);
		}
		/*
		 * NO OTHER VISIBLE READING: the strip's own inline-end edge is the anchor.
		 * It is the same edge the last reading would contribute (the cluster is
		 * shrink-to-fit), so a one-reading row measures instead of leaving the
		 * reading hidden by a missing term (QA round 1, Q1-2).
		 */
		if (lastEdge === null) {
			const stripBox = strip.getBoundingClientRect();
			lastEdge = direction === "rtl" ? stripBox.left : stripBox.right;
		}
		const controlBox = controls.getBoundingClientRect();
		const gap = inlineGap(
			direction,
			lastEdge,
			controlBox.left,
			controlBox.right,
		);
		setDurationFits(
			gapFitsDuration(gap, element.getBoundingClientRect().width),
		);
	}, []);
	const hasDuration = duration !== null;
	// Guard on active non-docked duration and explicit deps so keystrokes or
	// docked-composer renders skip `getComputedStyle` / `getBoundingClientRect`.
	// 1 Hz ticks re-measure via `LiveDurationText`'s own `onTextChange` hook.
	// biome-ignore lint/correctness/useExhaustiveDependencies: explicit content deps re-run before paint whenever strip readings change.
	useLayoutEffect(() => {
		if (!hasDuration || isComposerDock) return;
		measureDurationFit();
	}, [
		hasDuration,
		isComposerDock,
		measureDurationFit,
		locale,
		frontend,
		duration?.banked,
		duration?.startedAt,
		held,
		costChannels,
		pendingModel,
		pendingEffort,
		draftResolution,
		controlsThirdBox,
	]);
	/*
	 * The observers cover the changes no render inside this component can see: the
	 * ROW (a dragged `--lo-chat-measure` changes its width while the column stays
	 * put), the STRIP (a sibling reading appears or is shed), the CONTROLS (the
	 * third box appears on a stop, and the group's own width changes with it), and
	 * the DURATION itself (its text or the face it is set in). Installed only when
	 * there is a duration to measure, and reinstalled when that changes.
	 */
	useEffect(() => {
		if (!hasDuration || isComposerDock) return;
		const strip = stripRef.current;
		if (!strip) return;
		const element = strip.querySelector<HTMLElement>("[data-lo-duration]");
		const controls = strip.parentElement?.querySelector<HTMLElement>(
			"[data-lo-composer-controls]",
		);
		const observer = new ResizeObserver(measureDurationFit);
		for (const target of [strip.parentElement, strip, controls, element]) {
			if (target) observer.observe(target);
		}
		/* A late face changes every text width at once; the promise never rejects
		   in a way this reading needs to answer. */
		document.fonts?.ready.then(measureDurationFit).catch(() => {});
		return () => observer.disconnect();
	}, [hasDuration, isComposerDock, measureDurationFit]);
	/*
	 * Which readings can open, and through which opener.
	 *
	 * Model: openable wherever this pane has an opener at all.
	 *
	 * Effort: openable only where a picker has rungs to show. A SESSION's picker
	 * resolves a cold spec by asking the owner, so `adjustable` is enough there;
	 * a DRAFT's is a pure read of the preview it was opened with, so a rung list
	 * this wire does not carry cannot be offered — the dialog would come up
	 * empty. `knownLadder` is exactly "this dump carried the rungs", which is the
	 * one thing that makes the draft's offer honest (R5 of the wire contract).
	 */
	const openModel = sessionDispatch
		? (anchor?: HTMLElement) =>
				sessionDispatch({ name: "model", args: "" }, anchor)
		: draftOpen
			? (anchor?: HTMLElement) => draftOpen("session.model", anchor)
			: undefined;
	const openEffort =
		effort?.adjustable && sessionDispatch
			? (anchor?: HTMLElement) =>
					sessionDispatch({ name: "effort", args: "" }, anchor)
			: effort?.adjustable && effort.knownLadder && draftOpen
				? (anchor?: HTMLElement) => draftOpen("session.effort", anchor)
				: undefined;

	/*
	 * A pane that has resolved NO model, on a backend that can choose one for it.
	 *
	 * This is the state the feature exists for. Before it, this pane rendered
	 * nothing at all (`return null` below): the user could not see a model because
	 * there was none, and had no way to give the first message one — the operator's
	 * own report, in its empty form. `identity` is null here for a pane whose
	 * resolved spec names no model at all (`modelIdentity` answers null for it), so
	 * the reading is the actionable register's version of "nothing resolved yet"
	 * rather than a value with a reason.
	 */
	const chooseModel = !identity && Boolean(draftOpen) && !draftResolution;
	// Nothing known at all: a session that has connected but reported no model,
	// no reading and no spend. An empty row is better than a row of dashes —
	// unless this pane can be GIVEN the model it is missing, or is still asking
	// for it, which is a state worth a reading of its own.
	if (
		!identity &&
		!effort &&
		reading.status === "no-reading" &&
		!cost.text &&
		!chooseModel &&
		!draftResolution &&
		!(isComposerDock && duration)
	)
		return null;

	return (
		<div
			ref={stripRef}
			className={cn(
				// `-mx-1.5` cancels the readings' own inner padding so the strip's
				// text aligns with the composer's text rather than sitting 6px in.
				// The padding has to be on the readings themselves, because it is
				// what gives their hover fill a body to be.
				//
				// `relative` is the containing block for the duration reading, which
				// is out of flow (see the measured-fit note above): the reading is
				// anchored one gap past the strip's INLINE-END edge (its right in
				// LTR, its left in RTL), which is the last visible reading's edge
				// because the duration contributes no in-flow width.
				"relative -mx-1.5 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5",
				/*
				 * Where the cluster sits in the composer's button row.
				 *
				 * The narrow case SHEDS rather than re-arranging. The two classes
				 * that used to give the cluster a line of its own below 750px of
				 * column are gone with the two-line control row (design round 2,
				 * D21 - the note below); what the narrow row does instead is give up
				 * readings, one measured step at a time, on the ladder below (issue
				 * #918). A draft, a live session and a
				 * restored one all take this rule; only the contents vary (R15).
				 *
				 * The ladder's steps are container queries on `@container/chatcol`
				 * and not viewport breakpoints, because what narrows is the column:
				 * with the canvas open at a 1380px window the column is at its
				 * FLOOR - 480px since §I, 220 before it - while `md:` is still
				 * comfortably active (see `chat-measure.ts`).
				 *
				 * `ml-auto` is NOT here, and that is the round-1 blocker fixed by construction.
				 * It used to be the row's ONE live auto margin at this width; but this
				 * cluster renders `null` in three ordinary states (no `frontend`, nothing
				 * known at all, and the error boundary's empty fallback), and in those
				 * states a row whose only auto margin lived here had NO live auto margin -
				 * so the controls sat flush against the working-directory chip, mid-row.
				 * The margin now belongs to the controls group, which is always rendered
				 * (`message-input.tsx`): the free space falls between this cluster and the
				 * controls, the cluster sits immediately after the chip, and the row's
				 * right-justification no longer depends on a sibling that can vanish
				 * (design round 1.5, D7). Two live auto margins would share the free space
				 * evenly and float this cluster mid-row, which is the layout
				 * `justify-between` produced.
				 *
				 * The DOM position is first (the row renders this before the left group),
				 * and `order-2` puts it in the visual order [attach][chip] [readings]
				 * [mic][send] without a second render tree (UX round 1, U4).
				 *
				 * THE TWO CLASSES THAT MADE THIS CONDITIONAL ON THE COLUMN'S WIDTH ARE
				 * GONE (design round 2, D21). `basis-full` took the row's first line below
				 * 750px of column and `@min-[750px]:basis-auto` gave it back above - the
				 * two halves of a two-line control row that §G1 forbids ("one control row,
				 * 32px, always one line, at every width"). With the row never wrapping the
				 * cluster is always inline, so both are inert.
				 *
				 * `flex-nowrap` stays and is now unconditional: it is the other half of the
				 * yield order (design round 1.5, D9) - the row refuses to wrap, so a
				 * still-wrapping cluster would spend the name's slack on a second internal
				 * line instead of letting the name truncate.
				 */
				"flex-nowrap",
				isComposerDock ? "composer-dock-readings" : "order-2",
				className,
			)}
			data-lo-session-strip={true}
			// Nothing in-flow left in the band (D2): the shelf collapses on this.
			data-lo-session-strip-bandless={
				isComposerDock &&
				withholdContext &&
				!accessNote &&
				!cost.text &&
				!duration
					? true
					: undefined
			}
			// The QA/E2E hook for "this strip is a draft", so a frame or a probe can
			// ask the question without reading the copy (R22). The held flag gets the
			// same treatment for the same reason: a frame that has to grep
			// `LAST_READING_NOTE` out of a tooltip is a frame asserting on copy that
			// the designer is free to reword.
			//
			// CLUSTER SCOPE, matching the word below and the group name beside it
			// (design round 1, D5). `held` is a property of the whole cluster -- every
			// reading in a held strip comes off the same snapshot -- so the DOM fact
			// is stated once, here. The per-reading `held` prop scopes only that
			// reading's TOOLTIP clause, and the two are deliberately different
			// questions rather than one stated twice.
			data-lo-session-strip-draft={draft ? true : undefined}
			data-lo-session-strip-held={held ? true : undefined}
			/*
			 * THE GROUP NAME IS WHERE THE STRIP SAYS IT IN WORDS (design round 1,
			 * D1+D4). A visible mark is not optional: measured, the transcript's
			 * "Reconnecting" line sits thousands of pixels above the readings and
			 * hit-tested none of 713 held samples, so held and live bands were the
			 * same glyphs in the same inks. The word is the mark; this label is the
			 * same statement for a screen reader, announced once on entering the
			 * group rather than four times over.
			 */
			/* biome-ignore lint/a11y/useSemanticElements: a `<fieldset>` is the semantic element for `group`, and it is the wrong one here - it would add form-section semantics and its own default box and margin to a row that is deliberately borderless and measured to the pixel (see the wrap rule above). What this role buys is a LABELLING SCOPE for the held statement, not a form boundary, and there is no form. */
			role="group"
			aria-label={
				held
					? t("ui.chat.session_status.readings_aria_held", {
							note: LAST_READING_NOTE(),
						})
					: undefined
			}
		>
			{/*
			 * THE VISIBLE MARK, FIRST IN THE CLUSTER (design round 1, D1). A word
			 * rather than a tint: the readings already sit on `ink-muted`/`ink-dim`,
			 * so a further shade would spend a contrast floor to say something the
			 * reader still has to decode. It is the cluster's first item so the eye
			 * meets the qualification before the values it qualifies.
			 *
			 * `text-meta` and `ink-dim` are the strip's own register -- this is
			 * metadata about the readings, not a reading.
			 *
			 * BELOW 750px OF COLUMN IT IS HIDDEN, AND THAT IS STATED RATHER THAN
			 * DISCOVERED: the row's narrow states are already giving readings up
			 * (the ladder below), and this mark is not one
			 * of the readings - a word would spend width the values need. The
			 * statement is not lost at that width: the group name above
			 * carries it to assistive technology and the tooltips carry it to a
			 * pointer. It is NOT carried by the pane's own "Reconnecting" line --
			 * that line is above the composer for a short transcript and scrolled
			 * away for a long one, which is the same measurement this mark exists
			 * for (0 of 713 held samples, 4,808px above the reading position), and
			 * an earlier revision of this comment claimed otherwise.
			 */}
			{held && (
				<span className="shrink-0 text-meta text-ink-dim @max-[750px]/chatcol:hidden">
					{t("ui.chat.session_status.last_reading")}
				</span>
			)}
			{placePicker(
				"model",
				identity && (
					<Reading
						// Pending is a state of a chip that CAN open; `modelReason` answers
						// whether it can open at all (a draft, or a backend with commands
						// off). Both sentences are needed and they never apply at once: a
						// draft has no session to confirm a switch against.
						label={
							queued
								? t("ui.chat.settings_intents.model_queued", {
										model: queuedName,
									})
								: pending
									? t("ui.chat.session_status.model_aria_pending", {
											selector: identity.selector,
											fast: fastOn ? "yes" : "no",
										})
									: t("ui.chat.session_status.model_aria", {
											selector: identity.selector,
											fast: fastOn ? "yes" : "no",
											reason: modelReason(draft, Boolean(openModel)),
										})
						}
						tooltip={
							<TooltipLines
								lines={
									queued
										? [
												identity.selector,
												t("ui.chat.settings_intents.model_queued", {
													model: queuedName,
												}),
											]
										: pending
											? [
													identity.selector,
													t("ui.chat.session_readout.strip.model_switching"),
												]
											: [
													identity.selector,
													...(fastOn ? [fastModeOnNote()] : []),
													modelReason(draft, Boolean(openModel)),
												]
								}
							/>
						}
						onOpen={openModel}
						picker={isComposerDock ? "model" : undefined}
						held={held}
						// The one item with unbounded length, so it is the one that
						// truncates. `min-w-0` is what lets the span inside it shrink at
						// all -- a flex item's automatic floor is its content.
						//
						// `min-w-14` (56px) is the floor: about eight monospace glyphs
						// when the badge is absent, 24px of name (the bolt's 14px and the
						// 6px gap come off the same floor) when it shows — still a name
						// rather than an ellipsis with no subject, and
						// `LongModelName`'s fast-on frame is the picture. It cannot
						// force a wrap at 750px, where the row's arithmetic leaves 56px
						// of slack for exactly this item.
						//
						// `text-ink-dim` while pending: a colour step, never opacity (the
						// branding contract's rule for a control that is not yet live), so a
						// user can see that the value on screen is the one they chose and
						// not yet the one the session runs.
						className={cn(
							// `shrink` overrides READING_BOX's `shrink-0`: the value readings
							// hold their width (a clipped `≥$2.4` or `66.0%/40` is a false
							// number, and at 750 with a 139-character id they were shrinking
							// into each other), and this is the one item allowed to yield.
							"min-w-14 max-w-full shrink",
							pending && "text-ink-dim",
						)}
					>
						{/*
						 * THE FAST BADGE (operator's mock, 2026-09-29): the bolt, immediately
						 * before the name it qualifies. A MARK, not a second control — the
						 * chip's tooltip and `aria-label` both state the fact from
						 * `FAST_MODE_ON_NOTE` above (its note says why the badge carries no
						 * trigger of its own), and `shrink-0` keeps it whole when the name
						 * truncates at the narrow end. Hidden when the dial is off OR the
						 * model reports no fast tier — the one condition `fastOn` reads.
						 */}
						{fastOn && (
							<Zap
								aria-hidden="true"
								className="size-3.5 shrink-0"
								fill="currentColor"
								stroke="none"
							/>
						)}
						<span className="truncate">{identity.name}</span>
						{/*
						 * The pending state's non-hover cue (UX U3).
						 *
						 * The colour step alone is seen only by a user who already knows to
						 * look for it, and the sentence that explains it lived in the tooltip —
						 * i.e. behind a hover. The dialog says the same thing with the same
						 * spinner while the same operation is in flight, so the band does too;
						 * the label is what carries it into the accessibility tree.
						 */}
						{queued ? (
							// Waiting, not working: the chip line's clock, in the same ink.
							<Clock aria-hidden="true" className="size-3.5 shrink-0" />
						) : (
							pending && (
								<Spinner
									size="xs"
									label={t("ui.chat.session_status.switching_model")}
								/>
							)
						)}
					</Reading>
				),
			)}
			{/*
			 * `chooseModel` is the RESOLVED-no-model state, and only that (UX U3).
			 *
			 * It used to be `!identity && draftOpen`, which is true in three different
			 * situations the render treated as one: the resolution is still in flight,
			 * it failed, and the backend genuinely resolved a spec that names no model.
			 * Only the third is a question for the user, and the first two are answered
			 * below instead — a chip claiming "No model resolved yet" is a resolution
			 * that has not happened, and the pane's own spinner is the app's idiom for
			 * "not yet known".
			 */}
			{placePicker(
				"choose-model",
				chooseModel && (
					<Reading
						label={t("ui.chat.session_status.model_none_resolved_tooltip")}
						tooltip={
							<TooltipLines
								lines={[
									t("ui.chat.session_status.no_model_resolved"),
									t("ui.chat.session_status.choose_model_tooltip"),
								]}
							/>
						}
						onOpen={openModel}
						picker={isComposerDock ? "model" : undefined}
						className="shrink-0"
					>
						<span className="truncate">
							{t("ui.chat.session_status.choose_model")}
						</span>
					</Reading>
				),
			)}
			{/*
			 * The resolution ITSELF, for the window in which it has no answer (UX U3).
			 *
			 * In flight, the reading is dim with the same spinner the session's
			 * switching chip uses and cannot be opened: there is nothing to choose
			 * against yet, and the pickers read the resolution to build their lists.
			 * Failed, it becomes a control, because nothing else on the pane will ask
			 * again — the query is `retry: false` — and a resolution that failed used to
			 * leave the whole cluster absent with no way back. It sits where the model
			 * reading sits, like the empty state above, so a receipt lands in place
			 * rather than moving the cluster (R23).
			 */}
			{placePicker(
				"model-resolution",
				draftResolution && !identity && (
					<Reading
						label={
							draftResolution.status === "failed"
								? t("ui.chat.session_status.model_aria_unresolved")
								: t("ui.chat.session_status.model_aria_resolving")
						}
						tooltip={
							<TooltipLines
								lines={
									draftResolution.status === "failed"
										? [
												t("ui.chat.session_readout.strip.draft_failed.title"),
												t("ui.chat.session_readout.strip.draft_failed.detail"),
												t("ui.chat.session_readout.strip.draft_failed.retry"),
											]
										: [
												t("ui.chat.session_readout.strip.draft_pending.title"),
												t("ui.chat.session_readout.strip.draft_pending.detail"),
											]
								}
							/>
						}
						onOpen={
							draftResolution.status === "failed"
								? draftResolution.retry
								: undefined
						}
						className={cn(
							"shrink-0",
							draftResolution.status === "pending" && "text-ink-dim",
						)}
					>
						<span className="truncate">
							{draftResolution.status === "failed"
								? t("ui.chat.session_readout.strip.draft_failed.retry")
								: t("ui.chat.session_readout.strip.draft_pending.label")}
						</span>
						{draftResolution.status === "pending" && (
							<Spinner
								size="xs"
								label={t("ui.chat.session_status.resolving_model_spinner")}
							/>
						)}
					</Reading>
				),
			)}
			{/*
			 * R19: a draft shows the effort reading only where the spec carries a
			 * KNOWN level.
			 *
			 * The rule is on the SHAPE, not on what the preview happens to answer
			 * today, and this comment used to state the opposite. It argued that the
			 * preview resolves without the account-metadata step a cold open runs
			 * (`desktop_sessions.py`, the `sessions.preview` route), so its spec
			 * always arrives with an EMPTY ladder. That premise is retired: the
			 * installed 0.54.48 preview answers WITH the ladder and the display name
			 * (measured against the release itself, review round 5, N2), so a draft
			 * that meets an unresolved spec is meeting a damaged or older answer
			 * rather than the normal one - and the rule stays for that case, because
			 * the consequence is unchanged: such a spec takes `effortState`'s
			 * `metadataAbsent` branch and the chip labels it `unknown`, a value-shaped
			 * word for a level nobody has. That branch is scoped to a session with a
			 * live owner, whose escape hatch (`/effort <level>`) a session-less draft
			 * does not have. The first turn then publishes the resolved ladder and the
			 * reading becomes `auto`, moving the model chip and the ring beside it
			 * 21.6px as the turn starts (UX round 1, U1). Absence is this strip's own
			 * honest rule for "no level to show here", and it is why the check is on
			 * the DRAFT flag rather than on the label: the same empty ladder on a live
			 * session is a fact about the model and stays.
			 *
			 * `levelKnown`, not `adjustable` and not `knownLadder`. `adjustable` is
			 * wrong because the `unknown` branch is deliberately adjustable (a live
			 * session can open its picker and find out), so it would let the very
			 * state this rule exists to hide straight through. `knownLadder` is wrong
			 * in the other direction: a spec can carry an EXPLICIT level while this
			 * dump does not carry the rungs, and that level is known - dropping it
			 * would shed a fact the first turn then puts back, which is U1's shift
			 * wearing a different hat. What a draft must not print is a level-shaped
			 * word for a level nobody has: that is exactly `unknown`.
			 */}
			{placePicker(
				"effort",
				effort && (!draft || effort.levelKnown) && (
					<Reading
						label={[
							t("ui.chat.session_readout.strip.effort_aria", {
								level: effortDisplay(effort.label),
							}),
							// The action BEFORE the reason (design review): "… resumes on
							// X. Change it." read as though the instruction applied to
							// the fallback sentence rather than to the effort level.
							effortReason(draft, effort.adjustable, Boolean(openEffort)),
							effortNote,
						]
							.filter(Boolean)
							.join(" ")}
						tooltip={
							<TooltipLines
								lines={[
									effortDisplay(effort.label),
									// The reason comes FIRST after the value: it answers the
									// question the mark raised, before the ladder detail.
									...(effortNote ? [effortNote] : []),
									...(draft && effort.adjustable && !openEffort
										? [draftEffortLine()]
										: [effort.detail]),
								]}
							/>
						}
						// A model with no ladder gets the label form, not a dead button.
						// Opening `/effort` there reaches a picker whose own empty text is
						// "Effort is not adjustable on this model" -- true, but a worse way
						// to learn it than never offering the control.
						onOpen={openEffort}
						picker={isComposerDock ? "effort" : undefined}
						held={held}
						/*
						 * The ladder's FIRST rung (issue #918; the order and the fit points
						 * are in `docs/evidence/composer-readings-shed/README.md`). A static
						 * setting the user chose goes before the live numbers, so effort is
						 * the first reading given up.
						 */
						className={
							isComposerDock
								? "composer-dock-effort"
								: SHED_RUNGS.effort[
										rungState(controlsThirdBox, accessNote !== null)
									]
						}
					>
						{/*
						 * The level is a machine-reported value, not prose, so it is
						 * monospace like every other value in this row.
						 */}
						<span
							className={cn(
								// A live picker shows its selected option in UI type; a non-
								// adjustable level still reads as metadata with the other values.
								(!isComposerDock || !openEffort) && "font-mono text-mono-sm",
								/*
								 * `warning` is the role for "read this, nothing has broken"
								 * (docs/branding.md § 3; the same reading `wedged` takes in
								 * `chat-session-status.tsx`). Colour is never the only
								 * channel: the `Info` glyph beside it is the shape, so the mark
								 * survives a colour-blind reading. Both are `aria-hidden`
								 * because the sentence already rides the accessible name.
								 */
								effortNote && "inline-flex items-center gap-1 text-warning",
								// The same pending register the model reading takes.
								pendingEffort !== null && "text-ink-dim",
							)}
						>
							{effortDisplay(effort.label)}
							{effortNote && (
								<Info aria-hidden="true" className="size-3 shrink-0" />
							)}
						</span>
					</Reading>
				),
			)}
			{accessNote && (
				/*
				 * The access note as a READOUT: focusable so the tooltip is reachable
				 * from the keyboard, named by the title sentence so a screen reader
				 * hears the fact without a hover, and no false button affordance —
				 * there is nothing to open (`Reading`'s `readout` note). The title
				 * leads the tooltip at reading weight, description and history under
				 * it, the card's timestamps one per line (design D1).
				 *
				 * `data-lo-model-access` carries the state the way the card did, so a
				 * driver scene reads which state is on screen without matching prose.
				 */
				<Reading
					readout
					held={held}
					label={accessNote.title}
					tooltip={
						<TooltipLines
							// Prose throughout: no machine value leads this tooltip.
							mono={false}
							lines={[
								accessNote.title,
								accessNote.description,
								// One timestamp per line, no reuse caveat (design D1).
								...accessNote.historyLines,
							]}
						/>
					}
					// `max-w-80`, not the primitive's 256px: "Recorded grant expiry:
					// <date>, <time>." is one line at 320px and broke mid-time at 256
					// (design D1).
					tooltipClassName="max-w-80"
					className="shrink-0 px-1"
				>
					<Info
						aria-hidden="true"
						data-lo-model-access={accessReading?.effectiveState}
						className="size-3.5 shrink-0"
					/>
				</Reading>
			)}
			{!withholdContext && (
				<Reading
					label={
						draft
							? draftContextLabel()
							: reading.status === "no-reading"
								? t("ui.chat.session_status.context_aria_no_reading", {
										hint: contextReadOnly
											? ""
											: contextBreakdownLine(
													"no-reading",
													Boolean(sessionDispatch),
													held || contextHeld,
												),
									})
								: t("ui.chat.session_status.context_aria_reading", {
										spelling: reading.spelling,
										estimate: reading.status === "estimate" ? "yes" : "no",
										hint: contextReadOnly
											? ""
											: contextBreakdownLine(
													reading.status,
													Boolean(sessionDispatch),
													held || contextHeld,
												),
									})
					}
					tooltip={
						<TooltipLines
							/*
							 * The no-reading tooltip leads with the word "Context", which is
							 * prose, not a machine value - § 4 forbids monospace there
							 * (round 1, D2). Every other context state leads with a number.
							 */
							mono={reading.status !== "no-reading"}
							lines={
								draft
									? draftContextTooltip()
									: [
											...contextTooltipLines(
												reading,
												typeof model?.max_context_window === "number"
													? model.max_context_window
													: null,
											),
											...(contextReadOnly
												? []
												: [
														contextBreakdownLine(
															reading.status,
															Boolean(sessionDispatch),
															held || contextHeld,
														),
													]),
										]
							}
						/>
					}
					onOpen={
						!contextReadOnly && sessionDispatch
							? () => sessionDispatch({ name: "context", args: "" })
							: undefined
					}
					readout={contextReadOnly}
					held={held || contextHeld}
					/*
					 * The ladder's LAST rung (issue #918; the order and the fit points are
					 * in `docs/evidence/composer-readings-shed/README.md`). The terminal
					 * band keeps the
					 * context number the longest - it predicts the operator's next
					 * action - so it is the last reading to step out of the row: when it
					 * goes, the row is down to the model alone.
					 */
					className={
						isComposerDock
							? "composer-dock-context"
							: SHED_RUNGS.context[
									rungState(controlsThirdBox, accessNote !== null)
								]
					}
				>
					<ContextWheel reading={reading} />
					{/*
					 * The wheel alone at `no-reading` is a track with no number, which
					 * reads as "nothing to say" without claiming a figure. Once there is
					 * a reading the percentage sits beside it, because a ring 14px across
					 * can be compared but not read.
					 */}
					{reading.spelling && (
						<span className="font-mono text-mono-sm">
							{reading.spelling}
							{/*
							 * The estimate marker is a WORD, not a glyph or a dimmed
							 * colour. § 8: every claim checkable, no adjective doing a
							 * verb's job -- and a tilde or a lighter ink is a hint the user
							 * has to have been taught. This is the one place the row spends
							 * a word instead of a symbol, and it spends it on the
							 * distinction between a measurement and a guess.
							 */}
							{reading.status === "estimate" && (
								<span className="ms-1 text-ink-dim">
									{t("ui.chat.session_status.estimate")}
								</span>
							)}
						</span>
					)}
				</Reading>
			)}
			{cost.text && (
				<Reading
					label={costTooltip(cost)}
					tooltip={
						cost.channels ? (
							<ChannelTooltipBody cost={cost} reading={cost.channels} />
						) : (
							<TooltipLines lines={[cost.text, costTooltip(cost)]} />
						)
					}
					tooltipClassName={cost.channels ? CHANNEL_TOOLTIP_WIDTH : undefined}
					// Never a control, in any state: `/usage` is a different question
					// (this account's billing), so there is no picker this reading could
					// ever open and nothing for a disabled button to be disabled FOR.
					// Announced as a button, it told a screen-reader user the spend
					// figure was an unavailable action (UX round 1, U5).
					readout
					held={held}
					/*
					 * The ladder's SECOND rung (issue #918; the order and the fit points
					 * are in `docs/evidence/composer-readings-shed/README.md`). Cost
					 * outlasts effort - a static setting - and yields before context, which
					 * the terminal band keeps longest.
					 */
					className={
						isComposerDock
							? "composer-dock-cost"
							: SHED_RUNGS.cost[
									rungState(controlsThirdBox, accessNote !== null)
								]
					}
				>
					{/* A cost has no picker of its own: `/usage` is a different
					    question (this account's billing) and opening it from a session
					    figure would answer something the user did not ask. */}
					<span className="font-mono text-mono-sm">{cost.text}</span>
				</Reading>
			)}
			{/*
			 * Active processing time, LAST in the cluster.
			 *
			 * RENDER ORDER AND SHED ORDER ARE DIFFERENT FACTS, and the band keeps
			 * them apart: its right group ends `… context · cost · duration`, and
			 * its own drop ladder sheds duration first because it is the one
			 * reading re-derivable from the transcript (`status_line.py`,
			 * `_DROP_LADDER[0]`). THIS ROW DOES NOT APPLY THAT SHED-FIRST RANKING.
			 * The measured rule alone decides whether the duration is drawn - which
			 * it can be while effort, cost and context are shed (measured: running,
			 * column 700), because the row's free gap, not the TUI's priority order,
			 * is what governs it. Whether the duration SHOULD rank first here is a
			 * design question this change leaves open (the TUI has its own
			 * separately scoped running-priority note); it is not re-derived here. The ladder's other
			 * three rungs (effort, then cost, then context) are container ranges,
			 * and a range can only answer "how wide is the column". The duration's
			 * fit depends on three things a container range cannot see: the
			 * readings' own text, whether the controls group is carrying the third
			 * (Stop) box, and `--lo-chat-measure` - the composer box's cap, which
			 * is the row's width and which the operator can drag. Their own report
			 * is at a 918px box: a 1024px column draws a 778px row at the shipped
			 * 810px cap and an 886px row at theirs. Same column, 108px more row,
			 * opposite verdict for the same reading - so a breakpoint is wrong in
			 * principle, not merely imprecise.
			 *
			 * WHY IT IS OUT OF FLOW. This reading is always mounted when there is
			 * a duration to show, positioned absolutely one gap past the strip's
			 * INLINE-END edge (`insetInlineStart: calc(100% + 4px)`, the same 4px
			 * as `gap-x-1`; that is `left` in LTR and `right` in RTL), and hidden
			 * with `invisible` - visibility, never display - when it does not
			 * fit. Out of flow in BOTH states, so drawing it cannot
			 * reflow the row, cannot shrink the model, and cannot feed its own
			 * measurement: a successful measurement cannot turn into a failed one
			 * by drawing. That is the property the old in-flow ladder did not need
			 * because it never measured, and the one an in-flow rule could not have
			 * (show -> reflow -> no longer fits -> hide would oscillate).
			 *
			 * THE MEASUREMENT, in full precision, is `G >= D + 4`: G is the free
			 * gap between the controls group and the LAST VISIBLE non-duration
			 * reading in the row's INLINE direction (`inlineGap(direction, ...)`:
			 * `controls.left - last.right` in LTR, `last.left - controls.right` in
			 * RTL), D is this reading's own box. Both are read off the rendered
			 * DOM in a layout effect that runs on every render (the
			 * value ticks at 1Hz and a digit can change the width), with a
			 * ResizeObserver on the row, the strip, the controls and this reading
			 * for what a render cannot see: the dragged measure, a sibling
			 * reading's step, the third box, a late font.
			 *
			 * NOTHING IS SACRIFICED TO MAKE IT FIT. The model is not shortened, the
			 * spacing is not tightened, and no other reading is shed; when the row
			 * genuinely has no room the reading is invisible and the row keeps its
			 * numbers. The state is not an input: a running turn, a recording, and
			 * the 500ms post-stop grace window all go through the same measured
			 * predicate. The grace window's reserved slot is inside the controls
			 * group, so its width is counted while it is held; when the window
			 * expires the group narrows, G grows, and the reading may appear
			 * without moving the row - which is correct and deliberate.
			 *
			 * THE ROW'S OTHER THREE LADDERS ARE UNCHANGED (issue #918): effort,
			 * then cost, then context, each on its own container value in the
			 * classes beside this reading. Measured fit is not extended to them
			 * here: the defect is this reading's absence while it ticks, and moving
			 * three ladders at once would be a second change wearing this one's
			 * name. Their comments carry their own fit points.
			 *
			 * A FOURTH ROW-BUDGET CASE, recorded because it is the same class of
			 * note and is PRE-EXISTING: while the composer is acquiring the
			 * recorder (`isPreparing`) the controls group grows a caption beside
			 * the controls - `Starting recording`, `message-input.tsx`,
			 * `shrink-0`, measured 112.6x19.5px in `docs/evidence/stt-instant-ack`.
			 * That caption is INSIDE the marked controls group, so its width is
			 * part of G and this reading will step out of its way; the other three
			 * readings have no measurement and keep the pre-existing residual,
			 * which this change neither fixes nor claims.
			 */}
			{duration && (
				<span
					data-lo-duration={true}
					className={cn(
						isComposerDock ? "composer-dock-duration" : "absolute top-0",
						!isComposerDock && !durationFits && "invisible",
					)}
					/*
					 * THE ANCHOR IS LOGICAL, because the row is. `insetInlineStart` is
					 * `left` in LTR and `right` in RTL, so the reading always hangs one
					 * reading-gap past the strip's INLINE-END edge - the edge the last
					 * visible reading ends on in either direction. `top-0` stays physical:
					 * the block axis is not mirrored. The anchor and the measured gap use
					 * the same edge by construction; `after/numbers.json` records
					 * `anchorDelta` per cell (zero in every captured one).
					 */
					style={
						isComposerDock
							? undefined
							: {
									insetInlineStart: `calc(100% + ${READING_GAP}px)`,
								}
					}
				>
					<LiveDurationText
						banked={duration.banked}
						startedAt={duration.startedAt}
						isJobDuration={Boolean(jobDuration)}
						held={Boolean(held)}
						onTextChange={isComposerDock ? undefined : measureDurationFit}
					/>
				</span>
			)}
		</div>
	);
};
