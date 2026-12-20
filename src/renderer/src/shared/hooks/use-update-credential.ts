/**
 * Hook for updating credentials
 */

import { voiceKeys } from "@features/voice/use-voice-status";
import {
	type CredentialListResult,
	type CredentialUpdate,
	createLocalOperatorClient,
} from "@shared/api/local-operator";
import { apiConfig } from "@shared/config";
import { t } from "@shared/i18n";
import { showErrorToast, showSuccessToast } from "@shared/utils/toast-manager";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { credentialsQueryKey } from "./use-credentials";

/**
 * Hook for updating a credential
 *
 * `successToasts` is the caller's switch for the shared SUCCESS toast - and
 * only for it. The onboarding search step turns it off because the row's own
 * `Saved` badge is the receipt and one env-var-named toast per field is noise
 * there (review round 1, U4). FAILURES ARE NOT SWITCHABLE: the shared error
 * toast is deduped by the manager and is the only report that survives the
 * step unmounting, which is exactly the hole leaving Finish with a failed
 * save in flight used to fall through (UX round 2, U5 - the row's inline
 * register unmounts with the step, and with every toast silenced the failure
 * ended up reported nowhere). It defaults to ON, the behaviour every future
 * caller inherits.
 *
 * @returns Mutation for updating a credential
 */
export const useUpdateCredential = (options?: { successToasts?: boolean }) => {
	const successToasts = options?.successToasts ?? true;
	const queryClient = useQueryClient();
	const client = createLocalOperatorClient(apiConfig.baseUrl);

	return useMutation({
		// Retire submitted values immediately once the row releases this mutation.
		gcTime: 0,
		// One explicit submission, one write. The app's default retry would
		// silently send a refused secret twice before offering the user Retry.
		retry: false,
		mutationFn: async (credentialUpdate: CredentialUpdate) => {
			try {
				const response =
					await client.credentials.updateCredential(credentialUpdate);

				if (response.status >= 200 && response.status < 300) return;
			} catch {
				// A transport exception (or refusal body) can echo the submitted
				// secret. Never forward it to logs, toasts or a query observer.
			}
			const errorMessage = t("ui.onboarding.search.row.save_failed");
			showErrorToast(errorMessage);
			throw new Error(errorMessage);
		},
		onSuccess: async (_data, variables) => {
			// Use a single batch update to prevent multiple UI refreshes
			await queryClient.invalidateQueries({
				queryKey: credentialsQueryKey,
				refetchType: "none", // Don't automatically refetch
			});

			// Manually update the cache for the credentials list
			queryClient.setQueryData<CredentialListResult | null>(
				credentialsQueryKey,
				(oldData) => {
					if (!oldData) return oldData;

					// If the key doesn't exist in the list, add it
					if (!oldData.keys.includes(variables.key)) {
						return {
							...oldData,
							keys: [...oldData.keys, variables.key],
						};
					}

					return oldData;
				},
			);

			// A saved ElevenLabs key is what flips `byok.ready`; the speak gate reads
			// it from the voice status entry, which would otherwise keep the old
			// answer for up to its stale time.
			void queryClient.invalidateQueries({ queryKey: voiceKeys.status });

			// Then do a single refetch to update any stale data
			await queryClient.refetchQueries({
				queryKey: credentialsQueryKey,
				type: "all", // Refetch all related queries at once
			});

			if (successToasts)
				showSuccessToast(
					t("ui.notices.credentials.updated", { key: variables.key }),
				);
		},
	});
};
