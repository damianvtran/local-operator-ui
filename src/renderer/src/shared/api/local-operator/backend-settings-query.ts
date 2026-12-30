import type { BackendSettings } from "./desktop-api";
import { desktopResult } from "./desktop-api";

/**
 * Canonical cache key for the daemon settings registry (`settings.list`).
 * Re-exported as `desktopKeys.settings` and `backendSettingsKeys.all`.
 */
export const BACKEND_SETTINGS_QUERY_KEY = ["desktop", "settings"] as const;

/**
 * Shared freshness window for the daemon settings registry (`settings.list`).
 *
 * Every surface that reads `settings.list` shares `desktopKeys.settings` and
 * this staleTime so mounting multiple surfaces or switching conversations
 * reuses one cached entry instead of issuing duplicate `GET /v1/settings`
 * requests.
 */
export const BACKEND_SETTINGS_STALE_TIME = 10_000;

let settingsEpoch = 0;
const settingsSnapshotEpoch = new WeakMap<BackendSettings, number>();

/**
 * Advance and return the global monotonic settings-freshness epoch.
 *
 * Shared by `backendSettingsQueryOptions().queryFn` (captured at request start)
 * and direct local speech-settings writers (`setPushToTalkBinding`,
 * `setVoiceLockConfig`, `refreshPushToTalkBinding`) so an older cached or
 * in-flight `settings.list` snapshot can never overwrite a newer write or
 * refresh.
 */
export function nextSettingsEpoch(): number {
	settingsEpoch += 1;
	return settingsEpoch;
}

/**
 * Stamp a `BackendSettings` payload with the request-start epoch it reflects.
 * Never downgrades an existing higher epoch on a structurally shared reference.
 */
export function stampSettingsSnapshot(
	data: BackendSettings | undefined,
	epoch: number,
): void {
	if (!data || typeof data !== "object") return;
	const existing = settingsSnapshotEpoch.get(data) ?? 0;
	if (epoch > existing) {
		settingsSnapshotEpoch.set(data, epoch);
	}
}

/** Return the request-start epoch stamped on a `BackendSettings` payload, if any. */
export function getSettingsSnapshotEpoch(
	data: BackendSettings | undefined,
): number | undefined {
	if (!data || typeof data !== "object") return undefined;
	return settingsSnapshotEpoch.get(data);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Local JSON structural-sharing helper matching TanStack Query's
 * `replaceEqualDeep` semantics without adding a named `@tanstack/react-query`
 * import (which lightweight desktop test fixtures stub to `useQuery` only).
 */
function replaceEqualJsonValue(prev: unknown, next: unknown): unknown {
	if (Object.is(prev, next)) return prev;
	if (Array.isArray(prev) && Array.isArray(next)) {
		const nextLen = next.length;
		let equalItems = 0;
		const copy = new Array<unknown>(nextLen);
		for (let i = 0; i < nextLen; i += 1) {
			copy[i] =
				i < prev.length ? replaceEqualJsonValue(prev[i], next[i]) : next[i];
			if (i < prev.length && Object.is(copy[i], prev[i])) {
				equalItems += 1;
			}
		}
		return prev.length === nextLen && equalItems === nextLen ? prev : copy;
	}
	if (isPlainObject(prev) && isPlainObject(next)) {
		const prevKeys = Object.keys(prev);
		const nextKeys = Object.keys(next);
		let equalItems = 0;
		const copy: Record<string, unknown> = {};
		for (const key of nextKeys) {
			const hasPrev = Object.prototype.hasOwnProperty.call(prev, key);
			copy[key] = hasPrev
				? replaceEqualJsonValue(prev[key], next[key])
				: next[key];
			if (hasPrev && Object.is(copy[key], prev[key])) {
				equalItems += 1;
			}
		}
		return prevKeys.length === nextKeys.length && equalItems === nextKeys.length
			? prev
			: copy;
	}
	return next;
}

/**
 * Canonical TanStack Query options for reading the daemon settings registry.
 *
 * Kept in a dedicated module separate from `desktop-hooks.ts` so isolated tests
 * that stub `@shared/api/local-operator/desktop-hooks` with a minimal fixture
 * still resolve `backendSettingsQueryOptions` cleanly without extra stub
 * exports. Callers that only need one key should attach a `select` callback
 * rather than inventing a separate `queryKey`.
 */
export function backendSettingsQueryOptions() {
	return {
		queryKey: BACKEND_SETTINGS_QUERY_KEY,
		queryFn: async () => {
			const startedAtEpoch = nextSettingsEpoch();
			const data = await desktopResult<BackendSettings>({
				op: "settings.list",
			});
			stampSettingsSnapshot(data, startedAtEpoch);
			return data;
		},
		// Preserve structural sharing for React renders while carrying the newer
		// request-start epoch onto a reused reference when a later refetch returns
		// deeply identical payload values.
		structuralSharing: (oldData: unknown, newData: unknown) => {
			const shared = replaceEqualJsonValue(oldData, newData);
			if (
				shared &&
				typeof shared === "object" &&
				newData &&
				typeof newData === "object"
			) {
				const freshEpoch = settingsSnapshotEpoch.get(
					newData as BackendSettings,
				);
				if (freshEpoch !== undefined) {
					stampSettingsSnapshot(shared as BackendSettings, freshEpoch);
				}
			}
			return shared;
		},
		staleTime: BACKEND_SETTINGS_STALE_TIME,
	} as const;
}
