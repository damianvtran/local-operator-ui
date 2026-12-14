import { cn } from "@shared/lib/utils";
import {
	Archive,
	Circle,
	CircleCheck,
	CircleDashed,
	CirclePause,
	CirclePlay,
	type LucideIcon,
	ScanEye,
	ShieldCheck,
} from "lucide-react";

// Status comes from an open wire vocabulary. A new or inherited name gets
// a neutral ring; the neighbouring label, not colour, always names the state.
const glyphs = new Map<string, [LucideIcon, string]>([
	["planning", [CircleDashed, "text-info"]],
	["active", [CirclePlay, "text-accent"]],
	["qa", [ScanEye, "text-ink"]],
	["validation", [ShieldCheck, "text-warning"]],
	["done", [CircleCheck, "text-success"]],
	["paused", [CirclePause, "text-ink-muted"]],
	["archived", [Archive, "text-ink-muted"]],
]);

export function ProjectStatusIcon({ status }: { status: string }) {
	const [Icon, tone] = glyphs.get(status) ?? [Circle, "text-ink-muted"];
	return <Icon aria-hidden="true" className={cn("size-4 shrink-0", tone)} />;
}
