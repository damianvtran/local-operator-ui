/**
 * Weigh a chat message against the transport budget before it is admitted.
 *
 * Why the renderer and not main: main's guard is untargeted. By the time a body
 * reaches `desktop-transport.ts` the op is all that is left, so its 413 can
 * only say "too large" - it cannot say how large, or whether the text or the
 * images are the problem, or that removing one screenshot would fix it. Worse,
 * the refusal arrives after `admitChatDraft` has latched the draft, so the
 * advice to "send it again" was refused by the unchanged-payload guard and the
 * only exit was discarding the message.
 *
 * Doing it here, before admission, is what makes the error honest and the
 * composer still editable.
 */

// Relative, not `@shared/i18n`: bundled by node tests without an alias map.
import { formatByteQuantity, formatNumber } from "../../../../../i18n/format";
import { t } from "../../../../../i18n/messages";
import {
	DESKTOP_MESSAGE_BUDGET_BYTES,
	DESKTOP_MESSAGE_MAX_CHARS,
	DESKTOP_SYSTEM_PROMPT_BUDGET_BYTES,
	DESKTOP_SYSTEM_PROMPT_MAX_CHARS,
	desktopEndpoint,
} from "../../../../../shared/desktop-contract";
import { UserFacingError } from "../../../shared/api/local-operator/desktop-api";
import { formatByteSize } from "../../../shared/lib/format-bytes";
import type { PromptWireImage } from "./bound-image";

/**
 * A session id that is only ever used to weigh a body.
 *
 * `sessionId` is a fixed 12-hex-character field, so any valid value serializes
 * to the same number of bytes - which lets a draft with no session yet be
 * measured exactly rather than estimated. It never leaves this module.
 */
const MEASUREMENT_SESSION_ID = "000000000000";
const MEASUREMENT_REQUEST_ID = "00000000-0000-0000-0000-000000000000";

/**
 * Bytes the transport will weigh for this message.
 *
 * Built through `desktopEndpoint` rather than by hand so the measurement is
 * the same serialization the guard applies - the mismatch this whole change
 * exists to remove is two places computing "the size" differently.
 */
/**
 * An upper bound on a text-only message body's bytes OTHER than the text's own
 * (field names, the fixed-width ids, `mode`, punctuation). See the fast path in
 * `messageBudgetRefusal`; the suite pins it above the real envelope.
 */
export const MESSAGE_ENVELOPE_BOUND_BYTES = 1024;

export function messageBodyBytes(
	text: string,
	images: readonly PromptWireImage[],
): number {
	const target = desktopEndpoint({
		op: "sessions.message",
		sessionId: MEASUREMENT_SESSION_ID,
		requestId: MEASUREMENT_REQUEST_ID,
		text,
		images: [...images],
		mode: "prompt",
	});
	return new TextEncoder().encode(JSON.stringify(target.body)).length;
}

/*
 * `formatByteSize` moved to `shared/lib/format-bytes.ts` (issue #660): the
 * update download's progress line needed the same rung this sentence's numbers
 * use, and one module is how the two surfaces cannot drift into two spellings
 * of the same unit. Exact counts stay out of these sentences deliberately; see
 * that module for the decimal-vs-binary choice and the 999_500 escalation.
 */

/**
 * Render an overflow and the budget it broke so the two numbers cannot be
 * READ AS EQUAL.
 *
 * `formatByteSize` rounds to one decimal, which is the right precision for a
 * single size but makes a refusal refute itself when both operands round the
 * same way: the system-prompt budget is 1,100,000 bytes, so every overflow in
 * [1,100,001 ... 1,150,000] - a 50,000-byte window, 4.55% over, and the window
 * most real overflows land in - printed "is 1.1 MB, more than the 1.1 MB".
 * That sentence tells the user their prompt both fits and is refused, and
 * leaves them no way to know how much to cut (design round 1, D1). Ordinary
 * CJK prose reaches it at ~370,000 characters, which is an unremarkable thing
 * to paste.
 *
 * Shared by every refusal rather than patched into the one caller that bites
 * hardest, because the defect is in the RENDERING of a pair and all four
 * surfaces render one: the message, command and fork budget of 880,000 bytes
 * has the same collision in a 499-byte window. One helper keeps the surfaces
 * from drifting into two ways of stating the same comparison.
 *
 * Escalating precision is preferred over switching units because "1,110 KB"
 * would reintroduce the KB-above-1-MB ladder that round 1 removed (F7). Exact
 * bytes are the terminal fallback so the window closes completely rather than
 * shrinking: no precision separates two values that differ by one byte, and a
 * count of bytes is still an amount the user can act on.
 */
function formatByteSizePair(total: number, budget: number): [string, string] {
	const base = formatByteSize(total);
	if (base !== formatByteSize(budget)) return [base, formatByteSize(budget)];
	// Same unit on both sides throughout, so the sentence never asks the reader
	// to compare a KB against an MB.
	// The rung comes from the NUMBER, not from the formatted text: the text now
	// ends in the locale's symbol (`Mo` in fr, `МБ` in ru), so `endsWith("MB")`
	// silently took the KB branch for a megabyte-scale size (review M2 / QA Q1).
	// 999_500 is the MB rung `formatByteSize` itself uses.
	const inMb = total >= 999_500;
	const divisor = inMb ? 1_000_000 : 1000;
	const unit = inMb ? "MB" : "KB";
	// The separator and the digits are the LOCALE's, not JavaScript's: `toFixed`
	// writes "1.10" beside the sibling `{count}` that ICU formats as "1,10" in
	// fr, so one sentence carried two decimal conventions (review round 1, m1).
	// Fixed fraction digits, so the two operands are still comparable at a glance.
	for (const decimals of [2, 3]) {
		const digits = {
			minimumFractionDigits: decimals,
			maximumFractionDigits: decimals,
		};
		// Operands are spelled by the shared helper so the unit symbol and the
		// digits are the locale's (`1 200,09 ko`), never a literal `KB`.
		const totalText = formatByteQuantity(total / divisor, unit, digits);
		const budgetText = formatByteQuantity(budget / divisor, unit, digits);
		if (totalText !== budgetText) return [totalText, budgetText];
	}
	return [
		t("ui.chat.message_budget.bytes", { count: total }),
		t("ui.chat.message_budget.bytes", { count: budget }),
	];
}

/**
 * The refusal sentence for an over-budget slash command, or null when it fits.
 *
 * `sessions.command` shares the message budget (it is in `MESSAGE_OPS`) and
 * its `args` field accepts up to 200,000 characters of user-typed text, but
 * nothing weighed it before admission - the only guard was main's untargeted
 * backstop, which is the same schema-wider-than-its-check asymmetry this
 * change set out to remove (review round 1, F8).
 *
 * Separate from `messageBudgetRefusal` because the remedy differs: a command
 * has no images to drop and cannot be split across two sends, so the advice is
 * to shorten it or send the text as a message instead.
 */
export function commandBudgetRefusal(
	command: string,
	args: string,
	budget: number = DESKTOP_MESSAGE_BUDGET_BYTES,
): string | null {
	// Both ceilings, characters first, for the same reason `messageBudgetRefusal`
	// weighs both: `args` is declared `z.string().max(DESKTOP_MESSAGE_MAX_CHARS)`,
	// so a 400,000-character paste after a slash satisfies the byte budget and is
	// still refused by the schema parse inside `requestDesktop` with "Invalid
	// desktop operation." - the exact unactionable sentence this change exists to
	// remove, left standing on the sibling op when the message path was fixed
	// (round 2, Q-7 / N1). Characters are counted in JS units because that is what
	// `z.string().max()` counts, so this check and the one it front-runs agree on
	// every input rather than only on ASCII.
	if (args.length > DESKTOP_MESSAGE_MAX_CHARS) {
		return t("ui.chat.message_budget.command_chars", {
			count: args.length,
			limit: formatNumber(DESKTOP_MESSAGE_MAX_CHARS),
		});
	}
	const target = desktopEndpoint({
		op: "sessions.command",
		sessionId: MEASUREMENT_SESSION_ID,
		requestId: MEASUREMENT_REQUEST_ID,
		command,
		args,
	});
	const total = new TextEncoder().encode(JSON.stringify(target.body)).length;
	if (total <= budget) return null;
	const [size, limit] = formatByteSizePair(total, budget);
	return t("ui.chat.message_budget.command_size", { size, limit });
}

/**
 * The refusal sentence for an over-budget agent system prompt, or null when it
 * fits.
 *
 * The budget for `legacy.agent.systemPrompt.update` was sized to its own
 * 1,000,000-character schema in round 1, but no pre-flight was added, so a
 * prompt heavy in escaped characters still reached main's backstop - and read
 * there as "Remove an image, or split the text across two messages" inside the
 * agent system-prompt editor, where none of those three things exist (round 2,
 * N4). The backstop copy is now scoped per op as well; this is the sized half,
 * which only a pre-flight can give because only here are the numbers still
 * known.
 *
 * Both ceilings, and BOTH fire on real input - the earlier claim here that a
 * character check "could never fire" inverted the common case and is why it is
 * spelled out now. For ordinary prose CHARACTERS bind first: 1,000,000 ASCII
 * characters serialize to ~1,000,020 bytes, comfortably under the 1,100,000
 * byte budget, so a 1,000,001-character paste is refused by the character cap
 * with the byte check never reached. Bytes bind on the other shape: text heavy
 * in escaped characters (NULs and control codes serialize to six bytes each),
 * where 200,000 characters is legal by count and ~1.2 MB on the wire. Neither
 * branch is dead, and an inaccurate comment about a limit is precisely how the
 * original bug survived review (`canonical-sessions-store.ts:406`).
 */
export function systemPromptBudgetRefusal(
	systemPrompt: string,
	budget: number = DESKTOP_SYSTEM_PROMPT_BUDGET_BYTES,
): string | null {
	if (systemPrompt.length > DESKTOP_SYSTEM_PROMPT_MAX_CHARS) {
		return t("ui.chat.message_budget.prompt_chars", {
			count: systemPrompt.length,
			limit: formatNumber(DESKTOP_SYSTEM_PROMPT_MAX_CHARS),
		});
	}
	const total = new TextEncoder().encode(
		JSON.stringify({ system_prompt: systemPrompt }),
	).length;
	if (total <= budget) return null;
	const [size, limit] = formatByteSizePair(total, budget);
	return t("ui.chat.message_budget.prompt_size", { size, limit });
}

/**
 * The refusal sentence for an over-budget fork message, or null when it fits.
 *
 * `sessions.fork` carries the same 200,000-character text field as
 * `sessions.message` to the same session, and round 1 moved it onto the same
 * byte budget - but nothing weighed it before the request, so its own character
 * cap still died in `requestDesktop`'s `safeParse` as a bare "Invalid desktop
 * operation." surfaced through the picker as "The fork was not created" (round
 * 2, N2).
 *
 * Its own sentence rather than `messageBudgetRefusal`'s because the remedy is
 * different again: the fork's first message is optional, so the cheapest fix is
 * to send it in the new conversation once the fork exists, and "split it across
 * two messages" describes an affordance the picker does not have.
 */
export function forkBudgetRefusal(
	message: string,
	budget: number = DESKTOP_MESSAGE_BUDGET_BYTES,
): string | null {
	if (message.length > DESKTOP_MESSAGE_MAX_CHARS) {
		return t("ui.chat.message_budget.fork_chars", {
			count: message.length,
			limit: formatNumber(DESKTOP_MESSAGE_MAX_CHARS),
		});
	}
	const target = desktopEndpoint({
		op: "sessions.fork",
		sessionId: MEASUREMENT_SESSION_ID,
		requestId: MEASUREMENT_REQUEST_ID,
		message,
		boundary: "next_safe",
	});
	const total = new TextEncoder().encode(JSON.stringify(target.body)).length;
	if (total <= budget) return null;
	const [size, limit] = formatByteSizePair(total, budget);
	return t("ui.chat.message_budget.fork_size", { size, limit });
}

/**
 * The refusal sentence for an over-budget message, or null when it fits.
 *
 * Sentences differ because the remedy differs: images can be sent separately,
 * text has to be split. All of them name what happened, what it means, and
 * what to do, in that order - `docs/branding.md` § 8. None quotes a status
 * code or an exception, because neither is something the user can act on.
 */
export function messageBudgetRefusal(
	text: string,
	images: readonly PromptWireImage[],
	budget: number = DESKTOP_MESSAGE_BUDGET_BYTES,
): string | null {
	// The CHARACTER ceiling is weighed first and separately, because it binds on
	// inputs the byte budget lets through: 400,000 characters of prose is ~400 KB
	// against an 880,000-byte budget, so the pre-flight passed it and the schema
	// parse inside `requestDesktop` refused it with "Invalid desktop operation." -
	// a sentence naming nothing actionable, for someone whose only mistake was
	// pasting a long document (review round 1, Q-2). Counted in JS characters
	// because that is what `z.string().max()` counts, so this check and the one it
	// front-runs agree on every input rather than only on ASCII.
	if (text.length > DESKTOP_MESSAGE_MAX_CHARS) {
		return t("ui.chat.message_budget.message_chars", {
			count: text.length,
			limit: formatNumber(DESKTOP_MESSAGE_MAX_CHARS),
		});
	}
	/*
	 * THE PRESS PATH SKIPS THE SERIALIZATION WHEN THE ANSWER IS ALREADY KNOWN
	 * (send smoothness, 2026-11-11). This runs between the press and the commit
	 * that paints the echo, and building the endpoint body plus a `TextEncoder`
	 * pass measured ~2-4 ms of that budget for a one-line message. A text-only
	 * body can be bounded without building it: `JSON.stringify` writes at most 6
	 * bytes per UTF-16 unit (a `\uXXXX` escape; any unescaped unit is <= 3 UTF-8
	 * bytes, a surrogate pair 4 for two units), and the rest of the body is the
	 * fixed envelope `MESSAGE_ENVELOPE_BOUND_BYTES` bounds (pinned against the real
	 * serialization by `scripts/desktop-renderer-transport.test.mjs`). Below that bound the
	 * exact count could only say "fits", so it is not computed; anything near the
	 * budget still takes the exact path.
	 */
	if (
		images.length === 0 &&
		MESSAGE_ENVELOPE_BOUND_BYTES + text.length * 6 <= budget
	)
		return null;
	const total = messageBodyBytes(text, images);
	if (total <= budget) return null;
	const textBytes = messageBodyBytes(text, []);
	const imageBytes = total - textBytes;
	// Attribute the overflow to whichever term actually DOMINATES it, not to
	// "there is at least one image". Branching on `images.length` alone told a
	// user with 950,000 chars of text and one 100-byte thumbnail to "remove an
	// image" to save "0 KB" - advice that cannot work (review round 1, F6).
	// Images stay the preferred remedy on a tie, since removing one is the
	// cheaper action than splitting prose.
	// The pair is formed against the term the sentence actually PRINTS, not
	// against `total`: this branch names the images' or the text's own size, so
	// that is the number the budget must be readably distinct from.
	if (images.length && imageBytes >= textBytes) {
		const [size, limit] = formatByteSizePair(imageBytes, budget);
		return t("ui.chat.message_budget.images_size", { size, limit });
	}
	const [size, limit] = formatByteSizePair(textBytes, budget);
	return t("ui.chat.message_budget.text_size", { size, limit });
}

/**
 * An admission seam, as `admitChatDraft` runs one.
 *
 * Spelled here beside the weigh it is wrapped with, so the two halves of "the
 * seam's answer is a payload like any other" are in one module rather than in
 * the component that happens to build the seam.
 */
export type AdmissionSeam = (sessionId: string) => Promise<string | undefined>;

/**
 * The code an over-budget composed payload carries.
 *
 * It exists so the refusal is classified by a FACT rather than by a sentence:
 * the store's `isRefusedBeforeAdmission` reads codes, and a bare
 * `UserFacingError` with none is classed "unknown outcome" - which would say the
 * app cannot tell whether the message went, latch a claim on the row and offer a
 * Retry that re-posts the same over-budget bytes. Nothing was admitted here and
 * the app knows it (`budgetCheckedSeam`'s own note).
 */
export const MESSAGE_BUDGET_CODE = "message_budget";

/**
 * The press's budget rule, applied to the seam's answer.
 *
 * WHY THE ANSWER IS WEIGHED AT ALL. The press weighs `content` before it admits
 * anything (`chat-page.tsx`), and that was the whole payload while the composer
 * composed the `$skill` block ahead of the press. The block now travels through
 * the seam instead - the typed line is what the press carries, and the seam's
 * answer is what the owner receives - so the string that reaches the wire is no
 * longer the string that was weighed. A skill body is arbitrary length (a
 * SKILL.md plus whatever reference files it names), so a message that passed at
 * the press could still be refused by the transport AFTER the row was painted
 * and the box cleared. Weighing the seam's answer puts the refusal back where
 * the remedy is: the box still holds the message and the sentence names what to
 * cut.
 *
 * A THROW RATHER THAN A SENTENCE, because this runs inside the store's own
 * admission: `admitChatDraft` runs the seam before the wire, so a
 * `UserFacingError` from here is "nothing was admitted" - the store classifies
 * it `not_sent`, writes that sentence on the failure row and hands the payload
 * back to the composer, which is the outcome an over-budget press already got.
 *
 * `undefined` in, `undefined` out: a host that offers no seam keeps its own
 * pre-seam behaviour untouched, because there is nothing to weigh.
 */
export function budgetCheckedSeam(
	seam: AdmissionSeam | undefined,
	images: readonly PromptWireImage[],
): AdmissionSeam | undefined {
	if (!seam) return undefined;
	return async (sessionId) => {
		const rendered = await seam(sessionId);
		if (rendered === undefined) return undefined;
		// A copy because `messageBudgetRefusal` takes the wire images to weigh them
		// with the text, and its own callers all own their array.
		const refusal = messageBudgetRefusal(rendered, [...images]);
		if (refusal) throw new UserFacingError(refusal, MESSAGE_BUDGET_CODE);
		return rendered;
	};
}
