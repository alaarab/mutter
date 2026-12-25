package com.alaarab.mutter.audio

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
    fun whatTheMicrophoneDeliversLateStaysAWhisper() {
        speech.next(1, allowed = true)
        repeat(5) { assertEquals(listOf(SpeechFrame(1)), speech.next(0, allowed = true)) }
        assertEquals(
            listOf(SpeechFrame(1, end = true, silent = true), SpeechFrame(0)),
            speech.next(0, allowed = true),
        )
    }
}
