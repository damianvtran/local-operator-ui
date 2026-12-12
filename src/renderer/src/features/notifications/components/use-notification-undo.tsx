import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { showInfoToast } from "@shared/utils/toast-manager";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { UNDO_WINDOW_MS, receiptDuration } from "../notifications-model";

type Offer = { message: string; at: number; apply: () => void };

/**
 * One inverse for the most recent write, whether it came from the reel or the
 * drawer. The row/badge is the visual confirmation. Announce the same summary
 * to assistive technology and keep Undo in the toolbar, even on an empty list.
 * Only exceptions need a floating receipt; its action lasts as long as it does.
 */
export function useNotificationUndo(busy: boolean) {
	const description = useId();
	const current = useRef<Offer | null>(null);
	const [inline, setInline] = useState<Offer | null>(null);
	const clearUndo = useCallback(() => {
		current.current = null;
		setInline(null);
	}, []);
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
			const offer = apply && { message, at: Date.now(), apply };
			current.current = offer;
			setInline(partial ? null : offer);
			if (!partial) return;
			const duration = receiptDuration(partial);
			showInfoToast(message, {
				duration,
				action: offer
					? {
							label: t("ui.notifications.toast.undo"),
							onClick: () => take(offer, duration),
						}
					: undefined,
			});
		},
		[take],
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
				{inline && (
					<Button
						variant="tonal"
						size="sm"
						data-notifications-undo=""
						aria-describedby={description}
						disabled={busy}
						onClick={() => take(inline, UNDO_WINDOW_MS)}
					>
						{t("ui.notifications.toast.undo")}
					</Button>
				)}
			</>
		),
	};
}
