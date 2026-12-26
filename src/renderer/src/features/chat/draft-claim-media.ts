/**
 * The media a failed send's DRAFT still owns, and how it stays sendable.
 *
 * WHAT WAS WRONG (operator report, 2026-12-25). A pasted screenshot is a staged
 * `blob:` preview URL in the composer (`stageImagePreviewUpload`) whose bytes
 * were pre-uploaded to the daemon as a digest reference. At the optimistic echo
 * the composer hands that URL to the claim, and on a FAILED send the old
 * `settleInFlight` released the preview as part of "nothing is in flight" - so
 * the retry's `encodeAttachments` met a `blob:` URL whose registry entry was
 * gone and reported the screenshot as "could not be read (it may have been
 * moved or deleted)". The operator had to paste the screenshot again.
 *
 * The fix has two halves, both here because both are pure state-to-state
 * mappings:
 *
 *  - `claimAttachmentPaths` names the URLs still pinned by a draft or its
 *    undo snapshot. Edit may share them with the composer. Whichever owner
 *    leaves last releases the preview.
 *  - `durableClaimAttachments` rewrites those ephemeral URLs to the persisted
 *    `artifact:<digest>` spelling the app already uses for composer image
 *    chips, so a failed draft that crosses a reload keeps its image instead of
 *    persisting `submittedAttachments: []`. The digest comes from the pinned
 *    `submittedImages` reference the same attempt recorded; a real disk path
 *    (which survives on its own) and an already-durable artifact are untouched.
 *
 * IN-MEMORY STATE IS NOT REWRITTEN: while the preview is alive the claim keeps
 * its `blob:` URL, so `Edit` and the chip row keep their live preview. Only the
 * persisted projection uses the durable spelling.
 */
import type {
	ChatDraft,
	ChatImage,
} from "@shared/store/canonical-sessions-store";
import { STAGED_IMAGE_REF_PREFIX } from "./utils/staged-image-meta";

/** The four image types the wire accepts (`IMAGE_MIME_BY_EXT`). */
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/**
 * The four image data URLs `encodeAttachments` carries inline (`IMAGE_DATA_URL`)
 * - matched as narrowly as that regex, so the alignment below is the encoder's
 * own classification and not a second, wider guess.
 */
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp);base64,/;
/** A URL that only exists in this window: revoked on settle, gone on reload. */
const EPHEMERAL_IMAGE = /^(blob:|data:image\/(?:png|jpeg|gif|webp);base64,)/;

/** Whether `encodeAttachments` would treat this attachment as an image. */
function isImageAttachment(attachment: string): boolean {
	if (
		attachment.startsWith("blob:") ||
		IMAGE_DATA_URL.test(attachment) ||
		attachment.startsWith(STAGED_IMAGE_REF_PREFIX)
	)
		return true;
	const ext = attachment.split(".").pop()?.toLowerCase() ?? "";
	return IMAGE_EXTENSIONS.has(ext);
}

/**
 * Match a claim's images to its attachment slots for both persistence and Edit.
 *
 * `images` is the attempt's pinned `submittedImages` — the same order the
 * encoder built it in (one entry per image attachment, including disk paths),
 * which is why the cursor advances for every image attachment and not only for
 * the ephemeral ones. A `digest` reference is the only thing a `blob:` or
 * `data:` image can become; an inline-only upload (no `image_refs` capability)
 * has no digest and is left as it was, for the caller to strip as before.
 */
export function claimImageRefs(
	attachments: readonly string[],
	images: readonly ChatImage[] | undefined,
) {
	let cursor = 0;
	return attachments.map((attachment) => {
		if (!isImageAttachment(attachment)) return undefined;
		const image = images?.[cursor++];
		return image && "digest" in image && typeof image.digest === "string"
			? image
			: undefined;
	});
}

export function durableClaimAttachments(
	attachments: readonly string[],
	images: readonly ChatImage[] | undefined,
): string[] {
	if (!images?.length) return [...attachments];
	const refs = claimImageRefs(attachments, images);
	return attachments.map((attachment, index) => {
		const image = refs[index];
		return image && EPHEMERAL_IMAGE.test(attachment)
			? `${STAGED_IMAGE_REF_PREFIX}${image.digest}`
			: attachment;
	});
}

/**
 * Every URL a claim still points at: the failed attempt's attachments plus the
 * resolution's record of the same message. They stay pinned independently
 * of the composer's chips and in-flight rows.
 */
export function claimAttachmentPaths(
	draft: Pick<ChatDraft, "submittedAttachments" | "undelivered"> | undefined,
): string[] {
	if (!draft) return [];
	return [
		...(draft.submittedAttachments ?? []),
		...(draft.undelivered?.attachments ?? []),
	];
}

/**
 * Whether the composer's Clear may DISCARD the draft, or must only empty the box.
 *
 * A draft that still carries a failed send's claim has its only copy in that
 * claim, and the failed row on the transcript is the surface that offers
 * `Send again` / `Edit`. Clear therefore empties the composer and leaves the
 * claim standing when this returns false - the 2026-12-25 report: Clear used to
 * delete the draft and fall back to another conversation, losing the message.
 * A draft with no claim is just what is in the box, so Clear discards it as
 * before.
 */
export function clearMayDiscardDraft(
	draft: Pick<ChatDraft, "submittedText" | "undelivered"> | undefined,
): boolean {
	return draft?.submittedText === undefined && draft?.undelivered === undefined;
}
