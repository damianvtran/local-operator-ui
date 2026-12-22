import Foundation
import Security

/// Atomic discovery record (`<config_dir>/run/computer-use/host.json`) and
/// TCC restart onboarding checkpoint (`wizard-resume.json`).
///
/// Permissions enforced on disk:
/// - Directory `<config_dir>/run/computer-use`: `0700`
/// - `host.json` & `wizard-resume.json`: `0600` written via atomic temp file + `rename(2)`
public final class DiscoveryStore: @unchecked Sendable {
    public typealias SupersededHandler = @Sendable () -> Void
    public typealias PidLivenessProbe = @Sendable (Int32) -> Bool

    public let configDir: URL
    public let runDir: URL
    public let hostFileURL: URL
    public let wizardResumeURL: URL
    public let restartCheckpointURL: URL
    public let restartIntentURL: URL
    public let shortcutConfigURL: URL
    public let voicePreferenceURL: URL

    private let lock = NSLock()
    private var heartbeatTimer: DispatchSourceTimer?
    private let timerQueue = DispatchQueue(label: "com.local-operator.computer.discovery-heartbeat")
    private var currentRecord: DiscoveryRecord?
    private var supersededHandler: SupersededHandler?
    private let isPidAlive: PidLivenessProbe

    public static func defaultIsPidAlive(_ pid: Int32) -> Bool {
        guard pid > 0 else { return false }
        if kill(pid, 0) == 0 {
            return true
        }
        return errno == EPERM
    }

    public init(
        configDir: URL,
        isPidAlive: @escaping PidLivenessProbe = DiscoveryStore.defaultIsPidAlive
    ) {
        self.configDir = configDir
        self.runDir = configDir
            .appendingPathComponent("run", isDirectory: true)
            .appendingPathComponent("computer-use", isDirectory: true)
        self.hostFileURL = runDir.appendingPathComponent("host.json")
        self.wizardResumeURL = runDir.appendingPathComponent("wizard-resume.json")
        self.restartCheckpointURL = runDir.appendingPathComponent("restart-checkpoint.json")
        self.restartIntentURL = runDir.appendingPathComponent("restart-intent.json")
        self.shortcutConfigURL = runDir.appendingPathComponent("shortcut.json")
        self.voicePreferenceURL = runDir.appendingPathComponent("voice-preference.json")
        self.isPidAlive = isPidAlive
    }

    /// Resolves the default Local Operator config directory (`$LOCAL_OPERATOR_CONFIG_DIR`
    /// or `~/.local-operator`).
    public static func defaultConfigDir(overridePath: String? = nil) -> URL {
        if let overridePath, !overridePath.isEmpty {
            return URL(fileURLWithPath: (overridePath as NSString).expandingTildeInPath, isDirectory: true)
        }
        if let envDir = ProcessInfo.processInfo.environment["LOCAL_OPERATOR_CONFIG_DIR"], !envDir.isEmpty {
            return URL(fileURLWithPath: (envDir as NSString).expandingTildeInPath, isDirectory: true)
        }
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home.appendingPathComponent(".local-operator", isDirectory: true)
    }

    /// Generates a cryptographically random 64-lowercase-hex-character session key (32 bytes).
    public static func generateHexKey(byteCount: Int = 32) -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        let status = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
        if status != errSecSuccess {
            // Fallback to Swift SystemRandomNumberGenerator if SecRandom fails unexpectedly.
            var rng = SystemRandomNumberGenerator()
            for idx in 0..<byteCount {
                bytes[idx] = UInt8.random(in: 0...255, using: &rng)
            }
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// Ensures `<config_dir>/run/computer-use` exists with strict `0700` permissions.
    public func ensureRunDirectory() throws {
        let fm = FileManager.default
        try fm.createDirectory(
            at: runDir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: NSNumber(value: Int16(0o700))]
        )
        // Re-apply 0700 in case directory pre-existed with looser umask permissions.
        try fm.setAttributes([.posixPermissions: NSNumber(value: Int16(0o700))], ofItemAtPath: runDir.path)
    }

    /// Writes `host.json` atomically (`0600`) and starts the 15s heartbeat updater.
    /// When `onSuperseded` is provided, it is invoked at most once if `refreshHeartbeat` detects
    /// that a newer live companion instance has replaced `host.json`.
    public func publish(record: DiscoveryRecord, onSuperseded: SupersededHandler? = nil) throws {
        try writeAtomicJSON(record, to: hostFileURL)
        lock.lock()
        currentRecord = record
        supersededHandler = onSuperseded
        startHeartbeatLocked()
        lock.unlock()
    }

    /// Updates `heartbeat_at` immediately on disk unless another live companion instance has
    /// superseded `host.json`, in which case this instance yields without clobbering `host.json`.
    public func refreshHeartbeat(now: Double = Date().timeIntervalSince1970) throws {
        lock.lock()
        guard let existing = currentRecord else {
            lock.unlock()
            return
        }
        lock.unlock()

        if let data = try? Data(contentsOf: hostFileURL),
           let onDisk = try? JSONDecoder().decode(DiscoveryRecord.self, from: data),
           onDisk.instanceId != existing.instanceId,
           onDisk.pid != existing.pid,
           onDisk.pid > 0,
           isPidAlive(onDisk.pid)
        {
            lock.lock()
            heartbeatTimer?.cancel()
            heartbeatTimer = nil
            currentRecord = nil
            let handler = supersededHandler
            supersededHandler = nil
            lock.unlock()
            handler?()
            return
        }

        lock.lock()
        guard let stillOwned = currentRecord, stillOwned.instanceId == existing.instanceId else {
            lock.unlock()
            return
        }
        let updated = stillOwned.withHeartbeat(now)
        currentRecord = updated
        lock.unlock()
        try writeAtomicJSON(updated, to: hostFileURL)
    }

    /// Stops heartbeat and cleanly removes `host.json` if it still belongs to this instance.
    public func removeIfOwned(instanceId: String) {
        lock.lock()
        heartbeatTimer?.cancel()
        heartbeatTimer = nil
        currentRecord = nil
        supersededHandler = nil
        lock.unlock()

        guard let data = try? Data(contentsOf: hostFileURL),
              let onDisk = try? JSONDecoder().decode(DiscoveryRecord.self, from: data)
        else {
            return
        }
        if onDisk.instanceId == instanceId {
            try? FileManager.default.removeItem(at: hostFileURL)
        }
    }

    /// Reads the current `host.json` record, if present and decodable.
    public func readHostRecord() throws -> DiscoveryRecord {
        let data = try Data(contentsOf: hostFileURL)
        return try JSONDecoder().decode(DiscoveryRecord.self, from: data)
    }

    // MARK: - TCC Restart Wizard Checkpoint

    /// Persists ONLY the onboarding wizard step before a Screen Recording TCC quit-and-reopen.
    /// Explicitly NEVER saves active listening or desktop lease state.
    public struct WizardResumeCheckpoint: Codable, Equatable, Sendable {
        public let step: String
        public let savedAt: Double
        public let previousPID: Int32

        enum CodingKeys: String, CodingKey {
            case step
            case savedAt = "saved_at"
            case previousPID = "previous_pid"
        }

        public init(step: String, savedAt: Double = Date().timeIntervalSince1970, previousPID: Int32 = ProcessInfo.processInfo.processIdentifier) {
            self.step = step
            self.savedAt = savedAt
            self.previousPID = previousPID
        }
    }

    public struct RestartCheckpoint: Codable, Equatable, Sendable {
        public let step: String
        public let reason: String
        public let savedAt: Double
        public let previousPID: Int32

        enum CodingKeys: String, CodingKey {
            case step
            case reason
            case savedAt = "saved_at"
            case previousPID = "previous_pid"
        }

        public init(
            step: String,
            reason: String = "after_tcc_restart",
            savedAt: Double = Date().timeIntervalSince1970,
            previousPID: Int32 = ProcessInfo.processInfo.processIdentifier
        ) {
            self.step = step
            self.reason = reason
            self.savedAt = savedAt
            self.previousPID = previousPID
        }
    }

    public struct RestartIntent: Codable, Equatable, Sendable {
        public let reason: String
        public let oldInstanceId: String
        public let requestedAt: Double

        enum CodingKeys: String, CodingKey {
            case reason
            case oldInstanceId = "old_instance_id"
            case requestedAt = "requested_at"
        }

        public init(
            reason: String = "after_tcc_restart",
            oldInstanceId: String,
            requestedAt: Double = Date().timeIntervalSince1970
        ) {
            self.reason = reason
            self.oldInstanceId = oldInstanceId
            self.requestedAt = requestedAt
        }
    }

    public struct PersistedShortcutConfig: Codable, Equatable, Sendable {
        public let shortcut: String
        public let enabled: Bool

        public init(shortcut: String, enabled: Bool) {
            self.shortcut = shortcut
            self.enabled = enabled
        }
    }

    public struct PersistedVoicePreference: Codable, Equatable, Sendable {
        public let prefersDirectVoice: Bool

        enum CodingKeys: String, CodingKey {
            case prefersDirectVoice = "prefers_direct_voice"
        }

        public init(prefersDirectVoice: Bool) {
            self.prefersDirectVoice = prefersDirectVoice
        }
    }

    public func saveRestartCheckpoint(step: String, reason: String = "after_tcc_restart") throws {
        let checkpoint = RestartCheckpoint(step: step, reason: reason)
        try writeAtomicJSON(checkpoint, to: restartCheckpointURL)
    }

    /// Atomically persists durable `0600` `restart-intent.json` BEFORE closing HTTP or exiting
    /// so an OS-triggered TCC quit is never lost and Electron's child exit handler can respawn once.
    public func saveRestartIntent(
        reason: String = "after_tcc_restart",
        oldInstanceId: String,
        requestedAt: Double = Date().timeIntervalSince1970
    ) throws {
        let intent = RestartIntent(
            reason: reason,
            oldInstanceId: oldInstanceId,
            requestedAt: requestedAt
        )
        try writeAtomicJSON(intent, to: restartIntentURL)
    }

    /// Atomically claims and removes `restart-intent.json` once via POSIX `rename(2)`.
    public func consumeRestartIntent() -> RestartIntent? {
        let claimURL = runDir.appendingPathComponent(".restart-intent-claim.\(UUID().uuidString.lowercased())")
        guard rename(restartIntentURL.path, claimURL.path) == 0 else {
            return nil
        }
        defer { try? FileManager.default.removeItem(at: claimURL) }
        guard let data = try? Data(contentsOf: claimURL),
              let intent = try? JSONDecoder().decode(RestartIntent.self, from: data)
        else {
            return nil
        }
        return intent
    }

    /// Consumes (reads and deletes) `restart-checkpoint.json` once on `--after-tcc-restart`,
    /// falling back to legacy `wizard-resume.json` if present.
    public func consumeRestartCheckpoint() -> RestartCheckpoint? {
        if let data = try? Data(contentsOf: restartCheckpointURL),
           let checkpoint = try? JSONDecoder().decode(RestartCheckpoint.self, from: data)
        {
            try? FileManager.default.removeItem(at: restartCheckpointURL)
            return checkpoint
        }
        if let legacy = consumeWizardCheckpoint() {
            return RestartCheckpoint(
                step: legacy.step,
                reason: "after_tcc_restart",
                savedAt: legacy.savedAt,
                previousPID: legacy.previousPID
            )
        }
        return nil
    }

    public func saveWizardCheckpoint(step: String) throws {
        let checkpoint = WizardResumeCheckpoint(step: step)
        try writeAtomicJSON(checkpoint, to: wizardResumeURL)
        try saveRestartCheckpoint(step: step)
    }

    /// Consumes (reads and deletes) a saved wizard checkpoint once on `--after-tcc-restart`.
    public func consumeWizardCheckpoint() -> WizardResumeCheckpoint? {
        if let data = try? Data(contentsOf: restartCheckpointURL),
           let rc = try? JSONDecoder().decode(RestartCheckpoint.self, from: data)
        {
            try? FileManager.default.removeItem(at: restartCheckpointURL)
            try? FileManager.default.removeItem(at: wizardResumeURL)
            return WizardResumeCheckpoint(step: rc.step, savedAt: rc.savedAt, previousPID: rc.previousPID)
        }
        guard let data = try? Data(contentsOf: wizardResumeURL),
              let checkpoint = try? JSONDecoder().decode(WizardResumeCheckpoint.self, from: data)
        else {
            return nil
        }
        try? FileManager.default.removeItem(at: wizardResumeURL)
        return checkpoint
    }

    // MARK: - Persisted Shortcut Preference (0600)

    public func saveShortcutConfig(_ config: PersistedShortcutConfig) throws {
        try writeAtomicJSON(config, to: shortcutConfigURL)
    }

    public func loadShortcutConfig() -> PersistedShortcutConfig? {
        guard let data = try? Data(contentsOf: shortcutConfigURL) else { return nil }
        return try? JSONDecoder().decode(PersistedShortcutConfig.self, from: data)
    }

    // MARK: - Persisted Voice Preference (0600)

    public func saveVoicePreference(_ prefersDirectVoice: Bool) throws {
        try writeAtomicJSON(
            PersistedVoicePreference(prefersDirectVoice: prefersDirectVoice),
            to: voicePreferenceURL
        )
    }

    public func loadVoicePreference() -> PersistedVoicePreference? {
        guard let data = try? Data(contentsOf: voicePreferenceURL) else { return nil }
        return try? JSONDecoder().decode(PersistedVoicePreference.self, from: data)
    }

    // MARK: - One-Shot 0600 Control Token File (Standalone Self-Respawn)

    /// Writes a one-shot `0600` control token file so standalone `respawn_self: true` restarts
    /// never drop the control key or expose it on the command line (`ps`).
    public func writeOneShotControlToken(_ token: String) throws -> URL {
        try ensureRunDirectory()
        let url = runDir.appendingPathComponent(".control-token.\(UUID().uuidString.lowercased())")
        let data = Data(token.utf8)
        let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode_t(0o600))
        guard fd >= 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        do {
            try data.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress else { return }
                var written = 0
                while written < rawBuf.count {
                    let n = write(fd, base.advanced(by: written), rawBuf.count - written)
                    if n <= 0 {
                        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                    }
                    written += n
                }
            }
            _ = fchmod(fd, mode_t(0o600))
            _ = fsync(fd)
            close(fd)
        } catch {
            close(fd)
            try? FileManager.default.removeItem(at: url)
            throw error
        }
        return url
    }

    /// Reads and immediately unlinks a one-shot control token file.
    public static func consumeOneShotControlToken(atPath path: String) -> String? {
        let url = URL(fileURLWithPath: path)
        defer { try? FileManager.default.removeItem(at: url) }
        guard let data = try? Data(contentsOf: url),
              let token = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !token.isEmpty
        else {
            return nil
        }
        return token
    }

    // MARK: - Atomic 0600 File Helper

    private func writeAtomicJSON<T: Encodable>(_ value: T, to destination: URL) throws {
        try ensureRunDirectory()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(value)

        let tmpName = ".\(destination.lastPathComponent).tmp.\(UUID().uuidString.lowercased())"
        let tmpURL = runDir.appendingPathComponent(tmpName)

        // Create file with mode 0600 directly via POSIX open(2) so it is NEVER world-readable even briefly.
        let fd = open(tmpURL.path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, mode_t(0o600))
        guard fd >= 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        do {
            try data.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress else { return }
                var written = 0
                while written < rawBuf.count {
                    let n = write(fd, base.advanced(by: written), rawBuf.count - written)
                    if n <= 0 {
                        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                    }
                    written += n
                }
            }
            _ = fchmod(fd, mode_t(0o600))
            _ = fsync(fd)
            close(fd)
        } catch {
            close(fd)
            try? FileManager.default.removeItem(at: tmpURL)
            throw error
        }

        if rename(tmpURL.path, destination.path) != 0 {
            let err = errno
            try? FileManager.default.removeItem(at: tmpURL)
            throw POSIXError(POSIXErrorCode(rawValue: err) ?? .EIO)
        }
    }

    private func startHeartbeatLocked() {
        heartbeatTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: timerQueue)
        timer.schedule(
            deadline: .now() + ComputerProtocol.heartbeatIntervalSeconds,
            repeating: ComputerProtocol.heartbeatIntervalSeconds
        )
        timer.setEventHandler { [weak self] in
            try? self?.refreshHeartbeat()
        }
        timer.resume()
        heartbeatTimer = timer
    }
}
