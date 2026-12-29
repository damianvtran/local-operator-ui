import type { FC } from "react";

/**
 * The five-bar "processing" waveform shown in the composer while a voice
 * note is transcribed. Bars are plain divs tinted with the accent role and
 * animated via compositor-only `scaleY` keyframes (`lo-waveform-bar`).
 */
export const WaveformAnimation: FC = () => {
	return (
		<div className="flex h-6 items-center gap-0.5" aria-hidden="true">
			<span className="lo-waveform-bar h-4 w-[3px] origin-center rounded-[1px] bg-accent" />
			<span
				className="lo-waveform-bar h-4 w-[3px] origin-center rounded-[1px] bg-accent"
				style={{ animationDelay: "0.2s" }}
			/>
			<span
				className="lo-waveform-bar h-4 w-[3px] origin-center rounded-[1px] bg-accent"
				style={{ animationDelay: "0.4s" }}
			/>
			<span
				className="lo-waveform-bar h-4 w-[3px] origin-center rounded-[1px] bg-accent"
				style={{ animationDelay: "0.6s" }}
			/>
			<span
				className="lo-waveform-bar h-4 w-[3px] origin-center rounded-[1px] bg-accent"
				style={{ animationDelay: "0.8s" }}
			/>
		</div>
	);
};

WaveformAnimation.displayName = "WaveformAnimation";
