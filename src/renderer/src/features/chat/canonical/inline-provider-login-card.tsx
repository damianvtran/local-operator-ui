import { Button } from "@shared/components/ui/button";
import { cn } from "@shared/lib/utils";
import { type ReactNode, useId } from "react";
import type { InlineProviderLogin } from "./inline-ui-parts";

export type InlineProviderLoginStatus =
	| "connected"
	| "stale"
	| "disconnected"
	| "unknown";

/** Trusted presentation and the only action seam supplied by a future host adapter. */
export type InlineProviderLoginView = {
	name: string;
	description: string;
	/** Decorative artwork; an img supplied here must have an empty alt. */
	icon: ReactNode;
	status: InlineProviderLoginStatus;
	statusLabel: string;
	actionLabel?: string;
	onAction?: () => void;
	actionDisabled?: boolean;
};

export type InlineProviderLoginCardProps = {
	value: InlineProviderLogin;
	view: InlineProviderLoginView;
};

/**
 * Presentational only: rendering and replay never resolve a provider or start auth.
 * The host owns trusted copy, artwork, state, and the optional callback.
 */
export function InlineProviderLoginCard({
	value,
	view,
}: InlineProviderLoginCardProps) {
	const titleId = useId();
	const descriptionId = useId();
	const statusId = useId();
	return (
		<section
			aria-labelledby={titleId}
			aria-describedby={`${descriptionId} ${statusId}`}
			data-lo-inline-ui={value.type}
			data-provider-login-status={view.status}
			className={cn(
				"@container/providerlogin min-w-0 rounded-md border border-hairline p-3 text-start",
			)}
		>
			<div
				className={cn(
					"flex min-w-0 flex-col gap-3 @min-[400px]/providerlogin:flex-row @min-[400px]/providerlogin:items-center",
				)}
			>
				<div className={cn("flex min-w-0 flex-1 items-start gap-3")}>
					<span
						aria-hidden="true"
						data-provider-login-icon=""
						className={cn("flex size-8 shrink-0 items-center justify-center")}
					>
						{view.icon}
					</span>
					<div className={cn("min-w-0 flex-1")}>
						<h3
							id={titleId}
							className={cn(
								"wrap-anywhere text-heading font-semibold text-ink",
							)}
						>
							{view.name}
						</h3>
						<p
							id={descriptionId}
							className={cn(
								"mt-1 wrap-anywhere text-body-sm leading-[1.6] text-ink-muted",
							)}
						>
							{view.description}
						</p>
						<output
							id={statusId}
							aria-live="polite"
							aria-atomic="true"
							data-provider-login-status-label=""
							className={cn(
								"mt-1 block wrap-anywhere text-meta text-ink-muted",
							)}
						>
							{view.statusLabel}
						</output>
					</div>
				</div>
				{view.actionLabel ? (
					<div
						data-provider-login-action=""
						className={cn(
							"-m-1 p-1 ps-11 @min-[400px]/providerlogin:ps-1",
						)}
					>
						<Button
							type="button"
							variant={view.status === "disconnected" ? "primary" : "outline"}
							size="md"
							disabled={view.actionDisabled || !view.onAction}
							onClick={view.onAction}
							className={cn(
								"max-w-full whitespace-normal text-start focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2!",
							)}
						>
							{view.actionLabel}
						</Button>
					</div>
				) : null}
			</div>
		</section>
	);
}
