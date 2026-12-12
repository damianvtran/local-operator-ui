import type { Agent } from "@shared/api/radient/types";
import { Button, Skeleton, Tooltip } from "@shared/components/ui";
import { useRadientAuth } from "@shared/hooks/use-radient-auth";
import { formatNumber, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Download, Heart, Star } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { commentAge } from "../comment-age";
import { hubDisplayName } from "../display-name";
import { categoryEntry } from "./agent-tags-and-categories";
import { DirectoryRow, DirectorySummary } from "./hub-directory";
import { OrgOriginBadge } from "./org-origin-badge";

type AgentCardProps = {
	agent: Agent;
	onDetails: (expanded: boolean) => void;
	restorePreview?: boolean;
	isLiked: boolean;
	isFavourited: boolean;
	/**
	 * Whether the viewer's like/favourite state is actually KNOWN for this card.
	 *
	 * The batched status read fails as a whole (and a 200 can omit an id), so
	 * "unfilled heart" would otherwise mean "the hub could not read your likes"
	 * stated as "you have not liked this" — on every card at once. False renders
	 * both controls unavailable with a sentence that says so instead of
	 * asserting a state, and the counts (which come from the record, not from
	 * that read) are unaffected.
	 *
	 * Defaults true, because the caller that has no batched read at all
	 * (onboarding renders cards with no viewer state by construction) is not in
	 * the same position as one whose read failed.
	 */
	viewerStateKnown?: boolean;
	onLikeToggle: (agentId: string) => void;
	onFavouriteToggle: (agentId: string) => void;
	/** Omit to render the card without a download action (onboarding does). */
	onDownload?: (agent: Agent) => void;
	isLikeActionLoading?: boolean;
	isFavouriteActionLoading?: boolean;
	isDownloading?: boolean;
	/**
	 * The sentence for the last action that failed on THIS card, and how to try
	 * it again. The hub used to answer a failed card action with a toast and
	 * nothing else while a failed read rendered into the surface, so the same
	 * feature spoke two error languages; the card is now where a card's failure
	 * is read, beside the control that produced it.
	 */
	actionError?: string | null;
	onRetryAction?: () => void;
	/**
	 * Whether the card's own action row renders. This prop existed and did
	 * nothing: the onboarding step that passes `false` still showed a Get button
	 * it did not want, and the hub passed `isAuthenticated` while downloads need
	 * no account. It is honoured now, and the caller's own flow is what decides.
	 */
	showActions?: boolean;
	/**
	 * The organization this row came from, when it is an org row (§8.4).
	 *
	 * Named by the origin badge. It does NOT decide that the row is org-private —
	 * `agent.visibility` does — so a caller that has no name to hand still gets the
	 * badge, saying less.
	 */
	orgName?: string | null;
};

/** Viewer state and counts come from the page; opening a preview costs no new read. */
export const AgentCard: React.FC<AgentCardProps> = ({
	agent,
	onDetails,
	restorePreview = false,
	isLiked,
	isFavourited,
	onLikeToggle,
	onFavouriteToggle,
	onDownload,
	isLikeActionLoading = false,
	isFavouriteActionLoading = false,
	isDownloading = false,
	actionError = null,
	onRetryAction,
	showActions = true,
	viewerStateKnown = true,
	orgName = null,
}) => {
	useI18nLocale();
	const [open, setOpen] = useState(restorePreview);
	const { isAuthenticated } = useRadientAuth();
	const likeTooltip = !isAuthenticated
		? t("ui.hub.viewer.like_signed_out")
		: !viewerStateKnown
			? t("ui.hub.viewer.like_unknown")
			: isLiked
				? t("ui.hub.viewer.unlike")
				: t("ui.hub.viewer.like");
	const favouriteTooltip = !isAuthenticated
		? t("ui.hub.viewer.favourite_signed_out")
		: !viewerStateKnown
			? t("ui.hub.viewer.favourite_unknown")
			: isFavourited
				? t("ui.hub.viewer.unfavourite")
				: t("ui.hub.viewer.favourite");
	/*
	 * The unknown state has its own two labels. A screen reader is told the same
	 * thing the tooltip says: not "like this agent", and not "unlike it" either,
	 * because neither is a claim this card can make.
	 */
	const likeLabel = !viewerStateKnown
		? t("ui.hub.viewer.like_unavailable")
		: isLiked
			? t("ui.hub.viewer.unlike")
			: t("ui.hub.viewer.like");
	const favouriteLabel = !viewerStateKnown
		? t("ui.hub.viewer.favourite_unavailable")
		: isFavourited
			? t("ui.hub.viewer.unfavourite")
			: t("ui.hub.viewer.favourite");

	/*
	 * Whether this row lives in an organization's private workspace (§1.5).
	 *
	 * The hub omits `visibility` for a public row, so only the literal "org"
	 * narrows the card to org behaviour — testing for "public" would be testing a
	 * value the wire never sends, and every row would read as public.
	 */
	const isOrgRow = agent.visibility === "org";
	/*
	 * The name the card PAINTS (see the helper's docstring): a hub key is a
	 * lowercase slug and carries no label field at all, so the derived form IS
	 * the display — `content-writer` reads `Content Writer`, `mathematician`
	 * reads `Mathematician`, and no row sits lowercase between Title-Case
	 * siblings.
	 */
	const displayName = hubDisplayName(agent.name);

	return (
		<div
			data-agent-id={agent.id}
			data-viewer-state={
				isOrgRow
					? "org"
					: !isAuthenticated
						? "signed-out"
						: viewerStateKnown
							? "known"
							: "unknown"
			}
		>
			<DirectoryRow
				open={open}
				onOpenChange={setOpen}
				triggerLabel={t("ui.hub.pages.agent.preview", { name: displayName })}
				summary={
					<DirectorySummary
						name={displayName}
						description={agent.description ?? ""}
						open={open}
						byline={
							agent.account_metadata?.name ?? t("ui.hub.card.unknown_author")
						}
					>
						{isOrgRow && <OrgOriginBadge orgName={orgName} />}
						{(agent.categories?.length ?? 0) > 0 && (
							<span className="text-meta text-ink-dim">
								{agent.categories
									?.map((category) => categoryEntry(category).label)
									.join(" · ")}
							</span>
						)}
					</DirectorySummary>
				}
				trailing={
					<>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => onDetails(open)}
							data-testid="agent-hub-full-details"
						>
							{t("ui.hub.pages.agent.details")}
							<span className="sr-only"> {displayName}</span>
						</Button>

						{showActions && onDownload && (
							<Button
								variant="tonal"
								size="sm"
								onClick={() => onDownload(agent)}
								disabled={isDownloading}
								aria-label={t("ui.hub.card.download_named", {
									name: displayName,
								})}
								data-tour-tag="agent-hub-download-button"
							>
								{t("ui.hub.pages.card.get")}
							</Button>
						)}
					</>
				}
			>
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-ink-dim">
					{(agent.tags?.length ?? 0) > 0 && (
						<span>{agent.tags?.join(" · ")}</span>
					)}
					<span>
						{t("ui.hub.pages.card.updated", {
							when: commentAge(new Date(agent.updated_at)),
						})}
					</span>
					<div className="flex min-w-0 flex-wrap items-center gap-0.5">
						{/*
						 * LIKE AND FAVOURITE ARE NOT RENDERED FOR AN ORG ROW (§8.4). They are
						 * PUBLIC-ONLY interactions: the hub answers 404 to a like, a favourite or a
						 * comment on an org row (§4.4), so a control here would be one that cannot
						 * work — and a counter beside it would claim a public reaction on a row
						 * whose audience is one organization. `data-viewer-state="org"` is what the
						 * rendered page can be asked, so a frame-less check can tell this state from
						 * "signed out" and from "not known".
						 */}
						{!isOrgRow && (
							<>
								<Tooltip content={likeTooltip}>
									<span>
										<Button
											variant="ghost"
											size="sm"
											onClick={
												isAuthenticated && viewerStateKnown
													? () => onLikeToggle(agent.id)
													: undefined
											}
											disabled={
												isLikeActionLoading ||
												!isAuthenticated ||
												!viewerStateKnown
											}
											aria-label={likeLabel}
											className={cn(isLiked && "text-danger")}
										>
											<Heart
												fill={isLiked ? "currentColor" : "none"}
												data-testid="agent-like-heart"
											/>
											{!!agent.like_count && (
												<span
													data-testid="agent-like-count"
													className="text-meta tabular-nums text-ink-muted"
												>
													{formatNumber(agent.like_count)}
												</span>
											)}
										</Button>
									</span>
								</Tooltip>
								<Tooltip content={favouriteTooltip}>
									<span>
										<Button
											variant="ghost"
											size="sm"
											onClick={
												isAuthenticated && viewerStateKnown
													? () => onFavouriteToggle(agent.id)
													: undefined
											}
											disabled={
												isFavouriteActionLoading ||
												!isAuthenticated ||
												!viewerStateKnown
											}
											aria-label={favouriteLabel}
											className={cn(isFavourited && "text-warning")}
										>
											<Star
												fill={isFavourited ? "currentColor" : "none"}
												data-testid="agent-favourite-star"
											/>
											{!!agent.favourite_count && (
												<span
													data-testid="agent-favourite-count"
													className="text-meta tabular-nums text-ink-muted"
												>
													{formatNumber(agent.favourite_count)}
												</span>
											)}
										</Button>
									</span>
								</Tooltip>
							</>
						)}
						{(isDownloading || !!agent.download_count) && (
							<Tooltip content={t("ui.hub.card.downloads_tooltip")}>
								<span className="ms-1 inline-flex items-center gap-1 pe-1 text-ink-dim">
									<Download aria-hidden="true" className="size-3.5" />
									<span className="text-meta tabular-nums">
										{isDownloading ? (
											<Skeleton className="h-3 w-6" />
										) : (
											formatNumber(agent.download_count ?? 0)
										)}
									</span>
								</span>
							</Tooltip>
						)}
					</div>
				</div>
			</DirectoryRow>
			{actionError && (
				/*
				 * `<output>` rather than a `div` with `role="status"`: the element
				 * carries that role itself (see `conversation-loading-indicator.tsx` and
				 * `canonical-transcript.tsx`, which say the same for the trace's own
				 * live regions), for the same reason the role is `status` rather than
				 * `alert` — the failure is already the answer to something the user
				 * just pressed, so it is read as the outcome of that action rather
				 * than interrupting with a second announcement. Sentence case, and the
				 * retry is a control rather than a phrase, so the way out is reachable
				 * by keyboard.
				 */
				<output
					data-testid="agent-card-error"
					className="flex flex-wrap items-center gap-2 px-7 text-body-sm text-danger"
				>
					<span className="min-w-0 flex-1">{actionError}</span>
					{onRetryAction && (
						<Button variant="ghost" size="sm" onClick={onRetryAction}>
							{t("ui.common.actions.retry_again")}
						</Button>
					)}
				</output>
			)}
		</div>
	);
};
