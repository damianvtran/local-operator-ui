/**
 * The same conversation with and without queued sends. The message, quote,
 * timestamp and following answer must occupy the same space in both frames.
 */
import type { Meta, StoryObj } from "@storybook/react";
import { useRef } from "react";
import "../../../styles/index.css";
import type {
	CanonicalFrontendState,
	DesktopHistoryPage,
} from "../../../../../shared/desktop-session-contract";
import { CanonicalTranscript } from "./canonical-transcript";
import {
	EMPTY_TRANSCRIPT,
	type TranscriptState,
	applyHistoryPage,
} from "./transcript-reducer";

/**
 * One instant for every frame, so the frames are byte-reproducible.
 *
 * In SECONDS, because that is what a durable history entry carries: the reducer
 * multiplies by 1000 (`Math.round((entry.ts ?? 0) * 1000)`), and a millisecond
 * literal here renders as a year in the tens of thousands.
 */
const TS = 1_760_000_000;

/**
 * The reader's pane height, pinned (the transcript's own stories use the same
 * measured 685px at 1380x900): an unpinned height would grow the capture and
 * show a state no reader can be in.
 */
const PANE = 685;

type Entry = DesktopHistoryPage["entries"][number];

const entry = (
	id: string,
	ts: number,
	payload: Record<string, unknown>,
): Entry => ({ id, ts, type: "message", payload });

const question = (id: string, text: string, ts = TS): Entry =>
	entry(id, ts, {
		kind: "message",
		role: "user",
		content: [{ text }],
	});

const answer = (id: string, text: string, ts = TS + 30): Entry =>
	entry(id, ts, {
		kind: "message",
		role: "assistant",
		content: [{ text }],
		stop_reason: "stop",
	});

const transcriptOf = (entries: Entry[]): TranscriptState =>
	applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries,
		has_more: false,
		cursor_missing: false,
	});

/**
 * A frame carrying only what this surface reads: a session id, the live flag,
 * and the owner's waiting list. The shape is the contract's; the cast is the
 * stories' idiom for a frame built field by field.
 */
const frameOf = (queued: string[]): CanonicalFrontendState =>
	({
		session_id: "story-busy-wait",
		streaming: true,
		queued_steering: queued.map((id) => ({
			id,
			text: "",
			image_count: 0,
			status: "queued",
		})),
	}) as unknown as CanonicalFrontendState;

const Frame = ({
	transcript,
	queued,
}: {
	transcript: TranscriptState;
	queued: string[];
}) => {
	const containerRef = useRef<HTMLDivElement>(null);
	return (
		<div className="flex flex-col gap-2 bg-canvas p-6">
			<div
				className="flex min-h-0 flex-col"
				style={{ height: PANE }}
				ref={containerRef}
			>
				<CanonicalTranscript
					transcript={transcript}
					frontend={frameOf(queued)}
					gate={null}
					waiting={false}
					starting={false}
					loadingOlder={false}
					onLoadOlder={async () => true}
					containerRef={containerRef}
					isSmallView={false}
					status="live"
					failure={null}
					awaitingHydration={false}
					onReconnect={() => {}}
				/>
			</div>
		</div>
	);
};

const meta: Meta = {
	title: "Chat/Busy sends",
	parameters: { layout: "fullscreen" },
};
export default meta;

type Story = StoryObj;

const TAIL_CONVERSATION = [
	question("u-earlier", "What changed in the retry path?"),
	answer(
		"a-earlier",
		"The budget is per-route now, and the refresh path is shared with the phone.",
	),
	question(
		"req-tail",
		"<reply-to>The budget is per-route now</reply-to>\nThen check the queue receipts before you close it out.",
		TS + 60,
	),
	answer(
		"a-after",
		"Reading the receipts now — the fold will show the last four calls.",
		TS + 90,
	),
];

export const TailQueued: Story = {
	render: () => (
		<Frame transcript={transcriptOf(TAIL_CONVERSATION)} queued={["req-tail"]} />
	),
};

export const TailCleared: Story = {
	render: () => (
		<Frame transcript={transcriptOf(TAIL_CONVERSATION)} queued={[]} />
	),
};
