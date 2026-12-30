import { Badge, Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { FC } from "react";
import {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type ComputerApproveAndGuideResponse,
	type ComputerCompanionStatus,
	type ComputerPermissionHandoffReason,
	type ComputerPermissionName,
	type ComputerPermissionsSnapshot,
	type PermissionResolutionOptions,
	permissionSatisfied,
	resolvePermissionState,
	sanitizeComputerPermissionHandoffDetails,
} from "../../../../../shared/computer-use";
import { rendererPlatform } from "../../../mini-view/renderer-platform";

const VALID_PERMISSIONS = new Set<ComputerPermissionName>([
	"accessibility",
	"screen_recording",
	"microphone",
	"input",
	"device_control",
]);

/**
 * Permissions that support the macOS System Settings drag-and-drop list.
 * Microphone uses the native standalone prompt on macOS, and Windows/Linux
 * do not have a macOS drag target.
 */
const MACOS_DRAG_PERMISSIONS = new Set<ComputerPermissionName>([
	"accessibility",
	"screen_recording",
	"input",
	"device_control",
]);

const LIVE_PERMISSION_POLL_MS = 1_500;

type CardWaitingState = "idle" | "waiting-guide" | "guide-unavailable";

function normalizeCardPlatform(raw: string | null | undefined): string {
	if (raw === "mac" || raw === "darwin") return "darwin";
	if (raw === "win" || raw === "win32") return "win32";
	return "linux";
}

/** Whether the current OS + permission supports macOS Drag-to-Settings guidance. */
export function supportsDragToSettingsGuide(
	platform: string | null | undefined,
	permission: ComputerPermissionName | null | undefined,
): boolean {
	if (!permission) return false;
	return (
		normalizeCardPlatform(platform) === "darwin" &&
		MACOS_DRAG_PERMISSIONS.has(permission)
	);
}

export interface ComputerPermissionHandoffPayload {
	kind?: "computer_permission_required";
	reason?: ComputerPermissionHandoffReason;
	appId?: string | null;
	appName?: string | null;
	actionLabel?: string | null;
	taskLabel?: string | null;
	sessionId?: string | null;
	requiredPermissions?: ComputerPermissionName[];
	missingPermissions?: ComputerPermissionName[];
}

export interface ComputerPermissionHandoffCardProps {
	actionLabel?: string | null;
	taskLabel?: string | null;
	reason?: ComputerPermissionHandoffReason;
	platform?: string | null;
	requiredPermissions?: ComputerPermissionName[];
	initialMissingPermissions?: ComputerPermissionName[];
	className?: string;
	onReady?: () => void;
	embedded?: boolean;
	paused?: boolean;
}

export function normalizeRequiredPermissions(
	required?: readonly string[] | null,
): ComputerPermissionName[] {
	const result: ComputerPermissionName[] = [];
	if (Array.isArray(required)) {
		for (const item of required) {
			if (
				typeof item === "string" &&
				VALID_PERMISSIONS.has(item as ComputerPermissionName) &&
				!result.includes(item as ComputerPermissionName)
			) {
				result.push(item as ComputerPermissionName);
			}
		}
	}
	return result.length > 0 ? result : ["accessibility"];
}

export function computeMissingPermissions(
	required: readonly ComputerPermissionName[],
	permissions: Partial<ComputerPermissionsSnapshot> | null | undefined,
	options: PermissionResolutionOptions = {},
): ComputerPermissionName[] {
	if (!permissions) return [...required];
	return required.filter(
		(perm) => !permissionSatisfied(perm, permissions, options),
	);
}

/**
 * Parse a backend `computer` tool `details.permission_handoff` payload
 * (`kind === "computer_permission_required"`, `reason === "os_permission_missing"`)
 * into typed renderer props using the shared bounded receipt validator.
 */
export function extractComputerPermissionHandoff(
	details: unknown,
): ComputerPermissionHandoffPayload | null {
	if (!details || typeof details !== "object" || Array.isArray(details)) {
		return null;
	}
	const container = details as Record<string, unknown>;
	const sanitized =
		container.permission_handoff !== undefined
			? sanitizeComputerPermissionHandoffDetails(container)
			: container.kind === "computer_permission_required"
				? sanitizeComputerPermissionHandoffDetails({
						permission_handoff: container,
					})
				: null;
	if (!sanitized) return null;
	const raw = sanitized.permission_handoff;
	const rawMissing = raw.missing_permissions;
	const rawRequired = raw.required_permissions ?? [];
	const requiredPermissions = normalizeRequiredPermissions(
		rawRequired.length > 0 ? rawRequired : rawMissing,
	);
	return {
		kind: "computer_permission_required",
		reason: raw.reason,
		appId: raw.app_id ?? null,
		appName: raw.app_name ?? null,
		actionLabel: raw.action_label ?? null,
		taskLabel: raw.task_label ?? null,
		sessionId: raw.session_id ?? null,
		requiredPermissions,
		missingPermissions:
			rawMissing.length > 0 ? rawMissing : requiredPermissions,
	};
}

export function localizedPermissionName(
	permission: ComputerPermissionName,
	deviceControlPane = false,
): string {
	switch (permission) {
		case "accessibility":
			return deviceControlPane
				? t("ui.computer.permissions.name.device_control")
				: t("ui.computer.permissions.name.accessibility");
		case "screen_recording":
			return t("ui.computer.permissions.name.screen_recording");
		case "microphone":
			return t("ui.computer.permissions.name.microphone");
		case "input":
			return t("ui.computer.permissions.name.input");
		case "device_control":
			return t("ui.computer.permissions.name.device_control");
	}
}

export function resolvePermissionCardError(
	res: ComputerApproveAndGuideResponse,
): string | null {
	if (res.status === 403 || res.errorCode === "hard_denied_surface") {
		return t("ui.computer.permissions.error_hard_denied");
	}
	if (
		res.errorCode === "guide_failed" ||
		res.errorCode === "companion_unavailable"
	) {
		return t("ui.computer.permissions.error_guide_failed");
	}
	if (
		res.errorCode === "backend_unavailable" ||
		res.errorCode === "backend_unreachable" ||
		res.errorCode === "invalid_backend_response" ||
		(typeof res.status === "number" && res.status >= 500)
	) {
		return t("ui.computer.permissions.error_unavailable");
	}
	if (res.errorCode || (typeof res.status === "number" && res.status >= 400)) {
		return t("ui.computer.permissions.error_generic");
	}
	return null;
}

/**
 * OS Settings Permissions setup card for Local Operator Computer.
 *
 * Blanket access model: once the user grants OS permissions to Local Operator
 * Computer, agents can observe and act across apps on the computer (excluding
 * user-blocked apps in Settings -> Computer and built-in protected security
 * surfaces). No per-app approvals exist.
 *
 * Honors `guideOpened` and platform drag support, clears stale errors on retry
 * and Ready, wraps cleanly in narrow panes, and announces waiting -> ready
 * transitions via `aria-live="polite"`.
 */
export const ComputerPermissionHandoffCard: FC<
	ComputerPermissionHandoffCardProps
> = ({
	actionLabel = null,
	taskLabel = null,
	platform: platformProp = null,
	requiredPermissions: requiredProp,
	initialMissingPermissions,
	className,
	onReady,
	embedded = false,
	paused = false,
}) => {
	useI18nLocale();
	const [settingUpScreenshots, setSettingUpScreenshots] = useState(false);
	const requiredPermissions = useMemo(
		() =>
			normalizeRequiredPermissions(
				settingUpScreenshots
					? ["accessibility", "screen_recording"]
					: requiredProp,
			),
		[requiredProp, settingUpScreenshots],
	);
	const contextLabel = actionLabel?.trim() || taskLabel?.trim() || null;

	const [permissions, setPermissions] =
		useState<Partial<ComputerPermissionsSnapshot> | null>(null);
	const [statusPlatform, setStatusPlatform] = useState<string>(() =>
		normalizeCardPlatform(platformProp ?? rendererPlatform()),
	);
	const [hasRepairGuide, setHasRepairGuide] = useState(false);
	const repairHintId = useId();
	const [waitingState, setWaitingState] = useState<CardWaitingState>("idle");
	const [submitting, setSubmitting] = useState(false);
	const [reopening, setReopening] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const readyNotifiedRef = useRef(false);

	const effectivePlatform = platformProp
		? normalizeCardPlatform(platformProp)
		: statusPlatform;

	const deviceControlPane =
		effectivePlatform === "darwin" &&
		globalThis.window?.api?.computer?.usesDeviceControlPane === true;
	// macOS 27.3+: the Accessibility grant alone is not enough; the all-applications
	// `device_control` grant governs synthetic input (and is what the companion gates on).
	const deviceControlRequired =
		effectivePlatform === "darwin" &&
		globalThis.window?.api?.computer?.requiresDeviceControlGrant === true;

	const missingPermissions = useMemo(() => {
		if (permissions) {
			return computeMissingPermissions(requiredPermissions, permissions, {
				deviceControlRequired,
			});
		}
		if (Array.isArray(initialMissingPermissions)) {
			return initialMissingPermissions;
		}
		return requiredPermissions;
	}, [
		deviceControlRequired,
		initialMissingPermissions,
		permissions,
		requiredPermissions,
	]);

	const isReady = missingPermissions.length === 0;
	const firstMissing = missingPermissions[0] ?? null;
	const isWaiting = waitingState !== "idle";

	const applyStatusSnapshot = useCallback(
		(status: ComputerCompanionStatus | null | undefined) => {
			// Only the live helper knows whether its native guide offers repair.
			// Never infer support from the OS, the desktop version or a tool receipt.
			setHasRepairGuide(
				status?.running === true &&
					status.available &&
					normalizeCardPlatform(status.platform) === "darwin" &&
					resolvePermissionState("accessibility", status.permissions, {
						deviceControlRequired:
							globalThis.window?.api?.computer?.requiresDeviceControlGrant ===
							true,
					}) === "denied" &&
					Array.isArray(status.capabilities) &&
					status.capabilities.includes("accessibility_repair"),
			);
			if (!status) return;
			if (status.platform && !platformProp) {
				setStatusPlatform(normalizeCardPlatform(status.platform));
			}
			if (status.permissions) {
				setPermissions(status.permissions);
			}
		},
		[platformProp],
	);

	// Initial companion status fetch + live subscription via `onStatus` / `onStatusChanged`.
	useEffect(() => {
		const api = window.api?.computer;
		if (!api) return;
		let cancelled = false;
		void api
			.getStatus()
			.then((status) => {
				if (!cancelled) applyStatusSnapshot(status);
			})
			.catch(() => {});
		const subscribe = api.onStatus ?? api.onStatusChanged;
		const unsubscribe = subscribe?.((status) => {
			if (!cancelled) applyStatusSnapshot(status);
		});
		return () => {
			cancelled = true;
			unsubscribe?.();
		};
	}, [applyStatusSnapshot]);

	// While waiting for OS permission grant (even if the settings guide had to
	// be opened manually), poll status cleanly until all required permissions flip.
	useEffect(() => {
		if (!isWaiting || missingPermissions.length === 0) return;
		const api = window.api?.computer;
		if (!api) return;
		let cancelled = false;
		const timer = window.setInterval(() => {
			void api
				.getStatus()
				.then((status) => {
					if (!cancelled) applyStatusSnapshot(status);
				})
				.catch(() => {});
		}, LIVE_PERMISSION_POLL_MS);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [applyStatusSnapshot, isWaiting, missingPermissions.length]);

	// Clear waiting state + any stale error and fire optional `onReady` once ready.
	useEffect(() => {
		if (missingPermissions.length === 0 && waitingState !== "idle") {
			setWaitingState("idle");
		}
		if (isReady) {
			setErrorMessage(null);
			if (!readyNotifiedRef.current) {
				readyNotifiedRef.current = true;
				onReady?.();
			}
		}
	}, [isReady, missingPermissions.length, onReady, waitingState]);

	const handleSetupPermissions = async (screenshots = false) => {
		const api = window.api?.computer;
		if (submitting) return;
		if (!api?.approveAndGuide) {
			setErrorMessage(t("ui.computer.permissions.error_unavailable"));
			return;
		}
		setSubmitting(true);
		setErrorMessage(null);
		try {
			const requested: ComputerPermissionName[] = screenshots
				? ["screen_recording"]
				: requiredPermissions;
			const res = await api.approveAndGuide({
				requiredPermissions: requested,
			});
			if (res.permissions && Object.keys(res.permissions).length > 0) {
				setPermissions((previous) => ({ ...previous, ...res.permissions }));
			}
			const nextMissing =
				res.permissions && Object.keys(res.permissions).length > 0
					? computeMissingPermissions(requested, res.permissions, {
							deviceControlRequired,
						})
					: res.missingPermissions;
			const refusal = resolvePermissionCardError(res);

			// Guide failure still exposes the guide-unavailable panel with its
			// working "Re-open Settings Guide" recovery action.
			if (
				(res.errorCode === "guide_failed" ||
					res.errorCode === "companion_unavailable") &&
				nextMissing.length > 0
			) {
				setWaitingState("guide-unavailable");
				setErrorMessage(refusal);
				return;
			}

			if (refusal) {
				setWaitingState("idle");
				setErrorMessage(refusal);
				return;
			}

			if (nextMissing.length > 0) {
				setWaitingState(
					res.guideOpened ? "waiting-guide" : "guide-unavailable",
				);
			} else {
				setWaitingState("idle");
				setErrorMessage(null);
			}
		} catch {
			setWaitingState("idle");
			setErrorMessage(t("ui.computer.permissions.error_unavailable"));
		} finally {
			setSubmitting(false);
		}
	};

	const handleReopenGuide = async () => {
		const api = window.api?.computer;
		if (!api || !firstMissing || reopening) return;
		setReopening(true);
		setErrorMessage(null);
		try {
			const guideRes = await api.openPermissionsGuide({
				permission: firstMissing,
				open: true,
			});
			if (guideRes?.opened !== true || guideRes.permission !== firstMissing) {
				setWaitingState("guide-unavailable");
				setErrorMessage(t("ui.computer.permissions.error_guide_failed"));
			} else {
				setWaitingState("waiting-guide");
				setErrorMessage(null);
			}
		} catch {
			setWaitingState("guide-unavailable");
			setErrorMessage(t("ui.computer.permissions.error_guide_failed"));
		} finally {
			setReopening(false);
		}
	};

	const showOsSetupSubtitle =
		!embedded && !isReady && missingPermissions.length > 0;
	const showWaitingPanel = !isReady && isWaiting && Boolean(firstMissing);
	const showPrimaryCta = !isReady && !showWaitingPanel;
	const showRepairHint =
		embedded &&
		!paused &&
		!settingUpScreenshots &&
		effectivePlatform === "darwin" &&
		firstMissing === "accessibility" &&
		resolvePermissionState("accessibility", permissions, {
			deviceControlRequired,
		}) === "denied" &&
		hasRepairGuide;
	const missingName = firstMissing
		? localizedPermissionName(firstMissing, deviceControlPane)
		: "";

	return (
		<section
			data-computer-permission-card=""
			data-computer-permission-state={
				paused
					? "paused"
					: isReady
						? "ready"
						: isWaiting
							? "waiting"
							: "needs-setup"
			}
			data-computer-permission-guide-state={waitingState}
			className={cn(
				"flex min-w-0 max-w-full flex-col gap-3 rounded-lg border border-hairline bg-surface p-3.5",
				className,
			)}
		>
			<div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<h4
						data-computer-permission-heading=""
						className="min-w-0 text-body-sm font-medium text-ink [overflow-wrap:anywhere]"
					>
						{embedded
							? t("ui.computer.settings.permissions.heading")
							: t("ui.computer.permissions.card_title_default")}
					</h4>
					{contextLabel && (
						<p
							data-computer-permission-context=""
							className="min-w-0 text-meta text-ink-muted [overflow-wrap:anywhere]"
						>
							{contextLabel}
						</p>
					)}
				</div>
				<Badge
					variant={isReady ? "success" : isWaiting ? "info" : "warning"}
					className="shrink-0"
					data-computer-permission-summary=""
				>
					<span className="sr-only">
						{t("ui.computer.permissions.status_label")}{" "}
					</span>
					{isReady
						? t("ui.computer.permissions.status_granted")
						: isWaiting
							? t("ui.computer.permissions.status_waiting")
							: t("ui.computer.permissions.status_missing")}
				</Badge>
			</div>

			{embedded && !paused && (
				<p className="max-w-2xl text-body-sm text-ink-muted">
					{resolvePermissionState("accessibility", permissions, {
						deviceControlRequired,
					}) === "granted"
						? t("ui.computer.settings.permissions.granted")
						: t("ui.computer.settings.permissions.description")}
				</p>
			)}
			{showOsSetupSubtitle && (
				<p
					data-computer-permission-os-subtitle=""
					className="min-w-0 text-meta text-ink-muted"
				>
					{t("ui.computer.permissions.subtitle_needs_setup")}
				</p>
			)}

			<div
				className="flex flex-wrap items-center gap-2"
				data-computer-permission-badges=""
			>
				{requiredPermissions.map((perm) => {
					const granted = !missingPermissions.includes(perm);
					return (
						<Badge
							key={perm}
							variant={granted ? "success" : "outline"}
							className="max-w-full whitespace-normal [overflow-wrap:anywhere]"
							data-computer-permission-badge={perm}
							data-computer-permission-granted={granted ? "true" : "false"}
						>
							{localizedPermissionName(perm, deviceControlPane)}
							<span aria-hidden="true"> · </span>
							<span className="sr-only">: </span>
							{granted
								? t("ui.computer.permissions.status_granted")
								: t("ui.computer.permissions.status_missing")}
						</Badge>
					);
				})}
			</div>

			<div
				data-computer-permission-waiting={showWaitingPanel ? "" : undefined}
				data-computer-permission-guide-unavailable={
					showWaitingPanel && waitingState === "guide-unavailable"
						? ""
						: undefined
				}
				className={cn(
					"min-w-0",
					showWaitingPanel
						? "flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-sunken px-3 py-2"
						: isReady
							? ""
							: "sr-only",
				)}
			>
				<output
					aria-live="polite"
					aria-atomic="true"
					data-computer-permission-live-status=""
					className="block min-w-0 flex-1 basis-48"
				>
					{isReady && !embedded && !paused ? (
						<p
							data-computer-permission-ready=""
							className="text-body-sm font-medium text-success"
						>
							{t("ui.computer.permissions.ready_message")}
						</p>
					) : showWaitingPanel && firstMissing ? (
						<p className="min-w-0 text-meta text-ink-muted [overflow-wrap:anywhere]">
							{waitingState === "guide-unavailable"
								? t("ui.computer.permissions.guide_unavailable", {
										permission: missingName,
									})
								: supportsDragToSettingsGuide(effectivePlatform, firstMissing)
									? t("ui.computer.permissions.waiting_drag", {
											permission: missingName,
										})
									: t("ui.computer.permissions.waiting_settings", {
											permission: missingName,
										})}
						</p>
					) : null}
				</output>
				{showWaitingPanel && (
					<Button
						variant="link"
						size="sm"
						className="h-auto min-h-6 max-w-full whitespace-normal px-1"
						data-computer-permission-reopen=""
						aria-describedby={showRepairHint ? repairHintId : undefined}
						disabled={reopening}
						onClick={() => {
							void handleReopenGuide();
						}}
					>
						{t("ui.computer.permissions.reopen_guide")}
					</Button>
				)}
			</div>

			{showPrimaryCta && (
				<div className="flex flex-wrap items-center gap-2">
					<Button
						variant="primary"
						size="sm"
						data-computer-permission-cta=""
						aria-describedby={showRepairHint ? repairHintId : undefined}
						disabled={submitting}
						onClick={() => {
							void handleSetupPermissions();
						}}
					>
						{t("ui.computer.permissions.setup_only")}
					</Button>
				</div>
			)}

			{showRepairHint && (
				<p
					id={repairHintId}
					data-computer-permission-repair-hint=""
					className="max-w-2xl text-body-sm text-ink-muted [overflow-wrap:anywhere]"
				>
					{t("ui.computer.settings.permissions.repair_hint", {
						action: showWaitingPanel
							? t("ui.computer.permissions.reopen_guide")
							: t("ui.computer.permissions.setup_only"),
					})}
				</p>
			)}

			{embedded && effectivePlatform === "darwin" && (
				<div className="flex flex-wrap items-center gap-2 text-meta text-ink-muted">
					{t("ui.computer.permissions.screenshots_optional")}
					{permissions?.screen_recording === "granted" &&
					!settingUpScreenshots ? (
						<Badge
							variant="success"
							data-computer-permission-badge="screen_recording"
							data-computer-permission-granted="true"
						>
							{localizedPermissionName("screen_recording")}
							<span aria-hidden="true"> · </span>
							<span className="sr-only">: </span>
							{t("ui.computer.permissions.status_granted")}
						</Badge>
					) : isReady && !settingUpScreenshots ? (
						<Button
							variant="tonal"
							size="sm"
							data-computer-permission-screenshots=""
							disabled={submitting}
							onClick={() => {
								setSettingUpScreenshots(true);
								void handleSetupPermissions(true);
							}}
						>
							{t("ui.computer.permissions.setup_screenshots")}
						</Button>
					) : null}
				</div>
			)}
			{!isReady && !showWaitingPanel && errorMessage && (
				<p
					role="alert"
					data-computer-permission-error=""
					className="min-w-0 text-meta text-danger [overflow-wrap:anywhere]"
				>
					{errorMessage}
				</p>
			)}
		</section>
	);
};
