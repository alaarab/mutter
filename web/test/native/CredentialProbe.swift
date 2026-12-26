import Foundation
import MumbleClient

final class MemoryCredentials: CredentialStore {
    var values: [String: Data] = [:]
    var failReads = false
    var failWrites = false
    var writes = 0
    var afterWrite: (() -> Void)?
    struct Unavailable: Error {}
    func data(for key: String) throws -> Data? {
        if failReads { throw Unavailable() }
        return values[key]
    }
    func set(_ data: Data?, for key: String) throws {
        if failWrites { throw Unavailable() }
        values[key] = data
        writes += 1
        afterWrite?()
    }
}

@main
struct CredentialProbe {
    static func check(_ condition: @autoclosure () throws -> Bool) throws {
        let result = try condition()
        precondition(result)
    }

    static func checkSavedServerRetry() throws {
        let saved = SavedServer(name: "Home", host: "example.invalid", username: "Lee", identityID: UUID())
        try check(saved.joinAction(current: saved, state: .disconnected, lost: true) == .retry)
        try check(saved.joinAction(current: saved, state: .reconnecting(attempt: 1), lost: false) == .reconnect)
        try check(saved.joinAction(current: saved, state: .disconnected, lost: false) == .connect)
        try check(saved.joinAction(current: nil, state: .disconnected, lost: true) == .connect)
        func changed(_ edit: (inout SavedServer) -> Void) throws {
            var other = saved
            edit(&other)
            try check(other.joinAction(current: saved, state: .disconnected, lost: true) == .connect)
        }
        try changed { $0.id = UUID() }
        try changed { $0.port += 1 }
        try changed { $0.username = "Sam" }
        try changed { $0.identityID = UUID() }
        for edit in [{ $0.credentialRevision = UUID() }, { $0.tokens = ["other"] }] as [(inout SavedServer) -> Void] {
            var login = saved
            edit(&login)
            try check(login.joinAction(current: saved, state: .disconnected, lost: true) == .retry)
            try check(login.joinAction(current: saved, state: .reconnecting(attempt: 1), lost: false) == .reconnect)
            try check(login.joinAction(current: saved, state: .connected, lost: false) == .connect)
        }
    }

    static func savedServerChecks() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let secrets = MemoryCredentials()
        let passwords = MemoryCredentials()
        let store = ServerStore(directory: directory, credentials: secrets, passwords: passwords)
        var server = SavedServer(name: "Voice", host: "Voice.example.org", username: "", identityID: UUID(), tokens: ["room"])
        try check(store.save(server, password: "first"))
        let pin = Data([1, 2, 3])
        store.setFingerprint(pin, for: server.endpoint)
        server = store.servers[0]
        let original = server
        server.name = "Renamed"
        server.accentIndex = (server.accentIndex + 1) % 8
        server.host = "voice.example.org"
        try check(store.save(server, password: "first"))
        try check(store.servers[0].credentialRevision == original.credentialRevision)
        try check(original.joinsLike(store.servers[0]))
        let reopened = ServerStore(directory: directory, credentials: secrets, passwords: passwords)
        let match = reopened.quickConnectServer(for: server.endpoint, username: "Alice", defaultUsername: "Alice")
        try check(match.id == server.id && reopened.servers.count == 1)
        try check(match.identityID == server.identityID && match.certificateFingerprint == pin)
        let target = reopened.connectionTarget(match, defaultUsername: "Alice")
        let options = reopened.connectionOptions(for: target)
        try check(options.username == "Alice" && options.password == "first" && options.tokens == ["room"])
        try check(options.expectedFingerprint == pin)
        var tokenEdit = match
        tokenEdit.tokens = ["another"]
        try check(reopened.save(tokenEdit, password: "first"))
        let tokenRevision = reopened.servers[0].credentialRevision
        try check(tokenRevision != match.credentialRevision)
        try check(reopened.save(tokenEdit, password: ""))
        try check(reopened.servers[0].credentialRevision != tokenRevision && reopened.password(for: tokenEdit) == nil)
        let clearedRevision = reopened.servers[0].credentialRevision
        try check(reopened.save(tokenEdit, password: ""))
        try check(reopened.servers[0].credentialRevision == clearedRevision)
        let exact = SavedServer(name: "Explicit", host: server.host, username: "Alice")
        try check(reopened.upsert(exact))
        try check(reopened.quickConnectServer(for: server.endpoint, username: "Alice", defaultUsername: "Alice").id == exact.id)
        try check(reopened.quickConnectServer(for: server.endpoint, username: "Mutter", defaultUsername: "").id == server.id)

        let ping = ServerPingResult(users: 3, maxUsers: 20, latencyMs: 12)
        reopened.recordStatus(ping, for: server.id, endpoint: server.endpoint)
        try check(reopened.status[server.id] == ping)
        reopened.recordStatus(nil, for: server.id, endpoint: server.endpoint)
        try check(reopened.status[server.id] == nil && reopened.unreachable.contains(server.id))
        var edited = match
        edited.port += 1
        try check(reopened.upsert(edited))
        try check(reopened.server(withID: server.id)?.certificateFingerprint == nil)
        reopened.recordStatus(ping, for: server.id, endpoint: server.endpoint)
        try check(reopened.status[server.id] == nil && !reopened.unreachable.contains(server.id))
        reopened.recordStatus(ping, for: server.id, endpoint: edited.endpoint)
        edited.host = "another.invalid"
        try check(reopened.upsert(edited))
        reopened.recordStatus(nil, for: server.id, endpoint: server.endpoint)
        try check(reopened.status[server.id] == nil && !reopened.unreachable.contains(server.id))
    }

    @MainActor static func waitForDisconnect(_ client: MumbleClient, removed: String? = nil) async throws {
        let deadline = Date().addingTimeInterval(5)
        for _ in 0..<200 {
            if client.session.state == .disconnected {
                if let removed {
                    if FileManager.default.fileExists(atPath: removed) { return }
                } else if client.session.lastError != nil { return }
            }
            if Date() >= deadline { break }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        fatalError("Timed out waiting for \(removed == nil ? "login rejection" : "first session removal")")
    }

    @MainActor static func passwordChange(port: UInt16, removed: String) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let passwords = MemoryCredentials()
        let store = ServerStore(directory: directory, credentials: MemoryCredentials(), passwords: passwords)
        let certificate = UUID()
        let saved = SavedServer(name: "Test", host: "127.0.0.1", port: port, username: "", tokens: ["room"])
        try check(store.save(saved, password: "first"))
        let client = MumbleClient()
        defer { client.disconnect() }
        let quick = store.quickConnectServer(for: saved.endpoint, username: "Alice", defaultUsername: "Alice")
        try check(quick.id == saved.id && store.servers.count == 1)
        let active = store.connectionTarget(quick, defaultUsername: "Alice", defaultIdentityID: certificate)
        client.connect(to: active.endpoint, options: store.connectionOptions(for: active))
        try await waitForConnection(client, after: 0)

        var editor = store.servers[0]
        try check(store.save(editor, password: "second"))
        let updated = store.connectionTarget(editor, defaultUsername: "Alice", defaultIdentityID: certificate)
        try check(updated.credentialRevision != active.credentialRevision)
        try check(!active.joinsLike(updated))
        try check(updated.joinsLike(store.connectionTarget(editor, defaultUsername: "Alice", defaultIdentityID: certificate)))
        let first = client.session.connectionNumber
        client.disconnect()
        try await waitForDisconnect(client, removed: removed)
        client.connect(to: updated.endpoint, options: store.connectionOptions(for: updated))
        try await waitForConnection(client, after: first)
        let second = client.session.connectionNumber
        client.sendText(html: "fake-server:drop-my-connection", to: .channel(0), recipientArrivalNumber: nil)
        try await waitForConnection(client, after: second)

        let third = client.session.connectionNumber
        var current: SavedServer? = updated
        editor.tokens = ["new-room"]
        try check(store.save(editor, password: "third", defaultUsername: "Alice", defaultIdentityID: certificate, updating: &current, client: client))
        passwords.failWrites = true
        try check(!store.save(editor, password: "unsaved", defaultUsername: "Alice", defaultIdentityID: certificate, updating: &current, client: client))
        passwords.failWrites = false
        editor.name = "Renamed"
        try check(store.save(editor, password: "third"))
        let edited = store.connectionTarget(editor, defaultUsername: "Alice", defaultIdentityID: certificate)
        try check(edited.joinAction(current: current, state: .connected, lost: false) == .connect)
        client.replaceCredentials(for: ServerEndpoint(host: "other.invalid"), username: "Alice", password: nil, tokens: [])
        client.replaceCredentials(for: updated.endpoint, username: "Bob", password: nil, tokens: [])
        client.sendText(html: "fake-server:drop-my-connection", to: .channel(0), recipientArrivalNumber: nil)
        try await waitForConnection(client, after: third)

        let fourth = client.session.connectionNumber
        client.sendText(html: "fake-server:drop-my-connection", to: .channel(0), recipientArrivalNumber: nil)
        try await waitForDisconnect(client)
        try check(client.session.wasConnectedThisSession)
        try check(store.save(editor, password: "fourth", defaultUsername: "Alice", defaultIdentityID: certificate, updating: &current, client: client))
        client.retryConnection()
        try await waitForConnection(client, after: fourth)
        print("PASS password change and reconnect")
    }

    @MainActor static func main() async throws {
        if CommandLine.arguments.count == 3 {
            return try await passwordChange(port: UInt16(CommandLine.arguments[1])!, removed: CommandLine.arguments[2])
        }
        try savedServerChecks()
        try checkSavedServerRetry()
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("servers.json")
        var legacy = SavedServer(name: "Test", host: "example.invalid", username: "Test", tokens: ["legacy-private-token"])
        let original = try JSONEncoder().encode([legacy])
        try original.write(to: file)
        let secrets = MemoryCredentials()
        let passwords = MemoryCredentials()
        let store = ServerStore(directory: directory, credentials: secrets, passwords: passwords)
        try check(store.servers.first?.tokens == legacy.tokens)
        try check(!String(data: try Data(contentsOf: file), encoding: .utf8)!.contains("legacy-private-token"))
        let reopened = ServerStore(directory: directory, credentials: secrets, passwords: passwords)
        try check(reopened.servers.first?.tokens == legacy.tokens)
        try check(secrets.writes == 1)
        reopened.markConnected(legacy.id)
        reopened.setFingerprint(Data([1, 2, 3]), for: legacy.endpoint)
        legacy.name = "Renamed"
        try check(reopened.upsert(legacy))
        try check(secrets.writes == 1)
        legacy.tokens = ["updated-private-token"]
        try check(reopened.upsert(legacy))
        try check(ServerStore(directory: directory, credentials: secrets, passwords: passwords).servers.first?.tokens == legacy.tokens)
        try check(reopened.save(legacy, password: "original-password"))
        passwords.failWrites = true
        try check(!reopened.save(legacy, password: "replacement"))
        passwords.failWrites = false
        try check(reopened.password(for: legacy) == "original-password")
        var replacement = legacy
        replacement.host = "replacement.invalid"
        replacement.tokens = ["other-token"]
        passwords.afterWrite = {
            let snapshot = ServerStore(directory: directory, credentials: secrets, passwords: passwords)
            if snapshot.servers.first?.host == legacy.host {
                precondition(snapshot.password(for: legacy) == "original-password")
            }
        }
        try check(reopened.save(replacement, password: "replacement"))
        passwords.afterWrite = nil
        try check(reopened.password(for: legacy) == nil)
        try check(reopened.password(for: replacement) == "replacement")
        try check(reopened.save(legacy, password: "original-password"))
        let secureMetadata = try Data(contentsOf: file)
        let originalServers = reopened.servers
        let originalTokens = secrets.values
        let originalPasswords = passwords.values
        try FileManager.default.removeItem(at: file)
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: false)
        var changed = legacy
        changed.name = "Unsaved"
        changed.tokens = ["unsaved-token"]
        try check(!reopened.save(changed, password: "unsaved-password"))
        try check(reopened.servers == originalServers)
        try check(secrets.values == originalTokens)
        try check(passwords.values == originalPasswords)
        try check(!reopened.remove(legacy))
        try check(reopened.servers == originalServers)
        try check(secrets.values == originalTokens)
        try check(passwords.values == originalPasswords)
        try FileManager.default.removeItem(at: file)
        let corrupted = Data("broken metadata".utf8)
        try corrupted.write(to: file)
        let damaged = ServerStore(directory: directory, credentials: secrets, passwords: passwords)
        try check(damaged.storageError != nil)
        try check(!damaged.upsert(legacy))
        try check(try Data(contentsOf: file) == corrupted)
        try secureMetadata.write(to: file)
        secrets.failReads = true
        let locked = ServerStore(directory: directory, credentials: secrets, passwords: passwords)
        try check(locked.storageError != nil)
        try check(!locked.upsert(legacy))
        try check(!locked.remove(legacy))
        try check(try Data(contentsOf: file) == secureMetadata)
        secrets.failReads = false
        secrets.values = [:]
        secrets.failWrites = true
        try original.write(to: file)
        let failedMigration = ServerStore(directory: directory, credentials: secrets, passwords: passwords)
        try check(failedMigration.storageError != nil)
        try check(try Data(contentsOf: file) == original)
        let suite = "mutter-test-\(UUID())"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("turn-private-password", forKey: "turnPassword")
        let oldValue = Data(defaults.string(forKey: "turnPassword")!.utf8)
        do {
            _ = try secrets.migrate(oldValue, for: "turnPassword") { defaults.removeObject(forKey: "turnPassword") }
            preconditionFailure("Failed migration was accepted")
        } catch {}
        try check(defaults.string(forKey: "turnPassword") != nil)
        secrets.failWrites = false
        let migrated = try secrets.migrate(oldValue, for: "turnPassword") { defaults.removeObject(forKey: "turnPassword") }
        try check(migrated == oldValue)
        try check(defaults.object(forKey: "turnPassword") == nil)
        try check(try secrets.data(for: "turnPassword") == oldValue)
        print("PASS: credentials migrate, reopen, update, and survive storage failures")
    }
}
