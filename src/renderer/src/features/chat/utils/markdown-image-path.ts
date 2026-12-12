import type { Element } from "hast";

// react-markdown passes the same read-only element to the URL transform and
// the image component. Key by its identity, not by URL or alt text: an unrelated
// parse cannot inherit a local target, and evicted trees retain no extra state.
const localImagePaths = new WeakMap<Readonly<Element>, string>();

export function rememberLocalImagePath(node: Readonly<Element>, path: string) {
	localImagePaths.set(node, path);
}

export function localImagePathFor(node: Readonly<Element> | undefined) {
	return node && localImagePaths.get(node);
}
