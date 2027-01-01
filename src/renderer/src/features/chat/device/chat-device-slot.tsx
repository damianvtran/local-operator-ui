/**
 * The device control, wired to the app's own facts.
 *
 * WHAT THIS FILE OWNS, AND WHAT IT REFUSES TO OWN. "Where does this conversation
 * run" has three sources, and each is read from the surface that already holds it
 * rather than re-derived here:
 *
 * - a NEW CHAT's destination is the draft row's own field (`ChatDraft.peer`) - the
 *   same field `sessions.create` sends on the first send. It is app state rather
 *   than backend state, which is why the chip can answer before any runtime exists;
 * - a LIVE conversation's placement is what this pane knows: `local`, or wherever a
 *   move this pane issued landed, taken from the receipt because a receipt is the
 *   only thing that may move a chip (`mesh-types.transferReceipt`);
 * - the PICKER's rows are the mesh's own reads (`peers.list`, `networks.list`).
 *
 * NO NEW FEDERATED READ ON THE CHAT SURFACE, and the ONE federated read the app
 * does make is neither this control's nor the sidebar's: `sessions.list?include_peers`
 * dials every peer's relay under a 12 s budget and the sidebar's poll must never
 * carry it, so it is asked by ONE ambient observer
 * (`features/mesh/peers-catalogue.tsx`) on its own 30 s cadence, whose remote rows
 * land in the canonical store for every surface to read. This control asks only
 * for the two cheap mesh reads (`poll: false`: one read per window, riding
 * whatever the rail or the tab already fetched), with `Check again` as the one
 * explicit re-read. That is the whole cost of having a device control on every
 * conversation.
 *
 * GATING FOLLOWS THE APP'S OWN RULE. `features.peers` is what makes the mesh half of
 * the control exist: a control rendered for a capability the backend cannot serve
 * advertises something that cannot work, which is how `app.tsx` gates `session_pins`
 * and `projects`. `features.session_transfer` gates the MOVE and only it, so a
 * daemon that can host a network but cannot move a conversation keeps the placement
 * fact and loses the offer. The rented-capacity group has NO key of its own in
 * `capabilities` - its read is the gate - so the control itself survives on a
 * peers-off deployment that serves it, and disappears on one that does not (agent
 * review round 1, M3).
 */

import {
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { useRadientAuth } from "@shared/hooks/use-radient-auth";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	panelIdentityFor,
	selectInitialCataloguePending,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { type FC, useCallback, useContext, useMemo, useState } from "react";
import { UNSAFE_NavigationContext } from "react-router-dom";
import {
	type WorkingSetConsent,
	workingSetConsent,
} from "../../mesh/mesh-drop";
import {
	useMeshNetworks,
	useMeshPeers,
	useMeshTransfer,
} from "../../mesh/mesh-store";
import type { NetworkSummary, PeerRow } from "../../mesh/mesh-types";
import { radientCloudRowView } from "../../remote-compute/cloud-compute-model";
import { CloudComputeSection } from "../../remote-compute/cloud-compute-row";
import {
	CloudPrepareDialog,
	usePrepareSupport,
} from "../../remote-compute/cloud-prepare-dialog";
import { remoteSheetDirectory } from "../../remote-compute/remote-compute-model";
import { useCloudCapacity } from "../../remote-compute/remote-compute-store";
import {
	type RemoteComputeSurface,
	RemoteComputeSurfaces,
} from "../../remote-compute/remote-compute-surfaces";
import { useRemoteRunPins } from "../../remote-compute/remote-run-pins";
import { RemoteSignIn } from "../../remote-compute/remote-sign-in";
import {
	type DevicePickerModel,
	type DeviceRow,
	deviceName,
	devicePickerModel,
	localConversationCount,
	movePair,
	panePlacement,
} from "./chat-device-model";
import { useChatDeviceStore } from "./chat-device-store";
import { type ChatDeviceSurface, ChatHeaderDevice } from "./chat-header-device";

/** The rows the picker is currently offering, flattened: one list, one lookup. */
function findRow(model: DevicePickerModel, deviceId: string): DeviceRow | null {
	if (model.self.deviceId === deviceId) return model.self;
	for (const section of model.sections) {
		const row = section.rows.find(
			(candidate) => candidate.deviceId === deviceId,
		);
		if (row) return row;
	}
	return null;
}

/** This device's own name, as its membership headings it; `""` when nobody says. */
function selfName(networks: NetworkSummary[], selfDeviceId: string): string {
	if (!selfDeviceId) return "";
	for (const network of networks) {
		const member = network.members.find(
			(row) => row.device_id === selfDeviceId,
		);
		if (member) return member.name;
	}
	return "";
}

/**
 * A device's display name from the rows the picker is built on.
 *
 * THE DRAFT ROW STORES AN ID AND NOT A NAME, deliberately: a name copied into the
 * draft is a second copy of a membership fact, and it would survive the device
 * being renamed or removed. The id IS the durable half, so the label is resolved at
 * render time and falls back to the id's own tail (`deviceName`) when the mesh has
 * no row for it - a device this window has not read about yet, not an error.
 */
function deviceNameFor(input: {
	deviceId: string;
	networks: NetworkSummary[];
	peers: PeerRow[];
}): string {
	const { deviceId, networks, peers } = input;
	for (const network of networks) {
		const member = network.members.find((row) => row.device_id === deviceId);
		if (member) return member.name;
	}
	const peer = peers.find((row) => row.device_id === deviceId);
	if (peer) return peer.name;
	return deviceName("", deviceId);
}

export const ChatDeviceSlot: FC<{
	sessionId?: string;
	draftKey?: string;
	onComposerFocus?: () => void;
	/**
	 * The directory this pane's cwd chip paints, handed in by the page that owns the
	 * pane. It is the same value the header's chip renders, so the Radient sheet cannot
	 * name a different directory than the control beside it (`remoteSheetDirectory`).
	 * Absent in stories, where the canonical row is the only source there is; `null` is
	 * the staged-cwd store's own way of saying the same thing.
	 */
	paneCwd?: string | null;
	/**
	 * Hosting surface: `"splash"` renders only when multi-device/remote options
	 * exist and styles as a centered pill; `"menu-host"` keeps the picker and
	 * move confirmation mounted invisibly for the `...` menu's Move action.
	 */
	surface?: ChatDeviceSurface;
}> = ({
	sessionId,
	draftKey,
	paneCwd,
	surface = "header",
	onComposerFocus,
}) => {
	const capabilities = useDesktopCapabilities();
	const peersEnabled =
		desktopFeatureState(capabilities.data, "peers") === "enabled";
	const catalogueReady =
		desktopFeatureState(capabilities.data, "session_catalogue", 2) ===
		"enabled";
	const initialPending = useCanonicalSessionsStore(
		(state) => catalogueReady && selectInitialCataloguePending(state),
	);
	const canTransfer =
		desktopFeatureState(capabilities.data, "session_transfer") === "enabled";
	/*
	 * THE CHIP EXISTS FOR EITHER FAMILY, NOT ONLY THE MESH (agent review round 1, M3 /
	 * QA Q-002). Gating the whole control on `features.peers` returned `null` before
	 * the Radient group was composed, so a deployment that serves remote compute but
	 * not peers had NO entry point for it - and this contract has no feature key of
	 * its own: the family's own read is the gate (`desktop-contract.ts`). So when the
	 * mesh is off the control asks that read instead, once per pane through the shared
	 * query key the picker uses, and shows itself only if the deployment offers the
	 * family. When the mesh is on, this hook stays disabled and costs nothing: the
	 * picker's own read decides.
	 *
	 * `{enabled: false}` therefore removes the control on a peers-off deployment rather
	 * than leaving a chip whose only row is this device - a control rendered for a
	 * capability the backend cannot serve is exactly what the gating above refuses.
	 *
	 * AND THE ANSWER STOPS THE ASK (agent review round 2, MINOR-1). The gate used to be
	 * `!peersEnabled` alone, so a deployment that answered `{enabled: false}` kept a
	 * thirty-second poll running for every open conversation, forever, for a family it
	 * had already said it does not serve - the defect the picker's own `m2` fix closed
	 * one level down at a call site that was added later. Reading the shared entry here
	 * is that same one-line rule: the picker and this control share one query key, and
	 * `getQueryData` is not reactive, but a write to the entry re-renders both.
	 *
	 * THE CHIP APPEARS WHEN THE ANSWER DOES, and that is the decision QA's Q-004 asked
	 * for rather than an oversight: the control exists only for a family this deployment
	 * serves, so while the read is outstanding there is nothing it can honestly say. A
	 * `checking…` label on the chip would state a remote-compute fact on a control that
	 * names where the conversation lives, and showing it first is what Q-002 forbids.
	 */
	// Device slots also mount on surfaces outside a Router (OverviewCard frames,
	// Storybook): read the v6 navigation context directly instead of throwing in
	// `useNavigate()`, while inside DesktopNavigationRouter `.push` is identical.
	const routing = useContext(UNSAFE_NavigationContext);
	const { isAuthenticated: radientSignedIn } = useRadientAuth();
	/*
	 * ONE READ PER WINDOW. The keys are the mesh store's own, so an open Mesh tab
	 * shares these entries instead of doubling them; `poll: false` is what keeps a
	 * device control from becoming a background poller on every conversation - the
	 * defect the rail's own always-mounted observer caused (review round 2, R2-1).
	 * Defer until the initial local catalogue settles so startup does not contend
	 * with the first sidebar page.
	 */
	const meshQueriesEnabled = peersEnabled && !initialPending;
	const peers = useMeshPeers(meshQueriesEnabled, {
		poll: false,
		stamp: () => useCanonicalSessionsStore.getState().beginAnswer(),
	});
	const networks = useMeshNetworks(meshQueriesEnabled, { poll: false });
	const transfer = useMeshTransfer();
	const draft = useCanonicalSessionsStore((state) =>
		draftKey ? state.drafts[draftKey] : undefined,
	);
	/*
	 * THIS DEVICE'S OWN CONVERSATIONS, with the federated rows excluded: the self
	 * row says how many conversations THIS device holds, and since the ambient
	 * federated read lands remote rows in this same store (the shared convention),
	 * counting `sessions.length` would credit this device with another one's
	 * conversations. The rule itself is a value now (`localConversationCount`,
	 * tested with the rest of the model - agent review round 1, N1).
	 */
	const localCount = useCanonicalSessionsStore((state) =>
		localConversationCount(state.sessions),
	);
	const move = useChatDeviceStore((state) =>
		sessionId ? state.moves[sessionId] : undefined,
	);
	/*
	 * THE LOCALE THE PICKER'S COPY IS RESOLVED IN. `devicePickerModel` words its
	 * heading, row facts, footer and guidance through `t()`, which reads the locale
	 * store WITHOUT subscribing (see `scripts/i18n/locale-reactivity.test.mjs`), so
	 * the component has to subscribe and the model memo has to depend on the tag it
	 * read. Without both, a live language switch left an open picker speaking the
	 * old language until one of its other inputs changed identity (agent review
	 * round 1, M3). Same pattern as `chat-status-strip.tsx`'s display memo.
	 */
	const locale = useI18nLocale();
	/*
	 * THE LIVE CONVERSATION'S OWN ROW, for the one fact the pane cannot carry
	 * itself: where it was created. The row is where `createSession` landed the
	 * peer's placement (see that action), and the row outlives both the draft and
	 * the send that made it - which is what the chip needs and the draft could
	 * not give it (the revert-to-local defect).
	 */
	const row = useCanonicalSessionsStore((state) =>
		sessionId
			? state.sessions.find((candidate) => candidate.session_id === sessionId)
			: undefined,
	);
	const beginMove = useChatDeviceStore((state) => state.beginMove);
	const settleMove = useChatDeviceStore((state) => state.settleMove);
	const refuseMove = useChatDeviceStore((state) => state.refuseMove);
	const setDraftPeer = useCanonicalSessionsStore((state) => state.setDraftPeer);
	/*
	 * A DRAFT'S STAGED DIRECTORY, which is where its first send will run and therefore
	 * where a remote run started from this pane starts. One value for every draft row
	 * (`setCwd`'s own note says why), so a live conversation reads its own row's `cwd`
	 * beside it.
	 */
	const draftCwd = useCanonicalSessionsStore((state) => state.cwd);
	/* The pane's identity, from the same helper the composer keys its text by. */
	const identity = panelIdentityFor(draftKey ?? null, sessionId);
	const pinRun = useRemoteRunPins((state) => state.pin);
	/*
	 * WHICH SECOND LEVEL IS OPEN, AND IT LIVES HERE because the press that asks for it
	 * happens inside the menu Radix unmounts (UX U1 / QA Q-001). One value, so the
	 * sheet and the runs list can never both be on screen.
	 */
	const [remoteSurface, setRemoteSurface] =
		useState<RemoteComputeSurface>("none");
	const [cloudSignInOpen, setCloudSignInOpen] = useState(false);
	const settlePlacement = useCanonicalSessionsStore(
		(state) => state.settlePlacement,
	);

	const networkList = networks.data?.networks ?? [];
	const peerList: PeerRow[] = peers.data?.peers ?? [];
	/*
	 * WHAT THE TWO READS ANSWERED, as three states. `networks.data ?? []` reads the
	 * same for "nothing there" and "nothing answered", and the picker turned the
	 * second into an authoritative membership claim with a `lop network init`
	 * instruction attached (QA Q-4). `pending` matters for the same reason on the
	 * first frames of every window.
	 */
	const readFailed = peers.isError || networks.isError;
	const meshRead: "pending" | "ok" | "failed" = readFailed
		? "failed"
		: peers.isPending || networks.isPending
			? "pending"
			: "ok";
	const selfDeviceId =
		networks.data?.self_device_id ?? peers.data?.self_device_id ?? "";
	const destination = draft?.peer ?? null;
	const destinationName = destination
		? deviceNameFor({
				deviceId: destination,
				networks: networkList,
				peers: peerList,
			})
		: "";

	/*
	 * WHERE THE ROW SAYS THE CONVERSATION LIVES. Only `locality: "remote"` is a
	 * claim - it is the wire's single "where" field, and a local row or a row
	 * that stated nothing must keep today's fallback - and the device id is what
	 * a transfer addresses, so the NAME is resolved from the mesh reads by the
	 * same helper the draft's own destination uses (`deviceNameFor`), with the
	 * row's name used first when it carries one.
	 */
	const host = useMemo(() => {
		if (!row || row.locality !== "remote") return null;
		const deviceId =
			typeof row.owner_device === "string" ? row.owner_device : "";
		if (!deviceId) return null;
		const named =
			typeof row.owner_device_name === "string" ? row.owner_device_name : "";
		return {
			deviceId,
			name:
				named.trim() ||
				deviceNameFor({ deviceId, networks: networkList, peers: peerList }),
		};
	}, [row, networkList, peerList]);

	const placement = useMemo(
		() =>
			panePlacement({
				draft: sessionId
					? null
					: destination
						? { deviceId: destination, name: destinationName }
						: { deviceId: null, name: "" },
				host,
				move,
				computeTarget: sessionId ? null : (draft?.computeTarget ?? null),
				cloudHost: Boolean(
					sessionId &&
						row &&
						(row.locality === "cloud" || row.host_kind === "radient_cloud"),
				),
				reachableFor: (deviceId) => {
					const peer = peerList.find((row) => row.device_id === deviceId);
					if (peer) return peer.reachable;
					for (const network of networkList) {
						const member = network.members.find(
							(row) => row.device_id === deviceId,
						);
						if (member) return member.reachable;
					}
					return null;
				},
			}),
		[
			destination,
			destinationName,
			sessionId,
			draft?.computeTarget,
			row,
			move,
			host,
			peerList,
			networkList,
		],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `locale` IS read - by `t()` inside `devicePickerModel`, which the linter cannot follow. Without it a language switch leaves the picker's copy in the old language until another input changes.
	const model = useMemo(
		() =>
			devicePickerModel({
				placement,
				selfDeviceId,
				selfName: selfName(networkList, selfDeviceId),
				selfConversations: localCount,
				networks: networkList,
				peers: peerList,
				canTransfer,
				meshRead,
				busy: move?.kind === "moving",
			}),
		[
			placement,
			selfDeviceId,
			networkList,
			peerList,
			localCount,
			canTransfer,
			meshRead,
			move,
			locale,
		],
	);

	const [prepareKey, setPrepareKey] = useState<string | null>(null);
	const canPrepare = usePrepareSupport(
		Boolean(
			radientSignedIn &&
				!sessionId &&
				draftKey &&
				placement.kind === "cloud-draft" &&
				!draft?.cloudPreparation,
		),
	);
	const isLiveCloudRow = Boolean(
		row && (row.locality === "cloud" || row.host_kind === "radient_cloud"),
	);
	const cloudCapacity = useCloudCapacity(radientSignedIn || isLiveCloudRow);
	const preferredCloudMode = useCanonicalSessionsStore(
		(s) => s.preferredCloudMode,
	);
	const cloudRowView = useMemo(
		() =>
			radientCloudRowView({
				signedIn: radientSignedIn,
				capacity: cloudCapacity.data ?? null,
				pending: cloudCapacity.isPending,
				errorStatus:
					cloudCapacity.isError && !cloudCapacity.data
						? ((cloudCapacity.error as { status?: number | null } | null)
								?.status ?? 503)
						: null,
				placementKind: placement.kind,
				preferredMode: preferredCloudMode,
				locale,
			}),
		[
			radientSignedIn,
			cloudCapacity.data,
			cloudCapacity.isPending,
			cloudCapacity.isError,
			cloudCapacity.error,
			placement.kind,
			preferredCloudMode,
			locale,
		],
	);
	const chipVisible =
		peersEnabled ||
		cloudRowView.visible ||
		isLiveCloudRow ||
		placement.kind === "cloud-draft";

	const onPick = useCallback(
		(deviceId: string | null, keep: boolean, consent?: WorkingSetConsent) => {
			// Live cloud sessions cannot be moved onto a mesh device: picking a device
			// opens a fresh draft on that device and preserves this cloud conversation.
			if (placement.kind === "cloud") {
				const st = useCanonicalSessionsStore.getState();
				const key = st.stageDraft(draft?.target ?? undefined, true);
				if (deviceId) st.setDraftPeer(key, deviceId);
				st.setDraftComputeTarget(key, null);
				routing?.navigator.push("/chat");
				onComposerFocus?.();
				return "composer";
			}
			const row = deviceId ? findRow(model, deviceId) : null;
			const name = row ? row.name : t("ui.mesh.mesh_drop.this_device");
			/*
			 * A DRAFT'S PICK IS A SETTING, EXERCISED ON THE FIRST SEND: it rides the
			 * draft row (and from there the create route's own `peer`) rather than
			 * creating anything here.
			 */
			if (!sessionId) {
				if (!draftKey || (deviceId && !row)) return;
				const state = useCanonicalSessionsStore.getState();
				const current = state.drafts[draftKey];
				if (
					!current ||
					current.pending ||
					current.sessionId ||
					state.activeDraftKey !== draftKey
				)
					return;
				/*
				 * THE DESTINATION HAS ITS OWN ACTION (agent review R2-2). This used to be a bare
				 * `updateDraft(draftKey, { peer })`, which changed the create body without
				 * touching the at-most-once key the body is claimed under: after a
				 * `peer_unreachable` the daemon KEEPS the claim, so changing the destination and
				 * sending again answered `ReceiptConflict` for the life of the pane. `setDraftPeer`
				 * re-mints on a change, exactly as `setDraftModel` does for the same reason.
				 */
				setDraftPeer(draftKey, row ? row.deviceId : null);
				if (onComposerFocus && (current.peer ?? null) !== deviceId) {
					onComposerFocus();
					return "composer" as const;
				}
				return;
			}
			/*
			 * A PICK ON THE ROW THAT ALREADY HOLDS THE CONVERSATION IS NOT A MOVE. The
			 * picker marks that row `current` (this device here, the holder in the `gone`
			 * state) and pressing it used to issue a transfer to the device the
			 * conversation is already on - a second recall in the recall's own case,
			 * which the receipt then reported as a success (agent review R1-1's second
			 * half, UX U3). The draft is excluded above because there the self row is a
			 * reset, not a move.
			 */
			if (row?.state === "current") return;
			const key = sessionId;
			const to = deviceId ?? "local";
			/*
			 * WHERE IT WAS, for the arrival sentence: a recall's destination is this
			 * device, and "the copy here was deleted" is then the opposite of what
			 * happened. Taken from the placement the pane was showing at the moment of the
			 * pick, which is the only thing that knows the source's name (UX U2).
			 */
			const from =
				placement.kind === "remote" || placement.kind === "gone"
					? placement.name
					: null;
			/*
			 * THE PAIR THE CONFIRMATION OFFERED, rebuilt from the same inputs it was built
			 * from in the dialog: `keep` says which half the user chose, and the refusal
			 * records that half so `Wait for the turn to finish` re-issues the move they
			 * actually asked for rather than a different one.
			 */
			const pair = movePair({
				sessionId,
				recall: to === "local",
				/* The id the pair addresses, the name its verbs say (QA Q2-1). */
				destination: { deviceId: to, name },
				source: from,
			});
			const chosen = keep ? (pair.alternatives[0] ?? pair.plan) : pair.plan;
			/*
			 * THE WORKING-SET CONSENT RIDES THE RECORDED PLAN too, so the refusal's
			 * `Wait for the turn to finish` re-issues the move WITH the consent the user
			 * gave rather than a consent-less one the route would refuse.
			 */
			const plan = { ...chosen, ...workingSetConsent(consent) };
			beginMove(key, { deviceId: to, name, from });
			transfer.mutate(
				/*
				 * `keep` IS THE USER'S ANSWER, from the confirmation this pick went through
				 * (`movePair`, `MoveConfirmDialog`): the destructive default deletes the copy,
				 * and the copy arm is what makes the alternative real (SPEC §3.4).
				 */
				{
					sessionId,
					to,
					keep,
					...workingSetConsent(consent),
				},
				{
					onSuccess: (outcome) => {
						if (outcome.kind === "moved") {
							/*
							 * THE ROW IS SETTLED WITH THE CHIP (agent review F1): the receipt is
							 * what the conversation's own row is corrected from, so the placement
							 * survives this pane's move record being dismissed. See
							 * `settlePlacement` for the chain it closes.
							 */
							settlePlacement(sessionId, outcome.receipt);
							settleMove(key, {
								kind: "moved",
								deviceId: to,
								name,
								from,
								receipt: outcome.receipt,
								/*
								 * `engaged` IS THE RECEIPT'S OWN FACT or `null`. The core's receipt now
								 * carries an `engagement` block when the destination started (or did
								 * not start) the conversation - a move made mid-turn resumes there - and
								 * a receipt without one (an older core) keeps `null`, which renders the
								 * cold sentence: true of every peer that predates the block, and no
								 * guess from the peer's build (per-peer version is not on the wire).
								 */
								engaged: outcome.receipt.engagement?.engaged ?? null,
							});
							return;
						}
						refuseMove(key, {
							refusal: outcome.refusal,
							name,
							/*
							 * `canWait` IS THE MOVE'S PRESENCE, not the code's name: this pane still
							 * holds the ask, so the button's handler has something to re-issue.
							 */
							canWait: true,
							plan,
							to,
							from,
							keep,
						});
					},
				},
			);
		},
		[
			draft?.target,
			routing,
			beginMove,
			draftKey,
			model,
			onComposerFocus,
			placement,
			refuseMove,
			sessionId,
			setDraftPeer,
			settleMove,
			settlePlacement,
			transfer,
		],
	);

	if (!chipVisible) return null;
	if (
		(surface === "splash" || surface === "overview-row") &&
		peerList.length === 0 &&
		destination === null &&
		host === null &&
		!cloudRowView.visible
	) {
		return null;
	}
	/*
	 * THE OTHER GROUP IN THIS PICKER, composed here for the same reason the mesh's
	 * rows are: the node reads its own facts, and the header stays chrome. Its directory
	 * is this pane's own (`paneCwd`, the value the cwd chip paints, with the live row's
	 * `cwd` behind it as the fallback), and a conversation whose row is REMOTE has no
	 * such directory here - the path on that row is where the session runs on the peer
	 * - so the group is absent for that pane (agent review m4).
	 */
	const cloudGroup = (
		<CloudComputeSection
			placement={placement}
			draftKey={draftKey}
			sessionId={sessionId}
			onPrepare={
				canPrepare && draftKey ? () => setPrepareKey(draftKey) : undefined
			}
			onOpenRunOnce={identity ? () => setRemoteSurface("sheet") : undefined}
			onComposerFocus={onComposerFocus}
			onRequestSignIn={() => setCloudSignInOpen(true)}
		/>
	);
	return (
		<>
			<ChatHeaderDevice
				placement={placement}
				model={model}
				sessionId={sessionId}
				busy={move?.kind === "moving" || !!draft?.cloudPreparation}
				onPick={onPick}
				cloudGroup={cloudGroup}
				cloudBusy={
					row?.cloud_status === "provisioning" ||
					row?.cloud_status === "reclaiming"
				}
				surface={surface}
				onCheckAgain={() => {
					void peers.refetch();
					void networks.refetch();
				}}
			/>
			{/*
			 * THE SECOND LEVEL, BESIDE THE HEADER RATHER THAN INSIDE THE MENU (UX U1 /
			 * QA Q-001). A surface mounted inside `DropdownMenuContent` unmounts on the select
			 * that opens it. THIS is the mount point - one level above `ChatHeaderDevice`, a
			 * sibling of the control that opens it - and `MoveConfirmDialog`, the peer flow's
			 * analogue, is that header's OWN child, so the two mounts are not the same place
			 * (agent review round 2, NIT-2). No pane identity means no composer text to
			 * summarise, so there is nothing a surface could be opened for.
			 */}
			{identity ? (
				<RemoteComputeSurfaces
					surface={remoteSurface}
					onSurfaceChange={setRemoteSurface}
					identity={identity}
					directory={
						sessionId
							? remoteSheetDirectory({ paneCwd, rowCwd: row?.cwd })
							: draftCwd
					}
					onSubmitted={(run) => pinRun(identity, run.id)}
				/>
			) : null}
			{canPrepare && draftKey && prepareKey === draftKey ? (
				<CloudPrepareDialog
					key={draftKey}
					draftKey={draftKey}
					close={() => setPrepareKey(null)}
					returnFocus={onComposerFocus}
				/>
			) : null}
			{cloudSignInOpen ? (
				<RemoteSignIn
					onSettled={() => {
						setCloudSignInOpen(false);
						void cloudCapacity.refetch();
					}}
				/>
			) : null}
		</>
	);
};
