import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	DEFAULT_FONT_SCALE,
	FONT_SCALE_STEP,
	MAX_FONT_SCALE,
	MIN_FONT_SCALE,
	applyFontScaleToDocument,
	sanitizeFontScale,
} from "@shared/themes/font-scale";
import {
	type CSSProperties,
	type FC,
	type KeyboardEvent,
	type PointerEvent,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";

const MIN_PCT = Math.round(MIN_FONT_SCALE * 100);
const MAX_PCT = Math.round(MAX_FONT_SCALE * 100);
const STEP_PCT = Math.round(FONT_SCALE_STEP * 100);
const DEFAULT_PCT = Math.round(DEFAULT_FONT_SCALE * 100);

const RANGE_COMMIT_KEYS = new Set([
	"ArrowLeft",
	"ArrowRight",
	"ArrowUp",
	"ArrowDown",
	"Home",
	"End",
	"PageUp",
	"PageDown",
]);

/**
 * Find the nearest vertically scrollable ancestor so live font-scale changes
 * can compensate `scrollTop` and pin the slider thumb under the pointer.
 */
export function findScrollableAncestor(
	element: HTMLElement | null,
): HTMLElement | null {
	let node = element?.parentElement ?? null;
	while (node) {
		if (typeof getComputedStyle === "function") {
			const overflowY = getComputedStyle(node).overflowY;
			if (
				overflowY === "auto" ||
				overflowY === "scroll" ||
				overflowY === "overlay"
			) {
				return node;
			}
		}
		node = node.parentElement;
	}
	return null;
}

export type FontSizeSettingProps = {
	/** Persisted font scale factor (`0.85..1.35`, default `1`). */
	value: number;
	/** Called once per committed change (pointer release, keyup, blur, Reset). */
	onChange: (scale: number) => void;
	/** Optional live-preview handler; defaults to `applyFontScaleToDocument`. */
	onPreview?: (scale: number) => void;
	/** Settings search stable row id, when this control is a searchable row. */
	searchRow?: string;
};

/**
 * Global font-size scale slider for Settings > Appearance.
 *
 * Previews live on `--lo-font-scale` during pointer drag or key stepping while
 * scroll-anchoring the nearest scroll container so the slider stays pinned
 * under the pointer with zero vertical jump, then commits once to persisted
 * preferences on release.
 */
export const FontSizeSetting: FC<FontSizeSettingProps> = ({
	value,
	onChange,
	onPreview,
	searchRow,
}) => {
	useI18nLocale();
	const committed = sanitizeFontScale(value);
	const [draftScale, setDraftScale] = useState<number | null>(null);
	const [seenCommitted, setSeenCommitted] = useState(committed);
	if (seenCommitted !== committed) {
		setSeenCommitted(committed);
		setDraftScale(null);
	}

	const shownScale = draftScale ?? committed;
	const shownPct = Math.round(shownScale * 100);
	const isDefault = shownPct === DEFAULT_PCT;

	const sliderId = useId();
	const descriptionId = useId();
	const sliderRef = useRef<HTMLInputElement | null>(null);
	const committedRef = useRef(committed);
	committedRef.current = committed;
	const previewRef = useRef(onPreview);
	previewRef.current = onPreview;
	const latestScaleRef = useRef(shownScale);
	latestScaleRef.current = shownScale;
	const draggingRef = useRef(false);
	const keyPendingRef = useRef(false);
	const pointerCleanupRef = useRef<(() => void) | null>(null);

	useEffect(
		() => () => {
			pointerCleanupRef.current?.();
			pointerCleanupRef.current = null;
			// Revert any live preview if the row unmounts mid-drag or mid-key-step so
			// the document root is never left stranded at an uncommitted scale.
			if (
				draggingRef.current ||
				keyPendingRef.current ||
				latestScaleRef.current !== committedRef.current
			) {
				draggingRef.current = false;
				keyPendingRef.current = false;
				(previewRef.current ?? applyFontScaleToDocument)(committedRef.current);
			}
		},
		[],
	);

	const applyAnchoredPreview = useCallback(
		(nextScale: number) => {
			const slider = sliderRef.current;
			const scroller = findScrollableAncestor(slider);
			const beforeTop = slider?.getBoundingClientRect().top ?? null;
			if (onPreview) {
				onPreview(nextScale);
			} else {
				applyFontScaleToDocument(nextScale);
			}
			// Check overflow after the preview write so anchoring also covers the
			// non-overflowing -> overflowing transition when scaling up.
			if (
				slider &&
				scroller &&
				beforeTop !== null &&
				scroller.scrollHeight > scroller.clientHeight
			) {
				const afterTop = slider.getBoundingClientRect().top;
				const delta = afterTop - beforeTop;
				if (delta !== 0) {
					scroller.scrollTop += delta;
				}
			}
		},
		[onPreview],
	);

	const commitScale = useCallback(
		(nextScale: number) => {
			const safe = sanitizeFontScale(nextScale);
			setDraftScale(null);
			latestScaleRef.current = safe;
			if (safe !== committedRef.current) {
				committedRef.current = safe;
				onChange(safe);
			} else {
				applyAnchoredPreview(committedRef.current);
			}
		},
		[applyAnchoredPreview, onChange],
	);
	const commitScaleRef = useRef(commitScale);
	commitScaleRef.current = commitScale;

	const handlePointerDown = (event: PointerEvent<HTMLInputElement>) => {
		if (event.button !== 0) return;
		pointerCleanupRef.current?.();
		draggingRef.current = true;
		const finishDrag = () => {
			window.removeEventListener("pointerup", finishDrag);
			window.removeEventListener("pointercancel", finishDrag);
			window.removeEventListener("blur", finishDrag);
			pointerCleanupRef.current = null;
			draggingRef.current = false;
			commitScaleRef.current(latestScaleRef.current);
		};
		pointerCleanupRef.current = () => {
			window.removeEventListener("pointerup", finishDrag);
			window.removeEventListener("pointercancel", finishDrag);
			window.removeEventListener("blur", finishDrag);
		};
		window.addEventListener("pointerup", finishDrag);
		window.addEventListener("pointercancel", finishDrag);
		window.addEventListener("blur", finishDrag);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (RANGE_COMMIT_KEYS.has(event.key)) {
			keyPendingRef.current = true;
		}
	};

	const handleKeyUp = (event: KeyboardEvent<HTMLInputElement>) => {
		if (RANGE_COMMIT_KEYS.has(event.key) && keyPendingRef.current) {
			keyPendingRef.current = false;
			commitScale(latestScaleRef.current);
		}
	};

	const handleBlur = () => {
		if (keyPendingRef.current) {
			keyPendingRef.current = false;
			commitScale(latestScaleRef.current);
		}
	};

	const handleReset = () => {
		pointerCleanupRef.current?.();
		pointerCleanupRef.current = null;
		draggingRef.current = false;
		keyPendingRef.current = false;
		applyAnchoredPreview(DEFAULT_FONT_SCALE);
		// Move keyboard focus back to the slider before the Reset button unmounts.
		sliderRef.current?.focus({ preventScroll: true });
		setDraftScale(null);
		latestScaleRef.current = DEFAULT_FONT_SCALE;
		if (committedRef.current !== DEFAULT_FONT_SCALE) {
			committedRef.current = DEFAULT_FONT_SCALE;
			onChange(DEFAULT_FONT_SCALE);
		}
	};

	const fillPct = ((shownPct - MIN_PCT) / (MAX_PCT - MIN_PCT)) * 100;
	const readout = isDefault
		? t("ui.settings.appearance.font_size.value_default", {
				value: String(shownPct),
			})
		: t("ui.settings.appearance.font_size.value", {
				value: String(shownPct),
			});
	const ariaValueText = isDefault
		? t("ui.settings.appearance.font_size.aria_value_default", {
				value: String(shownPct),
			})
		: t("ui.settings.appearance.font_size.aria_value", {
				value: String(shownPct),
			});

	return (
		<div
			data-search-row={searchRow}
			data-font-size-setting=""
			className="flex flex-col"
		>
			<div className="flex min-h-6 items-center justify-between gap-3">
				<label
					htmlFor={sliderId}
					data-search-label=""
					className="text-body text-ink"
				>
					{t("ui.settings.appearance.font_size.label")}
				</label>
				<div className="flex shrink-0 items-center gap-3">
					{!isDefault && (
						<Button
							variant="link"
							data-font-size-reset=""
							onClick={handleReset}
							className="min-h-6 text-meta"
						>
							{t("ui.settings.appearance.font_size.reset")}
						</Button>
					)}
					<span
						data-font-size-readout=""
						className="text-meta text-ink-dim tabular-nums"
					>
						{readout}
					</span>
				</div>
			</div>
			<p
				id={descriptionId}
				className="mt-0.5 max-w-2xl text-body-sm text-ink-muted"
			>
				{t("ui.settings.appearance.font_size.description")}
			</p>
			<div className="relative mt-2 flex items-center">
				{/* Subtle tick at 100% default (30% along thumb travel) behind the track. */}
				<span
					aria-hidden="true"
					data-font-size-default-tick=""
					className="pointer-events-none absolute start-[calc(8px+(100%-16px)*0.3)] top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-xs bg-control rtl:translate-x-1/2"
				/>
				<input
					ref={sliderRef}
					id={sliderId}
					type="range"
					min={MIN_PCT}
					max={MAX_PCT}
					step={STEP_PCT}
					value={shownPct}
					data-search-control={searchRow ? "" : undefined}
					data-font-size-slider=""
					aria-describedby={descriptionId}
					aria-valuetext={ariaValueText}
					onPointerDown={handlePointerDown}
					onKeyDown={handleKeyDown}
					onKeyUp={handleKeyUp}
					onBlur={handleBlur}
					onChange={(event) => {
						const nextScale = sanitizeFontScale(
							Number(event.target.value) / 100,
						);
						latestScaleRef.current = nextScale;
						setDraftScale(nextScale);
						applyAnchoredPreview(nextScale);
						// Assistive technology and direct programmatic changes arrive
						// without pointer/key gestures and represent complete actions.
						if (!draggingRef.current && !keyPendingRef.current) {
							commitScale(nextScale);
						}
					}}
					style={{ "--fill": `${fillPct}%` } as CSSProperties}
					className={cn(
						"relative z-[1] h-6 w-full cursor-pointer appearance-none rounded-sm bg-transparent bg-center bg-no-repeat",
						"bg-[length:100%_6px]",
						"bg-[linear-gradient(to_right,var(--color-accent)_0_var(--fill),var(--color-sunken)_var(--fill)_100%)]",
						"rtl:bg-[linear-gradient(to_left,var(--color-accent)_0_var(--fill),var(--color-sunken)_var(--fill)_100%)]",
						"[&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-accent",
						"[&::-webkit-slider-thumb]:transition-colors [&::-webkit-slider-thumb]:duration-fast [&::-webkit-slider-thumb]:ease-out-quart",
						"[&::-webkit-slider-thumb]:hover:bg-accent-hover",
					)}
				/>
			</div>
			<div
				aria-hidden="true"
				className="mt-1 flex justify-between text-meta text-ink-dim"
			>
				<span>{t("ui.settings.appearance.font_size.start")}</span>
				<span>{t("ui.settings.appearance.font_size.end")}</span>
			</div>
		</div>
	);
};
