import { agentMessagesApi } from "@shared/api/local-operator/agent-messages-api";
import { NOTICE_BAND } from "@shared/components/common/notice-band";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Skeleton,
	Switch,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import type { WithoutParams } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Save } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { FC } from "react";
import {
	type AgentMessagesAllowlistResult,
	type AgentMessagesRefusal,
	type AgentMessagesScreening,
	type AgentMessagesSettingsResult,
	type AgentMessagesStatus,
	agentMessagesDefaultOnBannerConsentText,
	agentMessagesDefaultOnInForce,
} from "../../../../shared/agent-messages-contract";
import type { TeamBridgeDirectory } from "../../../../shared/team-bridge-contract";
import { InfoGrid, InfoItem } from "../settings/components/settings-section";
import { useTeamBridgeShareTypingStore } from "../team-bridge/team-bridge-typing-model";
import { agentMessagesRefusal } from "./agent-messages-refusal";
import { ScreeningModelSelect } from "./agent-messages-screening-model";
import {
	type AgentMessagesSettingsAvailability,
	type AllowlistDirection,
	type AllowlistDraftEntry,
	type AllowlistEntryKind,
	type AllowlistMode,
	agentMessagesChiefOfStaffHold,
	agentMessagesSettingsAvailability,
	agentMessagesSettingsConsent,
	agentMessagesSettingsState,
	allowlistDraft,
	allowlistIdentifierError,
	allowlistReplaceSet,
	allowlistSaveGate,
	allowlistSignature,
	settingsRefusalSentence,
} from "./agent-messages-settings-model";
import {
	type AllowlistDirectorySelection,
	type AllowlistEntryName,
	allowlistDirectoryChoices,
	allowlistDirectoryKey,
	allowlistEntryIdentity,
	allowlistEntryNames,
	selectionIsCurrent,
} from "./allowlist-directory";
import { DefaultOnBanner } from "./default-on-banner";
import {
	checkAgentMessagesSurface,
	useAgentMessages,
} from "./use-agent-messages";
import {
	useDefaultOnBannerActions,
	useDefaultOnBannerVisible,
} from "./use-default-on-banner";

export type AgentMessagesSettingsApi = Pick<
	typeof agentMessagesApi,
	| "settings"
	| "updateSettings"
	| "allowlist"
	| "updateAllowlist"
	| "localSetting"
	| "dismissOnboarding"
> &
	/* Optional so a story's fake api need not grow them: without one, its
	   control (the typing switch, the Screening model row, the Reach editor's
	   directory choices) is not offered. Without `directory` the Reach editor
	   keeps only the typed-ID form, which is why the jsdom lane's existing fakes
	   need no change. */
	Partial<
		Pick<
			typeof agentMessagesApi,
			"setShareTyping" | "setScreeningModel" | "directory"
		>
	>;

type Load =
	| { kind: "loading" }
	| {
			kind: "ready";
			settings: AgentMessagesSettingsResult;
			allowlist: AgentMessagesAllowlistResult | null;
	  }
	| { kind: "error"; refusal: AgentMessagesRefusal };

export type AgentMessagesSettingsProps = {
	availability: AgentMessagesSettingsAvailability;
	status: AgentMessagesStatus | null;
	accountId: string | null;
	refusal?: AgentMessagesRefusal | null;
	api?: AgentMessagesSettingsApi;
	onRefreshStatus: (force?: boolean) => Promise<unknown> | undefined;
	/** The real canonical sessions store; the section never invents a row. */
	sessions?: readonly { session_id: string; title?: string | null }[];
	/**
	 * Opens a conversation by session id. The page owns navigation (the section
	 * stays prop-driven for stories and the test lane); without it the
	 * chief-of-staff hold notice still explains itself but offers no button.
	 */
	onOpenSession?: (sessionId: string) => void;
	/**
	 * A deep link named this section's way-back control and it should be
	 * revealed and focused: the Team Bridge page's off gate links here
	 * (`/settings?setting=team_bridge.enabled`, design round 1 D1).
	 */
	focus?: boolean;
	/**
	 * A second reveal of the same row, from a second search jump. The `focused`
	 * ref keeps the reveal idempotent so a repaint cannot steal the caret; a new
	 * nonce re-arms it (see `language-dialog.tsx`'s `focusNonce`).
	 */
	focusNonce?: number;
	/**
	 * The runtime advertises `team_bridge_typing`: offer "Show when I'm
	 * typing". Absent or false, the switch is not rendered at all.
	 */
	typingAvailable?: boolean;
};

/**
 * The off gate's way-back controls, most specific first (review R2-3). E's
 * own re-enrol control comes first; E renders no machine switch, so its
 * "Enable again" (v1) is reached only after the switch has been ruled out.
 * In C/D the switch outranks ConsentRenewal's "Enable again", because the
 * switch is what the `off_local` gate is waiting on.
 */
const OFF_GATE_FOCUS_ORDER = [
	'[data-agent-messages-action="turn_on_again"]',
	'[role="switch"]',
	'[data-agent-messages-action="enable"]',
] as const;

/** Radix refuses an empty item value, and "" is the designation's own word. */
const NO_SESSION = "__none__";

/**
 * Settings -> Agent messages (RFC §5.6). One section body over the settings
 * read; the global status model above it owns visibility and consent text.
 *
 * The component is prop-driven rather than store-driven so stories and the
 * test lane can render a state without a daemon, a signed-in account or a
 * five-minute status cache.
 */
export function AgentMessagesSettings({
	availability,
	status,
	accountId,
	refusal = null,
	api = agentMessagesApi,
	onRefreshStatus,
	sessions = [],
	onOpenSession,
	focus = false,
	focusNonce,
	typingAvailable = false,
}: AgentMessagesSettingsProps) {
	useI18nLocale();
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [reloadKey, setReloadKey] = useState(0);
	const [pending, setPending] = useState<string | null>(null);
	const [actionRefusal, setActionRefusal] =
		useState<AgentMessagesRefusal | null>(null);
	const [localEnabled, setLocalEnabled] = useState(
		status?.local.enabled ?? false,
	);
	const [sessionValue, setSessionValue] = useState(status?.local.session ?? "");

	const tenantId = status?.tenant_id ?? undefined;
	const visible = availability === "visible";
	/*
	 * The load belongs to ONE account. `tenant_id` alone is not enough: two
	 * accounts in the same organization share it, so a sign-in switch would keep
	 * the previous account's settings and allowlist while the writes carry the
	 * new account's receipt (round-1 R2).
	 */
	const loadAccount = status?.account_id ?? null;
	const accountMatches = loadAccount !== null && loadAccount === accountId;
	/* Every settings read teaches the typing emitter the current preference, so
	   a change made on another surface (or the CLI) is honoured from here on. */
	const readShareTyping =
		load.kind === "ready" ? load.settings.share_typing : undefined;
	useEffect(() => {
		if (typeof readShareTyping === "boolean")
			useTeamBridgeShareTypingStore.getState().setShareTyping(readShareTyping);
	}, [readShareTyping]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is the explicit retry trigger, not a value the effect reads.
	useEffect(() => {
		if (!visible) return undefined;
		let cancelled = false;
		setLoad({ kind: "loading" });
		setActionRefusal(null);
		void (async () => {
			try {
				const settings = await api.settings(tenantId);
				if (cancelled) return;
				if (!settings) {
					setLoad({
						kind: "error",
						refusal: {
							code: "invalid_response",
							message: t("ui.agentMessages.settings.error.unreadable"),
						},
					});
					return;
				}
				let allowlist: AgentMessagesAllowlistResult | null = null;
				if (settings.endpoint) {
					allowlist = await api.allowlist(settings.settings.tenant_id);
					if (cancelled) return;
					if (!allowlist) {
						setLoad({
							kind: "error",
							refusal: {
								code: "invalid_response",
								message: t("ui.agentMessages.settings.error.unreadable"),
							},
						});
						return;
					}
				}
				setLoad({ kind: "ready", settings, allowlist });
			} catch (error) {
				if (cancelled) return;
				setLoad({ kind: "error", refusal: agentMessagesRefusal(error) });
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [visible, accountId, loadAccount, tenantId, reloadKey, api]);

	/*
	 * B -> C creates an endpoint without changing the tenant or visibility, so
	 * the first read legitimately carried `allowlist: null`. The reach editor
	 * needs that policy as soon as the endpoint exists; fetch it directly
	 * rather than re-running the whole load, which would flash the skeletons
	 * over the state the enable just confirmed.
	 */
	useEffect(() => {
		if (!visible || load.kind !== "ready" || !load.settings.endpoint)
			return undefined;
		if (load.allowlist) return undefined;
		let cancelled = false;
		void (async () => {
			try {
				const allowlist = await api.allowlist(load.settings.settings.tenant_id);
				if (cancelled || !allowlist) return;
				setLoad((current) =>
					current.kind === "ready" && !current.allowlist
						? { ...current, allowlist }
						: current,
				);
			} catch (error) {
				if (!cancelled) setActionRefusal(agentMessagesRefusal(error));
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [visible, load, api]);

	// A status refresh (a boundary read) can change the org, endpoint state or
	// the local preference underneath a mounted section. Mirror those facts
	// rather than leaving a stale switch.
	useEffect(() => {
		if (!status) return;
		setLocalEnabled(status.local.enabled);
		setSessionValue(status.local.session);
	}, [status]);

	const retry = () => setReloadKey((key) => key + 1);

	/*
	 * Default-on banner (runtime #2790). Hooks sit above the early returns below
	 * because the section can flip between availabilities while mounted.
	 * `accountMatches` gates the actions: a status that belongs to another
	 * account must not be able to write this account's receipt.
	 */
	const readySettings = load.kind === "ready" ? load.settings : null;
	const bannerVisible = useDefaultOnBannerVisible(
		status,
		readySettings,
		loadAccount,
	);
	const bannerActions = useDefaultOnBannerActions({
		api,
		accountId: accountMatches ? loadAccount : null,
		tenantId: readySettings?.settings.tenant_id ?? null,
		markerTenantId: status?.tenant_id ?? null,
		onSettings: (settings) =>
			setLoad((current) =>
				current.kind === "ready" ? { ...current, settings } : current,
			),
		onChanged: () => onRefreshStatus(true),
	});

	/*
	 * THE OFF GATE'S LANDING (design round 1, D1). The Team Bridge page, when
	 * off, links here instead of offering an Enable of its own, so the link
	 * must land ON the control that turns it back on, not at the section top.
	 * Which control that is depends on how it was turned off: E offers "Turn
	 * on again" (default-on) or "Enable again" (v1), both after the served
	 * consent text; a local opt-out in C/D is the "Enabled on this machine"
	 * switch. Only an ENABLED control is focused - a disabled one (no consent
	 * served yet, a write in flight) cannot take focus - so the effect re-runs
	 * as the settings read, the pending write and the status settle. Native
	 * `focus()` also scrolls the control into view. Same mechanism as the
	 * General language row's `focus` prop.
	 *
	 * PRIORITY, NOT DOCUMENT ORDER (review R2-3). A selector list returns the
	 * first match in the DOM, so a v1 C state with stale consent and the
	 * machine switch off landed on ConsentRenewal's "Enable again" (which
	 * renders above the switch) instead of the switch that actually clears
	 * the gate. The candidates are tried one by one in `OFF_GATE_FOCUS_ORDER`.
	 */
	const sectionRoot = useRef<HTMLDivElement>(null);
	const focused = useRef(false);
	const focusNonceRef = useRef(focusNonce);
	useEffect(() => {
		if (focusNonce === focusNonceRef.current) return;
		focusNonceRef.current = focusNonce;
		focused.current = false;
	}, [focusNonce]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `status` is a re-run trigger, not a value the body reads - a status refresh can enable the control (served consent arrives) after the settings read has settled.
	useEffect(() => {
		if (!focus) {
			focused.current = false;
			return;
		}
		if (focused.current || load.kind !== "ready" || pending !== null) return;
		const root = sectionRoot.current;
		const control = OFF_GATE_FOCUS_ORDER.map((selector) =>
			root?.querySelector<HTMLElement>(`${selector}:not(:disabled)`),
		).find((candidate) => candidate != null);
		if (!control) return;
		control.focus();
		focused.current = true;
	}, [focus, focusNonce, load, pending, status]);

	if (availability === "absent") return null;

	if (availability === "dark") {
		return (
			/*
			 * The dark launch is a LAUNCH STATE, not a fault: no Alert, no icon that
			 * says something broke, and no control that would pretend to work.
			 */
			<div data-agent-messages-section="" className="flex flex-col gap-2">
				<h3 className="text-heading text-ink">
					{t("ui.agentMessages.settings.dark.title")}
				</h3>
				<p className="max-w-2xl text-body-sm text-ink-muted">
					{t("ui.agentMessages.settings.dark.body")}
				</p>
				<p className="max-w-2xl text-body-sm text-ink-muted">
					{t("ui.agentMessages.settings.dark.nothing_enabled")}
				</p>
			</div>
		);
	}

	if (availability === "error") {
		return (
			<div data-agent-messages-section="">
				<Alert variant="warning">
					<AlertTitle>{t("ui.agentMessages.settings.error.title")}</AlertTitle>
					<AlertDescription>
						{refusal
							? settingsRefusalSentence(refusal)
							: t("ui.agentMessages.settings.refusal.generic")}
						<Button
							className="mt-3"
							variant="secondary"
							onClick={() => {
								retry();
								void onRefreshStatus(true);
							}}
						>
							{t("ui.agentMessages.settings.error.retry")}
						</Button>
					</AlertDescription>
				</Alert>
			</div>
		);
	}

	if (!status || !accountId) return null;

	const hold = agentMessagesChiefOfStaffHold(status);

	return (
		<div
			ref={sectionRoot}
			data-agent-messages-section=""
			className="flex flex-col gap-6"
		>
			{/*
			 * Above the settings read on purpose: the hold comes from the status
			 * read the section already has, so it must not wait behind (or vanish
			 * with) the settings skeleton or a failed settings read.
			 */}
			{hold && (
				<ChiefOfStaffHoldNotice
					count={hold.count}
					onMessage={
						hold.sessionId && onOpenSession
							? () => onOpenSession(hold.sessionId as string)
							: undefined
					}
				/>
			)}

			{bannerVisible && (
				<DefaultOnBanner
					consentText={agentMessagesDefaultOnBannerConsentText(
						status,
						readySettings,
					)}
					pending={bannerActions.pending}
					failure={bannerActions.failure}
					onTurnOff={() => void bannerActions.turnOff()}
					onDismiss={() => void bannerActions.dismiss()}
				/>
			)}

			{actionRefusal && (
				<Alert variant="warning">
					<AlertDescription>
						{settingsRefusalSentence(actionRefusal)}
					</AlertDescription>
				</Alert>
			)}

			{load.kind === "loading" && <SettingsSkeleton />}

			{load.kind === "error" && (
				<Alert variant="warning">
					<AlertTitle>{t("ui.agentMessages.settings.error.title")}</AlertTitle>
					<AlertDescription>
						{load.refusal.code !== "client_unavailable" && (
							<span className="block">
								{settingsRefusalSentence(load.refusal)}
							</span>
						)}
						<span className="block">
							{t("ui.agentMessages.settings.error.no_changes")}
						</span>
						<Button className="mt-3" variant="secondary" onClick={retry}>
							{t("ui.agentMessages.settings.error.retry")}
						</Button>
					</AlertDescription>
				</Alert>
			)}

			{load.kind === "ready" && (
				<>
					<SettingsState
						state={agentMessagesSettingsState(status, load.settings)}
						status={status}
						settings={load.settings}
						accountId={loadAccount ?? accountId}
						accountMatches={accountMatches}
						api={api}
						pending={pending}
						localEnabled={localEnabled}
						onActionRefusal={setActionRefusal}
						onSettings={(settings) =>
							setLoad((current) =>
								current.kind === "ready" ? { ...current, settings } : current,
							)
						}
						onLocalEnabled={setLocalEnabled}
						onRefreshStatus={onRefreshStatus}
						setPending={setPending}
					/>

					{/* Directly under the state block, whose last row is "Enabled on
					    this machine": both are per-machine "what this device does on
					    Team Bridge" switches and read as one group (design round 1,
					    D2), rather than sitting below the unrelated session picker. */}
					{typingAvailable &&
						api.setShareTyping &&
						typeof load.settings.share_typing === "boolean" && (
							<ShareTypingSwitch
								value={load.settings.share_typing}
								pending={pending === "share_typing"}
								disabled={pending !== null || !accountMatches}
								onChange={async (next) => {
									const owner = loadAccount ?? accountId;
									const write = api.setShareTyping;
									if (!owner || !write) return;
									setPending("share_typing");
									setActionRefusal(null);
									try {
										// A share_typing-only PUT answers `{share_typing}` alone (no
										// hub call), so the held settings are patched, not replaced.
										const saved = await write(owner, next);
										setLoad((current) =>
											current.kind === "ready"
												? {
														...current,
														settings: {
															...current.settings,
															share_typing: saved,
														},
													}
												: current,
										);
										useTeamBridgeShareTypingStore
											.getState()
											.setShareTyping(saved);
									} catch (error) {
										setActionRefusal(agentMessagesRefusal(error));
									} finally {
										setPending(null);
									}
								}}
							/>
						)}

					{/* Screening model (local-operator #3632). A MACHINE-LOCAL
					    preference written state-less, like share_typing (runtime
					    #4066), so a save never touches the endpoint's state, the
					    hub, or any consent record. Offered only when THIS machine
					    holds the endpoint (`local.enrolled`, #1928 round 1 S-2):
					    the choice steers only this machine's screening, so on a
					    device that is not enrolled it would be a control that does
					    nothing visible. Active or paused only: elsewhere there is no
					    bridge to screen for. Older runtimes send no block and the
					    row is not rendered. */}
					{load.settings.screening &&
						api.setScreeningModel &&
						status?.local.enrolled === true &&
						load.settings.endpoint &&
						(load.settings.endpoint.state === "active" ||
							load.settings.endpoint.state === "paused") &&
						status.surface_state !== "F" && (
							<ScreeningModelSelect
								screening={load.settings.screening}
								pending={pending === "screening_model"}
								disabled={pending !== null || !accountMatches}
								onSave={async (next) => {
									const owner = loadAccount ?? accountId;
									const write = api.setScreeningModel;
									if (!owner || !accountMatches || !write) return;
									setPending("screening_model");
									setActionRefusal(null);
									let echoed: AgentMessagesScreening | null = null;
									try {
										// `{expected_account_id, screening_model}` and nothing
										// else: no `state`, no `tenant_id`, no consent fields.
										echoed = await write(owner, next);
									} catch (error) {
										setActionRefusal(agentMessagesRefusal(error));
									}
									/*
									 * Show what is STORED, never what was sent. A refused save
									 * may still have been applied (or partly applied) by the
									 * runtime (#1928 round 1, R2/S-4), and an answer without a
									 * readable block proves nothing, so either case re-reads
									 * settings. A failed re-read keeps the last block.
									 */
									let stored = echoed;
									if (!stored) {
										try {
											stored =
												(await api.settings(tenantId))?.screening ?? null;
										} catch {
											stored = null;
										}
									}
									if (stored) {
										const block = stored;
										setLoad((current) =>
											current.kind === "ready"
												? {
														...current,
														settings: { ...current.settings, screening: block },
													}
												: current,
										);
									}
									setPending(null);
								}}
							/>
						)}

					<SessionDesignation
						value={sessionValue}
						sessions={sessions}
						pending={pending === "session"}
						disabled={pending !== null}
						onSave={async (next) => {
							setPending("session");
							setActionRefusal(null);
							try {
								await api.localSetting("team_bridge.session", next);
								setSessionValue(next);
								await onRefreshStatus(true);
							} catch (error) {
								setActionRefusal(agentMessagesRefusal(error));
							} finally {
								setPending(null);
							}
						}}
					/>

					{load.allowlist &&
						(agentMessagesSettingsState(status, load.settings) === "C" ||
							agentMessagesSettingsState(status, load.settings) === "D" ||
							agentMessagesSettingsState(status, load.settings) === "F") && (
							<AllowlistEditor
								key={load.allowlist.view.tenant_id ?? "tenant"}
								allowlist={load.allowlist}
								organizationName={
									status.status?.tenants.find(
										(tenant) =>
											tenant.tenant_id === load.allowlist?.allowlist.tenant_id,
									)?.tenant_name
								}
								accountId={loadAccount ?? accountId}
								accountMatches={accountMatches}
								readOnly={
									status.read_only === true &&
									agentMessagesSettingsState(status, load.settings) === "F"
								}
								pending={pending !== null}
								onSaving={(saving) => setPending(saving ? "allowlist" : null)}
								onRefusal={setActionRefusal}
								onSaved={(allowlist) =>
									setLoad((current) =>
										current.kind === "ready"
											? { ...current, allowlist }
											: current,
									)
								}
								api={api}
							/>
						)}
				</>
			)}
		</div>
	);
}

function SettingsSkeleton() {
	return (
		<div className="flex flex-col gap-3" aria-busy="true">
			<Skeleton className="h-5 w-40" />
			<Skeleton className="h-4 w-full max-w-xl" />
			<Skeleton className="h-9 w-36" />
			<Skeleton className="h-4 w-64" />
		</div>
	);
}

/**
 * "N messages are waiting for your chief of staff" (runtime #2777, F8).
 *
 * WHY IT EXISTS. Under consent v1 the runtime holds incoming Team Bridge
 * messages rather than waking a chief of staff the owner has never used, and
 * that hold was silent: messages simply never arrived. One action releases
 * them, and it is SENDING a message in that conversation: #2777 releases the
 * hold only once the session has a real user turn on disk, so opening it
 * alone does nothing (review R1-1). The copy names that action and the button
 * takes the reader to where it happens.
 *
 * WITHOUT A TARGET (design D2) there is no button, and the sentence says
 * where to find the conversation instead of pointing at a control that is not
 * there.
 *
 * WHY IT LOOKS LIKE THIS. It is news, not a fault: the info band grammar
 * (`NOTICE_BAND`, the delegated-cleanup notice's shape) with its border made
 * transparent so the wash alone separates it, per the borderless rule for
 * quiet chrome. The button stays ghost (nothing is broken) but at full `ink`
 * rather than the ghost's muted resting ink (design D3): it is the one remedy
 * on the band, and outlined Pause/Turn off below must not out-shout it.
 * `<output>` is a polite live region, so a hold that appears while Settings is
 * open is announced without interrupting.
 */
const ChiefOfStaffHoldNotice: FC<{ count: number; onMessage?: () => void }> = ({
	count,
	onMessage,
}) => (
	<output className="block" data-agent-messages-hold="open_chief_of_staff">
		<Alert variant="info" className={cn(NOTICE_BAND, "border-transparent")}>
			<div className="flex w-full min-w-0 items-center gap-3">
				<p className="min-w-0 flex-1 text-body-sm text-ink">
					{onMessage
						? t("ui.agentMessages.settings.hold.chief_of_staff", { count })
						: t("ui.agentMessages.settings.hold.chief_of_staff_unlinked", {
								count,
							})}
				</p>
				{onMessage && (
					<Button
						variant="ghost"
						size="sm"
						className="shrink-0 text-ink"
						onClick={onMessage}
					>
						{t("ui.agentMessages.settings.hold.open")}
					</Button>
				)}
			</div>
		</Alert>
	</output>
);

/** The consent block every state that collects consent renders verbatim. */
const ConsentText: FC<{ text: string }> = ({ text }) => (
	<div className="rounded-md border border-hairline bg-sunken p-3">
		<p className="whitespace-pre-wrap text-body-sm text-ink-muted">{text}</p>
	</div>
);

type SettingsStateProps = {
	state: "B" | "C" | "D" | "E" | "F";
	status: AgentMessagesStatus;
	settings: AgentMessagesSettingsResult;
	accountId: string;
	/** False while the section's status belongs to a different account. */
	accountMatches: boolean;
	api: AgentMessagesSettingsApi;
	pending: string | null;
	localEnabled: boolean;
	onActionRefusal: (refusal: AgentMessagesRefusal | null) => void;
	onSettings: (settings: AgentMessagesSettingsResult) => void;
	onLocalEnabled: (enabled: boolean) => void;
	onRefreshStatus: (force?: boolean) => Promise<unknown> | undefined;
	setPending: (pending: string | null) => void;
};

const STATE_TITLE_KEY: Record<SettingsStateProps["state"], WithoutParams> = {
	B: "ui.agentMessages.settings.state.b_title",
	C: "ui.agentMessages.settings.state.c_title",
	D: "ui.agentMessages.settings.state.d_title",
	E: "ui.agentMessages.settings.state.e_title",
	F: "ui.agentMessages.settings.state.f_title",
};
const STATE_BODY_KEY: Record<SettingsStateProps["state"], WithoutParams> = {
	B: "ui.agentMessages.settings.state.b_body",
	C: "ui.agentMessages.settings.state.c_body",
	D: "ui.agentMessages.settings.state.d_body",
	E: "ui.agentMessages.settings.state.e_body",
	F: "ui.agentMessages.settings.state.f_body",
};

/*
 * Copy overrides for the two states whose opt-in wording would be false or
 * would invite an Enable under default-on. B (no endpoint yet) is described as
 * waiting for the automatic set-up, not as "off, turn it on"; E (turned off by
 * the member) points at the explicit path back without the word Enable.
 */
function defaultOnTitleKey(state: SettingsStateProps["state"]): WithoutParams {
	if (state === "B") return "ui.agentMessages.settings.default_on.b_title";
	return STATE_TITLE_KEY[state];
}
function defaultOnBodyKey(state: SettingsStateProps["state"]): WithoutParams {
	if (state === "B") return "ui.agentMessages.settings.default_on.b_body";
	if (state === "E") return "ui.agentMessages.settings.default_on.e_body";
	return STATE_BODY_KEY[state];
}

const SettingsState: FC<SettingsStateProps> = ({
	state,
	status,
	settings,
	accountId,
	accountMatches,
	api,
	pending,
	localEnabled,
	onActionRefusal,
	onSettings,
	onLocalEnabled,
	onRefreshStatus,
	setPending,
}) => {
	const consent = agentMessagesSettingsConsent(status);
	const tenant = settings.settings.tenant_id;
	const disabled = pending !== null || !accountMatches;
	/*
	 * Default-on is in force (runtime #2790): there is nothing to opt INTO, so
	 * this state renders no Enable button, no "enable later" or "off by
	 * default" cue and no consent-collection form for the not-yet-enrolled
	 * state. The way back after a Turn off stays the explicit settings path,
	 * worded "Turn on again" so no control here is named Enable. When the flag
	 * is absent or false (v1 hub, older runtime) every branch below is the
	 * opt-in UI it has always been.
	 */
	const defaultOn = agentMessagesDefaultOnInForce(status);

	async function write(
		next: "active" | "paused" | "disabled",
		extra: { consent_version?: string; consented_via?: "settings" } = {},
	) {
		// The controls are disabled in this state; this is the second gate.
		if (!accountMatches) return null;
		setPending(next);
		onActionRefusal(null);
		try {
			const result = await api.updateSettings({
				expected_account_id: accountId,
				tenant_id: tenant,
				state: next,
				...extra,
			});
			onSettings(result);
			// Under default-on the runtime persists the sticky local opt-out itself
			// once the hub accepts the disable; a second client write would be a
			// second source of truth for the same switch.
			if (next === "disabled" && !defaultOn) {
				// Opting out IS the endpoint's off switch, so the machine-local
				// preference follows it. Pause deliberately does not: "not now" is
				// not "off", and the enrollment stays usable for other machines.
				try {
					await api.localSetting("team_bridge.enabled", false);
					onLocalEnabled(false);
				} catch (error) {
					// The endpoint is already off; say the local preference failed
					// rather than implying the server write did.
					onActionRefusal(agentMessagesRefusal(error));
				}
			}
			return result;
		} catch (error) {
			const refusal = agentMessagesRefusal(error);
			onActionRefusal(refusal);
			if (refusal.code === "consent_version_unknown") {
				// Refresh and re-render; the NEXT click carries the new version.
				await onRefreshStatus(true);
			}
			return null;
		} finally {
			setPending(null);
		}
	}

	async function enable() {
		if (!consent || !accountMatches) return;
		const result = await write("active", {
			consent_version: consent.version,
			consented_via: "settings",
		});
		if (!result) return;
		setPending("local");
		try {
			await api.localSetting("team_bridge.enabled", true);
			onLocalEnabled(true);
			await onRefreshStatus(true);
		} catch (error) {
			onActionRefusal(agentMessagesRefusal(error));
		} finally {
			setPending(null);
		}
	}

	if (state === "F") {
		return (
			<div data-agent-messages-state={state} className="flex flex-col gap-3">
				<div className="rounded-md border border-hairline bg-sunken p-3">
					<p className="text-body-sm text-ink">
						{status.state_note?.trim()
							? status.state_note
							: t("ui.agentMessages.settings.state.turned_off_title")}
					</p>
					<p className="mt-1 text-body-sm text-ink-muted">
						{t("ui.agentMessages.settings.state.turned_off_org")}
					</p>
				</div>
				<p className="text-body-sm text-ink-muted">
					{t("ui.agentMessages.settings.state.read_only")}
				</p>
				<EndpointConsent settings={settings} status={status} readOnly />
				<LocalSwitch
					searchRow="agent-messages.enabled"
					searchTerms="team bridge team_bridge enabled devices"
					value={localEnabled}
					disabled={disabled}
					description={t("ui.agentMessages.settings.local.stays_enrolled")}
					onChange={async (next) => {
						setPending("local");
						onActionRefusal(null);
						try {
							await api.localSetting("team_bridge.enabled", next);
							onLocalEnabled(next);
							await onRefreshStatus(true);
						} catch (error) {
							onActionRefusal(agentMessagesRefusal(error));
						} finally {
							setPending(null);
						}
					}}
				/>
			</div>
		);
	}

	const endpointLabel = settings.endpoint?.label?.trim();
	const consentRecord = settings.endpoint?.consent ?? null;
	const staleConsent = consentRecord !== null && !consentRecord.current;

	return (
		<div data-agent-messages-state={state} className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center gap-2">
				<h3 className="text-heading text-ink">
					{t(defaultOn ? defaultOnTitleKey(state) : STATE_TITLE_KEY[state])}
				</h3>
				{endpointLabel && (
					<span className="text-body-sm text-ink-muted">{endpointLabel}</span>
				)}
			</div>
			<p className="max-w-2xl text-body-sm text-ink-muted">
				{t(defaultOn ? defaultOnBodyKey(state) : STATE_BODY_KEY[state])}
			</p>

			{/* B and E collect consent: the served text is shown EXACTLY. Under
			    default-on B renders nothing here (no opt-in to offer) and E offers
			    the explicit way back without the word Enable. */}
			{defaultOn && state === "E" && (
				<div className="flex flex-col gap-3">
					{consent ? (
						<ConsentText text={consent.text} />
					) : (
						<Alert variant="warning">
							<AlertDescription>
								{t("ui.agentMessages.settings.consent.unavailable")}
							</AlertDescription>
						</Alert>
					)}
					{/* DELIBERATE consent-bearing re-opt-in (operator ruling, review
					    R1-2). After an EXPLICIT opt-out the runtime needs consent again
					    and the member must read the served text before re-enrolling;
					    removing this would strand them with no way back. The "no Enable
					    affordance" rule covers the default-on FIRST-RUN and ENROLLED
					    paths (B, C, D); this is the one control that opts back in. */}
					<div className="flex flex-wrap items-center gap-3">
						<Button
							data-agent-messages-action="turn_on_again"
							data-search-row="agent-messages.enabled"
							data-search-control
							onClick={() => void enable()}
							disabled={disabled || !consent}
						>
							{t("ui.agentMessages.settings.action.turn_on_again")}
						</Button>
					</div>
				</div>
			)}
			{!defaultOn && (state === "B" || state === "E") && (
				<div className="flex flex-col gap-3">
					{consent ? (
						<ConsentText text={consent.text} />
					) : (
						<Alert variant="warning">
							<AlertDescription>
								{t("ui.agentMessages.settings.consent.unavailable")}
							</AlertDescription>
						</Alert>
					)}
					<div className="flex flex-wrap items-center gap-3">
						<Button
							data-agent-messages-action="enable"
							data-search-row="agent-messages.enabled"
							data-search-control
							onClick={() => void enable()}
							disabled={disabled || !consent}
						>
							{state === "B"
								? t("ui.agentMessages.settings.action.enable")
								: t("ui.agentMessages.settings.action.enable_again")}
						</Button>
						<span className="text-meta text-ink-dim">
							{t("ui.agentMessages.settings.off_by_default")}
						</span>
					</div>
				</div>
			)}

			{state === "C" && settings.endpoint && (
				<div className="flex flex-col gap-4">
					<div className="flex flex-wrap gap-2">
						<Button
							data-agent-messages-action="pause"
							variant="secondary"
							disabled={disabled}
							onClick={() => void write("paused")}
						>
							{t("ui.agentMessages.settings.action.pause")}
						</Button>
						<Button
							data-agent-messages-action="turn_off"
							variant="secondary"
							disabled={disabled}
							onClick={() => void write("disabled")}
						>
							{t("ui.agentMessages.settings.action.turn_off")}
						</Button>
					</div>
					<EndpointConsent settings={settings} status={status} />
					{staleConsent && !defaultOn && (
						<ConsentRenewal
							onRenew={() => void enable()}
							disabled={disabled || !consent}
						/>
					)}
					<LocalSwitch
						searchRow="agent-messages.enabled"
						searchTerms="team bridge team_bridge enabled devices"
						value={localEnabled}
						disabled={disabled}
						description={t("ui.agentMessages.settings.local.stays_enrolled")}
						onChange={async (next) => {
							setPending("local");
							onActionRefusal(null);
							try {
								await api.localSetting("team_bridge.enabled", next);
								onLocalEnabled(next);
								await onRefreshStatus(true);
							} catch (error) {
								onActionRefusal(agentMessagesRefusal(error));
							} finally {
								setPending(null);
							}
						}}
					/>
				</div>
			)}

			{state === "D" && settings.endpoint && (
				<div className="flex flex-col gap-4">
					<div className="flex flex-wrap gap-2">
						<Button
							data-agent-messages-action="resume"
							disabled={
								disabled ||
								(settings.settings.consent_required && consent === null)
							}
							onClick={() =>
								void write(
									"active",
									settings.settings.consent_required && consent
										? {
												consent_version: consent.version,
												consented_via: "settings",
											}
										: {},
								)
							}
						>
							{t("ui.agentMessages.settings.action.resume")}
						</Button>
						<Button
							data-agent-messages-action="turn_off"
							variant="secondary"
							disabled={disabled}
							onClick={() => void write("disabled")}
						>
							{t("ui.agentMessages.settings.action.turn_off")}
						</Button>
					</div>
					{settings.settings.consent_required && !consent && (
						<p className="text-body-sm text-ink-muted">
							{t("ui.agentMessages.settings.consent.unavailable")}
						</p>
					)}
					<EndpointConsent settings={settings} status={status} />
					{staleConsent && !defaultOn && (
						<ConsentRenewal
							onRenew={() => void enable()}
							disabled={disabled || !consent}
						/>
					)}
					{/* The machine switch belongs to D too (review R2-2). Paused is
					    an endpoint state; the switch is this machine's preference
					    under it. Without it, a member who turned this machine off
					    while paused had no way to clear the Team Bridge page's
					    `off_local` gate: Resume reactivates the endpoint and leaves
					    the machine off. Same control and write as C. */}
					<LocalSwitch
						searchRow="agent-messages.enabled"
						searchTerms="team bridge team_bridge enabled devices"
						value={localEnabled}
						disabled={disabled}
						description={t("ui.agentMessages.settings.local.stays_enrolled")}
						onChange={async (next) => {
							setPending("local");
							onActionRefusal(null);
							try {
								await api.localSetting("team_bridge.enabled", next);
								onLocalEnabled(next);
								await onRefreshStatus(true);
							} catch (error) {
								onActionRefusal(agentMessagesRefusal(error));
							} finally {
								setPending(null);
							}
						}}
					/>
				</div>
			)}
		</div>
	);
};

const ConsentRenewal: FC<{ onRenew: () => void; disabled: boolean }> = ({
	onRenew,
	disabled,
}) => (
	<Alert variant="warning">
		<AlertDescription>
			{t("ui.agentMessages.settings.consent.renew")}
			<Button
				data-agent-messages-action="enable"
				className="mt-3"
				variant="secondary"
				disabled={disabled}
				onClick={onRenew}
			>
				{t("ui.agentMessages.settings.action.enable_again")}
			</Button>
		</AlertDescription>
	</Alert>
);

/**
 * The label for where consent was collected. The wire value is an open string
 * (a newer runtime may add a spelling), so an unknown one is shown as the
 * runtime sent it rather than as a missing catalogue key. Literal keys keep
 * the catalogue audit and the typed key union honest.
 */
function consentViaLabel(via: string): string {
	switch (via) {
		case "dialog":
			return t("ui.agentMessages.settings.consent.via_dialog");
		case "settings":
			return t("ui.agentMessages.settings.consent.via_settings");
		case "default_on":
			return t("ui.agentMessages.settings.consent.via_default_on");
		default:
			return via;
	}
}

/**
 * The consent/enrollment record in C/D. `readOnly` keeps F's retained record
 * read-only: a kill ends the flow, not the history, and no control may imply
 * the user can renew their way out of an organization's decision.
 */
const EndpointConsent: FC<{
	settings: AgentMessagesSettingsResult;
	status: AgentMessagesStatus;
	readOnly?: boolean;
}> = ({ settings, status, readOnly = false }) => {
	const record = settings.endpoint?.consent ?? null;
	const consent = agentMessagesSettingsConsent(status);
	if (!record) {
		return (
			<p className="text-body-sm text-ink-muted">
				{t("ui.agentMessages.settings.consent.no_record")}
			</p>
		);
	}
	return (
		<div className="flex flex-col gap-3">
			<InfoGrid>
				<InfoItem
					label={t("ui.agentMessages.settings.consent.version")}
					value={record.version}
				/>
				<InfoItem
					label={t("ui.agentMessages.settings.consent.via")}
					value={consentViaLabel(record.consented_via)}
				/>
				<InfoItem
					label={t("ui.agentMessages.settings.consent.at")}
					value={record.consented_at}
				/>
			</InfoGrid>
			{!readOnly && consent && (
				<details>
					<summary className="cursor-pointer text-body-sm text-ink-muted">
						{t("ui.agentMessages.settings.consent.show")}
					</summary>
					<p className="mt-2 whitespace-pre-wrap text-body-sm text-ink-muted">
						{consent.text}
					</p>
				</details>
			)}
		</div>
	);
};

const LocalSwitch: FC<{
	value: boolean;
	disabled: boolean;
	description: string;
	onChange: (next: boolean) => Promise<void> | void;
	/**
	 * Settings search's stable row id, when this switch IS one of the page's
	 * searchable rows. The `team_bridge.enabled` preference is machine-local,
	 * so its only editor is this control — which is why the row has to exist
	 * here for a search result to land on it (review round 1, backend note).
	 */
	searchRow?: string;
	/**
	 * Extra words this row is searchable by, beyond the copy it prints.
	 *
	 * The switch's visible name is "this machine"'s own wording; the SETTING it
	 * edits is `team_bridge.enabled`, and a reader who knows the feature by its
	 * name types "team bridge". The registry's own row for that key is not
	 * indexed (it is promoted to this control), so without terms the feature's
	 * name finds nothing at all (UX round 1, U1).
	 */
	searchTerms?: string;
}> = ({ value, disabled, description, onChange, searchRow, searchTerms }) => {
	const id = useId();
	return (
		<div
			data-search-row={searchRow}
			data-search-control={searchRow ? "" : undefined}
			data-search-terms={searchTerms}
			className="flex items-start justify-between gap-4"
		>
			<div className="min-w-0">
				<p id={id} className="text-body-sm text-ink">
					{t("ui.agentMessages.settings.local.label")}
				</p>
				<p className="mt-0.5 text-meta text-ink-dim">{description}</p>
			</div>
			<Switch
				aria-labelledby={id}
				checked={value}
				disabled={disabled}
				onCheckedChange={(next) => void onChange(next)}
			/>
		</div>
	);
};

/**
 * "Show when I'm typing" (Team Bridge typing indicators, design §7).
 *
 * Sender-side and NOT symmetric: off stops this machine from reporting the
 * user's typing; it does not hide anyone else's indicator (nobody asked for
 * that, and Slack/Discord offer neither). Default on, stored by lop, enforced
 * by both the renderer (`useTeamBridgeShareTypingStore`) and the runtime.
 */
const ShareTypingSwitch: FC<{
	value: boolean;
	pending: boolean;
	disabled: boolean;
	onChange: (next: boolean) => Promise<void> | void;
}> = ({ value, pending, disabled, onChange }) => {
	const id = useId();
	const descriptionId = useId();
	return (
		<div
			data-agent-messages-share-typing=""
			/* A settings-search row like its siblings (design round 1, D3). The
			   terms are search keys, not copy - English identifiers exactly like
			   the machine switch's and the session row's. */
			data-search-row="agent-messages.share-typing"
			data-search-control
			data-search-terms="team bridge team_bridge typing share_typing indicator"
			className="flex items-start justify-between gap-4"
		>
			<div className="min-w-0">
				<p id={id} className="text-body-sm text-ink">
					{t("ui.agentMessages.settings.share_typing.label")}
				</p>
				<p id={descriptionId} className="mt-0.5 text-meta text-ink-dim">
					{t("ui.agentMessages.settings.share_typing.description")}
				</p>
			</div>
			<Switch
				aria-labelledby={id}
				aria-describedby={descriptionId}
				aria-busy={pending || undefined}
				checked={value}
				disabled={disabled}
				onCheckedChange={(next) => void onChange(next)}
			/>
		</div>
	);
};

const SessionDesignation: FC<{
	value: string;
	sessions: readonly { session_id: string; title?: string | null }[];
	pending: boolean;
	disabled: boolean;
	onSave: (value: string) => Promise<void>;
}> = ({ value, sessions, pending, disabled, onSave }) => {
	// Radix mounts its collection even with a closed trigger. The selected
	// title is all that is needed until the first focus (closed typeahead)
	// or pointer open. Keep the complete collection then, including off-page
	// pinned chats, and reuse it when other Settings panels re-render.
	const [engaged, setEngaged] = useState(false);
	const selected = sessions.find((session) => session.session_id === value);
	const known = selected !== undefined;
	const options = useMemo(() => {
		const choices = engaged ? sessions : selected ? [selected] : [];
		return choices.map((session) => (
			<SelectItem key={session.session_id} value={session.session_id}>
				{session.title?.trim() || session.session_id}
			</SelectItem>
		));
	}, [engaged, sessions, selected]);
	return (
		<div
			data-search-row="agent-messages.session"
			data-search-control
			/*
			 * The heading prints this row's own wording; the SETTING behind it is
			 * `team_bridge.session`, and the reader looking for it types the
			 * feature's name. Same reason as the machine switch's terms (UX round
			 * 1, U1).
			 */
			data-search-terms="team bridge team_bridge session"
			className="flex flex-col gap-2"
		>
			<h3 className="text-heading text-ink">
				{t("ui.agentMessages.settings.session.title")}
			</h3>
			<p className="max-w-2xl text-meta text-ink-dim">
				{t("ui.agentMessages.settings.session.help")}
			</p>
			<Select
				value={value === "" ? NO_SESSION : value}
				onOpenChange={(open) => {
					if (open) setEngaged(true);
				}}
				disabled={disabled}
				onValueChange={(next) => void onSave(next === NO_SESSION ? "" : next)}
			>
				<SelectTrigger
					className="w-full max-w-md"
					aria-label={t("ui.agentMessages.settings.session.title")}
					onFocus={() => setEngaged(true)}
				>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value={NO_SESSION}>
						{t("ui.agentMessages.settings.session.none")}
					</SelectItem>
					{options}
					{value !== "" && !known && (
						<SelectItem value={value}>{value}</SelectItem>
					)}
				</SelectContent>
			</Select>
			{value !== "" && !known && (
				<p className="text-meta text-ink-dim">
					{t("ui.agentMessages.settings.session.unavailable")}
				</p>
			)}
			{pending && (
				<p className="text-meta text-ink-dim" aria-live="polite">
					{t("ui.agentMessages.settings.saving")}
				</p>
			)}
		</div>
	);
};

type AllowlistEditorProps = {
	allowlist: AgentMessagesAllowlistResult;
	accountId: string;
	/** The organization's display name, when status carries one. */
	organizationName?: string;
	/** False while the section's status belongs to a different account. */
	accountMatches: boolean;
	/** F's posture: the server admits only safety-increasing edits. */
	readOnly: boolean;
	pending: boolean;
	api: AgentMessagesSettingsApi;
	onSaving: (saving: boolean) => void;
	onRefusal: (refusal: AgentMessagesRefusal | null) => void;
	onSaved: (allowlist: AgentMessagesAllowlistResult) => void;
};

/**
 * What the Reach editor's directory choices can show. `key` is the
 * tenant/account pairing the read belongs to (`allowlistDirectoryKey`).
 */
export type AllowlistDirectoryView =
	| { key: string; state: "loading"; organizationName?: string }
	| { key: string; state: "error"; organizationName?: string }
	| {
			key: string;
			state: "ready";
			directory: TeamBridgeDirectory;
			organizationName?: string;
	  };

/**
 * The organization directory for the Reach editor, read through the section's
 * injected `api` (not the rail's react-query hook: see `agentMessagesApi.directory`).
 *
 * IDENTITY AND STALENESS. The read is keyed by tenant AND account. A settled
 * answer is stored with the key it was asked for and shown only while that key
 * is still current, and the effect's `live` flag drops an answer that lands
 * after the pairing moved — so a slow read for one organization or account can
 * never surface (or be chosen from) under another.
 *
 * NO READ WHILE INELIGIBLE. `enabled` is false whenever the editor itself is
 * not writable for this account (read-only posture, a status that belongs to
 * another account) or the api offers no directory; then nothing is fetched and
 * the form shows only the typed-ID path.
 *
 * RETRY. `retry` re-runs the SAME read for the same key (no new endpoint):
 * it drops the settled answer so the editor says Loading again, then bumps
 * `attempt`, which the effect depends on. A retry racing a pairing change is
 * still guarded by `live` and the key check.
 */
function useAllowlistDirectory(
	read: AgentMessagesSettingsApi["directory"],
	context: { tenantId: string; accountId: string },
	enabled: boolean,
	organizationName: string | undefined,
): { view: AllowlistDirectoryView | null; retry: () => void } {
	const key = allowlistDirectoryKey(context);
	const tenantId = context.tenantId;
	// The latest reader, without making a fresh fake-api object (a story
	// re-creating its api per render) restart the read on every render.
	const reader = useRef(read);
	reader.current = read;
	const available = enabled && Boolean(read);
	const [settled, setSettled] = useState<AllowlistDirectoryView | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		// Read only so the effect re-runs when a retry bumps it.
		void attempt;
		const run = reader.current;
		if (!available || !run) return;
		let live = true;
		run(tenantId).then(
			(directory) => {
				if (live) setSettled({ key, state: "ready", directory });
			},
			() => {
				if (live) setSettled({ key, state: "error" });
			},
		);
		return () => {
			live = false;
		};
		// `key` folds tenant and account together, so either moving re-reads.
	}, [available, key, tenantId, attempt]);
	const retry = () => {
		setSettled(null);
		setAttempt((current) => current + 1);
	};
	if (!available) return { view: null, retry };
	if (settled?.key !== key) {
		return { view: { key, state: "loading", organizationName }, retry };
	}
	return { view: { ...settled, organizationName }, retry };
}

const AllowlistEditor: FC<AllowlistEditorProps> = ({
	allowlist,
	accountId,
	organizationName,
	accountMatches,
	readOnly,
	pending,
	api,
	onSaving,
	onRefusal,
	onSaved,
}) => {
	const [entries, setEntries] = useState<AllowlistDraftEntry[]>(() =>
		allowlistDraft(allowlist.allowlist.entries),
	);
	const [modes, setModes] = useState<Record<AllowlistDirection, AllowlistMode>>(
		() => ({
			send: allowlist.view.directions.send.mode,
			receive: allowlist.view.directions.receive.mode,
		}),
	);
	const disabled = pending || readOnly || !accountMatches;
	// Not gated on `pending`: a save in flight must not discard the roster.
	const { view: directory, retry: retryDirectory } = useAllowlistDirectory(
		api.directory,
		{ tenantId: allowlist.allowlist.tenant_id, accountId },
		!readOnly && accountMatches,
		organizationName,
	);
	const savedSignature = allowlistSignature(
		allowlistReplaceSet(entriesFromWire(allowlist), modesFromView(allowlist)),
	);
	const gate = allowlistSaveGate({
		entries,
		modes,
		savedSignature,
		saving: pending,
	});

	// A local sequence, not a clock: two adds in one tick must not collide on a
	// React key (the clock can repeat within a millisecond).
	const sequence = useRef(0);
	// The form already refuses a duplicate with a message; this is the second
	// gate, so one list can never hold the same kind+id twice (two identical
	// rows would be two Remove buttons for one grant).
	const add = (entry: Omit<AllowlistDraftEntry, "key">) =>
		setEntries((current) =>
			current.some(
				(existing) =>
					existing.direction === entry.direction &&
					existing.effect === entry.effect &&
					existing.kind === entry.kind &&
					existing.id === entry.id,
			)
				? current
				: [
						...current,
						{
							...entry,
							key: `${entry.direction}:${entry.effect}:${sequence.current++}`,
						},
					],
		);
	// Stable per-direction arrays, so each group's memoised "already listed"
	// sets change only when the entries do.
	const receiveEntries = useMemo(
		() => entries.filter((entry) => entry.direction === "receive"),
		[entries],
	);
	const sendEntries = useMemo(
		() => entries.filter((entry) => entry.direction === "send"),
		[entries],
	);
	// Names come from the roster already on screen; no extra read.
	const readyDirectory =
		directory?.state === "ready" ? directory.directory : null;
	const names = useMemo(
		() => (readyDirectory ? allowlistEntryNames(readyDirectory) : null),
		[readyDirectory],
	);
	const remove = (key: string) =>
		setEntries((current) => current.filter((entry) => entry.key !== key));

	const save = async () => {
		// The controls are disabled, so this is the second gate: a read-only or
		// cross-account state must never send a replace-set.
		if (disabled) return;
		onSaving(true);
		onRefusal(null);
		try {
			const result = await api.updateAllowlist({
				expected_account_id: accountId,
				tenant_id: allowlist.allowlist.tenant_id,
				entries: allowlistReplaceSet(entries, modes),
			});
			const wire = allowlistDraft(result.allowlist.entries);
			setEntries(wire);
			setModes({
				send: result.view.directions.send.mode,
				receive: result.view.directions.receive.mode,
			});
			onSaved(result);
		} catch (error) {
			onRefusal(agentMessagesRefusal(error));
		} finally {
			onSaving(false);
		}
	};

	return (
		<div data-agent-messages-allowlist="" className="flex flex-col gap-5">
			<div>
				<h3 className="text-heading text-ink">
					{t("ui.agentMessages.settings.allowlist.title")}
				</h3>
				<p className="mt-1 max-w-2xl text-body-sm text-ink-muted">
					{t("ui.agentMessages.settings.allowlist.description")}
				</p>
				<p
					className="mt-1 max-w-2xl text-meta text-ink-dim"
					data-agent-messages-allow-explainer=""
				>
					{t("ui.agentMessages.settings.allowlist.allow_explainer")}
				</p>
				{directory && (
					<DirectoryNote directory={directory} onRetry={retryDirectory} />
				)}
			</div>

			<DirectionGroup
				direction="receive"
				title={t("ui.agentMessages.settings.allowlist.receive")}
				mode={modes.receive}
				cues={allowlist.view.cues}
				entries={receiveEntries}
				directory={directory}
				names={names}
				disabled={disabled}
				onMode={(mode) =>
					setModes((current) => ({ ...current, receive: mode }))
				}
				onAdd={(entry) => add({ ...entry, direction: "receive" })}
				onRemove={remove}
			/>
			<DirectionGroup
				direction="send"
				title={t("ui.agentMessages.settings.allowlist.send")}
				mode={modes.send}
				cues={allowlist.view.cues}
				entries={sendEntries}
				directory={directory}
				names={names}
				disabled={disabled}
				onMode={(mode) => setModes((current) => ({ ...current, send: mode }))}
				onAdd={(entry) => add({ ...entry, direction: "send" })}
				onRemove={remove}
			/>

			<div className="flex flex-wrap items-center gap-3">
				<Button
					onClick={() => void save()}
					disabled={gate.disabled || disabled}
				>
					<Save size={14} />
					{t("ui.agentMessages.settings.allowlist.save")}
				</Button>
				{gate.disabled && gate.reason === "needs_entry" && (
					<span className="text-meta text-ink-dim">
						{t("ui.agentMessages.settings.allowlist.needs_entry")}
					</span>
				)}
				{gate.disabled && gate.reason === "unchanged" && (
					<span className="text-meta text-ink-dim">
						{t("ui.agentMessages.settings.allowlist.unchanged")}
					</span>
				)}
				{readOnly && (
					<span className="text-meta text-ink-dim">
						{t("ui.agentMessages.settings.allowlist.read_only")}
					</span>
				)}
				{pending && (
					<span className="text-meta text-ink-dim" aria-live="polite">
						{t("ui.agentMessages.settings.saving")}
					</span>
				)}
			</div>
		</div>
	);
};

/** The saved policy as draft rows, WITHOUT the editor's live edits. */
function entriesFromWire(allowlist: AgentMessagesAllowlistResult) {
	return allowlistDraft(allowlist.allowlist.entries);
}

function modesFromView(
	allowlist: AgentMessagesAllowlistResult,
): Record<AllowlistDirection, AllowlistMode> {
	return {
		send: allowlist.view.directions.send.mode,
		receive: allowlist.view.directions.receive.mode,
	};
}

type DirectionGroupProps = {
	direction: AllowlistDirection;
	title: string;
	mode: AllowlistMode;
	cues: AgentMessagesAllowlistResult["view"]["cues"];
	entries: readonly AllowlistDraftEntry[];
	directory: AllowlistDirectoryView | null;
	/** Names for listed ids from the loaded roster; null without one. */
	names: ReadonlyMap<string, AllowlistEntryName> | null;
	disabled: boolean;
	onMode: (mode: AllowlistMode) => void;
	onAdd: (entry: {
		effect: "allow" | "deny";
		kind: AllowlistEntryKind;
		id: string;
	}) => void;
	onRemove: (key: string) => void;
};

const DirectionGroup: FC<DirectionGroupProps> = ({
	direction,
	title,
	mode,
	cues,
	entries,
	directory,
	names,
	disabled,
	onMode,
	onAdd,
	onRemove,
}) => {
	const allowed = entries.filter((entry) => entry.effect === "allow");
	const blocked = entries.filter((entry) => entry.effect === "deny");
	// Memoised so each form's choice list is not rebuilt on every render.
	const [allowedIds, blockedIds] = useMemo(() => {
		const identities = (effect: "allow" | "deny") =>
			new Set(
				entries
					.filter((entry) => entry.effect === effect)
					.map((entry) => allowlistEntryIdentity(entry.kind, entry.id)),
			);
		return [identities("allow"), identities("deny")];
	}, [entries]);
	const nameOf = (entry: AllowlistDraftEntry) =>
		names?.get(allowlistEntryIdentity(entry.kind, entry.id)) ?? null;
	return (
		<fieldset
			data-agent-messages-direction={direction}
			data-agent-messages-level={mode}
			className="flex flex-col gap-3 rounded-md border border-hairline p-3"
		>
			<legend className="px-1 text-body-sm text-ink">{title}</legend>
			<LevelControl mode={mode} disabled={disabled} onMode={onMode} />
			<div className="flex flex-col gap-1 text-meta text-ink-dim">
				{cues.allow_entry_switches_direction_to_listed_only && (
					<p>{t("ui.agentMessages.settings.allowlist.cue_listed_only")}</p>
				)}
				{cues.removing_allow_does_not_stop_open_thread && (
					<p>{t("ui.agentMessages.settings.allowlist.cue_remove")}</p>
				)}
				{cues.deny_stops_pair_both_directions && (
					<p>{t("ui.agentMessages.settings.allowlist.cue_deny")}</p>
				)}
			</div>

			{mode === "listed_only" && (
				<div className="flex flex-col gap-2">
					<p className="text-meta text-ink-dim">
						{t("ui.agentMessages.settings.allowlist.allowed_heading")}
					</p>
					{allowed.length === 0 && (
						<p className="text-body-sm text-ink-muted">
							{t("ui.agentMessages.settings.allowlist.allowed_empty")}
						</p>
					)}
					{allowed.map((entry) => (
						<EntryRow
							key={entry.key}
							entry={entry}
							name={nameOf(entry)}
							disabled={disabled}
							onRemove={() => onRemove(entry.key)}
						/>
					))}
					<AddEntryForm
						label={t("ui.agentMessages.settings.allowlist.add_allowed")}
						directory={directory}
						listed={allowedIds}
						disabled={disabled}
						onAdd={(entry) => onAdd({ ...entry, effect: "allow" })}
					/>
				</div>
			)}

			<div className="flex flex-col gap-2">
				<p className="text-meta text-ink-dim">
					{t("ui.agentMessages.settings.allowlist.blocked_heading")}
				</p>
				{blocked.length === 0 && (
					<p className="text-body-sm text-ink-muted">
						{t("ui.agentMessages.settings.allowlist.blocked_empty")}
					</p>
				)}
				{blocked.map((entry) => (
					<EntryRow
						key={entry.key}
						entry={entry}
						name={nameOf(entry)}
						disabled={disabled}
						onRemove={() => onRemove(entry.key)}
					/>
				))}
				<AddEntryForm
					label={t("ui.agentMessages.settings.allowlist.add_blocked")}
					directory={directory}
					listed={blockedIds}
					// Only a listed-only direction keeps its allow rows (class
					// default drops them on Save), so only there can a block
					// override one (#2014 U11).
					allowed={mode === "listed_only" ? allowedIds : undefined}
					disabled={disabled}
					onAdd={(entry) => onAdd({ ...entry, effect: "deny" })}
				/>
			</div>
		</fieldset>
	);
};

const LevelControl: FC<{
	mode: AllowlistMode;
	disabled: boolean;
	onMode: (mode: AllowlistMode) => void;
}> = ({ mode, disabled, onMode }) => {
	const options: { value: AllowlistMode; label: string }[] = [
		{
			value: "class_default",
			label: t("ui.agentMessages.settings.allowlist.anyone"),
		},
		{
			value: "listed_only",
			label: t("ui.agentMessages.settings.allowlist.listed_only"),
		},
	];
	return (
		/*
		 * The shipped segmented-pair idiom (settings-page UsageInfo): a sunken
		 * well holding ghost Buttons, the pressed one lifted to `surface`. No
		 * new fill or border triple is introduced, so the contrast contract
		 * needs no row for it.
		 */
		<fieldset className="m-0 w-fit border-0 p-0">
			<legend className="sr-only">
				{t("ui.agentMessages.settings.allowlist.level")}
			</legend>
			<div
				data-glass-well=""
				className="flex gap-0.5 rounded-md bg-sunken p-0.5"
			>
				{options.map((option) => (
					<Button
						key={option.value}
						variant="ghost"
						size="sm"
						aria-pressed={mode === option.value}
						disabled={disabled}
						onClick={() => onMode(option.value)}
						className={cn(
							mode === option.value && "bg-surface text-ink hover:bg-surface",
						)}
					>
						{option.label}
					</Button>
				))}
			</div>
		</fieldset>
	);
};

/**
 * One listed entry. With a directory name it reads as the picker did (name,
 * then "Run by <owner>" for an agent) so the pending list says WHO before
 * Save; the full id stays underneath in machine voice because it is the only
 * identity the wire carries and names repeat. Without a name (typed id, id
 * not in the roster, roster unavailable) the id itself is the primary text,
 * exactly as before — never a guessed name.
 */
const EntryRow: FC<{
	entry: AllowlistDraftEntry;
	name: AllowlistEntryName | null;
	disabled: boolean;
	onRemove: () => void;
}> = ({ entry, name, disabled, onRemove }) => {
	const kindLabel =
		entry.kind === "endpoint"
			? t("ui.agentMessages.settings.allowlist.agent_id")
			: t("ui.agentMessages.settings.allowlist.person_id");
	const owner = name?.owner
		? t("ui.agentMessages.settings.allowlist.directory_agent_owner", {
				owner: name.owner,
			})
		: null;
	// Remove is named by what the row SHOWS, so a screen-reader user hears
	// "Remove Helper, Run by Ada Park", not an opaque id.
	// A repeated name also says its id, so two same-name, same-owner agents do
	// not leave two identical "Remove …" controls (#2014 M1).
	const target = name
		? [name.label, owner, name.duplicateLabel && entry.id]
				.filter(Boolean)
				.join(", ")
		: null;
	return (
		<div
			className="flex items-center justify-between gap-3 rounded border border-hairline px-2 py-1"
			data-agent-messages-entry={entry.id}
			data-agent-messages-entry-named={name ? "" : undefined}
		>
			{name ? (
				<div className="flex min-w-0 flex-col">
					<span className="break-words text-body-sm text-ink">
						{name.label}
						{owner && <span className="ms-2 text-ink-dim">{owner}</span>}
					</span>
					<span className="flex min-w-0 items-baseline gap-2 text-meta text-ink-dim">
						<span className="shrink-0">{kindLabel}</span>
						<span className="break-all font-mono">{entry.id}</span>
					</span>
				</div>
			) : (
				<div className="flex min-w-0 items-baseline gap-2">
					<span className="shrink-0 text-meta text-ink-dim">{kindLabel}</span>
					{/* The full id stays visible and selectable: it is the only
					    identity the wire carries, and truncation would make it
					    unverifiable. */}
					<span className="break-all font-mono text-body-sm text-ink">
						{entry.id}
					</span>
				</div>
			)}
			<Button
				variant="secondary"
				size="sm"
				disabled={disabled}
				aria-label={`${t("ui.agentMessages.settings.allowlist.remove")} ${target ?? entry.id}`}
				onClick={onRemove}
			>
				{t("ui.agentMessages.settings.allowlist.remove")}
			</Button>
		</div>
	);
};

/**
 * The roster's state, said ONCE for the whole Reach editor (not under each
 * add form, which repeated it three times). The sentence sits in a polite
 * live region that is mounted before its text changes, so Loading and the
 * failure are announced. Try again sits OUTSIDE the region so the announcement
 * is the sentence alone. Every state keeps the typed-ID path working, and the
 * copy says so.
 */
const DirectoryNote: FC<{
	directory: AllowlistDirectoryView;
	onRetry: () => void;
}> = ({ directory, onRetry }) => {
	const readyDirectory =
		directory.state === "ready" ? directory.directory : null;
	const counts = useMemo(
		() =>
			readyDirectory
				? {
						agents: allowlistDirectoryChoices(readyDirectory, "endpoint")
							.length,
						people: allowlistDirectoryChoices(readyDirectory, "account").length,
					}
				: null,
		[readyDirectory],
	);
	const note =
		directory.state === "loading"
			? t("ui.agentMessages.settings.allowlist.directory_loading")
			: directory.state === "error"
				? t("ui.agentMessages.settings.allowlist.directory_error")
				: counts && counts.agents === 0 && counts.people === 0
					? t("ui.agentMessages.settings.allowlist.directory_empty")
					: counts && counts.agents === 0
						? t("ui.agentMessages.settings.allowlist.directory_empty_agent")
						: null;
	// #2014 UX U10: Try again only renders on error, so a retry used to unmount
	// the focused button during Loading and drop focus to <body>. A pressed
	// retry keeps the button mounted (aria-disabled, so it stays focusable)
	// until the read settles: a second failure leaves focus where it was, and
	// a success moves it to this container, the nearest stable element.
	const [retrying, setRetrying] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	const retryRef = useRef<HTMLButtonElement>(null);
	// Recorded at the press: by the time a success settles, the button has
	// already unmounted and focus is on <body>, so it cannot be read then.
	const retryHadFocus = useRef(false);
	const settled = directory.state !== "loading";
	useEffect(() => {
		if (!retrying || !settled) return;
		const lost =
			document.activeElement === null ||
			document.activeElement === document.body;
		if (directory.state !== "error" && retryHadFocus.current && lost) {
			containerRef.current?.focus();
		}
		retryHadFocus.current = false;
		setRetrying(false);
	}, [retrying, settled, directory.state]);
	const showRetry =
		directory.state === "error" || (retrying && directory.state === "loading");
	return (
		// No margin while silent, so a ready roster leaves no gap; the region
		// itself stays mounted (not display:none) so its next text is announced.
		<div
			ref={containerRef}
			tabIndex={-1}
			className={cn(
				"flex flex-wrap items-center gap-2 outline-none",
				note && "mt-2",
			)}
		>
			{/* <output> carries the implicit polite `status` role. */}
			<output
				className="block text-meta text-ink-dim"
				data-agent-messages-directory-note={directory.state}
			>
				{note}
			</output>
			{showRetry && (
				<Button
					ref={retryRef}
					variant="secondary"
					size="sm"
					data-agent-messages-directory-retry=""
					aria-disabled={directory.state === "loading" ? true : undefined}
					onClick={() => {
						if (directory.state === "loading") return;
						retryHadFocus.current = document.activeElement === retryRef.current;
						setRetrying(true);
						onRetry();
					}}
				>
					{t("ui.common.actions.retry_again")}
				</Button>
			)}
		</div>
	);
};

/**
 * One Add row: an optional directory choice, the typed-ID field, and Add.
 *
 * A directory choice only FILLS the ID field (the full id stays visible and
 * editable) and is remembered with the tenant/account key and kind it was made
 * under. Nothing is granted on choosing: Add still runs the same
 * `allowlistIdentifierError` check, and only the editor's Save writes. Editing
 * the field by hand turns the row back into a plain typed ID. If the held
 * choice's context moves (another kind, organization or account) or its id
 * leaves the directory now on screen, the choice and the id it filled are
 * cleared, and an Add of a choice that went stale is refused — so a pick made
 * under one organization can never be added under another.
 */
const AddEntryForm: FC<{
	label: string;
	directory: AllowlistDirectoryView | null;
	/** `allowlistEntryIdentity`s already in THIS list: not offered, not re-added. */
	listed: ReadonlySet<string>;
	/**
	 * Block form only: identities ALLOWED in this direction. They stay
	 * offered — blocking an allowed entry is legitimate, and core resolves the
	 * pair as `allowed - denied` — but are marked, so the operator knows the
	 * block wins rather than finding out after Save (#2014 U11).
	 */
	allowed?: ReadonlySet<string>;
	disabled: boolean;
	onAdd: (entry: { kind: AllowlistEntryKind; id: string }) => void;
}> = ({ label, directory, listed, allowed, disabled, onAdd }) => {
	const [kind, setKind] = useState<AllowlistEntryKind>("endpoint");
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [selection, setSelection] =
		useState<AllowlistDirectorySelection | null>(null);
	const fieldId = useId();
	const helpId = `${fieldId}-help`;
	// Own useId()s, not `${fieldId}-…` suffixes: the added-strings i18n gate
	// reads a suffix literal as copy, and an opaque id is all aria needs.
	const formLabelId = useId();
	// The organization is shown, not just announced: the operator has to see
	// whose people and agents the list holds. The picker is then named by that
	// visible label plus its own visible text (aria-labelledby), so its
	// accessible name contains what is on screen and speech input that says
	// either "Choose from …" or "Choose an agent" reaches it.
	const pickerLabelId = useId();
	const pickerTriggerId = useId();

	const readyDirectory =
		directory?.state === "ready" ? directory.directory : null;
	// Entries already in this list are not offered again: picking one could
	// only produce a duplicate row (UX round 1, U3).
	const choices = useMemo(
		() =>
			readyDirectory
				? allowlistDirectoryChoices(readyDirectory, kind).filter(
						(choice) => !listed.has(allowlistEntryIdentity(kind, choice.id)),
					)
				: [],
		[readyDirectory, kind, listed],
	);
	const current = directory
		? { key: directory.key, kind, choices }
		: { key: "", kind, choices };
	const selectionLive =
		selection !== null &&
		directory?.state === "ready" &&
		selectionIsCurrent(selection, current);

	// Drop a choice whose context moved, together with the id it filled (a
	// typed id is the operator's own and is left alone). While the directory
	// is loading a held choice cannot be confirmed either way, so it waits.
	const directoryKey = directory?.key ?? "";
	const directoryState = directory?.state ?? "absent";
	useEffect(() => {
		if (!selection) return;
		if (directoryState === "loading" && selection.key === directoryKey) return;
		if (directoryState === "ready" && selectionLive) return;
		setSelection(null);
		setValue((typed) => (typed === selection.id ? "" : typed));
	}, [selection, selectionLive, directoryKey, directoryState]);

	const submit = () => {
		if (selection && !selectionLive) {
			setSelection(null);
			setValue("");
			setError(t("ui.agentMessages.settings.allowlist.directory_stale"));
			return;
		}
		const problem = allowlistIdentifierError(value.trim());
		setError(problem);
		if (problem) return;
		// A typed id can still repeat one already listed; say so instead of
		// silently adding nothing.
		if (listed.has(allowlistEntryIdentity(kind, value.trim()))) {
			setError(t("ui.agentMessages.settings.allowlist.already_listed"));
			return;
		}
		onAdd({ kind, id: value.trim() });
		setValue("");
		setSelection(null);
	};

	const choose = (id: string) => {
		if (!directory || directory.state !== "ready") return;
		setSelection({ key: directory.key, kind, id });
		setValue(id);
		setError(null);
	};

	const organization = directory?.organizationName?.trim();
	const pickerLabel = organization
		? t("ui.agentMessages.settings.allowlist.directory_label", {
				organization,
			})
		: t("ui.agentMessages.settings.allowlist.directory_label_unnamed");
	// Loading, failed and empty are said once for the whole editor
	// (`DirectoryNote`), not here: three copies read as noise (D1/U6).

	return (
		<div className="flex flex-col gap-2">
			<Label id={formLabelId} htmlFor={fieldId}>
				{label}
			</Label>
			{/* items-end: the picker carries its organization label above it, so
			    the row aligns on the controls' baseline, not the column's middle. */}
			<div className="flex flex-wrap items-end gap-2">
				<Select
					value={kind}
					disabled={disabled}
					onValueChange={(next) => {
						// A person's id is not an agent's: a kind switch drops the
						// held choice (the effect above clears the id it filled).
						setKind(next as AllowlistEntryKind);
						setError(null);
					}}
				>
					<SelectTrigger
						className="w-32"
						aria-label={t("ui.agentMessages.settings.allowlist.kind")}
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="endpoint">
							{t("ui.agentMessages.settings.allowlist.kind_agent")}
						</SelectItem>
						<SelectItem value="account">
							{t("ui.agentMessages.settings.allowlist.kind_person")}
						</SelectItem>
					</SelectContent>
				</Select>
				{directory?.state === "ready" && choices.length > 0 && (
					// w-64 = the trigger's width: the organization label wraps
					// inside the column instead of widening it and pushing the
					// ID field away (#2014 design D4).
					<div className="flex w-64 flex-col gap-1">
						<span
							id={pickerLabelId}
							className="text-meta text-ink-dim"
							data-agent-messages-directory-label=""
						>
							{pickerLabel}
						</span>
						<Select
							value={selectionLive && selection ? selection.id : ""}
							disabled={disabled}
							onValueChange={choose}
						>
							<SelectTrigger
								id={pickerTriggerId}
								className="w-64"
								// The form's own label first ("Allow …" / "Block …"): three
								// pickers share the organization label, and without it a
								// screen-reader user could not tell Allow from Block (U5).
								aria-labelledby={`${formLabelId} ${pickerLabelId} ${pickerTriggerId}`}
								data-agent-messages-directory-picker={kind}
							>
								<SelectValue
									placeholder={
										kind === "endpoint"
											? t(
													"ui.agentMessages.settings.allowlist.directory_placeholder_agent",
												)
											: t(
													"ui.agentMessages.settings.allowlist.directory_placeholder_person",
												)
									}
								>
									{/* Closed, the trigger names the choice; the full id is
								    in the ID field beside it, where it can be checked. */}
									{choices.find((choice) => choice.id === selection?.id)?.label}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{choices.map((choice) => {
									const overrides =
										allowed?.has(allowlistEntryIdentity(kind, choice.id)) ??
										false;
									return (
										<SelectItem
											key={choice.id}
											value={choice.id}
											data-agent-messages-directory-choice={choice.id}
											// Radix names an option by aria-labelledby={ItemText},
											// which outranks aria-label in the accessible-name
											// algorithm and reads "HelperRun by …" run together
											// (#2014 U9). Item props spread after Radix's, so this
											// drops it and the label below is what is announced.
											aria-labelledby={undefined}
											// The visual gaps are CSS margins, which leave no
											// space in the computed name ("HelperRun by …"), so
											// the option is named with explicit separators (U5).
											aria-label={[
												choice.label,
												choice.owner &&
													t(
														"ui.agentMessages.settings.allowlist.directory_agent_owner",
														{ owner: choice.owner },
													),
												choice.id,
												choice.duplicateLabel &&
													t(
														"ui.agentMessages.settings.allowlist.directory_same_name",
													),
												overrides &&
													t(
														"ui.agentMessages.settings.allowlist.directory_allowed_overridden",
													),
											]
												.filter(Boolean)
												.join(", ")}
										>
											<span className="flex min-w-0 flex-col">
												<span className="text-ink">
													{choice.label}
													{choice.owner && (
														<span className="ms-2 text-ink-dim">
															{t(
																"ui.agentMessages.settings.allowlist.directory_agent_owner",
																{ owner: choice.owner },
															)}
														</span>
													)}
												</span>
												{/* The id is the identity (names repeat), so every
										    option shows it in full, in machine voice. */}
												<span className="break-all font-mono text-meta text-ink-dim">
													{choice.id}
													{choice.duplicateLabel && (
														<span className="ms-2 font-sans">
															{t(
																"ui.agentMessages.settings.allowlist.directory_same_name",
															)}
														</span>
													)}
													{overrides && (
														<span
															className="ms-2 font-sans"
															data-agent-messages-directory-overrides=""
														>
															{t(
																"ui.agentMessages.settings.allowlist.directory_allowed_overridden",
															)}
														</span>
													)}
												</span>
											</span>
										</SelectItem>
									);
								})}
							</SelectContent>
						</Select>
					</div>
				)}
				<Input
					id={fieldId}
					aria-describedby={helpId}
					className="max-w-xs"
					value={value}
					disabled={disabled}
					placeholder={t("ui.agentMessages.settings.allowlist.identifier")}
					onChange={(event) => {
						setValue(event.target.value);
						// Hand-edited, the field is a typed id again, not a choice.
						if (selection && event.target.value !== selection.id) {
							setSelection(null);
						}
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							submit();
						}
					}}
				/>
				{/* Default (md) size: the same 32px as the kind select, picker and
				    input, so under items-end its top lines up too (D3). */}
				<Button variant="secondary" disabled={disabled} onClick={submit}>
					{t("ui.agentMessages.settings.allowlist.add")}
				</Button>
			</div>
			<p id={helpId} className="text-meta text-ink-dim">
				{kind === "endpoint"
					? t("ui.agentMessages.settings.allowlist.identifier_help_agent")
					: t("ui.agentMessages.settings.allowlist.identifier_help_person")}
			</p>
			{error && <p className="text-meta text-danger">{error}</p>}
		</div>
	);
};

/**
 * The availability latch for the page and rail. Once the section has been
 * observable, a later failed read keeps an error surface on screen; a status
 * this client never observed keeps it absent.
 */
export function useAgentMessagesSettingsAvailability(): AgentMessagesSettingsAvailability {
	const { snapshot } = useAgentMessages();
	const [everVisible, setEverVisible] = useState(false);
	const availability = agentMessagesSettingsAvailability({
		status: snapshot.status,
		refused: snapshot.refusal !== null,
		everVisible,
		checking: snapshot.checking,
	});
	useEffect(() => {
		if (availability !== "absent") setEverVisible(true);
	}, [availability]);
	// Settings mounting is one of §5.1's natural boundaries. The shared model's
	// five-minute floor still applies; this is not a timer.
	useEffect(() => {
		void checkAgentMessagesSurface();
	}, []);
	return availability;
}
