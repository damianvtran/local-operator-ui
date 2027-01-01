import { formatBoundaryError } from "@shared/components/common/error-boundary-log";
import {
	Component,
	type ErrorInfo,
	type ReactNode,
	Suspense,
	memo,
} from "react";
import { InlineCartesianChart } from "./inline-cartesian-chart";
import { InlineDonutChart } from "./inline-donut-chart";
import { InlineHeatmapChart } from "./inline-heatmap-chart";
import { InlineImageGrid } from "./inline-image-grid";
import { useInlineProviderLoginHost } from "./inline-provider-login-host-context";
import { InlineProviderLoginPlaceholder } from "./inline-provider-login-placeholder";
import { InlineProviderLoginSettingsFallback } from "./inline-provider-login-settings-fallback";
import { InlineScatterChart } from "./inline-scatter-chart";
import { InlineSeriesChart } from "./inline-series-chart";
import { InlineTable } from "./inline-table";
import { InlineTimeline } from "./inline-timeline";
import { InlineActionsCard } from "./inline-ui-actions-card";
import { InlineComputerSetupCard } from "./inline-ui-computer-setup-card";
import { useInlineUiContext } from "./inline-ui-context";
import type { InlineProviderLogin, InlineUi } from "./inline-ui-parts";
import { InlinePreferencesCard } from "./inline-ui-preferences-card";

type ProviderLoginErrorBoundaryProps = {
	resetKey: string;
	fallback: ReactNode;
	children: ReactNode;
};

type ProviderLoginErrorBoundaryState = {
	hasError: boolean;
};

/**
 * Native React error boundary for the lazy provider-login host.
 *
 * WHY NOT `@shared/components/common/error-boundary` (`react-error-boundary`).
 * `react-error-boundary@5` resolves to its CJS entry when esbuild bundles
 * `CanonicalTranscript` into a Node ESM test module, throwing
 * `Dynamic require of "react" is not supported`. A local class boundary keeps
 * the transcript graph pure ESM while preserving bounded `formatBoundaryError`
 * logging, fail-closed Settings degradation, and reset on target change.
 */
class ProviderLoginErrorBoundary extends Component<
	ProviderLoginErrorBoundaryProps,
	ProviderLoginErrorBoundaryState
> {
	state: ProviderLoginErrorBoundaryState = { hasError: false };

	static getDerivedStateFromError(): ProviderLoginErrorBoundaryState {
		return { hasError: true };
	}

	componentDidCatch(error: Error, info: ErrorInfo): void {
		// One preformatted string: the shipped log only keeps Chromium's
		// flattened console text (see `formatBoundaryError`).
		console.error(formatBoundaryError(error, info));
	}

	componentDidUpdate(prevProps: ProviderLoginErrorBoundaryProps): void {
		if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
			this.setState({ hasError: false });
		}
	}

	render(): ReactNode {
		return this.state.hasError ? this.props.fallback : this.props.children;
	}
}

function ProviderLoginGate({ value }: { value: InlineProviderLogin }) {
	const { providerLoginEnabled = false } = useInlineUiContext();
	const Host = useInlineProviderLoginHost();
	// Only this card subscribes to the ambient flag. Absent/false preserves Core's
	// deterministic prose fallback and exposes no provider resolver or action.
	if (!providerLoginEnabled) return null;
	// The adapter is injected by the app shell (see its context for why the
	// transcript must not import it). Without one there is no trusted resolver,
	// so the only honest card is the localized, non-auth Settings destination.
	const settings = (
		<InlineProviderLoginSettingsFallback kind={value.target.kind} />
	);
	if (!Host) return settings;
	// The host arrives as a lazy chunk. Its Suspense is local so loading never
	// replaces the transcript with a route-level fallback, and a failed load (an
	// update replaced the chunk under a running window) or a render fault degrades
	// to the same Settings destination instead of taking the pane down.
	return (
		<ProviderLoginErrorBoundary
			resetKey={`${value.target.kind}:${value.target.id}`}
			fallback={settings}
		>
			<Suspense
				fallback={<InlineProviderLoginPlaceholder kind={value.target.kind} />}
			>
				<Host value={value} />
			</Suspense>
		</ProviderLoginErrorBoundary>
	);
}

export const InlineUiHost = memo(function InlineUiHost({
	value,
	slot,
	localImages,
}: { value: InlineUi; slot?: string; localImages?: boolean | null }) {
	switch (value.type) {
		case "bar":
		case "line":
		case "histogram":
			return (
				<InlineCartesianChart
					value={{
						type: value.type,
						title: value.title,
						unit: value.unit,
						labels: value.data.map(([label]) => label),
						// One series: the chart's title names it, so the legend
						// and tooltip omit the series label.
						series: [
							{
								label: value.title,
								values: value.data.map(([, amount]) => amount),
							},
						],
						...(value.highlight === undefined
							? {}
							: { highlight: value.highlight }),
					}}
				/>
			);
		case "pie":
			return <InlineDonutChart value={value} />;
		case "scatter":
			return <InlineScatterChart value={value} />;
		case "series":
			return <InlineSeriesChart value={value} />;
		case "heatmap":
			return <InlineHeatmapChart value={value} />;
		case "spreadsheet":
		case "table":
			return <InlineTable value={value} />;
		case "actions":
			return <InlineActionsCard slot={slot} value={value} />;
		case "preferences":
			return <InlinePreferencesCard slot={slot} value={value} />;
		case "computer_setup":
			return <InlineComputerSetupCard slot={slot} value={value} />;
		case "provider-login":
			return <ProviderLoginGate value={value} />;
		case "image_grid":
			return <InlineImageGrid value={value} localImages={localImages} />;
		case "timeline":
			return <InlineTimeline value={value} />;
		default: {
			const exhaustive: never = value;
			return exhaustive;
		}
	}
});
