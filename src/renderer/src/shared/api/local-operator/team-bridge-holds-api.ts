/**
 * The Team Bridge held-messages wire (local-operator B4b, operator decision
 * a-3f46): `GET /v1/desktop/team-bridge/holds` and the owner's signed
 * `POST …/holds/{id}/deliver|discard`.
 *
 * Every answer is PARSED, not cast, and the schemas are deliberately narrow:
 * the list is metadata only by contract, and stripping unknown keys means a
 * future field (or a mistaken body) can never reach a row without a reviewed
 * change here. Fields core adds later are OPTIONAL (`unscreened`, #4212), and
 * `kind` / `hold_code` stay open strings so a new code renders generically
 * instead of failing the whole list.
 */
import { z } from "zod";
import type {
	HoldBatchItem,
	HoldBatchResponse,
	HoldItem,
	HoldProof,
	HoldReceipt,
	HoldWord,
	HoldsPage,
} from "../../../features/team-bridge/team-bridge-holds-model";
import { desktopResult } from "./desktop-api";

const str = z.string().nullable();
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DECISION_TOKEN = /^decision-v1:[0-9a-f]{64}$/;
const BATCH_MAX = 100;

const holdItem = z.object({
	message_id: z.string(),
	conversation_id: z.string(),
	seq: z.number().int().nullable(),
	held_at: str,
	kind: z.string(),
	hold_code: z.string(),
	releasable: z.boolean(),
	can_deliver: z.boolean(),
	can_discard: z.boolean(),
	deliver_until: str,
	decision: z
		.object({
			word: str,
			decided_at: str,
			outcome: z.string(),
			key_id: str.optional().transform((value) => value ?? null),
		})
		.nullable(),
	unscreened: z.boolean().optional(),
	/*
	 * local-operator #4358, both optional so an older core still parses:
	 * `actionable` is core's ONE "the person owes this an answer" predicate,
	 * which the badge, the nav and the section all count from; `discard_receipt`
	 * binds the local hold record for a Discard when the body can no longer be
	 * loaded. A receipt that is not lowercase sha256 hex reads as absent rather
	 * than failing the whole list: the safe reading of a bad receipt is "no
	 * receipt Discard", and the daemon re-checks any receipt it is sent.
	 */
	actionable: z.boolean().optional(),
	discard_receipt: z
		.string()
		.nullable()
		.optional()
		.transform((value) =>
			typeof value === "string" && SHA256_HEX.test(value) ? value : null,
		),
	/*
	 * Held-batch `decision_token` binds a batch signature to the exact hold
	 * snapshot core listed. Absent on older cores; a malformed token reads as
	 * `null` (row loses batch eligibility) rather than failing the whole list.
	 */
	decision_token: z
		.unknown()
		.optional()
		.transform((value) =>
			typeof value === "string" && DECISION_TOKEN.test(value) ? value : null,
		),
	/*
	 * local-operator #4546, optional so an older core still parses: the thread
	 * root of a held REPLY, which the owner-audit join needs because replies
	 * are not on the conversation timeline. An empty or non-string value reads
	 * as absent (fall back to the timeline read) rather than failing the list.
	 */
	thread_root_id: z
		.unknown()
		.optional()
		.transform((value) =>
			typeof value === "string" && value.length > 0 ? value : null,
		),
	/*
	 * Human message edit, optional so an older core still parses: a revision
	 * hold names the original (`edit_of`) and its revision number. A malformed
	 * value reads as absent (the row just loses its "Edited" chip) rather than
	 * failing the list; the chip is a label, never a release input.
	 */
	edit_of: z
		.unknown()
		.optional()
		.transform((value) =>
			typeof value === "string" && value.length > 0 ? value : null,
		),
	revision: z
		.unknown()
		.optional()
		.transform((value) =>
			typeof value === "number" && Number.isSafeInteger(value) && value > 0
				? value
				: null,
		),
});

const holdsPage = z.object({
	enabled: z.boolean(),
	key_protection: str.optional().transform((value) => value ?? null),
	items: z.array(holdItem),
	history: z.array(holdItem).optional(),
});

const receipt = z.object({
	message_id: str,
	state: z.string(),
	decided_at: str,
	outcome: z.string().optional(),
	key_id: str.optional(),
});

const batchReceipt = z.object({
	batch_id: z.string(),
	receipts: z.array(receipt),
});

/** The list parse, exported so the wire test runs the shipped schema. */
export function parseHoldsPage(value: unknown): HoldsPage {
	return holdsPage.parse(value) satisfies { items: HoldItem[] };
}

export const TeamBridgeHoldsApi = {
	async list(accountId: string): Promise<HoldsPage> {
		return parseHoldsPage(
			await desktopResult<unknown>({
				op: "team_bridge.holds.list",
				expected_account_id: accountId,
			}),
		);
	},
	async decide(
		accountId: string,
		word: HoldWord,
		item: { message_id: string; conversation_id: string },
		proof: HoldProof,
	): Promise<HoldReceipt> {
		const target = {
			expected_account_id: accountId,
			message_id: item.message_id,
			conversation_id: item.conversation_id,
		};
		/* Deliver only ever carries the shown body's hash: the contract has no
		   receipt field on Deliver, and a receipt proof for it is refused here
		   too, before IPC (S-11). */
		if (word === "deliver") {
			if (!("body_sha256" in proof))
				throw new Error("A Deliver must bind the shown body."); // i18n: ignore programming-error diagnostic, never shown
			return receipt.parse(
				await desktopResult<unknown>({
					op: "team_bridge.holds.deliver",
					...target,
					body_sha256: proof.body_sha256,
				}),
			);
		}
		return receipt.parse(
			await desktopResult<unknown>({
				op: "team_bridge.holds.discard",
				...target,
				...("hold_receipt" in proof
					? { hold_receipt: proof.hold_receipt }
					: { body_sha256: proof.body_sha256 }),
			}),
		);
	},
	/**
	 * One signed batch decision over the frozen items the owner confirmed.
	 *
	 * WHY ONE CALL: core signs the batch manifest once inside its shared
	 * 15-minute presence window and commits every member atomically, whereas
	 * looping `decide` would raise one Touch ID prompt and one HTTP write per
	 * message. Items without a valid `decision_token` or with malformed proofs
	 * are refused BEFORE IPC so a body-shaped mistake never reaches core, and
	 * Deliver never carries a receipt proof (S-11, mirrored per item).
	 */
	async decideBatch(
		accountId: string,
		word: HoldWord,
		items: readonly HoldBatchItem[],
	): Promise<HoldBatchResponse> {
		if (items.length < 1 || items.length > BATCH_MAX)
			throw new Error("A hold batch must carry 1..100 items."); // i18n: ignore programming diagnostic, never shown
		const seen = new Set<string>();
		for (const item of items) {
			if (!item.message_id || seen.has(item.message_id))
				throw new Error("Batch message ids must be unique and non-empty."); // i18n: ignore programming diagnostic, never shown
			seen.add(item.message_id);
			if (
				typeof item.decision_token !== "string" ||
				!DECISION_TOKEN.test(item.decision_token)
			)
				throw new Error("A batch item requires a valid decision token."); // i18n: ignore programming diagnostic, never shown
			if (
				(item.body_sha256 === undefined) ===
				(item.hold_receipt === undefined)
			)
				throw new Error("A batch item binds exactly one proof."); // i18n: ignore programming diagnostic, never shown
			if (word === "deliver" && item.hold_receipt !== undefined)
				throw new Error("A Deliver must bind the shown body."); // i18n: ignore programming-error diagnostic, never shown
			if (
				(item.body_sha256 !== undefined &&
					!SHA256_HEX.test(item.body_sha256)) ||
				(item.hold_receipt !== undefined && !SHA256_HEX.test(item.hold_receipt))
			)
				throw new Error("Batch proofs must be lowercase sha256 hex."); // i18n: ignore programming diagnostic, never shown
		}
		return batchReceipt.parse(
			await desktopResult<unknown>({
				op: "team_bridge.holds.batch",
				expected_account_id: accountId,
				word,
				/* Project exact keys: never spread caller objects onto the wire, and
				   never emit an undefined sibling proof key (the route is strict). */
				items: items.map((item) => ({
					message_id: item.message_id,
					conversation_id: item.conversation_id,
					decision_token: item.decision_token,
					...(item.hold_receipt !== undefined
						? { hold_receipt: item.hold_receipt }
						: { body_sha256: item.body_sha256 }),
				})),
			}),
		) satisfies HoldBatchResponse;
	},
};
