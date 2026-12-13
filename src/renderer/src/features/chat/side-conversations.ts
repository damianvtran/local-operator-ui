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
	noteBusySend,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	type SideCanvasTab,
	createSideCanvasTab,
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
import type { AdmissionSeam } from "./utils/message-budget";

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
): Promise<SideCanvasTab[]> {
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
	| "attachments"
	| "images"
	| "files"
	| "mode"
	| "inputMode"
	| "delivery"
	| "busyMode"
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

type SideComposer = SideInput & {
	onEchoPainted?: () => void;
	beforeAdmission?: AdmissionSeam;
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
	const { onEchoPainted, beforeAdmission, ...pressed } = composer ?? {
		attachments: [],
		images: [],
		mode: "prompt",
		inputMode: "typed",
	};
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
	const row = () =>
		useConversationInputStore.getState().inputByConversation[sessionId];
	// Only the snapshot's initial question can arrive without a mounted
	// composer. MessageInput owns all other clears, including staged chips.
	if (!composer && row()?.currentInput === text)
		useConversationInputStore.getState().setComposerText(sessionId, "");
	const media = pendingMessageMedia(requestId, input.images, input.files);
	paintPendingSend(sessionId, {
		id: requestId,
		text,
		...media,
		submittedAt: admission.submittedAt,
	});
	// sideTranscript also projects this receipt when a cold snapshot replaces
	// the stream seed. Don't retain a callback that could clear a later mount.
	onEchoPainted?.();
	const cleared = row();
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
		if (input.busyMode) noteBusySend(requestId, input.busyMode);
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
				row() === cleared &&
				!cleared?.currentInput &&
				(!onEchoPainted || Boolean(flight));
			if (restored) {
				if (flight)
					useConversationInputStore
						.getState()
						.returnInFlight(sessionId, sessionId);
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
		if (flight && row()?.inFlight === flight)
			useConversationInputStore.getState().settleInFlight([sessionId]);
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
// painted cut. Live rows can trail a known child row before they get ordinals.
function childHistory(
	source: TranscriptState,
	tab: SideCanvasTab,
	pending: Admission | undefined,
	failures: readonly FailedSend[],
	seqOf: (row: TranscriptState["records"][number]) => number | undefined,
) {
	const boundary = tab.firstChildSeq;
	const cut =
		boundary === undefined && tab.cutEntryId
			? source.records.findIndex(
					(row) =>
						row.id === tab.cutEntryId || row.sourceEntryId === tab.cutEntryId,
				)
			: -1;
	const first =
		boundary === 0
			? 0
			: cut >= 0
				? cut + 1
				: source.records.findIndex(
						(row) =>
							row.id === pending?.requestId ||
							failures.some((send) => send.requestId === row.id) ||
							(row.kind === "notice" && row.id.startsWith("local:")) ||
							(boundary !== undefined && (seqOf(row) ?? -1) >= boundary),
					);
	const records =
		first < 0
			? []
			: source.records.slice(first).filter((row) => {
					const seq = seqOf(row);
					return boundary === undefined || seq === undefined || seq >= boundary;
				});
	const atCut = first !== 0 || !source.hasMore;
	return {
		atCut,
		transcript: {
			...source,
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
	const seqOf = (row: TranscriptState["records"][number]) =>
		row.journalSeq ??
		source.journalPositions?.get(row.sourceEntryId ?? row.id)?.seq;
	// Promotion changes the reader, not the session. Only a canvas tab cuts
	// inherited history; a full chat keeps the original page and its cursors.
	const history = tab
		? childHistory(source, tab, pending, failures, seqOf)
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
	{ id: string; promise?: Promise<SideCanvasTab> }
>();

// Only the tab opened by this gesture may inherit its caret. The transient
// intent is neither persisted with canvas state nor reused by tab reopens.
const focusOrigins = new WeakMap<
	SideCanvasTab,
	{ origin: HTMLTextAreaElement; release: () => void }
>();

function queueSideFocus(tab: SideCanvasTab, origin: HTMLTextAreaElement) {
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
	// Opening a nested branch unmounts its submitting pane in this commit.
	return (
		document.activeElement === origin ||
		(tab.parentId !== rootId &&
			!origin.isConnected &&
			document.activeElement === document.body)
	);
}

export function startSideConversation(
	rootId: string,
	parentId: string,
	question = "",
	origin?: HTMLTextAreaElement | null,
): Promise<SideCanvasTab> {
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
	tab: SideCanvasTab,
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
		if (item.kind !== "side" || !moved.has(item.sessionId)) continue;
		canvas.openCanvasTab(tab.sessionId, item, { openCanvas: false });
		canvas.closeCanvasTab(rootId, item.id, options);
	}
	canvas.closeCanvasTab(rootId, tab.id, options);
	void useCanonicalSessionsStore.getState().fetchSessions();
}
