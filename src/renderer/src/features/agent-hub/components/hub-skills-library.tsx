import { aliasConflict } from "@features/agent-hub/hub-skill-alias";
import {
	HubLinkPolicyControls,
	hubLinkSourceName,
} from "@features/agents/components/hub-link-policy-controls";
import { HubUpdatePanel } from "@features/agents/components/hub-update-panel";
import { openSettings } from "@features/settings/settings-dialog-store";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { useHubUpdates } from "@shared/api/local-operator/hub-hooks";
import { useHubLinkPolicy } from "@shared/api/local-operator/hub-link-hooks";
import { useHubLinks } from "@shared/api/local-operator/hub-link-hooks";
import {
	type HubLink,
	hubLinkContentState,
} from "@shared/api/local-operator/hub-links";
import {
	hubItemIndex,
	hubItemKey,
} from "@shared/api/local-operator/hub-updates";
import {
	type HubSkillRow,
	hubSkillsSupported,
	hubSourceAddress,
} from "@shared/api/radient/skills-api";
import { InlineErrorBoundary } from "@shared/components/common/inline-error-boundary";
import { Button } from "@shared/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@shared/components/ui/dialog";
import { Disclosure } from "@shared/components/ui/disclosure";
import { Textarea } from "@shared/components/ui/textarea";
import { apiConfig } from "@shared/config";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	type ReactNode,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { hubDisplayName } from "../display-name";
import {
	type HubSkillScope,
	type PullHubSkillInput,
	usePullHubSkill,
	useRemoteSkill,
	useRemoteSkills,
	useSubscribeHubSkill,
	useUnpullHubSkill,
} from "../hooks/use-hub-skills";
import {
	hubSkillKey,
	hubSkillLinkIndex,
	hubSkillState,
	skillPullRequestKey,
	skillRowInScope,
	skillSubscribeAct,
} from "../hub-skill-state";
import { ArchivedBadge } from "./archived-badge";
import { ArchivedFilter, type ArchivedFilterValue } from "./archived-filter";
import { hubArt } from "./hub-art";
import { DirectorySearch, GalleryItem, galleryGrid } from "./hub-directory";
import { HubItemLifecycleControls } from "./hub-item-lifecycle-controls";
import { HubPager } from "./hub-pager";
import { HubSkillAdoption } from "./hub-skill-adoption";
import { SkillMarkChip, skillMark, stateSentence } from "./hub-skill-mark";
import { HubSkillPublication } from "./hub-skill-publication";

/**
 * The publisher/maintainer line, from the row's OWN facts only.
 *
 * The public skill row carries no publisher today (unlike an agent's
 * `account_metadata`), so this never invents one: it renders `publisher` when a
 * hub sends it and otherwise states the source the row actually came from — the
 * organization's name for an org skill, the public-hub label otherwise. It does
 * not repeat the scope qualifier the toolbar already shows (design D2, UX U5):
 * the row says WHO, the browse bar says WHICH scope.
 */
/**
 * Evaluate `render` inside a CHILD render, not the caller's.
 *
 * An error boundary only catches errors thrown while rendering its
 * descendants. The card and detail bodies are JSX built inline in
 * `HubSkillsLibrary`'s own render (they close over its hooks' state), so a throw
 * there - `files.length` on a bundle detail did exactly that - happened in the
 * PARENT and escaped any boundary placed around it. Deferring the evaluation
 * into this component moves the throw below the boundary without lifting
 * ~300 lines of closures into props. `render` must not call hooks.
 */
function RenderInBoundary({ render }: { render: () => ReactNode }) {
	return <>{render()}</>;
}

function skillPublisherLine(
	row: HubSkillRow,
	organization: string | null,
): string {
	const publisher = row.publisher?.trim();
	if (publisher) return t("ui.hub.skills.published_by", { publisher });
	if (row.visibility === "org")
		return organization ?? t("ui.hub.links.source_unavailable");
	return t("ui.hub.skills.public_hub");
}

/**
 * A sibling inside the existing hub panel, not a new navigation tree. Scope is
 * explicit and keys the child mount, so private data cannot survive a public
 * scope switch.
 *
 * The preview and remove confirmation share a focus scope. A preview alone
 * never authorizes a download.
 */
export function HubSkillsLibrary({
	scope,
	signedIn,
	accessible = true,
	archivedFilter = "active",
	onArchivedFilterChange = () => {},
	role = null,
	userId,
}: {
	scope: HubSkillScope;
	signedIn: boolean;
	accessible?: boolean;
	archivedFilter?: ArchivedFilterValue;
	onArchivedFilterChange?: (value: ArchivedFilterValue) => void;
	role?: string | null;
	userId?: string;
}) {
	useI18nLocale();
	const archivedActive = archivedFilter === "archived";
	const lifecycleScope =
		scope.visibility === "org" && scope.tenantId
			? ({ visibility: "org", tenantId: scope.tenantId } as const)
			: ({ visibility: "public" } as const);
	const id = useId();
	const [page, setPage] = useState(1);
	const [filter, setFilter] = useState("");
	const [selected, setSelected] = useState<string | null>(null);
	const [confirmUnpull, setConfirmUnpull] = useState(false);
	/*
	 * Which policy act the pending/error line is about. One `policy` mutation
	 * serves both directions, so the sentence needs the attempt carried beside it
	 * (review round 2, N1) — a failed Subscribe must not read as a failed
	 * Unsubscribe.
	 */
	const [policyAct, setPolicyAct] = useState<"subscribe" | "unsubscribe">(
		"unsubscribe",
	);
	const [publishOpen, setPublishOpen] = useState(false);
	const request = useRef<{ tuple: string; id: string } | null>(null);
	const source =
		scope.visibility === "public"
			? t("ui.hub.links.source_public")
			: scope.organization
				? t("ui.hub.links.source_private", { organization: scope.organization })
				: t("ui.hub.links.source_unavailable");
	const capabilities = useDesktopCapabilities();
	const updatesEnabled =
		accessible && desktopFeatureEnabled(capabilities.data, "hub_updates");
	const catalogue = useRemoteSkills(
		scope,
		page,
		accessible &&
			(archivedActive ? signedIn : scope.visibility === "public" || signedIn),
		archivedActive,
	);
	const supported = hubSkillsSupported(catalogue.data?.contract);
	const detail = useRemoteSkill(scope, selected, supported && accessible);
	const pull = usePullHubSkill();
	const [adoptionInput, setAdoptionInput] = useState<PullHubSkillInput | null>(
		null,
	);
	const subscribe = useSubscribeHubSkill();
	const unpull = useUnpullHubSkill();
	const policy = useHubLinkPolicy();
	// An occupied authored folder needs the same receipt review for either act,
	// but recovery must retain Subscribe's intent rather than become Download.
	const adoptionCandidate: PullHubSkillInput | null =
		aliasConflict(subscribe.error) && subscribe.variables
			? {
					...subscribe.variables,
					subscribe: true,
					autoPush: false,
					consent: false,
				}
			: aliasConflict(pull.error) && pull.variables
				? pull.variables
				: null;
	// The local inventory is a desktop read, not a hub read: it answers for the
	// public scope without a credential, and a signed-out person still sees which
	// skills this machine already holds.
	const links = useHubLinks(
		accessible && desktopFeatureEnabled(capabilities.data, "hub_links"),
	);
	// One updates read for the whole grid: the store is already the hub's single
	// status channel, and a per-card query would be a second one in disguise.
	const updates = useHubUpdates(updatesEnabled);
	const linkIndex = useMemo(
		() =>
			hubSkillLinkIndex(
				links.data?.links,
				hubSourceAddress(apiConfig.radientBaseUrl),
			),
		[links.data],
	);
	const updateIndex = useMemo(() => hubItemIndex(updates.data), [updates.data]);
	const pulledLinkId = pull.data?.link?.link_id;
	/*
	 * The inventory is a fact of its own: while it loads or after its own
	 * refusal, "no link row" is NOT "no link" (review round 1, minor 5).
	 */
	const inventoryReady =
		desktopFeatureEnabled(capabilities.data, "hub_links") &&
		links.isSuccess &&
		!links.error;
	const inventoryUnknown = links.error
		? t("ui.hub.skills.inventory_unknown")
		: t("ui.hub.links.loading");
	const scopeMatches =
		detail.data?.id === selected &&
		detail.data.visibility === scope.visibility &&
		(scope.visibility === "public"
			? !detail.data.tenant_id
			: detail.data.tenant_id === scope.tenantId);
	const ready =
		supported &&
		!capabilities.isError &&
		desktopFeatureEnabled(capabilities.data, "hub_skills") &&
		accessible &&
		!detail.isFetching &&
		!detail.error &&
		!catalogue.error &&
		scopeMatches &&
		hubSkillsSupported(detail.data?.sync_contract) &&
		!!detail.data?.revision;
	/*
	 * Defence in depth, not the admission rule: the server already refuses to
	 * serve a private row outside its tenant. A cached page, a retained callback
	 * or a future proxy bug must not draw one here, so the renderer re-checks the
	 * row's own scope before it renders anything.
	 */
	const scopedRows = (catalogue.data?.rows ?? []).filter((row) =>
		skillRowInScope(row, scope),
	);
	const rows = scopedRows.filter((row) =>
		`${row.name} ${row.description}`
			.toLocaleLowerCase()
			.includes(filter.toLocaleLowerCase()),
	);
	const selectedRow = rows.find((row) => row.id === selected);
	const selectedLink = selectedRow
		? linkIndex.get(
				hubSkillKey({
					id: selectedRow.id,
					visibility: selectedRow.visibility,
					tenantId: selectedRow.tenant_id ?? null,
				}),
			)
		: undefined;
	const hasCopy = selectedLink
		? hubLinkContentState(selectedLink) === "present"
		: false;
	const linkStateFor = (row: HubSkillRow) => {
		const link = linkIndex.get(
			hubSkillKey({
				id: row.id,
				visibility: row.visibility,
				tenantId: row.tenant_id ?? null,
			}),
		);
		const update = link
			? updateIndex.get(hubItemKey("skill", link.name))
			: undefined;
		return {
			link,
			update,
			state: hubSkillState(link, update, inventoryReady),
		};
	};
	/*
	 * One request id per (op, inputs) tuple, so a retry after a lost answer
	 * replays the same operation instead of minting a second one.
	 */
	const requestIdFor = (tuple: string) => {
		if (request.current?.tuple !== tuple)
			request.current = { tuple, id: crypto.randomUUID() };
		return request.current.id;
	};
	const runPull = (forLink?: HubLink) => {
		if (
			!selected ||
			!selectedRow ||
			!ready ||
			!signedIn ||
			!inventoryReady ||
			hasCopy ||
			pull.isPending ||
			adoptionInput
		)
			return;
		const localAlias = forLink?.name ?? selectedRow?.name ?? "";
		if (!localAlias) return;
		// Reset detaches the old mutation observer, including late responses:
		// review must recover the current Download, not a prior Subscribe intent.
		subscribe.reset();
		// Download does NOT subscribe, and never edits the subscription an
		// existing link already has: content and membership are separate facts.
		const subscribed = forLink ? forLink.policy.subscribe : false;
		const autoPush = forLink?.policy.auto_push ?? false;
		// Consent is an affirmative act, never re-asserted by a download.
		const consent = false;
		pull.mutate({
			requestId: requestIdFor(
				/*
				 * Every BODY-CHANGING field is in the tuple: core fingerprints the
				 * receipt's body and refuses a mismatch with 409, so an id reused
				 * with a different body blocked every retry until remount (review
				 * round 1, major 3).
				 */
				skillPullRequestKey({
					selected,
					scope,
					localAlias,
					subscribe: subscribed,
					autoPush,
					consent,
				}),
			),
			remoteId: selected,
			scope,
			alias: localAlias,
			subscribe: subscribed,
			autoPush,
			consent,
		});
	};
	const runSubscribe = () => {
		if (!selected || !ready || !signedIn) return;
		/*
		 * Subscribe has TWO wire forms, and the wrong one is a silent no-op:
		 * core's `hub.skillSubscribe` leaves an EXISTING link's policy untouched
		 * by design (review round 1, major 1), so a link created by Download,
		 * then Unpulled, stayed "Not installed — no updates" after a 200. A link
		 * is a policy patch; only the no-link case creates one.
		 */
		if (skillSubscribeAct(selectedLink) === "policy" && selectedLink) {
			if (selectedLink.policy.subscribe || policy.isPending) return;
			setPolicyAct("subscribe");
			policy.mutate({ link: selectedLink, patch: { subscribe: true } });
			return;
		}
		const localAlias = selectedRow?.name ?? "";
		if (!localAlias) return;
		pull.reset();
		subscribe.mutate({
			requestId: requestIdFor(
				JSON.stringify({ op: "subscribe", selected, scope, localAlias }),
			),
			remoteId: selected,
			scope,
			alias: localAlias,
		});
	};
	const runUnpull = () => {
		if (!selectedLink) return;
		unpull.mutate(
			{
				requestId: requestIdFor(
					JSON.stringify({ op: "unpull", link: selectedLink.link_id }),
				),
				linkId: selectedLink.link_id,
			},
			{
				/*
				 * A completed unpull makes the previous Download's success sentence a
				 * lie about the current state (review round 1, major 2): its mutation
				 * data outlives the cache invalidation, so reset it rather than let
				 * "Downloaded …" sit under "Subscribed — not installed".
				 */
				onSuccess: () => {
					pull.reset();
					subscribe.reset();
				},
			},
		);
	};
	const runUnsubscribe = () => {
		if (!selectedLink || selectedLink.policy.subscribe === false) return;
		/*
		 * The switch guards itself; the named button must too, or a double press
		 * sends two PATCHes at the same policy revision and the loser paints a
		 * failure over a successful unsubscribe (review round 1, minor 9).
		 */
		if (policy.isPending || !policy.canWrite) return;
		setPolicyAct("unsubscribe");
		policy.mutate({
			link: selectedLink,
			patch: { subscribe: false },
		});
	};
	const canPublish = signedIn && supported && accessible && !catalogue.error;
	// Don't carry a pending adoption decision or the result of an old mutation
	// to a different listing. The remote detail is keyed on the selected id.
	const downloadIntent = useRef<{
		row: HubSkillRow;
		link?: HubLink;
		origin: string;
		tenant: HubSkillScope["tenantId"];
		visibility: HubSkillScope["visibility"];
	} | null>(null);
	const selectSkill = (next: string | null) => {
		downloadIntent.current = null;
		setSelected(next);
		setAdoptionInput(null);
		setConfirmUnpull(false);
		pull.reset();
		subscribe.reset();
		unpull.reset();
		policy.reset();
	};
	// A direct press may have to wait for detail. Consume that intent once,
	// only while the exact listing and local policy the reader saw survive.
	// Closing, previewing or retrying a refusal never starts another write.
	useEffect(() => {
		const intent = downloadIntent.current;
		if (!intent) return;
		downloadIntent.current = null;
		if (
			intent.row !== selectedRow ||
			intent.link !== selectedLink ||
			intent.origin !== apiConfig.radientBaseUrl ||
			intent.tenant !== scope.tenantId ||
			intent.visibility !== scope.visibility ||
			!accessible ||
			!signedIn ||
			!supported ||
			!inventoryReady ||
			catalogue.error ||
			detail.error ||
			capabilities.isError
		)
			return;
		if (detail.isFetching) {
			downloadIntent.current = intent;
			return;
		}
		if (
			ready &&
			detail.data?.revision === intent.row.revision &&
			detail.data?.content_revision === intent.row.content_revision &&
			detail.data?.name === intent.row.name
		)
			runPull(selectedLink);
	});

	/*
	 * The count line is TRANSLATED copy, not a template: a surface whose first
	 * sentence is half English (`2 skills in Hub público`) is the defect the
	 * translation audit named, and ICU owns the plural per locale.
	 */
	/*
	 * A FAILED catalogue shows its error and Retry only: a count over rows that
	 * never arrived ("0 skills · Public hub") states a fact the reader cannot
	 * trust, directly above the sentence saying the read failed (design round 2,
	 * D11).
	 *
	 * The scope is its own element for two reasons: the count string must not
	 * embed a scope noun a locale would have to decline (translation round 6),
	 * and the source line keeps the hook the driver scene reads.
	 */
	/*
	 * THE CATALOGUE'S TOTAL, not the rows this page happens to hold. The public
	 * listing is paginated and the response carries `total_records` (the hook
	 * exposes it as `total`), so counting rendered rows would print "20 skills"
	 * for a catalogue of fourteen or fourteen hundred alike - and would make this
	 * line disagree with the tab strip's count, which reads the same field. The
	 * fallback is for an unavailable/disabled read whose body never arrived; the
	 * line is already suppressed while loading or after a failure, so it is
	 * reached only by the inaccessible state, where zero rows is the honest
	 * reading.
	 *
	 * If `org_skills.list` ever grows pagination, read its `total_records` in
	 * preference to `.length`: the length would then be a page size, and this
	 * line - like the tab's - would state it as the catalogue's total, silently.
	 */
	const totalSkills = catalogue.data?.total ?? scopedRows.length;
	const countLine =
		catalogue.error || (archivedActive && !signedIn)
			? null
			: catalogue.isLoading
				? t("ui.hub.skills.loading")
				: archivedActive
					? scope.organization
						? t("ui.hub.lifecycle.status.archived_skills_shared", {
								count: totalSkills,
								organization: scope.organization,
							})
						: t("ui.hub.lifecycle.status.archived_skills", {
								count: totalSkills,
							})
					: scope.organization
						? t("ui.hub.skills.count_shared", {
								count: totalSkills,
								organization: scope.organization,
							})
						: t("ui.hub.skills.count", { count: totalSkills });

	return (
		<section className="flex min-w-0 flex-col gap-3" data-hub-skills-library>
			{scope.visibility === "org" && !signedIn ? (
				<p role="alert" className="text-body-sm text-warning">
					{t("ui.hub.status.no_credential")}
				</p>
			) : (
				<>
					<div className="flex flex-wrap items-center gap-2">
						<DirectorySearch
							id={`${id}-search`}
							data-testid="hub-skill-search"
							value={filter}
							placeholder={t("ui.hub.skills.search")}
							aria-label={t("ui.hub.skills.search")}
							onChange={(event) => {
								setFilter(event.target.value);
								if (selected) selectSkill(null);
							}}
						/>
						<ArchivedFilter
							section="skills"
							value={archivedFilter}
							onChange={(value) => {
								onArchivedFilterChange(value);
								selectSkill(null);
								setPage(1);
							}}
						/>
						{(catalogue.data?.pages ?? 1) > 1 && (
							<span className="text-meta text-ink-dim">
								{t("ui.hub.skills.search_loaded")}
							</span>
						)}
						{/*
						 * Authoring is a write surface, so it is one press away and only
						 * offered when it can work (design round 1, D3/D7): a signed-out or
						 * failed-catalogue reader never sees a normal-looking disabled form
						 * consuming the catalogue's viewport.
						 */}
						{canPublish && (
							<Button
								variant="tonal"
								data-testid="hub-skill-publish-open"
								onClick={() => setPublishOpen(true)}
							>
								{t("ui.hub.skills.publish_title")}
							</Button>
						)}
					</div>
					{archivedActive && !signedIn && (
						<div className="flex flex-wrap items-center gap-2">
							<p
								className="text-body-sm text-ink-muted"
								data-testid="hub-skill-archived-sign-in"
							>
								{t("ui.hub.lifecycle.archived.sign_in")}
							</p>
							<Button
								data-glass-well=""
								variant="tonal"
								size="sm"
								onClick={() => openSettings({ panel: "account" })}
							>
								{t("ui.hub.teams.public.open_settings")}
							</Button>
						</div>
					)}
					{countLine !== null && (
						<p
							aria-live="polite"
							className={
								catalogue.isLoading ? "text-meta text-ink-dim" : "sr-only"
							}
							data-testid="hub-skill-status"
						>
							{scope.organization || catalogue.isLoading ? (
								<span data-testid="hub-skill-source">{countLine}</span>
							) : (
								<>
									<span>{countLine}</span>
									{" · "}
									<span data-testid="hub-skill-source">
										{t("ui.hub.skills.public_hub")}
									</span>
								</>
							)}
						</p>
					)}
					{catalogue.error && (
						<div
							role="alert"
							className="flex flex-col items-start gap-2 text-body-sm text-warning"
						>
							<p>{t("ui.hub.skills.catalogue_failed", { source })}</p>
							<Button
								variant="outline"
								className="self-start"
								disabled={catalogue.isFetching}
								onClick={() => void catalogue.refetch()}
							>
								{t("ui.hub.links.retry")}
							</Button>
						</div>
					)}
					{catalogue.isSuccess && !supported && (
						<p className="text-body-sm text-warning">
							{t("ui.hub.skills.unavailable")}
						</p>
					)}
					{supported && (
						<>
							{rows.length === 0 && (
								<p className="text-body-sm text-ink-muted">
									{t(
										filter
											? "ui.hub.skills.search_empty"
											: archivedActive
												? "ui.hub.lifecycle.empty.archived_skills"
												: "ui.hub.skills.remote_empty",
									)}
								</p>
							)}
							<ul className={galleryGrid}>
								{rows.map((row) => (
									/*
									 * Each card is its own failure domain, so one row the card
									 * cannot render costs that card, not the catalogue.
									 */
									<li key={row.id} className="min-w-0">
										<InlineErrorBoundary
											resetKeys={[row.id, row.revision]}
											testId="hub-skill-card-error"
											className="h-full"
										>
											<RenderInBoundary
												render={() => {
													const joined = linkStateFor(row);
													const mark = skillMark(
														joined.state,
														joined.update,
														joined.link
															? hubLinkContentState(joined.link) === "present"
															: false,
													);
													const active = selected === row.id;
													// A publish can race the list read. Label the files with
													// their own version before a fresh Download decision.
													const version =
														active && scopeMatches && detail.data
															? detail.data.content_revision
															: row.content_revision;
													const installed =
														joined.link &&
														hubLinkContentState(joined.link) === "present";
													const download = !installed &&
														!(active && adoptionInput) && (
															<Button
																variant="tonal"
																size="sm"
																data-testid={
																	active
																		? "hub-skill-download"
																		: "hub-skill-download-direct"
																}
																disabled={
																	!signedIn ||
																	!accessible ||
																	!inventoryReady ||
																	!!catalogue.error ||
																	capabilities.isError ||
																	!row.revision ||
																	pull.isPending ||
																	(active && !ready)
																}
																aria-label={t("ui.hub.skills.pull_title", {
																	item: hubDisplayName(row.name),
																	source,
																})}
																onClick={() => {
																	if (active) return runPull(joined.link);
																	selectSkill(row.id);
																	downloadIntent.current = {
																		row,
																		link: joined.link,
																		origin: apiConfig.radientBaseUrl,
																		tenant: scope.tenantId,
																		visibility: scope.visibility,
																	};
																}}
															>
																{t("ui.hub.skills.download")}
															</Button>
														);
													return (
														<GalleryItem
															open={active}
															onOpenChange={(open) =>
																selectSkill(open ? row.id : null)
															}
															name={hubDisplayName(row.name)}
															art={hubArt("skill", row.name)}
															description={row.description}
															byline={[
																skillPublisherLine(row, scope.organization),
																t("ui.hub.skills.revision", {
																	revision: String(version),
																}),
															].join(" · ")}
															triggerData={{
																"data-testid": "hub-skill-open",
																"data-skill-id": row.id,
																"data-skill-state": joined.state.kind,
															}}
															meta={
																<span className="flex flex-wrap items-center gap-2 text-meta text-ink-dim">
																	{(archivedActive || row.archived_at) && (
																		<ArchivedBadge />
																	)}
																	{stateSentence(
																		joined.state,
																		inventoryUnknown,
																	)}
																	<SkillMarkChip mark={mark} />
																</span>
															}
															actions={download}
															confirmation={
																active && confirmUnpull ? (
																	<>
																		<DialogHeader>
																			<DialogTitle>
																				{t("ui.hub.skills.unpull_title", {
																					item:
																						detail.data?.name ??
																						selectedLink?.name ??
																						"",
																				})}
																			</DialogTitle>
																			<DialogDescription>
																				{t("ui.hub.skills.unpull_body")}
																			</DialogDescription>
																		</DialogHeader>
																		<DialogFooter>
																			<Button
																				variant="outline"
																				onClick={() => setConfirmUnpull(false)}
																			>
																				{t("ui.hub.subscriptions.cancel")}
																			</Button>
																			<Button
																				data-testid="hub-skill-unpull-confirm"
																				disabled={unpull.isPending}
																				onClick={() => {
																					runUnpull();
																					setConfirmUnpull(false);
																				}}
																			>
																				{t("ui.hub.skills.unpull")}
																			</Button>
																		</DialogFooter>
																	</>
																) : undefined
															}
														>
															{active && renderDetail()}
														</GalleryItem>
													);
												}}
											/>
										</InlineErrorBoundary>
									</li>
								))}
							</ul>
							<HubPager
								page={page}
								count={catalogue.data?.pages ?? 1}
								onChange={(next) => {
									selectSkill(null);
									setPage(next);
								}}
								ariaLabel={t("ui.hub.skills.title")}
							/>
						</>
					)}
				</>
			)}
			{!accessible && (
				<p role="alert" className="text-body-sm text-warning">
					{t("ui.hub.status.access_lost")}
				</p>
			)}
			<Dialog open={publishOpen} onOpenChange={setPublishOpen}>
				<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle>{t("ui.hub.skills.publish_title")}</DialogTitle>
						<DialogDescription>{source}</DialogDescription>
					</DialogHeader>
					<HubSkillPublication
						scope={scope}
						source={source}
						verifiedCas={supported && accessible && signedIn}
						enabled={supported && accessible && signedIn}
						heading={false}
					/>
				</DialogContent>
			</Dialog>
		</section>
	);

	function renderDetail() {
		return (
			<div
				data-hub-skill-detail=""
				className="mt-2 flex min-w-0 flex-col gap-3"
			>
				<h3 className="sr-only" data-testid="hub-skill-detail-name">
					{selectedRow?.name ?? t("ui.hub.skills.title")}
				</h3>
				{detail.isLoading && (
					<output className="text-meta text-ink-muted">
						{t("ui.hub.skills.loading")}
					</output>
				)}
				{(detail.error || (detail.data && !scopeMatches)) && (
					<div
						role="alert"
						className="flex flex-wrap items-center gap-2 text-body-sm text-warning"
					>
						{t("ui.hub.status.other_error")}
						<Button
							variant="tonal"
							size="sm"
							disabled={!accessible || detail.isFetching}
							onClick={() => void detail.refetch()}
						>
							{t("ui.hub.links.retry")}
						</Button>
					</div>
				)}
				{/*
				 * One skill's detail is its own failure domain (see
				 * `InlineErrorBoundary`): a payload this body cannot render shows an
				 * inline alert under the still-closable header instead of replacing
				 * the window. `RenderInBoundary` defers the body's evaluation into a
				 * child render, which is what lets the boundary catch it; keyed by
				 * the selected id so another skill renders normally.
				 */}
				{detail.data && scopeMatches && (
					<InlineErrorBoundary
						resetKeys={[selected, detail.data.revision]}
						testId="hub-skill-detail-error"
					>
						<RenderInBoundary
							render={() => (
								<>
									{/* Keep untrusted detail text inside its own boundary: a malformed
 response must never take away the selected row's close control. */}
									{detail.data.description !== selectedRow?.description && (
										<p
											data-testid="hub-skill-description"
											className="max-w-3xl select-text whitespace-pre-wrap break-words text-body-sm text-ink-muted"
										>
											{detail.data.description}
										</p>
									)}
									{selectedLink && hasCopy && selectedLink.local_path && (
										<p
											data-testid="hub-skill-local-path"
											className="break-words font-mono text-meta text-ink-dim"
										>
											{t("ui.hub.skills.local_path", {
												/*
												 * FSI/PDI AT THE CALL SITE, not in the message: the repo's
												 * Urdu gate refuses a manual bidi control in a catalogue
												 * value, and `scripts/i18n/ur-activation.test.mjs` failed on
												 * exactly that when the isolate lived in the string. Under
												 * `dir="rtl"` a leading `/` otherwise resolves as RTL
												 * punctuation and moves to the far end of the sentence
												 * (measured with fribidi); isolation here fixes every locale
												 * that renders this line without touching translated bytes.
												 */
												path: `⁨${selectedLink.local_path}⁩`,
											})}
										</p>
									)}
									<h4 className="text-body-sm text-ink">
										{t("ui.hub.skills.files")}
									</h4>
									<p className="text-meta text-ink-muted">
										{/*
										 * `file_count`, not `files.length`: a BUNDLE skill serves its
										 * declared inventory (`bundle.file_count`) and no `files` rows,
										 * so the listing below is empty while the count stays true
										 * (see `normalizeHubSkillDetail`).
										 */}
										{t("ui.hub.skills.file_count", {
											count: detail.data.file_count,
										})}
									</p>
									{detail.data.files.map((file) => (
										<Disclosure
											key={file.path}
											summary={
												<span className="break-words text-mono-sm text-ink">
													{file.path}
												</span>
											}
										>
											<Textarea
												readOnly
												rows={12}
												aria-label={file.path}
												value={file.content}
												// A published file's own text, in any script.
												dir="auto"
												className="max-h-96 bg-sunken text-mono-sm"
											/>
										</Disclosure>
									))}
									{/*
									 * Membership and content are independent, and both controls say so.
									 * The switch is the stateful Subscribe control (turning it off is
									 * a policy write, never a file delete); the named button beside it
									 * is how the word "Unsubscribe" is findable without hunting a
									 * switch's OFF position.
									 */}
									{selectedLink && (
										<div className="flex flex-col gap-2 pt-3">
											<HubLinkPolicyControls link={selectedLink} />
											{selectedLink.policy.subscribe && (
												<div className="flex flex-wrap items-center gap-2">
													<Button
														variant="outline"
														size="sm"
														data-testid="hub-skill-unsubscribe"
														disabled={policy.isPending || !policy.canWrite}
														onClick={runUnsubscribe}
													>
														{t("ui.hub.skills.unsubscribe")}
													</Button>
													<span className="text-meta text-ink-muted">
														{t("ui.hub.skills.unsubscribe_help")}
													</span>
												</div>
											)}
											{policy.error && (
												<p role="alert" className="text-meta text-danger">
													{t("ui.hub.subscriptions.save_failed", {
														setting:
															policyAct === "subscribe"
																? t("ui.hub.subscriptions.subscribe")
																: t("ui.hub.skills.unsubscribe"),
														source,
													})}
												</p>
											)}
										</div>
									)}
									{/*
									 * The updates channel, not a parallel status story. It is NOT
									 * mounted without a copy: core reports an absent link's remote
									 * revision as `available` with `local: null`, so a Retry there
									 * would re-check and never install — the remedy for an absent
									 * skill is Download, which this dialog already offers (QA
									 * Q-R2-1).
									 */}
									{selectedLink && hasCopy && (
										<HubUpdatePanel
											kind="skill"
											name={selectedLink.name}
											enabled={updatesEnabled}
										/>
									)}
									{pull.error && !adoptionInput && (
										<p
											role="alert"
											className="text-body-sm text-danger"
											data-testid="hub-skill-pull-failed"
										>
											{t(
												aliasConflict(pull.error)
													? "ui.hub.skills.local_exists"
													: "ui.hub.skills.pull_failed",
											)}
										</p>
									)}
									{!adoptionInput && adoptionCandidate && (
										<Button
											variant="outline"
											onClick={() => setAdoptionInput(adoptionCandidate)}
										>
											{t("ui.hub.adoption.review")}
										</Button>
									)}
									{adoptionInput && (
										<HubSkillAdoption
											input={adoptionInput}
											onClose={() => {
												setAdoptionInput(null);
												pull.reset();
												subscribe.reset();
											}}
										/>
									)}

									{pull.data &&
										!pull.data.reports?.some(
											(report) =>
												report.applied || report.outcome === "unchanged",
										) && (
											<p
												role="alert"
												className="text-body-sm text-danger"
												data-testid="hub-skill-pull-failed"
											>
												{t("ui.hub.skills.pull_failed")}
											</p>
										)}
									{pull.data?.link &&
										pull.data.reports?.some(
											(report) =>
												report.link_id === pulledLinkId &&
												report.direction === "pull" &&
												report.applied,
										) && (
											<output
												data-testid="hub-skill-installed"
												className="text-body-sm text-ink"
											>
												{t("ui.hub.skills.installed_alias", {
													item: pull.data.link.name,
													source: hubLinkSourceName(pull.data.link),
												})}
											</output>
										)}
									{unpull.error && (
										<p
											role="alert"
											className="text-body-sm text-danger"
											data-testid="hub-skill-unpull-failed"
										>
											{t("ui.hub.skills.unpull_failed")}
										</p>
									)}
									{subscribe.error && !adoptionInput && (
										<p
											role="alert"
											className="text-body-sm text-danger"
											data-testid="hub-skill-subscribe-failed"
										>
											{t(
												aliasConflict(subscribe.error)
													? "ui.hub.skills.local_exists"
													: "ui.hub.skills.subscribe_failed",
											)}
										</p>
									)}
									{!signedIn && (
										<p className="text-meta text-ink-muted">
											{t("ui.hub.status.no_credential")}
										</p>
									)}
									{/* The gallery owns Download. Keep Subscribe and its caveat
										 together in the focused preview, never in the grid. */}
									{!adoptionInput && (!selectedLink || !hasCopy) && (
										<div className="flex flex-wrap items-center gap-2">
											{!selectedLink?.policy.subscribe && (
												<Button
													variant="tonal"
													size="sm"
													data-testid="hub-skill-subscribe"
													disabled={
														!signedIn ||
														!ready ||
														!inventoryReady ||
														subscribe.isPending ||
														policy.isPending ||
														// A link makes this a policy write, so it needs the
														// core's policy-write minimum; creation does not.
														(selectedLink ? !policy.canWrite : false)
													}
													onClick={runSubscribe}
												>
													{t("ui.hub.subscriptions.subscribe")}
												</Button>
											)}
											<span className="text-meta text-ink-muted">
												{selectedLink?.policy.subscribe
													? t("ui.hub.skills.download_help")
													: t("ui.hub.skills.subscribe_help")}
											</span>
										</div>
									)}
									{selectedLink && hasCopy && (
										<div>
											<Button
												variant="outline"
												data-testid="hub-skill-unpull"
												disabled={unpull.isPending}
												onClick={() => {
													unpull.reset();
													setConfirmUnpull(true);
												}}
											>
												{t("ui.hub.skills.unpull")}
											</Button>
										</div>
									)}
									<div
										className="flex flex-wrap items-center gap-2"
										data-testid="hub-skill-lifecycle"
									>
										<HubItemLifecycleControls
											family="skill"
											scope={lifecycleScope}
											itemId={detail.data.id}
											itemName={hubDisplayName(detail.data.name)}
											archived={archivedActive || !!detail.data.archived_at}
											isOwner={!!userId && detail.data.account_id === userId}
											role={role}
											viewerAccountId={userId}
											labeled
											onDeleted={() => selectSkill(null)}
										/>
									</div>
								</>
							)}
						/>
					</InlineErrorBoundary>
				)}
			</div>
		);
	}
}
