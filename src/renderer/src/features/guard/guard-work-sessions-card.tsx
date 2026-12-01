/**
 * Settings → Radient account → Radient Guard → Work sessions (C4 Addendum §4).
 *
 * PRESENTATIONAL CARD + MODALS. Kept free of hooks/queries so Storybook and the
 * DOM suite can drive every state directly (empty, teams selected, team picker
 * groups, pausing/paused/retry, deliberate report dialog, and report blocked
 * when Guard is stopped). `GuardOrgWorkSessions` in `guard-settings-section.tsx`
 * wires this card to the live desktop hooks.
 *
 * SAFETY & FOCUS INVARIANTS
 * - Untrusted org and team names are rendered inside `<bdi>` (via `OrgText` /
 *   `TeamNamesText`) so RTL/LTR marks or admin-authored strings never reorder
 *   surrounding sentences.
 * - Both modals return focus to their invoking button on save/send/cancel/Esc.
 * - One polite live region (`data-testid="guard-work-live-region"`) announces
 *   status changes (teams saved, paused, resumed, retry needed, report sent).
 * - Send a report is physically separate from Resume sharing, works during Work
 *   Pause, is blocked when Guard sharing is stopped, and accepts ONLY the closed
 *   report kind enum — zero session prefills or free-text fields.
 */

import {
	Alert,
	Button,
	Checkbox,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Label,
	RadioGroup,
	RadioGroupItem,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type FC,
	Fragment,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import type { GuardOrg } from "../../../../shared/guard-status";
import {
	GUARD_REPORT_KINDS,
	type GuardReportKind,
	type GuardWorkScope,
	type GuardWorkTeam,
	canSelectWorkTeam,
	isGuardOrgSharing,
	isTeamAssignedToOtherOrg,
	needsReselectCount,
	partitionWorkScopeTeams,
	selectedWorkTeams,
} from "../../../../shared/guard-work-scope";
import {
	useGuardWorkScope,
	usePauseGuardWork,
	useResumeGuardWork,
	useSaveGuardWorkTeams,
	useSendGuardReport,
} from "./guard-hooks";
import { ORG_MARK, plainOrgText } from "./guard-org-mark";
import { OrgText } from "./guard-org-text";

export type GuardWorkPausePhase = "idle" | "pausing" | "retry";

export type GuardWorkSessionsCardProps = {
	orgName: string;
	scope: GuardWorkScope;
	/** Guard itself is stopped/revoked (not merely Work Pause). Blocks deliberate reports. */
	guardStopped?: boolean;
	pausePhase?: GuardWorkPausePhase;
	resuming?: boolean;
	resumeFailed?: boolean;
	savingTeams?: boolean;
	saveTeamsFailed?: boolean;
	sendingReport?: boolean;
	reportSent?: boolean;
	reportFailed?: boolean;
	/** Message spoken by the card's single polite live region. */
	announcement?: string;
	/** Open Team Picker on initial render (for Storybook and deterministic tests). */
	initialPickerOpen?: boolean;
	/** Open Send a report dialog on initial render (for Storybook and deterministic tests). */
	initialReportOpen?: boolean;
	onSaveTeams: (teamIds: string[]) => Promise<boolean> | boolean;
	onPause: () => void;
	onResume: () => void;
	onSendReport: (kind: GuardReportKind) => Promise<boolean> | boolean;
};

/** Render a comma-separated list of untrusted team names inside a sentence slot, each isolated in `<bdi>`. */
const SummaryWithTeamNames: FC<{
	text: string;
	teams: readonly GuardWorkTeam[];
}> = ({ text, teams }) => {
	const parts = text.split(ORG_MARK);
	return (
		<>
			{parts.map((part, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: positional sentence pieces around a single marker.
				<Fragment key={index}>
					{index > 0 ? (
						<span>
							{teams.map((team, teamIndex) => (
								<Fragment key={team.id}>
									{teamIndex > 0 ? ", " : null}
									<bdi>{team.name}</bdi>
								</Fragment>
							))}
						</span>
					) : null}
					{part}
				</Fragment>
			))}
		</>
	);
};

function reportKindLabel(kind: GuardReportKind): string {
	switch (kind) {
		case "credential_exposure":
			return t("ui.guard.report_kind_credential_exposure");
		case "excessive_guardrail":
			return t("ui.guard.report_kind_excessive_guardrail");
		case "other":
			return t("ui.guard.report_kind_other");
	}
}

const TeamPickerSection: FC<{
	heading: string;
	note?: string;
	teams: readonly GuardWorkTeam[];
	tenantId: string;
	draftIds: ReadonlySet<string>;
	disabled: boolean;
	sectionTestId: string;
	idPrefix: string;
	onToggle: (teamId: string, checked: boolean) => void;
}> = ({
	heading,
	note,
	teams,
	tenantId,
	draftIds,
	disabled,
	sectionTestId,
	idPrefix,
	onToggle,
}) => {
	if (teams.length === 0) return null;
	return (
		<section
			data-testid={sectionTestId}
			className="flex flex-col gap-1.5 border-hairline border-t pt-3 first:border-t-0 first:pt-0"
		>
			<h4 className="font-medium text-ink text-meta">{heading}</h4>
			{note ? <p className="text-ink-dim text-meta">{note}</p> : null}
			<ul className="flex flex-col gap-1.5">
				{teams.map((team) => {
					const assignedElsewhere = isTeamAssignedToOtherOrg(team, tenantId);
					const selectable = canSelectWorkTeam(team, tenantId);
					const checked = selectable && draftIds.has(team.id);
					const checkboxId = `${idPrefix}-${team.id}`;
					return (
						<li
							key={team.id}
							data-testid="guard-work-team-row"
							data-team-id={team.id}
							className="flex items-start gap-2.5 rounded-sm px-1 py-1"
						>
							<Checkbox
								id={checkboxId}
								checked={checked}
								disabled={disabled || !selectable}
								className="mt-0.5"
								data-testid={`guard-work-team-checkbox-${team.id}`}
								onCheckedChange={(next) => onToggle(team.id, next === true)}
							/>
							<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words">
								<Label
									htmlFor={checkboxId}
									className={cn(
										"text-body-sm",
										selectable ? "text-ink" : "text-ink-disabled",
									)}
								>
									<bdi>{team.name}</bdi>
								</Label>
								{assignedElsewhere ? (
									<p
										className="text-ink-dim text-meta"
										data-testid={`guard-work-team-assigned-elsewhere-${team.id}`}
									>
										{t("ui.guard.work_picker_assigned_elsewhere")}
									</p>
								) : null}
							</div>
						</li>
					);
				})}
			</ul>
		</section>
	);
};

export const GuardWorkSessionsCard: FC<GuardWorkSessionsCardProps> = ({
	orgName,
	scope,
	guardStopped = false,
	pausePhase = "idle",
	resuming = false,
	resumeFailed = false,
	savingTeams = false,
	saveTeamsFailed = false,
	sendingReport = false,
	reportSent = false,
	reportFailed = false,
	announcement = "",
	initialPickerOpen = false,
	initialReportOpen = false,
	onSaveTeams,
	onPause,
	onResume,
	onSendReport,
}) => {
	useI18nLocale();
	const idPrefix = useId();
	const [pickerOpen, setPickerOpen] = useState(initialPickerOpen);
	const [reportOpen, setReportOpen] = useState(initialReportOpen);
	const [draftIds, setDraftIds] = useState<Set<string>>(
		() => new Set(scope.selected_team_ids),
	);
	const [reportKind, setReportKind] = useState<GuardReportKind | "">("");

	const pickerOpenerRef = useRef<HTMLButtonElement | null>(null);
	const reportOpenerRef = useRef<HTMLButtonElement | null>(null);

	// Sync picker draft selection whenever the picker opens from current scope.
	useEffect(() => {
		if (!pickerOpen) return;
		const validSelected = scope.selected_team_ids.filter((id) => {
			const team = scope.teams.find((item) => item.id === id);
			return !team || canSelectWorkTeam(team, scope.tenant_id);
		});
		setDraftIds(new Set(validSelected));
	}, [pickerOpen, scope.selected_team_ids, scope.teams, scope.tenant_id]);

	const selected = selectedWorkTeams(scope);
	const reselectCount = needsReselectCount(scope);
	const groups = partitionWorkScopeTeams(scope);
	const isPausing = pausePhase === "pausing";
	const isPauseRetry = pausePhase === "retry";

	const handleToggleTeam = (teamId: string, checked: boolean) => {
		setDraftIds((prev) => {
			const next = new Set(prev);
			if (checked) next.add(teamId);
			else next.delete(teamId);
			return next;
		});
	};

	const handleSaveTeams = async () => {
		const ordered = scope.teams
			.filter(
				(team) =>
					canSelectWorkTeam(team, scope.tenant_id) && draftIds.has(team.id),
			)
			.map((team) => team.id);
		const result = await onSaveTeams(ordered);
		if (result !== false) {
			setPickerOpen(false);
		}
	};

	const handleSubmitReport = async () => {
		if (!reportKind || guardStopped) return;
		const result = await onSendReport(reportKind);
		if (result !== false) {
			setReportOpen(false);
			setReportKind("");
		}
	};

	let pauseStatusNode: ReactNode;
	let pauseActionNode: ReactNode;
	if (isPausing) {
		pauseStatusNode = (
			<p
				className="text-body-sm text-ink-muted"
				data-testid="guard-work-pause-status"
				data-pause-state="pausing"
			>
				{t("ui.guard.work_status_pausing")}
			</p>
		);
		pauseActionNode = (
			<Button
				variant="secondary"
				size="sm"
				disabled
				data-testid="guard-work-pause-btn"
			>
				{t("ui.guard.work_button_pause")}
			</Button>
		);
	} else if (isPauseRetry) {
		pauseStatusNode = (
			<p
				className="text-body-sm text-ink"
				data-testid="guard-work-pause-status"
				data-pause-state="retry"
			>
				{t("ui.guard.work_status_pause_retry")}
			</p>
		);
		pauseActionNode = (
			<Button
				variant="secondary"
				size="sm"
				data-testid="guard-work-pause-retry-btn"
				onClick={onPause}
			>
				{t("ui.guard.work_button_retry")}
			</Button>
		);
	} else if (scope.paused) {
		pauseStatusNode = (
			<p
				className="text-body-sm text-ink"
				data-testid="guard-work-pause-status"
				data-pause-state="paused"
			>
				{t("ui.guard.work_status_paused")}
			</p>
		);
		pauseActionNode = (
			<Button
				variant="secondary"
				size="sm"
				disabled={resuming}
				data-testid="guard-work-resume-btn"
				onClick={onResume}
			>
				{resuming
					? t("ui.guard.screen_working")
					: t("ui.guard.work_button_resume")}
			</Button>
		);
	} else {
		pauseStatusNode = (
			<p
				className="text-body-sm text-ink-muted"
				data-testid="guard-work-pause-status"
				data-pause-state="active"
			>
				{t("ui.guard.work_status_active")}
			</p>
		);
		pauseActionNode = (
			<Button
				variant="secondary"
				size="sm"
				data-testid="guard-work-pause-btn"
				onClick={onPause}
			>
				{t("ui.guard.work_button_pause")}
			</Button>
		);
	}

	return (
		<div
			data-testid="guard-work-sessions-card"
			data-tenant={scope.tenant_id}
			className="flex flex-col gap-3 rounded-sm border border-hairline bg-surface p-3"
		>
			{/* Single polite live region for all status announcements in this card. */}
			<output
				aria-live="polite"
				data-testid="guard-work-live-region"
				className="sr-only"
			>
				{announcement}
			</output>

			{/* Work sessions summary + Choose teams / Edit */}
			<div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
				<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words">
					<p className="text-body-sm text-ink" data-testid="guard-work-summary">
						{selected.length === 0 ? (
							t("ui.guard.work_summary_none")
						) : (
							<SummaryWithTeamNames
								text={t("ui.guard.work_summary_selected", {
									count: selected.length,
									names: ORG_MARK,
								})}
								teams={selected}
							/>
						)}
					</p>
					{reselectCount > 0 ? (
						<p
							className="text-ink-dim text-meta"
							data-testid="guard-work-reselect-hint"
						>
							{t("ui.guard.work_needs_reselect_hint", {
								count: reselectCount,
							})}
						</p>
					) : null}
				</div>
				<Button
					ref={pickerOpenerRef}
					variant="secondary"
					size="sm"
					data-testid="guard-work-teams-trigger"
					onClick={() => setPickerOpen(true)}
				>
					{selected.length === 0
						? t("ui.guard.work_choose_teams")
						: t("ui.guard.work_edit_teams")}
				</Button>
			</div>

			{/* Work Pause / Resume row */}
			<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-hairline border-t pt-2.5">
				<div className="min-w-0 flex-1 break-words">{pauseStatusNode}</div>
				<div className="flex shrink-0 items-center gap-2">
					{pauseActionNode}
				</div>
			</div>

			{resumeFailed ? (
				<Alert
					variant="warning"
					role="alert"
					data-testid="guard-work-resume-failed"
				>
					{t("ui.guard.screen_failed")}
				</Alert>
			) : null}

			{/* Honest disclosure copy */}
			<p className="text-ink-dim text-meta" data-testid="guard-work-disclosure">
				{t("ui.guard.work_disclosure")}
			</p>

			{/* Separate deliberate Send a report action (works during Work Pause, blocked when Guard is Stopped). */}
			<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-hairline border-t pt-2.5">
				<div className="min-w-0 flex-1 break-words">
					{guardStopped ? (
						<p
							className="text-ink-dim text-meta"
							data-testid="guard-report-blocked"
						>
							{t("ui.guard.report_blocked_stopped")}
						</p>
					) : reportSent ? (
						<p
							className="text-ink-dim text-meta"
							data-testid="guard-report-sent"
						>
							<OrgText
								text={t("ui.guard.report_sent", { org: ORG_MARK })}
								org={orgName}
							/>
						</p>
					) : null}
				</div>
				<Button
					ref={reportOpenerRef}
					variant="secondary"
					size="sm"
					disabled={guardStopped}
					data-testid="guard-report-trigger"
					onClick={() => {
						setReportKind("");
						setReportOpen(true);
					}}
				>
					{t("ui.guard.report_button")}
				</Button>
			</div>

			{/* Team Picker dialog */}
			<Dialog
				open={pickerOpen}
				onOpenChange={(next) => {
					if (!next && !savingTeams) setPickerOpen(false);
				}}
			>
				<DialogContent
					data-testid="guard-work-team-picker-dialog"
					className="w-full max-w-[480px]"
					showClose={false}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						pickerOpenerRef.current?.focus();
					}}
				>
					<DialogHeader>
						<DialogTitle>
							<OrgText
								text={t("ui.guard.work_picker_title", { org: ORG_MARK })}
								org={orgName}
							/>
						</DialogTitle>
						<DialogDescription>
							{t("ui.guard.work_picker_description")}
						</DialogDescription>
					</DialogHeader>

					<div className="flex max-h-[50vh] flex-col gap-3 overflow-y-auto py-1">
						{scope.teams.length === 0 ? (
							<p
								className="text-body-sm text-ink-muted"
								data-testid="guard-work-picker-empty"
							>
								{t("ui.guard.work_picker_empty")}
							</p>
						) : (
							<>
								<TeamPickerSection
									heading={t("ui.guard.work_picker_group_org")}
									teams={groups.orgTeams}
									tenantId={scope.tenant_id}
									draftIds={draftIds}
									disabled={savingTeams}
									sectionTestId="guard-work-group-org"
									idPrefix={`${idPrefix}-org`}
									onToggle={handleToggleTeam}
								/>
								<TeamPickerSection
									heading={t("ui.guard.work_picker_group_local_confirmed")}
									teams={groups.localConfirmed}
									tenantId={scope.tenant_id}
									draftIds={draftIds}
									disabled={savingTeams}
									sectionTestId="guard-work-group-local-confirmed"
									idPrefix={`${idPrefix}-confirmed`}
									onToggle={handleToggleTeam}
								/>
								<TeamPickerSection
									heading={t("ui.guard.work_picker_group_needs_reselect")}
									note={t("ui.guard.work_picker_group_needs_reselect_note")}
									teams={groups.needsReselect}
									tenantId={scope.tenant_id}
									draftIds={draftIds}
									disabled={savingTeams}
									sectionTestId="guard-work-group-needs-reselect"
									idPrefix={`${idPrefix}-reselect`}
									onToggle={handleToggleTeam}
								/>
								<TeamPickerSection
									heading={t("ui.guard.work_picker_group_local_unassigned")}
									teams={groups.localUnassigned}
									tenantId={scope.tenant_id}
									draftIds={draftIds}
									disabled={savingTeams}
									sectionTestId="guard-work-group-local-unassigned"
									idPrefix={`${idPrefix}-unassigned`}
									onToggle={handleToggleTeam}
								/>
							</>
						)}
					</div>

					{saveTeamsFailed ? (
						<Alert
							variant="warning"
							role="alert"
							data-testid="guard-work-save-failed"
						>
							{t("ui.guard.screen_failed")}
						</Alert>
					) : null}

					<DialogFooter>
						<Button
							variant="secondary"
							disabled={savingTeams}
							data-testid="guard-work-picker-cancel"
							onClick={() => setPickerOpen(false)}
						>
							{t("ui.guard.button_cancel")}
						</Button>
						<Button
							variant="primary"
							disabled={savingTeams}
							data-testid="guard-work-picker-save"
							onClick={() => void handleSaveTeams()}
						>
							{savingTeams
								? t("ui.guard.screen_working")
								: t("ui.guard.work_picker_save")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* Deliberate Send a report dialog (closed enum only; zero session prefills) */}
			<Dialog
				open={reportOpen && !guardStopped}
				onOpenChange={(next) => {
					if (!next && !sendingReport) {
						setReportOpen(false);
						setReportKind("");
					}
				}}
			>
				<DialogContent
					data-testid="guard-report-dialog"
					className="w-full max-w-[440px]"
					showClose={false}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						reportOpenerRef.current?.focus();
					}}
				>
					<DialogHeader>
						<DialogTitle>
							<OrgText
								text={t("ui.guard.report_dialog_title", { org: ORG_MARK })}
								org={orgName}
							/>
						</DialogTitle>
						<DialogDescription>
							{t("ui.guard.report_dialog_description")}
						</DialogDescription>
					</DialogHeader>

					<RadioGroup
						value={reportKind}
						onValueChange={(value) => setReportKind(value as GuardReportKind)}
						className="gap-1.5 py-1"
						data-testid="guard-report-kind-group"
					>
						{GUARD_REPORT_KINDS.map((kind) => {
							const radioId = `${idPrefix}-${kind}`;
							return (
								<Label
									key={kind}
									htmlFor={radioId}
									className="group/row flex cursor-pointer items-center gap-2.5 rounded-sm px-2 py-2 text-body-sm text-ink transition-colors duration-fast ease-out-quart hover:bg-row-hover"
								>
									<RadioGroupItem
										id={radioId}
										value={kind}
										disabled={sendingReport}
										className="group-hover/row:border-ink-muted"
										data-testid={`guard-report-kind-${kind}`}
									/>
									<span>{reportKindLabel(kind)}</span>
								</Label>
							);
						})}
					</RadioGroup>

					{reportFailed ? (
						<Alert
							variant="warning"
							role="alert"
							data-testid="guard-report-failed"
						>
							{t("ui.guard.report_failed")}
						</Alert>
					) : null}

					<DialogFooter>
						<Button
							variant="secondary"
							disabled={sendingReport}
							data-testid="guard-report-cancel"
							onClick={() => {
								setReportOpen(false);
								setReportKind("");
							}}
						>
							{t("ui.guard.button_cancel")}
						</Button>
						<Button
							variant="primary"
							disabled={!reportKind || sendingReport}
							data-testid="guard-report-submit"
							onClick={() => void handleSubmitReport()}
						>
							{sendingReport
								? t("ui.guard.screen_working")
								: t("ui.guard.report_submit")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
};

/**
 * Live C4 work-sessions controller for one active/sharing Guard org.
 * Renders nothing when the backend predates `/v1/desktop/guard/work-scope`
 * (404 degrades to `null`) or reports `available: false`.
 */
export const GuardOrgWorkSessions: FC<{ org: GuardOrg }> = ({ org }) => {
	const sharing = isGuardOrgSharing(org);
	const workScope = useGuardWorkScope(org.tenant, { enabled: sharing });
	const saveTeams = useSaveGuardWorkTeams();
	const pauseWork = usePauseGuardWork();
	const resumeWork = useResumeGuardWork();
	const sendReport = useSendGuardReport();

	const [pausePhase, setPausePhase] = useState<GuardWorkPausePhase>("idle");
	const [resumeFailed, setResumeFailed] = useState(false);
	const [saveTeamsFailed, setSaveTeamsFailed] = useState(false);
	const [reportSent, setReportSent] = useState(false);
	const [reportFailed, setReportFailed] = useState(false);
	const [announcement, setAnnouncement] = useState("");
	const pauseLatch = useRef(false);
	const resumeLatch = useRef(false);

	if (!sharing || !workScope.data || !workScope.data.available) return null;

	const handlePause = () => {
		if (pauseLatch.current) return;
		pauseLatch.current = true;
		setResumeFailed(false);
		setPausePhase("pausing");
		void pauseWork
			.mutateAsync(org.tenant)
			.then((ack) => {
				if (ack.paused === false) {
					setPausePhase("retry");
					setAnnouncement(t("ui.guard.work_status_pause_retry"));
					return;
				}
				setPausePhase("idle");
				setAnnouncement(t("ui.guard.work_paused_announced"));
			})
			.catch(() => {
				setPausePhase("retry");
				setAnnouncement(t("ui.guard.work_status_pause_retry"));
			})
			.finally(() => {
				pauseLatch.current = false;
			});
	};

	const handleResume = () => {
		if (resumeLatch.current) return;
		resumeLatch.current = true;
		setResumeFailed(false);
		void resumeWork
			.mutateAsync(org.tenant)
			.then(() => {
				setPausePhase("idle");
				setAnnouncement(t("ui.guard.work_resumed_announced"));
			})
			.catch(() => {
				setResumeFailed(true);
				setAnnouncement(t("ui.guard.screen_failed"));
			})
			.finally(() => {
				resumeLatch.current = false;
			});
	};

	const handleSaveTeams = async (teamIds: string[]): Promise<boolean> => {
		setSaveTeamsFailed(false);
		try {
			await saveTeams.mutateAsync({ tenantId: org.tenant, teamIds });
			setAnnouncement(t("ui.guard.work_teams_saved"));
			return true;
		} catch {
			setSaveTeamsFailed(true);
			setAnnouncement(t("ui.guard.screen_failed"));
			return false;
		}
	};

	const handleSendReport = async (kind: GuardReportKind): Promise<boolean> => {
		setReportFailed(false);
		setReportSent(false);
		try {
			await sendReport.mutateAsync({ tenantId: org.tenant, kind });
			setReportSent(true);
			setAnnouncement(
				plainOrgText(t("ui.guard.report_sent", { org: ORG_MARK }), org.org),
			);
			return true;
		} catch {
			setReportFailed(true);
			setAnnouncement(t("ui.guard.report_failed"));
			return false;
		}
	};

	return (
		<GuardWorkSessionsCard
			orgName={org.org}
			scope={workScope.data}
			guardStopped={!sharing}
			pausePhase={pausePhase}
			resuming={resumeWork.isPending}
			resumeFailed={resumeFailed}
			savingTeams={saveTeams.isPending}
			saveTeamsFailed={saveTeamsFailed}
			sendingReport={sendReport.isPending}
			reportSent={reportSent}
			reportFailed={reportFailed}
			announcement={announcement}
			onSaveTeams={handleSaveTeams}
			onPause={handlePause}
			onResume={handleResume}
			onSendReport={handleSendReport}
		/>
	);
};
