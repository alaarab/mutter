import Foundation
import MumbleProtocol

public struct ServerEndpoint: Hashable, Codable, Sendable {
    public var host: String
    public var port: UInt16

    public init(host: String, port: UInt16 = 64738) {
        self.host = host
        self.port = port
    }

    public var displayString: String {
        port == 64738 ? host : "\(host):\(port)"
    }

    public func matches(_ other: ServerEndpoint) -> Bool {
        host.lowercased() == other.host.lowercased() && port == other.port
    }
}

public struct Channel: Identifiable, Hashable, Sendable {
    public var id: UInt32
    public var parentID: UInt32?
    public var name: String { didSet { if name != oldValue { formerNames.insert(oldValue) } } }
    var formerNames: Set<String> = []
    public var description: String?
    public var descriptionHash: Data?
    public var position: Int32 = 0
    public var isTemporary = false
    public var maxUsers: UInt32 = 0
    public var links: Set<UInt32> = []
    public var isEnterRestricted = false
    public var canEnter = true
    public var permissions: Permissions?

    public init(id: UInt32, parentID: UInt32?, name: String) {
        self.id = id
        self.parentID = parentID
        self.name = name
    }

    /// Whether this is the channel that had `name` when someone chose it. The server gives the number of a
    /// removed channel to a new one, so the number alone does not tell.
    public func goes(by name: String?) -> Bool {
        name == self.name || name.map(formerNames.contains) == true
    }

    public static let rootID: UInt32 = 0

    public static func ancestry(of channelID: UInt32, in channels: [UInt32: Channel]) -> [Channel] {
        var lineage: [Channel] = []
        var visited: Set<UInt32> = []
        var current = channels[channelID]
        while let channel = current, visited.insert(channel.id).inserted {
            lineage.append(channel)
            guard let parentID = channel.parentID else { break }
            current = channels[parentID]
        }
        return lineage.reversed()
    }

    public static func wouldCreateCycle(movingChannel channelID: UInt32, under parentID: UInt32, in channels: [UInt32: Channel]) -> Bool {
        var visited: Set<UInt32> = []
        var current: UInt32? = parentID
        while let ancestorID = current, visited.insert(ancestorID).inserted {
            if ancestorID == channelID { return true }
            current = channels[ancestorID]?.parentID
        }
        return current != nil
    }
}

public struct User: Identifiable, Hashable, Sendable {
    public var id: UInt32 { session }
    public var session: UInt32
    public var name: String
    public var arrivalNumber = 0
    public var userID: UInt32?
    public var channelID: UInt32 = Channel.rootID
    public var isMuted = false
    public var isDeafened = false
    public var isSuppressed = false
    public var isSelfMuted = false
    public var isSelfDeafened = false
    public var isPrioritySpeaker = false
    public var isRecording = false
    public var comment: String?
    public var commentHash: Data?
    public var hash: String?
    public var texture: Data?
    public var textureHash: Data?
    public var listeningChannels: Set<UInt32> = []

    public var isTalking = false
    public var talkingContext: AudioContext = .normal
    public var isLocallyMuted = false
    public var localVolume: Float = 1.0
    public var stats: UserStatsMessage?

    public init(session: UInt32, name: String) {
        self.session = session
        self.name = name
    }

    public var isRegistered: Bool { userID != nil }

    public var isSilenced: Bool { isMuted || isSelfMuted || isSuppressed }
}

/// A server account or certificate can survive a reconnect. A guest without
/// either is addressable only during this particular visit.
public struct Recipient: Hashable, Sendable {
    public let name: String
    private let account: UInt32?
    private let hash: String?
    private let arrival: Int

    public init(_ user: User) {
        name = user.name
        account = user.userID
        hash = user.hash
        arrival = user.arrivalNumber
    }

    public func matches(_ user: User) -> Bool {
        guard user.name == name else { return false }
        if let account { return user.userID == account }
        if let hash, !hash.isEmpty { return user.hash == hash }
        return arrival != 0 && user.arrivalNumber == arrival
    }
}

public enum MessageScope: Hashable, Sendable {
    case channel(UInt32)
    case tree(UInt32)
    case user(UInt32)
    case system
}

/// How far one of your own messages has got. Mumble has no read receipts,
/// so the furthest it goes is the server accepting it.
public enum MessageDelivery: Hashable, Sendable {
    /// Queued on this device.
    case sending
    /// Written to the connection.
    case sent
    /// The server has handled it: a ping sent after it came back with no
    /// refusal first, and the server handles a connection's messages in order.
    case delivered
    /// Never confirmed. A message the connection lost can be sent again; one
    /// the server refused would only be refused again.
    case failed(reason: String, canRetry: Bool)

    public var canRetry: Bool {
        if case .failed(_, canRetry: true) = self { return true }
        return false
    }
}

public struct ChatMessage: Identifiable, Hashable, Sendable {
    public var id = UUID()
    public var date = Date()
    public var senderSession: UInt32?
    public var senderName: String
    public var html: String
    public var scope: MessageScope
    public var isOwn = false
    /// Set on your own messages only.
    public var delivery: MessageDelivery?
    public var recipientArrivalNumber: Int?
    public internal(set) var recipientName: String?
    /// The channel it was meant for. The server can give its number to another one.
    var channelName: String?
    public var senderArrivalNumber: Int?
    public var serverNumber: Int?

    public init(senderSession: UInt32?, senderName: String, html: String, scope: MessageScope, isOwn: Bool = false) {
        self.senderSession = senderSession
        self.senderName = senderName
        self.html = html
        self.scope = scope
        self.isOwn = isOwn
    }

    public var isSystem: Bool { scope == .system }
}

public struct ServerInfo: Hashable, Sendable {
    public var version: ProtocolVersion = .unknown
    public var release: String?
    public var os: String?
    public var osVersion: String?
    public var welcomeText: String?
    public var maxBandwidth: UInt32?
    public var maxUsers: UInt32?
    public var allowHTML = true
    public var messageLength: UInt32?
    public var imageMessageLength: UInt32?
    public var recordingAllowed = true
    public var suggestsPushToTalk: Bool?
    public var permissions: Permissions = .none

    public init() {}
}

public struct ConnectionStats: Hashable, Sendable {
    public var tcpPingAverageMs: Double = 0
    public var udpPingAverageMs: Double = 0
    public var udpGood: UInt32 = 0
    public var udpLate: UInt32 = 0
    public var udpLost: UInt32 = 0
    public var isUsingUDP = false
    public var bytesOut: UInt64 = 0
    public var bytesIn: UInt64 = 0

    public init() {}
}

public enum ConnectionState: Hashable, Sendable {
    case disconnected
    case connecting
    case authenticating
    case connected
    case reconnecting(attempt: Int)

    public var isActive: Bool {
        switch self {
        case .disconnected: return false
        default: return true
        }
    }
}

public struct ServerCertificateInfo: Hashable, Sendable {
    public var subjectSummary: String
    public var sha256Fingerprint: Data
    public var sha1Fingerprint: Data
    public var notValidAfter: Date?
    public var derChain: [Data]
}

public enum ConnectionError: Error, LocalizedError, Sendable {
    case rejected(RejectType, reason: String?)
    case certificateChanged(expected: Data, actual: ServerCertificateInfo)
    case certificateRejected
    case network(String)
    case closedByServer
    case timeout

    public var errorDescription: String? {
        switch self {
        case .rejected(let type, let reason):
            if let reason, !reason.isEmpty { return reason }
            return type.userMessage
        case .certificateChanged: return "The server's certificate has changed since you last connected."
        case .certificateRejected: return "You declined the server's certificate."
        case .network(let message): return message
        case .closedByServer: return "The server closed the connection."
        case .timeout: return "The server stopped responding."
        }
    }
}

public enum SessionNotice: Hashable, Sendable {
    case userJoined(name: String)
    case userLeft(name: String, reason: String?, wasKicked: Bool, wasBanned: Bool)
    case userMoved(name: String, toChannel: String, byActor: String?)
    case permissionDenied(String)
    case textMessage(id: UUID)
    case disconnected(reason: String?)
    case connected
    case info(String)

    public var text: String {
        switch self {
        case .userJoined(let name): return "\(name) connected"
        case .userLeft(let name, let reason, let kicked, let banned):
            var text = banned ? "\(name) was banned" : (kicked ? "\(name) was kicked" : "\(name) disconnected")
            if let reason, !reason.isEmpty { text += " (\(reason))" }
            return text
        case .userMoved(let name, let channel, let actor):
            if let actor { return "\(actor) moved \(name) to \(channel)" }
            return "\(name) moved to \(channel)"
        case .permissionDenied(let message): return message
        case .textMessage: return "New message"
        case .disconnected(let reason): return reason.map { "Disconnected: \($0)" } ?? "Disconnected"
        case .connected: return "Connected"
        case .info(let message): return message
        }
    }
}
