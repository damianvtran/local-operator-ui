import type React from "react";

type OnboardingProviderProps = {
	children: React.ReactNode;
};

/**
 * Onboarding context boundary. The legacy Shepherd walkthrough tour was removed
 * in favour of Aida as the primary interactive guide; this component remains a
 * lightweight shell boundary so callers do not need to change their mount tree.
 */
export const OnboardingProvider: React.FC<OnboardingProviderProps> = ({
	children,
}) => <>{children}</>;
