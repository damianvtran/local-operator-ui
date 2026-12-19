/**
 * Leading website favicon for the collapsed active tool-group header
 * (`TurnSummary` + `IntentShimmer`) while the agent is actively browsing.
 *
 * DESIGN & PERFORMANCE CONTRACT:
 * - Zero subscription when idle or non-browsing: switches `useSyncExternalStore`
 *   to a no-op subscribe outside active browser calls (and their 400ms
 *   inter-tool thinking-gap hold) so settled/non-browsing rows pay zero store
 *   cost and never re-render on browser tab updates.
 * - Mounted as a flex sibling BEFORE `<IntentShimmer>` so `.lo-intent-shimmer-wave`'s
 *   `background-clip: text` never clips or tints the full-color favicon.
 * - Smooth enter (180ms `inline-size` + `opacity`), site-to-site crossfade
 *   inside a fixed 16x16 grid cell, 400ms thinking-gap hold matching
 *   `IntentShimmer`, 200ms exit collapse/fade, and complete unmount once
 *   settled so settled tool groups carry zero leading icon or DOM nodes.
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
import { EXIT_FADE_MS, THINKING_GAP_GRACE_MS } from "./intent-shimmer";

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
	thinkingGap: boolean;
	sessionId?: string | null;
	browsingUrl?: string | null;
	browsingTabId?: number | null;
}

export const ActiveBrowserFavicon: FC<ActiveBrowserFaviconProps> = ({
	active,
	isBrowsing,
	thinkingGap,
	sessionId = null,
	browsingUrl = null,
	browsingTabId = null,
}) => {
	const [heldSrc, setHeldSrc] = useState<string | null>(null);
	const [thinkingExpired, setThinkingExpired] = useState(false);
	const [currentSrc, setCurrentSrc] = useState<string | null>(null);
	const [outgoingSrc, setOutgoingSrc] = useState<string | null>(null);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);

	// Subscribe ONLY while actively browsing or holding across an inter-tool
	// thinking gap so settled/non-browsing rows pay zero projection overhead.
	const shouldSubscribe =
		active &&
		(isBrowsing || (thinkingGap && heldSrc !== null && !thinkingExpired));
	const { state } = useSyncExternalStore(
		shouldSubscribe ? subscribeBrowserProjection : NOOP_SUBSCRIBE,
		shouldSubscribe ? readBrowserProjection : READ_EMPTY,
		shouldSubscribe ? readBrowserProjection : READ_EMPTY,
	);

	const resolvedLiveSrc =
		active && isBrowsing
			? selectActiveBrowsingFavicon(state?.tabs ?? EMPTY_TABS, {
					sessionId,
					browsingUrl,
					browsingTabId,
				})
			: null;
	const validLiveSrc =
		resolvedLiveSrc !== null && resolvedLiveSrc !== failedSrc
			? resolvedLiveSrc
			: null;

	// Synchronize render-time state transitions without a 1-frame stale flash:
	// - Entering a non-browsing tool or settling immediately clears the hold.
	// - Returning to a browser call clears any expired thinking-gap latch.
	if (!active || (!isBrowsing && !thinkingGap)) {
		if (heldSrc !== null) setHeldSrc(null);
		if (thinkingExpired) setThinkingExpired(false);
	} else if (isBrowsing) {
		if (thinkingExpired) setThinkingExpired(false);
		if (validLiveSrc !== null) {
			if (heldSrc !== validLiveSrc) setHeldSrc(validLiveSrc);
		} else if (browsingUrl && heldSrc !== null) {
			setHeldSrc(null);
		}
	}

	const desiredSrc =
		active && isBrowsing
			? validLiveSrc
			: active && thinkingGap && !thinkingExpired && heldSrc !== failedSrc
				? heldSrc
				: null;

	if (desiredSrc !== null && currentSrc !== desiredSrc) {
		if (currentSrc !== null) {
			setOutgoingSrc(currentSrc);
		}
		setCurrentSrc(desiredSrc);
	}

	// Hold the last site favicon for 400ms across brief inter-tool thinking gaps
	// (matching `IntentShimmer`'s `THINKING_GAP_GRACE_MS`) so consecutive browser
	// tool calls stay visually steady without stutter.
	useEffect(() => {
		if (
			!active ||
			isBrowsing ||
			!thinkingGap ||
			heldSrc === null ||
			thinkingExpired
		) {
			return;
		}
		const timer = setTimeout(() => {
			setThinkingExpired(true);
			setHeldSrc(null);
		}, THINKING_GAP_GRACE_MS);
		return () => clearTimeout(timer);
	}, [active, isBrowsing, thinkingGap, heldSrc, thinkingExpired]);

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
							if (heldSrc === currentSrc) setHeldSrc(null);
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
