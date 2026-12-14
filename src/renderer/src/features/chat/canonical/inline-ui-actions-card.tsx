/**
 * Inline interactive `actions` generative UI card.
 *
 * Renders an elevated card with a 1–2 column responsive grid of tactile action
 * tiles that either navigate directly into an allowlisted section of Local
 * Operator, open a Settings dialog panel without leaving the conversation, or
 * send a suggested follow-up reply into the active chat.
 */

import { openSettings } from "@features/settings/settings-dialog-store";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	ArrowRight,
	ArrowUpRight,
	Bell,
	BookOpen,
	Bot,
	CalendarClock,
	Check,
	CornerDownLeft,
	Download,
	FileText,
	FolderKanban,
	Globe,
	Keyboard,
	type LucideIcon,
	MessagesSquare,
	Mic,
	Palette,
	Plug,
	ShieldCheck,
	SlidersHorizontal,
	Sparkles,
	Store,
	UserCircle,
} from "lucide-react";
import { useCallback, useId, useState } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { useInlineUiContext } from "./inline-ui-context";
import {
	type InlineActionItem,
	type InlineActionTarget,
	type InlineActions,
	resolveInlineActionTarget,
} from "./inline-ui-parts";

const TARGET_ICONS: Readonly<Record<InlineActionTarget, LucideIcon>> = {
	agents: Bot,
	"agent-hub": Store,
	schedules: CalendarClock,
	projects: FolderKanban,
	browser: Globe,
	library: BookOpen,
	notifications: Bell,
	"team-bridge": MessagesSquare,
	"settings:general": SlidersHorizontal,
	"settings:models": Sparkles,
	"settings:integrations": Plug,
	"settings:imports": Download,
	"settings:instructions": FileText,
	"settings:notifications": Bell,
	"settings:appearance": Palette,
	"settings:voice": Mic,
	"settings:shortcuts": Keyboard,
	"settings:account": UserCircle,
	"settings:privacy": ShieldCheck,
};

function RouterBackedActionsCard({ value }: { value: InlineActions }) {
	const navigate = useNavigate();
	const onRoute = useCallback(
		(path: string) => {
			navigate(path);
		},
		[navigate],
	);
	return <InlineActionsCardInner value={value} onRoute={onRoute} />;
}

export function InlineActionsCard({ value }: { value: InlineActions }) {
	const inRouter = useInRouterContext();
	if (inRouter) {
		return <RouterBackedActionsCard value={value} />;
	}
	return <InlineActionsCardInner value={value} onRoute={null} />;
}

function InlineActionsCardInner({
	value,
	onRoute,
}: {
	value: InlineActions;
	onRoute: ((path: string) => void) | null;
}) {
	useI18nLocale();
	const titleId = useId();
	const { onSendPrompt } = useInlineUiContext();
	const [sentIndices, setSentIndices] = useState<ReadonlySet<number>>(
		() => new Set(),
	);
	const [sendingIndex, setSendingIndex] = useState<number | null>(null);

	const handleItemClick = useCallback(
		async (item: InlineActionItem, index: number) => {
			if (item.target) {
				const resolved = resolveInlineActionTarget(item.target);
				if (resolved.kind === "settings") {
					openSettings({ panel: resolved.panel });
				} else if (onRoute) {
					onRoute(resolved.path);
				}
				return;
			}
			if (!onSendPrompt || sendingIndex !== null || sentIndices.has(index)) {
				return;
			}
			setSendingIndex(index);
			try {
				await onSendPrompt(item.prompt);
				setSentIndices((prev) => {
					const next = new Set(prev);
					next.add(index);
					return next;
				});
			} finally {
				setSendingIndex((current) => (current === index ? null : current));
			}
		},
		[onRoute, onSendPrompt, sendingIndex, sentIndices],
	);

	return (
		<section
			aria-labelledby={titleId}
			data-lo-inline-ui="actions"
			className={cn(
				"my-1 min-w-0 rounded-xl border border-hairline bg-surface/60 p-4 text-start",
			)}
		>
			<div className={cn("mb-3 flex flex-col gap-1")}>
				<h3
					id={titleId}
					className={cn("wrap-anywhere text-body-sm font-semibold text-ink")}
				>
					{value.title}
				</h3>
				{value.description ? (
					<p className={cn("wrap-anywhere text-meta text-ink-muted")}>
						{value.description}
					</p>
				) : null}
			</div>
			<div
				className={cn(
					"grid grid-cols-1 gap-2",
					value.items.length > 1 && "sm:grid-cols-2",
				)}
			>
				{value.items.map((item, index) => {
					const isPrompt = item.prompt !== undefined;
					const isSettings = Boolean(item.target?.startsWith("settings:"));
					const isSent = sentIndices.has(index);
					const isSending = sendingIndex === index;
					const promptUnavailable = isPrompt && !onSendPrompt;
					const routeUnavailable =
						item.target !== undefined && !isSettings && !onRoute;
					const disabled =
						promptUnavailable ||
						routeUnavailable ||
						isSent ||
						(isPrompt && sendingIndex !== null);
					const Icon = item.target ? TARGET_ICONS[item.target] : Sparkles;
					const AffordanceIcon = isSent
						? Check
						: isPrompt
							? CornerDownLeft
							: isSettings
								? ArrowUpRight
								: ArrowRight;

					return (
						<button
							key={`${index}-${item.label}`}
							type="button"
							disabled={disabled}
							title={
								promptUnavailable
									? t("ui.chat.canonical.inline_ui.actions.send_unavailable")
									: undefined
							}
							data-inline-action-kind={
								isPrompt ? "prompt" : isSettings ? "settings" : "route"
							}
							data-inline-action-target={item.target}
							data-inline-action-sent={isSent ? "true" : undefined}
							onClick={() => void handleItemClick(item, index)}
							className={cn(
								"group flex min-w-0 items-start gap-2.5 rounded-lg border border-hairline bg-canvas/55 px-3 py-2.5 text-start transition-colors",
								"focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2",
								disabled
									? "cursor-default opacity-65"
									: "cursor-pointer hover:border-control hover:bg-elevated/75 active:bg-elevated",
								isSent && "border-accent/35 bg-accent/5 opacity-90",
							)}
						>
							<span
								aria-hidden="true"
								className={cn(
									"mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-hairline bg-surface text-ink-muted transition-colors",
									!disabled && "group-hover:text-ink",
									isSent && "border-accent/30 text-accent",
								)}
							>
								<Icon className={cn("size-3.5")} />
							</span>
							<span className={cn("min-w-0 flex-1")}>
								<span
									className={cn(
										"block wrap-anywhere text-body-sm font-medium text-ink",
									)}
								>
									{item.label}
								</span>
								{item.description ? (
									<span
										className={cn(
											"mt-0.5 line-clamp-2 block wrap-anywhere text-meta text-ink-muted",
										)}
									>
										{item.description}
									</span>
								) : null}
								{isSent ? (
									<span
										className={cn(
											"mt-1 inline-block text-meta font-medium text-accent",
										)}
									>
										{t("ui.chat.canonical.inline_ui.actions.sent")}
									</span>
								) : null}
							</span>
							<AffordanceIcon
								aria-hidden="true"
								className={cn(
									"mt-1 size-3.5 shrink-0 text-ink-dim transition-colors",
									!disabled && "group-hover:text-ink",
									isSent && "text-accent",
									isSending && "animate-pulse motion-reduce:animate-none",
								)}
							/>
						</button>
					);
				})}
			</div>
		</section>
	);
}
