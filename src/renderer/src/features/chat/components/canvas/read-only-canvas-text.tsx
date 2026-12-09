import { search, searchKeymap } from "@codemirror/search";
import { EditorView, keymap } from "@codemirror/view";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { cn } from "@shared/lib/utils";
import { getCodeMirrorTheme } from "@shared/themes/code-mirror-theme";
import { getSearchTheme } from "@shared/themes/search-theme";
import { useAppearanceIsDark } from "@shared/themes/use-resolved-appearance";
import { loadLanguageExtensions } from "@shared/utils/load-language-extensions";
import CodeMirror from "@uiw/react-codemirror";
import { useMemo } from "react";

/** Nothing that implies an insertion point in a view that takes none. */
const NO_INSERTION_CUES = {
	highlightActiveLine: false,
	highlightActiveLineGutter: false,
} as const;
const READING_TAB_STOP = EditorView.contentAttributes.of({ tabindex: "0" });

/** Just the painter: relay-backed text must never adopt a persisted buffer. */
export function ReadOnlyCanvasText({
	text,
	fileName,
	privateContent = false,
	tabStop = false,
	edgeCues = false,
	searchable = false,
}: {
	text: string;
	fileName?: string;
	privateContent?: boolean;
	/** A docked reader can focus the source to scroll or select it without a caret. */
	tabStop?: boolean;
	/** Paint scroll-driven top/bottom pane edge cues on the scrolling wrapper. */
	edgeCues?: boolean;
	/** Enable CodeMirror's Cmd/Ctrl+F find bar inside read-only code views. */
	searchable?: boolean;
}) {
	const isDark = useAppearanceIsDark();
	const extensions = useMemo(() => {
		const language = fileName ? loadLanguageExtensions(fileName) : null;
		return [
			getCodeMirrorTheme(isDark),
			...(searchable
				? [
						search({ top: true }),
						keymap.of(searchKeymap),
						getSearchTheme(isDark),
					]
				: []),
			...(language ? [language] : []),
			...(tabStop ? [READING_TAB_STOP] : []),
		];
	}, [fileName, isDark, tabStop, searchable]);
	return (
		<div
			data-lo-pane-edge-cues={edgeCues ? "" : undefined}
			className={cn(
				"relative min-h-0 grow overflow-auto text-mono",
				privateContent && USER_CONTENT_CLASS,
			)}
		>
			<CodeMirror
				value={text}
				height="100%"
				className="h-full"
				theme="none"
				editable={false}
				readOnly
				basicSetup={NO_INSERTION_CUES}
				extensions={extensions}
			/>
		</div>
	);
}
