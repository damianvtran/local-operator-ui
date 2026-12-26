import AppKit
import ComputerCore
@testable import LocalOperatorComputer
import Foundation
import Testing

/// Regression cover for the Pill disappearing when the operator swipes to another Space
/// (for example a full-screen Chrome Space): `.moveToActiveSpace` only relocates a window at
/// order-front time, so a Pill summoned on one Space stayed behind while the Response Card,
/// ordered front after the switch, remained overhead. Both overlays must instead join every
/// Space and other apps' full-screen sets so the operator can always see, stop and mute them.
@Suite("Pill Overlay Space Visibility")
struct PillOverlaySpaceTests {
    @MainActor
    @Test("Pill and Response Card panels join every Space including other apps' full-screen Spaces")
    func overlayPanelsJoinAllSpacesAndFullScreenSpaces() {
        NSApplication.shared.setActivationPolicy(.prohibited)

        let frame = NSRect(x: 0, y: 0, width: 352, height: 40)
        let pill = PillPanel(contentRect: frame)
        let card = ResponseCardPanel(contentRect: frame)
        defer {
            pill.orderOut(nil)
            pill.close()
            card.orderOut(nil)
            card.close()
        }

        let everywhere: NSWindow.CollectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .canJoinAllApplications,
            .ignoresCycle,
            .stationary,
        ]
        #expect(PillPanel.overlayCollectionBehavior.isSuperset(of: everywhere))

        for panel in [pill as NSPanel, card] {
            #expect(panel.collectionBehavior.isSuperset(of: everywhere))
            #expect(!panel.collectionBehavior.contains(.moveToActiveSpace))
            #expect(panel.level == .floating)
            #expect(panel.hidesOnDeactivate == false)
            #expect(panel.styleMask.contains(.nonactivatingPanel))
            #expect(!panel.canBecomeMain)
        }
        #expect(pill.collectionBehavior == PillPanel.overlayCollectionBehavior)
        #expect(card.collectionBehavior == PillPanel.overlayCollectionBehavior)
        // Key-capable for explicit typing, still never main, and nothing is ordered front at rest.
        #expect(pill.canBecomeKey)
        #expect(!pill.isVisible && !card.isVisible)
    }
}
