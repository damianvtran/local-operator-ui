import { useBrowserProjectionStore } from "@features/browser/model/browser-projection-store";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Button } from "@shared/components/ui/button";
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

export function AskBrowserHandoffButton({
	ask,
	action,
	disabled,
	className,
	isolateRowActivation,
	inBar,
}: {
	ask: PendingAsk;
	inBar?: boolean;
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
				inBar,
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
	inBar,
}: {
	ask: PendingAsk;
	inBar?: boolean;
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
	const now = useAskClock(local && ask.expires_at !== undefined);
	const target = askBrowserHandoffOf(ask, sessionId, now);
	if (
		!target ||
		!local ||
		readError !== null ||
		!browserHandoffAvailable() ||
		state?.handoffSelection === undefined ||
		state.handoffLayoutFence === undefined ||
		!browserTabForHandoff(state, sessionId, target)
	)
		return null;

	// Keep the cue behind the exact same eligibility checks as the action. The
	// parsed origin preserves non-default ports without exposing page text,
	// credentials, paths or the proof. Match the number on both tab strips.
	const host = new URL(target.origin).host;
	const inCanvas = action.presentation !== "route";
	const Icon = inCanvas ? PanelRightOpen : AppWindow;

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
		<Button
			type="button"
			variant={inBar ? "ghost" : "outline"}
			size="sm"
			className={cn(
				"my-1 h-auto min-h-8 max-w-full whitespace-normal py-1 text-start",
				inBar &&
					"w-full min-w-0 flex-wrap justify-start gap-x-2 gap-y-1 rounded-md border border-hairline bg-sunken px-2 py-1.5",
				className,
			)}
			disabled={isDisabled}
			data-lo-ask-browser-handoff=""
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
			<Icon
				aria-hidden="true"
				className={inCanvas ? "rtl:-scale-x-100" : undefined}
			/>
			<span
				className={cn(
					"min-w-0 [overflow-wrap:anywhere]",
					inBar &&
						"flex flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-1",
				)}
			>
				<span
					className={cn(
						"block",
						inBar && "order-last ms-auto",
						inBar && !isDisabled && "text-accent",
					)}
				>
					{t("ui.chat.canonical.link_actions.open_in_browser")}
				</span>{" "}
				<span
					className={cn(
						"block min-w-0 font-normal",
						!isDisabled && "text-ink-muted",
						USER_CONTENT_CLASS,
					)}
				>
					{inCanvas && (
						<>
							{t("ui.canvas.shell.canvas")} <span aria-hidden="true">
								·
							</span>{" "}
						</>
					)}
					<bdi
						dir="ltr"
						className={inBar ? "font-mono text-mono-sm" : undefined}
					>
						{host}
					</bdi>{" "}
					<bdi dir="ltr" className="whitespace-nowrap font-mono text-mono-sm">
						#{target.tabId}
					</bdi>
				</span>
			</span>
		</Button>
	);
}
