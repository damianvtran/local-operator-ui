import { Button } from "@shared/components/ui/button";
import { Disclosure } from "@shared/components/ui/disclosure";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@shared/components/ui/popover";
import { TOOLTIP_DELAY_MS } from "@shared/components/ui/tooltip";
import { isolateLtr, t } from "@shared/i18n";
import { ShortcutText } from "@shared/i18n/shortcut-text";
import { cn } from "@shared/lib/utils";
import {
	ChartNoAxesColumn,
	CircleCheck,
	CircleHelp,
	Cloud,
	Coins,
	KeyRound,
	Receipt,
	Sigma,
} from "lucide-react";
import {
	type PointerEvent,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { type dictationCost, dictationName } from "./dictation-cost";
import {
	type ChannelBreakdownRow,
	type FundingSource,
	type SessionCost,
	UNPRICEABLE_TEXT,
	channelBasisLabel,
	childAmount,
	microUsdText,
} from "./session-cost";

// The dollar values describe usage, including the value of work that was
// covered. Only the subscription row can promise there was no extra charge.
const funding = {
	subscription: [
		CircleCheck,
		"ui.chat.session_spend.popup.subscription",
		"text-chart-1",
	],
	extra_credits: [Coins, "ui.chat.session_spend.popup.credits", "text-chart-2"],
	api_key: [KeyRound, "ui.chat.session_spend.popup.key", "text-chart-3"],
	usage_based: [Cloud, "ui.chat.session_spend.popup.metered", "text-chart-4"],
	billed: [Receipt, "ui.chat.session_spend.popup.billed", "text-chart-5"],
	estimated: [Sigma, "ui.chat.session_spend.popup.estimated", "text-chart-6"],
	not_tracked: [
		CircleHelp,
		"ui.chat.session_spend.popup.unknown",
		"text-chart-7",
	],
} as const satisfies Record<
	FundingSource,
	readonly [typeof CircleCheck, string, string]
>;

const row = "grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3";
const money = "font-mono text-mono-sm tabular-nums";

type Detail = Pick<ChannelBreakdownRow, "name" | "amount"> &
	Partial<Pick<ChannelBreakdownRow, "channel" | "basis">>;

function DetailGroup({ title, rows }: { title: string; rows?: Detail[] }) {
	if (!rows?.length) return null;
	return (
		<section className="flex flex-col gap-1">
			<h3 className="font-medium text-ink">{title}</h3>
			{rows.map(({ name, amount, channel, basis }, index) => (
				<div key={`${index}:${name}`} className={row}>
					<span className="[overflow-wrap:anywhere]">
						{name}
						{(channel === "stt" || channel === "compute") && basis && (
							<span className="block text-ink-muted">{basis}</span>
						)}
					</span>
					<bdi className={money}>{amount}</bdi>
				</div>
			))}
		</section>
	);
}

function CostSummary({ cost }: Pick<Props, "cost">) {
	const draft = "takes" in cost;
	const channels = draft ? undefined : cost.channels;
	const unpriced = cost.text.startsWith(UNPRICEABLE_TEXT);
	const { funding: runnerSources = [], toolsAmount } = draft
		? cost
		: (channels ?? {});
	const compute = draft ? undefined : cost.compute;
	const sources = compute?.funding ?? runnerSources;
	const mixed = sources.length > 1;
	return (
		<>
			<div className={cn(row, "font-medium")}>
				<span>{t("ui.chat.session_spend.popup.title")}</span>
				<bdi dir="ltr" className="font-mono tabular-nums">
					{cost.text}
				</bdi>
			</div>
			{compute && (
				<div className={row}>
					<span className="text-ink-muted">
						{t("ui.chat.cloud_session.compute.label")} ·{" "}
						{channelBasisLabel(compute.basis)}
					</span>
					<bdi className={money}>{compute.amount}</bdi>
				</div>
			)}
			{toolsAmount !== undefined && (
				<p className="text-meta text-ink-muted">
					{toolsAmount === null ? (
						t("ui.chat.session_spend.popup.tools_unpriced")
					) : (
						<ShortcutText
							text={t("ui.chat.session_spend.popup.tools", {
								amount: isolateLtr(toolsAmount),
							})}
						/>
					)}
				</p>
			)}
			{mixed && sources.every(({ micro }) => Number.isSafeInteger(micro)) && (
				// Weight the same validated rows as the legend by exact micro-USD,
				// not rounded strings. No minimum width that exaggerates tiny shares.
				<div aria-hidden="true" className="flex h-1 shrink-0">
					{sources.map(({ source, micro }) => (
						<span
							key={source}
							className={cn("basis-0 bg-current", funding[source][2])}
							style={{ flexGrow: micro }}
						/>
					))}
				</div>
			)}
			{sources.map(({ source, amount }) => {
				const [Icon, label, tone] = funding[source];
				const included = source === "subscription";
				return (
					<div key={source} className={row}>
						<div className="flex gap-2">
							<Icon
								aria-hidden="true"
								className={cn(
									"mt-0.5 size-3.5 shrink-0",
									mixed ? tone : included ? "text-success" : "text-ink-muted",
								)}
							/>
							<div>
								{t(label)}
								{included && (
									<div className="text-meta text-ink-muted">
										{t("ui.chat.session_spend.popup.included")}
									</div>
								)}
							</div>
						</div>
						{mixed && (
							<bdi dir="ltr" className={money}>
								{amount}
							</bdi>
						)}
					</div>
				);
			})}
			{!draft && !sources.length && !unpriced && cost.total !== 0 && (
				<p className="text-ink-muted">
					{t("ui.chat.session_spend.popup.unknown")}
				</p>
			)}
			{/* A recovered tool record can predate the tracking marker. Never
			    call a reading with that subtotal model-only. */}
			{!draft &&
				!compute &&
				!channels?.tracked &&
				toolsAmount === undefined && (
					<p className="text-meta text-ink-muted">
						{t("ui.chat.session_spend.popup.models_only")}
					</p>
				)}
			{(unpriced
				? toolsAmount !== null
				: cost.isFloor || (!draft && cost.knowledge === "unknown")) && (
				<p className="text-meta text-ink-muted">
					{unpriced
						? t("ui.chat.session_spend.popup.unpriced")
						: t("ui.chat.session_spend.popup.partial")}
				</p>
			)}
		</>
	);
}

type DictationCost = NonNullable<ReturnType<typeof dictationCost>>;

function DictationDetails({ cost }: { cost: DictationCost }) {
	return (
		<section className="flex flex-col gap-2">
			<h3 className="font-medium text-ink">
				{t("ui.chat.session_spend.dictation.title")}
			</h3>
			{cost.takes.map((take) => {
				const covered = take.funding === "subscription";
				const amount =
					take.micro === null ? null : microUsdText(take.micro, true);
				const [Icon, label] = funding[take.funding];
				return (
					<div key={take.recordId} className="flex flex-col gap-0.5 text-meta">
						<div className={row}>
							<bdi>{dictationName(take)}</bdi>
							<bdi className={money}>
								{covered
									? t("ui.chat.session_spend.basis.included")
									: (amount ?? UNPRICEABLE_TEXT)}
							</bdi>
						</div>
						<div className="flex items-start gap-1 text-ink-muted">
							<Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
							<div>
								{t(label)}
								{covered && amount && (
									<div>
										{t(
											"ui.chat.session_spend.summary.basis_amount_api_equivalent",
											{
												label: t("ui.chat.session_spend.basis.included"),
												amount: isolateLtr(amount),
											},
										)}
									</div>
								)}
								{!covered && !amount && (
									<div>{t("ui.chat.session_spend.popup.unpriced")}</div>
								)}
								{!covered && amount && take.estimated && (
									<div>{t("ui.chat.session_spend.popup.estimated")}</div>
								)}
							</div>
						</div>
					</div>
				);
			})}
		</section>
	);
}

type Props = {
	cost: SessionCost | DictationCost;
	className: string;
	heldNote?: string;
	onViewUsage?: () => void;
};

function CostContents({
	cost,
	heldNote,
	action,
}: { cost: Props["cost"]; heldNote?: string; action: ReactNode }) {
	const channels = "takes" in cost ? undefined : cost.channels;
	const { byAgent = [], bySource } = channels?.breakdown ?? {};
	const child = channels && childAmount(channels);
	const compute = "takes" in cost ? undefined : cost.compute;
	const serviceRows: Detail[] = compute
		? [
				...(channels?.rows.length
					? channels.rows
					: [
							{
								name: t("ui.chat.pickers.slash.source.model"),
								amount: compute.runnerAmount,
							},
						]),
				{
					name: t("ui.chat.cloud_session.row.name"),
					channel: "compute",
					basis: channelBasisLabel(compute.basis),
					amount: compute.amount,
				},
			]
		: (channels?.rows ?? []);
	const agents =
		child && !byAgent.some((entry) => entry.channel === "subagents")
			? [
					...byAgent,
					{ name: t("ui.chat.overview.section.subagents"), amount: child },
				]
			: byAgent;
	const hasDetails = Boolean(
		"takes" in cost || agents.length || bySource?.length || serviceRows.length,
	);

	const [expanded, setExpanded] = useState(false);
	const scroll = useRef<HTMLDivElement>(null);
	const details = useRef<HTMLDivElement>(null);
	// The footer stays in place. Use one scroller for both groups: with all
	// seven sources in a short window, a separate details scroller could be
	// squeezed down to a single line or less. Reveal it on the user's toggle,
	// not on each live reading (which would undo their own scroll position).
	useLayoutEffect(() => {
		if (scroll.current)
			scroll.current.scrollTop = expanded
				? (details.current?.offsetTop ?? 0)
				: 0;
	}, [expanded]);
	return (
		<>
			{/* Put the overlay scrollbar in the panel padding, not over the
			    amount column (on the left in RTL). */}
			<div
				className="relative -me-3 flex flex-col gap-2 overflow-y-auto overscroll-contain pe-3"
				ref={scroll}
			>
				<CostSummary cost={cost} />
				{heldNote && <p className="text-ink-muted text-meta">{heldNote}</p>}
				{expanded && hasDetails && (
					<div ref={details} className="flex flex-col gap-2 text-meta">
						<div aria-hidden="true" className="divider-inset h-px" />
						{"takes" in cost && <DictationDetails cost={cost} />}
						<DetailGroup
							title={t("ui.chat.session_spend.popup.agents")}
							rows={agents}
						/>
						<DetailGroup
							title={t("ui.chat.session_spend.popup.activity")}
							rows={bySource}
						/>
						<DetailGroup
							title={t("ui.chat.session_spend.popup.models")}
							rows={serviceRows}
						/>
					</div>
				)}
			</div>
			{(hasDetails || action) && (
				<div aria-hidden="true" className="divider-inset h-px shrink-0" />
			)}
			{hasDetails ? (
				<Disclosure
					open={expanded}
					onOpenChange={setExpanded}
					className="shrink-0 text-meta"
					triggerClassName="min-w-0 flex-1 text-ink-muted hover:text-ink"
					summary={t("ui.chat.session_spend.popup.details")}
					chevronClassName="text-ink-muted"
					trailing={action}
				/>
			) : (
				action
			)}
		</>
	);
}

export function SessionCostPopover({
	cost,
	className,
	heldNote,
	onViewUsage,
}: Props) {
	const [mode, setMode] = useState<
		"waiting" | "hover" | "crossing" | "active" | null
	>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const usage = useRef<HTMLButtonElement>(null);
	const focused = useRef<HTMLElement | null>(null);
	const open = mode !== null && mode !== "waiting";
	// A model-only total removes Breakdown and can remount View usage outside
	// the disclosure. Recover only focus lost with that DOM, never a hover
	// preview or a reader who already moved to another control.
	useLayoutEffect(() => {
		if (!open) focused.current = null;
		if (!focused.current || focused.current.isConnected) return;
		focused.current = null;
		if (document.activeElement === document.body)
			(usage.current ?? panel.current)?.focus({ preventScroll: true });
	});
	// Only a pointer preview waits for intent. Leaving or activating the
	// trigger cancels the wait; crossing back from the panel never restarts it.
	useEffect(() => {
		if (mode !== "waiting") return;
		const timer = window.setTimeout(
			() => setMode((current) => (current === "waiting" ? "hover" : current)),
			TOOLTIP_DELAY_MS,
		);
		return () => window.clearTimeout(timer);
	}, [mode]);
	// Even at zero offset a diagonal to the footer can leave the side of a
	// short readout before reaching the panel. Match HoverCard's 180 ms grace
	// (native 1px steps, n=9: median 31 ms, max 100 ms). Only bridge the
	// space beside the trigger; don't lay a hit target over other readings.
	useEffect(() => {
		if (mode !== "crossing") return;
		const timer = window.setTimeout(() => setMode(null), 180);
		return () => window.clearTimeout(timer);
	}, [mode]);
	const enter = ({ pointerType }: PointerEvent) => {
		if (pointerType === "touch") return;
		setMode((current) => {
			if (current === null) return "waiting";
			return current === "crossing" ? "hover" : current;
		});
	};
	const leave = ({ relatedTarget, clientX, clientY }: PointerEvent) => {
		// React can batch both ends of a sweep before the first render. Cancel
		// the queued wait as well, without undoing a click that has pinned it.
		if (mode === null || mode === "waiting") {
			setMode((current) => (current === "waiting" ? null : current));
			return;
		}
		if (mode !== "hover") return;
		if (
			relatedTarget instanceof Node &&
			(panel.current?.contains(relatedTarget) ||
				trigger.current?.contains(relatedTarget))
		)
			return;
		const anchor = trigger.current?.getBoundingClientRect();
		const card = panel.current?.getBoundingClientRect();
		const crossing =
			anchor &&
			card &&
			clientX > card.left &&
			clientX < card.right &&
			clientY >= anchor.top &&
			clientY <= anchor.bottom;
		setMode(crossing ? "crossing" : null);
	};
	const action = onViewUsage && (
		<Button
			ref={usage}
			variant="ghost"
			size="sm"
			className="ms-auto h-auto min-h-7 shrink-0 max-w-[60%] whitespace-normal text-start text-accent"
			onClick={() => {
				// The dispatcher remembers the focused invoker. Give it the durable
				// trigger, not a button that disappears when the dialog opens.
				trigger.current?.focus({ preventScroll: true });
				setMode(null);
				onViewUsage();
			}}
		>
			<ChartNoAxesColumn aria-hidden="true" />
			{t("ui.chat.session_spend.popup.view")}
		</Button>
	);
	return (
		<Popover
			open={open}
			onOpenChange={(open) => setMode(open ? "active" : null)}
		>
			<PopoverTrigger
				ref={trigger}
				aria-label={t("ui.chat.session_spend.popup.trigger", {
					amount: isolateLtr(cost.text),
				})}
				className={className}
				onPointerEnter={enter}
				onPointerLeave={leave}
				onClick={(event) => {
					// Clicking an already previewed readout pins it rather than
					// immediately toggling Radix closed. Enter/Space do the same.
					if (mode !== "hover" && mode !== "crossing") return;
					event.preventDefault();
					setMode("active");
					(usage.current ?? panel.current)?.focus({ preventScroll: true });
				}}
			>
				<bdi dir="ltr" className="font-mono text-mono-sm">
					{cost.text}
				</bdi>
			</PopoverTrigger>
			<PopoverContent
				ref={panel}
				aria-label={t("ui.chat.session_spend.popup.title")}
				side="top"
				sideOffset={0}
				collisionPadding={8}
				onPointerEnter={enter}
				onPointerLeave={leave}
				onWheel={(event) => event.stopPropagation()}
				onFocusCapture={(event) => {
					focused.current = event.target;
				}}
				onOpenAutoFocus={(event) => {
					if (mode === "hover") event.preventDefault();
					else if (usage.current) {
						event.preventDefault();
						usage.current.focus({ preventScroll: true });
					}
				}}
				onCloseAutoFocus={(event) => event.preventDefault()}
				onEscapeKeyDown={() => {
					if (panel.current?.contains(document.activeElement))
						trigger.current?.focus({ preventScroll: true });
				}}
				className="flex max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 overflow-y-auto overscroll-contain p-3 [overflow-wrap:anywhere]"
			>
				<CostContents cost={cost} heldNote={heldNote} action={action} />
			</PopoverContent>
		</Popover>
	);
}
