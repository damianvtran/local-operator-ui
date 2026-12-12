import { Input } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { TEXT_SURFACE_PROPS } from "@shared/components/ui/text-surface";
import { cn } from "@shared/lib/utils";
import { Search } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

/** Keep search and its optional field selector in the same focus boundary in every view. */
export function DirectorySearch({
	children,
	inputRef,
	...props
}: ComponentProps<typeof Input> & {
	inputRef?: React.Ref<HTMLInputElement>;
}) {
	return (
		<div className="flex min-w-[min(100%,15rem)] flex-1 items-center rounded-sm bg-sunken focus-within:outline-2 focus-within:outline-accent focus-within:outline-offset-1">
			<Search
				aria-hidden="true"
				className="ms-2.5 size-4 shrink-0 text-ink-dim"
			/>
			<Input
				{...props}
				ref={inputRef}
				type="search"
				className="h-8 min-w-0 flex-1 border-0 bg-transparent focus-visible:outline-none"
			/>
			{children}
		</div>
	);
}

/** The whole summary discloses; mutations are siblings, never nested buttons. */
export function DirectoryRow({
	open,
	onOpenChange,
	summary,
	trailing,
	triggerLabel,
	triggerData,
	children,
}: Pick<
	ComponentProps<typeof Disclosure>,
	"summary" | "trailing" | "triggerLabel" | "triggerData" | "children"
> & {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<div
			data-hub-row=""
			className="min-w-0 rounded-md px-2 py-3 [overflow-wrap:anywhere] hover:bg-row-hover"
			onKeyDown={(event) => {
				// Let nested confirmations and their own Escape handling win.
				if (
					!open ||
					event.key !== "Escape" ||
					event.defaultPrevented ||
					!event.currentTarget.contains(event.target as Node)
				)
					return;
				event.preventDefault();
				onOpenChange(false);
				event.currentTarget
					.querySelector<HTMLButtonElement>("button[aria-expanded]")
					?.focus();
			}}
		>
			<Disclosure
				open={open}
				onOpenChange={onOpenChange}
				summaryAlign="firstLine"
				triggerClassName="min-w-0 rounded-sm focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
				chevronClassName="mt-1 text-ink-dim"
				rowClassName="py-0"
				triggerLabel={triggerLabel}
				triggerData={triggerData}
				summary={summary}
				trailing={
					trailing && (
						<div className="-mt-1 ms-3 flex max-w-[42%] shrink-0 flex-wrap items-center justify-end gap-x-1 gap-y-2 self-start [&_button]:h-auto [&_button]:min-h-7 [&_button]:whitespace-normal">
							{trailing}
						</div>
					)
				}
			>
				{children}
			</Disclosure>
		</div>
	);
}

export function DirectorySummary({
	name,
	byline,
	description,
	open,
	children,
}: {
	name: string;
	byline?: ReactNode;
	description?: string;
	open: boolean;
	children?: ReactNode;
}) {
	return (
		<span className="flex min-w-0 flex-col gap-1">
			<span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
				<span className="font-medium text-body text-ink">{name}</span>
				{byline && <span className="text-ink-dim text-meta">{byline}</span>}
			</span>
			{description && (
				<span
					{...TEXT_SURFACE_PROPS}
					className={cn(
						"max-w-[90ch] select-text text-body-sm text-ink-muted",
						open ? "whitespace-pre-line" : "line-clamp-2",
					)}
				>
					{description}
				</span>
			)}
			{children}
		</span>
	);
}
