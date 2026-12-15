import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	DEFAULT_FONT_FAMILY,
	FONT_FAMILIES,
	type FontFamilyId,
	type FontFamilyOption,
	sanitizeFontFamily,
} from "@shared/themes/font-family";
import { Check } from "lucide-react";
import {
	type FC,
	type KeyboardEvent,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import {
	captureScrollAnchor,
	scheduleScrollAnchorRestore,
} from "./scroll-anchor";

const FONT_SPECIMEN_GLYPHS = "Aa"; // i18n: ignore typographic glyph specimen
// Space-separated font names and classification keywords for Settings Search
// (`data-search-terms`). Derived from `FONT_FAMILIES` so bundled typefaces
// match as whole-word `synonym` hits instead of concatenated card-text substrings.
const FONT_FAMILY_SEARCH_TERMS = [
	...FONT_FAMILIES.map((option) => option.label).filter(
		(label): label is string => Boolean(label),
	),
	"serif",
	"sans-serif",
].join(" ");

function optionDisplayLabel(option: FontFamilyOption): string {
	return option.label ?? t("ui.settings.appearance.font_family.system_label");
}

function isRtlElement(element: HTMLElement): boolean {
	if (typeof getComputedStyle === "function") {
		if (getComputedStyle(element).direction === "rtl") return true;
	}
	const dirHost = element.closest?.("[dir]");
	return dirHost?.getAttribute("dir")?.toLowerCase() === "rtl";
}

export type FontFamilySettingProps = {
	/** Persisted UI/reading font family id (`"system"` default). */
	value: FontFamilyId;
	/** Called immediately when the user selects or resets a font option. */
	onChange: (fontFamily: FontFamilyId) => void;
	/** Settings search stable row id, when this control is a searchable row. */
	searchRow?: string;
};

/**
 * Global UI and reading font-family picker for Settings > Appearance.
 *
 * Implements a WAI-ARIA radiogroup with roving tabindex, RTL-aware arrow-key
 * navigation, per-card live typeface specimens (`Aa` + font name rendered in
 * each option's own stack), scroll-anchoring across metric shifts, and a
 * polite screen-reader announcement on user selection or reset.
 */
export const FontFamilySetting: FC<FontFamilySettingProps> = ({
	value,
	onChange,
	searchRow,
}) => {
	useI18nLocale();
	const selected = sanitizeFontFamily(value);
	const isDefault = selected === DEFAULT_FONT_FAMILY;

	const labelId = useId();
	const descriptionId = useId();
	const groupRef = useRef<HTMLDivElement | null>(null);
	const buttonRefs = useRef(new Map<FontFamilyId, HTMLButtonElement | null>());
	const anchorGenerationRef = useRef(0);
	const cancelAnchorRef = useRef<(() => void) | null>(null);
	const [announcement, setAnnouncement] = useState("");

	useEffect(
		() => () => {
			anchorGenerationRef.current += 1;
			cancelAnchorRef.current?.();
			cancelAnchorRef.current = null;
		},
		[],
	);

	const selectFont = (
		nextId: FontFamilyId,
		anchorTarget: HTMLElement | null,
		options?: { focusTarget?: boolean },
	) => {
		const safe = sanitizeFontFamily(nextId);
		const targetOption = FONT_FAMILIES.find((item) => item.id === safe);
		const snapshot = captureScrollAnchor(anchorTarget ?? groupRef.current);
		const generation = ++anchorGenerationRef.current;
		cancelAnchorRef.current?.();
		cancelAnchorRef.current = null;

		if (options?.focusTarget) {
			buttonRefs.current.get(safe)?.focus({ preventScroll: true });
		}

		if (safe !== selected) {
			onChange(safe);
			if (targetOption) {
				setAnnouncement(
					t("ui.settings.appearance.font_family.announced", {
						font: optionDisplayLabel(targetOption),
					}),
				);
			}
			// Compensate immediately when `onChange` mutates synchronously, after
			// React's microtask commit for `ThemeProvider`, and again once any cold
			// bundled `.woff2` finishes decoding (`document.fonts.ready`).
			cancelAnchorRef.current = scheduleScrollAnchorRestore(snapshot, {
				isStale: () => anchorGenerationRef.current !== generation,
			});
		}
	};

	const handleReset = () => {
		const systemButton = buttonRefs.current.get(DEFAULT_FONT_FAMILY) ?? null;
		// Move keyboard focus back to the System radio option before Reset unmounts.
		selectFont(DEFAULT_FONT_FAMILY, systemButton ?? groupRef.current, {
			focusTarget: true,
		});
	};

	const handleRadioKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const count = FONT_FAMILIES.length;
		const currentIndex = Math.max(
			0,
			FONT_FAMILIES.findIndex((item) => item.id === selected),
		);
		let targetIndex: number | null = null;
		if (event.key === "Home") {
			targetIndex = 0;
		} else if (event.key === "End") {
			targetIndex = count - 1;
		} else if (
			event.key === "ArrowRight" ||
			event.key === "ArrowLeft" ||
			event.key === "ArrowDown" ||
			event.key === "ArrowUp"
		) {
			const rtl = isRtlElement(event.currentTarget);
			const forward =
				event.key === "ArrowDown" ||
				(event.key === "ArrowRight" && !rtl) ||
				(event.key === "ArrowLeft" && rtl);
			targetIndex = (currentIndex + (forward ? 1 : -1) + count) % count;
		}
		if (targetIndex === null) return;
		event.preventDefault();
		const target = FONT_FAMILIES[targetIndex];
		const targetButton = buttonRefs.current.get(target.id) ?? null;
		selectFont(target.id, targetButton, { focusTarget: true });
	};

	return (
		<div
			data-search-row={searchRow}
			data-search-terms={searchRow ? FONT_FAMILY_SEARCH_TERMS : undefined}
			data-font-family-setting=""
			className="flex flex-col"
		>
			<div className="flex min-h-6 items-center justify-between gap-3">
				<span
					id={labelId}
					data-search-label=""
					className={cn("text-body", "text-ink")}
				>
					{t("ui.settings.appearance.font_family.label")}
				</span>
				<div className="flex shrink-0 items-center gap-3">
					{!isDefault && (
						<Button
							variant="link"
							data-font-family-reset=""
							onClick={handleReset}
							className="min-h-6 text-meta"
						>
							{t("ui.settings.appearance.font_family.reset")}
						</Button>
					)}
				</div>
			</div>
			<p
				id={descriptionId}
				className={cn("mt-0.5 max-w-2xl text-body-sm", "text-ink-muted")}
			>
				{t("ui.settings.appearance.font_family.description")}
			</p>
			<div className="@container mt-2">
				<div
					ref={groupRef}
					role="radiogroup"
					aria-labelledby={labelId}
					aria-describedby={descriptionId}
					onKeyDown={handleRadioKeyDown}
					className="grid auto-rows-fr grid-cols-1 gap-2 @[400px]:grid-cols-2 @[640px]:grid-cols-3"
				>
					{FONT_FAMILIES.map((option) => {
						const isSelected = option.id === selected;
						const displayLabel = optionDisplayLabel(option);
						return (
							<button
								key={option.id}
								ref={(node) => {
									buttonRefs.current.set(option.id, node);
								}}
								type="button"
								// biome-ignore lint/a11y/useSemanticElements: each option renders a live typeface specimen and descriptor; `<input type="radio">` cannot contain rich specimen markup, and WAI-ARIA radiogroup keyboard semantics are implemented above.
								role="radio"
								aria-checked={isSelected}
								tabIndex={isSelected ? 0 : -1}
								data-font-option={option.id}
								data-search-control={searchRow && isSelected ? "" : undefined}
								onClick={(event) => selectFont(option.id, event.currentTarget)}
								className={cn(
									"relative flex min-h-14 min-w-0 items-center gap-3 rounded-md p-2 text-start transition-colors duration-fast ease-out-quart",
									isSelected
										? "bg-[color-mix(in_srgb,var(--color-accent)_8%,var(--color-accent-wash))]"
										: "hover:bg-surface",
								)}
							>
								<span
									aria-hidden="true"
									dir="ltr"
									className={cn(
										"flex min-h-10 min-w-10 shrink-0 items-center justify-center rounded-sm border px-1.5 transition-colors duration-fast ease-out-quart",
										isSelected
											? "border-accent bg-canvas"
											: "border-hairline bg-surface",
									)}
								>
									<span
										className={cn(
											"font-normal text-heading leading-none",
											"text-ink",
										)}
										style={{ fontFamily: option.stack }}
									>
										{
											FONT_SPECIMEN_GLYPHS /* i18n: ignore typographic glyph specimen */
										}
									</span>
								</span>
								<span className="flex min-w-0 flex-1 flex-col gap-0.5">
									<span
										className={cn(
											"break-words text-body-sm leading-snug",
											"text-ink",
										)}
										style={{ fontFamily: option.stack }}
									>
										{displayLabel}
									</span>
									<span
										className={cn(
											"text-meta leading-snug",
											isSelected ? "text-ink-muted" : "text-ink-dim",
										)}
									>
										{t(option.descriptionKey)}
									</span>
								</span>
								<span className="mt-0.5 flex size-4 shrink-0 items-center justify-center self-start">
									{isSelected && (
										<Check
											size={14}
											className="text-accent"
											aria-hidden="true"
										/>
									)}
								</span>
							</button>
						);
					})}
				</div>
			</div>
			<output aria-live="polite" aria-atomic="true" className="sr-only">
				{announcement}
			</output>
		</div>
	);
};
