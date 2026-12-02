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
	Switch,
} from "@shared/components/ui";
import { listSeparator, t } from "@shared/i18n";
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
	type GuardAgentScopeMode,
	type GuardReportKind,
	type GuardTeamScopeMode,
	type GuardWorkAgent,
	type GuardWorkScope,
	type GuardWorkScopePatch,
	type GuardWorkTeam,
	canSelectWorkAgent,
	canSelectWorkTeam,
	hasAnyWorkScopeEnabled,
	isAgentAssignedToOtherOrg,
	isGuardOrgSharing,
	isTeamAssignedToOtherOrg,
	isWorkScopeUnavailable,
	needsReselectCount,
	partitionWorkScopeTeams,
	selectedWorkAgents,
	selectedWorkTeams,
} from "../../../../shared/guard-work-scope";
import {
	useGuardWorkScope,
	usePauseGuardWork,
	useResumeGuardWork,
	useSaveGuardWorkScope,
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
	/** Whether this host admits authority-increasing Guard mutations (`status.can_answer`). */
	canAnswer?: boolean;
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
	/** Open Agent Picker on initial render (for Storybook and deterministic tests). */
	initialAgentPickerOpen?: boolean;
	/** Open Send a report dialog on initial render (for Storybook and deterministic tests). */
	initialReportOpen?: boolean;
	onSaveTeams: (teamIds: string[]) => Promise<boolean> | boolean;
	/** Full scope update handler (`team_scope_mode`, `team_ids`, `agent_scope_mode`, `agent_ids`, `include_chief_of_staff`). */
	onSaveScope?: (patch: GuardWorkScopePatch) => Promise<boolean> | boolean;
	onPause: () => void;
	onResume: () => void;
	onSendReport: (kind: GuardReportKind) => Promise<boolean> | boolean;
};

/** Render a locale-separated list of untrusted names inside a sentence slot, each isolated in `<bdi>`. */
const SummaryWithNamedItems: FC<{
	text: string;
	items: readonly { id: string; name: string }[];
}> = ({ text, items }) => {
	const sep = listSeparator();
	const parts = text.split(ORG_MARK);
	return (
		<>
			{parts.map((part, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: positional sentence pieces around a single marker.
				<Fragment key={index}>
					{index > 0 ? (
						<span>
							{items.map((item, itemIndex) => (
								<Fragment key={item.id}>
									{itemIndex > 0 ? sep : null}
									<bdi>{item.name}</bdi>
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

/** Extract only currently selectable team IDs so deleted, drifted, or other-org IDs are never submitted. */
function selectableSelectedTeamIds(scope: GuardWorkScope): Set<string> {
	const teamById = new Map(scope.teams.map((team) => [team.id, team]));
	const next = new Set<string>();
	for (const id of scope.selected_team_ids) {
		const team = teamById.get(id);
		if (team && canSelectWorkTeam(team, scope.tenant_id)) {
			next.add(id);
		}
	}
	return next;
}

/** Extract only currently selectable standalone agent IDs for this org. */
function selectableSelectedAgentIds(scope: GuardWorkScope): Set<string> {
	const agentById = new Map(scope.agents.map((agent) => [agent.id, agent]));
	const next = new Set<string>();
	for (const id of scope.selected_agent_ids) {
		const agent = agentById.get(id);
		if (agent && canSelectWorkAgent(agent, scope.tenant_id)) {
			next.add(id);
		}
	}
	return next;
}

function workUnavailableReasonText(scope: GuardWorkScope): string {
	if (
		scope.local_checker_status === "unavailable" ||
		scope.unavailable_reason === "local_checker_unavailable"
	) {
		return t("ui.guard.work_unavailable_checker");
	}
	return t("ui.guard.work_unavailable_generic");
}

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
			<h3 className="font-medium text-ink text-meta">{heading}</h3>
			{note ? <p className="text-ink-dim text-meta">{note}</p> : null}
			<ul className="flex flex-col gap-1">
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
							className="flex items-start gap-1.5 rounded-sm py-0.5"
						>
							<Checkbox
								id={checkboxId}
								hitArea="comfortable"
								checked={checked}
								disabled={disabled || !selectable}
								data-testid={`guard-work-team-checkbox-${team.id}`}
								onCheckedChange={(next) => onToggle(team.id, next === true)}
							/>
							<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words pt-1.5">
								<Label
									htmlFor={checkboxId}
									className={cn(
										"text-body-sm",
										selectable && !disabled
											? "cursor-pointer text-ink"
											: "text-ink-disabled",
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

const AgentPickerSection: FC<{
	heading: string;
	agents: readonly GuardWorkAgent[];
	tenantId: string;
	draftIds: ReadonlySet<string>;
	disabled: boolean;
	sectionTestId: string;
	idPrefix: string;
	onToggle: (agentId: string, checked: boolean) => void;
}> = ({
	heading,
	agents,
	tenantId,
	draftIds,
	disabled,
	sectionTestId,
	idPrefix,
	onToggle,
}) => {
	if (agents.length === 0) return null;
	return (
		<section
			data-testid={sectionTestId}
			className="flex flex-col gap-1.5 border-hairline border-t pt-3 first:border-t-0 first:pt-0"
		>
			<h3 className="font-medium text-ink text-meta">{heading}</h3>
			<ul className="flex flex-col gap-1">
				{agents.map((agent) => {
					const assignedElsewhere = isAgentAssignedToOtherOrg(agent, tenantId);
					const selectable = canSelectWorkAgent(agent, tenantId);
					const checked = selectable && draftIds.has(agent.id);
					const checkboxId = `${idPrefix}-${agent.id}`;
					return (
						<li
							key={agent.id}
							data-testid="guard-work-agent-row"
							data-agent-id={agent.id}
							className="flex items-start gap-1.5 rounded-sm py-0.5"
						>
							<Checkbox
								id={checkboxId}
								hitArea="comfortable"
								checked={checked}
								disabled={disabled || !selectable}
								data-testid={`guard-work-agent-checkbox-${agent.id}`}
								onCheckedChange={(next) => onToggle(agent.id, next === true)}
							/>
							<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words pt-1.5">
								<Label
									htmlFor={checkboxId}
									className={cn(
										"text-body-sm",
										selectable && !disabled
											? "cursor-pointer text-ink"
											: "text-ink-disabled",
									)}
								>
									<bdi>{agent.name}</bdi>
								</Label>
								{assignedElsewhere ? (
									<p
										className="text-ink-dim text-meta"
										data-testid={`guard-work-agent-assigned-elsewhere-${agent.id}`}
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
	canAnswer = true,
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
	initialAgentPickerOpen = false,
	initialReportOpen = false,
	onSaveTeams,
	onSaveScope,
	onPause,
	onResume,
	onSendReport,
}) => {
	useI18nLocale();
	const idPrefix = useId();
	const [pickerOpen, setPickerOpen] = useState(initialPickerOpen);
	const [agentPickerOpen, setAgentPickerOpen] = useState(
		initialAgentPickerOpen,
	);
	const [reportOpen, setReportOpen] = useState(initialReportOpen);
	const [draftIds, setDraftIds] = useState<Set<string>>(() =>
		selectableSelectedTeamIds(scope),
	);
	const [draftAgentIds, setDraftAgentIds] = useState<Set<string>>(() =>
		selectableSelectedAgentIds(scope),
	);
	const [reportKind, setReportKind] = useState<GuardReportKind | "">("");

	const cardRef = useRef<HTMLDivElement | null>(null);
	const pickerOpenerRef = useRef<HTMLButtonElement | null>(null);
	const agentPickerOpenerRef = useRef<HTMLButtonElement | null>(null);
	const reportOpenerRef = useRef<HTMLButtonElement | null>(null);
	const pauseStatusRef = useRef<HTMLParagraphElement | null>(null);
	const pauseBtnRef = useRef<HTMLButtonElement | null>(null);
	const retryBtnRef = useRef<HTMLButtonElement | null>(null);
	const resumeBtnRef = useRef<HTMLButtonElement | null>(null);
	const pauseInteractionRef = useRef(false);
	const wasPickerOpenRef = useRef(initialPickerOpen);
	const wasAgentPickerOpenRef = useRef(initialAgentPickerOpen);

	// Seed picker draft selection ONLY on closed -> open transition so background
	// refetches while the dialog is open never wipe unsaved checkbox edits.
	useEffect(() => {
		const wasOpen = wasPickerOpenRef.current;
		wasPickerOpenRef.current = pickerOpen;
		if (pickerOpen && !wasOpen) {
			setDraftIds(selectableSelectedTeamIds(scope));
		}
	}, [pickerOpen, scope]);

	useEffect(() => {
		const wasOpen = wasAgentPickerOpenRef.current;
		wasAgentPickerOpenRef.current = agentPickerOpen;
		if (agentPickerOpen && !wasOpen) {
			setDraftAgentIds(selectableSelectedAgentIds(scope));
		}
	}, [agentPickerOpen, scope]);

	const selected = selectedWorkTeams(scope);
	const selectedAgents = selectedWorkAgents(scope);
	const unavailable = isWorkScopeUnavailable(scope);
	const reselectCount = needsReselectCount(scope);
	const groups = partitionWorkScopeTeams(scope);
	const orgAgents = scope.agents.filter((agent) => agent.source === "org");
	const localAgents = scope.agents.filter((agent) => agent.source === "local");
	const anyScopeActive = hasAnyWorkScopeEnabled(scope);
	const isPausing = pausePhase === "pausing";
	const isPauseRetry = pausePhase === "retry";
	const showPauseRow =
		!guardStopped &&
		(isPausing ||
			isPauseRetry ||
			scope.paused ||
			(!unavailable && anyScopeActive));

	// Keep focus inside the card across state-replacing Pause/Resume transitions
	// so disabling or unmounting the clicked button never drops focus to <body>.
	useEffect(() => {
		if (
			!pauseInteractionRef.current ||
			pickerOpen ||
			agentPickerOpen ||
			reportOpen
		)
			return;
		if (isPauseRetry) {
			retryBtnRef.current?.focus();
			pauseInteractionRef.current = false;
		} else if (isPausing) {
			pauseStatusRef.current?.focus();
		} else if (scope.paused && !resuming) {
			if (resumeBtnRef.current && !resumeBtnRef.current.disabled) {
				resumeBtnRef.current.focus();
			} else {
				pauseStatusRef.current?.focus();
			}
			pauseInteractionRef.current = false;
		} else if (!scope.paused && pausePhase === "idle" && !resuming) {
			(pauseBtnRef.current ?? cardRef.current)?.focus();
			pauseInteractionRef.current = false;
		}
	}, [
		agentPickerOpen,
		isPauseRetry,
		isPausing,
		pausePhase,
		pickerOpen,
		reportOpen,
		resuming,
		scope.paused,
	]);

	const focusOpenerOrFallback = (opener: HTMLButtonElement | null) => {
		if (opener?.isConnected && !opener.disabled) {
			opener.focus();
			return;
		}
		const guardHeading = cardRef.current
			?.closest('[data-testid="guard-section"]')
			?.querySelector<HTMLElement>('[data-guard-heading="true"]');
		(guardHeading ?? cardRef.current)?.focus();
	};

	const buildPatch = (
		over: Partial<GuardWorkScopePatch> = {},
	): GuardWorkScopePatch => ({
		teamScopeMode: scope.team_scope_mode,
		teamIds: selected.map((team) => team.id),
		agentScopeMode: scope.agent_scope_mode,
		agentIds: selectedAgents.map((agent) => agent.id),
		includeChiefOfStaff: scope.include_chief_of_staff,
		...over,
	});

	const handleToggleTeam = (teamId: string, checked: boolean) => {
		setDraftIds((prev) => {
			const next = new Set(prev);
			if (checked) next.add(teamId);
			else next.delete(teamId);
			return next;
		});
	};

	const handleToggleAgent = (agentId: string, checked: boolean) => {
		setDraftAgentIds((prev) => {
			const next = new Set(prev);
			if (checked) next.add(agentId);
			else next.delete(agentId);
			return next;
		});
	};

	const handleSaveTeams = async () => {
		if (guardStopped || unavailable || !canAnswer) return;
		const ordered = scope.teams
			.filter(
				(team) =>
					canSelectWorkTeam(team, scope.tenant_id) && draftIds.has(team.id),
			)
			.map((team) => team.id);
		const result = onSaveScope
			? await onSaveScope(
					buildPatch({ teamScopeMode: "selected", teamIds: ordered }),
				)
			: await onSaveTeams(ordered);
		if (result !== false) {
			setPickerOpen(false);
		}
	};

	const handleSaveAgents = async () => {
		if (guardStopped || unavailable || !canAnswer || !onSaveScope) return;
		const ordered = scope.agents
			.filter(
				(agent) =>
					canSelectWorkAgent(agent, scope.tenant_id) &&
					draftAgentIds.has(agent.id),
			)
			.map((agent) => agent.id);
		const result = await onSaveScope(
			buildPatch({ agentScopeMode: "selected", agentIds: ordered }),
		);
		if (result !== false) {
			setAgentPickerOpen(false);
		}
	};

	const handleTeamModeChange = (mode: GuardTeamScopeMode) => {
		if (guardStopped || unavailable || !canAnswer || savingTeams) return;
		if (!onSaveScope) return;
		void onSaveScope(buildPatch({ teamScopeMode: mode }));
	};

	const handleAgentModeChange = (mode: GuardAgentScopeMode) => {
		if (guardStopped || unavailable || !canAnswer || savingTeams) return;
		if (!onSaveScope) return;
		void onSaveScope(buildPatch({ agentScopeMode: mode }));
	};

	const handleChiefOfStaffChange = (checked: boolean) => {
		if (guardStopped || unavailable || !canAnswer || savingTeams) return;
		if (!onSaveScope) return;
		void onSaveScope(buildPatch({ includeChiefOfStaff: checked }));
	};

	const handleSubmitReport = async () => {
		if (!reportKind || guardStopped || !canAnswer) return;
		const result = await onSendReport(reportKind);
		if (result !== false) {
			setReportOpen(false);
			setReportKind("");
		}
	};

	let pauseStatusNode: ReactNode = null;
	let pauseActionNode: ReactNode = null;
	if (showPauseRow) {
		if (isPausing) {
			pauseStatusNode = (
				<p
					ref={pauseStatusRef}
					tabIndex={-1}
					className="text-body-sm text-ink-muted outline-none"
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
					ref={pauseStatusRef}
					tabIndex={-1}
					className="text-body-sm text-ink outline-none"
					data-testid="guard-work-pause-status"
					data-pause-state="retry"
				>
					{t("ui.guard.work_status_pause_retry")}
				</p>
			);
			pauseActionNode = (
				<Button
					ref={retryBtnRef}
					variant="secondary"
					size="sm"
					data-testid="guard-work-pause-retry-btn"
					onClick={() => {
						pauseInteractionRef.current = true;
						onPause();
					}}
				>
					{t("ui.guard.work_button_retry")}
				</Button>
			);
		} else if (scope.paused) {
			pauseStatusNode = (
				<p
					ref={pauseStatusRef}
					tabIndex={-1}
					className="text-body-sm text-ink outline-none"
					data-testid="guard-work-pause-status"
					data-pause-state="paused"
				>
					{t("ui.guard.work_status_paused")}
				</p>
			);
			pauseActionNode = (
				<Button
					ref={resumeBtnRef}
					variant="secondary"
					size="sm"
					disabled={resuming || unavailable || !canAnswer}
					data-testid="guard-work-resume-btn"
					onClick={() => {
						pauseInteractionRef.current = true;
						onResume();
					}}
				>
					{resuming
						? t("ui.guard.screen_working")
						: t("ui.guard.work_button_resume")}
				</Button>
			);
		} else {
			pauseStatusNode = (
				<p
					ref={pauseStatusRef}
					tabIndex={-1}
					className="text-body-sm text-ink-muted outline-none"
					data-testid="guard-work-pause-status"
					data-pause-state="active"
				>
					{t("ui.guard.work_status_active")}
				</p>
			);
			pauseActionNode = (
				<Button
					ref={pauseBtnRef}
					variant="secondary"
					size="sm"
					data-testid="guard-work-pause-btn"
					onClick={() => {
						pauseInteractionRef.current = true;
						onPause();
					}}
				>
					{t("ui.guard.work_button_pause")}
				</Button>
			);
		}
	}

	const summaryNode = unavailable ? (
		t("ui.guard.work_summary_unavailable", {
			reason: workUnavailableReasonText(scope),
		})
	) : scope.team_scope_mode === "all_org_teams" ? (
		t("ui.guard.work_summary_all_org_teams")
	) : scope.team_scope_mode === "all_teams" ? (
		t("ui.guard.work_summary_all_teams")
	) : scope.team_scope_mode === "none" || selected.length === 0 ? (
		t("ui.guard.work_summary_none")
	) : (
		<SummaryWithNamedItems
			text={t("ui.guard.work_summary_selected", {
				count: selected.length,
				names: ORG_MARK,
			})}
			items={selected}
		/>
	);

	const agentsSummaryNode =
		scope.agent_scope_mode === "all" ? (
			t("ui.guard.work_agents_summary_all")
		) : scope.agent_scope_mode === "selected" && selectedAgents.length > 0 ? (
			<SummaryWithNamedItems
				text={t("ui.guard.work_agents_summary_selected", {
					count: selectedAgents.length,
					names: ORG_MARK,
				})}
				items={selectedAgents}
			/>
		) : (
			t("ui.guard.work_agents_summary_none")
		);

	const scopeDisabled =
		guardStopped || unavailable || !canAnswer || savingTeams;
	const showTeamsTrigger =
		scope.team_scope_mode === "selected" || scope.team_scope_mode === "none";
	const showAgentsTrigger =
		scope.agent_scope_mode === "selected" || scope.agent_scope_mode === "none";

	return (
		<div
			ref={cardRef}
			tabIndex={-1}
			data-testid="guard-work-sessions-card"
			data-tenant={scope.tenant_id}
			data-work-unavailable={unavailable ? "true" : undefined}
			className="flex flex-col gap-3 rounded-sm border border-hairline bg-surface p-3 outline-none"
		>
			{/* Single polite live region for all status announcements in this card. */}
			<output
				aria-live="polite"
				data-testid="guard-work-live-region"
				className="sr-only"
			>
				{announcement}
			</output>

			{/* Work sessions teams summary + mode selector + Choose teams / Edit */}
			<div className="flex flex-col gap-2">
				<div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
					<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words">
						<p
							className="text-body-sm text-ink"
							data-testid="guard-work-summary"
						>
							{summaryNode}
						</p>
						{!unavailable && !guardStopped && reselectCount > 0 ? (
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
					{showTeamsTrigger ? (
						<Button
							ref={pickerOpenerRef}
							variant="secondary"
							size="sm"
							disabled={guardStopped || unavailable || !canAnswer}
							data-testid="guard-work-teams-trigger"
							onClick={() => setPickerOpen(true)}
						>
							{selected.length === 0
								? t("ui.guard.work_choose_teams")
								: t("ui.guard.work_edit_teams")}
						</Button>
					) : null}
				</div>
				<RadioGroup
					value={scope.team_scope_mode}
					onValueChange={(value) =>
						handleTeamModeChange(value as GuardTeamScopeMode)
					}
					className="flex flex-wrap gap-x-4 gap-y-1.5"
					aria-label={t("ui.guard.work_team_mode_label")}
					data-testid="guard-work-team-mode-group"
				>
					{(
						[
							["none", t("ui.guard.work_team_mode_none")],
							["all_org_teams", t("ui.guard.work_team_mode_all_org")],
							["all_teams", t("ui.guard.work_team_mode_all")],
							["selected", t("ui.guard.work_team_mode_selected")],
						] as const
					).map(([mode, label]) => (
						<Label
							key={mode}
							htmlFor={`${idPrefix}-team-mode-${mode}`}
							className={cn(
								"flex items-center gap-1.5 text-meta",
								scopeDisabled
									? "text-ink-disabled"
									: "cursor-pointer text-ink-muted",
							)}
						>
							<RadioGroupItem
								id={`${idPrefix}-team-mode-${mode}`}
								value={mode}
								disabled={scopeDisabled}
								data-testid={`guard-work-team-mode-${mode}`}
							/>
							<span>{label}</span>
						</Label>
					))}
				</RadioGroup>
			</div>

			{/* Standalone agents scope summary + mode selector + Choose agents / Edit */}
			<div className="flex flex-col gap-2 border-hairline border-t pt-2.5">
				<div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
					<p
						className="min-w-0 flex-1 break-words text-body-sm text-ink"
						data-testid="guard-work-agents-summary"
					>
						{agentsSummaryNode}
					</p>
					{showAgentsTrigger ? (
						<Button
							ref={agentPickerOpenerRef}
							variant="secondary"
							size="sm"
							disabled={guardStopped || unavailable || !canAnswer}
							data-testid="guard-work-agents-trigger"
							onClick={() => setAgentPickerOpen(true)}
						>
							{selectedAgents.length === 0
								? t("ui.guard.work_choose_agents")
								: t("ui.guard.work_edit_teams")}
						</Button>
					) : null}
				</div>
				<RadioGroup
					value={scope.agent_scope_mode}
					onValueChange={(value) =>
						handleAgentModeChange(value as GuardAgentScopeMode)
					}
					className="flex flex-wrap gap-x-4 gap-y-1.5"
					aria-label={t("ui.guard.work_agent_mode_label")}
					data-testid="guard-work-agent-mode-group"
				>
					{(
						[
							["none", t("ui.guard.work_agent_mode_none")],
							["all", t("ui.guard.work_agent_mode_all")],
							["selected", t("ui.guard.work_agent_mode_selected")],
						] as const
					).map(([mode, label]) => (
						<Label
							key={mode}
							htmlFor={`${idPrefix}-agent-mode-${mode}`}
							className={cn(
								"flex items-center gap-1.5 text-meta",
								scopeDisabled
									? "text-ink-disabled"
									: "cursor-pointer text-ink-muted",
							)}
						>
							<RadioGroupItem
								id={`${idPrefix}-agent-mode-${mode}`}
								value={mode}
								disabled={scopeDisabled}
								data-testid={`guard-work-agent-mode-${mode}`}
							/>
							<span>{label}</span>
						</Label>
					))}
				</RadioGroup>
			</div>

			{/* Chief of Staff toggle */}
			<div className="flex items-start justify-between gap-3 border-hairline border-t pt-2.5">
				<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words">
					<Label
						htmlFor={`${idPrefix}-cos-switch`}
						className={cn(
							"text-body-sm",
							scopeDisabled ? "text-ink-disabled" : "cursor-pointer text-ink",
						)}
					>
						{t("ui.guard.work_cos_label")}
					</Label>
					<p className="text-ink-dim text-meta">
						{t("ui.guard.work_cos_hint")}
					</p>
				</div>
				<Switch
					id={`${idPrefix}-cos-switch`}
					checked={scope.include_chief_of_staff}
					disabled={scopeDisabled}
					data-testid="guard-work-cos-switch"
					onCheckedChange={(checked) => handleChiefOfStaffChange(checked)}
				/>
			</div>

			{saveTeamsFailed && !pickerOpen && !agentPickerOpen ? (
				<Alert
					variant="warning"
					role="alert"
					data-testid="guard-work-save-failed"
				>
					{t("ui.guard.screen_failed")}
				</Alert>
			) : null}

			{/* Work Pause / Resume row (omitted when 0 teams selected or Guard stopped). */}
			{showPauseRow ? (
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-hairline border-t pt-2.5">
					<div className="min-w-0 flex-1 break-words">{pauseStatusNode}</div>
					<div className="flex shrink-0 items-center gap-2">
						{pauseActionNode}
					</div>
				</div>
			) : null}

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
					disabled={guardStopped || !canAnswer}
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
				open={pickerOpen && !guardStopped && !unavailable && canAnswer}
				onOpenChange={(next) => {
					if (!next && !savingTeams) setPickerOpen(false);
				}}
			>
				<DialogContent
					data-testid="guard-work-team-picker-dialog"
					className="max-h-[calc(100dvh-2rem)] max-w-[min(30rem,calc(100vw-2rem))]"
					showClose={false}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						focusOpenerOrFallback(pickerOpenerRef.current);
					}}
				>
					<DialogHeader className="shrink-0">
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

					<div
						className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-1 py-1"
						data-testid="guard-work-picker-body"
						// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable team list must be keyboard-reachable to read disabled items (WCAG 2.1.1).
						tabIndex={0}
					>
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

					<DialogFooter className="shrink-0">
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

			{/* Agent Picker dialog */}
			<Dialog
				open={agentPickerOpen && !guardStopped && !unavailable && canAnswer}
				onOpenChange={(next) => {
					if (!next && !savingTeams) setAgentPickerOpen(false);
				}}
			>
				<DialogContent
					data-testid="guard-work-agent-picker-dialog"
					className="max-h-[calc(100dvh-2rem)] max-w-[min(30rem,calc(100vw-2rem))]"
					showClose={false}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						focusOpenerOrFallback(agentPickerOpenerRef.current);
					}}
				>
					<DialogHeader className="shrink-0">
						<DialogTitle>
							<OrgText
								text={t("ui.guard.work_agent_picker_title", { org: ORG_MARK })}
								org={orgName}
							/>
						</DialogTitle>
						<DialogDescription>
							{t("ui.guard.work_agent_picker_description")}
						</DialogDescription>
					</DialogHeader>

					<div
						className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-1 py-1"
						data-testid="guard-work-agent-picker-body"
						// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable agent list must be keyboard-reachable to read disabled items (WCAG 2.1.1).
						tabIndex={0}
					>
						{scope.agents.length === 0 ? (
							<p
								className="text-body-sm text-ink-muted"
								data-testid="guard-work-agent-picker-empty"
							>
								{t("ui.guard.work_agent_picker_empty")}
							</p>
						) : (
							<>
								<AgentPickerSection
									heading={t("ui.guard.work_agent_picker_group_org")}
									agents={orgAgents}
									tenantId={scope.tenant_id}
									draftIds={draftAgentIds}
									disabled={savingTeams}
									sectionTestId="guard-work-agent-group-org"
									idPrefix={`${idPrefix}-agent-org`}
									onToggle={handleToggleAgent}
								/>
								<AgentPickerSection
									heading={t("ui.guard.work_agent_picker_group_local")}
									agents={localAgents}
									tenantId={scope.tenant_id}
									draftIds={draftAgentIds}
									disabled={savingTeams}
									sectionTestId="guard-work-agent-group-local"
									idPrefix={`${idPrefix}-agent-local`}
									onToggle={handleToggleAgent}
								/>
							</>
						)}
					</div>

					{saveTeamsFailed ? (
						<Alert
							variant="warning"
							role="alert"
							data-testid="guard-work-agent-save-failed"
						>
							{t("ui.guard.screen_failed")}
						</Alert>
					) : null}

					<DialogFooter className="shrink-0">
						<Button
							variant="secondary"
							disabled={savingTeams}
							data-testid="guard-work-agent-picker-cancel"
							onClick={() => setAgentPickerOpen(false)}
						>
							{t("ui.guard.button_cancel")}
						</Button>
						<Button
							variant="primary"
							disabled={savingTeams}
							data-testid="guard-work-agent-picker-save"
							onClick={() => void handleSaveAgents()}
						>
							{savingTeams
								? t("ui.guard.screen_working")
								: t("ui.guard.work_agent_picker_save")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* Deliberate Send a report dialog (closed enum only; zero session prefills) */}
			<Dialog
				open={reportOpen && !guardStopped && canAnswer}
				onOpenChange={(next) => {
					if (!next && !sendingReport) {
						setReportOpen(false);
						setReportKind("");
					}
				}}
			>
				<DialogContent
					data-testid="guard-report-dialog"
					className="max-h-[calc(100dvh-2rem)] max-w-[min(28rem,calc(100vw-2rem))]"
					showClose={false}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						focusOpenerOrFallback(reportOpenerRef.current);
					}}
				>
					<DialogHeader className="shrink-0">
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
						className="min-h-0 flex-1 gap-1.5 overflow-y-auto py-1"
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

					<DialogFooter className="shrink-0">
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
 * Renders nothing ONLY when Guard is not sharing or the backend predates
 * `/v1/desktop/guard/work-scope` (404/405/501 degrades to `null`). When a C4
 * host responds 200 OK with `available: false` or `local_checker_status:
 * "unavailable"`, renders the C4 §4 unavailable card state.
 */
export const GuardOrgWorkSessions: FC<{
	org: GuardOrg;
	canAnswer?: boolean;
}> = ({ org, canAnswer = true }) => {
	const sharing = isGuardOrgSharing(org);
	const workScope = useGuardWorkScope(org.tenant, { enabled: sharing });
	const saveScope = useSaveGuardWorkScope();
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

	if (!sharing || !workScope.data) return null;

	const handlePause = () => {
		if (pauseLatch.current) return;
		pauseLatch.current = true;
		setResumeFailed(false);
		setPausePhase("pausing");
		void pauseWork
			.mutateAsync(org.tenant)
			.then((ack) => {
				// Fail closed: never claim pause succeeded unless the host explicitly confirmed `paused: true`.
				if (ack.paused !== true) {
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
		if (!canAnswer || resumeLatch.current) return;
		resumeLatch.current = true;
		setResumeFailed(false);
		void resumeWork
			.mutateAsync(org.tenant)
			.then((ack) => {
				// Fail closed: require explicit `paused: false` confirmation from the host.
				if (ack.paused !== false) {
					setResumeFailed(true);
					return;
				}
				setPausePhase("idle");
				setAnnouncement(t("ui.guard.work_resumed_announced"));
			})
			.catch(() => {
				setResumeFailed(true);
			})
			.finally(() => {
				resumeLatch.current = false;
			});
	};

	const handleSaveTeams = async (teamIds: string[]): Promise<boolean> => {
		if (!canAnswer) return false;
		setSaveTeamsFailed(false);
		try {
			await saveScope.mutateAsync({ tenantId: org.tenant, teamIds });
			setAnnouncement(t("ui.guard.work_teams_saved"));
			return true;
		} catch {
			setSaveTeamsFailed(true);
			return false;
		}
	};

	const handleSaveScope = async (
		patch: GuardWorkScopePatch,
	): Promise<boolean> => {
		if (!canAnswer) return false;
		setSaveTeamsFailed(false);
		try {
			await saveScope.mutateAsync({ tenantId: org.tenant, ...patch });
			setAnnouncement(t("ui.guard.work_scope_saved"));
			return true;
		} catch {
			setSaveTeamsFailed(true);
			return false;
		}
	};

	const handleSendReport = async (kind: GuardReportKind): Promise<boolean> => {
		if (!canAnswer) return false;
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
			return false;
		}
	};

	return (
		<GuardWorkSessionsCard
			orgName={org.org}
			scope={workScope.data}
			guardStopped={!sharing}
			canAnswer={canAnswer}
			pausePhase={pausePhase}
			resuming={resumeWork.isPending}
			resumeFailed={resumeFailed}
			savingTeams={saveScope.isPending}
			saveTeamsFailed={saveTeamsFailed}
			sendingReport={sendReport.isPending}
			reportSent={reportSent}
			reportFailed={reportFailed}
			announcement={announcement}
			onSaveTeams={handleSaveTeams}
			onSaveScope={handleSaveScope}
			onPause={handlePause}
			onResume={handleResume}
			onSendReport={handleSendReport}
		/>
	);
};
