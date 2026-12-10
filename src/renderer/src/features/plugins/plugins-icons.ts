import {
	BarChart3,
	BookOpen,
	BriefcaseBusiness,
	Bug,
	Cloud,
	CreditCard,
	Database,
	GitBranch,
	GitPullRequest,
	Hash,
	Kanban,
	ListTodo,
	type LucideIcon,
	Mail,
	MessageSquare,
	Network,
	NotebookText,
	PanelsTopLeft,
	PenTool,
	Puzzle,
	Scale,
	ShieldCheck,
	Triangle,
	Workflow,
	Wrench,
} from "lucide-react";
import type {
	DesktopPlugin,
	DesktopPluginCategory,
} from "../../../../shared/desktop-control-contract";
import { pluginCategory } from "./plugins-model";

// Use familiar metaphors from our own icon set, not downloaded provider marks.
// The category fallback also covers new rows without linking artwork to the wire.
const byId = new Map<string, LucideIcon>([
	["google-workspace", Mail],
	["microsoft-365", PanelsTopLeft],
	["slack", Hash],
	["linear", ListTodo],
	["github", GitPullRequest],
	["gitlab", GitBranch],
	["posthog", BarChart3],
	["hubspot", Network],
	["minerva", ShieldCheck],
	["notion", NotebookText],
	["atlassian", Kanban],
	["sentry", Bug],
	["stripe", CreditCard],
	["supabase", Database],
	["vercel", Triangle],
	["figma", PenTool],
	["google-developer-knowledge", BookOpen],
]);

const byCategory: Record<DesktopPluginCategory, LucideIcon> = {
	productivity: ListTodo,
	communication: MessageSquare,
	developer: Wrench,
	cloud_hosting: Cloud,
	design_media: PenTool,
	crm_commerce: BriefcaseBusiness,
	data_analytics: BarChart3,
	security: ShieldCheck,
	research_legal: Scale,
	automation: Workflow,
};

export function pluginIcon(plugin: DesktopPlugin): LucideIcon {
	const category = pluginCategory(plugin);
	return byId.get(plugin.id) ?? (category ? byCategory[category] : Puzzle);
}
