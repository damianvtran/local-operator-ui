/** Shared activity treatment for legacy actions and wrapping transcript statements. */
import type { ActionType } from "@shared/api/local-operator/types";
import { TEXT_SURFACE_PROPS } from "@shared/components/ui/text-surface";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { ReactNode } from "react";
import { CalmReceiptDisclosure } from "./calm-receipt-disclosure";
import { getTraceLabel } from "./trace-labels";

export type TraceLineProps = {
	/** The record's action. Absent for a bare `action` execution record. */
	action?: ActionType;
	/** The record's `file_path`. */
	filePath?: string;
	/** The record's attached files, used when there is no `file_path`. */
	files?: string[];
	/** The record's message text, used only when no file object exists. */
	narration?: string;
	/** Present-tense verb while the action runs. */
	running?: boolean;
	/** Failures stay identifiable without relying on colour alone. */
	failed?: boolean;
	/** Open the disclosure initially (story and measurement surfaces). */
	defaultOpen?: boolean;
	/**
	 * Detail revealed behind the line. Its presence makes the line a
	 * disclosure trigger; absent, the line is static text.
	 */
	details?: ReactNode;
	/** Extra classes on the row. */
	className?: string;
	/** A statement already has a headline; don't infer a legacy action for it. */
	verbOverride?: string;
	/** Optional provider or watch identity beside the heading. */
	object?: string;
	/** Warnings and actionable statements stay fully visible. */
	warning?: boolean;
	wrap?: boolean;
};

export const TraceLine = ({
	action,
	filePath,
	files,
	narration,
	running = false,
	failed = false,
	defaultOpen = false,
	details,
	className,
	verbOverride,
	object,
	warning = false,
	wrap = false,
}: TraceLineProps) => {
	useI18nLocale();
	const label = getTraceLabel(action, filePath, files, narration);
	const verb = verbOverride ?? (running ? label.runningVerb : label.verb);
	const subject = verbOverride ? object : label.object;
	const message = verbOverride ? narration : label.narration;
	const tone = failed ? "text-danger" : warning ? "text-warning" : undefined;
	const title = [verb, subject, message].filter(Boolean).join(" ");
	return (
		<CalmReceiptDisclosure
			wrap={wrap || !details}
			defaultOpen={defaultOpen}
			className={className}
			title={wrap ? undefined : title}
			label={
				// Keep the full sentence selectable, including the provider/model. A drag
				// ending over this marker must not toggle a disclosure or lose the quote.
				<span
					{...TEXT_SURFACE_PROPS}
					className="select-text"
					aria-busy={running || undefined}
				>
					<span className={cn(tone && "font-medium", tone)}>
						{verb}
						{message ? ":" : null}
					</span>
					{message ? (
						<>
							{" "}
							<bdi dir="auto" className="text-ink-muted">
								{message}
							</bdi>
						</>
					) : null}
					{subject ? (
						<>
							{" "}
							<span
								className={
									wrap ? "inline-block max-w-full align-bottom" : undefined
								}
							>
								{verbOverride ? "· " : null}
								<bdi dir="auto" className="text-ink-dim">
									{subject}
								</bdi>
							</span>
						</>
					) : null}
				</span>
			}
			status={
				failed && !verbOverride ? (
					<span className="shrink-0 text-danger text-meta">
						{t("ui.chat.canonical.tool_row.outcome.failed")}
					</span>
				) : undefined
			}
		>
			{details}
		</CalmReceiptDisclosure>
	);
};
