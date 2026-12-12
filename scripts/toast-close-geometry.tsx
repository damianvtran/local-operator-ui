/**
 * Rendered-geometry harness: a toast's close button, in the state the operator
 * reported it in.
 *
 * See `toast-close-geometry.html` for why this page exists rather than a story
 * or a live-app capture. What it mounts is the SHIPPED pair and nothing else:
 *
 *   - `ThemedToastContainer`, the component `main.tsx` mounts, with the props
 *     it is mounted with. Its inline `TOAST_THEME` is where the close button's
 *     placement is declared, so a harness that re-typed those properties would
 *     be measuring its own copy of the bug rather than the app's;
 *   - real receipts through the SHIPPED toast manager: a clipboard write
 *     (otherwise invisible), and a partial mark-read. A complete mark-read
 *     already updates the badges and no longer raises a toast.
 *
 * `shape` picks the body, because the claim is about a corner of a box whose
 * height is not fixed:
 *
 *   - `one-line`    the copy-session-id confirmation
 *   - `multi-line`  the chat receipt with two remainder sentences
 *
 * The lifetime is held open (`Number.POSITIVE_INFINITY`, the prop the canvas
 * refusal story already uses for this) because a capture has to land and the
 * lifetime is not what is under test here — `scripts/toast-lifetime.test.mjs`
 * owns that, and a duration cannot move a box's position. Nothing else about
 * the mount differs from production: the container is not wrapped in the app's
 * providers, deliberately, because the toaster reads its colours from the
 * document's `data-theme` custom properties and its placement from its own
 * props, so a provider stack here would be scenery rather than fidelity.
 */

import { markAllReadReceipt } from "@renderer/features/chat/mark-all-read";
import { ThemedToastContainer } from "@shared/components/common/themed-toast-container";
import { t } from "@shared/i18n";
import { DEFAULT_THEME, applyThemeToDocument } from "@shared/themes";
import type { ThemeName } from "@shared/themes";
import { showSuccessToast } from "@shared/utils/toast-manager";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import "./toast-close-geometry.css";

const params = new URLSearchParams(window.location.search);
const THEME = (params.get("theme") ?? DEFAULT_THEME) as ThemeName;
const SHAPE = params.get("shape") ?? "one-line";

applyThemeToDocument(THEME);

const receiptMessage = () => {
	if (SHAPE === "one-line") return t("ui.notices.sessions.id_copied");
	if (SHAPE !== "multi-line") throw new Error(`unknown shape ${SHAPE}`);
	const receipt = markAllReadReceipt({
		attempted: 10,
		cleared: 7,
		superseded: 2,
		unknown: 1,
		deferred: 0,
		unsupported: 0,
	});
	if (receipt?.tone !== "success") throw new Error("expected partial receipt");
	return receipt.message;
};

/**
 * Fired once, from an effect rather than at module scope: the toaster
 * subscribes to sonner's store on mount, and firing before it is subscribed
 * relies on sonner's queue instead of on the path the app takes (the sidebar's
 * click handler runs long after mount).
 */
let fired = false;

const Harness = () => {
	useEffect(() => {
		if (fired) return;
		fired = true;
		showSuccessToast(receiptMessage());
	}, []);

	return <ThemedToastContainer duration={Number.POSITIVE_INFINITY} />;
};

createRoot(document.getElementById("root") as HTMLElement).render(<Harness />);
