import { Button } from "@shared/components/ui";
import { formatDuration, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { countTranscriptWords } from "@shared/lib/long-dictation";
import { ChevronDown, ChevronUp, FileText } from "lucide-react";

export type LongTranscriptCardProps = {
	/** Full draft text currently held in the composer. */
	text: string;
	/** Whether the long transcript view is currently collapsed. */
	collapsed: boolean;
	/** Toggle between compact collapsed review and expanded editor height. */
	onToggle: () => void;
	/** Optional ID of the controlled composer textarea for `aria-controls`. */
	controlsId?: string;
	/** Optional cumulative silence skipped during the take (displayed at >= 5 s). */
	silenceSkippedSecs?: number;
};

/**
 * Compact in-flow collapsible header bar rendered above the composer field
 * when a dictated draft exceeds `LONG_TRANSCRIPT_COLLAPSE_CHARS` (2,000 chars).
 *
 * Uses a clean tonal `bg-sunken` surface over `.composer-dock-editor`'s
 * `bg-elevated` ground with no redundant collapsed preview snippet (the mounted
 * `max-h-14` textarea directly below already displays the opening lines while
 * keeping keyboard shortcuts, focus, and editing seamless in both states).
 */
export function LongTranscriptCard({
	text,
	collapsed,
	onToggle,
	controlsId,
	silenceSkippedSecs = 0,
}: LongTranscriptCardProps): JSX.Element {
	const locale = useI18nLocale();

	const words = countTranscriptWords(text, locale);
	const chars = text.length;

	return (
		<div
			data-long-transcript-card=""
			data-long-transcript-collapsed={collapsed ? "true" : "false"}
			className="mb-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-sunken px-2.5 py-1"
		>
			<div className="flex min-w-0 flex-1 items-center gap-2">
				<FileText
					aria-hidden="true"
					className="size-3.5 shrink-0 text-accent"
				/>
				<span className="min-w-0 truncate font-medium text-body-sm text-ink">
					{t("ui.chat.composer.long_transcript.title")}
				</span>
				<span
					data-long-transcript-stats=""
					className="max-w-full shrink-0 truncate whitespace-nowrap text-meta-sm text-ink-muted"
				>
					{t("ui.chat.composer.long_transcript.stats", { words, chars })}
				</span>
				{silenceSkippedSecs >= 5 && (
					<span
						data-long-transcript-silence=""
						className="hidden shrink-0 whitespace-nowrap text-meta-sm text-ink-dim @min-[540px]/composer-dock:inline"
					>
						{t("ui.chat.composer_media.silence_skipped", {
							duration: formatDuration(silenceSkippedSecs),
						})}
					</span>
				)}
			</div>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				data-long-transcript-toggle=""
				aria-expanded={!collapsed}
				aria-controls={controlsId}
				className="ms-auto shrink-0 text-ink-muted hover:text-ink"
				onClick={onToggle}
			>
				{collapsed ? (
					<>
						<span>{t("ui.chat.composer.long_transcript.expand")}</span>
						<ChevronDown aria-hidden="true" />
					</>
				) : (
					<>
						<span>{t("ui.chat.composer.long_transcript.collapse")}</span>
						<ChevronUp aria-hidden="true" />
					</>
				)}
			</Button>
		</div>
	);
}

LongTranscriptCard.displayName = "LongTranscriptCard";
