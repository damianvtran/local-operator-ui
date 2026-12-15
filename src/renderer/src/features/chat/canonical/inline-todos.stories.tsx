import type { Meta, StoryObj } from "@storybook/react";
import { useMemo, useRef, useState } from "react";
import "../../../styles/index.css";
import type { CanonicalFrontendState } from "../../../../../shared/desktop-session-contract";
import { CanonicalTranscript } from "./canonical-transcript";
import {
	EMPTY_TRANSCRIPT,
	applyEvent,
	applyHistoryPage,
} from "./transcript-reducer";

const meta: Meta = {
	title: "Chat/Inline Todos",
	parameters: { layout: "fullscreen" },
};
export default meta;
type Story = StoryObj;

type Stage =
	| "Before"
	| "Add"
	| "Change"
	| "Same"
	| "Live"
	| "Update"
	| "Settled"
	| "Next"
	| "Sections"
	| "Paused"
	| "Parallel";
const steps = [
	"Map sidebar groups and scroll boundaries",
	"Keep the active section heading in view",
	"Show when a conversation above needs attention",
	"Check compact layouts, keyboard navigation and reduced motion",
	"Review the changes and verify the release",
];
const sections = [
	{
		phase: "Discovery",
		items: [steps[0], "Check the fade at both edges", "Trace unread counts"],
	},
	{
		phase: "Sidebar",
		items: [
			steps[1],
			steps[2],
			"Rework the scroll track",
			"Keep section links keyboard accessible",
		],
	},
	{
		phase: "Verification",
		items: [
			steps[3],
			"Test on a second display",
			"Check the high contrast themes",
			"Capture light and dark examples",
			steps[4],
		],
	},
];

// Feed the same two channels as ChatContent. Keep the fixture independent of
// the projection so it can also be mounted on the pre-change transcript.
function scenario(stage: Stage, start: number) {
	let transcript = EMPTY_TRANSCRIPT;
	let stamp = start;
	const event = (frame: Parameters<typeof applyEvent>[1]) => {
		transcript = applyEvent(transcript, frame, stamp);
		stamp += 2_000;
	};
	const message = (role: string, id: string, text: string) => {
		const message = {
			role,
			id,
			content: [{ type: "text", text }],
			tool_calls: [],
		};
		event({ type: "message_start", message });
		event({ type: "message_end", message });
	};
	const tool = (
		id: string,
		name: string,
		args: Record<string, unknown>,
		intent: string,
		result?: string,
	) => {
		const call = { tool_call_id: id, tool_name: name };
		event({ type: "tool_execution_start", ...call, args, intent });
		if (result)
			event({
				type: "tool_execution_end",
				...call,
				result: { content: [{ type: "text", text: result }] },
				is_error: false,
			});
	};
	const grouped = stage === "Sections";
	const parallel = stage === "Parallel";
	const extra = "Document the interaction";
	const tasks = parallel ? [...steps, extra] : steps;
	const paused = stage === "Paused";
	const finished = stage === "Settled" || stage === "Next" || paused;
	const updated = stage === "Update" || finished || parallel;
	message(
		"user",
		"request",
		"Can you keep the current sidebar heading visible as I scroll? I’d also like a subtle hint when a conversation above me needs attention.",
	);
	if (stage === "Before") return { transcript, waiting: true };
	tool(
		"plan",
		"todo",
		{ op: "init", ...(grouped ? { phases: sections } : { items: tasks }) },
		"Planning the sidebar changes",
		grouped
			? "Todo list initialized with 12 item(s) across 3 phase(s)."
			: `Todo list initialized with ${tasks.length} item(s).`,
	);
	tool(
		"read",
		"read",
		{ path: "src/sidebar.tsx" },
		"Checking scroll boundaries",
		"The section heading shares the scroll container.",
	);
	const done = grouped ? sections[0].items : [steps[0]];
	tool(
		"discovery",
		"todo",
		{ op: "done", items: [...done] },
		"Finishing discovery",
		`Marked done: ${done.join(", ")}`,
	);
	const blocked = "Test on a second display";
	const reason = "Waiting for the external display to reconnect.";
	const dropped = "Rework the scroll track";
	if (grouped) {
		tool(
			"block",
			"todo",
			{ op: "block", items: [blocked], reason },
			"Recording a display check",
			`Blocked: ${blocked} — reason: ${reason}`,
		);
		tool(
			"drop",
			"todo",
			{ op: "drop", items: [dropped] },
			"Keeping the native scroll track",
			`Dropped: ${dropped}`,
		);
	}
	// Keep the same work slot and pending spinner. Same rebuilds the complete
	// Change payload with fresh object identities, just like a fresh snapshot.
	const added = stage === "Add" || stage === "Change" || stage === "Same";
	if (added) {
		tool(
			"add",
			"todo",
			{ op: "add", items: [extra] },
			"Updating the checklist",
			`Added: ${extra}`,
		);
		if (stage !== "Add") {
			done.push(extra);
			tool(
				"documented",
				"todo",
				{ op: "done", items: [extra] },
				"Recording the interaction",
				`Marked done: ${extra}`,
			);
		}
	}
	tool(
		"edit",
		"edit",
		{ path: "src/sidebar.tsx" },
		"Aligning sticky headings with the scroll fade",
		updated ? "Updated sidebar headings." : undefined,
	);
	if (updated) {
		done.push(steps[1]);
		tool(
			"progress",
			"todo",
			{ op: "done", items: [steps[1]] },
			"Updating the checklist",
			`Marked done: ${steps[1]}`,
		);
		if (parallel)
			tool(
				"start",
				"todo",
				{ op: "start", items: tasks.slice(2, 4) },
				"Tracking parallel work",
				"Tracking two active items.",
			);
		message(
			"assistant",
			"note",
			"The heading now stays above the fade. I’ll check the offscreen indicator next.",
		);
		if (parallel) {
			transcript = applyHistoryPage(transcript, {
				entries: [
					{
						id: "peer",
						ts: stamp / 1000,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "peer_message",
							details: {
								body: "I have the narrow layout open. I’ll check the tab order next.",
								sender: { conversation_name: "Sidebar reviewer", pid: "48210" },
							},
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			});
		} else
			tool(
				"test",
				"bash",
				{ command: "pnpm test:sidebar" },
				"Checking the attention indicator",
				finished ? "All checks passed." : undefined,
			);
	}
	if (finished) {
		const remaining = paused ? steps.slice(2, 3) : steps.slice(2);
		done.push(...remaining);
		tool(
			"close",
			"todo",
			{ op: "done", items: remaining },
			"Finishing the checklist",
			`Marked done: ${remaining.join(", ")}`,
		);
		message(
			"assistant",
			"answer",
			paused
				? "The sticky headings and attention indicator are in place. I paused before checking the compact layout and preparing the release."
				: "The active section now stays visible. An arrow appears when a conversation above needs your attention.",
		);
	}
	if (stage === "Next")
		message(
			"user",
			"follow-up",
			"Does that work with keyboard navigation too?",
		);
	const todos = (
		grouped
			? sections
			: [{ phase: "Todos", items: added ? [...tasks, extra] : tasks }]
	).map(({ phase, items }) => ({
		name: phase,
		items: items.map((text) => {
			if (parallel && tasks.slice(2, 4).includes(text))
				return { text, status: "pending", active: true };
			if (text === blocked) return { text, status: "blocked", reason };
			if (text === dropped) return { text, status: "dropped" };
			return { text, status: done.includes(text) ? "done" : "pending" };
		}),
	}));
	const waiting = stage !== "Settled" && !paused;
	const frontend: Partial<CanonicalFrontendState> = {
		todos,
		streaming: waiting,
		activity_phase: waiting ? "thinking" : "idle",
	};
	return { transcript, waiting, frontend: frontend as CanonicalFrontendState };
}

function Frame({
	initial = "Live",
	narrow,
	controls,
}: { initial?: Stage; narrow?: boolean; controls?: boolean }) {
	const pane = useRef<HTMLDivElement>(null);
	const [stage, setStage] = useState(initial);
	const [start] = useState(() => Date.now() - 90_000);
	const view = useMemo(() => scenario(stage, start), [stage, start]);
	return (
		<div
			className="mx-auto flex h-dvh min-h-0 flex-col bg-canvas text-ink"
			style={{ maxWidth: narrow ? 320 : undefined }}
		>
			{controls && (
				<div className="flex flex-wrap gap-2 p-2">
					{(
						[
							"Before",
							"Live",
							"Add",
							"Change",
							"Same",
							"Update",
							"Settled",
							"Next",
							"Paused",
							"Parallel",
							"Sections",
						] as const
					).map((label) => (
						<button
							type="button"
							className="rounded-md px-2 py-1 text-body-sm hover:bg-row-hover aria-pressed:bg-row-selected"
							key={label}
							aria-pressed={label === stage}
							onClick={() => setStage(label)}
						>
							{label}
						</button>
					))}
				</div>
			)}
			<div className="flex min-h-0 flex-1 flex-col">
				<CanonicalTranscript
					{...view}
					gate={null}
					starting={false}
					loadingOlder={false}
					onLoadOlder={async () => true}
					containerRef={pane}
					isSmallView={Boolean(narrow)}
					status="live"
					failure={null}
					awaitingHydration={false}
					onReconnect={() => {}}
				/>
			</div>
		</div>
	);
}

export const Live: Story = { render: () => <Frame /> };
export const Sections: Story = { render: () => <Frame initial="Sections" /> };
export const Narrow: Story = {
	render: () => <Frame initial="Sections" narrow />,
};
export const Settled: Story = { render: () => <Frame initial="Settled" /> };
export const Paused: Story = { render: () => <Frame initial="Paused" /> };
export const PausedNarrow: Story = {
	render: () => <Frame initial="Paused" narrow />,
};
export const Parallel: Story = { render: () => <Frame initial="Parallel" /> };
export const Lifecycle: Story = { render: () => <Frame controls /> };
export const Motion: Story = {
	render: () => <Frame initial="Before" controls />,
};
