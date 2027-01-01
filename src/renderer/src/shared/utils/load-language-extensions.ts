import { type LanguageName, langs } from "@uiw/codemirror-extensions-langs";
import type { Extension } from "@uiw/react-codemirror";
import { languageOverrideMap } from "./language-extension-metadata";

const languageCache = new Map<string, Extension>();

export function loadLanguageExtensions(fileName: string): Extension | null {
	const ext = fileName.toLowerCase().split("/").pop()?.split(".").pop();

	if (!ext) return null;

	const parsedExt: LanguageName = languageOverrideMap[ext] ?? ext;

	if (languageCache.get(parsedExt))
		return languageCache.get(parsedExt) as Extension;

	const loadedLanguage = langs[parsedExt]?.();

	if (!loadedLanguage) {
		console.warn(`No language extension found for: ${parsedExt}`);
		return null;
	}

	languageCache.set(parsedExt, loadedLanguage);

	return loadedLanguage;
}
