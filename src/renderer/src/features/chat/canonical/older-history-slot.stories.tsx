/**
 * The top slot of the transcript, in every state it can be in.
 *
 * These stories exist to make ONE claim visible: the slot does not change
 * height. It sits directly above the oldest rendered row, so any height it
 * gains or loses is height the whole conversation below it moves by — and the
 * states swap while the reader is looking at the top of the screen, which is
 * the worst possible moment for content to jump. Under click-driven paging that
 * never mattered, because the reader had just clicked and expected something to
 * happen; under scroll-driven paging the swap happens on its own.
 *
 * So the states are rendered stacked against a ruled background rather than one
 * per story. The claim is a COMPARISON, and a comparison split across four
 * frames is one a reader has to take on trust. Here the baselines either line
 * up or they do not.
 *
 * The last story renders the slot inside the production `CanonicalTranscript`,
 * because the fixed height is only worth anything in the place it is claimed
 * for: above real rows, in the real column measure, with the real gap below it.
 */

import type { Meta, StoryObj } from "@storybook/react";
import { useRef } from "react";
import "../../../styles/index.css";
import { CanonicalTranscript } from "./canonical-transcript";
import { OlderHistorySlot, type OlderHistoryState } from "./older-history-slot";
import type { TranscriptRecord, TranscriptState } from "./transcript-reducer";

const meta: Meta<typeof OlderHistorySlot> = {
	title: "Chat/Older history slot",
	component: OlderHistorySlot,
	parameters: { layout: "fullscreen" },
};
export default meta;

type Story = StoryObj<typeof OlderHistorySlot>;

const STATES: { state: OlderHistoryState; caption: string }[] = [
	{ state: "idle", caption: "idle, more history on the backend" },
	{ state: "loading", caption: "a durable page is in flight" },
	{ state: "failed", caption: "the page failed; the action still works" },
	{ state: "windowed", caption: "rows held back by the render window only" },
	{
		state: "unproven",
		caption: "`has_more` says the end; no read has proven it",
	},
	{ state: "exhausted", caption: "every row this conversation has" },
];

/**
 * One state, with a rule drawn at the box's top and bottom edge.
 *
 * `border-hairline` is the decorative role, which is what these are: they mark
 * a measurement rather than bounding a control. The caption is `text-ink-muted`
 * so it reads as apparatus and not as part of the surface under test.
 */
const Ruled = ({
	state,
	caption,
	width = "32rem",
	transportDown = false,
}: {
	state: OlderHistoryState;
	caption: string;
	width?: string;
	transportDown?: boolean;
}) => (
	<div className="flex items-start gap-4">
		<span className="w-64 shrink-0 pt-1 text-ink-muted text-meta">
			{caption}
		</span>
		<div className="border-hairline border-y" style={{ width }}>
			<OlderHistorySlot
				state={state}
				showConversationStart={state === "exhausted"}
				transportDown={transportDown}
				onLoadOlder={() => undefined}
				onRetryHydration={() => undefined}
			/>
		</div>
	</div>
);

/**
 * The fixed-height claim, falsifiable at a glance: six states between two
 * rules. Any state that is taller than the others pushes its lower rule down.
 */
export const EveryState: Story = {
	render: () => (
		<div className="flex flex-col gap-6 bg-canvas p-8">
			{STATES.map(({ state, caption }) => (
				<Ruled key={state} state={state} caption={caption} />
			))}
		</div>
	),
};

/**
 * The same six states at the app's OWN minimum content width.
 *
 * This board exists because `EveryState` renders at a single 32rem column, and
 * that is why a wrapping failure state shipped: the failure copy has an
 * intrinsic width of ~258px, so it fit at 512px and wrapped to two lines at
 * 252px, measuring 34.78px inside a 28px box and crossing the row's own bottom
 * rule.
 *
 * 252px is not a hypothetical. It is what the transcript's content box measures
 * at the window's 800px minimum: 800 minus the 220px app rail, minus the chat
 * list pane's 280px default, minus the transcript's `p-4` (32px) and the 16px
 * its `scrollbar-gutter: stable both-edges` reserves. The chat column floors
 * still (480px today; 220px when these boards were drawn), and opening the
 * canvas panel reaches these widths at any window size — so this is a width the
 * app routinely has, not an edge.
 *
 * A reviewer should be able to SEE the invariant hold at the narrow measure
 * rather than derive it from three constants, which is the difference between
 * evidence and an assertion.
 */
export const AppMinimumWidth: Story = {
	render: () => (
		<div className="flex flex-col gap-6 bg-canvas p-8">
			<p className="max-w-[46rem] text-ink-muted text-meta">
				Rendered at 252px, the transcript's content box at the app's 800px
				minimum window. Every state must keep its lower rule on the same
				baseline as the others.
			</p>
			{STATES.map(({ state, caption }) => (
				<Ruled key={state} state={state} caption={caption} width="252px" />
			))}
			<p className="max-w-[46rem] pt-2 text-ink-muted text-meta">
				And at 220px, the floor this board draws — the column's own floor when
				it was drawn, 480px since §I.
			</p>
			{STATES.filter(
				(entry) =>
					entry.state === "failed" ||
					entry.state === "loading" ||
					entry.state === "unproven",
			).map(({ state, caption }) => (
				<Ruled
					key={`narrow-${state}`}
					state={state}
					caption={caption}
					width="220px"
				/>
			))}
		</div>
	),
};

/**
 * What the slot says while the transport is down, beside what it says when the
 * transport is up and the fetch genuinely failed.
 *
 * The claim: a failure the reader cannot answer is not painted as one. The
 * transcript below the slot is already saying "Reconnecting" (or carrying a
 * session error) in those rows, so a red fault with a `Try again` above it
 * would be two claims about one event with the action attached to the symptom.
 * These two rows are the comparison that shows the branch works — same state,
 * same width, different transport, and only one of them is red or actionable.
 */
export const TransportDown: Story = {
	render: () => (
		<div className="flex flex-col gap-6 bg-canvas p-8">
			<p className="max-w-[46rem] text-ink-muted text-meta">
				`failed` in both rows. Only the second offers a retry, because only the
				second describes something a retry could fix.
			</p>
			<Ruled state="failed" caption="failed, transport down" transportDown />
			<Ruled state="failed" caption="failed, transport up" />
			<Ruled
				state="windowed"
				caption="windowed, transport down"
				transportDown
			/>
			<Ruled state="windowed" caption="windowed, transport up" />
			<p className="max-w-[46rem] pt-2 text-ink-muted text-meta">
				The same four at the 220px chat-column floor, where the short spellings
				take over.
			</p>
			<Ruled
				state="failed"
				caption="failed, transport down"
				width="220px"
				transportDown
			/>
			<Ruled state="failed" caption="failed, transport up" width="220px" />
			<Ruled
				state="windowed"
				caption="windowed, transport down"
				width="220px"
				transportDown
			/>
			<Ruled state="windowed" caption="windowed, transport up" width="220px" />
		</div>
	),
};

/**
 * The windowed sentence alone, at a size the copy can be read at.
 *
 * This board used to pin the SINGULAR count branch — `1 earlier message
 * above`, its own branch and its own chance to be wrong. That branch is gone:
 * the windowed row states no count and no unit (design round 1, D1, measured
 * off these frames — the row read `14 earlier messages above — scroll up to
 * load` while the bar beneath it read `225 actions`, and the counted unit was
 * transcript ROWS, which is not what a reader counts). One sentence replaced
 * both spellings of the count, so there is nothing left to compare branch to
 * branch; what is worth a board of its own is the sentence at full size, which
 * the five-row `EveryState` frame cannot give it.
 */
export const WindowedSentence: Story = {
	render: () => (
		<div className="flex flex-col gap-6 bg-canvas p-8">
			<Ruled state="windowed" caption="windowed: no count, no unit" />
		</div>
	),
};

// -------------------------------------------------- in the real transcript

const assistant = (id: string, text: string): TranscriptRecord => ({
	kind: "assistant",
	id,
	ts: 1_760_000_000_000,
	text,
	streaming: false,
	complete: true,
	stopReason: null,
	error: false,
});

const transcriptOf = (
	records: TranscriptRecord[],
	hasMore: boolean,
): TranscriptState =>
	({
		records,
		index: new Map(records.map((record, position) => [record.id, position])),
		hasMore,
		oldestId: records[0]?.id ?? null,
	}) as unknown as TranscriptState;

const InTranscript = ({
	hasMore,
	loadingOlder,
	olderFailed = false,
	hydrationProven = true,
}: {
	hasMore: boolean;
	loadingOlder: boolean;
	olderFailed?: boolean;
	/** The end claim's proof; false is the unproven-end cell below. */
	hydrationProven?: boolean;
}) => {
	const containerRef = useRef<HTMLDivElement>(null);
	return (
		<div className="flex h-[520px] flex-col bg-canvas" ref={containerRef}>
			<CanonicalTranscript
				transcript={transcriptOf(
					[
						assistant("a1", "The oldest rendered row sits directly below."),
						assistant(
							"a2",
							"A slot that changed height would move this row, and every row after it, at the exact moment the reader is looking at the top of the conversation.",
						),
						assistant("a3", "The newest row."),
					],
					hasMore,
				)}
				gate={null}
				waiting={false}
				starting={false}
				loadingOlder={loadingOlder}
				olderFailed={olderFailed}
				hydrationProven={hydrationProven}
				onRetryHydration={() => undefined}
				onLoadOlder={async () => true}
				containerRef={containerRef}
				isSmallView={false}
				status="live"
				failure={null}
				/*
				 * A fixture of a conversation that has been read: the rows are handed in
				 * rather than fetched, so no page is still owed. The hold cannot fire here
				 * (it needs zero records) and nothing is a claim about the read — except
				 * in the unproven cell below, which claims precisely that no read has
				 * proven one (`hydrationProven={false}`).
				 */
				awaitingHydration={false}
				onReconnect={() => {}}
			/>
		</div>
	);
};

/** The affordance above real rows, in the real column measure. */
export const InTranscriptIdle: Story = {
	render: () => <InTranscript hasMore loadingOlder={false} />,
};

/**
 * The same frame mid-load. Compared against the one above, the first row below
 * the slot must not have moved.
 */
export const InTranscriptLoading: Story = {
	render: () => <InTranscript hasMore loadingOlder />,
};

/**
 * The state this branch's one user-visible change produces, in the real
 * transcript: an `olderFailed` session painting the recovery row rather than the
 * gesture.
 *
 * WHAT THIS STORY CAN AND CANNOT EXPRESS (agent review round 1, N3). It sets
 * `olderFailed` and nothing else — the policy's `failures` retry budget is not a
 * prop it can carry, and its three-row fixture holds no rows back — so the frame
 * shows the `failed` arm exactly as `slotState` decides it, and NOT the
 * retry-budget-spent or rows-held-back combinations the hook suite drives. The
 * `windowed` contrast lives in the assertion, not in this board.
 *
 * WHY A CELL OF ITS OWN. `use-scroll-paging.ts`'s `slotState` now lets `failed`
 * outrank `windowed` and `idle`, so a reader whose backend is down reads
 * *"Could not load earlier messages — Try again"* where they used to read
 * *"Earlier history above — scroll up to load"* — a sentence that asked them for
 * the one gesture that could not work. That precedence is a fact about the
 * HOOK, not about the slot, so no board built from `OlderHistorySlot` alone can
 * show it: `EveryState` renders the five arms side by side and the precedence
 * lives upstream of all five. What this board can do is put the resulting state
 * in the place the claim is made for — above real rows, through the production
 * transcript, so the design round has the frame to capture.
 *
 * THE FAILURE IS NOT STICKY FOR THE SESSION (agent review round 1, M3): the
 * `failed` arm is now taken only while no reveal the reader could SEE has
 * landed since the failure (`failureSuperseded`), so a later local widen that
 * reveals already-fetched rows paints `windowed` again rather than leaving a
 * past blip's row up. That is the state the design round should judge.
 *
 * The precedence itself is asserted where it can be: `use-scroll-paging.ts`'s
 * mounted-hook case "a failed older-history load paints the failure row even
 * while rows are windowed" (`scripts/transcript-paging-hook.test.mjs`) drives
 * the real hook with rows held back and `olderFailed` set, and reads
 * `slotState` as `"failed"`. This story is the rendered companion to that
 * assertion, not a substitute for it.
 *
 * NO FRAME IS SHOT in this pass: the capture window is contended by four other
 * lanes. The story and its `STORIES` row are registered together, so a later
 * design round captures the state without re-deriving which board it belongs to.
 */
export const InTranscriptFailed: Story = {
	render: () => <InTranscript hasMore loadingOlder={false} olderFailed />,
};

/**
 * THE HONEST END (remote-load-hydration): the transcript above real rows with
 * `has_more: false` and NO proof the read ever saw the conversation - the state
 * a stored remote session's cold open lands in (the wire's answer for a peer
 * whose runtime has not been reached is the same empty page a genuinely empty
 * conversation serves). The row may state neither "Start of conversation" (a
 * claim nobody established) nor "Could not load" (a failure nobody observed):
 * it says the fact and offers the read again.
 *
 * WHY A CELL OF ITS OWN. The state is a fact about the READ, decided upstream
 * (`use-scroll-paging.ts`'s `slotState`, gated on the transcript's
 * `hydrationProven`), so no board built from `OlderHistorySlot` alone can show
 * the gate - `EveryState` renders the six arms and the rule that chooses them
 * lives in the hook. What this board does is put the resulting row where the
 * claim is made for: above real rows, through the production transcript.
 */
export const InTranscriptUnproven: Story = {
	render: () => (
		<InTranscript
			hasMore={false}
			loadingOlder={false}
			hydrationProven={false}
		/>
	),
};
