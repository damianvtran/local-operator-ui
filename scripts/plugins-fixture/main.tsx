import "../../src/renderer/src/styles/index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { setLocale } from "../../src/i18n/locale";
import { PluginsPage } from "../../src/renderer/src/features/plugins/plugins-page";
import { WorkspaceFrame } from "../../src/renderer/src/shared/components/common/workspace-frame";
import { LocaleDirectionProvider } from "../../src/renderer/src/shared/i18n/locale-direction";
import { useDocumentDirection } from "../../src/renderer/src/shared/i18n/use-document-direction";
import { useCanonicalSessionsStore } from "../../src/renderer/src/shared/store/canonical-sessions-store";
import { useConversationInputStore } from "../../src/renderer/src/shared/store/conversation-input-store";
import { catalogue, makeBridge } from "./bridge";

// The shipped route/stylesheet, around a wholly synthetic Desktop preload.
// For geometry/interaction QA only; this is not the native shell or composer.
const params = new URLSearchParams(location.search);
const mode = params.get("mode");
const width = Number(params.get("width")) || undefined;
const locale = params.get("locale") || "en";
document.documentElement.dataset.theme =
	params.get("theme") === "light" ? "localOperatorLight" : "localOperatorDark";
setLocale(locale);
const rows =
	mode === "empty"
		? []
		: mode === "legacy"
			? catalogue.slice(0, 9)
			: catalogue.map((row) =>
					row.id === "github"
						? { ...row, installed: true, enabled: true, server_name: "github" }
						: row,
				);
const { bridge } = makeBridge({
	rows,
	features: mode === "legacy" ? { gcloud_chat_setup: 0, mcp_catalog: 0 } : {},
	url: mode === "remote" ? "https://remote.test.invalid" : undefined,
	listFailures: mode === "error" ? 2 : 0,
});
Object.assign(window, { api: bridge });

function DraftProbe() {
	const id = useCanonicalSessionsStore((state) => state.activeDraftKey);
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

function Fixture() {
	useDocumentDirection();
	return (
		<LocaleDirectionProvider>
			<MemoryRouter initialEntries={["/plugins"]}>
				<div
					className="flex h-dvh max-w-full flex-col bg-surface pt-2"
					style={{ width }}
				>
					<WorkspaceFrame>
						<Routes>
							<Route path="/plugins" element={<PluginsPage />} />
							<Route path="/chat" element={<DraftProbe />} />
						</Routes>
					</WorkspaceFrame>
				</div>
			</MemoryRouter>
		</LocaleDirectionProvider>
	);
}

const client = new QueryClient({
	defaultOptions: { queries: { gcTime: 0 }, mutations: { gcTime: 0 } },
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing plugins fixture root");
createRoot(root).render(
	<QueryClientProvider client={client}>
		<Fixture />
	</QueryClientProvider>,
);
