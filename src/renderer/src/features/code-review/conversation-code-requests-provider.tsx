import type { FC, ReactNode } from "react";
import { useEffect, useMemo, useRef } from "react";
import type { DesktopCodeRequestRow } from "../../../../shared/desktop-contract";
import { lookupCodeRequestRow } from "./code-request-url";
import {
	CodeRequestsProvider,
	type InlinePreviewProps,
	indexCodeRequestRows,
} from "./code-requests-context";
import { rowIsLoading } from "./code-review-model";
import { SCAN_POLL_MS, useCodeRequestsQuery } from "./hooks/use-code-requests";

/** Only the open card observes the full ledger. Keep that observation local to
 * its portal: a hover shouldn't re-render every settled link in the transcript. */
export const ConversationCodeRequestsProvider: FC<{
	rows: ReadonlyArray<DesktopCodeRequestRow>;
	sessionId?: string;
	children: ReactNode;
}> = ({ rows, sessionId, children }) => {
	const preview = useMemo(
		() =>
			sessionId
				? (props: InlinePreviewProps) => (
						<ConversationPreview
							key={`${sessionId}:${props.parsed.key}`}
							sessionId={sessionId}
							{...props}
						/>
					)
				: undefined,
		[sessionId],
	);
	return (
		<CodeRequestsProvider rows={rows} preview={preview}>
			{children}
		</CodeRequestsProvider>
	);
};

const ConversationPreview: FC<InlinePreviewProps & { sessionId: string }> = ({
	sessionId,
	parsed,
	row,
	children,
}) => {
	const { query, enabled } = useCodeRequestsQuery(sessionId, {
		visible: false,
		sessionLive: false,
		summaryOnly: false,
	});
	// The pane uses compact placeholder data to avoid blinking its badge. It is
	// not evidence that this request was absent from the authenticated ledger.
	const data = enabled && !query.isPlaceholderData ? query.data : undefined;
	const full =
		data?.rows &&
		!data.summary_only &&
		(data.session_id == null || data.session_id === sessionId)
			? data
			: undefined;
	const rows = full?.rows;
	const index = useMemo(() => rows && indexCodeRequestRows(rows), [rows]);
	const detail = lookupCodeRequestRow(parsed, index);
	const { isFetching, isFetchedAfterMount, isError, refetch } = query;
	const pending = detail && rowIsLoading(detail);
	const scanning = full?.scan_state === "refreshing";
	// The text of a streaming turn can also arrive just before its journal
	// append. In that case a first scan can still be "ready" but omit the link.
	const awaitingScan = scanning || (!detail && full?.scan_state !== "missing");
	// A fresh list can predate a streaming link. Re-read that miss once on
	// open. The GET itself starts eligible scans/fetches; their completion
	// normally arrives over the feed. If a frame is missed, allow one local
	// follow-up per unfinished phase, never a continuing hover poll.
	const followed = useRef(new Set<string>());
	useEffect(() => {
		if (!full || isFetching || isError) return;
		if (!isFetchedAfterMount && (awaitingScan || pending || detail?.stale)) {
			void refetch({ cancelRefetch: false });
			return;
		}
		const phase = awaitingScan ? "scan" : pending ? "fetch" : null;
		if (!phase || followed.current.has(phase)) return;
		const timer = setTimeout(() => {
			followed.current.add(phase);
			void refetch({ cancelRefetch: false });
		}, SCAN_POLL_MS);
		return () => clearTimeout(timer);
	}, [
		full,
		isFetching,
		isFetchedAfterMount,
		isError,
		detail?.stale,
		pending,
		awaitingScan,
		refetch,
	]);
	return children(
		detail ?? row,
		enabled && !isError && (isFetching || scanning),
	);
};
