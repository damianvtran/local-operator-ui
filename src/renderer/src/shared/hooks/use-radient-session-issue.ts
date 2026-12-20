import { t } from "../../../../i18n/messages";
/**
 * @file use-radient-session-issue.ts
 * @description
 * Whether this machine's Radient sign-in still works, and the one action that
 * starts it again.
 *
 * ## The incident this exists for
 *
 * The operator's Radient login died (`401 Token refresh failed: refresh token
 * is expired or revoked`) and nothing said so. The tunnel connector then
 * crash-looped 870 times while `lop tunnel status` kept answering "active",
 * the phone portal 503'd, and every surface the operator looked at asserted
 * health. The TUI half of the fix ships in the backend (a toast plus a status
 * band reading the connector's park state); this is the desktop half, which
 * has to reach the operator where they are working.
 *
 * ## Where the answer comes from, and why it is not a push frame
 *
 * `GET /v1/auth/status` carries `radient_login` (the tunnel-owning login's
 * verdict: `ok`, `login_required`, `unknown`) beside the stored accounts it
 * already returned. The backend's own route documentation says why there is no
 * event frame for it: this state changes when a person signs in or edits a
 * console, so a frame would carry news that is minutes old. The app therefore
 * polls it, and refetches when a sign-in it started settles.
 *
 * ## `unknown` is not `login_required`, and that is load-bearing
 *
 * The verdict is decided from this device's own credential store. A refresh
 * that could not REACH the token endpoint reports `unknown`, because sending
 * an offline machine to a sign-in it does not need is the same class of
 * misdirection this surface exists to remove. No surface here ever treats
 * `unknown` (or an absent key, which is every backend older than the route) as
 * "the login is dead".
 *
 * ## The remedy is the action, not a command
 *
 * The backend's route is read-only by design: its `remedy` carries the terminal
 * command that clears the condition (`lop login radient`) and the console URL.
 * The desktop app shows NEITHER command nor any other terminal advice: a UI
 * user must never be sent to a terminal (operator report, 2026-11-06 - the
 * callout's "run `lop login radient` in a terminal" line pointed at a command
 * that could not clear the state either). Only `url` is used, and only by the
 * `not-cleared` state below. The action this surface offers is the desktop's own
 * sign-in route, `POST /v1/auth/login {provider: "radient"}`, which the backend
 * already serves and which re-arms a parked connector once it completes
 * (`AuthStore.upsert_credential` calls `tunnels.install.rearm_if_parked`).
 */

import {
	isTerminalAuthState,
	pollAuthOperation,
} from "@shared/api/local-operator/auth-operation";
import {
	desktopResult,
	openAuthorization,
	userFacingMessage,
} from "@shared/api/local-operator/desktop-api";
import type { AuthOperation } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopKeys,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
/*
 * The MODULE, not the `@shared/hooks` barrel: the barrel exports the keys
 * binding as a TYPE only, and its `use-connectivity-status` reads the renderer's
 * config at import time (which throws in Node bundles) - the same reason
 * `provider-detail.tsx` imports the leaf.
 */
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { commissionAccountRead } from "@shared/hooks/use-radient-user-query";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	type RadientOrgMfaReason,
	parseRadientOrgMfaReason,
	sanitizeVerdictOrgName,
} from "../../../../shared/radient-org-mfa";

export type { RadientOrgMfaReason };
export { parseRadientOrgMfaReason, sanitizeVerdictOrgName };

/**
 * How often the verdict is re-read while the window is in the foreground.
 *
 * A minute, because the condition changes on human timescales (a login, a
 * console edit) and this read is one local HTTP call with no upstream leg -
 * `GET /v1/auth/status` deliberately does not probe the loopback gateway or
 * call Radient. Deliberately NOT `refetchIntervalInBackground`: the capability
 * watch polls in the background because a shut gate heals on nothing else,
 * whereas here a user who is not looking does not need a nag, and returning to
 * the window refetches on focus anyway.
 */
export const TUNNEL_VERDICT_POLL_MS = 60_000;

/**
 * The provider id the tunnel owns its login under.
 *
 * `POST /v1/auth/login` takes the registry's provider id, so this is both what
 * the sign-in is started with and the identity the backend's verdict is about.
 */
export const TUNNEL_LOGIN_PROVIDER = "radient";

/** The Radient login verdict, as `GET /v1/auth/status` decides it. */
export type RadientLoginState = "ok" | "login_required" | "unknown";

/**
 * Known `radient_login.reason` values emitted alongside `login_required`, while
 * still accepting future strings without breaking legacy or forward parsers.
 */
export type RadientLoginReason =
	| RadientOrgMfaReason
	| "session_policy"
	| (string & {});

export type RadientLoginVerdict = {
	credential_id: number | null;
	state: RadientLoginState;
	/** Why the stored Radient grant can no longer renew, when known. */
	reason?: RadientLoginReason | null;
	/** Sanitized enforcing organization name (1..80 chars), omitted when absent. */
	org_name?: string | null;
};

/** The command that clears the condition, or `null` when none exists. */
export type TunnelRemedy = { command: string; url: string } | null;

/**
 * The tunnel half of `GET /v1/auth/status`.
 *
 * Both keys are OPTIONAL on purpose: the route already answered without them
 * on every backend older than the tunnel surface, and an absent key must read
 * as "nothing known" rather than as a healthy tunnel.
 */
export type AuthStatusResult = {
	accounts?: unknown;
	radient_login?: RadientLoginVerdict | null;
	tunnel_remedy?: TunnelRemedy;
};

/**
 * The verdict's query, keyed UNDER `desktopKeys.accounts`.
 *
 * A separate cache entry is required because the payload differs from the
 * logout picker's (which maps the same route to `accounts` alone, and two
 * queries sharing one key would fight over one cache slot). Keying under the
 * accounts key rather than beside it is what makes an existing invalidation
 * do the right thing for free: signing out removes the Radient credential, so
 * `invalidateQueries({queryKey: desktopKeys.accounts})` - which both the
 * sign-out mutation and the logout picker already call - must also refresh
 * this verdict, and it does, by prefix.
 */
export const radientSessionIssueKey = [
	...desktopKeys.accounts,
	"session-issue",
] as const;

/**
 * How long to wait before the ONE extra verdict read after a sign-in that
 * completed while the verdict still said `login_required`.
 *
 * WHY THERE IS A SECOND READ AT ALL. A completed sign-in writes the credential
 * and the backend then heals the tunnel's pinned login - re-pointing it at the
 * fresh credential and restarting the connector - OFF the request thread
 * (`AuthStore` -> `tunnels.install.rearm_if_parked`). The first read after the
 * operation reports `succeeded` can therefore land before that heal and still
 * answer `login_required` for a login that is about to be fine. Reporting
 * "signing in did not clear this" on that read would be the false alarm this
 * surface exists to end, so it gets one short second look.
 *
 * WHY ONLY ONE, AND THIS SHORT. Past a few seconds the heal either happened or
 * did not happen at all (the reproduced case, 2026-11-06: the pin stayed on a
 * dead credential row that the new sign-in never replaced), and the 60 s poll
 * plus the window-focus refetch keep watching after this anyway. A loop here
 * would hold the callout's spinner open over a state no wait will change.
 */
export const VERDICT_HEAL_REREAD_MS = 3_000;

/**
 * Re-read the verdict after an in-app sign-in completed, with the one bounded
 * second look `VERDICT_HEAL_REREAD_MS` explains, and answer the state the
 * cache ends on.
 *
 * Shared by both places a sign-in can complete in this app - the composer
 * callout (below) and the providers panel (`provider-detail.tsx`) - so the two
 * cannot settle on different readings of the same event. `invalidateQueries`
 * resolves after the ACTIVE observers' refetch, so the cache is current when it
 * is read; with no observer (the mini document's inert client) nothing is
 * cached and the answer is `undefined`, which no caller treats as dead.
 *
 * ONLY A FRESH READ IS AN ANSWER (agent review round 1, m-1). With `retry:
 * false` an `invalidateQueries` whose refetch FAILED still resolves, and the
 * cache then still holds the `login_required` from BEFORE the sign-in - so
 * reading it would claim "signing in did not fix this" on no evidence at all.
 * Each read is therefore checked against the query's own `dataUpdatedAt`: no
 * new data, or an error, answers `undefined`.
 *
 * `signal` ends the wait early (agent review round 1, m-2): the surface that
 * asked may unmount, be cancelled, or start a NEW sign-in during the delay, and
 * a timer nobody listens to any more must not fire a second request. An aborted
 * re-read answers `undefined` without reading again.
 */
export async function rereadVerdictAfterSignIn(
	client: QueryClient,
	{
		delayMs = VERDICT_HEAL_REREAD_MS,
		signal,
	}: { delayMs?: number; signal?: AbortSignal } = {},
): Promise<RadientLoginState | undefined> {
	const freshRead = async (): Promise<RadientLoginState | undefined> => {
		const before =
			client.getQueryState(radientSessionIssueKey)?.dataUpdatedAt ?? 0;
		await client.invalidateQueries({ queryKey: radientSessionIssueKey });
		const after = client.getQueryState<AuthStatusResult>(
			radientSessionIssueKey,
		);
		if (!after || after.status === "error" || after.dataUpdatedAt <= before)
			return undefined;
		return after.data?.radient_login?.state;
	};
	const first = await freshRead();
	if (first !== "login_required" || signal?.aborted) return first;
	const waited = await new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, delayMs);
		function onAbort() {
			clearTimeout(timer);
			resolve(false);
		}
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	if (!waited) return undefined;
	return freshRead();
}

/**
 * The two refusals that name their own remedy, and therefore keep no retry.
 *
 * Carried as a discriminant rather than re-read from the sentence, on the same
 * rule `refusalKind` states below: the backend's copy is not a contract. The
 * surface owes each one a different thing - `sign-in-active` can say where the
 * flow holding the loopback port can be finished, and `no-browser-flow` has
 * nowhere to send the user, because the route it names is what is missing.
 */
export type RadientRefusal = "sign-in-active" | "no-browser-flow";

/**
 * What the surface should say, or that it should not be there at all.
 *
 * `hidden` is the healthy state and the overwhelmingly common one, so it is a
 * member of the union rather than a separate boolean: a caller that renders on
 * `issue.kind !== "hidden"` cannot forget one of the two ways to be silent
 * (a healthy verdict, and a verdict this backend cannot give).
 */
export type RadientSessionIssue =
	| { kind: "hidden" }
	| {
			kind: "needs-sign-in";
			remedy: TunnelRemedy;
			/** Narrowed org-MFA reason, or `null` for generic / legacy dead grants. */
			reason: RadientOrgMfaReason | null;
			/** Sanitized org display name (only populated when `reason !== null`). */
			orgName: string | null;
			/** Whether this machine has a configured remote tunnel (`tunnel_remedy != null`). */
			hasTunnel: boolean;
	  }
	/**
	 * A sign-in from this app COMPLETED and the verdict still reads
	 * `login_required` after the bounded re-read: the backend could not heal the
	 * login with the credential it just stored. Its own state because the copy
	 * owes the user something different: it says the sign-in did not fix it,
	 * offers ONE more sign-in, then the console from `remedy.url` to check the
	 * account - never a terminal, and not Settings, whose Radient panel offers
	 * only the same sign-in (design round 1, D1).
	 */
	| {
			kind: "not-cleared";
			remedy: TunnelRemedy;
			reason: RadientOrgMfaReason | null;
			orgName: string | null;
			hasTunnel: boolean;
	  }
	| { kind: "signing-in"; hasTunnel: boolean }
	| { kind: "input-required"; message: string }
	| {
			kind: "settled";
			message: string;
			canRetry: boolean;
			/**
			 * True when the backend settled the flow as `cancelled` (e.g. user
			 * canceled consent or inline MFA setup in the browser via
			 * `?error=access_denied`). Keeps retryable Sign in with calm neutral
			 * treatment rather than `danger`.
			 */
			cancelled?: boolean;
			/** Whether this machine has a configured remote tunnel (`tunnel_remedy != null`). */
			hasTunnel?: boolean;
			/**
			 * Set only for the refusals the surface cannot clear itself: it is what
			 * lets the callout offer an exit (a dismissal) where it offers no action,
			 * and it is how the callout knows WHICH refusal this is without reading
			 * the backend's sentence.
			 */
			refusal?: RadientRefusal;
	  };

/**
 * What the sign-in flow is doing, if anything.
 *
 * Held separately from the verdict because the two answer different questions:
 * the verdict is what the backend says about the stored credential, and this is
 * what the flow THIS app started is doing. A flow in flight must keep its state
 * even while the verdict still reads `login_required`, which is exactly what
 * happens between the consent click and the connector re-arming.
 */
type Phase =
	| { kind: "idle" }
	| { kind: "starting" }
	| { kind: "running" }
	/**
	 * The flow wants a code pasted back, which this surface cannot take.
	 *
	 * Its own phase rather than a flag BESIDE the running one: the two are
	 * mutually exclusive states of the same flow, and a flag left set while a
	 * later read reported `waiting` would have kept this surface saying "paste
	 * the code" over a flow that had moved on.
	 */
	| { kind: "input-required"; message: string }
	/** The login completed; the verdict has not caught up yet. */
	| { kind: "settling" }
	/**
	 * The login completed and the verdict did not clear even after the bounded
	 * re-read. Kept only while the verdict still says `login_required` - see the
	 * reset effect in `useRadientSessionIssue`.
	 */
	| { kind: "not-cleared" }
	/**
	 * What the operation ended as, and - for the refusals - which one it was.
	 * See `RadientSessionIssue`'s `settled` member: the two carry the same
	 * `refusal`, and this is where it is decided (it is read from the refusal's
	 * STATUS where the operation is started).
	 */
	| {
			kind: "settled";
			message: string;
			canRetry: boolean;
			cancelled?: boolean;
			refusal?: RadientRefusal;
	  };

/**
 * Terminal outcome reported for a sign-in flow started by this hook.
 *
 * Carried beside `issue` so surfaces triggered from hybrid accounts (where
 * `radient_login.state` may still be `"ok"` while an org-scoped endpoint
 * returned `403 org_mfa_*`) can tell a successful heal apart from a browser
 * cancellation, a local cancel, or a start/runtime failure even when `issue`
 * remains `"hidden"`.
 */
export type RadientSignInOutcome =
	| { kind: "succeeded"; healed: boolean }
	| { kind: "cancelled"; source: "browser" | "local"; message: string }
	| { kind: "failed"; message: string; refusal?: RadientRefusal };

export type UseRadientSessionIssue = {
	/** What to render, or `hidden`. */
	issue: RadientSessionIssue;
	/** Most recent terminal outcome for a flow started by this hook instance. */
	lastOutcome: { seq: number; outcome: RadientSignInOutcome } | null;
	/** Start a Radient sign-in. A no-op while one is running. */
	start: () => void;
	/** Cancel the sign-in this app started. */
	cancel: () => void;
	/**
	 * Clear a settled refusal this surface cannot act on.
	 *
	 * The refusals that name their own remedy keep no retry, and nothing else
	 * clears them: the phase outlives the operation it reports. Without this the
	 * 409/422 block is a standing sentence with no control at all - a dead end
	 * reachable from Settings, which starts the same `auth.start` flow (agent
	 * review round 1, M-1). Dismissing returns the surface to the state that
	 * describes the login, which is where the operator's next move belongs.
	 */
	dismiss: () => void;
	/**
	 * Session-scoped "Not now" dismissal for non-tunnel users (`!hasTunnel`).
	 *
	 * Hides the composer callout for the current verdict across conversation
	 * switches in this renderer session while keeping Settings -> Providers
	 * truthful and reachable. Clears automatically if the verdict heals and
	 * later fails again, or if the user starts a sign-in.
	 */
	snooze: () => void;
};

/**
 * Session-scoped non-tunnel dismissal, keyed by the dead verdict's
 * `(credential_id, reason, org_name)` signature.
 *
 * Held in module memory (never `localStorage`) via `useSyncExternalStore` so
 * pressing "Not now" stays quiet across conversation switches in the same app
 * session, re-surfaces on a fresh app launch or a different dead grant, and
 * never suppresses `useRadientLoginVerdict` in Settings -> Providers.
 */
let snoozedVerdictSignature: string | null = null;
const snoozeListeners = new Set<() => void>();

function subscribeSnooze(listener: () => void): () => void {
	snoozeListeners.add(listener);
	return () => {
		snoozeListeners.delete(listener);
	};
}

function readSnoozedSignature(): string | null {
	return snoozedVerdictSignature;
}

function setSnoozedSignature(next: string | null): void {
	if (snoozedVerdictSignature === next) return;
	snoozedVerdictSignature = next;
	for (const listener of snoozeListeners) listener();
}

/** Test hook: clear the session-scoped non-tunnel "Not now" dismissal. */
export function resetRadientSessionSnooze(): void {
	setSnoozedSignature(null);
}

/**
 * The ONE read of `GET /v1/auth/status` for the tunnel's login verdict, and its
 * capability gate.
 *
 * Shared rather than restated because two surfaces render this verdict - the
 * composer's callout (below) and the provider chip in Settings
 * (`provider-grid.tsx`, `provider-detail.tsx`) - and the chip exists to agree
 * with the callout. Two queries over the same route would be two cache entries
 * polled on two clocks, and for up to a poll interval they could answer
 * differently at the same instant, which is the contradiction both surfaces
 * were built to remove. One key means React Query dedupes the request and every
 * reader sees the same answer.
 *
 * `settling` is true until this read can say anything: while the capability
 * answer is still out, and then while the gated read is. A DISABLED query stays
 * `isPending` forever in React Query v5, so a caller that held its paint on the
 * query's own `isPending` would hang on every backend without `tunnel`; this
 * flag ends there instead, with no verdict.
 *
 * `settling` IS THE FIRST ANSWER ONLY, never "a read is out" (QA round 3, Q-8).
 * A query that FAILED holds no data, and React Query puts a data-less query
 * back to `status: "pending"` for every later attempt (`query-core@5.73.3`
 * `fetchState`: `data === undefined` resets `status` to `"pending"`), so while
 * the route is failing, `isPending` is true again on every poll, window focus,
 * `refreshProviders` invalidation and observer mount. The grid used to hold its
 * whole card list - detail panel included - on this flag, so reading `isPending`
 * here turned each re-attempt into an unmount of the panel, and the panel's own
 * remount into the next attempt: ~70 requests a second and a grid that never
 * left "Loading providers". `isFetched` (the query has answered at least once,
 * data OR error) is what D6's hold is actually about - the first painted claim
 * must not be one the first answer is about to correct - and after that answer
 * a re-read keeps the claim on screen exactly as a re-read of a SUCCESSFUL
 * verdict always has. The capability arm gets the same rule for the same
 * reason: it is `retry: false` with its own renegotiation interval, so a failed
 * capability read is re-asked on a timer too.
 *
 * `settling` false is NOT "the verdict can support a claim": a FAILED first
 * read ends it with no verdict at all. The provider surfaces therefore do not
 * paint on this flag directly but through `loginClaim` (`provider-labels.ts`),
 * which also waits for the account read in that case (design round 4, D12), and
 * which withholds the Radient row's CLAIM rather than the whole card list.
 *
 * `retryOnMount` is the caller's, and the default is React Query's own (`true`):
 * see `RadientLoginVerdictOptions` for which surfaces must turn it off.
 */
function useRadientAuthStatus({
	retryOnMount = true,
}: RadientLoginVerdictOptions = {}) {
	const capabilities = useDesktopCapabilities();
	const { client, provided } = useOptionalQueryClient();
	/*
	 * Fail closed on desktop auth/tunnel capability, NOT on `tunnel` alone.
	 *
	 * `GET /v1/auth/status` is an `auth` route and now emits `radient_login` for
	 * both tunnel-configured machines AND non-tunnel machines whose stored
	 * Radient OAuth grant died (for example under org-enforced two-step
	 * verification, with `tunnel_remedy: null`). Gating on `auth || tunnel`
	 * unlocks non-tunnel backends while remaining safe against older
	 * pre-`radient_login` backends: an absent `radient_login` field renders as
	 * `hidden` here and falls through to the account-read arm in Settings.
	 *
	 * AND FAIL CLOSED ON THE PROVIDER TOO, through this same fold rather than
	 * only at the query below: a document with no `QueryClientProvider` (the
	 * mini view, which the shared composer drags this hook into) reads through
	 * `useOptionalQueryClient`, and "no provider" is as much a statement that
	 * this surface cannot ask as a missing capability is. The returned `enabled`
	 * is the same boolean the query gates on, so no caller can see "on" while
	 * the read is off.
	 */
	const enabled =
		provided &&
		(desktopFeatureEnabled(capabilities.data, "auth") ||
			desktopFeatureEnabled(capabilities.data, "tunnel"));

	const status = useQuery(
		{
			queryKey: radientSessionIssueKey,
			queryFn: () => desktopResult<AuthStatusResult>({ op: "accounts.list" }),
			enabled,
			staleTime: TUNNEL_VERDICT_POLL_MS,
			refetchInterval: TUNNEL_VERDICT_POLL_MS,
			refetchOnWindowFocus: true,
			/*
			 * No retry: a refusal here is a state to render rather than a transient
			 * to hammer, and a read that failed has already told the caller nothing
			 * about the login - which renders as `hidden` either way.
			 */
			retry: false,
			/*
			 * Per OBSERVER in React Query (`shouldLoadOnMount` reads the mounting
			 * observer's options), so one caller's choice cannot change another's.
			 */
			retryOnMount,
		},
		client,
	);

	return {
		status,
		enabled,
		settling:
			(capabilities.isPending && !capabilities.isFetched) ||
			(enabled && status.isPending && !status.isFetched),
	};
}

/**
 * The part of the verdict read a caller may change.
 *
 * `retryOnMount` decides whether a NEW observer mounting on a verdict read that
 * has already FAILED (and so holds no data) may start another read:
 * `shouldLoadOnMount` is
 * `enabled && data === undefined && !(status === "error" && retryOnMount === false)`
 * (`@tanstack/query-core@5.73.3`, `queryObserver.js`). It is the same trap, and
 * the same remedy, as the account read's `RadientUserQueryOptions` (round 2's
 * D7/Q-5), found this time on this key (QA round 3, Q-8): the provider panel
 * mounts this read for every provider, so on a failing `GET /v1/auth/status`
 * each panel mount re-commissioned it. The loop was measured at 1,579 requests in
 * 20 s from the Radient card and 1,459 from OpenAI's; one option on the panel's
 * call took it to 1.
 *
 * The inline-options hypothesis is not the cause here either: React Query hashes
 * `queryKey` by value and only a MOUNT (or an `enabled` flip) reaches
 * `shouldLoadOnMount`, which is why the fix is an option and not a hoisted key.
 */
export type RadientLoginVerdictOptions = {
	/**
	 * Whether mounting this observer may re-ask a verdict read that has failed.
	 *
	 * `true` (the default) is right for a surface that OWNS the read: the
	 * composer's callout, which lives as long as the chat and is the surface that
	 * should re-ask on its next mount, and the provider grid, which is the read's
	 * owner in Settings and onboarding. `false` is for an observer that only
	 * REPORTS a read its host is already taking - the provider detail panel, which
	 * only ever mounts beneath the grid or the account section. It still starts
	 * the FIRST read when nothing has asked yet, and it still receives every
	 * poll, focus refetch and invalidation; it only stops a remount from
	 * re-commissioning a failure.
	 */
	retryOnMount?: boolean;
};

/**
 * The verdict alone, for a surface that renders it but does not start a sign-in
 * (the provider chip).
 *
 * `data` is `null` whenever nothing is known: neither `auth` nor `tunnel`
 * capability is advertised, the read failed, or the payload predates
 * `radient_login`. Gating on `auth || tunnel` lets non-tunnel machines read the
 * org-MFA / dead-grant verdict emitted by `GET /v1/auth/status`, while older
 * runtimes without the key still hit the chip's absent-verdict floor, which
 * `loginState` in `provider-labels.ts` handles from the app's own account read.
 *
 * `enabled` is re-applied to `data` for the reason the callout re-applies it: a
 * cached answer from before a withdrawal must not outlive the capability.
 */
export function useRadientLoginVerdict(
	options: RadientLoginVerdictOptions = {},
): {
	data: RadientLoginVerdict | null;
	isPending: boolean;
} {
	const { status, enabled, settling } = useRadientAuthStatus(options);
	return {
		data: enabled ? (status.data?.radient_login ?? null) : null,
		isPending: settling,
	};
}

export type RadientSessionIssueOptions = {
	/**
	 * The bounded re-read's delay. Production callers pass nothing and get
	 * `VERDICT_HEAL_REREAD_MS`; the hook's tests pass a short one so the race and
	 * the re-read are exercised in milliseconds. Injected rather than faked with
	 * mocked timers because the auth-operation poll and React Query run on the
	 * same `setTimeout`, and a frozen clock would stall the flow under test.
	 */
	rereadDelayMs?: number;
	/**
	 * Whether a non-tunnel composer (`tunnel_remedy == null`) is actively using
	 * Radient or just hit a Radient/org-MFA dead-grant refusal.
	 *
	 * Ignored when a tunnel IS configured (a dead tunnel-owning login affects the
	 * whole machine's connector). Defaults to `true` for standalone callers and
	 * tests without a conversation model scope.
	 */
	relevantForNonTunnel?: boolean;
};

export function useRadientSessionIssue({
	rereadDelayMs = VERDICT_HEAL_REREAD_MS,
	relevantForNonTunnel = true,
}: RadientSessionIssueOptions = {}): UseRadientSessionIssue {
	/*
	 * The provider's client where there is one, an inert private instance where
	 * there is not (see `useOptionalQueryClient`): this hook must be callable in
	 * the mini document, which mounts no provider, and its invalidations then
	 * no-op by construction rather than throwing at mount.
	 */
	const { client: queryClient } = useOptionalQueryClient();
	const { status, enabled } = useRadientAuthStatus();
	const activeSnooze = useSyncExternalStore(
		subscribeSnooze,
		readSnoozedSignature,
		readSnoozedSignature,
	);

	const [phase, setPhase] = useState<Phase>({ kind: "idle" });
	const [lastOutcome, setLastOutcome] = useState<{
		seq: number;
		outcome: RadientSignInOutcome;
	} | null>(null);
	/** The sign-in this hook started; the poll and the cancel both need it. */
	const operationRef = useRef<string | null>(null);
	const stopPollRef = useRef<(() => void) | null>(null);
	/**
	 * Live-mount guard plus monotonic attempt token: if this hook unmounts or is
	 * cancelled while `auth.start` or a post-sign-in re-read is in flight, its
	 * late resolution must never start an unowned `pollAuthOperation` loop or
	 * stamp state onto a newer flow.
	 */
	const mountedRef = useRef(true);
	const startAttemptRef = useRef(0);
	const cancelledAttemptRef = useRef(0);
	const outcomeSeqRef = useRef(0);
	const recordOutcome = useCallback((outcome: RadientSignInOutcome) => {
		if (!mountedRef.current) return;
		outcomeSeqRef.current += 1;
		setLastOutcome({ seq: outcomeSeqRef.current, outcome });
	}, []);
	/**
	 * Whether the browser hand-off has already been made for the current
	 * operation. Main dedupes a repeat of the same URL itself, so this only
	 * saves a round trip - but it is also what keeps a poll that reports the
	 * same URL from re-entering the open path on every tick.
	 */
	const openedRef = useRef(false);
	/**
	 * The post-sign-in re-read in flight, if any. Aborted by `start`, `cancel`
	 * and unmount: each of those means the re-read's answer is about a flow the
	 * user has already left (agent review round 1, M-1 and m-2).
	 */
	const rereadRef = useRef<AbortController | null>(null);
	const abortReread = useCallback(() => {
		rereadRef.current?.abort();
		rereadRef.current = null;
	}, []);

	// A poll must not outlive the surface that owns it. The flow itself belongs
	// to the backend, which is why this stops polling rather than cancelling.
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			startAttemptRef.current += 1;
			stopPollRef.current?.();
			stopPollRef.current = null;
			abortReread();
		};
	}, [abortReread]);

	const refreshVerdict = useCallback(() => {
		abortReread();
		const controller = new AbortController();
		rereadRef.current = controller;
		return rereadVerdictAfterSignIn(queryClient, {
			delayMs: rereadDelayMs,
			signal: controller.signal,
		});
	}, [queryClient, rereadDelayMs, abortReread]);

	const onOperation = useCallback(
		async (update: AuthOperation, attempt: number) => {
			if (!mountedRef.current || startAttemptRef.current !== attempt) return;
			if (update.state === "input_required") {
				// Radient's desktop flow has no paste step of its own, but the
				// callback server falls back to one when its loopback port cannot
				// be bound - so this state is reachable and must not be a dead end.
				setPhase({ kind: "input-required", message: update.message });
				return;
			}
			if (!isTerminalAuthState(update.state)) {
				/*
				 * Open the sign-in page the moment the backend offers it.
				 *
				 * NOT at start: the desktop route deliberately opens no browser
				 * (`open_browser=lambda _url: None`) and sets `auth_url` from the
				 * flow's own first step, so the URL can arrive on a later read
				 * than the one that started the operation. Opening only on the
				 * start reply would leave the user with a flow in flight and no
				 * page to complete it on. Main fetches the URL from the backend
				 * itself and never takes one from the renderer, and it dedupes a
				 * repeat of the same target.
				 */
				if (update.auth_url && !openedRef.current) {
					openedRef.current = true;
					try {
						await openAuthorization(update.id);
					} catch (error) {
						if (!mountedRef.current || startAttemptRef.current !== attempt) {
							return;
						}
						// A URL the backend did offer and this app could not open is a
						// real failure of the flow, not a transient: retrying the
						// ACTION starts a fresh operation, which is the remedy.
						stopPollRef.current?.();
						stopPollRef.current = null;
						operationRef.current = null;
						const message = userFacingMessage(
							error,
							t("ui.common.account.sign_in_page_failed"),
						);
						setPhase({
							kind: "settled",
							message,
							canRetry: true,
						});
						recordOutcome({ kind: "failed", message });
					}
				}
				return;
			}
			if (update.state === "succeeded") {
				/*
				 * Hold the "signing in" state until the verdict answers. The
				 * credential is written, but the connector re-arms from that
				 * write and the verdict is read from the store, so clearing the
				 * callout on the operation alone would flash "needs sign-in"
				 * back on screen for the second the refetch takes - and a
				 * successful sign-in that immediately re-demands a sign-in is
				 * the exact false alarm this surface exists to end.
				 */
				setPhase({ kind: "settling" });
				operationRef.current = null;
				/*
				 * AND THE MODEL CATALOGUES, because a completed sign-in changes what the
				 * picker may list - dropped BESIDE the account read, in the same order the
				 * providers panel drops them (`provider-detail.tsx`: catalogue first, the
				 * account read second).
				 *
				 * THIS IS A THIRD CREDENTIAL-CHANGE POINT beside the two that already drop
				 * the prefix (`provider-detail.tsx` on a successful sign-in, `LogoutPicker`
				 * on a removal), and it exists because neither runs on THIS path: a
				 * re-authentication finished from the composer callout writes the credential
				 * through the backend directly and never mounts the providers panel, so
				 * without this the picker kept drawing the rows the credential it just fixed
				 * was fetched under - and with the picker now defaulting to `scope=usable`,
				 * that stale document is exactly the one that withholds the models the
				 * sign-in just unlocked. `desktopKeys.catalogue` is the shared prefix, so
				 * this drops the registry and live documents of both scopes together.
				 */
				void queryClient.invalidateQueries({
					queryKey: desktopKeys.catalogue,
				});
				/*
				 * THE ACCOUNT READ IS COMMISSIONED HERE, with the verdict, because this
				 * branch is the composer callout's only completion path: the credential
				 * is in the store now, and without this the account surfaces kept
				 * whatever the failed read recorded - the operator's foot sat on
				 * "Account unavailable" after a completed re-sign-in until some other
				 * surface mounted a new observer on the failed query.
				 *
				 * `commissionAccountRead` is the same entry point the providers panel
				 * uses: it clears the class the write just replaced - so the re-read is
				 * disclosed as "Checking account…" - and CANCELS any chain the old
				 * credential left asking before invalidating, because an invalidation on
				 * its own JOINS a data-less chain in flight and re-asks nothing (review
				 * round 1, M1; the window-focus refetch is the chain a returned-from-
				 * browser sign-in most often lands on top of).
				 *
				 * NOT awaited, unlike `refreshVerdict` below: that await holds THIS
				 * callout's own settling state, and the account read has its own retry
				 * chain (three attempts under the transport's deadline) which must not
				 * hold the callout open. The foot and the settings surfaces track it
				 * on their own.
				 */
				void commissionAccountRead(queryClient);
				const after = await refreshVerdict();
				if (!mountedRef.current || startAttemptRef.current !== attempt) return;
				/*
				 * A completed sign-in the backend could not turn into a working login
				 * is NOT "needs sign-in" again: offering the same action as the only
				 * next step is the loop the operator was stuck in (2026-11-06). The
				 * `not-cleared` phase says so and points somewhere in the app instead.
				 *
				 * ONLY FROM `settling` (agent review round 1, M-1). The re-read can
				 * take seconds, and during them the callout offers Cancel; a Cancel,
				 * or a Cancel then a NEW sign-in, has already moved the phase on. An
				 * unconditional write here used to stamp "did not fix" over a
				 * cancelled flow, or over a second flow in progress (whose retry then
				 * hit the backend's 409). The abort above usually stops the re-read
				 * first; this guard is what holds when the answer was already back.
				 */
				setPhase((current) => {
					if (current.kind !== "settling") return current;
					return after === "login_required"
						? { kind: "not-cleared" }
						: { kind: "idle" };
				});
				recordOutcome({
					kind: "succeeded",
					healed: after !== "login_required",
				});
				return;
			}
			// `failed`, `expired` and `cancelled` each carry the backend's own
			// sentence, which is reused rather than paraphrased: it is written
			// where the state is decided. `cancelled` (e.g. browser `?error=access_denied`)
			// is flagged so the callout keeps calm neutral treatment instead of danger.
			operationRef.current = null;
			stopPollRef.current = null;
			const cancelled = update.state === "cancelled";
			const message =
				update.message?.trim() ||
				(cancelled
					? t("ui.chat.radient_session.prose.cancelled")
					: t("ui.common.account.sign_in_start_failed"));
			setPhase({
				kind: "settled",
				message,
				canRetry: true,
				cancelled,
			});
			recordOutcome(
				cancelled
					? { kind: "cancelled", source: "browser", message }
					: { kind: "failed", message },
			);
		},
		[refreshVerdict, queryClient, recordOutcome],
	);

	const start = useCallback(() => {
		if (phase.kind === "starting" || phase.kind === "running") return;
		const attempt = ++startAttemptRef.current;
		setSnoozedSignature(null);
		setPhase({ kind: "starting" });
		openedRef.current = false;
		stopPollRef.current?.();
		stopPollRef.current = null;
		abortReread();
		void (async () => {
			try {
				const started = await desktopResult<AuthOperation>({
					op: "auth.start",
					provider: TUNNEL_LOGIN_PROVIDER,
				});
				if (!mountedRef.current || startAttemptRef.current !== attempt) {
					// If the user explicitly pressed Cancel while `auth.start` was in
					// flight, release the newly created loopback flow even if the caller
					// already unmounted on the cancel settle; on a passive unmount, stop
					// locally without cancelling the backend flow.
					if (cancelledAttemptRef.current === attempt) {
						void desktopResult({
							op: "auth.cancel",
							id: started.id,
						}).catch(() => {});
					}
					return;
				}
				operationRef.current = started.id;
				setPhase({ kind: "running" });
				stopPollRef.current = pollAuthOperation(started.id, (update) => {
					void onOperation(update, attempt);
				});
			} catch (error) {
				if (!mountedRef.current || startAttemptRef.current !== attempt) return;
				const refusal = refusalKind(error);
				const message = userFacingMessage(
					error,
					t("ui.common.account.sign_in_start_failed"),
				);
				setPhase({
					kind: "settled",
					// The backend's own refusal sentence, verbatim: a 409 ("A sign-in
					// is already active. Finish or cancel it first.") and a 422 ("This
					// provider has no browser sign-in flow.") are different states
					// with different remedies, and both already say which they are.
					message,
					/*
					 * A refusal is retryable only when retrying can differ. A conflict
					 * is another flow's hold on the one loopback port and a missing
					 * browser flow is a backend with no such route, so neither is
					 * cleared by pressing again - the sentence says what clears them,
					 * and `refusal` is what lets the callout offer the exit that is
					 * not "press again".
					 */
					canRetry: refusal === null,
					refusal: refusal ?? undefined,
				});
				recordOutcome({
					kind: "failed",
					message,
					refusal: refusal ?? undefined,
				});
			}
		})();
	}, [onOperation, phase.kind, abortReread, recordOutcome]);

	const cancel = useCallback(() => {
		const id = operationRef.current;
		const hadFlow =
			id !== null ||
			phase.kind === "starting" ||
			phase.kind === "running" ||
			phase.kind === "settling" ||
			phase.kind === "input-required";
		if (hadFlow) {
			cancelledAttemptRef.current = startAttemptRef.current;
		}
		startAttemptRef.current += 1;
		abortReread();
		stopPollRef.current?.();
		stopPollRef.current = null;
		operationRef.current = null;
		if (!id) {
			setPhase({ kind: "idle" });
			if (hadFlow) {
				recordOutcome({
					kind: "cancelled",
					source: "local",
					message: t("ui.chat.radient_session.prose.cancelled"),
				});
			}
			return;
		}
		void (async () => {
			try {
				await desktopResult({ op: "auth.cancel", id });
			} catch {
				// The flow may already be terminal; the local state closes either way.
			}
			if (!mountedRef.current) return;
			setPhase({ kind: "idle" });
			if (hadFlow) {
				recordOutcome({
					kind: "cancelled",
					source: "local",
					message: t("ui.chat.radient_session.prose.cancelled"),
				});
			}
		})();
	}, [abortReread, phase.kind, recordOutcome]);

	/**
	 * The exit for a refusal this surface cannot act on.
	 *
	 * It clears the phase and nothing else: the verdict is untouched, so the
	 * surface falls back to what it can say about the login, which is where the
	 * operator's next move belongs. It deliberately does NOT reach the other
	 * flow - that one holds the machine's one loopback port and is not this
	 * app's to cancel; `refusal: "sign-in-active"` is what tells the callout
	 * where that flow can be finished.
	 */
	const dismiss = useCallback(() => {
		setPhase({ kind: "idle" });
	}, []);

	const verdict = status.data?.radient_login ?? null;
	const remedy = status.data?.tunnel_remedy ?? null;
	const hasTunnel = remedy !== null;
	const reason = parseRadientOrgMfaReason(verdict?.reason);
	const orgName = reason ? sanitizeVerdictOrgName(verdict?.org_name) : null;
	const verdictSignature =
		verdict?.state === "login_required"
			? `${verdict.credential_id ?? ""}|${reason ?? ""}|${orgName ?? ""}`
			: null;

	const snooze = useCallback(() => {
		if (verdictSignature !== null) {
			setSnoozedSignature(verdictSignature);
		}
		setPhase({ kind: "idle" });
	}, [verdictSignature]);

	/*
	 * `not-cleared` is a statement about the verdict AT THE END of this app's
	 * sign-in, so it must not outlive that verdict: once a later read (the 60 s
	 * poll, a window focus, a fix made from the CLI) no longer says
	 * `login_required`, the phase returns to idle.
	 */
	const verdictState = verdict?.state;
	useEffect(() => {
		if (verdictState !== "login_required") {
			setPhase((current) =>
				current.kind === "not-cleared" ? { kind: "idle" } : current,
			);
		}
	}, [verdictState]);

	/*
	 * Session-scoped non-tunnel snooze lifecycle.
	 *
	 * Kept separate from `not-cleared` above so neither a providerless /
	 * unhydrated mount (`!enabled`, e.g. the mini composer) nor a transient
	 * `"unknown"` / failed read can wipe another composer's snooze. Clear the
	 * module-level snooze ONLY when an enabled observer sees either:
	 *  - `verdictState === "ok"` (truly healed), or
	 *  - a DIFFERENT dead verdict signature (`A -> B`), retiring `A`'s snooze so
	 *    a later return to `A` (`A -> B -> A`) resurfaces cleanly.
	 */
	useEffect(() => {
		if (!enabled) return;
		if (verdictState === "ok") {
			setSnoozedSignature(null);
			return;
		}
		if (
			verdictSignature !== null &&
			activeSnooze !== null &&
			activeSnooze !== verdictSignature
		) {
			setSnoozedSignature(null);
		}
	}, [enabled, verdictState, verdictSignature, activeSnooze]);
	const issue: RadientSessionIssue = (() => {
		/*
		 * THE PHASES THAT DESCRIBE THIS APP'S OWN FLOW COME FIRST, and they are
		 * deliberately NOT gated on the verdict. A flow in flight is an action the
		 * user is in the middle of: withdrawing the capability, or a verdict that
		 * has not caught up yet, must not erase the operation they started or the
		 * pasted-code step it is waiting on.
		 */
		if (
			phase.kind === "starting" ||
			phase.kind === "running" ||
			phase.kind === "settling"
		) {
			return { kind: "signing-in", hasTunnel };
		}
		if (phase.kind === "input-required") {
			return { kind: "input-required", message: phase.message };
		}
		/*
		 * EVERYTHING BELOW IS A CLAIM ABOUT THE LOGIN, so both gates cover all of
		 * it - a SETTLED phase included, which used to be returned above them and
		 * therefore outlived the condition it reports (agent review round 1, M-1).
		 *
		 * `enabled` is repeated here rather than left to the query: the issue must
		 * disappear the moment the capability is withdrawn or fails, and a cached
		 * answer from before the withdrawal would otherwise keep a callout on
		 * screen that the surface can no longer refetch or act on.
		 *
		 * AND THE VERDICT WINS OVER A SETTLED PHASE. Nothing clears that phase but
		 * a further `start()` or a `cancel()`, so while this branch was
		 * unconditional two dead ends were reachable: a failure left a stale
		 * "Sign-in failed" line - with a retry - over a login that had healed, and
		 * the 409/422 refusals, which keep no retry, left a standing sentence with
		 * no control at all. The phase is this app's memory of one operation; the
		 * verdict is what the backend says about the credential, and a block that
		 * STANDS may only repeat the second. A refusal's own exit is `dismiss()`.
		 */
		if (!enabled) return { kind: "hidden" };
		if (verdict?.state !== "login_required") return { kind: "hidden" };
		if (
			!hasTunnel &&
			(!relevantForNonTunnel ||
				(verdictSignature !== null && activeSnooze === verdictSignature))
		) {
			return { kind: "hidden" };
		}
		if (phase.kind === "settled") {
			return {
				kind: "settled",
				message: phase.message,
				canRetry: phase.canRetry,
				cancelled: phase.cancelled,
				hasTunnel,
				refusal: phase.refusal,
			};
		}
		if (phase.kind === "not-cleared") {
			return {
				kind: "not-cleared",
				remedy,
				reason,
				orgName,
				hasTunnel,
			};
		}
		return {
			kind: "needs-sign-in",
			remedy,
			reason,
			orgName,
			hasTunnel,
		};
	})();

	return {
		issue,
		lastOutcome,
		start,
		cancel,
		dismiss,
		snooze,
	};
}

/**
 * Which refusal this is, for the two that name their own remedy and therefore
 * must not offer the surface's action again.
 *
 * Read from the STATUS rather than from the sentence, because the backend's copy
 * is not a contract: 409 is another flow holding the one loopback port, 422 is a
 * backend that has no browser sign-in route at all. Everything else - including
 * the typed `radient_*` refusals, whose messages are authored for a user - keeps
 * the retry, and answers `null` here.
 *
 * The two are told apart because the surface owes each a different thing, and
 * the difference is where the user can go: `sign-in-active` has a flow they can
 * finish or release, in Settings, under Providers; `no-browser-flow` has
 * nowhere, because the route it names is what is missing.
 */
function refusalKind(error: unknown): RadientRefusal | null {
	const status = (error as { status?: unknown } | null)?.status;
	if (status === 409) return "sign-in-active";
	if (status === 422) return "no-browser-flow";
	return null;
}
