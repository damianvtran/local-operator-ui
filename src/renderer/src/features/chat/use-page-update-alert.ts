import { isServerUpdatingError } from "@shared/api/local-operator/server-updating-error";
import { useServerUpdating } from "@shared/hooks/use-connectivity-status";
import { useRef } from "react";
import { pageLocalUpdateAlertWithheld } from "./update-notice";

/**
 * React binding of `pageLocalUpdateAlertWithheld` for non-chat query alerts.
 *
 * Kept OUT of `update-notice.ts` so that pure module never imports
 * `use-connectivity-status` (which pulls `@shared/config` into Node unit bundles
 * where Vite's `import.meta.env` does not exist). Provenance is tracked per
 * error OBJECT identity rather than by text: TanStack Query reuses the cached
 * error instance across re-renders while it refetches, so an update-caused
 * refusal caught inside the window cannot flash red in the commit after the
 * window closes, while a fresh non-update error renders immediately.
 */
export function usePageUpdateAlertWithheld(error: unknown): boolean {
	const serverUpdating = useServerUpdating();
	const isUpdateError = isServerUpdatingError(error);
	const trackedRef = useRef<{
		error: unknown;
		caughtInWindow: boolean;
	}>({ error: null, caughtInWindow: false });
	const prev = trackedRef.current;
	const caughtInWindow =
		error != null && prev.error === error
			? prev.caughtInWindow || serverUpdating
			: serverUpdating;
	trackedRef.current = { error: error ?? null, caughtInWindow };
	return pageLocalUpdateAlertWithheld({
		serverUpdating,
		updateProvenance: isUpdateError,
		caughtInWindow,
	});
}
