import AppKit
import Darwin

/// One display-only value from the desktop. No settings, discovery credentials or RPCs
/// are involved. Keep both appearances hot: the HUD can change appearance independently.
struct ComputerAccent {
    @MainActor private(set) static var dark = ComputerAccent(rgb: 0x38C96A, dark: true)
    @MainActor private(set) static var light = ComputerAccent(rgb: 0x137742, dark: false)
    static let didChange = Notification.Name("LocalOperatorComputer.accentDidChange")

    let rgb: UInt32
    let raw: NSColor
    let ink: NSColor
    let fill: NSColor
    let onFill: NSColor
    private let stateTint: NSColor

    init(rgb: UInt32, dark: Bool) {
        self.rgb = rgb
        let accent = HUDPalette.hex(rgb)
        raw = accent
        let black = HUDPalette.hex(0x000000), white = HUDPalette.hex(0xFFFFFF)
        let ground = dark ? HUDPalette.darkGround : HUDPalette.lightGround
        let pressed = ground.mixed(with: dark ? white : HUDPalette.darkGround, amount: 0.16)
        let away = dark ? white : black
        // Text on the native ground, focus and icons even on the strongest pressed wash.
        ink = accent.adjusted(toward: away) {
            $0.contrast(with: ground) >= 4.5 && $0.contrast(with: pressed) >= 3
        }
        let title = dark ? HUDPalette.darkGround : white
        onFill = title
        fill = accent.adjusted(toward: away) { $0.contrast(with: title) >= 5.5 }
        // At the white/black extremes step back towards the title rather than saturating.
        let toward = dark ? black : white
        stateTint = fill.mixed(with: toward, amount: 0.20).contrast(with: title) >= 5.5 ? toward : away
    }

    func buttonGradient(hovered: Bool, pressed: Bool) -> (NSColor, NSColor) {
        let step: CGFloat = pressed ? 0.15 : (hovered ? 0.08 : 0)
        return (fill.mixed(with: stateTint, amount: step), fill.mixed(with: stateTint, amount: step + 0.05))
    }

    @MainActor static func apply(_ rgb: UInt32?) {
        guard let rgb, dark.rgb != rgb || light.rgb != rgb else { return }
        dark = ComputerAccent(rgb: rgb, dark: true)
        light = ComputerAccent(rgb: rgb, dark: false)
        NotificationCenter.default.post(name: didChange, object: nil)
    }
}

private extension NSColor {
    // All inputs are opaque sRGB. Mixing with black/white preserves the selected hue.
    func mixed(with other: NSColor, amount: CGFloat) -> NSColor {
        func channel(_ a: CGFloat, _ b: CGFloat) -> CGFloat { ((a + (b - a) * amount) * 255).rounded() / 255 }
        return NSColor(srgbRed: channel(redComponent, other.redComponent),
                       green: channel(greenComponent, other.greenComponent),
                       blue: channel(blueComponent, other.blueComponent), alpha: 1)
    }

    var luminance: CGFloat {
        func linear(_ v: CGFloat) -> CGFloat { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
        return 0.2126 * linear(redComponent) + 0.7152 * linear(greenComponent) + 0.0722 * linear(blueComponent)
    }

    func contrast(with other: NSColor) -> CGFloat {
        let a = luminance, b = other.luminance
        return (max(a, b) + 0.05) / (min(a, b) + 0.05)
    }

    func adjusted(toward end: NSColor, until legible: (NSColor) -> Bool) -> NSColor {
        if legible(self) { return self }
        var low: CGFloat = 0, high: CGFloat = 1
        // Find the smallest adjustment to within one 8-bit sRGB step, once per theme.
        while high - low > 1 / 255 {
            let mid = (low + high) / 2
            if legible(mixed(with: end, amount: mid)) { high = mid } else { low = mid }
        }
        return mixed(with: end, amount: high)
    }
}

/// Watch the directory, not the inode replaced by every atomic rename. Registration
/// re-reads to close the startup race. Serial reads preserve the last choice in a burst.
final class AccentMonitor {
    private let source: DispatchSourceFileSystemObject

    @MainActor init?(runDirectory: URL) {
        ComputerAccent.apply(Self.read(in: runDirectory))
        let fd = open(runDirectory.path, O_EVTONLY | O_DIRECTORY | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd, eventMask: .write, queue: DispatchQueue(label: "com.local-operator.computer.accent"))
        let refresh: @Sendable () -> Void = {
            guard let rgb = Self.read(in: runDirectory) else { return }
            // Main-queue work alone can be held until a tracking loop or modal sheet ends.
            RunLoop.main.perform(inModes: [.common, .eventTracking, .modalPanel]) {
                MainActor.assumeIsolated { ComputerAccent.apply(rgb) }
            }
        }
        source.setRegistrationHandler(handler: refresh)
        source.setEventHandler(handler: refresh)
        // The source owns the fd through its last delivery, on its own (non-main) queue.
        source.setCancelHandler { @Sendable in close(fd) }
        source.activate()
    }

    deinit { source.cancel() }

    static func read(in runDirectory: URL) -> UInt32? {
        let path = runDirectory.appendingPathComponent("accent.hex").path
        // Reject special files before opening; also verify the opened descriptor in
        // case of replacement. Never follow links, wait on a writer or map the file.
        var info = stat()
        guard lstat(path, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size == 7 else { return nil }
        let fd = open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size == 7 else { return nil }
        var bytes = [UInt8](repeating: 0, count: 8)
        guard Darwin.read(fd, &bytes, 8) == 7, bytes[0] == 0x23 else { return nil }
        let digits = bytes[1...6]
        guard digits.allSatisfy({ (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0) }) else { return nil }
        return UInt32(String(decoding: digits, as: UTF8.self), radix: 16)
    }
}

extension NSView {
    /// Selector observers are weak. A stopped cursor needs the same invalidation as
    /// a moving one, without restarting its animation, TTL or exposure tracking.
    func observeComputerAccent(_ selector: Selector = #selector(redrawForAccent)) {
        NotificationCenter.default.addObserver(self, selector: selector, name: ComputerAccent.didChange, object: nil)
    }

    @objc private func redrawForAccent(_ note: Notification) { needsDisplay = true }
}
