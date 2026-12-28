/**
 * Localized Radient Cloud refusal card (`ui.chat.cloud_session.refusal.*`).
 *
 * Takes a `CloudRefusalView` produced by `cloudRefusalView` — NEVER a raw server
 * error body or `error.message` — and maps machine action ids to caller handlers.
 * Every `action` button a view exposes is rendered, never disabled without a
 * reason and never accompanied by an unexplained grey control.
 */

import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import type { FC } from "react";
import type {
	CloudRefusalActionId,
	CloudRefusalView,
} from "./cloud-compute-model";

export type CloudRefusalCardProps = {
	view: CloudRefusalView;
	onAction: (id: CloudRefusalActionId) => void;
	busy?: boolean;
};

export const CloudRefusalCard: FC<CloudRefusalCardProps> = ({
	view,
	onAction,
	busy = false,
}) => {
	if (view.silent || view.silentRefetch) return null;
	return (
		<div
			role="alert"
			data-cloud-refusal={view.slug}
			data-radient-refusal={view.slug}
			aria-busy={busy || undefined}
			className="flex flex-col gap-2 rounded-lg bg-sunken px-3 py-2.5"
		>
			{view.title ? (
				<p className="text-body-sm font-medium text-ink">{view.title}</p>
			) : null}
			<p className="text-body-sm text-ink-muted">{view.body}</p>
			{view.actions.length > 0 ? (
				<div className="flex flex-wrap items-center gap-2 pt-0.5">
					{view.actions.map((action) => (
						<Button
							key={action.id}
							size="sm"
							variant={action.primary ? undefined : "ghost"}
							disabled={busy}
							data-cloud-refusal-action={action.id}
							onClick={() => onAction(action.id)}
						>
							{action.label}
						</Button>
					))}
				</div>
			) : null}
		</div>
	);
};

/** Localized next-wake hint shown in place of a 409 error toast (quiet, non-error). */
export const CloudNextWakeHint: FC = () => (
	<output
		aria-live="polite"
		data-cloud-next-wake-hint=""
		className="rounded-lg bg-sunken px-3 py-2 text-meta text-ink-muted"
	>
		{t("ui.chat.cloud_session.compute.next_wake")}
	</output>
);
