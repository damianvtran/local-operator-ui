/**
 * Shared attention & summary helpers for `<OverviewHeaderTrigger>` and the
 * minimized `<OverviewCard>` pill (`redesign-spec.md` §1.4, §3.1).
 *
 * Replaces `run-details-trigger.tsx`'s private ledger wiring with pure helpers
 * so the top-bar toggle dot and the minimized card summary always agree.
 */

import { t } from "@shared/i18n";
import {
	type McpServerRow,
	type RunDetails,
	type SeenFailures,
	type SeenMcpProblems,
	acknowledgeMcpWhileShown,
	acknowledgeWhileOpen,
	hasUnseenFailure,
	hasUnseenMcpProblem,
	mcpProblemNames,
	onScreenFailures,
	unseenFailures,
	unseenMcpProblems,
} from "../run-details/run-detail-model";

export {
	acknowledgeMcpWhileShown,
	acknowledgeWhileOpen,
	hasUnseenFailure,
	hasUnseenMcpProblem,
	mcpProblemNames,
	onScreenFailures,
	unseenFailures,
	unseenMcpProblems,
};

export type OverviewAttentionSummary = {
	/** Unseen failed subagent or unseen broken MCP server while hidden/minimized. */
	attention: boolean;
	/** Running subagents or open answerable asks while hidden/minimized. */
	activity: boolean;
	runningCount: number;
	openAsksCount: number;
	unseenFailureCount: number;
	unseenMcpCount: number;
	/** Compact 1-line pill summary (`"2 running · 1 ask"` or `"Overview"`). */
	pillLabel: string;
	/** Total active badge count shown beside `"Overview"` in the sticky header. */
	activeCount: number;
};

/**
 * Derive the attention dot state, active count, and minimized pill summary from
 * the conversation's run details, MCP server rows, and open asks.
 */
export function deriveOverviewAttention(input: {
	details: RunDetails | null;
	mcpServers: readonly McpServerRow[];
	openAsksCount: number;
	seen: SeenFailures;
	seenMcp: SeenMcpProblems;
	overviewVisible: boolean;
}): OverviewAttentionSummary {
	const { details, mcpServers, openAsksCount, seen, seenMcp, overviewVisible } =
		input;
	const runningSubagents = details?.openChildren ?? 0;
	const runningJobs = details?.openJobs ?? 0;
	const runningCount = runningSubagents + runningJobs;
	const unseenFailureCount = details ? unseenFailures(details, seen).length : 0;
	const unseenMcpCount = unseenMcpProblems(mcpServers, seenMcp).length;
	const mcpProblemCount = mcpProblemNames(mcpServers).length;

	const attention =
		!overviewVisible &&
		((details ? hasUnseenFailure(details, seen) : false) ||
			hasUnseenMcpProblem(mcpServers, seenMcp));

	const activity =
		!overviewVisible && (runningSubagents > 0 || openAsksCount > 0);

	const parts: string[] = [];
	if (runningCount > 0) {
		parts.push(t("ui.chat.overview.pill_running", { count: runningCount }));
	}
	if (openAsksCount > 0) {
		parts.push(t("ui.chat.overview.pill_asks", { count: openAsksCount }));
	}
	const issueCount = unseenFailureCount + mcpProblemCount;
	if (parts.length === 0 && issueCount > 0) {
		parts.push(t("ui.chat.overview.pill_attention", { count: issueCount }));
	}

	const pillLabel =
		parts.length > 0 ? parts.join(" · ") : t("ui.chat.overview.title");
	const activeCount = runningCount + openAsksCount;

	return {
		attention,
		activity,
		runningCount,
		openAsksCount,
		unseenFailureCount,
		unseenMcpCount,
		pillLabel,
		activeCount,
	};
}
