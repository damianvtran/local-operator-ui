import type { Meta, StoryObj } from "@storybook/react";
import { fn } from "@storybook/test";
import { useEffect, useRef, useState } from "react";
import "../../../../styles/index.css";
import { type AskDraft, askQueueView } from "../../ask-queue";
import { registerComposerFocus } from "../../composer-field";
import { AskBar } from "./ask-bar";

const STORY_SESSION_ID = "story-ask-bar-keyboard";

const meta: Meta = {
	title: "Chat/Asks/Ask bar",
	parameters: { layout: "fullscreen" },
};
export default meta;

const { rows } = askQueueView({
	asks_open: 1,
	asks: [
		{
			ask_id: "summary",
			status: "open",
			questions: [
				{
					id: "sections",
					question: "Which sections should the weekly summary include?",
					multi: true,
					options: [{ label: "Progress" }, { label: "Open questions" }],
				},
				{
					id: "format",
					question: "How should I format it?",
					recommended: 0,
					options: [{ label: "Bullet points" }, { label: "Short paragraphs" }],
				},
			],
		},
	],
});
const answer = fn();

function KeyboardBar() {
	const [expanded, setExpanded] = useState(true);
	const [draft, setDraft] = useState<AskDraft>({});
	const composerRef = useRef<HTMLTextAreaElement | null>(null);

	useEffect(
		() =>
			registerComposerFocus(
				() => composerRef.current?.focus(),
				() => composerRef.current,
				STORY_SESSION_ID,
			),
		[],
	);

	return (
		<div className="mx-auto flex min-h-screen max-w-2xl flex-col justify-end gap-2 bg-canvas p-4">
			<AskBar
				sessionId={STORY_SESSION_ID}
				openRows={rows}
				expanded={expanded}
				onSetExpanded={setExpanded}
				drafts={{ summary: draft }}
				onDraftChange={(_, next) => setDraft(next)}
				onAnswer={answer}
			/>
			{/* A sibling editor exercises the paired-composer boundary without mounting a live session. */}
			<textarea
				ref={composerRef}
				aria-label="Draft message"
				className="rounded-md bg-surface p-3 text-ink"
			/>
		</div>
	);
}

export const KeyboardChoices: StoryObj = { render: () => <KeyboardBar /> };
