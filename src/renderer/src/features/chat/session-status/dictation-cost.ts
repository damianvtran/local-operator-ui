import type { RadientTranscriptionResponseData } from "@shared/api/local-operator/types";
import { formatNumber, t } from "@shared/i18n";
import {
	FLOOR_MARK,
	type FundingSource,
	UNPRICEABLE_TEXT,
	microUsdText,
} from "./session-cost";

/** A take is already spent, not an estimate based on the draft's character
 * count. The opaque receipt (never the display amounts) may go on a prompt. */
export type DraftDictation = {
	recordId: string;
	receiptId?: string;
	path?: string;
	provider: string;
	model: string;
	seconds?: number;
	micro: number | null;
	funding: FundingSource;
	estimated: boolean;
};

export function draftDictation(
	result: RadientTranscriptionResponseData,
): DraftDictation | null {
	const raw = result.spend;
	const receiptId =
		typeof result.stt_receipt_id === "string" && result.stt_receipt_id.trim()
			? result.stt_receipt_id
			: undefined;
	// Older cores have neither field. A missing price on a real receipt is
	// different: retain the claim and say that the amount is unknown.
	const spend =
		raw && typeof raw === "object" && "channel" in raw && raw.channel === "stt"
			? (raw as Record<string, unknown>)
			: {};
	const recordId =
		(typeof spend.record_id === "string" && spend.record_id) || receiptId;
	if (!recordId) return null;
	const amount = spend.amount_micro;
	const basis = spend.billing_basis;
	const source = spend.funding;
	const provider = typeof spend.provider === "string" ? spend.provider : "";
	// Some relay versions name the account in the spend row and the
	// upstream in the transcription result. Prefer a named upstream.
	const upstream = typeof result.provider === "string" ? result.provider : "";
	return {
		recordId,
		receiptId,
		path: result.path,
		provider:
			!provider || (provider.toLowerCase() === "radient" && upstream)
				? upstream
				: provider,
		model: typeof spend.model === "string" ? spend.model : "",
		seconds:
			spend.unit === "seconds" &&
			typeof spend.units === "number" &&
			Number.isFinite(spend.units) &&
			spend.units > 0
				? spend.units
				: undefined,
		micro:
			typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0
				? amount
				: null,
		funding:
			basis === "subscription_api_equivalent" || source === "subscription"
				? "subscription"
				: source === "usage_based" ||
						source === "api_key" ||
						source === "extra_credits"
					? source
					: basis === "billed"
						? "billed"
						: "not_tracked",
		estimated: basis === "estimated",
	};
}

export function dictationCost(takes: readonly DraftDictation[]) {
	if (!takes.length) return null;
	// Covered API-equivalent usage belongs beside its recording, never in
	// the amount the user owes. Keep integer precision until the display edge.
	const metered = takes.filter((item) => item.funding !== "subscription");
	const partial = metered.some((item) => item.micro === null);
	// A partial total is a lower bound. An estimate may overshoot the final
	// charge, so only include it when the whole total can be marked approximate.
	const total = metered.reduce(
		(sum, item) => sum + (partial && item.estimated ? 0 : (item.micro ?? 0)),
		0,
	);
	const estimated = metered.some(
		(item) => item.estimated && item.micro !== null,
	);
	const text = !metered.length
		? t("ui.chat.session_spend.basis.included")
		: (partial && !total) || !Number.isSafeInteger(total)
			? UNPRICEABLE_TEXT
			: `${partial ? FLOOR_MARK : estimated ? "≈" : ""}${microUsdText(total, true)}`;
	return { text, takes };
}

// Protocol identifiers stay stable across locales; never derive funding
// from a brand. Radient and the actual upstream can both be named.
const brands = new Map([
	["elevenlabs", "ElevenLabs"],
	["openai", "OpenAI"],
	["groq", "Groq"],
	["radient", "Radient"],
]);

export function dictationName(item: DraftDictation) {
	const duration =
		item.seconds === undefined
			? undefined
			: formatNumber(item.seconds, {
					style: "unit",
					unit: "second",
					unitDisplay: "short",
				});
	const name = brands.get(item.provider.toLowerCase()) ?? item.provider;
	const path =
		item.path === "provider_stt_radient" && name !== brands.get("radient")
			? [brands.get("radient"), name].filter(Boolean).join(" → ")
			: name;
	return (
		[path, item.model, duration].filter(Boolean).join(" · ") ||
		t("ui.chat.session_spend.dictation.title")
	);
}
