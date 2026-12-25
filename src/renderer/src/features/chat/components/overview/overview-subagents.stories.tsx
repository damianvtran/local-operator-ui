/**
 * Overview `Subagents` section states for failure attention age-out.
 *
 * Each story mounts the real `OverviewSubagentsSection` on the Overview card's
 * own ground and header chrome (`overview-card.tsx`), with wire jobs shaped like
 * `frontend.jobs`. Only `deriveRunDetails` and the section's public props are
 * used, so this exact file renders on both pre-change and post-change builds.
 */

import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import type { Meta, StoryObj } from "@storybook/react";
import { useEffect, useState } from "react";
import "../../../../styles/index.css";
import { deriveRunDetails } from "../run-details/run-detail-model";
import { OverviewSubagentsSection } from "./overview-run-sections";

type WireJob = Record<string, unknown>;

const LABELS = [
	"Read ledger/q1.csv",
	"Compare invoice totals",
	"Draft migration plan",
	"Audit webhook retries",
	"Summarise review notes",
	"Check schema drift",
	"Index workspace files",
	"Verify token refresh",
];

/** 7 failures, 2 running, 1 queued, 3 paused, 206 quietly finished = 219 rows. */
function rosterJobs(
	nowSeconds: number,
	options: { firstFailureAgeSeconds?: number } = {},
): WireJob[] {
	const firstFailureAge = options.firstFailureAgeSeconds ?? 45 * 60;
	const jobs: WireJob[] = [];
	for (let i = 0; i < 7; i++) {
		const settledAgo = i === 0 ? firstFailureAge : 45 * 60 + i * 17;
		jobs.push({
			id: `fail-${i}`,
			type: "task",
			status: "failed",
			label: `Verify batch ${i + 1} — ${LABELS[i % LABELS.length]}`,
			agent_role: i % 2 === 0 ? "coder" : "reviewer",
			session_id: `sess-fail-${i}`,
			start_time: nowSeconds - settledAgo - 75,
			settled_at: nowSeconds - settledAgo,
			error_text:
				i === 0
					? "RuntimeError: worker exited with status 1"
					: "AssertionError: expected 3 rows, received 2",
		});
	}
	for (let i = 0; i < 2; i++) {
		jobs.push({
			id: `run-${i}`,
			type: "task",
			status: "running",
			label: `${LABELS[i]} (live worker ${i + 1})`,
			agent_role: "coder",
			session_id: `sess-run-${i}`,
			start_time: nowSeconds - (95 - i * 30),
		});
	}
	jobs.push({
		id: "queued-0",
		type: "task",
		status: "running",
		queued: true,
		label: "Awaiting capacity slot — Summarise build logs",
		session_id: "sess-queued-0",
		start_time: nowSeconds - 40,
	});
	for (let i = 0; i < 3; i++) {
		jobs.push({
			id: `paused-${i}`,
			type: "task",
			status: "paused",
			label: `Parked worker ${i + 1} — ${LABELS[(i + 3) % LABELS.length]}`,
			agent_role: "analyst",
			session_id: `sess-paused-${i}`,
			start_time: nowSeconds - (500 + i * 25),
		});
	}
	for (let i = 0; i < 206; i++) {
		jobs.push({
			id: `done-${i}`,
			type: "task",
			status: i % 9 === 0 ? "cancelled" : "completed",
			label: `${LABELS[i % LABELS.length]} #${i + 1}`,
			session_id: `sess-done-${i}`,
			start_time: nowSeconds - 10_000 + i * 30,
			settled_at: nowSeconds - 9_000 + i * 30,
		});
	}
	return jobs;
}

function timeAdvanceJobs(nowSeconds: number): WireJob[] {
	return [
		{
			id: "expiring-fail",
			type: "task",
			status: "failed",
			label: "Failing migration check (expiring soon)",
			agent_role: "coder",
			session_id: "sess-expiring-fail",
			start_time: nowSeconds - 940,
			// 882s old at mount -> 18s left inside the 900s attention window.
			settled_at: nowSeconds - 882,
			error_text: "RuntimeError: migration checksum mismatch",
		},
		{
			id: "aged-fail",
			type: "task",
			status: "failed",
			label: "Earlier failed worker",
			agent_role: "reviewer",
			session_id: "sess-aged-fail",
			start_time: nowSeconds - 3_000,
			settled_at: nowSeconds - 2_700,
			error_text: "AssertionError: timed out",
		},
		{
			id: "live-a",
			type: "task",
			status: "running",
			label: "Read ledger/q1.csv (live A)",
			session_id: "sess-live-a",
			start_time: nowSeconds - 80,
		},
		{
			id: "live-b",
			type: "task",
			status: "running",
			label: "Compare invoice totals (live B)",
			session_id: "sess-live-b",
			start_time: nowSeconds - 50,
		},
		...Array.from({ length: 5 }, (_, i) => ({
			id: `done-${i}`,
			type: "task",
			status: "completed",
			label: `Finished task ${i + 1}`,
			session_id: `sess-time-done-${i}`,
			start_time: nowSeconds - 600 + i * 20,
			settled_at: nowSeconds - 500 + i * 20,
		})),
	];
}

const CardFrame = ({
	buildJobs,
	liveNow = false,
}: {
	buildJobs: (nowSeconds: number) => WireJob[];
	liveNow?: boolean;
}) => {
	const [details] = useState(() => {
		const nowMs = Date.now();
		return deriveRunDetails({
			jobs: buildJobs(Math.floor(nowMs / 1000)),
			todos: [],
			nowMs,
		});
	});

	useEffect(() => {
		document.documentElement.dataset.overviewSubagentsReady = "true";
		return () => {
			delete document.documentElement.dataset.overviewSubagentsReady;
		};
	}, []);

	return (
		<div
			className="min-h-screen w-full bg-canvas p-4"
			data-overview-story-root=""
		>
			<aside
				data-overview-card="expanded"
				data-overview-tier="gutter"
				className={cn(
					"group/overview mx-auto flex w-[380px] flex-col overflow-hidden",
					"rounded-md bg-surface",
				)}
			>
				<div className="flex h-9 shrink-0 items-center justify-between gap-2 px-3">
					<span className="truncate font-medium text-ink-dim text-body-sm">
						{t("ui.chat.overview.title")}
					</span>
				</div>
				<div data-overview-body="" className="px-2 pb-2">
					<OverviewSubagentsSection
						details={details}
						sessionId={
							liveNow ? "story-subagent-time-advance" : "story-subagent-aging"
						}
						childrenOpenable={true}
						onOpenSubagent={() => {}}
					/>
				</div>
			</aside>
		</div>
	);
};

const meta: Meta = {
	title: "Chat/Overview/Subagents",
	parameters: { layout: "fullscreen" },
};
export default meta;

type Story = StoryObj;

export const AgedFailuresRoster: Story = {
	render: () => <CardFrame buildJobs={(nowS) => rosterJobs(nowS)} />,
};

export const RecentFailureAlongsideRunning: Story = {
	render: () => (
		<CardFrame
			buildJobs={(nowS) => rosterJobs(nowS, { firstFailureAgeSeconds: 60 })}
		/>
	),
};

export const TimeAdvance: Story = {
	render: () => (
		<CardFrame liveNow buildJobs={(nowS) => timeAdvanceJobs(nowS)} />
	),
};
