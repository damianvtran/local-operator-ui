/**
 * Subagent tab body hosted inside the unified `RightCanvas` (`redesign-spec.md` §4.4).
 *
 * Replaces the reader mode of the retired `RunPanel`: opens a single subagent
 * directly via `<RunChildReader>`, threading lineage navigation (ancestor
 * breadcrumbs, child jump, and sibling stepping) into the reader's consolidated
 * header, with an honest unavailable fallback when the child has vanished or
 * the runtime predates `subagent_transcript`.
 */

import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanvasStore } from "@shared/store/canvas-store";
import { type FC, memo, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopChildTranscriptPage } from "../../../../../../shared/desktop-session-contract";
import type { DeliveryMode } from "../../composer-send-key";
import {
	type RunChildLineageNav,
	RunChildReader,
} from "../run-details/run-child-reader";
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
					data-glass-plane={glassSurface ? "clear" : undefined}
					className="flex min-h-0 flex-1 flex-col bg-transparent"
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
		const firstChild = children.length > 0 ? children[0] : null;
		const lineageNav: RunChildLineageNav = {
			ancestors,
			onOpenChild,
			siblingIndex,
			siblingCount: siblings.length,
			onPrevSibling: prevSibling
				? () => onOpenChild(prevSibling.id, prevSibling.label)
				: null,
			onNextSibling: nextSibling
				? () => onOpenChild(nextSibling.id, nextSibling.label)
				: null,
			childrenCount: children.length,
			onOpenFirstChild: firstChild
				? () => onOpenChild(firstChild.id, firstChild.label)
				: null,
		};

		return (
			<div
				data-right-canvas-subagent={row.id}
				data-glass-region={glassSurface ? "canvas" : undefined}
				className={cn(
					"flex min-h-0 flex-1 flex-col",
					glassSurface ? "bg-canvas" : "bg-elevated",
				)}
			>
				<RunChildReader
					toolCanvasOwner={conversationId}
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
					lineageNav={lineageNav}
					onUnopenable={() => setUnopenableChildId(childId)}
				/>
			</div>
		);
	},
);
RightCanvasSubagentBody.displayName = "RightCanvasSubagentBody";
