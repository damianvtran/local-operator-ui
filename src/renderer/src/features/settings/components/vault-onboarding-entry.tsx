import {
	DesktopVaultApi,
	vaultConsoleUrl,
} from "@shared/api/local-operator/vault-api";
import { Button } from "@shared/components/ui";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@shared/components/ui/select";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { VaultOnboardingResult } from "../../../../../shared/vault-onboarding-contract";

type Discovery = {
	workspaces: VaultOnboardingResult["workspaces"];
	result: VaultOnboardingResult | null;
	selected: string | undefined;
};
const empty: Discovery = { workspaces: [], result: null, selected: undefined };

function isForeground(): boolean {
	return document.visibilityState === "visible" && document.hasFocus();
}

/** Mounted only for the signed-in account and keyed by its ID. */
export function VaultOnboardingEntry({
	accountId,
	className,
}: { accountId: string; className?: string }) {
	useI18nLocale();
	const headingId = useId();
	const [view, setView] = useState(empty);
	const request = useRef<{
		controller: AbortController;
		tenantId?: string;
	} | null>(null);

	const read = useCallback(
		(tenantId?: string) => {
			request.current?.controller.abort();
			const controller = new AbortController();
			request.current = { controller, tenantId };
			// Keep an already verified picker operable while a choice is being
			// read, but never reuse its previous receipt or Console action.
			setView((current) =>
				tenantId === undefined
					? empty
					: { ...current, result: null, selected: tenantId },
			);
			void DesktopVaultApi.onboarding(accountId, tenantId, {
				signal: controller.signal,
			})
				.then((result) => {
					if (controller.signal.aborted) return;
					setView({
						workspaces: result.workspaces,
						result,
						selected: tenantId,
					});
				})
				.catch(() => {
					if (controller.signal.aborted) return;
					// Route absent in old Core, account changed, revoked Team, or
					// malformed receipt: no discovery or old scope to fall back to.
					request.current = null;
					setView(empty);
				});
		},
		[accountId],
	);

	useEffect(() => {
		let mounted = true;
		let foreground = isForeground();
		const syncForeground = () => {
			const next = isForeground();
			const returned = next && !foreground;
			foreground = next;
			// Only a picker choice is retained as a scope. Core's implicit sole
			// Team is never copied into the request: a return from web checkout
			// gets a fresh unscoped decision even if one Team was shown before.
			if (returned) read(request.current?.tenantId);
		};
		const onBlur = () => {
			foreground = false;
		};
		window.addEventListener("focus", syncForeground);
		window.addEventListener("blur", onBlur);
		document.addEventListener("visibilitychange", syncForeground);
		// React's StrictMode rehearses effect setup/cleanup synchronously. Send
		// only for the surviving mount (and don't duplicate a return event).
		queueMicrotask(() => {
			if (mounted && !request.current) read();
		});
		return () => {
			mounted = false;
			request.current?.controller.abort();
			request.current = null;
			window.removeEventListener("focus", syncForeground);
			window.removeEventListener("blur", onBlur);
			document.removeEventListener("visibilitychange", syncForeground);
		};
	}, [read]);

	const { result, workspaces, selected } = view;
	const canChoose = workspaces.length > 1;
	const workspace = workspaces.find(
		({ tenant_id }) => tenant_id === result?.tenant_id,
	);
	const state = result?.state;
	const canOpen =
		workspace &&
		(state === "enroll_required" ||
			state === "device_confirmed_no_access" ||
			state === "access_approved");
	if (!canChoose && !canOpen && state !== "paused") return null;

	const chooseTeam = t("ui.settings.vault_onboarding.choose_team");
	return (
		<section
			aria-labelledby={headingId}
			className={cn("flex min-w-0 flex-col items-start gap-2", className)}
			data-testid="radient-vault-discovery"
		>
			<h3 id={headingId} className="text-heading text-ink">
				{t("ui.settings.vault_onboarding.title")}
			</h3>
			{canChoose ? (
				<Select
					value={selected ?? ""}
					onValueChange={(id) => {
						if (
							id !== request.current?.tenantId &&
							workspaces.some(({ tenant_id }) => tenant_id === id)
						)
							read(id);
					}}
				>
					<SelectTrigger aria-label={chooseTeam} className="w-full max-w-sm">
						<SelectValue placeholder={chooseTeam} />
					</SelectTrigger>
					<SelectContent position="popper">
						{workspaces.map(({ tenant_id, name }) => (
							<SelectItem key={tenant_id} value={tenant_id}>
								{name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			) : (
				<p className="max-w-full break-words text-body-sm text-ink">
					{workspace?.name}
				</p>
			)}
			{state === "paused" && (
				<p className="text-body-sm text-ink-muted">
					{t("ui.settings.vault_onboarding.paused")}
				</p>
			)}
			{canOpen && result?.setup === "identity_binding_unavailable" && (
				<p className="text-body-sm text-ink-muted">
					{t("ui.settings.vault_onboarding.desktop_setup_unavailable")}
				</p>
			)}
			{canOpen && (
				// The existing Vaults index owns its own login and workspace checks.
				// It does not accept a Desktop tenant hint or any grant material.
				<Button
					type="button"
					variant="link"
					size="sm"
					className="h-auto min-h-8 max-w-full whitespace-normal px-0 text-start"
					onClick={() => openConsolePage(vaultConsoleUrl())}
				>
					{t("ui.teamBridge.vault.picker.open_console")}
				</Button>
			)}
		</section>
	);
}
