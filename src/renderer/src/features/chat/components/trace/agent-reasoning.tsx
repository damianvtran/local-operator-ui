/**
 * Internal reasoning — the fifth and least prominent tier of § 7.
 *
 * "This is the agent talking to itself, and showing it at prose weight is
 * the single biggest reason the app reads as technical." So the content sits
 * behind a quiet disclosure, closed by default.
 *
 * A `showAgentReasoning` preference used to hide this row entirely (default
 * off). It was removed with its Settings switch, which changed nothing in the
 * shipped app: the canonical transcript has no reasoning record kind, and this
 * component's callers (`message-item`, `message-paper`) are reachable only
 * from Storybook. Rendering the disclosure there keeps the reasoning stories
 * meaningful; a canonical reasoning row would need its own design pass.
 *
 * Covers all three reasoning carriers: the `thinking` field, and `plan` /
 * `reflection` turns. The label is call-site chosen so a reflection turn can
 * read "Reasoning" while a thinking field on an answer reads "Thinking" — but
 * the default is a CATALOGUE KEY, not a word: a caller that passes no label used
 * to paint English `Reasoning` in every language (S18d).
 *
 * It uses the same trailing disclosure mark as actions, with no reserved glyph.
 */

import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	MarkdownRenderer,
	type MarkdownStyleProps,
} from "../markdown-renderer";
import { CalmReceiptDisclosure } from "./calm-receipt-disclosure";
import { formatDuration } from "./tool-row-model";

/*
 * The reasoning block's style, hoisted for the same reason as the transcript
 * row's (`canonical-transcript.tsx`): an inline object defeats `MarkdownRenderer`'s
 * memo, and every commit re-parsed this block's markdown (remote-lag close-out).
 */
const REASONING_BODY_STYLE: MarkdownStyleProps = {
	fontSize: "var(--text-body-sm)",
	lineHeight: "var(--text-body-sm--line-height)",
};

export type AgentReasoningProps = {
	/** Trigger label of the disclosure. */
	label?: string;
	/** The reasoning text. Empty or absent renders nothing. */
	content?: string;
	/**
	 * How long the thinking took, when the record carries one.
	 *
	 * §E4's whole point for a COLLAPSED line: `Thought for 12s` says something on
	 * its own, while a bare `Thought` says only that there was some. A live turn has
	 * no duration yet and passes nothing, which is the spec's `Thinking…` state.
	 *
	 * No call site supplies one today: the canonical record's `thinking` field
	 * carries the text and no clock, so the "for Ns" half is only reachable once a
	 * record reports one. Named on the PR rather than faked with a re-render timer,
	 * which would report the time the row has been MOUNTED as the time the agent
	 * thought.
	 */
	durationS?: number | null;
};

export const AgentReasoning = ({
	label,
	content,
	durationS = null,
}: AgentReasoningProps) => {
	/*
	 * The row subscribes to the active locale rather than reading it once: the
	 * language picker repaints the transcript in place, and this label is one of
	 * the few strings on the rail whose words come from a table.
	 */
	useI18nLocale();
	if (!content) {
		return null;
	}

	// The default label is looked up at RENDER, never captured in the signature:
	// a default parameter is evaluated once per call but from a literal, which is
	// exactly the English-everywhere defect S18d removed.
	const shownLabel = label ?? t("ui.chat.trace.reasoning.label");

	return (
		<CalmReceiptDisclosure
			label={
				durationS !== null
					? t("ui.chat.trace.reasoning.with_duration", {
							label: shownLabel,
							duration: formatDuration(durationS),
						})
					: shownLabel
			}
		>
			{/* The expanded reasoning still sits below the answer's reading weight. */}
			<div className={cn("rounded-md bg-sunken p-3")}>
				<MarkdownRenderer
					content={content}
					className="[--md-ink:var(--lo-ink-muted)]"
					styleProps={REASONING_BODY_STYLE}
				/>
			</div>
		</CalmReceiptDisclosure>
	);
};
