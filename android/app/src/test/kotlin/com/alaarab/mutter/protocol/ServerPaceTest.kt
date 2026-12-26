package com.alaarab.mutter.protocol

import org.junit.Assert.*
import org.junit.Test

class ServerPaceTest {
    @Test
    fun eightImmediateSubmissionsWaitForEachTextAllowance() {
        var now = 0L
        val pace = ServerPace { now }
        repeat(8) { index ->
            assertEquals(index < 4, pace.textAvailable)
            if (!pace.textAvailable) {
                now += ServerPace.MILLIS - 1
                assertFalse(pace.textAvailable)
                now++
            }
            assertTrue(pace.textAvailable)
            assertTrue(pace.spend(keeping = 1))
        }
        assertEquals(4 * ServerPace.MILLIS, now)
        assertEquals(1, pace.left)
    }

    /** Mumble's own rule. It takes five at once and gives one back for each whole second. */
    private class Server {
        private var taken = 0L
        private var since = 0L

        fun takes(now: Long): Boolean {
            val regained = (now - since) / 1000
            if (regained > 0) {
                since = now
                taken = maxOf(0, taken - regained)
            }
            return taken < 5 && ++taken > 0
        }
    }

    @Test
    fun theServerTakesAllThatThePaceLetsThrough() {
        for (pause in listOf(100L, 700L, 900L, 1000L, 1500L)) {
            var now = 0L
            val pace = ServerPace { now }
            val server = Server()
            var sent = 0
            repeat(100) {
                now += pause
                if (pace.spend(keeping = 1)) {
                    sent++
                    assertTrue("text $it of one each $pause ms", server.takes(now))
                }
            }
            assertTrue("$sent of one each $pause ms", sent >= minOf(100, 100 * pause / 2200))
        }
    }

    @Test
    fun aBurstOfTextsLeavesOneForAMuteChange() {
        var now = 0L
        val pace = ServerPace { now }
        assertEquals(4, (1..10).count { pace.spend(keeping = 1) })
        assertTrue(pace.spend())
        assertFalse(pace.spend())
        now += ServerPace.MILLIS
        assertEquals(1, pace.left)
    }
}
