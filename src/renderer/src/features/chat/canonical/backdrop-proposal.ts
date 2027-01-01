import type {
	BackdropDestination,
	VisibilityProposal,
} from "@shared/store/backdrops";
import type { TranscriptRecord } from "./transcript-reducer";

const digest = /^[a-f0-9]{32}$/;
type Proposal = {
	attachment: string;
	target: BackdropDestination;
	opacity: number;
};

/** Keep only typed facts from a settled setting result. In particular, a
 * model-authored sentence, path, remote URL or tool argument has no authority
 * to request bytes or to mutate another window's local appearance. */
export function backdropReceipt(
	raw: unknown,
): Proposal | VisibilityProposal | null {
	if (
		!raw ||
		typeof raw !== "object" ||
		!("key" in raw) ||
		raw.key !== "desktop.background" ||
		!("background" in raw)
	)
		return null;
	const value = raw.background;
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const { attachment, target, opacity } = value as Record<string, unknown>;

	if (
		target !== "sidebar" &&
		target !== "newChat" &&
		target !== "chat" &&
		target !== "both"
	)
		return null;
	if ("mode" in value) {
		if (value.mode !== "visibility" || Object.keys(value).length !== 3)
			return null;
		if ("reset" in value && value.reset === true)
			return { mode: "visibility", target, reset: true };
		if (
			"delta" in value &&
			typeof value.delta === "number" &&
			Number.isInteger(value.delta) &&
			Math.abs(value.delta) <= 100
		)
			return { mode: "visibility", target, delta: value.delta };
		if (
			typeof opacity === "number" &&
			Number.isInteger(opacity) &&
			opacity >= 0 &&
			opacity <= 100
		)
			return { mode: "visibility", target, opacity };
		return null;
	}
	if (typeof attachment !== "string" || !digest.test(attachment)) return null;
	if (
		typeof opacity !== "number" ||
		!Number.isInteger(opacity) ||
		opacity < 0 ||
		opacity > 100
	)
		return null;
	return { attachment, target, opacity };
}

/** Pair the receipt with its own returned attachment, never an arbitrary
 * transcript image. No auto-apply, including when restoring history. */
export function backgroundProposal(record: TranscriptRecord) {
	if (
		record.kind !== "tool" ||
		record.toolName !== "setting" ||
		record.phase !== "done" ||
		record.isError ||
		record.stopped ||
		record.neverSent ||
		record.unconfirmedStart !== undefined
	)
		return null;
	const receipt = backdropReceipt(record.details);
	if (!receipt) return null;
	if ("mode" in receipt) return { visibility: receipt };
	const image = record.images.find(
		(item) =>
			item.kind === "image" &&
			item.attachment === receipt.attachment &&
			!item.data,
	);
	return image
		? { image, target: receipt.target, opacity: receipt.opacity }
		: null;
}
