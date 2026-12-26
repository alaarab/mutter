#if canImport(Observation)
import Foundation
import Observation
import MumbleProtocol

public enum MediaState: Sendable { case ready, restoring, paused }

@MainActor
@Observable
public final class ServerSession {
    @ObservationIgnored public var onMediaChange: (@MainActor (Int?) -> Void)?
    public internal(set) var mediaState: MediaState = .ready {
        didSet { if isConnected && mediaState != oldValue { onMediaChange?(mediaConnection) } }
    }
    @ObservationIgnored public var onStateChange: (@MainActor (ConnectionState) -> Void)?
    public internal(set) var state: ConnectionState = .disconnected {
        didSet {
            if isConnected || oldValue == .connected { onMediaChange?(mediaConnection) }
            if state != oldValue { onStateChange?(state) }
        }
    }
    public internal(set) var lastError: ConnectionError?
    public internal(set) var endpoint: ServerEndpoint?
    public internal(set) var serverInfo = ServerInfo()
    public internal(set) var channels: [UInt32: Channel] = [:] {
        didSet { cachedRoster = nil }
    }
    @ObservationIgnored public var onMembershipChange: (@MainActor () -> Void)?
    public internal(set) var users: [UInt32: User] = [:] {
        didSet { cachedRoster = nil }
    }
    public internal(set) var mySession: UInt32?
    public internal(set) var messages: [ChatMessage] = []
    @ObservationIgnored private var historyBytes = 0
    public internal(set) var notices: [SessionNotice] = []
    public internal(set) var totalNoticesPosted = 0
    public internal(set) var totalMessagesPosted = 0
    public internal(set) var stats = ConnectionStats()
    public internal(set) var registeredUsers: [RegisteredUser] = []
    public internal(set) var isTransmitting = false
    public internal(set) var unreadCount = 0
    public internal(set) var connectionNumber = 0
    public internal(set) var serverCertificate: ServerCertificateInfo?
    public internal(set) var wasConnectedThisSession = false
    public var isChatVisible = false {
        didSet { if isChatVisible { unreadCount = 0 } }
    }

    public init() {}

    public var me: User? {
        guard let sessionID = mySession else { return nil }
        return users[sessionID]
    }

    public var myChannel: Channel? {
        guard let me else { return nil }
        return channels[me.channelID]
    }

    public func channel(of scope: MessageScope) -> Channel? {
        switch scope {
        case .channel(let id), .tree(let id): return channels[id]
        case .user, .system: return nil
        }
    }

    public var isConnected: Bool { state == .connected }
    public var mediaConnection: Int? { isConnected && mediaState == .ready ? connectionNumber : nil }

    public func voicePresence(gateOpen: Bool) -> (isTransmitting: Bool, isMediaPaused: Bool) {
        (gateOpen && mediaConnection != nil, isConnected && mediaState != .ready)
    }

    public var rootChannel: Channel? { channels[Channel.rootID] }

    @ObservationIgnored private var cachedRoster: RosterIndex?

    var roster: RosterIndex {
        // Read both observable properties even on a cache hit, so every row tracks changes.
        let (channels, users) = (self.channels, self.users)
        if let cachedRoster { return cachedRoster }
        let index = RosterIndex(channels: channels, users: users)
        cachedRoster = index
        return index
    }

    public func children(of channelID: UInt32) -> [Channel] {
        roster.children[channelID] ?? []
    }

    public func users(in channelID: UInt32) -> [User] {
        roster.members[channelID] ?? []
    }

    public func userCount(inTree channelID: UInt32) -> Int {
        roster.counts[channelID] ?? 0
    }

    public func occupancyLabel(for channel: Channel) -> String {
        let direct = users(in: channel.id).count
        let total = userCount(inTree: channel.id)
        let capacity = "\(direct)/\(channel.maxUsers)"
        if channel.maxUsers > 0 {
            return total > direct ? "\(capacity) · \(total) total" : capacity
        }
        return String(total)
    }

    public func path(to channelID: UInt32) -> [Channel] {
        Channel.ancestry(of: channelID, in: channels)
    }

    public var talkingUsers: [User] {
        users.values.filter { $0.isTalking }.sorted { $0.name < $1.name }
    }

    func reset() {
        channels = [:]
        users = [:]
        mySession = nil
        serverInfo = ServerInfo()
        stats = ConnectionStats()
        registeredUsers = []
        isTransmitting = false
    }

    func markEveryoneQuiet() {
        for sessionID in users.keys where users[sessionID]?.isTalking == true {
            users[sessionID]?.isTalking = false
        }
    }

    func replaceRoster(channels restoredChannels: [UInt32: Channel], users restoredUsers: [UInt32: User]) {
        channels = restoredChannels
        users = restoredUsers
    }

    func appendNotice(_ notice: SessionNotice) {
        notices.append(notice)
        totalNoticesPosted += 1
        if notices.count > 200 { notices.removeFirst(notices.count - 200) }
    }

    func updateDelivery(of id: UUID, to delivery: MessageDelivery) {
        guard let index = messages.lastIndex(where: { $0.id == id }) else { return }
        messages[index].delivery = delivery
    }

    func removeMessage(id: UUID) -> Int? {
        guard let index = messages.firstIndex(where: { $0.id == id }) else { return nil }
        historyBytes -= messages.remove(at: index).html.utf8.count
        return index
    }

    func clearMessages() {
        messages = []
        historyBytes = 0
    }

    func insertMessage(_ message: ChatMessage, at index: Int) {
        messages.insert(message, at: min(index, messages.count))
        historyBytes += message.html.utf8.count
        var trim = 0
        while messages.count - trim > 1 && (messages.count - trim > 2000 || historyBytes > 8_000_000) {
            historyBytes -= messages[trim].html.utf8.count
            trim += 1
        }
        if trim > 0 { messages.removeFirst(trim) }
    }

    func appendMessage(_ message: ChatMessage) {
        insertMessage(message, at: messages.count)
        totalMessagesPosted += 1
        if !message.isOwn && !message.isSystem && !isChatVisible { unreadCount += 1 }
    }
}

final class RosterIndex {
    let children: [UInt32: [Channel]]
    let members: [UInt32: [User]]
    let counts: [UInt32: Int]

    init(channels: [UInt32: Channel], users: [UInt32: User]) {
        var byParent: [UInt32: [Channel]] = [:]
        for channel in channels.values {
            guard let parent = channel.parentID, parent != channel.id else { continue }
            byParent[parent, default: []].append(channel)
        }
        children = byParent.mapValues { group in
            group.sorted { left, right in
                if left.position != right.position { return left.position < right.position }
                return left.name.localizedCaseInsensitiveCompare(right.name) == .orderedAscending
            }
        }
        members = Dictionary(grouping: users.values, by: \.channelID).mapValues { group in
            group.sorted { left, right in
                if left.isPrioritySpeaker != right.isPrioritySpeaker { return left.isPrioritySpeaker }
                return left.name.localizedCaseInsensitiveCompare(right.name) == .orderedAscending
            }
        }

        // Fold each branch upwards once, without recursion on deep servers.
        var totals = members.mapValues(\.count)
        var remaining = byParent.mapValues(\.count)
        var leaves = channels.keys.filter { remaining[$0] == nil }
        while let id = leaves.popLast() {
            guard let parent = channels[id]?.parentID, parent != id else { continue }
            totals[parent, default: 0] += totals[id] ?? 0
            remaining[parent, default: 0] -= 1
            if remaining[parent] == 0 {
                remaining[parent] = nil
                leaves.append(parent)
            }
        }

        // Only cycles remain. Every member sees all branches of its cycle exactly once.
        for start in byParent.keys where remaining[start] != nil {
            var cycle: [UInt32] = []
            var current = start
            repeat {
                cycle.append(current)
                remaining[current] = nil
                guard let parent = channels[current]?.parentID else { break }
                current = parent
            } while remaining[current] != nil
            let total = cycle.reduce(0) { $0 + (totals[$1] ?? 0) }
            for id in cycle { totals[id] = total }
        }
        counts = totals
    }
}
#endif
