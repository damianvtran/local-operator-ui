import {
	type ProviderLoginState,
	primaryMethod,
} from "@features/providers/provider-labels";
import type {
	DesktopProvider,
	ProviderMethod,
} from "@shared/api/local-operator/desktop-api";

/*
 * THE MODEL-PROVIDER HALF of the trusted resolver, deliberately split from the
 * MCP half in `inline-provider-login-model.ts`.
 *
 * WHY A SEPARATE MODULE. `provider-grid.tsx` and `provider-detail.tsx` re-resolve
 * a staged intent against the current census, so they import this resolver. The
 * MCP half reaches `@assets/plugin-logos` (65 brand PNGs), the plugin directory
 * and the integrations stack. Importing that from the provider surfaces made
 * every bundle of the grid or the detail panel carry the whole plugin stack and
 * fail in each suite whose esbuild config has no `@assets` alias or image loader
 * (backend-error-surfaces, provider-grid-pin, provider-detail-remount,
 * provider-key-mask). The provider surfaces own a redacted census and nothing
 * else, so this module imports only `provider-labels` and TYPES. Keep it that
 * way: `inline-provider-login-bundle-isolation.test.mjs` fails on a path to the
 * plugin stack from either surface.
 */

export type ProviderLoginStatus =
	| "connected"
	| "stale"
	| "disconnected"
	| "unknown";

export type ModelProviderLoginResolution = {
	kind: "model_provider";
	id: string;
	row: DesktopProvider | null;
	method: ProviderMethod | null;
	status: ProviderLoginStatus;
	/** True means render only the non-auth Settings destination, not a provider card. */
	fallback: boolean;
	identity: string | null;
	action: {
		kind: "sign_in" | "settings";
		methodId: string | null;
		/** The provider identifier `auth.start` takes (`method.id`, distinct from chooser `method_id`). */
		startId: string | null;
	} | null;
};

const modelFallback = (id: string): ModelProviderLoginResolution => ({
	kind: "model_provider",
	id,
	row: null,
	method: null,
	status: "unknown",
	fallback: true,
	identity: null,
	action: { kind: "settings", methodId: null, startId: null },
});

/** Only redacted census fields participate; grants and configured never do. */
export function modelProviderLoginIdentity(
	row: DesktopProvider,
	method: ProviderMethod | null,
): string {
	return JSON.stringify([
		row.id,
		row.storage_id,
		row.name,
		row.brand ?? null,
		row.state ?? null,
		row.sign_in_required ?? null,
		row.has_credential,
		method?.id ?? null,
		method?.method_id ?? null,
		method?.kind ?? null,
		row.auth_methods.map((candidate) => [
			candidate.id,
			candidate.method_id,
			candidate.kind,
		]),
	]);
}

/**
 * Resolve a model-provider target exclusively against the current redacted census.
 * A configured flag without an authoritative state is deliberately insufficient.
 */
export function resolveModelProviderLogin(
	id: string,
	rows: readonly DesktopProvider[],
	signIn: ProviderLoginState | null,
): ModelProviderLoginResolution {
	const row = rows.find((candidate) => candidate?.id === id);
	if (!row) return modelFallback(id);
	if (
		typeof row.name !== "string" ||
		!row.name.trim() ||
		typeof row.local !== "boolean" ||
		typeof row.credential_optional !== "boolean" ||
		typeof row.has_credential !== "boolean" ||
		!Array.isArray(row.auth_methods) ||
		(row.sign_in_required !== undefined &&
			typeof row.sign_in_required !== "boolean")
	) {
		return { ...modelFallback(id), row };
	}
	const method = primaryMethod(row.auth_methods);
	if (
		row.local ||
		row.credential_optional ||
		!method ||
		(method.kind !== "browser" && method.kind !== "device") ||
		typeof method.id !== "string" ||
		!method.id.trim() ||
		typeof method.method_id !== "string" ||
		!method.method_id.trim() ||
		typeof method.label !== "string"
	) {
		return { ...modelFallback(id), row, method };
	}
	if (row.state === undefined && row.sign_in_required === undefined) {
		return { ...modelFallback(id), row, method };
	}

	const identity = modelProviderLoginIdentity(row, method);
	const settings: ModelProviderLoginResolution = {
		kind: "model_provider",
		id,
		row,
		method,
		status: "unknown",
		fallback: false,
		identity,
		action: { kind: "settings", methodId: null, startId: null },
	};
	if (signIn === null || signIn === "unverified") return settings;

	let status: ProviderLoginStatus;
	if (signIn === "refused") {
		status =
			row.has_credential || row.state === "logged_in" || row.state === "env_key"
				? "stale"
				: "disconnected";
	} else if (row.sign_in_required === true) {
		if (row.state === "logged_in" || row.state === "env_key") {
			status = row.has_credential ? "stale" : "unknown";
		} else if (row.state === "needs_login" || row.state === undefined) {
			status = row.has_credential ? "stale" : "disconnected";
		} else {
			status = "unknown";
		}
	} else {
		switch (row.state) {
			case "logged_in":
			case "env_key":
				status = row.has_credential ? "connected" : "unknown";
				break;
			case "needs_login":
				status = row.has_credential ? "stale" : "disconnected";
				break;
			default:
				status = "unknown";
		}
	}

	if (status === "connected") {
		return {
			kind: "model_provider",
			id,
			row,
			method,
			status,
			fallback: false,
			identity,
			action: null,
		};
	}
	if (status === "unknown") return settings;
	return {
		kind: "model_provider",
		id,
		row,
		method,
		status,
		fallback: false,
		identity,
		action: {
			kind: "sign_in",
			methodId: method.method_id,
			startId: method.id,
		},
	};
}
