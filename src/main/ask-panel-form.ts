import { randomUUID } from "node:crypto";
import { currentLocale, t } from "../i18n/index";
import {
	type AskAnswerHost,
	type FrozenAskAnswer,
	askSessionLabel,
	freezeAskAnswer,
	sheetText,
} from "./ask-attest";

/**
 * Main's JS-off form contract. This module deliberately has no Electron, IPC,
 * dialler or forwarder: successfully decoding a POST is NOT consent. A future
 * owner must prove that this exact inert document was displayed on a private
 * native child and that submission came through that child before committing.
 */
export const ASK_PANEL_DOCUMENT = "lop-ask-panel://answer/form";
export const ASK_PANEL_SUBMIT = "lop-ask-panel://answer/submit";
/** Apply as a Response header; `frame-ancestors` is ignored in a meta tag. */
export const ASK_PANEL_CSP = `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action ${ASK_PANEL_SUBMIT}`;
const INVISIBLE = /[\p{Cs}\p{Default_Ignorable_Code_Point}]/u;
const FORM_CONTENT_TYPE =
	/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i;

type AskPanelAddress = Pick<FrozenAskAnswer, "askId" | "sessionId">;
type ReadHost = Pick<AskAnswerHost, "readAsks" | "readSessions" | "nowMs">;
type Option = Readonly<{ label: string; description: string }>;
type PanelSnapshot = Readonly<
	AskPanelAddress & {
		createdAtMs: number;
		expiresAtMs: number;
		questionId: string;
		question: string;
		options: readonly Option[];
		multi: boolean;
		cwd: string;
		title: string;
		agent: string;
	}
>;

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

// The visible words and the recorded words must agree. The existing sheet's
// flattening rule is a reject boundary here, not permission to send unseen bytes.
function exactVisible(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		!INVISIBLE.test(value) &&
		sheetText(value) === value
	);
}

/** Read only the initial one-question, choice-only subset of main's canonical reads. */
async function readSnapshot(
	{ readAsks, readSessions, nowMs = Date.now }: ReadHost,
	{ askId, sessionId }: AskPanelAddress,
): Promise<PanelSnapshot | null> {
	const [asks, sessions] = await Promise.all([readAsks(), readSessions()]);
	if (
		!(
			asks.status >= 200 &&
			asks.status < 300 &&
			sessions.status >= 200 &&
			sessions.status < 300
		)
	)
		return null;
	// The sheet helper takes the first match. Check uniqueness before reducing
	// the rows to a label, or a duplicate can disappear from the POST recheck.
	const sessionRows = record(record(sessions.body)?.result)?.sessions;
	if (
		!Array.isArray(sessionRows) ||
		sessionRows.filter((row) => record(row)?.id === sessionId).length !== 1
	)
		return null;
	const session = askSessionLabel(sessions.body, sessionId);
	if (!session) return null;
	const rows = record(record(asks.body)?.result)?.asks;
	if (!Array.isArray(rows) || !exactVisible(askId) || !exactVisible(sessionId))
		return null;
	const matching = rows
		.map(record)
		.filter((row) => row?.ask_id === askId && row.session_id === sessionId);
	if (matching.length !== 1) return null;
	const row = matching[0];
	if (
		!row ||
		row.status !== "open" ||
		row.delivered !== false ||
		(row.question_id !== undefined && row.question_id !== "") ||
		row.bridge !== undefined ||
		row.relay !== undefined ||
		row.attachments !== undefined ||
		// A context update can qualify a question; this document doesn't render
		// updates or images. Do not silently approve a reduced view of those asks.
		row.context !== undefined ||
		row.context_dropped !== undefined ||
		(row.cwd !== undefined && row.cwd !== "" && !exactVisible(row.cwd)) ||
		typeof row.created_at !== "number" ||
		!Number.isSafeInteger(row.created_at) ||
		typeof row.expires_at !== "number" ||
		!Number.isSafeInteger(row.expires_at) ||
		!(row.expires_at > nowMs() && row.expires_at > row.created_at) ||
		!Array.isArray(row.questions) ||
		row.questions.length !== 1
	)
		return null;
	const q = record(row.questions[0]);
	if (
		!q ||
		!exactVisible(q.id) ||
		Object.hasOwn(Object.prototype, q.id) ||
		!exactVisible(q.question) ||
		q.secret !== false ||
		q.human_required === true ||
		(q.question_id !== undefined && q.question_id !== "") ||
		q.bridge !== undefined ||
		q.site !== undefined ||
		q.command !== undefined ||
		typeof q.multi !== "boolean" ||
		!Array.isArray(q.options) ||
		q.options.length < 2 // The core ask model requires a genuine choice.
	)
		return null;
	const options: Option[] = [];
	const labels = new Set<string>();
	for (const item of q.options) {
		const option = record(item);
		if (!option || !exactVisible(option.label) || labels.has(option.label))
			return null;
		const description = option.description ?? "";
		if (description !== "" && !exactVisible(description)) return null;
		labels.add(option.label);
		options.push(Object.freeze({ label: option.label, description }));
	}
	return Object.freeze({
		askId,
		sessionId,
		createdAtMs: row.created_at,
		expiresAtMs: row.expires_at,
		questionId: q.id,
		question: q.question,
		options: Object.freeze(options),
		multi: q.multi,
		cwd: typeof row.cwd === "string" ? row.cwd : "",
		title: sheetText(session.title),
		agent: sheetText(session.agent),
	});
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

/** A per-document, one-shot lease; both the pixels and indices close over `shown`. */
export async function createAskPanelForm(
	host: ReadHost,
	address: AskPanelAddress,
) {
	const reread = (id: AskPanelAddress) =>
		readSnapshot(host, id).catch(() => null);
	const shown = await reread(address);
	if (!shown) return null;
	const nonce = randomUUID();
	const revision = JSON.stringify(shown);
	const controls = shown.options
		.map(({ label, description }, index) => {
			const text = `<bdi>${escapeHtml(label)}</bdi>`;
			const details = description
				? `<p dir="auto">${escapeHtml(description)}</p>`
				: "";
			return `<div><label><input type="${shown.multi ? "checkbox" : "radio"}" name="choice" value="${index}">${text}</label>${details}</div>`;
		})
		.join("");
	const title = t("ui.chat.ask_attest.sheet.message_respond");
	const conversation = shown.title
		? t("ui.chat.ask_attest.sheet.conversation", {
				title: shown.title,
				session: shown.sessionId,
			})
		: t("ui.chat.ask_attest.sheet.conversation_untitled", {
				session: shown.sessionId,
			});
	const agent = shown.agent
		? `<p dir="auto">${escapeHtml(t("ui.chat.ask_attest.sheet.agent", { agent: shown.agent }))}</p>`
		: "";
	const cwd = shown.cwd
		? `<p><code dir="auto">${escapeHtml(shown.cwd)}</code></p>`
		: "";
	const html = `<!doctype html><html lang="${escapeHtml(currentLocale())}"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><p dir="auto">${escapeHtml(conversation)}</p>${agent}${cwd}<form action="${ASK_PANEL_SUBMIT}" method="post" accept-charset="UTF-8"><input type="hidden" name="nonce" value="${nonce}"><fieldset><legend dir="auto">${escapeHtml(shown.question)}</legend>${controls}</fieldset><button type="submit">${escapeHtml(t("ui.chat.asks.send_answer"))}</button></form></body></html>`;
	const largestForm = new URLSearchParams([["nonce", nonce]]);
	shown.options.forEach((_, index) =>
		largestForm.append("choice", String(index)),
	);
	const maxBytes = largestForm.toString().length;
	let used = false;
	return Object.freeze({
		html,
		/** Not an authority check: the eventual native owner must admit the POST first. */
		async consume(request: Request): Promise<FrozenAskAnswer | null> {
			if (used || request.url !== ASK_PANEL_SUBMIT || request.method !== "POST")
				return null;
			// Reserve before the first await. A malformed, stale or overlapping POST
			// can never use this same document's lease a second time.
			used = true;
			const contentType = request.headers.get("content-type") ?? "";
			if (!FORM_CONTENT_TYPE.test(contentType)) return null;
			const fields = await readFields(request, maxBytes).catch(() => null);
			if (
				!fields ||
				fields.getAll("nonce").length !== 1 ||
				fields.get("nonce") !== nonce ||
				[...fields.keys()].some((key) => key !== "nonce" && key !== "choice")
			)
				return null;
			const indices = fields.getAll("choice");
			const choices = indices.map(Number);
			// Native form order is document order. Enforce it as well as range so
			// alternate spellings, duplicate selections and reverse order fail closed.
			if (
				choices.length === 0 ||
				(!shown.multi && choices.length !== 1) ||
				choices.some(
					(index, i) =>
						String(index) !== indices[i] ||
						!Number.isSafeInteger(index) ||
						index < 0 ||
						index >= shown.options.length ||
						(i > 0 && index <= choices[i - 1]),
				)
			)
				return null;
			const fresh = await reread(shown);
			if (!fresh || JSON.stringify(fresh) !== revision) return null;
			return freezeAskAnswer({
				sessionId: shown.sessionId,
				askId: shown.askId,
				answers: {
					[shown.questionId]: choices.map(
						(index) => shown.options[index].label,
					),
				},
			});
		},
	});
}

/** The largest legal POST is exactly the URL-encoded nonce plus every index. */
async function readFields(
	request: Request,
	limit: number,
): Promise<URLSearchParams | null> {
	const reader = request.body?.getReader();
	if (!reader) return null;
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let payload = "";
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) {
				// A producer doesn't get to keep the lease pending via its cancel hook.
				void reader.cancel().catch(() => {});
				return null;
			}
			payload += decoder.decode(value, { stream: true });
		}
		payload += decoder.decode();
		const parsed = new URLSearchParams(payload);
		return parsed.toString() === payload ? parsed : null;
	} finally {
		reader.releaseLock();
	}
}
