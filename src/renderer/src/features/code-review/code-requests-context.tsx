/**
 * The active conversation's code-request ledger, indexed for inline PR/MR pills.
 *
 * WHY A CONTEXT AND NOT A PROP. Inline PR/MR pills render inside
 * `MarkdownAnchor`, `TeamBridgeMarkdown` and `ProjectMarkdown` — surfaces that
 * do not own a conversation's query and often mount with no session at all
 * (Storybook, Projects, Team Bridge, draft panes). Providing the map once where
 * `codeRows` already lives (`ChatContent`, mirroring `CanvasPaneProvider`) lets
 * every inline pill enrich itself with live title/state/CI/excerpt metadata
 * without threading props through the transcript's memoised rows, while surfaces
 * outside a chat session receive `null` and render a clean URL-parsed pill with
 * zero network requests.
 */

import type { FC, ReactNode } from "react";
import { createContext, useContext, useMemo } from "react";
import type { DesktopCodeRequestRow } from "../../../../shared/desktop-contract";
import { canonicalCodeRequestKey } from "./code-request-url";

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
 * `${host}/${project}${sigil}${number}` (plus normalized `github.com/...` when
 * a row was recorded under `www.github.com`).
 */
export function indexCodeRequestRows(
	rows: ReadonlyArray<DesktopCodeRequestRow>,
): ReadonlyMap<string, DesktopCodeRequestRow> {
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
			if (host === "www.github.com") {
				const normalized = canonicalCodeRequestKey(
					"github.com",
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
	children: ReactNode;
}> = ({ rows, children }) => {
	/*
	 * Memoised on `rows` identity: the transcript re-renders per streaming delta,
	 * and rebuilding the map on unchanged query data would re-render every pill
	 * in every settled message row.
	 */
	const value = useMemo(() => indexCodeRequestRows(rows), [rows]);
	return (
		<CodeRequestsContext.Provider value={value}>
			{children}
		</CodeRequestsContext.Provider>
	);
};

/** The current session's indexed code-request rows, or `null` outside a session. */
export const useCodeRequestsMap = (): ReadonlyMap<
	string,
	DesktopCodeRequestRow
> | null => useContext(CodeRequestsContext);
