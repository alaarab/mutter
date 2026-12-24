package com.alaarab.mutter.protocol

import org.junit.Assert.assertEquals
import org.junit.Test

class ReconnectDelayTest {
    @Test
    fun theDelayGrowsToThirtySecondsAndStaysThere() {
        assertEquals(listOf(2L, 4L, 8L, 16L, 30L, 30L), (1..6).map { reconnectDelay(it) / 1000 })
        // Shifted without a limit, attempt 54 would wait less than no time, and 64 one second.
        for (attempt in listOf(54, 64, 10_000)) assertEquals(30_000L, reconnectDelay(attempt))
    }
}
