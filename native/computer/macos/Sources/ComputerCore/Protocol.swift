import Foundation

// MARK: - Protocol Constants

public enum ComputerProtocol {
    public static let version: Int = 1
    public static let hostName: String = "computer"
    public static let bundleID: String = "com.local-operator.computer"
    public static let defaultAppVersion: String = "0.1.0"
    public static let maxEnvelopeBytes: Int = 16 * 1024 * 1024
    public static let maxBatchSize: Int = 1_024
    public static let maxWaitMs: Int = 60_000
    public static let maxDirectEventsWaitMs: Int = 30_000
    public static let minDragMs: Int = 0
    public static let maxDragMs: Int = Int.max
    public static let maxTextLength: Int = 100_000
    public static let heartbeatIntervalSeconds: TimeInterval = 15.0
    public static let staleThresholdSeconds: TimeInterval = 45.0

    public static let keyHeader = "X-Local-Operator-Computer-Key"
    public static let instanceHeader = "X-Local-Operator-Computer-Instance"
    public static let controlKeyHeader = "X-Local-Operator-Computer-Control-Key"

    public static let defaultCapabilities: [String] = [
        "ax",
        "ax_diff",
        "window_screenshot",
        "input",
        "background_ax",
        "batch",
        "lease",
        "permissions_guide",
        "hud",
        "voice",
        "voice_sample",
        "voice_stream",
        // Stage B host-routed voice: `host_voice_routing` on `/direct/events`, the `voice_toggle`
        // direct event, `POST /voice/cue`, and the in-band `stream.discard` marker. Electron main
        // only declares host routing to a companion that advertises this capability.
        "voice_host_routing",
        // A host must not send editable, unadmitted words to older companions.
        "voice_review_draft",
        // Safe live -> Stage A downgrade: discard pre-fallback buffered PCM and fence late stream adoption.
        "voice_discard_live_prefix",
        "cursor",
        "screen_recording_video",
        "key_phases",
        "drag_waypoints",
        // Resolution-independent pointer targets: optional `u`/`v` unit fractions
        // (drag: `start_u`/`start_v`/`end_u`/`end_v` and per-waypoint `{u, v}`)
        // mapped straight through the captured span's logical `capture_bounds` with
        // a device-pixel-centre clamp. Integer `x`/`y` stay untouched alongside them.
        "normalized_points",
        "hfr_stream",
        "visual_triggers",
        "lease_update",
        "vision_ocr",
        // Direct (frame-less) actions: `observation_id` optional for pointer/keyboard/wait
        // actions and `frame_id` optional for pointer actions, where x/y are top-left screen
        // coordinates in display points. Clients gate frame-less calls on this exact string.
        "direct_actions",
        // Passive user pointer context: `status`/`observe` carry `user_pointer` (position,
        // display, AX element under the pointer) and `observe` accepts `pointer_history_s` to
        // return the bounded passive `pointer_trail` ring buffer.
        "user_pointer",
    ]

    /// Upper bound for `observe.pointer_history_s` (the trail buffer's maximum span).
    public static let maxPointerHistorySeconds: Double = PointerTrailConfiguration.maxSpanSeconds
}

// MARK: - Strict RFC 8259 JSON Validator

/// Validates raw JSON bytes before Foundation decoding so duplicate keys,
/// non-finite constants (`NaN`/`Infinity`), trailing garbage, and excessive
/// nesting are deterministically rejected.
public enum StrictJSONError: Error, Equatable, Sendable, LocalizedError {
    case exceedsMaxBytes(Int)
    case invalidUTF8
    case duplicateKey(String)
    case nonFiniteOrInvalidNumber(String)
    case malformedSyntax(String)
    case nestingTooDeep
    case trailingData

    public var errorDescription: String? {
        switch self {
        case let .exceedsMaxBytes(limit):
            return "Payload exceeds maximum size of \(limit) bytes."
        case .invalidUTF8:
            return "Payload is not valid UTF-8."
        case let .duplicateKey(key):
            return "Duplicate JSON object key: '\(key)'."
        case let .nonFiniteOrInvalidNumber(token):
            return "Invalid or non-finite JSON number: '\(token)'."
        case let .malformedSyntax(msg):
            return "Malformed JSON: \(msg)."
        case .nestingTooDeep:
            return "JSON nesting depth exceeds safety limit."
        case .trailingData:
            return "Unexpected trailing data after JSON root value."
        }
    }
}

public struct StrictJSONValidator: Sendable {
    private static let maxDepth = 64

    public static func validate(_ data: Data, maxBytes: Int = ComputerProtocol.maxEnvelopeBytes) throws {
        if data.count > maxBytes {
            throw StrictJSONError.exceedsMaxBytes(maxBytes)
        }
        guard String(data: data, encoding: .utf8) != nil else {
            throw StrictJSONError.invalidUTF8
        }
        var parser = Scanner(bytes: Array(data))
        try parser.parseValue(depth: 0)
        parser.skipWhitespace()
        if !parser.isAtEnd {
            throw StrictJSONError.trailingData
        }
    }

    private struct Scanner {
        let bytes: [UInt8]
        var idx: Int = 0

        var isAtEnd: Bool { idx >= bytes.count }

        mutating func skipWhitespace() {
            while idx < bytes.count {
                switch bytes[idx] {
                case 0x20, 0x09, 0x0A, 0x0D:
                    idx += 1
                default:
                    return
                }
            }
        }

        mutating func parseValue(depth: Int) throws {
            if depth > StrictJSONValidator.maxDepth {
                throw StrictJSONError.nestingTooDeep
            }
            skipWhitespace()
            guard !isAtEnd else {
                throw StrictJSONError.malformedSyntax("unexpected end of input")
            }
            switch bytes[idx] {
            case 0x7B: // '{'
                try parseObject(depth: depth + 1)
            case 0x5B: // '['
                try parseArray(depth: depth + 1)
            case 0x22: // '"'
                _ = try parseString()
            case 0x74: // 't'
                try expectLiteral("true")
            case 0x66: // 'f'
                try expectLiteral("false")
            case 0x6E: // 'n'
                try expectLiteral("null")
            case 0x2D, 0x30...0x39: // '-', '0'-'9'
                try parseNumber()
            case 0x4E, 0x49, 0x2B: // 'N' (NaN), 'I' (Infinity), '+'
                throw StrictJSONError.nonFiniteOrInvalidNumber(readTokenSnippet())
            default:
                throw StrictJSONError.malformedSyntax("unexpected byte 0x\(String(bytes[idx], radix: 16))")
            }
        }

        mutating func parseObject(depth: Int) throws {
            idx += 1 // consume '{'
            skipWhitespace()
            if !isAtEnd && bytes[idx] == 0x7D { // '}'
                idx += 1
                return
            }
            var seenKeys = Set<String>()
            while true {
                skipWhitespace()
                guard !isAtEnd && bytes[idx] == 0x22 else {
                    throw StrictJSONError.malformedSyntax("expected string key in object")
                }
                let key = try parseString()
                if !seenKeys.insert(key).inserted {
                    throw StrictJSONError.duplicateKey(key)
                }
                skipWhitespace()
                guard !isAtEnd && bytes[idx] == 0x3A else { // ':'
                    throw StrictJSONError.malformedSyntax("expected ':' after object key")
                }
                idx += 1
                try parseValue(depth: depth)
                skipWhitespace()
                guard !isAtEnd else {
                    throw StrictJSONError.malformedSyntax("unterminated object")
                }
                if bytes[idx] == 0x7D { // '}'
                    idx += 1
                    return
                }
                guard bytes[idx] == 0x2C else { // ','
                    throw StrictJSONError.malformedSyntax("expected ',' or '}' in object")
                }
                idx += 1
            }
        }

        mutating func parseArray(depth: Int) throws {
            idx += 1 // consume '['
            skipWhitespace()
            if !isAtEnd && bytes[idx] == 0x5D { // ']'
                idx += 1
                return
            }
            while true {
                try parseValue(depth: depth)
                skipWhitespace()
                guard !isAtEnd else {
                    throw StrictJSONError.malformedSyntax("unterminated array")
                }
                if bytes[idx] == 0x5D { // ']'
                    idx += 1
                    return
                }
                guard bytes[idx] == 0x2C else { // ','
                    throw StrictJSONError.malformedSyntax("expected ',' or ']' in array")
                }
                idx += 1
            }
        }

        mutating func parseString() throws -> String {
            idx += 1 // consume opening '"'
            var scalars: [UInt8] = []
            while idx < bytes.count {
                let b = bytes[idx]
                if b == 0x22 { // closing '"'
                    idx += 1
                    guard let s = String(bytes: scalars, encoding: .utf8) else {
                        throw StrictJSONError.invalidUTF8
                    }
                    return s
                }
                if b < 0x20 {
                    throw StrictJSONError.malformedSyntax("unescaped control character in string")
                }
                if b == 0x5C { // '\'
                    idx += 1
                    guard idx < bytes.count else {
                        throw StrictJSONError.malformedSyntax("unterminated escape sequence")
                    }
                    let esc = bytes[idx]
                    idx += 1
                    switch esc {
                    case 0x22: scalars.append(0x22) // "
                    case 0x5C: scalars.append(0x5C) // \
                    case 0x2F: scalars.append(0x2F) // /
                    case 0x62: scalars.append(0x08) // \b
                    case 0x66: scalars.append(0x0C) // \f
                    case 0x6E: scalars.append(0x0A) // \n
                    case 0x72: scalars.append(0x0D) // \r
                    case 0x74: scalars.append(0x09) // \t
                    case 0x75: // \uXXXX
                        let codeUnit = try parseHex4()
                        if (0xD800...0xDBFF).contains(codeUnit) {
                            // High surrogate must be followed by \uXXXX low surrogate.
                            guard idx + 1 < bytes.count, bytes[idx] == 0x5C, bytes[idx + 1] == 0x75 else {
                                throw StrictJSONError.malformedSyntax("unpaired UTF-16 high surrogate")
                            }
                            idx += 2
                            let low = try parseHex4()
                            guard (0xDC00...0xDFFF).contains(low) else {
                                throw StrictJSONError.malformedSyntax("invalid UTF-16 low surrogate")
                            }
                            let scalarVal = 0x10000 + ((UInt32(codeUnit) - 0xD800) << 10) + (UInt32(low) - 0xDC00)
                            guard let scalar = UnicodeScalar(scalarVal) else {
                                throw StrictJSONError.malformedSyntax("invalid unicode scalar")
                            }
                            scalars.append(contentsOf: String(scalar).utf8)
                        } else if (0xDC00...0xDFFF).contains(codeUnit) {
                            throw StrictJSONError.malformedSyntax("unpaired UTF-16 low surrogate")
                        } else {
                            guard let scalar = UnicodeScalar(UInt32(codeUnit)) else {
                                throw StrictJSONError.malformedSyntax("invalid unicode scalar")
                            }
                            scalars.append(contentsOf: String(scalar).utf8)
                        }
                    default:
                        throw StrictJSONError.malformedSyntax("invalid escape character")
                    }
                } else {
                    scalars.append(b)
                    idx += 1
                }
            }
            throw StrictJSONError.malformedSyntax("unterminated string")
        }

        mutating func parseHex4() throws -> UInt16 {
            guard idx + 4 <= bytes.count else {
                throw StrictJSONError.malformedSyntax("truncated \\uXXXX escape")
            }
            var value: UInt16 = 0
            for _ in 0..<4 {
                let b = bytes[idx]
                idx += 1
                value <<= 4
                switch b {
                case 0x30...0x39: value |= UInt16(b - 0x30)
                case 0x41...0x46: value |= UInt16(b - 0x41 + 10)
                case 0x61...0x66: value |= UInt16(b - 0x61 + 10)
                default:
                    throw StrictJSONError.malformedSyntax("non-hex digit in \\uXXXX escape")
                }
            }
            return value
        }

        mutating func parseNumber() throws {
            let start = idx
            if bytes[idx] == 0x2D { // '-'
                idx += 1
                if idx < bytes.count && (bytes[idx] == 0x49 || bytes[idx] == 0x4E) {
                    throw StrictJSONError.nonFiniteOrInvalidNumber(readTokenSnippet(from: start))
                }
            }
            guard idx < bytes.count else {
                throw StrictJSONError.nonFiniteOrInvalidNumber(readTokenSnippet(from: start))
            }
            if bytes[idx] == 0x30 {
                idx += 1
                if idx < bytes.count && (0x30...0x39).contains(bytes[idx]) {
                    throw StrictJSONError.nonFiniteOrInvalidNumber(readTokenSnippet(from: start))
                }
            } else if (0x31...0x39).contains(bytes[idx]) {
                while idx < bytes.count && (0x30...0x39).contains(bytes[idx]) {
                    idx += 1
                }
            } else {
                throw StrictJSONError.nonFiniteOrInvalidNumber(readTokenSnippet(from: start))
            }

            if idx < bytes.count && bytes[idx] == 0x2E { // '.'
                idx += 1
                guard idx < bytes.count && (0x30...0x39).contains(bytes[idx]) else {
                    throw StrictJSONError.nonFiniteOrInvalidNumber(readTokenSnippet(from: start))
                }
                while idx < bytes.count && (0x30...0x39).contains(bytes[idx]) {
                    idx += 1
                }
            }

            if idx < bytes.count && (bytes[idx] == 0x65 || bytes[idx] == 0x45) { // 'e'/'E'
                idx += 1
                if idx < bytes.count && (bytes[idx] == 0x2B || bytes[idx] == 0x2D) {
                    idx += 1
                }
                guard idx < bytes.count && (0x30...0x39).contains(bytes[idx]) else {
                    throw StrictJSONError.nonFiniteOrInvalidNumber(readTokenSnippet(from: start))
                }
                while idx < bytes.count && (0x30...0x39).contains(bytes[idx]) {
                    idx += 1
                }
            }

            let token = String(bytes: bytes[start..<idx], encoding: .utf8) ?? ""
            guard let d = Double(token), d.isFinite else {
                throw StrictJSONError.nonFiniteOrInvalidNumber(token)
            }
        }

        mutating func expectLiteral(_ literal: String) throws {
            let target = Array(literal.utf8)
            guard idx + target.count <= bytes.count else {
                throw StrictJSONError.malformedSyntax("expected '\(literal)'")
            }
            for offset in 0..<target.count {
                if bytes[idx + offset] != target[offset] {
                    throw StrictJSONError.malformedSyntax("expected '\(literal)'")
                }
            }
            idx += target.count
        }

        func readTokenSnippet(from start: Int? = nil) -> String {
            let s = start ?? idx
            let end = min(bytes.count, s + 24)
            return String(bytes: bytes[s..<end], encoding: .utf8) ?? "<binary>"
        }
    }
}

// MARK: - Portable JSONValue

/// Dynamic JSON value used for `params` forwarding and structured `error.details`.
public enum JSONValue: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let i = try? container.decode(Int64.self) {
            self = .int(i)
        } else if let d = try? container.decode(Double.self) {
            guard d.isFinite else {
                throw DecodingError.dataCorruptedError(in: container, debugDescription: "Non-finite number")
            }
            self = .double(d)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let arr = try? container.decode([JSONValue].self) {
            self = .array(arr)
        } else if let obj = try? container.decode([String: JSONValue].self) {
            self = .object(obj)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case let .bool(b):
            try container.encode(b)
        case let .int(i):
            try container.encode(i)
        case let .double(d):
            guard d.isFinite else {
                throw EncodingError.invalidValue(
                    d,
                    .init(codingPath: encoder.codingPath, debugDescription: "Non-finite float")
                )
            }
            try container.encode(d)
        case let .string(s):
            try container.encode(s)
        case let .array(arr):
            try container.encode(arr)
        case let .object(obj):
            try container.encode(obj)
        }
    }

    public var objectValue: [String: JSONValue]? {
        if case let .object(dict) = self { return dict }
        return nil
    }

    public var boolValue: Bool? {
        if case let .bool(b) = self { return b }
        return nil
    }

    public var stringValue: String? {
        if case let .string(s) = self { return s }
        return nil
    }

    /// Re-encodes a JSONValue and decodes into a strict Codable model.
    public func decode<T: Decodable>(as type: T.Type) throws -> T {
        let data = try JSONEncoder().encode(self)
        return try JSONDecoder().decode(type, from: data)
    }

    public static func fromEncodable<T: Encodable>(_ value: T) throws -> JSONValue {
        let data = try JSONEncoder().encode(value)
        return try JSONDecoder().decode(JSONValue.self, from: data)
    }

    public static func integer(_ value: Int) -> JSONValue {
        .int(Int64(value))
    }

    public static func number(_ value: Double) -> JSONValue {
        .double(value)
    }
}

// MARK: - Canonical Keys

public enum CanonicalKeyError: Error, Equatable, Sendable, LocalizedError {
    case rejectedAlias(String)
    case unknownKey(String)
    case emptyChord
    case duplicateKey(String)
    case nonModifier(String)

    public var errorDescription: String? {
        switch self {
        case let .rejectedAlias(key):
            return "Key '\(key)' is rejected by the protocol; use canonical 'meta'."
        case let .unknownKey(key):
            return "Unknown key '\(key)'."
        case .emptyChord:
            return "Key chord must contain at least one key."
        case let .duplicateKey(key):
            return "Duplicate key '\(key)' in chord."
        case let .nonModifier(key):
            return "Key '\(key)' is not a modifier; allowed modifiers are meta, ctrl, alt, shift."
        }
    }
}

public enum CanonicalKeys {
    public static let modifiers: Set<String> = ["meta", "ctrl", "alt", "shift"]

    public static let namedKeys: Set<String> = {
        var keys: Set<String> = [
            "meta", "ctrl", "alt", "shift",
            "enter", "esc", "tab", "space",
            "backspace", "delete",
            "up", "down", "left", "right",
            "home", "end", "pageup", "pagedown",
            "insert", "capslock",
        ]
        for i in 1...24 {
            keys.insert("f\(i)")
        }
        return keys
    }()

    /// Validates and canonicalizes one key token per the Locked Shared Contract.
    /// Explicitly rejects `cmd` and `command`.
    public static func normalize(_ raw: String) throws -> String {
        let lower = raw.lowercased()
        if lower == "cmd" || lower == "command" {
            throw CanonicalKeyError.rejectedAlias(raw)
        }
        if namedKeys.contains(lower) {
            return lower
        }
        // Single printable ASCII character (0x21...0x7E)
        if raw.utf8.count == 1, let byte = raw.utf8.first, (0x21...0x7E).contains(byte) {
            return raw
        }
        throw CanonicalKeyError.unknownKey(raw)
    }

    public static func normalizeChord(_ rawKeys: [String]) throws -> [String] {
        guard !rawKeys.isEmpty else {
            throw CanonicalKeyError.emptyChord
        }
        var result: [String] = []
        var seen = Set<String>()
        for key in rawKeys {
            let canonical = try normalize(key)
            let dedupKey = canonical.lowercased()
            if !seen.insert(dedupKey).inserted {
                throw CanonicalKeyError.duplicateKey(canonical)
            }
            result.append(canonical)
        }
        return result
    }

    public static func normalizeModifiers(_ rawMods: [String]) throws -> [String] {
        var result: [String] = []
        var seen = Set<String>()
        for mod in rawMods {
            let canonical = try normalize(mod)
            guard modifiers.contains(canonical) else {
                throw CanonicalKeyError.nonModifier(mod)
            }
            if !seen.insert(canonical).inserted {
                throw CanonicalKeyError.duplicateKey(canonical)
            }
            result.append(canonical)
        }
        return result
    }
}

// MARK: - Core Geometry & System Shapes

/// Top-left logical desktop rectangle (Quartz origin; AppKit Y-flip normalized once).
public struct Rect: Codable, Equatable, Hashable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    /// True iff all four components are finite IEEE-754 doubles and dimensions are non-negative.
    public var isFinite: Bool {
        x.isFinite && y.isFinite && width.isFinite && height.isFinite && width >= 0 && height >= 0
    }

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    /// Failable initializer rejecting `NaN`, `±Infinity`, and negative dimensions from AX/SwiftUI geometry.
    public init?(finiteX x: Double, y: Double, width: Double, height: Double) {
        guard x.isFinite, y.isFinite, width.isFinite, height.isFinite, width >= 0, height >= 0 else {
            return nil
        }
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

public struct DisplayInfo: Codable, Equatable, Sendable {
    public let displayId: String
    public let bounds: Rect
    public let nativeWidth: Int
    public let nativeHeight: Int
    public let scaleX: Double
    public let scaleY: Double

    enum CodingKeys: String, CodingKey {
        case displayId = "display_id"
        case bounds
        case nativeWidth = "native_width"
        case nativeHeight = "native_height"
        case scaleX = "scale_x"
        case scaleY = "scale_y"
    }

    public init(
        displayId: String,
        bounds: Rect,
        nativeWidth: Int,
        nativeHeight: Int,
        scaleX: Double,
        scaleY: Double
    ) {
        self.displayId = displayId
        self.bounds = bounds
        self.nativeWidth = nativeWidth
        self.nativeHeight = nativeHeight
        self.scaleX = scaleX
        self.scaleY = scaleY
    }
}

public struct Target: Codable, Equatable, Hashable, Sendable {
    public let appId: String
    public let windowId: String?

    enum CodingKeys: String, CodingKey {
        case appId = "app_id"
        case windowId = "window_id"
    }

    public init(appId: String, windowId: String? = nil) {
        self.appId = appId
        self.windowId = windowId
    }
}

public enum PermissionState: String, Codable, Equatable, Sendable {
    case granted
    case denied
    case notDetermined = "not_determined"
    case restricted
    case unsupported
    case unknown
}

public enum PermissionKind: String, Codable, Equatable, Sendable, CaseIterable {
    case accessibility
    case screenRecording = "screen_recording"
    case microphone
    /// Input Monitoring (`kTCCServiceListenEvent`): required for the listen-only event tap
    /// (`CGPreflightListenEventAccess`), never for posting input.
    case input
    /// macOS 27.3+ "Device Control and Data Access" (Autonomous Control) — the
    /// all-applications Accessibility grant that gates synthetic desktop input.
    case deviceControl = "device_control"
}

public struct PermissionsStatus: Codable, Equatable, Sendable {
    public let accessibility: PermissionState
    public let screenRecording: PermissionState
    public let microphone: PermissionState
    public let input: PermissionState
    public let deviceControl: PermissionState

    enum CodingKeys: String, CodingKey {
        case accessibility
        case screenRecording = "screen_recording"
        case microphone
        case input
        case deviceControl = "device_control"
    }

    public init(
        accessibility: PermissionState,
        screenRecording: PermissionState,
        microphone: PermissionState,
        input: PermissionState,
        deviceControl: PermissionState = .unknown
    ) {
        self.accessibility = accessibility
        self.screenRecording = screenRecording
        self.microphone = microphone
        self.input = input
        self.deviceControl = deviceControl
    }

    /// Additive wire field: payloads from an older companion without `device_control`
    /// decode as `.unknown` instead of failing the whole status snapshot.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        accessibility = try container.decode(PermissionState.self, forKey: .accessibility)
        screenRecording = try container.decode(PermissionState.self, forKey: .screenRecording)
        microphone = try container.decode(PermissionState.self, forKey: .microphone)
        input = try container.decode(PermissionState.self, forKey: .input)
        deviceControl = try container.decodeIfPresent(PermissionState.self, forKey: .deviceControl) ?? .unknown
    }

    public func state(for kind: PermissionKind) -> PermissionState {
        switch kind {
        case .accessibility: return accessibility
        case .screenRecording: return screenRecording
        case .microphone: return microphone
        case .input: return input
        case .deviceControl: return deviceControl
        }
    }
}

public struct WindowInfo: Codable, Equatable, Sendable {
    public let windowId: String
    public let title: String
    public let bounds: Rect
    public let focused: Bool
    public let minimized: Bool
    public let isMain: Bool?
    public let hasAxWindow: Bool?
    public let onscreen: Bool?
    public let layer: Int?

    enum CodingKeys: String, CodingKey {
        case windowId = "window_id"
        case title
        case bounds
        case focused
        case minimized
        case isMain = "is_main"
        case hasAxWindow = "has_ax_window"
        case onscreen
        case layer
    }

    public init(
        windowId: String,
        title: String,
        bounds: Rect,
        focused: Bool,
        minimized: Bool,
        isMain: Bool? = nil,
        hasAxWindow: Bool? = nil,
        onscreen: Bool? = nil,
        layer: Int? = nil
    ) {
        self.windowId = windowId
        self.title = title
        self.bounds = bounds
        self.focused = focused
        self.minimized = minimized
        self.isMain = isMain
        self.hasAxWindow = hasAxWindow
        self.onscreen = onscreen
        self.layer = layer
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(windowId, forKey: .windowId)
        try c.encode(title, forKey: .title)
        try c.encode(bounds, forKey: .bounds)
        try c.encode(focused, forKey: .focused)
        try c.encode(minimized, forKey: .minimized)
        try c.encodeIfPresent(isMain, forKey: .isMain)
        try c.encodeIfPresent(hasAxWindow, forKey: .hasAxWindow)
        try c.encodeIfPresent(onscreen, forKey: .onscreen)
        try c.encodeIfPresent(layer, forKey: .layer)
    }
}

public struct AppInfo: Codable, Equatable, Sendable {
    public let appId: String
    public let name: String
    public let pid: Int32
    public let frontmost: Bool
    public let windows: [WindowInfo]

    enum CodingKeys: String, CodingKey {
        case appId = "app_id"
        case name
        case pid
        case frontmost
        case windows
    }

    public init(appId: String, name: String, pid: Int32, frontmost: Bool, windows: [WindowInfo]) {
        self.appId = appId
        self.name = name
        self.pid = pid
        self.frontmost = frontmost
        self.windows = windows
    }
}

// MARK: - Envelopes & Discovery

public enum InvocationSource: String, Codable, Equatable, Sendable {
    case agentTool = "agent_tool"
    case directUI = "direct_ui"
}

/// Wire request envelope for all `POST` endpoints.
/// Strictly rejects unknown top-level keys and mismatched `proto`.
public struct RequestEnvelope: Equatable, Sendable {
    public let proto: Int
    public let requestId: String
    public let invocationSource: InvocationSource
    public let sessionId: String
    public let turnId: String?
    public let workerId: String?
    public let leaseId: String?
    public let params: JSONValue

    public static let allowedTopLevelKeys: Set<String> = [
        "proto",
        "request_id",
        "invocation_source",
        "session_id",
        "turn_id",
        "worker_id",
        "lease_id",
        "params",
    ]

    public init(
        proto: Int = ComputerProtocol.version,
        requestId: String,
        invocationSource: InvocationSource,
        sessionId: String,
        turnId: String? = nil,
        workerId: String? = nil,
        leaseId: String? = nil,
        params: JSONValue = .object([:])
    ) {
        self.proto = proto
        self.requestId = requestId
        self.invocationSource = invocationSource
        self.sessionId = sessionId
        self.turnId = turnId
        self.workerId = workerId
        self.leaseId = leaseId
        self.params = params
    }

    public static func decodeStrict(from data: Data) throws -> RequestEnvelope {
        try StrictJSONValidator.validate(data)
        let root = try JSONDecoder().decode(JSONValue.self, from: data)
        guard case let .object(dict) = root else {
            throw RequestValidationError.invalidEnvelope("Root JSON value must be an object.")
        }
        for key in dict.keys where !allowedTopLevelKeys.contains(key) {
            throw RequestValidationError.unknownField(key)
        }

        guard case let .int(protoInt) = dict["proto"] else {
            throw RequestValidationError.invalidEnvelope("Missing or non-integer 'proto'.")
        }
        guard Int(protoInt) == ComputerProtocol.version else {
            throw RequestValidationError.unsupportedProto(Int(protoInt))
        }

        guard case let .string(requestId) = dict["request_id"], !requestId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw RequestValidationError.invalidEnvelope("Missing or empty 'request_id'.")
        }

        guard case let .string(sourceRaw) = dict["invocation_source"],
              let invocationSource = InvocationSource(rawValue: sourceRaw)
        else {
            throw RequestValidationError.invalidEnvelope("Invalid 'invocation_source'; expected 'agent_tool' or 'direct_ui'.")
        }

        guard case let .string(sessionId) = dict["session_id"], !sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw RequestValidationError.invalidEnvelope("Missing or empty 'session_id'.")
        }

        let turnId = try decodeOptionalString(dict["turn_id"], field: "turn_id")
        let workerId = try decodeOptionalString(dict["worker_id"], field: "worker_id")
        let leaseId = try decodeOptionalString(dict["lease_id"], field: "lease_id")

        guard let paramsVal = dict["params"], case .object = paramsVal else {
            throw RequestValidationError.invalidEnvelope("Missing or non-object 'params'.")
        }

        return RequestEnvelope(
            proto: Int(protoInt),
            requestId: requestId,
            invocationSource: invocationSource,
            sessionId: sessionId,
            turnId: turnId,
            workerId: workerId,
            leaseId: leaseId,
            params: paramsVal
        )
    }

    private static func decodeOptionalString(_ val: JSONValue?, field: String) throws -> String? {
        guard let val else { return nil }
        switch val {
        case .null:
            return nil
        case let .string(s):
            return s
        default:
            throw RequestValidationError.invalidEnvelope("Field '\(field)' must be a string or null.")
        }
    }
}

public enum RequestValidationError: Error, Equatable, Sendable, LocalizedError {
    case unknownField(String)
    case unsupportedProto(Int)
    case invalidEnvelope(String)
    case invalidParams(String)

    public var errorDescription: String? {
        switch self {
        case let .unknownField(field):
            return "Unknown field '\(field)'."
        case let .unsupportedProto(v):
            return "Unsupported protocol version \(v); expected \(ComputerProtocol.version)."
        case let .invalidEnvelope(msg):
            return msg
        case let .invalidParams(msg):
            return msg
        }
    }
}

public struct WireError: Codable, Equatable, Sendable {
    public let code: String
    public let message: String
    public let retryable: Bool
    public let details: [String: JSONValue]

    public init(code: String, message: String, retryable: Bool = false, details: [String: JSONValue] = [:]) {
        self.code = code
        self.message = message
        self.retryable = retryable
        self.details = details
    }
}

public struct SuccessResponse<ResultPayload: Encodable & Sendable>: Encodable, Sendable {
    public let proto: Int
    public let instanceId: String
    public let requestId: String
    public let ok: Bool
    public let result: ResultPayload

    enum CodingKeys: String, CodingKey {
        case proto
        case instanceId = "instance_id"
        case requestId = "request_id"
        case ok
        case result
    }

    public init(proto: Int = ComputerProtocol.version, instanceId: String, requestId: String, result: ResultPayload) {
        self.proto = proto
        self.instanceId = instanceId
        self.requestId = requestId
        self.ok = true
        self.result = result
    }
}

extension SuccessResponse: Decodable where ResultPayload: Decodable {}

public struct ErrorResponse: Codable, Equatable, Sendable {
    public let proto: Int
    public let instanceId: String
    public let requestId: String
    public let ok: Bool
    public let error: WireError

    enum CodingKeys: String, CodingKey {
        case proto
        case instanceId = "instance_id"
        case requestId = "request_id"
        case ok
        case error
    }

    public init(proto: Int = ComputerProtocol.version, instanceId: String, requestId: String, error: WireError) {
        self.proto = proto
        self.instanceId = instanceId
        self.requestId = requestId
        self.ok = false
        self.error = error
    }
}

public typealias ErrorBody = WireError
public typealias SuccessEnvelope<T: Encodable & Sendable> = SuccessResponse<T>
public typealias ErrorEnvelope = ErrorResponse
public typealias Display = DisplayInfo
public typealias PermissionsSnapshot = PermissionsStatus
public typealias App = AppInfo
public typealias AppWindowInfo = WindowInfo
public typealias CapturedFrame = FramePayload
public typealias ActionReceipt = Receipt
public typealias WaitCondition = WaitUntilCondition

/// Bare JSON returned by `GET /health` (no envelope).
public struct HealthResponse: Codable, Equatable, Sendable {
    public let proto: Int
    public let ok: Bool
    public let host: String
    public let instanceId: String
    public let ready: Bool

    enum CodingKeys: String, CodingKey {
        case proto
        case ok
        case host
        case instanceId = "instance_id"
        case ready
    }

    public init(instanceId: String, ready: Bool = true) {
        self.proto = ComputerProtocol.version
        self.ok = true
        self.host = ComputerProtocol.hostName
        self.instanceId = instanceId
        self.ready = ready
    }
}

public struct DiscoveryRecord: Codable, Equatable, Sendable {
    public let host: String
    public let proto: Int
    public let instanceId: String
    public let pid: Int32
    public let port: UInt16
    public let sessionKey: String
    public let platform: String
    public let arch: String
    public let appVersion: String
    public let bundleId: String
    public let startedAt: Double
    public let heartbeatAt: Double
    public let capabilities: [String]

    enum CodingKeys: String, CodingKey {
        case host
        case proto
        case instanceId = "instance_id"
        case pid
        case port
        case sessionKey = "session_key"
        case platform
        case arch
        case appVersion = "app_version"
        case bundleId = "bundle_id"
        case startedAt = "started_at"
        case heartbeatAt = "heartbeat_at"
        case capabilities
    }

    public init(
        instanceId: String,
        pid: Int32,
        port: UInt16,
        sessionKey: String,
        platform: String = "darwin",
        arch: String = Self.currentArch,
        appVersion: String = ComputerProtocol.defaultAppVersion,
        bundleId: String = ComputerProtocol.bundleID,
        startedAt: Double,
        heartbeatAt: Double,
        capabilities: [String] = ComputerProtocol.defaultCapabilities
    ) {
        self.host = ComputerProtocol.hostName
        self.proto = ComputerProtocol.version
        self.instanceId = instanceId
        self.pid = pid
        self.port = port
        self.sessionKey = sessionKey
        self.platform = platform
        self.arch = arch
        self.appVersion = appVersion
        self.bundleId = bundleId
        self.startedAt = startedAt
        self.heartbeatAt = heartbeatAt
        self.capabilities = capabilities
    }

    public static var currentArch: String {
        #if arch(arm64)
        return "arm64"
        #elseif arch(x86_64)
        return "x64"
        #else
        return "unknown"
        #endif
    }

    public func withHeartbeat(_ newHeartbeatAt: Double) -> DiscoveryRecord {
        DiscoveryRecord(
            instanceId: instanceId,
            pid: pid,
            port: port,
            sessionKey: sessionKey,
            platform: platform,
            arch: arch,
            appVersion: appVersion,
            bundleId: bundleId,
            startedAt: startedAt,
            heartbeatAt: newHeartbeatAt,
            capabilities: capabilities
        )
    }
}

// MARK: - Lease Shapes

/// Presentation only. A desktop cue never expands the authority of a lease.
public enum CursorScope: String, Sendable {
    case app, desktop
}

public enum LeaseMode: String, Codable, Equatable, Sendable {
    case input
    case background
    case stream

    package var controlsInput: Bool { self == .input || self == .background }
}

public struct LeaseInfo: Codable, Equatable, Sendable {
    public let leaseId: String
    public let mode: LeaseMode
    public let sessionId: String
    public let turnId: String?
    public let workerId: String?
    public let target: Target
    public let acquiredAt: Double
    public let expiresAt: Double
    public let interrupted: Bool

    // Local metadata, deliberately omitted from strict proto:1 CodingKeys. Bind once at
    // acquisition so a later /act, /observe or renewal cannot widen the presentation.
    package private(set) var cursorScope: CursorScope = .app
    package private(set) var backgroundPID: Int32? = nil

    /// Convenience computed TTL (not encoded on the wire — `proto: 1` `LeaseInfo` forbids extra fields).
    public var ttlSeconds: Int {
        max(0, Int((expiresAt - acquiredAt).rounded()))
    }

    enum CodingKeys: String, CodingKey {
        case leaseId = "lease_id"
        case mode
        case sessionId = "session_id"
        case turnId = "turn_id"
        case workerId = "worker_id"
        case target
        case acquiredAt = "acquired_at"
        case expiresAt = "expires_at"
        case interrupted
    }

    public init(
        leaseId: String,
        mode: LeaseMode,
        sessionId: String,
        turnId: String?,
        workerId: String? = nil,
        target: Target,
        acquiredAt: Double,
        expiresAt: Double,
        interrupted: Bool = false,
        cursorScope: CursorScope = .app,
        backgroundPID: Int32? = nil
    ) {
        self.leaseId = leaseId
        self.mode = mode
        self.sessionId = sessionId
        self.turnId = turnId
        self.workerId = workerId
        self.target = target
        self.acquiredAt = acquiredAt
        self.expiresAt = expiresAt
        self.interrupted = interrupted
        self.cursorScope = mode == .input ? cursorScope : .app
        self.backgroundPID = mode == .background ? backgroundPID : nil
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(leaseId, forKey: .leaseId)
        try c.encode(mode, forKey: .mode)
        try c.encode(sessionId, forKey: .sessionId)
        try c.encode(turnId, forKey: .turnId)
        try c.encode(workerId, forKey: .workerId)
        try c.encode(target, forKey: .target)
        try c.encode(acquiredAt, forKey: .acquiredAt)
        try c.encode(expiresAt, forKey: .expiresAt)
        try c.encode(interrupted, forKey: .interrupted)
    }
}

// MARK: - Action Union

public enum MouseButton: String, Codable, Equatable, Sendable {
    case left
    case right
    case middle
}

public enum SettleMode: String, Codable, Equatable, Sendable {
    case none
    case change
    case idle
}

public enum AXOperation: String, Codable, Equatable, Sendable {
    case press
    case setValue = "set_value"
    case focus
    case showMenu = "show_menu"
    case raise
}

public enum KeyPhase: String, Codable, Equatable, Sendable {
    case press
    case down
    case up
}

public enum WaitUntilCondition: String, Codable, Equatable, Sendable {
    case axChange = "ax_change"
    case windowTitle = "window_title"
    case elementPresent = "element_present"
    case visualChange = "visual_change"
    case motionStop = "motion_stop"
}

public enum ComputerAction: Decodable, Equatable, Sendable {
    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        self = try Self.decode(from: value)
    }

    // Pointer cases: `frameId` nil means x/y (and drag start/end) are top-left screen
    // coordinates in display points; when `frameId` is present `observationId` is required
    // and coordinates are model-space pixels within that cached frame.
    case click(observationId: String?, frameId: String?, x: Int, y: Int, button: MouseButton, modifiers: [String])
    case doubleClick(observationId: String?, frameId: String?, x: Int, y: Int, button: MouseButton, modifiers: [String])
    case tripleClick(observationId: String?, frameId: String?, x: Int, y: Int, button: MouseButton, modifiers: [String])
    case hover(observationId: String?, frameId: String?, x: Int, y: Int)
    case mouseDown(observationId: String?, frameId: String?, x: Int, y: Int, button: MouseButton, modifiers: [String])
    case mouseUp(observationId: String?, frameId: String?, x: Int, y: Int, button: MouseButton, modifiers: [String])
    case drag(
        observationId: String?,
        frameId: String?,
        startX: Int,
        startY: Int,
        endX: Int,
        endY: Int,
        button: MouseButton,
        durationMs: Int,
        modifiers: [String],
        waypoints: [PixelPoint] = []
    )
    case scroll(
        observationId: String?,
        frameId: String?,
        x: Int,
        y: Int,
        deltaX: Int,
        deltaY: Int,
        modifiers: [String]
    )
    case type(observationId: String?, text: String)
    case key(observationId: String?, keys: [String], phase: KeyPhase = .press)
    case pasteText(observationId: String, text: String, keys: [String], clipboardPolicy: String)
    case wait(observationId: String?, durationMs: Int)
    case axAction(observationId: String, ref: String, axOp: AXOperation, value: String?)
    case waitUntil(
        observationId: String,
        until: WaitUntilCondition,
        match: String?,
        timeoutMs: Int,
        region: Rect? = nil,
        threshold: Double? = nil
    )
    /// A pointer action that also carries resolution-independent normalized `(u, v)`
    /// targets. `base` is the identical legacy integer action decoded from the same
    /// payload — its integer coordinates stay untouched for receipts and for clients
    /// that never send `u`/`v` — and `targets` holds the float targets that take
    /// precedence when mapping into desktop logical coordinates.
    ///
    /// Kept as its own case so every legacy `ComputerAction` case keeps its exact
    /// shape and equality: decoding a payload without `u`/`v` yields the same value
    /// as before, byte for byte.
    indirect case normalizedPointer(base: ComputerAction, targets: NormalizedPointerTargets)

    public var kind: String {
        switch self {
        case .click: return "click"
        case .doubleClick: return "double_click"
        case .tripleClick: return "triple_click"
        case .hover: return "hover"
        case .mouseDown: return "mouse_down"
        case .mouseUp: return "mouse_up"
        case .drag: return "drag"
        case .scroll: return "scroll"
        case .type: return "type"
        case .key: return "key"
        case .pasteText: return "paste_text"
        case .wait: return "wait"
        case .axAction: return "ax_action"
        case .waitUntil: return "wait_until"
        case let .normalizedPointer(base, _): return base.kind
        }
    }

    public var observationId: String? {
        switch self {
        case let .click(obs, _, _, _, _, _),
             let .doubleClick(obs, _, _, _, _, _),
             let .tripleClick(obs, _, _, _, _, _),
             let .hover(obs, _, _, _),
             let .mouseDown(obs, _, _, _, _, _),
             let .mouseUp(obs, _, _, _, _, _),
             let .drag(obs, _, _, _, _, _, _, _, _, _),
             let .scroll(obs, _, _, _, _, _, _),
             let .type(obs, _),
             let .key(obs, _, _),
             let .wait(obs, _):
            return obs
        case let .pasteText(obs, _, _, _),
             let .axAction(obs, _, _, _),
             let .waitUntil(obs, _, _, _, _, _):
            return obs
        case let .normalizedPointer(base, _):
            return base.observationId
        }
    }

    /// Pointer actions with an explicit frame must resolve through a cached observation;
    /// frame-less pointer actions carry top-left screen coordinates in display points.
    public var pointerFrameId: String? {
        switch self {
        case let .click(_, fid, _, _, _, _),
             let .doubleClick(_, fid, _, _, _, _),
             let .tripleClick(_, fid, _, _, _, _),
             let .hover(_, fid, _, _),
             let .mouseDown(_, fid, _, _, _, _),
             let .mouseUp(_, fid, _, _, _, _),
             let .drag(_, fid, _, _, _, _, _, _, _, _),
             let .scroll(_, fid, _, _, _, _, _):
            return fid
        case let .normalizedPointer(base, _):
            return base.pointerFrameId
        default:
            return nil
        }
    }

    /// True for pointer actions without a `frame_id` (direct screen-point coordinates).
    public var isDirectPointerAction: Bool {
        switch self {
        case .click, .doubleClick, .tripleClick, .hover, .mouseDown, .mouseUp, .drag, .scroll:
            return pointerFrameId == nil
        case .normalizedPointer:
            return pointerFrameId == nil
        default:
            return false
        }
    }

    public var isKeyboardInput: Bool {
        switch self {
        case .type, .key, .pasteText:
            return true
        default:
            return false
        }
    }

    public static func decode(from value: JSONValue) throws -> ComputerAction {
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("Action must be a JSON object.")
        }
        guard case let .string(kind) = dict["kind"] else {
            throw RequestValidationError.invalidParams("Action missing string 'kind'.")
        }

        func optionalObservationId() throws -> String? {
            guard let raw = dict["observation_id"], raw != .null else { return nil }
            guard case let .string(observationId) = raw, !observationId.isEmpty else {
                throw RequestValidationError.invalidParams("Action '\(kind)' field 'observation_id' must be a non-empty string.")
            }
            return observationId
        }

        func requireObservationId() throws -> String {
            guard let observationId = try optionalObservationId() else {
                throw RequestValidationError.invalidParams("Action '\(kind)' missing non-empty 'observation_id'.")
            }
            return observationId
        }

        /// Pointer actions accept `frame_id` only together with an `observation_id`; omitting
        /// both selects direct screen-point coordinates.
        func optionalPointerFrame() throws -> (observationId: String?, frameId: String?) {
            let observationId = try optionalObservationId()
            guard let raw = dict["frame_id"], raw != .null else { return (observationId, nil) }
            guard case let .string(fid) = raw, !fid.isEmpty else {
                throw RequestValidationError.invalidParams("Pointer action '\(kind)' field 'frame_id' must be a non-empty string.")
            }
            guard observationId != nil else {
                throw RequestValidationError.invalidParams("Pointer action '\(kind)' with 'frame_id' requires non-empty 'observation_id'.")
            }
            return (observationId, fid)
        }

        func requireInt(_ key: String) throws -> Int {
            guard case let .int(v) = dict[key] else {
                throw RequestValidationError.invalidParams("Action '\(kind)' requires integer '\(key)'.")
            }
            return Int(v)
        }

        func optionalInt(_ key: String, default defaultValue: Int) throws -> Int {
            guard let v = dict[key], v != .null else { return defaultValue }
            guard case let .int(i) = v else {
                throw RequestValidationError.invalidParams("Action '\(kind)' field '\(key)' must be an integer.")
            }
            return Int(i)
        }

        func optionalButton(default defaultValue: MouseButton = .left, allowed: Set<MouseButton> = [.left, .right, .middle]) throws -> MouseButton {
            guard let v = dict["button"], v != .null else { return defaultValue }
            guard case let .string(raw) = v, let btn = MouseButton(rawValue: raw), allowed.contains(btn) else {
                throw RequestValidationError.invalidParams("Action '\(kind)' has invalid 'button'.")
            }
            return btn
        }

        func optionalModifiers() throws -> [String] {
            guard let v = dict["modifiers"], v != .null else { return [] }
            guard case let .array(arr) = v else {
                throw RequestValidationError.invalidParams("Action '\(kind)' field 'modifiers' must be an array.")
            }
            var rawMods: [String] = []
            for item in arr {
                guard case let .string(s) = item else {
                    throw RequestValidationError.invalidParams("Action '\(kind)' modifiers must be strings.")
                }
                rawMods.append(s)
            }
            return try CanonicalKeys.normalizeModifiers(rawMods)
        }

        func checkAllowedKeys(_ allowed: Set<String>) throws {
            for k in dict.keys where !allowed.contains(k) {
                throw RequestValidationError.unknownField("action.\(k)")
            }
        }

        /// Parses one optional normalized unit fraction (`u`/`v`): a finite JSON number in
        /// `[0, 1]`. JSON integers `0`/`1` are accepted as fractions; every other type or
        /// out-of-range value is rejected like any other malformed optional field.
        func unitFraction(_ source: [String: JSONValue], _ key: String, scope: String = "") throws -> Double? {
            guard let raw = source[key], raw != .null else { return nil }
            let value: Double
            switch raw {
            case let .double(d): value = d
            case let .int(i): value = Double(i)
            default:
                throw RequestValidationError.invalidParams(
                    "Action '\(kind)'\(scope) field '\(key)' must be a number in [0, 1]."
                )
            }
            guard value.isFinite, value >= 0, value <= 1 else {
                throw RequestValidationError.invalidParams(
                    "Action '\(kind)'\(scope) field '\(key)' must be in [0, 1]."
                )
            }
            return value
        }

        /// Parses an optional normalized `(u, v)` pair. Both or neither: a lone fraction is
        /// ambiguous and is rejected rather than silently ignored.
        func normalizedPair(
            _ source: [String: JSONValue],
            u uKey: String,
            v vKey: String,
            scope: String = ""
        ) throws -> NormalizedPoint? {
            let u = try unitFraction(source, uKey, scope: scope)
            let v = try unitFraction(source, vKey, scope: scope)
            guard u != nil || v != nil else { return nil }
            guard let u, let v else {
                throw RequestValidationError.invalidParams(
                    "Action '\(kind)'\(scope) requires both '\(uKey)' and '\(vKey)'."
                )
            }
            return NormalizedPoint(u: u, v: v)
        }

        /// Wraps a pointer action with the normalized targets it carried (when any);
        /// returns the untouched legacy action when none were supplied.
        func normalized(
            _ base: ComputerAction,
            point: NormalizedPoint? = nil,
            start: NormalizedPoint? = nil,
            end: NormalizedPoint? = nil,
            waypoints: [NormalizedPoint?] = []
        ) -> ComputerAction {
            guard point != nil || start != nil || end != nil
                || waypoints.contains(where: { $0 != nil })
            else { return base }
            return .normalizedPointer(
                base: base,
                targets: NormalizedPointerTargets(point: point, start: start, end: end, waypoints: waypoints)
            )
        }

        switch kind {
        case "click":
            try checkAllowedKeys(["kind", "observation_id", "frame_id", "x", "y", "u", "v", "button", "modifiers"])
            let pointer = try optionalPointerFrame()
            let base = ComputerAction.click(
                observationId: pointer.observationId,
                frameId: pointer.frameId,
                x: try requireInt("x"),
                y: try requireInt("y"),
                button: try optionalButton(),
                modifiers: try optionalModifiers()
            )
            return normalized(base, point: try normalizedPair(dict, u: "u", v: "v"))
        case "double_click":
            try checkAllowedKeys(["kind", "observation_id", "frame_id", "x", "y", "u", "v", "button", "modifiers"])
            let pointer = try optionalPointerFrame()
            let base = ComputerAction.doubleClick(
                observationId: pointer.observationId,
                frameId: pointer.frameId,
                x: try requireInt("x"),
                y: try requireInt("y"),
                button: try optionalButton(default: .left, allowed: [.left]),
                modifiers: try optionalModifiers()
            )
            return normalized(base, point: try normalizedPair(dict, u: "u", v: "v"))
        case "triple_click":
            try checkAllowedKeys(["kind", "observation_id", "frame_id", "x", "y", "u", "v", "button", "modifiers"])
            let pointer = try optionalPointerFrame()
            let base = ComputerAction.tripleClick(
                observationId: pointer.observationId,
                frameId: pointer.frameId,
                x: try requireInt("x"),
                y: try requireInt("y"),
                button: try optionalButton(),
                modifiers: try optionalModifiers()
            )
            return normalized(base, point: try normalizedPair(dict, u: "u", v: "v"))
        case "hover":
            try checkAllowedKeys(["kind", "observation_id", "frame_id", "x", "y", "u", "v"])
            let pointer = try optionalPointerFrame()
            let base = ComputerAction.hover(
                observationId: pointer.observationId,
                frameId: pointer.frameId,
                x: try requireInt("x"),
                y: try requireInt("y")
            )
            return normalized(base, point: try normalizedPair(dict, u: "u", v: "v"))
        case "mouse_down":
            try checkAllowedKeys(["kind", "observation_id", "frame_id", "x", "y", "u", "v", "button", "modifiers"])
            let pointer = try optionalPointerFrame()
            let base = ComputerAction.mouseDown(
                observationId: pointer.observationId,
                frameId: pointer.frameId,
                x: try requireInt("x"),
                y: try requireInt("y"),
                button: try optionalButton(),
                modifiers: try optionalModifiers()
            )
            return normalized(base, point: try normalizedPair(dict, u: "u", v: "v"))
        case "mouse_up":
            try checkAllowedKeys(["kind", "observation_id", "frame_id", "x", "y", "u", "v", "button", "modifiers"])
            let pointer = try optionalPointerFrame()
            let base = ComputerAction.mouseUp(
                observationId: pointer.observationId,
                frameId: pointer.frameId,
                x: try requireInt("x"),
                y: try requireInt("y"),
                button: try optionalButton(),
                modifiers: try optionalModifiers()
            )
            return normalized(base, point: try normalizedPair(dict, u: "u", v: "v"))
        case "drag":
            try checkAllowedKeys([
                "kind", "observation_id", "frame_id", "start_x", "start_y", "end_x", "end_y",
                "start_u", "start_v", "end_u", "end_v", "button", "duration_ms", "modifiers", "waypoints",
            ])
            let duration = try optionalInt("duration_ms", default: 500)
            guard duration >= 0 else {
                throw RequestValidationError.invalidParams("Drag 'duration_ms' must be >= 0.")
            }
            var waypoints: [PixelPoint] = []
            var waypointTargets: [NormalizedPoint?] = []
            if let wpVal = dict["waypoints"], wpVal != .null {
                guard case let .array(arr) = wpVal else {
                    throw RequestValidationError.invalidParams("Drag 'waypoints' must be an array of points.")
                }
                waypoints.reserveCapacity(arr.count)
                waypointTargets.reserveCapacity(arr.count)
                for item in arr {
                    guard case let .object(ptObj) = item,
                          case let .int(px) = ptObj["x"],
                          case let .int(py) = ptObj["y"]
                    else {
                        throw RequestValidationError.invalidParams("Each drag waypoint must be an object with integer 'x' and 'y'.")
                    }
                    for key in ptObj.keys where key != "x" && key != "y" && key != "u" && key != "v" {
                        throw RequestValidationError.unknownField("action.waypoints.\(key)")
                    }
                    waypoints.append(PixelPoint(x: Int(px), y: Int(py)))
                    waypointTargets.append(try normalizedPair(ptObj, u: "u", v: "v", scope: " waypoint"))
                }
            }
            let pointer = try optionalPointerFrame()
            let base = ComputerAction.drag(
                observationId: pointer.observationId,
                frameId: pointer.frameId,
                startX: try requireInt("start_x"),
                startY: try requireInt("start_y"),
                endX: try requireInt("end_x"),
                endY: try requireInt("end_y"),
                button: try optionalButton(),
                durationMs: duration,
                modifiers: try optionalModifiers(),
                waypoints: waypoints
            )
            return normalized(
                base,
                start: try normalizedPair(dict, u: "start_u", v: "start_v"),
                end: try normalizedPair(dict, u: "end_u", v: "end_v"),
                waypoints: waypointTargets
            )
        case "scroll":
            try checkAllowedKeys(["kind", "observation_id", "frame_id", "x", "y", "u", "v", "delta_x", "delta_y", "modifiers"])
            let dx = try optionalInt("delta_x", default: 0)
            let dy = try optionalInt("delta_y", default: 0)
            guard dx != 0 || dy != 0 else {
                throw RequestValidationError.invalidParams("Scroll requires non-zero 'delta_x' or 'delta_y'.")
            }
            let pointer = try optionalPointerFrame()
            let base = ComputerAction.scroll(
                observationId: pointer.observationId,
                frameId: pointer.frameId,
                x: try requireInt("x"),
                y: try requireInt("y"),
                deltaX: dx,
                deltaY: dy,
                modifiers: try optionalModifiers()
            )
            return normalized(base, point: try normalizedPair(dict, u: "u", v: "v"))
        case "type":
            try checkAllowedKeys(["kind", "observation_id", "text"])
            guard case let .string(text) = dict["text"], !text.isEmpty, text.count <= ComputerProtocol.maxTextLength else {
                throw RequestValidationError.invalidParams("Type action requires non-empty 'text' <= \(ComputerProtocol.maxTextLength) chars.")
            }
            return .type(observationId: try optionalObservationId(), text: text)
        case "key":
            try checkAllowedKeys(["kind", "observation_id", "keys", "phase"])
            guard case let .array(arr) = dict["keys"] else {
                throw RequestValidationError.invalidParams("Key action requires string array 'keys'.")
            }
            let rawKeys = try arr.map { item -> String in
                guard case let .string(s) = item else {
                    throw RequestValidationError.invalidParams("Key action 'keys' elements must be strings.")
                }
                return s
            }
            let phase: KeyPhase
            if let phaseVal = dict["phase"], phaseVal != .null {
                guard case let .string(rawPhase) = phaseVal, let parsed = KeyPhase(rawValue: rawPhase) else {
                    throw RequestValidationError.invalidParams("Key action 'phase' must be 'press', 'down', or 'up'.")
                }
                phase = parsed
            } else {
                phase = .press
            }
            return .key(observationId: try optionalObservationId(), keys: try CanonicalKeys.normalizeChord(rawKeys), phase: phase)
        case "paste_text":
            try checkAllowedKeys(["kind", "observation_id", "text", "keys", "clipboard_policy"])
            guard case let .string(text) = dict["text"], !text.isEmpty, text.count <= ComputerProtocol.maxTextLength else {
                throw RequestValidationError.invalidParams("paste_text requires non-empty 'text'.")
            }
            guard case let .string(policy) = dict["clipboard_policy"], policy == "overwrite" else {
                throw RequestValidationError.invalidParams("paste_text requires clipboard_policy == 'overwrite'.")
            }
            guard case let .array(arr) = dict["keys"] else {
                throw RequestValidationError.invalidParams("paste_text requires string array 'keys'.")
            }
            let rawKeys = try arr.map { item -> String in
                guard case let .string(s) = item else {
                    throw RequestValidationError.invalidParams("paste_text 'keys' elements must be strings.")
                }
                return s
            }
            return .pasteText(
                observationId: try requireObservationId(),
                text: text,
                keys: try CanonicalKeys.normalizeChord(rawKeys),
                clipboardPolicy: policy
            )
        case "wait":
            try checkAllowedKeys(["kind", "observation_id", "duration_ms"])
            let ms = try requireInt("duration_ms")
            guard ms >= 0 else {
                throw RequestValidationError.invalidParams("Wait 'duration_ms' must be >= 0.")
            }
            return .wait(observationId: try optionalObservationId(), durationMs: ms)
        case "ax_action":
            try checkAllowedKeys(["kind", "observation_id", "ref", "ax_op", "value"])
            guard case let .string(ref) = dict["ref"], Self.isValidAXRef(ref) else {
                throw RequestValidationError.invalidParams("ax_action requires valid 'ref' matching e1, e2, ... (no '@' prefix).")
            }
            guard case let .string(opRaw) = dict["ax_op"], let op = AXOperation(rawValue: opRaw) else {
                throw RequestValidationError.invalidParams("ax_action requires valid 'ax_op'.")
            }
            let val: String?
            if let v = dict["value"], v != .null {
                guard case let .string(s) = v else {
                    throw RequestValidationError.invalidParams("ax_action 'value' must be a string.")
                }
                val = s
            } else {
                val = nil
            }
            if op == .setValue && val == nil {
                throw RequestValidationError.invalidParams("ax_action 'set_value' requires 'value'.")
            }
            return .axAction(observationId: try requireObservationId(), ref: ref, axOp: op, value: val)
        case "wait_until":
            try checkAllowedKeys(["kind", "observation_id", "until", "match", "timeout_ms", "region", "threshold"])
            guard case let .string(untilRaw) = dict["until"], let until = WaitUntilCondition(rawValue: untilRaw) else {
                throw RequestValidationError.invalidParams("wait_until requires valid 'until'.")
            }
            let timeoutMs = try requireInt("timeout_ms")
            guard timeoutMs >= 1 else {
                throw RequestValidationError.invalidParams("wait_until 'timeout_ms' must be >= 1.")
            }
            let matchStr: String?
            if let m = dict["match"], m != .null {
                guard case let .string(s) = m else {
                    throw RequestValidationError.invalidParams("wait_until 'match' must be a string.")
                }
                matchStr = s
            } else {
                matchStr = nil
            }
            let region: Rect?
            if let r = dict["region"], r != .null {
                region = try r.decode(as: Rect.self)
            } else {
                region = nil
            }
            let threshold: Double?
            if let t = dict["threshold"], t != .null {
                switch t {
                case let .double(d):
                    guard d >= 0.0001 && d <= 1.0 else {
                        throw RequestValidationError.invalidParams("wait_until 'threshold' must be in 0.0001...1.0.")
                    }
                    threshold = d
                case let .int(i):
                    let d = Double(i)
                    guard d >= 0.0001 && d <= 1.0 else {
                        throw RequestValidationError.invalidParams("wait_until 'threshold' must be in 0.0001...1.0.")
                    }
                    threshold = d
                default:
                    throw RequestValidationError.invalidParams("wait_until 'threshold' must be a number.")
                }
            } else {
                threshold = nil
            }
            return .waitUntil(
                observationId: try requireObservationId(),
                until: until,
                match: matchStr,
                timeoutMs: timeoutMs,
                region: region,
                threshold: threshold
            )
        default:
            throw RequestValidationError.invalidParams("Unsupported action kind '\(kind)'.")
        }
    }

    public static func isValidAXRef(_ ref: String) -> Bool {
        guard ref.hasPrefix("e"), ref.count >= 2 else { return false }
        let suffix = ref.dropFirst()
        guard let n = Int(suffix), n >= 1, String(n) == suffix else { return false }
        return true
    }
}

// MARK: - Endpoint Params & Results

public struct StatusParams: Codable, Equatable, Sendable {
    public init() {}

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/status params must be a JSON object.")
        }
        if let firstUnknown = dict.keys.sorted().first {
            throw RequestValidationError.unknownField("params.\(firstUnknown)")
        }
    }
}

public struct ActParams: Decodable, Equatable, Sendable {
    public let action: ComputerAction
    public let settle: SettleMode?
    public let target: Target?
    public let returnDiff: Bool?
    public let returnScreenshot: Bool?

    public init(
        action: ComputerAction,
        settle: SettleMode? = nil,
        target: Target? = nil,
        returnDiff: Bool? = nil,
        returnScreenshot: Bool? = nil
    ) {
        self.action = action
        self.settle = settle
        self.target = target
        self.returnDiff = returnDiff
        self.returnScreenshot = returnScreenshot
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/act params must be a JSON object.")
        }
        let allowed: Set<String> = ["action", "settle", "target", "return_diff", "return_screenshot"]
        for key in dict.keys where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard let actionVal = dict["action"] else {
            throw RequestValidationError.invalidParams("/act requires 'action'.")
        }
        self.action = try ComputerAction.decode(from: actionVal)
        if let settleVal = dict["settle"], settleVal != .null {
            guard case let .string(raw) = settleVal, let mode = SettleMode(rawValue: raw) else {
                throw RequestValidationError.invalidParams("/act 'settle' must be 'none', 'change', or 'idle'.")
            }
            self.settle = mode
        } else {
            self.settle = nil
        }
        if let targetVal = dict["target"], targetVal != .null {
            self.target = try targetVal.decode(as: Target.self)
        } else {
            self.target = nil
        }
        if let diffVal = dict["return_diff"], diffVal != .null {
            guard case let .bool(flag) = diffVal else {
                throw RequestValidationError.invalidParams("/act 'return_diff' must be a boolean.")
            }
            self.returnDiff = flag
        } else {
            self.returnDiff = nil
        }
        if let shotVal = dict["return_screenshot"], shotVal != .null {
            guard case let .bool(flag) = shotVal else {
                throw RequestValidationError.invalidParams("/act 'return_screenshot' must be a boolean.")
            }
            self.returnScreenshot = flag
        } else {
            self.returnScreenshot = nil
        }
    }
}

public struct BatchParams: Decodable, Equatable, Sendable {
    public let actions: [ComputerAction]
    public let settle: SettleMode?
    public let target: Target?
    public let returnDiff: Bool?
    public let returnScreenshot: Bool?

    public init(
        actions: [ComputerAction],
        settle: SettleMode? = nil,
        target: Target? = nil,
        returnDiff: Bool? = nil,
        returnScreenshot: Bool? = nil
    ) {
        self.actions = actions
        self.settle = settle
        self.target = target
        self.returnDiff = returnDiff
        self.returnScreenshot = returnScreenshot
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/batch params must be a JSON object.")
        }
        let allowed: Set<String> = ["actions", "settle", "target", "return_diff", "return_screenshot"]
        for key in dict.keys where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .array(items) = dict["actions"],
              !items.isEmpty,
              items.count <= ComputerProtocol.maxBatchSize
        else {
            throw RequestValidationError.invalidParams(
                "/batch requires 'actions' array with 1...\(ComputerProtocol.maxBatchSize) entries."
            )
        }
        self.actions = try items.map { try ComputerAction.decode(from: $0) }
        if let settleVal = dict["settle"], settleVal != .null {
            guard case let .string(raw) = settleVal, let mode = SettleMode(rawValue: raw) else {
                throw RequestValidationError.invalidParams("/batch 'settle' must be 'none', 'change', or 'idle'.")
            }
            self.settle = mode
        } else {
            self.settle = nil
        }
        if let targetVal = dict["target"], targetVal != .null {
            self.target = try targetVal.decode(as: Target.self)
        } else {
            self.target = nil
        }
        if let diffVal = dict["return_diff"], diffVal != .null {
            guard case let .bool(flag) = diffVal else {
                throw RequestValidationError.invalidParams("/batch 'return_diff' must be a boolean.")
            }
            self.returnDiff = flag
        } else {
            self.returnDiff = nil
        }
        if let shotVal = dict["return_screenshot"], shotVal != .null {
            guard case let .bool(flag) = shotVal else {
                throw RequestValidationError.invalidParams("/batch 'return_screenshot' must be a boolean.")
            }
            self.returnScreenshot = flag
        } else {
            self.returnScreenshot = nil
        }
    }
}

// MARK: - User Pointer (display points + passive trail)

/// Accessibility element under the physical pointer at snapshot time.
public struct UserPointerElement: Codable, Equatable, Sendable {
    public let appId: String
    public let role: String?
    public let name: String?

    enum CodingKeys: String, CodingKey {
        case appId = "app_id"
        case role
        case name
    }

    public init(appId: String, role: String?, name: String?) {
        self.appId = appId
        self.role = role
        self.name = name
    }

    /// Explicit `null` for unknown `role`/`name` keeps the wire shape stable (`{app_id, role, name}`).
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(appId, forKey: .appId)
        try c.encode(role, forKey: .role)
        try c.encode(name, forKey: .name)
    }
}

/// The user's physical pointer at snapshot time: position in global top-left display points,
/// the display it is on, and the AX element under it (hit-test; `null` when unavailable).
public struct UserPointerContext: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let displayId: String?
    public let element: UserPointerElement?

    enum CodingKeys: String, CodingKey {
        case x
        case y
        case displayId = "display_id"
        case element
    }

    public init(x: Double, y: Double, displayId: String?, element: UserPointerElement?) {
        self.x = x
        self.y = y
        self.displayId = displayId
        self.element = element
    }

    /// `display_id` and `element` are always emitted (explicit `null` when unknown).
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(x, forKey: .x)
        try c.encode(y, forKey: .y)
        try c.encode(displayId, forKey: .displayId)
        try c.encode(element, forKey: .element)
    }
}

/// One pointer-trail waypoint / click marker on the wire.
/// `t_ms` is the age in milliseconds before the snapshot instant (0 = at snapshot, larger = older).
public struct PointerTrailWaypoint: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let tMs: Int

    enum CodingKeys: String, CodingKey {
        case x
        case y
        case tMs = "t_ms"
    }

    public init(x: Double, y: Double, tMs: Int) {
        self.x = x
        self.y = y
        self.tMs = tMs
    }
}

/// One dwell anchor on the wire: the pointer rested within the anchor radius of `(x, y)` from
/// `start_ms` ago until `end_ms` ago (`t_ms` convention: age in milliseconds before the
/// snapshot instant, so `start_ms - end_ms == duration_ms`).
public struct PointerTrailDwellWaypoint: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let startMs: Int
    public let endMs: Int
    public let durationMs: Int

    enum CodingKeys: String, CodingKey {
        case x
        case y
        case startMs = "start_ms"
        case endMs = "end_ms"
        case durationMs = "duration_ms"
    }

    public init(x: Double, y: Double, startMs: Int, endMs: Int, durationMs: Int) {
        self.x = x
        self.y = y
        self.startMs = startMs
        self.endMs = endMs
        self.durationMs = durationMs
    }
}

/// Wire payload for `observe.pointer_trail`: the bounded passive pointer trail clipped to
/// `span_s`. `bbox` is the bounding box of `points` in display points, `null` when empty.
/// `dwells` lists the same window's stop anchors and is omitted when there are none.
public struct PointerTrailPayload: Codable, Equatable, Sendable {
    public let spanS: Double
    public let points: [PointerTrailWaypoint]
    public let clicks: [PointerTrailWaypoint]
    public let bbox: Rect?
    public let dwells: [PointerTrailDwellWaypoint]?

    enum CodingKeys: String, CodingKey {
        case spanS = "span_s"
        case points
        case clicks
        case bbox
        case dwells
    }

    public init(
        spanS: Double,
        points: [PointerTrailWaypoint],
        clicks: [PointerTrailWaypoint],
        bbox: Rect?,
        dwells: [PointerTrailDwellWaypoint]? = nil
    ) {
        self.spanS = spanS
        self.points = points
        self.clicks = clicks
        self.bbox = bbox
        self.dwells = (dwells?.isEmpty ?? true) ? nil : dwells
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(spanS, forKey: .spanS)
        try c.encode(points, forKey: .points)
        try c.encode(clicks, forKey: .clicks)
        try c.encode(bbox, forKey: .bbox)
        try c.encodeIfPresent(dwells, forKey: .dwells)
    }
}

/// Pure composition helpers shared by the companion's `status`/`observe` handlers so the
/// pointer context and trail payload can be unit-tested without a live AX hit-test.
public enum UserPointerComposer {
    /// Display whose bounds contain `point` (top-left display points), first match wins.
    public static func displayID(for point: CGPoint, displays: [DisplayInfo]) -> String? {
        displays.first { display in
            let b = display.bounds
            return point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height
        }?.displayId
    }

    /// Builds `user_pointer`, or `nil` when no finite pointer position is available.
    public static func context(
        point: CGPoint?,
        displays: [DisplayInfo],
        element: UserPointerElement?
    ) -> UserPointerContext? {
        guard let point, point.x.isFinite, point.y.isFinite else { return nil }
        return UserPointerContext(
            x: Double(point.x),
            y: Double(point.y),
            displayId: displayID(for: point, displays: displays),
            element: element
        )
    }

    /// Converts a trail snapshot to the wire payload. Returns `nil` when `spanSeconds <= 0`
    /// (no history was requested).
    public static func trailPayload(from snapshot: PointerTrailSnapshot, spanSeconds: TimeInterval) -> PointerTrailPayload? {
        guard spanSeconds.isFinite, spanSeconds > 0 else { return nil }
        let now = snapshot.generatedAt
        func ageMs(_ t: TimeInterval) -> Int {
            max(0, Int(((now - t) * 1000).rounded()))
        }
        let points = snapshot.points.map { PointerTrailWaypoint(x: $0.x, y: $0.y, tMs: ageMs($0.t)) }
        let clicks = snapshot.clicks.map { PointerTrailWaypoint(x: $0.x, y: $0.y, tMs: ageMs($0.t)) }
        let bbox = snapshot.bbox.map {
            Rect(x: Double($0.minX), y: Double($0.minY), width: Double($0.width), height: Double($0.height))
        }
        let dwells = snapshot.dwells.map { dwell -> PointerTrailDwellWaypoint in
            let startMs = ageMs(dwell.start)
            let endMs = ageMs(dwell.end ?? now)
            return PointerTrailDwellWaypoint(
                x: dwell.x, y: dwell.y, startMs: startMs, endMs: endMs, durationMs: max(0, startMs - endMs)
            )
        }
        return PointerTrailPayload(
            spanS: snapshot.spanSeconds, points: points, clicks: clicks, bbox: bbox, dwells: dwells
        )
    }
}

public struct StatusResult: Codable, Equatable, Sendable {
    public let platform: String
    public let arch: String
    public let appVersion: String
    public let capabilities: [String]
    public let permissions: PermissionsStatus
    public let frontmostAppId: String?
    /// Absence means an older host, never an affirmative secure-input clearance.
    public let secureInput: Bool?
    public let displays: [DisplayInfo]
    public let activeLease: LeaseInfo?
    public let listening: Bool
    public let captureTier: Int
    /// Additive pointer context: current physical pointer position, display and element under it.
    public let userPointer: UserPointerContext?

    enum CodingKeys: String, CodingKey {
        case platform
        case arch
        case appVersion = "app_version"
        case capabilities
        case permissions
        case frontmostAppId = "frontmost_app_id"
        case secureInput = "secure_input"
        case displays
        case activeLease = "active_lease"
        case listening
        case captureTier = "capture_tier"
        case userPointer = "user_pointer"
    }

    public init(
        platform: String = "darwin",
        arch: String = DiscoveryRecord.currentArch,
        appVersion: String = ComputerProtocol.defaultAppVersion,
        capabilities: [String] = ComputerProtocol.defaultCapabilities,
        permissions: PermissionsStatus,
        frontmostAppId: String?,
        secureInput: Bool? = nil,
        displays: [DisplayInfo],
        activeLease: LeaseInfo?,
        listening: Bool,
        captureTier: Int,
        userPointer: UserPointerContext? = nil
    ) {
        self.platform = platform
        self.arch = arch
        self.appVersion = appVersion
        self.capabilities = capabilities
        self.permissions = permissions
        self.frontmostAppId = frontmostAppId
        self.secureInput = secureInput
        self.displays = displays
        self.activeLease = activeLease
        self.listening = listening
        self.captureTier = captureTier
        self.userPointer = userPointer
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(platform, forKey: .platform)
        try c.encode(arch, forKey: .arch)
        try c.encode(appVersion, forKey: .appVersion)
        try c.encode(capabilities, forKey: .capabilities)
        try c.encode(permissions, forKey: .permissions)
        try c.encode(frontmostAppId, forKey: .frontmostAppId)
        try c.encodeIfPresent(secureInput, forKey: .secureInput)
        try c.encode(displays, forKey: .displays)
        try c.encode(activeLease, forKey: .activeLease)
        try c.encode(listening, forKey: .listening)
        try c.encode(captureTier, forKey: .captureTier)
        try c.encodeIfPresent(userPointer, forKey: .userPointer)
    }
}

public enum AppsOperation: String, Codable, Equatable, Sendable {
    case list
    case focus
    case launch
    case move
    case resize
    case minimize
    case zoom
    case close

    public var isWindowManagement: Bool {
        switch self {
        case .move, .resize, .minimize, .zoom, .close:
            return true
        case .list, .focus, .launch:
            return false
        }
    }
}

public struct AppsParams: Codable, Equatable, Sendable {
    public let operation: AppsOperation
    public let target: Target?
    public let x: Double?
    public let y: Double?
    public let width: Double?
    public let height: Double?

    public init(
        operation: AppsOperation,
        target: Target? = nil,
        x: Double? = nil,
        y: Double? = nil,
        width: Double? = nil,
        height: Double? = nil
    ) {
        self.operation = operation
        self.target = target
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/apps params must be a JSON object.")
        }
        let allowed: Set<String> = ["operation", "target", "x", "y", "width", "height"]
        for key in dict.keys where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .string(rawOp) = dict["operation"], let op = AppsOperation(rawValue: rawOp) else {
            throw RequestValidationError.invalidParams("/apps requires valid 'operation'.")
        }
        self.operation = op
        if let targetVal = dict["target"], targetVal != .null {
            self.target = try targetVal.decode(as: Target.self)
        } else {
            self.target = nil
        }

        func parseOptionalFiniteDouble(_ key: String) throws -> Double? {
            guard let v = dict[key], v != .null else { return nil }
            switch v {
            case let .double(d):
                guard d.isFinite else {
                    throw RequestValidationError.invalidParams("/apps '\(key)' must be a finite number.")
                }
                return d
            case let .int(i):
                return Double(i)
            default:
                throw RequestValidationError.invalidParams("/apps '\(key)' must be a number or null.")
            }
        }

        let parsedX = try parseOptionalFiniteDouble("x")
        let parsedY = try parseOptionalFiniteDouble("y")
        let parsedWidth = try parseOptionalFiniteDouble("width")
        let parsedHeight = try parseOptionalFiniteDouble("height")

        if op == .move {
            guard parsedX != nil, parsedY != nil else {
                throw RequestValidationError.invalidParams("/apps 'move' requires finite 'x' and 'y'.")
            }
        }
        if op == .resize {
            guard let w = parsedWidth, let h = parsedHeight, w > 0, h > 0 else {
                throw RequestValidationError.invalidParams("/apps 'resize' requires positive finite 'width' and 'height'.")
            }
        }

        self.x = parsedX
        self.y = parsedY
        self.width = parsedWidth
        self.height = parsedHeight
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(operation, forKey: .operation)
        try c.encodeIfPresent(target, forKey: .target)
        try c.encodeIfPresent(x, forKey: .x)
        try c.encodeIfPresent(y, forKey: .y)
        try c.encodeIfPresent(width, forKey: .width)
        try c.encodeIfPresent(height, forKey: .height)
    }

    enum CodingKeys: String, CodingKey {
        case operation
        case target
        case x
        case y
        case width
        case height
    }
}

public struct AppsResult: Codable, Equatable, Sendable {
    public let apps: [AppInfo]
    public let focusedWindowId: String?

    enum CodingKeys: String, CodingKey {
        case apps
        case focusedWindowId = "focused_window_id"
    }

    public init(apps: [AppInfo], focusedWindowId: String?) {
        self.apps = apps
        self.focusedWindowId = focusedWindowId
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(apps, forKey: .apps)
        try c.encode(focusedWindowId, forKey: .focusedWindowId)
    }
}

public enum ObserveMode: String, Codable, Equatable, Sendable {
    case ax
    case axDiff = "ax_diff"
    case windowScreenshot = "window_screenshot"
    case screenshot
    case streamFrames = "stream_frames"
    case ocr
}

public struct ObserveParams: Codable, Equatable, Sendable {
    public let target: Target?
    public let mode: ObserveMode
    public let baseObservationId: String?
    public let maxDepth: Int?
    /// Additive node cap for `ax`/`ax_diff` observations (omitted by older clients).
    public let maxNodes: Int?
    public let lineBudget: Int?
    public let scale: Double?
    public let displayId: String?
    public let crop: Rect?
    public let maxEdge: Int?
    public let format: String?
    public let jpegQuality: Double?
    public let afterSeq: UInt64?
    public let waitMs: Int?
    public let maxFrames: Int?
    public let includeOcr: Bool?
    /// Additive pointer-history request: return `pointer_trail` for the last N seconds
    /// (0 or absent = no trail; protocol range `0...ComputerProtocol.maxPointerHistorySeconds`).
    public let pointerHistoryS: Double?

    enum CodingKeys: String, CodingKey {
        case target
        case mode
        case baseObservationId = "base_observation_id"
        case maxDepth = "max_depth"
        case maxNodes = "max_nodes"
        case lineBudget = "line_budget"
        case scale
        case displayId = "display_id"
        case crop
        case maxEdge = "max_edge"
        case format
        case jpegQuality = "jpeg_quality"
        case afterSeq = "after_seq"
        case waitMs = "wait_ms"
        case maxFrames = "max_frames"
        case includeOcr = "include_ocr"
        case pointerHistoryS = "pointer_history_s"
    }

    public init(
        target: Target? = nil,
        mode: ObserveMode,
        baseObservationId: String? = nil,
        maxDepth: Int? = nil,
        maxNodes: Int? = nil,
        lineBudget: Int? = nil,
        scale: Double? = nil,
        displayId: String? = nil,
        crop: Rect? = nil,
        maxEdge: Int? = nil,
        format: String? = nil,
        jpegQuality: Double? = nil,
        afterSeq: UInt64? = nil,
        waitMs: Int? = nil,
        maxFrames: Int? = nil,
        includeOcr: Bool? = nil,
        pointerHistoryS: Double? = nil
    ) {
        self.target = target
        self.mode = mode
        self.baseObservationId = baseObservationId
        self.maxDepth = maxDepth
        self.maxNodes = maxNodes
        self.lineBudget = lineBudget
        self.scale = scale
        self.displayId = displayId
        self.crop = crop
        self.maxEdge = maxEdge
        self.format = format
        self.jpegQuality = jpegQuality
        self.afterSeq = afterSeq
        self.waitMs = waitMs
        self.maxFrames = maxFrames
        self.includeOcr = includeOcr
        self.pointerHistoryS = pointerHistoryS
    }

    /// Rejects a `pointer_history_s` outside the protocol range (`0...max span`). Values inside
    /// the protocol range but beyond the buffer's configured span are clipped at snapshot time.
    public func validatePointerHistory() throws {
        guard let requested = pointerHistoryS else { return }
        guard requested.isFinite, requested >= 0, requested <= ComputerProtocol.maxPointerHistorySeconds else {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: "'pointer_history_s' must be between 0 and \(ComputerProtocol.maxPointerHistorySeconds) seconds."
            )
        }
    }

    /// Validates whether `target` may be omitted for the requested observation `mode`.
    /// Targetless capture is allowed ONLY for display-scoped `screenshot` or `ocr` with a non-empty `display_id`.
    public func validateTargetRequirement() throws {
        if target != nil {
            return
        }
        let hasDisplayId = !(displayId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        switch mode {
        case .screenshot:
            return
        case .ocr where hasDisplayId:
            return
        case .ax, .axDiff, .windowScreenshot, .streamFrames, .ocr:
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: "Observation mode '\(mode.rawValue)' requires 'target'."
            )
        }
    }
}

/// On-device Vision OCR text block with top-left coordinates in model-visible pixel space,
/// normalized `[0..1]` space, and optional top-left logical desktop space.
public struct OCRTextBlock: Codable, Equatable, Sendable {
    public let text: String
    public let confidence: Double
    public let bounds: Rect
    public let normalizedBounds: Rect
    public let desktopBounds: Rect?

    enum CodingKeys: String, CodingKey {
        case text
        case confidence
        case bounds
        case normalizedBounds = "normalized_bounds"
        case desktopBounds = "desktop_bounds"
    }

    public init(
        text: String,
        confidence: Double,
        bounds: Rect,
        normalizedBounds: Rect,
        desktopBounds: Rect? = nil
    ) {
        self.text = text
        self.confidence = confidence
        self.bounds = bounds
        self.normalizedBounds = normalizedBounds
        self.desktopBounds = desktopBounds
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(text, forKey: .text)
        try c.encode(confidence, forKey: .confidence)
        try c.encode(bounds, forKey: .bounds)
        try c.encode(normalizedBounds, forKey: .normalizedBounds)
        try c.encodeIfPresent(desktopBounds, forKey: .desktopBounds)
    }
}

public struct FramePayload: Codable, Equatable, Sendable {
    public let frameId: String
    public let mimeType: String
    public let dataB64: String?
    public let artifactPath: String?
    public let sha256: String?
    public let geometry: FrameGeometry

    enum CodingKeys: String, CodingKey {
        case frameId = "frame_id"
        case mimeType = "mime_type"
        case dataB64 = "data_b64"
        case artifactPath = "artifact_path"
        case sha256
        case geometry
    }

    public init(
        frameId: String,
        mimeType: String = "image/png",
        dataB64: String? = nil,
        artifactPath: String? = nil,
        sha256: String? = nil,
        geometry: FrameGeometry
    ) {
        self.frameId = frameId
        self.mimeType = mimeType
        self.dataB64 = dataB64
        self.artifactPath = artifactPath
        self.sha256 = sha256
        self.geometry = geometry
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(frameId, forKey: .frameId)
        try c.encode(mimeType, forKey: .mimeType)
        try c.encodeIfPresent(dataB64, forKey: .dataB64)
        try c.encodeIfPresent(artifactPath, forKey: .artifactPath)
        try c.encodeIfPresent(sha256, forKey: .sha256)
        try c.encode(geometry, forKey: .geometry)
    }
}

public struct ObservationResult: Codable, Equatable, Sendable {
    public let observationId: String
    public let target: Target?
    public let capturedAt: Double
    public let mode: ObserveMode
    public let tree: AXTree?
    public let frame: FramePayload?
    public let windowTitle: String?
    public let secureInput: Bool
    public let frames: [StreamFrameItem]?
    public let streamTelemetry: StreamTelemetry?
    public let ocrBlocks: [OCRTextBlock]?
    public let ocrLatencyMs: Double?
    /// Additive pointer context captured at observation time (omitted when unavailable).
    public let userPointer: UserPointerContext?
    /// Additive passive pointer trail, present only when `observe.pointer_history_s > 0`.
    public let pointerTrail: PointerTrailPayload?

    enum CodingKeys: String, CodingKey {
        case observationId = "observation_id"
        case target
        case capturedAt = "captured_at"
        case mode
        case tree
        case frame
        case windowTitle = "window_title"
        case secureInput = "secure_input"
        case frames
        case streamTelemetry = "stream_telemetry"
        case ocrBlocks = "ocr_blocks"
        case ocrLatencyMs = "ocr_latency_ms"
        case userPointer = "user_pointer"
        case pointerTrail = "pointer_trail"
    }

    public init(
        observationId: String,
        target: Target?,
        capturedAt: Double,
        mode: ObserveMode,
        tree: AXTree?,
        frame: FramePayload?,
        windowTitle: String? = nil,
        secureInput: Bool = false,
        frames: [StreamFrameItem]? = nil,
        streamTelemetry: StreamTelemetry? = nil,
        ocrBlocks: [OCRTextBlock]? = nil,
        ocrLatencyMs: Double? = nil,
        userPointer: UserPointerContext? = nil,
        pointerTrail: PointerTrailPayload? = nil
    ) {
        self.observationId = observationId
        self.target = target
        self.capturedAt = capturedAt
        self.mode = mode
        self.tree = tree
        self.frame = frame
        self.windowTitle = windowTitle
        self.secureInput = secureInput
        self.frames = frames
        self.streamTelemetry = streamTelemetry
        self.ocrBlocks = ocrBlocks
        self.ocrLatencyMs = ocrLatencyMs
        self.userPointer = userPointer
        self.pointerTrail = pointerTrail
    }

    /// Returns a copy carrying pointer context (existing fields win when the new value is nil).
    public func withPointerContext(
        userPointer: UserPointerContext?,
        pointerTrail: PointerTrailPayload?
    ) -> ObservationResult {
        ObservationResult(
            observationId: observationId,
            target: target,
            capturedAt: capturedAt,
            mode: mode,
            tree: tree,
            frame: frame,
            windowTitle: windowTitle,
            secureInput: secureInput,
            frames: frames,
            streamTelemetry: streamTelemetry,
            ocrBlocks: ocrBlocks,
            ocrLatencyMs: ocrLatencyMs,
            userPointer: userPointer ?? self.userPointer,
            pointerTrail: pointerTrail ?? self.pointerTrail
        )
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(observationId, forKey: .observationId)
        try c.encode(target, forKey: .target)
        try c.encode(capturedAt, forKey: .capturedAt)
        try c.encode(mode, forKey: .mode)
        try c.encodeIfPresent(tree, forKey: .tree)
        try c.encodeIfPresent(frame, forKey: .frame)
        try c.encodeIfPresent(windowTitle, forKey: .windowTitle)
        try c.encode(secureInput, forKey: .secureInput)
        try c.encodeIfPresent(frames, forKey: .frames)
        try c.encodeIfPresent(streamTelemetry, forKey: .streamTelemetry)
        try c.encodeIfPresent(ocrBlocks, forKey: .ocrBlocks)
        try c.encodeIfPresent(ocrLatencyMs, forKey: .ocrLatencyMs)
        try c.encodeIfPresent(userPointer, forKey: .userPointer)
        try c.encodeIfPresent(pointerTrail, forKey: .pointerTrail)
    }
}

/// Inline post-action screenshot returned directly in `/act` or `/batch` responses when
/// `return_screenshot: true`, eliminating an extra `observe` round-trip per step.
/// When consecutive frames for the same lease/target have identical pixel content,
/// `unchanged == true`, `imageBase64` is omitted (`nil`), and `observationId`/`frameId`
/// point to the reusable cached frame.
public struct InlineScreenshot: Codable, Equatable, Sendable {
    public let observationId: String
    public let frameId: String
    public let mimeType: String
    public let imageBase64: String?
    public let width: Int
    public let height: Int
    public let geometry: FrameGeometry
    public let windowTitle: String?
    public let sha256: String?
    public let unchanged: Bool?

    enum CodingKeys: String, CodingKey {
        case observationId = "observation_id"
        case frameId = "frame_id"
        case mimeType = "mime_type"
        case imageBase64 = "image_base64"
        case width
        case height
        case geometry
        case windowTitle = "window_title"
        case sha256
        case unchanged
    }

    public init(
        observationId: String,
        frameId: String,
        mimeType: String,
        imageBase64: String?,
        width: Int,
        height: Int,
        geometry: FrameGeometry,
        windowTitle: String? = nil,
        sha256: String? = nil,
        unchanged: Bool? = nil
    ) {
        self.observationId = observationId
        self.frameId = frameId
        self.mimeType = mimeType
        self.imageBase64 = imageBase64
        self.width = width
        self.height = height
        self.geometry = geometry
        self.windowTitle = windowTitle
        self.sha256 = sha256
        self.unchanged = unchanged
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(observationId, forKey: .observationId)
        try c.encode(frameId, forKey: .frameId)
        try c.encode(mimeType, forKey: .mimeType)
        try c.encodeIfPresent(imageBase64, forKey: .imageBase64)
        try c.encode(width, forKey: .width)
        try c.encode(height, forKey: .height)
        try c.encode(geometry, forKey: .geometry)
        try c.encodeIfPresent(windowTitle, forKey: .windowTitle)
        try c.encodeIfPresent(sha256, forKey: .sha256)
        try c.encodeIfPresent(unchanged, forKey: .unchanged)
    }

    /// Converts this internal inline screenshot into the strict wire `FramePayload` (`Frame`)
    /// when pixels changed, or returns `nil` when `unchanged == true` so callers omit
    /// `screenshot` on the wire and emit top-level observation/frame IDs + `screenshot_unchanged: true`.
    public var wireFrame: FramePayload? {
        guard unchanged != true else { return nil }
        return FramePayload(
            frameId: frameId,
            mimeType: mimeType,
            dataB64: imageBase64,
            artifactPath: nil,
            sha256: sha256,
            geometry: geometry
        )
    }
}

/// Thread-safe per-(lease, target) content-digest deduplicator for inline post-action
/// screenshots. When a newly captured frame's SHA-256 matches the previous frame for the
/// same lease/target AND that previous `(observation_id, frame_id)` is still cached for
/// pointer coordinate resolution, omits `image_base64` and returns `unchanged = true`.
public final class InlineScreenshotDeduplicator: @unchecked Sendable {
    private struct Entry {
        let leaseId: String
        let sha256: String
        let screenshot: InlineScreenshot
    }

    private let lock = NSLock()
    private var entriesByKey: [String: Entry] = [:]

    public init() {}

    public func resolve(
        leaseId: String,
        scopeKey: String,
        captured: InlineScreenshot,
        isFrameStillCached: (String, String) -> Bool
    ) -> (screenshot: InlineScreenshot, unchanged: Bool) {
        let digest = captured.sha256?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !digest.isEmpty else {
            return (captured, false)
        }
        let key = "\(leaseId)::\(scopeKey)"
        return lock.withLock {
            if let existing = entriesByKey[key],
               existing.sha256 == digest,
               isFrameStillCached(existing.screenshot.observationId, existing.screenshot.frameId)
            {
                let deduped = InlineScreenshot(
                    observationId: existing.screenshot.observationId,
                    frameId: existing.screenshot.frameId,
                    mimeType: existing.screenshot.mimeType,
                    imageBase64: nil,
                    width: existing.screenshot.width,
                    height: existing.screenshot.height,
                    geometry: existing.screenshot.geometry,
                    windowTitle: captured.windowTitle ?? existing.screenshot.windowTitle,
                    sha256: existing.sha256,
                    unchanged: true
                )
                return (deduped, true)
            }
            // Keep memory tightly bounded across long sessions.
            if entriesByKey.count > 16 {
                entriesByKey = entriesByKey.filter { $0.value.leaseId == leaseId }
            }
            entriesByKey[key] = Entry(leaseId: leaseId, sha256: digest, screenshot: captured)
            return (captured, false)
        }
    }

    public func clear(leaseId: String? = nil) {
        lock.withLock {
            if let leaseId {
                entriesByKey = entriesByKey.filter { $0.value.leaseId != leaseId }
            } else {
                entriesByKey.removeAll()
            }
        }
    }
}

public struct Receipt: Codable, Equatable, Sendable {
    public let actionKind: String
    /// Source observation id. Nil for `direct_actions` frame-less requests; the key is
    /// always emitted (null) so the wire shape stays stable for older clients.
    public let observationId: String?
    public let ok: Bool
    public let elapsedMs: Double
    public let settled: Bool
    public let newObservationId: String?
    public let details: [String: JSONValue]
    public let postObservation: ObservationResult?
    public let screenshot: FramePayload?
    public let frameId: String?
    public let screenshotUnchanged: Bool?

    enum CodingKeys: String, CodingKey {
        case actionKind = "action_kind"
        case observationId = "observation_id"
        case ok
        case elapsedMs = "elapsed_ms"
        case settled
        case newObservationId = "new_observation_id"
        case details
        case postObservation = "post_observation"
        case screenshot
        case frameId = "frame_id"
        case screenshotUnchanged = "screenshot_unchanged"
    }

    public init(
        actionKind: String,
        observationId: String?,
        ok: Bool = true,
        elapsedMs: Double = 0.0,
        settled: Bool = false,
        newObservationId: String? = nil,
        details: [String: JSONValue] = [:],
        postObservation: ObservationResult? = nil,
        screenshot: FramePayload? = nil,
        frameId: String? = nil,
        screenshotUnchanged: Bool? = nil
    ) {
        self.actionKind = actionKind
        self.observationId = observationId
        self.ok = ok
        self.elapsedMs = elapsedMs
        self.settled = settled
        self.newObservationId = newObservationId
        self.details = details
        self.postObservation = postObservation
        self.screenshot = screenshot
        self.frameId = frameId
        self.screenshotUnchanged = screenshotUnchanged
    }

    public init(
        actionKind: String,
        observationId: String?,
        ok: Bool = true,
        elapsedMs: Double = 0.0,
        executedAt: Double? = nil,
        resolvedPoint: PixelPoint? = nil,
        targetRef: String? = nil,
        settled: Bool = false,
        settleMode: String? = nil,
        newObservationId: String? = nil,
        postObservation: ObservationResult? = nil,
        screenshot: FramePayload? = nil,
        frameId: String? = nil,
        screenshotUnchanged: Bool? = nil,
        extraDetails: [String: JSONValue] = [:]
    ) {
        var extra = extraDetails
        if let executedAt {
            extra["executed_at"] = .double(executedAt)
        }
        if let resolvedPoint {
            extra["mapped_point"] = .object([
                "x": .integer(resolvedPoint.x),
                "y": .integer(resolvedPoint.y),
            ])
        }
        if let targetRef {
            extra["ref"] = .string(targetRef)
        }
        if let settleMode {
            extra["settle"] = .string(settleMode)
        }
        self.actionKind = actionKind
        self.observationId = observationId
        self.ok = ok
        self.elapsedMs = elapsedMs
        self.settled = settled
        self.newObservationId = newObservationId
        self.details = extra
        self.postObservation = postObservation
        self.screenshot = screenshot
        self.frameId = frameId
        self.screenshotUnchanged = screenshotUnchanged
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(actionKind, forKey: .actionKind)
        try c.encode(observationId, forKey: .observationId)
        try c.encode(ok, forKey: .ok)
        try c.encode(elapsedMs, forKey: .elapsedMs)
        try c.encode(settled, forKey: .settled)
        try c.encodeIfPresent(newObservationId, forKey: .newObservationId)
        try c.encode(details, forKey: .details)
        // Only emit `post_observation` / `screenshot` / `frame_id` / `screenshot_unchanged` when requested/set.
        try c.encodeIfPresent(postObservation, forKey: .postObservation)
        try c.encodeIfPresent(screenshot, forKey: .screenshot)
        try c.encodeIfPresent(frameId, forKey: .frameId)
        try c.encodeIfPresent(screenshotUnchanged, forKey: .screenshotUnchanged)
    }
}

public struct BatchResult: Codable, Equatable, Sendable {
    public let receipts: [Receipt]
    public let completed: Int
    public let failedIndex: Int?
    public let remaining: Int
    public let postObservation: ObservationResult?
    public let observationId: String?
    public let screenshot: FramePayload?
    public let frameId: String?
    public let screenshotUnchanged: Bool?

    enum CodingKeys: String, CodingKey {
        case receipts
        case completed
        case failedIndex = "failed_index"
        case remaining
        case postObservation = "post_observation"
        case observationId = "observation_id"
        case screenshot
        case frameId = "frame_id"
        case screenshotUnchanged = "screenshot_unchanged"
    }

    public init(
        receipts: [Receipt],
        completed: Int,
        failedIndex: Int?,
        remaining: Int,
        postObservation: ObservationResult? = nil,
        observationId: String? = nil,
        screenshot: FramePayload? = nil,
        frameId: String? = nil,
        screenshotUnchanged: Bool? = nil
    ) {
        self.receipts = receipts
        self.completed = completed
        self.failedIndex = failedIndex
        self.remaining = remaining
        self.postObservation = postObservation
        self.observationId = observationId
        self.screenshot = screenshot
        self.frameId = frameId
        self.screenshotUnchanged = screenshotUnchanged
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(receipts, forKey: .receipts)
        try c.encode(completed, forKey: .completed)
        try c.encode(failedIndex, forKey: .failedIndex)
        try c.encode(remaining, forKey: .remaining)
        try c.encodeIfPresent(postObservation, forKey: .postObservation)
        try c.encodeIfPresent(observationId, forKey: .observationId)
        try c.encodeIfPresent(screenshot, forKey: .screenshot)
        try c.encodeIfPresent(frameId, forKey: .frameId)
        try c.encodeIfPresent(screenshotUnchanged, forKey: .screenshotUnchanged)
    }
}

public enum LeaseOperation: String, Codable, Equatable, Sendable {
    case acquire
    case renew
    case release
}

public struct LeaseParams: Codable, Equatable, Sendable {
    public let operation: LeaseOperation
    public let mode: LeaseMode?
    public let target: Target?
    public let ttlSeconds: Int?
    public let captureStream: CaptureStreamConfig?

    enum CodingKeys: String, CodingKey {
        case operation
        case mode
        case target
        case ttlSeconds = "ttl_s"
        case captureStream = "capture_stream"
    }

    public init(
        operation: LeaseOperation,
        mode: LeaseMode? = nil,
        target: Target? = nil,
        ttlSeconds: Int? = nil,
        captureStream: CaptureStreamConfig? = nil
    ) {
        self.operation = operation
        self.mode = mode
        self.target = target
        self.ttlSeconds = ttlSeconds
        self.captureStream = captureStream
    }
}

public enum LeaseUpdateOperation: String, Codable, Equatable, Sendable {
    case renew
    case pauseStream = "pause_stream"
    case resumeStream = "resume_stream"
}

public struct LeaseUpdateParams: Codable, Equatable, Sendable {
    public let operation: LeaseUpdateOperation
    public let ttlSeconds: Int?

    enum CodingKeys: String, CodingKey {
        case operation
        case ttlSeconds = "ttl_s"
    }

    public init(operation: LeaseUpdateOperation, ttlSeconds: Int? = nil) {
        self.operation = operation
        self.ttlSeconds = ttlSeconds
    }
}

public struct LeaseUpdateResult: Codable, Equatable, Sendable {
    public let leaseId: String
    public let lease: LeaseInfo
    public let streamActive: Bool
    public let streamPaused: Bool

    enum CodingKeys: String, CodingKey {
        case leaseId = "lease_id"
        case lease
        case streamActive = "stream_active"
        case streamPaused = "stream_paused"
    }

    public init(leaseId: String, lease: LeaseInfo, streamActive: Bool, streamPaused: Bool) {
        self.leaseId = leaseId
        self.lease = lease
        self.streamActive = streamActive
        self.streamPaused = streamPaused
    }
}

public struct LeaseResult: Codable, Equatable, Sendable {
    public let leaseId: String
    public let lease: LeaseInfo?

    enum CodingKeys: String, CodingKey {
        case leaseId = "lease_id"
        case lease
    }

    public init(leaseId: String, lease: LeaseInfo?) {
        self.leaseId = leaseId
        self.lease = lease
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(leaseId, forKey: .leaseId)
        try c.encode(lease, forKey: .lease)
    }
}

public struct PermissionsGuideParams: Codable, Equatable, Sendable {
    public let permission: PermissionKind
    public let open: Bool

    public init(permission: PermissionKind, open: Bool) {
        self.permission = permission
        self.open = open
    }
}

public struct PermissionsGuideResult: Codable, Equatable, Sendable {
    public let permission: PermissionKind
    public let state: PermissionState
    public let opened: Bool
    public let restartRequired: Bool
    public let instructions: String

    enum CodingKeys: String, CodingKey {
        case permission
        case state
        case opened
        case restartRequired = "restart_required"
        case instructions
    }

    public init(
        permission: PermissionKind,
        state: PermissionState,
        opened: Bool,
        restartRequired: Bool,
        instructions: String
    ) {
        self.permission = permission
        self.state = state
        self.opened = opened
        self.restartRequired = restartRequired
        self.instructions = instructions
    }
}

public struct HUDShowParams: Codable, Equatable, Sendable {
    public let bindingId: String

    enum CodingKeys: String, CodingKey {
        case bindingId = "binding_id"
    }

    public init(bindingId: String) {
        self.bindingId = bindingId
    }
}

public struct HUDHideParams: Codable, Equatable, Sendable {
    public let voiceCapture: VoiceCaptureID?
    public let bindingId: String

    enum CodingKeys: String, CodingKey {
        case voiceCapture = "voice_capture"
        case bindingId = "binding_id"
    }

    public init(bindingId: String, voiceCapture: VoiceCaptureID? = nil) {
        self.voiceCapture = voiceCapture
        self.bindingId = bindingId
    }
}

public struct HUDDisplayParams: Codable, Equatable, Sendable {
    public let voiceCapture: VoiceCaptureID?
    public let bindingId: String
    public let messageId: String
    public let requestId: String?
    public let text: String
    public let step: String?
    public let speaking: Bool?
    public let state: String?
    /// Controls whether VoiceOver posts an announcement for this update. Defaults `true` when omitted
    /// (except streaming deltas which default `false` so VoiceOver announces the final answer once).
    public let announce: Bool?
    /// Explicit persistence override (e.g. `true` for streaming deltas or overflowed cards).
    public let persist: Bool?

    enum CodingKeys: String, CodingKey {
        case voiceCapture = "voice_capture"
        case bindingId = "binding_id"
        case messageId = "message_id"
        case requestId = "request_id"
        case text
        case step
        case speaking
        case state
        case announce
        case persist
    }

    public init(
        bindingId: String,
        messageId: String,
        requestId: String? = nil,
        text: String,
        step: String? = nil,
        speaking: Bool? = nil,
        state: String? = nil,
        voiceCapture: VoiceCaptureID? = nil,
        announce: Bool? = nil,
        persist: Bool? = nil
    ) {
        self.voiceCapture = voiceCapture
        self.bindingId = bindingId
        self.messageId = messageId
        self.requestId = requestId
        self.text = text
        self.step = step
        self.speaking = speaking
        self.state = state
        self.announce = announce
        self.persist = persist
    }
}

public struct HUDVisibilityResult: Codable, Equatable, Sendable {
    public let visible: Bool

    public init(visible: Bool) {
        self.visible = visible
    }
}

public struct HUDDisplayResult: Codable, Equatable, Sendable {
    public let displayed: Bool

    public init(displayed: Bool) {
        self.displayed = displayed
    }
}

/// Native press identity, echoed unchanged through polling, acknowledgement and capture.
/// Main-initiated standalone captures have their own generation but no Pill request.
public struct VoiceCaptureID: Codable, Equatable, Sendable {
    public let bindingId: String
    public let requestId: String?
    public let generation: String
    public let standalone: Bool?

    public init(bindingId: String, requestId: String?, generation: String, standalone: Bool? = nil) {
        self.bindingId = bindingId
        self.requestId = requestId
        self.generation = generation
        self.standalone = standalone
    }

    enum CodingKeys: String, CodingKey {
        case bindingId = "binding_id"
        case requestId = "request_id"
        case generation
        case standalone
    }
}

public struct VoiceToggleParams: Codable, Equatable, Sendable {
    public let voiceCapture: VoiceCaptureID?
    public let enabled: Bool
    public let bindingId: String
    /// Optional Stage B stream-squelch mode flag; defaults `nil`/`false` so legacy per-utterance WAV mode is preserved.
    public let streamMode: Bool?
    /// Live -> Stage A fallback only: discard pre-fallback buffered PCM and fence late `/voice/stream` adoption.
    public let discardLivePrefix: Bool?

    enum CodingKeys: String, CodingKey {
        case voiceCapture = "voice_capture"
        case enabled
        case bindingId = "binding_id"
        case streamMode = "stream_mode"
        case discardLivePrefix = "discard_live_prefix"
    }

    public init(
        enabled: Bool,
        bindingId: String,
        streamMode: Bool? = nil,
        voiceCapture: VoiceCaptureID? = nil,
        discardLivePrefix: Bool? = nil
    ) {
        self.voiceCapture = voiceCapture
        self.enabled = enabled
        self.bindingId = bindingId
        self.streamMode = streamMode
        self.discardLivePrefix = discardLivePrefix
    }
}

public struct VoiceStreamParams: Codable, Equatable, Sendable {
    public let voiceCapture: VoiceCaptureID?
    public let bindingId: String
    /// Stream-squelch mode flag for `POST /voice/stream` (defaults `true` when omitted).
    public let streamMode: Bool?

    enum CodingKeys: String, CodingKey {
        case voiceCapture = "voice_capture"
        case bindingId = "binding_id"
        case streamMode = "stream_mode"
    }

    public init(bindingId: String, streamMode: Bool? = nil, voiceCapture: VoiceCaptureID? = nil) {
        self.voiceCapture = voiceCapture
        self.bindingId = bindingId
        self.streamMode = streamMode
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/voice/stream params must be a JSON object.")
        }
        self.voiceCapture = try decoder.container(keyedBy: CodingKeys.self).decodeIfPresent(VoiceCaptureID.self, forKey: .voiceCapture)
        let allowed: Set<String> = ["voice_capture", "binding_id", "stream_mode"]
        for key in dict.keys where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .string(rawBinding) = dict["binding_id"],
              !rawBinding.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            throw RequestValidationError.invalidParams("/voice/stream 'binding_id' must be a non-empty string.")
        }
        self.bindingId = rawBinding

        if let modeVal = dict["stream_mode"], modeVal != .null {
            guard case let .bool(flag) = modeVal else {
                throw RequestValidationError.invalidParams("/voice/stream 'stream_mode' must be a boolean.")
            }
            self.streamMode = flag
        } else {
            self.streamMode = nil
        }
    }
}

/// Binary loopback frame types emitted over `POST /voice/stream` HTTP/1.1 chunked responses.
///
/// Wire format per frame (plan §3.2):
/// `[1-byte type][4-byte uint32 BE payload length][payload]`
/// - `0x01` (`pcm16`): `[uint64 LE client_sample_offset (8 B)][16 kHz mono signed PCM16 LE]`
///   — identical to Hop 1 binary WS payload so Electron main forwards verbatim with zero re-encoding.
/// - `0x02` (`silenceGap`): UTF-8 JSON `{"type":"audio.silence_gap","duration_ms":...,"pcm_offset_samples":...}`
/// - `0x03` (`keepalive`): UTF-8 JSON loopback control, never forwarded upstream:
///   `{"type":"keepalive","ts_ms":...}` (liveness) or `{"type":"stream.discard"}` (never
///   commit the abandoned utterance). Only a failed input adds `"reason":"input_failed"`.
public enum VoiceStreamFrameType: UInt8, Sendable, Equatable {
    case pcm16 = 0x01
    case silenceGap = 0x02
    case keepalive = 0x03
}

public struct VoiceStreamDecodedFrame: Sendable, Equatable {
    public let type: VoiceStreamFrameType
    public let payload: Data

    public init(type: VoiceStreamFrameType, payload: Data) {
        self.type = type
        self.payload = payload
    }
}

/// Deterministic zero-dependency encoder/decoder for `POST /voice/stream` framed loopback chunks.
public enum VoiceStreamWireCodec {
    public static let frameHeaderBytes: Int = 5
    public static let maxPayloadBytes: Int = 65_536 + 8
    public static let httpChunkTerminator = Data("0\r\n\r\n".utf8)

    public static func encodeFrame(type: VoiceStreamFrameType, payload: Data) -> Data {
        var out = Data(capacity: frameHeaderBytes + payload.count)
        out.append(type.rawValue)
        var beLen = UInt32(payload.count).bigEndian
        withUnsafeBytes(of: &beLen) { out.append(contentsOf: $0) }
        out.append(payload)
        return out
    }

    /// Encodes a `0x01` PCM16 frame whose payload is `[uint64 LE sampleOffset][PCM16 LE bytes]`.
    public static func encodePCMChunk(sampleOffset: UInt64, pcm16: [Int16]) -> Data {
        let pcmBytesCount = pcm16.count * MemoryLayout<Int16>.size
        var payload = Data(capacity: 8 + pcmBytesCount)
        var leOffset = sampleOffset.littleEndian
        withUnsafeBytes(of: &leOffset) { payload.append(contentsOf: $0) }
        payload.append(VoiceVADEngine.encodePCM16LE(pcm16))
        return encodeFrame(type: .pcm16, payload: payload)
    }

    /// Encodes a `0x02` JSON `audio.silence_gap` frame matching Hop 1's exact schema.
    public static func encodeSilenceGap(durationMs: Int, pcmOffsetSamples: UInt64) -> Data {
        let safeDuration = max(1, durationMs)
        let json = #"{"type":"audio.silence_gap","duration_ms":\#(safeDuration),"pcm_offset_samples":\#(pcmOffsetSamples)}"#
        return encodeFrame(type: .silenceGap, payload: Data(json.utf8))
    }

    /// Encodes a `0x03` JSON loopback keepalive frame.
    public static func encodeKeepalive(timestampMs: Int64) -> Data {
        let json = #"{"type":"keepalive","ts_ms":\#(timestampMs)}"#
        return encodeFrame(type: .keepalive, payload: Data(json.utf8))
    }

    /// Encodes the `0x03` JSON `stream.discard` control frame written immediately before EOF when
    /// the user abandons an utterance (Esc, Stop, HUD dismissed).
    ///
    /// Why in-band: the `direct_cancel` event travels on the separate `/direct/events` long-poll,
    /// so it can reach Electron main after the stream's EOF, by which time main has already sent
    /// `session.flush` and committed the half sentence. A marker on the stream itself is ordered
    /// before the EOF by construction. It reuses type `0x03` so a consumer that predates it reads
    /// it as a keepalive instead of failing the stream on an unknown frame type.
    public static func encodeDiscard(inputFailed: Bool = false) -> Data {
        // Keep the original marker byte-identical for a user stop. Only this fixed code
        // may cross the wire, never an audio device name or a platform error string.
        let marker = inputFailed
            ? #"{"type":"stream.discard","reason":"input_failed"}"#
            : #"{"type":"stream.discard"}"#
        return encodeFrame(type: .keepalive, payload: Data(marker.utf8))
    }

    /// Wraps raw frame bytes in a single HTTP/1.1 `Transfer-Encoding: chunked` chunk.
    public static func encodeHTTPChunk(_ bytes: Data) -> Data {
        guard !bytes.isEmpty else { return Data() }
        let prefix = Data(String(format: "%x\r\n", bytes.count).utf8)
        var out = Data(capacity: prefix.count + bytes.count + 2)
        out.append(prefix)
        out.append(bytes)
        out.append(contentsOf: [0x0D, 0x0A])
        return out
    }

    /// Decodes zero or more complete framed payloads from a contiguous buffer, returning decoded frames
    /// and the number of bytes consumed. Throws if an unknown frame type or oversized length is seen.
    public static func decodeFrames(from buffer: Data) throws -> (frames: [VoiceStreamDecodedFrame], consumed: Int) {
        var frames: [VoiceStreamDecodedFrame] = []
        var offset = buffer.startIndex
        while buffer.endIndex - offset >= frameHeaderBytes {
            let rawType = buffer[offset]
            guard let frameType = VoiceStreamFrameType(rawValue: rawType) else {
                throw ComputerAPIError(httpStatus: 400, code: "invalid_stream_frame", message: "Unknown stream frame type 0x\(String(rawType, radix: 16)).")
            }
            let b0 = UInt32(buffer[offset + 1]) << 24
            let b1 = UInt32(buffer[offset + 2]) << 16
            let b2 = UInt32(buffer[offset + 3]) << 8
            let b3 = UInt32(buffer[offset + 4])
            let payloadLen = Int(b0 | b1 | b2 | b3)
            guard payloadLen <= maxPayloadBytes else {
                throw ComputerAPIError(httpStatus: 400, code: "invalid_stream_frame", message: "Stream frame payload length \(payloadLen) exceeds ceiling.")
            }
            let totalNeeded = frameHeaderBytes + payloadLen
            guard buffer.endIndex - offset >= totalNeeded else {
                break
            }
            let payloadStart = offset + frameHeaderBytes
            let payloadEnd = payloadStart + payloadLen
            frames.append(VoiceStreamDecodedFrame(type: frameType, payload: Data(buffer[payloadStart..<payloadEnd])))
            offset = payloadEnd
        }
        return (frames, offset - buffer.startIndex)
    }
}

/// Server-verified Voice Lock live state that Electron main relays to the HUD (`POST /voice/cue`).
///
/// Why main drives these instead of the local VAD: in stream mode the companion's squelch opens at
/// 0.0025 RMS purely to save uplink, so it also opens for a bystander or a door closing. Only the
/// hub knows whether the enrolled user is speaking, and it says so on the live socket main owns.
public enum VoiceLiveCue: String, Codable, Equatable, Sendable, CaseIterable {
    /// Listening, nobody verified speaking (also the return from `verifying` and `reconnecting`).
    case listening
    /// The hub's voiceprint pre-gate matched the enrolled user: speech state plus barge-in.
    case speechDetected = "speech_detected"
    /// The user's speech ended and the hub is deciding whether to admit it.
    case verifying
    /// The upstream session dropped and is being re-established; nothing is being verified.
    case reconnecting
    /// A transcript was admitted and the agent's turn is running (Stop available).
    case working
    /// That turn ended without an answer card to show.
    case settled
    /// One utterance was refused; the microphone stays on.
    case refused
    /// Listening ended fail-closed; the microphone is off.
    case ended
}

public struct VoiceCueParams: Codable, Equatable, Sendable {
    public static let maxTextLength = 500

    public let voiceCapture: VoiceCaptureID?
    public let bindingId: String
    public let cue: VoiceLiveCue
    /// Machine code for `refused` / `ended` or a neutral `listening` retry hint. No speech text.
    public let code: String?
    /// Refusal sentence already localized by the daemon (`refused` only); never the user's words.
    public let text: String?
    /// Turn id for `working` / `settled` so Stop cancels the right request.
    public let requestId: String?
    /// Finalized admitted user words alongside `cue: "working"`, displayed solely in the Pill's
    /// empty input field as `"You: <words>"` (never in ResponseCard; typed drafts always win).
    public let userText: String?

    enum CodingKeys: String, CodingKey {
        case voiceCapture = "voice_capture"
        case bindingId = "binding_id"
        case cue
        case code
        case text
        case requestId = "request_id"
        case userText = "user_text"
    }

    public init(
        bindingId: String,
        cue: VoiceLiveCue,
        code: String? = nil,
        text: String? = nil,
        requestId: String? = nil,
        voiceCapture: VoiceCaptureID? = nil,
        userText: String? = nil
    ) {
        self.voiceCapture = voiceCapture
        self.bindingId = bindingId
        self.cue = cue
        self.code = code
        self.text = text
        self.requestId = requestId
        self.userText = userText
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/voice/cue params must be a JSON object.")
        }
        self.voiceCapture = try decoder.container(keyedBy: CodingKeys.self).decodeIfPresent(VoiceCaptureID.self, forKey: .voiceCapture)
        let allowed: Set<String> = ["voice_capture", "binding_id", "cue", "code", "text", "request_id", "user_text"]
        for key in dict.keys where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .string(rawBinding) = dict["binding_id"],
              !rawBinding.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            throw RequestValidationError.invalidParams("/voice/cue 'binding_id' must be a non-empty string.")
        }
        self.bindingId = rawBinding
        guard case let .string(rawCue) = dict["cue"], let parsedCue = VoiceLiveCue(rawValue: rawCue) else {
            throw RequestValidationError.invalidParams("/voice/cue requires a valid 'cue'.")
        }
        self.cue = parsedCue

        func optionalString(_ key: String, maxLength: Int) throws -> String? {
            guard let raw = dict[key], raw != .null else { return nil }
            guard case let .string(str) = raw, str.count <= maxLength else {
                throw RequestValidationError.invalidParams("/voice/cue '\(key)' must be a string of at most \(maxLength) characters.")
            }
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        self.code = try optionalString("code", maxLength: 64)
        self.text = try optionalString("text", maxLength: Self.maxTextLength)
        self.requestId = try optionalString("request_id", maxLength: 64)
        self.userText = try optionalString("user_text", maxLength: Self.maxTextLength)
    }
}

public struct VoiceCueResult: Codable, Equatable, Sendable {
    /// `false` when the cue named a binding the HUD no longer shows (a cue never reopens the HUD).
    public let applied: Bool

    public init(applied: Bool) {
        self.applied = applied
    }
}

/// Maps the machine codes main sends with `ended` / `refused` cues to `Localizable.strings` keys.
///
/// Kept in `ComputerCore` (not the AppKit target) so the test target can prove every code resolves
/// to a key that exists in the English table; a missing key would otherwise show its own name.
public enum VoiceLockHUDCopy {
    public static let endedCodes: [String] = [
        "insufficient_credits",
        "stream_limit_reached",
        "superseded",
        "voice_not_enabled",
        "voice_profile_not_found",
        "voice_profile_recalibration_required",
        "personal_auth_required",
        "microphone_unavailable",
        "startup_failed",
        "live_unavailable",
    ]

    /// Unknown codes fall back to the service-trouble sentence: it is true of any fail-closed
    /// ending (the speaker could not be verified, listening stopped) and names no cause we
    /// cannot vouch for. It deliberately promises nothing about what was or was not sent: audio
    /// may already have been uploaded, and earlier requests may already have been accepted.
    public static func endedKey(forCode code: String?) -> String {
        switch code {
        case "insufficient_credits": return "voice_lock.ended.insufficient_credits"
        case "stream_limit_reached": return "voice_lock.ended.stream_limit_reached"
        case "superseded": return "voice_lock.ended.superseded"
        case "voice_not_enabled": return "voice_lock.ended.voice_not_enabled"
        case "microphone_unavailable": return "voice_lock.ended.microphone_unavailable"
        case "startup_failed": return "voice_lock.ended.startup_failed"
        case "voice_profile_not_found", "voice_profile_recalibration_required":
            return "voice_lock.ended.profile_needed"
        case "personal_auth_required": return "voice_lock.ended.personal_auth"
        default: return "voice_lock.ended.unavailable"
        }
    }

    /// `superseded` is a handoff the user caused elsewhere, not a failure: it self-dismisses.
    public static func endedCardPersists(forCode code: String?) -> Bool {
        code != "superseded"
    }

    public static func refusedKey(forCode code: String?) -> String {
        code == "approval_pending" ? "voice_lock.refused.approval_pending" : "voice_lock.refused.generic"
    }

    /// Non-Voice-Lock operational end codes that may still surface a brief HUD notice.
    /// Every Voice Lock, billing/quota, startup, or unknown code is suppressed silently
    /// so Voice Lock failure never shows a HUD error card.
    private static let visibleEndedOperationalCodes: Set<String> = [
        "microphone_unavailable",
        "superseded",
        "voice_not_enabled",
    ]

    /// Voice Lock fails open silently: never show a HUD error card for Voice Lock,
    /// startup, billing/quota, or unknown end codes. Only explicit non-Voice-Lock
    /// operational notices (`microphone_unavailable`, `superseded`, `voice_not_enabled`)
    /// may surface on the HUD.
    public static func shouldSuppressEndedNotice(forCode code: String?) -> Bool {
        guard let raw = code?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return true
        }
        return !visibleEndedOperationalCodes.contains(raw)
    }
}

public struct VoiceToggleResult: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let sessionId: String

    enum CodingKeys: String, CodingKey {
        case enabled
        case sessionId = "session_id"
    }

    public init(enabled: Bool, sessionId: String) {
        self.enabled = enabled
        self.sessionId = sessionId
    }
}

public enum VoiceSampleAction: String, Codable, Equatable, Sendable {
    case start
    case stop
    case cancel
}

public struct VoiceSampleParams: Codable, Equatable, Sendable {
    public static let minMaxDurationMs: Int = 3_000
    public static let maxMaxDurationMs: Int = 15_000
    public static let defaultMaxDurationMs: Int = 10_000

    public let action: VoiceSampleAction
    public let sampleId: String?
    public let maxDurationMs: Int?

    enum CodingKeys: String, CodingKey {
        case action
        case sampleId = "sample_id"
        case maxDurationMs = "max_duration_ms"
    }

    public var clampedMaxDurationMs: Int {
        let raw = maxDurationMs ?? Self.defaultMaxDurationMs
        return Swift.max(Self.minMaxDurationMs, Swift.min(Self.maxMaxDurationMs, raw))
    }

    public init(action: VoiceSampleAction, sampleId: String? = nil, maxDurationMs: Int? = nil) {
        self.action = action
        self.sampleId = sampleId
        if let maxDurationMs {
            self.maxDurationMs = Swift.max(Self.minMaxDurationMs, Swift.min(Self.maxMaxDurationMs, maxDurationMs))
        } else {
            self.maxDurationMs = nil
        }
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/voice/sample params must be a JSON object.")
        }
        let allowed: Set<String> = ["action", "sample_id", "max_duration_ms"]
        for key in dict.keys where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .string(rawAction) = dict["action"],
              let parsedAction = VoiceSampleAction(rawValue: rawAction)
        else {
            throw RequestValidationError.invalidParams("/voice/sample 'action' must be one of: start, stop, cancel.")
        }
        self.action = parsedAction

        if let sampleVal = dict["sample_id"], sampleVal != .null {
            guard case let .string(sid) = sampleVal, !sid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw RequestValidationError.invalidParams("/voice/sample 'sample_id' must be a non-empty string.")
            }
            self.sampleId = sid
        } else {
            self.sampleId = nil
        }

        if let durVal = dict["max_duration_ms"], durVal != .null {
            guard case let .int(v) = durVal, v > 0 else {
                throw RequestValidationError.invalidParams("/voice/sample 'max_duration_ms' must be a positive integer.")
            }
            let clamped = Swift.max(Int64(Self.minMaxDurationMs), Swift.min(Int64(Self.maxMaxDurationMs), v))
            self.maxDurationMs = Int(clamped)
        } else {
            self.maxDurationMs = nil
        }
    }
}

public struct VoiceSampleResult: Codable, Equatable, Sendable {
    public let recording: Bool
    public let sampleId: String?
    public let cancelled: Bool?
    public let audioB64: String?
    public let sampleRate: Int?
    public let durationMs: Int?
    public let peakRms: Double?

    enum CodingKeys: String, CodingKey {
        case recording
        case sampleId = "sample_id"
        case cancelled
        case audioB64 = "audio_b64"
        case sampleRate = "sample_rate"
        case durationMs = "duration_ms"
        case peakRms = "peak_rms"
    }

    public init(
        recording: Bool,
        sampleId: String? = nil,
        cancelled: Bool? = nil,
        audioB64: String? = nil,
        sampleRate: Int? = nil,
        durationMs: Int? = nil,
        peakRms: Double? = nil
    ) {
        self.recording = recording
        self.sampleId = sampleId
        self.cancelled = cancelled
        self.audioB64 = audioB64
        self.sampleRate = sampleRate
        self.durationMs = durationMs
        self.peakRms = peakRms
    }
}

public struct RestartParams: Decodable, Equatable, Sendable {
    public let reason: String
    public let respawnSelf: Bool

    public init(reason: String, respawnSelf: Bool = false) {
        self.reason = reason
        self.respawnSelf = respawnSelf
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/restart params must be a JSON object.")
        }
        for key in dict.keys where key != "reason" && key != "respawn_self" {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .string(reason) = dict["reason"], !reason.isEmpty else {
            throw RequestValidationError.invalidParams("/restart requires non-empty 'reason'.")
        }
        self.reason = reason
        if let respawnVal = dict["respawn_self"], respawnVal != .null {
            guard case let .bool(flag) = respawnVal else {
                throw RequestValidationError.invalidParams("/restart 'respawn_self' must be a boolean.")
            }
            self.respawnSelf = flag
        } else {
            self.respawnSelf = false
        }
    }
}

public struct RestartResult: Codable, Equatable, Sendable {
    public let accepted: Bool
    public let oldInstanceId: String

    enum CodingKeys: String, CodingKey {
        case accepted
        case oldInstanceId = "old_instance_id"
    }

    public init(accepted: Bool, oldInstanceId: String) {
        self.accepted = accepted
        self.oldInstanceId = oldInstanceId
    }
}

// MARK: - Locked Direct-UI Shortcut & Authenticated Event Channel Contracts

public struct ShortcutConfigureParams: Decodable, Equatable, Sendable {
    public let shortcut: String
    public let enabled: Bool

    public init(shortcut: String, enabled: Bool) {
        self.shortcut = shortcut
        self.enabled = enabled
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/shortcut/configure params must be a JSON object.")
        }
        for key in dict.keys where key != "shortcut" && key != "enabled" {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .string(shortcut) = dict["shortcut"] else {
            throw RequestValidationError.invalidParams("/shortcut/configure requires 'shortcut' string.")
        }
        guard case let .bool(enabled) = dict["enabled"] else {
            throw RequestValidationError.invalidParams("/shortcut/configure requires 'enabled' boolean.")
        }
        self.shortcut = shortcut
        self.enabled = enabled
    }
}

public struct ShortcutConfigureResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let registered: Bool
    public let shortcut: String
    public let enabled: Bool
    public let error: String?

    enum CodingKeys: String, CodingKey {
        case ok
        case registered
        case shortcut
        case enabled
        case error
    }

    public init(ok: Bool = true, registered: Bool, shortcut: String, enabled: Bool, error: String? = nil) {
        self.ok = ok
        self.registered = registered
        self.shortcut = shortcut
        self.enabled = enabled
        self.error = error
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(ok, forKey: .ok)
        try c.encode(registered, forKey: .registered)
        try c.encode(shortcut, forKey: .shortcut)
        try c.encode(enabled, forKey: .enabled)
        try c.encode(error, forKey: .error)
    }
}

public enum ShortcutTestMode: String, Codable, Equatable, Sendable {
    case arm
    case status
    case cancel
}

public struct ShortcutTestParams: Decodable, Equatable, Sendable {
    public let mode: ShortcutTestMode

    public init(mode: ShortcutTestMode) {
        self.mode = mode
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/shortcut/test params must be a JSON object.")
        }
        for key in dict.keys where key != "mode" {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .string(raw) = dict["mode"], let mode = ShortcutTestMode(rawValue: raw) else {
            throw RequestValidationError.invalidParams("/shortcut/test 'mode' must be 'arm', 'status', or 'cancel'.")
        }
        self.mode = mode
    }
}

public struct ShortcutTestResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let armed: Bool
    public let registered: Bool
    public let shortcut: String
    public let deliveryCount: Int
    public let lastDeliveredAt: Double?

    enum CodingKeys: String, CodingKey {
        case ok
        case armed
        case registered
        case shortcut
        case deliveryCount = "delivery_count"
        case lastDeliveredAt = "last_delivered_at"
    }

    public init(
        ok: Bool = true,
        armed: Bool,
        registered: Bool,
        shortcut: String,
        deliveryCount: Int,
        lastDeliveredAt: Double?
    ) {
        self.ok = ok
        self.armed = armed
        self.registered = registered
        self.shortcut = shortcut
        self.deliveryCount = deliveryCount
        self.lastDeliveredAt = lastDeliveredAt
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(ok, forKey: .ok)
        try c.encode(armed, forKey: .armed)
        try c.encode(registered, forKey: .registered)
        try c.encode(shortcut, forKey: .shortcut)
        try c.encode(deliveryCount, forKey: .deliveryCount)
        try c.encode(lastDeliveredAt, forKey: .lastDeliveredAt)
    }
}

public struct DirectEventsParams: Decodable, Equatable, Sendable {
    public let afterSeq: Int
    public let ackSeq: Int
    public let waitMs: Int?
    /// Electron main's standing declaration of who starts listening when the Pill mic is pressed.
    /// `true`: Voice Lock live mode is available, so the press is sent to main as a `voice_toggle`
    /// event and main picks the mode. `false`: the Pill enables capture locally, as it always has.
    /// `nil` (absent, e.g. an older main): leave the last declaration untouched.
    /// Carried on the long-poll so it is re-stated on every request and a restarted companion
    /// learns it on main's first poll, with no extra endpoint to keep in sync.
    public let hostVoiceRouting: Bool?

    public var clampedWaitMs: Int {
        max(0, min(ComputerProtocol.maxDirectEventsWaitMs, waitMs ?? 0))
    }

    public init(afterSeq: Int = 0, ackSeq: Int = 0, waitMs: Int? = nil, hostVoiceRouting: Bool? = nil) {
        self.afterSeq = afterSeq
        self.ackSeq = ackSeq
        self.hostVoiceRouting = hostVoiceRouting
        if let waitMs {
            self.waitMs = max(0, min(ComputerProtocol.maxDirectEventsWaitMs, waitMs))
        } else {
            self.waitMs = nil
        }
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/direct/events params must be a JSON object.")
        }
        let allowed: Set<String> = ["after_seq", "ack_seq", "wait_ms", "host_voice_routing"]
        for key in dict.keys where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        if let routingVal = dict["host_voice_routing"], routingVal != .null {
            guard case let .bool(v) = routingVal else {
                throw RequestValidationError.invalidParams("/direct/events 'host_voice_routing' must be a boolean.")
            }
            self.hostVoiceRouting = v
        } else {
            self.hostVoiceRouting = nil
        }
        if let afterVal = dict["after_seq"], afterVal != .null {
            guard case let .int(v) = afterVal, v >= 0 else {
                throw RequestValidationError.invalidParams("/direct/events 'after_seq' must be a non-negative integer.")
            }
            self.afterSeq = Int(v)
        } else {
            self.afterSeq = 0
        }
        if let ackVal = dict["ack_seq"], ackVal != .null {
            guard case let .int(v) = ackVal, v >= 0 else {
                throw RequestValidationError.invalidParams("/direct/events 'ack_seq' must be a non-negative integer.")
            }
            self.ackSeq = Int(v)
        } else {
            self.ackSeq = 0
        }
        if let waitVal = dict["wait_ms"], waitVal != .null {
            guard case let .int(v) = waitVal, v >= 0 else {
                throw RequestValidationError.invalidParams("/direct/events 'wait_ms' must be a non-negative integer.")
            }
            self.waitMs = Int(min(Int64(ComputerProtocol.maxDirectEventsWaitMs), max(0, v)))
        } else {
            self.waitMs = nil
        }
    }
}

public struct VoiceLatencyMetrics: Codable, Equatable, Sendable {
    public let onsetDetectMs: Double
    public let eosDetectMs: Double
    public let trimSavedMs: Double
    public let queueWaitMs: Double?
    public let audioDurationMs: Double

    enum CodingKeys: String, CodingKey {
        case onsetDetectMs = "onset_detect_ms"
        case eosDetectMs = "eos_detect_ms"
        case trimSavedMs = "trim_saved_ms"
        case queueWaitMs = "queue_wait_ms"
        case audioDurationMs = "audio_duration_ms"
    }

    public init(
        onsetDetectMs: Double,
        eosDetectMs: Double,
        trimSavedMs: Double,
        queueWaitMs: Double? = nil,
        audioDurationMs: Double
    ) {
        self.onsetDetectMs = onsetDetectMs
        self.eosDetectMs = eosDetectMs
        self.trimSavedMs = trimSavedMs
        self.queueWaitMs = queueWaitMs
        self.audioDurationMs = audioDurationMs
    }

    public func withQueueWaitMs(_ measuredQueueWaitMs: Double) -> VoiceLatencyMetrics {
        VoiceLatencyMetrics(
            onsetDetectMs: onsetDetectMs,
            eosDetectMs: eosDetectMs,
            trimSavedMs: trimSavedMs,
            queueWaitMs: measuredQueueWaitMs,
            audioDurationMs: audioDurationMs
        )
    }
}

public enum DirectEventKind: String, Codable, Equatable, Sendable {
    case directSubmit = "direct_submit"
    case voiceOnset = "voice_onset"
    case voiceUtterance = "voice_utterance"
    case directCancel = "direct_cancel"
    case shortcutDelivered = "shortcut_delivered"
    case restartRequested = "restart_requested"
    /// The Pill mic was pressed while Electron main has declared host voice routing: main must
    /// claim the request (`/direct/ack`) and then start listening in the mode it chooses.
    case voiceToggle = "voice_toggle"
    /// One-click mute from full pill or 40x40 compact mic: audio capture already stopped locally
    /// while preserving the warm session lease, persistent SSE stream, and active Computer task.
    case voiceMute = "voice_mute"
    /// One-click unmute from muted state: asks Electron main to immediately resume listening on
    /// the warm dedicated session lease (<150ms, 0 ensure calls).
    case voiceUnmute = "voice_unmute"
}

public struct DirectEvent: Codable, Equatable, Sendable {
    public let voiceCapture: VoiceCaptureID?
    public let seq: Int
    public let kind: DirectEventKind
    public let requestId: String?
    public let bindingId: String?
    public let text: String?
    public let audioB64: String?
    public let sampleRate: Int?
    public let reason: String?
    public let shortcut: String?
    public let deliveryCount: Int?
    public let timestamp: Double
    public let voiceMetrics: VoiceLatencyMetrics?
    /// Requested microphone state for `voice_toggle`; `nil` (and omitted from JSON) on every other kind.
    public let enabled: Bool?

    enum CodingKeys: String, CodingKey {
        case voiceCapture = "voice_capture"
        case seq
        case kind
        case requestId = "request_id"
        case bindingId = "binding_id"
        case text
        case audioB64 = "audio_b64"
        case sampleRate = "sample_rate"
        case reason
        case shortcut
        case deliveryCount = "delivery_count"
        case timestamp
        case voiceMetrics = "voice_metrics"
        case enabled
    }

    public init(
        seq: Int,
        kind: DirectEventKind,
        requestId: String? = nil,
        bindingId: String? = nil,
        text: String? = nil,
        audioB64: String? = nil,
        sampleRate: Int? = nil,
        reason: String? = nil,
        shortcut: String? = nil,
        deliveryCount: Int? = nil,
        timestamp: Double = Date().timeIntervalSince1970,
        voiceMetrics: VoiceLatencyMetrics? = nil,
        enabled: Bool? = nil,
        voiceCapture: VoiceCaptureID? = nil
    ) {
        self.voiceCapture = voiceCapture
        self.seq = seq
        self.kind = kind
        self.requestId = requestId
        self.bindingId = bindingId
        self.text = text
        self.audioB64 = audioB64
        self.sampleRate = sampleRate
        self.reason = reason
        self.shortcut = shortcut
        self.deliveryCount = deliveryCount
        self.timestamp = timestamp
        self.voiceMetrics = voiceMetrics
        self.enabled = enabled
    }

    public func withVoiceMetrics(_ metrics: VoiceLatencyMetrics?) -> DirectEvent {
        DirectEvent(
            seq: seq,
            kind: kind,
            requestId: requestId,
            bindingId: bindingId,
            text: text,
            audioB64: audioB64,
            sampleRate: sampleRate,
            reason: reason,
            shortcut: shortcut,
            deliveryCount: deliveryCount,
            timestamp: timestamp,
            voiceMetrics: metrics,
            enabled: enabled,
            voiceCapture: voiceCapture
        )
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(seq, forKey: .seq)
        try c.encode(kind, forKey: .kind)
        try c.encode(requestId, forKey: .requestId)
        try c.encode(bindingId, forKey: .bindingId)
        try c.encode(text, forKey: .text)
        try c.encode(audioB64, forKey: .audioB64)
        try c.encode(sampleRate, forKey: .sampleRate)
        try c.encode(reason, forKey: .reason)
        try c.encode(shortcut, forKey: .shortcut)
        try c.encode(deliveryCount, forKey: .deliveryCount)
        try c.encode(timestamp, forKey: .timestamp)
        try c.encodeIfPresent(voiceMetrics, forKey: .voiceMetrics)
        // Omitted when nil so every pre-existing event kind stays byte-for-byte identical on the wire.
        try c.encodeIfPresent(enabled, forKey: .enabled)
        try c.encodeIfPresent(voiceCapture, forKey: .voiceCapture)
    }
}

public struct DirectEventsResult: Codable, Equatable, Sendable {
    public let events: [DirectEvent]
    public let latestSeq: Int
    public let localVoiceCapture: VoiceCaptureID?

    enum CodingKeys: String, CodingKey {
        case events
        case latestSeq = "latest_seq"
        case localVoiceCapture = "local_voice_capture"
    }

    public init(events: [DirectEvent], latestSeq: Int, localVoiceCapture: VoiceCaptureID? = nil) {
        self.events = events
        self.latestSeq = latestSeq
        self.localVoiceCapture = localVoiceCapture
    }
}

public struct DirectAckParams: Decodable, Equatable, Sendable {
    public let voiceCapture: VoiceCaptureID?
    public let requestId: String
    public let accepted: Bool
    public let error: String?
    public let partialTranscript: String?
    /// An unsent Stage A draft, never a transcript or a command. The companion
    /// must also check ownership against the current utterance at delivery.
    public let reviewDraft: String?

    private enum CodingKeys: String, CodingKey { case voiceCapture = "voice_capture" }

    public init(
        requestId: String,
        accepted: Bool,
        error: String? = nil,
        partialTranscript: String? = nil,
        reviewDraft: String? = nil,
        voiceCapture: VoiceCaptureID? = nil
    ) {
        self.voiceCapture = voiceCapture
        self.requestId = requestId
        self.accepted = accepted
        self.error = error
        self.partialTranscript = partialTranscript
        self.reviewDraft = reviewDraft
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/direct/ack params must be a JSON object.")
        }
        self.voiceCapture = try decoder.container(keyedBy: CodingKeys.self).decodeIfPresent(VoiceCaptureID.self, forKey: .voiceCapture)
        let allowed: Set<String> = ["voice_capture", "request_id", "accepted", "error", "partial_transcript", "review_draft"]
        for key in dict.keys where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .string(requestId) = dict["request_id"], !requestId.isEmpty else {
            throw RequestValidationError.invalidParams("/direct/ack requires non-empty 'request_id'.")
        }
        guard case let .bool(accepted) = dict["accepted"] else {
            throw RequestValidationError.invalidParams("/direct/ack requires 'accepted' boolean.")
        }
        self.requestId = requestId
        self.accepted = accepted
        if let errVal = dict["error"], errVal != .null {
            guard case let .string(errStr) = errVal else {
                throw RequestValidationError.invalidParams("/direct/ack 'error' must be a string or null.")
            }
            self.error = errStr
        } else {
            self.error = nil
        }
        if let partialVal = dict["partial_transcript"], partialVal != .null {
            guard case let .string(partialStr) = partialVal else {
                throw RequestValidationError.invalidParams("/direct/ack 'partial_transcript' must be a string or null.")
            }
            self.partialTranscript = partialStr
        } else {
            self.partialTranscript = nil
        }
        if let draft = dict["review_draft"], draft != .null {
            guard case let .string(text) = draft, accepted, voiceCapture == nil, error == nil,
                  partialTranscript == nil, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  text.count <= ComputerProtocol.maxTextLength else {
                throw RequestValidationError.invalidParams("Invalid /direct/ack review_draft.")
            }
            self.reviewDraft = text
        } else {
            self.reviewDraft = nil
        }
    }
}

public struct DirectAckResult: Codable, Equatable, Sendable {
    public let voiceClaim: VoiceCaptureID?
    public let ok: Bool
    public let requestId: String

    enum CodingKeys: String, CodingKey {
        case voiceClaim = "voice_claim"
        case ok
        case requestId = "request_id"
    }

    public init(ok: Bool = true, requestId: String, voiceClaim: VoiceCaptureID? = nil) {
        self.voiceClaim = voiceClaim
        self.ok = ok
        self.requestId = requestId
    }
}

// MARK: - Visible On-Screen Agent Cursor Overlay Contracts

public enum CursorMode: String, Codable, Equatable, CaseIterable, Sendable {
    case hidden
    case pointer
    case hover
    case click
    case doubleClick = "double_click"
    case typing
    case dragOpen = "drag_open"
    case dragClosed = "drag_closed"
    case scroll
    case thinking
}

public struct CursorStateParams: Codable, Equatable, Sendable {
    /// Strict allowlist of safe generic localization keys permitted from `agent_tool`
    /// callers on `POST /cursor/state` (never arbitrary untrusted text).
    public static let allowedAgentLabelKeys: Set<String> = [
        "cursor.thinking",
        "cursor.observe",
        "cursor.wait",
        "cursor.click",
        "cursor.right_click",
        "cursor.double_click",
        "cursor.triple_click",
        "cursor.hover",
        "cursor.mouse_down",
        "cursor.mouse_up",
        "cursor.scroll",
        "cursor.drag",
        "cursor.type",
        "cursor.paste",
        "cursor.key",
        "cursor.launch",
        "cursor.focus",
    ]

    public let mode: CursorMode
    public let x: Double?
    public let y: Double?
    public let displayId: String?
    public let label: String?
    public let labelKey: String?
    public let ttlMs: Int?

    enum CodingKeys: String, CodingKey {
        case mode
        case x
        case y
        case displayId = "display_id"
        case label
        case labelKey = "label_key"
        case ttlMs = "ttl_ms"
    }

    public init(
        mode: CursorMode,
        x: Double? = nil,
        y: Double? = nil,
        displayId: String? = nil,
        label: String? = nil,
        labelKey: String? = nil,
        ttlMs: Int? = nil
    ) {
        self.mode = mode
        self.x = x
        self.y = y
        self.displayId = displayId
        self.label = label
        self.labelKey = labelKey
        self.ttlMs = ttlMs
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/cursor/state params must be a JSON object.")
        }
        let allowed: Set<String> = ["mode", "x", "y", "display_id", "label", "label_key", "ttl_ms"]
        for key in dict.keys where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        guard case let .string(rawMode) = dict["mode"], let parsedMode = CursorMode(rawValue: rawMode) else {
            throw RequestValidationError.invalidParams("/cursor/state requires valid 'mode'.")
        }
        self.mode = parsedMode

        func parseOptionalFiniteDouble(_ key: String) throws -> Double? {
            guard let v = dict[key], v != .null else { return nil }
            switch v {
            case let .double(d):
                guard d.isFinite else {
                    throw RequestValidationError.invalidParams("/cursor/state '\(key)' must be a finite number.")
                }
                return d
            case let .int(i):
                return Double(i)
            default:
                throw RequestValidationError.invalidParams("/cursor/state '\(key)' must be a number or null.")
            }
        }

        self.x = try parseOptionalFiniteDouble("x")
        self.y = try parseOptionalFiniteDouble("y")

        if let dispVal = dict["display_id"], dispVal != .null {
            guard case let .string(s) = dispVal else {
                throw RequestValidationError.invalidParams("/cursor/state 'display_id' must be a string or null.")
            }
            self.displayId = s
        } else {
            self.displayId = nil
        }

        if let labelVal = dict["label"], labelVal != .null {
            guard case let .string(s) = labelVal else {
                throw RequestValidationError.invalidParams("/cursor/state 'label' must be a string or null.")
            }
            self.label = s
        } else {
            self.label = nil
        }

        if let labelKeyVal = dict["label_key"], labelKeyVal != .null {
            guard case let .string(s) = labelKeyVal else {
                throw RequestValidationError.invalidParams("/cursor/state 'label_key' must be a string or null.")
            }
            self.labelKey = s
        } else {
            self.labelKey = nil
        }

        if let ttlVal = dict["ttl_ms"], ttlVal != .null {
            guard case let .int(v) = ttlVal, v >= 0 else {
                throw RequestValidationError.invalidParams("/cursor/state 'ttl_ms' must be a non-negative integer.")
            }
            self.ttlMs = Int(min(Int64(ComputerProtocol.maxWaitMs), v))
        } else {
            self.ttlMs = nil
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(mode, forKey: .mode)
        try c.encodeIfPresent(x, forKey: .x)
        try c.encodeIfPresent(y, forKey: .y)
        try c.encodeIfPresent(displayId, forKey: .displayId)
        try c.encodeIfPresent(label, forKey: .label)
        try c.encodeIfPresent(labelKey, forKey: .labelKey)
        try c.encodeIfPresent(ttlMs, forKey: .ttlMs)
    }
}

public struct CursorStateResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let visible: Bool
    public let mode: CursorMode

    public init(ok: Bool = true, visible: Bool, mode: CursorMode) {
        self.ok = ok
        self.visible = visible
        self.mode = mode
    }
}
