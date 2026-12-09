import { Button } from "@shared/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@shared/components/ui/dialog";
import { type ReactNode, useCallback, useRef, useState } from "react";
import type { KeenableConfirmationPrompt } from "../keenable-confirmation";

/**
 * The card that asks before Keenable web search is turned on.
 *
 * Everything it says comes from the backend's own refusal (the full notice, the
 * title and both button labels), in the operator's language, so this surface and
 * the terminal card cannot drift apart and this file carries no copy of its own.
 * The notice is shown in full, in a region that scrolls, never summarized or
 * truncated: it is the thing being agreed to.
 *
 * Confirm is the only way the answer is yes. Cancel, Escape, a click outside and
 * the corner close button all answer no, and a no sends nothing.
 */
export const KeenableConfirmDialog = ({
	prompt,
	onAnswer,
}: {
	prompt: KeenableConfirmationPrompt | null;
	onAnswer: (confirmed: boolean) => void;
}) => (
	<Dialog
		open={prompt !== null}
		onOpenChange={(open) => {
			if (!open) onAnswer(false);
		}}
	>
		<DialogContent
			className="max-h-[85vh] max-w-lg"
			data-keenable-confirm=""
			onInteractOutside={(event) => {
				// Answered no by the primitive's own close path; stop a second answer.
				event.preventDefault();
				onAnswer(false);
			}}
		>
			<DialogHeader className="shrink-0">
				<DialogTitle>{prompt?.title}</DialogTitle>
				<DialogDescription className="sr-only">
					{prompt?.title}
				</DialogDescription>
			</DialogHeader>
			<div
				className="min-h-0 overflow-y-auto whitespace-pre-wrap text-body-sm text-ink"
				data-keenable-notice=""
				// A scrolling region must be reachable by keyboard to be readable.
				// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable notice
				tabIndex={0}
			>
				{prompt?.notice}
			</div>
			<DialogFooter className="shrink-0">
				<Button
					variant="secondary"
					data-keenable-cancel=""
					onClick={() => onAnswer(false)}
				>
					{prompt?.cancelLabel}
				</Button>
				<Button data-keenable-confirm-button="" onClick={() => onAnswer(true)}>
					{prompt?.confirmLabel}
				</Button>
			</DialogFooter>
		</DialogContent>
	</Dialog>
);

/**
 * `ask(prompt)` resolves true on Confirm and false on anything else, and
 * `dialog` is the element to render once. One question is open at a time; a
 * second ask while one is open answers the first no (it is superseded, never
 * confirmed by the next answer).
 */
export function useKeenableConfirmation(): {
	ask: (prompt: KeenableConfirmationPrompt) => Promise<boolean>;
	dialog: ReactNode;
} {
	const [prompt, setPrompt] = useState<KeenableConfirmationPrompt | null>(null);
	const pending = useRef<((confirmed: boolean) => void) | null>(null);

	const settle = useCallback((confirmed: boolean) => {
		const resolve = pending.current;
		pending.current = null;
		setPrompt(null);
		resolve?.(confirmed);
	}, []);

	const ask = useCallback((next: KeenableConfirmationPrompt) => {
		pending.current?.(false);
		return new Promise<boolean>((resolve) => {
			pending.current = resolve;
			setPrompt(next);
		});
	}, []);

	return {
		ask,
		dialog: <KeenableConfirmDialog prompt={prompt} onAnswer={settle} />,
	};
}
