import {
	languageNames,
	languageOverrideMap,
} from "@shared/utils/language-extension-metadata";

export const canvasSupportedExtensions = new Set([
	...languageNames,
	...Object.keys(languageOverrideMap),
]);
