import { proposalReviewPath } from "@shared/api/local-operator/profile-proposals";

type TeamReview = { kind: "team"; name: string; proposal: string };
type ReviewHandler = (review: TeamReview) => void;

// One route outlet per desktop renderer. Only the mounted Agents editor can
// guard its draft and issue a fresh reveal for an already-open proposal.
let reviewInPage: ReviewHandler | null = null;

export function registerTeamProposalReview(handler: ReviewHandler) {
	reviewInPage = handler;
	return () => {
		if (reviewInPage === handler) reviewInPage = null;
	};
}

export function openTeamProposalReview(
	name: string,
	proposal: string,
	navigate: (path: string) => void,
) {
	if (reviewInPage) reviewInPage({ kind: "team", name, proposal });
	else navigate(proposalReviewPath("team", name, proposal));
}
