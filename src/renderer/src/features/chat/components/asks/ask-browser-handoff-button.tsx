import { TabMark } from "@features/browser/components/browser-tab-strip";
import { useBrowserProjectionStore } from "@features/browser/model/browser-projection-store";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { showErrorToast } from "@shared/utils/toast-manager";
import { AppWindow, PanelRightOpen } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";
import type { PendingAsk } from "../../../../../../shared/desktop-session-contract";
import {
	type AskBrowserHandoffAction,
	askBrowserHandoffOf,
	browserHandoffAvailable,
	browserTabForHandoff,
} from "../../ask-browser-handoff";
import { readAskAgentPlacement } from "../../ask-command-actions";
import { useAskClock } from "../../use-ask-clock";

export type AskBrowserHandoffDensity = "card" | "row";

export function AskBrowserHandoffButton({
	ask,
	action,
	disabled,
	className,
	isolateRowActivation,
	density = "card",
}: {
	ask: PendingAsk;
	density?: AskBrowserHandoffDensity;
	action?: AskBrowserHandoffAction;
	disabled?: boolean;
	className?: string;
	isolateRowActivation?: boolean;
}) {
	const sessionId = action?.sessionIdOf(ask);
	if (!action || !sessionId || !askBrowserHandoffOf(ask, sessionId))
		return null;
	return (
		<LiveHandoffButton
			{...{
				ask,
				action,
				disabled,
				className,
				sessionId,
				isolateRowActivation,
				density,
			}}
		/>
	);
}

function LiveHandoffButton({
	ask,
	action,
	disabled,
	className,
	sessionId,
	isolateRowActivation,
	density,
}: {
	ask: PendingAsk;
	density: AskBrowserHandoffDensity;
	action: AskBrowserHandoffAction;
	disabled?: boolean;
	className?: string;
	sessionId: string;
	isolateRowActivation?: boolean;
}) {
	const { state, readError } = useBrowserProjectionStore();
	const readLocal = () => readAskAgentPlacement(sessionId).kind === "here";
	const local = useSyncExternalStore(
		useCanonicalSessionsStore.subscribe,
		readLocal,
		() => false,
	);
	const pending = useRef(false);
	const [opening, setOpening] = useState(false);
	const [failedFavicon, setFailedFavicon] = useState<string | null>(null);
	const now = useAskClock(local && ask.expires_at !== undefined);
	const target = askBrowserHandoffOf(ask, sessionId, now);
	const tab =
		target &&
		local &&
		readError === null &&
		browserHandoffAvailable() &&
		state?.handoffSelection !== undefined &&
		state.handoffLayoutFence !== undefined
			? browserTabForHandoff(state, sessionId, target)
			: undefined;
	if (!target || !tab) return null;

	// Keep the cue behind the exact same eligibility checks as the action. The
	// parsed origin preserves non-default ports without exposing credentials,
	// paths, full URLs, or the handoff proof. The tab title and main-sanitized
	// PNG favicon match the tab-strip identity alongside the `#N` tab index.
	const host = new URL(target.origin).host;
	const rawTitle = (tab.title ?? "").trim();
	const newTabTitle = t("ui.browser.browser_tab_strip.new_tab");
	const hasDistinctTitle =
		rawTitle.length > 0 &&
		rawTitle !== host &&
		rawTitle !== tab.url &&
		rawTitle !== newTabTitle;
	const showHost = hasDistinctTitle;

	const favicon =
		typeof tab.favicon === "string" &&
		tab.favicon.startsWith("data:image/png;base64,")
			? tab.favicon
			: null;
	const showFavicon =
		favicon !== null &&
		failedFavicon !== favicon &&
		!tab.failed &&
		!(tab.loading && !tab.failed);

	const inCanvas = action.presentation !== "route";
	const Cue = inCanvas ? PanelRightOpen : AppWindow;

	const handleOpen = async () => {
		if (disabled || pending.current) return;
		pending.current = true;
		setOpening(true);
		try {
			if (await action.open(ask)) return;
		} catch {
			// Native method unavailable, or this context closed during the press.
		} finally {
			pending.current = false;
			setOpening(false);
		}
		showErrorToast(t("ui.browser.errors.browser_unavailable"));
	};
	const isDisabled = disabled || opening;

	return (
		<button
			type="button"
			data-lo-ask-browser-handoff=""
			data-density={density}
			disabled={isDisabled}
			aria-busy={opening || undefined}
			className={cn(
				"group flex min-w-0 max-w-full items-center gap-2 bg-sunken text-start transition-colors duration-fast ease-out-quart focus-visible:-outline-offset-2!",
				isDisabled ? "cursor-default" : "cursor-pointer",
				density === "card"
					? "@container/handoff my-1 w-full rounded-md px-2.5 py-1.5"
					: "h-7 rounded-full ps-1.5 pe-2.5",
				className,
			)}
			onClick={(event) => {
				if (isolateRowActivation) event.stopPropagation();
				void handleOpen();
			}}
			onKeyDown={
				isolateRowActivation
					? (event) => {
							// Let the native button generate its click; the grid must not
							// treat the same Enter or Space as opening/selecting the row.
							if (event.key === "Enter" || event.key === " ")
								event.stopPropagation();
						}
					: undefined
			}
		>
			<span className="order-last ms-auto flex shrink-0 items-center gap-1 text-meta text-ink-muted transition-colors duration-fast ease-out-quart group-hover:text-ink group-disabled:text-ink-disabled">
				<span
					className={
						density === "row"
							? "sr-only"
							: "sr-only @[18rem]/handoff:not-sr-only"
					}
				>
					{t("ui.chat.canonical.link_actions.open_in_browser")}
				</span>
				<Cue
					aria-hidden="true"
					className={cn("size-3.5 shrink-0", inCanvas && "rtl:-scale-x-100")}
				/>
			</span>{" "}
			{showFavicon ? (
				<span
					className="inline-flex size-5 shrink-0 items-center justify-center"
					aria-hidden="true"
				>
					<img
						src={favicon}
						alt=""
						data-lo-ask-browser-favicon=""
						draggable={false}
						className="size-4 rounded-xs object-contain"
						onError={() => setFailedFavicon(favicon)}
					/>
				</span>
			) : (
				<TabMark tab={tab} showOwnership={false} />
			)}
			<span
				className={cn(
					"min-w-0 flex-1",
					density === "card" ? "flex flex-col" : "flex items-baseline gap-1.5",
				)}
			>
				<span
					dir={hasDistinctTitle ? "auto" : undefined}
					className={cn(
						"min-w-0 truncate font-medium text-body-sm text-ink group-disabled:text-ink-disabled",
						USER_CONTENT_CLASS,
					)}
				>
					{hasDistinctTitle ? rawTitle : <bdi dir="ltr">{host}</bdi>}
				</span>{" "}
				<span
					className={cn(
						"flex min-w-0 items-baseline gap-1 text-meta-sm text-ink-dim transition-colors duration-fast ease-out-quart group-hover:text-ink-muted group-disabled:text-ink-disabled",
						density === "card" ? "shrink-0" : "shrink",
					)}
				>
					{showHost ? (
						<>
							<bdi
								dir="ltr"
								className={cn("min-w-0 truncate", USER_CONTENT_CLASS)}
							>
								{host}
							</bdi>{" "}
							<span aria-hidden="true">·</span>{" "}
						</>
					) : null}
					<bdi dir="ltr" className="shrink-0 font-mono">
						#{target.tabId}
					</bdi>
				</span>
			</span>
		</button>
	);
}
