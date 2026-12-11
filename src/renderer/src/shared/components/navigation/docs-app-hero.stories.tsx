/**
 * The marketing hero (`Scene`) and README team-run hero (`TeamRun`) are
 * reproducible states of the shipped v0.70.2 desktop shell, never composites
 * assembled from individual panes. Both reuse the library's world and real
 * shell (`ChatLayout` + `ChatWorkspace` + 40px outer `ChatHeader` + compact
 * inset `OverviewCard` + clean `MessageInput` on the default opaque ground).
 */
import type { Meta, StoryObj } from "@storybook/react";
import { docsLibraryKit } from "./docs-library.stories";

const meta: Meta = {
	title: "Docs/App hero",
	parameters: { layout: "fullscreen" },
};
export default meta;

const {
	AppShell,
	CONVERSATION_ID,
	DEFAULT_HIGHLIGHTED_FILES,
	DEFAULT_MCP_SERVERS,
	DEFAULT_RUN_DETAILS,
	REVIEW_REQUESTS,
	TEAM_RUN_CODE_ROWS,
	TEAM_RUN_CONVERSATION_ID,
	TEAM_RUN_DETAILS,
	TEAM_RUN_HIGHLIGHTED_FILES,
	TEAM_RUN_SESSION_ID,
	assistant,
	at,
	installFetch,
	installTeamRunWorldBridge,
	installWorldBridge,
	makeFrontendState,
	tool,
	useMacChrome,
	useStagedDraft,
	user,
} = docsLibraryKit;

const records = [
	user(
		"hero-user",
		"Reconcile the March invoices in `invoices/march.csv` — who still owes us, and write the summary to `reports/unpaid-march.md`.",
		65,
	),
	tool({
		id: "hero-read",
		ts: at(64),
		toolName: "read",
		intent: "Reading the March invoice export",
		args: { path: "invoices/march.csv" },
		output: "452 invoice rows loaded; grouped by customer and payment status.",
		durationS: 0.04,
	}),
	tool({
		id: "hero-sum",
		ts: at(64),
		toolName: "bash",
		intent: "Summing the unpaid rows by customer",
		args: { command: "python reconcile.py --group customer" },
		output: "Contoso: 4820.00\nFabrikam: 1150.00\nTotal: 5970.00",
		durationS: 1.3,
	}),
	assistant(
		"hero-result",
		"Two customers are outstanding at the end of March: **Contoso** — 4,820.00, and **Fabrikam** — 1,150.00, for **5,970.00** in total. Two Contoso rows are marked pending rather than unpaid and I have left them out of the total until you say otherwise. A writer is drafting `reports/unpaid-march.md` while a reviewer checks the arithmetic against the ledger export.",
		63,
	),
];

function HeroScene() {
	useMacChrome();
	useStagedDraft(
		CONVERSATION_ID,
		"Chase Contoso for the outstanding balance — draft the reminder email and show it to me before it sends.",
	);
	return (
		<AppShell
			records={records}
			details={DEFAULT_RUN_DETAILS}
			codeRows={REVIEW_REQUESTS.rows}
			indexedFiles={DEFAULT_HIGHLIGHTED_FILES}
			mcpServers={DEFAULT_MCP_SERVERS}
		/>
	);
}

export const Scene: StoryObj = {
	render: () => {
		installWorldBridge();
		installFetch();
		return <HeroScene />;
	},
};

/* -- README hero: Product team splitting checkout recovery across 3 agents -- */

const TEAM_RUN_RECORDS = [
	user(
		"team-user",
		"When a card is declined at checkout, the form wipes the customer's address and shipping choice. Split the fix across the Product team: preserve the entered details, design a calm inline retry state, and add end-to-end tests.",
		18,
	),
	tool({
		id: "team-read",
		ts: at(17),
		toolName: "read",
		intent: "Reading the checkout form state handler",
		args: { path: "src/checkout/payment-form.tsx" },
		output:
			"onPaymentError dispatches resetCheckoutState() before rendering PaymentNotice.",
		durationS: 0.05,
	}),
	tool({
		id: "team-grep",
		ts: at(17),
		toolName: "grep",
		intent: "Tracing where declined payments reset checkout state",
		args: { pattern: "resetCheckoutState", path: "src/checkout" },
		output:
			"src/checkout/payment-form.tsx:142  resetCheckoutState();\nsrc/checkout/retry-state.ts:28     export function resetCheckoutState()",
		durationS: 0.12,
	}),
	assistant(
		"team-manager",
		"Found the reset in `onPaymentError` (`src/checkout/payment-form.tsx:142`) — it calls `resetCheckoutState()` before the inline notice mounts, clearing the shipping address and delivery option along with the card input.\n\nI split the fix across three agents on **product-team**:\n\n- **Preserve entered details** (`coder`) is scoping the error handler to clear only card fields while keeping address and shipping selections intact.\n- **Design the retry state** (`designer`) is updating the inline recovery notice and restoring focus to the card input.\n- **Test checkout retry** (`reviewer`) is adding end-to-end coverage for declined cards and gateway timeouts.\n\nAll three are running in parallel — I will fold their diffs into **#418** once checks pass.",
		15,
	),
];

const TEAM_RUN_FRONTEND = makeFrontendState({
	session_id: TEAM_RUN_SESSION_ID,
	cwd: "/workspace/checkout",
	conversation_title: "Checkout recovery",
	active_team: "product-team",
});

function TeamRunScene() {
	useMacChrome();
	useStagedDraft(
		TEAM_RUN_CONVERSATION_ID,
		"Please cover expired cards in the retry test, too.",
	);
	return (
		<AppShell
			conversationId={TEAM_RUN_CONVERSATION_ID}
			sessionId={TEAM_RUN_SESSION_ID}
			title="Checkout recovery"
			cwd="/workspace/checkout"
			records={TEAM_RUN_RECORDS}
			frontend={TEAM_RUN_FRONTEND}
			details={TEAM_RUN_DETAILS}
			codeRows={TEAM_RUN_CODE_ROWS}
			indexedFiles={TEAM_RUN_HIGHLIGHTED_FILES}
			canvasFileCount={2}
			mcpServers={DEFAULT_MCP_SERVERS}
		/>
	);
}

export const TeamRun: StoryObj = {
	render: () => {
		installTeamRunWorldBridge();
		installFetch();
		return <TeamRunScene />;
	},
};
