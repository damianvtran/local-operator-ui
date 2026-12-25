import { aidaStatusKey } from "@features/aida/use-aida-target";
import { openUrlTarget } from "@features/chat/utils/link-open";
import { localizedPluginSummary } from "@features/plugins/plugin-tile";
import {
	usePluginInstall,
	usePluginItems,
} from "@features/plugins/plugins-page";
import {
	brandOf,
	deviceCodeOf,
	methodBlurb,
	monogramOf,
	unfinishedMessage,
} from "@features/providers/provider-catalog";
import { ProviderDetail } from "@features/providers/provider-detail";
import { loginClaim } from "@features/providers/provider-labels";
import { ProviderMark } from "@features/providers/provider-row";
import { useSignInSession } from "@features/providers/sign-in-sessions";
import {
	type IntegrationRow,
	integrationFailureMessage,
	integrationStatus,
	isSignInAction,
	offersKey,
	runningOperationFor,
	visibleIntegrationIdentity,
} from "@features/settings/components/integrations/integration-model";
import {
	IntegrationSignInDialog,
	type SignInPhase,
} from "@features/settings/components/integrations/integration-sign-in-dialog";
import { useIntegrations } from "@features/settings/components/integrations/use-integrations";
import { openSettings } from "@features/settings/settings-dialog-store";
import { voiceKeys } from "@features/voice/use-voice-status";
import { pollAuthOperation } from "@shared/api/local-operator/auth-operation";
import {
	type AuthOperation,
	DesktopControlError,
	type DesktopProvider,
	desktopResult,
	openAuthorization,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopKeys,
	useDesktopCapabilities,
	useDesktopProviders,
} from "@shared/api/local-operator/desktop-hooks";
import { mcpCatalogKeys } from "@shared/api/local-operator/mcp-catalog";
import { mcpKeys } from "@shared/api/local-operator/mcp-list";
import { BaseDialog } from "@shared/components/common/base-dialog";
import { getModelsForHostingProvider } from "@shared/components/hosting/hosting-model-manifest";
import { apiConfig } from "@shared/config/api-config";
import {
	rereadVerdictAfterSignIn,
	useRadientLoginVerdict,
} from "@shared/hooks/use-radient-session-issue";
import {
	commissionAccountRead,
	useRadientUserQuery,
} from "@shared/hooks/use-radient-user-query";
import { useUpdateConfig } from "@shared/hooks/use-update-config";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useModelsStore } from "@shared/store/models-store";
import { useAppearanceIsDark } from "@shared/themes/use-resolved-appearance";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DefaultsApplied } from "../../../../../shared/desktop-contract";
import type { DesktopPlugin } from "../../../../../shared/desktop-control-contract";
import { InlineProviderLoginCard } from "./inline-provider-login-card";
import {
	type McpPluginLoginResolution,
	type ModelProviderLoginResolution,
	mcpPluginLoginIdentity,
	providerLoginPluginArtwork,
	resolveMcpPluginLogin,
	resolveModelProviderLogin,
} from "./inline-provider-login-model";
import { InlineProviderLoginPlaceholder } from "./inline-provider-login-placeholder";
import {
	InlineProviderLoginSettingsFallback,
	providerLoginSettingsTarget,
} from "./inline-provider-login-settings-fallback";
import { useInlineUiContext } from "./inline-ui-context";
import type { InlineProviderLogin } from "./inline-ui-parts";

type McpSignInTarget = {
	name: string;
	/** Static identity (`visibleIntegrationIdentity`): survives `status -> connecting` (M2). */
	identity: string;
	action: "login" | "reauth";
	/** Enforced ONLY at the pre-confirm boundary before "Replace grant" is pressed. */
	providerLoginIdentity?: string;
};

type DirectMcpSignIn = {
	name: string;
	identity: string;
	action: "login" | "reauth";
	operationId: string | null;
	/** Whether an active operation or `connecting` row was already observed. */
	seenActive: boolean;
	/** Active integrations query `dataUpdateCount` when this watch was armed. */
	armedUpdateCount: number;
};

const mcpTargetMatches = (
	row: IntegrationRow,
	target: McpSignInTarget,
): boolean =>
	row.name === target.name &&
	visibleIntegrationIdentity(row) === target.identity &&
	(target.providerLoginIdentity === undefined ||
		mcpPluginLoginIdentity(row) === target.providerLoginIdentity);

function ModelProviderLoginAdapter({ value }: { value: InlineProviderLogin }) {
	useI18nLocale();
	const id = value.target.id;
	const providers = useDesktopProviders(true);
	const login = useRadientLoginVerdict();
	const { accountRead, unavailable } = useRadientUserQuery();
	const queryClient = useQueryClient();
	const updateConfig = useUpdateConfig();
	const [interacted, setInteracted] = useState(false);
	const [detailDialogOpen, setDetailDialogOpen] = useState(false);
	const rereadAbortRef = useRef<AbortController | null>(null);
	useEffect(
		() => () => {
			rereadAbortRef.current?.abort();
		},
		[],
	);

	const claim = loginClaim(id, login, { accountRead, unavailable });
	const resolveCurrent = useCallback((): ModelProviderLoginResolution => {
		// Read the cache again at click time rather than closing over the rendered row.
		const rows =
			queryClient.getQueryData<DesktopProvider[]>(desktopKeys.providers) ??
			providers.data ??
			[];
		const currentClaim = loginClaim(id, login, { accountRead, unavailable });
		return resolveModelProviderLogin(id, rows, currentClaim);
	}, [id, queryClient, providers.data, login, accountRead, unavailable]);

	const refreshAfterSignIn = useCallback(() => {
		void queryClient.invalidateQueries({ queryKey: desktopKeys.providers });
		void queryClient.invalidateQueries({ queryKey: desktopKeys.catalogue });
		if (id === "google-ai-ultra") {
			void queryClient.invalidateQueries({ queryKey: desktopKeys.accounts });
		}
		void queryClient.invalidateQueries({ queryKey: voiceKeys.status });
		if (id === "radient") {
			void commissionAccountRead(queryClient);
		}
		void queryClient.invalidateQueries({ queryKey: ["config"] });
		void queryClient.invalidateQueries({
			queryKey: ["desktop", "session-preview"],
		});
		void queryClient.invalidateQueries({ queryKey: aidaStatusKey });
		rereadAbortRef.current?.abort();
		const controller = new AbortController();
		rereadAbortRef.current = controller;
		void rereadVerdictAfterSignIn(queryClient, { signal: controller.signal });
	}, [id, queryClient]);

	const adoptDefault = useCallback(
		async (
			connected: string,
			applied: DefaultsApplied | null | undefined,
			suggestedModelId?: string | null,
		) => {
			try {
				if (applied !== undefined) return;
				const current = await desktopResult<{
					values?: { hosting?: string | null };
				}>({ op: "config.get" });
				if (current?.values?.hosting) return;
				let models = getModelsForHostingProvider(connected);
				if (models.length === 0) {
					await useModelsStore.getState().fetchModels(apiConfig.baseUrl, true);
					models = getModelsForHostingProvider(connected);
				}
				if (models.length === 0) return;
				const preferred =
					(suggestedModelId || "").trim() ||
					models.find((model) => model.recommended)?.id ||
					models[0].id;
				await updateConfig.mutateAsync({
					hosting: connected,
					model_name: preferred,
				});
				await queryClient.invalidateQueries({ queryKey: ["config"] });
				await queryClient.invalidateQueries({
					queryKey: ["desktop", "session-preview"],
				});
			} catch {
				// Leave the user where they were; Settings > Models remains reachable.
			}
		},
		[queryClient, updateConfig],
	);

	const resolution = resolveModelProviderLogin(id, providers.data ?? [], claim);
	const suggestedModelRef = useRef<string | null | undefined>(
		resolution.row?.suggested_model?.id,
	);
	suggestedModelRef.current = resolution.row?.suggested_model?.id;

	const { flow: flowHandle, state: flow } = useSignInSession(id, () => ({
		start: (providerId: string) =>
			desktopResult<AuthOperation>({ op: "auth.start", provider: providerId }),
		read: (operationId: string) =>
			desktopResult<AuthOperation>({ op: "auth.status", id: operationId }),
		cancel: (operationId: string) =>
			desktopResult({ op: "auth.cancel", id: operationId }),
		open: (operationId: string, reopen: boolean) =>
			openAuthorization(operationId, reopen),
		poll: pollAuthOperation,
		onSucceeded: (operation) => {
			refreshAfterSignIn();
			void adoptDefault(
				id,
				operation.defaults_applied,
				suggestedModelRef.current,
			);
		},
	}));

	const flowNeedsInteractiveDialog =
		flow.phase === "active" &&
		Boolean(flow.operation) &&
		(flow.openFailed ||
			Boolean(flow.operation && deviceCodeOf(flow.operation)) ||
			Boolean(
				flow.operation?.input_required &&
					!(
						flow.operation.input_optional ??
						(Boolean(resolution.method?.paste_fallback) &&
							!resolution.method?.requires_secret_input)
					),
			));

	// Auto-close any single-layer interactive dialog once the provider connects,
	// and escalate to a single-layer dialog only when the flow needs device-code,
	// paste-input, or manual link recovery (zero Settings detour, D4).
	useEffect(() => {
		if (resolution.status === "connected") {
			setDetailDialogOpen(false);
			setInteracted(false);
			return;
		}
		if (interacted && flowNeedsInteractiveDialog) {
			setDetailDialogOpen(true);
		}
	}, [resolution.status, interacted, flowNeedsInteractiveDialog]);

	const onAction = useCallback(() => {
		const current = resolveCurrent();
		if (current.fallback || current.action?.kind === "settings") {
			openSettings(providerLoginSettingsTarget("model_provider"));
			return;
		}
		if (
			current.action?.kind !== "sign_in" ||
			!current.method ||
			!current.action.startId
		) {
			return;
		}
		// Read live session phase synchronously so same-tick rapid clicks cannot
		// double-start auth; allow reopening a dismissed interactive dialog (device
		// code / paste / failed browser open) without restarting the operation.
		const liveState = flowHandle.getState();
		if (liveState.phase === "starting" || liveState.phase === "active") {
			if (
				liveState.phase === "active" &&
				(current.method.kind === "device" ||
					liveState.openFailed ||
					Boolean(liveState.operation && deviceCodeOf(liveState.operation)) ||
					Boolean(liveState.operation?.input_required))
			) {
				setDetailDialogOpen(true);
			}
			return;
		}
		// Deliberate clicks from `idle` OR `settled` (failed retry or stale re-auth)
		// always start cleanly (M1).
		setInteracted(true);
		if (current.method.kind === "device") {
			setDetailDialogOpen(true);
		}
		// `auth.start` takes `method.id`, not the chooser's `method_id` (m3).
		void flowHandle.start(current.action.startId);
	}, [resolveCurrent, flowHandle]);

	if (providers.isPending) {
		return <InlineProviderLoginPlaceholder kind="model_provider" />;
	}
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

	const baseStatusLabel =
		resolution.status === "connected"
			? resolution.row.state === "env_key"
				? t("ui.providers.provider_catalog.api_key_saved")
				: t("ui.providers.provider_catalog.signed_in")
			: resolution.status === "stale"
				? t("ui.providers.provider_labels.needs_re_authentication")
				: resolution.status === "disconnected"
					? t("ui.providers.provider_labels.needs_sign_in")
					: t("ui.providers.provider_labels.unavailable");

	const flowRunning = flow.phase === "starting" || flow.phase === "active";
	let statusLabel = baseStatusLabel;
	if (interacted && resolution.status !== "connected") {
		if (
			flow.phase === "starting" ||
			(flow.phase === "active" &&
				!flow.operation?.auth_url &&
				!(flow.operation && deviceCodeOf(flow.operation)))
		) {
			statusLabel =
				resolution.method.kind === "device"
					? t("ui.providers.provider_detail.getting_a_code")
					: t("ui.providers.provider_detail.opening_your_browser");
		} else if (flow.phase === "active") {
			statusLabel = t(
				"ui.providers.provider_detail.finish_signing_in_with_your_browser",
			);
		} else if (
			flow.phase === "settled" &&
			(flow.error || flow.operation?.state !== "succeeded")
		) {
			statusLabel =
				flow.error ??
				(flow.operation
					? unfinishedMessage(flow.operation, name)
					: baseStatusLabel);
		}
	}

	const actionLabel =
		resolution.action?.kind === "sign_in"
			? resolution.status === "stale"
				? t("ui.providers.provider_detail.sign_in_again")
				: t("ui.providers.provider_catalog.sign_in")
			: resolution.action?.kind === "settings"
				? t("ui.chat.voice.open_settings")
				: undefined;
	const actionVariant =
		resolution.action?.kind === "sign_in" ? "primary" : "outline";

	const canReopenInteractive =
		flow.phase === "active" &&
		!detailDialogOpen &&
		(resolution.method.kind === "device" || flowNeedsInteractiveDialog);

	return (
		<>
			<InlineProviderLoginCard
				value={value}
				view={{
					name,
					description,
					// Real brand artwork (OpenRouter, Kimi, OpenAI, Anthropic, ...) in
					// the same 32px tile as the provider lists; `ProviderMark` keeps
					// the two-letter monogram only for providers without artwork.
					icon: <ProviderMark id={resolution.row.id} brand={name} />,
					status: resolution.status,
					statusLabel,
					actionLabel,
					actionVariant,
					onAction: actionLabel ? onAction : undefined,
					actionDisabled:
						providers.isFetching || (flowRunning && !canReopenInteractive),
				}}
			/>
			{detailDialogOpen && resolution.row ? (
				<BaseDialog
					open
					onClose={() => setDetailDialogOpen(false)}
					maxWidth="sm"
					fullWidth
					title={name}
				>
					<ProviderDetail
						provider={resolution.row}
						onDone={() => setDetailDialogOpen(false)}
					/>
				</BaseDialog>
			) : null}
		</>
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
	const catalogAvailable = integrations.route === "catalog";
	const { list, queryKey, catalogCwd, cwdArg } = usePluginItems({
		enabled: pluginsEnabled,
		catalogCwd: integrations.catalogCwd,
		resolvingCwd: integrations.resolvingCwd,
	});
	const install = usePluginInstall({
		enabled: pluginsEnabled && catalogAvailable,
		queryKey,
		catalogCwd,
		cwdArg,
	});
	const queryClient = useQueryClient();
	const dark = useAppearanceIsDark();
	const document = integrations.document;
	const servers = document?.servers ?? [];
	const operations = document?.operations ?? [];
	const grantRunning = operations.some((op) => op.status === "running");

	const [starting, setStarting] = useState(false);
	const [installing, setInstalling] = useState(false);
	const [installError, setInstallError] = useState<string | null>(null);
	const [directSignIn, setDirectSignIn] = useState<DirectMcpSignIn | null>(
		null,
	);
	const [observedUpdateCount, setObservedUpdateCount] = useState(0);
	const [dialog, setDialog] = useState<McpSignInTarget | null>(null);
	const integrationsQueryKey = useMemo(
		() =>
			integrations.route === "catalog"
				? mcpCatalogKeys.catalog(
						integrations.catalogCwd,
						integrations.sessionId,
					)
				: integrations.route === "session" && integrations.sessionId
					? mcpKeys.list(integrations.sessionId)
					: null,
		[integrations.route, integrations.catalogCwd, integrations.sessionId],
	);
	const [signInPhase, setSignInPhase] = useState<SignInPhase>({
		kind: "starting",
	});
	const [signInOperationId, setSignInOperationId] = useState<string | null>(
		null,
	);
	const inFlightRef = useRef(false);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const closeDialog = useCallback(() => {
		setDialog(null);
		setSignInOperationId(null);
	}, []);

	const resolveCurrent = useCallback((): McpPluginLoginResolution => {
		const currentDocument = integrations.readDocument() ?? document;
		const cached = queryClient.getQueryData<DesktopPlugin[]>(queryKey);
		const plugins = list.isPlaceholderData ? [] : (cached ?? list.data ?? []);
		return resolveMcpPluginLogin(
			id,
			plugins,
			currentDocument?.servers ?? [],
			currentDocument?.operations ?? [],
			integrations.memories,
			{ catalogAvailable },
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
		catalogAvailable,
	]);

	const resolution = resolveMcpPluginLogin(
		id,
		list.isPlaceholderData ? [] : (list.data ?? []),
		servers,
		operations,
		integrations.memories,
		{ catalogAvailable },
	);

	// Pre-confirm dialog checks volatile `providerLoginIdentity`; once running,
	// `providerLoginIdentity` is undefined so `row.status -> connecting` never
	// tears down the active dialog (M2).
	const dialogRow =
		dialog && servers.find((server) => mcpTargetMatches(server, dialog));
	useEffect(() => {
		if (dialog && !dialogRow) closeDialog();
	}, [dialog, dialogRow, closeDialog]);

	// Track an active dialog operation and auto-close on completion so the user
	// stays in chat watching the card turn Connected (D4).
	useEffect(() => {
		if (!signInOperationId) return;
		const operation =
			operations.find((op) => op.id === signInOperationId) ?? null;
		if (operation?.status === "complete") {
			closeDialog();
			return;
		}
		setSignInPhase({ kind: "running", operation });
	}, [operations, signInOperationId, closeDialog]);

	useEffect(() => {
		if (
			dialog &&
			signInPhase.kind !== "confirm_reauth" &&
			resolution.status === "connected"
		) {
			closeDialog();
		}
	}, [dialog, signInPhase.kind, resolution.status, closeDialog]);

	// Observe cache updates (including deeply-equal refetches where structural
	// sharing preserves the document reference) while a direct sign-in is active.
	const watchingDirectSignIn = directSignIn !== null;
	useEffect(() => {
		if (!watchingDirectSignIn || !integrationsQueryKey) {
			setObservedUpdateCount(0);
			return;
		}
		return queryClient.getQueryCache().subscribe((event) => {
			if (
				event.type === "updated" &&
				event.action.type === "success" &&
				event.query ===
					queryClient
						.getQueryCache()
						.find({ queryKey: integrationsQueryKey, exact: true })
			) {
				setObservedUpdateCount(event.query.state.dataUpdateCount);
			}
		});
	}, [watchingDirectSignIn, integrationsQueryKey, queryClient]);

	// Watch an in-flight direct sign-in using static `visibleIntegrationIdentity`
	// so `row.status -> connecting` never drops the fallback watcher (M2).
	useEffect(() => {
		if (!directSignIn) return;
		if (resolution.status === "connected") {
			setDirectSignIn(null);
			return;
		}
		const liveDocument = integrations.readDocument() ?? document;
		const liveServers = liveDocument?.servers ?? servers;
		const liveOperations = liveDocument?.operations ?? operations;
		const matchingRow = liveServers.find(
			(server) =>
				server.name === directSignIn.name &&
				visibleIntegrationIdentity(server) === directSignIn.identity,
		);
		if (!matchingRow) {
			setDirectSignIn(null);
			return;
		}
		const op = directSignIn.operationId
			? (liveOperations.find((item) => item.id === directSignIn.operationId) ??
				null)
			: runningOperationFor(directSignIn.name, liveOperations);
		if (op) {
			if (op.status === "running") {
				if (op.browser_opened === false) {
					setDirectSignIn(null);
					setSignInPhase({ kind: "running", operation: op });
					setSignInOperationId(op.id);
					setDialog({
						name: directSignIn.name,
						identity: directSignIn.identity,
						action: directSignIn.action,
					});
					return;
				}
				if (!directSignIn.seenActive) {
					setDirectSignIn((current) =>
						current ? { ...current, seenActive: true } : current,
					);
				}
				return;
			}
			setDirectSignIn(null);
			return;
		}
		if (matchingRow.status === "connecting") {
			if (!directSignIn.seenActive) {
				setDirectSignIn((current) =>
					current ? { ...current, seenActive: true } : current,
				);
			}
			return;
		}
		const currentUpdateCount = Math.max(
			observedUpdateCount,
			integrationsQueryKey
				? (queryClient.getQueryState(integrationsQueryKey)?.dataUpdateCount ??
						0)
				: 0,
		);
		// Wait for a post-start refresh (or a previously observed active operation
		// or `connecting` row) before treating an absent operation as settled so an
		// immediate pre-refetch render with `operations: []` keeps watching.
		if (
			directSignIn.seenActive ||
			currentUpdateCount > directSignIn.armedUpdateCount
		) {
			setDirectSignIn(null);
		}
	}, [
		directSignIn,
		resolution.status,
		integrations.readDocument,
		document,
		operations,
		servers,
		integrationsQueryKey,
		queryClient,
		observedUpdateCount,
	]);

	const startDialogSignIn = useCallback(
		async (name: string, action: "login" | "reauth") => {
			if (inFlightRef.current) return;
			inFlightRef.current = true;
			setSignInPhase({ kind: "starting" });
			setSignInOperationId(null);
			try {
				const operationId = await integrations.control({ action, name });
				if (!mountedRef.current) return;
				if (operationId) setSignInOperationId(operationId);
				else setSignInPhase({ kind: "running", operation: null });
			} catch (cause) {
				if (!mountedRef.current) return;
				if (
					cause instanceof DesktopControlError &&
					cause.code === "oauth_unsupported"
				) {
					integrations.markNeedsKey(name);
				}
				setSignInPhase({
					kind: "refused",
					message: integrationFailureMessage("grant", cause, grantRunning),
				});
			} finally {
				inFlightRef.current = false;
			}
		},
		[integrations.control, integrations.markNeedsKey, grantRunning],
	);

	const startDirectSignIn = useCallback(
		async (row: IntegrationRow, action: "login" | "reauth") => {
			const staticTarget: McpSignInTarget = {
				name: row.name,
				identity: visibleIntegrationIdentity(row),
				action,
			};
			inFlightRef.current = true;
			setStarting(true);
			setInstallError(null);
			try {
				const operationId = await integrations.control({
					action,
					name: row.name,
				});
				if (!mountedRef.current) return;
				const liveDocument = integrations.readDocument() ?? document;
				const liveOps = liveDocument?.operations ?? operations;
				const liveRow =
					liveDocument?.servers.find(
						(server) =>
							server.name === staticTarget.name &&
							visibleIntegrationIdentity(server) === staticTarget.identity,
					) ?? null;
				const op =
					(operationId
						? liveOps.find((item) => item.id === operationId)
						: null) ?? runningOperationFor(row.name, liveOps);
				if (op && op.status === "running" && op.browser_opened === false) {
					setSignInPhase({ kind: "running", operation: op });
					setSignInOperationId(op.id);
					setDialog(staticTarget);
					return;
				}
				if (!op || op.status === "running") {
					if (!op && resolveCurrent().status === "connected") return;
					const armedUpdateCount = integrationsQueryKey
						? (queryClient.getQueryState(integrationsQueryKey)
								?.dataUpdateCount ?? 0)
						: 0;
					setObservedUpdateCount(armedUpdateCount);
					setDirectSignIn({
						...staticTarget,
						operationId: operationId ?? op?.id ?? null,
						seenActive: Boolean(op) || liveRow?.status === "connecting",
						armedUpdateCount,
					});
				}
			} catch (cause) {
				if (!mountedRef.current) return;
				if (
					cause instanceof DesktopControlError &&
					cause.code === "oauth_unsupported"
				) {
					integrations.markNeedsKey(row.name);
				}
				// Surface refused starts in a single-layer dialog over chat so the
				// sanitized failure reason and Try again remain reachable.
				setSignInPhase({
					kind: "refused",
					message: integrationFailureMessage("grant", cause, grantRunning),
				});
				setSignInOperationId(null);
				setDialog(staticTarget);
			} finally {
				inFlightRef.current = false;
				if (mountedRef.current) setStarting(false);
			}
		},
		[
			integrations.control,
			integrations.readDocument,
			integrations.markNeedsKey,
			document,
			operations,
			grantRunning,
			resolveCurrent,
			integrationsQueryKey,
			queryClient,
		],
	);

	const onAction = useCallback(() => {
		const current = resolveCurrent();
		if (current.fallback || current.action?.kind === "settings") {
			openSettings(providerLoginSettingsTarget("mcp_plugin"));
			return;
		}
		// Single-flight dedupe while an install, start, direct sign-in, or dialog is live.
		if (
			inFlightRef.current ||
			starting ||
			installing ||
			install.isPending ||
			directSignIn !== null ||
			dialog !== null
		) {
			return;
		}
		if (current.action?.kind === "install") {
			if (!catalogAvailable) {
				openSettings(providerLoginSettingsTarget("mcp_plugin"));
				return;
			}
			inFlightRef.current = true;
			setInstalling(true);
			setInstallError(null);
			void install
				.mutateAsync(current.id)
				.then(async (items) => {
					if (!mountedRef.current) return;
					let currentDocument = integrations.readDocument() ?? document;
					const installedPlugin = items.find(
						(item) => item.id === current.id && item.installed,
					);
					if (
						installedPlugin?.server_name &&
						!currentDocument?.servers.some(
							(server) => server.name === installedPlugin.server_name,
						)
					) {
						await queryClient.refetchQueries({
							queryKey: mcpCatalogKeys.all,
							type: "active",
						});
						if (!mountedRef.current) return;
						currentDocument = integrations.readDocument() ?? document;
					}
					const currentPlugins =
						queryClient.getQueryData<DesktopPlugin[]>(queryKey) ?? items;
					const afterInstall = resolveMcpPluginLogin(
						current.id,
						currentPlugins,
						currentDocument?.servers ?? [],
						currentDocument?.operations ?? [],
						integrations.memories,
						{ catalogAvailable },
					);
					if (
						!afterInstall.fallback &&
						afterInstall.action?.kind === "login" &&
						afterInstall.row
					) {
						await startDirectSignIn(afterInstall.row, "login");
					}
				})
				.catch(() => {
					if (!mountedRef.current) return;
					setInstallError(
						t("ui.plugins.install_error", {
							name: current.plugin?.name ?? current.id,
						}),
					);
				})
				.finally(() => {
					inFlightRef.current = false;
					if (mountedRef.current) setInstalling(false);
				});
			return;
		}
		const row = current.row;
		if (!row) return;
		if (current.action?.kind === "reauth") {
			// Reauth replaces an existing grant: confirm in a single-layer dialog
			// directly over chat (zero Settings detour, zero nested modals, D4).
			setInstallError(null);
			setSignInPhase({ kind: "confirm_reauth" });
			setSignInOperationId(null);
			setDialog({
				name: row.name,
				identity: visibleIntegrationIdentity(row),
				action: "reauth",
				providerLoginIdentity: current.identity ?? undefined,
			});
			return;
		}
		if (current.action?.kind !== "login") return;
		const running = operations.find(
			(op) => op.name === row.name && op.status === "running",
		);
		if (running && isSignInAction(running)) {
			if (running.authorization_url && running.browser_opened !== false) {
				void openUrlTarget(running.authorization_url);
				return;
			}
			setSignInPhase({ kind: "running", operation: running });
			setSignInOperationId(running.id);
			setDialog({
				name: row.name,
				identity: visibleIntegrationIdentity(row),
				action: "login",
			});
			return;
		}
		void startDirectSignIn(row, "login");
	}, [
		resolveCurrent,
		starting,
		installing,
		install,
		directSignIn,
		dialog,
		catalogAvailable,
		integrations.readDocument,
		integrations.memories,
		document,
		queryClient,
		queryKey,
		operations,
		startDirectSignIn,
	]);

	if (
		capabilities.isLoading ||
		integrations.resolvingCwd ||
		integrations.isLoading ||
		(pluginsEnabled && list.isPending)
	) {
		return <InlineProviderLoginPlaceholder kind="mcp_plugin" />;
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
		? integrationStatus(resolution.row, operations, integrations.memories)
		: null;
	const isConnected = resolution.status === "connected";
	const busy =
		!isConnected &&
		(starting ||
			installing ||
			install.isPending ||
			directSignIn !== null ||
			Boolean(statusView?.busy));

	// A connected card is authoritative and never displays "Signing in…" while
	// an earlier `directSignIn` watch clears.
	const statusLabel = isConnected
		? (statusView?.label ??
			t("ui.settings.integrations.integration_model.connected"))
		: installing || install.isPending
			? t("ui.plugins.installing")
			: installError
				? installError
				: starting || directSignIn !== null
					? statusView?.busy
						? statusView.label
						: t("ui.settings.integrations.integration_model.signing_in")
					: statusView?.busy
						? statusView.label
						: resolution.status === "stale"
							? t("ui.providers.provider_labels.needs_re_authentication")
							: resolution.status === "unknown"
								? t(
										"ui.settings.integrations.integration_model.status_unavailable",
									)
								: resolution.action?.kind === "install"
									? t(
											"ui.settings.integrations.integration_model.not_connected",
										)
									: resolution.status === "disconnected"
										? statusView &&
											(statusView.tone === "warning" ||
												statusView.tone === "danger")
											? statusView.label
											: t(
													"ui.settings.integrations.integration_model.needs_sign_in",
												)
										: (statusView?.label ??
											t(
												"ui.settings.integrations.integration_model.needs_sign_in",
											));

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
	const actionVariant =
		resolution.action?.kind === "settings" ? "outline" : "primary";

	return (
		<>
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
					actionVariant,
					onAction: actionLabel ? onAction : undefined,
					actionDisabled: list.isFetching || busy,
				}}
			/>
			{dialog && dialogRow ? (
				<IntegrationSignInDialog
					name={dialog.name}
					keyRoute={offersKey(dialogRow)}
					phase={signInPhase}
					onStart={() => {
						if (inFlightRef.current) return;
						const liveRow = (
							integrations.readDocument() ?? document
						)?.servers.find((server) => mcpTargetMatches(server, dialog));
						if (!liveRow) {
							closeDialog();
							return;
						}
						// Drop volatile pre-confirm pinning before control starts so
						// `row.status -> connecting` never dismisses this dialog (M2).
						if (dialog.providerLoginIdentity !== undefined) {
							setDialog((current) =>
								current && current.providerLoginIdentity !== undefined
									? { ...current, providerLoginIdentity: undefined }
									: current,
							);
						}
						void startDialogSignIn(dialog.name, dialog.action);
					}}
					onCancel={(operationId) =>
						void integrations
							.control({ action: "cancel", operationId })
							.catch(() => undefined)
					}
					onOpenLink={(url) => void openUrlTarget(url)}
					onClose={() => closeDialog()}
				/>
			) : null}
		</>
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
