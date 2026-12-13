import {
	type DesktopCapabilities,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import { desktopFeatureEnabled } from "@shared/api/local-operator/desktop-hooks";
import type { CanonicalSessionHandle } from "@shared/hooks/use-canonical-session";
import { useHomeDirectory } from "@shared/hooks/use-home-directory";
import {
	dismissSettingsIntent,
	intentPendingModel,
	retrySettingsIntent,
	useModelDescriber,
	usePickerCataloguePrefetch,
	useSessionSettingsIntents,
} from "@shared/hooks/use-settings-intents";
import { t } from "@shared/i18n";
import {
	type MirroredIntent,
	noteSupersededOnce,
} from "@shared/store/settings-intents";
import { formatDirectory } from "@shared/utils/path-utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
	effortDisplay,
	effortQueryModel,
} from "../session-status/session-model";

// Read by every addressable session, including a side tab. Neither the picker
// cache nor a pending setting may follow the globally selected conversation.
export function useSessionEffortEntities(
	sessionId: string | undefined,
	canonical: CanonicalSessionHandle,
) {
	/*
	 * The effort rungs the owner will accept, shared with `EffortPicker`.
	 *
	 * Same `queryKey` and same `queryFn` shape as the picker's own `useEntities`
	 * call, so this is one cache entry rather than a second source of truth -
	 * which is the entire point, since the two disagreeing is what the strip's
	 * chip advertised and the picker then denied. Disabled without a session for
	 * the same reason the strip itself is withheld then.
	 */
	const effortEntities = useQuery({
		queryKey: ["desktop", "entities", sessionId, "effort", ""],
		queryFn: ({ signal }) =>
			desktopResult<{ entities: { value: string }[]; current: unknown }>(
				{
					op: "commands.entities",
					sessionId: sessionId as string,
					command: "effort",
				},
				{ signal },
			),
		enabled: Boolean(sessionId),
		staleTime: 15_000,
	});
	/*
	 * Refetch the rung list the moment the owner's spec becomes KNOWN.
	 *
	 * The 15s `staleTime` is right for a list that rarely changes, but it is
	 * measured from the last fetch rather than from the last time the answer
	 * could have changed - and resolving the spec is exactly when it changes.
	 * Without this, the very act that gives the model its ladder leaves the
	 * picker serving the pre-resolution answer for up to 15s, so the chip reads
	 * `high` while the dialog it opens says the model has no adjustable effort
	 * (UX round 3, U13).
	 *
	 * Keyed on the resolved SELECTOR rather than on the spec object: the
	 * projection repaints on every token, and an object identity would refetch
	 * on each one. `specUnresolved` going false is the edge that matters, and it
	 * happens once per model.
	 */
	const queryClient = useQueryClient();
	/*
	 * THE SPEC IS READ THROUGH THE HOLD - `frontend ?? heldFrontend` - the same
	 * fallback the readings strip and the destination pickers already paint from
	 * (task-17, F3). Reading only `frontend` made every GAP look like the
	 * unresolved -> resolved edge this effect exists for: a gap drops `frontend`
	 * to null (the authoritative snapshot is gone until its replacement lands),
	 * so the model read as `null` for the whole gap and the next snapshot
	 * restored it - a null -> model transition once per reconnect, each one
	 * invalidating the effort query and spending a `commands.entities` round
	 * trip to prove nothing had changed (measured: one refetch per gap->snapshot
	 * cycle). The hold is dropped by every terminal state and by a real session
	 * change, so the fallback cannot keep a stale model alive past the point
	 * where the pane stops describing a stream.
	 */
	const resolvedModel = effortQueryModel(
		canonical.frontend,
		canonical.heldFrontend,
	);
	/*
	 * Only an actual unresolved -> resolved TRANSITION invalidates.
	 *
	 * Gating on `resolvedModel` being truthy fired on mount too, so every warm
	 * session open - where the model is already resolved at first paint - spent
	 * a redundant `commands.entities` round trip on a query fetched
	 * milliseconds earlier and well inside its own staleTime
	 * (`invalidateQueries` refetches an active query regardless of freshness).
	 * The previous comment claimed this gated on an edge; it did not, and a
	 * mount with the value already settled is not one (round 4, R2).
	 */
	// `undefined` means "not observed yet". Distinct from `null` (observed, and
	// unresolved): the FIRST observation seeds the ref without invalidating,
	// because a query fetched on this same mount is already the answer. Keyed
	// per session so switching sessions re-arms rather than inheriting.
	const wasResolved = useRef<
		{ session: string | null; model: string | null } | undefined
	>(undefined);
	useEffect(() => {
		const previous = wasResolved.current;
		wasResolved.current = { session: sessionId ?? null, model: resolvedModel };
		if (!sessionId || !resolvedModel) return;
		const sameSession = previous?.session === sessionId;
		// Seed-only on first sight of this session, and no-op when the model has
		// not actually changed under us.
		if (!sameSession || previous?.model === resolvedModel) return;
		void queryClient.invalidateQueries({
			queryKey: ["desktop", "entities", sessionId, "effort", ""],
		});
	}, [sessionId, resolvedModel, queryClient]);
	return effortEntities;
}

export function useComposerSettingsIntents(
	sessionId: string | undefined,
	canonical: CanonicalSessionHandle,
	capabilities: DesktopCapabilities | null | undefined,
) {
	/*
	 * DURABLE SETTINGS INTENTS (`features.settings_intents`). The server applies a
	 * model/effort/cwd pick in the background; this pane mirrors the slots and
	 * paints the TARGET at once - the model through the same `pendingModel` slot
	 * the handle's paint uses, so the band draws both alike. The handle's own
	 * paint (and its 15 s backstop) is never armed under the capability, because
	 * the pickers no longer call `paintPendingModel` there; the intent is the
	 * one source. Without the capability every value below is null and the
	 * readings are today's.
	 */
	const settingsIntentsOn = desktopFeatureEnabled(
		capabilities,
		"settings_intents",
	);
	const intentSlots = useSessionSettingsIntents(
		settingsIntentsOn ? sessionId : null,
	);
	const describeIntentModel = useModelDescriber(settingsIntentsOn);
	/*
	 * The cwd chip names the directory the way the directory indicator beside
	 * it does (`~/...`), through the same shared rule (UX U3): the server's
	 * absolute path made the chip disagree with the chip next to it and pushed
	 * the sentence into truncation.
	 */
	const homeDirectory = useHomeDirectory();
	const describeIntentDir = useCallback(
		(dir: string) => formatDirectory(dir, homeDirectory),
		[homeDirectory],
	);
	usePickerCataloguePrefetch(sessionId);
	const intentModel = useMemo(
		() =>
			settingsIntentsOn
				? intentPendingModel(intentSlots, describeIntentModel)
				: null,
		[settingsIntentsOn, intentSlots, describeIntentModel],
	);
	const settingsIntentsBand = useMemo(
		() =>
			settingsIntentsOn && sessionId
				? {
						slots: intentSlots,
						describeModel: describeIntentModel,
						describeDir: describeIntentDir,
						onRetry: (intent: MirroredIntent) =>
							void retrySettingsIntent(sessionId, intent),
						onDismiss: (intent: MirroredIntent) =>
							void dismissSettingsIntent(sessionId, intent),
					}
				: undefined,
		[
			settingsIntentsOn,
			sessionId,
			intentSlots,
			describeIntentModel,
			describeIntentDir,
		],
	);
	/*
	 * A SUPERSEDED pick - the TUI or the phone changed the setting first - is
	 * published once and then pruned, so it is told here as a transcript note
	 * rather than a chip that would vanish on its own. Noted once per request,
	 * across pane remounts (`noteSupersededOnce` keeps a module-level set).
	 */
	useEffect(() => {
		for (const intent of Object.values(intentSlots)) {
			if (intent?.state !== "superseded") continue;
			if (!noteSupersededOnce(intent.request_id)) continue;
			const inForce =
				canonical.frontend?.effective_model ??
				canonical.frontend?.selected_model;
			if (intent.kind === "model" && inForce) {
				canonical.addNote(
					t("ui.chat.settings_intents.superseded_model", {
						model: describeIntentModel(
							`${inForce.provider}/${inForce.model_id}`,
						),
					}),
				);
			} else if (
				intent.kind === "effort" &&
				typeof inForce?.reasoning_effort === "string"
			) {
				canonical.addNote(
					t("ui.chat.settings_intents.superseded_effort", {
						level: effortDisplay(inForce.reasoning_effort),
					}),
				);
			} else {
				canonical.addNote(t("ui.chat.settings_intents.superseded_other"));
			}
		}
	}, [intentSlots, canonical.addNote, canonical.frontend, describeIntentModel]);
	return { intentModel, settingsIntentsBand };
}
