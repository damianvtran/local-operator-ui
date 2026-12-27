/**
 * A semantic message that leaves the flow: fixed to the bottom-inline-end corner,
 * optionally dismissing itself after a delay.
 *
 * It replaces MUI's `Snackbar` and renders directly in the caller's tree rather
 * than through a portal, so it sits beside the update panels and story harnesses
 * that raise it with no container to mount first. Its surface is the app's
 * borderless floating receipt: `elevated` ground, the one `shadow-overlay` and
 * the shared Sonner-toast sheen (`[data-lo-toast-receipt]` in `styles/index.css`),
 * never an in-flow `<Alert>` callout wash or border. The variant's icon mark
 * carries semantic identity.
 *
 * Two deliberate differences from `Snackbar`. There is no entrance animation,
 * for the reason written out at the top of `ui/tooltip.tsx`: a play-pending
 * `from: opacity 0` keyframe can strand the element invisible, and a message
 * you cannot see is worse than one that simply appears. And it does not close
 * on click-away, because the thing most worth clicking while it is up is
 * usually the panel behind it.
 *
 * This is not the top-of-window connectivity banner; that one is full-bleed,
 * square-cornered and persists on its own condition rather than a timer.
 */

import { Button } from "@shared/components/ui";
import { type AlertProps, alertIcons } from "@shared/components/ui/alert";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { X } from "lucide-react";
import {
	type FC,
	type ReactNode,
	isValidElement,
	useEffect,
	useRef,
} from "react";
import { t } from "../../../../../i18n/messages";

/**
 * One auto-dismiss lifetime for every success toast.
 *
 * Success affirmations ("updated to vX", "ready to install", "up to date") are
 * short reading units, not actions: 5 s gives a reader a full look without
 * lingering like the old 6 s / 8 s arms did. Failure (`danger`) alerts are
 * deliberately excluded and keep no default timer.
 */
export const SUCCESS_TOAST_DURATION_MS = 5000;

/* Semantic identity lives on the icon mark alone. Every pair on this receipt is
 * already held by the theme contract on `elevated`: body `ink` by `INKS` x
 * `GROUNDS6` (7:1 floor), the marks by `GRAPHICS` on `elevated` (3:1 non-text
 * floor), ghost close rest `inkMuted` on `elevated` and hover `ink` on
 * `accentWash` by `INKS`, and `primary` retry by `CONTROLS` `primary button`. */
const MARK_TONE_CLASS: Record<NonNullable<AlertProps["variant"]>, string> = {
	neutral: "[&_[data-alert-mark]]:text-ink",
	success: "[&_[data-alert-mark]]:text-success",
	warning: "[&_[data-alert-mark]]:text-warning",
	danger: "[&_[data-alert-mark]]:text-danger",
	info: "[&_[data-alert-mark]]:text-info",
};

/**
 * The visible words of a message as a value-compared string.
 *
 * Comparing strings (not `children` ReactNode identities) means a parent
 * re-render that recreates inline `<p>` wrappers does NOT reset the countdown,
 * while a genuinely replaced message does.
 */
const messageText = (node: ReactNode): string => {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(messageText).join("");
	if (isValidElement<{ children?: ReactNode }>(node)) {
		return messageText(node.props.children);
	}
	return "";
};

export type FloatingAlertProps = {
	open: boolean;
	/** Fired by the dismiss button and by `autoHideDuration` elapsing. */
	onClose: () => void;
	/**
	 * Milliseconds before it dismisses itself. Defaults to
	 * `SUCCESS_TOAST_DURATION_MS` for `variant="success"`; omit for other
	 * variants to leave it up until dismissed (`danger` failures stay up).
	 *
	 * The countdown starts when `open` becomes true and fires the LATEST `onClose`
	 * once after this delay. It restarts only when `open`, the resolved duration,
	 * or the rendered message text changes (a new notice gets a full reading
	 * window) - never on re-renders that only pass a fresh `onClose` reference.
	 */
	autoHideDuration?: number;
	variant?: AlertProps["variant"];
	/**
	 * How assistive tech is told. `Snackbar` was a live region, so dropping it
	 * silently would make every one of these messages invisible to a screen
	 * reader. Defaults to `alert` — interrupting — for `danger` and `warning`,
	 * and to the polite `status` for everything else.
	 */
	role?: "alert" | "status";
	/** Buttons rendered below the message, inline-end aligned. */
	action?: ReactNode;
	children: ReactNode;
};

export const FloatingAlert: FC<FloatingAlertProps> = ({
	open,
	onClose,
	autoHideDuration,
	variant = "info",
	role,
	action,
	children,
}) => {
	useI18nLocale();
	const duration =
		autoHideDuration ??
		(variant === "success" ? SUCCESS_TOAST_DURATION_MS : undefined);
	const contentKey = messageText(children);

	// Latest callback through a ref so `onClose` identity churn cannot clear and
	// restart an in-flight timer. Updated after commit to stay render-pure.
	const onCloseRef = useRef(onClose);
	useEffect(() => {
		onCloseRef.current = onClose;
	}, [onClose]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `contentKey` (the message's text) is a trigger, not a value the body reads - a replaced notice must restart its full reading window without restarting on JSX element identity churn.
	useEffect(() => {
		if (!open || duration === undefined) return;
		const timer = window.setTimeout(() => onCloseRef.current(), duration);
		// Cleared on unmount as well as on close, so a caller that unmounts mid
		// countdown cannot have `onClose` fire into a tree that is gone.
		return () => window.clearTimeout(timer);
	}, [open, duration, contentKey]);

	if (!open) return null;

	const liveRole =
		role ??
		(variant === "danger" || variant === "warning" ? "alert" : "status");
	const MarkIcon = alertIcons[variant ?? "info"];

	return (
		<div className="fixed end-4 bottom-4 z-50 w-100 max-w-[calc(100vw-2rem)]">
			<div
				role={liveRole}
				data-lo-floating=""
				data-lo-toast-receipt=""
				className={cn(
					"relative pe-10 flex w-full gap-3 rounded-md p-3 text-body-sm text-ink shadow-overlay",
					MARK_TONE_CLASS[variant ?? "info"],
				)}
			>
				{MarkIcon ? (
					<span
						data-alert-mark=""
						className="mt-px flex shrink-0 [&_svg]:size-4"
					>
						<MarkIcon className="size-4" aria-hidden={true} />
					</span>
				) : null}
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					{children}
					{action ? (
						<div className="flex justify-end gap-2 pt-1">{action}</div>
					) : null}
				</div>
			</div>
			<Button
				variant="ghost"
				size="icon-sm"
				onClick={onClose}
				aria-label={t("ui.common.connection.floating_alert.dismiss")}
				className="absolute top-1.5 end-1.5"
			>
				<X />
			</Button>
		</div>
	);
};

FloatingAlert.displayName = "FloatingAlert";
