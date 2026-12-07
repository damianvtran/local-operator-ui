import { radientProxy } from "@shared/api/radient/proxy";
import type { CreditBalanceResult } from "@shared/api/radient/types";
import { t } from "@shared/i18n";
import { useLowCreditsStore } from "@shared/store/low-credits-store";
import { useCallback, useEffect, useState } from "react";
import { useRadientAuth } from "./use-radient-auth";

const LOW_CREDITS_THRESHOLD = 1;

export const useLowCreditsDialog = () => {
	const { isAuthenticated, user } = useRadientAuth();
	const hasBeenNotified = useLowCreditsStore((state) => state.hasBeenNotified);
	const setHasBeenNotified = useLowCreditsStore(
		(state) => state.setHasBeenNotified,
	);
	const [isDialogOpen, setIsDialogOpen] = useState(false);
	const [currentCredits, setCurrentCredits] = useState<number | null>(null);

	const fetchCredits = useCallback(async () => {
		if (!isAuthenticated || !user?.radientUser?.account?.tenant_id) {
			return;
		}

		try {
			const creditBalance = await radientProxy<CreditBalanceResult>({
				operation: "credits",
				tenantId: user.radientUser.account.tenant_id,
			});
			if (!creditBalance || typeof creditBalance.balance !== "number") {
				throw new Error(t("ui.common.errors.credit_balance_invalid"));
			}
			setCurrentCredits(creditBalance.balance);
		} catch (error) {
			console.error("Failed to fetch Radient credits:", error);
			setCurrentCredits(null);
		}
	}, [isAuthenticated, user?.radientUser?.account?.tenant_id]);

	useEffect(() => {
		if (isAuthenticated) {
			fetchCredits();
		}
	}, [isAuthenticated, fetchCredits]);

	useEffect(() => {
		if (isAuthenticated && currentCredits !== null) {
			if (currentCredits < LOW_CREDITS_THRESHOLD) {
				if (!hasBeenNotified) {
					setIsDialogOpen(true);
				}
			} else {
				// Credits are above threshold
				setIsDialogOpen(false);
				if (hasBeenNotified) {
					// Reset notification status if credits are topped up
					setHasBeenNotified(false);
				}
			}
		} else {
			// Not authenticated or credits not loaded
			setIsDialogOpen(false);
		}
	}, [isAuthenticated, hasBeenNotified, currentCredits, setHasBeenNotified]);

	const openRadientConsole = () => {
		if (window.api?.openExternal) {
			window.api.openExternal("https://console.radienthq.com");
		} else {
			// Fallback for web environment or if shell is not available
			window.open("https://console.radienthq.com", "_blank");
		}
		setHasBeenNotified(true); // Mark as notified when console is opened
		setIsDialogOpen(false);
	};

	const closeDialog = () => {
		setIsDialogOpen(false);
		// Optionally, you can setHasBeenNotified(true) here as well,
		// depending on whether "Maybe Later" should count as being notified.
		// For now, only explicit actions (going to console or closing after seeing) mark as notified.
	};

	// This function is called when the dialog's internal close logic runs (e.g. clicking "Maybe Later")
	const onDialogClose = () => {
		setHasBeenNotified(true);
		setIsDialogOpen(false);
	};

	return {
		isLowCreditsDialogOpen: isDialogOpen,
		openRadientConsole,
		closeLowCreditsDialog: closeDialog, // Renamed for clarity
		onLowCreditsDialogClose: onDialogClose, // For the dialog's own close handler
		currentCredits, // Expose current credits if needed elsewhere
	};
};
