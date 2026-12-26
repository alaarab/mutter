package com.alaarab.mutter.audio

import com.alaarab.mutter.data.Channel
import com.alaarab.mutter.data.SessionState
import com.alaarab.mutter.data.User
import com.alaarab.mutter.data.WhisperTarget
import com.alaarab.mutter.protocol.Proto
import com.alaarab.mutter.protocol.WhisperSender
import org.junit.Assert.*
import org.junit.Test

class SpeechFramesTest {
    private val speech = SpeechFrames()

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
                return CaptureGate(state, mode, true, held = open, whisperHeld = false, whisper = null)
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
