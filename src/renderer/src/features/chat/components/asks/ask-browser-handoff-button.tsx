import { TabMark } from "@features/browser/components/browser-tab-strip";
import { SiteFavicon } from "@features/browser/components/site-favicon";
import { useBrowserProjectionStore } from "@features/browser/model/browser-projection-store";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { showErrorToast } from "@shared/utils/toast-manager";
import { AppWindow, PanelRightOpen, SquareTerminal } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";
import type { PendingAsk } from "../../../../../../shared/desktop-session-contract";
import { isSafeFaviconSrc } from "../../../../../../shared/favicon-url";
import {
	type AskBrowserHandoffAction,
	askBrowserHandoffOf,
	askConsoleHandoffOf,
	browserHandoffAvailable,
	browserTabForHandoff,
} from "../../ask-browser-handoff";
import { readAskAgentPlacement } from "../../ask-command-actions";
import { useAskClock } from "../../use-ask-clock";

export type AskBrowserHandoffDensity = "card" | "row";

const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//i;
const TRAILING_SLASH_RE = /\/$/;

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
	if (
		action &&
		sessionId &&
		density === "card" &&
		askConsoleHandoffOf(ask, sessionId)
	)
		return (
			<ConsoleCue
				key={ask.ask_id}
				ask={ask}
				sessionId={sessionId}
				action={action}
				disabled={disabled}
			/>
		);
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

function ConsoleCue({
	ask,
	sessionId,
	action,
	disabled,
}: {
	ask: PendingAsk;
	sessionId: string;
	action: AskBrowserHandoffAction;
	disabled?: boolean;
}) {
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const now = useAskClock(ask.expires_at !== undefined);
	const local = useSyncExternalStore(
		useCanonicalSessionsStore.subscribe,
		() => readAskAgentPlacement(sessionId).kind === "here",
		() => false,
	);
	if (!askConsoleHandoffOf(ask, sessionId, now)) return null;
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-1 text-meta">
			{local && action.presentation !== "route" && (
				<button
					type="button"
					data-lo-ask-console-handoff=""
					className="inline-flex min-h-7 items-center gap-1.5 rounded-md px-1.5 font-medium text-accent hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-accent disabled:text-ink-disabled"
					disabled={busy || disabled}
					onClick={async () => {
						setBusy(true);
						try {
							setFailed(!(await action.open(ask)));
						} finally {
							setBusy(false);
						}
					}}
				>
					<SquareTerminal aria-hidden="true" className="size-4 shrink-0" />
					{t("ui.chat.ask_bar.console_open")}
				</button>
			)}
			<output className="min-w-0 flex-[1_1_14rem] text-ink-muted">
				{failed
					? t("ui.chat.ask_bar.console_unavailable")
					: t("ui.chat.ask_bar.console_hint")}
			</output>
		</div>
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
	// paths, full URLs, or the handoff proof. Chromium falls back to a
	// scheme-stripped URL (`host/path?query`) when a document has no `<title>`,
	// so reject scheme-prefixed, URL-equivalent, and host-path/query/hash titles
	// too. The tab title and main-sanitized PNG favicon match the tab-strip
	// identity alongside the `#N` tab index.
	const host = new URL(target.origin).host;
	const rawTitle = (tab.title ?? "").trim();
	const newTabTitle = t("ui.browser.browser_tab_strip.new_tab");
	const normalizedTabUrl = (tab.url ?? "")
		.replace(HTTP_SCHEME_PREFIX_RE, "")
		.replace(TRAILING_SLASH_RE, "");
	const hasDistinctTitle =
		rawTitle.length > 0 &&
		rawTitle !== host &&
		rawTitle !== tab.url &&
		rawTitle !== newTabTitle &&
		!HTTP_SCHEME_PREFIX_RE.test(rawTitle) &&
		!(
			normalizedTabUrl.length > 0 &&
			rawTitle.replace(TRAILING_SLASH_RE, "") === normalizedTabUrl
		) &&
		!rawTitle.startsWith(`${host}/`) &&
		!rawTitle.startsWith(`${host}?`) &&
		!rawTitle.startsWith(`${host}#`);
	const showHost = hasDistinctTitle;

	const favicon = isSafeFaviconSrc(tab.favicon) ? tab.favicon : null;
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
				"group relative flex min-w-0 max-w-full items-center gap-2 bg-sunken text-start transition-colors duration-fast ease-out-quart focus-visible:-outline-offset-2!",
				isDisabled ? "cursor-default" : "cursor-pointer",
				// Card hosts (AskBar and AskPanel's sticky action band) own outer vertical
				// spacing; keep the button marginless and tighten padding on short windows
				// (<= 760px) to stay within the compact AskBar vertical budget.
				density === "card"
					? "@container/handoff w-full rounded-md px-2.5 py-1.5 [@media(max-height:760px)]:py-1"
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
							: "sr-only @[22rem]/handoff:not-sr-only"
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
					<SiteFavicon
						src={favicon}
						dataAskFavicon
						onError={() => setFailedFavicon(favicon)}
					/>
				</span>
			) : (
				<TabMark tab={tab} showOwnership={false} showFavicon={false} />
			)}
			{density === "card" ? (
				<span className="flex min-w-0 flex-1 flex-col">
					<span
						dir={hasDistinctTitle ? "auto" : undefined}
						className={cn(
							"min-w-0 truncate font-medium text-body-sm text-ink group-disabled:text-ink-disabled",
							USER_CONTENT_CLASS,
						)}
					>
						{hasDistinctTitle ? rawTitle : <bdi dir="ltr">{host}</bdi>}
					</span>{" "}
					<span className="flex min-w-0 shrink-0 items-baseline gap-1 text-meta-sm text-ink-dim transition-colors duration-fast ease-out-quart group-hover:text-ink-muted group-disabled:text-ink-disabled">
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
			) : (
				<span className="flex min-w-0 flex-1 items-baseline gap-1.5">
					<span
						dir={hasDistinctTitle ? "auto" : undefined}
						className={cn(
							"min-w-0 shrink truncate font-medium text-body-sm text-ink group-disabled:text-ink-disabled",
							USER_CONTENT_CLASS,
						)}
					>
						{hasDistinctTitle ? rawTitle : <bdi dir="ltr">{host}</bdi>}
					</span>{" "}
					{showHost ? (
						<>
							<span
								className={cn(
									"sr-only text-meta-sm text-ink-dim transition-colors duration-fast ease-out-quart group-hover:text-ink-muted group-disabled:text-ink-disabled @[26rem]/handoff-row:not-sr-only @[26rem]/handoff-row:inline-block @[26rem]/handoff-row:min-w-0 @[26rem]/handoff-row:max-w-[11rem] @[26rem]/handoff-row:shrink-[4] @[26rem]/handoff-row:truncate",
									USER_CONTENT_CLASS,
								)}
							>
								<bdi dir="ltr">{host}</bdi>
							</span>{" "}
							<span
								aria-hidden="true"
								className="hidden shrink-0 text-meta-sm text-ink-dim transition-colors duration-fast ease-out-quart group-hover:text-ink-muted group-disabled:text-ink-disabled @[26rem]/handoff-row:inline"
							>
								·
							</span>{" "}
						</>
					) : null}
					<bdi
						dir="ltr"
						className="shrink-0 font-mono text-meta-sm text-ink-dim transition-colors duration-fast ease-out-quart group-hover:text-ink-muted group-disabled:text-ink-disabled"
					>
						#{target.tabId}
					</bdi>
				</span>
			)}
		</button>
	);
}
