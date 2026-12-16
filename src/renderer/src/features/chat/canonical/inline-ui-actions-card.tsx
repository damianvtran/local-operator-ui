/**
 * Inline interactive `actions` generative UI card.
 *
 * Keep choices in reading order on the answer's own ground. A single trailing
 * glyph distinguishes sending a reply from opening Settings or navigating.
 */

import { openSettings } from "@features/settings/settings-dialog-store";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ArrowRight, ArrowUpRight, Check, CornerDownLeft } from "lucide-react";
import { useCallback, useId, useState } from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { ACTIVITY_ROW_MEASURE } from "../components/trace/intent-shimmer";
import { useInlineUiContext } from "./inline-ui-context";
import {
	type InlineActionItem,
	type InlineActions,
	resolveInlineActionTarget,
} from "./inline-ui-parts";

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
	const [sendError, setSendError] = useState<string | null>(null);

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
			setSendError(null);
			try {
				const outcome = await onSendPrompt(item.prompt);
				if (outcome === false) {
					setSendError(t("ui.chat.canonical.send_failure.generic"));
					return;
				}
				setSentIndices((prev) => {
					const next = new Set(prev);
					next.add(index);
					return next;
				});
			} catch {
				setSendError(t("ui.chat.canonical.send_failure.generic"));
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
			className={cn("flex min-w-0 flex-col gap-2 text-start")}
		>
			<div className={cn("flex min-w-0 flex-col gap-1")}>
				<h3
					id={titleId}
					className={cn("wrap-anywhere text-heading font-semibold text-ink")}
				>
					{value.title}
				</h3>
				{value.description ? (
					<p
						className={cn(
							"wrap-anywhere text-body-sm text-ink-muted leading-[1.6]",
						)}
					>
						{value.description}
					</p>
				) : null}
			</div>
			<div className={cn("flex min-w-0 flex-col")}>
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
							aria-busy={isSending || undefined}
							title={
								promptUnavailable || routeUnavailable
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
								<span className={cn("block font-medium")}>{item.label}</span>
								{item.description ? (
									<span
										className={cn(
											"mt-1 block",
											!disabledResting && "text-ink-muted",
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
									"mt-0.5 size-4 shrink-0",
									!isSent && "rtl:scale-x-[-1]",
									isSent
										? "text-accent"
										: !disabledResting &&
												"text-ink-muted group-hover:text-ink group-focus-visible:text-ink",
									isSending && "animate-pulse motion-reduce:animate-none",
								)}
							/>
						</button>
					);
				})}
			</div>
			{sendError ? (
				<p
					role="alert"
					className={cn("wrap-anywhere text-body-sm text-danger")}
				>
					{sendError}
				</p>
			) : null}
		</section>
	);
}
