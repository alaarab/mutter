package com.alaarab.mutter.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class InitialsTest {
    @Test
    fun takesOneLetterFromEachOfTheFirstTwoWords() {
        assertEquals("AM", initials("alex morgan"))
        assertEquals("AM", initials("  Alex\tMorgan Reed "))
        assertEquals("C", initials("Casey"))
    }

    @Test
    fun aBlankNameHasAPlaceholder() {
        assertEquals("?", initials(""))
        assertEquals("?", initials("   "))
    }

    @Test
    fun emojiAndCombiningAccentsStayWhole() {
        assertEquals("🦊F", initials("🦊 Fox"))
        assertEquals("E\u0301", initials("e\u0301lodie"))
    }
}
