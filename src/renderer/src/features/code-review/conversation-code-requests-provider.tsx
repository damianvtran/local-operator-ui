import type { FC, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopCodeRequestRow } from "../../../../shared/desktop-contract";
import {
	CodeRequestsProvider,
	type InlinePreviewProps,
	indexCodeRequestRows,
} from "./code-requests-context";
import { rowIsLoading } from "./code-review-model";
import { SCAN_POLL_MS, useCodeRequestsQuery } from "./hooks/use-code-requests";

/** A single observer serves every missing inline status and open preview.
 * React batches mounts; neither plain prose nor a complete compact sample
 * needs a full read. The badge keeps its independent compact query. */
export const ConversationCodeRequestsProvider: FC<{
	rows: ReadonlyArray<DesktopCodeRequestRow>;
	sessionId?: string;
	revision?: number;
	retryRefused?: (options: { cancelRefetch: boolean }) => void;
	children: ReactNode;
}> = ({ rows, sessionId, revision, retryRefused, children }) => {
	// The provider survives session switches. A previous transcript's effects
	// clean up after render; they must never enable a read in the new session.
	const [demand, setDemand] = useState({ sessionId, count: 0 });
	const observe = useCallback(() => {
		setDemand((prev) => ({
			sessionId,
			count: prev.sessionId === sessionId ? prev.count + 1 : 1,
		}));
		return () =>
			setDemand((prev) =>
				prev.sessionId === sessionId
					? { sessionId, count: prev.count - 1 }
					: prev,
			);
	}, [sessionId]);
	const {
		query,
		enabled,
		available,
		ledgerIdentity,
		feed,
		refused: denied,
		stale,
	} = useCodeRequestsQuery(sessionId ?? null, {
		visible: false,
		sessionLive: false,
		summaryOnly: false,
		enabled:
			!retryRefused && demand.sessionId === sessionId && demand.count > 0,
	});
	const { isFetching, isFetchedAfterMount, isError, refetch } = query;
	const data = !query.isPlaceholderData ? query.data : undefined;
	const full =
		data?.rows &&
		!data.summary_only &&
		(data.session_id == null || data.session_id === sessionId)
			? data
			: undefined;
	// A late attention row is neither a status nor a reason to unsubscribe
	// from the current full ledger. Both listings share the feed's revision.
	// The full reset can finish before the compact read. Its old sample is
	// neither current detail nor a reason to catch up to the deleted index.
	const previousSample =
		full?.revision === 0 &&
		revision != null &&
		revision > 0 &&
		revision <= (feed?.resetFrom ?? 0);
	const minimum = Math.max(
		previousSample ? 0 : (revision ?? 0),
		feed?.revision ?? 0,
		full?.revision ?? 0,
	);
	const behind =
		enabled &&
		full?.revision != null &&
		(feed?.resetPending || full.revision < minimum);
	const compactBehind =
		previousSample || (revision != null && revision < minimum);
	const blocked = Boolean(!available || retryRefused || denied);
	const reconciled = useRef<{ sessionId: string; revision: number } | null>(
		null,
	);
	useEffect(() => {
		if (!sessionId || !behind || isFetching || isError || blocked) return;
		// A frame can join an in-flight first read. Catch up once per newer
		// revision, even when the compact sample omitted this particular link.
		if (
			reconciled.current?.sessionId === sessionId &&
			reconciled.current.revision >= minimum
		)
			return;
		reconciled.current = { sessionId, revision: minimum };
		void refetch({ cancelRefetch: false });
	}, [sessionId, behind, minimum, isFetching, isError, blocked, refetch]);
	const current = enabled && !blocked && !behind ? full : undefined;
	const detailRows = current?.rows;
	const index = useMemo(
		() => detailRows && indexCodeRequestRows(detailRows),
		[detailRows],
	);
	const preview = useMemo(() => {
		if (!sessionId) return;
		return {
			observe,
			rows: index,
			ledgerIdentity,
			// The compact sample can drop a match a render before its observer
			// enables the full read. Only a current, finished scan settles a miss.
			refreshing:
				!enabled ||
				behind ||
				(!current && isFetching) ||
				current?.scan_state === "refreshing",
			refused: blocked,
			compactBehind,
			intent: () => {
				// The refused parent gates full reads. Revalidate that session
				// first; cancelRefetch:false joins any retry already in flight.
				if (retryRefused) {
					void retryRefused({ cancelRefetch: false });
					return;
				}
				// A status observer can outlive the freshness window. Revalidate
				// on intent, not on a continuous hover or idle timer.
				if (enabled && !isFetching && (stale() || isError)) {
					void refetch({ cancelRefetch: false });
				}
			},
			render: (props: InlinePreviewProps) => (
				<ConversationPreview
					key={`${sessionId}:${props.parsed.key}`}
					observe={observe}
					settled={Boolean(current) && !isError && !isFetching}
					scan={current?.scan_state}
					waiting={!blocked && !isError && !current && isFetching}
					cached={!isFetchedAfterMount}
					refetch={refetch}
					{...props}
				/>
			),
		};
	}, [
		sessionId,
		observe,
		index,
		ledgerIdentity,
		behind,
		blocked,
		compactBehind,
		retryRefused,
		enabled,
		isFetching,
		isError,
		stale,
		refetch,
		current,
		isFetchedAfterMount,
	]);
	return (
		<CodeRequestsProvider rows={rows} preview={preview}>
			{children}
		</CodeRequestsProvider>
	);
};

const ConversationPreview: FC<
	InlinePreviewProps & {
		observe: () => () => void;
		settled: boolean;
		scan?: string;
		waiting: boolean;
		cached: boolean;
		refetch: (options: { cancelRefetch: boolean }) => void;
	}
> = ({ observe, settled, scan, waiting, cached, refetch, row, children }) => {
	useEffect(() => observe(), [observe]);
	const scanning = scan === "refreshing";
	// The message can precede journal append. A ready miss, a running scan
	// and a pending forge read each get one chance to recover a missed frame.
	const phase = scanning
		? "scan"
		: !row && scan !== "missing"
			? "append"
			: row && rowIsLoading(row)
				? "fetch"
				: null;
	const followed = useRef(new Set<string>());
	useEffect(() => {
		if (!settled) return;
		if (cached && (phase || row?.stale)) {
			void refetch({ cancelRefetch: false });
			return;
		}
		if (!phase || followed.current.has(phase)) return;
		const timer = setTimeout(() => {
			followed.current.add(phase);
			void refetch({ cancelRefetch: false });
		}, SCAN_POLL_MS);
		return () => clearTimeout(timer);
	}, [settled, cached, phase, row?.stale, refetch]);
	return children(waiting || scanning);
};
