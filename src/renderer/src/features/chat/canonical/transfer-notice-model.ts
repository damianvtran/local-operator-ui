import { t } from "@shared/i18n";
import { senderField } from "../components/trace/receipt-row-model";

/**
 * THE CREDENTIAL TRANSFER NOTICE (`team_bridge_transfer_notice`).
 *
 * The harness appends this durable custom row to the RECEIVING agent's session
 * when another agent's Team Bridge credential transfer was saved as a local
 * secret. The value is never in the row, never shown to the model and never
 * shown here; the reader learns only who sent a credential and whether it was
 * saved.
 *
 * Before this the type had no arm: a row with `details.text` painted the
 * model-facing sentence as a generic statement, and one without it was
 * dropped, so the notice either read as an instruction to the model or did not
 * appear at all. It is now a one-line notice built from STRUCTURED fields and
 * localized at render time (like `noticeText`), never from the model-facing
 * `text`, which stays the row's raw source only.
 *
 * Fields (all optional, all advisory display metadata):
 * - `sender_label` (or `sender_name`, or `sender.name` / `sender.label`): the
 *   sending agent's display name. Sanitized as an identity label; never an id.
 * - `status`: `"saved"` is the only value that earns "saved securely". Absent
 *   or anything else renders the neutral sentence that claims no save.
 */
export const TRANSFER_NOTICE_CUSTOM_TYPE = "team_bridge_transfer_notice";

export type TransferNotice = {
	/** Sanitized sender display name, or `null` when the row names none. */
	sender: string | null;
	/** The harness positively reported the save. */
	saved: boolean;
};

export function transferNoticeOf(
	details: Record<string, unknown>,
): TransferNotice {
	const nested =
		details.sender && typeof details.sender === "object"
			? (details.sender as Record<string, unknown>)
			: null;
	const candidates = [
		details.sender_label,
		details.sender_name,
		nested?.name,
		nested?.label,
	];
	let sender: string | null = null;
	for (const candidate of candidates) {
		// Only strings: a number or object here is not a name anybody chose.
		if (typeof candidate !== "string") continue;
		const clean = senderField(candidate);
		if (clean) {
			sender = clean;
			break;
		}
	}
	return { sender, saved: details.status === "saved" };
}

/**
 * The notice's sentence in the current language. Resolved at render (and copy)
 * time, so a language switch re-words rows already in the transcript.
 */
export function transferNoticeText(notice: TransferNotice): string {
	// The Bridge receipt's own fallback for an unnamed sender, so the two rows
	// that describe Team Bridge traffic never disagree on what to call it.
	const sender = notice.sender ?? t("ui.teamBridge.page.title");
	return notice.saved
		? t("ui.chat.bridgeReceipt.transfer_saved", { sender })
		: t("ui.chat.bridgeReceipt.transfer_received", { sender });
}
