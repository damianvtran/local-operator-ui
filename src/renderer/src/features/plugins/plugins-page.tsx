import { isLoopbackBackendUrl } from "@features/chat/ask-command";
import { openSettings } from "@features/settings/settings-dialog-store";
import { retryDesktopQuery } from "@shared/api/local-operator/backend-error";
import {
	DesktopControlError,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { mcpCatalogKeys } from "@shared/api/local-operator/mcp-catalog";
import { Button } from "@shared/components/ui/button";
import { useServerHealth } from "@shared/hooks/use-connectivity-status";
import { USER_TEXT_ALIGN, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Puzzle } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { DesktopRequest } from "../../../../shared/desktop-contract";
import type {
	DesktopControlResult,
	DesktopPlugin,
	DesktopPluginsResponse,
} from "../../../../shared/desktop-control-contract";
import {
	MICROSOFT_SETUP_DRAFT,
	pluginAction,
	pluginDocsUrl,
} from "./plugins-model";

const pluginsQueryKey = ["desktop", "plugins"] as const;

type PluginsRequest = Extract<
	DesktopRequest,
	{ op: "plugins.list" | "plugins.install" }
>;

async function pluginItems(request: PluginsRequest): Promise<DesktopPlugin[]> {
	const result =
		await desktopResult<DesktopControlResult<DesktopPluginsResponse>>(request);
	if (!Array.isArray(result?.data?.items)) {
		throw new Error("Invalid plugins catalogue response");
	}
	return result.data.items;
}

export function PluginsPage() {
	useI18nLocale();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const capabilities = useDesktopCapabilities();
	const enabled = desktopFeatureEnabled(capabilities.data, "plugins");
	const integrationsAvailable = desktopFeatureEnabled(
		capabilities.data,
		"mcp_catalog",
	);
	const { data: health } = useServerHealth();
	const microsoftSetupAvailable =
		desktopFeatureEnabled(capabilities.data, "native_plugins") &&
		desktopFeatureEnabled(capabilities.data, "session_catalogue", 2) &&
		Boolean(window.api?.desktop && health?.snapshot?.pairing.available) &&
		isLoopbackBackendUrl(health?.snapshot?.url);
	const list = useQuery({
		queryKey: pluginsQueryKey,
		enabled,
		queryFn: () => pluginItems({ op: "plugins.list" }),
		retry: retryDesktopQuery,
	});

	// The focused Install button disappears when its row moves to Installed.
	// Restore focus there, but only if the user was still on that button.
	const installTrigger = useRef<HTMLButtonElement | null>(null);
	const installedList = useRef<HTMLUListElement | null>(null);
	const [focusId, setFocusId] = useState<string | null>(null);
	const install = useMutation({
		mutationFn: (id: string) => {
			if (!enabled) throw new Error("Plugins capability unavailable");
			return pluginItems({ op: "plugins.install", id });
		},
		onMutate: () => queryClient.cancelQueries({ queryKey: pluginsQueryKey }),
		onSuccess: (items, id) => {
			if (
				document.activeElement === installTrigger.current &&
				items.some((item) => item.id === id && item.installed)
			) {
				setFocusId(id);
			}
			queryClient.setQueryData(pluginsQueryKey, items);
			// Integrations and the slash picker share this cache; both must see the
			// newly installed configuration, not a previously cached absence.
			void queryClient.invalidateQueries({ queryKey: mcpCatalogKeys.all });
		},
	});
	useLayoutEffect(() => {
		if (
			focusId === null ||
			!list.data?.some((item) => item.id === focusId && item.installed)
		)
			return;
		const row = Array.from(installedList.current?.children ?? []).find(
			(child) =>
				child instanceof HTMLElement && child.dataset.pluginId === focusId,
		);
		if (!(row instanceof HTMLElement)) return;
		(row.querySelector("button") ?? row).focus();
		setFocusId(null);
	}, [focusId, list.data]);

	const installedHeading = useId();
	const discoverHeading = useId();
	if (!enabled) return null;

	const installed = list.data?.filter((item) => item.installed) ?? [];
	const discover = list.data?.filter((item) => !item.installed) ?? [];
	const renderRow = (plugin: DesktopPlugin) => {
		const availableAction = pluginAction(plugin, microsoftSetupAvailable);
		// The legacy session-only view can borrow a different workspace. Only
		// the sessionless catalogue can focus the same home configuration.
		const action =
			availableAction?.kind === "settings" && !integrationsAvailable
				? null
				: availableAction;
		const docsUrl = pluginDocsUrl(plugin.docs_url);
		const error = install.variables === plugin.id && install.error;
		const installing = install.variables === plugin.id && install.isPending;
		const hint =
			plugin.setup_action === "provider_setup"
				? t("ui.plugins.provider_setup_note")
				: plugin.setup_action === "native_google"
					? t("ui.plugins.google_verification")
					: plugin.setup_action === "native_microsoft"
						? microsoftSetupAvailable
							? t("ui.plugins.microsoft_note")
							: t("ui.plugins.microsoft_unavailable")
						: null;

		return (
			<li
				key={plugin.id}
				data-plugin-id={plugin.id}
				tabIndex={-1}
				className="flex flex-wrap items-start gap-x-4 gap-y-2 rounded-md bg-surface px-4 py-3"
			>
				<div className="flex min-w-0 flex-[1_1_14rem] items-start gap-3">
					<Puzzle
						aria-hidden="true"
						className="mt-0.5 size-4 shrink-0 text-ink-muted"
					/>
					<div className="min-w-0">
						<h3
							className={`${USER_TEXT_ALIGN} break-words text-body font-medium text-ink`}
							dir="auto"
						>
							{plugin.name}
						</h3>
						{plugin.installed && !plugin.enabled && (
							<p className="text-meta text-ink-muted">
								{t("ui.plugins.disabled")}
							</p>
						)}
						{hint && (
							<p className="mt-0.5 text-body-sm text-ink-muted">{hint}</p>
						)}
						{error && (
							<p role="alert" className="mt-1 text-body-sm text-danger">
								{error instanceof DesktopControlError &&
								error.status === 409 &&
								error.code === "exists"
									? t(
											"ui.settings.integrations.integration_model.an_integration_named_trimmed_already_exists",
											{ trimmed: plugin.name },
										)
									: t("ui.plugins.install_error", { name: plugin.name })}
							</p>
						)}
					</div>
				</div>
				{(docsUrl || action) && (
					<div className="flex min-w-0 flex-wrap items-center gap-1">
						{docsUrl && (
							<Button asChild variant="ghost" size="sm">
								<a href={docsUrl} target="_blank" rel="noopener noreferrer">
									<ExternalLink aria-hidden="true" />
									{t("ui.plugins.setup_instructions")}
								</a>
							</Button>
						)}
						{action?.kind === "install" && (
							<Button
								type="button"
								variant="tonal"
								size="sm"
								aria-disabled={install.isPending}
								className="aria-disabled:text-ink-dim"
								onClick={(event) => {
									if (install.isPending) return;
									installTrigger.current = event.currentTarget;
									install.mutate(plugin.id);
								}}
							>
								{installing
									? t("ui.plugins.installing")
									: t("ui.plugins.install")}
							</Button>
						)}
						{action?.kind === "settings" && (
							<Button
								type="button"
								variant="tonal"
								size="sm"
								onClick={() =>
									openSettings({
										panel: "integrations",
										mcp: action.server,
										mcpHome: true,
									})
								}
							>
								{action.credential === "oauth"
									? t("ui.plugins.manage_sign_in")
									: t("ui.plugins.manage_key")}
							</Button>
						)}
						{action?.kind === "microsoft" && (
							<Button
								type="button"
								variant="tonal"
								size="sm"
								onClick={() => {
									// A fresh, untargeted draft has no peer or agent placement.
									// The native engine checks owner authority on an actual Send.
									const draft = useCanonicalSessionsStore
										.getState()
										.stageDraft(undefined, true);
									useConversationInputStore
										.getState()
										.setComposerText(draft, MICROSOFT_SETUP_DRAFT);
									navigate("/chat");
								}}
							>
								{t("ui.plugins.microsoft_setup")}
							</Button>
						)}
					</div>
				)}
			</li>
		);
	};

	return (
		<div
			data-lo-pane-edge-cues=""
			className="h-full min-h-0 overflow-y-auto bg-canvas"
		>
			<div className="mx-auto flex max-w-4xl flex-col gap-6 px-5 py-5">
				<h1 className="sr-only">{t("ui.plugins.title")}</h1>
				<p className="text-body text-ink-muted">{t("ui.plugins.intro")}</p>
				{list.isPending ? (
					<output className="text-body-sm text-ink-muted">
						{t("ui.plugins.loading")}
					</output>
				) : list.isError && !list.data ? (
					<div className="flex flex-wrap items-center gap-2">
						<p role="alert" className="text-body-sm text-danger">
							{t("ui.plugins.load_error")}
						</p>
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={() => void list.refetch()}
						>
							{t("ui.common.actions.retry")}
						</Button>
					</div>
				) : (
					<>
						<section
							aria-labelledby={installedHeading}
							className="flex flex-col gap-2"
						>
							<h2
								id={installedHeading}
								className="text-body font-semibold text-ink"
							>
								{t("ui.plugins.installed")}
							</h2>
							<p className="text-body-sm text-ink-muted">
								{t("ui.plugins.installed_note")}
							</p>
							{installed.length ? (
								<ul ref={installedList} className="flex flex-col gap-1.5">
									{installed.map(renderRow)}
								</ul>
							) : (
								<p className="text-body-sm text-ink-muted">
									{t("ui.plugins.installed_empty")}
								</p>
							)}
						</section>
						<section
							aria-labelledby={discoverHeading}
							className="flex flex-col gap-2"
						>
							<h2
								id={discoverHeading}
								className="text-body font-semibold text-ink"
							>
								{t("ui.plugins.discover")}
							</h2>
							{discover.length ? (
								<ul className="flex flex-col gap-1.5">
									{discover.map(renderRow)}
								</ul>
							) : (
								<p className="text-body-sm text-ink-muted">
									{t("ui.plugins.discover_empty")}
								</p>
							)}
						</section>
					</>
				)}
			</div>
		</div>
	);
}
