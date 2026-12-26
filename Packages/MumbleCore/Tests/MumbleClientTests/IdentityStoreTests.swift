import XCTest
@testable import MumbleClient

final class IdentityStoreTests: XCTestCase {
    func testUnreadableIndexAndFailedReplacementsNeverPublishAnEdit() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("identities.json")
        let broken = Data("incomplete".utf8)
        try broken.write(to: file)
        let unreadable = IdentityStore(directory: dir)
        XCTAssertNotNil(unreadable.loadError)
        XCTAssertThrowsError(try unreadable.updateIndex { $0.removeAll() })
        XCTAssertEqual(try Data(contentsOf: file), broken)

        try FileManager.default.removeItem(at: file)
        let store = IdentityStore(directory: dir)
        let identity = ClientIdentity(id: UUID(), name: "Test", commonName: "Test", email: nil,
                                      createdAt: Date(), notAfter: nil, sha1Fingerprint: "", isImported: false)
        try store.updateIndex { $0.append(identity) }
        XCTAssertEqual(IdentityStore(directory: dir).identities.map(\.id), [identity.id])
        try FileManager.default.removeItem(at: file)
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: false)
        XCTAssertThrowsError(try store.updateIndex { $0.removeAll() })
        XCTAssertEqual(store.identities, [identity])
    }
}
