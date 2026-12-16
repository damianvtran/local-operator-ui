import type { DesktopResponse } from "../shared/desktop-contract";
import type { DesktopFeedFrame } from "../shared/desktop-session-contract";
import { TEAM_BRIDGE_NOTIFY_POLL_MS } from "../shared/team-bridge-poll";
import { AppAttentionProjection } from "./app-attention-projection";
import type { AppIconBadgeSnapshot } from "./app-icon-badge";

interface ServicePorts {
	request: (input: unknown) => Promise<DesktopResponse>;
	publish: (snapshot: AppIconBadgeSnapshot, enabled: boolean) => void;
	clear: () => void;
	/** Production verifies the op against the current UI request schema. */
	supportsUnreadEvents?: boolean;
	/**
	 * A different principal is (or may be) signed in from the one this service last
	 * saw — fired by the same fence that stops an old aggregate landing after a
	 * sign-out, so there is one definition of "the account changed" in the app.
	 *
	 * The link-preview artifact cache subscribes here: it holds third-party image
	 * BYTES on disk for 24 h, and those must not outlive the account that fetched
	 * them, any more than the banner images this app already keeps in memory only.
	 * This class decides nothing about that cache; it only says when.
	 */
	principalChanged?: () => void;
	/**
	 * The principal this app can see RIGHT NOW, or `null` for a verified sign-out.
	 *
	 * WHY A SECOND PORT AND NOT THE ONE ABOVE. `principalChanged` is an EVENT whose
	 * only witness is `observeResponse`, so it fires on `null -> <account>` at the
	 * first renderer status of every launch and never fires at all for a principal
	 * that changed while this process was not running. A disk cache that must drop
	 * one account's images cannot be built on that: it needs the STATE, from both
	 * sources that can establish one — a renderer status and the reconcile poll
	 * (`reconcile`, which assigns `account` without ever passing through the fence).
	 * `team-bridge-image-cache.ts` consumes this; `fence()` remains the transition.
	 */
	principalResolved?: (accountId: string | null) => void;
}

/**
 * A pending Radient Guard consent is the member's own privacy decision, filed on
 * the approvals plane only because the host has one pending-record store. The Guard
 * RFC (v0.9 §5.2.3) puts the prompt in the app, "never takes focus", and sends no
 * push, so a native attention mark would be the very interruption it rules out (the
 * gear's corner count is its one mark).
 *
 * WHAT THIS DOES AND DOES NOT COVER (security review U1 r1, S-3). It keeps a guard
 * row out of the mark when the mark is computed from the HTTP approvals LIST, which
 * is the read this service makes. It does NOT keep the mark off when the host's live
 * `approvals` feed frame says `pending: true`: `DesktopFeed._approval_snapshot` sets
 * `pending` for ANY `requested` record, the `guard_consent` mirror card included, and
 * that frame also feeds this service. So a waiting Guard card can still light the
 * badge dot (no focus, no bounce, no push) until the host excludes the kind from that
 * predicate. That is a host-side change (core `desktop_feed.py`), recorded as an open
 * item on the RFC ledger rather than worked around here.
 *
 * Matched on the typed block's `operation`, the only marker the host's approvals
 * row carries (`kind` is absent on the wire). The literal is repeated from
 * `shared/guard-consent.ts` on purpose: that module pulls in zod, and this file is
 * loaded dependency-free by `scripts/app-attention.test.mjs`.
 */
export function isGuardConsentRow(row: unknown): boolean {
	const typed = (row as { typed_approval?: { operation?: unknown } } | null)
		?.typed_approval;
	return typed?.operation === "guard_consent";
}

/**
 * Sum the additive Team Bridge Crossing attention counts on an unread or
 * summary payload so pending shared channel requests and outbound/inbound
 * approvals surface immediately in the Dock / Tray badge even on another view.
 */
function nonNegativeSafeInt(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: 0;
}

export function crossingAttentionFromUnread(
	unread: Record<string, unknown> | undefined,
): number {
	if (!unread) return 0;
	return (
		nonNegativeSafeInt(unread.pending_crossing_requests) +
		nonNegativeSafeInt(unread.pending_crossing_outbound_approvals) +
		nonNegativeSafeInt(unread.pending_crossing_inbound_approvals)
	);
}

export function crossingAttentionFromSummary(
	summary: Record<string, unknown> | undefined,
): number {
	if (!summary) return 0;
	return (
		nonNegativeSafeInt(summary.pending_incoming_count) +
		nonNegativeSafeInt(summary.pending_outbound_approvals) +
		nonNegativeSafeInt(summary.pending_inbound_approvals)
	);
}

export function bridgeAttentionTotal(
	unread: Record<string, unknown> | undefined,
	summary?: Record<string, unknown>,
): number {
	const base = nonNegativeSafeInt(unread?.total);
	if (summary !== undefined) {
		return base + crossingAttentionFromSummary(summary);
	}
	return base + crossingAttentionFromUnread(unread);
}

/** One app-owned observer, not a renderer hook or a notification counter.
 * Authority reads are serial/coalesced; a write while a read is in flight owes
 * one new read, never an old response overwriting the post-write projection.
 * Long polling invalidates the existing account aggregate; it does not derive
 * a second unread policy or fan out across organizations.
 */
export class AppAttentionService {
	readonly projection: AppAttentionProjection;
	private generation = 0;
	private dirty = false;
	private bridgeDirty = false;
	private running = false;
	private stopped = false;
	private account: string | null = null;
	private cursor: string | undefined;
	private bridgeEvents = false;
	private watching = false;
	private retry: ReturnType<typeof setTimeout> | undefined;
	private poll: ReturnType<typeof setInterval> | undefined;

	constructor(private readonly ports: ServicePorts) {
		this.projection = new AppAttentionProjection((snapshot, enabled) => {
			if (!this.stopped) ports.publish(snapshot, enabled);
		});
		this.armPoll();
	}

	reset(): void {
		if (this.stopped) return;
		this.generation++;
		this.account = null;
		this.cursor = undefined;
		this.bridgeEvents = false;
		if (this.retry) clearTimeout(this.retry);
		this.retry = undefined;
		this.projection.reset();
		this.ports.clear();
		this.invalidate();
	}

	stop(): void {
		this.stopped = true;
		this.generation++;
		if (this.retry) clearTimeout(this.retry);
		if (this.poll) clearInterval(this.poll);
		this.retry = this.poll = undefined;
		this.ports.clear();
	}

	/** Only the existing cancelled-quit release re-arms this observer. */
	resume(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.armPoll();
		this.projection.refresh();
		this.invalidate();
	}

	private armPoll(): void {
		if (this.poll || this.stopped) return;
		// Interim existing 30 s bound until upstream account invalidation ships.
		// One account aggregate, never per-org. Cross-device immediacy is OPEN.
		this.poll = setInterval(() => {
			if (!this.bridgeEvents) this.invalidateBridge();
		}, TEAM_BRIDGE_NOTIFY_POLL_MS);
		this.poll.unref?.();
	}

	observe(frame: DesktopFeedFrame): void {
		if (this.stopped) return;
		if (frame.type === "open") {
			this.generation++;
			this.cursor = undefined;
		}
		this.projection.observe(frame);
		if (
			frame.type === "open" ||
			frame.type === "gap" ||
			frame.type === "config"
		)
			this.invalidate();
		else if (
			frame.type === "team_bridge_crossing" ||
			frame.type === "crossing_request_changed" ||
			frame.type === "crossing_approval_changed"
		)
			this.invalidateBridge();
	}

	/** Only successful writes invalidate. Merely displaying or delivering an
	 * ask/completion/message never consumes another client's read receipt. */
	observeResponse(input: unknown, response: DesktopResponse): void {
		if (this.stopped) return;
		if (
			response.status < 200 ||
			response.status >= 300 ||
			!input ||
			typeof input !== "object"
		)
			return;
		const op = (input as { op?: unknown }).op;
		if (typeof op !== "string") return;
		// Positive allowlist only: directory/history/list traffic must NEVER
		// trigger another settings/status/unread reconciliation.
		const writes = new Set([
			"aida.control",
			"settings.edit",
			"settings.reset",
			"notifications.read",
			"notifications.dismiss",
			"notifications.seen",
			"attention.seen",
			"approvals.approve",
			"approvals.deny",
			"team_bridge.read",
			// A thread read rolls into the conversation unread (TR1): same reconcile.
			"team_bridge.thread_read",
			"team_bridge.conversations.notify",
			"team_bridge.conversations.join",
			"team_bridge.conversations.leave",
			"team_bridge.conversations.delete",
			"team_bridge.conversations.lifecycle",
			// A rename changes the name attention rows and the rail show.
			"team_bridge.conversations.rename",
			"team_bridge.conversations.update",
			"team_bridge.conversations.consent",
			"team_bridge.messages.send",
			"team_bridge.crossing.requests.create",
			"team_bridge.crossing.requests.accept",
			"team_bridge.crossing.requests.decline",
			"team_bridge.crossing.requests.withdraw",
			"team_bridge.crossing.requests.resend",
			"team_bridge.crossing.channels.update",
			"team_bridge.crossing.channels.policy",
			"team_bridge.crossing.channels.members.add",
			"team_bridge.crossing.channels.members.remove",
			"team_bridge.crossing.channels.disconnect",
			"team_bridge.crossing.outbound_approvals.approve",
			"team_bridge.crossing.outbound_approvals.reject",
			"team_bridge.crossing.inbound_approvals.release",
			"team_bridge.crossing.inbound_approvals.discard",
		]);
		const authWrites = new Set([
			"auth.start",
			"auth.input",
			"auth.cancel",
			"auth.key",
			"auth.logout",
			// Bedrock's AWS panel stores credentials through its own two ops.
			"auth.bedrock.connect",
			"auth.bedrock.ssoLogin",
			"accounts.remove",
			"agent_messages.enable",
			"agent_messages.settings.put",
			"agent_messages.onboarding.dismiss",
			"agent_messages.allowlist.put",
		]);
		const control = (input as { control?: { operation?: unknown } }).control;
		let returnedPrincipal: string | null | undefined;
		if (op === "radient.request" && control?.operation === "account") {
			// radientProxyEnvelope receives desktop result.data, then unwraps the
			// upstream result; UserInfoResult.account.id is the principal (not agents).
			const data = this.body(response)?.data as
				| { result?: unknown; account?: unknown }
				| undefined;
			const payload =
				data && typeof data === "object" ? (data.result ?? data) : undefined;
			const account = (payload as { account?: { id?: unknown } } | undefined)
				?.account;
			if (typeof account?.id === "string") returnedPrincipal = account.id;
		} else if (op === "agent_messages.status" || op === "team_bridge.status") {
			const status = this.body(response);
			if (status?.state === "signed_out" && status.account_id === null)
				returnedPrincipal = null;
			else if (
				status?.state === "ready" &&
				typeof status.account_id === "string"
			)
				returnedPrincipal = status.account_id;
		}
		if (
			authWrites.has(op) ||
			(returnedPrincipal !== undefined && returnedPrincipal !== this.account)
		) {
			// Fence the old principal BEFORE any asynchronous refetch may finish.
			this.generation++;
			this.account = null;
			this.cursor = undefined;
			this.projection.setBridgeUnread(0, this.projection.currentGeneration);
			// Told rather than asked: whoever holds bytes derived from an identity
			// drops them here, before the next read can race the sign-out.
			this.ports.principalChanged?.();
			this.invalidate();
		} else if (writes.has(op)) {
			if (op.startsWith("team_bridge.")) this.invalidateBridge();
			else this.invalidate();
		}
		/*
		 * THE STATE, AFTER THE TRANSITION — and the order is load-bearing. At launch
		 * this service reports `null -> <account>` for the first status of every run,
		 * which is a transition by the test above. Announcing the principal BEFORE it
		 * would let a subscriber bind the bytes and then immediately fence them away:
		 * the cache would be deleted at every start, which is precisely the failure this
		 * port exists to fix. Fired on every status that names a principal, not only on
		 * a change — that repetition is what makes a subscriber's check a state check.
		 */
		if (returnedPrincipal !== undefined) {
			this.ports.principalResolved?.(returnedPrincipal);
		}
	}

	private invalidateBridge(): void {
		if (this.stopped) return;
		this.bridgeDirty = true;
		if (!this.running) void this.reconcile();
	}

	invalidate(): void {
		if (this.stopped) return;
		this.dirty = true;
		if (!this.running) void this.reconcile();
	}

	private body(response: DesktopResponse): Record<string, unknown> | undefined {
		if (
			response.status !== 200 ||
			!response.body ||
			typeof response.body !== "object"
		)
			return;
		const result = (response.body as { result?: unknown }).result;
		return result && typeof result === "object"
			? (result as Record<string, unknown>)
			: undefined;
	}

	private async reconcile(): Promise<void> {
		this.running = true;
		try {
			while ((this.dirty || this.bridgeDirty) && !this.stopped) {
				const full = this.dirty;
				this.dirty = this.bridgeDirty = false;
				const generation = this.generation;
				const projectionGeneration = this.projection.currentGeneration;
				const current = () => !this.stopped && generation === this.generation;
				try {
					if (full) {
						const capabilities = this.body(
							await this.ports.request({ op: "capabilities" }),
						);
						if (!current()) continue;
						const features = capabilities?.features as
							| Record<string, unknown>
							| undefined;
						this.bridgeEvents =
							this.ports.supportsUnreadEvents === true &&
							Number(features?.team_bridge_unread_events ?? 0) >= 1;
						const settings = this.body(
							await this.ports.request({ op: "settings.list" }),
						);
						if (!current()) continue;
						if (Array.isArray(settings?.settings)) {
							const preference = settings.settings.find(
								(entry) => entry?.key === "display.notifications",
							);
							this.projection.setEnabled(
								preference?.value !== false,
								projectionGeneration,
							);
						}
						// Match rail visibility: capability plus enabled Aida status. This
						// is an identity read, not a session-history/count scan.
						if (Number(features?.aida ?? 0) >= 1) {
							const aida = this.body(
								await this.ports.request({ op: "aida.status" }),
							);
							if (!current()) continue;
							this.projection.setAidaSession(
								aida?.enabled === true && typeof aida.session_id === "string"
									? aida.session_id
									: null,
								projectionGeneration,
							);
						} else {
							this.projection.setAidaSession(null, projectionGeneration);
						}
						if (Number(features?.notifications ?? 0) >= 1) {
							const version = this.projection.currentInboxVersion;
							const inbox = this.body(
								await this.ports.request({ op: "notifications.count" }),
							);
							if (!current()) continue;
							if (inbox)
								this.projection.setInboxSnapshot(
									inbox as unknown as Parameters<
										AppAttentionProjection["setInboxSnapshot"]
									>[0],
									version,
									projectionGeneration,
								);
						}
						if (Number(features?.approvals ?? 0) >= 1) {
							const version = this.projection.currentMeshVersion;
							const approvals = this.body(
								await this.ports.request({ op: "approvals.list" }),
							);
							if (!current()) continue;
							if (Array.isArray(approvals?.approvals))
								this.projection.setMeshSnapshot(
									approvals.approvals.some(
										(row) =>
											row?.state === "requested" && !isGuardConsentRow(row),
									),
									version,
									projectionGeneration,
								);
						}
					}
					const status = this.body(
						await this.ports.request({ op: "team_bridge.status" }),
					);
					if (!current()) continue;
					// agentMessagesStatusSchema owns the flat account_id + state contract.
					// Do not interpret a missing/error envelope as a verified sign-out.
					if (!status) continue;
					// An outage/update requirement is not a principal transition. Keep
					// the last authorized same-account total until verified authority
					// returns; only ready/account or signed_out/null can replace it.
					let account: string | null;
					if (status.state === "ready" && typeof status.account_id === "string")
						account = status.account_id;
					else if (status.state === "signed_out" && status.account_id === null)
						account = null;
					else continue;
					if (account !== this.account) {
						this.account = account;
						this.cursor = undefined;
						this.projection.setBridgeUnread(0, projectionGeneration);
					}
					/*
					 * ANNOUNCED ON EVERY VERIFIED ANSWER, changed or not — and OUTSIDE the block
					 * above, which is the hole review round 2 found (R2-1). At launch `this.account`
					 * is already null, so a poll that reads `signed_out` failed the `!==` test,
					 * announced nothing, and `bind(null)` never ran; `fence()` could not stand in,
					 * because it is a no-op until a principal is confirmed, which is exactly the
					 * launch state. A signed-out launch sends no renderer status at all, so this poll
					 * is the only witness to a departure this process never saw — and it skipped.
					 * Announcing a repeat costs one early return in `bind`.
					 */
					this.ports.principalResolved?.(account);
					if (!account) continue;
					const unread = this.body(
						await this.ports.request({
							op: "team_bridge.unread",
							scope: "account",
						}),
					);
					if (!current()) continue;
					const statusNested = status.status as
						| Record<string, unknown>
						| null
						| undefined;
					const crossingEnabled =
						status.crossing_enabled === true ||
						statusNested?.crossing_enabled === true;
					// Go `omitempty` omits `pending_crossing_*` on `unread` when counts
					// are 0. Treat a valid numeric `unread` aggregate from an enabled
					// server as authoritative (0 when omitted) and only fall back to
					// `/crossing/summary` when `unread` is unavailable (e.g. a signed-in
					// account with no Team org yet).
					const unreadAuthoritative = typeof unread?.total === "number";
					let crossingSummary: Record<string, unknown> | undefined;
					if (crossingEnabled && !unreadAuthoritative) {
						crossingSummary = this.body(
							await this.ports.request({
								op: "team_bridge.crossing.summary",
								expected_account_id: account,
							}),
						);
						if (!current()) continue;
					}
					// The authorized aggregate has no account parameter. Verify principal
					// again before accepting a response that raced sign-out/account switch.
					const after = this.body(
						await this.ports.request({ op: "team_bridge.status" }),
					);
					if (!current()) continue;
					if (
						!after ||
						!["ready", "signed_out", "unavailable", "update_required"].includes(
							String(after.state),
						) ||
						!(after.account_id === null || typeof after.account_id === "string")
					)
						continue;
					if (after.state !== "ready" && after.state !== "signed_out") continue;
					if (after.account_id !== account) {
						this.account = null;
						this.cursor = undefined;
						this.projection.setBridgeUnread(0, projectionGeneration);
						this.dirty = true;
						continue;
					}
					if (this.dirty || this.bridgeDirty) continue;
					if (
						typeof unread?.total === "number" ||
						crossingSummary !== undefined
					)
						this.projection.setBridgeUnread(
							bridgeAttentionTotal(unread, crossingSummary),
							projectionGeneration,
						);
					if (typeof unread?.cursor === "string" && /^\d+$/.test(unread.cursor))
						this.cursor = unread.cursor;
				} catch {
					// Unknown is not an authoritative empty. Reconnect/config/write/feed
					// invalidation retries; no rapid fallback count polling on failure.
				}
			}
		} finally {
			this.running = false;
			if ((this.dirty || this.bridgeDirty) && !this.stopped)
				void this.reconcile();
			else this.startWatch();
		}
	}

	private startWatch(): void {
		if (
			this.watching ||
			this.retry ||
			this.stopped ||
			!this.account ||
			!this.cursor ||
			!this.bridgeEvents
		)
			return;
		const generation = this.generation;
		let delay = 1_000;
		this.watching = true;
		void this.ports
			.request({
				op: "team_bridge.unread.events",
				after: this.cursor,
				wait: 20,
			})
			.then((response) => {
				if (generation !== this.generation || this.stopped) return;
				if (response.status === 204) return;
				const event = this.body(response);
				if (
					!event ||
					typeof event.cursor !== "string" ||
					!/^\d+$/.test(event.cursor)
				)
					throw new Error("Unread invalidation unavailable");
				// Opaque decimal int64, never Number/order. A current resync may lower it.
				this.cursor = event.cursor;
				this.invalidateBridge();
			})
			.catch(() => {
				delay = 5_000;
			})
			.finally(() => {
				this.watching = false;
				if (this.stopped) return;
				// A fast 204 must not spin. The same minimum applies to immediate events.
				if (!this.retry) {
					this.retry = setTimeout(() => {
						this.retry = undefined;
						this.startWatch();
					}, delay);
					this.retry.unref?.();
				}
			});
	}
}
