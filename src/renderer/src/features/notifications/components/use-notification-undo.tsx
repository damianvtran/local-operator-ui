import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { dismissToast, showInfoToast } from "@shared/utils/toast-manager";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { UNDO_WINDOW_MS, receiptDuration } from "../notifications-model";

type Offer = {
	message: string;
	at: number;
	apply: () => void;
	toastId?: string | number;
};

/**
 * One inverse for the most recent write, whether it came from the reel or the
 * drawer. The row/badge is the visual confirmation. Announce the same summary
 * to assistive technology and keep Undo in the toolbar, even on an empty list.
 * Only exceptions need a floating receipt; its action lasts as long as it does.
 */
export function useNotificationUndo(
	busy: boolean,
	{ reserveSpace = false } = {},
) {
	const description = useId();
	const button = useRef<HTMLButtonElement>(null);
	const undoFocusTarget = useRef<HTMLButtonElement>(null);
	const mounted = useRef(false);
	const current = useRef<Offer | null>(null);
	const [inline, setInline] = useState<Offer | null>(null);
	const retire = useCallback(() => {
		const previous = current.current;
		current.current = null;
		// Only a receipt carrying this inverse belongs to its lifetime. A
		// refusal without an action stays visible until the user dismisses it.
		if (previous?.toastId != null) dismissToast(previous.toastId);
	}, []);
	useLayoutEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			retire();
		};
	}, [retire]);
	const clearUndo = useCallback(() => {
		retire();
		// Hand focus back before removal, but leave a list shortcut (or a
		// user who has already tabbed away when the timer fires) alone.
		if (button.current && button.current === document.activeElement)
			undoFocusTarget.current?.focus({ preventScroll: true });
		setInline(null);
	}, [retire]);
	const take = useCallback(
		(offer: Offer, duration: number) => {
			// A superseded button, a delayed timer or a double click must never
			// invert a later write, even between renders.
			if (current.current !== offer || Date.now() - offer.at > duration) return;
			clearUndo();
			offer.apply();
		},
		[clearUndo],
	);
	const offerUndo = useCallback(
		(message: string, apply: (() => void) | null, partial: boolean) => {
			retire();
			// A late page response can still report a skip, but must not publish
			// a new global action after its owner has left.
			const offer: Offer | null =
				mounted.current && apply ? { message, at: Date.now(), apply } : null;
			current.current = offer;
			if (mounted.current) setInline(partial ? null : offer);
			if (!partial) return;
			const duration = receiptDuration(partial);
			const id = showInfoToast(message, {
				duration,
				action: offer
					? {
							label: t("ui.notifications.toast.undo"),
							onClick: () => take(offer, duration),
						}
					: undefined,
			});
			if (offer) offer.toastId = id;
		},
		[retire, take],
	);
	useEffect(() => {
		if (!inline) return;
		const timer = setTimeout(
			() => {
				if (current.current === inline) clearUndo();
			},
			Math.max(0, inline.at + UNDO_WINDOW_MS - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [inline, clearUndo]);

	return {
		clearUndo,
		offerUndo,
		undoFocusTarget,
		undoLatest() {
			const offer = current.current;
			if (busy || !offer || Date.now() - offer.at > UNDO_WINDOW_MS)
				return false;
			take(offer, UNDO_WINDOW_MS);
			return true;
		},
		undoControl: (
			<>
				<span id={description} aria-live="polite" className="sr-only">
					{inline?.message}
				</span>
				{/* Reserve the localized button's exact footprint on the page:
				    otherwise Dismiss all can move under a second Mark all read click. */}
				{(inline || reserveSpace) && (
					<Button
						ref={button}
						variant="tonal"
						size="sm"
						className={inline ? undefined : "invisible"}
						data-notifications-undo={inline ? "" : undefined}
						aria-hidden={!inline || undefined}
						aria-describedby={description}
						disabled={!inline || busy}
						onClick={inline ? () => take(inline, UNDO_WINDOW_MS) : undefined}
					>
						{t("ui.notifications.toast.undo")}
					</Button>
				)}
			</>
		),
	};
}
