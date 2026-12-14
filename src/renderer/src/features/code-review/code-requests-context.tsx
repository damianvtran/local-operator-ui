/**
 * The active conversation's code-request ledger, indexed for inline PR/MR pills.
 *
 * WHY A CONTEXT AND NOT A PROP. Inline PR/MR pills render inside
 * `MarkdownAnchor`, `TeamBridgeMarkdown` and `ProjectMarkdown` — surfaces that
 * do not own a conversation's query and often mount with no session at all
 * (Storybook, Projects, Team Bridge, draft panes). Providing the map once where
 * `codeRows` already lives (`ChatContent`, mirroring `CanvasPaneProvider`) lets
 * the trigger use the rows already on hand without threading props through the
 * transcript's memoised rows. Those rows may be just the compact attention
 * subset. Mounted conversation pills can share a session ledger for the rest;
 * surfaces without a session still make zero requests.
 */

import type { FC, ReactNode } from "react";
import {
	createContext,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import type { DesktopCodeRequestRow } from "../../../../shared/desktop-contract";
import {
	type ParsedCodeRequestUrl,
	alternatePublicHost,
	canonicalCodeRequestKey,
	lookupCodeRequestRow,
} from "./code-request-url";

/**
 * Shared empty map singleton so `CodeRequestsContext` never changes identity
 * when a session has zero code-request rows (drafts, older backends, loading).
 */
const EMPTY_CODE_REQUESTS_MAP: ReadonlyMap<string, DesktopCodeRequestRow> =
	new Map();

const CodeRequestsContext = createContext<ReadonlyMap<
	string,
	DesktopCodeRequestRow
> | null>(null);

/** Extract lowercase host (without default port) from a row's URL as fallback when `row.host` is absent. */
function hostFromUrl(url: string): string | null {
	try {
		const parsed = new URL(url);
		return parsed.host.toLowerCase() || null;
	} catch {
		return null;
	}
}

/**
 * Build a lookup map keyed by `row.key` and by canonical
 * `${host}/${project}${sigil}${number}` (plus normalized apex/`www.` public
 * host aliases for GitHub, GitLab, Gitea and Codeberg).
 */
export function indexCodeRequestRows(
	rows: ReadonlyArray<DesktopCodeRequestRow>,
): ReadonlyMap<string, DesktopCodeRequestRow> {
	if (rows.length === 0) return EMPTY_CODE_REQUESTS_MAP;
	const map = new Map<string, DesktopCodeRequestRow>();
	for (const row of rows) {
		if (row.key) {
			map.set(row.key, row);
		}
		const host =
			(row.host?.trim().toLowerCase() || hostFromUrl(row.url)) ?? null;
		if (host && row.project && Number.isFinite(row.number)) {
			const canonical = canonicalCodeRequestKey(
				host,
				row.project,
				row.forge,
				row.number,
			);
			if (!map.has(canonical)) {
				map.set(canonical, row);
			}
			const altHost = alternatePublicHost(host);
			if (altHost) {
				const normalized = canonicalCodeRequestKey(
					altHost,
					row.project,
					row.forge,
					row.number,
				);
				if (!map.has(normalized)) {
					map.set(normalized, row);
				}
			}
		}
	}
	return map;
}

export const CodeRequestsProvider: FC<{
	rows: ReadonlyArray<DesktopCodeRequestRow>;
	preview?: PreviewReader;
	children: ReactNode;
}> = ({ rows, preview, children }) => {
	/*
	 * Memoised on `rows` identity (with an explicit empty-length short-circuit
	 * returning `EMPTY_CODE_REQUESTS_MAP`): the transcript re-renders per
	 * streaming delta, and rebuilding the map on unchanged or empty query data
	 * would re-render every pill in every settled message row.
	 */
	const value = useMemo(
		() =>
			rows.length === 0 ? EMPTY_CODE_REQUESTS_MAP : indexCodeRequestRows(rows),
		[rows],
	);
	return (
		<PreviewContext.Provider value={preview ?? null}>
			<CodeRequestsContext.Provider value={value}>
				{children}
			</CodeRequestsContext.Provider>
		</PreviewContext.Provider>
	);
};

/** The current session's indexed code-request rows, or `null` outside a session. */
export const useCodeRequestsMap = (): ReadonlyMap<
	string,
	DesktopCodeRequestRow
> | null => useContext(CodeRequestsContext);

type PreviewProps = {
	row: DesktopCodeRequestRow | null;
	children: (loading: boolean) => ReactNode;
};

export type InlinePreviewProps = PreviewProps & {
	parsed: ParsedCodeRequestUrl;
};
type PreviewReader = {
	observe: () => () => void;
	intent: () => void;
	rows?: ReadonlyMap<string, DesktopCodeRequestRow>;
	ledgerIdentity: object | undefined;
	refreshing: boolean;
	refused: boolean;
	compactBehind: boolean;
	render: (props: InlinePreviewProps) => ReactNode;
};
const PreviewContext = createContext<PreviewReader | null>(null);

/** Register actual collapsed anchors, not markdown URLs or whole transcripts.
 * Demand depends on the compact sample, never the answer it enables: using
 * the latter would turn every successful read back off. */
export function useInlineCodeRequest(
	parsed: ParsedCodeRequestUrl,
	compact: DesktopCodeRequestRow | null,
) {
	const preview = useContext(PreviewContext);
	const observe = preview?.observe;
	const sample = preview?.compactBehind ? null : compact;
	const missing = !sample || sample.stale || sample.fetch_state === "pending";
	useEffect(() => (missing ? observe?.() : undefined), [missing, observe]);
	const sourceRow = preview?.refused
		? null
		: (lookupCodeRequestRow(parsed, preview?.rows) ?? sample);

	// Keep only what this anchor actually displayed, never an uncommitted or
	// behind-watermark reply. A refusal, link-only result or settled miss must
	// replace it immediately. Demand and preview follow-ups use live data.
	const last = useRef<{
		ledger: object;
		url: string;
		row: DesktopCodeRequestRow;
	} | null>(null);
	const ledger = preview?.refused ? undefined : preview?.ledgerIdentity;
	const url = parsed.canonicalUrl;
	const transient = sourceRow
		? sourceRow.fetch_state === "pending"
		: preview?.refreshing;
	const prior = last.current;
	const row =
		transient && prior && prior.ledger === ledger && prior.url === url
			? prior.row
			: sourceRow;
	useLayoutEffect(() => {
		last.current =
			ledger && row?.summary && !row.link_only ? { ledger, url, row } : null;
	}, [ledger, url, row]);
	return { row, sourceRow, intent: preview?.intent };
}

/** Only mounted inside Radix's open portal. Keeping the reader on the chat
 * side of this boundary means standalone markdown doesn't import the desktop
 * feed and store, let alone subscribe to them. Overview row cards pass no URL
 * identity for lookup: their own row is already authoritative. */
export const CodeRequestPreview: FC<
	PreviewProps & { parsed?: ParsedCodeRequestUrl }
> = ({ parsed, ...props }) => {
	const read = useContext(PreviewContext);
	return read && parsed
		? read.render({ ...props, parsed })
		: props.children(false);
};
