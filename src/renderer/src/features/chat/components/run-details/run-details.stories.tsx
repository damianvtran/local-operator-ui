/**
 * The run panel, in the states `docs/run-sidebar.md` § 11.3 names.
 *
 * These render the REAL surfaces — the production `ChatHeader` with its own
 * action cluster and gates, the production `RunPanel` with its own chrome bar and
 * lineage walk, the real `ResizableDivider` and the real pane wrapper — inside a
 * realistic chat column, because what is photographed has to be the product
 * rather than a reproduction of it. The retired set made the same choice for the
 * popover it photographed, and the reason the composition is spelled out here
 * instead of importing `ChatContent` everywhere is that a pane's STILL is a
 * question about the pane: the two swap stories and the narrow frame do use the
 * real `ChatContent`, because only it can prove the width floors and the swap.
 *
 * ## Before/after pairs
 *
 * Several states owe a pair, and a pair is two stories because the capture rig
 * takes one frame per story per theme:
 *
 * - `roster-capped` / `roster-capped-expanded` — the disclosure before and after.
 * - `swap-canvas-open` / `swap-run-open` — the same slot with each pane.
 * - `mcp-auth-required-closed` / `mcp-auth-required` — the dot, then the list that
 *   clears it.
 * - `todos-phased` is the CONTROL for `todos-implicit-phase`: the two frames
 *   differ only in whether the plan's leading phase is named. The retired
 *   rendering of the implicit-phase defect cannot be re-photographed — the fold
 *   that produced it is deleted — so the pair that exists is (fold) against
 *   (every phase named), and `docs/evidence/chat-run-panel/README.md` says so.
 * - `reader-descendants` / `reader-childless` — a child's own subagents as a list,
 *   and the same tree one level down where the list is absent rather than empty.
 *
 * Several states are interactive rather than pre-opened, and each one clicks the
 * real control and holds the shutter with `data-capture-pending` — the convention
 * the retired set used and `chat-trace--conversation-reasoning-open` still does,
 * because a frame of the wrong state passes every guard the rig has. Three of
 * them press a SEQUENCE of controls rather than one (`back-to-roster`,
 * `back-pop`, `close-from-reader`): which component is mounted after a press is a
 * fact no pre-opened state can carry, and it is the fact the operator's own
 * report was about.
 */

import { PaneSlot } from "@shared/components/common/pane-slot";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import type { Meta, StoryObj } from "@storybook/react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import "../../../../styles/index.css";
import { ResizableDivider } from "@shared/components/common/resizable-divider";
import type { DesktopChildTranscriptPage } from "../../../../../../shared/desktop-session-contract";
import type { Message } from "../../types/message";
import { RightCanvasSubagentBody } from "../canvas/right-canvas-subagent-body";
import { ChatHeader } from "../chat-header";
import { MessageItem } from "../message-item";
import { TraceGroup, TraceLine } from "../trace";
import { McpKeyDialog } from "./mcp-key-dialog";
import { RunChildReader } from "./run-child-reader";
import { RunDetailJobs } from "./run-detail-jobs";
import { RunDetailMcp } from "./run-detail-mcp";
import {
	CANCELLED_BEFORE_START,
	type RunDetailsInput,
	childrenOf,
	deriveMcpServers,
	deriveRunDetails,
	isOpenChildStatus,
	mcpGrantInFlight,
} from "./run-detail-model";
import { RunDetailMonitors } from "./run-detail-monitors";
import { RunDetailSubagents } from "./run-detail-subagents";
import { RunDetailTodos } from "./run-detail-todos";
import { RunDetailWakes } from "./run-detail-wakes";
import * as fixtures from "./run-details.fixtures";
import { useJobCancel } from "./use-job-cancel";
import type { JobControls } from "./use-job-controls";
import type { McpRemedyControls } from "./use-mcp-remedy";
import { useMonitorCancel } from "./use-monitor-cancel";
import type { MonitorControls } from "./use-monitor-controls";
import { useWakeCancel } from "./use-wake-cancel";
import type { WakeControls } from "./use-wake-controls";
import type { AidaWakeIdentity } from "./wake-controls-model";

const at = (iso: string) => new Date(iso);

const userMessage: Message = {
	id: "rd-user-1",
	role: "user",
	timestamp: at("2026-03-14T10:21:07Z"),
	execution_type: "user_input",
	conversation_id: "run-panel",
	message:
		"Which customers still owe money this month, and what are the totals? Treat anything not marked paid as outstanding.",
};

const assistantMessage: Message = {
	id: "rd-assistant-1",
	role: "assistant",
	timestamp: at("2026-03-14T10:25:02Z"),
	execution_type: "response",
	task_classification: "continue",
	conversation_id: "run-panel",
	is_complete: true,
	message:
		"Two customers are still outstanding. I am re-checking the pending rows against the ledger before I total them — two of them need a decision.",
};

/**
 * The transcript ground: real messages and real trace lines, quiet enough that
 * the pane stays the subject and dense enough that the frame is a picture of a
 * conversation rather than of a background colour.
 */
const TranscriptGround = () => (
	<div className="flex min-h-0 flex-1 flex-col gap-5 overflow-hidden px-4 py-5">
		<MessageItem
			message={userMessage}
			conversationId="run-panel"
			isLastMessage={false}
			isTurnStart={true}
			isSmallView={false}
		/>
		<TraceGroup>
			<TraceLine action="READ" filePath="invoices/march.csv" />
			<TraceLine action="CODE" narration="Totalling the unpaid rows" />
		</TraceGroup>
		<MessageItem
			message={assistantMessage}
			conversationId="run-panel"
			isLastMessage={false}
			isTurnStart={true}
			isSmallView={false}
		/>
		<TraceGroup>
			<TraceLine action="EDIT" filePath="reports/unpaid-march.md" />
			<TraceLine
				action="DELEGATE"
				narration="Asking a verifier to re-check the totals"
			/>
		</TraceGroup>
	</div>
);

/**
 * The pane's remedy controls, as the app passes them.
 *
 * A still cannot carry a press, so every photographed story leaves these as
 * no-ops — EXCEPT where the frame is about the control's own state, and there the
 * state comes from the FIXTURE's `operations` rather than from a handler: the
 * row's grant line is derived from the read, which is exactly the property those
 * frames exist to show. `presses` is recorded so a play can assert that the
 * confirm ran the operation rather than only opening.
 */
const presses: string[] = [];

const mcpRemedy = (
	overrides: Partial<McpRemedyControls> = {},
): McpRemedyControls => ({
	press: (row) => presses.push(row.name),
	pressKey: async (row, values) => {
		presses.push(`${row.name}:${Object.keys(values).sort().join(",")}`);
		return true;
	},
	cancel: (operationId) => presses.push(`cancel:${operationId}`),
	reload: async (row) => {
		presses.push(`reload:${row.name}`);
		return true;
	},
	pendingName: null,
	failureFor: () => null,
	clearFailure: () => undefined,
	refusalFor: () => null,
	...overrides,
});

/**
 * The pane's monitor controls, as `chat-page.tsx` passes them (design §12's
 * desktop row).
 *
 * A still cannot cancel anything, so the photographed stories answer `ok`; the
 * frame that is ABOUT the refusal injects the route's own sentence instead of
 * reaching one.
 */
const monitorControls = (
	overrides: Partial<MonitorControls> = {},
): MonitorControls => ({
	cancel: async () => ({ ok: true }),
	...overrides,
});

/**
 * The pane's wake controls, as `chat-page.tsx` passes them.
 *
 * A still cannot cancel anything, so the photographed stories answer `ok`; the
 * frames that are ABOUT a refusal inject the route's own sentence instead of
 * reaching one. The identity is a prop for the same reason: the guard's arms
 * read it, and a story injects the reading it means to photograph rather than
 * standing up `aida.status`.
 */
const wakeControls = (overrides: Partial<WakeControls> = {}): WakeControls => ({
	cancel: async () => ({ ok: true }),
	...overrides,
});

/**
 * The pane's job write controls, as `chat-page.tsx` passes them.
 *
 * A still cannot cancel anything, so the photographed stories answer `ok`; the
 * frame that is ABOUT a refusal injects the engine's own sentence instead of
 * reaching one (the monitors' and wakes' own fixture rule).
 */
const jobControls = (overrides: Partial<JobControls> = {}): JobControls => ({
	cancel: async () => ({ ok: true }),
	...overrides,
});

/** An identity that knows nothing: the ordinary row's own reading. */
const AIDA_UNKNOWN: AidaWakeIdentity = {
	capability: false,
	statusResolved: false,
	sessionId: null,
	name: "Aida",
};

/*
 * Her conversation: the identity the NAMED copies require. The session id is
 * the one `RunPane` hands the panel below when a fixture carries no child
 * session — the same value every other story is addressed by — so the
 * confirmation names her only when the pane and the identity agree, exactly as
 * the app's do.
 */
const WAKES_STORY_SESSION = "a1b2c3d4e5f6";
const AIDA_HERS: AidaWakeIdentity = {
	capability: true,
	statusResolved: true,
	sessionId: WAKES_STORY_SESSION,
	name: "Aida",
};

/**
 * The pane, exactly as `chat-content.tsx` mounts it: a pinned-width wrapper with
 * the `border-l` seam, the shared divider (with its own label), and the real
 * `RunPanel` inside.
 */
const RunPane = ({
	details,
	mcpServers = [],
	mcpErrors = {},
	mcpOperations = [],
	remedy = mcpRemedy(),
	controls = monitorControls(),
	wakeControls: wakeCancel = wakeControls(),
	jobControls: jobWrite = jobControls(),
	wakeAida = AIDA_UNKNOWN,
	childrenOpenable = true,
	readerChildId = null,
	previewPage = null,
	width = 420,
	pulses = {},
	messagingEnabled = false,
	split: _split,
	onReaderChildChange = () => undefined,
	onClose: _onClose = () => undefined,
}: {
	details: ReturnType<typeof deriveRunDetails>;
	mcpServers?: readonly Record<string, unknown>[];
	mcpErrors?: Readonly<Record<string, string>>;
	/** The read's own `operations`, which is where a row's grant state comes from. */
	mcpOperations?: readonly Record<string, unknown>[];
	remedy?: McpRemedyControls;
	controls?: MonitorControls;
	/** The pane's wake write controls, one section over from `controls`. */
	wakeControls?: WakeControls;
	/** The pane's job write controls, one section over from `wakeControls`. */
	jobControls?: JobControls;
	/** What the pane knows about the chief of staff, for the wakes guard. */
	wakeAida?: AidaWakeIdentity;
	childrenOpenable?: boolean;
	readerChildId?: string | null;
	previewPage?: DesktopChildTranscriptPage | null;
	width?: number;
	pulses?: Record<string, number>;
	/**
	 * The reader's composer (`docs/SUBAGENT_COMPOSER.md` § 5): the capability the
	 * pane paints the parent's own `MessageInput` under, and the header's "Split
	 * evenly" toggle. Off by default so every earlier frame keeps its read-only
	 * foot byte for byte; the composer frames turn them on.
	 */
	messagingEnabled?: boolean;
	split?: { on: boolean; onToggle: () => void };
	/**
	 * Real callbacks, for the one harness story that walks the keys. Every
	 * photographed story leaves them as no-ops: a still cannot carry a key press,
	 * so a frame proves nothing either way about the ladder.
	 */
	onReaderChildChange?: (id: string | null) => void;
	onClose?: () => void;
}) => {
	const resolvedSessionId =
		(details.subagents.find((row) => row.childSessionId)?.childSessionId as
			| string
			| undefined) ?? "a1b2c3d4e5f6";
	const [rosterExpanded, setRosterExpanded] = useState(false);
	const jobCancelState = useJobCancel({
		sessionId: resolvedSessionId,
		controls: jobWrite,
	});
	const monitorCancelState = useMonitorCancel({
		sessionId: resolvedSessionId,
		controls,
	});
	const wakeCancelState = useWakeCancel({
		sessionId: resolvedSessionId,
		controls: wakeCancel,
		name: wakeAida.name,
	});
	const readerRow = readerChildId
		? (details.lineage.find((row) => row.id === readerChildId) ??
			details.subagents.find((row) => row.id === readerChildId) ??
			null)
		: null;
	const childRows = readerRow ? childrenOf(details.lineage, readerRow) : [];
	return (
		<>
			<ResizableDivider
				sidebarWidth={width}
				onSidebarWidthChange={() => undefined}
				minWidth={320}
				maxWidth={640}
				side="left"
				label="Resize run details"
			/>
			<PaneSlot width={width} minWidth={width}>
				<section
					data-run-panel-pane=""
					className="flex h-full flex-col bg-elevated"
				>
					{readerRow ? (
						<RunChildReader
							row={readerRow}
							sessionId={resolvedSessionId}
							olderTransportDown={false}
							attachmentScope={
								childrenOpenable && readerRow.childSessionId
									? {
											sessionId: resolvedSessionId,
											childId: readerRow.childSessionId,
										}
									: null
							}
							pulse={pulses[readerRow.id] ?? 0}
							live={isOpenChildStatus(readerRow.status)}
							measuredAtMs={details.measuredAtMs}
							measuredAtRealMs={details.measuredAtRealMs}
							previewPage={previewPage}
							childRows={childRows}
							childrenOpenable={childrenOpenable}
							onOpenChild={(id) => onReaderChildChange(id)}
							paneWidth={width}
							messagingEnabled={messagingEnabled}
							onUnopenable={() => onReaderChildChange(null)}
						/>
					) : (
						<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
							<RunDetailSubagents
								details={details}
								expanded={rosterExpanded}
								onToggleExpanded={() => setRosterExpanded((prev) => !prev)}
								interactive={childrenOpenable}
								onOpenChild={(id) => onReaderChildChange(id)}
								paneWidth={width}
							/>
							<RunDetailJobs
								details={details}
								cancel={jobCancelState.section}
								paneWidth={width}
							/>
							<RunDetailTodos details={details} paneWidth={width} />
							<RunDetailWakes
								details={details}
								sessionId={resolvedSessionId}
								cancel={wakeCancelState.section}
								identity={wakeAida}
							/>
							<RunDetailMonitors
								details={details}
								cancel={monitorCancelState.section}
							/>
							<RunDetailMcp
								servers={deriveMcpServers(mcpServers, mcpErrors, mcpOperations)}
								grantRunning={mcpGrantInFlight(mcpOperations)}
								remedy={remedy}
								paneWidth={width}
							/>
						</div>
					)}
				</section>
			</PaneSlot>
		</>
	);
};

/** The chat column with the real header, optionally with the pane beside it. */
const ChatColumn = ({
	details,
	mcpServers = [],
	mcpErrors = {},
	mcpOperations = [],
	remedy = mcpRemedy(),
	controls = monitorControls(),
	wakeControls: wakeCancel = wakeControls(),
	jobControls: jobWrite = jobControls(),
	wakeAida = AIDA_UNKNOWN,
	childrenOpenable = true,
	openPanel = false,
	readerChildId = null,
	previewPage = null,
	pulses = {},
	width = 420,
	messagingEnabled = false,
	split,
}: {
	details: ReturnType<typeof deriveRunDetails>;
	mcpServers?: readonly Record<string, unknown>[];
	/**
	 * The canonical projection's failure text per server, which is the only place
	 * the runtime states WHY one is down (`McpServerRow.errorText`; round 1,
	 * U1-8). Optional, like the field itself: a story that supplies none frames
	 * the remedy line.
	 */
	mcpErrors?: Readonly<Record<string, string>>;
	/** The read's own `operations`, which is where a row's grant state comes from. */
	mcpOperations?: readonly Record<string, unknown>[];
	remedy?: McpRemedyControls;
	controls?: MonitorControls;
	/** The pane's wake write controls, one section over from `controls`. */
	wakeControls?: WakeControls;
	/** The pane's job write controls, one section over from `wakeControls`. */
	jobControls?: JobControls;
	/** What the pane knows about the chief of staff, for the wakes guard. */
	wakeAida?: AidaWakeIdentity;
	childrenOpenable?: boolean;
	openPanel?: boolean;
	readerChildId?: string | null;
	previewPage?: DesktopChildTranscriptPage | null;
	pulses?: Record<string, number>;
	width?: number;
	/** See `RunPane`'s props of the same names. */
	messagingEnabled?: boolean;
	split?: { on: boolean; onToggle: () => void };
}) => {
	const rows = deriveMcpServers(mcpServers, mcpErrors, mcpOperations);
	/*
	 * The pane's open state lives in the STORE, not in this prop: the prop decides
	 * whether the pane is drawn, and the store is what the trigger's pressed state,
	 * its label and its dot rule read. A story that drew the pane without setting
	 * the store would photograph a pressed-state-free button over an open pane —
	 * which is a frame of a state the app cannot reach.
	 */
	useEffect(() => {
		useUiPreferencesStore.setState({
			isRightCanvasOpen: openPanel,
		});
	}, [openPanel]);
	return (
		<div className="flex h-screen overflow-hidden bg-canvas">
			<div className="flex min-w-0 flex-1 flex-col">
				<ChatHeader
					agentName="Core"
					description="Invoices workspace · on this machine"
					onOpenOptions={() => undefined}
					runDetails={details}
					mcpServers={rows}
				/>
				<TranscriptGround />
			</div>
			{/*
			 * The pane is mounted only when the pane shape is being photographed, and
			 * the header still receives `listOnScreen` when it is not: that is what
			 * makes the dot's rule visible in a CLOSED-panel frame.
			 */}
			{openPanel && (
				<RunPane
					details={details}
					mcpServers={mcpServers}
					mcpErrors={mcpErrors}
					mcpOperations={mcpOperations}
					remedy={remedy}
					controls={controls}
					wakeControls={wakeCancel}
					jobControls={jobWrite}
					wakeAida={wakeAida}
					childrenOpenable={childrenOpenable}
					readerChildId={readerChildId}
					previewPage={previewPage}
					width={width}
					pulses={pulses}
					messagingEnabled={messagingEnabled}
					split={split}
				/>
			)}
		</div>
	);
};

/**
 * The swap's own ground: the real chat column, with the store in the swap state
 * being photographed.
 *
 * **The canvas pane is not drawn in the `canvas-open` frame, and that is a
 * deliberate limit rather than an omission.** `ChatContent`'s canvas branch
 * mounts the real editor against a conversation's document set, and a story that
 * leaves that set unseeded hangs before it paints (`canvas.stories.tsx` supplies
 * the set explicitly for exactly that reason); the canvas pane's own pixels are
 * `canvas-workspace`'s evidence set, not this one's. What this PR changed about
 * the canvas is the TRIGGER's rule — the retired `!isCanvasOpen` gate is gone —
 * so the frame that owes a picture is the chat column with the canvas open and
 * the run trigger present and unpressed, which is what it shows.
 */
const SwapGround = ({
	canvasOpen,
	runOpen,
	input,
	panelWidth = 420,
}: {
	canvasOpen: boolean;
	runOpen: boolean;
	input: RunDetailsInput;
	panelWidth?: number;
}) => {
	const details = deriveRunDetails(input);
	useEffect(() => {
		useUiPreferencesStore.setState({
			isRightCanvasOpen: canvasOpen || runOpen,
		});
	}, [canvasOpen, runOpen]);
	return (
		<div className="flex h-screen overflow-hidden bg-canvas">
			<div className="flex min-w-0 flex-1 flex-col">
				<ChatHeader
					agentName="Core"
					description="Invoices workspace · on this machine"
					onOpenOptions={() => undefined}
				/>
				<TranscriptGround />
			</div>
			{runOpen && <RunPane details={details} width={panelWidth} />}
		</div>
	);
};

/**
 * The canvas is closed in every one of these frames, which is what the trigger's
 * own swap rules require of it. Set explicitly rather than assumed: the
 * preference is persisted, so a viewer who opened the canvas in another story
 * would otherwise find the pane's state missing for a reason nothing on screen
 * explains.
 */
const withCanvasClosed = (Story: () => ReactNode) => {
	useEffect(() => {
		useUiPreferencesStore.setState({ isRightCanvasOpen: false });
	}, []);
	return <Story />;
};

/**
 * Click a control and hold the shutter until the state it produces is on screen.
 *
 * ONE implementation of the shutter protocol, not two (review R1-3): this is
 * `usePressFlow` with a single step, kept because most flows are one press. Two
 * things change for the better by delegating rather than re-implementing - the
 * step waits for its own control (`waitFor`), so a missing control holds the
 * shutter instead of photographing the state it should have left, and the release
 * is the generalisation's two agreeing polls rather than one, which is what stops
 * a capture landing on a frame mid-swap.
 */
const useClickAndWait = (selector: string, settleSelector: string) =>
	usePressFlow([{ press: selector, waitFor: selector }], () =>
		Boolean(document.querySelector(settleSelector)),
	);

/*
 * A real, tiny PNG (72x44, 425 bytes) for the child-scoped attachment story.
 *
 * Deliberately NOT a `data:` URI in the fixture page: the claim this frame has to
 * carry is that the READER resolves a durable digest through the child-scoped
 * relay, and an inline image would bypass the relay entirely and prove nothing
 * about it. Real bytes also mean the picture is a picture rather than a solid
 * swatch, so a reader can tell "the image rendered" from "the box rendered".
 */
const CHILD_IMAGE_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAEgAAAAsCAIAAABJ6mlcAAABcElEQVR42sWZwW3DMBRD3zwdoFNljJ47VYcpkEtHaAoHQlDb0rdlksC/RSD0HIjgB/m+/wzn7fNjma/b++Y8fqrotMPraVJ1nc1rtKFOtQc2T9WUi195SPU4xiTV0W8sonpVXk5SpNpTnKdalOsvokLVA7ucqvN3TVI15dfzVKg2FS+hKr7P4SNf6+Ch2gPTeTJDqrVihOqoJ2Og2gS7hKpzH/pU/xRTVCfci3YbEdVa2UD1BBsGgizVOffCmd9sVE8wW347QXXavXDmNxvVH5gzvx2lmnEvnPmtc5vLPRlnfjtENeleOPObc6fGmd+cOzXO/ObcqTEnHdtOTZBKulNjTjq2nZoUlXqnxpx0bDs1ESrDTo0zvzl3apz5zblT48xvzp2abCei82SynYjOk8l2IjpPJtuJ6DyZbCei82SynYjOk8l2IjpPJtuJ6DyZbCei82SynYjOk8l2IjpPJtuJ6DyZbCei82SynYjOk38Bx1I58CGSeMgAAAAASUVORK5CYII=";

const CHILD_IMAGE_PNG_BYTES = Uint8Array.from(
	atob(CHILD_IMAGE_PNG_BASE64),
	(character) => character.charCodeAt(0),
);

/**
 * Answer the reader's child-scoped attachment fetch with real bytes.
 *
 * WHY A STUB IS THE HONEST INSTRUMENT HERE. A Storybook frame has no backend, so
 * a durable digest can only ever render the unavailable note — which is exactly
 * what the set used to show and what R2-1 was about. The relay is the seam the
 * renderer owns: `useAttachmentUrl` builds the op and main owns the URL, so
 * answering that op with bytes proves the RENDERER's half (the scope reaches
 * `desktopMedia`, the op is the child-scoped one, the bytes paint) and says
 * nothing about the backend route, whose mapping is pinned in
 * `scripts/desktop-contract.test.mjs` and exercised against a running server by
 * the QA round.
 *
 * It answers ONLY the fixture's digest and op; anything else gets a 404, so a
 * scope regression shows up as the unavailable note in the frame rather than as
 * a picture borrowed from a stub that answered everything.
 *
 * Installed during the decorator's RENDER rather than in an effect, and that is
 * load-bearing: React runs a child's effects before its parent's, so an effect
 * here would land after the reader's own fetch had already gone out. Each
 * captured frame is a fresh document, so the stub does not outlive it.
 */
const installChildImageRelay = () => {
	// biome-ignore lint/suspicious/noExplicitAny: the preload bridge is a mock here.
	const api = (window as any).api ?? {};
	api.desktop = {
		...api.desktop,
		media: async (request: { op?: string; digest?: string }) =>
			request.op === "subagents.attachment" &&
			request.digest === "0f1e2d3c4b5a69788796a5b4c3d2e1f0"
				? {
						status: 200,
						kind: "bytes",
						mimeType: "image/png",
						data: CHILD_IMAGE_PNG_BYTES,
					}
				: { status: 404, kind: "error", detail: "Not in this story." },
	};
	// biome-ignore lint/suspicious/noExplicitAny: the preload bridge is a mock here.
	(window as any).api = api;
};

/**
 * Hold the shutter until the story's picture has DECODED.
 *
 * `ImageAttachment` keeps the frame reserved and `opacity-0` until the image
 * decodes, so a frame taken between mount and decode is an empty box — the same
 * failure mode as Storybook's own spinner, and just as indistinguishable from a
 * real frame in a directory listing. On exhaustion nothing is released, which
 * makes the rig throw on this story rather than photograph the wrong state
 * (`useClickAndWait`'s rule).
 */
const useWaitForPaintedImage = () => {
	useEffect(() => {
		document.documentElement.dataset.capturePending = "1";
		const poll = window.setInterval(() => {
			/* The attachment's own blob URL, not "any image on the page": the header
			   carries glyphs too, and waiting on the first `img` would release the
			   shutter without the attachment having decoded at all. */
			const image = [
				...document.querySelectorAll<HTMLImageElement>("img"),
			].find((element) => element.src.startsWith("blob:"));
			if (!image || !image.complete || image.naturalWidth === 0) return;
			window.clearInterval(poll);
			document.documentElement.removeAttribute("data-capture-pending");
		}, 40);
		return () => {
			window.clearInterval(poll);
			document.documentElement.removeAttribute("data-capture-pending");
		};
	}, []);
};

/**
 * Poll the DOM for the state the previous step was supposed to produce, then run
 * the next step.
 *
 * A frame budget rather than a clock: the state arrives one paint after the step
 * that causes it, and a fixed sleep would be a race that only ever gets won by
 * luck. On exhaustion nothing is released, which leaves `data-capture-pending`
 * set and makes the rig THROW on this story rather than photograph whatever
 * happened to be on screen — a frame of the wrong state is indistinguishable
 * from one of the right state in a directory listing.
 */
/**
 * The trigger's attention dot. It carries a `data-` hook for the same reason the
 * trigger does: a rig that cannot find an element photographs the wrong state,
 * and a frame of a state with no dot is indistinguishable from a frame of the
 * state where the dot rule broke.
 */
const DOT = "[data-run-panel-dot]";

const whenState = (
	present: boolean,
	selector: string,
	done: () => void,
): (() => void) => {
	let frame = 0;
	let cancelled = false;
	const tick = () => {
		if (cancelled) return;
		const found = document.querySelector(selector) !== null;
		if (found === present) {
			done();
			return;
		}
		if (frame++ > 600) return;
		requestAnimationFrame(tick);
	};
	requestAnimationFrame(tick);
	return () => {
		cancelled = true;
	};
};

/**
 * The MCP ledger's whole discipline, against the REAL trigger (§ 3.4, § 7.3).
 *
 * The rule this frame set exists for is `seen' = seen ∩ problems`: a server
 * acknowledged while broken and later repaired must be able to announce itself
 * AGAIN, because the set prunes before it unions. That is a sequence rather than
 * a state, and the ORDER matters more than it looks:
 *
 *   0. closed, one server broken              → dot ON  (unseen problem)
 *   1. the list on screen                     → dot OFF (acknowledged while shown)
 *   2. the same server HEALS while the list is shown → the ledger PRUNES it
 *   3. the panel closes                       → dot OFF (nothing outstanding)
 *   4. it breaks again, panel shut            → dot ON AGAIN (the re-arm)
 *
 * The heal has to happen while the list is ON SCREEN, because that is when the
 * trigger evaluates the ledger — pruning is part of "showing the list", not an
 * event of its own. A sequence that healed while the panel was shut would leave
 * the server in `seen` forever and the re-arm could never be photographed, which
 * is exactly what the first cut of this story did (it timed out, loudly, because
 * the shutter is held until the final state arrives).
 *
 * `stop` chooses which end of it is photographed. Nothing here is simulated: it
 * is the production `ChatHeader` (and therefore the production trigger and its
 * two ledgers) with the same props `chat-page.tsx` passes, and the rows and their
 * words come from the same fixtures the single-state frames use.
 *
 * **The run here is `idle()`, and the sequence used to run on `bothInFlight()`.**
 * That fixture carries two RUNNING children, and the trigger's dot gained a second
 * fact at that point in the record: `!listOnScreen && openChildren > 0` draws the
 * dot in `info` (`docs/composer-activity-chips.md` § 5). So step 2 — "closed,
 * still broken, dot OFF: the acknowledgement HOLDS" — stopped being true, and not
 * because the MCP ledger broke: with the pane shut and a child running the dot is
 * SUPPOSED to be up. Two facts, one mark, and this story is about the MCP one, so
 * it runs on the fixture where the other fact is absent. `idle()` also makes the
 * frame say exactly what it is about: the pane's only section is the MCP list, so
 * every dot state here has one possible cause, and the run-side blip has its own
 * frame (`trigger-activity-dot`).
 */
const DotAckGround = ({ stop }: { stop: "acknowledged" | "rearmed" }) => {
	const details = useMemo(() => deriveRunDetails(fixtures.idle()), []);
	const [raw, setRaw] = useState(() => fixtures.mcpAuthRequired());
	const [open, setOpen] = useState(false);
	const [step, setStep] = useState(0);
	// One source for both the header's ledger and the pane's rows, so the panel
	// cannot be showing one state while the dot answers another.
	const rows = useMemo(() => deriveMcpServers(raw), [raw]);

	useEffect(() => {
		document.documentElement.dataset.capturePending = "1";
		return () => {
			document.documentElement.removeAttribute("data-capture-pending");
		};
	}, []);

	useEffect(() => {
		const release = () =>
			document.documentElement.removeAttribute("data-capture-pending");
		switch (step) {
			case 0:
				// Closed on a broken server: an unseen problem, so the dot is up.
				// The step only advances once the dot is actually on screen.
				return whenState(true, DOT, () => {
					setOpen(true);
					setStep(1);
				});
			case 1:
				// The list is on screen now, so the ledger acknowledges the problem
				// while it is shown. `acknowledged` stops here (with the pane shut
				// again); `rearmed` heals the server WITH the list still shown,
				// which is the only moment the prune can run.
				return whenState(false, DOT, () => {
					if (stop === "acknowledged") {
						setOpen(false);
						setStep(2);
						return;
					}
					setRaw(fixtures.mcpAllConnected());
					setStep(3);
				});
			case 2:
				// Closed, still broken, dot off: the acknowledgement HOLDS.
				return whenState(false, DOT, release);
			case 3:
				// Every row reads `connected` with the list shown, so the ledger
				// prunes the server it had acknowledged.
				return whenState(false, DOT, () => {
					setOpen(false);
					setStep(4);
				});
			case 4:
				return whenState(false, DOT, () => {
					setRaw(fixtures.mcpAuthRequired());
					setStep(5);
				});
			default:
				// Broken again with the panel shut: the dot is BACK, because the
				// ledger no longer holds this server. This is the re-arm.
				return whenState(true, DOT, release);
		}
	}, [step, stop]);

	useEffect(() => {
		useUiPreferencesStore.setState({
			isRightCanvasOpen: open,
		});
	}, [open]);

	return (
		<div className="flex h-screen overflow-hidden bg-canvas">
			<div className="flex min-w-0 flex-1 flex-col">
				<ChatHeader
					agentName="Core"
					description="Invoices workspace · on this machine"
					onOpenOptions={() => undefined}
					runDetails={details}
					mcpServers={rows}
				/>
				<TranscriptGround />
			</div>
			{open && <RunPane details={details} mcpServers={raw} />}
		</div>
	);
};

/*
 * THE BRIDGE IS AT MODULE SCOPE, for the three `ReaderComposer*` stories: the
 * reader's foot now mounts the shared `MessageInput`, which reaches
 * `window.electron.ipcRenderer` from a passive mount effect (the platform probe,
 * the speech manager's palette door), and a mock installed by a decorator
 * arrives a commit too late — `composer-status-row.stories.tsx` and
 * `composer-band.stories.tsx` install it here for the same reason. Every
 * earlier story in this file paints the read-only foot and never reaches it.
 */
window.electron = {
	...(window.electron ?? {}),
	ipcRenderer: {
		...(window.electron?.ipcRenderer ?? {}),
		on: () => () => {},
		removeListener: () => window.electron.ipcRenderer,
		send: () => {},
		invoke: async (channel: string) =>
			channel === "get-platform-info"
				? { platform: "darwin" }
				: { canceled: true, filePaths: [] },
	},
} as typeof window.electron;

const meta: Meta = {
	title: "Chat/Run panel",
	parameters: { layout: "fullscreen" },
};
export default meta;

type Story = StoryObj;

/* ------------------------------------------------------------------ */
/* The trigger, and an empty panel                                     */
/* ------------------------------------------------------------------ */

/**
 * The icon on screen with NOTHING in flight and nothing open.
 *
 * The old design's "no button" state, inverted: its trigger was gated on
 * `hasRunDetails`, so this was the frame in which the surface did not exist.
 */
export const TriggerIdle: Story = {
	render: () => <ChatColumn details={deriveRunDetails(fixtures.idle())} />,
	decorators: [withCanvasClosed],
};

/**
 * The trigger's two HOVER grounds (design review round 2, D2-1).
 *
 * A pointer cannot be photographed from a story, so the rig dispatches a real
 * `Input.dispatchMouseEvent` at `[data-run-panel-trigger]` before the shutter
 * (`capture-evidence.mjs`'s tuple option, the same CDP the scroll-paging
 * harness uses). The pair either side of these two is `trigger-idle` (closed at
 * rest) and `panel-empty` (open at rest), so the four states are four frames:
 * `canvas` / `elevated` / `accent-wash` / `accent-wash`.
 *
 * The OPEN one is the frame the round was about: before the fix, hovering the
 * already-open trigger replaced its pressed ground with the hover ground, and
 * this frame is the proof that the wash survives the pointer.
 */
export const TriggerHover: Story = {
	render: () => <ChatColumn details={deriveRunDetails(fixtures.idle())} />,
	decorators: [withCanvasClosed],
};

export const TriggerOpenHover: Story = {
	render: () => (
		<ChatColumn details={deriveRunDetails(fixtures.idle())} openPanel={true} />
	),
	decorators: [withCanvasClosed],
};

/**
 * The panel open with nothing to show: one quiet line, no skeleton and no
 * placeholder rows. Unreachable through the retired popover, whose trigger did
 * not exist on a session with no work.
 */
export const PanelEmpty: Story = {
	render: () => (
		<ChatColumn details={deriveRunDetails(fixtures.idle())} openPanel={true} />
	),
	decorators: [withCanvasClosed],
};

/** A finished run: the roster is history and the plan contributes no open work. */
export const SettledHistory: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.settledHistory())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/* ------------------------------------------------------------------ */
/* The roster and the plan                                             */
/* ------------------------------------------------------------------ */

export const RosterOnly: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.subagentsOnly())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The roster's MEMBERSHIP, on the wire that produces the question (`§ 4`).
 *
 * The payload carries five rows and only two of them are roster members: a
 * running child's OWN `bash` job and the root session's own `bash` job (both
 * `type: "bash"` — the only word the wire has for a tool row — with `agent_role`
 * null and `session_id` null), and a `task` row
 * whose `parent_job_id` is a child on the same list — a grandchild. The frame
 * must show exactly the two members, tally them as the only work in flight, and
 * carry no row for the tool calls or for the grandchild, which belongs to
 * `job-audit`'s own `1 child` control (`reader-child-controls` is that half).
 *
 * Why this story exists rather than a real-child frame: the defect (round 1,
 * Q1/U1-4/Q2) is a DERIVATION rule, and a fixture can put the three shapes on
 * one list at once — the live run could only produce the tool rows while the
 * parent turn was streaming, and the nested row at all only from a real nested
 * delegation.
 */
export const RosterMembers: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.rosterMembers())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The pane with REAL callbacks and real state, for a keyboard walk. Deliberately
 * NOT a frame, and deliberately not in `scripts/capture-evidence.mjs`'s STORIES.
 *
 * Every photographed story leaves `onReaderChildChange` and `onClose` as no-ops,
 * because a still cannot carry a key press: a frame is identical whether or not
 * Back pops a level, and whether or not focus landed anywhere. The rules round 1
 * settled are keyboard-visible ONLY — focus entering a reader as it opens,
 * `Escape` fired from the TRIGGER (which lives outside the pane), and Back either
 * popping one level or, at the first level, returning to the roster with the pane
 * still open — so what they need is a pane whose callbacks move real state, and a
 * driver that presses the keys. This is that pane: the same `RunPanel`, mounted
 * the way `chat-content.tsx` mounts it, with `readerChildId` and the store's open
 * flag as state.
 *
 * The keyboard half is also asserted executably, in
 * `scripts/run-panel-navigation.test.mjs`, which mounts THIS harness rather than a
 * second reproduction: the mount, the pop and the landing (including where focus
 * goes) are read from this component's real state, so the two cannot drift.
 *
 * A photograph of it would be a picture of the harness (whatever the walk last
 * pressed), so it contributes no frame and is absent from the sweep on purpose.
 */
const InteractiveGround = () => {
	/*
	 * The pane's open state is the STORE's, exactly as `chat-content.tsx` keeps
	 * it, and not local state: the trigger toggles that flag directly, and a
	 * harness that owned a second copy would photograph a pane that stayed open
	 * while the store said closed — the one thing a keyboard walk must not be
	 * confused by, since closing the pane is half of what it presses keys at.
	 */
	const open = useUiPreferencesStore((state) => state.isRightCanvasOpen);
	const setRunPanelOpen = useUiPreferencesStore(
		(state) => state.setRightCanvasOpen,
	);
	const [readerChildId, setReaderChildId] = useState<string | null>(null);
	const details = useMemo(() => deriveRunDetails(fixtures.rosterMembers()), []);
	const page = useMemo(() => fixtures.childPage({ includeTool: true }), []);
	useEffect(() => {
		useUiPreferencesStore.setState({
			isRightCanvasOpen: true,
		});
	}, []);
	// The pane's reader belongs to one session's lineage: closing the pane drops
	// it, which is `chat-content.tsx`'s own rule.
	useEffect(() => {
		if (!open) setReaderChildId(null);
	}, [open]);
	return (
		<div className="flex h-screen overflow-hidden bg-canvas">
			<div className="flex min-w-0 flex-1 flex-col">
				<ChatHeader
					agentName="Core"
					description="Invoices workspace · on this machine"
					onOpenOptions={() => undefined}
				/>
				<TranscriptGround />
			</div>
			{open && (
				<RunPane
					details={details}
					readerChildId={readerChildId}
					previewPage={page}
					onReaderChildChange={setReaderChildId}
					onClose={() => setRunPanelOpen(false)}
				/>
			)}
		</div>
	);
};

export const InteractivePane: Story = {
	render: () => <InteractiveGround />,
};

/**
 * The same pane with a page that arrives LATE, and a control outside it that the
 * operator could be using meanwhile. Round 3's R3-4 is a claim about who owns the
 * caret when that page lands — a claim no still can carry and no fixture can hold
 * in one frame — so the state is driven here and read by a driver: the story
 * opens on the child's `pending` line and swaps in a readable page after a beat,
 * which leaves a window for a driver to put focus on the stand-in composer
 * outside the pane and check that the arrival leaves it there. Not in STORIES.
 */
const LatePageGround = () => {
	const [page, setPage] = useState(() =>
		fixtures.childPage({ state: "pending" }),
	);
	const details = useMemo(() => deriveRunDetails(fixtures.rosterMembers()), []);
	useEffect(() => {
		useUiPreferencesStore.setState({
			isRightCanvasOpen: true,
		});
		/*
		 * 2.5 s: long enough for a driver to take focus deliberately, short enough
		 * that the walk is not waiting on the clock.
		 */
		const timer = setTimeout(
			() => setPage(fixtures.childPage({ includeTool: true })),
			2500,
		);
		return () => clearTimeout(timer);
	}, []);
	return (
		<div className="flex h-screen overflow-hidden bg-canvas">
			<div className="flex min-w-0 flex-1 flex-col">
				<ChatHeader
					agentName="Core"
					description="Invoices workspace · on this machine"
					onOpenOptions={() => undefined}
				/>
				{/* The one thing the story adds: somewhere else to be typing. */}
				<button
					type="button"
					data-harness-composer=""
					className="w-40 text-left text-ink-muted"
				>
					Composer stand-in
				</button>
				<TranscriptGround />
			</div>
			<RunPane details={details} readerChildId="job-audit" previewPage={page} />
		</div>
	);
};

export const InteractiveLatePage: Story = {
	render: () => <LatePageGround />,
};

/*
 * The two exits from a reader, driven by real presses and held to their landing.
 *
 * WHY THESE ARE FRAMES AND THE KEYBOARD STATES ARE NOT. Every other rule round 1
 * settled is invisible to a still, because the two states differ by which
 * component is mounted and a photograph of a panel that stayed open is a
 * photograph of a panel that stayed open. These three are the exception, and that
 * is what the operator's report was: pressing Back at the FIRST level closed the
 * pane, so "Back" and "Close run details" were the same control with two labels.
 * A press moves the tree, and the tree is what a frame shows.
 *
 * The press sequence is DRIVEN HERE rather than by the rig, because the rig moves
 * a pointer and cannot click one control and then another: it opens a story and
 * takes a frame. So the story performs its own walk and holds the shutter with
 * `data-capture-pending` (the convention above), releasing it when the walk has
 * LANDED - polled from the DOM, since a fixed sleep is a race a frame can lose
 * silently.
 *
 * The landing predicates are stated so that the PRE-CHANGE tree also settles,
 * and that is deliberate: `back-to-roster` photographed against the fix and
 * against `origin/main` is the before/after pair, and a predicate that only
 * released on the fixed tree would make the rig throw on the old one instead of
 * showing the reviewer what the operator saw (the pane gone).
 */
type PressStep = {
	/** The state the previous step must have produced before this press lands. */
	waitFor: string;
	/** The control to press, found at that point. */
	press: string;
};

const PANE_HOOK = "[data-run-panel-pane]";
const ROW_HOOK = "[data-run-panel-row]";
const READER_HOOK = 'nav[aria-label="Subagent path"]';
const BACK_CONTROL = 'button[aria-label="Back"]';
const CLOSE_CONTROL = 'button[aria-label="Close run details"]';
const DESCEND_CONTROL = 'button[aria-label="Open 1 child subagent"]';
const MEMBER_ROW = '[data-run-panel-row="job-audit"] button';
const MEMBER_CRUMB = `${READER_HOOK} [aria-current="page"]`;

/**
 * Run a list of presses in order, then release the shutter on the landing.
 *
 * Each step waits for the previous one's state, so the walk is a chain of
 * observed facts rather than a chain of timeouts. The landing is polled twice
 * over for the same answer: one poll can catch a frame mid-swap, two cannot.
 */
const usePressFlow = (steps: PressStep[], landed: () => boolean) => {
	const config = useRef({ steps, landed });
	config.current = { steps, landed };
	useEffect(() => {
		document.documentElement.dataset.capturePending = "1";
		let index = 0;
		let agrees = 0;
		const poll = window.setInterval(() => {
			const { steps: sequence, landed: isLanded } = config.current;
			if (index < sequence.length) {
				const step = sequence[index];
				if (!document.querySelector(step.waitFor)) return;
				const target = document.querySelector<HTMLElement>(step.press);
				if (!target) return;
				target.click();
				index += 1;
				return;
			}
			agrees = isLanded() ? agrees + 1 : 0;
			if (agrees < 2) return;
			window.clearInterval(poll);
			document.documentElement.removeAttribute("data-capture-pending");
		}, 40);
		return () => {
			window.clearInterval(poll);
			document.documentElement.removeAttribute("data-capture-pending");
		};
	}, []);
};

/**
 * The pane with real state and real callbacks, walking to one landing.
 *
 * The same composition as `InteractiveGround` (real `ChatHeader`, real pane)
 * because the frame has to show the defect where the operator met it: the pane
 * inside the app, not a pane on its own ground. The header is what makes the
 * `before` frame legible - the transcript is still there, and the trigger is
 * back to its unpressed state.
 */
const PaneFlowGround = ({
	steps,
	landed,
}: {
	steps: PressStep[];
	landed: () => boolean;
}) => {
	const open = useUiPreferencesStore((state) => state.isRightCanvasOpen);
	const setRunPanelOpen = useUiPreferencesStore(
		(state) => state.setRightCanvasOpen,
	);
	const [readerChildId, setReaderChildId] = useState<string | null>(null);
	const details = useMemo(() => deriveRunDetails(fixtures.rosterMembers()), []);
	const page = useMemo(() => fixtures.childPage({ includeTool: true }), []);
	useEffect(() => {
		useUiPreferencesStore.setState({
			isRightCanvasOpen: true,
		});
	}, []);
	useEffect(() => {
		if (!open) setReaderChildId(null);
	}, [open]);
	usePressFlow(steps, landed);
	return (
		<div className="flex h-screen overflow-hidden bg-canvas">
			<div className="flex min-w-0 flex-1 flex-col">
				<ChatHeader
					agentName="Core"
					description="Invoices workspace · on this machine"
					onOpenOptions={() => undefined}
				/>
				<TranscriptGround />
			</div>
			{open && (
				<RunPane
					details={details}
					readerChildId={readerChildId}
					previewPage={page}
					onReaderChildChange={setReaderChildId}
					onClose={() => setRunPanelOpen(false)}
				/>
			)}
		</div>
	);
};

/**
 * WHERE THE DEFECT LIVES: the first-level exit (`§ 5.5`).
 *
 * A member's reader, then Back. The fixed tree lands on the roster with the pane
 * still open; `origin/main`'s tree lands on the chat with no pane at all, and
 * `docs/evidence/run-panel-back-before/` is that second reading, taken from the
 * same story. The landing predicate releases on either - see the note above.
 */
export const BackToRoster: Story = {
	render: () => (
		<PaneFlowGround
			steps={[
				{ waitFor: ROW_HOOK, press: MEMBER_ROW },
				{ waitFor: READER_HOOK, press: BACK_CONTROL },
			]}
			landed={() =>
				Boolean(document.querySelector(ROW_HOOK)) ||
				!document.querySelector(PANE_HOOK)
			}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The rule that is UNCHANGED: one level up while there is a level to pop.
 *
 * From the member's page, descend to its child (the `1 child` control), then
 * Back: the landing is the MEMBER's page, not the roster and not the chat. The
 * predicate names the member's own crumb so a frame can only be taken once that
 * page is on screen.
 */
export const BackPop: Story = {
	render: () => (
		<PaneFlowGround
			steps={[
				{ waitFor: ROW_HOOK, press: MEMBER_ROW },
				{ waitFor: DESCEND_CONTROL, press: DESCEND_CONTROL },
				{ waitFor: BACK_CONTROL, press: BACK_CONTROL },
			]}
			landed={() => {
				const crumb = document.querySelector(MEMBER_CRUMB)?.textContent ?? "";
				return crumb.startsWith("Audit");
			}}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The control that DOES close the pane, in the same bar and the same state the
 * other two are pressed from (`PanelRightClose`).
 */
export const CloseFromReader: Story = {
	render: () => (
		<PaneFlowGround
			steps={[
				{ waitFor: ROW_HOOK, press: MEMBER_ROW },
				{ waitFor: CLOSE_CONTROL, press: CLOSE_CONTROL },
			]}
			landed={() => !document.querySelector(PANE_HOOK)}
		/>
	),
	decorators: [withCanvasClosed],
};

export const TodosOnly: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.todosFlat())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

export const BothInFlight: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The JOBS section, which is the pane's third live list and the section the
 * composer's jobs chip points at (`docs/composer-activity-chips.md` § 4).
 *
 * Two running tool rows and one settled one, with a child above them: the settled
 * row is on the wire and is deliberately NOT drawn, so this frame is also the
 * slice's evidence. The rows are quiet by construction — a `bash` row has no
 * `session_id`, so there is no reader to open — and what a reader sees is the
 * label, the state mark, the state in words and the elapsed clock.
 */
export const JobsInFlight: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.jobsInFlight())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The jobs ALONE: no child and no plan, so the Jobs section is the only section
 * the pane has to draw — and the composer's own row, in the same state, holds one
 * chip. The pair with `panel-empty` above is the whole difference `openJobs` makes
 * to the pane: one section and its rows instead of a quiet line.
 */
export const JobsOnly: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.jobsOnly())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/* ------------------------------------------------------------------ */
/* Wakes (`docs/composer-wakes.md`)                                    */
/* ------------------------------------------------------------------ */

/**
 * The Wakes section with one schedule: a session armed and nothing else.
 *
 * The state the feature exists for, and the one with no comparable frame before
 * it: a session whose only pending thing is a FUTURE event. The pane draws one
 * section, the composer's row above it draws one chip, and the pair is what the
 * operator's report was about — "wakes don't show anywhere".
 */
export const WakesOnly: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * Three cadences on ONE list, published out of due order.
 *
 * The section's ordering claim, which a fixture in due order would hide: the wire
 * arrives `w2`, `w1`, `w4`, `w3` (the backend's creation order) and the rows read
 * `w3`, `w2`, `w1`, `w4` — which is what `chat-run-panel/wakes-recurring` shows,
 * and the sequence this docblock got wrong until agent review round 1's nit 4
 * checked it against the committed frame. The cadence claim is the other half —
 * `once`, an unbounded `every 1h30m`, and the limit-bounded `every 6h · 3 left` —
 * which is the shape a reader has to be able to tell apart to know which wake is
 * which.
 */
export const WakesRecurring: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesRecurring())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * Nine schedules: the whole list, which is now every one of them.
 *
 * `WAKE_ROW_CAP` is `MAX_WAKE_SCHEDULES = 16` (UX round 1's U1), so nine renders
 * nine rows and this band shows the list rather than a truncation of it. The
 * argument the six-row cap carried — "without a cap the section would push the
 * plan and the roster off the pane" — is the one U1 measured false (the panes'
 * other list SHEDS rather than scrolls, so a 24-item plan leaves the region 9px of
 * scroll); what it bought was the operator's ask unkept. The marker still exists
 * for a payload past the declared 16 and is a STATEMENT, not a control — nothing
 * in this pane can put a shed wake back — which is why it wears the disabled
 * disclosure the plan's shed count wears rather than the roster's `Show N more`.
 */
export const WakesMany: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesMany())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * One wake whose prompt is longer than the row can show.
 *
 * The truncation claim: the message is the one unbounded, authored string on a
 * wake row, so it clamps at two lines while the whole text stays readable on
 * hover and in the accessible name. The pair is `wakes-only` above, whose prompt
 * fits — an ellipsis with nothing beside it is not a comparison.
 */
export const WakeLongMessage: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakeLongMessage())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * A plan and an armed wake together, which is what most real sessions look like.
 *
 * Two sections in one scroll region and two count chips on the row above them,
 * with the goal absent — the `FIRST_CHIP` rule's two-leading-chips case, where the
 * plan takes the row's content edge and the wake chip follows it in the same
 * 8px gutter rather than in a second one.
 */
export const WakesAndPlan: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesAndPlan())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The same section at the pane's 320px floor.
 *
 * The width the design record's own risk section names: a due label carrying a
 * date, a zone and a cadence is the longest first line any section draws, so this
 * is where the label has to yield rather than the cadence, and where a long prompt
 * clamps in the narrowest column the pane can be dragged to.
 */
export const WakesFloor320: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesRecurring())}
			width={320}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/* ------------------------------------------------------------------ */
/* Monitors (the monitor design doc § 12)                              */
/* ------------------------------------------------------------------ */

/**
 * The Monitors section with one watch: a session watching something and nothing
 * else.
 *
 * The state the feature exists for — a standing READ-ONLY check that reports only
 * what changed, so between deliveries the transcript says nothing and this pane is
 * the only place the watch exists. The pane draws one section and the composer's
 * row above it draws one chip.
 */
export const MonitorsOnly: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsOnly())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * Three health states on one list, published out of due order.
 *
 * The section's ordering claim (the wire arrives `m2`, `m3`, `m1` and the rows
 * read `m1`, `m2`, `m3`) and the health ink's whole vocabulary in one frame: a
 * live watch, one mid-ladder (`3 failed`), and one the ladder parked (its slot
 * reads `disabled` and its tail the reason the counters carry). The disabled row
 * sorts last because it has no due slot — the soonest-first rule's own edge.
 */
export const monitorsHealth: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsHealth())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * Nine monitors: one past `MONITOR_ROW_CAP`, so the section truncates and its
 * marker is in frame.
 *
 * The marker is a STATEMENT, not a control — nothing in this pane can put a shed
 * monitor back — which is why it wears the disabled disclosure the plan's shed
 * count wears rather than the roster's `Show N more`.
 */
export const monitorsMany: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsMany())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * One watch whose description is longer than the row can show.
 *
 * The truncation claim: the description is the one unbounded, authored string on
 * a monitor row, so it clamps at two lines while the whole text stays readable on
 * hover and in the accessible name. The pair is `monitorsOnly` above, whose
 * description fits.
 */
export const MonitorLongDescription: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorLongDescription())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * Wakes and watches together, which is what a session doing both looks like.
 *
 * Two sections in one scroll region and two standing-fact chips on the row above
 * them, the wakes first — the TUI band's own order ("wake rows first, then a
 * monitor section"), which the chips follow for the same reason.
 */
export const monitorsAndWakes: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsAndWakes())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The same section at the pane's 320px floor.
 *
 * The health story's list in the narrowest column the pane can be dragged to: a
 * due label, an interval and a `last check` instant are the longest first line
 * the section draws, and the health tail is the clause that has to yield rather
 * than push the row wide.
 */
export const monitorsFloor320: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsHealth())}
			width={320}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/*
 * The cancel affordance (the design's cancel paragraph, this slice): one control
 * per row, revealed on hover and on focus-within, behind the shared confirmation.
 *
 * Three stills and a flow: the control under the rig's real pointer, the control
 * holding the keyboard's focus ring, the confirmation the press opens, and the
 * confirmation after a REFUSAL - the state where the dialog must stay open with
 * the backend's own sentence. The refused frame injects the route's own wording
 * (`routes/desktop_monitors.py`'s owner-present refusal, verbatim), so the
 * sentence photographed is the one the wire sends rather than a paraphrase.
 */

const MONITOR_CANCEL_SELECTOR = '[data-monitor-cancel="m1"]';

/** The route's owner-present refusal, verbatim (`monitors/arm.py`). */
const MONITOR_OWNER_REFUSAL =
	"This conversation is open in a running session, which owns its monitors. Nothing was written. Retry in a moment, or change them from that session.";

/**
 * The control under the rig's real pointer - `{ hover: ... }` in
 * `capture-evidence.mjs`, which asserts the element matches `:hover` before the
 * shutter.
 */
export const MonitorCancelHover: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsHealth())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The control with the keyboard's focus ring on it.
 *
 * `focus({ focusVisible: true })` rather than a bare `focus()` - the
 * `McpRemedyFocus` rule - because a programmatic focus is not treated as
 * keyboard focus by Chromium's heuristic, and the frame this story exists for is
 * the `:focus-visible` ring.
 */
const MonitorCancelFocusGround = () => {
	useEffect(() => {
		document
			.querySelector<HTMLButtonElement>(MONITOR_CANCEL_SELECTOR)
			?.focus({ focusVisible: true });
	}, []);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsHealth())}
			openPanel={true}
		/>
	);
};

export const MonitorCancelFocus: Story = {
	render: () => <MonitorCancelFocusGround />,
	decorators: [withCanvasClosed],
};

/**
 * The confirmation the row's control opens, reached by pressing the real
 * control (`useClickAndWait`'s rule): a frame of a dialog opened by hand would
 * be a frame of a state the app reaches by a different route.
 */
const MonitorCancelConfirmGround = () => {
	useClickAndWait(MONITOR_CANCEL_SELECTOR, '[role="dialog"]');
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsHealth())}
			openPanel={true}
		/>
	);
};

export const MonitorCancelConfirm: Story = {
	render: () => <MonitorCancelConfirmGround />,
	decorators: [withCanvasClosed],
};

/**
 * The confirmation after the route refused: it stays open with the backend's own
 * sentence in the danger ink and hands the keyboard back to Keep
 * (`delete-conversation-dialog.tsx`'s rule). The walk is the flow's two real
 * presses - the row's control, then the dialog's confirm - against a controls
 * object whose `cancel` answers the owner-present refusal.
 */
const MonitorCancelRefusedGround = () => {
	usePressFlow(
		[
			{ waitFor: MONITOR_CANCEL_SELECTOR, press: MONITOR_CANCEL_SELECTOR },
			{ waitFor: '[role="dialog"]', press: "[data-confirm-action]" },
		],
		() =>
			document
				.querySelector('[role="dialog"]')
				?.textContent?.includes(MONITOR_OWNER_REFUSAL) ?? false,
	);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsHealth())}
			openPanel={true}
			controls={monitorControls({
				cancel: async () => ({ ok: false, detail: MONITOR_OWNER_REFUSAL }),
			})}
		/>
	);
};

export const MonitorCancelRefused: Story = {
	render: () => <MonitorCancelRefusedGround />,
	decorators: [withCanvasClosed],
};

/**
 * The receipt's acknowledgement, before the canonical re-read catches up: a
 * cancel that LANDED closes the dialog and the row's control reads `Cancelled`
 * at once (disabled, in place) - where the row used to linger 2.5-13 s with no
 * acknowledgement at all (UX review round 1, U4). The walk is the confirm's own
 * two presses, against controls whose cancel answers `ok`.
 */
const MonitorCancelCancelledGround = () => {
	usePressFlow(
		[
			{ waitFor: MONITOR_CANCEL_SELECTOR, press: MONITOR_CANCEL_SELECTOR },
			{ waitFor: '[role="dialog"]', press: "[data-confirm-action]" },
		],
		() =>
			document.querySelector('[data-monitor-cancel-state="cancelled"]') !==
			null,
	);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsHealth())}
			openPanel={true}
		/>
	);
};

export const MonitorCancelCancelled: Story = {
	render: () => <MonitorCancelCancelledGround />,
	decorators: [withCanvasClosed],
};

/**
 * A refused attempt, DISMISSED: the row keeps the record - `Cancel refused`,
 * with the whole sentence on `title` - beside the live control that is the next
 * attempt which clears it (UX review round 1, U8). The walk is the flow's three
 * real presses: the row's control, the confirm, then Keep (waited for until the
 * refusal's own danger paragraph exists, so the dismissal cannot race the
 * write's window).
 */
const MonitorCancelRefusalRecordGround = () => {
	usePressFlow(
		[
			{ waitFor: MONITOR_CANCEL_SELECTOR, press: MONITOR_CANCEL_SELECTOR },
			{ waitFor: '[role="dialog"]', press: "[data-confirm-action]" },
			{
				waitFor: '[role="dialog"] p.text-danger',
				press: "[data-cancel-action]",
			},
		],
		() =>
			document.querySelector('[data-monitor-cancel-state="refused"]') !==
				null && document.querySelector('[role="dialog"]') === null,
	);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsHealth())}
			openPanel={true}
			controls={monitorControls({
				cancel: async () => ({ ok: false, detail: MONITOR_OWNER_REFUSAL }),
			})}
		/>
	);
};

export const MonitorCancelRefusalRecord: Story = {
	render: () => <MonitorCancelRefusalRecordGround />,
	decorators: [withCanvasClosed],
};

/**
 * A dismissed refusal at the pane's 320px floor: the state design round 1's D1
 * collision was worst in, because the `Cancel refused` mark widens the action
 * column by a further ~90px on top of the plain floor's squeeze. The walk is the
 * refusal-record flow's own three presses, at the same 320 width the floor story
 * uses, so the pair reads as the floor with and without the record.
 */
const MonitorsFloor320RefusalRecordGround = () => {
	usePressFlow(
		[
			{ waitFor: MONITOR_CANCEL_SELECTOR, press: MONITOR_CANCEL_SELECTOR },
			{ waitFor: '[role="dialog"]', press: "[data-confirm-action]" },
			{
				waitFor: '[role="dialog"] p.text-danger',
				press: "[data-cancel-action]",
			},
		],
		() =>
			document.querySelector('[data-monitor-cancel-state="refused"]') !==
				null && document.querySelector('[role="dialog"]') === null,
	);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.monitorsHealth())}
			width={320}
			openPanel={true}
			controls={monitorControls({
				cancel: async () => ({ ok: false, detail: MONITOR_OWNER_REFUSAL }),
			})}
		/>
	);
};

export const monitorsFloor320RefusalRecord: Story = {
	render: () => <MonitorsFloor320RefusalRecordGround />,
	decorators: [withCanvasClosed],
};

const WAKE_CANCEL_SELECTOR = '[data-wake-cancel="w1"]';

/**
 * The wake row's one-press control under the rig's real pointer - `{ hover }`
 * in `capture-evidence.mjs`, which asserts the element matches `:hover` before
 * the shutter.
 */
export const WakeCancelHover: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The same control with the keyboard's focus ring: `focus({ focusVisible: true })`
 * rather than a bare `focus()` (the `McpRemedyFocus` rule - a programmatic focus
 * is not treated as keyboard focus by Chromium's heuristic).
 */
const WakeCancelFocusGround = () => {
	useEffect(() => {
		document
			.querySelector<HTMLButtonElement>(WAKE_CANCEL_SELECTOR)
			?.focus({ focusVisible: true });
	}, []);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			openPanel={true}
		/>
	);
};

export const WakeCancelFocus: Story = {
	render: () => <WakeCancelFocusGround />,
	decorators: [withCanvasClosed],
};

/**
 * The receipt's acknowledgement on the ONE-PRESS path: the write landed, so the
 * row reads `Cancelled` (disabled, `ink-dim`) and waits for the canonical
 * re-read that drops it. One real press against a controls object whose `cancel`
 * answers `ok` - the same shape the monitors' receipt frame walks, with the
 * confirmation's extra press deliberately absent, because this path has none.
 */
const WakeCancelCancelledGround = () => {
	useClickAndWait(WAKE_CANCEL_SELECTOR, '[data-wake-cancel-state="cancelled"]');
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			openPanel={true}
		/>
	);
};

export const WakeCancelCancelled: Story = {
	render: () => <WakeCancelCancelledGround />,
	decorators: [withCanvasClosed],
};

/**
 * A refused ONE-PRESS attempt: there is no card on this path, so the whole
 * sentence renders ON the row in the danger ink (`<output>`, the polite live
 * region) as the row's own note line — the one statement of the refusal (design
 * round 1, D5) — and the live control beside it is the next attempt.
 */
const WAKE_OWNER_REFUSAL =
	"This conversation is open in a running session, which owns its wakes. Nothing was written. Retry in a moment, or change them from that session.";

const WakeCancelRefusedGround = () => {
	useClickAndWait(WAKE_CANCEL_SELECTOR, "[data-wake-cancel-note]");
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			openPanel={true}
			wakeControls={wakeControls({
				cancel: async () => ({ ok: false, detail: WAKE_OWNER_REFUSAL }),
			})}
		/>
	);
};

export const WakeCancelRefused: Story = {
	render: () => <WakeCancelRefusedGround />,
	decorators: [withCanvasClosed],
};

/**
 * The engine's row: `managed by Aida`, no control at all, and the sentence that
 * names the lever which works (`/aida pause`) drawn VISIBLY as the row's note
 * (design round 1, D2) with the same string on the state's `title`. The ordinary
 * `w1` beneath it keeps its one-press `Cancel`, so the frame carries both
 * verdicts of one model at once.
 */
export const WakeManaged: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesManaged())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The chief of staff's confirmation, reached by pressing the real control: the
 * identity resolves to this conversation's session, so the question NAMES her
 * and the confirm names the wake she owns. The card is the pane body's (it
 * outlives the section's churn), anchored to the pressed control's captured
 * rect.
 */
const WakeChiefConfirmGround = () => {
	useClickAndWait(WAKE_CANCEL_SELECTOR, "[data-wake-confirm]");
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			openPanel={true}
			wakeAida={AIDA_HERS}
		/>
	);
};

export const WakeChiefConfirm: Story = {
	render: () => <WakeChiefConfirmGround />,
	decorators: [withCanvasClosed],
};

/**
 * The same card after the route refused: it stays open with the backend's own
 * sentence in the danger ink and the keyboard handed back to Keep. The walk is
 * the flow's two real presses - the row's control, then the card's confirm -
 * against a refusing controls object.
 */
const WakeChiefRefusedGround = () => {
	usePressFlow(
		[
			{ waitFor: WAKE_CANCEL_SELECTOR, press: WAKE_CANCEL_SELECTOR },
			{ waitFor: "[data-wake-confirm]", press: "[data-wake-confirm-action]" },
		],
		() =>
			document.querySelector("[data-wake-confirm-refusal]")?.textContent ===
			WAKE_OWNER_REFUSAL,
	);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			openPanel={true}
			wakeAida={AIDA_HERS}
			wakeControls={wakeControls({
				cancel: async () => ({ ok: false, detail: WAKE_OWNER_REFUSAL }),
			})}
		/>
	);
};

export const WakeChiefRefused: Story = {
	render: () => <WakeChiefRefusedGround />,
	decorators: [withCanvasClosed],
};

/**
 * The control column at the pane's 320px floor: the frame the width budget is
 * read off, beside `wakes-floor-320` (the same fixture without controls) and
 * `monitors-floor-320`, which the control column's own yield rule came from.
 */
export const WakesControlsFloor320: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			width={320}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The 320px floor under the states the width budget is FOR (design round 1's
 * D1): the yield rule and the full-width note line exist so a refusal, a managed
 * sentence or an open card cannot squeeze the facts line at the narrowest pane.
 * The monitors' own set carries `monitorsFloor320RefusalRecord` for the same
 * reason; these three are that set's wake half.
 */
const WakesFloor320RefusedGround = () => {
	useClickAndWait(WAKE_CANCEL_SELECTOR, "[data-wake-cancel-note]");
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			width={320}
			openPanel={true}
			wakeControls={wakeControls({
				cancel: async () => ({ ok: false, detail: WAKE_OWNER_REFUSAL }),
			})}
		/>
	);
};

export const WakesControlsFloor320Refused: Story = {
	render: () => <WakesFloor320RefusedGround />,
	decorators: [withCanvasClosed],
};

export const WakesControlsFloor320Managed: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesManaged())}
			width={320}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

const WakesFloor320ChiefGround = () => {
	useClickAndWait(WAKE_CANCEL_SELECTOR, "[data-wake-confirm]");
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.wakesOnly())}
			width={320}
			openPanel={true}
			wakeAida={AIDA_HERS}
		/>
	);
};

export const WakesControlsFloor320Chief: Story = {
	render: () => <WakesFloor320ChiefGround />,
	decorators: [withCanvasClosed],
};

/**
 * The trigger's activity blip: the pane is CLOSED and a child is running, so the
 * dot is drawn in `info` (`docs/composer-activity-chips.md` § 5).
 *
 * The pair is `trigger-idle` above, which is the same button with nothing to say,
 * and `panel-empty`, where the pane is open and the activity ink is deliberately
 * absent — the dot says "there is something in the pane you are not looking at",
 * so a frame of it over an open pane would be the statement that rule removes. The
 * failure ink is a different frame (`trigger-failed`), and the two are told apart
 * by colour alone.
 */
export const TriggerActivityDot: Story = {
	render: () => (
		<ChatColumn details={deriveRunDetails(fixtures.jobsInFlight())} />
	),
	decorators: [withCanvasClosed],
};

/** Nine children: the roster's disclosure, closed. */
export const RosterCapped: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.crowded())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The same roster AFTER its disclosure is used.
 *
 * The click is real: `+N more` is a control now, so this frame proves every child
 * is reachable rather than that a cap exists.
 */
export const RosterCappedExpanded: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.crowded())}
			openPanel={true}
		/>
	),
	decorators: [
		withCanvasClosed,
		(Story) => {
			/*
			 * The disclosure is clicked, and the shutter is held until it has gone
			 * from the DOM — which is the state being photographed, not the click.
			 */
			useClickAndWait(
				"[data-run-panel-disclosure]",
				"body:not(:has([data-run-panel-disclosure]))",
			);
			return <Story />;
		},
	],
};

/** Phases as headers, items indented, done struck, blocked with its reason. */
export const TodosPhased: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.todosOnly())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * § 6.2's finding (2): an implicit phase beside a named one.
 *
 * The control is `todos-phased`, where every phase is named; this frame is the
 * one where the implicit half renders headerless and its items join the list.
 */
/**
 * The unnamed group AFTER a named phase, which is the shape `§ 6.2`'s fold has
 * to be honest about: the plan's own boundary is the rule above the group, since
 * the group has no name to carry one (round 1, Q9/U1-5).
 */
export const TodosImplicitPhase: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.mixedImplicitPhase())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/* ------------------------------------------------------------------ */
/* The swap, in both directions                                        */
/* ------------------------------------------------------------------ */

/**
 * The slot with the CANVAS in it: the canvas button present and UNPRESSED, the run
 * trigger unpressed beside it, and no run pane anywhere.
 *
 * The claim is deliberately narrower than "the canvas button pressed": that
 * button has no pressed rendering at all (`chat-header.tsx` hides it whenever
 * the canvas is open), so no frame could contain one. What this PR changed about
 * the canvas is the run TRIGGER's rule — the retired `!isCanvasOpen` gate is gone
 * — and that is what the pair shows: the trigger present with the canvas open,
 * then the run pane holding the slot alone.
 */
export const SwapCanvasOpen: Story = {
	render: () => (
		<SwapGround canvasOpen={true} input={fixtures.swapSlot()} runOpen={false} />
	),
	decorators: [withCanvasClosed],
};

/**
 * And the mirror: the run trigger pressed with the run pane open, the canvas
 * gone. Exactly one pane in each frame is the claim.
 */
export const SwapRunOpen: Story = {
	render: () => (
		<SwapGround canvasOpen={false} input={fixtures.swapSlot()} runOpen={true} />
	),
	decorators: [withCanvasClosed],
};

/* ------------------------------------------------------------------ */
/* The reader                                                          */
/* ------------------------------------------------------------------ */

/** A running child's reader, on a fixture page. */
export const ReaderLive: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [fixtures.readerChild()],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ includeTool: true })}
			pulses={{ "job-reader": 4 }}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * THE COMPOSER (`docs/SUBAGENT_COMPOSER.md` § 5): `reader-live`'s page with the
 * `subagent_messaging` capability negotiated, so the reader's foot is the
 * parent's own `MessageInput` addressed at the child — the strip with the
 * child's model, context, spend and clock, plus the mic, attach, Send and Stop. The
 * previewed composer reads no status and sends nothing (`preview`), exactly as
 * the previewed page fetches nothing; the strip therefore paints the roster
 * row's `model_label`, which is the fallback the hook documents. The page
 * carries one row the OPERATOR sent (`includeOperatorRow`), labelled "You" —
 * the row that read "Parent · Steered" before round 1's M1.
 *
 * The BEFORE half is `reader-live` itself: same page, read-only foot.
 */
export const ReaderComposer: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [fixtures.readerChild()],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({
				includeTool: true,
				includeOperatorRow: true,
			})}
			pulses={{ "job-reader": 4 }}
			messagingEnabled={true}
			split={{ on: false, onToggle: () => undefined }}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * "Split evenly" ON at a 1280px window: the pane at half the row (640px)
 * beside the conversation, the toggle lit in the header — the Antigravity
 * shape the operator named, with the child's composer at equal weight to the
 * parent's column. The story pins the width the resolver would answer
 * (`floor(1280 / 2)`), since the fixture frame has no measured row.
 */
export const ReaderComposerSplit: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [fixtures.readerChild({ costKnowledge: "partial" })],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({
				includeTool: true,
				includeOperatorRow: true,
				historyTurns: 8,
			})}
			pulses={{ "job-reader": 4 }}
			messagingEnabled={true}
			split={{ on: true, onToggle: () => undefined }}
			width={640}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * A SETTLED child with the composer: the box is live (nothing is refused), the
 * placeholder says that sending RESUMES the child, and no Stop is
 * offered because there is nothing running to pause (§ 3.1's third row).
 */
export const ReaderComposerResume: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						status: "done",
						settledSecondsAgo: 12,
						progress: undefined,
						result:
							"Four of 412 March invoices are unpaid: Northwind (2), Contoso (1) and Fabrikam (1).",
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ includeTool: true })}
			messagingEnabled={true}
			split={{ on: false, onToggle: () => undefined }}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The foot at the pane's 320px floor, carrying the longest label a live child's
 * line can be MINTED with (design round 1, D3).
 *
 * `running mcp__linear_create_issue` is the shape `tool_activity` falls back to
 * when the model stated no intent — the tool name as CALLED, which the relay has
 * no display layer to shorten (`intent.py:310-327`) and which `§ 5.8` records as
 * the one divergence from the parent's own foot. At the floor the label box
 * leaves ≈179 px ≈ 24 characters, so this is the frame in which the label has to
 * truncate INSIDE the row rather than wrapping or pushing the clock's reserved
 * slot off the rail. The row's other arm — a model-authored INTENT — is unbounded
 * and can exceed the default pane's ≈38-40 characters, and no frame carries that
 * case; it is a known gap rather than a claim (round 2, D2-1).
 *
 * Read with `reader-live`: the same child, the same page, one arm of the relay's
 * vocabulary apart — a stated intent there, the named-tool fallback here.
 */
export const ReaderLiveFloor: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						progress: "running mcp__linear_create_issue",
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ includeTool: true })}
			/* The pane's own floor, the width the truncation above is about. */
			width={320}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * A running child that has reported NO activity yet: the relay's own default
 * word, `thinking`, on the foot (`docs/run-sidebar.md` § 5.8).
 *
 * The state between a child's first beat and its first progress string — and the
 * one the line must still answer for, because "nothing to report yet" is exactly
 * when a reader looks at the foot and asks what it is doing. It is the pair's
 * other half: `reader-live` carries a real activity string, this carries the
 * fallback, and a frame with neither would let a line that only ever renders a
 * wire string pass as complete. The page holds prose and no tool row, which is
 * the shape that produces the state — a tool row would have reported
 * `running ...`.
 */
export const ReaderNoActivity: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [fixtures.readerChild({ progress: undefined })],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage()}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The same child settled: the settled clock, no pulse, and a quiet foot.
 *
 * The row still carries a `result_text` — that is what the wire sends for a
 * settled child — and NOTHING paints it here, which is the rule this story now
 * documents: the reader shows the child's own conversation, whose last row IS the
 * result, and a block at the foot repeating it would be a second, clipped copy
 * under the page that just made it (`run-child-reader.tsx`'s header docstring).
 * `reader-result-inline` is the same state with the result LONG enough that the
 * old block would have taken the pane over.
 */
export const ReaderSettled: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						status: "done",
						settledSecondsAgo: 12,
						progress: undefined,
						result:
							"Four of 412 March invoices are unpaid: Northwind (2), Contoso (1) and Fabrikam (1). Totals: $18,420 outstanding across the four, against $1,204,880 invoiced.",
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage()}
		/>
	),
	decorators: [withCanvasClosed],
};

/** A failure: the verbatim exception at the foot, `danger` on the icon. */
export const ReaderFailed: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						status: "failed",
						settledSecondsAgo: 8,
						progress: undefined,
						error:
							"FileNotFoundError: [Errno 2] No such file or directory: 'ledger/q1.csv'\n  raised while reading the ledger export",
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ includeTool: true })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * A settled child whose result is INLINE: the conversation's last message, and a
 * foot with nothing on it.
 *
 * This is the defect's own frame, and the pair it belongs to is
 * `reader-result-preview`: the same child with the same long result, once with
 * the conversation on disk and once without. Here the whole result is the page's
 * last row and the foot is empty, which is the state a reader recovers by
 * scrolling. The row's own `result_text` is the wire's CLIPPED prefix of exactly
 * that text, which is what the foot used to paint under the conversation that
 * already held it — a duplicate that was also a fragment, and unbounded, so a
 * result this long displaced the page entirely.
 */
export const ReaderResultInline: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						status: "done",
						settledSecondsAgo: 12,
						progress: undefined,
						result: fixtures.CLIPPED_RESULT,
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ finalResult: fixtures.LONG_RESULT })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The same result, with no conversation to read: a BOUNDED preview and the copy
 * that says what it is.
 *
 * The child's session directory is gone (`§ 10.1`'s terminal absence) and the
 * clipped wire copy is the only text left, so the foot keeps it — but as a
 * preview rather than as the result: the label says so, the paragraph scrolls
 * inside a `max-h-40` box instead of pushing the page, and the line under it
 * states that a full copy exists somewhere this reader cannot reach. Before the
 * change this frame was the takeover in its worst form: an unbounded block over a
 * body that had nothing to push back with.
 */
export const ReaderResultPreview: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						status: "done",
						settledSecondsAgo: 12,
						progress: undefined,
						result: fixtures.CLIPPED_RESULT,
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ state: "gone" })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The third branch of the preview's own rule: a value the WIRE LEFT WHOLE.
 *
 * The two frames beside this one are about a value the wire CUT. This is the one
 * where it did not: the child's session directory is gone, so the foot still
 * carries the wire's copy — there is nothing else to read — but the label drops
 * to a plain `Result` and the shortening sentence is NOT printed, because the
 * runtime's clip marks what it cuts and this value carries no mark. It is the
 * branch where the honesty rule could silently invert (a `Result preview` over a
 * whole value, or a `Result` over a prefix), so until this frame existed its only
 * evidence was the markup test's — design round 2's D2 and QA round 2's Q2, both
 * of which asked for exactly this pair of pixels.
 */
export const ReaderResultWhole: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						status: "done",
						settledSecondsAgo: 12,
						progress: undefined,
						result: fixtures.WHOLE_RESULT,
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ state: "gone" })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The one state the preview must NOT be painted in: a child cancelled while
 * PARKED, whose `result_text` is the runtime's state stamp rather than an
 * outcome.
 *
 * `harness/jobs.py`'s `cancel()` stamps `CANCELLED_BEFORE_START` on a job whose
 * runner was never entered (`:1166-1167`, gated on `started_at is None`), so the
 * row's `result_text` is 27 characters of state and not a page of output. Read
 * as a result it produced the worst four lines in the pane: the body's own
 * absence line, then a `Result preview` label over the stamp, then a claim that
 * the copy had been SHORTENED — over a value the wire's 2_000-character bound
 * never touched — repeating the absence. The TUI spends this value as the page
 * title's state word instead (`subagent_view.py:3371-3391`), and so does this
 * pane now: the stamp is the row's state word and the foot paints NOTHING.
 *
 * A frame is the only evidence for it, because the fix is the absence of a
 * block: the reader's model test asserts the markup, and this is the same claim
 * as pixels. The clock is deliberately absent — a job cancelled before its
 * runner was entered has no `start_time`, and the row omits the duration rather
 * than inventing one (`job_elapsed:414-417`) — so the state word is the only
 * thing the chrome row carries about what happened, which is where the TUI puts
 * it too.
 */
export const ReaderCancelledBeforeStart: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						status: "cancelled",
						settledSecondsAgo: 96,
						/*
						 * A job whose runner was never entered has NO launch time, and this
						 * fixture then carries `start_time: 0` — the value the runtime sends
						 * for that state, and the reason the row omits the duration rather
						 * than inventing `0s` (`job_elapsed:414-417`).
						 */
						startedSecondsAgo: undefined,
						progress: undefined,
						result: CANCELLED_BEFORE_START,
						sessionId: null,
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * `reader-result-preview` at the pane's own FLOOR (design round 1, D4).
 *
 * The set carries a floor frame for every other READER surface it declares
 * (`reader-childless-floor`, `reader-descendants-floor`,
 * `reader-deep-children-floor`, and the breadcrumb's own `reader-deep-floor`),
 * because the pane's 320px minimum is a width the app promises and a row's shed
 * rules only bite there. The two surfaces this change ADDED shipped at 1280x900
 * only, and the preview is the one that has to survive the floor: it is the
 * only content in its state, and its box is at the `max-h-40` cap in both —
 * measured off the rendered DOM, 395x160 at the 420px pane against 295x160 at the
 * floor, with `scrollHeight` 831 against 1,065 because the same copy needs more
 * lines in the narrower column. (The honesty line under it is TWO lines at both
 * widths, 34.8px, rather than the three the finding predicted — which is what
 * the frame is for.)
 *
 * The rig declares 800x700 for it, the same size as the three floor frames
 * above and for their reason: the pane at its floor plus the chat column's own.
 *
 * Read with `reader-result-preview`: the same tree, the same result, the same
 * label. What changes at the floor is where the lines break, and how much of the
 * copy the box's fixed 160px holds (19% of it at 420px, 15% at the floor).
 */
export const ReaderResultPreviewFloor: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						status: "done",
						settledSecondsAgo: 12,
						progress: undefined,
						result: fixtures.CLIPPED_RESULT,
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ state: "gone" })}
			/* The pane's own floor, which is the width this frame is about. */
			width={320}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * A grandchild's reader: the breadcrumb carries two levels and the chrome bar
 * grows a back control. A reader replaces the pane's body wholesale, so this is
 * also the frame that shows the roster is not on screen behind it.
 */
export const ReaderNested: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild(),
					{
						...fixtures.readerChild({
							id: "job-grandchild",
							label: "Verify the totals",
						}),
						parent_job_id: "job-reader",
						session_id: "fedcba987654",
						launch_message_id: "",
						launch_prompts: {},
					},
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-grandchild"
			previewPage={fixtures.childPage({ includeTool: true })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * A member's own page, with the controls its CHILDREN put in the chrome bar
 * (`§ 5.5`; round 1, Q2/Q8/U1-6).
 *
 * The roster is `fixtures.rosterMembers()`, so `job-audit` has one child on the
 * wire — the grandchild the roster deliberately does NOT list — and this is the
 * frame that shows it is reachable rather than lost: the header carries the
 * `1 child` control, whose accessible name says the action (`Open 1 child
 * subagent`), and the two steppers flank it because this child has one peer.
 *
 * The singular is the point of the frame. The control's label used to be
 * hard-coded `1 children` with no name at all (`run-panel.tsx:437`), which is a
 * state only a one-child lineage can produce — every other frame in this set
 * shows a child with no children, where the control is absent.
 */
export const ReaderChildControls: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.rosterMembers())}
			openPanel={true}
			readerChildId="job-audit"
			previewPage={fixtures.childPage({ includeTool: true })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * A child's page that LISTS its own subagents (`§ 5`): two rows under the facts
 * row, and the second of them carries `1 child` because there is a level below
 * IT as well.
 *
 * This is the frame the operator's ask is about. Before it, a page said `2 child
 * subagents` in the chrome bar and the only route to the second child was the
 * peer stepper — and nothing on screen said either child had children of its
 * own, which is what the count on the row now says.
 */
export const ReaderDescendants: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.readerDescendants())}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ includeTool: true })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * A GRANDCHILD's page that itself has children (`§ 5`): the breadcrumb is two
 * levels deep and the section lists one row carrying `1 child`, so the frame
 * carries both halves of the nesting at once — where the reader is in the tree,
 * and that there is another level below the row they are looking at.
 */
export const ReaderDeepChildren: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.readerDescendants())}
			openPanel={true}
			readerChildId="job-verify"
			previewPage={fixtures.childPage({ includeTool: true })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The CONTROL for the two frames above: the same tree, one level further down,
 * on the page of a child that delegated to nobody.
 *
 * The section is ABSENT rather than empty — no heading, no rule, no `0
 * subagents` row — which is the state most children's pages are in, and the
 * reason it is framed at depth rather than with a fresh single-child fixture is
 * that only a SAME-TREE pair shows the absence is about the node and not about
 * how deep the reader has walked.
 */
export const ReaderChildless: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.readerDescendants())}
			openPanel={true}
			readerChildId="job-check"
			previewPage={fixtures.childPage({ includeTool: true })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The three states above at the pane's OWN FLOOR (design round 1, D1).
 *
 * The mark on a row of the section above is fixed-width and `shrink-0`, so the
 * charge for it came out of the label — and the three surfaces above are declared
 * at 1280x900 only, which leaves the pane's declared 320px floor with no frame of
 * this state at all. The finding's own numbers for it were arithmetic on measured
 * parts rather than a photograph; this is the photograph. The pane is pinned to
 * 320px the way `reader-deep-floor` pins it, and the rig declares 800x700 for the
 * same reason `narrow-800` uses that size: the pane plus the chat column's own
 * floor, which is the narrowest window the app renders.
 *
 * Read with the 420px frames above: the same tree, the same rows, the same
 * labels. What changes at the floor is the mark's own shed rule — it is not drawn,
 * so the labels keep the characters it would have spent (`§ 8`, `§ 4`).
 */
export const ReaderDescendantsFloor: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.readerDescendants())}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ includeTool: true })}
			/* The pane's own floor, which is the width the shed rule is about. */
			width={320}
		/>
	),
	decorators: [withCanvasClosed],
};

/** `reader-deep-children` at the pane's 320px floor — see above. */
export const ReaderDeepChildrenFloor: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.readerDescendants())}
			openPanel={true}
			readerChildId="job-verify"
			previewPage={fixtures.childPage({ includeTool: true })}
			width={320}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * `reader-childless` at the pane's 320px floor — see above.
 *
 * The control for the pair: the section's absence is a claim about the node, not
 * about the width, and the floor is the width at which a section that rendered
 * badly would be most visible.
 */
export const ReaderChildlessFloor: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.readerDescendants())}
			openPanel={true}
			readerChildId="job-check"
			previewPage={fixtures.childPage({ includeTool: true })}
			width={320}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * § 10.1's `pending`: the child has a directory and no transcript yet.
 *
 * The copy that document fixes, and the state that breaks nothing else: the body
 * states the fact in one quiet line and the reader re-probes on the next pulse
 * rather than treating it as final.
 */
export const ReaderPending: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [fixtures.readerChild()],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ state: "pending" })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * § 10.1's `gone`: the child's session DIRECTORY is no longer on disk.
 *
 * The other absence, and the terminal one — the line says so rather than offering
 * a retry that cannot succeed. `pending` above is the transcript FILE missing;
 * only a missing directory is final, because a file that has been moved aside
 * leaves the same two facts on disk as one that was never written (round 1,
 * Q10).
 */
export const ReaderGone: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [fixtures.readerChild()],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ state: "gone" })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The brief, and the case that makes it render: a child whose transcript does NOT
 * already carry its instruction.
 *
 * The ordinary reader reconciles the durable launch row to the concise prompt, so
 * the instruction is on the page already and the brief block would be the same
 * sentence twice (`reader-resumed` is that frame). Here the launch row is absent —
 * a record that predates `launch_message_id`, which is the case
 * `reconcileLaunchTurns` documents — so the brief is the only copy, folded to six
 * of its eight lines with the remaining two stated on the control.
 */
export const ReaderBrief: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					{
						...fixtures.readerChild(),
						/*
						 * The launch map is EMPTY and `launch_message_id` is blank, which is
						 * the record that predates the field — so the brief falls back to the
						 * child's own `prompt`, and that prompt is the multi-line one. Both
						 * halves matter: with the map carrying the concise prompt (what
						 * `readerChild()` sets) `row.brief` is a single line, `foldBrief`
						 * withholds nothing, and `BriefBlock`'s expander — gated on
						 * `folded.hidden > 0` — never renders. The frame the design record
						 * cites as "the folded brief and its expander" then photographed a
						 * brief with neither (review round 2, R2-4).
						 */
						launch_message_id: "",
						launch_prompts: {},
					},
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage()}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The row the wire left unaddressable: `session_id` is null, so there is no
 * conversation to address.
 *
 * The fixture is the shape that actually produces it — a COLD conversation's
 * restored row (`§ 10.1`): the durable graph's own status word and no session
 * id at all, because `restored_job_row` copies neither `session_id` nor
 * `session_dir` (`session/restored_rows.py:136-190`). The first cut of this
 * story paired the null id with a RUNNING child, a combination the wire is not
 * documented to produce (review round 2, R2-2), which made the copy's wrong
 * cause look plausible.
 *
 * The copy states the fact rather than a cause for the same reason: on this
 * shape the child usually DOES have a conversation on disk, so "the run has not
 * given it a session yet" was wrong in the ordinary case.
 */
export const ReaderUnaddressed: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild({
						sessionId: null,
						status: "paused",
						progress: undefined,
						startedSecondsAgo: undefined,
					}),
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
		/>
	),
	decorators: [withCanvasClosed],
};

/** A RESUMED child: the durable launch turn reconciled to its concise prompt. */
export const ReaderResumed: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [fixtures.readerChild()],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ launchTurn: true })}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * A child whose transcript carries a PICTURE.
 *
 * The frame R2-1 asked for: before the attachment wiring, every image in a
 * child's page rendered the unavailable note, because the only route the renderer
 * knew was the parent's and it refuses a child's digests. Here the reader hands
 * `CanonicalTranscript` an `attachmentScope` naming the child, the row's digest is
 * fetched over `subagents.attachment`, and the picture paints.
 *
 * The relay is stubbed in-story (see `installChildImageRelay`) because Storybook
 * has no backend: what this frame proves is the renderer's half — the op, the
 * scope, and the painted result — while the route's own mapping is pinned in
 * `scripts/desktop-contract.test.mjs`. The README says which is which rather than
 * letting the picture imply the whole path.
 */
export const ReaderImage: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [fixtures.readerChild()],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-reader"
			previewPage={fixtures.childPage({ includeImage: true })}
		/>
	),
	decorators: [
		withCanvasClosed,
		(Story) => {
			installChildImageRelay();
			useWaitForPaintedImage();
			return <Story />;
		},
	],
};

/**
 * A lineage of DEPTH 3 at the pane's 320px floor.
 *
 * Review round 2 left this open: the ancestors are capped at `max-w-32` each
 * (`§5.2`), so a lineage deep enough can consume the whole 40px chrome bar and
 * leave the current node — the reader's title — at no width at all, and
 * `reader-nested` only proves depth 2. The fix (ancestors allowed to shrink, a
 * width floor on the current node) needs a picture at the depth it is for, not a
 * claim about flex: this is the frame.
 */
export const ReaderDeepFloor: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails({
				nowMs: fixtures.FIXTURE_NOW_MS,
				jobs: [
					fixtures.readerChild(),
					{
						...fixtures.readerChild({
							id: "job-grandchild",
							label: "Verify the totals",
						}),
						parent_job_id: "job-reader",
						session_id: "fedcba987654",
						launch_message_id: "",
						launch_prompts: {},
					},
					{
						...fixtures.readerChild({
							id: "job-great-grandchild",
							label: "Check the March totals against the ledger",
						}),
						parent_job_id: "job-grandchild",
						session_id: "0123456789ab",
						launch_message_id: "",
						launch_prompts: {},
					},
				],
				todos: [],
			})}
			openPanel={true}
			readerChildId="job-great-grandchild"
			previewPage={fixtures.childPage({ includeTool: true })}
			/* The pane's own floor, which is the width the risk is about. */
			width={320}
		/>
	),
	decorators: [withCanvasClosed],
};

/* ------------------------------------------------------------------ */
/* MCP servers                                                         */
/* ------------------------------------------------------------------ */

export const McpAllConnected: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAllConnected()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/** The dot with the panel SHUT: nothing has been looked at yet. */
export const McpAuthRequiredClosed: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
		/>
	),
	decorators: [withCanvasClosed],
};

/** The same session with the panel OPEN on the list: the dot is cleared. */
export const McpAuthRequired: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The ledger's step 2: the panel SHUT again with the server still broken and the
 * dot OFF.
 *
 * This is the frame a still can carry for "acknowledged": `mcp-auth-required`
 * proves the dot clears while the list is on screen, and this proves it STAYS
 * clear once the pane closes — which is the half a careless implementation gets
 * wrong by re-deriving "unseen" from the rows on every render.
 */
export const McpDotAckAcknowledged: Story = {
	render: () => <DotAckGround stop="acknowledged" />,
};

/**
 * The ledger's steps 3-4: the same server heals, is pruned from the ledger, and
 * breaks again while the panel is shut — and the dot is ON again.
 *
 * `seen' = seen ∩ problems` is the rule; without the prune this event would be
 * permanently silent, which is the failure it was written to prevent (a server
 * that broke, was seen, recovered and broke again would never announce itself).
 * See `DotAckGround` for the sequence it runs to get here.
 */
export const McpDotAck: Story = {
	render: () => <DotAckGround stop="rearmed" />,
};

/** The transport state beside the auth state, with its own remedy. */
export const McpDisconnected: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpDisconnected()}
			/*
			 * The canonical projection's own failure text for this server, which is
			 * the only place the runtime says WHY it is down: `mcp.list` carries
			 * status, tool count and config and no reason at all (`§ 7.2`; round 1,
			 * U1-8). QA's dead command produced exactly this string, and the row
			 * offered `Reconnect this server in Settings` — a remedy that cannot fix
			 * a command that does not exist.
			 */
			mcpErrors={{
				playwright:
					"[Errno 2] No such file or directory: '/nonexistent/definitely-not-a-binary'",
			}}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/** A word this build was not taught: verbatim, quiet, and still taking attention. */
export const McpUnknownStatus: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpUnknownStatus()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The grant is under way: the row says what it is waiting on, and offers the one
 * thing this surface can usefully do while it waits.
 *
 * The state comes from the FIXTURE's `operations`, not from a handler, and that
 * is the property this frame exists to carry: the row is derived from the read the
 * panel already polls, so a grant started in the TUI or another conversation
 * renders here too. `Waiting for your browser` is a statement rather than a
 * spinner because the runtime opens the browser itself.
 */
export const McpGrantRunning: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
			mcpOperations={fixtures.mcpGrantRunning()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/** The grant came back failed: the row states it and offers the retry. */
export const McpGrantFailed: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
			mcpOperations={fixtures.mcpGrantFailed()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * Cancelled, and the credential went with it.
 *
 * The one copy in this change worth a frame of its own: `credential_removed` is
 * the only thing that distinguishes "cancelled, try again" from "cancelled, and
 * your credential is gone" (`grants.py:168-175`), and getting it wrong sends the
 * reader to a server that cannot connect.
 */
export const McpGrantCancelledRemoved: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
			mcpOperations={fixtures.mcpGrantCancelledRemoved()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * One grant per session, so the OTHER problem row's control is disabled.
 *
 * Colour, not opacity (`branding.md` § 6). The lock is derived from the read's own
 * `operations`, which is why a grant started elsewhere disables these controls too
 * — the alternative is a live control whose every press refuses with the opaque
 * 409 of `§ 3.3-2`.
 */
export const McpGrantLocked: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpTwoProblems()}
			mcpOperations={fixtures.mcpGrantRunning()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The grant confirmation, reached by pressing the row's own grant link.
 *
 * Interactive rather than pre-opened, and the shutter is held with
 * `data-capture-pending` until the dialog is on screen: a frame of a modal the
 * story opened by hand would be a frame of a state the app reaches by a
 * different route.
 *
 * **The confirmation is the SHARED flow as of the integration round**
 * (`mcp-auth-dialog.tsx`), not a modal this section owns. That is the point of
 * the change rather than a detail of it: the button that reaches this state is
 * the row's own control, and the decision about WHICH transition to start is
 * made by one owner that re-probes the named server, so a stale derived remedy
 * can no longer start a browser grant for a server whose answer is a key
 * (review R2-6). The frame therefore shows that flow's own confirmation step —
 * the same one `/mcp reauth <name>` and Settings open — and the grant facts it
 * states (the browser opens; a stored credential is replaced) are the reasons
 * it still confirms at all.
 */
const GrantConfirmGround = () => {
	useClickAndWait('[data-mcp-remedy="grant"]', '[role="dialog"]');
	/*
	 * The dialog resolves the transition from a live `probe`, so this story needs
	 * the desktop bridge the capture environment provides — the same requirement
	 * its sibling frames already have. In Storybook without a backend the dialog
	 * honestly shows its "could not check this server" state, which is itself a
	 * state worth seeing rather than one to fake.
	 */
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
			openPanel={true}
		/>
	);
};

export const McpGrantConfirm: Story = {
	render: () => <GrantConfirmGround />,
	decorators: [withCanvasClosed],
};

/**
 * The key remedy: three rows, one per decision the payload makes.
 *
 * `google-workspace` (stdio, `env` name) and `slack` (http, header name, OAuth
 * refused) both offer `Enter API key`; `legacy-stdio` declares nothing and keeps
 * the sentence naming the surface that owns its configuration. The grant is not
 * offered on ANY of them, which is the decision this frame carries: a transport
 * that cannot complete a browser sign-in must not be given a browser control.
 */
export const McpKeyAuth: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpKeyAuth()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The key popout, reached by pressing the row's own `Enter API key` link.
 *
 * The fields are the payload's OWN declared names — one password input per name,
 * seeded from `environment_keys`/`header_keys` — so the frame is about the form a
 * real config produces rather than about a form this story invented. Interactive
 * for the same reason the confirm frame is: the dialog is opened by the real
 * control.
 */
const KeyPopoutGround = () => {
	useClickAndWait('[data-mcp-remedy="key"]', '[role="dialog"]');
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpKeyAuth()}
			openPanel={true}
		/>
	);
};

export const McpKeyPopout: Story = {
	render: () => <KeyPopoutGround />,
	decorators: [withCanvasClosed],
};

/**
 * An operation the backend FINISHED earlier in this session, beside a server that
 * is a problem again.
 *
 * This is the frame for the settled-op path, which is where a remedy can vanish:
 * `hubspot`'s credential expired after a successful grant and `slack`'s transport
 * dropped after a successful connect, and both rows keep their control and show no
 * grant line (code review round 1, finding 1). The backend holds settled
 * operations for the rest of the session, so this — a grant that worked earlier
 * and a server that is broken now — is the ordinary state, not a corner.
 */
export const McpGrantSettled: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpProblemAgain()}
			mcpOperations={fixtures.mcpGrantSettled()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The 64px case: a grant line and the runtime's own diagnosis under it.
 *
 * § 8 budgets "up to 80px with the diagnosis" and no other frame paints that
 * height — `mcp-grant-failed` carries no `errorText`, so it is the 48px two-line
 * shape (design review round 1, D9). The diagnosis is the canonical projection's
 * sentence for a server the RENDERED read already calls a problem, which is the
 * only place the runtime states why.
 */
export const McpGrantFailedDiagnosis: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
			mcpOperations={fixtures.mcpGrantFailed()}
			mcpErrors={{
				notion:
					"[Errno 13] Permission denied: '/Users/o/.config/notion/token.json'",
			}}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The remedy link's hover ground, which the rig produces by moving a real pointer
 * at it (`scripts/capture-evidence.mjs`'s `{ hover: selector }`, the same CDP
 * input the trigger's hover frames use).
 */
export const McpRemedyHover: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The remedy link with the keyboard's focus ring on it.
 *
 * `focus({ focusVisible: true })` rather than a bare `focus()`: a programmatic
 * focus is not treated as keyboard focus by Chromium's heuristic, and the frame
 * this story exists for is the `:focus-visible` ring (design review round 1, D6 —
 * the reviewer could judge the ring from the CSS and from two sibling surfaces but
 * not from a frame).
 */
const RemedyFocusGround = () => {
	useEffect(() => {
		document
			.querySelector<HTMLButtonElement>('[data-mcp-remedy="grant"]')
			?.focus({ focusVisible: true });
	}, []);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
			openPanel={true}
		/>
	);
};

export const McpRemedyFocus: Story = {
	render: () => <RemedyFocusGround />,
	decorators: [withCanvasClosed],
};

/**
 * The key dialog while the write is in flight.
 *
 * Mounted directly rather than opened by a press, because `saving` is the state
 * between the press and its answer and a story cannot hold a real credential write
 * open. The dialog is the production component with the production props (design
 * review round 1, D6's un-evidenced states).
 */
export const McpKeySaving: Story = {
	render: () => (
		<DialogGround>
			<McpKeyDialog
				open={true}
				target={{
					name: "google-workspace",
					keyNames: ["GOOGLE_CLIENT_SECRET"],
				}}
				saving={true}
				failure={null}
				onCancel={() => undefined}
				onOpenSettings={() => undefined}
				onSave={() => undefined}
			/>
		</DialogGround>
	),
};

/**
 * The key dialog after the reconnect came back without the credential taking.
 *
 * The sentence is the outcome `pressKey` derives from the returned snapshot rather
 * than from the request's status — `manager.reconnect_server` swallows failures, so
 * a 2xx `connect` proves only that the request was accepted (code review round 1,
 * finding 3).
 */
export const McpKeyError: Story = {
	render: () => (
		<DialogGround>
			<McpKeyDialog
				open={true}
				target={{
					name: "google-workspace",
					keyNames: ["GOOGLE_CLIENT_SECRET"],
				}}
				saving={false}
				failure={{
					cause: "unknown",
					detail: null,
					message: "The key was saved, but the server still needs sign-in.",
					phase: "reconnect",
				}}
				onCancel={() => undefined}
				onOpenSettings={() => undefined}
				onSave={() => undefined}
			/>
		</DialogGround>
	),
};

/** The ground the two dialog frames stand on: the app's own canvas, so the frame
 * is a picture of the dialog in its window rather than on the preview's default
 * white. */
const DialogGround = ({ children }: { children: ReactNode }) => (
	<div className="flex min-h-screen items-center justify-center bg-canvas p-6">
		{children}
	</div>
);

/**
 * The pane's 320px floor, with the longest action line it can hold.
 *
 * Round 1's D5 measured `Sign-in cancelled` + `The stored credential was removed.`
 * + `Try again` at 369px inside the 375px column a 420px pane gives, so the floor
 * is where the line has to do something — and the arithmetic said it would
 * ellipsise two sentences beside a live control. The grant line wraps instead, and
 * this frame is the evidence rather than the argument.
 */
export const McpFloor320: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpAuthRequired()}
			mcpOperations={fixtures.mcpGrantCancelledRemoved()}
			mcpErrors={{
				notion:
					"[Errno 13] Permission denied: '/Users/o/.config/notion/token.json'",
			}}
			width={320}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/** The cold payload: one line in place of the tally, no per-row word, no dot. */
export const McpCold: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.idle())}
			mcpServers={fixtures.mcpCold()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/** A server coming up is not a problem: no dot, and a word that says so. */
export const McpConnecting: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpConnecting()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/* ------------------------------------------------------------------ */
/* The floor, the gate and motion                                      */
/* ------------------------------------------------------------------ */

/**
 * The window floor: 800px, the panel at its 320px minimum, the chat column at
 * its own floor.
 *
 * Captured through the real `ChatContent`, because the widths are a claim about
 * the two panes' floors rather than about either one.
 */
export const Narrow800: Story = {
	render: () => (
		<SwapGround
			canvasOpen={false}
			runOpen={true}
			input={fixtures.crowded()}
			/* The panel's own floor, which is the number this frame exists for. */
			panelWidth={320}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * An older backend: the one degraded state, with BOTH gated surfaces in it.
 *
 * The reader's rows are visible and deliberately not openable — no hover ground,
 * no pointer, no button — with the panel's one update line naming the situation;
 * and there is no MCP section at all beside them, because a backend without the
 * `mcp` capability issues no read and a second near-identical line for the second
 * capability is the chrome that rule refuses.
 */
export const CapabilityAbsent: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.subagentsOnly())}
			childrenOpenable={false}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * Reduced motion, for the pane's two animated glyphs: the running child's
 * spinner and the MCP `connecting` mark.
 *
 * Captured with `--reduced-motion`, which sets the CDP media feature rather than
 * restyling the story — the app's own cap is a `prefers-reduced-motion` block in
 * `styles/index.css`, and a frame that faked the state would be evidence about
 * the fake.
 */
export const ReducedMotion: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.bothInFlight())}
			mcpServers={fixtures.mcpConnecting()}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/*
 * ---------------------------------------------------------------------------
 * THE VIDEO JOB FAMILY, AND ITS CANCEL (the video phase's post-turn rail).
 *
 * The section's own subject is the pair: a running video row carries the
 * pane's `Cancel` — the one control this section has, and the video family is
 * the one it rides (contract §4.2: an in-turn press cannot cancel a detached
 * job, so this row is the rail) — while the shell row beside it carries none,
 * deliberately. The frames then walk the control's whole life: at rest, under
 * the pointer and the keyboard, the placed confirmation it opens, the engine's
 * own sentence after a refusal, and the write's in-flight hold.
 */

const VIDEO_JOB_SELECTOR = '[data-job-cancel="job-video"]';

/** The family at rest: the control on the video row, none on the shell row. */
export const VideoJobRow: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.videoJobInFlight())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/** The control under the rig's real pointer (`{ hover }` in the sweep). */
export const VideoJobCancelHover: Story = {
	render: () => (
		<ChatColumn
			details={deriveRunDetails(fixtures.videoJobInFlight())}
			openPanel={true}
		/>
	),
	decorators: [withCanvasClosed],
};

/**
 * The same control with the keyboard's focus ring: `focus({ focusVisible: true })`
 * rather than a bare `focus()` (the `McpRemedyFocus` rule — a programmatic focus
 * is not treated as keyboard focus by Chromium's heuristic).
 */
const VideoJobCancelFocusGround = () => {
	useEffect(() => {
		document
			.querySelector<HTMLButtonElement>(VIDEO_JOB_SELECTOR)
			?.focus({ focusVisible: true });
	}, []);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.videoJobInFlight())}
			openPanel={true}
		/>
	);
};

export const VideoJobCancelFocus: Story = {
	render: () => <VideoJobCancelFocusGround />,
	decorators: [withCanvasClosed],
};

/**
 * The placed confirmation, reached by pressing the real control: the card is
 * anchored to the pressed button's captured rect, states the act on the row
 * ("Cancel this job?") and the honesty rule ("...the row says “Cancelled” only
 * when the job settles."), and holds the keyboard on Keep.
 */
const VideoJobCancelConfirmGround = () => {
	useClickAndWait(VIDEO_JOB_SELECTOR, "[data-job-confirm]");
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.videoJobInFlight())}
			openPanel={true}
		/>
	);
};

export const VideoJobCancelConfirm: Story = {
	render: () => <VideoJobCancelConfirmGround />,
	decorators: [withCanvasClosed],
};

/**
 * The card after the route refused with the frozen `not_found` phrasing: it
 * stays OPEN with the engine's sentence in the danger ink and the keyboard
 * handed back to Keep. The walk is the flow's two real presses — the row's
 * control, then the card's confirm — against a refusing controls object.
 */
const NOT_FOUND_REFUSAL =
	"not cancelled — the provider no longer knows the job";

const VideoJobCancelRefusedGround = () => {
	usePressFlow(
		[
			{ waitFor: VIDEO_JOB_SELECTOR, press: VIDEO_JOB_SELECTOR },
			{ waitFor: "[data-job-confirm]", press: "[data-job-confirm-action]" },
		],
		() =>
			document.querySelector("[data-job-confirm-refusal]")?.textContent ===
			NOT_FOUND_REFUSAL,
	);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.videoJobInFlight())}
			openPanel={true}
			jobControls={jobControls({
				cancel: async () => ({ ok: false, detail: NOT_FOUND_REFUSAL }),
			})}
		/>
	);
};

export const VideoJobCancelRefused: Story = {
	render: () => <VideoJobCancelRefusedGround />,
	decorators: [withCanvasClosed],
};

/**
 * The write in flight: the second press sent the request and the card HOLDS —
 * both controls disabled, the action wearing its busy verb, so the refusal
 * that may come still has a place to land. The write never resolves in this
 * frame, which is the state a still can carry; the resolved halves are the
 * confirm and refused frames above.
 */
const VideoJobCancelBusyGround = () => {
	usePressFlow(
		[
			{ waitFor: VIDEO_JOB_SELECTOR, press: VIDEO_JOB_SELECTOR },
			{ waitFor: "[data-job-confirm]", press: "[data-job-confirm-action]" },
		],
		() =>
			document.querySelector("[data-job-confirm-action]")?.textContent ===
			"Cancelling…",
	);
	return (
		<ChatColumn
			details={deriveRunDetails(fixtures.videoJobInFlight())}
			openPanel={true}
			jobControls={jobControls({ cancel: () => new Promise(() => {}) })}
		/>
	);
};

export const VideoJobCancelBusy: Story = {
	render: () => <VideoJobCancelBusyGround />,
	decorators: [withCanvasClosed],
};

/*
 * ---------------------------------------------------------------------------
 * RIGHT CANVAS SUBAGENT HEADER CONSOLIDATION
 *
 * Interactive frames of the real `RightCanvasSubagentBody` + `RunChildReader`
 * consolidated header: sibling stepping (`10/228`) with a long model-authored
 * title, nested multi-level ancestor breadcrumb trails (`Root / Parent`) with
 * siblings + children count, and the narrow (`380px`) pane width floor.
 */

const CANVAS_HEADER_LONG_TITLE =
	"Coder — Team Bridge message edit H1 (feed parser/reader floor, dark, C1)";

const canvasHeaderFixtureInput = (): RunDetailsInput => {
	const base = fixtures.FIXTURE_NOW_MS / 1000;
	const makeJob = ({
		id,
		label,
		parentJobId,
		status = "running",
		role = "coder",
		startedAgo = 132,
		settledAgo,
	}: {
		id: string;
		label: string;
		parentJobId?: string;
		status?: string;
		role?: string;
		startedAgo?: number;
		settledAgo?: number;
	}): Record<string, unknown> => ({
		id,
		type: "task",
		status,
		queued: false,
		label,
		agent: "core",
		agent_role: role,
		latest_details:
			status === "running"
				? { progress: "Verifying feed parser floor layout" }
				: null,
		error_text: "",
		result_text: "",
		session_id: `sess-${id}`,
		model_label: "anthropic/claude-sonnet-4-5",
		context_window: 200_000,
		usage: { context_tokens: 92_000 },
		direct_cost: 0.31,
		start_time: base - startedAgo,
		settled_at: settledAgo === undefined ? null : base - settledAgo,
		...(parentJobId ? { parent_job_id: parentJobId } : {}),
	});

	const siblings = Array.from({ length: 228 }, (_, index) =>
		makeJob({
			id: `canvas-sib-${index + 1}`,
			label:
				index === 0
					? "Team Bridge coordinator"
					: index === 9
						? CANVAS_HEADER_LONG_TITLE
						: `Team Bridge worker #${index + 1}`,
			status: index === 9 ? "running" : "done",
			startedAgo: 600 - index,
			settledAgo: index === 9 ? undefined : 540 - index,
		}),
	);

	return {
		nowMs: fixtures.FIXTURE_NOW_MS,
		jobs: [
			...siblings,
			makeJob({
				id: "canvas-nested-parent",
				label: "Review wave 1",
				parentJobId: "canvas-sib-1",
				status: "running",
				role: "reviewer",
				startedAgo: 94,
			}),
			makeJob({
				id: "canvas-nested-child",
				label: "Verify RTL header alignment and token contrast",
				parentJobId: "canvas-nested-parent",
				status: "running",
				role: "verifier",
				startedAgo: 48,
			}),
			makeJob({
				id: "canvas-nested-sibling",
				label: "Capture light theme contrast pass",
				parentJobId: "canvas-nested-parent",
				status: "done",
				role: "designer",
				startedAgo: 62,
				settledAgo: 18,
			}),
			makeJob({
				id: "canvas-nested-grandchild",
				label: "Audit narrow 380px viewport floor",
				parentJobId: "canvas-nested-child",
				status: "done",
				role: "qa",
				startedAgo: 25,
				settledAgo: 6,
			}),
		],
		todos: [],
	};
};

const RightCanvasSubagentStoryFrame = ({
	initialChildId,
	paneWidth = 480,
}: {
	initialChildId: string;
	paneWidth?: number;
}) => {
	const details = useMemo(
		() => deriveRunDetails(canvasHeaderFixtureInput()),
		[],
	);
	const [activeChildId, setActiveChildId] = useState(initialChildId);
	const previewPage = useMemo(
		() => fixtures.childPage({ includeTool: true, launchTurn: true }),
		[],
	);

	return (
		<div className="flex h-screen overflow-hidden bg-canvas">
			<div className="flex min-w-0 flex-1 flex-col">
				<ChatHeader
					agentName="Core"
					description="Team Bridge workspace · on this machine"
					onOpenOptions={() => undefined}
					runDetails={details}
				/>
				<TranscriptGround />
			</div>
			<ResizableDivider
				sidebarWidth={paneWidth}
				onSidebarWidthChange={() => undefined}
				minWidth={360}
				maxWidth={640}
				side="left"
				label="Resize right canvas"
			/>
			<PaneSlot width={paneWidth} minWidth={paneWidth}>
				<div className="flex h-full flex-col">
					<RightCanvasSubagentBody
						childId={activeChildId}
						conversationId="story-canvas-subagent-header"
						details={details}
						sessionId="a1b2c3d4e5f6"
						pulses={{}}
						childrenOpenable={true}
						messagingEnabled={false}
						busyDefault="steer"
						olderTransportDown={false}
						paneWidth={paneWidth}
						previewPage={previewPage}
						onOpenChild={(nextId) => setActiveChildId(nextId)}
						onCloseTab={() => undefined}
					/>
				</div>
			</PaneSlot>
		</div>
	);
};

/** Consolidated subagent header with 228 siblings (`10/228`) and a long title. */
export const CanvasSubagentSiblings: Story = {
	render: () => (
		<RightCanvasSubagentStoryFrame
			initialChildId="canvas-sib-10"
			paneWidth={480}
		/>
	),
};

/** Nested subagent with clickable `Root / Parent` ancestor trail, siblings, and child count. */
export const CanvasSubagentNestedLineage: Story = {
	render: () => (
		<RightCanvasSubagentStoryFrame
			initialChildId="canvas-nested-child"
			paneWidth={480}
		/>
	),
};

/** Narrow (`380px`) pane proving clean title truncation with zero collision against `< 10/228 >`. */
export const CanvasSubagentNarrow: Story = {
	render: () => (
		<RightCanvasSubagentStoryFrame
			initialChildId="canvas-sib-10"
			paneWidth={380}
		/>
	),
};
