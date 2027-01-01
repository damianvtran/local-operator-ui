/**
 * Agent hub lifecycle surfaces: the archived filter, archive/restore/permanent
 * delete controls, and the version-history / rollback dialog.
 *
 * The controls and dialogs are the real components; the Radient relay is a
 * fixture bridge answering only the revision read these stories exercise.
 */
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { Meta, StoryObj } from "@storybook/react";
import { userEvent, within } from "@storybook/test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { ArchivedBadge } from "./components/archived-badge";
import {
	ArchivedFilter,
	type ArchivedFilterValue,
} from "./components/archived-filter";
import { HubItemLifecycleControls } from "./components/hub-item-lifecycle-controls";
import { HubRevisionHistoryDialog } from "./components/hub-revision-history-dialog";

const REVISIONS = {
	family: "team",
	item_id: "team-1",
	content_revision: 2,
	revision: '"etag-current"',
	max_retained_revisions: 50,
	revisions: [
		{
			content_revision: 2,
			revision: '"etag-current"',
			operation: "update",
			actor_account_id: "acct-1",
			version: "1.1.0",
			created_at: "2026-12-20T10:00:00Z",
			current: true,
		},
		{
			content_revision: 1,
			revision: '"etag-old"',
			operation: "publish",
			actor_account_id: "acct-1",
			version: "1.0.0",
			created_at: "2026-12-01T09:00:00Z",
			current: false,
		},
	],
};

// Fixture bridge: answers only the revision read the history dialog issues.
if (typeof window !== "undefined") {
	const page = window as unknown as {
		api?: {
			desktop?: {
				request: (request: {
					control?: { operation?: string };
				}) => Promise<unknown>;
			};
		};
	};
	const api = page.api ?? {};
	page.api = api;
	api.desktop = {
		request: async (request) => {
			if (request?.control?.operation?.endsWith(".revisions")) {
				return {
					status: 200,
					body: {
						result: {
							data: { msg: "Revisions listed", result: REVISIONS },
						},
					},
				};
			}
			return { status: 200, body: { result: { data: { result: {} } } } };
		},
	};
}

function Frame({ children }: { children: ReactNode }) {
	useI18nLocale();
	const [client] = useState(
		() => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
	);
	return (
		<QueryClientProvider client={client}>
			<div className="flex min-h-0 flex-col gap-4 bg-canvas p-8 text-ink">
				{children}
			</div>
		</QueryClientProvider>
	);
}

function ArchivedFilterFixture() {
	useI18nLocale();
	const [value, setValue] = useState<ArchivedFilterValue>("archived");
	return (
		<Frame>
			<ArchivedFilter section="agents" value={value} onChange={setValue} />
			<div className="flex items-center gap-2">
				<ArchivedBadge />
				<span className="text-body text-ink">
					{t("ui.hub.lifecycle.filter.archived")}
				</span>
			</div>
		</Frame>
	);
}

function ArchivedEmptyFixture() {
	useI18nLocale();
	const [value, setValue] = useState<ArchivedFilterValue>("archived");
	return (
		<Frame>
			<ArchivedFilter section="agents" value={value} onChange={setValue} />
			<div className="flex max-w-2xl flex-col gap-1 rounded-md bg-surface px-6 py-10 text-center">
				<p className="text-heading text-ink">
					{t("ui.hub.lifecycle.empty.archived_agents.title")}
				</p>
				<p className="text-body-sm text-ink-muted">
					{t("ui.hub.lifecycle.empty.archived_agents.body")}
				</p>
			</div>
		</Frame>
	);
}

function ActiveLifecycleFixture() {
	useI18nLocale();
	return (
		<Frame>
			<span className="text-meta text-ink-dim">
				{t("ui.hub.lifecycle.filter.active")}
			</span>
			<HubItemLifecycleControls
				family="team"
				scope={{ visibility: "public" }}
				itemId="team-1"
				itemName="Data Quality"
				archived={false}
				isOwner
				labeled
			/>
		</Frame>
	);
}

function ArchivedLifecycleFixture() {
	useI18nLocale();
	return (
		<Frame>
			<ArchivedBadge />
			<HubItemLifecycleControls
				family="team"
				scope={{ visibility: "public" }}
				itemId="team-1"
				itemName="Data Quality"
				archived
				isOwner
				labeled
			/>
		</Frame>
	);
}

function HistoryFixture() {
	useI18nLocale();
	return (
		<Frame>
			<HubRevisionHistoryDialog
				family="team"
				scope={{ visibility: "public" }}
				itemId="team-1"
				itemName="Data Quality"
				open
				onClose={() => {}}
			/>
		</Frame>
	);
}

const meta = {
	title: "Agent hub/Lifecycle",
	component: ArchivedFilterFixture,
	parameters: { layout: "fullscreen" },
} satisfies Meta<typeof ArchivedFilterFixture>;
export default meta;
type Story = StoryObj<typeof meta>;

export const ArchivedAgentsFilter: Story = {
	render: () => <ArchivedFilterFixture />,
};

export const ArchivedEmpty: Story = {
	render: () => <ArchivedEmptyFixture />,
};

export const ArchiveConfirm: Story = {
	render: () => <ActiveLifecycleFixture />,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByTestId("hub-team-archive"));
	},
};

export const Restore: Story = {
	render: () => <ArchivedLifecycleFixture />,
};

export const PermanentDeleteConfirm: Story = {
	render: () => <ArchivedLifecycleFixture />,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByTestId("hub-team-delete"));
	},
};

export const HistoryDialog: Story = {
	render: () => <HistoryFixture />,
};

export const RollbackConfirm: Story = {
	render: () => <HistoryFixture />,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const rows = await canvas.findAllByTestId("hub-history-revision");
		await userEvent.click(rows[rows.length - 1]);
		await userEvent.click(
			await canvas.findByTestId("hub-history-rollback-offer"),
		);
	},
};
