/**
 * Structured choices stay with the question. Free text, including speech,
 * is edited in the one conversation composer, never a second text box.
 *
 * Shares the transparent todo-style hairline frame with `InlineActionsCard`
 * and `InlineTodoList` so interactive reply cards read as one family on the
 * answer's own ground (including Window Glass) and row hover fills keep real
 * contrast against the canvas.
 */
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Check, CornerDownLeft } from "lucide-react";
import { useState } from "react";
import { InlineMarkdown, inlinePlainText } from "./inline-markdown";
import { InlineKeycap, useInlineCard } from "./inline-reply-controls";
import { choiceDigit } from "./inline-reply-focus";
import {
	type InlinePreferenceTextField,
	type InlinePreferences,
	formatPreferencesResponse,
} from "./inline-ui-parts";

const BULLET_PREFIX_RE = /^-\s*/;

export function InlinePreferencesCard({
	value,
	slot,
}: { value: InlinePreferences; slot?: string }) {
	useI18nLocale();
	const { titleId, onComposeReply, source, sheet, state, dismiss, collapsed } =
		useInlineCard(value, slot);
	const { values, sending, sent: submitted } = state;
	const [blocked, setBlocked] = useState(false);
	const [emptyHintVisible, setEmptyHintVisible] = useState(false);
	const formatted = formatPreferencesResponse(value, values);
	const controlsDisabled = sending || state.rowOwned || !onComposeReply;
	const compose = (field?: InlinePreferenceTextField) => {
		if (!onComposeReply || controlsDisabled) return;
		if (!field && !formatted) {
			setEmptyHintVisible(true);
			return;
		}
		const staged = onComposeReply({
			kind: "preferences",
			source,
			card: value,
			sheet,
			field,
		});
		setBlocked(!staged);
		if (staged) sheet.setState({ sent: false });
	};
	const choose = (id: string, next: string | string[]) => {
		setBlocked(false);
		sheet.setState({ values: { ...values, [id]: next } });
	};

	if (collapsed) return collapsed;
	return (
		<section
			data-inline-card={slot ?? titleId}
			aria-labelledby={titleId}
			data-lo-inline-ui="preferences"
			data-inline-preferences-state={submitted ? "sent" : "editing"}
			className={cn("min-w-0 rounded-md border border-hairline p-3 text-start")}
		>
			{blocked && (
				<p
					role="alert"
					className={cn("mb-2 wrap-anywhere text-meta text-danger")}
				>
					{t("ui.chat.canonical.inline_ui.reply.busy")}
				</p>
			)}
			<div className={cn("mb-3 flex items-start justify-between gap-3")}>
				<div className={cn("flex min-w-0 flex-col gap-1")}>
					<h3
						id={titleId}
						className={cn("wrap-anywhere text-heading font-semibold text-ink")}
					>
						<InlineMarkdown text={value.title} />
					</h3>
					{value.description ? (
						<p className={cn("wrap-anywhere text-body-sm text-ink-muted")}>
							<InlineMarkdown text={value.description} />
						</p>
					) : null}
				</div>
				{submitted ? (
					<span
						className={cn(
							"inline-flex shrink-0 items-center gap-1 rounded-full border border-accent bg-accent-wash px-2.5 py-0.5 text-meta font-medium text-accent",
						)}
					>
						<Check aria-hidden="true" className={cn("size-3")} />
						{t("ui.chat.canonical.inline_ui.preferences.sent")}
					</span>
				) : (
					dismiss
				)}
			</div>

			{submitted ? (
				<div className={cn("flex flex-col gap-3")}>
					{formatted ? (
						<ul className={cn("flex flex-col gap-1 text-meta text-ink-muted")}>
							{formatted
								.split("\n")
								.slice(1)
								.map((line, index) => (
									<li key={`${index}-${line}`} className={cn("wrap-anywhere")}>
										{line.replace(BULLET_PREFIX_RE, "")}
									</li>
								))}
						</ul>
					) : null}
					<div>
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={controlsDisabled}
							onClick={() => compose()}
							data-inline-preferences-edit=""
						>
							<CornerDownLeft aria-hidden="true" className={cn("size-3.5")} />
							{t("ui.chat.canonical.inline_ui.reply.update_answers")}
						</Button>
					</div>
				</div>
			) : (
				<div className={cn("flex flex-col gap-4")}>
					{value.fields.map((field) => {
						const fieldId = `${titleId}-${field.id}`;
						const rawValue = Object.prototype.hasOwnProperty.call(
							values,
							field.id,
						)
							? values[field.id]
							: undefined;
						if (field.kind === "text") {
							const current = typeof rawValue === "string" ? rawValue : "";
							return (
								<div
									key={field.id}
									className={cn(
										"flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1",
									)}
								>
									<div className={cn("min-w-0 flex-1 basis-32 wrap-anywhere")}>
										<span
											id={fieldId}
											className={cn("block text-meta font-medium text-ink")}
										>
											<InlineMarkdown text={field.label} />
										</span>
										{current && (
											<span
												className={cn(
													"block whitespace-pre-wrap text-body-sm text-ink-muted",
												)}
											>
												{current}
											</span>
										)}
									</div>
									<button
										type="button"
										disabled={controlsDisabled}
										aria-labelledby={`${fieldId}-action ${fieldId}`}
										data-inline-answer={field.id}
										onClick={() => compose(field)}
										className={cn(
											"inline-flex items-center gap-1 rounded-sm px-1 py-1.5 text-meta font-medium text-accent hover:bg-row-hover-surface focus-visible:outline-2 focus-visible:outline-accent disabled:text-ink-disabled",
										)}
									>
										<span id={`${fieldId}-action`}>
											{current.trim()
												? t("ui.chat.canonical.inline_ui.reply.change_answer")
												: t("ui.chat.canonical.inline_ui.reply.add_answer")}
										</span>
										<CornerDownLeft
											aria-hidden="true"
											className={cn("size-3.5")}
										/>
									</button>
								</div>
							);
						}

						if (field.kind === "single") {
							const selected = typeof rawValue === "string" ? rawValue : "";
							return (
								<fieldset key={field.id} className={cn("min-w-0 border-0 p-0")}>
									<legend
										className={cn("mb-2 block text-meta font-medium text-ink")}
									>
										<InlineMarkdown text={field.label} />
									</legend>
									<div
										role="radiogroup"
										aria-label={inlinePlainText(field.label)}
										data-inline-choices={!controlsDisabled ? "" : undefined}
										className={cn("group/choices flex flex-wrap gap-1.5")}
									>
										{field.options.map((option, index) => {
											const digit = onComposeReply
												? choiceDigit(index)
												: undefined;
											const isSelected = selected === option;
											return (
												<label
													key={option}
													className={cn(
														"relative inline-flex min-w-0 max-w-full items-center gap-1 rounded-sm border py-1 ps-1 pe-5 text-meta font-medium wrap-anywhere transition-colors",
														!digit && "ps-3",
														"has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent has-[:focus-visible]:outline-offset-2",
														controlsDisabled
															? "cursor-default border-hairline bg-sunken text-ink-disabled"
															: isSelected
																? "cursor-pointer border-accent bg-accent-wash text-accent"
																: "cursor-pointer border-control bg-transparent text-ink-muted hover:border-ink-dim hover:bg-row-hover-surface hover:text-ink",
													)}
												>
													<input
														type="radio"
														data-inline-digit={digit}
														name={fieldId}
														value={option}
														checked={isSelected}
														disabled={controlsDisabled}
														onChange={() => choose(field.id, option)}
														className={cn("sr-only")}
													/>
													<InlineKeycap digit={digit} />
													{isSelected ? (
														<Check
															aria-hidden="true"
															className={cn("absolute end-1.5 size-3")}
														/>
													) : null}
													<InlineMarkdown text={option} links="text" />
												</label>
											);
										})}
									</div>
								</fieldset>
							);
						}

						const selectedList = Array.isArray(rawValue) ? rawValue : [];
						return (
							<fieldset key={field.id} className={cn("min-w-0 border-0 p-0")}>
								<legend
									className={cn("mb-2 block text-meta font-medium text-ink")}
								>
									<InlineMarkdown text={field.label} />
								</legend>
								<div
									data-inline-choices={!controlsDisabled ? "" : undefined}
									className={cn("group/choices flex flex-wrap gap-1.5")}
								>
									{field.options.map((option, index) => {
										const digit = onComposeReply
											? choiceDigit(index)
											: undefined;
										const isPressed = selectedList.includes(option);
										return (
											<button
												key={option}
												type="button"
												aria-pressed={isPressed}
												data-inline-digit={digit}
												disabled={controlsDisabled}
												onClick={() =>
													choose(
														field.id,
														isPressed
															? selectedList.filter((entry) => entry !== option)
															: [...selectedList, option],
													)
												}
												className={cn(
													"relative inline-flex min-w-0 max-w-full items-center gap-1 rounded-sm border py-1 ps-1 pe-5 text-meta font-medium wrap-anywhere transition-colors",
													!digit && "ps-3",
													"focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2",
													controlsDisabled
														? "cursor-default border-hairline bg-sunken text-ink-disabled"
														: isPressed
															? "cursor-pointer border-accent bg-accent-wash text-accent"
															: "cursor-pointer border-control bg-transparent text-ink-muted hover:border-ink-dim hover:bg-row-hover-surface hover:text-ink",
												)}
											>
												<InlineKeycap digit={digit} />
												{isPressed ? (
													<Check
														aria-hidden="true"
														className={cn("absolute end-1.5 size-3")}
													/>
												) : null}
												<InlineMarkdown text={option} links="text" />
											</button>
										);
									})}
								</div>
							</fieldset>
						);
					})}

					<div className={cn("flex flex-wrap items-center gap-3 pt-1")}>
						<Button
							type="button"
							onClick={() => compose()}
							size="sm"
							variant="primary"
							disabled={controlsDisabled}
							data-inline-preferences-review=""
						>
							{sending
								? t("ui.chat.canonical.inline_ui.preferences.sending")
								: t("ui.chat.canonical.inline_ui.reply.review_answers")}
						</Button>
						{!onComposeReply ? (
							<p className={cn("text-meta text-ink-muted")}>
								{t("ui.chat.canonical.inline_ui.preferences.send_unavailable")}
							</p>
						) : emptyHintVisible && !formatted ? (
							<output className={cn("text-meta text-ink-muted")}>
								{t("ui.chat.canonical.inline_ui.preferences.empty_hint")}
							</output>
						) : null}
					</div>
				</div>
			)}
		</section>
	);
}
