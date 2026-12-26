/**
 * Aida's control plane: the read, the control op, and the one open.
 *
 * WHY ONE MODULE, when three surfaces ask questions about her. The rail's row
 * ("should she be offered, and where does she live"), the row's own press and
 * the composer's `/aida` ("open her, and for the command, address the text that
 * follows") are one flow through one route pair (`aida.status` / `aida.control`,
 * frozen in `design.md` § 4). Split across the surfaces, the capability gate,
 * the session resolution and the failure sentence each get two spellings, and
 * the one that matters is the resolution: a second open written anywhere else is
 * a second thing that can forget the cached null is stale.
 *
 * THE CAPABILITY IS PASSED IN, NOT READ HERE. `features.aida` gates whether the
 * route may be called AT ALL (§ 3.4: "0/absent ⇒ no row, no command handling;
 * UI must not call the route below"), and a hook that resolved its own gate
 * could re-open a door a caller deliberately closed. Callers read
 * `desktopFeatureEnabled(capabilities, "aida", 1)` and pass the answer.
 *
 * The pure half — the reserved words of `/aida` and the sentences of its
 * receipts and refusals — lives in `aida-control.ts`.
 */

import { openConversation } from "@features/chat/open-conversation";
import { retryDesktopQuery } from "@shared/api/local-operator/backend-error";
import {
	DesktopControlError,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	useWebauthnEnding,
	useWebauthnRequests,
} from "@shared/browser-webauthn-queue";
import { t } from "@shared/i18n";
import { localizeAidaDefaultName } from "@shared/i18n/aida-name";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { showInfoToast } from "@shared/utils/toast-manager";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { NavigateFunction } from "react-router-dom";
import type {
	DesktopAidaControlResult,
	DesktopAidaState,
} from "../../../../shared/desktop-control-contract";
import {
	AIDA_DISABLED_CODE,
	AIDA_NO_PROVIDER_CODE,
	type AidaControlAction,
	aidaGreetHeldNotice,
	shouldAutoGreetAida,
	shouldGreetOnAidaOpen,
} from "./aida-control";

/**
 * The read's cache key. One key for one document, so every reader (the rail and
 * the dispatcher) shares the answer and a control's invalidation reaches both.
 */
export const aidaStatusKey = ["desktop", "aida"] as const;

/**
 * Session-scoped latch set the instant an explicit "Meet Aida", manual open, or
 * auto-greet triggers `greet`, so frame 1 inside Aida's empty room renders the
 * waking status immediately without waiting for `aida.status` refetch to settle.
 */
let pendingGreetSessionId: string | null = null;
const pendingGreetListeners = new Set<() => void>();

export function markAidaGreetingRequested(sessionId: string): void {
	if (pendingGreetSessionId === sessionId) return;
	pendingGreetSessionId = sessionId;
	for (const listener of pendingGreetListeners) listener();
}

export function clearAidaGreetingRequested(sessionId?: string | null): void {
	if (pendingGreetSessionId === null) return;
	if (sessionId && pendingGreetSessionId !== sessionId) return;
	pendingGreetSessionId = null;
	for (const listener of pendingGreetListeners) listener();
}

function subscribePendingGreet(listener: () => void): () => void {
	pendingGreetListeners.add(listener);
	return () => {
		pendingGreetListeners.delete(listener);
	};
}

export function useAidaGreetingRequested(
	sessionId: string | null | undefined,
): boolean {
	const current = useSyncExternalStore(
		subscribePendingGreet,
		() => pendingGreetSessionId,
		() => null,
	);
	return Boolean(sessionId && current === sessionId);
}

/**
 * The REGISTRY name of her seat: the attachment key, never a label.
 *
 * The Agents view lists her like any other role, under the name the registry
 * knows her by, and that name is what the profile routes address her with — so
 * the roster, the detail pane and the receipts all keep addressing her by it
 * while PRINTING whatever `useAidaDisplayName` answers. Measured on the
 * operator's install (core's `agent_profiles.py`): the row is the `aida` row,
 * whatever she is called.
 */
export const AIDA_SEAT_NAME = "aida";

/**
 * Her display name, for the surfaces that print it.
 *
 * WHY THIS IS A READ AND NOT A STRING. The name is the operator's
 * (`local_operator.aida.naming`), the desktop publishes it on `aida.status`
 * (`DesktopAidaState.name`), and the sidebar's seat row already renders it from
 * that field. The Agents view lists the same seat, so it reads the same field
 * rather than printing the registry key: a roster row saying `aida` beside a
 * rail row saying the configured name is one agent wearing two names.
 *
 * THE FALLBACK IS THE SHIPPED DEFAULT, not a literal this module invents: an
 * absent field (a backend older than the rename slice), a null, or the read
 * still in flight all answer "Aida", exactly as the seat row does.
 */
export function useAidaDisplayName(): string {
	const locale = useI18nLocale();
	const capabilities = useDesktopCapabilities();
	const aida = useAidaTarget(
		desktopFeatureEnabled(capabilities.data, "aida", 1),
	);
	return localizeAidaDefaultName(aida.data?.name, locale);
}

/**
 * The name to PRINT for a row: her configured name for her seat, its own for
 * every other row.
 *
 * Split as a pure function because two surfaces need the same decision (the
 * roster's rows and the open record's heading, plus the receipt a switch shows)
 * and a second inline ternary is how one of them drifts.
 */
export function displayNameFor(registryName: string, aidaName: string): string {
	return registryName === AIDA_SEAT_NAME ? aidaName : registryName;
}

/**
 * Her control state, read while the caller's capability gate is open.
 *
 * THE READ NEVER CREATES (§ 4): `session_id` is null until someone ensures her,
 * which is why the open flow below is the only writer of the id and why a null
 * here is a normal answer rather than an error. `staleTime` is short enough
 * that a pause performed in the TUI is seen on the next reader mount, and the
 * control ops invalidate the key rather than patching it (see `useAidaControl`).
 */
export function useAidaTarget(enabled: boolean) {
	return useQuery({
		queryKey: aidaStatusKey,
		queryFn: () => desktopResult<DesktopAidaState>({ op: "aida.status" }),
		enabled,
		staleTime: 30_000,
		retry: retryDesktopQuery,
	});
}

/** One control op, unwrapped from the transport. */
export async function requestAidaControl(
	action: AidaControlAction,
): Promise<DesktopAidaControlResult> {
	return desktopResult<DesktopAidaControlResult>({
		op: "aida.control",
		action,
	});
}

/**
 * The control op, with the shared cache kept honest.
 *
 * THE INVALIDATION IS NOT TIDINESS. `aida.status` is one document read by two
 * surfaces; `open` is the only writer of `session_id` and `pause`/`resume` the
 * only writers of `paused`, so a control whose answer we hold while the cached
 * read still says `null` (or the old pause state) leaves the NEXT reader — the
 * row, a second press, the dispatcher — acting on a fact the backend has
 * already replaced. Invalidating rather than patching keeps the route the one
 * source of the document.
 */
export function useAidaControl() {
	const queryClient = useQueryClient();
	return useCallback(
		async (action: AidaControlAction): Promise<DesktopAidaControlResult> => {
			const state = await requestAidaControl(action);
			void queryClient.invalidateQueries({ queryKey: aidaStatusKey });
			return state;
		},
		[queryClient],
	);
}

/**
 * Resolve her session id, ensuring on first use.
 *
 * The cached read's `session_id` is used when it exists (the common press on a
 * backend where she already lives); otherwise `open` ensures and answers with
 * the id. `open` is idempotent server-side, so a stale cached null costs one
 * POST and can never create a second conversation — the single-session rule is
 * the backend's, not this module's.
 */
export function useAidaResolver() {
	const control = useAidaControl();
	return useCallback(
		async (
			known: DesktopAidaState | undefined,
			options?: { greetIfPending?: boolean },
		): Promise<string> => {
			const name = known?.name?.trim() || "Aida";
			if (shouldGreetOnAidaOpen(known, options)) {
				try {
					const greeted = await control("greet");
					if (greeted.session_id) {
						markAidaGreetingRequested(greeted.session_id);
						const notice = aidaGreetHeldNotice(
							greeted,
							localizeAidaDefaultName(name),
						);
						if (notice) showInfoToast(notice);
						return greeted.session_id;
					}
				} catch (error) {
					/*
					 * A `no-provider` refusal while clicking Aida manually must still open
					 * her conversation (or fall back to `open`), matching TUI `/aida`
					 * before setup finishes; any other transport error propagates.
					 */
					if (
						!(
							error instanceof DesktopControlError &&
							error.code === AIDA_NO_PROVIDER_CODE
						)
					) {
						throw error;
					}
				}
			}
			const existing = known?.session_id ?? null;
			const created = existing ? null : await control("open");
			const sessionId = existing ?? created?.session_id ?? null;
			if (!sessionId) {
				/*
				 * A 200 whose `open` produced no session id. Unreachable by the
				 * contract (`open` ensures), and stated as a failure rather than
				 * navigated on: `/chat/null` would be a pane showing nothing, which
				 * is the dead end the honest error a toast renders avoids.
				 */
				throw new Error(
					t("ui.notices.aida.open_missing_session", {
						name: localizeAidaDefaultName(name),
					}),
				);
			}
			const heldState = created ?? known;
			if (heldState && options?.greetIfPending) {
				const notice = aidaGreetHeldNotice(
					heldState,
					localizeAidaDefaultName(name),
				);
				if (notice) showInfoToast(notice);
			}
			return sessionId;
		},
		[control],
	);
}

/**
 * Resolve her session and move the view onto it — the sidebar row's whole press.
 *
 * THE ORDER (resolve → open) is the same one the composer's `/aida <text>` needs
 * between its three steps, and it is stated once here: a caller that opened the
 * conversation FIRST and then sent cannot — `openSession` commits a validation
 * window the send store refuses to write through (`isSessionUnvalidated`), so a
 * message admitted behind the switch is rejected by the app's own guard for the
 * whole read window. The composer therefore resolves, ADMITS, then opens
 * (`slash-dispatch.ts`), and this hook is the resolve-then-open tail both
 * surfaces share (the composer reaches the same tail one line later, after its
 * admission).
 */
/** Single shared entrance into Aida's conversation so one write rule owns it. */
function openAidaConversation(
	navigate: NavigateFunction,
	sessionId: string,
): void {
	void openConversation(navigate, sessionId);
}

export function useAidaOpener() {
	const resolve = useAidaResolver();
	return useCallback(
		async (
			navigate: NavigateFunction,
			known: DesktopAidaState | undefined,
		): Promise<string> => {
			const sessionId = await resolve(known, { greetIfPending: true });
			openAidaConversation(navigate, sessionId);
			return sessionId;
		},
		[resolve],
	);
}

/**
 * Busy detector tailored for Aida's proactive first-run handoff.
 *
 * Unlike `useAgentMessagesBusy` (which treats ANY staged `activeDraftKey` as
 * busy so an unrelated on-ramp modal never interrupts a new-chat screen), an
 * untouched launch-seeded draft (`activeDraftKey` with empty composer text) IS
 * the empty chat landing where Aida should greet. This hook therefore returns
 * `true` only when the user actually has unsent text (in either the active
 * draft or displayed conversation), an active turn in flight, an archive
 * confirmation dialog, or an open WebAuthn passkey prompt.
 */
const NON_WHITESPACE = /\S/;

export function useAidaAutoGreetBusy(input: {
	displayedSessionId: string | null | undefined;
	archiveEnabled: boolean;
}): boolean {
	const { displayedSessionId, archiveEnabled } = input;
	const activeDraftKey = useCanonicalSessionsStore(
		(state) => state.activeDraftKey,
	);
	const canonicalBusy = useCanonicalSessionsStore((state) => {
		if (archiveEnabled && state.archiveCandidate !== null) return true;
		if (!displayedSessionId) return false;
		const row = state.sessionsById
			? state.sessionsById[displayedSessionId]
			: state.sessions?.find(
					(candidate) => candidate.session_id === displayedSessionId,
				);
		return row?.status?.code === "busy";
	});
	// Avoid per-keystroke array allocation and `.trim()` string copies.
	const composerBusy = useConversationInputStore((state) => {
		if (activeDraftKey) {
			const draftRow = state.inputByConversation[activeDraftKey];
			if (
				draftRow &&
				((draftRow.currentInput &&
					NON_WHITESPACE.test(draftRow.currentInput)) ||
					(draftRow.pendingText && NON_WHITESPACE.test(draftRow.pendingText)))
			) {
				return true;
			}
		}
		if (displayedSessionId && displayedSessionId !== activeDraftKey) {
			const sessionRow = state.inputByConversation[displayedSessionId];
			if (
				sessionRow &&
				((sessionRow.currentInput &&
					NON_WHITESPACE.test(sessionRow.currentInput)) ||
					(sessionRow.pendingText &&
						NON_WHITESPACE.test(sessionRow.pendingText)))
			) {
				return true;
			}
		}
		return false;
	});
	const webauthnRequests = useWebauthnRequests();
	const webauthnEnding = useWebauthnEnding();
	return (
		canonicalBusy ||
		composerBusy ||
		webauthnRequests.length > 0 ||
		webauthnEnding !== null
	);
}

/**
 * Proactively hand a fresh install over to Aida once a provider/subscription/
 * Radient/API key is available and setup dialogs are closed.
 *
 * Mounted once at the app shell (`app.tsx`). Delegates the pure gating decision
 * to `shouldAutoGreetAida`, survives React StrictMode double-invocations and
 * mid-flight `aida.status` refetches without dropping `openConversation`, and
 * retries after transient backend errors only when a newer status snapshot
 * arrives (never looping on the same snapshot).
 */
const AUTO_GREET_RETRY_DELAYS_MS = [5_000, 15_000] as const;

export function useAidaFirstRunAutoGreet(input: {
	aidaCapable: boolean;
	aidaState: DesktopAidaState | undefined;
	statusUpdatedAt?: number;
	onboardingSettled: boolean;
	onboardingActive: boolean;
	connectDialogOpen: boolean;
	settingsDialogOpen: boolean;
	otherModalOpen?: boolean;
	declinedInSession: boolean;
	onEmptyChatLanding: boolean;
	busy: boolean;
	navigate: NavigateFunction;
}): void {
	const control = useAidaControl();
	const queryClient = useQueryClient();
	const mountedRef = useRef(true);
	const inFlightRef = useRef(false);
	const doneRef = useRef(false);
	const failedSnapshotRef = useRef<number | null>(null);
	const retryCountRef = useRef(0);
	const retryTimerRef = useRef<number | null>(null);
	const navigateRef = useRef(input.navigate);
	navigateRef.current = input.navigate;

	// Live guard snapshot checked right before navigating after async `greet`
	// resolves, so a user who starts typing or opens Settings mid-flight is never
	// yanked into Aida's room.
	const liveGuardRef = useRef({
		onEmptyChatLanding: input.onEmptyChatLanding,
		busy: input.busy,
		onboardingActive: input.onboardingActive,
		connectDialogOpen: input.connectDialogOpen,
		settingsDialogOpen: input.settingsDialogOpen,
		otherModalOpen: input.otherModalOpen ?? false,
		declinedInSession: input.declinedInSession,
	});
	liveGuardRef.current = {
		onEmptyChatLanding: input.onEmptyChatLanding,
		busy: input.busy,
		onboardingActive: input.onboardingActive,
		connectDialogOpen: input.connectDialogOpen,
		settingsDialogOpen: input.settingsDialogOpen,
		otherModalOpen: input.otherModalOpen ?? false,
		declinedInSession: input.declinedInSession,
	};

	useEffect(() => {
		mountedRef.current = true;
		const recover = () => {
			if (doneRef.current || inFlightRef.current) return;
			if (failedSnapshotRef.current === null) return;
			failedSnapshotRef.current = null;
			retryCountRef.current = 0;
			void queryClient.invalidateQueries({ queryKey: aidaStatusKey });
		};
		window.addEventListener("focus", recover);
		window.addEventListener("online", recover);
		return () => {
			mountedRef.current = false;
			if (retryTimerRef.current !== null) {
				window.clearTimeout(retryTimerRef.current);
				retryTimerRef.current = null;
			}
			window.removeEventListener("focus", recover);
			window.removeEventListener("online", recover);
		};
	}, [queryClient]);

	const {
		aidaCapable,
		aidaState,
		statusUpdatedAt = 0,
		onboardingSettled,
		onboardingActive,
		connectDialogOpen,
		settingsDialogOpen,
		otherModalOpen = false,
		declinedInSession,
		onEmptyChatLanding,
		busy,
	} = input;

	useEffect(() => {
		const alreadyAttempted =
			inFlightRef.current ||
			doneRef.current ||
			(failedSnapshotRef.current !== null &&
				failedSnapshotRef.current === statusUpdatedAt);
		const shouldRun = shouldAutoGreetAida({
			aidaCapable,
			aidaState,
			onboardingSettled,
			onboardingActive,
			connectDialogOpen,
			settingsDialogOpen,
			otherModalOpen,
			declinedInSession,
			alreadyAttempted,
			onEmptyChatLanding,
			busy,
		});
		if (!shouldRun) return;
		inFlightRef.current = true;
		const snapshotAtLaunch = statusUpdatedAt;
		const fallbackName = aidaState?.name?.trim() || "Aida";
		void control("greet")
			.then((state) => {
				inFlightRef.current = false;
				doneRef.current = true;
				failedSnapshotRef.current = null;
				retryCountRef.current = 0;
				if (!mountedRef.current) return;
				const guard = liveGuardRef.current;
				const stillSafeToOpen =
					guard.onEmptyChatLanding &&
					!guard.busy &&
					!guard.onboardingActive &&
					!guard.connectDialogOpen &&
					!guard.settingsDialogOpen &&
					!guard.otherModalOpen &&
					!guard.declinedInSession;
				if (
					stillSafeToOpen &&
					state.session_id &&
					state.greeting_state !== "skipped"
				) {
					markAidaGreetingRequested(state.session_id);
					openAidaConversation(navigateRef.current, state.session_id);
					const notice = aidaGreetHeldNotice(
						state,
						localizeAidaDefaultName(state.name?.trim() || fallbackName),
					);
					if (notice) showInfoToast(notice);
				}
			})
			.catch((error) => {
				inFlightRef.current = false;
				if (
					error instanceof DesktopControlError &&
					error.code === AIDA_DISABLED_CODE
				) {
					doneRef.current = true;
				} else {
					/*
					 * Transient failure (e.g. wake lock busy / network blip): suppress
					 * immediate spin on the same snapshot, schedule a bounded retry
					 * with backoff, and also allow recovery on focus/reconnect.
					 */
					failedSnapshotRef.current = snapshotAtLaunch;
					const delay = AUTO_GREET_RETRY_DELAYS_MS[retryCountRef.current];
					if (delay !== undefined && mountedRef.current) {
						retryCountRef.current += 1;
						if (retryTimerRef.current !== null) {
							window.clearTimeout(retryTimerRef.current);
						}
						retryTimerRef.current = window.setTimeout(() => {
							retryTimerRef.current = null;
							if (!mountedRef.current || doneRef.current) return;
							failedSnapshotRef.current = null;
							void queryClient.invalidateQueries({ queryKey: aidaStatusKey });
						}, delay);
					}
				}
			});
	}, [
		aidaCapable,
		aidaState,
		statusUpdatedAt,
		onboardingSettled,
		onboardingActive,
		connectDialogOpen,
		settingsDialogOpen,
		otherModalOpen,
		declinedInSession,
		onEmptyChatLanding,
		busy,
		control,
		queryClient,
	]);
}
