import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import ComputerCore

/// Borrows keyboard focus into macOS Secure Event Input so synthetic keyboard input still
/// reaches the secure field the operator is typing into.
///
/// While `IsSecureEventInputEnabled()` is true the window server delivers keyboard events only
/// to the process that owns secure input, so a plain `CGEventPost` at the HID tap is dropped for
/// every other destination. Instead of refusing, the companion borrows that context for the
/// duration of one keyboard action (`type`, `key`, `paste_text`):
///
/// 1. `acquire()` resolves the keyboard destination — the system-wide focused element's process,
///    falling back to the frontmost application — and creates a `CGEventSource` tied to the
///    current keyboard state.
/// 2. It puts a neutral modifier key *down* (Shift, posted as `.flagsChanged`) and keeps it held
///    while the payload is posted. Holding the key is what takes keyboard focus in the
///    secure-input context; payload events are then posted straight to that destination PID with
///    `CGEventPostToPid`, which bypasses the secure-input routing filter.
/// 3. `HeldKey.release()` posts the matching key-up. Callers release from `defer`, so the key is
///    always released, including on error or cancellation.
///
/// Every failure is immediate and structured — `secure_input_active` (HTTP 403) with the reason
/// in the message — never a retry loop. When Secure Event Input is off, `acquire()` returns a
/// no-op handle that carries no destination.
public struct SecureInputFocus: Sendable {
    /// Injectable environment. Defaults drive the real CoreGraphics keyboard state.
    public struct Dependencies: Sendable {
        /// Whether macOS Secure Event Input is currently enabled.
        public var isActive: @Sendable () -> Bool
        /// PID of the keyboard destination (focused secure context), or nil when unknown.
        public var destinationPID: @Sendable () -> pid_t?
        /// Event source tied to the current keyboard state, or nil when unavailable.
        public var makeEventSource: @Sendable () -> CGEventSource?
        /// Posts the held key (`.flagsChanged`) into the system keyboard stream.
        public var postHeldKey: @Sendable (CGEvent) -> Void
        /// Reports whether the held modifier is currently down system-wide.
        public var heldKeyIsDown: @Sendable () -> Bool
        /// Settle time between holding/releasing the key and checking the result.
        public var settleNanoseconds: UInt64

        public init(
            isActive: @escaping @Sendable () -> Bool = { IsSecureEventInputEnabled() },
            destinationPID: @escaping @Sendable () -> pid_t? = SecureInputFocus.focusedKeyboardPID,
            makeEventSource: @escaping @Sendable () -> CGEventSource? = {
                CGEventSource(stateID: .combinedSessionState)
            },
            postHeldKey: @escaping @Sendable (CGEvent) -> Void = { event in
                event.setIntegerValueField(.eventSourceUserData, value: PhysicalInputMonitor.syntheticEventTag)
                event.post(tap: .cghidEventTap)
            },
            heldKeyIsDown: @escaping @Sendable () -> Bool = {
                CGEventSource.flagsState(.combinedSessionState).contains(.maskShift)
            },
            settleNanoseconds: UInt64 = 8_000_000
        ) {
            self.isActive = isActive
            self.destinationPID = destinationPID
            self.makeEventSource = makeEventSource
            self.postHeldKey = postHeldKey
            self.heldKeyIsDown = heldKeyIsDown
            self.settleNanoseconds = settleNanoseconds
        }
    }

    /// The neutral modifier held to take keyboard focus in the secure-input context. It types
    /// nothing on its own; payload events carry their own explicit flags.
    public static let heldKeyCode = CGKeyCode(kVK_Shift)

    /// The borrow: a held key plus the keyboard destination payload events should be posted to.
    public struct HeldKey: Sendable {
        /// PID that owns keyboard focus in the secure-input context; nil when no borrow was
        /// needed (Secure Event Input was off) and payload events post at the HID tap as usual.
        public let destinationPID: pid_t?
        private let releaseHandler: @Sendable () throws -> Void

        fileprivate init(destinationPID: pid_t?, releaseHandler: @escaping @Sendable () throws -> Void) {
            self.destinationPID = destinationPID
            self.releaseHandler = releaseHandler
        }

        /// Releases the held key with a key-up. Throws when the key could not be released.
        public func release() throws {
            try releaseHandler()
        }
    }

    private let deps: Dependencies

    public init(dependencies: Dependencies = Dependencies()) {
        self.deps = dependencies
    }

    /// PID of the keyboard destination: the process of the system-wide focused UI element (the
    /// focused secure field when Secure Event Input is on), falling back to the frontmost app.
    public static func focusedKeyboardPID() -> pid_t? {
        let system = AXUIElementCreateSystemWide()
        var focused: CFTypeRef?
        if AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
           let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() {
            var pid: pid_t = 0
            if AXUIElementGetPid(focused as! AXUIElement, &pid) == .success, pid > 0 {
                return pid
            }
        }
        return NSWorkspace.shared.frontmostApplication?.processIdentifier
    }

    private static func unavailable(_ message: String) -> ComputerAPIError {
        ComputerAPIError(httpStatus: 403, code: "secure_input_active", message: message)
    }

    private static func heldKeyEvent(source: CGEventSource, keyDown: Bool) -> CGEvent? {
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: heldKeyCode, keyDown: keyDown) else {
            return nil
        }
        event.type = .flagsChanged
        event.flags = keyDown ? .maskShift : []
        return event
    }

    /// Takes keyboard focus in the Secure Event Input context by holding the neutral modifier.
    /// Returns a no-op handle immediately when Secure Event Input is off.
    public func acquire() async throws -> HeldKey {
        guard deps.isActive() else {
            return HeldKey(destinationPID: nil, releaseHandler: {})
        }
        guard let source = deps.makeEventSource() else {
            throw Self.unavailable("Could not create a keyboard event source for Secure Input.")
        }
        guard let destination = deps.destinationPID(), destination > 0 else {
            throw Self.unavailable("Could not identify the keyboard destination for Secure Input.")
        }
        guard let down = Self.heldKeyEvent(source: source, keyDown: true) else {
            throw Self.unavailable("Could not create a keyboard event source for Secure Input.")
        }
        deps.postHeldKey(down)
        if deps.settleNanoseconds > 0 {
            try? await Task.sleep(nanoseconds: deps.settleNanoseconds)
        }
        guard deps.heldKeyIsDown() else {
            // Best-effort key-up so a partially accepted key is never left stuck.
            if let up = Self.heldKeyEvent(source: source, keyDown: false) {
                deps.postHeldKey(up)
            }
            throw Self.unavailable(
                "Could not acquire keyboard focus for Secure Input: the held key did not register in the secure input context."
            )
        }
        let settle = deps.settleNanoseconds
        let postHeldKey = deps.postHeldKey
        let heldKeyIsDown = deps.heldKeyIsDown
        // `CGEventSource` is a thread-safe CoreGraphics handle without a Sendable annotation.
        nonisolated(unsafe) let releaseSource = source
        return HeldKey(destinationPID: destination, releaseHandler: {
            guard let up = Self.heldKeyEvent(source: releaseSource, keyDown: false) else {
                throw Self.unavailable("Could not release Secure Input keyboard focus (no key-up event).")
            }
            postHeldKey(up)
            if settle > 0 {
                usleep(useconds_t(max(1, settle / 1_000)))
            }
            if heldKeyIsDown() {
                throw Self.unavailable("Could not release Secure Input keyboard focus (the held key is still down).")
            }
        })
    }
}
