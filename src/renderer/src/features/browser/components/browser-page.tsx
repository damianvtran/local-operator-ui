import { readBrowserRouteHandoff } from "@features/chat/ask-browser-handoff";
import { type FC, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useInRouterContext, useLocation } from "react-router-dom";
import { BrowserSurface, type BrowserSurfaceHandoff } from "./browser-surface";

/**
 * The browser route: the whole application surface, deep-linkable and reachable
 * from the rail, from a consent banner click on any route, and as the surface that
 * can give a page a full window.
 * Design: docs/design/ui-browser-tab.md 11.9 (a route now, a panel later);
 * docs/design/browser-approval-ux.md 7.1 (one implementation, two hosts), 7.5 (the
 * route stays).
 *
 * Both the conversation pane and this route use `browser-surface.tsx`.
 * The route spans the whole application: every tab and every request (spec
 * 7.2), with its own evidence tags so a run can say which host it drove.
 * `hostSessionId` is `null` for the same reason and it is NOT the same as
 * `tabScope`: the scope is the lens over the pool, and this is the origin. The route
 * is nobody's conversation, so a tab opened from it belongs to none — which is what
 * keeps `New tab` here honest while the pane's own reads `New tab in this
 * conversation` (design R1).
 * The route stays because it is what the rail points at and the only host that can
 * give the page a full window (§7.5); the pane is an additional entry point, never
 * a replacement.
 *
 * Standalone hosts (including the route audit) have no visit that could own
 * a reservation. Only a router-backed page may consult the handoff registry.
 */
export const BrowserPage: FC = () =>
	useInRouterContext() ? <RoutedBrowserPage /> : <BrowserPageSurface />;

const RoutedBrowserPage: FC = () => {
	const location = useLocation();
	const attempt = readBrowserRouteHandoff(location.state);
	const [, setSettled] = useState(0);
	const mounted = useRef<typeof attempt>(undefined);
	useLayoutEffect(() => {
		mounted.current = attempt;
		return () => {
			mounted.current = undefined;
			// StrictMode replays effects on the same mount. A genuinely replaced
			// router visit, including Back, retracts its own reservation only.
			queueMicrotask(() => {
				if (mounted.current !== attempt) attempt?.settle(false);
			});
		};
	}, [attempt]);
	const handoff = useMemo<BrowserSurfaceHandoff | undefined>(() => {
		if (!attempt) return;
		const { sessionId, tabId, guard } = attempt;
		return {
			sessionId,
			tabId,
			reservation: guard.reservation,
			proof: guard.proof,
			signal: guard.controller.signal,
			cancel: guard.cancel,
			isCurrent: () =>
				mounted.current === attempt &&
				readBrowserRouteHandoff(location.state) === attempt &&
				guard.isEligible(),
			settle: (presented) => {
				const accepted = attempt.settle(presented);
				if (mounted.current === attempt) setSettled((revision) => revision + 1);
				return accepted;
			},
		};
	}, [attempt, location.state]);
	useLayoutEffect(() => {
		if (!attempt) return;
		const redraw = () => setSettled((revision) => revision + 1);
		attempt.guard.controller.signal.addEventListener("abort", redraw);
		return () =>
			attempt.guard.controller.signal.removeEventListener("abort", redraw);
	}, [attempt]);
	return <BrowserPageSurface handoff={handoff} />;
};

const BrowserPageSurface: FC<{ handoff?: BrowserSurfaceHandoff }> = ({
	handoff,
}) => {
	return (
		<BrowserSurface
			tabScope="all"
			requestScope="all"
			hostSessionId={null}
			isRoutePage
			handoff={handoff}
			surfaceTag="browser-route"
			dockSurfaceTag="browser-approvals-dock"
		/>
	);
};
