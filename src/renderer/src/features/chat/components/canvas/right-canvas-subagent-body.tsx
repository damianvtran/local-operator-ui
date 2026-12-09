/**
 * Subagent tab body hosted inside the unified `RightCanvas` (`redesign-spec.md` §4.4).
 *
 * Replaces the reader mode of the retired `RunPanel`: opens a single subagent
 * directly via `<RunChildReader>` with a slim lineage breadcrumb bar (for nested
 * children and sibling stepping) and an honest unavailable fallback when the
 * child has vanished or the runtime predates `subagent_transcript`.
 */

import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanvasStore } from "@shared/store/canvas-store";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { type FC, memo, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopChildTranscriptPage } from "../../../../../../shared/desktop-session-contract";
import type { DeliveryMode } from "../../composer-send-key";
import { RunChildReader } from "../run-details/run-child-reader";
import {
	type RunDetails,
	type SubagentRow,
	childrenOf,
	isOpenChildStatus,
} from "../run-details/run-detail-model";
import { EmptyState } from "./canvas-empty-state";

export type RightCanvasSubagentBodyProps = {
	childId: string;
	conversationId: string;
	details: RunDetails | null;
	sessionId: string | null;
	pulses: Readonly<Record<string, number>>;
	childrenOpenable: boolean;
	messagingEnabled: boolean;
	busyDefault: DeliveryMode;
	olderTransportDown: boolean;
	paneWidth: number;
	glassSurface?: boolean;
	previewPage?: DesktopChildTranscriptPage;
	onOpenChild: (childId: string, title?: string) => void;
	onCloseTab: () => void;
};

/**
 * Walk `parentJobId` upward to produce `[rootAncestor, ..., immediateParent]`
 * without looping on malformed parent references.
 */
function ancestorsOf(
	lineage: readonly SubagentRow[],
	row: SubagentRow,
): SubagentRow[] {
	const byId = new Map<string, SubagentRow>();
	for (const candidate of lineage) {
		byId.set(candidate.id, candidate);
	}
	const chain: SubagentRow[] = [];
	const seen = new Set<string>([row.id]);
	let currentParentId = row.parentJobId;
	while (currentParentId && !seen.has(currentParentId)) {
		seen.add(currentParentId);
		const parent = byId.get(currentParentId);
		if (!parent) break;
		chain.unshift(parent);
		currentParentId = parent.parentJobId;
	}
	return chain;
}

export const RightCanvasSubagentBody: FC<RightCanvasSubagentBodyProps> = memo(
	({
		childId,
		conversationId,
		details,
		sessionId,
		pulses,
		childrenOpenable,
		messagingEnabled,
		busyDefault,
		olderTransportDown,
		paneWidth,
		glassSurface = true,
		previewPage,
		onOpenChild,
		onCloseTab,
	}) => {
		useI18nLocale();
		const [unopenableChildId, setUnopenableChildId] = useState<string | null>(
			null,
		);
		const unopenable = unopenableChildId === childId;

		const liveRow = useMemo(
			() =>
				details?.lineage.find((candidate) => candidate.id === childId) ??
				details?.subagents.find((candidate) => candidate.id === childId) ??
				null,
			[details?.lineage, details?.subagents, childId],
		);

		// Keep the last seen row facts while reading a child that settled and got
		// swept off the live frame, resetting immediately if `childId` changes.
		const cachedRowRef = useRef<{ childId: string; row: SubagentRow } | null>(
			null,
		);
		if (liveRow) {
			cachedRowRef.current = { childId, row: liveRow };
		} else if (cachedRowRef.current?.childId !== childId) {
			cachedRowRef.current = null;
		}
		const row = liveRow ?? cachedRowRef.current?.row ?? null;

		// Keep the unified tab's title synchronized with the child's live label.
		useEffect(() => {
			if (!row?.label) return;
			useCanvasStore
				.getState()
				.updateCanvasTabTitle(conversationId, `subagent:${childId}`, row.label);
		}, [conversationId, childId, row?.label]);

		const ancestors = useMemo(
			() => (row && details ? ancestorsOf(details.lineage, row) : []),
			[details, row],
		);
		const siblings = useMemo(
			() =>
				row && details
					? details.lineage.filter(
							(candidate) => candidate.parentJobId === row.parentJobId,
						)
					: [],
			[details, row],
		);
		const children = useMemo(
			() => (row && details ? childrenOf(details.lineage, row) : []),
			[details, row],
		);

		if (!row || !details || unopenable || !childrenOpenable) {
			return (
				<div
					data-right-canvas-subagent="unavailable"
					data-glass-plane="clear"
					className={cn(
						"flex min-h-0 flex-1 flex-col",
						glassSurface ? "bg-canvas" : "bg-elevated",
					)}
				>
					<EmptyState
						title={t("ui.canvas.right_strip.subagent_unavailable")}
						description={
							!childrenOpenable
								? t("ui.chat.run_details.children_unopenable")
								: t("ui.canvas.right_strip.subagent_unavailable_detail")
						}
					>
						<Button variant="tonal" size="sm" onClick={onCloseTab}>
							{t("ui.canvas.right_strip.close_tab")}
						</Button>
					</EmptyState>
				</div>
			);
		}

		const siblingIndex = siblings.findIndex(
			(candidate) => candidate.id === row.id,
		);
		const prevSibling = siblingIndex > 0 ? siblings[siblingIndex - 1] : null;
		const nextSibling =
			siblingIndex !== -1 && siblingIndex < siblings.length - 1
				? siblings[siblingIndex + 1]
				: null;
		const immediateParent =
			ancestors.length > 0 ? ancestors[ancestors.length - 1] : null;
		const showLineageBar =
			ancestors.length > 0 || siblings.length > 1 || children.length > 0;

		return (
			<div
				data-right-canvas-subagent={row.id}
				data-glass-region={glassSurface ? "canvas" : undefined}
				className={cn(
					"flex min-h-0 flex-1 flex-col",
					glassSurface ? "bg-canvas" : "bg-elevated",
				)}
			>
				{showLineageBar && (
					<div
						data-right-canvas-subagent-lineage=""
						className="flex h-8 shrink-0 items-center justify-between gap-2 border-hairline/40 border-b px-3"
					>
						<nav
							aria-label={t("ui.chat.run_details.pane_label")}
							className="flex min-w-0 items-center gap-1 text-meta text-ink-muted"
						>
							{immediateParent && (
								<Tooltip content={t("ui.canvas.right_strip.subagent_parent")}>
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label={t("ui.canvas.right_strip.subagent_parent")}
										onClick={() =>
											onOpenChild(immediateParent.id, immediateParent.label)
										}
										className="size-6 [&_svg]:size-3.5"
									>
										<ChevronLeft
											aria-hidden="true"
											className="rtl:-scale-x-100"
										/>
									</Button>
								</Tooltip>
							)}
							<ol className="flex min-w-0 items-center gap-1 overflow-hidden">
								{ancestors.map((ancestor) => (
									<li
										key={ancestor.id}
										className="flex min-w-0 items-center gap-1"
									>
										<button
											type="button"
											onClick={() => onOpenChild(ancestor.id, ancestor.label)}
											className="max-w-28 truncate rounded-xs px-1 py-0.5 text-ink-muted hover:bg-row-hover hover:text-ink"
										>
											{ancestor.label}
										</button>
										<span aria-hidden="true" className="text-ink-dim">
											/
										</span>
									</li>
								))}
								<li
									aria-current="page"
									className="min-w-0 truncate font-medium text-ink"
								>
									{row.label}
								</li>
							</ol>
						</nav>

						<div className="flex shrink-0 items-center gap-1">
							{children.length > 0 && (
								<Button
									variant="ghost"
									size="sm"
									onClick={() => onOpenChild(children[0].id, children[0].label)}
									className="h-6 px-1.5 text-meta text-ink-muted"
								>
									{t("ui.canvas.right_strip.subagent_children_count", {
										count: children.length,
									})}
								</Button>
							)}
							{siblings.length > 1 && (
								<div className="flex items-center gap-0.5">
									<Button
										variant="ghost"
										size="icon-sm"
										disabled={!prevSibling}
										aria-label={t("ui.chat.run_details.previous_subagent")}
										onClick={() => {
											if (prevSibling) {
												onOpenChild(prevSibling.id, prevSibling.label);
											}
										}}
										className="size-6 [&_svg]:size-3.5"
									>
										<ChevronLeft
											aria-hidden="true"
											className="rtl:-scale-x-100"
										/>
									</Button>
									<span className="px-0.5 text-ink-dim text-meta tabular-nums">
										{siblingIndex + 1}/{siblings.length}
									</span>
									<Button
										variant="ghost"
										size="icon-sm"
										disabled={!nextSibling}
										aria-label={t("ui.chat.run_details.next_subagent")}
										onClick={() => {
											if (nextSibling) {
												onOpenChild(nextSibling.id, nextSibling.label);
											}
										}}
										className="size-6 [&_svg]:size-3.5"
									>
										<ChevronRight
											aria-hidden="true"
											className="rtl:-scale-x-100"
										/>
									</Button>
								</div>
							)}
						</div>
					</div>
				)}

				<RunChildReader
					key={row.id}
					row={row}
					sessionId={sessionId}
					olderTransportDown={olderTransportDown}
					attachmentScope={
						childrenOpenable && sessionId && row.childSessionId
							? { sessionId, childId: row.childSessionId }
							: null
					}
					pulse={pulses[row.id] ?? 0}
					live={isOpenChildStatus(row.status)}
					measuredAtMs={details.measuredAtMs}
					measuredAtRealMs={details.measuredAtRealMs}
					childRows={children}
					childrenOpenable={childrenOpenable}
					onOpenChild={(nextId) => {
						const target = details.lineage.find(
							(candidate) => candidate.id === nextId,
						);
						onOpenChild(nextId, target?.label);
					}}
					paneWidth={paneWidth}
					previewPage={previewPage}
					messagingEnabled={messagingEnabled}
					busyDefault={busyDefault}
					onUnopenable={() => setUnopenableChildId(childId)}
				/>
			</div>
		);
	},
);
RightCanvasSubagentBody.displayName = "RightCanvasSubagentBody";
