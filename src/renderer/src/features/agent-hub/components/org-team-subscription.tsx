import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import {
	getOrgTeamSubscription,
	setOrgTeamSubscription,
} from "@shared/api/radient/team-subscription-api";
import { Button, Switch } from "@shared/components/ui";
import { radientAuthoritySnapshot } from "@shared/hooks/radient-account-authority";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import {
	useIsMutating,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";

const accessRefused = (error: unknown) =>
	error instanceof DesktopControlError && error.status === 403;

/** Mounted only for an eligible, selected organization on a capable backend. */
export function OrgTeamSubscription({
	tenantId,
	authorityToken,
}: {
	tenantId: string;
	authorityToken: string;
}) {
	const client = useQueryClient();
	const key = ["org-team-subscription", authorityToken, tenantId] as const;
	const match = { mutationKey: key, exact: true } as const;
	const saving = useIsMutating(match) > 0;
	const forCurrentAccount = async <T,>(request: () => Promise<T>) => {
		// The runtime uses its stored credential, not an account chosen by the
		// renderer. A result must not survive a credential change, even A→B→A.
		if (radientAuthoritySnapshot(client) !== authorityToken)
			throw new Error("Radient account authority changed");
		const result = await request();
		if (radientAuthoritySnapshot(client) !== authorityToken)
			throw new Error("Radient account authority changed");
		return result;
	};
	const read = useQuery({
		queryKey: key,
		queryFn: () => forCurrentAccount(() => getOrgTeamSubscription(tenantId)),
		enabled: !saving,
		// Re-entry reads the current preference (it can also change via an
		// agent), without polling or retrying known refusals in the background.
		refetchOnMount: "always",
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		retryOnMount: false,
		retry: false,
	});
	const write = useMutation({
		mutationKey: key,
		mutationFn: ({
			enabled,
			requestId,
		}: { enabled: boolean; requestId: string }) =>
			forCurrentAccount(() =>
				setOrgTeamSubscription(tenantId, enabled, requestId),
			),
		retry: false,
		onSuccess: async (confirmed) => {
			// A racing read must not overwrite the ack, and switching organizations
			// only changes the observed key; this ack belongs to the original one.
			await client.cancelQueries({ queryKey: key, exact: true });
			if (radientAuthoritySnapshot(client) === authorityToken)
				client.setQueryData(key, confirmed);
		},
	});
	const id = useId();
	const switchRef = useRef<HTMLButtonElement>(null);
	const [retryFocused, setRetryFocused] = useState(false);
	const enabled = read.data;
	const busy = saving || write.isPending || read.isFetching;
	const failedWrite = write.isError && write.variables.enabled !== enabled;
	const failed = read.isError || failedWrite;
	useEffect(() => {
		// A keyboard user who retries lands on the restored switch rather than
		// the document body. Never steal focus if they moved away while waiting.
		if (retryFocused && !busy && !failed && enabled !== undefined)
			switchRef.current?.focus();
	}, [retryFocused, busy, failed, enabled]);

	if (accessRefused(read.error) || accessRefused(write.error)) return null;

	const save = (next: boolean) => {
		if (
			busy ||
			read.isError ||
			enabled === undefined ||
			next === enabled ||
			client.isMutating(match) ||
			client.isFetching({ queryKey: key, exact: true })
		)
			return;
		// The previous attempt may have been committed but lost its reply.
		// Resend that intent with the same correlation id, not a new mutation.
		const requestId =
			failedWrite && write.variables?.enabled === next
				? write.variables.requestId
				: crypto.randomUUID();
		write.mutate({ enabled: next, requestId });
	};
	const status =
		saving || write.isPending
			? t("ui.common.forms.editable_field.saving")
			: read.isFetching || read.isPending
				? t("ui.hub.teams.subscription.loading")
				: read.isError
					? t("ui.hub.teams.subscription.load_failed")
					: failedWrite
						? t("ui.hub.teams.subscription.save_failed")
						: null;
	return (
		<div
			className="grid min-w-0 max-w-xl shrink-0 grid-cols-[minmax(0,1fr)_2.25rem] items-start gap-x-3 px-1"
			data-testid="org-team-subscription"
		>
			<div>
				<p id={`${id}-label`} className="font-medium text-body text-ink">
					{t("ui.hub.teams.subscription.label")}
				</p>
				<p id={`${id}-description`} className="text-meta text-ink-muted">
					{t("ui.hub.teams.subscription.description")}
				</p>
			</div>
			{enabled !== undefined && (
				<Switch
					ref={switchRef}
					checked={enabled}
					aria-labelledby={`${id}-label`}
					aria-describedby={`${id}-description`}
					// A native disabled button loses focus on press while saving.
					// Keep it focusable but guard activation until the result arrives.
					aria-disabled={busy || read.isError || undefined}
					className="mt-0.5"
					onCheckedChange={save}
				/>
			)}
			<div className="col-span-full flex flex-wrap items-center gap-x-2">
				<output
					className={cn(
						"text-meta",
						failed && !busy ? "text-danger" : "text-ink-muted",
					)}
				>
					{status}
				</output>
				{(failed || retryFocused) && (
					<Button
						variant="ghost"
						size="sm"
						aria-disabled={busy || !failed || undefined}
						onFocus={() => setRetryFocused(true)}
						onBlur={() => setRetryFocused(false)}
						onClick={() => {
							if (busy) return;
							if (read.isError) void read.refetch({ cancelRefetch: false });
							else if (failedWrite && write.variables)
								save(write.variables.enabled);
						}}
					>
						{t("ui.common.actions.retry_again")}
					</Button>
				)}
			</div>
		</div>
	);
}
