import {
	acceptInlineReply,
	savePrompt,
} from "@features/chat/canonical/inline-reply-delivery";
import type {
	AnswerSheet,
	ComposeInlineReply,
	InlineReply,
} from "@features/chat/canonical/inline-ui-context";
import { formatPreferencesResponse } from "@features/chat/canonical/inline-ui-parts";
import type { DeliveryMode } from "@features/chat/composer-send-key";
import { recordsSubmittedMessage } from "@shared/hooks/use-message-input";
import { t } from "@shared/i18n";
import { joinTranscript } from "@shared/lib/join-transcript";
import { cn } from "@shared/lib/utils";
import { CornerDownLeft, X } from "lucide-react";
import {
	type RefObject,
	useCallback,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createStore, useStore } from "zustand";
import type { MessageInputProps } from "./message-input";

const noSheet = createStore<AnswerSheet>(() => ({
	values: {},
	sending: false,
	sent: false,
}));

type Target = { conversationId: string; reply: InlineReply };
// Use the same textarea, Send and microphone, but not the ordinary draft store.
// A field is never a standalone message, and generated prose must never pass
// through slash, credential, skill, mention or history interpretation.
export function useInlineComposerReply({
	endpoint,
	conversationId,
	textareaRef,
	available,
	busy,
	dictating,
	send,
	scrollToBottom,
}: {
	endpoint: MessageInputProps["inlineReplyRef"];
	conversationId: string | undefined;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	available: boolean;
	busy: boolean;
	dictating: boolean;
	send: MessageInputProps["onSendMessage"];
	scrollToBottom: () => void;
}) {
	const [target, setTarget] = useState<Target | null>(null);
	const [failed, setFailed] = useState(false);
	const [sending, setSending] = useState(false);
	// Identity, not a conversation string: cancel → reopen the very same field
	// is a different destination for an outstanding transcription or admission.
	const owner = useRef<Target | null>(null);
	const pending = useRef<Target | null>(null);
	const typed = useRef(false);
	const dictated = useRef(false);
	const active =
		target?.conversationId === conversationId && available && endpoint
			? target
			: null;
	const reply = active?.reply;
	const preferences = reply?.kind === "preferences" ? reply : null;
	const { values, promptDrafts } = useStore(reply?.sheet ?? noSheet);
	const prompt =
		reply?.kind === "prompt"
			? (promptDrafts?.get(reply.index)?.text ?? reply.text)
			: "";
	const field = preferences?.field;
	const review = !!preferences && !field;
	const formatted = preferences
		? formatPreferencesResponse(preferences.card, values)
		: null;
	const text = field
		? String(values[field.id] ?? "")
		: review
			? (formatted ?? "")
			: prompt;
	const message = preferences ? formatted : prompt.trim();
	const label =
		reply?.kind === "prompt"
			? reply.label
			: (field?.label ?? preferences?.card.title);
	const title =
		label && t("ui.chat.canonical.inline_ui.reply.replying_to", { label });
	const clear = useCallback(() => {
		owner.current = null;
		setTarget(null);
		setFailed(false);
		setSending(false);
	}, []);
	useLayoutEffect(() => {
		if (target && !active) clear();
	}, [target, active, clear]);
	useLayoutEffect(
		() => () => {
			owner.current = null;
		},
		[],
	);
	useLayoutEffect(() => {
		if (!active) return;
		const field = textareaRef.current;
		field?.focus({ preventScroll: true });
		if (field) field.setSelectionRange(field.value.length, field.value.length);
	}, [active, textareaRef]);

	useImperativeHandle(
		endpoint,
		(): ComposeInlineReply => (next) => {
			if (next.kind === "cancel") {
				if (owner.current?.reply.source !== next.source) return true;
				if (pending.current) return false;
				clear();
				return true;
			}
			if (
				!conversationId ||
				!available ||
				busy ||
				dictating ||
				pending.current ||
				!textareaRef.current
			)
				return false;
			const current = owner.current?.reply;
			// Only another field of this exact card may take an occupied composer.
			if (
				current &&
				!(
					next.kind === "preferences" &&
					current.kind === "preferences" &&
					next.sheet === current.sheet
				)
			)
				return false;
			if (!current) {
				const draft =
					next.kind === "prompt"
						? next.sheet.getState().promptDrafts?.get(next.index)
						: undefined;
				typed.current = draft?.typed ?? false;
				dictated.current = draft?.dictated ?? false;
			}
			const staged = { conversationId, reply: next };
			owner.current = staged;
			setTarget(staged);
			setFailed(false);
			return true;
		},
	);
	const change = (next: string) => {
		if (!active || owner.current !== active || pending.current || review)
			return;
		setFailed(false);
		typed.current = true;
		if (field && preferences)
			preferences.sheet.setState({ values: { ...values, [field.id]: next } });
		else if (active.reply.kind === "prompt")
			savePrompt(active.reply, {
				text: next,
				typed: true,
				dictated: dictated.current,
			});
	};
	const append = useCallback((destination: Target, transcript: string) => {
		if (owner.current !== destination || pending.current) return;
		const { reply } = destination;
		dictated.current = true;
		setFailed(false);
		if (reply.kind === "prompt") {
			const current = reply.sheet.getState().promptDrafts?.get(reply.index);
			savePrompt(reply, {
				text: joinTranscript(current?.text ?? reply.text, transcript),
				typed: typed.current,
				dictated: true,
			});
		} else if (reply.field) {
			const id = reply.field.id;
			reply.sheet.setState(({ values }) => ({
				values: {
					...values,
					[id]: joinTranscript(String(values[id] ?? ""), transcript),
				},
			}));
		}
	}, []);
	const submit = async (delivery: DeliveryMode | null = null) => {
		if (
			!active ||
			owner.current !== active ||
			!message ||
			busy ||
			dictating ||
			pending.current
		)
			return;
		pending.current = active;
		setSending(true);
		setFailed(false);
		active.reply.sheet.setState({ sending: true });
		let accepted = false;
		let painted = false;
		const onEchoPainted = () => {
			// The echo takes custody in the paint commit, before admission is
			// known. The row alone can classify a later failure or offer retry.
			// A buffered echo can drain after the admission has already settled.
			if (painted || pending.current !== active) return;
			painted = true;
			active.reply.sheet.setState({ rowOwned: true });
			if (owner.current === active) clear();
		};
		try {
			const mode = dictated.current
				? typed.current
					? "mixed"
					: "dictated"
				: "typed";
			accepted = recordsSubmittedMessage(
				await send(
					message,
					[],
					onEchoPainted,
					message,
					undefined,
					mode,
					{ inlineReply: true, inlineSource: active.reply },
					delivery,
				),
			);
		} catch {
			// As with false, custody depends on whether the echo painted.
			accepted = false;
		} finally {
			pending.current = null;
			if (accepted) acceptInlineReply(active.reply);
			else active.reply.sheet.setState({ sending: false, rowOwned: painted });
			if (owner.current === active) {
				if (accepted) {
					clear();
					scrollToBottom();
				} else {
					setSending(false);
					setFailed(true);
				}
			}
		}
	};
	const cancel = () => {
		if (pending.current) return;
		// Only the deliberate Cancel gesture discards an edit. Dismissal or
		// loss of the endpoint (e.g. an Ask) just relinquishes the textarea.
		if (active?.reply.kind === "prompt") savePrompt(active.reply, null);
		clear();
		textareaRef.current?.focus({ preventScroll: true });
	};
	return {
		active,
		owner,
		append,
		change,
		submit,
		cancel,
		text,
		review,
		sending,
		preferences,
		title,
		hasPayload: Boolean(message),
		placeholder: review
			? t("ui.chat.canonical.inline_ui.preferences.empty_hint")
			: (field?.placeholder ?? title),
		chip: active && (
			<div
				data-inline-reply={active.reply.kind}
				className={cn("@container min-w-0 px-3 pt-2 text-meta")}
			>
				<div
					className={cn(
						"inline-flex max-w-full items-center gap-1.5 rounded-sm bg-accent-wash ps-2.5 pe-1 text-accent",
					)}
				>
					<CornerDownLeft
						aria-hidden="true"
						className={cn("size-3.5 shrink-0")}
					/>
					<span
						aria-live="polite"
						title={title}
						className={cn("min-w-0 font-medium")}
					>
						<span
							className={cn(
								"sr-only @xs:not-sr-only @xs:line-clamp-2 @xs:wrap-anywhere",
							)}
						>
							{title}
						</span>
						<span
							aria-hidden="true"
							className={cn("line-clamp-2 wrap-anywhere @xs:hidden")}
						>
							{label}
						</span>
					</span>
					<button
						type="button"
						aria-label={t("ui.chat.canonical.inline_ui.reply.cancel")}
						disabled={sending}
						onClick={cancel}
						className={cn(
							"inline-flex size-6 shrink-0 items-center justify-center rounded-sm hover:bg-row-hover-surface focus-visible:outline-2 focus-visible:outline-accent disabled:text-ink-disabled",
						)}
					>
						<X aria-hidden="true" className={cn("size-3.5")} />
					</button>
				</div>
				{preferences && field && (
					<div
						className={cn(
							"mt-1 max-h-20 overflow-y-auto whitespace-pre-wrap wrap-anywhere text-ink-muted",
						)}
					>
						{formatPreferencesResponse(preferences.card, {
							...values,
							[field.id]: "",
						}) ?? preferences.card.title}
					</div>
				)}
				{failed && (
					<p role="alert" className={cn("wrap-anywhere text-danger")}>
						{t("ui.chat.canonical.send_failure.generic")}
					</p>
				)}
			</div>
		),
	};
}
