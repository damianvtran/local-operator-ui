import { Badge } from "@shared/components/ui/badge";
import { Disclosure } from "@shared/components/ui/disclosure";
import { formatNumber, t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { ExternalLink } from "lucide-react";
import { type FC, type ReactNode, useId, useState } from "react";
import type {
	TeamBridgeSecurityKind,
	TeamBridgeSecuritySeverity,
} from "../../../../shared/team-bridge-contract";
import type {
	TeamBridgeAlertFindingView,
	TeamBridgeAlertLink,
	TeamBridgeAlertSecurityView,
	TeamBridgeAlertTargetView,
} from "./team-bridge-alert-model";

/**
 * SECURITY FINDINGS inside the alert card: how many, how severe, where, and the
 * scanner's raw metadata behind a closed disclosure. Drawn only when the hub
 * sent `alert_meta.security`; every other alert card is untouched.
 *
 * WHAT IS OPEN BY DEFAULT is what someone may have to act on. Items the source
 * marked informational stay one press away, with their worst severity on the
 * trigger's line so a folded critical is never a hidden one.
 *
 * Every value is vendor text: plain text nodes only, and a link always prints
 * its host beside it (S-28, S-30, S-35).
 */

/** A list-level fold sits under a rule, or it reads as the last row's own. */
const LIST_FOLD = "border-hairline border-t pt-1.5";

const TARGETS_SHOWN = 5;
const FINDINGS_SHOWN = 3;

const SEVERITY_BADGE = {
	critical: "danger",
	high: "warning",
	medium: "info",
	low: "neutral",
	info: "neutral",
	unknown: "neutral",
} as const;

const SeverityBadge: FC<{
	severity: TeamBridgeSecuritySeverity;
	/** A resolved alert keeps the word and drops the hue, like its SEV badge. */
	resolved: boolean;
	count?: number;
	locale?: string;
}> = ({ severity, resolved, count, locale }) => (
	<Badge
		variant={resolved ? "neutral" : SEVERITY_BADGE[severity]}
		className="py-0 leading-snug"
	>
		{t("ui.teamBridge.alertSecurity.severity", { severity })}
		{count !== undefined && (
			<span className="tabular-nums">
				{" "}
				{formatNumber(count, undefined, locale)}
			</span>
		)}
	</Badge>
);

/** The app's disclosure, with its body flush under the list it continues. */
const Fold: FC<{
	show: string;
	hide: string;
	/** Names the row this belongs to, for a reader hearing the button alone. */
	target?: string;
	mark?: ReactNode;
	hook: string;
	className?: string;
	children: ReactNode;
}> = ({ show, hide, target, mark, hook, className, children }) => {
	const [open, setOpen] = useState(false);
	const label = open ? hide : show;
	return (
		<Disclosure
			open={open}
			onOpenChange={setOpen}
			className={className}
			chevron="inline"
			summary={
				<span className="flex min-w-0 flex-wrap items-center gap-x-2">
					{label}
					{!open && mark}
				</span>
			}
			triggerLabel={
				target
					? t("ui.teamBridge.alertSecurity.labelled_target", { label, target })
					: undefined
			}
			triggerData={{ "data-security-fold": hook }}
			rowClassName="w-fit max-w-full"
			triggerClassName="rounded-xs font-medium text-ink-muted text-meta hover:text-ink"
			chevronClassName="text-ink-dim"
		>
			{children}
		</Disclosure>
	);
};

/** A vendor identifier, or our own words for a missing one; linked only when
 *  the model verified a URL. Ink is inherited, so a resolved card can quiet it. */
const Identifier: FC<{
	text: string | null;
	link: TeamBridgeAlertLink | null;
	className?: string;
}> = ({ text, link, className }) => {
	const name =
		text === null ? (
			<span className={cn("text-body-sm", className)}>
				{t("ui.teamBridge.alertSecurity.target_unnamed")}
			</span>
		) : (
			<span
				dir="ltr"
				className={cn(
					"min-w-0 font-mono text-mono-sm [overflow-wrap:anywhere]",
					className,
				)}
			>
				{text}
			</span>
		);
	if (!link) return name;
	return (
		<a
			href={link.url}
			target="_blank"
			rel="noreferrer noopener"
			title={link.url}
			className="group/link inline-flex min-h-6 min-w-0 max-w-full flex-wrap items-center gap-x-1.5 rounded-xs"
		>
			<span className="min-w-0 underline decoration-control underline-offset-3 group-hover/link:decoration-ink">
				{name}
			</span>{" "}
			<span className="inline-flex min-w-0 items-center gap-1 text-ink-dim text-meta">
				<span dir="ltr" className="min-w-0 [overflow-wrap:anywhere]">
					{link.host}
				</span>
				<ExternalLink aria-hidden="true" className="size-3 shrink-0" />
			</span>
		</a>
	);
};

const FindingList: FC<{ findings: readonly TeamBridgeAlertFindingView[] }> = ({
	findings,
}) => {
	/* Bare ids (a CVE rollup) share lines; a title or a host needs its own. */
	const stacked = findings.some((finding) => finding.title || finding.link);
	return (
		<ul
			className={cn(
				"flex min-w-0",
				stacked ? "flex-col gap-y-0.5" : "flex-wrap gap-x-4",
			)}
		>
			{findings.map((finding, index) => (
				<li
					key={`${index}:${finding.id}`}
					data-security-finding=""
					className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2"
				>
					<Identifier text={finding.id} link={finding.link} />
					{finding.severity && (
						<span className="text-ink-dim text-meta">
							{t("ui.teamBridge.alertSecurity.severity", {
								severity: finding.severity,
							})}
						</span>
					)}
					{finding.title && (
						<span
							dir="auto"
							className="min-w-0 text-ink-muted text-meta [overflow-wrap:anywhere]"
						>
							{finding.title}
						</span>
					)}
				</li>
			))}
		</ul>
	);
};

const TargetRow: FC<{
	target: TeamBridgeAlertTargetView;
	resolved: boolean;
}> = ({ target, resolved }) => {
	const name = target.name ?? t("ui.teamBridge.alertSecurity.target_unnamed");
	const shown = target.findings.slice(0, FINDINGS_SHOWN);
	const more = target.findings.slice(FINDINGS_SHOWN);
	const facts: ReactNode[] = [];
	if (target.findingCount !== null)
		facts.push(
			t("ui.teamBridge.alertSecurity.count_findings", {
				count: target.findingCount,
			}),
		);
	/* Once resolved there is nothing left to act on. */
	if (target.actionable && !resolved)
		facts.push(
			<span className="font-medium text-ink">
				{t("ui.teamBridge.alertSecurity.target_actionable")}
			</span>,
		);
	if (target.reason) facts.push(<bdi>{target.reason}</bdi>);
	return (
		<li
			data-security-target={
				target.actionable === null ? "" : String(target.actionable)
			}
			className="flex min-w-0 flex-col gap-0.5 border-hairline border-t py-2 first:border-t-0 first:pt-0 last:pb-0"
		>
			<div className="flex min-w-0 items-start gap-x-2">
				<div className="flex min-w-0 flex-1">
					<Identifier
						text={target.name}
						link={target.link}
						className="font-semibold"
					/>
				</div>
				{target.severity && (
					<SeverityBadge severity={target.severity} resolved={resolved} />
				)}
			</div>
			{facts.length > 0 && (
				<p className="min-w-0 text-ink-muted text-meta tabular-nums [overflow-wrap:anywhere]">
					<Dotted items={facts} />
				</p>
			)}
			{shown.length > 0 && <FindingList findings={shown} />}
			{more.length > 0 && (
				<Fold
					hook="findings"
					show={t("ui.teamBridge.alertSecurity.show_more_findings", {
						count: more.length,
					})}
					hide={t("ui.teamBridge.alertSecurity.show_fewer")}
					target={name}
				>
					<FindingList findings={more} />
				</Fold>
			)}
			{target.informationalFindings.length > 0 && (
				<Fold
					hook="informational-findings"
					show={t("ui.teamBridge.alertSecurity.show_informational_findings", {
						count: target.informationalFindings.length,
					})}
					hide={t("ui.teamBridge.alertSecurity.hide_informational")}
					target={name}
				>
					<FindingList findings={target.informationalFindings} />
				</Fold>
			)}
		</li>
	);
};

const TargetList: FC<{
	targets: readonly TeamBridgeAlertTargetView[];
	resolved: boolean;
	labelledBy: string;
}> = ({ targets, resolved, labelledBy }) => (
	<ul aria-labelledby={labelledBy} className="flex min-w-0 flex-col">
		{targets.map((target, index) => (
			<TargetRow
				key={`${index}:${target.name}`}
				target={target}
				resolved={resolved}
			/>
		))}
	</ul>
);

/** Facts on one line, separated the way the card's count line is. */
const Dotted: FC<{ items: readonly ReactNode[] }> = ({ items }) =>
	items.map((item, index) => (
		// biome-ignore lint/suspicious/noArrayIndexKey: a fixed-order run of facts, rebuilt whole.
		<span key={index}>
			{index > 0 && " · "}
			{item}
		</span>
	));

export const TeamBridgeAlertSecurity: FC<{
	security: TeamBridgeAlertSecurityView;
	resolved: boolean;
	locale?: string;
}> = ({ security, resolved, locale }) => {
	const headingId = useId();
	const { counts, severities, targets, informationalTargets, raw } = security;
	const kind: TeamBridgeSecurityKind = security.kind;
	const shown = targets.slice(0, TARGETS_SHOWN);
	const more = targets.slice(TARGETS_SHOWN);
	const strong = resolved ? undefined : "font-medium text-ink";

	const facts: ReactNode[] = [];
	if (counts.findings !== null)
		facts.push(
			<span className={strong}>
				{t("ui.teamBridge.alertSecurity.count_findings", {
					count: counts.findings,
				})}
			</span>,
		);
	if (counts.targets !== null)
		facts.push(
			t("ui.teamBridge.alertSecurity.count_targets", {
				kind,
				count: counts.targets,
			}),
		);
	if (counts.actionable !== null)
		facts.push(
			<span className={strong}>
				{t("ui.teamBridge.alertSecurity.count_actionable", {
					count: counts.actionable,
				})}
			</span>,
		);
	if (counts.informational !== null)
		facts.push(
			t("ui.teamBridge.alertSecurity.count_informational", {
				count: counts.informational,
			}),
		);
	if (counts.unlisted !== null)
		facts.push(
			t("ui.teamBridge.alertSecurity.count_unlisted", {
				count: counts.unlisted,
			}),
		);

	/* Rows are already worst first. Only the two severities that would surprise a
	   reader who left the fold closed are worth a mark on it. */
	const worst = informationalTargets[0]?.severity;
	const foldedWorst = worst === "critical" || worst === "high" ? worst : null;

	return (
		<div
			data-alert-zone="security"
			className={cn(
				"flex min-w-0 flex-col gap-3 border-hairline border-t pt-2.5",
				resolved ? "text-ink-muted" : "text-ink",
			)}
		>
			{(resolved || facts.length > 0 || severities.length > 0) && (
				<div className="flex min-w-0 flex-col gap-1.5">
					{resolved && (
						<p
							data-security-resolved-note=""
							className="text-ink-dim text-meta"
						>
							{t("ui.teamBridge.alertSecurity.resolved_note")}
						</p>
					)}
					{facts.length > 0 && (
						<p
							data-security-counts=""
							className="min-w-0 text-ink-muted text-meta tabular-nums"
						>
							<Dotted items={facts} />
						</p>
					)}
					{severities.length > 0 && (
						<ul
							data-security-severities=""
							aria-label={t("ui.teamBridge.alertSecurity.severity_breakdown")}
							className="flex min-w-0 flex-wrap gap-1.5"
						>
							{severities.map(({ severity, count }) => (
								<li key={severity} className="flex">
									<SeverityBadge
										severity={severity}
										count={count}
										resolved={resolved}
										locale={locale}
									/>
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			{shown.length + informationalTargets.length > 0 && (
				<div className="flex min-w-0 flex-col gap-1.5">
					<p id={headingId} className="font-medium text-ink-muted text-meta">
						{t("ui.teamBridge.alertSecurity.targets_heading", { kind })}
					</p>
					{shown.length > 0 && (
						<TargetList
							targets={shown}
							resolved={resolved}
							labelledBy={headingId}
						/>
					)}
					{more.length > 0 && (
						<Fold
							hook="targets"
							className={LIST_FOLD}
							show={t("ui.teamBridge.alertSecurity.show_more_targets", {
								kind,
								count: more.length,
							})}
							hide={t("ui.teamBridge.alertSecurity.show_fewer")}
						>
							<TargetList
								targets={more}
								resolved={resolved}
								labelledBy={headingId}
							/>
						</Fold>
					)}
					{informationalTargets.length > 0 && (
						<Fold
							hook="informational-targets"
							className={LIST_FOLD}
							show={t(
								"ui.teamBridge.alertSecurity.show_informational_targets",
								{
									kind,
									count: informationalTargets.length,
								},
							)}
							hide={t("ui.teamBridge.alertSecurity.hide_informational")}
							mark={
								foldedWorst && (
									<SeverityBadge severity={foldedWorst} resolved={resolved} />
								)
							}
						>
							<TargetList
								targets={informationalTargets}
								resolved={resolved}
								labelledBy={headingId}
							/>
						</Fold>
					)}
				</div>
			)}

			{raw !== null && (
				<Fold
					hook="raw"
					show={t("ui.teamBridge.alertSecurity.raw_show")}
					hide={t("ui.teamBridge.alertSecurity.raw_hide")}
				>
					<section
						// biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls and holds nothing focusable, so the stop is how a keyboard reaches the rest.
						tabIndex={0}
						aria-label={t("ui.teamBridge.alertSecurity.raw_label")}
						data-security-raw=""
						className="max-h-[min(320px,40vh)] min-w-0 overflow-auto rounded-md border border-hairline bg-sunken p-2.5"
					>
						<pre
							dir="ltr"
							className="select-text whitespace-pre-wrap font-mono text-ink text-mono-sm [overflow-wrap:anywhere]"
						>
							{raw}
						</pre>
					</section>
				</Fold>
			)}
		</div>
	);
};
