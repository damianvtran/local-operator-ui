import {
	PUBLICATION_ACTION_LABEL,
	type PublicationAction,
	publicationTreatment,
} from "@features/agents/utils/publication-failure";
import { subscribeUrlFor } from "@features/team-bridge-trial/team-bridge-trial-model";
import { backendLoadErrorMessage } from "@shared/api/local-operator/backend-error";
import { isPublicationError } from "@shared/api/local-operator/publication-errors";
import type { HubTeam } from "@shared/api/radient/types";
import { RadientAuthButtons } from "@shared/components/auth/radient-auth-buttons";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Skeleton,
	Tooltip,
} from "@shared/components/ui";
import { TEXT_SURFACE_PROPS } from "@shared/components/ui/text-surface";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { hubDisplayName } from "../display-name";
import { useOrgTeamsQuery } from "../hooks/use-org-teams-query";
import { useTeamPullMutation } from "../hooks/use-team-pull-mutation";
import { orgRefusalFromError } from "../org-access";
import { DirectoryRow, DirectorySearch } from "./hub-directory";
import {
	type TeamRecency,
	announcedDescription,
	kindLabel,
	memberCount,
	slotList,
	teamAuthor,
	teamDates,
	teamDescription,
	teamRecency,
	teamVersion,
} from "./org-team-summary";
import { matchingTeams } from "./team-directory";

/**
 * The treatment actions this surface can HONOUR, and nothing else.
 *
 * A control that does something other than its label is worse than no control
 * (copy review round 2's C8, and the agent review's R-2): the table's actions were
 * authored against the publish dialog, where `sign-in` opens a credential panel
 * and `retry` resubmits the same publication. A pull is not a publication, so each
 * action is mapped to the act this roster can actually perform:
 *
 * - `refresh-hub` re-reads the roster, which is what the sentence beside it means;
 * - `retry` re-pulls the SAME team, which is what "Try again" means here;
 * - `sign-in` reveals the shared `RadientAuthButtons` panel — the same control the
 *   dialog uses, because the hub refused a credential and re-running the Radient
 *   sign-in is the one thing that replaces it.
 *
 * Anything else (a publish-only remedy) is not rendered: the body still names the
 * step in words, and a button that lied about it would not.
 */
const ROSTER_ACTIONS: readonly PublicationAction[] = [
	"refresh-hub",
	"retry",
	"sign-in",
	"open-console",
];

/**
 * The org scope's team roster - the hub's Teams view - with the one action v1 gives it (design §8.4:
 * "v1 renders org teams as a list on the hub page (pull action); no new
 * top-level navigation").
 *
 * ## Why it is not a page
 *
 * A team hub would need its own navigation, its own empty, its own moderation
 * story — and the desktop owns presentation only (§8.4): every semantic here
 * comes from `org_teams.list` and `org_team.get`. So the roster is a view of
 * the surface the user is already on (a tab beside Agents), and the action is the one the route
 * family actually supports: pull the published document into this machine's
 * local registry, which is what `GET /v1/teams/pull/{team_id}` does.
 *
 * ## The pull reports what was STORED
 *
 * The local import can rename (a local id or name clash) and the hook's toast
 * names the stored team rather than the requested one — the agent pull's rule,
 * one document family over. A FAILED pull is rendered here, beside the row that
 * produced it, rather than as a toast: the hub keeps one error language, and the
 * surface is it.
 *
 * ## Called only with a tenant
 *
 * The component is mounted by the hub page only while an organization is the
 * scope, so `tenantId` is required here even though the hook's own type allows
 * `undefined` (its disabled-read case). A roster with no organization to read is
 * not a state this surface has.
 */
export const OrgTeamsList: React.FC<{
	tenantId: string;
	orgName: string | null;
}> = ({ tenantId, orgName }) => {
	const locale = useI18nLocale();
	const { teams, isLoading, isFetching, isError, error, refetch } =
		useOrgTeamsQuery({ tenantId });
	/* The refusal the read is answered with, when it is one (§2.2). */
	const refusal = orgRefusalFromError(error);
	const pull = useTeamPullMutation();
	const [failedTeamId, setFailedTeamId] = useState<string | null>(null);
	/** The row whose pull is in flight, so only that row reports it. */
	const [pullingTeamId, setPullingTeamId] = useState<string | null>(null);
	/**
	 * The row whose Pull must take focus back once its request settles (UX round 1,
	 * U4). Every Pull is `disabled` while one is in flight, so the pressed button
	 * loses focus to `<body>` and stays there after the toast; the effect below
	 * restores it AFTER the re-render that re-enables the button, because focus()
	 * on a disabled element is a no-op.
	 */
	const pullButtons = useRef(new Map<string, HTMLButtonElement>());
	const refocusTeamId = useRef<string | null>(null);
	useEffect(() => {
		if (pull.isPending || refocusTeamId.current === null) return;
		pullButtons.current.get(refocusTeamId.current)?.focus();
		refocusTeamId.current = null;
	}, [pull.isPending]);
	/** Whether the shared re-sign-in panel is open in place of the action row. */
	const [reauthenticating, setReauthenticating] = useState(false);
	/**
	 * The rows that are open, by team id. A SET, not one id: comparing two rosters
	 * is a real use of this list, so opening a row never closes another. Expanding
	 * is client-only - it reveals fields `org_teams.list` already returned - so it
	 * costs no read; the brief (`instructions`) is detail-only and deliberately NOT
	 * fetched here.
	 */
	const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const setExpanded = (teamId: string, open: boolean) =>
		setExpandedIds((current) => {
			const next = new Set(current);
			if (open) next.add(teamId);
			else next.delete(teamId);
			return next;
		});
	const [search, setSearch] = useState("");
	const visibleTeams = matchingTeams(teams, search);

	/*
	 * A CODED pull refusal renders through the same treatment table the publish
	 * dialog uses (agent review round 1, n1). `team_not_found` is the arm that made
	 * this necessary: it carries a `refresh-hub` action whose only sensible home is
	 * this roster's own refetch, and before this it was a row no surface could
	 * reach — a treatment pinned by a test and rendered by nobody. The name in the
	 * context is the failed row's, because the sentence is about that document.
	 */
	// The treatment (including its unnamed-team context) contains resolved copy;
	// a parent repaint alone does not invalidate it while the same error is held.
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
			// `surface: "pull"`: the table is shared with the publish dialog, and its
			// verb-bearing bodies must name the act this surface performed (C7).
			{
				name: failed?.name ?? t("ui.hub.teams.unnamed_team"),
				hubAgentId: null,
				surface: "pull",
			},
		);
	}, [pull.error, failedTeamId, teams, locale]);

	/*
	 * One action, one act. `default` renders nothing at all (see ROSTER_ACTIONS):
	 * the refusal's own sentence is the instruction, and a publish-only remedy
	 * pressed here would refetch a list instead of doing what it says.
	 */
	const runTreatmentAction = (action: PublicationAction, team: HubTeam) => {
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
			case "open-console":
				// A plan refusal while pulling names this roster's organization.
				// Leave the row intact so the reader can return and retry the pull.
				openConsolePage(subscribeUrlFor(tenantId));
				break;
			default:
				break;
		}
	};

	const handlePull = (team: HubTeam) => {
		if (pull.isPending) return;
		refocusTeamId.current = team.id;
		setFailedTeamId(null);
		setPullingTeamId(team.id);
		pull.mutate(
			{ teamId: team.id, tenantId, name: team.name },
			{
				onSettled: () => setPullingTeamId(null),
				onError: () => setFailedTeamId(team.id),
			},
		);
	};

	return (
		<section
			className="flex min-w-0 flex-col"
			aria-label={t("ui.hub.teams.org.aria", {
				org: orgName ?? t("ui.hub.pages.scope.org_unnamed"),
			})}
			data-testid="org-teams"
		>
			<div className="mb-3 flex">
				<DirectorySearch
					value={search}
					onChange={(event) => setSearch(event.target.value)}
					placeholder={t("ui.hub.pages.teams.search")}
					aria-label={t("ui.hub.teams.public.search_aria")}
					data-testid="agent-hub-org-teams-search"
				/>
			</div>
			{isLoading && (
				/*
				 * The skeletons are `aria-hidden`, and there is NO `sr-only` sentence
				 * beside them (design round 1's N3). The copy review that added one
				 * (C6) was right that a pair of bare skeletons is silent; it is not right
				 * any more, because the page's own `aria-live` status line says
				 * "Loading teams…" one line above - so a screen reader heard the same
				 * sentence twice from two elements, and only one of them is the region
				 * that goes on to report the count.
				 */
				<div
					aria-hidden="true"
					className="flex flex-col"
					data-testid="org-teams-loading"
				>
					<TeamRowSkeleton />
					<TeamRowSkeleton />
					<TeamRowSkeleton />
				</div>
			)}

			{/*
			 * A REFUSAL IS CLASSIFIED BEFORE IT IS DESCRIBED. `org_teams.list` is gated on
			 * the same membership and plan the workspace is, so this read can be refused
			 * with exactly the codes the agent list is (§2.2) — and the generic arm's own
			 * classifier reads a 403 as a credential problem, which it printed as "This
			 * app cannot authenticate to the running Local Operator server" under a
			 * lapsed-plan refusal: a sentence that sends the user to sign in again for a
			 * subscription only an owner can fix (measured in the `OrgPlanLapsed` frame,
			 * which is what that frame is for).
			 *
			 * The retry is offered wherever it is not empty: a plan can be activated and
			 * a page with a cached query comes back to it, while a revoked membership is
			 * nothing this user can press to change.
			 */}
			{!isLoading && isError && (
				/*
				 * The SEVERITY follows the state (design round 1, D2): a refusal is a state
				 * of this surface — §8.4's "render as 'no access' per plan status, not as
				 * errors" — so the two refusal arms are `warning`, the same treatment the
				 * agents section gives them. Measured before this: the same code rendered
				 * amber on one section and red on the next, in one viewport.
				 *
				 * `danger` stays for the GENERIC arm, which is a real failure, and "the
				 * teams could not be read" is the one case here where an alarm is honest.
				 *
				 * The retry is `primary`, not `outline` (D1): an outlined control's only
				 * boundary is its edge against the alert's wash, below the repo's 3:1
				 * non-text floor in 7 (`warningWash`) and 2 (`dangerWash`) of the 59
				 * palettes — the measurement that moved `update-error-alert`'s retry onto
				 * `primary` (`contrast-contract.mjs`).
				 */
				<Alert
					variant={refusal ? "warning" : "danger"}
					/*
					 * `w-auto`: `Alert` is `w-full`, so a 16px margin on it made the box
					 * 100% + 32px wide and the panel's `overflow-hidden` clipped its right
					 * border (design round 1, D1; UX round 1, U5; measured 1272 in a 1256
					 * panel). Auto width lets the margin be the inset it was meant to be.
					 */
					className="m-4 w-auto"
					data-testid="org-teams-error"
				>
					<AlertTitle>
						{refusal === "plan"
							? t("ui.hub.teams.org.plan_headline")
							: refusal === "no_access"
								? t("ui.hub.teams.org.no_access_headline")
								: t("ui.hub.teams.org.load_headline")}
					</AlertTitle>
					<AlertDescription>
						{refusal === "plan"
							? t("ui.hub.teams.org.plan_body", {
									org: orgName ?? t("ui.hub.pages.scope.org_unnamed"),
								})
							: refusal === "no_access"
								? t("ui.hub.teams.org.no_access_body", {
										org: orgName ?? t("ui.hub.teams.org.that_organization"),
									})
								: backendLoadErrorMessage(
										t("ui.hub.teams.org.unreadable"),
										error,
									)}
					</AlertDescription>
					{/*
					 * One line, never wrapping: two `sm` buttons fit the narrowest pane
					 * (the 920px narrow story), and this file's layout contract keeps
					 * every action row on one line (flex items keep `min-width: auto`,
					 * so neither label is squeezed below its own width).
					 */}
					{refusal !== "no_access" && (
						<div className="mt-2 flex items-center gap-2">
							<Button
								variant="primary"
								size="sm"
								onClick={() => void refetch()}
								disabled={isFetching}
								aria-busy={isFetching}
							>
								{isFetching
									? t("ui.hub.teams.public.trying")
									: PUBLICATION_ACTION_LABEL.retry}
							</Button>
							{/*
							 * Only the PLAN refusal: its body sends the reader to the Radient
							 * console, and a load failure has nothing there to fix. Same
							 * `secondary`-on-wash reasoning as the agents tab's twin control
							 * (`agent-hub-page.tsx`), and the same label as every other
							 * console link.
							 */}
							{refusal === "plan" && (
								<Button
									variant="secondary"
									size="sm"
									data-testid="org-teams-plan-console"
									onClick={() => openConsolePage(subscribeUrlFor(tenantId))}
								>
									{PUBLICATION_ACTION_LABEL["open-console"]}
								</Button>
							)}
						</div>
					)}
				</Alert>
			)}

			{!isLoading && !isError && teams.length === 0 && (
				<p
					className="p-4 text-body-sm text-ink-muted"
					data-testid="org-teams-empty"
				>
					{t("ui.hub.teams.org.empty", {
						org: orgName ?? t("ui.hub.pages.scope.org_unnamed"),
					})}
				</p>
			)}

			{!isLoading &&
				!isError &&
				teams.length > 0 &&
				visibleTeams.length === 0 && (
					<output className="text-body-sm text-ink-muted">
						{t("ui.hub.teams.public.search_miss", { query: search.trim() })}
					</output>
				)}
			{!isLoading && !isError && visibleTeams.length > 0 && (
				<ul>
					{visibleTeams.map((team) => (
						<li key={team.id}>
							<DirectoryRow
								open={expandedIds.has(team.id)}
								onOpenChange={(open) => setExpanded(team.id, open)}
								summary={
									<TeamSummary
										team={team}
										expanded={expandedIds.has(team.id)}
									/>
								}
								trailing={
									<Button
										ref={(node) => {
											if (node) pullButtons.current.set(team.id, node);
											else pullButtons.current.delete(team.id);
										}}
										variant="tonal"
										size="sm"
										onClick={() => handlePull(team)}
										disabled={pull.isPending}
										/*
										 * The accessible name is a sentence this surface writes about the team, so
										 * it paints the derived form like every other one (agent review round 1,
										 * m4); the node's IDENTITY stays the hub's id.
										 */
										aria-label={t("ui.hub.pages.teams.add_named", {
											name: hubDisplayName(team.name),
										})}
									>
										{pullingTeamId === team.id
											? t("ui.hub.teams.pulling")
											: t("ui.hub.pages.teams.add")}
									</Button>
								}
							>
								<TeamDetails team={team} />
							</DirectoryRow>
							{failedTeamId === team.id && (
								/*
								 * `<output>` rather than a `div` with `role="status"`: the element carries
								 * the role itself. The sentence is the treatment's when the refusal was
								 * CODED — which is what gives `team_not_found` its body and its refresh
								 * control — and the transport's own otherwise.
								 */
								<div
									className="mt-1 flex flex-col items-start gap-1 ps-5"
									data-testid="org-team-pull-error"
								>
									<output className="text-meta text-danger">
										{pullTreatment?.body ??
											pull.error?.message ??
											t("ui.hub.teams.pull_failed", {
												name: hubDisplayName(team.name),
											})}
									</output>
									{pullTreatment?.actions
										.filter((action) => ROSTER_ACTIONS.includes(action))
										.map((action) => (
											<Button
												key={action}
												variant={
													action === "open-console" ? "secondary" : "primary"
												}
												size="sm"
												onClick={() => runTreatmentAction(action, team)}
											>
												{PUBLICATION_ACTION_LABEL[action]}
											</Button>
										))}
									{reauthenticating && (
										/*
										 * The `hub_unauthorized` remedy, and the same control the publish
										 * dialog reveals for it: the credential the hub refused is replaced
										 * by re-running the Radient sign-in, and the roster has no other
										 * surface that can do it.
										 */
										<div className="mt-1" data-testid="org-team-pull-reauth">
											<RadientAuthButtons
												titleText={PUBLICATION_ACTION_LABEL["sign-in"]}
												descriptionText=""
												onSignInSuccess={() => {
													setReauthenticating(false);
													setFailedTeamId(null);
													void refetch();
												}}
											/>
										</div>
									)}
								</div>
							)}
						</li>
					))}
				</ul>
			)}
		</section>
	);
};

/**
 * One provenance / composition separator.
 *
 * The dot is decorative, so it is hidden from the accessible name - and the
 * name then ran the segments together ("lead-screener4 members", "Ana
 * Perezupdated"), which a screen reader speaks as one word. The sr-only comma is
 * the pause the dot stood for; it is taken out of flow, so it cannot change the
 * line's width or its truncation.
 */
const Dot = () => (
	<>
		<span aria-hidden="true" className="mx-1.5">
			·
		</span>
		<span className="sr-only">, </span>
	</>
);

/**
 * The composition line: `Manager: {manager} · {N} member(s): {slots}`.
 *
 * The manager and the count come first so they survive the ellipsis; the slot
 * list is the elastic tail, and the whole list is one click away. The manager is
 * NOT counted in N and a member whose role equals the manager string is NOT
 * deduplicated: the hub does not validate references (design §11 O-6), and
 * guessing is worse than showing. Labels are `ink-dim`, values `ink-muted`.
 */
const TeamComposition = ({ team }: { team: HubTeam }) => {
	// `t()` reads the active locale per call; this is what repaints the line.
	useI18nLocale();
	const manager = team.manager?.trim();
	const count = memberCount(team);
	return (
		<span className="block truncate text-meta">
			{manager ? (
				<>
					<span className="text-ink-dim">
						{t("ui.hub.teams.manager_label")}
					</span>{" "}
					<span className="text-ink-muted">{manager}</span>
				</>
			) : null}
			{manager ? <Dot /> : null}
			{team.members.length === 0 ? (
				<span className="text-ink-dim">{t("ui.hub.teams.no_members")}</span>
			) : (
				<>
					<span className="text-ink-dim">
						{t("ui.hub.teams.member_count", { count })}
					</span>{" "}
					<span className="text-ink-muted">{slotList(team)}</span>
				</>
			)}
		</span>
	);
};

/**
 * `{project} · {author} · updated {relative}`, the quietest line: context, not
 * content. Every segment is omitted when it is missing (never a placeholder, never
 * an email), and a line with nothing left is not rendered at all.
 */
export const TeamProvenance = ({ team }: { team: HubTeam }) => {
	useI18nLocale();
	const project = team.project?.trim();
	const author = teamAuthor(team);
	const recency: TeamRecency | null = teamRecency(team);
	const segments: { key: string; node: ReactNode }[] = [];
	if (project) segments.push({ key: "project", node: project });
	if (author) segments.push({ key: "author", node: author });
	if (recency) {
		segments.push({
			key: "recency",
			node: (
				/*
				 * ONE SENTENCE, so a language that puts its verb after the time can. The
				 * prefix used to be concatenated (`{label} {when}`), which pinned English
				 * order and shipped `updated il y a 2 jours` / `updated 2 دن پہلے` in seven
				 * locales. The element is still `<time>`: `dateTime` carries the machine
				 * value for assistive tech and for a copy, while the visible text is the
				 * catalogue's whole phrase (there is no way to keep the verb outside the
				 * element and still let the target language reorder it).
				 */
				<Tooltip content={recency.exact}>
					<time dateTime={recency.iso}>
						{recency.label === "updated"
							? t("ui.hub.teams.recency.updated", { when: recency.when })
							: t("ui.hub.teams.recency.created", { when: recency.when })}
					</time>
				</Tooltip>
			),
		});
	}
	if (segments.length === 0) return null;
	return (
		<span className="block truncate text-ink-dim text-meta">
			{segments.map((segment, index) => (
				<span key={segment.key}>
					{index > 0 ? <Dot /> : null}
					{segment.node}
				</span>
			))}
		</span>
	);
};

/** Keep the whole description selectable on expansion, even for unbroken tokens. */
const TeamSummary = ({
	team,
	expanded,
}: { team: HubTeam; expanded: boolean }) => {
	// `t()` is read per render; the subscription repaints on a locale change.
	useI18nLocale();
	const description = teamDescription(team);
	const version = teamVersion(team);
	return (
		<span className="flex min-w-0 flex-col">
			<span className="flex min-w-0 items-baseline">
				<span className="font-medium text-body text-ink">
					{/*
					 * The display name rule, shared with the public catalogue and the agent
					 * cards: a published team's `name` is a lowercase KEY, and painting the
					 * raw key here while the public view paints its display form would let
					 * one team read two ways a tab apart.
					 */}
					{hubDisplayName(team.name)}
				</span>
				{version ? (
					<span className="ms-2 shrink-0 text-ink-dim text-meta">
						{/* i18n: ignore version prefix - "v" + a version number is a technical token, not copy */}
						v{version}
					</span>
				) : null}
			</span>
			{description ? (
				<>
					{/*
					 * The visible description is `aria-hidden` and its text is announced
					 * from the bounded copy below: the element carries the WHOLE string
					 * even when two clamped lines are what is on screen, so the trigger's
					 * name ran to 3,095 characters on the long row (UX round 1, U6). The
					 * copy is sr-only, so it changes no pixel and no truncation.
					 */}
					<span
						{...TEXT_SURFACE_PROPS}
						aria-hidden="true"
						className={cn(
							"mt-1 select-text break-words text-body-sm text-ink-muted",
							expanded ? "whitespace-pre-line" : "line-clamp-2",
						)}
					>
						{description}
					</span>
					{/*
					 * Q2 (QA round 2): `innerText` for this row now carries the description
					 * TWICE - once from the visible `aria-hidden` element and once from this
					 * copy - so an assertion written against `innerText` measures the
					 * duplication rather than the announcement. Target the accessible name
					 * (the text with `aria-hidden` subtrees removed, as
					 * `scripts/org-teams-summary.test.mjs` does) or this element itself.
					 */}
					<span className="sr-only">
						{announcedDescription(description, expanded)}
					</span>
				</>
			) : (
				<span className="mt-1 text-body-sm text-ink-dim">
					{t("ui.hub.teams.no_description")}
				</span>
			)}
			<span className="mt-1 flex min-w-0 flex-col">
				<TeamComposition team={team} />
				<TeamProvenance team={team} />
			</span>
		</span>
	);
};

/**
 * What opening a row adds: the whole roster with each slot's kind, and the exact
 * dates the relative time was rounded from. Nothing else - in particular NOT the
 * `instructions` brief, which is detail-only (one `org_team.get` per team), the
 * wrong thing to skim before a pull, and would give every row a loading and an
 * error state of its own.
 *
 * ## Why it carries a label and its own air
 *
 * Without them the block read as a fifth summary line: the slot list repeated L3
 * in the same grammar, 8px under it (UX round 1, U8/U9). The `Members` label makes
 * it a block with a statement of its own, and the two `mt-1` steps - this block's
 * and the primitive's content wrapper's - open the gap: MEASURED 8.0px box-to-box
 * from L4, 9.4px text-to-text (an earlier draft of this comment said "12px", the
 * ramp step that was intended rather than the number on screen, and a later one
 * credited the primitive's `gap-2`, which is not in that distance at all: `gap-2`
 * sits BETWEEN the blocks this body renders, the roster and the dates line, and
 * there is no gap between the trigger box and the roster block; design round 2,
 * D6, corrected in the scoped confirm). No rule was added: § 2's boundary test
 * says one would earn nothing here.
 *
 * ## The one repeat, and why it survives
 *
 * `No members` is stated by L3 already, so the body omits it whenever it has
 * something else to carry (the dates line, or a manager to list). It is kept only
 * for the row that has no manager, no members AND no dates: there the disclosure
 * would otherwise open onto nothing at all, and a chevron that reveals an empty
 * box is worse than the repetition. The label makes it the block's own statement
 * rather than a fifth summary line.
 */
const TeamDetails = ({ team }: { team: HubTeam }) => {
	useI18nLocale();
	const manager = team.manager?.trim();
	const dates = teamDates(team);
	const dateParts = [
		dates.created
			? t("ui.hub.teams.detail.created", { date: dates.created })
			: null,
		dates.updated
			? t("ui.hub.teams.detail.updated", { date: dates.updated })
			: null,
	].filter((part) => part !== null);
	const hasRoster = Boolean(manager) || team.members.length > 0;
	return (
		<div className="mt-1 flex flex-col gap-2">
			{hasRoster || dateParts.length === 0 ? (
				<div className="flex flex-col gap-1">
					<p className="text-ink-dim text-meta">{t("ui.hub.teams.members")}</p>
					<ul className="flex flex-col gap-0.5">
						{manager ? (
							<li className="flex items-baseline gap-1.5">
								{/* `ink-muted`, not `ink`: a member outshouted the description it belongs to (design round 1, D1). */}
								<span className="text-body-sm text-ink-muted">{manager}</span>
								<span className="text-ink-dim text-meta">
									{t("ui.hub.teams.manager")}
								</span>
							</li>
						) : null}
						{team.members.map((slot) => (
							<li
								key={`${slot.kind}:${slot.role}`}
								className="flex items-baseline gap-1.5"
							>
								<span className="text-body-sm text-ink-muted">{slot.role}</span>
								<span className="text-ink-dim text-meta">
									{kindLabel(slot.kind)}
								</span>
								{slot.count > 1 ? (
									<span className="text-ink-dim text-meta tabular-nums">
										×{slot.count}
									</span>
								) : null}
							</li>
						))}
						{!hasRoster ? (
							<li className="text-ink-dim text-meta">
								{t("ui.hub.teams.no_members")}
							</li>
						) : null}
					</ul>
				</div>
			) : null}
			{dateParts.length > 0 ? (
				<p className="text-ink-dim text-meta">{dateParts.join(" · ")}</p>
			) : null}
		</div>
	);
};

/**
 * One skeleton row: align the inset with DirectoryRow, plus the chevron
 * gutter (`ps-5`, 14px glyph + 6px gap) and lines whose heights are the settled
 * lines' own (`h-[1lh]` on the same type-size token, so the line box is the real
 * one and not a number kept in step by hand). Description is two bars, the meta
 * line one; the provenance line the settled row also has is the second meta bar.
 */
const TeamRowSkeleton = () => (
	<div className="py-3 ps-7 pe-2" data-testid="org-team-skeleton-row">
		<div className="flex h-[1lh] items-center text-body">
			<Skeleton className="h-4.5 w-40" />
		</div>
		<div className="mt-1 flex h-[2lh] flex-col justify-evenly text-body-sm">
			<Skeleton className="h-3.5 w-full" />
			<Skeleton className="h-3.5 w-2/3" />
		</div>
		<div className="mt-1 flex h-[1lh] items-center text-meta">
			<Skeleton className="h-3 w-64" />
		</div>
		<div className="flex h-[1lh] items-center text-meta">
			<Skeleton className="h-3 w-48" />
		</div>
	</div>
);
