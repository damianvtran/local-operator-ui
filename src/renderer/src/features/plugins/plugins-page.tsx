import { hasPluginArtwork } from "@assets/plugin-logos";
import { isLoopbackBackendUrl } from "@features/chat/ask-command";
import type { IntegrationRow } from "@features/settings/components/integrations/integration-model";
import { closeSettingsDialog } from "@features/settings/settings-dialog-store";
import { retryDesktopQuery } from "@shared/api/local-operator/backend-error";
import {
	DesktopControlError,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	mcpCatalogKeys,
	mcpTransportCwd,
} from "@shared/api/local-operator/mcp-catalog";
import { Button } from "@shared/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "@shared/components/ui/dropdown-menu";
import { Input } from "@shared/components/ui/input";
import { USER_TEXT_ALIGN, t, userTextDir } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Search, X } from "lucide-react";
import {
	type ReactNode,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useNavigate } from "react-router-dom";
import type { DesktopRequest } from "../../../../shared/desktop-contract";
import type {
	DesktopControlResult,
	DesktopPlugin,
	DesktopPluginsResponse,
} from "../../../../shared/desktop-control-contract";
import {
	PluginDocsLink,
	PluginTile,
	localizedPluginSummary,
	wrapPluginAction,
} from "./plugin-tile";
import {
	type PluginFilters,
	canInstallPlugin,
	filterPluginDirectory,
	hideDuplicateInstalledDiscovery,
	installedShelfServer,
	pluginCategories,
	pluginChatDraft,
	pluginDirectory,
	pluginDocsUrl,
	providerSetupDraft,
} from "./plugins-model";
import {
	type ProviderSetupController,
	useProviderSetup,
} from "./use-provider-setup";

export const pluginsQueryKey = ["desktop", "plugins"] as const;
export const pluginGridClass =
	"grid grid-cols-1 gap-x-6 @min-[37.5rem]/plugins:grid-cols-2 @min-[57rem]/plugins:grid-cols-3";
const EMPTY_PLUGINS: readonly DesktopPlugin[] = [];
type InstallFocus = { pluginId: string; serverName: string | null };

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

/** Share the curated shelf's cache key and request between Settings and inline UI. */
export function usePluginItems({
	enabled,
	catalogCwd: requestedCwd,
	resolvingCwd,
}: {
	enabled: boolean;
	catalogCwd: string | null;
	resolvingCwd: boolean;
}) {
	const catalogCwd = mcpTransportCwd(requestedCwd);
	const queryKey = useMemo(
		() => [...pluginsQueryKey, catalogCwd] as const,
		[catalogCwd],
	);
	const cwdArg = useMemo(
		() => (catalogCwd ? { cwd: catalogCwd } : {}),
		[catalogCwd],
	);
	const list = useQuery({
		queryKey,
		enabled: enabled && !resolvingCwd,
		placeholderData: (previous) => previous,
		queryFn: () => pluginItems({ op: "plugins.list", ...cwdArg }),
		retry: retryDesktopQuery,
	});
	return { list, queryKey, catalogCwd, cwdArg };
}

/** Share the curated shelf's install mutation between Settings and inline UI. */
export function usePluginInstall({
	enabled,
	queryKey,
	catalogCwd,
	cwdArg,
	onInstalled,
}: {
	enabled: boolean;
	queryKey: readonly unknown[];
	catalogCwd: string | null;
	cwdArg: { cwd?: string };
	onInstalled?: (items: DesktopPlugin[], id: string) => void;
}) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (id: string) => {
			if (!enabled) throw new Error("Plugins capability unavailable");
			// The install is still global. Lending cwd asks the server to check for
			// a project shadow as well as a collision in the home configuration.
			return pluginItems({ op: "plugins.install", id, ...cwdArg });
		},
		onMutate: () => queryClient.cancelQueries({ queryKey, exact: true }),
		onSuccess: async (items, id) => {
			queryClient.setQueryData(queryKey, items);
			// A global install can affect both lenses and the composer MCP picker.
			void queryClient.invalidateQueries({
				queryKey: pluginsQueryKey,
				predicate: (query) =>
					query.queryKey.at(pluginsQueryKey.length) !== catalogCwd,
			});
			await queryClient.invalidateQueries({ queryKey: mcpCatalogKeys.all });
			onInstalled?.(items, id);
		},
	});
}

export function usePluginDirectory({
	servers,
	keepStandalone,
	catalogCwd: requestedCwd,
	catalogManagementAvailable,
	resolvingCwd,
	setupController,
}: {
	servers: readonly IntegrationRow[];
	keepStandalone: (row: IntegrationRow) => boolean;
	catalogCwd: string | null;
	catalogManagementAvailable: boolean;
	resolvingCwd: boolean;
	setupController: ProviderSetupController;
}) {
	useI18nLocale();
	const navigate = useNavigate();
	const capabilities = useDesktopCapabilities();
	const enabled = desktopFeatureEnabled(capabilities.data, "plugins");
	const { list, queryKey, catalogCwd, cwdArg } = usePluginItems({
		enabled,
		catalogCwd: requestedCwd,
		resolvingCwd,
	});
	const { health } = setupController;
	const localDraftAvailable =
		desktopFeatureEnabled(capabilities.data, "session_catalogue", 2) &&
		Boolean(window.api?.desktop && health?.snapshot?.pairing.available) &&
		isLoopbackBackendUrl(health?.snapshot?.url);
	const setupAvailable = {
		outlook:
			localDraftAvailable &&
			desktopFeatureEnabled(capabilities.data, "native_plugins"),
		gcloud:
			localDraftAvailable &&
			desktopFeatureEnabled(capabilities.data, "gcloud_chat_setup"),
	};
	const installTrigger = useRef<HTMLButtonElement | null>(null);
	const grid = useRef<HTMLUListElement | null>(null);
	const [installFocus, setInstallFocus] = useState<InstallFocus | null>(null);
	const install = usePluginInstall({
		enabled,
		queryKey,
		catalogCwd,
		cwdArg,
		onInstalled: (items, id) => {
			const restoreFocus = document.activeElement === installTrigger.current;
			const installed = items.find((item) => item.id === id && item.installed);
			if (restoreFocus && installed) {
				setInstallFocus({
					pluginId: id,
					serverName: installedShelfServer(installed),
				});
			}
		},
	});

	const googleCloudNote = useId();
	const setupLabelPrefix = useId();
	const search = useRef<HTMLInputElement>(null);
	const [query, setQuery] = useState("");
	const [installedOnly, setInstalledOnly] = useState(false);
	const [selectedCategory, setCategory] =
		useState<PluginFilters["category"]>("all");
	const shelfPending = enabled && (resolvingCwd || list.isPending);
	const items =
		enabled && !resolvingCwd ? (list.data ?? EMPTY_PLUGINS) : EMPTY_PLUGINS;
	const hasNativeSetup = items.some(
		(plugin) => pluginChatDraft(plugin, setupAvailable) !== null,
	);
	const providerSetup = useProviderSetup(
		localDraftAvailable &&
			Boolean(health?.online && health.snapshot?.instanceId) &&
			desktopFeatureEnabled(capabilities.data, "aida", 1) &&
			!list.isPlaceholderData &&
			!list.isError &&
			(hasNativeSetup ||
				items.some((plugin) => providerSetupDraft(plugin) !== null)),
		setupController,
	);
	// A previous folder's shelf (placeholderData) and legacy session rows
	// without endpoints cannot establish a provider grouping for this lens.
	const currentCatalog = catalogManagementAvailable && !list.isPlaceholderData;
	const entries = pluginDirectory(
		items,
		servers,
		currentCatalog,
		keepStandalone,
	);
	const categories = pluginCategories(items);
	const category =
		categories.find((item) => item === selectedCategory) ?? "all";
	const filtered = filterPluginDirectory(
		entries,
		{ query, installedOnly, category },
		localizedPluginSummary,
	);
	// Unmatched standalone rows still need the old duplicate-status fallback.
	const visible = currentCatalog
		? hideDuplicateInstalledDiscovery(
				filtered,
				installedOnly ? undefined : hasPluginArtwork,
			)
		: filtered;
	useLayoutEffect(() => {
		if (!installFocus) return;
		if (
			document.activeElement === document.body ||
			document.activeElement === installTrigger.current
		) {
			// The install reply names a destination for focus, not authorization.
			// Only the MCP controller can supply the destination and its controls.
			const server = catalogManagementAvailable
				? servers.find(
						(row) =>
							row.name === installFocus.serverName && row.scope === "global",
					)
				: undefined;
			const tiles = Array.from(
				grid.current?.querySelectorAll<HTMLElement>(
					"[data-integration], [data-plugin-id]",
				) ?? [],
			);
			const managed =
				server &&
				tiles.find((tile) => tile.dataset.integration === server.name);
			if (server && !managed && (query.trim() !== "" || category !== "all")) {
				// An alias or category can hide the neutral row. Reveal it once for
				// the completed install, without giving it discovery metadata.
				setQuery("");
				setCategory("all");
				return;
			}
			const row =
				managed ??
				tiles.find((tile) => tile.dataset.pluginId === installFocus.pluginId);
			(
				row?.querySelector<HTMLElement>(
					"[data-integration-action], [data-integration-menu]",
				) ?? row
			)?.focus();
		}
		setInstallFocus(null);
	}, [installFocus, catalogManagementAvailable, servers, query, category]);
	const categoryLabel = (value: PluginFilters["category"]) =>
		value === "all"
			? t("ui.plugins.category_all")
			: t(`ui.plugins.category.${value}`);
	const hasFilters = query.trim() !== "" || category !== "all";
	const clearFilters = () => {
		setQuery("");
		setCategory("all");
		setInstalledOnly(false);
	};
	const clearSearch = () => {
		setQuery("");
		search.current?.focus();
	};
	const resetFilters = () => {
		clearFilters();
		search.current?.focus();
	};

	const renderRow = (plugin: DesktopPlugin, grouped: boolean) => {
		// MCP and native sign-in are distinct, even on the same provider card.
		const configuredMcp = grouped && plugin.kind === "mcp";
		const canInstall =
			!configuredMcp && !list.isPlaceholderData && canInstallPlugin(plugin);
		const docsUrl = !configuredMcp && pluginDocsUrl(plugin.docs_url);
		const error =
			!configuredMcp && install.variables === plugin.id && install.error;
		const installing = install.variables === plugin.id && install.isPending;
		const draft = pluginChatDraft(plugin, setupAvailable);
		const canSetUpWithAida =
			!configuredMcp &&
			providerSetup.available &&
			providerSetupDraft(plugin) !== null;
		const canNativeSetupWithAida = Boolean(draft) && providerSetup.available;
		const setupLabel = `${setupLabelPrefix}-${plugin.id}`;
		const isGoogle = plugin.setup_action === "native_google";
		const providerManaged = plugin.setup_action === "provider_setup";
		const labelledByProvider =
			canSetUpWithAida || (canNativeSetupWithAida && !isGoogle);
		// Older native descriptions promise broader scopes than these workflows.
		// For other rows, backend prose is search metadata, not localized UI copy.
		const description = isGoogle
			? t("ui.plugins.google_verification")
			: plugin.setup_action === "native_microsoft"
				? setupAvailable.outlook
					? t("ui.plugins.microsoft_note")
					: t("ui.plugins.microsoft_unavailable")
				: localizedPluginSummary(plugin.id);

		return (
			<PluginTile
				plugin={plugin}
				key={`plugin:${plugin.id}`}
				className={cn(grouped && "w-full max-w-full border-b-0 py-0")}
			>
				<div className="flex min-h-6 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
					<h2
						id={labelledByProvider ? `${setupLabel}-provider` : undefined}
						className={cn(
							USER_TEXT_ALIGN,
							"min-w-0 break-words text-body font-semibold text-ink",
						)}
						dir="auto"
					>
						{plugin.name}
					</h2>
					{configuredMcp ? (
						<PluginDocsLink plugin={plugin} compact />
					) : plugin.installed ? (
						<span className="text-meta text-ink-dim">
							{t(
								plugin.enabled ? "ui.plugins.installed" : "ui.plugins.disabled",
							)}
						</span>
					) : providerManaged && !canSetUpWithAida ? (
						<span className="text-meta text-ink-dim">
							{t("ui.plugins.docs_only")}
						</span>
					) : null}
				</div>
				{description && (
					<p
						className={cn(
							USER_TEXT_ALIGN,
							"break-words text-body-sm text-ink-muted",
						)}
						dir="auto"
					>
						{description}
					</p>
				)}
				{providerManaged &&
					!configuredMcp &&
					(plugin.id === "slack" || plugin.id === "hubspot") && (
						<p className="text-body-sm text-ink-muted">
							{t("ui.plugins.provider_setup_note")}
						</p>
					)}
				{isGoogle && draft && (
					<p id={googleCloudNote} className="text-body-sm text-ink-muted">
						{t("ui.plugins.gcloud_note")}
					</p>
				)}
				{error && (
					<p role="alert" className="text-body-sm text-danger">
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
				{!configuredMcp && providerSetup.error?.id === plugin.id && (
					<p role="alert" className="text-body-sm text-danger">
						{providerSetup.error.text}
					</p>
				)}
				{(canInstall || draft || canSetUpWithAida || docsUrl) && (
					<div className="flex min-w-0 flex-wrap items-center gap-2 pt-1.5">
						{canInstall && (
							<Button
								type="button"
								variant="tonal"
								size="sm"
								aria-disabled={install.isPending}
								className={cn(
									wrapPluginAction,
									"aria-disabled:text-ink-disabled",
								)}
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
						{draft && (
							<Button
								type="button"
								variant="tonal"
								size="sm"
								aria-disabled={
									canNativeSetupWithAida ? providerSetup.busy : undefined
								}
								aria-labelledby={
									canNativeSetupWithAida && !isGoogle
										? `${setupLabel} ${setupLabel}-provider`
										: undefined
								}
								aria-describedby={isGoogle ? googleCloudNote : undefined}
								className={cn(
									wrapPluginAction,
									canNativeSetupWithAida && "aria-disabled:text-ink-disabled",
								)}
								onClick={() => {
									if (canNativeSetupWithAida) {
										void providerSetup.start(plugin);
										return;
									}
									// Fallback when the chief of staff is unavailable: stage an
									// untargeted local draft without auto-sending.
									const id = useCanonicalSessionsStore
										.getState()
										.stageDraft(undefined, true);
									useConversationInputStore
										.getState()
										.setComposerText(id, draft);
									closeSettingsDialog();
									navigate("/chat");
								}}
							>
								<span
									id={
										canNativeSetupWithAida && !isGoogle ? setupLabel : undefined
									}
									className="min-w-0 [overflow-wrap:anywhere]"
								>
									{canNativeSetupWithAida
										? isGoogle
											? t("ui.plugins.gcloud_setup_with_chief", {
													name: providerSetup.name,
												})
											: t("ui.plugins.setup_with_chief", {
													name: providerSetup.name,
												})
										: t(
												isGoogle
													? "ui.plugins.gcloud_setup"
													: "ui.plugins.microsoft_setup",
											)}
								</span>
							</Button>
						)}
						{canSetUpWithAida && (
							<Button
								type="button"
								variant="tonal"
								size="sm"
								aria-disabled={providerSetup.busy}
								aria-labelledby={`${setupLabel} ${setupLabel}-provider`}
								className={cn(
									wrapPluginAction,
									"aria-disabled:text-ink-disabled",
								)}
								onClick={() => void providerSetup.start(plugin)}
							>
								<span
									id={setupLabel}
									className="min-w-0 [overflow-wrap:anywhere]"
								>
									{t("ui.plugins.setup_with_chief", {
										name: providerSetup.name,
									})}
								</span>
							</Button>
						)}
						<PluginDocsLink
							plugin={plugin}
							className={
								!(canInstall || draft || canSetUpWithAida) ? "-ms-2" : undefined
							}
						/>
					</div>
				)}
			</PluginTile>
		);
	};

	const renderEntry = (
		entry: (typeof visible)[number],
		renderServer: (
			server: IntegrationRow,
			grouped: boolean,
			nameMode?: "header" | "transport",
			separated?: boolean,
		) => ReactNode,
	) => {
		if (entry.kind === "configured") return renderServer(entry.server, false);
		const { plugin, servers } = entry;
		if (!servers.length) return renderRow(plugin, false);
		// Keep discovery and management siblings so overflow and credential targets
		// stay scoped to the server alone, while stacking cleanly on the title
		// column (`ms-9`) so secondary details never float mid-row.
		return (
			<li
				key={`group:${plugin.id}`}
				className="min-w-0 border-hairline border-b py-4"
			>
				<ul className="@container/provider flex flex-col">
					{renderRow(plugin, true)}
					{servers.map((row, index) =>
						renderServer(
							row,
							true,
							row === entry.headerServer
								? "header"
								: plugin.kind === "builtin" && row.name === plugin.id
									? "transport"
									: undefined,
							plugin.kind === "builtin" || index > 0,
						),
					)}
				</ul>
			</li>
		);
	};

	const renderToolbar = (actions: ReactNode) => (
		<div className="flex flex-wrap items-center gap-2">
			<div className="relative min-w-0 flex-[1_1_13rem] @min-[37.5rem]/plugins:max-w-sm">
				<Search
					aria-hidden="true"
					className="pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-ink-dim"
				/>
				<Input
					ref={search}
					type="search"
					inputSize="sm"
					aria-label={t("ui.plugins.search")}
					placeholder={t("ui.plugins.search")}
					value={query}
					dir={userTextDir(query)}
					disabled={entries.length === 0}
					className={cn(
						USER_TEXT_ALIGN,
						"ps-7 pe-7 [&::-webkit-search-cancel-button]:hidden",
					)}
					data-settings-escape-owner={query ? "" : undefined}
					onChange={(event) => setQuery(event.target.value)}
					onKeyDown={(event) => {
						if (event.key !== "Escape" || !query) return;
						event.preventDefault();
						clearSearch();
					}}
				/>
				{query && entries.length > 0 && (
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						className="absolute end-0 top-0"
						aria-label={t("ui.plugins.clear_search")}
						title={t("ui.plugins.clear_search")}
						onClick={clearSearch}
					>
						<X aria-hidden="true" />
					</Button>
				)}
			</div>
			<fieldset
				disabled={entries.length === 0}
				className="flex min-w-0 flex-wrap items-center gap-0.5"
			>
				<legend className="sr-only">{t("ui.plugins.scope")}</legend>
				<Button
					type="button"
					variant={installedOnly ? "ghost" : "tonal"}
					size="sm"
					className={wrapPluginAction}
					aria-pressed={!installedOnly}
					onClick={() => setInstalledOnly(false)}
				>
					{t("ui.plugins.scope_all")}
				</Button>
				<Button
					type="button"
					variant={installedOnly ? "tonal" : "ghost"}
					size="sm"
					className={wrapPluginAction}
					aria-pressed={installedOnly}
					onClick={() => setInstalledOnly(true)}
				>
					{t("ui.plugins.installed")}
				</Button>
			</fieldset>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						variant="ghost"
						size="sm"
						disabled={categories.length === 0}
						className={cn(
							wrapPluginAction,
							"disabled:[&_span]:text-ink-disabled disabled:[&_svg]:text-ink-disabled",
							category === "all"
								? "font-normal text-ink-dim hover:bg-row-hover hover:text-ink"
								: "bg-row-selected font-medium text-ink hover:bg-accent-wash hover:text-ink hover:[&_svg]:text-ink",
						)}
					>
						<CategoryChipText
							value={categoryLabel(category)}
							active={category !== "all"}
						/>
						<ChevronDown className="size-3! text-ink-dim" aria-hidden="true" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start">
					<DropdownMenuRadioGroup
						value={category}
						onValueChange={(value) =>
							setCategory(categories.find((item) => item === value) ?? "all")
						}
					>
						{(["all", ...categories] as const).map((item) => (
							<DropdownMenuRadioItem
								key={item}
								value={item}
								className="whitespace-normal break-words"
							>
								{categoryLabel(item)}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			{actions ? (
				<div className="ms-auto flex shrink-0 items-center gap-2">
					{actions}
				</div>
			) : null}
		</div>
	);
	const shelfFeedback = shelfPending ? (
		<output className="text-body-sm text-ink-muted">
			{t("ui.plugins.loading")}
		</output>
	) : enabled && list.isError && !list.data ? (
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
	) : null;
	const empty =
		visible.length === 0 && !shelfFeedback ? (
			<div className="flex flex-wrap items-center gap-2 py-2">
				<output className="text-body-sm text-ink-muted">
					{t(
						entries.length === 0
							? "ui.plugins.empty"
							: installedOnly && !hasFilters
								? "ui.plugins.installed_empty"
								: "ui.plugins.no_results",
					)}
				</output>
				{entries.length > 0 && (hasFilters || installedOnly) && (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={resetFilters}
					>
						{t("ui.plugins.reset_filters")}
					</Button>
				)}
			</div>
		) : null;
	return {
		renderToolbar,
		clearFilters,
		shelfFeedback,
		empty,
		renderEntry,
		grid,
		visible,
		// The management controller re-resolves intents against these live reads.
		install,
		items,
		list,
		queryKey,
		catalogManagementAvailable: currentCatalog,
		pluginsEnabled: enabled,
		pluginsCapabilitiesPending: capabilities.isLoading,
	};
}

// Same ICU chip label and ink steps as Notifications; the value may wrap.
function CategoryChipText({
	value,
	active,
}: { value: string; active: boolean }) {
	const text = t("ui.notifications.filter.chip", {
		label: t("ui.plugins.category"),
		value,
	});
	const at = text.lastIndexOf(value);
	if (at < 0) return <span>{text}</span>;
	return (
		<span className="min-w-0">
			<span className="text-ink-dim">{text.slice(0, at)}</span>
			<span className={active ? "font-medium text-ink" : "text-ink-muted"}>
				{value}
			</span>
			<span className="text-ink-dim">{text.slice(at + value.length)}</span>
		</span>
	);
}
