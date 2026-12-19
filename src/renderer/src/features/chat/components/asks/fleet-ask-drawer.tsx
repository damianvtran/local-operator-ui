/**
 * The FLEET asks drawer: every conversation's queue, in the canvas family's
 * second scope.
 *
 * ## Why it is a component and not a prop on the drawer's mount
 *
 * The scope is not only a label. A session-scoped drawer answers the conversation
 * it is mounted beside - its `onAnswer` is that session's, its lock is that
 * session's, and its rows were delivered on that session's own frame. The fleet
 * drawer has NONE of that: its rows come from the aggregate route, and every
 * answer has to be ADDRESSED at the conversation the row came from. That is a
 * different dependency set rather than a different string, so it is a different
 * component handing the SAME `AskDrawer` its own data and doors - which is what
 * keeps one container serving two contexts (design note §4.4) instead of a second
 * drawer being written for the second queue.
 *
 * ## How an answer finds the right conversation (the correctness heart)
 *
 * `fleetAskSessionFor(rows, askId)` reads `session_id` off the very row the panel
 * painted, by the `ask_id` the press already carries - so the surface and the
 * answer cannot disagree about which card was pressed, and the answer is posted to
 * the row's OWN session rather than to whichever conversation happens to be open.
 * Nothing here keys on display text: the label the reader sees (the sessions
 * catalogue's title for the row's `session_id`, see `fleet-ask-drawer.tsx`'s own
 * label block and `fleetAskConversationLabels`) is a rendering of the row, never
 * the identity used to answer it.
 *
 * ## The composer does not answer here, and now it does not answer anywhere
 *
 * This panel lives in the shell's right slot, over whatever route is up, and there
 * is no single session whose composer it could be, so it always answered in-panel,
 * through the cards' own controls. That used to be the exception to §5.0's routing
 * invariant ("while the answer surface is expanded the composer answers the ask"),
 * which held for the SESSION drawer beside its own composer. The operator retired the
 * invariant on 2026-10-07 (the reversal of R7): no composer answers an ask, so the
 * session drawer now behaves the way this panel always did, and a fleet question
 * still can never be answered by typing into an unrelated conversation's box.
 *
 * ## One lock, per panel
 *
 * The session lane's lock is per session and that is the wrong granularity here:
 * these rows belong to many sessions at once. What has to hold is the panel's own
 * promise - one answer in flight from THIS surface at a time - so the lock is the
 * panel's, and the per-session one-answer rule still lives where it always did,
 * on the session's own lock and on the backend's ask log.
 *
 * ## Escape, and the door that opens this pane
 *
 * The pane is opened from the panel rail's asks item (the conversation header's
 * trigger until #896 moved it), which is not
 * inside the drawer, so the drawer's own `onKeyDown` never sees a press made on the
 * trigger and the lane's other Escape claim (`chat-page.tsx`) is session-scoped and
 * stands down here. This component therefore claims Escape at the WINDOW while it is
 * mounted, the shape `canvas/index.tsx` and the run panel already take; the drawer
 * in turn accepts either door at entry, so focus lands inside the pane and Escape
 * is consumed even before the pointer moves. Both halves were missing on the first
 * cut, and their absence was not cosmetic: the press fell through to the app's
 * interrupt rung and stopped the agent's running turn (UX round 1, U1 / agent
 * review round 1, F1).
 *
 * ## A receipt, because the row vanishes
 *
 * Answering here settles a row that lives in another conversation, so the card
 * leaves the list when the answer lands and the only trace of the act would be that
 * absence. `settle` posts a toast naming the conversation the answer went to - the
 * fact this surface alone knows - rather than an in-pane line the drawer's own
 * layout (one scroller, no footer, design D1) has nowhere to put.
 */

import {
	DrawerBackToTop,
	DrawerTabs,
	DrawerUpdates,
	useSessionUnreadUpdates,
} from "@features/notifications/components/drawer-updates";
import { useNotificationDrawerTab } from "@features/notifications/drawer-tab-store";
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { t } from "@shared/i18n";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import type { AskDrawerCloseOptions } from "@shared/store/ui-preferences-store";
import { showSuccessToast } from "@shared/utils/toast-manager";
/** The four receipts this drawer raises on a settled fleet press. */
type FleetAskReceipt = "answered" | "changed" | "declined" | "dismissed";

/*
 * Each receipt is two messages rather than one sentence plus a name: the named
 * form is the sentence, so a translation may put the conversation where its own
 * grammar needs it instead of inheriting English word order.
 */
const FLEET_ASK_RECEIPT = {
	answered: {
		plain: "ui.notices.chat.ask_answered",
		named: "ui.notices.chat.ask_answered_named",
	},
	changed: {
		plain: "ui.notices.chat.ask_changed",
		named: "ui.notices.chat.ask_changed_named",
	},
	declined: {
		plain: "ui.notices.chat.ask_declined",
		named: "ui.notices.chat.ask_declined_named",
	},
	dismissed: {
		plain: "ui.notices.chat.ask_dismissed",
		named: "ui.notices.chat.ask_dismissed_named",
	},
} as const;

import {
	type MutableRefObject,
	useCallback,
	useEffect,
	useMemo,
	useRef,
} from "react";
import {
	type NavigateFunction,
	useInRouterContext,
	useNavigate,
} from "react-router-dom";
import { useStore } from "zustand";
import type { PendingAsk } from "../../../../../../shared/desktop-session-contract";
import {
	answerQueuedAsk,
	confirmQueuedAsk,
	declineQueuedAsk,
	dismissQueuedAsk,
	reviseQueuedAsk,
} from "../../ask-answer";
import {
	type AskBrowserHandoffAction,
	openAskBrowserHandoff,
} from "../../ask-browser-handoff";
import {
	askApprovalPlacement,
	fileFleetAskCommand,
	readAskAgentPlacement,
} from "../../ask-command-actions";
import { askBarMinimized } from "../../ask-open-policy";
import { askRevisionEvidence, askWithLocalSettle } from "../../ask-queue";
import type {
	AskDismissReason,
	AskDraft,
	AskPresentation,
} from "../../ask-queue";
import {
	type FleetAskDraftCache,
	discardFleetAskDraft,
	fleetAskDraftKey,
	useFleetAskDraftCache,
} from "../../fleet-ask-drafts";
import {
	FLEET_ASKS_QUERY_KEY,
	fleetAskConversationLabels,
	fleetAskRows,
	fleetAskSessionFor,
	useFleetAsks,
} from "../../fleet-asks";
import { pressLandsOnOverlay } from "../../keyboard-scopes";
import { openConversation } from "../../open-conversation";
import { type AskAct, useAskOutcomes } from "../../use-ask-outcomes";
import { AskDrawer } from "./ask-drawer";
import type { AskCommandRequest } from "./ask-panel";

/**
 * Hands the router's `navigate` to the drawer through a ref, mounted only
 * inside a router (`useInRouterContext`). The drawer itself must keep working
 * where there is none — the fleet suites render it bare — and a hook cannot be
 * called conditionally, so the one hook that needs a router lives in this child
 * and a bare render simply offers no terminal doors.
 */
const NavigateInto = ({
	target,
}: {
	target: MutableRefObject<NavigateFunction | null>;
}) => {
	target.current = useNavigate();
	return null;
};

export const FleetAskDrawer = ({
	onClose,
	ground,
	presentation,
	draftCache,
}: {
	/*
	 * THE SAME TWO-KIND SEAM AS THE DRAWER'S (#1079), forwarded untouched: the X inside
	 * the drawer asks for an empty slot and passes `dismissSlot`, while this pane's own
	 * Escape listener below asks for nothing and withdraws. See
	 * `AskDrawerCloseOptions`.
	 */
	onClose: (options?: AskDrawerCloseOptions) => void;
	/**
	 * WHICH GROUND THE SHELL'S SLOT RESOLVED (2026-11-03), forwarded to the drawer:
	 * `glass` while the pane docks, `solid` while it is the sheet drawn over a row it
	 * cannot dock in. See `AskDrawerProps.ground`.
	 */
	ground?: "glass" | "solid";
	/**
	 * WHETHER THE SLOT IS THE SHEET OR THE DOCKED PANE (agent review round 3,
	 * MINOR-1), forwarded untouched: only the sheet's commit inerts the route content
	 * it covers, so only there may a press on someone else's control be latched and
	 * followed. See `AskDrawerProps.presentation`.
	 */
	presentation?: "docked" | "overlay";
	/** The shell may replace the drawer with Canvas. Keep only ordinary drafts in memory. */
	draftCache?: FleetAskDraftCache;
}) => {
	const { rows, frontend } = useFleetAsks();
	const currentSessionId =
		useCanonicalSessionsStore((state) => state.activeSessionId) ?? null;
	const setAskDrawerOpen = useUiPreferencesStore(
		(state) => state.setAskDrawerOpen,
	);
	const setAskBarMode = useUiPreferencesStore((state) => state.setAskBarMode);
	const requestAskBarFocus = useUiPreferencesStore(
		(state) => state.requestAskBarFocus,
	);
	const drawerTab = useNotificationDrawerTab((state) => state.tab);
	const setTab = useNotificationDrawerTab((state) => state.setTab);
	const { client } = useOptionalQueryClient();
	/*
	 * THE DISMISS DOOR'S GATE (harness PR #2833, SA-D5): a backend that does not
	 * advertise `features.ask_dismiss` refuses a body carrying `dismiss` with a 422
	 * (`Answer` is `extra="forbid"`), so the card offers no control there. Fails
	 * closed while the capabilities read is in flight or errored.
	 */
	const capabilities = useDesktopCapabilities();
	const dismissEnabled = desktopFeatureEnabled(
		capabilities.data,
		"ask_dismiss",
	);
	const notificationsEnabled = desktopFeatureEnabled(
		capabilities.data,
		"notifications",
		1,
	);
	const unreadUpdates = useSessionUnreadUpdates(
		currentSessionId,
		notificationsEnabled,
	);
	const cache = useFleetAskDraftCache(draftCache);
	const drafts = useStore(cache);
	/*
	 * WHICH CONVERSATION EACH CARD IS ABOUT: the same name the sessions list gives
	 * it. The catalogue is the list's own source (`CanonicalSessionsStore`), joined
	 * here on `session_id` so the label and the row cannot disagree about a
	 * conversation's name - and resolved over the whole visible set, so two cards
	 * that would print one name are disambiguated instead of looking identical
	 * (see `fleetAskConversationLabels`).
	 */
	const sessions = useCanonicalSessionsStore((state) => state.sessions);
	const titles = useMemo(() => {
		const byId = new Map<string, string>();
		for (const session of sessions) {
			const title = session.title;
			if (typeof title === "string" && title.trim().length > 0) {
				byId.set(session.session_id, title);
			}
		}
		return byId;
	}, [sessions]);
	const labels = useMemo(
		() => fleetAskConversationLabels(rows ?? [], (id) => titles.get(id)),
		[rows, titles],
	);
	const conversationOf = useCallback(
		(row: AskPresentation) => labels.get(row.ask.ask_id) ?? null,
		[labels],
	);

	/**
	 * THE REFRESH IS NOT OPTIONAL AFTER A SETTLE. The poll is the badge's heartbeat,
	 * not this list's: ten seconds of a card still showing a question the user just
	 * answered reads as a failure. The invalidation drops the ONE document both the
	 * badge and this list read (`FLEET_ASKS_QUERY_KEY`), so the count and the rows
	 * move together rather than one of them lagging the other.
	 */
	const refresh = useCallback(() => {
		void client.invalidateQueries({ queryKey: FLEET_ASKS_QUERY_KEY });
	}, [client]);

	/*
	 * ESCAPE CLOSES THE FLEET PANE FROM ANYWHERE WHILE IT IS OPEN - the shape the
	 * canvas and the run panel already take, and one this pane was missing.
	 *
	 * WHY A WINDOW LISTENER AND NOT ONLY THE SECTION'S `onKeyDown`. The session
	 * scope is protected by `chat-page.tsx`'s listener, which is gated on the
	 * session scope (`askExpanded`) and therefore stands down for this pane; the
	 * fleet pane had only a React handler on its own `section`, and a React event
	 * only bubbles from a node INSIDE that section. The door is the rail item, so
	 * before this an Escape pressed after opening the pane from the header reached
	 * nothing in the lane - and fell to the app's interrupt rung, stopping the
	 * agent's running turn (UX round 1, U1 / agent review round 1, F1). Focus now
	 * enters the pane (the drawer's entry move accepts either door), which covers
	 * the common walk; this covers the press from ANYWHERE, including a click back
	 * onto the transcript or the header while the pane stays open.
	 *
	 * THE GUARDS ARE THE CANVAS'S, deliberately: `defaultPrevented` (a surface that
	 * already claimed the press keeps it - a React handler runs ahead of this
	 * listener and `preventDefault`s, which is why the section's handler and this
	 * one cannot both fire) and `pressLandsOnOverlay` (an open dialog, menu or
	 * listbox owns its own Escape). `preventDefault` here is the whole claim: the
	 * interrupt ladder stands down on it, so the running turn is left alone.
	 */
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.isComposing === true) return;
			if (event.defaultPrevented === true) return;
			if (pressLandsOnOverlay(event.target)) return;
			event.preventDefault();
			/*
			 * NO OPTIONS: an Escape is the withdrawal, not a request for an empty slot
			 * (#1079) - the pane's X is the door that asks for one.
			 */
			onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose]);

	/*
	 * THE RECEIPT. A fleet answer is composed while the user is looking at a panel
	 * over somebody else's conversation, and the row they pressed VANISHES when the
	 * answer lands - so without this the only trace of the act is an absence, and a
	 * reader who pressed the wrong card has nothing telling them what happened or
	 * where it went (UX round 1, U5). The toast names the conversation the answer
	 * was posted to, which is the fact the user needs and the one this surface alone
	 * knows; it is the app's own transient lane, so it costs the pane no layout (the
	 * drawer has one scroller and no footer on purpose - design D1's fix).
	 */
	const receipt = useCallback(
		(kind: FleetAskReceipt, askId: string) => {
			const name = labels.get(askId);
			showSuccessToast(
				name
					? t(FLEET_ASK_RECEIPT[kind].named, { name })
					: t(FLEET_ASK_RECEIPT[kind].plain),
			);
		},
		[labels],
	);

	/*
	 * THE OUTCOME RECORD IS THE SHARED ONE (`useAskOutcomes`), the same path the
	 * Notifications detail pane takes: in-flight, the owner/transport split, Retry on
	 * a transport failure, and the accepted act painted over the aggregate until the
	 * refresh below lands. Each accepted act still gets this pane's receipt - the
	 * toast naming the conversation - because the row leaves the pane on the refresh.
	 */
	const actDraftKeys = useRef(new WeakMap<AskAct, string>()).current;
	const { lock, outcomes, answering, run } = useAskOutcomes({
		onAccepted: (act) => {
			const key = actDraftKeys.get(act);
			if (key) discardFleetAskDraft(cache, key);
			receipt(act.kind, act.askId);
			refresh();
		},
	});
	const runFor = useCallback(
		(ask: PendingAsk, act: AskAct) => {
			// A late receipt can only clear the draft the act actually addressed.
			actDraftKeys.set(act, fleetAskDraftKey(ask));
			run(act);
		},
		[actDraftKeys, run],
	);

	const onAnswer = useCallback(
		(askId: string, answers: Record<string, string[]>) => {
			const sessionId = fleetAskSessionFor(rows ?? [], askId);
			const ask = rows?.find((row) => row.ask_id === askId);
			if (!sessionId || !ask) return;
			runFor(ask, {
				askId,
				kind: "answered",
				answers,
				decision: askRevisionEvidence(ask, answers, sessionId),
				questions: ask.questions,
				send: () =>
					answerQueuedAsk(
						{ taskId: askId, answers, sessionId, lock },
						(request) => desktopResult(request),
					),
			});
		},
		[lock, rows, runFor],
	);

	/*
	 * THE CHANGE DOOR (design §10, #1936), and the FLEET is exactly the case §10 has in
	 * mind: the ask may belong to another conversation, and a revision is accepted from
	 * ANY surface while the answer is undelivered. Addressed by ask id, to the session
	 * the ask names (`fleetAskSessionFor`), never to the conversation the user is in. A
	 * refusal lands in the row's own outcome line rather than as a toast.
	 */
	const onRevise = useCallback(
		(askId: string, answers: Record<string, string[]>) => {
			const sessionId = fleetAskSessionFor(rows ?? [], askId);
			const raw = rows?.find((row) => row.ask_id === askId);
			if (!sessionId || !raw) return;
			// Edit the SAME decision the card paints, not a still-OPEN aggregate row.
			const ask = askWithLocalSettle(raw, outcomes[askId], sessionId);
			runFor(raw, {
				askId,
				kind: "changed",
				answers,
				decision: askRevisionEvidence(ask, answers, sessionId),
				questions: ask.questions,
				send: () =>
					reviseQueuedAsk(
						{ taskId: askId, answers, sessionId, lock },
						(request) => desktopResult(request),
					),
			});
		},
		[lock, rows, runFor, outcomes],
	);

	/*
	 * THE OPERATOR-CONFIRMED DOOR (`confirmQueuedAsk`): the answer or change above,
	 * sent only after the person confirms it on main's native sheet, so it is stamped
	 * as the operator's. Main reads the ask ITSELF for the sheet; the row here only
	 * names it. Same act kinds and evidence as the plain doors, so the card's receipt
	 * is identical once it lands.
	 */
	const onConfirm = useCallback(
		(askId: string, answers: Record<string, string[]>, revise: boolean) => {
			const sessionId = fleetAskSessionFor(rows ?? [], askId);
			const raw = rows?.find((row) => row.ask_id === askId);
			if (!sessionId || !raw) return;
			const ask = revise
				? askWithLocalSettle(raw, outcomes[askId], sessionId)
				: raw;
			runFor(raw, {
				askId,
				kind: revise ? "changed" : "answered",
				answers,
				decision: askRevisionEvidence(ask, answers, sessionId),
				questions: ask.questions,
				send: () =>
					confirmQueuedAsk(
						{ taskId: askId, answers, sessionId, revise, lock },
						(request) => desktopResult(request),
					),
			});
		},
		[lock, rows, runFor, outcomes],
	);

	const onDecline = useCallback(
		(askId: string) => {
			const sessionId = fleetAskSessionFor(rows ?? [], askId);
			const ask = rows?.find((row) => row.ask_id === askId);
			if (!sessionId || !ask) return;
			runFor(ask, {
				askId,
				kind: "declined",
				send: () =>
					declineQueuedAsk({ taskId: askId, sessionId, lock }, (request) =>
						desktopResult(request),
					),
			});
		},
		[lock, rows, runFor],
	);

	const onDraftChange = useCallback(
		(key: string, next: AskDraft) => {
			// An input event from the old render must not repopulate a pruned draft.
			const current = client.getQueryData<PendingAsk[]>(FLEET_ASKS_QUERY_KEY);
			if (
				!current?.some(
					(row) => row.status === "open" && fleetAskDraftKey(row) === key,
				)
			)
				return;
			cache.setState({ [key]: next });
		},
		[cache, client],
	);

	/*
	 * THE DISMISS DOOR (harness PR #2833, SA-D5), the decline's sibling. It settles
	 * a row that belongs to another conversation, so the receipt is the toast
	 * naming that conversation — the card itself leaves the pane on the refresh.
	 */
	const onDismiss = useCallback(
		(askId: string, reason: AskDismissReason) => {
			const sessionId = fleetAskSessionFor(rows ?? [], askId);
			const ask = rows?.find((row) => row.ask_id === askId);
			if (!sessionId || !ask) return;
			runFor(ask, {
				askId,
				kind: "dismissed",
				reason,
				send: () =>
					dismissQueuedAsk(
						{ taskId: askId, reason, sessionId, lock },
						(request) => desktopResult(request),
					),
			});
		},
		[lock, rows, runFor],
	);

	/*
	 * THE SUGGESTED-COMMAND DOORS FROM THE FLEET (decision D1): the card may
	 * belong to ANOTHER conversation, so a press opens that conversation and
	 * then files the console intent for it (`fileFleetAskCommand` holds the
	 * order and why). Opening the console replaces this drawer in the right slot.
	 *
	 * Placement is per row: each card is gated on where ITS conversation's agent
	 * works (`readAskAgentPlacement`), so a peer's ask never offers Run here.
	 */
	const inRouter = useInRouterContext();
	const navigateRef = useRef<NavigateFunction | null>(null);
	const outcomesRef = useRef(outcomes);
	outcomesRef.current = outcomes;
	const askBrowserHandoff = useMemo<AskBrowserHandoffAction | undefined>(
		() =>
			inRouter
				? {
						sessionIdOf: (ask) => ask.session_id,
						open: (ask) => {
							const sessionId = ask.session_id;
							const navigate = navigateRef.current;
							if (!sessionId || !navigate) return Promise.resolve(false);
							const rowIn = (list: readonly PendingAsk[] | undefined) => {
								const row = list?.find(
									(entry) =>
										entry.session_id === sessionId &&
										entry.ask_id === ask.ask_id,
								);
								return (
									row &&
									askWithLocalSettle(
										row,
										outcomesRef.current[ask.ask_id],
										sessionId,
									)
								);
							};
							return openAskBrowserHandoff({
								sessionId,
								ask,
								readAsk: () =>
									rowIn(
										client.getQueryData<PendingAsk[]>(FLEET_ASKS_QUERY_KEY),
									),
								fleet: {
									isOpen: () => {
										const ui = useUiPreferencesStore.getState();
										return (
											ui.isAskDrawerOpen &&
											ui.askDrawerScope === "fleet" &&
											(!notificationsEnabled ||
												useNotificationDrawerTab.getState().tab !== "updates")
										);
									},
									openConversation: () => openConversation(navigate, sessionId),
									// Polling is for paint, not a click that may cross a conversation
									// boundary. Re-read the local owner's aggregate before selection.
									refreshAsk: async () =>
										rowIn(
											fleetAskRows(await desktopResult({ op: "asks.list" })),
										),
								},
							});
						},
					}
				: undefined,
		[client, inRouter, notificationsEnabled],
	);
	const onCommand = useCallback(
		(request: AskCommandRequest): boolean => {
			const sessionId = fleetAskSessionFor(rows ?? [], request.ask.ask_id);
			const raw = rows?.find((row) => row.ask_id === request.ask.ask_id);
			const navigate = navigateRef.current;
			if (!sessionId || !raw || !navigate) return false;
			// The order (wave off, open, file) is `fileFleetAskCommand`'s to keep.
			return fileFleetAskCommand({
				sessionId,
				ask: raw,
				questionId: request.questionId,
				command: request.command,
				submit: request.submit,
				navigate,
			});
		},
		[rows],
	);
	const approvalSessionIdOf = useCallback(
		(ask: { ask_id: string }) => fleetAskSessionFor(rows ?? [], ask.ask_id),
		[rows],
	);
	const commandPlacementOf = useCallback(
		(ask: { ask_id: string }) =>
			readAskAgentPlacement(approvalSessionIdOf(ask)),
		[approvalSessionIdOf],
	);

	return (
		<>
			{inRouter ? <NavigateInto target={navigateRef} /> : null}
			<AskDrawer
				frontend={frontend}
				scope="fleet"
				ground={ground}
				presentation={presentation}
				tabs={
					notificationsEnabled
						? (() => {
								const activeTab =
									drawerTab === "updates" && currentSessionId
										? "updates"
										: "all";
								return {
									strip: (
										<DrawerTabs
											tab={activeTab}
											asks={
												(rows ?? []).filter(
													(ask) =>
														ask.session_id === currentSessionId &&
														ask.status === "open",
												).length
											}
											unreadUpdates={unreadUpdates}
											sessionless={!currentSessionId}
											onTab={(tab) => {
												if (tab === "all") {
													setTab("all");
													return;
												}
												if (!currentSessionId) return;
												if (tab === "updates") {
													setTab("updates");
													return;
												}
												// Session asks now live in the above-composer `<AskBar>`.
												setTab(null);
												setAskDrawerOpen(false, "fleet", { dismissSlot: true });
												askBarMinimized.forget(currentSessionId);
												setAskBarMode(currentSessionId, "expanded");
												requestAskBarFocus({
													sessionId: currentSessionId,
													focus: true,
												});
											}}
										/>
									),
									body:
										activeTab === "updates" && currentSessionId ? (
											// The drawer follows the active chat; a pending write and its
											// Undo belong to the conversation that issued it.
											<DrawerUpdates
												key={currentSessionId}
												sessionId={currentSessionId}
											/>
										) : null,
									action:
										activeTab === "updates" ? (
											<DrawerBackToTop tab="updates" />
										) : undefined,
								};
							})()
						: undefined
				}
				onClose={(options) => {
					setTab(null);
					onClose(options);
				}}
				onAnswer={onAnswer}
				onDecline={onDecline}
				onRevise={onRevise}
				onConfirm={onConfirm}
				onDismiss={dismissEnabled ? onDismiss : undefined}
				answering={answering}
				outcomes={outcomes}
				drafts={drafts}
				draftKeyOf={fleetAskDraftKey}
				onDraftChange={onDraftChange}
				conversationOf={conversationOf}
				onCommand={inRouter ? onCommand : undefined}
				browserHandoff={askBrowserHandoff}
				commandPlacementOf={commandPlacementOf}
				approvalSessionIdOf={approvalSessionIdOf}
				approvalPlacement={askApprovalPlacement}
			/>
		</>
	);
};
