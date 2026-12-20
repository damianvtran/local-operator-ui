/**
 * Radient Guard's reads and writes on the desktop plane.
 *
 * TWO READS, ONE OWNER EACH.
 * - `useGuardPrompts` is the PENDING-CONSENT read: the `guard_consent` cards in
 *   `GET /v1/desktop/approvals` (`features.approvals`). It shares the Mesh tray's
 *   query KEY so the app polls one list, but its own `select`: `useMeshApprovals`
 *   drops guard rows because a privacy consent is not a mesh fact, and this is the
 *   only reader that keeps them.
 * - `useGuardStatus` is the STATUS/INDICATOR read (`GET /v1/desktop/guard`,
 *   `features.guard`): local facts only, no network, so an interval costs one local
 *   read and no socket at all (the same argument `mesh-approvals.ts` makes for its
 *   poll).
 *
 * WHY NOTHING HERE CAN GRANT. The writes are: decline (the generic deny), the typed
 * accept (built only by `guardShareRequest`, fired only from the dialog's Share
 * button), stop sharing and share again. There is no auto-answer, no list-level
 * approve and no auto-approval-mode hook: a Guard consent is answered by a person
 * pressing a button on a card they opened (RFC §5.2.3, §5.9).
 *
 * NON-TEAM ACCOUNTS CALL NOTHING BUT THE TWO READS. The renderer never speaks to
 * `/v1/guard/*` at all (the host does, and only for an org that raised Guard); a
 * non-Team status read answers `mode: "non_team"` from cached facts, and the
 * non-Team card read is made only while that card is on screen.
 */

import {
	type DesktopCapabilities,
	DesktopControlError,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopKeys,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	radientAuthoritySnapshot,
	useObservedRadientAuthority,
} from "@shared/hooks/radient-account-authority";
import {
	type QueryClient,
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	type DesktopRequest,
	sessionIdPattern,
} from "../../../../shared/desktop-contract";
import {
	type GuardAnswerOutcome,
	guardAcceptOutcome,
	guardApplyOutcome,
	guardApplyRefusal,
	guardCardExpired,
} from "../../../../shared/guard-consent";
import {
	type GuardNonTeamCard,
	type GuardOrg,
	type GuardRevokeResult,
	type GuardStatus,
	guardNonTeamCard,
	guardRevokeResultSchema,
	guardStatus,
} from "../../../../shared/guard-status";
import {
	type GuardReportKind,
	type GuardReportReceipt,
	type GuardSessionScope,
	type GuardWorkFalsePositive,
	type GuardWorkFalsePositiveLimitsMode,
	type GuardWorkScope,
	type GuardWorkToggleAck,
	guardReportReceipt,
	guardSessionScope,
	guardWorkFalsePositive,
	guardWorkFalsePositiveLimitsMode,
	guardWorkFalsePositiveMaySend,
	guardWorkScope,
	guardWorkToggleAck,
	isGuardOrgSharing,
	isGuardSessionInProgress,
	isWorkScopeUnsupportedError,
} from "../../../../shared/guard-work-scope";
import {
	type MeshApprovalRow,
	meshApprovalKeys,
	readApprovalRows,
} from "../mesh/mesh-approvals";
import {
	type GuardOffer,
	type GuardPromptView,
	guardTerminalOffers,
	guardWaitingViews,
	isPendingGuardOffer,
} from "./guard-prompt-model";

export const guardKeys = {
	status: ["desktop", "guard", "status"] as const,
	nonTeamCard: ["desktop", "guard", "non-team-card"] as const,
	workScopeAll: ["desktop", "guard", "work-scope"] as const,
	workScope: (tenantId: string) =>
		["desktop", "guard", "work-scope", tenantId] as const,
	workFalsePositive: (tenantId: string) =>
		["desktop", "guard", "work-false-positive", tenantId] as const,
	// A member change need not change the tenant. Keep prior receipts and late
	// mutation replies out of the next account's Settings observer.
	workChoice: (tenantId: string, accountId: string) =>
		["desktop", "guard", "work-false-positive", tenantId, accountId] as const,
	sessionScopeAll: ["desktop", "guard", "session"] as const,
	sessionScope: (sessionId: string) =>
		["desktop", "guard", "session", sessionId] as const,
};

/** Same cadence as the approvals rail: the read is local and the wait is a person's. */
export const GUARD_POLL_MS = 15_000;
/** Polling cadence while a finished work session is checking locally or waiting to send. */
export const GUARD_SESSION_PROGRESS_POLL_MS = 2_500;

/** `features.guard`: the status, non-Team card, revoke and share-again routes exist. */
export function useGuardRoutes(): boolean {
	const capabilities = useDesktopCapabilities();
	return desktopFeatureEnabled(capabilities.data, "guard");
}

/**
 * `features.guard_work_false_positive`: the agent-reported-mistaken-blocks routes
 * exist. Absent => the whole control is hidden (not drawn disabled): a host without
 * the feature must not be offered a choice it cannot describe or honour.
 */
export function useGuardWorkFalsePositiveRoutes(): boolean {
	const capabilities = useDesktopCapabilities();
	return (
		desktopFeatureEnabled(capabilities.data, "guard") &&
		desktopFeatureEnabled(capabilities.data, "guard_work_false_positive")
	);
}

/** `features.approvals`: the pending `guard_consent` card can be read and answered. */
export function useGuardCardPlane(): boolean {
	const capabilities = useDesktopCapabilities();
	return desktopFeatureEnabled(capabilities.data, "approvals");
}

/**
 * Module-level so `select` keeps one identity: an inline arrow is a new function
 * each render, which makes react-query re-run it and hand every consumer (the gear
 * count, the entries, the section) a fresh array to re-render on.
 */
const guardRows = (rows: MeshApprovalRow[]): MeshApprovalRow[] =>
	rows.filter((row) => row.kind === "guard");

export function useGuardPrompts({ poll = true }: { poll?: boolean } = {}) {
	const enabled = useGuardCardPlane();
	return useQuery({
		queryKey: meshApprovalKeys.approvals,
		enabled,
		queryFn: readApprovalRows,
		select: guardRows,
		retry: false,
		staleTime: poll ? 10_000 : Number.POSITIVE_INFINITY,
		refetchInterval: enabled && poll ? GUARD_POLL_MS : false,
		refetchOnWindowFocus: poll,
	});
}

/** How many consent prompts wait: the one number the rail's gear mark states. */
export function useGuardWaitingCount(): number {
	const prompts = useGuardPrompts();
	const views = guardWaitingViews(prompts.data ?? []);
	const { enabled, scope } = useGuardNoticeContext(views);
	const status = useGuardStatus({
		poll: false,
		scope,
		active: !!scope && enabled && prompts.isSuccess,
	});
	if (!enabled || !scope || !prompts.isSuccess || !status.isSuccess) return 0;
	return (
		views.filter((view) => isPendingGuardOffer(view, status.data)).length +
		guardTerminalOffers(status.data).length
	);
}

/** A confirmation belongs to the credential epoch and the signable base offers
 * at read START. A React remount alone can join an older in-flight request.
 * Use the same identity in the shell and lazy Settings, independent of locale,
 * dismissals and unchanged polls. The two digests bind even a reused row id. */
function guardNoticeContext(
	views: GuardPromptView[],
	token: string | undefined,
	capabilities: DesktopCapabilities | null | undefined,
) {
	const enabled =
		desktopFeatureEnabled(capabilities, "guard") &&
		desktopFeatureEnabled(capabilities, "approvals");
	const now = Date.now();
	const offers = views.filter(
		(view) =>
			!view.optional &&
			view.shareRequest &&
			!guardCardExpired(view.expiresAt, now),
	);
	// A fresh computer may have no approval at all. Scope that empty list too:
	// the local status read is the only place a terminal-only request exists.
	const scope = token
		? JSON.stringify([
				token,
				views.map((view) => [
					view.tenant,
					view.org,
					view.approvalId,
					view.optional ? view.optional : view.proof,
					view.shareRequest,
					view.expiresAt,
				]),
			])
		: undefined;
	return { enabled, offers, scope };
}

export function useGuardNoticeContext(views: GuardPromptView[]) {
	const { accountId, token } = useObservedRadientAuthority();
	const capabilities = useDesktopCapabilities();
	return {
		accountId,
		...guardNoticeContext(
			views,
			accountId && token,
			capabilities.isSuccess ? capabilities.data : undefined,
		),
	};
}

/** A click can beat React Query's batched notification. Rebuild the same
 * binding from the cache and authority journal, not the last render. */
export function isGuardNoticeCurrent(
	client: QueryClient,
	scope: string,
	view: GuardOffer,
	completed?: GuardStatus | null,
): boolean {
	const capabilities = client.getQueryState<DesktopCapabilities | null>(
		desktopKeys.capabilities,
	);
	const prompts = client.getQueryState<MeshApprovalRow[]>(
		meshApprovalKeys.approvals,
	);
	const status = client.getQueryState<GuardStatus | null>([
		...guardKeys.status,
		scope,
	]);
	if (
		capabilities?.status !== "success" ||
		prompts?.status !== "success" ||
		status?.status !== "success" ||
		(completed !== undefined &&
			(status.fetchStatus !== "idle" || status.data !== completed)) ||
		status.isInvalidated ||
		prompts.isInvalidated
	)
		return false;
	const current = guardNoticeContext(
		guardWaitingViews(prompts.data ?? []),
		radientAuthoritySnapshot(client),
		capabilities.data,
	);
	return (
		current.enabled &&
		current.scope === scope &&
		isPendingGuardOffer(view, status.data)
	);
}

export function useGuardStatus({
	poll = true,
	refreshOnMount = false,
	active = true,
	scope,
}: {
	poll?: boolean;
	refreshOnMount?: boolean;
	active?: boolean;
	scope?: string;
} = {}) {
	const enabled = useGuardRoutes() && active;
	return useQuery<GuardStatus | null>({
		// Prefix invalidations still reach every active status observer. An old
		// account or offer cannot supply the new observer's value, even if some
		// other surface is still observing the old key.
		queryKey: scope ? [...guardKeys.status, scope] : guardKeys.status,
		enabled,
		queryFn: async (context) => {
			// IPC cannot be recalled. Subscribe to cancellation for scoped reads
			// so the last observer leaving also discards the late completion.
			const signal = scope ? context.signal : undefined;
			const result = await desktopResult<unknown>({ op: "guard.status" });
			signal?.throwIfAborted();
			return guardStatus(result);
		},
		// A newly arrived offer must not rely on status cached for an old
		// account or a previous offer. This is a local read, not another timer.
		refetchOnMount: refreshOnMount ? "always" : true,
		retry: false,
		staleTime:
			refreshOnMount && poll ? 0 : poll ? 10_000 : Number.POSITIVE_INFINITY,
		refetchInterval: enabled && poll ? GUARD_POLL_MS : false,
		refetchOnWindowFocus: poll,
	});
}

/**
 * The non-Team card read. It is the ONE read of this family that reaches the
 * network (the host asks the trial-eligibility proxy), so it is made only while
 * the card is drawn, and a failure is the plain "See Radient Team" card.
 */
export function useGuardNonTeamCard(enabled: boolean) {
	const routes = useGuardRoutes();
	return useQuery<GuardNonTeamCard | null>({
		queryKey: guardKeys.nonTeamCard,
		enabled: enabled && routes,
		queryFn: async () =>
			guardNonTeamCard(
				await desktopResult<unknown>({ op: "guard.nonTeamCard" }),
			),
		retry: false,
		staleTime: 60_000,
	});
}

/**
 * Answer a consent card: the typed accept, its retry, or the decline. The LIST stays
 * the one authority for what happened (settle invalidates it), so there is no second
 * copy of "accepted" to disagree with the store. No automatic retry: a replayed
 * accept would sign twice; the one retry is `approvals.applyOperation`, which never
 * signs and which the person asks for.
 *
 * THE RESULT IS READ, NOT ASSUMED (S-1, security review U1 r1). A 200 from the typed
 * accept means the host SIGNED; whether it could SEND the grant is `applied.ok`. A
 * grant is "done" only when both phases say so (`guardAcceptOutcome`); a signed card
 * whose apply was refused comes back as `not_applied` with the host's own sentence,
 * and a reply this build cannot read is `unreadable`, never success.
 */
export function useGuardAnswer() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		mutationFn: async (
			request: DesktopRequest,
		): Promise<GuardAnswerOutcome> => {
			if (request.op === "approvals.approveOperation")
				return guardAcceptOutcome(await desktopResult<unknown>(request));
			if (request.op === "approvals.applyOperation") {
				try {
					return guardApplyOutcome(await desktopResult<unknown>(request));
				} catch (error) {
					// An apply refusal is a 409 whose `detail.apply_outcome` says whether
					// another try can work; anything else is a real failure.
					const refusal =
						error instanceof DesktopControlError
							? guardApplyRefusal(error.detail)
							: null;
					if (refusal) return refusal;
					throw error;
				}
			}
			await desktopResult<unknown>(request);
			return { kind: "done" };
		},
		onSettled: () => {
			void client.invalidateQueries({ queryKey: meshApprovalKeys.approvals });
			void client.invalidateQueries({ queryKey: guardKeys.status });
		},
	});
}

/** Stop sharing. `revoke_pending` is a success: the local stop is already committed. */
export function useGuardRevoke() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		mutationFn: async (tenant: string): Promise<GuardRevokeResult | null> => {
			const parsed = guardRevokeResultSchema.safeParse(
				await desktopResult<unknown>({ op: "guard.revoke", tenant }),
			);
			return parsed.success ? parsed.data : null;
		},
		onSettled: () => {
			void client.invalidateQueries({ queryKey: guardKeys.status });
		},
	});
}

/** Lift a sticky answer. It grants nothing: the org's prompt returns as a card. */
export function useGuardShareAgain() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		mutationFn: async (tenant: string): Promise<void> => {
			await desktopResult<unknown>({ op: "guard.shareAgain", tenant });
		},
		onSettled: () => {
			void client.invalidateQueries({ queryKey: guardKeys.status });
			void client.invalidateQueries({ queryKey: meshApprovalKeys.approvals });
		},
	});
}

/* ------------------------------------------------ C4 work-only sharing */

async function readWorkScope(tenantId: string): Promise<GuardWorkScope | null> {
	try {
		return guardWorkScope(
			await desktopResult<unknown>({ op: "guard.workScope.get", tenantId }),
		);
	} catch (error) {
		// Older `local-operator` backends return 404 on `/v1/desktop/guard/work-scope`:
		// degrade gracefully to `null` so work-session controls stay hidden without errors.
		if (isWorkScopeUnsupportedError(error)) return null;
		throw error;
	}
}

/** Per-org Guard work-scope read (`GET /v1/desktop/guard/work-scope?tenant_id=...`). */
export function useGuardWorkScope(
	tenantId: string | undefined,
	{ enabled = true, poll = false }: { enabled?: boolean; poll?: boolean } = {},
) {
	const routes = useGuardRoutes();
	const active = routes && enabled && Boolean(tenantId);
	return useQuery<GuardWorkScope | null>({
		queryKey: guardKeys.workScope(tenantId ?? ""),
		enabled: active,
		queryFn: async () => (tenantId ? readWorkScope(tenantId) : null),
		retry: false,
		staleTime: poll ? 10_000 : Number.POSITIVE_INFINITY,
		refetchInterval: active && poll ? GUARD_POLL_MS : false,
		refetchOnWindowFocus: poll,
	});
}

/**
 * Multi-org work-scope read for the chat pane: reads ONLY orgs where Guard is
 * actively sharing so non-Team accounts and paused/declined orgs incur zero
 * work-scope requests.
 */
export function useGuardWorkScopes(
	orgs: readonly GuardOrg[],
	{ enabled = true }: { enabled?: boolean } = {},
): ReadonlyMap<string, GuardWorkScope | null> {
	const routes = useGuardRoutes();
	const sharingOrgs = orgs.filter(isGuardOrgSharing);
	const results = useQueries({
		queries: sharingOrgs.map((org) => ({
			queryKey: guardKeys.workScope(org.tenant),
			enabled: routes && enabled,
			queryFn: () => readWorkScope(org.tenant),
			retry: false,
			staleTime: 15_000,
			refetchOnWindowFocus: false,
		})),
	});
	const map = new Map<string, GuardWorkScope | null>();
	for (let i = 0; i < sharingOrgs.length; i += 1) {
		map.set(sharingOrgs[i].tenant, results[i]?.data ?? null);
	}
	return map;
}

/** Save selected work-session team ids (`PUT /v1/desktop/guard/work-scope`). */
export function useSaveGuardWorkTeams() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		mutationFn: async ({
			tenantId,
			teamIds,
		}: {
			tenantId: string;
			teamIds: string[];
		}): Promise<GuardWorkScope | null> =>
			guardWorkScope(
				await desktopResult<unknown>({
					op: "guard.workScope.save",
					tenantId,
					teamIds,
				}),
			),
		onSuccess: (updated, { tenantId }) => {
			if (updated) {
				client.setQueryData(guardKeys.workScope(tenantId), updated);
			}
		},
		onSettled: (_data, _error, { tenantId }) => {
			void client.invalidateQueries({
				queryKey: guardKeys.workScope(tenantId),
			});
			void client.invalidateQueries({
				queryKey: guardKeys.workFalsePositive(tenantId),
			});
			void client.invalidateQueries({ queryKey: guardKeys.status });
		},
	});
}

/** Pause work-session sharing (`POST /v1/desktop/guard/work-scope/pause`). */
export function usePauseGuardWork() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		mutationFn: async (tenantId: string): Promise<GuardWorkToggleAck> =>
			guardWorkToggleAck(
				await desktopResult<unknown>({
					op: "guard.workScope.pause",
					tenantId,
				}),
			),
		onSuccess: (ack, tenantId) => {
			if (ack.scope) {
				client.setQueryData(guardKeys.workScope(tenantId), ack.scope);
			} else if (ack.paused === true) {
				client.setQueryData<GuardWorkScope | null>(
					guardKeys.workScope(tenantId),
					(prev) => (prev ? { ...prev, paused: true } : prev),
				);
			}
		},
		onSettled: (_data, _error, tenantId) => {
			void client.invalidateQueries({
				queryKey: guardKeys.workScope(tenantId),
			});
			void client.invalidateQueries({
				queryKey: guardKeys.workFalsePositive(tenantId),
			});
			void client.invalidateQueries({ queryKey: guardKeys.status });
			void client.invalidateQueries({ queryKey: guardKeys.sessionScopeAll });
		},
	});
}

/** Resume work-session sharing (`POST /v1/desktop/guard/work-scope/resume`). */
export function useResumeGuardWork() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		mutationFn: async (tenantId: string): Promise<GuardWorkToggleAck> =>
			guardWorkToggleAck(
				await desktopResult<unknown>({
					op: "guard.workScope.resume",
					tenantId,
				}),
			),
		onSuccess: (ack, tenantId) => {
			if (ack.scope) {
				client.setQueryData(guardKeys.workScope(tenantId), ack.scope);
			} else if (ack.paused === false) {
				client.setQueryData<GuardWorkScope | null>(
					guardKeys.workScope(tenantId),
					(prev) => (prev ? { ...prev, paused: false } : prev),
				);
			}
		},
		onSettled: (_data, _error, tenantId) => {
			void client.invalidateQueries({
				queryKey: guardKeys.workScope(tenantId),
			});
			void client.invalidateQueries({
				queryKey: guardKeys.workFalsePositive(tenantId),
			});
			void client.invalidateQueries({ queryKey: guardKeys.status });
		},
	});
}

/**
 * Send a deliberate enum-only report (`POST /v1/desktop/guard/reports/send`).
 * Works during Work Pause; blocked when Guard sharing is stopped. Never carries
 * session identifiers or free text.
 */
export function useSendGuardReport() {
	return useMutation({
		retry: false,
		mutationFn: async ({
			tenantId,
			kind,
		}: {
			tenantId: string;
			kind: GuardReportKind;
		}): Promise<GuardReportReceipt | null> =>
			guardReportReceipt(
				await desktopResult<unknown>({
					op: "guard.reports.send",
					tenantId,
					kind,
				}),
			),
	});
}

/* ------------------------------------ Agent-reported mistaken blocks */

/**
 * Parse one host reply for the REQUESTED org only. A reply that names another
 * tenant is dropped to `null` ("never display another account's result"), as is
 * anything malformed: the caller then claims nothing.
 */
function readWorkFalsePositive(
	tenantId: string,
	value: unknown,
): GuardWorkFalsePositive | null {
	const parsed = guardWorkFalsePositive(value);
	return parsed && parsed.tenant_id === tenantId ? parsed : null;
}

/** Cadence while a report is in flight or the purpose may still send: delivery receipts arrive on their own. */
export const GUARD_FALSE_POSITIVE_ACTIVE_POLL_MS = 5_000;

/**
 * Resolve the effective Radient member id for per-account Guard caches: prefer an
 * explicit prop when supplied, otherwise fall back to the observed Radient account
 * authority so sibling observers (Settings, Stop sharing, Session bar) share one
 * query key and stay isolated across member switches.
 */
function useEffectiveGuardAccountId(accountId?: string): string {
	const observed = useObservedRadientAuthority().accountId;
	return accountId || observed || "";
}

/**
 * Host state of the purpose for one org (`GET /v1/desktop/guard/work-false-positive`).
 * `null` data = the host answered something this app will not claim anything from.
 * It never carries a usable OFFER: the member-facing offer is always the separate,
 * fresh `useOfferGuardWorkFalsePositive` read made when the section is opened.
 */
export function useGuardWorkFalsePositive(
	tenantId: string | undefined,
	{ enabled = true, accountId }: { enabled?: boolean; accountId?: string } = {},
) {
	const routes = useGuardWorkFalsePositiveRoutes();
	const effectiveAccountId = useEffectiveGuardAccountId(accountId);
	const active = routes && enabled && Boolean(tenantId);
	return useQuery<GuardWorkFalsePositive | null>({
		queryKey: guardKeys.workChoice(tenantId ?? "", effectiveAccountId),
		enabled: active,
		queryFn: async () =>
			tenantId
				? readWorkFalsePositive(
						tenantId,
						await desktopResult<unknown>({
							op: "guard.workFalsePositive.get",
							tenantId,
						}),
					)
				: null,
		retry: false,
		staleTime: 10_000,
		refetchOnMount: "always",
		// Never serve one open's answer (or another account's receipt) to the next: an
		// unobserved entry is dropped at once, so each open reads fresh host state.
		gcTime: 0,
		refetchInterval: (query) =>
			active &&
			(guardWorkFalsePositiveMaySend(query.state.data) ||
				query.state.data?.delivery?.status === "pending")
				? GUARD_FALSE_POSITIVE_ACTIVE_POLL_MS
				: false,
		refetchOnWindowFocus: true,
	});
}

/**
 * Which limitation copy belongs beside privacy / Pause / Stop / Finish for `tenantId`.
 * A failed or stale read is treated as UNKNOWN (never as "off"), so the sentence is
 * the conditional one rather than silence.
 */
export function useGuardWorkFalsePositiveLimitsMode(
	tenantId: string | undefined,
	{ enabled = true, accountId }: { enabled?: boolean; accountId?: string } = {},
): GuardWorkFalsePositiveLimitsMode {
	const routes = useGuardWorkFalsePositiveRoutes();
	const state = useGuardWorkFalsePositive(tenantId, { enabled, accountId });
	return guardWorkFalsePositiveLimitsMode(
		routes && enabled,
		state.isError ? null : state.data,
	);
}

/**
 * Ask the host for a FRESH offer (`POST .../offer`). Deliberately a mutation, not a
 * query: a query result is cached and shared, and an offer id must never be reused
 * across opens or surfaces. The caller keeps the one result in its own state and
 * drops it when the section closes.
 */
export function useOfferGuardWorkFalsePositive() {
	return useMutation({
		retry: false,
		mutationFn: async (
			tenantId: string,
		): Promise<GuardWorkFalsePositive | null> =>
			readWorkFalsePositive(
				tenantId,
				await desktopResult<unknown>({
					op: "guard.workFalsePositive.offer",
					tenantId,
				}),
			),
	});
}

/**
 * The member's single gesture for this purpose (`POST .../accept`). The offer id and
 * digest are echoed exactly as the fresh offer served them; nothing is hashed or
 * rewritten here. Fired only from the section's explicit confirm button.
 */
export function useAcceptGuardWorkFalsePositive(accountId?: string) {
	const client = useQueryClient();
	const effectiveAccountId = useEffectiveGuardAccountId(accountId);
	return useMutation({
		retry: false,
		mutationFn: async ({
			tenantId,
			offerId,
			disclosureDigest,
		}: {
			tenantId: string;
			offerId: string;
			disclosureDigest: string;
		}): Promise<GuardWorkFalsePositive | null> =>
			readWorkFalsePositive(
				tenantId,
				await desktopResult<unknown>({
					op: "guard.workFalsePositive.accept",
					tenantId,
					offerId,
					disclosureDigest,
				}),
			),
		onSuccess: (updated, { tenantId }) => {
			if (updated?.state === "active") {
				client.setQueryData(
					guardKeys.workChoice(tenantId, effectiveAccountId),
					updated,
				);
			}
		},
		onSettled: (_data, _error, { tenantId }) => {
			void client.invalidateQueries({
				queryKey: guardKeys.workFalsePositive(tenantId),
			});
		},
	});
}

/** Independent withdrawal (`POST .../withdraw`): the safe-direction undo, never gated on a fresh offer. */
export function useWithdrawGuardWorkFalsePositive(accountId?: string) {
	const client = useQueryClient();
	const effectiveAccountId = useEffectiveGuardAccountId(accountId);
	return useMutation({
		retry: false,
		mutationFn: async (
			tenantId: string,
		): Promise<GuardWorkFalsePositive | null> =>
			readWorkFalsePositive(
				tenantId,
				await desktopResult<unknown>({
					op: "guard.workFalsePositive.withdraw",
					tenantId,
				}),
			),
		onSuccess: (updated, tenantId) => {
			// Only explicit off or withdrawal_pending replies may replace the cached
			// choice: a daemon HTTP 200 `{ state: "unavailable" }` error fallback must
			// not clobber cached `active`/`granting` and hide Withdraw + the failure alert.
			if (
				updated &&
				(updated.state === "off" || updated.state === "withdrawal_pending")
			) {
				client.setQueryData(
					guardKeys.workChoice(tenantId, effectiveAccountId),
					updated,
				);
			}
		},
		onSettled: (_data, _error, tenantId) => {
			void client.invalidateQueries({
				queryKey: guardKeys.workFalsePositive(tenantId),
			});
		},
	});
}

/** Per-session Guard work-scope read (`GET /v1/desktop/guard/sessions/{session_id}`). */
export function useGuardSessionScope(
	sessionId: string | undefined,
	{ enabled = true }: { enabled?: boolean } = {},
) {
	const routes = useGuardRoutes();
	const validId = Boolean(sessionId && sessionIdPattern.test(sessionId));
	const active = routes && enabled && validId;
	return useQuery<GuardSessionScope | null>({
		queryKey: guardKeys.sessionScope(sessionId ?? ""),
		enabled: active,
		queryFn: async () => {
			if (!sessionId || !sessionIdPattern.test(sessionId)) return null;
			try {
				return guardSessionScope(
					await desktopResult<unknown>({
						op: "guard.sessions.get",
						sessionId,
					}),
				);
			} catch (error) {
				// Older backends return 404: hide session work controls cleanly without errors.
				if (isWorkScopeUnsupportedError(error)) return null;
				throw error;
			}
		},
		retry: false,
		staleTime: 10_000,
		refetchInterval: (query) =>
			active && isGuardSessionInProgress(query.state.data)
				? GUARD_SESSION_PROGRESS_POLL_MS
				: false,
		refetchOnWindowFocus: false,
	});
}

/** Bind a session to a work team (`POST /v1/desktop/guard/sessions/{session_id}/bind`). */
export function useBindGuardSession() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		mutationFn: async ({
			sessionId,
			tenantId,
			teamId,
		}: {
			sessionId: string;
			tenantId: string;
			teamId: string;
		}): Promise<GuardSessionScope | null> =>
			guardSessionScope(
				await desktopResult<unknown>({
					op: "guard.sessions.bind",
					sessionId,
					tenantId,
					teamId,
				}),
			),
		onSuccess: (updated, { sessionId }) => {
			if (updated) {
				client.setQueryData(guardKeys.sessionScope(sessionId), updated);
			}
		},
		onSettled: (_data, _error, { sessionId }) => {
			void client.invalidateQueries({
				queryKey: guardKeys.sessionScope(sessionId),
			});
		},
	});
}

/** Irreversibly mark a session private and discard pending buffer. */
export function useMarkGuardSessionPrivate() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		mutationFn: async (sessionId: string): Promise<GuardSessionScope | null> =>
			guardSessionScope(
				await desktopResult<unknown>({
					op: "guard.sessions.private",
					sessionId,
				}),
			),
		onSuccess: (updated, sessionId) => {
			if (updated) {
				client.setQueryData(guardKeys.sessionScope(sessionId), updated);
			}
		},
		onSettled: (_data, _error, sessionId) => {
			void client.invalidateQueries({
				queryKey: guardKeys.sessionScope(sessionId),
			});
		},
	});
}

/** Seal a work session read-only, run the zero-egress local check, and promote if work-only. */
export function useFinishGuardSession() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		mutationFn: async (sessionId: string): Promise<GuardSessionScope | null> =>
			guardSessionScope(
				await desktopResult<unknown>({
					op: "guard.sessions.finish",
					sessionId,
				}),
			),
		onSuccess: (updated, sessionId) => {
			if (updated) {
				client.setQueryData(guardKeys.sessionScope(sessionId), updated);
			}
		},
		onSettled: (_data, _error, sessionId) => {
			void client.invalidateQueries({
				queryKey: guardKeys.sessionScope(sessionId),
			});
		},
	});
}
