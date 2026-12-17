import { useConsentAttention } from "@shared/browser-consent-attention";
import {
	registerBrowserViewRect,
	suppressedOverlayIds,
	suppressionNeedsInertCue,
	useBrowserViewSuppressed,
	useSuppressBrowserView,
	useSuppressedOverlayIds,
} from "@shared/browser-view-policy";
import { Spinner } from "@shared/components/common/spinner";
import { Badge, countLabel } from "@shared/components/ui";
import { Button, Tooltip } from "@shared/components/ui";
import { currentLocale, resolveLanguage, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { useResolvedAppearance } from "@shared/themes/use-resolved-appearance";
import {
	AlertTriangle,
	ExternalLink,
	Globe,
	ShieldCheck,
	X,
} from "lucide-react";
import type { ComponentProps, FC } from "react";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { passwordManagerOf } from "../../../../../shared/browser-extensions";
import type {
	BrowserHandoff,
	BrowserHandoffReservation,
} from "../../../../../shared/browser-handoff";
import {
	EXTENSIONS_PAGE_URL,
	parseInternalUrl,
} from "../../../../../shared/internal-pages";
import {
	measureBrowserRouteRect,
	resolveFrameBorderRadius,
	trackBrowserRouteRect,
} from "../browser-route-viewport";
import {
	type AddressController,
	useBrowserChords,
} from "../hooks/use-browser-chords";
import {
	type BrowserTabView,
	type ContentRect,
	deliverHandoffContentRect,
	useBrowserChrome,
} from "../hooks/use-browser-chrome";
import { useBrowserExtensions } from "../hooks/use-browser-extensions";
import {
	originOfUrl,
	requestsInScope,
	useApprovalQueue,
} from "../model/approval-queue-model";
import {
	browserBridge,
	readBrowserProjection,
	refreshBrowserProjection,
} from "../model/browser-projection-store";
import { presenceFold } from "../model/presence-control";
import { browserOverlaySuppressing } from "../model/self-suppression";
import { browserOwnStateFor } from "../model/start-page";
import {
	type SurfaceScope,
	scopeFromKey,
	scopeKey,
	tabsInScope,
} from "../model/tab-index-model";
import { sessionDisplayName } from "../model/tab-index-model";
import { useApprovalsDockWidth } from "../model/use-approvals-dock-width";
import { BrowserApprovalsDialog } from "./browser-approvals-dialog";
import { BrowserApprovalsDock } from "./browser-approvals-dock";
import { defaultApprovalHeaderLabel } from "./browser-approvals-tray";
import { BrowserConsentBar } from "./browser-consent-bar";
import { requesterLabel } from "./browser-consent-request";
import {
	BrowserExtensionInstallStrip,
	BrowserExtensionsPage,
} from "./browser-extensions-page";
import { BrowserFileTransferRow } from "./browser-file-transfer-row";
import { BrowserFindRow } from "./browser-find-row";
import { BrowserHandOverDialog } from "./browser-hand-over-dialog";
import {
	BrowserLiveComposite,
	type LiveCompositeView,
} from "./browser-live-composite";
import { BrowserLoadFailure } from "./browser-load-failure";
import { BrowserMediaPermissionPrompt } from "./browser-media-permission-prompt";
import { BrowserNewTab } from "./browser-new-tab";
import { BrowserPageMenu } from "./browser-page-menu";
import {
	BrowserPasskeyContinuedStrip,
	BrowserPasskeyNotice,
} from "./browser-passkey-notice";
import { BrowserPresenceControl } from "./browser-presence-control";
import { BrowserTabStrip } from "./browser-tab-strip";
import {
	type AddressDismissIntent,
	type AddressFocusRequest,
	BrowserUrlBar,
} from "./browser-url-bar";
import { BrowserRoutePending, BrowserWorkspaceBody } from "./browser-workspace";

type PasskeyNoticeHostProps = Omit<
	ComponentProps<typeof BrowserPasskeyNotice>,
	"passwordManagerName"
>;

/** The passkey notice plus the one extension fact its wording needs (U10).
 * The extension list is subscribed ONLY while a notice is showing, so the
 * common no-notice browser pays nothing for it. */
const PasskeyNoticeHost: FC<PasskeyNoticeHostProps> = (props) =>
	props.notice ? <PasskeyNoticeWithExtensions {...props} /> : null;

const PasskeyNoticeWithExtensions: FC<PasskeyNoticeHostProps> = (props) => {
	const { extensions } = useBrowserExtensions();
	return (
		<BrowserPasskeyNotice
			{...props}
			passwordManagerName={passwordManagerOf(extensions)?.name ?? null}
		/>
	);
};

/**
 * The browser surface: everything that exists once per host.
 * Design: docs/design/ui-browser-tab.md 11.1 (one `WebContentsView` per tab),
 * 11.2 (who owns the rectangle), 11.3 (the layering consequence), 11.4 (focus),
 * 11.6 (popups — amended by docs/design/browser-oauth-popups.md), 11.8 (human
 * takeover), 11.9 (a route now,
 * a panel later); docs/design/browser-approval-ux.md 2 (the band is the
 * interactive surface), 4 (the surfaces), 7.1 (one implementation, two hosts).
 *
 * WHY THIS IS A COMPONENT AND NOT A ROUTE. The operator's question ("what is the
 * agent in THIS conversation doing") is conversational, not global, so the feature
 * is going to be hosted twice: the route the rail points at, and a pane inside a
 * conversation (PR 2). Everything that is once per host lives here — the rect
 * reporter, the view-visibility policy, the error notice, the tray, the
 * dock, the tab strip and URL bar wiring — and the only thing a host chooses is
 * its two scopes, its evidence tags, and its header wording. Re-implementing the
 * strip and the tray per host is rejected for the same reason `branding.md`
 * refuses a second button implementation: they would drift.
 *
 * TWO SCOPES, NOT ONE (spec §7.2, and QA round 1's Q1 is why this is a pair).
 * `tabScope` answers "which tabs does this host show", and the pane's header
 * switch is what changes it. `requestScope` answers "whose approvals does this
 * host show", and NOTHING in this component may let the first answer the second:
 * a request belongs to a conversation by WHO ASKED (spec 7.2), so on the pane's
 * All-tabs side the tray still shows only this conversation's requests - and,
 * the half that matters, an entry never leaves the queue model's input because
 * the user pressed the switch, which is what made the surface print
 * `Withdrawn by the agent` over a request that was still pending.
 *
 * PR 1 shipped these as one `scope` prop (spec §9, item 1) because the only host
 * was the route, where the two questions have the same answer. They do not in a
 * pane, and one prop could not express the difference: the tabs are scoped by
 * SESSION, the requests by REQUESTER, and the switch moves only the first. A tab
 * with no session attribution is not any conversation's and appears only under
 * `"all"` (design 7.3), in the tab scope alone.
 *
 * THE LAYOUT CONTRACT, which is the part with a rule behind every line: the
 * renderer owns layout, so this component measures the element where the page
 * should go and reports `{x, y, width, height}` to main, which applies it with
 * `view.setBounds` to the ACTIVE tab only. Everything that can move the rectangle
 * goes through one `ResizeObserver` plus a window `resize` listener: window
 * resize, the rail collapsing or expanding (the rail is a flex sibling, so this
 * element's box changes), route changes away and back (the observer fires on
 * mount and the cleanup reports null), and — new here — the dock opening or
 * closing, because the dock is a flex sibling of the content element rather than
 * an overlay (§4.2). That last one is why the dock needs no suppression: the page
 * narrows and the host re-bounds the view on the next measurement.
 *
 * WHY A NULL RECT ON UNMOUNT, rather than only hiding the view: this owns the only
 * thing that knows where the native view belongs, so the moment it unmounts
 * nothing does. Main treats a null rect as "nowhere to paint" and hides every
 * view, so leaving the surface cannot leave a page painting over the rest of the
 * app. One host is mounted at a time, so there is exactly one rect reporter
 * (design 7.3), and the handover is a required test.
 *
 * FOCUS (design 11.4): nothing here focuses anything except the approvals dock,
 * whose opening moves focus to its own header (§4.2's keyboard contract) and whose
 * Escape returns focus to the Approvals control that opened it. Creating a view and
 * setting its bounds does not focus; `view.webContents.focus()` is never called,
 * and the repo's window-mode guard scans `src/main/` for the forbidden calls. An
 * agent `open` does not activate the new tab either — main appends it and marks it,
 * and this component only ever reflects the active tab main reports.
 *
 * HUMAN TAKEOVER (design 11.8): every tab in the strip is the user's. They can
 * click it, type a URL, reload, go back, and interact with the page directly. No
 * lock, no modal claim, no "agent busy" state — the safety mechanism for the
 * concurrent case is main's per-tab command lane and the epoch-stamped refs, not
 * a UI lock, so there is nothing to render for it here.
 */

export type BrowserSurfaceHandoff = {
	sessionId: string;
	tabId: number;
	reservation: BrowserHandoffReservation;
	proof: BrowserHandoff;
	signal: AbortSignal;
	isCurrent: () => boolean;
	cancel: () => void;
	settle: (attached: boolean) => boolean;
};

export interface BrowserSurfaceProps {
	/** Which tabs this host shows. See the header comment. A host may pass a fresh
	 * object on every render: the surface keys its filters on the scope's VALUE (see
	 * `scopeKey` for the loop that naivety caused), so identity is free here. */
	tabScope: SurfaceScope;
	/**
	 * Whose approvals this host shows. Per host and NOT per switch: the route counts
	 * every request, and a conversation host counts the ones its own agent raised,
	 * whichever list its strip is showing (spec 7.2).
	 *
	 * It also has to be the scope the deck's words agree with: a host that hands
	 * down a conversation here must hand down the sentence for it too, which is the
	 * other half of `approvalHeaderLabel` (`browser-pane.tsx` states the pair).
	 */
	requestScope: SurfaceScope;
	/**
	 * The conversation THIS HOST belongs to, or `null` for a host that is not one.
	 *
	 * SEPARATE FROM `tabScope`, and the design's R1 is the reason: `tabScope` is a
	 * LENS over the pool (which tabs are listed) and this is an ORIGIN (which
	 * conversation the host is). The scope switch changes the first and must never
	 * change the second — a lens that changed what `New tab` did would mean a tab
	 * opened while reading All tabs could not be found after switching back to This
	 * conversation, which is the half-truth class this feature's copy standard
	 * exists to prevent.
	 *
	 * So a tab the user opens here is attributed to this conversation, and the pane
	 * on a DRAFT (`sessionId === null`) opens an unattributed tab like the route's,
	 * because a draft is not a conversation to attribute anything to.
	 */
	hostSessionId: string | null;
	/**
	 * This host IS the whole page (the `/browser` route), as opposed to a pane inside
	 * a conversation's rail slot. Window glass needs the fact explicitly: a page that
	 * is its own column clears the `<main>` backing (`data-glass-split`), and a pane
	 * in a conversation must NOT, or the conversation column behind it loses its
	 * ground. It is NOT derivable from `hostSessionId === null`: the rail pane on a
	 * session-less chat (a draft) also has a null session (QA round 2, Q2-1: the
	 * conversation column read alpha 0.00 with that pane open).
	 */
	isRoutePage?: boolean;
	/** This host's own evidence tag, so a run can say which host it drove (§9's
	 * item 4: the hosts never co-mount, but a test has to know which one it is
	 * driving, and PR 2's pane passes its own). */
	surfaceTag: string;
	/** The dock's evidence tag, per host, for the same reason. */
	dockSurfaceTag: string;
	/** The tray header's wording, because the sentence is a fact about the REQUEST
	 * scope: the route counts every request, and the pane counts only the requests
	 * this conversation's agent raised and has to say so (spec 7.2, interface 3).
	 *
	 * A HOST MUST KEEP THIS IN STEP WITH `requestScope`, not with `tabScope`: a
	 * conversation host whose request scope is `"all"` - the pane on a draft, where
	 * there is no conversation to be "this" one - that hands down the conversation's
	 * sentence prints a claim about a conversation that does not exist (UX round 1,
	 * U4). The pane passes the pair together for exactly that reason. */
	approvalHeaderLabel?: (count: number) => string;
	/**
	 * The way out of a scope that has nothing in it, when the host HAS other tabs to
	 * show (spec 7.2).
	 *
	 * Absent on the route, where there is no narrower list to widen: a host whose
	 * tab scope is `"all"` already shows everything, so its empty state has nothing
	 * to offer and says the plain truth ("No tabs are open."). The pane passes it,
	 * and the surface renders
	 * the action only for a conversation scope — a host that has no other scope is a
	 * host that must not offer one.
	 */
	onShowAllTabs?: () => void;
	/**
	 * Whether this surface renders its own tab strip (`"standalone"`, the default
	 * for `/browser` and `BrowserPane`) or integrates its tabs into the Unified
	 * Right Canvas tab strip (`"canvas-integrated"`, `redesign-spec.md` §4.2).
	 *
	 * In `"canvas-integrated"` mode the single `<BrowserSurface>` keeps the URL
	 * bar, find bar, transfer/permission/passkey notices, approvals dock/dialog,
	 * and single `WebContentsView` rect reporter while omitting the duplicate
	 * nested tab strip.
	 */
	chromeMode?: "standalone" | "canvas-integrated";
	/** Guard the first positive rect; only Canvas stages an Ask presentation. */
	handoff?: BrowserSurfaceHandoff;
	/** Live Canvas receipt check, including before the staged render commits. */
	hasPendingBrowserHandoff?: () => boolean;
	/** Whether this surface participates in Window glass (`false` in solid overlay panes). */
	glassSurface?: boolean;
	/** Ground role for the inset body, URL bar, find row, and empty states.
	 * Defaults to `"canvas"` on `/browser` and docked Right Canvas (`glassSurface`),
	 * and `"elevated"` inside narrow floating overlay sheets (`!isRoutePage && !glassSurface`). */
	surfaceGround?: "canvas" | "elevated";
	/** Optional override for the tabpanel `aria-labelledby` when tabs are hosted externally. */
	externalTabLabelledBy?: string;
	/** Optional override for the tabpanel element `id` when tabs are hosted externally. */
	externalTabPanelId?: string;
}

const DEFAULT_APPROVAL_HEADER = defaultApprovalHeaderLabel;

/**
 * The card's row label. `requesterLabel` deliberately names an unnamed session
 * in the app's own words ("The agent in an untitled chat"), which leaves two
 * untitled sessions indistinguishable; two rows then differ only by expiry (U10).
 * Appending a short session discriminator to THAT fallback is the one piece of
 * identity left; a named conversation still shows its title and nothing else.
 */
function cardRequesterLabel(
	id: string,
	sessions: ReadonlyArray<{ session_id: string; title?: string | null }>,
): string {
	const label = requesterLabel(id, sessions);
	return sessionDisplayName(id, sessions) === id
		? `${label} · ${id.slice(-4)}`
		: label;
}

export const BrowserSurface: FC<BrowserSurfaceProps> = ({
	tabScope,
	requestScope,
	hostSessionId,
	isRoutePage = false,
	surfaceTag,
	dockSurfaceTag,
	approvalHeaderLabel = DEFAULT_APPROVAL_HEADER,
	onShowAllTabs,
	chromeMode = "standalone",
	handoff,
	hasPendingBrowserHandoff,
	glassSurface = true,
	surfaceGround,
	externalTabLabelledBy,
	externalTabPanelId,
}) => {
	const isCanvasIntegrated = chromeMode === "canvas-integrated";
	const insetGround: "canvas" | "elevated" =
		surfaceGround ?? (isRoutePage || glassSurface ? "canvas" : "elevated");
	const chromeGround: "canvas" | "surface" | "elevated" = isRoutePage
		? "surface"
		: insetGround;
	const insetBgClass = insetGround === "elevated" ? "bg-elevated" : "bg-canvas";
	const generatedTabPanelId = useId();
	const tabPanelId = externalTabPanelId ?? generatedTabPanelId;
	/**
	 * WHY BOTH: `useId()` names this surface's tab panel elements (main's redesign,
	 * used at four sites below), and `useI18nLocale()` subscribes this component to
	 * locale changes so its extracted copy re-renders when the user switches
	 * language. They are independent concerns and neither replaces the other.
	 */
	useI18nLocale();
	const chrome = useBrowserChrome();
	/**
	 * The conversation list, read ONCE here and handed to the strip, which needs it
	 * for a group chip's name (design R3).
	 *
	 * WHY THE HOST READS IT rather than the strip: this is the same rule the
	 * hand-over dialog and the consent card already follow — a store read belongs to
	 * the component that owns the layout, and the strip has three hosts serving it.
	 * The selector is the narrow one (`state.sessions`) so a projection tick that
	 * changes anything else in that store cannot re-render the strip through it.
	 */
	const sessions = useCanonicalSessionsStore((state) => state.sessions);
	/**
	 * What the two `New tab` controls call themselves, from ONE rule.
	 *
	 * The label has to name where the tab will land, because that is the only thing
	 * the user cannot see: in a conversation the tab is attributed to it and will
	 * appear in This conversation, on the route or a draft it is attributed to
	 * nothing and will not. A label that said `New tab` in both places would leave
	 * the difference to be discovered by switching the scope and finding the tab
	 * gone, which is exactly the surprise R1 exists to remove.
	 *
	 * `"New tab in this conversation"` is long for the strip's `+`, and that is
	 * what `aria-label` is for: the glyph is unchanged and the accessible name is
	 * the sentence.
	 */
	const newTabLabel = hostSessionId
		? t("ui.browser.browser_surface.new_tab_in_this_conversation")
		: t("ui.browser.browser_surface.new_tab");
	const suppressed = useBrowserViewSuppressed();
	const suppressedBy = useSuppressedOverlayIds();
	/**
	 * Whether something OTHER than this surface's own state pages is covering the
	 * content area.
	 *
	 * The surface registers in the SAME registry every dialog, menu and tooltip
	 * uses (that is the point: one policy), but the start page and the failure
	 * panel are the browser, not an overlay over it. Two consumers need the
	 * difference: the paused note below (an overlay's note must never hide the
	 * browser's own panel) and main's shortcut ownership, which is told the reason
	 * with the hide so Cmd+L/T/R survive those two states. The id list lives in
	 * `model/self-suppression`, shared with the chord hook that filters the same
	 * snapshot.
	 */
	const overlaySuppressing = browserOverlaySuppressing(suppressedBy);
	// What the composite canvas shows: a picture of the page, a short gap
	// between two pictures, or nothing (`browser-live-composite.tsx`). Drives
	// whether the paused note is VISIBLE: with no picture and no frame coming
	// (headless, stream cleared for good) the note stays the honest state.
	const [compositeView, setCompositeView] = useState<LiveCompositeView>("none");
	const livePicture = compositeView === "picture";
	// UX U1: under a scrimless card that stays up (the update notice) a live
	// picture looks interactive while ignoring input, so it is lightly dimmed
	// and the paused line stays visible as a caption over it.
	const inertCue =
		livePicture && overlaySuppressing && suppressionNeedsInertCue(suppressedBy);
	const showPausedNote = suppressed && overlaySuppressing;
	const contentRef = useRef<HTMLDivElement | null>(null);
	/**
	 * The row the page and the dock share. Its width decides whether the side
	 * layout still has room for both; measuring the row (not the viewport) is
	 * what makes the pane's narrow width behave, including in a wide window.
	 */
	const { fullWidth: dockFullWidth, attachDockRow } = useApprovalsDockWidth();
	const approvalsTriggerRef = useRef<HTMLButtonElement | null>(null);
	/* The ⋯ trigger: at narrow widths the Approvals control is folded, so the
	   dock has no shield to return focus to and falls back to the menu it came
	   from (round-2 Q2-2). */
	const pageMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
	/* The DOM dock is the KILL-SWITCH FALLBACK only (S6d): it is mounted when the
	   host built no native card. With the card available nothing sets this. */
	const [dockOpen, setDockOpen] = useState(false);
	/* The Approvals DIALOG (S6d): grants, revoke, revoke all, forget this site and
	   clear browsing data, for the build whose approvals surface is the native
	   corner card. A BaseDialog, so the overlay policy already hides the page
	   while it is up: no page push and no extra native surface. */
	const [approvalsDialogOpen, setApprovalsDialogOpen] = useState(false);

	/* A menu-opened dock mounts while Radix is still closing; the heading focus is
	   re-requested once the menu has handed focus back (round 3, U13). */
	const [dockFocusRequest, setDockFocusRequest] = useState(0);

	/** Which request's card is expanded. View state, defaulting to the attention
	 * entry and then to the oldest — exactly the band's rule before this feature
	 * (spec 4.1), never a second copy of main's queue. */
	const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
	const [handOverTab, setHandOverTab] = useState<BrowserTabView | null>(null);
	const [busy, setBusy] = useState(false);

	/**
	 * The scope, held by IDENTITY as well as by value.
	 *
	 * WHY THIS ONE LINE MATTERS, and it is a real defect rather than tidiness: every
	 * memo and every effect below keys on `scope`'s identity — the tab memo, the
	 * request memo, and the queue model's own effects — and the queue model's clock
	 * tick re-renders this component. A host that rebuilds its scope object per render
	 * (the pane does: `{ sessionId }` in its own render body) therefore produced a new
	 * filtered ARRAY per render, which re-ran the model's effect, which published the
	 * clock, which re-rendered — a render loop whose period is the microsecond it
	 * takes to run it, on a surface that still paints and so looks fine in a frame.
	 *
	 * The fix belongs HERE rather than only in the caller, because this component owns
	 * the model and the model's contracts are its to keep: it derives its own stable
	 * scope from the scope's VALUE (the route's `"all"`, or the session id, both
	 * primitives) and hands that to everything downstream, so no host can trip it.
	 */
	const scopeField = scopeKey(tabScope);
	const stableScope = useMemo<SurfaceScope>(
		() => scopeFromKey(scopeField),
		[scopeField],
	);
	/** The requests' scope, stabilised by the same rule and for the same reason - the
	 * queue model keys on its identity, and the pane hands this one down per session
	 * rather than per render. */
	const requestScopeField = scopeKey(requestScope);
	const stableRequestScope = useMemo<SurfaceScope>(
		() => scopeFromKey(requestScopeField),
		[requestScopeField],
	);

	const state = chrome.state;
	const layoutFence = state?.handoffLayoutFence;
	const ordinaryLayoutFence = handoff ? undefined : layoutFence;
	const acknowledgedHandoff = useRef<BrowserSurfaceHandoff | undefined>(
		undefined,
	);
	const surfaceMounted = useRef(false);
	useLayoutEffect(() => {
		if (state?.handoffPending === false && !handoff)
			acknowledgedHandoff.current = undefined;
	}, [handoff, state?.handoffPending]);
	useLayoutEffect(() => {
		surfaceMounted.current = true;
		return () => {
			surfaceMounted.current = false;
			queueMicrotask(() => {
				if (!surfaceMounted.current) acknowledgedHandoff.current?.cancel();
			});
		};
	}, []);
	/**
	 * WHICH SURFACE THE SHIELD DESCRIBES. The native card (S6b) is the product
	 * path when the launch built it; the DOM dock is the fallback. One boolean
	 * feeds the button's selected style, aria-expanded and toggle, so the two
	 * states cannot disagree.
	 */
	const nativeApprovalsCard = state?.approvalsCard;
	const approvalsOpen =
		Boolean(nativeApprovalsCard?.open) ||
		(nativeApprovalsCard?.available ? approvalsDialogOpen : dockOpen);
	/*
	 * THE CARD'S LOCALE FOLLOWS THE APP, INCLUDING WHEN IT AUTO-PRESENTS (U5).
	 * The renderer is the only side that resolves the locale, so it pushes the
	 * resolved tag and direction to main whenever the route mounts or the locale
	 * changes; without this the card rendered in `en` until the first explicit
	 * open, because only `open()` carried the context.
	 */
	const locale = currentLocale();
	/*
	 * THE MODE COMES FROM THE APP'S OWN SIGNAL, not from the palette's name (F3):
	 * nine shipped light palettes (alucard, catppuccinLatte, iceberg,
	 * kanagawaLotus, linen, paper, rosePineDawn, sage, tokyoNightDay) do not
	 * contain "light", and the old substring test painted all of them dark. The
	 * exact palette name travels too, so the card paints in the user's palette
	 * rather than localOperatorLight/Dark.
	 */
	/*
	 * A COMPOSED PALETTE (contrast preset or custom accent) is named `lo-<hash>`
	 * and exists only in this document's runtime `<style>`. The card is another
	 * document with a CSP that forbids inline styles, so the name alone would
	 * paint its mode default; the values travel too. Resolved through the same
	 * composition cache the provider filled, so this is a lookup, not a compose.
	 * Null on the identity path, where the static block for the name suffices.
	 */
	const appearance = useResolvedAppearance();
	const cardFontScale = useUiPreferencesStore((s) => s.fontScale);
	/* The id the provider publishes as `data-theme`, taken from the resolution
	   rather than read off the document at render: in the commit that changes
	   the appearance, render runs BEFORE the provider's layout effect writes the
	   attribute, so a DOM read would push the previous composition's name. */
	const cardPalette = appearance.id;
	const cardPaletteVars = useMemo(() => {
		if (appearance.identity) return null;
		const { mode: _mode, ...roles } = appearance.palette;
		return roles as Record<string, string>;
	}, [appearance]);
	/* The painted palette's own mode - the same fact `applyAppearance` writes as
	   the document `dark` class, read from the resolution for the same reason. */
	const cardTheme = appearance.palette.mode === "dark" ? "dark" : "light";
	/*
	 * WHO ASKED, resolved by the side that has the session titles (F2). The queue
	 * carries only `requesterSessionId`; main cannot name a conversation, and the
	 * queue's `requester` is an authority boundary. The map is memoised on the
	 * ids so a projection tick with the same queue does not restart the card's
	 * measurement.
	 */
	const requesterIdsKey = (state?.pendingConsent ?? [])
		.map((row) => row.requesterSessionId ?? "")
		.filter(Boolean)
		.join("|");
	const requesterLabels = useMemo(() => {
		// The labels are catalogue text; touching the locale makes a language
		// switch invalidate this map (requesterLabel has no locale parameter).
		void locale;
		const labels: Record<string, string> = {};
		for (const id of requesterIdsKey.split("|")) {
			if (id && !labels[id]) labels[id] = cardRequesterLabel(id, sessions);
		}
		return labels;
		// `locale` is a dependency because `requesterLabel` formats through the
		// catalogue: a language switch must relabel the map, not only re-push it.
	}, [requesterIdsKey, sessions, locale]);
	useEffect(() => {
		if (!nativeApprovalsCard?.available) return;
		void window.api?.browser.setApprovalsCardContext({
			locale,
			dir: resolveLanguage(locale).dir,
			theme: cardTheme,
			palette: cardPalette,
			paletteVars: cardPaletteVars,
			fontScale: cardFontScale,
			requesterLabels,
		});
	}, [
		nativeApprovalsCard?.available,
		locale,
		cardTheme,
		cardPalette,
		cardPaletteVars,
		cardFontScale,
		requesterLabels,
	]);
	/*
	 * KEYBOARD ENTRY IS THE SHIELD, AND CLOSING MUST GIVE IT BACK (U1). Close and
	 * Escape focus the page in main; the shield is app DOM, not page content, so
	 * the trigger button is focused here on the true→false transition. Without
	 * this a keyboard user who opened the card had no way back into the chrome.
	 */
	const cardWasOpen = useRef(false);
	useEffect(() => {
		const isOpen = Boolean(nativeApprovalsCard?.open);
		if (cardWasOpen.current && !isOpen) {
			// At a folded row (< 300px) the toolbar control is not mounted and the
			// card was reached from the page menu: fall back to that trigger so the
			// close never drops to <body> (U2).
			(approvalsTriggerRef.current ?? pageMenuTriggerRef.current)?.focus();
		}
		cardWasOpen.current = isOpen;
	}, [nativeApprovalsCard?.open]);

	// The scope filter, applied to the projection the strip, the URL bar and the
	// waiting chips all read. `state?.tabs` is a fresh array per projection, so the
	// filter is memoised on it rather than on `state`.
	const allTabs = state?.tabs;
	const tabs = useMemo(
		() => tabsInScope(allTabs ?? [], stableScope),
		[allTabs, stableScope],
	);
	const activeTab =
		tabs.find((tab) => tab.tabId === (handoff?.tabId ?? state?.activeTabId)) ??
		null;
	/**
	 * STATE BUT NO ACTIVE TAB IN THIS SCOPE (operator report, 2026-12-17). The
	 * single native page view follows the GLOBAL active tab, which can belong to
	 * another conversation (a hand-over moves a tab's session). Without this, the
	 * other conversation's page paints through this surface's empty state and the
	 * bar shows its URL/tab id. Suppressed like the start page so the view stops
	 * painting, and every control reads the in-scope `activeTab`, never the global
	 * `state.activeTabId`. Covers both `tabs.length === 0` and `tabs.length > 0`
	 * with no selected in-scope tab; the `"all"` scope is unchanged because its
	 * active tab is always in scope.
	 */
	const outOfScope = Boolean(state) && activeTab === null;
	// In-scope rule (#2546) plus the handoff fence: no active tab in THIS scope
	// means nothing here to control, even when other tabs are listed.
	const controlsDisabled =
		activeTab === null ||
		handoff !== undefined ||
		state?.handoffPending === true;
	// Main can still have a different tab active while the visible row waits
	// for its exact attach. Recheck at dispatch too, not just on the button.
	const controlsBlocked = useCallback(
		() =>
			handoff !== undefined ||
			hasPendingBrowserHandoff?.() === true ||
			readBrowserProjection().state?.handoffPending === true,
		[handoff, hasPendingBrowserHandoff],
	);
	const runPageAction = (action: () => unknown) => {
		if (!controlsBlocked()) void action();
	};
	const navigatePage = (url: string, tabId?: number) =>
		runPageAction(() => chrome.navigate(url, tabId));
	const goForward = () => runPageAction(() => chrome.history("forward"));
	const goHome = () => runPageAction(chrome.home);
	const reloadPage = () => runPageAction(chrome.reload);
	// The active tab's agent presence, when an agent may drive it. Absent on the
	// person's own tabs and from a host that predates the overlay.
	const activePresence = activeTab?.presence
		? { tabId: activeTab.tabId, presence: activeTab.presence }
		: null;
	const addressRef = useRef<HTMLInputElement>(null);
	/**
	 * THE PERMANENT ROW'S FOCUS DOOR (S5).
	 *
	 * There is no second placement and no "raise": the field is always mounted, so
	 * every entry point (Cmd+L, a printable seed, the start page's mount) asks the
	 * row to take focus with a NONCE. `returnTo` is the origin of that request, and
	 * it is what decides where Escape/Enter hand focus back.
	 */
	const [focusRequest, setFocusRequest] = useState<AddressFocusRequest | null>(
		null,
	);
	const focusNonce = useRef(0);
	const returnTo = useRef<"page" | "chrome">("chrome");
	/** The row's box: the anchor the native suggestion child hangs from, and the
	 * width that decides which controls fold into the overflow menu. */
	const rowRef = useRef<HTMLDivElement | null>(null);
	const [anchor, setAnchor] = useState<{ x: number; width: number } | null>(
		null,
	);
	const [rowWidth, setRowWidth] = useState(0);
	const presenceFolded = presenceFold(rowWidth);

	/*
	 * ONE OWN-STATE FACT, TWO CONSUMERS (convergence round). The page menu and the
	 * chord hook must agree on "this tab has no page to control": a start
	 * projection (`""` included), a settled `about:blank`, or a failed load. In
	 * particular `about:blank` while a submitted navigation is loading is NOT
	 * own-state — the menu is enabled there, so the chords must be too.
	 */
	const navFailure = handoff ? null : (state?.navFailure ?? null);
	const onStartPage =
		!handoff && browserOwnStateFor(activeTab, chrome.pendingUrl);
	/* THE BROWSER'S OWN PAGES (lop://extensions). Main projects the tab's
	   virtual URL (src/main/browser/internal-pages.ts); the page is DOM painted
	   here in the tab's content rect with the view hidden by the same lever as the
	   start page, so it uses this renderer's trusted IPC and no web document or
	   agent CDP session can reach it. It counts as an own-state page, so main
	   refuses page controls (find, zoom, print) while it shows. */
	const internalPage =
		activeTab?.owner === "user" ? parseInternalUrl(activeTab.url) : null;
	const browserOwnState =
		onStartPage || navFailure !== null || internalPage !== null;

	const chordRootRef = useRef<HTMLDivElement | null>(null);
	/**
	 * WHERE A DISMISSED EDIT HANDS FOCUS BACK.
	 *
	 * Escape and Enter on an untouched seed are a return to the PAGE whenever one
	 * is presented (operator report, 2026-10-24): the field took the caret from
	 * the page it was editing, and the request's origin cannot answer where it
	 * belongs afterwards — a click into the field records `chrome` even with a
	 * page right below it, which parked a keyboard user on the chord root behind
	 * the page. The own-state test is the page fact, not the origin: a start page,
	 * a settled `about:blank` or a failed load has nothing to type into, so the
	 * chord root is still right. A committed navigation keeps the request-origin
	 * rule; a main-decided dismissal never reaches this callback, because main
	 * (or the press) has already put focus where it belongs. */
	const renderedPresentation = state?.presentation;
	const returnBrowserFocus = useCallback(
		(intent?: AddressDismissIntent) => {
			if (controlsBlocked()) return;
			if (intent === "escape" || intent === "cancel") {
				if (browserOwnState) {
					chordRootRef.current?.focus({ preventScroll: true });
					return;
				}
				void browserBridge()
					?.focusPage(renderedPresentation ?? undefined)
					.catch(() => {});
				return;
			}
			if (returnTo.current === "page") {
				void browserBridge()
					?.focusPage(renderedPresentation ?? undefined)
					.catch(() => {});
				return;
			}
			chordRootRef.current?.focus({ preventScroll: true });
		},
		[browserOwnState, controlsBlocked, renderedPresentation],
	);

	const raiseAddress = useCallback(
		(options?: { origin?: "page" | "chrome"; seed?: string }) => {
			if (controlsBlocked()) return;
			returnTo.current = options?.origin ?? "chrome";
			focusNonce.current += 1;
			setFocusRequest({
				nonce: focusNonce.current,
				seed: options?.seed,
				selectAll: options?.seed === undefined,
			});
		},
		[controlsBlocked],
	);

	const addressController = useRef<AddressController>({
		raise: raiseAddress,
	});
	addressController.current = {
		raise: raiseAddress,
	};

	const {
		root: chordRoot,
		closeTab,
		findReturnToPage,
		openFind,
	} = useBrowserChords(
		chrome,
		tabs,
		hostSessionId,
		addressController,
		browserOwnState,
		controlsBlocked,
	);

	// The ROW's own band, remeasured on anything that can move it: the child list
	// is positioned by main from this anchor, and a stale width would paint it
	// under the wrong part of the row. The same measurement feeds the fold tiers
	// (Home at <360, Forward at <300), so the menu can never show a duplicate of a
	// control the row is currently painting.
	useLayoutEffect(() => {
		const element = rowRef.current;
		if (!element) return;
		const measureAnchor = (): void => {
			const rect = element.getBoundingClientRect();
			setAnchor({ x: Math.round(rect.left), width: Math.round(rect.width) });
			setRowWidth(Math.round(rect.width));
		};
		measureAnchor();
		const observer = new ResizeObserver(measureAnchor);
		observer.observe(element);
		window.addEventListener("resize", measureAnchor);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", measureAnchor);
		};
	}, []);

	// THE ONE CLOCK (spec 3.3). The queue model owns the 1s interval and the
	// ordinal, so the tray, the dock, the tab chips and the badge cannot disagree.
	//
	// THE REQUESTS' OWN SCOPE, which is NOT the one above. `requestsInScope` filters
	// a different field (the requester) from `tabsInScope` (the tab's session), and a
	// host hands down the two separately: that is what makes the pane's tray count
	// this conversation's live requests while its strip shows every tab, and the
	// route count every request, from the same component and the same model.
	const requests = state?.pendingConsent;
	const pendingRequests = useMemo(
		() => requestsInScope(requests ?? [], stableRequestScope),
		[requests, stableRequestScope],
	);
	const queue = useApprovalQueue(pendingRequests, tabs);

	const availability = state?.availability;
	const waitingForBrowser = availability && availability.status !== "ready";
	const viewportReady = chrome.available && !waitingForBrowser;
	// ---- layout: report the rectangle ---------------------------------------
	// React 18 can replay effects without reattaching the DOM ref, and
	// ResizeObserver alone misses position-only x/y shifts (sidebar collapse,
	// Overview Card tier change, or divider movement without changing contentRef
	// width/height). Both route and embedded hosts therefore share
	// `measureBrowserRouteRect` (inward integer DIPs + native `borderRadius`
	// resolved from actual `[data-workspace-frame]` containment, replacing the
	// old `0.3r` padding moat in both docked and narrow overlay Side Canvas) and
	// `trackBrowserRouteRect` (rAF diffing that emits zero IPC when bounds and
	// radius are unchanged, and synchronously reports `null` on unmount so
	// switching to any non-browser tab hides the native view).
	const [inWorkspaceFrame, setInWorkspaceFrame] = useState(isRoutePage);
	const borderRadiusRef = useRef(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-read frame containment and radius when host presentation mode changes.
	useLayoutEffect(() => {
		if (!viewportReady) {
			borderRadiusRef.current = 0;
			return;
		}
		const element = contentRef.current;
		const framed = Boolean(element?.closest?.("[data-workspace-frame]"));
		setInWorkspaceFrame(framed);
		borderRadiusRef.current = resolveFrameBorderRadius(element);
	}, [viewportReady, isRoutePage, glassSurface, chromeMode]);

	useLayoutEffect(() => {
		if (handoff?.signal.aborted) return;
		if (!viewportReady) {
			if (!handoff) return;
			let disposed = false;
			queueMicrotask(() => {
				if (!disposed) handoff.settle(false);
			});
			return () => {
				disposed = true;
			};
		}
		const element = contentRef.current;
		if (!element) return;
		// Check live `[data-workspace-frame]` containment directly on `element`
		// so responsive docked <-> overlay transitions cannot read a stale radius,
		// while avoiding per-frame `getComputedStyle` calls in steady state.
		let lastFramed: boolean | null = null;
		const readRect = () => {
			const framed = Boolean(element.closest?.("[data-workspace-frame]"));
			if (framed !== lastFramed) {
				const changedAfterMount = lastFramed !== null;
				lastFramed = framed;
				borderRadiusRef.current = framed
					? resolveFrameBorderRadius(element)
					: 0;
				if (changedAfterMount) setInWorkspaceFrame(framed);
			}
			return measureBrowserRouteRect(element, borderRadiusRef.current);
		};
		const unregisterRect = registerBrowserViewRect(readRect);
		if (!handoff) {
			const stop = trackBrowserRouteRect(readRect, (rect) =>
				chrome.setContentRect(
					rect,
					ordinaryLayoutFence,
					acknowledgedHandoff.current?.reservation,
				),
			);
			return () => {
				unregisterRect();
				stop();
			};
		}

		// Main revoked the preceding native owner before returning the reservation.
		// This mount may spend only that reservation, never ordinary geometry.
		let disposed = false;
		let issued = false;
		let acknowledged = false;
		let stop: (() => void) | undefined;
		const retract = () => {
			disposed = true;
		};
		// Strip close must clear native geometry now, not wait for React to
		// unmount after the selected row changes.
		handoff.signal.addEventListener("abort", retract, { once: true });
		const finish = (attached: boolean) => {
			if (disposed) return;
			if (attached) acknowledgedHandoff.current = handoff;
			acknowledged = handoff.settle(attached);
			if (!acknowledged && acknowledgedHandoff.current === handoff)
				acknowledgedHandoff.current = undefined;
			if (!acknowledged && !disposed) retract();
		};
		const report = (rect: ContentRect | null) => {
			if (acknowledged || disposed) return;
			if (!handoff.isCurrent()) {
				finish(false);
				return;
			}
			if (!rect) {
				if (issued) finish(false);
				return;
			}
			if (issued) return;
			issued = true;
			void deliverHandoffContentRect(handoff.reservation, rect)
				.then(async (attached) => {
					if (
						!attached ||
						disposed ||
						!handoff.isCurrent() ||
						browserOverlaySuppressing(suppressedOverlayIds().join(","))
					)
						return false;
					const confirmed = await browserBridge()?.confirmHandoff?.(
						handoff.reservation,
					);
					if (!confirmed || disposed || !handoff.isCurrent()) return false;
					const current = await refreshBrowserProjection();
					const ack = current?.handoffAcknowledgement;
					const tab = current?.tabs.find((tab) => tab.tabId === handoff.tabId);
					return (
						!disposed &&
						handoff.isCurrent() &&
						ack?.sequence === handoff.reservation.sequence &&
						ack.slot === handoff.reservation.slot &&
						current?.activeTabId === handoff.tabId &&
						tab?.sessionId === handoff.sessionId &&
						tab.browserHandoff?.key === handoff.proof.key &&
						tab.browserHandoff.origin === handoff.proof.origin
					);
				})
				.then(finish, () => finish(false));
		};
		const frame = requestAnimationFrame(() => {
			if (disposed) return;
			stop = trackBrowserRouteRect(
				() =>
					browserOverlaySuppressing(suppressedOverlayIds().join(","))
						? null
						: readRect(),
				report,
			);
		});
		return () => {
			handoff.signal.removeEventListener("abort", retract);
			if (!acknowledged && !disposed) retract();
			disposed = true;
			cancelAnimationFrame(frame);
			stop?.();
			unregisterRect();
		};
	}, [chrome.setContentRect, handoff, ordinaryLayoutFence, viewportReady]);

	// A banner click names the pending request; the band is already rendering it,
	// so the only job here is to make sure this surface is showing current state.
	useEffect(() => {
		const api = window.api?.browser;
		if (!api) return;
		return api.onConsentAttention(() => void chrome.refresh());
	}, [chrome.refresh]);

	const runBusy = useCallback(async (action: () => Promise<void>) => {
		setBusy(true);
		try {
			await action();
		} finally {
			setBusy(false);
		}
	}, []);

	// A banner click names the request it was raised for, and the shell has already
	// navigated here (see `shared/browser-consent-attention`). This surface's part is
	// to SELECT it — the band shows THAT request rather than the oldest.
	//
	// IT DOES NOT DECIDE WHEN THE MEMORY IS DROPPED, and that is deliberate (UX round
	// 1, U1): a surface sees one scope, so this one read "not in my list" as "gone" for
	// a request that belongs to no conversation here and cleared the memory before the
	// router had mounted the surface the click was for. The shell owns that question
	// now (`use-consent-attention-lifetime.ts`, called once in `app.tsx`); every
	// surface only reads the answer.
	const attention = useConsentAttention();
	const named = attention
		? pendingRequests.find((entry) => entry.entryId === attention)
		: undefined;
	// An attention click moves the selection, but a LOCAL selection is not thrown
	// away by an unrelated refresh: only a named request takes the selection over.
	useEffect(() => {
		if (named) setSelectedEntryId(named.entryId);
	}, [named]);

	const selectedRow =
		queue.rows.find((row) => row.request.entryId === selectedEntryId) ??
		queue.rows[0] ??
		null;
	const pendingSelected = selectedRow?.request ?? null;

	const decide = useCallback(
		(
			entryId: string,
			decision: Parameters<typeof chrome.respondToConsent>[1],
		) => {
			// Told to the model before the IPC leaves, so the row this answer came from
			// is not reported as "withdrawn by the agent" when the projection drops it
			// (spec 3.4: an answered request is excluded from the expiry memory).
			queue.noteDecision(entryId);
			void runBusy(() => chrome.respondToConsent(entryId, decision));
		},
		[chrome.respondToConsent, queue.noteDecision, runBusy],
	);

	/*
	 * THE BAND CAN UNMOUNT UNDER THE PRESSED CONTROL, so focus is handed on rather
	 * than dropped (UX round 2, U11). Answering the LAST request leaves the band
	 * nothing to render - a user decision writes no resolved row, that memory is for
	 * expiry and withdrawal - and the pressed control goes with it, so
	 * `document.activeElement` fell to `<body>` and a keyboard user restarted from the
	 * top of the document. The Approvals control is where `closeDock` sends focus too;
	 * this is the same "task finished" moment.
	 *
	 * ON THE TRANSITION, NOT ON A FRAME OF THE CLICK (review round 3, MINOR). The first
	 * version scheduled this in `requestAnimationFrame` from the click handler and
	 * bailed unless focus was already unowned - but the band is rendered from the
	 * projection, `noteDecision` writes only a ref, so at the next frame the pressed
	 * button was normally still mounted and still focused (Chromium focuses a button on
	 * click) and the guard returned. The band then unmounted when the IPC push landed,
	 * and focus fell to `<body>` exactly as before: the handoff only fired when the
	 * round trip beat the frame. Observing the band empty is the reliable signal, since
	 * it is the event that actually removes the focused node.
	 *
	 * Still guarded on focus being genuinely unowned and the dock being closed: an
	 * expiry elsewhere, or a user whose attention is on the page, must not have the
	 * control grabbed out from under them. `bandWasShowing` keeps a first mount with an
	 * empty queue from stealing focus on load.
	 */
	const bandShowing = queue.rows.length > 0 || queue.resolved.length > 0;
	const bandWasShowing = useRef(false);
	useEffect(() => {
		const wasShowing = bandWasShowing.current;
		bandWasShowing.current = bandShowing;
		if (bandShowing || !wasShowing) return;
		if (dockOpen) return;
		if (document.activeElement !== document.body) return;
		(approvalsTriggerRef.current ?? pageMenuTriggerRef.current)?.focus();
	}, [bandShowing, dockOpen]);

	/*
	 * ANNOUNCE A NEW REQUEST WHEN THE CARD IS THE SURFACE (U4). The band this
	 * replaces carried `aria-live="polite"` because it appears without the user's
	 * action; with the native card the band is not mounted, the toolbar badge is
	 * `aria-hidden` and the card document is a separate native view, so nothing in
	 * the app renderer told a screen-reader user that an agent was waiting. This
	 * visually hidden status says it with the existing toolbar-control sentence (no
	 * new copy). Only an increase is an arrival: decreases clear the status without
	 * replacing it with another positive count. The toolbar still carries the live
	 * count; announcing 2 -> 1 here would repeat a dismissal as new work (Q2-2).
	 * The region is always mounted, empty
	 * first: a live region inserted already holding text is not reliably announced.
	 */
	const [approvalsAnnouncement, setApprovalsAnnouncement] = useState("");
	const lastAnnouncedCount = useRef(0);
	useEffect(() => {
		const previous = lastAnnouncedCount.current;
		lastAnnouncedCount.current = queue.count;
		if (!nativeApprovalsCard?.available || queue.count === previous) return;
		setApprovalsAnnouncement(
			queue.count > previous
				? t("ui.browser.browser_url_bar.approvals_waiting", {
						count: queue.count,
					})
				: "",
		);
	}, [queue.count, nativeApprovalsCard?.available]);

	const closeDock = useCallback(() => {
		setDockOpen(false);
		// Escape and the close button both return focus to the control that opened
		// the dock (spec 4.2's keyboard contract), so a keyboard user is not dropped
		// at the top of the document.
		(approvalsTriggerRef.current ?? pageMenuTriggerRef.current)?.focus();
	}, []);

	/*
	 * THE APPROVALS ROUTE, one rule for both entry points (S6d).
	 *
	 * With the native card available the toolbar control is the card's explicit
	 * open WHEN THERE IS SOMETHING TO DECIDE, and the Approvals dialog otherwise:
	 * a control that toggled an empty (hidden) card would be a dead button, and the
	 * grants have no other toolbar home. The page menu always opens the dialog, so
	 * grants stay reachable while requests are pending (the card does not list
	 * them). Without the card (the kill switch, or a post-construction child
	 * failure) it is the dock toggle it always was. `queue.count` is the
	 * expiry-aware renderer count, the same number the badge shows, so the control
	 * and its badge cannot disagree about "nothing is pending".
	 *
	 * Returns whether the request left a PANEL that wants the keyboard (the dock),
	 * which the page menu reads to decide whether Radix may return focus to its
	 * trigger. The card and the dialog manage their own focus, so they return
	 * false.
	 */
	const openApprovalsRoute = useCallback(
		(source: "toolbar" | "menu"): boolean => {
			// During a cold open the band answers immediately. A second shield
			// press still closes that pending open, rather than opening the dock.
			if (
				source === "toolbar" &&
				queue.count > 0 &&
				nativeApprovalsCard?.open
			) {
				void window.api?.browser.closeApprovalsCard();
				return false;
			}
			if (!nativeApprovalsCard?.available) {
				const opening = !dockOpen;
				setDockOpen(opening);
				return opening;
			}
			if (source === "toolbar" && queue.count > 0) {
				const cardLocale = currentLocale();
				void window.api?.browser.openApprovalsCard({
					locale: cardLocale,
					dir: resolveLanguage(cardLocale).dir,
					fontScale: cardFontScale,
				});
				return false;
			}
			setApprovalsDialogOpen(true);
			// The page menu reads `true` as "a panel took focus, decline Radix's
			// return to the trigger". A dialog is not that panel: it traps focus
			// itself, and on close it names the control to return to
			// (`returnFocusTo`). Radix's own return goes to the menu item, which
			// unmounts with the menu, so the dialog does not rely on it (U2).
			return false;
		},
		[
			nativeApprovalsCard?.available,
			nativeApprovalsCard?.open,
			queue.count,
			dockOpen,
			cardFontScale,
		],
	);

	/* A card that disappears (a post-construction child failure pushes
	   `available: false`) takes the dialog's route with it: the dock fallback
	   owns grants again, and a stale `true` must not reopen the dialog if the
	   card ever returns. */
	useEffect(() => {
		if (!nativeApprovalsCard?.available) setApprovalsDialogOpen(false);
	}, [nativeApprovalsCard?.available]);

	const currentOrigin = activeTab ? originOfUrl(activeTab.url) : null;
	// A failed load leaves Chromium's own surface in the view - blank, because
	// Electron ships no error page - so the reason can only be painted here, and the
	// view has to go away for this panel to be visible at all (design 11.3). That is
	// the same hide-and-restore lever the overlay policy uses; the id says which
	// reason applied, so a paused page is never mistaken for a broken one.
	// WHICH OF THE TWO EXPLANATIONS THE USER GETS WHEN BOTH ARE TRUE.
	//
	// A dialog can be open over a tab whose last load failed, and the two states say
	// different things: one is about something the user has just opened, the other
	// about the page underneath. The overlay wins, because it is the user's own
	// immediate action and its copy is a promise about what closing it does - a
	// promise that stays true here, since closing the dialog reveals the failure
	// panel. Letting the panel win instead left "close it to bring the page back"
	// unreachable in exactly the state it was written for.
	//
	// `overlaySuppressing` (above) is the filter, and it must stay one: every
	// registration THIS component makes is the browser itself, so a filter that
	// read one of them as "a dialog is open" would hide the state it registers for.
	// The list lives in `model/self-suppression` because the chord hook needs the
	// same answer; a second copy here is the drift that module prevents.
	const showingFailure =
		navFailure !== null &&
		state !== null &&
		activeTab !== null &&
		!overlaySuppressing;
	// Registered for the failure whether or not the panel is the thing on screen:
	// while an overlay is up the view is hidden anyway, and releasing the
	// registration behind a dialog would restore a blank Chromium surface over it.
	useSuppressBrowserView(
		navFailure !== null,
		"browser-state",
		"browser-load-failure",
	);

	// THE START PAGE (LOH-13 slice B). A fresh or Home-returned tab sits on
	// `about:blank`, whose native surface is a bare blank rectangle with no
	// way to tell it from a loaded empty page. While the ACTIVE tab is on that
	// start state the renderer paints its own start surface instead, so the
	// view is suppressed by the same lever as the failure panel — registered
	// whenever the state holds, shown only when no overlay owns the moment
	// (an open dialog's paused note keeps precedence, exactly as it does over
	// the failure panel). No URL is loaded and no origin is created — this is
	// DOM under a hidden view, and the tab's own `about:blank` is untouched.
	//
	// WHAT ENDS IT. The gate reads the facts MAIN owns about the tab it is
	// actually on — its url, its own per-tab `loading` — PLUS its own pending note
	// for that same tab (`chrome.pendingUrl`, F3/F4 round 3).
	//
	// THE PENDING TERM IS BACK, AND IT IS NOT THE ROUND-2 BUG. Round 2 removed it
	// because the note then outlived a refused attempt (F1): cleared only by a
	// landed non-blank url, it stayed set with the tab back on `about:blank`, so the
	// start page was suppressed for good behind a blank view. Two things changed and
	// make the term correct rather than dangerous. First, the note is RELEASED when
	// an attempt is refused (`navigate` in the hook), when a read lands a non-blank
	// page for that same tab (`refresh`), and by the explicit `home`/`stop`
	// controls — so it can no longer outlive its attempt. A start-state read
	// deliberately does NOT release it: an accepted navigate looks identical to an
	// idle start state until main pushes `did-start-loading`, so releasing there
	// would clear a legitimate submit (F4). Second, it is KEYED to the tab that
	// made it (F3), so the hook only reports it for the active tab, and neither the
	// round-2 leak across tabs nor a fresh tab reading another tab's state is
	// possible.
	//
	// WHY IT IS NEEDED AT ALL (F4). Without it the start page lingered over an
	// ACCEPTED navigation for the window between the user's submit and main's own
	// `loading` push: the last projection still said `about:blank` and
	// `loading:false` for that tab, so a page the user had just launched was
	// painted over by the start surface. The note is set synchronously on submit, so
	// it closes exactly that window.
	// `onStartPage` is derived above with `browserOwnState`, so the row's menu and
	// the chord hook cannot disagree about which tabs have a page to control.
	const showingNewTab =
		onStartPage && navFailure === null && !overlaySuppressing;

	// ---- the overlay policy -------------------------------------------------
	// One boolean → one IPC call → `setVisible(false)` on open and `(true)` on
	// close (design 11.3). The strip and the URL bar are outside the view's rect,
	// so they stay painted and the screen never looks empty. The approvals dock is
	// deliberately NOT part of this: it narrows the content rect instead, which is
	// the whole reason the queue lives in a dock rather than a sheet (spec §2).
	//
	// `ownPage` is the reason half: the view is hidden EITHER so an overlay can
	// paint OR so the browser's own start/failure state can. It is a property of
	// the STATE, not of `overlaySuppressing` — an overlay opened ON the start page
	// is still a start page, and main must keep refusing page controls there
	// (QA Q3-1: deriving it from the overlay filter turned the own-state refusal
	// off the moment the ⋯ menu opened).
	// Out-of-scope state is the browser's own content too (third arg): main must
	// not read the hidden global page as "hidden by an overlay" and then stream
	// its composited frames here or admit page controls on another conversation's tab.
	useEffect(() => {
		if (handoff) return; // The guarded rect owns visibility until it settles.
		chrome.setViewVisible(
			!suppressed,
			suppressed && !overlaySuppressing,
			suppressed && (browserOwnState || outOfScope),
			layoutFence,
		);
	}, [
		chrome.setViewVisible,
		layoutFence,
		handoff,
		suppressed,
		overlaySuppressing,
		browserOwnState,
		outOfScope,
	]);

	const overlayHealth = state?.addressOverlay;
	const overlayMode: "popout" | "suspend" =
		overlayHealth?.mode === "popout" ? "popout" : "suspend";

	/*
	 * THE START PAGE HAS ONE FIELD NOW (S5, ruling 2). It used to centre its own
	 * input and Go button because the omnibox was hidden at rest. With a permanent
	 * row those would be two address fields for one value, so the row takes focus
	 * when the start state becomes current — a new tab, a Home press, a closed
	 * tab's replacement — and it is seeded from `refusedUrl` when a navigation was
	 * refused, which is the same "keep the address to correct" contract the start
	 * page's own field used to carry.
	 *
	 * The effect is armed on the TRANSITION into the start state, not on every
	 * render: a user who tabs away from the row to read the page must not have
	 * focus pulled back. A later refused URL re-seeds once per distinct value.
	 */
	const startFocusArmed = useRef(false);
	const lastRefusedSeed = useRef<string | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the transition and the refused address are the triggers.
	useEffect(() => {
		/* KEYED ON `onStartPage`, NOT `showingNewTab` (round-1 MINOR-1): the latter
		   also drops while an overlay suppresses the view, so closing any dialog on a
		   new tab pulled focus into the row a second time. The start STATE did not
		   change when the dialog opened, and it must not re-arm when it closes. */
		if (!onStartPage) {
			startFocusArmed.current = false;
			lastRefusedSeed.current = null;
			return;
		}
		const seed = chrome.refusedUrl ?? undefined;
		if (
			startFocusArmed.current &&
			(seed === undefined || seed === lastRefusedSeed.current)
		)
			return;
		startFocusArmed.current = true;
		lastRefusedSeed.current = seed ?? null;
		raiseAddress({ origin: "chrome", seed });
	}, [onStartPage, chrome.refusedUrl]);
	/* A live page puts the separate chrome on the sidebar's raw rung. Loading,
	 * error and start states share the frame's elevated role instead; the
	 * narrow area around the native viewport keeps the frame's backdrop. */
	const glassLivePage =
		navFailure === null && !onStartPage && activeTab !== null;
	useSuppressBrowserView(onStartPage, "browser-state", "browser-start-page");
	// The out-of-scope state is the browser's own empty state, not an overlay:
	// its label is in `model/self-suppression` so the paused note never fires.
	useSuppressBrowserView(outOfScope, "browser-state", "browser-out-of-scope");
	useSuppressBrowserView(
		internalPage !== null,
		"browser-state",
		"browser-internal-page",
	);
	const openExtensionsPage = useCallback(() => {
		if (controlsBlocked()) return;
		if (activeTab?.owner === "user") {
			void chrome.navigate(EXTENSIONS_PAGE_URL, activeTab.tabId);
			return;
		}
		// U8: the start page (no tab) or an agent's tab cannot show the page —
		// the browser's own pages open only in the user's tabs — so it opens in a
		// NEW user tab, which newTab makes the active one.
		void (async () => {
			await chrome.newTab(hostSessionId);
			if (!controlsBlocked()) await chrome.navigate(EXTENSIONS_PAGE_URL);
		})();
	}, [
		activeTab?.owner,
		activeTab?.tabId,
		chrome.navigate,
		chrome.newTab,
		controlsBlocked,
		hostSessionId,
	]);

	// A reachable IPC bridge is not a ready browser. In particular, startup's
	// empty projection must not offer New tab or claim the saved tabs are gone.
	if (waitingForBrowser) {
		const status = (
			<output
				className={cn(
					"flex h-full flex-col items-center justify-center gap-3 p-6 text-center",
					isCanvasIntegrated ? "bg-transparent" : insetBgClass,
				)}
				aria-live="polite"
				aria-busy={availability.status !== "unavailable"}
				data-tour-tag="browser-availability"
				data-glass-region={isRoutePage ? "pane-leaf" : undefined}
				data-glass-plane={glassSurface ? "clear" : undefined}
				data-browser-status={availability.status}
			>
				{availability.status === "unavailable" ? (
					<>
						<div
							className="flex size-12 items-center justify-center rounded-full bg-surface"
							data-browser-emblem-disc=""
						>
							<AlertTriangle aria-hidden className="size-5 text-warning" />
						</div>
						<span className="font-medium text-ink text-title tracking-tight">
							{t("ui.browser.browser_surface.browser_unavailable")}
						</span>
						<p className="max-w-sm text-body-sm text-ink-muted">
							{availability.message}
						</p>
						{availability.canRetry ? (
							<Button
								variant="primary"
								size="sm"
								className="rounded-full px-4"
								onClick={() => void chrome.retry()}
								data-tour-tag="browser-availability-retry"
							>
								{t("ui.browser.browser_surface.try_again")}
							</Button>
						) : null}
					</>
				) : (
					<>
						<Spinner size="lg" />
						<p className="text-body-sm text-ink-muted">
							{availability.status === "retrying"
								? t("ui.browser.browser_surface.startup_retry", {
										attempt: availability.attempt,
										maximum: availability.maxAttempts,
									})
								: t("ui.browser.browser_surface.starting_browser")}
						</p>
					</>
				)}
			</output>
		);
		return isRoutePage ? (
			<BrowserRoutePending>{status}</BrowserRoutePending>
		) : (
			status
		);
	}

	if (!chrome.available) {
		const status = (
			<div
				className={cn(
					"flex h-full items-center justify-center p-6",
					isCanvasIntegrated ? "bg-transparent" : insetBgClass,
				)}
				data-glass-region={isRoutePage ? "pane-leaf" : undefined}
				data-glass-plane={glassSurface ? "clear" : undefined}
			>
				<p className="text-body-sm text-ink-muted">
					{t("ui.browser.browser_surface.the_browser_is_only_available_in_the")}
				</p>
			</div>
		);
		return isRoutePage ? (
			<BrowserRoutePending>{status}</BrowserRoutePending>
		) : (
			status
		);
	}

	const insetHeader = (
		<>
			{/* THE PERMANENT ADDRESS ROW. On `/browser` it sits inside the unified
			    `bg-surface` `[data-browser-route-chrome]` shell bar right below the
			    pill tabs, flowing borderlessly into the rounded webpage frame; in
			    Side Canvas it blends transparently onto the sheet ground. */}
			<BrowserUrlBar
				embedded={isCanvasIntegrated}
				glassSurface={glassSurface}
				rootRef={rowRef}
				inputRef={addressRef}
				tabId={activeTab?.tabId ?? null}
				url={activeTab ? ((handoff ? activeTab.url : state?.url) ?? "") : ""}
				pendingUrl={handoff || activeTab === null ? null : chrome.pendingUrl}
				loading={
					activeTab
						? Boolean(handoff ? activeTab.loading : state?.loading)
						: false
				}
				canGoBack={Boolean(state?.canGoBack)}
				canGoForward={Boolean(state?.canGoForward)}
				disabled={controlsDisabled}
				hideForward={rowWidth > 0 && rowWidth < 300}
				hideHome={rowWidth > 0 && rowWidth < 360}
				startPage={onStartPage}
				placeholder={
					onStartPage
						? t("ui.browser.browser_new_tab.address_placeholder")
						: undefined
				}
				ownState={browserOwnState}
				overlayReason={overlayHealth?.reason ?? null}
				narrow={rowWidth > 0 && rowWidth < 360}
				surfaceGround={chromeGround}
				centerField={isRoutePage}
				onNavigate={(url, expectedTabId) => {
					// Never navigate a tab outside this scope: the bar's draft belongs to
					// the in-scope active tab, and main would otherwise fall back to the
					// global active tab (another conversation's).
					if (activeTab === null || expectedTabId !== activeTab.tabId) return;
					navigatePage(url, expectedTabId);
				}}
				onBack={() => runPageAction(() => chrome.history("back"))}
				onForward={goForward}
				onReload={reloadPage}
				onStop={() => runPageAction(chrome.stop)}
				onHome={goHome}
				loadFailure={navFailure}
				overlayMode={overlayMode}
				anchor={anchor}
				focusRequest={focusRequest}
				onDismiss={returnBrowserFocus}
				onCommitted={returnBrowserFocus}
				menu={
					<div className="flex shrink-0 items-center gap-0.5">
						{activePresence && presenceFolded !== "menu" && (
							<BrowserPresenceControl
								// Keyed by tab: an optimistic label must not carry over to
								// the next tab's control.
								key={activePresence.tabId}
								presence={activePresence.presence}
								fold={presenceFolded}
								onTakeOver={() => chrome.takeOver(activePresence.tabId)}
								onResume={() => chrome.resumeAgent(activePresence.tabId)}
							/>
						)}
						{!(rowWidth > 0 && rowWidth < 300) && (
							<span className="relative flex shrink-0 items-center">
								<Tooltip
									side="top"
									align="end"
									content={t("ui.browser.chrome.approvals")}
								>
									<Button
										ref={approvalsTriggerRef}
										variant="ghost"
										size="icon-sm"
										className={cn(
											"rounded-full text-ink-muted hover:bg-row-hover hover:text-ink",
											(queue.count > 0 || approvalsOpen) &&
												"bg-row-selected text-ink",
										)}
										onClick={() => openApprovalsRoute("toolbar")}
										aria-expanded={approvalsOpen}
										aria-label={
											queue.count > 0
												? t("ui.browser.browser_url_bar.approvals_waiting", {
														count: queue.count,
													})
												: t("ui.browser.chrome.approvals")
										}
										data-tour-tag="browser-approvals"
									>
										<ShieldCheck aria-hidden className="size-3.5" />
									</Button>
								</Tooltip>
								{queue.count > 0 && (
									<span className="pointer-events-none absolute -top-0.5 -right-0.5">
										{/* 2px per side: half the 4px gap above the control, so the
										    badge's 2px ring stays inside the row (D6b). */}
										<Badge
											variant="attention"
											shape="pill"
											size="count"
											className={cn(
												"ring-2",
												chromeGround === "surface"
													? "ring-surface"
													: chromeGround === "elevated"
														? "ring-elevated"
														: "ring-canvas",
											)}
											aria-hidden="true"
											data-tour-tag="browser-approvals-badge"
										>
											{countLabel(queue.count, 99)}
										</Badge>
									</span>
								)}
							</span>
						)}
						{chromeMode === "canvas-integrated" && onShowAllTabs && (
							<Tooltip
								side="top"
								align="end"
								content={t("ui.browser.browser_surface.show_all_tabs")}
							>
								<Button
									variant="ghost"
									size="icon-sm"
									className="rounded-full text-ink-muted hover:bg-row-hover hover:text-ink"
									onClick={onShowAllTabs}
									aria-label={t("ui.browser.browser_surface.show_all_tabs")}
									data-tour-tag="browser-canvas-all-tabs"
								>
									<ExternalLink aria-hidden className="size-3.5" />
								</Button>
							</Tooltip>
						)}
						<BrowserPageMenu
							disabled={controlsDisabled}
							canGoForward={Boolean(state?.canGoForward)}
							pageZoom={state?.pageControls?.zoom ?? 1}
							waitingCount={queue.count}
							downloadsDir={chrome.state?.transfers?.dir ?? null}
							showForward={rowWidth > 0 && rowWidth < 300}
							showHome={rowWidth > 0 && rowWidth < 360}
							onForward={goForward}
							onHome={goHome}
							onFind={() => void openFind("chrome")}
							onPrint={() => {
								if (!controlsBlocked() && activeTab !== null)
									void chrome.pageControl(activeTab.tabId, "print");
							}}
							onResetZoom={() => {
								if (!controlsBlocked() && activeTab !== null)
									void chrome.pageControl(activeTab.tabId, "reset");
							}}
							onOpenDownloads={() => void chrome.revealDownloads()}
							onOpenApprovals={() => openApprovalsRoute("menu")}
							onDockOpened={() => setDockFocusRequest((n) => n + 1)}
							triggerRef={pageMenuTriggerRef}
							showApprovalsFolded={rowWidth > 0 && rowWidth < 300}
							presenceControl={
								activePresence && presenceFolded === "menu"
									? {
											control: activePresence.presence.control,
											onTakeOver: () =>
												void chrome.takeOver(activePresence.tabId),
											onResume: () =>
												void chrome.resumeAgent(activePresence.tabId),
										}
									: null
							}
							canControlPage={
								!controlsDisabled && !browserOwnState && activeTab !== null
							}
							onManageExtensions={openExtensionsPage}
							surfaceGround={chromeGround}
						/>
					</div>
				}
				// Suggestions are one list for the field: persistent history is
				// session-agnostic, so there is no display scope to pass.
				addressHistory={
					handoff ? undefined : (request) => chrome.addressHistory(request)
				}
				onStateChanged={chrome.onStateChanged}
			/>
			{!controlsDisabled && (
				<BrowserFindRow
					chrome={chrome}
					returnToPage={findReturnToPage}
					surfaceGround={chromeGround}
					embedded={isCanvasIntegrated}
					glassSurface={glassSurface}
				/>
			)}
			{state?.pageControls?.notice && (
				<output
					aria-live="polite"
					data-glass-region={isRoutePage ? "chrome" : undefined}
					data-glass-plane={glassSurface ? "clear" : undefined}
					className={cn(
						"shrink-0 border-0 px-3 py-1 text-body-sm text-ink-muted",
						isRoutePage
							? "bg-surface"
							: isCanvasIntegrated
								? "bg-transparent"
								: insetBgClass,
					)}
				>
					{state.pageControls.notice}
				</output>
			)}
			<BrowserFileTransferRow
				transfers={chrome.state?.transfers}
				onReveal={() => void chrome.revealDownloads()}
				tabLabel={(tabId, ownerKind) => {
					const owner =
						state?.tabs.find((tab) => tab.tabId === tabId)?.owner ?? ownerKind;
					return owner === "agent"
						? t("ui.browser.browser_surface.on_the_agent_s_tab")
						: t("ui.browser.browser_surface.on_another_tab");
				}}
			/>
			<BrowserExtensionInstallStrip />
			<BrowserMediaPermissionPrompt
				view={
					!controlsDisabled && state?.presentation?.tabId === activeTab?.tabId
						? state?.mediaPermission
						: null
				}
				onDecide={async (view, decision, trusted) => {
					const receipt = state?.presentation;
					if (!receipt || controlsBlocked() || receipt.tabId !== view.tabId)
						return false;
					return chrome.decideMediaPermission(
						view.tabId,
						view.id,
						decision,
						trusted,
						receipt,
					);
				}}
				onOpenSystemSettings={async (view) => {
					const receipt = state?.presentation;
					if (!receipt || controlsBlocked() || receipt.tabId !== view.tabId)
						return false;
					return chrome.openMediaSystemSettings(view.tabId, view.id, receipt);
				}}
				onReturnFocus={() => {
					// The answer may outlive this host or even a second visit to
					// the same tab. Never redirect its focus to the new presentation.
					const receipt = state?.presentation;
					if (
						!receipt ||
						!surfaceMounted.current ||
						controlsBlocked() ||
						readBrowserProjection().state?.presentation?.generation !==
							receipt.generation
					)
						return;
					void browserBridge()
						?.focusPage(receipt)
						.catch(() => {});
				}}
			/>
			<PasskeyNoticeHost
				notice={chrome.state?.passkeyNotice}
				onOpen={(notice) =>
					void chrome.openPasskeyNotice(notice.tabId, notice.at)
				}
				onDismiss={(notice) =>
					void chrome.dismissPasskeyNotice(notice.tabId, notice.at)
				}
				onContinueInUserTab={(notice) =>
					chrome.continuePasskeyNoticeInUserTab(notice.tabId, notice.at)
				}
				restFocus={() => chordRootRef.current?.focus({ preventScroll: true })}
				onOpenExtensions={
					activeTab?.owner === "user" ? openExtensionsPage : undefined
				}
			/>
			<BrowserPasskeyContinuedStrip
				view={chrome.state?.passkeyContinued}
				onDismiss={(tabId) => void chrome.dismissPasskeyContinued(tabId)}
			/>
			{nativeApprovalsCard?.available && (
				<output
					aria-live="polite"
					className="sr-only"
					data-tour-tag="browser-approvals-announcer"
				>
					{approvalsAnnouncement}
				</output>
			)}
			{!nativeApprovalsCard?.available &&
				(queue.rows.length > 0 || queue.resolved.length > 0) && (
					<div aria-live="polite">
						<BrowserConsentBar
							rows={queue.rows}
							resolved={queue.resolved}
							selectedEntryId={selectedRow?.request.entryId ?? null}
							onSelect={setSelectedEntryId}
							busy={busy}
							onDecide={decide}
							dockOpen={dockOpen}
							onToggleDock={() => setDockOpen((open) => !open)}
							headerLabel={approvalHeaderLabel}
						/>
					</div>
				)}
			{chrome.error && (
				<output
					className="flex items-center gap-2 border-control border-b bg-danger-wash px-3 py-1.5"
					data-browser-transient-strip=""
					data-tour-tag="browser-error"
				>
					<p className="min-w-0 grow text-body-sm text-ink">{chrome.error}</p>
					<Button
						variant="ghost"
						size="icon-sm"
						className="rounded-full"
						aria-label={t("ui.browser.browser_surface.dismiss")}
						onClick={() => chrome.dismissError()}
					>
						<X aria-hidden className="size-3.5" />
					</Button>
				</output>
			)}
		</>
	);

	return (
		<div
			ref={(node) => {
				chordRoot(node);
				chordRootRef.current = node;
			}}
			tabIndex={-1}
			className={cn(
				isRoutePage
					? "panel-flush relative flex min-h-0 flex-1 flex-col outline-none!"
					: cn(
							"relative flex h-full min-h-0 flex-col outline-none!",
							isCanvasIntegrated ? "bg-transparent" : insetBgClass,
						),
			)}
			data-glass-region={glassSurface ? "pane" : undefined}
			data-glass-plane={
				isCanvasIntegrated && glassSurface ? "clear" : undefined
			}
			data-glass-split={isRoutePage ? "" : undefined}
			data-browser-route-shell={isRoutePage ? "" : undefined}
			data-glass-chrome-live={isRoutePage && glassLivePage ? "" : undefined}
			data-tour-tag={surfaceTag}
		>
			{/* On `/browser`, `[data-browser-route-chrome]` owns the entire outer
			    chrome stack on `bg-surface` (continuous shell glass): the 40px pill
			    tab strip, the borderless 40px URL bar, and any transient strips.
			    `<WorkspaceFrame variant="browser">` then wraps only the viewport
			    row (`dockRow`), so the rounded 10px corners clip directly around
			    the webpage with no horizontal hairline or darker bar band. */}
			{chromeMode !== "canvas-integrated" && (
				<div
					className="flex shrink-0 flex-col bg-surface"
					data-glass-region={isRoutePage ? "chrome" : undefined}
					data-browser-route-chrome={isRoutePage ? "" : undefined}
				>
					<div className="relative">
						<BrowserTabStrip
							tabPanelId={tabPanelId}
							tabs={tabs}
							sessions={sessions}
							activeTabId={state?.activeTabId ?? null}
							waiting={queue.waiting}
							onActivate={(tabId, trusted) =>
								void chrome.activateTab(tabId, trusted)
							}
							onClose={closeTab}
							onCloseTabs={(intent) => chrome.closeTabs(intent)}
							onNewTab={() => void chrome.newTab(hostSessionId)}
							onReorder={(ids) => chrome.reorderTabs(ids)}
							onTabAction={(id, action) => {
								void chrome.actOnTab(id, action).then((outcome) => {
									// A failed navigation still retains an active plain-user copy. Reveal
									// an actual destination, never a refusal that created none; do not
									// copy conversation association just to make the failure inspectable.
									if (
										outcome?.tabId != null &&
										action === "duplicate" &&
										tabScope !== "all"
									)
										onShowAllTabs?.();
								});
							}}
							newTabLabel={newTabLabel}
							onHandOver={(tab) => setHandOverTab(tab)}
							onRevokeHandOver={(tabId) => void chrome.revokeHandOver(tabId)}
							onShowTabActionsMenu={chrome.showTabActionsMenu}
						/>
					</div>
					{isRoutePage && insetHeader}
				</div>
			)}

			<BrowserWorkspaceBody
				isRoutePage={isRoutePage}
				dockRowRef={attachDockRow}
				insetGround={insetGround}
				glassSurface={glassSurface}
				header={isRoutePage ? undefined : insetHeader}
			>
				<div
					ref={contentRef}
					data-glass-region={
						isRoutePage || glassSurface ? "pane-leaf" : undefined
					}
					className={cn(
						"relative min-h-0 min-w-0 grow",
						isCanvasIntegrated ? "bg-transparent" : insetBgClass,
						// Match Electron's 4-corner `WebContentsView.setBorderRadius` clip
						// so `<BrowserLiveComposite>` and own-state DOM pages never pop
						// between 10px rounded and 0px square when overlays open/close.
						inWorkspaceFrame && "rounded-(--workspace-frame-radius)",
						// At full width the content is displaced to zero: clip its own
						// states so a centered empty/failure message cannot paint over the
						// panel that displaced it. The panel is in flow, not on top.
						// Otherwise use `overflow-clip` (never `overflow-hidden`, which
						// creates a scroll container) to clip canvas/DOM corners cleanly.
						dockFullWidth
							? "overflow-hidden"
							: inWorkspaceFrame && "overflow-clip",
					)}
					data-tour-tag="browser-content"
					data-titlebar-no-drag=""
					id={isCanvasIntegrated ? undefined : tabPanelId}
					role={isCanvasIntegrated ? undefined : "tabpanel"}
					aria-labelledby={
						isCanvasIntegrated
							? undefined
							: (externalTabLabelledBy ??
								(tabs.some((tab) => tab.tabId === state?.activeTabId)
									? `${tabPanelId}-tab-${state?.activeTabId}`
									: undefined))
					}
					aria-label={
						isCanvasIntegrated
							? undefined
							: externalTabLabelledBy ||
									tabs.some((tab) => tab.tabId === state?.activeTabId)
								? undefined
								: newTabLabel
					}
					data-suppressed-by={suppressedBy}
				>
					{!state && (
						<div className="flex h-full items-center justify-center">
							<Spinner
								size="lg"
								label={t("ui.browser.browser_surface.loading_browser")}
							/>
						</div>
					)}
					{state && tabs.length === 0 && (
						<div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center @max-[330px]/bpane:px-4">
							<div
								className="flex size-12 items-center justify-center rounded-full bg-surface"
								data-browser-emblem-disc=""
							>
								<Globe aria-hidden className="size-5 text-ink-dim" />
							</div>
							{tabScope === "all" ? (
								<p className="text-body-sm text-ink-muted">
									{t("ui.browser.browser_surface.no_tabs_are_open")}
								</p>
							) : (
								<p className="text-body-sm text-ink-muted">
									{t(
										"ui.browser.browser_surface.no_browser_tabs_in_this_conversation_yet",
									)}
								</p>
							)}
							<div className="flex flex-wrap items-center justify-center gap-2">
								{tabScope !== "all" && onShowAllTabs && (
									<Button
										variant="primary"
										size="sm"
										className="rounded-full px-3.5"
										onClick={onShowAllTabs}
										data-tour-tag="browser-scope-show-all"
									>
										{t("ui.browser.browser_surface.show_all_tabs")}
									</Button>
								)}
								<Button
									variant={tabScope === "all" ? "primary" : "tonal"}
									size="sm"
									className="rounded-full px-3.5"
									onClick={() => void chrome.newTab(hostSessionId)}
									data-tour-tag="browser-surface-new-tab"
								>
									{newTabLabel}
								</Button>
							</div>
						</div>
					)}
					{state && tabs.length > 0 && !activeTab && (
						<div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
							<div
								className="flex size-12 items-center justify-center rounded-full bg-surface"
								data-browser-emblem-disc=""
							>
								<Globe aria-hidden className="size-5 text-ink-dim" />
							</div>
							<p className="text-body-sm text-ink-muted">
								{t("ui.browser.browser_surface.no_tab_is_selected_pick_a_tab")}
							</p>
							<Button
								variant="tonal"
								size="sm"
								className="rounded-full px-3.5"
								onClick={() => void chrome.newTab(hostSessionId)}
							>
								{newTabLabel}
							</Button>
						</div>
					)}
					{(showPausedNote || livePicture) &&
						!internalPage &&
						state &&
						activeTab !== null && (
							<>
								{/* The page keeps rendering under the overlay (operator request):
								    main streams the detached view's frames into this canvas.
								    It STAYS mounted after the overlay closes while a picture is
								    drawn, until main's CLEAR (sent from the same layout pass that
								    re-presents the view) wipes it, so the hand-off is picture →
								    native page with no bare frame between (UX U3: the canvas used
								    to go at +217 ms, the page come back at +289 ms). */}
								<BrowserLiveComposite
									suppressing={showPausedNote}
									onViewChange={setCompositeView}
								/>
								{inertCue && (
									<div
										aria-hidden
										className="pointer-events-none absolute inset-0 bg-scrim opacity-50"
										data-tour-tag="browser-live-composite-dim"
									/>
								)}
								{showPausedNote && (
									<output
										className={cn(
											"flex flex-col items-center gap-1 px-6 text-center",
											inertCue
												? // Under a persistent scrimless card (U1) the paused line
													// is the only thing saying why the page ignores input: a
													// caption over the dimmed picture, on the opaque elevated
													// plate so it reads over any page.
													"pointer-events-none absolute inset-x-0 bottom-4"
												: "h-full justify-center",
											// Otherwise still announced (the page is not interactive),
											// but not painted over a live picture or into the short gap
											// between two pictures.
											compositeView !== "none" && !inertCue && "sr-only",
										)}
										data-tour-tag="browser-paused"
										data-live-composite={livePicture ? "true" : undefined}
										data-inert-cue={inertCue ? "true" : undefined}
										data-suppressed-by={suppressedBy}
									>
										<p
											className={cn(
												"max-w-lg truncate text-title text-ink",
												inertCue && "sr-only",
											)}
										>
											{state.title ||
												activeTab?.title ||
												t("ui.browser.browser_surface.this_page")}
										</p>
										<p
											className={cn(
												"text-body-sm text-ink-muted",
												inertCue && "rounded-md bg-elevated px-3 py-1.5",
											)}
										>
											{t(
												"ui.browser.browser_surface.paused_while_a_dialog_menu_or_panel",
											)}
										</p>
									</output>
								)}
							</>
						)}
					{showingNewTab && (
						/*
						 * KEYED BY TAB (F3, round 3). The field's draft is mount-local state, so a
						 * tab switch that kept this component mounted would carry the previous
						 * tab's typed text into the new tab's field — the same cross-tab leak the
						 * hook's note keying closes one layer up, and it has to be closed here too
						 * because this is where the text actually lives. A key change remounts the
						 * component, so each tab gets its own field seeded from its own
						 * `refusedUrl` (which is itself already filtered to the active tab).
						 */
						<BrowserNewTab key={activeTab?.tabId ?? "none"} />
					)}
					{internalPage && activeTab && navFailure === null && (
						/* Keyed by tab, so per-page state (search text, focus) never
						   leaks between two tabs both showing the page. Painted even
						   under an overlay: it is DOM, so a menu or dialog simply
						   layers above it — no paused note is needed. */
						<BrowserExtensionsPage
							key={activeTab.tabId}
							page={internalPage}
							onNavigate={(url) => navigatePage(url, activeTab.tabId)}
						/>
					)}
					{showingFailure && navFailure && (
						<BrowserLoadFailure failure={navFailure} onRetry={reloadPage} />
					)}
				</div>
				{/* The dock is the FALLBACK, not a hidden second surface: when the native
				    card exists this component is not mounted, so no `data-dock-layout`
				    node and no dock title exist for a test or a user to find. */}
				{!nativeApprovalsCard?.available && (
					<BrowserApprovalsDock
						open={dockOpen}
						fullWidth={dockFullWidth}
						focusRequest={dockFocusRequest}
						rows={queue.rows}
						resolved={queue.resolved}
						selectedEntryId={pendingSelected?.entryId ?? null}
						onSelect={setSelectedEntryId}
						busy={busy}
						onDecide={decide}
						approvals={state?.approvals ?? []}
						currentOrigin={currentOrigin}
						onRevoke={(origin) =>
							void runBusy(() => chrome.revokeApproval(origin))
						}
						onRevokeAll={() => void runBusy(() => chrome.revokeAllApprovals())}
						onForgetSite={(origin) =>
							void runBusy(() => chrome.forgetSite(origin))
						}
						onClearData={(what) => void runBusy(() => chrome.clearData(what))}
						onClose={closeDock}
						surfaceTag={dockSurfaceTag}
					/>
				)}
			</BrowserWorkspaceBody>
			<BrowserApprovalsDialog
				open={Boolean(nativeApprovalsCard?.available) && approvalsDialogOpen}
				onClose={() => {
					setApprovalsDialogOpen(false);
				}}
				waitingCount={queue.count}
				returnFocusTo={() =>
					approvalsTriggerRef.current ?? pageMenuTriggerRef.current
				}
				onReviewWaiting={() => {
					// Close first: the dialog hides the page view (and with it the
					// card), and the open below arms the card's explicit-open latch so
					// it shows as soon as the page is presented again.
					setApprovalsDialogOpen(false);
					const cardLocale = currentLocale();
					void window.api?.browser.openApprovalsCard({
						locale: cardLocale,
						dir: resolveLanguage(cardLocale).dir,
						fontScale: cardFontScale,
					});
				}}
				approvals={state?.approvals ?? []}
				currentOrigin={currentOrigin}
				busy={busy}
				onRevoke={(origin) => void runBusy(() => chrome.revokeApproval(origin))}
				onRevokeAll={() => void runBusy(() => chrome.revokeAllApprovals())}
				onForgetSite={(origin) => void runBusy(() => chrome.forgetSite(origin))}
				onClearData={(what) => void runBusy(() => chrome.clearData(what))}
			/>
			<BrowserHandOverDialog
				open={handOverTab !== null}
				tab={handOverTab}
				busy={busy}
				onClose={() => setHandOverTab(null)}
				onConfirm={(tabId, sessionId) => {
					setHandOverTab(null);
					void runBusy(() => chrome.handOver(tabId, sessionId));
				}}
			/>
		</div>
	);
};
