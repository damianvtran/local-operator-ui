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
    /// Optional, public display copy for this call only. Never infer it from the request body.
    public let cursorIntent: String?
    public let cursorScope: CursorScope

    // Only the separately authenticated direct HUD keeps its existing presentation.
    // Claiming direct_ui in an ordinary tool envelope must never opt into it.
    package var presentationScope: CursorScope {
        invocationSource == .directUI && hasValidControlKey ? .desktop : cursorScope
    }

    public init(
        requestId: String,
        invocationSource: InvocationSource,
        sessionId: String,
        turnId: String?,
        workerId: String?,
        leaseId: String?,
        hasValidControlKey: Bool,
        cursorIntent: String? = nil,
        cursorScope: CursorScope = .app
    ) {
        self.requestId = requestId
        self.invocationSource = invocationSource
        self.sessionId = sessionId
        self.turnId = turnId
        self.workerId = workerId
        self.leaseId = leaseId
        self.hasValidControlKey = hasValidControlKey
        self.cursorIntent = cursorIntent
        self.cursorScope = cursorScope
    }
}

/// A desktop cue is opt-in, including on the first request of a multi-app task.
/// Old clients, repeated headers and unknown values all stay window-local.
enum CursorScopeHeader {
    static let name = "x-lop-cursor-scope"

    static func decode(_ header: String?, path: String, params: JSONValue) -> CursorScope {
        guard header == "desktop", case .object(let fields) = params else { return .app }
        switch path {
        case "/act", "/batch", "/observe": return .desktop
        case "/apps" where fields["operation"] == .string("launch")
            || fields["operation"] == .string("focus")
            || fields["operation"] == .string("move")
            || fields["operation"] == .string("resize")
            || fields["operation"] == .string("minimize")
            || fields["operation"] == .string("zoom")
            || fields["operation"] == .string("close"):
            return .desktop
        case "/lease" where fields["operation"] == .string("acquire") && fields["mode"] == .string("input"):
            return .desktop
        default: return .app
        }
    }
}

/// Keep optional metadata out of the strict JSON envelope so older hosts still accept the action.
/// Ambiguous, malformed or unsafe labels are *absent*, never a reason to retry an input operation.
enum CursorIntentHeader {
    static let name = "x-lop-cursor-intent"

    static func decode(_ header: String?, path: String, params: JSONValue) -> String? {
        switch path {
        case "/act", "/batch", "/observe": break
        case "/apps":
            guard case .object(let fields) = params,
                  fields["operation"] == .string("launch") || fields["operation"] == .string("focus") else { return nil }
        case "/lease":
            guard case .object(let fields) = params,
                  fields["operation"] == .string("acquire"),
                  fields["mode"] == .string("input") else { return nil }
        default: return nil
        }
        guard let header, header.utf8.count <= ((320 + 2) / 3) * 4,
              let data = Data(base64Encoded: header), data.count <= 320,
              data.base64EncodedString() == header,
              let label = String(data: data, encoding: .utf8) else { return nil }
        return CursorFeedback.publicLabel(label)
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
    func handleLeaseUpdate(context: AuthenticatedRequestContext, params: LeaseUpdateParams) async throws -> LeaseUpdateResult
    func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult
    func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult
    func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult
    func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult
    func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult
    func handleVoiceSample(context: AuthenticatedRequestContext, params: VoiceSampleParams) async throws -> VoiceSampleResult
    func handleVoiceStream(context: AuthenticatedRequestContext, params: VoiceStreamParams) async throws -> AsyncStream<Data>
    func handleVoiceCue(context: AuthenticatedRequestContext, params: VoiceCueParams) async throws -> VoiceCueResult
    func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult
    func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult
    func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult
    func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult
    func handleCursorState(context: AuthenticatedRequestContext, params: CursorStateParams) async throws -> CursorStateResult
    func handleRecordStart(context: AuthenticatedRequestContext, params: RecordStartParams) async throws -> RecordStartResult
    func handleRecordStop(context: AuthenticatedRequestContext, params: RecordStopParams) async throws -> RecordStopResult
    func handleRecordStatus(context: AuthenticatedRequestContext, params: RecordStatusParams) async throws -> RecordStatusResult
    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult
    /// Invoked after the HTTP `/restart` JSON response has been flushed to the socket.
    func didFlushRestartResponse(params: RestartParams)
    /// Invoked when `ComputerHTTPServer.stop()` tears down listeners so in-flight long-polls unblock immediately.
    func serverDidStop()
}

public extension ComputerHostHandler {
    func handleCursorState(context: AuthenticatedRequestContext, params: CursorStateParams) async throws -> CursorStateResult {
        CursorStateResult(ok: true, visible: params.mode != .hidden, mode: params.mode)
    }
    func handleRecordStart(context: AuthenticatedRequestContext, params: RecordStartParams) async throws -> RecordStartResult {
        throw ComputerAPIError(
            httpStatus: 501,
            code: RecordingErrorCode.capabilityUnsupported,
            message: "Native screen recording is not supported by this handler."
        )
    }
    func handleRecordStop(context: AuthenticatedRequestContext, params: RecordStopParams) async throws -> RecordStopResult {
        throw ComputerAPIError(
            httpStatus: 501,
            code: RecordingErrorCode.capabilityUnsupported,
            message: "Native screen recording is not supported by this handler."
        )
    }
    func handleRecordStatus(context: AuthenticatedRequestContext, params: RecordStatusParams) async throws -> RecordStatusResult {
        throw ComputerAPIError(
            httpStatus: 501,
            code: RecordingErrorCode.capabilityUnsupported,
            message: "Native screen recording is not supported by this handler."
        )
    }
    func handleVoiceSample(context: AuthenticatedRequestContext, params: VoiceSampleParams) async throws -> VoiceSampleResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "Voice sample capture is not supported by this handler.")
    }
    func handleVoiceStream(context: AuthenticatedRequestContext, params: VoiceStreamParams) async throws -> AsyncStream<Data> {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "Voice streaming is not supported by this handler.")
    }
    func handleVoiceCue(context: AuthenticatedRequestContext, params: VoiceCueParams) async throws -> VoiceCueResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "Voice cues are not supported by this handler.")
    }
    func handleLeaseUpdate(context: AuthenticatedRequestContext, params: LeaseUpdateParams) async throws -> LeaseUpdateResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "Lease updates are not supported by this handler.")
    }
    func didFlushRestartResponse(params: RestartParams) {}
    func serverDidStop() {}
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
/// - Private direct-control endpoints (`/hud/*`, `/voice/toggle`, `/voice/sample`, `/restart`, and
///   `/permissions/guide` with `open: true`) require BOTH `invocation_source == "direct_ui"`
///   AND valid `X-Local-Operator-Computer-Control-Key`; otherwise HTTP 403 `source_forbidden`
///   is returned immediately before any handler runs (zero windows, zero focus changes).
public final class ComputerHTTPServer: @unchecked Sendable {
    public let instanceId: String
    public let sessionKey: String
    public let controlKey: String
    private let handler: any ComputerHostHandler
    private let directEventQueue: DirectEventQueue?

    private let listenerQueue = DispatchQueue(label: "com.local-operator.computer.http-listener", attributes: .concurrent)
    private let stateLock = NSLock()
    private var listener: NWListener?
    private var boundPort: UInt16 = 0
    private var activeConnections: [ObjectIdentifier: KeepAliveConnection] = [:]

    private static let maxConcurrentConnections = 64
    private static let idleTimeoutSeconds: TimeInterval = 30.0
    private static let keepAliveTimeoutHeaderValue = 30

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
        handler: any ComputerHostHandler,
        directEventQueue: DirectEventQueue? = nil
    ) {
        self.instanceId = instanceId
        self.sessionKey = sessionKey
        self.controlKey = controlKey
        self.handler = handler
        self.directEventQueue = directEventQueue
    }

    public var port: UInt16 {
        stateLock.lock()
        defer { stateLock.unlock() }
        return boundPort
    }

    /// Starts listening strictly on `127.0.0.1:0` with `TCP_NODELAY` and returns the OS-assigned ephemeral port.
    public func start() async throws -> UInt16 {
        let tcpOptions = NWProtocolTCP.Options()
        tcpOptions.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcpOptions)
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

    /// Stops accepting connections cleanly, unblocks any in-flight long-polls, and closes active keep-alive sockets.
    public func stop() {
        directEventQueue?.shutdown()
        handler.serverDidStop()
        stateLock.lock()
        let active = listener
        listener = nil
        boundPort = 0
        let conns = Array(activeConnections.values)
        activeConnections.removeAll()
        stateLock.unlock()
        active?.cancel()
        for conn in conns {
            conn.close()
        }
    }

    // MARK: - HTTP/1.1 Persistent Keep-Alive Connection Loop

    private final class KeepAliveConnection: @unchecked Sendable {
        let nwConnection: NWConnection
        private let lock = NSLock()
        private var idleTimer: DispatchSourceTimer?
        private var closed = false
        private var closeHandler: (@Sendable () -> Void)?
        // Single-flight dispatch task + optional disconnect watcher that owns the receive
        // slot while a long request is in flight on this connection.
        private var inflightTask: Task<Void, Never>?
        private var inflightRunning = false
        private var inflightGeneration: UInt64 = 0
        private var watcherArmed = false
        private var watcherGeneration: UInt64 = 0
        private var watcherResumeReady = false
        private var watcherPaused = false
        private var prefetched = Data()
        private var deferred = Data()

        /// Marks a dispatch in flight BEFORE its Task is created. The Task cannot finish
        /// before the connection knows it started, which used to leave a stale inflight
        /// pointer (and stall the next keep-alive request).
        func beginInflight() -> UInt64 {
            lock.lock()
            defer { lock.unlock() }
            inflightGeneration &+= 1
            inflightRunning = true
            inflightTask = nil
            return inflightGeneration
        }

        /// Attaches the dispatch Task to the generation that started it. A connection that
        /// closed in between cancels the task; a task that already finished is never revived.
        func attachInflightTask(_ task: Task<Void, Never>, generation: UInt64) {
            lock.lock()
            if inflightRunning, inflightGeneration == generation, !closed {
                inflightTask = task
                lock.unlock()
                return
            }
            let shouldCancel = closed
            lock.unlock()
            if shouldCancel { task.cancel() }
        }

        /// Arms the single receive slot for the disconnect watcher. Returns nil when the
        /// connection is already closed or no dispatch is in flight.
        func armDisconnectWatcher() -> UInt64? {
            lock.lock()
            defer { lock.unlock() }
            guard !closed, inflightRunning else { return nil }
            watcherArmed = true
            watcherGeneration &+= 1
            watcherResumeReady = false
            watcherPaused = false
            prefetched = Data()
            deferred = Data()
            return watcherGeneration
        }

        var inflightActive: Bool {
            lock.lock()
            defer { lock.unlock() }
            return inflightRunning
        }

        func finishInflight(_ generation: UInt64) {
            lock.lock()
            guard inflightGeneration == generation else {
                lock.unlock()
                return
            }
            inflightRunning = false
            inflightTask = nil
            lock.unlock()
        }

        /// Records bytes arriving on the watcher's receive slot. Returns false when the
        /// callback belongs to a disarmed watcher generation.
        @discardableResult
        func appendPrefetched(_ data: Data, generation: UInt64) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard watcherArmed, watcherGeneration == generation else { return false }
            prefetched.append(data)
            return true
        }

        /// True while the current watcher generation still owns the receive slot.
        func isWatcherCurrent(_ generation: UInt64) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return watcherArmed && watcherGeneration == generation && !closed
        }

        /// Releases the receive slot after buffering bytes that arrived during dispatch.
        /// The response completion drains them immediately; leaving a receive pending here
        /// would park a pipelined request until the next receive event (or idle timeout).
        func markWatcherPaused(generation: UInt64) {
            lock.lock()
            if watcherArmed, watcherGeneration == generation {
                watcherPaused = true
            }
            lock.unlock()
        }

        var watcherIsPaused: Bool {
            lock.lock()
            defer { lock.unlock() }
            return watcherPaused
        }

        /// Response finished sending. If the disconnect watcher still owns the receive slot,
        /// park `leftover` for it and let its next callback resume parsing; returns true.
        func handoffToWatcherIfArmed(leftover: Data) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard watcherArmed else { return false }
            deferred.append(leftover)
            watcherResumeReady = true
            return true
        }

        var watcherReadyToResume: Bool {
            lock.lock()
            defer { lock.unlock() }
            return watcherResumeReady
        }

        /// Disarms the watcher and returns buffered bytes in wire order (leftover first,
        /// then bytes that arrived during dispatch).
        func disarmWatcherAndTakeBuffers() -> Data {
            lock.lock()
            defer { lock.unlock() }
            watcherArmed = false
            watcherResumeReady = false
            watcherPaused = false
            watcherGeneration &+= 1
            var out = deferred
            out.append(prefetched)
            deferred = Data()
            prefetched = Data()
            return out
        }

        init(nwConnection: NWConnection) {
            self.nwConnection = nwConnection
        }

        func setOnClose(_ handler: (@Sendable () -> Void)?) {
            let alreadyClosed: Bool
            lock.lock()
            alreadyClosed = closed
            closeHandler = alreadyClosed ? nil : handler
            lock.unlock()
            if alreadyClosed {
                handler?()
            }
        }

        func armIdleTimer(queue: DispatchQueue, timeout: TimeInterval, onTimeout: @escaping @Sendable () -> Void) {
            lock.lock()
            idleTimer?.cancel()
            if closed {
                idleTimer = nil
                lock.unlock()
                return
            }
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + timeout)
            timer.setEventHandler {
                onTimeout()
            }
            timer.resume()
            idleTimer = timer
            lock.unlock()
        }

        func cancelIdleTimer() {
            lock.lock()
            idleTimer?.cancel()
            idleTimer = nil
            lock.unlock()
        }

        func close() {
            lock.lock()
            if closed {
                lock.unlock()
                return
            }
            closed = true
            idleTimer?.cancel()
            idleTimer = nil
            let onClose = closeHandler
            closeHandler = nil
            let inflight = inflightTask
            inflightTask = nil
            inflightRunning = false
            inflightGeneration &+= 1
            watcherArmed = false
            watcherResumeReady = false
            watcherPaused = false
            watcherGeneration &+= 1
            lock.unlock()
            // A closed connection (client gone, server stopping) cancels the in-flight
            // handler so long traversals stop instead of running to their own deadline.
            inflight?.cancel()
            onClose?()
            nwConnection.cancel()
        }

        var isClosed: Bool {
            lock.lock()
            defer { lock.unlock() }
            return closed
        }
    }

    private func handleConnection(_ connection: NWConnection) {
        let wrapper = KeepAliveConnection(nwConnection: connection)
        let connID = ObjectIdentifier(wrapper)

        stateLock.lock()
        let tooMany = activeConnections.count >= Self.maxConcurrentConnections
        if !tooMany {
            activeConnections[connID] = wrapper
        }
        stateLock.unlock()

        if tooMany {
            connection.start(queue: listenerQueue)
            let resp = makeErrorHTTPResponse(
                status: 503,
                requestId: "",
                error: ErrorBody(
                    code: "server_busy",
                    message: "Too many concurrent loopback connections.",
                    retryable: true
                ),
                keepAlive: false
            )
            connection.send(content: resp, completion: .contentProcessed { _ in
                connection.cancel()
            })
            return
        }

        connection.stateUpdateHandler = { [weak self, weak wrapper] state in
            switch state {
            case .failed, .cancelled:
                guard let self, let wrapper else { return }
                self.releaseConnection(wrapper)
            default:
                break
            }
        }
        connection.start(queue: listenerQueue)
        processConnectionBuffer(wrapper, buffer: Data())
    }

    private func releaseConnection(_ wrapper: KeepAliveConnection) {
        wrapper.close()
        stateLock.lock()
        activeConnections.removeValue(forKey: ObjectIdentifier(wrapper))
        stateLock.unlock()
    }

    private func processConnectionBuffer(_ wrapper: KeepAliveConnection, buffer: Data) {
        guard !wrapper.isClosed else { return }

        // If we already have buffered bytes (e.g., pipelined/back-to-back request), try parsing before reading more.
        if !buffer.isEmpty {
            let maxTotal = ComputerProtocol.maxEnvelopeBytes + 65536
            if buffer.count > maxTotal {
                let resp = makeErrorHTTPResponse(
                    status: 413,
                    requestId: "",
                    error: ErrorBody(
                        code: "payload_too_large",
                        message: "Request exceeds maximum 16 MiB envelope size.",
                        retryable: false
                    ),
                    keepAlive: false
                )
                sendResponse(resp, on: wrapper, keepAlive: false, leftover: Data(), postFlush: nil)
                return
            }

            switch tryParseHTTPRequest(buffer) {
            case .incomplete:
                break // Need more bytes from socket
            case let .invalid(status, code, msg):
                let resp = makeErrorHTTPResponse(
                    status: status,
                    requestId: "",
                    error: ErrorBody(code: code, message: msg, retryable: false),
                    keepAlive: false
                )
                sendResponse(resp, on: wrapper, keepAlive: false, leftover: Data(), postFlush: nil)
                return
            case let .complete(request, consumedBytes):
                wrapper.cancelIdleTimer()
                let leftover = consumedBytes < buffer.count ? Data(buffer[consumedBytes...]) : Data()
                startDispatch(request: request, leftover: leftover, keepAlive: Self.outcomeKeepAliveDefault, isComplete: false, on: wrapper)
                return
            }
        }

        // Arm idle timeout while waiting for next request bytes.
        wrapper.armIdleTimer(queue: listenerQueue, timeout: Self.idleTimeoutSeconds) { [weak self, weak wrapper] in
            guard let self, let wrapper else { return }
            self.releaseConnection(wrapper)
        }

        wrapper.nwConnection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self, weak wrapper] data, _, isComplete, error in
            guard let self, let wrapper else { return }
            wrapper.cancelIdleTimer()

            if error != nil || wrapper.isClosed {
                self.releaseConnection(wrapper)
                return
            }

            var acc = buffer
            if let data, !data.isEmpty {
                acc.append(data)
            }

            if acc.isEmpty && isComplete {
                // Clean peer close between keep-alive requests.
                self.releaseConnection(wrapper)
                return
            }

            let maxTotal = ComputerProtocol.maxEnvelopeBytes + 65536
            if acc.count > maxTotal {
                let resp = self.makeErrorHTTPResponse(
                    status: 413,
                    requestId: "",
                    error: ErrorBody(
                        code: "payload_too_large",
                        message: "Request exceeds maximum 16 MiB envelope size.",
                        retryable: false
                    ),
                    keepAlive: false
                )
                self.sendResponse(resp, on: wrapper, keepAlive: false, leftover: Data(), postFlush: nil)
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
                        ),
                        keepAlive: false
                    )
                    self.sendResponse(resp, on: wrapper, keepAlive: false, leftover: Data(), postFlush: nil)
                } else {
                    self.processConnectionBuffer(wrapper, buffer: acc)
                }
            case let .invalid(status, code, msg):
                let resp = self.makeErrorHTTPResponse(
                    status: status,
                    requestId: "",
                    error: ErrorBody(code: code, message: msg, retryable: false),
                    keepAlive: false
                )
                self.sendResponse(resp, on: wrapper, keepAlive: false, leftover: Data(), postFlush: nil)
            case let .complete(request, consumedBytes):
                let leftover = consumedBytes < acc.count ? Data(acc[consumedBytes...]) : Data()
                startDispatch(request: request, leftover: leftover, keepAlive: true, isComplete: isComplete, on: wrapper)
            }
        }
    }

    /// Runs one request's handler in a cancellable task tracked by its connection. Long
    /// endpoints arm a disconnect watcher so an aborted client cancels the in-flight task
    /// (e.g. an AX traversal stops mid-walk) instead of letting it run to its deadline.
    private func startDispatch(
        request: RawHTTPRequest,
        leftover: Data,
        keepAlive: Bool,
        isComplete: Bool,
        on wrapper: KeepAliveConnection
    ) {
        let watchDisconnect = leftover.isEmpty && !isComplete && Self.disconnectWatchedPaths.contains(request.path)
        // Mark the dispatch in flight and arm the disconnect watcher BEFORE the Task can
        // run. A fast-failing request can no longer finish before beginInflight, which
        // previously left a stale inflight flag and stalled the next keep-alive request.
        let generation = wrapper.beginInflight()
        if watchDisconnect, let watcherGeneration = wrapper.armDisconnectWatcher() {
            watchInflightDisconnect(on: wrapper, generation: watcherGeneration)
        }
        let task = Task { [weak self, weak wrapper] in
            guard let wrapper else { return }
            guard let self else {
                wrapper.finishInflight(generation)
                return
            }
            let outcome = await self.dispatch(request: request)
            wrapper.finishInflight(generation)
            if Task.isCancelled {
                self.releaseConnection(wrapper)
                return
            }
            if let streamResp = outcome.streamResponse {
                self.sendChunkedStream(streamResp, on: wrapper)
            } else {
                self.sendResponse(
                    outcome.responseData,
                    on: wrapper,
                    keepAlive: outcome.keepAlive && keepAlive && !isComplete,
                    leftover: leftover,
                    postFlush: outcome.postFlush
                )
            }
        }
        wrapper.attachInflightTask(task, generation: generation)
    }

    /// Endpoints long enough (AX traversals, settles, batches) that a client disconnect
    /// must cancel the in-flight handler task.
    private static let disconnectWatchedPaths: Set<String> = ["/observe", "/act", "/batch"]
    /// Sentinel for the buffered-parse path, which has no `isComplete` socket signal.
    private static let outcomeKeepAliveDefault = true

    private func watchInflightDisconnect(on wrapper: KeepAliveConnection, generation: UInt64) {
        wrapper.nwConnection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self, weak wrapper] data, _, isComplete, error in
            guard let self, let wrapper else { return }
            if error != nil || isComplete || wrapper.isClosed {
                self.releaseConnection(wrapper)
                return
            }
            guard wrapper.isWatcherCurrent(generation) else { return }
            let received = data ?? Data()
            if !received.isEmpty { wrapper.appendPrefetched(received, generation: generation) }
            if !wrapper.inflightActive && wrapper.watcherReadyToResume {
                let buffered = wrapper.disarmWatcherAndTakeBuffers()
                self.processConnectionBuffer(wrapper, buffer: buffered)
                return
            }
            if !received.isEmpty {
                // Bytes arrived while the handler is still running (or the response is not
                // on the wire yet). Park them and release the receive slot; the response
                // completion resumes parsing immediately instead of waiting for another
                // receive event that may never arrive.
                wrapper.markWatcherPaused(generation: generation)
                return
            }
            // No data yet: keep owning the receive slot to notice a client disconnect;
            // pipelined bytes stay buffered in order.
            self.watchInflightDisconnect(on: wrapper, generation: generation)
        }
    }

    private func sendResponse(
        _ data: Data,
        on wrapper: KeepAliveConnection,
        keepAlive: Bool,
        leftover: Data,
        postFlush: (@Sendable () -> Void)?
    ) {
        wrapper.nwConnection.send(content: data, completion: .contentProcessed { [weak self, weak wrapper] sendError in
            if let postFlush {
                postFlush()
            }
            guard let self, let wrapper else { return }
            if sendError != nil || !keepAlive || wrapper.isClosed {
                self.releaseConnection(wrapper)
                return
            }
            if wrapper.handoffToWatcherIfArmed(leftover: leftover) {
                if wrapper.watcherIsPaused {
                    // The watcher released the receive slot after buffering bytes during
                    // dispatch: drain them now so a pipelined request never waits for a
                    // receive event (or the idle timeout) that will not come.
                    let buffered = wrapper.disarmWatcherAndTakeBuffers()
                    self.processConnectionBuffer(wrapper, buffer: buffered)
                    return
                }
                // The disconnect watcher still owns the receive slot; it resumes the
                // parser with the parked bytes on its next event. Keep the idle timeout.
                wrapper.armIdleTimer(queue: self.listenerQueue, timeout: Self.idleTimeoutSeconds) { [weak self, weak wrapper] in
                    guard let self, let wrapper else { return }
                    self.releaseConnection(wrapper)
                }
                return
            }
            self.processConnectionBuffer(wrapper, buffer: leftover)
        })
    }

    private struct RawHTTPRequest: Sendable {
        let method: String
        let path: String
        let httpVersion: String
        let headers: [String: String] // lowercased keys
        let body: Data

        var wantsKeepAlive: Bool {
            let connHeader = headers["connection"]?.lowercased() ?? ""
            if httpVersion == "HTTP/1.1" {
                return !connHeader.contains("close")
            }
            return connHeader.contains("keep-alive")
        }
    }

    private struct ChunkedStreamResponse: Sendable {
        let headersData: Data
        let stream: AsyncStream<Data>
        let keepAliveIntervalSeconds: TimeInterval
    }

    private struct DispatchOutcome: Sendable {
        let responseData: Data
        let keepAlive: Bool
        let postFlush: (@Sendable () -> Void)?
        let streamResponse: ChunkedStreamResponse?

        init(
            responseData: Data,
            keepAlive: Bool,
            postFlush: (@Sendable () -> Void)?,
            streamResponse: ChunkedStreamResponse? = nil
        ) {
            self.responseData = responseData
            self.keepAlive = keepAlive
            self.postFlush = postFlush
            self.streamResponse = streamResponse
        }
    }

    /// Serializes HTTP/1.1 chunked writes onto one `NWConnection` so audio frames,
    /// loopback keepalives, and the `0\r\n\r\n` terminator never interleave on the wire.
    private actor ChunkedStreamWriter {
        private let wrapper: KeepAliveConnection
        private var failed = false

        init(wrapper: KeepAliveConnection) {
            self.wrapper = wrapper
        }

        func writeRaw(_ data: Data) async -> Bool {
            guard !failed, !wrapper.isClosed else {
                failed = true
                return false
            }
            let ok = await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
                wrapper.nwConnection.send(content: data, completion: .contentProcessed { error in
                    cont.resume(returning: error == nil)
                })
            }
            if !ok {
                failed = true
            }
            return ok
        }

        func writeFrameChunk(_ frame: Data) async -> Bool {
            guard !frame.isEmpty else { return true }
            return await writeRaw(VoiceStreamWireCodec.encodeHTTPChunk(frame))
        }
    }

    private func sendChunkedStream(_ streamResp: ChunkedStreamResponse, on wrapper: KeepAliveConnection) {
        wrapper.cancelIdleTimer()

        let streamTask = Task { [weak self, weak wrapper] in
            guard let self, let wrapper else { return }
            let writer = ChunkedStreamWriter(wrapper: wrapper)
            guard await writer.writeRaw(streamResp.headersData) else {
                self.releaseConnection(wrapper)
                return
            }

            // Watch for client TCP close so a disconnected Electron bridge tears down promptly
            // even while the mic is squelched and producing zero frames.
            self.watchStreamDisconnect(on: wrapper)

            let keepAliveNs = UInt64(max(1.0, streamResp.keepAliveIntervalSeconds) * 1_000_000_000.0)
            let keepAliveTask = Task { [weak self, weak wrapper] in
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: keepAliveNs)
                    guard !Task.isCancelled, let wrapper, !wrapper.isClosed else { break }
                    let nowMs = Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
                    let frame = VoiceStreamWireCodec.encodeKeepalive(timestampMs: nowMs)
                    if !(await writer.writeFrameChunk(frame)) {
                        self?.releaseConnection(wrapper)
                        break
                    }
                }
            }
            defer { keepAliveTask.cancel() }

            for await frame in streamResp.stream {
                if Task.isCancelled || wrapper.isClosed {
                    break
                }
                if !(await writer.writeFrameChunk(frame)) {
                    break
                }
            }

            keepAliveTask.cancel()
            if !Task.isCancelled && !wrapper.isClosed {
                _ = await writer.writeRaw(VoiceStreamWireCodec.httpChunkTerminator)
            }
            self.releaseConnection(wrapper)
        }

        wrapper.setOnClose {
            streamTask.cancel()
        }
    }

    private func watchStreamDisconnect(on wrapper: KeepAliveConnection) {
        guard !wrapper.isClosed else { return }
        wrapper.nwConnection.receive(minimumIncompleteLength: 1, maximumLength: 1024) { [weak self, weak wrapper] _, _, isComplete, error in
            guard let self, let wrapper else { return }
            if isComplete || error != nil || wrapper.isClosed {
                self.releaseConnection(wrapper)
                return
            }
            self.watchStreamDisconnect(on: wrapper)
        }
    }

    private enum ParseResult {
        case incomplete
        case invalid(status: Int, code: String, message: String)
        case complete(RawHTTPRequest, consumedBytes: Int)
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
                if key == CursorIntentHeader.name || key == CursorScopeHeader.name {
                    headers[key] = ""
                    continue
                }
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
        let consumedBytes = bodyStart + contentLength
        let body = Data(buffer[bodyStart..<consumedBytes])
        return .complete(
            RawHTTPRequest(
                method: method,
                path: path,
                httpVersion: httpVersion,
                headers: headers,
                body: body
            ),
            consumedBytes: consumedBytes
        )
    }

    // MARK: - Auth & Dispatch

    private func dispatch(request: RawHTTPRequest) async -> DispatchOutcome {
        let keepAlive = request.wantsKeepAlive

        // 1. Verify session key on EVERY endpoint including GET /health.
        guard let providedKey = request.headers[ComputerProtocol.keyHeader.lowercased()],
              constantTimeEquals(providedKey, sessionKey)
        else {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 401,
                    requestId: "",
                    error: ErrorBody(
                        code: "unauthorized",
                        message: "Missing or invalid \(ComputerProtocol.keyHeader).",
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        }

        // 2. GET /health (bare JSON, no envelope, does not require instance header).
        if request.method == "GET" && request.path == "/health" {
            let ready = await handler.isReady()
            let health = HealthResponse(instanceId: instanceId, ready: ready)
            return DispatchOutcome(
                responseData: makeJSONHTTPResponse(status: 200, body: health, keepAlive: keepAlive),
                keepAlive: keepAlive,
                postFlush: nil
            )
        }

        // 3. All other endpoints require X-Local-Operator-Computer-Instance matching this instance.
        guard let providedInstance = request.headers[ComputerProtocol.instanceHeader.lowercased()],
              constantTimeEquals(providedInstance, instanceId)
        else {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 409,
                    requestId: "",
                    error: ErrorBody(
                        code: "instance_mismatch",
                        message: "Missing or stale \(ComputerProtocol.instanceHeader).",
                        retryable: true
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        }

        // 4. Require POST + application/json for RPC endpoints.
        guard request.method == "POST" else {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 405,
                    requestId: "",
                    error: ErrorBody(
                        code: "method_not_allowed",
                        message: "Endpoint '\(request.path)' requires POST.",
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        }

        if let contentType = request.headers["content-type"] {
            let mediaType = contentType.split(separator: ";", maxSplits: 1).first?
                .trimmingCharacters(in: .whitespaces).lowercased() ?? ""
            if mediaType != "application/json" {
                return DispatchOutcome(
                    responseData: makeErrorHTTPResponse(
                        status: 415,
                        requestId: "",
                        error: ErrorBody(
                            code: "unsupported_media_type",
                            message: "Content-Type must be application/json.",
                            retryable: false
                        ),
                        keepAlive: keepAlive
                    ),
                    keepAlive: keepAlive,
                    postFlush: nil
                )
            }
        } else {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 415,
                    requestId: "",
                    error: ErrorBody(
                        code: "unsupported_media_type",
                        message: "Missing Content-Type: application/json header.",
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        }

        // 5 & 6. Strict JSON + top-level envelope validation (size, UTF-8, duplicate keys,
        //        non-finite numbers, unknown top-level fields, proto == 1).
        let headerEnvelope: RequestEnvelope
        do {
            headerEnvelope = try RequestEnvelope.decodeStrict(from: request.body)
        } catch let jsonError as StrictJSONError {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 400,
                    requestId: "",
                    error: ErrorBody(
                        code: "invalid_json",
                        message: jsonError.localizedDescription,
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        } catch let valError as RequestValidationError {
            let code: String
            switch valError {
            case .unknownField: code = "unknown_fields"
            case .unsupportedProto: code = "unsupported_proto"
            case .invalidEnvelope: code = "invalid_envelope"
            case .invalidParams: code = "invalid_params"
            }
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 400,
                    requestId: "",
                    error: ErrorBody(
                        code: code,
                        message: valError.localizedDescription,
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        } catch {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 400,
                    requestId: "",
                    error: ErrorBody(
                        code: "invalid_envelope",
                        message: "Invalid request envelope: \(error.localizedDescription)",
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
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
            hasValidControlKey: hasValidControlKey,
            cursorIntent: CursorIntentHeader.decode(
                request.headers[CursorIntentHeader.name], path: request.path, params: headerEnvelope.params
            ),
            cursorScope: CursorScopeHeader.decode(
                request.headers[CursorScopeHeader.name], path: request.path, params: headerEnvelope.params
            )
        )

        // 7. Route endpoint and enforce private direct-control gate BEFORE calling handler.
        do {
            switch request.path {
            case "/status":
                let params = try decodeParams(StatusParams.self, from: headerEnvelope.params)
                let res = try await handler.handleStatus(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/apps":
                let params = try decodeParams(AppsParams.self, from: headerEnvelope.params)
                let res = try await handler.handleApps(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/observe":
                let params = try decodeParams(ObserveParams.self, from: headerEnvelope.params)
                let res = try await handler.handleObserve(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/act":
                let params = try decodeParams(ActParams.self, from: headerEnvelope.params)
                let res = try await handler.handleAct(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/batch":
                let params = try decodeParams(BatchParams.self, from: headerEnvelope.params)
                let res = try await handler.handleBatch(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/cursor/state":
                // Authorized for any valid session key (both agent_tool and direct_ui).
                let params = try decodeParams(CursorStateParams.self, from: headerEnvelope.params)
                let res = try await handler.handleCursorState(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/record/start":
                let params = try decodeParams(RecordStartParams.self, from: headerEnvelope.params)
                let res = try await handler.handleRecordStart(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/record/stop":
                let params = try decodeParams(RecordStopParams.self, from: headerEnvelope.params)
                let res = try await handler.handleRecordStop(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/record/status":
                let params = try decodeParams(RecordStatusParams.self, from: headerEnvelope.params)
                let res = try await handler.handleRecordStatus(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/lease":
                let params = try decodeParams(LeaseParams.self, from: headerEnvelope.params)
                let res = try await handler.handleLease(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/lease/update":
                let params = try decodeParams(LeaseUpdateParams.self, from: headerEnvelope.params)
                let res = try await handler.handleLeaseUpdate(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/permissions/guide":
                let params = try decodeParams(PermissionsGuideParams.self, from: headerEnvelope.params)
                if params.open {
                    try requireDirectControl(context: context, endpoint: "/permissions/guide (open=true)")
                }
                let res = try await handler.handlePermissionsGuide(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/hud/show":
                try requireDirectControl(context: context, endpoint: "/hud/show")
                let params = try decodeParams(HUDShowParams.self, from: headerEnvelope.params)
                let res = try await handler.handleHUDShow(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/hud/hide":
                try requireDirectControl(context: context, endpoint: "/hud/hide")
                let params = try decodeParams(HUDHideParams.self, from: headerEnvelope.params)
                let res = try await handler.handleHUDHide(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/hud/display":
                try requireDirectControl(context: context, endpoint: "/hud/display")
                let params = try decodeParams(HUDDisplayParams.self, from: headerEnvelope.params)
                let res = try await handler.handleHUDDisplay(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/voice/toggle":
                try requireDirectControl(context: context, endpoint: "/voice/toggle")
                let params = try decodeParams(VoiceToggleParams.self, from: headerEnvelope.params)
                let res = try await handler.handleVoiceToggle(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/voice/sample":
                try requireDirectControl(context: context, endpoint: "/voice/sample")
                let params = try decodeParams(VoiceSampleParams.self, from: headerEnvelope.params)
                let res = try await handler.handleVoiceSample(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/voice/stream":
                try requireDirectControl(context: context, endpoint: "/voice/stream")
                let params = try decodeParams(VoiceStreamParams.self, from: headerEnvelope.params)
                let stream = try await handler.handleVoiceStream(context: context, params: params)
                let headers = makeChunkedBinaryStreamHeaders(requestId: context.requestId)
                return DispatchOutcome(
                    responseData: Data(),
                    keepAlive: false,
                    postFlush: nil,
                    streamResponse: ChunkedStreamResponse(
                        headersData: headers,
                        stream: stream,
                        keepAliveIntervalSeconds: 15.0
                    )
                )

            case "/voice/cue":
                try requireDirectControl(context: context, endpoint: "/voice/cue")
                let params = try decodeParams(VoiceCueParams.self, from: headerEnvelope.params)
                let res = try await handler.handleVoiceCue(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/shortcut/configure":
                try requireDirectControl(context: context, endpoint: "/shortcut/configure")
                let params = try decodeParams(ShortcutConfigureParams.self, from: headerEnvelope.params)
                let res = try await handler.handleShortcutConfigure(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/shortcut/test":
                try requireDirectControl(context: context, endpoint: "/shortcut/test")
                let params = try decodeParams(ShortcutTestParams.self, from: headerEnvelope.params)
                let res = try await handler.handleShortcutTest(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/direct/events":
                try requireDirectControl(context: context, endpoint: "/direct/events")
                let params = try decodeParams(DirectEventsParams.self, from: headerEnvelope.params)
                let res = try await handler.handleDirectEvents(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/direct/ack":
                try requireDirectControl(context: context, endpoint: "/direct/ack")
                let params = try decodeParams(DirectAckParams.self, from: headerEnvelope.params)
                let res = try await handler.handleDirectAck(context: context, params: params)
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: keepAlive),
                    keepAlive: keepAlive,
                    postFlush: nil
                )

            case "/restart":
                try requireDirectControl(context: context, endpoint: "/restart")
                let params = try decodeParams(RestartParams.self, from: headerEnvelope.params)
                let res = try await handler.handleRestart(context: context, params: params)
                let hostHandler = self.handler
                return DispatchOutcome(
                    responseData: makeSuccessHTTPResponse(requestId: context.requestId, result: res, keepAlive: false),
                    keepAlive: false,
                    postFlush: {
                        hostHandler.didFlushRestartResponse(params: params)
                    }
                )

            default:
                return DispatchOutcome(
                    responseData: makeErrorHTTPResponse(
                        status: 404,
                        requestId: context.requestId,
                        error: ErrorBody(
                            code: "not_found",
                            message: "Unknown endpoint '\(request.path)'.",
                            retryable: false
                        ),
                        keepAlive: keepAlive
                    ),
                    keepAlive: keepAlive,
                    postFlush: nil
                )
            }
        } catch let apiError as ComputerAPIError {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: apiError.httpStatus,
                    requestId: context.requestId,
                    error: apiError.toErrorBody(),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        } catch let leaseError as LeaseError {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: leaseErrorHTTPStatus(leaseError),
                    requestId: context.requestId,
                    error: leaseErrorBody(leaseError),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        } catch let geoError as FrameGeometryError {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 400,
                    requestId: context.requestId,
                    error: ErrorBody(
                        code: "coordinate_out_of_bounds",
                        message: geoError.localizedDescription,
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        } catch let valError as RequestValidationError {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 400,
                    requestId: context.requestId,
                    error: ErrorBody(
                        code: "invalid_params",
                        message: valError.localizedDescription,
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        } catch let keyError as CanonicalKeyError {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 400,
                    requestId: context.requestId,
                    error: ErrorBody(
                        code: "invalid_key",
                        message: keyError.localizedDescription,
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        } catch let decodingError as DecodingError {
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 400,
                    requestId: context.requestId,
                    error: ErrorBody(
                        code: "invalid_params",
                        message: decodingError.localizedDescription,
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
            )
        } catch {
            // Unexpected OS / runtime failures (e.g. LaunchServices NSError) must surface as
            // 500 internal_error rather than being misclassified as 400 invalid_params.
            return DispatchOutcome(
                responseData: makeErrorHTTPResponse(
                    status: 500,
                    requestId: context.requestId,
                    error: ErrorBody(
                        code: "internal_error",
                        message: error.localizedDescription,
                        retryable: false
                    ),
                    keepAlive: keepAlive
                ),
                keepAlive: keepAlive,
                postFlush: nil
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
        case let .desktopBusy(_, remaining):
            return ErrorBody(
                code: "desktop_busy",
                message: "Another desktop lease conflicts with this request.",
                retryable: true,
                details: ["expires_in_s": .number(remaining)]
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
        case .leaseOwnerMismatch:
            return ErrorBody(
                code: "lease_owner_mismatch",
                message: "Lease belongs to another session.",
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

    package func makeSuccessHTTPResponse<R: Encodable & Sendable>(
        requestId: String,
        result: R,
        keepAlive: Bool
    ) -> Data {
        let envelope = SuccessEnvelope(
            proto: ComputerProtocol.version,
            instanceId: instanceId,
            requestId: requestId,
            result: result
        )
        return makeJSONHTTPResponse(status: 200, body: envelope, keepAlive: keepAlive, requestId: requestId)
    }

    package func makeErrorHTTPResponse(
        status: Int,
        requestId: String,
        error: ErrorBody,
        keepAlive: Bool
    ) -> Data {
        let envelope = ErrorEnvelope(
            proto: ComputerProtocol.version,
            instanceId: instanceId,
            requestId: requestId,
            error: error
        )
        return makeJSONHTTPResponse(status: status, body: envelope, keepAlive: keepAlive, requestId: requestId)
    }

    private func makeChunkedBinaryStreamHeaders(requestId: String) -> Data {
        let headerLines = [
            "HTTP/1.1 200 OK",
            "Content-Type: application/octet-stream",
            "Transfer-Encoding: chunked",
            "Cache-Control: no-store",
            "Connection: close",
            "\(ComputerProtocol.instanceHeader): \(instanceId)",
            "X-Local-Operator-Request-Id: \(requestId)",
            "",
            "",
        ]
        return Data(headerLines.joined(separator: "\r\n").utf8)
    }

    package func makeJSONHTTPResponse<T: Encodable>(
        status: Int,
        body: T,
        keepAlive: Bool,
        requestId: String = "unknown"
    ) -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        let effectiveStatus: Int
        let payload: Data
        do {
            payload = try encoder.encode(body)
            effectiveStatus = status
        } catch {
            fputs(
                "[computer] JSON encoding failed (status=\(status), request_id=\(requestId)): \(error)\n",
                stderr
            )
            effectiveStatus = 500
            let fallbackEnvelope = ErrorEnvelope(
                proto: ComputerProtocol.version,
                instanceId: instanceId,
                requestId: requestId,
                error: ErrorBody(
                    code: "encoding_failed",
                    message: "Failed to encode response payload.",
                    retryable: false
                )
            )
            if let encodedFallback = try? encoder.encode(fallbackEnvelope) {
                payload = encodedFallback
            } else {
                let safeInstance = Self.jsonEscapedString(instanceId)
                let safeReq = Self.jsonEscapedString(requestId)
                let raw = #"{"proto":\#(ComputerProtocol.version),"instance_id":"\#(safeInstance)","request_id":"\#(safeReq)","ok":false,"error":{"code":"encoding_failed","message":"Failed to encode response payload.","retryable":false,"details":{}}}"#
                payload = Data(raw.utf8)
            }
        }
        let reason = Self.httpReasonPhrase(for: effectiveStatus)
        var headerLines = [
            "HTTP/1.1 \(effectiveStatus) \(reason)",
            "Content-Type: application/json; charset=utf-8",
            "Content-Length: \(payload.count)",
            "Cache-Control: no-store",
            keepAlive ? "Connection: keep-alive" : "Connection: close",
        ]
        if keepAlive {
            headerLines.append("Keep-Alive: timeout=\(Self.keepAliveTimeoutHeaderValue)")
        }
        headerLines.append("")
        headerLines.append("")
        let headers = headerLines.joined(separator: "\r\n")
        var out = Data(headers.utf8)
        out.append(payload)
        return out
    }

    private static func jsonEscapedString(_ value: String) -> String {
        var out = ""
        out.reserveCapacity(value.count)
        for scalar in value.unicodeScalars {
            switch scalar.value {
            case 0x22: out += "\\\""
            case 0x5C: out += "\\\\"
            case 0x08: out += "\\b"
            case 0x0C: out += "\\f"
            case 0x0A: out += "\\n"
            case 0x0D: out += "\\r"
            case 0x09: out += "\\t"
            case 0x00..<0x20:
                out += String(format: "\\u%04x", scalar.value)
            default:
                out.unicodeScalars.append(scalar)
            }
        }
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
        case 503: return "Service Unavailable"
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
