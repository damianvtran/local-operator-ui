/**
 * The queued-ask receipts, in a real transcript.
 *
 * These render the PRODUCTION `CanonicalTranscript` from real
 * `ask_response` / `ask_timeout` records — the two rows the backend appends when
 * a queued ask is answered or when its deadline passes (design
 * `docs/design/ask-nonblocking.md` §2.3/§2.5). A live one is the worst kind of
 * subject for a photograph: a timeout needs a deadline to pass, and a late answer
 * needs someone to answer after one, so the pair that matters most — the timeout
 * row FOLLOWED by the response row, which is what a late answer actually writes
 * — is the one a live session produces least often.
 *
 * What to look for, since these frames are the design review:
 *
 * - An open question has a clear inline Answer control; a recorded answer is
 *   readable without opening the tools or a second disclosure.
 * - **The late pair reads as a pair.** `ask_timeout` then `ask_response`, same
 *   `ask_id`, one above the other — the durable record of "the agent moved on,
 *   and here is what I said anyway".
 * - In PendingToDurable, the two asks stay beside their original calls, either
 *   side of intervening prose, through ACK, publication, and a history reload.
 * - TwoAsksAroundFoldedWork replaces the prose with a command. Expand the bar
 *   between the cards to show that the command stays between the requests.
 * - **A secret answer shows the KEY, never a value.** The value only ever
 *   existed in the session's memory store.
 */

import type { Meta, StoryObj } from "@storybook/react";
import { expect, userEvent, waitFor, within } from "@storybook/test";
import { useMemo, useRef, useState } from "react";
import "../../../styles/index.css";
import type { PendingAsk } from "../../../../../shared/desktop-session-contract";
import { type AskDraft, askPaintableAnswers, askQueueView } from "../ask-queue";
import { AskDrawer } from "../components/asks/ask-drawer";
import { CanonicalTranscript } from "./canonical-transcript";
import { type InlineAskReveal, inlineAsks } from "./inline-asks";
import type { TranscriptRecord, TranscriptState } from "./transcript-reducer";

const TS = 1_760_000_000_000;

function transcriptWith(records: TranscriptRecord[]): TranscriptState {
	return {
		records,
		index: new Map(records.map((record, position) => [record.id, position])),
		generation: 1,
		compacting: false,
		compactingSince: 0,
		viewEpoch: 0,
		oldestId: null,
		oldestTs: 0,
		hasMore: false,
		argsByCall: new Map(),
	};
}

const asked: TranscriptRecord = {
	kind: "user",
	id: "user:1",
	ts: TS,
	text: "Deploy the staging build when the tests pass.",
	images: [],
};

const timeoutRow: TranscriptRecord = {
	kind: "ask_timeout",
	id: "ask-timeout-a-91be",
	ts: TS + 15 * 60_000,
	askId: "a-91be",
	waitedS: 15 * 60,
	urgent: true,
	questions: [
		{ id: "files", question: "Which files should the cleanup script touch?" },
	],
};

const lateResponse: TranscriptRecord = {
	kind: "ask_response",
	id: "ask-response-a-91be",
	ts: TS + 22 * 60_000,
	askId: "a-91be",
	status: "late",
	questions: [
		{ id: "files", question: "Which files should the cleanup script touch?" },
	],
	answers: { files: ["logs and caches"] },
	secretLost: false,
};

const answeredResponse: TranscriptRecord = {
	kind: "ask_response",
	id: "ask-response-a-7f3c",
	ts: TS + 3 * 60_000,
	askId: "a-7f3c",
	status: "answered",
	questions: [
		{ id: "target", question: "Which environment should I deploy this to?" },
		{ id: "window", question: "When should the rollout start?" },
	],
	answers: { target: ["staging"], window: [] },
	secretLost: false,
};

const declinedResponse: TranscriptRecord = {
	kind: "ask_response",
	id: "ask-response-a-c204",
	ts: TS + 4 * 60_000,
	askId: "a-c204",
	status: "declined",
	questions: [{ id: "target", question: "Which environment?" }],
	answers: {},
	secretLost: false,
};

const secretResponse: TranscriptRecord = {
	kind: "ask_response",
	id: "ask-response-a-sec1",
	ts: TS + 5 * 60_000,
	askId: "a-sec1",
	status: "answered",
	questions: [
		{ id: "DEPLOY_TOKEN", question: "Paste the deploy token.", secret: true },
	],
	answers: { DEPLOY_TOKEN: ["DEPLOY_TOKEN"] },
	// The reported state where the session no longer holds the key it announced.
	secretLost: true,
};

const frame = (records: TranscriptRecord[]) => {
	const Story = () => {
		const containerRef = useRef<HTMLDivElement>(null);
		return (
			<div ref={containerRef} className="h-[420px] w-full">
				<CanonicalTranscript
					transcript={transcriptWith(records)}
					gate={null}
					waiting={false}
					starting={false}
					loadingOlder={false}
					onLoadOlder={async () => true}
					containerRef={containerRef}
					isSmallView={false}
					status="live"
					onReconnect={() => {}}
					failure={null}
					awaitingHydration={false}
				/>
			</div>
		);
	};
	return Story;
};

const meta = {
	title: "Chat/Asks/Receipts",
	parameters: {
		layout: "padded",
	},
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** The late pair: the deadline passed, then the answer landed anyway. */
export const TimeoutThenLateAnswer: Story = {
	render: frame([asked, timeoutRow, lateResponse]),
};

/** An answer that landed in time, paired with both questions by default. */
export const AnsweredWithQuestionAndAnswer: Story = {
	render: frame([asked, answeredResponse]),
};

/** A decline: one response-shaped fact, with no answer to show. */
export const Declined: Story = { render: frame([asked, declinedResponse]) };

/** A secret answer: the key, and the notice that the session no longer holds it. */
export const SecretAnswer: Story = { render: frame([asked, secretResponse]) };

const FIXTURE_SESSION = "ask-inline-fixture";
const NOTE_ASK = "a-fixture-note";
const CHECKS_ASK = "a-fixture-checks";
const callId = (askId: string) => `call:${askId}`; // i18n: ignore synthetic call identity

const prose = (id: string, ts: number, text: string): TranscriptRecord => ({
	kind: "assistant",
	id,
	ts,
	text,
	complete: true,
	streaming: false,
	stopReason: "stop",
	callsTools: false,
	error: false,
});

const request = (
	ask: PendingAsk,
): Extract<TranscriptRecord, { kind: "tool" }> => ({
	kind: "tool",
	id: `tool:${callId(ask.ask_id)}`,
	toolCallId: callId(ask.ask_id),
	toolName: "ask",
	queuedAskId: ask.ask_id,
	ts: ask.created_at ?? 0,
	phase: "done",
	intent: null,
	args: { questions: ask.questions },
	argumentBytes: 0,
	notRunReason: null,
	notRunKind: null,
	neverSent: false,
	output: null,
	isError: false,
	durationS: null,
	startedAt: null,
	endedAt: null,
	images: [],
	added: 0,
	removed: 0,
	diff: null,
	diffTruncatedRows: 0,
	diffFull: null,
	stopped: false,
});

const RICH_QUESTION = [
	"Deploy to **staging** with the *usual checks*? See the [release guide](https://example.com/releases) for `deploy --check`.",
	"",
	"```text",
	"deploy --target staging --check --include-configuration --include-migrations --verify-health",
	"```",
].join("\n");

const RICH_DESCRIPTION = /Deploy to staging/;

const PendingFlow = ({
	foldedWork = false,
	richQuestion = false,
}: {
	foldedWork?: boolean;
	richQuestion?: boolean;
}) => {
	const pane = useRef<HTMLDivElement>(null);
	const [asks, setAsks] = useState<PendingAsk[]>(() => {
		const now = Date.now();
		return [
			{
				ask_id: NOTE_ASK,
				created_at: now - 3000,
				expires_at: now + 300_000,
				status: "open",
				questions: [
					{
						id: "note",
						question: richQuestion
							? RICH_QUESTION
							: "Should I include release notes?",
						options: [{ label: "Yes" }, { label: "No" }],
					},
				],
			},
			{
				ask_id: CHECKS_ASK,
				created_at: now - 1000,
				expires_at: now + 300_000,
				status: "open",
				questions: [
					{
						id: "checks",
						question:
							"Which verification checks should I run before deploying to the staging environment?",
						multi: true,
						options: [
							{ label: "Smoke checks" },
							{ label: "Integration checks" },
						],
					},
					{
						id: "fixture_key",
						question: "What is the test environment key?",
						secret: true,
					},
				],
			},
		];
	});
	const [drawer, setDrawer] = useState(false);
	// Like the session host, retain per-ask option drafts across drawer mounts.
	// The real form keeps secrets separately; only the masked receipt leaves it.
	const [drafts, setDrafts] = useState<Record<string, AskDraft>>({});
	const [reveal, setReveal] = useState<InlineAskReveal | null>(null);
	const [saved, setSaved] = useState<TranscriptRecord[]>([]);
	const [historyOnly, setHistoryOnly] = useState(false);
	const frontend = {
		asks,
		asks_open: asks.filter((ask) => ask.status === "open").length,
	};
	const items = inlineAsks(FIXTURE_SESSION, askQueueView(frontend).rows);
	const transcript = useMemo(() => {
		const [note, checks] = asks;
		const between = (note.created_at ?? 0) + 1000;
		const work: TranscriptRecord = {
			...request(note),
			id: "tool:build-staging",
			toolCallId: "build-staging",
			toolName: "bash",
			queuedAskId: undefined,
			ts: between,
			intent: "Building the staging package",
			args: { command: "pnpm build:staging" },
		};
		return transcriptWith([
			asked,
			request(note),
			foldedWork
				? work
				: prose(
						"between-asks",
						between,
						"I built the staging package while the notes decision was open.",
					),
			request(checks),
			prose(
				"after-asks",
				(checks.created_at ?? 0) + 500,
				"The package is ready. I can review the deployment checklist in the meantime.",
			),
			...saved,
		]);
	}, [asks, foldedWork, saved]);
	return (
		<div
			className="bg-canvas p-4"
			style={richQuestion ? { maxWidth: 760 } : undefined}
		>
			<div className="flex h-[580px] min-w-0">
				<div ref={pane} className="min-w-0 flex-1">
					<CanonicalTranscript
						key={String(historyOnly)}
						conversationId={foldedWork ? "ask-fold-fixture" : FIXTURE_SESSION}
						transcript={transcript}
						inlineAskFeed={{
							sessionId: FIXTURE_SESSION,
							items: historyOnly ? [] : items,
							onAnswer: (request) => {
								setReveal(request);
								setDrawer(true);
							},
						}}
						gate={null}
						waiting={false}
						starting={false}
						loadingOlder={false}
						onLoadOlder={async () => true}
						containerRef={pane}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
					/>
				</div>
				{drawer && (
					<div className="w-[400px] max-w-[45%] shrink-0">
						<AskDrawer
							scope="session"
							ground="solid"
							frontend={frontend}
							drafts={drafts}
							onDraftChange={(id, draft) =>
								setDrafts((current) => ({ ...current, [id]: draft }))
							}
							inlineAnswer={
								reveal
									? {
											sessionId: FIXTURE_SESSION,
											request: reveal,
											handled: () => setReveal(null),
										}
									: undefined
							}
							onClose={() => setDrawer(false)}
							onAnswer={(id, answers) =>
								setAsks((current) =>
									current.map((ask) =>
										ask.ask_id === id
											? {
													...ask,
													status: "answered",
													answered_at: Date.now(),
													delivered: false,
													answers: askPaintableAnswers(ask.questions, answers),
												}
											: ask,
									),
								)
							}
						/>
					</div>
				)}
			</div>
			<div className="flex flex-wrap gap-4">
				<button
					type="button"
					onClick={() =>
						setAsks((current) =>
							current.map((ask) =>
								ask.status === "answered" ? { ...ask, delivered: true } : ask,
							),
						)
					}
				>
					Mark delivered
				</button>
				<button
					type="button"
					onClick={() => {
						// Both feeds deliberately contain the answer during the handoff.
						setSaved(
							items.flatMap(({ receipt }) =>
								receipt
									? [
											{
												...receipt,
												id: `receipt:${receipt.askId}`,
												toolCallId: callId(receipt.askId),
											},
										]
									: [],
							),
						);
					}}
				>
					Publish durable receipt
				</button>
				<button
					type="button"
					onClick={() => {
						setDrawer(false);
						setHistoryOnly(true);
					}}
				>
					Reload from history
				</button>
			</div>
		</div>
	);
};

export const PendingToDurable: Story = { render: () => <PendingFlow /> };

/** Answer on this narrow card opens the real drawer and focuses its form. */
export const RichQuestion: Story = {
	render: () => <PendingFlow richQuestion />,
	play: async ({ canvasElement }) => {
		const card = canvasElement.querySelector(`[data-inline-ask="${NOTE_ASK}"]`);
		if (!(card instanceof HTMLElement)) throw new Error("Missing inline ask");
		const view = within(card);
		await expect(
			view.getByRole("link", { name: "release guide" }),
		).toHaveAttribute("href", "https://example.com/releases");
		await expect(card.querySelector("strong")).toHaveTextContent("staging");
		await expect(card.querySelector("em")).toHaveTextContent("usual checks");
		await expect(card.querySelector("p code")).toHaveTextContent(
			"deploy --check",
		);
		await expect(card.querySelector("pre code")).toHaveTextContent(
			"--verify-health",
		);
		const answer = view.getByRole("button", { name: "Answer" });
		await expect(answer).toHaveAccessibleDescription(RICH_DESCRIPTION);
		await userEvent.click(answer);
		const drawer = within(
			await within(canvasElement).findByRole("region", {
				name: "This conversation's asks",
			}),
		);
		await waitFor(() =>
			expect(drawer.getByRole("radio", { name: "Yes" })).toHaveFocus(),
		);
		await expect(
			drawer.getByRole("link", { name: "release guide" }).tabIndex,
		).toBe(0);
		await userEvent.click(drawer.getByRole("button", { name: "Close asks" }));
	},
};

/** Durable timeout and answer use the same question renderer as the live card. */
export const RichQuestionReceipts: Story = {
	render: frame([
		{ ...timeoutRow, questions: [{ id: "files", question: RICH_QUESTION }] },
		{ ...lateResponse, questions: [{ id: "files", question: RICH_QUESTION }] },
	]),
	play: async ({ canvasElement }) => {
		const view = within(canvasElement);
		await expect(
			view.getAllByRole("link", { name: "release guide" }),
		).toHaveLength(2);
		await expect(
			canvasElement.querySelectorAll("[data-ask-receipt] pre code"),
		).toHaveLength(2);
		await expect(view.getByText("logs and caches")).toBeVisible();
	},
};

/** Expand the work between the two cards, then answer and reload as usual. */
export const TwoAsksAroundFoldedWork: Story = {
	render: () => <PendingFlow foldedWork />,
};
