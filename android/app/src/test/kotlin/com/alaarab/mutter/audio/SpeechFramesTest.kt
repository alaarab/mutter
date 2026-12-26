package com.alaarab.mutter.audio

import com.alaarab.mutter.data.Channel
import com.alaarab.mutter.data.SessionState
import com.alaarab.mutter.data.User
import com.alaarab.mutter.data.WhisperHold
import com.alaarab.mutter.data.WhisperTarget
import com.alaarab.mutter.protocol.Proto
import com.alaarab.mutter.protocol.WhisperSender
import com.alaarab.mutter.protocol.canSendAudio
import com.alaarab.mutter.protocol.updatedBy
import org.junit.Assert.*
import org.junit.Test

class SpeechFramesTest {
    private val speech = SpeechFrames()

    @Test
    fun openingDrainsOnlyTheQueuedAudioAndEncodesTheFirstFreshFrame() {
        val me = User(1, arrival = 10)
        val call = SessionState("connected", me = 1, users = mapOf(1 to me))
        val muted = call.copy(users = mapOf(1 to me.copy(selfMute = true)))
        val idle = WhisperHold()
        val whisper = idle.select(WhisperTarget(channel = 4)).button(true)
        val continuous = CaptureGate(call, "continuous", true, false, idle)
        val openings = listOf(
            CaptureGate(call, "ptt", true, false, idle) to CaptureGate(call, "ptt", true, true, idle),
            CaptureGate(muted, "continuous", true, false, idle) to continuous,
            continuous to CaptureGate(call, "continuous", true, false, whisper),
            continuous to CaptureGate(call, "continuous", true, false, idle, Any()),
        )
        for ((closed, open) in openings) {
            val queue = ArrayDeque<Short>()
            fun read(output: ShortArray): Int {
                val count = minOf(output.size, queue.size)
                repeat(count) { output[it] = queue.removeFirst() }
                return count
            }
            val buffer = CaptureBuffer(4 * 960, ::read)
            buffer.observe(closed)
            repeat(3 * 960) { queue.add(12345) }
            buffer.observe(open)
            repeat(960) { queue.add(42) }
            val pcm = ShortArray(960)
            assertEquals(960, read(pcm))
            buffer.observe(open)
            val frame = SpeechFrames().next(open.target, open.allowed, open.whisper).single()
            assertArrayEquals(ShortArray(960) { 42 }, open.samples(open, frame, pcm, ShortArray(960)))
        }
    }

    @Test
    fun releasingPushToTalkDuringAReadKeepsItsLiveTerminator() {
        val call = SessionState("connected", me = 1, users = mapOf(1 to User(1)))
        val before = CaptureGate(call, "ptt", true, true, WhisperHold())
        val after = CaptureGate(call, "ptt", true, false, WhisperHold())
        speech.next(before.target, before.allowed)
        val frame = speech.next(after.target, after.allowed).single()
        assertTrue(frame.end)
        val pcm = shortArrayOf(42)
        assertSame(pcm, after.samples(before, frame, pcm, shortArrayOf(0)))
    }

    @Test
    fun changingAContinuousWhisperStaysSilentThroughReleaseUntilANewPress() {
        val call = SessionState("connected", me = 1, users = mapOf(1 to User(1)))
        val alice = WhisperTarget(channel = 4)
        val bob = WhisperTarget(channel = 5)
        var hold = WhisperHold().select(alice).button(true)
        fun capture(): List<SpeechFrame> {
            val gate = CaptureGate(call, "continuous", true, false, hold)
            return speech.next(gate.target, gate.allowed, gate.whisper)
        }
        assertEquals(alice, capture().single().whisper)
        hold = hold.select(bob)
        repeat(12) { assertTrue(capture().all { it.silent && it.target == 1 }) }
        hold = hold.button(false)
        repeat(12) { assertTrue(capture().isEmpty()) }
        hold = hold.button(true)
        assertEquals(SpeechFrame(1, whisper = bob), capture().single())
    }

    @Test
    fun delayedEncoderOutputCannotFollowAMoveOrAReusedSession() {
        val me = User(7, channel = 4, arrival = 1)
        val call = SessionState("connected", me = 7, users = mapOf(7 to me))
        val gate = CaptureGate(call, "continuous", true, false, WhisperHold())
        val pending =
            speech.next(gate.target, gate.allowed, origin = gate.origin).single() to byteArrayOf(42)
        fun drain(state: SessionState): ByteArray? {
            val (frame, packet) = pending
            return packet.takeIf { state.canSendAudio(frame.origin, frame.end) }
        }
        assertArrayEquals(byteArrayOf(42), drain(call))
        val move = Proto.parse(Proto().number(1, 7).number(5, 0).build())
        assertNull(drain(call.copy(users = mapOf(7 to me.updatedBy(move)))))
        assertNull(drain(call.copy(users = mapOf(7 to me.copy(arrival = 2)))))
    }

    @Test
    fun speechEndsWithOneLiveFrameThatCarriesTheTerminator() {
        assertEquals(emptyList<SpeechFrame>(), speech.next(null, allowed = true))
        assertEquals(listOf(SpeechFrame(0)), speech.next(0, allowed = true))
        assertEquals(listOf(SpeechFrame(0)), speech.next(0, allowed = true))
        assertEquals(listOf(SpeechFrame(0, end = true)), speech.next(null, allowed = true))
        assertEquals(emptyList<SpeechFrame>(), speech.next(null, allowed = true))
    }

    @Test
    fun nothingSaidAfterMutingIsSent() {
        speech.next(0, allowed = true)
        assertEquals(
            listOf(SpeechFrame(0, end = true, silent = true)),
            speech.next(null, allowed = false),
        )
    }

    @Test
    fun theFirstWhisperedFrameGoesOnlyToTheWhisperTarget() {
        speech.next(0, allowed = true)
        assertEquals(
            listOf(SpeechFrame(0, end = true, silent = true), SpeechFrame(1)),
            speech.next(1, allowed = true),
        )
    }

    @Test
    fun openingTransmissionMidReadKeepsEarlierSamplesOutOfTheEncoder() {
        for (mode in listOf("continuous", "ptt")) {
            fun gate(open: Boolean): CaptureGate {
                val me = User(1, selfMute = mode == "continuous" && !open)
                val state = SessionState("connected", me = 1, users = mapOf(1 to me))
                return CaptureGate(state, mode, true, held = open, hold = WhisperHold())
            }
            val before = gate(false)
            val pcm = ShortArray(960)
            pcm.fill(12345, 0, 480)
            val after = gate(true)
            pcm.fill(42, 480)
            val frame = speech.next(after.target, after.allowed).single()
            val silence = ShortArray(960)
            assertArrayEquals(silence, after.samples(before, frame, pcm, silence))
            pcm.fill(42)
            assertArrayEquals(pcm, after.samples(after, frame, pcm, silence))
        }
    }

    @Test
    fun changingAudienceCannotRedirectTheWhisperTailOrDelayedPackets() {
        val a = WhisperTarget(channel = 4, channelName = "A")
        val b = WhisperTarget(channel = 5, channelName = "B")
        val state =
            SessionState(channels = mapOf(4 to Channel(4, name = "A"), 5 to Channel(5, name = "B")))
        var registered = 0
        val received = mutableListOf<Pair<Int, Int>>()
        val sender = WhisperSender { type, bytes ->
            if (type == 19) registered = Proto.parse(bytes).messages(2).single().int(2)
            else {
                assertEquals(1, type)
                received.add(registered to bytes.single().toInt())
            }
        }
        val pending = mutableListOf<Pair<SpeechFrame, ByteArray>>()
        fun capture(wanted: Int, audience: WhisperTarget, sample: Int) {
            for (frame in speech.next(wanted, true, audience)) {
                assertEquals(1, frame.target)
                pending.add(frame to byteArrayOf(if (frame.silent) 0 else sample.toByte()))
            }
        }
        capture(1, a, 11)
        capture(0, a, 12)
        capture(0, b, 13)
        repeat(3) { capture(1, b, 14) }
        capture(1, b, 22)
        for ((frame, bytes) in pending) sender.send(state, requireNotNull(frame.whisper), bytes)
        assertEquals(listOf(4 to 11, 4 to 12, 4 to 0, 5 to 22), received)
    }

    @Test
    fun whatTheMicrophoneDeliversLateStaysAWhisper() {
        speech.next(1, allowed = true)
        repeat(5) { assertEquals(listOf(SpeechFrame(1)), speech.next(0, allowed = true)) }
        assertEquals(
            listOf(SpeechFrame(1, end = true, silent = true), SpeechFrame(0)),
            speech.next(0, allowed = true),
        )
    }
}
