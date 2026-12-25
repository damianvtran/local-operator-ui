/**
 * The run panel: the right pane's live view over a session's delegated work.
 *
 * Named re-exports rather than `export *`, matching the primitive layer's own
 * barrel: a star re-export defeats tree-shaking.
 */

export {
	accumulateSeen,
	activityMark,
	activityTally,
	acknowledgeMcpWhileShown,
	acknowledgeWhileOpen,
	BRIEF_PREVIEW_LINES,
	busiestClause,
	compareSubagentsByPriority,
	childClause,
	childStateLabel,
	deriveChildWorkingLine,
	deriveMcpServers,
	deriveMonitors,
	deriveRunDetails,
	deriveWakes,
	foldBrief,
	formatWakeCadence,
	formatWakeDue,
	formatWakeDuration,
	hasLiveChildClock,
	hasRunDetails,
	hasUnseenFailure,
	hasUnseenMcpProblem,
	isFailureInAttentionWindow,
	isOpenRow,
	jobClause,
	LABEL_SEAM,
	mcpErrorTexts,
	mcpProblemNames,
	mcpServersAreCold,
	MONITOR_ROW_CAP,
	monitorClause,
	nextSubagentFailureExpiryMs,
	NOTHING_SEEN,
	onScreenFailures,
	OPEN_CHILD_STATUSES,
	OPEN_TODO_STATUSES,
	overviewSubagentSlices,
	panelSlice,
	reconcileLaunchTurns,
	retimeRunDetails,
	runDetailTriggerLabel,
	SUBAGENT_FAILURE_ATTENTION_S,
	SUBAGENT_ROW_CAP,
	subagentPriorityRank,
	subagentTally,
	TODO_ITEM_CAP,
	todoClause,
	todoTally,
	unseenFailures,
	unseenMcpProblems,
	visibleFailures,
	visibleMonitors,
	visibleSubagents,
	visibleTodoPhases,
	visibleWakes,
	WAKE_ROW_CAP,
	wakeClause,
} from "./run-detail-model";
export type {
	ActivityTally,
	ChildStatus,
	McpServerRow,
	McpStatus,
	MonitorRow,
	RunDetails,
	RunDetailsInput,
	SeenFailures,
	SeenMcpProblems,
	SubagentRow,
	TodoItemStatus,
	TodoItemView,
	TodoPhaseView,
	WakeRow,
} from "./run-detail-model";
export { RunChildReader } from "./run-child-reader";
export type {
	RunChildLineageNav,
	RunChildReaderProps,
} from "./run-child-reader";
export { RunDetailJobs } from "./run-detail-jobs";
export { RunDetailMcp } from "./run-detail-mcp";
export { RunDetailMonitors } from "./run-detail-monitors";
export { RunDetailSubagents } from "./run-detail-subagents";
export { RunDetailTodos } from "./run-detail-todos";
export { RunDetailWakes } from "./run-detail-wakes";
export { useRunPanelMcpServers } from "./use-mcp-servers";
export { useMcpRemedy } from "./use-mcp-remedy";
export type {
	McpRefusal,
	McpRemedyControls,
} from "./use-mcp-remedy";
export { useMonitorControls } from "./use-monitor-controls";
export type {
	MonitorCancelOutcome,
	MonitorControls,
} from "./use-monitor-controls";
export { useJobControls } from "./use-job-controls";
export type { JobCancelOutcome, JobControls } from "./use-job-controls";
export { useWakeControls } from "./use-wake-controls";
export type {
	WakeCancelOutcome,
	WakeControls,
} from "./use-wake-controls";
export type {
	AidaWakeIdentity,
	WakeControlMode,
} from "./wake-controls-model";
