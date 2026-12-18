import { localizedPluginSummary } from "@features/plugins/plugin-tile";
import { usePluginItems } from "@features/plugins/plugins-page";
import {
	brandOf,
	methodBlurb,
	monogramOf,
} from "@features/providers/provider-catalog";
import { loginClaim } from "@features/providers/provider-labels";
import { integrationStatus } from "@features/settings/components/integrations/integration-model";
import { useIntegrations } from "@features/settings/components/integrations/use-integrations";
import { openSettings } from "@features/settings/settings-dialog-store";
import type { DesktopProvider } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopKeys,
	useDesktopCapabilities,
	useDesktopProviders,
} from "@shared/api/local-operator/desktop-hooks";
import { useRadientLoginVerdict } from "@shared/hooks/use-radient-session-issue";
import { useRadientUserQuery } from "@shared/hooks/use-radient-user-query";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useAppearanceIsDark } from "@shared/themes/use-resolved-appearance";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type { DesktopPlugin } from "../../../../../shared/desktop-control-contract";
import { InlineProviderLoginCard } from "./inline-provider-login-card";
import {
	providerLoginIntentInput,
	stageProviderLoginIntent,
} from "./inline-provider-login-intent";
import {
	type McpPluginLoginResolution,
	type ModelProviderLoginResolution,
	providerLoginPluginArtwork,
	resolveMcpPluginLogin,
	resolveModelProviderLogin,
} from "./inline-provider-login-model";
import {
	InlineProviderLoginSettingsFallback,
	providerLoginSettingsTarget,
} from "./inline-provider-login-settings-fallback";
import { useInlineUiContext } from "./inline-ui-context";
import type { InlineProviderLogin } from "./inline-ui-parts";

type LoginResolution = ModelProviderLoginResolution | McpPluginLoginResolution;

/** Re-resolve every press; only a currently pending identical intent is deduplicated. */
function useLoginAction(resolveCurrent: () => LoginResolution) {
	return useCallback(() => {
		const current = resolveCurrent();
		const input = providerLoginIntentInput(current);
		if (!input) {
			// Unknown, connected, and unsafe rows never turn into an auth operation.
			if (current.fallback || current.action?.kind === "settings") {
				openSettings(providerLoginSettingsTarget(current.kind));
			}
			return;
		}
		// Open first: an external-store render while Settings is still closed must not
		// cancel the handoff. The store deduplicates pending clicks, while a consumed,
		// rejected, cancelled, or settled intent leaves the next deliberate press retryable.
		openSettings(providerLoginSettingsTarget(current.kind));
		stageProviderLoginIntent(input);
	}, [resolveCurrent]);
}

function ModelProviderLoginAdapter({ value }: { value: InlineProviderLogin }) {
	useI18nLocale();
	const id = value.target.id;
	const providers = useDesktopProviders(true);
	const login = useRadientLoginVerdict();
	const { accountRead, unavailable } = useRadientUserQuery();
	const queryClient = useQueryClient();
	const claim = loginClaim(id, login, { accountRead, unavailable });
	const resolveCurrent = useCallback((): ModelProviderLoginResolution => {
		// Read the cache again at click time rather than closing over the rendered row.
		const rows =
			queryClient.getQueryData<DesktopProvider[]>(desktopKeys.providers) ??
			providers.data ??
			[];
		const currentClaim = loginClaim(id, login, { accountRead, unavailable });
		return resolveModelProviderLogin(id, rows, currentClaim);
	}, [
		id,
		queryClient,
		providers.data,
		login,
		accountRead,
		unavailable,
	]);
	const resolution = resolveModelProviderLogin(
		id,
		providers.data ?? [],
		claim,
	);
	const onAction = useLoginAction(resolveCurrent);
	if (providers.isPending) return null;
	if (providers.isError) {
		return <InlineProviderLoginSettingsFallback kind="model_provider" />;
	}
	if (resolution.fallback || !resolution.row || !resolution.method) {
		return <InlineProviderLoginSettingsFallback kind="model_provider" />;
	}
	const name = brandOf(resolution.row);
	const description = methodBlurb(resolution.method, resolution.row);
	if (!name || !description)
		return <InlineProviderLoginSettingsFallback kind="model_provider" />;
	const statusLabel =
		resolution.status === "connected"
			? resolution.row.state === "env_key"
				? t("ui.providers.provider_catalog.api_key_saved")
				: t("ui.providers.provider_catalog.signed_in")
			: resolution.status === "stale"
				? t("ui.providers.provider_labels.needs_re_authentication")
				: resolution.status === "disconnected"
					? t("ui.providers.provider_labels.needs_sign_in")
					: t("ui.providers.provider_labels.unavailable");
	const actionLabel =
		resolution.action?.kind === "sign_in"
			? t("ui.providers.provider_catalog.sign_in")
			: resolution.action?.kind === "settings"
				? t("ui.chat.voice.open_settings")
				: undefined;
	return (
		<InlineProviderLoginCard
			value={value}
			view={{
				name,
				description,
				icon: (
					<span className="flex size-8 items-center justify-center rounded-md bg-elevated text-body-sm font-medium text-ink">
						{monogramOf(name)}
					</span>
				),
				status: resolution.status,
				statusLabel,
				actionLabel,
				onAction: actionLabel ? onAction : undefined,
				actionDisabled: providers.isFetching,
			}}
		/>
	);
}

function McpPluginLoginAdapter({ value }: { value: InlineProviderLogin }) {
	useI18nLocale();
	const id = value.target.id;
	const { conversation = null } = useInlineUiContext();
	const integrations = useIntegrations({
		sessionId: conversation ?? undefined,
	});
	const capabilities = useDesktopCapabilities();
	const pluginsEnabled = desktopFeatureEnabled(capabilities.data, "plugins");
	const { list, queryKey } = usePluginItems({
		enabled: pluginsEnabled,
		catalogCwd: integrations.catalogCwd,
		resolvingCwd: integrations.resolvingCwd,
	});
	const queryClient = useQueryClient();
	const dark = useAppearanceIsDark();
	const document = integrations.document;
	const resolveCurrent = useCallback((): McpPluginLoginResolution => {
		const currentDocument = integrations.readDocument() ?? document;
		const cached = queryClient.getQueryData<DesktopPlugin[]>(queryKey);
		const plugins = list.isPlaceholderData
			? []
			: (cached ?? list.data ?? []);
		return resolveMcpPluginLogin(
			id,
			plugins,
			currentDocument?.servers ?? [],
			currentDocument?.operations ?? [],
			integrations.memories,
		);
	}, [
		id,
		integrations.readDocument,
		integrations.memories,
		document,
		queryClient,
		queryKey,
		list.data,
		list.isPlaceholderData,
	]);
	const resolution = resolveMcpPluginLogin(
		id,
		list.isPlaceholderData ? [] : (list.data ?? []),
		document?.servers ?? [],
		document?.operations ?? [],
		integrations.memories,
	);
	const onAction = useLoginAction(resolveCurrent);
	if (
		capabilities.isLoading ||
		integrations.resolvingCwd ||
		integrations.isLoading ||
		(pluginsEnabled && list.isPending)
	) {
		return null;
	}
	if (integrations.isError || list.isError) {
		return <InlineProviderLoginSettingsFallback kind="mcp_plugin" />;
	}
	if (resolution.fallback || !resolution.plugin) {
		return <InlineProviderLoginSettingsFallback kind="mcp_plugin" />;
	}
	const description = localizedPluginSummary(resolution.plugin.id);
	const artwork = providerLoginPluginArtwork(
		resolution.plugin.id,
		dark ? "dark" : "light",
	);
	if (!description || artwork.kind === "unavailable")
		return <InlineProviderLoginSettingsFallback kind="mcp_plugin" />;
	const statusView = resolution.row
		? integrationStatus(
				resolution.row,
				document?.operations ?? [],
				integrations.memories,
			)
		: null;
	const statusLabel =
		resolution.status === "stale"
			? t("ui.providers.provider_labels.needs_re_authentication")
			: resolution.status === "unknown"
				? t("ui.settings.integrations.integration_model.status_unavailable")
				: (statusView?.label ??
					t("ui.settings.integrations.integration_model.needs_sign_in"));
	const actionLabel =
		resolution.action?.kind === "install"
			? t("ui.plugins.install_and_sign_in")
			: resolution.action?.kind === "login"
				? t("ui.settings.integrations.integration_model.sign_in")
				: resolution.action?.kind === "reauth"
					? t("ui.settings.integrations.integration_model.sign_in_again")
					: resolution.action?.kind === "settings"
						? t("ui.chat.voice.open_settings")
						: undefined;
	return (
		<InlineProviderLoginCard
			value={value}
			view={{
				name: resolution.plugin.name,
				description,
				icon:
					artwork.kind === "image" ? (
						<img
							src={artwork.src}
							alt=""
							width={32}
							height={32}
							className="size-8 object-contain"
						/>
					) : (
						<span className="flex size-8 items-center justify-center rounded-md bg-elevated text-body-sm font-medium text-ink">
							{monogramOf(resolution.plugin.name)}
						</span>
					),
				status: resolution.status,
				statusLabel,
				actionLabel,
				onAction: actionLabel ? onAction : undefined,
				actionDisabled: list.isFetching,
			}}
		/>
	);
}

/** Trusted Desktop adapter; the wire value remains only a closed kind/id pair. */
export function InlineProviderLoginHost({
	value,
}: {
	value: InlineProviderLogin;
}) {
	return value.target.kind === "model_provider" ? (
		<ModelProviderLoginAdapter key={value.target.id} value={value} />
	) : (
		<McpPluginLoginAdapter key={value.target.id} value={value} />
	);
}
