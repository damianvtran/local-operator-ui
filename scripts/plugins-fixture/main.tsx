import "../../src/renderer/src/styles/index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { HashRouter, useParams, useRoutes } from "react-router-dom";
import { setLocale } from "../../src/i18n/locale";
import { McpManagementSection } from "../../src/renderer/src/features/settings/components/mcp-management-section";
import { SettingsCloseButton } from "../../src/renderer/src/features/settings/components/settings-close-surface";
import { SettingsPanel } from "../../src/renderer/src/features/settings/components/settings-panel";
import { SettingsSidebar } from "../../src/renderer/src/features/settings/components/settings-sidebar";
import { useSettingsDialogStore } from "../../src/renderer/src/features/settings/settings-dialog-store";
import { settingsPanel } from "../../src/renderer/src/features/settings/settings-panels";
import { ThemedToastContainer } from "../../src/renderer/src/shared/components/common/themed-toast-container";
import { WorkspaceFrame } from "../../src/renderer/src/shared/components/common/workspace-frame";
import { useSettingsUrlBridge } from "../../src/renderer/src/shared/hooks/use-settings-route";
import { LocaleDirectionProvider } from "../../src/renderer/src/shared/i18n/locale-direction";
import { useDocumentDirection } from "../../src/renderer/src/shared/i18n/use-document-direction";
import { useCanonicalSessionsStore } from "../../src/renderer/src/shared/store/canonical-sessions-store";
import { useConversationInputStore } from "../../src/renderer/src/shared/store/conversation-input-store";
import { useUiPreferencesStore } from "../../src/renderer/src/shared/store/ui-preferences-store";
import {
	OUTAGE_SESSION,
	PROJECT,
	SESSION,
	expandedCatalogue,
	makeBridge,
	managedRow,
	mcpRow,
	useFixtureChatValidation,
} from "./bridge";

// The shipped route/stylesheet, around a wholly synthetic Desktop preload.
// For geometry/interaction QA only; this is not the native shell or composer.
const params = new URLSearchParams(location.search);
const mode = params.get("mode");
const width = Number(params.get("width")) || undefined;
const settingsFrame = params.get("frame") === "settings";
const locale = params.get("locale") || "en";
const light = params.get("theme") === "light";
const theme = light ? "localOperatorLight" : "localOperatorDark";
document.documentElement.dataset.theme = theme;
document.documentElement.classList.toggle("dark", !light);
useUiPreferencesStore.getState().setTheme(theme);
setLocale(locale);
const rows =
	mode === "empty"
		? []
		: mode === "legacy"
			? []
			: expandedCatalogue.map((row) =>
					row.id === "github"
						? { ...row, installed: true, enabled: true, server_name: "github" }
						: row,
				);
const connected = (
	name: string,
	url: string,
	toolCount: number,
	patch: Parameters<typeof mcpRow>[1] = {},
) =>
	mcpRow(name, {
		endpoint: { command: null, url, endpoint_redacted: false },
		status: "connected",
		status_basis: "live",
		tool_count: toolCount,
		tool_count_basis: "live",
		actions: ["test", "reauth", "sign_out", "remove"],
		...patch,
	});
const outage = mode === "outage";
const demoProvider = mcpRow("demo-provider", {
	status: "error",
	status_basis: "live",
	actions: ["connect", "test", "remove"],
});
const { bridge, replaceManaged } = makeBridge({
	rows,
	aida: { name: params.get("chief") ?? undefined },
	features:
		mode === "legacy" ? { plugins: 0, mcp_catalog: 0, mcp: 1 } : { aida: 1 },
	connectOutcome: outage
		? (name) => {
				const connection_failure = {
					kind: "provider" as const,
					http_status: 502,
				};
				const startup_failure = "the server returned no token";
				replaceManaged(name, {
					...demoProvider,
					connection_failure,
					status_reason: startup_failure,
				});
				return {
					servers: [
						{
							name,
							transport: "http",
							source: null,
							owned_scope: "global",
							status: "disconnected",
							startup_failure,
							connection_failure,
						},
					],
					operations: [],
				};
			}
		: undefined,
	testOutcome: outage
		? () => ({ status: "failed", connection_failure: { kind: "network" } })
		: undefined,
	servers: outage
		? [demoProvider]
		: mode === "empty"
			? []
			: [
					mcpRow("google-workspace", {
						transport: "local_command",
						endpoint: { command: "uvx", url: null, endpoint_redacted: false },
						status: "connected",
						status_basis: "live",
						actions: ["test", "remove"],
					}),
					connected("slack", "https://mcp.slack.com/mcp", 18),
					connected("linear", "https://mcp.linear.app/mcp", 25),
					connected("posthog", "https://mcp.posthog.com/mcp", 63),
					connected("hubspot", "https://mcp.hubspot.com/mcp", 14),
					connected("notion", "https://mcp.notion.com/mcp", 22),
					mcpRow("minerva-qa", {
						endpoint: {
							command: null,
							url: "https://mcp.qa.gominerva.com/mcp",
							endpoint_redacted: false,
						},
						status: "needs_sign_in",
						auth: { kind: "oauth", signed_in: false, secret_refs: [] },
						actions: ["sign_in", "test", "remove"],
					}),
					managedRow("github", true),
					mcpRow("fixture-local-command", { transport: "local_command" }),
					mcpRow("fixture-import", {
						source: {
							kind: "codex",
							path: "/home/plugin-fixture/.codex/config.toml",
							owned_scope: null,
							editable: false,
						},
						actions: ["test"],
					}),
				],
	projectServers:
		mode === "project"
			? [
					mcpRow("project-db", {
						scope: "project",
						project_cwd: PROJECT,
						transport: "local_command",
						endpoint: { command: "npx", url: null, endpoint_redacted: false },
						source: {
							kind: "local-operator",
							path: `${PROJECT}/.local-operator/mcp.json`,
							editable: true,
							owned_scope: "project",
						},
						actions: ["test", "remove"],
					}),
				]
			: undefined,
	signInOutcome:
		mode === "no-browser"
			? () => ({ browser_opened: false })
			: mode === "signin-failed"
				? () => ({
						status: "failed",
						message: "The server rejected the redirect address.",
					})
				: undefined,
	legacySession: {
		servers: [
			{
				name: "legacy-fixture",
				source: null,
				owned_scope: null,
				status: "disconnected",
				transport: "stdio",
			},
		],
		operations: [],
	},
	url: mode === "remote" ? "https://remote.test.invalid" : undefined,
	listFailures: mode === "error" ? 2 : 0,
});
Object.assign(window, { api: bridge });

const chatValidation = () => (mode === "missing-aida" ? "missing" : "live");

function DraftProbe() {
	const { sessionId } = useParams();
	useFixtureChatValidation(sessionId, chatValidation);
	const id = useCanonicalSessionsStore((state) =>
		sessionId
			? state.activeSessionId === sessionId && !state.activeDraftKey
				? sessionId
				: null
			: state.activeDraftKey,
	);
	const text = useConversationInputStore((state) =>
		id ? state.inputByConversation[id]?.currentInput : undefined,
	);
	return (
		id && (
			<textarea
				aria-label="Fixture draft"
				className="m-4 w-auto rounded-sm border border-control bg-surface p-3 text-ink"
				value={text ?? ""}
				onChange={(event) =>
					useConversationInputStore
						.getState()
						.setComposerText(id, event.target.value)
				}
			/>
		)
	);
}

function SettingsFixture() {
	const background = useSettingsUrlBridge();
	const draft = useRoutes(
		[{ path: "/chat/:sessionId?", element: <DraftProbe /> }],
		background,
	);
	const open = useSettingsDialogStore((state) => state.open);
	return (
		<>
			<div hidden={open}>{draft}</div>
			{open && <SettingsFixturePanel />}
		</>
	);
}

function SettingsFixturePanel() {
	const active = useCanonicalSessionsStore((state) => state.activeSessionId);
	const { panel, request, showPanel, closeSettings } = useSettingsDialogStore();
	const rail = (
		<div className="flex w-52 shrink-0 flex-col">
			<SettingsSidebar
				activePanel={panel}
				onSelectPanel={showPanel}
				panels={[settingsPanel("integrations")]}
			/>
		</div>
	);
	const content = (
		<SettingsPanel id="integrations" active={panel === "integrations"}>
			<McpManagementSection
				sessionId={
					outage
						? OUTAGE_SESSION
						: mode === "legacy" || mode === "project"
							? SESSION
							: (active ?? undefined)
				}
				highlightServer={request?.mcp}
				requestNonce={request?.nonce}
			/>
		</SettingsPanel>
	);
	// Mirror SettingsDialog/SettingsBody geometry for catalogue captures: the
	// shipped 768px cap reaches two columns, not the fixture's wider third.
	if (settingsFrame) {
		return (
			<div className="grid h-dvh place-items-center bg-surface">
				<div
					className="flex h-[min(880px,calc(100vh-(var(--chrome-strip-h)+1rem)*2))] w-[min(1240px,calc(100vw-3rem))] min-w-0 rounded-xl bg-canvas"
					style={width ? { maxWidth: width } : undefined}
				>
					{rail}
					<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
						<SettingsCloseButton onClose={closeSettings} />
						<div
							data-settings-content=""
							data-lo-pane-edge-cues=""
							className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-12 pt-8 pb-6 [scrollbar-gutter:stable_both-edges]"
						>
							<div className="mx-auto w-full max-w-3xl">{content}</div>
						</div>
					</div>
				</div>
			</div>
		);
	}
	return (
		<div className="flex h-dvh max-w-full bg-surface" style={{ width }}>
			{rail}
			<WorkspaceFrame variant="full-height">
				<div
					data-lo-pane-edge-cues=""
					className="min-h-0 flex-1 overflow-y-auto bg-canvas p-5"
				>
					{content}
				</div>
			</WorkspaceFrame>
		</div>
	);
}

function Fixture() {
	useDocumentDirection();
	return (
		<LocaleDirectionProvider>
			<HashRouter>
				<SettingsFixture />
				<ThemedToastContainer
					duration={outage ? Number.POSITIVE_INFINITY : undefined}
				/>
			</HashRouter>
		</LocaleDirectionProvider>
	);
}

const client = new QueryClient({
	defaultOptions: { queries: { gcTime: 0 }, mutations: { gcTime: 0 } },
});
window.history.replaceState(
	{ idx: 0 },
	"",
	`#${params.get("path") ?? "/plugins"}`,
);
const root = document.getElementById("root");
if (!root) throw new Error("Missing plugins fixture root");
createRoot(root).render(
	<QueryClientProvider client={client}>
		<Fixture />
	</QueryClientProvider>,
);
