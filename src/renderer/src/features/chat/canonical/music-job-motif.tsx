import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";

// One phrase across the whole seat, not measured audio or a completion estimate.
// A slow envelope and two offset harmonics keep the shoulders irregular without
// randomising the silhouette on every live update. The tips taper to dots.
const bars = Array.from({ length: 60 }, (_, index) => {
	const phase = index / 59;
	const envelope = Math.sin(Math.PI * phase) ** 1.35;
	const amplitude =
		0.65 + 0.23 * Math.sin(index * 0.57) + 0.12 * Math.sin(index * 1.43);
	return {
		x: index * 4 + 0.75,
		height: 3 + Math.round(38 * envelope * amplitude),
		// Start mid-cycle, with the crest already travelling. Neighbouring bars
		// stay one step apart even across the loop; no JS clock or frame updates.
		delay: `${(index - 90) * 45}ms`,
	};
});

/** Shared detached-job identity in chat, Jobs and the run overview. */
export const MusicJobMotif = ({
	active,
	settled = false,
	completed,
	total,
	attribution,
}: {
	active: boolean;
	/**
	 * The job has finished (D1, design r17): the motif stays painted, static
	 * and dimmed, in the same 240x44 box. Removing it would shrink the in-chat
	 * card as the job settles; leaving it at full ink read as still working.
	 * Absent on the Jobs row, whose settled rows keep their own treatment.
	 */
	settled?: boolean;
	completed?: number;
	total?: number;
	attribution?: string;
}) => (
	<div
		data-music-processing=""
		className={cn("flex min-w-0 flex-col gap-1 py-1")}
	>
		{!settled && typeof total === "number" && total > 1 && (
			<span className={cn("text-ink-muted text-body-sm")}>
				{t("ui.music.progress", {
					completed: (completed ?? 0).toLocaleString(),
					total: total.toLocaleString(),
				})}
			</span>
		)}
		<svg
			data-music-motif=""
			data-active={active && !settled ? "" : undefined}
			width="240"
			height="44"
			viewBox="0 0 240 44"
			aria-hidden="true"
			className={cn("max-w-full text-ink-muted", settled && "opacity-40")}
		>
			{bars.map(({ x, height, delay }) => (
				<rect
					key={x}
					x={x}
					y={(44 - height) / 2}
					width="2.5"
					height={height}
					rx="1.25"
					fill="currentColor"
					style={active && !settled ? { animationDelay: delay } : undefined}
				/>
			))}
		</svg>
		{attribution && (
			<p className={cn("text-body-sm text-ink")}>{attribution}</p>
		)}
	</div>
);
