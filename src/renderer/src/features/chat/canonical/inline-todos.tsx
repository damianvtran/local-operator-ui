import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
import { useStableCallback } from "@shared/hooks/use-stable-callback";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	ChevronDown,
	ChevronRight,
	Circle,
	CircleCheck,
	CircleMinus,
	CirclePause,
	Pause,
} from "lucide-react";
import {
	Component,
	type ReactNode,
	type RefObject,
	createRef,
	memo,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import {
	type TodoItemView,
	type TodoPlan,
	closedTodos,
	todoTally,
} from "../components/run-details/run-detail-model";
import {
	type TodoSpan,
	projectTurnTodos,
	samePlans,
	todoInput,
	todoPreview,
} from "./inline-todo-model";
import type { TranscriptRecord } from "./transcript-reducer";
import type { ScrollLayoutCoordinator } from "./transcript-scroll-layout";

// React remounts even a keyed list if it moves between parents. Portal into
// one host for the live owner instead. The permanent foot catches the host
// when a bar's ref detaches, before React removes that bar. Chromium's atomic
// move keeps focus, selection and CSS animation clocks across both moves.
function createLiveHost(
	onMove?: (
		source: HTMLElement | null,
		destination: HTMLElement | null,
	) => void,
) {
	const element = document.createElement("div");
	element.className = "contents";
	let bar: HTMLDivElement | null = null;
	let foot: HTMLDivElement | null = null;
	/*
	 * React portal events follow the footer's React ancestry, not the bar's, so
	 * the bar's TranscriptCopyMenu never sees them. The native bubble still
	 * crosses the current slot: forward an unhandled press to that slot's existing
	 * Radix trigger, preserving its point and the selection read on open. Checking
	 * the actual parent keeps a detached bar from capturing presses in the foot.
	 */
	element.addEventListener("contextmenu", (event) => {
		if (
			event.defaultPrevented ||
			!bar?.isConnected ||
			element.parentElement !== bar
		)
			return;
		const trigger = bar.parentElement;
		if (!trigger) return;
		event.preventDefault();
		event.stopPropagation();
		// The trigger is an ancestor of the host, so this event cannot re-enter
		// this listener; the original was stopped above and opens no second menu.
		trigger.dispatchEvent(new MouseEvent("contextmenu", event));
	});
	const place = () => {
		const slot = bar ?? foot;
		if (!slot || element.parentElement === slot) return;
		const source = element.parentElement;
		if (element.isConnected && slot.isConnected && slot.moveBefore)
			slot.moveBefore(element, null);
		else slot.append(element);
		// The flow height changes even when React's slot signature does not.
		// Measure both sides while Chromium still has the old bar connected.
		onMove?.(source, slot);
	};
	return {
		element,
		atBar(node: HTMLDivElement | null) {
			bar = node;
			place();
		},
		atFoot(node: HTMLDivElement | null) {
			foot = node;
			place();
		},
	};
}

type ReadyTodos = {
	host?: ReturnType<typeof createLiveHost>;
	root: RefObject<HTMLElement>;
	id: string;
	owner: string;
	expanded: ReadonlySet<string>;
	plan: TodoPlan;
	live: boolean;
	open: boolean;
	toggle: (button: HTMLButtonElement, line?: string) => void;
};

export type InlineTodos =
	| ReadyTodos
	| {
			live: false;
			open: false;
			load: "idle" | "loading" | "error";
			toggle: (button: HTMLButtonElement) => void;
	  };

// Compare the complete plan, not the visible slice: opening the preview or
// shifting its window does not make a previously hidden item new. The indices
// are the wire coordinates (add appends; only init can replace the plan).
function fadeChanges(root: HTMLElement, before: TodoPlan, after: TodoPlan) {
	for (const row of root.querySelectorAll<HTMLElement>("[data-todo-status]")) {
		const phase = Number(row.dataset.todoPhase);
		const index = Number(row.dataset.todoIndex);
		const previous = before.todos[phase];
		const old = previous?.items[index];
		const group = after.todos[phase];
		const task = group.items[index];
		if (
			previous?.name !== group.name ||
			old?.text !== task.text ||
			old.status !== task.status ||
			old.reason !== task.reason ||
			Boolean(old.active) !== Boolean(task.active)
		) {
			row.classList.add("lo-tool-state-fade");
		}
	}
}

/** Expansion belongs to the pane, not a virtualized bar, and never to the
 * work disclosure. A new send tucks away even a manually inspected plan. */
export function useInlineTodos({
	records,
	wire,
	proseOnly,
	motionReady,
	live,
	session,
	onPress: press,
	onHostMove,
	loadSpan,
	spanStatus,
}: {
	records: readonly TranscriptRecord[];
	wire?: readonly Record<string, unknown>[];
	proseOnly: boolean;
	motionReady: boolean;
	live: boolean;
	session: string;
	onPress: (button: HTMLButtonElement) => void;
	onHostMove?: (
		source: HTMLElement | null,
		destination: HTMLElement | null,
	) => void;
	loadSpan?: (span: TodoSpan) => void;
	spanStatus: Readonly<Record<string, string>>;
}) {
	const id = useId();
	const onPress = useStableCallback(press);
	const prior = useRef<{
		session: string;
		inputs: readonly TranscriptRecord[];
		wire: typeof wire;
		projection: ReturnType<typeof projectTurnTodos>;
	} | null>(null);
	const projection = useMemo(() => {
		// The transcript has already proved that only assistant prose moved.
		// Don't replay the entire plan history for every token.
		const last = prior.current?.session === session ? prior.current : null;
		const inputs = proseOnly && last ? last.inputs : records.filter(todoInput);
		if (
			last &&
			last.wire === wire &&
			(inputs === last.inputs ||
				(inputs.length === last.inputs.length &&
					inputs.every((row, i) => row === last.inputs[i])))
		)
			return last.projection;
		const next = projectTurnTodos(inputs, wire);
		if (last) {
			if (samePlans(last.projection.plans, next.plans))
				next.plans = last.projection.plans;
		}
		prior.current = { session, inputs, wire, projection: next };
		return next;
	}, [records, wire, proseOnly, session]);
	const { lastUser, plans, deferred, owner } = projection;
	const [expanded, setExpanded] = useState(() => ({
		session,
		lastUser,
		keys: new Set<string>(),
	}));
	if (
		(plans.length || deferred.length || expanded.keys.size) &&
		(session !== expanded.session || lastUser !== expanded.lastUser)
	) {
		setExpanded({ session, lastUser, keys: new Set() });
	}
	// Waiting belongs to the session. Only an unfinished plan belonging to
	// this turn warrants a live host, not a blocked or historical receipt.
	const liveOwner = useMemo(
		() =>
			live &&
			plans.some(
				(turn) =>
					turn.owner === owner &&
					turn.plan.todos.some((group) =>
						group.items.some((item) => item.status === "pending"),
					),
			)
				? owner
				: null,
		[live, owner, plans],
	);
	const hostKey = liveOwner && JSON.stringify([session, liveOwner]);
	const host = useMemo(
		() => (hostKey ? createLiveHost(onHostMove) : undefined),
		[hostKey, onHostMove],
	);
	// Span loading is independent of already resolved statuses. Keep the
	// ready views (and their slot signatures) when only an audit page changes.
	const ready = useMemo(() => {
		const receipts = new Map<string, InlineTodos>();
		let current: ReadyTodos | undefined;
		for (const [index, turn] of plans.entries()) {
			const running = liveOwner === turn.owner;
			const key = `${running ? "live" : "closed"}:${turn.owner}`;
			const view: ReadyTodos = {
				host: running ? host : undefined,
				root: createRef<HTMLElement>(),
				id: `${id}-todos-${index}`,
				owner: turn.owner,
				expanded: expanded.keys,
				plan: turn.plan,
				live: running,
				open: expanded.keys.has(key),
				toggle: (button, line = key) => {
					onPress(button);
					setExpanded((prev) => {
						const keys = new Set(prev.keys);
						if (keys.has(line)) keys.delete(line);
						else keys.add(line);
						return { ...prev, keys };
					});
				},
			};
			if (running) current = view;
			else receipts.set(turn.anchor, view);
		}
		return { receipts, current };
	}, [expanded, host, id, liveOwner, onPress, plans]);
	const views = useMemo(() => {
		if (!loadSpan || !deferred.length) return ready;
		const receipts = new Map(ready.receipts);
		// Reuse the same lazy span reader as the audit, without toggling it or
		// fetching a page until the reader asks for this particular plan.
		for (const turn of deferred) {
			const statuses = turn.spans.map((span) => spanStatus[span.spanStartId]);
			const busy = statuses.some((status) => status && status !== "error");
			receipts.set(turn.anchor, {
				live: false,
				open: false,
				load: busy ? "loading" : statuses.includes("error") ? "error" : "idle",
				toggle: (button: HTMLButtonElement) => {
					if (busy) return;
					onPress(button);
					setExpanded((prev) => ({
						...prev,
						keys: new Set(prev.keys).add(`closed:${turn.owner}`),
					}));
					for (const span of turn.spans) loadSpan(span);
				},
			});
		}
		return { receipts, current: ready.current };
	}, [deferred, loadSpan, onPress, ready, spanStatus]);
	// Only the live plan can arrive. Opening a receipt (even after a lazy
	// load) is a reader disclosure, not new work. Track the live owner here
	// so handoffs between the working line and a work slot don't replay ink.
	const last = useRef<{
		session: string;
		ready: boolean;
		view: ReadyTodos | undefined;
	}>();
	useLayoutEffect(() => {
		const prior = last.current;
		const view = views.current;
		last.current = { session, ready: motionReady, view };
		if (
			!view ||
			!motionReady ||
			!prior?.ready ||
			prior.session !== session ||
			window.matchMedia("(prefers-reduced-motion: reduce)").matches
		)
			return;
		const root = view.root.current;
		if (!root) return;
		const before = prior.view;
		if (before?.owner !== view.owner)
			root.classList.add("lo-transcript-arrival");
		else if (before.plan !== view.plan)
			fadeChanges(root, before.plan, view.plan);
	}, [motionReady, session, views.current]);
	return views;
}

/** A sibling of the work button, never a second action inside its hit area. */
export const TodoProgress = memo(function TodoProgress({
	view,
}: { view: InlineTodos }) {
	useI18nLocale();
	if ("load" in view)
		return (
			<Button
				type="button"
				variant="ghost"
				className={cn(
					"-mx-2 max-w-full whitespace-normal px-2 font-normal text-[var(--lo-activity-ink)] text-body-sm hover:bg-row-hover-surface hover:text-ink-muted focus-visible:text-ink-muted",
				)}
				data-todo-load=""
				aria-busy={view.load === "loading"}
				aria-disabled={view.load === "loading"}
				onClick={(event) => view.toggle(event.currentTarget)}
			>
				{view.load === "loading" && <Spinner size="sm" />}
				{t("ui.chat.run_details.todos.title")}
				{view.load === "error" && (
					<span>{t("ui.chat.condensed_span.retry")}</span>
				)}
			</Button>
		);
	const closed = closedTodos(view.plan);
	const total = view.plan.totalTodos;
	const tally = todoTally(view.plan);
	return (
		<Button
			type="button"
			variant="ghost"
			className={cn(
				"-mx-2 max-w-[calc(100%+1rem)] gap-1.5 whitespace-normal px-2 text-start font-normal text-[var(--lo-activity-ink)] text-body-sm tabular-nums hover:bg-row-hover-surface hover:text-ink-muted focus-visible:text-ink-muted aria-expanded:text-ink-muted",
			)}
			data-todo-progress=""
			aria-expanded={view.open}
			aria-controls={view.open ? view.id : undefined}
			title={tally}
			onClick={(event) => view.toggle(event.currentTarget)}
		>
			<svg
				aria-hidden="true"
				viewBox="0 0 16 16"
				className="size-3.5"
				fill="none"
				stroke="currentColor"
				strokeWidth="2"
			>
				<circle cx="8" cy="8" r="6" className="opacity-30" />
				<circle
					cx="8"
					cy="8"
					r="6"
					pathLength="1"
					strokeDasharray={`${closed / total} 1`}
					transform="rotate(-90 8 8)"
				/>
			</svg>
			<span className="min-w-0 [overflow-wrap:anywhere]">
				{t("ui.chat.run_details.todos.progress", { closed, total })}
			</span>
			<span className="sr-only">{tally}</span>
		</Button>
	);
});

// A description and its reason are a single line until the reader opens it.
// Measure the actual ink rather than guessing by character count: the same
// row can fit on desktop and overflow in a narrow split or a larger font.
function TodoLine({
	view,
	position,
	text,
	detail,
	icon,
	children,
}: {
	view: ReadyTodos;
	position: string;
	text: string;
	detail?: string;
	icon?: ReactNode;
	children: ReactNode;
}) {
	const copy = useRef<HTMLSpanElement>(null);
	const id = useId();
	const locale = useI18nLocale();
	// Position always ends in two fixed fields (phase and task or heading),
	// so even an owner containing colons keeps its own layout identity.
	const anchor = ["todo", view.owner, position].join(":");
	const key = JSON.stringify([anchor, view.live, text]);
	const open = view.expanded.has(key);
	const [clipped, setClipped] = useState(false);
	useLayoutEffect(() => {
		// Content-only updates don't necessarily resize the line's box.
		void text;
		void detail;
		void locale;
		const node = copy.current;
		if (!node || open) return;
		const measure = () => setClipped(node.scrollWidth > node.clientWidth);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [open, text, detail, locale]);
	const Chevron = open ? ChevronDown : ChevronRight;
	return (
		<span
			data-lo-layout-anchor={anchor}
			className="relative flex min-w-0 items-start gap-3 rounded-sm py-1 pe-5 has-[button:hover]:bg-row-hover"
		>
			{icon}
			<span
				ref={copy}
				id={id}
				data-todo-copy=""
				aria-hidden={clipped || open || undefined}
				className={cn(
					"min-w-0 flex-1",
					open ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate",
				)}
			>
				{children}
			</span>
			{(clipped || open) && (
				<button
					type="button"
					aria-labelledby={id}
					aria-controls={id}
					aria-expanded={open}
					className="absolute inset-0 flex cursor-pointer justify-end rounded-sm py-1 text-ink-dim hover:text-ink-muted focus-visible:outline-2 focus-visible:outline-accent"
					onClick={(event) => view.toggle(event.currentTarget, key)}
				>
					<span className="flex h-[1lh] items-center">
						<Chevron aria-hidden="true" className="size-3.5" />
					</span>
				</button>
			)}
		</span>
	);
}

function Task({
	item,
	phase,
	index,
	focus,
	view,
}: {
	item: TodoItemView;
	phase: number;
	index: number;
	focus: boolean;
	view: ReadyTodos;
}) {
	const { live } = view;
	const { status, reason } = item;
	const Icon =
		status === "done"
			? CircleCheck
			: status === "dropped"
				? CircleMinus
				: status === "blocked"
					? CirclePause
					: focus
						? Pause
						: Circle;
	// Legacy plans expose no selection. The first pending row is a visual
	// reading cue only; only a start mutation justifies announcing "running".
	const label =
		status === "done"
			? t("ui.chat.run_details.state.done", { kind: "other" })
			: status !== "pending"
				? null
				: focus && !live
					? t("ui.chat.run_details.state.paused", { kind: "other" })
					: item.active
						? t("ui.chat.run_details.state.running", { kind: "other" })
						: t("ui.chat.ask_panel.filter.pending");
	return (
		<li
			data-todo-status={status}
			data-todo-phase={phase}
			data-todo-index={index}
			data-todo-focus={focus ? (live ? "live" : "paused") : undefined}
			className={cn(
				"min-w-0 text-body-sm",
				status === "done" || status === "dropped" ? "text-ink-dim" : "text-ink",
			)}
		>
			<TodoLine
				view={view}
				position={`${phase}:${index}`}
				text={item.text}
				detail={`${status}:${reason ?? ""}`}
				icon={
					<span
						aria-hidden="true"
						className="flex h-[1lh] w-4 shrink-0 items-center justify-center text-ink-muted"
					>
						{focus && live ? (
							<Spinner
								size="sm"
								className="border-2 motion-reduce:animate-none"
							/>
						) : (
							<Icon
								className={cn(
									"size-4",
									status === "blocked" && "text-warning",
									status === "pending" && !focus && "text-ink-dim",
								)}
							/>
						)}
					</span>
				}
			>
				{label && <span className="sr-only">{label} </span>}
				<bdi>{item.text}</bdi>
				{status === "blocked" && (
					<span className="text-ink-muted">
						{" "}
						{reason
							? t("ui.chat.run_details.todos.blocked_reason", { reason })
							: t("ui.chat.run_details.todos.blocked")}
					</span>
				)}
				{status === "dropped" && (
					<span>
						{" "}
						{t("ui.chat.run_details.todos.dropped")}
						{reason && (
							<>
								{" "}
								<bdi>{reason}</bdi>
							</>
						)}
					</span>
				)}
			</TodoLine>
		</li>
	);
}

type LiveTodoSlot = {
	view: ReadyTodos;
	barKey: string | null;
	layout: ScrollLayoutCoordinator;
	onHandoff: (button: HTMLButtonElement, top: number) => void;
};

type TodoHandoff = {
	focus?: string;
	open?: { id: string; top: number };
};

// This boundary stays mounted for the live plan even when its list is in the
// work slot. Only React's before-mutation phase still has the old line, its
// actual reading position and focus; layout cleanup may already see new prose.
export class LiveTodoFoot extends Component<LiveTodoSlot> {
	getSnapshotBeforeUpdate(previous: LiveTodoSlot) {
		const { barKey, layout } = this.props;
		const root = previous.view.root.current;
		if (!root || previous.barKey === barKey) return null;
		const active = root.ownerDocument.activeElement;
		const focus = root.contains(active)
			? active?.closest<HTMLElement>("[data-lo-layout-anchor]")?.dataset
					.loLayoutAnchor
			: undefined;
		// The top record may be prose that moves independently of the list,
		// or the pager may have no hold at all. Snapshot a visible disclosure
		// directly, even if only part of its first line is still on screen.
		const region = root.closest<HTMLElement>("[data-lo-canonical-transcript]");
		if (region && !layout.following() && !layout.nativeKeyActive?.()) {
			const { top, bottom } = region.getBoundingClientRect();
			// Scope the ancestor too: the enclosing work slot has its own
			// layout anchor, which otherwise also matches Show less.
			for (const button of root.querySelectorAll(
				':scope [data-lo-layout-anchor] > button[aria-expanded="true"]',
			)) {
				const rect = button.getBoundingClientRect();
				if (rect.bottom <= top || rect.top >= bottom) continue;
				const id = button.closest<HTMLElement>("[data-lo-layout-anchor]")
					?.dataset.loLayoutAnchor;
				if (id) return { focus, open: { id, top: rect.top } };
			}
		}
		// Otherwise leave the reader's actual passage to the normal transaction.
		layout.begin();
		return { focus };
	}

	componentDidUpdate(
		_prev: LiveTodoSlot,
		_state: unknown,
		snapshot: TodoHandoff | null,
	) {
		if (!snapshot) return;
		this.props.layout.commit();
		const root = this.props.view.root.current;
		if (!root) return;
		const find = (id: string) =>
			[...root.querySelectorAll<HTMLElement>("[data-lo-layout-anchor]")]
				.find((line) => line.dataset.loLayoutAnchor === id)
				?.querySelector("button");
		const { open, focus } = snapshot;
		if (open) {
			const button = find(open.id);
			if (button?.getAttribute("aria-expanded") === "true")
				this.props.onHandoff(button, open.top);
		}
		if (!focus) return;
		// Closed lines acquire a button only after the new slot measures
		// overflow. Wait for that layout pass, never stealing another focus.
		queueMicrotask(() => {
			const doc = root.ownerDocument;
			if (!root.isConnected || doc.activeElement !== doc.body) return;
			find(focus)?.focus({ preventScroll: true });
		});
	}

	render() {
		const { view } = this.props;
		if (!view.host) return null;
		return (
			<>
				<div className="contents" ref={view.host.atFoot} />
				{createPortal(<InlineTodoList view={view} />, view.host.element)}
			</>
		);
	}
}

export const InlineTodoList = memo(function InlineTodoList({
	view,
}: { view: ReadyTodos }) {
	useI18nLocale();
	const { plan, live, open } = view;
	const { focus, keep, hidden } = useMemo(() => todoPreview(plan), [plan]);
	const preview = live && !open;
	const Chevron = open ? ChevronDown : ChevronRight;
	return (
		<section
			ref={view.root}
			onAnimationEnd={({ target }) => {
				if (target instanceof HTMLElement)
					target.classList.remove(
						"lo-transcript-arrival",
						"lo-tool-state-fade",
					);
			}}
			data-inline-todos={live ? "live" : "paused"}
			aria-label={t("ui.chat.run_details.todos.title")}
			className={cn(
				"min-w-0 rounded-md border border-hairline px-3 py-1.5",
				live ? "mb-2" : "mt-2",
			)}
		>
			{live && hidden > 0 && (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className={cn(
						"-mx-2 max-w-full flex-wrap whitespace-normal text-ink-muted tabular-nums",
					)}
					aria-controls={view.id}
					aria-expanded={open}
					onClick={(event) => view.toggle(event.currentTarget)}
				>
					{open
						? t("ui.chat.run_details.child.brief.show_less")
						: t("ui.chat.run_details.subagents.show_more", { count: hidden })}
					<Chevron className="size-3.5 text-ink-dim" aria-hidden="true" />
				</Button>
			)}
			<div id={view.id} className="flex flex-col gap-3">
				{plan.todos.map((group, phaseIndex) => {
					if (!group.items.some((item) => !preview || keep.has(item)))
						return null;
					return (
						<div key={`${phaseIndex}:${group.name}`}>
							{group.name && (
								<h3 className="font-medium text-body-sm text-ink-muted">
									<TodoLine
										view={view}
										position={`${phaseIndex}:heading`}
										text={group.name}
									>
										<bdi>{group.name}</bdi>
									</TodoLine>
								</h3>
							)}
							<ul>
								{group.items.map((item, index) =>
									!preview || keep.has(item) ? (
										<Task
											key={`${index}:${item.text}`}
											phase={phaseIndex}
											index={index}
											item={item}
											focus={focus.has(item)}
											view={view}
										/>
									) : null,
								)}
							</ul>
						</div>
					);
				})}
			</div>
		</section>
	);
});
