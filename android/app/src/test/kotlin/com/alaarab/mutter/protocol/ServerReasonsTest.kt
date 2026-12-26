package com.alaarab.mutter.protocol

import org.junit.Assert.*
import org.junit.Test

class ServerReasonsTest {
    @Test
    fun onlyTextRefusalsTakeTheOldestSentMessageBeforeItsPingReturns() {
        fun denied(type: Int, permission: Int) =
            Proto.parse(Proto().number(5, type).number(1, permission).build()).refusesText()
        assertFalse(denied(1, 4))
        assertTrue(denied(1, 0x200))
        assertTrue(denied(4, 0))
        val pending = mutableMapOf("queued" to Long.MAX_VALUE, "second" to 22L, "first" to 21L)
        assertEquals("first", pending.takeOldestSent())
        pending.values.removeIf { it <= 21L }
        assertEquals("second", pending.takeOldestSent())
        assertNull(pending.takeOldestSent())
        assertEquals(setOf("queued"), pending.keys)
    }

    @Test
    fun theServersOwnWordsWin() {
        assertEquals("Come back at noon", rejectionText(6, "Come back at noon"))
        assertEquals("No shouting", denialText(1, "No shouting"))
    }

    @Test
    fun anEmptyReasonIsExplainedByItsType() {
        assertEquals("The server is full.", rejectionText(6, ""))
        assertEquals("You don't have permission for that.", denialText(1, ""))
        assertEquals("That channel is full.", denialText(9, " "))
    }

    @Test
    fun unknownTypesStillSaySomething() {
        for (type in listOf(-1, 0, 5, 99)) assertTrue(denialText(type, "").isNotBlank())
        for (type in listOf(-1, 0, 99)) assertTrue(rejectionText(type, "").isNotBlank())
    }
}
