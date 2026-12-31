/**
 * Radient Cloud session surfaces: refusal cards, defaults settings and composer shelf.
 *
 * Renders the SHIPPED components (`CloudRefusalCard`, `CloudDefaultsSettings`,
 * `CloudSessionShelf`) driven by the pure `cloudRefusalView` resolver and real
 * canonical store rows — never bespoke mock markup — so visual review exercises
 * the exact strings and actions the app paints.
 */

import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import type { Meta, StoryObj } from "@storybook/react";
import { type ReactNode, useLayoutEffect } from "react";
import "../../styles/index.css";
import {
	type CloudRefusalActionId,
	cloudRefusalView,
} from "./cloud-compute-model";
import { CloudDefaultsSettings } from "./cloud-defaults-settings";
import { CloudRefusalCard } from "./cloud-refusal-card";
import { CloudSessionShelf } from "./cloud-session-shelf";

const meta = {
	title: "Remote Compute/Cloud Session",
	parameters: { layout: "padded" },
} satisfies Meta;
export default meta;

type Story = StoryObj;

const CardFrame = ({ children }: { children: ReactNode }) => (
	<div className="max-w-xl bg-canvas p-4" data-cloud-card-frame="">
		{children}
	</div>
);

const actionsHandler = (_id: CloudRefusalActionId) => undefined;

export const RefusalInsufficientCredits: Story = {
	name: "Refusal — insufficient credits (Add credits, no raw message)",
	render: () => (
		<CardFrame>
			<CloudRefusalCard
				view={cloudRefusalView({
					status: 402,
					body: {
						error: {
							code: "insufficient_credits",
							message: "RAW BACKEND PROSE — NEVER RENDERED",
						},
					},
				})}
				onAction={actionsHandler}
			/>
		</CardFrame>
	),
};

export const RefusalCapacityUnavailable: Story = {
	name: "Refusal — capacity unavailable (Try again; priced Switch on banner)",
	render: () => (
		<CardFrame>
			<CloudRefusalCard
				view={cloudRefusalView(
					{
						status: 503,
						body: { error: { code: "capacity_unavailable", retry_after: 30 } },
					},
					{ phase: "wake" },
				)}
				onAction={actionsHandler}
			/>
		</CardFrame>
	),
};

export const RefusalGeneric: Story = {
	name: "Refusal — generic localized fallback (never raw server prose)",
	render: () => (
		<CardFrame>
			<CloudRefusalCard
				view={cloudRefusalView({
					status: 500,
					body: {
						error: {
							code: "internal_eks_error",
							message: "pod 10.1.2.3 panic",
						},
					},
				})}
				onAction={actionsHandler}
			/>
		</CardFrame>
	),
};

export const CloudDefaultsSettingsPanel: Story = {
	name: "Settings — Radient Cloud defaults (speed radio, prices, billing link)",
	render: () => (
		<CardFrame>
			<CloudDefaultsSettings />
		</CardFrame>
	),
};

const CloudShelfMount = ({
	status,
	restoreState,
	draftMode,
}: {
	status: string;
	restoreState?: string;
	draftMode?: "cheap" | "fast";
}) => {
	useLayoutEffect(() => {
		const id = "cloud:cs_shelf_story";
		const nowSec = Math.floor(Date.now() / 1000);
		const row = {
			id,
			session_id: id,
			cloud_session_id: "cs_shelf_story",
			host_kind: "radient_cloud",
			locality: "cloud" as const,
			title: "Workspace tidy-up",
			created_at: nowSec - 40,
			updated_at: nowSec,
			owner_device: "",
			owner_device_name: "Radient Cloud",
			pinned: false,
			status: {
				code:
					status === "running" || status === "provisioning" ? "busy" : "done",
				label: "",
			},
			cloud_status: status,
			cloud_compute_mode: "cheap" as const,
			cloud_restore_state: restoreState ?? "fresh",
		};
		const prev = useCanonicalSessionsStore.getState();
		useCanonicalSessionsStore.setState({
			sessions: [
				...prev.sessions.filter((r) => r.session_id !== id),
				row as never,
			],
			drafts: draftMode
				? {
						"draft-shelf-story": {
							key: "draft-shelf-story",
							createRequestId: "story-create",
							admissionRequestId: "story-adm",
							computeTarget: { kind: "cloud", mode: draftMode },
						} as never,
					}
				: prev.drafts,
		});
	}, [status, restoreState, draftMode]);

	return (
		<div className="max-w-xl bg-canvas p-4">
			<CloudSessionShelf
				sessionId={draftMode ? undefined : "cloud:cs_shelf_story"}
				draftKey={draftMode ? "draft-shelf-story" : undefined}
			/>
		</div>
	);
};

export const ShelfHibernated: Story = {
	name: "Shelf — Asleep (sending wakes it; history intact)",
	render: () => <CloudShelfMount status="hibernated" restoreState="restored" />,
};

export const ShelfCapacityUnavailable: Story = {
	name: "Shelf — capacity unavailable card (Try again + Switch to Faster)",
	render: () => <CloudShelfMount status="capacity_unavailable" />,
};

export const ShelfDraftPreset: Story = {
	name: "Shelf — cloud draft preset (Cheaper)",
	render: () => <CloudShelfMount status="provisioning" draftMode="cheap" />,
};
