import type { ApprovalStore } from "../approvals";
import { BrowserHostError } from "../errors";
import {
	MAX_AGENT_TABS,
	type TabRecord,
	recordDisplayTitle,
	recordDisplayUrl,
	redactToken,
	surfaceToken,
} from "../registry";
import { safeHttpUrl } from "../vendor/driver/origin-policy";
import {
	type BrowserActionContext,
	requesterOf,
	sessionIdOf,
	stringParam,
} from "./context";
import { navigateView, pageOf } from "./gate";

/**
 * The tab-level actions: `open`, `goto`, `close`, `tabs`, `status`, `retitle`.
 * Design: docs/design/ui-browser-tab.md 4 (the matrix), 6.2-6.5, 7.3, 10.1.
 *
 * The two rules that shape this file:
 *
 * - An agent `open` NEVER changes which tab the user is looking at (§11.4). The
 *   new tab is appended and marked; the user's current tab stays active. This is
 *   the extension's `chrome.tabs.create({active: false})` equivalent and it is a
 *   focus-safety property, not a preference.
 * - An unhanded tab cannot be driven, and a handle with a wrong nonce is refused
 *   identically to a missing tab (§6.3): the nonce is the capability, so a
 *   refusal must not confirm that the tab exists.
 */

/** What `open` returns, and what `goto` echoes: the handle plus the page that is
 * actually showing. */
function openResult(
	record: TabRecord,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	const token = surfaceToken(record);
	const page = pageOf(record.view);
	return {
		tab: token ?? "",
		url: page.url,
		title: page.title,
		owner: record.owner,
		restored: record.restored,
		...extra,
	};
}

/**
 * `open`: a NEW tab, or the resume of one whose handle the caller already holds.
 *
 * Two explicit modes, decided by the caller's `tab` param, exactly as the
 * extension does it:
 * - no `tab` → a brand-new tab and surface. Never reuses an existing one: the old
 *   "reuse whatever surface exists" behaviour meant a second session's `open`
 *   silently stole the first session's tab mid-task.
 * - `tab` → resume that tab (design 4: "a pinned `ui:` handle resumes its tab").
 *   This is also how a hand-over is taken: the user hands a tab to a session, the
 *   session's `tabs` listing then shows it with a full handle, and the session
 *   calls `open` with that handle.
 *
 * A `url` is OPTIONAL in both modes. Absent means "do not navigate": the tab is
 * resumed where it stands, which is what taking a handed-over tab means. It is
 * deliberately NOT implemented as "navigate to about:blank" — that is not an
 * http(s) URL, so the scheme rule refuses it, and blanking a document the user is
 * looking at would be a surprising side effect of a read-only intent.
 */
export async function open(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
	requestId: string,
): Promise<Record<string, unknown>> {
	const requester = requesterOf(params, requestId);
	const handle = stringParam(params, "tab");
	const rawUrl = stringParam(params, "url");
	// NO URL IS A REAL REQUEST, not a missing argument: it is how a handed-over tab
	// is taken (design 6.3) and how a session resumes a tab it already holds without
	// moving it. The tab's own `about:blank` pre-navigation document is supplied by
	// the driver when it needs one, so what is decided here is whether to NAVIGATE —
	// and that must not be answered by pointing the tab at `about:blank`, which is
	// not an http(s) URL and would be refused by the scheme rule.
	const url = rawUrl ? safeHttpUrl(rawUrl) : null;
	// Admission is decided ONCE, here, before the page is touched. A grant consumed
	// at entry is spent; the gate below must not consult the grant map again or a
	// TTL lapse mid-command could turn a granted navigation into a refusal.
	//
	// The approval pickup runs FIRST because it admits a different URL (the page
	// the operator is on now, not the one requested): computing admission on the
	// requested URL here and then again on the current one would spend a `once`
	// grant twice, or spend it on the wrong document.
	if (!handle && url) {
		const adopted = await adoptApprovalPickup(ctx, params, requester, url);
		if (adopted) return adopted;
	}
	const admission = url ? admitFlaggingWaitingTab(ctx, url, requester) : null;
	const approved =
		admission?.approved ??
		((candidate: URL) => ctx.approvals.originAllowed(candidate));

	if (handle) {
		const record = ctx.registry.requireSurface(handle);
		record.allocationId =
			stringParam(params, "allocation_id") || record.allocationId;
		if (!url) {
			const current = safeHttpUrl(record.view.webContents.getURL());
			if (!current)
				throw new BrowserHostError(
					"origin_not_allowed",
					"the handed-over tab has no approved HTTP document",
				);
			const token = surfaceToken(record) ?? "";
			// `documentEpoch`, NOT `epoch`: the receipt this consults was minted with
			// `record.documentEpoch` (below, and in `host.ts`), while `epoch` is also
			// bumped by in-page navigations. Passing `epoch` therefore made the two
			// disagree after any same-document history change, the receipt missed, and
			// a re-adopt fell into `admit()` and threw `origin_not_allowed` for a
			// document the session could still read (review round 1, R1).
			if (
				!ctx.approvals.documentAllowed(
					token,
					current,
					requester,
					record.documentEpoch,
				)
			) {
				const permission = ctx.approvals.admit(current, requester);
				ctx.approvals.rememberDocument(
					token,
					current,
					requester,
					record.documentEpoch,
					permission.approved,
				);
			}
		}
		// Only attach CDP when navigating (`url` is set); a url-less resume is a
		// read (and may run while the user has taken over the tab), and any later
		// CDP-requiring action attaches lazily.
		if (url) await ctx.cdp.attach(record.view.webContents);
		const page = url
			? await navigateView(
					ctx,
					record.view,
					url,
					requester,
					approved,
					undefined,
					() => ctx.presence?.markActuation(record, params),
				)
			: pageOf(record.view);
		if (url)
			ctx.approvals.rememberDocument(
				surfaceToken(record) ?? "",
				new URL(page.url),
				requester,
				record.documentEpoch,
				approved,
			);
		ctx.registry.touch(record);
		ctx.onChanged();
		return openResult(record, {
			...page,
			...(admission
				? { via: admission.viaOnceGrant ? "once_grant" : "stored_grant" }
				: { resumed: true }),
		});
	}

	const record = ctx.registry.create({
		owner: "agent",
		sessionId: sessionIdOf(requester) || requester,
		allocationId: stringParam(params, "allocation_id"),
	});
	// Publish the capability before the first await so failure/recovery sees the
	// actual allocation, never an empty reservation hiding a live view.
	ctx.ownership.recordAllocation(
		params,
		surfaceToken(record) ?? "",
		"allocated",
	);
	try {
		const releaseLease = await ctx.liveness?.acquire(record.view.webContents);
		try {
			await ctx.cdp.attach(record.view.webContents);
			const page = url
				? await navigateView(ctx, record.view, url, requester, approved)
				: pageOf(record.view);
			if (url)
				ctx.approvals.rememberDocument(
					surfaceToken(record) ?? "",
					new URL(page.url),
					requester,
					record.documentEpoch,
					approved,
				);
			ctx.registry.touch(record);
			ctx.onChanged();
			return openResult(record, {
				...page,
				limit: MAX_AGENT_TABS,
			});
		} finally {
			releaseLease?.();
		}
	} catch (error) {
		// A tab that could not be navigated must not be left behind: the agent has
		// no handle for it (the `open` failed), so nothing could ever close it.
		ctx.registry.destroy(record.tabId);
		ctx.ownership.recordAllocation(params, "", "closed");
		throw error;
	}
}

/**
 * The approval pickup: a no-`tab` `open url=` by the session whose request the
 * operator just allowed takes over the USER tab the Allow opened
 * (`BrowserHost.openApprovedRequest`), where it stands, instead of opening a
 * second tab. This is the half of "approve, sign in, get back to the agent in one
 * go" that lets the agent continue on the page the operator just signed in on.
 *
 * Rules, each a constraint rather than a preference:
 * - Only the requester the marker names, and only for the approved origin.
 * - Only while the tab's CURRENT document is on that origin. An operator still on
 *   the identity provider, or who browsed away, keeps their tab; `open` then
 *   behaves as it always has (a new agent tab, signed in through the shared
 *   cookie jar). The agent never navigates the operator's tab away.
 * - Admission runs on the CURRENT URL, so a `once` grant is spent exactly once,
 *   here, and a durable grant is read as usual. No navigation follows: the
 *   operator's page (a filled form, a post-login redirect) is what the agent gets.
 * - The cap is checked before admission, so a full host does not spend a `once`
 *   grant and then refuse.
 * - The hand-over is the registry's ordinary one (`handOver`: owner -> agent, a
 *   fresh nonce, `handedFrom: "user"`), so the tab carries the existing
 *   hand-over chip and revoke control.
 *
 * Returns null when there is nothing to pick up, and the caller falls through.
 */
async function adoptApprovalPickup(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
	requester: string,
	url: URL,
): Promise<Record<string, unknown> | null> {
	const record = ctx.registry.approvalPickupTab(
		requester,
		url.origin,
		Date.now(),
	);
	if (!record) return null;
	let current: URL;
	try {
		current = safeHttpUrl(record.view.webContents.getURL());
	} catch {
		return null;
	}
	if (current.origin !== url.origin) return null;
	ctx.registry.assertAgentCapacity();
	let permission: ReturnType<ApprovalStore["admit"]>;
	try {
		permission = ctx.approvals.admit(current, requester);
	} catch (error) {
		// A refusal here (the `once` grant lapsed while the 15-minute marker is still
		// live, it was spent elsewhere, or it was revoked) must NOT surface: its
		// `data.url` would be the operator's CURRENT URL, which can be a post-login
		// callback carrying a code in its query. Falling through lets `open` refuse
		// with the URL the agent itself asked for (review round 1, R1).
		if (
			error instanceof BrowserHostError &&
			error.code === "origin_not_allowed"
		)
			return null;
		throw error;
	}
	// The same preparation the app's own hand-over runs BEFORE a capability
	// transfer (`BrowserHost.handOver`): the operator's find bar and zoom on the
	// sign-in page do not travel to the agent (review round 1, R2).
	ctx.prepareAgent?.(record);
	ctx.registry.handOver(record.tabId, requester);
	// Ensure background liveness eligibility tracks the handover even in hosts
	// built without `registry.ownerChanged` wiring (idempotent when wired).
	ctx.liveness?.setEligible(record.view.webContents, true);
	// `handOver` clears the marker and the allocation; the allocation is set after
	// it so the ownership journal's `owner_*` methods find this tab.
	record.allocationId = stringParam(params, "allocation_id");
	const token = surfaceToken(record) ?? "";
	// Published before the first await, as the new-tab arm does, so a failure
	// below leaves the journal naming the live tab rather than an empty reservation.
	ctx.ownership.recordAllocation(params, token, "allocated");
	const releaseLease = await ctx.liveness?.acquire(record.view.webContents);
	try {
		await ctx.cdp.attach(record.view.webContents);
	} finally {
		releaseLease?.();
	}
	ctx.approvals.rememberDocument(
		token,
		current,
		requester,
		record.documentEpoch,
		permission.approved,
	);
	ctx.registry.touch(record);
	ctx.onChanged();
	return openResult(record, {
		...pageOf(record.view),
		via: permission.viaOnceGrant ? "once_grant" : "stored_grant",
		limit: MAX_AGENT_TABS,
		adopted: "approval",
		requested_url: url.href,
	});
}

/**
 * `open`'s single admission, with one addition to its refusal: `opened_tab: true`
 * when the Allow already opened a page for this requester and origin and that
 * tab is still waiting (typically the `once` grant lapsed before the agent came
 * back). The session then tells the operator that approving again brings that
 * same page back, so they need not sign in again. Additive; the refusal's `url`
 * stays the one the agent asked for.
 */
function admitFlaggingWaitingTab(
	ctx: BrowserActionContext,
	url: URL,
	requester: string,
): ReturnType<ApprovalStore["admit"]> {
	try {
		return ctx.approvals.admit(url, requester);
	} catch (error) {
		if (
			error instanceof BrowserHostError &&
			error.code === "origin_not_allowed" &&
			ctx.registry.approvalPickupTab(requester, url.origin, Date.now())
		)
			throw new BrowserHostError(error.code, error.message, {
				...error.data,
				opened_tab: true,
			});
		throw error;
	}
}

/**
 * `goto`: navigate a tab the caller already holds.
 *
 * Gated on the way in, and the gate reports the failure with the origin it
 * refused. An unapproved origin is refused BEFORE the navigation — the design's
 * early `origin_not_allowed`, so the agent can run `request_access` → notify →
 * `await_access` rather than blocking on a prompt nobody is watching.
 */
export async function goto(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
	requestId: string,
): Promise<Record<string, unknown>> {
	const requester = requesterOf(params, requestId);
	const record = ctx.registry.requireSurface(params.tab);
	const url = safeHttpUrl(stringParam(params, "url"));
	const admission = ctx.approvals.admit(url, requester);
	const approved = admission.approved;
	await ctx.cdp.attach(record.view.webContents);
	const page = await navigateView(
		ctx,
		record.view,
		url,
		requester,
		approved,
		undefined,
		() => ctx.presence?.markActuation(record, params),
	);
	ctx.approvals.rememberDocument(
		surfaceToken(record) ?? "",
		new URL(page.url),
		requester,
		record.documentEpoch,
		approved,
	);
	ctx.registry.touch(record);
	ctx.onChanged();
	return {
		...page,
		tab: surfaceToken(record) ?? "",
		via: admission.viaOnceGrant ? "once_grant" : "stored_grant",
	};
}

/**
 * `close`: destroy a tab.
 *
 * With a handle, exactly that tab. Without one, the sole tab if there is exactly
 * one; with several, `tab_ambiguous` naming them by REDACTED handle — guessing
 * which tab another session still needs is precisely the hijack the per-tab model
 * removes, and naming full handles here would let any session close any tab.
 */
export async function close(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const handle = stringParam(params, "tab");
	if (handle) {
		const record = ctx.registry.requireSurface(handle);
		// Same rule as the handle-less branch below, and the reason it is checked
		// here too: `requireSurface` deliberately does NOT refuse a tab with a live
		// passkey request, because the agent keeps working in it.
		ctx.registry.assertNoConflictingAuthRequest(
			record.view.webContents.id,
			"close",
		);
		const closed = surfaceToken(record) ?? handle;
		ctx.approvals.forgetDocument(closed);
		ctx.registry.destroy(record.tabId);
		ctx.onChanged();
		return { closed };
	}
	const tabs = ctx.registry.list();
	if (tabs.length === 0) {
		throw new BrowserHostError("tab_closed", "no browser tab is open");
	}
	if (tabs.length > 1) {
		const redacted = tabs
			.map((record) => {
				const token = surfaceToken(record);
				return token ? redactToken(token) : `ui:${record.tabId}:no-handle`;
			})
			.join(", ");
		throw new BrowserHostError(
			"tab_ambiguous",
			`several tabs are open (${redacted}) — pass the handle of the one to close`,
			{ tabs: tabs.length },
		);
	}
	const [record] = tabs;
	if (!record)
		throw new BrowserHostError("tab_closed", "no browser tab is open");
	// A live passkey request does NOT lock the tab: closing it is the one action
	// that would destroy the request the person is answering, so that — and only
	// that — is refused (review Q3, retyped per the operator requirement of
	// 2026-11-23).
	ctx.registry.assertNoConflictingAuthRequest(
		record.view.webContents.id,
		"close",
	);
	const closed = surfaceToken(record) ?? "";
	ctx.registry.destroy(record.tabId);
	ctx.onChanged();
	return { closed };
}

/**
 * `tabs`: the registry, as the agent may see it.
 *
 * Every tab is listed — the user's too — because awareness is the point: a
 * session hitting the agent-tab cap needs to see what is open. Handles are
 * REDACTED per the existing rule, with one exception: a tab this calling session
 * already holds (its own, or one handed to it) is shown in FULL, because that is
 * the handle `open` takes and hiding it would make the hand-over unusable. The
 * full handle is never sent for anyone else's tab, which is what keeps the
 * listing awareness-only.
 */
export async function tabs(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
	requestId: string,
): Promise<Record<string, unknown>> {
	const requester = requesterOf(params, requestId);
	const sessionId = sessionIdOf(requester);
	const entries = ctx.registry.list().map((record) => {
		const token = surfaceToken(record);
		const mine = !!token && ctx.registry.mayDrive(record, sessionId);
		return {
			tab: mine ? (token as string) : token ? redactToken(token) : "",
			url: recordDisplayUrl(record),
			title: recordDisplayTitle(record),
			lastUsedAt: record.lastUsedAt,
			createdAt: record.createdAt,
			// Additive fields the tool ignores today; they are what PR 2's copy
			// change reads to say "(handed to you)" instead of guessing from a
			// prefix. Sending them now costs nothing and saves a second wire change.
			owner: record.owner,
			active: ctx.registry.activeTab?.tabId === record.tabId,
			handed_to_you: record.handedTo !== null && record.handedTo === sessionId,
			restored: record.restored,
		};
	});
	return {
		tabs: entries,
		limit: MAX_AGENT_TABS,
		agent_tabs: ctx.registry.agentTabCount(),
		total: entries.length,
	};
}

/**
 * `status`: the host's own state, for `lop browser status` and for QA.
 *
 * `profile_dir` is the resolved `ses.getStoragePath()`, published so "where are
 * my logins kept" is one command rather than a document (design 5.3), and
 * `domain_scope` exists so "why is there no broad-domain option" has an answer
 * instead of being an unexplained absence (see `vendor/driver/origin-policy.ts`).
 */
export async function status(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
	requestId: string,
): Promise<Record<string, unknown>> {
	const requester = requesterOf(params, requestId);
	const sessionId = sessionIdOf(requester);
	const facts = ctx.facts();
	return {
		proto: facts.proto,
		host: "ui",
		app_version: facts.appVersion,
		profile_dir: facts.profileDir,
		profile_persistent: facts.profilePersistent,
		tabs: ctx.registry.count(),
		agent_tabs: ctx.registry.agentTabCount(),
		agent_limit: MAX_AGENT_TABS,
		user_agent: facts.userAgent,
		domain_scope: facts.domainScope,
		approvals: ctx.approvals.describe(),
		ownership: ctx.ownership.describe(),
		surfaces: ctx.registry.snapshot().map((entry) => ({
			tab: entry.handle,
			url: entry.url,
			title: entry.title,
			owner: entry.owner,
			active: entry.active,
			restored: entry.restored,
			handed_to_you: entry.handedTo === sessionId,
		})),
	};
}

/**
 * `retitle`: served as a no-op, never called.
 *
 * The UI host has no tab GROUPS, so there is nothing to retitle: the tab's label
 * is the page title, which is strictly more informative than a session title
 * (design 4). Answered rather than refused so a session that sends it anyway does
 * not read an error for a method the wire advertises.
 */
export function retitle(): Record<string, unknown> {
	return {
		state: "noop",
		reason: "the browser tab is labelled with the page title",
	};
}
