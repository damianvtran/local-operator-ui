import CoreGraphics
import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

// MARK: - Recording Constants & Error Codes

public enum RecordingConstants {
    public static let defaultFPS: Int = 30
    public static let minFPS: Int = 5
    public static let maxFPS: Int = 60

    public static let defaultMaxWidth: Int = 1920
    public static let minMaxWidth: Int = 480
    public static let maxMaxWidth: Int = 3840

    public static let defaultTimeoutS: Int = 120
    public static let minTimeoutS: Int = 1
    public static let maxTimeoutS: Int = 600

    public static let defaultMaxBytes: Int = 67_108_864 // 64 MiB
    public static let minMaxBytes: Int = 1_048_576 // 1 MiB
    public static let maxMaxBytes: Int = 268_435_456 // 256 MiB

    public static let defaultShowCursor: Bool = true
    public static let defaultRecordEvents: Bool = true
    public static let codecName: String = "h264"

    /// FPS-scaled cadence for checking live staging file size against `max_bytes`
    /// (~4 checks/sec across 5...60 fps so low-FPS recordings do not wait 3 s between checks).
    public static func maxBytesCheckStride(fps: Int) -> Int {
        max(1, fps / 4)
    }
}

public enum RecordingErrorCode {
    public static let capabilityUnsupported = "capability_unsupported"
    public static let recordingActive = "recording_active"
    public static let recordingNotFound = "recording_not_found"
    public static let windowOffSpace = "window_off_space"
}

/// Classifies ScreenCaptureKit errors that correspond to off-Space or non-shareable windows
/// (`SCStreamErrorDomain` codes `-3811`, `-3805`, `-3807`) and builds consistent HTTP 409
/// `window_off_space` diagnostics shared across `ScreenCaptureEngine`, `ScreenRecordingEngine`,
/// and `AccessibilityEngine`.
public enum ScreenCaptureErrorClassifier {
    public static let scStreamErrorDomain = "com.apple.ScreenCaptureKit.SCStreamErrorDomain"
    public static let offSpaceSCErrorCodes: Set<Int> = [-3811, -3805, -3807]

    public static func offSpaceSCErrorCode(from error: Error) -> Int? {
        let nsErr = error as NSError
        if isSCStreamDomain(nsErr.domain), offSpaceSCErrorCodes.contains(nsErr.code) {
            return nsErr.code
        }
        if let underlying = nsErr.userInfo[NSUnderlyingErrorKey] as? NSError,
           isSCStreamDomain(underlying.domain),
           offSpaceSCErrorCodes.contains(underlying.code)
        {
            return underlying.code
        }
        return nil
    }

    private static func isSCStreamDomain(_ domain: String) -> Bool {
        domain == scStreamErrorDomain
            || domain == "SCStreamErrorDomain"
            || domain.hasSuffix(".SCStreamErrorDomain")
    }

    public static func makeWindowOffSpaceError(
        appId: String?,
        windowId: String?,
        scErrorCode: Int? = nil,
        reason: String = "window_off_space"
    ) -> ComputerAPIError {
        var details: [String: JSONValue] = [
            "reason": .string(reason),
        ]
        if let appId, !appId.isEmpty {
            details["app_id"] = .string(appId)
        }
        if let windowId, !windowId.isEmpty {
            details["window_id"] = .string(windowId)
        }
        if let scErrorCode {
            details["sc_error_code"] = .int(Int64(scErrorCode))
        }
        let appDesc = appId ?? "target application"
        let winDesc = windowId ?? "frontmost"
        return ComputerAPIError(
            httpStatus: 409,
            code: RecordingErrorCode.windowOffSpace,
            message: "Window '\(winDesc)' of '\(appDesc)' is on another macOS Space and not currently capturable. Focus the window or switch to its Space first.",
            retryable: true,
            details: details
        )
    }
}

// MARK: - Wire Enums

public enum RecordScope: String, Codable, Equatable, Sendable {
    case window
    case display
}

public enum RecordStopStatus: String, Codable, Equatable, Sendable {
    case stopped
    case timedOut = "timed_out"
    case maxBytes = "max_bytes"
    case secureInputStopped = "secure_input_stopped"
    case streamError = "stream_error"
}

// MARK: - Wire Request / Response Models

public struct RecordStartParams: Codable, Equatable, Sendable {
    public let path: String
    public let scope: RecordScope
    public let appId: String?
    public let windowId: String?
    public let fps: Int
    public let maxWidth: Int
    public let showCursor: Bool
    public let timeoutS: Int
    public let maxBytes: Int
    public let recordEvents: Bool

    enum CodingKeys: String, CodingKey {
        case path
        case scope
        case appId = "app_id"
        case windowId = "window_id"
        case fps
        case maxWidth = "max_width"
        case showCursor = "show_cursor"
        case timeoutS = "timeout_s"
        case maxBytes = "max_bytes"
        case recordEvents = "record_events"
    }

    public init(
        path: String,
        scope: RecordScope? = nil,
        appId: String? = nil,
        windowId: String? = nil,
        fps: Int = RecordingConstants.defaultFPS,
        maxWidth: Int = RecordingConstants.defaultMaxWidth,
        showCursor: Bool = RecordingConstants.defaultShowCursor,
        timeoutS: Int = RecordingConstants.defaultTimeoutS,
        maxBytes: Int = RecordingConstants.defaultMaxBytes,
        recordEvents: Bool = RecordingConstants.defaultRecordEvents
    ) {
        self.path = path
        self.appId = appId
        self.windowId = windowId
        self.scope = scope ?? ((appId != nil || windowId != nil) ? .window : .display)
        self.fps = fps
        self.maxWidth = maxWidth
        self.showCursor = showCursor
        self.timeoutS = timeoutS
        self.maxBytes = maxBytes
        self.recordEvents = recordEvents
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/record/start params must be a JSON object.")
        }
        let allowed: Set<String> = [
            "path", "scope", "app_id", "window_id", "fps",
            "max_width", "show_cursor", "timeout_s", "max_bytes", "record_events",
        ]
        for key in dict.keys.sorted() where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }

        guard case let .string(rawPath) = dict["path"], !rawPath.isEmpty else {
            throw RequestValidationError.invalidParams("/record/start requires non-empty string 'path'.")
        }
        self.path = rawPath

        let parsedAppId: String?
        if let appVal = dict["app_id"], appVal != .null {
            guard case let .string(s) = appVal, !s.isEmpty else {
                throw RequestValidationError.invalidParams("/record/start 'app_id' must be a non-empty string or null.")
            }
            parsedAppId = s
        } else {
            parsedAppId = nil
        }
        self.appId = parsedAppId

        let parsedWindowId: String?
        if let winVal = dict["window_id"], winVal != .null {
            guard case let .string(s) = winVal, !s.isEmpty else {
                throw RequestValidationError.invalidParams("/record/start 'window_id' must be a non-empty string or null.")
            }
            parsedWindowId = s
        } else {
            parsedWindowId = nil
        }
        self.windowId = parsedWindowId

        let parsedScope: RecordScope
        if let scopeVal = dict["scope"], scopeVal != .null {
            guard case let .string(rawScope) = scopeVal, let decoded = RecordScope(rawValue: rawScope) else {
                throw RequestValidationError.invalidParams("/record/start 'scope' must be 'window' or 'display'.")
            }
            parsedScope = decoded
        } else {
            parsedScope = (parsedAppId != nil || parsedWindowId != nil) ? .window : .display
        }
        if parsedScope == .window && parsedAppId == nil && parsedWindowId == nil {
            throw RequestValidationError.invalidParams(
                "/record/start with scope='window' requires 'app_id' or 'window_id'."
            )
        }
        if parsedScope == .display && (parsedAppId != nil || parsedWindowId != nil) {
            throw RequestValidationError.invalidParams(
                "/record/start with scope='display' cannot be combined with 'app_id' or 'window_id'; omit 'scope' or pass scope='window' to target one app/window."
            )
        }
        self.scope = parsedScope

        if let fpsVal = dict["fps"], fpsVal != .null {
            guard case let .int(v) = fpsVal,
                  v >= Int64(RecordingConstants.minFPS),
                  v <= Int64(RecordingConstants.maxFPS)
            else {
                throw RequestValidationError.invalidParams(
                    "/record/start 'fps' must be an integer in \(RecordingConstants.minFPS)...\(RecordingConstants.maxFPS)."
                )
            }
            self.fps = Int(v)
        } else {
            self.fps = RecordingConstants.defaultFPS
        }

        if let maxWidthVal = dict["max_width"], maxWidthVal != .null {
            guard case let .int(v) = maxWidthVal,
                  v >= Int64(RecordingConstants.minMaxWidth),
                  v <= Int64(RecordingConstants.maxMaxWidth),
                  v % 2 == 0
            else {
                throw RequestValidationError.invalidParams(
                    "/record/start 'max_width' must be an even integer in \(RecordingConstants.minMaxWidth)...\(RecordingConstants.maxMaxWidth)."
                )
            }
            self.maxWidth = Int(v)
        } else {
            self.maxWidth = RecordingConstants.defaultMaxWidth
        }

        if let cursorVal = dict["show_cursor"], cursorVal != .null {
            guard case let .bool(flag) = cursorVal else {
                throw RequestValidationError.invalidParams("/record/start 'show_cursor' must be a boolean.")
            }
            self.showCursor = flag
        } else {
            self.showCursor = RecordingConstants.defaultShowCursor
        }

        if let timeoutVal = dict["timeout_s"], timeoutVal != .null {
            guard case let .int(v) = timeoutVal,
                  v >= Int64(RecordingConstants.minTimeoutS),
                  v <= Int64(RecordingConstants.maxTimeoutS)
            else {
                throw RequestValidationError.invalidParams(
                    "/record/start 'timeout_s' must be an integer in \(RecordingConstants.minTimeoutS)...\(RecordingConstants.maxTimeoutS)."
                )
            }
            self.timeoutS = Int(v)
        } else {
            self.timeoutS = RecordingConstants.defaultTimeoutS
        }

        if let maxBytesVal = dict["max_bytes"], maxBytesVal != .null {
            guard case let .int(v) = maxBytesVal,
                  v >= Int64(RecordingConstants.minMaxBytes),
                  v <= Int64(RecordingConstants.maxMaxBytes)
            else {
                throw RequestValidationError.invalidParams(
                    "/record/start 'max_bytes' must be an integer in \(RecordingConstants.minMaxBytes)...\(RecordingConstants.maxMaxBytes)."
                )
            }
            self.maxBytes = Int(v)
        } else {
            self.maxBytes = RecordingConstants.defaultMaxBytes
        }

        if let eventsVal = dict["record_events"], eventsVal != .null {
            guard case let .bool(flag) = eventsVal else {
                throw RequestValidationError.invalidParams("/record/start 'record_events' must be a boolean.")
            }
            self.recordEvents = flag
        } else {
            self.recordEvents = RecordingConstants.defaultRecordEvents
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(path, forKey: .path)
        try c.encode(scope, forKey: .scope)
        try c.encode(appId, forKey: .appId)
        try c.encode(windowId, forKey: .windowId)
        try c.encode(fps, forKey: .fps)
        try c.encode(maxWidth, forKey: .maxWidth)
        try c.encode(showCursor, forKey: .showCursor)
        try c.encode(timeoutS, forKey: .timeoutS)
        try c.encode(maxBytes, forKey: .maxBytes)
        try c.encode(recordEvents, forKey: .recordEvents)
    }
}

public struct RecordStartResult: Codable, Equatable, Sendable {
    public let recordingId: String
    public let path: String
    public let eventsPath: String?
    public let scope: RecordScope
    public let appId: String?
    public let windowId: String?
    public let width: Int
    public let height: Int
    public let fps: Int
    public let showCursor: Bool
    public let timeoutS: Int
    public let maxBytes: Int
    public let startedAt: Double
    public let captureBounds: Rect
    public let backingScale: Double

    enum CodingKeys: String, CodingKey {
        case recordingId = "recording_id"
        case path
        case eventsPath = "events_path"
        case scope
        case appId = "app_id"
        case windowId = "window_id"
        case width
        case height
        case fps
        case showCursor = "show_cursor"
        case timeoutS = "timeout_s"
        case maxBytes = "max_bytes"
        case startedAt = "started_at"
        case captureBounds = "capture_bounds"
        case backingScale = "backing_scale"
    }

    public init(
        recordingId: String,
        path: String,
        eventsPath: String?,
        scope: RecordScope,
        appId: String?,
        windowId: String?,
        width: Int,
        height: Int,
        fps: Int,
        showCursor: Bool,
        timeoutS: Int,
        maxBytes: Int,
        startedAt: Double,
        captureBounds: Rect,
        backingScale: Double
    ) {
        self.recordingId = recordingId
        self.path = path
        self.eventsPath = eventsPath
        self.scope = scope
        self.appId = appId
        self.windowId = windowId
        self.width = width
        self.height = height
        self.fps = fps
        self.showCursor = showCursor
        self.timeoutS = timeoutS
        self.maxBytes = maxBytes
        self.startedAt = startedAt
        self.captureBounds = captureBounds
        self.backingScale = backingScale
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(recordingId, forKey: .recordingId)
        try c.encode(path, forKey: .path)
        try c.encode(eventsPath, forKey: .eventsPath)
        try c.encode(scope, forKey: .scope)
        try c.encode(appId, forKey: .appId)
        try c.encode(windowId, forKey: .windowId)
        try c.encode(width, forKey: .width)
        try c.encode(height, forKey: .height)
        try c.encode(fps, forKey: .fps)
        try c.encode(showCursor, forKey: .showCursor)
        try c.encode(timeoutS, forKey: .timeoutS)
        try c.encode(maxBytes, forKey: .maxBytes)
        try c.encode(startedAt, forKey: .startedAt)
        try c.encode(captureBounds, forKey: .captureBounds)
        try c.encode(backingScale, forKey: .backingScale)
    }
}

public struct RecordStopParams: Codable, Equatable, Sendable {
    public let recordingId: String?

    enum CodingKeys: String, CodingKey {
        case recordingId = "recording_id"
    }

    public init(recordingId: String? = nil) {
        self.recordingId = recordingId
    }

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/record/stop params must be a JSON object.")
        }
        let allowed: Set<String> = ["recording_id"]
        for key in dict.keys.sorted() where !allowed.contains(key) {
            throw RequestValidationError.unknownField("params.\(key)")
        }
        if let idVal = dict["recording_id"], idVal != .null {
            guard case let .string(id) = idVal, !id.isEmpty else {
                throw RequestValidationError.invalidParams("/record/stop 'recording_id' must be a non-empty string or null.")
            }
            self.recordingId = id
        } else {
            self.recordingId = nil
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(recordingId, forKey: .recordingId)
    }
}

public struct RecordStopResult: Codable, Equatable, Sendable {
    public let recordingId: String
    public let path: String
    public let eventsPath: String?
    public let status: RecordStopStatus
    public let durationS: Double
    public let frameCount: Int
    public let measuredFps: Double
    public let bytes: Int
    public let width: Int
    public let height: Int
    public let codec: String
    public let droppedSecureFrames: Int
    public let eventCount: Int
    public let captureBounds: Rect
    public let backingScale: Double

    enum CodingKeys: String, CodingKey {
        case recordingId = "recording_id"
        case path
        case eventsPath = "events_path"
        case status
        case durationS = "duration_s"
        case frameCount = "frame_count"
        case measuredFps = "measured_fps"
        case bytes
        case width
        case height
        case codec
        case droppedSecureFrames = "dropped_secure_frames"
        case eventCount = "event_count"
        case captureBounds = "capture_bounds"
        case backingScale = "backing_scale"
    }

    public init(
        recordingId: String,
        path: String,
        eventsPath: String?,
        status: RecordStopStatus,
        durationS: Double,
        frameCount: Int,
        measuredFps: Double,
        bytes: Int,
        width: Int,
        height: Int,
        codec: String = RecordingConstants.codecName,
        droppedSecureFrames: Int,
        eventCount: Int,
        captureBounds: Rect,
        backingScale: Double
    ) {
        self.recordingId = recordingId
        self.path = path
        self.eventsPath = eventsPath
        self.status = status
        self.durationS = durationS.isFinite ? max(0.0, durationS) : 0.0
        self.frameCount = max(0, frameCount)
        self.measuredFps = measuredFps.isFinite ? max(0.0, measuredFps) : 0.0
        self.bytes = max(0, bytes)
        self.width = width
        self.height = height
        self.codec = codec
        self.droppedSecureFrames = max(0, droppedSecureFrames)
        self.eventCount = max(0, eventCount)
        self.captureBounds = captureBounds
        self.backingScale = backingScale.isFinite && backingScale > 0 ? backingScale : 1.0
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(recordingId, forKey: .recordingId)
        try c.encode(path, forKey: .path)
        try c.encode(eventsPath, forKey: .eventsPath)
        try c.encode(status, forKey: .status)
        try c.encode(durationS, forKey: .durationS)
        try c.encode(frameCount, forKey: .frameCount)
        try c.encode(measuredFps, forKey: .measuredFps)
        try c.encode(bytes, forKey: .bytes)
        try c.encode(width, forKey: .width)
        try c.encode(height, forKey: .height)
        try c.encode(codec, forKey: .codec)
        try c.encode(droppedSecureFrames, forKey: .droppedSecureFrames)
        try c.encode(eventCount, forKey: .eventCount)
        try c.encode(captureBounds, forKey: .captureBounds)
        try c.encode(backingScale, forKey: .backingScale)
    }
}

public struct RecordStatusParams: Codable, Equatable, Sendable {
    public init() {}

    public init(from decoder: Decoder) throws {
        let value = try JSONValue(from: decoder)
        guard case let .object(dict) = value else {
            throw RequestValidationError.invalidParams("/record/status params must be a JSON object.")
        }
        if let firstUnknown = dict.keys.sorted().first {
            throw RequestValidationError.unknownField("params.\(firstUnknown)")
        }
    }
}

public struct RecordStatusResult: Codable, Equatable, Sendable {
    public let active: Bool
    public let recordingId: String?
    public let path: String?
    public let eventsPath: String?
    public let elapsedS: Double
    public let frameCount: Int
    public let bytes: Int
    public let width: Int?
    public let height: Int?
    public let fps: Int?
    public let lastStopped: RecordStopResult?

    enum CodingKeys: String, CodingKey {
        case active
        case recordingId = "recording_id"
        case path
        case eventsPath = "events_path"
        case elapsedS = "elapsed_s"
        case frameCount = "frame_count"
        case bytes
        case width
        case height
        case fps
        case lastStopped = "last_stopped"
    }

    public init(
        active: Bool,
        recordingId: String? = nil,
        path: String? = nil,
        eventsPath: String? = nil,
        elapsedS: Double = 0.0,
        frameCount: Int = 0,
        bytes: Int = 0,
        width: Int? = nil,
        height: Int? = nil,
        fps: Int? = nil,
        lastStopped: RecordStopResult? = nil
    ) {
        self.active = active
        self.recordingId = recordingId
        self.path = path
        self.eventsPath = eventsPath
        self.elapsedS = elapsedS.isFinite ? max(0.0, elapsedS) : 0.0
        self.frameCount = max(0, frameCount)
        self.bytes = max(0, bytes)
        self.width = width
        self.height = height
        self.fps = fps
        self.lastStopped = lastStopped
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(active, forKey: .active)
        try c.encode(recordingId, forKey: .recordingId)
        try c.encode(path, forKey: .path)
        try c.encode(eventsPath, forKey: .eventsPath)
        try c.encode(elapsedS, forKey: .elapsedS)
        try c.encode(frameCount, forKey: .frameCount)
        try c.encode(bytes, forKey: .bytes)
        try c.encode(width, forKey: .width)
        try c.encode(height, forKey: .height)
        try c.encode(fps, forKey: .fps)
        try c.encode(lastStopped, forKey: .lastStopped)
    }
}

// MARK: - Sidecar Action Telemetry Event

/// Single NDJSON entry written to `<stem>.events.jsonl` alongside a recording.
///
/// Privacy invariant: NEVER contains raw typed text, pasted text, clipboard contents,
/// AX field values, or secrets — only metadata (`text_len`, canonical key names, coordinates).
public struct RecordingActionEvent: Codable, Equatable, Sendable {
    public let tMs: Int64
    public let kind: String
    public let appId: String?
    public let windowId: String?
    public let x: Double?
    public let y: Double?
    public let captureBounds: Rect?
    public let button: String?
    public let textLen: Int?
    public let key: String?

    enum CodingKeys: String, CodingKey {
        case tMs = "t_ms"
        case kind
        case appId = "app_id"
        case windowId = "window_id"
        case x
        case y
        case captureBounds = "capture_bounds"
        case button
        case textLen = "text_len"
        case key
    }

    public init(
        tMs: Int64,
        kind: String,
        appId: String? = nil,
        windowId: String? = nil,
        x: Double? = nil,
        y: Double? = nil,
        captureBounds: Rect? = nil,
        button: String? = nil,
        textLen: Int? = nil,
        key: String? = nil
    ) {
        self.tMs = max(0, tMs)
        self.kind = kind
        self.appId = appId
        self.windowId = windowId
        self.x = (x?.isFinite == true) ? x : nil
        self.y = (y?.isFinite == true) ? y : nil
        self.captureBounds = captureBounds
        self.button = button
        self.textLen = textLen
        self.key = key
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(tMs, forKey: .tMs)
        try c.encode(kind, forKey: .kind)
        try c.encode(appId, forKey: .appId)
        try c.encode(windowId, forKey: .windowId)
        try c.encode(x, forKey: .x)
        try c.encode(y, forKey: .y)
        try c.encode(captureBounds, forKey: .captureBounds)
        try c.encode(button, forKey: .button)
        try c.encode(textLen, forKey: .textLen)
        try c.encode(key, forKey: .key)
    }

    /// Projects a `ComputerAction` into a privacy-safe telemetry event without ever copying
    /// raw typed/pasted text or AX field values.
    public static func fromAction(
        _ action: ComputerAction,
        tMs: Int64,
        appId: String?,
        windowId: String?,
        desktopPoint: CGPoint?,
        captureBounds: Rect?
    ) -> RecordingActionEvent {
        let px = desktopPoint.map { Double($0.x) }
        let py = desktopPoint.map { Double($0.y) }
        switch action {
        case let .click(_, _, _, _, button, _):
            return RecordingActionEvent(
                tMs: tMs, kind: "click", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds, button: button.rawValue
            )
        case let .doubleClick(_, _, _, _, button, _):
            return RecordingActionEvent(
                tMs: tMs, kind: "double_click", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds, button: button.rawValue
            )
        case let .tripleClick(_, _, _, _, button, _):
            return RecordingActionEvent(
                tMs: tMs, kind: "triple_click", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds, button: button.rawValue
            )
        case .hover:
            return RecordingActionEvent(
                tMs: tMs, kind: "hover", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds
            )
        case let .mouseDown(_, _, _, _, button, _):
            return RecordingActionEvent(
                tMs: tMs, kind: "mouse_down", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds, button: button.rawValue
            )
        case let .mouseUp(_, _, _, _, button, _):
            return RecordingActionEvent(
                tMs: tMs, kind: "mouse_up", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds, button: button.rawValue
            )
        case let .drag(_, _, _, _, _, _, button, _, _, _):
            return RecordingActionEvent(
                tMs: tMs, kind: "drag", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds, button: button.rawValue
            )
        case .scroll:
            return RecordingActionEvent(
                tMs: tMs, kind: "scroll", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds
            )
        case let .type(_, text):
            // Never record raw text — length only.
            return RecordingActionEvent(
                tMs: tMs, kind: "type", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds, textLen: text.count
            )
        case let .pasteText(_, text, keys, _):
            // Never record raw pasted text — length and chord name only.
            return RecordingActionEvent(
                tMs: tMs, kind: "paste_text", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds,
                textLen: text.count, key: keys.isEmpty ? nil : keys.joined(separator: "+")
            )
        case let .key(_, keys, _):
            return RecordingActionEvent(
                tMs: tMs, kind: "key", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds,
                key: keys.isEmpty ? nil : keys.joined(separator: "+")
            )
        case .wait:
            return RecordingActionEvent(
                tMs: tMs, kind: "wait", appId: appId, windowId: windowId,
                captureBounds: captureBounds
            )
        case let .axAction(_, _, axOp, value):
            // Never record AX value payload — length and op kind only.
            return RecordingActionEvent(
                tMs: tMs, kind: "ax_action", appId: appId, windowId: windowId,
                x: px, y: py, captureBounds: captureBounds,
                textLen: value?.count, key: axOp.rawValue
            )
        case .waitUntil:
            return RecordingActionEvent(
                tMs: tMs, kind: "wait_until", appId: appId, windowId: windowId,
                captureBounds: captureBounds
            )
        case let .normalizedPointer(base, _):
            // Telemetry projects the wrapped integer action unchanged (privacy-safe:
            // no raw fractional target is persisted beyond the resolved desktop point).
            return fromAction(
                base, tMs: tMs, appId: appId, windowId: windowId,
                desktopPoint: desktopPoint, captureBounds: captureBounds
            )
        }
    }

    public static func secureInputSkipped(
        tMs: Int64,
        appId: String?,
        windowId: String?,
        captureBounds: Rect?
    ) -> RecordingActionEvent {
        RecordingActionEvent(
            tMs: tMs,
            kind: "secure_input_skipped",
            appId: appId,
            windowId: windowId,
            captureBounds: captureBounds
        )
    }
}

// MARK: - Path Validation

public struct ValidatedRecordingPaths: Equatable, Sendable {
    public let videoPath: String
    public let eventsPath: String?
    public let parentPath: String
    public let stem: String

    public init(videoPath: String, eventsPath: String?, parentPath: String, stem: String) {
        self.videoPath = videoPath
        self.eventsPath = eventsPath
        self.parentPath = parentPath
        self.stem = stem
    }
}

public enum RecordingPathValidationError: Error, Equatable, Sendable, LocalizedError {
    case emptyPath
    case forbiddenCharacters
    case notAbsolute
    case containsParentTraversal
    case invalidPath
    case invalidExtension
    case emptyFilenameStem
    case parentMissingOrNotDirectory
    case parentIsSymlink
    case parentNotWritable
    case targetIsSymlink
    case targetAlreadyExists
    case sidecarIsSymlink
    case sidecarAlreadyExists
    case filesystemError(String)

    public var errorDescription: String? {
        switch self {
        case .emptyPath:
            return "Recording output path must not be empty."
        case .forbiddenCharacters:
            return "Recording output path contains forbidden control characters."
        case .notAbsolute:
            return "Recording output path must be an absolute path."
        case .containsParentTraversal:
            return "Recording output path must not contain '..' segments."
        case .invalidPath:
            return "Recording output path must not contain empty ('//') or '.' segments."
        case .invalidExtension:
            return "Recording output path must end with '.mp4'."
        case .emptyFilenameStem:
            return "Recording output filename must have a non-empty stem before '.mp4'."
        case .parentMissingOrNotDirectory:
            return "Recording output parent directory does not exist or is not a directory."
        case .parentIsSymlink:
            return "Recording output parent directory must not be a symbolic link."
        case .parentNotWritable:
            return "Recording output parent directory is not writable."
        case .targetIsSymlink:
            return "Recording output path must not be a symbolic link."
        case .targetAlreadyExists:
            return "Recording output path already exists; choose a fresh filename."
        case .sidecarIsSymlink:
            return "Recording events sidecar path must not be a symbolic link."
        case .sidecarAlreadyExists:
            return "Recording events sidecar path already exists; choose a fresh filename."
        case let .filesystemError(detail):
            return "Recording output path validation failed: \(detail)"
        }
    }
}

public enum RecordingPathValidator {
    /// Standard macOS root system symlinks (`/var -> private/var`, `/tmp -> private/tmp`, `/etc -> private/etc`).
    /// These are skipped when walking *strict ancestors* above the leaf parent directory so standard paths
    /// like `/var/folders/.../T/my-dir/out.mp4` remain valid, while a direct parent symlink (`/tmp/out.mp4`
    /// or `.../symlink_dir/out.mp4`) and any non-system ancestor symlink (`.../symlink_dir/sub/out.mp4`)
    /// are still strictly rejected.
    private static let macOSRootSystemSymlinks: Set<String> = ["/var", "/tmp", "/etc"]

    /// Validates an absolute `.mp4` destination path and optionally its `<stem>.events.jsonl` sidecar.
    public static func validateOutputPath(
        _ rawPath: String,
        recordEvents: Bool = true
    ) throws -> ValidatedRecordingPaths {
        guard !rawPath.isEmpty else {
            throw RecordingPathValidationError.emptyPath
        }
        if PolicyEngine.containsForbiddenControlChars(rawPath) {
            throw RecordingPathValidationError.forbiddenCharacters
        }
        guard rawPath.hasPrefix("/") else {
            throw RecordingPathValidationError.notAbsolute
        }
        guard !rawPath.hasSuffix("/") else {
            throw RecordingPathValidationError.invalidExtension
        }

        // Inspect raw string segments BEFORE any URL normalization so '..' is never silently
        // collapsed and empty ('//') or '.' segments can never confuse POSIX trailing-slash lstat
        // semantics (e.g. `lstat("symlink_dir/")` resolving to S_IFDIR instead of S_IFLNK).
        let rawSegments = rawPath.split(separator: "/", omittingEmptySubsequences: false)
        let pathSegments = rawSegments.dropFirst()
        if pathSegments.contains("..") {
            throw RecordingPathValidationError.containsParentTraversal
        }
        if pathSegments.contains("") || pathSegments.contains(".") {
            throw RecordingPathValidationError.invalidPath
        }

        guard let lastSlash = rawPath.lastIndex(of: "/") else {
            throw RecordingPathValidationError.notAbsolute
        }
        let fileName = String(rawPath[rawPath.index(after: lastSlash)...])
        guard fileName.lowercased().hasSuffix(".mp4") else {
            throw RecordingPathValidationError.invalidExtension
        }
        let stemEnd = fileName.index(fileName.endIndex, offsetBy: -4)
        let stem = String(fileName[..<stemEnd])
        guard !stem.isEmpty, stem != ".", stem != ".." else {
            throw RecordingPathValidationError.emptyFilenameStem
        }

        let rawParentPath: String
        if lastSlash == rawPath.startIndex {
            rawParentPath = "/"
        } else {
            rawParentPath = String(rawPath[..<lastSlash])
        }

        // 1. Validate EVERY ancestor and the leaf parent directory via slash-trimmed lstat
        //    (rejects missing, non-dir, direct symlinks, and non-system ancestor symlinks; fails closed).
        let parentPath = try validateParentAndAncestors(rawParentPath)

        guard access(parentPath, W_OK | X_OK) == 0 else {
            throw RecordingPathValidationError.parentNotWritable
        }

        // 2. Validate target video path does not exist and is not a symlink (lstat catches dangling links).
        try ensurePathAbsentAndNotSymlink(
            rawPath,
            symlinkError: .targetIsSymlink,
            existsError: .targetAlreadyExists
        )

        // 3. Compute and validate sidecar path `<stem>.events.jsonl` when enabled.
        let eventsPath: String?
        if recordEvents {
            let videoStemEnd = rawPath.index(rawPath.endIndex, offsetBy: -4)
            let candidate = String(rawPath[..<videoStemEnd]) + ".events.jsonl"
            try ensurePathAbsentAndNotSymlink(
                candidate,
                symlinkError: .sidecarIsSymlink,
                existsError: .sidecarAlreadyExists
            )
            eventsPath = candidate
        } else {
            eventsPath = nil
        }

        return ValidatedRecordingPaths(
            videoPath: rawPath,
            eventsPath: eventsPath,
            parentPath: parentPath,
            stem: stem
        )
    }

    /// Defense-in-depth parent and ancestor validator: trims trailing slashes before `lstat` so
    /// POSIX never follows a trailing-slash symlink (`sym_dir/` -> `S_IFDIR`), checks every path
    /// component up to and including the leaf parent, exempts `macOSRootSystemSymlinks` ONLY for
    /// strict ancestors (never for a direct parent such as `/tmp`), and fails closed on any
    /// non-zero `lstat` return.
    internal static func validateParentAndAncestors(_ rawParentPath: String) throws -> String {
        var normalizedParent = rawParentPath
        while normalizedParent.count > 1 && normalizedParent.hasSuffix("/") {
            normalizedParent.removeLast()
        }

        let components = normalizedParent.split(separator: "/", omittingEmptySubsequences: true)
        var current = ""
        for (idx, component) in components.enumerated() {
            current += "/" + component
            let isStrictAncestor = idx < (components.count - 1)
            if isStrictAncestor && macOSRootSystemSymlinks.contains(current) {
                continue
            }
            var st = stat()
            if lstat(current, &st) != 0 {
                let err = errno
                if err == ENOENT || err == ENOTDIR {
                    throw RecordingPathValidationError.parentMissingOrNotDirectory
                }
                throw RecordingPathValidationError.filesystemError("lstat(\(current)) errno \(err)")
            }
            let fileType = st.st_mode & S_IFMT
            if fileType == S_IFLNK {
                throw RecordingPathValidationError.parentIsSymlink
            }
            if fileType != S_IFDIR {
                throw RecordingPathValidationError.parentMissingOrNotDirectory
            }
        }

        // Verify the leaf parent itself (also handles normalizedParent == "/").
        var parentStat = stat()
        if lstat(normalizedParent, &parentStat) != 0 {
            let err = errno
            if err == ENOENT || err == ENOTDIR {
                throw RecordingPathValidationError.parentMissingOrNotDirectory
            }
            throw RecordingPathValidationError.filesystemError("lstat(parent) errno \(err)")
        }
        let parentType = parentStat.st_mode & S_IFMT
        if parentType == S_IFLNK {
            throw RecordingPathValidationError.parentIsSymlink
        }
        if parentType != S_IFDIR {
            throw RecordingPathValidationError.parentMissingOrNotDirectory
        }

        return normalizedParent
    }

    private static func ensurePathAbsentAndNotSymlink(
        _ path: String,
        symlinkError: RecordingPathValidationError,
        existsError: RecordingPathValidationError
    ) throws {
        var st = stat()
        if lstat(path, &st) == 0 {
            if (st.st_mode & S_IFMT) == S_IFLNK {
                throw symlinkError
            }
            throw existsError
        }
        let err = errno
        if err != ENOENT {
            throw RecordingPathValidationError.filesystemError("lstat(target) errno \(err)")
        }
    }
}

// MARK: - Video Geometry & Bitrate Helpers

public enum RecordingGeometry {
    /// Computes H.264-safe even output dimensions `(width, height)` preserving aspect ratio,
    /// capped at `maxWidth`, and guaranteed `>= 2` and divisible by 2 on both axes.
    public static func computeEncodedSize(
        nativeWidth: Int,
        nativeHeight: Int,
        maxWidth: Int
    ) -> (width: Int, height: Int) {
        let srcW = max(2, nativeWidth)
        let srcH = max(2, nativeHeight)
        let capW = max(2, maxWidth & ~1)

        if srcW <= capW {
            let outW = max(2, srcW & ~1)
            let outH = max(2, srcH & ~1)
            return (width: outW, height: outH)
        }

        let scale = Double(capW) / Double(srcW)
        let scaledH = Double(srcH) * scale
        let roundedEvenH = Int((scaledH / 2.0).rounded()) * 2
        let outH = max(2, roundedEvenH)
        return (width: capW, height: outH)
    }
}

public enum RecordingBitrate {
    public static let minBitrate: Int = 1_000_000 // 1 Mbps
    public static let maxBitrate: Int = 24_000_000 // 24 Mbps

    /// Computes a crisp UI-text H.264 target bitrate in bits/sec (~6.8 Mbps at 1080p30,
    /// ~10 Mbps at 1080p60), scaled cleanly by pixel area and sub-linearly by frame rate.
    public static func targetBitrate(width: Int, height: Int, fps: Int) -> Int {
        let w = max(2, width)
        let h = max(2, height)
        let clampedFPS = max(RecordingConstants.minFPS, min(RecordingConstants.maxFPS, fps))
        let pixels = Double(w) * Double(h)
        let ref1080p = 1920.0 * 1080.0
        let areaScale = pixels / ref1080p
        let fpsScale = pow(Double(clampedFPS) / 30.0, 0.55)
        let base1080p30 = 6_800_000.0
        let raw = Int((base1080p30 * areaScale * fpsScale).rounded())
        return max(minBitrate, min(maxBitrate, raw))
    }
}

// MARK: - Thread-Safe NDJSON Sidecar Writer

/// Thread-safe NDJSON writer creating `<stem>.events.jsonl` with `O_CREAT | O_EXCL | O_NOFOLLOW`
/// so symlinks and pre-existing files can never be overwritten.
public final class RecordingEventWriter: @unchecked Sendable {
    public let path: String
    private let lock = NSLock()
    private var fd: Int32
    private var closed = false
    private var writtenCount = 0
    private let encoder: JSONEncoder

    public init(path: String) throws {
        let descriptor = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard descriptor >= 0 else {
            let err = errno
            throw RecordingPathValidationError.filesystemError("open(events sidecar) errno \(err)")
        }
        self.path = path
        self.fd = descriptor
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys]
        self.encoder = enc
    }

    deinit {
        close()
    }

    public var count: Int {
        lock.withLock { writtenCount }
    }

    public func append(_ event: RecordingActionEvent) {
        lock.lock()
        defer { lock.unlock() }
        guard !closed, fd >= 0 else { return }
        guard var data = try? encoder.encode(event) else { return }
        data.append(0x0A) // '\n'
        let wroteAll = data.withUnsafeBytes { rawBuf -> Bool in
            guard let base = rawBuf.baseAddress else { return false }
            var remaining = rawBuf.count
            var offset = 0
            while remaining > 0 {
                let n = Darwin.write(fd, base.advanced(by: offset), remaining)
                if n > 0 {
                    offset += n
                    remaining -= n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
        if wroteAll {
            writtenCount += 1
        }
    }

    public func close() {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return }
        closed = true
        if fd >= 0 {
            _ = Darwin.close(fd)
            fd = -1
        }
    }
}
