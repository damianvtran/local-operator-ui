/**
 * SPEED AND VOLUME, ONE TAP FROM THE VOICE STRIP.
 *
 * A small popover beside the button that silences the voice, so the two things
 * a listener wants to change while the assistant is talking (too fast, too
 * quiet) are changed there instead of in Settings.
 *
 *   - SPEED is the daemon's `speech.voice.pace` (the same saved setting as
 *     Settings > Speech > Pace). A change is written at once, is the default
 *     everywhere, and is heard from the NEXT sentence: the server reads the
 *     setting per request, and the control says so rather than imply it is live.
 *   - VOLUME is this app's own level for the voice, kept on this computer. It
 *     is instant, and it sits under Mute: silencing keeps the level it will
 *     return to.
 *
 * Voice choice is not here on purpose: the daemon offers gender and tone, not
 * named voices, so "More voice settings" goes to where those live.
 *
 * Without a query client (a story, a bare test) or a backend that has no pace
 * row, the speed half is absent and the volume half still works.
 */

import { useVoicePace } from "@features/settings/use-voice-pace";
import { Button } from "@shared/components/ui/button";
import {
	Popover,
	PopoverClose,
	PopoverContent,
	PopoverTrigger,
} from "@shared/components/ui/popover";
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { formatClauses, formatNumber, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { SlidersHorizontal, VolumeX } from "lucide-react";
import { type CSSProperties, type FC, useId, useRef } from "react";
import { openSpeechSettings } from "./qwen-voice-controller";
import {
	DEFAULT_PACE,
	DEFAULT_VOLUME,
	VOICE_PACES,
	VOLUME_PAGE_STEP,
	VOLUME_STEP,
	isOfferedPace,
	paceRangeFor,
} from "./voice-controls-model";
import { useVoiceOutputStore } from "./voice-output-store";

/** `1.25` as the locale writes it, with the multiplication sign. */
function speedWord(value: number): string {
	return t("ui.chat.voice.controls_speed_value", {
		value: formatNumber(value, { maximumFractionDigits: 2 }),
	});
}

type SpeedProps = {
	pace: number | null;
	provider: string | null;
	onPace: (pace: number) => void;
};

/**
 * The speed choices: native radios in one named group, drawn as pills. The
 * browser owns what a radio group already does (one tab stop, arrows move AND
 * select, the selected one is announced), so none of it is rebuilt here.
 */
const SpeedChoices: FC<SpeedProps> = ({ pace, provider, onPace }) => {
	const labelId = useId();
	const hintId = useId();
	const group = useId();
	const range = paceRangeFor(provider);

	return (
		<div className="flex flex-col gap-1.5" data-voice-speed="">
			<span id={labelId} className="text-meta font-medium text-ink">
				{t("ui.chat.voice.controls_speed")}
			</span>
			<div
				role="radiogroup"
				aria-labelledby={labelId}
				aria-describedby={hintId}
				className="grid grid-cols-7 gap-1"
			>
				{VOICE_PACES.map((value) => {
					const selected = isOfferedPace(pace) && Math.abs(pace - value) < 1e-9;
					return (
						<label key={value} className="relative">
							<input
								type="radio"
								name={group}
								value={value}
								checked={selected}
								data-voice-pace={value}
								onChange={() => onPace(value)}
								className="peer sr-only"
							/>
							<span
								className={cn(
									"inline-flex h-7 w-full cursor-pointer items-center justify-center rounded-sm px-1 text-meta tabular-nums",
									"text-ink-muted shadow-[inset_0_0_0_1px_var(--color-hairline-strong)]",
									"hover:bg-row-hover hover:text-ink",
									"peer-checked:bg-accent-wash peer-checked:text-ink peer-checked:shadow-[inset_0_0_0_1px_var(--color-accent)]",
									"peer-focus-visible:outline-2 peer-focus-visible:outline-offset-1 peer-focus-visible:outline-accent",
								)}
							>
								{speedWord(value)}
							</span>
						</label>
					);
				})}
			</div>
			<p id={hintId} className="text-meta text-ink-dim">
				{t("ui.chat.voice.controls_speed_hint")}
				{range && (
					<>
						{" "}
						{t("ui.chat.voice.controls_speed_range", {
							min: formatNumber(range.min, { maximumFractionDigits: 2 }),
							max: formatNumber(range.max, { maximumFractionDigits: 2 }),
						})}
					</>
				)}
			</p>
		</div>
	);
};

/** The volume slider: a native range, as Settings' own sliders are. */
const VolumeSlider: FC = () => {
	const labelId = useId();
	const hintId = useId();
	const volume = useVoiceOutputStore((s) => s.volume);
	const setVolume = useVoiceOutputStore((s) => s.setVolume);
	const readout = t("ui.chat.voice.controls_volume_value", {
		percent: formatNumber(volume),
	});
	return (
		<div className="flex flex-col gap-1.5" data-voice-volume="">
			<div className="flex items-baseline justify-between gap-2">
				<span id={labelId} className="text-meta font-medium text-ink">
					{t("ui.chat.voice.controls_volume")}
				</span>
				<span
					aria-hidden="true"
					className="text-meta tabular-nums text-ink-muted"
				>
					{readout}
				</span>
			</div>
			<input
				type="range"
				min={0}
				max={100}
				step={VOLUME_STEP}
				value={volume}
				onChange={(event) => setVolume(Number(event.target.value))}
				onKeyDown={(event) => {
					// PageUp / PageDown move by the page step the caller chose, not by a
					// tenth of the range the browser would pick.
					if (event.key !== "PageUp" && event.key !== "PageDown") return;
					event.preventDefault();
					setVolume(
						volume +
							(event.key === "PageUp" ? VOLUME_PAGE_STEP : -VOLUME_PAGE_STEP),
					);
				}}
				aria-labelledby={labelId}
				aria-describedby={hintId}
				aria-valuetext={t("ui.chat.voice.controls_volume_valuetext", {
					percent: formatNumber(volume),
				})}
				style={{ "--fill": `${volume}%` } as CSSProperties}
				className={cn(
					"h-4 w-full cursor-pointer appearance-none bg-transparent bg-center bg-no-repeat",
					"bg-[length:100%_6px]",
					"bg-[linear-gradient(to_right,var(--color-accent)_0_var(--fill),var(--color-sunken)_var(--fill)_100%)]",
					"[&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-accent",
					"[&::-webkit-slider-thumb]:hover:bg-accent-hover",
				)}
			/>
			<p id={hintId} className="text-meta text-ink-dim">
				{t("ui.chat.voice.controls_volume_hint")}
			</p>
		</div>
	);
};

type PanelProps = {
	pace: ReturnType<typeof useVoicePace> | null;
	/** Icon only on the trigger (the narrow strip has no room for the speed). */
	compact?: boolean;
	/** Class for the trigger, so the strip decides its own spacing. */
	className?: string;
};

const Panel: FC<PanelProps> = ({ pace, compact = false, className }) => {
	useI18nLocale();
	const resetVolume = useVoiceOutputStore((s) => s.resetVolume);
	const volumeIsDefault = useVoiceOutputStore(
		(s) => s.volume === DEFAULT_VOLUME,
	);
	const volume = useVoiceOutputStore((s) => s.volume);
	const silent = volume <= 0;
	const showSpeed = pace?.available === true;
	const current = showSpeed ? pace.pace : null;
	const nothingToReset =
		volumeIsDefault && (!showSpeed || current === DEFAULT_PACE);
	// The trigger always names the speed it would change, so a screen reader
	// hears the value before opening; with no speed half it names the panel.
	const baseLabel = showSpeed
		? t("ui.chat.voice.controls_trigger", {
				speed: speedWord(current ?? DEFAULT_PACE),
			})
		: t("ui.chat.voice.controls_title");
	// Volume 0 is a silent voice that still says "speaking": the trigger shows a
	// muted icon and names it, joined with the locale's own clause separator.
	const triggerLabel = silent
		? formatClauses([
				baseLabel,
				t("ui.chat.voice.controls_volume_valuetext", {
					percent: formatNumber(0),
				}),
			])
		: baseLabel;

	const contentRef = useRef<HTMLDivElement>(null);

	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					// Icon-sized like Pause and Silence when it carries no speed text.
					size={showSpeed && !compact ? "sm" : "icon"}
					data-voice-controls=""
					aria-label={triggerLabel}
					title={triggerLabel}
					data-voice-silent={silent ? "" : undefined}
					className={cn(
						"shrink-0 tabular-nums",
						silent ? "text-warning" : "text-ink-muted",
						className,
					)}
				>
					{silent ? (
						<VolumeX aria-hidden="true" />
					) : (
						<SlidersHorizontal aria-hidden="true" />
					)}
					{showSpeed && current !== null && !compact && (
						<span>{speedWord(current)}</span>
					)}
				</Button>
			</PopoverTrigger>
			<PopoverContent
				ref={contentRef}
				align="end"
				// Keep the panel off the window edge on a narrow strip.
				collisionPadding={16}
				aria-label={t("ui.chat.voice.controls_title")}
				// Open on the speed in force, not on the first choice: the radios share a
				// group, so the checked one is the tab stop a keyboard user expects.
				onOpenAutoFocus={(event) => {
					const checked = contentRef.current?.querySelector<HTMLInputElement>(
						"[data-voice-speed] input[type=radio]:checked",
					);
					if (!checked) return;
					event.preventDefault();
					checked.focus();
				}}
				className="flex w-[22.5rem] max-w-[calc(100vw-2rem)] flex-col gap-4"
			>
				{showSpeed && pace && (
					<SpeedChoices
						pace={pace.pace}
						provider={pace.provider}
						onPace={(next) => void pace.setPace(next)}
					/>
				)}
				<VolumeSlider />
				<div className="flex items-center justify-between gap-2">
					<PopoverClose asChild>
						<Button
							type="button"
							variant="link"
							size="sm"
							onClick={() => openSpeechSettings()}
						>
							{t("ui.chat.voice.controls_more")}
						</Button>
					</PopoverClose>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						data-voice-controls-reset=""
						// Nothing to reset keeps the button (and the focus a press left on it).
						aria-disabled={nothingToReset || undefined}
						onClick={() => {
							if (nothingToReset) return;
							resetVolume();
							if (showSpeed && pace) void pace.resetPace();
						}}
						className="aria-disabled:cursor-default aria-disabled:text-ink-disabled"
					>
						{t("ui.chat.voice.controls_reset")}
					</Button>
				</div>
			</PopoverContent>
		</Popover>
	);
};

/** The speed half reads the daemon, which needs a query client. */
const WithPace: FC<{ compact?: boolean; className?: string }> = (props) => {
	const pace = useVoicePace();
	return <Panel pace={pace} {...props} />;
};

export const VoiceControls: FC<{ compact?: boolean; className?: string }> = (
	props,
) => {
	const client = useOptionalQueryClient();
	return client ? <WithPace {...props} /> : <Panel pace={null} {...props} />;
};
