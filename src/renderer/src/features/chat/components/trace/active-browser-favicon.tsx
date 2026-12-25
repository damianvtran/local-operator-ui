/**
 * Leading website favicon for the collapsed active tool-group header
 * (`TurnSummary` + `IntentShimmer`) while the agent is browsing.
 *
 * WHY IT STAYS ANCHORED: a browsing run is rarely one uninterrupted `browser`
 * call. Between two browser steps the group can run a `read`, an `edit`, or a
 * thinking gap; deriving the icon from only the in-flight tool made it collapse
 * and re-enter on every such step, so the header flickered. The anchor comes
 * from the turn model's `recentBrowsing` (a browser call still among the last
 * few tool rows): the last site icon stays put across those interleaved steps
 * and only leaves once browsing is no longer recent or the group settles.
 *
 * DESIGN & PERFORMANCE CONTRACT:
 * - Zero subscription when idle or non-browsing: switches `useSyncExternalStore`
 *   to a no-op subscribe outside active browser calls and their anchored
 *   recent-browsing steps so settled/non-browsing rows pay zero store cost and
 *   never re-render on browser tab updates.
 * - Mounted as a flex sibling BEFORE `<IntentShimmer>` so `.lo-intent-shimmer-wave`'s
 *   `background-clip: text` never clips or tints the full-color favicon.
 * - Smooth enter (180ms `inline-size` + `opacity`), site-to-site crossfade
 *   inside a fixed 16x16 grid cell, 200ms exit collapse/fade, and complete
 *   unmount once settled so settled tool groups carry zero leading icon or DOM
 *   nodes.
 */

import type { BrowserTabView } from "@features/browser/hooks/use-browser-chrome";
import {
	type BrowserProjectionSnapshot,
	readBrowserProjection,
	subscribeBrowserProjection,
} from "@features/browser/model/browser-projection-store";
import { cn } from "@shared/lib/utils";
import { type FC, useEffect, useState, useSyncExternalStore } from "react";
import { isSafeFaviconSrc } from "../../../../../../shared/favicon-url";
import { EXIT_FADE_MS } from "./intent-shimmer";
import { peekSiteFaviconSrc, requestSiteFavicon } from "./site-favicon-cache";
import {
	INITIAL_SITE_ICON_HOLD_STATE,
	type SiteIconHoldState,
	siteIconHoldStateEqual,
	stepSiteIconHold,
} from "./site-favicon-hold";

const CROSSFADE_MS = 180;
const EMPTY_TABS: readonly BrowserTabView[] = [];
const EMPTY_SNAPSHOT: BrowserProjectionSnapshot = {
	state: null,
	readError: null,
};
const NOOP_SUBSCRIBE = (): (() => void) => () => {};
const READ_EMPTY = (): BrowserProjectionSnapshot => EMPTY_SNAPSHOT;

function originOfHttp(raw: string | null | undefined): string | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null;
		}
		return parsed.origin === "null" ? null : parsed.origin;
	} catch {
		return null;
	}
}

export interface ActiveBrowsingFaviconTarget {
	sessionId?: string | null;
	browsingUrl?: string | null;
	browsingTabId?: number | null;
}

/**
 * Pure selector picking the safe favicon URL for the tab an active `browser`
 * tool call is currently driving.
 *
 * Priority:
 * 1. Explicit numeric `browsingTabId`.
 * 2. Explicit `browsingUrl` (`open`/`goto`): session+exact URL -> session+same
 *    origin -> any exact URL -> any same origin.
 * 3. Session's held tab (for URL-less actions like `click`, `type`, `snapshot`,
 *    `read`, `screenshot`): active agent presence -> active tab -> agent/handed-
 *    over tab -> sole session tab.
 * 4. If `sessionId` is absent: unique/active tab with active agent presence.
 */
export function selectActiveBrowsingFavicon(
	tabs: readonly BrowserTabView[],
	opts: ActiveBrowsingFaviconTarget,
): string | null {
	const eligible = tabs.filter(
		(tab) => !tab.failed && isSafeFaviconSrc(tab.favicon),
	);
	if (eligible.length === 0) return null;

	const sessionId =
		typeof opts.sessionId === "string" && opts.sessionId.length > 0
			? opts.sessionId
			: null;

	if (typeof opts.browsingTabId === "number") {
		const match = eligible.find((tab) => tab.tabId === opts.browsingTabId);
		return match?.favicon ?? null;
	}

	const targetUrl =
		typeof opts.browsingUrl === "string" && opts.browsingUrl.trim().length > 0
			? opts.browsingUrl.trim()
			: null;
	if (targetUrl !== null) {
		const targetOrigin = originOfHttp(targetUrl);
		if (sessionId !== null) {
			const sessionExact = eligible.find(
				(tab) => tab.sessionId === sessionId && tab.url === targetUrl,
			);
			if (sessionExact?.favicon) return sessionExact.favicon;
			if (targetOrigin !== null) {
				const sessionOrigin = eligible.find(
					(tab) =>
						tab.sessionId === sessionId &&
						originOfHttp(tab.url) === targetOrigin,
				);
				if (sessionOrigin?.favicon) return sessionOrigin.favicon;
			}
		}
		const anyExact = eligible.find((tab) => tab.url === targetUrl);
		if (anyExact?.favicon) return anyExact.favicon;
		if (targetOrigin !== null) {
			const anyOrigin = eligible.find(
				(tab) => originOfHttp(tab.url) === targetOrigin,
			);
			if (anyOrigin?.favicon) return anyOrigin.favicon;
		}
		return null;
	}

	const isBusyAgentTab = (tab: BrowserTabView): boolean =>
		tab.presence?.control === "agent" && tab.presence.activity !== "idle";

	if (sessionId !== null) {
		const sessionTabs = eligible.filter((tab) => tab.sessionId === sessionId);
		if (sessionTabs.length === 0) return null;
		const busy =
			sessionTabs.find((tab) => isBusyAgentTab(tab) && tab.active) ??
			sessionTabs.find(isBusyAgentTab);
		if (busy?.favicon) return busy.favicon;
		const activeTab = sessionTabs.find((tab) => tab.active);
		if (activeTab?.favicon) return activeTab.favicon;
		const owned = sessionTabs.find(
			(tab) => tab.owner === "agent" || tab.handedOver,
		);
		if (owned?.favicon) return owned.favicon;
		if (sessionTabs.length === 1) return sessionTabs[0].favicon ?? null;
		return null;
	}

	const busyTabs = eligible.filter(isBusyAgentTab);
	if (busyTabs.length === 0) return null;
	const activeBusy = busyTabs.find((tab) => tab.active);
	if (activeBusy?.favicon) return activeBusy.favicon;
	if (busyTabs.length === 1) return busyTabs[0].favicon ?? null;
	return null;
}

export interface ActiveBrowserFaviconProps {
	active: boolean;
	isBrowsing: boolean;
	/**
	 * True while a recent tool in the active group was a browser call even though
	 * the currently running tool is not. Anchors the last site favicon across
	 * interleaved non-browser tool calls and thinking gaps so the header does not
	 * flicker off and back on between browser steps.
	 */
	anchored?: boolean;
	sessionId?: string | null;
	browsingUrl?: string | null;
	browsingTabId?: number | null /**
	 * Candidate target URLs for `web_search` / `web_fetch`. Never passed through
	 * `selectActiveBrowsingFavicon` so a web query never borrows an unrelated
	 * browser tab's favicon.
	 */;
	webTargetUrls?: readonly string[] | null;
	webActivityAtMs?: number | null;
	webActive?: boolean;
	/** Optional clock override for deterministic stories/tests (ms epoch). */
	nowMs?: number;
}

export const ActiveBrowserFavicon: FC<ActiveBrowserFaviconProps> = ({
	active,
	isBrowsing,
	anchored = false,
	sessionId = null,
	browsingUrl = null,
	browsingTabId = null,
	webTargetUrls = null,
	webActivityAtMs = null,
	webActive = false,
	nowMs,
}) => {
	const [currentSrc, setCurrentSrc] = useState<string | null>(null);
	const [outgoingSrc, setOutgoingSrc] = useState<string | null>(null);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);

	// Show while the active group is in a browser call OR still anchored to a
	// recent one. Subscribe ONLY then so settled/non-browsing rows pay zero
	// projection overhead.
	const wantsIcon = active && (isBrowsing || anchored);
	const { state } = useSyncExternalStore(
		wantsIcon ? subscribeBrowserProjection : NOOP_SUBSCRIBE,
		wantsIcon ? readBrowserProjection : READ_EMPTY,
		wantsIcon ? readBrowserProjection : READ_EMPTY,
	);
	const browserResolvedSrc = wantsIcon
		? selectActiveBrowsingFavicon(state?.tabs ?? EMPTY_TABS, {
				sessionId,
				browsingUrl,
				browsingTabId,
			})
		: null;

	// Web query hold/cooldown state machine (pure, timer-driven, local to this
	// leaf component so TurnSummary never re-renders on hold ticks).
	const [holdState, setHoldState] = useState<SiteIconHoldState>(
		INITIAL_SITE_ICON_HOLD_STATE,
	);
	const [, setHoldTick] = useState(0);
	const [webResolution, setWebResolution] = useState<{
		origin: string;
		src: string | null;
	} | null>(null);
	const [failedWebSrc, setFailedWebSrc] = useState<string | null>(null);
	const holdEnabled = active && !wantsIcon;
	const clockNow = nowMs ?? Date.now();
	const holdResult = stepSiteIconHold(holdState, {
		nowMs: clockNow,
		active: holdEnabled,
		targetUrls: holdEnabled ? (webTargetUrls ?? []) : [],
		activityAtMs: holdEnabled ? webActivityAtMs : null,
		webActive: holdEnabled && webActive,
	});
	if (!siteIconHoldStateEqual(holdState, holdResult.state)) {
		setHoldState(holdResult.state);
	}

	const nextTimerAtMs = holdEnabled ? holdResult.nextTimerAtMs : null;
	useEffect(() => {
		if (nextTimerAtMs === null || nowMs !== undefined) return;
		const delay = Math.max(0, nextTimerAtMs - Date.now()) + 20;
		const timer = setTimeout(() => setHoldTick((t) => t + 1), delay);
		return () => clearTimeout(timer);
	}, [nextTimerAtMs, nowMs]);

	const webOrigin = holdEnabled ? holdResult.visibleOrigin : null;
	useEffect(() => {
		if (webOrigin === null) return;
		const cached = peekSiteFaviconSrc(webOrigin);
		if (cached !== null) {
			setWebResolution((prev) =>
				prev?.origin === webOrigin && prev.src === cached
					? prev
					: { origin: webOrigin, src: cached },
			);
		}
		let cancelled = false;
		void requestSiteFavicon(webOrigin).then((src) => {
			if (cancelled) return;
			setWebResolution({ origin: webOrigin, src });
		});
		return () => {
			cancelled = true;
		};
	}, [webOrigin]);

	const webSrc =
		webOrigin !== null
			? ((webResolution?.origin === webOrigin ? webResolution.src : null) ??
				peekSiteFaviconSrc(webOrigin))
			: null;
	const webDesiredSrc =
		webSrc !== null && webSrc !== failedWebSrc ? webSrc : null;
	const resolvedSrc = wantsIcon ? browserResolvedSrc : webDesiredSrc;
	const desiredSrc =
		resolvedSrc !== null && resolvedSrc !== failedSrc ? resolvedSrc : null;

	if (desiredSrc !== null && currentSrc !== desiredSrc) {
		if (currentSrc !== null) {
			setOutgoingSrc(currentSrc);
		}
		setCurrentSrc(desiredSrc);
	}

	// Keep the outgoing image mounted during the 200ms exit collapse/fade, then
	// unmount completely so settled tool bars carry zero leading DOM nodes.
	useEffect(() => {
		if (desiredSrc !== null || currentSrc === null) return;
		const timer = setTimeout(() => {
			setCurrentSrc(null);
			setOutgoingSrc(null);
		}, EXIT_FADE_MS);
		return () => clearTimeout(timer);
	}, [desiredSrc, currentSrc]);

	useEffect(() => {
		if (outgoingSrc === null) return;
		const timer = setTimeout(() => {
			setOutgoingSrc(null);
		}, CROSSFADE_MS);
		return () => clearTimeout(timer);
	}, [outgoingSrc]);

	const shown = desiredSrc !== null;
	if (!active && currentSrc === null) {
		return null;
	}

	return (
		<span
			className="lo-activity-site-icon"
			data-shown={shown ? "true" : undefined}
			aria-hidden="true"
		>
			{currentSrc !== null && (
				<span className="grid size-4 shrink-0 place-items-center">
					{outgoingSrc !== null && (
						<img
							key={`out:${outgoingSrc}`}
							src={outgoingSrc}
							alt=""
							aria-hidden="true"
							draggable={false}
							className="lo-activity-site-icon-out col-start-1 row-start-1 size-4 rounded-xs object-contain"
						/>
					)}
					<img
						key={`in:${currentSrc}`}
						src={currentSrc}
						alt=""
						aria-hidden="true"
						draggable={false}
						data-tour-tag="activity-site-favicon"
						onError={() => {
							setFailedSrc(currentSrc);
							setFailedWebSrc(currentSrc);
						}}
						className={cn(
							"col-start-1 row-start-1 size-4 rounded-xs object-contain",
							outgoingSrc !== null && "lo-activity-site-icon-in",
						)}
					/>
				</span>
			)}
		</span>
	);
};
