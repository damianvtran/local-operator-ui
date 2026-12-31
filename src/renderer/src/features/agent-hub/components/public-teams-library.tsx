import {
	PUBLICATION_ACTION_LABEL,
	type PublicationAction,
	publicationTreatment,
} from "@features/agents/utils/publication-failure";
import { backendErrorKind } from "@shared/api/local-operator/backend-error";
import { isPublicationError } from "@shared/api/local-operator/publication-errors";
import type { HubTeamRow } from "@shared/api/radient/types";
import { RadientAuthButtons } from "@shared/components/auth/radient-auth-buttons";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Skeleton,
} from "@shared/components/ui";
import { TEXT_SURFACE_PROPS } from "@shared/components/ui/text-surface";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { type FC, useEffect, useMemo, useRef, useState } from "react";
import { hubDisplayName } from "../display-name";
import {
	PUBLIC_TEAMS_PER_PAGE,
	usePublicTeamQuery,
	usePublicTeamsQuery,
} from "../hooks/use-public-teams-query";
import { useTeamPullMutation } from "../hooks/use-team-pull-mutation";
import { publicHubFailureMessage } from "../public-hub-failure";
import { ArchivedBadge } from "./archived-badge";
import { ArchivedFilter, type ArchivedFilterValue } from "./archived-filter";
import { DirectorySearch, featuredGrid, galleryGrid } from "./hub-directory";
import { HubItemLifecycleControls } from "./hub-item-lifecycle-controls";
import { HubPager } from "./hub-pager";
import { matchingTeams, publicTeamGroups } from "./team-directory";
import { TeamGalleryItem } from "./team-gallery-item";

/**
 * The treatment actions a PULL can honour, and nothing else.
 *
 * The same restriction the org roster applies, for the same reason: the table is
 * authored for the publish dialog, where `refresh-hub` re-reads and `retry`
 * resubmits a publication. Here `refresh-hub` re-reads this catalogue and
 * `retry` re-pulls the same document, which is what their labels mean; a
 * publish-only remedy is not rendered and the sentence still names the step.
 */
const PULL_ACTIONS: readonly PublicationAction[] = [
	"refresh-hub",
	"retry",
	"sign-in",
];

/**
 * The PUBLIC team catalogue — the hub's Teams view outside an organization.
 *
 * ## Why this exists
 *
 * The hub serves a public team listing (design §11 O-7 recorded the opposite,
 * and the surface said so: "the public hub lists agents only"). It is back: the
 * listing is anonymous, the document is the same one the org workspace serves,
 * and a public team pulls through the same local route the org roster's pull
 * uses. The copy below states that rather than the old organization-only frame.
 *
 * ## Every fact is the row's own
 *
 * Name, description, manager and roster come from the LIST row; the author from
 * its `account_metadata`. The BRIEF is the one field the list form omits, so it
 * is the one thing this surface fetches — on open, one `getPublicTeam` for the
 * row the reader asked about, which is why the pull decision and the brief read
 * are separate acts.
 *
 * ## Search is client-side, and the copy says so
 *
 * The public listing ignores `name`, `description`, `search` and `sort`
 * server-side (measured against the live hub, 2026-10-05: all four return the
 * same page), so the box filters the rows this app has already fetched — the
 * whole catalogue while it fits one page, and the fetched page once it does not.
 * The count line names the bound rather than implying a catalogue-wide search.
 */

export const PublicTeamsLibrary: FC<{
	/** Whether this machine holds a Radient credential (pulling needs one). */
	signedIn: boolean;
	onOpenSettings: () => void;
	archivedFilter?: ArchivedFilterValue;
	onArchivedFilterChange?: (value: ArchivedFilterValue) => void;
	userId?: string;
}> = ({
	signedIn,
	onOpenSettings,
	archivedFilter = "active",
	onArchivedFilterChange = () => {},
	userId,
}) => {
	const locale = useI18nLocale();
	const archivedActive = archivedFilter === "archived";
	const archivedSignedOut = archivedActive && !signedIn;
	const [page, setPage] = useState(1);
	const [searchText, setSearchText] = useState("");

	const { teams, isLoading, isFetching, isError, error, refetch, pagination } =
		usePublicTeamsQuery({
			page,
			perPage: PUBLIC_TEAMS_PER_PAGE,
			archived: archivedActive,
			// Archived lists are the caller's own rows and need the credential.
			enabled: archivedActive ? signedIn : true,
		});

	const pull = useTeamPullMutation();
	const [failedTeamId, setFailedTeamId] = useState<string | null>(null);
	const [pullingTeamId, setPullingTeamId] = useState<string | null>(null);
	/**
	 * The published row whose Pull must take focus back once its request settles
	 * (UX round 1, U4, on the roster this mirrors). Every Pull disables while one
	 * is in flight, so the pressed button loses focus to `<body>` and stays there
	 * after the toast; the effect below restores it AFTER the re-render that
	 * re-enables the button, because `focus()` on a disabled element is a no-op.
	 */
	const pullButtons = useRef(new Map<string, HTMLButtonElement>());
	const refocusTeamId = useRef<string | null>(null);
	useEffect(() => {
		if (pull.isPending || refocusTeamId.current === null) return;
		pullButtons.current.get(refocusTeamId.current)?.focus();
		refocusTeamId.current = null;
	}, [pull.isPending]);

	const query = searchText.trim();
	const groups = publicTeamGroups(matchingTeams(teams, query));
	const visibleCount = groups[0].rows.length + groups[1].rows.length;

	const handlePull = (team: HubTeamRow) => {
		if (pull.isPending) return;
		setFailedTeamId(null);
		setPullingTeamId(team.id);
		refocusTeamId.current = team.id;
		pull.mutate(
			// No `tenantId`: this document's owner is not the caller's business
			// here, and the route verifies a declared tenant rather than trusting
			// it — declaring one from a public row would be an invented claim.
			{ teamId: team.id, name: team.name },
			{
				onSettled: () => setPullingTeamId(null),
				onError: () => setFailedTeamId(team.id),
			},
		);
	};

	/*
	 * A coded pull refusal renders through the table the publish dialog shares,
	 * exactly as the org roster's does: `team_not_found` names a re-read, a
	 * credential refusal names the sign-in, and the body's verb comes from the
	 * `pull` surface rather than the publish dialog's.
	 */
	// A subscription repaints the library, but useMemo compares dependencies;
	// the treatment table's already-resolved refusal must invalidate as well.
	// biome-ignore lint/correctness/useExhaustiveDependencies: locale invalidates translations inside the treatment table.
	const pullTreatment = useMemo(() => {
		if (!isPublicationError(pull.error)) return null;
		const failed = teams.find((team) => team.id === failedTeamId);
		return publicationTreatment(
			{
				code: pull.error.code,
				message: pull.error.message,
				details: pull.error.details,
			},
			{
				name: failed?.name ?? t("ui.hub.teams.unnamed_team"),
				hubAgentId: null,
				surface: "pull",
			},
		);
	}, [pull.error, failedTeamId, teams, locale]);

	// A prose 401 is the local device's credential check, not a hub refusal.
	// Give it a real Settings action here even if the banner is no longer shown.
	const needsSignIn =
		!pullTreatment && backendErrorKind(pull.error) === "unauthorized";
	const pullFailureBody =
		pullTreatment?.body ??
		(needsSignIn
			? t("ui.hub.pages.teams.add_sign_in")
			: t("ui.hub.pages.teams.add_failed"));

	const [reauthenticating, setReauthenticating] = useState(false);
	const runTreatmentAction = (action: PublicationAction, team: HubTeamRow) => {
		switch (action) {
			case "refresh-hub":
				void refetch();
				break;
			case "retry":
				handlePull(team);
				break;
			case "sign-in":
				setReauthenticating(true);
				break;
			default:
				break;
		}
	};

	const coldLoading = isLoading && teams.length === 0;
	const totalRecords = pagination?.totalRecords ?? teams.length;

	/*
	 * The search box, and the one focus hand-off this surface owes it: clearing the
	 * box returns the caret to it. The platform's own clear control takes focus with
	 * it when it is pressed, so a reader who clears a query and keeps typing would
	 * otherwise be typing at nothing. The agents grid's search does the same, for
	 * the same reason (agent review round 1, m3).
	 */
	const searchRef = useRef<HTMLInputElement>(null);
	const handleSearchChange = (value: string) => {
		const wasSearching = searchText !== "";
		setSearchText(value);
		if (wasSearching && value === "") searchRef.current?.focus();
	};

	return (
		<section
			/*
			 * `aria-label` AND a heading, both (agent review round 2, M1). D4's fix
			 * replaced the label with a hidden `<h2>` and silently cost the region its
			 * NAME: per HTML-AAM a `<section>` is exposed as `region` only when it has an
			 * accessible name, and a descendant heading does not supply one. The heading
			 * fixes the outline (`h1 -> h2 -> h3`); the label keeps the landmark, which
			 * the sibling `org-teams-list.tsx` also keeps.
			 */
			aria-label={t("ui.hub.teams.public.aria")}
			className="flex flex-col"
			data-testid="agent-hub-public-teams"
		>
			<h2 className="sr-only">{t("ui.hub.teams.public.aria")}</h2>
			<div className="mb-3 flex flex-wrap items-center gap-2">
				<DirectorySearch
					inputRef={searchRef}
					value={searchText}
					onChange={(event) => handleSearchChange(event.target.value)}
					placeholder={t("ui.hub.pages.teams.search")}
					aria-label={t("ui.hub.teams.public.search_aria")}
					data-testid="agent-hub-public-teams-search"
				/>
				<ArchivedFilter
					section="teams"
					value={archivedFilter}
					onChange={(value) => {
						onArchivedFilterChange(value);
						setPage(1);
					}}
				/>
				{pagination && pagination.totalPages > 1 && (
					<span className="text-meta text-ink-dim">
						{t("ui.hub.pages.teams.page_only")}
					</span>
				)}
			</div>
			{archivedSignedOut && (
				<p
					className="text-body-sm text-ink-muted"
					data-testid="agent-hub-public-teams-archived-sign-in"
				>
					{t("ui.hub.lifecycle.archived.sign_in")}
				</p>
			)}
			{signedIn ? null : (
				<div
					className="mb-3 flex flex-wrap items-center gap-2"
					data-testid="agent-hub-public-teams-signed-out"
				>
					<span className="text-meta text-ink-dim">
						{t("ui.hub.pages.teams.sign_in")}
					</span>
					<Button
						data-glass-well=""
						variant="tonal"
						size="sm"
						onClick={onOpenSettings}
					>
						{t("ui.hub.teams.public.open_settings")}
					</Button>
				</div>
			)}

			{!archivedSignedOut && coldLoading && (
				<div
					aria-hidden="true"
					className="flex max-w-4xl flex-col gap-3"
					data-testid="agent-hub-public-teams-loading"
				>
					<TeamCardSkeleton />
					<TeamCardSkeleton />
					<TeamCardSkeleton />
				</div>
			)}

			{!archivedSignedOut && !coldLoading && isError && (
				<Alert
					variant="danger"
					className="w-auto max-w-2xl"
					data-testid="agent-hub-public-teams-error"
				>
					<AlertTitle>{t("ui.hub.teams.public.load_failed")}</AlertTitle>
					<AlertDescription>
						{publicHubFailureMessage(
							t("ui.hub.teams.public.catalogue_unreadable"),
							error,
						)}
					</AlertDescription>
					<div className="mt-2">
						<Button
							variant="primary"
							size="sm"
							onClick={() => void refetch()}
							disabled={isFetching}
							aria-busy={isFetching}
						>
							{isFetching
								? t("ui.hub.teams.public.trying")
								: t("ui.common.actions.retry_again")}
						</Button>
					</div>
				</Alert>
			)}

			{!archivedSignedOut && !coldLoading && !isError && teams.length === 0 && (
				<p
					className="max-w-2xl text-body-sm text-ink-muted"
					data-testid="agent-hub-public-teams-empty"
				>
					{archivedActive
						? t("ui.hub.lifecycle.empty.archived_teams")
						: t("ui.hub.teams.public.empty")}
				</p>
			)}

			{!archivedSignedOut && !coldLoading && !isError && teams.length > 0 && (
				<>
					{visibleCount > 0 && (
						<p
							aria-live="polite"
							className="min-h-[1lh] text-meta text-ink-dim"
							data-testid="agent-hub-public-teams-status"
						>
							<span className={query ? undefined : "sr-only"}>
								{query
									? t("ui.hub.teams.public.match_line", {
											visible: String(visibleCount),
											total: teams.length,
											query,
										})
									: archivedActive
										? t("ui.hub.lifecycle.status.count.archived_teams", {
												count: totalRecords,
												scope: t("ui.hub.pages.status.scope.public"),
											})
										: t("ui.hub.pages.status.count.teams", {
												count: totalRecords,
												scope: t("ui.hub.pages.status.scope.public"),
											})}
							</span>
						</p>
					)}
					{visibleCount === 0 ? (
						<output
							className="flex max-w-2xl flex-wrap items-center gap-2 text-body-sm text-ink-muted"
							data-testid="agent-hub-public-teams-search-miss"
						>
							{t("ui.hub.teams.public.search_miss", {
								query: searchText.trim(),
							})}
							<Button
								size="sm"
								variant="tonal"
								data-glass-well=""
								onClick={() => handleSearchChange("")}
							>
								{t("ui.hub.pages.clear.search")}
							</Button>
						</output>
					) : (
						groups.map(
							({ heading, rows }) =>
								rows.length > 0 && (
									<div className="[&+div]:mt-6" key={heading}>
										{groups[0].rows.length > 0 && (
											<h3 className="pb-2 font-semibold text-title text-ink">
												{t(heading)}
											</h3>
										)}
										<ul
											className={
												heading === "ui.hub.pages.teams.recommended"
													? featuredGrid
													: galleryGrid
											}
										>
											{rows.map((team) => (
												<PublicTeamRow
													key={team.id}
													featured={
														heading === "ui.hub.pages.teams.recommended"
													}
													openSettings={
														needsSignIn ? onOpenSettings : undefined
													}
													team={team}
													catalogueTeams={teams}
													archivedActive={archivedActive}
													userId={userId}
													pulling={pullingTeamId === team.id}
													pullPending={pull.isPending}
													onPull={handlePull}
													pullButtonRef={(element) => {
														if (element)
															pullButtons.current.set(team.id, element);
														else pullButtons.current.delete(team.id);
													}}
													failed={failedTeamId === team.id}
													failureBody={pullFailureBody}
													treatment={pullTreatment}
													onTreatmentAction={runTreatmentAction}
													reauthenticating={reauthenticating}
													onReauthenticated={() => {
														setReauthenticating(false);
														setFailedTeamId(null);
														void refetch();
													}}
												/>
											))}
										</ul>
									</div>
								),
						)
					)}
					{!query && pagination && pagination.totalPages > 1 && (
						<HubPager
							count={pagination.totalPages}
							page={pagination.page}
							onChange={(next) => {
								setPage(next);
								searchRef.current?.scrollIntoView({ block: "nearest" });
							}}
						/>
					)}
				</>
			)}
		</section>
	);
};

const PublicTeamRow: FC<{
	team: HubTeamRow;
	catalogueTeams: readonly HubTeamRow[];
	featured: boolean;
	archivedActive: boolean;
	userId: string | undefined;
	openSettings?: () => void;
	pulling: boolean;
	pullPending: boolean;
	onPull: (team: HubTeamRow) => void;
	failed: boolean;
	treatment: ReturnType<typeof publicationTreatment> | null;
	onTreatmentAction: (action: PublicationAction, team: HubTeamRow) => void;
	reauthenticating: boolean;
	onReauthenticated: () => void;
	/** The sentence to render when this row's pull failed (the caller's fallback chain). */
	failureBody: string;
	/** Registers this row's Pull control, so the caller can hand focus back to it. */
	pullButtonRef: (element: HTMLButtonElement | null) => void;
}> = ({
	team,
	catalogueTeams,
	featured,
	archivedActive,
	userId,
	openSettings,
	pulling,
	pullPending,
	onPull,
	failed,
	failureBody,
	treatment,
	onTreatmentAction,
	reauthenticating,
	onReauthenticated,
	pullButtonRef,
}) => {
	useI18nLocale();
	const [open, setOpen] = useState(false);
	const detail = usePublicTeamQuery({ teamId: open ? team.id : undefined });
	const displayName = hubDisplayName(team.name);
	return (
		<li
			data-testid="agent-hub-public-team"
			data-team-name={team.name}
			className="min-w-0"
		>
			<TeamGalleryItem
				team={team}
				catalogueTeams={catalogueTeams}
				featured={featured}
				meta={(archivedActive || team.archived_at) && <ArchivedBadge />}
				onPreview={setOpen}
				actions={
					<>
						{!archivedActive && (
							<Button
								ref={pullButtonRef}
								data-glass-well=""
								variant="tonal"
								size="sm"
								onClick={() => onPull(team)}
								disabled={pullPending}
								aria-busy={pulling}
								aria-label={t("ui.hub.pages.teams.add_named", {
									name: displayName,
								})}
							>
								{pulling
									? t("ui.hub.pages.teams.adding")
									: t("ui.hub.pages.teams.add")}
							</Button>
						)}
						<HubItemLifecycleControls
							family="team"
							scope={{ visibility: "public" }}
							itemId={team.id}
							itemName={displayName}
							archived={archivedActive || !!team.archived_at}
							isOwner={!!userId && team.account_id === userId}
							viewerAccountId={userId}
						/>
					</>
				}
				feedback={
					failed && (
						<div
							className="flex w-full flex-col items-start gap-1 text-start"
							data-testid="agent-hub-public-team-pull-error"
						>
							<output className="text-body-sm text-danger">
								{failureBody}
							</output>
							{openSettings && (
								<Button
									data-glass-well=""
									size="sm"
									variant="tonal"
									onClick={openSettings}
								>
									{t("ui.hub.teams.public.open_settings")}
								</Button>
							)}
							{treatment?.actions
								.filter((action) => PULL_ACTIONS.includes(action))
								.map((action) => (
									<Button
										key={action}
										variant="primary"
										size="sm"
										onClick={() => onTreatmentAction(action, team)}
									>
										{PUBLICATION_ACTION_LABEL[action]}
									</Button>
								))}
							{reauthenticating && (
								<div data-testid="agent-hub-public-team-pull-reauth">
									<RadientAuthButtons
										titleText={PUBLICATION_ACTION_LABEL["sign-in"]}
										descriptionText=""
										onSignInSuccess={onReauthenticated}
									/>
								</div>
							)}
						</div>
					)
				}
			>
				<TeamBrief detail={detail} />
			</TeamGalleryItem>
		</li>
	);
};

/**
 * The brief the LIST form omits: one `getPublicTeam` for the row that was
 * opened, with its own loading, failure and retry — the states the org roster
 * deliberately does not carry, because there the brief is never fetched.
 */
const TeamBrief: FC<{
	detail: ReturnType<typeof usePublicTeamQuery>;
}> = ({ detail }) => {
	useI18nLocale();
	if (detail.isLoading) {
		return (
			<div
				className="flex flex-col gap-1"
				data-testid="agent-hub-public-team-brief-loading"
			>
				<Skeleton className="h-[1lh] w-2/3" />
				<Skeleton className="h-[2lh] w-full" />
			</div>
		);
	}
	if (detail.isError) {
		return (
			<div className="flex flex-col items-start gap-1">
				<output className="text-meta text-danger">
					{publicHubFailureMessage(
						t("ui.hub.teams.brief.unreadable"),
						detail.error,
					)}
				</output>
				<Button
					variant="primary"
					size="sm"
					onClick={() => void detail.refetch()}
					disabled={detail.isFetching}
					aria-busy={detail.isFetching}
				>
					{detail.isFetching
						? t("ui.hub.teams.public.trying")
						: PUBLICATION_ACTION_LABEL.retry}
				</Button>
			</div>
		);
	}
	const team = detail.team;
	if (!team) return null;
	const brief = (team.instructions ?? "").trim();
	const project = (team.project ?? "").trim();
	return (
		<div
			className="flex max-w-3xl flex-col gap-3 text-body-sm"
			data-testid="agent-hub-public-team-brief"
		>
			<div className="flex flex-col gap-1">
				<p className="text-ink-dim text-meta">
					{t("ui.hub.teams.brief.collaboration")}
				</p>
				{brief ? (
					<p
						{...TEXT_SURFACE_PROPS}
						className="whitespace-pre-line select-text text-ink-muted"
					>
						{brief}
					</p>
				) : (
					<p className="text-ink-dim">
						{t("ui.hub.teams.brief.collaboration_empty")}
					</p>
				)}
			</div>
			{project && (
				<div className="flex flex-col gap-1">
					<p className="text-ink-dim text-meta">
						{t("ui.hub.teams.brief.project")}
					</p>
					<p
						{...TEXT_SURFACE_PROPS}
						className="whitespace-pre-line select-text text-ink-muted"
					>
						{project}
					</p>
				</div>
			)}
		</div>
	);
};

/** The card's own box, at the settled card's height, so the first paint does not move. */
const TeamCardSkeleton = () => (
	<div className="px-7 py-3">
		<Skeleton className="h-[1lh] w-1/3" />
		<Skeleton className="mt-1 flex h-[3lh] w-full" />
		<Skeleton className="mt-2 h-[1lh] w-2/3" />
	</div>
);
