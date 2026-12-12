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
import {
	DirectoryRow,
	DirectorySearch,
	DirectorySummary,
} from "./hub-directory";
import { HubPager } from "./hub-pager";
import {
	memberCount,
	slotList,
	teamAuthor,
	teamVersion,
} from "./org-team-summary";
import { matchingTeams, publicTeamGroups } from "./team-directory";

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
}> = ({ signedIn, onOpenSettings }) => {
	const locale = useI18nLocale();
	const [page, setPage] = useState(1);
	const [searchText, setSearchText] = useState("");

	const { teams, isLoading, isFetching, isError, error, refetch, pagination } =
		usePublicTeamsQuery({ page, perPage: PUBLIC_TEAMS_PER_PAGE });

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

	/*
	 * WHAT A FAILED PULL SAYS.
	 *
	 * The coded treatment comes first: it names the step and carries the control
	 * that repairs it. A CREDENTIAL REFUSAL has no coded treatment on this route —
	 * the local server answers a prose 401 when it holds no Radient credential, so
	 * `isPublicationError` is false and the surface used to render a dead-end
	 * sentence with no remedy at all, while this component's own docstring claimed
	 * it named the sign-in (QA round 1, Q2). The act belongs to the surface, which
	 * is why the shared remedy table leaves `unauthorized` empty; the sentence here
	 * supplies it, and the page's own "Sign in to Radient" line above is the
	 * affordance it points at. The bare sentence is the last resort, for a failure
	 * this surface cannot classify.
	 */
	const pullFailureBody =
		pullTreatment?.body ??
		(backendErrorKind(pull.error) === "unauthorized"
			? /*
				 * THE ACTOR IS THIS MACHINE, not the hub (QA round 2, Q1). The 401 comes
				 * from the LOCAL server: `_org_radient_credentials` refuses before any hub
				 * call is made (its own docstring: "a refusal that never touches the hub
				 * never constructs one"), so a sentence blaming the hub would attribute a
				 * decision to a machine that was never asked.
				 *
				 * The remedy points at the page's own sign-in affordance rather than at the
				 * backend's canonical `lop login radient` line, which the sibling roster
				 * renders verbatim from `pull.error.message` — a deliberate divergence,
				 * because a reader of this window can act on the settings page and not on a
				 * CLI.
				 */
				t("ui.hub.teams.public.pull_no_signin")
			: t("ui.hub.teams.public.pull_failed"));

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
				{pagination && pagination.totalPages > 1 && (
					<span className="text-meta text-ink-dim">
						{t("ui.hub.skills.search_loaded")}
					</span>
				)}
			</div>
			{signedIn ? null : (
				<div
					className="mb-3 flex flex-wrap items-center gap-2"
					data-testid="agent-hub-public-teams-signed-out"
				>
					<span className="text-meta text-ink-dim">
						{t("ui.hub.teams.public.sign_in_hint")}
					</span>
					<Button variant="tonal" size="sm" onClick={onOpenSettings}>
						{t("ui.hub.teams.public.open_settings")}
					</Button>
				</div>
			)}

			{coldLoading && (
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

			{!coldLoading && isError && (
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

			{!coldLoading && !isError && teams.length === 0 && (
				<p
					className="max-w-2xl text-body-sm text-ink-muted"
					data-testid="agent-hub-public-teams-empty"
				>
					{t("ui.hub.teams.public.empty")}
				</p>
			)}

			{!coldLoading && !isError && teams.length > 0 && (
				<>
					{visibleCount > 0 && (
						<p
							aria-live="polite"
							className={query ? "mb-3 text-meta text-ink-dim" : "sr-only"}
							data-testid="agent-hub-public-teams-status"
						>
							{query
								? t("ui.hub.teams.public.match_line", {
										visible: String(visibleCount),
										total: teams.length,
										query,
									})
								: t("ui.hub.pages.status.count.teams", {
										count: totalRecords,
										scope: t("ui.hub.pages.status.scope.public"),
									})}
						</p>
					)}
					{visibleCount === 0 ? (
						<output
							className="max-w-2xl text-body-sm text-ink-muted"
							data-testid="agent-hub-public-teams-search-miss"
						>
							{t("ui.hub.teams.public.search_miss", {
								query: searchText.trim(),
							})}
						</output>
					) : (
						groups.map(
							({ heading, rows }) =>
								rows.length > 0 && (
									<div className="[&+div]:mt-5" key={heading}>
										{groups[0].rows.length > 0 && (
											<h3 className="px-2 py-1 font-medium text-heading text-ink">
												{t(heading)}
											</h3>
										)}
										<ul>
											{rows.map((team) => (
												<PublicTeamRow
													key={team.id}
													team={team}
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
	const version = teamVersion(team);
	const author = teamAuthor(team);
	const manager = team.manager?.trim();
	const count = memberCount(team);
	const description = (team.description ?? "").trim();

	return (
		<li data-testid="agent-hub-public-team" data-team-name={team.name}>
			<DirectoryRow
				open={open}
				onOpenChange={setOpen}
				triggerLabel={t("ui.hub.teams.brief.trigger_aria", {
					name: displayName,
				})}
				summary={
					<DirectorySummary
						name={displayName}
						byline={author}
						open={open}
						description={description || t("ui.hub.teams.no_description")}
					>
						<span className="text-meta text-ink-dim">
							{manager && (
								<>
									{manager === "manager" ? (
										t("ui.hub.teams.manager")
									) : (
										<>
											{t("ui.hub.teams.manager_label")} <bdi>{manager}</bdi>
										</>
									)}
									<span aria-hidden="true" className="mx-1.5">
										·
									</span>
								</>
							)}
							{team.members.length === 0 ? (
								t("ui.hub.teams.no_members")
							) : (
								<>
									{t("ui.hub.teams.member_count", { count })} {slotList(team)}
								</>
							)}
						</span>
					</DirectorySummary>
				}
				trailing={
					<div className="flex min-w-0 flex-col items-end gap-2">
						<Button
							ref={pullButtonRef}
							variant="tonal"
							size="sm"
							onClick={() => onPull(team)}
							disabled={pullPending}
							aria-label={t("ui.hub.pages.teams.add_named", {
								name: displayName,
							})}
						>
							{pulling
								? t("ui.hub.teams.pulling")
								: t("ui.hub.pages.teams.add")}
						</Button>
						{failed && (
							<div
								className="flex max-w-56 flex-col items-end gap-1"
								data-testid="agent-hub-public-team-pull-error"
							>
								<output className="text-end text-meta text-danger">
									{failureBody}
								</output>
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
						)}
					</div>
				}
			>
				{version && (
					<span className="text-ink-dim text-meta">
						{/* i18n: ignore version prefix - "v" + a version number is a technical token, not copy */}
						v{version}
					</span>
				)}
				<TeamBrief detail={detail} />
			</DirectoryRow>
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
					{t("ui.hub.teams.brief.roster")}
				</p>
				<ul className="flex flex-wrap gap-x-4 gap-y-1">
					{team.manager?.trim() ? (
						<li className="flex items-baseline gap-1.5">
							<span className="text-body-sm text-ink-muted">
								{team.manager.trim()}
							</span>
							<span className="text-ink-dim text-meta">
								{t("ui.hub.teams.manager")}
							</span>
						</li>
					) : null}
					{team.members.length === 0 ? (
						<li className="text-ink-dim">{t("ui.hub.teams.no_members")}</li>
					) : (
						team.members.map((slot) => (
							<li
								key={`${slot.kind}:${slot.role}`}
								className="flex items-baseline gap-1.5"
							>
								<span className="text-body-sm text-ink-muted">
									{slot.count > 1 ? `${slot.role} ×${slot.count}` : slot.role}
								</span>
								<span className="text-ink-dim text-meta">{slot.kind}</span>
							</li>
						))
					)}
				</ul>
			</div>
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
