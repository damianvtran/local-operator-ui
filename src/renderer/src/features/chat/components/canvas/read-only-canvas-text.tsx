import { EditorView } from "@codemirror/view";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { cn } from "@shared/lib/utils";
import { getCodeMirrorTheme } from "@shared/themes/code-mirror-theme";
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
}: {
	text: string;
	fileName?: string;
	privateContent?: boolean;
	/** A docked reader can focus the source to scroll or select it without a caret. */
	tabStop?: boolean;
}) {
	const isDark = useAppearanceIsDark();
	const extensions = useMemo(() => {
		const language = fileName ? loadLanguageExtensions(fileName) : null;
		return [
			getCodeMirrorTheme(isDark),
			...(language ? [language] : []),
			...(tabStop ? [READING_TAB_STOP] : []),
		];
	}, [fileName, isDark, tabStop]);
	return (
		<div
			className={cn(
				"relative min-h-0 grow overflow-auto text-mono",
				privateContent && USER_CONTENT_CLASS,
			)}
		>
			<CodeMirror
				value={text}
				height="100%"
				theme="none"
				editable={false}
				readOnly
				basicSetup={NO_INSERTION_CUES}
				extensions={extensions}
			/>
		</div>
	);
}
