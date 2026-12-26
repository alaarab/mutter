import Foundation
import Observation
import MumbleClient

struct SavedServer: Identifiable, Codable, Hashable {
    var id = UUID()
    var name: String
    var host: String
    var port: UInt16 = 64738
    var username: String
    var identityID: UUID?
    var tokens: [String] = []
    var credentialRevision: UUID?
    var credentialID: UUID { credentialRevision ?? id }
    var certificateFingerprint: Data?
    var lastConnectedAt: Date?
    var isFavorite = true
    var accentIndex: Int = Int.random(in: 0..<8)

    var endpoint: ServerEndpoint { ServerEndpoint(host: host, port: port) }

    var displayName: String { name.isEmpty ? host : name }

    func effectiveUsername(defaultUsername: String) -> String {
        if !username.isEmpty { return username }
        return defaultUsername.isEmpty ? "Mutter" : defaultUsername
    }

    func sameAccount(as other: SavedServer) -> Bool {
        id == other.id && endpoint.matches(other.endpoint) && username == other.username
            && identityID == other.identityID
    }

    enum JoinAction { case connect, reconnect, retry }

    func joinAction(current: SavedServer?, state: ConnectionState, lost: Bool) -> JoinAction {
        guard let current, sameAccount(as: current) else { return .connect }
        // A new password must not count as a new call, or the microphone could open in another channel.
        if lost { return .retry }
        if case .reconnecting = state { return .reconnect }
        return state.isActive && joinsLike(current) ? .reconnect : .connect
    }

    /// Whether connecting would only repeat the call to `other`.
    func joinsLike(_ other: SavedServer) -> Bool {
        sameAccount(as: other) && tokens == other.tokens && credentialRevision == other.credentialRevision
    }
}

@Observable
final class ServerStore {
    private(set) var servers: [SavedServer] = []
    private(set) var status: [UUID: ServerPingResult] = [:]
    private(set) var unreachable: Set<UUID> = []
    var storageError: String?

    @ObservationIgnored private let fileURL: URL
    @ObservationIgnored private let credentials: any CredentialStore
    @ObservationIgnored private let passwords: any CredentialStore
    @ObservationIgnored private var credentialsLoaded = false

    private struct CredentialChange {
        let store: any CredentialStore
        let key: String
        let data: Data?
    }

    init(directory: URL? = nil, credentials: any CredentialStore = KeychainCredentials(),
         passwords: any CredentialStore = KeychainCredentials(service: "com.alaarab.mutter.server-password")) {
        self.credentials = credentials
        self.passwords = passwords
        let dir = directory ?? AppDirectories.support
        fileURL = dir.appendingPathComponent("servers.json")
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: fileURL.path) {
                let data = try Data(contentsOf: fileURL)
                servers = try JSONDecoder().decode([SavedServer].self, from: data)
                let hasLegacyTokens = servers.contains { !$0.tokens.isEmpty }
                for index in servers.indices {
                    let server = servers[index]
                    let key = tokenKey(server.credentialID)
                    let saved = try credentials.data(for: key)
                    if let saved {
                        servers[index].tokens = try JSONDecoder().decode([String].self, from: saved)
                    } else if !server.tokens.isEmpty {
                        try credentials.set(JSONEncoder().encode(server.tokens), for: key)
                    }
                }
                credentialsLoaded = true
                if hasLegacyTokens { persist(servers) }
            } else {
                credentialsLoaded = true
            }
        } catch { storageError = error.localizedDescription }
    }

    var favorites: [SavedServer] {
        servers.filter { $0.isFavorite }.sorted { ($0.lastConnectedAt ?? .distantPast) > ($1.lastConnectedAt ?? .distantPast) }
    }

    var recents: [SavedServer] {
        servers.filter { !$0.isFavorite }
            .sorted { ($0.lastConnectedAt ?? .distantPast) > ($1.lastConnectedAt ?? .distantPast) }
    }

    @discardableResult
    private func persist(_ updated: [SavedServer], changing changes: [CredentialChange] = []) -> Bool {
        guard canSaveCredentials else { return false }
        var applied: [(CredentialChange, Data?)] = []
        do {
            let previous = try changes.map { try $0.store.data(for: $0.key) }
            for (change, oldValue) in zip(changes, previous) {
                try change.store.set(change.data, for: change.key)
                applied.append((change, oldValue))
            }
            let metadata = updated.map { server in
                var copy = server
                copy.tokens = []
                return copy
            }
            try JSONEncoder().encode(metadata).write(to: fileURL, options: .atomic)
            servers = updated
            return true
        } catch {
            for (change, oldValue) in applied.reversed() {
                do { try change.store.set(oldValue, for: change.key) }
                catch { credentialsLoaded = false }
            }
            storageError = credentialsLoaded ? error.localizedDescription
                : "Saved credentials could not be restored. Unlock your device and reopen Mutter before editing them."
            return false
        }
    }

    @discardableResult
    func upsert(_ server: SavedServer) -> Bool {
        update(server, password: nil)
    }

    @discardableResult
    func save(_ server: SavedServer, password: String) -> Bool {
        update(server, password: password)
    }

    func save(_ server: SavedServer, password: String, defaultUsername: String, defaultIdentityID: UUID? = nil,
              updating activeServer: inout SavedServer?, client: MumbleClient) -> Bool {
        guard save(server, password: password) else { return false }
        let target = connectionTarget(server, defaultUsername: defaultUsername, defaultIdentityID: defaultIdentityID)
        if let current = activeServer, current.sameAccount(as: target) {
            client.replaceCredentials(for: target.endpoint, username: target.username,
                                      password: password.isEmpty ? nil : password, tokens: target.tokens)
            // This call still runs on the old ones, and Save & connect has to notice.
            var shown = target
            (shown.tokens, shown.credentialRevision) = (current.tokens, current.credentialRevision)
            activeServer = shown
        }
        return true
    }

    private func update(_ server: SavedServer, password: String?) -> Bool {
        guard canSaveCredentials else { return false }
        let previous = self.server(withID: server.id)
        var next = server
        let endpointChanged = previous.map { !$0.endpoint.matches(server.endpoint) } ?? false
        if endpointChanged { next.certificateFingerprint = nil }
        next.credentialRevision = previous?.credentialRevision
        let tokensChanged = (previous?.tokens ?? []) != next.tokens
        var changes: [CredentialChange] = []
        do {
            var oldPassword: Data?
            if let previous, password != nil || tokensChanged {
                oldPassword = try passwords.data(for: previous.credentialID.uuidString)
            }
            var newPassword = oldPassword
            if let password { newPassword = password.isEmpty ? nil : Data(password.utf8) }
            if tokensChanged || newPassword != oldPassword {
                // Only the atomic metadata replacement makes either new secret visible.
                next.credentialRevision = UUID()
                if let newPassword {
                    changes.append(CredentialChange(store: passwords, key: next.credentialID.uuidString, data: newPassword))
                }
                if !next.tokens.isEmpty {
                    changes.append(CredentialChange(store: credentials, key: tokenKey(next.credentialID),
                                                    data: try JSONEncoder().encode(next.tokens)))
                }
            }
        } catch { storageError = error.localizedDescription; return false }
        var updated = servers
        if let i = updated.firstIndex(where: { $0.id == next.id }) {
            updated[i] = next
        } else {
            updated.append(next)
        }
        guard persist(updated, changing: changes) else { return false }
        if endpointChanged {
            status[next.id] = nil
            unreachable.remove(next.id)
        }
        if let previous, next.credentialRevision != previous.credentialRevision { retireCredentials(previous) }
        return true
    }

    private func retireCredentials(_ server: SavedServer) {
        do {
            try passwords.set(nil, for: server.credentialID.uuidString)
            try credentials.set(nil, for: tokenKey(server.credentialID))
        } catch { storageError = error.localizedDescription }
    }

    @discardableResult
    func remove(_ server: SavedServer) -> Bool {
        let previous = self.server(withID: server.id)
        guard persist(servers.filter { $0.id != server.id }) else { return false }
        if let previous { retireCredentials(previous) }
        status[server.id] = nil
        unreachable.remove(server.id)
        return true
    }

    func server(withID id: UUID) -> SavedServer? {
        servers.first { $0.id == id }
    }

    func quickConnectServer(for endpoint: ServerEndpoint, username: String, defaultUsername: String) -> SavedServer {
        let matches = servers.filter { $0.endpoint.matches(endpoint) }
        if let exact = matches.first(where: { $0.username == username }) { return exact }
        let recent = SavedServer(name: "", host: endpoint.host, port: endpoint.port, username: username, isFavorite: false)
        let effective = recent.effectiveUsername(defaultUsername: defaultUsername)
        if let saved = matches.first(where: { $0.effectiveUsername(defaultUsername: defaultUsername) == effective }) {
            return saved
        }
        upsert(recent)
        return recent
    }

    func connectionTarget(_ saved: SavedServer, defaultUsername: String, defaultIdentityID: UUID? = nil) -> SavedServer {
        var target = server(withID: saved.id) ?? saved
        target.username = target.effectiveUsername(defaultUsername: defaultUsername)
        target.identityID = target.identityID ?? defaultIdentityID
        return target
    }

    func connectionOptions(for target: SavedServer) -> ConnectionOptions {
        var options = ConnectionOptions(username: target.username, password: password(for: target))
        options.tokens = target.tokens
        options.expectedFingerprint = target.certificateFingerprint ?? pinnedFingerprint(for: target.endpoint)
        return options
    }

    func pinnedFingerprint(for endpoint: ServerEndpoint) -> Data? {
        servers.first { $0.endpoint.matches(endpoint) && $0.certificateFingerprint != nil }?.certificateFingerprint
    }

    func markConnected(_ id: UUID) {
        guard let i = servers.firstIndex(where: { $0.id == id }) else { return }
        var updated = servers
        updated[i].lastConnectedAt = Date()
        persist(updated)
    }

    func setFingerprint(_ fingerprint: Data, for endpoint: ServerEndpoint) {
        var updated = servers
        for i in updated.indices where updated[i].endpoint.matches(endpoint) {
            updated[i].certificateFingerprint = fingerprint
        }
        if updated != servers { persist(updated) }
    }

    private func tokenKey(_ id: UUID) -> String { "tokens-\(id.uuidString)" }

    func password(for server: SavedServer) -> String? {
        guard let current = self.server(withID: server.id), current.endpoint.matches(server.endpoint) else { return nil }
        do { return try passwords.data(for: current.credentialID.uuidString).flatMap { String(data: $0, encoding: .utf8) } }
        catch { credentialsLoaded = false; storageError = error.localizedDescription; return nil }
    }

    private var canSaveCredentials: Bool {
        guard credentialsLoaded else {
            storageError = "Saved credentials could not be read. Unlock your device and reopen Mutter before editing them."
            return false
        }
        return true
    }

    @MainActor
    func refreshStatus() async {
        let list = servers
        await withTaskGroup(of: (UUID, ServerEndpoint, ServerPingResult?).self) { group in
            for server in list {
                group.addTask { (server.id, server.endpoint, await ServerPinger.ping(server.endpoint)) }
            }
            for await (id, endpoint, result) in group {
                guard !Task.isCancelled else { return }
                recordStatus(result, for: id, endpoint: endpoint)
            }
        }
    }

    func recordStatus(_ result: ServerPingResult?, for id: UUID, endpoint: ServerEndpoint) {
        guard server(withID: id)?.endpoint.matches(endpoint) == true else { return }
        status[id] = result
        if result == nil { unreachable.insert(id) } else { unreachable.remove(id) }
    }
}
