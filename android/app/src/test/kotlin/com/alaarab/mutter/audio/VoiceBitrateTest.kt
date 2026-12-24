package com.alaarab.mutter.audio

import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceBitrateTest {
    @Test
    fun leavesRoomForPacketHeadersUnderTheServerLimit() {
        assertEquals(40_000, VoiceBitrate.limited(40_000, maxBandwidth = 0))
        assertEquals(96_000, VoiceBitrate.limited(96_000, maxBandwidth = 558_000))
        assertEquals(54_400, VoiceBitrate.limited(96_000, maxBandwidth = 72_000))
        assertEquals(8_000, VoiceBitrate.limited(40_000, maxBandwidth = 10_000))
    }
}
