import type { CSSProperties, FC } from "react";

type WaveformBarStyle = CSSProperties & Record<"--lo-waveform-rest", string>;

// Negative phase delays on the 1.2s cycle start every bar immediately mid-wave
// (no mount snap-down and a staggered crest under data-ambient-motion="rest");
// `--lo-waveform-rest` preserves the staggered silhouette under reduced motion.
const WAVEFORM_BARS: ReadonlyArray<{ delay: string; rest: string }> = [
	{ delay: "0s", rest: "0.3" },
	{ delay: "-1s", rest: "0.65" },
	{ delay: "-0.8s", rest: "1" },
	{ delay: "-0.6s", rest: "0.75" },
	{ delay: "-0.4s", rest: "0.4" },
];

/**
 * The five-bar "processing" waveform shown in the composer while a voice
 * note is transcribed. Bars are plain divs tinted with the accent role and
 * animated via compositor-only `scaleY` keyframes (`lo-waveform-bar`).
 */
export const WaveformAnimation: FC = () => {
	return (
		<div className="flex h-6 items-center gap-0.5" aria-hidden="true">
			{WAVEFORM_BARS.map((bar) => {
				const style: WaveformBarStyle = {
					animationDelay: bar.delay,
					"--lo-waveform-rest": bar.rest,
				};
				return (
					<span
						key={bar.delay}
						className="lo-waveform-bar h-4 w-[3px] origin-center rounded-[1px] bg-accent"
						style={style}
					/>
				);
			})}
		</div>
	);
};

WaveformAnimation.displayName = "WaveformAnimation";
