/**
 * Only show cloud notices that need the reader’s attention. Normal startup
 * and waiting share the transcript's working line, Stop lives in the editor,
 * and compute is part of session spend. Speed is still available under the
 * device picker. An empty shelf must reserve no space above the transcript.
 */

import { navigateOrOpenSettings } from "@features/settings/settings-dialog-store";
import {
	type CloudComputeMode,
	cloudUpstreamSessionId,
	isCloudSessionRow,
} from "@shared/cloud-types";
import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	cloudRefusalKey,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	RADIENT_ACCOUNT_SETTINGS_ROUTE,
	RADIENT_BILLING_URL,
	openConsolePage,
} from "@shared/utils/radient-account-copy";
import { type FC, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
	cloudModeRateLabel,
	cloudRecoveryAction,
	cloudRefusalView,
	cloudSessionBannerModel,
	cloudTargetIsCloud,
	isSleepLikeStatus,
} from "./cloud-compute-model";
import type { CloudRefusalActionId } from "./cloud-compute-model";
import { CloudPrepareStatus } from "./cloud-prepare-dialog";
import { CloudNextWakeHint, CloudRefusalCard } from "./cloud-refusal-card";
import {
	useCloudCapacity,
	useCloudSessionDetail,
	useCloudSessionWake,
	useCloudSwitchComputeMode,
} from "./remote-compute-store";

/** Format an ISO or epoch-seconds snapshot stamp for `spot.saved` `{time}`. */
export function formatSnapshotTime(
	stamp: string | null | undefined,
	locale: string,
): string | null {
	if (!stamp) return null;
	const d = new Date(
		/^\d+(\.\d+)?$/.test(stamp) ? Number(stamp) * 1000 : stamp,
	);
	if (Number.isNaN(d.getTime())) return null;
	try {
		return new Intl.DateTimeFormat(locale, {
			dateStyle: "medium",
			timeStyle: "short",
		}).format(d);
	} catch {
		return d.toISOString();
	}
}

export const CloudSessionShelf: FC<{
	sessionId?: string;
	draftKey?: string;
	/** Re-runs a failed unborn draft's retained payload from the still-editable composer. */
	onRetryDraft?: (text: string, attachments: string[]) => void;
	onComposerFocus?: () => void;
}> = ({ sessionId, draftKey, onRetryDraft, onComposerFocus }) => {
	const navigate = useNavigate();
	const locale = useI18nLocale();

	const draft = useCanonicalSessionsStore((s) =>
		draftKey ? s.drafts[draftKey] : undefined,
	);
	const row = useCanonicalSessionsStore((s) =>
		sessionId
			? s.sessions.find((candidate) => candidate.session_id === sessionId)
			: undefined,
	);
	const storeSummary = useCanonicalSessionsStore((s) =>
		sessionId ? s.cloudSummaries[sessionId] : undefined,
	);
	const storeRefusal = useCanonicalSessionsStore((s) => {
		const direct =
			s.cloudRefusals[cloudRefusalKey(sessionId ?? null, draftKey ?? null)];
		if (direct) return direct;
		if (sessionId) {
			const bare = sessionId.startsWith("cloud:")
				? sessionId.slice(6)
				: sessionId;
			return s.cloudRefusals[cloudRefusalKey(bare, null)];
		}
		return undefined;
	});

	const isDraftCloud = cloudTargetIsCloud(draft);
	const isLiveCloud =
		isCloudSessionRow(row, sessionId) ||
		Boolean(sessionId?.startsWith("cloud:"));
	const active = isDraftCloud || isLiveCloud;
	const upstreamId = isLiveCloud
		? cloudUpstreamSessionId(row ?? sessionId ?? null)
		: null;

	const generation = useCanonicalSessionsStore((s) => s.cloudAccessGeneration);
	const detailQuery = useCloudSessionDetail(upstreamId, Boolean(upstreamId));
	const wakeMutation = useCloudSessionWake();
	const switchMode = useCloudSwitchComputeMode();

	const detail = detailQuery.data ?? null;
	useEffect(() => {
		if (
			!detail ||
			generation !== useCanonicalSessionsStore.getState().cloudAccessGeneration
		)
			return;
		useCanonicalSessionsStore.getState().settleCloudCatalogue([detail]);
	}, [detail, generation]);

	const status =
		storeSummary?.status ?? detail?.status ?? row?.cloud_status ?? undefined;
	const draftMode = !isLiveCloud ? draft?.computeTarget?.mode : undefined;
	const capacityQuery = useCloudCapacity(
		Boolean(draftMode) || (active && status === "capacity_unavailable"),
	);
	const draftRate = draftMode
		? cloudModeRateLabel(draftMode, capacityQuery.quote, locale)
		: null;
	// Recovery starts a separate draft in the rejected placement's tier, not
	// today's default. Never infer a missing live tier from another draft.
	const recoveryMode = isLiveCloud
		? (storeSummary?.computeMode ??
			detail?.computeMode ??
			row?.cloud_compute_mode)
		: draftMode;
	const computeMode = recoveryMode ?? "cheap";

	const summaryForBanner = useMemo(() => {
		if (!active || (!status && !detail && !storeSummary)) return null;
		return (
			storeSummary ??
			detail ?? {
				sessionId: upstreamId ?? "",
				canonicalId: sessionId ?? "",
				title: "",
				status: status ?? "running",
				computeMode,
				observedPool: computeMode === "cheap" ? "spot" : "on_demand",
				restoreState: (row?.cloud_restore_state as string | null) ?? null,
				reasonCode: (row?.cloud_reason_code as string | null) ?? null,
				repoLabel: row?.repo_label ?? null,
				pinned: row?.pinned === true,
				createdAt: row?.created_at ?? Math.floor(Date.now() / 1000),
				updatedAt: row?.updated_at ?? Math.floor(Date.now() / 1000),
				busy: null,
				model: null,
				expectedStartSeconds: null,
				verifiedSnapshotAt:
					(row?.cloud_verified_snapshot_at as string | null) ?? null,
				cost: null,
			}
		);
	}, [
		active,
		status,
		detail,
		storeSummary,
		upstreamId,
		sessionId,
		computeMode,
		row,
	]);

	const [actionRefusal, setActionRefusal] = useState<ReturnType<
		typeof cloudRefusalView
	> | null>(null);
	const [actionRefusalKind, setActionRefusalKind] = useState<
		"wake" | "other" | null
	>(null);
	// Retained failed send text on this pane/draft/session so `Try again` on a
	// non-wake steer/upload refusal re-sends the real message rather than firing a
	// promptless `/wake` no-op on an already-running VM (reviewer M3).
	const retryDraft = useCanonicalSessionsStore((s) => {
		if (draft?.submittedText !== undefined) return draft;
		if (!sessionId) return undefined;
		return Object.values(s.drafts).find(
			(d) => d.sessionId === sessionId && d.submittedText !== undefined,
		);
	});
	const [nextWakeHint, setNextWakeHint] = useState(false);

	const banner = cloudSessionBannerModel(summaryForBanner, {
		capacity: capacityQuery.quote,
		locale,
		lastSnapshotAt: summaryForBanner?.verifiedSnapshotAt ?? null,
	});
	const refusal = actionRefusal ?? storeRefusal ?? null;
	const refusalView =
		refusal?.slug === "session-terminal"
			? {
					...refusal,
					actions: recoveryMode ? [cloudRecoveryAction(recoveryMode)] : [],
				}
			: refusal;

	const showCapacityRate =
		banner.kind !== "none" && banner.showSwitchFaster
			? cloudModeRateLabel("fast", capacityQuery.quote, locale)
			: null;

	const clearActionErrors = () => {
		setActionRefusal(null);
		setActionRefusalKind(null);
		setNextWakeHint(false);
	};

	const doWake = () => {
		if (!upstreamId) return;
		clearActionErrors();
		wakeMutation.mutate(upstreamId, {
			onError: (err) => {
				setActionRefusalKind("wake");
				setActionRefusal(
					cloudRefusalView(err, { sessionStatus: status, phase: "wake" }),
				);
			},
		});
	};

	const doSwitchFast = () => {
		if (!upstreamId || !showCapacityRate) return;
		clearActionErrors();
		switchMode.mutate(
			{
				sessionId: upstreamId,
				targetMode: "fast",
				currentStatus: status ?? null,
				wakeNow: true,
			},
			{
				onSuccess: (outcome) => {
					if (outcome === "next-wake-hint") setNextWakeHint(true);
				},
				onError: (err) => {
					setActionRefusalKind("wake");
					setActionRefusal(
						cloudRefusalView(err, { sessionStatus: status, phase: "wake" }),
					);
				},
			},
		);
	};

	const openNewDraftWithMode = (mode: CloudComputeMode) => {
		const st = useCanonicalSessionsStore.getState();
		const key = st.stageDraft(draft?.target ?? undefined, true);
		st.setDraftComputeTarget(key, { kind: "cloud", mode });
		navigate("/chat");
	};

	const onRefusalAction = (id: CloudRefusalActionId) => {
		switch (id) {
			case "add-credits":
			case "open-billing":
				openConsolePage(RADIENT_BILLING_URL);
				break;
			case "try-again":
			case "wake": {
				const isWakeOrigin =
					(refusalView !== null &&
						refusalView === actionRefusal &&
						actionRefusalKind === "wake") ||
					refusalView?.slug === "capacity";
				if (upstreamId && (isWakeOrigin || isSleepLikeStatus(status ?? null))) {
					doWake();
				} else if (retryDraft?.submittedText !== undefined && onRetryDraft) {
					// Non-wake refusal on a live session (steer/upload/admission):
					// retry the user's retained payload with Send, never promptless /wake.
					setActionRefusal(null);
					setActionRefusalKind(null);
					onRetryDraft(
						retryDraft.submittedText,
						retryDraft.submittedAttachments ?? [],
					);
				} else if (upstreamId) {
					void detailQuery.refetch();
				} else if (draft?.submittedText && onRetryDraft) {
					// Unborn draft create refusal: re-run the retained text from the
					// still-editable composer via the page's real `send` callback.
					setActionRefusal(null);
					onRetryDraft(draft.submittedText, draft.submittedAttachments ?? []);
				}
				break;
			}
			case "switch-faster":
				doSwitchFast();
				break;
			case "new-chat":
				if (recoveryMode) openNewDraftWithMode(recoveryMode);
				break;
			case "sign-in":
				// Settings is a dialog, not a route element: route the builder's
				// /settings URL through the shared settings opener like every caller.
				navigateOrOpenSettings(navigate, RADIENT_ACCOUNT_SETTINGS_ROUTE);
				break;
		}
	};

	if (!active) return null;

	// On an unborn draft refusal, `try-again` / `wake` buttons need a live session id;
	// omit them rather than render buttons that cannot act (never grey unexplained items).
	const canRetryDraft = Boolean(
		(retryDraft?.submittedText ?? draft?.submittedText) !== undefined &&
			onRetryDraft,
	);
	const isWakeOrigin =
		(refusalView !== null &&
			refusalView === actionRefusal &&
			actionRefusalKind === "wake") ||
		refusalView?.slug === "capacity";
	const shownRefusal =
		refusalView &&
		// Never stack a second capacity card on top of the capacity banner (which
		// already shows the priced Switch to Faster + Try again) (designer M5).
		!(banner.kind === "capacity" && refusalView.slug === "capacity")
			? {
					...refusalView,
					actions: upstreamId
						? refusalView.actions.filter((a) => {
								if (a.id === "switch-faster" && computeMode === "fast")
									return false;
								if (a.id === "try-again" || a.id === "wake") {
									return (
										isWakeOrigin ||
										isSleepLikeStatus(status ?? null) ||
										canRetryDraft
									);
								}
								return true;
							})
						: refusalView.actions.filter((a) => {
								// Never render dead `Switch to Faster` (or wake/retry with no
								// target and no retained draft) on an unborn draft (C4/M4).
								if (a.id === "switch-faster") return false;
								if (a.id === "try-again" || a.id === "wake")
									return canRetryDraft;
								return true;
							}),
				}
			: null;

	if (banner.kind === "none" && !shownRefusal && !nextWakeHint && !draftMode)
		return null;
	return (
		<div data-cloud-session-shelf="" className="flex flex-col gap-2 px-3 pb-2">
			{draftMode && draft?.cloudPreparation ? (
				<CloudPrepareStatus
					paid={draft.cloudPreparation}
					returnFocus={onComposerFocus}
				/>
			) : draftMode ? (
				<output
					data-cloud-draft-rate=""
					className="flex flex-wrap items-center gap-2 text-meta text-ink-muted"
				>
					{draftRate ??
						(capacityQuery.isFetching || capacityQuery.isPending
							? t("ui.chat.cloud_session.row.checking")
							: t("ui.chat.cloud_session.row.capacity"))}
					{!draftRate && !capacityQuery.isFetching ? (
						<Button
							size="sm"
							variant="ghost"
							onClick={() => void capacityQuery.refetch()}
						>
							{t("ui.chat.cloud_session.row.retry")}
						</Button>
					) : null}
				</output>
			) : null}
			{banner.kind !== "none" && banner.kind !== "capacity" ? (
				<output
					aria-live="polite"
					aria-busy={banner.ariaBusy || undefined}
					data-cloud-banner={banner.kind}
					className="flex flex-col gap-1 rounded-lg bg-sunken px-3 py-2.5"
				>
					<span className="text-body-sm text-ink">{banner.text}</span>
					{banner.kind === "unsaved" &&
					banner.showStartFromSaved &&
					summaryForBanner?.verifiedSnapshotAt ? (
						<span className="text-meta text-ink-muted">
							{t("ui.chat.cloud_session.spot.saved", {
								time:
									formatSnapshotTime(
										summaryForBanner.verifiedSnapshotAt,
										locale,
									) ?? "",
							})}
						</span>
					) : null}
					{banner.kind === "unsaved" &&
					(banner.showStartFromSaved || banner.showRestartCompute) &&
					upstreamId ? (
						<div className="flex flex-wrap items-center gap-2 pt-1">
							{banner.showStartFromSaved ? (
								<Button
									size="sm"
									disabled={wakeMutation.isPending}
									data-cloud-start-from=""
									onClick={doWake}
								>
									{t("ui.chat.cloud_session.spot.start_from")}
								</Button>
							) : null}
							{banner.showRestartCompute ? (
								<Button
									size="sm"
									variant={banner.showStartFromSaved ? "ghost" : "primary"}
									disabled={wakeMutation.isPending}
									data-cloud-restart-compute=""
									onClick={doWake}
								>
									{t("ui.chat.cloud_session.spot.retry")}
								</Button>
							) : null}
						</div>
					) : null}
				</output>
			) : null}

			{banner.kind === "capacity" ? (
				<output
					data-cloud-banner="capacity"
					className="flex flex-col gap-2 rounded-lg bg-sunken px-3 py-2.5"
				>
					<span className="text-body-sm text-ink">{banner.text}</span>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							size="sm"
							disabled={wakeMutation.isPending}
							data-cloud-try-again=""
							onClick={doWake}
						>
							{t("ui.chat.cloud_session.remedy.try_again")}
						</Button>
						<Button
							variant="ghost"
							size="sm"
							disabled={switchMode.isPending || !showCapacityRate}
							data-cloud-switch-faster=""
							onClick={doSwitchFast}
						>
							{t("ui.chat.cloud_session.spot.switch_fast")}
						</Button>
						{showCapacityRate ? (
							<span className="text-meta text-ink-muted">
								{showCapacityRate}
							</span>
						) : null}
					</div>
				</output>
			) : null}

			{shownRefusal ? (
				<CloudRefusalCard
					view={shownRefusal}
					busy={wakeMutation.isPending || switchMode.isPending}
					onAction={onRefusalAction}
				/>
			) : null}

			{nextWakeHint ? <CloudNextWakeHint /> : null}
		</div>
	);
};
