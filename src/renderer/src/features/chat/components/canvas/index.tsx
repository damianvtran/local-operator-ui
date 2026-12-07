import { Button, TabPanel, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { CanvasViewMode } from "@shared/store/canvas-store";
import { useCanvasStore } from "@shared/store/canvas-store";
import { useUndoManagerStore } from "@shared/store/undo-manager-store";
import {
	FilePlus,
	FileText,
	FileUp,
	FolderKanban,
	FolderOpen,
	ListTree,
	PanelRightClose,
	Target,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { FC } from "react";
import { formatNumber } from "../../../../../../i18n/format";
import type { CanonicalGoalHistoryEntry } from "../../../../../../shared/desktop-session-contract";
import type { MentionScanHandle } from "../../canonical/use-mentioned-files";
import { useSessionFiles } from "../../canonical/use-session-files";
import {
	type UserAttachmentsState,
	useUserAttachments,
} from "../../canonical/use-user-attachments";
import {
	canvasShortcutAction,
	pressLandsOnOverlay,
} from "../../keyboard-scopes";
import type { CanvasDocument } from "../../types/canvas";
import { createFile } from "../../utils/file-creation";
import { getFileTypeFromPath } from "../../utils/file-types";
import { combinedFileCount } from "./attachment-items";
import { CanvasContent } from "./canvas-content";
import { EmptyState } from "./canvas-empty-state";
import { CanvasFileViewer } from "./canvas-file-viewer";
import { CanvasGoalsViewer } from "./canvas-goals-viewer";
import { CanvasProjectsViewer } from "./canvas-projects-viewer";
import {
	CANVAS_DOCUMENT_PANEL_ID,
	CANVAS_SELECTED_TAB_ID,
	CanvasTabs,
} from "./canvas-tabs";
import { CanvasVariablesViewer } from "./canvas-variables-viewer";
import { viewSegmentName } from "./canvas-view-name";
import { CreateFileDialog } from "./create-file-dialog";
import { DocumentFreshnessBar } from "./document-freshness-bar";
import { tabFollowingClose } from "./tab-selection";

/**
 * The empty history, as ONE array rather than a fresh `[]` per render.
 *
 * `Canvas` is memoised and this is a default prop: a literal default would be a new
 * identity on every parent render, so the memo would never hold and the pane would
 * re-render on every frame of a turn. The constant is what makes "no history" a
 * stable value rather than a new one per paint.
 */
const EMPTY_GOAL_HISTORY: CanonicalGoalHistoryEntry[] = [];

type CanvasProps = {
	/** Unresolved source metadata is not permission to read cached remote paths. */
	filesSourceReady?: boolean;
	/**
	 * ID of the active document
	 */
	activeDocumentId?: string | null;

	/**
	 * Initial markdown documents to display
	 */
	initialDocuments?: CanvasDocument[];

	/**
	 * Callback when a document tab is selected
	 */
	onChangeActiveDocument?: (documentId: string) => void;

	/**
	 * Function to close the canvas
	 */
	onClose: () => void;

	onCloseDocument: (docId: string) => void;

	/**
	 * The agent ID for the current chat context
	 */
	agentId?: string;

	/**
	 * The session's working directory, for the create-file dialog to state
	 * where a new file will land. Threaded from the canonical stream rather
	 * than looked up here: `agentId` is a session id or draft key, so the
	 * legacy agents list cannot answer this question.
	 */
	currentWorkingDirectory?: string;

	/**
	 * The conversation ID for the current chat context
	 */
	conversationId?: string;

	/**
	 * The canonical session this panel is showing, or undefined for a staged
	 * draft.
	 *
	 * Deliberately separate from `conversationId`, even though both are called
	 * "the current chat": `conversationId` is the canvas STORE's key, so it is
	 * the draft key until the session exists and the session id afterwards,
	 * while `sessionId` is the identity the backend can answer about. The
	 * code-memory panel addresses the backend by session, so it needs the
	 * second, and deriving it from the first is exactly the mistake that made
	 * the panel ask the agent registry about a session id.
	 */
	sessionId?: string;
	/**
	 * How many turns the canonical stream has seen end for this pane.
	 *
	 * Passed straight through to the code-memory panel, which re-reads when the
	 * count grows: a reading taken before a cell ran is otherwise never revisited,
	 * and the panel's sentences are all statements about the namespace as it was
	 * (`canvas-variables-viewer.tsx`). A COUNT rather than the terminal event's
	 * own name, because every turn ends with the same name and only the count
	 * tells one end from the next.
	 */
	turnTerminal?: number;

	/**
	 * How many files the conversation has mentioned, for the Files segment's
	 * accessible name. The count comes from the store rather than from a render
	 * of the grid, because the segment is visible while the grid is not.
	 */
	fileCount?: number | null;
	/** Shared parent inventory also drives the rail while this pane is closed. */
	fileIndex?: ReturnType<typeof useSessionFiles>;
	/**
	 * The person's attachments, owned by the chat beside `fileIndex` so the rail,
	 * the Files segment and the pinned section share one reading. Absent (a
	 * standalone canvas), the pane reads its own with no live records.
	 */
	attachments?: UserAttachmentsState;

	/**
	 * The completeness state of the Files panel's scan, plus its retry action.
	 * Passed through to the grid, which is the only surface that can say what was
	 * and was not searched.
	 */
	scan?: MentionScanHandle | null;

	/**
	 * The session's settled goals, newest first, straight off the frame.
	 *
	 * Passed in rather than fetched, deliberately (the history ruling): the pane is a
	 * browsing surface, and a fetch would give it a loading state, an error state and
	 * a second cache that could disagree with the chip about the same session.
	 *
	 * AN OLDER BACKEND'S EMPTY LIST IS NOT AN EMPTY VIEW (UX round 1, U4). It used to be
	 * read that way — "no history to show" — but the pane is reached by a SEGMENT, and a
	 * segment over a pane that can never fill reads as a feature with nothing in it
	 * rather than as a backend without the feature, while the pane's own empty state
	 * promises *"Finished goals are kept here"*. A backend that predates the lifecycle
	 * keeps nothing, so `goalCapable` is what decides whether this view exists at all;
	 * these entries are then what it holds.
	 */
	goalHistory?: CanonicalGoalHistoryEntry[];

	/**
	 * The wire dropped older entries to stay inside its bound.
	 *
	 * Carried separately because the LIST cannot express it: a capped list and a
	 * complete one are pixel-identical, so the pane would silently under-report
	 * without this flag — and under-reporting a project record is the one failure the
	 * flag exists to prevent.
	 */
	goalHistoryTruncated?: boolean;

	/**
	 * Whether this backend publishes the goal lifecycle at all — `goal_status`,
	 * `goal_judge`, `goal_history` and its truncation flag, which ship together.
	 *
	 * THE SAME PRESENCE CHECK THE CHIP USES, NOT A SECOND ONE (UX round 1, U4). It is
	 * `goalCapability(frontend)` (`shared/desktop-session-contract.ts`) computed ONCE by
	 * this pane's owner (`chat-content.tsx`) off the same canonical snapshot the
	 * composer's goal chip reads, and handed down as one boolean — so the chip's
	 * controls and this pane's fourth segment cannot disagree about whether the backend
	 * has a lifecycle. Deriving it here from `goal_history` (or from the entries being
	 * non-empty) would be a second reading of one wire fact, and a second reading is a
	 * second answer.
	 *
	 * WHY THIS VIEW IS GATED WHEN THE PANE WOULD MERELY BE EMPTY. The chip's controls
	 * are gated because sending `done` to an old backend stores the literal word as the
	 * user's goal (§ 7 of the design record). This is the same gate for the other half
	 * of the same fact: an old backend has no settled goals to keep, and the empty state
	 * says *"Finished goals are kept here"* — a promise it cannot honour. Absent is the
	 * honest answer, and it is absent by the same measurement.
	 *
	 * Defaults to `false`, and that direction is deliberate: a caller that has not said
	 * the backend is capable gets the three shipped segments. Nothing new may be offered
	 * on the strength of a snapshot nobody has read.
	 */
	goalCapable?: boolean;

	/**
	 * Whether the session carries a goal AT ALL — set and in flight, or settled —
	 * `goalPresent(frontend)` off the same canonical snapshot as the three above.
	 *
	 * IT DECIDES THE EMPTY STATE'S DESCRIPTION, NOT WHETHER THE VIEW EXISTS (design
	 * review round 2, D2). The view's own gate is `goalCapable`; this is the other
	 * fact the same pane has to tell apart — *nothing has settled yet* is not *no goal
	 * was ever set* — and only that one is answered by inviting the user to set one.
	 * Passed as one boolean derived once by this pane's owner for the same reason
	 * `goalCapable` is: a second reading of `frontend.goal` in here is a second answer
	 * that can disagree with the chip's.
	 *
	 * Defaults to `false` — the no-goal reading — because that is the copy this pane
	 * already shipped and a caller that has not read a snapshot must not be handed a
	 * claim about one.
	 */
	goalPresent?: boolean;
};

/**
 * The canvas views, as a segmented control.
 *
 * Previously three independent ghost buttons sitting in the same row as two
 * unrelated actions and the close control — six identical 32px icon squares in
 * which nothing said that exactly one of the middle three was always on. A
 * segmented control on a `sunken` track says "pick one of these" before a
 * single label is read; it is the idiom the app already uses for the sheet
 * switcher and for `Tabs`, so this is not a new pattern, only a correctly
 * applied one.
 *
 * Hand-rolled against the `Tabs` visual contract rather than built on the
 * primitive because the views are not panels in one accessible tab set: the
 * variables view is a different data source, not a panel of this widget.
 * `role="radiogroup"` is what "one of these, always one" actually means — the
 * count it holds is not fixed, and the goals segment made it four.
 */
// Label getters preserve the array contract without freezing module-load English.
const VIEWS: {
	value: CanvasViewMode;
	label: string;
	tourTag: string;
	Icon: typeof FileText;
}[] = [
	{
		value: "documents",
		get label() {
			return t("ui.canvas.shell.documents");
		},
		tourTag: "canvas-documents-view-button",
		Icon: FileText,
	},
	{
		value: "files",
		get label() {
			return t("ui.canvas.shell.files");
		},
		tourTag: "canvas-files-view-button",
		Icon: FolderOpen,
	},
	{
		value: "variables",
		get label() {
			return t("ui.canvas.shell.variables");
		},
		tourTag: "canvas-variables-view-button",
		Icon: ListTree,
	},
	/*
	 * LAST, after the two artifact views and the session's variables: the pane's own
	 * order is "what you made" (documents, files) then "what the session holds"
	 * (variables) then "what you intended" (goals), and a history that has to be
	 * scrolled for is a history nobody reads.
	 *
	 * `Target` is unused anywhere else in this app — verified by grep before it was
	 * chosen — so the glyph cannot be confused with one on screen beside it (the
	 * `PanelRight` collision the record already recorded for this switcher).
	 */
	{
		value: "goals",
		get label() {
			return t("ui.canvas.shell.goals");
		},
		tourTag: "canvas-goals-view-button",
		Icon: Target,
	},
	/*
	 * AFTER goals: "what you intended" widens to "the workstreams this chat is
	 * part of" — the projects the conversation is linked to (operator,
	 * 2026-11-15). `FolderKanban` is the Projects destination's own glyph in the
	 * sidebar, so the segment and the place it mirrors read as one thing.
	 *
	 * NOT FILTERED BY CAPABILITY, unlike goals: the panel rail carries a door
	 * straight to this view and the rail never changes shape (`panel-rail.tsx`,
	 * D1), so a door must never lead to a view the switcher refuses. On an older
	 * runtime the view itself says why it is empty.
	 */
	{
		value: "projects",
		get label() {
			return t("ui.canvas.projects.segment");
		},
		tourTag: "canvas-projects-view-button",
		Icon: FolderKanban,
	},
];

/**
 * The switcher's segments FOR THIS BACKEND — and the one list the pane's current view
 * is resolved against.
 *
 * ONE DERIVATION, TWO READERS (UX round 1, U4). The chip's controls are gated on
 * `goalCapability`; the pane was not, so an older backend got a fourth segment over a
 * pane that could never fill. The fix is not a second copy of that presence check in
 * this file: the capability arrives as one boolean from the pane's owner
 * (`chat-content.tsx`, computed off the canonical snapshot), and this function is the
 * only place it is spent — the switcher renders what it returns, and `currentView` is
 * resolved against it, so a view that is not offered cannot be the active one either.
 *
 * THE ORDER IS `VIEWS`'s OWN, unfiltered: filtering can only ever remove the LAST
 * segment, so a backend without the lifecycle gets exactly the three it shipped with,
 * in the order it shipped them.
 */
const canvasViews = (goalCapable: boolean): typeof VIEWS =>
	goalCapable ? VIEWS : VIEWS.filter((view) => view.value !== "goals");

export const ViewSwitcher: FC<{
	current: CanvasViewMode;
	onChange: (view: CanvasViewMode) => void;
	/**
	 * The segments this backend may offer, ALREADY FILTERED by capability.
	 *
	 * Taken as a list rather than as the capability boolean because the same list is
	 * what resolves which view is current (see `views` in the pane): a segment that is
	 * not offered cannot be the active one, so the switcher and the pane read one
	 * derivation rather than each deciding for itself (UX round 1, U4).
	 */
	views: typeof VIEWS;
	fileCount: number | null;
	/** The settled goals the Goals segment's name counts; see the count note below. */
	goalCount: number;
	/**
	 * The wire dropped goals from the list this segment counts, so its number is a
	 * carried count rather than a total (design review round 1, F5). The segment's own
	 * rule, and the reason it is a prop: only the caller holding the frame knows.
	 */
	goalTruncated: boolean;
}> = ({ current, onChange, views, fileCount, goalCount, goalTruncated }) => {
	useI18nLocale();
	return (
		// A `fieldset` rather than a div with `role="group"`: the element already
		// means "these controls belong together", and it is the only way the group
		// gets an accessible name without inventing ARIA for it. Its UA border and
		// margin are reset by the utilities below.
		//
		// No track behind it. Selection is the same `sunken`-strip-with-a-`surface`
		// -chip step the tab row six pixels below already uses, so a second recessed
		// well would be a box drawn around a pattern the panel has already taught.
		<fieldset
			className={cn(
				"inline-flex h-7 shrink-0 items-center gap-0.5 border-0 p-0",
			)}
		>
			<legend className={cn("sr-only")}>
				{t("ui.canvas.shell.canvas_view")}
			</legend>
			{views.map(({ value, label, tourTag, Icon }) => {
				const isActive = current === value;
				/*
				 * The count rides the Files and Goals segments' names, not a badge. This is
				 * where a user who already knows the canvas exists looks for "is there
				 * anything here", and the segment is the one control that is on screen in
				 * every view; a number rendered inside a 24px icon button would either clip
				 * or push the row apart.
				 *
				 * Only these two can say a number: a count of documents is a count of open
				 * tabs the strip below already prints, and a count of variables is not known
				 * to this component at all (its viewer fetches). A segment with no number is
				 * simply its own name.
				 */
				const counted =
					value === "files" ? fileCount : value === "goals" ? goalCount : 0;
				/*
				 * Both spellings are passed in: `viewSegmentName` must not derive the
				 * plural from localized copy (round-1 B1's class), and the ICU message
				 * needs the plural noun this segment's own kind names.
				 */
				const noun =
					value === "files"
						? t("ui.canvas.shell.file")
						: t("ui.canvas.shell.goal");
				const pluralNoun =
					value === "files"
						? t("ui.canvas.shell.files")
						: t("ui.canvas.shell.goals");
				/*
				 * The name is DERIVED OUTSIDE, because the number it speaks is a claim about a
				 * list and the Goals segment's list can be capped. `goalTruncated` is read only
				 * for that segment: the documents count is the open tabs the strip below already
				 * prints, so it has no cap to admit.
				 */
				const name =
					counted === null
						? label
						: viewSegmentName(
								label,
								noun,
								pluralNoun,
								counted,
								value === "goals" && goalTruncated,
							);
				return (
					<Tooltip key={value} content={name}>
						<button
							type="button"
							aria-pressed={isActive}
							aria-label={name}
							data-tour-tag={tourTag}
							onClick={() => onChange(value)}
							className={cn(
								"inline-flex h-6 items-center justify-center rounded-sm px-2",
								"transition-colors duration-fast ease-out-quart",
								"[&_svg]:size-3.5",
								isActive
									? "bg-surface text-ink"
									: "text-ink-muted hover:text-ink",
							)}
						>
							<Icon aria-hidden="true" />
							{value === "files" && (
								<span className={cn("ms-1 text-meta")}>
									{label}
									{counted === null ? "" : ` ${formatNumber(counted)}`}
								</span>
							)}
						</button>
					</Tooltip>
				);
			})}
		</fieldset>
	);
};

/**
 * The canvas panel.
 *
 * A dock beside the conversation holding the files the agent is working on.
 *
 * The shell is one surface with ground steps, not a stack of bordered panels:
 * the chrome bar sits on `surface`, the tab strip and empty states sit on
 * `sunken`/`canvas`, and regions separate by that lightness step alone.
 *
 * ## Why there is no visible panel title
 *
 * The header used to be 84px of "Canvas / Your visual workspace" — a panel
 * announcing its own name and then describing itself, above a tab strip that
 * already says what is open. Zed's docks, Notion's side peek and Linear's
 * issue panel all label themselves to the accessibility tree and nowhere
 * else, because the user opened the thing on purpose and every pixel of a
 * side panel is contested. The name now lives on `aria-label`, and the 44px
 * it cost goes to the document.
 */
const CanvasComponent: FC<CanvasProps> = ({
	activeDocumentId: externalActiveDocumentId,
	initialDocuments = [],
	onChangeActiveDocument: externalChangeActiveDocument,
	onClose,
	onCloseDocument,
	conversationId,
	sessionId,
	filesSourceReady = true,
	turnTerminal,
	agentId,
	currentWorkingDirectory,
	fileCount = 0,
	fileIndex: sharedFileIndex,
	attachments: sharedAttachments,
	scan = null,
	goalHistory = EMPTY_GOAL_HISTORY,
	goalHistoryTruncated = false,
	goalCapable = false,
	goalPresent = false,
}) => {
	// Standalone stories retain their hook, but a chat-mounted pane consumes the
	// parent's inventory rather than issuing a second pagination/backfill loop.

	useI18nLocale();
	const standaloneFileIndex = useSessionFiles(
		sessionId,
		!sharedFileIndex,
		turnTerminal,
	);
	const fileIndex = sharedFileIndex ?? standaloneFileIndex;
	const standaloneAttachments = useUserAttachments(
		sessionId,
		null,
		turnTerminal,
		!sharedAttachments,
	);
	const attachments = sharedAttachments ?? standaloneAttachments;
	const agentFileCount =
		fileIndex.mode === "negotiating"
			? null
			: fileIndex.mode === "index"
				? fileIndex.state === "ready" || fileIndex.total > 0
					? fileIndex.total
					: null
				: fileCount;
	// The segment counts what the Files view lists: agent files plus the
	// person's attachments, each digest once (`combinedFileCount`).
	const displayedFileCount =
		agentFileCount === null
			? attachments.items.length || null
			: combinedFileCount(
					agentFileCount,
					fileIndex.mode === "index"
						? fileIndex.rows.map((row) =>
								row.ref.type === "artifact" ? row.ref.digest : null,
							)
						: [],
					attachments,
				);
	const [isCreateFileDialogOpen, setCreateFileDialogOpen] = useState(false);
	const [isCreatingFile, setIsCreatingFile] = useState(false);
	const [modifierKey, setModifierKey] = useState("Ctrl");

	useEffect(() => {
		const getPlatform = async () => {
			const platformInfo = await window.api.systemInfo.getPlatformInfo();
			setModifierKey(platformInfo.platform === "darwin" ? "⌘" : "Ctrl");
		};
		getPlatform();
	}, []);

	const addFileAndSelect = useCanvasStore((s) => s.addFileAndSelect);
	const setViewMode = useCanvasStore((s) => s.setViewMode);
	const addMentionedFile = useCanvasStore((s) => s.addMentionedFile);
	const removeManager = useUndoManagerStore((s) => s.removeManager);

	const handleOpenFile = useCallback(async () => {
		if (conversationId) {
			const result = await window.api.selectFile();
			if (result) {
				const newFile: CanvasDocument = {
					id: result.path,
					title: result.path.split("/").pop() || result.path,
					content: result.content,
					path: result.path,
					type: getFileTypeFromPath(result.path),
				};
				addFileAndSelect(conversationId, newFile);
				addMentionedFile(conversationId, newFile);
				setViewMode(conversationId, "documents");
			}
		}
	}, [addFileAndSelect, addMentionedFile, conversationId, setViewMode]);

	useEffect(() => {
		const handleKeyDown = (event: KeyboardEvent) => {
			/*
			 * The pane's two document chords, as one decision (`canvasShortcutAction`).
			 *
			 * `⌘N` is the ONE chord this pane shares with the app at large: the sidebar's
			 * New chat row wears the same cap, and this binding is on the WINDOW, so
			 * without a scope test one press from anywhere in the window would raise
			 * this pane's create-file dialog AND stage a new chat behind it. That test
			 * lives in `keyboard-scopes.ts`, which the app-level binding asks too, so the
			 * two halves cannot drift.
			 *
			 * `⌘O` takes NO such test (see the module), and the asymmetry is deliberate:
			 * nothing else claims `⌘O`, so a scope test there would only take a working
			 * shortcut away from a user whose focus happens to be in the sidebar.
			 *
			 * The rule is a function rather than three conditions here because neither
			 * committed harness can open a canvas: a decision written inline in this
			 * component has no test that can reach it, and the regression direction this
			 * change creates — the pane's `⌘N` no longer scoping, or no longer firing —
			 * would otherwise have no behavioural evidence at all.
			 */
			const action = canvasShortcutAction(event);
			if (action === "open-file") {
				event.preventDefault();
				handleOpenFile();
			} else if (action === "new-file") {
				event.preventDefault();
				setCreateFileDialogOpen(true);
			}
			/*
			 * ESCAPE CLOSES THE CANVAS, AND THAT IS THE WHOLE OF ITS MEANING HERE (UX round 1, U6).
			 *
			 * §I: "Esc closes the canvas (and the run panel, which already works) and returns focus
			 * to the toggle in the top row". §G1 spends the same rung in the app's ONE Esc ladder:
			 * "`Esc` is consumed by, in order: an open composer popover, the question card
			 * (collapse), the canvas (close), and otherwise the running turn (stop)". Neither
			 * clause has an exception, and the reviewer's walk is the measurement: with a chat
			 * open at 1380x900 and focus on the transcript, Escape left the pane exactly as it
			 * was - no close, no view change - because this branch required an OPEN DOCUMENT and
			 * then only switched the pane back to its file list.
			 *
			 * THE VIEWER'S DOOR IS GIVEN UP WITH IT, deliberately and on the record. The
			 * previous shape was itself a fix (round 1: "a viewer was a room with no door"), and
			 * it is unspecified - neither §I nor §G1's ladder names a document-to-list rung - so
			 * it is the side that yields to the two clauses that are the contract. Nothing is
			 * trapped by that: the segment control that switches documents/files is in the pane's
			 * toolbar and on screen the whole time a document is open, and the toggle now closes
			 * the pane from any view.
			 *
			 * Skipped when the event came from inside an open dialog, menu or listbox: Escape
			 * there closes that surface, and a `role="dialog"` that dismissed itself while the
			 * canvas also closed would be two things happening on one key.
			 */
			if (event.key === "Escape" && conversationId) {
				/*
				 * STAND DOWN ON A CLAIM SOMEBODY ELSE ALREADY MADE (UX round 1, U2).
				 * The asks drawer's own Escape closes it with `preventDefault`, and the
				 * drawer's close re-projects the memory, which re-mounts THIS pane inside
				 * the same dispatch — so without this guard the single press that gave
				 * the canvas back would also close it, and closing is a WRITE: the
				 * conversation's own entry would be deleted. This is the same claim
				 * signal `chat-page.tsx`'s ladder and `askClaimsEscape` read — a surface
				 * that already claimed the press keeps it — so the ladder keeps one
				 * consumer per press rather than two.
				 */
				if (event.defaultPrevented) return;
				/*
				 * The same overlay test the app-level binding asks, from the same module: a
				 * second hand-written copy of the four roles is a fifth one waiting to drift.
				 */
				if (pressLandsOnOverlay(event.target)) return;
				event.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => {
			window.removeEventListener("keydown", handleKeyDown);
		};
	}, [handleOpenFile, conversationId, onClose]);

	const handleCreateFile = async (
		details: {
			name: string;
			type: string;
			location: string;
		},
		overwrite = false,
	) => {
		setIsCreatingFile(true);
		try {
			await createFile(details.name, details.type, details.location, overwrite);
			if (conversationId) {
				const newFile: CanvasDocument = {
					id: `${details.location}/${details.name}.${details.type}`,
					title: `${details.name}.${details.type}`,
					content: "",
					path: `${details.location}/${details.name}.${details.type}`,
				};
				addFileAndSelect(conversationId, newFile);
				addMentionedFile(conversationId, newFile);
			}
			setCreateFileDialogOpen(false);
		} catch {
			// Error is already handled by the toast manager
		} finally {
			setIsCreatingFile(false);
		}
	};
	const canvasState = useCanvasStore((state) =>
		conversationId ? state.conversations[conversationId] : undefined,
	);
	/*
	 * THE VIEWS THIS BACKEND OFFERS, and the active view resolved against them.
	 *
	 * A VIEW THAT IS NOT OFFERED CANNOT BE CURRENT (UX round 1, U4). `viewMode` is
	 * PERSISTED, so a session whose backend predates the lifecycle — or a user who had
	 * the `Goals` view open and then attached an older runtime — would otherwise be left
	 * on a view this build does not draw: a pane with no segment, no rows and nothing
	 * to say. The store is not written back: the choice is the user's, it is still
	 * theirs to resume if the runtime is upgraded, and a render that mutates the store
	 * would make this fallback a second writer of the user's preference.
	 */
	const views = canvasViews(goalCapable);
	const storedView = canvasState?.viewMode;
	const currentView: CanvasViewMode =
		storedView && views.some((view) => view.value === storedView)
			? storedView
			: "documents";
	/*
	 * The count the empty state's Files action carries, and the weight it earns.
	 * `fileCount` is optional because the panel is also rendered without a store
	 * (stories, a draft), where there is nothing to count.
	 */
	const fileCountValue = displayedFileCount ?? 0;
	const hasFiles = fileCountValue > 0;

	const setCurrentView = useCallback(
		(viewMode: CanvasViewMode) => {
			if (conversationId) {
				setViewMode(conversationId, viewMode);
			}
		},
		[conversationId, setViewMode],
	);

	// Use the documents prop directly instead of local state
	const documents = initialDocuments;
	const [internalActiveDocumentId, setInternalActiveDocumentId] = useState<
		string | null
	>(documents.length > 0 ? documents[0].id : null);

	// Use external active document ID if provided, otherwise use internal state
	const activeDocumentId = externalActiveDocumentId ?? internalActiveDocumentId;

	// Get the active document
	const activeDocument = useMemo(
		() => documents.find((doc) => doc.id === activeDocumentId) || null,
		[documents, activeDocumentId],
	);

	// Handle changing the active document
	const handleChangeActiveDocument = useCallback(
		(documentId: string) => {
			if (externalChangeActiveDocument) {
				externalChangeActiveDocument(documentId);
			} else {
				setInternalActiveDocumentId(documentId);
			}
		},
		[externalChangeActiveDocument],
	);

	const handleSwitchToDocumentView = useCallback(
		(documentId: string) => {
			setCurrentView("documents");
			handleChangeActiveDocument(documentId);
		},
		[handleChangeActiveDocument, setCurrentView],
	);

	// Handle closing a document
	const handleCloseDocument = useCallback(
		(documentId: string) => {
			// Remove the document
			onCloseDocument(documentId);
			removeManager(documentId);

			/*
			 * If we're closing the active document, the selection moves to the tab that
			 * takes its place - the following one, or the preceding one when the closed
			 * tab was last (design review round 1, D1; the same rule the ✕ handler in
			 * `chat-content.tsx` applies, from the same module, so the pane and the strip
			 * cannot land on two different documents).
			 */
			if (activeDocumentId === documentId) {
				const newActiveId =
					tabFollowingClose(documents, documentId)?.id ?? null;

				if (externalChangeActiveDocument) {
					externalChangeActiveDocument(newActiveId as string);
				} else {
					setInternalActiveDocumentId(newActiveId);
				}
			}
		},
		[
			documents,
			activeDocumentId,
			externalChangeActiveDocument,
			onCloseDocument,
			removeManager,
		],
	);

	return (
		/*
		 * THE DOCK IS THE DRAWER, AND `elevated` IS THE DRAWER'S RUNG.
		 *
		 * It was `canvas` — the conversation's own ground — so the pane's body and the
		 * transcript read as one plane; and the pass before this one had already refused
		 * `surface` for the opposite reason: `surface` IS the sidebar's role, and
		 * `surface` against itself measures ΔE00 0 on all 59 palettes — "the two ends of
		 * the window were literally the same tone", which is the report that moved this
		 * pane off `surface` in the first place.
		 *
		 * `elevated` is one rung ABOVE the chrome, which is what a drawer is: the ladder
		 * is monotone on all 59 palettes in one ordering (`sunken` < `canvas` <
		 * `surface` < `elevated`), `pane-slot.tsx` already calls this slot a drawer ("the
		 * drawer opening and closing that moves it"), and `branding.md`'s elevation
		 * clause lists exactly the things that leave the flow — menu, dialog, drawer,
		 * popover, tooltip, select. Measured with the repo's own `deltaE` over all 59
		 * palettes: `elevated` against the conversation's `canvas` is ΔE00 4.17
		 * (`catppuccinMacchiato`, the fleet's tightest) to 11.64 (`radient`), median
		 * 5.46 — 0 of 59 under 4.0, which is the region floor
		 * `scripts/contrast-contract.mjs` asserts on that pair.
		 *
		 * THE TWO REFUSED ALTERNATIVES, stated so this is not re-litigated by
		 * "simplifying" it back: `surface` merges with the sidebar (ΔE00 0 against
		 * itself on every palette — the first clause of the operator's earlier report)
		 * and separates from the conversation by only 2.05 at the tight end, 31 of 59
		 * palettes under 3.0. `sunken` is refused by the number before the argument:
		 * 2.0028 against the conversation is the field floor with 0.0028 of headroom, and
		 * `sunken` is already where this pane's own recessed content lives — the tab
		 * strip, the editor, the terminal. A fifth token is refused because it cannot be
		 * authored honestly: the four rungs are monotone on every palette in one single
		 * ordering, so a new ground between any two of them lands under the field floor
		 * exactly where they are closest, at the price of 59 literal declarations and a
		 * permanent drift risk against the rung it duplicates.
		 *
		 * THE LANE'S THIRD STOP MOVES WITH THIS ROOT (`chat-layout.tsx`): the 32px band
		 * above the slot is painted in this pane's ground, so the pane is continuous from
		 * y0 down. A pane-only change would leave this tone meeting the lane at y32 —
		 * the hard horizontal cut the previous pass removed, one layer up and at a bigger
		 * step. `scripts/pane-slot-ground.test.mjs` reads the stop and this root and
		 * refuses them disagreeing, because only the pair is a decision.
		 *
		 * ONE PLANE INSIDE THE PANE IS STILL `surface`, AND IT IS NOT A REVERSAL OF
		 * THE ABOVE. The Files list's rows paint `rowCurrent` and
		 * `hover:bg-row-hover`, and a surface that paints either role has to BE
		 * `surface`: both roles are authored as steps OF that panel, so painted on a
		 * rung the fill lands inside the ladder instead of out of it - § 4 of
		 * `docs/design/row-states-refinement.md`, whose § 9.2 names this list among
		 * the surfaces it binds. The two directions therefore collide on one element,
		 * and the resolution is to SPLIT it rather than to relax either: this root
		 * wears `elevated` (the expression `scripts/pane-slot-ground.test.mjs` reads
		 * from the lane's own stop) and the row plane is the list's own scroller in
		 * `canvas-file-viewer.tsx`, which wears the `surface` its rows are authored
		 * against. Measured with the repo's own `deltaE` over all 59 palettes:
		 * resolved off `canvas` the selection falls under the 2.0
		 * field floor on 7 of 59 (minimum 0.83, `kanagawaLotus`) and the hover on 5
		 * (minimum 0.51, `tokyoNightDay`); off that `surface` it is 0 of 59 and 1 of
		 * 59.
		 */
		<section
			aria-label={t("ui.canvas.shell.canvas")}
			data-tour-tag="canvas-container"
			/*
			 * The boundary the canvas's own `⌘N` is scoped to
			 * (`features/chat/keyboard-scopes.ts`): a press from inside this element
			 * is the pane's, and one from the dock's resize divider or the sidebar beside
			 * it is the page's. It sits on the pane's own root rather than on the
			 * dock wrapper so the divider — chrome, not a document action — is
			 * outside it.
			 */
			data-canvas-shortcuts
			data-glass-region="pane"
			className={cn("panel-top-pad flex h-full flex-col bg-elevated")}
		>
			{/*
			 * One 40px chrome bar: what you are looking at on the left, what you
			 * can do about it on the right, and the dismiss last. The two file
			 * actions keep `icon-sm` so the whole bar reads as chrome rather than
			 * as content — the same weight relationship Zed and VS Code use
			 * between a dock's title bar and the editor under it.
			 *
			 * NO GROUND OF ITS OWN. It was `sunken`, which is what made the pane's icon
			 * row a band whose background differed from the pane's body — the operator's
			 * report. Transparent is the fix rather than a smaller band: the icons float
			 * on the dock's own ground, so the pane reads as ONE surface from its top
			 * edge down.
			 *
			 * What carries their legibility is the ladder's own ink floors rather than a
			 * band, and they are measured rather than assumed: across the 59 palettes the
			 * inactive segments' `ink-muted` reaches 6.23:1 on `canvas` at its worst
			 * (`kanagawaLotus`) and the segment that is selected takes `surface` + `ink`,
			 * which is 8.01:1 on `canvas` at its worst (`rosePineDawn`) and 8.15:1 on
			 * `surface` (`catppuccinFrappe`). The bar's own contrast is unchanged by this
			 * pass: what moved under the icons is the ground, not the ink.
			 *
			 * The tab strip below keeps `sunken`, and it is now the only recessed track
			 * in the pane — which is this app's idiom for a control group's track (the
			 * `ViewSwitcher`'s own note says the same) and is what keeps the selected
			 * tab's `surface` reading as continuous with the document.
			 */}
			<div
				className={cn(
					"flex h-10 shrink-0 items-center justify-between gap-2 px-2",
					/*
					 * THE CONTROLS' CORNER, RESERVED (chat redesign §J4). On Windows and Linux
					 * Electron draws the caption buttons into the client area's top-right 40px,
					 * and a pane's toolbar is the row that reaches the window's right edge while
					 * that pane is open - so its trailing control has to end before them.
					 *
					 * PADDING here where the chat header uses a spacer, and the difference is the
					 * row rather than the rule: this row is a single `justify-between` line whose
					 * last child IS the control that must clear the buttons, so reserving the
					 * width at the end is the same thing as moving it left. The header cannot use
					 * padding because its action cluster is `ml-auto` inside a row that can wrap,
					 * and padding there would spend the buttons' width on the wrapped line too.
					 * `max(0.5rem, ...)` keeps the row's own 8px at rest, which is where
					 * `--chrome-inset-end` is 0 (macOS, and every native-frame launch). The inset
					 * is the shell's `--chrome-inset-end-pane` - the OS buttons' width LESS the 44px
					 * panel rail that now stands under their trailing part (#872) - with the full
					 * inset as the fallback for a pane rendered outside the shell.
					 */
					"[padding-inline-end:max(0.5rem,var(--chrome-inset-end-pane,var(--chrome-inset-end)))]",
				)}
			>
				<ViewSwitcher
					current={currentView}
					onChange={setCurrentView}
					/*
					 * THE SAME LIST THE ACTIVE VIEW WAS RESOLVED AGAINST, so the segment a user can
					 * press and the view the pane may draw are one set (UX round 1, U4): on a backend
					 * without the lifecycle there is no fourth segment AND no fourth pane, and the
					 * two facts come from this one call rather than from two checks that could
					 * drift apart.
					 */
					views={views}
					fileCount={displayedFileCount}
					goalCount={goalHistory.length}
					/*
					 * The Goals segment's number is what the list CARRIES, so the segment is told
					 * when that is not the same as what the session settled (design review round
					 * 1, F5): the name then admits the cap, which is what the pane beside it
					 * already does and the one claim the flag exists to keep honest.
					 */
					goalTruncated={goalHistoryTruncated}
				/>
				<div className={cn("flex shrink-0 items-center gap-0.5")}>
					<Tooltip
						content={t("ui.canvas.shell.new_file_n", {
							modifierkey: modifierKey,
						})}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={t("ui.canvas.shell.new_file_n", {
								modifierkey: modifierKey,
							})}
							onClick={() => setCreateFileDialogOpen(true)}
							data-tour-tag="canvas-create-file-button"
						>
							<FilePlus aria-hidden="true" />
						</Button>
					</Tooltip>
					<Tooltip
						content={t("ui.canvas.shell.open_file_from_disk_o", {
							modifierkey: modifierKey,
						})}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={t("ui.canvas.shell.open_file_from_disk_o", {
								modifierkey: modifierKey,
							})}
							onClick={handleOpenFile}
						>
							<FileUp aria-hidden="true" />
						</Button>
					</Tooltip>
					{/*
					 * A panel-collapse glyph, not a generic ✕. The ✕ read as
					 * "close the document" beside a strip of tabs that each carry
					 * their own ✕; this one says which way the panel goes.
					 */}
					<Tooltip content={t("ui.canvas.shell.close_canvas")}>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={t("ui.canvas.shell.close_canvas")}
							onClick={onClose}
							data-tour-tag="close-canvas-button"
						>
							<PanelRightClose
								aria-hidden="true"
								className="rtl:-scale-x-100"
							/>
						</Button>
					</Tooltip>
				</div>
			</div>
			{currentView === "documents" && (
				<>
					{/* Tabs for document navigation */}
					<CanvasTabs
						documents={documents}
						activeDocumentId={activeDocumentId}
						onChangeActiveDocument={handleChangeActiveDocument}
						onCloseDocument={handleCloseDocument}
					/>

					{/*
					 * Document content area, and the panel half of the tab strip
					 * above it. It is only wrapped when a document is actually
					 * mounted, which is the same condition under which the strip
					 * puts `aria-controls` on the selected tab.
					 */}
					{activeDocument && (
						<TabPanel
							id={CANVAS_DOCUMENT_PANEL_ID}
							labelledBy={CANVAS_SELECTED_TAB_ID}
						>
							{/*
							 * The document's own line: the file's last modification, and the
							 * control that reads it again. Inside the panel, so it travels
							 * with the `aria-controls` relationship the strip already establishes,
							 * and OUTSIDE `CanvasContent` so every viewer gets it - including
							 * the ones with no chrome bar of their own.
							 */}
							{/*
							 * Not for an artifact: the line states when the FILE was last
							 * modified and offers to re-read it from disk, and an artifact is
							 * content-addressed bytes in the attachment store - immutable by
							 * construction, with no file to stat. Its probe of `artifact:<digest>`
							 * would answer "missing" and stamp "No longer on disk" on a picture
							 * that is fine.
							 */}
							{/* Nor for a PEER's file: it has no file on THIS disk to stat, and
							 * the probe stamped "No longer on disk" on it (QA Q1-3). */}
							{!activeDocument.artifact && !activeDocument.remote && (
								<DocumentFreshnessBar
									document={activeDocument}
									conversationId={conversationId}
								/>
							)}
							{/*
							 * KEYED BY THE DOCUMENT'S OWN IDENTITY (round 5). The viewers keep
							 * local state - a buffer, a dirty flag, an original content ref -
							 * and React reuses a component instance when the same type sits at
							 * the same position, which is exactly what a tab switch is: the
							 * prop changes and the state stays. A scene run caught the
							 * consequence with the file's own bytes: open `ts-a.py`, type,
							 * open `ts-b.py`, type, and `ts-b.py` came back holding A's
							 * content with B's new keystrokes appended. The key makes a
							 * switch a fresh mount, which is what every viewer already
							 * assumes (its effects seed from `document` and it registers with
							 * the buffer owner on mount).
							 */}
							<CanvasContent
								key={activeDocument.id}
								document={activeDocument}
								conversationId={conversationId}
								agentId={agentId}
							/>
						</TabPanel>
					)}

					{/* Empty state when no documents are open */}
					{!activeDocument && documents.length === 0 && (
						<EmptyState
							title={t("ui.canvas.shell.nothing_open_yet")}
							description={t(
								"ui.canvas.shell.open_a_file_to_read_or_edit_it_here_files_the_agent_mentions_in_the_conv",
							)}
						>
							{/*
							 * Three actions, and ALWAYS these three in this order: browse what the
							 * conversation already touched, open something from disk, or start an
							 * empty file. The order is fixed because an action that moves between
							 * conversations is the same defect as a row that re-sorts itself - only
							 * its weight varies with state.
							 *
							 * The weight is the state: with files to browse the Files action is the
							 * panel's one `primary`, because when the conversation has files and none
							 * is open the useful next step is to see them. With none it is a
							 * `secondary` like its siblings - the accent is not spent on a
							 * destination that is empty, and the label's own lack of a count says so.
							 *
							 * The count is the third and last place the file count belongs (the
							 * switcher segment's accessible name and the panel head are the other
							 * two): at the point of decision. It is not repeated as a badge in the
							 * switcher, where a number inside a 24px icon button either clips or
							 * pushes the row apart.
							 */}
							<Button
								variant={hasFiles ? "primary" : "secondary"}
								size="sm"
								onClick={() => setCurrentView("files")}
							>
								<FolderOpen aria-hidden="true" />
								{hasFiles
									? t("ui.canvas.shell.browse_filesc0c547", {
											filecountvalue: fileCountValue,
										})
									: t("ui.canvas.shell.browse_files")}
							</Button>
							<Button variant="secondary" size="sm" onClick={handleOpenFile}>
								<FileUp aria-hidden="true" />
								{t("ui.canvas.shell.open_file_from_disk")}
							</Button>
							<Button
								variant="secondary"
								size="sm"
								onClick={() => setCreateFileDialogOpen(true)}
							>
								<FilePlus aria-hidden="true" />
								{t("ui.canvas.shell.new_file")}
							</Button>
						</EmptyState>
					)}
				</>
			)}
			{currentView === "files" && conversationId && (
				/*
				 * `key` on the CONVERSATION, so a switch to another conversation starts the
				 * panel with no query and no filter.
				 *
				 * The query and the kind filter are component state (the canvas store is
				 * persisted, and a stored query would re-open the panel narrowed with no
				 * visible cause), which means they live and die with this instance. Nothing
				 * in the mount chain is keyed by conversation, so without this the same
				 * instance carried one conversation's query into the next one's list - the
				 * failure component state was chosen to avoid, just at a longer interval.
				 * A key is a remount by construction; an effect that resets two pieces of
				 * state is the same behaviour with a render in between and a dependency to
				 * keep in step.
				 *
				 * A switch between VIEWS (files to variables and back) already resets both,
				 * because the panel unmounts; that one is recorded in
				 * `docs/design/canvas-files-list.md` as deliberate.
				 */
				<CanvasFileViewer
					key={conversationId}
					conversationId={conversationId}
					sessionId={sessionId}
					cwd={filesSourceReady ? currentWorkingDirectory : undefined}
					index={
						fileIndex.mode === "fallback" && !filesSourceReady
							? {
									...fileIndex,
									mode: "negotiating",
									state: "loading",
									localReadAllowed: false,
								}
							: fileIndex
					}
					onSwitchToDocumentView={handleSwitchToDocumentView}
					scan={scan}
					attachments={attachments}
				/>
			)}
			{currentView === "variables" && conversationId && (
				/*
				 * `sessionId`, not `conversationId`: the panel asks the backend what is
				 * in a session's namespace, and only a real session id can be answered
				 * - see the prop's own note. Undefined is a draft, which the panel has
				 * honest copy for and no call to make.
				 */
				<CanvasVariablesViewer
					sessionId={sessionId}
					turnTerminal={turnTerminal}
				/>
			)}
			{/*
			 * The goals view needs NO session id and makes no call: its rows are the
			 * frame's `goal_history`, already in the snapshot this pane's owner holds.
			 * That is the whole reason it is a view of the pane rather than a panel that
			 * fetches — and the reason it renders on a draft pane too, where the honest
			 * answer is the empty state (a draft has no settled goals yet).
			 *
			 * THE PANE IS GATED BY THE SAME DERIVATION AS ITS SEGMENT (UX round 1, U4), and
			 * that is `currentView` above rather than a condition written here: the active
			 * view is resolved against `views`, so on a backend without the lifecycle
			 * `currentView` cannot be `"goals"` at all — no segment, no pane, and no empty
			 * state promising *"Finished goals are kept here"* about a backend that keeps
			 * nothing. A second `goalCapable &&` here would be a second gate, which is the
			 * shape that lets the two disagree.
			 */}
			{currentView === "goals" && (
				<CanvasGoalsViewer
					entries={goalHistory}
					truncated={goalHistoryTruncated}
					goalPresent={goalPresent}
				/>
			)}
			{currentView === "projects" && (
				/*
				 * Keyed by session so a conversation switch remounts on THAT
				 * conversation's own state; the open project lives in the canvas store
				 * per conversation (round-1 U4), and the turn-end refresh is
				 * `ChatContent`'s, so it runs with this view closed too (R1-3).
				 */
				<CanvasProjectsViewer
					key={sessionId ?? "draft"}
					sessionId={sessionId}
					conversationId={conversationId}
				/>
			)}
			{/* Placeholder if no conversation context for files or variables view */}
			{(currentView === "files" || currentView === "variables") &&
				!conversationId && (
					<EmptyState
						title={t("ui.canvas.shell.no_conversation_open")}
						description={t(
							"ui.canvas.shell.start_a_conversation_with_an_agent_to_see_the_files_and_variables_it_is",
						)}
					/>
				)}
			{agentId && (
				<CreateFileDialog
					open={isCreateFileDialogOpen}
					onClose={() => setCreateFileDialogOpen(false)}
					onSave={handleCreateFile}
					isSaving={isCreatingFile}
					currentWorkingDirectory={currentWorkingDirectory}
				/>
			)}
		</section>
	);
};

export const Canvas = memo(CanvasComponent);
