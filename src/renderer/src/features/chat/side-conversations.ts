import {
	desktopResult,
	userFacingMessage,
} from "@shared/api/local-operator/desktop-api";
import {
	paintPendingSend,
	replacePendingSendText,
	retractLocalEcho,
	settlePendingSend,
} from "@shared/hooks/use-canonical-session";
import { t } from "@shared/i18n";
import {
	type admitChatDraft,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	type DraftSideCanvasTab,
	type LiveSideCanvasTab,
	type SideCanvasTab,
	createDraftSideCanvasTab,
	createSideCanvasTab,
	isDraftSideCanvasTab,
	registerCanvasTabRemovedHandler,
	useCanvasStore,
} from "@shared/store/canvas-store";
import { pendingMessageMedia } from "@shared/store/chat-draft-media";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import type { SendLock } from "./ask-answer";
import type { UndeliveredTurn } from "./canonical/canonical-transcript";
import {
	type TranscriptState,
	appendPendingUser,
} from "./canonical/transcript-reducer";
import {
	type InlineQuotePayload,
	composerField,
	focusComposer,
	hasComposerQuoteInserter,
	insertQuoteIntoComposer,
} from "./composer-field";
import type { AdmissionSeam } from "./utils/message-budget";
import { extractInlineQuotes } from "./utils/reply-utils";

export type SideBranch = {
	session_id: string;
	parent_id: string;
	cut_entry_id: string | null;
	first_child_seq?: number;
	title?: string;
};

export const sideTab = (branch: SideBranch) =>
	createSideCanvasTab(
		branch.session_id,
		branch.parent_id,
		branch.cut_entry_id,
		branch.title,
		branch.first_child_seq,
	);

export async function listSideConversations(
	rootId: string,
): Promise<LiveSideCanvasTab[]> {
	const result = await desktopResult<{ data: { branches: SideBranch[] } }>({
		op: "sessions.side.list",
		sessionId: rootId,
	});
	const { branches } = result.data;
	const rootTitle =
		useCanonicalSessionsStore.getState().sessionsById[rootId]?.title;
	const titles = new Map(branches.map((row) => [row.session_id, row.title]));
	return branches.map((row) =>
		sideTab(
			row.title === rootTitle || row.title === titles.get(row.parent_id)
				? { ...row, title: undefined }
				: row,
		),
	);
}

// Admission may outlive the tab that started it. Hold the receipt by CHILD id
// rather than a component ref. The draft itself lives in the regular input
// store so closing, reopening and promoting all keep the same unsent text.
type SideInput = Pick<
	Parameters<typeof admitChatDraft>[1],
	"attachments" | "images" | "files" | "mode" | "inputMode" | "delivery"
>;

type Admission = {
	text: string;
	input: SideInput;
	rendered?: string;
	requestId: string;
	submittedAt: number;
	accepted: boolean;
	error: string | null;
	/** The editor has moved on; only this receipt's own action can replay it. */
	displaced?: boolean;
};
export const useSideAdmissions = create<Record<string, Admission | undefined>>(
	() => ({}),
);

// A displaced send no longer owns the editor, even if the user later types
// identical bytes. Keep its immutable wire payload independently of the next
// press, including the files already uploaded and any inline image bytes.
type FailedSend = Admission & {
	error: string;
	beforeAdmission?: AdmissionSeam;
};
export const useFailedSideSends = create<
	Record<string, FailedSend[] | undefined>
>(() => ({}));

export function forgetFailedSideSend(sessionId: string, requestId: string) {
	useFailedSideSends.setState((state) => {
		const remaining = state[sessionId]?.filter(
			(send) => send.requestId !== requestId,
		);
		return { [sessionId]: remaining?.length ? remaining : undefined };
	});
}

// Track every request ID submitted in a side session during this renderer
// lifetime so sending a 2nd turn before `journal_order` settles never makes
// turn 1 lose its child provenance and disappear behind the cutoff filter.
const childSubmittedRequestIds = new Map<string, Set<string>>();

function rememberChildRequestId(sessionId: string, requestId: string) {
	let ids = childSubmittedRequestIds.get(sessionId);
	if (!ids) {
		ids = new Set();
		childSubmittedRequestIds.set(sessionId, ids);
	}
	ids.add(requestId);
}

type SideComposer = SideInput & {
	onEchoPainted?: () => void;
	beforeAdmission?: AdmissionSeam;
	/** Source composer key when upgrading an unstarted draft side tab into a live session. */
	draftKey?: string;
};

export function retrySideMessage(sessionId: string, requestId: string) {
	const failed = useFailedSideSends
		.getState()
		[sessionId]?.find((send) => send.requestId === requestId);
	if (!failed) return Promise.resolve(false);
	return admitSideMessage(
		sessionId,
		failed.text,
		{
			...failed.input,
			beforeAdmission: failed.beforeAdmission,
		},
		failed,
	);
}

export function sendSideMessage(
	sessionId: string,
	text: string,
	composer?: SideComposer,
) {
	return admitSideMessage(sessionId, text, composer);
}

async function admitSideMessage(
	sessionId: string,
	text: string,
	composer?: SideComposer,
	retry?: FailedSend,
): Promise<boolean> {
	const previous = useSideAdmissions.getState()[sessionId];
	if (previous && !previous.error && !previous.accepted) return false;
	const { onEchoPainted, beforeAdmission, draftKey, ...pressed } = composer ?? {
		attachments: [],
		images: [],
		mode: "prompt",
		inputMode: "typed",
	};
	const sourceKey = draftKey ?? sessionId;
	// The owner hashes the whole request. Retrying the same draft after a lost
	// acknowledgement must not recompute mode, file digests or expanded skills.
	const replay =
		retry ??
		(previous?.error &&
		!previous.displaced &&
		previous.text === text &&
		previous.input.attachments.length === pressed.attachments.length &&
		previous.input.attachments.every(
			(path, i) => path === pressed.attachments[i],
		)
			? previous
			: undefined);
	const requestId = replay?.requestId ?? crypto.randomUUID();
	const input = replay?.input ?? pressed;
	rememberChildRequestId(sessionId, requestId);
	const admission: Admission = {
		text,
		input,
		requestId,
		submittedAt: Date.now(),
		accepted: false,
		error: null,
	};
	useSideAdmissions.setState({ [sessionId]: admission });
	if (retry) forgetFailedSideSend(sessionId, requestId);
	const sourceRow = () =>
		useConversationInputStore.getState().inputByConversation[sourceKey];
	// Only the snapshot's initial question can arrive without a mounted
	// composer. MessageInput owns all other clears, including staged chips.
	if (!composer && sourceRow()?.currentInput === text)
		useConversationInputStore.getState().setComposerText(sourceKey, "");
	const media = pendingMessageMedia(requestId, input.images, input.files);
	paintPendingSend(sessionId, {
		id: requestId,
		text,
		...media,
		busy: input.mode === "steer",
		submittedAt: admission.submittedAt,
	});
	// sideTranscript also projects this receipt when a cold snapshot replaces
	// the stream seed. Don't retain a callback that could clear a later mount.
	onEchoPainted?.();
	const cleared = sourceRow();
	const flight = onEchoPainted && cleared?.inFlight;
	let rendered: string | undefined;
	try {
		rendered =
			replay?.rendered ??
			(beforeAdmission ? await beforeAdmission(sessionId) : undefined) ??
			text;
		if (rendered !== text) {
			replacePendingSendText(sessionId, requestId, rendered);
			useSideAdmissions.setState({ [sessionId]: { ...admission, rendered } });
		}
		await desktopResult({
			op: "sessions.message",
			sessionId,
			requestId,
			text: rendered,
			mode: input.mode,
			inputMode: input.inputMode,
			delivery: input.delivery,
			images: input.images.length ? input.images : undefined,
			files: input.files?.length ? input.files : undefined,
		});
		settlePendingSend(sessionId, requestId);
	} catch (error) {
		// An owner echo beats a lost HTTP acknowledgement. Otherwise return only
		// our own cleared row; even an edit back to empty is a newer draft.
		if (retractLocalEcho(sessionId, requestId) !== "owner") {
			const restored =
				!retry &&
				sourceRow() === cleared &&
				!cleared?.currentInput &&
				(!onEchoPainted || Boolean(flight));
			if (restored) {
				if (flight)
					useConversationInputStore
						.getState()
						.returnInFlight(sourceKey, sessionId);
				else if (!composer)
					useConversationInputStore.getState().setComposerText(sessionId, text);
			}
			const failed: FailedSend = {
				...admission,
				displaced: !restored,
				rendered,
				// Never bypass an expansion/budget check that failed before POST.
				beforeAdmission: rendered === undefined ? beforeAdmission : undefined,
				error: userFacingMessage(
					error,
					t("ui.chat.canonical.send_failure.generic"),
				),
			};
			if (!restored) {
				useFailedSideSends.setState((state) => ({
					[sessionId]: [...(state[sessionId] ?? []), failed],
				}));
			}
			useSideAdmissions.setState({ [sessionId]: failed });
			return false;
		}
	} finally {
		if (flight && sourceRow()?.inFlight === flight)
			useConversationInputStore
				.getState()
				.settleInFlight(
					sourceKey === sessionId ? [sessionId] : [sourceKey, sessionId],
				);
		if (sourceKey !== sessionId && !sourceRow()?.inFlight)
			useConversationInputStore.getState().clearAll?.(sourceKey);
	}
	// HTTP acceptance and the SSE/history echo are independent. A cold
	// snapshot can still replace the optimistic row after the POST resolves.
	useSideAdmissions.setState({
		[sessionId]: { ...admission, rendered, accepted: true },
	});
	return true;
}

export function forgetSideAdmission(sessionId: string, requestId: string) {
	useSideAdmissions.setState((state) => {
		if (state[sessionId]?.requestId !== requestId) return state;
		const next = { ...state };
		delete next[sessionId];
		return next;
	}, true);
}

// The journal ordinal survives display filtering (session_state, condensed
// spans) and tool:<callId> identities. Never infer “all new” from a missing
// painted cut, and never leak cold unindexed history-page rows (entries or
// collapsed_segments lacking ordinals) below a child turn while `journal_order`
// is still building or partially settled.
function childHistory(
	source: TranscriptState,
	tab: LiveSideCanvasTab,
	pending: Admission | undefined,
	failures: readonly FailedSend[],
	seqOf: (row: TranscriptState["records"][number]) => number | undefined,
	childRequestIds?: ReadonlySet<string>,
) {
	const boundary = tab.firstChildSeq;
	// Allow a visible `cutEntryId` fallback either for legacy tabs without
	// `firstChildSeq` OR while the transcript is still unindexed (`building`,
	// no generation and no resolved ordinals) so reopening a previously-used
	// side conversation reveals post-cut child turns without leaking parent rows.
	const hasAnyResolvedSeq =
		boundary !== undefined &&
		(source.journalGeneration !== undefined ||
			source.records.some((row) => seqOf(row) !== undefined));
	const cut =
		(boundary === undefined || !hasAnyResolvedSeq) && tab.cutEntryId
			? source.records.findIndex(
					(row) =>
						row.id === tab.cutEntryId ||
						row.sourceEntryId === tab.cutEntryId ||
						(row.kind === "collapsed_segment" &&
							row.spanEndId === tab.cutEntryId),
				)
			: -1;
	const isKnownChild = (row: TranscriptState["records"][number]): boolean =>
		row.id === pending?.requestId ||
		Boolean(childRequestIds?.has(row.id)) ||
		failures.some((send) => send.requestId === row.id) ||
		(row.kind === "user" && (row.local === true || row.provisional === true)) ||
		(row.kind === "notice" && row.id.startsWith("local:")) ||
		(row.kind === "assistant" && row.streaming === true) ||
		(row.kind === "tool" &&
			(row.phase === "composing" ||
				row.phase === "queued" ||
				row.phase === "running")) ||
		source.liveRecordIds?.has(row.id) === true;

	let records: TranscriptState["records"];
	let filteredAnyBeforeFirst = false;
	if (boundary === 0) {
		records = source.records;
	} else if (boundary !== undefined) {
		const kept: TranscriptState["records"] = [];
		const keptIds = new Set<string>();
		for (let i = 0; i < source.records.length; i += 1) {
			const row = source.records[i];
			const seq = seqOf(row);
			const keep =
				seq !== undefined
					? seq >= boundary
					: isKnownChild(row) ||
						(cut >= 0 && i > cut) ||
						(row.kind === "supplement" &&
							typeof row.anchor === "string" &&
							keptIds.has(row.anchor));
			if (keep) {
				kept.push(row);
				keptIds.add(row.id);
			} else if (kept.length === 0) {
				filteredAnyBeforeFirst = true;
			}
		}
		records = kept;
	} else if (cut >= 0) {
		records = source.records.slice(cut + 1);
		filteredAnyBeforeFirst = true;
	} else {
		const first = source.records.findIndex(isKnownChild);
		if (first < 0) {
			records = [];
			filteredAnyBeforeFirst = source.records.length > 0;
		} else {
			records = source.records.slice(first);
			filteredAnyBeforeFirst = first > 0;
		}
	}

	const firstKept = records[0];
	const firstKeptSeq = firstKept ? seqOf(firstKept) : undefined;
	// Do not offer "Load earlier" when already at the cut boundary (no older
	// child rows exist before `firstChildSeq`), or when only live/local/known
	// unindexed child rows exist with no older durable child page behind them.
	const atCut =
		!source.hasMore ||
		filteredAnyBeforeFirst ||
		records.length === 0 ||
		(boundary !== undefined &&
			boundary > 0 &&
			(firstKeptSeq === boundary ||
				(firstKeptSeq === undefined && isKnownChild(firstKept))));
	return {
		atCut,
		transcript: {
			...source,
			// Only the full chat shows the transition from inherited history.
			fork: undefined,
			hasMore: !atCut,
			records,
			index: new Map(records.map((record, index) => [record.id, index])),
		},
	};
}

export function sideTranscript(
	source: TranscriptState,
	tab: SideCanvasTab | undefined,
	admission?: Admission,
	failures: readonly FailedSend[] = [],
) {
	const pending = admission?.error ? undefined : admission;
	const seqOf = (
		row: TranscriptState["records"][number],
	): number | undefined => {
		if (typeof row.journalSeq === "number") return row.journalSeq;
		if (row.kind === "collapsed_segment") {
			if (typeof row.firstSeq === "number") return row.firstSeq;
			return (
				source.journalPositions?.get(row.spanStartId)?.seq ??
				source.journalPositions?.get(row.id)?.seq
			);
		}
		if (row.kind === "supplement") {
			return (
				source.journalPositions?.get(row.sourceEntryId ?? row.id)?.seq ??
				source.journalPositions?.get(row.id)?.seq ??
				source.journalPositions?.get(row.anchor)?.seq
			);
		}
		return (
			source.journalPositions?.get(row.sourceEntryId ?? row.id)?.seq ??
			source.journalPositions?.get(row.id)?.seq
		);
	};
	// Promotion changes the reader, not the session. Only a live canvas tab cuts
	// inherited history; a full chat keeps the original page and its cursors.
	const liveTab = tab && !isDraftSideCanvasTab(tab) ? tab : undefined;
	const history = liveTab
		? childHistory(
				source,
				liveTab,
				pending,
				failures,
				seqOf,
				childSubmittedRequestIds.get(liveTab.sessionId),
			)
		: { transcript: source, atCut: false };
	let { transcript } = history;
	const echo =
		pending &&
		transcript.records[transcript.index.get(pending.requestId) ?? -1];
	const owner = echo?.kind === "user" && !echo.local;
	// Project recoverable receipts after a cold seed without writing them to
	// canonical history. The owner's echo always wins, even after a lost ACK.
	const delivered: string[] = [];
	for (const send of pending && !echo ? [...failures, pending] : failures) {
		const record =
			transcript.records[transcript.index.get(send.requestId) ?? -1];
		if (record?.kind === "user" && !record.local) {
			delivered.push(send.requestId);
			continue;
		}
		const media = pendingMessageMedia(
			send.requestId,
			send.input.images,
			send.input.files,
		);
		transcript = appendPendingUser(
			transcript,
			send.requestId,
			send.rendered ?? send.text,
			media.images,
			send.submittedAt,
			media.documents,
			send.input.mode === "steer",
		);
	}
	return {
		transcript,
		delivered,
		atCut: history.atCut,
		starting: Boolean(pending && !owner),
		// Until a row has an ordinal, the receipt is its proof of tab membership.
		confirmed: owner && (!tab || seqOf(echo) !== undefined),
	};
}

// Both readers subscribe by session, not by tab lifetime. A failed press is
// independent of the current composer and of the full chat's own draft claim.
export function useSideSendRecovery({
	sessionId,
	source,
	tab,
	blocked,
	lock,
	onRetry,
}: {
	sessionId?: string;
	source: TranscriptState;
	tab?: SideCanvasTab;
	blocked: boolean;
	lock: SendLock;
	onRetry?: () => void;
}) {
	const pending = useSideAdmissions((s) =>
		sessionId ? s[sessionId] : undefined,
	);
	const failures = useFailedSideSends((s) =>
		sessionId ? s[sessionId] : undefined,
	);
	const projection = useMemo(
		() => sideTranscript(source, tab, pending, failures),
		[source, tab, pending, failures],
	);
	const { confirmed, delivered, starting } = projection;
	useEffect(() => {
		if (!sessionId) return;
		if (confirmed && pending?.accepted)
			forgetSideAdmission(sessionId, pending.requestId);
		for (const id of delivered) {
			forgetFailedSideSend(sessionId, id);
			forgetSideAdmission(sessionId, id);
		}
	}, [sessionId, pending, confirmed, delivered]);
	const busy = Boolean(
		starting || (pending && !pending.accepted && !pending.error),
	);
	const retryDisabled = blocked || busy;
	const undeliveredById = useMemo(() => {
		if (!sessionId || !failures) return undefined;
		const rows = new Map<string, UndeliveredTurn>();
		for (const { requestId, error } of failures) {
			if (delivered.includes(requestId)) continue;
			rows.set(requestId, {
				recordId: requestId,
				message: error,
				retryDisabled,
				onSendAgain: () => {
					if (retryDisabled || !lock.tryAcquire()) return;
					onRetry?.();
					void retrySideMessage(sessionId, requestId).finally(lock.release);
				},
			});
		}
		return rows;
	}, [sessionId, failures, delivered, retryDisabled, lock, onRetry]);
	return { ...projection, pending, busy, undeliveredById };
}

export function sideRootIsCurrent(rootId: string) {
	const { activeSessionId, activeDraftKey } =
		useCanonicalSessionsStore.getState();
	return !activeDraftKey && activeSessionId === rootId;
}

// A request belongs to one gesture until the owner answers. Concurrent
// invocations share the whole admission, including its optional first prompt;
// a lost response retries the same receipt rather than creating a sibling.
const snapshots = new Map<
	string,
	{ id: string; promise?: Promise<LiveSideCanvasTab> }
>();

// Idempotent per-draft fork receipts: retrying a failed first send from an
// unstarted draft side tab reuses the same `requestId` so no duplicate fork is
// created. Cleared on success or when the draft tab closes.
const draftForks = new Map<
	string,
	{ id: string; promise?: Promise<LiveSideCanvasTab> }
>();

export function hasPendingDraftFork(draftTabId: string): boolean {
	return draftForks.has(draftTabId);
}

function isDraftTabOpen(rootId: string, draftTabId: string): boolean {
	return Boolean(
		useCanvasStore
			.getState()
			.conversations[rootId]?.tabs.some((tab) => tab.id === draftTabId),
	);
}

/**
 * Derive a clean human-readable tab title from the first draft send, never
 * leaking raw `<reply-to>...</reply-to>` wire XML when the user submits a
 * staged quote with no additional typed context.
 */
export function draftSideTitleHint(content: string, typed?: string): string {
	const typedTrimmed = typed?.trim();
	if (typedTrimmed) return typedTrimmed;
	const parsed = extractInlineQuotes(content.trim());
	return parsed.plainBody.trim() || parsed.quotes[0]?.text.trim() || "";
}

registerCanvasTabRemovedHandler((removed) => {
	const inputStore = useConversationInputStore.getState();
	for (const tab of removed) {
		if (!isDraftSideCanvasTab(tab)) continue;
		draftForks.delete(tab.id);
		inputStore.clearAll?.(tab.id);
	}
});

// Only the tab opened by this gesture may inherit its caret. The transient
// intent is neither persisted with canvas state nor reused by tab reopens.
// `origin === null` represents an explicit non-editor trigger (e.g. clicking
// "Start side conversation" in the selection toolbar or upgrading a focused
// draft tab in place).
const focusOrigins = new WeakMap<
	SideCanvasTab,
	{ origin: HTMLTextAreaElement | null; release: () => void }
>();

function queueSideFocus(
	tab: SideCanvasTab,
	origin: HTMLTextAreaElement | null,
) {
	if (!origin) {
		focusOrigins.set(tab, {
			origin: null,
			release: () => focusOrigins.delete(tab),
		});
		return;
	}
	// A lazy canvas can mount after the command's own clear. That clear is
	// programmatic, whereas any subsequent input event is a new gesture.
	const release = () => {
		focusOrigins.delete(tab);
		origin.removeEventListener("input", release);
		origin.removeEventListener("blur", release);
	};
	focusOrigins.set(tab, { origin, release });
	origin.addEventListener("input", release);
	// A nested handoff itself removes the originating field.
	if (!origin.closest("[data-side-session]"))
		origin.addEventListener("blur", release);
}

export function takeSideFocus(rootId: string, tab: SideCanvasTab) {
	const intent = focusOrigins.get(tab);
	if (!intent) return false;
	const { origin, release } = intent;
	release();
	if (!sideRootIsCurrent(rootId)) return false;
	if (!origin) return true;
	// Opening a nested branch unmounts its submitting pane in this commit.
	return (
		document.activeElement === origin ||
		(tab.parentId !== rootId &&
			!origin.isConnected &&
			document.activeElement === document.body)
	);
}

function isEmptyDraftInput(conversationId: string): boolean {
	const row =
		useConversationInputStore.getState().inputByConversation[conversationId];
	if (!row) return true;
	return (
		!(row.currentInput ?? "").trim() &&
		(row.replies?.length ?? 0) === 0 &&
		(row.attachments?.length ?? 0) === 0 &&
		!row.inFlight
	);
}

/**
 * Open an unstarted local draft side-conversation tab in the Right Canvas
 * without creating a backend session yet. When `quote` is supplied, stage it
 * inline in the draft tab's composer and hand focus cleanly into that draft
 * composer (never stealing focus back to the main chat composer).
 *
 * Reuses an existing completely empty draft tab for the same `parentId` when
 * one is already open; otherwise opens a new draft tab.
 */
export function openDraftSideConversation(
	rootId: string,
	parentId: string,
	quote?: InlineQuotePayload,
): DraftSideCanvasTab {
	const existing = useCanvasStore
		.getState()
		.conversations[rootId]?.tabs.find(
			(item): item is DraftSideCanvasTab =>
				isDraftSideCanvasTab(item) &&
				item.parentId === parentId &&
				isEmptyDraftInput(item.id),
		);
	const tab = existing ?? createDraftSideCanvasTab(parentId);
	const mounted = hasComposerQuoteInserter(tab.id);
	if (!mounted) {
		queueSideFocus(tab, null);
	}
	if (quote) {
		insertQuoteIntoComposer(tab.id, quote, { focus: false });
	}
	useCanvasStore.getState().openCanvasTab(rootId, tab, {
		openCanvas: sideRootIsCurrent(rootId),
	});
	if (mounted && !quote) {
		focusComposer(tab.id);
	}
	return tab;
}

async function createSideSnapshot(
	parentId: string,
	requestId: string,
	title?: string,
): Promise<LiveSideCanvasTab> {
	const { data } = await desktopResult<{
		data: SideBranch & { type: "side_snapshot" };
	}>({
		op: "sessions.side.create",
		sessionId: parentId,
		requestId,
	});
	if (
		data.type !== "side_snapshot" ||
		!data.session_id ||
		data.session_id === parentId ||
		data.parent_id !== parentId
	)
		throw new Error(t("ui.canvas.side.open_failed"));
	return sideTab({ ...data, title: title?.trim() || undefined });
}

/**
 * Fork the parent session on the first send from an unstarted draft side tab,
 * upgrade the draft tab in place to the live `SideCanvasTab`, and admit the
 * message (including staged quotes and attachments) onto the new child session.
 *
 * If `sessions.side.create` fails, the draft tab and its composer contents stay
 * untouched and retrying reuses the same idempotent `requestId`.
 */
export async function submitDraftSideMessage(
	rootId: string,
	draftTab: DraftSideCanvasTab,
	text: string,
	composer?: SideComposer,
	title?: string,
): Promise<boolean> {
	const previous = draftForks.get(draftTab.id);
	if (previous?.promise) {
		await previous.promise;
		return false;
	}
	// Capture the originating draft composer and watch for blur BEFORE awaiting
	// `sessions.side.create` (matching `snapshot()`), so moving focus away or
	// closing/switching tabs mid-create relinquishes focus hand-off cleanly.
	const origin = composerField(draftTab.id);
	let ownsFocus = Boolean(
		origin &&
			typeof document !== "undefined" &&
			document.activeElement === origin,
	);
	const relinquish = () => {
		ownsFocus = false;
	};
	origin?.addEventListener("blur", relinquish);
	const requestId = previous?.id ?? crypto.randomUUID();
	const resolvedTitle = title !== undefined ? title : draftSideTitleHint(text);
	const promise = createSideSnapshot(
		draftTab.parentId,
		requestId,
		resolvedTitle,
	).then(
		(liveTab) => {
			draftForks.delete(draftTab.id);
			return liveTab;
		},
		(error) => {
			// Only retain the idempotent retry receipt while the draft tab is still
			// open; if it was closed mid-create, drop it to avoid leaking the key.
			if (isDraftTabOpen(rootId, draftTab.id)) {
				draftForks.set(draftTab.id, { id: requestId });
			} else {
				draftForks.delete(draftTab.id);
			}
			throw error;
		},
	);
	draftForks.set(draftTab.id, { id: requestId, promise });
	let liveTab: LiveSideCanvasTab;
	try {
		liveTab = await promise;
	} finally {
		origin?.removeEventListener("blur", relinquish);
	}
	const conv = useCanvasStore.getState().conversations[rootId];
	const tabOpen = Boolean(conv?.tabs.some((tab) => tab.id === draftTab.id));
	const baseComposer: SideComposer = composer ?? {
		attachments: [],
		images: [],
		mode: "prompt",
		inputMode: "typed",
	};
	if (!tabOpen) {
		// The user closed the draft tab while `sessions.side.create` was in flight.
		// Deliver the already-submitted prompt to the created child session in the
		// background without reopening the canvas, stealing `activeTabId`, stealing
		// focus, or resurrecting the retired draft composer key.
		useConversationInputStore.getState().clearAll?.(draftTab.id);
		const {
			onEchoPainted: _dropEcho,
			draftKey: _dropKey,
			...background
		} = baseComposer;
		return sendSideMessage(liveTab.sessionId, text, background);
	}
	const active = sideRootIsCurrent(rootId);
	const wasActiveTab = conv?.activeTabId === draftTab.id;
	const handoff = Boolean(
		active &&
			wasActiveTab &&
			origin &&
			ownsFocus &&
			typeof document !== "undefined" &&
			document.activeElement === origin,
	);
	if (handoff) queueSideFocus(liveTab, null);
	// Paint the optimistic echo onto the new child session and clear the draft
	// composer BEFORE swapping the tab so `onEchoPainted` runs while the draft
	// composer is still mounted and the live pane mounts with the echo already
	// painted at the top.
	const sent = sendSideMessage(liveTab.sessionId, text, {
		...baseComposer,
		draftKey: draftTab.id,
	});
	// Upgrade in place without forcing a collapsed canvas back open or stealing
	// `activeTabId` if the user switched to another tab while create was in flight.
	useCanvasStore.getState().replaceCanvasTab(rootId, draftTab.id, liveTab, {
		openCanvas: false,
		preserveActive: !wasActiveTab,
	});
	return sent;
}

export function startSideConversation(
	rootId: string,
	parentId: string,
	question = "",
	origin?: HTMLTextAreaElement | null,
): Promise<LiveSideCanvasTab> {
	const key = JSON.stringify([rootId, parentId, question]);
	const previous = snapshots.get(key);
	if (previous?.promise) return previous.promise;
	const id = previous?.id ?? crypto.randomUUID();
	const promise = snapshot(rootId, parentId, question, id, origin).then(
		(tab) => {
			snapshots.delete(key);
			return tab;
		},
		(error) => {
			snapshots.set(key, { id });
			throw error;
		},
	);
	snapshots.set(key, { id, promise });
	return promise;
}

async function snapshot(
	rootId: string,
	parentId: string,
	question: string,
	requestId: string,
	origin?: HTMLTextAreaElement | null,
) {
	const row = () =>
		useConversationInputStore.getState().inputByConversation[parentId];
	const submitted = row();
	// Leaving the editor even briefly relinquishes the gesture. Row identity
	// also detects edits back to the same bytes, including attachment changes.
	let ownsFocus = origin && origin === document.activeElement;
	const relinquish = () => {
		ownsFocus = false;
	};
	origin?.addEventListener("blur", relinquish);
	const { data } = await desktopResult<{
		data: SideBranch & { type: "side_snapshot" };
	}>({
		op: "sessions.side.create",
		sessionId: parentId,
		requestId,
	}).finally(() => origin?.removeEventListener("blur", relinquish));
	if (
		data.type !== "side_snapshot" ||
		!data.session_id ||
		data.session_id === parentId ||
		data.parent_id !== parentId
	)
		throw new Error(t("ui.canvas.side.open_failed"));
	const tab = sideTab({ ...data, title: question.trim() || undefined });
	// Never pull focus or open the canvas on another conversation if the
	// parent was switched while its owner was taking the snapshot.
	const active = sideRootIsCurrent(rootId);
	const handoff =
		active &&
		ownsFocus &&
		document.activeElement === origin &&
		row() === submitted;
	if (origin && handoff) queueSideFocus(tab, origin);
	// Moving to a different editor can mean moving INTO the tab that this
	// snapshot would replace. Not focusing the new editor is not sufficient:
	// the old one must stay mounted for the next keystroke.
	const preserveActive = Boolean(
		active &&
			origin &&
			!handoff &&
			document.activeElement?.closest(
				"[data-right-canvas-body], [data-side-session]",
			),
	);
	useCanvasStore.getState().openCanvasTab(rootId, tab, {
		openCanvas: active && !preserveActive,
		preserveActive,
	});
	if (question) void sendSideMessage(tab.sessionId, question);
	return tab;
}

export async function promoteSideConversation(
	rootId: string,
	tab: LiveSideCanvasTab,
) {
	const { data } = await desktopResult<{
		data: { type: string; session_id: string };
	}>({
		op: "sessions.side.promote",
		sessionId: tab.sessionId,
		requestId: crypto.randomUUID(),
	});
	if (data.type !== "side_promoted" || data.session_id !== tab.sessionId)
		throw new Error(t("ui.canvas.side.promote_failed"));
	// Walk the owner's family, not just open tabs: a closed intermediate
	// branch still moves its whole subtree. Keep closed tabs closed.
	const descendants = await listSideConversations(tab.sessionId);
	const moved = new Set(descendants.map((child) => child.sessionId));
	const canvas = useCanvasStore.getState();
	const options = { closeCanvas: sideRootIsCurrent(rootId) };
	for (const item of canvas.conversations[rootId]?.tabs ?? []) {
		if (item.kind !== "side" || !item.sessionId || !moved.has(item.sessionId))
			continue;
		canvas.openCanvasTab(tab.sessionId, item, { openCanvas: false });
		canvas.closeCanvasTab(rootId, item.id, options);
	}
	canvas.closeCanvasTab(rootId, tab.id, options);
	void useCanonicalSessionsStore.getState().fetchSessions();
}
