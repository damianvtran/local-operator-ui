import { useSuppressBrowserView } from "@shared/browser-view-policy";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@shared/components/ui";
import { requestPhoneAccessFocus } from "@shared/hooks/phone-access-navigation";
import { t } from "@shared/i18n";
import { ExternalLink } from "lucide-react";
import { type RefObject, useRef } from "react";
import { openSettings } from "../settings/settings-dialog-store";

// Storefront-neutral listing for com.localoperator.mobile (Radient Inc.).
const IOS_APP_STORE = "https://apps.apple.com/app/local-operator/id6829940110";

export function PhoneAppStoreLink() {
	return (
		<Button asChild variant="secondary" size="sm" className="self-start">
			<a href={IOS_APP_STORE} target="_blank" rel="noreferrer">
				{t("ui.providers.phone.app_store")}
				<ExternalLink aria-hidden="true" />
			</a>
		</Button>
	);
}

type PhoneAccessGuideProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocus: RefObject<HTMLButtonElement>;
};

export function PhoneAccessGuide({
	open,
	onOpenChange,
	returnFocus,
}: PhoneAccessGuideProps) {
	const title = useRef<HTMLHeadingElement>(null);
	const continuing = useRef(false);
	useSuppressBrowserView(open, "dialog", "phone-access-guide");
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				data-phone-guide=""
				className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md gap-4 overflow-y-auto"
				onOpenAutoFocus={(event) => {
					// Start at the guidance, rather than skipping to the first action.
					event.preventDefault();
					title.current?.focus();
				}}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					if (!continuing.current) {
						returnFocus.current?.focus();
						return;
					}
					continuing.current = false;
					// Both clients use the same tunnel. Let the guide release its focus
					// trap before Settings takes focus; only Settings can run setup.
					requestPhoneAccessFocus();
					openSettings({ panel: "account" });
				}}
			>
				<DialogHeader>
					<DialogTitle
						ref={title}
						tabIndex={-1}
						className="text-title focus-visible:outline-none"
					>
						{t("ui.providers.phone.action.set_up")}
					</DialogTitle>
					<DialogDescription>
						{t("ui.providers.phone.guide.description")}
					</DialogDescription>
				</DialogHeader>
				<div className="flex flex-col gap-2">
					<h3 className="font-medium text-body text-ink">
						{t("ui.providers.phone.guide.ios_title")}
					</h3>
					<p className="text-body-sm text-ink-muted">
						{t("ui.providers.phone.guide.ios_steps")}
					</p>
					<PhoneAppStoreLink />
				</div>
				<div className="flex flex-col gap-1 border-hairline border-t pt-3">
					<p className="text-body-sm text-ink-muted">
						{t("ui.providers.phone.guide.android_soon")}
					</p>
					<details>
						<summary className="min-h-7 cursor-pointer rounded-sm py-1 font-medium text-body-sm text-ink">
							{t("ui.providers.phone.guide.browser_title")}
						</summary>
						<p className="pt-1 text-body-sm text-ink-muted">
							{t("ui.providers.phone.guide.browser_steps")}
						</p>
					</details>
				</div>
				<DialogFooter>
					<Button
						variant="primary"
						onClick={() => {
							continuing.current = true;
							onOpenChange(false);
						}}
					>
						{t("ui.providers.phone.guide.continue")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
