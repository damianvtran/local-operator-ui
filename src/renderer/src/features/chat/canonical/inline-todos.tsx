import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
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
import { useId, useMemo, useRef, useState } from "react";
import {
	type TodoItemView,
	type TodoPlan,
	closedTodos,
	todoTally,
} from "../components/run-details/run-detail-model";
import {
	type TodoSpan,
	projectTurnTodos,
	todoPreview,
} from "./inline-todo-model";
import type { TranscriptRecord } from "./transcript-reducer";

type ReadyTodos = {
	id: string;
	plan: TodoPlan;
	live: boolean;
	open: boolean;
	toggle: (button: HTMLButtonElement) => void;
};

export type InlineTodos =
	| ReadyTodos
	| {
			live: false;
			open: false;
			load: "idle" | "loading" | "error";
			toggle: (button: HTMLButtonElement) => void;
	  };

/** Expansion belongs to the pane, not a virtualized bar, and never to the
 * work disclosure. A new send tucks away even a manually inspected plan. */
export function useInlineTodos({
	records,
	wire,
	proseOnly,
	live,
	session,
	onPress,
	loadSpan,
	spanStatus,
}: {
	records: readonly TranscriptRecord[];
	wire?: readonly Record<string, unknown>[];
	proseOnly: boolean;
	live: boolean;
	session: string;
	onPress: (button: HTMLButtonElement) => void;
	loadSpan?: (span: TodoSpan) => void;
	spanStatus: Readonly<Record<string, string>>;
}) {
	const id = useId();
	const prior = useRef<{
		wire: typeof wire;
		projection: ReturnType<typeof projectTurnTodos>;
	} | null>(null);
	const projection = useMemo(() => {
		// The transcript has already proved that only assistant prose moved.
		// Don't replay the entire plan history for every token.
		if (proseOnly && prior.current && prior.current.wire === wire)
			return prior.current.projection;
		const next = projectTurnTodos(records, wire);
		prior.current = { wire, projection: next };
		return next;
	}, [records, wire, proseOnly]);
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
	return useMemo(() => {
		const receipts = new Map<string, InlineTodos>();
		let current: ReadyTodos | undefined;
		// Reuse the same lazy span reader as the audit, without toggling it or
		// fetching a page until the reader asks for this particular plan.
		if (loadSpan)
			for (const turn of deferred) {
				const statuses = turn.spans.map((span) => spanStatus[span.spanStartId]);
				const busy = statuses.some((status) => status && status !== "error");
				receipts.set(turn.anchor, {
					live: false,
					open: false,
					load: busy
						? "loading"
						: statuses.includes("error")
							? "error"
							: "idle",
					toggle: (button) => {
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
		for (const [index, turn] of plans.entries()) {
			const running = live && owner === turn.owner;
			const key = `${running ? "live" : "closed"}:${turn.owner}`;
			const view: ReadyTodos = {
				id: `${id}-todos-${index}`,
				plan: turn.plan,
				live: running,
				open: expanded.keys.has(key),
				toggle: (button) => {
					onPress(button);
					setExpanded((prev) => {
						const keys = new Set(prev.keys);
						if (keys.has(key)) keys.delete(key);
						else keys.add(key);
						return { ...prev, keys };
					});
				},
			};
			if (running) current = view;
			else receipts.set(turn.anchor, view);
		}
		return { receipts, current };
	}, [
		deferred,
		expanded,
		id,
		live,
		loadSpan,
		onPress,
		owner,
		plans,
		spanStatus,
	]);
}

/** A sibling of the work button, never a second action inside its hit area. */
export function TodoProgress({ view }: { view: InlineTodos }) {
	useI18nLocale();
	if ("load" in view)
		return (
			<Button
				type="button"
				variant="ghost"
				className={cn(
					"-mx-2 max-w-full whitespace-normal px-2 font-normal text-ink-dim",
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
				"-mx-2 max-w-[calc(100%+1rem)] gap-1.5 whitespace-normal px-2 text-start font-normal text-ink-dim tabular-nums hover:bg-row-hover-surface hover:text-ink-muted aria-expanded:text-ink-muted",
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
}

function Task({
	item,
	focus,
	live,
}: { item: TodoItemView; focus: boolean; live: boolean }) {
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
			data-todo-focus={focus ? (live ? "live" : "paused") : undefined}
			className={cn(
				"flex min-w-0 items-start gap-3 py-1 text-body",
				status === "done" || status === "dropped" ? "text-ink-dim" : "text-ink",
			)}
		>
			<span
				aria-hidden="true"
				className="flex h-[1lh] w-4 shrink-0 items-center justify-center text-ink-muted"
			>
				{focus && live ? (
					<Spinner size="sm" className="border-2 motion-reduce:animate-none" />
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
			<span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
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
						{reason && <bdi className="block">{reason}</bdi>}
					</span>
				)}
			</span>
		</li>
	);
}

export function InlineTodoList({ view }: { view: ReadyTodos }) {
	useI18nLocale();
	const { plan, live, open } = view;
	const { focus, keep, hidden } = useMemo(() => todoPreview(plan), [plan]);
	const preview = live && !open;
	const Chevron = open ? ChevronDown : ChevronRight;
	return (
		<section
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
								<h3
									dir="auto"
									className="py-1 font-medium text-body-sm text-ink-muted [overflow-wrap:anywhere]"
								>
									{group.name}
								</h3>
							)}
							<ul>
								{group.items.map((item, index) =>
									!preview || keep.has(item) ? (
										<Task
											key={`${index}:${item.text}`}
											item={item}
											focus={focus.has(item)}
											live={live}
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
}
