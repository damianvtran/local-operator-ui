import {
	type CloudCapacity,
	type CloudComputeMode,
	CloudRefusal,
	cloudUpstreamSessionId,
} from "@shared/cloud-types";
import {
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

// Reserve one logical icon slot for all actions; margins would shrink the hit area.
const cloudRowInset = "ps-8.5"; // px-2 + size-4 + gap-2.5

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
			aria-label={[view.sentence, view.rateText].filter(Boolean).join(" ")}
			className={cn(
				cloudRowInset,
				"items-start",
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
				className="absolute start-2 mt-0.5 size-4 text-ink-dim"
			/>
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<div className="flex flex-wrap items-center gap-x-2">
					<span className="text-body-sm text-ink">{view.label}</span>
					{view.current ? (
						<Check aria-hidden="true" className="text-ink-dim" />
					) : null}
					{view.rateText ? (
						<span className="ms-auto text-meta text-ink-dim">
							{view.rateText}
						</span>
					) : null}
				</div>
				<span className="text-meta text-ink-muted">{view.status}</span>
			</div>
		</DropdownMenuItem>
	);
};

export const SpeedChoices: FC<{
	radio: boolean;
	value: CloudComputeMode | null;
	capacity: CloudCapacity | null | undefined;
	onSelectMode: (mode: CloudComputeMode) => void;
}> = ({ radio, value, capacity, onSelectMode }) => {
	const locale = useI18nLocale();
	const modes: readonly CloudComputeMode[] = ["cheap", "fast"];
	if (radio) {
		return (
			<DropdownMenuRadioGroup
				value={value ?? ""}
				onValueChange={(next) => {
					if (next === "cheap" || next === "fast") onSelectMode(next);
				}}
			>
				{modes.map((mode) => {
					const rateLabel = capacity
						? cloudModeRateLabel(mode, capacity, locale)
						: null;
					return (
						<DropdownMenuRadioItem
							key={mode}
							value={mode}
							data-cloud-speed={mode}
							disabled={!rateLabel}
							className="items-start py-1.5 [&>span:first-child]:top-2"
						>
							<div className="flex flex-col gap-0.5">
								<span className="text-body-sm text-ink">
									{cloudModeLabel(mode)}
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
				const rateLabel = capacity
					? cloudModeRateLabel(mode, capacity, locale)
					: null;
				return (
					<DropdownMenuItem
						key={mode}
						data-cloud-speed={mode}
						disabled={!rateLabel}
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
	preferredMode: CloudComputeMode | null;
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
	const intentKind = preferredMode
		? cloudSpeedChangeIntent({
				placementKind: placement.kind,
				mode: preferredMode,
				sessionStatus: computeStatus ?? null,
			}).kind
		: "save-default-only";
	const nextWake = intentKind === "patch-next-wake";
	const radio =
		intentKind === "update-draft-mode" ||
		intentKind === "save-default-only" ||
		nextWake;
	return (
		<DropdownMenuSub>
			{!preferredMode ? (
				<DropdownMenuSubTrigger
					data-cloud-speed-sub=""
					data-radient-cloud-row="choose"
					className={cloudRowInset}
				>
					<Cloud
						aria-hidden="true"
						className="absolute start-2 size-4 text-ink-dim"
					/>
					<div className="flex min-w-0 flex-col gap-0.5">
						<span>{t("ui.chat.cloud_session.row.name")}</span>
						<span className="text-meta text-ink-muted">
							{t("ui.chat.cloud_session.settings.compute_label")}
						</span>
					</div>
				</DropdownMenuSubTrigger>
			) : (
				<DropdownMenuSubTrigger
					data-cloud-speed-sub=""
					className={cloudRowInset}
				>
					{nextWake
						? t("ui.chat.cloud_session.compute.next_wake")
						: t("ui.chat.cloud_session.compute.label")}
					{radio && !nextWake ? (
						<span className="flex-1 text-end text-meta text-ink-muted">
							{cloudModeLabel(preferredMode)}
						</span>
					) : null}
				</DropdownMenuSubTrigger>
			)}
			<DropdownMenuPortal>
				<DropdownMenuSubContent className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-72 overflow-y-auto p-1">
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
					<DropdownMenuLabel className="text-meta text-ink-muted">
						{t("ui.chat.cloud_session.tier.billing_note")}
					</DropdownMenuLabel>
				</DropdownMenuSubContent>
			</DropdownMenuPortal>
		</DropdownMenuSub>
	);
};

export const CloudComputeSection: FC<{
	placement: DevicePlacement;
	draftKey?: string;
	sessionId?: string;
	onPrepare?: () => void;
	onOpenRunOnce?: () => void;
	onComposerFocus?: () => void;
	onRequestSignIn: () => void;
}> = ({
	placement,
	draftKey,
	sessionId,
	onPrepare,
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
	const capacity = capacityQuery.quote;
	const capacityErr = capacityQuery.error as unknown;
	const errorStatus =
		capacityQuery.isError && !capacity
			? capacityErr instanceof CloudRefusal && capacityErr.status
				? capacityErr.status
				: 503
			: null;

	const preferredMode =
		placement.kind === "cloud-draft"
			? placement.mode
			: placement.kind === "cloud"
				? (liveComputeMode ?? "cheap")
				: preferredCloudMode;

	const view = useMemo(
		() =>
			radientCloudRowView({
				signedIn: isAuthenticated,
				capacity,
				pending: capacityQuery.isPending || capacityQuery.isFetching,
				errorStatus,
				placementKind: placement.kind,
				preferredMode,
				locale,
			}),
		[
			isAuthenticated,
			capacity,
			capacityQuery.isPending,
			capacityQuery.isFetching,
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
				if (!preferredMode) return;
				event.preventDefault();
				const st = useCanonicalSessionsStore.getState();
				const key = draftKey ?? st.stageDraft(undefined, true);
				st.setDraftComputeTarget(key, {
					kind: "cloud",
					mode: preferredMode,
				});
				handOff.handOff(() => onComposerFocus?.());
				handOff.close();
				break;
			}
			case "new-draft":
				event.preventDefault();
				if (preferredMode) openNewCloudDraft(preferredMode);
				break;
			default:
				// Current live cloud row: keep menu open for the speed submenu.
				event.preventDefault();
		}
	};

	const onChooseSpeed = (mode: CloudComputeMode) => {
		if (!preferredMode) {
			// When the device preference has no owner the Cloud row is itself a
			// chooser. Selecting a quoted tier stages a draft, never a paid start.
			const st = useCanonicalSessionsStore.getState();
			st.setPreferredCloudMode(mode);
			if (placement.kind === "draft" && draftKey) {
				st.setDraftComputeTarget(draftKey, { kind: "cloud", mode });
				handOff.handOff(() => onComposerFocus?.());
				handOff.close();
			} else openNewCloudDraft(mode);
			return;
		}
		const intent = cloudSpeedChangeIntent({
			placementKind: placement.kind,
			mode,
			sessionStatus: computeStatus ?? null,
		});
		switch (intent.kind) {
			case "update-draft-mode":
				if (draftKey) {
					const st = useCanonicalSessionsStore.getState();
					st.setDraftComputeTarget(draftKey, { kind: "cloud", mode });
					st.setPreferredCloudMode(mode);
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
	const choosing = !preferredMode && view.showSpeedSubmenu && !!capacity;

	return (
		<>
			<DropdownMenuSeparator />
			{!choosing ? (
				<CloudComputeRow
					view={draft?.cloudPreparation ? { ...view, disabled: true } : view}
					onSelect={onRowSelect}
				/>
			) : null}
			{!draft?.cloudPreparation &&
			view.showSpeedSubmenu &&
			(preferredMode || choosing) ? (
				<CloudComputeSpeedSub
					placement={placement}
					preferredMode={preferredMode}
					capacity={capacity}
					computeStatus={computeStatus ?? null}
					liveComputeMode={liveComputeMode}
					onChoose={onChooseSpeed}
				/>
			) : null}
			{onPrepare && isAuthenticated ? (
				<DropdownMenuItem
					data-cloud-prepare=""
					className={cloudRowInset}
					onSelect={(event) => {
						event.preventDefault();
						handOff.handOff(onPrepare);
						handOff.close();
					}}
				>
					{t("ui.chat.cloud_prepare.menu")}
				</DropdownMenuItem>
			) : null}
			{onOpenRunOnce && isAuthenticated ? (
				<DropdownMenuItem
					data-radient-run-once=""
					className={cn(cloudRowInset, "text-ink-muted")}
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
