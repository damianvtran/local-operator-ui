import {
	type BackendSettings,
	type DesktopCapabilities,
	desktopResult,
	userFacingMessage,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopKeys,
} from "@shared/api/local-operator/desktop-hooks";
import type {
	MessageInputHandle,
	MessageInputProps,
} from "@shared/components/composer";
import type { CanonicalSessionHandle } from "@shared/hooks/use-canonical-session";
import { useRadientCredentialProbe } from "@shared/hooks/use-credentials";
import { t } from "@shared/i18n";
import {
	SEND_FAILURE_COPY,
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import {
	BUSY_DEFAULT_STALE_TIME,
	busyDefaultFromSettings,
	evaluateBusySend,
} from "../../composer-send-key";
import {
	moveUnavailableReason,
	sessionMoveEnabled,
	useSessionMove,
} from "../../move-session";
import { openConversation } from "../../open-conversation";
import { modelAccessLocality } from "../../session-status/session-model";
import { sendSideMessage, sideRootIsCurrent } from "../../side-conversations";
import { encodeAttachments } from "../../utils/attachment-encode";
import {
	fileOverflowRefusal,
	imageOverflowRefusal,
	unreadableAttachmentRefusal,
} from "../../utils/attachment-read";
import {
	budgetCheckedSeam,
	messageBudgetRefusal,
} from "../../utils/message-budget";
import { useSlashDispatch } from "../slash-dispatch";
import {
	useComposerSettingsIntents,
	useSessionEffortEntities,
} from "../use-session-composer-controls";

/** Bind the shared dock to an addressable session without selecting it, taking
 * the window's presence or claiming the parent chat's global shortcuts. */
export function useSideComposer({
	rootId,
	sessionId,
	view,
	capabilities,
	running,
	setError,
}: {
	rootId: string;
	sessionId: string;
	view: CanonicalSessionHandle;
	capabilities: DesktopCapabilities | null | undefined;
	running: boolean;
	setError: (error: string | null) => void;
}) {
	const input = useRef<MessageInputHandle>(null);
	// /btw can mount us while the originating editor still holds focus. That
	// is the one hand-off MessageInput's normal auto-focus leaves untouched.
	useEffect(() => {
		if (
			document.activeElement instanceof HTMLTextAreaElement &&
			document.activeElement.closest("[data-lo-composer-measure]")
		)
			input.current?.focusInput({ preventScroll: true });
	}, []);
	const turnAlive = useRef(running);
	turnAlive.current = running;
	const navigate = useNavigate();
	const client = useQueryClient();
	const recordingProbe = useRadientCredentialProbe();
	const settings = useQuery({
		queryKey: desktopKeys.settings,
		queryFn: () => desktopResult<BackendSettings>({ op: "settings.list" }),
		enabled: desktopFeatureEnabled(capabilities, "settings"),
		staleTime: BUSY_DEFAULT_STALE_TIME,
	}).data?.settings;
	const references = desktopFeatureEnabled(capabilities, "references");
	const move = useSessionMove({ sessionId, canonical: view, capabilities });
	const canMove = sessionMoveEnabled(capabilities);
	const { picker, dispatchFromControl, note } = useSlashDispatch({
		paneIdentity: sessionId,
		sessionId,
		sideRootId: rootId,
		canonical: view,
		addMessage: (message) => view.addNote(message.message ?? ""),
		rebind: (id) => {
			if (sideRootIsCurrent(rootId)) void openConversation(navigate, id);
		},
		focusComposer: () => input.current?.focusInput(),
		focusCwdChip: () => input.current?.openWorkingDirectoryMenu(),
		moveSession: move.moveTo,
		clearAsideRefusal: () => setError(null),
	});
	const effort = useSessionEffortEntities(sessionId, view);
	const { intentModel, settingsIntentsBand } = useComposerSettingsIntents(
		sessionId,
		view,
		capabilities,
	);
	const servingLocality = useCanonicalSessionsStore((state) =>
		modelAccessLocality(state.sessions, sessionId),
	);
	const props = {
		conversationId: sessionId,
		speechRegistrationId: `side:${sessionId}`,
		focusScope: sessionId,
		recordingProbe,
		onCredentialsStored: () =>
			client.invalidateQueries({
				queryKey: desktopKeys.credentials(sessionId),
			}),
		busyDefaultMode: busyDefaultFromSettings(settings),
		mentionsEnabled: references && !running,
		mentionsUnsupported:
			Boolean(capabilities?.desktop_available) && !references,
		cwd: move.cwd,
		cwdWritePath: canMove ? { kind: "move", commit: move.moveTo } : undefined,
		cwdPending: canMove && move.busy,
		cwdPendingAccepted: canMove && move.accepted,
		cwdReadOnlyReason: canMove ? undefined : moveUnavailableReason(),
		sessionStatus: {
			frontend: view.frontend ?? view.heldFrontend ?? view.cachedFrontend,
			held: !view.frontend && !!view.heldFrontend,
			cached: !view.frontend && !view.heldFrontend && !!view.cachedFrontend,
			contextHeld: view.contextCarried,
			servingLocality,
			effortEntities: effort.data?.entities,
			pendingModel: intentModel ?? view.pendingModel,
			settingsIntents: settingsIntentsBand,
			onCommand: (invocation, anchor) =>
				void dispatchFromControl(invocation, anchor),
			costChannels: desktopFeatureEnabled(capabilities, "cost_channels"),
		},
		onSlashCommand: dispatchFromControl,
		onSlashNote: note,
	} satisfies Partial<MessageInputProps>;

	// A queued send can be selected by a chord or by delivery.busy_default.
	// Neither an unsupported mode nor an unreadable chip may degrade to prose.
	const send: MessageInputProps["onSendMessage"] = async (
		content,
		attachments,
		onEchoPainted,
		_typed,
		beforeAdmission,
		inputMode,
		_options,
		delivery,
	) => {
		try {
			const { sessions, placementFacts } = useCanonicalSessionsStore.getState();
			const { images, files, failures, overflow, fileOverflow } =
				await encodeAttachments(attachments, content, {
					remoteOwned: remoteOwnedId(sessions, placementFacts, sessionId),
					imageRefs: desktopFeatureEnabled(capabilities, "image_refs"),
				});
			const refusal =
				unreadableAttachmentRefusal(failures) ??
				imageOverflowRefusal(overflow) ??
				fileOverflowRefusal(fileOverflow) ??
				messageBudgetRefusal(content, images);
			if (refusal) {
				setError(refusal);
				return false;
			}
			// A file upload can outlast a turn. Resolve the chord and the wire
			// mode against the same live reading, not the pre-upload render.
			const busy = turnAlive.current;
			const resolved = evaluateBusySend({
				chordDelivery: delivery ?? null,
				settings,
				busy,
				busyDeliverySupported: desktopFeatureEnabled(
					capabilities,
					"busy_delivery",
				),
			});
			if (resolved.refused) {
				setError(SEND_FAILURE_COPY.deliveryUnsupported);
				return false;
			}
			return await sendSideMessage(sessionId, content.trim(), {
				attachments,
				images,
				files,
				mode: busy ? "steer" : "prompt",
				inputMode: desktopFeatureEnabled(capabilities, "input_mode")
					? inputMode
					: undefined,
				delivery: resolved.delivery,
				busyMode: resolved.waitMode ?? undefined,
				onEchoPainted,
				beforeAdmission: budgetCheckedSeam(beforeAdmission, images),
			});
		} catch (error) {
			setError(
				userFacingMessage(error, t("ui.chat.canonical.send_failure.generic")),
			);
			return false;
		}
	};
	return { input, props, picker, send };
}
