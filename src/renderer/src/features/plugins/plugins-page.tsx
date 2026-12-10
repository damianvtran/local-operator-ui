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
import { Input } from "@shared/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@shared/components/ui/select";
import { useServerHealth } from "@shared/hooks/use-connectivity-status";
import { USER_TEXT_ALIGN, t, userTextDir } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Search, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { DesktopRequest } from "../../../../shared/desktop-contract";
import type {
	DesktopControlResult,
	DesktopPlugin,
	DesktopPluginsResponse,
} from "../../../../shared/desktop-control-contract";
import { pluginIcon } from "./plugins-icons";
import {
	type PluginFilters,
	filterPlugins,
	pluginAction,
	pluginCategories,
	pluginChatDraft,
	pluginDescriptionKey,
	pluginDocsUrl,
} from "./plugins-model";

const pluginsQueryKey = ["desktop", "plugins"] as const;
// A translated action can need two lines even after its group has wrapped.
const wrapAction =
	"h-auto min-h-7 max-w-full whitespace-normal break-words py-1 text-start";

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

function localizedPluginSummary(id: string) {
	const key = pluginDescriptionKey(id);
	return key ? t(key) : undefined;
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
	const list = useQuery({
		queryKey: pluginsQueryKey,
		enabled,
		queryFn: () => pluginItems({ op: "plugins.list" }),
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
		const row = Array.from(grid.current?.children ?? []).find(
			(child) =>
				child instanceof HTMLElement && child.dataset.pluginId === focusId,
		);
		if (
			row instanceof HTMLElement &&
			(document.activeElement === document.body ||
				document.activeElement === installTrigger.current)
		) {
			(row.querySelector<HTMLElement>("[data-plugin-manage]") ?? row).focus();
		}
		setFocusId(null);
	}, [focusId, list.data]);

	const heading = useId();
	const googleCloudNote = useId();
	const search = useRef<HTMLInputElement>(null);
	const [query, setQuery] = useState("");
	const [installedOnly, setInstalledOnly] = useState(false);
	const [selectedCategory, setCategory] =
		useState<PluginFilters["category"]>("all");
	if (!enabled) return null;

	const items = list.data ?? [];
	const categories = pluginCategories(items);
	const category =
		categories.find((item) => item === selectedCategory) ?? "all";
	const visible = filterPlugins(
		items,
		{ query, installedOnly, category },
		localizedPluginSummary,
	);
	const hasFilters = query.trim() !== "" || category !== "all";
	const clearSearch = () => {
		setQuery("");
		search.current?.focus();
	};
	const resetFilters = () => {
		setInstalledOnly(false);
		setCategory("all");
		clearSearch();
	};

	const renderRow = (plugin: DesktopPlugin) => {
		const availableAction = pluginAction(plugin);
		// The legacy session-only view can borrow a different workspace. Only
		// the sessionless catalogue can focus the same home configuration.
		const action =
			availableAction?.kind === "settings" && !integrationsAvailable
				? null
				: availableAction;
		const docsUrl = pluginDocsUrl(plugin.docs_url);
		const error = install.variables === plugin.id && install.error;
		const installing = install.variables === plugin.id && install.isPending;
		const Icon = pluginIcon(plugin);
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
			<li
				key={plugin.id}
				data-plugin-id={plugin.id}
				tabIndex={-1}
				className="flex min-w-0 items-start gap-3 border-hairline border-b py-4"
			>
				<Icon
					aria-hidden="true"
					className="mt-0.5 size-5 shrink-0 text-ink-muted"
				/>
				<div className="flex min-w-0 flex-1 flex-col gap-1 self-stretch">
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
									plugin.enabled
										? "ui.plugins.installed"
										: "ui.plugins.disabled",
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
					{availableAction?.kind === "settings" && !integrationsAvailable && (
						<p className="text-body-sm text-ink-muted">
							{t("ui.plugins.installed_note")}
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
					{(action || draft || docsUrl) && (
						<div className="mt-auto flex min-w-0 flex-wrap items-center gap-1 pt-2">
							{action?.kind === "install" && (
								<Button
									type="button"
									variant="tonal"
									size="sm"
									aria-disabled={install.isPending}
									className={cn(wrapAction, "aria-disabled:text-ink-disabled")}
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
									className={wrapAction}
									data-plugin-manage=""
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
							{draft && (
								<Button
									type="button"
									variant={isGoogle ? "ghost" : "tonal"}
									size="sm"
									className={wrapAction}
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
							{docsUrl && (
								<Button
									asChild
									variant="ghost"
									size="sm"
									className={wrapAction}
								>
									<a href={docsUrl} target="_blank" rel="noopener noreferrer">
										<ExternalLink aria-hidden="true" />
										{t("ui.plugins.setup_instructions")}
									</a>
								</Button>
							)}
						</div>
					)}
				</div>
			</li>
		);
	};

	return (
		<section
			aria-labelledby={heading}
			data-lo-pane-edge-cues=""
			className="h-full min-h-0 overflow-y-auto bg-canvas"
		>
			<div className="@container/plugins mx-auto flex max-w-6xl flex-col gap-4 p-5">
				<h1 id={heading} className="sr-only">
					{t("ui.plugins.title")}
				</h1>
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
							disabled={items.length === 0}
							className={cn(
								USER_TEXT_ALIGN,
								"px-8 [&::-webkit-search-cancel-button]:hidden",
							)}
							onChange={(event) => setQuery(event.target.value)}
						/>
						{query && items.length > 0 && (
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
						disabled={items.length === 0}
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
					<Select
						value={category}
						disabled={categories.length === 0}
						onValueChange={(value) =>
							setCategory(categories.find((item) => item === value) ?? "all")
						}
					>
						<SelectTrigger
							aria-label={t("ui.plugins.category")}
							className="w-auto max-w-full"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all">
								{t("ui.plugins.category_all")}
							</SelectItem>
							{categories.map((item) => (
								<SelectItem key={item} value={item}>
									{t(`ui.plugins.category.${item}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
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
				) : visible.length > 0 ? (
					// Two or three 18rem slots plus 1.5rem gutters fit the pane,
					// independently of sidebar and window widths.
					<ul
						ref={grid}
						className="grid grid-cols-1 gap-x-6 @min-[37.5rem]/plugins:grid-cols-2 @min-[57rem]/plugins:grid-cols-3"
					>
						{visible.map(renderRow)}
					</ul>
				) : (
					<div className="flex flex-wrap items-center gap-2 py-2">
						<output className="text-body-sm text-ink-muted">
							{t(
								items.length === 0
									? "ui.plugins.empty"
									: installedOnly && !hasFilters
										? "ui.plugins.installed_empty"
										: "ui.plugins.no_results",
							)}
						</output>
						{items.length > 0 && (hasFilters || installedOnly) && (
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
				)}
			</div>
		</section>
	);
}
