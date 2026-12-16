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

    /// Looks up one localized string key in `Localizable.strings`.
    public static func t(_ key: String) -> String {
        NSLocalizedString(key, tableName: "Localizable", bundle: resourceBundle, value: key, comment: "")
    }

    /// Formats a localized string key with positional arguments.
    public static func f(_ key: String, _ args: CVarArg...) -> String {
        let format = t(key)
        return String(format: format, locale: Locale.current, arguments: args)
    }
}
