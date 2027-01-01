import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { BackdropLayer } from "@shared/components/backdrop";
import {
	Button,
	Checkbox,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Textarea,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	BACKDROP_MIME,
	type BackdropDestination,
	MAX_BACKDROP_BYTES,
	type VisibilityProposal,
	saveBackdrop,
	useBackdrops,
	validateBackdropFile,
	visibilityChanges,
} from "@shared/store/backdrops";
import { themes } from "@shared/themes";
import { useSavedAppearance } from "@shared/themes/use-resolved-appearance";
import { ArrowUp, FileImage } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
	type Backdrop,
	type BackdropEffect,
	type BackdropSource,
	type BackdropTarget,
	parseBackdropEffect,
	resolveBackdrop,
} from "../../../../../shared/backdrops";

const targets = {
	newChat: "ui.chat.header.new_chat",
	chat: "ui.backdrops.chat",
	sidebar: "ui.backdrops.sidebar",
} as const;
const backgrounds = {
	theme: "ui.backdrops.theme",
	off: "ui.backdrops.off",
	media: "ui.backdrops.media",
	rain: "ui.backdrops.rain",
	stars: "ui.backdrops.stars",
	custom: "ui.backdrops.custom",
} as const;

type Media = Extract<BackdropSource, { kind: "media" }>;
type Draft = {
	choice: keyof typeof backgrounds;
	themeOpacity?: number;
	opacity: number;
	json: string;
	media?: Media;
	file?: Blob;
	tile: boolean;
};
export type BackdropProposal =
	| VisibilityProposal
	| {
			file: Blob;
			target: BackdropDestination;
			opacity: number;
	  };

function draftOf(current?: Backdrop): Draft {
	const source = current?.source;
	const media = source?.kind === "media" ? source : undefined;
	const effect = source?.kind === "effect" ? source.effect : undefined;
	const custom =
		effect && Object.values(effect).filter((v) => v !== undefined).length > 1;
	return {
		choice: effect
			? custom
				? "custom"
				: effect.type
			: media
				? "media"
				: source?.kind === "none"
					? "off"
					: "theme",
		opacity:
			source && source.kind !== "theme" && source.kind !== "none"
				? (current?.opacity ?? 20)
				: 20,
		themeOpacity: source?.kind === "theme" ? current?.opacity : undefined,
		json: JSON.stringify(
			custom
				? effect
				: { type: effect?.type ?? "rain", speed: 1, density: 50, size: 16 },
			null,
			2,
		),
		media,
		tile: media?.fit === "tile",
	};
}

function parseRecipe(input: string): BackdropEffect | null {
	try {
		return parseBackdropEffect(JSON.parse(input));
	} catch {
		return null;
	}
}

// Snapshot the selection before the first preview. Both Apply and the samples
// must use the bytes the user actually saw, even for a native file that moves.
type Upload =
	| { file: Blob; blob: Blob; url: string; type: "image" | "video" }
	| { file: Blob; failed: true };
function useUpload(file?: Blob) {
	const [result, setResult] = useState<Upload>();
	useEffect(() => {
		if (!file) return;
		let stale = false;
		let url: string | undefined;
		async function preview(input: Blob) {
			if (input.size > MAX_BACKDROP_BYTES) throw new Error("file too large");
			const blob = new Blob([await input.arrayBuffer()], { type: input.type });
			const type = await validateBackdropFile(blob);
			if (stale) return;
			url = URL.createObjectURL(blob);
			setResult({ file: input, blob, type, url });
		}
		void preview(file).catch(() => {
			if (!stale) setResult({ file, failed: true });
		});
		return () => {
			stale = true;
			if (url) URL.revokeObjectURL(url);
		};
	}, [file]);
	return file && result?.file === file ? result : undefined;
}

function Choice({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: string;
	options: Record<string, string>;
	onChange: (value: string) => void;
}) {
	const id = useId();
	return (
		<div className={cn("flex min-w-0 flex-col gap-1")}>
			<Label htmlFor={id} className={cn("text-ink-muted text-meta")}>
				{label}
			</Label>
			<Select value={value} onValueChange={onChange}>
				<SelectTrigger id={id}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{Object.entries(options).map(([key, text]) => (
						<SelectItem key={key} value={key}>
							{text}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	);
}

/** Each preview scopes the same renderer to a local palette. "Current" inherits
 * the actual composed CSS, including a user's custom theme, accent and contrast.
 * Comparing other palettes never writes preferences or changes the app theme. */
function Sample({
	mode,
	target,
	backdrop,
	url,
}: {
	mode: "light" | "dark";
	target: BackdropTarget;
	backdrop: Backdrop | null;
	url?: string;
}) {
	const { appearance, resolved, savedBase } = useSavedAppearance();
	const active = resolved.palette.mode === mode;
	const [selection, setSelection] = useState(
		active
			? "current"
			: mode === "light"
				? "localOperatorLight"
				: "localOperatorDark",
	);
	const options = Object.fromEntries(
		Object.values(themes)
			.filter((item) => item.theme.palette.mode === mode)
			.map((item) => [item.id, item.name]),
	);
	const current = selection === "current";
	const theme = current ? (savedBase ?? appearance.themeName) : selection;
	const sample = resolveBackdrop(
		backdrop ? { [target]: backdrop } : {},
		target,
		theme,
	);
	const sidebar = target === "sidebar";
	return (
		<div className={cn("flex min-w-0 flex-col gap-2")}>
			<Choice
				label={
					mode === "light"
						? t("ui.settings.appearance.theme_selector.light")
						: t("ui.settings.appearance.theme_selector.dark")
				}
				value={selection}
				options={
					active
						? { current: t("ui.backdrops.active_theme"), ...options }
						: options
				}
				onChange={setSelection}
			/>
			<div
				aria-hidden="true"
				data-backdrop-preview={mode}
				data-theme={current ? undefined : selection}
				className={cn(
					"relative isolate flex min-h-32 flex-1 flex-col justify-center overflow-hidden rounded-md p-3 text-body-sm text-ink",
					sidebar ? "bg-surface" : "bg-canvas",
				)}
			>
				<BackdropLayer backdrop={sample} mediaUrl={url} />
				<div className={cn("relative flex flex-col gap-2 wrap-anywhere")}>
					{sidebar ? (
						<>
							<span className={cn("px-2 text-ink-muted")}>
								{t("ui.settings.appearance.layers.preview.row_inbox")}
							</span>
							<span className={cn("rounded-sm bg-row-selected px-2 py-1")}>
								{t("ui.settings.appearance.layers.preview.row_research")}
							</span>
							<span className={cn("px-2 text-ink-muted")}>
								{t("ui.settings.appearance.layers.preview.row_release")}
							</span>
						</>
					) : target === "newChat" ? (
						<>
							<p className={cn("text-center text-heading")}>
								{t("ui.chat.composer.welcome")}
							</p>
							<div
								className={cn(
									"flex items-center justify-between gap-2 rounded-md bg-surface px-3 py-2 text-ink-dim",
								)}
							>
								{t(
									"ui.settings.appearance.layers.preview.composer_placeholder",
								)}
								<ArrowUp
									aria-hidden="true"
									className={cn(
										"size-5 shrink-0 rounded-sm bg-accent p-0.5 text-on-accent",
									)}
								/>
							</div>
						</>
					) : (
						<>
							<p
								className={cn(
									"self-end rounded-md bg-message-surface px-2 py-1",
								)}
							>
								{t("ui.settings.appearance.layers.preview.user_message")}
							</p>
							<p>
								{t("ui.settings.appearance.layers.preview.agent_reply")}{" "}
								<code
									className={cn(
										"rounded-xs bg-sunken px-1 font-mono text-token-command",
									)}
								>
									{t("ui.settings.appearance.layers.preview.code")}
								</code>
							</p>
						</>
					)}
				</div>
			</div>
		</div>
	);
}

/** Settings and a conversational proposal share the same explicit commit
 * boundary. Opening, inspecting and cancelling never persist a draft. */
export function BackdropDialog({
	initial: request,
	initialTarget = "newChat",
	onClose,
}: {
	initial?: BackdropProposal;
	initialTarget?: BackdropTarget;
	onClose: (applied: boolean) => void;
}) {
	const locale = useI18nLocale();
	// This dialog can be reached from the settings page, a tool action or
	// the lightbox. Radix has no DialogTrigger in this conditional mount.
	const [opener] = useState(() => document.activeElement);
	const saved = useBackdrops();
	const { appearance, savedBase, resolved } = useSavedAppearance();
	const theme = savedBase ?? appearance.themeName;
	const visibility = request && "mode" in request ? request : undefined;
	const initial = request && "file" in request ? request : undefined;
	const changes = visibility && visibilityChanges(saved, theme, visibility);
	const [target, setTarget] = useState<BackdropTarget>(
		initial?.target === "both" ? "newChat" : (initial?.target ?? initialTarget),
	);
	// Unassigned screens inherit different calibrated levels, never an implicit link.
	const [both, setBoth] = useState(initial?.target === "both");
	const [draft, setDraft] = useState<Draft>(() =>
		initial
			? {
					...draftOf(),
					choice: "media",
					opacity: initial.opacity,
					file: initial.file,
				}
			: draftOf(saved[target]),
	);

	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const upload = useUpload(draft.file);
	const file = useRef<HTMLInputElement>(null);
	const sliderId = useId();
	const recipeId = useId();
	const bothId = useId();
	const tileId = useId();
	const patch = (changes: Partial<Draft>) => {
		setDraft((old) => ({ ...old, ...changes }));
		setFailed(false);
	};
	const { choice } = draft;
	const preset = resolveBackdrop({}, target, theme);
	const opacity =
		choice === "theme" ? (draft.themeOpacity ?? preset.opacity) : draft.opacity;
	const selected = upload && "blob" in upload ? upload : undefined;
	const media: Media | undefined = draft.file
		? selected && { kind: "media", id: "draft", type: selected.type }
		: draft.media;
	const effect = choice === "custom" ? parseRecipe(draft.json) : null;
	const source: BackdropSource | null =
		choice === "theme"
			? draft.themeOpacity === undefined
				? null
				: { kind: "theme" }
			: choice === "media"
				? media
					? {
							...media,
							fit: media.type === "image" && draft.tile ? "tile" : "cover",
						}
					: null
				: choice === "off"
					? { kind: "none" }
					: choice === "custom"
						? effect && { kind: "effect", effect }
						: { kind: "effect", effect: { type: choice } };
	const backdrop = source && { source, opacity };
	const valid = choice === "theme" || Boolean(backdrop);
	const formatter = new Intl.NumberFormat(locale, { style: "percent" });
	const format = (level: number) => formatter.format(level / 100);
	const percent = format(opacity);
	const apply = async () => {
		if (saving || !valid) return;
		setSaving(true);
		try {
			if (visibility && changes)
				await saveBackdrop(visibility.target, { changes });
			else
				await saveBackdrop(
					target !== "sidebar" && both ? "both" : target,
					backdrop,
					choice === "media" ? selected?.blob : undefined,
				);
			onClose(true);
		} catch {
			setFailed(true);
			setSaving(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !saving) onClose(false);
			}}
		>
			<DialogContent
				className={cn("max-h-[calc(100dvh-2rem)] max-w-2xl")}
				closeDisabled={saving}
				data-backdrop-dialog=""
				onCloseAutoFocus={(event) => {
					if (opener instanceof HTMLElement && opener.isConnected) {
						event.preventDefault();
						opener.focus({ preventScroll: true });
					}
				}}
				onKeyDown={(event) => {
					// When editing from a carousel, its document-level left/right
					// navigation must not replace the image under the open dialog.
					if (event.key === "ArrowLeft" || event.key === "ArrowRight")
						event.stopPropagation();
				}}
			>
				<DialogHeader>
					<DialogTitle>{t("ui.backdrops.title")}</DialogTitle>
					<DialogDescription>{t("ui.backdrops.description")}</DialogDescription>
				</DialogHeader>
				<div className={cn("-mx-1 min-h-0 overflow-y-auto p-1")}>
					<fieldset
						disabled={saving}
						className={cn("flex min-w-0 flex-col gap-3")}
					>
						{changes ? (
							<div className={cn("flex flex-col gap-3")}>
								{changes.map(({ target: key, from, to, value }) => {
									return (
										<div key={key} className={cn("flex flex-col gap-2")}>
											<div
												className={cn(
													"flex items-center justify-between gap-2 text-body-sm",
												)}
											>
												<span>
													{t(targets[key])} ·{" "}
													{value
														? t("ui.backdrops.visibility")
														: t("ui.backdrops.theme")}
												</span>
												<span className={cn("tabular-nums")} dir="ltr">
													{format(
														from.source.kind === "none" ? 0 : from.opacity,
													)}{" "}
													→ {format(to.source.kind === "none" ? 0 : to.opacity)}
												</span>
											</div>
											<Sample
												mode={resolved.palette.mode}
												target={key}
												backdrop={value}
											/>
										</div>
									);
								})}
							</div>
						) : (
							<>
								<div className={cn("grid grid-cols-2 gap-3")}>
									<Choice
										label={t("ui.backdrops.target")}
										value={target}
										options={Object.fromEntries(
											Object.entries(targets).map(([key, label]) => [
												key,
												t(label),
											]),
										)}
										onChange={(value) => {
											const next = value as BackdropTarget;
											setTarget(next);
											if (!initial) {
												setDraft(draftOf(saved[next]));
												setBoth(false);
											}
											setFailed(false);
										}}
									/>
									<Choice
										label={t("ui.backdrops.source")}
										value={choice}
										options={Object.fromEntries(
											Object.entries(backgrounds).map(([key, label]) => [
												key,
												t(label),
											]),
										)}
										onChange={(value) =>
											patch({ choice: value as Draft["choice"] })
										}
									/>
								</div>
								{target !== "sidebar" && (
									<div className={cn("flex items-center gap-2")}>
										<Checkbox
											id={bothId}
											hitArea="comfortable"
											className={cn("-my-1.5 pointer-coarse:-my-3")}
											checked={both}
											onCheckedChange={(value) => setBoth(value === true)}
										/>
										<Label htmlFor={bothId}>{t("ui.backdrops.both")}</Label>
									</div>
								)}
								{choice === "media" && (
									<>
										<div className={cn("flex flex-wrap items-center gap-2")}>
											<input
												type="file"
												hidden
												ref={file}
												accept={BACKDROP_MIME.join(",")}
												onChange={(event) => {
													const input = event.currentTarget;
													if (input.files?.[0]) patch({ file: input.files[0] });
													input.value = "";
												}}
											/>
											<Button
												type="button"
												variant="secondary"
												onClick={() => file.current?.click()}
											>
												<FileImage aria-hidden="true" />
												{t("ui.backdrops.choose")}
											</Button>
											<span
												className={cn(
													"min-w-48 flex-1 text-meta text-ink-muted",
												)}
											>
												{t("ui.backdrops.formats")}
											</span>
										</div>
										{upload && "failed" in upload && (
											<p role="alert" className={cn("text-meta text-danger")}>
												{t("ui.backdrops.invalid_file")}
											</p>
										)}
										{media?.type === "image" && (
											<div className={cn("flex items-center gap-2")}>
												<Checkbox
													id={tileId}
													hitArea="comfortable"
													className={cn("-my-1.5 pointer-coarse:-my-3")}
													checked={draft.tile}
													onCheckedChange={(value) =>
														patch({ tile: value === true })
													}
												/>
												<Label htmlFor={tileId}>{t("ui.backdrops.tile")}</Label>
											</div>
										)}
									</>
								)}
								{choice === "custom" && (
									<div className={cn("flex flex-col gap-1")}>
										<Label htmlFor={recipeId}>{t("ui.backdrops.schema")}</Label>
										<Textarea
											id={recipeId}
											dir="ltr"
											spellCheck={false}
											maxLength={2048}
											rows={5}
											value={draft.json}
											className={cn(
												"font-mono text-mono-sm",
												USER_CONTENT_CLASS,
											)}
											onChange={(event) => patch({ json: event.target.value })}
											aria-invalid={!effect}
											aria-describedby={`${recipeId}-hint`}
										/>
										<p
											id={`${recipeId}-hint`}
											className={cn("text-meta text-ink-muted")}
										>
											{t("ui.backdrops.schema_hint")}
										</p>
										{!effect && (
											<p role="alert" className={cn("text-meta text-danger")}>
												{t("ui.backdrops.invalid_schema")}
											</p>
										)}
									</div>
								)}
								{choice !== "off" &&
									(choice !== "theme" ||
										preset.source.kind !== "none" ||
										draft.themeOpacity !== undefined) && (
										<div className={cn("flex flex-col gap-1")}>
											<div className={cn("flex items-center gap-3")}>
												<Label htmlFor={sliderId}>
													{t("ui.backdrops.visibility")}
												</Label>
												<input
													type="range"
													id={sliderId}
													min={0}
													max={100}
													value={opacity}
													className={cn(
														"h-6 min-w-0 flex-1 cursor-pointer accent-accent",
													)}
													aria-valuetext={percent}
													onChange={(event) =>
														patch(
															choice === "theme"
																? {
																		themeOpacity:
																			event.currentTarget.valueAsNumber,
																	}
																: {
																		opacity: event.currentTarget.valueAsNumber,
																	},
														)
													}
												/>
												<span
													className={cn(
														"w-14 text-end text-ink-muted text-meta tabular-nums",
													)}
												>
													{percent}
												</span>
												<Button
													type="button"
													variant="ghost"
													size="sm"
													onClick={() =>
														patch({ choice: "theme", themeOpacity: undefined })
													}
												>
													{t("ui.settings.appearance.contrast.reset")}
												</Button>
											</div>
											<p className={cn("text-meta text-ink-muted")}>
												{t("ui.backdrops.readability")}
											</p>
										</div>
									)}
								<fieldset className={cn("min-w-0")}>
									<legend
										className={cn("mb-1 font-medium text-body-sm text-ink")}
									>
										{t("ui.backdrops.preview")}
									</legend>
									<div className={cn("grid grid-cols-2 gap-3")}>
										{(["light", "dark"] as const).map((mode) => (
											<Sample
												key={mode}
												mode={mode}
												target={target}
												backdrop={
													valid
														? backdrop
														: { source: { kind: "none" }, opacity: 0 }
												}
												url={choice === "media" ? selected?.url : undefined}
											/>
										))}
									</div>
								</fieldset>
							</>
						)}
					</fieldset>
				</div>
				{failed && (
					<p role="alert" className={cn("text-body-sm text-danger")}>
						{t("ui.backdrops.save_failed")}
					</p>
				)}
				<DialogFooter>
					<Button
						type="button"
						variant="ghost"
						disabled={saving}
						onClick={() => onClose(false)}
					>
						{t("ui.common.actions.cancel")}
					</Button>
					<Button
						type="button"
						disabled={!valid || saving}
						onClick={() => void apply()}
					>
						{t("ui.backdrops.apply")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
