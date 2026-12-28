/**
 * The remote row's own facts, as pure functions: WHAT the row is called when the
 * list speaks about it (its device label, its network name), and the ONE
 * sentence both channels read (the flyout line and the accessible name).
 *
 * WHY ITS OWN MODULE: the sidebar is a nine-thousand-line component whose inner
 * helpers no suite can execute; these rules ARE the feature's copy and its
 * degradation ladder, so they live where `scripts/chat-remote.test.mjs` can hand
 * them rows with no DOM. The SENTENCE IS BUILT ONCE and read twice - a second
 * spelling beside the `sr-only` span is exactly how the two channels come to
 * disagree about which device a row is on.
 *
 * WHAT LEFT THIS MODULE (2026-10-08). It used to carry a third job - the
 * ORDER remote rows re-enter the list in (`mergeRemoteRowsByActivity`, a stable
 * insertion by `updated_at`) - because the wire appends the peer half after the
 * page and the old list drew the array as it stood. The arrangement now sorts
 * every row by the clock the reader chose (`chat-sidebar-view.ts`'s `pageOrder`,
 * applied to the list and the nested groups alike), so a remote row's position
 * is decided by the same key as every local row's and the merge had no reader
 * left: its rule - "a row with no usable time sorts last, not first", and a
 * zero stamp is no usable time - lives on in the arrangement's `byNewest` and
 * in the tests that moved with it.
 */
/*
 * EVERY SENTENCE HERE IS KEYED (i18n slice a, 2026-11-25). These clauses are
 * read by the sidebar flyout AND by the row's `sr-only` accessible name, so an
 * English literal here was English in every language's screen-reader text (ur
 * and zh-CN included). Each clause is ONE ICU message with its device, network
 * and reason as placeholders - never English fragments concatenated around a
 * translated word - so a translator can reorder the whole clause. `t()` is read
 * per call, i.e. per render, so a language switch re-spells them.
 */
import { t } from "@shared/i18n";
import type { CanonicalSessionRow } from "@shared/store/canonical-sessions-store";
import { deviceName } from "./device/chat-device-model";
/** The device a remote row is spoken of by: the wire's own name when it carried
 * one, else the id's tail - `deviceName`'s ONE rule, shared with the header's
 * chip so two surfaces can never name one device two ways. `"another device"`
 * is the floor for a row whose wire carried neither; the canonical shape always
 * carries the id, so it is a guard rather than a state the backend produces.
 */
export function remoteDeviceLabel(row: CanonicalSessionRow): string {
	// Radient Cloud rows belong to the Radient account, not to any mesh device:
	// they must never fall into `deviceName` (which names peer tails or "another device").
	if (row.locality === "cloud" || row.host_kind === "radient_cloud")
		return t("ui.chat.cloud_session.row.name");
	return (
		deviceName(
			typeof row.owner_device_name === "string" ? row.owner_device_name : "",
			typeof row.owner_device === "string" ? row.owner_device : "",
		) || t("ui.chat.sidebar_notes.remote_another_device")
	);
}

/**
 * `device_id -> network name`, from the networks read's own topology.
 *
 * FIRST NETWORK WINS: a device the catalogue reports through several memberships
 * is still ONE device (the relay's own de-duplication rule, `peer_rows.py`), and
 * the sentence names one network - letting the walk's last membership win would
 * make the same row read differently depending on map insertion order.
 */
export function deviceNetworkNames(value: unknown): Map<string, string> {
	const names = new Map<string, string>();
	const networks = (value as { networks?: unknown } | null)?.networks;
	if (!Array.isArray(networks)) return names;
	for (const entry of networks) {
		if (entry === null || typeof entry !== "object") continue;
		const network = entry as { name?: unknown; members?: unknown };
		const name = typeof network.name === "string" ? network.name.trim() : "";
		if (!name || !Array.isArray(network.members)) continue;
		for (const member of network.members) {
			if (member === null || typeof member !== "object") continue;
			const deviceId = (member as { device_id?: unknown }).device_id;
			if (typeof deviceId !== "string" || deviceId === "") continue;
			if (!names.has(deviceId)) names.set(deviceId, name);
		}
	}
	return names;
}

/**
 * The location clause: `on <device> · <network>`, the network half omitted when
 * the networks read cannot name one (no name is no claim).
 *
 * THE SEPARATOR IS CROSS-SURFACE (design review round 1, D1): the TUI's
 * location line reads `on <device> · <network>` (`mesh-ui.md` §1.3.1,
 * `session_sidebar.py`'s tooltip), and this clause is the same fragment in the
 * desktop's register - one feature, one separator.
 *
 * LOWERCASE, because both readers use it inside a sentence the row already
 * starts: the flyout draws it as its own line under the status, and the
 * accessible name joins it as `, on <device> · <network>` - the same fragment in
 * both, so neither can drift from the other.
 */
export function remoteClause(
	row: CanonicalSessionRow,
	networkName: string | null | undefined,
): string {
	const label = remoteDeviceLabel(row);
	// `on Radient Cloud` (no `· <network>` clause: Radient Cloud is an account
	// destination, never a mesh network).
	if (row.locality === "cloud" || row.host_kind === "radient_cloud")
		return t("ui.chat.sidebar_notes.remote_on_device", { device: label });
	const network = (networkName ?? "").trim();
	return network
		? t("ui.chat.sidebar_notes.remote_on_device_network", {
				device: label,
				network,
			})
		: t("ui.chat.sidebar_notes.remote_on_device", { device: label });
}

/**
 * The unreachable row's own line: `unreachable · <reason>`, split from the
 * location clause onto its own line (design review round 1, D2, aligning with
 * the TUI's `unreachable · <gloss>` line): the device clause stays a terse noun
 * phrase like the rest of the family while the reason says what happened.
 *
 * THE REASON NEVER INVENTS A CAUSE: the wire's own sentence rides through when
 * it is there, and a row that has none says the TUI's shared gloss, `it did not
 * answer` (`peer_reason_words`'s own fallback at the sibling's source), never a
 * bare `unreachable`.
 *
 * WHAT IS DELIBERATELY NOT PORTED: the TUI's token gloss table
 * (`peer_reason_words`) - a wire reason that is a machine token
 * (`connect_failed:<class>`) is printed as the wire wrote it here. The table is
 * the runtime's vocabulary to keep; this surface names what arrived without
 * forking it (recorded for the sibling's vocabulary work).
 */
export function remoteUnreachableClause(row: CanonicalSessionRow): string {
	if (row.reachable !== false) return "";
	const reason =
		typeof row.unreachable_reason === "string"
			? row.unreachable_reason.trim()
			: "";
	/*
	 * Two messages rather than one with a nested default: the wire's reason is
	 * shown verbatim (the runtime's text, not ours to translate), while the
	 * fallback is the app's own sentence and must be translated whole.
	 */
	return reason
		? t("ui.chat.sidebar_notes.remote_unreachable_reason", { reason })
		: t("ui.chat.sidebar_notes.remote_unreachable_no_answer");
}

/**
 * The detached-team line: `team not attached on <device>`, or `""` when there
 * is nothing to say.
 *
 * WHY IT EXISTS (operator, 2026-12-07): editing a team's definition on the head
 * device can leave a REMOTE session running without that team - its brief no
 * longer in force on the device that owns it - while the row still names the
 * team it was bound to. Until reattachment is automatic, the list has to say
 * which remote sessions are in that state rather than let the team badge imply
 * a brief that is not running.
 *
 * THE WIRE CONTRACT (core damianvtran/local-operator#5040, `SessionBinding`'s
 * note): only `binding.team_attached === false` speaks. `true` and an ABSENT key
 * (older core or owner, no team) return `""`, so every row the field does not
 * describe renders byte-for-byte as it did before the field existed - which is
 * what lets this build and the core change merge in either order. The key only
 * arrives on remote rows with a team; the locality and team guards restate that
 * here so a malformed local row can never claim a device it is not on.
 *
 * A HELD OR STORED ROW SAYS "AT LAST REPORT" (agent review round 1, MINOR-1):
 * `team_attached` is a fact about a running session on a device that answered.
 * The store keeps a row across an owner outage and only projects reachability
 * onto it, so a `false` from before the outage would otherwise read as a
 * present-tense claim about a device nobody can ask. `remoteTeamStateIsCurrent`
 * decides which wording applies; core #5040 deliberately adds no wire key for
 * this, because the row already carries `live_state` and reachability.
 *
 * ONE STRING, READ BY THREE CHANNELS (the module's rule): the row's flyout line,
 * the row's `sr-only` accessible name, and the team bubble's own tooltip.
 */
export function remoteTeamDetachedClause(row: CanonicalSessionRow): string {
	if (row.locality !== "remote") return "";
	if (!row.binding?.team) return "";
	if (row.binding.team_attached !== false) return "";
	const device = remoteDeviceLabel(row);
	return remoteTeamStateIsCurrent(row)
		? t("ui.chat.sidebar_notes.remote_team_detached", { device })
		: t("ui.chat.sidebar_notes.remote_team_detached_last_report", { device });
}

/**
 * Whether a remote row's `binding` describes the session AS IT IS NOW.
 *
 * Two things make it a cached report instead (core #5040's decision, no new
 * wire key):
 *
 *  - the OWNER is not answering: `link_down`, `reachable: false`, or a reach
 *    the sidebar already words as uncertain (`not-attempted` / `unknown`, the
 *    same set `peerUncertainLabel` reads). The row is the last snapshot held
 *    across the outage (`settlePeerCatalogue` keeps it).
 *  - the SESSION is not running: `live_state` is `""` (or absent) for a stored
 *    session, and only `busy`/`idle`/`attached`/`wedged` mean a live process.
 *    A stopped session has no team "in force" to report on; the flag is what
 *    the owner recorded when it last ran.
 *
 * Only the detached clause reads this today; the attached case draws nothing,
 * so there is nothing for it to qualify.
 */
function remoteTeamStateIsCurrent(row: CanonicalSessionRow): boolean {
	if (row.link_down === true || row.reachable === false) return false;
	if (row.peer_reach === "not-attempted" || row.peer_reach === "unknown") {
		return false;
	}
	const live = typeof row.live_state === "string" ? row.live_state.trim() : "";
	return live !== "";
}
