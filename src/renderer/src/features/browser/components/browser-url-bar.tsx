import { Spinner } from "@shared/components/common/spinner";
import { Button, Input, Tooltip } from "@shared/components/ui";
import { isolateLtr, t } from "@shared/i18n";
import { ShortcutText } from "@shared/i18n/shortcut-text";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { chordCaption } from "@shared/keymap/keymap-chord";
import { cn } from "@shared/lib/utils";
import {
	AppWindow,
	ArrowLeft,
	ArrowRight,
	Check,
	Copy,
	File,
	Globe,
	Home,
	Lock,
	LockKeyholeOpen,
	RotateCw,
	X,
} from "lucide-react";
import type {
	ChangeEvent,
	CompositionEvent,
	FC,
	FocusEvent,
	KeyboardEvent,
	ReactNode,
	Ref,
	SyntheticEvent,
} from "react";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { textDirectionFor } from "../../../../../i18n/direction";
import type {
	AddressHistoryRequest,
	AddressHistoryResponse,
} from "../../../../../shared/browser-address-history";
import {
	EXTENSIONS_PAGE_URL,
	INTERNAL_PAGES,
	INTERNAL_PAGE_ALIAS_SCHEME,
	INTERNAL_PAGE_SCHEME,
} from "../../../../../shared/internal-pages";
import { useAddressAutocomplete } from "../hooks/use-address-autocomplete";
import type { LoadFailureView } from "../hooks/use-browser-chrome";
import { useBrowserExtensions } from "../hooks/use-browser-extensions";
import {
	type AddressExtensionInput,
	type AddressPageInput,
	type AddressRow,
	type AddressSearchRow,
	type AddressTypedRow,
	type InlineCompletion,
	addressIntent,
	canInlineComplete,
	defaultActiveIndex,
	displayValue,
	embedValue,
	internalEnterTarget,
	isGeneratedSuffixSelected,
	isolateBidi,
	moveActive,
	rowTarget,
	searchUrl,
	suggestAddresses,
	usableRawAddress,
} from "../model/address-autocomplete";
import { isSecurityLoadFailure, siteInfoForUrl } from "../model/site-info";
import { useAddressOverlayMirror } from "../overlay/use-address-overlay-mirror";

const FILE_SCHEME = /^file:/i;

/**
 * A press inside a portalled overlay is chrome interacting with chrome, not a
 * press into the page behind the row. The selector is the established one for
 * "this node is not where its trigger lives" (see `ask-drawer` and
 * `use-inline-edit`); the address row's own overflow menu and every tooltip
 * render through it.
 */
function isPortalledChromeTarget(target: Node): boolean {
	const element = target instanceof Element ? target : target.parentElement;
	return (
		element !== null &&
		element.closest("[data-radix-popper-content-wrapper]") !== null
	);
}

/**
 * The browser's address row: ONE placement, permanently in flow between the tab
 * strip and the page (S5, LOH-13).
 *
 * The row is 37px (4px pad + 28px controls + 4px pad + the 1px rule) and holds
 * Back, Forward, Reload/Stop, Home, the address field with its site mark, the
 * fixed 28px Approvals control and the overflow menu. The suggestion rows are
 * NOT here — they are the native child anchored to this row — so this component
 * owns the input, DOM focus, IME, undo, the keys and the accessible combobox,
 * exactly as S3 established.
 *
 * THERE IS NO SECOND PLACEMENT ANY MORE. The S4b popout and its Tier 2 in-flow
 * fallback both existed because the field was only mounted while raised; with a
 * permanent field there is nothing to raise, nothing to fall back to, and one
 * code path instead of two views of the same row.
 *
 * THE DISPLAY RULE: the field shows the tab's LIVE url, never the requested one.
 * THE EDITING RULE: an incoming live url never overwrites a draft.
 */

/**
 * A request from the surface to move focus into the row.
 *
 * The row is always mounted now, so "raise" is not a mount and the old
 * mount-only selection effect has nothing to run on. Cmd+L, a printable seed
 * and the start page's mount all emit a NONCE, and the row applies the request
 * in a layout effect: focus, then either seed the draft (caret at end) or
 * select the live URL. A nonce rather than a boolean so a second Cmd+L while
 * the row already has focus still re-selects.
 */
export interface AddressFocusRequest {
	nonce: number;
	seed?: string;
	selectAll: boolean;
}

/**
 * Why the row gave an edit up without navigating.
 *
 * `escape` (Escape) and `cancel` (Enter on an untouched seed) are the reader
 * leaving the field: the surface requests page focus whenever one is presented,
 * regardless of where the request that raised the field came from, and falls
 * back to the chord root on the start page. The row cannot know whether the tab
 * has a page, so it names the intent and the surface decides.
 */
export type AddressDismissIntent = "escape" | "cancel";

export interface BrowserUrlBarProps {
	/** True when hosted inside the Right Canvas (`chromeMode="canvas-integrated"`):
	 * blends the 40px address row onto the host sheet ground (`canvas` docked or
	 * `elevated` overlay) while keeping standalone `/browser` chrome unchanged. */
	embedded?: boolean;
	/** True when window-glass plane attributes apply (false inside solid overlay sheets). */
	glassSurface?: boolean;
	/** The row root, for the surface's anchor measurement (the native suggestion
	 * child hangs from this box). Its own element rather than a wrapper so the
	 * "exactly one element between strip and page" predicate is literally true. */
	rootRef?: Ref<HTMLDivElement>;
	inputRef?: Ref<HTMLInputElement>;
	tabId: number | null;
	url: string;
	pendingUrl: string | null;
	loading: boolean;
	canGoBack: boolean;
	canGoForward: boolean;
	disabled: boolean;
	/** Narrow-pane fold tiers (design §8): below 360px Home moves into the
	 * overflow menu, below 300px Forward does too. Back and Reload/Stop never
	 * fold — they are the two controls a stuck page needs. */
	hideForward?: boolean;
	hideHome?: boolean;
	onNavigate: (url: string, expectedTabId?: number) => void;
	onBack: () => void;
	onForward: () => void;
	onReload: () => void;
	onStop: () => void;
	onHome?: () => void;
	loadFailure?: LoadFailureView | null;
	/** The popout's ⋯ menu, rendered after the field. */
	menu?: ReactNode;
	/** `popout` mirrors rows into the native child; `suspend` is Tier 1, where
	 * the field works and the list does not. */
	overlayMode: "popout" | "suspend";
	/** The strip's measured band for the projection. */
	anchor: { x: number; width: number } | null;
	/** A focus/seed request from the surface; see `AddressFocusRequest`. */
	focusRequest?: AddressFocusRequest | null;
	/** The active tab is the start page: Reload and Home act on nothing there, so
	 * they are disabled rather than offering a press with no visible effect. */
	startPage?: boolean;
	/** The field's placeholder when empty (the start page's `example.com`). */
	placeholder?: string;
	/** The row is too narrow for the hint sentence to sit beside typed text: keep
	 * it as the field's description only (round 3, U18). */
	narrow?: boolean;
	/** The tab is a browser-owned state (start page, load failure). No native page
	 * competes for the pixels there - the start page is DOM and main hides the
	 * page view - so the suggestion list paints as a DOM listbox anchored under the
	 * field instead of a native child (which main cannot show while the page is not
	 * presented). It is the SAME rows, active descendant and commit path as the
	 * native mirror; it is never "unavailable". */
	ownState?: boolean;
	/** Why main's address overlay is not in `popout` mode (`addressOverlay.reason`
	 * from the projection): `platform` is a platform without the native list
	 * (Windows/Linux, Tier 1), anything else a child that failed or a controller
	 * that was disposed. Only read while `overlayMode` is `suspend`. */
	overlayReason?: string | null;
	/** Escape or Enter on an untouched draft: abandon the draft and hand focus
	 * back. The intent is escape or cancel; the surface requests page focus for
	 * both whenever a page is presented, and falls back to the chord root on the
	 * start page / own state. */
	onDismiss?: (intent: AddressDismissIntent) => void;
	/** A commit happened: return focus per the surface's origin rule. */
	onCommitted?: () => void;
	/** Ground role behind the address row (`"surface"` in `/browser`'s outer
	 * shell chrome, `"canvas"` in docked Side Canvas, `"elevated"` inside narrow
	 * floating overlay sheets). */
	surfaceGround?: "canvas" | "surface" | "elevated";
	/** Center the omnibox pill (`max-w-[740px]`) on wide `/browser` routes while
	 * letting narrow Side Canvas fill available width. */
	centerField?: boolean;
	addressHistory?: (
		request: AddressHistoryRequest,
	) => Promise<AddressHistoryResponse>;
	onStateChanged?: (listener: () => void) => () => void;
}

/** Top-level because a function-scope regex literal is rebuilt on every call;
 * Biome's performance rule is about exactly that. */
const HTTP_SCHEME = /^https?:\/\//;
const TRAILING_SLASH = /\/$/;
const EXPLICIT_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const PATH_QUERY_HASH = /[/?#]/;

/** The display spelling of a URL: the scheme and a bare trailing slash go. */
export function displayUrl(url: string): string {
	if (!url || url === "about:blank") {
		// A blank tab has no address to show; the row's placeholder carries the start
		// page's hint (one field since S5).
		return "";
	}
	return url.replace(HTTP_SCHEME, "").replace(TRAILING_SLASH, "");
}

/**
 * Split a display URL into its host authority and trailing path/query/hash so
 * the resting omnibox highlights the host (`text-ink font-medium`) while
 * calming the path (`text-ink-dim`). Explicit-scheme URLs (`lop://`, `file://`)
 * and host-only strings stay unified in `host`.
 */
export function splitDisplayUrl(display: string): {
	host: string;
	rest: string;
} {
	if (!display || EXPLICIT_SCHEME.test(display)) {
		return { host: display, rest: "" };
	}
	const match = PATH_QUERY_HASH.exec(display);
	if (!match || match.index === 0) {
		return { host: display, rest: "" };
	}
	return {
		host: display.slice(0, match.index),
		rest: display.slice(match.index),
	};
}

/** Whether the typed text has reached `lop://extensions` (or its alias), the
 * point where each installed extension's details page becomes a suggestion. */
function wantsExtensionDetails(query: string): boolean {
	// Untrimmed on purpose: the page matcher refuses padded text (` lop://…`),
	// so trimming here mounted the extension source for rows that never showed
	// (review R4).
	const folded = query.toLowerCase();
	const path = EXTENSIONS_PAGE_URL.slice(INTERNAL_PAGE_SCHEME.length);
	return (
		folded.startsWith(`${INTERNAL_PAGE_SCHEME}${path}`) ||
		folded.startsWith(`${INTERNAL_PAGE_ALIAS_SCHEME}${path}`)
	);
}

/**
 * Renderless: reports the installed extensions to the address bar while it is
 * MOUNTED. The URL bar mounts it only while the text has reached
 * `lop://extensions`, so ordinary typing pays no extension-list IPC or
 * state subscription - the same "subscribe only while shown" trade the surface
 * makes for its passkey notice. Reuses `useBrowserExtensions` rather than a
 * second reader of main's list.
 */
const ExtensionDetailsSource: FC<{
	onChange: (extensions: AddressExtensionInput[]) => void;
}> = ({ onChange }) => {
	const { extensions } = useBrowserExtensions();
	useEffect(() => {
		onChange(extensions.map(({ id, name }) => ({ id, name })));
	}, [extensions, onChange]);
	useEffect(() => () => onChange([]), [onChange]);
	return null;
};

export const BrowserUrlBar: FC<BrowserUrlBarProps> = ({
	embedded = false,
	glassSurface = true,
	rootRef,
	inputRef,
	tabId,
	url,
	pendingUrl,
	loading,
	canGoBack,
	canGoForward,
	disabled,
	hideForward = false,
	hideHome = false,
	startPage = false,
	onNavigate,
	onBack,
	onForward,
	onReload,
	onStop,
	onHome,
	loadFailure = null,
	menu,
	overlayMode,
	anchor,
	focusRequest = null,
	placeholder,
	narrow = false,
	ownState = false,
	overlayReason = null,
	onDismiss,
	onCommitted,
	surfaceGround = "canvas",
	centerField = false,
	addressHistory,
	onStateChanged,
}) => {
	const locale = useI18nLocale();
	const direction = textDirectionFor(locale);
	/**
	 * The row's own box. `rootRef` is the surface's anchor handle and the same
	 * node; keeping an internal ref means the outside-press rule still knows where
	 * the row is when the component renders without one (stories, the DOM tests).
	 */
	const rowEl = useRef<HTMLDivElement | null>(null);
	/** Stable across renders: a callback ref with a new identity detaches and
	 * re-attaches on every render, which also re-runs the surface's anchor
	 * measurement. */
	const setRowEl = useCallback(
		(node: HTMLDivElement | null): void => {
			rowEl.current = node;
			if (typeof rootRef === "function") rootRef(node);
			else if (rootRef)
				(rootRef as { current: HTMLDivElement | null }).current = node;
		},
		[rootRef],
	);
	/**
	 * A pane narrower than main's list floor cannot host a usable child, so main
	 * refuses the projection and the field is all there is. Without this the
	 * mirror re-projected the same refused frame about sixty times a second and
	 * never told the user why (nit round 1, MINOR-5): the refusal is now a state,
	 * and the field announces the field-only answer. ANY anchor width change
	 * clears it, because that is the one fact that can make the child usable
	 * again.
	 */
	const [narrowAnchor, setNarrowAnchor] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the width is the trigger; reading it is the point.
	useEffect(() => {
		setNarrowAnchor(false);
	}, [anchor?.width]);
	const mode: "popout" | "suspend" =
		narrowAnchor || overlayMode !== "popout" ? "suspend" : "popout";
	const [typed, setTyped] = useState<{
		tabId: number | null;
		text: string;
	} | null>(null);
	/** Whether the current draft came from the user at all. Focus seeds the
	 * field with the live URL; that seed is not a query (UX U1), and only a
	 * `change`/composition/undo can make it one. */
	const [edited, setEdited] = useState(false);
	const draft = typed && typed.tabId === tabId ? typed.text : null;
	const setDraft = (
		next: string | null | ((current: string | null) => string | null),
	): void => {
		const resolved = typeof next === "function" ? next(draft) : next;
		setTyped(resolved === null ? null : { tabId, text: resolved });
	};

	/*
	 * Address suggestions are a snapshot for THIS focused edit. `addressHistory`
	 * is absent outside Electron (a story, a static render), and the field then
	 * behaves exactly as it did before this feature: no list, no dead control.
	 */
	/**
	 * The list exists only where there is something that can paint it.
	 *
	 * `suspend` is the Tier 1 child-unavailable state (the field works, the list
	 * does not; Windows and Linux stay here). It must not fetch history it has no
	 * surface for, because a query with no presenter is work whose result nobody
	 * sees.
	 *
	 * OWN-STATE HAS A PRESENTER OF ITS OWN: the DOM listbox below. It does not
	 * depend on the native child, so it works in `suspend` too (a Windows new tab
	 * gets its list even though a Windows page does not).
	 */
	const domList = ownState && addressHistory !== undefined;
	const suggestionsEnabled =
		addressHistory !== undefined && (domList || mode === "popout");
	const inputEl = useRef<HTMLInputElement | null>(null);

	/**
	 * False once THIS popout/bar is unmounting. React removes the focused input
	 * during an unmount, which fires a blur; running the blur handler then would
	 * schedule state on a component that no longer exists (and leaves an `act()`
	 * waiting for a render that can never happen). The popout closing is the
	 * surface's decision, not a blur event's.
	 */
	const activeRef = useRef(true);
	useLayoutEffect(() => {
		activeRef.current = true;
		return () => {
			activeRef.current = false;
		};
	}, []);
	const setInputEl = (node: HTMLInputElement | null): void => {
		inputEl.current = node;
		if (typeof inputRef === "function") inputRef(node);
		else if (inputRef)
			(inputRef as { current: HTMLInputElement | null }).current = node;
	};
	const [completion, setCompletion] = useState<InlineCompletion | null>(null);
	const completionRef = useRef<InlineCompletion | null>(null);
	completionRef.current = completion;
	const [activeIndex, setActiveIndex] = useState(-1);
	/** The row the user explicitly arrowed to, and the query it belonged to.
	 * A late answer for the SAME query keeps that row selected when it is still
	 * present; a new query (or a vanished row) falls back to the default. */
	const explicitSelection = useRef<{ query: string; key: string } | null>(null);
	/** The destination an accepted suffix came from. The field's text after
	 * acceptance is the display spelling (no scheme), which is not enough to
	 * navigate: Enter must use the canonical HTTP(S) target the suggestion was
	 * built from, or a typed `127.0.0.1:8080` gets HTTPS-upgraded and fails. */
	const [acceptedTarget, setAcceptedTarget] = useState<{
		tabId: number | null;
		raw: string;
		targetUrl: string;
	} | null>(null);
	const [dismissedForText, setDismissedForText] = useState<string | null>(null);
	const [composing, setComposing] = useState(false);
	const composingRef = useRef(false);
	const [caretRequest, setCaretRequest] = useState(0);
	const [announcement, setAnnouncement] = useState("");
	const listId = useId();
	const listLabelId = `${listId}-label`;
	const noticeId = `${listId}-notice`;
	const siteDescId = `${listId}-site`;
	const unavailableId = `${listId}-unavailable`;
	const optionId = (index: number): string => `${listId}-option-${index}`;
	/** User edits only. Accepting a generated suffix is deliberately NOT an edit
	 * here: undo must return the text the user typed, not the model's proposal. */
	const undoRef = useRef<{ stack: string[]; redo: string[] }>({
		stack: [],
		redo: [],
	});
	const wasListOpen = useRef(false);
	const isMac = navigator.platform.toUpperCase().indexOf("MAC") >= 0;
	// Glyph AND `aria-keyshortcuts` from the same chord id (design D-PR5).
	const reload = chordCaption("primary+r", isMac ? "mac" : "linux");
	const address = chordCaption("primary+l", isMac ? "mac" : "linux");
	// Browser-owned chrome and the native page keep their bracket commands.
	// The app titlebar has a different focus owner and walks routes instead.
	const back = chordCaption("primary+[", isMac ? "mac" : "linux");
	const forward = chordCaption("primary+]", isMac ? "mac" : "linux");
	const browserLabel = t("ui.browser.browser_pane.browser");
	const pageBackLabel = `${browserLabel}: ${t("ui.browser.browser_url_bar.back")}`;
	const pageForwardLabel = `${browserLabel}: ${t("ui.browser.browser_url_bar.forward")}`;
	/**
	 * Where the user asked to go, held only while the tab has not committed it.
	 *
	 * NOT the field's value — the design is explicit that the bar shows the tab's
	 * LIVE url, "never from what was requested" (6.1), and it is the LIVE url that
	 * makes a redirect or a login wall visible rather than hidden behind the intent.
	 * But an uncommitted navigation leaves the tab on `about:blank`, so a strict
	 * live-only field goes BLANK for as long as a slow page takes to respond —
	 * measured in `scripts/browser-chrome-proof.mjs`, which is how this was found.
	 * A placeholder is not a value: it says "this is what you asked for, and the tab
	 * is not there yet", which is the honest form of the same information.
	 */
	// SITE-INFO (LOH-13, gap 1): classified from the tab's LIVE url — the same
	// value the field displays — and never from a requested URL, so a redirect
	// re-reads here the moment the projection does. Read-only: it is not a
	// button and nothing in the consent gate reads it.
	const siteInfo = siteInfoForUrl(url, loadFailure);
	// The unverified wording splits on WHY (see isSecurityLoadFailure): a
	// certificate failure is an identity claim that failed, any other recorded
	// failure is a load that never completed - both revoke "secure", and the
	// tooltip must not dress the second up as the first.
	const siteInfoLabel =
		siteInfo.kind === "secure"
			? t("ui.browser.browser_url_bar.site_secure", {
					origin: siteInfo.origin,
				})
			: siteInfo.kind === "not-secure"
				? t("ui.browser.browser_url_bar.site_not_secure", {
						origin: siteInfo.origin,
					})
				: siteInfo.kind === "unverified"
					? loadFailure && isSecurityLoadFailure(loadFailure)
						? t("ui.browser.browser_url_bar.site_unverified_certificate", {
								origin: siteInfo.origin,
							})
						: t("ui.browser.browser_url_bar.site_unverified", {
								origin: siteInfo.origin,
							})
					: siteInfo.kind === "file"
						? t("ui.browser.browser_url_bar.site_file")
						: t("ui.browser.browser_url_bar.site_internal");
	const SiteInfoIcon =
		siteInfo.kind === "secure"
			? Lock
			: siteInfo.kind === "not-secure" || siteInfo.kind === "unverified"
				? LockKeyholeOpen
				: siteInfo.kind === "file"
					? File
					: Globe;
	// Warning emphasis is a colour STEP, not a second colour (D1, brief
	// section 2.3): the two kinds that must read as a warning sit at text-ink
	// (12.8:1 dark / 15.23:1 light on surface) while the resting kinds stay
	// at text-ink-muted, so emphasis comes from the step rather than a hue
	// this register does not otherwise use.
	const siteInfoWarns =
		siteInfo.kind === "not-secure" || siteInfo.kind === "unverified";
	const live = displayUrl(url);
	// `draft === null` means "not editing". Kept as null rather than as a boolean
	// plus a string so there is no state where the flag says editing and the value
	// is stale — and so a live URL that changes while the field is pristine needs no
	// effect to be picked up: the live value IS the value.
	//
	// THE RAW/COMPLETION SPLIT is what keeps a generated suffix from ever being
	// mistaken for typed text: the draft is user-authored, the completion is a
	// separate overlay the field renders into the real input and selects. Every
	// commit path reads `targetUrl` from the completion, never the displayed value.
	const raw = draft ?? live;
	/*
	 * AN UNTOUCHED DRAFT IS NOT A QUERY (UX U1). The popout mounts with the live
	 * URL as its draft and fully selected. That text is the page's address, not
	 * something the user typed into the suggestion field: treating it as a query
	 * put `Search DuckDuckGo for "intranet/wiki"` first and selected, so Cmd+L
	 * then Enter sent an internal hostname to a third party. The empty query is
	 * the top-history list; Enter on this state dismisses, and only text the
	 * user edited can become a search.
	 */
	const untouchedDraft = draft !== null && !edited;
	// Only user-authored text is a query. A Cmd+L field seeded with the live URL
	// has not been typed into, and a printable-character seed HAS (that is how
	// the popout opened).
	const query = edited ? raw : "";
	// The hook needs `query`, and it must stay above every conditional return:
	// the order of hooks is the component's identity.
	const autocomplete = useAddressAutocomplete({
		tabId,
		query,
		requestHistory:
			addressHistory ??
			(() =>
				Promise.reject(
					new Error(t("ui.browser.errors.address_history_unavailable")),
				)),
		subscribe: onStateChanged ?? (() => () => {}),
		enabled: suggestionsEnabled,
	});
	const currentCompletion =
		completion && completion.raw === raw ? completion : null;
	const value = currentCompletion ? currentCompletion.text : raw;
	const editing = draft !== null;
	/**
	 * WHY THE LIST IS NOT THERE, or null when it is (or simply has nothing to
	 * say). "Unavailable" is only ever said for a REAL failure, and each cause names
	 * itself and what the user can do: one sentence for every cause sent the
	 * operator hunting for a history fault on a plain new tab (the hint used to read
	 * "unavailable" for any browser-owned state).
	 *   - `platform`: this platform has no native list (Tier 1; Windows/Linux);
	 *   - `restart`: the native child failed or was disposed (main's `reason`);
	 *   - `narrow`: the pane is below the list's width floor.
	 * Own-state never gets one of these: its DOM list needs no native child. A
	 * rejected history READ is a separate fact (`autocomplete.error`) that the list
	 * itself says - the DOM list, or the native child's notice - so it is not a
	 * hint pill as well.
	 */
	// A NULL reason with `suspend` is the moment before main's first projection
	// reaches the surface (it reads `popout` only once it has the state): it names
	// no cause, so it says nothing rather than blaming the platform.
	const standingKind: "platform" | "restart" | "narrow" | null = domList
		? null
		: overlayMode !== "popout"
			? overlayReason === null
				? null
				: overlayReason === "platform"
					? "platform"
					: "restart"
			: narrowAnchor
				? "narrow"
				: null;
	const standingText =
		standingKind === "platform"
			? t("ui.browser.browser_url_bar.address_suggestions_unavailable_platform")
			: standingKind === "restart"
				? t(
						"ui.browser.browser_url_bar.address_suggestions_unavailable_restart",
					)
				: standingKind === "narrow"
					? t(
							"ui.browser.browser_url_bar.address_suggestions_unavailable_narrow",
						)
					: null;
	/** The sentence rides the field at rest (a standing fact of this platform or a
	 * failed child) and once the user types (their text is what has no list). */
	const hintShown = standingText !== null && (!editing || raw.length > 0); /*
	 * THE ONE LIVE PATH FOR THE SENTENCE (round-4 Q4-2). The hint itself is a
	 * description, not a live region: a region that also carried text on mount
	 * would speak twice in suspend, where `announcement` already exists and was
	 * measured saying "1 suggestion available" while the field was actually
	 * unavailable. Route the sentence through that existing polite region, which
	 * announces the transition once and is silent otherwise.
	 */
	useEffect(() => {
		if (!hintShown || standingText === null) return;
		setAnnouncement(standingText);
	}, [hintShown, standingText]);
	const hintPainted = hintShown && !narrow;
	/* The browser's own pages, titles localized here because the model owns no
	 * copy. Recomputed every render (one entry today): `useI18nLocale()` above
	 * re-renders on a locale change, and a memo keyed on nothing would keep the
	 * old language's title. */
	const internalPages: AddressPageInput[] = INTERNAL_PAGES.map((page) => ({
		url: page.url,
		title: t(page.titleKey),
		keywords: page.keywords,
	}));
	const internalPagesKey = internalPages.map((page) => page.title).join("\n");
	const [extensionDetails, setExtensionDetails] = useState<
		AddressExtensionInput[]
	>([]);
	const detailsWanted = editing && wantsExtensionDetails(query);
	/** The page inputs for one text. ONE helper for every `suggestAddresses`
	 * call (the render list, the keystroke's inline/default pick, the arrow
	 * re-rank), so the completion a keystroke shows and the list beneath it are
	 * ranked from the same pages. */
	const pageOptionsFor = (text: string) => ({
		pages: internalPages,
		extensions: wantsExtensionDetails(text) ? extensionDetails : [],
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: `internalPagesKey` stands for `internalPages`, a fresh array each render whose only varying content is its localized titles.
	const suggestions = useMemo(
		() =>
			suggestAddresses(autocomplete.entries, query, {
				inlineShown: currentCompletion !== null,
				offerTyped: editing,
				// Only while typing: an unedited field shows the tab's own URL, and a
				// `lop://extensions` tab must not list itself back on focus.
				...(editing ? pageOptionsFor(query) : {}),
			}),
		[
			autocomplete.entries,
			query,
			currentCompletion,
			editing,
			internalPagesKey,
			extensionDetails,
		],
	);
	/** The header must be true for the rows it sits over: a search row or an
	 * open-tab row under "From your history" is a false claim (design D1), so the
	 * mixed list gets its own sentence. Empty uses the mixed/neutral sentence.
	 * A rejected history read replaces it: the rows beneath are then only the
	 * typed address and the search (there is no history to be "from"), and the
	 * failure has to be said where the user is looking - the rows view of the
	 * native child has no notice line. A typed-address row is not history either,
	 * so it also makes the list "Suggestions". */
	const listLabel = t(
		autocomplete.error
			? "ui.browser.browser_url_bar.address_suggestions_unavailable"
			: suggestions.rows.length > 0 &&
					suggestions.rows.every(
						(row) =>
							row.kind === "candidate" && row.candidate.source === "history",
					)
				? "ui.browser.browser_url_bar.address_suggestions_label"
				: "ui.browser.browser_url_bar.address_suggestions_label_mixed",
	);
	/**
	 * Row copy. The model owns no user-facing strings, and a live-tab row is
	 * marked in its TITLE line rather than by a section heading: the native
	 * overlay's row protocol is uniform height and S4b owns it, so a heading row
	 * would be a selectable row the child cannot paint in its own model.
	 */
	/**
	 * A row that embeds the user's own value (the typed-address and search rows),
	 * formatted with the value either wrapped in FSI/PDI (`isolated`: the page DOM
	 * copy, where the isolate is a control in the text) or plain (the native child,
	 * which main strips controls from and which is told the span instead). The value
	 * is `displayValue`d first: display only, the commit target stays raw.
	 */
	const embeddedRow = (
		row: AddressSearchRow | AddressTypedRow,
		isolated: boolean,
	): ReturnType<typeof embedValue> => {
		const typedValue = displayValue(
			row.kind === "search" ? row.query : row.address,
		);
		return embedValue(
			(value) =>
				row.kind === "search"
					? t("ui.browser.browser_url_bar.address_search_row", {
							query: value,
						})
					: t("ui.browser.browser_url_bar.address_open_row", {
							address: value,
						}),
			isolated ? isolateBidi(typedValue) : typedValue,
		);
	};
	const rowText = (row: AddressRow): string =>
		row.kind === "candidate"
			? row.candidate.displayText
			: row.kind === "page"
				? row.displayText
				: embeddedRow(row, true).text;
	/**
	 * The native child's copy of a row's text: PLAIN (no FSI/PDI, which main
	 * strips) plus the span of the user's own value, for the two rows that embed
	 * one. The page DOM rows keep the FSI/PDI isolates; the child gets the same
	 * sentence with the isolation expressed as a range.
	 */
	const mirrorRowText = (
		row: AddressRow,
	): { text: string; isolate?: { start: number; end: number } } => {
		if (row.kind === "candidate") return { text: row.candidate.displayText };
		if (row.kind === "page") return { text: row.displayText };
		const embedded = embeddedRow(row, false);
		return embedded.isolate
			? { text: embedded.text, isolate: embedded.isolate }
			: { text: embedded.text };
	};
	/**
	 * The page DOM row's three runs, so ONLY the typed address is monospace (design
	 * D4: "monospace is machine voice only") while the sentence around it is UI
	 * type. The FSI/PDI stay in the text nodes either side of the value, so
	 * `textContent` is exactly `rowText` and the isolation does not depend on the
	 * element.
	 */
	const rowRuns = (
		row: AddressSearchRow | AddressTypedRow,
	): { head: string; value: string; tail: string } | null => {
		const { text, isolate } = embeddedRow(row, true);
		if (!isolate) return null;
		return {
			head: text.slice(0, isolate.start + 1),
			value: text.slice(isolate.start + 1, isolate.end - 1),
			tail: text.slice(isolate.end - 1),
		};
	};
	const rowSubtitle = (row: AddressRow): string => {
		if (row.kind === "search" || row.kind === "typed") return "";
		if (row.kind === "page") return row.title;
		if (row.candidate.source !== "tab") return row.candidate.title;
		return row.candidate.title.length > 0
			? t("ui.browser.browser_url_bar.address_suggestion_open_tab", {
					title: row.candidate.title,
				})
			: t("ui.browser.browser_url_bar.address_suggestion_open_tab_untitled");
	};
	const rowKey = (row: AddressRow): string =>
		row.kind === "search"
			? `search:${row.targetUrl}`
			: row.kind === "typed"
				? `typed:${row.targetUrl}`
				: row.kind === "page"
					? `page:${row.targetUrl}`
					: row.candidate.url;
	/** The option spoken by assistive tech. A tab row appends its source mark:
	 * the native child is `aria-hidden`, so without this the open-tab/history
	 * distinction would be sighted-only (design D6). */
	const rowAccessibleText = (row: AddressRow): string => {
		const text = rowText(row);
		// A page row's title is its name ("Extensions", an extension's own name):
		// spoken first, because the `lop://` URL alone does not say what it opens.
		if (row.kind === "page")
			return row.title.length > 0 ? `${row.title} — ${text}` : text;
		if (row.kind !== "candidate" || row.candidate.source !== "tab") return text;
		const source = rowSubtitle(row);
		return source.length > 0 ? `${text} — ${source}` : text;
	};
	/**
	 * A REFUSED INPUT IS ITS OWN FACT, and it is announced whatever the history
	 * read is doing: it explains what Enter will not do, not what the list holds.
	 */
	const refusedInput =
		suggestions.intent === "blocked" ||
		// The FILE_SCHEME arm must read the USER's text, not the focus seed: a
		// `file:` live URL is a page you are on, not an address typed into the
		// field, and announcing the refusal on focus alone was false (R1-2).
		(edited && FILE_SCHEME.test(raw.trim()));
	// A dismissal suppresses the list until the text changes. Without this, the
	// first Escape restored the raw text but left the rows on screen — the copy
	// promised a dismissal the layout did not perform.
	const suppressed = dismissedForText !== null && dismissedForText === raw;
	/*
	 * THE EMPTY STATE IS NOT A PANEL (operator decision, 2026-10-24).
	 *
	 * Focus used to raise the native suggestion child and paint "No browsing
	 * history yet." over the page for a field with nothing to suggest — one press
	 * into permanent chrome and the page was covered by a list nobody asked for,
	 * whose only exit was a dismissal that had to be invented. A focused field
	 * with an empty history now shows nothing: no child, no notice, no
	 * `aria-expanded`.
	 *
	 * The notice survives where it explains something: a NON-EMPTY query with no
	 * match, an unavailable read, and a refused input. The old empty-string arm of
	 * `listNotice` is therefore unreachable from this component (the catalogue
	 * entry stays; it is not this change's to delete).
	 */
	const listVisible =
		suggestionsEnabled &&
		editing &&
		!composing &&
		!suppressed &&
		(autocomplete.error ||
			refusedInput ||
			suggestions.rows.length > 0 ||
			(query.length > 0 && !autocomplete.loading));
	const listNotice = autocomplete.error
		? t("ui.browser.browser_url_bar.address_suggestions_unavailable")
		: refusedInput
			? t("ui.browser.browser_url_bar.address_suggestions_blocked")
			: query.length === 0
				? t("ui.browser.browser_url_bar.address_suggestions_empty")
				: t("ui.browser.browser_url_bar.address_suggestions_no_match");
	/** The standing/unavailable sentence as the field's own tooltip: the pill is
	 * capped at 45% of the field and cuts the action off the end of a long
	 * sentence, and it is `pointer-events-none` so it cannot be hovered itself. */
	const standingTitle = hintShown ? (standingText ?? undefined) : undefined;

	/**
	 * THE LIST IS INSET TO THE FIELD, NOT THE PANE.
	 *
	 * The alternatives are a sibling of the toolbar and must stay IN FLOW (a
	 * portal or `position: fixed` list paints UNDER the native page view, see
	 * the list's own note below), so without this they take the pane's full
	 * width and their rows are wider than the field they belong to.
	 *
	 * The inset is READ OFF THE ADDRESS FIELD rather than derived from the
	 * controls' widths: what sits around the field changes at runtime (the
	 * downloads folder appears once the host knows one, the zoom reset only
	 * while the page is zoomed, the Approvals control widens with its label),
	 * so any hard-coded pixel budget is wrong the first time one of them
	 * changes. Margins keep the row in the flow, and the observer re-measures
	 * on a pane resize or a control appearing - neither of which re-renders
	 * this component.
	 *
	 * Sub-pixel values are kept: an inset rounded to integers can leave a 1px
	 * gutter on one side at a fractional pane width.
	 *
	 * THE DOCK IS ALWAYS MOUNTED, so this runs on mount and the margins are in
	 * place in the CLOSED state too. Measuring only while open would be enough
	 * for the rows but not for the dock's own box: the closed blank band would
	 * span the pane and then snap to the field's bounds on the first keystroke.
	 */
	/**
	 * WHY THE OPTIONS VIEWPORT IS RESET ON EVERY QUERY CHANGE (review A-1/Q-1):
	 * the 75px viewport is smaller than the list, so a `scrollTop` left over from
	 * the previous query would open the next result set part-way down - top rows
	 * hidden, no active row, and nothing on screen explaining the offset. The
	 * reset is unconditional (a caret moved to the start leaves no active row,
	 * and a background refresh can replace the set without any keystroke), which
	 * is why it does not ride on the active-row scroll effect.
	 */
	/** Record USER-AUTHORED text only. Accepting a suffix is not an edit, so it
	 * never enters this stack: undo must return what the user typed. */
	const recordEdit = (next: string): void => {
		const undo = undoRef.current;
		if (undo.stack.length === 0) undo.stack.push(raw);
		if (undo.stack[undo.stack.length - 1] !== next) {
			undo.stack.push(next);
			undo.redo = [];
		}
	};

	const clearGenerated = (): void => {
		setCompletion(null);
		setActiveIndex(-1);
	};

	/**
	 * Whether this edit was given up without a commit. Read by `compositionEnd`:
	 * the browser can deliver a late `compositionend` after a press/main dismissal
	 * has already blurred the field, and its interim value belongs to a draft the
	 * row no longer owns. Cleared on the next `focus()`, which is what makes the
	 * next edit ordinary again.
	 */
	const editDismissedRef = useRef(false);
	const abandon = (): void => {
		// THE EDIT ENDED, NOT JUST ITS DRAFT. The DOM input otherwise stays
		// `document.activeElement` after focus was handed to the page, and paints
		// the focus outline over a field nobody is editing (design round 1, D1).
		// `abandon()` has already cleared the draft, so the null-`relatedTarget`
		// blur branch below only clears the generated suffix.
		editDismissedRef.current = true;
		setAcceptedTarget(null);
		setDraft(null);
		clearGenerated();
		setDismissedForText(null);
		inputEl.current?.blur();
	};
	/** The listener below must run the LATEST abandonment without re-subscribing
	 * on every render; `abandon` changes identity each time. */
	const abandonRef = useRef(abandon);
	abandonRef.current = abandon;

	/*
	 * A REAL POINTER PRESS OUTSIDE THE ROW ENDS THE EDIT (operator report,
	 * 2026-10-24).
	 *
	 * Neither existing dismissal covers it: a press on non-focusable chrome (a
	 * panel's prose, the workspace ground, the tab strip's empty band) produces no
	 * blur at all, and a blur with a NULL `relatedTarget` is deliberately kept —
	 * that value is also a native page click and a window deactivation. The press
	 * itself is the one signal that names where the user went, so it is read in
	 * the CAPTURE phase (a control that stops propagation is still a press) and
	 * the edit is abandoned exactly as Escape abandons it.
	 *
	 * WHAT IS EXCLUDED, and why: the row's own box (pressing the field, a row
	 * control or the accessible list is not leaving), and portalled chrome — a
	 * Radix menu or tooltip content lives outside the row in the DOM but is part
	 * of it in the interface. No `onDismiss` is called: the press has already
	 * decided where the caret goes, and moving it would steal that decision.
	 *
	 * IT LISTENS WHILE THE FIELD IS EDITING, NOT ONLY WHILE THE LIST IS VISIBLE
	 * (review round 1, R1-1): the list is closed during IME composition and before
	 * the first history answer, and a press in either window used to reach nothing,
	 * so `compositionend` or the late answer re-raised the child after focus had
	 * left. Attaching on `editing` also costs nothing when the list is closed: the
	 * press calls the same abandonment (draft, completion, dismissed state, DOM
	 * focus) and the child is never shown.
	 */
	useEffect(() => {
		if (!editing) return;
		const onPointerDown = (event: PointerEvent): void => {
			const target = event.target;
			if (!(target instanceof Node)) return;
			if (rowEl.current?.contains(target)) return;
			if (isPortalledChromeTarget(target)) return;
			abandonRef.current();
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [editing]);

	const commit = (target: string): void => {
		setAcceptedTarget(null);
		// An explicit candidate, an accepted suffix or a typed address. The
		// expected tab is the draft's own, so main refuses a commit that raced a
		// tab switch instead of loading the new tab with the old address.
		onNavigate(target, tabId ?? undefined);
		setDraft(null);
		clearGenerated();
		setDismissedForText(null);
		// A commit ends the edit: drop DOM focus (the surface then returns it per
		// its origin rule) and refuse a late composition commit.
		editDismissedRef.current = true;
		inputEl.current?.blur();
		onCommitted?.();
	};

	/** Right/End accept the generated suffix WITHOUT navigating. */
	const acceptSuffix = (): void => {
		const current = completionRef.current;
		if (!current) return;
		setAcceptedTarget({
			tabId,
			raw: current.text,
			targetUrl: current.targetUrl,
		});
		setDraft(current.text);
		clearGenerated();
		setDismissedForText(null);
		setCaretRequest((count) => count + 1);
	};

	const undoEdit = (): void => {
		setAcceptedTarget(null);
		setEdited(true);
		const undo = undoRef.current;
		if (undo.stack.length <= 1) return;
		undo.redo.push(undo.stack.pop() as string);
		setDraft(undo.stack[undo.stack.length - 1]);
		clearGenerated();
		setDismissedForText(null);
		setCaretRequest((count) => count + 1);
	};

	const redoEdit = (): void => {
		setAcceptedTarget(null);
		setEdited(true);
		const undo = undoRef.current;
		const next = undo.redo.pop();
		if (next === undefined) return;
		undo.stack.push(next);
		setDraft(next);
		clearGenerated();
		setDismissedForText(null);
		setCaretRequest((count) => count + 1);
	};

	/**
	 * S4b's native list mirror.
	 *
	 * The field row is parent DOM and the list is a native child at the strip's
	 * width. This hook sends only display strings and the strip's measured band;
	 * a row click comes back as `{seq,index}` and is re-validated against the
	 * candidates this renderer still has before it reaches `commit()`.
	 */
	useAddressOverlayMirror({
		// Never in own-state: main refuses every projection while the page is not
		// presented, and the DOM listbox is the presenter there.
		enabled: suggestionsEnabled && !domList,
		tabId,
		visible: listVisible,
		active: activeIndex,
		rows: suggestions.rows.map((row) => ({
			...mirrorRowText(row),
			title: rowSubtitle(row),
			key: rowKey(row),
			...(row.kind === "page" ? { icon: "page" as const } : {}),
		})),
		noticeKind: autocomplete.error
			? "error"
			: query.length === 0 && !refusedInput
				? "empty"
				: "no_match",
		noticeText: listNotice,
		label: listLabel,
		anchor,
		onCommit: (index) => {
			// The child sends back only `{seq,index}`; the destination is resolved
			// here, against the SAME row list the child painted, so the visible row
			// and the committed row cannot disagree.
			const target = rowTarget(suggestions, index);
			if (target) commit(target);
		},
		onDismiss: () => {
			// MAIN DECIDED THE LIST COMES DOWN (page focus, page pointer, navigation).
			// Abandoning the edit HERE is what stops the next projection frame from
			// re-raising the child: the mirror is `listVisible`, which is `editing`,
			// and a callback that only returned focus left the field editing.
			// Measured on the baseline: with a `page` origin the focus return is a
			// no-op in an unfocused window, so the draft survived and re-projected.
			//
			// IT IS FOCUS-NEUTRAL, DELIBERATELY: for a page click main has just
			// focused the page, and the surface's origin rule (chrome for a field
			// click) would then focus the chord root and take focus OUT of the page
			// the user just pressed. The press already chose the target, and a
			// navigation/tab change chose its own. No `onDismiss` here.
			abandon();
		},
		onUnavailable: () => setNarrowAnchor(true),
	});

	/**
	 * Ordinary typing is the ONLY change that regenerates a completion.
	 *
	 * Paste, drop, deletion and undo/redo clear it and wait for the next eligible
	 * keystroke (the proposal's matrix). The dismissed mark is cleared as soon as
	 * the text differs from the text the user dismissed.
	 */
	const change = (event: ChangeEvent<HTMLInputElement>): void => {
		/*
		 * A LATE IME `input` AFTER THE EDIT ENDED IS NOT AN EDIT (review round 2,
		 * R2-1). `compositionend` is not the only event that can arrive after a
		 * press/commit/Enter blurred the field: Chromium can deliver the `input`
		 * that commits the composition before (or after) it, and this handler used
		 * to write `edited`/`draft` and re-raise the child with nothing focused.
		 * The ownership test is shared with `compositionEnd`.
		 *
		 * THE VALUE IS RESTORED HERE because there is no state write to re-render
		 * from once the edit is over: the browser has already written the late text
		 * into the DOM, and the blurred field would keep it until something else
		 * rendered.
		 */
		if (
			editDismissedRef.current ||
			document.activeElement !== event.currentTarget
		) {
			event.currentTarget.value = raw;
			return;
		}
		setAcceptedTarget(null);
		setEdited(true);
		const next = event.target.value;
		const input = event.currentTarget;
		const inputType = (event.nativeEvent as InputEvent).inputType ?? "";
		setDraft(next);
		// IME intermediate values are not user edits to preserve; the composition's
		// final value is recorded once, at `compositionEnd`.
		if (!composingRef.current) recordEdit(next);
		if (composingRef.current || inputType !== "insertText") {
			clearGenerated();
			return;
		}
		const stillDismissed = dismissedForText === next;
		if (dismissedForText !== null && !stillDismissed) setDismissedForText(null);
		const eligible = canInlineComplete({
			raw: next,
			selectionStart: input.selectionStart,
			selectionEnd: input.selectionEnd,
			composing: false,
			dismissedForText: stillDismissed ? next : null,
			completionText: null,
		});
		const ranked = suggestAddresses(
			autocomplete.entries,
			next,
			pageOptionsFor(next),
		);
		setCompletion(eligible ? ranked.inline : null);
		// The default highlight for what THIS keystroke produced, not -1: the
		// key-based effect below only re-runs when the row set changes, and a
		// keystroke that leaves it unchanged (the next letter of a completion already
		// on screen) would otherwise lose the highlight the previous one set
		// (measured in the built app, UX U1).
		setActiveIndex(
			defaultActiveIndex(
				suggestAddresses(autocomplete.entries, next, {
					inlineShown: eligible && ranked.inline !== null,
					offerTyped: true,
					...pageOptionsFor(next),
				}),
			),
		);
	};

	/** A cursor move that is not the generated suffix cancels the completion
	 * without touching the raw draft. Collapsed at the end is ordinary typing, not
	 * a move, and must not clear the completion the change just made. */
	const select = (event: SyntheticEvent<HTMLInputElement>): void => {
		const input = event.currentTarget;
		const current = completionRef.current;
		if (!current) return;
		if (
			input.selectionStart === input.selectionEnd &&
			input.selectionStart === input.value.length
		)
			return;
		if (
			isGeneratedSuffixSelected({
				raw: current.raw,
				selectionStart: input.selectionStart,
				selectionEnd: input.selectionEnd,
				completionText: current.text,
			})
		)
			return;
		clearGenerated();
	};

	const compositionStart = (): void => {
		composingRef.current = true;
		setComposing(true);
		clearGenerated();
	};

	const compositionEnd = (event: CompositionEvent<HTMLInputElement>): void => {
		composingRef.current = false;
		setComposing(false);
		/*
		 * A LATE COMMIT AFTER THE EDIT ENDED IS NOT AN EDIT (review round 1, R1-1).
		 * `compositionend` can arrive after an outside press or a main dismissal has
		 * already blurred the field (a blur can even commit the IME), and its value
		 * then belongs to a draft this row has given up. Adopting it re-seeded
		 * `edited`/`draft` and could raise the suggestion child after focus had left.
		 * Only a field that still owns focus and an un-dismissed edit may adopt; the
		 * same ownership test guards `change()` (review round 2, R2-1).
		 */
		if (
			editDismissedRef.current ||
			document.activeElement !== event.currentTarget
		)
			return;
		const next = event.currentTarget.value;
		setEdited(true);
		setDraft(next);
		recordEdit(next);
		clearGenerated();
	};

	const focus = (): void => {
		editDismissedRef.current = false;
		if (draft === null) setEdited(false);
		setDraft((current) => current ?? live);
		undoRef.current = { stack: [live], redo: [] };
		clearGenerated();
		setDismissedForText(null);
		autocomplete.onFocus();
	};

	/** BLUR NEVER NAVIGATES. This is the first interaction rule the feature had to
	 * change: with suggestions on screen, clicking the page is a dismissal, not a
	 * commitment of text the user never accepted. */
	const blur = (event: FocusEvent<HTMLInputElement>): void => {
		if (!activeRef.current) return;
		autocomplete.onBlur();
		/*
		 * A NULL `relatedTarget` IS AMBIGUOUS (design §4, F6): it can be a click on
		 * the native page, a click on the child row, or the window losing
		 * activation. Main resolves the first two (page focus, child mouse-down
		 * focus-back), and a window deactivation must NOT throw the draft away. So
		 * the row only drops the draft when focus moves to a node the document can
		 * name.
		 */
		if (event.relatedTarget === null) {
			// The draft survives a window deactivation, but a generated suffix is
			// not part of what the user typed: the field must show the raw draft
			// when it comes back, not a proposal nobody accepted.
			clearGenerated();
			return;
		}
		setAcceptedTarget(null);
		setDraft(null);
		clearGenerated();
		setDismissedForText(null);
	};

	const keyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
		if (event.nativeEvent.isComposing || composingRef.current) return;
		const input = event.currentTarget;
		const current =
			completionRef.current && completionRef.current.raw === raw
				? completionRef.current
				: null;
		const suffixSelected =
			current !== null &&
			isGeneratedSuffixSelected({
				raw: current.raw,
				selectionStart: input.selectionStart,
				selectionEnd: input.selectionEnd,
				completionText: current.text,
			});

		if (event.key === "Enter") {
			event.preventDefault();
			// An untouched seed is the live URL, not a commitment: Enter with NO
			// highlighted row abandons the draft, returns focus and navigates
			// NOTHING (UX U1/U9). The active-row check comes FIRST in the next
			// branch: Cmd+L then ArrowDown is an explicit choice of a history row,
			// and Enter must commit it whatever the draft state (U8).
			if (untouchedDraft && activeIndex < 0) {
				abandon();
				onDismiss?.("cancel");
				return;
			}
			// The classification and the commit path agree here: blocked text and a
			// non-web scheme are refused BEFORE anything can navigate them, with
			// the same sentence the list already shows (UX U5).
			if (refusedInput) {
				setAnnouncement(
					t("ui.browser.browser_url_bar.address_suggestions_blocked"),
				);
				return;
			}
			if (activeIndex >= 0) {
				const target = rowTarget(suggestions, activeIndex);
				if (target) {
					commit(target);
					return;
				}
			}
			if (
				acceptedTarget !== null &&
				acceptedTarget.tabId === tabId &&
				acceptedTarget.raw === raw
			) {
				commit(acceptedTarget.targetUrl);
				return;
			}
			if (current) {
				commit(current.targetUrl);
				return;
			}
			// The browser's own scheme with no row chosen is decided from the RAW
			// text: a page match makes `lop:` URL intent for the list's sake, but
			// main would open it as `https://lop/` (review U1). Only a canonical
			// page URL ever reaches `commit` from here.
			const internal = internalEnterTarget(raw, suggestions);
			if (internal?.kind === "navigate") {
				commit(internal.targetUrl);
				return;
			}
			if (internal?.kind === "refuse") {
				setAnnouncement(
					t("ui.browser.browser_url_bar.address_suggestions_blocked"),
				);
				return;
			}
			const next = usableRawAddress(raw);
			if (!next) {
				abandon();
				// THE KEYBOARD MUST LAND SOMEWHERE. Abandoning without the surface's
				// handoff left focus on `<body>`: the upshot was a dead keyboard after
				// Enter on a blank/control-char draft (review round 2, U3-2). Same
				// cancel intent as untouched Enter; the surface sends it to the page
				// when one is presented, else to the chord root.
				onDismiss?.("cancel");
				return;
			}
			// ENTER PRECEDENCE, in the code's own order: (1) a highlighted row
			// commits that row — the search row searches, a candidate row
			// navigates, and the typed-address row (URL intent with no match at
			// all, the highlighted default there) navigates the trimmed text exactly
			// as step (5) would; (2) an accepted suffix commits its canonical target;
			// (3) a displayed inline completion commits its canonical target;
			// (4) with none of those, search intent commits the DuckDuckGo URL;
			// (5) otherwise the raw text is navigated (or, equal to the live URL,
			// dismisses). The search row is normally highlighted by default, so
			// (4) is the safety net for a dismissal that left no row selected.
			if (addressIntent(next) === "search") {
				commit(searchUrl(next));
				return;
			}
			if (next !== live) commit(next);
			else {
				setDraft(null);
				clearGenerated();
			}
			return;
		}

		if (event.key === "Escape") {
			event.preventDefault();
			/*
			 * ONE STAGE in the row (design §4). The old two-stage Escape existed to
			 * let an accepted inline suffix survive the list's dismissal, but the only
			 * commitment is Enter or a row, so there is nothing to preserve: Escape
			 * discards the draft and returns focus.
			 */
			abandon();
			/* ESCAPE IS A RETURN TO THE PAGE when one is presented (operator
			 * report, 2026-10-24): the field took the caret from the page, and the
			 * request's origin does not answer where it should go back to — a click
			 * into the field is chrome origin even with a page right below it. The
			 * surface reads the intent and decides (own-state falls back to the
			 * chord root); this row cannot see whether the tab has a page. */
			onDismiss?.("escape");
			return;
		}

		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			// Arrow keys move over the UNIFIED rows, search row included: a key that
			// skips the first row makes the highlighted row and the row the user
			// believes they are on disagree.
			if (suggestions.rows.length === 0) return;
			event.preventDefault();
			const nextIndex = moveActive(
				activeIndex,
				event.key === "ArrowDown" ? 1 : -1,
				suggestions.rows.length,
			);
			const selected = suggestions.rows[nextIndex];
			explicitSelection.current = selected
				? { query, key: rowKey(selected) }
				: null;
			// An arrow starts explicit row navigation: the field must stop showing
			// a suffix that names a different destination than the highlighted row
			// Enter will commit (UX U6). Clearing the completion makes the inline
			// target a row again, so resolve the selection BY KEY in the expanded
			// list rather than keeping an index that now points at a different row.
			if (current) {
				setCompletion(null);
				const expanded = suggestAddresses(autocomplete.entries, query, {
					inlineShown: false,
					...pageOptionsFor(query),
				}).rows;
				const expandedIndex = selected
					? expanded.findIndex((row) => rowKey(row) === rowKey(selected))
					: -1;
				setActiveIndex(expandedIndex);
			} else {
				setActiveIndex(nextIndex);
			}
			return;
		}

		if (event.key === "ArrowRight" || event.key === "End") {
			if (suffixSelected) {
				event.preventDefault();
				acceptSuffix();
				return;
			}
			if (current) clearGenerated();
			return;
		}

		if (event.key === "ArrowLeft" || event.key === "Home") {
			if (current) clearGenerated();
			return;
		}

		if (event.key === "Backspace" || event.key === "Delete") {
			if (suffixSelected) {
				event.preventDefault();
				setDraft(current.raw);
				clearGenerated();
				setDismissedForText(current.raw);
				setCaretRequest((count) => count + 1);
			}
			return;
		}

		if (event.key === "Tab") {
			// Tab moves focus; it never commits an unaccepted suffix. Clear the
			// generated text first so the blurred value is the draft.
			if (current || listVisible) {
				clearGenerated();
				setDismissedForText(raw);
			}
			return;
		}

		const primary = event.metaKey || event.ctrlKey;
		if (primary && !event.altKey && (event.key === "z" || event.key === "Z")) {
			event.preventDefault();
			if (event.shiftKey) redoEdit();
			else undoEdit();
			return;
		}
		if (
			event.ctrlKey &&
			!event.metaKey &&
			(event.key === "y" || event.key === "Y")
		) {
			event.preventDefault();
			redoEdit();
		}
	};

	// A background refresh can shrink the alternatives under a row the keyboard
	// has already selected, or swap a same-length set for different URLs. Reset
	// the active row and the viewport's offset together: an active descendant
	// naming a vanished row and a scroll offset belonging to the previous set are
	// the same stale state, and the URL KEY catches swaps the count cannot.
	// `inlineRow` is part of the key: the promoted completion row has the SAME key
	// whether or not the completion is on screen yet, so without it the highlight
	// would not follow the completion appearing after the history answer.
	const candidateKey = `${suggestions.inlineRow ? "inline" : "list"}|${suggestions.rows.map(rowKey).join("\n")}`;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `candidateKey` is the trigger, not a value the body reads - the URL SET changing is what must reset the selection and the scroll, and a same-length swap changes no count.
	useEffect(() => {
		// AN EXPLICIT SELECTION SURVIVES A LATE ANSWER for the same query (UX U4):
		// the user arrowed to a row while the previous list was still on screen,
		// and the answer that lands afterwards must not snap the highlight back to
		// the search row. Keep it when the same row key is still in the set.
		const prior = explicitSelection.current;
		if (prior && prior.query === query) {
			const index = suggestions.rows.findIndex(
				(row) => rowKey(row) === prior.key,
			);
			if (index >= 0) {
				setActiveIndex(index);
				return;
			}
		}
		// Otherwise (review A-4) a changed SET is a new list: a same-length swap
		// can leave the old index naming a row the new query never ranked, and
		// Enter would commit that unseen destination. The search row is the
		// default when present, and the typed-address row is the same default for a
		// URL-shaped input that matched nothing (it is the destination Enter has
		// always navigated); no explicit selection otherwise.
		explicitSelection.current = null;
		setActiveIndex(defaultActiveIndex(suggestions));
	}, [candidateKey]);

	// The completion is REAL SELECTED TEXT, set here rather than overlaid: the
	// user's next keystroke replaces the selection, and Right accepts it.
	useLayoutEffect(() => {
		const element = inputEl.current;
		if (!element || document.activeElement !== element) return;
		if (currentCompletion) {
			element.setSelectionRange(
				currentCompletion.raw.length,
				currentCompletion.text.length,
				"forward",
			);
			return;
		}
		if (caretRequest === 0) return;
		const end = element.value.length;
		element.setSelectionRange(end, end);
	}, [currentCompletion, caretRequest]);

	// Polite, and only on an OPEN transition: a count per keystroke is the
	// per-keystroke spam the proposal forbids. The list's own live region carries
	// empty/error states too.
	useEffect(() => {
		if (listVisible && !wasListOpen.current) {
			if (autocomplete.error) {
				setAnnouncement(
					t("ui.browser.browser_url_bar.address_suggestions_unavailable"),
				);
			} else if (suggestions.rows.length > 0) {
				setAnnouncement(
					t("ui.browser.browser_url_bar.address_suggestions_available", {
						count: suggestions.rows.length,
					}),
				);
			} else if (!autocomplete.loading) {
				setAnnouncement(listNotice);
			}
		} else if (!listVisible && wasListOpen.current) {
			setAnnouncement("");
		}
		wasListOpen.current = listVisible;
	}, [
		listVisible,
		autocomplete.error,
		autocomplete.loading,
		listNotice,
		suggestions.rows.length,
	]);

	// THE FOCUS CONTRACT, ON A NONCE (S5). The row is permanently mounted, so a
	// raise cannot be "this instance mounted": Cmd+L selects the live URL, a typed
	// seed leaves the caret after the character, and a second Cmd+L re-selects. A
	// seed also makes the draft USER-AUTHORED (`edited`), which is what keeps it
	// from being read as an untouched live URL.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the nonce is the trigger; reading the seed and selection is the point.
	useLayoutEffect(() => {
		const element = inputEl.current;
		if (!element) return;
		element.focus({ preventScroll: true });
		if (focusRequest?.seed !== undefined) {
			setEdited(true);
			setDraft(focusRequest.seed);
			const end = focusRequest.seed.length;
			element.setSelectionRange(end, end);
		} else if (focusRequest?.selectAll) {
			element.select();
		}
	}, [focusRequest?.nonce]);

	// Tier 1 is a fact the user must be told once, not a silent missing list.
	useEffect(() => {
		if (standingText !== null) setAnnouncement(standingText);
	}, [standingText]);

	// Asymptotic 2px loading progress bar: advances smoothly toward 90% while a
	// live navigation is in flight, then snaps to 100% and fades out over 220ms.
	// Switching tabs resets immediately without flashing completion on the new
	// tab, and `prefers-reduced-motion` skips the animated tick interval.
	const [loadProgress, setLoadProgress] = useState(0);
	const [progressVisible, setProgressVisible] = useState(false);
	const wasLoadingRef = useRef(false);
	const lastProgressTabIdRef = useRef(tabId);
	const isPageLoading = loading && !startPage && !disabled;
	useEffect(() => {
		const tabChanged = lastProgressTabIdRef.current !== tabId;
		lastProgressTabIdRef.current = tabId;
		const reducedMotion =
			typeof window !== "undefined" &&
			typeof window.matchMedia === "function" &&
			window.matchMedia("(prefers-reduced-motion: reduce)").matches;

		if (isPageLoading) {
			wasLoadingRef.current = true;
			setProgressVisible(true);
			if (reducedMotion) {
				setLoadProgress(1);
				return;
			}
			setLoadProgress(0.18);
			const interval = setInterval(() => {
				setLoadProgress((prev) =>
					Math.min(0.9, prev + Math.max(0.015, (0.9 - prev) * 0.14)),
				);
			}, 120);
			return () => clearInterval(interval);
		}
		if (tabChanged) {
			wasLoadingRef.current = false;
			setProgressVisible(false);
			setLoadProgress(0);
			return;
		}
		if (!wasLoadingRef.current) return;
		wasLoadingRef.current = false;
		if (reducedMotion) {
			setProgressVisible(false);
			setLoadProgress(0);
			return;
		}
		setLoadProgress(1);
		const fadeTimer = setTimeout(() => {
			setProgressVisible(false);
			setLoadProgress(0);
		}, 220);
		return () => clearTimeout(fadeTimer);
	}, [isPageLoading, tabId]);

	// Hover/focus-revealed quick copy URL feedback inside the omnibox pill.
	const [copiedUrl, setCopiedUrl] = useState(false);
	const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const mountedRef = useRef(true);
	const copyTargetKey = `${tabId ?? "none"}:${url}`;
	const activeCopyTargetRef = useRef(copyTargetKey);
	activeCopyTargetRef.current = copyTargetKey;
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (copiedTimerRef.current !== null) {
				clearTimeout(copiedTimerRef.current);
				copiedTimerRef.current = null;
			}
		};
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset transient copied state when the active tab or URL changes.
	useEffect(() => {
		setCopiedUrl(false);
		if (copiedTimerRef.current !== null) {
			clearTimeout(copiedTimerRef.current);
			copiedTimerRef.current = null;
		}
	}, [copyTargetKey]);

	const showRichDisplay = !editing && value.length > 0 && !hintPainted;
	const displayParts = useMemo(
		() => (showRichDisplay ? splitDisplayUrl(value) : { host: "", rest: "" }),
		[showRichDisplay, value],
	);
	const displayRef = useRef<HTMLSpanElement | null>(null);
	const [displayOverflowEnd, setDisplayOverflowEnd] = useState(false);
	// Only mask the trailing edge of the rich URL display when the text actually overflows.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measure overflow whenever the rendered URL text changes.
	useEffect(() => {
		const el = displayRef.current;
		if (!showRichDisplay || !el) {
			setDisplayOverflowEnd(false);
			return;
		}
		const measure = () => {
			const next = el.scrollWidth > el.clientWidth + 1;
			setDisplayOverflowEnd((prev) => (prev === next ? prev : next));
		};
		measure();
		const observer =
			typeof ResizeObserver !== "undefined"
				? new ResizeObserver(measure)
				: null;
		observer?.observe(el);
		return () => observer?.disconnect();
	}, [showRichDisplay, value]);

	// Hide quick-copy only while actively editing a modified draft (`editing && edited`)
	// so resting mode (including after typed Enter/Escape/blur) and untouched focus
	// both keep Copy URL mounted for symmetric Tab / Shift+Tab traversal.
	const showQuickCopy =
		!(editing && edited) &&
		!startPage &&
		!loading &&
		url.length > 0 &&
		!hintPainted &&
		!disabled;

	/**
	 * THE ONE LISTBOX. The native child paints rows for a presented page and this
	 * element carries the accessible contract (options, `aria-selected`, the ids
	 * `aria-activedescendant` names). In own-state the same element is also the
	 * VISIBLE list (`visible`): rows get a real look and a press commits through
	 * the same `commit(rowTarget(...))` the native child's `{seq,index}` event
	 * uses, so the visible row and the committed row cannot disagree.
	 */
	const listboxEl = (
		// biome-ignore lint/a11y/useFocusableInteractive: DOM focus stays in the input; the listbox is reached through aria-activedescendant.
		// biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: a listbox cannot be a native <select> and must stay a list of options.
		// biome-ignore lint/a11y/useSemanticElements: a type-to-filter combobox list cannot be a native <select>.
		<div
			id={listId}
			// biome-ignore lint/a11y/useSemanticElements: a type-to-filter combobox list cannot be a native <select>.
			role="listbox"
			aria-labelledby={listLabelId}
			data-address-suggestions-list
			className={domList ? "py-0.5" : undefined}
		>
			{suggestions.rows.map((row, index) => (
				// biome-ignore lint/a11y/useFocusableInteractive: DOM focus stays in the input; the active option is announced through aria-activedescendant.
				// biome-ignore lint/a11y/useSemanticElements: a type-to-filter combobox list cannot be a native <select>.
				// biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path is the combobox input (ArrowUp/Down + Enter); an option is never a tab stop.
				<div
					key={rowKey(row)}
					id={optionId(index)}
					// biome-ignore lint/a11y/useSemanticElements: a type-to-filter combobox list cannot be a native <select>.
					role="option"
					aria-selected={index === activeIndex}
					data-address-suggestion
					data-address-suggestion-search={
						row.kind === "search" ? "true" : undefined
					}
					data-address-suggestion-typed={
						row.kind === "typed" ? "true" : undefined
					}
					data-address-suggestion-source={
						row.kind === "candidate" ? row.candidate.source : undefined
					}
					data-address-suggestion-page={
						row.kind === "page" ? "true" : undefined
					}
					data-address-suggestion-url={
						row.kind === "candidate"
							? row.candidate.url
							: row.kind === "page"
								? row.targetUrl
								: undefined
					}
					className={
						domList
							? cn(
									"relative flex h-[35.5px] items-center gap-3 overflow-hidden px-3",
									// The active wash outranks hover (D8), as `.lo-row.is-active`
									// outranks `:hover` in the native child.
									index === activeIndex
										? "bg-accent-wash"
										: "hover:bg-row-hover",
								)
							: undefined
					}
					// Keep DOM focus in the field: a press that blurred it would abandon
					// the edit before the click could commit.
					onMouseDown={domList ? (event) => event.preventDefault() : undefined}
					onClick={
						domList
							? () => {
									const target = rowTarget(suggestions, index);
									if (target) commit(target);
								}
							: undefined
					}
				>
					{domList ? (
						<>
							{index === activeIndex && (
								<span
									aria-hidden
									className="absolute inset-y-0 start-0 w-0.5 bg-accent"
								/>
							)}
							{row.kind === "page" && (
								// The one mark that says "the browser's own page, not a site
								// you visited": history rows carry no icon, so a glyph is the
								// distinction. 16 = the list-row slot (docs/branding.md
								// "Icons"); the native child paints the same glyph.
								<AppWindow
									aria-hidden
									size={16}
									className="shrink-0 text-ink-muted"
									data-address-suggestion-page-icon
								/>
							)}
							{row.kind === "candidate" || row.kind === "page" ? (
								<span className="min-w-0 shrink truncate font-mono text-mono-sm text-ink">
									{rowText(row)}
								</span>
							) : (
								<span className="min-w-0 shrink truncate text-body-sm text-ink">
									{(() => {
										// Sentence in UI type, ONLY the address in the machine face.
										const runs = rowRuns(row);
										return runs ? (
											<>
												{runs.head}
												<span className="font-mono text-mono-sm">
													{runs.value}
												</span>
												{runs.tail}
											</>
										) : (
											rowText(row)
										);
									})()}
								</span>
							)}
							{rowSubtitle(row).length > 0 && (
								// The 8em floor the native child's title column has (design
								// D3): without it a long URL starves the "Already open"
								// marker to a few pixels.
								<span className="min-w-[8em] flex-1 truncate text-body-sm text-ink-muted">
									{rowSubtitle(row)}
								</span>
							)}
						</>
					) : (
						rowAccessibleText(row)
					)}
				</div>
			))}
		</div>
	);

	return (
		<div
			ref={setRowEl}
			/* A CHROME BAND, permanent and in flow between the tab strip and the
			   page: 40px row height holding circular nav controls, the sleek pill
			   omnibox composer, trailing utility controls, and a 2px asymptotic
			   loading bar. Completely borderless (`border-0`) on both `/browser`
			   (`bg-surface`, matching the outer shell chrome) and Side Canvas so
			   no horizontal hairline cuts across the top of the webpage. */
			data-browser-address-row=""
			data-glass-region={
				embedded ? (glassSurface ? "chrome" : undefined) : "chrome"
			}
			data-glass-plane={embedded && glassSurface ? "clear" : undefined}
			className={cn(
				"relative flex h-(--browser-address-row-h) w-full items-center gap-1.5 border-0 py-1",
				surfaceGround === "surface" ? "px-2" : "px-2.5",
				embedded
					? "bg-transparent"
					: surfaceGround === "elevated"
						? "bg-elevated"
						: surfaceGround === "surface"
							? "bg-surface"
							: "bg-canvas",
			)}
			data-tour-tag="browser-url-bar"
		>
			{detailsWanted && (
				<ExtensionDetailsSource onChange={setExtensionDetails} />
			)}
			<div className="flex shrink-0 items-center gap-0.5">
				<Tooltip
					side="top"
					content={
						<ShortcutText
							text={`${browserLabel}: ${t("ui.browser.browser_url_bar.back_shortcut", { shortcut: isolateLtr(back.glyph) })}`}
						/>
					}
				>
					<Button
						variant="ghost"
						size="icon-sm"
						className="rounded-full text-ink-muted hover:bg-row-hover hover:text-ink disabled:text-ink-disabled"
						aria-label={pageBackLabel}
						aria-keyshortcuts={back.aria}
						disabled={disabled || !canGoBack}
						onClick={onBack}
						data-tour-tag="browser-back"
					>
						<ArrowLeft aria-hidden className="size-4" />
					</Button>
				</Tooltip>
				{!hideForward && (
					<Tooltip
						side="top"
						content={
							<ShortcutText
								text={`${browserLabel}: ${t("ui.browser.browser_url_bar.forward_shortcut", { shortcut: isolateLtr(forward.glyph) })}`}
							/>
						}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							className="rounded-full text-ink-muted hover:bg-row-hover hover:text-ink disabled:text-ink-disabled"
							aria-label={pageForwardLabel}
							aria-keyshortcuts={forward.aria}
							disabled={disabled || !canGoForward}
							onClick={onForward}
							data-tour-tag="browser-forward"
						>
							<ArrowRight aria-hidden className="size-4" />
						</Button>
					</Tooltip>
				)}
				{loading ? (
					<Tooltip
						side="top"
						content={t("ui.browser.browser_url_bar.stop_loading")}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							className="rounded-full text-ink-muted hover:bg-row-hover hover:text-ink disabled:text-ink-disabled"
							aria-label={t("ui.browser.browser_url_bar.stop_loading")}
							disabled={disabled || startPage}
							onClick={onStop}
							data-tour-tag="browser-stop"
						>
							<X aria-hidden className="size-4" />
						</Button>
					</Tooltip>
				) : (
					<Tooltip
						side="top"
						content={
							<ShortcutText
								text={t("ui.browser.browser_url_bar.reload_shortcut", {
									shortcut: isolateLtr(reload.glyph),
								})}
							/>
						}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							className="rounded-full text-ink-muted hover:bg-row-hover hover:text-ink disabled:text-ink-disabled"
							aria-label={t("ui.browser.browser_url_bar.reload")}
							aria-keyshortcuts={reload.aria}
							disabled={disabled || startPage}
							onClick={onReload}
							data-tour-tag="browser-reload"
						>
							<RotateCw aria-hidden className="size-4" />
						</Button>
					</Tooltip>
				)}
				{onHome && !hideHome && (
					<Tooltip content={t("ui.browser.browser_url_bar.home")} side="top">
						<Button
							type="button"
							size="icon-sm"
							variant="ghost"
							className="rounded-full text-ink-muted hover:bg-row-hover hover:text-ink disabled:text-ink-disabled"
							aria-label={t("ui.browser.browser_url_bar.home")}
							disabled={disabled || startPage}
							onClick={onHome}
							data-tour-tag="browser-home"
						>
							<Home aria-hidden className="size-4" />
						</Button>
					</Tooltip>
				)}
			</div>
			<div
				className={cn(
					"flex min-w-0 flex-1 items-center",
					centerField && "justify-center",
				)}
			>
				<div
					data-browser-omnibox=""
					data-surface-ground={surfaceGround}
					data-disabled={disabled ? "true" : undefined}
					dir="ltr"
					className={cn(
						"@container/addressfield relative min-w-0 grow",
						"group/omnibox flex h-8 items-center rounded-full transition-colors duration-fast",
						// Scope the pill's outer focus ring strictly to the input (`:focus-visible`,
						// matching `composer-dock-field` and clearing when tabbing onto Copy URL).
						"has-[[data-lo-input]:focus-visible]:outline-2 has-[[data-lo-input]:focus-visible]:outline-accent has-[[data-lo-input]:focus-visible]:-outline-offset-1",
						centerField && "max-w-[740px]",
						disabled && "bg-sunken",
					)}
				>
					<Tooltip content={siteInfoLabel} side="top">
						{/* NOT A TAB STOP (round-1 U4): the mark has no action, so it is
						    described from the field (`aria-describedby`) and keeps its
						    pointer tooltip, without a keyboard stop between Home and the
						    field for the same information. */}
						<span
							role="img"
							aria-label={siteInfoLabel}
							data-site-info={siteInfo.kind}
							className={cn(
								"absolute top-1/2 left-1 z-10 flex size-6 -translate-y-1/2 items-center justify-center rounded-full",
								siteInfoWarns ? "text-ink" : "text-ink-muted",
								siteInfoWarns && "bg-danger-wash",
							)}
						>
							<SiteInfoIcon aria-hidden className="size-3.5" />
						</span>
					</Tooltip>
					<span id={siteDescId} className="sr-only">
						{siteInfoLabel}
					</span>
					<Input
						ref={setInputEl}
						inputSize="sm"
						aria-keyshortcuts={address.aria}
						value={value}
						disabled={disabled}
						role="combobox"
						aria-autocomplete="both"
						aria-expanded={listVisible}
						aria-controls={
							listVisible && suggestions.rows.length > 0 ? listId : undefined
						}
						aria-describedby={
							[
								siteDescId,
								hintShown ? unavailableId : null,
								listVisible && suggestions.rows.length === 0 ? noticeId : null,
							]
								.filter(Boolean)
								.join(" ") || undefined
						}
						aria-activedescendant={
							activeIndex >= 0 && suggestions.rows[activeIndex]
								? optionId(activeIndex)
								: undefined
						}
						dir="ltr"
						onChange={change}
						onKeyDown={keyDown}
						onSelect={select}
						onCompositionStart={compositionStart}
						onCompositionEnd={compositionEnd}
						onFocus={focus}
						onBlur={blur}
						spellCheck={false}
						autoComplete="off"
						aria-label={t("ui.browser.browser_url_bar.address")}
						title={standingTitle}
						placeholder={
							loading && !live ? (pendingUrl ?? undefined) : placeholder
						}
						data-tour-tag="browser-address"
						data-address-editing={editing ? "true" : "false"}
						data-address-loading={autocomplete.loading ? "true" : "false"}
						data-address-suppressed={suppressed ? "true" : "false"}
						data-address-candidates={String(suggestions.candidates.length)}
						data-address-rows={String(suggestions.rows.length)}
						className={cn(
							"h-full w-full rounded-full border-0 bg-transparent pr-8 pl-8 text-body-sm shadow-none focus-visible:outline-none! disabled:border-0 disabled:bg-transparent",
							!editing && "text-ellipsis",
							/* THE OVERLAY OWNS THE PIXELS: the Input's own `disabled:text-ink-disabled`
							   wins the cascade over the base `text-transparent` the moment the field is
							   disabled, painting grey input text under the overlay span (ghost/doubled
							   address). Keep the input text invisible whether or not it is disabled. */
							showRichDisplay &&
								"text-transparent caret-transparent selection:bg-transparent disabled:text-transparent",
							/* A LONG ADDRESS MUST NOT RUN UNDER THE HINT (Q5-1): the pill
							   reserves its own trailing run in the field's CONTENT box, so
							   the text scrolls in the space that remains. Below the narrow
							   breakpoint the pill is `sr-only` and needs no reservation. */
							hintPainted &&
								/* FIELD width is the gate, not row width (Q5-1): the pill
								   and its run only exist in a field of at least 342 px; the
								   clamp keeps a 160 px field floor above that. */
								"@[342px]/addressfield:pr-[min(378px,max(0px,calc(100%-10rem)))]",
						)}
					/>
					{showRichDisplay && (
						<span
							ref={displayRef}
							aria-hidden="true"
							data-browser-omnibox-display=""
							data-overflow-end={displayOverflowEnd ? "true" : undefined}
							className="pointer-events-none absolute inset-y-0 right-8 left-8 flex select-none items-center overflow-hidden whitespace-nowrap text-body-sm"
						>
							<span className="shrink-0 font-medium text-ink">
								{displayParts.host}
							</span>
							{displayParts.rest && (
								<span className="min-w-0 text-[color:var(--browser-omnibox-secondary)]">
									{displayParts.rest}
								</span>
							)}
						</span>
					)}
					{loading && !editing && (
						<span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2">
							<Spinner size="xs" />
						</span>
					)}
					{showQuickCopy && (
						<Tooltip
							side="top"
							content={t("ui.browser.browser_tab_strip.copy_url")}
						>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.browser.browser_tab_strip.copy_url")}
								data-tour-tag="browser-address-copy"
								data-copied={copiedUrl ? "true" : undefined}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => {
									const write = navigator.clipboard?.writeText;
									if (!write) return;
									const copyKey = copyTargetKey;
									void Promise.resolve()
										.then(() => write.call(navigator.clipboard, url))
										.then(() => {
											if (
												!mountedRef.current ||
												activeCopyTargetRef.current !== copyKey
											) {
												return;
											}
											setCopiedUrl(true);
											setAnnouncement(t("ui.common.actions.copied"));
											if (copiedTimerRef.current !== null) {
												clearTimeout(copiedTimerRef.current);
											}
											copiedTimerRef.current = setTimeout(() => {
												setCopiedUrl(false);
												copiedTimerRef.current = null;
											}, 1500);
										})
										.catch(() => {});
								}}
								className={cn(
									"absolute top-1/2 right-1 z-10 size-6 -translate-y-1/2 rounded-full text-ink-muted transition-opacity hover:bg-row-hover hover:text-ink focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:-outline-offset-2!",
									copiedUrl
										? "pointer-events-auto text-accent opacity-100"
										: "pointer-events-none opacity-0 group-focus-within/omnibox:pointer-events-auto group-focus-within/omnibox:opacity-100 group-hover/omnibox:pointer-events-auto group-hover/omnibox:opacity-100",
								)}
							>
								{copiedUrl ? (
									<Check aria-hidden className="size-3.5" />
								) : (
									<Copy aria-hidden className="size-3.5" />
								)}
							</Button>
						</Tooltip>
					)}
					{/* TIER 1 IS TOLD, NOT HINTED (UX U5), and the telling lives INSIDE the
					    field. Beside it was a second control-shaped box that cost the field
					    width every time the list was unavailable (S4b U5); the permanent row
					    cannot afford that, and the sentence belongs to the field that still
					    works. `pointer-events-none` keeps the input clickable underneath. */}
					{hintShown && (
						<span
							id={unavailableId}
							/* AT reaches it through `aria-describedby`; the suspend copy is
							   already announced by the field's own status sentence, so this
							   node must not be a second live region (round 3, U18). Below the
							   width the sentence can share with typed text it is description
							   only, never painted over the address. */
							className={cn(
								narrow
									? "sr-only"
									: "hidden pointer-events-none absolute top-1/2 right-8 max-w-[45%] -translate-y-1/2 truncate rounded-full text-meta text-ink-dim @[342px]/addressfield:block",
								!narrow &&
									(surfaceGround === "surface"
										? "bg-surface px-2"
										: "bg-elevated px-2"),
							)}
							data-tour-tag="browser-address-unavailable"
						>
							{standingText}
						</span>
					)}
					{domList && listVisible && (
						/* THE OWN-STATE LIST IS PLAIN DOM, ANCHORED UNDER THE OMNIBOX PILL. A new tab
						   or a load failure has no native page competing for the pixels (the
						   start page is DOM and main hides the page view), and main refuses
						   every native projection there, so the list is an ordinary
						   absolutely-positioned listbox over the start content: field width,
						   leaves the flow (the 40px band and the 0px rest-state hold), and
						   inside `rowEl` so a press on it is INSIDE for the outside-press
						   rule. It registers no native-view suppression: nothing here touches
						   the page view. */
						<div
							dir={direction}
							data-lo-floating=""
							className="absolute start-0 end-0 top-[calc(100%+4px)] z-20 overflow-hidden rounded-md bg-elevated shadow-overlay"
							data-tour-tag="browser-address-suggestions"
							data-address-list-placement="dom"
							onMouseDown={(event) => event.preventDefault()}
						>
							{suggestions.rows.length > 0 ? (
								<>
									<div
										id={listLabelId}
										// The full sentence as a title: a failed-read header is two
										// sentences and the reassuring half is what ellipsis cuts
										// (design D5).
										title={listLabel}
										className="flex h-7 items-center truncate border-hairline/70 border-b px-3 text-meta text-ink-muted"
									>
										{listLabel}
									</div>
									{listboxEl}
								</>
							) : (
								<p
									aria-hidden="true"
									className="px-3 py-2 text-body-sm text-ink-muted"
								>
									{listNotice}
								</p>
							)}
						</div>
					)}
				</div>
			</div>
			{menu}
			{/* Asymptotic 2px loading progress bar anchored flush to the URL row
			    bottom edge. On `/browser`'s `bg-surface` shell chrome, inset it past
			    the 8px side gutters so it stays cleanly aligned inside the rounded
			    webpage frame top edge. */}
			<div
				aria-hidden="true"
				data-browser-load-progress={progressVisible ? "active" : "idle"}
				className={cn(
					"pointer-events-none absolute bottom-0 h-0.5 overflow-hidden",
					surfaceGround === "surface" ? "inset-x-3" : "inset-x-0",
				)}
			>
				<div
					className={cn(
						"h-full w-full origin-left bg-accent transition-[transform,opacity] duration-200 ease-out motion-reduce:transition-none rtl:origin-right",
						progressVisible ? "opacity-100" : "opacity-0",
					)}
					style={{ transform: `scaleX(${loadProgress})` }}
				/>
			</div>
			{/* THE ACCESSIBLE LIST lives in the parent and is clipped, never in flow:
			    the visual rows are the native child, which is `aria-hidden`. One
			    option per mirrored row keeps `aria-activedescendant` and the row
			    the user actually presses naming the same candidate. In own-state the
			    SAME listbox is the visible one (see `ownStateList` in the field). */}
			{listVisible && suggestions.rows.length > 0 && !domList && (
				<div className="sr-only" data-tour-tag="browser-address-suggestions">
					<span id={listLabelId}>{listLabel}</span>
					{listboxEl}
				</div>
			)}
			{suggestions.rows.length === 0 && (
				<span id={noticeId} className="sr-only">
					{listNotice}
				</span>
			)}
			{/* biome-ignore lint/a11y/useSemanticElements: a politer live region is a role=status span. */}
			<span className="sr-only" role="status" aria-live="polite">
				{announcement}
			</span>
		</div>
	);
};
