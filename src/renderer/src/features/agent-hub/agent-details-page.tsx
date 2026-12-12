import { agentActionFailureMessage } from "@features/agents/utils/publication-failure";
import { backendLoadErrorMessage } from "@shared/api/local-operator/backend-error";
import {
	BaseDialog,
	PrimaryButton,
	SecondaryButton,
} from "@shared/components/common/base-dialog";
import { Spinner } from "@shared/components/common/spinner";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Avatar,
	AvatarFallback,
	Button,
	Separator,
	Skeleton,
	Tooltip,
} from "@shared/components/ui";
import { useRadientAuth } from "@shared/hooks/use-radient-auth";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { formatCalendarDate } from "@shared/utils/date-utils";
import { formatDistanceToNowStrict } from "date-fns";
import { ArrowLeft, Bot, Download, Heart, Star, Trash2 } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { AgentTagsAndCategories } from "./components/agent-tags-and-categories";
import { CommentsSection } from "./components/comments-section";
import { OrgOriginBadge } from "./components/org-origin-badge";
import { hubDisplayName } from "./display-name";
import { useAgentDetailsQuery } from "./hooks/use-agent-details-query";
import { useAgentFavouriteMutation } from "./hooks/use-agent-favourite-mutation";
import { useAgentLikeMutation } from "./hooks/use-agent-like-mutation";
import {
	isAgentStatusKnown,
	useAgentStatusesQuery,
} from "./hooks/use-agent-statuses-query";
import { useDelistAgentMutation } from "./hooks/use-delist-agent-mutation";
import { useDownloadAgentMutation } from "./hooks/use-download-agent-mutation";
import { useMembershipsQuery } from "./hooks/use-memberships-query";

/*
 * Like and favourite carry the `danger` and `warning` hues when active.
 * Neither is a warning about anything — the palette has no "liked" role to
 * spend, and those two families are where the red and the amber a person
 * expects behind a heart and a star live. They replace the MUI-era `#e53935`
 * and `#ffb300`, which ignored the user's own palette and put the favourited
 * star at 1.62:1 on `iceberg`, under half the 3:1 floor a meaningful graphic
 * owes its ground. `agent-card` renders the same pair the same way.
 */

/**
 * The headline for each failed action, so the sentence names what did not
 * happen rather than that "something" did not.
 *
 * A function rather than the module-level map this started as: the sentence is
 * catalogue copy, and resolving it at module load would freeze the locale the
 * app happened to boot in - a language change would repaint the page around an
 * alert still speaking the old one.
 */
function failureTitle(
	action: "like" | "favourite" | "download" | "delist",
): string {
	switch (action) {
		case "like":
			return t("ui.hub.detail.failure.like");
		case "favourite":
			return t("ui.hub.detail.failure.favourite");
		case "download":
			return t("ui.hub.detail.failure.download");
		case "delist":
			return t("ui.hub.detail.failure.delist");
	}
}

const CountDisplay: React.FC<{ children: React.ReactNode }> = ({
	children,
}) => (
	<span className="inline-flex h-4 min-w-5 items-center text-meta text-ink-muted">
		{children}
	</span>
);

/**
 * Renders the detailed view for a specific public agent.
 */
export const AgentDetailsPage: React.FC = () => {
	useI18nLocale();
	const { agentId } = useParams<{ agentId: string }>();
	const navigate = useNavigate();
	const location = useLocation();
	const { isAuthenticated, user } = useRadientAuth();

	const {
		data: agent,
		isLoading,
		isFetching,
		error,
		refetch,
	} = useAgentDetailsQuery({
		agentId: agentId ?? "",
		enabled: !!agentId,
	});

	/*
	 * Whether this row lives in an organization's private workspace (§1.5), read
	 * from the RECORD rather than from the route the reader arrived by: this page is
	 * addressable directly, and a row's visibility is a property of the row.
	 *
	 * Declared here, above every consumer, because the viewer-state read below is
	 * gated on it — and deliberately NOT derived from a route param or a scope the
	 * navigation may or may not have carried.
	 */
	const isOrgRow = agent?.visibility === "org";

	/*
	 * THE DERIVED NAME, ONCE, for every sentence this page writes about the agent:
	 * the heading, the action-failure alert and the delist confirmation. A reader
	 * who reads "Content Writer" at the top and "content-writer" in the dialog
	 * under it is looking at one row spelled two ways (agent review round 1, m4 —
	 * the same rule the card's title already follows).
	 */
	const displayName = agent ? hubDisplayName(agent.name) : "";

	/*
	 * The org origin badge's name (§8.4). From the memberships this app already
	 * reads for the hub's scope selector, so this is a cache hit on every path that
	 * came through the hub, and `null` — a badge that says less — when the viewer
	 * holds no membership row for the org the document names.
	 */
	/*
	 * Read ONLY for an org row (agent review round 1, n2): the answer is consumed by
	 * `orgName` below, which is null for a public row, so a public agent's details
	 * page was spending a memberships read whose result nothing on that page
	 * rendered. The hook's own auth gate stays; this adds the row's half.
	 */
	const { memberships } = useMembershipsQuery({ enabled: isOrgRow });
	const orgName = isOrgRow
		? (memberships.find((row) => row.tenant_id === agent?.tenant_id)
				?.tenant_name ?? null)
		: null;
	/*
	 * One batched read for this one agent's viewer state, rather than the two
	 * per-agent reads it used to make. Same op as the grid's, so the two surfaces
	 * cannot disagree about what the viewer has liked; its ids are just a list of
	 * one here.
	 */
	const {
		statuses,
		isKnown: viewerStateIsKnown,
		isError: viewerStateFailed,
		isFetching: viewerStateIsFetching,
		refetch: refetchViewerState,
	} = useAgentStatusesQuery({
		/*
		 * Empty for an org row, which disables the read on the hook's own rule: the
		 * two controls this read feeds are public-only and are not rendered for an
		 * org row (§4.4), so asking would be a round trip whose answer nothing shows.
		 */
		agentIds: agentId && !isOrgRow ? [agentId] : [],
	});
	/*
	 * The same unknown state the grid renders, for the same reason: this read is
	 * the batched op and it fails as a whole, so an absent entry here is "no
	 * answer" about THIS agent, not "not liked". The entry-level check is the
	 * one that matters for a list of one, and a 200 carrying no entry for this id
	 * is a case the request count does not distinguish from a failure.
	 */
	const viewerStateKnown = isAgentStatusKnown(
		viewerStateIsKnown,
		statuses,
		agentId,
	);
	const isLiked = viewerStateKnown && statuses[agentId ?? ""]?.liked === true;
	const isFavourited =
		viewerStateKnown && statuses[agentId ?? ""]?.favourited === true;
	/*
	 * The three counts come from the document this page already fetched. Each
	 * used to be a separate request for a number that arrived with the agent.
	 */
	const likeCount = agent?.like_count ?? 0;
	const favouriteCount = agent?.favourite_count ?? 0;
	const downloadCount = agent?.download_count ?? 0;

	const likeMutation = useAgentLikeMutation();
	const favouriteMutation = useAgentFavouriteMutation();
	const downloadMutation = useDownloadAgentMutation();
	const delistMutation = useDelistAgentMutation();

	// State for the confirmation dialog
	const [isDelistDialogOpen, setIsDelistDialogOpen] = useState(false);
	/*
	 * Which action failed, so its sentence can sit where the control is. The
	 * three card actions and the delist each report into this one slot: the hub's
	 * mutations used to fail into toasts while its reads failed into the surface,
	 * and this page had both.
	 */
	const [failedAction, setFailedAction] = useState<
		"like" | "favourite" | "download" | "delist" | null
	>(null);

	// Determine if the current user is the owner
	const isOwner =
		!!user && !!agent && user.radientUser?.account?.id === agent.account_id;

	const handleLikeToggle = () => {
		if (!agentId || !isAuthenticated || likeMutation.isPending) return;
		setFailedAction(null);
		likeMutation.mutate(
			{ agentId, isCurrentlyLiked: isLiked },
			{ onError: () => setFailedAction("like") },
		);
	};

	const handleFavouriteToggle = () => {
		if (!agentId || !isAuthenticated || favouriteMutation.isPending) return;
		setFailedAction(null);
		favouriteMutation.mutate(
			{ agentId, isCurrentlyFavourited: isFavourited },
			{ onError: () => setFailedAction("favourite") },
		);
	};

	const handleDownload = () => {
		if (!agentId || !agent || downloadMutation.isPending) return;
		setFailedAction(null);
		downloadMutation.mutate(
			{ agentId: agent.id, agentName: agent.name },
			{ onError: () => setFailedAction("download") },
		);
	};

	const handleDelist = () => {
		if (!agentId || !isOwner || delistMutation.isPending) return;
		setFailedAction(null);
		delistMutation.mutate(
			{ agentId },
			{ onError: () => setFailedAction("delist") },
		);
		setIsDelistDialogOpen(false);
	};

	const failure = !failedAction
		? null
		: failedAction === "like"
			? {
					action: "like" as const,
					error: likeMutation.error,
					retry: handleLikeToggle,
				}
			: failedAction === "favourite"
				? {
						action: "favourite" as const,
						error: favouriteMutation.error,
						retry: handleFavouriteToggle,
					}
				: failedAction === "download"
					? {
							action: "download" as const,
							error: downloadMutation.error,
							retry: handleDownload,
						}
					: // Delisting is confirmed through the dialog, so the failed attempt is
						// reported and not silently repeated from here.
						{
							action: "delist" as const,
							error: delistMutation.error,
							retry: undefined,
						};

	const handleBack = () => {
		if (location.state?.fromHub) navigate(-1);
		else navigate("/agent-hub", { state: { hubView: "agents" } });
	};

	const backButton = (
		<Button
			variant="ghost"
			size="icon"
			onClick={handleBack}
			aria-label={t("ui.hub.detail.back_aria")}
		>
			<ArrowLeft className="rtl:-scale-x-100" />
		</Button>
	);
	if (isLoading) {
		return (
			<div className="flex h-full items-center justify-center">
				{backButton}
				<Spinner label={t("ui.hub.detail.loading")} />
			</div>
		);
	}

	if (error) {
		return (
			<div className="flex h-full items-center justify-center p-6">
				<Alert variant="danger" className="max-w-2xl">
					<AlertTitle>{t("ui.hub.detail.load_failed_title")}</AlertTitle>
					<AlertDescription>
						{backendLoadErrorMessage(
							t("ui.hub.detail.load_failed_body"),
							error,
						)}
					</AlertDescription>
					<div className="mt-2 flex items-center gap-2">
						{backButton}
						<Button
							variant="outline"
							size="sm"
							onClick={() => void refetch()}
							disabled={isFetching}
							aria-busy={isFetching}
						>
							{isFetching
								? t("ui.hub.detail.trying")
								: t("ui.common.actions.retry_again")}
						</Button>
					</div>
				</Alert>
			</div>
		);
	}

	if (!agent) {
		return (
			<div className="flex h-full items-center justify-center">
				{backButton}
				<p className="text-body text-ink">{t("ui.hub.detail.not_found")}</p>
			</div>
		);
	}

	return (
		<div
			data-lo-pane-edge-cues=""
			className="flex min-h-0 flex-1 flex-col overflow-y-auto px-8 py-6 sm:px-10 sm:py-8"
		>
			<div className="mb-6 flex items-center justify-between gap-4">
				<div className="flex min-w-0 items-center gap-4">
					{backButton}
					<Avatar className="size-11 shrink-0">
						<AvatarFallback>
							<Bot size={22} aria-hidden="true" />
						</AvatarFallback>
					</Avatar>
					{/* Matches the PageHeader title step used on other routes */}
					<div className="flex min-w-0 items-center gap-2">
						<h1 className="truncate text-display text-ink">{displayName}</h1>
						{/*
						 * The org origin badge (§8.4). This page is reachable by URL, so the
						 * scope the reader arrived from is not knowable here: the badge is what
						 * tells them the row is an organization's and why the public-only actions
						 * are absent rather than broken.
						 */}
						{isOrgRow && <OrgOriginBadge orgName={orgName} />}
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					{/*
					 * LIKE AND FAVOURITE ARE PUBLIC-ONLY INTERACTIONS (§4.4): the hub answers
					 * 404 to them on an org row, so on an org row this page renders neither the
					 * control nor its count. The comment thread below is hidden for the same
					 * reason — a comment on a row only one organization can see is a public
					 * interaction on a private document.
					 */}
					{!isOrgRow && (
						<>
							<Tooltip
								content={t("ui.hub.detail.sign_in_tooltip")}
								disabled={isAuthenticated}
							>
								<span>
									<Button
										variant="ghost"
										size="sm"
										onClick={handleLikeToggle}
										disabled={
											!isAuthenticated ||
											likeMutation.isPending ||
											!viewerStateKnown
										}
										aria-label={
											!viewerStateKnown
												? t("ui.hub.viewer.like_unavailable")
												: isLiked
													? t("ui.hub.viewer.unlike")
													: t("ui.hub.viewer.like")
										}
										className={cn(isLiked && "text-danger")}
									>
										<Heart fill={isLiked ? "currentColor" : "none"} />
										<CountDisplay>{likeCount}</CountDisplay>
									</Button>
								</span>
							</Tooltip>
							<Tooltip
								content={t("ui.hub.detail.sign_in_tooltip")}
								disabled={isAuthenticated}
							>
								<span>
									<Button
										variant="ghost"
										size="sm"
										onClick={handleFavouriteToggle}
										disabled={
											!isAuthenticated ||
											favouriteMutation.isPending ||
											!viewerStateKnown
										}
										aria-label={
											!viewerStateKnown
												? t("ui.hub.viewer.favourite_unavailable")
												: isFavourited
													? t("ui.hub.viewer.unfavourite")
													: t("ui.hub.viewer.favourite")
										}
										className={cn(isFavourited && "text-warning")}
									>
										<Star fill={isFavourited ? "currentColor" : "none"} />
										<CountDisplay>{favouriteCount}</CountDisplay>
									</Button>
								</span>
							</Tooltip>
						</>
					)}
					<Tooltip content={t("ui.hub.detail.download_tooltip")}>
						<span>
							<Button
								variant="ghost"
								size="icon"
								onClick={handleDownload}
								disabled={downloadMutation.isPending}
								aria-label={t("ui.hub.detail.download_aria")}
								className="ms-1"
							>
								<Download />
								<CountDisplay>
									{downloadMutation.isPending ? (
										<Skeleton className="h-3.5 w-5" />
									) : (
										downloadCount
									)}
								</CountDisplay>
							</Button>
						</span>
					</Tooltip>

					{isOwner && !isOrgRow && (
						<Tooltip content={t("ui.hub.detail.delist_tooltip")}>
							<span>
								<Button
									variant="ghost"
									size="icon"
									onClick={() => setIsDelistDialogOpen(true)}
									disabled={delistMutation.isPending}
									aria-label={t("ui.hub.detail.delist_aria")}
									className="ms-1 text-danger hover:bg-danger-wash hover:text-danger"
								>
									<Trash2 />
								</Button>
							</span>
						</Tooltip>
					)}
				</div>
			</div>

			{/*
			 * The viewer's own state failed to read, which is the one thing that can
			 * make these two controls look unfilled for a reason that is not the
			 * viewer's: they render "unavailable" rather than "not liked", and this
			 * line says why once, with the retry the hook deliberately does not run on
			 * its own. It stands down while an ACTION's failure is on screen, so the
			 * two sentences never stack.
			 */}
			{isAuthenticated && viewerStateFailed && !failedAction && !isOrgRow && (
				/*
				 * `<output>` rather than a `div` with `role="status"`: the element
				 * carries that role itself, which is why a measurement of the `role`
				 * attribute reads null on a region that is in fact announced.
				 */
				<output
					className="mb-6 flex flex-wrap items-center gap-2 text-meta text-warning"
					data-testid="agent-details-status-unknown"
				>
					<span>{t("ui.hub.detail.viewer_unknown")}</span>
					<Button
						variant="ghost"
						size="sm"
						onClick={() => void refetchViewerState()}
						disabled={viewerStateIsFetching}
						aria-busy={viewerStateIsFetching}
					>
						{viewerStateIsFetching
							? t("ui.hub.detail.trying")
							: t("ui.common.actions.retry_again")}
					</Button>
				</output>
			)}

			{failure && failedAction && (
				/*
				 * The failure sits under the controls that produced it and names which
				 * one, rather than arriving as a toast over a page the user is still
				 * reading. Same voice, same place, for every action on this surface.
				 */
				<Alert
					variant="danger"
					className="mb-6"
					data-testid="agent-details-error"
				>
					<AlertTitle>{failureTitle(failedAction)}</AlertTitle>
					<AlertDescription>
						{agentActionFailureMessage(
							failure.action,
							failure.error,
							displayName,
						)}
					</AlertDescription>
					{/* A sibling, never a child: `AlertDescription` is a `<p>`. */}
					{failure.retry && (
						<div className="mt-2">
							<Button variant="outline" size="sm" onClick={failure.retry}>
								{t("ui.common.actions.retry_again")}
							</Button>
						</div>
					)}
				</Alert>
			)}

			<AgentTagsAndCategories tags={agent.tags} categories={agent.categories} />
			<div className="mt-4 mb-6 flex flex-col gap-2 text-body-sm text-ink-muted">
				{/*
				 * The author's name, and the email only when the hub sent one. The hub is
				 * dropping `email` from public rows (coordinated with the hub server,
				 * 2026-09-29), and a bracketed placeholder after every author claimed an
				 * absence the reader never asked about. Name-only is the honest shape of
				 * "the hub does not say".
				 */}
				<p>
					{agent.account_metadata?.email
						? t("ui.hub.detail.created_by_with_email", {
								author:
									agent.account_metadata.name ??
									t("ui.hub.detail.unknown_author"),
								email: agent.account_metadata.email,
							})
						: t("ui.hub.detail.created_by", {
								author:
									agent.account_metadata?.name ??
									t("ui.hub.detail.unknown_author"),
							})}
				</p>
				<p>
					{t("ui.hub.detail.created", {
						ago: formatDistanceToNowStrict(new Date(agent.created_at)),
						date: formatCalendarDate(agent.created_at),
					})}
				</p>
				<p>
					{t("ui.hub.detail.last_modified", {
						ago: formatDistanceToNowStrict(new Date(agent.updated_at)),
						date: formatCalendarDate(agent.updated_at),
					})}
				</p>
			</div>

			<div className="mt-2 mb-8 leading-relaxed text-body text-ink">
				{agent.description || t("ui.hub.detail.no_description")}
			</div>

			<Separator className="my-6" />

			{/*
			 * The thread is a PUBLIC-ONLY interaction (§4.4): the hub answers 404 to a
			 * comment on an org row, and the listing route for a row only one
			 * organization can see is not a listing. So an org row has no thread rather
			 * than an empty one — an empty thread would claim nobody had commented on a
			 * document nobody outside the org can comment on.
			 */}
			{!isOrgRow && <CommentsSection agentId={agent.id} />}

			{/*
			 * Not `ConfirmationModal`, because the confirm button here carries a
			 * pending state the shared component has no prop for - but the same
			 * shape as it, since a user meets both and should not have to work
			 * out whether they are looking at the same kind of question.
			 * `maxWidth="xs"` and `text-body` are that component's values.
			 *
			 * No alarm treatment: no `TriangleAlert`, and the confirm is a
			 * primary rather than a danger button. The other six confirmations
			 * guard something irreversible; this one is undone by uploading
			 * again, which the copy now says. Painting it red as well would
			 * tell the user two different things about how bad it is.
			 */}
			<BaseDialog
				open={isDelistDialogOpen}
				onClose={() => setIsDelistDialogOpen(false)}
				title={t("ui.hub.detail.delist_title")}
				maxWidth="xs"
				actions={
					<>
						<SecondaryButton onClick={() => setIsDelistDialogOpen(false)}>
							{t("ui.common.actions.cancel")}
						</SecondaryButton>
						<PrimaryButton
							onClick={() => {
								if (!agentId || !isOwner || delistMutation.isPending) return;
								handleDelist();
							}}
							disabled={delistMutation.isPending}
						>
							{delistMutation.isPending ? (
								<Spinner size="sm" label={t("ui.hub.detail.delisting")} />
							) : (
								t("ui.hub.detail.delist_confirm")
							)}
						</PrimaryButton>
					</>
				}
				dialogProps={{
					"aria-describedby": "delist-dialog-description",
					/*
					 * No `onOpenAutoFocus` override. It used to steer initial focus
					 * onto the destructive button, on the belief that Radix would
					 * otherwise land on the close X - measured against this
					 * dialog's own DOM, Radix's tabbable order is [Cancel, Delist,
					 * close], so the default is Cancel. The override existed only
					 * to move Enter onto the dangerous control, which is the exact
					 * hazard removed from the other six confirmation dialogs in
					 * this release.
					 */
				}}
			>
				<div
					id="delist-dialog-description"
					className="text-body text-ink-muted"
				>
					{/* Not "cannot be undone" followed by "you can re-upload it
					    later" - a reader cannot tell from that how bad this is,
					    and telling them exactly that is the dialog's whole job. */}
					{t("ui.hub.detail.delist_body", { name: displayName })}
				</div>
			</BaseDialog>
		</div>
	);
};
