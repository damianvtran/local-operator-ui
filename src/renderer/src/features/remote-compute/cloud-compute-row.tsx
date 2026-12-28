import {
	type CloudCapacity,
	type CloudComputeMode,
	CloudRefusal,
	cloudUpstreamSessionId,
} from "@shared/cloud-types";
import {
	Badge,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuPortal,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
} from "@shared/components/ui";
import { useRadientAuth } from "@shared/hooks/use-radient-auth";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { Check, Cloud } from "lucide-react";
import { type FC, useCallback, useContext, useMemo } from "react";
import { UNSAFE_NavigationContext } from "react-router-dom";
import type { DevicePlacement } from "../chat/device/chat-device-model";
import { useMenuHandOff } from "../chat/device/menu-handoff";
import {
	cloudModeLabel,
	cloudModeRateLabel,
	cloudSpeedChangeIntent,
	isSleepLikeStatus,
	radientCloudRowView,
} from "./cloud-compute-model";
import type { CloudRowView } from "./cloud-compute-model";
import {
	useCloudCapacity,
	useCloudSwitchComputeMode,
} from "./remote-compute-store";

/**
 * Cloud controls mount on device/composer surfaces that also render outside a
 * Router in isolated frames and Storybook. Reading the v6 navigation context
 * directly keeps `push` identical inside DesktopNavigationRouter without
 * `useNavigate()` throwing outside it.
 */
function useCloudRoutePush(): (to: string) => void {
	const routing = useContext(UNSAFE_NavigationContext);
	return useCallback(
		(to: string) => {
			routing?.navigator.push(to);
		},
		[routing],
	);
}

export const CloudComputeRow: FC<{
	view: CloudRowView;
	onSelect: (event: Event) => void;
}> = ({ view, onSelect }) => {
	if (!view.visible) return null;
	return (
		<DropdownMenuItem
			data-radient-cloud-row={view.kind}
			aria-disabled={view.disabled || undefined}
			aria-busy={view.ariaBusy || undefined}
			aria-label={view.sentence}
			className={cn(
				"flex items-start gap-2.5 py-1.5",
				view.disabled
					? "cursor-not-allowed text-ink-muted focus:bg-transparent"
					: "",
			)}
			onSelect={(event) => {
				if (view.disabled) {
					event.preventDefault();
					return;
				}
				onSelect(event);
			}}
		>
			<Cloud
				aria-hidden="true"
				className="mt-0.5 size-4 shrink-0 text-ink-dim"
			/>
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="truncate text-body-sm text-ink">{view.label}</span>
				<span className="truncate text-meta text-ink-muted">{view.status}</span>
			</div>
			{view.current ? (
				<Check
					aria-hidden="true"
					className="ms-auto mt-0.5 size-3.5 shrink-0 text-ink-dim"
				/>
			) : view.rateText ? (
				<span className="ms-auto mt-0.5 shrink-0 text-meta text-ink-dim">
					{view.rateText}
				</span>
			) : null}
		</DropdownMenuItem>
	);
};

export const SpeedChoices: FC<{
	radio: boolean;
	value: CloudComputeMode;
	capacity: CloudCapacity | null | undefined;
	onSelectMode: (mode: CloudComputeMode) => void;
}> = ({ radio, value, capacity, onSelectMode }) => {
	const modes: readonly CloudComputeMode[] = ["cheap", "fast"];
	if (radio) {
		return (
			<DropdownMenuRadioGroup
				value={value}
				onValueChange={(next) => {
					if (next === "cheap" || next === "fast") onSelectMode(next);
				}}
			>
				{modes.map((mode) => {
					const rateLabel = cloudModeRateLabel(mode, capacity);
					return (
						<DropdownMenuRadioItem
							key={mode}
							value={mode}
							data-cloud-speed={mode}
							className="items-start py-1.5 [&>span:first-child]:top-2"
						>
							<div className="flex flex-col gap-0.5">
								<span className="flex items-center gap-2 text-body-sm text-ink">
									{cloudModeLabel(mode)}
									{mode === "cheap" ? (
										<Badge variant="neutral" className="text-meta-sm">
											{t("ui.chat.cloud_session.tier.recommended")}
										</Badge>
									) : null}
								</span>
								{rateLabel ? (
									<span className="text-meta text-ink-muted">{rateLabel}</span>
								) : null}
							</div>
						</DropdownMenuRadioItem>
					);
				})}
			</DropdownMenuRadioGroup>
		);
	}
	return (
		<>
			{modes.map((mode) => {
				const rateLabel = cloudModeRateLabel(mode, capacity);
				return (
					<DropdownMenuItem
						key={mode}
						data-cloud-speed={mode}
						className="flex-col items-start gap-0.5 py-1.5"
						onSelect={() => onSelectMode(mode)}
					>
						<span className="text-body-sm text-ink">
							{t("ui.chat.cloud_session.compute.new_chat", {
								speed: cloudModeLabel(mode),
							})}
						</span>
						{rateLabel ? (
							<span className="text-meta text-ink-muted">{rateLabel}</span>
						) : null}
					</DropdownMenuItem>
				);
			})}
		</>
	);
};

export const CloudComputeSpeedSub: FC<{
	placement: DevicePlacement;
	preferredMode: CloudComputeMode;
	capacity: CloudCapacity | null | undefined;
	computeStatus?: string | null;
	liveComputeMode?: CloudComputeMode;
	onChoose: (mode: CloudComputeMode) => void;
}> = ({
	placement,
	preferredMode,
	capacity,
	computeStatus,
	liveComputeMode,
	onChoose,
}) => {
	const intentKind = cloudSpeedChangeIntent({
		placementKind: placement.kind,
		mode: preferredMode,
		sessionStatus: computeStatus ?? null,
	}).kind;
	const nextWake = intentKind === "patch-next-wake";
	const radio =
		intentKind === "update-draft-mode" ||
		intentKind === "save-default-only" ||
		nextWake;
	return (
		<DropdownMenuSub>
			<DropdownMenuSubTrigger
				data-cloud-speed-sub=""
				className="ms-4 flex items-center text-body-sm text-ink"
			>
				{nextWake
					? t("ui.chat.cloud_session.compute.next_wake")
					: t("ui.chat.cloud_session.compute.label")}
			</DropdownMenuSubTrigger>
			<DropdownMenuPortal>
				<DropdownMenuSubContent className="w-64 p-1">
					<DropdownMenuLabel className="text-meta text-ink-dim">
						{nextWake
							? t("ui.chat.cloud_session.compute.next_wake")
							: t("ui.chat.cloud_session.compute.label")}
					</DropdownMenuLabel>
					<SpeedChoices
						radio={radio}
						value={nextWake ? (liveComputeMode ?? "cheap") : preferredMode}
						capacity={capacity}
						onSelectMode={onChoose}
					/>
					{intentKind === "save-default-only" ? (
						<DropdownMenuLabel className="text-meta text-ink-dim">
							{t("ui.chat.cloud_session.compute.default_hint")}
						</DropdownMenuLabel>
					) : null}
				</DropdownMenuSubContent>
			</DropdownMenuPortal>
		</DropdownMenuSub>
	);
};

export const CloudComputeSection: FC<{
	placement: DevicePlacement;
	draftKey?: string;
	sessionId?: string;
	onOpenRunOnce?: () => void;
	onComposerFocus?: () => void;
	onRequestSignIn: () => void;
}> = ({
	placement,
	draftKey,
	sessionId,
	onOpenRunOnce,
	onComposerFocus,
	onRequestSignIn,
}) => {
	const navigate = useCloudRoutePush();
	const handOff = useMenuHandOff();
	const locale = useI18nLocale();
	const { isAuthenticated } = useRadientAuth();
	const preferredCloudMode = useCanonicalSessionsStore(
		(s) => s.preferredCloudMode,
	);
	const draft = useCanonicalSessionsStore((s) =>
		draftKey ? s.drafts[draftKey] : undefined,
	);
	const row = useCanonicalSessionsStore((s) =>
		sessionId
			? s.sessions.find((candidate) => candidate.session_id === sessionId)
			: undefined,
	);
	const summary = useCanonicalSessionsStore((s) =>
		sessionId ? s.cloudSummaries[sessionId] : undefined,
	);
	const computeStatus = summary?.status ?? row?.cloud_status ?? undefined;
	const liveComputeMode =
		summary?.computeMode ?? row?.cloud_compute_mode ?? undefined;

	const cloudWanted = isAuthenticated || placement.kind === "cloud";
	const capacityQuery = useCloudCapacity(cloudWanted);
	const switchMode = useCloudSwitchComputeMode();
	const capacity = capacityQuery.data ?? null;
	const capacityErr = capacityQuery.error as unknown;
	const errorStatus =
		capacityQuery.isError && !capacity
			? capacityErr instanceof CloudRefusal && capacityErr.status
				? capacityErr.status
				: 503
			: null;

	const preferredMode: CloudComputeMode =
		placement.kind === "cloud-draft"
			? placement.mode
			: placement.kind === "cloud"
				? (liveComputeMode ?? preferredCloudMode)
				: preferredCloudMode;

	const view = useMemo(
		() =>
			radientCloudRowView({
				signedIn: isAuthenticated,
				capacity,
				pending: capacityQuery.isPending,
				errorStatus,
				placementKind: placement.kind,
				preferredMode,
				locale,
			}),
		[
			isAuthenticated,
			capacity,
			capacityQuery.isPending,
			errorStatus,
			placement.kind,
			preferredMode,
			locale,
		],
	);

	const openNewCloudDraft = (mode: CloudComputeMode) => {
		const st = useCanonicalSessionsStore.getState();
		const key = st.stageDraft(draft?.target ?? undefined, true);
		st.setDraftComputeTarget(key, { kind: "cloud", mode });
		navigate("/chat");
		handOff.handOff(() => onComposerFocus?.());
		handOff.close();
	};

	const onRowSelect = (event: Event) => {
		switch (view.action) {
			case "sign-in":
				event.preventDefault();
				handOff.handOff(onRequestSignIn);
				handOff.close();
				break;
			case "retry":
				event.preventDefault();
				void capacityQuery.refetch();
				break;
			case "pick-draft": {
				event.preventDefault();
				const st = useCanonicalSessionsStore.getState();
				const key = draftKey ?? st.stageDraft(undefined, true);
				st.setDraftComputeTarget(key, {
					kind: "cloud",
					mode: preferredCloudMode,
				});
				handOff.handOff(() => onComposerFocus?.());
				handOff.close();
				break;
			}
			case "new-draft":
				event.preventDefault();
				openNewCloudDraft(preferredCloudMode);
				break;
			default:
				// Current live cloud row: keep menu open for the speed submenu.
				event.preventDefault();
		}
	};

	const onChooseSpeed = (mode: CloudComputeMode) => {
		const intent = cloudSpeedChangeIntent({
			placementKind: placement.kind,
			mode,
			sessionStatus: computeStatus ?? null,
		});
		switch (intent.kind) {
			case "update-draft-mode":
				if (draftKey) {
					useCanonicalSessionsStore
						.getState()
						.setDraftComputeTarget(draftKey, { kind: "cloud", mode });
				}
				break;
			case "save-default-only":
				useCanonicalSessionsStore.getState().setPreferredCloudMode(mode);
				break;
			case "patch-next-wake": {
				const upstream = sessionId ? cloudUpstreamSessionId(sessionId) : null;
				if (upstream) {
					switchMode.mutate({
						sessionId: upstream,
						targetMode: mode,
						currentStatus: computeStatus ?? null,
						wakeNow: false,
					});
				}
				break;
			}
			case "open-new-draft":
				openNewCloudDraft(mode);
				break;
		}
	};

	if (!view.visible) return null;

	return (
		<>
			<DropdownMenuSeparator />
			<CloudComputeRow view={view} onSelect={onRowSelect} />
			{view.showSpeedSubmenu ? (
				<CloudComputeSpeedSub
					placement={placement}
					preferredMode={preferredMode}
					capacity={capacity}
					computeStatus={computeStatus ?? null}
					liveComputeMode={liveComputeMode}
					onChoose={onChooseSpeed}
				/>
			) : null}
			{onOpenRunOnce && isAuthenticated ? (
				<DropdownMenuItem
					data-radient-run-once=""
					className="pl-[30px] text-meta text-ink-muted"
					onSelect={(event) => {
						event.preventDefault();
						handOff.handOff(() => onOpenRunOnce());
						handOff.close();
					}}
				>
					{t("ui.chat.cloud_session.row.run_once")}
				</DropdownMenuItem>
			) : null}
		</>
	);
};

export const CloudRowContextActions: FC<{
	row: {
		cloud_session_id?: string;
		cloud_status?: string;
		cloud_compute_mode?: CloudComputeMode;
		updated_at?: number | null;
		session_id: string;
	};
}> = ({ row }) => {
	const navigate = useCloudRoutePush();
	const switchMode = useCloudSwitchComputeMode();
	const status = row.cloud_status ?? "running";
	const nextWake = isSleepLikeStatus(status);
	const upstream = cloudUpstreamSessionId(row);

	const openDraft = (mode: CloudComputeMode) => {
		const st = useCanonicalSessionsStore.getState();
		const key = st.stageDraft(undefined, true);
		st.setDraftComputeTarget(key, { kind: "cloud", mode });
		navigate("/chat");
	};

	return (
		<DropdownMenuSub>
			<DropdownMenuSubTrigger data-cloud-row-compute="">
				{nextWake
					? t("ui.chat.cloud_session.compute.next_wake")
					: t("ui.chat.cloud_session.compute.label")}
			</DropdownMenuSubTrigger>
			<DropdownMenuPortal>
				<DropdownMenuSubContent className="w-64 p-1">
					{nextWake ? (
						<DropdownMenuRadioGroup
							value={row.cloud_compute_mode ?? "cheap"}
							onValueChange={(next) => {
								if (!upstream || (next !== "cheap" && next !== "fast")) return;
								switchMode.mutate({
									sessionId: upstream,
									targetMode: next,
									currentStatus: status,
									wakeNow: false,
								});
							}}
						>
							{(["cheap", "fast"] as const).map((mode) => (
								<DropdownMenuRadioItem
									key={mode}
									value={mode}
									data-cloud-next-mode={mode}
								>
									{cloudModeLabel(mode)}
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
					) : (
						(["cheap", "fast"] as const).map((mode) => (
							<DropdownMenuItem
								key={mode}
								data-cloud-new-chat={mode}
								onSelect={() => openDraft(mode)}
							>
								{t("ui.chat.cloud_session.compute.new_chat", {
									speed: cloudModeLabel(mode),
								})}
							</DropdownMenuItem>
						))
					)}
				</DropdownMenuSubContent>
			</DropdownMenuPortal>
		</DropdownMenuSub>
	);
};
