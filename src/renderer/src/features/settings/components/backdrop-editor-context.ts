import { type ComponentProps, type ComponentType, createContext } from "react";
import type { BackdropDialog } from "./backdrop-dialog";

/**
 * Even a dynamic import in a transcript row brings the palette editor and
 * its MUI/Emotion graph into single-file transcript bundles. The desktop
 * shell supplies the lazy editor instead. Standalone viewers without that
 * provider cannot change this device's preferences.
 */
export const BackdropEditorContext = createContext<ComponentType<
	ComponentProps<typeof BackdropDialog>
> | null>(null);
