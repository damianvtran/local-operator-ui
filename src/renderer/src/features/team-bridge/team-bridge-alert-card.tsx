import { Badge } from "@shared/components/ui/badge";
import { Button } from "@shared/components/ui/button";
import { formatTime, t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { ChevronRight, ExternalLink, ShieldCheck } from "lucide-react";
import {
	type FC,
	Fragment,
	type ReactNode,
	createContext,
	useContext,
	useId,
	useState,
} from "react";
import {
	type TeamBridgeAlertCardView,
	type TeamBridgeAlertClaimView,
	type TeamBridgeAlertResolutionView,
	type TeamBridgeAlertTone,
	shortFingerprint,
} from "./team-bridge-alert-model";
import {
	type AlertTextRun,
	parseAlertTextRuns,
} from "./team-bridge-alert-parser";
import { TeamBridgeAlertSecurity } from "./team-bridge-alert-security";
import { TeamBridgeVisualList } from "./team-bridge-visual";

/**
 * What the PAGE lends every alert card in a conversation: the two actions a
 * card can start but does not own. A row deep in the virtualized list has no
 * route to the page's dialog state or the router, and threading two callbacks
 * through every list/row prop would touch every Team Bridge story; a context
 * with absent-means-no-button keeps stories and the owner audit inert.
 */
export type TeamBridgeAlertActions = {
	/** Opens the Responder dialog for this conversation, when the reader may. */
	onResponders?: () => void;
	/** Opens the owner's pending ask (U1): the session that is waiting. */
	onReviewAsk?: (ask: { askId: string; sessionId: string }) => void;
};
export const TeamBridgeAlertActionsContext =
	createContext<TeamBridgeAlertActions>({});

/**
 * The card as a message row draws it. The hub currently reports only a
 * `waiting_approval` boolean and lease expiry, not an ask/session identity.
 * No supported local alert-to-fleet-ask correlation exists yet, so the live
 * container MUST NOT guess from the presence of an unrelated fleet ask or
 * trust a speculative server ask id. The presentational card keeps its `ask`
 * seam for a future locally verified correlation; until then no review CTA
 * appears on the live path.
 */
export const TeamBridgeAlertCardContainer: FC<{
	card: TeamBridgeAlertCardView | TeamBridgeAlertResolutionView;
	body?: ReactNode;
	locale?: string;
}> = ({ card, body, locale }) => {
	const actions = useContext(TeamBridgeAlertActionsContext);
	return (
		<TeamBridgeAlertCard
			card={card}
			body={body}
			locale={locale}
			onReviewAsk={actions.onReviewAsk}
			onResponders={actions.onResponders}
		/>
	);
};

/**
 * Inert prose renderer for alert cards (S-5, S-28, S-30, S-35).
 *
 * Emits ONLY plain text, `<strong>`, and `<code>` spans from pre-parsed
 * `AlertTextRun` slices. Never invokes CommonMark/GFM, HTML parsing, image
 * loading, or mention linkification; clickable links live exclusively in
 * Zone 6 from hub-verified HTTPS `alert_meta.links`.
 */
export const TeamBridgeAlertProse: FC<{
	runs: readonly AlertTextRun[];
	surface?: "card" | "well";
	className?: string;
}> = ({ runs, surface = "card", className }) => (
	<span dir="auto" className={cn("whitespace-pre-wrap break-words", className)}>
		{runs.map((run, index) => {
			const key = `${index}:${run.kind}`;
			if (run.kind === "strong") {
				return (
					<strong key={key} className="font-semibold text-ink">
						{run.text}
					</strong>
				);
			}
			if (run.kind === "code") {
				return (
					<code
						key={key}
						dir="ltr"
						className={cn(
							"box-decoration-clone rounded-xs px-1 py-0.5 font-mono text-ink text-mono-sm",
							surface === "well"
								? "border border-hairline bg-surface"
								: "bg-sunken",
						)}
					>
						{run.text}
					</code>
				);
			}
			return <Fragment key={key}>{run.text}</Fragment>;
		})}
	</span>
);

/**
 * THE ALERT CARD (6-zone incident triage layout; Team Integrations RFC §10
 * item 4; design D1, D2, D5; U1).
 *
 * An integration alert root renders as one card inside its message row: the
 * row keeps the app's plate, name, APP badge and clock, and the card replaces
 * the bare body. Anatomy, top to bottom:
 *   Zone 1  Triage status bar: SEV, status, optional Test, count, `ms-auto` clock
 *   Zone 2  Impact identity strip: service, monochrome env tag, location/resource
 *   Zone 3  Clean headline, optional quiet rule subtitle, concise symptom preview
 *   Zone 3s Scanner findings from `alert_meta.security`, only when the hub sent them
 *   Zone 4  Progressive disclosure toggle + `ms-auto` short fingerprint + inline well
 *   Zone 5  Fixed-height claim strip (`min-h-9`, 0px reflow across claim changes)
 *   Zone 6  Priority-ordered verified HTTPS links + Alert responder button
 *
 * A recovery reply uses the same frame with only status, its own posted time,
 * and full unclamped inert prose.
 *
 * ZERO REFLOW ON CLAIM CHANGES (D1). Zones 1-4 and 6 depend only on immutable
 * post-time alert fields and reader permissions, never on claim state. Zone 5
 * is fixed at `min-h-9 flex-nowrap` with truncated text and a `shrink-0` CTA.
 * `ClaimStatesShareOneHeight` measures 0.00px delta across all claim states.
 */

const RAIL: Record<TeamBridgeAlertTone, string> = {
	danger: "bg-danger",
	warning: "bg-warning",
	info: "bg-info",
	dim: "bg-ink-dim",
	success: "bg-success",
};
const SEVERITY_BADGE = {
	sev1: "danger",
	sev2: "warning",
	sev3: "info",
	sev4: "neutral",
	unknown: "neutral",
} as const;

export type TeamBridgeAlertCardProps = {
	card: TeamBridgeAlertCardView | TeamBridgeAlertResolutionView;
	/** Withheld body placeholder (used only when `body === null` or empty fallback). */
	body?: ReactNode;
	locale?: string;
	/** A locally correlated ask only; never derived from claim metadata. */
	ask?: { askId: string; sessionId: string } | null;
	onReviewAsk?: (ask: { askId: string; sessionId: string }) => void;
	/** Opens the Responder dialog for this channel; absent draws no button. */
	onResponders?: () => void;
	/** Initial disclosure state (used by Storybook/tests; defaults to collapsed). */
	defaultExpanded?: boolean;
};

function identityLocationParts(
	context: TeamBridgeAlertCardView["context"],
): string[] {
	const parts: string[] = [];
	if (context.cluster && context.namespace) {
		parts.push(`${context.cluster} / ${context.namespace}`);
	} else if (context.cluster) {
		parts.push(context.cluster);
	} else if (context.namespace) {
		parts.push(context.namespace);
	}
	if (context.region) {
		parts.push(context.region);
	}
	if (context.resource) {
		parts.push(
			context.resourceKind
				? `${context.resourceKind}: ${context.resource}`
				: context.resource,
		);
	}
	if (context.feature && parts.length < 2) {
		parts.push(context.feature);
	}
	if (context.team && parts.length === 0) {
		parts.push(context.team);
	}
	return parts;
}

export const TeamBridgeAlertCard: FC<TeamBridgeAlertCardProps> = ({
	card,
	body,
	locale,
	ask = null,
	onReviewAsk,
	onResponders,
	defaultExpanded = false,
}) => {
	const [expanded, setExpanded] = useState(defaultExpanded);
	const detailsId = useId();
	const root = "variant" in card ? null : card;
	const status = root?.status ?? "resolved";
	const tone = root?.tone ?? "success";

	const last = root?.lastFiredAt ? new Date(root.lastFiredAt) : null;
	const lastClock =
		last && !Number.isNaN(last.getTime())
			? formatTime(last, { hour: "numeric", minute: "2-digit" }, locale)
			: null;
	const resolvedAt = "variant" in card ? card.postedAt : card.resolvedAt;
	const resolved = resolvedAt ? new Date(resolvedAt) : null;
	const resolvedClock =
		resolved && !Number.isNaN(resolved.getTime())
			? formatTime(resolved, { hour: "numeric", minute: "2-digit" }, locale)
			: null;
	/* A resolved card ends on WHEN it resolved (design D1); that replaces the
	   last-fired clock, which the fire count and thread already carry. */
	const clockText = resolvedClock
		? t("ui.teamBridge.alerts.resolved_at", { time: resolvedClock })
		: lastClock
			? t("ui.teamBridge.alerts.last_fired", { time: lastClock })
			: null;

	const countSegments: string[] = [];
	if (root?.group) {
		countSegments.push(
			t("ui.teamBridge.alerts.group_count", {
				total: root.group.total,
				resolved: root.group.resolved,
			}),
		);
	} else if (root) {
		if (root.batchCount !== null) {
			countSegments.push(
				t("ui.teamBridge.alerts.batch_count", { count: root.batchCount }),
			);
		}
		if (root.fireCount > 1) {
			countSegments.push(
				t("ui.teamBridge.alerts.fire_count", { count: root.fireCount }),
			);
		}
	}
	const countText = countSegments.length > 0 ? countSegments.join(" · ") : null;

	const hasActions = root && (root.links.length > 0 || Boolean(onResponders));
	const severityLabel =
		root &&
		(root.severity === "unknown"
			? t("ui.teamBridge.alerts.severity_unknown")
			: t("ui.teamBridge.alerts.severity", {
					level: root.severity.slice(3),
					worst: root.group ? "yes" : "no",
				}));

	const locationParts =
		root && !root.bodyWithheld ? identityLocationParts(root.context) : [];
	const hasIdentity = Boolean(
		root &&
			!root.bodyWithheld &&
			(root.context.service ||
				root.context.environment ||
				locationParts.length > 0),
	);

	const inlineVisuals =
		root && !root.bodyWithheld ? root.visuals.slice(0, 2) : [];
	const foldedVisuals =
		root && !root.bodyWithheld ? root.visuals.slice(2, 4) : [];

	const hasExpandableDetails = Boolean(
		root &&
			!root.bodyWithheld &&
			(root.hasHiddenBody ||
				root.labels.length > 0 ||
				foldedVisuals.length > 0),
	);
	const disclosureLabel = !root
		? null
		: expanded
			? t("ui.teamBridge.alerts.details_hide")
			: foldedVisuals.length > 0
				? root.hasHiddenBody && root.labels.length > 0
					? t("ui.teamBridge.alerts.details_show_all_with_visuals", {
							labels: root.labels.length,
							visuals: foldedVisuals.length,
						})
					: root.hasHiddenBody
						? t("ui.teamBridge.alerts.details_show_body_and_visuals", {
								count: foldedVisuals.length,
							})
						: root.labels.length > 0
							? t("ui.teamBridge.alerts.details_show_labels_and_visuals", {
									labels: root.labels.length,
									visuals: foldedVisuals.length,
								})
							: t("ui.teamBridge.alerts.details_show_visuals", {
									count: foldedVisuals.length,
								})
				: root.hasHiddenBody && root.labels.length > 0
					? t("ui.teamBridge.alerts.details_show_all", {
							count: root.labels.length,
						})
					: root.labels.length > 0
						? t("ui.teamBridge.alerts.details_show_labels", {
								count: root.labels.length,
							})
						: t("ui.teamBridge.alerts.details_show_body");

	const headlineRuns =
		root && !root.bodyWithheld && root.headline
			? parseAlertTextRuns(root.headline)
			: [];
	// While expanded with hidden prose, the details well renders the complete
	// unclamped body; hide the clamped Zone 3 preview so paragraph 1 never repeats.
	const showingFullBodyInWell = Boolean(
		root &&
			expanded &&
			hasExpandableDetails &&
			root.hasHiddenBody &&
			root.fullSummaryRuns.length > 0,
	);
	const showConciseSummary = Boolean(
		root &&
			root.conciseSummaryRuns.length > 0 &&
			!showingFullBodyInWell &&
			!root.suppressRedundantSummary,
	);

	return (
		<div
			data-alert-card=""
			data-alert-variant={"variant" in card ? card.variant : undefined}
			data-alert-severity={root?.severity}
			data-alert-status={status}
			data-alert-claim={root?.claim.kind}
			data-alert-group={root?.group ? "" : undefined}
			data-alert-expanded={root && expanded ? "" : undefined}
			className="relative mt-1 flex min-w-0 max-w-[640px] overflow-hidden rounded-md border border-hairline bg-surface"
		>
			<span
				aria-hidden="true"
				data-alert-rail={tone}
				className={cn("w-[3px] shrink-0", RAIL[tone])}
			/>
			<div className="@container/alert-card flex min-w-0 flex-1 flex-col gap-2 px-3 py-2.5">
				{/* Zone 1: Triage Status Bar */}
				<div
					data-alert-line="A"
					className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-ink-muted text-meta"
				>
					{/* Resolved: the SEV badge drops to neutral (design D4) - its text
					    keeps the history, the rail and Resolved badge carry the state,
					    and a column of recovered SEV1s stops reading as live ones. */}
					{root && (
						<Badge
							variant={
								status === "resolved"
									? "neutral"
									: SEVERITY_BADGE[root.severity]
							}
							className="py-0 leading-snug"
						>
							{severityLabel}
						</Badge>
					)}
					<Badge
						variant={status === "resolved" ? "success" : "outline"}
						className="py-0 leading-snug"
					>
						{t("ui.teamBridge.alerts.status", { status })}
					</Badge>
					{root?.isTest && (
						<Badge variant="neutral" className="py-0 leading-snug">
							{t("ui.teamBridge.alerts.test_badge")}
						</Badge>
					)}
					{countText && (
						<span data-alert-count="" className="tabular-nums">
							{countText}
						</span>
					)}
					{/* The clock never truncates: the time is the on-call value. */}
					{clockText && (
						<span
							data-alert-clock={resolvedClock ? "resolved" : "last"}
							className="ms-auto shrink-0 whitespace-nowrap tabular-nums"
						>
							{clockText}
						</span>
					)}
				</div>

				{/* Zone 2: Impact Identity Strip (omitted when no scope fields exist) */}
				{root && hasIdentity && (
					<div
						data-alert-zone="identity"
						className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-hairline border-b pb-2"
					>
						{root.context.service && (
							<span
								data-alert-service=""
								dir="ltr"
								title={root.context.service}
								className="min-w-0 max-w-full truncate font-mono font-semibold text-ink text-mono-sm"
							>
								{root.context.service}
							</span>
						)}
						{root.context.environment && (
							<span
								data-alert-env={root.isProd ? "prod" : "non-prod"}
								dir="ltr"
								className={cn(
									"shrink-0 rounded-xs border px-1.5 py-0.5 font-mono text-mono-sm leading-none",
									root.isProd
										? "border-control bg-sunken font-medium text-ink"
										: "border-hairline bg-transparent text-ink-muted",
								)}
							>
								{root.context.environment}
							</span>
						)}
						{locationParts.length > 0 && (
							<span
								data-alert-location=""
								dir="ltr"
								className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-ink-muted text-mono-sm"
							>
								{locationParts.map((part, index) => (
									<span
										key={`${index}:${part}`}
										title={part}
										className="min-w-0 max-w-full truncate"
									>
										{part}
									</span>
								))}
							</span>
						)}
					</div>
				)}

				{/* Zone 3: Clean Headline & Concise Symptom (or withheld / resolution prose) */}
				{root ? (
					root.bodyWithheld ? (
						<div data-alert-zone="body" className="min-w-0">
							{body}
						</div>
					) : headlineRuns.length > 0 ||
						root.ruleSubtitle ||
						root.conciseSummaryRuns.length > 0 ? (
						(headlineRuns.length > 0 ||
							root.ruleSubtitle ||
							showConciseSummary) && (
							<div
								data-alert-zone="body"
								className="flex min-w-0 flex-col gap-1"
							>
								{headlineRuns.length > 0 && (
									<div
										data-alert-headline=""
										className="min-w-0 break-words font-semibold text-body-sm text-ink leading-snug"
									>
										<TeamBridgeAlertProse runs={headlineRuns} />
									</div>
								)}
								{root.ruleSubtitle && (
									<div
										data-alert-rule=""
										dir="ltr"
										title={root.ruleSubtitle}
										className="min-w-0 truncate font-mono text-ink-dim text-meta-sm"
									>
										{root.ruleSubtitle}
									</div>
								)}
								{showConciseSummary && (
									<div
										data-alert-summary=""
										className={cn(
											"min-w-0 text-body-sm text-ink-muted leading-snug",
											// Never clamp when no disclosure toggle exists (or while
											// expanded on a labels-only card) so prose is never
											// silently clipped without an expand control.
											hasExpandableDetails &&
												!expanded &&
												(status === "resolved"
													? "line-clamp-2"
													: "line-clamp-3"),
										)}
									>
										<TeamBridgeAlertProse runs={root.conciseSummaryRuns} />
									</div>
								)}
							</div>
						)
					) : body ? (
						<div data-alert-zone="body" className="min-w-0">
							{body}
						</div>
					) : null
				) : (
					<div
						data-alert-zone="body"
						className="min-w-0 text-body-sm text-ink leading-snug"
					>
						{"variant" in card && card.runs.length > 0 ? (
							<TeamBridgeAlertProse runs={card.runs} />
						) : (
							body
						)}
					</div>
				)}

				{/* Zone 3s: Scanner findings (counts, severities, targets, raw metadata) */}
				{root?.security && (
					<TeamBridgeAlertSecurity
						security={root.security}
						resolved={status === "resolved"}
						locale={locale}
					/>
				)}

				{/* Zone 3.5: Structured / Extracted Visuals (max 2 inline on bg-surface) */}
				{root && inlineVisuals.length > 0 && (
					<div
						data-alert-zone="visuals"
						className="mt-1 min-w-0 border-hairline border-t pt-3 pb-1"
					>
						<TeamBridgeVisualList
							visuals={inlineVisuals}
							status={status}
							locale={locale}
						/>
					</div>
				)}

				{/* Zone 4: Progressive Disclosure Bar & Expandable Inline Well */}
				{root && (hasExpandableDetails || root.fingerprint) && (
					<div className="flex min-w-0 flex-col gap-2">
						<div
							data-alert-line="D"
							className={cn(
								"flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1",
								hasExpandableDetails ? "min-h-6" : "min-h-4",
							)}
						>
							{hasExpandableDetails && disclosureLabel && (
								<button
									type="button"
									aria-expanded={expanded}
									aria-controls={detailsId}
									data-alert-details-toggle=""
									onClick={() => setExpanded((open) => !open)}
									className="-ms-1 inline-flex min-h-6 max-w-full items-center gap-1 rounded-xs px-1 font-medium text-ink-muted text-meta transition-colors duration-fast hover:bg-accent-wash hover:text-ink active:bg-accent-wash active:text-accent focus-visible:outline-offset-1!"
								>
									<ChevronRight
										aria-hidden="true"
										className={cn(
											"size-3.5 shrink-0 transition-transform duration-fast motion-reduce:transition-none",
											expanded ? "rotate-90" : "rtl:rotate-180",
										)}
									/>
									<span className="truncate">{disclosureLabel}</span>
								</button>
							)}
							{/* The bare monospace id, named by its tooltip and accessible
							    name rather than a visible "id" prefix: the prefix was an
							    untranslatable English stub in every locale (review R2) and
							    cost width at 320px (design D2). Keep `ms-auto` on the outer
							    document-direction flex item and `dir="ltr"` on the inner
							    glyph span so RTL aligns flush to the trailing edge. */}
							{root.fingerprint && (
								<span
									data-alert-fingerprint=""
									className="ms-auto shrink-0 whitespace-nowrap font-mono text-ink-dim text-meta-sm"
									title={t("ui.teamBridge.alerts.fingerprint_title", {
										id: root.fingerprint,
									})}
								>
									<span dir="ltr" aria-hidden="true">
										{shortFingerprint(root.fingerprint)}
									</span>
									<span className="sr-only">
										{t("ui.teamBridge.alerts.fingerprint_title", {
											id: root.fingerprint,
										})}
									</span>
								</span>
							)}
						</div>

						{expanded && hasExpandableDetails && (
							<div
								id={detailsId}
								data-alert-details-well=""
								className="@container flex w-full min-w-0 flex-col gap-2.5 rounded-sm border border-hairline bg-sunken p-2.5"
							>
								{root.hasHiddenBody && root.fullSummaryRuns.length > 0 && (
									<div
										data-alert-full-body=""
										className="min-w-0 text-body-sm text-ink leading-relaxed"
									>
										<TeamBridgeAlertProse
											runs={root.fullSummaryRuns}
											surface="well"
										/>
									</div>
								)}
								{foldedVisuals.length > 0 && (
									<section
										aria-label={t(
											"ui.teamBridge.alerts.visual.extra_visuals_heading",
											{ count: foldedVisuals.length },
										)}
										data-alert-folded-visuals=""
										className="min-w-0 rounded-sm border border-hairline bg-surface p-2.5"
									>
										<TeamBridgeVisualList
											visuals={foldedVisuals}
											status={status}
											locale={locale}
										/>
									</section>
								)}
								{(root.labels.length > 0 || root.fingerprint) && (
									<dl
										data-alert-labels-grid=""
										className={cn(
											"grid min-w-0 grid-cols-1 items-baseline gap-x-3 gap-y-0.5 font-mono text-mono-sm [&>dt:not(:first-child)]:mt-1.5 @[24rem]:grid-cols-[auto_minmax(0,1fr)] @[24rem]:gap-y-1 @[24rem]:[&>dt:not(:first-child)]:mt-0",
											((root.hasHiddenBody &&
												root.fullSummaryRuns.length > 0) ||
												foldedVisuals.length > 0) &&
												"border-hairline border-t pt-2",
										)}
									>
										{root.labels.map((label, index) => (
											<Fragment
												key={`${index}:${label.key}\u0000${label.value}`}
											>
												<dt dir="ltr" className="truncate text-ink-dim">
													{label.key}
												</dt>
												<dd dir="ltr" className="min-w-0 break-all text-ink">
													{label.value}
												</dd>
											</Fragment>
										))}
										{root.fingerprint && (
											<Fragment>
												<dt className="truncate font-sans text-ink-dim text-meta-sm">
													{t("ui.teamBridge.alerts.incident_id_label")}
												</dt>
												<dd
													data-alert-full-fingerprint=""
													dir="ltr"
													className="min-w-0 break-all text-ink"
												>
													{root.fingerprint}
												</dd>
											</Fragment>
										)}
									</dl>
								)}
							</div>
						)}
					</div>
				)}

				{/* Zone 5: Fixed-Height Claim Strip (D1: 0px reflow across claim states) */}
				{root && (
					<ClaimStrip
						claim={root.claim}
						status={status}
						ask={ask}
						onReviewAsk={onReviewAsk}
					/>
				)}

				{/* Zone 6: Verified Action Footer (drawn only when non-empty, D3) */}
				{hasActions && (
					<div
						data-alert-actions=""
						className="flex min-h-7 min-w-0 flex-wrap items-center gap-1"
					>
						{root.links.map((link) => (
							<Button
								key={link.url}
								asChild
								variant="ghost"
								size="sm"
								className="min-w-0 max-w-full"
							>
								<a
									href={link.url}
									target="_blank"
									rel="noreferrer noopener"
									title={link.url}
								>
									<span className="truncate">
										{link.label
											? t("ui.teamBridge.alerts.open_labelled", {
													label: link.label,
													host: link.host,
												})
											: t("ui.teamBridge.alerts.open_on", { host: link.host })}
									</span>
									<ExternalLink aria-hidden="true" />
								</a>
							</Button>
						))}
						{onResponders && (
							<Button
								variant="ghost"
								size="sm"
								className="ms-auto shrink-0"
								onClick={onResponders}
							>
								<ShieldCheck aria-hidden="true" />
								{t("ui.teamBridge.alerts.responders")}
							</Button>
						)}
					</div>
				)}
			</div>
		</div>
	);
};

const CLAIM_GROUND = {
	unreported: "bg-sunken",
	unclaimed: "bg-sunken",
	claimed: "bg-sunken",
	waiting: "bg-warning-wash",
	escalated: "bg-danger-wash",
} as const;
const CLAIM_DOT = {
	unreported: "bg-ink-dim",
	unclaimed: "bg-ink-dim",
	claimed: "bg-success",
	waiting: "bg-warning",
	escalated: "bg-danger",
} as const;

const ClaimStrip: FC<{
	claim: TeamBridgeAlertClaimView;
	status: TeamBridgeAlertCardView["status"];
	ask: { askId: string; sessionId: string } | null;
	onReviewAsk?: (ask: { askId: string; sessionId: string }) => void;
}> = ({ claim, status, ask, onReviewAsk }) => {
	let text: string;
	if (claim.kind === "unreported") {
		text =
			status === "resolved"
				? t("ui.teamBridge.alerts.claim.resolved_unreported")
				: t("ui.teamBridge.alerts.claim.unreported");
	} else if (claim.kind === "unclaimed") {
		text =
			status === "resolved"
				? t("ui.teamBridge.alerts.claim.resolved_unclaimed")
				: t("ui.teamBridge.alerts.claim.unclaimed");
	} else {
		const who = claim.holder
			? claim.owner
				? t("ui.teamBridge.alerts.claim.holder_for_owner", {
						holder: claim.holder,
						owner: claim.owner,
					})
				: claim.holder
			: t("ui.teamBridge.alerts.claim.holder_unknown");
		text = t("ui.teamBridge.alerts.claim.taken_by", {
			state: claim.kind,
			who,
		});
	}
	return (
		<div
			data-alert-claim-strip={claim.kind}
			className={cn(
				"flex min-h-9 min-w-0 flex-nowrap items-center gap-2 rounded-sm px-2.5 text-ink text-meta",
				CLAIM_GROUND[claim.kind],
			)}
		>
			<span
				aria-hidden="true"
				className={cn("size-2 shrink-0 rounded-full", CLAIM_DOT[claim.kind])}
			/>
			<span className="min-w-0 flex-1 truncate" title={text}>
				{text}
			</span>
			{ask && onReviewAsk && (
				<Button
					variant="primary"
					size="sm"
					className="shrink-0"
					onClick={() => onReviewAsk(ask)}
				>
					{t("ui.teamBridge.alerts.review_ask")}
				</Button>
			)}
		</div>
	);
};
