import type { Meta, StoryObj } from "@storybook/react";
import {
	InlineProviderLoginCard,
	type InlineProviderLoginCardProps,
	type InlineProviderLoginView,
} from "./inline-provider-login-card";
import type { InlineProviderLogin } from "./inline-ui-parts";

const value: InlineProviderLogin = {
	type: "provider-login",
	target: { kind: "mcp_plugin", id: "notion" },
};

// Synthetic local artwork only; no provider asset or remote request is involved.
const icon = (
	<img
		alt=""
		width={32}
		height={32}
		src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='CanvasText'/%3E%3Cpath d='M8 23V9h4v14zm6 0V5h4v18zm6 0v-9h4v9z' fill='Canvas'/%3E%3C/svg%3E"
	/>
);

const disconnected: InlineProviderLoginView = {
	name: "Notion", // i18n: ignore synthetic story provider name
	description:
		"Connect a workspace to let the agent read and update its pages.", // i18n: ignore synthetic story copy
	icon,
	status: "disconnected",
	statusLabel: "Not connected", // i18n: ignore synthetic story copy
	actionLabel: "Sign in with browser", // i18n: ignore synthetic story copy
	onAction: () => undefined,
};

const meta = {
	title: "Chat/Inline provider login",
	component: InlineProviderLoginCard,
	parameters: { layout: "centered" },
	args: { value, view: disconnected },
	// Give centered stories a real transcript column width so container queries
	// never collapse them to intrinsic minimum width.
	render: (args: InlineProviderLoginCardProps) => (
		<div style={{ width: 520 }}>
			<InlineProviderLoginCard {...args} />
		</div>
	),
} satisfies Meta<typeof InlineProviderLoginCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Disconnected: Story = {};

export const Connected: Story = {
	args: {
		view: {
			...disconnected,
			status: "connected",
			statusLabel: "Connected", // i18n: ignore synthetic story copy
			actionLabel: undefined,
			onAction: undefined,
		},
	},
};

export const Stale: Story = {
	args: {
		view: {
			...disconnected,
			status: "stale",
			statusLabel: "Needs re-authentication", // i18n: ignore synthetic story copy
			actionLabel: "Sign in again", // i18n: ignore synthetic story copy
		},
	},
};

export const Unknown: Story = {
	args: {
		view: {
			...disconnected,
			status: "unknown",
			statusLabel: "Status unavailable", // i18n: ignore synthetic story copy
			actionLabel: "Open Settings", // i18n: ignore synthetic story copy
			onAction: () => undefined,
		},
	},
};

const longCopy: InlineProviderLoginView = {
	...disconnected,
	name: "Notion — espace de travail de documentation partagé", // i18n: ignore synthetic French-like story copy
	description:
		"Connectez votre espace de travail pour permettre à l’agent de lire, rechercher et mettre à jour les pages partagées avec votre équipe, y compris les documents les plus anciens et leurs commentaires.", // i18n: ignore synthetic French-like story copy
	statusLabel: "La connexion au fournisseur n’a pas encore été établie", // i18n: ignore synthetic French-like story copy
	actionLabel: "Se connecter avec le navigateur", // i18n: ignore synthetic French-like story copy
};

export const LongFrenchLikeCopy: Story = {
	args: { view: longCopy },
	render: (args: InlineProviderLoginCardProps) => (
		<div style={{ width: 520 }}>
			<InlineProviderLoginCard {...args} />
		</div>
	),
};

export const Narrow: Story = {
	args: { view: longCopy },
	render: (args: InlineProviderLoginCardProps) => (
		<div style={{ width: 320 }}>
			<InlineProviderLoginCard {...args} />
		</div>
	),
};

export const RtlReady: Story = {
	args: { view: longCopy },
	render: (args: InlineProviderLoginCardProps) => (
		<div dir="rtl" style={{ width: 360 }}>
			<InlineProviderLoginCard {...args} />
		</div>
	),
};
