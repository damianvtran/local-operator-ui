import { t } from "@shared/i18n";
/**
 * `/usage` — provider quota as a table, not as JSON.
 *
 * This view answers one question: can I keep working, and if not, when does
 * that change. The TUI's `usage_panel.py` already answers it; the rules are
 * ported in `usage-view-model.ts` and this file only arranges them. Anything
 * numeric or textual that looks like a decision belongs there, so a reviewer
 * can check it against the Python without reading JSX.
 *
 * Split in two on purpose:
 *
 *   `UsageReports` is presentational — `(reports, source, fetchedAt, now)` in,
 *   pixels out, no fetching and no clock of its own. That is what the stories
 *   render, so every state (stale, unavailable, dead grant, unmeasurable) can
 *   be photographed without a backend and without waiting for one to misbehave.
 *
 *   `UsageView` is the container the picker registry mounts: it owns the
 *   `usage.get` query and the "fetch live" action, and nothing else.
 *
 * Design contract (`docs/branding.md`): roles never colours, every `className`
 * through `cn`, radius/spacing off the ramp, monospace only for machine voice.
 * The dialog ground is `elevated`, so a provider block takes `surface` (the
 * step down that reads as a card) and the bar track takes `sunken` (a third,
 * clearly recessed step).
 */

import { desktopResult } from "@shared/api/local-operator/desktop-api";
import { SNAPSHOT_READ_OPTIONS } from "@shared/api/query-client";
import { Button } from "@shared/components/ui/button";
import { Skeleton } from "@shared/components/ui/skeleton";
import { Tooltip } from "@shared/components/ui/tooltip";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { type Query, useQuery, useQueryClient } from "@tanstack/react-query";
import { Info } from "lucide-react";
import {
	type FC,
	Fragment,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import {
	type UsageResetResult,
	usageResetResultSchema,
} from "../../../../../shared/desktop-contract";
import { PickerHost } from "./picker-host";
import type { MachinePanelContext } from "./picker-registry";
import { setResetState, useResetStates } from "./reset-attempts";
import {
	GOOGLE_AI_ULTRA_PROVIDER,
	type LimitRow,
	type ProviderBlock,
	type ResetAccount,
	type ResetStates,
	type ResetTone,
	type SpendRunRateView,
	type StatusTone,
	type UsagePayload,
	type UsageReport,
	type UsageResetResultView,
	askReset,
	canReset,
	cancelReset,
	collectStats,
	confirmReset,
	currentUsageReport,
	describeSource,
	dismissReset,
	hasMuseAllowanceNote,
	mergeResetUsage,
	newestConfirmedMs,
	providerBlocks,
	resetAccountLabel,
	resetAccountOf,
	resetOutcomeText,
	resetOutcomeTone,
	resetStateFor,
	settleReset,
	statsTerms,
	statusTone,
} from "./usage-view-model";
import { errorText } from "./use-picker-backend";

const GOOGLE_AI_ULTRA_NAME = "Google AI Ultra";

/**
 * Tint per tone. Roles, never colours — the theme decides what `success` is.
 *
 * Keyed by TONE rather than by status: a vendor may publish a status word this
 * view has never heard of, and `statusTone` maps every such word to `dim`,
 * exactly as `_status_color()`'s `.get(status, dim)` does. The word itself
 * survives — it is spoken and counted — but it is never painted in a semantic
 * colour the view cannot justify.
 *
 * `dim` has no fill at all: an unmeasurable window renders an outlined circle
 * and the words "not reported", because an empty filled dot is a claim that
 * nothing has been spent (SPEC rule 4).
 */
const DOT_CLASS: Record<StatusTone, string> = {
	ok: "bg-success",
	warning: "bg-warning",
	exhausted: "bg-danger",
	dim: "border border-ink-dim",
};

const TINT_CLASS: Record<StatusTone, string> = {
	ok: "text-success",
	warning: "text-warning",
	exhausted: "text-danger",
	dim: "text-ink-dim",
};

/**
 * The fill, which keeps its quota tint even on a degraded block: the number
 * still means what it measures, only the confidence in its freshness changed.
 * `dim` is unreachable by construction — a row with no fraction renders the
 * dotted rule instead of a track — and is kept only so the record is total.
 */
const BAR_CLASS: Record<StatusTone, string> = {
	ok: "bg-success",
	warning: "bg-warning",
	exhausted: "bg-danger",
	dim: "bg-transparent",
};

/** Spoken status for a screen reader; tint is a second channel, never the only one. */
const STATUS_WORD: Record<StatusTone, string> = {
	get ok() {
		return t("ui.chat.pickers.usage_view.within_limit");
	},
	get warning() {
		return t("ui.chat.pickers.usage_view.near_limit");
	},
	get exhausted() {
		return "exhausted";
	},
	get dim() {
		return t("ui.chat.pickers.usage_view.not_reported");
	},
};

/**
 * What a screen reader hears for one row's status.
 *
 * An unrecognised vendor word is spoken VERBATIM rather than flattened to
 * "not reported": the view has no colour for `throttled`, but it does have
 * words, and dropping the vendor's own answer is what made a throttled account
 * read as healthy. `unknown` is the derived value and keeps its phrase.
 */
const KNOWN_WORD: Record<string, string> = {
	ok: STATUS_WORD.ok,
	warning: STATUS_WORD.warning,
	exhausted: STATUS_WORD.exhausted,
	unknown: STATUS_WORD.dim,
};

/**
 * What a row whose status is merely UNMEASURED says when it prints a number.
 *
 * `not reported` is right for a row with no number at all, and wrong for a
 * balance row: both account-balance fetchers report a remaining figure and no
 * limit, so the row printed `519.86 USD left` and a screen reader said
 * `519.86 USD left, not reported` — the spoken status contradicting the
 * printed number (UX U10). What is missing there is the LIMIT, not the report.
 */
const NO_LIMIT_WORD = () => t("ui.chat.pickers.usage_view.no_limit_reported");

/**
 * The spoken status for one row.
 *
 * Takes the row rather than the status alone because the honest phrase depends
 * on whether a number was printed beside it. A vendor's own word is still
 * spoken verbatim — only the DERIVED `unknown` is refined, since that is the
 * one this view invented and therefore the one it can get wrong.
 */
const statusWord = (row: LimitRow): string => {
	// `reported` is the stable fact; `row.amount` is display copy and is `not
	// reported` in every language, so comparing it only worked in English.
	if (row.status === "unknown" && row.reported) return NO_LIMIT_WORD();
	return KNOWN_WORD[row.status] ?? row.status;
};

/**
 * The column template every window row in every block shares.
 *
 * ONE table, not one per provider (SPEC rule 9): the widths are declared here
 * rather than measured per block, so the labels form one left edge and the
 * amounts and countdowns form one right edge across every report. Measured per
 * provider, two blocks would each be internally aligned and misaligned with
 * each other, which reads as two tables that happen to be stacked.
 *
 * The bar is the flexible column, and that ordering is the layout rule:
 * an amount is exact and a countdown is words, while a bar is a redundant
 * picture of a number already on the row — so a narrow frame takes space from
 * the label (down to its `3rem` floor) and then the bar (down to its `6rem`
 * floor), never below either floor before fixed tracks force overflow.
 * `11rem` fits the widest real amount (`12.40 USD / 40.00 USD`) and `7.5rem`
 * the widest real countdown (`resets in 2d11h`) without wrapping; a wrapped
 * countdown costs the row two lines and breaks the scan.
 *
 * Track 2 is `minmax(3rem, max-content)` capped at `11rem` by `max-w-44` on the
 * label span: a box's `max-content` contribution is clamped by its own
 * `max-width`, so the label track hugs the widest visible label between `3rem`
 * and `11rem` instead of always claiming `11rem`. (`fit-content(11rem)` is a
 * `<track-size>`, not a valid `minmax()` max — browsers drop the whole
 * declaration — and bare `fit-content()` has an `auto` minimum that collapses
 * to 0px on `overflow: hidden` labels under narrow pressure.)
 *
 * The template sits on `<ul>` and each `<li>` is a `ROW_SUBGRID` spanning it:
 * all rows in a block therefore size track 2 from the SAME widest label, so
 * every bar in the block shares one left edge and one right edge (per-`<li>`
 * grids with `max-content` made bars start at a different x on every row).
 * Horizontal padding is zero on `<ul>` and `<li>`, so subgrid line positions
 * coincide 1:1 with `<ul>` tracks and narrow frames shrink track 2 toward `3rem`
 * uniformly across the block before the bar floor is touched. Below a `700px`
 * viewport (narrow-window band where 6 fixed tracks plus a `6rem` bar exceed the
 * card's inner width) the bar floor steps to `3.5rem` (`56px`) so even a 6-track
 * table with run-out hints never creates a horizontal scrollbar on `~640px`
 * windows — still more than double baseline's old `1.5rem` (`24px`) bar floor.
 *
 * Track 6 is a fixed `6.5rem` (`104px`) slot that exists ONLY in
 * `ROW_GRID_WITH_RUNOUT`, shared by every row and block heading when at least
 * one row in the whole table has a run-out hint (`showRunout`). While
 * `showRunout` holds, the slot sits on every row (empty cell on non-risk rows),
 * so hints appearing/disappearing on individual rows move tracks 1–5 by 0px.
 * When NO row has a hint, `ROW_GRID` omits track 6 entirely — zero space is
 * reserved and bars reclaim the `6.5rem` + `gap-x-2` (`112px`) that used to sit
 * idle. `104px` fits `out in ~12d18h` at 11px mono (`text-meta-sm`, `0.6875rem`
 * = 11px on desktop — `text-mono-sm` is 13px here, ~109.6px, which clips).
 */
export const ROW_GRID =
	"grid grid-cols-[0.375rem_minmax(3rem,max-content)_minmax(6rem,1fr)_11rem_7.5rem] max-[700px]:grid-cols-[0.375rem_minmax(3rem,max-content)_minmax(3.5rem,1fr)_11rem_7.5rem] items-center gap-x-2";
export const ROW_GRID_WITH_RUNOUT =
	"grid grid-cols-[0.375rem_minmax(3rem,max-content)_minmax(6rem,1fr)_11rem_7.5rem_6.5rem] max-[700px]:grid-cols-[0.375rem_minmax(3rem,max-content)_minmax(3.5rem,1fr)_11rem_7.5rem_6.5rem] items-center gap-x-2";
/** One row of a `ROW_GRID`/`ROW_GRID_WITH_RUNOUT` `<ul>`: inherits its tracks via subgrid. */
export const ROW_SUBGRID =
	"col-span-full grid grid-cols-subgrid items-center gap-x-2";

/**
 * The amount and countdown column widths, as utilities, for the block heading.
 *
 * The heading is not in the grid — it is one flex row above it — but its
 * binding percentage and countdown have to land in the SAME two columns as the
 * rows beneath, or the number jumps horizontally from block to block. `w-44` is
 * `11rem` and `w-30` is `7.5rem`, matching tracks 4 and 5 of BOTH row templates;
 * the `gap-x-2` between them matches too. Change one and change the other.
 */
const AMOUNT_COLUMN = "w-44";
const COUNTDOWN_COLUMN = "w-30";
export const RUNOUT_COLUMN = "w-[6.5rem]";

/** One window: dot, label, bar, amount, countdown, and optional run-out slot. */
const LimitRowView: FC<{
	row: LimitRow;
	degraded: boolean;
	showRunout: boolean;
}> = ({ row, degraded, showRunout }) => {
	useI18nLocale();
	const tone = statusTone(row.status);
	return (
		<li className={cn(ROW_SUBGRID, "min-w-0 py-0.5")}>
			<span
				className={cn(
					"size-1.5 shrink-0 rounded-full",
					// A healthy-green dot on a two-hour-old meter is the highest-contrast
					// element in the block saying "fine" while the note says otherwise, so
					// a degraded block's marks drop to the dim ramp. The BAR keeps its
					// quota tint: the fill still means what it measures.
					degraded && tone !== "dim" ? "bg-ink-dim" : DOT_CLASS[tone],
				)}
			/>
			<span
				className={cn(
					// `max-w-44` (`11rem`) caps both the text and the track's `max-content`
					// contribution so track 2 never exceeds `11rem` (see `ROW_GRID`).
					"min-w-0 max-w-44 truncate text-body-sm",
					// A per-model cap is subordinate: indented and dimmer, so a 100%
					// family cap never reads as a dead account (SPEC rule 8).
					row.subordinate ? "ps-3 text-ink-dim" : "text-ink-muted",
				)}
			>
				{row.label}
			</span>
			{row.fraction === null ? (
				// An unmeasurable window gets a DOTTED rule, not an empty track: an
				// empty track is pixel-identical to a bar at zero, which is a claim
				// that nothing has been spent (SPEC rule 4). The TUI draws dots here
				// for the same reason (`usage_bar`'s `BAR_UNKNOWN` branch).
				//
				// `ink-dim`, not `ink-disabled`. This rule is the WHOLE distinction
				// between "reports nothing" and "at zero", which § 2's own test
				// ("would removing it lose information?") makes structural and so
				// subject to the 3:1 floor — and `ink-disabled` is the one role
				// exempt from a floor, measuring 2.00:1 on card in the light brand
				// palette. `ink-dim` is the status dot's own role and clears 4.5:1
				// on every ground in every palette.
				<span
					className={cn("border-ink-dim border-t border-dotted")}
					aria-hidden="true"
				/>
			) : (
				// The track is bounded by `border-control`, the role floored at 3:1,
				// because without a perceivable container the meter stops reading as a
				// meter at BOTH extremes: `sunken` on `surface` is 1.11:1 in the dark
				// brand palette, so a 0% row rendered as blank card and a 100% row as a
				// bare coloured rule with no container around it.
				//
				// This is the STRUCTURAL weight rather than `hairline`, and the § 2
				// test is why: the track is the reference the fill is measured
				// against, so removing it loses the information the bar carries. A
				// hairline is capped BELOW 2:1 by the contrast contract's own ceiling
				// — measured on a re-captured frame it moved the track from 1.11:1 to
				// only 1.15:1, which is not a fix.
				//
				// `h-1.5` rather than `h-1` so the 1px border does not eat half the
				// meter: the interior keeps the original 4px, and the bar's height on
				// the row is unchanged in effect.
				<span
					className={cn(
						"h-1.5 overflow-hidden rounded-xs border border-control bg-sunken",
					)}
					aria-hidden="true"
				>
					<span
						className={cn("block h-full", BAR_CLASS[tone])}
						// A non-zero fraction always fills at least a sliver: a bar that
						// rounds 1% away draws empty for an account that HAS started
						// spending, which is the one reading the bar exists to prevent.
						style={{
							width: `${Math.max(row.fraction * 100, row.fraction > 0 ? 1 : 0)}%`,
						}}
					/>
				</span>
			)}
			<span
				className={cn(
					"truncate text-right font-mono text-mono-sm tabular-nums",
					row.fraction === null ? "text-ink-dim" : "text-ink-muted",
				)}
			>
				{row.amount}
				{row.eligibilityNote && (
					<span className="block font-sans text-meta">
						{row.eligibilityNote}
					</span>
				)}
				<span
					className={cn("sr-only")}
				>{`, ${statusWord(row)}${row.runout ? `, ${row.runout}` : ""}`}</span>
			</span>
			{/* A window with no countdown still occupies its cell, so the rows that do
			    have one stay in a column rather than starting wherever their numbers
			    happened to end.

			    `resets in` is PROSE and stays in the proportional face; only the
			    countdown is machine voice. Branding § 4 forbids mono for prose, and
			    the column still aligns because `tabular-nums` is on the numeral,
			    which is where it was always doing the work. */}
			<span className={cn("truncate text-right text-ink-dim text-meta")}>
				{row.countdown ? (
					<>
						{t("ui.chat.pickers.usage_view.resets_in")}{" "}
						<span className={cn("font-mono text-mono-sm tabular-nums")}>
							{row.countdown}
						</span>
					</>
				) : (
					""
				)}
			</span>
			{showRunout &&
				(row.runout ? (
					/* Trailing inline fragment on the SAME meter row inside fixed track 6
					   — no extra row, card, divider or implicit column. `title` sits on
					   the inner text span so hover explains burn-vs-reset without adding a
					   portal node or tab stop. `tabular-nums` keeps digits from shifting
					   width as the shared clock tick moves. */
					<span
						data-runout-hint=""
						className={cn(
							RUNOUT_COLUMN,
							"truncate text-left font-mono text-meta-sm text-warning tabular-nums",
						)}
					>
						<span title={row.runoutHintTitle}>{row.runout}</span>
					</span>
				) : (
					/* While `showRunout` holds, non-risk rows still occupy track 6 with an
					   empty fixed-width cell (never `display: none` or omitted), so tracks
					   1–5 never shift when a sibling row's hint appears or disappears. */
					<span className={cn(RUNOUT_COLUMN, "shrink-0")} aria-hidden="true" />
				))}
			{row.detail && (
				/* Vendor composition (period splits, own/team breakdowns) spans tracks
				   2..last under the label rather than squeezing the label column or
				   competing with the fixed-width amount and countdown columns. The span
				   stops at track 5 or 6 to match `showRunout` so CSS Grid never creates
				   an implicit track. The optional hint icon shares the line so it adds
				   no row height. */
				<span
					className={cn(
						"col-start-2 flex min-w-0 items-center gap-1 text-ink-dim text-meta",
						showRunout ? "col-span-5" : "col-span-4",
					)}
				>
					<span className={cn("min-w-0 truncate")} title={row.detail}>
						{row.detail}
					</span>
					{row.detailHint && (
						<Tooltip
							content={row.detailHint}
							side="top"
							align="start"
							collisionPadding={8}
							disableHoverableContent
							delayDuration={0}
						>
							{/* Passive trigger: keyboard tab stop and global `html :focus-visible`
							    accent outline only (no `--color-ring` token exists in this theme);
							    `leading-none` keeps the 14px glyph inside the 17.94px meta line box.
							    No `title` (avoids stacking a native tip) and no `role="button"`.
							    aria-label reuses backend-localized `detail_hint` (no desktop key). */}
							<span
								// biome-ignore lint/a11y/noNoninteractiveTabindex: passive tooltip trigger needs a tab stop so keyboard users can open its hint
								tabIndex={0}
								aria-label={row.detailHint}
								data-testid="detail-hint-trigger"
								className={cn(
									"inline-flex shrink-0 cursor-help items-center rounded-xs leading-none text-ink-dim",
								)}
							>
								<Info className={cn("size-3.5")} aria-hidden="true" />
							</span>
						</Tooltip>
					)}
				</span>
			)}
		</li>
	);
};

/**
 * One estimated run-rate line attached directly beneath the spend row it
 * measures (its key/user spend `detail`, or wallet balance for drawdown).
 *
 * A bottom-of-card footer sat below `Total spend` (account/org lifetime spend)
 * on OpenRouter, which visually attributed a key-scoped burn rate to lifetime
 * spend. Binding the lane to the spend row's own grid column carries that scope
 * spatially, so the full translated hint only needs to be one hover (`title`)
 * or screen-reader (`aria-describedby` on the named group) away rather than a
 * repeated prose paragraph on every card. Figures never shrink or ellipsize;
 * only the label truncates defensively if a locale runs long.
 *
 * Its own FC so `useId()` runs per lane rather than inside a `.map` callback.
 * When `attached` is false the outer element is a `<div>` (never a stray `<li>`
 * outside `<ul>`) for the non-attached fallback after the rows list.
 */
const RunRateLane: FC<{ rr: SpendRunRateView; attached: boolean }> = ({
	rr,
	attached,
}) => {
	useI18nLocale();
	const hintId = useId();
	const hint =
		rr.scope === "key"
			? t("ui.chat.pickers.usage_view.run_rate_key_hint")
			: t("ui.chat.pickers.usage_view.run_rate_account_hint");
	const content = (
		/* biome-ignore lint/a11y/useSemanticElements: a fieldset draws default border, padding, and min-inline-size that would break the 20.2px single-line lane inside <ul>; role="group" only gives the label and figures one accessible name. */
		<span
			role="group"
			aria-label={t("ui.chat.pickers.usage_view.spend_run_rates")}
			aria-describedby={hintId}
			title={hint}
			className={cn(
				"min-w-0 items-baseline",
				attached
					? // Tracks 2..5 in BOTH templates: never reaches track 6, so it never
						// creates an implicit column when track 6 is omitted.
						"col-span-4 col-start-2 flex gap-x-3 text-meta"
					: "flex w-full justify-between gap-x-3 text-meta",
			)}
		>
			<span className={cn("min-w-0 truncate text-ink-dim")}>
				{t("ui.chat.pickers.usage_view.daily_run_rate")}
			</span>
			<span
				className={cn(
					"shrink-0 whitespace-nowrap font-mono text-mono-sm tabular-nums",
				)}
			>
				<span className={cn("text-ink-muted")}>{rr.dailyText}</span>
				<span className={cn("text-ink-dim")}>{" · "}</span>
				<span className={cn("text-ink-dim")}>{rr.monthlyText}</span>
			</span>
			<span id={hintId} className={cn("sr-only")}>
				{hint}
			</span>
		</span>
	);
	return attached ? (
		<li className={cn(ROW_SUBGRID, "min-w-0 pt-0 pb-0.5")} title={hint}>
			{content}
		</li>
	) : (
		<div className={cn("mt-1.5 flex min-w-0 items-baseline")} title={hint}>
			{content}
		</div>
	);
};

/**
 * What the block needs to draw and drive one account's reset.
 *
 * Passed in rather than owned here because the state machine, the mutation and
 * the id it mints all live in the container -- a second copy in the presentational
 * half is how a story and the app would drift apart about what `busy` means.
 */
export type UsageResetControls = {
	/** Every account's machine state, keyed by `resetAccountKey`. */
	states: ResetStates;
	/** The model's own predicate, so the chip and the request cannot disagree. */
	canReset: (report: UsageReport) => boolean;
	onAsk: (report: UsageReport) => void;
	onConfirm: (report: UsageReport) => void;
	onCancel: (report: UsageReport) => void;
	onDismiss: (report: UsageReport) => void;
};

/**
 * The ink a result line may take.
 *
 * Three tones, not the five status tones: a result is not a quota window. `ok`
 * is a spent-and-cleared credit, `danger` is the one arm whose fate is unknown,
 * and everything else -- including the outcomes that spent nothing -- is a
 * neutral statement of fact rather than an alarm.
 */
const RESULT_TINT: Record<ResetTone, string> = {
	ok: "text-success",
	muted: "text-ink-muted",
	danger: "text-danger",
};

/** One provider: heading, the window that binds, any note, then every window. */
export const ProviderBlockView: FC<{
	block: ProviderBlock;
	reset?: UsageResetControls;
	/**
	 * Table-wide run-out track switch. `UsageReports` passes the shared value so
	 * ONE table keeps ONE grid; standalone blocks fall back to their own rows.
	 */
	showRunout?: boolean;
}> = ({ block, reset, showRunout }) => {
	useI18nLocale();
	const hasRunoutTrack =
		showRunout ?? block.rows.some((row) => row.runout !== "");
	/*
	 * A report with no `credential_ref` has NO reset state: the map is keyed by
	 * the account a spend would name, and a block that cannot name one is not
	 * offered the control at all (`canReset`). `resetStateFor` answers the idle
	 * state for such a block, so nothing below has to branch on the absence.
	 */
	const resetAccount = resetAccountOf(block.report);
	const resetState = resetStateFor(reset?.states ?? {}, resetAccount);
	const resetLabel = resetAccountLabel(block.report);
	/*
	 * EVERY PHASE CHANGE BELOW UNMOUNTS THE CONTROL THAT HAD FOCUS, so each one
	 * names where focus goes instead: Cancel on the open confirmation (not
	 * Confirm — this is the one action in the panel that spends something the app
	 * cannot refund, so a stray Return must decline), the busy region when the
	 * clicked buttons disable, the result line when the busy region goes, and the
	 * chip (or the block heading, once a spend has left no chip) after Cancel or
	 * Dismiss. Left alone, focus fell to `<body>` after every outcome and a
	 * keyboard user's next Tab restarted from the top of the dialog (review round
	 * 1, M3).
	 *
	 * The guard is "focus was DROPPED", not "this block changed": a second
	 * account's settle can arrive while the user is reading the first one, and a
	 * result that grabbed focus would move them off the sentence they were on.
	 */
	const sectionRef = useRef<HTMLElement>(null);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const busyRef = useRef<HTMLDivElement>(null);
	const chipRef = useRef<HTMLButtonElement>(null);
	const resultRef = useRef<HTMLOutputElement>(null);
	const headingRef = useRef<HTMLHeadingElement>(null);
	const previousPhase = useRef(resetState.phase);
	useEffect(() => {
		const previous = previousPhase.current;
		previousPhase.current = resetState.phase;
		if (previous === resetState.phase) return;
		const active = document.activeElement;
		/*
		 * Focus is this block's to move when it was DROPPED (the control unmounted
		 * and the document fell back to `<body>`) or when it still sits on a
		 * control this transition just retired — the result line, Dismiss, Retry,
		 * Cancel. It is NOT this block's to move when the user is somewhere else in
		 * the dialog: another account's settle arrives while they are reading, and a
		 * result that grabbed focus would pull them off the sentence they were on.
		 */
		const insideBlock =
			active !== null && (sectionRef.current?.contains(active) ?? false);
		const moveToBlock =
			active === null ||
			active === document.body ||
			(Boolean(insideBlock) &&
				active !== chipRef.current &&
				active !== headingRef.current);
		if (resetState.phase === "confirm") {
			cancelRef.current?.focus();
			return;
		}
		if (resetState.phase === "busy") {
			busyRef.current?.focus();
			return;
		}
		if (resetState.phase === "result") {
			if (moveToBlock) resultRef.current?.focus();
			return;
		}
		// idle: Cancel and Dismiss both land here from a control that retired.
		if (moveToBlock) (chipRef.current ?? headingRef.current)?.focus();
	}, [resetState.phase]);
	const confirming =
		resetState.phase === "confirm" || resetState.phase === "busy";
	const busy = resetState.phase === "busy";
	const credits = block.report.resets_available ?? 0;
	/* Bind the estimated rate to the spend stream it estimates, never to an
	 * adjacent balance or lifetime `Total spend` row. Key scope prefers
	 * OpenRouter's `openrouter:spend` then Radient's `radient:key-spend`, and
	 * otherwise the first row with a stable `:key-spend` id suffix. Account
	 * scope prefers Radient's own `user-spend` and otherwise the first row
	 * carrying spend context (`detail`, e.g. DeepSeek's paid/granted balance
	 * split); an unknown anchor falls back below the list rather than guessing
	 * a row. */
	const runRateAnchorId = (() => {
		if (!block.spendRunRate) return null;
		const ids = new Set(block.rows.map((r) => r.limit.id));
		if (block.spendRunRate.scope === "key") {
			if (ids.has("openrouter:spend")) return "openrouter:spend";
			if (ids.has("radient:key-spend")) return "radient:key-spend";
			const keySpend = block.rows.find((r) =>
				r.limit.id.endsWith(":key-spend"),
			);
			return keySpend ? keySpend.limit.id : null; // fallback at bottom of rows
		}
		if (ids.has("radient:user-spend")) return "radient:user-spend";
		const firstDetail = block.rows.find((r) => r.detail !== "");
		return firstDetail ? firstDetail.limit.id : null; // e.g. DeepSeek balance drawdown
	})();
	return (
		<section
			ref={sectionRef}
			className={cn("rounded-md border border-hairline bg-surface px-3 py-2.5")}
		>
			<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
				{/* A focus FALLBACK, not a tab stop: when a definitive outcome takes the
				    chip away there is no reset control left in this block, and the user
				    who dismissed the result line has to land somewhere in the block they
				    were reading rather than back at the top of the dialog. */}
				<h3
					ref={headingRef}
					tabIndex={-1}
					className="font-medium text-body-sm text-ink"
				>
					{block.report.provider === GOOGLE_AI_ULTRA_PROVIDER
						? GOOGLE_AI_ULTRA_NAME
						: block.report.provider}
				</h3>
				{block.report.identity && (
					<span className="truncate text-ink-muted text-meta">
						{block.report.identity}
					</span>
				)}
				{/*
				 * The reset chip rides the heading line that already exists, between the
				 * account and the binding cluster: it is a property of THIS account and
				 * belongs beside its name, and putting it on a row of its own would move
				 * every window down for an affordance most accounts do not have. It is
				 * drawn only while a confirmation is not already open, and the binding
				 * cluster keeps `ms-auto`, so its presence never re-flows the numbers on
				 * the right.
				 */}
				{reset &&
					resetAccount &&
					!confirming &&
					reset.canReset(block.report) && (
						<Button
							ref={chipRef}
							variant="tonal"
							size="sm"
							type="button"
							className={cn(
								"h-6 px-2 font-semibold text-meta hover:bg-hairline",
							)}
							/*
							 * DESIGN ROUND 1, D1. As a `ghost` chip this was `ink-muted` at 12 px
							 * on a transparent ground — the SAME colour, size and background as
							 * the account address beside it, differing only by weight, and it
							 * echoed the "resets in 4d" column on the row below. Readers took it
							 * for a second count rather than a control, which is why the one
							 * affordance this surface adds was invisible. `tonal` is the existing
							 * token for a quiet but VISIBLE action (sunken ground, body ink,
							 * >= 7.10:1 on all 59 palettes); `h-6` brings it to the 24 px target
							 * floor. It stays inside the heading line, so no row is added — the line
							 * itself is 24 px instead of 20, which is the 4.5 px design round 2
							 * measured and the price of the target floor.
							 *
							 * `hover:bg-hairline`, not the variant's own `hover:bg-surface`: surface
							 * IS the card, so hovering erased the fill and the chip collapsed back
							 * into the plain-bold-text look this finding was about (round 2, D6).
							 */
							/*
							 * The spoken name carries the COUNT the chip draws: the visible
							 * label is "Reset · 3", so an accessible name without the number
							 * leaves a screen-reader user without the one fact the chip exists
							 * to show, and voice control cannot target the label they can see
							 * (WCAG 2.5.3, review round 1 m2). It also no longer promises a
							 * spend — the click opens a confirmation.
							 */
							aria-label={t("ui.chat.usage_reset.chip_label", {
								account: resetLabel,
								count: credits,
							})}
							title={t("ui.chat.usage_reset.chip_label", {
								account: resetLabel,
								count: credits,
							})}
							onClick={() => reset.onAsk(block.report)}
						>
							{t("ui.chat.usage_reset.chip", { count: String(credits) })}
						</Button>
					)}
				{/* The binding window is stated on the block's FIRST row because "can I
			    keep working" is the question the view is opened to answer; leaving
			    it to be found among equals is what the TUI's header fixed.

			    The percentage and the countdown take the SAME fixed widths as the
			    rows' amount and countdown columns. Right-aligning the cluster as a
			    unit landed the percentage at a different x in every block — and in
			    a block with no countdown it slid into the countdown column
			    entirely — so reading down the first line of each block, the number
			    jumped horizontally and once changed which column it was in. That
			    undercuts the one-table scan the layout is built for. */}
				{block.binding && (
					<span className={cn("ms-auto flex items-baseline gap-x-2")}>
						<span
							className={cn(
								AMOUNT_COLUMN,
								"truncate text-right text-meta",
								TINT_CLASS[statusTone(block.binding.status)],
							)}
						>
							{block.binding.label}{" "}
							<span className={cn("font-mono text-mono-sm tabular-nums")}>
								{block.binding.percent}
							</span>
						</span>
						<span
							className={cn(
								COUNTDOWN_COLUMN,
								"truncate text-right text-ink-dim text-meta",
							)}
						>
							{block.binding.countdown ? (
								<>
									{t("ui.chat.pickers.usage_view.resets_in")}{" "}
									<span className={cn("font-mono text-mono-sm tabular-nums")}>
										{block.binding.countdown}
									</span>
								</>
							) : (
								""
							)}
						</span>
						{/* When track 6 is rendered, reserve it + gap here too so heading
						    amount and countdown right edges land exactly over tracks 4 and 5.
						    When track 6 is omitted, omitting this spacer aligns them without it. */}
						{hasRunoutTrack && (
							<span
								className={cn(RUNOUT_COLUMN, "shrink-0")}
								aria-hidden="true"
							/>
						)}
					</span>
				)}
				{/* With no meters at all there is no binding window to protect, so the
			    heading may carry the probe failure itself. */}
				{!block.binding &&
					block.report.state === "unavailable" &&
					!hasMuseAllowanceNote(block.report) && (
						<span className={cn("ms-auto text-ink-dim text-meta")}>
							{t("ui.chat.pickers.usage_view.usage_unavailable")}
						</span>
					)}
			</div>
			{/*
			 * THE CONFIRMATION, inline in the block it spends on.
			 *
			 * Inline rather than a second dialog: the picker IS a dialog, and a modal
			 * opened on top of it would hide the rows the decision is about ("is this
			 * the exhausted account?") exactly when the user needs them. Inline also
			 * keeps Esc meaning "close the panel" rather than "dismiss a modal inside
			 * it".
			 *
			 * The cost sentence replaces the confirmation heading's room while busy:
			 * the buttons are inert there, and the one thing worth reading is which
			 * account the app is still waiting on (`busy` explains the wait instead of
			 * re-stating a cost that has already been paid or refused).
			 */}
			{reset && resetAccount && confirming && (
				<div
					ref={busyRef}
					tabIndex={-1}
					className={cn(
						"mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-sm bg-sunken px-2 py-1.5",
					)}
				>
					<div className={cn("min-w-0")}>
						<p className={cn("text-body-sm text-ink")}>
							{t("ui.chat.usage_reset.confirm_title", { account: resetLabel })}
						</p>
						<p className={cn("text-meta text-ink-muted")}>
							{busy
								? t("ui.chat.usage_reset.busy", { account: resetLabel })
								: t("ui.chat.usage_reset.confirm_cost", { count: credits })}
						</p>
					</div>
					<div className={cn("ms-auto flex items-center gap-2")}>
						<Button
							ref={cancelRef}
							variant="secondary"
							size="sm"
							type="button"
							disabled={busy}
							onClick={() => reset.onCancel(block.report)}
						>
							{t("ui.common.actions.cancel")}
						</Button>
						<Button
							variant="primary"
							size="sm"
							type="button"
							disabled={busy}
							onClick={() => reset.onConfirm(block.report)}
						>
							{busy
								? t("ui.chat.usage_reset.busy_action")
								: t("ui.common.actions.confirmation_modal.confirm")}
						</Button>
					</div>
				</div>
			)}
			{/*
			 * THE RESULT LINE, and it outlives the chip.
			 *
			 * The spend is what makes the chip disappear (the refreshed report carries
			 * zero credits), so a result rendered only beside the chip would vanish at
			 * the exact moment it has something to report. It is therefore its own line,
			 * keyed on the STATE rather than on `canReset`, and it stays until the user
			 * dismisses it or another attempt replaces it.
			 *
			 * The status node is MOUNTED EMPTY and filled on settle -- a live region
			 * announces a change to a node already in the document, and text that
			 * arrives with the node is its initial content (the same measurement that
			 * fixed the panel's own announcement region).
			 */}
			{reset && resetAccount && (
				<div className={cn("flex flex-wrap items-baseline gap-x-2 pt-1")}>
					{/* A programmatic landing spot, never a tab stop: focus arrives here
					    when the busy region unmounts, and the node is in the tab order only
					    through `tabIndex={-1}`'s absence from it. */}
					<output
						ref={resultRef}
						tabIndex={-1}
						className={cn(
							"min-w-0 text-meta",
							resetState.phase === "result"
								? RESULT_TINT[resetOutcomeTone(resetState.result.outcome)]
								: undefined,
						)}
					>
						{resetState.phase === "result"
							? resetOutcomeText(resetState.result, resetLabel)
							: ""}
					</output>
					{resetState.phase === "result" && (
						<span className={cn("ms-auto flex items-center gap-1")}>
							{/*
							 * Retry is offered only where a retry is both meaningful and safe:
							 * the two non-definitive outcomes. It re-opens the CONFIRMATION
							 * rather than firing a second request from a result line -- a spend
							 * always asks first -- and the id it will carry is the one already
							 * owed, which is what makes the failed line's promise true.
							 */}
							{(resetState.result.outcome === "failed" ||
								resetState.result.outcome === "refused") && (
								<Button
									variant="ghost"
									size="sm"
									type="button"
									className={cn("h-5 px-1.5 text-meta")}
									onClick={() => reset.onAsk(block.report)}
								>
									{t("ui.common.actions.retry")}
								</Button>
							)}
							<Button
								variant="ghost"
								size="sm"
								type="button"
								className={cn("h-5 px-1.5 text-meta")}
								onClick={() => reset.onDismiss(block.report)}
							>
								{t("ui.common.actions.dismiss")}
							</Button>
						</span>
					)}
				</div>
			)}
			{block.note && (
				<p
					className={cn(
						"pt-1 text-meta",
						// A dead grant names a remedy the user can act on, so it is the one
						// note that earns the danger role; staleness is a fact, not a fault.
						block.report.state === "reauth_required"
							? "text-danger"
							: "text-ink-dim",
					)}
				>
					{block.note}
				</p>
			)}
			{block.rows.length > 0 ? (
				<ul
					className={cn(
						hasRunoutTrack ? ROW_GRID_WITH_RUNOUT : ROW_GRID,
						"pt-1.5",
					)}
				>
					{block.rows.map((row) => (
						<Fragment key={row.limit.id}>
							<LimitRowView
								row={row}
								degraded={block.degraded}
								showRunout={hasRunoutTrack}
							/>
							{block.spendRunRate && runRateAnchorId === row.limit.id && (
								<RunRateLane rr={block.spendRunRate} attached />
							)}
						</Fragment>
					))}
				</ul>
			) : (
				/* A block holding only its heading reads as a rendering defect rather
			   than as an answer, which is why the TUI prints the same line. */
				block.emptyNote && (
					<p className={cn("pt-1.5 text-ink-dim text-meta")}>
						{block.emptyNote}
					</p>
				)
			)}
			{block.spendRunRate && runRateAnchorId === null && (
				<RunRateLane rr={block.spendRunRate} attached={false} />
			)}
		</section>
	);
};

export type UsageReportsProps = {
	reports: UsageReport[];
	/** `cached` or `live`, as the response labelled itself. */
	source: string;
	/** The clock countdowns are measured from. Pinned by stories and tests. */
	now: number;
	/**
	 * The reset surface, when the container has one.
	 *
	 * Optional because this component is also what the stories render without a
	 * backend: absent means no chip, no confirmation and no result line, and every
	 * other state of the table is unchanged. A story that wants the chip supplies
	 * its own controls -- the same controls the container builds, not a
	 * story-only imitation.
	 */
	reset?: UsageResetControls;
};

/**
 * The report table. Pure: no query, no clock, no state.
 *
 * One table rather than one per provider (SPEC rule 9): the amount and
 * countdown columns are fixed-width and right-aligned across every block, so
 * the blocks scan as one table instead of several that happen to be stacked.
 */
export const UsageReports: FC<UsageReportsProps> = ({
	reports,
	now,
	reset,
}) => {
	useI18nLocale();
	// The baseline blocks are aged against is the set's newest CONFIRMATION, not
	// the response's stamp. See `newestConfirmedMs` for what the difference cost.
	const blocks = providerBlocks(reports, now, newestConfirmedMs(reports, now));
	// SPEC rule 9 (ONE table) applies to track 6 too: reserve the run-out column
	// for every block iff ANY row across all blocks shows a run-out hint.
	const showRunout = blocks.some((block) =>
		block.rows.some((row) => row.runout !== ""),
	);
	return (
		<div className={cn("flex flex-col gap-2")}>
			{blocks.map((block, index) => (
				<ProviderBlockView
					// Provider is NOT unique: one provider can hold several logged-in
					// accounts, and a real cached response on this machine carried five
					// `anthropic` reports at once. Keying by provider alone collapsed
					// them into one React child. Identity disambiguates them where the
					// vendor supplies one, and the index is the backstop for the
					// providers that report none (openrouter sends `identity: null`).
					key={`${block.report.provider}:${block.report.identity ?? index}`}
					block={block}
					reset={reset}
					showRunout={showRunout}
				/>
			))}
		</div>
	);
};

/**
 * The toolbar's left half: the window tally.
 *
 * Renders nothing at all when there are no windows to count — `statsTerms`
 * returns an empty list for an empty set, and an empty element still occupies
 * a line box, which leaves the loading and empty states with a blank strip
 * above the body that reads as a missing element rather than an absent one.
 *
 * The COUNTS are monospace and the words are not. This is a ~50-character
 * sentence carrying about 8 numerals, and setting the whole of it in mono is
 * what made the toolbar read as console output beside the proportional button
 * on the same row (branding § 4: monospace is machine voice, never prose).
 */
export const UsageTally: FC<{ reports: UsageReport[] }> = ({ reports }) => {
	const terms = statsTerms(collectStats(reports));
	if (terms.length === 0) return null;
	return (
		<span className={cn("text-ink-dim text-meta")}>
			{terms.map((term, index) => (
				<span key={term.label}>
					{index > 0 ? " · " : ""}
					<span className={cn("font-mono text-mono-sm tabular-nums")}>
						{term.count}
					</span>{" "}
					{term.label}
				</span>
			))}
		</span>
	);
};

/**
 * The loading body: rows shaped like the blocks that will replace them.
 *
 * A bare "Loading" in a large empty body reads thin rather than deliberate,
 * and this view is a list, which is exactly what the repository's `Skeleton`
 * primitive is for. Three blocks because that is the common account count;
 * the shapes match `ProviderBlockView`'s heading-plus-rows so the transition
 * to real content is not a relayout the eye reads as a jump.
 *
 * `aria-hidden` with a live region beside it: a screen reader should hear
 * "loading provider usage" once, not a description of eleven grey rectangles.
 */
const UsageSkeleton: FC<{ showRunout?: boolean }> = ({
	showRunout = false,
}) => {
	useI18nLocale();
	return (
		<div className={cn("flex flex-col gap-2")}>
			<output className={cn("sr-only")}>
				{t("ui.chat.pickers.usage_view.loading_provider_usage")}
			</output>
			{[0, 1, 2].map((block) => (
				<section
					key={block}
					className={cn(
						"rounded-md border border-hairline bg-surface px-3 py-2.5",
					)}
					aria-hidden="true"
				>
					<Skeleton className={cn("h-3.5 w-40")} />
					<div className={cn("flex flex-col gap-2 pt-3")}>
						{[0, 1].map((row) => (
							<div
								key={row}
								className={cn(showRunout ? ROW_GRID_WITH_RUNOUT : ROW_GRID)}
							>
								<Skeleton className={cn("size-1.5 rounded-full")} />
								<Skeleton className={cn("h-3 w-24")} />
								<Skeleton className={cn("h-1.5")} />
								<Skeleton className={cn("h-3 w-20 justify-self-end")} />
								<Skeleton className={cn("h-3 w-16 justify-self-end")} />
								{showRunout && (
									<Skeleton className={cn(RUNOUT_COLUMN, "h-3")} />
								)}
							</div>
						))}
					</div>
				</section>
			))}
		</div>
	);
};

/**
 * What the polite region says while a read is out, one sentence per mode.
 *
 * Two sentences rather than the action's label repeated, because the region
 * exists for the user who cannot see the button relabel — and the check's
 * sentence used to be byte-identical to the label beside it, which is the echo
 * that made the region redundant to anyone who could see it (design D2).
 *
 * They are module constants rather than inline literals so the region's text is
 * a function of the STATE alone: React bails out of an identical string, so a
 * re-render of the same in-flight state mutates nothing and the announcement
 * cannot repeat. The wording is deliberately not the ask's either — a
 * cache-aware check must not read as the forced, every-provider ask the user
 * has to have pressed.
 */
const CHECK_ANNOUNCEMENT = () =>
	t("ui.chat.pickers.usage_view.checking_for_an_updated_usage_report");
const ASK_ANNOUNCEMENT = () =>
	t("ui.chat.pickers.usage_view.getting_fresh_usage_from_providers");

export type UsageDialogProps = {
	onClose: () => void;
	/** The payload, or null while it is loading or has failed. */
	payload: UsagePayload | null;
	loading?: boolean;
	/** The query's own message; rendered in place of the table. */
	error?: string | null;
	/** A local check or live fetch is in flight. */
	fetching?: boolean;
	/** Whether the user has explicitly asked for live numbers. */
	asked?: boolean;
	/** The scope can show observations but has no live quota action. */
	passiveOnly?: boolean;
	/** Omitted until the local census licenses a probe, or for passive scopes. */
	onFetchLive?: () => void;
	/**
	 * What the last completed ask did, or null before the first one settles.
	 *
	 * A repeat ask that returns the same numbers changes nothing on screen, so
	 * without a receipt the button is indistinguishable from the inert one it
	 * replaced — the user cannot tell "asked and nothing changed" from "the
	 * click did nothing". This is also the only place a failed ask is reported
	 * once there are cached numbers to keep rendering behind it.
	 */
	outcome?: { tone: "info" | "error"; text: string } | null;
	/** The clock ages and countdowns are measured from. Pinned by stories. */
	now: number;
	/**
	 * The reset surface, when the container has one; the stories pass their own.
	 *
	 * It rides the DIALOG rather than the table so the confirmation and result
	 * lines are reachable from the same contract the container builds, and so a
	 * story can render any phase without a backend.
	 */
	reset?: UsageResetControls;
};

/**
 * The whole `/usage` dialog, with no data fetching in it.
 *
 * This is the component the stories render, and it is the SHIPPED dialog
 * rather than a story-only imitation of one — `UsageView` below adds a query
 * and nothing else. A story that rebuilt the chrome would be evidence about
 * the story, so every state a reviewer has to judge (loading, empty, error,
 * stale, unavailable, a dead grant) is reachable here from fixtures alone.
 */
export const UsageDialog: FC<UsageDialogProps> = ({
	onClose,
	payload,
	loading = false,
	error = null,
	fetching = false,
	asked = false,
	passiveOnly = false,
	onFetchLive,
	outcome = null,
	now,
	reset,
}) => {
	// The local clock already repaints countdowns. Age passive receipts on that
	// same tick, including the tally, without re-querying or buying inference.

	useI18nLocale();
	const reports = (payload?.reports ?? []).map((report) =>
		currentUsageReport(report, now),
	);
	const actionRef = useRef<HTMLButtonElement>(null);
	const bodyRef = useRef<HTMLElement>(null);

	/*
	 * The loading body is for a first paint with nothing to show, never for a
	 * refresh over data already on screen. Both halves matter:
	 *
	 * - With a payload in hand the table STAYS UP while a live ask is out. It
	 *   used to be replaced by the word `Loading` for the whole multi-second
	 *   provider probe, taking the tally with it.
	 * - The empty-state copy ("No usage reports. Sign in to a provider…") must
	 *   never render for a query that has data. During a failed ask's retry
	 *   backoff the container reports neither loading nor fetching, and the body
	 *   fell through to that copy in front of a user who plainly has reports —
	 *   not a sparse state but a false statement about their situation.
	 */
	const showSkeleton = loading && !payload;

	/*
	 * Keep focus in the dialog when the action disables itself mid-flight.
	 *
	 * A disabled element cannot hold focus, so activating the button dropped
	 * focus to `<body>` and a keyboard user's next Tab restarted from the top of
	 * the document. The scroll region is the right catcher rather than the
	 * dialog frame: it is the thing the user most likely wants next, and it is
	 * where the numbers they just asked to refresh will appear.
	 */
	useEffect(() => {
		if (!fetching) return;
		const active = document.activeElement;
		if (active && active !== document.body && active !== actionRef.current)
			return;
		bodyRef.current?.focus();
	}, [fetching]);

	/*
	 * The polite region's sentence, held in state so the region can be MOUNTED
	 * EMPTY and filled afterwards — the difference between an announcement and
	 * silence, as the region's own comment explains (design D2, code R9).
	 *
	 * The dependencies are the in-flight STATE, not the render: writing the same
	 * string back is a no-op in React and mutates nothing, so a plain re-render
	 * of an open dialog cannot repeat the sentence. Clearing it when nothing is in
	 * flight is what keeps the region silent at rest and after a settle.
	 */
	const [announcement, setAnnouncement] = useState("");
	useEffect(() => {
		setAnnouncement(
			fetching ? (asked ? ASK_ANNOUNCEMENT() : CHECK_ANNOUNCEMENT()) : "",
		);
	}, [fetching, asked]);

	return (
		<PickerHost
			open
			onClose={onClose}
			title={t("ui.chat.pickers.usage_view.provider_usage")}
			wide
			// `58rem` (`928px`) gives meter bars room alongside `11rem` amounts and
			// `7.5rem` countdowns; `w-full` (`100%` of viewport) keeps narrow windows
			// inside the viewport, as `DialogContent`'s default does. Scoped to this
			// dialog via `contentClassName` — `wide` is unchanged.
			contentClassName="w-full max-w-[58rem]"
			// At four or more accounts the table is taller than the body, which is
			// the DEFAULT state for anyone with several logins rather than an edge
			// case, so the fold needs to read as a fold.
			bodyScrolls
			result={outcome}
			description={
				payload
					? // Aged from the newest CONFIRMATION in the set, not from the
						// response's own stamp: the route stamps a cached response with
						// the server clock at response time, so ageing it against itself
						// made this line structurally `Cached report, just now.` above
						// blocks the same frame dated `1h ago`.
						describeSource(
							payload.source,
							newestConfirmedMs(reports, payload.fetched_at),
							now,
						)
					: t(
							"ui.chat.pickers.usage_view.quota_and_usage_as_the_providers_report_it",
						)
			}
			toolbar={
				// `ms-auto` on the action rather than `justify-between` on the row:
				// the tally renders nothing when there are no windows, and with
				// `justify-between` its absence left the button sitting at the left
				// edge of the toolbar instead of staying where it always is.
				<div className="flex items-center gap-3">
					<UsageTally reports={reports} />
					{/* Named for what it does to the world, not for the widget: the
					    button reaches every signed-in provider's usage endpoint, which
					    is slow and rate-limited, so "ask" is the honest verb. In-flight
					    state is the label, not a spinner — there is nothing to watch.

					    The in-flight label distinguishes the two fetches this view
					    makes, because only one of them is an ask. Opening the dialog
					    checks the backend's cache-aware usage path; it is not the user's
					    explicit forced ask. Keep that in-flight state distinct so the
					    receipt and repeat-ask promise only describe an actual click. */}
					{/*
					 * The polite region names whichever read is in flight, including the
					 * automatic check this view runs on every open.
					 *
					 * IT IS MOUNTED EMPTY AND FILLED FROM AN EFFECT, and that is the finding
					 * rather than a style choice (design D2, code R9). A live region announces
					 * a CHANGE to a region already in the document; text that arrives WITH the
					 * node is its initial content. This region used to be rendered with its
					 * sentence inside it, and that was measured as one insertion with no
					 * `characterData` record — so the automatic check, the announcement it was
					 * added for, announced nothing at all. `announcement` is written by the
					 * effect below, after the region exists.
					 *
					 * It used to stay silent for that check, on the argument that the button's
					 * relabel is enough — but that relabel happens on a control the user is not
					 * on (`activeElement` is BODY while the check runs), so a screen-reader
					 * user got no in-flight state for the flow this view exists to fix (UX
					 * U3). Its sentence is its own rather than the button's: see
					 * `CHECK_ANNOUNCEMENT`.
					 */}
					<output aria-live="polite" className={cn("sr-only")}>
						{announcement}
					</output>
					{/*
					 * The action is disabled for the user's OWN ask, never for a background
					 * read.
					 *
					 * `disabled={fetching}` took it out of the tab order for the whole
					 * automatic check on every open (measured: it was not tabbable until
					 * the check settled), so the one control that shortens the wait was
					 * the one the wait switched off (UX U1, second half). A read the user
					 * did not start must not block the control they did.
					 */}
					{onFetchLive && (
						<Button
							ref={actionRef}
							className={cn("ms-auto")}
							variant="ghost"
							size="sm"
							type="button"
							onClick={onFetchLive}
							disabled={asked && fetching}
						>
							{fetching
								? asked
									? t("ui.chat.pickers.usage_view.asking_providers")
									: t("ui.chat.pickers.usage_view.checking_provider_usage")
								: asked
									? t("ui.chat.pickers.usage_view.ask_providers_again")
									: t("ui.chat.pickers.usage_view.ask_providers_now")}
						</Button>
					)}
					{fetching && !onFetchLive && !passiveOnly && (
						<span className="ms-auto text-ink-muted text-meta">
							{t("ui.chat.pickers.usage_view.checking_provider_usage")}
						</span>
					)}
				</div>
			}
			body={
				/*
				 * A labelled, focusable scroll region.
				 *
				 * Most rows are plain `li`s with nothing focusable in them (only a
				 * row with a `detail_hint` has a tooltip trigger), so without
				 * `tabIndex` the container usually could not receive focus and
				 * PageDown / End / arrows did nothing at all — at real-account
				 * density roughly two thirds of the content sits below the fold,
				 * which locked it behind a mouse wheel. Its own labelled tab stop
				 * makes scrolling reachable regardless of which rows have hints.
				 *
				 * The name describes the REGION, not the screen it is on: named
				 * `Provider usage` it duplicated the dialog title, so a screen reader
				 * read "Provider usage region" inside "Provider usage dialog" and the
				 * tab stop said nothing new about where focus had landed (UX U11).
				 *
				 * Esc is unaffected: the dialog's handler is on the Radix content
				 * element above this, and nothing here stops propagation.
				 */
				<section
					ref={bodyRef}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tab stop IS the fix; a labelled scroll container with no focusable descendant has to be focusable or a keyboard user cannot reach its content at all.
					tabIndex={0}
					aria-label={t("ui.chat.pickers.usage_view.report_list")}
					className={cn("block rounded-sm")}
				>
					{showSkeleton ? (
						<UsageSkeleton />
					) : error ? (
						<p className={cn("text-body-sm text-danger")}>{error}</p>
					) : /*
					 * The empty state is a claim about the ANSWER, so it requires one.
					 *
					 * `reports.length === 0` alone is also true when no response has
					 * arrived at all, and every branch above it is about a state that
					 * has a payload or an error — so a load that had neither fell
					 * through to here and told a user whose backend was merely down
					 * that they should go sign in to a provider (UX U8, second
					 * consequence). Requiring the payload makes the copy say only what
					 * it can know: the providers answered, and reported nothing.
					 */
					payload && reports.length === 0 ? (
						<p className={cn("text-body-sm text-ink-muted")}>
							{passiveOnly
								? t("ui.chat.pickers.usage_view.usage_unavailable")
								: t(
										"ui.chat.pickers.usage_view.no_usage_reports_sign_in_to_a_provider_that_publishes_quota_then_ask_pro",
									)}
						</p>
					) : reports.length === 0 ? (
						/* No answer yet and nothing to show: the in-flight state, which the
						   toolbar label is already reporting. Never the empty-state copy. */
						<UsageSkeleton />
					) : (
						<UsageReports
							reports={reports}
							source={payload?.source ?? "cached"}
							now={now}
							reset={reset}
						/>
					)}
				</section>
			}
		/>
	);
};

/**
 * How often an open dialog re-reads the clock.
 *
 * `now` is read once per render and nothing else re-renders this tree, so
 * without a tick a dialog left open froze: a countdown kept saying `resets in
 * 1m` an hour after the window had rolled over, pointing at a past event. The
 * TUI repaints on a timer for the same reason.
 *
 * 30s rather than 1s because every value on screen is rendered at
 * minute-or-coarser resolution (`format_countdown`, `format_age`), so a
 * faster tick would re-render the tree without changing a single character.
 */
const CLOCK_TICK_MS = 30_000;

/**
 * The `usage.get` query, exactly as the container issues it.
 *
 * Exported as options rather than inlined so the wiring is assertable: the two
 * majors this view shipped with were both about what the query does over time
 * (a key switch blanking the table, an ask that never re-asked), which a test
 * can only attack by driving these real options through react-query.
 *
 * The query has three modes: a cache snapshot, a non-forced live check on open,
 * and a forced live ask initiated by the user. Mode is part of the key so each
 * answer remains distinct; only the explicit ask bypasses the backend cache.
 */
export type UsageQueryMode = "cached" | "auto" | "ask";

const isPassiveUsage = (payload: UsagePayload) =>
	// Core's census knows about queryable accounts that have no cached report.
	// Only infer from report rows for legacy replies that omit the capability.
	typeof payload.probe_available === "boolean"
		? !payload.probe_available
		: payload.reports.some(
				(row) => row.provider === GOOGLE_AI_ULTRA_PROVIDER,
			) &&
			payload.reports.every(
				(row) =>
					row.provider === GOOGLE_AI_ULTRA_PROVIDER ||
					row.provider === "meta-muse",
			);

/**
 * A payload the view keeps rendering after the read that produced it settled.
 *
 * `provider` is the `/usage <provider>` scope it belongs to, and `live` records
 * whether a live read produced it — the two facts the store's precedence rule
 * needs (review R8, QA Q1/R9). Both are here rather than in two refs because a
 * payload's scope and its provenance are only meaningful together.
 */
type HeldUsage = {
	provider: string | undefined;
	payload: UsagePayload;
	live: boolean;
};

/**
 * What may be painted from the last-known store for `provider`, or null.
 *
 * The ref outlives the provider argument, so the store can hold a payload that
 * belongs to another scope; rendering it under this one would misattribute one
 * provider's numbers to another. The same provider check the writers make, in
 * one place so a third writer cannot skip it.
 */
const adoptedPayload = (
	held: HeldUsage | null,
	provider: string | undefined,
): UsagePayload | null =>
	// `held && ...` rather than optional chaining: an absent entry and an absent
	// provider argument would both read as `undefined`, and `undefined === undefined`
	// would then serve a null store's payload.
	held && held.provider === provider ? held.payload : null;

/*
 * Ask identities must outlive a picker mount. Closing `/usage` unmounts it, so
 * a component-local counter would reuse a still-cached forced query next time.
 */
let usageAskSequence = 0;
export const nextUsageAskId = () => ++usageAskSequence;

/**
 * Which slot of the query key carries the `/usage <provider>` scope.
 *
 * The key is built once, in `usageQueryOptions` below, and the placeholder rule
 * inside it has to ask the same question of an OLDER key — so the slot is named
 * here rather than written as a bare index in two places that could drift.
 */
export const USAGE_PROVIDER_KEY_SLOT = 2;

export const usageQueryOptions = (
	provider: string | undefined,
	mode: UsageQueryMode,
	requestId = 0,
) =>
	({
		queryKey: [
			"desktop",
			"usage",
			provider ?? "",
			mode,
			mode === "ask" ? requestId : 0,
		] as const,
		queryFn: () =>
			desktopResult<UsagePayload>({
				op: "usage.get",
				provider,
				// A scoped Ultra read only opens the local observation store. In an
				// unscoped request core excludes Ultra from its provider probe path.
				live: provider !== GOOGLE_AI_ULTRA_PROVIDER && mode !== "cached",
				refresh: provider !== GOOGLE_AI_ULTRA_PROVIDER && mode === "ask",
			}),
		/*
		 * Opening `/usage` must re-check even if an earlier open left a recent
		 * `auto` result in React Query's cache: a newly stored login is invisible
		 * until the backend is asked again. This is a cache-aware backend read, not
		 * a forced provider probe, so it avoids spending rate-limited quota calls.
		 *
		 * TWO options, because the mount path and the key-switch path consult
		 * DIFFERENT ones — and until this round only the mount path was covered, so
		 * the guarantee was inert on the open that matters (review R1/Q1).
		 * `refetchOnMount` is read only by `QueryObserver.onSubscribe`, so it fires
		 * because this view now ENTERS on the `auto` key rather than switching to
		 * it; every other way into the key — a provider-argument change, a
		 * remount — goes through `setOptions`, which is gated on `isStale` and
		 * never looks at `refetchOnMount`. `staleTime: 0` is what makes `isStale`
		 * permanently true, so both paths re-check. With the app's 5-minute
		 * default the second path issued NO request at all, and the reported flow —
		 * store a Radient login, reopen `/usage` seconds later — still showed the
		 * old provider set.
		 */
		...(mode === "auto"
			? { refetchOnMount: "always" as const, staleTime: 0 }
			: {}),
		/*
		 * Keep the cached table on screen while the live key loads — FOR THIS
		 * PROVIDER ONLY, which the mode change is not.
		 *
		 * Because `live` is in the key, asking for live numbers starts a query
		 * with no cached entry: `data` was `undefined` and `isLoading` true for
		 * the whole multi-second, every-provider, rate-limited probe, and the body
		 * replaced the table with the word `Loading`. The TUI paints cached
		 * reports while the fetch runs behind them (`UsagePanel.show_cached`), and
		 * the dialog already renders that state from `payload` + `fetching` — this
		 * is the wiring that lets the container produce it.
		 *
		 * `keepPreviousData` is unqualified, and that is the same defect one layer
		 * down from the last-known store (QA R9): the picker re-renders this
		 * container when the slash line changes, so changing `/usage <provider>`
		 * would carry the PREVIOUS provider's payload into the new scope — under the
		 * new scope's heading, with the age line reading as if those numbers were
		 * that provider's. A mode change must keep the table up; a SCOPE change must
		 * not, and the scope is the third slot of the key this same function builds.
		 * The previous query is handed to this callback, so the rule is readable
		 * from the key rather than restated as a flag.
		 */
		placeholderData: (
			/*
			 * Annotated rather than inferred: this object is built by a plain function
			 * and handed to `useQuery`, so there is no contextual type here to infer
			 * the callback's parameters from.
			 */
			previousData: UsagePayload | undefined,
			previousQuery:
				| Query<UsagePayload, Error, UsagePayload, readonly unknown[]>
				| undefined,
		) =>
			previousQuery?.queryKey[USAGE_PROVIDER_KEY_SLOT] === (provider ?? "")
				? previousData
				: undefined,
		/*
		 * The failure contract, owned here rather than inherited.
		 *
		 * `query-client.ts` sets `retry: 1` for the whole app, which is right for a
		 * cheap idempotent read and wrong for this one. A live `usage.get` fans out
		 * to every signed-in provider's usage endpoint — slow, rate-limited, and
		 * already retried per-account inside the backend's own `ProviderController`
		 * — so a second attempt from the renderer re-probes every provider a second
		 * time and mostly earns a 429 for it. The user also has an explicit retry in
		 * front of them: the action button is right there and says `Ask providers
		 * again`.
		 *
		 * Stating it here is the point, not the value. Inherited, the global default
		 * put a silent ~1s window between the click and any settled state, during
		 * which the query reported neither loading nor error and the view had
		 * nothing true to say — which is how a failed ask came to show no receipt at
		 * all. The receipt below now speaks for the in-between explicitly, and this
		 * makes the window it has to speak for a decision rather than an accident.
		 */
		retry: 0,
		/*
		 * And no re-read because the window was focused (review round 1, R1). The
		 * app default is `true`, and it is the wrong shape for this read in
		 * particular: a live `usage.get` fans out to every provider, and a
		 * provider-side read costs the network and the provider's own rate limit.
		 * Focus is not an ask — the panel's ask is the button, stated below.
		 */
		...SNAPSHOT_READ_OPTIONS,
	}) as const;

/**
 * A fresh vendor idempotency key for one reset attempt.
 *
 * `crypto.randomUUID()` rather than a counter or a timestamp: the id has to be
 * unique across app restarts and windows because the VENDOR dedupes on it, and
 * the contract's schema only admits a UUID. It is minted when a confirmation
 * opens and then owned by the state machine, so the same attempt reuses it.
 */
const mintRedeemRequestId = (): string => crypto.randomUUID();

/**
 * How many times one attempt is sent at the vendor.
 *
 * TWO, and the second one is safe only because it carries the SAME
 * `redeem_request_id`: the vendor joins on that key, so a transient transport
 * blip heals without the user's involvement and without a second spend — which
 * is strictly better than the unknown line for a request that never reached the
 * vendor. This replaces the app's inherited `retry: 1` mutation default, which
 * bought the same behaviour by accident of a policy nobody checked on an op
 * that spends something.
 */
const RESET_SEND_ATTEMPTS = 2;

/** One reset attempt, retried with the same id; the answer, or the last throw. */
const sendReset = async (variables: {
	account: ResetAccount;
	identity: string | null;
	redeemRequestId: string;
}): Promise<UsageResetResult> => {
	let failure: unknown;
	for (let attempt = 1; attempt <= RESET_SEND_ATTEMPTS; attempt += 1) {
		try {
			const answer = await desktopResult<unknown>({
				op: "usage.reset",
				provider: variables.account.provider,
				credentialRef: variables.account.credentialRef,
				// Only when the report carried one: an empty label is not an
				// identifier, and the route's own field bound refuses it.
				...(variables.identity ? { identity: variables.identity } : {}),
				redeemRequestId: variables.redeemRequestId,
			});
			return usageResetResultSchema.parse(answer);
		} catch (error) {
			failure = error;
		}
	}
	throw failure;
};

/**
 * `/usage` as the registry mounts it.
 *
 * The cached report paints first, then a distinct cache-aware live check runs
 * on open. Only the explicit button action uses `refresh: true`; this matters
 * because a newly stored account has no cache row yet, while forcing every
 * provider on open would spend rate-limited requests. Provider scope comes from
 * the slash line's argument.
 */
export const UsageView: FC<MachinePanelContext> = ({ onClose, action }) => {
	/*
	 * The view ENTERS on `auto`, and that is load-bearing rather than tidy.
	 *
	 * Subscribing on the `cached` key and flipping to `auto` from a mount effect
	 * — the previous wiring — made `refetchOnMount: "always"` inert, because the
	 * observer's subscription happens on `cached` and the flip goes through
	 * `QueryObserver.setOptions`, which asks only whether the target query is
	 * stale. Inside the app's 5-minute `staleTime` the answer was no, so a
	 * reopen issued no request at all and a login stored seconds earlier stayed
	 * invisible (review R1/Q1). `auto` from the first render means the option is
	 * consulted on the one path that reads it.
	 */
	const [ask, setAsk] = useState<{
		provider: string | undefined;
		id: number;
	} | null>(null);
	const provider = action.args.trim() || undefined;
	const scopedPassive = provider === GOOGLE_AI_ULTRA_PROVIDER;
	const askId = !scopedPassive && ask && ask.provider === provider ? ask.id : 0;
	const mode = askId ? "ask" : "auto";
	const queryClient = useQueryClient();
	const censusOptions = usageQueryOptions(provider, "cached");
	const [passiveLive, setPassiveLive] = useState<{
		askId: number;
		revision: number;
		census: number;
	} | null>(null);
	/*
	 * The cached snapshot, as its OWN query rather than as the key the view
	 * starts on.
	 *
	 * It exists for one job: the instant first paint. A cold open renders before
	 * either read answers, and the backend's cached rows are a single local read
	 * that lands long before the live, every-provider, rate-limited one — so a
	 * view that abandoned the snapshot when it switched keys painted the
	 * skeleton for the whole live check and threw the cached answer away
	 * (review Q2/D1/U1), which is worse than the branch it replaced. Kept as a
	 * second query it simply stays mounted, and its answer is adopted below.
	 */
	const snapshot = useQuery({
		...censusOptions,
		// A previous mount's local rows can't license the next mount's probe.
		...(provider === undefined
			? { refetchOnMount: "always" as const, staleTime: 0 }
			: {}),
		enabled: !scopedPassive,
	});
	const cached = snapshot.data;
	const passiveCensus =
		provider === undefined && !!cached && isPassiveUsage(cached);
	// A stale payload can paint the table, but an errored, pending, or
	// placeholder census can't authorize a vendor request.
	const freshCensus =
		snapshot.isSuccess &&
		snapshot.isFetchedAfterMount &&
		!snapshot.isPlaceholderData &&
		snapshot.fetchStatus === "idle";
	const censusRevision =
		queryClient.getQueryState(censusOptions.queryKey)?.dataUpdateCount ?? 0;
	const canProbe =
		!scopedPassive &&
		(provider !== undefined ||
			(freshCensus &&
				!passiveCensus &&
				passiveLive?.census !== censusRevision));
	const readUsage = scopedPassive || canProbe;
	const liveOptions = usageQueryOptions(provider, mode, askId);
	const liveState = queryClient.getQueryState(liveOptions.queryKey);
	const usage = useQuery({
		...liveOptions,
		// Focus may renew the census, but must not start an unscoped probe
		// against the old census before the replacement read comes back.
		...(provider === undefined ? { refetchOnWindowFocus: false } : {}),
		// Renewing the census never replays a settled explicit ask.
		enabled:
			readUsage &&
			(provider !== undefined ||
				mode !== "ask" ||
				!liveState ||
				liveState.status === "pending"),
	});
	const passiveReply =
		provider === undefined &&
		usage.isSuccess &&
		!usage.isPlaceholderData &&
		usage.fetchStatus === "idle" &&
		isPassiveUsage(usage.data);
	const replyRevision = liveState?.dataUpdateCount ?? 0;
	// The provider set can change between census and probe. A passive reply
	// revokes that census once, even for byte-identical updates; only a new
	// successful census can license another probe.
	const newPassiveReply =
		passiveReply &&
		usage.isFetchedAfterMount &&
		(passiveLive?.askId !== askId || passiveLive.revision !== replyRevision);
	const passiveAnswer =
		provider === undefined &&
		(newPassiveReply || passiveLive?.census === censusRevision);
	useEffect(() => {
		if (newPassiveReply)
			setPassiveLive({
				askId,
				revision: replyRevision,
				census: censusRevision,
			});
	}, [newPassiveReply, askId, replyRevision, censusRevision]);
	const usageData =
		provider !== undefined ||
		(usage.isFetchedAfterMount &&
			!usage.isPlaceholderData &&
			(passiveReply ? passiveAnswer : canProbe))
			? usage.data
			: undefined;
	const passive = scopedPassive || passiveCensus || passiveAnswer;
	const offerProbe = canProbe && !passiveAnswer;

	/*
	 * THE RESET SURFACE.
	 *
	 * State, not the query cache: what a reset has done is not part of any read,
	 * and it has to OUTLIVE the read that follows it -- a spend that takes the
	 * account to zero credits drops the chip on the next payload, and the result
	 * line has to stay on screen anyway.
	 *
	 * THE MAP LIVES OUTSIDE THIS COMPONENT (`reset-attempts.ts`), and that is
	 * load-bearing rather than tidy: closing `/usage` unmounts this view
	 * (`panel-outlet.tsx` clears the panel), and the pending id kept in view state
	 * died with it — so `failed` -> close -> reopen -> Confirm minted a FRESH id,
	 * and the vendor, which only joins on an identical
	 * `(provider, target, redeem_request_id)`, saw a second attempt on the same
	 * login: a second spend on the one action this app cannot refund (review
	 * round 1, B2). The store outlives the mount, so the id a retry carries is the
	 * one the vendor already saw.
	 *
	 * The map is per ACCOUNT (`provider` + `credential_ref`), which is the
	 * backend's own unit: one provider can hold several stored logins, and "one
	 * attempt at a time" is a property of the login being charged, not of the
	 * panel.
	 */
	const resetStates = useResetStates();
	/*
	 * The cache key the panel is reading RIGHT NOW, held as a ref because a reset's
	 * answer arrives later than the press that sent it: by then the user's own ask
	 * may have given the view a new query identity, and the answer belongs to
	 * whichever key is on screen rather than to the one held at Confirm. Assigned
	 * during render, the same "latest closure" pattern `sign-in-sessions.ts` uses
	 * for its deps.
	 */
	const liveKeyRef = useRef(usageQueryOptions(provider, mode, askId).queryKey);
	liveKeyRef.current = usageQueryOptions(provider, mode, askId).queryKey;

	const settleAccount = useCallback(
		(account: ResetAccount, result: UsageResetResultView) => {
			setResetState(account, (current) => settleReset(current, result));
		},
		[],
	);

	const askResetFor = useCallback((report: UsageReport) => {
		const account = resetAccountOf(report);
		if (!account) return;
		setResetState(account, (current) => askReset(current, mintRedeemRequestId));
	}, []);

	const cancelResetFor = useCallback((report: UsageReport) => {
		const account = resetAccountOf(report);
		if (!account) return;
		setResetState(account, cancelReset);
	}, []);

	const dismissResetFor = useCallback((report: UsageReport) => {
		const account = resetAccountOf(report);
		if (!account) return;
		setResetState(account, dismissReset);
	}, []);

	/*
	 * Confirm, then send. The id comes from the machine, never from this handler:
	 * a second spend of the SAME attempt is only prevented by carrying the id the
	 * first one used.
	 *
	 * THE TRANSITION IS APPLIED FROM THE STORE'S CURRENT STATE, not from this
	 * render's `resetStates`: a settle from another attempt may have landed
	 * between the render and the click (review round 1, m4), and `confirmReset`
	 * answers with the SAME object when there is nothing to confirm — so a
	 * Cancel that won that race cannot be overridden by a stale snapshot, and the
	 * `busy` phase doubles as the "already sending" latch.
	 *
	 * EACH ATTEMPT SETTLES ITS OWN ACCOUNT. This used to be one shared
	 * `useMutation` with per-call callbacks, and query-core keeps only the LATEST
	 * call's `#mutateOptions`: confirming a second account left the first in
	 * `busy` with disabled buttons and its answer unrecorded (review round 1,
	 * M2). There is no shared observer now — the send is a plain promise whose
	 * handlers close over the ONE account it spends for.
	 */
	const confirmResetFor = useCallback(
		(report: UsageReport) => {
			const account = resetAccountOf(report);
			if (!account) return;
			const next = setResetState(account, confirmReset);
			if (next.phase !== "busy") return;
			/*
			 * When this attempt started, for the "did a newer read land" question
			 * below. Taken BEFORE the request, so any answer the cache received
			 * while the spend was out counts as newer than the payload we are about
			 * to write.
			 */
			const startedAt = Date.now();
			void sendReset({
				account,
				identity: report.identity,
				redeemRequestId: next.redeemRequestId,
			}).then(
				(answer) => {
					settleAccount(account, {
						outcome: answer.reset.outcome,
						windowsReset: answer.reset.windows_reset,
						detail: answer.reset.detail,
						refused: answer.reset.refused,
					});
					/*
					 * The route refreshes the provider on a DEFINITIVE outcome and hands
					 * the post-spend report back in the same answer, so the rows behind
					 * the result line are the ones the spend produced — no second, slower
					 * read is bought here. `usage` is null after `failed`/`refused`
					 * (nothing was refreshed there), and a null must NOT be written: the
					 * rows already on screen are still the truth, and replacing them with
					 * an invented refresh is exactly what this branch avoids.
					 */
					if (!answer.usage) return;
					/*
					 * THE KEY THE VIEW IS SUBSCRIBED TO NOW, not the one it held when
					 * Confirm was pressed: an ask issued while the spend was out gives the
					 * view a new identity, and writing to the captured key would leave the
					 * rows on screen pre-spend (review round 1, m3, first half).
					 */
					const key = liveKeyRef.current;
					/*
					 * And a read that landed AFTER this attempt started owns the cache: its
					 * rows are newer than the answer's, and writing the answer over them
					 * would rewind the table to a state the user already replaced by asking
					 * (m3, second half).
					 */
					const settledAt = queryClient.getQueryState(key)?.dataUpdatedAt ?? 0;
					/*
					 * `>=`, not `>`: the two stamps are millisecond clocks, so a read
					 * that settles in the same millisecond as the press is
					 * indistinguishable from one that beat it — and the tie belongs to
					 * the read, because overwriting it is the only direction that
					 * REWINDS a table the user is looking at.
					 */
					if (settledAt >= startedAt) return;
					const refreshed: UsagePayload = {
						reports: answer.usage.reports as unknown as UsageReport[],
						source: answer.usage.source,
						fetched_at: answer.usage.fetched_at,
					};
					/*
					 * MERGE, do not replace, when the panel is unscoped. The backend
					 * refreshed ONLY the provider that was spent
					 * (`fetch_usage([body.provider], force_refresh=True)`), so its
					 * `usage` is a PARTIAL answer: writing it over the whole cache set
					 * dropped every other provider's block until the next read (review
					 * round 1, M1). A panel scoped to that provider shows nothing else, so
					 * there the answer IS the complete payload.
					 */
					queryClient.setQueryData(
						key,
						provider === undefined
							? mergeResetUsage(
									queryClient.getQueryData<UsagePayload>(key),
									refreshed,
								)
							: refreshed,
					);
				},
				(error: unknown) => {
					// A transport or protocol failure establishes nothing about the
					// credit, so it settles as the unknown outcome — the one line that
					// says so and promises a retry cannot spend twice.
					settleAccount(account, {
						outcome: "failed",
						windowsReset: 0,
						detail: errorText(error),
						refused: false,
					});
				},
			);
		},
		[settleAccount, queryClient, provider],
	);

	const resetControls: UsageResetControls = {
		states: resetStates,
		canReset,
		onAsk: askResetFor,
		onConfirm: confirmResetFor,
		onCancel: cancelResetFor,
		onDismiss: dismissResetFor,
	};

	/*
	 * Ask again, and mean it.
	 *
	 * Each click advances `askId`, producing a new query identity with
	 * `refresh: true`. Reusing the automatic key would serve its cache-aware
	 * result, and repeating the same key would let react-query reuse a fresh
	 * forced answer rather than honor the user's next explicit request.
	 */
	/*
	 * The receipt for the ask, so a repeat that returns identical numbers is
	 * still visibly an ask that happened rather than a dead click.
	 */
	const [outcome, setOutcome] = useState<{
		tone: "info" | "error";
		text: string;
	} | null>(null);
	const askLive = useCallback(() => {
		setOutcome(null);
		// Give every user action a new query identity so repeat clicks always
		// cross the bridge, even when the last forced result is still fresh. The
		// module sequence also prevents a close/reopen from reusing that key.
		setAsk({ provider, id: nextUsageAskId() });
	}, [provider]);

	/*
	 * Report each settled ask once. Keyed on `dataUpdatedAt`/`errorUpdatedAt`,
	 * which react-query moves on every settle even when the payload is
	 * byte-identical — that is exactly the case a receipt exists for.
	 *
	 * `failureCount`/`failureReason` are read alongside the settled state
	 * because a settle is not the only thing the user needs told about. An
	 * attempt that has failed but not yet settled — the retry window, and the
	 * whole of it under any `retry` above 0 — leaves `errorUpdatedAt` at 0 while
	 * `failureCount` is already 1. Reading only the settled transition made that
	 * window indistinguishable from a request still in its first attempt, which
	 * is how a failed ask showed no receipt at all (UX U8). These two fields are
	 * the only ones that speak for it.
	 */
	const {
		dataUpdatedAt,
		errorUpdatedAt,
		isError,
		error,
		failureCount,
		failureReason,
	} = usage;
	const settledAt = Math.max(dataUpdatedAt, errorUpdatedAt);
	useEffect(() => {
		if (mode !== "ask" || !offerProbe || passiveReply) return;
		if (isError) {
			setOutcome({
				tone: "error",
				text: errorText(error),
			});
			return;
		}
		/*
		 * An attempt failed and another is queued. Said in the present tense and
		 * with the reason attached, so "still trying" is never mistaken for
		 * "failed" — nor for silence, which is what it used to be. Unreachable at
		 * this view's own `retry: 0` and kept because the contract above is a
		 * decision that can be revisited, and the receipt must stay honest if it
		 * is.
		 */
		if (failureCount > 0) {
			setOutcome({
				tone: "error",
				text: t("ui.chat.pickers.usage_view.retrying", {
					errortext: errorText(failureReason),
				}),
			});
			return;
		}
		if (!settledAt) return;
		setOutcome({
			tone: "info",
			text: t("ui.chat.pickers.usage_view.providers_answered"),
		});
	}, [
		mode,
		offerProbe,
		passiveReply,
		settledAt,
		isError,
		error,
		failureCount,
		failureReason,
	]);

	/*
	 * The last payload that actually arrived, kept so a failed read cannot blank
	 * the table the user is reading — and so a cold open paints the cached rows
	 * it already has.
	 *
	 * `placeholderData` covers the request and its retry backoff, but on the
	 * FINAL error react-query drops the placeholder: `data` goes undefined and
	 * the numbers the user was looking at a second ago disappear, replaced by an
	 * error where their table was. Nothing about a failed probe makes the
	 * previous answer untrue — it is last-known, which is a state this view
	 * already knows how to render honestly — so the numbers stay and the
	 * failure is reported in the action's receipt instead.
	 *
	 * ANY answer this view receives is last-known, whichever read produced it,
	 * but THE TWO WRITERS ARE NOT EQUAL (review R8 / QA Q1). This whole block
	 * re-runs on EVERY render, and a snapshot that re-asserted itself after a live
	 * answer had arrived rewound the table: a forced ask that settles as an ERROR
	 * leaves `usage.data` undefined, so the surviving last-known was the older
	 * cached payload — and the rows the live read had just discovered (the newly
	 * stored login this view exists to surface) dropped off the screen while the
	 * age line flipped back from `Live report` to `Cached report`.
	 *
	 * So the rule is precedence, not order of assignment: the cached snapshot may
	 * only be adopted while nothing LIVE is held. It is what a cold open paints
	 * before the live read lands (Q2/D1/U1) and what a failed AUTOMATIC read falls
	 * back to (Q3); it is never newer than a live answer about the same provider.
	 *
	 * It is also held PER PROVIDER. A ref outlives the provider argument, so a
	 * reopen under a different `/usage <provider>` scope would otherwise paint the
	 * previous scope's rows until its own first answer landed — a leaked scope is
	 * worse than a skeleton, because nothing on screen says the rows are another
	 * provider's.
	 */
	const lastGood = useRef<HeldUsage | null>(null);
	const held =
		lastGood.current?.provider === provider ? lastGood.current : null;
	if (usageData)
		lastGood.current = { provider, payload: usageData, live: true };
	// A renewed census replaces a superseded passive reply, and a fresh
	// passive census drops vendor rows the preceding live read still held.
	else if (
		cached &&
		(!held?.live ||
			(freshCensus && (passiveCensus || (passiveReply && !passiveAnswer))))
	)
		lastGood.current = { provider, payload: cached, live: false };
	const displayed = usageData ?? adoptedPayload(lastGood.current, provider);
	// Core sets `source` from the request mode, not from which vendors ran.
	const payload =
		passive && displayed?.source === "live"
			? { ...displayed, source: "cached" }
			: displayed;

	/* The failure that has nothing to hide behind, so it becomes the body. */
	const bodyError =
		readUsage && usage.isError && !payload
			? passive
				? t("ui.chat.pickers.usage_view.usage_unavailable")
				: errorText(usage.error)
			: !payload && snapshot.isError
				? errorText(snapshot.error)
				: null;

	/*
	 * A clock that moves, so an open dialog's countdowns stay true. State rather
	 * than a ref because the point is to re-render; the interval is cleared on
	 * unmount, which for this component is when the picker closes.
	 */
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
		return () => clearInterval(timer);
	}, []);

	return (
		<UsageDialog
			onClose={onClose}
			payload={payload}
			// `isLoading` is false while placeholder data stands in, so the body's
			// own guard (`loading && !payload`) is what decides; this stays the
			// honest report of "no data of this key's own yet". It stays true for
			// the whole cold open under the automatic check, which is why the
			// last-known snapshot is what actually paints the table there.
			loading={usage.isLoading || snapshot.isLoading}
			// An error with numbers still on screen is reported by the action's
			// receipt, not by replacing the table the user is reading. With nothing
			// to show, the error IS the body.
			error={bodyError}
			// react-query dedupes a second click, but the label has to say so too.
			fetching={
				(readUsage && usage.isFetching) || (!readUsage && snapshot.isFetching)
			}
			asked={mode === "ask" && offerProbe && !passiveReply}
			passiveOnly={passive}
			onFetchLive={offerProbe ? askLive : undefined}
			// A previous round's receipt is suppressed while a fetch is out: the
			// button already says "Asking providers", and the old receipt beside it
			// would be reporting a round that is no longer the current one.
			//
			// A receipt about the CURRENT round survives, because during a retry
			// window the fetch is still out and the failure it reports is the live
			// fact — suppressing it there is what left a failed ask with nothing on
			// screen at all (UX U8).
			//
			// It is also suppressed when the same failure is ALREADY the body: with
			// no payload to keep on screen the error is the body, and a receipt
			// beneath it printed the provider's sentence twice in a row.
			outcome={
				mode !== "ask" ||
				!offerProbe ||
				passiveReply ||
				(usage.isFetching && usage.failureCount === 0) ||
				(bodyError !== null && outcome?.tone === "error")
					? null
					: outcome
			}
			// One clock reading per render, shared by every countdown and age on
			// screen, so two rows in the same frame cannot disagree about the time.
			now={now}
			reset={resetControls}
		/>
	);
};
