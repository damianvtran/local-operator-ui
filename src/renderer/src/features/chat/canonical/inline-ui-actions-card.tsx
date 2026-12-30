/**
 * Inline interactive `actions` generative UI card.
 *
 * Keep choices in reading order inside a subtle todo-style hairline frame
 * (matching `InlineTodoList`) on the answer's own ground so the interactive
 * block reads as distinct from surrounding prose without a filled slab. `pb-1`
 * pairs with each row's `py-2` for balanced 12px optical bottom padding while
 * `ACTIVITY_ROW_MEASURE` holds a uniform 4px hover/focus moat inside the frame
 * and aligns row text on the heading spine. A single trailing glyph
 * distinguishes composing a reply from opening Settings or navigating.
 */

import { openSettings } from "@features/settings/settings-dialog-store";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ArrowRight, ArrowUpRight, Check, CornerDownLeft } from "lucide-react";
import { useCallback, useState } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { ACTIVITY_ROW_MEASURE } from "../components/trace/intent-shimmer";
import { InlineMarkdown } from "./inline-markdown";
import { InlineKeycap, useInlineCard } from "./inline-reply-controls";
import { choiceDigit } from "./inline-reply-focus";
import {
	type InlineActionItem,
	type InlineActions,
	resolveInlineActionTarget,
} from "./inline-ui-parts";

type ActionProps = { value: InlineActions; slot?: string };

function RouterBackedActionsCard({ value, slot }: ActionProps) {
	const navigate = useNavigate();
	const onRoute = useCallback(
		(path: string) => {
			navigate(path);
		},
		[navigate],
	);
	return <InlineActionsCardInner value={value} slot={slot} onRoute={onRoute} />;
}

export function InlineActionsCard({ value, slot }: ActionProps) {
	const inRouter = useInRouterContext();
	if (inRouter) {
		return <RouterBackedActionsCard value={value} slot={slot} />;
	}
	return <InlineActionsCardInner value={value} slot={slot} onRoute={null} />;
}

function InlineActionsCardInner({
	value,
	slot,
	onRoute,
}: ActionProps & {
	onRoute: ((path: string) => void) | null;
}) {
	useI18nLocale();
	const { titleId, source, sheet, state, onComposeReply, dismiss, collapsed } =
		useInlineCard(value, slot);
	const { sentIndices, sent } = state;
	const blockedBySend = state.sending || state.rowOwned;
	const [blocked, setBlocked] = useState(false);

	const handleItemClick = useCallback(
		(item: InlineActionItem, index: number) => {
			if (item.target) {
				const resolved = resolveInlineActionTarget(item.target);
				if (resolved.kind === "settings") {
					openSettings({ panel: resolved.panel });
				} else if (onRoute) {
					onRoute(resolved.path);
				}
				return;
			}
			if (
				!item.prompt ||
				!onComposeReply ||
				blockedBySend ||
				sentIndices?.has(index)
			)
				return;
			setBlocked(
				!onComposeReply({
					kind: "prompt",
					index,
					source,
					sheet,
					label: item.label,
					text: item.prompt,
					onAccepted: () =>
						sheet.setState((prev) => ({
							sent: true,
							sentIndices: new Set(prev.sentIndices).add(index),
						})),
				}),
			);
		},
		[onRoute, onComposeReply, sentIndices, blockedBySend, sheet, source],
	);

	if (collapsed) return collapsed;
	let promptIndex = 0;
	return (
		<section
			data-inline-card={slot ?? titleId}
			aria-labelledby={titleId}
			data-lo-inline-ui="actions"
			className={cn(
				"flex min-w-0 flex-col gap-2 rounded-md border border-hairline px-3 pt-3 pb-1 text-start",
			)}
		>
			<div className={cn("flex min-w-0 items-start justify-between gap-3")}>
				<div className={cn("flex min-w-0 flex-col gap-1")}>
					<h3
						id={titleId}
						className={cn("wrap-anywhere text-heading font-semibold text-ink")}
					>
						<InlineMarkdown text={value.title} />
					</h3>
					{value.description ? (
						<p
							className={cn(
								"wrap-anywhere text-body-sm text-ink-muted leading-[1.6]",
							)}
						>
							<InlineMarkdown text={value.description} />
						</p>
					) : null}
				</div>
				{dismiss}
			</div>
			<div
				data-inline-choices={
					onComposeReply &&
					!sent &&
					!blockedBySend &&
					value.items.some((item) => item.prompt)
						? ""
						: undefined
				}
				className={cn("group/choices flex min-w-0 flex-col")}
			>
				{value.items.map((item, index) => {
					const isPrompt = item.prompt !== undefined;
					const isSettings = Boolean(item.target?.startsWith("settings:"));
					const isSent = sentIndices?.has(index) ?? false;
					const digit =
						isPrompt && onComposeReply && !sent
							? choiceDigit(promptIndex++)
							: undefined;
					const promptUnavailable = isPrompt && !onComposeReply;
					const routeUnavailable =
						item.target !== undefined && !isSettings && !onRoute;
					const disabled =
						promptUnavailable ||
						routeUnavailable ||
						isSent ||
						(isPrompt && blockedBySend);
					const disabledResting = disabled && !isSent;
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
								promptUnavailable || routeUnavailable
									? t("ui.chat.canonical.inline_ui.actions.send_unavailable")
									: undefined
							}
							data-inline-action-kind={
								isPrompt ? "prompt" : isSettings ? "settings" : "route"
							}
							data-inline-digit={digit}
							data-inline-action-target={item.target}
							data-inline-action-sent={isSent ? "true" : undefined}
							onClick={() => handleItemClick(item, index)}
							className={cn(
								ACTIVITY_ROW_MEASURE,
								"group flex min-h-11 min-w-0 items-start gap-3 rounded-sm py-2 text-start text-body-sm leading-[1.6]",
								"focus-visible:bg-row-hover-surface focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2!",
								disabled
									? "cursor-default"
									: "cursor-pointer hover:bg-row-hover-surface active:bg-sunken",
								disabledResting ? "text-ink-disabled" : "text-ink",
							)}
						>
							<span className={cn("min-w-0 flex-1 wrap-anywhere")}>
								<InlineMarkdown
									className={cn("block font-medium")}
									text={item.label}
									links="text"
								/>
								{item.description ? (
									<InlineMarkdown
										className={cn(
											"mt-1 block",
											!disabledResting && "text-ink-muted",
										)}
										text={item.description}
										links="text"
									/>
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
							<InlineKeycap digit={digit} />
							<AffordanceIcon
								aria-hidden="true"
								className={cn(
									"mt-0.5 size-4 shrink-0",
									!isSent && "rtl:scale-x-[-1]",
									isSent
										? "text-accent"
										: !disabledResting &&
												"text-ink-muted group-hover:text-ink group-focus-visible:text-ink",
								)}
							/>
						</button>
					);
				})}
			</div>
			{blocked ? (
				<p
					role="alert"
					className={cn("wrap-anywhere pb-2 text-body-sm text-danger")}
				>
					{t("ui.chat.canonical.inline_ui.reply.busy")}
				</p>
			) : null}
		</section>
	);
}
