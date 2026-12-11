import {
	BarChart3,
	BriefcaseBusiness,
	Cloud,
	ListTodo,
	type LucideIcon,
	MessageSquare,
	PenTool,
	Puzzle,
	Scale,
	ShieldCheck,
	Workflow,
	Wrench,
} from "lucide-react";
import type {
	DesktopPlugin,
	DesktopPluginCategory,
} from "../../../../shared/desktop-control-contract";
import { pluginCategory } from "./plugins-model";

// Future catalogue IDs use neutral glyphs until their artwork is reviewed.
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

export function pluginCategoryIcon(plugin: DesktopPlugin): LucideIcon {
	const category = pluginCategory(plugin);
	return category ? byCategory[category] : Puzzle;
}
