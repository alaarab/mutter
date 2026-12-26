import Foundation
import MumbleProtocol

// Stands in for Opus: the first payload byte is the packet length in 10 ms units, the second identifies the
// packet, and every decoded sample is a constant so any gain step shows up as a jump between samples.
final class OpusDecoderWrapper {
    static let maximumFrameSamples = 5760
    static let level: Float = 0.1
    static var calls: [String] = []
    init() throws {}
    static func samples(in packet: Data) -> Int? { packet.first.map { Int($0) * 480 } }
    func reset() { Self.calls.append("reset") }
    func decode(_ packet: UnsafeRawBufferPointer?, fec: Bool = false, samples: Int,
                into output: UnsafeMutablePointer<Float>, capacity: Int) -> Int {
        let count: Int
        if let packet {
            count = fec ? samples : Int(packet[0]) * 480
            Self.calls.append(fec ? "fec \(packet[1])" : "play \(packet[1])")
        } else {
            count = samples
            Self.calls.append("plc \(samples)")
        }
        for index in 0..<count { output[index] = Self.level }
        return count
    }
}

struct Arrival {
    var at: Int
    var frame: UInt64
    var units: Int
    var terminator = false
}

struct Run {
    var steps: [JitterBuffer.Step] = []
    var statistics = JitterBuffer.Statistics()
    var playedAt: [UInt64: Int] = [:]
    var firstPlayAt: Int?

    var plays: [JitterBuffer.Step] { steps.filter { if case .play = $0.action { return true } else { return false } } }
    var recoveries: [JitterBuffer.Step] { steps.filter { if case .recover = $0.action { return true } else { return false } } }
    var conceals: [JitterBuffer.Step] { steps.filter { $0.action == .conceal } }
}

func check(_ condition: Bool, _ message: @autoclosure () -> String) {
    if !condition {
        print("FAIL: \(message())")
        exit(1)
    }
}

/// Plays arrivals through a jitter buffer in 10 ms render ticks, checking on every step that the gain never jumps
/// and only changes over a full ramp. Successive runs continue where the last one stopped.
struct Player {
    var buffer = JitterBuffer()
    var time = 0
    var buffered = 0
    var gain: Float = 0

    mutating func run(_ arrivals: [Arrival], until end: Int, quiet: Bool = false, stalled: Range<Int> = 0..<0,
                      label: String) -> Run {
        var run = Run()
        var pending = arrivals.filter { $0.at >= time && $0.at < end }.sorted { $0.at < $1.at }[...]
        while time < end {
            while let arrival = pending.first, arrival.at <= time {
                pending.removeFirst()
                buffer.insert(frame: arrival.frame, samples: arrival.units * 480,
                              payload: arrival.units == 0 ? [] : [UInt8(arrival.units), UInt8(truncatingIfNeeded: arrival.frame)],
                              isTerminator: arrival.terminator)
            }
            if !stalled.contains(time) {
                while buffered < 480 {
                    guard let step = buffer.next(quiet: quiet) else {
                        check(gain == 0, "\(label): went silent at gain \(gain) at \(time)")
                        buffer.idle(samples: 480 - buffered)
                        buffered = 480
                        break
                    }
                    check(step.gainFrom == gain, "\(label): gain jumped from \(gain) to \(step.gainFrom) at \(time)")
                    if step.gainFrom != step.gainTo {
                        check(step.samples >= JitterBuffer.rampSamples, "\(label): \(step.samples)-sample ramp at \(time)")
                    }
                    gain = step.gainTo
                    run.steps.append(step)
                    if case .play = step.action {
                        run.playedAt[step.frame] = time + buffered
                        run.firstPlayAt = run.firstPlayAt ?? time + buffered
                    }
                    buffered += step.samples
                }
                buffered -= 480
            }
            time += 480
        }
        run.statistics = buffer.takeStatistics()
        return run
    }
}

func stream(frames: StrideTo<Int>, units: Int, delay: (Int) -> Int = { _ in 240 }, terminateLast: Bool = true) -> [Arrival] {
    let all = Array(frames)
    return all.map { frame in
        Arrival(at: frame * 480 + delay(frame), frame: UInt64(frame), units: units, terminator: terminateLast && frame == all.last)
    }
}

// After a steady second, packets are held back and released together every 100 ms, the way Wi-Fi power saving
// delivers them.
func bursts(_ frame: Int) -> Int { frame < 100 ? 240 : (frame * 480 / 4800 + 1) * 4800 - frame * 480 + 240 }

func jitterBufferChecks() {
    // Steady 20 ms packets: nothing concealed, 60 ms of delay, one fade-out after the terminator.
    var player = Player()
    var run = player.run(stream(frames: stride(from: 0, to: 600, by: 2), units: 2), until: 48 * 7000, label: "steady 20 ms")
    check(run.plays.count == 300 && run.conceals.count == 1 && run.recoveries.isEmpty, "steady 20 ms: \(run.plays.count) plays")
    check(run.conceals[0].gainTo == 0 && run.steps.last == run.conceals[0], "steady 20 ms: does not end with one fade-out")
    check(run.statistics.underruns == 0 && run.statistics.targetSamples == 48 * 60, "steady 20 ms: \(run.statistics)")
    check(run.firstPlayAt! - 240 <= 48 * 60, "steady 20 ms: started \(run.firstPlayAt!) samples in")
    check(run.steps.first!.resetsDecoder && run.steps.first!.gainFrom == 0, "steady 20 ms: does not start fresh with a fade-in")

    // 60 ms packets: the floor becomes two packets.
    player = Player()
    run = player.run(stream(frames: stride(from: 0, to: 600, by: 6), units: 6), until: 48 * 7000, label: "60 ms")
    check(run.plays.count == 100 && run.conceals.count == 1 && run.statistics.underruns == 0, "60 ms: \(run.statistics)")
    check(run.statistics.targetSamples == 48 * 120, "60 ms: target \(run.statistics.targetSamples)")

    // Bursty delivery: the delay grows until playback stops running dry, and stays under the ceiling.
    player = Player()
    let bursty = stream(frames: stride(from: 0, to: 3000, by: 2), units: 2, delay: bursts)
    run = player.run(bursty, until: 48 * 10_000, label: "bursts")
    check(run.statistics.underruns > 0 && run.statistics.targetSamples > 48 * 60, "bursts: did not adapt \(run.statistics)")
    check(run.statistics.targetSamples <= JitterBuffer.ceilingSamples, "bursts: target over ceiling")
    run = player.run(bursty, until: 48 * 31_000, label: "bursts settled")
    check(run.statistics.underruns == 0 && run.statistics.concealedFrames == 0 && run.plays.last?.frame == 2998,
          "bursts: still running dry \(run.statistics)")

    // While the speaker is quiet, a delay that grows before running dry is realised by stretching quiet audio.
    player = Player()
    run = player.run(bursty, until: 48 * 31_000, quiet: true, label: "stretch")
    check(run.statistics.stretches > 0 && run.plays.last?.frame == 2998, "stretch: \(run.statistics)")

    // A lost packet with the next one already here is rebuilt from that packet's FEC.
    player = Player()
    run = player.run(stream(frames: stride(from: 0, to: 200, by: 2), units: 2).filter { $0.frame != 40 },
                   until: 48 * 3000, label: "one lost")
    check(run.recoveries.count == 1 && run.recoveries[0].frame == 40 && run.recoveries[0].samples == 960,
          "one lost: \(run.recoveries)")
    check(run.statistics.concealedFrames == 0 && run.plays.count == 99, "one lost: \(run.statistics)")

    // Two lost in a row: the first is concealed, the second rebuilt from the FEC in the packet after.
    player = Player()
    run = player.run(stream(frames: stride(from: 0, to: 200, by: 2), units: 2).filter { $0.frame != 40 && $0.frame != 42 },
                   until: 48 * 3000, label: "two lost")
    check(run.statistics.concealedFrames == 2 && run.statistics.recovered == 1 && run.recoveries[0].frame == 42,
          "two lost: \(run.statistics)")
    check(run.conceals.first!.frame == 40 && run.conceals.first!.gainTo == 1, "two lost: concealment did not keep full gain")

    // A lost packet just before the network stalls: conceal while waiting, then rebuild it from the next packet.
    player = Player()
    run = player.run(stream(frames: stride(from: 0, to: 200, by: 2), units: 2) { $0 >= 42 ? 240 + 48 * 70 : 240 }
                    .filter { $0.frame != 40 }, until: 48 * 3000, label: "lost then late")
    check(run.statistics.underruns == 1 && run.statistics.recovered == 1 && run.statistics.late == 0,
          "lost then late: \(run.statistics)")

    // A reordered pair inside the buffer plays in order with nothing concealed.
    player = Player()
    var swapped = stream(frames: stride(from: 0, to: 200, by: 2), units: 2)
    swapped[20].at = swapped[21].at + 10
    run = player.run(swapped, until: 48 * 3000, label: "reordered")
    let order = run.plays.map(\.frame)
    check(run.statistics.reordered == 1 && order == order.sorted() && order.count == 100 && run.statistics.concealedFrames == 0,
          "reordered: \(run.statistics)")

    // Duplicates are played once; a copy that turns up after its turn is late.
    player = Player()
    var duplicated = stream(frames: stride(from: 0, to: 200, by: 2), units: 2)
    duplicated.append(Arrival(at: duplicated[20].at + 5, frame: 40, units: 2))
    duplicated.append(Arrival(at: duplicated[40].at, frame: 30, units: 2))
    run = player.run(duplicated, until: 48 * 3000, label: "duplicates")
    check(run.plays.count == 100 && run.statistics.duplicates == 1 && run.statistics.late == 1, "duplicates: \(run.statistics)")

    // A 500 ms network stall then everything at once: fade out, wait, skip the backlog in silence, fade back in.
    player = Player()
    let stalled = stream(frames: stride(from: 0, to: 600, by: 2), units: 2) { frame in
        (100..<150).contains(frame) ? (150 - frame) * 480 + 240 : 240
    }
    run = player.run(stalled, until: 48 * 7000, label: "stall")
    check(run.statistics.underruns == 1 && run.statistics.trims == 1, "stall: \(run.statistics)")
    check(run.statistics.concealedFrames <= 5, "stall: concealed \(run.statistics.concealedFrames) frames")
    let behind = run.playedAt[598]! - (598 * 480 + 240)
    check(behind <= run.statistics.targetSamples + 960, "stall: still \(behind) samples behind")

    // The render thread stops for 600 ms while packets keep coming: fade out, skip, fade in.
    player = Player()
    run = player.run(stream(frames: stride(from: 0, to: 600, by: 2), units: 2), until: 48 * 7000,
                   stalled: 48 * 1000..<48 * 1600, label: "render stall")
    check(run.statistics.trims == 1 && run.statistics.underruns == 0, "render stall: \(run.statistics)")

    // A terminator ends with a fade; the next utterance starts afresh even though its frame numbers start over.
    player = Player()
    var talk = stream(frames: stride(from: 0, to: 40, by: 2), units: 2)
    talk += stream(frames: stride(from: 0, to: 40, by: 2), units: 2).map { var a = $0; a.at += 48 * 1500; return a }
    run = player.run(talk, until: 48 * 3000, label: "terminator")
    let fresh = run.steps.filter(\.resetsDecoder)
    check(run.plays.count == 40 && fresh.count == 2 && run.statistics.underruns == 0 && run.statistics.late == 0,
          "terminator: \(run.statistics), \(fresh.count) fresh starts")
    check(run.conceals.count == 2 && run.conceals.allSatisfy { $0.gainTo == 0 && $0.samples == 480 }, "terminator: fade-outs")
    check(player.buffer.isIdle, "terminator: not idle")

    // A calm network while the speaker is quiet: the grown delay comes back down by dropping quiet packets.
    player = Player()
    _ = player.run(bursty, until: 48 * 10_000, label: "grow")
    let grown = player.buffer.targetSamples
    run = player.run(stream(frames: stride(from: 1000, to: 26_000, by: 2), units: 2), until: 48 * 260_000,
                   quiet: true, label: "shrink")
    check(player.buffer.targetSamples < grown && run.statistics.drops > 0 && run.statistics.underruns == 0,
          "shrink: \(grown) -> \(player.buffer.targetSamples), \(run.statistics)")
    let last = run.plays.last!.frame
    let lag = run.playedAt[last]! - (Int(last) * 480 + 240)
    check(lag <= player.buffer.targetSamples + 960, "shrink: still \(lag) samples behind at target \(player.buffer.targetSamples)")

    // A packet inside the one before it is dropped, and an end marker on the frame just sent still ends the sentence.
    player = Player()
    run = player.run([Arrival(at: 0, frame: 10, units: 6), Arrival(at: 0, frame: 12, units: 2), Arrival(at: 0, frame: 16, units: 6),
                      Arrival(at: 0, frame: 22, units: 6), Arrival(at: 0, frame: 27, units: 0, terminator: true)],
                     until: 48 * 1000, label: "overlap")
    check(run.plays.map(\.frame) == [10, 16, 22] && run.statistics.late == 2 && run.statistics.underruns == 0 && player.buffer.isIdle,
          "overlap: \(run.plays.map(\.frame)), \(run.statistics)")

    // Frame numbers near the largest there is are ignored, and the speaker is still heard after them.
    player = Player()
    run = player.run([Arrival(at: 0, frame: .max, units: 6), Arrival(at: 0, frame: .max - 1, units: 6)]
                     + stream(frames: stride(from: 0, to: 40, by: 2), units: 2), until: 48 * 1000, label: "huge frame numbers")
    check(run.plays.count == 20, "huge frame numbers: \(run.plays.count) plays")

    // A sentence that follows at once is heard from its start, with the delay grown past the pause between them.
    player = Player()
    _ = player.run(bursty, until: 48 * 10_000, label: "grow")
    _ = player.run([], until: 48 * 12_000, label: "quiet")
    talk = stream(frames: stride(from: 1200, to: 1242, by: 2), units: 2) + stream(frames: stride(from: 1246, to: 1302, by: 2), units: 2)
    run = player.run(talk, until: 48 * 15_000, label: "quick restart")
    check(run.plays.map(\.frame) == talk.map(\.frame) && run.steps.filter(\.resetsDecoder).count == 2 && run.statistics.underruns == 0,
          "quick restart: \(run.plays.count) of \(talk.count) plays, \(run.statistics)")

    print("PASS: jitter buffer handles steady, 60 ms, bursty, lost, reordered, duplicate, stalled and terminated streams")
}

func render(_ stream: UserStream, _ arrivals: [Arrival], until end: Int) -> [Float] {
    var pending = arrivals.sorted { $0.at < $1.at }[...]
    var output: [Float] = []
    var time = 0
    var block = [Float](repeating: 0, count: 480)
    while time < end {
        while let arrival = pending.first, arrival.at <= time {
            pending.removeFirst()
            var packet = AudioPacket()
            packet.frameNumber = arrival.frame
            packet.opusData = Data([UInt8(arrival.units), UInt8(truncatingIfNeeded: arrival.frame)])
            packet.isTerminator = arrival.terminator
            stream.push(packet)
        }
        for index in block.indices { block[index] = 0 }
        block.withUnsafeMutableBufferPointer { _ = stream.mix(into: $0.baseAddress!, frames: $0.count, masterGain: 1) }
        output += block
        time += 480
    }
    return output
}

func userStreamChecks() throws {
    // Concealment keeps time: a gap of 1 to 3 packets is filled exactly, for every Mumble packet length.
    for milliseconds in [10, 20, 40, 60] {
        for lost in 1...3 {
            let units = milliseconds / 10
            let last = (lost + 1) * units
            let output = render(try UserStream(session: 1), [Arrival(at: 0, frame: 0, units: units),
                                                             Arrival(at: 0, frame: UInt64(last), units: units, terminator: true)],
                                until: 48_000)
            let played = output.lastIndex { $0 != 0 }! + 1
            // Then the fade-out, whose last sample reaches zero.
            check(played == (lost + 2) * milliseconds * 48 + JitterBuffer.rampSamples - 1, "\(milliseconds) ms, \(lost) lost: played \(played)")
        }
    }

    // End to end, the output never jumps: bursts, a stall, losses and two utterances, all at a constant level.
    let speaker = try UserStream(session: 1)
    var arrivals = stream(frames: stride(from: 0, to: 1000, by: 2), units: 2) { frame in
        (100..<150).contains(frame) ? (150 - frame) * 480 + 240 : bursts(frame)
    }.filter { $0.frame % 34 != 0 || $0.frame == 0 }
    arrivals += stream(frames: stride(from: 0, to: 200, by: 6), units: 6).map { var a = $0; a.at += 48 * 12_000; return a }
    OpusDecoderWrapper.calls = []
    let output = render(speaker, arrivals, until: 48 * 16_000)
    var largest: Float = 0
    for index in 1..<output.count { largest = max(largest, abs(output[index] - output[index - 1])) }
    let allowed = OpusDecoderWrapper.level * Float.pi / 2 / Float(JitterBuffer.rampSamples) * 1.01
    check(largest <= allowed, "output jumped by \(largest), allowed \(allowed)")
    check(output.first == 0 && output.last == 0, "output does not start and end silent")
    check(OpusDecoderWrapper.calls.contains { $0.hasPrefix("fec") } && OpusDecoderWrapper.calls.contains { $0.hasPrefix("plc") },
          "losses were not concealed and recovered")
    check(OpusDecoderWrapper.calls.filter { $0 == "reset" }.count == 2, "decoder not reset once per utterance")
    let summary = speaker.diagnosticsSummary(now: 100)
    check(summary?.contains("fec") == true && summary?.contains("underruns") == true, "diagnostics: \(summary ?? "nil")")
    check(speaker.diagnosticsSummary(now: 101) == nil, "diagnostics not quiet once reported")
    print("PASS: playout keeps time across losses and never steps the output gain")
}

private func consecutivePressChecks() {
    var capture = CaptureFrame()
    var releases = CaptureReleases()
    var packets: [CaptureFrame.Packet] = []
    func emit(_ packet: CaptureFrame.Packet) { packets.append(packet) }
    func encode(pad: Bool) {
        if let frame = capture.nextFrame(size: 2880, padLast: pad) {
            capture.encode(frame, aboveThreshold: false, now: 1, emit: emit)
        }
    }
    func deliver(_ samples: [Float], start: UInt64, arrival: UInt64) {
        releases.split(count: samples.count, rate: 48_000, hostTime: start, arrival: arrival,
                       opened: capture.generation, seconds: { Double($0) / 1000 }, consume: { range in
            capture.append(Array(samples[range]), generation: capture.generation) { $0 }
            encode(pad: false)
        }, finish: {
            encode(pad: true)
            let next = releases.advance()
            _ = capture.select(.normal, generation: next.time, mode: next.mode, endTalk: emit)
        })
    }
    func sound(_ value: Float, _ ms: Int) -> [Float] { Array(repeating: value, count: ms * 48) }
    _ = capture.select(.normal, generation: 1100, mode: .open)
    deliver(sound(9, 100), start: 499, arrival: 1500)
    check(packets.isEmpty && capture.samples.isEmpty, "encoded speech recorded at 499–599 ms")

    _ = capture.select(.normal, generation: 1600, mode: .open)
    deliver(sound(1, 40), start: 1600, arrival: 1640)
    check(releases.deferChange(to: .closed, at: 1650, current: capture), "release cut off the first press")
    check(releases.deferChange(to: .open, at: 1670, current: capture), "second press replaced a pending close")
    deliver(sound(1, 10) + sound(9, 20) + sound(2, 60), start: 1640, arrival: 1730)
    check(packets.count == 3 && packets[0].samples == sound(1, 50) + sound(0, 10)
          && packets[1].terminator && packets[1].samples == sound(0, 10)
          && packets[2].samples == sound(2, 60), "lost a press or sent audio between presses")
}

private func captureChecks() {
    consecutivePressChecks()
    func tap(_ start: UInt64?, arrival: UInt64 = 150, opened: UInt64 = 100, closed: UInt64? = nil)
        -> (range: Range<Int>, reachedClose: Bool) {
        CaptureFrame.sampleRange(count: 4800, rate: 48_000, hostTime: start, arrival: arrival,
                                 opened: opened, closed: closed) { Double($0) / 1000 }
    }
    check(tap(0).range.isEmpty, "sent sound recorded before pressing Talk")
    check(tap(50).range == 2400..<4800, "lost the first half syllable")
    check(tap(100).range == 0..<4800 && tap(101).range == 0..<4800, "cut into a new talk")
    check(tap(50, arrival: 1050).range == 2400..<4800, "discarded a valid one-second-old timestamp")
    let unusable: [UInt64?] = [nil, 1501, 499]
    for start in unusable {
        check(tap(start, arrival: 1500, opened: 1501).range.isEmpty, "accepted a tap delivered before opening")
        check(tap(start, arrival: 1500, opened: 1101).range.isEmpty, "delivery delay could expose earlier samples")
        let delayed = tap(start, arrival: 1500, opened: 1100)
        let dated = start.map { $0 <= 1500 } ?? false
        check((dated ? delayed.range.isEmpty : delayed.range == 0..<4800) && !delayed.reachedClose,
              "sent audio from before the press, or missing host time left the microphone dead")
        let late = tap(start, arrival: 1500, opened: 1100, closed: 1499)
        check(late.range.isEmpty && !late.reachedClose, "unknown timing crossed or prematurely finished a release")
    }
    let earlier = tap(50, arrival: 200, closed: 175)
    let last = tap(150, arrival: 250, closed: 175)
    check(earlier.range == 2400..<4800 && !earlier.reachedClose, "a delayed earlier tap ended the talk")
    check(last.range == 0..<1200 && last.reachedClose, "lost the end of the talk or kept sound after release")
    check(tap(50, closed: 150).reachedClose, "release exactly at the end waited for another tap")
    let afterRelease = tap(150, arrival: 250, closed: 125)
    check(afterRelease.range.isEmpty && afterRelease.reachedClose, "tap after release did not finish silently")
    let short = tap(50, closed: 125)
    check(short.range == 2400..<3600 && short.reachedClose, "lost a short press inside a tap")
    let fractional = CaptureFrame.sampleRange(count: 4410, rate: 44_100, hostTime: 99, arrival: 199,
                                               opened: 100, closed: 101) { Double($0) / 1000 }
    check(fractional.range == 45..<88 && fractional.reachedClose, "fractional frames crossed a microphone boundary")

    let before = [Float](repeating: 1, count: 2880)
    let after = [Float](repeating: 2, count: 2880)
    var vad = CaptureFrame()
    var speech: [[Float]] = []
    func feed(_ frame: [Float], loud: Bool = true) {
        vad.encode(frame, aboveThreshold: loud, now: 10) { speech.append($0.samples) }
    }
    _ = vad.select(.normal, generation: 1, mode: .voiceActivity)
    feed(before)
    feed(after, loud: false)
    feed(after)
    check(speech.isEmpty, "voice activity admitted a transient")
    _ = vad.select(.normal, generation: 2, mode: .closed)
    _ = vad.select(.normal, generation: 3, mode: .voiceActivity)
    feed(before)
    check(speech.isEmpty, "a voice candidate survived mute")
    feed(after)
    check(speech == [before, after], "voice confirmation lost or reordered the first 60 ms")

    let whisper = VoiceTargetID(1)
    for mode in [CaptureFrame.Mode.open, .voiceActivity] {
        var capture = CaptureFrame()
        var encoded: [CaptureFrame.Packet] = []
        _ = capture.select(whisper, generation: 1, mode: mode)
        if let first = capture.packet(before, voiceActive: true) { encoded.append(first) }
        capture.samples += before.prefix(960)
        _ = capture.select(whisper, generation: 2, mode: .closed) { encoded.append($0) }
        check(capture.samples.isEmpty && !capture.gateOpen, "release retained part of the old talk")
        if let next = capture.packet(after, voiceActive: true) { encoded.append(next) }
        check(encoded.count == 2 && encoded[0].samples == before && !encoded[0].terminator,
              "explicit close cut off speech or sent another packet")
        check(encoded[1].terminator && encoded[1].target == whisper && encoded[1].samples.allSatisfy { $0 == 0 },
              "release or mute sent microphone samples in the terminator")
        _ = capture.select(whisper, generation: 3, mode: mode)
        capture.append(after, generation: 2) { _ in fatalError("closed microphone reached the suppressor after reopening") }
        check(capture.samples.isEmpty, "closed microphone samples carried into the next talk")
    }

    var capture = CaptureFrame()
    _ = capture.select(whisper, generation: 1, mode: .open)
    capture.samples += before.prefix(1920)
    check(capture.select(whisper, generation: 2, mode: .open), "Bob reused Alice's capture state")
    capture.append(before, generation: 1) { _ in fatalError("late Alice buffer reached Bob's suppressor") }
    capture.append(after, generation: 2) { $0 }
    let bob = capture.packet(Array(capture.samples.prefix(2880)), voiceActive: false)
    check(bob?.samples == after, "Alice's partial whisper reached Bob through target 1")

    var endings: [CaptureFrame.Packet] = []
    _ = capture.select(.normal, generation: 3, mode: .voiceActivity) { endings.append($0) }
    check(endings.count == 1 && endings[0].target == whisper && endings[0].terminator, "ended whisper in the channel")
    _ = capture.packet(before, voiceActive: true)
    let tail = capture.packet(after, voiceActive: false)
    check(tail?.terminator == true && tail?.samples == after, "voice activity lost its natural ending")
    check(capture.packet(after, voiceActive: false) == nil, "voice activity ended twice")
}

func startupChecks() throws {
    enum Failure: Error { case afterActivation, afterTap, afterSource }
    for failure in [Failure.afterActivation, .afterTap, .afterSource] {
        let resources = AudioResources()
        var active = false
        var tapped = false
        var attached = false
        var deactivations = 0
        do {
            try resources.start(activate: { active = true }, deactivate: {
                check(!tapped && !attached, "deactivated before tearing down the graph")
                active = false
                deactivations += 1
            }) {
                if failure == .afterActivation { throw failure }
                tapped = true
                resources.stopInput = { tapped = false }
                if failure == .afterTap { throw failure }
                attached = true
                resources.detachSource = { attached = false }
                throw failure
            }
            preconditionFailure("startup failure was swallowed")
        } catch let error as Failure {
            check(error == failure && !tapped && !attached, "partial start survived: \(failure)")
            check(active && !resources.isRunning && resources.action(for: .routeChanged) == .rebuild,
                  "no second try after a failed start: \(failure)")
        }
        resources.stop()
        resources.stop()
        check(!active && deactivations == 1, "disconnect kept the session or deactivated twice")
    }
}

func lifecycleChecks() throws {
    enum Failure: Error { case busy, noInput }
    let audio = AudioResources()
    let ended = AudioResources.Request.interruptionEnded(shouldResume: true)
    var active = false
    var tapped = false
    var attached = false

    func installGraph() {
        check(active && !tapped && !attached, "graph installed twice or without a session")
        tapped = true
        attached = true
        audio.stopInput = { tapped = false }
        audio.detachSource = { attached = false }
    }

    func start(_ request: AudioResources.Request) throws {
        check(audio.action(for: request) == .start && !active, "expected a fresh start on \(request)")
        try audio.start(activate: { active = true }, deactivate: {
            check(active && !tapped && !attached, "session released twice or before graph teardown")
            active = false
        }, run: installGraph)
        check(audio.isRunning && tapped && attached, "start did not restore audio")
    }

    func disconnect() {
        audio.stop()
        check(!active && !tapped && !attached && !audio.hasSession, "disconnect leaked audio")
        for request in [ended, .foreground, .routeChanged] {
            check(audio.action(for: request) == .none, "disconnected audio revived on \(request)")
        }
    }

    disconnect()
    try start(.connect)
    audio.interrupt()
    check(!active && !tapped && !attached && audio.action(for: .routeChanged) == .none, "interrupted audio survived")
    try start(.foreground)
    check(audio.action(for: ended) == .none, "late end restarted healthy audio")
    audio.interrupt()
    try start(.connect)
    disconnect()

    for request in [ended, .foreground] {
        try start(.connect)
        audio.interrupt()
        check(audio.action(for: .foreground) == .start, "opening during a call did not try activation")
        do {
            try audio.start(activate: { throw Failure.busy }, deactivate: { preconditionFailure() }, run: installGraph)
            preconditionFailure("busy session started")
        } catch Failure.busy {}
        check(audio.action(for: .interruptionEnded(shouldResume: false)) == .none, "ignored shouldResume")
        try start(request)
        audio.interrupt()
        disconnect()
    }

    func failRebuild(afterAttach: Bool) throws {
        check(audio.action(for: .routeChanged) == .rebuild, "route change ignored")
        do {
            try audio.rebuild {
                if afterAttach { installGraph() }
                throw Failure.noInput
            }
            preconditionFailure("failed rebuild succeeded")
        } catch Failure.noInput {}
        check(active && !tapped && !attached && !audio.isRunning, "failed rebuild lost session or leaked graph")
    }

    try start(.connect)
    for request in [AudioResources.Request.routeChanged, .foreground] {
        try failRebuild(afterAttach: true)
        check(audio.action(for: request) == .rebuild, "no retry on \(request)")
        try audio.rebuild(installGraph)
        check(audio.isRunning && tapped && attached, "retry did not restore graph")
    }
    try failRebuild(afterAttach: false)
    disconnect()
}

func rebuildScheduleChecks() throws {
    var jobs: [(TimeInterval, DispatchWorkItem)] = []
    let scheduler = AudioRebuildScheduler { jobs.append(($0, $1)) }
    let audio = AudioResources(rebuilds: scheduler)
    var retries = 0
    var checks = 0
    func retry() { retries += 1 }
    func unexpected() { preconditionFailure("unexpected rebuild") }
    func advance(_ delay: TimeInterval) {
        check(jobs.count == 1 && jobs[0].0 == delay, "expected one job after \(delay)s")
        jobs.removeFirst().1.perform()
    }

    enum SessionError: Error { case busy }
    var attempts = 0
    func resume() {
        check(audio.action(for: .interruptionEnded(shouldResume: true)) == .start, "unauthorized resume")
        do {
            try audio.start(activate: {
                attempts += 1
                if attempts == 1 { throw SessionError.busy }
            }, deactivate: {}, retryActivation: resume, run: {})
            audio.chooseHeadset("headset", connected: { _ in true })
        } catch SessionError.busy {} catch { preconditionFailure("unexpected activation failure") }
    }

    try audio.start(activate: {}, deactivate: {}, run: {})
    audio.chooseHeadset("headset", connected: { _ in true })
    check(audio.selectedDeviceUID == "headset", "automatic headset selection failed")
    audio.selectBuiltIn()
    audio.interrupt()
    resume()
    check(!audio.hasSession, "failed activation kept the session")
    advance(0.3)
    check(attempts == 2 && audio.isRunning && jobs.isEmpty, "authorized resume needed a foreground event")
    check(audio.selectedDeviceUID == nil, "resume overrode the built-in route with a headset")
    for cancel in [audio.interrupt, audio.stop] {
        audio.interrupt()
        attempts = 0
        resume()
        cancel()
        advance(0.3)
        check(attempts == 1 && !audio.hasSession, "cancelled activation retry restarted the session")
        try audio.start(activate: {}, deactivate: {}, run: {})
    }
    audio.chooseHeadset("headset", connected: { _ in true })
    check(audio.selectedDeviceUID == "headset", "a new call inherited the last call's output")

    for (index, delay) in [0.3, 1, 3, 10, 10].enumerated() {
        scheduler.failed(retry)
        scheduler.failed(unexpected)
        scheduler.request(unexpected)
        scheduler.request(immediate: true, unexpected)
        advance(delay)
        check(retries == index + 1, "retry missing or duplicated")
    }
    scheduler.failed(unexpected)
    scheduler.request(resetsBackoff: true, retry)
    check(jobs.removeFirst().1.isCancelled, "new device kept long backoff")
    advance(0.3)
    check(retries == 6, "new device did not trigger recovery")
    scheduler.failed(unexpected)
    scheduler.request(resetsBackoff: true, immediate: true, retry)
    check(retries == 7 && jobs.removeFirst().1.isCancelled && jobs.isEmpty, "opening the app waited for the backoff")
    scheduler.failed(unexpected)
    scheduler.succeeded { checks += 1 }
    check(jobs.removeFirst().1.isCancelled, "success kept a retry")
    scheduler.request(unexpected)
    scheduler.request(resetsBackoff: true, unexpected)
    check(checks == 0, "checked before the graph settled")
    advance(0.4)
    check(checks == 1 && jobs.isEmpty, "changes during settling need one playback check")
    scheduler.succeeded(unexpected)
    advance(0.4)

    for end in [audio.interrupt, audio.stop] {
        scheduler.failed(unexpected)
        let stale = jobs.removeFirst()
        check(stale.0 == 0.3, "success left retry backoff in place")
        end()
        try audio.start(activate: {}, deactivate: {}, run: {})
        scheduler.request(retry)
        check(stale.1.isCancelled, "old retry survived session release")
        stale.1.perform()
        scheduler.request(unexpected)
        advance(0.3)
    }
    scheduler.succeeded(unexpected)
    scheduler.request(unexpected)
    audio.stop()
    check(jobs.removeFirst().1.isCancelled, "old playback check survived disconnect")
}

func interruptionChecks() {
    let playout = VoicePlayout()
    func phrase(_ frame: UInt64) {
        var packet = AudioPacket()
        packet.senderSession = 1
        packet.frameNumber = frame
        packet.opusData = Data([2, UInt8(truncatingIfNeeded: frame)])
        packet.isTerminator = true
        playout.receiveAudio(packet)
    }
    func block() -> [Float] {
        var output = [Float](repeating: 0, count: 480)
        for speaker in playout.activeStreams {
            output.withUnsafeMutableBufferPointer {
                _ = speaker.mix(into: $0.baseAddress!, frames: $0.count, masterGain: 1)
            }
        }
        return output
    }

    playout.resume()
    playout.setVolume(0.5, for: 1)
    phrase(0)
    check(block().max() == OpusDecoderWrapper.level * 0.5, "no initial audio")
    // Half the decoded packet is still queued. Five seconds pass without a render callback.
    playout.suspend()
    phrase(100)
    check(playout.activeStreams.isEmpty, "interrupted audio created a stream")
    playout.resume()
    check(block().allSatisfy { $0 == 0 }, "old speech played on resume")
    phrase(500)
    check(block().max() == OpusDecoderWrapper.level * 0.5, "fresh speech lost its volume")
    playout.reset()
    phrase(502)
    check(block().max() == OpusDecoderWrapper.level, "session number inherited another user's volume")

    playout.setVolume(0.5, for: 1)
    playout.setDeafened(true, running: true)
    phrase(504)
    check(playout.activeStreams.isEmpty, "deafened audio created a stream")
    playout.setDeafened(false, running: true)
    check(block().allSatisfy { $0 == 0 }, "undeafen replayed the rest of a decoded packet")
    phrase(1000)
    check(block().max() == OpusDecoderWrapper.level * 0.5, "undeafen lost local volume")
    playout.setDeafened(true, running: true)
    playout.setDeafened(false, running: false)
    phrase(1002)
    check(playout.activeStreams.isEmpty, "undeafen resumed interrupted audio")
}

@main struct AudioProbe {
    static func main() throws {
        var capture = CaptureFrame()
        for target in [VoiceTargetID(1), VoiceTargetID(1), .normal] {
            _ = capture.select(target)
            capture.samples += [Float](repeating: target == .normal ? 0 : 1, count: 960)
        }
        check(capture.target == .normal && capture.samples == [Float](repeating: 0, count: 960),
              "partial 60 ms whisper reached the channel")
        check(!capture.select(.normal) && capture.samples.count == 960, "discarded same-target audio")
        captureChecks()
        try startupChecks()
        try lifecycleChecks()
        try rebuildScheduleChecks()
        interruptionChecks()
        jitterBufferChecks()
        try userStreamChecks()
    }
}
