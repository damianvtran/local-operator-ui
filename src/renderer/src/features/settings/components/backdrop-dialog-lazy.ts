import { lazy } from "react";

// Both entry points share one deferred chunk. The transcript must not import
// this module directly; the desktop shell injects it via BackdropEditorContext.
export const LazyBackdropDialog = lazy(async () => ({
	default: (await import("./backdrop-dialog")).BackdropDialog,
}));
