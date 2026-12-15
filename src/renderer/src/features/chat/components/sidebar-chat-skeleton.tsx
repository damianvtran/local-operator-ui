import { Skeleton } from "@shared/components/ui/skeleton";

// Match the default ten-row window, not the server's page of fifty. These are
// lengths, never titles or a guess about which named sections have content.
const groups = [
	{ headingWidthClass: "w-16", rows: ["w-3/4", "w-1/2"] },
	{ headingWidthClass: "w-12", rows: ["w-2/3", "w-4/5", "w-2/5"] },
	{
		headingWidthClass: "w-20",
		rows: ["w-3/5", "w-3/4", "w-1/2", "w-2/3", "w-4/5"],
	},
];

// The rail sits on canvas rather than surface: use a quiet ink step so the
// placeholder is visible there. Glass retains Skeleton's shared glass role.
const bar = "animate-none rounded-md bg-ink/15";

export function SidebarChatSkeleton({
	label,
	flat,
}: {
	label: string;
	flat: boolean;
}) {
	return (
		<div data-sidebar-chat-skeleton="">
			<output className="sr-only">{label}</output>
			{/* One pulse for the whole list; no fake headings, rows or tab stops. */}
			<div
				aria-hidden="true"
				className="pointer-events-none animate-pulse-visible motion-reduce:animate-none"
			>
				<div className={flat ? undefined : "sidebar-section-stack"}>
					{groups.map(({ headingWidthClass, rows }) => (
						<div key={headingWidthClass}>
							{!flat && (
								<div className="flex h-6 items-center px-2">
									<Skeleton className={`${bar} h-2 ${headingWidthClass}`} />
								</div>
							)}
							{/* Reserve a real title line even when font scaling pushes
							    the line and its padding above the row minimum. */}
							{rows.map((width) => (
								<div
									key={width}
									className="grid min-h-8 items-center px-2 py-1 text-body-sm"
								>
									<div className="flex h-[1lh] items-center justify-between gap-2">
										<Skeleton className={`${bar} h-2.5 ${width}`} />
										<Skeleton className={`${bar} h-2 w-5 shrink-0`} />
									</div>
								</div>
							))}
						</div>
					))}
				</div>
			</div>
		</div>
	);
}
