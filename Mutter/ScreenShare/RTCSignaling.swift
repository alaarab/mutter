import Foundation
import Compression

enum RTCSignal {
    static let dataId = "mutter/rtc"
    static let version: UInt8 = 1
    static let headerSize = 5
    static let fragmentSize = 990
    static let compressFrom = 160
    static let maxFragments = 255
    static let maxPacket = 1000
    static let maxPending = 128
    static let maxPayload = 4 * 1024 * 1024
    static let reassemblyTimeout: TimeInterval = 10
    static let deflateFlag: UInt8 = 1
}

enum SignalKind: String, Codable {
    case announce, stop, watch, offer, answer, ice, leave
}

struct SignalMessage: Codable {
    var kind: SignalKind
    var id: String
    var shareKind: String?
    var title: String?
    var width: Int?
    var height: Int?
    var audio: Bool?
    var sdp: String?
    var candidates: [ICECandidateInit]?
    /// Numbers one watch of a share. Its offer and answer carry it too, so that one still on its
    /// way for an earlier watch is not mistaken for it. Older apps send none.
    var watchTag: Int64?

    enum CodingKeys: String, CodingKey {
        case kind = "t"
        case id
        case shareKind = "kind"
        case title
        case width = "w"
        case height = "h"
        case audio
        case sdp
        case candidates = "c"
        case watchTag = "n"
    }

    func isForAnotherWatch(than tag: Int64?) -> Bool {
        guard let watchTag, let tag else { return false }
        return watchTag != tag
    }

    static func watch(_ id: String, tag: Int64) -> SignalMessage { SignalMessage(kind: .watch, id: id, watchTag: tag) }
    static func leave(_ id: String) -> SignalMessage { SignalMessage(kind: .leave, id: id) }
    static func answer(_ id: String, sdp: String, tag: Int64?) -> SignalMessage {
        SignalMessage(kind: .answer, id: id, sdp: sdp, watchTag: tag)
    }
}

enum SignalError: Error {
    case tooLarge
}

struct SignalFragmenter {
    private var nextMessageId: UInt8 = 0

    mutating func fragments(for message: SignalMessage) throws -> [Data] {
        var payload = try JSONEncoder().encode(message)
        guard payload.count <= RTCSignal.maxPayload else { throw SignalError.tooLarge }
        var flags: UInt8 = 0
        if payload.count >= RTCSignal.compressFrom,
           let compressed = Deflate.compress(payload),
           compressed.count < payload.count {
            payload = compressed
            flags |= RTCSignal.deflateFlag
        }
        let count = max(1, (payload.count + RTCSignal.fragmentSize - 1) / RTCSignal.fragmentSize)
        guard count <= RTCSignal.maxFragments else { throw SignalError.tooLarge }
        let messageId = nextMessageId
        nextMessageId &+= 1
        return (0..<count).map { index in
            var fragment = Data([RTCSignal.version, messageId, UInt8(index), UInt8(count), flags])
            let start = index * RTCSignal.fragmentSize
            let end = min(payload.count, start + RTCSignal.fragmentSize)
            fragment.append(payload.subdata(in: start..<end))
            return fragment
        }
    }
}

final class SignalReassembler {
    private struct Key: Hashable {
        let sender: UInt32
        let messageId: UInt8
    }

    private struct Partial {
        var parts: [Int: Data]
        let count: Int
        let flags: UInt8
        let startedAt: Date
    }

    private var pending: [Key: Partial] = [:]

    func receive(from sender: UInt32, data: Data) -> SignalMessage? {
        guard (RTCSignal.headerSize...RTCSignal.maxPacket).contains(data.count),
              data[data.startIndex] == RTCSignal.version else { return nil }
        let now = Date()
        pending = pending.filter { now.timeIntervalSince($0.value.startedAt) < RTCSignal.reassemblyTimeout }
        let base = data.startIndex
        let key = Key(sender: sender, messageId: data[base + 1])
        let index = Int(data[base + 2])
        let count = Int(data[base + 3])
        let flags = data[base + 4]
        guard count >= 1, index < count, flags <= RTCSignal.deflateFlag else { return nil }
        if let partial = pending[key], partial.count != count || partial.flags != flags {
            pending[key] = nil
            return nil
        }
        guard pending[key] != nil || pending.count < RTCSignal.maxPending else { return nil }
        var partial = pending[key] ?? Partial(parts: [:], count: count, flags: flags, startedAt: now)
        if partial.parts[index] == nil {
            partial.parts[index] = data.subdata(in: (base + RTCSignal.headerSize)..<data.endIndex)
        }
        if partial.parts.count < count {
            pending[key] = partial
            return nil
        }
        pending[key] = nil
        var payload = Data()
        for position in 0..<count {
            guard let part = partial.parts[position] else { return nil }
            payload.append(part)
        }
        if flags & RTCSignal.deflateFlag != 0 {
            guard let inflated = Deflate.decompress(payload) else { return nil }
            payload = inflated
        }
        return try? JSONDecoder().decode(SignalMessage.self, from: payload)
    }
}

enum Deflate {
    static func compress(_ data: Data) -> Data? {
        data.withUnsafeBytes { source -> Data? in
            guard let base = source.bindMemory(to: UInt8.self).baseAddress else { return nil }
            let capacity = data.count + 64
            let destination = UnsafeMutablePointer<UInt8>.allocate(capacity: capacity)
            defer { destination.deallocate() }
            let written = compression_encode_buffer(destination, capacity, base, data.count, nil, COMPRESSION_ZLIB)
            return written > 0 ? Data(bytes: destination, count: written) : nil
        }
    }

    static func decompress(_ data: Data) -> Data? {
        var capacity = max(4096, data.count * 8)
        while capacity <= RTCSignal.maxPayload {
            let output: Data? = data.withUnsafeBytes { source in
                guard let base = source.bindMemory(to: UInt8.self).baseAddress else { return nil }
                let destination = UnsafeMutablePointer<UInt8>.allocate(capacity: capacity)
                defer { destination.deallocate() }
                let written = compression_decode_buffer(destination, capacity, base, data.count, nil, COMPRESSION_ZLIB)
                let fitted = written > 0 && written < capacity
                return fitted ? Data(bytes: destination, count: written) : nil
            }
            if let output { return output }
            capacity *= 4
        }
        return nil
    }
}

@MainActor
final class SignalSender {
    private static let burst = 12.0
    private static let ratePerSecond = 3.0
    private static let retryDelayNanoseconds: UInt64 = 350_000_000
    private static let maximumQueuedFragments = 60

    private struct QueuedFragment {
        var receivers: [UInt32]
        let data: Data
        let messageNumber: Int
        /// An announce or a stop is sent only once, so it never makes room for the rest.
        let isEssential: Bool
        let replaces: String?
        let scope: String?
        let canSend: ((Date) -> Bool)?
    }

    private let transmit: @MainActor ([UInt32], Data) -> Void
    private let currentTime: () -> Date
    private var fragmenter = SignalFragmenter()
    private var tokens = SignalSender.burst
    private var lastRefill: Date
    private var queue: [QueuedFragment] = []
    private var nextMessageNumber = 0
    private var drainTask: Task<Void, Never>?

    init(now: @escaping () -> Date = Date.init, transmit: @escaping @MainActor ([UInt32], Data) -> Void) {
        currentTime = now
        lastRefill = now()
        self.transmit = transmit
    }

    func send(_ message: SignalMessage, to receivers: [UInt32], replacing replaces: String? = nil, scope: String? = nil,
              canSend: ((Date) -> Bool)? = nil) {
        guard !receivers.isEmpty, let fragments = try? fragmenter.fragments(for: message) else { return }
        let messageNumber = nextMessageNumber
        nextMessageNumber += 1
        if let replaces {
            queue.removeAll { $0.replaces == replaces }
        }
        let isEssential = message.kind == .announce || message.kind == .stop
        for fragment in fragments {
            queue.append(QueuedFragment(receivers: receivers, data: fragment, messageNumber: messageNumber,
                                        isEssential: isEssential, replaces: replaces, scope: scope, canSend: canSend))
        }
        while queue.count > Self.maximumQueuedFragments, let oldest = queue.first(where: { !$0.isEssential })?.messageNumber {
            queue.removeAll { $0.messageNumber == oldest }
        }
        drain()
    }

    func cancel(scope: String) {
        queue.removeAll { $0.scope == scope }
    }

    func cancel(scope: String, to departed: Set<UInt32>) {
        for index in queue.indices where queue[index].scope == scope {
            queue[index].receivers.removeAll(where: departed.contains)
        }
        queue.removeAll { $0.receivers.isEmpty }
    }

    func reset() {
        queue.removeAll()
        drainTask?.cancel()
        drainTask = nil
        tokens = Self.burst
    }

    func drain() {
        let now = currentTime()
        tokens = min(Self.burst, tokens + now.timeIntervalSince(lastRefill) * Self.ratePerSecond)
        lastRefill = now
        while tokens >= 1, let index = queue.firstIndex(where: { $0.canSend?(now) ?? true }) {
            let item = queue.remove(at: index)
            transmit(item.receivers, item.data)
            tokens -= 1
        }
        guard !queue.isEmpty, drainTask == nil else { return }
        drainTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.retryDelayNanoseconds)
            guard let self, !Task.isCancelled else { return }
            self.drainTask = nil
            self.drain()
        }
    }
}
