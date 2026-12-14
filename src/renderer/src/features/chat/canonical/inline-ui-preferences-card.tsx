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
import { type FormEvent, useCallback, useId, useRef, useState } from "react";
import { useInlineUiContext } from "./inline-ui-context";
import {
	type InlinePreferenceField,
	type InlinePreferences,
	formatPreferencesResponse,
} from "./inline-ui-parts";

type PreferenceValues = Record<string, string | string[]>;

const BULLET_PREFIX_RE = /^-\s*/;

function createEmptyValues(): PreferenceValues {
	return Object.create(null) as PreferenceValues;
}

function setOwnPreferenceValue(
	prev: PreferenceValues,
	fieldId: string,
	nextValue: string | string[],
): PreferenceValues {
	const next = Object.assign(createEmptyValues(), prev);
	Object.defineProperty(next, fieldId, {
		value: nextValue,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	return next;
}

function initialValuesFor(
	fields: readonly InlinePreferenceField[],
): PreferenceValues {
	const initial = createEmptyValues();
	for (const field of fields) {
		const fieldValue =
			field.kind === "multi"
				? field.default
					? [...field.default]
					: []
				: (field.default ?? "");
		Object.defineProperty(initial, field.id, {
			value: fieldValue,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
	return initial;
}

export function InlinePreferencesCard({ value }: { value: InlinePreferences }) {
	useI18nLocale();
	const titleId = useId();
	const formRef = useRef<HTMLFormElement | null>(null);
	const { onSendPrompt } = useInlineUiContext();
	const [values, setValues] = useState<PreferenceValues>(() =>
		initialValuesFor(value.fields),
	);
	const [submitting, setSubmitting] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const [submittedSummary, setSubmittedSummary] = useState<string[]>([]);
	const [emptyHintVisible, setEmptyHintVisible] = useState(false);
	const [sendError, setSendError] = useState<string | null>(null);

	const setTextOrSingle = useCallback((fieldId: string, nextValue: string) => {
		setEmptyHintVisible(false);
		setSendError(null);
		setValues((prev) => setOwnPreferenceValue(prev, fieldId, nextValue));
	}, []);

	const toggleMulti = useCallback((fieldId: string, option: string) => {
		setEmptyHintVisible(false);
		setSendError(null);
		setValues((prev) => {
			const existing = Object.prototype.hasOwnProperty.call(prev, fieldId)
				? prev[fieldId]
				: undefined;
			const current = Array.isArray(existing) ? existing : [];
			const next = current.includes(option)
				? current.filter((entry) => entry !== option)
				: [...current, option];
			return setOwnPreferenceValue(prev, fieldId, next);
		});
	}, []);

	const handleSubmit = useCallback(
		async (event: FormEvent) => {
			event.preventDefault();
			if (!onSendPrompt || submitting) return;
			const formatted = formatPreferencesResponse(value, values);
			if (!formatted) {
				setEmptyHintVisible(true);
				const firstControl = formRef.current?.querySelector<HTMLElement>(
					"input:not(:disabled), button[aria-pressed]:not(:disabled)",
				);
				firstControl?.focus();
				return;
			}
			setSubmitting(true);
			setSendError(null);
			try {
				const outcome = await onSendPrompt(formatted);
				if (outcome === false) {
					setSendError(t("ui.chat.canonical.send_failure.generic"));
					return;
				}
				const summaryLines = formatted
					.split("\n")
					.slice(1)
					.map((line) => line.replace(BULLET_PREFIX_RE, ""));
				setSubmittedSummary(summaryLines);
				setSubmitted(true);
			} catch {
				setSendError(t("ui.chat.canonical.send_failure.generic"));
			} finally {
				setSubmitting(false);
			}
		},
		[onSendPrompt, submitting, value, values],
	);

	const controlsDisabled = submitting || !onSendPrompt;

	return (
		<section
			aria-labelledby={titleId}
			data-lo-inline-ui="preferences"
			data-inline-preferences-state={submitted ? "sent" : "editing"}
			data-glass-panel="subtle"
			className={cn(
				"my-1 min-w-0 rounded-xl border border-hairline bg-surface p-4 text-start",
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
							"inline-flex shrink-0 items-center gap-1 rounded-full border border-accent bg-accent-wash px-2.5 py-0.5 text-meta font-medium text-accent",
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
							<Pencil aria-hidden="true" className={cn("size-3.5")} />
							{t("ui.chat.canonical.inline_ui.preferences.edit")}
						</Button>
					</div>
				</div>
			) : (
				<form
					ref={formRef}
					onSubmit={(e) => void handleSubmit(e)}
					className={cn("flex flex-col gap-4")}
				>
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
										disabled={controlsDisabled}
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
							const selected = typeof rawValue === "string" ? rawValue : "";
							return (
								<fieldset key={field.id} className={cn("min-w-0 border-0 p-0")}>
									<legend
										className={cn("mb-2 block text-meta font-medium text-ink")}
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
														"inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-meta font-medium transition-colors",
														"has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent has-[:focus-visible]:outline-offset-2",
														controlsDisabled
															? "cursor-default border-hairline bg-sunken text-ink-disabled"
															: isSelected
																? "cursor-pointer border-accent bg-accent-wash text-accent"
																: "cursor-pointer border-control bg-canvas text-ink-muted hover:border-ink-dim hover:text-ink",
													)}
												>
													<input
														type="radio"
														name={fieldId}
														value={option}
														checked={isSelected}
														disabled={controlsDisabled}
														onChange={() => setTextOrSingle(field.id, option)}
														className={cn("sr-only")}
													/>
													{isSelected ? (
														<Check
															aria-hidden="true"
															className={cn("size-3")}
														/>
													) : null}
													{option}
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
												disabled={controlsDisabled}
												onClick={() => toggleMulti(field.id, option)}
												className={cn(
													"inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-meta font-medium transition-colors",
													"focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2",
													controlsDisabled
														? "cursor-default border-hairline bg-sunken text-ink-disabled"
														: isPressed
															? "cursor-pointer border-accent bg-accent-wash text-accent"
															: "cursor-pointer border-control bg-canvas text-ink-muted hover:border-ink-dim hover:text-ink",
												)}
											>
												{isPressed ? (
													<Check aria-hidden="true" className={cn("size-3")} />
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
							disabled={controlsDisabled}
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
						) : sendError ? (
							<p role="alert" className={cn("text-meta text-danger")}>
								{sendError}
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
