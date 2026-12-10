import {
	browserBridge,
	useBrowserProjectionStore,
} from "@features/browser/model/browser-projection-store";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { showErrorToast } from "@shared/utils/toast-manager";
import { Globe } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";
import type { PendingAsk } from "../../../../../../shared/desktop-session-contract";
import {
	type AskBrowserHandoffAction,
	askBrowserHandoffOf,
	browserTabForHandoff,
} from "../../ask-browser-handoff";
import { readAskAgentPlacement } from "../../ask-command-actions";
import { useAskClock } from "../../use-ask-clock";

export function AskBrowserHandoffButton({
	ask,
	action,
	disabled,
	className,
}: {
	ask: PendingAsk;
	action?: AskBrowserHandoffAction;
	disabled?: boolean;
	className?: string;
}) {
	const sessionId = action?.sessionIdOf(ask);
	if (!action || !sessionId || !askBrowserHandoffOf(ask, sessionId))
		return null;
	return (
		<LiveHandoffButton {...{ ask, action, disabled, className, sessionId }} />
	);
}

function LiveHandoffButton({
	ask,
	action,
	disabled,
	className,
	sessionId,
}: {
	ask: PendingAsk;
	action: AskBrowserHandoffAction;
	disabled?: boolean;
	className?: string;
	sessionId: string;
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
		!browserBridge()?.activateHandoff ||
		!browserTabForHandoff(state, sessionId, target)
	)
		return null;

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
	return (
		<Button
			type="button"
			variant="outline"
			size="sm"
			className={cn(
				"my-1 h-auto min-h-8 max-w-full whitespace-normal",
				className,
			)}
			disabled={disabled || opening}
			data-lo-ask-browser-handoff=""
			onClick={() => void handleOpen()}
		>
			<Globe aria-hidden="true" className="shrink-0" />
			{t("ui.chat.header_menu.open_browser")}
		</Button>
	);
}
