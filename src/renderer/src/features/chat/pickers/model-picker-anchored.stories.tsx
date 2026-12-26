import "../components/story-electron-shim";
import { ConnectProviderDialog } from "@features/providers/connect-provider-dialog";
import { desktopKeys } from "@shared/api/local-operator/desktop-hooks";
import { defaultQueryOptions } from "@shared/api/query-client";
import { MessageInput } from "@shared/components/composer/message-input";
import type { CanonicalSessionHandle } from "@shared/hooks/use-canonical-session";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { Meta, StoryObj } from "@storybook/react";
import {
	expect,
	fireEvent,
	screen,
	userEvent,
	waitFor,
	within,
} from "@storybook/test";
import {
	QueryClient,
	QueryClientProvider,
	useIsFetching,
	useQueryClient,
} from "@tanstack/react-query";
import { type FC, useRef, useState } from "react";
import type { CanonicalFrontendState } from "../../../../../shared/desktop-session-contract";
import { useSlashDispatch } from "../components/slash-dispatch";
import { pickerStoryFixture } from "./model-picker.stories";
import { PickerOutlet } from "./picker-registry";

const {
	CATALOGUE,
	MODEL_SPEC,
	EFFORT_SPEC,
	installBridge,
	row,
	catalogue,
	catalogueOnly,
	ok,
	receipt,
} = pickerStoryFixture;
const meta = {
	title: "chat-model-picker",
	parameters: { layout: "fullscreen" },
} satisfies Meta;
export default meta;
type Story = StoryObj<{
	theme?: string;
	glass?: "off" | "on";
}>;

const TEST_LEVELS = ["low", "medium", "xhigh", "high"];
const EXACT_MODEL = "Claude Opus 5";
const EXTENDED_MODEL = row({
	provider: "anthropic",
	model_id: "claude-opus-5-extended",
	label: "Claude Opus 5 Extended",
});
const SCROLLED_CATALOGUE = catalogue({
	models: [...CATALOGUE, EXTENDED_MODEL],
});
type QuickStoryKind = "model" | "effort";

const SESSION = "11111111-1111-4111-8111-111111111111";
const noop = () => {};
const DIRECT_HAIKU = "anthropic/claude-haiku-4-5";
const ROUTED_HAIKU = `openrouter/${DIRECT_HAIKU}`;
const MODEL_DEFAULT = /default for new sessions/i;
/* Only asserted ABSENT now: the separate save button was removed. */
const SET_DEFAULT = /Set current model as default/;
const REFRESH_MODELS = /Refresh from providers/i;
const DEFAULT_REFUSED = /The default was not saved: unexpected settings.edit/;
const CATALOGUE_UNAVAILABLE = "Catalogue unavailable";
const PARTIAL_CATALOGUE = /One provider did not answer/;
const HIGH = /^High\b/;
const SIGN_IN_MODEL = /GLM-5\.2/;
const SHOW_ALL = /Show all supported models/i;
const LONG_LABEL =
	"A model name long enough that the named default wraps at the narrow picker width";
const LONG_MODEL = row({
	provider: "openai",
	model_id: "fixed-layout-model",
	label: LONG_LABEL,
});

/** The composer, dispatcher, outlet and Connect modal are production components.
 * Only owner transport is synthetic; selecting a model publishes its next owner
 * frame so tests can distinguish a request from the resulting selection. */
const AnchoredFrame: FC<{
	scrolled?: boolean;
	acceptDefault?: boolean;
	holdDefaultWrite?: boolean;
	holdFirstModel?: boolean;
	recoverCatalogue?: boolean;
}> = ({
	scrolled = false,
	acceptDefault = false,
	holdDefaultWrite = false,
	holdFirstModel = false,
	recoverCatalogue = false,
}) => {
	const [selected, setSelected] = useState(
		scrolled ? EXTENDED_MODEL : acceptDefault ? LONG_MODEL : CATALOGUE[0],
	);
	const [effort, setEffort] = useState("medium");
	const [writes, setWrites] = useState<string[]>([]);
	const [delayedModel, setDelayedModel] = useState<
		"idle" | "pending" | "released" | "settled"
	>("idle");
	const releaseModel = useRef<(() => void) | null>(null);
	const [defaultWriteHeld, setDefaultWriteHeld] = useState(false);
	const releaseDefault = useRef<(() => void) | null>(null);
	const failedLiveListing = useRef(false);
	const commandsKey = desktopKeys.commandsFor(useI18nLocale());
	const fetchingCommands = useIsFetching({ queryKey: commandsKey });
	const queryClient = useQueryClient();
	const commandsReady =
		!fetchingCommands &&
		queryClient.getQueryState(commandsKey)?.status === "success";

	const listing = recoverCatalogue
		? catalogue({
				source: "live",
				errors: { openrouter: "listing unavailable" },
			})
		: scrolled
			? SCROLLED_CATALOGUE
			: acceptDefault
				? catalogue({ models: [...CATALOGUE, LONG_MODEL] })
				: catalogue();
	const frontend = {
		selected_model: {
			provider: selected.provider,
			model_id: selected.model_id,
			display_name: selected.label,
			reasoning: true,
			reasoning_effort: effort,
			reasoning_efforts: TEST_LEVELS,
		},
	} as CanonicalFrontendState;
	installBridge(async (request) => {
		if (request.op === "capabilities")
			return ok({
				desktop_contract: 1,
				desktop_available: true,
				desktop_auth: "bearer",
				features: { commands: 1, catalogues: 1 },
			});
		if (request.op === "commands.list")
			return ok({ commands: [MODEL_SPEC, EFFORT_SPEC] });
		if (request.op === "providers.list") return ok({ providers: [] });
		if (request.op === "commands.entities")
			return ok({
				entities:
					request.command === "effort"
						? TEST_LEVELS.map((value) => ({ value, name: value }))
						: [],
				current: effort,
			});
		if (request.op === "settings.edit") {
			// Hold the real setting request rather than racing a mock timeout to
			// sample the pending layout. The test releases it for either outcome.
			if (holdDefaultWrite && request.key === "hosting") {
				await new Promise<void>((resolve) => {
					releaseDefault.current = resolve;
					setDefaultWriteHeld(true);
				});
			}
			if (acceptDefault) return ok({ key: request.key, value: request.value });
		}
		if (
			request.op === "sessions.command" &&
			(request.command === "model" || request.command === "effort")
		) {
			const command = request.command;
			if (!request.args) {
				if (holdFirstModel && command === "model" && delayedModel === "idle") {
					setDelayedModel("pending");
					await new Promise<void>((resolve) => {
						releaseModel.current = resolve;
					});
				}
				return ok({
					result: {
						kind: "native_action",
						destination: `session.${command}`,
						session_id: SESSION,
						args: "",
						fields: [],
						data: {},
					},
				});
			}
			const selectedRow = listing.models.find(
				({ selector }) => selector === request.args,
			);
			if (command === "model" && selectedRow) {
				setWrites((last) => [...last, `model ${selectedRow.selector}`]);
				setSelected(selectedRow);
				return ok({ result: receipt(selected.selector, selectedRow.selector) });
			}
			if (command === "effort" && TEST_LEVELS.includes(request.args)) {
				const next = request.args;
				setWrites((last) => [...last, `effort ${next}`]);
				setEffort(next);
				return ok({
					result: {
						kind: "notice",
						style: "info",
						text: "Effort set",
						data: {},
					},
				});
			}
		}
		// Neither the shipped registry nor the first provider pass has data.
		// Only a subsequent live refresh may recover with a partial catalogue.
		if (recoverCatalogue && request.op === "models.catalogue") {
			if (request.live && failedLiveListing.current) return ok(listing);
			if (request.live) failedLiveListing.current = true;
			return { status: 503, body: { detail: CATALOGUE_UNAVAILABLE } };
		}
		return catalogueOnly(listing)(request);
	});
	const canonical = {
		status: "unavailable",
		frontend,
		paintPendingModel: noop,
		clearPendingModel: noop,
	} as unknown as CanonicalSessionHandle;
	const { dispatchFromControl, picker } = useSlashDispatch({
		sessionId: SESSION,
		canonical,
		addMessage: noop,
		rebind: noop,
		moveSession: async () => {
			throw new Error("Move is outside the quick picker fixture");
		},
	});
	const runFromControl: typeof dispatchFromControl = async (
		invocation,
		anchor,
	) => {
		const outcome = await dispatchFromControl(invocation, anchor);
		if (holdFirstModel && invocation.name === "model")
			setDelayedModel((now) => (now === "released" ? "settled" : now));
		return outcome;
	};
	return (
		<div
			className="@container/chatcol flex min-h-dvh min-w-0 flex-col justify-end bg-canvas p-3"
			data-commands-ready={commandsReady || undefined}
			data-delayed-model={holdFirstModel ? delayedModel : undefined}
			data-owner-model={selected.selector}
			data-owner-effort={effort}
			data-picker-writes={JSON.stringify(writes)}
		>
			{holdDefaultWrite && (
				<button
					type="button"
					hidden
					data-release-default-write
					disabled={!defaultWriteHeld}
					onClick={() => {
						releaseDefault.current?.();
						setDefaultWriteHeld(false);
					}}
				>
					Release default write
				</button>
			)}
			{holdFirstModel && (
				<button
					type="button"
					disabled={delayedModel !== "pending"}
					onClick={() => {
						releaseModel.current?.();
						setDelayedModel("released");
					}}
				>
					Release model receipt
				</button>
			)}
			<MessageInput
				conversationId={SESSION}
				isLoading={false}
				messages={[]}
				onSendMessage={async () => false}
				onSlashCommand={runFromControl}
				sessionStatus={{
					frontend,
					effortEntities: TEST_LEVELS.map((value) => ({ value })),
					onCommand: runFromControl,
				}}
			/>
			{picker && <PickerOutlet context={picker} />}
			<ConnectProviderDialog />
		</div>
	);
};

const chipFor = (kind: QuickStoryKind) =>
	waitFor(() => {
		const chip = document.querySelector<HTMLButtonElement>(
			`[data-composer-picker="${kind}"]`,
		);
		if (!chip || !document.querySelector("[data-commands-ready]"))
			throw new Error(`Waiting for ${kind} composer chip and registry`);
		return chip;
	});
const quickDialog = (kind: QuickStoryKind) =>
	waitFor(() => {
		const dialog = document.querySelector<HTMLElement>(
			`[role="dialog"][data-quick-picker="${kind}"]`,
		);
		if (!dialog) throw new Error(`Missing ${kind} picker dialog`);
		return dialog;
	});
const openFromChip = async (kind: QuickStoryKind) => {
	const chip = await chipFor(kind);
	await userEvent.click(chip);
	const dialog = await quickDialog(kind);
	const input = await within(dialog).findByRole(
		kind === "model" ? "combobox" : "listbox",
	);
	await waitFor(() => expect(input).toHaveFocus());
	return { chip, dialog, input };
};
const box = (node: Element) => node.getBoundingClientRect();

function expectComposerPickerPaint(dialog: HTMLElement, list: HTMLElement) {
	const rows = within(list).getAllByRole("option");
	// Model rows are compact 32px single-line rows with no gap; Effort keeps
	// its 2px row gap.
	const expectedGap =
		dialog.getAttribute("data-quick-picker") === "model" ? 0 : 2;
	const adjacent = rows.slice(1).flatMap((row, index) => {
		const previous = rows[index];
		return previous.parentElement === row.parentElement
			? [box(row).top - box(previous).bottom]
			: [];
	});
	expect(adjacent.length).toBeGreaterThan(0);
	for (const gap of adjacent) expect(gap).toBeCloseTo(expectedGap, 1);
	const active = within(list).getByRole("option", { selected: true });
	expect(getComputedStyle(active, "::before").content).toBe("none");
	const current = list.querySelector('[data-current="true"]');
	expect(current).not.toBeNull();
	const currentCheck = current?.querySelector(
		"[data-picker-current-check][aria-label]",
	);
	expect(currentCheck).not.toBeNull();
	expect(dialog.querySelector("[data-picker-close]")).not.toBeNull();
	expect(
		dialog.querySelector("[data-picker-footer] [data-picker-close]"),
	).toBeNull();

	// Two-tier composer sibling: outer shell carries `data-glass-overlay` (translucent
	// on glass, full theme `--lo-surface` on solid) and wraps `[data-picker-well]`
	// (`--picker-paper` = `--lo-elevated` on solid, deepened/brightened glass well on glass).
	expect(dialog).toHaveAttribute("data-glass-overlay", "");
	const well = dialog.querySelector<HTMLElement>("[data-picker-well]");
	expect(well).not.toBeNull();
	if (well && !document.documentElement.hasAttribute("data-glass")) {
		const swatch = document.createElement("span");
		swatch.style.backgroundColor = "var(--lo-surface)";
		dialog.append(swatch);
		try {
			expect(getComputedStyle(dialog).backgroundColor).toBe(
				getComputedStyle(swatch).backgroundColor,
			);
			swatch.style.backgroundColor = "var(--picker-paper)";
			expect(getComputedStyle(well).backgroundColor).toBe(
				getComputedStyle(swatch).backgroundColor,
			);
		} finally {
			swatch.remove();
		}
	}
}
const anchorGap = (chip: Element, dialog: Element) =>
	box(chip).top - box(dialog).bottom;
const assertWrites = async (
	model: string,
	effort: string,
	writes: string[],
) => {
	await waitFor(() => {
		const owner = document.querySelector("[data-owner-model]");
		expect(owner).toHaveAttribute("data-owner-model", model);
		expect(owner).toHaveAttribute("data-owner-effort", effort);
		expect(
			JSON.parse(owner?.getAttribute("data-picker-writes") ?? "[]"),
		).toEqual(writes);
	});
};

export const AnchoredModel: Story = {
	render: () => <AnchoredFrame />,
	play: async () => {
		const { chip, dialog, input } = await openFromChip("model");
		const list = await within(dialog).findByRole("listbox");
		expect(dialog).toHaveAttribute("data-picker-placement", "anchored");
		expect(anchorGap(chip, dialog)).toBeCloseTo(6, 0);
		expectComposerPickerPaint(dialog, list);
		// Scope sits in the filter bar above the listbox and persist in the toolbar
		// below it, so select by accessible name rather than DOM order.
		// R3: the default preference is the shared `Switch`; the scope filter is a
		// real pressed `button` whose own label is its accessible name.
		const persistBox = within(dialog).getByRole<HTMLButtonElement>("switch", {
			name: MODEL_DEFAULT,
		});
		const showAllBox = within(dialog).getByRole<HTMLButtonElement>("button", {
			name: SHOW_ALL,
		});
		const persistLabel = persistBox?.labels?.[0];
		expect(persistBox).toBeDefined();
		expect(showAllBox).toBeDefined();
		expect(showAllBox.getAttribute("aria-pressed")).toBe("false");
		if (persistBox && showAllBox && persistLabel) {
			expect(box(persistLabel).height).toBeGreaterThanOrEqual(24);
			expect(box(showAllBox).height).toBeGreaterThanOrEqual(24);
			// Scope sits in the filter bar above the list; the persist switch
			// is the toolbar control below it.
			const filterBar = dialog.querySelector("[data-picker-filter-bar]");
			const checksBar = dialog.querySelector("[data-model-picker-checks]");
			expect(filterBar?.contains(showAllBox)).toBe(true);
			expect(checksBar?.contains(persistBox)).toBe(true);
			expect(box(showAllBox).bottom).toBeLessThanOrEqual(box(list).top + 1);
			expect(box(persistBox).top).toBeGreaterThanOrEqual(box(list).bottom - 1);
			// The scope button's own 6px inset is the well padding + 6, so its
			// box starts at the well's content edge - the search input's left edge.
			expect(box(showAllBox).left).toBeCloseTo(box(input).left, 0);
			// The fixed persist label is one line: no reserved second line.
			const lineHeight = Number.parseFloat(
				getComputedStyle(persistLabel).lineHeight,
			);
			expect(box(persistLabel).height).toBeLessThanOrEqual(lineHeight * 1.6);
		}
		const resting = [box(input).top, box(list).top];
		for (const next of ["g", "p", "t", "-", "6", "-luna"]) {
			await userEvent.keyboard(next);
			expect(box(input).top).toBeCloseTo(resting[0], 0);
			expect(box(list).top).toBeCloseTo(resting[1], 0);
			expect(input).toHaveFocus();
		}
		await userEvent.clear(input);
		expect(box(input).top).toBeCloseTo(resting[0], 0);
		expect(box(list).top).toBeCloseTo(resting[1], 0);
		expect(input).toHaveFocus();
	},
};

export const AnchoredEffort: Story = {
	render: () => <AnchoredFrame />,
	play: async () => {
		const { chip, dialog, input: list } = await openFromChip("effort");
		expect(within(dialog).queryByRole("combobox")).toBeNull();
		expectComposerPickerPaint(dialog, list);
		expect(
			within(list).getByRole("option", { selected: true }),
		).toHaveTextContent("Medium");
		const current = within(list).getByRole("option", {
			name: "Medium Current",
		});
		const next = within(list).getByRole("option", { name: "xHigh" });
		const restingHeight = box(next).height;
		await userEvent.keyboard("{ArrowDown}");
		// Current is the committed value. Enter's target must also read without
		// colour, including when a third row has the pointer wash.
		const active = within(list).getByRole("option", { selected: true });
		expect(active).toBe(next);
		const weight = (row: HTMLElement, label: string) =>
			Number(getComputedStyle(within(row).getByText(label)).fontWeight);
		expect(weight(active, "xHigh")).toBeGreaterThan(weight(current, "Medium"));
		expect(box(active).height).toBeCloseTo(restingHeight, 1);
		if (matchMedia("(hover: hover)").matches) {
			const neighbor = within(list).getByRole("option", { name: "Low" });
			await userEvent.hover(neighbor);
			expect(neighbor).toHaveAttribute("data-hovered", "true");
			expect(active).toHaveAttribute("aria-selected", "true");
			expect(current).toHaveAttribute("data-current", "true");
			expect(box(current).top - box(neighbor).bottom).toBeCloseTo(2, 1);
			expect(weight(active, "xHigh")).toBeGreaterThan(weight(neighbor, "Low"));
			const activeFill = getComputedStyle(active).backgroundColor;
			const hoverFill = getComputedStyle(neighbor).backgroundColor;
			expect(activeFill).not.toBe(hoverFill);
			for (const fill of [activeFill, hoverFill]) {
				expect(fill).not.toBe("rgba(0, 0, 0, 0)");
			}
			await userEvent.unhover(neighbor);
		}
		await userEvent.keyboard("{ArrowDown}");
		expect(
			within(list).getByRole("option", { selected: true }),
		).toHaveTextContent(HIGH);
		await userEvent.keyboard("{Enter}");
		await assertWrites(CATALOGUE[0].selector, "high", ["effort high"]);
		await within(list).findByRole("option", { name: "High Current" });
		expect(dialog).toHaveAttribute("data-picker-placement", "anchored");
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(chip).toHaveFocus());
	},
};

/* fireEvent.input rather than userEvent.keyboard for search text: userEvent's
 * setUIValue writes through React's wrapped value setter BEFORE dispatching
 * `input`, advancing _valueTracker so React skips onChange when story play steps
 * run outside act. fireEvent sets via the native prototype setter inside
 * Storybook's act-wrapped instrumentation; keys go through fireEvent.keyDown
 * (the component's own onKeyDown) with each arrow's commit awaited in turn. */
const selectedOptionValue = (list: HTMLElement) =>
	within(list)
		.queryByRole("option", { selected: true })
		?.getAttribute("data-option-value") ?? null;

const steerToValue = async (
	list: HTMLElement,
	input: HTMLElement,
	target: string,
) => {
	// ArrowDown wraps modulo the option count, so N presses from any index visit
	// every row; each press awaits its committed selection before the next.
	const maxSteps = within(list).getAllByRole("option").length;
	for (
		let step = 0;
		step < maxSteps && selectedOptionValue(list) !== target;
		step += 1
	) {
		const previous = selectedOptionValue(list);
		fireEvent.keyDown(input, { key: "ArrowDown" });
		if (maxSteps > 1) {
			await waitFor(() => expect(selectedOptionValue(list)).not.toBe(previous));
		}
	}
	await waitFor(() => expect(selectedOptionValue(list)).toBe(target));
};

export const AnchoredModelRetarget: Story = {
	render: () => <AnchoredFrame scrolled />,
	play: async () => {
		const { chip, dialog, input } = await openFromChip("model");
		const list = await within(dialog).findByRole("listbox");
		const initiallyActive = await within(list).findByRole("option", {
			selected: true,
		});
		expect(initiallyActive).toHaveTextContent(EXTENDED_MODEL.label);
		const y = box(chip).top;
		input.focus();
		fireEvent.input(input, { target: { value: EXACT_MODEL } });
		await waitFor(() => {
			expect(input).toHaveValue(EXACT_MODEL);
			expect(selectedOptionValue(list)).toBe(CATALOGUE[0].selector);
		});
		const next = within(list).getByRole("option", { selected: true });
		await waitFor(() => {
			expect(next).not.toHaveTextContent(EXTENDED_MODEL.label);
			expect(next).toHaveTextContent(EXACT_MODEL);
			expect(box(next).top).toBeGreaterThanOrEqual(box(list).top);
			expect(box(next).bottom).toBeLessThanOrEqual(box(list).bottom);
			expect(box(chip).top).toBe(y);
		});
		expect(input).toHaveFocus();
		fireEvent.keyDown(input, { key: "Enter" });
		await assertWrites(CATALOGUE[0].selector, "medium", [
			`model ${CATALOGUE[0].selector}`,
		]);
		await within(dialog).findByText(
			receipt(EXTENDED_MODEL.selector, CATALOGUE[0].selector).text,
		);
	},
};

export const AnchoredModelExactProvider: Story = {
	render: () => <AnchoredFrame />,
	play: async () => {
		const { dialog, input } = await openFromChip("model");
		const list = await within(dialog).findByRole("listbox");
		await userEvent.click(input);
		expect(input).toHaveFocus();
		fireEvent.input(input, { target: { value: "haiku" } });
		await waitFor(() => {
			expect(input).toHaveValue("haiku");
			const rows = within(list).getAllByRole("option");
			expect(rows).toHaveLength(2);
			const values = rows
				.map((r) => r.getAttribute("data-option-value"))
				.sort();
			expect(values).toEqual([DIRECT_HAIKU, ROUTED_HAIKU].sort());
		});
		// Two Haiku routes share the human name: steer to the router row by value
		// rather than an assumed index.
		await steerToValue(list, input, ROUTED_HAIKU);
		fireEvent.keyDown(input, { key: "Enter" });
		await assertWrites(ROUTED_HAIKU, "medium", [`model ${ROUTED_HAIKU}`]);
		await within(dialog).findByText(
			receipt(CATALOGUE[0].selector, ROUTED_HAIKU).text,
		);
		input.focus();
		expect(input).toHaveFocus();
		fireEvent.input(input, { target: { value: "" } });
		await waitFor(() => expect(input).toHaveValue(""));
		fireEvent.input(input, { target: { value: DIRECT_HAIKU } });
		await waitFor(() => expect(selectedOptionValue(list)).toBe(DIRECT_HAIKU));
		fireEvent.keyDown(input, { key: "Enter" });
		await assertWrites(DIRECT_HAIKU, "medium", [
			`model ${ROUTED_HAIKU}`,
			`model ${DIRECT_HAIKU}`,
		]);
		await within(dialog).findByText(receipt(ROUTED_HAIKU, DIRECT_HAIKU).text);
	},
};

const defaultGeometry = async (accept: boolean, untick = false) => {
	const { chip, dialog, input } = await openFromChip("model");
	const list = await within(dialog).findByRole("listbox");
	await waitFor(() => expect(anchorGap(chip, dialog)).toBeCloseTo(6, 0));
	/*
	 * The one default control is the fixed-label persist checkbox: no separate
	 * "Set current model as default" button, and no swapping label that needed a
	 * reserved two-line cell.
	 */
	expect(
		within(dialog).queryByRole("button", { name: SET_DEFAULT }),
	).toBeNull();
	const check = within(dialog).getByRole("switch", { name: MODEL_DEFAULT });
	const scope = within(dialog).getByRole("button", { name: SHOW_ALL });
	expect(scope.getAttribute("aria-pressed")).toBe("false");
	const labelFor = (control: HTMLElement) => {
		const label = dialog.querySelector<HTMLLabelElement>(
			`label[for="${control.id}"]`,
		);
		if (!label) throw new Error(`Missing label for ${control.id}`);
		return label;
	};
	const label = labelFor(check);
	const labelLineHeight = Number.parseFloat(getComputedStyle(label).lineHeight);
	const FIXED_LABEL = /default for new sessions/i;
	// One fixed single line: the full sentence at regular width, the compact
	// localized label below 400px; the explanation (naming the applied model)
	// stays in the label's title and the checkbox's accessible description.
	const expectSingleLineLabel = () => {
		expect(check).toHaveAccessibleName(FIXED_LABEL);
		expect(box(label).height).toBeLessThanOrEqual(labelLineHeight * 1.6);
		expect(label).toHaveAttribute(
			"title",
			expect.stringMatching(
				/^Sets .+ as the default now\. While checked, new picks also update the default\.$/,
			),
		);
		expect(check).toHaveAttribute(
			"aria-description",
			expect.stringMatching(/as the default now\./),
		);
	};
	expect(check).not.toBeChecked();
	expectSingleLineLabel();
	const refresh = within(dialog).getByRole("button", { name: REFRESH_MODELS });
	const closeButton = dialog.querySelector<HTMLElement>("[data-picker-close]");
	if (!closeButton) throw new Error("Missing [data-picker-close]");
	// The compact refresh icon button carries no visible label; its accessible
	// name is the constant verb and its tooltip carries the busy wording.
	expect(refresh.textContent ?? "").toBe("");
	const row = within(list).getAllByRole("option")[0];
	const well = dialog.querySelector<HTMLElement>("[data-picker-well]");
	if (!well) throw new Error("Missing [data-picker-well]");
	// Scope and refresh share the slim filter bar above the list, pinned with the
	// search input and outside the height-locked list body.
	const filterBar = dialog.querySelector<HTMLElement>(
		"[data-picker-filter-bar]",
	);
	if (!filterBar) throw new Error("Missing [data-picker-filter-bar]");
	expect(filterBar.contains(scope)).toBe(true);
	// Search, refresh and close share ONE header row; the scope checkbox sits
	// in its own compact row beneath it, above the list.
	const header = dialog.querySelector<HTMLElement>(
		"[data-picker-model-header]",
	);
	if (!header) throw new Error("Missing [data-picker-model-header]");
	expect(header.contains(input)).toBe(true);
	expect(header.contains(refresh)).toBe(true);
	expect(header.contains(closeButton)).toBe(true);
	expect(filterBar.contains(refresh)).toBe(false);
	expect(box(scope).bottom).toBeLessThanOrEqual(box(list).top + 1);
	expect(box(refresh).bottom).toBeLessThanOrEqual(box(list).top + 1);
	expect(box(header).bottom).toBeLessThanOrEqual(box(filterBar).top + 1);
	// Scope sits at the left edge (aligned with the search input).
	expect(Math.abs(box(scope).left - box(input).left)).toBeLessThanOrEqual(2);
	expect(box(refresh).right).toBeLessThanOrEqual(box(well).right + 1);
	const targets = [dialog, well, input, row, check, label, scope, refresh];
	const listBefore = box(list);
	const boxes = () =>
		targets.map((element) => [
			box(element).x,
			box(element).y,
			box(element).width,
			box(element).height,
		]);
	const before = boxes();
	/*
	 * Every measured control holds its box. When an in-flow receipt appears the
	 * LISTBOX shrinks cleanly inside the height-locked envelope
	 * (`allowListShrink`), but its top, left and width hold, and the outer shell,
	 * well, search input, filter bar controls, persist checkbox and first row do
	 * not move by a pixel.
	 */
	const expectUnmoved = (allowListShrink = false) => {
		const after = boxes();
		for (const [i, target] of before.entries()) {
			for (const [axis, value] of target.entries())
				expect(after[i][axis]).toBeCloseTo(value, 0);
		}
		const listAfter = box(list);
		expect(listAfter.x).toBeCloseTo(listBefore.x, 0);
		expect(listAfter.y).toBeCloseTo(listBefore.y, 0);
		expect(listAfter.width).toBeCloseTo(listBefore.width, 0);
		if (!allowListShrink)
			expect(listAfter.height).toBeCloseTo(listBefore.height, 0);
		expectSingleLineLabel();
	};
	// The adjacent label is part of the effective hit target at this density.
	await userEvent.click(label);
	const release = await waitFor(() => {
		const button = document.querySelector<HTMLButtonElement>(
			"[data-release-default-write]:enabled",
		);
		if (!button) throw new Error("Waiting for the default write to be held");
		return button;
	});
	expect(check).toBeChecked();
	// The label stays its one fixed sentence while the write is pending.
	expectSingleLineLabel();
	expectUnmoved();
	release.click();
	if (accept) {
		const saved = `Default for new sessions: ${LONG_LABEL}`;
		// The fixed label cannot name the saved default: the result strip does.
		await within(dialog).findByText(saved);
		expect(check).toBeChecked();
		expectUnmoved(true);
		const receiptBox = dialog.querySelector<HTMLElement>(
			"[data-picker-receipt]",
		);
		expect(receiptBox).not.toBeNull();
		if (receiptBox) {
			expect(box(list).bottom).toBeLessThanOrEqual(box(receiptBox).top + 1);
			expect(receiptBox.textContent ?? "").toContain(saved);
		}
	} else {
		await within(dialog).findByText(DEFAULT_REFUSED);
		expect(check).not.toBeChecked();
		// Outer popover, well, search input, filter bar controls and the persist
		// checkbox stay fixed while `[role="listbox"]` shrinks cleanly above the
		// in-flow receipt.
		expectUnmoved(true);
		const receiptBox = dialog.querySelector<HTMLElement>(
			"[data-picker-receipt]",
		);
		expect(receiptBox).not.toBeNull();
		if (receiptBox) {
			const receiptRect = box(receiptBox);
			expect(box(list).bottom).toBeLessThanOrEqual(receiptRect.top + 1);
			list.scrollTop = list.scrollHeight;
			const options = within(list).getAllByRole("option");
			const lastRow = options[options.length - 1];
			const lastRect = box(lastRow);
			expect(lastRect.bottom).toBeLessThanOrEqual(receiptRect.top + 1);
			const hit = document.elementFromPoint(
				lastRect.x + lastRect.width / 2,
				lastRect.y + lastRect.height / 2,
			);
			expect(lastRow.contains(hit)).toBe(true);
		}
	}
	if (untick) {
		await userEvent.click(check);
		expect(check).not.toBeChecked();
		// Unticking clears the receipt, so the list returns to its resting height
		// and nothing has moved.
		expectUnmoved(false);
	}
	for (const target of [check, scope, refresh]) {
		const rect = box(target);
		const hit = document.elementFromPoint(
			rect.x + rect.width / 2,
			rect.y + rect.height / 2,
		);
		expect(target.contains(hit)).toBe(true);
	}
};

export const AnchoredModelDefaultRefusal: Story = {
	render: () => <AnchoredFrame holdDefaultWrite />,
	play: () => defaultGeometry(false),
};

export const AnchoredModelDefaultLongLabel: Story = {
	render: () => <AnchoredFrame acceptDefault holdDefaultWrite />,
	play: () => defaultGeometry(true, true),
};

const narrowViewport = {
	defaultViewport: "pickerNarrow",
	viewports: {
		pickerNarrow: {
			name: "Narrow picker",
			styles: { width: "390px", height: "600px" },
			type: "mobile",
		},
	},
};
export const AnchoredModelDefaultRefusalNarrow: Story = {
	...AnchoredModelDefaultRefusal,
	parameters: { viewport: narrowViewport },
};

export const AnchoredModelDefaultLongLabelNarrow: Story = {
	...AnchoredModelDefaultLongLabel,
	parameters: { viewport: narrowViewport },
	play: () => defaultGeometry(true),
};

const CatalogueRecoveryFrame = () => {
	const [client] = useState(() => {
		// Rerun remounts the frame but retains the preview's cache. Give each
		// play a fresh catalogue and let only the manual refresh advance it.
		const fresh = new QueryClient({ defaultOptions: defaultQueryOptions });
		fresh.setQueryDefaults(desktopKeys.catalogue, { retry: false });
		return fresh;
	});
	return (
		<QueryClientProvider client={client}>
			<AnchoredFrame recoverCatalogue />
		</QueryClientProvider>
	);
};

export const AnchoredModelCatalogueRecovery: Story = {
	parameters: { viewport: narrowViewport },
	render: () => <CatalogueRecoveryFrame />,
	play: async () => {
		const { dialog, input } = await openFromChip("model");
		const picker = within(dialog);
		await picker.findByText(CATALOGUE_UNAVAILABLE, { exact: false });
		const refresh = await picker.findByRole("button", {
			name: "Refresh from providers",
		});
		await waitFor(() => expect(refresh).toBeEnabled());
		input.focus();
		fireEvent.input(input, { target: { value: "haiku" } });
		await waitFor(() => expect(input).toHaveValue("haiku"));
		expect(picker.queryByRole("listbox")).toBeNull();
		await userEvent.click(refresh);
		await picker.findByText(PARTIAL_CATALOGUE);
		const list = await picker.findByRole("listbox");
		await steerToValue(list, input, DIRECT_HAIKU);
		await waitFor(() => {
			const active = within(list).getByRole("option", { selected: true });
			expect(input).toHaveValue("haiku");
			expect(input).toHaveAttribute("aria-activedescendant", active.id);
			expect(active.getAttribute("data-option-value")).toBe(DIRECT_HAIKU);
			expect(active).toHaveTextContent("Claude Haiku 4.5");
			expect(box(active).top).toBeGreaterThanOrEqual(box(list).top);
			expect(box(active).bottom).toBeLessThanOrEqual(box(list).bottom);
		});
		await userEvent.click(input);
		fireEvent.keyDown(input, { key: "Enter" });
		await assertWrites(DIRECT_HAIKU, "medium", [`model ${DIRECT_HAIKU}`]);
	},
};

export const ComposerSlashAndConnect: Story = {
	render: () => <AnchoredFrame />,
	play: async () => {
		await chipFor("model");
		const composer = screen.getByLabelText("Message");
		await userEvent.click(composer);
		await userEvent.keyboard("/model");
		await within(composer.closest("form") ?? document.body).findByText(
			"Enter runs /model.",
		);
		await userEvent.keyboard("{Enter}");
		const model = await quickDialog("model");
		expect(model).toHaveAttribute("data-picker-placement", "fallback");
		const search = within(model).getByRole("combobox");
		await waitFor(() => expect(search).toHaveFocus());
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(composer).toHaveFocus());
		await userEvent.keyboard("/effort{Enter}");
		const effort = await quickDialog("effort");
		expect(effort).toHaveAttribute("data-picker-placement", "fallback");
		await waitFor(() =>
			expect(within(effort).getByRole("listbox")).toHaveFocus(),
		);
		await userEvent.keyboard("{Escape}");
		await openFromChip("effort");
		await userEvent.click(await chipFor("model"));
		const adjacent = await quickDialog("model");
		expect(adjacent).toHaveAttribute("data-picker-placement", "anchored");
		const scope = within(adjacent).queryByRole("button", { name: SHOW_ALL });
		if (scope) await userEvent.click(scope);
		const unconnected = await within(adjacent).findByRole("option", {
			name: SIGN_IN_MODEL,
		});
		await userEvent.click(unconnected);
		await screen.findByRole("dialog", { name: "Connect a model provider" });
		await assertWrites(CATALOGUE[0].selector, "medium", []);
	},
};

export const AnchoredModelGlass: Story = {
	args: { glass: "on" },
	render: () => <AnchoredFrame />,
	play: async () => {
		expect(document.documentElement.hasAttribute("data-glass")).toBe(true);
		const { chip, dialog, input } = await openFromChip("model");
		const list = await within(dialog).findByRole("listbox");
		expect(dialog).toHaveAttribute("data-picker-placement", "anchored");
		expect(anchorGap(chip, dialog)).toBeCloseTo(6, 0);
		expectComposerPickerPaint(dialog, list);
		// Open auto-focus ring is suppressed while the caret stays live in search.
		expect(input).toHaveAttribute("data-picker-open-focus", "true");
		await userEvent.tab();
		expect(input).not.toHaveAttribute("data-picker-open-focus");
	},
};

export const AnchoredEffortGlass: Story = {
	args: { glass: "on" },
	render: () => <AnchoredFrame />,
	play: async () => {
		expect(document.documentElement.hasAttribute("data-glass")).toBe(true);
		const { dialog, input: list } = await openFromChip("effort");
		expect(dialog).toHaveAttribute("data-picker-placement", "anchored");
		expectComposerPickerPaint(dialog, list);
		// Effort widens to 352px so the default checkbox and footer hint stay single-line.
		expect(box(dialog).width).toBeGreaterThanOrEqual(340);
		expect(list).toHaveAttribute("data-picker-open-focus", "true");
		await userEvent.tab();
		expect(list).not.toHaveAttribute("data-picker-open-focus");
	},
};

/** An older owner's reply completes, but it cannot take back the presentation slot. */
export const SupersededModelReceipt: Story = {
	render: () => <AnchoredFrame holdFirstModel />,
	play: async () => {
		await userEvent.click(await chipFor("model"));
		const release = screen.getByRole("button", {
			name: "Release model receipt",
		});
		await waitFor(() => expect(release).toBeEnabled());
		const { chip } = await openFromChip("effort");
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(chip).toHaveFocus());
		await userEvent.click(release);
		await waitFor(() =>
			expect(
				document.querySelector('[data-delayed-model="settled"]'),
			).not.toBeNull(),
		);
		expect(document.querySelector("[data-quick-picker]")).toBeNull();
		const { input } = await openFromChip("model");
		expect(input).toHaveFocus();
	},
};
