/**
 * Renderer hooks for the typed desktop control plane.
 *
 * Every privileged control goes through `desktopRequest` (main-process IPC in
 * Electron, the server-side `/__desktop` proxy in browser development). The
 * renderer never holds the bearer, a URL, or an HTTP method — it picks an
 * operation from the closed vocabulary in `desktop-contract.ts`.
 *
 * Capability negotiation is fail-closed by design: a missing feature version
 * means the backend predates the control, and the UI must show an update
 * action rather than an unauthenticated legacy fallback.
 */

import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { replaceEqualDeep, useQuery } from "@tanstack/react-query";
import { DESKTOP_REFUSAL_CODE } from "../../../../../shared/desktop-contract";
import { retryDesktopQuery } from "./backend-error";
import {
	DesktopControlError,
	desktopResult,
	isDeadlineExceeded,
	isServerUnreachable,
	isServerUpdateStalledError,
	isServerUpdatingError,
} from "./desktop-api";
import type {
	BackendSettings,
	DesktopCapabilities,
	DesktopProvider,
} from "./desktop-api";
import {
	type StreamCapabilityFlags,
	recordStreamCapabilityFlags,
} from "./desktop-stream-capabilities";

export const desktopKeys = {
	settings: ["desktop", "settings"] as const,
	capabilities: ["desktop", "capabilities"] as const,
	providers: ["desktop", "auth", "providers"] as const,
	commands: ["desktop", "commands"] as const,
	/**
	 * The command registry AS THE BACKEND DESCRIBED IT IN ONE LANGUAGE.
	 *
	 * `commands.list` does not hand the renderer copy it can translate: each row's
	 * `description` is rendered SERVER-side in the language the backend resolved
	 * when the request arrived (core `desktop_commands.py` -> `describe(spec,
	 * locale)`), so the locale is part of the DOCUMENT's identity rather than a
	 * parameter of the reader.
	 *
	 * WHY THAT MATTERS (i18n programme, C5): one shared key handed the FR reader
	 * the EN rows cached before the switch - 46 backend-resolved descriptions left
	 * English in a French popup for up to the `staleTime` window, while every other
	 * word around them had switched. Scoping the key to the resolved locale makes a
	 * language switch a DIFFERENT query: React Query has no entry for the new
	 * locale, so it fetches and shows its pending state rather than painting the
	 * previous language's rows under the new one. An invalidation alone cannot do
	 * that - it marks the same document stale and re-renders the old data while the
	 * refetch is in flight, which is the very frame this closes.
	 *
	 * SCOPED UNDER `commands` ON PURPOSE: the catalogue's root stays a PREFIX, so a
	 * caller that wants to forget every language's entry (or the whole registry at
	 * close) still invalidates one key, and the plane-open refresh below keeps its
	 * meaning.
	 */
	commandsFor: (locale: string) => ["desktop", "commands", locale] as const,
	accounts: ["desktop", "auth", "accounts"] as const,
	/**
	 * The model catalogues, keyed by the `live` flag the read carried.
	 *
	 * A PREFIX rather than a leaf, because two readers ask for two different
	 * listings: the picker asks `live: false` (the shipped registry, painted on
	 * the keystroke) and then `live: true` (the providers' own listing), while the
	 * settings combobox asks only the first. Invalidating the prefix therefore
	 * drops BOTH documents, which is what every caller below actually needs.
	 *
	 * It is here, rather than spelled at each reader, because THREE sites now have
	 * to agree on it: `destination-pickers.tsx`'s picker, the settings combobox
	 * (which shares the picker's `live: false` entry rather than fetching the same
	 * catalogue twice), and the two credential-change points that have to forget
	 * it - `provider-detail.tsx` when a sign-in succeeds and `LogoutPicker` when an
	 * account is removed. The failure a second spelling produces is silent: an
	 * invalidation against a key nobody reads leaves the stale rows painted and
	 * reports success.
	 */
	catalogue: ["desktop", "models"] as const,
	/**
	 * One session's stored credential NAMES, as the picker's list reads them.
	 *
	 * A factory rather than a constant because the key carries the session, and it
	 * is here rather than at its readers because TWO of them exist now: the picker
	 * that lists the names (`destination-pickers.tsx`) and the composer's store seam,
	 * which has to invalidate this key after a store. QA round 1's Q-5 is what a
	 * second copy of the string costs — the picker mounted over a list it had cached
	 * five minutes earlier and rendered "No credentials stored yet." while the same
	 * route answered with the name that had just been stored, so the row the user
	 * came for was not on screen to click.
	 */
	credentials: (sessionId: string) =>
		["desktop", "credentials", sessionId] as const,
};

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

/**
 * Canonical TanStack Query options for reading the daemon settings registry.
 *
 * Callers that only need one key should attach a `select` callback rather than
 * inventing a separate `queryKey`, so every reader shares one cache entry, one
 * in-flight request, and one invalidation target (`desktopKeys.settings`).
 */
export function backendSettingsQueryOptions() {
	return {
		queryKey: desktopKeys.settings,
		queryFn: async () => {
			const startedAtEpoch = nextSettingsEpoch();
			const data = await desktopResult<BackendSettings>({
				op: "settings.list",
			});
			stampSettingsSnapshot(data, startedAtEpoch);
			return data;
		},
		// Preserve TanStack Query's default structural sharing for React renders,
		// while carrying the newer request-start epoch onto a reused reference when
		// a later refetch returns deeply identical payload values.
		structuralSharing: (oldData: unknown, newData: unknown) => {
			const shared = replaceEqualDeep(oldData, newData);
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

/**
 * How often this app re-asks what the backend can do, WHILE THE PLANE IS OPEN.
 *
 * WHY the open state polls at all, when the shut state's interval was the
 * obvious fix. A withdrawal of the plane is not observable from anything else
 * the renderer holds: main's own status stays attached while the backend starts
 * refusing this app's desktop calls (that is the operator's own log - 401 on
 * `/v1/desktop/sessions` under a backend that answered `/health` the whole
 * time), and nothing in the renderer turns a refused read into a capability
 * re-ask. So a query that only polls once the plane is SHUT can never learn that
 * the plane shut: measured in this PR's own frame rig, the withdrawal produced
 * no re-ask at all and the two frames came out byte-identical, which is exactly
 * the "it needs a refresh" half of the report.
 *
 * One local IPC call per interval once negotiated. The interval is
 * asymmetric on purpose - the OPEN cadence is the slow one, because it is a
 * watch for a change nothing announces, while the SHUT cadence
 * (`CAPABILITY_RENEGOTIATE_MS`) is the operator's own wait and ends the moment
 * the gate re-opens.
 */
export const CAPABILITY_WATCH_MS = 30_000;

/**
 * How long this app waits before asking again what the backend can do, while the
 * answer does not open the desktop plane at all.
 *
 * WHY a query that is otherwise fetched once has a poll at all. The operator's
 * report is "all the active chats and teams disappear and it needs a refresh ...
 * after sitting a while they come back on their own". One of the two ways that
 * happens is a capabilities answer that SUCCEEDS while withdrawing the plane - a
 * daemon this app holds no token for answers `desktop_available: false`, which is
 * the state the operator's own log shows beside 26 refused desktop reads. The
 * gate is shut, `error` is null, and nothing re-asked: `staleTime` only decides
 * when a fetch may be reused, `retry: false` covers the failing arm only, and
 * with no interval the gate stayed shut until a window focus or an unrelated
 * invalidation happened to refetch it. That is why the recovery read as "it needs
 * a refresh, and later it comes back by itself".
 *
 * WHY a fixed cadence rather than a doubling backoff. What this waits for is
 * MAIN's re-negotiation - its probe loop, re-discovery, and the adoption of a
 * daemon it can open - and that is already backed off with its own ceiling
 * (`DaemonStateMachine.nextBackoff`). A second backoff stacked in front of it
 * would only add latency to the moment the gate re-opens, which is the thing the
 * operator is waiting for. What is bounded is the RATE: one local IPC call per
 * interval while the plane is shut, and none at all once it opens - the same
 * shape `use-mcp-servers.ts` uses for a read whose failures are a state to show
 * rather than a transient to hammer.
 */
export const CAPABILITY_RENEGOTIATE_MS = 15_000;

/**
 * Whether this answer opens the desktop control plane at all.
 *
 * Deliberately the weakest question in the vocabulary, because it is the one the
 * re-negotiation above can act on: a plane that is unavailable is a state main
 * can still leave (it acquires a token, attaches, or a daemon publishes a record
 * it can read), whereas a plane that is open and merely missing ONE feature is a
 * fact about that backend's version which no amount of re-asking changes.
 */
export function desktopPlaneOpen(
	capabilities: DesktopCapabilities | null | undefined,
): boolean {
	return capabilities?.desktop_available === true;
}

/**
 * Feature negotiation. `desktop_available` is false when this app did not
 * start the backend and therefore cannot supply the bearer — protected
 * controls stay hidden/disabled rather than falling back to an open route.
 */
export function useDesktopCapabilities() {
	const { client, provided } = useOptionalQueryClient();
	return useQuery(
		{
			/*
			 * THE PROVIDER GATE. `useQuery` cannot be called at all without a client
			 * (it throws "No QueryClient set" before any option is read), so a document
			 * with no `QueryClientProvider` - the mini view mounts none - reads this
			 * hook through `useOptionalQueryClient` and must NOT fetch from its private
			 * fallback: with no provider there is no capabilities answer, and every
			 * gate downstream already reads absence as "feature off"
			 * (`desktopFeatureEnabled` and `desktopPlaneOpen` both take `undefined`).
			 * In the app `provided` is always true, so this is a no-op there.
			 */
			enabled: provided,
			queryKey: desktopKeys.capabilities,
			queryFn: async (context) => {
				try {
					const read = () =>
						desktopResult<DesktopCapabilities>({ op: "capabilities" });
					const answer = await read().catch(async (error: unknown) => {
						// On a cold launch this one read owns the banner, chat pane and
						// sidebar together. Confirm a quick reset inside the same pending
						// query, not after publishing failure for the entire 15s interval.
						// Don't retry a full deadline, update fence, or auth verdict.
						if (
							!(error instanceof DesktopControlError) ||
							!isServerUnreachable(error) ||
							isDeadlineExceeded(error) ||
							isServerUpdatingError(error) ||
							isServerUpdateStalledError(error) ||
							error.code === DESKTOP_REFUSAL_CODE.noCredential ||
							error.code === DESKTOP_REFUSAL_CODE.refused ||
							client.getQueryData(desktopKeys.capabilities) !== undefined
						)
							throw error;
						// Match Query's first backoff, but don't pause this background
						// recovery until the window regains focus.
						await new Promise((resolve) => setTimeout(resolve, 1_000));
						if (context.signal.aborted) throw error;
						return read();
					});
					/*
					 * THE ANSWER IS ALSO RECORDED FOR THE CLICK PATH, here, where it
					 * arrives. Every stream subscription's request flags are this answer's
					 * projection (`streamCapabilityFlags`), and the pane derives its own
					 * flags from exactly this value on first render - so the prewarm, which
					 * must phrase the same request from the click's task outside React,
					 * reads them from here rather than from whichever subscription last
					 * ran (`desktop-stream-capabilities.ts` carries the measured defect
					 * that made the difference: an all-`false` prewarm on the first click
					 * of an app session, refused at adoption and dropped unconsumed).
					 *
					 * ONLY ON SUCCESS, deliberately: a failed refetch leaves this stale
					 * exactly as it leaves React Query's `data` stale, which is the same
					 * answer the pane keeps painting from. Nothing is recorded before the
					 * first answer, and the prewarm then asks undeclared - which is what
					 * the pane asks too (`desktopFeatureEnabled(undefined, ...)`).
					 */
					recordStreamCapabilityFlags(streamCapabilityFlags(answer));
					return answer;
				} catch (error) {
					// Collapsing every failure to `null` made the banner assert "this
					// backend is older than the app expects" for four different
					// situations, three of which an "Update backend" button cannot fix
					// (UX, design and QA all hit this). Fail-closed is about what we
					// ENABLE, not about how much we are allowed to know: the surfaces
					// stay gated either way (`desktopFeatureEnabled` still sees no
					// capabilities), and the reason is preserved so the banner can say
					// what actually happened and offer the action that matches.
					throw error instanceof Error ? error : new Error(String(error));
				}
			},
			staleTime: 60_000,
			retry: false,
			/*
			 * A RETURN TO THE WINDOW RETRIES A FAILED GATE READ AT ONCE. A failed
			 * refetch keeps the previous `data` (the rows the UI is still showing), so
			 * the ordinary stale check reads that data as fresh for `staleTime` and a
			 * focus pass would leave the timeout banner up until the next 30 s poll -
			 * the window the operator sees after switching back. `"always"` applies only
			 * to the error arm; a healthy answer still follows the default stale rule.
			 */
			refetchOnWindowFocus: (query) =>
				query.state.status === "error" ? "always" : true,
			/*
			 * The re-negotiation, and both of its cadences. While the plane is SHUT the
			 * interval is `CAPABILITY_RENEGOTIATE_MS`, the operator's own wait, and it ends
			 * the moment an answer opens the plane. While it is OPEN the interval is the
			 * slower `CAPABILITY_WATCH_MS`, because a withdrawal is announced by nothing
			 * else this renderer can see - see that constant for the measurement that made
			 * the single-cadence version wrong. `refetchInterval` fires whether or not the
			 * last answer was an error, which is deliberate: the failing arm is the other
			 * half of the same freeze, and `retry: false` above says only that React Query
			 * will not back off on its own.
			 */
			refetchInterval: (query) =>
				desktopPlaneOpen(query.state.data)
					? CAPABILITY_WATCH_MS
					: CAPABILITY_RENEGOTIATE_MS,
			/*
			 * The one poll in this app that runs while the window is in the background,
			 * and the exception is the whole requirement. "After sitting a while they
			 * come back on their own" is a recovery that needs the operator to come back
			 * and wave the mouse at the window; a gate that heals on attention is the bug
			 * rather than the cure, so this cadence deliberately does NOT pause when
			 * nothing is focused.
			 */
			refetchIntervalInBackground: true,
		},
		client,
	);
}

export type DesktopFeature =
	| "inline_ui"
	| "inline_ui_provider_login"
	| "session_tags"
	/**
	 * The closed human Radient profile/photo relay (`/v1/desktop/account/
	 * profile` and `/avatar`, core features.py `account_profile`). Settings asks
	 * this key before offering edits: an older daemon has no such routes, so the
	 * editor must stay read-only there rather than fail on Save.
	 */
	| "account_profile"
	/**
	 * The OPTIONAL auto-tag half of a desktop fork: the `auto_tag` body key on
	 * `sessions.fork` and the naming call's tag contract behind it.
	 *
	 * ITS OWN KEY rather than a `session_tags` bump, and the direction of skew is
	 * why: `Fork` inherits `extra="forbid"`, so an OLDER daemon answers 422 to a
	 * body carrying `auto_tag` - a refused fork, not a degraded one. A client must
	 * therefore ASK this key before it sends the field; absent, it omits the key
	 * and the fork is byte- and behaviour-identical to the released one. A bump
	 * of `session_tags` could not answer that question without also hiding the
	 * tag catalogue, which a daemon without auto-tagging serves perfectly well.
	 * See `local_operator/server/features.py`.
	 */
	| "session_tags_auto_tag"
	| "side_conversations"
	/**
	 * PUT AN OPEN QUEUED ASK AWAY from a surface (`{ask_id, dismiss: true,
	 * reason?}` on the answers route, harness PR #2833 / SA-D5).
	 *
	 * ITS OWN KEY because the body field is refused, not ignored: the backend's
	 * `Answer` is `extra="forbid"`, so a daemon that predates the field answers 422
	 * to a body carrying `dismiss`. A client that offered the control without asking
	 * this key would draw a button whose only outcome is a refusal — the dead
	 * affordance the ask panel refuses elsewhere.
	 */
	| "ask_dismiss"
	| "session_files"
	/**
	 * Peer-held sessions' files on this device (core design
	 * remote-files-parity §6): fetch-on-miss for transcript bytes, the peer
	 * Files and user-attachments listings, and the per-row content/download
	 * routes. Absent, a remote session's Files view keeps today's sentence.
	 */
	| "remote_files"
	/**
	 * The user-attachment inventory (`GET .../user-attachments` and its
	 * materialise child). Its own key because `session_files` describes the
	 * agent's OUTPUT and promises nothing about inputs. Absent, the canvas lists
	 * attachments from the history rows it has loaded and says so - it never
	 * calls the route (404) and never presents that partial list as complete.
	 */
	| "session_attachments"
	/**
	 * The global Library surface (`/v1/desktop/library*` and the Librarian
	 * routes). Its own key because the destination must disappear entirely on a
	 * backend that predates the catalog: the routes 404, and a nav row that
	 * lands on an error page is the dead end the fail-closed rule forbids.
	 * Absent therefore means no row, no route and no read - not a degraded
	 * Library with an empty grid.
	 */
	| "library"
	/**
	 * The notifications reel (`/v1/desktop/notifications*`, the feed's
	 * `notifications` invalidation frame, the `/notifications` slash destination
	 * and the sidebar row). Its own key for the Library reason: an older core
	 * has no routes, refuses `"notifications"` in a sidebar-layout PUT, and
	 * sends no frame, so absent means no row, no route, no read, no write and the
	 * asks drawer exactly as it was - never an empty inbox.
	 */
	| "notifications"
	/** Frozen, filter-wide notification selection and guarded Undo. */
	| "notification_bulk_selection"
	| "notification_bulk_ask_read"
	/**
	 * The sidebar customisation resource (`GET`/`PUT /v1/desktop/sidebar-layout`,
	 * design contract § 4). Its own key because the column must render TODAY'S
	 * fixed arrangement on a backend that predates the route: the drag handle and
	 * the row menu are absent (fail-closed) rather than present over a route that
	 * would answer 404 to every save. Absent therefore means "not customisable",
	 * not "customisable with an empty layout".
	 */
	| "sidebar_layout"
	/** Route presence only; dynamic organization eligibility is backend-owned. */
	| "team_bridge"
	| "team_bridge_conversations"
	/**
	 * The thread/replies plane: a message's thread pane and the reply-in-thread
	 * affordance that opens it.
	 *
	 * ITS OWN KEY rather than a `team_bridge_conversations` bump, on the rule
	 * this union states in several places: the conversation page must keep
	 * serving every daemon that has it, while the thread surface has to be
	 * ASKED about separately because a daemon can serve conversations without
	 * serving threads.
	 *
	 * AND THE ANSWER IS NOT ENOUGH HERE. The UI holds this surface closed in
	 * the build itself (`team-bridge-thread-gate.ts`): the runtime advertising
	 * the route is not clearance for the cache/retry isolation defects the
	 * thread paths inherited from #1304, because the backend cannot know which
	 * client build is talking to it. The key is asked anyway - the capability
	 * half is the plumbing the feature returns on - but absent, `unknown`,
	 * `below-version` and `unpaired` all leave the surface hidden, and so does
	 * `enabled` until the constant is flipped.
	 */
	| "team_bridge_threads"
	/**
	 * The reaction plane: a message's reaction chips, the toolbar's react button
	 * and the emoji picker behind it.
	 *
	 * ITS OWN KEY because the shipped runtime serves no reaction path at all (the
	 * OpenAPI schema carries none; a reaction GET answers 404), while the
	 * conversation page around it works. The key is SCAFFOLDING for the return:
	 * the build holds reactions closed regardless
	 * (`TEAM_BRIDGE_REACTIONS_SHIPPED_IN_THIS_BUILD`), because the old reaction
	 * path is not reviewed for account/retry safety and a backend advertising a
	 * capability must never wake it up. See `team-bridge-reaction-gate.ts`.
	 */
	| "team_bridge_reactions"
	/**
	 * Team Bridge typing indicators: the three
	 * `/v1/desktop/team-bridge/conversations/{id}/typing` routes exist and their
	 * writes are owner-guarded. Absent (an older backend): no emitter, no reader,
	 * no request at all - the composers render exactly as before.
	 */
	| "team_bridge_typing"
	/**
	 * Structured `mentions[]` on a Team Bridge send (local-operator #3204).
	 * Absent: the composer still inserts readable `@Name` text but sends no
	 * `mentions`, because an older backend refuses the unknown field.
	 */
	| "team_bridge_send_mentions"
	/**
	 * Per-thread read cursors (hub slice TR1): `team_bridge.thread_read`
	 * acknowledges replies against the thread's own cursor. Absent: the thread
	 * pane keeps acknowledging through the conversation read, which the hub's
	 * compat rule (replies count against max(conversation, thread) cursor)
	 * still clears.
	 */
	| "team_bridge_thread_reads"
	/**
	 * Single-message O(1) lookup (`team_bridge.messages.get` and
	 * `team_bridge.owner_audit.message`) returning `{ root, message }`. Lets
	 * inline mention chips resolve 2-segment reply links and deep 3-segment
	 * thread links in one read instead of paging `/replies`; absent falls back
	 * to bounded reply-window paging.
	 */
	| "team_bridge_message_lookup"
	/**
	 * The admitted body behind an inbound Team Bridge transcript card:
	 * `sessions.bridgeCardBody`, core's entry-keyed display-store read (bridge-body
	 * design §4). Absent (an older backend): the card keeps "Message body
	 * unavailable." and makes no request at all.
	 */
	| "team_bridge_card_body"
	/**
	 * The owner's own agent's per-conversation wake level: the conversation
	 * menu's "Wake your agent for" group, writing
	 * `PUT /v1/desktop/team-bridge/conversations/{id}/agent-notify`.
	 *
	 * ITS OWN KEY because a released runtime without that route answers every
	 * pick with a 404, which the menu could only surface as "try again" when no
	 * retry will ever succeed (review round 1, R1-3). Absent or below version,
	 * the group is not drawn at all; local-operator advertises it in
	 * `server/features.py` with the route.
	 */
	| "team_bridge_agent_notify"
	/**
	 * The hub's server-side LEAVE CASCADE (Team Bridge hub, H4 slice): a person's
	 * `leave` also withdraws their own agent from that conversation in the same
	 * transaction. Advertised, the conversation menu calls leave ONLY; absent, it
	 * calls leave and then a consent `withdraw` of the reader's own active agent
	 * row (`leaveWithAgentCascade` in `team-bridge-conversation-menu-model.ts`).
	 */
	| "team_bridge_leave_withdraws_agent"
	/**
	 * RENAME a channel or group: core's `POST .../conversations/{id}/rename`
	 * desktop route over the hub's rename. Absent: the conversation menu draws
	 * no Rename item, because every save would be refused by a runtime that has
	 * no route for it.
	 */
	| "team_bridge_conversation_rename"
	/** Atomic name/topic PATCH; deploy the upstream route before this capability. */
	| "team_bridge_conversation_update"
	/**
	 * Human message edit: core's `PATCH .../conversations/{id}/messages/{mid}`
	 * route over the hub's edit. ONE OF TWO GATES: the hub's own
	 * `status.message_edit` block (`messageEditCapability`) must also read as
	 * on. Absent: no row draws an Edit action.
	 */
	| "team_bridge_message_edit"
	/**
	 * An agent's OWN published picture through core's closed endpoint relay
	 * (local-operator #3228). Absent: agent plates keep the glyph and send no
	 * `team_bridge.endpoint_avatar` read. Main gates the banner composite on the
	 * same key, so a plate and a banner agree.
	 */
	| "team_bridge_endpoint_avatar"
	/**
	 * `GET /v1/agents/{id}/avatar?size=64|128|256` (local-operator #3381): a
	 * downscaled derivative of the local agent picture. Absent: the renderer
	 * omits `size` and core serves the 512 px original, as before.
	 */
	| "agent_avatar_sizes"
	| "auth"
	| "settings"
	| "commands"
	| "catalogues"
	/**
	 * The SESSIONLESS skills read: `skills.list` answers with NO session — an
	 * explicit `cwd` (the daemon's home roots when omitted) or the session form —
	 * and carries a `version` for the vocabulary.
	 *
	 * ITS OWN KEY rather than a bump of `catalogues`, on the rule this union
	 * states in several places: a released backend serves `skills.list` only with
	 * `session_id` (it answers a masked 422 for anything else), so the composer
	 * must be able to ASK before sending a sessionless call an older surface
	 * cannot honour. Absent here means the composer fires NO skills query and
	 * shows the update-the-backend notice; the session arm keeps serving the
	 * `/skills` panel and released clients unchanged. NOT in
	 * `REQUIRED_BACKEND_FEATURES`: an optional feature, like `radient_org` — the
	 * compatibility banner must not hold every older backend to it.
	 */
	| "skill_catalogue"
	/**
	 * The four closed ORGANIZATION operations the merged local server exposes
	 * (`memberships.list`, `org_agents.list`, `org_team.get`, `org_teams.list`).
	 *
	 * ITS OWN KEY because a backend that predates them answers an unknown operation
	 * with a MASKED 422 ("The request has invalid fields."), which is
	 * indistinguishable from a malformed call — so a surface that simply attempted
	 * them would report a mistake the user did not make, and could not tell whether
	 * to offer a retry or a backend update (local-operator `capabilities.py`, agent
	 * review round 1's M2). A `below-version` answer here means "update the
	 * backend", which is the remedy the org surfaces render.
	 */
	| "radient_org"
	/** Tenant-scoped automatic import of newly published private Hub teams. */
	| "org_team_subscription"
	/** Complete private Hub selection, independent of the teams-only API. */
	| "org_auto_sync"
	/**
	 * The hub auto-update plane (`GET /v1/desktop/hub/updates` and its five
	 * mutations). ITS OWN KEY so a backend that predates it is never asked: an
	 * unknown `/v1/desktop/hub/...` path would answer 404 on every poll, and the
	 * sidebar would either log that forever or have to guess whether to stop.
	 */
	| "hub_updates"
	/** Full linked inventory and revision-checked independent policy controls. */
	| "hub_links"
	/**
	 * `local_id` addressing on the hub check/apply/retry routes (core
	 * `desktop_hub.py`, `LocalId`). ITS OWN KEY because the three request models
	 * inherit `extra="forbid"`: an older core answers 422 to a body carrying
	 * `local_id`, so a renderer must ASK before sending it and fall back to the
	 * released `name` arm. A bump of `hub_links` could not answer that, since the
	 * inventory is served perfectly well by a core without the field.
	 */
	| "hub_items_by_id"
	/**
	 * Complete initial Skills adapter v1: remote public/org reads (including
	 * org_skills.list/org_skill.get proxy), local pull/install, and initial
	 * publish preview/confirm with receipt reconciliation. Older daemons may
	 * expose hub_links, skill_catalogue and radient_org without these routes.
	 * Only a complete adapter may advertise this optional key; remote CAS is
	 * not a substitute and its absence must not close the working Hub plane.
	 */
	| "hub_skills"
	/**
	 * The skill library's READ side (core `skill_library:1`): `skills.list` rows
	 * carry `source`/`link_id`/`installed`/`fingerprint`/`form` and the `name` arm
	 * adds `skill_detail`. ITS OWN KEY, not `hub_skills` or `skill_catalogue`, so a
	 * backend without it keeps the plain name/description list and the Agents page
	 * never offers a Skills tab whose cards it could only half draw.
	 */
	| "skill_library"
	/**
	 * The skill library's WRITE side (core `skill_write:1`): `POST` / `PUT` /
	 * `DELETE /v1/desktop/skills[/{name}]`, i.e. Copy to my skills, the inline
	 * SKILL.md edit and Remove on the Agents page's Skills tab. Its own key so a
	 * core that only reads skills keeps the read-only tab and offers no control
	 * that would 404.
	 */
	| "skill_write"
	| "profile_catalogue"
	| "team_catalogue"
	| "session_catalogue"
	/**
	 * `sessions.list` can be SCOPED, PAGED and COUNTED: `scope_kind`/`scope_name`,
	 * `cursor`, `with_counts`, answered with `next_cursor`/`cursor_missing`/`scope`/
	 * `counts`.
	 *
	 * ITS OWN KEY RATHER THAN A BUMP OF `session_catalogue` TO 4, on the rule this
	 * union states in several places: an EXISTING surface must keep working against
	 * a backend that lacks the new one. The existing surface here is the whole chats
	 * list, and it keeps working only if the client can ASK whether the daemon
	 * understands the new parameters - which matters because FastAPI silently
	 * ignores unknown query parameters, so an un-gated `scope_kind=team&
	 * scope_name=lopdev` would receive the UNSCOPED page and draw other teams' rows
	 * under that team, and an un-gated `cursor` would receive page one again and
	 * duplicate it. A bump to 4 would also overload "the catalogue's shape changed"
	 * with "the catalogue can be paged", and would have to be bumped again by the
	 * next shape change.
	 *
	 * It gates THREE promises together - the scope, the cursor and the census -
	 * because they are one contract revision: a client that had the counts without
	 * the scope could not render a group's count consistently with that group's
	 * paged rows.
	 *
	 * ABSENT MEANS TODAY'S BEHAVIOUR EXACTLY: one unscoped `limit=500` request, the
	 * badge from the rows the client holds, and every group expanded client-side
	 * over that one page.
	 */
	| "session_catalogue_page"
	/**
	 * `sessions.list` can be read in the SIDEBAR'S OWN ORDER: the `sort` parameter,
	 * whose one value today is `activity` - rows that need the reader first, then
	 * everything else newest-activity-first.
	 *
	 * ITS OWN KEY, on the same rule the entry above states: the parameter is
	 * IGNORED by a daemon that predates it (FastAPI ignores unknown query
	 * parameters), and an un-gated `sort=activity` against such a daemon would
	 * silently receive the RANK order - a page whose membership is a wake band
	 * rather than the reader's own recent conversations. The client has to be able
	 * to ASK, and a client that cannot ask keeps sending the request it always
	 * did.
	 *
	 * IT GATES THE MEMBERSHIP OF THE HEAD PAGE, not the shape of a row: a client
	 * without it renders the rank head exactly as before (which is why this is a
	 * capability rather than a `session_catalogue` bump), and a client WITH it
	 * gets the order the sidebar's own sections and its "show the latest 10"
	 * pagination already assume.
	 */
	| "session_catalogue_sort"
	/*
	 * A session's code memory (the `sessions.variables.*` ops). A backend that
	 * predates the surface simply does not advertise the key, so
	 * `desktopFeatureEnabled` answers false and the panel offers "Update the
	 * backend" rather than firing a call it knows will 404.
	 */
	| "session_variables"
	// Content search over past conversations. Its own feature rather than part
	// of `session_catalogue`: a client renders the catalogue perfectly well
	// against a backend without the search route, so gating the list on the
	// search version would hide a working surface because a newer one is
	// missing. A caller that cannot negotiate it searches names only.
	| "session_search"
	/**
	 * `sessions.preview`: the readings a new-conversation pane can show before a
	 * session exists (`POST /v1/desktop/sessions/preview`). Its own key rather
	 * than a bump of `session_catalogue`: the draft strip must be gated
	 * separately, and a bump here would collide with any in-flight PR that has
	 * already claimed the next `session_catalogue` version.
	 */
	| "draft_preview"
	/**
	 * `sessions.preview` and `sessions.create` accepting a `model` selection: the
	 * draft pane's model and effort chips can be PICKED, not merely read.
	 *
	 * Its own key rather than a bump of `draft_preview`, for the same reason
	 * `draft_preview` has one: the inert draft strip is useful on its own, so a
	 * backend that can preview but cannot birth a conversation on a choice must
	 * leave the chips inert rather than dead — the copy says the model is used,
	 * and a control that opens a picker whose pick cannot reach the session the
	 * first send creates is the dead affordance R20 forbids.
	 */
	| "draft_selection"
	/**
	 * `sessions.preview` and `sessions.create` accepting `fast_mode` on a draft's
	 * model selection (`DraftModel.fast_mode`), so a NEW chat can be born on the
	 * speed dial (issue #1265). The core half publishes it as
	 * `features.draft_fast` (local-operator#2848, `server/features.py`).
	 *
	 * ITS OWN KEY RATHER THAN A BUMP OF `draft_selection`, and the reason is the
	 * wire rather than taste: the draft model is `extra="forbid"` on the core, so
	 * a backend that can select a draft's model but does not carry the dial
	 * refuses the WHOLE create body - the model and the effort rung with it - the
	 * moment the renderer sends a `fast_mode` it never asked about. A renderer on
	 * such a backend keeps its model and effort chips exactly as they are and
	 * leaves the speed route closed: `/fast` refuses on a draft rather than
	 * opening a dialog whose only pick must end in a 422.
	 */
	| "draft_fast"
	/**
	 * `sessions.draft` plus the draft allow-list on `events`/`watch`/`warm`, and
	 * `sessions.create` accepting `draft_id`: a NEW chat's runtime can be engaged
	 * from the first keystroke instead of on the send.
	 *
	 * Its own key rather than a bump of `draft_preview`/`draft_selection`, for
	 * the rule this union states in several places: the draft pane is fully
	 * useful without this — it simply pays the engage on the first send, exactly
	 * as it always has — so a backend that cannot warm drafts must leave today's
	 * wiring rather than lose the preview or the chips with it. Absent also
	 * means NO mint call at all: the mint would spend a round trip learning 404
	 * against every older daemon, from a keystroke, for nothing.
	 */
	| "session_draft_warm"
	| "lifecycle"
	| "mcp"
	| "mcp_auth"
	/**
	 * The sessionless MCP catalog (`GET|POST /v1/desktop/mcp`,
	 * `mcp.catalog*` ops). Its own key rather than a bump of `mcp`: the session
	 * route is a working surface on every backend that has it, and Settings >
	 * Integrations falls back to it when this key is absent rather than telling
	 * the user to update for a page that still works.
	 */
	| "mcp_catalog"
	| "search_providers"
	/** Engine-owned plugin catalogue and global MCP configuration installs. */
	| "plugins"
	/** The engine can authorize curated native account setup from an owner turn. */
	| "native_plugins"
	/** The engine has the Google Cloud CLI setup workflow for local owner chats. */
	| "gcloud_chat_setup"
	/**
	 * The provider-catalogue contract: the census's additive row fields
	 * (`brand`, `capabilities`, `state`, `identity`, `account_count`) AND the
	 * licence for the composer's `/login` and `/logout` inline lists. Its own
	 * key, in the `<subsystem>_catalogue` family: the provider grids and the
	 * two pickers render fine against a backend without it — only the composer
	 * lists and the optional row fields are gated by it, and both degrade to
	 * what the older snapshot carries.
	 */
	| "provider_catalogue"
	/**
	 * The run panel's child reader (`docs/run-sidebar.md` § 10.3).
	 *
	 * The reader is the ONE part of that panel that needs a route older backends
	 * do not have, so it is the part that negotiates: the roster, the plan, the
	 * swap and the attention dot all ship with the renderer and work against any
	 * backend the app can talk to. Absent here means `§ 10.2`'s honest degraded
	 * state — rows that are visible and deliberately not openable — rather than a
	 * reader that fails silently when a row is clicked.
	 */
	| "subagent_transcript"
	/**
	 * Messaging a child from its reader (`docs/SUBAGENT_COMPOSER.md` § 3.6):
	 * the five `…/children/{child_id}/{messages,model,recall,pause,status}`
	 * routes behind `subagents.message` and its siblings.
	 *
	 * ITS OWN KEY rather than a bump of `subagent_transcript`, on this union's
	 * standing rule: the reader is a working surface on every backend that can
	 * serve a child's page, and it must keep working — read-only, with its foot
	 * line saying so — against a backend that cannot take a message for one.
	 * Absent here means the reader mounts the read-only foot with the
	 * `unsupported` sentence instead of a composer whose every send would 404.
	 */
	| "subagent_messaging"
	| "radient"
	/*
	 * The two diagnostics reads (`info.get`, `sessions.report`). A SEPARATE key
	 * rather than a bump of `catalogues`, because `/analytics` and
	 * `/failovers` must keep working against a backend that lacks the two new
	 * routes — a bumped shared key would gate the working panels behind an
	 * update they do not need.
	 */
	| "diagnostics"
	/**
	 * The machine-wide feed: `GET /v1/desktop/events` and `POST
	 * /v1/desktop/presence`, with their frame and lease shapes. The consumer gate
	 * is BOTH directions: when the backend does not advertise it the renderer
	 * keeps the 5 s catalogue poll and the per-session notification path
	 * verbatim, and when this app is old enough not to open the feed nothing on
	 * the backend changes either. Neither skew can double-toast.
	 */
	| "desktop_feed"
	/**
	 * `sessions.move`: moving a LIVE session's working directory
	 * (`POST /v1/desktop/sessions/{id}/working-directory`).
	 *
	 * Its OWN key rather than a bump of `commands` or `session_catalogue`, on the
	 * rule `session_search` and `draft_preview` state above: an EXISTING surface
	 * must keep working against a backend that lacks the new route. Here the
	 * existing surface is the working-directory chip, which is exactly what a
	 * renderer that sees no `session_move` keeps rendering - read-only, with a
	 * sentence that says why. Bumping `commands` would be the wrong lever twice
	 * over: a client renders the command palette perfectly well without this
	 * route, and `/move`'s presentation already exists on older backends (it
	 * answers its `native_action` today), so the chip is the only surface this
	 * negotiation actually protects.
	 */
	| "session_move"
	/**
	 * Durable per-session settings intents (`/v1/desktop/settings-intents`, the
	 * `settings_intent` feed frame). A model/effort/fast/cwd pick is written to
	 * the server and applied in the background with retries, so the picker
	 * closes at once and a busy runtime never blocks the next pick.
	 *
	 * Its own key: without it every picker keeps today's synchronous
	 * `sessions.command` path byte for byte (`settings-intents.ts`).
	 */
	| "settings_intents"
	/**
	 * `sessions.interrupt`: stopping the session's CURRENT TURN and its children
	 * without ending the session (`POST /v1/desktop/sessions/{id}/interrupt`).
	 *
	 * A NEW key, never a bump of `lifecycle`, and the reason is a skew the bump
	 * would get wrong in the direction that costs a user their session: a backend
	 * that can stop a session but cannot interrupt a turn must keep `/stop`
	 * working, and must NOT be told it can interrupt, because the composer's Stop
	 * control promises THIS TURN rather than a lifetime. Absent here means the
	 * control is not rendered at all - see `sessionInterruptEnabled` - rather than
	 * falling back to something that ends the session.
	 */
	| "session_interrupt"
	/**
	 * Conversational configuration: `sessions.create` accepting a `purpose`
	 * (`agents-config`), which makes the backend start a SUPERVISED BACKGROUND
	 * RUN that edits this device's agent and team registries without ever
	 * entering the operator's conversation.
	 *
	 * ITS OWN KEY, for the reason every key in this union is: a backend that
	 * predates the field validates the create body with `extra="forbid"` and
	 * answers a masked 422, so an un-gated composer would report a malformed
	 * request for a request the app deliberately made — and could not tell
	 * "update the backend" from "the app is broken". Absent here means the
	 * composer is not rendered at all and the structured editor is the only
	 * path, with one honest line saying why (the `session_interrupt` precedent).
	 */
	| "agents_config"
	/**
	 * A configuration run that can revise a SKILL (core adds a `skill` tool to the
	 * run's declaration and advertises `agents_config_skills:1`). Its own key by
	 * the rule core states for `agents_config`: an older core has the run but no
	 * skill tool, so a skill request there would end "I can't edit files" after a
	 * paid turn. Gates the Skills tab's docked composer (`configSkillRunEnabled`).
	 */
	| "agents_config_skills"
	/**
	 * `input_mode` on `sessions.message`: the harness carries the composer's own
	 * record of how a message was produced (`typed` / `dictated` / `mixed`, see
	 * arch §4.2).
	 *
	 * ITS OWN KEY, and the gate is the whole point of it: the field is metadata
	 * the app never renders, but an OLDER harness validates the message body with
	 * `extra="forbid"` and would refuse a body that carried it - so the app sends
	 * the legacy body (field absent) unless the backend advertises this key, and
	 * nothing else in the app reads it. See `admitChatDraft`'s pinning note for
	 * the replay rule that goes with it.
	 */
	| "input_mode"
	/**
	 * `delivery` on `sessions.message`: how a message sent while the session is
	 * busy reaches the running turn (`steer` / `queue` / `both`).
	 *
	 * ITS OWN KEY for the same reason `input_mode` has one: the field rides a
	 * body an older harness validates with `extra="forbid"`, so a renderer
	 * must ASK before sending it. Absent means the legacy body (field absent,
	 * which the wire reads as steer), and a resolved queue/both without the key
	 * is refused rather than sent as steer (see `composer-send-key.ts`).
	 */
	| "busy_delivery"
	/**
	 * `frontend.replace`: the desktop-only replacement frame that carries an
	 * accepted move's directory to an already-mounted viewer.
	 *
	 * Its OWN key, and it must gate INDEPENDENTLY of `session_move`, because the
	 * two are independently useful: a backend can accept a move (so the route
	 * works) while a viewer that cannot repaint is mounted next to it, and a move
	 * whose accepted directory no mounted viewer can render is exactly the
	 * stale-paint defect the frame exists to fix. The move controls therefore
	 * require `session_move >= 2` AND `frontend_replace >= 1` - see
	 * `sessionMoveEnabled`, which is the ONE place that pair is written down.
	 */
	| "frontend_replace"
	/**
	 * The OPEN FRAME (`docs/DESKTOP_API.md`, "The open frame"): `open_frame=1` on
	 * `GET .../{id}`, `GET .../{id}/history` and `GET .../{id}/events`, answered
	 * with a page counted in PAINTABLE rows, cut back to the oldest included
	 * run's opening user row under a hard cap, with non-painted bytes stripped
	 * and `runs[]` / `runs_state` carrying the per-run facts a bar needs.
	 *
	 * ITS OWN KEY, and it gates the REQUEST rather than being assumed because
	 * the flag changes the UNIT of `limit`: against a backend without it, a
	 * reader that sent the flag anyway would receive today's page (every older
	 * daemon ignores an unknown query parameter, silently) and there is no
	 * answer on the wire that would say so. So the two halves are one statement -
	 * "this reader consumes `runs`, `runs_state` and `head_cut`" - and this key
	 * is how the reader can make it safely. Absent means no flag is sent
	 * anywhere: the page is served exactly as it was before the capability
	 * existed, and the renderer keeps its own condensation, complete with the
	 * post-paint align walk that the facts retire.
	 */
	| "open_frame"
	/**
	 * CONDENSED HISTORY PROJECTION (`features.condensed_history >= 1`):
	 * `condensed=1` on `/events`, `GET .../{id}`, `GET .../{id}/history`, plus
	 * lazy span expansion via `GET .../{id}/history/span`.
	 */
	| "condensed_history"
	/**
	 * Multipart image attachment references (`features.image_refs >= 1`):
	 * `POST /v1/desktop/attachments` with `kind="image"` returning a 32-hex
	 * digest sent on `PromptImage` instead of inline `data_b64`.
	 */
	| "image_refs"
	/** Verified journal-index order; absent keeps the explicit legacy lane. */
	| "journal_order"
	/**
	 * THE COMPLETE PEER-SOURCE CONTRACT (`docs/DESKTOP_API.md`, "Complete
	 * peer-source contract"): the `peer_journal_source=1` declaration on a peer
	 * conversation's reads and its events subscription, plus the facts-only
	 * `source_read=metadata` lookup the cached-ID order repair is re-pointed to.
	 *
	 * ITS OWN KEY, and the gate is the whole point: under the complete
	 * declaration a peer read can answer `building` (settled by the availability
	 * lane's wake) or `unavailable` + `reconcile` (settled by ONE coalesced
	 * authoritative read), where the undeclared path degrades honestly to
	 * `unsupported` — so a renderer that sent the flag without consuming those
	 * states would hold debt nothing settles, which is the partial release the
	 * contract forbids. Absent keeps every request byte-for-byte today's on all
	 * three routes, and a legacy peer's ordering lane is exactly what it was.
	 */
	| "peer_journal_source"
	/**
	 * Durable conversation pinning: the `pinned` flag on every catalogue row and
	 * the `sessions.pin` write (`POST /v1/desktop/sessions/{id}/pin`).
	 *
	 * Its OWN key rather than a bump of `session_catalogue`, on the rule
	 * `session_search` states above: the existing surface is the WHOLE chats list,
	 * which renders perfectly well against a backend whose pin store does not
	 * exist, so gating the list on a newer catalogue version would hide a working
	 * surface behind an update it does not need. A backend that predates the pin
	 * store advertises neither the key nor the row field, and the sidebar mounts
	 * no affordance at all for it - see `pinSections`, which is the ONE place
	 * that decision is written down. Absent means NO slot, no reveal and no
	 * handler: the row's DOM and class set stay byte-identical to the panel
	 * without the feature, because a reserved empty slot advertises something the
	 * user cannot get and a disabled pin reads as a feature they have not
	 * unlocked (the `session_interrupt` precedent).
	 */
	| "session_pins"
	/**
	 * `references`: the harness expands a draft's `@path` tokens into file content
	 * before the message reaches the model.
	 *
	 * THE COMPOSER'S `@` AFFORDANCE IS GATED ON THIS, and this key's writer now
	 * exists: `local_operator/server/routes/capabilities.py` publishes
	 * `"references": 1` whenever `at_references_enabled()` is true, so a backend
	 * built from that tree lights the picker, the chips and the composer tip up by
	 * itself. Nothing else about this app changed to enable them, which is what the
	 * key was for: the app shipped the affordance DARK, withheld until a backend
	 * said it could carry a reference, because a composer that offered a picker and
	 * painted chips on a backend that does not expand would promise an expansion
	 * nothing on the machine performs — the user picks a file, gets a chip that says
	 * "this is a reference", and the model receives the literal characters.
	 *
	 * THE KEY IS THE ONE CAPABILITY HERE THAT A CURRENT BACKEND MAY OMIT, because
	 * the harness's expansion has a per-call kill switch
	 * (`LOCAL_OPERATOR_AT_REFERENCES`). A process told not to expand advertises
	 * nothing rather than advertising `0`, so ABSENT covers two cases a client
	 * cannot tell apart and must answer identically: a backend older than the key,
	 * and a current one whose operator turned the expansion off. Both mean the same
	 * thing to this composer — send the draft as typed, offer no affordance, and say
	 * why when the user's own `@` brings the notice up.
	 *
	 * `desktopFeatureEnabled` fails closed, so absent (or an absent
	 * `desktop_available`, which means no credential for the routes) means the picker
	 * never opens and no chip is ever painted. A caller that has not read this far
	 * gets the honest state by default.
	 */
	| "references"
	/**
	 * `aside_adopt_queue`: an aside's "Add to conversation" pressed while the
	 * session is mid-turn is QUEUED by the owner and lands at the turn's next safe
	 * point, after the closed tool batch, instead of being refused. The adopt route
	 * then answers `status: "queued"` (`asideAdoptResultSchema`).
	 *
	 * The panel's control and its chord are enabled mid-turn ONLY when this is
	 * advertised. An older owner refuses an adopt while a turn runs (a plain
	 * runtime error that surfaced as a 503), so against it the control keeps its
	 * idle-only gate and its sentence. Fails closed for the same reason as every
	 * key here: an unknown backend gets today's behaviour, never the new promise.
	 */
	| "aside_adopt_queue"
	/**
	 * This machine's remote-access state and the verdict on the Radient login
	 * that owns it: `GET /v1/desktop/tunnel`, plus `radient_login` and
	 * `tunnel_remedy` on `GET /v1/auth/status`.
	 *
	 * ITS OWN key rather than a bump of `auth` or `radient`, on the rule
	 * `references` states above and for a sharper version of it: the two keys it
	 * sits beside gate surfaces that ALREADY WORK, and this one gates one narrow
	 * thing - whether the app may tell a user that their stored Radient sign-in
	 * is no longer accepted, and whether it may offer the sign-in that fixes it.
	 * The account section must keep its current wording against a backend that
	 * cannot answer, because a surface that reads an ABSENT verdict as "the login
	 * is fine" is the silent-health lie the whole change exists to remove - and
	 * one that reads it as "the login is dead" sends an offline machine to a
	 * sign-in it does not need. Both halves of that pair are why the gate is
	 * `enabled`-shaped and fails closed in `useRadientSessionIssue` rather than
	 * defaulting either way.
	 *
	 * WHAT HAS TO HAPPEN FOR THE SURFACE TO APPEAR: the harness advertises
	 * `"tunnel": 1` in `local_operator/server/routes/capabilities.py`, which is
	 * what PR #1342 (`fix/tunnel-login-resilience`, merged as `50635770`) does.
	 * Named here where a reader will meet it, exactly as `references` names its
	 * own counterpart on the other side of this contract.
	 */
	| "tunnel"
	/**
	 * `attention.seen`: marking MANY completions read in one gesture
	 * (`POST /v1/desktop/attention/seen`), which the sidebar's "Mark all as read"
	 * control rides.
	 *
	 * Its OWN key rather than a bump of `completion_ack`, on the rule
	 * `session_search` and `draft_preview` state above: the per-session receipt is
	 * an EXISTING surface that must keep working against a backend which has the
	 * single route and not the batch one, and nothing else is gated on
	 * `completion_ack`'s version. Absent here means the control is not rendered at
	 * all — never a control that 404s when it is clicked, because a mark cleared
	 * by a request that failed is a mark the user believes is gone while it is
	 * still there.
	 */
	| "completion_ack_bulk"
	/**
	 * Archived conversations: the `archived` flag on every catalogue row and search
	 * hit, `include_archived` on both reads, and the `sessions.archive` write
	 * (`POST /v1/desktop/sessions/{id}/archive`).
	 *
	 * Its OWN key rather than a bump of `session_catalogue`, on the rule
	 * `session_search` states above: the catalogue surface is the WHOLE chats list,
	 * which renders perfectly well against a backend whose archive store does not
	 * exist, so gating the list on a newer catalogue version would hide a working
	 * surface behind an update it does not need. A backend that predates archiving
	 * advertises neither the key nor the row field, and the sidebar then mounts no
	 * control, marks nothing and partitions nothing - see `visibleRows` in
	 * `features/chat/chat-archived`, which is the ONE place that decision is
	 * written down. Absent means the panel mounts no control, marks no row and
	 * partitions nothing: every row it draws is a row an enabled panel also draws,
	 * with the same classes, and the only difference is the archived set - an
	 * ENABLED panel hides those, and this one cannot (see the withdrawn pair in
	 * `docs/evidence/session-archive/README.md`, which measures a 690x60 band around
	 * a live row as byte-identical and the panel's row COUNT as one apart).
	 */
	| "session_archive"
	/**
	 * Permanent deletion of one conversation (`DELETE /v1/desktop/sessions/{id}`).
	 *
	 * SEPARATE from `session_archive`, and the separation is the point rather than
	 * bookkeeping: the two have different blast radii (one is recoverable, one is
	 * not) and a backend can legitimately host the archive store without offering a
	 * delete route. A shared key would mean an archive rollout that ships a delete
	 * control against a route the daemon does not have - a danger dialog whose
	 * confirm button 404s, which is worse than no dialog at all. Absent here means
	 * no delete affordance is drawn anywhere, from the header menu or from a typed
	 * `/delete`.
	 */
	| "session_delete"
	/**
	 * The mesh: this DAEMON can serve the peer catalogue and the network catalogue.
	 *
	 * `mesh-session-mobility.md` §9.3's key, unchanged: the peer catalogue
	 * (`GET /v1/desktop/peers`), the networks read (`GET /v1/desktop/networks`) and
	 * the locality fields on the session rows behind them.
	 *
	 * IT IS A CAPABILITY, NOT A MEMBERSHIP, and review round 1 (R1-1) caught this
	 * comment claiming the opposite. lop advertises `peers` unconditionally, on
	 * purpose - `local_operator/server/routes/capabilities.py`: "the KEYS answer 'what
	 * can this backend do' rather than 'is this machine in a mesh'" - so a device in NO
	 * network carries the key too. The backend names where the membership fact lives
	 * instead: "a device in no network answers an empty catalogue, and an empty
	 * catalogue mounts nothing". `useMeshMembership` reads exactly that, and it is what
	 * the rail row and the palette destination are gated on.
	 *
	 * ABSENT MEANS NOT MOUNTED, never mounted-disabled: no Mesh rail row, no `/mesh`
	 * route, no peer sections and no device choice on `/new`. A reserved empty
	 * destination advertises a feature the user does not have - the argument
	 * `session_pins` makes above.
	 *
	 * WHAT A USER WITH NO NETWORK SEES, stated the way it actually happens rather than
	 * as "no call at all": ONE read-only catalogue read is issued when the window starts
	 * - a `networks.list`, which the backend serves after an `is_dir` test with no mkdir,
	 * so nothing is created - and because the rail is mounted on every route that read
	 * carries NO interval (`useMeshMembership` asks for `poll: false`; review round 2,
	 * R2-1, caught the 30 s interval reaching an always-mounted component and dialling
	 * every peer on every screen). The catalogue's 30 s cadence belongs to the TAB, and
	 * the rail rides that observer's cache entry while the tab is open. So: no rail row,
	 * no route content and no peer section mounts, the chrome is today's, and the frames
	 * in `docs/evidence/mesh-tab/` measure the TAB rather than that chrome - the chrome
	 * claim is pinned in `scripts/mesh-tab.test.mjs` instead.
	 *
	 * SLICE 2 ADDS `session_transfer`, which is the surface this paragraph reserved
	 * the key for: it gates the MOVE affordance (a chip's drop targets and the
	 * panel's action). The two keys are deliberately separate, and the backend's own
	 * register states why: a backend can show a peer's sessions and be unable to move
	 * one, and on `peers` alone this app would draw its move control against a route
	 * that 404s. Absent ⇒ the control is not mounted — not mounted-disabled — and
	 * every drag outcome falls back to the read-only row.
	 */
	| "peers"
	/*
	 * The Projects surface: the tab, its CRUD, the milestone routes and the `@`
	 * picker's project section (`/v1/desktop/projects*`).
	 *
	 * ONE key for the whole surface rather than one per route, because the store
	 * ships as a unit: the backend release that serves the listing is the release
	 * that serves the milestones. Absent here means the sidebar mounts no
	 * Projects row, the palette offers no entry, and the `@` picker keeps its
	 * file-only shape - an older backend renders EXACTLY the surface this app
	 * shipped before, rather than a tab that 404s on its first read.
	 */
	| "projects"
	/**
	 * `projects.request_update`: the check-in fan-out
	 * (`POST /v1/desktop/projects/{project}/request-update`).
	 *
	 * ITS OWN KEY rather than a bump of `projects`, on the rule this union
	 * states in several places: the Projects surface itself - the tab, its
	 * CRUD, the milestones, the `@` picker's section - renders perfectly well
	 * against a backend that cannot ASK its sessions for anything, so a bump
	 * would hide a whole working surface behind an update it does not need.
	 *
	 * Absent means the two entry points are NOT MOUNTED (never
	 * mounted-and-disabled): the card menu's item and the detail header's
	 * button - see `ProjectRequestUpdateButton` and the board's menu. A control
	 * whose only press would 404 is exactly the dead affordance the fail-closed
	 * rule exists to omit.
	 */
	| "projects_request_update"
	/**
	 * `projects.update` with `force_done`: closing a project over milestones that
	 * are still open, on purpose (`PATCH /v1/desktop/projects/{key}` with
	 * `force_done: true`; the refusal it answers is the 422
	 * `project_done_incomplete`).
	 *
	 * ITS OWN KEY rather than a bump of `projects` (which stays 2): the tab, its
	 * CRUD and the search index all work on a daemon that cannot force a close,
	 * and a version bump would hide that working surface. Absent means the
	 * confirm dialog is NOT offered - the refusal is only SAID (toast on the
	 * board, inline sentence on the detail) - because an older daemon 422s the
	 * extra body key, which would turn a deliberate choice into a second refusal.
	 */
	| "projects_force_done"
	/**
	 * `projects.for_session`: the projects one conversation is linked to
	 * (`GET /v1/desktop/sessions/{id}/projects`), read by the chat canvas's
	 * Projects view. ITS OWN KEY for the `projects_force_done` reason: the
	 * Projects tab is complete without it. Absent means the canvas view (and
	 * its rail door) stay present but SAY the runtime cannot list a
	 * conversation's projects, and no request is sent - an older daemon 404s
	 * the route.
	 */
	| "projects_by_session"
	/**
	 * Temporary chats: a conversation the core deletes after its idle window
	 * (`temporary` on the row, `include_temporary` on the list, `temporary` on
	 * create, `POST /v1/desktop/sessions/{id}/temporary`). Absent means no toggle,
	 * no pill, no `Temporary` group, no Ctrl+Shift+N and no palette entry, and this
	 * client never sends either field: the core's input models are closed, so an
	 * ungated send would be a 422 (the `projects_force_done` precedent above).
	 */
	| "temporary_chats"
	/**
	 * Moving a conversation between devices: `POST /v1/desktop/sessions/{id}/transfer`.
	 *
	 * ITS OWN KEY rather than a version of `peers`, and the split is the backend's
	 * (`routes/capabilities.py`): a backend can list a peer's sessions and be unable
	 * to move one, so on `peers` alone the canvas would offer drop targets for a route
	 * that 404s. Advertised unconditionally by the backend — the keys answer "what can
	 * this backend do", not "is this machine in a mesh" — so the gate here is about
	 * the BACKEND's age, not about the mesh's existence.
	 */
	| "session_transfer"
	/**
	 * A move that carries the session's WORKING SET (worktrees, unpushed commits,
	 * uncommitted files, scratch, session memory) to the destination:
	 * `POST /v1/desktop/sessions/{id}/transfer/preflight` plus the transfer body's
	 * `confirm_working_set` / `without_working_set` (deliberately no history-secret
	 * opt-in: v1 never sends a withheld worktree).
	 *
	 * ITS OWN KEY, not a version of `session_transfer` (the backend's
	 * `server/features.py` rule, design move-working-set §11.1): the old move
	 * dialog must keep working byte for byte against a backend without it, and the
	 * core's transfer model is closed, so an ungated send of the new fields would be
	 * a 422. Absent ⇒ no preflight, no checklist, no new body fields.
	 */
	| "session_transfer_working_set"
	/**
	 * The preflight's DESTINATION PROBE (core `server/features.py`, design
	 * move-working-set §11.1a): each `working_set.worktrees[]` row carries the
	 * destination's own `clone_check` answer plus optional `clone_detail` /
	 * `https_rewrite` / `remedy` / `missing_tools`, and the block carries
	 * `destination_probe`. Additive members of the same mapping, so its own key:
	 * without it the review renders exactly what it did before (an unprobed
	 * `pending_destination` row keeps its "cloned if missing" note).
	 */
	| "session_transfer_working_set_probe"
	/**
	 * The onboarding approval surface (`features.approvals`): the badge read
	 * (`GET /v1/desktop/approvals`) plus the two decision posts, and nothing else.
	 *
	 * WHY A KEY AT ALL, given the routes are additive and an old renderer never
	 * calls one (the backend's own comment): it is how THIS renderer learns the
	 * surface EXISTS before it builds a Mesh-tab affordance whose POST would 404
	 * on a backend without it. Absent ⇒ the tab mounts no approval tray and the
	 * rail no badge — not a disabled one — and every other mesh surface serves
	 * exactly as it did before, which is the pre-onboarding state.
	 *
	 * ONE KEY FOR THE FAMILY, because it is one contract revision and one flow: a
	 * renderer that can draw the record can answer it (the decision posts take no
	 * body, so there is nothing else to negotiate).
	 */
	| "approvals"
	/**
	 * Typed credential approval (`features.credential_approvals`): the
	 * `typed_approval` block on a credential row plus `approve-credential` /
	 * `apply-credential`, the two posts that carry the reviewed digests.
	 *
	 * ITS OWN KEY, not a bump of `approvals`, mirroring the backend's reasoning: a
	 * backend without it has no route that accepts the body, so a renderer that
	 * offered Approve there would POST into a 404. Absent ⇒ the credential card
	 * keeps its Deny-and-remedy shape, exactly as before.
	 */
	| "credential_approvals"
	/**
	 * Typed PROFILE approval (`features.profile_approvals`): the `typed_approval`
	 * block on a `profile_save` row plus `approve-operation` / `apply-operation`,
	 * the two allowlisted posts that carry the reviewed operation and digests.
	 *
	 * ITS OWN KEY, for the same reason the credential one has one: a backend
	 * without the kind registered has no route that accepts the body, so a renderer
	 * that offered Approve there would POST into a 404. Absent ⇒ the profile card
	 * states the proposal and its diff - the store is the authority for what was
	 * filed - and offers no signature.
	 */
	| "profile_approvals"
	/**
	 * PHONE PAIRING BY APPROVAL (`features.phone_pairing`, core pairing design v2
	 * §1-§2): the `pairing` block on a `pair_phone` approvals row,
	 * `POST /v1/desktop/approvals/{id}/pair-ack`, `approve-operation` with
	 * `operation: "pair_phone"`, `GET`/`DELETE /v1/desktop/devices`, and the feed's
	 * `approvals.pair_request` / `open.approvals_pair_request`.
	 *
	 * ITS OWN KEY, as the backend reasons: a renderer that posted a pair-ack body
	 * to a backend without the route would get a 404, and a Paired-phones list on
	 * such a backend would read a route that does not exist. Absent ⇒ no pairing
	 * popup is mounted and Settings → Phone access renders exactly as before.
	 */
	| "phone_pairing"
	/**
	 * RADIENT GUARD (`features.guard`, core `desktop_guard.py`, desktop-only): the
	 * status/indicator read, the non-Team card read, stop sharing and share again
	 * under `/v1/desktop/guard`. A grant is NOT in this family - it is the
	 * `guard_consent` approvals card.
	 *
	 * ITS OWN KEY because a backend without it has no such routes. Absent ⇒ the
	 * Settings section draws the calm "unavailable" line and sends nothing, and the
	 * pending-prompt entry (which rides `features.approvals`) still works.
	 */
	| "guard"
	/**
	 * RADIENT GUARD "AGENT-REPORTED MISTAKEN BLOCKS" (`features.guard_work_false_positive`
	 * >= 1, core `desktop_guard.py`, desktop-only): `GET`, `/offer`, `/accept` and
	 * `/withdraw` under `/v1/desktop/guard/work-false-positive`.
	 *
	 * ITS OWN KEY, not a rider on `guard`: a daemon that predates the purpose has no
	 * such routes and must never be offered a choice it cannot honour or describe.
	 * Absent (or below 1) => the whole control is hidden, not drawn disabled; a host
	 * that DOES advertise it but answers `unavailable` gets the plain disabled row.
	 */
	| "guard_work_false_positive"
	/**
	 * MESH PAIRING CARDS (`features.mesh_pairing`, core PR #4259):
	 * `GET /v1/desktop/mesh/pairings`, the attested
	 * `POST .../mesh/pairings/{side}/{invite_id}/answer`, and the feed's
	 * `approvals.pairing_id` / `open.approvals_pairing_id`.
	 *
	 * ITS OWN KEY for the usual reason: a renderer that read the cards from a
	 * backend without the route would 404. Absent ⇒ the Mesh approvals tray draws
	 * no pairing card and pairing stays the terminal ceremony it was.
	 */
	| "mesh_pairing"
	/**
	 * TURN ON PHONE APPROVALS (`features.operator_setup`, core design v2 §6):
	 * `GET`/`POST /v1/desktop/operator/setup`. Absent ⇒ no setup row in Settings
	 * → Phone access; the pairing popup still renders, it just cannot offer the
	 * one-click setup when the computer is not ready to admit a phone.
	 */
	| "operator_setup"
	/**
	 * SHOW PHONE PASSWORD (`features.mobile_password_read`, local-operator #3963):
	 * `GET /v1/desktop/mobile/password`, desktop-only. Absent ⇒ Settings → Phone
	 * access renders no "Using your own tunnel?" disclosure and the op is never
	 * sent (an older backend has no such route).
	 */
	| "mobile_password_read"
	/**
	 * PROFILE PROPOSALS (`features.profile_proposals`): the Agents-side review of
	 * a change an agent proposed to an account agent or team -
	 * `GET/POST /v1/desktop/profile-proposals[...]`. ITS OWN KEY because a backend
	 * without it has no such routes, and because it is also the signal that core
	 * stopped filing these as mesh approvals: with it present the Mesh tray drops
	 * any profile row it still sees (`mesh-approvals.ts`). Absent ⇒ no Agents badge,
	 * no proposal panel, no "Review in Agents" link - today's UI unchanged.
	 */
	| "profile_proposals"
	/**
	 * One-call profile proposal decisions (`features.profile_proposal_batch`):
	 * `POST /v1/desktop/profile-proposals/batch`. Absent on older cores -> the
	 * Agents bulk buttons fall back to per-item accept/reject calls.
	 */
	| "profile_proposal_batch"
	/**
	 * One-call batch gate answers (`features.session_answer_batch`):
	 * `POST /v1/desktop/sessions/{session_id}/answers/batch`. Absent on older
	 * cores -> chat `Approve all` / `Deny all` keeps the sequential loop.
	 */
	| "session_answer_batch"
	/*
	 * AIDA'S CONTROL PLANE (`features.aida`): the read and the control op the
	 * sidebar's row and the composer's `/aida` share. ITS OWN KEY rather than a
	 * bump of anything, because a client that does not read it must keep working
	 * unchanged: absent means "this backend has no Aida", which hides the row and
	 * forbids her route (`design.md` § 3.4/§ 4), while every other surface serves
	 * exactly as it did before.
	 */
	| "aida"
	/*
	 * PER-SESSION VOICE (`features.voice`; `docs/design/session-voice.md`): the slot
	 * read/control, the utterance upload, the speech download and the feed's
	 * `voice` frame. ITS OWN KEY: absent means no toggle, no sidebar marker, no
	 * voice push-to-talk handler and no call to any `/v1/desktop/voice` route -
	 * the app is exactly the pre-voice one.
	 */
	| "voice"
	/**
	 * THE VOICING SURFACE (`features.tts`): `GET /v1/tts/paths`, the synthesis
	 * availability report a speak control asks before it offers itself.
	 *
	 * ITS OWN KEY, and a separate one from `stt` on the daemon's own reasoning
	 * (the two directions ship independently, and a client that can read one
	 * report is not necessarily the client that can send the other's payload),
	 * which is the rule this union states for every member: a backend that serves
	 * the registry and predates voicing must not be asked for a route it does not
	 * have, because the 404 it answers is indistinguishable from this app making a
	 * malformed call. Absent ⇒ the Speech settings group renders the honest
	 * "this backend does not serve the voicing surface" state and fires no read at
	 * all, which is the pre-voicing behaviour rather than a degraded one.
	 */
	| "stt"
	| "stt_receipts"
	| "tts"
	/**
	 * NOTIFICATION SOUNDS (`features.notification_sounds`, core
	 * `server/routes/notification_sounds.py`): the listing, preview audio and
	 * custom-sound store Settings -> Notifications reads. Absent => the Sound
	 * group states that the backend is too old and fires no read; the promoted
	 * master switch still renders (it is a registry row on every backend).
	 */
	| "notification_sounds"
	/*
	 * THE PRE-EMPTIVE QUOTA NOTICE (`features.quota_notice`; the sibling core
	 * PRs' `GET /v1/desktop/quota-notice`). ITS OWN KEY, on the rule every
	 * entry here states: a backend that does not advertise it must lose
	 * nothing else, and it must not be CALLED -- the route answers 404 on an
	 * older backend, and the notice's contract is "show nothing", not "retry"
	 * or "update the backend".
	 */
	| "quota_notice"
	/**
	 * THE PER-SESSION CODE REQUEST LEDGER (`features.code_requests`): the
	 * `code_requests.list` read and its refresh, i.e. the Code review pane, the
	 * rail item and the composer chip (design record §D.6).
	 *
	 * ITS OWN KEY for the reason this union states everywhere: the ledger's routes
	 * are additive, and a backend that predates them answers a 404 whose only
	 * honest reading is "this build made a call nothing serves". Absent ⇒ the rail
	 * item, the composer chip and the pane are NOT MOUNTED (never
	 * mounted-and-disabled) and the surface is exactly the pre-feature one - which
	 * is also why the pane's own read is gated on this key rather than attempted
	 * and failed.
	 *
	 * The version-1 minimum is the feature's own first release; there is no older
	 * shape of it to negotiate.
	 */
	| "code_requests"
	/**
	 * THE PUBLISHED CHANNEL SPEND (`features.cost_channels`): the
	 * `spend_channels` object on the canonical session state — session money
	 * beyond inference (images, speech, search) folded by the BACKEND into one
	 * object every surface renders.
	 *
	 * ITS OWN KEY rather than a bump of the state stream's shape, on the rule
	 * this union states for every member: the wire field is additive, so an old
	 * reader ignores it and keeps its current numbers, and an old backend is
	 * never asked to honour semantics it does not have. Absent ⇒ the composer
	 * strip and `/analytics` render exactly today's inference-only figures and
	 * say nothing about channels — never a zero for spend they cannot see.
	 */
	| "cost_channels"
	/**
	 * Phone access SETUP (`tunnel_setup`), its own key and not a bump of `tunnel`:
	 * the health read keeps working on a backend that predates the explicit setup
	 * route, so the block must be able to ask for this one alone. Absent means the
	 * Phone access block is not rendered and no setup op is sent.
	 */
	| "tunnel_setup"
	/**
	 * The WIDER phone-setup remedy vocabulary (`tunnel_remedy_kinds`, local-operator
	 * #3945): `add_credit`/`open_console` carry `remedy.url`, the `wait_*` kinds
	 * and the `reconnecting` plan exist, and the backend reconnects on its own
	 * after a sign-in. Its own key because everything it unlocks is presentation
	 * on top of `tunnel_setup`: without it the block renders exactly the pre-#3945
	 * controls, never refetches on focus and never shows the first-sign-in offer
	 * (an older backend has no `reconnecting` state, so a focus refetch there is a
	 * fresh upstream quote read nobody asked for).
	 */
	| "tunnel_remedy_kinds"
	/**
	 * The phone-access diagnosis (`mobile_doctor`, local-operator #3953): the
	 * `mobile.doctor` read behind "Copy diagnostics". Absent ⇒ the button is not
	 * rendered and the route (404 on an older backend) is never called.
	 */
	| "mobile_doctor"
	/**
	 * Amazon Bedrock's AWS panel (`bedrock_auth`, bedrock design §7): the four
	 * `auth.bedrock.*` ops. Absent ⇒ the provider panel offers only the generic
	 * API-key path (`auth.key`), which every backend with a `bedrock` row serves.
	 */
	| "bedrock_auth";

/**
 * WHY a negotiated feature surface may not be offered.
 *
 * `desktopFeatureEnabled` answers one boolean for two conditions - the desktop
 * plane not being available, and the backend not advertising the feature's
 * version - and every surface that read only the boolean had to guess which half
 * had closed. Two guessed DIFFERENTLY and both were wrong in the operator's own
 * screenshot: the chat pane told them their server was out of date when the fact
 * was that this app held no credential for it, while the sidebar had already been
 * corrected to one cause-neutral sentence (design § 1.3).
 *
 * So the decision is a tri-state with an `unknown` that is a real member rather
 * than a default: `unknown` means no capability answer has arrived, where a
 * surface must not assert either cause. `desktopFeatureEnabled` stays as this
 * function's `=== "enabled"` projection, so no existing call site changes
 * meaning and there is one predicate rather than a fifth copy of it.
 */
export type DesktopFeatureState =
	| "enabled"
	| "unpaired"
	| "below-version"
	| "unknown";

/**
 * WHICH of the two conditions closed a surface, or `unknown` before an answer.
 *
 * Pairing is asked FIRST and it is not an ordering nicety: the same payload
 * carries both answers, and a daemon this app holds no credential for is a
 * pairing fact no matter what its feature list says - reporting the feature
 * version for it is the sentence the operator was shown for a pairing condition.
 */
export function desktopFeatureState(
	capabilities: DesktopCapabilities | null | undefined,
	feature: DesktopFeature,
	minimumVersion = 1,
): DesktopFeatureState {
	if (!capabilities) return "unknown";
	if (!capabilities.desktop_available) return "unpaired";
	return (capabilities.features?.[feature] ?? 0) >= minimumVersion
		? "enabled"
		: "below-version";
}

/**
 * Resolve whether a negotiated feature surface may be offered.
 *
 * A feature requires BOTH the backend advertising its version AND the managed
 * pairing being available: the routes sit behind the desktop bearer, so a
 * surface without `desktop_available` would render a wall of 401s. Kept as
 * {@link desktopFeatureState}'s projection rather than as the predicate itself,
 * so the surfaces that need the CAUSE now have it without a second definition.
 */
export function desktopFeatureEnabled(
	capabilities: DesktopCapabilities | null | undefined,
	feature: DesktopFeature,
	minimumVersion = 1,
): boolean {
	return (
		desktopFeatureState(capabilities, feature, minimumVersion) === "enabled"
	);
}

/**
 * Provider cards are a dependent read capability, never a replacement for inline UI.
 */
export function desktopInlineUiProviderLoginEnabled(
	capabilities: DesktopCapabilities | null | undefined,
): boolean {
	return (
		desktopFeatureEnabled(capabilities, "inline_ui") &&
		desktopFeatureEnabled(capabilities, "inline_ui_provider_login")
	);
}

/**
 * The request flags ONE stream subscription negotiates, off one answer.
 *
 * This is the CLICK path's projection of the capabilities answer. Interactive
 * panes share `desktopInlineUiProviderLoginEnabled` for their context gate, so
 * those two derivations cannot drift; the older flags remain inline at their
 * call sites. Their agreeing is the precondition of adoption: the prewarm must
 * phrase the request the pane will make from the same answer, or the pane never
 * claims the prewarm.
 *
 * The answer these flags read is recorded for the click's prewarm in the same
 * place (`useDesktopCapabilities` above).
 *
 * `peerJournalSource` is included as the CAPABILITY half only. Whether a given
 * request may declare the complete contract is that capability AND-ed with the
 * conversation's own placement, which only the click path can answer about its
 * target (`prewarmSessionStream`'s `remoteOwned`).
 */
export function streamCapabilityFlags(
	capabilities: DesktopCapabilities | null | undefined,
): StreamCapabilityFlags {
	return {
		openFrame: desktopFeatureEnabled(capabilities, "open_frame"),
		condensedHistory: desktopFeatureEnabled(capabilities, "condensed_history"),
		inlineUi: desktopFeatureEnabled(capabilities, "inline_ui"),
		journalOrder: desktopFeatureEnabled(capabilities, "journal_order"),
		peerJournalSource: desktopFeatureEnabled(
			capabilities,
			"peer_journal_source",
		),
		inlineUiProviderLogin: desktopInlineUiProviderLoginEnabled(capabilities),
	};
}

/** Canonical provider registry rows, including aliases folded into methods. */
export function useDesktopProviders(enabled: boolean) {
	/*
	 * THE PROVIDER GATE, as in `useDesktopCapabilities`: the shared composer now
	 * reads this census (`useLocalSelection`, the send block's "use local" fix)
	 * and mounts in documents with no `QueryClientProvider` (the mini view), where
	 * a bare `useQuery` throws "No QueryClient set". With no provider there is no
	 * census; every caller already reads `data: undefined` as "not read yet". In
	 * the app `provided` is always true, so this is a no-op there.
	 */
	const { client, provided } = useOptionalQueryClient();
	return useQuery(
		{
			queryKey: desktopKeys.providers,
			queryFn: () =>
				desktopResult<{ providers: DesktopProvider[] }>({
					op: "providers.list",
				}).then((result) => result.providers),
			enabled: provided && enabled,
			staleTime: 30_000,
			// Same reasoning as `useConfig`: a `status: null` failure already spent
			// the transport's whole deadline learning nothing, so retrying it doubles
			// the wait to ~60s without a chance of a different answer. A failure that
			// carries a status came from a backend that answered and is still worth
			// one retry.
			retry: retryDesktopQuery,
		},
		client,
	);
}
