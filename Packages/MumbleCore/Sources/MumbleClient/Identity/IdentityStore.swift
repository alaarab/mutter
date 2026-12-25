#if canImport(Security)
import Foundation
import Security
import CryptoKit

public struct ClientIdentity: Identifiable, Codable, Hashable, Sendable {
    public var id: UUID
    public var name: String
    public var commonName: String
    public var email: String?
    public var createdAt: Date
    public var notAfter: Date?
    public var sha1Fingerprint: String
    public var isImported: Bool

    var keychainLabel: String { "com.alaarab.mutter.identity.\(id.uuidString)" }
}

public final class IdentityStore {
    public static let shared = IdentityStore()

    private let fileURL: URL
    private let lock = NSLock()
    private var cache: [ClientIdentity]
    public let loadError: Error?

    public init(directory: URL? = nil) {
        let dir = directory ?? AppDirectories.support
        fileURL = dir.appendingPathComponent("identities.json")
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            cache = try Self.load(fileURL)
            loadError = nil
        } catch {
            cache = []
            loadError = error
        }
    }

    private static func load(_ file: URL) throws -> [ClientIdentity] {
        do {
            return try JSONDecoder().decode([ClientIdentity].self, from: Data(contentsOf: file))
        } catch CocoaError.fileReadNoSuchFile {
            return []
        }
    }

    public var identities: [ClientIdentity] {
        lock.lock()
        defer { lock.unlock() }
        return cache
    }

    func updateIndex(_ change: (inout [ClientIdentity]) -> Void) throws {
        lock.lock()
        defer { lock.unlock() }
        if let loadError { throw loadError }
        var updated = cache
        change(&updated)
        try JSONEncoder().encode(updated).write(to: fileURL, options: .atomic)
        cache = updated
    }

    public func create(name: String, commonName: String, email: String?) throws -> ClientIdentity {
        if let loadError { throw loadError }
        let id = UUID()
        var identity = ClientIdentity(
            id: id, name: name, commonName: commonName, email: email,
            createdAt: Date(), notAfter: nil, sha1Fingerprint: "", isImported: false
        )
        let result = try CertificateGenerator.makeSelfSigned(commonName: commonName, email: email, keyTag: identity.keychainLabel)
        identity.sha1Fingerprint = IdentityStore.sha1Hex(result.der)
        identity.notAfter = DERReader.certificateNotAfter(result.der)

        let addCert: [CFString: Any] = [
            kSecClass: kSecClassCertificate,
            kSecValueRef: result.certificate,
            kSecAttrLabel: identity.keychainLabel,
        ]
        let status = SecItemAdd(addCert as CFDictionary, nil)
        guard status == errSecSuccess || status == errSecDuplicateItem else {
            SecItemDelete([kSecClass: kSecClassKey, kSecAttrApplicationTag: Data(identity.keychainLabel.utf8)] as CFDictionary)
            throw CertificateError.keychain(status)
        }

        do {
            try updateIndex { $0.append(identity) }
        } catch {
            removeKeychainItems(for: identity)
            throw error
        }
        return identity
    }

    public func importPKCS12(_ data: Data, password: String, name: String) throws -> ClientIdentity {
        if let loadError { throw loadError }
        var items: CFArray?
        let options: [CFString: Any] = [kSecImportExportPassphrase: password]
        let status = SecPKCS12Import(data as CFData, options as CFDictionary, &items)
        guard status == errSecSuccess,
              let array = items as? [[String: Any]],
              let first = array.first,
              let identityRef = first[kSecImportItemIdentity as String],
              CFGetTypeID(identityRef as AnyObject) == SecIdentityGetTypeID() else {
            throw CertificateError.importFailed(status)
        }
        let secIdentity = identityRef as! SecIdentity
        var certRef: SecCertificate?
        SecIdentityCopyCertificate(secIdentity, &certRef)
        guard let cert = certRef else { throw CertificateError.importFailed(status) }
        let der = SecCertificateCopyData(cert) as Data
        let fingerprint = IdentityStore.sha1Hex(der)
        let existing = identities.first { $0.sha1Fingerprint == fingerprint }
        if let existing, self.secIdentity(for: existing) != nil {
            return existing
        }
        let summary = (SecCertificateCopySubjectSummary(cert) as String?) ?? name
        let identity = existing ?? ClientIdentity(
            id: UUID(), name: name, commonName: summary, email: nil,
            createdAt: Date(), notAfter: DERReader.certificateNotAfter(der),
            sha1Fingerprint: fingerprint, isImported: true
        )
        let add: [CFString: Any] = [
            kSecValueRef: secIdentity,
            kSecAttrLabel: identity.keychainLabel,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let addStatus = SecItemAdd(add as CFDictionary, nil)
        if addStatus == errSecDuplicateItem {
            let relabel = SecItemUpdate(
                [kSecClass: kSecClassCertificate, kSecValueRef: cert] as CFDictionary,
                [kSecAttrLabel: identity.keychainLabel] as CFDictionary
            )
            guard relabel == errSecSuccess else { throw CertificateError.keychain(relabel) }
        } else if addStatus != errSecSuccess {
            throw CertificateError.keychain(addStatus)
        }
        guard self.secIdentity(for: identity) != nil else { throw CertificateError.notFound }
        guard existing == nil else { return identity }
        try updateIndex { $0.append(identity) }
        return identity
    }

    @discardableResult
    public func delete(_ identity: ClientIdentity) -> Bool {
        do { try updateIndex { list in list.removeAll { $0.id == identity.id } } }
        catch { return false }
        removeKeychainItems(for: identity)
        return true
    }

    private func removeKeychainItems(for identity: ClientIdentity) {
        if let sec = secIdentity(for: identity) {
            var cert: SecCertificate?
            var key: SecKey?
            SecIdentityCopyCertificate(sec, &cert)
            SecIdentityCopyPrivateKey(sec, &key)
            if let cert { SecItemDelete([kSecClass: kSecClassCertificate, kSecValueRef: cert] as CFDictionary) }
            if let key { SecItemDelete([kSecClass: kSecClassKey, kSecValueRef: key] as CFDictionary) }
        }
        SecItemDelete([kSecClass: kSecClassCertificate, kSecAttrLabel: identity.keychainLabel] as CFDictionary)
        SecItemDelete([kSecClass: kSecClassKey, kSecAttrApplicationTag: Data(identity.keychainLabel.utf8)] as CFDictionary)
    }

    public func hasKeychainItem(for identity: ClientIdentity) -> Bool {
        secIdentity(for: identity) != nil
    }

    public func secIdentity(for identity: ClientIdentity) -> SecIdentity? {
        let query: [CFString: Any] = [
            kSecClass: kSecClassIdentity,
            kSecAttrLabel: identity.keychainLabel,
            kSecReturnRef: true,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let result, CFGetTypeID(result) == SecIdentityGetTypeID() else { return nil }
        return (result as! SecIdentity)
    }

    static func sha1Hex(_ data: Data) -> String {
        Insecure.SHA1.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
#endif
