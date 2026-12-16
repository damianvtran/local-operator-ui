/**
 * Account-scoped pending Team Bridge Crossing requests rendered above ALL 3
 * `noOrgPanel` arms (personal/free, lapsed/ended trial, and unentitled/community)
 * so invited users without an active Team plan immediately see who invited them
 * and can activate their 30-day cardless Team trial in Radient Console.
 */
import { Badge } from "@shared/components/ui/badge";
import { Button } from "@shared/components/ui/button";
import { isolateLtr, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import { Building2, ExternalLink } from "lucide-react";
import { type FC, type ReactNode, useState } from "react";
import type { TeamBridgeCrossingRequest } from "../../../../shared/team-bridge-contract";
import {
	crossingConsoleUrl,
	crossingTrialUrl,
} from "./team-bridge-crossing-model";
import {
	useCrossingRequests,
	useDeclineCrossingRequest,
} from "./use-team-bridge-crossing";

export const TeamBridgePendingCrossingRequestsView: FC<{
	requests: readonly TeamBridgeCrossingRequest[];
	busyId?: string | null;
	error?: string | null;
	onDecline?: (requestId: string) => void;
}> = ({ requests, busyId = null, error = null, onDecline }) => {
	useI18nLocale();
	if (requests.length === 0) return null;
	return (
		<div className="px-6 pt-6">
			<section
				aria-label={t("ui.teamBridgeCrossing.pending_banner.title", {
					count: requests.length,
				})}
				data-crossing-pending-requests=""
				className="mx-auto w-full max-w-lg rounded-md border border-hairline bg-surface p-4 text-start"
			>
				<div className="flex flex-col gap-1">
					<h2 className="font-semibold text-body text-ink">
						{t("ui.teamBridgeCrossing.pending_banner.title", {
							count: requests.length,
						})}
					</h2>
					<p className="text-body-sm text-ink-muted">
						{t("ui.teamBridgeCrossing.pending_banner.body")}
					</p>
				</div>
				{error && (
					<p role="alert" className="mt-2 text-body-sm text-danger">
						{error}
					</p>
				)}
				<ul className="mt-3 flex flex-col divide-y divide-hairline">
					{requests.map((request) => {
						const orgName =
							request.source_tenant_name?.trim() || request.source_tenant_id;
						const channelDisplay = isolateLtr(
							`#${request.proposed_channel_name}`,
						);
						const rowBusy = busyId === request.id;
						return (
							<li
								key={request.id}
								data-pending-crossing-id={request.id}
								className="flex flex-col gap-2 py-3 first:pt-1 last:pb-1"
							>
								<div className="flex items-start gap-2.5">
									<span
										aria-hidden="true"
										className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-sm bg-elevated text-accent"
									>
										<Building2 size={15} />
									</span>
									<div className="flex min-w-0 flex-1 flex-col gap-0.5">
										<div className="flex flex-wrap items-center gap-2">
											<span className="truncate font-medium text-body-sm text-ink">
												{channelDisplay}
											</span>
											<Badge variant="neutral">
												{t("ui.teamBridgeCrossing.badge.external_private")}
											</Badge>
										</div>
										<p className="text-body-sm text-ink-muted">
											{request.initiator_label?.trim()
												? t("ui.teamBridgeCrossing.requests.from", {
														org: orgName,
														initiator: request.initiator_label.trim(),
													})
												: t("ui.teamBridgeCrossing.requests.from_org", {
														org: orgName,
													})}
										</p>
										{request.note?.trim() && (
											<p
												dir="auto"
												className="line-clamp-2 text-meta text-ink-muted"
											>
												{request.note.trim()}
											</p>
										)}
									</div>
								</div>
								<div className="flex flex-wrap items-center gap-2">
									<Button
										type="button"
										size="sm"
										variant="primary"
										data-crossing-no-org-trial=""
										onClick={() => openConsolePage(crossingTrialUrl())}
									>
										{t("ui.teamBridgeCrossing.console.start_trial")}
										<ExternalLink size={12} aria-hidden="true" />
									</Button>
									<Button
										type="button"
										size="sm"
										variant="secondary"
										data-crossing-no-org-review=""
										onClick={() =>
											openConsolePage(
												crossingConsoleUrl(null, {
													tab: "requests",
													crossing: request.id,
												}),
											)
										}
									>
										{t("ui.teamBridgeCrossing.pending_banner.review_console")}
										<ExternalLink size={12} aria-hidden="true" />
									</Button>
									{onDecline && (
										<Button
											type="button"
											size="sm"
											variant="ghost"
											disabled={rowBusy}
											onClick={() => onDecline(request.id)}
										>
											{t("ui.teamBridgeCrossing.requests.decline")}
										</Button>
									)}
								</div>
							</li>
						);
					})}
				</ul>
			</section>
		</div>
	);
};

export const TeamBridgePendingCrossingRequests: FC<{
	enabled?: boolean;
}> = ({ enabled = true }) => {
	const requests = useCrossingRequests(enabled, {
		direction: "incoming",
		status: "pending",
	});
	const decline = useDeclineCrossingRequest();
	const [busyId, setBusyId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const rows = requests.data?.requests ?? [];
	if (rows.length === 0) return null;

	return (
		<TeamBridgePendingCrossingRequestsView
			requests={rows}
			busyId={busyId}
			error={error}
			onDecline={(requestId) => {
				setError(null);
				setBusyId(requestId);
				void decline
					.mutateAsync(requestId)
					.catch(() => {
						setError(t("ui.teamBridgeCrossing.requests.action_error"));
					})
					.finally(() => setBusyId(null));
			}}
		/>
	);
};

/**
 * Wraps any of the 3 `noOrgPanel` arms so pending Crossing requests always
 * surface directly above the arm without clipping on smaller viewports.
 */
export const TeamBridgeNoOrgWithCrossing: FC<{
	banner?: ReactNode;
	children: ReactNode;
}> = ({ banner, children }) => {
	if (!banner) return <>{children}</>;
	return (
		<div
			data-glass-region="canvas"
			data-crossing-no-org-shell=""
			className="flex h-full min-h-0 w-full flex-col overflow-auto bg-canvas"
		>
			<div className="shrink-0">{banner}</div>
			<div className="flex min-h-0 flex-1 flex-col">{children}</div>
		</div>
	);
};
