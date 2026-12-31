/**
 * Radient Cloud composer shelf / transcript-top status surface.
 *
 * Mounted above the composer (`chat-page` deviceNotice slot) for cloud drafts
 * and live cloud sessions. Owns:
 * - one `<output aria-live="polite">` state block (`bg-sunken rounded-lg px-3 py-2.5`,
 *   same visual language as `remote-run-card`) for provisioning / reclaim /
 *   hibernating / sleeping / resumed states - never `ChatDeviceHold`, never fake
 *   `%` bars;
 * - capacity-unavailable card with promptless `Try again` (`/wake`) and
 *   `Switch to Faster` (`PATCH {compute_mode:"fast"}` then `/wake`);
 * - localized refusal cards (`cloudRefusalView`) with `Add credits` / billing /
 *   retry actions - NEVER raw `refusal.message`;
 * - speed chip on live cloud sessions (`Cheaper` / `Faster` + `Start new chat with ...`
 *   on running, `Compute speed on next wake` on hibernated). The workspace chip lives
 *   ONCE in the composer's `DirectoryIndicator` (`CloudWorkspaceMenu`), not here;
 * - cost basis line (`billed` vs `estimated` using existing session_spend keys,
 *   never `held` as spent).
 */

import { navigateOrOpenSettings } from "@features/settings/settings-dialog-store";
import { cloudUpstreamSessionId, isCloudSessionRow } from "@shared/cloud-types";
import {
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "@shared/components/ui";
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
import { type FC, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
	cloudModeLabel,
	cloudModeRateLabel,
	cloudRefusalView,
	cloudSessionBannerModel,
	cloudTargetIsCloud,
	isSleepLikeStatus,
} from "./cloud-compute-model";
import type { CloudRefusalActionId } from "./cloud-compute-model";
import { CloudNextWakeHint, CloudRefusalCard } from "./cloud-refusal-card";
import {
	useCloudCapacity,
	useCloudSessionDetail,
	useCloudSessionPatch,
	useCloudSessionStop,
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
}> = ({ sessionId, draftKey, onRetryDraft }) => {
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

	const capacityQuery = useCloudCapacity(active);
	const detailQuery = useCloudSessionDetail(upstreamId, Boolean(upstreamId));
	const patchMutation = useCloudSessionPatch();
	const wakeMutation = useCloudSessionWake();
	const stopMutation = useCloudSessionStop();
	const switchMode = useCloudSwitchComputeMode();

	const detail = detailQuery.data ?? null;
	useEffect(() => {
		if (!detail) return;
		useCanonicalSessionsStore.getState().settleCloudCatalogue([detail]);
	}, [detail]);

	const status =
		detail?.status ?? storeSummary?.status ?? row?.cloud_status ?? undefined;
	const computeMode =
		detail?.computeMode ??
		storeSummary?.computeMode ??
		row?.cloud_compute_mode ??
		draft?.computeTarget?.mode ??
		useCanonicalSessionsStore.getState().preferredCloudMode;

	const summaryForBanner = useMemo(() => {
		if (!active || (!status && !detail && !storeSummary)) return null;
		return (
			detail ??
			storeSummary ?? {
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

	// Truth-gated restore tracking: `resume.resumed` only after an observed
	// non-running -> running transition whose server `restore_state` is `restored`.
	const prevStatusRef = useRef<string | null | undefined>(status);
	const cameFromSleepRef = useRef(false);
	useEffect(() => {
		const prev = prevStatusRef.current;
		if (
			prev &&
			(prev === "hibernated" ||
				prev === "reclaiming" ||
				prev === "hibernating" ||
				prev === "capacity_unavailable") &&
			status === "running"
		) {
			cameFromSleepRef.current = true;
		}
		prevStatusRef.current = status;
	}, [status]);
	const restoreVerified =
		cameFromSleepRef.current &&
		detail?.restoreState === "restored" &&
		summaryForBanner?.status === "running";

	const [nowMs, setNowMs] = useState(() => Date.now());
	useEffect(() => {
		if (status !== "provisioning") return;
		const id = setInterval(() => setNowMs(Date.now()), 1000);
		return () => clearInterval(id);
	}, [status]);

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
		capacity: capacityQuery.data ?? null,
		locale,
		restoreVerified,
		lastSnapshotAt: summaryForBanner?.verifiedSnapshotAt ?? null,
	});
	const refusalView = actionRefusal ?? storeRefusal ?? null;

	const showCapacityRate =
		banner.kind !== "none" && banner.showSwitchFaster
			? cloudModeRateLabel("fast", capacityQuery.data ?? null, locale)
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
		if (!upstreamId) return;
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

	const openNewDraftWithMode = (mode: "cheap" | "fast") => {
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
				openNewDraftWithMode(
					draft?.computeTarget?.mode ??
						useCanonicalSessionsStore.getState().preferredCloudMode,
				);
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

	const sleepLike = isSleepLikeStatus(status ?? null);
	const startingProgress =
		banner.kind === "starting" && summaryForBanner
			? cloudStartingProgressLine({
					createdAtSec: summaryForBanner.createdAt,
					expectedStartSeconds:
						summaryForBanner.expectedStartSeconds ??
						capacityQuery.data?.modes?.[computeMode]?.expectedStartSeconds ??
						null,
					nowMs,
				})
			: null;
	const costLine = costBasisLine(summaryForBanner?.cost ?? null, locale);

	return (
		<div data-cloud-session-shelf="" className="flex flex-col gap-2 px-3 pb-2">
			{banner.kind !== "none" && banner.kind !== "capacity" ? (
				<output
					aria-live="polite"
					aria-busy={banner.ariaBusy || undefined}
					data-cloud-banner={banner.kind}
					className="flex flex-col gap-1 rounded-lg bg-sunken px-3 py-2.5"
				>
					<span className="text-body-sm text-ink">{banner.text}</span>
					{banner.detail ? (
						<span className="text-meta text-ink-muted">{banner.detail}</span>
					) : null}
					{startingProgress ? (
						<span
							data-cloud-start-progress=""
							className="text-meta text-ink-muted"
						>
							{startingProgress}
						</span>
					) : null}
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
					{banner.showCancelStart && upstreamId ? (
						<div className="pt-1">
							<Button
								variant="ghost"
								size="sm"
								disabled={stopMutation.isPending}
								data-cloud-cancel-start=""
								onClick={() =>
									stopMutation.mutate(
										{ sessionId: upstreamId, mode: "interrupt" },
										{
											onError: (err) => {
												const v = cloudRefusalView(err, {
													sessionStatus: status,
													phase: "stop",
												});
												if (v.silent) return;
												setActionRefusalKind("other");
												setActionRefusal(v);
											},
										},
									)
								}
							>
								{t("ui.chat.cloud_session.starting.cancel")}
							</Button>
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
							disabled={switchMode.isPending}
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

			{upstreamId || costLine ? (
				<div className="flex flex-wrap items-center gap-2">
					{upstreamId ? (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									data-cloud-speed-chip=""
									className="h-7 rounded-sm px-2 text-meta text-ink-muted"
								>
									{cloudModeLabel(computeMode)}
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent
								align="start"
								side="top"
								className="w-64 p-1"
							>
								<DropdownMenuLabel className="text-meta text-ink-dim">
									{sleepLike
										? t("ui.chat.cloud_session.compute.next_wake")
										: t("ui.chat.cloud_session.compute.label")}
								</DropdownMenuLabel>
								{sleepLike ? (
									<DropdownMenuRadioGroup
										value={computeMode}
										onValueChange={(next) => {
											if (upstreamId && (next === "cheap" || next === "fast")) {
												patchMutation.mutate(
													{ sessionId: upstreamId, computeMode: next },
													{
														onError: (err) => {
															const v = cloudRefusalView(err, {
																sessionStatus: status,
																phase: "patch",
															});
															if (!v.silent && !v.silentRefetch)
																setActionRefusal(v);
														},
													},
												);
											}
										}}
									>
										<DropdownMenuRadioItem
											value="cheap"
											data-cloud-next-mode="cheap"
										>
											{cloudModeLabel("cheap")}
										</DropdownMenuRadioItem>
										<DropdownMenuRadioItem
											value="fast"
											data-cloud-next-mode="fast"
										>
											{cloudModeLabel("fast")}
										</DropdownMenuRadioItem>
									</DropdownMenuRadioGroup>
								) : (
									(["cheap", "fast"] as const).map((m) => (
										<DropdownMenuItem
											key={m}
											data-cloud-new-chat-speed={m}
											className="text-body-sm text-ink"
											onSelect={() => openNewDraftWithMode(m)}
										>
											{t("ui.chat.cloud_session.compute.new_chat", {
												speed: cloudModeLabel(m),
											})}
										</DropdownMenuItem>
									))
								)}
							</DropdownMenuContent>
						</DropdownMenu>
					) : null}
					{costLine ? (
						<span data-cloud-cost-basis="" className="text-meta text-ink-dim">
							{costLine}
						</span>
					) : null}
				</div>
			) : null}
		</div>
	);
};

function cloudStartingProgressLine(input: {
	createdAtSec: number;
	expectedStartSeconds: number | null;
	nowMs: number;
}): string | null {
	const startedMs = input.createdAtSec * 1000;
	const elapsed = Math.max(0, Math.floor((input.nowMs - startedMs) / 1000));
	const eta = input.expectedStartSeconds;
	if (typeof eta === "number" && eta > 0) {
		if (elapsed > 2 * eta)
			return t("ui.chat.cloud_session.starting.overdue", {
				seconds: String(elapsed),
			});
		const remaining = Math.max(1, eta - elapsed);
		return t("ui.chat.cloud_session.starting.estimate", {
			seconds: String(remaining),
		});
	}
	return null;
}

/** Cost label with `billed`/`estimated` basis (`session_spend` basis keys), never `held`. */
export function costBasisLine(
	cost: { basis: string | null; amountUsd: string | number | null } | null,
	locale: string,
): string | null {
	void locale;
	if (
		!cost ||
		cost.amountUsd === null ||
		cost.amountUsd === undefined ||
		!cost.basis
	)
		return null;
	const basisLabel =
		cost.basis === "billed"
			? t("ui.chat.session_spend.basis.billed")
			: t("ui.chat.session_spend.basis.estimated");
	const rawAmount = String(cost.amountUsd);
	const amountText = rawAmount.startsWith("$") ? rawAmount : `$${rawAmount}`;
	return [amountText, basisLabel].join(" · ");
}
