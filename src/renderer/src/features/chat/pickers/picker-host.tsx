import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/**
 * The one picker host for every `native_action` destination.
 *
 * A slash command with no argument returns a presentation request from the
 * backend, never a completed action. This component is the palette that
 * turns that request into a decision: a searchable, keyboard-first list of
 * options (ARIA combobox over a listbox), an optional form beneath it, and a
 * result strip that shows the backend's ACTUAL reply after the adapter calls
 * the real operation. There is no fake success anywhere in here; an adapter
 * that cannot reach the backend surfaces the error in the strip.
 *
 * Keyboard contract: type to filter, arrows move the active row, Enter picks
 * it (or submits the form when the list is empty), Escape closes with no
 * side effect. Focus stays on the search input; the active row is announced
 * through `aria-activedescendant`, the same shape the composer's slash popup
 * uses so the two feel like one mechanism.
 *
 * Visually it floats on `elevated` with the single system shadow (it has left
 * the flow), radius 14 for a frame, controls at 6. Rows are colour
 * steps on hover/active, never motion. Sentence case throughout.
 */

import { useSuppressBrowserView } from "@shared/browser-view-policy";
import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
import { Checkbox } from "@shared/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "@shared/components/ui/dialog";
import { Input } from "@shared/components/ui/input";
import { Label } from "@shared/components/ui/label";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
} from "@shared/components/ui/popover";
import { Tooltip } from "@shared/components/ui/tooltip";
import { cn } from "@shared/lib/utils";
import { Check, History, LayoutGrid, Search, X } from "lucide-react";
import {
	type FC,
	type FormEvent,
	type KeyboardEvent,
	type ReactNode,
	memo,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { ProviderMark } from "../../providers/provider-row";

export type PickerOption = {
	/** Stable key and the value handed to `onPick`. */
	value: string;
	label: string;
	/** Secondary line, prose. */
	description?: string;
	/** Machine-voice trailing detail (a selector, a count, a state). */
	meta?: string;
	/** Keep an action's consequence visible at compact widths in every locale. */
	wrapMeta?: boolean;
	/** Row is the current selection. */
	current?: boolean;
	/** Row cannot be chosen; still listed so the reason is visible. */
	disabled?: boolean;
	/**
	 * WHY the row is disabled, when the reason outlives the moment. `true` is a
	 * standing refusal - issue #861's team rule is the first caller - and the
	 * only kind of block the refusal register's messages ("cannot take the
	 * seat", the no-exits resolution) are true claims about. A row disabled for
	 * a transient reason (a switch already in flight) leaves this unset, so the
	 * refusal sentence never describes it (review round 2, MINOR-2).
	 */
	blocked?: boolean;
	/** Extra search terms (aliases). */
	keywords?: string[];
	/** Rows group under this heading when set. */
	group?: string;
	/**
	 * Which KIND of section `group` names, when the section is not a data
	 * category. `"recents"` marks the recently-used models section so a sticky
	 * header can carry its own glyph without comparing against localized copy.
	 */
	groupKind?: "recents";
	/**
	 * The route this row lives under (the provider slug). A flat search result
	 * list has no provider headers to say where a model comes from, so the
	 * matcher reads this to name the route ahead of the row's own description.
	 */
	routeLabel?: string;
	/**
	 * Route context for assistive technology. Emitted as `aria-description` on
	 * the option so the accessible NAME stays the model's own label, while the
	 * active-descendant announcement still says which provider route it is.
	 */
	ariaContext?: string;
	/**
	 * What a pick on this row DOES, when it is not the ordinary switch.
	 *
	 * `connect` marks a row whose pick opens the Connect flow for its provider
	 * instead of starting the operation the picked-row mark and its spinner
	 * describe (design review round 1, D2; QA round 1, Q-1). The host reads it
	 * twice: it never marks such a row (`pick` skips the dispatch, so no spinner
	 * can hang on a row no operation answers about) and the footer names the
	 * different verb rather than advertising a switch that will not happen.
	 */
	action?: { kind: "connect"; provider: string };
	/**
	 * Structured presentation for the compact model list (model-only). Carried
	 * beside the prose `description` instead of parsed back out of it: the
	 * trailing route track, the detail line's economics and the sign-in caveat
	 * all read these fields, never localized copy.
	 */
	model?: {
		/** Route id the row belongs to (same value as `routeLabel`). */
		provider: string;
		/** Human brand shown in the route track (registry `brandOf`). */
		providerName: string;
		/** Formatted context window (`1m`, `200k`); absent when unknown. */
		window?: string;
		/** Formatted price pair (`$3/15`, `free`, `usage-based`); absent when unknown. */
		price?: string;
		/** Picking opens Connect for the provider rather than switching. */
		needsSignIn?: boolean;
	};
};

export type PickerResult = {
	tone: "info" | "success" | "warning" | "error";
	text: string;
	/** Optional structured detail, monospace, behind the text. */
	detail?: ReactNode;
};

export type PickerHostProps = {
	open: boolean;
	onClose: () => void;
	title: string;
	/** One sentence on what choosing does, and its scope. */
	description?: string;
	/** Only model and effort are quick choices; other destinations keep their existing shell. */
	quick?: {
		kind: "model" | "effort";
		anchor?: HTMLElement;
		context?: string;
		/** Optional hover tooltip when `context` shows a human-readable label for a raw selector. */
		contextTitle?: string;
		onCloseOutside?: () => void;
		/** A child dialog such as Connect provider may temporarily own focus. */
		ignoreOutside?: () => boolean;
		/**
		 * Model-only compact presentation (`kind === "model"`): the named
		 * provider navigator's routes (first-seen catalogue order; the host puts
		 * All first and the current model's provider next) and the header action
		 * (refresh) rendered beside the search field. Absent for Effort and every
		 * other picker, which keep the title band and footer hint unchanged.
		 */
		modelProviders?: { id: string; label: string; current?: boolean }[];
		modelHeaderAction?: ReactNode;
	};
	options?: PickerOption[];
	/**
	 * This picker's own search rule, when the default one is wrong for it.
	 *
	 * Defaults to `filterPickerOptions`, which is every picker's behaviour up to
	 * and including the model picker's until it needed a wider rule of its own
	 * (`matchModelPickerOptions`). A destination that passes one owns the rule
	 * for its own rows and for nobody else's — see `PickerOptionMatcher`.
	 */
	matcher?: PickerOptionMatcher;
	/** Options are loading from the backend. */
	loading?: boolean;
	/** Options failed to load; shown in place of the list. */
	loadError?: string | null;
	/**
	 * A PARTIAL failure: the list is usable, and this note sits above it.
	 *
	 * Distinct from `loadError` because the two answer different questions. A
	 * `models.catalogue` answer can carry per-provider listing errors while still
	 * holding rows, and putting that note in `loadError` replaced the whole list
	 * with 21 provider names — 1450 usable rows gone (design D4). The list is the
	 * answer the user came for; a note about what is missing belongs beside it,
	 * not instead of it.
	 */
	notice?: string | null;
	/**
	 * The detail behind `notice`, shown on hover.
	 *
	 * One line on screen and the full list on demand, so a note about a wall of
	 * names (the operator's own catalogue: 21 of them) reads as copy rather than
	 * as a log (design D16, UX nit). The ids are names nobody can act on, which is
	 * why they are not the sentence.
	 */
	noticeDetail?: string | null;

	/** Text shown when the (filtered) list is empty. */
	emptyText?: string;
	/**
	 * An action under `emptyText`, for an empty state whose way out is a
	 * gesture rather than a sentence.
	 *
	 * Rendered ONLY in the empty branch — a control that rode the footer would
	 * advertise itself in every other state of the dialog — and optional, so
	 * every picker that has nothing to offer here renders byte-identically to
	 * before. The model picker is the first caller: its empty state is "nothing
	 * is connected", whose way out is the connect dialog (`Connect a provider`).
	 */
	emptyAction?: ReactNode;
	searchPlaceholder?: string;
	/** Called with the picked option's value. */
	onPick?: (value: string, option: PickerOption) => void | Promise<void>;
	/** Form rendered under the list (or alone, when there is no list). */
	form?: ReactNode;
	/** Enter with no active row, or the primary button, submits the form. */
	onSubmit?: () => void | Promise<void>;
	submitLabel?: string;
	submitDisabled?: boolean;
	/** Secondary footer actions (Cancel is always present). */
	actions?: ReactNode;
	/** Result of the last real backend operation. */
	result?: PickerResult | null;
	/** An operation is in flight; the footer shows it and disables submit. */
	busy?: boolean;
	/**
	 * Picks stay live while `busy` (`features.settings_intents`).
	 *
	 * The busy gate exists because a pick used to BE the runtime round trip, and
	 * a second pick during it raced the first. A durable intent is a file write
	 * the server coalesces last-wins, so the only thing still busy is a default
	 * save beside it - which must not swallow the user's next pick. Off (the
	 * default) keeps today's gate byte for byte.
	 */
	picksWhileBusy?: boolean;
	/** A blocked choice must not advertise an Enter action it cannot perform. */
	blockedHint?: string;
	/**
	 * What the in-flight footer says, in the user's terms.
	 *
	 * The default names the CHANGE rather than the machinery: "Waiting for the
	 * backend…" is honest but answers a question the user did not ask — what they
	 * asked is whether their pick registered (design D14, UX nit). An adapter
	 * that knows the change it is making says it (`/model` passes "Switching the
	 * model…"), and the generic default stays true for every other destination.
	 */
	busyText?: string;
	/**
	 * The picked row's spinner name, for the accessibility tree.
	 *
	 * Its own prop rather than `busyText` so the announcement is a statement
	 * ("Switching the model") rather than a sentence fragment with an ellipsis.
	 * Omitted, the spinner is hidden from the tree — no row can be named as
	 * "applying" when the host has not been told what is applying.
	 */
	busyLabel?: string;
	/** Widen for data views (usage, analytics). */
	wide?: boolean;
	/**
	 * The dialog's size class. `dialog` is today's geometry, byte for byte:
	 * `max-w-xl` body, `max-h-[min(60vh,520px)]` scroll box.
	 *
	 * `panel` is the data-view geometry: `max-w-5xl` and a taller scroll box, so a
	 * chart plus its table fit above the fold at 1024px and the panel is not a
	 * peephole onto its own content. It supersedes `wide`; pass one or the other,
	 * never both, and panels pass only this.
	 */
	shell?: "dialog" | "panel";
	/**
	 * Extra classes on the non-quick dialog shell, merged last so `twMerge`
	 * resolves `w-*`/`max-w-*` over the `wide`/`shell` defaults.
	 *
	 * Lets one data dialog carry its own table width rule (e.g. `/usage`'s meter
	 * table) without widening `wide` or `panel` for every other picker.
	 */
	contentClassName?: string;
	/**
	 * The name of the panel's body region, announced when focus lands there.
	 *
	 * § 9's precedent is `/usage`'s "Provider usage region": the name says WHERE
	 * the reader is, so a panel passes its own ("Session diagnostics region") and
	 * a dialog that never sets it keeps the generic fallback.
	 */
	bodyLabel?: string;
	/** Rendered above the list, below the search (a scope toggle, a filter). */
	toolbar?: ReactNode;
	/**
	 * A slim control row between the search and the list, inside the content
	 * well (Model's scope toggle and refresh action). It sits OUTSIDE the list
	 * body so the model height envelope measures the same list it always did.
	 */
	filterBar?: ReactNode;
	/**
	 * Render group headings as sticky, count-bearing headers on an opaque
	 * ground (Model's provider sections). Off by default so every other picker
	 * keeps its plain headings byte for byte.
	 */
	stickyGroups?: boolean;
	/** Rendered instead of the list when set (data views). */
	body?: ReactNode;
	/**
	 * The body is a long list that MAY overflow, so reserve its scrollbar
	 * column.
	 *
	 * Opt-in rather than always-on: `scrollbar-gutter: stable` is paid by every
	 * state of the body, and a short form that never scrolls has nothing to pay
	 * for it. Set it for the dense data views.
	 *
	 * Note that this gates ONLY the gutter. The end-of-list treatment - the
	 * closing rule and the fade - is not behind this prop at all: whether the
	 * edge is drawn is measured per render from the scroll container itself,
	 * because overflow is a property of the STATE, not of the PICKER: `/usage`
	 * sets this once, but its empty, error, fetching, percent-only,
	 * remaining-balance and narrow states all end well above the fold, and an
	 * unconditional rule drew a boundary under nothing in every one of them
	 * (design D4).
	 */
	bodyScrolls?: boolean;
};

const TONE_CLASS: Record<PickerResult["tone"], string> = {
	info: "border-hairline bg-sunken text-ink-muted",
	success: "border-success-border bg-success-wash text-ink",
	warning: "border-warning-border bg-warning-wash text-ink",
	error: "border-danger-border bg-danger-wash text-ink",
};

/**
 * What a panel's scroll region is called in the accessibility tree.
 *
 * Deliberately NOT the dialog's title: named for the screen it sits on, a
 * screen reader announces "Analytics region" inside the "Analytics dialog" and
 * the tab stop says nothing about where focus landed. Panels put all of their
 * content in this one region, so the name describes the region rather than one
 * of the things in it (`/usage` names its inner list "Report list" for the
 * same reason).
 *
 * It is a PROP rather than this constant, because a constant is the generic name
 * this comment argues against: five panels shared the string "Panel content", so
 * a screen-reader user tabbing into a panel could not tell `/session` from
 * `/analytics` (QA round 1, Q4). The constant stays as the fallback for a caller
 * that has not said where it is.
 */
const PANEL_BODY_LABEL = () => t("ui.chat.pickers.picker_host.panel_content");

type PickerRowProps = {
	id: string;
	option: PickerOption;
	index: number;
	/** This is the row Enter picks, and the row `aria-activedescendant` names. */
	isActive: boolean;
	/** The pointer is over this row. Independent of `isActive` on purpose. */
	isHovered: boolean;
	/** This row's value is the one an in-flight operation is answering about. */
	isPicked: boolean;
	onHover: (index: number | null) => void;
	/**
	 * The row was chosen, and which row it is.
	 *
	 * The index is part of the contract, not a convenience: the click also MOVES
	 * the keyboard's row to what it clicked (UX U1 — a pick used to leave the
	 * highlight on a row the user never chose, so the one row still marked as
	 * "selected" was not the row in force), and the host needs the index to do
	 * that.
	 */
	onPick: (option: PickerOption, index: number) => void;
	/** See `PickerHostProps.busyLabel`: the picked row's spinner name. */
	busyLabel?: string;
	quick?: boolean;
	/** The composer paper uses local tones instead of the dialog's tinted roles. */
	anchored?: boolean;
	/**
	 * The compact single-line model row (32px): leading mark slot for the
	 * current check or the recents cue, human name, sign-in caveat, and a
	 * fixed trailing route track (or a stable pending-feedback slot). Off for
	 * every other picker so their rows render byte for byte.
	 */
	modelRow?: boolean;
	/** Show the trailing provider track (All view and search; omitted per-provider). */
	modelShowRoute?: boolean;
	/** The run's single History cue, on the first non-current recent row. */
	modelRecentCue?: boolean;
	/** Draw the zero-height inset hairline above this row (after the recents run). */
	modelDivider?: boolean;
};

/*
 * The list's pointer state and the decisions the footer makes, as pure exports.
 *
 * `scripts/picker-feedback.test.mjs` drives these directly, which is the same
 * discipline `usage-view-model.ts` and `session-model.ts` follow: the behaviour
 * a frame can only show today is asserted on the functions the component
 * actually runs, so a later edit cannot keep the frame and lose the rule. The
 * transitions are real — `hover` marks the pointer's row, `leave` clears it and
 * KEEPS the picked mark, `settle` clears the mark and keeps the pointer —
 * because the two lifetimes are the design (D2/D3).
 */
export type PickerListState = {
	/** The row the pointer is over, or null. */
	hovered: number | null;
	/** The value of the row an in-flight operation is answering about. */
	picked: string | null;
};

export const PICKER_LIST_INITIAL: PickerListState = {
	hovered: null,
	picked: null,
};

export type PickerListAction =
	| { type: "hover"; index: number }
	| { type: "leave" }
	| { type: "pick"; value: string }
	| { type: "settle" }
	| { type: "reset" };

export function pickerListReducer(
	state: PickerListState,
	action: PickerListAction,
): PickerListState {
	switch (action.type) {
		case "hover":
			return state.hovered === action.index
				? state
				: { ...state, hovered: action.index };
		case "leave":
			return state.hovered === null ? state : { ...state, hovered: null };
		case "pick":
			return { ...state, picked: action.value };
		case "settle":
			return state.picked === null ? state : { ...state, picked: null };
		case "reset":
			return PICKER_LIST_INITIAL;
	}
}

/**
 * A picker's own matcher, for a surface whose search rule differs from the
 * default one below. `PickerHost` calls it with the same `(options, query)` the
 * default takes, so the two are interchangeable and a destination opts in by
 * passing one in — which is the whole point: the rule is only as wide as the
 * surface that asked for it (see `model-picker-match.ts`).
 */
export type PickerOptionMatcher = (
	options: PickerOption[],
	query: string,
) => PickerOption[];

/**
 * The rows a query matches, in the order they came in — THE DEFAULT RULE.
 *
 * This is the plain contiguous substring test every picker has always used, and
 * it is deliberately unchanged: a model picker's search box has a wider rule of
 * its own (`matchModelPickerOptions`, passed in through `PickerHostProps.matcher`),
 * but the commands, providers, MCP and session pickers do not, and giving them
 * one silently is how typing `/` into **Search commands** went from listing
 * every command to `Nothing matches.` — their labels start with the slash, so a
 * query that CARRIES no word is a legitimate query for them and the model half's
 * punctuation rule is exactly wrong here.
 *
 * So the seam is the matcher, not the rule: keep this as the widest-compatible
 * behaviour, and put a surface-specific rule beside that surface.
 */
export function filterPickerOptions(
	options: PickerOption[],
	query: string,
): PickerOption[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return options;
	return options.filter((option) =>
		[option.label, option.value, option.description ?? "", option.meta ?? ""]
			.concat(option.keywords ?? [])
			.join(" ")
			.toLowerCase()
			.includes(needle),
	);
}

/**
 * The scroll offset that reveals a row — including its group heading when the
 * heading and the row fit in the listbox together (design round 1, D1).
 *
 * WHY THE HEADING IS PART OF THE TARGET. Revealing the row by its own rect
 * alone aligned the row's bottom to the list bottom on open, which parked an
 * arbitrary boundary mid-row above and scrolled the group's heading off the
 * top. The block a user reads is "heading + its row": when both fit in the
 * viewport the reveal aligns the heading's top with the list's top, and when
 * they cannot fit together the row alone is revealed the old way. Pure so the
 * arithmetic is testable without a layout engine.
 *
 * STICKY GROUP HEADINGS reserve a band at the top of the listbox
 * (`stickyHeaderHeight`, `0` for every caller that has no sticky headings -
 * whose results are unchanged). A row whose top sits inside
 * `[listTop, listTop + stickyHeaderHeight)` is UNDER a stuck heading and is
 * not "already visible": it must scroll down to clear the band, and the
 * heading-alignment branch runs only when the heading itself sits at or below
 * the band and aligning it still leaves the row below it.
 */
export function pickerRevealScrollTop(input: {
	scrollTop: number;
	listTop: number;
	listHeight: number;
	rowTop: number;
	rowBottom: number;
	headingTop: number | null;
	/** Height of the stuck-heading band at the top of the listbox. */
	stickyHeaderHeight?: number;
}): number {
	const {
		scrollTop,
		listTop,
		listHeight,
		rowTop,
		rowBottom,
		headingTop,
		stickyHeaderHeight = 0,
	} = input;
	const listBottom = listTop + listHeight;
	const topEdge = listTop + stickyHeaderHeight;
	if (
		headingTop !== null &&
		listHeight > 0 &&
		// With sticky headings the heading must itself sit clear of the stuck band:
		// a heading already scrolled past is pinned under the band, so the row is
		// revealed alone instead of aligning a heading the user cannot see move.
		// A zero sticky height is the pre-existing rule unchanged.
		(stickyHeaderHeight === 0 || headingTop >= topEdge) &&
		// A block aligned by its heading leaves `stickyHeaderHeight` of list for the
		// stuck heading itself; the row must still fit below that band.
		rowBottom - headingTop <= listHeight - stickyHeaderHeight
	) {
		if (headingTop >= topEdge && rowTop >= topEdge && rowBottom <= listBottom)
			return scrollTop;
		return scrollTop + (headingTop - listTop);
	}
	if (rowTop < topEdge) return scrollTop + (rowTop - topEdge);
	if (rowBottom > listBottom) return scrollTop + (rowBottom - listBottom);
	return scrollTop;
}

/** Height of a sticky group heading (`h-7`, 28px) - the band a row must clear. */
export const PICKER_STICKY_HEADER_HEIGHT = 28;

/** The group heading above a row, when its group renders one. */
function groupHeadingOf(row: HTMLElement): HTMLElement | null {
	const parent = row.parentElement;
	if (!parent) return null;
	const first = parent.firstElementChild;
	if (!(first instanceof HTMLElement) || first === row) return null;
	if (first.getAttribute("role") === "option") return null;
	return first;
}

/** Unlike scrollIntoView, this can never move a composer, portal or page ancestor. */
function revealQuickRow(
	list: HTMLDivElement | null,
	id: string,
	reset: boolean,
	stickyHeaderHeight = 0,
) {
	if (!list) return;
	if (reset) list.scrollTop = 0;
	const row = list.querySelector<HTMLElement>(`[id="${id}"]`);
	if (!row) return;
	const listTop = list.getBoundingClientRect().top + list.clientTop;
	const rowRect = row.getBoundingClientRect();
	const heading = groupHeadingOf(row);
	list.scrollTop = pickerRevealScrollTop({
		scrollTop: list.scrollTop,
		listTop,
		listHeight: list.clientHeight,
		rowTop: rowRect.top,
		rowBottom: rowRect.bottom,
		headingTop: heading ? heading.getBoundingClientRect().top : null,
		stickyHeaderHeight,
	});
}

/**
 * Rows one PageUp/PageDown press travels: what the rendered listbox actually
 * shows, not a fixed ten (design round 1, D3). A 256px listbox with a ~52px row
 * pitch shows ~4.94 rows while the old constant stepped ten. Falls back to ten
 * when the list has no measurable layout (hidden host, jsdom).
 */
export const PICKER_PAGE_ROWS_FALLBACK = 10;

export function pickerPageStep(listHeight: number, rowPitch: number): number {
	if (!(listHeight > 0) || !(rowPitch > 0)) return PICKER_PAGE_ROWS_FALLBACK;
	return Math.max(1, Math.round(listHeight / rowPitch));
}

/**
 * The rendered row pitch: the distance between two adjacent rows in the same
 * group (which includes the gap), or one row's height when there is no pair.
 */
function measurePickerRowPitch(list: HTMLDivElement | null): number {
	if (!list) return 0;
	const rows = Array.from(
		list.querySelectorAll<HTMLElement>('[role="option"]'),
	);
	for (let index = 0; index + 1 < rows.length; index += 1) {
		const first = rows[index];
		const second = rows[index + 1];
		if (!first || !second || first.parentElement !== second.parentElement)
			continue;
		const pitch =
			second.getBoundingClientRect().top - first.getBoundingClientRect().top;
		if (pitch > 0) return pitch;
	}
	const height = rows[0]?.getBoundingClientRect().height ?? 0;
	return height > 0 ? height : 0;
}

/**
 * What the body shows, given the load state and how many rows survived it.
 *
 * A separate `notice` never reaches this decision: the note is drawn ABOVE the
 * body, and a partial listing failure that still holds rows must show those
 * rows (design D4 — the whole defect was 1450 usable rows replaced by 21
 * provider names).
 */
export type PickerBodyKind = "loading" | "error" | "empty" | "list";

export function pickerBodyKind(state: {
	loading: boolean;
	loadError: string | null;
	rowCount: number;
}): PickerBodyKind {
	if (state.loading) return "loading";
	if (state.loadError) return "error";
	return state.rowCount === 0 ? "empty" : "list";
}

/**
 * Where the highlight goes when the option list changes (UX U1/U2).
 *
 * THE TWO CASES THIS HAS TO TELL APART, and the reason it is a function rather
 * than three lines inside an effect: the list changes when the USER narrows it
 * (a keystroke, their own act) and when the DATA moves under them (the
 * automatic provider listing landing, or the 15-minute cadence tick, with no
 * input at all). The old rule could not: with no query typed it re-placed the
 * highlight on the current model whenever the option list changed identity, so
 * the automatic listing pulled the keyboard's row back to row 0 about 2.3 s
 * after the dialog opened — measured with the footer re-naming Enter's target —
 * and again on every tick for as long as the dialog stayed open. A list of
 * 1450 models is scanned with the keyboard, and a selection that moves by
 * itself is not a selection.
 *
 * So the highlight is held by the ROW'S `value` and not by its index: a row that
 * is still listed keeps the highlight wherever the list moved it to. A row that
 * is GONE falls back to the dialog's own placement (the current model when
 * nothing is typed, the clamped index otherwise) — and when the user is the one
 * who had steered it (`steered`) and the change was not their own typing
 * (`queryChanged` is false), the landing is NAMED through `retargeted`, because
 * Enter would otherwise act on a row the user never chose, with nothing on
 * screen saying so (UX U2).
 *
 * `retargeted` IS TRI-STATE, and the third state is why the round-2 fix works:
 * a sentence sets it, `null` CLEARS it, and `undefined` means THIS PASS HAS
 * NOTHING TO SAY and the caller must leave whatever is set alone. The pass that
 * loses the row sets the sentence; the pass that re-places the highlight on the
 * survivor runs one render later, sees the survivor in place, and has to say
 * nothing — a two-state `string | null` made it clear the sentence it had just
 * set, which is how a correct rule shipped a message no user ever saw (measured:
 * 137 samples across the vanish, never once on screen).
 *
 * AND THE SENTENCE IS RETIRED BY THE SAME RULE, in the two ways it can stop
 * being true (UX U7, review round 3's clearing minors). It carries the row it is
 * ABOUT (`lost`), not only the words: a sentence of the form "the row you were
 * on is gone" is false the moment that row is listed again, which is exactly
 * what the recovery control produces — measured: the provider listing answers
 * 191ms after the press, the row is back on screen, and the sentence was still
 * up because nothing about that press ran through this rule. And the user's own
 * typing retires it too, INCLUDING when the row it would keep survives the
 * filter: the held row staying put is the highlight's business, and the sentence
 * is a separate claim about a row that is no longer missing.
 *
 * Both retirements live here rather than in an effect or a handler, because the
 * rule is the one place that sees the list, the query's change and the sentence
 * together; a second mechanism beside it is how the first one goes stale.
 */
export function pickerPlacement(state: {
	options: PickerOption[];
	/** The row the highlight is on, by `value`; `null` before it is placed. */
	held: string | null;
	/** Its index in the list as last rendered. */
	active: number;
	query: string;
	/** The user's own search changed since the last placement. */
	queryChanged: boolean;
	/** The highlight is the user's (they moved it, or clicked a row). */
	steered: boolean;
	/** Ranked actionable value for a quick picker; null when none can be chosen. */
	quickTarget?: string | null;
	/** The sentence on screen and the row it is about; `null` when there is none. */
	retarget?: { lost: string; label: string } | null;
}): {
	index: number;
	held: string | null;
	/** A sentence to show, `null` to clear it, `undefined` to leave it alone. */
	retargeted: { lost: string; label: string } | null | undefined;
	steered: boolean;
} {
	const { options, held, active, query, queryChanged, steered, quickTarget } =
		state;
	const retarget = state.retarget ?? null;
	if (options.length === 0) {
		return { index: 0, held: null, retargeted: null, steered: false };
	}
	const heldIndex =
		held === null ? -1 : options.findIndex((option) => option.value === held);
	const clamped = Math.max(0, Math.min(active, options.length - 1));
	const currentIndex = query
		? -1
		: options.findIndex((option) => option.current);
	const index =
		quickTarget !== undefined
			? options.findIndex((option) => option.value === quickTarget)
			: currentIndex >= 0
				? currentIndex
				: clamped;
	// A fresh search supersedes steering even if the old row still matches.
	// Until the user steers again, a late catalogue response can improve the match.
	if (quickTarget !== undefined && (queryChanged || !steered)) {
		return { index, held: quickTarget, retargeted: null, steered: false };
	}
	if (
		retarget !== null &&
		options.some((option) => option.value === retarget.lost) &&
		heldIndex >= 0
	) {
		/*
		 * THE ROW THE SENTENCE IS ABOUT IS LISTED AGAIN, so the sentence is no
		 * longer true and goes - in the same pass, wherever the highlight is. The
		 * highlight itself is NOT moved back to it: the user has seen the landing
		 * named and been told what Enter sends, and hopping their selection a
		 * second time, on a press they made to fix the LISTING rather than the
		 * selection, is the unbidden movement U1 exists to prevent.
		 *
		 * `heldIndex >= 0` IS PART OF THE GUARD, and it is what makes retiring the
		 * sentence and NAMING the next one a single decision rather than two
		 * (confirmation round, code review MINOR-1 = UX U8). One listing change
		 * can do both things at once - the row the sentence calls missing comes
		 * back while the row the highlight was on goes away, which is the normal
		 * case for a re-list rather than an exotic one: what the provider answers
		 * is a different SET of rows each time. Retiring here without that term
		 * took an announcement away: the pass returned before the branch below
		 * could name the new landing, so the footer dropped to the plain hint on
		 * the exact pass where Enter started sending a row the user never chose.
		 * Nothing was FALSE (the highlight and Enter still agreed, the placement
		 * still happened) - what was lost was the sentence telling the user so. So
		 * the sentence goes only on a pass with nothing to announce: the lost row
		 * back AND the held row still listed. Otherwise the pass falls through to
		 * the branch that set the sentence in the first place.
		 */
		return {
			// The guard above is why these are not ternaries any more: reaching
			// this branch MEANS the held row survived.
			index: heldIndex,
			held,
			retargeted: null,
			steered,
		};
	}
	if (heldIndex >= 0) {
		// The row survived the change: the highlight moved, the SELECTION did not.
		// The sentence still goes if the user is the one who typed - the held row
		// staying put is the highlight's business, and "the row you were on is
		// gone" is a claim about a row that is missing (review round 3, MINOR).
		return {
			index: heldIndex,
			held,
			retargeted: queryChanged ? null : undefined,
			steered,
		};
	}
	const landed = options[index];
	if (queryChanged) {
		// The user asked for a narrower set: this is the dialog's own placement,
		// and nothing about it needs saying.
		return {
			index,
			held: landed?.value ?? null,
			retargeted: null,
			steered: false,
		};
	}
	return {
		index,
		held: landed?.value ?? null,
		retargeted:
			steered && held !== null && landed !== undefined
				? { lost: held, label: landed.label }
				: undefined,
		steered,
	};
}

/**
 * The footer's left slot.
 *
 * The arrow/Enter hint is advertised only when there IS something to move
 * through and nothing else is happening: with no rows it described controls
 * that do nothing (design D6), and while busy the useful fact is what is being
 * done to the user's session (design D3, latency U2, D14).
 *
 * It NAMES the row Enter would pick. That is UX U1's second half: the keyboard's
 * row can be scrolled out of view (the reader scrolled 1800px, the pointer was
 * on row 39, Enter picked row 0 — 1492px above the fold). Hover deliberately
 * does not steer the selection (design D2), so the two marks can sit on
 * different rows and a word is what tells the user which one the key acts on
 * without moving the pointer or fighting their scroll.
 */
export function pickerFooterHint(state: {
	busy: boolean;
	hasList: boolean;
	rowCount: number;
	/** The label of the row Enter picks, when the host can name one. */
	activeLabel?: string | null;
	/**
	 * The provider whose sign-in Enter would start, when the keyboard's row is
	 * one whose pick opens Connect rather than switching (design review round 1,
	 * D2). Set from the option's own `action`, so the sentence and the pick
	 * cannot disagree about what the key does.
	 */
	activeConnectProvider?: string | null;
	/** What an in-flight operation is doing, in the user's terms. */
	busyText?: string;
	/**
	 * The row Enter now picks because the row under the highlight is gone.
	 *
	 * UX U2: the row set can change under the user — the automatic listing does it
	 * by design — and the old clamp moved the highlight to whatever now occupied
	 * the slot, so Enter could act on a model the user never chose with nothing on
	 * screen saying so. While this is set, the footer states the change instead of
	 * advertising the arrows; the arrows still work, and the ordinary hint returns
	 * the moment the user moves the highlight again.
	 */
	retargetedLabel?: string | null;
}): string {
	if (state.busy)
		return (
			state.busyText ?? t("ui.chat.pickers.picker_host.applying_the_change")
		);
	if (state.hasList && state.rowCount > 0) {
		if (state.retargetedLabel)
			return t(
				"ui.chat.pickers.picker_host.the_row_you_were_on_is_gone_enter_picks",
				{ retargetedlabel: state.retargetedLabel },
			);
		if (state.activeConnectProvider)
			return t(
				"ui.chat.pickers.picker_host.arrows_move_enter_connects_esc_closes",
				{ activeconnectprovider: state.activeConnectProvider },
			);
		return state.activeLabel
			? t(
					"ui.chat.pickers.picker_host.arrows_move_enter_picks_esc_closes5710e2",
					{ activelabel: state.activeLabel },
				)
			: t("ui.chat.pickers.picker_host.arrows_move_enter_picks_esc_closes");
	}
	return t("ui.chat.pickers.picker_host.esc_closes");
}

/**
 * The footer's right-hand control.
 *
 * `Close` while busy rather than `Cancel`: closing the dialog does not cancel
 * the operation the owner is already performing (design D3). `Done` once a
 * non-refused result is on screen, and `Close` for every state where nothing
 * has landed — the same word the Esc hint above uses, because one action with
 * two names in one row is what design D15 filed (the footer read "Esc closes"
 * beside a button labelled `Cancel`).
 */
export function pickerPrimaryLabel(state: {
	busy: boolean;
	result: PickerResult | null;
}): string {
	if (state.busy) return t("ui.chat.pickers.picker_host.close");
	return state.result &&
		(state.result.tone === "success" || state.result.tone === "info")
		? t("ui.chat.pickers.picker_host.done")
		: t("ui.chat.pickers.picker_host.close");
}

/**
 * One option row, memoized.
 *
 * WHY IT IS ITS OWN COMPONENT. The host re-renders on every pointer move and
 * every keystroke, and with the rows inline each of those repainted the whole
 * catalogue — measured at 2-4 ms for 600 rows and 24.6 ms p50 under a 6x CPU
 * throttle, against a real listing that held 1450. The row's props are
 * primitives plus the option object (whose identity is stable: adapters derive
 * the list once per catalogue answer) and two callbacks the host keeps stable,
 * so a hover now re-renders the row being left and the row being entered, and
 * nothing else. Virtualizing the list was the alternative and was rejected on
 * the profiler's own numbers — the full mount measures ~19 ms — and on the a11y
 * risk, since windowing has to preserve `aria-activedescendant`, the arrow walk
 * and the current-row start.
 *
 * WHY TWO STATES, AND WHY THE DIALOG HAS ITS OWN GROUNDS.
 *
 * Anchored rows use two steps from the composer's palette-driven paper. The
 * stronger fill identifies Enter's target without a leading mark; the check
 * still identifies the current value. Dialog rows keep the roles below.
 *
 * `isActive` is the keyboard's selection — what Enter picks. It takes `bg-
 * sunken`, because that is the only ground role that steps perceptibly away
 * from the dialog's own `bg-elevated` in every one of the palettes (measured
 * ΔE00 6.07-16.18 across all fifty-nine on the grounds this branch ships; the
 * figure at the commit that chose the role was 5.85-16.70, taken before the
 * legibility pass lifted the grounds). The sibling composer popup's `bg-
 * accent-wash` tint was the first choice and is a real step in the brand pair,
 * but `accent-wash` collapses onto `elevated` in obsidian (ΔE00 0.77, ratio
 * 1.01) and is under ΔE00 4 in thirteen of the fifty-nine palettes —
 * tokyoNight (3.74) and dracula (3.99) among them, and over the twelve the
 * port started from those three were the only ones, with dune's 4.88 the first
 * to clear it — i.e. it would reproduce the original defect for whichever
 * theme the user happens to run. The wash keeps the pointer's role instead.
 *
 * `isHovered` is the pointer's own position and nothing else. It takes
 * `bg-accent-wash` — the tint the composer popup uses for pointer feedback —
 * and it is cleared by `onMouseLeave` on the listbox, so a highlight left
 * behind by the pointer can never be mistaken for the keyboard's. Note what
 * this semantics means: the pointer no longer steers `active`. Hovering a row
 * and pressing Enter picks the keyboard's row, not the hovered one; the
 * pointer's own action is the click (`onMouseDown` below, which picks the row
 * under it), and Enter belongs to the keyboard. The alternative — hover sets
 * `active` too, as the popup does — is why the two states were byte-identical
 * before (design D2).
 *
 * WHY THE POINTER ALSO CARRIES A STRUCTURAL EDGE.
 *
 * `accent-wash` is not perceptible on `elevated` in every theme, and the design
 * audit measured it: obsidian ΔE00 0.77 (1.014:1), tokyoNight 3.74, dracula
 * 3.99, dune 4.88. In obsidian the pointer's mark was therefore invisible — the
 * operator's original report surviving intact in a user-selectable theme — and
 * the in-flight row lost its mark with it. So the mark is not wash-only any
 * more: a 1px `outline-control` edge clears the 3:1 structural floor against
 * the dialog's ground in every palette BY CONSTRUCTION, which is why the
 * contrast contract asserts the ROLE on this ground (`picker row pointer
 * mark`) rather than only the class string — the string stayed green while the
 * role collapsed. The wash is kept where it does read, as the tint the sibling
 * popup uses for the same gesture.
 *
 * `isPicked` keeps that edge for as long as the operation is in flight, so the
 * row being switched to is marked even after the pointer leaves it; the spinner
 * in its meta slot is what says what is happening (D3).
 */
/**
 * The detail line's visible text and its accessible price sentence.
 *
 * `formatWindow` + `formatPricePair` supply the machine-formatted values; this
 * only assembles the localized sentence around them: `Context window: 1m ·
 * $0.3/1.2 per 1M tokens`. `free` and `usage-based` stay bare words (never
 * followed by "per 1M tokens"), missing values are absent, and the accessible
 * detail spells out that the pair is input and output prices - carrying the
 * same context phrase, and REPLACING the abbreviated visible phrase rather than
 * being read after it (the visible span is `aria-hidden` whenever `sr` is set).
 */
export function pickerModelDetail(option: PickerOption | undefined): {
	visible: string;
	sr: string | null;
} {
	const window = option?.model?.window ?? "";
	const price = option?.model?.price ?? "";
	const context = window
		? t("ui.chat.pickers.context_panel.context_window", { value: window })
		: "";
	const numericPrice = price.startsWith("$");
	const priceText = price
		? numericPrice
			? t("ui.chat.pickers.models.price_per_million", { price })
			: price
		: "";
	const visible =
		context && priceText
			? t("ui.chat.pickers.models.detail_line", { context, price: priceText })
			: context || priceText;
	return {
		visible,
		/*
		 * ONE announcement of the price, not two (review round 1, R-NIT-2). The
		 * visible phrase already carries it ("... · $15/75 per 1M tokens"), so the
		 * screen-reader sentence riding beside it read the same pair twice. The
		 * expansion keeps its own job - saying what the pair MEANS, input then
		 * output - and REPLACES the abbreviated visible phrase for assistive tech
		 * instead of repeating it: the visible span is `aria-hidden` whenever this
		 * is set. Same keys, same English copy.
		 */
		sr: numericPrice
			? context
				? t("ui.chat.pickers.models.detail_line", {
						context,
						price: t("ui.chat.pickers.models.price_description", { price }),
					})
				: t("ui.chat.pickers.models.price_description", { price })
			: null,
	};
}

/**
 * What the detail line SAYS: the active row's facts, or a keyboard hint.
 *
 * Same zero-row rule as `pickerFooterHint` (review round 1, R-MINOR-1): with no
 * visible row there is nothing to move through, so the line names only what
 * still works - Esc. A visible row that carries no facts keeps the arrows hint.
 */
export function pickerModelDetailLine(
	option: PickerOption | undefined,
	hasVisibleRows: boolean,
): { text: string; sr: string | null } {
	const parts = pickerModelDetail(option);
	return {
		text:
			parts.visible ||
			(hasVisibleRows
				? t("ui.chat.pickers.picker_host.arrows_move_enter_picks_esc_closes")
				: t("ui.chat.pickers.picker_host.esc_closes")),
		sr: parts.sr,
	};
}

/**
 * The provider rail's width class.
 *
 * A SCROLLING rail hands its scrollbar gutter back to the labels (review round
 * 1, D-D2). The rail's scrollbar is a budgeted 8px
 * (`[data-picker-provider-nav]::-webkit-scrollbar` in styles/index.css), so a
 * scrolling rail spends it out of the 140px label column and drops the buttons
 * to 132px - twice as many provider names clipped as the still rail. Ten 32px
 * rows fit the 320px rail, so the ninth provider is the first that can need a
 * scrollbar: from there the rail carries 148px and the buttons keep their 140px
 * column. At <=400px the rail is a horizontal strip (`w-full`) and this width
 * never applies.
 */
export function modelRailWidthClass(providerCount: number): string {
	return providerCount > 8 ? "w-[148px]" : "w-[140px]";
}

export const PickerRow: FC<PickerRowProps> = memo(
	({
		id,
		option,
		index,
		isActive,
		isHovered,
		isPicked,
		quick,
		anchored,
		onHover,
		onPick,
		busyLabel = t("ui.chat.pickers.picker_host.applying_the_changea9b670"),
		modelRow = false,
		modelShowRoute = false,
		modelRecentCue = false,
		modelDivider = false,
	}) => {
		useI18nLocale();
		/*
		 * WARNING INK ON A REFUSED ROW (review round 1, D2): the accent check is
		 * the mark that says "Enter picks this", and on a row the rule refuses
		 * that reading is false - the mark stays (the row IS the current
		 * identity) but wears the warning ink the header's own cue uses, so
		 * accent green never sits on a row that cannot be picked.
		 *
		 * Quick pickers colour the enabled check through
		 * `[data-picker-current-check]` in `index.css` so it wears the theme's
		 * accent on solid paper and steps toward `ink` on translucent glass to
		 * hold contrast at 100% clarity.
		 */
		const currentCheck = option.current && (
			<Check
				data-picker-current-check=""
				data-disabled={option.disabled ? "" : undefined}
				className={cn(
					"size-3.5 shrink-0",
					option.disabled ? "text-warning" : !quick && "text-accent",
				)}
				aria-label={t("ui.chat.pickers.picker_host.current")}
			/>
		);
		const signInCaveat = option.model?.needsSignIn
			? t("ui.chat.pickers.destination_pickers.needs_sign_in660cb8")
			: "";
		return (
			/* biome-ignore lint/a11y/useFocusableInteractive: focus stays in the search input; the active option is announced through aria-activedescendant. */
			// biome-ignore lint/a11y/useValidAriaProps: `aria-description` is ARIA 1.3, supported by the Chromium this app ships on; it keeps route context out of the option's accessible name
			<div
				id={id}
				// biome-ignore lint/a11y/useFocusableInteractive: focus stays in the search input; the active option is announced through aria-activedescendant.
				// biome-ignore lint/a11y/useSemanticElements: a type-to-filter combobox option cannot be a native <option>.
				role="option"
				aria-selected={isActive}
				aria-disabled={option.disabled || undefined}
				// The route context rides `aria-description`, not the label flow: the
				// option's accessible NAME stays its own label + subtitle + meta, while
				// the active-descendant announcement still names the provider route.
				aria-description={option.ariaContext || undefined}
				// `data-current` is a HOOK, not a style: it marks the row the owner
				// reports as the model in force, for the a11y tree and for the harness's
				// assertions. It is deliberately unstyled — the visible mark is the
				// accent check beside the label, which does not depend on the attribute
				// existing (design D11).
				data-current={option.current || undefined}
				data-hovered={isHovered || undefined}
				data-picked={isPicked || undefined}
				/*
				 * The ROW'S OWN VALUE, so a scene picks a named row rather than a position or
				 * a label: `fast-picker-options.ts` already publishes `on`/`off` as the value
				 * it posts, and the label beside it is catalogue copy a locale may reword.
				 */
				data-option-value={option.value}
				data-picker-model-row={modelRow ? "" : undefined}
				title={modelRow ? `${option.label} — ${option.value}` : undefined}
				onMouseEnter={() => onHover(index)}
				onMouseDown={(event) => {
					// mousedown, not click: keeps focus in the search input, the same
					// reason the composer popup does it.
					event.preventDefault();
					onPick(option, index);
				}}
				/*
				 * No cursor class, on purpose. This row is `role="option"`, so the base
				 * layer's rule gives it the pointer; an explicit utility here would ALSO
				 * beat that rule's disabled arm, and a disabled row (`aria-disabled`,
				 * above) would then advertise a click it cannot take.
				 */
				className={cn(
					modelRow
						? "relative flex h-8 min-h-8 items-center gap-1 rounded-sm px-1"
						: cn(
								"flex items-start gap-3 rounded-sm py-1.5",
								quick ? "min-h-8 items-center px-2.5" : "px-2",
							),
					/*
					 * MODEL rows carry their pointer/active/pending fills in
					 * `styles/index.css` (`[data-picker-model-row]`): one 6%/11%
					 * ink-mix step toward the theme ink on whichever well the row
					 * is drawn on, so the selection is a filled target rather than
					 * an always-on 1px perimeter. Both placements (anchored and the
					 * centered fallback) paint that same treatment; glass keeps its
					 * translucent 5%/10% step.
					 */
					!modelRow && !anchored && isActive && "bg-sunken",
					// Keep the keyboard target legible even if the selected theme's tint is subtle.
					quick &&
						!modelRow &&
						!anchored &&
						isActive &&
						"outline-solid outline-1 -outline-offset-1 outline-control",
					/*
					 * A REFUSED ROW IS NOT INVITED (review round 1, U2): the hover wash is
					 * this picker's "you may click this" signal everywhere else, and a row
					 * that keeps `cursor: not-allowed` while painting the same wash gives
					 * the pointer two contradictory answers. The wash and its structural
					 * half (the outline below) are gated on `!option.disabled` together -
					 * half a hover mark is a defect of its own - while the cursor and the
					 * reason stay.
					 */
					!modelRow &&
						!anchored &&
						isHovered &&
						!isActive &&
						!option.disabled &&
						"bg-accent-wash",
					// The structural half of both marks; see the block comment above for
					// why the wash alone is not enough in every theme. Model rows are
					// measured against their actual well in `scripts/contrast-contract.mjs`
					// instead (`[data-picker-model-row]`), so they take the filled
					// treatment and no perimeter.
					!modelRow &&
						!anchored &&
						(isPicked || (isHovered && !isActive && !option.disabled)) &&
						"outline-solid outline-1 -outline-offset-1 outline-control",
					option.disabled && "text-ink-disabled",
				)}
			>
				{modelRow ? (
					<>
						{modelDivider && (
							<span
								aria-hidden="true"
								data-picker-recents-divider=""
								className="pointer-events-none absolute inset-x-2 bottom-0 h-px bg-hairline"
							/>
						)}
						<span className="flex size-3.5 shrink-0 items-center justify-center">
							{option.current ? (
								currentCheck
							) : modelRecentCue ? (
								<History
									aria-hidden="true"
									data-picker-recents-cue=""
									className="size-3.5 shrink-0 text-ink-dim"
								/>
							) : null}
						</span>
						<span
							className={cn(
								"min-w-0 flex-1 truncate text-body-sm",
								isActive && "font-medium",
								option.disabled ? "text-ink-disabled" : "text-ink",
							)}
						>
							{option.label}
						</span>
						{signInCaveat && (
							<span
								data-picker-signin-caveat=""
								className={cn(
									"shrink-0 text-meta",
									option.disabled ? "text-ink-dim" : "text-ink-muted",
								)}
							>
								{signInCaveat}
							</span>
						)}
						{modelShowRoute ? (
							<span
								data-picker-route-track=""
								className="flex w-20 shrink-0 items-center justify-end gap-1.5"
							>
								{isPicked ? (
									<Spinner size="sm" label={busyLabel} />
								) : (
									<span
										data-picker-route=""
										className={cn(
											"min-w-0 truncate text-end text-meta",
											option.disabled ? "text-ink-dim" : "text-ink-muted",
										)}
									>
										{option.model?.providerName ?? option.routeLabel ?? ""}
									</span>
								)}
							</span>
						) : (
							<span className="flex size-3.5 shrink-0 items-center justify-center">
								{isPicked && <Spinner size="sm" label={busyLabel} />}
							</span>
						)}
					</>
				) : (
					<>
						<span
							className={cn("flex min-w-0 flex-1 flex-col", quick && "gap-0.5")}
						>
							<span className="flex items-center gap-2">
								<span
									className={cn(
										"truncate text-body-sm",
										// Mark Enter's target with weight so it reads without colour.
										anchored && isActive && "font-medium",
										option.disabled ? "text-ink-disabled" : "text-ink",
									)}
								>
									{option.label}
								</span>
								{currentCheck}
							</span>
							{option.description && (
								/*
								 * `title` ON A `truncate` LINE, and only that combination needs it (review
								 * round 1, MINOR 3). This span clips, and since design D6 replaced the
								 * pickers' raw `live: wedged` token with the catalogue's own sentence it now
								 * carries the LONGEST label in the app - "Not answering · process alive (last
								 * heartbeat 4m ago)" - so a clip can hide the half that says which state the
								 * row is in. The host caps at `max-w-xl` and the sentence measures ~300px at
								 * this role, so it fits on one line in the default width and the tooltip is
								 * what covers the narrower case, rather than a claim that it never clips.
								 *
								 * NOT A SHADOWING TOOLTIP: the option row itself carries no `title`, so this
								 * is the innermost one and it hides nothing - which is the failure
								 * `chat-session-status.tsx` had to have removed from the sidebar's rows.
								 */
								<span
									className={cn(
										"truncate text-meta",
										quick && "tabular-nums",
										/*
										 * THE REASON STEPS DOWN ON A REFUSED ROW (review round 1, D5):
										 * measured, the first draft made the explanation the loudest text on
										 * the row (7.24:1) while the name it explains sat at 1.99:1 - the eye
										 * landed on the reason instead of the profile. `ink-dim` brings it to
										 * the caption's own weight - the two tie at 5.25:1 on the dark
										 * ground, corrected in review round 2 from an earlier "under the
										 * caption" claim this file no longer makes - so the reason no longer
										 * outranks the row's name and the row reads as one quiet unit.
										 */
										option.disabled ? "text-ink-dim" : "text-ink-muted",
									)}
									title={option.description}
								>
									{option.description}
								</span>
							)}
						</span>
						{isPicked ? (
							/* The picked row's mark, held until the operation settles (design D3).
				   It replaces the meta slot rather than adding a second element, so the
				   row does not change height while the answer is pending. */
							<span className="shrink-0">
								<Spinner size="sm" label={busyLabel} />
							</span>
						) : option.meta ? (
							<span
								className={cn(
									option.wrapMeta
										? "max-w-[58%] shrink-0 whitespace-normal text-end text-meta [overflow-wrap:anywhere]"
										: "shrink-0 font-mono text-mono-sm tabular-nums",
									// The stronger tonal fills still need readable metadata.
									anchored && !option.disabled
										? "text-ink-muted"
										: "text-ink-dim",
								)}
							>
								{option.meta}
							</span>
						) : null}
					</>
				)}
			</div>
		);
	},
);
PickerRow.displayName = "PickerRow";

export const PickerHost: FC<PickerHostProps> = ({
	open,
	onClose,
	title,
	description,
	quick,
	options,
	matcher = filterPickerOptions,
	loading = false,
	loadError = null,
	notice = null,
	noticeDetail = null,
	emptyText = t("ui.chat.pickers.picker_host.nothing_matches"),
	emptyAction,
	searchPlaceholder = t("ui.chat.pickers.picker_host.search"),
	onPick,
	form,
	onSubmit,
	submitLabel = t("ui.chat.pickers.picker_host.apply"),
	submitDisabled = false,
	actions,
	result = null,
	busy = false,
	picksWhileBusy = false,
	blockedHint,
	busyText,
	busyLabel = t("ui.chat.pickers.picker_host.applying_the_changea9b670"),
	wide = false,
	shell = "dialog",
	contentClassName,
	bodyLabel,
	toolbar,
	filterBar,
	stickyGroups = false,
	body,
	bodyScrolls = false,
}) => {
	const locale = useI18nLocale();
	const listId = useId();
	const titleId = useId();
	const descriptionId = useId();
	const isQuick = quick !== undefined;
	const origin = quick?.anchor;
	const isEffort = quick?.kind === "effort";
	const isModel = quick?.kind === "model";
	/*
	 * Model-only compact presentation: the provider navigator's items (actual
	 * providers, current model's provider first) and the header action that
	 * sits beside the search field. `providerFilter` is the browsing filter —
	 * suspended while a query is typed, restored when it clears — and never
	 * changes the active model or refetches the catalogue.
	 */
	const modelProviders = isModel ? (quick?.modelProviders ?? []) : [];
	const [providerFilter, setProviderFilter] = useState("all");
	const [rovingProvider, setRovingProvider] = useState("all");
	const providerRailRef = useRef<HTMLFieldSetElement>(null);
	const providerButtonsRef = useRef(new Map<string, HTMLButtonElement>());
	/*
	 * The named provider navigator's items: All first, then the current model's
	 * provider, then the remaining providers in first-seen catalogue order. Each
	 * count is the number of UNIQUE scoped selectors on that route, including
	 * promoted recent rows (they are the same option objects, moved not copied).
	 */
	const modelRailItems = useMemo(() => {
		void locale;
		if (!isModel) return [];
		const scopedOptions = options ?? [];
		const all = new Set<string>();
		const counts = new Map<string, Set<string>>();
		for (const option of scopedOptions) {
			all.add(option.value);
			const route = option.routeLabel ?? option.model?.provider ?? "";
			if (!route) continue;
			let seen = counts.get(route);
			if (!seen) {
				seen = new Set<string>();
				counts.set(route, seen);
			}
			seen.add(option.value);
		}
		const currentProvider =
			scopedOptions.find((option) => option.current)?.routeLabel ?? null;
		const orderedProviders = [
			...(currentProvider &&
			modelProviders.some((provider) => provider.id === currentProvider)
				? [currentProvider]
				: []),
			...modelProviders
				.map((provider) => provider.id)
				.filter((id) => id !== currentProvider),
		];
		const byId = new Map(
			modelProviders.map((provider) => [provider.id, provider]),
		);
		return [
			{
				id: "all",
				label: t("ui.chat.pickers.models.all_providers"),
				count: all.size,
				current: false,
			},
			...orderedProviders.flatMap((id) => {
				const provider = byId.get(id);
				if (!provider) return [];
				return [
					{
						id,
						label: provider.label,
						count: counts.get(id)?.size ?? 0,
						current: id === currentProvider,
					},
				];
			}),
		];
	}, [isModel, modelProviders, options, locale]);
	// The command can return after the composer has shed or replaced its chip.
	// Do not pin a popup to the empty rect a detached or hidden chip reports.
	const anchor =
		origin?.isConnected && origin.getClientRects().length ? origin : null;
	const anchorRef = useMemo(() => ({ current: anchor }), [anchor]);
	const dismissedOutsideRef = useRef(false);
	const previousFocusRef = useRef<HTMLElement | null>(null);
	/*
	 * Hide the native browser view for a dialog or the unanchored fallback.
	 *
	 * `WebContentsView` paints ABOVE all DOM (`browser-view-policy.ts`), so a
	 * picker opened over `/browser` would be a dialog the user cannot see. That was
	 * invisible until panels could be opened from a page that is not chat: every
	 * presentation used to route to `/chat` first, which unmounts the browser
	 * surface, so the accident of the navigation was what kept the view out of the
	 * way. Registered here, in the one funnel BOTH hosts render through, rather
	 * than in each panel, so a picker added tomorrow inherits it.
	 */
	// Anchored popups instead use PopoverContent's measured overlap policy.
	useSuppressBrowserView(open && !anchor, "dialog", "panel-picker");
	const [query, setQuery] = useState("");
	// Reserve the populated model envelope while filtering, but not across a
	// catalogue status or notice change: the old chrome could leave less than
	// one row's worth of space for the recovered list.
	const modelBodyRef = useRef<HTMLDivElement>(null);
	const modelReceiptRef = useRef<HTMLDivElement>(null);
	const [modelSearchHeight, setModelSearchHeight] = useState<number>();
	// Latest healthy pre-receipt height of the model body envelope while showing
	// a list, so docking an in-flow refusal receipt below `[role="listbox"]`
	// preserves the outer shell height (0px jump) without overlaying any rows.
	const modelRestHeightRef = useRef<number | undefined>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: catalogue status and notice invalidate the measured envelope, regardless of their new values.
	useLayoutEffect(() => {
		if (isModel) {
			setModelSearchHeight(undefined);
			modelRestHeightRef.current = undefined;
		}
	}, [isModel, loading, loadError, notice]);
	const parkedEffortFocus = useRef(false);
	const effortListFocused = useRef(false);
	// The keyboard's selection: the row Enter picks, and the row
	// `aria-activedescendant` names. Moved by the arrow keys only — see
	// `hovered` for why the pointer does not steer it.
	const [active, setActive] = useState(0);
	/*
	 * Which ROW the highlight is on, held by identity beside the index above, and
	 * whether that row is the USER's (UX U1/U2).
	 *
	 * WHY AN INDEX IS NOT ENOUGH. The picker's list is not static any more: the
	 * automatic provider listing lands ~2.3 s after open and re-lists again on the
	 * 15-minute cadence, so `filtered` changes identity repeatedly while the user
	 * is reading. The old placement rule could not tell a change the USER caused
	 * (typing, which narrows the list) from one they did not (a listing arriving),
	 * so the arriving rows pulled the keyboard back to the current model: measured
	 * on this change's own harness, highlight on row 3 with the footer reading
	 * `Enter picks Anthropic: Claude Haiku 4.5`, then back to row 0 and
	 * `Enter picks Claude Opus 5` when the listing landed — and again on every
	 * cadence tick, for as long as the dialog stays open.
	 *
	 * `activeValueRef` is the row's `value` as last placed, `steeredRef` says that
	 * placement was the user's own input, and `retargeted` names the row Enter now
	 * picks when the user's row VANISHES from the list under it (U2) — a selection
	 * is a model, not a slot, so that case has to be said out loud rather than
	 * silently re-pointing Enter at whatever moved into the slot.
	 */
	const activeValueRef = useRef<string | null>(null);
	const steeredRef = useRef(false);
	const placedQueryRef = useRef<string | null>(null);
	const placedFilterRef = useRef<string>("all");
	const [retargeted, setRetargeted] = useState<{
		lost: string;
		label: string;
	} | null>(null);
	// The pointer's position and the picked row's mark, one reducer (see
	// `pickerListReducer`): both are the LIST's interaction state, they expire on
	// different edges, and keeping them together is what makes "the pointer left"
	// and "the operation settled" two separate transitions rather than two
	// effects racing over the same state.
	const [list, dispatch] = useReducer(pickerListReducer, PICKER_LIST_INITIAL);
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);

	/*
	 * Whether the body overflows, and whether there is content below the current
	 * scroll position. Two booleans because the two treatments differ in when
	 * they apply: the rule marks where the body ends and stays for as long as the
	 * body is scrollable at all, while the fade is a promise that the list
	 * CONTINUES and so must retract at the bottom — drawn on overflow alone it
	 * ghosts the final row, the bug `canvas-tabs.tsx` hit with this same
	 * treatment on its horizontal strip.
	 */
	const [bodyOverflows, setBodyOverflows] = useState(false);
	const [bodyHasMoreBelow, setBodyHasMoreBelow] = useState(false);

	/*
	 * Whether the ring the global `:focus-visible` rule draws is suppressed right
	 * now, because the focus it would decorate is the OPEN focus rather than the
	 * user's.
	 *
	 * Chromium matches `:focus-visible` for a programmatically focused scroll
	 * region, so `onOpenAutoFocus` below — which focuses the body so a keyboard
	 * user can PageDown straight into the content — painted a 2px accent outline
	 * around the whole body. The dialog's own `overflow-hidden` clips its left and
	 * right segments, so what reached the screen was two full-bleed accent rules
	 * across the panel, absent in every state whose body overflows and loudest in
	 * the quietest ones; the design round read them, reasonably, as decoration
	 * (D1). Deleting the outline instead would take the ring off the keyboard user
	 * it exists for, so it is suppressed only until that user's own first event:
	 * a Tab onto the region or a click into it clears the mark, and every later
	 * focus gets the ring again. Suppression rides Tailwind's `outline-none` — the
	 * token route the rule in `styles/index.css` documents — rather than adding a
	 * second focus rule beside the one that already owns this decision.
	 */
	const [suppressOpenFocusRing, setSuppressOpenFocusRing] = useState(true);

	/*
	 * Measurement is attached by a REF CALLBACK rather than by an effect over a
	 * ref object, and that is load-bearing here.
	 *
	 * The body renders inside Radix's dialog portal, so on the first commit the
	 * ref object is still null when an effect would run: the element does not
	 * exist yet. An effect keyed on `[bodyScrolls, body]` therefore measured
	 * nothing and never re-ran, leaving a genuinely overflowing table with no
	 * fold treatment at all — measured at 414px of content in a 252px box with
	 * neither class applied. A ref callback fires when the node actually
	 * attaches, which is the moment there is something to measure.
	 *
	 * The observers then track reality: the box resizes when the dialog does, and
	 * the CONTENT resizes when a query settles under it — a `/usage` ask that
	 * returns eleven reports replaces a three-block skeleton, and only the
	 * child's box changes. Watching the scroll container alone misses exactly the
	 * transition that creates the overflow.
	 */
	const cleanupBodyBox = useRef<(() => void) | null>(null);
	const bodyRegionRef = useRef<HTMLDivElement | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `body` is deliberately a dependency though the callback never reads it. Changing the body replaces the observed child nodes, and a stable callback identity would leave React holding the original attachment with a `ResizeObserver` still watching detached nodes — so the growth that creates the overflow is never seen. The new identity IS the re-subscription.
	const bodyBoxRef = useCallback(
		(box: HTMLDivElement | null) => {
			cleanupBodyBox.current?.();
			cleanupBodyBox.current = null;
			if (!box) {
				setBodyOverflows(false);
				setBodyHasMoreBelow(false);
				return;
			}
			/* 1px: `scrollHeight` and `clientHeight` round independently, so a body
			   that does not overflow can measure a fraction over and a fully
			   scrolled one a fraction under. Below anything a user can scroll to and
			   above the rounding noise — the same threshold, and the same reason, as
			   `canvas-tabs.tsx`. */
			const measure = () => {
				const hidden = box.scrollHeight - box.clientHeight;
				setBodyOverflows(hidden > 1);
				setBodyHasMoreBelow(hidden - box.scrollTop > 1);
			};
			measure();
			box.addEventListener("scroll", measure, { passive: true });
			let observer: ResizeObserver | undefined;
			if (typeof ResizeObserver !== "undefined") {
				observer = new ResizeObserver(measure);
				observer.observe(box);
				for (const child of box.children) observer.observe(child);
			}
			cleanupBodyBox.current = () => {
				box.removeEventListener("scroll", measure);
				observer?.disconnect();
			};
		},
		// `body` is not read, but swapping it replaces the observed children, and
		// a new callback identity is what makes React re-attach and re-measure
		// against the new content.
		[body],
	);

	/*
	 * The body box, kept reachable for the panel shell's initial focus.
	 *
	 * A second callback rather than a second ref on the element: React calls one
	 * ref per node, and the measurement above MUST stay on the node itself. The
	 * wrapper still re-subscribes whenever `bodyBoxRef` changes identity, which
	 * is the property the comment above depends on.
	 */
	const attachBodyBox = useCallback(
		(box: HTMLDivElement | null) => {
			bodyRegionRef.current = box;
			bodyBoxRef(box);
		},
		[bodyBoxRef],
	);

	/* The Close button (header icon in quick pickers, footer action in dialogs): the fallback focus target when no body is mounted. */
	const closeButtonRef = useRef<HTMLButtonElement>(null);

	const hasList = options !== undefined;
	/*
	 * The filter is a pure exported function so its rule is executable from a
	 * test (`filterPickerOptions`) rather than only reachable through a mounted
	 * dialog — the discipline `pickerBodyKind` and the reducer follow here. A
	 * surface with a rule of its own passes it in (`matcher`) rather than the
	 * default being widened for everyone.
	 */
	const filtered = useMemo(
		() => (options ? (isEffort ? options : matcher(options, query)) : []),
		[isEffort, matcher, options, query],
	);
	/*
	 * The model browsing filter is applied BEFORE the visible index space, and
	 * a nonblank query suspends it so search always covers the whole current
	 * credential scope (the matcher's flat cross-provider result). Clearing the
	 * query restores whatever provider was being browsed.
	 */
	const modelSearching = isModel && query.trim() !== "";
	const providerMissing =
		providerFilter !== "all" &&
		!modelProviders.some((provider) => provider.id === providerFilter);
	const modelProviderFilter =
		isModel && !modelSearching && !providerMissing ? providerFilter : "all";
	const scopedFiltered = useMemo(() => {
		if (!isModel || modelProviderFilter === "all") return filtered;
		return filtered.filter(
			(option) => option.routeLabel === modelProviderFilter,
		);
	}, [filtered, isModel, modelProviderFilter]);
	// Grouping is for reading; it must not change what Enter picks.
	const quickTarget = isQuick
		? ((
				(!query.trim() &&
					scopedFiltered.find(
						(option) => option.current && !option.disabled,
					)) ||
				scopedFiltered.find((option) => !option.disabled)
			)?.value ?? null)
		: undefined;

	/*
	 * THE ONE INDEX SPACE the mark, the footer, `aria-activedescendant`, the
	 * scroll target, the click path and `pick` all read (UX U5).
	 *
	 * WHY IT IS A VALUE AND NOT AN AGREEMENT. The list renders GROUPED: options
	 * arrive in the order their source listed them and the dialog re-sorts them
	 * into the sections the user reads (`Signed in` first), so the rendered order
	 * is a PERMUTATION of `filtered`. Ids and `isActive` come from a running index
	 * over the rendered order, and while `active` indexed `filtered` the two
	 * spaces diverged wherever the orders did: measured on the operator's own
	 * catalogue shape, pressing ArrowDown eight times with no query left the MARK
	 * on `openai/gpt-6-luna` while the footer said `Enter picks x-ai/grok-4.7` and
	 * Enter sent `openrouter/x-ai/grok-4.7`. The click path had the same split —
	 * clicking a row sent the option the OLD index space held at that position, so
	 * the band stayed on the row above. Pre-existing on `origin/main`, and fixed
	 * here because this change leans on exactly this contract: the automatic
	 * listing moves rows under a highlight and every claim about "the row the user
	 * chose" is a claim about this index.
	 *
	 * `filtered` remains what the filter produced — the same SET, its own order —
	 * which is why the counts and the empty decision below can read either.
	 */
	const grouped = useMemo(() => {
		const groups = new Map<string, PickerOption[]>();
		for (const option of scopedFiltered) {
			const key = option.group ?? "";
			const bucket = groups.get(key);
			if (bucket) bucket.push(option);
			else groups.set(key, [option]);
		}
		return [...groups.entries()];
	}, [scopedFiltered]);
	/*
	 * The model list is already in display order — promoted recents first, then
	 * provider sections each with switchable rows before connect-only rows — and
	 * no longer renders group headings, so grouping never reorders it. Every
	 * other picker keeps the grouped order byte for byte.
	 */
	const ordered = useMemo(
		() => (isModel ? scopedFiltered : grouped.flatMap(([, rows]) => rows)),
		[isModel, scopedFiltered, grouped],
	);

	/**
	 * The row Enter would pick, by name.
	 *
	 * The footer states it (UX U1): the keyboard's row can be scrolled out of view,
	 * and the pointer does not steer it (design D2), so a WORD is what tells the
	 * user which model the key is about to switch them to without moving the
	 * pointer or fighting their scroll.
	 */
	const activeLabel = ordered[active]?.label ?? null;
	/*
	 * The provider whose sign-in Enter would START, when the keyboard's row is
	 * one whose pick opens Connect rather than switching (design review round 1,
	 * D2): the footer names the verb the key will actually perform — "Enter
	 * connects zai" — instead of promising a switch the pick will not make.
	 */
	const activeOption = ordered[active];
	const hasVisibleRows = !loading && !loadError && ordered.length > 0;
	const footerRowCount =
		isQuick && (!hasVisibleRows || !activeOption || activeOption.disabled)
			? 0
			: scopedFiltered.length;
	const activeConnectProvider =
		activeOption?.action?.kind === "connect"
			? activeOption.action.provider
			: null;

	// Reset per open so a re-opened picker never carries a stale filter or focus ring state.
	const resetOpen = useCallback(() => {
		if (!open) return;
		dismissedOutsideRef.current = false;
		setQuery("");
		setProviderFilter("all");
		setRovingProvider("all");
		placedFilterRef.current = "all";
		setModelSearchHeight(undefined);
		modelRestHeightRef.current = undefined;
		setSuppressOpenFocusRing(true);
		setActive(0);
		// The placement the fresh open owns, not the user's: the highlight goes back
		// to the current model and nothing about the last dialog's row is carried.
		activeValueRef.current = null;
		steeredRef.current = false;
		placedQueryRef.current = null;
		setRetargeted(null);
		dispatch({ type: "reset" });
	}, [open]);
	useLayoutEffect(() => {
		if (isQuick) resetOpen();
	}, [isQuick, resetOpen]);
	useEffect(() => {
		if (!isQuick) resetOpen();
	}, [isQuick, resetOpen]);
	// The picked row's mark is held until the operation SETTLES, not until the
	// next render: the point of it is to say which row the backend is answering
	// about, so it must survive every frame the answer is pending.
	useEffect(() => {
		if (!busy) dispatch({ type: "settle" });
	}, [busy]);
	/*
	 * THE HIGHLIGHT, RE-PLACED WHENEVER THE OPTION LIST MOVES. The decision itself
	 * is `pickerPlacement` above (UX U1/U2) — it is a function rather than an
	 * inline rule so that the cases that made this change necessary are pinned by
	 * tests instead of by a rendered frame (`scripts/picker-feedback.test.mjs`).
	 * This effect only reads and writes the three facts the rule needs: the row
	 * the user is on, whether that row is theirs, and the search the placement was
	 * last made for.
	 *
	 * `active` is a dependency so the clamp reads the live index; every branch is
	 * idempotent when it re-runs (a held row resolves to the index already in
	 * `active`), so an arrow keypress cannot be undone by the effect it triggers.
	 */
	const placeActive = useCallback(() => {
		if (!open) return;
		const queryChanged = placedQueryRef.current !== query;
		placedQueryRef.current = query;
		/*
		 * An explicit provider switch is a deliberate filter transition, not an
		 * asynchronous row loss: it resets scroll and placement without emitting
		 * "the row you were on is gone" (which stays for genuine data changes).
		 */
		const providerChanged = placedFilterRef.current !== modelProviderFilter;
		placedFilterRef.current = modelProviderFilter;
		const placed = pickerPlacement({
			options: ordered,
			held: activeValueRef.current,
			active,
			query,
			queryChanged,
			steered: steeredRef.current,
			quickTarget,
			// The sentence already on screen, so the rule can retire it the moment
			// the row it is about is listed again (UX U7).
			retarget: retargeted,
		});
		activeValueRef.current = placed.held;
		steeredRef.current = placed.steered;
		setActive(placed.index);
		// `undefined` means this pass has nothing to say about the sentence: the one
		// set by the pass that LOST the row must survive the pass that re-placed the
		// highlight, which is this component's own next render - a fix that cleared
		// it there measured 137 samples of the sentence never once on screen. A pass
		// that DOES have something to say returns the sentence, or `null` to retire
		// it (the lost row listed again, or the user's own typing).
		if (placed.retargeted !== undefined) setRetargeted(placed.retargeted);
		if (isQuick)
			revealQuickRow(
				listRef.current,
				`${listId}-${placed.index}`,
				queryChanged || providerChanged,
				stickyGroups ? PICKER_STICKY_HEADER_HEIGHT : 0,
			);
	}, [
		ordered,
		active,
		query,
		retargeted,
		quickTarget,
		isQuick,
		listId,
		open,
		stickyGroups,
		modelProviderFilter,
	]);
	// Placement and reveal share the same index and commit before paint. A second
	// effect using the previous index could scroll straight back to the stale row.
	useLayoutEffect(() => {
		if (isQuick) placeActive();
	}, [isQuick, placeActive]);
	useEffect(() => {
		if (!isQuick) placeActive();
	}, [isQuick, placeActive]);
	/*
	 * A query change scrolls the list back to its top (UX U6).
	 *
	 * Typing with the list scrolled to `scrollTop: 2200` left the offset where it
	 * was: the rows narrowed 1450 -> 271 and the best match sat ABOVE the fold, so
	 * the user asked for a narrower set and was shown its middle. The active-row
	 * effect below only runs when `active` MOVES, and a filter that keeps index 0
	 * active moves nothing — which is also why a scroll alone never brings the
	 * keyboard's row back.
	 *
	 * The suppression is the honest form of this effect: `query` is the TRIGGER
	 * rather than an input — the body reads nothing and the reset is what the
	 * change causes — and biome's rule cannot tell the two apart.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: a query change is the trigger; the effect deliberately reads nothing.
	useEffect(() => {
		if (!isQuick) listRef.current?.scrollTo({ top: 0 });
	}, [query, isQuick]);
	useEffect(() => {
		if (isQuick) return;
		const row = listRef.current?.querySelector<HTMLElement>(
			`[id="${listId}-${active}"]`,
		);
		row?.scrollIntoView?.({ block: "nearest" });
	}, [active, listId, isQuick]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: an anchor change can replace the portal and its scrollport without changing the visible rows.
	useLayoutEffect(() => {
		const list = listRef.current;
		// The first reveal above also covers DOM hosts without ResizeObserver.
		if (
			!isQuick ||
			!hasVisibleRows ||
			!list ||
			typeof ResizeObserver === "undefined"
		)
			return;
		// Popper can shrink the scrollport after its first collision measurement.
		// Follow the committed target when that happens, not an old row index.
		const observer = new ResizeObserver(() => {
			const row = list.querySelector<HTMLElement>('[aria-selected="true"]');
			if (row)
				revealQuickRow(
					list,
					row.id,
					false,
					stickyGroups ? PICKER_STICKY_HEADER_HEIGHT : 0,
				);
		});
		observer.observe(list);
		return () => observer.disconnect();
	}, [anchor, hasVisibleRows, isQuick, stickyGroups]);

	const pick = useCallback(
		async (option: PickerOption | undefined) => {
			if (!option || option.disabled || (busy && !picksWhileBusy)) return;
			/*
			 * A CONNECT PICK IS NOT MARKED (QA round 1, Q-1).
			 *
			 * The mark and its spinner say an operation is answering about this row,
			 * and they clear off a `busy` transition — but a needs-sign-in pick
			 * starts no session operation (it opens the Connect dialog), so `busy`
			 * never moves, the settle effect never fires, and the row kept a
			 * "Switching the model" spinner that never went away. The mark is not
			 * set here at all: the dialog that opens is the pick's own feedback,
			 * and a spinner may only describe an operation that actually runs.
			 */
			if (option.action?.kind !== "connect") {
				dispatch({ type: "pick", value: option.value });
			}
			await onPick?.(option.value, option);
		},
		[onPick, busy, picksWhileBusy],
	);
	/*
	 * Handler identities the memoized rows depend on.
	 *
	 * `pick` moves when `busy` or the adapter's callback moves, and a new
	 * identity for it would invalidate every row's props and re-render the whole
	 * list on each pick — the cost memoization exists to remove. The ref keeps
	 * the identity stable while still calling the current closure; row callbacks
	 * are the only readers.
	 */
	const pickRef = useRef(pick);
	useEffect(() => {
		pickRef.current = pick;
	}, [pick]);
	const pickRow = useCallback((option: PickerOption, index: number) => {
		/*
		 * The click moves the keyboard's row to what it clicked (UX U1).
		 *
		 * Without it, a click left the highlight on the row the arrows had last
		 * reached — measured at 1492px away, off screen — so the one row still
		 * marked as "selected" was one the user never chose, for the whole wait.
		 * The picker's own footers, the row marks and the picked row's `aria-
		 * selected` all read `active`, so this is what makes the mark and the
		 * action agree after a pointer pick.
		 *
		 * Hover still does NOT steer it (design D2): only an action moves the
		 * selection, and the pointer's own action is the click.
		 */
		activeValueRef.current = option.value;
		steeredRef.current = true;
		setRetargeted(null);
		setActive(index);
		void pickRef.current(option);
	}, []);
	const setHoveredIndex = useCallback(
		(index: number | null) =>
			dispatch(index === null ? { type: "leave" } : { type: "hover", index }),
		[],
	);
	const clearHovered = useCallback(() => dispatch({ type: "leave" }), []);
	const revealProviderButton = useCallback((node: HTMLButtonElement | null) => {
		const rail = providerRailRef.current;
		if (!node || !rail) return;
		const railRect = rail.getBoundingClientRect();
		const box = node.getBoundingClientRect();
		if (box.top < railRect.top) rail.scrollTop -= railRect.top - box.top;
		else if (box.bottom > railRect.bottom)
			rail.scrollTop += box.bottom - railRect.bottom;
		if (box.left < railRect.left) rail.scrollLeft -= railRect.left - box.left;
		else if (box.right > railRect.right)
			rail.scrollLeft += box.right - railRect.right;
	}, []);
	useEffect(() => {
		if (!isModel || rovingProvider === "all") return;
		if (!modelProviders.some((provider) => provider.id === rovingProvider))
			setRovingProvider("all");
	}, [isModel, modelProviders, rovingProvider]);
	/*
	 * An explicit provider change is a deliberate filter transition: clear the
	 * pointer preview and any steering (so nothing claims "the row you were on
	 * is gone"), place the highlight in the new view through the placement
	 * effect (current enabled option if present, else first enabled, revealed
	 * with the scroll reset), and hand focus back to the search field so typing
	 * keeps working from where the person already is.
	 */
	const activateProvider = useCallback((id: string) => {
		setProviderFilter(id);
		setRovingProvider(id);
		activeValueRef.current = null;
		steeredRef.current = false;
		setRetargeted(null);
		dispatch({ type: "leave" });
		setActive(0);
		inputRef.current?.focus({ preventScroll: true });
	}, []);
	const onProviderKeyDown = useCallback(
		(event: KeyboardEvent<HTMLButtonElement>, id: string) => {
			const ids = modelRailItems.map((item) => item.id);
			let index = ids.indexOf(id);
			if (index < 0) return;
			const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
			const forward = rtl ? "ArrowLeft" : "ArrowRight";
			const backward = rtl ? "ArrowRight" : "ArrowLeft";
			if (event.key === "ArrowDown" || event.key === forward) {
				index = (index + 1) % ids.length;
			} else if (event.key === "ArrowUp" || event.key === backward) {
				index = (index - 1 + ids.length) % ids.length;
			} else if (event.key === "Home") {
				index = 0;
			} else if (event.key === "End") {
				index = ids.length - 1;
			} else {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const nextId = ids[index] ?? "all";
			setRovingProvider(nextId);
			const node = providerButtonsRef.current.get(nextId) ?? null;
			node?.focus({ preventScroll: true });
			revealProviderButton(node);
		},
		[modelRailItems, revealProviderButton],
	);

	const onKeyDown = useCallback(
		(event: KeyboardEvent<HTMLElement>) => {
			if (event.key === "Tab" && isQuick) {
				// Any keyboard Tab exit retires open-focus suppression so returning
				// via Shift+Tab displays the crisp rounded accent ring.
				setSuppressOpenFocusRing(false);
				return;
			}
			if (event.nativeEvent.isComposing || (isQuick && event.keyCode === 229))
				return;
			if (isQuick && (loading || loadError)) return;
			if (event.key === "ArrowDown" && ordered.length > 0) {
				event.preventDefault();
				// The highlight is the user's from here on (UX U1): a listing that
				// arrives while they are moving through the rows must not take it.
				const next = (active + 1) % ordered.length;
				activeValueRef.current = ordered[next]?.value ?? null;
				steeredRef.current = true;
				setRetargeted(null);
				clearHovered();
				setActive(next);
			} else if (event.key === "ArrowUp" && ordered.length > 0) {
				event.preventDefault();
				const next =
					(Math.max(0, active) - 1 + ordered.length) % ordered.length;
				activeValueRef.current = ordered[next]?.value ?? null;
				steeredRef.current = true;
				setRetargeted(null);
				clearHovered();
				setActive(next);
			} else if (
				(event.key === "PageDown" ||
					event.key === "PageUp" ||
					event.key === "Home" ||
					event.key === "End") &&
				ordered.length > 0 &&
				!event.shiftKey &&
				!event.ctrlKey &&
				!event.metaKey &&
				!event.altKey &&
				((event.key !== "Home" && event.key !== "End") || query === "")
			) {
				/*
				 * Coarse travel through a long model catalogue: PageDown/PageUp move
				 * one rendered page (clamped at the ends), Home/End jump to the
				 * first/last row. Home/End stay native while a query is typed (they
				 * belong to the search input's caret) and no key here fires with a
				 * modifier held, so Shift+Home still selects text. Same state updates
				 * as the arrows so the mark and Enter agree.
				 */
				event.preventDefault();
				const current = Math.max(0, Math.min(ordered.length - 1, active));
				const step = pickerPageStep(
					listRef.current?.clientHeight ?? 0,
					measurePickerRowPitch(listRef.current),
				);
				const next =
					event.key === "Home"
						? 0
						: event.key === "End"
							? ordered.length - 1
							: event.key === "PageDown"
								? Math.min(ordered.length - 1, current + step)
								: Math.max(0, current - step);
				activeValueRef.current = ordered[next]?.value ?? null;
				steeredRef.current = true;
				setRetargeted(null);
				clearHovered();
				setActive(next);
			} else if (event.key === "Enter") {
				event.preventDefault();
				if (hasList && ordered.length > 0 && onPick) {
					void pick(ordered[active]);
				} else if (onSubmit && !submitDisabled && !busy) {
					void onSubmit();
				}
			}
		},
		[
			ordered,
			active,
			query,
			hasList,
			onPick,
			onSubmit,
			submitDisabled,
			busy,
			pick,
			clearHovered,
			isQuick,
			loading,
			loadError,
		],
	);

	const handleFormSubmit = useCallback(
		(event: FormEvent) => {
			event.preventDefault();
			if (onSubmit && !submitDisabled && !busy) void onSubmit();
		},
		[onSubmit, submitDisabled, busy],
	);

	// Which of the four body states this render is in. The decision is a pure
	// export so its order (loading before error before empty) is asserted rather
	// than re-derived from the JSX each time this component is touched.
	const bodyKind = pickerBodyKind({
		loading,
		loadError,
		rowCount: scopedFiltered.length,
	});
	// If the effort ladder is still loading, Close is a real control, not a
	// fake search field. Transfer focus on arrival only if it is still parked
	// there; never pull back a user who has tabbed to another action.
	useLayoutEffect(() => {
		if (!isEffort || !open) return;
		if (bodyKind === "list" && parkedEffortFocus.current) {
			parkedEffortFocus.current = false;
			if (document.activeElement === closeButtonRef.current)
				listRef.current?.focus({ preventScroll: true });
			else setSuppressOpenFocusRing(false);
		} else if (bodyKind !== "list" && effortListFocused.current) {
			// The focused list was removed by a loading/error/empty transition.
			effortListFocused.current = false;
			parkedEffortFocus.current = true;
			closeButtonRef.current?.focus({ preventScroll: true });
		}
	}, [isEffort, open, bodyKind]);

	// Track the healthy pre-receipt height of the Model list body so rendering an
	// in-flow refusal receipt below `[role="listbox"]` holds the exact popover
	// height (0px jump) without overlaying or clipping the bottom rows.
	// biome-ignore lint/correctness/useExhaustiveDependencies: option list and notice changes can resize the resting list body even on hosts without ResizeObserver.
	useLayoutEffect(() => {
		if (!open || !isModel || result || bodyKind !== "list") return;
		const node = modelBodyRef.current;
		if (!node) return;
		const measure = () => {
			const height = node.getBoundingClientRect().height;
			if (height > 0) modelRestHeightRef.current = height;
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [open, isModel, result, bodyKind, ordered, notice]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: receipt text is the reset trigger; the user can scroll the same receipt without it resetting on unrelated renders.
	useLayoutEffect(() => {
		if (modelReceiptRef.current) modelReceiptRef.current.scrollTop = 0;
	}, [result?.text]);

	// Flat index across groups, so arrow keys walk the visible order.
	let flatIndex = -1;

	const openFocus = (event: Event) => {
		event.preventDefault();
		if (isQuick) {
			previousFocusRef.current =
				document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
			if (isEffort) {
				parkedEffortFocus.current = !listRef.current;
				(listRef.current ?? closeButtonRef.current)?.focus({
					preventScroll: true,
				});
			} else {
				inputRef.current?.focus({ preventScroll: true });
			}
			return;
		}
		// A panel has no search; focus the scrollable body or its close control.
		if (shell === "panel") {
			bodyRegionRef.current?.focus();
			if (!bodyRegionRef.current) closeButtonRef.current?.focus();
			return;
		}
		inputRef.current?.focus();
	};
	const onOpenChange = (next: boolean) => {
		if (!next)
			(dismissedOutsideRef.current
				? (quick?.onCloseOutside ?? onClose)
				: onClose)();
	};
	const onInteractOutside = (event: CustomEvent<{ originalEvent: Event }>) => {
		const target = event.detail.originalEvent.target;
		const sibling =
			target instanceof Element
				? target.closest("[data-composer-picker]")
				: null;
		if (
			quick?.ignoreOutside?.() ||
			(target instanceof Node && anchor?.contains(target)) ||
			(sibling &&
				anchor
					?.closest(".composer-dock-picker-host, [data-lo-session-strip]")
					?.contains(sibling))
		) {
			// The owning strip handles its own toggle/retarget. The rail's outer
			// group also contains Approvals, which opens its own popover instead.
			event.preventDefault();
			return;
		}
		dismissedOutsideRef.current = true;
	};
	const onCloseAutoFocus = (event: Event) => {
		event.preventDefault();
		// A genuine outside interaction already chose its target. Only keyboard
		// or in-picker dismissal should return to the invocation instead.
		if (dismissedOutsideRef.current || quick?.onCloseOutside) return;
		const target = origin?.isConnected ? origin : previousFocusRef.current;
		if (target?.isConnected) target.focus({ preventScroll: true });
	};

	/*
	 * Three-tier concentric radii: 16px (`rounded-frame`) outer shell with 6px
	 * (`px-1.5`) rim -> 10px (`rounded-md`) inset well with 4px (`p-1`) padding
	 * -> 6px (`rounded-sm`) rows, search input and controls. Effort widens to
	 * 352px so both the default checkbox label and the footer hint fit cleanly
	 * on single lines without crowding. Model is the compact well: 472px wide,
	 * capped at 456px with the session default row (432px in draft), and is the
	 * query container its narrow (<400px) provider strip reflows inside.
	 */
	/*
	 * Literal class strings, not a template: Tailwind scans source text, so an
	 * interpolated `min(...)` candidate is never generated and the frame had no
	 * max-height at all.
	 */
	const modelFrameMaxHeight = toolbar
		? {
				anchored:
					"max-h-[min(28.5rem,var(--radix-popover-content-available-height),calc(100dvh-1rem))]",
				fallback: "max-h-[min(28.5rem,calc(100dvh-1rem))]",
			}
		: {
				anchored:
					"max-h-[min(27rem,var(--radix-popover-content-available-height),calc(100dvh-1rem))]",
				fallback: "max-h-[min(27rem,calc(100dvh-1rem))]",
			};
	const compactFrame = cn(
		"flex flex-col gap-0 rounded-frame p-0",
		quick?.kind === "effort"
			? "w-[min(22rem,calc(100vw-1rem))] max-w-[22rem] overflow-y-auto overscroll-contain"
			: quick?.kind === "model"
				? "w-[min(29.5rem,calc(100vw-1rem))] max-w-[29.5rem] @container/modelpicker overflow-hidden"
				: "w-[min(28rem,calc(100vw-1rem))] max-w-[28rem] overflow-y-auto overscroll-contain",
	);
	// A supplied empty context suppresses the line; effort still needs its
	// actionable description when there is no ladder to offer.
	const headerText = quick?.context ?? description;
	// No honest chip anchor for a typed command. Radix's nonmodal Dialog
	// fallback retains viewport centering without adding a scrim or focus trap.
	const Root = anchor ? Popover : Dialog;
	const Content = anchor ? PopoverContent : DialogContent;
	const placement = anchor
		? {
				side: "top" as const,
				align: "start" as const,
				collisionPadding: 8,
				"aria-labelledby": titleId,
				"aria-describedby": descriptionId,
				// Inherit `PopoverContent`'s canonical `data-glass-overlay=""` so
				// anchored Model/Effort follow Window glass and palette hue just
				// like the composer dock they open from, keeping the shared sheen.
				"data-lo-floating-finish": "",
				className: cn(
					compactFrame,
					isModel
						? modelFrameMaxHeight.anchored
						: "max-h-[var(--radix-popover-content-available-height)]",
				),
			}
		: {
				showClose: !isQuick,
				className: isQuick
					? cn(
							compactFrame,
							isModel
								? modelFrameMaxHeight.fallback
								: "max-h-[calc(100dvh-1rem)]",
						)
					: cn(
							"gap-0 p-0",
							shell === "panel" ? "max-w-5xl" : wide ? "max-w-3xl" : "max-w-xl",
							"overflow-hidden rounded-lg",
							contentClassName,
						),
			};
	// Captures read this stable tone marker instead of guessing the outcome
	// from localized receipt text (also the draft selection readback contract).
	const resultOutput = result && (
		<output
			data-picker-result={result.tone}
			className={cn(
				isModel
					? "block rounded-sm border px-2.5 py-1.5 text-meta wrap-anywhere"
					: "block rounded-md border px-3 py-2 text-body-sm",
				TONE_CLASS[result.tone],
			)}
		>
			<p className="whitespace-pre-wrap">{result.text}</p>
			{result.detail && (
				<div className="mt-2 font-mono text-mono-sm">{result.detail}</div>
			)}
		</output>
	);
	const footerHintText = blockedHint
		? blockedHint
		: pickerFooterHint({
				busy,
				hasList,
				rowCount: footerRowCount,
				activeLabel,
				activeConnectProvider,
				busyText,
				retargetedLabel: retargeted?.label ?? null,
			});
	/*
	 * Model compact list derivations. Promoted recents lead the visible order
	 * in both views; in browse they get one History cue (on the first
	 * non-current recent row, in the leading mark slot, so nothing moves and no
	 * heading is spent) and a zero-height inset hairline after the run. With no
	 * recents, or when the run is the entire list, neither is drawn.
	 */
	const modelRows = isModel ? ordered : [];
	const showModelRail = isModel && !modelSearching && modelProviders.length > 1;
	const modelRecentsRun = (() => {
		if (!isModel || modelSearching) return 0;
		let run = 0;
		for (const option of modelRows) {
			if (option.groupKind !== "recents") break;
			run += 1;
		}
		return run;
	})();
	const showRecentsCue =
		modelRecentsRun > 0 && modelRecentsRun < modelRows.length;
	const recentCueIndex = showRecentsCue
		? modelRows.findIndex(
				(option, index) => index < modelRecentsRun && !option.current,
			)
		: -1;
	const effectiveRoving =
		modelRailItems.some((item) => item.id === rovingProvider) ||
		rovingProvider === "all"
			? rovingProvider
			: "all";
	const modelListBody = (() => {
		const renderModelRow = (option: PickerOption, index: number) => (
			<PickerRow
				key={option.value}
				id={`${listId}-${index}`}
				option={option}
				index={index}
				isActive={index === active}
				isHovered={index === list.hovered}
				isPicked={list.picked === option.value}
				quick={isQuick}
				anchored={isQuick && !!anchor}
				modelRow
				modelShowRoute={modelSearching || modelProviderFilter === "all"}
				modelRecentCue={index === recentCueIndex}
				modelDivider={showRecentsCue && index === modelRecentsRun - 1}
				onHover={setHoveredIndex}
				onPick={pickRow}
				busyLabel={busyLabel}
			/>
		);
		if (!showRecentsCue) {
			return modelRows.map(renderModelRow);
		}
		return (
			<>
				{/* biome-ignore lint/a11y/useSemanticElements: a fieldset would add default box styling and a legend; this div is the accessible name of the promoted recents run inside the listbox. */}
				<div
					role="group"
					aria-label={t("ui.chat.pickers.destination_pickers.recents")}
					data-picker-recents-group=""
				>
					{modelRows.slice(0, modelRecentsRun).map(renderModelRow)}
				</div>
				{modelRows
					.slice(modelRecentsRun)
					.map((option, offset) =>
						renderModelRow(option, modelRecentsRun + offset),
					)}
			</>
		);
	})();
	const listBodyContent = (
		<>
			{/* The partial-listing note, ABOVE the body rather than instead of
			    it: `catalogue.data` still holds the rows the other providers
			    answered with (design D4). */}
			{notice && (
				<Tooltip content={noticeDetail}>
					<p className="shrink-0 px-2 pb-2 text-body-sm text-warning">
						{notice}
					</p>
				</Tooltip>
			)}
			{bodyKind === "loading" ? (
				<div className="flex h-24 items-center justify-center">
					<Spinner size="md" label={t("ui.chat.pickers.picker_host.loading")} />
				</div>
			) : bodyKind === "error" ? (
				<p className="px-2 py-3 text-body-sm text-danger">{loadError}</p>
			) : bodyKind === "empty" ? (
				emptyAction ? (
					/*
					 * A block rather than a bare sentence when the state carries an action:
					 * the paragraph keeps its own inset, and the control sits under it on
					 * the reading column, so the two read as one message.
					 */
					<div className="flex flex-col items-start gap-2 px-2 py-3">
						<p className="text-body-sm text-ink-dim">{emptyText}</p>
						{emptyAction}
					</div>
				) : (
					<p className="px-2 py-3 text-body-sm text-ink-dim">{emptyText}</p>
				)
			) : isModel ? (
				<div className="flex min-h-0 flex-1 gap-1 @max-[400px]/modelpicker:flex-col @max-[400px]/modelpicker:gap-0">
					{showModelRail && (
						<fieldset
							ref={providerRailRef}
							aria-label={t("ui.chat.pickers.models.filter_by_provider")}
							data-picker-provider-nav=""
							className={cn(
								"m-0 flex max-h-[320px] min-w-0 shrink-0 flex-col gap-0 overflow-y-auto overscroll-contain border-0 p-0",
								modelRailWidthClass(modelRailItems.length),
								"@max-[400px]/modelpicker:h-8 @max-[400px]/modelpicker:max-h-8 @max-[400px]/modelpicker:w-full @max-[400px]/modelpicker:max-w-full @max-[400px]/modelpicker:shrink-0 @max-[400px]/modelpicker:flex-row @max-[400px]/modelpicker:items-center @max-[400px]/modelpicker:gap-1 @max-[400px]/modelpicker:overflow-x-auto @max-[400px]/modelpicker:overflow-y-hidden",
							)}
						>
							{modelRailItems.map((item) => {
								const pressed = modelProviderFilter === item.id;
								return (
									<button
										key={item.id}
										ref={(node) => {
											if (node) providerButtonsRef.current.set(item.id, node);
											else providerButtonsRef.current.delete(item.id);
										}}
										type="button"
										data-picker-provider={item.id}
										data-picker-hover={pressed ? undefined : ""}
										aria-pressed={pressed}
										tabIndex={effectiveRoving === item.id ? 0 : -1}
										title={t("ui.chat.pickers.models.provider_total", {
											provider: item.label,
											count: item.count,
										})}
										onClick={() => activateProvider(item.id)}
										onKeyDown={(event) => onProviderKeyDown(event, item.id)}
										className={cn(
											"flex h-8 min-h-8 w-full shrink-0 items-center gap-1 rounded-sm px-1 text-start text-meta",
											"@max-[400px]/modelpicker:h-6 @max-[400px]/modelpicker:min-h-6 @max-[400px]/modelpicker:w-auto",
											pressed
												? "font-medium text-ink"
												: "font-normal text-ink-muted",
										)}
									>
										<span className="relative me-1 flex size-5 shrink-0 items-center justify-center @max-[400px]/modelpicker:me-0 @max-[400px]/modelpicker:size-[18px]">
											{item.id === "all" ? (
												<span
													data-picker-provider-mark="all"
													aria-hidden="true"
													className="flex size-5 items-center justify-center @max-[400px]/modelpicker:size-[18px]"
												>
													<LayoutGrid
														aria-hidden="true"
														className="size-4 @max-[400px]/modelpicker:size-3"
													/>
												</span>
											) : (
												<ProviderMark compact id={item.id} brand={item.label} />
											)}
											{item.current && (
												/*
												 * ONE earned status mark: a 12px accent circle on
												 * the mark's lower logical-end corner. The name
												 * stays the control's visible label; this only
												 * announces which provider is in force (the
												 * localized "current" name the inline check
												 * used to carry).
												 */
												<span
													data-picker-current-badge=""
													role="img"
													aria-label={t("ui.chat.pickers.picker_host.current")}
													className="absolute -end-[4px] -bottom-[4px] flex size-3 items-center justify-center rounded-full bg-accent text-on-accent"
												>
													<Check
														aria-hidden="true"
														className="size-2.5"
														strokeWidth={3}
													/>
												</span>
											)}
										</span>
										<span
											data-picker-provider-name=""
											className="min-w-0 flex-1 truncate @max-[400px]/modelpicker:flex-none"
										>
											{item.label}
										</span>
										<span
											data-picker-provider-count=""
											className={cn(
												"shrink-0 text-end text-meta tabular-nums",
												pressed ? "text-ink-muted" : "text-ink-dim",
											)}
										>
											{item.count}
										</span>
									</button>
								);
							})}
						</fieldset>
					)}
					<div
						ref={listRef}
						id={listId}
						/* biome-ignore lint/a11y/useSemanticElements: rich command rows need a listbox, not a native select. */
						role="listbox"
						aria-label={title}
						// Model is steered by its combobox; the effort list itself
						// owns keyboard navigation and the current active descendant.
						tabIndex={isEffort ? 0 : -1}
						data-picker-open-focus={
							isEffort && suppressOpenFocusRing ? "true" : undefined
						}
						aria-activedescendant={
							isEffort && activeOption ? `${listId}-${active}` : undefined
						}
						onKeyDown={isEffort ? onKeyDown : undefined}
						onFocus={
							isEffort
								? () => {
										effortListFocused.current = true;
									}
								: undefined
						}
						onBlur={
							isEffort
								? () => {
										effortListFocused.current = false;
										setSuppressOpenFocusRing(false);
									}
								: undefined
						}
						// The pointer's highlight is cleared when it leaves the list, so a
						// hover left over from somewhere else can never read as the
						// keyboard's selection (design D2).
						onMouseLeave={clearHovered}
						// Let the native scrollbar signal overflow; a mask also dims the
						// keyboard target when it lands at the bottom of the scrollport.
						// The model listbox never takes a mask: its active row must stay
						// full contrast.
						className={cn(
							"overflow-y-auto",
							isQuick
								? cn(
										"overscroll-contain [overflow-anchor:none]",
										isEffort
											? "min-h-8 max-h-48 rounded-sm"
											: isModel
												? "min-h-[120px] max-h-[320px] min-w-0 flex-1 @max-[400px]/modelpicker:max-h-[288px]"
												: "min-h-0 max-h-64 flex-1",
									)
								: "max-h-[min(50vh,420px)]",
						)}
					>
						{isModel
							? modelListBody
							: grouped.map(([group, rows], groupIndex) => {
									const headingId = group
										? `${listId}-group-${groupIndex}`
										: undefined;
									return (
										<div
											key={group || "ungrouped"}
											role={stickyGroups && group ? "group" : undefined}
											aria-labelledby={
												stickyGroups && group ? headingId : undefined
											}
											className={
												stickyGroups
													? cn(groupIndex > 0 && "mt-1")
													: isQuick && anchor
														? "space-y-0.5"
														: undefined
											}
										>
											{group &&
												(stickyGroups ? (
													<p
														id={headingId}
														className="sticky top-0 z-10 m-0 flex h-7 min-w-0 items-center justify-between gap-2 rounded-none px-2.5 picker-sticky-heading text-meta"
													>
														<span className="flex min-w-0 items-center gap-1.5">
															{rows[0]?.groupKind === "recents" && (
																<History
																	aria-hidden="true"
																	className="size-3.5 shrink-0 text-ink-dim"
																/>
															)}
															<span
																data-picker-group-name=""
																className="truncate font-medium text-ink-muted"
															>
																{group}
															</span>
														</span>
														<span
															data-picker-group-count=""
															className="shrink-0 tabular-nums text-ink-dim"
														>
															{rows.length}
														</span>
													</p>
												) : (
													<p
														className={cn(
															"pb-1 text-ink-dim text-meta",
															isQuick
																? cn(
																		"px-2.5 font-medium",
																		groupIndex === 0 ? "pt-1" : "pt-2",
																	)
																: "px-2 pt-2",
														)}
													>
														{group}
													</p>
												))}
											{rows.map((option) => {
												flatIndex += 1;
												const index = flatIndex;
												return (
													<PickerRow
														key={option.value}
														id={`${listId}-${index}`}
														option={option}
														index={index}
														isActive={index === active}
														isHovered={index === list.hovered}
														isPicked={list.picked === option.value}
														quick={isQuick}
														anchored={isQuick && !!anchor}
														onHover={setHoveredIndex}
														onPick={pickRow}
														busyLabel={busyLabel}
													/>
												);
											})}
										</div>
									);
								})}
					</div>
				</div>
			) : (
				<div
					ref={listRef}
					id={listId}
					/* biome-ignore lint/a11y/useSemanticElements: rich command rows need a listbox, not a native select. */
					role="listbox"
					aria-label={title}
					// Model is steered by its combobox; the effort list itself
					// owns keyboard navigation and the current active descendant.
					tabIndex={isEffort ? 0 : -1}
					data-picker-open-focus={
						isEffort && suppressOpenFocusRing ? "true" : undefined
					}
					aria-activedescendant={
						isEffort && activeOption ? `${listId}-${active}` : undefined
					}
					onKeyDown={isEffort ? onKeyDown : undefined}
					onFocus={
						isEffort
							? () => {
									effortListFocused.current = true;
								}
							: undefined
					}
					onBlur={
						isEffort
							? () => {
									effortListFocused.current = false;
									setSuppressOpenFocusRing(false);
								}
							: undefined
					}
					// The pointer's highlight is cleared when it leaves the list, so a
					// hover left over from somewhere else can never read as the
					// keyboard's selection (design D2).
					onMouseLeave={clearHovered}
					// Let the native scrollbar signal overflow; a mask also dims the
					// keyboard target when it lands at the bottom of the scrollport.
					// The model listbox never takes a mask: its active row must stay
					// full contrast.
					className={cn(
						"overflow-y-auto",
						isQuick
							? cn(
									"overscroll-contain [overflow-anchor:none]",
									isEffort
										? "min-h-8 max-h-48 rounded-sm"
										: isModel
											? "min-h-[120px] max-h-[320px] min-w-0 flex-1 @max-[400px]/modelpicker:max-h-[288px]"
											: "min-h-0 max-h-64 flex-1",
								)
							: "max-h-[min(50vh,420px)]",
					)}
				>
					{isModel
						? modelListBody
						: grouped.map(([group, rows], groupIndex) => {
								const headingId = group
									? `${listId}-group-${groupIndex}`
									: undefined;
								return (
									<div
										key={group || "ungrouped"}
										role={stickyGroups && group ? "group" : undefined}
										aria-labelledby={
											stickyGroups && group ? headingId : undefined
										}
										className={
											stickyGroups
												? cn(groupIndex > 0 && "mt-1")
												: isQuick && anchor
													? "space-y-0.5"
													: undefined
										}
									>
										{group &&
											(stickyGroups ? (
												<p
													id={headingId}
													className="sticky top-0 z-10 m-0 flex h-7 min-w-0 items-center justify-between gap-2 rounded-none px-2.5 picker-sticky-heading text-meta"
												>
													<span className="flex min-w-0 items-center gap-1.5">
														{rows[0]?.groupKind === "recents" && (
															<History
																aria-hidden="true"
																className="size-3.5 shrink-0 text-ink-dim"
															/>
														)}
														<span
															data-picker-group-name=""
															className="truncate font-medium text-ink-muted"
														>
															{group}
														</span>
													</span>
													<span
														data-picker-group-count=""
														className="shrink-0 tabular-nums text-ink-dim"
													>
														{rows.length}
													</span>
												</p>
											) : (
												<p
													className={cn(
														"pb-1 text-ink-dim text-meta",
														isQuick
															? cn(
																	"px-2.5 font-medium",
																	groupIndex === 0 ? "pt-1" : "pt-2",
																)
															: "px-2 pt-2",
													)}
												>
													{group}
												</p>
											))}
										{rows.map((option) => {
											flatIndex += 1;
											const index = flatIndex;
											return (
												<PickerRow
													key={option.value}
													id={`${listId}-${index}`}
													option={option}
													index={index}
													isActive={index === active}
													isHovered={index === list.hovered}
													isPicked={list.picked === option.value}
													quick={isQuick}
													anchored={isQuick && !!anchor}
													onHover={setHoveredIndex}
													onPick={pickRow}
													busyLabel={busyLabel}
												/>
											);
										})}
									</div>
								);
							})}
				</div>
			)}
		</>
	);
	const searchInput = (
		<div className="relative">
			<Search
				className={cn(
					"-translate-y-1/2 pointer-events-none absolute top-1/2 start-2.5 size-4",
					isModel ? "text-ink-muted" : "text-ink-dim",
				)}
				aria-hidden="true"
			/>
			<Input
				ref={inputRef}
				role="combobox"
				aria-label={
					isQuick
						? (searchPlaceholder ?? t("ui.chat.pickers.picker_host.search"))
						: undefined
				}
				aria-expanded={isQuick ? bodyKind === "list" : true}
				aria-controls={!isQuick || bodyKind === "list" ? listId : undefined}
				aria-activedescendant={
					(!isQuick || bodyKind === "list") && ordered[active]
						? `${listId}-${active}`
						: undefined
				}
				aria-autocomplete="list"
				data-picker-open-focus={
					isQuick && suppressOpenFocusRing ? "true" : undefined
				}
				value={query}
				onChange={(event) => {
					const value = event.target.value;
					if (isQuick) clearHovered();
					if (isModel) {
						if (!value) setModelSearchHeight(undefined);
						else if (!query && bodyKind === "list") {
							const height =
								modelBodyRef.current?.getBoundingClientRect().height;
							if (height) setModelSearchHeight(height);
						}
					}
					setQuery(value);
				}}
				onBlur={isQuick ? () => setSuppressOpenFocusRing(false) : undefined}
				onKeyDown={onKeyDown}
				placeholder={
					searchPlaceholder ??
					(isQuick ? t("ui.chat.pickers.picker_host.search") : undefined)
				}
				className={cn(
					"ps-8",
					isQuick && "h-8 rounded-sm border-0 pe-2.5 caret-ink",
					isModel
						? "text-body placeholder:text-ink-muted @max-[400px]/modelpicker:text-body-sm"
						: isQuick && "text-body-sm",
					/*
					 * Model's field is the anchored shell's quieter elevated/sunken
					 * mix on both placements (styles/index.css, model-only). The
					 * other quick pickers keep their sunken fallback field.
					 */
					isQuick && !anchor && !isModel && "bg-sunken",
				)}
				autoComplete="off"
				spellCheck={false}
			/>
		</div>
	);
	// Hold the Model well envelope height while filtering OR while displaying an
	// in-flow receipt on a multi-row list (at least ~2 rows tall so the shrunken
	// listbox always keeps >= 1 full option visible beside the receipt).
	const modelReceiptHeight =
		isModel &&
		result &&
		bodyKind === "list" &&
		modelRestHeightRef.current !== undefined &&
		modelRestHeightRef.current >= 104
			? modelRestHeightRef.current
			: undefined;
	const modelLockedHeight = isModel
		? ((query ? modelSearchHeight : undefined) ?? modelReceiptHeight)
		: undefined;
	/*
	 * The model detail/status line: one 24px row outside the list. It follows
	 * the keyboard-active model (or the genuinely hovered row while the pointer
	 * rests on one, reverting on leave or key input — a preview that never
	 * changes what Enter picks), and is reused for busy, blocked, retargeted and
	 * connect feedback so those states stay visible rather than tooltip-only.
	 */
	const hoveredOption =
		isModel && list.hovered !== null ? ordered[list.hovered] : undefined;
	const modelDetailOption = isModel
		? (hoveredOption ?? activeOption)
		: undefined;
	let modelDetailText = "";
	let modelDetailSr: string | null = null;
	let modelDetailBusy = false;
	let modelDetailTitle: string | undefined;
	if (isModel) {
		if (blockedHint) {
			modelDetailText = blockedHint;
		} else if (busy) {
			modelDetailBusy = true;
			modelDetailText =
				busyText ?? t("ui.chat.pickers.picker_host.applying_the_change");
		} else if (retargeted?.label) {
			modelDetailText = t(
				"ui.chat.pickers.picker_host.the_row_you_were_on_is_gone_enter_picks",
				{ retargetedlabel: retargeted.label },
			);
		} else if (activeConnectProvider) {
			modelDetailText = t("ui.chat.pickers.models.connect_action", {
				provider: activeOption?.model?.providerName ?? activeConnectProvider,
			});
		} else {
			const line = pickerModelDetailLine(modelDetailOption, hasVisibleRows);
			modelDetailText = line.text;
			modelDetailSr = line.sr;
		}
		if (modelDetailOption) {
			modelDetailTitle = `${modelDetailOption.label} — ${modelDetailOption.value}`;
		}
	}
	return (
		<Root open={open} onOpenChange={onOpenChange} modal={!isQuick}>
			{anchor && <PopoverAnchor virtualRef={anchorRef} />}
			<Content
				{...placement}
				data-quick-picker={quick?.kind}
				data-picker-placement={
					isQuick ? (anchor ? "anchored" : "fallback") : undefined
				}
				onOpenAutoFocus={openFocus}
				onCloseAutoFocus={isQuick ? onCloseAutoFocus : undefined}
				onInteractOutside={isQuick ? onInteractOutside : undefined}
				onEscapeKeyDown={
					isQuick
						? (event) => {
								// The IME owns Escape during composition, even outside React's input handler.
								if (event.isComposing || event.keyCode === 229)
									event.preventDefault();
							}
						: undefined
				}
			>
				{isModel ? (
					anchor ? (
						<div className="sr-only">
							<h2 id={titleId}>{title}</h2>
							<p id={descriptionId}>
								{description ?? title}{" "}
								{t(
									"ui.chat.pickers.picker_host.arrows_move_enter_picks_esc_closes",
								)}
							</p>
						</div>
					) : (
						<div className="sr-only">
							<DialogTitle>{title}</DialogTitle>
							<DialogDescription>
								{description ?? title}{" "}
								{t(
									"ui.chat.pickers.picker_host.arrows_move_enter_picks_esc_closes",
								)}
							</DialogDescription>
						</div>
					)
				) : isQuick ? (
					<div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2.5 pb-2">
						{anchor ? (
							<h2
								id={titleId}
								className="shrink-0 font-medium text-body-sm text-ink"
							>
								{title}
							</h2>
						) : (
							<DialogTitle className="shrink-0 font-medium text-body-sm">
								{title}
							</DialogTitle>
						)}
						<div className="flex min-w-0 items-center gap-1.5">
							{headerText && (
								<p
									className={cn(
										"min-w-0 text-ink-dim text-meta",
										quick.context && "truncate",
									)}
									title={quick.contextTitle ?? (quick.context || undefined)}
								>
									{headerText}
								</p>
							)}
							{/* Top-right close keeps the footer uncluttered and holds
							 * `closeButtonRef` for Effort's loading-state focus park. */}
							<Button
								ref={closeButtonRef}
								data-picker-close=""
								data-picker-hover=""
								variant="ghost"
								size="icon-sm"
								type="button"
								className="-me-1 shrink-0"
								aria-label={pickerPrimaryLabel({ busy, result })}
								onBlur={
									isEffort
										? () => {
												// Tabbing away while focus is parked during cold load
												// retires open-focus suppression so returning to the
												// Effort list later shows the crisp accent ring.
												if (parkedEffortFocus.current)
													setSuppressOpenFocusRing(false);
											}
										: undefined
								}
								onClick={onClose}
							>
								<X aria-hidden="true" />
							</Button>
						</div>
						{anchor ? (
							<p id={descriptionId} className="sr-only">
								{description ?? title}
							</p>
						) : (
							<DialogDescription className="sr-only">
								{description ?? title}
							</DialogDescription>
						)}
					</div>
				) : (
					<div className="flex flex-col gap-1 px-5 pt-5 pe-12">
						<DialogTitle className="text-heading text-ink">{title}</DialogTitle>
						{description ? (
							<DialogDescription className="text-body-sm text-ink-muted">
								{description}
							</DialogDescription>
						) : (
							<DialogDescription className="sr-only">{title}</DialogDescription>
						)}
					</div>
				)}

				{isQuick && hasList ? (
					isModel ? (
						<div className="flex min-h-0 flex-1 flex-col px-1.5 py-1.5">
							<div
								data-picker-well=""
								className="relative flex min-h-0 flex-1 flex-col rounded-md p-1"
							>
								<div
									data-picker-model-header=""
									className="flex shrink-0 items-center gap-1"
								>
									<div className="min-w-0 flex-1">{searchInput}</div>
									{quick?.modelHeaderAction}
									<Button
										ref={closeButtonRef}
										data-picker-close=""
										data-picker-hover=""
										variant="ghost"
										size="icon-sm"
										type="button"
										className="shrink-0"
										aria-label={pickerPrimaryLabel({ busy, result })}
										onClick={onClose}
									>
										<X aria-hidden="true" />
									</Button>
								</div>
								{filterBar && (
									/*
									 * No horizontal padding here: the scope button's OWN 6px
									 * inline padding is the inset, so its glyph and the detail /
									 * default labels below it share one visible start edge
									 * (well padding 4px + 6px).
									 */
									<div
										data-picker-filter-bar=""
										className="mt-1 min-w-0 shrink-0"
									>
										{filterBar}
									</div>
								)}
								<div
									ref={modelBodyRef}
									data-picker-model-body=""
									style={
										modelLockedHeight !== undefined
											? { height: modelLockedHeight }
											: undefined
									}
									className="mt-1 flex min-h-0 flex-col"
								>
									{listBodyContent}
									{/* Render the Model receipt in-flow below `[role="listbox"]`
									 * inside the height-locked envelope so refusals never shift the
									 * outer popover or toolbar controls AND never overlay or clip
									 * the bottom listbox rows. */}
									{resultOutput && (
										<div
											ref={modelReceiptRef}
											data-picker-receipt=""
											className="mt-1 max-h-[min(5rem,45%)] shrink-0 overflow-y-auto overscroll-contain"
										>
											{resultOutput}
										</div>
									)}
								</div>
								<div
									data-picker-model-detail=""
									title={modelDetailTitle}
									className="relative mt-1 flex h-6 min-h-6 shrink-0 items-center gap-1.5 px-1.5 text-meta text-ink-muted"
								>
									{/*
									 * ONE inset hairline marking the top of the
									 * contextual facts, drawn inside the existing 24px
									 * line so the list -> facts -> persistent setting read
									 * adds no layout row.
									 */}
									<span
										aria-hidden="true"
										data-picker-detail-divider=""
										className="pointer-events-none absolute inset-x-1.5 top-0 h-px bg-hairline"
									/>
									{modelDetailBusy && <Spinner size="xs" />}
									{/* The sr sentence replaces this abbreviation for AT when both
									    would say the same price (see pickerModelDetail). */}
									<span
										data-picker-model-detail-text=""
										aria-hidden={modelDetailSr ? true : undefined}
										className="min-w-0 truncate"
									>
										{modelDetailText}
									</span>
									{modelDetailSr && (
										<span className="sr-only">{modelDetailSr}</span>
									)}
								</div>
								{toolbar && (
									/*
									 * No horizontal padding here: the default row's own 6px
									 * inset is the gutter, so its label starts on the same
									 * edge as the detail line above (well padding 4px + 6px).
									 */
									<div className="flex min-h-6 shrink-0 items-center">
										{toolbar}
									</div>
								)}
							</div>
						</div>
					) : (
						<div className="flex min-h-0 flex-col px-1.5">
							<div
								data-picker-well=""
								className="relative flex min-h-0 flex-col rounded-md p-1"
							>
								{!isEffort && (
									<div className="shrink-0">
										{searchInput}
										<div
											className="mx-1.5 my-1 h-px divider-inset"
											aria-hidden="true"
										/>
										{filterBar && (
											<div data-picker-filter-bar="" className="min-w-0 pb-1">
												{filterBar}
											</div>
										)}
									</div>
								)}
								<div
									style={
										modelLockedHeight !== undefined
											? { height: modelLockedHeight }
											: undefined
									}
									className="flex min-h-0 flex-col"
								>
									{listBodyContent}
								</div>
							</div>
						</div>
					)
				) : (
					<>
						{hasList && !isEffort && (
							<div className="px-5 pt-4">{searchInput}</div>
						)}
						{!hasList && !body && (
							// A form-only picker still needs one focus target for Enter/Esc.
							<input
								ref={inputRef}
								className="sr-only"
								aria-hidden="true"
								tabIndex={-1}
								onKeyDown={onKeyDown}
								readOnly
							/>
						)}
						{toolbar && !isQuick && <div className="px-5 pt-3">{toolbar}</div>}
						{hasList && <div className="px-3 pt-3">{listBodyContent}</div>}
					</>
				)}

				{body && (
					/*
					 * A scrolling body announces its own overflow — and only then.
					 *
					 * Without an edge at the fold, content clipped mid-glyph read as a
					 * rendering defect rather than as "there is more below": in the
					 * densest usage frame the cut ran horizontally through a `41%` and
					 * through the card's border mid-stroke, with nothing separating the
					 * body from the footer.
					 *
					 * Two things the first attempt at this got wrong, both measured on
					 * rendered frames (design D4):
					 *
					 * - It was `hairline`, measuring 1.08:1 dark and 1.03:1 light against
					 *   the body above and 1.01:1 against the footer below. This rule is
					 *   the ENTIRE answer to "is there more below", so by branding § 2's
					 *   own test — would removing it lose information? — it is structural
					 *   and sits on the 3:1 floor, which only `border-control` carries.
					 * - It drew from the flag alone, so six `/usage` states whose content
					 *   ends well above the fold got a boundary under nothing.
					 *
					 * `scrollbar-gutter: stable` stays tied to the FLAG rather than to
					 * measured overflow: it reserves the scrollbar column in every state,
					 * the same call the TUI makes (`SCROLLBAR_GUTTER_CELLS`) and for the
					 * same reason — reserving it only when the bar appears slides every
					 * right-aligned number sideways the moment content overflows. Making
					 * THAT conditional would reintroduce the jump it prevents.
					 *
					 * The rule sits on the WRAPPER rather than on the scrolling box
					 * because the box carries the fade mask, and a mask applies to an
					 * element's border as much as to its content — both on one element
					 * fades out the very rule that has to hold the 3:1 floor.
					 */
					<div className={cn(bodyOverflows && "border-control border-b")}>
						<div
							ref={attachBodyBox}
							/*
							 * The tab stop IS the fix: a panel's content sits below the fold and a
							 * keyboard user has to be able to reach it. (The suppression that used
							 * to sit here was reported as UNUSED - the `region` role satisfies the
							 * rule for this element - so the reasoning is kept and the directive is
							 * not.)
							 */
							role={shell === "panel" ? "region" : undefined}
							aria-label={
								shell === "panel"
									? (bodyLabel ?? PANEL_BODY_LABEL())
									: undefined
							}
							tabIndex={shell === "panel" ? 0 : undefined}
							/*
							 * Detached rather than always-attached with an early return: these fire on
							 * every keystroke and every pointer event inside a scrollable panel body,
							 * and the mark only ever needs to fall once.
							 */
							onKeyDown={
								shell === "panel" && suppressOpenFocusRing
									? () => setSuppressOpenFocusRing(false)
									: undefined
							}
							onPointerDown={
								shell === "panel" && suppressOpenFocusRing
									? () => setSuppressOpenFocusRing(false)
									: undefined
							}
							/*
							 * `data-panel-body` is the scroll target's own name, for the
							 * same reason `[data-detail-section]` exists one surface over:
							 * a frame whose claim is a panel's END has to scroll the real
							 * scroller (the position is browser state no story can set),
							 * and the alternative is a rig selecting on a Tailwind class
							 * it does not own. The panel body is capped at `min(76vh,
							 * 760px)`, so a taller viewport adds margin rather than
							 * reaching the rows below this fold.
							 */
							data-panel-body=""
							className={cn(
								"overflow-y-auto px-5 pt-3",
								shell === "panel"
									? "max-h-[min(76vh,760px)] pb-4"
									: "max-h-[min(60vh,520px)] pb-4",
								shell === "panel" && suppressOpenFocusRing && "outline-none",
								// Unconditional for a panel, for the reason the flag exists:
								// reserving the scrollbar column only when the bar appears slides
								// every right-aligned number sideways the moment content overflows,
								// and a panel is the surface with columns of numbers.
								(bodyScrolls || shell === "panel") &&
									"[scrollbar-gutter:stable]",
								// The last 20px of a CONTINUING list fade out, so a row cut
								// through its glyphs reads as "there is more" rather than as a
								// rendering defect. Clipping to a row boundary instead is not
								// available here: the body holds cards of several heights, so
								// there is no single row pitch to snap to.
								bodyHasMoreBelow &&
									"[mask-image:linear-gradient(to_bottom,black_calc(100%-20px),transparent)]",
							)}
						>
							{body}
						</div>
					</div>
				)}

				{toolbar && isQuick && !isModel && (
					<div className="shrink-0 px-3 pt-2">{toolbar}</div>
				)}

				{form && (
					<form
						onSubmit={handleFormSubmit}
						className={cn(
							"flex flex-col gap-3 px-5",
							isQuick ? "shrink-0 gap-2 px-3 pt-2" : hasList ? "pt-3" : "pt-4",
						)}
					>
						{form}
						{/* Enter inside a text field submits the form; the hidden button is
						 * what makes the browser honour that without a visible duplicate. */}
						<button
							type="submit"
							className="sr-only"
							tabIndex={-1}
							aria-hidden="true"
						/>
					</form>
				)}

				{resultOutput && !isModel && (
					<div className={isQuick ? "shrink-0 px-3 pt-2" : "px-5 pt-3"}>
						{resultOutput}
					</div>
				)}

				{!isModel && (
					<div
						className={cn(
							"flex items-center justify-between gap-3",
							isQuick ? "shrink-0 px-3 pt-1.5 pb-2.5" : "px-5 py-4",
						)}
						data-picker-footer
					>
						{/*
						 * The hint names the row Enter would pick (UX U1). Model keeps a
						 * single-line height (`truncate`) so transitioning between a long
						 * model hint and a busy spinner never shifts controls above it;
						 * Effort widens to fit on one line while still allowing wrap for
						 * longer translations.
						 */}
						<div
							title={isModel && !busy ? footerHintText : undefined}
							className={cn(
								"min-w-0 text-ink-dim text-meta",
								isModel
									? "truncate"
									: isQuick
										? "text-balance wrap-anywhere"
										: "truncate",
							)}
						>
							{blockedHint ? (
								blockedHint
							) : busy ? (
								/*
								 * `Working` was the whole of the feedback while a pick was in flight,
								 * and a cold backend bind measures 1.1-4.2 s — long enough that the
								 * word alone reads as a hang (design D3, latency U2). The adapter
								 * names the change it is making (`busyText`); the picked row's
								 * spinner says which row the answer is about.
								 */
								<span className="flex items-center gap-2 text-ink-muted">
									<Spinner size={isModel ? "xs" : "sm"} />
									<span className={cn(isModel && "truncate")}>
										{footerHintText}
									</span>
								</span>
							) : (
								footerHintText
							)}
						</div>
						{(!isQuick || actions || onSubmit) && (
							<div className="flex items-center gap-2">
								{actions}
								{!isQuick && (
									/*
									 * `Cancel` named an action the control does not take: closing the dialog
									 * does not cancel the switch the owner is already performing — it only
									 * stops the user watching it (design D3). `Close` also ends the two-words-
									 * for-one-action row D15 filed, where the hint beside it read "Esc
									 * closes".
									 */
									<Button
										ref={closeButtonRef}
										data-picker-hover=""
										variant="ghost"
										size="sm"
										type="button"
										onClick={onClose}
									>
										{pickerPrimaryLabel({ busy, result })}
									</Button>
								)}
								{onSubmit && (
									<Button
										variant="primary"
										size="sm"
										type="button"
										onClick={() => void onSubmit()}
										disabled={submitDisabled || busy}
									>
										{submitLabel}
									</Button>
								)}
							</div>
						)}
					</div>
				)}
			</Content>
		</Root>
	);
};

/** Small labelled field row used by the destination forms. */
export const PickerField: FC<{
	label: string;
	hint?: string;
	children: ReactNode;
	htmlFor?: string;
}> = ({ label, hint, children, htmlFor }) => (
	<label className="flex flex-col gap-1" htmlFor={htmlFor}>
		<span className="text-ink-muted text-meta">{label}</span>
		{children}
		{hint && <span className="text-ink-dim text-meta">{hint}</span>}
	</label>
);

/** Two-line key/value used by data views; monospace for machine values. */
export const PickerKeyValue: FC<{
	label: string;
	value: ReactNode;
	mono?: boolean;
}> = ({ label, value, mono = true }) => (
	<div className="flex items-baseline justify-between gap-4 py-1">
		<span className="text-body-sm text-ink-muted">{label}</span>
		<span
			className={cn(
				"text-right text-ink",
				mono ? "font-mono text-mono-sm" : "text-body-sm",
			)}
		>
			{value}
		</span>
	</div>
);

/** Checkbox with an id-associated label; the shape every consent row uses. */
export const PickerCheck: FC<{
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	children: ReactNode;
	tone?: "muted" | "ink";
	/** Keep a consent control inert while its authoritative target is unknown. */
	disabled?: boolean;
	/** Hover tooltip on the label, for a label that can truncate. */
	labelTitle?: string;
	/** Longer accessible explanation announced with the checkbox. */
	labelDescription?: string;
	/** Extra label classes; the caller can tighten the label at narrow widths. */
	labelClassName?: string;
}> = ({
	checked,
	onCheckedChange,
	children,
	tone = "muted",
	disabled = false,
	labelTitle,
	labelDescription,
	labelClassName,
}) => {
	const id = useId();
	return (
		<div data-picker-check="" className="flex items-start gap-2">
			<Checkbox
				className="mt-0.5"
				id={id}
				checked={checked}
				disabled={disabled}
				aria-description={labelDescription}
				onCheckedChange={(next) => onCheckedChange(next === true)}
			/>
			<Label
				htmlFor={id}
				title={labelTitle}
				className={cn(
					"font-normal text-body-sm",
					disabled
						? "text-ink-disabled"
						: tone === "ink"
							? "text-ink"
							: "text-ink-muted",
					labelClassName,
				)}
			>
				{children}
			</Label>
		</div>
	);
};

/**
 * Segmented control over native radio inputs. The track is 10px with 4px
 * padding, so the pills are 6px (concentric radii, § 5); the checked pill is
 * a lightness step, not a shadow.
 */
export function PickerSegment<T extends string>({
	value,
	onChange,
	options,
	label,
}: {
	value: T;
	onChange: (value: T) => void;
	options: { value: T; label: string }[];
	label: string;
}) {
	const name = useId();
	return (
		<fieldset className="flex items-center gap-1 rounded-md bg-sunken p-1">
			<legend className="sr-only">{label}</legend>
			{options.map((option) => {
				const id = `${name}-${option.value}`;
				return (
					<span key={option.value}>
						<input
							type="radio"
							id={id}
							name={name}
							value={option.value}
							checked={value === option.value}
							onChange={() => onChange(option.value)}
							className="sr-only"
						/>
						{/*
						 * The radio above is `sr-only`, so this label is the segmented
						 * control's whole visible target. The base layer's pointer list is
						 * semantic controls and a label is not one, so the pointer has to be
						 * said here.
						 */}
						<label
							htmlFor={id}
							className={cn(
								"block cursor-pointer rounded-sm px-3 py-1 text-body-sm",
								value === option.value
									? "bg-surface text-ink"
									: "text-ink-muted hover:text-ink",
							)}
						>
							{option.label}
						</label>
					</span>
				);
			})}
		</fieldset>
	);
}
