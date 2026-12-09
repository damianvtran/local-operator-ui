import {
	DesktopControlError,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import type { DesktopRequest } from "../../../../shared/desktop-contract";

/**
 * The backend refuses a settings write or reset that would FIRST turn Keenable
 * web search on, with a 409 carrying this code and the full notice, before it
 * saves anything. This module is the Desktop half of that contract: it shows the
 * notice, and only an explicit Confirm sends the same edit or reset again with
 * the backend's own confirmation token.
 */
export const KEENABLE_CONFIRMATION_CODE =
	"keenable_activation_requires_confirmation";

/** What the operator is asked, exactly as the backend worded it. */
export type KeenableConfirmationPrompt = {
	/** The full localized disclosure (`detail.text`). */
	notice: string;
	/**
	 * The token for exactly this operation, normalized value and provider state.
	 * Opaque: it is echoed back on Confirm and never inspected, stored or reused.
	 */
	confirmation: string;
	/** True when a confirmation was sent and no longer matched (state moved). */
	stale: boolean;
	/** The card's own localized copy, from the same catalogue the TUI card uses. */
	title: string;
	confirmLabel: string;
	cancelLabel: string;
	/** The line to show after a Cancel (nothing was changed). */
	cancelled: string;
};

const text = (value: unknown): string | null =>
	typeof value === "string" && value.trim() !== "" ? value : null;

/**
 * The prompt a caught failure asks for, or null when it is anything else.
 *
 * Strict on purpose: a 409 that merely has the code but lacks the notice, the
 * token or the card copy is NOT a prompt (the operator could not be shown what
 * they are agreeing to), so it falls through to the ordinary error path and
 * nothing is sent.
 */
export function keenableConfirmationFromError(
	error: unknown,
): KeenableConfirmationPrompt | null {
	if (!(error instanceof DesktopControlError)) return null;
	if (error.status !== 409 || error.code !== KEENABLE_CONFIRMATION_CODE)
		return null;
	const detail = error.detail;
	if (!detail || typeof detail !== "object" || Array.isArray(detail))
		return null;
	const body = detail as Record<string, unknown>;
	const dialog = body.dialog;
	if (!dialog || typeof dialog !== "object" || Array.isArray(dialog))
		return null;
	const card = dialog as Record<string, unknown>;
	const notice = text(body.text);
	const confirmation = text(body.confirmation);
	const title = text(card.title);
	const confirmLabel = text(card.confirm_label);
	const cancelLabel = text(card.cancel_label);
	const cancelled = text(card.cancelled);
	if (
		!notice ||
		!confirmation ||
		!title ||
		!confirmLabel ||
		!cancelLabel ||
		!cancelled
	)
		return null;
	return {
		notice,
		confirmation,
		stale: body.stale === true,
		title,
		confirmLabel,
		cancelLabel,
		cancelled,
	};
}

/** The same edit or reset, carrying the operator's confirmation. */
export function withKeenableConfirmation(
	request: DesktopRequest,
	confirmation: string,
): DesktopRequest {
	if (request.op === "settings.edit" || request.op === "settings.reset")
		return { ...request, keenableConfirmation: confirmation };
	return request;
}

export type ConfirmedWrite =
	| { outcome: "saved" }
	| { outcome: "cancelled"; message: string };

/**
 * More 409s than this in a row means the state is changing under the operator
 * faster than they can read it; the last answer is surfaced as the error.
 */
const MAX_PROMPTS = 4;

/**
 * Send one settings edit or reset, asking first when the backend says it would
 * turn Keenable on.
 *
 * - Cancel sends nothing at all: the backend already refused before saving, so
 *   no write happened and none is attempted (`outcome: "cancelled"`).
 * - Confirm repeats the ORIGINAL request (same key, same value, same op) with the
 *   token the notice came with, so it completes exactly the edit or reset the
 *   operator was asked about.
 * - A token the backend no longer accepts (the provider list, the exclusions or
 *   the proposed value moved after the notice was shown) comes back as a fresh
 *   409; the notice is shown again for that state instead of saving.
 * - Any other failure is rethrown unchanged for the caller's own error handling.
 */
export async function writeWithKeenableConfirmation(
	request: DesktopRequest,
	ask: (prompt: KeenableConfirmationPrompt) => Promise<boolean>,
	send: (request: DesktopRequest) => Promise<unknown> = (next) =>
		desktopResult(next),
): Promise<ConfirmedWrite> {
	let attempt = request;
	for (let prompts = 0; ; prompts += 1) {
		try {
			await send(attempt);
			return { outcome: "saved" };
		} catch (error) {
			const prompt = keenableConfirmationFromError(error);
			if (!prompt || prompts >= MAX_PROMPTS) throw error;
			if (!(await ask(prompt)))
				return { outcome: "cancelled", message: prompt.cancelled };
			attempt = withKeenableConfirmation(request, prompt.confirmation);
		}
	}
}
