import Foundation
import Network

/// Structured API error mapped cleanly to HTTP status and wire `ErrorBody`.
public struct ComputerAPIError: Error, Sendable {
    public let httpStatus: Int
    public let code: String
    public let message: String
    public let retryable: Bool
    public let details: [String: JSONValue]

    public init(
        httpStatus: Int,
        code: String,
        message: String,
        retryable: Bool = false,
        details: [String: JSONValue] = [:]
    ) {
        self.httpStatus = httpStatus
        self.code = code
        self.message = message
        self.retryable = retryable
        self.details = details
    }

    public func toErrorBody() -> ErrorBody {
        ErrorBody(code: code, message: message, retryable: retryable, details: details)
    }
}

/// Request context passed to the host delegate after transport auth, instance pin,
/// strict JSON validation, and private direct-control gate have ALL passed.
public struct AuthenticatedRequestContext: Sendable {
    public let requestId: String
    public let invocationSource: InvocationSource
    public let sessionId: String
    public let turnId: String?
    public let workerId: String?
    public let leaseId: String?
    public let hasValidControlKey: Bool

    public init(
        requestId: String,
        invocationSource: InvocationSource,
        sessionId: String,
        turnId: String?,
        workerId: String?,
        leaseId: String?,
        hasValidControlKey: Bool
    ) {
        self.requestId = requestId
        self.invocationSource = invocationSource
        self.sessionId = sessionId
        self.turnId = turnId
        self.workerId = workerId
        self.leaseId = leaseId
        self.hasValidControlKey = hasValidControlKey
    }
}

/// Host application handler implemented by the native macOS daemon (and mocked in unit tests).
public protocol ComputerHostHandler: Sendable {
    func isReady() async -> Bool
    func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult
    func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult
    func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult
    func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt
    func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult
    func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult
    func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult
    func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult
    func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult
    func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult
    func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult
    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult
}

/// Constant-time byte comparison to prevent timing leaks on session and control keys.
public func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
    let a = Array(lhs.utf8)
    let b = Array(rhs.utf8)
    // Length mismatch still compares over max length so timing doesn't reveal prefix match.
    var diff: UInt8 = a.count == b.count ? 0 : 1
    let maxLen = max(a.count, b.count)
    for i in 0..<maxLen {
        let ba: UInt8 = i < a.count ? a[i] : 0
        let bb: UInt8 = i < b.count ? b[i] : 0
        diff |= (ba ^ bb)
    }
    return diff == 0 && a.count == b.count
}

/// Localhost-only HTTP/1.1 RPC server bound strictly to `127.0.0.1:0` using `Network.framework`.
///
/// Security & protocol invariants:
/// - Loopback-only (`127.0.0.1`, OS-assigned ephemeral port). No CORS, no redirects.
/// - Every endpoint (including `GET /health`) requires `X-Local-Operator-Computer-Key` (constant-time).
/// - Every endpoint except `GET /health` requires `X-Local-Operator-Computer-Instance`.
/// - Private direct-control endpoints (`/hud/*`, `/voice/toggle`, `/restart`, and
///   `/permissions/guide` with `open: true`) require BOTH `invocation_source == "direct_ui"`
///   AND valid `X-Local-Operator-Computer-Control-Key`; otherwise HTTP 403 `source_forbidden`
///   is returned immediately before any handler runs (zero windows, zero focus changes).
public final class ComputerHTTPServer: @unchecked Sendable {
    public let instanceId: String
    public let sessionKey: String
    public let controlKey: String
    private let handler: any ComputerHostHandler

    private let listenerQueue = DispatchQueue(label: "com.local-operator.computer.http-listener", attributes: .concurrent)
    private let stateLock = NSLock()
    private var listener: NWListener?
    private var boundPort: UInt16 = 0

    private static let allowedTopLevelEnvelopeKeys: Set<String> = [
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
        instanceId: String,
        sessionKey: String,
        controlKey: String,
        handler: any ComputerHostHandler
    ) {
        self.instanceId = instanceId
        self.sessionKey = sessionKey
        self.controlKey = controlKey
        self.handler = handler
    }

    public var port: UInt16 {
        stateLock.lock()
        defer { stateLock.unlock() }
        return boundPort
    }

    /// Starts listening strictly on `127.0.0.1:0` and returns the OS-assigned ephemeral port.
    public func start() async throws -> UInt16 {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = false
        // Explicitly pin local endpoint to IPv4 loopback 127.0.0.1 with port 0 (ephemeral).
        params.requiredLocalEndpoint = NWEndpoint.hostPort(
            host: NWEndpoint.Host("127.0.0.1"),
            port: NWEndpoint.Port.any
        )
        let nwListener = try NWListener(using: params)

        return try await withCheckedThrowingContinuation { continuation in
            let resumed = LockedFlag()

            nwListener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    guard let self else { return }
                    let actualPort = nwListener.port?.rawValue ?? 0
                    self.stateLock.lock()
                    self.listener = nwListener
                    self.boundPort = actualPort
                    self.stateLock.unlock()
                    if resumed.setOnce() {
                        continuation.resume(returning: actualPort)
                    }
                case let .failed(error):
                    nwListener.cancel()
                    if resumed.setOnce() {
                        continuation.resume(throwing: error)
                    }
                case .cancelled:
                    if resumed.setOnce() {
                        continuation.resume(throwing: CancellationError())
                    }
                default:
                    break
                }
            }

            nwListener.newConnectionHandler = { [weak self] connection in
                self?.handleConnection(connection)
            }

            nwListener.start(queue: listenerQueue)
        }
    }

    /// Stops accepting connections cleanly.
    public func stop() {
        stateLock.lock()
        let active = listener
        listener = nil
        boundPort = 0
        stateLock.unlock()
        active?.cancel()
    }

    // MARK: - HTTP/1.1 Connection Parsing

    private func handleConnection(_ connection: NWConnection) {
        connection.start(queue: listenerQueue)
        readHTTPRequest(from: connection, buffer: Data())
    }

    private func readHTTPRequest(from connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            if error != nil {
                connection.cancel()
                return
            }
            var acc = buffer
            if let data {
                acc.append(data)
            }
            // Enforce hard byte ceiling before finishing read.
            let maxTotal = ComputerProtocol.maxEnvelopeBytes + 65536
            if acc.count > maxTotal {
                let resp = self.makeErrorHTTPResponse(
                    status: 413,
                    requestId: "",
                    error: ErrorBody(
                        code: "payload_too_large",
                        message: "Request exceeds maximum 16 MiB envelope size.",
                        retryable: false
                    )
                )
                self.sendAndClose(resp, on: connection)
                return
            }

            switch self.tryParseHTTPRequest(acc) {
            case .incomplete:
                if isComplete {
                    let resp = self.makeErrorHTTPResponse(
                        status: 400,
                        requestId: "",
                        error: ErrorBody(
                            code: "bad_request",
                            message: "Incomplete HTTP request.",
                            retryable: false
                        )
                    )
                    self.sendAndClose(resp, on: connection)
                } else {
                    self.readHTTPRequest(from: connection, buffer: acc)
                }
            case let .invalid(status, code, msg):
                let resp = self.makeErrorHTTPResponse(
                    status: status,
                    requestId: "",
                    error: ErrorBody(code: code, message: msg, retryable: false)
                )
                self.sendAndClose(resp, on: connection)
            case let .complete(request):
                Task {
                    let responseData = await self.dispatch(request: request)
                    self.sendAndClose(responseData, on: connection)
                }
            }
        }
    }

    private func sendAndClose(_ data: Data, on connection: NWConnection) {
        connection.send(content: data, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    private struct RawHTTPRequest: Sendable {
        let method: String
        let path: String
        let headers: [String: String] // lowercased keys
        let body: Data
    }

    private enum ParseResult {
        case incomplete
        case invalid(status: Int, code: String, message: String)
        case complete(RawHTTPRequest)
    }

    private func tryParseHTTPRequest(_ buffer: Data) -> ParseResult {
        let delimiter = Data([0x0D, 0x0A, 0x0D, 0x0A]) // \r\n\r\n
        guard let headerEndRange = buffer.range(of: delimiter) else {
            if buffer.count > 65536 {
                return .invalid(status: 431, code: "headers_too_large", message: "HTTP headers exceed 64 KiB.")
            }
            return .incomplete
        }

        let headerData = buffer[..<headerEndRange.lowerBound]
        guard let headerText = String(data: headerData, encoding: .utf8) else {
            return .invalid(status: 400, code: "bad_request", message: "HTTP headers must be UTF-8.")
        }

        let lines = headerText.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else {
            return .invalid(status: 400, code: "bad_request", message: "Missing HTTP request line.")
        }

        let parts = requestLine.split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 3 else {
            return .invalid(status: 400, code: "bad_request", message: "Malformed HTTP request line.")
        }
        let method = String(parts[0])
        let rawTarget = String(parts[1])
        let httpVersion = String(parts[2])
        guard httpVersion == "HTTP/1.1" || httpVersion == "HTTP/1.0" else {
            return .invalid(status: 505, code: "http_version_not_supported", message: "Unsupported HTTP version.")
        }

        // Strip query string if present, reject traversal/empty.
        let path = rawTarget.split(separator: "?", maxSplits: 1).first.map(String.init) ?? rawTarget

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            if line.isEmpty { continue }
            guard let colonIdx = line.firstIndex(of: ":") else {
                return .invalid(status: 400, code: "bad_request", message: "Malformed HTTP header line.")
            }
            let key = line[..<colonIdx].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: colonIdx)...].trimmingCharacters(in: .whitespaces)
            if headers[key] != nil {
                // Reject duplicate auth/content-length headers to prevent smuggling.
                if key == "content-length"
                    || key == ComputerProtocol.keyHeader.lowercased()
                    || key == ComputerProtocol.instanceHeader.lowercased()
                    || key == ComputerProtocol.controlKeyHeader.lowercased()
                {
                    return .invalid(status: 400, code: "bad_request", message: "Duplicate sensitive header '\(key)'.")
                }
            }
            headers[key] = val
        }

        if let te = headers["transfer-encoding"], !te.isEmpty {
            return .invalid(status: 400, code: "bad_request", message: "Chunked transfer-encoding is not supported; supply Content-Length.")
        }

        let contentLength: Int
        if let clStr = headers["content-length"] {
            guard let parsed = Int(clStr), parsed >= 0 else {
                return .invalid(status: 400, code: "bad_request", message: "Invalid Content-Length header.")
            }
            if parsed > ComputerProtocol.maxEnvelopeBytes {
                return .invalid(status: 413, code: "payload_too_large", message: "Payload exceeds 16 MiB limit.")
            }
            contentLength = parsed
        } else {
            contentLength = 0
        }

        let bodyStart = headerEndRange.upperBound
        let availableBodyBytes = buffer.count - bodyStart
        if availableBodyBytes < contentLength {
            return .incomplete
        }
        let body = Data(buffer[bodyStart..<(bodyStart + contentLength)])
        return .complete(RawHTTPRequest(method: method, path: path, headers: headers, body: body))
    }

    // MARK: - Auth & Dispatch

    private func dispatch(request: RawHTTPRequest) async -> Data {
        // 1. Verify session key on EVERY endpoint including GET /health.
        guard let providedKey = request.headers[ComputerProtocol.keyHeader.lowercased()],
              constantTimeEquals(providedKey, sessionKey)
        else {
            return makeErrorHTTPResponse(
                status: 401,
                requestId: "",
                error: ErrorBody(
                    code: "unauthorized",
                    message: "Missing or invalid \(ComputerProtocol.keyHeader).",
                    retryable: false
                )
            )
        }

        // 2. GET /health (bare JSON, no envelope, does not require instance header).
        if request.method == "GET" && request.path == "/health" {
            let ready = await handler.isReady()
            let health = HealthResponse(instanceId: instanceId, ready: ready)
            return makeJSONHTTPResponse(status: 200, body: health)
        }

        // 3. All other endpoints require X-Local-Operator-Computer-Instance matching this instance.
        guard let providedInstance = request.headers[ComputerProtocol.instanceHeader.lowercased()],
              constantTimeEquals(providedInstance, instanceId)
        else {
            return makeErrorHTTPResponse(
                status: 409,
                requestId: "",
                error: ErrorBody(
                    code: "instance_mismatch",
                    message: "Missing or stale \(ComputerProtocol.instanceHeader).",
                    retryable: true
                )
            )
        }

        // 4. Require POST + application/json for RPC endpoints.
        guard request.method == "POST" else {
            return makeErrorHTTPResponse(
                status: 405,
                requestId: "",
                error: ErrorBody(
                    code: "method_not_allowed",
                    message: "Endpoint '\(request.path)' requires POST.",
                    retryable: false
                )
            )
        }

        if let contentType = request.headers["content-type"] {
            let mediaType = contentType.split(separator: ";", maxSplits: 1).first?
                .trimmingCharacters(in: .whitespaces).lowercased() ?? ""
            if mediaType != "application/json" {
                return makeErrorHTTPResponse(
                    status: 415,
                    requestId: "",
                    error: ErrorBody(
                        code: "unsupported_media_type",
                        message: "Content-Type must be application/json.",
                        retryable: false
                    )
                )
            }
        } else {
            return makeErrorHTTPResponse(
                status: 415,
                requestId: "",
                error: ErrorBody(
                    code: "unsupported_media_type",
                    message: "Missing Content-Type: application/json header.",
                    retryable: false
                )
            )
        }

        // 5 & 6. Strict JSON + top-level envelope validation (size, UTF-8, duplicate keys,
        //        non-finite numbers, unknown top-level fields, proto == 1).
        let headerEnvelope: RequestEnvelope
        do {
            headerEnvelope = try RequestEnvelope.decodeStrict(from: request.body)
        } catch let jsonError as StrictJSONError {
            return makeErrorHTTPResponse(
                status: 400,
                requestId: "",
                error: ErrorBody(
                    code: "invalid_json",
                    message: jsonError.localizedDescription,
                    retryable: false
                )
            )
        } catch let valError as RequestValidationError {
            let code: String
            switch valError {
            case .unknownField: code = "unknown_fields"
            case .unsupportedProto: code = "unsupported_proto"
            case .invalidEnvelope: code = "invalid_envelope"
            case .invalidParams: code = "invalid_params"
            }
            return makeErrorHTTPResponse(
                status: 400,
                requestId: "",
                error: ErrorBody(
                    code: code,
                    message: valError.localizedDescription,
                    retryable: false
                )
            )
        } catch {
            return makeErrorHTTPResponse(
                status: 400,
                requestId: "",
                error: ErrorBody(
                    code: "invalid_envelope",
                    message: "Invalid request envelope: \(error.localizedDescription)",
                    retryable: false
                )
            )
        }

        let hasValidControlKey: Bool
        if let providedControl = request.headers[ComputerProtocol.controlKeyHeader.lowercased()],
           !controlKey.isEmpty,
           constantTimeEquals(providedControl, controlKey)
        {
            hasValidControlKey = true
        } else {
            hasValidControlKey = false
        }

        let context = AuthenticatedRequestContext(
            requestId: headerEnvelope.requestId,
            invocationSource: headerEnvelope.invocationSource,
            sessionId: headerEnvelope.sessionId,
            turnId: headerEnvelope.turnId,
            workerId: headerEnvelope.workerId,
            leaseId: headerEnvelope.leaseId,
            hasValidControlKey: hasValidControlKey
        )

        // 7. Route endpoint and enforce private direct-control gate BEFORE calling handler.
        do {
            switch request.path {
            case "/status":
                let params = try decodeParams(StatusParams.self, from: headerEnvelope.params)
                let res = try await handler.handleStatus(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/apps":
                let params = try decodeParams(AppsParams.self, from: headerEnvelope.params)
                let res = try await handler.handleApps(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/observe":
                let params = try decodeParams(ObserveParams.self, from: headerEnvelope.params)
                let res = try await handler.handleObserve(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/act":
                let params = try decodeParams(ActParams.self, from: headerEnvelope.params)
                let res = try await handler.handleAct(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/batch":
                let params = try decodeParams(BatchParams.self, from: headerEnvelope.params)
                let res = try await handler.handleBatch(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/lease":
                let params = try decodeParams(LeaseParams.self, from: headerEnvelope.params)
                let res = try await handler.handleLease(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/permissions/guide":
                let params = try decodeParams(PermissionsGuideParams.self, from: headerEnvelope.params)
                if params.open {
                    try requireDirectControl(context: context, endpoint: "/permissions/guide (open=true)")
                }
                let res = try await handler.handlePermissionsGuide(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/hud/show":
                try requireDirectControl(context: context, endpoint: "/hud/show")
                let params = try decodeParams(HUDShowParams.self, from: headerEnvelope.params)
                let res = try await handler.handleHUDShow(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/hud/hide":
                try requireDirectControl(context: context, endpoint: "/hud/hide")
                let params = try decodeParams(HUDHideParams.self, from: headerEnvelope.params)
                let res = try await handler.handleHUDHide(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/hud/display":
                try requireDirectControl(context: context, endpoint: "/hud/display")
                let params = try decodeParams(HUDDisplayParams.self, from: headerEnvelope.params)
                let res = try await handler.handleHUDDisplay(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/voice/toggle":
                try requireDirectControl(context: context, endpoint: "/voice/toggle")
                let params = try decodeParams(VoiceToggleParams.self, from: headerEnvelope.params)
                let res = try await handler.handleVoiceToggle(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            case "/restart":
                try requireDirectControl(context: context, endpoint: "/restart")
                let params = try decodeParams(RestartParams.self, from: headerEnvelope.params)
                let res = try await handler.handleRestart(context: context, params: params)
                return makeSuccessHTTPResponse(requestId: context.requestId, result: res)

            default:
                return makeErrorHTTPResponse(
                    status: 404,
                    requestId: context.requestId,
                    error: ErrorBody(
                        code: "not_found",
                        message: "Unknown endpoint '\(request.path)'.",
                        retryable: false
                    )
                )
            }
        } catch let apiError as ComputerAPIError {
            return makeErrorHTTPResponse(
                status: apiError.httpStatus,
                requestId: context.requestId,
                error: apiError.toErrorBody()
            )
        } catch let leaseError as LeaseError {
            return makeErrorHTTPResponse(
                status: leaseErrorHTTPStatus(leaseError),
                requestId: context.requestId,
                error: leaseErrorBody(leaseError)
            )
        } catch let geoError as FrameGeometryError {
            return makeErrorHTTPResponse(
                status: 400,
                requestId: context.requestId,
                error: ErrorBody(
                    code: "coordinate_out_of_bounds",
                    message: geoError.localizedDescription,
                    retryable: false
                )
            )
        } catch {
            return makeErrorHTTPResponse(
                status: 400,
                requestId: context.requestId,
                error: ErrorBody(
                    code: "invalid_params",
                    message: error.localizedDescription,
                    retryable: false
                )
            )
        }
    }

    private func requireDirectControl(context: AuthenticatedRequestContext, endpoint: String) throws {
        // Both direct_ui invocation_source AND valid process-bound private control key are mandatory.
        guard context.invocationSource == .directUI, context.hasValidControlKey else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "source_forbidden",
                message: "Endpoint '\(endpoint)' requires invocation_source='direct_ui' and valid \(ComputerProtocol.controlKeyHeader).",
                retryable: false
            )
        }
    }

    private func decodeParams<P: Decodable>(_ type: P.Type, from params: JSONValue) throws -> P {
        do {
            return try params.decode(as: type)
        } catch let valError as RequestValidationError {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: valError.localizedDescription,
                retryable: false
            )
        } catch let keyError as CanonicalKeyError {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_key",
                message: keyError.localizedDescription,
                retryable: false
            )
        } catch {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: "Invalid parameters: \(error.localizedDescription)",
                retryable: false
            )
        }
    }

    private func leaseErrorHTTPStatus(_ error: LeaseError) -> Int {
        switch error {
        case .desktopBusy, .userInterrupted, .leaseInvalidOrExpired, .leaseOwnerMismatch:
            return 409
        case .leaseRequired, .invalidTTL, .missingTarget:
            return 400
        }
    }

    private func leaseErrorBody(_ error: LeaseError) -> ErrorBody {
        switch error {
        case let .desktopBusy(holder, remaining):
            return ErrorBody(
                code: "desktop_busy",
                message: "Desktop lease is currently held by session '\(holder.sessionId)'.",
                retryable: true,
                details: [
                    "holder_session_id": .string(holder.sessionId),
                    "holder_lease_id": .string(holder.leaseId),
                    "expires_in_s": .number(remaining),
                ]
            )
        case .leaseRequired:
            return ErrorBody(
                code: "lease_required",
                message: "An active desktop lease_id is required for this operation.",
                retryable: false
            )
        case let .leaseInvalidOrExpired(leaseId):
            return ErrorBody(
                code: "lease_expired",
                message: "Desktop lease '\(leaseId ?? "")' is invalid or has expired.",
                retryable: true
            )
        case let .leaseOwnerMismatch(expected, actual):
            return ErrorBody(
                code: "lease_owner_mismatch",
                message: "Lease belongs to session '\(expected)', not '\(actual)'.",
                retryable: false
            )
        case let .userInterrupted(reason):
            return ErrorBody(
                code: "user_interrupted",
                message: reason,
                retryable: false
            )
        case let .invalidTTL(requested, min, max):
            return ErrorBody(
                code: "invalid_params",
                message: "Lease ttl_s \(requested) must be within \(min)...\(max) seconds.",
                retryable: false
            )
        case .missingTarget:
            return ErrorBody(
                code: "invalid_params",
                message: "Lease acquire requires a target.",
                retryable: false
            )
        }
    }

    // MARK: - HTTP Response Formatting

    private func makeSuccessHTTPResponse<R: Encodable & Sendable>(requestId: String, result: R) -> Data {
        let envelope = SuccessEnvelope(
            proto: ComputerProtocol.version,
            instanceId: instanceId,
            requestId: requestId,
            result: result
        )
        return makeJSONHTTPResponse(status: 200, body: envelope)
    }

    private func makeErrorHTTPResponse(status: Int, requestId: String, error: ErrorBody) -> Data {
        let envelope = ErrorEnvelope(
            proto: ComputerProtocol.version,
            instanceId: instanceId,
            requestId: requestId,
            error: error
        )
        return makeJSONHTTPResponse(status: status, body: envelope)
    }

    private func makeJSONHTTPResponse<T: Encodable>(status: Int, body: T) -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        let payload = (try? encoder.encode(body)) ?? Data("{\"ok\":false}".utf8)
        let reason = Self.httpReasonPhrase(for: status)
        let headers = [
            "HTTP/1.1 \(status) \(reason)",
            "Content-Type: application/json; charset=utf-8",
            "Content-Length: \(payload.count)",
            "Cache-Control: no-store",
            "Connection: close",
            "",
            "",
        ].joined(separator: "\r\n")
        var out = Data(headers.utf8)
        out.append(payload)
        return out
    }

    private static func httpReasonPhrase(for status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 400: return "Bad Request"
        case 401: return "Unauthorized"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 409: return "Conflict"
        case 413: return "Payload Too Large"
        case 415: return "Unsupported Media Type"
        case 431: return "Request Header Fields Too Large"
        case 500: return "Internal Server Error"
        case 505: return "HTTP Version Not Supported"
        default: return "Status"
        }
    }
}

private final class LockedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var flag = false

    func setOnce() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if flag { return false }
        flag = true
        return true
    }
}
