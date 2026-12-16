import { Badge, Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	ComputerApprovalScope,
	ComputerApproveAndGuideResponse,
	ComputerCompanionStatus,
	ComputerPermissionName,
	ComputerPermissionsSnapshot,
} from "../../../../../shared/computer-use";

const VALID_PERMISSIONS = new Set<ComputerPermissionName>([
	"accessibility",
	"screen_recording",
	"microphone",
	"input",
]);

const LIVE_PERMISSION_POLL_MS = 1_500;

export interface ComputerPermissionHandoffPayload {
	kind?: "computer_permission_required";
	reason?: "os_permission_missing" | "app_approval_required";
	appId?: string | null;
	appName?: string | null;
	taskLabel?: string | null;
	sessionId?: string | null;
	scope?: ComputerApprovalScope;
	requiredPermissions?: ComputerPermissionName[];
	missingPermissions?: ComputerPermissionName[];
}

export interface ComputerPermissionHandoffCardProps {
	appId?: string | null;
	appName?: string | null;
	taskLabel?: string | null;
	sessionId?: string | null;
	scope?: ComputerApprovalScope;
	requiredPermissions?: ComputerPermissionName[];
	initialMissingPermissions?: ComputerPermissionName[];
	initialApproved?: boolean;
	className?: string;
	onReady?: () => void;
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
): ComputerPermissionName[] {
	if (!permissions) return [...required];
	return required.filter((perm) => permissions[perm] !== "granted");
}

/**
 * Parse a backend `computer` tool `details.permission_handoff` payload
 * (`kind === "computer_permission_required"`) into typed renderer props.
 */
export function extractComputerPermissionHandoff(
	details: unknown,
): ComputerPermissionHandoffPayload | null {
	if (!details || typeof details !== "object") return null;
	const container = details as Record<string, unknown>;
	const raw =
		container.permission_handoff &&
		typeof container.permission_handoff === "object"
			? (container.permission_handoff as Record<string, unknown>)
			: container.kind === "computer_permission_required"
				? container
				: null;
	if (!raw || raw.kind !== "computer_permission_required") {
		return null;
	}
	const rawMissing = Array.isArray(raw.missing_permissions)
		? raw.missing_permissions.filter(
				(item): item is ComputerPermissionName =>
					typeof item === "string" &&
					VALID_PERMISSIONS.has(item as ComputerPermissionName),
			)
		: [];
	const rawRequired = Array.isArray(raw.required_permissions)
		? raw.required_permissions.filter(
				(item): item is ComputerPermissionName =>
					typeof item === "string" &&
					VALID_PERMISSIONS.has(item as ComputerPermissionName),
			)
		: [];
	const requiredPermissions = normalizeRequiredPermissions(
		rawRequired.length > 0 ? rawRequired : rawMissing,
	);
	const reason =
		raw.reason === "app_approval_required"
			? "app_approval_required"
			: "os_permission_missing";
	const appId =
		typeof raw.app_id === "string" && raw.app_id.trim()
			? raw.app_id.trim()
			: null;
	const appName =
		typeof raw.app_name === "string" && raw.app_name.trim()
			? raw.app_name.trim()
			: null;
	const taskLabel =
		typeof raw.task_label === "string" && raw.task_label.trim()
			? raw.task_label.trim()
			: null;
	const sessionId =
		typeof raw.session_id === "string" && raw.session_id.trim()
			? raw.session_id.trim()
			: null;
	return {
		kind: "computer_permission_required",
		reason,
		appId,
		appName,
		taskLabel,
		sessionId,
		scope: raw.scope === "session" ? "session" : "persistent",
		requiredPermissions,
		missingPermissions:
			rawMissing.length > 0
				? rawMissing
				: reason === "os_permission_missing"
					? requiredPermissions
					: [],
	};
}

export function localizedPermissionName(
	permission: ComputerPermissionName,
): string {
	switch (permission) {
		case "accessibility":
			return t("ui.computer.permissions.name.accessibility");
		case "screen_recording":
			return t("ui.computer.permissions.name.screen_recording");
		case "microphone":
			return t("ui.computer.permissions.name.microphone");
		case "input":
			return t("ui.computer.permissions.name.input");
	}
}

export function resolvePermissionCardError(
	res: ComputerApproveAndGuideResponse,
): string | null {
	if (res.status === 403 || res.errorCode === "hard_denied_surface") {
		return t("ui.computer.permissions.error_hard_denied");
	}
	if (res.errorCode || (typeof res.status === "number" && res.status >= 400)) {
		return t("ui.computer.permissions.error_generic");
	}
	return null;
}

/**
 * Approval Card -> Drag-to-Settings Permissions follow-through card.
 *
 * Shows which app/task needs Local Operator Computer, live OS permission badges,
 * a single primary CTA ("Approve & Set Up Permissions" or "Approve" once OS
 * permissions are granted), live Drag-to-Settings guidance with a manual
 * "Re-open Settings Guide" link while waiting, and flips cleanly to
 * "Ready — Local Operator Computer is enabled" as soon as live companion status
 * reports all required permissions granted.
 */
export const ComputerPermissionHandoffCard: FC<
	ComputerPermissionHandoffCardProps
> = ({
	appId = null,
	appName = null,
	taskLabel = null,
	sessionId = null,
	scope = "persistent",
	requiredPermissions: requiredProp,
	initialMissingPermissions,
	initialApproved = false,
	className,
	onReady,
}) => {
	useI18nLocale();
	const requiredPermissions = useMemo(
		() => normalizeRequiredPermissions(requiredProp),
		[requiredProp],
	);
	const needsAppApproval = Boolean(appId);

	const [permissions, setPermissions] =
		useState<Partial<ComputerPermissionsSnapshot> | null>(null);
	const [approved, setApproved] = useState<boolean>(
		initialApproved || !needsAppApproval,
	);
	const [waitingForDrop, setWaitingForDrop] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [reopening, setReopening] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const readyNotifiedRef = useRef(false);

	const missingPermissions = useMemo(() => {
		if (permissions) {
			return computeMissingPermissions(requiredPermissions, permissions);
		}
		if (Array.isArray(initialMissingPermissions)) {
			return initialMissingPermissions;
		}
		return requiredPermissions;
	}, [initialMissingPermissions, permissions, requiredPermissions]);

	const isReady = missingPermissions.length === 0 && approved;
	const firstMissing = missingPermissions[0] ?? null;

	const applyStatusSnapshot = useCallback(
		(status: ComputerCompanionStatus | null | undefined) => {
			if (!status?.permissions) return;
			setPermissions(status.permissions);
		},
		[],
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

	// While waiting for the Drag-to-Settings drop, poll status cleanly until granted.
	useEffect(() => {
		if (!waitingForDrop || missingPermissions.length === 0) return;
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
	}, [applyStatusSnapshot, missingPermissions.length, waitingForDrop]);

	// Clear waiting state and fire optional `onReady` once all required permissions are granted.
	useEffect(() => {
		if (missingPermissions.length === 0 && waitingForDrop) {
			setWaitingForDrop(false);
		}
		if (isReady && !readyNotifiedRef.current) {
			readyNotifiedRef.current = true;
			onReady?.();
		}
	}, [isReady, missingPermissions.length, onReady, waitingForDrop]);

	const handleApproveAndGuide = async () => {
		const api = window.api?.computer;
		if (!api?.approveAndGuide || submitting) return;
		setSubmitting(true);
		setErrorMessage(null);
		try {
			const res = await api.approveAndGuide({
				appId,
				sessionId,
				scope,
				requiredPermissions,
			});
			const refusal = resolvePermissionCardError(res);
			if (refusal) {
				setErrorMessage(refusal);
				setWaitingForDrop(false);
				return;
			}
			if (res.permissions && Object.keys(res.permissions).length > 0) {
				setPermissions(res.permissions);
			}
			if (res.approved || !needsAppApproval) {
				setApproved(true);
			}
			if (res.missingPermissions.length > 0) {
				setWaitingForDrop(true);
			} else {
				setWaitingForDrop(false);
			}
		} catch {
			setErrorMessage(t("ui.computer.permissions.error_generic"));
		} finally {
			setSubmitting(false);
		}
	};

	const handleReopenGuide = async () => {
		const api = window.api?.computer;
		if (!api || !firstMissing || reopening) return;
		setReopening(true);
		try {
			await api.openPermissionsGuide({ permission: firstMissing, open: true });
		} catch {
			setErrorMessage(t("ui.computer.permissions.error_generic"));
		} finally {
			setReopening(false);
		}
	};

	const targetLabel = taskLabel || appName || appId;
	const heading = targetLabel
		? t("ui.computer.permissions.card_title_for_app", { target: targetLabel })
		: t("ui.computer.permissions.card_title_default");

	const ctaLabel =
		missingPermissions.length > 0
			? t("ui.computer.permissions.approve_and_setup")
			: t("ui.computer.permissions.approve_only");

	return (
		<section
			data-computer-permission-card=""
			data-computer-permission-state={
				isReady ? "ready" : waitingForDrop ? "waiting" : "needs-setup"
			}
			className={cn(
				"flex flex-col gap-3 rounded-lg border border-hairline bg-surface p-3.5",
				className,
			)}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h4 className="text-body-sm font-medium text-ink">{heading}</h4>
				<Badge
					variant={isReady ? "success" : waitingForDrop ? "info" : "warning"}
					data-computer-permission-summary=""
				>
					{isReady
						? t("ui.computer.permissions.status_granted")
						: waitingForDrop
							? t("ui.computer.permissions.status_waiting")
							: t("ui.computer.permissions.status_missing")}
				</Badge>
			</div>

			{!isReady && (
				<p className="text-meta text-ink-muted">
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
							data-computer-permission-badge={perm}
							data-computer-permission-granted={granted ? "true" : "false"}
						>
							{localizedPermissionName(perm)}
							{" · "}
							{granted
								? t("ui.computer.permissions.status_granted")
								: t("ui.computer.permissions.status_missing")}
						</Badge>
					);
				})}
			</div>

			{isReady ? (
				<p
					data-computer-permission-ready=""
					className="text-body-sm font-medium text-success"
				>
					{t("ui.computer.permissions.ready_message")}
				</p>
			) : waitingForDrop && firstMissing ? (
				<div
					data-computer-permission-waiting=""
					className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-sunken px-3 py-2"
				>
					<p className="text-meta text-ink-muted">
						{t("ui.computer.permissions.waiting_drag", {
							permission: localizedPermissionName(firstMissing),
						})}
					</p>
					<Button
						variant="link"
						size="sm"
						data-computer-permission-reopen=""
						disabled={reopening}
						onClick={() => {
							void handleReopenGuide();
						}}
					>
						{t("ui.computer.permissions.reopen_guide")}
					</Button>
				</div>
			) : (
				<div className="flex flex-wrap items-center gap-2">
					<Button
						variant="primary"
						size="sm"
						data-computer-permission-cta=""
						disabled={submitting}
						onClick={() => {
							void handleApproveAndGuide();
						}}
					>
						{ctaLabel}
					</Button>
				</div>
			)}

			{errorMessage && (
				<p
					role="alert"
					data-computer-permission-error=""
					className="text-meta text-danger"
				>
					{errorMessage}
				</p>
			)}
		</section>
	);
};
