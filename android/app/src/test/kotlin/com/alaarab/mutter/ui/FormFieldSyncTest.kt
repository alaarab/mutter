package com.alaarab.mutter.ui

import org.junit.Assert.*
import org.junit.Test

class FormFieldSyncTest {
    @Test
    fun editsReachTheOwnerBeforeReturningAndDelayedEchoesNeverReplaceText() {
        val sync = FormFieldSync("")
        var owner = ""
        sync.edit("a") { owner = it }
        assertEquals("a", owner)
        sync.edit("ab") { owner = it }
        assertEquals("ab", owner)

        assertNull(sync.replacement(""))
        assertNull(sync.replacement("a"))
        assertNull(sync.replacement("ab"))
        assertEquals("a", sync.replacement("a"))
    }

    @Test
    fun coalescedEchoAcknowledgesSkippedEdits() {
        val sync = FormFieldSync("")
        sync.edit("a") {}
        sync.edit("ab") {}
        sync.edit("abc") {}
        assertNull(sync.replacement("ab"))
        assertNull(sync.replacement("abc"))
        assertEquals("a", sync.replacement("a"))
    }

    @Test
    fun repeatedEditsAreAcknowledgedInOrder() {
        val sync = FormFieldSync("")
        sync.edit("a") {}
        sync.edit("ab") {}
        sync.edit("a") {}
        assertNull(sync.replacement("a"))
        assertNull(sync.replacement("ab"))
        assertNull(sync.replacement("a"))
    }

    @Test
    fun externalReplacementDiscardsPendingEdits() {
        val sync = FormFieldSync("initial")
        sync.edit("typed") {}
        assertEquals("restored", sync.replacement("restored"))
        assertNull(sync.replacement("restored"))
        assertEquals("typed", sync.replacement("typed"))
    }
}
