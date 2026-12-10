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
	fetchMcpCatalog,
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
import { useServerHealth } from "@shared/hooks/use-connectivity-status";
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
	declarationIdentity,
	filterPluginDirectory,
	pluginAction,
	pluginCategories,
	pluginChatDraft,
	pluginDirectory,
	pluginDocsUrl,
} from "./plugins-model";

export const pluginsQueryKey = ["desktop", "plugins"] as const;
export const pluginGridClass =
	"grid grid-cols-1 gap-x-6 @min-[37.5rem]/plugins:grid-cols-2 @min-[57rem]/plugins:grid-cols-3";
const EMPTY_PLUGINS: readonly DesktopPlugin[] = [];
type VerifiedShelf = { items: DesktopPlugin[]; declarations: string[] };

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

export function usePluginDirectory({
	servers,
	catalogCwd: requestedCwd,
	globalPath,
	resolvingCwd,
}: {
	servers: readonly IntegrationRow[];
	catalogCwd: string | null;
	globalPath?: string;
	resolvingCwd: boolean;
}) {
	useI18nLocale();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const capabilities = useDesktopCapabilities();
	const enabled = desktopFeatureEnabled(capabilities.data, "plugins");
	const catalogCwd = mcpTransportCwd(requestedCwd);
	// A cache entry for an earlier endpoint can still be used to discover the
	// shelf, but never as proof of the replacement declaration's identity.
	const revision =
		globalPath && servers.length > 0
			? JSON.stringify([globalPath, ...servers.map(declarationIdentity).sort()])
			: null;
	const queryKey = [...pluginsQueryKey, catalogCwd, revision];
	const { data: health } = useServerHealth();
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
	const cwdArg = catalogCwd ? { cwd: catalogCwd } : {};
	const list = useQuery<VerifiedShelf>({
		queryKey,
		enabled: enabled && !resolvingCwd,
		placeholderData: (previous) =>
			previous && { items: previous.items, declarations: [] },
		queryFn: async () => {
			const items = await pluginItems({ op: "plugins.list", ...cwdArg });
			const claimed = new Set(
				items.flatMap((plugin) =>
					plugin.installed && plugin.enabled && plugin.server_name
						? [plugin.server_name]
						: [],
				),
			);
			if (!globalPath || !servers.some((row) => claimed.has(row.name))) {
				return { items, declarations: [] };
			}
			// Neither GET carries a common provenance token. Bracket the shelf
			// read with declarations from the same cwd, ignoring live status. A
			// changed or unverifiable row keeps its own neutral MCP controls.
			try {
				const confirmed = await fetchMcpCatalog(catalogCwd, null);
				const declarations =
					confirmed.global_path === globalPath
						? confirmed.servers
								.filter((row) => claimed.has(row.name))
								.map(declarationIdentity)
						: [];
				return { items, declarations };
			} catch {
				return { items, declarations: [] };
			}
		},
		retry: retryDesktopQuery,
	});

	// The row stays in All, but its Install control is replaced. Restore focus
	// within that row without pulling it back from another control.
	const installTrigger = useRef<HTMLButtonElement | null>(null);
	const grid = useRef<HTMLUListElement | null>(null);
	const [focusId, setFocusId] = useState<string | null>(null);
	const install = useMutation({
		mutationFn: (id: string) => {
			if (!enabled) throw new Error("Plugins capability unavailable");
			// The install is still global. Lending cwd asks the server to check for
			// a project shadow as well as a collision in the home configuration.
			return pluginItems({ op: "plugins.install", id, ...cwdArg });
		},
		onMutate: () => queryClient.cancelQueries({ queryKey, exact: true }),
		onSuccess: async (items, id) => {
			const restoreFocus = document.activeElement === installTrigger.current;
			queryClient.setQueryData<VerifiedShelf>(queryKey, (previous) => ({
				items,
				declarations: previous?.declarations ?? [],
			}));
			// A global install can affect both lenses and the composer MCP picker.
			void queryClient.invalidateQueries({
				queryKey: pluginsQueryKey,
				predicate: (query) =>
					query.queryKey.at(pluginsQueryKey.length) !== catalogCwd,
			});
			await queryClient.invalidateQueries({ queryKey: mcpCatalogKeys.all });
			if (
				restoreFocus &&
				items.some((item) => item.id === id && item.installed)
			) {
				setFocusId(id);
			}
		},
	});
	useLayoutEffect(() => {
		if (
			focusId === null ||
			list.isFetching ||
			!list.data?.items.some((item) => item.id === focusId && item.installed)
		)
			return;
		const row = Array.from(grid.current?.children ?? []).find(
			(child) =>
				child instanceof HTMLElement && child.dataset.pluginId === focusId,
		);
		if (
			row instanceof HTMLElement &&
			(document.activeElement === document.body ||
				document.activeElement === installTrigger.current)
		) {
			(
				row.querySelector<HTMLElement>(
					"[data-integration-action], [data-integration-menu]",
				) ?? row
			).focus();
		}
		setFocusId(null);
	}, [focusId, list.data, list.isFetching]);

	const googleCloudNote = useId();
	const search = useRef<HTMLInputElement>(null);
	const [query, setQuery] = useState("");
	const [installedOnly, setInstalledOnly] = useState(false);
	const [selectedCategory, setCategory] =
		useState<PluginFilters["category"]>("all");
	const shelfPending = enabled && (resolvingCwd || list.isPending);
	const items =
		enabled && !resolvingCwd
			? (list.data?.items ?? EMPTY_PLUGINS)
			: EMPTY_PLUGINS;
	const entries = pluginDirectory(
		items,
		servers,
		globalPath,
		list.isSuccess && list.isFetchedAfterMount && !list.isPlaceholderData
			? list.data.declarations
			: [],
	);
	const categories = pluginCategories(items);
	const category =
		categories.find((item) => item === selectedCategory) ?? "all";
	const visible = filterPluginDirectory(
		entries,
		{ query, installedOnly, category },
		localizedPluginSummary,
	);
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

	const renderRow = (plugin: DesktopPlugin) => {
		const canInstall =
			!list.isPlaceholderData && pluginAction(plugin)?.kind === "install";
		const docsUrl = pluginDocsUrl(plugin.docs_url);
		const error = install.variables === plugin.id && install.error;
		const installing = install.variables === plugin.id && install.isPending;
		const draft = pluginChatDraft(plugin, setupAvailable);
		const isGoogle = plugin.setup_action === "native_google";
		const docsOnly = plugin.setup_action === "provider_setup";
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
			<PluginTile plugin={plugin} key={`plugin:${plugin.id}`}>
				<div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
					<h2
						className={cn(
							USER_TEXT_ALIGN,
							"min-w-0 break-words text-body font-semibold text-ink",
						)}
						dir="auto"
					>
						{plugin.name}
					</h2>
					{plugin.installed ? (
						<span className="text-meta text-ink-dim">
							{t(
								plugin.enabled ? "ui.plugins.installed" : "ui.plugins.disabled",
							)}
						</span>
					) : docsOnly ? (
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
				{docsOnly && (plugin.id === "slack" || plugin.id === "hubspot") && (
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
				{(canInstall || draft || docsUrl) && (
					<div className="mt-auto flex min-w-0 flex-wrap items-center gap-1 pt-2">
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
								variant={isGoogle ? "ghost" : "tonal"}
								size="sm"
								className={wrapPluginAction}
								aria-describedby={isGoogle ? googleCloudNote : undefined}
								onClick={() => {
									// Start a fresh untargeted local chat; never submit the draft.
									// Outlook's owner check still runs on an actual Send.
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
								{t(
									isGoogle
										? "ui.plugins.gcloud_setup"
										: "ui.plugins.microsoft_setup",
								)}
							</Button>
						)}
						<PluginDocsLink plugin={plugin} />
					</div>
				)}
			</PluginTile>
		);
	};

	const renderToolbar = (actions: ReactNode) => (
		<div className="flex flex-wrap items-center gap-2">
			<div className="relative min-w-0 flex-[1_1_16rem] @min-[37.5rem]/plugins:max-w-sm">
				<Search
					aria-hidden="true"
					className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-dim"
				/>
				<Input
					ref={search}
					type="search"
					aria-label={t("ui.plugins.search")}
					placeholder={t("ui.plugins.search")}
					value={query}
					dir={userTextDir(query)}
					disabled={entries.length === 0}
					className={cn(
						USER_TEXT_ALIGN,
						"px-8 [&::-webkit-search-cancel-button]:hidden",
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
						className="absolute end-0.5 top-0.5"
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
					aria-pressed={!installedOnly}
					onClick={() => setInstalledOnly(false)}
				>
					{t("ui.plugins.scope_all")}
				</Button>
				<Button
					type="button"
					variant={installedOnly ? "tonal" : "ghost"}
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
			{actions}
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
		renderRow,
		grid,
		visible,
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
