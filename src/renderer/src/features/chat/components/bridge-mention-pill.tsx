import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import {
	Badge,
	HoverCard,
	HoverCardContent,
	HoverCardTrigger,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	allocateInlinePillId,
	notifyInlinePillOpened,
	subscribeInlinePillOpened,
} from "@shared/lib/inline-pill-hover-coordinator";
import { cn } from "@shared/lib/utils";
import { QueryClientContext } from "@tanstack/react-query";
import {
	CheckCircle2,
	CircleAlert,
	Hash,
	MessageCircle,
	MessagesSquare,
	Reply,
} from "lucide-react";
import {
	type ReactNode,
	createContext,
	useContext,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { useInRouterContext, useNavigate } from "react-router-dom";
import type { BridgeMention } from "../../team-bridge/bridge-mention";
import { teamBridgeNavigation } from "../../team-bridge/team-bridge-deep-link";
import { useBridgeMention } from "../../team-bridge/use-bridge-mention";
import { onTeamBridgeRoute } from "../../team-bridge/use-team-bridge-notification-open";
import { extractMentionLabelText } from "../lib/session-mentions";
import { selectionTouches } from "../utils/link-open";

// Parsing a link isn't authority to fetch private history. Arbitrary Markdown
// (files, tools, remote prose, partial streams) gets only the author's label.
export const BridgeMentionsEnabled = createContext(false);

type Props = { mention: BridgeMention; children: ReactNode };

export function BridgeMentionLink({ mention, children }: Props) {
	const trusted = useContext(BridgeMentionsEnabled);
	const client = useContext(QueryClientContext);
	const router = useInRouterContext();
	const host = useRef<HTMLSpanElement>(null);
	const [visible, setVisible] = useState(false);
	const enabled = trusted && !!client && router;
	// Unlike useEverInView, release the reader when the mention leaves the
	// viewport. A long transcript shouldn't poll every alert ever scrolled past.
	useEffect(() => {
		if (
			!enabled ||
			!host.current ||
			typeof IntersectionObserver === "undefined"
		)
			return;
		const observer = new IntersectionObserver(([entry]) =>
			setVisible(entry.isIntersecting),
		);
		observer.observe(host.current);
		return () => observer.disconnect();
	}, [enabled]);
	return (
		<span ref={host}>
			{enabled && visible ? (
				<BridgePill mention={mention}>{children}</BridgePill>
			) : (
				children
			)}
		</span>
	);
}

function BridgePill({ mention, children }: Props) {
	useI18nLocale();
	const navigate = useNavigate();
	const [id] = useState(allocateInlinePillId);
	const description = useId();
	const [open, setOpen] = useState(false);
	const destination = useBridgeMention(mention, open);
	const active = !!destination;
	useEffect(() => {
		if (!open) return;
		if (!active) {
			setOpen(false);
			return;
		}
		const close = () => setOpen(false);
		const unsubscribe = subscribeInlinePillOpened((other) => {
			if (other !== id) close();
		});
		window.addEventListener("scroll", close, true);
		return () => {
			unsubscribe();
			window.removeEventListener("scroll", close, true);
		};
	}, [id, open, active]);
	if (!destination) return <>{children}</>;
	const { title, kind, summary, pending, error, path } = destination;
	const alert = summary?.alert;
	const isReply = Boolean(mention.replyId || summary?.isReply);
	const status =
		alert && t("ui.teamBridge.alerts.status", { status: alert.status });
	const resolved = alert?.status === "resolved";
	const tone = resolved
		? "text-success"
		: alert?.status === "firing"
			? "text-danger"
			: "text-ink-muted";
	const Icon = alert
		? resolved
			? CheckCircle2
			: CircleAlert
		: isReply
			? Reply
			: mention.rootId
				? MessagesSquare
				: kind === "channel"
					? Hash
					: MessageCircle;
	const label =
		extractMentionLabelText(children).trim() ||
		title ||
		t("ui.teamBridge.page.title");
	const details = alert
		? [isReply && summary?.sender, alert.service, alert.environment]
		: [
				summary?.sender || t("ui.teamBridge.replies.title"),
				summary?.replies
					? t("ui.teamBridge.replies.count", { count: summary.replies })
					: null,
			];
	return (
		<HoverCard
			open={open}
			onOpenChange={(next) => {
				if (next && !open) {
					notifyInlinePillOpened(id);
					destination.refresh();
				}
				setOpen(next);
			}}
		>
			<HoverCardTrigger asChild>
				<a
					href={`#${path}`}
					draggable={false}
					data-lo-bridge-pill=""
					data-alert-status={alert?.status}
					aria-describedby={open ? description : undefined}
					className={cn(
						"lo-bridge-pill inline-flex min-w-0 max-w-[min(18rem,100%)] items-baseline gap-1 align-baseline whitespace-nowrap rounded-full border border-hairline bg-elevated px-1.5 py-[2px] text-meta font-medium leading-none text-ink transition-colors duration-fast hover:border-hairline-strong hover:bg-row-hover forced-colors:outline forced-colors:outline-1 focus-visible:outline-offset-1!",
						USER_CONTENT_CLASS,
					)}
					onAuxClick={(event) => event.preventDefault()}
					onClick={(event) => {
						event.preventDefault();
						if (selectionTouches(event.currentTarget) || !destination.current())
							return;
						setOpen(false);
						navigate(
							...teamBridgeNavigation(
								path,
								onTeamBridgeRoute(window.location.hash),
							),
						);
					}}
				>
					<Icon
						aria-hidden
						className={cn("size-3 shrink-0 self-center", tone)}
					/>
					<bdi dir="auto" className="min-w-0 truncate">
						{label}
					</bdi>
					{status && (
						<span className={cn("max-w-[60%] shrink-0 truncate", tone)}>
							{status}
						</span>
					)}
				</a>
			</HoverCardTrigger>
			<HoverCardContent
				id={description}
				side="top"
				align="start"
				className={cn(
					"flex w-72 flex-col gap-1.5 [overflow-wrap:anywhere]",
					USER_CONTENT_CLASS,
				)}
			>
				<div className="flex flex-wrap items-center gap-1.5 text-meta text-ink-muted">
					<Icon aria-hidden className={cn("size-3.5 shrink-0", tone)} />
					{t("ui.teamBridge.page.title")}
					{title && (
						<bdi dir="auto" className="font-medium text-ink">
							{kind === "channel"
								? t("ui.teamBridge.notify.channel", { channel: title })
								: title}
						</bdi>
					)}
				</div>
				{pending ? (
					<span className="text-ink-muted">
						{t("ui.teamBridge.thread.loading")}
					</span>
				) : error ? (
					<span>{t("ui.teamBridge.thread.error")}</span>
				) : (
					<>
						{alert && (
							<div className="flex flex-wrap gap-1.5">
								<Badge
									variant={
										resolved
											? "success"
											: alert.status === "firing"
												? "danger"
												: "neutral"
									}
								>
									{status}
								</Badge>
								<Badge variant="neutral">
									{alert.severity === "unknown"
										? t("ui.teamBridge.alerts.severity_unknown")
										: t("ui.teamBridge.alerts.severity", {
												level: alert.severity.slice(3),
												worst: alert.group ? "yes" : "no",
											})}
								</Badge>
								{alert.test && (
									<Badge variant="neutral">
										{t("ui.teamBridge.alerts.test_badge")}
									</Badge>
								)}
							</div>
						)}
						{alert?.headline && (
							<bdi dir="auto" className="line-clamp-3 font-medium">
								{alert.headline}
							</bdi>
						)}
						{summary?.excerpt && (
							<bdi dir="auto" className="line-clamp-3">
								{summary.excerpt}
							</bdi>
						)}
						{summary ? (
							<bdi dir="auto" className="line-clamp-2 text-meta text-ink-muted">
								{details.filter(Boolean).join(" · ")}
							</bdi>
						) : (
							<span>
								{kind === "channel"
									? t("ui.teamBridge.kind.channel")
									: kind === "dm"
										? t("ui.teamBridge.kind.dm")
										: t("ui.teamBridge.kind.group")}
							</span>
						)}
					</>
				)}
			</HoverCardContent>
		</HoverCard>
	);
}
