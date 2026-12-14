/**
 * Inline interactive `preferences` generative UI card.
 *
 * Lets Aida (or any agent) collect structured user preferences — text inputs,
 * single-choice pills, and multi-choice pills — inline in chat and send the
 * user's selections back as a natural reply so Aida can store them in global
 * memory and tailor the workspace.
 */

import { Button } from "@shared/components/ui/button";
import { Input } from "@shared/components/ui/input";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Check, Pencil } from "lucide-react";
import { type FormEvent, useCallback, useId, useMemo, useState } from "react";
import { useInlineUiContext } from "./inline-ui-context";
import {
	type InlinePreferenceField,
	type InlinePreferences,
	formatPreferencesResponse,
} from "./inline-ui-parts";

type PreferenceValues = Record<string, string | string[]>;

const BULLET_PREFIX_RE = /^-\s*/;

function initialValuesFor(
	fields: readonly InlinePreferenceField[],
): PreferenceValues {
	const initial: PreferenceValues = {};
	for (const field of fields) {
		if (field.kind === "multi") {
			initial[field.id] = field.default ? [...field.default] : [];
		} else {
			initial[field.id] = field.default ?? "";
		}
	}
	return initial;
}

export function InlinePreferencesCard({ value }: { value: InlinePreferences }) {
	useI18nLocale();
	const titleId = useId();
	const { onSendPrompt } = useInlineUiContext();
	const [values, setValues] = useState<PreferenceValues>(() =>
		initialValuesFor(value.fields),
	);
	const [submitting, setSubmitting] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const [submittedSummary, setSubmittedSummary] = useState<string[]>([]);
	const [emptyHintVisible, setEmptyHintVisible] = useState(false);

	const hasAnyAnswer = useMemo(
		() => formatPreferencesResponse(value, values) !== null,
		[value, values],
	);

	const setTextOrSingle = useCallback((fieldId: string, nextValue: string) => {
		setEmptyHintVisible(false);
		setValues((prev) => ({ ...prev, [fieldId]: nextValue }));
	}, []);

	const toggleMulti = useCallback((fieldId: string, option: string) => {
		setEmptyHintVisible(false);
		setValues((prev) => {
			const current = Array.isArray(prev[fieldId]) ? prev[fieldId] : [];
			const next = current.includes(option)
				? current.filter((entry) => entry !== option)
				: [...current, option];
			return { ...prev, [fieldId]: next };
		});
	}, []);

	const handleSubmit = useCallback(
		async (event: FormEvent) => {
			event.preventDefault();
			if (!onSendPrompt || submitting) return;
			const formatted = formatPreferencesResponse(value, values);
			if (!formatted) {
				setEmptyHintVisible(true);
				return;
			}
			setSubmitting(true);
			try {
				await onSendPrompt(formatted);
				const summaryLines = formatted
					.split("\n")
					.slice(1)
					.map((line) => line.replace(BULLET_PREFIX_RE, ""));
				setSubmittedSummary(summaryLines);
				setSubmitted(true);
			} finally {
				setSubmitting(false);
			}
		},
		[onSendPrompt, submitting, value, values],
	);

	return (
		<section
			aria-labelledby={titleId}
			data-lo-inline-ui="preferences"
			data-inline-preferences-state={submitted ? "sent" : "editing"}
			className={cn(
				"my-1 min-w-0 rounded-xl border border-hairline bg-surface/60 p-4 text-start",
			)}
		>
			<div className={cn("mb-3 flex items-start justify-between gap-3")}>
				<div className={cn("flex min-w-0 flex-col gap-1")}>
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
				{submitted ? (
					<span
						className={cn(
							"inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/30 bg-accent/10 px-2.5 py-0.5 text-meta font-medium text-accent",
						)}
					>
						<Check aria-hidden="true" className={cn("size-3")} />
						{t("ui.chat.canonical.inline_ui.preferences.sent")}
					</span>
				) : null}
			</div>

			{submitted ? (
				<div className={cn("flex flex-col gap-3")}>
					{submittedSummary.length > 0 ? (
						<ul className={cn("flex flex-col gap-1 text-meta text-ink-muted")}>
							{submittedSummary.map((line, index) => (
								<li key={`${index}-${line}`} className={cn("wrap-anywhere")}>
									{line}
								</li>
							))}
						</ul>
					) : null}
					<div>
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => setSubmitted(false)}
							data-inline-preferences-edit=""
						>
							<Pencil aria-hidden="true" className={cn("me-1.5 size-3.5")} />
							{t("ui.chat.canonical.inline_ui.preferences.edit")}
						</Button>
					</div>
				</div>
			) : (
				<form
					onSubmit={(e) => void handleSubmit(e)}
					className={cn("flex flex-col gap-4")}
				>
					{value.fields.map((field) => {
						const fieldId = `${titleId}-${field.id}`;
						if (field.kind === "text") {
							const current =
								typeof values[field.id] === "string" ? values[field.id] : "";
							return (
								<div key={field.id} className={cn("flex flex-col gap-1.5")}>
									<label
										htmlFor={fieldId}
										className={cn("text-meta font-medium text-ink")}
									>
										{field.label}
									</label>
									<Input
										id={fieldId}
										type="text"
										value={current}
										disabled={submitting || !onSendPrompt}
										placeholder={
											field.placeholder ??
											t(
												"ui.chat.canonical.inline_ui.preferences.text_placeholder",
											)
										}
										onChange={(event) =>
											setTextOrSingle(field.id, event.target.value)
										}
									/>
								</div>
							);
						}

						if (field.kind === "single") {
							const selected =
								typeof values[field.id] === "string" ? values[field.id] : "";
							return (
								<fieldset
									key={field.id}
									className={cn("flex flex-col gap-2 border-0 p-0")}
								>
									<legend
										className={cn("mb-1.5 text-meta font-medium text-ink")}
									>
										{field.label}
									</legend>
									<div
										role="radiogroup"
										aria-label={field.label}
										className={cn("flex flex-wrap gap-1.5")}
									>
										{field.options.map((option) => {
											const isSelected = selected === option;
											return (
												<label
													key={option}
													className={cn(
														"inline-flex cursor-pointer items-center rounded-full border px-3 py-1 text-meta font-medium transition-colors",
														"has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent has-[:focus-visible]:outline-offset-2",
														isSelected
															? "border-accent bg-accent/15 text-ink"
															: "border-control bg-canvas/60 text-ink-muted hover:border-ink-dim hover:text-ink",
														(submitting || !onSendPrompt) &&
															"cursor-default opacity-60",
													)}
												>
													<input
														type="radio"
														name={fieldId}
														value={option}
														checked={isSelected}
														disabled={submitting || !onSendPrompt}
														onChange={() => setTextOrSingle(field.id, option)}
														className={cn("sr-only")}
													/>
													{option}
												</label>
											);
										})}
									</div>
								</fieldset>
							);
						}

						const selectedList = Array.isArray(values[field.id])
							? values[field.id]
							: [];
						return (
							<fieldset
								key={field.id}
								className={cn("flex flex-col gap-2 border-0 p-0")}
							>
								<legend className={cn("mb-1.5 text-meta font-medium text-ink")}>
									{field.label}
								</legend>
								<div className={cn("flex flex-wrap gap-1.5")}>
									{field.options.map((option) => {
										const isPressed = selectedList.includes(option);
										return (
											<button
												key={option}
												type="button"
												aria-pressed={isPressed}
												disabled={submitting || !onSendPrompt}
												onClick={() => toggleMulti(field.id, option)}
												className={cn(
													"inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-meta font-medium transition-colors",
													"focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2",
													isPressed
														? "border-accent bg-accent/15 text-ink"
														: "border-control bg-canvas/60 text-ink-muted hover:border-ink-dim hover:text-ink",
													(submitting || !onSendPrompt) &&
														"cursor-default opacity-60",
												)}
											>
												{isPressed ? (
													<Check
														aria-hidden="true"
														className={cn("size-3 text-accent")}
													/>
												) : null}
												{option}
											</button>
										);
									})}
								</div>
							</fieldset>
						);
					})}

					<div className={cn("flex flex-wrap items-center gap-3 pt-1")}>
						<Button
							type="submit"
							size="sm"
							variant="primary"
							disabled={submitting || !onSendPrompt || !hasAnyAnswer}
							data-inline-preferences-submit=""
						>
							{submitting
								? t("ui.chat.canonical.inline_ui.preferences.sending")
								: (value.submitLabel ??
									t("ui.chat.canonical.inline_ui.preferences.submit"))}
						</Button>
						{!onSendPrompt ? (
							<p className={cn("text-meta text-ink-muted")}>
								{t("ui.chat.canonical.inline_ui.preferences.send_unavailable")}
							</p>
						) : emptyHintVisible ? (
							<output className={cn("text-meta text-ink-muted")}>
								{t("ui.chat.canonical.inline_ui.preferences.empty_hint")}
							</output>
						) : null}
					</div>
				</form>
			)}
		</section>
	);
}
