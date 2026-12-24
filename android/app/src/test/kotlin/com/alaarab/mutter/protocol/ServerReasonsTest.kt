package com.alaarab.mutter.protocol

import org.junit.Assert.*
import org.junit.Test

class ServerReasonsTest {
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
