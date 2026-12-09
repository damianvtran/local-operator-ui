/**
 * Memory, as the marketing site's "Teach it once" figure shows it: one
 * conversation where a preference is taught, and a later one where it is
 * recalled. Rendered from the REAL desktop components - `CanonicalTranscript` (its ordinary tool rows), the docked `QuestionDock`
 * approval card and `MessageInput` - over sample records, never a redrawn copy.
 *
 * WHY THIS FILE EXISTS. The site's section showed an old agent form; memory is
 * the product's actual "teach it once" surface, and no story rendered a memory
 * save or recall. Memory has no bespoke UI: a `memory` call is an ordinary tool
 * row and a recall is an ordinary `read` of a `memory://` entry, so the scenes
 * below stage exactly those rows rather than inventing a memory card.
 *
 * WHAT IS PRODUCT TRUTH AND WHAT IS SAMPLE (core `local_operator` @ ba3fccc1d604;
 * the recall read's shape and owner re-verified @ 5859634ddd9d):
 * - The approval card's title is the tool's name and its detail is the tool's
 *   own approval describer (`session/runtime/serving.py` `PendingRequest(
 *   kind="approval", title=tool_name, detail=description)`). For a global store
 *   `tools/memory_tools.py::_approval_text` returns the literal
 *   `GLOBAL_STORE_APPROVAL` below; keep it byte-identical to core.
 * - A store needs write-level approval; a recall is read-level
 *   (`call_approval_tier`). The default scope is the conversation; `global` is
 *   for durable personal facts and preferences (`guides/memory/GUIDE.md`).
 * - The store receipt is the store's own result plus `uri` and `lifetime`
 *   (`execute_fact_memory`; `memory.py` write result and `_quota_view`); the
 *   global cap is `GLOBAL_TOKENS` = 16000. Ids are UUIDv7 (`memory.py`).
 * - On a later turn up to 3 matching titles are suggested to the agent
 *   (`memory_capture.py` suggestion block, which is prompt-side and never
 *   rendered); the agent reads the full entry with `read memory://global/<id>`,
 *   whose result is `MemoryStore.show`'s dict unchanged (`memory_tools.py`
 *   adds a `related` key only for `?related=true`, which this read omits):
 *   id, version, scope, owner, status, the normalized fact (`validate_fact`
 *   defaults plus the `prepare_fact` stamps: `source` and `created_at`),
 *   conflicts, revisions, moved_from, untrusted. A global fact's owner is the
 *   literal `"global"` (`MemoryIdentity.owner`). Recall is per relevant request,
 *   not applied to every turn - so scene B is a matching request.
 * - Everything else - the user's words, the agent's prose and intents, the
 *   repository, branch and PR - is sample text in the docs library's world.
 *
 * CAPTURE. The marketing set's size: a 1280x720 viewport at
 * `deviceScaleFactor: 2`, once per theme via
 * `&args=theme:localOperatorLight|localOperatorDark`. The approval card is
 * docked synchronously. Recalled's read row is not: a settled turn condenses
 * its calls under a summary bar, so after mount the scene opens that bar to
 * bring the collapsed read row on screen, holds the shutter
 * (`data-capture-pending`) until the row is there and refuses the frame
 * (`data-capture-failed`) if it never appears - the latch the capture rigs
 * already honour.
 */

import "../../../styles/index.css";
import type { DesktopCodeRequestRow } from "../../../../../shared/desktop-contract";
import type { PendingDesktopGate } from "../../../../../shared/desktop-session-contract";
// The shim installs window.api for every story here.
import "@features/chat/components/story-electron-shim";
import { askQueueView } from "@features/chat/ask-queue";
import { CanonicalTranscript } from "@features/chat/canonical/canonical-transcript";
import type {
	TranscriptRecord,
	TranscriptState,
} from "@features/chat/canonical/transcript-reducer";
import type { FileIndexState } from "@features/chat/canonical/use-session-files";
import {
	CHAT_COLUMN_CONTAINER,
	CHAT_COLUMN_INSET,
	CHAT_MEASURE,
} from "@features/chat/chat-measure";
import { ChatHeader } from "@features/chat/components/chat-header";
import { ChatWorkspace } from "@features/chat/components/chat-workspace";
import {
	OverviewCard,
	resolveOverviewBalancedMeasure,
} from "@features/chat/components/overview";
import { QuestionDock } from "@features/chat/components/trace/question-dock";
import type { Message } from "@features/chat/types/message";
import { CodeRequestsProvider } from "@features/code-review/code-requests-context";
import { MessageInput } from "@shared/components/composer/message-input";
import { cn } from "@shared/lib/utils";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import type { Meta, StoryObj } from "@storybook/react";
import { type FC, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { docsLibraryKit } from "./docs-library.stories";

/* ---------------------------------------------------------------- the world */

/** Two sessions: the memory has to cross from one to the other to be a recall. */
const TAUGHT_SESSION = "session/7b21c0e94f3a";
const RECALLED_SESSION = "session/c48e5d1a2b90";

/**
 * FIXED WALL CLOCKS, one per scene. The transcript prints a clock, and anchoring
 * it to load time made every capture read differently (taught 11:03 light,
 * 11:04 dark) and put the recall minutes after the teaching (design round 2 D1,
 * QA F1). The recall is the point of the figure, so it reads DAYS later: the
 * fact is taught three days back at 10:12 and recalled today at 09:40, both
 * local, whatever day the capture runs.
 */
const sceneClock = (daysAgo: number, hour: number, minute: number) => {
	const date = new Date();
	date.setDate(date.getDate() - daysAgo);
	date.setHours(hour, minute, 0, 0);
	return date.getTime();
};
const TAUGHT_AT = sceneClock(3, 10, 12);
const RECALLED_AT = sceneClock(0, 9, 40);
/** `minutesAgo` before a scene's own clock. */
const taughtAt = (minutesAgo: number) => TAUGHT_AT - minutesAgo * 60_000;
const recalledAt = (minutesAgo: number) => RECALLED_AT - minutesAgo * 60_000;

/** Core's literal approval line for `memory op=store scope=global`. */
const GLOBAL_STORE_APPROVAL =
	"Store durable personal fact in global memory (across sessions)";

/**
 * Under core's 100-char title budget (`_TITLE_CHARS`), so `_derived_title`
 * keeps the whole line and the stored title equals the text.
 */
const PREFERENCE =
	"PR descriptions: only what changed and how it was verified. No background essay, no file list.";

/** A UUIDv7-shaped sample id; one fact, referenced by both scenes. */
const FACT_ID = "019a6f3e-7c41-7d2a-9b1e-5f0c2a8d4e61";
const FACT_VERSION = "019a6f3e-7c42-7f10-8c3d-1e9b7a4f2c05";
const FACT_URI = `memory://global/${FACT_ID}`;

/**
 * The fact as the store keeps it: `validate_fact`'s defaults for every field
 * the writer left out, plus what `prepare_fact` stamps on every write - a
 * `source` of kind "reported" authored by the calling agent with the host's
 * session id, and `created_at` in Unix seconds (never null once stored).
 */
const STORED_FACT = {
	title: PREFERENCE,
	body: PREFERENCE,
	tags: [],
	aliases: [],
	source: {
		kind: "reported",
		author: "main",
		// The taught conversation's id: the fact crossed sessions to get here.
		session: TAUGHT_SESSION.split("/")[1],
	},
	status: "active",
	verified_at: null,
	expires_at: null,
	pinned: false,
	subject: "",
	created_at: TAUGHT_AT / 1000,
	source_time: null,
	replaces: "",
};

const user = (id: string, text: string, ts: number): TranscriptRecord => ({
	kind: "user",
	id,
	ts,
	text,
	images: [],
});

const assistant = (id: string, text: string, ts: number): TranscriptRecord => ({
	kind: "assistant",
	id,
	ts,
	text,
	streaming: false,
	stopReason: null,
	error: false,
	complete: true,
});

type ToolRecord = Extract<TranscriptRecord, { kind: "tool" }>;

/** The docs library's tool-row defaults (`docs-library.stories.tsx`). */
const tool = (over: Partial<ToolRecord> & { id: string }): ToolRecord => ({
	kind: "tool",
	ts: RECALLED_AT,
	toolCallId: over.id,
	toolName: "bash",
	intent: null,
	args: null,
	phase: "done",
	argumentBytes: 0,
	output: "ok",
	isError: false,
	notRunReason: null,
	notRunKind: null,
	neverSent: false,
	durationS: 0.4,
	startedAt: null,
	endedAt: null,
	images: [],
	added: 0,
	removed: 0,
	diff: null,
	stopped: false,
	...over,
});

function transcriptOf(records: TranscriptRecord[]): TranscriptState {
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

const NONEMPTY: Message[] = [
	{ id: "canonical", role: "system", timestamp: new Date(0) },
];

/* ---------------------------------------------------------------- the frame */

const {
	DEFAULT_MCP_SERVERS,
	EMPTY_FILE_INDEX,
	NOOP_JOB_CONTROLS,
	NOOP_MCP_REMEDY,
	NOOP_MONITOR_CONTROLS,
	NOOP_WAKE_CONTROLS,
	STORY_WAKE_AIDA,
	codeRequestRows,
	fileIndexOf,
	highlightedFile,
	installFetch,
	installWorldBridge,
	makeFrontendState,
} = docsLibraryKit;

const RECALLED_CODE_ROWS: DesktopCodeRequestRow[] = (() => {
	const [template] = codeRequestRows();
	return [
		{
			...template,
			key: "gh:214",
			number: 214,
			url: "https://github.com/northwind/invoices/pull/214",
			project: "northwind/invoices",
			lanes: [],
			fetched_at: Math.floor(recalledAt(2) / 1000),
			summary: template.summary
				? {
						...template.summary,
						title: "fix(export): write invoice dates as ISO 8601",
						state: "open",
						draft: false,
						head_sha: "48c9e12a0f3b",
						updated_at: Math.floor(recalledAt(3) / 1000),
						ci: {
							status: "passing",
							total: 12,
							passed: 12,
							failed: 0,
							pending: 0,
						},
						comments: 1,
					}
				: template.summary,
		},
	];
})();

const RECALLED_FILES: FileIndexState = fileIndexOf([
	highlightedFile(
		"f-export-py",
		"/workspace/invoices/export.py",
		"export.py",
		"code",
		12,
	),
	highlightedFile(
		"f-pr-body",
		"/workspace/invoices/pr-body.md",
		"pr-body.md",
		"markdown",
		3,
	),
]);

/**
 * The v0.70.2 chat surface as `chat-content.tsx` composes it: outer 40px
 * `ChatHeader` + inset `WorkspaceFrame` (`ChatWorkspace`), transcript, docked
 * `QuestionDock` (when pending), `MessageInput`, and compact `OverviewCard`
 * top-right inside the inset. No sidebar: the figure pairs two conversations
 * side by side, and the sidebar would halve each frame.
 */
const MemoryPane: FC<{
	sessionId: string;
	title: string;
	records: TranscriptRecord[];
	gate?: PendingDesktopGate | null;
	codeRows?: readonly DesktopCodeRequestRow[];
	indexedFiles?: FileIndexState;
	canvasFileCount?: number | null;
}> = ({
	sessionId,
	title,
	records,
	gate = null,
	codeRows = [],
	indexedFiles = EMPTY_FILE_INDEX,
	canvasFileCount = null,
}) => {
	const containerRef = useRef<HTMLDivElement>(null);
	const overviewHostRef = useRef<HTMLDivElement>(null);
	const rawSessionId = sessionId.split("/")[1] ?? sessionId;
	const frontend = useMemo(
		() =>
			makeFrontendState({
				session_id: rawSessionId,
				cwd: "/workspace/invoices",
				conversation_title: title,
				pending_gate: gate,
			}),
		[rawSessionId, title, gate],
	);
	const askView = useMemo(
		() => askQueueView(frontend, undefined, rawSessionId),
		[frontend, rawSessionId],
	);

	useLayoutEffect(() => {
		useUiPreferencesStore.setState({
			overviewCardOpen: true,
			overviewCardMinimized: false,
			overviewCardSections: {},
			isRightCanvasOpen: false,
		});
	}, []);
	useLayoutEffect(() => {
		const host = overviewHostRef.current;
		if (!host) return;
		const sync = () => {
			const width = host.getBoundingClientRect().width;
			if (width > 0) {
				host.style.setProperty(
					"--lo-chat-measure",
					`${resolveOverviewBalancedMeasure(width)}px`,
				);
			}
		};
		sync();
		const observer = new ResizeObserver(sync);
		observer.observe(host);
		return () => observer.disconnect();
	}, []);

	const workspaceHeader = (
		<ChatHeader
			agentName={title}
			sessionId={rawSessionId}
			canvasConversationId={sessionId}
			consoleOwner={rawSessionId}
			runDetails={null}
			mcpServers={DEFAULT_MCP_SERVERS}
			openAsksCount={0}
			fleetAsksCount={0}
			overviewYielded={false}
			onOpenOptions={() => undefined}
		/>
	);

	return (
		<main
			data-workspace-outlet=""
			data-glass-region="canvas-backing"
			className="flex h-screen min-h-0 w-full flex-col overflow-hidden bg-surface-subtle"
		>
			<CodeRequestsProvider rows={codeRows}>
				<ChatWorkspace header={workspaceHeader}>
					<div
						ref={overviewHostRef}
						data-glass-region="canvas"
						data-overview-balanced="true"
						className="relative flex h-full min-h-0 grow flex-col overflow-hidden bg-canvas"
					>
						<CanonicalTranscript
							transcript={transcriptOf(records)}
							frontend={frontend}
							gate={gate}
							waiting={false}
							starting={false}
							loadingOlder={false}
							onLoadOlder={async () => true}
							containerRef={containerRef}
							isSmallView={false}
							status="live"
							failure={null}
							awaitingHydration={false}
							hydrationProven={true}
							conversationId={sessionId}
							onReconnect={() => {}}
						/>
						{gate && (
							<div
								className={cn(
									CHAT_COLUMN_CONTAINER,
									CHAT_COLUMN_INSET,
									"flex max-h-[70%] min-h-0 w-full flex-col pt-2",
								)}
							>
								{/* No session behind a story: answering is a no-op. */}
								<QuestionDock
									className={CHAT_MEASURE}
									gate={gate}
									answering={false}
									answer={null}
									onAnswer={() => {}}
									sessionId={sessionId}
								/>
							</div>
						)}
						<MessageInput
							isLoading={false}
							messages={NONEMPTY}
							conversationId={sessionId}
							cwd="/workspace/invoices"
							paneHasSession={true}
							sessionStatus={{ frontend }}
							onSendMessage={async () => true}
							// The composer focuses itself by default, which paints a caret
							// into a still frame (design D2).
							autoFocus={false}
						/>
						<OverviewCard
							tier="balanced"
							yieldedToCanvas={false}
							conversationId={sessionId}
							sessionId={rawSessionId}
							cwd="/workspace/invoices"
							consoleOwner={rawSessionId}
							identity={null}
							frontend={frontend}
							runDetails={null}
							mcpServers={DEFAULT_MCP_SERVERS}
							mcpGrantRunning={false}
							mcpRemedy={NOOP_MCP_REMEDY}
							monitorControls={NOOP_MONITOR_CONTROLS}
							wakeControls={NOOP_WAKE_CONTROLS}
							jobControls={NOOP_JOB_CONTROLS}
							wakeAida={STORY_WAKE_AIDA}
							childrenOpenable={false}
							askView={askView}
							askExpanded={false}
							sessionUnreadUpdates={0}
							fleetAsksOutstanding={0}
							indexedFiles={indexedFiles}
							canvasFileCount={canvasFileCount}
							codeRows={codeRows}
							codeTotal={codeRows.length}
							codeNeedsAttention={false}
							projectsCapable={false}
							onOpenBrowser={() => {}}
							onOpenConsole={() => {}}
							onOpenFiles={() => {}}
							onOpenIndexedFile={() => {}}
							onOpenCodeReview={() => {}}
							onOpenProject={() => {}}
							onOpenGoalsHistory={() => {}}
							onOpenSubagent={() => {}}
							onToggleAsks={() => {}}
							onOpenFleetAsks={() => {}}
						/>
					</div>
				</ChatWorkspace>
			</CodeRequestsProvider>
		</main>
	);
};

/**
 * Bring one tool row on screen by a marker in its text, the way a reader
 * does: open the settled turn's summary bar and stop at the visible,
 * collapsed row. The frame's point is the whole turn, not one receipt (an
 * open receipt alone is taller than the transcript's share of 720px). Same
 * latch as the docs library's `ExpandReceipt` / `HubHold`: an expired hold
 * sets `data-capture-failed` so a rig refuses the frame instead of exporting a
 * condensed turn with no read row as if it were the claimed state.
 */
const ShowRow = ({ marker }: { marker: string }) => {
	useEffect(() => {
		const root = document.documentElement;
		root.dataset.capturePending = "1";
		delete root.dataset.captureFailed;
		const started = Date.now();
		const row = () =>
			Array.from(
				document.querySelectorAll<HTMLButtonElement>(
					'[data-record-kind="tool"] button[aria-expanded]',
				),
			).find((trigger) =>
				(
					trigger.closest('[data-record-kind="tool"]')?.textContent ?? ""
				).includes(marker),
			);
		const timer = window.setInterval(() => {
			if (row()) {
				root.removeAttribute("data-capture-pending");
				window.clearInterval(timer);
				return;
			}
			if (Date.now() - started > 20_000) {
				root.dataset.captureFailed = "memory-row-not-shown";
				root.removeAttribute("data-capture-pending");
				window.clearInterval(timer);
				return;
			}
			// A settled turn condenses its calls under one summary bar
			// (`turn-collapse-model.ts`), so the row only exists once a reader
			// has opened that bar - open it the same way.
			document
				.querySelector<HTMLButtonElement>(
					'[data-turn-summary] button[aria-expanded="false"]',
				)
				?.click();
		}, 100);
		return () => {
			window.clearInterval(timer);
			root.removeAttribute("data-capture-pending");
			// A refusal belongs to this story's frame; left on the root it would
			// fail the next story Storybook mounts in the same page.
			delete root.dataset.captureFailed;
		};
	}, [marker]);
	return null;
};

/* ------------------------------------------------------------------- scenes */

const meta: Meta = {
	title: "Docs/Memory",
	parameters: { layout: "fullscreen" },
};

export default meta;

type Story = StoryObj;

const TAUGHT_ASK = user(
	"taught-user",
	// One line on purpose: the docked approval card takes most of a 720px
	// frame, and a wrapped ask scrolls its own first line out of view.
	"From now on, keep PR descriptions to what changed and how it was verified.",
	taughtAt(6),
);

/* -- A. Taught: the save, parked on its approval --------------------------- */

/**
 * The moment of teaching: the agent has called `memory` with `scope: global`
 * and the approval card names where the fact lands, in core's own words. A
 * store is a write-tier call, so with approvals on it parks here until the
 * operator answers; this frame does not claim every memory write is gated
 * (auto-approve modes and background capture exist).
 */
export const Taught: Story = {
	render: () => {
		installWorldBridge();
		installFetch();
		return (
			<MemoryPane
				sessionId={TAUGHT_SESSION}
				title="PR description convention"
				records={[TAUGHT_ASK]}
				gate={{
					request_id: "4f1c9a07e2b85d36",
					kind: "approval",
					title: "memory",
					detail: GLOBAL_STORE_APPROVAL,
					options: [],
					secret: false,
					question_index: 0,
					question_total: 1,
				}}
			/>
		);
	},
};

/* -- B. Recalled: a later session reads the fact and follows it ------------ */

/**
 * A different conversation, days later, with a request the fact matches. The
 * agent was offered the title, reads the full entry (a real `read` row of a
 * `memory://global/<id>` path) and the PR it opens follows the rule.
 */
export const Recalled: Story = {
	render: () => {
		installWorldBridge();
		installFetch();
		return (
			<>
				{/*
				 * The turn, not the receipt: the request, the `memory://global/<id>`
				 * read row and the reply must share one 720px frame, and the open
				 * receipt alone is taller than the transcript's share of it.
				 */}
				<ShowRow marker={FACT_URI} />
				<MemoryPane
					sessionId={RECALLED_SESSION}
					title="Open PR for invoice export dates"
					codeRows={RECALLED_CODE_ROWS}
					indexedFiles={RECALLED_FILES}
					canvasFileCount={2}
					records={[
						user(
							"recalled-user",
							"The date-format fix for the invoice export is on `fix/export-dates` and the tests pass. Open the PR.",
							recalledAt(4),
						),
						tool({
							id: "recalled-read",
							ts: recalledAt(4),
							toolName: "read",
							intent: "Reading the saved PR-description preference",
							args: { path: FACT_URI },
							output: JSON.stringify(
								{
									id: FACT_ID,
									version: FACT_VERSION,
									scope: "global",
									owner: "global",
									status: "active",
									fact: STORED_FACT,
									conflicts: [],
									revisions: 1,
									moved_from: null,
									untrusted: true,
								},
								null,
								2,
							),
							durationS: 0.02,
						}),
						tool({
							id: "recalled-pr",
							ts: recalledAt(3),
							toolName: "bash",
							intent: "Opening the pull request",
							args: {
								command:
									'gh pr create --base main --title "fix(export): write invoice dates as ISO 8601" --body-file pr-body.md',
							},
							output: "https://github.com/northwind/invoices/pull/214",
							durationS: 1.8,
						}),
						assistant(
							"recalled-reply",
							"Opened [#214](https://github.com/northwind/invoices/pull/214). Description, per your saved rule:\n\n**What changed:** the March export writes invoice dates as ISO 8601 (`2026-03-05`) instead of the locale format, so the ledger import stops reading 05/03 as May.\n\n**How it was verified:** `pytest tests/test_export.py` (12 passed) and a re-run of the March export, which the ledger imported with no date warnings.",
							recalledAt(3),
						),
					]}
				/>
			</>
		);
	},
};
