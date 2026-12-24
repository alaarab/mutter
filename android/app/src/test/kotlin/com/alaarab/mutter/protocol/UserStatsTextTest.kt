package com.alaarab.mutter.protocol

import org.junit.Assert.assertEquals
import org.junit.Test

class UserStatsTextTest {
    private fun text(stats: Proto) = userStatsText("Alex", Proto.parse(stats.build()))

    private fun online(seconds: Int) = text(Proto().number(16, seconds)).substringAfter("for ")

    @Test
    fun everythingTheServerSaysIsShownInWords() {
        val stats =
            Proto()
                .number(1, 7)
                .message(12, Proto().text(2, "Mumble 1.5.517"))
                .number(16, 7384)
                .number(17, 42)
                .bool(18, false)
                .bool(19, true)
        assertEquals(
            "Alex\nMumble 1.5.517\nConnected for 2 h 3 min\nIdle for 42 s\n" +
                "Verified certificate: no\nOpus: yes",
            text(stats),
        )
    }

    @Test
    fun whatTheServerLeavesOutIsNotShown() {
        assertEquals("Alex\nConnected for 0 s", text(Proto().number(1, 7).number(16, 0)))
    }

    @Test
    fun durationsUseTheTwoLargestUnits() {
        assertEquals("59 s", online(59))
        assertEquals("1 min", online(60))
        assertEquals("59 min", online(3599))
        assertEquals("1 h 0 min", online(3600))
        assertEquals("1 d 1 h", online(90_000))
    }
}
