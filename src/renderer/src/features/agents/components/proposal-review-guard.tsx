import {
	type ReactNode,
	createContext,
	useContext,
	useLayoutEffect,
	useState,
} from "react";

// The summary and the review cards are in different panes. A record can
// contain several open cards (also on a proposed-new record), each with its
// own draft or a newer refusal than the last list poll. Only the cards own
// the text; tell the summary just what it must not accept.
type Barrier = "editing" | "unavailable";
const Barriers = createContext<ReadonlyMap<string, Barrier>>(new Map());
const Report = createContext<React.Dispatch<
	React.SetStateAction<Map<string, Barrier>>
> | null>(null);

export function ProposalReviewGuard({ children }: { children: ReactNode }) {
	const [barriers, setBarriers] = useState(new Map<string, Barrier>());
	return (
		<Report.Provider value={setBarriers}>
			<Barriers.Provider value={barriers}>{children}</Barriers.Provider>
		</Report.Provider>
	);
}

export function useProposalBarriers() {
	return useContext(Barriers);
}

export function useProposalBarrier(id: string, barrier: Barrier | null) {
	const report = useContext(Report);
	useLayoutEffect(() => {
		if (!report || !barrier) return;
		report((current) => new Map(current).set(id, barrier));
		return () =>
			report((current) => {
				const next = new Map(current);
				next.delete(id);
				return next;
			});
	}, [report, id, barrier]);
}
