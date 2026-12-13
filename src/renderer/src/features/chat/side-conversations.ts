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
import { create } from "zustand";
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
};
export const useSideAdmissions = create<Record<string, Admission | undefined>>(
	() => ({}),
);

export async function sendSideMessage(
	sessionId: string,
	text: string,
	composer?: SideInput & {
		onEchoPainted?: () => void;
		beforeAdmission?: AdmissionSeam;
	},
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
		previous?.error &&
		previous.text === text &&
		previous.input.attachments.length === pressed.attachments.length &&
		previous.input.attachments.every(
			(path, i) => path === pressed.attachments[i],
		)
			? previous
			: undefined;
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
			if (row() === cleared && !cleared?.currentInput) {
				if (flight)
					useConversationInputStore
						.getState()
						.returnInFlight(sessionId, sessionId);
				else if (!composer)
					useConversationInputStore.getState().setComposerText(sessionId, text);
			}
			useSideAdmissions.setState({
				[sessionId]: {
					...admission,
					rendered,
					error: userFacingMessage(
						error,
						t("ui.chat.canonical.send_failure.generic"),
					),
				},
			});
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
export function sideTranscript(
	source: TranscriptState,
	tab: SideCanvasTab,
	admission?: Admission,
) {
	const pending = admission?.error ? undefined : admission;
	const seqOf = (row: TranscriptState["records"][number]) =>
		row.journalSeq ??
		source.journalPositions?.get(row.sourceEntryId ?? row.id)?.seq;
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
	let transcript: TranscriptState = {
		...source,
		hasMore: !atCut,
		records,
		index: new Map(records.map((record, index) => [record.id, index])),
	};
	const echo = pending && records.find((row) => row.id === pending.requestId);
	const owner = echo?.kind === "user" && !echo.local;
	if (pending && !echo) {
		// Hydration may replace a seeded local echo. Project it again by the
		// same id without writing into the canonical or promoted history.
		const media = pendingMessageMedia(
			pending.requestId,
			pending.input.images,
			pending.input.files,
		);
		transcript = appendPendingUser(
			transcript,
			pending.requestId,
			pending.rendered ?? pending.text,
			media.images,
			pending.submittedAt,
			media.documents,
		);
	}
	return {
		transcript,
		atCut,
		starting: Boolean(pending && !owner),
		// Until a row has an ordinal, the receipt is its proof of membership.
		confirmed: owner && seqOf(echo) !== undefined,
	};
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

export function startSideConversation(
	rootId: string,
	parentId: string,
	question = "",
): Promise<SideCanvasTab> {
	const key = JSON.stringify([rootId, parentId, question]);
	const previous = snapshots.get(key);
	if (previous?.promise) return previous.promise;
	const id = previous?.id ?? crypto.randomUUID();
	const promise = snapshot(rootId, parentId, question, id).then(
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
) {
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
	const tab = sideTab({ ...data, title: question.trim() || undefined });
	// Never pull focus or open the canvas on another conversation if the
	// parent was switched while its owner was taking the snapshot.
	const active = sideRootIsCurrent(rootId);
	useCanvasStore.getState().openCanvasTab(rootId, tab, { openCanvas: active });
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
