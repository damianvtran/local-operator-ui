/**
 * The Monitors section of the run panel: the session's armed monitors.
 *
 * The Wakes section's twin, and the second half of the same answer: a session
 * can be WATCHING something as well as scheduled to fire. A monitor re-runs a
 * read-only call on an interval and delivers only what CHANGED, so between
 * deliveries it is invisible in the transcript — this is the standing list of
 * what is being watched, how each watch is doing, and when it next looks. The
 * TUI band gained its monitor rows as the same slice's other half
 * (`local_operator/tui/widgets/wake_panel.py::_monitor_section`, whose rows
 * this section mirrors), and the composer's monitor chip counts the same list
 * and points here.
 *
 * **One row per MONITOR, not per check**, the rule the wake rows state: a
 * monitor that checks every 60s is one watch with one next-check instant and one
 * health word, so it gets one row. Re-listing a check per tick would fill the
 * pane with the same watch.
 *
 * **Soonest check first.** The order is the due instant's, which the model
 * decides (`run-detail-model.ts`'s `deriveMonitors`) and not this file's — the
 * same question the Wakes section answers, so both lists lead with what is
 * next.
 *
 * **Absence is not a state.** Zero monitors renders NO section — no empty
 * heading, no placeholder — and the composer's chip is gated on the same list,
 * so the two surfaces are absent together. `frontend.monitors` is empty on
 * every session that has never armed one, which is nearly all of them.
 *
 * **Health is an ink this section DOES spend**, and that is the one deliberate
 * divergence from the Wakes rows beside it: every wake row is armed by
 * definition, so its mark carries one ink on every row, while a monitor has a
 * state to distinguish — the failure ladder auto-disables one after
 * `values.monitor.maxConsecutiveFailures` runs, and a disabled monitor must not
 * be invisible (the design's § 11.3). The ink is the warning role, applied by
 * the model's `alerting` flag (disabled, or mid-ladder), so the colour rule
 * lives in one place and the row only paints it.
 *
 * Cancel writes immediately. The section owner keeps the busy window and
 * receipts above the list gate; a refusal is readable on its own row, with
 * the same control available to retry it.
 *
 * **Nothing here ticks.** The whole section takes the UNTIMED model, like the
 * plan and the wakes list: a monitor carries absolute instants (next due, last
 * check) and a health word, none of which is a function of when it is read.
 * That is why `lastCheckLabel` is an ABSOLUTE local time rather than the CLI's
 * relative age — see `MonitorRow`'s own note.
 */

import { Button } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ScanEye } from "lucide-react";
import type { Ref } from "react";
import {
	type MonitorRow,
	type RunDetails,
	monitorClause,
	visibleMonitors,
} from "./run-detail-model";
import type { MonitorCancelSection } from "./use-monitor-cancel";

/**
 * One armed monitor: when it next checks, how often, how it is doing, and what
 * it watches.
 *
 * The layout is the wake row's, so the two lists read as one species: the mark
 * column is the pane's grid (`pl-3`, a 16px box, an 8px gap — the column the
 * plan's items and the roster's rows put their marks in), the first line is the
 * facts, and the second line is the authored text.
 *
 * The first line leads with the due-or-state slot (`9:26 AM EDT`, `disabled`,
 * `waiting`) because that is the question a reader arrives with, exactly as the
 * wake row leads with its fire instant — and it is the slot that takes the
 * WARNING ink when the model says `alerting`, because for a disabled monitor
 * that slot IS the state. The clauses after it are the TUI band's own run
 * (`· every 60s · last check 9:25 AM EDT`) in the dim ink; the health tail
 * (`· 3 failed`, or the disabled reason) follows in the warning ink when there
 * is one. The yield order follows the wake row's recorded rule - the free-text
 * slots truncate (each with its whole text in a `title`) rather than pushing the
 * row wide, and the numeric cadence never clips - but WHICH clause yields first
 * is the `flex-shrink` weights' (design round 1, D1): the health tail first,
 * then `last check`, then the due slot, with the cadence `shrink-0`.
 *
 * `ScanEye` is a MARK and not a state, one ink on every row, which is why it
 * does not change with health: the state ink is the slot's and the tail's, and
 * a second signaller on the mark would say the same thing twice. (The `Eye`
 * glyph is refused because the providers page already draws it for revealing a
 * key — one glyph in this app means one thing.)
 *
 * `data-run-panel-row` is the roster's and the wake row's own hook, on purpose:
 * all of the pane's row lists carry it, so a capture rig or a QA pass that can
 * address a child's row can address a watch's.
 *
 * Exported because the Schedules page's Monitors section draws the SAME row
 * (#1898), with the same cancel interaction, so a watch reads and cancels
 * identically in the pane and on the page; a second row component there would
 * be two spellings of one object on surfaces that can be seen together.
 */
export const MonitorRowView = ({
	row,
	cancel,
	wrapHealth = false,
}: {
	row: MonitorRow;
	/** The pane body's cancel interaction: the ask, and this row's own state. */
	cancel: MonitorCancelSection;
	/**
	 * Give the health tail its own wrapping line instead of a truncated clause
	 * on the facts line (UX round 1, U3, PR #1930). On the Schedules page the
	 * tail - a disabled reason, a blind or never-checked sentence - IS the answer
	 * to "why is my watch not running", and at 640px a `title`-only remainder
	 * left keyboard and touch readers with `5 checks in a row fai…`. Off by
	 * default: the pane's dense one-line rhythm and its measured yield order
	 * (design round 1, D1) stay exactly as they were.
	 */
	wrapHealth?: boolean;
}) => {
	/* The row's current cancel state, or undefined for the plain control. */
	const cancelState = cancel.stateFor(row);
	/*
	 * The identity line: the name first — it is what the CLI's own listing
	 * labels the row with (`f"{row['monitor_id']} {row['name']}"`) — and the
	 * authored description after the app's em-dash seam, when the arm carried
	 * one. Both halves share the block so the clamp and the `sr-only` twin
	 * cover the whole line; a row with neither draws no second line.
	 */
	const identity = row.name
		? row.description
			? `${row.name} — ${row.description}`
			: row.name
		: row.description;
	return (
		<li
			data-run-panel-row={row.id}
			className={cn("group/monitor flex items-start gap-2 px-3 py-0.5")}
		>
			<span className={cn("pt-0.5")}>
				<span
					aria-hidden={true}
					className={cn(
						"flex size-4 shrink-0 items-center justify-center text-ink-dim",
					)}
				>
					<ScanEye className={cn("size-4")} />
				</span>
			</span>
			<div className={cn("flex min-w-0 flex-1 flex-col")}>
				<div className={cn("flex items-baseline gap-1.5")}>
					{/*
					 * The due SLOT yields; the STATE WORD does not. A row with no due
					 * instant carries a word in its place (`disabled`, `waiting`), and
					 * that word is the row's verdict rather than a label: a clipped due
					 * label is recoverable context (the whole text rides `title`), while
					 * a clipped `disabl…` beside a free-text reason reads as a defect —
					 * measured in the first capture of `monitors-health`, where both
					 * shrinkable slots split the overflow and the reason's own length
					 * decided how much of the state survived. `nextDueAt === null` is
					 * the branch's reading of the model, SCOPED TO CORE-WRITTEN ROWS
					 * (agent review round 1, F2): the model's own condition for the
					 * slot's word is `disabled || nextDueAt === null`, and the two
					 * coincide because the core's disable path nulls the due
					 * (`scheduler.py`: "no next check is due for a disabled monitor"),
					 * which the same round verified. A hand-edited counters file that
					 * kept a due on a disabled monitor falls back to the label's
					 * ordinary yield — the behaviour this branch replaced — rather
					 * than a state the row cannot read.
					 */}
					<span
						className={cn(
							"truncate text-meta",
							row.nextDueAt === null ? "shrink-0" : "min-w-0",
							row.alerting ? "text-warning" : "text-ink-muted",
						)}
						title={row.whenLabel}
					>
						{row.whenLabel}
					</span>
					{/*
					 * The cadence and the `last check` instant are TWO spans, not one
					 * `shrink-0` box (design round 1, D1): the box's min-content (~185px)
					 * could not shrink at all, so at the pane's 320px floor it ran UNDER
					 * the action column once the due slot and health tail had yielded to
					 * zero (`Cancel` printed over `AM EDT`). The arm of the yield order
					 * an item cannot absorb is the one failure mode the order has; the
					 * split gives `last check` its own truncatable box, ranked BY WEIGHT
					 * to yield after the health tail and before the due slot.
					 */}
					<span className={cn("shrink-0 text-ink-dim text-meta")}>
						{`· ${row.interval}`}
					</span>
					{row.lastCheckLabel && (
						<span
							className={cn(
								"min-w-0 shrink-[3] truncate text-ink-dim text-meta",
							)}
							title={row.lastCheckLabel}
						>
							{`· ${row.lastCheckLabel}`}
						</span>
					)}
					{row.healthLabel && !wrapHealth && (
						<span
							className={cn(
								"min-w-0 shrink-[30] truncate text-meta",
								row.alerting ? "text-warning" : "text-ink-dim",
							)}
							title={row.healthLabel}
						>
							{`· ${row.healthLabel}`}
						</span>
					)}
				</div>
				{row.healthLabel && wrapHealth && (
					<span
						data-monitor-health
						className={cn(
							"whitespace-normal break-words text-meta",
							row.alerting ? "text-warning" : "text-ink-dim",
						)}
					>
						{row.healthLabel}
					</span>
				)}
				{identity && (
					<>
						<span
							aria-hidden={true}
							className={cn("line-clamp-2 text-ink-muted text-meta leading-4")}
							title={identity}
						>
							{identity}
						</span>
						<span className={cn("sr-only")}>{identity}</span>
					</>
				)}
				{cancelState?.kind === "refused" && (
					<output
						className="block pt-0.5 text-danger text-meta leading-4 [overflow-wrap:anywhere]"
						data-monitor-cancel-state="refused"
					>
						{cancelState.detail}
					</output>
				)}
			</div>
			<Button
				variant="ghost"
				size="sm"
				data-monitor-cancel={row.id}
				data-monitor-cancel-state={
					cancelState?.kind === "cancelled" ? "cancelled" : undefined
				}
				/*
				 * The accessible name follows the control's job: an acting control names
				 * the act and the row, and the disabled `Cancelled` mark lets its own
				 * visible text be the name instead of being contradicted by the label.
				 */
				aria-label={
					cancelState?.kind === "cancelled"
						? undefined
						: t("ui.chat.run_details.monitors.cancel_aria", {
								name: row.name,
							})
				}
				disabled={cancel.busy || cancelState?.kind === "cancelled"}
				aria-busy={cancelState?.kind === "writing"}
				onClick={() => cancel.request(row)}
				className={cn(
					"h-6 shrink-0 px-1.5 hover:bg-danger-wash hover:text-danger",
					/*
					 * D2: the disabled state of THIS control is not a dead control - it
					 * is the row's `Cancelled` receipt, the only confirmation the write
					 * landed, and a receipt is READ rather than operated. The shared
					 * disabled ink is contractually floor-exempt (1.99:1 dark / 2.96:1
					 * light) because it marks unavailable CONTROLS; this one spends
					 * `ink-dim` (5.25:1 / 6.14:1) instead.
					 */
					"disabled:text-ink-dim",
				)}
			>
				{cancelState?.kind === "cancelled"
					? t("ui.chat.run_details.monitors.cancelled")
					: cancelState?.kind === "writing"
						? t("ui.chat.run_details.monitor_cancel.stopping")
						: t("ui.chat.run_details.monitors.cancel")}
			</Button>
		</li>
	);
};

export const RunDetailMonitors = ({
	details,
	sectionRef,
	cancel,
}: {
	details: RunDetails;
	/**
	 * The section's own element, for a caller that has to bring it into view.
	 *
	 * Held by the PANE rather than by this section, the Wakes section's
	 * arrangement: the request that needs it comes from outside the pane
	 * entirely (the composer's monitor chip) and the pane is what consumes it.
	 * Nothing here reads the ref; the section is simply where the node exists.
	 */
	sectionRef?: Ref<HTMLElement>;
	/** The same immediate cancel and per-row receipts used on Schedules. */
	cancel: MonitorCancelSection;
}) => {
	useI18nLocale();
	const { rows, hidden } = visibleMonitors(details.monitors);
	return (
		<section ref={sectionRef} className={cn("flex flex-col pb-1.5")}>
			{/*
			 * Label left, tally right, on one line: the sections' shared
			 * arrangement (`§4.1`). The tally is `monitorClause` — the SAME string
			 * the composer's chip carries — so the count above the composer and the
			 * count in the pane it opens cannot come to spell one number two ways.
			 */}
			<div
				className={cn(
					"flex items-baseline justify-between gap-2 px-3 pt-2 pb-1",
				)}
			>
				<span className={cn("shrink-0 text-meta text-ink-muted")}>
					{t("ui.chat.run_details.monitors.title")}
				</span>
				<span
					className={cn(
						"min-w-0 flex-1 truncate text-right text-meta text-ink-dim",
					)}
				>
					{monitorClause(details.monitors.length)}
				</span>
			</div>
			<ul className={cn("flex flex-col")}>
				{rows.map((row) => (
					<MonitorRowView key={row.id} row={row} cancel={cancel} />
				))}
				{/*
				 * The overflow marker, and it is a STATEMENT rather than a control,
				 * for the Wakes section's reason: nothing in this pane can put a shed
				 * monitor back — the list is what the scheduler holds — so the count
				 * carries no affordance and wears the shared `Disclosure` primitive's
				 * `disabled` branch rather than the roster's `Show N more`, which IS a
				 * control. The wording names the thing counted ("more monitors"), like
				 * "more wakes" beside it: a bare `2 more` under a list of watches could
				 * be read as two more checks of the row above. The noun inflects because
				 * one is reachable through a raised `maxMonitors` setting or a
				 * hand-edited index, not through the shipping ceiling.
				 */}
				{hidden > 0 && (
					<li className={cn("pe-3")}>
						<Disclosure
							disabled={true}
							summary={t("ui.chat.run_details.monitors.more", {
								count_display: String(hidden),
								count: hidden,
							})}
							className={cn("ps-9 text-meta")}
						/>
					</li>
				)}
			</ul>
		</section>
	);
};
