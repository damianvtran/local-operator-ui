import { cn } from "@shared/lib/utils";
import type { ReactNode } from "react";
import { providerLogo } from "../../assets/provider-logos";
import { monogramOf } from "./provider-catalog";

/** The adjacent label names the service. Keep the artwork decorative, with
 * its own white backing so dark ink survives every application theme. Only
 * unknown or custom providers need a monogram. */
export function ProviderMark({ id, brand }: { id: string; brand: string }) {
	const logo = providerLogo(id);
	return (
		<span
			aria-hidden="true"
			className={cn(
				"flex size-8 shrink-0 items-center justify-center rounded-md",
				logo ? "bg-white" : "bg-elevated font-medium text-body-sm text-ink",
			)}
		>
			{logo ? (
				<img
					src={logo}
					alt=""
					draggable={false}
					className="size-5 object-contain"
				/>
			) : (
				monogramOf(brand)
			)}
		</span>
	);
}

export function RowList({
	children,
	label,
}: { children: ReactNode; label?: string }) {
	return (
		<ul
			aria-label={label}
			className="flex flex-col divide-y divide-hairline overflow-hidden rounded-[14px] bg-surface"
		>
			{children}
		</ul>
	);
}

/** Keep the mark with its two-line label when a narrow panel pushes a group
 * of actions to the next line. A model row has just one action and needn't wrap. */
export function ProviderRowHeader({
	id,
	brand,
	identity,
	children,
	wrapActions,
}: {
	id: string;
	brand: string;
	identity: ReactNode;
	children: ReactNode;
	wrapActions?: boolean;
}) {
	return (
		<div
			className={cn(
				"flex min-h-14 items-center gap-3 px-4 py-2",
				wrapActions && "flex-wrap",
			)}
		>
			<div
				className={cn(
					"flex min-w-0 flex-1 items-center gap-3",
					wrapActions && "basis-40",
				)}
			>
				<ProviderMark id={id} brand={brand} />
				<div className="flex min-w-0 flex-1 flex-col">{identity}</div>
			</div>
			{children}
		</div>
	);
}
