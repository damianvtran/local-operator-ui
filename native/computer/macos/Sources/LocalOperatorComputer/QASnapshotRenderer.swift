import AppKit
import Carbon
import Foundation
import ComputerCore

/// Deterministic offscreen PNG snapshot renderer (`--render-qa-snapshots <dir>`)
/// for Wave 1 visual QA without creating visible windows or stealing focus.
///
/// Renders actual AppKit views (`PillRowView`, `ResponseCardContentView`,
/// `SystemSettingsAccessoryContentView`, `PermissionGuideArrowView`) at 2× Retina scale
/// over controlled dark, light, and busy backdrops so contrast, pixel geometry,
/// brand motif masking, and layout alignment can be inspected directly.
@MainActor
public final class QASnapshotRenderer {
    public struct RenderedArtifact: Codable, Sendable {
        public let filename: String
        public let logicalWidth: Int
        public let logicalHeight: Int
        public let pixelWidth: Int
        public let pixelHeight: Int
        public let scale: Int
        public let description: String
    }

    public static func renderAll(to outputDir: URL) throws -> [RenderedArtifact] {
        guard ComputerAppIcon.image?.isValid == true else {
            throw NSError(domain: "QASnapshotRenderer", code: 4, userInfo: [NSLocalizedDescriptionKey: "Missing icon.icns"])
        }
        try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)
        var artifacts: [RenderedArtifact] = []

        // 1. Pill — Idle (Dark & Light backdrops)
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-idle-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .off,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            description: "Liquid Glass Pill (352×40, radius 20) in Idle state over dark backdrop"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-idle-light.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .off,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            description: "Liquid Glass Pill (352×40, radius 20) in Idle state over light backdrop"
        ))

        // 2. Pill — Listening (Dark & Light backdrops, full-width baseline waveform)
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-listening-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            waveformPreview: (level: 0.0, phase: 0.0, reducedMotion: false),
            description: "Liquid Glass Pill in Listening state (full-width baseline waveform in hintInk, mic.fill, 36% figure)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-listening-light.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            waveformPreview: (level: 0.0, phase: 0.0, reducedMotion: false),
            description: "Liquid Glass Pill in Listening state over light backdrop (full-width baseline waveform in hintInk)"
        ))

        // 2b. Pill — Speech-reactive full-width waveform QA suite (active, peak, busy, RTL, Reduce Motion, draft, thinking+Stop)
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-active-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            waveformPreview: (level: 0.58, phase: 0.35, reducedMotion: false),
            description: "Pill full-width speech waveform (active level=0.58, liveInk, mic.fill, dark)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-active-light.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            waveformPreview: (level: 0.58, phase: 0.35, reducedMotion: false),
            description: "Pill full-width speech waveform (active level=0.58, liveInk, mic.fill, light)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-peak-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            waveformPreview: (level: 1.0, phase: 0.20, reducedMotion: false),
            description: "Pill full-width speech waveform (peak level=1.0, max 22pt center capsule, dark)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-peak-light.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            waveformPreview: (level: 1.0, phase: 0.20, reducedMotion: false),
            description: "Pill full-width speech waveform (peak level=1.0, max 22pt center capsule, light)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-busy-dark.png",
            appearance: .darkAqua,
            backdrop: .busy,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            waveformPreview: (level: 0.65, phase: 0.35, reducedMotion: false),
            description: "Pill full-width speech waveform contrast validation over busy striped backdrop"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-rtl-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            rtl: true,
            waveformPreview: (level: 0.62, phase: 0.35, reducedMotion: false),
            description: "Pill full-width speech waveform mirrored cleanly under RTL layout direction"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-reduced-motion-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            waveformPreview: (level: 0.62, phase: 0.35, reducedMotion: true),
            description: "Pill full-width speech waveform under Reduce Motion (static symmetric envelope, no ripple)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-draft-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: "Open Numbers",
            description: "Pill while listening with typed draft (waveform hidden, typed text takes priority)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-thinking-stop-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .thinking(step: "Step 1 · Opening Numbers"),
            partialSpeech: nil,
            draft: nil,
            description: "Pill while listening + thinking (Stop visible, 192pt lane shows 'Steer this task…', waveform hidden)"
        ))

        // 2c. Pill — Non-blocking processing waveform motif QA suite (dark/light, traveling sweep frames,
        //     Reduce Motion static arch, parallel follow-up live speech blending, RTL).
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-processing-dark-f1.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            liveCue: .verifying,
            waveformPreview: (level: 0.0, phase: 0.35, reducedMotion: false),
            processingPreview: true,
            description: "Pill processing waveform motif (quiet, phase=0.35s, dark — replaces literal 'Checking your voice…' text)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-processing-dark-f2.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            liveCue: .verifying,
            waveformPreview: (level: 0.0, phase: 0.72, reducedMotion: false),
            processingPreview: true,
            description: "Pill processing waveform motif (quiet, phase=0.72s, dark — second frame proving traveling crest)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-processing-light-f1.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            liveCue: .verifying,
            waveformPreview: (level: 0.0, phase: 0.35, reducedMotion: false),
            processingPreview: true,
            description: "Pill processing waveform motif (quiet, phase=0.35s, light — full-opacity sRGB hintInk->liveInk blend)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-processing-reduced-motion-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            liveCue: .verifying,
            waveformPreview: (level: 0.0, phase: 0.35, reducedMotion: true),
            processingPreview: true,
            description: "Pill processing waveform under Reduce Motion (calm static center-weighted arch, dark)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-processing-reduced-motion-light.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            liveCue: .verifying,
            waveformPreview: (level: 0.0, phase: 0.35, reducedMotion: true),
            processingPreview: true,
            description: "Pill processing waveform under Reduce Motion (calm static center-weighted arch, light)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-processing-parallel-speech-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            liveCue: .verifying,
            waveformPreview: (level: 0.65, phase: 0.35, reducedMotion: false),
            processingPreview: true,
            description: "Pill processing waveform blended with parallel follow-up live speech (level=0.65, dark)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-processing-parallel-speech-light.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            liveCue: .verifying,
            waveformPreview: (level: 0.65, phase: 0.35, reducedMotion: false),
            processingPreview: true,
            description: "Pill processing waveform blended with parallel follow-up live speech (level=0.65, light)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-wave-processing-rtl-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .idle,
            partialSpeech: nil,
            draft: nil,
            rtl: true,
            liveCue: .verifying,
            waveformPreview: (level: 0.0, phase: 0.35, reducedMotion: false),
            processingPreview: true,
            description: "Pill processing waveform mirrored right-to-left under RTL layout direction (dark)"
        ))

        // 3. Pill — Speech detected (44% live motif + waveform + partial)
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-speech-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .speechDetected,
            taskState: .idle,
            partialSpeech: "Open Calendar and check tomorrow…",
            draft: nil,
            description: "Liquid Glass Pill in Speech Detected state (waveform, 44% live motif, partial text)"
        ))

        // 4. Pill — Thinking / Acting (Stop button appears at 236,4; input contracts to 192; mic stays truthful)
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-thinking-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .thinking(step: "Step 3 · Opening Calendar"),
            partialSpeech: nil,
            draft: nil,
            description: "Liquid Glass Pill in Thinking state (Stop button at x=236, input=192pt, truthful mic.fill)"
        ))

        // 5. Pill + Direct Response Card (Dark backdrop, Light backdrop, Busy backdrop)
        artifacts.append(try renderPillAndCardSnapshot(
            to: outputDir,
            filename: "response-card-dark-backdrop.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .off,
            taskState: .idle,
            cardText: "Booked 10:00 AM sync with Alex and sent the invite.",
            cardStep: nil,
            speaking: false,
            description: "Pill + 8pt gap + Direct Response Card (#0D0E11@90%, white 14pt) on dark backdrop"
        ))
        artifacts.append(try renderPillAndCardSnapshot(
            to: outputDir,
            filename: "response-card-light-backdrop.png",
            appearance: .aqua,
            backdrop: .light,
            micState: .off,
            taskState: .speaking,
            cardText: "I found three matching invoices in Mail and exported the Q4 summary to Desktop.",
            cardStep: "Step 3 · Exporting PDF",
            speaking: true,
            description: "Pill + 8pt gap + Direct Response Card (speaking + step line) on light backdrop"
        ))
        artifacts.append(try renderPillAndCardSnapshot(
            to: outputDir,
            filename: "response-card-busy-backdrop.png",
            appearance: .darkAqua,
            backdrop: .busy,
            micState: .listening,
            taskState: .thinking(step: "Step 2 · Reading Messages"),
            cardText: "Paused. Enter a new instruction to resume.",
            cardStep: nil,
            speaking: false,
            description: "Pill + Direct Response Card contrast validation on high-contrast busy backdrop"
        ))

        // 6. Drag-to-System-Settings Accessory Window (Accessibility pending, Screen Recording pending, Granted)
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-accessibility-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .accessibility,
            state: .pending(statusHint: nil),
            showArrow: true,
            repairPhase: .ready,
            description: "Accessibility setup with repair available (dark)"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-accessibility-light.png",
            appearance: .aqua,
            backdrop: .light,
            step: .accessibility,
            state: .pending(statusHint: nil),
            showArrow: true,
            repairPhase: .ready,
            description: "Accessibility setup with repair available (light)"
        ))
        // Render the actual image used by NSDraggingItem, without starting a drag.
        let preview = DraggableApplicationView(frame: .zero).renderDragPreviewIcon()
        let previewView = NSImageView(image: preview)
        previewView.frame = NSRect(origin: .zero, size: preview.size)
        let previewPNG = try renderOffscreenView(size: preview.size, scale: 2, appearance: NSAppearance(named: .aqua)!) { previewView }
        let previewName = "onboarding-drag-preview.png"
        try previewPNG.write(to: outputDir.appendingPathComponent(previewName), options: .atomic)
        artifacts.append(RenderedArtifact(filename: previewName, logicalWidth: Int(preview.size.width), logicalHeight: Int(preview.size.height),
                                          pixelWidth: Int(preview.size.width) * 2, pixelHeight: Int(preview.size.height) * 2,
                                          scale: 2, description: "44 pt permission drag preview with its native shadow"))

        // Display-only inputs: no coordinator, signed identity, subprocess, TCC or Settings.
        for dark in [false, true] {
            let appearance: NSAppearance.Name = dark ? .darkAqua : .aqua
            let suffix = dark ? "dark" : "light"
            artifacts.append(try renderRepairConfirmation(to: outputDir, appearance: appearance, suffix: suffix))
            let phases: [AccessibilityRepair.Phase] = [.refreshing, .waiting, .busy, .unavailable, .failed]
            for phase in phases {
                artifacts.append(try renderOnboardingSnapshot(
                    to: outputDir,
                    filename: "onboarding-repair-\(phase)-\(suffix).png",
                    appearance: appearance,
                    backdrop: dark ? .dark : .light,
                    step: .accessibility,
                    state: .pending(statusHint: nil),
                    showArrow: true,
                    repairPhase: phase,
                    description: "Native Accessibility repair: \(phase) (\(suffix))"
                ))
            }
        }
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-screen-recording-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .screenRecording,
            state: .restartingForTCC,
            showArrow: false,
            description: "SystemSettingsAccessoryWindow Screen Recording TCC restart notice (dark)"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-still-off-after-restart-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .screenRecording,
            state: .stillOffAfterRestart,
            showArrow: false,
            description: "SystemSettingsAccessoryWindow stillOffAfterRestart recovery state with Open System Settings + Finish setup (dark)"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-accessibility-granted-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .accessibility,
            state: .granted,
            showArrow: false,
            description: "SystemSettingsAccessoryWindow Accessibility granted state (dark) with high-contrast Finish setup CTA"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-microphone-denied-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .microphone,
            state: .denied,
            showArrow: false,
            description: "SystemSettingsAccessoryWindow Microphone denied state (single Settings CTA, no duplicate button)"
        ))
        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-rtl-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .thinking(step: "Step 1"),
            partialSpeech: nil,
            draft: nil,
            rtl: true,
            description: "Liquid Glass Pill in RTL layout direction verifying leading/trailing mirroring"
        ))
        artifacts.append(try renderOnboardingSnapshot(
            to: outputDir,
            filename: "onboarding-accessibility-granted-rtl-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            step: .accessibility,
            state: .granted,
            showArrow: false,
            rtl: true,
            description: "SystemSettingsAccessoryWindow granted state in RTL layout direction"
        ))

        // 9. Voice Lock live mode (Stage B). These states only occur against a live hub session, so
        //    without offscreen renders a reviewer has no way to look at them. Dark and light each.
        let liveAppearances: [(suffix: String, name: NSAppearance.Name, backdrop: BackdropStyle)] = [
            ("dark", .darkAqua, .dark),
            ("light", .aqua, .light),
        ]
        for variant in liveAppearances {
            artifacts.append(try renderPillSnapshot(
                to: outputDir,
                filename: "pill-live-speech-no-partial-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .speechDetected,
                taskState: .idle,
                partialSpeech: nil,
                draft: nil,
                waveformPreview: (level: 0.62, phase: 0.35, reducedMotion: false),
                description: "Voice Lock live: verified speech with no partial text renders full-width liveInk waveform + mic.fill"
            ))
            for (suffix, mic, cue) in [("starting", MicCaptureState.starting, nil), ("retry", .listening, PillLiveCue.retry)] {
                artifacts.append(try renderPillSnapshot(
                    to: outputDir, filename: "pill-live-\(suffix)-\(variant.suffix).png",
                    appearance: variant.name, backdrop: variant.backdrop, micState: mic,
                    taskState: .idle, partialSpeech: nil, draft: nil, liveCue: cue,
                    description: "Voice Lock: \(suffix) with separate mic and close targets"
                ))
            }
            artifacts.append(try renderPillSnapshot(
                to: outputDir,
                filename: "pill-live-verifying-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .listening,
                taskState: .idle,
                partialSpeech: nil,
                draft: nil,
                liveCue: .verifying,
                waveformPreview: (level: 0.0, phase: 0.35, reducedMotion: false),
                processingPreview: true,
                description: "Voice Lock live: verifying (mic.fill live tint, processing waveform motif, no literal status text)"
            ))
            artifacts.append(try renderPillSnapshot(
                to: outputDir,
                filename: "pill-live-reconnecting-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .listening,
                taskState: .idle,
                partialSpeech: nil,
                draft: nil,
                liveCue: .reconnecting,
                description: "Voice Lock live: reconnecting (mic.fill in hint ink, 24% resting motif, 'Reconnecting…' hint)"
            ))
            artifacts.append(try renderPillSnapshot(
                to: outputDir,
                filename: "pill-live-working-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .listening,
                taskState: .thinking(step: L10n.t("card.status.sending")),
                partialSpeech: nil,
                draft: nil,
                description: "Voice Lock live: working after transcript.admitted (Stop visible, steer hint, mic stays truthful)"
            ))
            artifacts.append(try renderPillAndCardSnapshot(
                to: outputDir,
                filename: "response-card-input-failed-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .off,
                taskState: .idle,
                cardText: L10n.t(VoiceLockHUDCopy.endedKey(forCode: "microphone_unavailable")),
                cardStep: nil,
                speaking: false,
                description: "No input after fallback: microphone off and actionable retry"
            ))
            artifacts.append(try renderPillAndCardSnapshot(
                to: outputDir,
                filename: "response-card-live-ended-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .off,
                taskState: .idle,
                cardText: L10n.t(VoiceLockHUDCopy.endedKey(forCode: "stream_limit_reached")),
                cardStep: nil,
                speaking: false,
                description: "Voice Lock live: fail-closed ending (mic.slash, longest ended sentence on the card)"
            ))
            artifacts.append(try renderPillAndCardSnapshot(
                to: outputDir,
                filename: "response-card-live-refused-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .listening,
                taskState: .idle,
                cardText: L10n.t(VoiceLockHUDCopy.refusedKey(forCode: "admission_failed")),
                cardStep: nil,
                speaking: false,
                description: "Voice Lock live: one refused utterance (self-dismissing note, mic stays on)"
            ))
        }

        // 10. Wave B: 40×40 Compact Mic (listening & muted, dark/light), Compact Mic + 352 pt Centered Card,
        //     Streaming card, Thinking card, Finalized "You: …" user line, Overflow cue, and Localized RTL/CJK/Cyrillic/Indic frames.
        for variant in liveAppearances {
            artifacts.append(try renderCompactMicSnapshot(
                to: outputDir,
                filename: "compact-mic-listening-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .listening,
                description: "40×40 Compact Mic (listening, live accent mic.fill) over \(variant.suffix) backdrop"
            ))
            artifacts.append(try renderCompactMicSnapshot(
                to: outputDir,
                filename: "compact-mic-muted-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .muted,
                description: "40×40 Compact Mic (1-click muted, calm mic.slash) over \(variant.suffix) backdrop"
            ))
            artifacts.append(try renderCompactMicAndCardSnapshot(
                to: outputDir,
                filename: "compact-mic-with-card-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .muted,
                cardText: "Updated the timeline color grade and exported the preview clip to Desktop.",
                cardStep: nil,
                description: "40×40 Compact Mic (muted) + 8pt gap + full 352pt centered Response Card over \(variant.suffix) backdrop"
            ))
            // D11: Compact Mic in active `.listening` state paired with 352 pt centered Response Card.
            artifacts.append(try renderCompactMicAndCardSnapshot(
                to: outputDir,
                filename: "compact-mic-listening-with-card-\(variant.suffix).png",
                appearance: variant.name,
                backdrop: variant.backdrop,
                micState: .listening,
                cardText: "Listening while finishing the calendar summary for tomorrow afternoon.",
                cardStep: L10n.t("card.status.thinking"),
                description: "40×40 Compact Mic (listening) + 8pt gap + full 352pt centered Response Card over \(variant.suffix) backdrop"
            ))
        }

        artifacts.append(try renderPillSnapshot(
            to: outputDir,
            filename: "pill-user-line-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .thinking(step: L10n.t("card.status.thinking")),
            partialSpeech: nil,
            draft: nil,
            finalizedUserLine: "Make the header dark blue instead and update every contrast token across settings",
            description: "Pill showing long finalized spoken user line ('You: …') with crisp D6 tail ellipsis (typed drafts still win)"
        ))
        artifacts.append(try renderPillAndCardSnapshot(
            to: outputDir,
            filename: "response-card-thinking-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .thinking(step: L10n.t("card.status.thinking")),
            cardText: "",
            cardStep: L10n.t("card.status.thinking"),
            speaking: false,
            finalizedUserLine: "Summarize my unread design notes",
            description: "Pill ('You: …') + 40pt Thinking… step card after 180ms fallback"
        ))
        artifacts.append(try renderPillAndCardSnapshot(
            to: outputDir,
            filename: "response-card-streaming-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .listening,
            taskState: .thinking(step: L10n.t("card.status.steering")),
            cardText: "Switching the header accent to deep navy and re-checking contrast across both light and dark surfaces…",
            cardStep: L10n.t("card.status.steering"),
            speaking: false,
            finalizedUserLine: "Make it dark blue instead",
            description: "Skydive streaming Response Card with live Updating… steer step (announce=false)"
        ))
        artifacts.append(try renderPillAndCardSnapshot(
            to: outputDir,
            filename: "response-card-overflow-dark.png",
            appearance: .darkAqua,
            backdrop: .dark,
            micState: .off,
            taskState: .idle,
            cardText: "I reviewed all four quarterly spreadsheets, reconciled the December variance across North America and EMEA, updated the executive summary charts on slides four through nine, and flagged two remaining invoice discrepancies for your approval before sending.",
            cardStep: nil,
            speaking: false,
            description: "Overflow Response Card (>3 wrapped lines): 2 body lines + localized 'Open Local Operator to read the full answer.' cue"
        ))

        let localizedCases: [(locale: String, rtl: Bool, userText: String, cardText: String)] = [
            (
                "es",
                false,
                "Revisa las reuniones de mañana y avísame si hay conflictos",
                "Mañana tienes la revisión de diseño a las 10:00 y la sincronización del equipo a las 14:00."
            ),
            (
                "fr",
                false,
                "Vérifie les réunions de demain et signale tout conflit",
                "Demain, la revue de design est à 10 h 00 et le point d’équipe à 14 h 00."
            ),
            (
                "zh-Hans",
                false,
                "查看明天的会议安排并检查是否有时间冲突",
                "明天上午10:00有设计评审，下午2:00有团队同步会。"
            ),
            (
                "ur",
                true,
                "کل کی میٹنگز چیک کریں",
                "کل صبح دس بجے ڈیزائن ریویو اور دوپہر دو بجے ٹیم سنک شیڈول ہیں۔"
            ),
            (
                "ru",
                false,
                "Проверь расписание на завтра",
                "Завтра в 10:00 обзор дизайна и в 14:00 синхронизация команды."
            ),
            (
                "hi",
                false,
                "कल की मीटिंग्स जाँचें",
                "कल सुबह 10:00 बजे डिज़ाइन समीक्षा और दोपहर 2:00 बजे टीम सिंक निर्धारित हैं।"
            ),
            (
                "vi",
                false,
                "Kiểm tra lịch họp ngày mai",
                "Ngày mai lúc 10:00 có buổi duyệt thiết kế và 14:00 họp nhóm."
            ),
        ]
        for loc in localizedCases {
            try L10n.withLocaleOverride(loc.locale) {
                artifacts.append(try renderPillAndCardSnapshot(
                    to: outputDir,
                    filename: "pill-card-localized-\(loc.locale)\(loc.rtl ? "-rtl" : "").png",
                    appearance: .darkAqua,
                    backdrop: .dark,
                    micState: .listening,
                    taskState: .thinking(step: L10n.t("card.status.thinking")),
                    cardText: loc.cardText,
                    cardStep: L10n.t("card.status.thinking"),
                    speaking: false,
                    rtl: loc.rtl,
                    finalizedUserLine: loc.userText,
                    description: "Localized Pill + Card in locale '\(loc.locale)'\(loc.rtl ? " (RTL)" : "")"
                ))
            }
        }

        // Write manifest.json for automated QA inspection.
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let manifestData = try encoder.encode(artifacts)
        try manifestData.write(to: outputDir.appendingPathComponent("manifest.json"), options: .atomic)

        return artifacts
    }

    /// Renders offscreen 2× Retina PNG proofs for all Skydive-style AgentCursorOverlay modes
    /// across dark and light backdrops plus a labeled composite sheet (`--qa-render-cursor <dir>`).
    /// Runs strictly offscreen with ZERO visible windows or focus changes.
    public static func renderCursorSnapshots(to outputDir: URL) throws -> [RenderedArtifact] {
        try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)
        var artifacts: [RenderedArtifact] = []

        struct CursorSpec {
            let filename: String
            let title: String
            let mode: CursorMode
            let label: String?
            let progress: CGFloat
            let secondaryClick: Bool
            let rippleCount: Int
            let description: String

            init(
                filename: String,
                title: String,
                mode: CursorMode,
                label: String?,
                progress: CGFloat,
                secondaryClick: Bool = false,
                rippleCount: Int = 1,
                description: String
            ) {
                self.filename = filename
                self.title = title
                self.mode = mode
                self.label = label
                self.progress = progress
                self.secondaryClick = secondaryClick
                self.rippleCount = rippleCount
                self.description = description
            }
        }

        let specs: [CursorSpec] = [
            CursorSpec(
                filename: "cursor-pointer.png",
                title: "Pointer + Micro-Pill",
                mode: .pointer,
                label: "Clicking Send",
                progress: 0.0,
                description: "Compact charcoal pointer arrow with 1.2pt white outline and micro-pill label on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-hover.png",
                title: "Hover Halo",
                mode: .hover,
                label: "Hovering Button",
                progress: 0.0,
                description: "Angled pointer arrow with translucent Local Operator accent hover halo behind tip on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-click-ripple.png",
                title: "Click Ripple",
                mode: .click,
                label: "Selecting tab",
                progress: 0.36,
                description: "Click press scale-down + expanding accent ripple ring centered on exact click hotspot on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-double-click-ripple.png",
                title: "Double-Click Ripple",
                mode: .doubleClick,
                label: nil,
                progress: 0.44,
                rippleCount: 2,
                description: "Double-click dual concentric expanding accent ripple rings centered on click hotspot on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-right-click-ripple.png",
                title: "Right-Click Ripple",
                mode: .click,
                label: "Right-clicking",
                progress: 0.36,
                secondaryClick: true,
                rippleCount: 1,
                description: "Warm amber secondary-click ripple, badge, and matching amber micro-pill dot on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-triple-click-ripple.png",
                title: "Triple-Click Ripple",
                mode: .doubleClick,
                label: "Selecting line",
                progress: 0.44,
                secondaryClick: false,
                rippleCount: 3,
                description: "Triple-click three concentric expanding accent ripple rings centered on click hotspot on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-typing-ibeam.png",
                title: "Typing I-Beam",
                mode: .typing,
                label: "Typing",
                progress: 0.25,
                description: "High-contrast dark/white I-beam cursor + pulsing accent caret glow + keyboard pill badge on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-drag-open.png",
                title: "Drag Open Hand",
                mode: .dragOpen,
                label: nil,
                progress: 0.0,
                description: "Crisp CoreGraphics vector open-hand cursor with white outline on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-drag-closed.png",
                title: "Drag Grabbing Hand",
                mode: .dragClosed,
                label: "Dragging",
                progress: 0.0,
                description: "Crisp CoreGraphics vector closed grabbing hand + tactile accent ring on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-scroll.png",
                title: "Scroll Chevrons",
                mode: .scroll,
                label: "Scrolling",
                progress: 0.0,
                description: "Angled pointer arrow + crisp vertical ↑↓ scroll-chevron badge on dark & light backdrops"
            ),
            CursorSpec(
                filename: "cursor-thinking.png",
                title: "Thinking Ring",
                mode: .thinking,
                label: "Observing",
                progress: 0.20,
                description: "Angled pointer arrow + compact progress indicator in the intent label on dark & light backdrops"
            ),
        ]

        for spec in specs {
            artifacts.append(try renderDualBackdropCursorSnapshot(
                to: outputDir,
                filename: spec.filename,
                title: spec.title,
                mode: spec.mode,
                label: spec.label,
                progress: spec.progress,
                secondaryClick: spec.secondaryClick,
                rippleCount: spec.rippleCount,
                description: spec.description
            ))
        }

        // Labeled composite sheet of all 11 visible cursor states on both dark and light backdrops.
        artifacts.append(try renderCursorCompositeSheet(
            to: outputDir,
            filename: "cursor-states-sheet.png",
            specs: specs.map { ($0.title, $0.mode, $0.label, $0.progress, $0.secondaryClick, $0.rippleCount) }
        ))

        // Sample the same path as the production frame clock. A moving click is a
        // pointer until arrival, not an expanding ring over the intervening controls.
        let glide = CursorMotion(from: CGPoint(x: 26, y: 42), to: CGPoint(x: 252, y: 58),
                                 mode: .click, at: 0, reducedMotion: false)
        for (index, time) in [0, glide.travel / 4, glide.travel / 2, glide.travel * 0.75,
                              glide.travel, glide.travel + 0.09].enumerated() {
            let frame = glide.frame(at: time)
            artifacts.append(try renderDualBackdropCursorSnapshot(
                to: outputDir, filename: "cursor-glide-\(index).png",
                title: "Travel and arrival · \(Int((time * 1000).rounded())) ms", mode: frame.mode,
                label: "Selecting tab", progress: frame.progress,
                description: "Production motion frame, hotspot \(String(describing: frame.point))",
                location: .position(frame.point), width: 800
            ))
        }
        artifacts.append(try renderDualBackdropCursorSnapshot(
            to: outputDir, filename: "cursor-status.png", title: "Background app · no pointer",
            mode: .thinking, label: "Sheets · Selecting tab", progress: 0.20,
            description: "An unanchored action uses only the compact intent chip", location: .position(nil)
        ))
        artifacts.append(try renderDualBackdropCursorSnapshot(
            to: outputDir, filename: "cursor-edge.png", title: "Bottom right · long intent",
            mode: .pointer, label: "Reviewing the selected worksheet before updating the quarterly summary",
            progress: 0, description: "Long intent truncates inside the display; arrow tip stays at the target",
            location: .position(CGPoint(x: 275, y: 122)), width: 560
        ))

        artifacts.append(try renderScopeSheet(to: outputDir))
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let manifestData = try encoder.encode(artifacts)
        try manifestData.write(to: outputDir.appendingPathComponent("manifest.json"), options: .atomic)

        return artifacts
    }

    /// Synthetic WindowServer order, real cursor views and production clip.
    /// Top: same tip, focus flip, then covered. Bottom: two app planes, badge
    /// with no room, explicit desktop glide across the divider.
    private static func renderScopeSheet(to dir: URL) throws -> RenderedArtifact {
        let name = "cursor-scope.png"
        let size = NSSize(width: 968, height: 292)
        let png = try renderOffscreenView(size: size, scale: 2, appearance: NSAppearance(named: .darkAqua)!,
                                          background: HUDPalette.hex(0x64748B)) {
            let root = NSView(frame: CGRect(origin: .zero, size: size))
            for index in 0..<6 {
                let tile = ScopeTile(frame: CGRect(x: index % 3 * 324, y: index < 3 ? 148 : 0, width: 320, height: 144))
                root.addSubview(tile)
                tile.compose(index)
            }
            return root
        }
        try png.write(to: dir.appendingPathComponent(name), options: .atomic)
        return RenderedArtifact(filename: name, logicalWidth: Int(size.width), logicalHeight: Int(size.height),
                                pixelWidth: Int(size.width) * 2, pixelHeight: Int(size.height) * 2, scale: 2,
                                description: "app / desktop")
    }

    private final class ScopeTile: NSView {
        override var isFlipped: Bool { true }
        private var stack: [CursorWindow] = []

        func compose(_ index: Int) {
            let target = CursorWindow(pid: 10, id: "1", bounds: CGRect(x: 0, y: 0, width: index < 3 ? 232 : 160, height: 144))
            let boundary: CGFloat = index == 2 ? 124 : index == 4 ? 48 : 160
            let sibling = CursorWindow(pid: 20, id: "2", bounds: CGRect(x: boundary, y: 0, width: 320 - boundary, height: 144))
            stack = index == 0 ? [target, sibling] : [sibling, target]
            let point = index == 3 ? CGPoint(x: 157, y: 140) : CGPoint(x: index == 4 ? 24 : 154, y: 61)
            let cursor = AgentCursorView(frame: CGRect(origin: .zero, size: AgentCursorView.canvasSize))
            var plane: CursorExposure?
            if index != 5 {
                guard let anchor = CursorAnchor.resolve(pid: target.pid, frontmostPID: stack.first?.pid, windowID: target.id,
                                                        windowBounds: target.bounds, point: point, windows: stack,
                                                        scope: .app, onDisplay: bounds.contains),
                      let visible = CursorExposure(anchor: anchor, windows: stack, screen: bounds) else { return }
                plane = visible
            }
            let glide = CursorMotion(from: CGPoint(x: 80, y: 61), to: CGPoint(x: 240, y: 61),
                                     mode: .click, at: 0, reducedMotion: false)
            let frame = glide.frame(at: glide.travel / 2)
            guard let tip = index == 5 ? frame.point : point else { return }
            cursor.configure(mode: index == 5 ? frame.mode : .click, label: L10n.t("cursor.press"),
                             animationProgress: index == 5 ? frame.progress : 0.54, at: tip, in: bounds, exposure: plane)
            cursor.setFrameOrigin(CGPoint(x: tip.x - cursor.canvasHotspot.x, y: tip.y - cursor.canvasHotspot.y))
            addSubview(cursor)
            // Two independent app-local tips on the same screen. The right
            // intent remains visible while the left one hugs the split edge.
            if index == 3 {
                let point = CGPoint(x: sibling.bounds.midX, y: 44)
                guard let anchor = CursorAnchor.resolve(pid: sibling.pid, frontmostPID: sibling.pid, windowID: sibling.id,
                                                        windowBounds: sibling.bounds, point: point, windows: stack,
                                                        scope: .app, onDisplay: bounds.contains),
                      let plane = CursorExposure(anchor: anchor, windows: stack, screen: bounds) else { return }
                let peer = AgentCursorView(frame: CGRect(origin: .zero, size: AgentCursorView.canvasSize))
                peer.configure(mode: .thinking, label: L10n.t("cursor.observe"), animationProgress: 0.54,
                               at: point, in: bounds, exposure: plane)
                peer.setFrameOrigin(CGPoint(x: point.x - peer.canvasHotspot.x, y: point.y - peer.canvasHotspot.y))
                addSubview(peer)
            }
        }

        override func draw(_ dirtyRect: NSRect) {
            for window in stack.reversed() {
                HUDPalette.hex(window.pid == 10 ? 0x1C2333 : 0xE2E8F0).setFill()
                window.bounds.fill()
            }
        }
    }

    private enum CursorLocation {
        case standard
        case position(CGPoint?)
    }

    private static func renderDualBackdropCursorSnapshot(
        to dir: URL,
        filename: String,
        title: String,
        mode: CursorMode,
        label: String?,
        progress: CGFloat,
        secondaryClick: Bool = false,
        rippleCount: Int = 1,
        description: String,
        location: CursorLocation = .standard,
        width: CGFloat = 480
    ) throws -> RenderedArtifact {
        let size = NSSize(width: width, height: 156)
        let appearance = NSAppearance(named: .darkAqua)!
        let png = try renderOffscreenView(size: size, scale: 2, appearance: appearance) {
            CursorDualTileView(
                frame: NSRect(origin: .zero, size: size),
                title: title,
                mode: mode,
                label: label,
                progress: progress,
                secondaryClick: secondaryClick,
                rippleCount: rippleCount,
                location: location
            )
        }
        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(size.width),
            logicalHeight: Int(size.height),
            pixelWidth: Int(size.width) * 2,
            pixelHeight: Int(size.height) * 2,
            scale: 2,
            description: description
        )
    }

    private static func renderCursorCompositeSheet(
        to dir: URL,
        filename: String,
        specs: [(title: String, mode: CursorMode, label: String?, progress: CGFloat, secondaryClick: Bool, rippleCount: Int)]
    ) throws -> RenderedArtifact {
        let cols = 3
        let rows = Int(ceil(Double(specs.count) / Double(cols)))
        let tileW: CGFloat = 420
        let tileH: CGFloat = 152
        let gap: CGFloat = 14
        let pad: CGFloat = 20
        let headerH: CGFloat = 46
        let sheetW = pad * 2 + CGFloat(cols) * tileW + CGFloat(cols - 1) * gap
        let sheetH = pad * 2 + headerH + CGFloat(rows) * tileH + CGFloat(rows - 1) * gap
        let size = NSSize(width: sheetW, height: sheetH)
        let appearance = NSAppearance(named: .darkAqua)!

        let png = try renderOffscreenView(size: size, scale: 2, appearance: appearance) {
            let root = CursorSheetRootView(frame: NSRect(origin: .zero, size: size))
            for (idx, item) in specs.enumerated() {
                let col = idx % cols
                let row = idx / cols
                let x = pad + CGFloat(col) * (tileW + gap)
                let y = pad + headerH + CGFloat(row) * (tileH + gap)
                let tile = CursorDualTileView(
                    frame: NSRect(x: x, y: y, width: tileW, height: tileH),
                    title: "\(item.title) (\(item.mode.rawValue))",
                    mode: item.mode,
                    label: item.label,
                    progress: item.progress,
                    secondaryClick: item.secondaryClick,
                    rippleCount: item.rippleCount
                )
                root.addSubview(tile)
            }
            return root
        }

        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(size.width),
            logicalHeight: Int(size.height),
            pixelWidth: Int(size.width) * 2,
            pixelHeight: Int(size.height) * 2,
            scale: 2,
            description: "Composite 2x Retina showcase sheet of all \(specs.count) visible AgentCursorOverlay modes across dark & light backdrops"
        )
    }

    private static func renderOffscreenView(
        size: NSSize,
        scale: Int,
        appearance: NSAppearance,
        background: NSColor? = nil,
        build: () -> NSView
    ) throws -> Data {
        let root = build()
        root.appearance = appearance
        root.layoutSubtreeIfNeeded()

        let pixelW = Int(size.width) * scale
        let pixelH = Int(size.height) * scale
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: pixelW,
            pixelsHigh: pixelH,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .calibratedRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            throw NSError(domain: "QASnapshotRenderer", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to create bitmap rep"])
        }
        rep.size = size

        appearance.performAsCurrentDrawingAppearance {
            NSGraphicsContext.saveGraphicsState()
            if let ctx = NSGraphicsContext(bitmapImageRep: rep) {
                NSGraphicsContext.current = ctx
                ctx.imageInterpolation = .high
                if let background {
                    background.setFill()
                    root.bounds.fill()
                }
                root.displayIgnoringOpacity(root.bounds, in: ctx)
            }
            NSGraphicsContext.restoreGraphicsState()
        }

        guard let pngData = rep.representation(using: .png, properties: [:]) else {
            throw NSError(domain: "QASnapshotRenderer", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode PNG"])
        }
        return pngData
    }

    /// 100% HEADLESS offscreen AppKit verification suite (`--verify-pill-editing`).
    /// Never calls `orderFront` / `makeKeyAndOrderFront` and never steals focus!
    public static func runHeadlessAppKitVerification() -> Bool {
        var failures: [String] = []
        func check(_ cond: Bool, _ msg: String) {
            if !cond {
                failures.append(msg)
                fputs("FAIL: \(msg)\n", stderr)
            } else {
                print("PASS: \(msg)")
            }
        }

        // 1. D1: PillTextField editing, selection, first-responder, field editor attachment,
        //    programmatic typing, IME marked-text guard, Enter submit, and draft preserve/restore.
        let panelFrame = NSRect(x: -10_000, y: -10_000, width: 352, height: 40)
        let panel = PillPanel(contentRect: panelFrame)
        let row = PillRowView(frame: NSRect(origin: .zero, size: panelFrame.size))
        panel.contentView = row
        row.layoutSubtreeIfNeeded()

        let field = row.inputField
        check(field.isEditable, "PillTextField.isEditable == true")
        check(field.isSelectable, "PillTextField.isSelectable == true")
        check(field.isEnabled, "PillTextField.isEnabled == true")
        check(field.acceptsFirstResponder, "PillTextField.acceptsFirstResponder == true")
        check(field.cell?.isEditable == true, "CenteredPillTextFieldCell.isEditable == true")
        check(field.cell?.isSelectable == true, "CenteredPillTextFieldCell.isSelectable == true")
        check(panel.canBecomeKey, "PillPanel.canBecomeKey == true")
        check(!panel.canBecomeMain, "PillPanel.canBecomeMain == false")
        check(
            panel.collectionBehavior.isSuperset(of: PillPanel.overlayCollectionBehavior)
                && !panel.collectionBehavior.contains(.moveToActiveSpace),
            "PillPanel joins every Space including other apps' full-screen Spaces"
        )
        check(!panel.isVisible, "PillPanel stayed completely offscreen (isVisible == false)")

        if let editor = panel.fieldEditor(true, for: field) as? NSTextView {
            check(true, "AppKit field editor (NSTextView) attached offscreen")
            field.cell?.edit(withFrame: field.bounds, in: field, editor: editor, delegate: field, event: nil)
            editor.insertText("Check tomorrow's schedule", replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
            check(editor.string == "Check tomorrow's schedule", "Programmatic typing into field editor succeeded")

            // IME marked text MUST suppress Enter submission.
            var submitted: [String] = []
            row.onSubmit = { text in submitted.append(text) }
            editor.setMarkedText(
                "あ",
                selectedRange: NSRange(location: 1, length: 0),
                replacementRange: NSRange(location: editor.string.utf16.count, length: 0)
            )
            let imeHandled = row.control(field, textView: editor, doCommandBy: #selector(NSResponder.insertNewline(_:)))
            check(imeHandled == false && submitted.isEmpty, "IME marked text prevents premature Enter submission")

            editor.unmarkText()
            field.stringValue = "Open Notes and draft summary"
            let submitHandled = row.control(field, textView: editor, doCommandBy: #selector(NSResponder.insertNewline(_:)))
            check(submitHandled == true && submitted == ["Open Notes and draft summary"], "Enter submits trimmed non-empty draft")
            // U2: draft remains preserved until explicit clearDraftAfterAcceptance()!
            check(row.currentDraft() == "Open Notes and draft summary", "Draft preserved pending /direct/ack acceptance")
            row.clearDraftAfterAcceptance()
            check(row.currentDraft().isEmpty, "clearDraftAfterAcceptance clears draft")
            row.restoreDraftAfterRejection("Open Notes and draft summary")
            check(row.currentDraft() == "Open Notes and draft summary", "restoreDraftAfterRejection restores draft")
        } else {
            check(false, "AppKit field editor (NSTextView) attached offscreen")
        }

        // 2. D2: Detached onboarding geometry on tight 1280×900 display minimizes overlap with System Settings.
        let visible1280 = NSRect(x: 0, y: 0, width: 1280, height: 875)
        let settingsRect = NSRect(x: 100, y: 90, width: 840, height: 695)
        let placement = SystemSettingsObserver.computePlacement(
            settingsFrame: settingsRect,
            visibleFrame: visible1280,
            panelHeight: 244,
            backingScale: 2.0
        )
        if case let .detached(detachedFrame) = placement {
            let inter = detachedFrame.intersection(settingsRect)
            let overlapArea = inter.isNull ? 0 : (inter.width * inter.height)
            check(overlapArea == 0, "1280x900 detached onboarding frame has 0 overlap with System Settings (got \(overlapArea))")
            check(visible1280.contains(detachedFrame), "1280x900 detached onboarding frame lies inside visibleFrame")
        } else if case let .right(panelFrame, _) = placement {
            check(panelFrame.intersection(settingsRect).isNull, "1280x900 right-docked frame does not overlap Settings")
        } else {
            check(false, "Expected non-overlapping detached/docked placement at 1280x900, got \(placement)")
        }

        // 3. D4: ResponseCard NSAccessibility semantics & VoiceOver focus hook.
        let cardView = ResponseCardContentView(frame: NSRect(x: 0, y: 0, width: 352, height: 64))
        var focusEvents: [Bool] = []
        cardView.onAccessibilityFocusChanged = { focusEvents.append($0) }
        cardView.configure(text: "Calendar updated.", step: "Done", speaking: false)
        check(cardView.isAccessibilityElement(), "ResponseCardContentView.isAccessibilityElement == true")
        check(cardView.accessibilityRole() == .group, "ResponseCardContentView.accessibilityRole == .group")
        check((cardView.accessibilityValue() as? String)?.contains("Calendar updated.") == true, "ResponseCardContentView.accessibilityValue exposes answer text")
        let children = cardView.accessibilityChildren() as? [NSAccessibilityElement]
        check(children?.first?.accessibilityRole() == .staticText, "ResponseCardContentView exposes staticText child")
        cardView.setAccessibilityFocused(true)
        check(focusEvents == [true] && cardView.isAccessibilityFocused(), "VoiceOver focus triggers auto-dismiss suspension hook")

        // 4. D5: RTL layout mirroring + U5 zero duplicate buttons on denied microphone state.
        let rtlRow = PillRowView(frame: NSRect(x: 0, y: 0, width: 352, height: 40))
        rtlRow.userInterfaceLayoutDirection = .rightToLeft
        rtlRow.update(micState: .listening, taskState: .thinking(step: "Working"))
        rtlRow.layoutSubtreeIfNeeded()
        check(rtlRow.micButton.frame.minX == 44 && rtlRow.closeButton.frame.minX == 4, "RTL PillRowView mirrors mic and close to left edge (x=\(rtlRow.micButton.frame.minX))")
        check(rtlRow.stopButton.frame.minX == 84, "RTL PillRowView mirrors stopButton next to micButton (x=\(rtlRow.stopButton.frame.minX))")

        let micDeniedView = SystemSettingsAccessoryContentView(frame: NSRect(x: 0, y: 0, width: 304, height: 244))
        _ = micDeniedView.configure(step: .microphone, state: .denied)
        micDeniedView.layoutSubtreeIfNeeded()
        let visibleButtons = micDeniedView.subviews.compactMap { $0 as? NSButton }.filter { !$0.isHidden }
        let settingsButtons = visibleButtons.filter { $0.title.localizedCaseInsensitiveContains("Settings") }
        check(settingsButtons.count == 1, "Microphone denied state has exactly 1 Settings button (found \(settingsButtons.count))")

        // Exercise the live buttons with counters only. Never present the alert or
        // instantiate the coordinator that can ask the system for permission.
        let setup = SystemSettingsAccessoryContentView(frame: NSRect(x: 0, y: 0, width: 304, height: 244))
        var repairs = 0, reopens = 0
        setup.onRepair = { repairs += 1 }
        setup.onShowConsentPane = { reopens += 1 }
        setup.configure(step: .accessibility, state: .pending(statusHint: nil))
        check(setup.repairButton.isHidden, "Unsigned setup hides repair")
        setup.repairPhase = .ready
        let setupHeight = setup.configure(step: .accessibility, state: .pending(statusHint: nil))
        setup.setFrameSize(NSSize(width: 304, height: setupHeight))
        setup.layoutSubtreeIfNeeded()
        let actions = [setup.repairButton, setup.leadingButton, setup.trailingButton]
        check(actions.allSatisfy { !$0.isHidden && setup.bounds.contains($0.frame) && $0.frame.height >= 32 }
            && !setup.repairButton.frame.intersects(setup.leadingButton.frame)
            && !setup.repairButton.frame.intersects(setup.trailingButton.frame)
            && !setup.leadingButton.frame.intersects(setup.trailingButton.frame),
            "Repair / Finder / Not now have separate targets: \(actions.map(\.frame))")
        setup.repairButton.performClick(nil)
        setup.repairPhase = .refreshing
        setup.configure(step: .accessibility, state: .pending(statusHint: nil))
        check(repairs == 1 && !setup.repairButton.isEnabled, "One repair click, no repeat while refreshing")
        setup.repairPhase = .waiting
        setup.configure(step: .accessibility, state: .pending(statusHint: nil))
        setup.repairButton.performClick(nil)
        check(reopens == 1 && repairs == 1, "Waiting action only reopens Settings")
        setup.repairPhase = .ready
        for (step, state) in [(OnboardingStep.accessibility, OnboardingStepDisplayState.granted),
                              (.microphone, .pending(statusHint: nil)), (.screenRecording, .pending(statusHint: nil))] {
            setup.configure(step: step, state: state)
            check(setup.repairButton.isHidden, "No repair for \(step) \(state)")
        }
        let sheet = RepairConfirmation.makeAlert()
        sheet.layout()
        let iconSuffix = Bundle.main.bundleURL.pathExtension == "app" ? "/Contents/Resources/icon.icns" : "/build/icon.icns"
        check(ComputerAppIcon.assetURL?.path.hasSuffix(iconSuffix) == true && ComputerAppIcon.image?.isValid == true
            && setup.dragTile.appIcon === ComputerAppIcon.image && sheet.icon === ComputerAppIcon.image,
            "Tile, drag preview and confirmation share Local Operator artwork from \(iconSuffix)")
        check(setup.dragTile.stagedAppURL == Bundle.main.bundleURL && DraggableApplicationView.iconSize == 40
            && DraggableApplicationView.dragPreviewIconSize == 44 && setup.dragTile.renderDragPreviewIcon().isValid,
            "Dragging the 40 pt tile still writes only the app URL with a 44 pt icon preview")
        check(!sheet.window.isVisible && sheet.buttons.count == 2 && sheet.buttons[0].keyEquivalent == "\r"
            && sheet.buttons[0].title == L10n.t("perm.repair.cancel") && sheet.buttons[1].keyEquivalent.isEmpty
            && sheet.buttons[1].title == L10n.t("perm.repair.confirm") && sheet.alertStyle == .warning,
            "Offscreen confirmation defaults to Cancel, no destructive shortcut")
        check(SystemSettingsAccessoryContentView.controlPaneTitle(majorVersion: 26) == L10n.t("perm.title.accessibility")
            && SystemSettingsAccessoryContentView.controlPaneTitle(majorVersion: 27) == L10n.t("perm.title.device_control")
            && PermissionCoordinator.instructions(for: .accessibility, state: .denied)
                .contains(SystemSettingsAccessoryContentView.title(for: .accessibility)), "Guide and setup match macOS pane name")

        // 5. U4: stillOffAfterRestart recovery state shows BOTH recovery buttons ("Open System Settings" +
        //    "Finish setup", never "Show in Finder" / "Not now") and invokes both callbacks.
        let recoveryView = SystemSettingsAccessoryContentView(frame: NSRect(x: 0, y: 0, width: 304, height: 244))
        var reopenedSettings = 0
        var finishedAxOnly = 0
        var showedFinder = 0
        recoveryView.onReopenSettings = { reopenedSettings += 1 }
        recoveryView.onFinishAccessibilityOnly = { finishedAxOnly += 1 }
        recoveryView.onShowInFinder = { showedFinder += 1 }
        _ = recoveryView.configure(step: .screenRecording, state: .stillOffAfterRestart)
        recoveryView.layoutSubtreeIfNeeded()
        check(!recoveryView.leadingButton.isHidden, "stillOffAfterRestart leadingButton (Open System Settings) is visible")
        check(!recoveryView.trailingButton.isHidden, "stillOffAfterRestart trailingButton (Finish setup) is visible")
        check(
            recoveryView.leadingButton.title == L10n.t("perm.btn.open_system_settings"),
            "stillOffAfterRestart leadingButton title is Open System Settings (got '\(recoveryView.leadingButton.title)')"
        )
        check(
            recoveryView.trailingButton.title == L10n.t("perm.btn.finish_setup"),
            "stillOffAfterRestart trailingButton title is Finish setup (got '\(recoveryView.trailingButton.title)')"
        )
        recoveryView.leadingButton.performClick(nil)
        recoveryView.trailingButton.performClick(nil)
        check(reopenedSettings == 1, "stillOffAfterRestart leadingButton invokes onReopenSettings (got \(reopenedSettings))")
        check(finishedAxOnly == 1, "stillOffAfterRestart trailingButton invokes onFinishAccessibilityOnly (got \(finishedAxOnly))")
        check(showedFinder == 0, "stillOffAfterRestart leadingButton does NOT invoke onShowInFinder (got \(showedFinder))")

        // 6. U2: Fail-closed emergency-stop (⌘.) registration via injected registrar (zero live OS hotkeys).
        let failingHotkeys = HotkeyManager(
            disabledByLaunchFlag: false,
            registrar: { _, _, _ in (OSStatus(eventHotKeyExistsErr), nil) },
            unregistrar: { _ in }
        )
        let probeOutcome = failingHotkeys.probeEmergencyStopAvailability()
        check(probeOutcome.status == .taken, "probeEmergencyStopAvailability fails closed when ⌘. is taken (got \(probeOutcome.status))")
        let availAfterProbe = failingHotkeys.emergencyStopAvailability()
        check(availAfterProbe.available == false && availAfterProbe.error != nil, "emergencyStopAvailability records unavailable + error message on failure")
        let activeOutcome = failingHotkeys.setEmergencyStopActive(true)
        check(activeOutcome.status == .taken, "setEmergencyStopActive(true) fails closed instead of swallowing RegisterEventHotKey error")

        // 7. Phase 2: AgentCursorPanel & headless AgentCursorOverlay invariants (ZERO visible windows!).
        let cursorPanel = AgentCursorPanel(contentRect: NSRect(x: -10_000, y: -10_000, width: 260, height: 120))
        check(cursorPanel.ignoresMouseEvents == true, "AgentCursorPanel.ignoresMouseEvents == true (click-through)")
        check(cursorPanel.sharingType == .none, "AgentCursorPanel.sharingType == .none (excluded from vision screenshots)")
        check(cursorPanel.canBecomeKey == false, "AgentCursorPanel.canBecomeKey == false (never steals key focus)")
        check(cursorPanel.canBecomeMain == false, "AgentCursorPanel.canBecomeMain == false (never becomes main)")
        check(cursorPanel.isOpaque == false && cursorPanel.hasShadow == false, "AgentCursorPanel is transparent without system shadow")
        check(!cursorPanel.isVisible, "AgentCursorPanel stays offscreen during headless verification")

        // Multi-monitor CG top-left -> AppKit bottom-left coordinate conversion invariant.
        let origin = AgentCursorOverlay.panelOrigin(
            forCGPoint: CGPoint(x: 500, y: 300),
            primaryDisplayHeight: 1000,
            panelSize: AgentCursorView.canvasSize,
            hotspot: AgentCursorView.hotspot
        )
        check(
            origin == CGPoint(x: 452, y: 628),
            "AgentCursorOverlay.panelOrigin maps CG (500,300) on 1000pt primary display to AppKit (452,628), got \(origin)"
        )
        // Secondary display positioned above primary (negative CG Y).
        let aboveOrigin = AgentCursorOverlay.panelOrigin(
            forCGPoint: CGPoint(x: 200, y: -400),
            primaryDisplayHeight: 1000,
            panelSize: AgentCursorView.canvasSize,
            hotspot: AgentCursorView.hotspot
        )
        check(
            aboveOrigin == CGPoint(x: 152, y: 1328),
            "AgentCursorOverlay.panelOrigin maps secondary display above primary CG (200,-400) to AppKit (152,1328), got \(aboveOrigin)"
        )

        // Headless AgentCursorOverlay updates pure data state without creating NSPanel.
        let headlessOverlay = AgentCursorOverlay(isHeadless: true)
        let resClick = headlessOverlay.apply(params: CursorStateParams(mode: .click, x: 320, y: 240, label: "Clicking Send"))
        check(resClick.visible && resClick.mode == .click, "Headless AgentCursorOverlay records visible click state")
        check(!headlessOverlay.hasCreatedPanel, "Headless AgentCursorOverlay creates ZERO NSPanels")
        headlessOverlay.transitionToThinkingIfVisible()
        check(headlessOverlay.snapshot.mode == .thinking, "transitionToThinkingIfVisible transitions visible cursor to .thinking")
        check(headlessOverlay.snapshot.label == "Clicking Send", "Thinking preserves the public intent")
        headlessOverlay.showAction(mode: .thinking, at: nil, label: "Sheets · Reading window")
        check(headlessOverlay.snapshot.cgPoint == nil, "An app chip never inherits the last pointer target")
        headlessOverlay.finishNormally()
        check(!headlessOverlay.snapshot.visible && !headlessOverlay.hasCreatedPanel,
              "Normal finish retires logical state without ordering a headless panel")
        headlessOverlay.showAction(mode: .pointer, at: CGPoint(x: 12, y: 34))
        headlessOverlay.hideImmediately()
        check(!headlessOverlay.snapshot.visible && headlessOverlay.snapshot.mode == .hidden, "hideImmediately clears visible cursor state")
        headlessOverlay.transitionToThinkingIfVisible()
        check(!headlessOverlay.snapshot.visible, "transitionToThinkingIfVisible NEVER pops up a hidden cursor")

        // R5: Queued present() dropped when hide() runs before main-queue execution.
        let queuedBlocks = HeadlessQueueBox()
        let renderedModes = HeadlessModesBox()
        let gatedOverlay = AgentCursorOverlay(
            isHeadless: true,
            mainDispatcher: { block in queuedBlocks.append(block) },
            presentationSinkForTesting: { mode, _ in renderedModes.append(mode) }
        )
        _ = gatedOverlay.present(mode: .click, cgPoint: CGPoint(x: 240, y: 180), label: "Click", ttlMs: 4_000)
        gatedOverlay.hide()
        queuedBlocks.drain()
        check(
            renderedModes.all().isEmpty && !gatedOverlay.snapshot.visible,
            "AgentCursorOverlay drops stale queued present() when hide() executes before main queue drains"
        )

        let fixture = CursorWindow(pid: 7, id: "42", bounds: CGRect(x: 0, y: 0, width: 800, height: 600))
        let anchor = CursorAnchor.resolve(pid: fixture.pid, frontmostPID: nil, windowID: fixture.id,
                                          windowBounds: fixture.bounds, point: CGPoint(x: 123, y: 45),
                                          windows: [fixture], scope: .app, onDisplay: { fixture.bounds.contains($0) })
        gatedOverlay.showAction(mode: .click, at: anchor?.point, label: "Selecting tab",
                                target: Target(appId: "test.example.Editor", windowId: fixture.id), anchor: anchor)
        check(gatedOverlay.snapshot.visible && queuedBlocks.count == 1 && renderedModes.all().isEmpty,
              "A mounted click is queued but not yet presented before release")
        gatedOverlay.finishNormally()
        queuedBlocks.drain()
        check(renderedModes.all().isEmpty && !gatedOverlay.snapshot.visible,
              "A normal release cannot authorize a queued but never presented click")
        gatedOverlay.afterReceipt { renderedModes.append(.thinking) }
        check(renderedModes.all() == [.thinking], "An unpainted action cannot delay a later read cue")

        // D4: AccessibilityEngine.resolveInsertionPoint prefers caret bounds over 800x600 field midpoint.
        let editorBounds = CGRect(x: 100, y: 100, width: 800, height: 600)
        let caretA = AccessibilityEngine.resolveInsertionPoint(
            caretBounds: CGRect(x: 140, y: 130, width: 0, height: 18),
            elementBounds: editorBounds
        )
        let caretB = AccessibilityEngine.resolveInsertionPoint(
            caretBounds: CGRect(x: 720, y: 540, width: 2, height: 18),
            elementBounds: editorBounds
        )
        let fallbackPt = AccessibilityEngine.resolveInsertionPoint(
            caretBounds: CGRect.zero,
            elementBounds: editorBounds
        )
        check(caretA == CGPoint(x: 140, y: 139), "AccessibilityEngine.resolveInsertionPoint uses 0-width caret midpoint (got \(String(describing: caretA)))")
        check(caretB == CGPoint(x: 721, y: 549) && caretA != caretB, "Two distinct carets inside 800x600 field produce distinct points")
        check(fallbackPt == CGPoint(x: 500, y: 400), "Empty caret rect falls back to 800x600 element midpoint")

        // Voice Lock live-mode Pill states & speech-reactive waveform bar. Read back the real
        // placeholder, waveform visibility/geometry/color, mic glyph and Stop visibility directly.
        let livePanel = PillPanel(contentRect: NSRect(x: -10_000, y: -10_000, width: 352, height: 40))
        let liveRow = PillRowView(frame: NSRect(x: 0, y: 0, width: 352, height: 40))
        liveRow.appearance = NSAppearance(named: .darkAqua)
        livePanel.contentView = liveRow
        liveRow.layoutSubtreeIfNeeded()
        func placeholder(_ view: PillRowView) -> String {
            view.inputField.placeholderAttributedString?.string ?? ""
        }
        func micValue(_ view: PillRowView) -> String {
            (view.micButton.accessibilityValue() as? String) ?? ""
        }
        let darkTokens = HUDPalette.tokens(for: NSAppearance(named: .darkAqua))

        liveRow.update(micState: .listening, taskState: .idle, partialSpeech: nil)
        liveRow.layoutSubtreeIfNeeded()
        check(
            liveRow.showsWaveform
                && !liveRow.waveformView.isHidden
                && placeholder(liveRow).isEmpty
                && liveRow.waveformView.currentCapsuleCount == 27
                && liveRow.waveformView.currentFillColor == darkTokens.hintInk
                && liveRow.micButton.currentSymbolName == "mic.fill"
                && !liveRow.waveformView.isDisplayLinkActive,
            "Listening state shows 27-capsule hintInk waveform with empty placeholder, mic.fill, and inactive offscreen displayLink (placeholder='\(placeholder(liveRow))', capsules=\(liveRow.waveformView.currentCapsuleCount))"
        )

        liveRow.update(micState: .speechDetected, taskState: .idle, partialSpeech: nil)
        liveRow.layoutSubtreeIfNeeded()
        check(
            liveRow.showsWaveform
                && !liveRow.waveformView.isHidden
                && placeholder(liveRow).isEmpty
                && liveRow.waveformView.currentCapsuleCount == 27
                && liveRow.waveformView.currentFillColor == darkTokens.liveInk
                && liveRow.micButton.currentSymbolName == "mic.fill"
                && !liveRow.waveformView.isDisplayLinkActive,
            "Speech detected with no partial text shows 27-capsule liveInk waveform, empty placeholder, and mic.fill (symbol='\(liveRow.micButton.currentSymbolName)')"
        )

        // Focusing the empty input field immediately hides the waveform; resignEmptyInputFocusForVoice restores it.
        check(
            livePanel.makeFirstResponder(liveRow.inputField)
                && !livePanel.isVisible
                && liveRow.inputField.currentEditor() != nil
                && !liveRow.showsWaveform
                && liveRow.waveformView.isHidden
                && !liveRow.waveformView.isDisplayLinkActive,
            "Focusing inputField while listening immediately attaches field editor offscreen and hides waveform"
        )
        liveRow.resignEmptyInputFocusForVoice()
        check(
            liveRow.inputField.currentEditor() == nil && liveRow.showsWaveform && !liveRow.waveformView.isHidden,
            "resignEmptyInputFocusForVoice detaches empty field editor and restores waveform"
        )

        // Non-empty draft hides waveform cleanly even while listening.
        liveRow.inputField.stringValue = "Open Numbers"
        liveRow.applyState()
        check(
            !liveRow.showsWaveform && liveRow.waveformView.isHidden && !liveRow.waveformView.isDisplayLinkActive,
            "Non-empty draft hides waveform while listening"
        )
        liveRow.inputField.stringValue = ""
        liveRow.applyState()
        check(liveRow.showsWaveform && !liveRow.waveformView.isHidden, "Clearing draft while listening restores waveform")

        // Partial speech, cues, busy task states, off/muted, and compact mode all hide waveform & stop displayLink.
        liveRow.update(micState: .speechDetected, taskState: .idle, partialSpeech: "Open Numbers")
        check(
            !liveRow.showsWaveform && liveRow.waveformView.isHidden && placeholder(liveRow) == "Open Numbers"
                && !liveRow.waveformView.isDisplayLinkActive,
            "Partial speech hides waveform and renders live transcript"
        )
        liveRow.update(micState: .listening, taskState: .idle, partialSpeech: nil, liveCue: .verifying)
        check(
            liveRow.showsWaveform
                && !liveRow.waveformView.isHidden
                && liveRow.waveformView.isProcessing
                && !liveRow.waveformView.isDisplayLinkActive
                && placeholder(liveRow).isEmpty
                && placeholder(liveRow) != L10n.t("pill.placeholder.verifying")
                && micValue(liveRow) == L10n.t("pill.mic.a11y_verifying"),
            "Verifying cue renders processing waveform motif with no literal checking text and preserves VoiceOver verifying value"
        )
        // Focusing inputField during .verifying still allows typing immediately without showing "Checking your voice…".
        check(
            livePanel.makeFirstResponder(liveRow.inputField)
                && !liveRow.showsWaveform
                && liveRow.waveformView.isHidden
                && placeholder(liveRow) != L10n.t("pill.placeholder.verifying"),
            "Focusing inputField while verifying switches cleanly to typing without displaying literal checking text"
        )
        liveRow.resignEmptyInputFocusForVoice()
        check(
            liveRow.showsWaveform && liveRow.waveformView.isProcessing,
            "Resigning empty focus during verifying restores processing waveform"
        )
        liveRow.update(micState: .listening, taskState: .idle, partialSpeech: nil, liveCue: .reconnecting)
        check(
            !liveRow.showsWaveform && liveRow.waveformView.isHidden
                && !liveRow.waveformView.isDisplayLinkActive
                && placeholder(liveRow) == L10n.t("pill.placeholder.reconnecting")
                && micValue(liveRow) == L10n.t("pill.mic.a11y_reconnecting"),
            "Reconnecting cue hides waveform and shows its own hint and VoiceOver value"
        )
        liveRow.update(micState: .off, taskState: .idle, partialSpeech: nil, liveCue: .reconnecting)
        check(
            !liveRow.showsWaveform && liveRow.waveformView.isHidden
                && !liveRow.waveformView.isDisplayLinkActive
                && placeholder(liveRow) == L10n.t("pill.placeholder.idle")
                && micValue(liveRow) == L10n.t("pill.mic.a11y_off"),
            "A live cue never survives the microphone closing and waveform stays hidden"
        )
        liveRow.update(micState: .muted, taskState: .idle, partialSpeech: nil)
        check(
            !liveRow.showsWaveform && liveRow.waveformView.isHidden && !liveRow.waveformView.isDisplayLinkActive,
            "Muted mic hides waveform and keeps displayLink inactive"
        )
        liveRow.update(micState: .starting, taskState: .idle)
        check(placeholder(liveRow) == L10n.t("pill.placeholder.starting") && !liveRow.showsWaveform
            && micValue(liveRow) == L10n.t("pill.mic.a11y_starting") && liveRow.micButton.currentSymbolName == "mic.slash",
            "Unclaimed press shows cancellable startup, never a live microphone")
        liveRow.update(micState: .listening, taskState: .idle, liveCue: .retry)
        check(placeholder(liveRow) == L10n.t("pill.placeholder.retry") && !liveRow.showsWaveform,
              "A refused command gets a neutral retry hint, never a transcript")
        liveRow.update(micState: .listening, taskState: .thinking(step: nil), liveCue: .verifying)
        check(placeholder(liveRow) == L10n.t("pill.placeholder.steer") && micValue(liveRow) == L10n.t("pill.mic.a11y_listening"),
              "A subsequent check cannot obscure working or replace its VoiceOver cue")
        liveRow.update(micState: .listening, taskState: .thinking(step: L10n.t("card.status.sending")), partialSpeech: nil)
        liveRow.layoutSubtreeIfNeeded()
        check(
            !liveRow.stopButton.isHidden
                && !liveRow.showsWaveform
                && liveRow.waveformView.isHidden
                && !liveRow.waveformView.isDisplayLinkActive
                && placeholder(liveRow) == L10n.t("pill.placeholder.steer")
                && micValue(liveRow) == L10n.t("pill.mic.a11y_listening")
                && PillWaveformGeometry(laneWidth: liveRow.waveformView.bounds.width).capsuleCount == 23,
            "Working after an admitted transcript shows Stop (192pt lane -> 23-capsule geometry), hides waveform, shows steer hint, and keeps truthful listening mic"
        )
        let controls = liveRow.subviews.compactMap { $0 as? PillIconButton }.filter { !$0.isHidden }
        check(controls.count == 3 && controls.allSatisfy { button in
            let center = NSPoint(x: button.frame.midX, y: button.frame.midY)
            return button.acceptsFirstMouse(for: nil) && liveRow.hitTest(center) === button
        }, "Working pill has three separately hittable first-click controls: stop, microphone and close (actual: \(controls.count))")
        var clicks: [String] = []
        liveRow.onEscape = { clicks.append("close") }
        liveRow.onToggleMic = { clicks.append("mic") }
        liveRow.onStop = { clicks.append("stop") }
        liveRow.micButton.performClick(nil)
        liveRow.stopButton.performClick(nil)
        liveRow.closeButton.performClick(nil)
        check(clicks == ["mic", "stop", "close"] && liveRow.closeButton.accessibilityLabel() == L10n.t("pill.close"),
              "First clicks route separate microphone, stop and close actions")
        liveRow.update(micState: .listening, taskState: .speaking, partialSpeech: nil)
        check(
            !liveRow.showsWaveform && liveRow.waveformView.isHidden
                && !liveRow.waveformView.isDisplayLinkActive
                && placeholder(liveRow) == L10n.t("pill.placeholder.steer"),
            "Speaking state hides waveform and shows steer hint"
        )
        // Preview override keeps displayLink inactive.
        liveRow.update(micState: .speechDetected, taskState: .idle, partialSpeech: nil)
        liveRow.waveformView.setPreview(level: 0.75, phase: 0.3, reducedMotion: false)
        check(
            !liveRow.waveformView.isDisplayLinkActive,
            "Preview override keeps CADisplayLink strictly inactive"
        )
        liveRow.waveformView.setPreview(level: nil, phase: nil, reducedMotion: false)
        // Every code main can send must resolve to a real sentence: a missing key renders its own name.
        let cached = PillWindowController()
        cached.prewarmOffscreen()
        if let row = cached.inputField?.superview as? PillRowView {
            cached.updateState(source: .directUI, micState: .listening, taskState: .idle)
            cached.setLiveCue(source: .directUI, .verifying)
            check(
                row.showsWaveform
                    && !row.waveformView.isHidden
                    && row.waveformView.isProcessing
                    && placeholder(row).isEmpty,
                "Offscreen controller entered processing waveform without literal checking text"
            )
            cached.updateState(source: .directUI, micState: .listening, taskState: .thinking(step: nil))
            cached.setLiveCue(source: .directUI, .verifying)
            cached.updateState(source: .directUI, micState: .listening, taskState: .idle)
            check(row.showsWaveform && !row.waveformView.isProcessing && placeholder(row).isEmpty, "Checking cannot return when a working turn settles")
            cached.setLiveCue(source: .directUI, .retry)
            cached.updateState(source: .directUI, micState: .speechDetected, taskState: .idle)
            check(row.showsWaveform && placeholder(row).isEmpty, "Speech clears retry without disclosing words")
            cached.onEscape = { [weak cached] in cached?.hide(source: .directUI) }
            for mic in [MicCaptureState.starting, .listening, .speechDetected, .muted, .off] {
                cached.updateState(source: .directUI, micState: mic, taskState: .thinking(step: nil))
                row.inputField.stringValue = "synthetic draft"
                cached.setSendingDraft(true)
                cached.setFinalizedUserLine(source: .directUI, "synthetic request")
                row.closeButton.performClick(nil)
                check(!cached.isVisible && row.currentDraft().isEmpty && !row.showsWaveform && row.stopButton.isHidden
                    && placeholder(row) == L10n.t("pill.placeholder.idle") && micValue(row) == L10n.t("pill.mic.a11y_off"),
                    "Close resets cached pill for a clean summon from \(mic)")
            }
        } else {
            check(false, "Offscreen controller has its real row")
        }

        // The card truncates at three body lines, and `computeHeight` clamps to that cap, so it
        // cannot tell "fits" from "cut off". Measure the unclamped wrap independently instead.
        let cardBodyFont = NSFont.systemFont(ofSize: 14, weight: .regular)
        let cardLineHeight = NSLayoutManager().defaultLineHeight(for: cardBodyFont)
        func unclampedCardLines(_ text: String) -> Int {
            let rect = (text as NSString).boundingRect(
                with: NSSize(
                    width: 352 - ResponseCardContentView.horizontalInset * 2,
                    height: .greatestFiniteMagnitude
                ),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                attributes: [.font: cardBodyFont]
            )
            return Int((rect.height / cardLineHeight).rounded())
        }
        for code in VoiceLockHUDCopy.endedCodes + ["some_future_code"] {
            let key = VoiceLockHUDCopy.endedKey(forCode: code)
            let text = L10n.t(key)
            let lines = unclampedCardLines(text)
            check(text != key && !text.isEmpty, "Ended code '\(code)' resolves to localized copy (\(key))")
            check(lines <= 3, "Ended copy for '\(code)' wraps to \(lines) line(s), within the card's 3-line cap")
        }
        for code in ["approval_pending", "admission_failed"] {
            let key = VoiceLockHUDCopy.refusedKey(forCode: code)
            let text = L10n.t(key)
            check(text != key && unclampedCardLines(text) <= 3, "Refused code '\(code)' resolves to localized copy within 3 lines (\(key))")
        }

        // 5. Wave B: Compact 40×40 mic geometry, 352 pt ResponseCard width preservation, finalized user line,
        //    overflow exit cue, and 8-locale parity for HUD control and feedback keys.
        let fullSample = NSRect(x: 544, y: 820, width: 352, height: 40)
        let compactSample = PillWindowController.computeCompactMicFrame(from: fullSample, backingScale: 2.0)
        check(
            compactSample.width == 40 && compactSample.height == 40 && abs(compactSample.midX - fullSample.midX) <= 0.5,
            "Compact mic frame is 40×40 centered at exact midpoint of full pill (\(compactSample))"
        )
        let cardUnderCompact = ResponseCardController.computeCardFrame(
            pillFrame: compactSample,
            visibleFrame: NSRect(x: 0, y: 0, width: 1440, height: 875),
            backingScale: 2.0,
            text: "Done updating your slides.",
            step: nil,
            speaking: false
        )
        check(
            cardUnderCompact.width == 352 && abs(cardUnderCompact.midX - compactSample.midX) <= 0.5,
            "ResponseCard stays full 352pt centered under 40×40 compact mic (got \(cardUnderCompact))"
        )
        check(
            abs((compactSample.origin.y - cardUnderCompact.maxY) - ResponseCardController.gapBelowPill) <= 0.5,
            "ResponseCard maintains exact 8pt gap below 40×40 compact mic"
        )

        let compactRow = PillRowView(frame: NSRect(x: 0, y: 0, width: 40, height: 40))
        compactRow.setCompactMicMode(true)
        compactRow.update(micState: .muted, taskState: .idle)
        compactRow.layoutSubtreeIfNeeded()
        check(
            compactRow.micButton.frame == NSRect(x: 4, y: 4, width: 32, height: 32)
                && micValue(compactRow) == L10n.t("pill.mic.a11y_muted")
                && !compactRow.showsWaveform
                && compactRow.waveformView.isHidden
                && !compactRow.waveformView.isDisplayLinkActive,
            "Compact mic row positions 32×32 micButton at (4,4) with muted accessibility value and hidden waveform"
        )
        var toggles = 0
        compactRow.onToggleMic = { toggles += 1 }
        compactRow.micButton.performClick(nil)
        check(toggles == 1 && compactRow.closeButton.isHidden && compactRow.micButton.acceptsFirstMouse(for: nil),
              "Compact mic toggles directly on first click without expanding or closing")
        compactRow.update(micState: .listening, taskState: .idle)
        check(
            !compactRow.showsWaveform && compactRow.waveformView.isHidden && !compactRow.waveformView.isDisplayLinkActive,
            "Compact mic row while listening keeps waveform hidden and displayLink inactive"
        )

        let userLineRow = PillRowView(frame: NSRect(x: 0, y: 0, width: 352, height: 40))
        userLineRow.setFinalizedUserLine("Export the Q4 report")
        userLineRow.update(micState: .listening, taskState: .thinking(step: L10n.t("card.status.thinking")))
        check(
            placeholder(userLineRow) == L10n.f("pill.placeholder.user", "Export the Q4 report"),
            "Finalized user line persists across generic update() calls as 'You: …'"
        )
        userLineRow.setFinalizedUserLine(nil)
        check(
            placeholder(userLineRow) == L10n.t("pill.placeholder.steer"),
            "Clearing finalized user line restores steer placeholder"
        )

        let longAnswer = String(repeating: "This answer intentionally spans more than three wrapped lines inside the 352 point response card so overflow detection triggers cleanly. ", count: 3)
        let overflowCheck = ResponseCardContentView.effectiveStepForDisplay(width: 352, text: longAnswer, step: nil, speaking: false)
        check(
            overflowCheck.overflowed && overflowCheck.step == L10n.t("card.status.full_answer"),
            "Overflowing >3-line answer adds localized 'Open Local Operator to read the full answer.' cue"
        )

        let waveBKeys = [
            "card.status.thinking",
            "card.status.steering",
            "card.status.full_answer",
            "pill.placeholder.user",
            "pill.input.a11y_user",
            "pill.mic.a11y_continuous",
            "pill.mic.a11y_muted",
            "pill.close",
            "pill.placeholder.starting",
            "pill.mic.a11y_starting",
            "pill.placeholder.retry",
            "voice_lock.ended.microphone_unavailable",
            "voice_lock.ended.startup_failed",
        ]
        for locale in ["en", "es", "fr", "hi", "ru", "ur", "vi", "zh-Hans"] {
            for key in waveBKeys {
                let val = L10n.t(key, localeIdentifier: locale)
                check(val != key && !val.isEmpty, "Locale '\(locale)' defines '\(key)'")
            }
        }

        return failures.isEmpty
    }

    private final class HeadlessQueueBox: @unchecked Sendable {
        private let lock = NSLock()
        private var blocks: [@Sendable () -> Void] = []
        var count: Int { lock.withLock { blocks.count } }
        func append(_ block: @escaping @Sendable () -> Void) {
            lock.withLock { blocks.append(block) }
        }
        func drain() {
            let pending = lock.withLock {
                let copy = blocks
                blocks.removeAll()
                return copy
            }
            for block in pending { block() }
        }
    }

    private final class HeadlessModesBox: @unchecked Sendable {
        private let lock = NSLock()
        private var modes: [CursorMode] = []
        func append(_ mode: CursorMode) {
            lock.withLock { modes.append(mode) }
        }
        func all() -> [CursorMode] {
            lock.withLock { modes }
        }
    }

    private enum BackdropStyle {
        case dark
        case light
        case busy
    }

    private static func renderPillSnapshot(
        to dir: URL,
        filename: String,
        appearance name: NSAppearance.Name,
        backdrop: BackdropStyle,
        micState: MicCaptureState,
        taskState: PillTaskState,
        partialSpeech: String?,
        draft: String?,
        rtl: Bool = false,
        liveCue: PillLiveCue? = nil,
        finalizedUserLine: String? = nil,
        waveformPreview: (level: CGFloat, phase: CGFloat, reducedMotion: Bool)? = nil,
        processingPreview: Bool? = nil,
        description: String
    ) throws -> RenderedArtifact {
        let canvasSize = NSSize(width: 432, height: 120)
        let appearance = NSAppearance(named: name) ?? NSAppearance(named: .darkAqua)!
        let pillRect = NSRect(x: 40, y: 40, width: 352, height: 40)

        let png = try renderCanvas(size: canvasSize, scale: 2, appearance: appearance, backdrop: backdrop) { container in
            let cardBg = makeSurfaceContainer(frame: pillRect, cornerRadius: 20, appearance: appearance)
            let row = PillRowView(frame: NSRect(origin: .zero, size: pillRect.size))
            row.appearance = appearance
            if rtl {
                row.userInterfaceLayoutDirection = .rightToLeft
            }
            if let draft {
                row.inputField.stringValue = draft
            }
            row.setFinalizedUserLine(finalizedUserLine)
            row.update(micState: micState, taskState: taskState, partialSpeech: partialSpeech, liveCue: liveCue)
            if let preview = waveformPreview {
                row.waveformView.setPreview(
                    level: preview.level,
                    phase: preview.phase,
                    reducedMotion: preview.reducedMotion,
                    processing: processingPreview
                )
            }
            row.layoutSubtreeIfNeeded()
            cardBg.addSubview(row)
            container.addSubview(cardBg)
        }

        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(canvasSize.width),
            logicalHeight: Int(canvasSize.height),
            pixelWidth: Int(canvasSize.width) * 2,
            pixelHeight: Int(canvasSize.height) * 2,
            scale: 2,
            description: description
        )
    }

    private static func renderCompactMicSnapshot(
        to dir: URL,
        filename: String,
        appearance name: NSAppearance.Name,
        backdrop: BackdropStyle,
        micState: MicCaptureState,
        description: String
    ) throws -> RenderedArtifact {
        let canvasSize = NSSize(width: 160, height: 120)
        let appearance = NSAppearance(named: name) ?? NSAppearance(named: .darkAqua)!
        let pillRect = NSRect(x: 60, y: 40, width: 40, height: 40)

        let png = try renderCanvas(size: canvasSize, scale: 2, appearance: appearance, backdrop: backdrop) { container in
            let surface = makeSurfaceContainer(frame: pillRect, cornerRadius: 20, appearance: appearance)
            let row = PillRowView(frame: NSRect(origin: .zero, size: pillRect.size))
            row.appearance = appearance
            row.setCompactMicMode(true)
            row.update(micState: micState, taskState: .idle)
            row.layoutSubtreeIfNeeded()
            surface.addSubview(row)
            container.addSubview(surface)
        }

        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(canvasSize.width),
            logicalHeight: Int(canvasSize.height),
            pixelWidth: Int(canvasSize.width) * 2,
            pixelHeight: Int(canvasSize.height) * 2,
            scale: 2,
            description: description
        )
    }

    private static func renderCompactMicAndCardSnapshot(
        to dir: URL,
        filename: String,
        appearance name: NSAppearance.Name,
        backdrop: BackdropStyle,
        micState: MicCaptureState,
        cardText: String,
        cardStep: String?,
        description: String
    ) throws -> RenderedArtifact {
        let cardHeight = ResponseCardContentView.computeHeight(
            width: 352,
            text: cardText,
            step: cardStep,
            speaking: false
        )
        let canvasHeight = 40 + 40 + 8 + cardHeight + 40
        let canvasSize = NSSize(width: 432, height: canvasHeight)
        let appearance = NSAppearance(named: name) ?? NSAppearance(named: .darkAqua)!

        // Flipped canvas: 40×40 compact mic centered horizontally at x=(432-40)/2=196, y=40;
        // 8pt gap; full 352pt card centered at x=40, y=88.
        let compactRect = NSRect(x: 196, y: 40, width: 40, height: 40)
        let cardRect = NSRect(x: 40, y: 40 + 40 + 8, width: 352, height: cardHeight)

        let png = try renderCanvas(size: canvasSize, scale: 2, appearance: appearance, backdrop: backdrop) { container in
            let surface = makeSurfaceContainer(frame: compactRect, cornerRadius: 20, appearance: appearance)
            let row = PillRowView(frame: NSRect(origin: .zero, size: compactRect.size))
            row.appearance = appearance
            row.setCompactMicMode(true)
            row.update(micState: micState, taskState: .idle)
            row.layoutSubtreeIfNeeded()
            surface.addSubview(row)
            container.addSubview(surface)

            let cardView = ResponseCardContentView(frame: cardRect, forceOpaque: false)
            cardView.appearance = appearance
            cardView.configure(text: cardText, step: cardStep, speaking: false, forceOpaque: false)
            container.addSubview(cardView)
        }

        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(canvasSize.width),
            logicalHeight: Int(canvasSize.height),
            pixelWidth: Int(canvasSize.width) * 2,
            pixelHeight: Int(canvasSize.height) * 2,
            scale: 2,
            description: description
        )
    }

    private static func renderPillAndCardSnapshot(
        to dir: URL,
        filename: String,
        appearance name: NSAppearance.Name,
        backdrop: BackdropStyle,
        micState: MicCaptureState,
        taskState: PillTaskState,
        cardText: String,
        cardStep: String?,
        speaking: Bool,
        rtl: Bool = false,
        finalizedUserLine: String? = nil,
        description: String
    ) throws -> RenderedArtifact {
        let cardHeight = ResponseCardContentView.computeHeight(
            width: 352,
            text: cardText,
            step: cardStep,
            speaking: speaking
        )
        let canvasHeight = 40 + 40 + 8 + cardHeight + 40
        let canvasSize = NSSize(width: 432, height: canvasHeight)
        let appearance = NSAppearance(named: name) ?? NSAppearance(named: .darkAqua)!

        // Flipped canvas: pill at y=40, 8pt gap, card at y=88.
        let pillRect = NSRect(x: 40, y: 40, width: 352, height: 40)
        let cardRect = NSRect(x: 40, y: 40 + 40 + 8, width: 352, height: cardHeight)

        let png = try renderCanvas(size: canvasSize, scale: 2, appearance: appearance, backdrop: backdrop) { container in
            let pillSurface = makeSurfaceContainer(frame: pillRect, cornerRadius: 20, appearance: appearance)
            let row = PillRowView(frame: NSRect(origin: .zero, size: pillRect.size))
            row.appearance = appearance
            if rtl {
                row.userInterfaceLayoutDirection = .rightToLeft
            }
            row.setFinalizedUserLine(finalizedUserLine)
            row.update(micState: micState, taskState: taskState, partialSpeech: nil)
            row.layoutSubtreeIfNeeded()
            pillSurface.addSubview(row)
            container.addSubview(pillSurface)

            let cardView = ResponseCardContentView(frame: cardRect, forceOpaque: false)
            cardView.appearance = appearance
            if rtl {
                cardView.userInterfaceLayoutDirection = .rightToLeft
            }
            cardView.configure(text: cardText, step: cardStep, speaking: speaking, forceOpaque: false)
            container.addSubview(cardView)
        }

        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(canvasSize.width),
            logicalHeight: Int(canvasSize.height),
            pixelWidth: Int(canvasSize.width) * 2,
            pixelHeight: Int(canvasSize.height) * 2,
            scale: 2,
            description: description
        )
    }

    /// NSAlert lays out its native content without running a modal session or
    /// ordering its window. This is the sheet content, not a simulated consent dialog.
    private static func renderRepairConfirmation(
        to dir: URL, appearance name: NSAppearance.Name, suffix: String
    ) throws -> RenderedArtifact {
        let alert = RepairConfirmation.makeAlert()
        let appearance = NSAppearance(named: name)!
        alert.window.appearance = appearance
        alert.layout()
        guard !alert.window.isVisible, let content = alert.window.contentView else {
            throw NSError(domain: "QASnapshotRenderer", code: 3)
        }
        let size = content.bounds.size
        // An unpresented sheet has no compositor behind its transparent text layers.
        let png = try renderOffscreenView(size: size, scale: 2, appearance: appearance, background: .windowBackgroundColor) { content }
        let filename = "onboarding-repair-confirm-\(suffix).png"
        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(filename: filename, logicalWidth: Int(size.width), logicalHeight: Int(size.height),
                                pixelWidth: Int(size.width) * 2, pixelHeight: Int(size.height) * 2,
                                scale: 2, description: "Unpresented repair confirmation (\(suffix))")
    }

    private static func renderOnboardingSnapshot(
        to dir: URL,
        filename: String,
        appearance name: NSAppearance.Name,
        backdrop: BackdropStyle,
        step: OnboardingStep,
        state: OnboardingStepDisplayState,
        showArrow: Bool,
        rtl: Bool = false,
        repairPhase: AccessibilityRepair.Phase? = nil,
        description: String
    ) throws -> RenderedArtifact {
        let appearance = NSAppearance(named: name) ?? NSAppearance(named: .darkAqua)!
        let content = SystemSettingsAccessoryContentView(frame: NSRect(x: 0, y: 0, width: 304, height: 244))
        content.appearance = appearance
        if rtl {
            content.userInterfaceLayoutDirection = .rightToLeft
            content.dragTile.userInterfaceLayoutDirection = .rightToLeft
        }
        content.repairPhase = repairPhase
        let height = content.configure(step: step, state: state)
        content.frame = NSRect(x: 0, y: 0, width: 304, height: height)

        // Include simulated System Settings edge on the left + 24pt gap (with 16×16 guide arrow) + 304×height accessory panel.
        let canvasSize = NSSize(width: 440, height: max(324, height + 80))
        let settingsMockRect = NSRect(x: 24, y: 24, width: 64, height: canvasSize.height - 48)
        let arrowRect = NSRect(x: 88 + 4, y: 40 + 96 + 24, width: 16, height: 16) // Centered in 24pt gap beside drag tile
        let panelRect = NSRect(x: 88 + 24, y: 40, width: 304, height: height)

        let png = try renderCanvas(size: canvasSize, scale: 2, appearance: appearance, backdrop: backdrop) { container in
            // Subtle mock edge of System Settings window so the 24pt gap and arrow alignment are visible.
            let settingsMock = MockSettingsEdgeView(frame: settingsMockRect, isDark: name == .darkAqua)
            container.addSubview(settingsMock)

            if showArrow {
                let arrow = PermissionGuideArrowView(frame: arrowRect)
                arrow.appearance = appearance
                arrow.configure(direction: .left)
                container.addSubview(arrow)
            }

            let panelSurface = makeSurfaceContainer(frame: panelRect, cornerRadius: 16, appearance: appearance)
            content.frame = NSRect(origin: .zero, size: panelRect.size)
            content.layoutSubtreeIfNeeded()
            panelSurface.addSubview(content)
            container.addSubview(panelSurface)
        }

        try png.write(to: dir.appendingPathComponent(filename), options: .atomic)
        return RenderedArtifact(
            filename: filename,
            logicalWidth: Int(canvasSize.width),
            logicalHeight: Int(canvasSize.height),
            pixelWidth: Int(canvasSize.width) * 2,
            pixelHeight: Int(canvasSize.height) * 2,
            scale: 2,
            description: description
        )
    }

    private static func makeSurfaceContainer(
        frame: NSRect,
        cornerRadius: CGFloat,
        appearance: NSAppearance
    ) -> NSView {
        // Offscreen bitmap captures cannot sample the live desktop compositor behind NSVisualEffectView/NSGlassEffectView,
        // so we render a frosted translucent surface matching the exact spec solid/glass tokens + 1px inner hairline.
        let view = FrostedOffscreenSurfaceView(frame: frame, cornerRadius: cornerRadius, appearance: appearance)
        view.appearance = appearance
        return view
    }

    private static func renderCanvas(
        size: NSSize,
        scale: Int,
        appearance: NSAppearance,
        backdrop: BackdropStyle,
        build: (NSView) -> Void
    ) throws -> Data {
        let root = FlippedBackdropView(frame: NSRect(origin: .zero, size: size), backdrop: backdrop)
        root.appearance = appearance
        build(root)
        root.layoutSubtreeIfNeeded()

        let pixelW = Int(size.width) * scale
        let pixelH = Int(size.height) * scale
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: pixelW,
            pixelsHigh: pixelH,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .calibratedRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            throw NSError(domain: "QASnapshotRenderer", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to create bitmap rep"])
        }
        rep.size = size

        appearance.performAsCurrentDrawingAppearance {
            NSGraphicsContext.saveGraphicsState()
            if let ctx = NSGraphicsContext(bitmapImageRep: rep) {
                NSGraphicsContext.current = ctx
                ctx.imageInterpolation = .high
                root.displayIgnoringOpacity(root.bounds, in: ctx)
            }
            NSGraphicsContext.restoreGraphicsState()
        }

        guard let pngData = rep.representation(using: .png, properties: [:]) else {
            throw NSError(domain: "QASnapshotRenderer", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode PNG"])
        }
        return pngData
    }

    // MARK: - Offscreen Drawing Helpers

    private final class FlippedBackdropView: NSView {
        private let backdrop: BackdropStyle
        override var isFlipped: Bool { true }

        init(frame: NSRect, backdrop: BackdropStyle) {
            self.backdrop = backdrop
            super.init(frame: frame)
            wantsLayer = false
        }

        required init?(coder: NSCoder) { fatalError() }

        override func draw(_ dirtyRect: NSRect) {
            switch backdrop {
            case .dark:
                let grad = NSGradient(
                    starting: HUDPalette.hex(0x0E1117),
                    ending: HUDPalette.hex(0x1B2230)
                )
                grad?.draw(in: bounds, angle: 135)
            case .light:
                let grad = NSGradient(
                    starting: HUDPalette.hex(0xF8FAFC),
                    ending: HUDPalette.hex(0xDFE6F0)
                )
                grad?.draw(in: bounds, angle: 135)
            case .busy:
                // High-contrast checkerboard / diagonal stripes to stress-test card contrast.
                let stripeW: CGFloat = 24
                var x: CGFloat = 0
                var toggle = false
                while x < bounds.width {
                    (toggle ? HUDPalette.hex(0xFFFFFF) : HUDPalette.hex(0x1E293B)).setFill()
                    NSRect(x: x, y: 0, width: stripeW, height: bounds.height).fill()
                    x += stripeW
                    toggle.toggle()
                }
            }
        }
    }

    private final class FrostedOffscreenSurfaceView: NSView {
        private let cornerRadius: CGFloat
        private let tokens: HUDPalette.AppearanceTokens
        override var isFlipped: Bool { true }

        init(frame: NSRect, cornerRadius: CGFloat, appearance: NSAppearance) {
            self.cornerRadius = cornerRadius
            self.tokens = HUDPalette.tokens(for: appearance)
            super.init(frame: frame)
            wantsLayer = false
        }

        required init?(coder: NSCoder) { fatalError() }

        override func draw(_ dirtyRect: NSRect) {
            NSGraphicsContext.saveGraphicsState()
            let shadow = NSShadow()
            shadow.shadowColor = NSColor.black.withAlphaComponent(tokens.isDark ? 0.42 : 0.16)
            shadow.shadowOffset = NSSize(width: 0, height: -4)
            shadow.shadowBlurRadius = 14
            shadow.set()

            let path = NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius)
            tokens.solidGround.withAlphaComponent(tokens.isDark ? 0.84 : 0.88).setFill()
            path.fill()
            NSGraphicsContext.restoreGraphicsState()

            // Specular inner hairline (1 physical px = 0.5pt at 2x).
            let inset: CGFloat = 0.25
            let border = NSBezierPath(
                roundedRect: bounds.insetBy(dx: inset, dy: inset),
                xRadius: cornerRadius - inset,
                yRadius: cornerRadius - inset
            )
            border.lineWidth = 0.5
            tokens.pillInnerHairline.setStroke()
            border.stroke()
        }
    }

    private final class MockSettingsEdgeView: NSView {
        private let isDark: Bool
        override var isFlipped: Bool { true }

        init(frame: NSRect, isDark: Bool) {
            self.isDark = isDark
            super.init(frame: frame)
        }

        required init?(coder: NSCoder) { fatalError() }

        override func draw(_ dirtyRect: NSRect) {
            let path = NSBezierPath(roundedRect: bounds, xRadius: 12, yRadius: 12)
            (isDark ? HUDPalette.hex(0x23262D) : HUDPalette.hex(0xFFFFFF)).setFill()
            path.fill()
            (isDark ? HUDPalette.hex(0xFFFFFF, alpha: 0.12) : HUDPalette.hex(0x000000, alpha: 0.10)).setStroke()
            path.lineWidth = 1
            path.stroke()

            let label = "System\nSettings" as NSString
            let style = NSMutableParagraphStyle()
            style.alignment = .center
            label.draw(
                in: NSRect(x: 4, y: bounds.height / 2 - 16, width: bounds.width - 8, height: 32),
                withAttributes: [
                    .font: NSFont.systemFont(ofSize: 10, weight: .medium),
                    .foregroundColor: isDark ? HUDPalette.hex(0x9BA1AE) : HUDPalette.hex(0x646A76),
                    .paragraphStyle: style,
                ]
            )
        }
    }

    private final class CursorSheetRootView: NSView {
        override var isFlipped: Bool { true }

        override func draw(_ dirtyRect: NSRect) {
            HUDPalette.hex(0x0B0E14).setFill()
            bounds.fill()

            let title = "Local Operator — Agent Cursor Overlay States (2× Retina · Dark & Light Backdrops)" as NSString
            title.draw(
                at: NSPoint(x: 20, y: 18),
                withAttributes: [
                    .font: NSFont.systemFont(ofSize: 14, weight: .semibold),
                    .foregroundColor: HUDPalette.hex(0xF1F5F9),
                ]
            )
            let subtitle = "Click-through NSPanel · sharingType = .none (excluded from screenshots) · CoreGraphics vector paths" as NSString
            subtitle.draw(
                at: NSPoint(x: 20, y: 38),
                withAttributes: [
                    .font: NSFont.systemFont(ofSize: 10.5, weight: .regular),
                    .foregroundColor: HUDPalette.hex(0x94A3B8),
                ]
            )
        }
    }

    private final class CursorDualTileView: NSView {
        private let title: String
        private let mode: CursorMode
        private let label: String?
        private let progress: CGFloat
        private let secondaryClick: Bool
        private let rippleCount: Int
        private let location: CursorLocation
        override var isFlipped: Bool { true }

        init(frame: NSRect, title: String, mode: CursorMode, label: String?, progress: CGFloat,
             secondaryClick: Bool = false, rippleCount: Int = 1,
             location: CursorLocation = .standard) {
            self.title = title
            self.mode = mode
            self.label = label
            self.progress = progress
            self.secondaryClick = secondaryClick
            self.rippleCount = rippleCount
            self.location = location
            super.init(frame: frame)
            wantsLayer = false
            buildCursorSubviews()
        }

        required init?(coder: NSCoder) { fatalError() }

        private func target(in screen: CGRect) -> CGPoint? {
            switch location {
            case .standard: return CGPoint(x: min(56, screen.width * 0.26), y: screen.height * 0.46)
            case .position(let point): return point
            }
        }

        private func buildCursorSubviews() {
            let headerH: CGFloat = 26
            let screen = CGRect(x: 0, y: 0, width: bounds.width / 2, height: bounds.height - headerH)
            let point = target(in: screen)
            let anchor = point ?? CGPoint(x: screen.midX, y: screen.midY - 11)
            for x in [0, screen.width] {
                let cursor = AgentCursorView(frame: NSRect(origin: .zero, size: AgentCursorView.canvasSize))
                cursor.configure(
                    mode: mode,
                    label: label,
                    animationProgress: progress,
                    at: point,
                    in: screen,
                    secondaryClick: secondaryClick,
                    rippleCount: rippleCount
                )
                cursor.setFrameOrigin(CGPoint(x: x + anchor.x - cursor.canvasHotspot.x,
                                             y: headerH + anchor.y - cursor.canvasHotspot.y))
                addSubview(cursor)
            }
        }

        override func draw(_ dirtyRect: NSRect) {
            let corner: CGFloat = 12
            let clipPath = NSBezierPath(roundedRect: bounds, xRadius: corner, yRadius: corner)
            NSGraphicsContext.saveGraphicsState()
            clipPath.addClip()

            let headerH: CGFloat = 26
            let halfW = bounds.width / 2.0
            let bodyH = bounds.height - headerH

            // Header bar
            HUDPalette.hex(0x161B26).setFill()
            NSRect(x: 0, y: 0, width: bounds.width, height: headerH).fill()

            // Left dark backdrop swatch
            let darkRect = NSRect(x: 0, y: headerH, width: halfW, height: bodyH)
            NSGradient(starting: HUDPalette.hex(0x0E1117), ending: HUDPalette.hex(0x1C2333))?
                .draw(in: darkRect, angle: 135)

            // Right light backdrop swatch
            let lightRect = NSRect(x: halfW, y: headerH, width: halfW, height: bodyH)
            NSGradient(starting: HUDPalette.hex(0xFFFFFF), ending: HUDPalette.hex(0xE2E8F0))?
                .draw(in: lightRect, angle: 135)

            // Subtle hotspot alignment crosshairs so visual QA can verify pixel-exact hotspot registration.
            if let target = target(in: CGRect(origin: .zero, size: darkRect.size)) {
                let y = headerH + target.y
                drawCrosshair(at: CGPoint(x: target.x, y: y), color: HUDPalette.hex(0xFFFFFF, alpha: 0.14))
                drawCrosshair(at: CGPoint(x: halfW + target.x, y: y), color: HUDPalette.hex(0x0F172A, alpha: 0.14))
            }

            // Divider line between dark and light halves
            HUDPalette.hex(0x64748B, alpha: 0.35).setFill()
            NSRect(x: halfW - 0.5, y: headerH, width: 1, height: bodyH).fill()

            // Header title & dark/light tags
            (title as NSString).draw(
                at: NSPoint(x: 10, y: 6),
                withAttributes: [
                    .font: NSFont.systemFont(ofSize: 11, weight: .semibold),
                    .foregroundColor: HUDPalette.hex(0xF8FAFC),
                ]
            )
            ("DARK" as NSString).draw(
                at: NSPoint(x: 8, y: bounds.height - 16),
                withAttributes: [
                    .font: NSFont.monospacedSystemFont(ofSize: 8.5, weight: .medium),
                    .foregroundColor: HUDPalette.hex(0x94A3B8, alpha: 0.7),
                ]
            )
            ("LIGHT" as NSString).draw(
                at: NSPoint(x: halfW + 8, y: bounds.height - 16),
                withAttributes: [
                    .font: NSFont.monospacedSystemFont(ofSize: 8.5, weight: .medium),
                    .foregroundColor: HUDPalette.hex(0x475569, alpha: 0.7),
                ]
            )

            NSGraphicsContext.restoreGraphicsState()

            // Outer hairline border
            let border = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: corner - 0.5, yRadius: corner - 0.5)
            border.lineWidth = 1.0
            HUDPalette.hex(0xFFFFFF, alpha: 0.12).setStroke()
            border.stroke()
        }

        private func drawCrosshair(at pt: CGPoint, color: NSColor) {
            color.setStroke()
            let path = NSBezierPath()
            path.lineWidth = 0.75
            path.move(to: NSPoint(x: pt.x - 10, y: pt.y))
            path.line(to: NSPoint(x: pt.x + 10, y: pt.y))
            path.move(to: NSPoint(x: pt.x, y: pt.y - 10))
            path.line(to: NSPoint(x: pt.x, y: pt.y + 10))
            path.stroke()
        }
    }
}
