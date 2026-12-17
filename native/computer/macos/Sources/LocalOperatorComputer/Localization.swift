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

    /// Looks up one localized string key in `Localizable.strings`.
    ///
    /// A key the active language does not have yet resolves to English, never to the key's own
    /// name. New copy lands in English first and is translated in a following pass; without this
    /// a French or Urdu user would read `voice_lock.ended.unavailable` on the card in between.
    public static func t(_ key: String) -> String {
        let localized = NSLocalizedString(key, tableName: "Localizable", bundle: resourceBundle, value: key, comment: "")
        if localized == key, let english = englishBundle {
            return english.localizedString(forKey: key, value: key, table: "Localizable")
        }
        return localized
    }

    /// Formats a localized string key with positional arguments.
    public static func f(_ key: String, _ args: CVarArg...) -> String {
        let format = t(key)
        return String(format: format, locale: Locale.current, arguments: args)
    }
}
