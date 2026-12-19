/**
 * What a transcript row hands the clipboard, and which rows own a copy
 * affordance of their own.
 *
 * One module rather than logic inside the menu component, for
 * `message-actions.ts`'s reason: "which rows offer copy" and "what copy writes"
 * are rules with a right answer, and a frame can only show the row it DOES
 * paint, never its absence on the rows that must not have one. The desktop
 * suite asserts these directly (`scripts/transcript-copy-affordances.test.mjs`).
 *
 * TWO PAYLOADS PER ROW, deliberately:
 *
 * - `copyTextForRecord` is the PLAIN TEXT the reader can see: markdown
 *   delimiters are dropped (fence markers, heading hashes and emphasis) while
 *   list structure is kept as markers and indentation, and a reply-quoted turn
 *   copies the reply rather than the `<reply-to>` transport markup. It never
 *   derives from `innerText` - the record is the subject, and a windowed row's
 *   DOM is not.
 * - `copyMarkdownForRecord` is the ORIGINAL source where one exists, because
 *   code fences, lists and headings are the value a markdown reader pastes into
 *   a document. It is never derived from `innerText`: that loses fences and
 *   turns a list into prose.
 *
 * A `$skill` USER TURN IS READ THROUGH `displayTextOf` FIRST, exactly as the
 * row paints it. A payload is either the legacy expanded header + SKILL.md body
 * + typed request, or the typed text in front of an `<operator-skills>` tail
 * block; both clipboard forms must be the typed line the reader sees, not the
 * wall of instructions the bubble already hides (`skill-row.ts`).
 *
 * TOOL ROWS have no markdown payload of their own, so both forms carry a fenced
 * block - the row's name, the call's identity/command, and its output - which
 * is what makes the pasted text recognisable as a ledger row rather than a
 * loose paragraph.
 */

import { t } from "@shared/i18n";
import { askPaintableAnswers } from "../ask-public-answers";
import { askResponseSummary, askTimeoutSummary } from "../ask-queue";
import { summaryFromArgs } from "../components/trace/tool-row-model";
import { markdownToText } from "../utils/markdown-to-text";
import {
	parseInlineReplies,
	parseReplies,
	stripInlineReplies,
} from "../utils/reply-utils";
import { noticeText } from "./notice-copy";
import { displayTextOf } from "./skill-row";
import type { TranscriptRecord } from "./transcript-reducer";
import { transferNoticeText } from "./transfer-notice-model";

/** The row's output without the newline its transport always leaves. */
const TRAILING_WHITESPACE = /\s+$/;

/** The unit of a fold header that Copy text hands over. */
export type CopyableGroupSummary = { units: readonly string[] };

/**
 * Whether this row is MESSAGE-level and therefore owns the trailing gutter
 * affordance. Tool rows, fold headers, receipts and every other record kind are
 * readable lines with a context menu but no per-row control: a control on every
 * ledger line is the chrome the redesign removed.
 */
export function transcriptRowActions(record: TranscriptRecord): boolean {
	return record.kind === "user" || record.kind === "assistant";
}

/**
 * The typed line a persisted user turn stands for, before `parseReplies`.
 *
 * A skill payload is read back to the line the composer sent (`skill-row.ts`),
 * in either shape: the legacy tag's `invocation` attribute, or the new block
 * that is stripped off the tail. Every other record is its own text. The reply
 * prefix is dropped later, so a skill turn that was itself a reply keeps the
 * same split every turn gets.
 */
function visibleSourceFor(record: TranscriptRecord): string {
	if (record.kind !== "user" && record.kind !== "assistant") return "";
	return displayTextOf(record.text);
}

/** The row's name and command, in the ledger's own vocabulary. */
function toolHeadline(
	record: Extract<TranscriptRecord, { kind: "tool" }>,
): string {
	const summary = summaryFromArgs(record.toolName, record.args);
	return summary ? `${record.toolName} · ${summary}` : record.toolName;
}

/** A tool row's output, when it produced one, without trailing blank lines. */
function toolOutput(
	record: Extract<TranscriptRecord, { kind: "tool" }>,
): string {
	return (record.output ?? "").replace(TRAILING_WHITESPACE, "");
}

/** The plain-text form of a tool row: the head line, then its output. */
function toolText(record: Extract<TranscriptRecord, { kind: "tool" }>): string {
	const output = toolOutput(record);
	return output.length > 0
		? `${toolHeadline(record)}\n\n${output}`
		: toolHeadline(record);
}

/** The same facts as one fenced block, so a paste keeps its machine register. */
function toolMarkdown(
	record: Extract<TranscriptRecord, { kind: "tool" }>,
): string {
	const output = toolOutput(record);
	const body = [`# ${toolHeadline(record)}`, output]
		.filter(Boolean)
		.join("\n\n");
	return `\`\`\`text\n${body}\n\`\`\``;
}

/**
 * Extract the visible source of a user turn for clipboard copy: strip inline
 * `<reply-to>` blocks (leaving code fences/spans intact), falling back to the
 * quoted text joined by blank lines only for quote-only turns.
 */
function userCopySourceFor(source: string): string {
	const stripped = stripInlineReplies(source);
	if (stripped.length > 0) return stripped;
	return parseInlineReplies(source)
		.filter((segment) => segment.kind === "quote")
		.map((segment) => segment.text)
		.filter(Boolean)
		.join("\n\n");
}

/**
 * The visible words of a row, as plain text.
 *
 * A record kind this switch does not know fails the declared `string` return,
 * so a new row cannot silently copy nothing.
 */
export function copyTextForRecord(record: TranscriptRecord): string {
	switch (record.kind) {
		case "user":
			return markdownToText(userCopySourceFor(visibleSourceFor(record)));
		case "assistant":
			return markdownToText(
				parseReplies(visibleSourceFor(record)).remainingContent,
			);
		case "tool":
			return toolText(record);
		case "custom":
			// The transfer notice's words are resolved at render, so copy resolves
			// them the same way rather than copying the model-facing source.
			if (record.transferNotice)
				return transferNoticeText(record.transferNotice);
			return [record.headline, record.detail].filter(Boolean).join("\n\n");
		case "peer":
			return record.body;
		case "notice":
			// Resolved now, not read from state: what lands on the clipboard is
			// what the row currently says, in the current language.
			return noticeText(record);
		case "wake":
		case "compaction":
			return record.text;
		case "ask_response": {
			/*
			 * A dismissal has no answers to list; the harness renders it as one
			 * sentence for the same reason (`asks/render.py` refuses to pass a
			 * dismissed ask through the answer report).
			 */
			if (record.status === "dismissed") return askResponseSummary(record);
			const publicAnswers = askPaintableAnswers(
				record.questions,
				record.answers,
			);
			const answered = record.questions.flatMap((question) => {
				const answers = publicAnswers[question.id] ?? [];
				return [
					question.question,
					answers.length > 0
						? answers.join(", ")
						: t("ui.chat.canonical.transcript.no_answer_given"),
				].join("\n");
			});
			return [askResponseSummary(record), ...answered]
				.filter(Boolean)
				.join("\n\n");
		}
		case "ask_timeout": {
			const questions = (record.questions ?? [])
				.map((question) => question.question)
				.filter(Boolean);
			return [...questions, askTimeoutSummary(record)]
				.filter(Boolean)
				.join("\n\n");
		}
		case "supplement":
			return record.files.map((file) => file.path).join("\n");
		case "collapsed_segment":
			return "";
	}
}

/** The original markdown/source form of a row, where the row has one. */
export function copyMarkdownForRecord(record: TranscriptRecord): string {
	switch (record.kind) {
		case "user":
			return userCopySourceFor(visibleSourceFor(record));
		case "assistant":
			/*
			 * The raw source, not the rendered text: a fence, a list and a table
			 * survive here and do not survive an `innerText` read. The
			 * `<reply-to>` prefix is transport, not markdown the reader wrote, so
			 * it is dropped for the same reason the visible half drops it. A skill
			 * payload is read back to the typed line first, so markdown does not
			 * smuggle the expanded SKILL.md past the row's own gate.
			 */
			return parseReplies(visibleSourceFor(record)).remainingContent;
		case "tool":
			return toolMarkdown(record);
		default:
			/*
			 * Receipts, wakes, notices, asks and supplement rows have no
			 * markdown source on the record; their visible sentence IS the
			 * source. Keeping one fallback here is what stops a second
			 * rendering-shaped copy path from growing per kind.
			 */
			return copyTextForRecord(record);
	}
}

/** A fold header's summary line, as the header paints it. */
export function copyTextForGroup(summary: CopyableGroupSummary): string {
	return summary.units.join(" · ").trim();
}

/** A fold summary carries no markdown; its sentence is already the source. */
export function copyMarkdownForGroup(summary: CopyableGroupSummary): string {
	return copyTextForGroup(summary);
}
