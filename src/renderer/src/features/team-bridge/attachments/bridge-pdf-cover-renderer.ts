// A PDF can be small on the wire yet expensive to parse. This ceiling is on
// local worker time, not the authorized IPC read, and termination frees the
// sole render slot even if the PDF parser is stuck.
const WORKER_BUDGET_MS = 10_000;

export async function renderBridgePdfCover(
	bytes: Uint8Array,
	lifetime: AbortSignal,
): Promise<ImageBitmap | null> {
	lifetime.throwIfAborted();
	// Vite emits a renderer-relative worker asset; do not use PDF.js's URL
	// wrapper or fake worker in the app window. Its import graph is worker-only.
	const worker = new Worker(
		new URL("./bridge-pdf-cover.worker.ts", import.meta.url),
		{
			type: "module",
		},
	);
	const signal = AbortSignal.any([
		lifetime,
		AbortSignal.timeout(WORKER_BUDGET_MS),
	]);
	const abort = new AbortController();
	try {
		return await new Promise((resolve) => {
			const options = { signal: abort.signal };
			signal.addEventListener("abort", () => resolve(null), options);
			worker.addEventListener(
				"message",
				(event: MessageEvent<unknown>) => {
					// PDF.js's internal parser also announces readiness; it isn't a cover.
					if (event.data === null || event.data instanceof ImageBitmap)
						resolve(event.data);
				},
				options,
			);
			worker.addEventListener("messageerror", () => resolve(null), options);
			worker.addEventListener(
				"error",
				(event) => {
					event.preventDefault();
					resolve(null);
				},
				options,
			);
			// Transfer a private buffer, never neuter bytes a relay fixture or
			// another consumer may still own. Save always reads its own file.
			const data = Uint8Array.from(bytes).buffer;
			worker.postMessage(data, [data]);
		});
	} finally {
		abort.abort();
		worker.terminate();
	}
}
