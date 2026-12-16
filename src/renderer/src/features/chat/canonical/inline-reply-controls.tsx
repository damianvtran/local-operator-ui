import { KeyboardShortcut } from "@shared/components/common/keyboard-shortcut";
import { t } from "@shared/i18n";
import { ChevronRight, X } from "lucide-react";
import { useId, useLayoutEffect, useRef } from "react";
import { useStore } from "zustand";
import { useInlineAnswer } from "./inline-ui-context";
import type { InlineActions, InlinePreferences } from "./inline-ui-parts";

// Keep the number and its footprint stable as keyboard ownership moves.
// Only the active control advertises the shortcut, via aria-keyshortcuts.
export function InlineKeycap({ digit }: { digit?: string }) {
	return digit ? (
		<span
			aria-hidden="true"
			className="inline-flex shrink-0 [&_kbd]:text-ink-dim group-data-inline-active/choices:[&_kbd]:font-bold group-data-inline-active/choices:[&_kbd]:text-ink"
		>
			<KeyboardShortcut shortcut={digit} />
		</span>
	) : null;
}

export function useInlineCard(
	value: InlineActions | InlinePreferences,
	slot?: string,
) {
	const titleId = useId();
	const { onComposeReply, source, sheet } = useInlineAnswer(
		value,
		slot,
		titleId,
	);
	const state = useStore(sheet);
	const { sending, sent, dismissed } = state;
	const toggleRef = useRef<HTMLButtonElement>(null);
	const restore = useRef(false);
	useLayoutEffect(() => {
		if (restore.current) toggleRef.current?.focus({ preventScroll: true });
		restore.current = false;
	});
	const toggle = () => {
		if (sending || !onComposeReply) return;
		if (!dismissed && !onComposeReply({ kind: "cancel", source })) return;
		restore.current = true;
		sheet.setState({ dismissed: !dismissed });
	};
	const canReply =
		onComposeReply &&
		(value.type === "preferences" || value.items.some((item) => item.prompt));
	const dismissLabel = t("ui.chat.canonical.inline_ui.reply.dismiss_card");
	const dismiss =
		canReply && !sent ? (
			<button
				ref={toggleRef}
				type="button"
				aria-label={dismissLabel}
				aria-describedby={titleId}
				title={dismissLabel}
				data-inline-dismiss=""
				disabled={sending}
				onClick={toggle}
				className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-ink-dim hover:bg-row-hover-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:text-ink-disabled"
			>
				<X aria-hidden="true" className="size-4" />
			</button>
		) : null;
	const collapsed = dismissed ? (
		<button
			ref={toggleRef}
			type="button"
			data-inline-reopen=""
			data-lo-inline-ui={value.type}
			disabled={!canReply}
			onClick={toggle}
			className="flex min-h-8 w-full min-w-0 items-center gap-1 rounded-sm text-start text-body-sm text-ink-muted hover:bg-row-hover-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:text-ink-disabled"
		>
			<ChevronRight
				aria-hidden="true"
				className="size-4 shrink-0 rtl:scale-x-[-1]"
			/>
			<span className="truncate">{value.title}</span>
			<span className="ms-auto shrink-0 whitespace-nowrap text-meta text-ink-dim">
				{t("ui.chat.canonical.inline_ui.reply.resume_card")}
			</span>
		</button>
	) : null;
	return { titleId, onComposeReply, source, sheet, state, dismiss, collapsed };
}
