import { t } from "@shared/i18n";
/**
 * The data half of Settings > Integrations: one document, whichever route
 * serves it, plus the controls that change it.
 *
 * ## Two routes, picked by capability
 *
 * - `mcp_catalog` advertised: the SESSIONLESS catalog. Nothing here needs a
 *   conversation, a runtime or a model provider - the page can be set up on a
 *   fresh install (UX walk U5). The active conversation, when there is one,
 *   only lends its cwd (so project servers show) and its id (so a warm runtime
 *   overlays live status).
 * - Absent: the session route this page used before. It still needs a
 *   conversation, so with none active it borrows the newest roster row as it
 *   always did. The rows go through `catalogFromSessionState` so the page
 *   renders one vocabulary on both routes.
 *
 * ## Polling
 *
 * The list re-reads every 2 s ONLY while a row is connecting or an operation is
 * running (`integrationsPollInterval`), and a control's answer is written
 * straight into the cache: every catalog POST returns the whole document, so
 * invalidate-and-refetch - which read back the transitional "connecting" a
 * reload had just produced and then never asked again - is gone.
 */

import {
	DesktopControlError,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	controlMcpCatalog,
	fetchMcpCatalog,
	mcpCatalogKeys,
	storeMcpCatalogCredentials,
} from "@shared/api/local-operator/mcp-catalog";
import { fetchMcpList, mcpKeys } from "@shared/api/local-operator/mcp-list";
import {
	type CanonicalSessionRow,
	// Ported from main's #505 (`feat/sidebar-lazy-chats`): the page a borrow
	// asks for is the WIDEST one, not the catalogue's head page.
	LEGACY_CATALOGUE_PAGE,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	reportMcpConnections,
	reportMcpTest,
} from "@shared/utils/mcp-connection-warning";
import { type QueryKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopRequest } from "../../../../../../shared/desktop-contract";
import type {
	DesktopMcpState,
	McpCatalog,
} from "../../../../../../shared/desktop-control-contract";
import {
	CONTROL_SETTLE_MS,
	INTEGRATIONS_POLL_MS,
	type IntegrationDocument,
	ROW_MEMORY_STORAGE_KEY,
	type RowMemories,
	type RowMemory,
	advanceMemories,
	catalogFromSessionState,
	folderUnavailableFor,
	integrationsPollInterval,
	memoriesTable,
	memoryFor,
	replaceControlLabel,
	seedMemories,
} from "./integration-model";

/**
 * The conversation the FALLBACK route borrows when none is active.
 *
 * Only the session route needs this: its reads and writes are addressed to a
 * session. Newest by `updated_at`, the roster's own order breaking ties.
 *
 * WHAT "NEWEST" MEANS UNDER A PAGED CATALOGUE, ported with main's #505 and
 * stated because the shorter claim above says more than this function can know.
 * The rows handed in are the rows the CLIENT HOLDS - the head page plus whatever
 * the reader has extended - and a head page is ranked by ATTENTION (pinned,
 * then live, then the wake band), which is not mtime order. So this is "the most
 * recent conversation this client is holding" and NOT "the newest conversation
 * in the store": one older than the head page's own floor, or sitting in a
 * collapsed group, is not a candidate here. That is still the right conversation
 * to borrow for the question the caller asks - whether a server EXISTS, which
 * the user config answers the same way for every cwd-derived set - and it is the
 * honest scope of the answer.
 */
export const newestRosterRow = (
	rows: readonly CanonicalSessionRow[],
): CanonicalSessionRow | null =>
	rows.reduce<CanonicalSessionRow | null>((best, row) => {
		if (!best) return row;
		return (row.updated_at ?? 0) > (best.updated_at ?? 0) ? row : best;
	}, null);

const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;

/**
 * The cwd a conversation lends the catalog, or null for the backend's default.
 *
 * Only an ABSOLUTE path is lent: the store's default cwd is the literal `~`,
 * which the backend would refuse with a 422, and which means the home directory
 * anyway - exactly what an omitted cwd resolves to.
 */
export const catalogCwdFor = (
	cwd: string | null | undefined,
): string | null => {
	const value = cwd?.trim();
	if (!value) return null;
	return value.startsWith("/") || WINDOWS_ABSOLUTE.test(value) ? value : null;
};

/**
 * The folder a conversation works in, read out of its snapshot.
 *
 * WHY THE ROSTER IS NOT ENOUGH (QA round 1, Q1). `GET /v1/desktop/sessions`
 * rows carry no `cwd`: only a row that THIS renderer created in its lifetime
 * has one, so after an app reload - or for a chat started in the TUI - the page
 * asked for the HOME catalog and every project-scoped server disappeared. The
 * snapshot carries it (`GET /v1/desktop/sessions/<id>` answers
 * `payload.frontend.snapshot.cwd`, verified against the backend head), so that
 * is where it is resolved from.
 *
 * Every step is defensive: this walks a document that is not part of the typed
 * contract, and a layer that is missing must answer "unknown folder" - which
 * falls back to the home catalog - rather than throw inside a render.
 */
export function sessionCwdFromSnapshot(snapshot: unknown): string | null {
	const payload = (snapshot as { payload?: unknown } | null | undefined)
		?.payload;
	const frontend = (payload as { frontend?: unknown } | null | undefined)
		?.frontend;
	const state = (frontend as { snapshot?: unknown } | null | undefined)
		?.snapshot;
	const cwd = (state as { cwd?: unknown } | null | undefined)?.cwd;
	return typeof cwd === "string" && cwd.trim() ? cwd : null;
}

/**
 * Where the last known folder per conversation is kept.
 *
 * The snapshot read is a round trip, and the reload case is exactly the one
 * where the page would otherwise paint the home catalog first and the project
 * rows a moment later. Storage is passed in rather than reached for, so the
 * resolution can be tested without a DOM.
 */
export const CATALOG_CWD_STORAGE_KEY =
	"local-operator.settings.integrations.last-cwd";
export type CwdStorage = Pick<Storage, "getItem" | "setItem">;

export function rememberCatalogCwd(
	sessionId: string,
	cwd: string | null,
	storage: CwdStorage | null = typeof localStorage === "undefined"
		? null
		: localStorage,
): void {
	/*
	 * Only an absolute path is stored, through the same predicate that decides
	 * what the page may LEND: the store's default cwd is the literal `~`, and a
	 * remembered `~` would overwrite a real folder and send the next reload back
	 * to the home catalog - which is the regression this exists to fix.
	 */
	const remembered = catalogCwdFor(cwd);
	if (!sessionId || !remembered || !storage) return;
	try {
		const raw = storage.getItem(CATALOG_CWD_STORAGE_KEY);
		const table = raw ? (JSON.parse(raw) as Record<string, string>) : {};
		if (table[sessionId] === remembered) return;
		storage.setItem(
			CATALOG_CWD_STORAGE_KEY,
			JSON.stringify({ ...table, [sessionId]: remembered }),
		);
	} catch {
		// A full or unavailable store is not a reason to fail a render: the
		// snapshot read is still the authority, and this is only the first paint.
	}
}

/**
 * Where the SETTLED row memories are kept between reloads.
 *
 * WHY: the backend publishes no observation time on a `stored` row, so a reading
 * this page holds only in a ref dies with the reload and the row decays to
 * "Ready" - measured twice from a real reload of an expired check (U10/Q1). The
 * page is the only party that watched the transition, so this is where it is
 * kept. The pure half (which entries, and how they are validated) is in
 * `integration-model.ts`; this half is only the I/O.
 */
export type MemoryStorage = Pick<Storage, "getItem" | "setItem">;

/** The store's own shape, kept as `unknown` until each entry is validated. */
const memoryStorage = (): MemoryStorage | null =>
	typeof localStorage === "undefined" ? null : localStorage;

export function readRowMemoryTable(
	storage: MemoryStorage | null = memoryStorage(),
): Record<string, unknown> {
	if (!storage) return {};
	try {
		const raw = storage.getItem(ROW_MEMORY_STORAGE_KEY);
		if (!raw) return {};
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return {};
		return parsed as Record<string, unknown>;
	} catch {
		/*
		 * A store that cannot be read is a page with NO memory, not a failed
		 * render: every row still paints, reading exactly as it would on a first
		 * run, which is the honest answer when nothing can be recalled.
		 */
		return {};
	}
}

/**
 * The most entries the store keeps.
 *
 * MERGED, not replaced, because a document is not the whole picture: the session
 * route lists a subset of the rows the catalog route does, so pruning to the
 * rows in hand would throw away readings a later route still needs (U17's lesson
 * one layer down). The cap is the bound on that growth, and it is far above the
 * handful of entries a machine with, say, a dozen servers and a few projects
 * ever produces.
 */
export const ROW_MEMORY_STORAGE_LIMIT = 256;

export function writeRowMemories(
	table: Record<string, RowMemory>,
	storage: MemoryStorage | null = memoryStorage(),
): void {
	if (!storage) return;
	try {
		const next: Record<string, unknown> = {
			...readRowMemoryTable(storage),
			...table,
		};
		const keys = Object.keys(next);
		if (keys.length > ROW_MEMORY_STORAGE_LIMIT) {
			const kept: Record<string, unknown> = {};
			for (const key of keys.slice(-ROW_MEMORY_STORAGE_LIMIT))
				kept[key] = next[key];
			storage.setItem(ROW_MEMORY_STORAGE_KEY, JSON.stringify(kept));
			return;
		}
		storage.setItem(ROW_MEMORY_STORAGE_KEY, JSON.stringify(next));
	} catch {
		// Same rule as the reader: a full or unavailable store is not a failed
		// render, and every rule that needs memory stands down without it.
	}
}

/**
 * What a credentials write answers with, in the page's own words.
 *
 * Extracted from the two routes that call it - catalog and session - which had
 * drifted into two copies of the same sentences, and made a value the suite can
 * assert: rewording or deleting the `invalid_target` sentence used to leave the
 * suite green, because it existed only inside a callback (n-3).
 */
export function credentialsRefusalMessage(
	code: string | null | undefined,
	failedIds: readonly string[],
	values: Record<string, string>,
): string | null {
	if (code === "saved") return null;
	if (code === "replace_confirmation_required") {
		/*
		 * NAME THE CONTROL THE DIALOG ACTUALLY DRAWS. The sentence used to say
		 * "Replace saved values", a plural label the dialog stopped using in round
		 * 2 - and on a keyless row it named a control that was not on screen at
		 * all, which is the dead end U15 was raised for. The label is derived the
		 * same way the checkbox derives it, so the two cannot drift again.
		 */
		const label = replaceControlLabel(Object.keys(values).length);
		return t(
			"ui.settings.integrations.use_integrations.a_saved_value_already_exists_for_this_key_tick_label_to_overwrite",
			{ label: String(label) },
		);
	}
	if (code === "invalid_target")
		/*
		 * `add_key`'s own refusal (backend #1511), and it is nothing to do with the
		 * store: the header cannot carry the key - the transport owns it, it is
		 * already set on the server, or the name is not a header. NOTHING WAS
		 * WRITTEN, and saying so is the difference between a user fixing the header
		 * and a user hunting a lock that is not locked (R2-1).
		 */
		return t(
			"ui.settings.integrations.use_integrations.that_header_can_t_carry_this_key_it_may_already_be_set_on_the_ser",
		);
	const failed = failedIds.length ? failedIds : Object.keys(values);
	return t("ui.settings.integrations.use_integrations.keys_not_saved", {
		keys: String(failed.join(", ")),
	});
}

/**
 * Forget a conversation's remembered folder.
 *
 * Called when the backend refuses the folder itself (`invalid_cwd`): the
 * directory was deleted or renamed under the app, so the remembered path is not
 * a fact any more, and leaving it in place would re-ask with it on the next
 * reload and dead-end the page again (R2-4).
 */
export function forgetCatalogCwd(
	sessionId: string | undefined,
	storage: CwdStorage | null = typeof localStorage === "undefined"
		? null
		: localStorage,
): void {
	if (!sessionId || !storage) return;
	try {
		const raw = storage.getItem(CATALOG_CWD_STORAGE_KEY);
		if (!raw) return;
		const table = JSON.parse(raw) as Record<string, string>;
		if (!(sessionId in table)) return;
		const next = { ...table };
		delete next[sessionId];
		storage.setItem(CATALOG_CWD_STORAGE_KEY, JSON.stringify(next));
	} catch {
		// Same rule as the writer: a store that fails is not a failed render.
	}
}

/**
 * Whether a query error is the backend refusing the FOLDER.
 *
 * Read by code, not by message: `invalid_cwd` is a contract value, and matching
 * a sentence would break the moment the backend reworded its own text (R2-4).
 */
export const catalogQueryErrorIsInvalidCwd = (error: unknown): boolean =>
	Boolean(
		error &&
			typeof error === "object" &&
			"code" in error &&
			(error as { code?: unknown }).code === "invalid_cwd",
	);

/**
 * The folder to ask with, given one the backend has refused.
 *
 * A refused folder is DROPPED rather than retried: `invalid_cwd` says the path
 * does not exist, so every ask with it repeats the refusal, and the page a user
 * then sees is one error screen, no rows, and a Retry that cannot work. Dropped,
 * the query re-keys to the folderless (global) catalog - the most useful thing
 * that is still true (R2-4).
 */
export const cwdAfterRefusal = (
	resolved: string | null,
	refused: string | null,
): string | null =>
	refused !== null && resolved === refused ? null : resolved;

export function rememberedCatalogCwd(
	sessionId: string | undefined,
	storage: CwdStorage | null = typeof localStorage === "undefined"
		? null
		: localStorage,
): string | null {
	if (!sessionId || !storage) return null;
	try {
		const raw = storage.getItem(CATALOG_CWD_STORAGE_KEY);
		if (!raw) return null;
		const table = JSON.parse(raw) as Record<string, unknown>;
		const value = table[sessionId];
		return typeof value === "string" ? value : null;
	} catch {
		return null;
	}
}

/** A catalog control, as the section asks for one. */
export type IntegrationControl =
	| { action: "test" | "login" | "reauth" | "logout"; name: string }
	| { action: "remove"; name: string; scope: "global" | "project" }
	| { action: "cancel"; operationId: string }
	| {
			action: "add";
			name: string;
			scope: "global" | "project";
			command?: string;
			args?: string[];
			url?: string;
	  }
	/** Session-route only: a warm runtime's live connection. */
	| { action: "connect" | "disconnect" | "reload"; name: string };

type CatalogControlBody = Extract<
	DesktopRequest,
	{ op: "mcp.catalog.control" }
>["control"];
type SessionControlBody = Extract<
	DesktopRequest,
	{ op: "mcp.control" }
>["control"];

/**
 * A control as the catalog route takes it, or null for a verb it does not have.
 *
 * `connect`/`disconnect`/`reload` are about ONE runtime's live connection and
 * stay on the session route (contract delta c), so they have no catalog body.
 * Writes and grants carry `confirmed: true` because the press IS the
 * confirmation - Remove has already asked "Remove X?" by the time it gets here.
 */
/**
 * What a control verb is asking the row to become.
 *
 * The window's early stop needs it (Q1): "a live read arrived" is not the same
 * fact as "the live runtime agreed with the press", and treating them as one is
 * what let a Disconnect close its own window on a read that still said
 * `connected`. A verb that neither claims nor denies a connection - a Test, a
 * Reload, a Remove - expects to be CONNECTED only if it is the verb that
 * provisions one.
 */
export const controlExpectation = (request: {
	action: string;
}): "connected" | "disconnected" =>
	request.action === "disconnect" ? "disconnected" : "connected";

export function catalogControlBody(
	request: IntegrationControl,
): CatalogControlBody | null {
	switch (request.action) {
		case "cancel":
			return { action: "cancel", operation_id: request.operationId };
		case "connect":
		case "disconnect":
		case "reload":
			return null;
		case "test":
			return { action: "test", name: request.name };
		default:
			return { ...request, confirmed: true };
	}
}

/**
 * The same control as the older session route takes it.
 *
 * That route has no probe-only verb, so `test` becomes its awaited reconnect -
 * the nearest thing it has that answers "does this server start".
 */
export function sessionControlBody(
	request: IntegrationControl,
): SessionControlBody {
	switch (request.action) {
		case "cancel":
			return { action: "cancel", operation_id: request.operationId };
		case "test":
		case "connect":
			return { action: "connect", name: request.name };
		case "reload":
			return { action: "reload", name: request.name };
		case "add":
			return request;
		case "remove":
			return { ...request, confirmed: true };
		default:
			// login | reauth | logout | disconnect: the grant verbs and the one
			// live verb that asks, all confirmed by the press itself.
			return { action: request.action, name: request.name, confirmed: true };
	}
}

export type UseIntegrations = {
	/** Whether the page can do anything at all (either route negotiated). */
	enabled: boolean;
	/** Which route is serving the document. */
	route: "catalog" | "session" | null;
	/** The requested cwd, not the backend's resolved absolute `document.cwd`. */
	catalogCwd: string | null;
	/** Hold paired shelf reads until the folder is known (or has fallen back). */
	resolvingCwd: boolean;
	/** The session the fallback route is reading, when it is one. */
	sessionId: string | null;
	/** The conversation the fallback BORROWED, so the page can say which. */
	borrowed: CanonicalSessionRow | null;
	/** True when the fallback has no conversation at all to read through. */
	noConversation: boolean;
	document: IntegrationDocument | undefined;
	/**
	 * The same document, read from the cache ON DEMAND rather than carried by a
	 * render (QA round 3, Q-1). A poll whose payload is deeply equal to the cached one
	 * keeps its reference, so nothing gated on `document`'s identity need run again -
	 * this answers with what the last poll wrote either way, and it is what lets the
	 * page's focus rule see a row whose operation is still in flight.
	 */
	readDocument: () => IntegrationDocument | undefined;
	isLoading: boolean;
	isError: boolean;
	/** True while the chat's folder is one the backend refused (`invalid_cwd`). */
	folderUnavailable: boolean;
	refetch: () => void;
	/**
	 * Run a control. Resolves to the id of the operation it started (a sign-in or
	 * a test), or null when it started none; rejects with the transport's error.
	 */
	control: (request: IntegrationControl) => Promise<string | null>;
	/**
	 * What the page remembers about each row between reads (see `RowMemory`):
	 * the last good check, the group a running operation is pinned to, and
	 * whether a sign-in revealed that the server takes a key rather than a grant.
	 */
	memories: RowMemories;
	/**
	 * Record that a row's sign-in was refused because the server publishes no
	 * OAuth metadata (`oauth_unsupported`), which is what makes the key route
	 * the one to offer (U3). A refusal carries no operation, so this cannot be
	 * derived from the document the way a failed sign-in can.
	 */
	markNeedsKey: (name: string) => void;
	/** Store a server's key values, then test it. Resolves whether it saved. */
	storeKeys: (
		name: string,
		values: Record<string, string>,
		confirmedReplace: string[],
		/** `add_key`'s header: set only when the config declares no reference. */
		header?: string,
	) => Promise<{ saved: boolean; message: string | null }>;
};

export function useIntegrations({
	sessionId: activeSessionId,
}: {
	sessionId?: string;
}): UseIntegrations {
	const capabilities = useDesktopCapabilities();
	const catalogEnabled = desktopFeatureEnabled(
		capabilities.data,
		"mcp_catalog",
	);
	const sessionEnabled = desktopFeatureEnabled(capabilities.data, "mcp");
	const route = catalogEnabled ? "catalog" : sessionEnabled ? "session" : null;
	/*
	 * A folder the backend refused with `invalid_cwd`. Kept for the mount rather
	 * than persisted, because it is a fact about the DIRECTORY: what survives a
	 * reload is the forgetting below (R2-4).
	 */
	const [refusedCwd, setRefusedCwd] = useState<string | null>(null);
	const queryClient = useQueryClient();

	const roster = useCanonicalSessionsStore((state) => state.sessions);
	const fetchSessions = useCanonicalSessionsStore(
		(state) => state.fetchSessions,
	);
	const rosterLoading = useCanonicalSessionsStore((state) => state.loading);
	const active = useMemo(
		() => roster.find((row) => row.session_id === activeSessionId) ?? null,
		[roster, activeSessionId],
	);
	const borrowed = useMemo(
		() =>
			route === "session" && !activeSessionId ? newestRosterRow(roster) : null,
		[route, activeSessionId, roster],
	);
	const readSessionId =
		route === "session"
			? (activeSessionId ?? borrowed?.session_id ?? null)
			: null;

	/*
	 * The fallback's roster read, only when there is nothing to borrow yet - and
	 * THE SET, EXPLICITLY (ported from main's #505, round 3 Q-1 there): this page
	 * borrows the newest conversation the client holds, so what it wants is the
	 * widest roster it can get rather than the top of it. Asking for the head page
	 * would rank candidates by attention instead of mtime and could borrow a row
	 * that is not the newest one held. The read only happens when the sidebar's own
	 * has left the roster empty, so the cost is not paid twice.
	 */
	useEffect(() => {
		if (route !== "session" || activeSessionId || roster.length > 0) return;
		void fetchSessions(LEGACY_CATALOGUE_PAGE);
	}, [route, activeSessionId, roster.length, fetchSessions]);

	/*
	 * The folder an active conversation lends the catalog (Q1). The roster row
	 * is the freshest source when it has one; otherwise the conversation's
	 * snapshot is asked, because a reload or a chat started elsewhere leaves the
	 * roster row without a cwd and the project-scoped rows would vanish.
	 */
	const rosterCwd = route === "catalog" ? catalogCwdFor(active?.cwd) : null;
	const needsSnapshotCwd =
		route === "catalog" && Boolean(activeSessionId) && rosterCwd === null;
	const snapshotCwdQuery = useQuery<unknown, Error>({
		queryKey: ["desktop", "session-cwd", activeSessionId ?? ""],
		queryFn: () =>
			desktopResult<unknown>({
				op: "sessions.get",
				sessionId: activeSessionId ?? "",
			}),
		enabled: needsSnapshotCwd,
		// A conversation's folder does not move on its own; re-asking on every
		// focus would spend a round trip on the answer we already hold.
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const resolvingCwd = needsSnapshotCwd && !snapshotCwdQuery.isFetched;
	const resolvedCwd =
		rosterCwd ??
		catalogCwdFor(sessionCwdFromSnapshot(snapshotCwdQuery.data)) ??
		// Only after the snapshot has ANSWERED with nothing: until then a
		// remembered folder could be the one the user has since changed.
		(snapshotCwdQuery.isFetched
			? catalogCwdFor(rememberedCatalogCwd(activeSessionId))
			: null);
	const liveCwd = cwdAfterRefusal(resolvedCwd, refusedCwd);
	const cwd = route === "catalog" ? liveCwd : null;
	const overlay = route === "catalog" ? (activeSessionId ?? null) : null;
	const catalogKey = mcpCatalogKeys.catalog(cwd, overlay);

	// Every resolution is remembered, so the NEXT reload paints the right
	// catalog on its first frame instead of the home one.
	useEffect(() => {
		if (route !== "catalog" || !activeSessionId || !cwd) return;
		rememberCatalogCwd(activeSessionId, cwd);
	}, [route, activeSessionId, cwd]);

	/*
	 * THE WINDOW IS SET UP HERE, ABOVE THE QUERIES, and that placement is the
	 * point: React Query calls `refetchInterval` during the render that builds its
	 * options, so a `pollIntervalFor` declared later in this component body is in
	 * its temporal dead zone when it is first asked - measured on the built app as
	 * `ReferenceError: Cannot access 'ee' before initialization`, which took the
	 * whole Settings page down to a blank screen.
	 */
	/*
	 * After a control, the page keeps asking for a short BOUNDED window.
	 *
	 * Why it is needed at all: a live overlay answers or degrades inside the same
	 * second when it is up, and the query stops polling the moment nothing is
	 * "moving" - so without a window the page may never see a `live` read after
	 * the press, which is the only read that can CONFIRM what the user just did.
	 * Why it is bounded: a page that always asks spends a read every 2 s on a
	 * screen that is usually idle, and the window closes early as soon as a live
	 * read arrives.
	 */
	const settleUntilRef = useRef(0);
	const [settleUntil, setSettleUntil] = useState(0);
	/*
	 * WHAT the window is waiting for, not just that it is open.
	 *
	 * The window used to close as soon as ANY row arrived with a `live` basis, and
	 * the overlay is a live runtime for the whole page whenever one chat is warm -
	 * so a Disconnect closed its own window on the FIRST read, before the read that
	 * could confirm it had arrived. QA measured exactly that: one catalog GET in
	 * the twenty seconds after the press (Q1). The window now closes when THIS row
	 * has answered in the direction the user asked for, or when it runs out.
	 */
	const settlingRef = useRef<{
		name: string;
		expect: "connected" | "disconnected";
	} | null>(null);
	const startSettling = useCallback(
		(name: string, expect: "connected" | "disconnected") => {
			const until = Date.now() + CONTROL_SETTLE_MS;
			settleUntilRef.current = until;
			settlingRef.current = { name, expect };
			setSettleUntil(until);
		},
		[],
	);

	const pollIntervalFor = useCallback(
		(data: IntegrationDocument | undefined): number | false =>
			Date.now() < settleUntilRef.current
				? INTEGRATIONS_POLL_MS
				: integrationsPollInterval(data),
		[],
	);

	const catalogQuery = useQuery<McpCatalog, Error>({
		queryKey: catalogKey,
		queryFn: () => fetchMcpCatalog(cwd, overlay),
		/*
		 * Held until the folder is known: asking now would read the home
		 * catalog, paint an empty list, and then re-read - which is the reload
		 * regression (Q1) with extra steps.
		 */
		enabled: route === "catalog" && !resolvingCwd,
		staleTime: 10_000,
		refetchInterval: (query) => pollIntervalFor(query.state.data),
	});

	/*
	 * The refusal itself: note that this folder is gone and forget it, so the
	 * next reload cannot resolve back to it. `cwd` is null while this is true, so
	 * the query above has re-keyed to the global catalog by then and the page
	 * paints rows instead of an error (R2-4).
	 */
	const refusedFolder = catalogQueryErrorIsInvalidCwd(catalogQuery.error);
	useEffect(() => {
		if (!refusedFolder || !resolvedCwd || refusedCwd === resolvedCwd) return;
		setRefusedCwd(resolvedCwd);
		forgetCatalogCwd(activeSessionId);
	}, [refusedFolder, resolvedCwd, refusedCwd, activeSessionId]);

	/*
	 * The session route's document, under `mcp-list.ts`'s own key and fetch so the
	 * run panel and this page still share one cache entry for one session.
	 */
	const sessionQuery = useQuery<DesktopMcpState, Error>({
		queryKey: mcpKeys.list(readSessionId ?? ""),
		queryFn: () => fetchMcpList(readSessionId ?? ""),
		enabled: route === "session" && Boolean(readSessionId),
		staleTime: 10_000,
		refetchInterval: (query) =>
			pollIntervalFor(
				query.state.data
					? catalogFromSessionState(query.state.data, readSessionId ?? "")
					: undefined,
			),
	});

	const document = useMemo<IntegrationDocument | undefined>(() => {
		if (route === "catalog") return catalogQuery.data;
		if (route === "session" && sessionQuery.data && readSessionId)
			return catalogFromSessionState(sessionQuery.data, readSessionId);
		return undefined;
	}, [route, catalogQuery.data, sessionQuery.data, readSessionId]);

	/*
	 * THE DOCUMENT AS THE LAST READ OF IT STANDS, asked on demand (QA round 3, Q-1; UX
	 * round 3, U31): the `document` above is a RENDER's value, and a render is not
	 * something a poll is guaranteed to produce - React Query's structural sharing hands
	 * the same object back for a payload deeply equal to the cached one - so anything
	 * that has to answer "is this row still doing its own work" seconds into an
	 * operation cannot read its term off one. The read itself is `documentFromCache`,
	 * below: EXPORTED and a function of its arguments rather than of this hook's
	 * closure, because the only cells that reached it before read this call site as
	 * text (agent review round 4, MINOR 2).
	 */
	const readDocument = useCallback(
		(): IntegrationDocument | undefined =>
			documentFromCache({
				queryClient,
				route,
				catalogKey,
				sessionId: readSessionId,
			}),
		[route, catalogKey, queryClient, readSessionId],
	);

	/*
	 * A live read is the CONFIRMATION the window is waiting for, so it closes as
	 * soon as one arrives: the row is now being described by the runtime itself,
	 * which is the authority `memory.disconnectedAt` was standing in for.
	 */
	useEffect(() => {
		if (!settleUntil) return;
		const settling = settlingRef.current;
		if (!settling) return;
		const row = document?.servers.find(
			(server) => server.name === settling.name,
		);
		if (!row) return;
		/*
		 * The row's own answer, in the direction the user asked for. A `live` read
		 * of the RIGHT row is the only thing that can confirm a live verb - the
		 * runtime is the party that has to agree - and a `connected` status is
		 * enough for a connect however it was reached.
		 */
		const agreed =
			settling.expect === "connected"
				? row.status === "connected"
				: row.status_basis === "live" && row.status !== "connected";
		if (!agreed) return;
		settleUntilRef.current = 0;
		settlingRef.current = null;
		setSettleUntil(0);
	}, [document, settleUntil]);

	/*
	 * The memories are advanced INSIDE the memo rather than in an effect,
	 * because the group a running operation pins must be known to the very
	 * render that first sees the operation: an effect would lag one paint, which
	 * is precisely the frame the row would visibly jump on (F5). The reducer is
	 * idempotent for one document, so a double-invoked render cannot drift it.
	 */
	const memoriesRef = useRef<RowMemories>({});
	const [memoryEpoch, setMemoryEpoch] = useState(0);
	const memories = useMemo(() => {
		void memoryEpoch;
		memoriesRef.current = advanceMemories(
			/*
			 * Seeded from the store for the rows this page has not seen yet, and
			 * only those: a row already in the map carries a LATER reading than
			 * the store does - including a deliberate clear - so re-seeding would
			 * resurrect the value that clear removed (`seedMemories`). Read inside
			 * the memo rather than into a ref so a reload's FIRST render already
			 * has the reading, which is the frame the row paints on (Q1).
			 */
			seedMemories(memoriesRef.current, document, readRowMemoryTable()),
			document,
		);
		return memoriesRef.current;
	}, [document, memoryEpoch]);

	/*
	 * The store is written from the same object the rules read, and only when the
	 * entries changed: this effect runs on every poll tick while something is
	 * moving, and an unconditional write would be a `localStorage` write every
	 * 2 s for a page that is merely watching.
	 */
	const persistedRef = useRef("");
	useEffect(() => {
		const table = memoriesTable(memories, document);
		if (!Object.keys(table).length) return;
		const serialised = JSON.stringify(table);
		if (serialised === persistedRef.current) return;
		persistedRef.current = serialised;
		writeRowMemories(table);
	}, [memories, document]);

	const markNeedsKey = useCallback((name: string) => {
		const before = memoryFor(memoriesRef.current, name);
		if (before.needsKey) return;
		memoriesRef.current = {
			...memoriesRef.current,
			[name]: { ...before, needsKey: true },
		};
		setMemoryEpoch((epoch) => epoch + 1);
	}, []);

	/*
	 * The row's memory after a control the USER pressed (Q2).
	 *
	 * A Disconnect is the one that matters: the page re-reads the list once
	 * afterwards and then stops polling, and that read is measured landing on the
	 * config-only answer (the live overlay flapped 12 live / 8 config across 20
	 * reads inside a second), so the row went on saying "Worked just now" under
	 * Connected with no Connect offered while the backend said not connected. The
	 * user's own act contradicts "worked" whatever the next read says, so the
	 * remembered reading is dropped here and the row stops claiming health until
	 * a read says it is connected again - which is what clears `disconnectedAt`
	 * (`advanceMemories`).
	 */
	const markControlMemory = useCallback(
		(request: IntegrationControl) => {
			if (
				request.action !== "disconnect" &&
				request.action !== "connect" &&
				request.action !== "reload"
			)
				return;
			const before = memoryFor(memoriesRef.current, request.name);
			/*
			 * BOTH arms open the hold (`RowMemory.holdUntil`), because both are the
			 * user contradicting what the last read said, and the read that follows
			 * them is the overlay's flap half the time: measured 12 `live` against 8
			 * `config` across 20 identical reads inside a second (Q1).
			 */
			const holdUntil = Date.now() + CONTROL_SETTLE_MS;
			const next: RowMemory =
				request.action === "disconnect"
					? {
							...before,
							connectedAt: null,
							disconnectedAt: Date.now(),
							holdUntil,
						}
					: // Connecting clears the claim: the user is asking for it back, and
						// the read that follows is what confirms it.
						{ ...before, disconnectedAt: null, holdUntil };
			memoriesRef.current = { ...memoriesRef.current, [request.name]: next };
			/*
			 * The window is opened HERE rather than beside the call, because the two
			 * are one act: a site that remembers the press but forgets to keep asking
			 * is how the row went on claiming "Worked just now" for the whole sample
			 * (Q1), and every control site below now goes through this one path.
			 */
			startSettling(request.name, controlExpectation(request));
			setMemoryEpoch((epoch) => epoch + 1);
		},
		[startSettling],
	);

	// The catalog retains old operations and polls while a Test runs. Only a
	// Test started here earns feedback, once, when its own operation settles.
	const pendingTests = useRef(new Set<string>());
	useEffect(() => {
		const catalog = catalogQuery.data;
		if (!catalog || !pendingTests.current.size) return;
		for (const op of catalog.operations) {
			if (op.status === "running" || !pendingTests.current.delete(op.id))
				continue;
			reportMcpTest(catalog, op.name, op);
		}
	}, [catalogQuery.data]);

	const control = useCallback(
		async (request: IntegrationControl): Promise<string | null> => {
			if (route === "catalog") {
				const body = catalogControlBody(request);
				// A live-runtime verb has no catalog form; `liveControl` routes it.
				if (!body) return null;
				try {
					const next = await controlMcpCatalog(cwd, body);
					if (request.action === "test") {
						if (next.operation?.status === "running")
							pendingTests.current.add(next.operation.id);
						else reportMcpTest(next, request.name, next.operation);
					}
					queryClient.setQueryData(catalogKey, next);
					markControlMemory(request);
					return next.operation?.id ?? null;
				} catch (cause) {
					/*
					 * A REFUSAL CARRIES NO DOCUMENT (backend § 4.5), so the copy
					 * that says the list was refreshed is only true once it IS
					 * refreshed: the row the user just acted on may not exist any
					 * more, and `unknown_server` is the code that says so
					 * outright. Invalidate before rethrowing, so the refused
					 * control both reports the refusal and re-reads the rows (F2).
					 */
					if (cause instanceof DesktopControlError && cause.status === 409)
						void queryClient.invalidateQueries({ queryKey: catalogKey });
					throw cause;
				}
			}
			if (route === "session" && readSessionId) {
				const envelope = await desktopResult<{
					data?: DesktopMcpState | { id?: string };
				}>({
					op: "mcp.control",
					sessionId: readSessionId,
					control: sessionControlBody(request),
				});
				markControlMemory(request);
				const key = mcpKeys.list(readSessionId);
				// `connect`/`reload`/`remove` answer with the snapshot; a grant answers
				// with its operation, so only a document-shaped answer is written.
				const data = envelope?.data;
				if (data && "servers" in data && Array.isArray(data.servers)) {
					queryClient.setQueryData(key, data);
					if (request.action === "connect" || request.action === "test")
						reportMcpConnections(
							queryClient,
							readSessionId,
							data,
							request.name,
						);
					return null;
				}
				void queryClient.invalidateQueries({ queryKey: key });
				return data && "id" in data && typeof data.id === "string"
					? data.id
					: null;
			}
			return null;
		},
		[route, cwd, catalogKey, queryClient, readSessionId, markControlMemory],
	);

	/*
	 * A live-runtime verb (connect/disconnect/reload) on a catalog backend goes to
	 * the overlay session's own route, and the catalog is re-read afterwards so
	 * the overlay reflects it.
	 */
	const liveControl = useCallback(
		async (request: IntegrationControl): Promise<string | null> => {
			if (
				route === "catalog" &&
				overlay &&
				(request.action === "connect" ||
					request.action === "disconnect" ||
					request.action === "reload")
			) {
				let answered = false;
				try {
					const envelope = await desktopResult<{ data: DesktopMcpState }>({
						op: "mcp.control",
						sessionId: overlay,
						control: {
							action: request.action,
							name: request.name,
							...(request.action === "disconnect" ? { confirmed: true } : {}),
						},
					});
					if (request.action === "connect")
						answered = reportMcpConnections(
							queryClient,
							overlay,
							envelope?.data,
							request.name,
						);
				} catch (cause) {
					/*
					 * EVERY refusal, not only the 409s `control` recognises: the row's
					 * sentence says the list was refreshed, and the refresh used to
					 * happen only on the success path, so a refused connect or
					 * disconnect left the page on a document the backend had just
					 * contradicted (R2-5). Before the throw, so the sentence is true by
					 * the time it is printed.
					 */
					void queryClient.invalidateQueries({ queryKey: catalogKey });
					throw cause;
				}
				/*
				 * The user's own Disconnect is remembered BEFORE the re-read is
				 * awaited: the read can legitimately come back on the config-only
				 * answer, which is measured flapping with the live one inside the
				 * same second, and a row that then read "Worked just now" told the
				 * user their Disconnect had done nothing (Q2).
				 */
				markControlMemory(request);
				const before = queryClient.getQueryState(catalogKey)?.dataUpdateCount;
				await queryClient.invalidateQueries({ queryKey: catalogKey });
				// Older hosts can report the reason only on the live overlay. A
				// failed or skipped re-read must not replay a cached outage.
				if (!answered && request.action === "connect") {
					const after = queryClient.getQueryState<McpCatalog>(catalogKey);
					if (after?.status === "success" && after.dataUpdateCount !== before)
						reportMcpConnections(
							queryClient,
							overlay,
							after.data,
							request.name,
						);
				}
				return null;
			}
			return control(request);
		},
		[route, overlay, queryClient, catalogKey, control, markControlMemory],
	);

	const storeKeys = useCallback(
		async (
			name: string,
			values: Record<string, string>,
			confirmedReplace: string[],
			header?: string,
		): Promise<{ saved: boolean; message: string | null }> => {
			if (route === "catalog") {
				const result = await storeMcpCatalogCredentials(
					cwd,
					name,
					values,
					confirmedReplace,
					header,
				);
				if (result.catalog)
					queryClient.setQueryData(catalogKey, result.catalog);
				if (result.code !== "saved")
					return {
						saved: false,
						message: credentialsRefusalMessage(
							result.code,
							result.failed_ids,
							values,
						),
					};
				/*
				 * A saved key is only worth something once the server accepts it, so
				 * the save is followed by a test and the row settles from that.
				 *
				 * The follow-up is caught HERE rather than left to the caller: it
				 * runs after the values are already stored, and a failure reaching
				 * the dialog printed "The keys were not saved" about keys that
				 * were - inviting a re-entry that then answers
				 * `replace_confirmation_required` (F4). The row shows the server's
				 * state from here, and a failed follow-up is the row's news, not
				 * the dialog's.
				 */
				try {
					await control({ action: "test", name });
				} catch {
					// Deliberately swallowed: the save is the promise this call
					// makes, and it is kept.
				}
				return { saved: true, message: null };
			}
			if (route === "session" && readSessionId) {
				const stored = await desktopResult<{
					data?: { code?: string; failed_ids?: string[] };
				}>({
					op: "mcp.credentials.store",
					sessionId: readSessionId,
					name,
					values,
					confirmedReplace,
				});
				if (stored.data?.code !== "saved")
					return {
						saved: false,
						message: credentialsRefusalMessage(
							stored.data?.code,
							stored.data?.failed_ids ?? [],
							values,
						),
					};
				try {
					await control({ action: "connect", name });
				} catch {
					// Same reasoning as the catalog branch above (F4).
				}
				return { saved: true, message: null };
			}
			return { saved: false, message: null };
		},
		[route, cwd, catalogKey, queryClient, control, readSessionId],
	);

	const activeQuery = route === "catalog" ? catalogQuery : sessionQuery;
	const refetch = useCallback(() => {
		void activeQuery.refetch();
	}, [activeQuery]);

	return {
		enabled: route !== null,
		route,
		catalogCwd: cwd,
		resolvingCwd: route === "catalog" && (resolvingCwd || refusedFolder),
		sessionId: route === "catalog" ? overlay : readSessionId,
		borrowed,
		noConversation: route === "session" && !readSessionId && !rosterLoading,
		document,
		isLoading:
			capabilities.isLoading ||
			(route === "catalog" && (resolvingCwd || catalogQuery.isLoading)) ||
			(route === "session" &&
				(readSessionId ? sessionQuery.isLoading : rosterLoading)),
		isError: activeQuery.isError,
		/*
		 * "Only global integrations are shown" has to be sayable: a user whose
		 * chat folder was deleted must be told why the project rows are missing,
		 * rather than left to conclude the page is broken (R2-4).
		 */
		folderUnavailable: folderUnavailableFor(refusedCwd, resolvedCwd),
		refetch,
		readDocument,
		control: liveControl,
		storeKeys,
		memories,
		markNeedsKey,
	};
}

/*
 * THE DOCUMENT AS THE LAST READ OF IT STANDS, asked on demand (QA round 3, Q-1; UX
 * round 3, U31).
 *
 * WHY IT IS NOT THE HOOK'S `document`. That value is a RENDER's, and a render is not
 * something a poll is guaranteed to produce: React Query's structural sharing hands
 * the same object back for a payload deeply equal to the cached one, and an observer
 * that tracks only the props its render reads is not notified when none of them
 * changed - so for the whole length of a slow operation (`connecting` in every poll,
 * `pollIntervalFor` asking every 2 s) the section can re-render not at all. Anything
 * that has to answer "is this row still doing its own work" seconds into an operation
 * therefore cannot read its term off a render: it would keep the value the action
 * armed it with and drop the row's focus move mid-operation, which is the round-3
 * defect (QA round 3, Q-1).
 *
 * This reads the CACHE, which every poll writes whether or not the reference is
 * renewed, so the answer is fresh within one poll and independent of whether React
 * chose to paint. It is a READ and not a subscription: the caller is a rule with a
 * window to maintain, not a view.
 *
 * WHY IT IS EXPORTED AND TAKES ITS ARGUMENTS RATHER THAN CLOSING OVER THE HOOK'S (agent
 * review round 4, MINOR 2). Nothing in the tree exercised this body: a mutation that
 * made it `return undefined` - the load-bearing half of the round-3 fix - and the one
 * that made it `return document`, its revert one level down, both left
 * `scripts/integration-model.test.mjs` at 64/64, because the only cells that reached it
 * read the hook's CALL SITE as text. As a function of a cache and two keys it is
 * drivable with a fake client exactly as `focusHoldWindow` and `focusHoldRead` are, and
 * the hook's own `readDocument` is the one-line call it should always have been.
 */
export function documentFromCache(args: {
	/** The cache every poll writes; only `getQueryData` is read. */
	queryClient: { getQueryData: (key: QueryKey) => unknown };
	/** Which route is serving the document (`useIntegrations`' own union). */
	route: "catalog" | "session" | null;
	/** The catalog query's key, for the `catalog` route. */
	catalogKey: QueryKey;
	/** The conversation the fallback route reads through, when it has one. */
	sessionId: string | null;
}): IntegrationDocument | undefined {
	if (args.route === "catalog")
		return args.queryClient.getQueryData(args.catalogKey) as
			| McpCatalog
			| undefined;
	if (args.route === "session" && args.sessionId) {
		const data = args.queryClient.getQueryData(mcpKeys.list(args.sessionId)) as
			| DesktopMcpState
			| undefined;
		return data ? catalogFromSessionState(data, args.sessionId) : undefined;
	}
	return undefined;
}
