import { Input } from "@shared/components/ui";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	DialogTrigger,
} from "@shared/components/ui/dialog";
import { TEXT_SURFACE_PROPS } from "@shared/components/ui/text-surface";
import { cn } from "@shared/lib/utils";
import { Search } from "lucide-react";
import { type ComponentProps, type ReactNode, useId, useRef } from "react";
import { announcedDescription } from "./org-team-summary";

/** Keep search and its optional field selector in the same focus boundary in every view. */
export function DirectorySearch({
	children,
	inputRef,
	...props
}: ComponentProps<typeof Input> & {
	inputRef?: React.Ref<HTMLInputElement>;
}) {
	return (
		<div
			data-glass-well=""
			className="flex min-w-[min(100%,15rem)] flex-1 items-center rounded-sm bg-sunken focus-within:outline-2 focus-within:outline-accent focus-within:outline-offset-1"
		>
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

// Match the Plugins gallery's breakpoints against pane width, not the window:
// the chat inspector and sidebar can both be open beside a narrow Hub.
export const galleryGrid =
	"grid min-w-0 grid-cols-1 gap-x-6 @min-[37.5rem]/hub:grid-cols-2 @min-[57rem]/hub:grid-cols-3";
export const featuredGrid =
	"grid min-w-0 grid-cols-1 gap-x-6 gap-y-4 @min-[30rem]/hub:grid-cols-2 @min-[55rem]/hub:grid-cols-4";

/** Each sprite stacks two square alpha masks. Use live semantic inks rather
 * than baking a light or dark palette into the illustration. */
function HubIllustration({
	art,
	className,
}: { art: string; className: string }) {
	const mask = {
		maskImage: `url("${art}")`,
		maskSize: "100% 200%",
		maskRepeat: "no-repeat",
	};
	return (
		<span aria-hidden="true" className={cn("relative shrink-0", className)}>
			<span
				className="absolute inset-0 bg-ink-muted"
				style={{ ...mask, maskPosition: "center top" }}
			/>
			<span
				className="absolute inset-0 bg-accent"
				style={{ ...mask, maskPosition: "center bottom" }}
			/>
		</span>
	);
}

/** A focused preview never changes the height of its neighbours. The primary
 * target describes what will open; immediate actions are separate tab stops. */
export function GalleryItem({
	name,
	art,
	description,
	byline,
	meta,
	facts,
	featured = false,
	open,
	onOpenChange,
	triggerData,
	actions,
	feedback,
	children,
	confirmation,
}: {
	name: string;
	art: string;
	description: string;
	byline?: ReactNode;
	meta?: ReactNode;
	facts?: ReactNode;
	featured?: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	triggerData?: Record<`data-${string}`, string>;
	actions?: ReactNode;
	feedback?: ReactNode;
	children: ReactNode;
	confirmation?: ReactNode;
}) {
	const descriptionId = useId();
	const titleRef = useRef<HTMLHeadingElement>(null);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<div
				data-hub-item=""
				className={cn(
					"flex h-full min-w-0 flex-col gap-2 py-4 [overflow-wrap:anywhere]",
					featured
						? "@min-[30rem]/hub:items-center"
						: "border-hairline border-b",
				)}
			>
				<DialogTrigger asChild>
					<button
						type="button"
						{...triggerData}
						aria-label={name}
						aria-describedby={descriptionId}
						className={cn(
							"group flex w-full min-w-0 flex-1 items-start gap-3 rounded-sm text-start focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2",
							featured &&
								"@min-[30rem]/hub:flex-col @min-[30rem]/hub:items-center @min-[30rem]/hub:text-center",
						)}
					>
						<HubIllustration
							art={art}
							className={cn("size-11", featured && "@min-[30rem]/hub:size-20")}
						/>
						<span className="flex min-w-0 flex-col gap-1.5">
							<span className="font-semibold text-heading text-ink group-hover:text-accent">
								{name}
							</span>
							<span
								id={descriptionId}
								className="flex min-w-0 flex-col gap-1.5 text-body-sm text-ink-muted"
							>
								<span dir="auto" aria-hidden="true" className="line-clamp-3">
									{description}
								</span>
								<span className="sr-only">
									{byline} {announcedDescription(description, false)} {facts}
								</span>
								{meta}
							</span>
						</span>
					</button>
				</DialogTrigger>
				{actions && (
					<div
						className={cn(
							"flex min-w-0 flex-wrap items-center gap-1 ps-14 [&_button]:h-auto [&_button]:min-h-7 [&_button]:whitespace-normal",
							featured &&
								"@min-[30rem]/hub:justify-center @min-[30rem]/hub:ps-0",
						)}
					>
						{actions}
					</div>
				)}
				{!open && feedback}
			</div>
			<DialogContent
				className="max-h-[88vh] w-[calc(100%-2rem)] max-w-2xl gap-4 [overflow-wrap:anywhere]"
				onOpenAutoFocus={(event) => {
					// Start at the preview's heading, not a mutating action whose tooltip
					// would consume Escape. Confirmations own their initial focus.
					if (!titleRef.current) return;
					event.preventDefault();
					titleRef.current.focus();
				}}
			>
				{confirmation ?? (
					<>
						<div className="flex items-center gap-4 pe-7">
							<HubIllustration art={art} className="size-13" />
							<div className="flex min-w-0 flex-col gap-1">
								<DialogTitle
									ref={titleRef}
									tabIndex={-1}
									className="font-semibold text-title"
								>
									{name}
								</DialogTitle>
								{byline && (
									<div className="text-meta text-ink-dim">{byline}</div>
								)}
							</div>
						</div>
						<div className="flex min-h-0 flex-col gap-4 overflow-y-auto pe-1">
							{feedback}
							<DialogDescription
								dir="auto"
								{...TEXT_SURFACE_PROPS}
								className="select-text whitespace-pre-line text-body leading-relaxed"
							>
								{description}
							</DialogDescription>
							{children}
						</div>
						{actions && (
							<div className="flex flex-wrap items-center justify-end gap-2">
								{actions}
							</div>
						)}
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
