#if canImport(Network)
import Foundation
import Network

protocol VoiceTransport: AnyObject {
    var packetsSent: UInt32 { get }
    var bytesIn: UInt64 { get }
    var bytesOut: UInt64 { get }
    var onReady: (() -> Void)? { get set }
    var onDatagram: ((Data) -> Void)? { get set }
    var onFailure: ((Error) -> Void)? { get set }
    func start()
    func send(_ data: Data)
    func cancel()
}

final class VoiceConnection: VoiceTransport {
    private let connection: NWConnection
    private let queue: DispatchQueue
    private var isCancelled = false
    private(set) var isReady = false
    private(set) var packetsSent: UInt32 = 0
    private(set) var bytesIn: UInt64 = 0
    private(set) var bytesOut: UInt64 = 0

    var onReady: (() -> Void)?
    var onDatagram: ((Data) -> Void)?
    var onFailure: ((Error) -> Void)?

    init(endpoint: ServerEndpoint, queue: DispatchQueue) {
        self.queue = queue
        let params = NWParameters.udp
        params.serviceClass = .interactiveVoice
        let port = NWEndpoint.Port(rawValue: endpoint.port) ?? 64738
        connection = NWConnection(host: NWEndpoint.Host(endpoint.host), port: port, using: params)
    }

    func start() {
        connection.stateUpdateHandler = { [weak self] state in
            guard let self, !self.isCancelled else { return }
            switch state {
            case .ready:
                self.isReady = true
                self.receiveLoop()
                self.onReady?()
            case .failed(let error), .waiting(let error):
                self.isReady = false
                self.onFailure?(error)
            case .cancelled:
                self.isReady = false
            default:
                break
            }
        }
        connection.start(queue: queue)
    }

    func send(_ data: Data) {
        guard isReady, !isCancelled else { return }
        packetsSent &+= 1
        bytesOut &+= UInt64(data.count)
        connection.send(content: data, completion: .contentProcessed { [weak self] error in
            guard let self, !self.isCancelled, let error else { return }
            self.onFailure?(error)
        })
    }

    func cancel() {
        guard !isCancelled else { return }
        isCancelled = true
        isReady = false
        connection.stateUpdateHandler = nil
        connection.cancel()
    }

    private func receiveLoop() {
        connection.receiveMessage { [weak self] data, _, _, error in
            guard let self, !self.isCancelled else { return }
            if let data, !data.isEmpty {
                self.bytesIn &+= UInt64(data.count)
                self.onDatagram?(data)
            }
            if let error {
                self.onFailure?(error)
                return
            }
            self.receiveLoop()
        }
    }
}
#endif
