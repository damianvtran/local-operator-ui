import { desktopKeys } from "@shared/api/local-operator/desktop-hooks";
import { t } from "@shared/i18n";
import { type Query, type QueryClient, hashKey } from "@tanstack/react-query";
import { createElement } from "react";
import type {
	DesktopMcpState,
	McpCatalog,
	McpCatalogOperation,
	McpConnectionFailure,
} from "../../../../shared/desktop-control-contract";
import { showWarningToast } from "./toast-manager";

// Same identifier grammar as desktop-contract's mcpServerName. A malformed
// reply must not smuggle arbitrary text into the only interpolated label.
const SERVER_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;

// Only the backend knows which request failed. Never parse a status out of
// provider prose, or quote a refusal (which can include a URL or credential).
function warn(
	name: string,
	failure?: McpConnectionFailure,
	legacy?: string | null,
) {
	if (typeof name !== "string" || !SERVER_NAME.test(name)) return false;
	if (!failure) {
		// Exact public constants in older mcp/manager.py, not guesses about
		// auth-required, a refresh lock, or an unconfirmed local exchange.
		if (
			legacy !== "the server returned no token" &&
			legacy !== "cannot reach the server"
		)
			return false;
	} else if (failure.kind !== "provider" && failure.kind !== "network")
		return false;
	const status = failure?.kind === "provider" ? failure.http_status : undefined;
	const hasStatus =
		typeof status === "number" &&
		Number.isInteger(status) &&
		(status === 408 || status === 429 || (status >= 500 && status < 600));
	showWarningToast(t("ui.common.connection.mcp_failed", { server: name }), {
		// A press and the active inventory can learn about the same attempt in
		// either order. Update one visible card, even on another explicit retry.
		id: `mcp-connection:${name}`,
		// Sonner hardcodes dark grey on its description even on dark grounds.
		// Use the theme's secondary ink without replacing the shared card.
		description: createElement(
			"span",
			{ className: "text-ink-muted" },
			hasStatus
				? t("ui.common.connection.mcp_provider_http", { status })
				: t("ui.common.connection.mcp_check_status"),
		),
	});
	return true;
}

const REMINDER_INTERVAL_MS = 30 * 60 * 1000;

type Warning = { sessionId: string; shownAt: number; recovered: boolean };
const warningsByClient = new WeakMap<
	QueryClient,
	{
		capabilities: Query | undefined;
		bridge: object | undefined;
		servers: Map<string, Warning>;
	}
>();

function currentWarnings(client: QueryClient, now: number) {
	// All chats share the backend's capabilities query. Its identity survives
	// polling and inventory eviction, but not clearing the client on re-pair.
	const capabilities = client
		.getQueryCache()
		.get(hashKey(desktopKeys.capabilities));
	const bridge = globalThis.window?.api?.desktop;
	let scope = warningsByClient.get(client);
	if (
		!scope ||
		scope.capabilities !== capabilities ||
		scope.bridge !== bridge
	) {
		scope = { capabilities, bridge, servers: new Map() };
		warningsByClient.set(client, scope);
	}
	// Age out even removed servers on the existing polls, without a timer.
	for (const [name, warning] of scope.servers) {
		if (now - warning.shownAt >= REMINDER_INTERVAL_MS)
			scope.servers.delete(name);
	}
	return scope.servers;
}

export function reportMcpConnections(
	client: QueryClient,
	sessionId: string,
	state: DesktopMcpState | McpCatalog | undefined,
	attemptedName?: string,
) {
	if (
		!state ||
		!Array.isArray(state.servers) ||
		("cold" in state && state.cold)
	)
		return false;
	if ("session_id" in state && state.session_id !== sessionId) return false;
	const now = Date.now();
	const warned = currentWarnings(client, now);
	for (const row of state.servers) {
		if (
			!row ||
			typeof row !== "object" ||
			(attemptedName && row.name !== attemptedName)
		)
			continue;
		if ("status_basis" in row && row.status_basis !== "live") continue;
		const previous = warned.get(row.name);
		if (
			row.status === "connected" ||
			(row.transport !== "http" && row.transport !== "remote_url")
		) {
			// Only rearm the chat that raised the warning. Its recovery is
			// not evidence that another runtime's ongoing failure is new.
			if (previous?.sessionId === sessionId) previous.recovered = true;
			if (attemptedName) return true;
			continue;
		}
		if (
			!attemptedName &&
			previous &&
			!(previous.recovered && previous.sessionId === sessionId)
		)
			continue;
		// A failed exchange can leave a retry pending or require sign-in. The
		// structured evidence is authoritative even then, unlike legacy prose.
		const legacy =
			"status_basis" in row
				? row.status === "error" && row.status_reason
				: row.status === "disconnected" && row.startup_failure;
		if (warn(row.name, row.connection_failure, legacy || null)) {
			// Explicit attempts still get feedback. Only a publication, never a
			// suppressed poll or chat switch, starts a new reminder window.
			warned.set(row.name, { sessionId, shownAt: now, recovered: false });
			if (attemptedName) return true;
		}
	}
	return false;
}

export function reportMcpTest(
	catalog: McpCatalog,
	name: string,
	operation?: McpCatalogOperation | null,
) {
	if (
		operation &&
		(operation.action !== "test" ||
			operation.name !== name ||
			operation.status !== "failed")
	)
		return;
	const row = catalog.servers.find((server) => server.name === name);
	if (row?.transport !== "remote_url") return;
	// A live overlay can hide the probe with a different runtime's result.
	// Never attribute that runtime's old failure to this Test.
	const probe =
		row.status_basis === "probe" && row.status !== "connected"
			? row
			: undefined;
	warn(
		name,
		operation?.connection_failure ?? probe?.connection_failure,
		operation?.message ?? probe?.status_reason,
	);
}
