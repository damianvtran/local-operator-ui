# Inline `computer_setup` card & Local Operator Computer UX fixes (PR #2575)

## Captured desktop card frames

Rendered from `src/renderer/src/features/chat/canonical/inline-ui-computer-setup-card.tsx` on the Local Operator desktop app preview (`http://127.0.0.1:6021`), inspected in Wave 1 and Wave 2 design reviews (`APPROVED — TERMINAL`):

| Frame | Theme | Viewport / State | Notes |
| --- | --- | --- | --- |
| `card-dark-disabled.png` | Dark (`localOperatorDark`) | Desktop, shortcut disabled | Subtle hairline card (`rounded-md border-hairline bg-surface`), `Disabled` badge, `⌥Space` recorder input, accent `primary` `Enable` CTA, dismiss `×` |
| `card-dark-active.png` | Dark (`localOperatorDark`) | Desktop, shortcut registered | `Active` success badge, `⌥Space` input, `Open` and `Turn off` actions |
| `card-dark-dismissed.png` | Dark (`localOperatorDark`) | Desktop, collapsed/dismissed | Compact sibling-aligned reopen row (`ChevronRight` with `rtl:scale-x-[-1]`, title, `Reopen card`) |
| `card-dark-narrow.png` | Dark (`localOperatorDark`) | Narrow `360px`, active | Clean title/badge wrapping, 3-line description, zero horizontal overflow or clipping |
| `card-light-disabled.png` | Light (`localOperatorLight`) | Desktop, shortcut disabled | Light theme parity; AA text contrast (title 14.24:1, description 7.66:1, primary label 5.33:1) and 3:1+ control boundaries |

## Native macOS pill & post-permission microphone capture limit

The native macOS `LocalOperatorComputer` floating `NSPanel` hotkey toggle-to-dismiss and macOS TCC Microphone permission prompt cannot be driven end-to-end in a headless CI/browser screenshot harness without interactive OS TCC dialogs and live CoreAudio hardware. Those paths are verified via:
- `cd native/computer/macos && swift build --product LocalOperatorComputer && swift test --skip-build` (`81/81` tests in 6 suites passing)
- `scripts/computer-host.test.mjs` and `scripts/qwen-voice-main.test.mjs` (unit + live bundled `ComputerHostManager` voice-slot auto-activation, companion EOF cleanup, `/voice/stream` 503 cleanup, fast `hideHud` → re-enable serialization, Stage A `409` recovery + Pill mic-off cleanup, and BYOK/Qwen mic suppression)
- Full `CI Gate` and `Bytecode Build Check` passing on GitHub Actions.
