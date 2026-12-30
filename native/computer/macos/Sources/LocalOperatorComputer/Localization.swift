import Foundation

/// Centralized `NSLocalizedString` loader for `Local Operator Computer`.
///
/// Looks up strings in `Bundle.main` (packaged `.app/Contents/Resources/<lang>.lproj/Localizable.strings`)
/// with a deterministic fallback to `native/computer/macos/Resources/en.lproj/Localizable.strings`
/// during unbundled `swift run` / `swift test` invocations.
public enum L10n {
    private static let resourceBundle: Bundle = {
        if Bundle.main.path(forResource: "Localizable", ofType: "strings") != nil {
            return Bundle.main
        }
        #if DEBUG
        // Swift Testing may put its runner outside the checkout. Without the
        // package's actual strings the offscreen Pill and its accessibility
        // assertions can agree on a raw key that a user would never see.
        if Bundle.main.bundleURL.pathExtension != "app" {
            let resources = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
                .appendingPathComponent("Resources", isDirectory: true)
            if let bundle = Bundle(url: resources), bundle.path(forResource: "en", ofType: "lproj") != nil {
                return bundle
            }
        }
        #endif
        // Fallback for unbundled dev/test runs: locate Resources/ beside the package.
        let execURL = Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0])
        var probe = execURL.deletingLastPathComponent()
        for _ in 0..<8 {
            let candidate = probe.appendingPathComponent("Resources", isDirectory: true)
            if let bundle = Bundle(url: candidate),
               bundle.path(forResource: "Localizable", ofType: "strings") != nil
            {
                return bundle
            }
            let nested = probe.appendingPathComponent("native/computer/macos/Resources", isDirectory: true)
            if let bundle = Bundle(url: nested),
               bundle.path(forResource: "Localizable", ofType: "strings") != nil
            {
                return bundle
            }
            probe.deleteLastPathComponent()
        }
        return Bundle.main
    }()

    /// The English table, used when the active language has no entry for a key.
    private static let englishBundle: Bundle? = {
        guard let path = resourceBundle.path(forResource: "en", ofType: "lproj") else { return nil }
        return Bundle(path: path)
    }()

    private static let localeCacheLock = NSLock()
    nonisolated(unsafe) private static var localeBundles: [String: Bundle?] = [:]
    nonisolated(unsafe) private static var activeLocaleOverride: String?

    /// Pre-warms bundle resolution off the hotkey critical path so the first summon never
    /// performs synchronous filesystem probes on MainActor.
    public static func prewarm() {
        _ = resourceBundle
        _ = englishBundle
        _ = t("pill.placeholder.idle")
        _ = t("card.a11y_label")
    }

    /// Executes `body` with lookups routed through a specific `.lproj` locale identifier
    /// (used by offscreen localized QA snapshots without mutating global process locale).
    public static func withLocaleOverride<T>(_ localeIdentifier: String?, body: () throws -> T) rethrows -> T {
        let previous = localeCacheLock.withLock { () -> String? in
            let prev = activeLocaleOverride
            activeLocaleOverride = localeIdentifier
            return prev
        }
        defer {
            localeCacheLock.withLock { activeLocaleOverride = previous }
        }
        return try body()
    }

    private static func bundle(forLocale localeIdentifier: String) -> Bundle? {
        localeCacheLock.withLock {
            if let cached = localeBundles[localeIdentifier] {
                return cached
            }
            let resolved: Bundle?
            if let path = resourceBundle.path(forResource: localeIdentifier, ofType: "lproj") {
                resolved = Bundle(path: path)
            } else {
                resolved = nil
            }
            localeBundles[localeIdentifier] = resolved
            return resolved
        }
    }

    /// Looks up one localized string key in `Localizable.strings`.
    ///
    /// A key the active language does not have yet resolves to English, never to the key's own
    /// name. New copy lands in English first and is translated in a following pass; without this
    /// a French or Urdu user would read `voice_lock.ended.unavailable` on the card in between.
    public static func t(_ key: String) -> String {
        if let overrideLocale = localeCacheLock.withLock({ activeLocaleOverride }) {
            return t(key, localeIdentifier: overrideLocale)
        }
        let localized = NSLocalizedString(key, tableName: "Localizable", bundle: resourceBundle, value: key, comment: "")
        if localized == key, let english = englishBundle {
            return english.localizedString(forKey: key, value: key, table: "Localizable")
        }
        return localized
    }

    /// Looks up one localized string key for a specific `.lproj` locale identifier, falling back to English.
    public static func t(_ key: String, localeIdentifier: String) -> String {
        if let locBundle = bundle(forLocale: localeIdentifier) {
            let value = locBundle.localizedString(forKey: key, value: key, table: "Localizable")
            if value != key {
                return value
            }
        }
        if let english = englishBundle {
            return english.localizedString(forKey: key, value: key, table: "Localizable")
        }
        return key
    }

    /// Formats a localized string key with positional arguments.
    public static func f(_ key: String, _ args: CVarArg...) -> String {
        let format = t(key)
        let locale: Locale
        if let overrideLocale = localeCacheLock.withLock({ activeLocaleOverride }) {
            locale = Locale(identifier: overrideLocale)
        } else {
            locale = Locale.current
        }
        return String(format: format, locale: locale, arguments: args)
    }
}
