import { ShortcutText } from "@shared/i18n/shortcut-text";
/**
 * @file settings-search.tsx
 * @description
 * The Settings page's own search: a field on the page's own left axis, under the
 * title, and a panel under it listing the settings that match — each saying WHY it matched and which
 * section it lands in.
 *
 * ## Two questions, one box
 *
 * The Backend section has its own FILTER, which narrows that list in place. This
 * search does something different: it JUMPS. Typing here never changes what any
 * section renders — it offers destinations, and Enter takes you to one. That is
 * why the two mechanisms are not merged: a filter that also reorders the page
 * would be a third thing, and a search that only filtered one section could not
 * find the profile fields or the theme picker at all.
 *
 * ## Typing must not re-render the settings tree
 *
 * The page builds the registry index on demand, memoised by payload and
 * locale. Opening also requests the page rows. Keystrokes after that change
 * only this component, not the panel tree.
 *
 * ## The panel is a listbox, even when it holds a sentence
 *
 * The combobox pattern (`aria-expanded`, `aria-controls`, `aria-activedescendant`)
 * needs one popup, and the empty and no-result states are states of that same
 * popup. They render as non-option content inside it — the shape every combobox
 * with an empty state ships — while the option ids exist only for real results,
 * so a stale `aria-activedescendant` can never point at a sentence.
 */

import { Input } from "@shared/components/ui";
import { isolateLtr, t } from "@shared/i18n";
import type { MessageKey } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Search } from "lucide-react";
import {
	forwardRef,
	useCallback,
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { BackendSettings } from "../../../../../shared/desktop-contract";
import { rendererPlatform } from "../../../mini-view/renderer-platform";
import type {
	SettingSearchEntry,
	SettingSearchField,
} from "../search/settings-search-index";
import { buildSettingsIndex } from "../search/settings-search-index";
import type { SearchJumpOutcome } from "../search/settings-search-jump";
import {
	SETTINGS_SEARCH_CAP,
	groupSettingResults,
	isBlankQuery,
	searchSettings,
} from "../search/settings-search-match";

/** Why a row is in the list, as the catalogue key that says it. */
const REASON_KEY = {
	label: "ui.settings.search.reason.label",
	synonym: "ui.settings.search.reason.synonym",
	key: "ui.settings.search.reason.key",
	choice: "ui.settings.search.reason.choice",
	section: "ui.settings.search.reason.section",
	description: "ui.settings.search.reason.description",
} as const satisfies Record<SettingSearchField, MessageKey>;

/**
 * The page's index, built once per payload identity and locale.
 *
 * `build` is a seam for `scripts/settings-search.test.mjs`: it counts the
 * builder across ten keystrokes, which is the only way to prove the memo holds
 * (`useMemo` with an unstable dependency object would rebuild silently).
 */
export function useSettingsSearchIndex(parts: {
	registry: Pick<BackendSettings, "sections" | "settings"> | undefined;
	sections: readonly { id: string; label: string }[];
	build?: typeof buildSettingsIndex;
	enabled?: boolean;
}): SettingSearchEntry[] {
	const {
		registry,
		sections,
		build = buildSettingsIndex,
		enabled = true,
	} = parts;
	// The locale is a dependency even though the payload is the backend's copy:
	// the sidebar's section labels are TRANSLATED, and a locale switch must not
	// leave the panel offering last language's section names.
	const locale = useI18nLocale();
	/*
	 * `registry` is the query payload object: react-query replaces it only when
	 * the answer changes, so this is an identity check rather than a deep one.
	 */
	/* biome-ignore lint/correctness/useExhaustiveDependencies: `locale` is a deliberate rebuild trigger — the builder resolves translated section labels through `t()`, and the parameter list cannot name the language, so the dependency list is the only place it can appear. */
	const built = useMemo(
		() => (enabled ? build({ registry, sections }) : []),
		[enabled, build, registry, sections, locale],
	);
	return built;
}

/** What the page needs to drive the field from a document-level shortcut. */
export type SettingsSearchHandle = {
	focus: () => void;
};

type SettingsSearchProps = {
	/** The page's merged index (registry + sections). */
	index: readonly SettingSearchEntry[];
	/** The page renders unopened panels only while the search is open. */
	onOpenChange?: (open: boolean) => void;
	/** Read after those panels have committed, not from the focus event. */
	readRendered?: () => SettingSearchEntry[];
	renderedRoot?: React.RefObject<HTMLElement>;
	/**
	 * Take the reader to an entry. Owned by the page, which knows each path.
	 *
	 * It may answer `"missing"` — the panel's own row exists but the page could
	 * not put the reader on it (a section with no rendered root, a registry key
	 * the payload no longer serves). The panel then SPEAKS it rather than
	 * closing as if something happened; a jump that lands on nothing is a
	 * sentence, not a silent no-op (review round 1, B1/m5).
	 */
	onJump: (
		entry: SettingSearchEntry,
	) => SearchJumpOutcome | undefined | Promise<SearchJumpOutcome | undefined>;
	className?: string;
	/**
	 * The panel closed WITHOUT a jump.
	 *
	 * The page restores what the reader was looking at: ⌘F focuses this field
	 * from wherever they had scrolled to, and the field's own focus pulls the
	 * page back to the header. A dismissal that leaves them at the top of a long
	 * page is a scroll they did not ask for (UX round 1, U5). A jump never calls
	 * this — a landing is the scroll they did ask for.
	 */
	onDismiss?: () => void;
};

/** The modifier glyph the shortcut line names, per platform. */
function shortcutLabel(): string {
	return rendererPlatform() === "mac" ? "⌘F" : "Ctrl+F";
}

export const SettingsSearch = forwardRef<
	SettingsSearchHandle,
	SettingsSearchProps
>(function SettingsSearch(
	{
		index,
		readRendered,
		renderedRoot,
		onJump,
		onDismiss,
		onOpenChange,
		className,
	},
	ref,
) {
	useI18nLocale();
	const inputRef = useRef<HTMLInputElement | null>(null);
	/**
	 * The widget's own boundary for focus.
	 *
	 * The panel open/closed state used to follow the FIELD's blur, which made
	 * every control inside the panel unreachable: Tab from the field unmounted
	 * the panel it was tabbing into and focused `<body>`, so the Clear button
	 * could never show its ring or be pressed from the keyboard (QA round 1,
	 * Q3). The question the widget actually asks is "did focus leave the
	 * widget?", and that is a question about this element, not about the input.
	 */
	const rootRef = useRef<HTMLDivElement | null>(null);
	/*
	 * The PAGE half of the entries, as state rather than a ref.
	 *
	 * A ref would keep the read out of React's bookkeeping — and the result list
	 * would then keep the version it computed before the late rows existed
	 * (`results` is a memo). State is what makes a re-read rebuild the list and
	 * nothing else: the page's sections do not consume it.
	 */
	const [renderedRows, setRenderedRows] = useState<SettingSearchEntry[] | null>(
		null,
	);
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState(false);
	/*
	 * NO OPTION IS MARKED BEFORE THE READER MOVES.
	 *
	 * Starting at 0 pre-selected the first row, so the first ArrowDown went to
	 * the second — the arrow appeared to skip the answer that was already
	 * marked (UX round 1, U9). -1 means "nothing chosen yet": the first arrow
	 * selects the first result, and Enter with nothing chosen acts on it too.
	 */
	const [activeIndex, setActiveIndex] = useState(-1);
	/*
	 * A jump that could not land leaves a sentence behind. Held here rather than
	 * in the page because this component owns the live region that speaks it.
	 */
	const [notice, setNotice] = useState("");
	const listId = useId();

	useImperativeHandle(ref, () => ({
		focus: () => {
			inputRef.current?.focus();
			setOpen(true);
		},
	}));

	// The field can open via focus, the shortcut or a new keystroke. Tell the
	// page once per open/close rather than waking every panel on every input.
	useLayoutEffect(() => {
		onOpenChange?.(open);
	}, [open, onOpenChange]);
	useLayoutEffect(() => {
		if (!open || !readRendered) return;
		const refresh = () => setRenderedRows(readRendered());
		refresh();
		// A panel mounted for search can receive its first rows asynchronously
		// (e.g. plugins). Watch the content, not the results or every keystroke.
		const root = renderedRoot?.current;
		if (!root) return;
		const hasRows = (node: Node) =>
			node instanceof Element &&
			(node.matches("[data-search-row]") ||
				node.querySelector("[data-search-row]"));
		const observer = new MutationObserver((changes) => {
			if (
				changes.some(({ addedNodes, removedNodes }) =>
					[...addedNodes, ...removedNodes].some(hasRows),
				)
			)
				refresh();
		});
		observer.observe(root, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, [open, readRendered, renderedRoot]);

	const entries = useCallback((): readonly SettingSearchEntry[] => {
		const rendered = renderedRows;
		return rendered && rendered.length > 0 ? [...index, ...rendered] : index;
	}, [index, renderedRows]);

	const blank = isBlankQuery(query);
	const { results, total } = useMemo(
		() => searchSettings(entries(), query),
		// `entries` is memoised on the index's identity and the page half's own
		// revision: this recomputes for a query or a re-read, never for a
		// section's render.
		[entries, query],
	);
	const groups = useMemo(() => groupSettingResults(results), [results]);
	/*
	 * The position every read uses — ARIA, the visual mark and Enter. The list
	 * can shrink under a live query (a locale switch or a `settings.list`
	 * refetch rebuilds the index), and the mark compared the RAW index while
	 * `aria-activedescendant` compared a clamped one, so the two could name
	 * different rows (review round 1, m3).
	 */
	const activePosition =
		activeIndex < 0 || results.length === 0
			? -1
			: Math.min(activeIndex, results.length - 1);
	const active = activePosition >= 0 ? results[activePosition] : undefined;
	const positions = useMemo(
		() => new Map(results.map((result, index) => [result.entry.id, index])),
		[results],
	);

	const close = useCallback(
		(nextQuery?: string) => {
			if (nextQuery !== undefined) setQuery(nextQuery);
			setOpen(false);
			setActiveIndex(-1);
			onDismiss?.();
		},
		[onDismiss],
	);

	/*
	 * THE BLUR CLOSE IS DEFERRED BY ONE TASK.
	 *
	 * Closing synchronously in `onBlur` unmounted the results list in the middle
	 * of the browser's focus move: `focusout` fires while `activeElement` is
	 * still `<body>`, the state update flushes and removes the list, and the
	 * dialog's Radix `FocusScope` — whose MutationObserver treats "a node was
	 * removed while focus is on body" as "the focused element went away" —
	 * refocused the dialog plate before the Tab could land on the rail. Every
	 * Tab out of the search therefore bounced back to the plate, forever
	 * (design review round 1, D1). A `setTimeout(0)` runs after the focus has
	 * landed on its real target, so the observer sees a focused control and
	 * leaves it alone. The timer is cancelled when focus comes back inside the
	 * widget first (a click from the field onto the Clear button) and on unmount.
	 */
	const blurCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const cancelBlurClose = useCallback(() => {
		if (blurCloseTimer.current === null) return;
		clearTimeout(blurCloseTimer.current);
		blurCloseTimer.current = null;
	}, []);
	useEffect(() => cancelBlurClose, [cancelBlurClose]);

	const jump = useCallback(
		async (entry: SettingSearchEntry) => {
			const outcome = await onJump(entry);
			if (outcome === "missing") {
				setNotice(t("ui.settings.search.jump.missing"));
				// The panel stays open: the reader is still choosing, and the field
				// still holds focus, so the next arrow or Escape works as before.
				return;
			}
			setNotice("");
			setOpen(false);
			setActiveIndex(-1);
		},
		[onJump],
	);

	const optionId = (position: number) => `${listId}-option-${position}`;

	const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				setOpen(true);
				setActiveIndex((current) =>
					results.length === 0
						? -1
						: current < 0
							? 0
							: (current + 1) % results.length,
				);
				return;
			case "ArrowUp":
				event.preventDefault();
				setOpen(true);
				setActiveIndex((current) =>
					results.length === 0
						? -1
						: current < 0
							? results.length - 1
							: (current - 1 + results.length) % results.length,
				);
				return;
			case "Home":
				if (!open) return;
				event.preventDefault();
				setActiveIndex(0);
				return;
			case "End":
				if (!open) return;
				event.preventDefault();
				setActiveIndex(Math.max(0, results.length - 1));
				return;
			case "Enter":
				event.preventDefault();
				if (!open) {
					setOpen(true);
					return;
				}
				// Enter with nothing marked acts on the first result: the reader
				// typed a query and pressed Enter, and the answer they meant is the
				// best one (UX round 1, U9).
				{
					const target = active ?? results[0];
					if (target) jump(target.entry);
				}
				return;
			case "Escape":
				/*
				 * Claim the press ONLY when there is something of this widget's to
				 * undo. An empty field whose panel is closed is not an owner: with
				 * `preventDefault` unconditional it claimed Escape forever, so the
				 * keyboard reader never reached the page's own close (round 1: U3).
				 */
				if (query !== "" || open) event.preventDefault();
				/*
				 * CLEAR FIRST, CLOSE SECOND — one press does one thing.
				 *
				 * Escape used to clear and close together, which is neither of the
				 * two things it says it does and defeats the reader who wants their
				 * query back to keep browsing: they lose the panel and the field
				 * at once (UX round 1, U4). A query is undone by the first press;
				 * an empty field is what the second press dismisses.
				 */
				if (query !== "") {
					setQuery("");
					setNotice("");
					setActiveIndex(-1);
					return;
				}
				close();
				return;
			default:
				return;
		}
	};

	/*
	 * The live region's text is DERIVED, not stored: the same result count
	 * produces the same string, so the node's text changes only when the answer
	 * does and a polite region speaks once per change instead of on every
	 * render. Storing it in state would need an effect and would announce a
	 * second time for the identical sentence.
	 */
	const announcement = blank
		? ""
		: t("ui.settings.search.results.count", { count: total });

	return (
		<div
			ref={rootRef}
			className={cn("relative @container w-full", className)}
			/* The page's Esc handler (`settings-escape.ts`) reads this widget's own
			   text/open state: while it has either, Escape belongs to the search. */
			data-settings-search=""
			onFocus={cancelBlurClose}
			onBlur={(event) => {
				const next = event.relatedTarget as Node | null;
				// Focus that stayed inside the widget — the Clear button, most of
				// all — is not a reason to close what the reader is tabbing through.
				if (next && rootRef.current?.contains(next)) return;
				cancelBlurClose();
				blurCloseTimer.current = setTimeout(() => {
					blurCloseTimer.current = null;
					// Focus came back inside before the task ran: nothing to close.
					if (rootRef.current?.contains(document.activeElement)) return;
					setOpen(false);
					setActiveIndex(-1);
					onDismiss?.();
				}, 0);
			}}
		>
			<div className="relative">
				<Search
					size={14}
					aria-hidden="true"
					className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-dim"
				/>
				<Input
					ref={inputRef}
					role="combobox"
					aria-expanded={open}
					aria-controls={open ? listId : undefined}
					aria-activedescendant={
						open && active ? optionId(activePosition) : undefined
					}
					aria-autocomplete="list"
					aria-label={t("ui.settings.search.field.label")}
					placeholder={t("ui.settings.search.field.placeholder")}
					value={query}
					type="text"
					className="pl-8"
					onFocus={() => {
						// Blur and refocus can share a tick: the deferred close may
						// not fire, but a row may have arrived in the meantime.
						if (open && readRendered) setRenderedRows(readRendered());
						setOpen(true);
					}}
					/*
					 * Blur is handled on the widget root, which knows whether focus
					 * stayed inside it; a pointerdown on an option runs before that
					 * blur, so the click path is preserved by the option's own
					 * `onMouseDown` prevention rather than by keeping the panel open.
					 */
					onChange={(event) => {
						setQuery(event.currentTarget.value);
						// A new query marks nothing until the arrow chooses: the answer
						// moved, and a leftover mark would name a different row.
						setActiveIndex(-1);
						setNotice("");
						setOpen(true);
					}}
					onKeyDown={onKeyDown}
				/>
			</div>
			{open && (
				<div
					id={listId}
					/* biome-ignore lint/a11y/useSemanticElements: this is the combobox's own popup; a native `<select>` cannot express `aria-activedescendant`, and the list holds headed groups plus a capped "+N more" line. */
					role="listbox"
					/*
					 * NOT A TAB STOP. The list was focusable because a scroll region
					 * is, so Tab landed on a box where no key acts and the reader had
					 * to press Tab again to leave it; options are reached through
					 * `aria-activedescendant`, which is the combobox contract (UX
					 * round 1, U6). `-1` keeps the scroll region keyboard-scrollable
					 * by assistive tech without putting it in the tab order.
					 */
					tabIndex={-1}
					aria-label={t("ui.settings.search.panel.label")}
					/* Leaves the flow, so it is the one thing allowed a shadow - and it is a
					   member of the floating layer: the glass rule paints this panel from
					   `--lo-glass-a-overlay` and rebinds its dim ink, so it follows the
					   material exactly as the portalled menus do. */
					data-glass-overlay=""
					data-lo-floating=""
					className="absolute top-full start-0 z-40 mt-2 flex max-h-[min(24rem,60vh)] w-full min-w-96 flex-col overflow-y-auto rounded-md bg-elevated p-1 shadow-overlay"
				>
					{notice && (
						/*
						 * The same sentence the live region speaks, on screen. A sighted
						 * reader who pressed Enter on a result the page could not reach
						 * used to see the panel unchanged and nothing else — the message
						 * lived only in an `sr-only` region (UX round 1, U2).
						 * `aria-hidden` because the polite region beside the field is
						 * what announces it; two copies would speak twice.
						 */
						<p
							data-search-notice=""
							aria-hidden="true"
							className="px-2 pt-2 pb-1 text-body-sm text-ink"
						>
							{notice}
						</p>
					)}
					{blank ? (
						<div className="flex flex-col gap-1 px-2 py-2">
							<p className="text-body-sm text-ink">
								{t("ui.settings.search.empty.summary")}
							</p>
							<p className="text-meta text-ink-dim">
								<ShortcutText
									text={t("ui.settings.search.empty.shortcut", {
										shortcut: isolateLtr(shortcutLabel()),
									})}
								/>
							</p>
						</div>
					) : results.length === 0 ? (
						<div className="flex flex-col gap-2 px-2 py-2">
							<p className="text-body-sm text-ink">
								{t("ui.settings.search.no_results.title", { query })}
							</p>
							<p className="text-meta text-ink-dim">
								{t("ui.settings.search.no_results.hint")}
							</p>
							<button
								type="button"
								className="min-h-6 w-fit rounded-sm px-1.5 py-1 text-body-sm text-accent underline-offset-2 hover:underline focus-visible:outline-2"
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => {
									close("");
									inputRef.current?.focus();
								}}
							>
								{t("ui.settings.search.no_results.clear")}
							</button>
						</div>
					) : (
						<>
							{groups.map((group) => (
								<div
									key={group.sectionId || "no-section"}
									/*
									 * `role="group"` rather than `presentation`: a listbox may
									 * contain groups, and a group is the standard way to hang a
									 * heading on a run of options (`aria-label` names it). A
									 * `presentation` wrapper stripped the heading out and left
									 * bare text nodes as listbox children (review round 1, m2).
									 */
									role={group.sectionLabel ? "group" : undefined}
									aria-label={group.sectionLabel || undefined}
								>
									{group.sectionLabel && (
										<p className="px-2 pt-2 pb-1 font-medium text-ink-muted text-meta">
											{group.sectionLabel}
										</p>
									)}
									{group.results.map((result) => {
										const position = positions.get(result.entry.id) ?? 0;
										const isActive = position === activePosition;
										return (
											/* biome-ignore lint/a11y/useFocusableInteractive lint/a11y/useKeyWithClickEvents: options are never DOM-focused (the field keeps focus and names this id), and every key path is the FIELD's handler — so an option's `onClick` is pointer-only and has no keyboard twin to add. */
											<div
												key={result.entry.id}
												id={optionId(position)}
												/* biome-ignore lint/a11y/useSemanticElements: `<option>` cannot hold a two-line row (label + section + reason). */
												role="option"
												aria-selected={isActive}
												data-search-result-id={result.entry.id}
												/*
												 * The active row wears the mark this app already ships
												 * for a list's cursor (`searchable-select.tsx`): an
												 * accent wash plus an INSET control ring. Inset because
												 * the panel scrolls — an outset ring would be clipped on
												 * the first and last row. `bg-action-hover` was a token
												 * that does not exist in any palette, so the row Enter
												 * would take was invisible in both themes (design D1).
												 */
												className={cn(
													/*
													 * WIDE PANEL, ONE LINE (design round 3, D21). The row was
													 * built for a 320px box; the panel now matches the column,
													 * so a stacked row left two thirds of it empty. Above 40rem
													 * of FIELD width the label and its reason share a line,
													 * reason right-aligned - the reason stays adjacent rather
													 * than becoming a second column to scan.
													 */
													"flex cursor-pointer flex-col gap-0.5 rounded-sm px-2 py-1.5 @[40rem]:flex-row @[40rem]:items-baseline @[40rem]:justify-between @[40rem]:gap-4",
													isActive
														? "bg-accent-wash outline-solid outline-1 -outline-offset-1 outline-control"
														: "hover:bg-row-hover",
												)}
												onMouseDown={(event) => event.preventDefault()}
												onMouseEnter={() => setActiveIndex(position)}
												onClick={() => jump(result.entry)}
											>
												<span className="min-w-0 text-body-sm text-ink">
													{result.entry.label}
												</span>
												<span className="@[40rem]:shrink-0 @[40rem]:text-right text-meta text-ink-dim">
													{result.entry.sectionLabel &&
														t("ui.settings.search.row.section_hint", {
															section: result.entry.sectionLabel,
														})}
													{result.entry.sectionLabel && " · "}
													{t(REASON_KEY[result.reason])}
													{/*
													 * The registry's own sub-section, SECONDARY to the
													 * destination above: it is where the row is filed
													 * inside Backend settings, not where the jump lands
													 * (review round 1, M2). Omitted when it would repeat
													 * the destination.
													 */}
													{result.entry.detail &&
														result.entry.detail !==
															result.entry.sectionLabel && (
															<> · {result.entry.detail}</>
														)}
												</span>
											</div>
										);
									})}
								</div>
							))}
							{total > results.length && (
								<p
									data-search-more=""
									className="px-2 pt-1 pb-2 text-meta text-ink-dim"
								>
									{t("ui.settings.search.results.more", {
										count: total - results.length,
									})}
								</p>
							)}
						</>
					)}
				</div>
			)}
			{/*
			 * `<output>` is the semantic live region for a computed result, and its
			 * `aria-live` default is already polite; naming it explicitly keeps the
			 * announcement even in browsers that treat `<output>` as a plain inline.
			 */}
			<output aria-live="polite" className="sr-only">
				{notice || announcement}
			</output>
		</div>
	);
});

/** The panel's row budget, exported so the page's copy can stay silent about it. */
export { SETTINGS_SEARCH_CAP };
