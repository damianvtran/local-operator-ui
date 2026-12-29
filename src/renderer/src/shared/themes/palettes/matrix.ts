import type { ThemeDefinition } from "../palette-contract";

/**
 * Matrix keeps its phosphor accent, action states and secondary hues.
 * The rain supplies the colour on the large surfaces, so use Obsidian's
 * graphite ramp for the neutral roles and cool the canvas just enough
 * to distinguish the pair. Keep these as literals: the CSS,
 * contrast and glass generators consume this same static palette.
 */
export const matrix: ThemeDefinition = {
	id: "matrix",
	name: "Matrix",
	descriptionKey: "ui.settings.appearance.theme.matrix",
	palette: {
		mode: "dark",
		canvas: "#161B1A",
		surface: "#232326",
		elevated: "#2E2D31",
		// Carry the canvas's graphite cast into recessed wells. This keeps
		// them distinct over glass at every intensity with the shared ramp.
		sunken: "#131615",
		messageSurface: "#252428",
		mediaSurface: "#111118",
		rowHover: "#2A2A2E",
		rowSelected: "#2D2D36",
		ink: "#FAFAFA",
		inkMuted: "#C5C5CE",
		inkDim: "#A7A7AF",
		inkDisabled: "#52525B",
		hairline: "#3B3B3D",
		hairlineStrong: "#404042",
		borderControl: "#7F7F88",
		accent: "#22E06A",
		accentHover: "#4DFA82",
		accentActive: "#00BE4B",
		chartBarHover: "#87E3A8",
		tokenCommand: "#3FD0C9",
		accentWash: "#03220D",
		onAccent: "#000701",
		accentAlt: "#a08fe0",
		accentAltWash: "#1D1732",
		success: "#3ECF74",
		successWash: "#05200E",
		successBorder: "#428656",
		warning: "#D8C24A",
		warningWash: "#1B1F07",
		warningBorder: "#817A3F",
		danger: "#FF6B5E",
		dangerWash: "#201208",
		dangerBorder: "#AB665B",
		info: "#3FD0C9",
		infoWash: "#07201A",
		infoBorder: "#40837B",
		overlayShadow: "0 12px 32px -12px rgb(3 3 7 / 0.8)",
		scrim: "rgb(3 3 7 / 0.65)",
	},
};
