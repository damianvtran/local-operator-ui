import {
	hasPendingAttachmentIntake,
	useConversationInputStore,
} from "@shared/store/conversation-input-store";
import { z } from "zod";
import {
	cloudPrepareDraft,
	cloudPrepareQuote,
	cloudPrepareTarget,
	cloudPrepareText,
} from "../../../../shared/desktop-contract";
import { desktopResult } from "../../shared/api/local-operator/desktop-api";
import {
	hasPreStoreSendClaim,
	useCanonicalSessionsStore,
} from "../../shared/store/canonical-sessions-store";
import { cloudUploadItems } from "./cloud-upload-queue";

type Target = z.infer<typeof cloudPrepareTarget>;
type Quote = z.infer<typeof cloudPrepareQuote>;
type Draft = z.infer<typeof cloudPrepareDraft>;
export type Offer = {
	key: string;
	generation: number;
	owner: string;
	createId: string;
	quote: Quote;
};
// A dispatched purchase outlives the dialog. Never persist either proof, or
// turn a lost receipt back into an ordinary first Send after a reload.
export type CloudPreparation =
	| { phase: "lost"; accountId: string }
	| (Offer &
			(
				| { phase: "reserving" | "reserve_unknown" | "stale" }
				| { phase: "prepared"; draft: Draft }
				| {
						phase: "sending" | "send_unknown";
						draft: Draft;
						text: string;
						submittedAt: number;
				  }
			));

const sameTarget = (a: Target, b: Target) =>
	a.compute_mode === b.compute_mode &&
	a.model === b.model &&
	a.account_id === b.account_id;

export function prepareTarget(key: string) {
	const state = useCanonicalSessionsStore.getState();
	const draft = state.drafts[key];
	const model = draft?.model;
	const input = useConversationInputStore.getState().inputByConversation[key];
	if (
		!state.cloudCatalogueEnabled ||
		!state.cloudCatalogueOwner ||
		!key.startsWith("draft:") ||
		!draft ||
		draft.pending ||
		draft.admissionAttempted ||
		draft.earlyAdmitted ||
		draft.undelivered ||
		draft.dictation?.length ||
		input?.inFlight ||
		input?.volatilePendingText ||
		draft.submittedText !== undefined ||
		draft.sessionId ||
		draft.peer ||
		draft.target ||
		draft.temporary ||
		draft.cloudRepoUrl ||
		draft.cloudRepoBranch ||
		draft.computeTarget?.kind !== "cloud" ||
		!model ||
		model.provider !== "radient" ||
		model.reasoning_effort != null ||
		model.fast_mode != null ||
		input?.attachments?.length ||
		input?.replies?.length ||
		hasPendingAttachmentIntake(key) ||
		cloudUploadItems(key).length
	)
		return null;
	return (
		cloudPrepareTarget.safeParse({
			compute_mode: draft.computeTarget?.mode,
			account_id: state.cloudPreferenceAccountId,
			model: model.model_id,
		}).data ?? null
	);
}

function prepareRequest(request: Parameters<typeof desktopResult>[0]) {
	return desktopResult(request, { rawResponse: true }).catch(() => null);
}

export async function supportsPreparation() {
	const res = await prepareRequest({ op: "cloud_prepare.version" });
	return (
		res?.status === 200 &&
		z
			.object({ version: z.literal(1) })
			.strict()
			.safeParse(res.body).success
	);
}

export async function quotePreparation(key: string): Promise<Offer | null> {
	const state = useCanonicalSessionsStore.getState();
	const target = prepareTarget(key);
	if (
		!target ||
		!state.cloudCatalogueOwner ||
		state.drafts[key].cloudPreparation ||
		state.activeDraftKey !== key
	)
		return null;
	const res = await prepareRequest({
		op: "cloud_prepare.quote",
		...target,
	});
	const quote =
		res?.status === 200 && cloudPrepareQuote.safeParse(res.body).data;
	if (!quote || !sameTarget(quote, target)) return null;
	const offer = {
		key,
		generation: state.cloudAccessGeneration,
		owner: state.cloudCatalogueOwner,
		createId: state.drafts[key].createRequestId,
		quote,
	};
	return offerCurrent(offer) ? offer : null;
}

function sameDraft({ key, generation, owner, createId, quote }: Offer) {
	const st = useCanonicalSessionsStore.getState();
	return (
		st.cloudCatalogueEnabled &&
		st.cloudAccessGeneration === generation &&
		st.cloudCatalogueOwner === owner &&
		st.cloudPreferenceAccountId === quote.account_id &&
		st.drafts[key]?.createRequestId === createId
	);
}

export function offerCurrent(offer: Offer) {
	const { key, quote } = offer;
	const target = prepareTarget(key);
	const st = useCanonicalSessionsStore.getState();
	const mode = st.cloudCreateCapacity?.modes[quote.compute_mode];
	return (
		sameDraft(offer) &&
		st.activeDraftKey === key &&
		!!target &&
		sameTarget(quote, target) &&
		st.cloudCreateCapacity?.funded === true &&
		st.cloudCreateCapacity.eligible &&
		st.cloudCreateCapacity.offered &&
		st.cloudCreateCapacity.enabled &&
		mode?.ready === true &&
		mode.priceUsdPerHour === quote.price_usd_per_hour &&
		!hasPreStoreSendClaim(key)
	);
}

function ownsAttempt(attempt: Offer) {
	return (
		sameDraft(attempt) &&
		useCanonicalSessionsStore.getState().drafts[attempt.key]
			?.cloudPreparation === attempt
	);
}

export async function reservePreparation(offer: Offer) {
	const { key, quote } = offer;
	const st = useCanonicalSessionsStore.getState();
	const previous = st.drafts[key]?.cloudPreparation;
	if (previous && (previous.phase !== "reserve_unknown" || previous !== offer))
		return;
	if (!offerCurrent(offer)) return;
	const attempt: CloudPreparation = { ...offer, phase: "reserving" };
	st.updateDraft(key, { cloudPreparation: attempt });
	if (!ownsAttempt(attempt)) return;
	const res = await prepareRequest({
		op: "cloud_prepare.reserve",
		quote,
		confirmed: true,
	});
	if (!ownsAttempt(attempt)) return;
	const draft =
		res?.status === 202 && cloudPrepareDraft.safeParse(res.body).data;
	st.updateDraft(key, {
		cloudPreparation:
			draft && sameTarget(draft, quote)
				? { ...offer, phase: "prepared", draft }
				: {
						...offer,
						phase: res?.status === 409 ? "stale" : "reserve_unknown",
					},
	});
}

const accepted = z
	.object({
		version: z.literal(1),
		session_id: z.string(),
		status: z.enum([
			"provisioning",
			"running",
			"hibernating",
			"hibernated",
			"reclaiming",
			"capacity_unavailable",
			"failed",
			"deleting",
		]),
		accepted: z.literal(true),
		queued: z.boolean(),
		command_id: z.string().uuid(),
	})
	.strict();

// A possibly accepted prompt is not a new Send. Even after the machine
// stopped we can reconcile *only* the identical operation, never wake it.
export function canSendPreparedText(paid: CloudPreparation, text: string) {
	return (
		(paid.phase === "prepared" ||
			(paid.phase === "send_unknown" && paid.text === text)) &&
		cloudPrepareText.safeParse(text).success
	);
}

// Don't wait for running: the server queues the first prompt during startup.
// Lock its bytes before crossing IPC, including when an ACK never arrives.
export async function sendPreparedPrompt(paid: CloudPreparation, text: string) {
	if (paid.phase !== "prepared" && paid.phase !== "send_unknown") return null;
	const { key, draft } = paid;
	const st = useCanonicalSessionsStore.getState();
	const target = prepareTarget(key);
	if (
		!ownsAttempt(paid) ||
		!target ||
		!sameTarget(target, draft) ||
		!canSendPreparedText(paid, text)
	)
		return null;
	// Lost replies replay one command, not a new press. Keep this local to the
	// in-memory attempt; never send an extra field with a paid request.
	const submittedAt =
		paid.phase === "send_unknown" ? paid.submittedAt : Date.now();
	const attempt: CloudPreparation = {
		...paid,
		phase: "sending",
		text,
		submittedAt,
	};
	st.updateDraft(key, { cloudPreparation: attempt });
	if (!ownsAttempt(attempt)) return null;
	const res = await prepareRequest({
		op: "cloud_prepare.send",
		draft,
		text,
	});
	if (!ownsAttempt(attempt)) return null;
	const ack = res?.status === 200 && accepted.safeParse(res.body).data;
	if (ack && ack.session_id === draft.session_id)
		return { ...ack, submittedAt };
	st.updateDraft(key, {
		cloudPreparation: {
			...attempt,
			phase: res?.status === 409 ? "stale" : "send_unknown",
		},
	});
	return null;
}
