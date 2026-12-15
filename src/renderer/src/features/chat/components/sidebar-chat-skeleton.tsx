import { Skeleton } from "@shared/components/ui/skeleton";

// Match the default ten-row window, not the server's page of fifty. These are
// lengths, never titles or a guess about which named sections have content.
const groups = [
	{ heading: "w-16", rows: ["w-3/4", "w-1/2"] },
	{ heading: "w-12", rows: ["w-2/3", "w-4/5", "w-2/5"] },
	{ heading: "w-20", rows: ["w-3/5", "w-3/4", "w-1/2", "w-2/3", "w-4/5"] },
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
					{groups.map(({ heading, rows }) => (
						<div key={heading}>
							{!flat && (
								<div className="flex h-6 items-center px-2">
									<Skeleton className={`${bar} h-2 ${heading}`} />
								</div>
							)}
							{rows.map((width) => (
								<div
									key={width}
									className="flex h-8 items-center justify-between gap-2 px-2"
								>
									<Skeleton className={`${bar} h-2.5 ${width}`} />
									<Skeleton className={`${bar} h-2 w-5 shrink-0`} />
								</div>
							))}
						</div>
					))}
				</div>
			</div>
		</div>
	);
}
